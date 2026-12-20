import { expect, spyOn, test } from "bun:test";
import { TochkaNetworkError, TochkaUnknownOutcomeError } from "../../src/errors/index.js";
import { PayGatewayClient } from "../../src/pay-gateway/index.js";

const keypair = crypto.subtle.generateKey(
	{
		name: "RSASSA-PKCS1-v1_5",
		modulusLength: 2048,
		publicExponent: new Uint8Array([1, 0, 1]),
		hash: "SHA-256",
	},
	false,
	["sign", "verify"],
) as Promise<CryptoKeyPair>;

for (const method of ["GET", "POST", "PUT", "DELETE"] as const) {
	const path = `/uapi/pay/v1.0/sites/s/payments/p/refunds/r/${method === "POST" ? "retry" : "retry-form"}`;
	const body =
		method === "POST"
			? {
					Data: {
						refundMethod: {
							type: "CARD",
							pan: "4111111111111111",
							cvv2: "123",
							expirationDate: "12/28",
						},
					},
				}
			: undefined;
	test(`${method}: response-body failure retains network/unknown-outcome semantics`, async () => {
		let calls = 0;
		const client = new PayGatewayClient({
			token: "jwt",
			baseUrl: "https://pay.example",
			privateKey: (await keypair).privateKey,
			retry: { initialDelayMs: 0, maxDelayMs: 0, retryableMethods: new Set(["GET", "POST"]) },
			fetch: (async () => {
				calls += 1;
				return new Response(
					new ReadableStream({
						start(controller) {
							controller.error(new TypeError("connection reset"));
						},
					}),
				);
			}) as unknown as typeof globalThis.fetch,
		});
		await expect(client.request(method, path, body)).rejects.toBeInstanceOf(
			method === "GET" ? TochkaNetworkError : TochkaUnknownOutcomeError,
		);
		expect(calls).toBe(method === "GET" ? 3 : 1);
	});

	test(`${method}: timeout covers the streamed response body`, async () => {
		const client = new PayGatewayClient({
			token: "jwt",
			baseUrl: "https://pay.example",
			privateKey: (await keypair).privateKey,
			timeoutMs: 5,
			fetch: (async (_url: RequestInfo | URL, init?: RequestInit) =>
				new Response(
					new ReadableStream({
						start(controller) {
							const timer = setTimeout(() => controller.close(), 30);
							init?.signal?.addEventListener(
								"abort",
								() => {
									clearTimeout(timer);
									controller.error(init.signal?.reason);
								},
								{ once: true },
							);
						},
					}),
				)) as unknown as typeof globalThis.fetch,
		});
		await expect(client.request(method, path, body)).rejects.toBeInstanceOf(
			method === "GET" ? TochkaNetworkError : TochkaUnknownOutcomeError,
		);
	});
}

test("malformed 2xx after a refund form mutation has an unknown outcome", async () => {
	for (const body of ['{"Data":', "upstream response truncated"]) {
		const client = new PayGatewayClient({
			token: "jwt",
			baseUrl: "https://pay.example",
			fetch: (async () => new Response(body)) as unknown as typeof globalThis.fetch,
		});
		await expect(client.payments.createRefundRetryForm("s", "p", "r")).rejects.toBeInstanceOf(
			TochkaUnknownOutcomeError,
		);
	}
});

test("malformed payment JSON does not expose parser diagnostics", async () => {
	const client = new PayGatewayClient({
		token: "jwt",
		baseUrl: "https://pay.example",
		fetch: (async () => new Response("{invalid}")) as unknown as typeof globalThis.fetch,
	});
	const failure = await client.request("POST", "/unsigned").catch((error: unknown) => error);
	expect(failure).toBeInstanceOf(TochkaUnknownOutcomeError);
	expect(failure).not.toHaveProperty("cause");
	expect(failure).toMatchObject({
		message: expect.stringContaining("(HTTP 200). The operation outcome is unknown"),
	});
});

