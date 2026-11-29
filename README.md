# napplet-services

Hosted backend services, protocol infrastructure packaging, and `@soytec/service-contracts` for [napplet.soy](https://napplet.soy), maintained by [Soytec](https://github.com/soytec).

> **Status:** Initial extraction implemented and verified locally on branch `feat/initial-services-extraction`. **Not deployed to production yet** — production cutover follows independent staging rehearsals per [the organization architecture](https://github.com/soytec/.github/pull/1).

## Architecture & package DAG

`soytec/napplet-services` sits in the middle of the strictly acyclic 3-repository package DAG:

- Consumes pure-ESM `@soytec/protocol`, `@soytec/runtime`, and `@soytec/creator` from [`soytec/soyli`](https://github.com/soytec/soyli) **in-process under Bun 1.3.8 (`legacy-x64`)** (as well as Bun 1.3.11 for image preparation).
- Publishes browser-safe pure-ESM [`@soytec/service-contracts`](./packages/service-contracts/README.md) for [`soytec/napplet-soy`](https://github.com/soytec/napplet-soy) (zero Node/Bun/FS/SQLite/server-secret dependencies).
- Has **zero dependencies on `napplet-soy`** and zero relative sibling checkouts (`../napplet-space`, `../soyli`).

## Extraction provenance

Backend code and commit history were preserved via `git filter-repo` from `soytec/napplet-soy`:

- **Primary history-preserving extraction (`git filter-repo`):** `feat/studio-simplify` @ `abfdadba98d931ced7bed0190d26387db5c700c2` (210 filtered commits retaining original commit authorship and history across Hosted Studio, Catalog/Backend, Community, Moderation, Dynamic Backends, Indexer, Blossom, Relay, GRASP, Public CVM, Infra, and service scripts/tests/docs).
- **GRASP smart-HTTP CORS overlay:** `feat/browser-studio` @ `83831f52fc93d07a3b0a55550bd708da473dca5b` (`infra/Caddyfile`, `scripts/deploy-remote.sh`, `scripts/grasp-cors.test.ts`).
- **Pre-npm `@soytec/*` verification pins:** Packed tarballs under [`vendor/soytec-packages/`](./vendor/soytec-packages/README.md) built from `soytec/soyli` `feat/reconcile-and-packages` @ `7386e48`. Replace these `file:` pins and `overrides` in `package.json` with npm registry versions once Phase 1 publishes `@soytec/*`.

## Services & packages

| Path | Responsibility | Entrypoint / Artifact |
| --- | --- | --- |
| `packages/service-contracts` | Browser-safe `@soytec/service-contracts` (Catalog models, versioned `CatalogReadClient` + `/internal/ssr/*` Zod schemas, Hosted Studio NIP-98 HTTPS + SSE contracts, `preview-contract`, `types`, `connections-model`, `hostedStudioClient`) | `bun run contracts:build` / `bun run contracts:verify` |
| `apps/studio` | Server-only Hosted Studio (NIP-98 HTTPS + SSE on `/api/studio/*`, ephemeral `--rm --network=none --read-only` Docker workers with read-only symlinked `node_modules`, native shell draft previews, encrypted credential vault) | `bun apps/studio/hosting/main.ts <config.json>` |
| `services/catalog-api` | Standalone Catalog & Site HTTP API (`/api/admin*`, `/api/names`, `/api/manifest`, `/api/publications`, `/api/lifecycle-history`, `/api/og/:id`, `/api/previews/:id`, `/api/previews/:id/video`, `/api/profile-og`, `/cli/download/:version/:file`, `/.well-known/napplet.json`, `/api/health`, `/sitemap.xml`, `/robots.txt`) plus private loopback `/internal/ssr/*` read API for stateless `napplet-soy` SSR | `bun services/catalog-api/server.ts` |
| `services/indexer` | Nostr manifest/preview/video indexer worker | `bun services/indexer/index.ts` |
| `packages/backend`, `packages/community`, `packages/moderation` | Catalog SQLite index, OG PNG rendering (`sharp` + `@resvg/resvg-js`), media caches, community names/profiles, and moderation policy | Consumed by `services/catalog-api`, `services/indexer`, `services/blossom`, `apps/cvm` |
| `services/blossom` | BUD-01/02/06/11/12 Blossom storage server | `bun services/blossom/index.ts` |
| `services/relay` | Go Nostr relay (Khatru + moderation policy + private CVM ingress) | `bun run relay:build` |
| `services/grasp` | GRASP Git+Nostr smart-HTTP service configuration & upstream pin | `bun run grasp:build` |
| `apps/cvm`, `packages/dynamic-backends` | Public ContextVM matchmaking/boards & sandboxed dynamic backend provider | `bun apps/cvm/src/index.ts` |
| `infra/Caddyfile`, `infra/*.cjs`, `infra/studio.service` | Edge routing (`/api/studio/*` -> Hosted Studio with unbuffered SSE, `/api/*` + `/cli/download/*` + `/.well-known/napplet.json` -> Catalog API, `/internal/*` -> 404, `/relay` -> Relay, GRASP with smart-HTTP CORS + `/metrics` 404, Blossom, fallback -> stateless `napplet-soy`) and service supervision templates | `infra/Caddyfile` |
| `deploy/manifest.json` | Secret-free public deployment manifest template pinning web, studio, catalog, indexer, worker, `soyli`, `@soytec/*`, contract, and state-schema versions | `deploy/manifest.json` |

## Development & verification

```bash
bun install
bun run typecheck           # TypeScript strict check across all services & packages
bun run contracts:verify    # Build, bun pm pack, browser-safety scan, Bun.build(browser), external consumer tsc
bun run test:studio         # Hosted Studio controller, HTTP/SSE, container, previews, vault tests
bun run test:catalog        # Catalog API HTTP + loopback /internal/ssr/* + backend/community/moderation tests
bun run test:blossom        # Blossom storage, process & timeout tests
bun run test:cvm            # Dynamic backends & CVM/relay tests
bun run test                # Full unit/integration test suite
```

All services and `@soytec/service-contracts` are verified against both **Bun 1.3.11** and **Bun 1.3.8** (`legacy-x64` VPS runtime profile).

## License

MIT — see [LICENSE](./LICENSE).
