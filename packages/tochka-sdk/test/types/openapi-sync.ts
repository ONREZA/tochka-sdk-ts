import type { components } from "../../src/_generated/pay-gateway.js";
import type {
	AcquiringRegistry,
	ConsentCreateRequest,
	PaymentForSign,
	SbpCustomerInfo,
} from "../../src/index.js";
import type {
	CreateCashRegisterQrcRequest,
	CreateDigitalRubleTokenizationRequest,
	CreateSbpFunctionalLinkRequest,
	DigitalRubleTokenizationResult,
	PayGatewayOperation,
	PayGatewayPaymentMethod,
	RefundRetryRequest,
	TokenDeactivatedWebhook,
} from "../../src/pay-gateway/index.js";

const dynamic: CreateSbpFunctionalLinkRequest = {
	siteUid: "s",
	qrcType: "DYNAMIC",
	amount: { amount: "1.00", currency: "RUB" },
};
const staticCode: CreateSbpFunctionalLinkRequest = { siteUid: "s", qrcType: "STATIC" };
const cashRegister: CreateCashRegisterQrcRequest = { merchantQrcId: "merchant-qrc-1" };
const rawDynamic: components["schemas"]["QRCodeDynamic"] = {
	qrcType: "DYNAMIC",
	amount: { amount: "1.00", currency: "RUB" },
};
const rawStatic: components["schemas"]["QRCodeStatic"] = { qrcType: "STATIC" };
const rawCashRegister: components["schemas"]["CreateCashRegisterQrCodeRequest"] = {};
const digitalCode: CreateSbpFunctionalLinkRequest = {
	siteUid: "s",
	qrcType: "DYNAMIC",
	amount: { amount: "1.00", currency: "RUB" },
	paymentMethods: ["SBP", "DIGITAL_RUBLE"],
	paymentPageUrl: "https://shop.example/pay",
	customer: { fingerprint: "3fa85f64-5717-4562-b3fc-2c963f66afa6" },
};
const retry: RefundRetryRequest = {
	refundMethod: { type: "CARD", pan: "4111111111111111", cvv2: "123", expirationDate: "12/28" },
};
const tokenDeactivation: TokenDeactivatedWebhook = {
	version: "1.0",
	siteUid: "s",
	event: "token-deactivated",
	createdAt: "2026-11-01T00:00:00Z",
	payloadType: "card-token-deactivation",
	payload: { account: "account", token: "token" },
};

function readDigitalOperation(operation: PayGatewayOperation): string | undefined {
	if (operation.paymentMethod.type === "DIGITAL_RUBLE") return operation.paymentMethod.operationId;
	if (operation.paymentMethod.type === "DIGITAL_RUBLE_CASH_REGISTER_QRC")
		return operation.paymentMethod.activationUid;
	return undefined;
}

const digitalRubleTokenization: CreateDigitalRubleTokenizationRequest = {
	siteUid: "s",
	paymentToken: { tokenizationPurpose: "Подписка" },
};
const digitalRubleToken: PayGatewayPaymentMethod = { type: "DIGITAL_RUBLE_TOKEN", token: "token" };
const yandex: PayGatewayPaymentMethod = {
	type: "YANDEX",
	cardCaptureMode: "AUTO",
	cart: [{ productId: "p1", title: "Product", quantity: 1, total: 1 }],
	successUrl: "https://shop.example/success",
	declineUrl: "https://shop.example/decline",
};
// @ts-expect-error Yandex fields alone cannot satisfy a CARD request.
const invalidCard: PayGatewayPaymentMethod = { ...yandex, type: "CARD" };

function readDigitalRubleToken(result: DigitalRubleTokenizationResult): string | undefined {
	if (result.status === "ACCEPTED") return result.token;
	return undefined;
}

function readPaymentMethod(operation: PayGatewayOperation): string | undefined {
	if (operation.paymentMethod.type === "CARD") return operation.paymentMethod.maskedPan;
	if (operation.paymentMethod.type === "YANDEX") return operation.paymentMethod.cardCaptureMode;
	return undefined;
}

function readPaymentUrl(operation: PayGatewayOperation): string | undefined {
	const { requirements } = operation;
	if (!requirements) return undefined;
	return "paymentUrl" in requirements ? requirements.paymentUrl : requirements.acsUrl;
}

function readExistingResponseCaptureMode(
	config: components["schemas"]["CardConfig"],
): "AUTO" | "MANUAL" {
	return config.captureMode;
}

const permissions: ConsentCreateRequest["permissions"] = [
	"ReadCustomerDataMcp",
	"CreatePaymentForSignMcp",
	"ReadFeedbackData",
	"EditFeedbackData",
	"ManageClicquotData",
	"ManageInvoiceDataMcp",
];

function readMainApiUpdates(
	payment: PaymentForSign,
	customer: SbpCustomerInfo,
): (string | undefined)[] {
	return [payment.gisPhoneNumber, payment.gisEmail, customer.DigitalRubleWallet?.walletId];
}

function readRegistryDigitalPayment(registry: AcquiringRegistry): boolean {
	return registry.Registry.some((entry) => entry.paymentType === "digitalRuble");
}

void [
	dynamic,
	staticCode,
	cashRegister,
	rawDynamic,
	rawStatic,
	rawCashRegister,
	digitalCode,
	retry,
	tokenDeactivation,
	readDigitalOperation,
	digitalRubleTokenization,
	digitalRubleToken,
	yandex,
	invalidCard,
	readDigitalRubleToken,
	readPaymentMethod,
	readPaymentUrl,
	readExistingResponseCaptureMode,
	permissions,
	readMainApiUpdates,
	readRegistryDigitalPayment,
];
