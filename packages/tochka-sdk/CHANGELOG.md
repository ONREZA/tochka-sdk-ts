# Changelog

Changelog ведётся автоматически через
[release-please](https://github.com/googleapis/release-please) на основе
[Conventional Commits](https://www.conventionalcommits.org/).

## [0.8.0](https://github.com/ONREZA/tochka-sdk-ts/compare/v0.7.0...v0.8.0) (2026-12-20)


### ⚠ BREAKING CHANGES

* **tochka-sdk:** Handle WAITING, ACCEPTED and CANCELED for digital ruble links and check token presence. Handle new token webhooks, DIGITAL_RUBLE_TOKEN results and decline recommendations. Read accountId and qrcId from cashboxQrCodes.changeAccount instead of a boolean.

### ✨ Features

* **tochka-sdk:** sync API and adopt Bun 1.5 ([#52](https://github.com/ONREZA/tochka-sdk-ts/issues/52)) ([bc307b0](https://github.com/ONREZA/tochka-sdk-ts/commit/bc307b0a4e0bdbf3595d56e4cf5046a65c5a4c3a))

## [0.7.0](https://github.com/ONREZA/tochka-sdk-ts/compare/v0.6.0...v0.7.0) (2026-12-10)


### ⚠ BREAKING CHANGES

* **tochka-sdk:** Pay Gateway requires paymentMethod.cart in Yandex Pay results and rejects YANDEX payment-updated webhooks without it. Incoming QR payment webhooks can represent digital ruble payments. Narrow by paymentType before using SBP-only fields. Acquiring webhooks can now report the digitalRuble payment type.

### ✨ Features

* **tochka-sdk:** sync api and refresh tooling ([#48](https://github.com/ONREZA/tochka-sdk-ts/issues/48)) ([fe0e7c1](https://github.com/ONREZA/tochka-sdk-ts/commit/fe0e7c151c69c00794180279e16289bd4f77705f))

## [0.6.0](https://github.com/ONREZA/tochka-sdk-ts/compare/v0.5.1...v0.6.0) (2026-11-30)


### ⚠ BREAKING CHANGES

* **tochka-sdk:** Pay Gateway requirements may contain either 3-D Secure fields or a Yandex payment URL. Narrow before reading fields.

### ✨ Features

* **tochka-sdk:** sync API and refresh tooling ([5ed8d32](https://github.com/ONREZA/tochka-sdk-ts/commit/5ed8d32324550027caba68218ed15a6ee465e925))

## [0.5.1](https://github.com/ONREZA/tochka-sdk-ts/compare/v0.5.0...v0.5.1) (2026-11-01)


### 🐛 Bug Fixes

* **tochka-sdk:** align sdk standards ([#26](https://github.com/ONREZA/tochka-sdk-ts/issues/26)) ([7604ece](https://github.com/ONREZA/tochka-sdk-ts/commit/7604ecec4176a81dc760534fe33d4a554e4ad25f))

## [0.5.0](https://github.com/ONREZA/tochka-sdk-ts/compare/v0.4.0...v0.5.0) (2026-11-01)


### ⚠ BREAKING CHANGES

* **tochka-sdk:** remove CommonJS builds and Deno support

### ✨ Features

* **tochka-sdk:** use esm-only packages ([#24](https://github.com/ONREZA/tochka-sdk-ts/issues/24)) ([f346335](https://github.com/ONREZA/tochka-sdk-ts/commit/f3463352a82b0ee72bea4c522347dcf5adde2083))

## [0.4.0](https://github.com/ONREZA/tochka-sdk-ts/compare/v0.3.0...v0.4.0) (2026-11-01)


### ✨ Features

* **tochka-sdk:** update api and tooling ([#22](https://github.com/ONREZA/tochka-sdk-ts/issues/22)) ([342eece](https://github.com/ONREZA/tochka-sdk-ts/commit/342eece57a96e42ee5c7451b734202a72e7d8584))

## [0.3.0](https://github.com/ONREZA/tochka-sdk-ts/compare/v0.2.1...v0.3.0) (2026-10-07)


### ✨ Features

* **tochka-sdk:** sync api and secure ci ([20375c1](https://github.com/ONREZA/tochka-sdk-ts/commit/20375c167e86f872671958a0eb0dabf84ded60b4))

## [0.2.1](https://github.com/ONREZA/tochka-sdk-ts/compare/v0.2.0...v0.2.1) (2026-07-27)


### 🐛 Bug Fixes

* **sdk:** enforce reviewed invariants ([663ab04](https://github.com/ONREZA/tochka-sdk-ts/commit/663ab04617ccada65490150e8d6eb6b5c1b08259))

## [0.2.0](https://github.com/ONREZA/tochka-sdk-ts/compare/v0.1.5...v0.2.0) (2026-07-27)


### ⚠ BREAKING CHANGES

* **tochka-sdk:** v0.1.5 contained the Node.js 24 and runtime contract changes under a patch version. Release them forward as v0.2.0.

### 🐛 Bug Fixes

* **tochka-sdk:** adopt release-please ([#13](https://github.com/ONREZA/tochka-sdk-ts/issues/13)) ([7c9f832](https://github.com/ONREZA/tochka-sdk-ts/commit/7c9f83287a9d8748d73b9a1d1bbb05f082cf8f87))

## [0.1.5] - 2026-07-27

### ⚠️ Breaking changes

- Минимальная поддерживаемая версия Node.js повышена до 24.
- Mutating-запросы больше не повторяются автоматически после неоднозначной
  транспортной ошибки.
- Типы, пути и request-конверты Pay Gateway приведены к официальной
  OpenAPI-спецификации.

### ✨ Features

- Добавлены все исходящие операции и callback-контракты Pay Gateway.
- Добавлена синхронизация основной и Pay Gateway OpenAPI-спецификаций.

### 🐛 Fixed

- Исправлены OAuth TokenStore, webhook JWK/JWKS, retry и package runtime
  контракты.
- Release и OpenAPI workflows получили единый проверяемый gate.

## [0.1.4] - 2026-06-22

### 🐛 Fixed

- Добавлена ранняя проверка взаимоисключающих режимов подписки интернет-эквайринга
  `Options` и `recurring`, а также уточнён их публичный контракт
  ([c6dc26d](https://github.com/ONREZA/tochka-sdk-ts/commit/c6dc26d)).

## [0.1.3] - 2026-06-02

### ✨ Features

- Добавлены рекуррентные платежи СБП через функциональные ссылки, оплата
  `SBP_TOKEN` и проверка webhook Pay Gateway
  ([4fd1891](https://github.com/ONREZA/tochka-sdk-ts/commit/4fd1891)).
- Добавлены карточные платежи, card-on-file, завершение 3-D Secure и корректное
  извлечение полезной нагрузки из конверта `Data`
  ([1971c61](https://github.com/ONREZA/tochka-sdk-ts/commit/1971c61)).

### ⚠️ Breaking changes

- Методы платежей Pay Gateway используют документированные пути
  `/uapi/pay/v1.0/sites/{siteUid}/...`; `siteUid` передаётся в каждый вызов.

## [0.1.2] - 2026-06-01

### 🔧 Changed

- reformat context7.json and package.json with tabs to satisfy biome ([73669a6](https://github.com/ONREZA/tochka-sdk-ts/commit/73669a62a5e81bf203f60c4d73cd4ea69320a354))

## [0.1.1] - 2026-04-19

## [0.1.0] - 2026-04-15

### ✨ Features

- initial SDK implementation ([ba097a3](https://github.com/ONREZA/tochka-sdk-ts/commit/ba097a39a770835264f8b156242fd9bdb151874b))

### ⏪ Reverts

- roll back v0.1.0 release (2nd attempt — TP still rejecting OIDC) ([4ca5487](https://github.com/ONREZA/tochka-sdk-ts/commit/4ca548713e9142956b4892aeba8911732a71a629))
- roll back v0.1.0 release (npm trusted publisher not yet configured) ([37894c1](https://github.com/ONREZA/tochka-sdk-ts/commit/37894c1bf8a0dee12daf0a4ad69ef70e684ba52c))
