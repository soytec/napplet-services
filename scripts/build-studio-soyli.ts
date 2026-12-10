import { createHash } from 'node:crypto';
import {
  chmodSync,
  chownSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { BunPlugin } from 'bun';
import deployManifest from '../deploy/manifest.json';

export type StudioSoyliManifest = {
  schema: 'soytec-studio-soyli/v1';
  version: string;
  commit: string | null;
  bunBuilder: string;
  sha256: string;
};

export type BuildStudioSoyliOptions = {
  outDir: string;
  version?: string;
  sourceDir?: string;
  gitUrl?: string;
  gitRef?: string;
  expectedCommit?: string | null;
  tarball?: string;
  tarballSha256?: string;
  bunBin?: string;
  force?: boolean;
  smoke?: boolean;
};

export type BuildStudioSoyliResult = {
  skipped: boolean;
  outDir: string;
  bundlePath: string;
  manifest: StudioSoyliManifest;
};

export type UpdateStudioConfigOptions = {
  configPath: string;
  soyliCommand: string[];
  backupPath?: string;
};

export type UpdateStudioConfigResult = {
  changed: boolean;
  previousSoyli: unknown;
  nextSoyli: string[];
  mode: number;
  uid: number;
  gid: number;
};

export type RestoreStudioConfigOptions = {
  configPath: string;
  backupPath: string;
};

const VERSION_RE = /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const COMMIT_RE = /^[a-f0-9]{40}$/;

/** Preserve explicit creator-source `.ts?raw` imports as text in bundled soyLI builds. */
export const creatorSourcePlugin: BunPlugin = {
  name: 'raw-creator-source',
  setup(build) {
    build.onResolve({ filter: /\.ts\?raw$/ }, ({ path, importer }) => ({
      path: path.startsWith('#')
        ? Bun.resolveSync(path.slice(0, -4), dirname(importer))
        : resolve(dirname(importer), path.slice(0, -4)),
      namespace: 'creator-source',
    }));
    build.onLoad({ filter: /.*/, namespace: 'creator-source' }, async ({ path }) => ({
      contents: await Bun.file(path).text(),
      loader: 'text',
    }));
  },
};

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function sha256Bytes(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function runProcess(
  cmd: string[],
  options: { cwd?: string; env?: Record<string, string | undefined>; timeoutMs?: number } = {},
) {
  const proc = Bun.spawn(cmd, {
    cwd: options.cwd,
    env: options.env ? { ...process.env, ...options.env } : process.env,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (options.timeoutMs) {
    timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        // Ignore already exited process.
      }
    }, options.timeoutMs);
  }
  try {
    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return { code, stdout, stderr };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function chmodTreeReadable(rootDir: string) {
  chmodSync(rootDir, 0o755);
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    const full = join(rootDir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      chmodTreeReadable(full);
    } else if (entry.isFile()) {
      chmodSync(full, 0o644);
    }
  }
}

function parseMajorMinor(versionStr: string): [number, number] | null {
  const m = /^(\d+)\.(\d+)/.exec(versionStr.trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2])];
}

async function detectBunVersion(bunBin: string): Promise<string> {
  const res = await runProcess([bunBin, '--version'], { timeoutMs: 15_000 });
  if (res.code !== 0) {
    throw new Error(`Failed to query Bun version from ${bunBin}: ${res.stderr.trim()}`);
  }
  return res.stdout.trim();
}

function lockfileVersionOf(lockPath: string): number | null {
  if (!existsSync(lockPath)) return null;
  const head = readFileSync(lockPath, 'utf8').slice(0, 512);
  const match = /"lockfileVersion"\s*:\s*(\d+)/.exec(head);
  return match ? Number(match[1]) : null;
}

