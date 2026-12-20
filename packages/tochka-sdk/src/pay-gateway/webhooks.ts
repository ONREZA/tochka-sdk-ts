/**
 * Входящие вебхуки Pay Gateway. Тело запроса — JWT RS256; после проверки
 * подписи payload валидируется по дискриминаторам официальной OpenAPI.
 */

import type { components, paths } from "../_generated/pay-gateway.js";
import { isObject } from "../core/response.js";
import {
	type VerifyWebhookOptions,
	verifyWebhookJwt,
	WebhookVerificationError,
} from "../webhooks/verify-core.js";
import type { SbpTokenizationResult } from "./sbp.js";

export type { VerifyWebhookOptions, WebhookVerificationReason } from "../webhooks/verify-core.js";
export { WebhookVerificationError } from "../webhooks/verify-core.js";

type Schemas = components["schemas"];
type NotificationPath = Extract<keyof paths, `/merchant-notifications-url/${string}`>;
type GatewayNotification =
	paths[NotificationPath]["post"]["requestBody"]["content"]["application/json"];

/** Источник причины отклонения операции. */
export type PayGatewayReasonSource =
	"PROCESSING" | "ACQUIRER" | "PAY_SYSTEM" | "ISSUER" | "MPI" | "FRAUD" | (string & {});

/** Коды отклонения, применимые к СБП-операциям. */
export type PayGatewaySbpReasonCode =
	| "INTERNAL_ERROR"
	| "TECH_ERROR"
	| "LIMIT_EXCEEDED"
	| "OPERATION_NOT_SUPPORTED"
	| "PAYMENT_NOT_FOUND"
	| "NOT_PERMITTED"
	| "INTEGRATION_ERROR"
	| "VALIDATION_ERROR"
	| "TOO_MANY_REQUESTS"
	| "INSUFFICIENT_FUNDS"
	| "SUSPECTED_FRAUD"
	| "QR_CODE_NOT_FOUND"
	| "GATEWAY_TIMEOUT"
	| "UNEXPECTED_GATEWAY_RESPONSE"
	| "SUBSCRIPTION_REJECTED_BY_PAYER"
	| "SUBSCRIPTION_TOKEN_NOT_FOUND"
	| "PAYMENT_EXECUTION_REJECTED"
	| "REFUND_AMOUNT_EXCEEDS_PAYMENT_AMOUNT"
	| "PAYER_BANK_TIMEOUT"
	| "REFUND_ID_ALREADY_TAKEN"
	| (string & {});

type TokenizationNotification = Omit<
	Schemas["TokenizationDecisionNotification"],
	"event" | "payloadType" | "payload"
>;

export type SbpTokenIssuedWebhook = TokenizationNotification & {
	event: "sbp-token-issued";
	payloadType: "sbp-tokenization-decision";
	payload: Extract<SbpTokenizationResult, { status: "ACCEPTED" }>;
};

export type SbpTokenDeclinedWebhook = TokenizationNotification & {
	event: "sbp-token-declined";
	payloadType: "sbp-tokenization-decision";
	payload: Schemas["Rejected"];
};

export type DigitalRubleTokenIssuedWebhook = TokenizationNotification & {
	event: "digital-ruble-token-issued";
	payloadType: "digital-ruble-tokenization-decision";
	payload: Schemas["Accepted"];
};

export type DigitalRubleTokenRevokedWebhook = TokenizationNotification & {
	event: "digital-ruble-token-revoked";
	payloadType: "digital-ruble-tokenization-decision";
	payload: Schemas["Canceled"];
};

export type PaymentUpdatedWebhook = Schemas["PaymentUpdatedNotification"];
export type CaptureUpdatedWebhook = Schemas["CaptureUpdatedNotification"];
export type RefundUpdatedWebhook = Schemas["RefundUpdatedNotification"];
export type TokenDeactivatedWebhook = Schemas["TokenDeactivationNotification"];

type OperationNotification = PaymentUpdatedWebhook | CaptureUpdatedWebhook | RefundUpdatedWebhook;

/** Дискриминированный union всех webhook-событий Pay Gateway. */
export type PayGatewayWebhookEvent =
	| SbpTokenIssuedWebhook
	| SbpTokenDeclinedWebhook
	| DigitalRubleTokenIssuedWebhook
	| DigitalRubleTokenRevokedWebhook
	| OperationNotification
	| TokenDeactivatedWebhook;