test("empty 200 after a refund form mutation has an unknown outcome", async () => {
	const client = new PayGatewayClient({
		token: "jwt",
		baseUrl: "https://pay.example",
		fetch: (async () => new Response("")) as unknown as typeof globalThis.fetch,
	});
	await expect(client.payments.createRefundRetryForm("s", "p", "r")).rejects.toBeInstanceOf(
		TochkaUnknownOutcomeError,
	);
});

test("DELETE with a legitimate empty 204 response remains void", async () => {
	const client = new PayGatewayClient({
		token: "jwt",
		baseUrl: "https://pay.example",
		fetch: (async () => new Response(null, { status: 204 })) as unknown as typeof globalThis.fetch,
	});
	expect(await client.payments.deleteRefundRetryForm("s", "p", "r")).toBeUndefined();
});

test("a non-Error body failure after DELETE still reports an unknown outcome", async () => {
	let calls = 0;
	const client = new PayGatewayClient({
		token: "jwt",
		baseUrl: "https://pay.example",
		fetch: (async () => {
			calls += 1;
			return new Response(new ReadableStream({ start: (controller) => controller.error(null) }));
		}) as unknown as typeof globalThis.fetch,
	});
	await expect(client.payments.deleteRefundRetryForm("s", "p", "r")).rejects.toMatchObject({
		name: "TochkaUnknownOutcomeError",
		cause: null,
	});
	expect(calls).toBe(1);
});

for (const status of [429, 503]) {
	test(`PayGateway: HTTP ${status} server delay stops retries and preserves error details`, async () => {
		for (const header of [
			"3600",
			"9".repeat(400),
			new Date(Date.now() + 3_600_000).toUTCString(),
		]) {
			let calls = 0;
			const client = new PayGatewayClient({
				token: "jwt",
				baseUrl: "https://pay.example",
				retry: { maxDelayMs: 20 },
				fetch: (async () => {
					calls++;
					return new Response("provider failure", { status, headers: { "Retry-After": header } });
				}) as unknown as typeof globalThis.fetch,
			});
			const timer = spyOn(globalThis, "setTimeout");
			try {
				await expect(client.request("GET", "/read")).rejects.toMatchObject({
					status,
					rawBody: "provider failure",
					retryAfterMs: /^9+$/.test(header) ? Number.POSITIVE_INFINITY : expect.any(Number),
				});
				expect(calls).toBe(1);
				expect(timer).not.toHaveBeenCalled();
			} finally {
				timer.mockRestore();
			}
		}
	});
}

test("PayGateway: within-budget Retry-After uses the full server delay", async () => {
	let calls = 0;
	const client = new PayGatewayClient({
		token: "jwt",
		baseUrl: "https://pay.example",
		retry: { maxDelayMs: 1000 },
		fetch: (async () =>
			++calls === 1
				? new Response("busy", { status: 503, headers: { "Retry-After": "1" } })
				: Response.json({ Data: { ok: true } })) as unknown as typeof globalThis.fetch,
	});
	const original = globalThis.setTimeout;
	const timer = spyOn(globalThis, "setTimeout").mockImplementation(((
		...args: Parameters<typeof setTimeout>
	) => original(args[0], 0, ...args.slice(2))) as typeof setTimeout);
	try {
		expect(await client.request("GET", "/read")).toEqual({ ok: true });
		expect(timer.mock.calls[0]?.[1]).toBe(1000);
		expect(calls).toBe(2);
	} finally {
		timer.mockRestore();
	}
});

test("PayGateway: excluded 429 is not replayed", async () => {
	let calls = 0;
	const client = new PayGatewayClient({
		token: "jwt",
		baseUrl: "https://pay.example",
		retry: { retryableStatuses: new Set() },
		fetch: (async () => {
			calls++;
			return new Response("busy", { status: 429, headers: { "Retry-After": "0" } });
		}) as unknown as typeof globalThis.fetch,
	});
	await expect(client.request("GET", "/read")).rejects.toMatchObject({
		status: 429,
		retryAfterMs: 0,
	});
	expect(calls).toBe(1);
});