export function findDeclaredShimPatch(workSrc: string): string | null {
  const pkgPath = join(workSrc, 'package.json');
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
        patchedDependencies?: Record<string, string>;
      };
      const patched = pkg.patchedDependencies ?? {};
      for (const [dep, relPath] of Object.entries(patched)) {
        if (dep.startsWith('@napplet/shim@') && typeof relPath === 'string') {
          return join(workSrc, relPath);
        }
      }
    } catch {
      // Fall through to patches directory scan.
    }
  }
  const patchesDir = join(workSrc, 'patches');
  if (existsSync(patchesDir)) {
    const match = readdirSync(patchesDir).find(
      (name) => name.startsWith('@napplet%2Fshim@') && name.endsWith('.patch'),
    );
    if (match) return join(patchesDir, match);
  }
  return null;
}

export function assertValidShimPrelude(prelude: string, sourceLabel = 'prelude.global.js'): void {
  const hasTransportIntrinsics =
    prelude.includes('postPortMessage') && prelude.includes('readMessageData');
  const deletesPreludeGlobal =
    prelude.includes('Reflect.deleteProperty(globalThis, "NappletShimPrelude")') ||
    (prelude.includes('GLOBAL_NAME = "NappletShimPrelude"') &&
      prelude.includes('Reflect.deleteProperty(globalThis, GLOBAL_NAME)'));
  const hasWebmcpToolProfile =
    prelude.includes('options.toolProfile') && prelude.includes('soy.webmcp/1');
  if (!hasTransportIntrinsics || !deletesPreludeGlobal || !hasWebmcpToolProfile) {
    throw new Error(`Expected @napplet/shim patch invariants are missing from ${sourceLabel}.`);
  }
  if (prelude.includes('soyFips') || prelude.includes('soyMouse')) {
    throw new Error(`Retired FIPS/soyMouse shim extensions are still present in ${sourceLabel}.`);
  }
}

async function installSoyliDeps(workSrc: string, bunBin: string) {
  const bunVer = await detectBunVersion(bunBin);
  const parsed = parseMajorMinor(bunVer);
  const lockPath = join(workSrc, 'bun.lock');
  const lockVer = lockfileVersionOf(lockPath);
  const incompatibleLock =
    lockVer !== null && lockVer >= 2 && parsed !== null && (parsed[0] < 1 || (parsed[0] === 1 && parsed[1] < 4));

  const installArgs = [bunBin, 'install', '--ignore-scripts'];
  if (incompatibleLock) {
    // soytec/soyli pins exact dependency versions + patchedDependencies in package.json,
    // while its bun.lock uses Bun 1.4+ lockfileVersion 2. Remove the v2 lockfile in the
    // ephemeral staging directory so Bun 1.3.x can install the exact pinned versions cleanly.
    rmSync(lockPath, { force: true });
  } else if (existsSync(lockPath)) {
    installArgs.push('--frozen-lockfile');
  }

  const res = await runProcess(installArgs, { cwd: workSrc, timeoutMs: 300_000 });
  if (res.code !== 0) {
    throw new Error(
      `Failed to install soyLI dependencies in ${workSrc} (exit ${res.code}):\n${res.stderr || res.stdout}`,
    );
  }
  const shimPatch = findDeclaredShimPatch(workSrc);
  const shimPrelude = join(workSrc, 'node_modules/@napplet/shim/dist/prelude.global.js');
  if (shimPatch && existsSync(shimPatch)) {
    if (!existsSync(shimPrelude)) {
      throw new Error(
        `Expected @napplet/shim prelude at ${shimPrelude} after installing ${shimPatch}.`,
      );
    }
    const prelude = readFileSync(shimPrelude, 'utf8');
    assertValidShimPrelude(prelude, `${shimPrelude} (patch ${shimPatch})`);
  }
}

