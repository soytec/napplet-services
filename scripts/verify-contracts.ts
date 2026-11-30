import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { buildContracts } from './build-contracts.ts';

const root = resolve(import.meta.dir, '..');
const pkgDir = join(root, 'packages/service-contracts');

const NODE_ONLY_MODULES = new Set([
  'assert',
  'buffer',
  'child_process',
  'cluster',
  'crypto',
  'dgram',
  'dns',
  'fs',
  'http',
  'http2',
  'https',
  'inspector',
  'module',
  'net',
  'os',
  'path',
  'perf_hooks',
  'process',
  'querystring',
  'readline',
  'repl',
  'sqlite',
  'stream',
  'string_decoder',
  'timers',
  'tls',
  'tty',
  'url',
  'util',
  'v8',
  'vm',
  'worker_threads',
  'zlib',
  'ws',
  'sharp',
  '@resvg/resvg-js',
  '@soytec/creator',
  'playwright',
  'playwright-core',
  '@playwright/test',
  'quickjs-emscripten',
  '@jitl/quickjs-singlefile-cjs-release-sync',
]);

async function listFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await listFiles(full)));
    else files.push(full);
  }
  return files;
}

async function run(cmd: string[], cwd: string) {
  const child = Bun.spawn(cmd, { cwd, stdout: 'pipe', stderr: 'pipe' });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (code !== 0) {
    throw new Error(`Command failed (${code}): ${cmd.join(' ')}\n${stdout}\n${stderr}`.trim());
  }
  return stdout.trim();
}

function assertBrowserSafe(relFile: string, text: string) {
  const transpiler = new Bun.Transpiler({ loader: relFile.endsWith('.d.ts') ? 'ts' : 'js' });
  for (const entry of transpiler.scanImports(text)) {
    const spec = entry.path;
    const bare = spec.startsWith('node:') ? spec.slice(5) : spec;
    const rootPkg = bare.startsWith('@')
      ? bare.split('/').slice(0, 2).join('/')
      : bare.split('/')[0];
    if (spec.startsWith('node:') || spec.startsWith('bun:') || NODE_ONLY_MODULES.has(rootPkg)) {
      throw new Error(
        `Browser-safety violation in @soytec/service-contracts/${relFile}: forbidden import "${spec}"`,
      );
    }
  }
  const forbidden = [
    /\bBun\.[A-Za-z_]/,
    /\bprocess\.(?:env|cwd|argv|exit|versions|platform|arch|execPath|stdout|stderr|stdin)\b/,
    /\bBuffer\.(?:from|alloc|concat|byteLength)\b/,
    /\b(?:node|bun):(?:fs|path|os|child_process|sqlite|crypto|net|tls|dns|http|https)\b/,
    /\bSPACE_[A-Z0-9_]+\b/,
  ];
  for (const pattern of forbidden) {
    const match = pattern.exec(text);
    if (match) {
      throw new Error(
        `Browser-safety violation in @soytec/service-contracts/${relFile}: forbidden reference "${match[0]}"`,
      );
    }
  }
}

