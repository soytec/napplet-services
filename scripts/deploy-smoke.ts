export type SmokeOptions = {
  catalogUrl?: string;
  webUrl?: string;
  edgeUrl?: string;
  edgeHost?: string;
  expectedServicesRelease?: string;
  expectedWebRelease?: string;
  allowUnconfiguredCvm?: boolean;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
};

export type SmokeCheckResult = {
  name: string;
  target: string;
  ok: boolean;
  status?: number;
  detail: string;
};

export type SmokeReport = {
  ok: boolean;
  passed: number;
  failed: number;
  checks: SmokeCheckResult[];
};

const BUN_DEBUG_LEAK_PATTERNS = [
  /<!doctype\s+html/i,
  /<html\b/i,
  /bun-error/i,
  /bun\.serve/i,
  /__bunfallback/i,
  /\bat\s+\S+\s+\([^)]*\.(?:ts|js):\d+:\d+\)/i,
  /\b(?:URIError|TypeError|ReferenceError|SyntaxError):/,
  /apps\/web\/server\.ts/i,
  /services\/catalog-api\/server\.ts/i,
];

export function hasBunDebugHtmlLeak(body: string): boolean {
  return BUN_DEBUG_LEAK_PATTERNS.some((pattern) => pattern.test(body));
}

function normalizeBaseUrl(raw: string): string {
  const parsed = new URL(raw);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported smoke URL protocol "${parsed.protocol}" in "${raw}".`);
  }
  return raw.replace(/\/+$/, '');
}

function safeSnippet(body: string, limit = 160): string {
  return body.replace(/\s+/g, ' ').trim().slice(0, limit);
}

type ProbeResponse = {
  status: number;
  headers: Headers;
  text: string;
};

async function probeHttp(
  fetchImpl: typeof fetch,
  url: string,
  timeoutMs: number,
  headers: Record<string, string> = {},
): Promise<ProbeResponse> {
  const response = await fetchImpl(url, {
    method: 'GET',
    headers,
    redirect: 'manual',
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, text };
}

function parseJsonObject(body: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(body);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export async function runDeploySmoke(options: SmokeOptions): Promise<SmokeReport> {
  if (!options.catalogUrl && !options.webUrl && !options.edgeUrl) {
    throw new Error('Specify at least one target: --catalog-url, --web-url, or --edge-url.');
  }

  const timeoutMs = options.timeoutMs ?? 5000;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 100 || timeoutMs > 60_000) {
    throw new Error(`Invalid timeoutMs "${timeoutMs}". Expected 100..60000.`);
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const checks: SmokeCheckResult[] = [];

  const runCheck = async (
    name: string,
    target: string,
    fn: () => Promise<{ ok: boolean; status?: number; detail: string }>,
  ) => {
    try {
      const outcome = await fn();
      checks.push({ name, target, ...outcome });
    } catch (error) {
      checks.push({
        name,
        target,
        ok: false,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  };

  // 1. Direct catalog-api checks + loopback defense-in-depth
  if (options.catalogUrl) {
    const catalogBase = normalizeBaseUrl(options.catalogUrl);

    await runCheck('catalog:health', `${catalogBase}/api/health`, async () => {
      const res = await probeHttp(fetchImpl, `${catalogBase}/api/health`, timeoutMs);
      if (res.status !== 200) {
        return {
          ok: false,
          status: res.status,
          detail: `Expected 200, got ${res.status} (${safeSnippet(res.text)})`,
        };
      }
      const json = parseJsonObject(res.text);
      if (!json) {
        return { ok: false, status: res.status, detail: 'Response is not a JSON object.' };
      }
      const problems: string[] = [];
      if (json.status !== 'ok') problems.push(`status=${JSON.stringify(json.status)}`);
      if (json.service !== 'catalog-api') problems.push(`service=${JSON.stringify(json.service)}`);
      if (json.contractVersion !== 1) {
        problems.push(`contractVersion=${JSON.stringify(json.contractVersion)}`);
      }
      if (options.expectedServicesRelease && json.release !== options.expectedServicesRelease) {
        problems.push(
          `release=${JSON.stringify(json.release)} (expected ${JSON.stringify(options.expectedServicesRelease)})`,
        );
      }
      return problems.length === 0
        ? {
            ok: true,
            status: res.status,
            detail: `catalog-api ok (contractVersion=1, release=${String(json.release ?? 'unknown')})`,
          }
        : { ok: false, status: res.status, detail: `Invalid catalog health: ${problems.join(', ')}` };
    });

    await runCheck(
      'catalog:internal-ssr-rejects-xff',
      `${catalogBase}/internal/ssr/contract`,
      async () => {
        const res = await probeHttp(fetchImpl, `${catalogBase}/internal/ssr/contract`, timeoutMs, {
          'X-Forwarded-For': '203.0.113.10',
        });
        return res.status === 403
          ? { ok: true, status: res.status, detail: 'Spoofed X-Forwarded-For rejected with 403.' }
          : {
              ok: false,
              status: res.status,
              detail: `Expected 403 for spoofed X-Forwarded-For, got ${res.status} (${safeSnippet(res.text)})`,
            };
      },
    );

    await runCheck(
      'catalog:internal-ssr-loopback',
      `${catalogBase}/internal/ssr/contract`,
      async () => {
        const res = await probeHttp(fetchImpl, `${catalogBase}/internal/ssr/contract`, timeoutMs);
        if (res.status !== 200) {
          return {
            ok: false,
            status: res.status,
            detail: `Expected 200 on direct loopback /internal/ssr/contract, got ${res.status}`,
          };
        }
        const json = parseJsonObject(res.text);
        if (!json || json.service !== 'catalog-api' || json.contractVersion !== 1) {
          return {
            ok: false,
            status: res.status,
            detail: `Unexpected SSR contract payload: ${safeSnippet(res.text)}`,
          };
        }
        return { ok: true, status: res.status, detail: 'Direct loopback SSR contract v1 ready.' };
      },
    );
  }

  // 2. Direct stateless napplet-web checks
  if (options.webUrl) {
    const webBase = normalizeBaseUrl(options.webUrl);

    await runCheck('web:health', `${webBase}/api/health`, async () => {
      const res = await probeHttp(fetchImpl, `${webBase}/api/health`, timeoutMs);
      if (res.status !== 200) {
        return {
          ok: false,
          status: res.status,
          detail: `Expected 200, got ${res.status} (${safeSnippet(res.text)})`,
        };
      }
      const json = parseJsonObject(res.text);
      if (!json) {
        return { ok: false, status: res.status, detail: 'Response is not a JSON object.' };
      }
      const catalog =
        json.catalog !== null && typeof json.catalog === 'object'
          ? (json.catalog as Record<string, unknown>)
          : null;
      const problems: string[] = [];
      if (json.status !== 'ok') problems.push(`status=${JSON.stringify(json.status)}`);
      if (json.service !== 'napplet-web') problems.push(`service=${JSON.stringify(json.service)}`);
      if (json.stateless !== true) problems.push(`stateless=${JSON.stringify(json.stateless)}`);
      if (!catalog || catalog.status !== 'ok') {
        problems.push(`catalog.status=${JSON.stringify(catalog?.status ?? null)}`);
      }
      if (catalog?.contractVersion !== undefined && catalog.contractVersion !== 1) {
        problems.push(`catalog.contractVersion=${JSON.stringify(catalog.contractVersion)}`);
      }
      if (options.expectedWebRelease && json.release !== options.expectedWebRelease) {
        problems.push(
          `release=${JSON.stringify(json.release)} (expected ${JSON.stringify(options.expectedWebRelease)})`,
        );
      }
      return problems.length === 0
        ? {
            ok: true,
            status: res.status,
            detail: `napplet-web stateless ok (catalog=ok, release=${String(json.release ?? 'unknown')})`,
          }
        : { ok: false, status: res.status, detail: `Invalid web health: ${problems.join(', ')}` };
    });
  }

  // 3. Public / edge checks through Caddy
  if (options.edgeUrl) {
    const edgeBase = normalizeBaseUrl(options.edgeUrl);
    const edgeHeaders: Record<string, string> = options.edgeHost
      ? { Host: options.edgeHost }
      : {};

    const pageChecks: Array<[string, string]> = [
      ['edge:home', '/'],
      ['edge:studio', '/studio'],
      ['edge:studio-create', '/studio/create?source=test'],
    ];
    for (const [name, path] of pageChecks) {
      await runCheck(name, `${edgeBase}${path}`, async () => {
        const res = await probeHttp(fetchImpl, `${edgeBase}${path}`, timeoutMs, edgeHeaders);
        if (res.status !== 200) {
          return {
            ok: false,
            status: res.status,
            detail: `Expected 200 for ${path}, got ${res.status} (${safeSnippet(res.text)})`,
          };
        }
        if (res.text.trim().length === 0) {
          return { ok: false, status: res.status, detail: `Empty body returned for ${path}.` };
        }
        return { ok: true, status: res.status, detail: `200 OK (${res.text.length} bytes)` };
      });
    }

    await runCheck('edge:install-sh', `${edgeBase}/install.sh`, async () => {
      const res = await probeHttp(fetchImpl, `${edgeBase}/install.sh`, timeoutMs, edgeHeaders);
      if (res.status !== 200) {
        return {
          ok: false,
          status: res.status,
          detail: `Expected 200 for /install.sh, got ${res.status}`,
        };
      }
      if (res.text.trim().length === 0 || /^\s*<(?:!doctype|html)\b/i.test(res.text)) {
        return {
          ok: false,
          status: res.status,
          detail: 'Unexpected empty or HTML response for /install.sh.',
        };
      }
      return { ok: true, status: res.status, detail: `200 OK (${res.text.length} bytes)` };
    });

    await runCheck('edge:api-health', `${edgeBase}/api/health`, async () => {
      const res = await probeHttp(fetchImpl, `${edgeBase}/api/health`, timeoutMs, edgeHeaders);
      if (res.status !== 200) {
        return { ok: false, status: res.status, detail: `Expected 200, got ${res.status}` };
      }
      const json = parseJsonObject(res.text);
      if (!json || json.status !== 'ok' || json.service !== 'catalog-api' || json.contractVersion !== 1) {
        return {
          ok: false,
          status: res.status,
          detail: `Edge /api/health did not route to healthy catalog-api: ${safeSnippet(res.text)}`,
        };
      }
      return { ok: true, status: res.status, detail: 'Edge /api/health routed to catalog-api v1.' };
    });

    await runCheck('edge:well-known', `${edgeBase}/.well-known/napplet.json`, async () => {
      const res = await probeHttp(
        fetchImpl,
        `${edgeBase}/.well-known/napplet.json`,
        timeoutMs,
        edgeHeaders,
      );
      if (res.status === 503 && options.allowUnconfiguredCvm) {
        return {
          ok: true,
          status: res.status,
          detail: '503 accepted (--allow-unconfigured-cvm).',
        };
      }
      if (res.status !== 200) {
        return {
          ok: false,
          status: res.status,
          detail: `Expected 200 for /.well-known/napplet.json, got ${res.status}`,
        };
      }
      const json = parseJsonObject(res.text);
      if (!json || json.version !== 1) {
        return {
          ok: false,
          status: res.status,
          detail: `Unexpected /.well-known/napplet.json body: ${safeSnippet(res.text)}`,
        };
      }
      return { ok: true, status: res.status, detail: '200 OK (version=1)' };
    });

    for (const [name, path] of [
      ['edge:sitemap', '/sitemap.xml'],
      ['edge:robots', '/robots.txt'],
    ] as const) {
      await runCheck(name, `${edgeBase}${path}`, async () => {
        const res = await probeHttp(fetchImpl, `${edgeBase}${path}`, timeoutMs, edgeHeaders);
        if (res.status !== 200 || res.text.trim().length === 0) {
          return {
            ok: false,
            status: res.status,
            detail: `Expected non-empty 200 for ${path}, got ${res.status}`,
          };
        }
        return { ok: true, status: res.status, detail: `200 OK (${res.text.length} bytes)` };
      });
    }

    await runCheck('edge:api-admin-protected', `${edgeBase}/api/admin`, async () => {
      const res = await probeHttp(fetchImpl, `${edgeBase}/api/admin`, timeoutMs, edgeHeaders);
      return res.status === 401
        ? { ok: true, status: res.status, detail: '401 Unauthorized (protected).' }
        : {
            ok: false,
            status: res.status,
            detail: `Expected 401 on /api/admin, got ${res.status}`,
          };
    });

    for (const endpoint of ['media', 'resources', 'relay-read'] as const) {
      await runCheck(`edge:removed-proxy-${endpoint}`, `${edgeBase}/api/${endpoint}`, async () => {
        const res = await probeHttp(
          fetchImpl,
          `${edgeBase}/api/${endpoint}`,
          timeoutMs,
          edgeHeaders,
        );
        return res.status === 404
          ? { ok: true, status: res.status, detail: '404 Not Found (removed proxy stays closed).' }
          : {
              ok: false,
              status: res.status,
              detail: `Expected 404 for removed proxy /api/${endpoint}, got ${res.status}`,
            };
      });
    }

    await runCheck(
      'edge:internal-ssr-blocked',
      `${edgeBase}/internal/ssr/contract`,
      async () => {
        const res = await probeHttp(
          fetchImpl,
          `${edgeBase}/internal/ssr/contract`,
          timeoutMs,
          edgeHeaders,
        );
        return res.status === 404
          ? { ok: true, status: res.status, detail: '404 Not Found (edge blocks /internal/*).' }
          : {
              ok: false,
              status: res.status,
              detail: `SECURITY FAILURE: expected 404 for public /internal/ssr/contract, got ${res.status}`,
            };
      },
    );

    await runCheck('edge:malformed-nul-byte', `${edgeBase}/%00`, async () => {
      const res = await probeHttp(fetchImpl, `${edgeBase}/%00`, timeoutMs, edgeHeaders);
      if (res.status !== 400) {
        return {
          ok: false,
          status: res.status,
          detail: `Expected 400 for malformed /%00, got ${res.status}`,
        };
      }
      if (hasBunDebugHtmlLeak(res.text)) {
        return {
          ok: false,
          status: res.status,
          detail: `Malformed /%00 leaked Bun/HTML debug output: ${safeSnippet(res.text)}`,
        };
      }
      return { ok: true, status: res.status, detail: '400 Bad Request with zero Bun debug HTML leak.' };
    });
  }

  const passed = checks.filter((c) => c.ok).length;
  const failed = checks.length - passed;
  return { ok: failed === 0, passed, failed, checks };
}

function parseCliArgs(argv: string[]): SmokeOptions & { json: boolean } {
  const options: SmokeOptions & { json: boolean } = { json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      i += 1;
      return argv[i];
    };
    switch (arg) {
      case '--catalog-url':
        options.catalogUrl = next();
        break;
      case '--web-url':
        options.webUrl = next();
        break;
      case '--edge-url':
        options.edgeUrl = next();
        break;
      case '--edge-host':
        options.edgeHost = next();
        break;
      case '--expected-services-release':
        options.expectedServicesRelease = next();
        break;
      case '--expected-web-release':
        options.expectedWebRelease = next();
        break;
      case '--allow-unconfigured-cvm':
        options.allowUnconfiguredCvm = true;
        break;
      case '--timeout-ms': {
        const value = next();
        if (!/^\d+$/.test(value)) throw new Error('--timeout-ms requires a positive integer.');
        options.timeoutMs = Number(value);
        break;
      }
      case '--json':
        options.json = true;
        break;
      case '--help':
      case '-h':
        console.log(
          [
            'Usage: bun scripts/deploy-smoke.ts [options]',
            '',
            'Options:',
            '  --catalog-url <url>                 Direct catalog-api loopback URL',
            '  --web-url <url>                     Direct stateless napplet-web loopback URL',
            '  --edge-url <url>                    Public/edge Caddy URL',
            '  --edge-host <hostname>              Optional Host header for edge probes',
            '  --expected-services-release <id>    Require matching release in catalog-api health',
            '  --expected-web-release <id>         Require matching release in napplet-web health',
            '  --allow-unconfigured-cvm            Accept 503 on /.well-known/napplet.json',
            '  --timeout-ms <ms>                   Per-request timeout (default: 5000)',
            '  --json                              Emit JSON report',
          ].join('\n'),
        );
        process.exit(0);
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

if (import.meta.main) {
  try {
    const { json, ...options } = parseCliArgs(process.argv.slice(2));
    const report = await runDeploySmoke(options);
    if (json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      for (const check of report.checks) {
        const mark = check.ok ? 'PASS' : 'FAIL';
        const statusPart = check.status !== undefined ? ` [${check.status}]` : '';
        console.log(`${mark} ${check.name}${statusPart}: ${check.detail}`);
      }
      console.log(`Smoke summary: ${report.passed}/${report.checks.length} passed.`);
    }
    process.exit(report.ok ? 0 : 1);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }
}
