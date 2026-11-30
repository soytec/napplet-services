# Market Builder CVM Adapter (`services/builder-cvm`)

A **`napplet-cvm-v1`-compatible ContextVM MCP server** inside `soytec/napplet-services` that lets external Nostr shells, AI agents, and `napplet.soy` Cashu/Lightning wallet users discover, fund, generate, revise, preview, remix, and publish napplets purely over encrypted ContextVM on Nostr.

## Transport & Protocol Guarantees

- **Pure ContextVM over Nostr** — zero same-origin HTTPS session cookies, zero NIP-98 session minting, and zero `StudioTransfers` spill staging.
- **CEP-4 Encryption Required** — `NostrServerTransport` runs with `EncryptionMode.REQUIRED`; plaintext requests are rejected at the transport edge.
- **CEP-6 Discovery Announcements** — when `BUILDER_CVM_ANNOUNCE=1`, publishes `kind:11316` (server announcement) and `kind:11317` (tools list announcement).
- **CEP-8 Payment Discovery & Tags** — advertises supported `pmi` rails (`bitcoin-cashu-v4-direct`, `bitcoin-lightning-bolt11`), `payment_interaction` modes (`transparent`, `explicit_gating`), and separate `["cap", "top_up", "<min>-<max>", "sat"]` bounds. Cashu bearer tokens are accepted **only** inside the encrypted signed Nostr event's `["direct_payment", "bitcoin-cashu-v4-direct", "<token>"]` tag, never in tool JSON arguments, and are never logged or echoed in responses or diagnostics.
- **CEP-15 Common Tool Schemas** — wraps the transport with `withCommonToolSchemas(...)` so `tools/list` includes `_meta["io.contextvm/common-schema"].schemaHash` and `kind:11317` carries matching NIP-73 `i`/`k`/`t` tags.
- **CEP-17 Relay Lists** — publishes `kind:10002` relay list metadata for operational discovery when announced.
- **Wire Response Format (MCP Compatibility)** — exposes standard MCP `CallToolResult` objects containing **both** `structuredContent` (the exact `napplet-cvm-v1` domain result object) and a JSON text block in `content[0].text`. Browser and agent consumers can use `@soytec/service-contracts/builder-cvm` (`createBuilderCvmClient` / `extractBuilderToolResult`) to consume either MCP `CallToolResult` blocks or native domain-object envelopes transparently.

## Supported `napplet-cvm-v1` Tool Surface

| Tool | Scope | Behavior |
| --- | --- | --- |
| `service_info` | Core / discovery | Mode, provider/profile/price-card metadata, runtime variant, ceilings, capability flags, and caller-scoped 30-day historical estimates. |
| `account_status` | Core | Owner-scoped exact integer sat `settledBalance`, `heldBalance`, `availableBalance`, top-ups, admissions, and sessions. |
| `top_up` | Core (CEP-8) | Separate Cashu v4 direct or Lightning BOLT11 funding; validates signed event CEP-8 tags, enforces idempotency & single-use token replay fencing. |
| `funded_admission` | Core | Reserves capacity and an integer sat cap from unheld settled funds before any worker/model dispatch. |
| `approve_session_cap` | Core-optional | Raises one owned session's approved cap by reserving only the unheld delta; enforces optimistic `expectedApprovedCap` matching. |
| `start_session` | Core | Starts metered generation under a funded admission, or saves a `mode: "pre_admission"` checkpoint; supports owned `remixReference`. |
| `revise_session` | Core | Runs a metered revision at `expectedVersion` (or repairs an owned `failedValidationOperationId`); emits durable `needs_top_up` checkpoint if cap/funds are insufficient. |
| `resume_session` | Core | Explicitly continues an exact pending action or pre-admission checkpoint after verifying owner, fingerprint, session/checkpoint versions, runtime compatibility, and cap approval. |
| `session_status` | Core | Owner-scoped durable session state, verified artifacts, timeline, paginated billing ledger, or pending checkpoint status. |
| `projects` | Core | Owner-scoped `list`, `get`, `rename`, `costs` (paginated request spend & verified usage lines), and `restore` (zero-charge revision rollback). |
| `preview` | Core | Re-verifies stored immutable artifact SHA-256 bytes before issuing `descriptor` or `review_capabilities`. |
| `remix_import` | Core | Stages bounded canonical base64 HTML parts (`asset_part`, max 16 × 8,000 bytes / 128 KB) and verifies signed NIP-5D manifest + `naddr` + SHA-256 hash into an owned `remixReference`. |
| `publication` | Core-optional | Strictly user-signed NIP-5D publication (`create_intent`, `submit_signed_manifest`, `status`, `reconcile`). Verifies owner signature, `d` tag, `intentFingerprint`, and exact verified artifact hash `x`; never takes custody of user keys. |
| `operation_diagnostic` | Core | Owner-scoped, bounded, credential-redacted failure diagnostic for an operation ID. |
| `development_faucet` | Dev-only | Explicitly dev-gated (`BUILDER_CVM_MODE=development` + `BUILDER_CVM_DEV_FAUCET=1`), capped at 10,000 test sats (`realValue: false`). Always refused in production mode (`DEVELOPMENT_FAUCET_UNAVAILABLE`) and omitted from production CEP-15 advertisement. |