async function smokeTestBundle(bundlePath: string, expectedVersion: string, bunBin: string) {
  // 1. --version check
  const verRes = await runProcess([bunBin, '--no-env-file', bundlePath, '--version'], {
    timeoutMs: 30_000,
  });
  if (verRes.code !== 0 || !verRes.stdout.includes(expectedVersion)) {
    throw new Error(
      `Studio soyLI bundle --version smoke failed (code=${verRes.code}): stdout=${verRes.stdout.trim()} stderr=${verRes.stderr.trim()}`,
    );
  }

  // 2. Scaffold (`new workspace --identity later --no-install`) + `check --json` smoke
  const smokeTmp = await mkdtemp(join(tmpdir(), 'studio-soyli-smoke-'));
  try {
    const newRes = await runProcess(
      [bunBin, '--no-env-file', bundlePath, 'new', 'workspace', '--identity', 'later', '--no-install'],
      { cwd: smokeTmp, timeoutMs: 60_000 },
    );
    if (newRes.code !== 0) {
      throw new Error(
        `Studio soyLI bundle "new" smoke failed (code=${newRes.code}): stdout=${newRes.stdout.trim()} stderr=${newRes.stderr.trim()}`,
      );
    }
    const workspaceDir = join(smokeTmp, 'workspace');
    if (!existsSync(join(workspaceDir, 'napplet.json'))) {
      throw new Error('Studio soyLI bundle "new" smoke did not create workspace/napplet.json.');
    }

    // 3. `check --json` must execute cleanly through CLI dispatch, schema validation, and
    // project inspection without syntax/runtime/missing-module errors. An unbuilt workspace
    // cleanly reports ARTIFACT_MISSING as structured JSON.
    const checkRes = await runProcess([bunBin, '--no-env-file', bundlePath, 'check', '--json'], {
      cwd: workspaceDir,
      timeoutMs: 30_000,
    });
    const combined = `${checkRes.stdout}\n${checkRes.stderr}`;
    if (
      /SyntaxError|ReferenceError|Cannot find module|Cannot find package|SIGILL|Illegal instruction/i.test(
        combined,
      )
    ) {
      throw new Error(`Studio soyLI bundle "check" hit runtime failure: ${combined.trim()}`);
    }
    if (checkRes.code !== 0) {
      let parsed: { error?: { code?: string } } | null = null;
      try {
        parsed = JSON.parse(checkRes.stdout.trim()) as { error?: { code?: string } };
      } catch {
        throw new Error(
          `Studio soyLI bundle "check --json" returned non-JSON failure (code=${checkRes.code}): stdout=${checkRes.stdout.trim()} stderr=${checkRes.stderr.trim()}`,
        );
      }
      if (!parsed?.error?.code) {
        throw new Error(
          `Studio soyLI bundle "check --json" missing structured error code: ${checkRes.stdout.trim()}`,
        );
      }
    }
  } finally {
    await rm(smokeTmp, { recursive: true, force: true });
  }
}

function resolveWsPackageDir(workSrc: string): string {
  try {
    return dirname(Bun.resolveSync('ws/package.json', workSrc));
  } catch {
    return dirname(Bun.resolveSync('ws/package.json', import.meta.dir));
  }
}

/**
 * Build a self-contained, Bun 1.3.8-compatible soyLI JS bundle for Hosted Studio controller use
 * (`soyli.js` + `node_modules/ws` + `manifest.json` + `.ready`) and verify it with smoke checks
 * before atomically installing it into `outDir`.
 */
