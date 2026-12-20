import { TochkaError, type TochkaErrorPayload } from "../errors/index.js";
import { parseRetryAfter } from "./retry.js";

export function isObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		// Parser diagnostics may include payment data.
		return undefined;
	}
}

export function httpError(
	response: Response,
	request: { url: string; method: string },
	rawBody?: string,
	cause?: unknown,
): TochkaError {
	const payload = rawBody ? parseJson(rawBody) : undefined;
	return TochkaError.from({
		status: response.status,
		url: request.url,
		method: request.method,
		requestId:
			response.headers.get("x-request-id") ?? response.headers.get("x-correlation-id") ?? undefined,
		payload: isObject(payload) ? (payload as TochkaErrorPayload) : undefined,
		rawBody,
		retryAfterMs: parseRetryAfter(response.headers.get("retry-after")),
		cause,
	});
}

// Custom fetch implementations may return a stream detached from the request signal.
export function abortableBody(
	source: ReadableStream<Uint8Array>,
	signal: AbortSignal,
	finish?: () => void,
	mapError?: (error: unknown) => unknown,
): ReadableStream<Uint8Array> {
	const reader = source.getReader();
	let closed = false;
	let abort: () => void;
	function close() {
		closed = true;
		signal.removeEventListener("abort", abort);
		finish?.();
	}
	return new ReadableStream<Uint8Array>({
		start(controller) {
			abort = () => {
				close();
				controller.error(mapError ? mapError(signal.reason) : signal.reason);
				void reader.cancel(signal.reason).catch(() => undefined);
			};
			if (signal.aborted) abort();
			else signal.addEventListener("abort", abort, { once: true });
		},
		async pull(controller) {
			try {
				const result = await reader.read();
				if (closed) return;
				if (result.done) {
					close();
					controller.close();
				} else controller.enqueue(result.value);
			} catch (error) {
				if (closed) return;
				close();
				controller.error(mapError ? mapError(error) : error);
			}
		},
		cancel(reason) {
			close();
			return reader.cancel(reason);
		},
	});
}

export function readResponseText(response: Response, signal?: AbortSignal): Promise<string> {
	if (!signal || !response.body) return response.text();
	return new Response(abortableBody(response.body, signal)).text();
}
