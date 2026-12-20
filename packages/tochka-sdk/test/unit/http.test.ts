import { describe, expect, test } from "bun:test";
import { OAuthClient } from "../../src/auth/oauth-client.js";
import { TochkaClient } from "../../src/client.js";
import { PayGatewayClient } from "../../src/pay-gateway/index.js";
import { buildFetchClient, makeRetryingFetch } from "../../src/core/http.js";
import { resolveRetryOptions } from "../../src/core/retry.js";
import { TochkaNetworkError, TochkaUnknownOutcomeError } from "../../src/errors/index.js";

describe("TochkaClient with retries disabled", () => {
	test.each([
		["network failure", new TypeError("connection closed")],
		["abort", new DOMException("aborted", "AbortError")],
		["null rejection", null],
	])(
		"reports unknown outcomes for writes that fail before response headers: %s",
		async (_, failure) => {
			let calls = 0;
			const client = TochkaClient.sandbox({
				retry: false,
				fetch: (async () => {
					calls += 1;
					throw failure;
				}) as unknown as typeof globalThis.fetch,
			});
			const error = await client.acquiring.payments
				.capture("operation-1")
				.catch((cause: unknown) => cause);
			expect(error).toBeInstanceOf(TochkaUnknownOutcomeError);
			expect(error).toMatchObject({ method: "POST", cause: failure });
			expect(calls).toBe(1);
		},
	);

	test.each([
		["Error", new Error("read cancelled")],
		["null", null],
	])("preserves a read abort with %s reason", async (_, reason) => {
		const abort = new AbortController();
		let calls = 0;
		const client = TochkaClient.sandbox({
			retry: false,
			fetch: (async () => {
				calls += 1;
				abort.abort(reason);
				throw reason;
			}) as unknown as typeof globalThis.fetch,
		});
		await expect(
			client.rawFetch.GET("/open-banking/v1.0/accounts", { signal: abort.signal }),
		).rejects.toBe(reason);
		expect(calls).toBe(1);
	});

	test("sends a read once on a retryable HTTP status", async () => {
		let calls = 0;
		const client = TochkaClient.sandbox({
			retry: false,
			fetch: (async () => {
				calls += 1;
				return Response.json({}, { status: 503, headers: { "Retry-After": "0" } });
			}) as unknown as typeof globalThis.fetch,
		});
		await expect(client.accounts.list()).rejects.toMatchObject({ status: 503 });
		expect(calls).toBe(1);
	});
});

test("forCustomer uses its bound code after merging case-insensitive headers", async () => {
	const requests: Headers[] = [];
	const client = new TochkaClient({
		auth: {
			custom: { getHeaders: () => ({ Authorization: "Bearer test", customerCode: "auth" }) },
		},
		baseUrl: "https://api.example.test",
		headers: {
			CustomerCode: "old",
			customerCode: "duplicate",
			accept: "application/vnd.test+json",
		},
		fetch: (async (request: Request) => {
			requests.push(request.headers);
			return Response.json({ Data: {} });
		}) as unknown as typeof globalThis.fetch,
	});
	await client.forCustomer("customer-a").customers.get();
	await client.forCustomer("customer-b").customers.get();
	expect(requests.map((headers) => headers.get("CustomerCode"))).toEqual([
		"customer-a",
		"customer-b",
	]);
	expect(requests[0]?.get("Authorization")).toBe("Bearer test");
	expect(requests[0]?.get("Accept")).toBe("application/vnd.test+json");
});

test.each(["", "{", "null", "{}", '{"Data":null}', '{"Data":'])(
	"capture reports unknown outcome for a missing confirmation (%j)",
	async (body) => {
		let calls = 0;
		const client = TochkaClient.sandbox({
			fetch: (async () => {
				calls++;
				return new Response(body);
			}) as unknown as typeof globalThis.fetch,
		});
		await expect(client.acquiring.payments.capture("operation-1")).rejects.toBeInstanceOf(
			TochkaUnknownOutcomeError,
		);
		expect(calls).toBe(1);
	},
);

test.each([[false], [[]], ["invalid"]])("refund rejects non-object Data (%j)", async (Data) => {
	const client = TochkaClient.sandbox({
		fetch: (async () => Response.json({ Data })) as unknown as typeof globalThis.fetch,
	});
	await expect(client.acquiring.payments.refund("op", { amount: 1 })).rejects.toBeInstanceOf(
		TochkaUnknownOutcomeError,
	);
});

