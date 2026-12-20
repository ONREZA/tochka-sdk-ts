import createClient, { type Middleware } from "openapi-fetch";
import type { paths } from "../_generated/schema.js";
import type { AuthProvider } from "../auth/types.js";
import {
	TochkaError,
	type TochkaErrorPayload,
	TochkaUnknownOutcomeError,
} from "../errors/index.js";
import {
	computeBackoffMs,
	createTransportError,
	getResponseRetryDelay,
	isAbortError,
	isReadOnlyMethod,
	isRetryableMethod,
	parseRetryAfter,
	type RetryOptions,
	sleep,
	validateRetryOptions,
	waitAfterNetworkFailure,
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
	const baseHeaders = new Headers({
		Accept: "application/json",
		"User-Agent": init.userAgent ?? "onreza-tochka-sdk",
	});
	for (const [name, value] of Object.entries(init.headers ?? {})) baseHeaders.set(name, value);

	const client = createClient<paths>({
		baseUrl: init.baseUrl,
		headers: baseHeaders,
		...(init.fetch ? { fetch: init.fetch } : {}),
	});
	client.use(authMiddleware(init.auth, init.customerCode));
	client.use(errorMiddleware());
	client.use(timeoutMiddleware(init.timeoutMs));
	const telemetry = telemetryMiddleware(init);
	if (telemetry) client.use(telemetry);

	// openapi-fetch parses JSON after all middleware has run. Read mutation responses
	// as text so a missing confirmation can be distinguished from a pre-send error.
	const send = client.request as (
		method: string,
		path: string,
		options: { parseAs?: string },
	) => Promise<{ data?: unknown; response: Response }>;
	async function request(method: string, path: string, options: { parseAs?: string } = {}) {
		if (isReadOnlyMethod(method) || (options.parseAs && options.parseAs !== "json"))
			return send(method, path, options);
		const result = await send(method, path, { ...options, parseAs: "text" });
		const { data, response } = result;
		if (!response.ok) return result;
		if (typeof data === "string" && data.length > 0) {
			try {
				const envelope: unknown = JSON.parse(data);
				if (
					envelope &&
					typeof envelope === "object" &&
					"Data" in envelope &&
					typeof envelope.Data === "object" &&
					envelope.Data !== null &&
					!Array.isArray(envelope.Data)
				)
					return { data: envelope, response };
			} catch {
				// JSON parser errors can include payment data.
			}
		}
		throw createTransportError(
			`Invalid mutation response for ${method.toUpperCase()} ${path} (HTTP ${response.status})`,
			{
				method: method.toUpperCase(),
				url: response.url || path,
			},
		);
	}
	client.request = request as TochkaFetchClient["request"];
	client.POST = request.bind(null, "POST") as TochkaFetchClient["POST"];
	client.PUT = request.bind(null, "PUT") as TochkaFetchClient["PUT"];
	client.DELETE = request.bind(null, "DELETE") as TochkaFetchClient["DELETE"];
	return client;
}

function authMiddleware(auth: AuthProvider, customerCode: string | undefined): Middleware {
	return {
		async onRequest({ request }) {
			const headers = await auth.getHeaders();
			for (const [k, v] of Object.entries(headers)) request.headers.set(k, v);
			if (customerCode) request.headers.set("CustomerCode", customerCode);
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
							controller.error(request.signal.reason);
							return;
						}
						controller.error(
							createTransportError(`Response body failed for ${request.method} ${request.url}`, {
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
			return createTransportError(`Request timed out after ${timeoutMs}ms`, {
				url: request.url,
				method: request.method,
				cause: error,
			});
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
			let rawBody: string | undefined;
			let bodyError: unknown;
			try {
				rawBody = await response.text();
			} catch (cause) {
				if (
					cause instanceof TochkaUnknownOutcomeError ||
					(request.signal.aborted && Object.is(cause, request.signal.reason))
				)
					throw cause;
				bodyError = cause;
			}
			let payload: TochkaErrorPayload | undefined;
			const trimmed = rawBody?.trimStart();
			if (trimmed?.startsWith("{") || trimmed?.startsWith("[")) {
				try {
					payload = JSON.parse(trimmed) as TochkaErrorPayload;
				} catch {}
			}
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
				cause: bodyError,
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
					throw createTransportError(`Network error after ${attempt} attempt(s)${detail}`, {
						url,
						method,
						cause: err,
					});
				}
				await waitAfterNetworkFailure(computeBackoffMs(attempt, opts), signal, {
					url,
					method,
					cause: err,
				});
				continue;
			}
			const retryDelay = getResponseRetryDelay(response, attempt, maxAttempts, opts);
			if (retryDelay === null) return response;
			await response.body?.cancel().catch(() => undefined);
			await sleep(retryDelay, signal);
		}
		throw new Error("makeRetryingFetch: unreachable — validateRetryOptions should prevent this");
	};
	return retrying as unknown as typeof fetch;
}