test.each(["GET", "POST"])("PayGateway: unread 429 cannot restart %s retries", async (method) => {
	const failure = new Error("body lost");
	let calls = 0;
	const client = new PayGatewayClient({
		token: "jwt",
		baseUrl: "https://pay.example",
		retry: { retryableMethods: new Set(["GET", "POST"]), initialDelayMs: 0, maxDelayMs: 1 },
		fetch: (async () => {
			calls++;
			return new Response(new ReadableStream({ start: (stream) => stream.error(failure) }), {
				status: 429,
				headers: { "Retry-After": "3600" },
			});
		}) as unknown as typeof globalThis.fetch,
	});
	const request = client.request(method, "/unsigned");
	if (method === "GET") {
		await expect(request).rejects.toMatchObject({
			name: "TochkaError",
			status: 429,
			retryAfterMs: 3_600_000,
			cause: failure,
		});
	} else {
		await expect(request).rejects.toBeInstanceOf(TochkaUnknownOutcomeError);
	}
	expect(calls).toBe(1);
});

test("PayGateway: caller abort takes precedence over an unread 429", async () => {
	const abort = new AbortController();
	const client = new PayGatewayClient({
		token: "jwt",
		baseUrl: "https://pay.example",
		fetch: (async () =>
			new Response(
				new ReadableStream({
					start(stream) {
						abort.abort(null);
						stream.error(new Error("cancelled"));
					},
				}),
				{ status: 429, headers: { "Retry-After": "3600" } },
			)) as unknown as typeof globalThis.fetch,
	});
	await expect(
		client.request("GET", "/read", undefined, { signal: abort.signal }),
	).rejects.toBeNull();
});

test("PayGateway: aborting an allowed server wait preserves the caller reason", async () => {
	const controller = new AbortController();
	const reason = null;
	const client = new PayGatewayClient({
		token: "jwt",
		baseUrl: "https://pay.example",
		retry: { maxDelayMs: 1000 },
		fetch: (async () => {
			controller.abort(reason);
			return new Response("busy", { status: 429, headers: { "Retry-After": "1" } });
		}) as unknown as typeof globalThis.fetch,
	});
	await expect(
		client.request("GET", "/read", undefined, { signal: controller.signal }),
	).rejects.toBe(reason);
});

test("PayGateway: a pre-aborted write preserves a null reason without dispatch", async () => {
	let calls = 0;
	const client = new PayGatewayClient({
		token: "jwt",
		baseUrl: "https://pay.example",
		fetch: (async () => {
			calls += 1;
			return Response.json({});
		}) as unknown as typeof globalThis.fetch,
	});
	await expect(
		client.request("DELETE", "/write", undefined, { signal: AbortSignal.abort(null) }),
	).rejects.toBeNull();
	expect(calls).toBe(0);
});

test("gateway rejects a missing object confirmation but allows list reads", async () => {
	for (const value of [
		[],
		{ Links: {}, Meta: {} },
		{ Data: null },
		{ Data: false },
		{ Data: [] },
		undefined,
	]) {
		const client = new PayGatewayClient({
			token: "test",
			baseUrl: "https://pay.example",
			fetch: (async () =>
				value === undefined
					? new Response(null, { status: 204 })
					: Response.json(value)) as unknown as typeof fetch,
		});
		await expect(client.payments.createRefundRetryForm("s", "p", "r")).rejects.toBeInstanceOf(
			TochkaUnknownOutcomeError,
		);
		if (Array.isArray(value) || Array.isArray(value?.Data))
			expect(await client.payments.listRefunds("s", "p")).toEqual([]);
	}
});

test("gateway retains the provider request ID even when reading an error fails", async () => {
	for (const broken of [false, true]) {
		const client = new PayGatewayClient({
			token: "test",
			baseUrl: "https://pay.example",
			retry: false,
			fetch: (async () =>
				new Response(
					broken
						? new ReadableStream({
								start(c) {
									c.error(new Error("lost"));
								},
							})
						: "{}",
					{ status: 429, headers: { "x-correlation-id": "id", "Retry-After": "45" } },
				)) as unknown as typeof fetch,
		});
		await expect(client.request("GET", "/read")).rejects.toMatchObject({
			status: 429,
			requestId: "id",
			retryAfterMs: 45000,
		});
	}
});