export async function buildStudioSoyliBundle(
  options: BuildStudioSoyliOptions,
): Promise<BuildStudioSoyliResult> {
  const version = options.version ?? deployManifest.components.soyli.version;
  if (!VERSION_RE.test(version)) {
    throw new Error(`Invalid soyLI version "${version}" (expected semver like 0.36.0).`);
  }
  const outDir = resolve(options.outDir);
  const bunBin = options.bunBin ?? process.execPath;
  const isDefaultVersion = version === deployManifest.components.soyli.version;
  const manifestCommit =
    'commit' in deployManifest.components.soyli &&
    typeof deployManifest.components.soyli.commit === 'string'
      ? deployManifest.components.soyli.commit
      : null;
  const expectedCommit =
    options.expectedCommit !== undefined
      ? options.expectedCommit
      : !options.sourceDir && !options.tarball && isDefaultVersion
        ? manifestCommit
        : null;
  if (expectedCommit && !COMMIT_RE.test(expectedCommit)) {
    throw new Error(`Invalid expected commit SHA "${expectedCommit}" (expected 40 hex chars).`);
  }
  if (options.tarballSha256 && !SHA256_RE.test(options.tarballSha256)) {
    throw new Error(`Invalid tarball SHA-256 "${options.tarballSha256}" (expected 64 hex chars).`);
  }

  const readyPath = join(outDir, '.ready');
  const existingBundle = join(outDir, 'soyli.js');
  const existingManifestPath = join(outDir, 'manifest.json');
  const existingWs = join(outDir, 'node_modules/ws/index.js');

  if (
    !options.force &&
    existsSync(readyPath) &&
    existsSync(existingBundle) &&
    existsSync(existingManifestPath) &&
    existsSync(existingWs)
  ) {
    try {
      const existing = JSON.parse(readFileSync(existingManifestPath, 'utf8')) as StudioSoyliManifest;
      const commitMatches = !expectedCommit || existing.commit === expectedCommit;
      if (
        existing.schema === 'soytec-studio-soyli/v1' &&
        existing.version === version &&
        commitMatches &&
        sha256File(existingBundle) === existing.sha256
      ) {
        if (options.smoke !== false) {
          const quick = await runProcess([bunBin, '--no-env-file', existingBundle, '--version'], {
            timeoutMs: 15_000,
          });
          if (quick.code === 0 && quick.stdout.includes(version)) {
            return { skipped: true, outDir, bundlePath: existingBundle, manifest: existing };
          }
        } else {
          return { skipped: true, outDir, bundlePath: existingBundle, manifest: existing };
        }
      }
    } catch {
      // Rebuild cleanly if existing manifest or bundle is invalid.
    }
  }

  const parentDir = dirname(outDir);
  await mkdir(parentDir, { recursive: true, mode: 0o755 });

  const workRoot = await mkdtemp(join(tmpdir(), 'napplet-soyli-build-'));
  const stageOut = await mkdtemp(join(parentDir, `.soyli-stage-${version}-`));
  let committed = false;

  try {
    let workSrc: string;
    let resolvedCommit: string | null = expectedCommit;

    if (options.sourceDir) {
      const resolvedSrc = resolve(options.sourceDir);
      if (!existsSync(join(resolvedSrc, 'src/index.ts'))) {
        throw new Error(`soyLI source directory is missing src/index.ts: ${resolvedSrc}`);
      }
      if (existsSync(join(resolvedSrc, '.git'))) {
        const rev = await runProcess(['git', '-C', resolvedSrc, 'rev-parse', 'HEAD^{commit}'], {
          timeoutMs: 10_000,
        });
        if (rev.code === 0 && COMMIT_RE.test(rev.stdout.trim())) {
          resolvedCommit = rev.stdout.trim();
        }
      }
      if (existsSync(join(resolvedSrc, 'node_modules'))) {
        // Read-only reuse of local checkout when dependencies are already installed.
        workSrc = resolvedSrc;
      } else {
        workSrc = join(workRoot, 'src');
        await cp(resolvedSrc, workSrc, {
          recursive: true,
          filter: (src) => !src.endsWith('/.git') && !src.includes('/.git/'),
        });
        await installSoyliDeps(workSrc, bunBin);
      }
    } else if (options.tarball) {
      const archivePath = join(workRoot, 'soyli.tar.gz');
      if (/^https?:\/\//.test(options.tarball)) {
        const parsed = new URL(options.tarball);
        const isLoopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
        if (parsed.protocol !== 'https:' && !isLoopback) {
          throw new Error(`Refusing non-HTTPS soyLI tarball URL: ${options.tarball}`);
        }
        const resp = await fetch(parsed.href, { signal: AbortSignal.timeout(120_000) });
        if (!resp.ok) {
          throw new Error(`Failed to download soyLI tarball (${resp.status}): ${parsed.href}`);
        }
        const bytes = new Uint8Array(await resp.arrayBuffer());
        if (options.tarballSha256 && sha256Bytes(bytes) !== options.tarballSha256) {
          throw new Error(`soyLI tarball SHA-256 mismatch for ${parsed.href}`);
        }
        writeFileSync(archivePath, bytes);
      } else {
        const localTarball = resolve(options.tarball);
        if (!existsSync(localTarball)) {
          throw new Error(`soyLI tarball not found: ${localTarball}`);
        }
        if (options.tarballSha256 && sha256File(localTarball) !== options.tarballSha256) {
          throw new Error(`soyLI tarball SHA-256 mismatch for ${localTarball}`);
        }
        await cp(localTarball, archivePath);
      }
      const extractDir = join(workRoot, 'extract');
      await mkdir(extractDir, { recursive: true });
      const tarRes = await runProcess(['tar', '-xzf', archivePath, '-C', extractDir], {
        timeoutMs: 60_000,
      });
      if (tarRes.code !== 0) {
        throw new Error(`Failed to extract soyLI tarball: ${tarRes.stderr.trim()}`);
      }
      const topEntries = readdirSync(extractDir).filter((name) => !name.startsWith('.'));
      workSrc =
        topEntries.length === 1 && lstatSync(join(extractDir, topEntries[0])).isDirectory()
          ? join(extractDir, topEntries[0])
          : extractDir;
      if (!existsSync(join(workSrc, 'src/index.ts'))) {
        throw new Error(`Extracted soyLI tarball does not contain src/index.ts: ${workSrc}`);
      }
      if (!existsSync(join(workSrc, 'node_modules'))) {
        await installSoyliDeps(workSrc, bunBin);
      }
    } else {
      const gitUrl = options.gitUrl ?? `https://github.com/${deployManifest.components.soyli.repository}.git`;
      const gitRef =
        options.gitRef ?? (isDefaultVersion ? deployManifest.components.soyli.bridgeRelease : `soyli-v${version}`);
      workSrc = join(workRoot, 'repo');
      const cloneRes = await runProcess(
        ['git', 'clone', '--depth', '1', '--branch', gitRef, gitUrl, workSrc],
        { timeoutMs: 180_000 },
      );
      if (cloneRes.code !== 0) {
        throw new Error(
          `Failed to clone ${gitUrl} (${gitRef}): ${cloneRes.stderr.trim() || cloneRes.stdout.trim()}`,
        );
      }
      const revRes = await runProcess(['git', '-C', workSrc, 'rev-parse', 'HEAD^{commit}'], {
        timeoutMs: 10_000,
      });
      if (revRes.code !== 0) {
        throw new Error(`Failed to resolve cloned soyLI commit: ${revRes.stderr.trim()}`);
      }
      resolvedCommit = revRes.stdout.trim();
      if (expectedCommit && resolvedCommit !== expectedCommit) {
        throw new Error(
          `Cloned soyLI commit ${resolvedCommit} does not match expected pinned commit ${expectedCommit}.`,
        );
      }
      await installSoyliDeps(workSrc, bunBin);
    }

    // Compile embedded preview assets if the source tree includes src/preview/bundle.ts.
    let previewAssets: unknown;
    const bundleAssetsScript = join(workSrc, 'src/preview/bundle.ts');
    if (existsSync(bundleAssetsScript)) {
      const assetsRes = await runProcess([bunBin, '--no-env-file', bundleAssetsScript], {
        cwd: workSrc,
        timeoutMs: 120_000,
      });
      if (assetsRes.code !== 0) {
        throw new Error(
          `Failed to compile soyLI preview assets (exit ${assetsRes.code}): ${assetsRes.stderr.trim()}`,
        );
      }
      previewAssets = JSON.parse(assetsRes.stdout);
    }

    const built = await Bun.build({
      entrypoints: [join(workSrc, 'src/index.ts')],
      target: 'bun',
      minify: true,
      outdir: stageOut,
      naming: 'soyli.js',
      define: {
        NAPPLET_STANDALONE: 'false',
        NAPPLET_CLI_VERSION: JSON.stringify(version),
        ...(previewAssets !== undefined
          ? { NAPPLET_PREVIEW_ASSETS: JSON.stringify(previewAssets) }
          : {}),
        NAPPLET_DISTRIBUTION: JSON.stringify('studio-host'),
      },
      plugins: [creatorSourcePlugin],
    });
    if (!built.success) {
      throw new Error(`Failed to bundle soyLI JS: ${built.logs.join('\n')}`);
    }

    // Bundle runtime `ws` package beside soyli.js so preview-relay.ts's createRequire(import.meta.url)
    // resolves ws/package.json cleanly regardless of process.execPath or cwd.
    const wsSrcDir = resolveWsPackageDir(workSrc);
    await mkdir(join(stageOut, 'node_modules'), { recursive: true, mode: 0o755 });
    await cp(wsSrcDir, join(stageOut, 'node_modules/ws'), { recursive: true, dereference: true });

    const stagedBundle = join(stageOut, 'soyli.js');
    const manifest: StudioSoyliManifest = {
      schema: 'soytec-studio-soyli/v1',
      version,
      commit: resolvedCommit,
      bunBuilder: Bun.version,
      sha256: sha256File(stagedBundle),
    };
    writeFileSync(join(stageOut, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', {
      mode: 0o644,
    });
    writeFileSync(join(stageOut, '.ready'), `${manifest.sha256}\n`, { mode: 0o644 });

    // Ensure every directory/file in the bundle is readable by the dedicated napplet-studio user.
    chmodTreeReadable(stageOut);

    if (options.smoke !== false) {
      await smokeTestBundle(stagedBundle, version, bunBin);
    }

    // Atomic directory swap into outDir
    const oldBackup = `${outDir}.old.${process.pid}`;
    if (existsSync(outDir)) {
      renameSync(outDir, oldBackup);
    }
    try {
      renameSync(stageOut, outDir);
      committed = true;
    } catch (error) {
      if (existsSync(oldBackup) && !existsSync(outDir)) {
        renameSync(oldBackup, outDir);
      }
      throw error;
    }
    if (existsSync(oldBackup)) {
      rmSync(oldBackup, { recursive: true, force: true });
    }

    return {
      skipped: false,
      outDir,
      bundlePath: join(outDir, 'soyli.js'),
      manifest,
    };
  } finally {
    await rm(workRoot, { recursive: true, force: true });
    if (!committed) {
      await rm(stageOut, { recursive: true, force: true });
    }
  }
}

