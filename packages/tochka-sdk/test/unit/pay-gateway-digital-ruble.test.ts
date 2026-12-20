import { expect, test } from "bun:test";
import { TochkaUnknownOutcomeError } from "../../src/errors/index.js";
import { PayGatewayClient } from "../../src/pay-gateway/index.js";

test("digital ruble account linking sends the tokenization purpose and unwraps the result", async () => {
	const request = { paymentToken: { tokenizationPurpose: "Подписка" }, merchantQrcId: "link-123" };
	const link = { qrcId: "q1", payload: "https://qr.nspk.ru/q1", isTest: true };
	const accepted = {
		qrcId: link.qrcId,
		status: "ACCEPTED" as const,
		token: "token",
		metadata: "{}",
	};
	const client = new PayGatewayClient({
		token: "jwt",
		baseUrl: "https://pay.example",
		fetch: (async (url: RequestInfo | URL, init?: RequestInit) => {
			if (init?.method === "POST") {
				expect(JSON.parse(String(init.body))).toEqual({ Data: request });
				expect(new Headers(init.headers).get("Signature")).toBeNull();
				return Response.json({ Data: link });
			}
			expect(new URL(String(url)).searchParams.get("qrcIdType")).toBe("NSPK");
			return Response.json({ Data: accepted });
		}) as unknown as typeof fetch,
	});
	const created = await client.digitalRubleTokenization.create({ siteUid: "site", ...request });
	expect(created).toEqual(link);
	expect(await client.digitalRubleTokenization.getResult("site", created.qrcId, "NSPK")).toEqual(
		accepted,
	);
});

test.each(["WAITING", "CANCELED"])(
	"digital ruble result preserves %s without a token",
	async (status) => {
		const result = { status, metadata: "{}", qrcId: "q1" };
		const client = new PayGatewayClient({
			token: "jwt",
			baseUrl: "https://pay.example",
			fetch: (async () => Response.json({ Data: result })) as unknown as typeof fetch,
		});
		expect(await client.digitalRubleTokenization.getResult("site", "q1", "NSPK")).toEqual(result);
	},
);

test("digital ruble tokenization creation never retries a lost response body, even with POST retries enabled", async () => {
	let calls = 0;
	const client = new PayGatewayClient({
		token: "jwt",
		baseUrl: "https://pay.example",
		retry: { retryableMethods: new Set(["POST"]), maxAttempts: 2, initialDelayMs: 0 },
		fetch: (async () => {
			calls += 1;
			return new Response(
				new ReadableStream({
					start(controller) {
						controller.error(new TypeError("connection reset"));
					},
				}),
			);
		}) as unknown as typeof fetch,
	});
	await expect(
		client.digitalRubleTokenization.create({
			siteUid: "site",
			paymentToken: { tokenizationPurpose: "Подписка" },
		}),
	).rejects.toBeInstanceOf(TochkaUnknownOutcomeError);
	expect(calls).toBe(1);
});
