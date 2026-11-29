/**
 * Prepare a minimal, secret-free Docker build context for the standard-x64 Hosted Studio worker.
 * Never send the repository checkout or `.env` files into the Docker build context.
 *
 * Consumes the pinned soyLI release version from `deploy/manifest.json` and bundles
 * `apps/studio/hosting/job-entry.ts` from `napplet-services`.
 */
import { cp, mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import deployManifest from '../deploy/manifest.json';

const [destination, base, soyliArchiveUrl, soyliArchiveSha256] = process.argv.slice(2);
if (
  !destination ||
  !/^oven\/bun@sha256:[a-f0-9]{64}$/.test(base ?? '') ||
  !soyliArchiveUrl ||
  !/^[a-f0-9]{64}$/.test(soyliArchiveSha256 ?? '')
)
  throw new Error(
    'Usage: bun scripts/studio-image.ts <new-context-directory> oven/bun@sha256:<digest> <soyli-linux-x64-tarball-url> <soyli-sha256>',
  );
if (Bun.version !== deployManifest.runtime.imageBuilderBun)
  throw new Error(`Build with pinned Bun ${deployManifest.runtime.imageBuilderBun}.`);

const parsedSoyliUrl = new URL(soyliArchiveUrl);
if (parsedSoyliUrl.protocol !== 'https:' || parsedSoyliUrl.username || parsedSoyliUrl.password)
  throw new Error('soyLI release archive URL must use plain HTTPS.');

const root = resolve(destination);
await mkdir(root); // Refuse overwriting an earlier build context.
await mkdir(join(root, 'tools'), { recursive: true });
await cp('scripts/deploy-cpu-check.sh', join(root, 'tools/check-cpu.sh'));

const entry = await Bun.build({
  entrypoints: [resolve('apps/studio/hosting/job-entry.ts')],
  target: 'bun',
  outdir: root,
  minify: true,
});
if (!entry.success) throw new Error(entry.logs.join('\n'));

const { soyli: soyliMeta, worker: workerMeta } = deployManifest.components;
const nodeDir = `node-v${workerMeta.node}-linux-x64`;

await writeFile(
  join(root, 'Dockerfile'),
  `FROM ${base}
USER root
COPY tools/check-cpu.sh /opt/studio/check-cpu.sh
RUN bash -c '. /opt/studio/check-cpu.sh; napplet_check_cpu'
RUN apt-get update && apt-get install -y --no-install-recommends git ripgrep ca-certificates curl unzip \\
    libnss3 libatk1.0-0 libatk-bridge2.0-0 libx11-6 libxcomposite1 libxdamage1 libxext6 libxfixes3 \\
    libxrandr2 libgbm1 libdrm2 libxkbcommon0 libpango-1.0-0 libcairo2 libasound2 libcups2 fonts-liberation \\
    && rm -rf /var/lib/apt/lists/*
RUN curl -fsSL https://github.com/oven-sh/bun/releases/download/bun-v1.3.11/bun-linux-x64-baseline.zip -o /tmp/bun.zip && \\
    printf '%s  /tmp/bun.zip\\n' abe346f63414547cdf6b35b7a649a490c728b93d006226156923918a84c0e59b | sha256sum -c - && \\
    unzip -q /tmp/bun.zip -d /tmp/bun && cp /tmp/bun/bun-linux-x64-baseline/bun /usr/local/bin/bun && \\
    rm -rf /tmp/bun /tmp/bun.zip
RUN curl -fsSL ${JSON.stringify(parsedSoyliUrl.href)} -o /tmp/soyli.tar.gz && \\
    printf '%s  /tmp/soyli.tar.gz\\n' ${JSON.stringify(soyliArchiveSha256)} | sha256sum -c - && \\
    tar -xzf /tmp/soyli.tar.gz -C /opt/studio && rm -f /tmp/soyli.tar.gz && \\
    ln -sf /opt/studio/soyli /usr/local/bin/soyli
COPY job-entry.js /opt/studio/job-entry.js
ENV SPACE_TOOLCHAIN_CACHE=/opt/toolchains PLAYWRIGHT_BROWSERS_PATH=/opt/browsers PLAYWRIGHT_SKIP_BROWSER_GC=1
RUN test "$(bun --version)" = "1.3.11" && \\
    cd /opt && soyli new profile --identity later --no-install && cd profile && soyli setup && \\
    ln -s /opt/toolchains/${nodeDir}/bin/node /usr/local/bin/node && \\
    for cli in /opt/profile/node_modules/.pnpm/playwright@*/node_modules/playwright/cli.js; do node "$cli" install chromium-headless-shell || exit; done && \\
    rm -rf /opt/profile/.git /opt/profile/.napplet-space && chmod -R a+rX /opt/profile /opt/toolchains /opt/browsers
RUN mkdir /opt/opencode && cd /opt/opencode && bun add --exact opencode-ai@${workerMeta.opencode} && \\
    ln -s /opt/opencode/node_modules/.bin/opencode /usr/local/bin/opencode
LABEL soy.studio.profile="standard" soy.studio.bun="1.3.11" soy.studio.opencode="${workerMeta.opencode}" soy.studio.soyli="${soyliMeta.version}"
USER 1000:1000
WORKDIR /workspace
`,
);
await writeFile(
  join(root, 'profile.json'),
  JSON.stringify(
    {
      architecture: 'linux-x64',
      base,
      soyli: soyliMeta.version,
      soyliArchiveSha256,
      bunCompiler: Bun.version,
      opencode: workerMeta.opencode,
      node: workerMeta.node,
      pnpm: workerMeta.pnpm,
    },
    null,
    2,
  ),
);
console.log(`Prepared isolated Studio context: ${root}`);