/**
 * Atomically update ONLY the `soyli` command array in `/etc/napplet-space/studio.json`,
 * preserving every other field/secret, file mode, and ownership (`root:napplet-studio`).
 */
export function updateStudioConfigSoyli(
  options: UpdateStudioConfigOptions,
): UpdateStudioConfigResult {
  const configPath = resolve(options.configPath);
  if (!existsSync(configPath)) {
    throw new Error(`Studio config file not found: ${configPath}`);
  }
  const st = lstatSync(configPath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Refusing to modify non-regular or symlinked Studio config: ${configPath}`);
  }
  if (
    !Array.isArray(options.soyliCommand) ||
    options.soyliCommand.length === 0 ||
    options.soyliCommand.some((arg) => typeof arg !== 'string' || arg.length === 0)
  ) {
    throw new Error('soyliCommand must be a non-empty array of non-empty strings.');
  }

  const raw = readFileSync(configPath, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `Existing Studio config is not valid JSON (${configPath}): ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Existing Studio config must be a JSON object: ${configPath}`);
  }

  const record = parsed as Record<string, unknown>;
  const previousSoyli = record.soyli;

  // Always snapshot the pre-update studio.json atomically when backupPath is requested.
  if (options.backupPath) {
    const backupPath = resolve(options.backupPath);
    mkdirSync(dirname(backupPath), { recursive: true });
    const backupTmp = join(
      dirname(backupPath),
      `.studio-backup.${process.pid}.${Math.random().toString(16).slice(2)}`,
    );
    try {
      writeFileSync(backupTmp, raw, { mode: 0o600 });
      chmodSync(backupTmp, 0o600);
      renameSync(backupTmp, backupPath);
    } finally {
      if (existsSync(backupTmp)) rmSync(backupTmp, { force: true });
    }
  }

  const origMode = st.mode & 0o7777;
  const origUid = st.uid;
  const origGid = st.gid;
  const changed = JSON.stringify(previousSoyli) !== JSON.stringify(options.soyliCommand);
  if (!changed) {
    return {
      changed: false,
      previousSoyli,
      nextSoyli: [...options.soyliCommand],
      mode: origMode,
      uid: origUid,
      gid: origGid,
    };
  }

  const nextRecord = { ...record, soyli: [...options.soyliCommand] };
  const serialized = JSON.stringify(nextRecord, null, 2) + '\n';
  const tmpPath = join(
    dirname(configPath),
    `.studio.json.next.${process.pid}.${Math.random().toString(16).slice(2)}`,
  );
  try {
    writeFileSync(tmpPath, serialized, { mode: origMode });
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      chownSync(tmpPath, origUid, origGid);
    }
    chmodSync(tmpPath, origMode);
    renameSync(tmpPath, configPath);
  } finally {
    if (existsSync(tmpPath)) rmSync(tmpPath, { force: true });
  }

  return {
    changed: true,
    previousSoyli,
    nextSoyli: [...options.soyliCommand],
    mode: origMode,
    uid: origUid,
    gid: origGid,
  };
}

/**
 * Atomically restore `/etc/napplet-space/studio.json` from a saved backup snapshot,
 * validating JSON integrity and preserving live permissions/ownership.
 */
export function restoreStudioConfig(options: RestoreStudioConfigOptions): void {
  const configPath = resolve(options.configPath);
  const backupPath = resolve(options.backupPath);
  if (!existsSync(backupPath)) {
    throw new Error(`Studio config backup not found: ${backupPath}`);
  }
  const backupStat = lstatSync(backupPath);
  if (backupStat.isSymbolicLink() || !backupStat.isFile()) {
    throw new Error(`Refusing to restore non-regular Studio config backup: ${backupPath}`);
  }
  const raw = readFileSync(backupPath, 'utf8');
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Studio config backup is not a valid JSON object: ${backupPath}`);
  }

  let targetMode = 0o640;
  let targetUid: number | null = null;
  let targetGid: number | null = null;
  if (existsSync(configPath)) {
    const liveStat = lstatSync(configPath);
    if (liveStat.isSymbolicLink() || !liveStat.isFile()) {
      throw new Error(`Refusing to overwrite non-regular or symlinked Studio config: ${configPath}`);
    }
    targetMode = liveStat.mode & 0o7777;
    targetUid = liveStat.uid;
    targetGid = liveStat.gid;
  }

  mkdirSync(dirname(configPath), { recursive: true });
  const tmpPath = join(
    dirname(configPath),
    `.studio.json.rollback.${process.pid}.${Math.random().toString(16).slice(2)}`,
  );
  try {
    writeFileSync(tmpPath, raw, { mode: targetMode });
    if (
      typeof process.getuid === 'function' &&
      process.getuid() === 0 &&
      targetUid !== null &&
      targetGid !== null
    ) {
      chownSync(tmpPath, targetUid, targetGid);
    }
    chmodSync(tmpPath, targetMode);
    renameSync(tmpPath, configPath);
  } finally {
    if (existsSync(tmpPath)) rmSync(tmpPath, { force: true });
  }
}

