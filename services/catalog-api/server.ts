import { diagnose, formatDiagnostic } from '@soytec/protocol/diagnostics';
import { CATALOG_SSR_CONTRACT_VERSION } from '@soytec/service-contracts/version';
import { adminAccessResponse, adminResponse } from '../../packages/backend/src/admin-response';
import { cliDownload } from '../../packages/backend/src/cli-download';
import { lifecycleHistoryResponse } from '../../packages/backend/src/lifecycle-history';
import { manifestResponse } from '../../packages/backend/src/manifest-response';
import { namesResponse } from '../../packages/backend/src/names-response';
import { ogResponse } from '../../packages/backend/src/og';
import { previewResponse, previewVideoResponse } from '../../packages/backend/src/previews';
import { profileMediaResponse } from '../../packages/backend/src/profile-media';
import { catalogStatus } from '../../packages/backend/src/public-catalog';
import { publicationResponse } from '../../packages/backend/src/publication-response';
import { robotsResponse, sitemapResponse } from '../../packages/backend/src/sitemap';
import { handleInternalSsrRequest } from './ssr';

const securityHeaders = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
};

function decodeSegment(raw: string): string | null {
  try {
    const decoded = decodeURIComponent(raw);
    if (!decoded || decoded.includes('/') || decoded.includes('\\') || decoded.includes('\0'))
      return null;
    return decoded;
  } catch {
    return null;
  }
}

function methodNotAllowed(allowed: string[]) {
  return Response.json(
    { error: 'Method not allowed.' },
    {
      status: 405,
      headers: { ...securityHeaders, Allow: allowed.join(', ') },
    },
  );
}

/** Operator bootstrap only; actual backend traffic goes directly over Nostr. */
function wellKnownNappletResponse(request: Request) {
  if (request.method !== 'GET' && request.method !== 'HEAD')
    return methodNotAllowed(['GET', 'HEAD']);
  const pubkey = process.env.SPACE_CVM_PUBKEY;
  if (!pubkey) {
    return Response.json(
      { error: 'Backend is not configured' },
      { status: 503, headers: securityHeaders },
    );
  }
  const body = {
    version: 1,
    backend: {
      pubkey,
      relays: (process.env.SPACE_CVM_PUBLIC_RELAYS || process.env.SPACE_CVM_RELAYS || '')
        .split(',')
        .filter(Boolean),
    },
  };
  const headers = {
    'Cache-Control': 'public, max-age=60',
    'Access-Control-Allow-Origin': '*',
    'X-Content-Type-Options': 'nosniff',
  };
  if (request.method === 'HEAD') return new Response(null, { status: 200, headers });
  return Response.json(body, { headers });
}

async function healthResponse(request: Request) {
  if (request.method !== 'GET' && request.method !== 'HEAD')
    return methodNotAllowed(['GET', 'HEAD']);
  const payload = {
    status: 'ok',
    service: 'catalog-api',
    contractVersion: CATALOG_SSR_CONTRACT_VERSION,
    catalog: await catalogStatus(),
    runtime: 'bun',
    release: process.env.SPACE_RELEASE_ID ?? 'local',
  };
  if (request.method === 'HEAD') return new Response(null, { status: 200, headers: securityHeaders });
  return Response.json(payload, { headers: securityHeaders });
}

export type CatalogApiRequestContext = {
  remoteAddress?: string | null;
};

/**
 * Standalone HTTP request router for the Catalog, Site API, OG, Previews, Admin,
 * CLI download proxy, `.well-known/napplet.json`, and private loopback `/internal/ssr/*` API.
 */
