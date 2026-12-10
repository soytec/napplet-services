import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderCaddyfile } from './deploy-caddy';

const root = resolve(import.meta.dir, '..');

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

test('infra/Caddyfile routes service APIs, blocks /internal/*, excludes SSE from compression, streams Studio SSE, and falls back to stateless web', () => {
  const caddy = readFileSync(resolve(root, 'infra/Caddyfile'), 'utf8');
  const siteBlock = extractBlock(caddy, /\{\$SPACE_SITE_ADDRESS:http:\/\/localhost:8080\}\s*\{/);

  // Compression MUST exclude SSE endpoints and text/event-stream requests (Caddy v2.6.2 flush bug)
  expect(caddy).not.toMatch(/^\s*encode\s+zstd\s+gzip\s*$/m);
  const compressibleMatcher = extractBlock(siteBlock, /@compressible\s*\{/);
  expect(compressibleMatcher).toContain('not path /api/studio/events');
  expect(compressibleMatcher).toContain('not header Accept *text/event-stream*');
  expect(siteBlock).toContain('\tencode @compressible zstd gzip');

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

  // /internal/* MUST return 404 before any proxy
  expect(siteBlock).toContain('@internal path /internal /internal/*');
  const internalHandle = extractBlock(siteBlock, /handle @internal\s*\{/);
  expect(internalHandle).toContain('respond 404');
  expect(internalHandle).not.toContain('reverse_proxy');

  // /api/studio/* routes to Hosted Studio with unbuffered SSE flushing
  expect(siteBlock).toContain('@studio path /api/studio /api/studio/*');
  const studioHandle = extractBlock(siteBlock, /handle @studio\s*\{/);
  expect(studioHandle).toContain('127.0.0.1:{$SPACE_STUDIO_PORT:19352}');
  expect(studioHandle).toContain('flush_interval -1');

  // /api/*, /cli/download/*, /.well-known/napplet.json, /sitemap.xml, /robots.txt route to Catalog API
  expect(siteBlock).toContain(
    '@catalog path /api/* /cli/download/* /.well-known/napplet.json /sitemap.xml /robots.txt',
  );
  const catalogHandle = extractBlock(siteBlock, /handle @catalog\s*\{/);
  expect(catalogHandle).toContain('127.0.0.1:{$SPACE_CATALOG_PORT:19350}');

  // /relay routes to relay
  expect(siteBlock).toContain('@relay path /relay /relay/');
  const relayHandle = extractBlock(siteBlock, /handle @relay\s*\{/);
  expect(relayHandle).toContain('127.0.0.1:{$SPACE_RELAY_PORT:19347}');

  // Fallback routes to stateless napplet-soy web shell
  const fallbackHandle = siteBlock.slice(fallbackIdx);
  expect(fallbackHandle).toContain('127.0.0.1:{$SPACE_WEB_PORT:3000}');

  // Local HTTP template must not emit HSTS directive
  const headerBlock = extractBlock(siteBlock, /header\s*\{/);
  expect(headerBlock).not.toContain('Strict-Transport-Security');

  // Blossom origin block stays intact
  const blossomBlock = extractBlock(caddy, /http:\/\/127\.0\.0\.1:8081\s*\{/);
  expect(blossomBlock).toContain('reverse_proxy 127.0.0.1:19348');
});

test('renderCaddyfile emits HSTS only for public HTTPS sites and omits it on local HTTP or auto_https off', () => {
  const prodDedicated = renderCaddyfile({
    mode: 'dedicated',
    site: 'napplet.soy',
    blossom: 'blossom.napplet.soy',
    grasp: 'git.napplet.soy',
  });
  const prodSiteHeader = extractBlock(
    extractBlock(prodDedicated, /^napplet\.soy\s*\{/m),
    /header\s*\{/,
  );
  expect(prodSiteHeader).toContain('Strict-Transport-Security "max-age=31536000; includeSubDomains"');
  const prodWwwBlock = extractBlock(prodDedicated, /^www\.napplet\.soy\s*\{/m);
  expect(prodWwwBlock).toContain(
    'header Strict-Transport-Security "max-age=31536000; includeSubDomains"',
  );

  const prodShared = renderCaddyfile({
    mode: 'shared',
    site: 'napplet.soy',
    blossom: 'blossom.napplet.soy',
    grasp: 'git.napplet.soy',
  });
  expect(prodShared).toContain('Strict-Transport-Security "max-age=31536000; includeSubDomains"');

  const localHttp = renderCaddyfile({
    mode: 'dedicated',
    site: 'http://127.0.0.1:8080',
    www: null,
    blossom: 'http://127.0.0.1:8081',
    grasp: 'http://127.0.0.1:8082',
    bindLoopback: true,
    autoHttpsOff: true,
  });
  expect(localHttp).not.toContain('Strict-Transport-Security');

  const autoHttpsDisabled = renderCaddyfile({
    mode: 'dedicated',
    site: 'napplet.soy',
    blossom: 'blossom.napplet.soy',
    grasp: 'git.napplet.soy',
    autoHttpsOff: true,
  });
  expect(autoHttpsDisabled).not.toContain('Strict-Transport-Security');

  const loopbackHttps = renderCaddyfile({
    mode: 'dedicated',
    site: 'https://127.0.0.1:8443',
    www: null,
    blossom: 'http://127.0.0.1:8081',
    grasp: 'http://127.0.0.1:8082',
    bindLoopback: true,
  });
  expect(loopbackHttps).not.toContain('Strict-Transport-Security');
});

test('deploy/manifest.json pins all component, package, contract, and state-schema versions with zero secrets', () => {
  const raw = readFileSync(resolve(root, 'deploy/manifest.json'), 'utf8');
  const manifest = JSON.parse(raw);

  expect(manifest.schema).toBe('soytec-deploy-manifest/v1');
  expect(manifest.runtime.servicesBun).toBe('1.3.8');
  expect(manifest.runtime.servicesCpuProfile).toBe('legacy-x64');
  expect(manifest.packages.soytecProtocol).toBe('0.38.0');
  expect(manifest.packages.soytecRuntime).toBe('0.38.0');
  expect(manifest.packages.soytecCreator).toBe('0.38.0');
  expect(manifest.packages.soytecServiceContracts).toBe('0.1.4');
  expect(manifest.components.soyli.version).toBe('0.38.0');
  expect(manifest.components.soyli.bridgeRelease).toBe('soyli-v0.38.0');
  expect(manifest.components.soyli.commit).toBe('0a2f0eff0317411258b715d2a33e2eadb6c6fb08');
  expect(manifest.components.web.release).toBe('0.1.0');
  expect(manifest.contracts.catalogSsrApi).toBe('1');
  expect(manifest.contracts.hostedStudioHttpSse).toBe('1');
  for (const key of ['web', 'studio', 'catalog', 'indexer', 'worker', 'soyli', 'relay', 'blossom', 'grasp', 'cvm']) {
    expect(manifest.components[key]).toBeDefined();
  }
  for (const key of [
    'catalogIndexSqlite',
    'communitySqlite',
    'blossomSqlite',
    'studioStateSqlite',
    'studioRequestsSqlite',
    'moderationPolicy',
    'publicCache',
  ]) {
    expect(typeof manifest.stateSchemas[key]).toBe('number');
  }
  // Ensure no secrets or private keys are embedded in the public template
  expect(raw).not.toMatch(/nsec1|ncryptsec1|sk-[a-zA-Z0-9]|vault\.key|password|secret_key|BEGIN PRIVATE KEY/i);
});