### Intentionally Unsupported Extensions in v1

- `cvm_admin` (operator private admin facade) — excluded from the public Market Builder surface.
- `development_publication` — replaced by the promoted user-signed `publication` workflow.
- Priced continuation V2 (`prepare_resume`, `resume_session_v2`) — not advertised or enabled in this v1 adapter.

## Security & Durability Invariants

- **Verified Event Identity Only**: Every tool derives the caller principal exclusively from the ContextVM transport's verified event pubkey (`clientPubkey` cross-checked against `verifyEvent(getNostrRequestEvent(requestEventId))`). All tool schemas are `.strict()`, rejecting any body `principal`, `owner`, or `pubkey` override.
- **Strict Owner Isolation**: Every SQLite query and mutation filters by `owner_pubkey`. Foreign resources return `not_found_or_denied` (or tool-specific `*_NOT_FOUND_OR_DENIED`) without disclosing existence.
- **Exact Integer Sat Arithmetic (`BigInt`)**: Balances, holds, caps, and rational price-card ceiling charges use exact `BigInt` integer math persisted in WAL-mode SQLite (`PRAGMA user_version = 1`). Admission holds precede any model/worker dispatch.
- **Persistent Business Idempotency**: Stored in SQLite across crashes/restarts. Identical retries return/reconcile the original outcome; mismatched payloads under an existing `idempotencyKey` are rejected.
- **Uncertain Outcome Fencing**: Interrupted `dispatching` actions recovered after a crash/restart transition to `usage_unknown` (`reconciliation_required`) instead of silently retrying or double-charging.
- **Immutable Artifact Integrity**: `preview` and `publication` recompute SHA-256 over stored artifact bytes before accepting or publishing; tampered bytes are denied.

## Configuration & Running

Print or initialize the server's `0o600` Nostr identity pubkey:

```bash
bun services/builder-cvm/main.ts --identity
```

Run in local development fixture mode (test Cashu/Lightning rails + deterministic fixture worker):

```bash
BUILDER_CVM_MODE=development \
BUILDER_CVM_DEV_FAUCET=1 \
BUILDER_CVM_RELAYS=ws://127.0.0.1:19347 \
BUILDER_CVM_ANNOUNCE=1 \
bun run builder-cvm:start
```

Run under PM2 using the secret-free process definition:

```bash
pm2 start infra/builder-cvm.ecosystem.config.cjs
```

### Environment Variables