export type PayGatewayWebhookEventName = PayGatewayWebhookEvent["event"];

const PAYLOAD_TYPES = {
	"sbp-token-issued": "sbp-tokenization-decision",
	"sbp-token-declined": "sbp-tokenization-decision",
	"digital-ruble-token-issued": "digital-ruble-tokenization-decision",
	"digital-ruble-token-revoked": "digital-ruble-tokenization-decision",
	"payment-updated": "payment",
	"capture-updated": "capture",
	"refund-updated": "refund",
	"token-deactivated": "card-token-deactivation",
} satisfies {
	[Event in GatewayNotification["event"]]: Extract<
		PayGatewayWebhookEvent,
		{ event: Event }
	>["payloadType"];
};

const THREE_DS_FLOW_TYPES = Object.keys({
	THREE_DS_V1: true,
	THREE_DS_V2_FRICTIONLESS: true,
	THREE_DS_V2_CHALLENGE: true,
	NON_THREE_DS: true,
} satisfies Record<NonNullable<Schemas["CardPaymentMethodResult"]["threeDsFlowType"]>, true>);
const PAYMENT_METHOD_TYPES = Object.keys({
	CARD: true,
	SBP_CUSTOMER_PRESENTED_QR: true,
	SBP: true,
	SBP_TOKEN: true,
	SAVED_CARD: true,
	SBP_CASH_REGISTER_QRC: true,
	DIGITAL_RUBLE: true,
	DIGITAL_RUBLE_TOKEN: true,
	DIGITAL_RUBLE_CASH_REGISTER_QRC: true,
	YANDEX: true,
} satisfies Record<PaymentUpdatedWebhook["payload"]["paymentMethod"]["type"], true>);
const REFUND_METHOD_TYPES = Object.keys({
	CARD: true,
	SBP_CUSTOMER_PRESENTED_QR: true,
	SBP: true,
	SBP_TOKEN: true,
	SBP_CASH_REGISTER_QRC: true,
	DIGITAL_RUBLE: true,
	DIGITAL_RUBLE_TOKEN: true,
	DIGITAL_RUBLE_CASH_REGISTER_QRC: true,
} satisfies Record<
	NonNullable<RefundUpdatedWebhook["payload"]["refundMethodResult"]>["type"],
	true
>);
const RECOMMENDATION_TYPES = Object.keys({
	RETRY_WITH_ANOTHER_METHOD: true,
	ONE_RETRY_IN_THREE_DAYS: true,
	TWO_RETRIES_IN_THREE_DAYS: true,
	STOP_PAYMENTS_AND_CANCEL_SUBSCRIPTION: true,
} satisfies Record<NonNullable<Schemas["Declined"]["recommendation"]>["type"], true>);
const STATUS_VALUES = Object.keys({
	COMPLETED: true,
	DECLINED: true,
	WAITING: true,
} satisfies Record<OperationNotification["payload"]["status"]["value"], true>);

/** Проверить подпись и распарсить webhook Pay Gateway. */
export async function verifyPayGatewayWebhook(
	rawBody: string,
	options: VerifyWebhookOptions = {},
): Promise<PayGatewayWebhookEvent> {
	const payload = await verifyWebhookJwt(rawBody, options);
	const event = payload.event;
	if (typeof event !== "string" || !Object.hasOwn(PAYLOAD_TYPES, event)) {
		throw shapeError("Unknown or missing Pay Gateway webhook event");
	}
	const eventName: PayGatewayWebhookEventName = event as keyof typeof PAYLOAD_TYPES;
	if (payload.payloadType !== PAYLOAD_TYPES[eventName]) {
		throw shapeError(`Expected payloadType=${PAYLOAD_TYPES[eventName]} for event=${eventName}`);
	}
	assertEnum(payload, "version", ["1.0"]);
	assertString(payload, "siteUid");
	assertString(payload, "createdAt");
	assertRecord(payload.payload, "payload");

	if (
		eventName === "sbp-token-issued" ||
		eventName === "sbp-token-declined" ||
		eventName === "digital-ruble-token-issued" ||
		eventName === "digital-ruble-token-revoked"
	) {
		assertStrings(payload.payload, ["qrcId", "metadata"]);
		assertOptionalString(payload.payload, "merchantQrcId");
		if (eventName === "sbp-token-declined") {
			assertEnum(payload.payload, "status", ["REJECTED"]);
		} else {
			assertEnum(payload.payload, "status", [
				eventName === "digital-ruble-token-revoked" ? "CANCELED" : "ACCEPTED",
			]);
			assertString(payload.payload, "token");
			if (eventName === "sbp-token-issued") assertString(payload.payload, "memberId");
			if (eventName === "digital-ruble-token-issued")
				assertOptionalString(payload.payload, "memberId");
		}
	} else if (eventName === "token-deactivated") {
		assertStrings(payload.payload, ["account", "token"]);
		assertOptionalString(payload.payload, "trn");
	} else if (eventName === "capture-updated") {
		assertString(payload, "paymentUid");
		assertOptionalString(payload, "invoiceUid");
		assertCapturePayload(payload.payload);
	} else if (eventName === "refund-updated") {
		assertString(payload, "paymentUid");
		assertOptionalString(payload, "invoiceUid");
		assertRefundPayload(payload.payload);
	} else {
		assertOptionalString(payload, "invoiceUid");
		assertPaymentPayload(payload.payload);
	}

	return payload as unknown as PayGatewayWebhookEvent;
}