function parseCliArgs(argv: string[]) {
  let mode: 'build' | 'update-config' | 'restore-config' = 'build';
  let outDir = '';
  let version: string | undefined;
  let sourceDir: string | undefined;
  let gitUrl: string | undefined;
  let gitRef: string | undefined;
  let expectedCommit: string | undefined;
  let tarball: string | undefined;
  let tarballSha256: string | undefined;
  let bunBin: string | undefined;
  let force = false;
  let smoke = true;
  let configPath = '';
  let backupPath: string | undefined;
  let bundlePath = '';
  let studioBunBin = '';

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      i += 1;
      return argv[i];
    };
    switch (arg) {
      case '--out-dir':
        outDir = next();
        break;
      case '--version':
        version = next();
        break;
      case '--source-dir':
        sourceDir = next();
        break;
      case '--git-url':
        gitUrl = next();
        break;
      case '--git-ref':
        gitRef = next();
        break;
      case '--expected-commit':
        expectedCommit = next();
        break;
      case '--tarball':
        tarball = next();
        break;
      case '--tarball-sha256':
        tarballSha256 = next();
        break;
      case '--bun-bin':
        bunBin = next();
        break;
      case '--force':
        force = true;
        break;
      case '--no-smoke':
        smoke = false;
        break;
      case '--update-studio-config':
        mode = 'update-config';
        configPath = next();
        break;
      case '--restore-studio-config':
        mode = 'restore-config';
        configPath = next();
        break;
      case '--backup-path':
        backupPath = next();
        break;
      case '--soyli-bundle':
        bundlePath = next();
        break;
      case '--studio-bun-bin':
        studioBunBin = next();
        break;
      case '-h':
      case '--help':
        console.log(
          [
            'Usage:',
            '  bun scripts/build-studio-soyli.ts --out-dir <dir> [--version <X.Y.Z>] [--source-dir <dir> | --tarball <path-or-url> | --git-url <url> --git-ref <ref>] [--expected-commit <40-hex>] [--bun-bin <path>] [--force] [--no-smoke]',
            '  bun scripts/build-studio-soyli.ts --update-studio-config <studio.json> --studio-bun-bin <bun-path> --soyli-bundle <soyli.js> [--backup-path <backup.json>]',
            '  bun scripts/build-studio-soyli.ts --restore-studio-config <studio.json> --backup-path <backup.json>',
          ].join('\n'),
        );
        process.exit(0);
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return {
    mode,
    outDir,
    version,
    sourceDir,
    gitUrl,
    gitRef,
    expectedCommit,
    tarball,
    tarballSha256,
    bunBin,
    force,
    smoke,
    configPath,
    backupPath,
    bundlePath,
    studioBunBin,
  };
}

