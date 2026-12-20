import type { TochkaFetchClient } from "../core/http.js";
import { TochkaSDKError } from "../errors/index.js";

/**
 * Базовый класс для UX-обёрток. Хранит ссылку на низкоуровневый клиент и
 * опциональный `customerCode`, который подмешивается в запросы, где он нужен.
 */
export abstract class BaseModule {
	constructor(
		protected readonly fetch: TochkaFetchClient,
		protected readonly customerCode: string | undefined,
	) {}

	/** Распаковать стандартный ответ Точки `{ Data, Links, Meta }` в полезную нагрузку. */
	protected unwrap<T extends { Data: unknown }>(data: T | undefined, operation: string): T["Data"] {
		if (!data) {
			throw new TochkaSDKError(
				`${operation}: empty response (unexpected — middleware should have thrown)`,
			);
		}
		return data.Data;
	}

	/** Распаковать ответ вида `{ Data: { result: boolean } }`. */
	protected unwrapBoolean(
		data: { Data: { result: boolean } } | undefined,
		operation: string,
	): boolean {
		const inner = this.unwrap(data, operation);
		if (
			inner &&
			typeof inner === "object" &&
			"result" in inner &&
			typeof inner.result === "boolean"
		) {
			return inner.result;
		}
		throw new TochkaSDKError(`${operation}: expected a boolean Data.result`);
	}

	protected requireCustomerCode(operation: string): string {
		if (!this.customerCode) {
			throw new TochkaSDKError(
				`${operation}: customerCode is required. Use \`client.forCustomer(code).${operation}\` or pass an explicit argument.`,
			);
		}
		return this.customerCode;
	}
}