export async function handleCatalogApiRequest(
  request: Request,
  context: CatalogApiRequestContext = {},
): Promise<Response> {
  const url = new URL(request.url);
  const { pathname } = url;
  const method = request.method;

  // Private loopback SSR read API (never exposed publicly by Caddy).
  if (pathname.startsWith('/internal/ssr/')) {
    return handleInternalSsrRequest(request, context.remoteAddress);
  }

  if (pathname === '/api/health') {
    return healthResponse(request);
  }

  if (pathname === '/.well-known/napplet.json') {
    return wellKnownNappletResponse(request);
  }

  if (pathname === '/api/admin-access') {
    if (method !== 'GET') return methodNotAllowed(['GET']);
    return adminAccessResponse(request);
  }

  if (pathname === '/api/admin') {
    if (method !== 'GET' && method !== 'POST') return methodNotAllowed(['GET', 'POST']);
    return adminResponse(request);
  }

  if (pathname === '/api/names') {
    if (method !== 'GET' && method !== 'POST') return methodNotAllowed(['GET', 'POST']);
    return namesResponse(request);
  }

  if (pathname === '/api/manifest') {
    if (method !== 'GET') return methodNotAllowed(['GET']);
    return manifestResponse(request);
  }

  if (pathname === '/api/publications') {
    if (method !== 'GET') return methodNotAllowed(['GET']);
    return publicationResponse(request);
  }

  if (pathname === '/api/lifecycle-history') {
    if (method !== 'GET') return methodNotAllowed(['GET']);
    return lifecycleHistoryResponse(request);
  }

  if (pathname === '/api/profile-og') {
    if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(['GET', 'HEAD']);
    return profileMediaResponse(request, url.searchParams.get('pubkey') ?? '', 'og');
  }

  if (pathname === '/sitemap.xml') {
    if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(['GET', 'HEAD']);
    return sitemapResponse(request);
  }

  if (pathname === '/robots.txt') {
    if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(['GET', 'HEAD']);
    return robotsResponse(request);
  }

  const ogMatch = /^\/api\/og\/([^/]+)$/.exec(pathname);
  if (ogMatch) {
    if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(['GET', 'HEAD']);
    const id = decodeSegment(ogMatch[1]);
    if (!id) return Response.json({ error: 'Invalid OG identifier.' }, { status: 400, headers: securityHeaders });
    return ogResponse(id, request);
  }

  const previewVideoMatch = /^\/api\/previews\/([^/]+)\/video$/.exec(pathname);
  if (previewVideoMatch) {
    if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(['GET', 'HEAD']);
    const id = decodeSegment(previewVideoMatch[1]);
    if (!id) return Response.json({ error: 'Invalid preview identifier.' }, { status: 400, headers: securityHeaders });
    return previewVideoResponse(id, request);
  }

  const previewMatch = /^\/api\/previews\/([^/]+)$/.exec(pathname);
  if (previewMatch) {
    if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(['GET', 'HEAD']);
    const id = decodeSegment(previewMatch[1]);
    if (!id) return Response.json({ error: 'Invalid preview identifier.' }, { status: 400, headers: securityHeaders });
    return previewResponse(id, request);
  }

  const cliDownloadMatch = /^\/cli\/download\/([^/]+)\/([^/]+)$/.exec(pathname);
  if (cliDownloadMatch) {
    if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(['GET', 'HEAD']);
    const version = decodeSegment(cliDownloadMatch[1]);
    const file = decodeSegment(cliDownloadMatch[2]);
    if (!version || !file) {
      return Response.json({ error: 'Invalid download parameters.' }, { status: 400, headers: securityHeaders });
    }
    return cliDownload(request, version, file);
  }

  return Response.json({ error: 'Not found.' }, { status: 404, headers: securityHeaders });
}

export type CatalogApiServerOptions = {
  hostname?: string;
  port?: number;
};

export function startCatalogApiServer(options: CatalogApiServerOptions = {}) {
  const hostname = options.hostname ?? process.env.SPACE_CATALOG_HOST ?? '127.0.0.1';
  const port = options.port ?? Number(process.env.SPACE_CATALOG_PORT || 19350);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid SPACE_CATALOG_PORT: ${port}`);
  }
  const server = Bun.serve({
    hostname,
    port,
    maxRequestBodySize: 1024 * 1024,
    idleTimeout: 30,
    fetch(request, srv) {
      const ip = srv.requestIP(request)?.address ?? null;
      return handleCatalogApiRequest(request, { remoteAddress: ip });
    },
    error() {
      return Response.json(
        { error: 'Catalog API request failed.' },
        { status: 500, headers: securityHeaders },
      );
    },
  });
  return {
    server,
    port: server.port!,
    origin: `http://${hostname}:${server.port}`,
    close(force = true) {
      return server.stop(force);
    },
  };
}

if (import.meta.main) {
  try {
    const started = startCatalogApiServer();
    console.log(`Catalog API ready on ${started.origin} (SSR contract v${CATALOG_SSR_CONTRACT_VERSION})`);
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      process.once(signal, () => {
        void started.close(true).finally(() => process.exit(0));
      });
    }
  } catch (error) {
    console.error(formatDiagnostic(diagnose(error, 'start Catalog API server')));
    process.exitCode = 1;
  }
}
