# Hosted Studio

Status:
- **Previously deployed baseline (2026-10-19 / 2026-11-01):** Hosted Studio has been live-verified on [napplet.soy/studio](https://napplet.soy/studio); see [deployment evidence](DEPLOYMENT.md).
- **Implemented in source (not yet deployed):** Hosted Studio has been simplified to a server-only NIP-98 HTTPS + SSE service (`GET /api/studio/events`), removing the ping-pong `build.sock` / server-orchestrated browser-build hybrid, removing Studio's ContextVM RPC wrapper and `StudioTransfers` spill staging, replacing per-draft loopback `startPreviewServer` preview servers with Bearer-authenticated native shell draft preview endpoints (`/api/studio/preview/:id/{revision,artifacts/:hash,assets/:hash}`), and replacing per-job `cp -r` of `node_modules` with a read-only symlink inside ephemeral containers.

The local `bun run studio` listener remains a trusted local development service and must not be exposed to the internet.

Hosted Studio uses **your own provider API key**. There is no bundled inference credit, payment flow or platform-funded model access. Provider charges apply. Studio supports its listed cloud providers at their default HTTPS endpoints; Ollama, LM Studio, llama.cpp and custom endpoints remain local-Studio options.

## Start creating

Open [Studio](https://napplet.soy/studio), connect your Nostr account, then open **Account & settings → AI connections**. Add a supported cloud provider, your API key and a model with tool calling. The connection's model catalogue can help you choose; testing that catalogue does not run an agent turn.

Choose **Create in browser** or open a draft from **My creations**. Describe your idea and send it. The maker and independent project checks run in isolated server containers on the host and retain the last passing playable preview. An interrupted or truncated model response is reported as incomplete, even when the agent process exits successfully. Saved edits remain available for an explicit follow-up or check; Studio does not silently start another inference turn. An unchanged fresh starter is not promoted as a completed creation. Build checks validate the implementation's mechanics, not whether it satisfies every request.

Use **Publish** to prepare and review the listing, screenshots and gameplay clip. The active shell account signs the reviewed events. Relay delivery and website availability are reported separately. To contribute to an existing napplet, use its **Remix this** entry point and the Studio proposal flow. Existing proposals are listed in that napplet's source section and **Manage → My work → Proposals**. The original author can prepare a private Studio merge review; confirming it updates the source and proposal status. Releasing the updated napplet remains a separate action. For an existing release, **Publish update** keeps its published listing and media by default. Authors can expand the metadata fields or choose new captures. Both paths rebuild/check the candidate and require a separate review and signature; keeping media skips recording, not validation. Capture errors retain the useful browser cause and offer capture options instead of asking the maker to rewrite working app code.

Remixes first import the exact signed release and its published source using soyLI on the controller. Hosted imports use a credential-free Node worker for public WSS discovery and HTTPS downloads, with connection-time DNS checks and normal TLS verification. This avoids Bun's loopback relay tunnel, which the Studio firewall deliberately blocks. Workers load trusted installation code independently of the private draft directory and do not write into the installation. Source archives still require their signed hash, and unavailable exact releases retain actionable diagnostics rather than silently substituting a newer version.

While that import or the first edit runs, Studio plays the original publication through the shell's existing browser Nostr reader and verified sandbox player. It is labelled **Original napplet** and is replaced only when a passing draft preview is available. Viewing the original does not run tools, start inference or make the draft publishable. Exact imported revisions are retained; optional preview failure does not prevent source editing. No additional API or event kind is introduced.

Standalone HTML publications are remixable even without a source archive or Git reference: the hash-verified published HTML becomes editable `index.html`. soyLI saves an initial local Git checkpoint after installing creator guidance. Studio also recovers older imported drafts whose Git repository has no first commit. Dependency-free HTML uses no pnpm lockfile or installed dependency profile and runs its HTML build and shared sandbox check directly. An absent upstream conformance suite is shown as skipped. Projects with dependencies or custom build commands still require an exact installed profile; a missing lockfile does not bypass that requirement.

Proposal availability is derived from the imported upstream Git binding, including when an older draft is reopened. A source link or a local checkpoint alone does not identify a repository to receive changes. HTML/archive-only remixes therefore show an explanation beside the disabled **Propose changes** button; **Publish** can share a separate remix, subject to the original license. Proposing upstream requires the original author to publish a Git source reference and pinned revision. Studio's isolated maker copy has temporary inspection history; the controller retains the real draft history. Terminal diagnostics cannot create a missing upstream binding, and this refusal gives browser-specific recovery guidance.

`bash scripts/test-studio-remix-network.sh` verifies the real CLI import under the generated Studio firewall in isolated Linux network/mount namespaces (sudo, nftables, iproute2, OpenSSL and Node required). Its local TLS fixtures require no external network or inference. It also checks private-address/DNS, redirect and certificate refusals; Studio service CI runs this regression.

## Responsibilities

| Work                                                        | Hosted Studio (implemented in source)             |
| ----------------------------------------------------------- | ------------------------------------------------- |
| Account, model choice, chat, review, exact-event signatures | Shared `napplet.soy` shell                        |
| Agent, tools, TypeScript checking and HTML bundling         | Isolated server container, pinned toolchain       |
| Draft files, Git history, job receipts                      | Private account workspace on server               |
| Playable draft preview                                      | Native `napplet.soy` NIP-5D opaque-origin sandbox |
| Gameplay recording and release validation                   | Isolated server capture/check                     |
| GRASP source push and Nostr publication                     | Controller, signed by shell account after review  |

The previous server-orchestrated `build.sock` browser-build ping-pong bridge has been removed from Hosted Studio. Pure zero-server browser creation lives separately from Hosted Studio; existing local drafts and local `soyli` workflows remain separate and unchanged.

## Authorization, transport and native draft previews

The shell signs a NIP-98 kind-27235 POST proof for the exact canonical `/api/studio/session` URL, method and payload hash (`{"nonce":"<uuid>"}`). This mints a tab-scoped 32-byte Bearer session token valid for eight hours; it does **not** delegate publication signing. Replayed proofs are rejected. Sign out, account change or explicit reconnect revokes the old tab session (`DELETE /api/studio/session`) and closes its live SSE stream immediately. The last disconnected or expired tab cancels that account's running job and closes its previews.

All Hosted Studio operations run directly over same-origin HTTPS authenticated with `Authorization: Bearer <token>` (no ContextVM RPC wrapper, no `cvm.key`, no loopback control relay, and no 10 KB `StudioTransfers` spill staging):

- `GET /api/studio/config`: reports hosted transport capability (`https-sse`).
- `POST /api/studio/session` / `DELETE /api/studio/session`: NIP-98 session minting and revocation.
- `GET /api/studio/events`: Bearer-authenticated Server-Sent Events (SSE) stream delivering initial state, live agent output/activity/reasoning/usage events, stage updates and state snapshots without client polling.
- `GET /api/studio/*`: direct JSON and binary reads (`state`, `signers/:id`, `projects/:id/{files,file,diff,preview,listing,assets,asset,media}`).
- `POST /api/studio/*`: direct JSON mutations and direct `application/octet-stream` binary asset uploads (`projects/:id/assets` with `X-Asset-Info`). Every mutation requires a unique `X-Request-ID` UUID; write-ahead receipts in `requests.sqlite` preserve owner, ID and input hash before execution so identical retries reuse their outcome, conflicting IDs fail with `409 STUDIO_REPLAY`, and a restart during an unfinished mutation yields `STUDIO_UNCERTAIN` rather than re-running it. Receipts last 24 hours.

No request chooses a directory, container image, executable or owner. `apps/cvm` and `NAP-CVM` are unaffected and remain untouched for multiplayer/napplet backends.

Draft previews are served directly from `HostedPreviews` without spawning per-draft loopback `startPreviewServer` listeners or importing `apps/cli/src/preview/*`:

- `GET /api/studio/preview/:id/revision`: returns the verified draft revision metadata (`artifactHash`, `hostIdentity`, `requires`, declared `assets`).
- `GET /api/studio/preview/:id/artifacts/:hash`: returns the verified built draft HTML bytes as `application/octet-stream` with `Content-Security-Policy: default-src 'none'; sandbox`. Raw draft HTML is never served as `text/html`.
- `GET /api/studio/preview/:id/assets/:hash`: returns only declared local preview assets from `napplet.assets.json` (verified with `regularFile` and SHA-256) with `Content-Security-Policy: default-src 'none'; sandbox`.

Every preview request enforces same-origin (`Sec-Fetch-Site !== cross-site`), `GET` only, active owner Bearer session matching the preview owner, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`. `napplet.soy`'s native NIP-5D player (`StudioDraftPreview`) verifies the artifact SHA-256 digest before injecting the NIP-5D prelude into an opaque-origin `srcdoc` iframe (`sandbox="allow-scripts"`) and resolves declared private draft assets over authenticated Bearer HTTPS while keeping public Blossom downloads credential-free.

## Credentials and execution

Provider keys are encrypted at rest using AES-256-GCM with an owner-specific HKDF key derived from a private host master key (`vault.key`). The master key and credential files live outside projects with private permissions. This is host custody, not end-to-end storage: the operator must protect the host. Keys are never returned to the browser, mounted into creator jobs, or included in published source.

Each job receives a private Unix-socket inference capability (`inference.sock`). The broker supplies only the selected provider's key, pins endpoint/model, refuses redirects and limits routes to inference. Jobs cannot select another URL, send arbitrary authorization headers or request provider-side background work. Provider responses are bounded.

The operator pins the worker image by its exact local SHA-256 ID. Containers remain ephemeral per-job `--rm --network=none --read-only` containers running as UID/GID 1000, with no network, capabilities, privilege escalation, Docker socket, host home, live repository or controller secrets. Root/input filesystems are read-only; a one-GiB executable workspace and 128-MiB temporary directory are tmpfs. Limits are one CPU, two GiB memory, 512 process/thread slots and ten minutes of execution per job. The controller passes that same deadline to the worker; there is no shorter worker-only cutoff. A further 30 seconds allows recovery-file export before forced termination.

Instead of copying the profile's `node_modules` into `/workspace` on every job (`cp -r`), `job-entry.ts` initializes the throwaway inspection repository, appends `node_modules` (without a trailing slash) to `/workspace/.git/info/exclude`, and creates a read-only symlink `symlink(profile + '/node_modules', '/workspace/node_modules')` pointing into the read-only image filesystem. `jobPath()`, `workspaceFiles()`, and `container-worker.js` all exclude `node_modules` and never follow symlinks outside `/workspace`, rejecting any other symlinked path during import or export.

Source transfers admit at most 2,048 ordinary files / 32 MiB, excluding private state, Git internals and dependencies. Returned files are validated before applying; protected guidance/dependency files and concurrent edits are guarded. Failed jobs return recoverable edits when they can complete export; forced termination cannot guarantee recovery of edits that never left the container.

The recovery supervisor uses the image's pinned Node runtime, independently of the Bun/OpenCode child. Docker init reaps orphaned processes; after a job exits, the supervisor stops remaining worker-owned processes in that container's private PID namespace before selecting and exporting source. Child runtime crashes retain their signal exit status and recoverable edits. Execution timeouts retain `STUDIO_TIMEOUT` across the worker boundary. Recovery-file and agent protocol frames are excluded from retained process output before truncation.

One worker runs at a time, with four queued jobs. Queued cancellation starts no inference. A creator turn has a 20-minute deadline, including queue time. Default agent budget is 100 steps, configurable per connection. The inference broker preserves the selected model's output budget and provider defaults. Resource bounds remain two concurrent requests, two MiB per request and 32 MiB streamed output per job.

The base image supports the starter's exact dependency/lockfile profile, plus operator-installed profiles under `/opt/profiles/<fingerprint>` matched against dependency declarations, package-manager settings and exact lockfile bytes. Package installation happens when building the image, never during creator jobs.

## Adding an installed dependency profile

The additional-profile reader and Funclet's exact dependency profile were deployed on 2026-10-23 with an additive worker image that preserves the starter profile. See [deployment evidence](DEPLOYMENT.md#previous-application-deployment--proposal-reviews-2026-10-23) for the image ID, acceptance results and rollback references. Other dependency sets still require their own operator review and image preparation.

Prepare an additive image from the exact existing worker image and a reviewed project's `package.json`/`pnpm-lock.yaml` pair:

```sh
bun scripts/studio-dependency-image.ts /tmp/soy-profile-image sha256:<current-image-id> /path/to/reviewed-project
# Review /tmp/soy-profile-image/profiles/*/{package.json,pnpm-lock.yaml}.
# On the Docker host where the base image is installed:
bash /tmp/soy-profile-image/build.sh
```

The generated context copies dependency inputs and the trusted job runner, excluding project scripts, source, environment files and registry credentials. Installs use pinned pnpm with `--frozen-lockfile --ignore-scripts`. Test the resulting image ID with the actual project, then explicitly update the operator's `image` configuration through the normal deployment procedure, retaining the old image for rollback.

## Operator deployment

Use a dedicated Linux service user and a dedicated size-limited workspace volume. The supplied service unit uses `/var/lib/napplet-studio`, one GiB controller memory and the current release's Bun. Its egress helper (`apps/studio/hosting/egress.ts`) atomically installs UID-scoped nft rules before startup. Only public HTTPS/WSS on port 443 and explicit DNS resolvers are admitted; all new private/LAN, loopback and link-local connections are rejected (no loopback port 19351 exemption is needed once deployed without CVM control). The controller's Docker access is privileged; never give that socket to a job.

`apps/studio/hosting/main.ts` takes an operator-owned JSON config containing `origin`, `port` (19352), `directory`, `soyli` command, exact `image`, `profile`, `admitted` (account keys or `*`), and `networkPolicy: "public-https-only"`. Legacy fields (`libraryRoot`, `relays`, `controlRelay`) remain accepted as optional/ignored for smooth upgrades of existing `/etc/napplet-space/studio.json` files. Caddy forwards `/api/studio/*` to the loopback controller; `/health` stays local. The UI never receives operator paths, image IDs or master keys.

Account admission checks enforce a 256-MiB workspace allowance and refuse new work when less than 256 MiB remains on the workspace volume. Configure a hard volume capacity as well. Read/cancel/signing completion remain possible on refusal. The service currently permits 64 loaded owners, eight sessions per owner, 256 total sessions, 240 control calls/account/minute, four SSE streams per owner (64 total), and 128 open previews.

The existing VPS requires the temporary `legacy-x64` profile: Bun 1.3.8 and unmodified OpenCode 1.19.3 source with the pinned Node/Playwright toolchain. `scripts/studio-legacy-image.ts` prepares a secret-free build context. The standard builder remains available for SSE4.2-capable x64 hosts. Both paths require acceptance of the actual assembled image (`scripts/studio-hosted-acceptance.ts` and `scripts/studio-worker-recovery-acceptance.ts` on Linux).

After acceptance, run the operator-only installer from the verified checkout:

```sh
sudo bash scripts/studio-install.sh \
  sha256:<verified-image-id> legacy-x64 \
  https://napplet.soy <host-dns-ip>
```

Note that updating the worker container image (to pick up the symlinked `node_modules` `job-entry.ts` bundle) requires rebuilding and rolling out a verified worker image separately from deploying controller source.

Storage retention, backup/recovery policy and deduplication remain deferred. Existing local drafts, Git repositories and the local soyLI workflow are preserved.