function assertOperation(payload: Record<string, unknown>): void {
	assertMoney(payload.amount, "amount");
	assertStatus(payload.status);
	assertOptionalStrings(payload, ["callbackUrl", "comment"]);
}

function assertPaymentPayload(payload: Record<string, unknown>): void {
	assertStrings(payload, ["paymentUid", "createdDateTime", "metadata"]);
	assertOperation(payload);
	assertMoney(payload.refundedAmount, "refundedAmount");
	assertChargebackSummary(payload.chargebackSummary);
	assertPaymentMethod(payload.paymentMethod);
	assertBoolean(payload, "isTest");
	assertOptionalString(payload, "orderUid");
	const { customer, requirements } = payload;
	if (customer !== undefined) {
		assertRecord(customer, "customer");
		assertOptionalStrings(customer, [
			"account",
			"email",
			"phone",
			"firstName",
			"middleName",
			"lastName",
			"simpleAddress",
			"fingerprint",
		]);
		if (customer.address !== undefined) {
			assertRecord(customer.address, "customer.address");
			assertOptionalStrings(customer.address, ["city", "country", "region", "details"]);
		}
	}
	if (requirements !== undefined) {
		assertRecord(requirements, "requirements");
		assertString(requirements, "type");
		if ("paymentUrl" in requirements) {
			if ("acsUrl" in requirements || "paReq" in requirements)
				throw shapeError("Conflicting payment requirements");
			assertString(requirements, "paymentUrl");
		} else assertStrings(requirements, ["acsUrl", "paReq"]);
	}
}

function assertCapturePayload(payload: Record<string, unknown>): void {
	assertStrings(payload, ["captureUid", "createdDateTime"]);
	assertOperation(payload);
}

function assertRefundPayload(payload: Record<string, unknown>): void {
	assertStrings(payload, ["refundUid", "createdDateTime", "metadata"]);
	assertOperation(payload);
	if (payload.refundMethodResult !== undefined) {
		const result = payload.refundMethodResult;
		assertRecord(result, "refundMethodResult");
		assertEnum(result, "type", REFUND_METHOD_TYPES);
		if (result.type === "CARD") {
			assertBoolean(result, "isReversal");
			assertOptionalString(result, "rrn");
			assertOptionalString(result, "authCode");
		} else if (
			result.type === "DIGITAL_RUBLE" ||
			result.type === "DIGITAL_RUBLE_TOKEN" ||
			result.type === "DIGITAL_RUBLE_CASH_REGISTER_QRC"
		) {
			assertOptionalString(result, "operationId");
		} else {
			assertOptionalString(result, "nspkTransactionId");
		}
	}
}

function assertMoney(value: unknown, name: string): void {
	assertRecord(value, name);
	assertStrings(value, ["amount", "currency"]);
}

function assertChargebackSummary(value: unknown): void {
	assertRecord(value, "chargebackSummary");
	assertMoney(value.chargedAmount, "chargebackSummary.chargedAmount");
	assertMoney(value.reversedAmount, "chargebackSummary.reversedAmount");
}

