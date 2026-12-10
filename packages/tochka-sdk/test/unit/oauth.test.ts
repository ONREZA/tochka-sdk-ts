import { describe, expect, test } from "bun:test";
import {
	InMemoryTokenStore,
	OAuthAuth,
	type OAuthTokens,
	type TokenStore,
} from "../../src/auth/oauth.js";

function stubFetch(
	handler: () => Response | Promise<Response>,
	counter = { n: 0 },
): { fetch: typeof fetch; counter: { n: number } } {
	const f = (async () => {
		counter.n += 1;
		return handler();
	}) as unknown as typeof globalThis.fetch;
	return { fetch: f, counter };
}

function tokenResponse(overrides: Record<string, unknown> = {}): Response {
	return new Response(
		JSON.stringify({
			access_token: "at-new",
			token_type: "bearer",
			expires_in: 3600,
			...overrides,
		}),
		{ status: 200, headers: { "Content-Type": "application/json" } },
	);
}

describe("OAuthAuth — client_credentials", () => {
	test("первый вызов getAccessToken делает запрос", async () => {
		const counter = { n: 0 };
		const { fetch } = stubFetch(() => tokenResponse(), counter);
		const auth = new OAuthAuth({
			clientId: "cid",
			clientSecret: "sec",
			mode: "client_credentials",
			fetch,
		});
		const t = await auth.getAccessToken();
		expect(t).toBe("at-new");
		expect(counter.n).toBe(1);
	});

	test("повторный вызов использует кэш (не делает сетевой запрос)", async () => {
		const counter = { n: 0 };
		const { fetch } = stubFetch(() => tokenResponse(), counter);
		const auth = new OAuthAuth({
			clientId: "cid",
			clientSecret: "sec",
			mode: "client_credentials",
			fetch,
		});
		await auth.getAccessToken();
		await auth.getAccessToken();
		await auth.getAccessToken();
		expect(counter.n).toBe(1);
	});

	test("параллельные getAccessToken дедуплицируются в один fetch", async () => {
		const counter = { n: 0 };
		const { fetch } = stubFetch(
			async () =>
				new Response(
					JSON.stringify({ access_token: "at-par", token_type: "bearer", expires_in: 3600 }),
					{ status: 200 },
				),
			counter,
		);
		const auth = new OAuthAuth({
			clientId: "cid",
			clientSecret: "sec",
			mode: "client_credentials",
			fetch,
		});
		const results = await Promise.all([
			auth.getAccessToken(),
			auth.getAccessToken(),
			auth.getAccessToken(),
			auth.getAccessToken(),
		]);
		expect(new Set(results).size).toBe(1);
		expect(results[0]).toBe("at-par");
		expect(counter.n).toBe(1);
	});

	test("после истечения токен обновляется", async () => {
		let n = 0;
		const fetch = (async () => {
			n += 1;
			return tokenResponse({ access_token: `at-${n}`, expires_in: 0.05 });
		}) as unknown as typeof globalThis.fetch;
		const auth = new OAuthAuth({
			clientId: "cid",
			clientSecret: "sec",
			mode: "client_credentials",
			refreshAheadMs: 0,
			fetch,
		});
		expect(await auth.getAccessToken()).toBe("at-1");
		await new Promise((r) => setTimeout(r, 70));
		expect(await auth.getAccessToken()).toBe("at-2");
	});

	test("после ошибки refresh inflight сбрасывается — следующий вызов пробует снова", async () => {
		let n = 0;
		const fetch = (async () => {
			n += 1;
			if (n === 1) return new Response("{}", { status: 500 });
			return tokenResponse({ access_token: "at-recovered" });
		}) as unknown as typeof globalThis.fetch;
		const auth = new OAuthAuth({
			clientId: "cid",
			clientSecret: "sec",
			mode: "client_credentials",
			fetch,
		});
		await expect(auth.getAccessToken()).rejects.toThrow();
		expect(await auth.getAccessToken()).toBe("at-recovered");
	});

	test("getHeaders возвращает Bearer token", async () => {
		const { fetch } = stubFetch(() => tokenResponse({ access_token: "xyz" }));
		const auth = new OAuthAuth({
			clientId: "cid",
			clientSecret: "sec",
			mode: "client_credentials",
			fetch,
		});
		const h = await auth.getHeaders();
		expect(h.Authorization).toBe("Bearer xyz");
	});
});

