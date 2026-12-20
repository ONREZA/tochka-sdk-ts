import { expect, test } from "bun:test";
import { TochkaClient } from "../../src/index.js";

test("cashbox QR operations use the account confirmation and preserve the activation ID", async () => {
	const qrcId = "qr";
	const accountId = "account";
	const paramsId = "params";
	const responses = [
		{ accountId, qrcId },
		{ qrcId, amount: 100, currency: "RUB", paramsId },
		{ status: "WAITING_PAYMENT", paramsId },
		{ qrCodeStatus: "IN_PROGRESS", trxStatus: "RCVD" },
		{ result: false },
	];
	const requests: { method: string; path: string; body: unknown }[] = [];
	const client = TochkaClient.sandbox({
		fetch: (async (request: Request) => {
			const url = new URL(request.url);
			const response = responses[requests.length];
			requests.push({
				method: request.method,
				path: url.pathname.slice(url.pathname.lastIndexOf("/")) + url.search,
				body: request.body ? await request.json() : undefined,
			});
			return Response.json({ Data: response });
		}) as unknown as typeof fetch,
	});
	const cashbox = client.sbp.cashboxQrCodes;
	const changed = await cashbox.changeAccount(qrcId, { accountId });
	expect(changed).toEqual({ qrcId, accountId });
	const activated = await cashbox.activate(changed.qrcId, { amount: 100 });
	expect(activated.paramsId).toBe(paramsId);
	const status = await cashbox.getStatus(qrcId);
	expect(status.status).toBe("WAITING_PAYMENT");
	const operation = await cashbox.getOperation(qrcId, status.paramsId);
	expect(operation.trxStatus).toBe("RCVD");
	expect(await cashbox.deactivate(qrcId)).toBe(false);
	expect(requests).toEqual([
		{ method: "POST", path: "/account", body: { Data: { accountId } } },
		{ method: "POST", path: "/activate", body: { Data: { amount: 100 } } },
		{ method: "GET", path: "/status", body: undefined },
		{ method: "GET", path: "/operation?paramsId=params", body: undefined },
		{ method: "POST", path: "/deactivate", body: undefined },
	]);
});
