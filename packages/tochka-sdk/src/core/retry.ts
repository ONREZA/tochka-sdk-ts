import { TochkaNetworkError, TochkaUnknownOutcomeError } from "../errors/index.js";

export interface RetryOptions {
	/** Макс. число попыток, включая первую. Должно быть >= 1. */
	maxAttempts: number;
	/** Начальная задержка в мс. */
	initialDelayMs: number;
	/** Backoff cap in ms. A larger Retry-After stops automatic retries. */
	maxDelayMs: number;
	/** Множитель экспоненциального backoff. */
	factor: number;
	/** Добавлять jitter ±25%. */
	jitter: boolean;
	/** Статусы, на которые ретраим. */
	retryableStatuses: ReadonlySet<number>;
	/** Ретраить ли сетевые ошибки (без ответа от сервера). */
	retryOnNetworkError: boolean;
	/**
	 * HTTP-методы, которые разрешено повторять автоматически.
	 * Mutating-методы добавляйте только при подтверждённой server-side idempotency.
	 */
	retryableMethods: ReadonlySet<string>;
}

const DEFAULT_RETRYABLE_STATUSES = [408, 425, 429, 500, 502, 503, 504] as const;
const DEFAULT_RETRYABLE_METHODS = ["GET", "HEAD", "OPTIONS"] as const;

export const DEFAULT_RETRY: RetryOptions = Object.freeze({
	maxAttempts: 3,
	initialDelayMs: 300,
	maxDelayMs: 8_000,
	factor: 2,
	jitter: true,
	retryableStatuses: new Set(DEFAULT_RETRYABLE_STATUSES),
	retryOnNetworkError: true,
	retryableMethods: new Set(DEFAULT_RETRYABLE_METHODS),
});

const READ_ONLY_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export function resolveRetryOptions(overrides: Partial<RetryOptions> = {}): RetryOptions {
	const resolved: RetryOptions = {
		maxAttempts: overrides.maxAttempts ?? DEFAULT_RETRY.maxAttempts,
		initialDelayMs: overrides.initialDelayMs ?? DEFAULT_RETRY.initialDelayMs,
		maxDelayMs: overrides.maxDelayMs ?? DEFAULT_RETRY.maxDelayMs,
		factor: overrides.factor ?? DEFAULT_RETRY.factor,
		jitter: overrides.jitter ?? DEFAULT_RETRY.jitter,
		retryableStatuses: new Set(overrides.retryableStatuses ?? DEFAULT_RETRYABLE_STATUSES),
		retryOnNetworkError: overrides.retryOnNetworkError ?? DEFAULT_RETRY.retryOnNetworkError,
		retryableMethods: new Set(overrides.retryableMethods ?? DEFAULT_RETRYABLE_METHODS),
	};
	validateRetryOptions(resolved);
	return resolved;
}

export function isReadOnlyMethod(method: string): boolean {
	return READ_ONLY_METHODS.has(method.toUpperCase());
}

export function isRetryableMethod(method: string, opts: RetryOptions): boolean {
	const normalized = method.toUpperCase();
	for (const configured of opts.retryableMethods) {
		if (configured.toUpperCase() === normalized) return true;
	}
	return false;
}

export function computeBackoffMs(attempt: number, opts: RetryOptions): number {
	const base = Math.min(opts.maxDelayMs, opts.initialDelayMs * opts.factor ** (attempt - 1));
	if (!opts.jitter) return base;
	const spread = base * 0.25;
	return Math.min(opts.maxDelayMs, Math.max(0, base - spread + Math.random() * spread * 2));
}

/**
 * Return the full server delay; positive overflow is Infinity and must stop retries.
 * The legacy maxMs argument is ignored: shortening Retry-After can retry too early.
 */
export function parseRetryAfter(header: string | null, _maxMs?: number): number | null {
	if (!header?.trim()) return null;
	const asNum = Number(header);
	if (!Number.isNaN(asNum)) return Math.max(0, asNum * 1000);
	const asDate = Date.parse(header);
	if (Number.isFinite(asDate)) return Math.max(0, asDate - Date.now());
	return null;
}

export function getResponseRetryDelay(
	response: Response,
	attempt: number,
	maxAttempts: number,
	opts: RetryOptions | null,
): number | null {
	if (!opts || attempt >= maxAttempts || !opts.retryableStatuses.has(response.status)) return null;
	const retryAfter = parseRetryAfter(response.headers.get("retry-after"));
	if (retryAfter === null) return computeBackoffMs(attempt, opts);
	return retryAfter <= opts.maxDelayMs ? retryAfter : null;
}

type TransportErrorDetails = ConstructorParameters<typeof TochkaNetworkError>[1];

export function createTransportError(
	message: string,
	details: TransportErrorDetails,
): TochkaNetworkError {
	return isReadOnlyMethod(details.method)
		? new TochkaNetworkError(message, details)
		: new TochkaUnknownOutcomeError(
				`${message}. The operation outcome is unknown; do not retry without idempotency.`,
				details,
			);
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(signal.reason);
			return;
		}
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal?.reason);
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

export async function waitAfterNetworkFailure(
	delay: number,
	signal: AbortSignal | undefined,
	details: TransportErrorDetails,
): Promise<void> {
	try {
		await sleep(delay, signal);
	} catch (reason) {
		if (isReadOnlyMethod(details.method)) throw reason;
		throw createTransportError("Retry canceled after a network failure", details);
	}
}

/** `true` если ошибка — результат `AbortController.abort()` от пользователя. */
export function isAbortError(err: unknown): boolean {
	if (err instanceof Error && err.name === "AbortError") return true;
	if (typeof err === "object" && err !== null && "name" in err) {
		return (err as { name?: string }).name === "AbortError";
	}
	return false;
}

export function validateRetryOptions(opts: RetryOptions): void {
	if (!Number.isSafeInteger(opts.maxAttempts) || opts.maxAttempts < 1) {
		throw new Error(`RetryOptions.maxAttempts must be a positive integer, got ${opts.maxAttempts}`);
	}
	if (
		!Number.isFinite(opts.maxDelayMs) ||
		opts.maxDelayMs < 0 ||
		opts.maxDelayMs > 2_147_483_647 ||
		!Number.isFinite(opts.initialDelayMs) ||
		opts.initialDelayMs < 0 ||
		opts.initialDelayMs > 2_147_483_647
	) {
		throw new Error("RetryOptions.*Delay must be finite, non-negative and <= 2147483647");
	}
	if (!Number.isFinite(opts.factor) || opts.factor <= 0) {
		throw new Error("RetryOptions.factor must be a positive finite number");
	}
	for (const status of opts.retryableStatuses) {
		if (!Number.isInteger(status) || status < 100 || status > 599) {
			throw new Error(`RetryOptions.retryableStatuses contains invalid HTTP status: ${status}`);
		}
	}
	for (const method of opts.retryableMethods) {
		if (method.trim() === "") {
			throw new Error("RetryOptions.retryableMethods must not contain an empty method");
		}
	}
}
