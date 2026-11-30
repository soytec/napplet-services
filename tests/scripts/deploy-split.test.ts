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
import { mergeSharedHostCaddyfile, renderCaddyfile } from '../../scripts/deploy-caddy';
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
      'scripts/legacy-images.sh',
      'scripts/backend-sandbox-install.sh',
      'scripts/backend-workers.ts',
      'scripts/backend-preflight.ts',
      'scripts/backend-service.sh',
      'scripts/turn-setup.sh',
      'scripts/backup-install.sh',
      'scripts/backup-data.py',
      'packages/nostr/discovery-relays.json',
      'packages/multiplayer',
    ];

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
});

describe('scripts/deploy-caddy.ts', () => {
  test('renders dedicated public Caddyfile with exact route precedence, SSE flush_interval, @internal 404, GRASP CORS, and no loopback bind', () => {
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

    // Main site route precedence
    const siteBlock = extractBlock(rendered, /^napplet\.soy\s*\{/m);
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
      SPACE_COMMUNITY_DIR: '/var/lib/napplet-space/community',
      SPACE_CVM_KEY_PATH: '/var/lib/napplet-space/cvm/identity',
      SPACE_CVM_DATA_PATH: '/var/lib/napplet-space/cvm/boards.sqlite',
      SPACE_CVM_RELAYS: 'ws://127.0.0.1:19351',
      SPACE_CVM_PUBLIC_RELAYS: 'wss://relay.napplet.soy',
      SPACE_CVM_ANNOUNCE: '1',
      SPACE_CVM_PUBKEY: 'a'.repeat(64),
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