if (import.meta.main) {
  try {
    const parsed = parseCliArgs(process.argv.slice(2));
    if (parsed.mode === 'update-config') {
      if (!parsed.studioBunBin || !parsed.bundlePath) {
        throw new Error('--update-studio-config requires --studio-bun-bin and --soyli-bundle.');
      }
      const res = updateStudioConfigSoyli({
        configPath: parsed.configPath,
        soyliCommand: [parsed.studioBunBin, '--no-env-file', parsed.bundlePath],
        backupPath: parsed.backupPath,
      });
      console.log(
        JSON.stringify({
          status: res.changed ? 'updated' : 'unchanged',
          soyli: res.nextSoyli,
          mode: res.mode.toString(8),
        }),
      );
      process.exit(0);
    }
    if (parsed.mode === 'restore-config') {
      if (!parsed.backupPath) {
        throw new Error('--restore-studio-config requires --backup-path.');
      }
      restoreStudioConfig({ configPath: parsed.configPath, backupPath: parsed.backupPath });
      console.log(JSON.stringify({ status: 'restored', configPath: parsed.configPath }));
      process.exit(0);
    }
    if (!parsed.outDir) {
      throw new Error('--out-dir <dir> is required.');
    }
    const result = await buildStudioSoyliBundle({
      outDir: parsed.outDir,
      version: parsed.version,
      sourceDir: parsed.sourceDir,
      gitUrl: parsed.gitUrl,
      gitRef: parsed.gitRef,
      expectedCommit: parsed.expectedCommit,
      tarball: parsed.tarball,
      tarballSha256: parsed.tarballSha256,
      bunBin: parsed.bunBin,
      force: parsed.force,
      smoke: parsed.smoke,
    });
    console.log(
      JSON.stringify({
        status: result.skipped ? 'reused' : 'built',
        bundlePath: result.bundlePath,
        version: result.manifest.version,
        commit: result.manifest.commit,
        sha256: result.manifest.sha256,
      }),
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
