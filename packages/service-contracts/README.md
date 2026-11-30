# `@soytec/service-contracts`

Browser-safe pure-ESM contracts, Zod schemas, public catalog models, and HTTP/SSE clients for `soytec/napplet-services`.

## Guarantees

- **Strictly browser-safe:** zero `node:*`, `bun:*`, filesystem, SQLite, Playwright, or server-secret dependencies. Verified via `Bun.build({ target: 'browser' })`, static import scanning, and external consumer `tsc --noEmit`.
- **Versioned boundaries:** includes contract version constants and handshake schemas (`X-Soytec-Contract-Version`) for both the private loopback Catalog SSR read API (`/internal/ssr/*`) and Hosted Studio NIP-98 HTTPS + SSE (`/api/studio/*`).

## Subpath exports

- `@soytec/service-contracts` — core contract constants, clients, and models
- `@soytec/service-contracts/version` — contract version numbers and handshake schemas
- `@soytec/service-contracts/catalog` — catalog types, lookup schemas, and policy/profile/health shapes
- `@soytec/service-contracts/public-model` — `publicNapplet`, `publicPoster`, `publicLink`, `publicDetailPath`, `publicPreviewVideo`, `OG_VERSION`, icon/screenshot resolution
- `@soytec/service-contracts/genealogy` — NIP-5A ancestry types, Zod schemas, and `buildGenealogy`
- `@soytec/service-contracts/detail-assets` — `detailAssets` presentation helper
- `@soytec/service-contracts/source` — `sourceInput`, `sourceArchive`, `createSourceBrowser`, `SourceView`
- `@soytec/service-contracts/zaps` — NIP-57 zap verification and invoice helpers
- `@soytec/service-contracts/share-note` — Nostr share-note draft helpers
- `@soytec/service-contracts/moderation` — browser-safe moderation target normalization and admin models
- `@soytec/service-contracts/ssr` — `/internal/ssr/*` Zod schemas and versioned `CatalogReadClient`
- `@soytec/service-contracts/studio` — Hosted Studio NIP-98 HTTPS + SSE contract schemas and client
- `@soytec/service-contracts/studio/hosted-client` — `hostedStudioClient`, `localStudioClient`, `parseSseChunk`, `StudioClient`
- `@soytec/service-contracts/studio/preview-contract` — `draftPreviewRevisionSchema`, `DraftPreviewRevision`
- `@soytec/service-contracts/studio/connections-model` — inference provider definitions and validation
- `@soytec/service-contracts/studio/types` — Studio workspace, job, publication, proposal, merge, and SSE stream types
- `@soytec/service-contracts/builder-cvm` — `napplet-cvm-v1` Market Builder CVM schemas, CEP-8 payment tag helpers, CEP-15 announcement parser, and typed client wrapper
- `@soytec/service-contracts/builder-cvm/schemas` — strict browser-safe Zod schemas for `napplet-cvm-v1` tool inputs and domain results
- `@soytec/service-contracts/builder-cvm/client` — `createBuilderCvmClient`, `extractBuilderToolResult`, `buildCashuDirectPaymentTags`, `buildLightningPaymentTags`, `parseBuilderAnnouncementTags`