export async function verifyContracts(options: { skipBuild?: boolean } = {}) {
  if (!options.skipBuild) await buildContracts();

  const manifest = await Bun.file(join(pkgDir, 'package.json')).json();
  if (manifest.name !== '@soytec/service-contracts')
    throw new Error(`Unexpected package name: ${manifest.name}`);
  if (manifest.type !== 'module') throw new Error('@soytec/service-contracts must be ESM');
  if (manifest.license !== 'MIT') throw new Error('@soytec/service-contracts must be MIT');

  const work = await mkdtemp(join(tmpdir(), 'soytec-service-contracts-verify-'));
  try {
    const packedDir = join(work, 'tarballs');
    const extractedDir = join(work, 'extracted');
    await mkdir(packedDir, { recursive: true });
    await mkdir(extractedDir, { recursive: true });

    await run([process.execPath, 'pm', 'pack', '--destination', packedDir, '--quiet'], pkgDir);
    const tgzName = `soytec-service-contracts-${manifest.version}.tgz`;
    const tgzPath = join(packedDir, tgzName);
    if (!(await Bun.file(tgzPath).exists())) {
      throw new Error(`Expected packed tarball ${tgzPath}`);
    }

    await run(['tar', '-xzf', tgzPath, '-C', extractedDir], work);
    const pkgRoot = join(extractedDir, 'package');

    for (const required of ['package.json', 'LICENSE', 'README.md']) {
      if (!(await Bun.file(join(pkgRoot, required)).exists())) {
        throw new Error(`@soytec/service-contracts tarball is missing ${required}`);
      }
    }

    // Verify every declared export exists in the packed tarball.
    for (const [subpath, target] of Object.entries(manifest.exports as Record<string, unknown>)) {
      const targets =
        typeof target === 'string'
          ? [target]
          : Object.values(target as Record<string, string>);
      for (const rel of targets) {
        if (!(await Bun.file(join(pkgRoot, rel)).exists())) {
          throw new Error(
            `@soytec/service-contracts export "${subpath}" points to missing packed file "${rel}"`,
          );
        }
      }
    }

    // Check declared dependencies and browser-safety across EVERY file in the tarball.
    const declaredDeps = new Set([
      ...Object.keys(manifest.dependencies ?? {}),
      ...Object.keys(manifest.optionalDependencies ?? {}),
      ...Object.keys(manifest.peerDependencies ?? {}),
    ]);
    for (const file of await listFiles(pkgRoot)) {
      const rel = relative(pkgRoot, file);
      if (!rel.endsWith('.js') && !rel.endsWith('.d.ts')) continue;
      const text = await readFile(file, 'utf8');
      assertBrowserSafe(rel, text);
      if (rel.endsWith('.js')) {
        const transpiler = new Bun.Transpiler({ loader: 'js' });
        for (const entry of transpiler.scanImports(text)) {
          const spec = entry.path;
          if (spec.startsWith('.')) continue;
          const depName = spec.startsWith('@')
            ? spec.split('/').slice(0, 2).join('/')
            : spec.split('/')[0];
          if (!declaredDeps.has(depName)) {
            throw new Error(
              `Undeclared external dependency "${depName}" imported by @soytec/service-contracts/${rel} ("${spec}")`,
            );
          }
        }
      }
    }

    // Create an isolated external consumer directory linking external node_modules + packed tarball.
    const consumer = join(work, 'consumer');
    const consumerModules = join(consumer, 'node_modules');
    await mkdir(join(consumerModules, '@soytec'), { recursive: true });
    for (const entry of await readdir(join(root, 'node_modules'))) {
      if (entry === '@soytec' || entry === '.bin') continue;
      await symlink(join(root, 'node_modules', entry), join(consumerModules, entry));
    }
    for (const pkg of ['protocol', 'runtime']) {
      await symlink(join(root, 'node_modules', '@soytec', pkg), join(consumerModules, '@soytec', pkg));
    }
    await cp(pkgRoot, join(consumerModules, '@soytec', 'service-contracts'), { recursive: true });

    await writeFile(
      join(consumer, 'package.json'),
      JSON.stringify({ name: 'service-contracts-consumer', private: true, type: 'module' }, null, 2),
    );

    // 1. Browser bundle test via Bun.build({ target: 'browser' }) importing every subpath!
    const browserEntry = join(consumer, 'browser-check.ts');
    await writeFile(
      browserEntry,
      [
        "import * as rootContracts from '@soytec/service-contracts';",
        "import { CATALOG_SSR_CONTRACT_VERSION, HOSTED_STUDIO_CONTRACT_VERSION, CONTRACT_VERSION_HEADER, assertCompatibleContractVersion } from '@soytec/service-contracts/version';",
        "import { lookupSchema, toCard, browseGallerySchema, clientPolicySchema } from '@soytec/service-contracts/catalog';",
        "import { OG_VERSION, PUBLIC_CACHE_TTL, DEFAULT_PUBLIC_RELAYS, publicNapplet, publicPoster, publicLink, publicDetailPath, publicPreviewVideo } from '@soytec/service-contracts/public-model';",
        "import { hasAncestry, buildGenealogy, genealogySchema } from '@soytec/service-contracts/genealogy';",
        "import { detailAssets, detailAssetSchema } from '@soytec/service-contracts/detail-assets';",
        "import { sourceInput, sourceArchive, createSourceBrowser, SOURCE_TEXT_LIMIT } from '@soytec/service-contracts/source';",
        "import { hasLightningAddress, resolveZapEndpoint, validZapRequest, verifiedZapReceipt, zapTotals } from '@soytec/service-contracts/zaps';",
        "import { shareMedia, createShareDraft, shareNoteTemplate } from '@soytec/service-contracts/share-note';",
        "import { normalizeTarget, adminTarget, targetChoices, ruleTypes } from '@soytec/service-contracts/moderation';",
        "import { CATALOG_SSR_ROUTES, createCatalogReadClient, CatalogReadError } from '@soytec/service-contracts/ssr';",
        "import { hostedStudioClient, localStudioClient, parseSseChunk, hostedStudioConfigSchema, studioStreamEventSchema, draftPreviewRevisionSchema, providers, validEndpoint, working, reasoningLimits } from '@soytec/service-contracts/studio';",
        "import { hostedStudioClient as hostedClientDirect } from '@soytec/service-contracts/studio/hosted-client';",
        "import { draftPreviewRevisionSchema as previewSchemaDirect } from '@soytec/service-contracts/studio/preview-contract';",
        "import { providers as providersDirect } from '@soytec/service-contracts/studio/connections-model';",
        "import { working as workingDirect, type StudioState, type Project } from '@soytec/service-contracts/studio/types';",
        "import { NAPPLET_CVM_PROTOCOL, PMI_CASHU_V4_DIRECT, PMI_LIGHTNING_BOLT11, createBuilderCvmClient, extractBuilderToolResult, buildCashuDirectPaymentTags, buildLightningPaymentTags, parseBuilderAnnouncementTags, type BuilderCvmClient } from '@soytec/service-contracts/builder-cvm';",
        "import { fundedAdmissionInputSchema, startSessionInputSchema, publicationInputSchema } from '@soytec/service-contracts/builder-cvm/schemas';",
        "import { createBuilderCvmClient as createBuilderClientDirect } from '@soytec/service-contracts/builder-cvm/client';",
        'export const checks = {',
        '  rootContracts, CATALOG_SSR_CONTRACT_VERSION, HOSTED_STUDIO_CONTRACT_VERSION, CONTRACT_VERSION_HEADER, assertCompatibleContractVersion,',
        '  lookupSchema, toCard, browseGallerySchema, clientPolicySchema,',
        '  OG_VERSION, PUBLIC_CACHE_TTL, DEFAULT_PUBLIC_RELAYS, publicNapplet, publicPoster, publicLink, publicDetailPath, publicPreviewVideo,',
        '  hasAncestry, buildGenealogy, genealogySchema, detailAssets, detailAssetSchema,',
        '  sourceInput, sourceArchive, createSourceBrowser, SOURCE_TEXT_LIMIT,',
        '  hasLightningAddress, resolveZapEndpoint, validZapRequest, verifiedZapReceipt, zapTotals,',
        '  shareMedia, createShareDraft, shareNoteTemplate, normalizeTarget, adminTarget, targetChoices, ruleTypes,',
        '  CATALOG_SSR_ROUTES, createCatalogReadClient, CatalogReadError,',
        '  hostedStudioClient, localStudioClient, parseSseChunk, hostedStudioConfigSchema, studioStreamEventSchema,',
        '  draftPreviewRevisionSchema, providers, validEndpoint, working, reasoningLimits,',
        '  hostedClientDirect, previewSchemaDirect, providersDirect, workingDirect,',
        '  NAPPLET_CVM_PROTOCOL, PMI_CASHU_V4_DIRECT, PMI_LIGHTNING_BOLT11, createBuilderCvmClient, extractBuilderToolResult,',
        '  buildCashuDirectPaymentTags, buildLightningPaymentTags, parseBuilderAnnouncementTags,',
        '  fundedAdmissionInputSchema, startSessionInputSchema, publicationInputSchema, createBuilderClientDirect,',
        '};',
        'export type ConsumerTypes = { state: StudioState; project: Project; builderClient: BuilderCvmClient };',
        '',
      ].join('\n'),
    );
    const browserBuild = await Bun.build({
      entrypoints: [browserEntry],
      target: 'browser',
      format: 'esm',
    });
    if (!browserBuild.success) {
      throw new Error(`Browser bundle check failed:\n${browserBuild.logs.join('\n')}`);
    }

    // 2. Runtime smoke test from the packed tarball.
    const smokeScript = join(consumer, 'smoke.ts');
    await writeFile(
      smokeScript,
      [
        "import { SERVICE_CONTRACTS_VERSION, CATALOG_SSR_CONTRACT_VERSION, CONTRACT_VERSION_HEADER, assertCompatibleContractVersion } from '@soytec/service-contracts/version';",
        "import { OG_VERSION, publicDetailPath } from '@soytec/service-contracts/public-model';",
        "import { createCatalogReadClient } from '@soytec/service-contracts/ssr';",
        "import { parseSseChunk, hostedStudioClient } from '@soytec/service-contracts/studio/hosted-client';",
        "import { draftPreviewRevisionSchema } from '@soytec/service-contracts/studio/preview-contract';",
        "import { validEndpoint, providers } from '@soytec/service-contracts/studio/connections-model';",
        "import { normalizeTarget } from '@soytec/service-contracts/moderation';",
        "import { BUILDER_CVM_CONTRACT_VERSION } from '@soytec/service-contracts/version';",
        "import { NAPPLET_CVM_PROTOCOL, PMI_CASHU_V4_DIRECT, buildCashuDirectPaymentTags, parseBuilderAnnouncementTags, extractBuilderToolResult } from '@soytec/service-contracts/builder-cvm';",
        "import { fundedAdmissionInputSchema } from '@soytec/service-contracts/builder-cvm/schemas';",
        '',
        "if (CATALOG_SSR_CONTRACT_VERSION !== 1) throw new Error('Unexpected SSR contract version');",
        "if (BUILDER_CVM_CONTRACT_VERSION !== 1) throw new Error('Unexpected Builder CVM contract version');",
        "if (NAPPLET_CVM_PROTOCOL !== 'napplet-cvm-v1') throw new Error('Unexpected NAPPLET_CVM_PROTOCOL');",
        "const cashuTags = buildCashuDirectPaymentTags('cashuBtest', 'transparent');",
        "if (cashuTags.length !== 3 || cashuTags[2][0] !== 'direct_payment' || cashuTags[2][1] !== PMI_CASHU_V4_DIRECT) throw new Error('buildCashuDirectPaymentTags failed');",
        "const ann = parseBuilderAnnouncementTags([['pmi', PMI_CASHU_V4_DIRECT], ['cap', 'top_up', '100-50000', 'sat'], ['k', 'io.contextvm/common-schema'], ['i', 'a'.repeat(64), 'service_info']]);",
        "if (!ann.hasCommonSchemaMarker || ann.commonSchemas.service_info !== 'a'.repeat(64) || ann.topUpCap?.minimum !== '100') throw new Error('parseBuilderAnnouncementTags failed');",
        "const extracted = extractBuilderToolResult({ structuredContent: { status: 'ok' }, content: [{ type: 'text', text: '{\"status\":\"ok\"}' }] });",
        "if ((extracted as { status?: string }).status !== 'ok') throw new Error('extractBuilderToolResult failed');",
        "fundedAdmissionInputSchema.parse({ idempotencyKey: 'k1', requestedCap: '1000', unit: 'sat' });",
        "if (CONTRACT_VERSION_HEADER !== 'X-Soytec-Contract-Version') throw new Error('Unexpected header');",
        `if (SERVICE_CONTRACTS_VERSION !== ${JSON.stringify(manifest.version)}) throw new Error('Unexpected SERVICE_CONTRACTS_VERSION');`,
        "assertCompatibleContractVersion({ service: 'catalog-api', contractVersion: 1, minSupportedVersion: 1, packageVersion: SERVICE_CONTRACTS_VERSION, capabilities: [] }, 1);",
        "if (OG_VERSION !== '4') throw new Error('Unexpected OG_VERSION');",
        "if (publicDetailPath({ naddr: null, revisionId: 'a'.repeat(64) }) !== '/r/' + 'a'.repeat(64)) throw new Error('publicDetailPath failed');",
        'const client = createCatalogReadClient({ baseUrl: "http://127.0.0.1:19350" });',
        "if (client.contractVersion !== 1) throw new Error('client contractVersion failed');",
        'let nonLoopbackRejected = false;',
        'try { createCatalogReadClient({ baseUrl: "https://example.com" }); } catch { nonLoopbackRejected = true; }',
        "if (!nonLoopbackRejected) throw new Error('Expected non-loopback rejection');",
        'const events: unknown[] = [];',
        'const rem = parseSseChunk(\'event: stage\\ndata: {"type":"stage","projectId":"p1","phase":"editing","stage":"Working"}\\n\\n\', (e) => events.push(e));',
        "if (rem !== '' || events.length !== 1) throw new Error('parseSseChunk failed');",
        "if (!validEndpoint(providers.openrouter.url)) throw new Error('validEndpoint failed');",
        "if (normalizeTarget('pubkey', 'a'.repeat(64)) !== 'a'.repeat(64)) throw new Error('normalizeTarget failed');",
        "draftPreviewRevisionSchema.parse({ id: 'a'.repeat(64), title: 'Demo', artifactHash: 'b'.repeat(64), hostIdentity: 'h1', requires: [], relays: [], servers: [], uploadServers: [], assets: [] });",
        "let nonHttpsRejected = false;",
        "try { hostedStudioClient('http://napplet.soy', { pubkey: 'a'.repeat(64), currentPubkey: () => 'a'.repeat(64), sign: async () => { throw new Error('unused'); } }); } catch { nonHttpsRejected = true; }",
        "if (!nonHttpsRejected) throw new Error('Expected non-https hostedStudioClient rejection');",
        "console.log('Service contracts consumer smoke OK');",
        '',
      ].join('\n'),
    );
    await run([process.execPath, smokeScript], consumer);

    // 3. External consumer TypeScript declaration check (NO node/bun types — pure browser lib!).
    const consumerTsconfig = join(consumer, 'tsconfig.json');
    await writeFile(
      consumerTsconfig,
      JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2022',
            lib: ['ES2022', 'DOM', 'DOM.Iterable'],
            module: 'ESNext',
            moduleResolution: 'Bundler',
            strict: true,
            skipLibCheck: true,
            noEmit: true,
            types: [],
          },
          include: ['browser-check.ts', 'smoke.ts'],
        },
        null,
        2,
      ),
    );
    const tsc = resolve(root, 'node_modules/.bin/tsc');
    await run([process.execPath, '--bun', tsc, '-p', consumerTsconfig], consumer);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  await verifyContracts();
  console.log('Verified packed @soytec/service-contracts (browser bundle + external consumer tsc + smoke).');
}
