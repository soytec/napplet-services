import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  detectExistingRelayDomain,
  mergeSharedHostCaddyfile,
  renderCaddyfile,
} from '../../scripts/deploy-caddy';
import { NAPPLET_SHIM_PRELUDE } from '@soytec/runtime/shim';
import {
  assertValidShimPrelude,
  buildStudioSoyliBundle,
  findDeclaredShimPatch,
  restoreStudioConfig,
  updateStudioConfigSoyli,
} from '../../scripts/build-studio-soyli';
import { hasBunDebugHtmlLeak, runDeploySmoke } from '../../scripts/deploy-smoke';
import { startCatalogApiServer } from '../../services/catalog-api/server';

const REPO_ROOT = resolve(import.meta.dir, '../..');

function extractBlock(source: string, headerPattern: RegExp): string {
  const match = headerPattern.exec(source);
  if (!match || match.index === undefined) {
    throw new Error(`Could not locate block matching ${headerPattern}`);
  }
  const openBrace = source.indexOf('{', match.index + match[0].length - 1);
  let depth = 0;
  for (let i = openBrace; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(match.index, i + 1);
    }
  }
  throw new Error(`Unclosed block matching ${headerPattern}`);
}

async function runCmd(
  cmd: string[],
  options: { cwd?: string; env?: Record<string, string | undefined> } = {},
) {
  const proc = Bun.spawn(cmd, {
    cwd: options.cwd ?? REPO_ROOT,
    env: options.env ? { ...process.env, ...options.env } : process.env,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

function sha256Hex(content: string | Uint8Array): string {
  return createHash('sha256').update(content).digest('hex');
}

describe('shell syntax and static monolith-cleanup checks', () => {
  test('every scripts/*.sh passes bash -n syntax check', async () => {
    const scriptsDir = join(REPO_ROOT, 'scripts');
    const shFiles = readdirSync(scriptsDir)
      .filter((name) => name.endsWith('.sh'))
      .sort();
    expect(shFiles.length).toBeGreaterThanOrEqual(5);

    for (const file of shFiles) {
      const res = await runCmd(['bash', '-n', join(scriptsDir, file)]);
      expect(res.code, `bash -n failed for scripts/${file}: ${res.stderr}`).toBe(0);
    }
  });

  test('orphaned monolith infra/ecosystem.config.cjs is removed and split scripts reference zero missing repo files or package.json scripts', () => {
    expect(existsSync(join(REPO_ROOT, 'infra/ecosystem.config.cjs'))).toBe(false);
    expect(existsSync(join(REPO_ROOT, 'infra/catalog.ecosystem.config.cjs'))).toBe(true);
    expect(existsSync(join(REPO_ROOT, 'infra/builder-cvm.ecosystem.config.cjs'))).toBe(true);

    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    const validPkgScripts = new Set(Object.keys(pkg.scripts));

    const targetScripts = ['scripts/deploy-remote.sh', 'scripts/backup.sh', 'scripts/rollback.sh'];
    const removedMonolithRelics = [
      'scripts/index-env.sh',
      'scripts/shared-caddy.ts',
      'scripts/backup-install.sh',
      'packages/nostr/discovery-relays.json',
      'packages/multiplayer',
    ];
    const portedCutoverScripts = [
      'scripts/legacy-images.sh',
      'scripts/build-studio-soyli.ts',
      'scripts/backend-sandbox-install.sh',
      'scripts/backend-workers.ts',
      'scripts/backend-preflight.ts',
      'scripts/backend-service.sh',
      'scripts/turn-setup.sh',
      'scripts/backup-data.py',
    ];
    for (const rel of portedCutoverScripts) {
      expect(existsSync(join(REPO_ROOT, rel)), `missing required cutover helper: ${rel}`).toBe(true);
    }

    for (const scriptRel of targetScripts) {
      const content = readFileSync(join(REPO_ROOT, scriptRel), 'utf8');

      for (const relic of removedMonolithRelics) {
        expect(content, `${scriptRel} must not reference removed monolith path ${relic}`).not.toContain(
          relic,
        );
      }

      // Every services-side repo path referenced via $SERVICES_RELEASE, $ACTIVE_SERVICES_DIR, $SERVICES_TARGET, or $SCRIPT_DIR must exist.
      const svcPathRe =
        /\$(?:SERVICES_RELEASE|ACTIVE_SERVICES_DIR|SERVICES_TARGET|smoke_dir)\/((?:scripts|infra|services|apps|packages|deploy)\/[A-Za-z0-9._/-]+)/g;
      for (const match of content.matchAll(svcPathRe)) {
        const rel = match[1];
        expect(
          existsSync(join(REPO_ROOT, rel)),
          `${scriptRel} references missing services repo path: ${rel}`,
        ).toBe(true);
      }

      const scriptDirRe = /\$SCRIPT_DIR\/([A-Za-z0-9._-]+)/g;
      for (const match of content.matchAll(scriptDirRe)) {
        const rel = `scripts/${match[1]}`;
        expect(
          existsSync(join(REPO_ROOT, rel)),
          `${scriptRel} references missing script: ${rel}`,
        ).toBe(true);
      }

      // Every `bun run <name>` in services build sections must exist in napplet-services package.json.
      // (Web build runs inside $WEB_RELEASE where `build` belongs to soytec/napplet-soy.)
      const lines = content.split('\n');
      let inWebBuildBlock = false;
      for (const line of lines) {
        if (line.includes('napplet-web-build')) inWebBuildBlock = true;
        if (inWebBuildBlock && line.includes('$WEB_RELEASE')) inWebBuildBlock = false;
        if (inWebBuildBlock) continue;
        const runMatches = line.matchAll(/(?:\$2|bun)\s+run\s+([a-zA-Z0-9:_-]+)/g);
        for (const match of runMatches) {
          const scriptName = match[1];
          expect(
            validPkgScripts.has(scriptName),
            `${scriptRel} invokes nonexistent package.json script: bun run ${scriptName}`,
          ).toBe(true);
        }
      }
    }
  });

  test('deploy-remote.sh switches to readable $DEPLOY_ROOT before unprivileged runuser invocations (including build-studio-soyli.ts)', () => {
    const deploySh = readFileSync(join(REPO_ROOT, 'scripts/deploy-remote.sh'), 'utf8');
    const pm2DefEnd = deploySh.indexOf('\natomic_symlink()');
    expect(pm2DefEnd).toBeGreaterThan(-1);
    const body = deploySh.slice(pm2DefEnd);
    const cdIdx = body.search(/^\s*cd\s+"\$DEPLOY_ROOT"\s*$/m);
    const firstRunuserIdx = body.indexOf('runuser -u');
    const studioSoyliIdx = body.indexOf('build-studio-soyli.ts');
    expect(cdIdx).toBeGreaterThan(-1);
    expect(firstRunuserIdx).toBeGreaterThan(cdIdx);
    expect(studioSoyliIdx).toBeGreaterThan(cdIdx);
  });
});

describe('scripts/deploy-caddy.ts', () => {
  function expectSseExcludedFromEncode(caddyfile: string, siteBlock: string) {
    expect(caddyfile).not.toMatch(/^\s*encode\s+zstd\s+gzip\s*$/m);
    const compressible = extractBlock(siteBlock, /@compressible\s*\{/);
    expect(compressible).toContain('not path /api/studio/events');
    expect(compressible).toContain('not header Accept *text/event-stream*');
    expect(siteBlock).toContain('\tencode @compressible zstd gzip');
  }

  test('renders dedicated public Caddyfile with exact route precedence, SSE no-encode + flush_interval, @internal 404, GRASP CORS, and no loopback bind', () => {
    const rendered = renderCaddyfile({
      mode: 'dedicated',
      site: 'napplet.soy',
      blossom: 'blossom.napplet.soy',
      grasp: 'git.napplet.soy',
      relay: 'relay.napplet.soy',
      ports: {
        web: 3040,
        catalog: 19350,
        studio: 19352,
        relay: 19347,
        blossom: 19348,
        grasp: 19349,
      },
    });

    // Deterministic rendering
    expect(
      renderCaddyfile({
        mode: 'dedicated',
        site: 'napplet.soy',
        blossom: 'blossom.napplet.soy',
        grasp: 'git.napplet.soy',
        relay: 'relay.napplet.soy',
        ports: { web: 3040 },
      }),
    ).toBe(rendered);

    // Public mode MUST NOT emit loopback-only bind
    expect(rendered).not.toContain('bind 127.0.0.1');
    expect(rendered).not.toContain('bind 127.0.0.1 ::1');

    // Dedicated mode includes top-level admin off global block
    expect(rendered.startsWith('{\n\tadmin off\n}')).toBe(true);

    // Main site route precedence & SSE exclusion from compression
    const siteBlock = extractBlock(rendered, /^napplet\.soy\s*\{/m);
    expectSseExcludedFromEncode(rendered, siteBlock);
    const siteHeader = extractBlock(siteBlock, /header\s*\{/);
    expect(siteHeader).toContain('Strict-Transport-Security "max-age=31536000; includeSubDomains"');
    const internalIdx = siteBlock.indexOf('handle @internal');
    const studioIdx = siteBlock.indexOf('handle @studio');
    const catalogIdx = siteBlock.indexOf('handle @catalog');
    const relayIdx = siteBlock.indexOf('handle @relay');
    const fallbackIdx = siteBlock.lastIndexOf('\thandle {');

    expect(internalIdx).toBeGreaterThan(-1);
    expect(studioIdx).toBeGreaterThan(internalIdx);
    expect(catalogIdx).toBeGreaterThan(studioIdx);
    expect(relayIdx).toBeGreaterThan(catalogIdx);
    expect(fallbackIdx).toBeGreaterThan(relayIdx);

    // @internal fail-closed 404
    expect(siteBlock).toContain('@internal path /internal /internal/*');
    const internalHandle = extractBlock(siteBlock, /handle @internal\s*\{/);
    expect(internalHandle).toContain('respond 404');
    expect(internalHandle).not.toContain('reverse_proxy');

    // @studio SSE streaming with flush_interval -1
    expect(siteBlock).toContain('@studio path /api/studio /api/studio/*');
    const studioHandle = extractBlock(siteBlock, /handle @studio\s*\{/);
    expect(studioHandle).toContain('reverse_proxy 127.0.0.1:19352');
    expect(studioHandle).toContain('flush_interval -1');

    // @catalog routes
    expect(siteBlock).toContain(
      '@catalog path /api/* /cli/download/* /.well-known/napplet.json /sitemap.xml /robots.txt',
    );
    const catalogHandle = extractBlock(siteBlock, /handle @catalog\s*\{/);
    expect(catalogHandle).toContain('reverse_proxy 127.0.0.1:19350');

    // @relay routes
    expect(siteBlock).toContain('@relay path /relay /relay/*');
    const relayHandle = extractBlock(siteBlock, /handle @relay\s*\{/);
    expect(relayHandle).toContain('reverse_proxy 127.0.0.1:19347');

    // Fallback routes to stateless web
    const fallbackHandle = siteBlock.slice(fallbackIdx);
    expect(fallbackHandle).toContain('reverse_proxy 127.0.0.1:3040');

    // www redirect, dedicated relay, Blossom, and GRASP blocks
    const wwwBlock = extractBlock(rendered, /^www\.napplet\.soy\s*\{/m);
    expect(wwwBlock).toContain(
      'header Strict-Transport-Security "max-age=31536000; includeSubDomains"',
    );
    expect(wwwBlock).toContain('redir https://napplet.soy{uri} permanent');

    const relayDomainBlock = extractBlock(rendered, /^relay\.napplet\.soy\s*\{/m);
    expect(relayDomainBlock).toContain('header -Server');
    expect(relayDomainBlock).toContain('reverse_proxy 127.0.0.1:19347');

    const blossomBlock = extractBlock(rendered, /^blossom\.napplet\.soy\s*\{/m);
    expect(blossomBlock).toContain('header -Server');
    expect(blossomBlock).toContain('reverse_proxy 127.0.0.1:19348');

    const graspBlock = extractBlock(rendered, /^git\.napplet\.soy\s*\{/m);
    expect(graspBlock).toContain('@private path /metrics /metrics/*');
    expect(graspBlock).toContain('respond 404');
    expect(graspBlock).toContain('Git-Protocol');
    expect(graspBlock).toContain('respond 204');
    expect(graspBlock).toContain('defer');
    expect(graspBlock).not.toContain('Access-Control-Allow-Credentials');
    expect(graspBlock).toContain('reverse_proxy 127.0.0.1:19349');
  });

  test('shared mode omits global options block and safely merges host Caddyfile imports', () => {
    const shared = renderCaddyfile({
      mode: 'shared',
      site: 'napplet.soy',
      blossom: 'blossom.napplet.soy',
      grasp: 'git.napplet.soy',
    });
    expect(shared).not.toContain('admin off');
    expect(shared).not.toContain('bind 127.0.0.1');
    expect(shared).toContain('napplet.soy {');
    const sharedSiteBlock = extractBlock(shared, /^napplet\.soy\s*\{/m);
    expectSseExcludedFromEncode(shared, sharedSiteBlock);
    expect(shared).toContain('Strict-Transport-Security "max-age=31536000; includeSubDomains"');

    // Repo template infra/Caddyfile must also exclude SSE from compression
    const infraCaddy = readFileSync(join(REPO_ROOT, 'infra/Caddyfile'), 'utf8');
    const infraSiteBlock = extractBlock(
      infraCaddy,
      /\{\$SPACE_SITE_ADDRESS:http:\/\/localhost:8080\}\s*\{/,
    );
    expectSseExcludedFromEncode(infraCaddy, infraSiteBlock);

    const hostOriginal = 'other.example.com {\n\trespond "ok"\n}\n';
    const added = mergeSharedHostCaddyfile(
      hostOriginal,
      '/etc/napplet-space/Caddyfile',
      '/opt/napplet-space/shared/Caddyfile.next',
    );
    expect(added).toContain('other.example.com {');
    expect(added).toContain('import /opt/napplet-space/shared/Caddyfile.next');

    const replaced = mergeSharedHostCaddyfile(
      `${hostOriginal}\nimport /etc/napplet-space/Caddyfile\n`,
      '/etc/napplet-space/Caddyfile',
      '/opt/napplet-space/shared/Caddyfile.next',
    );
    expect(replaced).toContain('import /opt/napplet-space/shared/Caddyfile.next');
    expect(replaced).not.toContain('import /etc/napplet-space/Caddyfile');

    expect(() =>
      mergeSharedHostCaddyfile(
        'import /etc/napplet-space/Caddyfile\nimport /etc/napplet-space/Caddyfile\n',
        '/etc/napplet-space/Caddyfile',
        '/opt/napplet-space/shared/Caddyfile.next',
      ),
    ).toThrow(/Duplicate/);
  });

  test('emits bind 127.0.0.1 ::1 ONLY when --bind-loopback is explicitly requested, and rejects port/domain collisions', async () => {
    const loopbackCaddy = renderCaddyfile({
      mode: 'dedicated',
      site: 'http://127.0.0.1:8080',
      www: null,
      blossom: 'http://127.0.0.1:8081',
      grasp: 'http://127.0.0.1:8082',
      bindLoopback: true,
      autoHttpsOff: true,
    });
    expect(loopbackCaddy).toContain('\tbind 127.0.0.1 ::1');
    expect(loopbackCaddy).toContain('\tauto_https off');
    expect(loopbackCaddy).not.toContain('Strict-Transport-Security');

    // CLI invocation check
    const cliRes = await runCmd([
      'bun',
      'scripts/deploy-caddy.ts',
      '--mode',
      'dedicated',
      '--site',
      'napplet.soy',
      '--blossom',
      'blossom.napplet.soy',
      '--grasp',
      'git.napplet.soy',
    ]);
    expect(cliRes.code).toBe(0);
    expect(cliRes.stdout).toContain('handle @internal');
    expect(cliRes.stdout).not.toContain('bind 127.0.0.1');

    // Port collision rejected
    expect(() =>
      renderCaddyfile({
        mode: 'dedicated',
        site: 'napplet.soy',
        blossom: 'blossom.napplet.soy',
        grasp: 'git.napplet.soy',
        ports: { web: 19350, catalog: 19350 },
      }),
    ).toThrow(/Port collision/);

    // Duplicate domain rejected
    expect(() =>
      renderCaddyfile({
        mode: 'dedicated',
        site: 'napplet.soy',
        blossom: 'napplet.soy',
        grasp: 'git.napplet.soy',
      }),
    ).toThrow(/Duplicate/);
  });
});

describe('scripts/backup.sh round-trip (WAL SQLite + verify + restore safety)', () => {
  function seedWalDb(dbPath: string, table: string, rows: Array<[number, string]>) {
    mkdirSync(resolve(dbPath, '..'), { recursive: true });
    const db = new Database(dbPath, { create: true });
    db.exec(`PRAGMA journal_mode=WAL; CREATE TABLE ${table} (id INTEGER PRIMARY KEY, label TEXT NOT NULL);`);
    const insert = db.prepare(`INSERT INTO ${table} (id, label) VALUES (?, ?)`);
    for (const [id, label] of rows) {
      insert.run(id, label);
    }
    return db;
  }

  function readRows(dbPath: string, table: string): Array<{ id: number; label: string }> {
    const db = new Database(dbPath, { readonly: true });
    try {
      const check = db.query('PRAGMA integrity_check').all() as Array<{ integrity_check?: string }>;
      expect(check).toEqual([{ integrity_check: 'ok' }]);
      return db.query(`SELECT id, label FROM ${table} ORDER BY id`).all() as Array<{
        id: number;
        label: string;
      }>;
    } finally {
      db.close();
    }
  }

  for (const engine of ['auto', 'bun'] as const) {
    test(`hot backup -> verify -> restore safety refusal -> forced restore matches 100% (engine=${engine})`, async () => {
      const work = mkdtempSync(join(tmpdir(), `napplet-backup-test-${engine}-`));
      const liveDbs: Database[] = [];
      try {
        const stateDir = join(work, 'state');
        const deployRoot = join(work, 'deploy');
        const ownerHex = 'a'.repeat(64);

        const dbFixtures = [
          {
            rel: 'index/catalog.sqlite',
            table: 'manifests',
            rows: [
              [1, 'synth-pad'],
              [2, 'pixel-quest'],
            ] as Array<[number, string]>,
          },
          {
            rel: 'community/community.sqlite',
            table: 'aliases',
            rows: [[1, 'alice/synth']] as Array<[number, string]>,
          },
          {
            rel: 'blossom/index.sqlite',
            table: 'blobs',
            rows: [[1, 'deadbeef']] as Array<[number, string]>,
          },
          {
            rel: 'studio/requests.sqlite',
            table: 'requests',
            rows: [[1, 'req-001']] as Array<[number, string]>,
          },
          {
            rel: 'studio/studio.sqlite',
            table: 'projects',
            rows: [[1, 'draft-root']] as Array<[number, string]>,
          },
          {
            rel: `studio/owners/${ownerHex}/studio.sqlite`,
            table: 'owner_projects',
            rows: [[1, 'owner-draft']] as Array<[number, string]>,
          },
          {
            rel: 'builder-cvm/builder.sqlite',
            table: 'sessions',
            rows: [[1, 'cvm-session-1']] as Array<[number, string]>,
          },
          {
            rel: 'cvm/boards.sqlite',
            table: 'boards',
            rows: [[1, 'main-board']] as Array<[number, string]>,
          },
          {
            rel: 'cvm/boards.sqlite.dynamic.sqlite',
            table: 'dynamic_state',
            rows: [
              [1, 'app-handler-alpha'],
              [2, 'app-handler-beta'],
            ] as Array<[number, string]>,
          },
        ];

        // Keep live WAL writers OPEN during backup to prove hot snapshotting works!
        for (const fixture of dbFixtures) {
          liveDbs.push(seedWalDb(join(stateDir, fixture.rel), fixture.table, fixture.rows));
        }

        // Moderation policy JSON
        mkdirSync(join(stateDir, 'moderation'), { recursive: true });
        writeFileSync(
          join(stateDir, 'moderation/policy.json'),
          JSON.stringify({ version: 1, revision: 3, rules: [], featured: [], admins: [], backendCreators: [], audit: [], used: [] }),
        );

        // Release symlinks & public deploy manifest metadata
        mkdirSync(join(deployRoot, 'releases/services/rel-svc-1/deploy'), { recursive: true });
        mkdirSync(join(deployRoot, 'releases/web/rel-web-1'), { recursive: true });
        writeFileSync(
          join(deployRoot, 'releases/services/rel-svc-1/deploy/manifest.json'),
          readFileSync(join(REPO_ROOT, 'deploy/manifest.json'), 'utf8'),
        );
        symlinkSync(join(deployRoot, 'releases/services/rel-svc-1'), join(deployRoot, 'releases/services/current'));
        symlinkSync(join(deployRoot, 'releases/web/rel-web-1'), join(deployRoot, 'releases/web/current'));

        const backupDir = join(work, 'backup-out');
        const env = { NAPPLET_BACKUP_SQLITE_ENGINE: engine };

        const backupRes = await runCmd(
          [
            'bash',
            'scripts/backup.sh',
            '--state-dir',
            stateDir,
            '--deploy-root',
            deployRoot,
            '--out-dir',
            backupDir,
          ],
          { env },
        );
        expect(backupRes.code, backupRes.stderr).toBe(0);
        expect(existsSync(join(backupDir, 'SHA256SUMS'))).toBe(true);
        expect(existsSync(join(backupDir, 'backup-manifest.json'))).toBe(true);
        expect(existsSync(join(backupDir, 'metadata/releases.json'))).toBe(true);
        expect(existsSync(join(backupDir, 'metadata/deploy-manifest.json'))).toBe(true);

        const manifest = JSON.parse(readFileSync(join(backupDir, 'backup-manifest.json'), 'utf8'));
        expect(manifest.schema).toBe('soytec-backup/v1');
        expect(manifest.databases.length).toBe(dbFixtures.length);

        // Close live writers now
        while (liveDbs.length) liveDbs.pop()?.close();

        // Explicit --verify must pass
        const verifyRes = await runCmd(['bash', 'scripts/backup.sh', '--verify', backupDir], { env });
        expect(verifyRes.code, verifyRes.stderr).toBe(0);
        expect(verifyRes.stdout).toContain(`${dbFixtures.length} SQLite DBs passed PRAGMA integrity_check`);

        // Prepare a non-empty restore target with pre-existing data + stale WAL file
        const restoreTarget = join(work, 'restored-state');
        mkdirSync(join(restoreTarget, 'index'), { recursive: true });
        writeFileSync(join(restoreTarget, 'index/marker.txt'), 'existing-data');
        writeFileSync(join(restoreTarget, 'index/catalog.sqlite-wal'), 'stale-wal-junk');

        // 1. Restore WITHOUT --force MUST refuse and leave marker untouched
        const refusedRes = await runCmd(
          ['bash', 'scripts/backup.sh', '--restore', backupDir, '--target', restoreTarget],
          { env },
        );
        expect(refusedRes.code).not.toBe(0);
        expect(refusedRes.stderr).toContain('--force');
        expect(readFileSync(join(restoreTarget, 'index/marker.txt'), 'utf8')).toBe('existing-data');
        expect(existsSync(join(restoreTarget, 'index/catalog.sqlite'))).toBe(false);

        // 1b. Non-empty --studio-target without --force MUST name the studio target in the refusal message
        const emptyMainTarget = join(work, 'empty-main-state');
        const nonEmptyStudioTarget = join(work, 'existing-studio-state');
        mkdirSync(emptyMainTarget, { recursive: true });
        mkdirSync(nonEmptyStudioTarget, { recursive: true });
        writeFileSync(join(nonEmptyStudioTarget, 'marker.txt'), 'studio-data');
        const studioRefusedRes = await runCmd(
          [
            'bash',
            'scripts/backup.sh',
            '--restore',
            backupDir,
            '--target',
            emptyMainTarget,
            '--studio-target',
            nonEmptyStudioTarget,
          ],
          { env },
        );
        expect(studioRefusedRes.code).not.toBe(0);
        expect(studioRefusedRes.stderr).toContain(nonEmptyStudioTarget);

        // 2. --dry-run MUST succeed without writing anything
        const dryRes = await runCmd(
          ['bash', 'scripts/backup.sh', '--restore', backupDir, '--target', restoreTarget, '--dry-run'],
          { env },
        );
        expect(dryRes.code, dryRes.stderr).toBe(0);
        expect(dryRes.stdout).toContain('[dry-run]');
        expect(existsSync(join(restoreTarget, 'index/catalog.sqlite'))).toBe(false);

        // 3. Restore WITH --force MUST succeed, clear stale WAL, and restore 100% of rows + integrity
        const forceRes = await runCmd(
          ['bash', 'scripts/backup.sh', '--restore', backupDir, '--target', restoreTarget, '--force'],
          { env },
        );
        expect(forceRes.code, forceRes.stderr).toBe(0);
        expect(existsSync(join(restoreTarget, 'index/catalog.sqlite-wal'))).toBe(false);

        for (const fixture of dbFixtures) {
          const restoredRows = readRows(join(restoreTarget, fixture.rel), fixture.table);
          expect(restoredRows).toEqual(fixture.rows.map(([id, label]) => ({ id, label })));
        }
        const restoredPolicy = JSON.parse(
          readFileSync(join(restoreTarget, 'moderation/policy.json'), 'utf8'),
        );
        expect(restoredPolicy.revision).toBe(3);

        // 4. Tamper check: corrupting a backed-up DB MUST fail --verify
        const dbFile = join(backupDir, 'databases/community/community.sqlite');
        const originalBytes = readFileSync(dbFile);
        const tampered = Buffer.from(originalBytes);
        tampered[0] = tampered[0] ^ 0xff;
        writeFileSync(dbFile, tampered);

        const tamperedVerify = await runCmd(['bash', 'scripts/backup.sh', '--verify', backupDir], {
          env,
        });
        expect(tamperedVerify.code).not.toBe(0);
        expect(tamperedVerify.stderr).toContain('SHA-256 mismatch');
      } finally {
        while (liveDbs.length) liveDbs.pop()?.close();
        rmSync(work, { recursive: true, force: true });
      }
    });
  }
});

describe('scripts/rollback.sh', () => {
  function setupRollbackFixture(work: string) {
    const root = join(work, 'deploy-root');
    const svcR1 = join(root, 'releases/services/rel-100');
    const svcR2 = join(root, 'releases/services/rel-200');
    const webR1 = join(root, 'releases/web/rel-100');
    const webR2 = join(root, 'releases/web/rel-200');
    for (const dir of [svcR1, svcR2, webR1, webR2, join(root, 'shared')]) {
      mkdirSync(dir, { recursive: true });
    }
    symlinkSync(svcR2, join(root, 'releases/services/current'));
    symlinkSync(svcR1, join(root, 'releases/services/previous'));
    symlinkSync(join(root, 'releases/services/current'), join(root, 'current'));
    symlinkSync(webR2, join(root, 'releases/web/current'));
    symlinkSync(webR1, join(root, 'releases/web/previous'));
    writeFileSync(join(root, 'shared/Caddyfile.previous'), '# valid-previous-caddy\n');
    const activeCaddy = join(work, 'active.Caddyfile');
    writeFileSync(activeCaddy, '# current-caddy\n');
    return { root, svcR1, svcR2, webR1, webR2, activeCaddy };
  }

  test('--dry-run leaves symlinks untouched, real rollback switches atomically & restores Caddyfile, and invalid targets/Caddyfiles fail closed', async () => {
    const work = mkdtempSync(join(tmpdir(), 'napplet-rollback-test-'));
    try {
      const { root, svcR1, svcR2, webR1, webR2, activeCaddy } = setupRollbackFixture(work);

      // Fake caddy validator binary that rejects files containing "INVALID_CADDY"
      const fakeBin = join(work, 'bin');
      mkdirSync(fakeBin, { recursive: true });
      const fakeCaddy = join(fakeBin, 'caddy');
      writeFileSync(
        fakeCaddy,
        `#!/usr/bin/env bash
if [[ "$1" == "validate" ]]; then
  cfg=""
  while [[ $# -gt 0 ]]; do
    if [[ "$1" == "--config" ]]; then cfg="$2"; shift 2; else shift; fi
  done
  if grep -q "INVALID_CADDY" "$cfg"; then
    echo "invalid caddyfile syntax" >&2
    exit 1
  fi
  exit 0
fi
exit 0
`,
      );
      chmodSync(fakeCaddy, 0o755);

      // 1. --dry-run must NOT mutate symlinks or Caddyfile
      const dryRes = await runCmd([
        'bash',
        'scripts/rollback.sh',
        '--root',
        root,
        '--component',
        'all',
        '--caddy-config',
        activeCaddy,
        '--caddy-bin',
        fakeCaddy,
        '--dry-run',
        '--skip-service-reload',
      ]);
      expect(dryRes.code, dryRes.stderr).toBe(0);
      expect(dryRes.stdout).toContain('[dry-run]');
      expect(realpathSync(join(root, 'releases/services/current'))).toBe(realpathSync(svcR2));
      expect(realpathSync(join(root, 'releases/web/current'))).toBe(realpathSync(webR2));
      expect(readFileSync(activeCaddy, 'utf8')).toBe('# current-caddy\n');

      // 2. Invalid Caddyfile snapshot must fail BEFORE mutating any symlink
      writeFileSync(join(root, 'shared/Caddyfile.previous'), 'INVALID_CADDY\n');
      const badCaddyRes = await runCmd([
        'bash',
        'scripts/rollback.sh',
        '--root',
        root,
        '--component',
        'all',
        '--caddy-config',
        activeCaddy,
        '--caddy-bin',
        fakeCaddy,
        '--skip-service-reload',
      ]);
      expect(badCaddyRes.code).not.toBe(0);
      expect(realpathSync(join(root, 'releases/services/current'))).toBe(realpathSync(svcR2));
      expect(realpathSync(join(root, 'releases/web/current'))).toBe(realpathSync(webR2));
      expect(readFileSync(activeCaddy, 'utf8')).toBe('# current-caddy\n');

      // Restore valid snapshot and execute real atomic rollback
      writeFileSync(join(root, 'shared/Caddyfile.previous'), '# valid-previous-caddy\n');
      const rbRes = await runCmd([
        'bash',
        'scripts/rollback.sh',
        '--root',
        root,
        '--component',
        'all',
        '--caddy-config',
        activeCaddy,
        '--caddy-bin',
        fakeCaddy,
        '--skip-service-reload',
      ]);
      expect(rbRes.code, rbRes.stderr).toBe(0);
      expect(lstatSync(join(root, 'releases/services/current')).isSymbolicLink()).toBe(true);
      expect(realpathSync(join(root, 'releases/services/current'))).toBe(realpathSync(svcR1));
      expect(realpathSync(join(root, 'releases/services/previous'))).toBe(realpathSync(svcR2));
      expect(realpathSync(join(root, 'current'))).toBe(realpathSync(svcR1));
      expect(realpathSync(join(root, 'releases/web/current'))).toBe(realpathSync(webR1));
      expect(realpathSync(join(root, 'releases/web/previous'))).toBe(realpathSync(webR2));
      expect(readFileSync(activeCaddy, 'utf8')).toBe('# valid-previous-caddy\n');
      expect(readlinkSync(join(root, 'current'))).toContain('releases/services/current');

      // 3. Roll back single component (`web`) explicitly via --to rel-200
      const webOnlyRes = await runCmd([
        'bash',
        'scripts/rollback.sh',
        '--root',
        root,
        '--component',
        'web',
        '--to',
        'rel-200',
        '--caddy-bin',
        fakeCaddy,
        '--skip-service-reload',
      ]);
      expect(webOnlyRes.code, webOnlyRes.stderr).toBe(0);
      expect(realpathSync(join(root, 'releases/web/current'))).toBe(realpathSync(webR2));
      expect(realpathSync(join(root, 'releases/services/current'))).toBe(realpathSync(svcR1));

      // 4. Missing target release fails cleanly with actionable error & zero mutation
      const missingRes = await runCmd([
        'bash',
        'scripts/rollback.sh',
        '--root',
        root,
        '--component',
        'all',
        '--to',
        'rel-999-nonexistent',
        '--skip-service-reload',
      ]);
      expect(missingRes.code).not.toBe(0);
      expect(missingRes.stderr).toContain('rel-999-nonexistent');
      expect(realpathSync(join(root, 'releases/services/current'))).toBe(realpathSync(svcR1));

      // 5. Traversal release id is rejected
      const traversalRes = await runCmd([
        'bash',
        'scripts/rollback.sh',
        '--root',
        root,
        '--component',
        'services',
        '--to',
        '../web',
        '--skip-service-reload',
      ]);
      expect(traversalRes.code).not.toBe(0);
      expect(traversalRes.stderr).toContain('Invalid --to release id');
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  test('shared mode validates merged host Caddyfile via deploy-caddy.ts and restores host snapshot when no prior fragment existed', async () => {
    const work = mkdtempSync(join(tmpdir(), 'napplet-rollback-shared-'));
    try {
      const { root, svcR1, svcR2, activeCaddy } = setupRollbackFixture(work);
      const hostCaddy = join(work, 'host.Caddyfile');
      writeFileSync(
        hostCaddy,
        `other.example.com {\n\trespond "ok"\n}\nimport ${activeCaddy}\n`,
      );
      writeFileSync(
        join(root, 'shared/Caddyfile.host.previous'),
        'other.example.com {\n\trespond "ok"\n}\n',
      );
      writeFileSync(join(root, 'shared/Caddyfile.previous'), '# valid-fragment\n');

      // Fake caddy that records the exact config file contents passed to `validate`
      const validatedLog = join(work, 'validated.txt');
      const fakeCaddy = join(work, 'fake-caddy');
      writeFileSync(
        fakeCaddy,
        `#!/usr/bin/env bash
cfg=""
while [[ $# -gt 0 ]]; do
  if [[ "$1" == "--config" ]]; then cfg="$2"; shift 2; else shift; fi
done
cat "$cfg" > "${validatedLog}"
if grep -q "INVALID_HOST" "$cfg"; then exit 1; fi
exit 0
`,
      );
      chmodSync(fakeCaddy, 0o755);

      const res = await runCmd([
        'bash',
        'scripts/rollback.sh',
        '--root',
        root,
        '--component',
        'services',
        '--proxy-mode',
        'shared',
        '--caddy-config',
        activeCaddy,
        '--host-caddy-config',
        hostCaddy,
        '--caddy-bin',
        fakeCaddy,
        '--skip-service-reload',
      ]);
      expect(res.code, res.stderr).toBe(0);
      // Confirm caddy validate received the MERGED host Caddyfile importing Caddyfile.previous (not just the fragment!)
      const validatedContent = readFileSync(validatedLog, 'utf8');
      expect(validatedContent).toContain('other.example.com {');
      expect(validatedContent).toContain(`import ${join(root, 'shared/Caddyfile.previous')}`);
      expect(realpathSync(join(root, 'releases/services/current'))).toBe(realpathSync(svcR1));

      // Now test initial-shared-deploy rollback where Caddyfile.previous does not exist, only Caddyfile.host.previous
      rmSync(join(root, 'shared/Caddyfile.previous'));
      const resHostOnly = await runCmd([
        'bash',
        'scripts/rollback.sh',
        '--root',
        root,
        '--component',
        'services',
        '--to',
        'rel-200',
        '--proxy-mode',
        'shared',
        '--caddy-config',
        activeCaddy,
        '--host-caddy-config',
        hostCaddy,
        '--caddy-bin',
        fakeCaddy,
        '--skip-service-reload',
      ]);
      expect(resHostOnly.code, resHostOnly.stderr).toBe(0);
      expect(readFileSync(hostCaddy, 'utf8')).toBe('other.example.com {\n\trespond "ok"\n}\n');
      expect(existsSync(activeCaddy)).toBe(false);
      expect(realpathSync(join(root, 'releases/services/current'))).toBe(realpathSync(svcR2));
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  test('all infra/*.ecosystem.config.cjs configs (including grasp) load cleanly with persisted runtime.env topology', async () => {
    const runtimeEnv = {
      SPACE_RELEASE_DIR: REPO_ROOT,
      SPACE_RELEASE_ID: 'rel-verify-1',
      SPACE_SERVICE_PREFIX: 'napplet',
      BUN_BIN: 'bun',
      SPACE_DOMAIN: 'napplet.soy',
      SPACE_SITE_ORIGIN: 'https://napplet.soy',
      SPACE_BLOSSOM_ORIGIN: 'https://blossom.napplet.soy',
      SPACE_BLOSSOM_PORT: '19348',
      SPACE_BLOSSOM_INSTANCE: 'napplet.soy',
      SPACE_GRASP_ORIGIN: 'https://git.napplet.soy',
      SPACE_GRASP_BIND: '127.0.0.1:19349',
      SPACE_GRASP_INSTANCE: 'napplet.soy',
      SPACE_GRASP_LOCAL: '0',
      SPACE_RELAY_ORIGIN: 'https://relay.napplet.soy',
      SPACE_RELAY_ALIASES: 'https://napplet.soy/relay',
      SPACE_RELAY_BIND: '127.0.0.1:19347',
      SPACE_RELAY_CVM_BIND: '127.0.0.1:19351',
      SPACE_RELAY_INSTANCE: 'napplet.soy',
      SPACE_CATALOG_HOST: '127.0.0.1',
      SPACE_CATALOG_PORT: '19350',
      SPACE_CLI_DOWNLOAD_DIR: '/opt/napplet-space/downloads/cli',
      SPACE_MODERATION_FILE: '/var/lib/napplet-space/moderation/policy.json',
      SPACE_INDEX_DIR: '/var/lib/napplet-space/index',
      SPACE_INDEX_RELAYS: 'ws://127.0.0.1:19347/relay,wss://relay.primal.net',
      SPACE_INDEX_HINTS: 'wss://relay.napplet.soy,wss://relay.primal.net',
      SPACE_INDEX_LOCAL_BLOSSOM: 'http://127.0.0.1:19348',
      SPACE_COMMUNITY_DIR: '/var/lib/napplet-space/community',
      SPACE_CVM_KEY_PATH: '/var/lib/napplet-space/cvm/identity',
      SPACE_CVM_DATA_PATH: '/var/lib/napplet-space/cvm/boards.sqlite',
      SPACE_CVM_RELAYS: 'ws://127.0.0.1:19351',
      SPACE_CVM_PUBLIC_RELAYS: 'wss://relay.napplet.soy',
      SPACE_CVM_ANNOUNCE: '1',
      SPACE_CVM_PUBKEY: 'a'.repeat(64),
      SPACE_TURN_URLS: 'turn:napplet.soy:3478?transport=udp,turn:napplet.soy:3478?transport=tcp',
      SPACE_TURN_SECRET_PATH: '/var/lib/napplet-space/cvm/turn-secret',
      SPACE_DYNAMIC_ENABLED: '1',
      SPACE_DYNAMIC_CREATORS: 'c'.repeat(64),
      SPACE_DYNAMIC_SOURCE_ORIGINS: 'https://git.napplet.soy',
      SPACE_ADMIN_PUBKEYS: 'b'.repeat(64),
      BUILDER_CVM_RELAYS: 'ws://127.0.0.1:19351',
    };

    const configs = [
      'infra/catalog.ecosystem.config.cjs',
      'infra/relay.ecosystem.config.cjs',
      'infra/blossom.ecosystem.config.cjs',
      'infra/grasp.ecosystem.config.cjs',
      'infra/indexer.ecosystem.config.cjs',
      'infra/cvm.ecosystem.config.cjs',
      'infra/builder-cvm.ecosystem.config.cjs',
    ];

    const res = await runCmd(
      [
        'bun',
        '-e',
        `
        const configs = JSON.parse(process.argv[1]);
        const out = {};
        for (const rel of configs) {
          const mod = require(process.cwd() + "/" + rel);
          if (!Array.isArray(mod.apps) || mod.apps.length !== 1) throw new Error("Invalid PM2 config: " + rel);
          out[rel] = { name: mod.apps[0].name, env: mod.apps[0].env };
        }
        console.log(JSON.stringify(out));
        `,
        JSON.stringify(configs),
      ],
      { env: runtimeEnv },
    );
    expect(res.code, res.stderr).toBe(0);
    const loaded = JSON.parse(res.stdout) as Record<
      string,
      { name: string; env: Record<string, string> }
    >;
    expect(loaded['infra/grasp.ecosystem.config.cjs'].name).toBe('napplet-grasp');
    expect(loaded['infra/grasp.ecosystem.config.cjs'].env.NGIT_DOMAIN).toBe('git.napplet.soy');
    expect(loaded['infra/catalog.ecosystem.config.cjs'].env.SPACE_CVM_PUBKEY).toBe('a'.repeat(64));
    expect(loaded['infra/catalog.ecosystem.config.cjs'].env.SPACE_SITE_ORIGIN).toBe(
      'https://napplet.soy',
    );
    expect(loaded['infra/relay.ecosystem.config.cjs'].env.SPACE_SERVICE_URL).toBe(
      'https://relay.napplet.soy',
    );
    expect(loaded['infra/blossom.ecosystem.config.cjs'].env.SPACE_BLOSSOM_ORIGIN).toBe(
      'https://blossom.napplet.soy',
    );
    expect(loaded['infra/indexer.ecosystem.config.cjs'].env.SPACE_INDEX_RELAYS).toContain(
      'ws://127.0.0.1:19347/relay',
    );
    expect(loaded['infra/indexer.ecosystem.config.cjs'].env.SPACE_INDEX_LOCAL_BLOSSOM).toBe(
      'http://127.0.0.1:19348',
    );
    expect(loaded['infra/catalog.ecosystem.config.cjs'].env.SPACE_DYNAMIC_ENABLED).toBe('1');
    expect(loaded['infra/catalog.ecosystem.config.cjs'].env.SPACE_DYNAMIC_CREATORS).toBe(
      'c'.repeat(64),
    );
    expect(loaded['infra/catalog.ecosystem.config.cjs'].env.SPACE_DYNAMIC_SOURCE_ORIGINS).toBe(
      'https://git.napplet.soy',
    );
    expect(loaded['infra/catalog.ecosystem.config.cjs'].env.SPACE_INDEX_LOCAL_BLOSSOM).toBe(
      'http://127.0.0.1:19348',
    );
    expect(loaded['infra/catalog.ecosystem.config.cjs'].env.SPACE_ARTIFACT_DIR).toBe(
      join(REPO_ROOT, 'packages/backend/data/artifacts'),
    );
    expect(loaded['infra/cvm.ecosystem.config.cjs'].env.SPACE_MODERATION_FILE).toBe(
      '/var/lib/napplet-space/moderation/policy.json',
    );
    expect(loaded['infra/cvm.ecosystem.config.cjs'].env.SPACE_TURN_URLS).toContain(
      'turn:napplet.soy:3478',
    );
  });
});

describe('scripts/deploy-smoke.ts', () => {
  function startMockStack(overrides: {
    leakEdgeInternal?: boolean;
    allowSpoofedXff?: boolean;
    webCatalogStatus?: string;
    leakBunDebugHtml?: boolean;
  } = {}) {
    const catalogServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === '/api/health') {
          return Response.json({
            status: 'ok',
            service: 'catalog-api',
            contractVersion: 1,
            release: 'rel-test-1',
          });
        }
        if (url.pathname === '/internal/ssr/contract') {
          if (req.headers.has('x-forwarded-for') && !overrides.allowSpoofedXff) {
            return Response.json({ error: 'Proxied request rejected', code: 'LOOPBACK_ONLY' }, { status: 403 });
          }
          return Response.json({
            service: 'catalog-api',
            contractVersion: 1,
            release: 'rel-test-1',
          });
        }
        return Response.json({ error: 'Not found' }, { status: 404 });
      },
    });

    const webServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === '/api/health') {
          return Response.json({
            status: 'ok',
            service: 'napplet-web',
            stateless: true,
            contractVersion: 1,
            release: 'rel-test-1',
            catalog: {
              status: overrides.webCatalogStatus ?? 'ok',
              service: 'catalog-api',
              contractVersion: 1,
            },
          });
        }
        return new Response('Not found', { status: 404 });
      },
    });

    const edgeServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname.includes('%00')) {
          if (overrides.leakBunDebugHtml) {
            return new Response('<!doctype html><html><body>URIError: at fetch (apps/web/server.ts:75:1)</body></html>', {
              status: 400,
              headers: { 'Content-Type': 'text/html' },
            });
          }
          return new Response('Invalid path', { status: 400, headers: { 'Content-Type': 'text/plain' } });
        }
        if (url.pathname === '/internal/ssr/contract') {
          return overrides.leakEdgeInternal
            ? Response.json({ service: 'catalog-api', contractVersion: 1 }, { status: 200 })
            : new Response('Not found', { status: 404 });
        }
        if (url.pathname === '/' || url.pathname === '/studio' || url.pathname === '/studio/create') {
          return new Response('<!doctype html><html><body>napplet.soy</body></html>', {
            status: 200,
            headers: { 'Content-Type': 'text/html' },
          });
        }
        if (url.pathname === '/install.sh') {
          return new Response('#!/usr/bin/env sh\necho soyli\n', {
            status: 200,
            headers: { 'Content-Type': 'text/plain' },
          });
        }
        if (url.pathname === '/api/health') {
          return Response.json({ status: 'ok', service: 'catalog-api', contractVersion: 1 });
        }
        if (url.pathname === '/.well-known/napplet.json') {
          return Response.json({ version: 1, backend: { pubkey: 'f'.repeat(64), relays: ['wss://relay.napplet.soy'] } });
        }
        if (url.pathname === '/sitemap.xml') {
          return new Response('<urlset></urlset>', { status: 200, headers: { 'Content-Type': 'application/xml' } });
        }
        if (url.pathname === '/robots.txt') {
          return new Response('User-agent: *\nAllow: /\n', { status: 200, headers: { 'Content-Type': 'text/plain' } });
        }
        if (url.pathname === '/api/admin') {
          return Response.json({ error: 'Unauthorized' }, { status: 401 });
        }
        if (['/api/media', '/api/resources', '/api/relay-read'].includes(url.pathname)) {
          return Response.json({ error: 'Not found' }, { status: 404 });
        }
        return new Response('Not found', { status: 404 });
      },
    });

    return {
      catalogUrl: `http://127.0.0.1:${catalogServer.port}`,
      webUrl: `http://127.0.0.1:${webServer.port}`,
      edgeUrl: `http://127.0.0.1:${edgeServer.port}`,
      close() {
        catalogServer.stop(true);
        webServer.stop(true);
        edgeServer.stop(true);
      },
    };
  }

  test('passes full loopback + edge smoke suite against healthy mock split stack (API & CLI)', async () => {
    const stack = startMockStack();
    try {
      const report = await runDeploySmoke({
        catalogUrl: stack.catalogUrl,
        webUrl: stack.webUrl,
        edgeUrl: stack.edgeUrl,
        expectedServicesRelease: 'rel-test-1',
        expectedWebRelease: 'rel-test-1',
      });
      expect(report.ok).toBe(true);
      expect(report.failed).toBe(0);
      expect(report.passed).toBe(18);

      const cli = await runCmd([
        'bun',
        'scripts/deploy-smoke.ts',
        '--catalog-url',
        stack.catalogUrl,
        '--web-url',
        stack.webUrl,
        '--edge-url',
        stack.edgeUrl,
        '--json',
      ]);
      expect(cli.code, cli.stderr).toBe(0);
      const parsed = JSON.parse(cli.stdout);
      expect(parsed.ok).toBe(true);
      expect(parsed.passed).toBe(18);
    } finally {
      stack.close();
    }
  });

  test('fails loudly when /internal/ssr/contract leaks 200, catalog.status !== "ok", XFF is accepted, or /%00 leaks Bun HTML', async () => {
    expect(hasBunDebugHtmlLeak('Invalid path')).toBe(false);
    expect(hasBunDebugHtmlLeak('<html><body>URIError: bad</body></html>')).toBe(true);
    expect(hasBunDebugHtmlLeak('__bunfallback error page')).toBe(true);

    // 1. Edge leaks /internal/ssr/contract -> 200
    const leakStack = startMockStack({ leakEdgeInternal: true });
    try {
      const report = await runDeploySmoke({
        catalogUrl: leakStack.catalogUrl,
        webUrl: leakStack.webUrl,
        edgeUrl: leakStack.edgeUrl,
      });
      expect(report.ok).toBe(false);
      const failed = report.checks.filter((c) => !c.ok);
      expect(failed.map((c) => c.name)).toContain('edge:internal-ssr-blocked');
    } finally {
      leakStack.close();
    }

    // 2. Stateless web reports catalog.status !== "ok"
    const degradedWeb = startMockStack({ webCatalogStatus: 'unreachable' });
    try {
      const report = await runDeploySmoke({
        catalogUrl: degradedWeb.catalogUrl,
        webUrl: degradedWeb.webUrl,
        edgeUrl: degradedWeb.edgeUrl,
      });
      expect(report.ok).toBe(false);
      expect(report.checks.find((c) => c.name === 'web:health')?.ok).toBe(false);
    } finally {
      degradedWeb.close();
    }

    // 3. Direct catalog fails to reject spoofed X-Forwarded-For with 403
    const spoofedXff = startMockStack({ allowSpoofedXff: true });
    try {
      const report = await runDeploySmoke({ catalogUrl: spoofedXff.catalogUrl });
      expect(report.ok).toBe(false);
      expect(report.checks.find((c) => c.name === 'catalog:internal-ssr-rejects-xff')?.ok).toBe(false);
    } finally {
      spoofedXff.close();
    }

    // 4. Malformed /%00 leaks Bun debug HTML
    const debugLeak = startMockStack({ leakBunDebugHtml: true });
    try {
      const report = await runDeploySmoke({ edgeUrl: debugLeak.edgeUrl });
      expect(report.ok).toBe(false);
      expect(report.checks.find((c) => c.name === 'edge:malformed-nul-byte')?.ok).toBe(false);
    } finally {
      debugLeak.close();
    }
  });

  test('passes direct catalog-api and loopback XFF defense-in-depth checks against real startCatalogApiServer', async () => {
    const started = startCatalogApiServer({ hostname: '127.0.0.1', port: 0 });
    try {
      const report = await runDeploySmoke({ catalogUrl: started.origin });
      expect(report.ok).toBe(true);
      expect(report.passed).toBe(3);
      expect(report.checks.find((c) => c.name === 'catalog:health')?.ok).toBe(true);
      expect(report.checks.find((c) => c.name === 'catalog:internal-ssr-rejects-xff')?.status).toBe(
        403,
      );
      expect(report.checks.find((c) => c.name === 'catalog:internal-ssr-loopback')?.status).toBe(
        200,
      );
    } finally {
      await started.close(true);
    }
  });
});

describe('scripts/deploy-remote.sh --sync-cli-downloads', () => {
  test('verifies SHA256SUMS & per-archive .sha256 before installing and rejects tampered tarballs', async () => {
    const work = mkdtempSync(join(tmpdir(), 'napplet-cli-sync-test-'));
    const assets: Record<string, string> = {
      'soyli-darwin-arm64.tar.gz': 'mock-darwin-arm64-archive-bytes',
      'soyli-darwin-x64.tar.gz': 'mock-darwin-x64-archive-bytes',
      'soyli-linux-arm64.tar.gz': 'mock-linux-arm64-archive-bytes',
      'soyli-linux-x64.tar.gz': 'mock-linux-x64-archive-bytes',
    };
    let tamperLinuxX64 = false;
    let duplicateSumsEntry = false;
    let swapSha256Filename = false;

    const releaseServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        const pathname = new URL(req.url).pathname;
        const prefix = '/soyli-v0.36.0/';
        if (!pathname.startsWith(prefix)) return new Response('Not found', { status: 404 });
        const file = pathname.slice(prefix.length);
        if (file === 'SHA256SUMS') {
          const lines = Object.entries(assets).map(([name, body]) => `${sha256Hex(body)}  ${name}`);
          if (duplicateSumsEntry) {
            lines.push(`${sha256Hex(assets['soyli-linux-x64.tar.gz'])}  soyli-linux-x64.tar.gz`);
          }
          return new Response(`${lines.join('\n')}\n`);
        }
        if (file in assets) {
          const body =
            tamperLinuxX64 && file === 'soyli-linux-x64.tar.gz' ? 'CORRUPTED-BYTES' : assets[file];
          return new Response(body);
        }
        if (file.endsWith('.sha256')) {
          const base = file.slice(0, -'.sha256'.length);
          if (base in assets) {
            if (swapSha256Filename && base === 'soyli-linux-x64.tar.gz') {
              // Valid checksum line for a DIFFERENT tarball in staging -> must still be rejected!
              return new Response(
                `${sha256Hex(assets['soyli-darwin-arm64.tar.gz'])}  soyli-darwin-arm64.tar.gz\n`,
              );
            }
            return new Response(`${sha256Hex(assets[base])}  ${base}\n`);
          }
        }
        return new Response('Not found', { status: 404 });
      },
    });

    try {
      const cliDir = join(work, 'downloads/cli');
      const baseUrl = `http://127.0.0.1:${releaseServer.port}`;

      const okRes = await runCmd([
        'bash',
        'scripts/deploy-remote.sh',
        '--sync-cli-downloads',
        '0.36.0',
        '--cli-download-dir',
        cliDir,
        '--soyli-release-base-url',
        baseUrl,
      ]);
      expect(okRes.code, okRes.stderr).toBe(0);
      for (const name of Object.keys(assets)) {
        expect(readFileSync(join(cliDir, '0.36.0', name), 'utf8')).toBe(assets[name]);
        expect(existsSync(join(cliDir, '0.36.0', `${name}.sha256`))).toBe(true);
      }

      // Tampered tarball MUST fail verification and leave existing 0.36.0 untouched
      tamperLinuxX64 = true;
      const badRes = await runCmd([
        'bash',
        'scripts/deploy-remote.sh',
        '--sync-cli-downloads',
        '0.36.0',
        '--cli-download-dir',
        cliDir,
        '--soyli-release-base-url',
        baseUrl,
      ]);
      expect(badRes.code).not.toBe(0);
      expect(readFileSync(join(cliDir, '0.36.0/soyli-linux-x64.tar.gz'), 'utf8')).toBe(
        assets['soyli-linux-x64.tar.gz'],
      );
      tamperLinuxX64 = false;

      // Duplicate SHA256SUMS entry MUST be rejected
      duplicateSumsEntry = true;
      const dupRes = await runCmd([
        'bash',
        'scripts/deploy-remote.sh',
        '--sync-cli-downloads',
        '0.36.0',
        '--cli-download-dir',
        cliDir,
        '--soyli-release-base-url',
        baseUrl,
      ]);
      expect(dupRes.code).not.toBe(0);
      expect(dupRes.stderr).toContain('exactly one strict entry');
      duplicateSumsEntry = false;

      // Swapped .sha256 referencing another valid asset MUST be rejected
      swapSha256Filename = true;
      const swapRes = await runCmd([
        'bash',
        'scripts/deploy-remote.sh',
        '--sync-cli-downloads',
        '0.36.0',
        '--cli-download-dir',
        cliDir,
        '--soyli-release-base-url',
        baseUrl,
      ]);
      expect(swapRes.code).not.toBe(0);
      expect(swapRes.stderr).toContain('does not match SHA256SUMS');
      swapSha256Filename = false;
    } finally {
      releaseServer.stop(true);
      rmSync(work, { recursive: true, force: true });
    }
  });
});

describe('production cutover compatibility (Blockers #1–#6)', () => {
  test('Blocker #1: legacy-images.sh matches prebuilt prod libvips hash, pins node-gyp + node-addon-api, and is wired in deploy-remote.sh for legacy-x64', () => {
    const legacyScript = readFileSync(join(REPO_ROOT, 'scripts/legacy-images.sh'));
    expect(sha256Hex(legacyScript).slice(0, 12)).toBe('3351d8b9fdd3');

    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as {
      devDependencies: Record<string, string>;
    };
    expect(pkg.devDependencies['node-addon-api']).toBe('8.9.2');
    expect(pkg.devDependencies['node-gyp']).toBe('12.4.0');

    const deploySh = readFileSync(join(REPO_ROOT, 'scripts/deploy-remote.sh'), 'utf8');
    const legacyCallIdx = deploySh.indexOf('bash scripts/legacy-images.sh "$1" "$4"');
    const catalogTestIdx = deploySh.indexOf('"$2" run test:catalog');
    expect(legacyCallIdx).toBeGreaterThan(-1);
    expect(catalogTestIdx).toBeGreaterThan(legacyCallIdx);
    expect(deploySh).toContain('"$DEPLOY_ROOT/tools/legacy-images"');
    expect(deploySh).toContain('libglib2.0-dev');
  });

  test('Blocker #2: build-studio-soyli.ts produces readable Bun bundle (passes --version/new/check & reuses cleanly) and atomically updates/restores studio.json preserving perms and secrets', async () => {
    const work = mkdtempSync(join(tmpdir(), 'napplet-studio-soyli-test-'));
    try {
      // 1. Minimal realistic soyLI fixture exercising #src/* imports, .ts?raw plugin, preview/bundle.ts, and ws require(import.meta.url)
      const mockSoyliSrc = join(work, 'soyli-src');
      mkdirSync(join(mockSoyliSrc, 'src/preview'), { recursive: true });
      writeFileSync(
        join(mockSoyliSrc, 'package.json'),
        JSON.stringify({
          name: 'mock-soyli',
          type: 'module',
          imports: { '#src/*': './src/*' },
        }),
      );
      writeFileSync(join(mockSoyliSrc, 'src/helper.ts'), 'export const rawMarker = "CREATOR_RAW_OK";\n');
      writeFileSync(
        join(mockSoyliSrc, 'src/preview/bundle.ts'),
        'console.log(JSON.stringify({ client: "/*client*/", html: "<html></html>" }));\n',
      );
      writeFileSync(
        join(mockSoyliSrc, 'src/index.ts'),
        `
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import helperSource from '#src/helper.ts?raw';

declare const NAPPLET_CLI_VERSION: string;
declare const NAPPLET_PREVIEW_ASSETS: { client: string; html: string };

// Exercise the exact runtime ws lookup used by preview-relay.ts
const require = createRequire(import.meta.url);
const wsEntry = join(dirname(require.resolve('ws/package.json')), 'index.js');
const wsMod = require(wsEntry);
if (typeof wsMod.WebSocket !== 'function') throw new Error('ws WebSocket missing');
if (!helperSource.includes('CREATOR_RAW_OK')) throw new Error('raw creator source missing');
if (!NAPPLET_PREVIEW_ASSETS?.html?.includes('<html>')) throw new Error('preview assets missing');

const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('soyli ' + NAPPLET_CLI_VERSION);
} else if (args[0] === 'new') {
  const name = args[1] || 'workspace';
  mkdirSync(name, { recursive: true });
  writeFileSync(join(name, 'napplet.json'), JSON.stringify({ name, entry: 'dist/index.html' }));
  console.log('Created ' + name);
} else if (args[0] === 'check') {
  if (!existsSync('dist/index.html')) {
    console.log(JSON.stringify({ error: { code: 'ARTIFACT_MISSING', message: 'Build first.' } }));
    process.exit(1);
  }
  console.log(JSON.stringify({ status: 'checked' }));
} else {
  console.error('Unknown command: ' + args.join(' '));
  process.exit(2);
}
`,
      );
      // Pre-create empty node_modules so fixture reuses sourceDir read-only without network install
      mkdirSync(join(mockSoyliSrc, 'node_modules'), { recursive: true });

      const outDir = join(work, 'tools/soyli/0.36.0');
      const first = await buildStudioSoyliBundle({
        outDir,
        version: '0.36.0',
        sourceDir: mockSoyliSrc,
        smoke: true,
      });
      expect(first.skipped).toBe(false);
      expect(existsSync(join(outDir, 'soyli.js'))).toBe(true);
      expect(existsSync(join(outDir, 'node_modules/ws/index.js'))).toBe(true);
      expect(existsSync(join(outDir, '.ready'))).toBe(true);
      expect(lstatSync(outDir).mode & 0o777).toBe(0o755);
      expect(lstatSync(join(outDir, 'soyli.js')).mode & 0o777).toBe(0o644);

      // Idempotent second call must reuse existing verified bundle
      const second = await buildStudioSoyliBundle({
        outDir,
        version: '0.36.0',
        sourceDir: mockSoyliSrc,
        smoke: true,
      });
      expect(second.skipped).toBe(true);
      expect(second.manifest.sha256).toBe(first.manifest.sha256);

      // 2. Atomic studio.json update preserves permissions (0640) and every existing field/secret
      const studioConfigPath = join(work, 'studio.json');
      const studioBackupPath = join(work, 'shared/studio.json.previous');
      const originalConfig = {
        origin: 'https://napplet.soy',
        port: 19352,
        directory: '/var/lib/napplet-studio/data',
        libraryRoot: '/opt/napplet-space/library',
        soyli: [
          '/opt/napplet-space/current/bin/bun',
          '--no-env-file',
          '/opt/napplet-space/current/apps/cli/src/index.ts',
        ],
        image: 'sha256:' + 'e'.repeat(64),
        profile: 'legacy-x64',
        relays: ['wss://relay.napplet.soy'],
        controlRelay: 'ws://127.0.0.1:19351',
        admitted: ['*'],
        networkPolicy: 'public-https-only',
      };
      writeFileSync(studioConfigPath, JSON.stringify(originalConfig, null, 2) + '\n', { mode: 0o640 });
      chmodSync(studioConfigPath, 0o640);

      const nextSoyli = [
        '/opt/napplet-space/current/bin/bun',
        '--no-env-file',
        '/opt/napplet-space/tools/soyli/0.36.0/soyli.js',
      ];
      const upd = updateStudioConfigSoyli({
        configPath: studioConfigPath,
        soyliCommand: nextSoyli,
        backupPath: studioBackupPath,
      });
      expect(upd.changed).toBe(true);
      expect(lstatSync(studioConfigPath).mode & 0o777).toBe(0o640);
      expect(lstatSync(studioBackupPath).mode & 0o777).toBe(0o600);

      const updatedParsed = JSON.parse(readFileSync(studioConfigPath, 'utf8'));
      expect(updatedParsed.soyli).toEqual(nextSoyli);
      // Every non-soyli field must be 100% preserved
      const { soyli: _oldS, ...restOrig } = originalConfig;
      const { soyli: _newS, ...restUpd } = updatedParsed;
      expect(restUpd).toEqual(restOrig);

      // Symlinked studio.json MUST be refused
      const linkPath = join(work, 'studio-link.json');
      symlinkSync(studioConfigPath, linkPath);
      expect(() =>
        updateStudioConfigSoyli({ configPath: linkPath, soyliCommand: nextSoyli }),
      ).toThrow(/symlink/i);

      // Direct restoreStudioConfig restores original command & preserves 0640 mode
      restoreStudioConfig({ configPath: studioConfigPath, backupPath: studioBackupPath });
      expect(JSON.parse(readFileSync(studioConfigPath, 'utf8'))).toEqual(originalConfig);
      expect(lstatSync(studioConfigPath).mode & 0o777).toBe(0o640);

      // 3. Shim prelude validation accepts the real @soytec/runtime@0.38.0 (@napplet/shim@0.43.1)
      //    patched prelude and rejects unpatched, undeleted-global, or FIPS/soyMouse preludes.
      expect(() => assertValidShimPrelude(NAPPLET_SHIM_PRELUDE)).not.toThrow();
      expect(() =>
        assertValidShimPrelude(NAPPLET_SHIM_PRELUDE.replaceAll('postPortMessage', 'send')),
      ).toThrow(/patch invariants are missing/i);
      expect(() =>
        assertValidShimPrelude(
          NAPPLET_SHIM_PRELUDE.replaceAll('Reflect.deleteProperty(globalThis, GLOBAL_NAME)', ''),
        ),
      ).toThrow(/patch invariants are missing/i);
      expect(() => assertValidShimPrelude(`${NAPPLET_SHIM_PRELUDE}\nvar soyFips = 1;`)).toThrow(
        /FIPS\/soyMouse/i,
      );
      expect(() => assertValidShimPrelude(`${NAPPLET_SHIM_PRELUDE}\nvar soyMouse = 1;`)).toThrow(
        /FIPS\/soyMouse/i,
      );

      // findDeclaredShimPatch discovers @napplet/shim@0.43.1 patch via package.json and patches/ fallback
      const patchProbe = join(work, 'patch-probe');
      mkdirSync(join(patchProbe, 'patches'), { recursive: true });
      writeFileSync(
        join(patchProbe, 'package.json'),
        JSON.stringify({
          patchedDependencies: {
            '@napplet/shim@0.43.1': 'patches/@napplet%2Fshim@0.43.1.patch',
          },
        }),
      );
      expect(findDeclaredShimPatch(patchProbe)).toBe(
        join(patchProbe, 'patches/@napplet%2Fshim@0.43.1.patch'),
      );
      rmSync(join(patchProbe, 'package.json'));
      writeFileSync(join(patchProbe, 'patches/@napplet%2Fshim@0.43.1.patch'), '');
      expect(findDeclaredShimPatch(patchProbe)).toBe(
        join(patchProbe, 'patches/@napplet%2Fshim@0.43.1.patch'),
      );

      // 3. rollback.sh --studio-config restores studio.json from shared/studio.json.previous
      updateStudioConfigSoyli({
        configPath: studioConfigPath,
        soyliCommand: nextSoyli,
        backupPath: studioBackupPath,
      });
      const root = join(work, 'deploy-root');
      const svcR1 = join(root, 'releases/services/rel-1');
      const svcR2 = join(root, 'releases/services/rel-2');
      mkdirSync(svcR1, { recursive: true });
      mkdirSync(svcR2, { recursive: true });
      mkdirSync(join(root, 'shared'), { recursive: true });
      symlinkSync(svcR2, join(root, 'releases/services/current'));
      symlinkSync(svcR1, join(root, 'releases/services/previous'));
      symlinkSync(join(root, 'releases/services/current'), join(root, 'current'));
      writeFileSync(
        join(root, 'shared/studio.json.previous'),
        readFileSync(studioBackupPath, 'utf8'),
        { mode: 0o600 },
      );

      const rbRes = await runCmd([
        'bash',
        'scripts/rollback.sh',
        '--root',
        root,
        '--component',
        'services',
        '--studio-config',
        studioConfigPath,
        '--skip-service-reload',
      ]);
      expect(rbRes.code, rbRes.stderr).toBe(0);
      expect(JSON.parse(readFileSync(studioConfigPath, 'utf8')).soyli).toEqual(
        originalConfig.soyli,
      );
      expect(lstatSync(studioConfigPath).mode & 0o777).toBe(0o640);

      // 4. Verify initial-cutover error handler restores prior legacy $DEPLOY_ROOT/current BEFORE restoring studio.json
      const deploySh = readFileSync(join(REPO_ROOT, 'scripts/deploy-remote.sh'), 'utf8');
      expect(deploySh).toContain('PREVIOUS_LEGACY_CURRENT=');
      const restoreLegacyIdx = deploySh.indexOf(
        'atomic_symlink "$PREVIOUS_LEGACY_CURRENT" "$DEPLOY_ROOT/current"',
      );
      const restoreStudioIdx = deploySh.indexOf('--restore-studio-config "$STUDIO_CONFIG"');
      expect(restoreLegacyIdx).toBeGreaterThan(-1);
      expect(restoreStudioIdx).toBeGreaterThan(restoreLegacyIdx);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  test('Blocker #3: backend-workers.ts builds all 4 workers, backend-service.sh preserves shared/cvm.env, and rollback.sh enforces strict systemd vs PM2 CVM exclusivity', async () => {
    const work = mkdtempSync(join(tmpdir(), 'napplet-cvm-compat-test-'));
    try {
      // 1. Build dynamic backend workers via real CLI entrypoint (as deploy-remote.sh invokes it)
      const workersDir = join(work, 'workers');
      const bwRes = await runCmd(['bun', 'scripts/backend-workers.ts', workersDir]);
      expect(bwRes.code, bwRes.stderr).toBe(0);
      for (const name of ['worker.js', 'source-worker.js', 'sandbox-probe.js', 'source-http.js']) {
        expect(existsSync(join(workersDir, name)), `missing built worker ${name}`).toBe(true);
      }

      // 2. Test backend-service.sh preserves existing shared/cvm.env (SPACE_TURN_*, SPACE_MODERATION_FILE, SPACE_DYNAMIC_*, SPACE_CVM_*)
      const deployRoot = join(work, 'deploy');
      const stateDir = join(work, 'state');
      const rel1 = join(deployRoot, 'releases/services/rel-1');
      const rel2 = join(deployRoot, 'releases/services/rel-2');
      mkdirSync(join(rel1, 'bin'), { recursive: true });
      mkdirSync(join(rel2, 'bin'), { recursive: true });
      mkdirSync(join(deployRoot, 'shared'), { recursive: true });
      mkdirSync(join(stateDir, 'cvm'), { recursive: true });

      const fakeBun = join(rel2, 'bin/bun');
      writeFileSync(fakeBun, '#!/usr/bin/env bash\nexit 0\n');
      chmodSync(fakeBun, 0o755);

      const cvmEnvPath = join(deployRoot, 'shared/cvm.env');
      writeFileSync(
        cvmEnvPath,
        [
          'SPACE_CVM_KEY_PATH="/var/lib/napplet-space/cvm/identity"',
          'SPACE_CVM_DATA_PATH="/var/lib/napplet-space/cvm/boards.sqlite"',
          'SPACE_CVM_RELAYS="ws://127.0.0.1:19351"',
          'SPACE_CVM_PUBLIC_RELAYS="wss://relay.napplet.soy"',
          'SPACE_CVM_ANNOUNCE="1"',
          'SPACE_CVM_MAX_PEERS="12"',
          'SPACE_TURN_URLS="turn:napplet.soy:3478?transport=udp,turn:napplet.soy:3478?transport=tcp"',
          'SPACE_TURN_SECRET_PATH="/var/lib/napplet-space/cvm/turn-secret"',
          'SPACE_TURN_RELAY_ONLY="1"',
          'SPACE_DYNAMIC_ENABLED="1"',
          `SPACE_DYNAMIC_CREATORS="${'a'.repeat(64)}"`,
          'SPACE_DYNAMIC_SOURCE_ORIGINS="https://git.napplet.soy"',
          'SPACE_DYNAMIC_BUNDLE_DIR="/opt/napplet-space/releases/old/bin/backend-workers"',
          'SPACE_MODERATION_FILE="/var/lib/napplet-space/moderation/policy.json"',
        ].join('\n') + '\n',
        { mode: 0o600 },
      );

      const unitFile = join(work, 'napplet-cvm.service');
      const svcRes = await runCmd(
        ['bash', 'scripts/backend-service.sh', rel2, fakeBun, deployRoot, stateDir, 'napplet'],
        {
          env: {
            NAPPLET_SKIP_SYSTEMCTL: '1',
            NAPPLET_CVM_SERVICE_FILE: unitFile,
            // Intentionally leave SPACE_TURN_* unset in process env to prove existing cvm.env is preserved!
            SPACE_TURN_URLS: '',
            SPACE_TURN_SECRET_PATH: '',
            SPACE_TURN_RELAY_ONLY: '',
            SPACE_MODERATION_FILE: '',
            SPACE_DYNAMIC_CREATORS: '',
            SPACE_DYNAMIC_SOURCE_ORIGINS: '',
          },
        },
      );
      expect(svcRes.code, svcRes.stderr).toBe(0);
      expect(existsSync(join(deployRoot, 'shared/cvm.env.previous'))).toBe(true);
      const updatedCvmEnv = readFileSync(cvmEnvPath, 'utf8');
      expect(updatedCvmEnv).toContain(
        'SPACE_TURN_URLS="turn:napplet.soy:3478?transport=udp,turn:napplet.soy:3478?transport=tcp"',
      );
      expect(updatedCvmEnv).toContain('SPACE_TURN_SECRET_PATH="/var/lib/napplet-space/cvm/turn-secret"');
      expect(updatedCvmEnv).toContain('SPACE_TURN_RELAY_ONLY="1"');
      expect(updatedCvmEnv).toContain('SPACE_MODERATION_FILE="/var/lib/napplet-space/moderation/policy.json"');
      expect(updatedCvmEnv).toContain(`SPACE_DYNAMIC_CREATORS="${'a'.repeat(64)}"`);
      expect(updatedCvmEnv).toContain('SPACE_DYNAMIC_SOURCE_ORIGINS="https://git.napplet.soy"');
      expect(updatedCvmEnv).toContain(`SPACE_DYNAMIC_BUNDLE_DIR="${rel2}/bin/backend-workers"`);
      expect(lstatSync(cvmEnvPath).mode & 0o777).toBe(0o600);

      const unitText = readFileSync(unitFile, 'utf8');
      expect(unitText).toContain(`WorkingDirectory=${rel2}`);
      expect(unitText).toContain(`EnvironmentFile=${cvmEnvPath}`);
      expect(unitText).toContain(`ExecStart=${fakeBun} --no-env-file ${rel2}/apps/cvm/src/index.ts`);
      expect(unitText).toContain('Delegate=cpu memory pids');

      // 3. Test rollback.sh Phase 5 strict exclusivity between systemd napplet-cvm.service and PM2 napplet-cvm
      //    PLUS verify Blocker #4 env passthrough to napplet-catalog & napplet-indexer on rollback!
      const fakeBin = join(work, 'fake-bin');
      mkdirSync(fakeBin, { recursive: true });
      const pm2Log = join(work, 'pm2.log');
      const systemctlLog = join(work, 'systemctl.log');

      // Fake PM2 entrypoint + fake node wrapper in $DEPLOY_ROOT/bin/node recording argv & key env vars
      mkdirSync(join(deployRoot, 'bin'), { recursive: true });
      mkdirSync(join(deployRoot, 'tools/node_modules/pm2/bin'), { recursive: true });
      writeFileSync(join(deployRoot, 'tools/node_modules/pm2/bin/pm2'), '# fake pm2\n');
      writeFileSync(
        join(deployRoot, 'bin/node'),
        `#!/usr/bin/env bash
printf 'ARGS=%s | CAT_DYN=%s | CAT_CREATORS=%s | CAT_ORIGINS=%s | CAT_BLOSSOM=%s | CAT_ART=%s | IDX_BLOSSOM=%s | CVM_TURN=%s | CVM_MOD=%s\\n' \\
  "$*" "\${SPACE_DYNAMIC_ENABLED:-}" "\${SPACE_DYNAMIC_CREATORS:-}" "\${SPACE_DYNAMIC_SOURCE_ORIGINS:-}" \\
  "\${SPACE_INDEX_LOCAL_BLOSSOM:-}" "\${SPACE_ARTIFACT_DIR:-}" "\${SPACE_INDEX_LOCAL_BLOSSOM:-}" \\
  "\${SPACE_TURN_URLS:-}" "\${SPACE_MODERATION_FILE:-}" >> "${pm2Log}"
exit 0
`,
      );
      chmodSync(join(deployRoot, 'bin/node'), 0o755);
      writeFileSync(
        join(fakeBin, 'systemctl'),
        `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${systemctlLog}"
exit 0
`,
      );
      chmodSync(join(fakeBin, 'systemctl'), 0o755);

      // Set up release fixtures with infra files + scripts/backend-service.sh
      for (const rel of [rel1, rel2]) {
        mkdirSync(join(rel, 'infra'), { recursive: true });
        mkdirSync(join(rel, 'scripts'), { recursive: true });
        writeFileSync(join(rel, 'bin/bun'), '#!/usr/bin/env bash\nexit 0\n');
        chmodSync(join(rel, 'bin/bun'), 0o755);
        writeFileSync(join(rel, 'infra/catalog.ecosystem.config.cjs'), 'module.exports={apps:[]};\n');
        writeFileSync(join(rel, 'infra/indexer.ecosystem.config.cjs'), 'module.exports={apps:[]};\n');
        writeFileSync(join(rel, 'infra/cvm.ecosystem.config.cjs'), 'module.exports={apps:[]};\n');
        writeFileSync(
          join(rel, 'scripts/backend-service.sh'),
          readFileSync(join(REPO_ROOT, 'scripts/backend-service.sh'), 'utf8'),
        );
        chmodSync(join(rel, 'scripts/backend-service.sh'), 0o755);
      }
      writeFileSync(join(rel1, 'dynamic-backends-enabled'), '');
      symlinkSync(rel2, join(deployRoot, 'releases/services/current'));
      symlinkSync(rel1, join(deployRoot, 'releases/services/previous'));
      symlinkSync(join(deployRoot, 'releases/services/current'), join(deployRoot, 'current'));

      writeFileSync(
        join(deployRoot, 'shared/runtime.env'),
        [
          'SPACE_DOMAIN=napplet.soy',
          'SPACE_RELAY_DOMAIN=relay.napplet.soy',
          'SPACE_INDEX_LOCAL_BLOSSOM=http://127.0.0.1:19348',
          'SPACE_ARTIFACT_DIR=/opt/custom/artifacts',
          'SPACE_CVM_RELAYS=ws://127.0.0.1:19351',
          'SPACE_DYNAMIC_ENABLED=1',
          `SPACE_DYNAMIC_CREATORS=${'a'.repeat(64)}`,
          'SPACE_DYNAMIC_SOURCE_ORIGINS=https://git.napplet.soy',
        ].join('\n') + '\n',
      );

      // Case A: Systemd CVM active -> MUST delete PM2 napplet-cvm, NEVER start PM2 napplet-cvm, AND update systemd unit
      const rbSystemd = await runCmd(
        [
          'bash',
          'scripts/rollback.sh',
          '--root',
          deployRoot,
          '--state-dir',
          stateDir,
          '--component',
          'services',
          '--cvm-service-file',
          unitFile,
          '--skip-smoke',
        ],
        {
          env: {
            PATH: `${fakeBin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
            NAPPLET_SKIP_SYSTEMCTL: '1',
          },
        },
      );
      expect(rbSystemd.code, rbSystemd.stderr).toBe(0);
      const pm2CallsA = readFileSync(pm2Log, 'utf8');
      expect(pm2CallsA).toContain('delete napplet-cvm');
      expect(pm2CallsA).not.toContain('cvm.ecosystem.config.cjs');
      expect(pm2CallsA).toContain('catalog.ecosystem.config.cjs');
      expect(pm2CallsA).toContain('CAT_DYN=1');
      expect(pm2CallsA).toContain(`CAT_CREATORS=${'a'.repeat(64)}`);
      expect(pm2CallsA).toContain('CAT_ORIGINS=https://git.napplet.soy');
      expect(pm2CallsA).toContain('CAT_BLOSSOM=http://127.0.0.1:19348');
      expect(pm2CallsA).toContain('CAT_ART=/opt/custom/artifacts');
      expect(pm2CallsA).toContain('IDX_BLOSSOM=http://127.0.0.1:19348');
      expect(readFileSync(unitFile, 'utf8')).toContain(`WorkingDirectory=${realpathSync(rel1)}`);

      // Case A2: Rolling back to a dynamic-backends-enabled target when shared/runtime.env has
      // SPACE_DYNAMIC_ENABLED=0 (from a failed non-dynamic deploy) MUST keep dynamic backends enabled in shared/cvm.env!
      writeFileSync(
        join(deployRoot, 'shared/runtime.env'),
        [
          'SPACE_DOMAIN=napplet.soy',
          'SPACE_CVM_RELAYS=ws://127.0.0.1:19351',
          'SPACE_DYNAMIC_ENABLED=0',
        ].join('\n') + '\n',
      );
      const rbDynOverride = await runCmd(
        [
          'bash',
          'scripts/rollback.sh',
          '--root',
          deployRoot,
          '--state-dir',
          stateDir,
          '--component',
          'services',
          '--to',
          'rel-1',
          '--cvm-service-file',
          unitFile,
          '--skip-smoke',
        ],
        {
          env: {
            PATH: `${fakeBin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
            NAPPLET_SKIP_SYSTEMCTL: '1',
          },
        },
      );
      expect(rbDynOverride.code, rbDynOverride.stderr).toBe(0);
      const restoredCvmEnv = readFileSync(cvmEnvPath, 'utf8');
      expect(restoredCvmEnv).toContain('SPACE_DYNAMIC_ENABLED="1"');
      expect(restoredCvmEnv).toContain(
        `SPACE_DYNAMIC_BUNDLE_DIR="${realpathSync(rel1)}/bin/backend-workers"`,
      );

      // Case B: PM2-only CVM (no dynamic-backends-enabled, no systemd unit, SPACE_DYNAMIC_ENABLED=0) -> MUST start PM2 napplet-cvm with TURN & moderation env
      writeFileSync(pm2Log, '');
      rmSync(unitFile, { force: true });
      rmSync(cvmEnvPath, { force: true });
      rmSync(join(rel1, 'dynamic-backends-enabled'), { force: true });
      writeFileSync(
        join(deployRoot, 'shared/runtime.env'),
        [
          'SPACE_DOMAIN=napplet.soy',
          'SPACE_CVM_RELAYS=ws://127.0.0.1:19351',
          'SPACE_DYNAMIC_ENABLED=0',
          'SPACE_TURN_URLS=turn:napplet.soy:3478?transport=udp',
          'SPACE_MODERATION_FILE=/var/lib/napplet-space/moderation/policy.json',
        ].join('\n') + '\n',
      );
      const rbPm2 = await runCmd(
        [
          'bash',
          'scripts/rollback.sh',
          '--root',
          deployRoot,
          '--state-dir',
          stateDir,
          '--component',
          'services',
          '--to',
          'rel-2',
          '--cvm-service-file',
          unitFile,
          '--skip-smoke',
        ],
        {
          env: {
            PATH: `${fakeBin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
            NAPPLET_SKIP_SYSTEMCTL: '1',
          },
        },
      );
      expect(rbPm2.code, rbPm2.stderr).toBe(0);
      const pm2CallsB = readFileSync(pm2Log, 'utf8');
      expect(pm2CallsB).toContain('cvm.ecosystem.config.cjs');
      expect(pm2CallsB).toContain('CVM_TURN=turn:napplet.soy:3478?transport=udp');
      expect(pm2CallsB).toContain('CVM_MOD=/var/lib/napplet-space/moderation/policy.json');
      expect(existsSync(unitFile)).toBe(false);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  test('Blockers #4 & #5: deploy-remote.sh loads shared/admin-pubkeys fallback, passes dynamic/blossom/artifact/TURN env, and guards relay.<domain> against silent drop', async () => {
    const work = mkdtempSync(join(tmpdir(), 'napplet-config-guards-test-'));
    try {
      // 1. Unit tests for scripts/deploy-caddy.ts detectExistingRelayDomain
      const prodLikeCaddy = renderCaddyfile({
        mode: 'shared',
        site: 'napplet.soy',
        blossom: 'blossom.napplet.soy',
        grasp: 'git.napplet.soy',
        relay: 'relay.napplet.soy',
      });
      expect(
        detectExistingRelayDomain(prodLikeCaddy, {
          site: 'napplet.soy',
          blossom: 'blossom.napplet.soy',
          grasp: 'git.napplet.soy',
        }),
      ).toBe('relay.napplet.soy');

      const noRelayCaddy = renderCaddyfile({
        mode: 'shared',
        site: 'napplet.soy',
        blossom: 'blossom.napplet.soy',
        grasp: 'git.napplet.soy',
      });
      expect(
        detectExistingRelayDomain(noRelayCaddy, {
          site: 'napplet.soy',
          blossom: 'blossom.napplet.soy',
          grasp: 'git.napplet.soy',
        }),
      ).toBeNull();

      const ambiguousCaddy = `${prodLikeCaddy}\nrelay2.napplet.soy {\n\treverse_proxy 127.0.0.1:19347\n}\n`;
      expect(() =>
        detectExistingRelayDomain(ambiguousCaddy, {
          site: 'napplet.soy',
          blossom: 'blossom.napplet.soy',
          grasp: 'git.napplet.soy',
        }),
      ).toThrow(/Multiple dedicated relay domains/);

      // 2. End-to-end deploy-remote.sh --print-resolved-config tests (no root required)
      const deployRoot = join(work, 'deploy');
      const stateDir = join(work, 'state');
      const caddyFrag = join(work, 'Caddyfile');
      const cvmUnit = join(work, 'napplet-cvm.service');
      mkdirSync(join(deployRoot, 'shared'), { recursive: true });

      const adminHex = 'd'.repeat(64);
      const creatorHex = 'e'.repeat(64);
      writeFileSync(join(deployRoot, 'shared/admin-pubkeys'), `${adminHex}\n`, { mode: 0o600 });
      writeFileSync(
        join(deployRoot, 'shared/server.env'),
        [
          'SPACE_DYNAMIC_ENABLED=1',
          `SPACE_DYNAMIC_CREATORS=${creatorHex}`,
          'SPACE_DYNAMIC_SOURCE_ORIGINS=https://git.napplet.soy',
          'SPACE_INDEX_LOCAL_BLOSSOM=http://127.0.0.1:19348',
          'SPACE_ARTIFACT_DIR=/var/lib/napplet-space/index/artifacts',
        ].join('\n') + '\n',
        { mode: 0o600 },
      );
      writeFileSync(
        join(deployRoot, 'shared/cvm.env'),
        [
          'SPACE_TURN_URLS="turn:napplet.soy:3478?transport=udp,turn:napplet.soy:3478?transport=tcp"',
          'SPACE_TURN_SECRET_PATH="/var/lib/napplet-space/cvm/turn-secret"',
          'SPACE_TURN_RELAY_ONLY="1"',
          'SPACE_MODERATION_FILE="/var/lib/napplet-space/moderation/policy.json"',
        ].join('\n') + '\n',
        { mode: 0o600 },
      );
      writeFileSync(caddyFrag, prodLikeCaddy);
      writeFileSync(cvmUnit, '[Unit]\nDescription=Napplet CVM\n');

      // Case 1: --relay-domain omitted & --admin-pubkey omitted -> MUST auto-inherit relay.napplet.soy from Caddyfile AND load shared/admin-pubkeys!
      const resCaddyInherit = await runCmd(
        [
          'bash',
          'scripts/deploy-remote.sh',
          '--root',
          deployRoot,
          '--state-dir',
          stateDir,
          '--domain',
          'napplet.soy',
          '--runtime-profile',
          'legacy-x64',
          '--print-resolved-config',
        ],
        {
          env: {
            NAPPLET_CADDY_FRAGMENT: caddyFrag,
            NAPPLET_CVM_SERVICE_FILE: cvmUnit,
          },
        },
      );
      expect(resCaddyInherit.code, resCaddyInherit.stderr).toBe(0);
      const cfg1 = JSON.parse(resCaddyInherit.stdout);
      expect(cfg1.relayDomain).toBe('relay.napplet.soy');
      expect(cfg1.relayDomainSource).toBe('caddyfile');
      expect(cfg1.adminPubkeys).toBe(adminHex);
      expect(cfg1.cvmUseSystemd).toBe(true);
      expect(cfg1.dynamicEnabled).toBe('1');
      expect(cfg1.dynamicCreators).toBe(creatorHex);
      expect(cfg1.dynamicSourceOrigins).toBe('https://git.napplet.soy');
      expect(cfg1.indexLocalBlossom).toBe('http://127.0.0.1:19348');
      expect(cfg1.artifactDir).toBe('/var/lib/napplet-space/index/artifacts');
      expect(cfg1.turnUrls).toContain('turn:napplet.soy:3478');
      expect(cfg1.turnSecretPath).toBe('/var/lib/napplet-space/cvm/turn-secret');
      expect(cfg1.turnRelayOnly).toBe('1');

      // Case 2: Persisted SPACE_RELAY_DOMAIN in shared/runtime.env takes priority when --relay-domain is omitted
      writeFileSync(
        join(deployRoot, 'shared/runtime.env'),
        'SPACE_RELAY_DOMAIN=nostr-relay.napplet.soy\n',
      );
      const resRuntimeInherit = await runCmd(
        [
          'bash',
          'scripts/deploy-remote.sh',
          '--root',
          deployRoot,
          '--state-dir',
          stateDir,
          '--domain',
          'napplet.soy',
          '--print-resolved-config',
        ],
        {
          env: {
            NAPPLET_CADDY_FRAGMENT: caddyFrag,
            NAPPLET_CVM_SERVICE_FILE: cvmUnit,
          },
        },
      );
      expect(resRuntimeInherit.code, resRuntimeInherit.stderr).toBe(0);
      const cfg2 = JSON.parse(resRuntimeInherit.stdout);
      expect(cfg2.relayDomain).toBe('nostr-relay.napplet.soy');
      expect(cfg2.relayDomainSource).toBe('runtime.env');

      // Case 3: Ambiguous existing Caddyfile without runtime.env or --relay-domain MUST fail fast
      rmSync(join(deployRoot, 'shared/runtime.env'), { force: true });
      writeFileSync(caddyFrag, ambiguousCaddy);
      const resAmbiguous = await runCmd(
        [
          'bash',
          'scripts/deploy-remote.sh',
          '--root',
          deployRoot,
          '--state-dir',
          stateDir,
          '--domain',
          'napplet.soy',
          '--print-resolved-config',
        ],
        {
          env: {
            NAPPLET_CADDY_FRAGMENT: caddyFrag,
            NAPPLET_CVM_SERVICE_FILE: cvmUnit,
          },
        },
      );
      expect(resAmbiguous.code).not.toBe(0);
      expect(resAmbiguous.stderr).toContain('Multiple dedicated relay domains');

      // Case 4: Host without systemd CVM/dynamic backends resolves cvmUseSystemd=false
      const cleanRoot = join(work, 'clean-deploy');
      mkdirSync(join(cleanRoot, 'shared'), { recursive: true });
      const resPm2 = await runCmd(
        [
          'bash',
          'scripts/deploy-remote.sh',
          '--root',
          cleanRoot,
          '--state-dir',
          stateDir,
          '--domain',
          'napplet.soy',
          '--relay-domain',
          'relay.napplet.soy',
          '--print-resolved-config',
        ],
        {
          env: {
            NAPPLET_CADDY_FRAGMENT: join(work, 'nonexistent-caddyfile'),
            NAPPLET_CVM_SERVICE_FILE: join(work, 'nonexistent-cvm.service'),
          },
        },
      );
      expect(resPm2.code, resPm2.stderr).toBe(0);
      const cfg4 = JSON.parse(resPm2.stdout);
      expect(cfg4.cvmUseSystemd).toBe(false);
      expect(cfg4.relayDomain).toBe('relay.napplet.soy');
      expect(cfg4.relayDomainSource).toBe('cli');
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  test('HIGH #6: backup.sh --full-archive packs Relay/GRASP/Blossom/previews/boards.sqlite.dynamic.sqlite/Studio DBs (excluding vault.key), verifies, restores, and prunes to 14 daily archives', async () => {
    const work = mkdtempSync(join(tmpdir(), 'napplet-full-archive-test-'));
    const liveDbs: Database[] = [];
    try {
      const stateDir = join(work, 'state');
      const studioDir = join(work, 'studio-data');
      const deployRoot = join(work, 'deploy');
      const backupRoot = join(work, 'backups');
      const ownerHex = 'b'.repeat(64);

      const createWalDb = (dbPath: string, table: string, label: string) => {
        mkdirSync(resolve(dbPath, '..'), { recursive: true });
        const db = new Database(dbPath, { create: true });
        db.exec(`PRAGMA journal_mode=WAL; CREATE TABLE ${table} (id INTEGER PRIMARY KEY, label TEXT NOT NULL);`);
        db.prepare(`INSERT INTO ${table} (id, label) VALUES (1, ?)`).run(label);
        liveDbs.push(db);
      };

      // Full-state fixture mirroring live prod layout
      mkdirSync(join(stateDir, 'relay/events'), { recursive: true });
      writeFileSync(join(stateDir, 'relay/events/data.mdb'), 'lmdb-relay-bytes');
      mkdirSync(join(stateDir, 'grasp/git/demo.git'), { recursive: true });
      writeFileSync(join(stateDir, 'grasp/git/demo.git/HEAD'), 'ref: refs/heads/main\n');
      mkdirSync(join(stateDir, 'blossom/blobs'), { recursive: true });
      writeFileSync(join(stateDir, 'blossom/blobs/deadbeef'), 'blob-payload');
      createWalDb(join(stateDir, 'blossom/index.sqlite'), 'blobs', 'deadbeef');
      createWalDb(join(stateDir, 'index/catalog.sqlite'), 'manifests', 'catalog-row');
      createWalDb(join(stateDir, 'index/discovery.sqlite'), 'queue', 'discovery-row');
      mkdirSync(join(stateDir, 'index/previews'), { recursive: true });
      writeFileSync(join(stateDir, 'index/previews/cover.png'), 'png-bytes');
      mkdirSync(join(stateDir, 'moderation'), { recursive: true });
      writeFileSync(join(stateDir, 'moderation/policy.json'), JSON.stringify({ version: 1 }));
      createWalDb(join(stateDir, 'community/community.sqlite'), 'aliases', 'alice/app');
      createWalDb(join(stateDir, 'cvm/boards.sqlite'), 'boards', 'board-1');
      createWalDb(join(stateDir, 'cvm/boards.sqlite.dynamic.sqlite'), 'dyn', 'dynamic-handler-1');
      writeFileSync(join(stateDir, 'cvm/identity'), 'cvm-identity-key-fixture');
      writeFileSync(join(stateDir, 'cvm/turn-secret'), 'f'.repeat(64));

      // Hold active BEGIN EXCLUSIVE write locks on ephemeral process-ownership lockfiles
      // (mirroring live index-worker.ts and blossom/store.ts) to prove backup.sh never deadlocks!
      for (const lockRel of ['index/writer.sqlite', 'blossom/process.sqlite']) {
        const lockPath = join(stateDir, lockRel);
        mkdirSync(resolve(lockPath, '..'), { recursive: true });
        const lockDb = new Database(lockPath, { create: true });
        lockDb.exec('PRAGMA journal_mode=WAL; CREATE TABLE lock_state (id INTEGER PRIMARY KEY);');
        lockDb.exec('BEGIN EXCLUSIVE;');
        liveDbs.push(lockDb);
      }

      // Studio DBs + vault.key secret (vault.key MUST NOT be copied into archive!)
      createWalDb(join(studioDir, 'requests.sqlite'), 'requests', 'req-1');
      createWalDb(join(studioDir, `owners/${ownerHex}/studio.sqlite`), 'projects', 'draft-1');
      writeFileSync(join(studioDir, 'vault.key'), 'TOP_SECRET_VAULT_KEY_BYTES', { mode: 0o600 });

      mkdirSync(join(deployRoot, 'shared'), { recursive: true });
      mkdirSync(join(deployRoot, 'releases/services/rel-daily-1'), { recursive: true });
      symlinkSync(
        join(deployRoot, 'releases/services/rel-daily-1'),
        join(deployRoot, 'current'),
      );
      writeFileSync(join(deployRoot, 'shared/deploy-profile'), 'shared:3040:19350\n');
      writeFileSync(join(deployRoot, 'shared/runtime.env'), 'SPACE_RELAY_DOMAIN=relay.napplet.soy\n');
      writeFileSync(join(deployRoot, 'shared/cvm.env'), 'SPACE_DYNAMIC_ENABLED="1"\n');

      // Seed 15 older daily archives (+ .sha256) and an incomplete staging dir to verify 14-day retention pruning
      mkdirSync(backupRoot, { recursive: true });
      for (let day = 1; day <= 15; day += 1) {
        const dd = String(day).padStart(2, '0');
        const fname = `napplet-202001${dd}T031500Z.tar.gz`;
        writeFileSync(join(backupRoot, fname), `old-archive-${dd}`);
        writeFileSync(join(backupRoot, `${fname}.sha256`), `${'0'.repeat(64)}  ${fname}\n`);
      }
      mkdirSync(join(backupRoot, '.snapshot-incomplete'), { recursive: true });

      const fullRes = await runCmd([
        'bash',
        'scripts/backup.sh',
        '--full-archive',
        '--no-quiesce',
        '--state-dir',
        stateDir,
        '--studio-dir',
        studioDir,
        '--deploy-root',
        deployRoot,
        '--backup-root',
        backupRoot,
        '--retain',
        '14',
      ]);
      expect(fullRes.code, fullRes.stderr).toBe(0);
      expect(fullRes.stdout).toContain('Verified backup:');

      while (liveDbs.length) liveDbs.pop()?.close();

      // Verify exact 14-archive retention (15 old + 1 new = 16 -> oldest 2 pruned, 14 remain!)
      const remainingTarballs = readdirSync(backupRoot)
        .filter((f) => /^napplet-\d{8}T\d{6}Z\.tar\.gz$/.test(f))
        .sort();
      expect(remainingTarballs.length).toBe(14);
      expect(existsSync(join(backupRoot, 'napplet-20200101T031500Z.tar.gz'))).toBe(false);
      expect(existsSync(join(backupRoot, 'napplet-20200101T031500Z.tar.gz.sha256'))).toBe(false);
      expect(existsSync(join(backupRoot, 'napplet-20200102T031500Z.tar.gz'))).toBe(false);
      expect(existsSync(join(backupRoot, 'napplet-20200103T031500Z.tar.gz'))).toBe(true);
      expect(existsSync(join(backupRoot, '.snapshot-incomplete'))).toBe(true);

      const newestArchive = join(backupRoot, remainingTarballs[remainingTarballs.length - 1]);
      expect(lstatSync(newestArchive).mode & 0o777).toBe(0o600);
      expect(lstatSync(`${newestArchive}.sha256`).mode & 0o777).toBe(0o600);

      // Verify archive via scripts/backup.sh --verify <archive.tar.gz>
      const verifyArch = await runCmd(['bash', 'scripts/backup.sh', '--verify', newestArchive]);
      expect(verifyArch.code, verifyArch.stderr).toBe(0);
      expect(verifyArch.stdout).toContain('Archive backup verified OK');

      // Restore archive via scripts/backup.sh --restore <archive.tar.gz> --target <new-dir>
      const restoredDir = join(work, 'restored-full');
      const restoreArch = await runCmd([
        'bash',
        'scripts/backup.sh',
        '--restore',
        newestArchive,
        '--target',
        restoredDir,
      ]);
      expect(restoreArch.code, restoreArch.stderr).toBe(0);

      // Confirm full state is restored intact (Relay LMDB, GRASP Git, Blossom blobs, previews, dynamic CVM DB, Studio DBs, shared configs)
      expect(readFileSync(join(restoredDir, 'state/relay/events/data.mdb'), 'utf8')).toBe(
        'lmdb-relay-bytes',
      );
      expect(readFileSync(join(restoredDir, 'state/grasp/git/demo.git/HEAD'), 'utf8')).toBe(
        'ref: refs/heads/main\n',
      );
      expect(readFileSync(join(restoredDir, 'state/blossom/blobs/deadbeef'), 'utf8')).toBe(
        'blob-payload',
      );
      expect(readFileSync(join(restoredDir, 'state/index/previews/cover.png'), 'utf8')).toBe(
        'png-bytes',
      );
      expect(readFileSync(join(restoredDir, 'shared/runtime.env'), 'utf8')).toContain(
        'SPACE_RELAY_DOMAIN=relay.napplet.soy',
      );
      expect(readFileSync(join(restoredDir, 'shared/cvm.env'), 'utf8')).toContain(
        'SPACE_DYNAMIC_ENABLED="1"',
      );
      // vault.key MUST NOT exist in restored state/studio/
      expect(existsSync(join(restoredDir, 'state/studio/vault.key'))).toBe(false);

      // Verify boards.sqlite.dynamic.sqlite & Studio DB integrity and row contents
      const dynDb = new Database(join(restoredDir, 'state/cvm/boards.sqlite.dynamic.sqlite'), {
        readonly: true,
      });
      try {
        expect(dynDb.query('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
        expect(dynDb.query('SELECT id, label FROM dyn').all()).toEqual([
          { id: 1, label: 'dynamic-handler-1' },
        ]);
      } finally {
        dynDb.close();
      }
      const ownerStudioDb = new Database(
        join(restoredDir, `state/studio/owners/${ownerHex}/studio.sqlite`),
        { readonly: true },
      );
      try {
        expect(ownerStudioDb.query('PRAGMA integrity_check').all()).toEqual([
          { integrity_check: 'ok' },
        ]);
        expect(ownerStudioDb.query('SELECT id, label FROM projects').all()).toEqual([
          { id: 1, label: 'draft-1' },
        ]);
      } finally {
        ownerStudioDb.close();
      }

      // Tampering with archive MUST fail --verify
      const bytes = Buffer.from(readFileSync(newestArchive));
      bytes[bytes.length - 1] = bytes[bytes.length - 1] ^ 0xff;
      writeFileSync(newestArchive, bytes);
      const badVerify = await runCmd(['bash', 'scripts/backup.sh', '--verify', newestArchive]);
      expect(badVerify.code).not.toBe(0);
    } finally {
      while (liveDbs.length) liveDbs.pop()?.close();
      rmSync(work, { recursive: true, force: true });
    }
  });

  test('relay PM2 config bounds Go heap with headroom and deploy-remote.sh guards relay readiness & post-activation die() rollback', () => {
    const relayConfig = require(join(REPO_ROOT, 'infra/relay.ecosystem.config.cjs'));
    const relayApp = relayConfig.apps[0];
    expect(relayApp.max_memory_restart).toBe('2G');
    expect(relayApp.env.GOMEMLIMIT).toBe('1200MiB');

    const deploySh = readFileSync(join(REPO_ROOT, 'scripts/deploy-remote.sh'), 'utf8');
    expect(deploySh).toContain('relay_ready_timeout="${SPACE_RELAY_READY_TIMEOUT:-180}"');
    expect(deploySh).toContain('DEPLOY_ERROR_TRAP_ARMED=1');
    expect(deploySh).toContain('on_deploy_error 1');
  });
});
