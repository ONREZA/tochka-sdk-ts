import type { components } from "../_generated/pay-gateway.js";
import type { PayGatewayClient } from "./client.js";
import { sitePath, withQuery } from "./paths.js";

type Schemas = components["schemas"];

export type CreateDigitalRubleTokenizationRequest = Schemas["DigitalRubleTokenizationCreate"] & {
	/** Merchant site ID sent in the request path. */
	siteUid: string;
};
export type CreateDigitalRubleTokenizationResponse = Schemas["QRCodeResponseDTO"];
export type DigitalRubleTokenizationResult =
	Schemas["DigitalRubleTokenizationResultResponseDtoWrapped"]["Data"];

/** Digital-ruble account linking without a payment. */
export class PayGatewayDigitalRubleTokenizationModule {
	constructor(private readonly client: PayGatewayClient) {}

	/** Create an information link to authorize account linking. */
	create(
		body: CreateDigitalRubleTokenizationRequest,
	): Promise<CreateDigitalRubleTokenizationResponse> {
		const { siteUid, ...request } = body;
		// The bank does not guarantee idempotency for creating a linking code.
		return this.client.request(
			"POST",
			sitePath(siteUid, "/digital-ruble/tokenization"),
			{ Data: request },
			{ retry: false },
		);
	}

	/** Read the account linking result for a registered universal payment code. */
	getResult(
		siteUid: string,
		qrcId: string,
		qrcIdType: components["parameters"]["qrcIdType"],
	): Promise<DigitalRubleTokenizationResult> {
		return this.client.request(
			"GET",
			withQuery(
				sitePath(siteUid, `/digital-ruble/tokenization/${encodeURIComponent(qrcId)}/result`),
				{
					qrcIdType,
				},
			),
		);
	}
}
