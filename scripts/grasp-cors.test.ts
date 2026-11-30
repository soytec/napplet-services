import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderCaddyfile } from './deploy-caddy';

const root = resolve(import.meta.dir, '..');

function extractBlock(source: string, headerPattern: RegExp): string {
  const match = headerPattern.exec(source);
  if (!match || match.index === undefined) {
    throw new Error(`Could not locate Caddy site block matching ${headerPattern}`);
  }
  const openBrace = source.indexOf('{', match.index);
  let depth = 0;
  for (let i = openBrace; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(match.index, i + 1);
    }
  }
  throw new Error(`Unclosed Caddy site block matching ${headerPattern}`);
}

function assertGraspCorsBlock(block: string, label: string) {
  // Keeps Server header stripped and 50 MiB body limit intact.
  expect(block, `${label}: strips Server header`).toContain('header -Server');
  expect(block, `${label}: retains 50 MiB request_body limit`).toContain('max_size 52428800');

  // /metrics and /metrics/* MUST be blocked first with 404 before any CORS or proxy handling.
  const privateIndex = block.indexOf('@private path /metrics /metrics/*');
  const privateHandle = block.indexOf('handle @private');
  const preflightIndex = block.indexOf('@git_cors_preflight');
  const smartHttpIndex = block.indexOf('@git_smart_http');
  const proxyIndex = block.indexOf('reverse_proxy 127.0.0.1:19349');

  expect(privateIndex, `${label}: defines @private metrics matcher`).toBeGreaterThan(-1);
  expect(privateHandle, `${label}: handles @private metrics`).toBeGreaterThan(privateIndex);
  expect(preflightIndex, `${label}: defines @git_cors_preflight after @private`).toBeGreaterThan(
    privateHandle,
  );
  expect(smartHttpIndex, `${label}: defines @git_smart_http after @private`).toBeGreaterThan(
    privateHandle,
  );
  expect(proxyIndex, `${label}: proxies to GRASP after @private`).toBeGreaterThan(privateHandle);

  const privateBlock = extractBlock(block, /handle @private\s*\{/);
  expect(privateBlock).toContain('respond 404');
  expect(privateBlock).not.toContain('Access-Control-Allow-Origin');
  expect(privateBlock).not.toContain('reverse_proxy');

  // OPTIONS preflight on smart-HTTP endpoints returns 204 with explicit CORS headers.
  const preflightMatcher = extractBlock(block, /@git_cors_preflight\s*\{/);
  expect(preflightMatcher).toContain('method OPTIONS');
  expect(preflightMatcher).toContain('*.git/info/refs');
  expect(preflightMatcher).toContain('*.git/git-upload-pack');
  expect(preflightMatcher).toContain('*.git/git-receive-pack');

  const preflightHandle = extractBlock(block, /handle @git_cors_preflight\s*\{/);
  expect(preflightHandle).toContain('Access-Control-Allow-Origin *');
  expect(preflightHandle).toContain('Access-Control-Allow-Methods "GET, POST, OPTIONS"');
  expect(preflightHandle).toContain(
    'Access-Control-Allow-Headers "Content-Type, Authorization, Git-Protocol"',
  );
  expect(preflightHandle).toContain('Access-Control-Expose-Headers "Content-Type"');
  expect(preflightHandle).toContain('respond 204');
  expect(preflightHandle).not.toContain('reverse_proxy');

  // GET/POST smart-HTTP endpoints set deferred CORS headers and proxy to GRASP.
  const smartMatcher = extractBlock(block, /@git_smart_http\s*\{/);
  expect(smartMatcher).toContain('*.git/info/refs');
  expect(smartMatcher).toContain('*.git/git-upload-pack');
  expect(smartMatcher).toContain('*.git/git-receive-pack');

  const smartHandle = extractBlock(block, /handle @git_smart_http\s*\{/);
  expect(smartHandle).toContain('defer');
  expect(smartHandle).toContain('Access-Control-Allow-Origin *');
  expect(smartHandle).toContain('Access-Control-Allow-Methods "GET, POST, OPTIONS"');
  expect(smartHandle).toContain(
    'Access-Control-Allow-Headers "Content-Type, Authorization, Git-Protocol"',
  );
  expect(smartHandle).toContain('Access-Control-Expose-Headers "Content-Type"');
  expect(smartHandle).toContain('reverse_proxy 127.0.0.1:19349');

  // Must NEVER pair Access-Control-Allow-Credentials with wildcard Access-Control-Allow-Origin.
  expect(block).not.toContain('Access-Control-Allow-Credentials');

  // Non-Git requests (e.g. WebSocket relay on /) still proxy without adding wildcard CORS.
  const fallbackHandle = extractBlock(block, /\bhandle\s*\{/);
  expect(fallbackHandle).toContain('reverse_proxy 127.0.0.1:19349');
  expect(fallbackHandle).not.toContain('Access-Control-Allow-Origin');
}

test('infra/Caddyfile enables safe smart-HTTP CORS on GRASP while keeping /metrics blocked', () => {
  const caddyfile = readFileSync(resolve(root, 'infra/Caddyfile'), 'utf8');
  const graspBlock = extractBlock(caddyfile, /http:\/\/127\.0\.0\.1:8082\s*\{/);
  assertGraspCorsBlock(graspBlock, 'infra/Caddyfile');
});

test('scripts/deploy-caddy.ts (invoked by deploy-remote.sh) enables identical safe smart-HTTP CORS on GRASP while keeping /metrics blocked', () => {
  const deployScript = readFileSync(resolve(root, 'scripts/deploy-remote.sh'), 'utf8');
  expect(deployScript).toContain('scripts/deploy-caddy.ts');

  for (const mode of ['dedicated', 'shared'] as const) {
    const rendered = renderCaddyfile({
      mode,
      site: 'napplet.soy',
      blossom: 'blossom.napplet.soy',
      grasp: 'git.napplet.soy',
    });
    const graspBlock = extractBlock(rendered, /git\.napplet\.soy\s*\{/);
    assertGraspCorsBlock(graspBlock, `deploy-caddy.ts (${mode})`);
  }
});
