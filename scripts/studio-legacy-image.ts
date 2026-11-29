/**
 * Reproducible legacy-x64 Docker build context for Hosted Studio workers.
 * No repository checkout, credentials, or user draft is sent to Docker.
 *
 * Uses Bun 1.3.8 (`bun-linux-x64-baseline`) and consumes the pinned versions
 * recorded in `deploy/manifest.json` plus a verified soyLI worker bundle directory.
 */
import { createHash } from 'node:crypto';
import { cp, mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import deployManifest from '../deploy/manifest.json';

const [destination, base, soyliBundleDir] = process.argv.slice(2);
if (!destination || !/^oven\/bun@sha256:[a-f0-9]{64}$/.test(base ?? '') || !soyliBundleDir)
  throw new Error(
    'Usage: bun scripts/studio-legacy-image.ts <new-directory> oven/bun@sha256:<digest> <verified-soyli-tools-dir>',
  );
if (Bun.version !== deployManifest.runtime.imageBuilderBun)
  throw new Error(`Prepare with pinned Bun ${deployManifest.runtime.imageBuilderBun}.`);

const root = resolve(destination);
const toolsSource = resolve(soyliBundleDir);
await mkdir(root);

const opencodeTag = `v${deployManifest.components.worker.opencode}`;
const archive = new Uint8Array(
  await (
    await fetch(`https://github.com/anomalyco/opencode/archive/refs/tags/${opencodeTag}.tar.gz`, {
      signal: AbortSignal.timeout(600000),
    })
  ).arrayBuffer(),
);
if (
  createHash('sha256').update(archive).digest('hex') !==
  '8395f12e26df2d16610760ae224daf87da1d253a9883bf230be2c53984fe99ea'
)
  throw new Error('Pinned OpenCode source checksum mismatch.');
await writeFile(join(root, 'opencode-source.tar.gz'), archive);

await mkdir(join(root, 'tools'), { recursive: true });
await cp(toolsSource, join(root, 'tools'), { recursive: true, dereference: true });

const jobEntry = await Bun.build({
  entrypoints: [resolve('apps/studio/hosting/job-entry.ts')],
  target: 'bun',
  minify: true,
  outdir: join(root, 'tools'),
  naming: 'job-entry.js',
});
if (!jobEntry.success) throw new Error(jobEntry.logs.join('\n'));

await cp('apps/studio/vendor/models.json', join(root, 'tools/models.json'));
await cp('apps/studio/vendor/LICENSE.models.dev', join(root, 'tools/LICENSE.models.dev'));
await cp('apps/studio/vendor/README.md', join(root, 'tools/models-README.md'));
await cp('LICENSE', join(root, 'tools/LICENSE.services'));
await cp('scripts/deploy-cpu-check.sh', join(root, 'tools/check-cpu.sh'));

const { soyli: soyliMeta, worker: workerMeta } = deployManifest.components;
const nodeDir = `node-v${workerMeta.node}-linux-x64`;

await writeFile(
  join(root, 'tools/profile.json'),
  JSON.stringify(
    {
      profile: 'legacy-x64',
      bun: workerMeta.bun,
      opencode: workerMeta.opencode,
      soyli: soyliMeta.version,
    },
    null,
    2,
  ),
);
await writeFile(
  join(root, 'Dockerfile'),
  `FROM ${base}
USER root
RUN apt-get update && apt-get install -y --no-install-recommends git ripgrep ca-certificates curl unzip && rm -rf /var/lib/apt/lists/*
RUN curl -fsSL https://github.com/oven-sh/bun/releases/download/bun-v${workerMeta.bun}/bun-linux-x64-baseline.zip -o /tmp/bun.zip && \\
    unzip -q /tmp/bun.zip -d /tmp/bun && \\
    echo 'b607d67724a4de3e149f15813a2d52f15e470c4feba3e0db753d2043ce3a6607  /tmp/bun/bun-linux-x64-baseline/bun' | sha256sum -c - && \\
    cp /tmp/bun/bun-linux-x64-baseline/bun /usr/local/bin/bun && rm -rf /tmp/bun /tmp/bun.zip
COPY tools /opt/studio
RUN bash -c '. /opt/studio/check-cpu.sh; napplet_check_cpu Linux "$(uname -m)" /proc/cpuinfo legacy-x64' && test "$(bun --version)" = ${workerMeta.bun}
RUN printf '#!/bin/sh\\nexec /usr/local/bin/bun --no-env-file /opt/studio/soyli.js "$@"\\n' > /usr/local/bin/soyli && \\
    printf '#!/bin/sh\\nexec /usr/local/bin/bun --no-env-file /opt/studio/capture.js "$@"\\n' > /opt/studio/capture && \\
    chmod 755 /usr/local/bin/soyli /opt/studio/capture && ln -sf /opt/studio/lib /usr/local/bin/lib
ENV SPACE_TOOLCHAIN_CACHE=/opt/toolchains PLAYWRIGHT_BROWSERS_PATH=/opt/browsers PLAYWRIGHT_SKIP_BROWSER_GC=1
RUN cd /opt && soyli new profile --identity later --no-install && cd profile && soyli setup && \\
    ln -s /opt/toolchains/${nodeDir}/bin/node /usr/local/bin/node && \\
    node /opt/studio/lib/playwright-core/cli.js install --with-deps chromium-headless-shell ffmpeg && \\
    for cli in /opt/profile/node_modules/.pnpm/playwright@*/node_modules/playwright/cli.js; do node "$cli" install chromium-headless-shell || exit; done && \\
    rm -rf /opt/profile/.git /opt/profile/.napplet-space /var/lib/apt/lists/* /root/.cache /root/.bun/install/cache && \\
    chmod -R a+rX /opt/profile /opt/toolchains /opt/browsers
COPY opencode-source.tar.gz /tmp/opencode.tar.gz
RUN \\
    echo '8395f12e26df2d16610760ae224daf87da1d253a9883bf230be2c53984fe99ea  /tmp/opencode.tar.gz' | sha256sum -c - && \\
    mkdir /opt/opencode && tar -xzf /tmp/opencode.tar.gz --strip-components=1 -C /opt/opencode && \\
    cd /opt/opencode && bun install --filter './packages/opencode' --frozen-lockfile --ignore-scripts && \\
    rm -rf /tmp/opencode.tar.gz /root/.bun/install/cache && chmod -R a+rX /opt/opencode
RUN printf '#!/bin/sh\\nexport OPENCODE_DISABLE_MODELS_FETCH=true OPENCODE_MODELS_PATH=/opt/studio/models.json\\nexec /usr/local/bin/bun --no-env-file /opt/opencode/packages/opencode/src/index.ts "$@"\\n' > /usr/local/bin/opencode && \\
    chmod 755 /usr/local/bin/opencode && chmod -R a+rX /opt/studio && \\
    opencode --version
LABEL soy.studio.profile="legacy-x64" soy.studio.bun="${workerMeta.bun}" soy.studio.opencode="${workerMeta.opencode}" soy.studio.soyli="${soyliMeta.version}"
USER 1000:1000
WORKDIR /workspace
`,
);
console.log('Prepared legacy-x64 Studio image context: ' + root);
