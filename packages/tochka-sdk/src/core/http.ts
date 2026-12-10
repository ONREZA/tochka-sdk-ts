import createClient, { type ClientOptions, type Middleware } from "openapi-fetch";
import type { paths } from "../_generated/schema.js";
import type { AuthProvider } from "../auth/types.js";
import {
	TochkaError,
	type TochkaErrorPayload,
	TochkaNetworkError,
	TochkaUnknownOutcomeError,
} from "../errors/index.js";
import {
	computeBackoffMs,
	isAbortError,
	isReadOnlyMethod,
	isRetryableMethod,
	parseRetryAfter,
	type RetryOptions,
	sleep,
	validateRetryOptions,
} from "./retry.js";

export type TochkaFetchClient = ReturnType<typeof createClient<paths>>;

export interface TochkaFetchInit {
	baseUrl: string;
	auth: AuthProvider;
	customerCode?: string | undefined;
	/** Переопределение HTTP-клиента (например, для тестов). */
	fetch?: typeof fetch | undefined;
	/** Доп. заголовки для каждого запроса. */
	headers?: Record<string, string> | undefined;
	/** User-Agent. */
	userAgent?: string | undefined;
	/** Таймаут запроса в мс (клиентский). */
	timeoutMs?: number | undefined;
	/** Хук телеметрии. */
	onRequest?: ((info: { method: string; url: string }) => void) | undefined;
	onResponse?:
		| ((info: { method: string; url: string; status: number; durationMs: number }) => void)
		| undefined;
}

interface TimeoutState {
	timer: ReturnType<typeof setTimeout>;
	timedOut: boolean;
	existing: AbortSignal;
	forwardAbort: () => void;
}

const timeoutStates = new WeakMap<Request, TimeoutState>();
const startTimes = new WeakMap<Request, number>();

export function buildFetchClient(init: TochkaFetchInit): TochkaFetchClient {
	if (
		init.timeoutMs !== undefined &&
		(!Number.isFinite(init.timeoutMs) || init.timeoutMs < 0 || init.timeoutMs > 2_147_483_647)
	) {
		throw new RangeError("timeoutMs must be finite, non-negative and <= 2147483647");
	}
	const baseHeaders: Record<string, string> = {
		Accept: "application/json",
		"User-Agent": init.userAgent ?? "onreza-tochka-sdk",
		...(init.headers ?? {}),
	};
	if (init.customerCode) baseHeaders.CustomerCode = init.customerCode;

	const options: ClientOptions = {
		baseUrl: init.baseUrl,
		headers: baseHeaders,
	};
	if (init.fetch) (options as { fetch?: typeof fetch }).fetch = init.fetch;

	const client = createClient<paths>(options);
	client.use(authMiddleware(init.auth));
	client.use(errorMiddleware());
	client.use(timeoutMiddleware(init.timeoutMs));
	const telemetry = telemetryMiddleware(init);
	if (telemetry) client.use(telemetry);
	return client;
}

function authMiddleware(auth: AuthProvider): Middleware {
	return {
		async onRequest({ request }) {
			const headers = await auth.getHeaders();
			for (const [k, v] of Object.entries(headers)) request.headers.set(k, v);
			return request;
		},
	};
}

function timeoutMiddleware(timeoutMs: number | undefined): Middleware {
	return {
		async onRequest({ request }) {
			if (request.signal.aborted) throw request.signal.reason;
			if (!timeoutMs || timeoutMs <= 0) return request;
			const ac = new AbortController();
			const existing = request.signal;
			const forwardAbort = () => ac.abort(existing.reason);
			let state: TimeoutState;
			const timer = setTimeout(() => {
				state.timedOut = true;
				ac.abort(new Error(`Request timed out after ${timeoutMs}ms`));
			}, timeoutMs);
			state = { timer, timedOut: false, existing, forwardAbort };
			existing.addEventListener("abort", forwardAbort, { once: true });
			const newReq = new Request(request, { signal: ac.signal });
			timeoutStates.set(newReq, state);
			return newReq;
		},
		async onResponse({ request, response }) {
			if (!response.body) {
				clearRequestTimeout(request);
				return response;
			}
			const state = timeoutStates.get(request);
			const reader = response.body.getReader();
			const body = new ReadableStream<Uint8Array>({
				async pull(controller) {
					try {
						const { done, value } = await reader.read();
						if (done) {
							clearRequestTimeout(request);
							controller.close();
						} else controller.enqueue(value);
					} catch (error) {
						clearRequestTimeout(request);
						if (!state?.timedOut && request.signal.aborted && isReadOnlyMethod(request.method)) {
							controller.error(request.signal.reason ?? error);
							return;
						}
						const ResponseError = isReadOnlyMethod(request.method)
							? TochkaNetworkError
							: TochkaUnknownOutcomeError;
						controller.error(
							new ResponseError(`Response body failed for ${request.method} ${request.url}`, {
								url: request.url,
								method: request.method,
								cause: error,
							}),
						);
					}
				},
				async cancel(reason) {
					clearRequestTimeout(request);
					await reader.cancel(reason);
				},
			});
			const wrapped = new Response(body, {
				status: response.status,
				statusText: response.statusText,
				headers: response.headers,
			});
			function preserveMetadata(copy: Response): Response {
				for (const field of ["url", "redirected", "type"] as const) {
					Object.defineProperty(copy, field, { value: response[field] });
				}
				Object.defineProperty(copy, "clone", {
					value: () => preserveMetadata(Response.prototype.clone.call(copy)),
				});
				return copy;
			}
			return preserveMetadata(wrapped);
		},
		async onError({ request, error }) {
			const state = timeoutStates.get(request);
			clearRequestTimeout(request);
			if (!state?.timedOut) {
				// openapi-fetch treats a falsy error as a recovered request.
				if (request.signal.aborted && !error) throw error;
				return;
			}
			const message = `Request timed out after ${timeoutMs}ms`;
			const details = { url: request.url, method: request.method, cause: error };
			return isReadOnlyMethod(request.method)
				? new TochkaNetworkError(message, details)
				: new TochkaUnknownOutcomeError(
						`${message}. The operation outcome is unknown; do not retry without idempotency.`,
						details,
					);
		},
	};
}