| Variable | Default | Notes |
| --- | --- | --- |
| `BUILDER_CVM_MODE` | `production` | `production` or `development`. `development_faucet` is strictly forbidden in `production`. |
| `BUILDER_CVM_RELAYS` | *(required)* | Comma-separated operational Nostr relay WebSocket URLs. |
| `BUILDER_CVM_PUBLIC_RELAYS` | `BUILDER_CVM_RELAYS` | Public relay URLs advertised in CEP-17 `kind:10002`. |
| `BUILDER_CVM_PUBLICATION_RELAYS` | `BUILDER_CVM_RELAYS` | Relay URLs used when publishing owner-signed `kind:35129` manifests. |
| `BUILDER_CVM_BLOSSOM_SERVERS` | `https://blossom.napplet.soy` | Comma-separated Blossom server hints included in publication manifest templates. |
| `BUILDER_CVM_DATA_PATH` | `.local/builder-cvm/builder.sqlite` | Durable WAL SQLite database path. |
| `BUILDER_CVM_KEY_PATH` | `.local/builder-cvm/identity` | `0o600` Nostr private key file for the CVM server identity. |
| `BUILDER_CVM_ANNOUNCE` | `0` | Set `1` to publish CEP-6 `11316`/`11317` and CEP-17 `10002` events. |
| `BUILDER_CVM_ENABLE_PUBLICATION` | `0` (`1` in dev) | Enables the `publication` workflow. |
| `BUILDER_CVM_DEV_FAUCET` | `0` | Only permitted when `BUILDER_CVM_MODE=development`. |
| `BUILDER_CVM_MIN_TOP_UP_SAT` / `BUILDER_CVM_MAX_TOP_UP_SAT` | `10` / `100000` | Integer sat top-up bounds advertised in CEP-8 `cap` tag. |
| `BUILDER_CVM_MIN_ACTION_CAP_SAT` / `BUILDER_CVM_DEFAULT_ACTION_CAP_SAT` / `BUILDER_CVM_MAX_ACTION_CAP_SAT` | `10` / `2000` / `50000` | Integer sat action/session cap ceilings. |

## Verification Status vs. Production Certification Limits

> **Important:** Distinguish local fixture verification from live production payment/model certification.

- **Verified in this repository (local/CI):**
  - Full `napplet-cvm-v1` domain state machine, exact `BigInt` sat ledger, persistent SQLite WAL idempotency & crash recovery, cross-identity isolation, `remix_import`, immutable artifact verification, user-signed NIP-5D `publication`, and dev-faucet refusal in production mode.
  - `HostedStudioWorkerAdapter` bridge onto `ContainerJobs`, `HostedTools`, `selectToolchainProfile`, and `@soytec/creator` `checkReportSchema` (verified with mocked container runner).
  - Real encrypted ContextVM end-to-end tests over a local WebSocket Nostr relay (CEP-4 encryption, CEP-6 `11316`/`11317`, CEP-8 `pmi`/`cap`/`direct_payment`, CEP-15 schema hashes & `i`/`k` tags, CEP-17 `10002`, and multi-identity isolation).
  - Browser-safe `@soytec/service-contracts/builder-cvm` packaging verified with `Bun.build({ target: 'browser' })` and pure-browser `tsc --noEmit` on both Bun 1.3.11 and Bun 1.3.8 (`legacy-x64`).
- **Not yet certified for live real-money production without operator integration:**
  - `CashuMintPaymentAdapter` and `LightningBolt11PaymentAdapter` intentionally **fail closed** (`PAYMENT_RAIL_NOT_CERTIFIED`) until wired to a live audited NUT-00/NUT-03 Cashu mint redeemer and live Lightning/NWC settlement backend.
  - `main.ts` intentionally refuses to boot in `production` mode with the fixture worker; operators must bind `HostedStudioWorkerAdapter` with a pinned Linux worker image digest (`sha256:...`), source-attributed provider price card, and real-provider usage reconciliation evidence before enabling paid public generation.