describe("OAuthAuth — authorization_code", () => {
	test("использует refresh_token из начальных tokens", async () => {
		let body = "";
		const fetch = (async (_url: unknown, init: RequestInit) => {
			body = String(init.body);
			return tokenResponse({ access_token: "at-refreshed", refresh_token: "rt-new" });
		}) as unknown as typeof globalThis.fetch;

		const initialTokens: OAuthTokens & { refreshToken: string } = {
			accessToken: "old-at",
			refreshToken: "old-rt",
			tokenType: "bearer",
			expiresAt: Date.now() - 1, // уже истёк
		};

		const auth = new OAuthAuth({
			clientId: "cid",
			clientSecret: "sec",
			mode: "authorization_code",
			tokens: initialTokens,
			fetch,
		});
		const t = await auth.getAccessToken();
		expect(t).toBe("at-refreshed");
		expect(body).toContain("grant_type=refresh_token");
		expect(body).toContain("refresh_token=old-rt");
	});

	test("живой токен из store не триггерит refresh", async () => {
		const counter = { n: 0 };
		const { fetch } = stubFetch(() => tokenResponse(), counter);
		const auth = new OAuthAuth({
			clientId: "cid",
			clientSecret: "sec",
			mode: "authorization_code",
			tokens: {
				accessToken: "still-good",
				refreshToken: "rt",
				tokenType: "bearer",
				expiresAt: Date.now() + 120_000,
			},
			fetch,
		});
		const t = await auth.getAccessToken();
		expect(t).toBe("still-good");
		expect(counter.n).toBe(0);
	});

	test("refresh сохраняет прежний refresh_token, если сервер не прислал новый", async () => {
		const bodies: string[] = [];
		const fetch = (async (_url: unknown, init: RequestInit) => {
			bodies.push(String(init.body));
			return tokenResponse({ expires_in: 0 });
		}) as typeof globalThis.fetch;
		const store = new InMemoryTokenStore();
		const auth = new OAuthAuth({
			clientId: "cid",
			clientSecret: "sec",
			mode: "authorization_code",
			store,
			storeKey: "tenant-1",
			tokens: {
				accessToken: "old-at",
				refreshToken: "stable-rt",
				tokenType: "bearer",
				expiresAt: Date.now() - 1,
			},
			refreshAheadMs: 0,
			fetch,
		});

		await auth.forceRefresh();
		await auth.forceRefresh();

		expect(bodies).toHaveLength(2);
		expect(bodies.every((body) => body.includes("refresh_token=stable-rt"))).toBe(true);
		expect(store.get("tenant-1")?.refreshToken).toBe("stable-rt");
	});
});