function clearRequestTimeout(request: Request): void {
	const state = timeoutStates.get(request);
	if (!state) return;
	clearTimeout(state.timer);
	state.existing.removeEventListener("abort", state.forwardAbort);
	timeoutStates.delete(request);
}

function errorMiddleware(): Middleware {
	return {
		async onResponse({ request, response }) {
			if (response.ok) return response;
			// Response.body — one-shot stream, поэтому читаем из клона.
			const cloned = response.clone();
			let payload: TochkaErrorPayload | undefined;
			let rawBody: string | undefined;
			try {
				rawBody = await cloned.text();
				const trimmed = rawBody.trim();
				if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
					payload = JSON.parse(rawBody) as TochkaErrorPayload;
				}
			} catch {}
			const requestId =
				response.headers.get("x-request-id") ??
				response.headers.get("x-correlation-id") ??
				undefined;
			throw TochkaError.from({
				status: response.status,
				url: request.url,
				method: request.method,
				requestId,
				payload,
				rawBody,
				retryAfterMs: parseRetryAfter(response.headers.get("retry-after")),
			});
		},
	};
}

function telemetryMiddleware(init: TochkaFetchInit): Middleware | null {
	const onReq = init.onRequest;
	const onRes = init.onResponse;
	if (!onReq && !onRes) return null;
	return {
		async onRequest({ request }) {
			startTimes.set(request, performance.now());
			reportTelemetry(onReq, { method: request.method, url: request.url });
			return request;
		},
		async onResponse({ request, response }) {
			const start = startTimes.get(request) ?? performance.now();
			startTimes.delete(request);
			reportTelemetry(onRes, {
				method: request.method,
				url: request.url,
				status: response.status,
				durationMs: performance.now() - start,
			});
			return response;
		},
	};
}

function reportTelemetry<Info>(callback: ((info: Info) => void) | undefined, info: Info): void {
	if (!callback) return;
	try {
		const result = callback(info);
		if (result !== undefined) void Promise.resolve(result).catch(() => undefined);
	} catch {
		// Telemetry failures must not affect the request outcome.
	}
}

/**
 * Обёртка для ретраев: openapi-fetch middleware не поддерживает повторное выполнение,
 * поэтому retry делаем вокруг низкоуровневого fetch.
 *
 * `AbortError` от пользовательского signal никогда не ретраится.
 */
export function makeRetryingFetch(
	opts: RetryOptions,
	baseFetch: typeof fetch = fetch,
): typeof fetch {
	validateRetryOptions(opts);
	const retrying = async function retryingFetch(
		input: RequestInfo | URL,
		init?: RequestInit,
	): Promise<Response> {
		const requestTemplate = typeof Request !== "undefined" ? new Request(input, init) : null;
		const method = (requestTemplate?.method ?? init?.method ?? "GET").toUpperCase();
		const signal: AbortSignal | undefined = requestTemplate?.signal ?? init?.signal ?? undefined;
		if (signal?.aborted) {
			throw signal.reason;
		}
		const mayRetry = isRetryableMethod(method, opts);
		const maxAttempts = mayRetry ? opts.maxAttempts : 1;
		const url =
			requestTemplate?.url ??
			(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
		let attempt = 0;
		while (attempt < maxAttempts) {
			attempt += 1;
			let response: Response;
			try {
				const attemptInput = requestTemplate?.clone() ?? input;
				response = await baseFetch(attemptInput, requestTemplate ? undefined : init);
			} catch (err) {
				const aborted = isAbortError(err) || signal?.aborted;
				if (aborted || !opts.retryOnNetworkError || attempt >= maxAttempts) {
					if (aborted && isReadOnlyMethod(method)) throw signal?.aborted ? signal.reason : err;
					const detail = err instanceof Error ? `: ${err.message}` : "";
					const message = `Network error after ${attempt} attempt(s)${detail}`;
					const details = { url, method, cause: err };
					throw isReadOnlyMethod(method)
						? new TochkaNetworkError(message, details)
						: new TochkaUnknownOutcomeError(
								`${message}. The operation outcome is unknown; do not retry without idempotency.`,
								details,
							);
				}
				await sleep(computeBackoffMs(attempt, opts), signal);
				continue;
			}
			if (!opts.retryableStatuses.has(response.status) || attempt >= maxAttempts) return response;
			const retryAfter = parseRetryAfter(response.headers.get("retry-after"));
			if (retryAfter !== null && retryAfter > opts.maxDelayMs) return response;
			await response.body?.cancel().catch(() => undefined);
			await sleep(retryAfter ?? computeBackoffMs(attempt, opts), signal);
		}
		throw new Error("makeRetryingFetch: unreachable — validateRetryOptions should prevent this");
	};
	return retrying as unknown as typeof fetch;
}
