import { describe, expect, test } from "bun:test";
import { generateKeyPair, SignJWT } from "jose";
import { verifyPayGatewayWebhook, WebhookVerificationError } from "../../src/pay-gateway/index.js";

async function makeKeypair() {
	return generateKeyPair("RS256", { modulusLength: 2048 });
}

function sign(privateKey: CryptoKey, payload: Record<string, unknown>): Promise<string> {
	return new SignJWT(payload).setProtectedHeader({ alg: "RS256" }).sign(privateKey);
}

const CREATED_AT = "2026-07-27T12:00:00Z";

function money(amount = "100.00") {
	return { amount, currency: "RUB" };
}

function completedStatus() {
	return { value: "COMPLETED", changedDateTime: CREATED_AT };
}

const yandexPaymentMethod = {
	type: "YANDEX",
	cardCaptureMode: "AUTO",
	capturedAmount: money(),
} as const;
const yandexCart = [{ productId: "sku-1", title: "Product", quantity: 2, total: 100 }];

function paymentPayload() {
	return {
		paymentUid: "p1",
		createdDateTime: CREATED_AT,
		amount: money(),
		refundedAmount: money("0.00"),
		chargebackSummary: {
			chargedAmount: money("0.00"),
			reversedAmount: money("0.00"),
		},
		paymentMethod: { type: "SBP", qrcId: "q1" },
		status: completedStatus(),
		isTest: true,
		metadata: "{}",
	};
}

