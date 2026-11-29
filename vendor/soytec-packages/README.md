# Pre-npm `@soytec/*` Verification Tarballs

These packed tarballs are temporary pre-npm verification pins built from
`soytec/soyli` branch `feat/reconcile-and-packages` (`7386e48`) so that
`soytec/napplet-services` can install, typecheck, and execute all tests in
complete isolation (zero relative sibling checkouts) before Phase 1 publishes
`@soytec/protocol`, `@soytec/runtime`, and `@soytec/creator` to npmjs.org.

- `soytec-protocol-0.35.0.tgz` (`@soytec/protocol@0.35.0`)
- `soytec-runtime-0.35.0.tgz` (`@soytec/runtime@0.35.0`)
- `soytec-creator-0.35.0.tgz` (`@soytec/creator@0.35.0`)

Once Phase 1 publishes `@soytec/*` on npmjs.org:
1. Replace the `file:./vendor/soytec-packages/...` specifiers and `overrides` in
   root `package.json` with exact npm registry versions (`"0.35.0"` or newer).
2. Remove `vendor/soytec-packages/`.