function assertPaymentMethod(value: unknown): void {
	assertRecord(value, "paymentMethod");
	assertEnum(value, "type", PAYMENT_METHOD_TYPES);
	switch (value.type) {
		case "CARD":
		case "SAVED_CARD":
			assertEnum(value, "captureMode", ["AUTO", "MANUAL"]);
			assertMoney(value.capturedAmount, "paymentMethod.capturedAmount");
			assertOptionalStrings(value, ["rrn", "authCode", "expirationDate"]);
			if (value.type === "SAVED_CARD") {
				assertString(value, "token");
				assertOptionalString(value, "maskedPan");
				return;
			}
			assertString(value, "maskedPan");
			assertOptionalString(value, "holderName");
			if (value.threeDsFlowType !== undefined)
				assertEnum(value, "threeDsFlowType", THREE_DS_FLOW_TYPES);
			if (value.tokenizationCredentials !== undefined) {
				const credentials = value.tokenizationCredentials;
				assertRecord(credentials, "tokenizationCredentials");
				assertOptionalString(credentials, "trn");
				if (credentials.token !== undefined) {
					assertRecord(credentials.token, "tokenizationCredentials.token");
					assertString(credentials.token, "value");
				}
			}
			return;
		case "YANDEX":
			assertEnum(value, "cardCaptureMode", ["AUTO", "MANUAL"]);
			assertMoney(value.capturedAmount, "paymentMethod.capturedAmount");
			assertYandexCart(value.cart);
			return;
	}
	assertString(value, "qrcId");
	assertOptionalString(value, "merchantQrcId");
	if (value.type === "SBP_CASH_REGISTER_QRC" || value.type === "DIGITAL_RUBLE_CASH_REGISTER_QRC")
		assertString(value, "activationUid");
	if (
		value.type === "DIGITAL_RUBLE" ||
		value.type === "DIGITAL_RUBLE_TOKEN" ||
		value.type === "DIGITAL_RUBLE_CASH_REGISTER_QRC"
	)
		assertOptionalString(value, "operationId");
	else {
		assertOptionalString(value, "nspkTransactionId");
		if (value.type === "SBP" || value.type === "SBP_CASH_REGISTER_QRC")
			assertOptionalStrings(value, ["payerName", "payerPhoneNumber"]);
	}
}

function assertYandexCart(value: unknown): void {
	if (!Array.isArray(value)) throw shapeError("Expected paymentMethod.cart to be an array");
	for (const item of value) {
		assertRecord(item, "paymentMethod.cart item");
		assertStrings(item, ["productId", "title"]);
		if (!Number.isFinite(item.quantity) || !Number.isFinite(item.total)) {
			throw shapeError("Expected paymentMethod.cart item quantity and total to be numbers");
		}
	}
}

function assertStatus(value: unknown): void {
	assertRecord(value, "status");
	assertEnum(value, "value", STATUS_VALUES);
	assertString(value, "changedDateTime");
	if (value.value === "DECLINED") {
		assertStrings(value, ["reasonCode", "reasonMessage", "reasonSource"]);
		assertOptionalString(value, "psErrorCode");
		if (value.recommendation !== undefined) {
			assertRecord(value.recommendation, "status.recommendation");
			assertEnum(value.recommendation, "type", RECOMMENDATION_TYPES);
		}
	}
}

function assertRecord(value: unknown, name: string): asserts value is Record<string, unknown> {
	if (!isObject(value)) {
		throw shapeError(`Expected ${name} to be an object`);
	}
}

function assertString(record: Record<string, unknown>, field: string): void {
	if (typeof record[field] !== "string") {
		throw shapeError(`Expected ${field} to be a string`);
	}
}

function assertStrings(record: Record<string, unknown>, fields: readonly string[]): void {
	for (const field of fields) assertString(record, field);
}

function assertOptionalStrings(record: Record<string, unknown>, fields: readonly string[]): void {
	for (const field of fields) assertOptionalString(record, field);
}

function assertOptionalString(record: Record<string, unknown>, field: string): void {
	if (record[field] !== undefined && typeof record[field] !== "string") {
		throw shapeError(`Expected ${field} to be a string`);
	}
}

function assertBoolean(record: Record<string, unknown>, field: string): void {
	if (typeof record[field] !== "boolean") {
		throw shapeError(`Expected ${field} to be a boolean`);
	}
}

function assertEnum(
	record: Record<string, unknown>,
	field: string,
	values: readonly string[],
): void {
	if (typeof record[field] !== "string" || !values.includes(record[field])) {
		throw shapeError(`Expected ${field} to be one of: ${values.join(", ")}`);
	}
}

function shapeError(message: string): WebhookVerificationError {
	return new WebhookVerificationError(message, "payload_shape");
}
