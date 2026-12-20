# @onreza/tochka-sdk

Типизированный TypeScript SDK для API [Точка Банка](https://developers.tochka.com/).

Работает в Node 24+, Bun, Cloudflare Workers. Публикуется в npm.

## Возможности

- Все **71 метод** API Точки (open-banking, SBP, acquiring, invoices, payments, consents, webhooks) с типами
- **5 режимов авторизации**: JWT-ключ, sandbox, bearer, OAuth 2.0 и собственный `AuthProvider`
- **Верификация вебхуков** RS256 через `jose`, runtime-проверка payload, `customWebhook`, kid-matching и TTL-кэш JWKS
- **Pay Gateway**: все исходящие методы официальной спецификации, RSA-SHA256
  подпись через WebCrypto, цифровой рубль, повтор возврата с новыми реквизитами
  и защита от double-charge на ретраях
- **Транспорт**: безопасные retry только для read-only методов, таймауты, типизированные ошибки и telemetry hooks
- **Автообновление спецификаций**: cron обновляет основной API и Pay Gateway,
  проверяет semantic diff и открывает PR

## Установка

```bash
npm i @onreza/tochka-sdk
# или
bun add @onreza/tochka-sdk
```

## Быстрый старт

### JWT-ключ (самый простой способ)

```ts
import { TochkaClient } from "@onreza/tochka-sdk";

const client = new TochkaClient({ auth: { jwt: process.env.TOCHKA_JWT! } });

const customers = await client.customers.list();
const company = client.forCustomer("300000092");
const accounts = await company.accounts.list();
```

### Sandbox

```ts
const client = TochkaClient.sandbox();
await client.sbp.qrCodes.register(merchantId, accountId, { ... });
```

### OAuth 2.0 (service-to-service)

```ts
const client = new TochkaClient({
	auth: {
		oauth: {
			clientId: process.env.TOCHKA_CLIENT_ID!,
			clientSecret: process.env.TOCHKA_CLIENT_SECRET!,
			mode: "client_credentials",
			scope: ["accounts", "balances"],
		},
	},
});
// Токен получается и обновляется автоматически
```

### OAuth 2.0 (multi-tenant с authorization_code)

```ts
import { OAuthClient, generatePkce } from "@onreza/tochka-sdk";

const oauth = new OAuthClient({ clientId, clientSecret });
const pkce = await generatePkce();

// 1. Построить URL для пользователя
const url = oauth.buildAuthorizeUrl({
	redirectUri: "https://your.app/cb",
	consentId: "...",
	state: "random-csrf-token",
	codeChallenge: pkce.codeChallenge,
});

// 2. После колбэка обменять code на токены
const tokens = await oauth.exchangeCode({
	code: receivedCode,
	redirectUri: "https://your.app/cb",
	codeVerifier: pkce.codeVerifier,
});

// 3. Передать токены в клиент — SDK сам обновляет через refresh_token.
// Для общего постоянного store обязателен tenant-specific storeKey.
const client = new TochkaClient({
	auth: {
		oauth: {
			clientId,
			clientSecret,
			mode: "authorization_code",
			store: tokenStore,
			storeKey: `oauth:${tenantId}`,
			tokens: {
				accessToken: tokens.access_token,
				refreshToken: tokens.refresh_token!,
				tokenType: tokens.token_type,
				expiresAt: Date.now() + tokens.expires_in * 1000,
			},
		},
	},
});
```

SDK дедуплицирует refresh одного `storeKey` внутри процесса. Если несколько
процессов используют общий Redis/БД store, приложение должно сериализовать
refresh одного tenant на уровне распределённого lock.

### Вебхуки

```ts
import { verifyWebhook, WebhookVerificationError } from "@onreza/tochka-sdk/webhooks";

app.post("/webhook", async (req, res) => {
	const rawBody = await req.text();
	try {
		const event = await verifyWebhook(rawBody);
		switch (event.webhookType) {
			case "incomingSbpPayment":
				console.log("QR:", event.amount, event.paymentType ?? "sbpPayment");
				break;
			case "acquiringInternetPayment":
				console.log("Acquiring:", event.amount, event.paymentType);
				break;
			case "customWebhook":
				console.log("Custom:", event);
				break;
			// ... остальные типы
		}
		res.status(200).send();
	} catch (err) {
		if (err instanceof WebhookVerificationError) {
			console.error(`Verification failed: ${err.reason}`, err.cause);
		}
		res.status(400).send();
	}
});
```

Для `incomingSbpPayment` значение `paymentType: "drPayment"` обозначает оплату
цифровым рублём и даёт доступ к `drClientId`. Перед чтением `payerMobileNumber`
проверьте `event.paymentType !== "drPayment"`. Обычные события СБП приходят с
`"sbpPayment"` или без `paymentType`. В `acquiringInternetPayment` для цифрового
рубля используется `paymentType: "digitalRuble"`.

### Кассовые QR-коды СБП

При переходе с 0.7 учтите изменение результата
`client.sbp.cashboxQrCodes.changeAccount(qrcId, { accountId })`. Метод
возвращает объект с полями `accountId` и `qrcId`. Если раньше код сравнивал
результат с `true`, сверяйте идентификаторы счёта и QR-кода.

У `activate`, `getStatus` и `getOperation` появились типы ответов.
При активации можно опустить `currency` и `ttl`, чтобы банк применил
значения по умолчанию.

### Pay Gateway (PCI-шлюз)

```ts
import { PayGatewayClient } from "@onreza/tochka-sdk/pay-gateway";
import { readFileSync } from "node:fs";

const pg = new PayGatewayClient({
	token: process.env.PG_JWT!,
	baseUrl: process.env.PG_BASE_URL!, // выдаётся при онбординге
	privateKey: readFileSync("private_pkcs8.pem", "utf8"),
});

const operation = await pg.payments.create({
	siteUid: "your-site",
	paymentUid: "payment-123",
	amount: { currency: "RUB", amount: "100.00" },
	orderUid: "order-123",
	paymentMethod: {
		type: "CARD",
		pan: "4111111111111111",
		expirationDate: "12/28",
		captureMode: "AUTO",
	},
});
```

Для привязки счёта цифрового рубля без оплаты вызовите
`pg.digitalRubleTokenization.create({ siteUid, paymentToken: { tokenizationPurpose } })`
и передайте покупателю ссылку из `payload`. После подтверждения покупателем вызовите
`pg.digitalRubleTokenization.getResult(siteUid, qrcId, "NSPK")` с `qrcId` из ответа
на создание ссылки. При потере ответа на создание ссылки SDK возвращает
`TochkaUnknownOutcomeError` после одной попытки.

Результат привязки цифрового рубля теперь содержит один
из трёх статусов. При миграции с 0.7 замените обработку `REJECTED` для цифрового
рубля и учитывайте, что поле `token` опционально.

- `WAITING` — привязка ещё не завершена.
- `ACCEPTED` — перед оплатой проверьте наличие `token`. Передайте его в
  `pg.payments.create` с `paymentMethod: { type: "DIGITAL_RUBLE_TOKEN", token }`.
- `CANCELED` — привязка отозвана. Прекратите использовать этот токен.

`verifyPayGatewayWebhook` проверяет подпись и возвращает типизированные события
`digital-ruble-token-issued` и `digital-ruble-token-revoked`. В обоих уведомлениях
есть `payload.token`. При наличии вложенных данных клиента, карты и
дополнительной аутентификации SDK проверяет их структуру после проверки
подписи. Некорректный формат приводит к ошибке с причиной `payload_shape`.

Для СБП сохраняются статусы `ACCEPTED` и `REJECTED`,
при успешной привязке СБП обязателен `memberId`.

В результатах платежей и возвратов учитывайте вариант `DIGITAL_RUBLE_TOKEN`.
При отказе `status.recommendation.type` может содержать `ONE_RETRY_IN_THREE_DAYS`,
`TWO_RETRIES_IN_THREE_DAYS`, `STOP_PAYMENTS_AND_CANCEL_SUBSCRIPTION` или
`RETRY_WITH_ANOTHER_METHOD`. SDK передаёт рекомендацию приложению. Само получение
рекомендации не запускает повтор оплаты.

Для оплаты через Яндекс Пэй `pg.payments.create` принимает
`paymentMethod.type: "YANDEX"`, корзину `cart`, режим `cardCaptureMode` и URL
возврата `successUrl` и `declineUrl`. Когда требуется переадресация, ссылка на
оплату приходит в `requirements.paymentUrl`. Объект `requirements` теперь
описывает оба сценария. Проверяйте наличие `acsUrl` для 3-D Secure или `paymentUrl`
для Яндекс Пэй перед чтением поля.
В результате платежа и в webhook `payment-updated` для `YANDEX` поле
`paymentMethod.cart` содержит исходную корзину. Webhook без этого поля
отклоняется с причиной `payload_shape`.

Для отклонённых возвратов доступны `pg.payments.createRefundRetryForm(...)`,
`deleteRefundRetryForm(...)` и `retryRefund(...)`. Последний подписывает тело
запроса и не повторяется автоматически после сетевой ошибки.

## Subpath exports

Пакет использует subpath exports для tree-shaking:

- `@onreza/tochka-sdk` — основной клиент
- `@onreza/tochka-sdk/webhooks` — верификация вебхуков
- `@onreza/tochka-sdk/pay-gateway` — PCI-клиент с подписью
- `@onreza/tochka-sdk/errors` — иерархия ошибок

Пакет поставляется только как ESM с типами TypeScript. Используйте `import`;
CommonJS-сборки больше нет.

## Обработка ошибок

```ts
import {
  TochkaError,
  InvalidTokenError,
  OperationRateLimitError,
  TochkaNetworkError,
  TochkaUnknownOutcomeError,
} from "@onreza/tochka-sdk/errors";

try {
  await client.sbp.qrCodes.register(...);
} catch (err) {
  if (err instanceof InvalidTokenError) {
    // обновить токен
  } else if (err instanceof OperationRateLimitError) {
    // подождать, повторить
  } else if (err instanceof TochkaUnknownOutcomeError) {
    // POST/PATCH/... мог быть применён сервером: сначала сверить состояние,
    // не повторять операцию без подтверждённой server-side idempotency
  } else if (err instanceof TochkaNetworkError) {
    // проблемы с сетью
  } else if (err instanceof TochkaError) {
    console.error(err.category, err.details, err.requestId);
  }
}
```

По умолчанию SDK автоматически повторяет только `GET`, `HEAD` и `OPTIONS`.
Расширять `retry.retryableMethods` для записывающих методов безопасно только при
документированной server-side idempotency.

`timeoutMs` охватывает получение заголовков и чтение тела ответа. При
`parseAs: "stream"` таймаут действует до завершения или отмены потока.
При обрыве ответа после записи SDK возвращает `TochkaUnknownOutcomeError`.
Такая же ошибка возникает, когда метод основного API ожидает подтверждение
записи и получает пустой ответ, повреждённый JSON или конверт без `Data`.
Для записей Pay Gateway, требующих подтверждения, SDK также отклоняет
массивы, `Data: null` и пустые ответы. Удаление с HTTP 204 остаётся успешным.
Перед повторной отправкой проверьте результат операции у банка.

Если вы передаёте собственный `fetch`, поддержите `AbortSignal` до получения
заголовков. После получения ответа при истечении таймаута SDK самостоятельно
отменяет чтение потока.

## Разработка

См. [CONTRIBUTING.md](./CONTRIBUTING.md).

```bash
bun install
bun run verify     # generated diff, lint, typecheck, тесты, build и npm pack
```

## Лицензия

[MIT](./LICENSE) © ONREZA

## Ограничение ожидания retry

SDK не повторяет запрос раньше срока `Retry-After`. Если сервер просит ждать
дольше `retry.maxDelayMs`, автоматические повторы прекращаются, исходная ошибка
сохраняет задержку в `retryAfterMs`. Непредставимо большая задержка обозначается
`Infinity`; таймер для неё не запускается. Это не отменяет серверную операцию
и не заменяет сверку при неопределённом результате записи.
