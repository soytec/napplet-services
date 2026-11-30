import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';

const root = resolve(import.meta.dir, '..');
const pkgRoot = join(root, 'packages/service-contracts');
const dist = join(pkgRoot, 'dist');
const cacheRoot = join(root, '.cache/contracts-build');

async function runTsc(tsconfigPath: string) {
  const tsc = resolve(root, 'node_modules/.bin/tsc');
  const child = Bun.spawn([process.execPath, '--bun', tsc, '-p', tsconfigPath], {
    cwd: root,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (code !== 0) {
    throw new Error(`TypeScript emit failed for @soytec/service-contracts:\n${stdout}\n${stderr}`.trim());
  }
}

export async function buildContracts() {
  await rm(dist, { recursive: true, force: true });
  await rm(cacheRoot, { recursive: true, force: true });
  await mkdir(cacheRoot, { recursive: true });
  try {
    // Keep _discovery-relays.ts synchronized with @soytec/runtime/nostr/discovery-relays.json.
    const relaysPath = Bun.resolveSync('@soytec/runtime/nostr/discovery-relays.json', root);
    const relays = JSON.parse(await readFile(relaysPath, 'utf8')) as string[];
    await writeFile(
      join(pkgRoot, 'src/_discovery-relays.ts'),
      `/** Default public discovery relays synchronized with \`@soytec/runtime/nostr/discovery-relays.json\`. */\nexport const DEFAULT_PUBLIC_RELAYS: readonly string[] = ${JSON.stringify(relays, null, 2)} as const;\n\nexport default DEFAULT_PUBLIC_RELAYS;\n`,
    );

    const tsconfig = {
      compilerOptions: {
        target: 'ES2022',
        lib: ['ES2022', 'DOM', 'DOM.Iterable'],
        module: 'ESNext',
        moduleResolution: 'Bundler',
        strict: true,
        skipLibCheck: true,
        declaration: true,
        rewriteRelativeImportExtensions: true,
        rootDir: relative(cacheRoot, join(pkgRoot, 'src')),
        outDir: relative(cacheRoot, dist),
        // Explicitly omit node/bun global types so no server-only type can enter .d.ts!
        types: [],
      },
      include: [join(relative(cacheRoot, join(pkgRoot, 'src')), '**/*.ts')],
      exclude: [join(relative(cacheRoot, join(pkgRoot, 'src')), '**/*.test.ts')],
    };
    const tsconfigPath = join(cacheRoot, 'tsconfig.json');
    await writeFile(tsconfigPath, JSON.stringify(tsconfig, null, 2) + '\n');
    await runTsc(tsconfigPath);
  } finally {
    await rm(cacheRoot, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  await buildContracts();
  console.log('Built @soytec/service-contracts.');
}