test("mutation keeps explicit raw response parsing and errors before dispatch", async () => {
	const path = "/acquiring/v1.0/payments/{operationId}/capture";
	const client = TochkaClient.sandbox({
		fetch: (async () => new Response("plain")) as unknown as typeof globalThis.fetch,
	});
	const result = await client.rawFetch.POST(path, {
		params: { path: { operationId: "op" } },
		parseAs: "text",
	});
	expect(result.data).toBe("plain");
	await expect(
		client.rawFetch.request("post", path, { params: { path: { operationId: "op" } } }),
	).rejects.toBeInstanceOf(TochkaUnknownOutcomeError);
	const failure = new SyntaxError("auth");
	const broken = new TochkaClient({
		auth: {
			custom: {
				getHeaders() {
					throw failure;
				},
			},
		},
		fetch: (async () => expect.unreachable()) as unknown as typeof globalThis.fetch,
	});
	await expect(broken.acquiring.payments.capture("op")).rejects.toBe(failure);
});

test.each([{}, { result: "false" }, { result: null }])(
	"capture rejects a malformed boolean result: %j",
	async (Data) => {
		const client = TochkaClient.sandbox({
			fetch: (async () => Response.json({ Data })) as unknown as typeof globalThis.fetch,
		});
		await expect(client.acquiring.payments.capture("operation-1")).rejects.toThrow(
			/boolean Data\.result/,
		);
	},
);

test("capture preserves a false boolean result", async () => {
	const client = TochkaClient.sandbox({
		fetch: (async () =>
			Response.json({ Data: { result: false } })) as unknown as typeof globalThis.fetch,
	});
	expect(await client.acquiring.payments.capture("operation-1")).toBe(false);
});

test("an interrupted 429 read retains the server delay and the read failure", async () => {
	const failure = new Error("body interrupted");
	let calls = 0;
	const client = TochkaClient.sandbox({
		fetch: (async () => {
			calls++;
			return new Response(new ReadableStream({ start: (stream) => stream.error(failure) }), {
				status: 429,
				headers: { "Retry-After": "3600" },
			});
		}) as unknown as typeof globalThis.fetch,
	});
	await expect(client.accounts.list()).rejects.toMatchObject({
		status: 429,
		retryAfterMs: 3_600_000,
		cause: { name: "TochkaNetworkError", cause: failure },
	});
	expect(calls).toBe(1);
});

test("an interrupted HTTP error body leaves a write outcome unknown", async () => {
	const failure = new Error("body interrupted");
	let calls = 0;
	const client = TochkaClient.sandbox({
		fetch: (async () => {
			calls += 1;
			return new Response(new ReadableStream({ start: (stream) => stream.error(failure) }), {
				status: 503,
				headers: { "Retry-After": "3600" },
			});
		}) as unknown as typeof globalThis.fetch,
	});
	await expect(client.acquiring.payments.capture("operation-1")).rejects.toMatchObject({
		name: "TochkaUnknownOutcomeError",
		method: "POST",
		cause: failure,
	});
	expect(calls).toBe(1);
});

test.each([200, 503])("preserves a null caller abort while reading HTTP %d", async (status) => {
	const controller = new AbortController();
	const started = Promise.withResolvers<void>();
	const client = TochkaClient.sandbox({
		retry: false,
		fetch: (async (request: Request) =>
			new Response(
				new ReadableStream({
					start(stream) {
						request.signal.addEventListener(
							"abort",
							() => stream.error(new Error("read aborted")),
							{
								once: true,
							},
						);
						started.resolve();
					},
				}),
				{ status },
			)) as unknown as typeof globalThis.fetch,
	});
	const operation = client.rawFetch.GET("/open-banking/v1.0/accounts", {
		signal: controller.signal,
	});
	await started.promise;
	controller.abort(null);
	await expect(operation).rejects.toBeNull();
});

test.each(["Tochka API", "Pay Gateway"])(
	"%s preserves the unknown write outcome when network backoff is cancelled",
	async (api) => {
		const controller = new AbortController();
		const failure = new Error("connection failed before a reply");
		const retry = { retryableMethods: new Set(["POST"]), initialDelayMs: 200, jitter: false };
		let calls = 0;
		const fetch = (async () => {
			calls += 1;
			setTimeout(() => controller.abort(new Error("cancel retry wait")), 0);
			throw failure;
		}) as unknown as typeof globalThis.fetch;
		const operation =
			api === "Tochka API"
				? TochkaClient.sandbox({ retry, fetch }).rawFetch.POST(
						"/acquiring/v1.0/payments/{operationId}/capture",
						{ params: { path: { operationId: "operation-1" } }, signal: controller.signal },
					)
				: new PayGatewayClient({
						token: "jwt",
						baseUrl: "https://pay.example",
						retry,
						fetch,
					}).request("POST", "/unsigned-mutation", {}, { signal: controller.signal });
		await expect(operation).rejects.toMatchObject({
			name: "TochkaUnknownOutcomeError",
			cause: failure,
		});
		expect(calls).toBe(1);
	},
);