describe("OAuthAuth — TokenStore", () => {
	test("внешний store остаётся источником истины поверх initial tokens", async () => {
		const store = new InMemoryTokenStore();
		store.set("tenant-1", {
			accessToken: "store-at",
			refreshToken: "store-rt",
			tokenType: "bearer",
			expiresAt: Date.now() + 120_000,
		});
		const auth = new OAuthAuth({
			clientId: "cid",
			clientSecret: "sec",
			mode: "authorization_code",
			store,
			storeKey: "tenant-1",
			tokens: {
				accessToken: "stale-at",
				refreshToken: "stale-rt",
				tokenType: "bearer",
				expiresAt: Date.now() + 120_000,
			},
		});

		expect(await auth.getAccessToken()).toBe("store-at");
		expect(store.get("tenant-1")?.refreshToken).toBe("store-rt");
	});

	test("authorization_code может восстановиться только из внешнего store", async () => {
		const store = new InMemoryTokenStore();
		store.set("tenant-1", {
			accessToken: "persisted-at",
			refreshToken: "persisted-rt",
			tokenType: "bearer",
			expiresAt: Date.now() + 120_000,
		});
		const auth = new OAuthAuth({
			clientId: "cid",
			clientSecret: "sec",
			mode: "authorization_code",
			store,
			storeKey: "tenant-1",
		});

		expect(await auth.getAccessToken()).toBe("persisted-at");
	});

	test("токены сохраняются в переданный store", async () => {
		const store = new InMemoryTokenStore();
		const { fetch } = stubFetch(() => tokenResponse({ access_token: "stored" }));
		const auth = new OAuthAuth({
			clientId: "cid",
			clientSecret: "sec",
			mode: "client_credentials",
			fetch,
			store,
		});
		await auth.getAccessToken();
		const saved = store.get("oauth:cid");
		expect(saved).not.toBe(null);
		expect(saved?.accessToken).toBe("stored");
	});

	test("storeKey кастомизируется", async () => {
		const store = new InMemoryTokenStore();
		const { fetch } = stubFetch(() => tokenResponse());
		const auth = new OAuthAuth({
			clientId: "cid",
			clientSecret: "sec",
			mode: "client_credentials",
			fetch,
			store,
			storeKey: "custom-key",
		});
		await auth.getAccessToken();
		expect(store.get("custom-key")).not.toBe(null);
		expect(store.get("oauth:cid")).toBe(null);
	});

	test("authorization_code с общим store требует tenant-specific storeKey", () => {
		expect(
			() =>
				new OAuthAuth({
					clientId: "cid",
					clientSecret: "sec",
					mode: "authorization_code",
					store: new InMemoryTokenStore(),
					tokens: {
						accessToken: "at",
						refreshToken: "rt",
						tokenType: "bearer",
						expiresAt: Date.now() + 60_000,
					},
				}),
		).toThrow("storeKey");
	});

	test("разные OAuthAuth дедуплицируют refresh через общий store и key", async () => {
		const store = new InMemoryTokenStore();
		const counter = { n: 0 };
		const { fetch } = stubFetch(async () => {
			await new Promise((resolve) => setTimeout(resolve, 5));
			return tokenResponse({ access_token: "shared-at" });
		}, counter);
		const options = {
			clientId: "cid",
			clientSecret: "sec",
			mode: "authorization_code" as const,
			store,
			storeKey: "tenant-1",
			tokens: {
				accessToken: "old-at",
				refreshToken: "rt",
				tokenType: "bearer",
				expiresAt: Date.now() - 1,
			},
			fetch,
		};
		const first = new OAuthAuth(options);
		const second = new OAuthAuth(options);

		const tokens = await Promise.all([first.getAccessToken(), second.getAccessToken()]);
		expect(tokens).toEqual(["shared-at", "shared-at"]);
		expect(counter.n).toBe(1);
	});

	test("a delayed initial seed cannot overwrite rotated tokens in a shared store", async () => {
		const saved = new InMemoryTokenStore();
		const rotated = Promise.withResolvers<void>();
		let initialWrites = 0;
		const store: TokenStore = {
			async get(key) {
				return saved.get(key);
			},
			async set(key, tokens) {
				if (tokens.refreshToken === "old-rt" && ++initialWrites > 1) await rotated.promise;
				saved.set(key, tokens);
				if (tokens.refreshToken === "new-rt") rotated.resolve();
			},
		};
		const counter = { n: 0 };
		const { fetch } = stubFetch(
			() =>
				counter.n === 1
					? tokenResponse({ refresh_token: "new-rt" })
					: Response.json({ error: "invalid_grant" }, { status: 400 }),
			counter,
		);
		const options = {
			clientId: "cid",
			clientSecret: "sec",
			mode: "authorization_code" as const,
			store,
			storeKey: "tenant-1",
			tokens: {
				accessToken: "old-at",
				refreshToken: "old-rt",
				tokenType: "bearer",
				expiresAt: 0,
			},
			fetch,
		};
		const first = new OAuthAuth(options);
		const second = new OAuthAuth(options);

		expect(await Promise.all([first.getAccessToken(), second.getAccessToken()])).toEqual([
			"at-new",
			"at-new",
		]);
		expect(saved.get("tenant-1")?.refreshToken).toBe("new-rt");
		expect(counter.n).toBe(1);
	});

	test("a provider without initial tokens does not prevent a peer from seeding an empty store", async () => {
		const store = new InMemoryTokenStore();
		const { fetch, counter } = stubFetch(() => tokenResponse({ refresh_token: "new-rt" }));
		const options = {
			clientId: "cid",
			clientSecret: "sec",
			mode: "authorization_code" as const,
			store,
			storeKey: "tenant-1",
			fetch,
		};
		const restored = new OAuthAuth(options);
		const seeded = new OAuthAuth({
			...options,
			tokens: {
				accessToken: "old-at",
				refreshToken: "old-rt",
				tokenType: "bearer",
				expiresAt: 0,
			},
		});

		const [, fromSeed] = await Promise.allSettled([
			restored.getAccessToken(),
			seeded.getAccessToken(),
		]);
		expect(fromSeed).toEqual({ status: "fulfilled", value: "at-new" });
		expect(store.get("tenant-1")?.refreshToken).toBe("new-rt");
		expect(counter.n).toBe(1);
	});

	test("client_credentials uses a concurrent peer's live seed before starting a grant", async () => {
		const saved = new InMemoryTokenStore();
		const store: TokenStore = {
			async get(key) {
				return saved.get(key);
			},
			async set(key, tokens) {
				saved.set(key, tokens);
			},
		};
		const { fetch, counter } = stubFetch(() => new Response(null, { status: 503 }));
		const options = {
			clientId: "cid",
			clientSecret: "sec",
			mode: "client_credentials" as const,
			store,
			fetch,
		};
		const initial = {
			accessToken: "initial-at",
			tokenType: "bearer",
			expiresAt: Date.now() + 120_000,
		};
		const unseeded = new OAuthAuth(options);
		const seeded = new OAuthAuth({ ...options, tokens: initial });

		expect(await Promise.all([unseeded.getAccessToken(), seeded.getAccessToken()])).toEqual([
			"initial-at",
			"initial-at",
		]);
		expect(saved.get("oauth:cid")).toEqual(initial);
		expect(counter.n).toBe(0);
	});

	test.each(["seed", "grant"])(
		"reads a published token while a concurrent %s is waiting for the store",
		async (operation) => {
			const saved = new InMemoryTokenStore();
			const initial = {
				accessToken: "seed-at",
				tokenType: "bearer",
				expiresAt: Date.now() + 120_000,
			};
			const isGrant = operation === "grant";
			if (isGrant) saved.set("oauth:cid", { ...initial, accessToken: "old-at" });

			const published = Promise.withResolvers<void>();
			const acknowledge = Promise.withResolvers<void>();
			const store: TokenStore = {
				get(key) {
					return saved.get(key);
				},
				async set(key, tokens) {
					saved.set(key, tokens);
					published.resolve();
					await acknowledge.promise;
				},
			};
			const { fetch, counter } = stubFetch(() => tokenResponse());
			const options = {
				clientId: "cid",
				clientSecret: "sec",
				mode: "client_credentials" as const,
				store,
				fetch,
			};
			const writer = new OAuthAuth({ ...options, tokens: initial });
			const reader = new OAuthAuth(options);
			const writing = isGrant ? writer.forceRefresh() : writer.getAccessToken();
			await published.promise;
			const refreshing = isGrant ? undefined : reader.forceRefresh();
			try {
				expect(await reader.getAccessToken()).toBe(isGrant ? "at-new" : "seed-at");
				expect(counter.n).toBe(isGrant ? 1 : 0);
			} finally {
				acknowledge.resolve();
				await Promise.all([writing, refreshing]);
			}
			expect(counter.n).toBe(1);
		},
	);

	test.each(["forceRefresh", "earlier refresh threshold"])(
		"refreshes a live seed with %s",
		async (strategy) => {
			const saved = new InMemoryTokenStore();
			const seeding = Promise.withResolvers<void>();
			const resume = Promise.withResolvers<void>();
			const store: TokenStore = {
				get(key) {
					return saved.get(key);
				},
				async set(key, tokens) {
					if (tokens.accessToken === "initial-at") {
						seeding.resolve();
						await resume.promise;
					}
					saved.set(key, tokens);
				},
			};
			const { fetch, counter } = stubFetch(() => tokenResponse({ refresh_token: "new-rt" }));
			const options = {
				clientId: "cid",
				clientSecret: "sec",
				mode: "authorization_code" as const,
				store,
				storeKey: "tenant-1",
				tokens: {
					accessToken: "initial-at",
					refreshToken: "initial-rt",
					tokenType: "bearer",
					expiresAt: Date.now() + 30_000,
				},
				fetch,
			};
			const first = new OAuthAuth({ ...options, refreshAheadMs: 0 });
			const second = new OAuthAuth(options);

			const reading = first.getAccessToken();
			await seeding.promise;
			const refreshing =
				strategy === "forceRefresh"
					? second.forceRefresh().then((tokens) => tokens.accessToken)
					: second.getAccessToken();
			resume.resolve();

			const [read, refreshed] = await Promise.all([reading, refreshing]);
			expect(read).toBe("initial-at");
			expect(refreshed).toBe("at-new");
			expect(counter.n).toBe(1);
		},
	);
});