describe("verifyPayGatewayWebhook", () => {
	test("token-deactivated accepts the card token payload with optional trn", async () => {
		const { privateKey, publicKey } = await makeKeypair();
		for (const details of [{}, { trn: "872635123" }]) {
			const payload = {
				account: "account",
				token: "3fa85f64-5717-4562-b3fc-2c963f66afa6",
				...details,
			};
			const jwt = await sign(privateKey, {
				version: "1.0",
				siteUid: "site-1",
				createdAt: CREATED_AT,
				event: "token-deactivated",
				payloadType: "card-token-deactivation",
				payload,
			});
			const event = await verifyPayGatewayWebhook(jwt, { keySource: { key: publicKey } });
			if (event.event !== "token-deactivated") expect.unreachable();
			expect(event.payload).toEqual(payload);
			expect(event.payload.token).toBe(payload.token);
		}
	});

	test("token-deactivated rejects malformed payloads and mismatched payloadType", async () => {
		const { privateKey, publicKey } = await makeKeypair();
		for (const invalid of [
			{ payload: { token: "token" } },
			{ payload: { account: "account" } },
			{ payload: { account: 1, token: "token" } },
			{ payload: { account: "account", token: null } },
			{ payload: { account: "account", token: "token", trn: 1 } },
			{ payload: { account: "account", token: "token", trn: null } },
			{ payload: { account: "account", token: "token" }, payloadType: "payment" },
		]) {
			const jwt = await sign(privateKey, {
				version: "1.0",
				siteUid: "site-1",
				createdAt: CREATED_AT,
				event: "token-deactivated",
				payloadType: "card-token-deactivation",
				...invalid,
			});
			await expect(
				verifyPayGatewayWebhook(jwt, { keySource: { key: publicKey } }),
			).rejects.toMatchObject({ reason: "payload_shape" });
		}
	});

	for (const paymentMethod of [
		{ type: "DIGITAL_RUBLE", qrcId: "q1", operationId: "digital-operation-1" },
		{ type: "DIGITAL_RUBLE_TOKEN", qrcId: "q1", operationId: "op", merchantQrcId: "m1" },
		{
			type: "DIGITAL_RUBLE_CASH_REGISTER_QRC",
			qrcId: "q1",
			operationId: "digital-operation-1",
			activationUid: "a1",
		},
		{ ...yandexPaymentMethod, cart: yandexCart },
	] as const) {
		test(`payment-updated принимает ${paymentMethod.type} и сохраняет результат`, async () => {
			const { privateKey, publicKey } = await makeKeypair();
			const payload = {
				...paymentPayload(),
				paymentMethod,
			};
			const jwt = await sign(privateKey, {
				version: "1.0",
				siteUid: "site-1",
				createdAt: CREATED_AT,
				event: "payment-updated",
				payloadType: "payment",
				payload,
			});
			const event = await verifyPayGatewayWebhook(jwt, { keySource: { key: publicKey } });
			if (event.event !== "payment-updated") expect.unreachable();
			expect(event.payload.paymentMethod).toEqual(payload.paymentMethod);
		});
	}

	test("digital ruble and Yandex payment methods validate their fields", async () => {
		const { privateKey, publicKey } = await makeKeypair();
		for (const paymentMethod of [
			{ type: "DIGITAL_RUBLE" },
			{ type: "DIGITAL_RUBLE_TOKEN" },
			{ type: "DIGITAL_RUBLE_TOKEN", qrcId: "q1", operationId: null },
			{ type: "DIGITAL_RUBLE_TOKEN", qrcId: "q1", merchantQrcId: 1 },
			{ type: "DIGITAL_RUBLE", qrcId: "q1", operationId: 1 },
			{ type: "DIGITAL_RUBLE_CASH_REGISTER_QRC", qrcId: "q1" },
			{ ...yandexPaymentMethod, cardCaptureMode: "INVALID", cart: yandexCart },
			{ type: "YANDEX", cardCaptureMode: "AUTO", cart: yandexCart },
			yandexPaymentMethod,
			{ ...yandexPaymentMethod, cart: null },
			{ ...yandexPaymentMethod, cart: yandexCart[0] },
			{ ...yandexPaymentMethod, cart: [{ ...yandexCart[0], productId: 1 }] },
			{ ...yandexPaymentMethod, cart: [{ ...yandexCart[0], title: undefined }] },
			{ ...yandexPaymentMethod, cart: [{ ...yandexCart[0], quantity: "2" }] },
			{ ...yandexPaymentMethod, cart: [{ ...yandexCart[0], total: "100" }] },
		]) {
			const jwt = await sign(privateKey, {
				version: "1.0",
				siteUid: "site-1",
				createdAt: CREATED_AT,
				event: "payment-updated",
				payloadType: "payment",
				payload: { ...paymentPayload(), paymentMethod },
			});
			await expect(
				verifyPayGatewayWebhook(jwt, { keySource: { key: publicKey } }),
			).rejects.toMatchObject({ reason: "payload_shape" });
		}
	});

	test("signed payment validates optional nested fields and both requirements shapes", async () => {
		const { privateKey, publicKey } = await makeKeypair();
		const verify = async (extra: Record<string, unknown>) => {
			const jwt = await sign(privateKey, {
				version: "1.0",
				siteUid: "site",
				createdAt: CREATED_AT,
				event: "payment-updated",
				payloadType: "payment",
				payload: { ...paymentPayload(), ...extra },
			});
			return verifyPayGatewayWebhook(jwt, { keySource: { key: publicKey } });
		};
		const card = {
			type: "CARD",
			maskedPan: "masked",
			captureMode: "AUTO",
			capturedAmount: money(),
		};
		for (const requirements of [
			{ type: "YANDEX", paymentUrl: "https://shop.example/pay" },
			{ type: "THREE_DS", acsUrl: "https://shop.example/auth", paReq: "request" },
		]) {
			const event = await verify({
				requirements,
				customer: { address: { city: "City" } },
				paymentMethod: {
					...card,
					threeDsFlowType: "THREE_DS_V1",
					tokenizationCredentials: { token: { value: "sample" } },
				},
			});
			expect(event.event).toBe("payment-updated");
		}
		for (const invalid of [
			{ requirements: null },
			{ requirements: { type: "mixed", paymentUrl: "url", acsUrl: "url", paReq: "request" } },
			{ requirements: { paymentUrl: "url" } },
			{ requirements: { type: "THREE_DS", acsUrl: "url" } },
			{ requirements: { type: "YANDEX", paymentUrl: false } },
			{ customer: [] },
			{ customer: { phone: 1 } },
			{ customer: { address: null } },
			{ customer: { address: { city: 1 } } },
			{ orderUid: 1 },
			{ comment: null },
			{ callbackUrl: false },
			{ paymentMethod: { ...card, threeDsFlowType: "INVALID" } },
			{ paymentMethod: { ...card, tokenizationCredentials: { token: {} } } },
			{ paymentMethod: { ...card, tokenizationCredentials: { trn: false } } },
			{ paymentMethod: { ...card, type: "SAVED_CARD", token: "sample", rrn: 1 } },
			{ paymentMethod: { type: "SBP", qrcId: "q", payerName: 1 } },
			{ paymentMethod: { type: "SBP_TOKEN", qrcId: "q", nspkTransactionId: false } },
		])
			await expect(verify(invalid)).rejects.toMatchObject({ reason: "payload_shape" });
	});

	test("DECLINED проверяет новый recommendation discriminator", async () => {
		const { privateKey, publicKey } = await makeKeypair();
		const envelope = {
			version: "1.0",
			siteUid: "site-1",
			createdAt: CREATED_AT,
			event: "payment-updated",
			payloadType: "payment",
		};
		const status = {
			value: "DECLINED",
			changedDateTime: CREATED_AT,
			reasonCode: "PAYMENT_EXECUTION_REJECTED",
			reasonMessage: "Declined",
			reasonSource: "ISSUER",
		};
		for (const type of [
			"RETRY_WITH_ANOTHER_METHOD",
			"ONE_RETRY_IN_THREE_DAYS",
			"TWO_RETRIES_IN_THREE_DAYS",
			"STOP_PAYMENTS_AND_CANCEL_SUBSCRIPTION",
		] as const) {
			const valid = await sign(privateKey, {
				...envelope,
				payload: { ...paymentPayload(), status: { ...status, recommendation: { type } } },
			});
			const event = await verifyPayGatewayWebhook(valid, { keySource: { key: publicKey } });
			if (event.event !== "payment-updated") expect.unreachable();
			if (event.payload.status.value !== "DECLINED") expect.unreachable();
			expect(event.payload.status.recommendation?.type).toBe(type);
		}
		for (const recommendation of [null, {}, { type: "UNKNOWN" }, { type: 1 }]) {
			const jwt = await sign(privateKey, {
				...envelope,
				payload: { ...paymentPayload(), status: { ...status, recommendation } },
			});
			await expect(
				verifyPayGatewayWebhook(jwt, { keySource: { key: publicKey } }),
			).rejects.toMatchObject({ reason: "payload_shape" });
		}
	});

	for (const [event, status] of [
		["digital-ruble-token-issued", "ACCEPTED"],
		["digital-ruble-token-revoked", "CANCELED"],
	] as const) {
		test(`${event} requires a matching signed decision and token`, async () => {
			const { privateKey, publicKey } = await makeKeypair();
			const payload = { qrcId: "q1", metadata: "{}", token: "token", status };
			const envelope = {
				version: "1.0",
				siteUid: "site",
				createdAt: CREATED_AT,
				event,
				payloadType: "digital-ruble-tokenization-decision",
				payload,
			};
			const verify = async (overrides: Record<string, unknown>) =>
				verifyPayGatewayWebhook(await sign(privateKey, { ...envelope, ...overrides }), {
					keySource: { key: publicKey },
				});
			expect(await verify({})).toMatchObject(envelope);
			for (const invalid of [
				{ payloadType: "sbp-tokenization-decision" },
				{ payload: { ...payload, status: status === "ACCEPTED" ? "CANCELED" : "ACCEPTED" } },
				{ payload: { ...payload, status: "WAITING" } },
				{ payload: { ...payload, token: undefined } },
				{ payload: { ...payload, metadata: null } },
				{ payload: { ...payload, qrcId: undefined } },
				{ payload: { ...payload, merchantQrcId: 1 } },
			]) {
				await expect(verify(invalid)).rejects.toMatchObject({ reason: "payload_shape" });
			}
			if (status === "ACCEPTED") {
				await expect(verify({ payload: { ...payload, memberId: 1 } })).rejects.toMatchObject({
					reason: "payload_shape",
				});
				await expect(
					verify({ event: "sbp-token-issued", payloadType: "sbp-tokenization-decision" }),
				).rejects.toMatchObject({ reason: "payload_shape" });
			}
		});
	}

	test("sbp-token-issued → дискриминированный event с token", async () => {
		const { privateKey, publicKey } = await makeKeypair();
		const jwt = await sign(privateKey, {
			version: "1.0",
			siteUid: "site-1",
			createdAt: "2026-07-27T12:00:00Z",
			event: "sbp-token-issued",
			payloadType: "sbp-tokenization-decision",
			payload: {
				qrcId: "q1",
				token: "TKN",
				status: "ACCEPTED",
				metadata: "{}",
				memberId: "100000000001",
			},
		});
		const event = await verifyPayGatewayWebhook(jwt, { keySource: { key: publicKey } });
		expect(event.event).toBe("sbp-token-issued");
		if (event.event === "sbp-token-issued") {
			expect(event.payload.token).toBe("TKN");
			expect(event.payload.qrcId).toBe("q1");
		}
	});

	test("sbp-token-declined → типизированный REJECTED payload", async () => {
		const { privateKey, publicKey } = await makeKeypair();
		const jwt = await sign(privateKey, {
			version: "1.0",
			siteUid: "site-1",
			createdAt: "2026-07-27T12:00:00Z",
			event: "sbp-token-declined",
			payloadType: "sbp-tokenization-decision",
			payload: { qrcId: "q1", status: "REJECTED", metadata: "{}" },
		});
		const event = await verifyPayGatewayWebhook(jwt, { keySource: { key: publicKey } });
		expect(event.event).toBe("sbp-token-declined");
		if (event.event === "sbp-token-declined") {
			expect(event.payload.status).toBe("REJECTED");
		}
	});

	test("payment-updated → status.value", async () => {
		const { privateKey, publicKey } = await makeKeypair();
		const jwt = await sign(privateKey, {
			version: "1.0",
			siteUid: "site-1",
			createdAt: CREATED_AT,
			event: "payment-updated",
			payloadType: "payment",
			payload: paymentPayload(),
		});
		const event = await verifyPayGatewayWebhook(jwt, { keySource: { key: publicKey } });
		expect(event.event).toBe("payment-updated");
		if (event.event === "payment-updated") {
			expect(event.payload.status?.value).toBe("COMPLETED");
		}
	});

	test("capture-updated → полный обязательный payload", async () => {
		const { privateKey, publicKey } = await makeKeypair();
		const jwt = await sign(privateKey, {
			version: "1.0",
			siteUid: "site-1",
			createdAt: CREATED_AT,
			event: "capture-updated",
			payloadType: "capture",
			paymentUid: "p1",
			payload: {
				captureUid: "c1",
				createdDateTime: CREATED_AT,
				amount: money(),
				status: completedStatus(),
			},
		});

		const event = await verifyPayGatewayWebhook(jwt, { keySource: { key: publicKey } });
		expect(event.event).toBe("capture-updated");
	});

	test("refund-updated → полный обязательный payload", async () => {
		const { privateKey, publicKey } = await makeKeypair();
		const jwt = await sign(privateKey, {
			version: "1.0",
			siteUid: "site-1",
			createdAt: CREATED_AT,
			event: "refund-updated",
			payloadType: "refund",
			paymentUid: "p1",
			payload: {
				refundUid: "r1",
				createdDateTime: CREATED_AT,
				amount: money(),
				status: completedStatus(),
				metadata: "{}",
			},
		});

		const event = await verifyPayGatewayWebhook(jwt, { keySource: { key: publicKey } });
		expect(event.event).toBe("refund-updated");
	});

	test("refund-updated validates optional refund method result before typed access", async () => {
		const { privateKey, publicKey } = await makeKeypair();
		for (const refundMethodResult of [
			null,
			{},
			{ type: "UNKNOWN" },
			{ type: "SAVED_CARD" },
			{ type: "YANDEX" },
			{ type: "CARD" },
			{ type: "CARD", isReversal: "false" },
			{ type: "DIGITAL_RUBLE", operationId: 1 },
			{ type: "DIGITAL_RUBLE_TOKEN", operationId: 1 },
			{ type: "DIGITAL_RUBLE_CASH_REGISTER_QRC", operationId: null },
		]) {
			const jwt = await sign(privateKey, {
				version: "1.0",
				siteUid: "site-1",
				createdAt: CREATED_AT,
				event: "refund-updated",
				payloadType: "refund",
				paymentUid: "p1",
				payload: {
					refundUid: "r1",
					createdDateTime: CREATED_AT,
					amount: money(),
					status: completedStatus(),
					metadata: "{}",
					refundMethodResult,
				},
			});
			await expect(
				verifyPayGatewayWebhook(jwt, { keySource: { key: publicKey } }),
			).rejects.toMatchObject({ reason: "payload_shape" });
		}
	});

	test("refund-updated preserves digital-ruble results with optional operationId", async () => {
		const { privateKey, publicKey } = await makeKeypair();
		for (const type of [
			"DIGITAL_RUBLE",
			"DIGITAL_RUBLE_TOKEN",
			"DIGITAL_RUBLE_CASH_REGISTER_QRC",
		] as const) {
			for (const details of [{}, { operationId: "digital-operation-1" }]) {
				const refundMethodResult = { type, ...details };
				const jwt = await sign(privateKey, {
					version: "1.0",
					siteUid: "site-1",
					createdAt: CREATED_AT,
					event: "refund-updated",
					payloadType: "refund",
					paymentUid: "p1",
					payload: {
						refundUid: "r1",
						createdDateTime: CREATED_AT,
						amount: money(),
						status: completedStatus(),
						metadata: "{}",
						refundMethodResult,
					},
				});
				const event = await verifyPayGatewayWebhook(jwt, { keySource: { key: publicKey } });
				if (event.event !== "refund-updated") expect.unreachable();
				expect(event.payload.refundMethodResult).toEqual(refundMethodResult);
			}
		}
	});

	test("payment-updated проверяет весь обязательный payload", async () => {
		const { privateKey, publicKey } = await makeKeypair();
		const { amount: _amount, ...incompletePayload } = paymentPayload();
		const jwt = await sign(privateKey, {
			version: "1.0",
			siteUid: "site-1",
			createdAt: CREATED_AT,
			event: "payment-updated",
			payloadType: "payment",
			payload: incompletePayload,
		});

		await expect(
			verifyPayGatewayWebhook(jwt, { keySource: { key: publicKey } }),
		).rejects.toMatchObject({ reason: "payload_shape" });
	});

	test("неизвестный event → reason=payload_shape", async () => {
		const { privateKey, publicKey } = await makeKeypair();
		const jwt = await sign(privateKey, { event: "something-else", payload: {} });
		try {
			await verifyPayGatewayWebhook(jwt, { keySource: { key: publicKey } });
			expect.unreachable();
		} catch (err) {
			expect(err).toBeInstanceOf(WebhookVerificationError);
			expect((err as WebhookVerificationError).reason).toBe("payload_shape");
		}
	});

	test("payloadType обязан соответствовать event", async () => {
		const { privateKey, publicKey } = await makeKeypair();
		const jwt = await sign(privateKey, {
			event: "payment-updated",
			payloadType: "sbp-tokenization-decision",
			payload: {},
		});
		try {
			await verifyPayGatewayWebhook(jwt, { keySource: { key: publicKey } });
			expect.unreachable();
		} catch (err) {
			expect((err as WebhookVerificationError).reason).toBe("payload_shape");
		}
	});

	test("неверная подпись → reason=signature", async () => {
		const { privateKey } = await makeKeypair();
		const { publicKey: otherKey } = await makeKeypair();
		const jwt = await sign(privateKey, {
			event: "payment-updated",
			payloadType: "payment",
			payload: {},
		});
		try {
			await verifyPayGatewayWebhook(jwt, { keySource: { key: otherKey } });
			expect.unreachable();
		} catch (err) {
			expect(err).toBeInstanceOf(WebhookVerificationError);
			expect((err as WebhookVerificationError).reason).toBe("signature");
		}
	});
});