describe("TochkaClient telemetry", () => {
	test.each(["synchronous throws", "asynchronous rejections"])(
		"preserves a successful write through telemetry %s",
		async (failure) => {
			const events: string[] = [];
			const fail = (): Promise<void> => {
				const error = new Error("telemetry unavailable");
				if (failure === "synchronous throws") throw error;
				return Promise.reject(error);
			};
			const client = TochkaClient.sandbox({
				fetch: (async () => {
					events.push("fetch");
					return Response.json({ Data: { result: true } });
				}) as unknown as typeof globalThis.fetch,
				onRequest() {
					events.push("request");
					return fail();
				},
				onResponse() {
					events.push("response");
					return fail();
				},
			});
			expect(await client.acquiring.payments.capture("operation-1")).toBe(true);
			expect(events).toEqual(["request", "fetch", "response"]);
		},
	);
});

describe("buildFetchClient", () => {
	test.each([
		(timeoutMs: number) => new TochkaClient({ auth: { sandbox: true }, timeoutMs }),
		(timeoutMs: number) => new OAuthClient({ clientId: "cid", clientSecret: "secret", timeoutMs }),
		(timeoutMs: number) =>
			new PayGatewayClient({ token: "jwt", baseUrl: "https://pay.example", timeoutMs }),
		(timeoutMs: number) =>
			buildFetchClient({
				auth: { getHeaders: () => ({}) },
				baseUrl: "https://api.example",
				timeoutMs,
			}),
	])(
		"validates native timer bounds at construction while preserving disabled zero",
		(construct) => {
			for (const timeoutMs of [-1, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648]) {
				expect(() => construct(timeoutMs)).toThrow();
			}
			expect(() => construct(0)).not.toThrow();
			expect(() => construct(2_147_483_647)).not.toThrow();
		},
	);

	test.each([429, 503])(
		"retains HTTP %d error details when Retry-After stops retries",
		async (status) => {
			let calls = 0;
			const client = buildFetchClient({
				baseUrl: "https://api.example.test",
				auth: { getHeaders: () => ({}) },
				fetch: makeRetryingFetch(resolveRetryOptions({ maxDelayMs: 20 }), (async () => {
					calls++;
					return Response.json(
						{ message: "OPERATION_RATE_LIMIT" },
						{ status, headers: { "Retry-After": "3600", "x-request-id": "provider-id" } },
					);
				}) as unknown as typeof globalThis.fetch),
			});
			await expect(client.GET("/open-banking/v1.0/accounts")).rejects.toMatchObject({
				status,
				retryAfterMs: 3_600_000,
				requestId: "provider-id",
				category: "OPERATION_RATE_LIMIT",
			});
			expect(calls).toBe(1);
		},
	);

	test("a pre-aborted write is never sent with a fresh timeout signal", async () => {
		let calls = 0;
		const reason = new Error("cancelled before dispatch");
		const client = buildFetchClient({
			baseUrl: "https://api.example.test",
			auth: { getHeaders: () => ({}) },
			timeoutMs: 20,
			fetch: (async () => {
				calls += 1;
				return Response.json({});
			}) as unknown as typeof globalThis.fetch,
		});
		await expect(
			client.POST("/acquiring/v1.0/payments/{operationId}/capture", {
				params: { path: { operationId: "p" } },
				signal: AbortSignal.abort(reason),
			}),
		).rejects.toBe(reason);
		expect(calls).toBe(0);
	});
	for (const write of [false, true]) {
		test(`${write ? "POST" : "GET"}: timeout remains active while reading JSON`, async () => {
			const client = buildFetchClient({
				baseUrl: "https://api.example.test",
				auth: { getHeaders: () => ({}) },
				timeoutMs: 5,
				fetch: (async (input: RequestInfo | URL) => {
					const request = input as Request;
					return new Response(
						new ReadableStream({
							start(controller) {
								const timer = setTimeout(() => {
									controller.enqueue(new TextEncoder().encode("{}"));
									controller.close();
								}, 30);
								request.signal.addEventListener(
									"abort",
									() => {
										clearTimeout(timer);
										controller.error(request.signal.reason);
									},
									{ once: true },
								);
							},
						}),
					);
				}) as unknown as typeof globalThis.fetch,
			});
			const operation = write
				? client.POST("/acquiring/v1.0/payments/{operationId}/capture", {
						params: { path: { operationId: "p" } },
					})
				: client.GET("/open-banking/v1.0/accounts");
			await expect(operation).rejects.toBeInstanceOf(
				write ? TochkaUnknownOutcomeError : TochkaNetworkError,
			);
		});
	}

	test("timeout bounds a stalled HTTP error body while retaining its status", async () => {
		let aborted = false;
		const client = buildFetchClient({
			baseUrl: "https://api.example.test",
			auth: { getHeaders: () => ({}) },
			timeoutMs: 5,
			fetch: (async (input: RequestInfo | URL) => {
				const request = input as Request;
				return new Response(
					new ReadableStream({
						start(controller) {
							const timer = setTimeout(() => controller.close(), 30);
							request.signal.addEventListener(
								"abort",
								() => {
									aborted = true;
									clearTimeout(timer);
									controller.error(request.signal.reason);
								},
								{ once: true },
							);
						},
					}),
					{ status: 503 },
				);
			}) as unknown as typeof globalThis.fetch,
		});
		await expect(client.GET("/open-banking/v1.0/accounts")).rejects.toMatchObject({ status: 503 });
		expect(aborted).toBe(true);
	});

	test("stream parsing returns before body completion and cancel cleans up the deadline", async () => {
		let aborted = false;
		let cancelled = false;
		const client = buildFetchClient({
			baseUrl: "https://api.example.test",
			auth: { getHeaders: () => ({}) },
			timeoutMs: 20,
			fetch: (async (input: RequestInfo | URL) => {
				(input as Request).signal.addEventListener("abort", () => {
					aborted = true;
				});
				const response = new Response(
					new ReadableStream({
						start(controller) {
							controller.enqueue(new Uint8Array([1]));
						},
						cancel() {
							cancelled = true;
						},
					}),
				);
				Object.defineProperties(response, {
					url: { value: "https://api.example.test/redirected" },
					redirected: { value: true },
				});
				return response;
			}) as unknown as typeof globalThis.fetch,
		});
		const result = await client.GET("/open-banking/v1.0/accounts", { parseAs: "stream" });
		expect(result.response.url).toBe("https://api.example.test/redirected");
		expect(result.response.redirected).toBe(true);
		const cloned = result.response.clone();
		expect(cloned.url).toBe(result.response.url);
		expect(cloned.redirected).toBe(true);
		expect(aborted).toBe(false);
		expect(result.data).toBeInstanceOf(ReadableStream);
		const stream = result.response.body as ReadableStream<Uint8Array>;
		const reader = stream.getReader();
		expect((await reader.read()).value).toEqual(new Uint8Array([1]));
		await Promise.all([reader.cancel(), cloned.body?.cancel()]);
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(cancelled).toBe(true);
		expect(aborted).toBe(false);
	});

	test("telemetry измеряет запрос после установки timeout signal", async () => {
		let durationMs: number | undefined;
		const client = buildFetchClient({
			baseUrl: "https://api.example.test",
			auth: { getHeaders: () => ({}) },
			timeoutMs: 1_000,
			fetch: (async () => {
				await new Promise((resolve) => setTimeout(resolve, 30));
				return new Response("{}", {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}) as unknown as typeof globalThis.fetch,
			onResponse: (info) => {
				durationMs = info.durationMs;
			},
		});

		await client.GET("/open-banking/v1.0/accounts");

		expect(durationMs).toBeGreaterThanOrEqual(20);
	});
});

test.each(["bank", "gateway", "oauth"])(
	"%s deadline cancels a detached response body",
	async (api) => {
		let cancelled = false;
		const fetchImpl = (async () =>
			new Response(
				new ReadableStream({
					cancel() {
						cancelled = true;
					},
				}),
			)) as unknown as typeof fetch;
		const options = { timeoutMs: 10, fetch: fetchImpl };
		if (api === "oauth") {
			const oauth = new OAuthClient({ ...options, clientId: "id", clientSecret: "secret" });
			await expect(oauth.introspect("test")).rejects.toThrow(/timed out/);
		} else {
			const operation =
				api === "bank"
					? TochkaClient.sandbox(options).acquiring.payments.capture("op")
					: new PayGatewayClient({
							...options,
							token: "test",
							baseUrl: "https://pay.example",
						}).payments.createRefundRetryForm("s", "p", "r");
			await expect(operation).rejects.toBeInstanceOf(TochkaUnknownOutcomeError);
		}
		expect(cancelled).toBe(true);
	},
);

test.each(["bank", "gateway"])(
	"%s retry does not await a stalled stream cancellation",
	async (api) => {
		let calls = 0;
		const fetchImpl = (async () =>
			++calls === 1
				? new Response(new ReadableStream({ cancel: () => new Promise<void>(() => {}) }), {
						status: 503,
						headers: { "Retry-After": "0" },
					})
				: Response.json({ Data: {} })) as unknown as typeof fetch;
		const operation =
			api === "bank"
				? TochkaClient.sandbox({ fetch: fetchImpl }).accounts.list()
				: new PayGatewayClient({
						fetch: fetchImpl,
						token: "test",
						baseUrl: "https://pay.example",
					}).request("GET", "/read");
		await operation;
		expect(calls).toBe(2);
	},
);
