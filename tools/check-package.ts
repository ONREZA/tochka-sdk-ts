#!/usr/bin/env bun
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";

const PACKAGE_ROOT = resolve(import.meta.dir, "..", "packages", "tochka-sdk");
const tempRoot = await mkdtemp("/var/tmp/tochka-sdk-package-");

try {
	const proc = Bun.spawn(["npm", "pack", "--silent", "--json", "--pack-destination", tempRoot], {
		cwd: PACKAGE_ROOT,
		stdout: "pipe",
		stderr: "inherit",
	});
	const output = await new Response(proc.stdout).text();
	const exitCode = await proc.exited;
	if (exitCode !== 0) throw new Error(`npm pack failed with exit code ${exitCode}`);

	type PackResult = Array<{
		filename?: string;
		files?: Array<{ path: string }>;
	}>;
	let result: PackResult | undefined;
	for (
		let start = output.lastIndexOf("[");
		start >= 0;
		start = start === 0 ? -1 : output.lastIndexOf("[", start - 1)
	) {
		try {
			const candidate = JSON.parse(output.slice(start)) as PackResult;
			if (Array.isArray(candidate) && candidate[0]?.filename) {
				result = candidate;
				break;
			}
		} catch {}
	}
	if (!result) throw new Error("Unable to parse npm pack metadata");
	const packed = result[0];
	const files = new Set(packed?.files?.map((file) => file.path) ?? []);
	const required = [
		"README.md",
		"LICENSE",
		"dist/index.js",
		"dist/index.d.ts",
		"dist/webhooks.js",
		"dist/webhooks.d.ts",
		"dist/pay-gateway.js",
		"dist/pay-gateway.d.ts",
		"dist/errors.js",
		"dist/errors.d.ts",
	];
	const missing = required.filter((file) => !files.has(file));
	if (missing.length > 0) {
		throw new Error(`Package is missing required files: ${missing.join(", ")}`);
	}
	const commonJsFiles = [...files].filter((file) => /\.(?:cjs|cts)(?:\.map)?$/.test(file));
	if (commonJsFiles.length > 0) {
		throw new Error(`Package contains CommonJS artifacts: ${commonJsFiles.join(", ")}`);
	}
	if (!packed?.filename) throw new Error("npm pack did not return a tarball filename");

	const consumerRoot = join(tempRoot, "consumer");
	await mkdir(consumerRoot);
	await Bun.write(join(consumerRoot, "package.json"), '{"private":true}\n');
	const install = Bun.spawn(
		[
			"npm",
			"install",
			"--ignore-scripts",
			"--no-package-lock",
			"--no-audit",
			"--no-fund",
			join(tempRoot, packed.filename),
		],
		{ cwd: consumerRoot, stdout: "inherit", stderr: "inherit" },
	);
	if ((await install.exited) !== 0) throw new Error("Fresh package installation failed");

	const smoke = [
		["@onreza/tochka-sdk", "TochkaClient"],
		["@onreza/tochka-sdk/webhooks", "verifyWebhook"],
		["@onreza/tochka-sdk/pay-gateway", "PayGatewayClient"],
		["@onreza/tochka-sdk/errors", "TochkaError"],
	] as const;
	const script = `
		const checks = ${JSON.stringify(smoke)};
		await Promise.all(checks.map(async ([name, symbol]) => {
			const esm = await import(name);
			if (typeof esm[symbol] !== "function") throw new Error(\`Missing ESM export \${name}.\${symbol}\`);
		}));
		const { TochkaClient } = await import("@onreza/tochka-sdk");
		const { TochkaUnknownOutcomeError } = await import("@onreza/tochka-sdk/errors");
		const bank = TochkaClient.sandbox({
			fetch: async (request) => request.url.endsWith("/account")
				? Response.json({ Data: { qrcId: "qr", accountId: "account" } })
				: new Response("{"),
		});
		const changed = await bank.sbp.cashboxQrCodes.changeAccount("qr", { accountId: "account" });
		if (changed.accountId !== "account") throw new Error("Missing QR account confirmation");
		const outcome = await bank.acquiring.payments.capture("op").catch(error => error);
		if (!(outcome instanceof TochkaUnknownOutcomeError)) throw new Error("Missing unknown outcome");
	`;
	for (const runtime of ["node", "bun"]) {
		const smokeProcess = Bun.spawn([runtime, "--input-type=module", "-e", script], {
			cwd: consumerRoot,
			stdout: "inherit",
			stderr: "inherit",
		});
		if ((await smokeProcess.exited) !== 0)
			throw new Error(`Packed import smoke test failed using ${runtime}`);
	}

	const consumerSource = `
import { TochkaClient, type ChangeCashboxAccountResponse, type ActivatedCashboxQrCode, type CashboxQrCodeStatus, type CashboxQrCodeOperation, type PaymentForSign, type SbpCustomerInfo } from "@onreza/tochka-sdk";
import { verifyWebhook, type IncomingDigitalRublePaymentWebhook, type TochkaWebhookEvent } from "@onreza/tochka-sdk/webhooks";
import { PayGatewayClient, type PayGatewayOperation, type CreateSbpFunctionalLinkRequest, type DigitalRubleTokenizationResult, type DigitalRubleTokenIssuedWebhook, type DigitalRubleTokenRevokedWebhook, type PayGatewayWebhookEvent, type SbpTokenizationResult } from "@onreza/tochka-sdk/pay-gateway";
import { TochkaError } from "@onreza/tochka-sdk/errors";

const bank = new TochkaClient({ auth: { sandbox: true } });
const cashbox = bank.sbp.cashboxQrCodes;
const changed: Promise<ChangeCashboxAccountResponse> = cashbox.changeAccount("qr", { accountId: "account" });
const activation: Promise<ActivatedCashboxQrCode> = cashbox.activate("qr", { amount: 100 });
const qrStatus: Promise<CashboxQrCodeStatus> = cashbox.getStatus("qr");
const operation: Promise<CashboxQrCodeOperation> = cashbox.getOperation("qr", "params");
const gateway = new PayGatewayClient({ token: "test", baseUrl: "https://pay.example" });
const dynamic: CreateSbpFunctionalLinkRequest = { siteUid: "site", qrcType: "DYNAMIC", amount: { amount: "1.00", currency: "RUB" } };
const staticCode: CreateSbpFunctionalLinkRequest = { siteUid: "site", qrcType: "STATIC" };
const digital: CreateSbpFunctionalLinkRequest = { ...dynamic, paymentMethods: ["DIGITAL_RUBLE"], paymentPageUrl: "https://shop.example/pay" };

void gateway.sbpFunctionalLinks.create(dynamic);
void gateway.cashRegisterQrc.create("site", {});
void gateway.digitalRubleTokenization.create({ siteUid: "site", paymentToken: { tokenizationPurpose: "Subscription" } });
const linking: Promise<DigitalRubleTokenizationResult> = gateway.digitalRubleTokenization.getResult("site", "qrc", "NSPK");
void gateway.payments.retryRefund("site", "payment", "refund", {
  refundMethod: { type: "CARD", pan: "4111111111111111", cvv2: "123", expirationDate: "12/28" },
});
const retryForm: Promise<{ url: string; expirationDateTime: string }> = gateway.payments.createRefundRetryForm("site", "payment", "refund");
const deleted: Promise<void> = gateway.payments.deleteRefundRetryForm("site", "payment", "refund");
const webhook: Promise<TochkaWebhookEvent> = verifyWebhook("signed-jwt");

function readMainWebhook(event: TochkaWebhookEvent): string | undefined {
  if (event.webhookType === "incomingSbpPayment") {
    if (event.paymentType === "drPayment") {
      const digitalPayment: IncomingDigitalRublePaymentWebhook = event;
      return digitalPayment.drClientId;
    }
    return event.payerMobileNumber;
  }
  if (event.webhookType === "acquiringInternetPayment" && event.paymentType === "digitalRuble") {
    return event.operationId;
  }
}
function readLink(result: DigitalRubleTokenizationResult): string | undefined {
  const status: "ACCEPTED" | "WAITING" | "CANCELED" = result.status;
  if (status === "ACCEPTED") {
    // @ts-expect-error The API makes token optional even when the status is ACCEPTED.
    const unchecked: string = result.token;
    return result.token;
  }
}
function readDecision(event: PayGatewayWebhookEvent): string | undefined {
  if (event.event === "digital-ruble-token-issued") {
    const issued: DigitalRubleTokenIssuedWebhook = event;
    const status: "ACCEPTED" = issued.payload.status;
    return issued.payload.token;
  }
  if (event.event === "digital-ruble-token-revoked") {
    const revoked: DigitalRubleTokenRevokedWebhook = event;
    const status: "CANCELED" = revoked.payload.status;
    return revoked.payload.token;
  }
  if (event.event === "sbp-token-issued") {
    const member: string = event.payload.memberId;
    return member;
  }
}
function readSbp(result: SbpTokenizationResult): string {
  return result.status === "ACCEPTED" ? result.memberId : result.qrcId;
}
function readPayment(operation: PayGatewayOperation): string | undefined {
  if (operation.paymentMethod.type === "DIGITAL_RUBLE_TOKEN") return operation.paymentMethod.operationId;
  if (operation.paymentMethod.type === "DIGITAL_RUBLE") return operation.paymentMethod.operationId;
  if (operation.paymentMethod.type === "DIGITAL_RUBLE_CASH_REGISTER_QRC") return operation.paymentMethod.activationUid;
  if (operation.paymentMethod.type === "YANDEX") return operation.paymentMethod.cart[0]?.productId;
  return undefined;
}
function readMainUpdates(payment: PaymentForSign, customer: SbpCustomerInfo): (string | undefined)[] {
  return [payment.gisEmail, payment.gisPhoneNumber, customer.DigitalRubleWallet?.walletId];
}
// @ts-expect-error DYNAMIC codes require an amount, including in published declarations.
const invalidCode: CreateSbpFunctionalLinkRequest = { siteUid: "site", qrcType: "DYNAMIC" };
void [bank, staticCode, digital, linking, retryForm, deleted, webhook, readMainWebhook, readPayment, readMainUpdates, invalidCode, TochkaError];
`;
	await Bun.write(join(consumerRoot, "consumer.mts"), consumerSource);
	for (const { path: compilerPath, args } of [
		{ path: resolve(PACKAGE_ROOT, "../../node_modules/typescript/bin/tsc"), args: [] },
		{
			path: resolve(PACKAGE_ROOT, "../../node_modules/@typescript/native/bin/tsc"),
			args: ["--stableTypeOrdering", "--checkers", "1"],
		},
	]) {
		const compiler = Bun.spawn(
			[
				"node",
				compilerPath,
				...args,
				"--noEmit",
				"--strict",
				"--exactOptionalPropertyTypes",
				"--noUncheckedIndexedAccess",
				"--target",
				"es2022",
				"--module",
				"nodenext",
				"--moduleResolution",
				"nodenext",
				"consumer.mts",
			],
			{ cwd: consumerRoot, stdout: "inherit", stderr: "inherit" },
		);
		if ((await compiler.exited) !== 0)
			throw new Error(`Packed consumer typecheck failed using ${compilerPath}`);
	}

	console.log(
		`✓ Package contains ${files.size} files; fresh Node/Bun ESM imports and consumer types passed`,
	);
} finally {
	await rm(tempRoot, { recursive: true, force: true });
}
