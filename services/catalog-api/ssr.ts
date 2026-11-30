import { z } from 'zod';
import { decodeAddress, gallerySearchSchema, identityAddress } from '@soytec/protocol';
import { discoveryTarget } from '@soytec/protocol/discovery';
import {
  CATALOG_SSR_CONTRACT_VERSION,
  CATALOG_SSR_ROUTES,
  CONTRACT_VERSION_HEADER,
  SERVICE_CONTRACTS_VERSION,
  ssrCreatorNamesInputSchema,
  ssrProfileInputSchema,
  ssrPublicationInputSchema,
  ssrPublicationLinkInputSchema,
  ssrReadmeInputSchema,
} from '@soytec/service-contracts';
import { lookupSchema, type Lookup } from '@soytec/service-contracts/catalog';
import { sourceInput } from '@soytec/service-contracts/source';
import { readBytes } from '@soytec/runtime/bytes';
import { gallery, resolveNapplet } from '../../packages/backend/src/catalog';
import { browserRelayDefaults } from '../../packages/backend/src/client-network';
import { DiscoveryQueue } from '../../packages/backend/src/discovery-queue';
import { featuredGallery } from '../../packages/backend/src/featured';
import { browseGallery } from '../../packages/backend/src/gallery';
import { newerManifest } from '../../packages/backend/src/index-store';
import { indexedLookup, indexStore } from '../../packages/backend/src/indexed-catalog';
import { visibleAlias } from '../../packages/backend/src/names-response';
import { profilePage, profileRelays } from '../../packages/backend/src/profiles';
import { catalogStatus, resolvePublicNapplet } from '../../packages/backend/src/public-catalog';
import { withPublicationLink } from '../../packages/backend/src/publication-link';
import { siteOrigin } from '../../packages/backend/src/site-origin';
import { sourceBrowser } from '../../packages/backend/src/source';
import { CommunityError, communityStore } from '../../packages/community/src/store';
import { readPolicy } from '../../packages/moderation/src/policy';

const SSR_MAX_BODY_BYTES = 64 * 1024;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const FORWARDED_HEADERS = [
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-real-ip',
  'via',
  'forwarded',
];

const ssrHeaders = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  [CONTRACT_VERSION_HEADER]: String(CATALOG_SSR_CONTRACT_VERSION),
};

const ssrJson = (value: unknown, status = 200) =>
  Response.json(value, { status, headers: ssrHeaders });

function isLoopbackAddress(address: string | null | undefined) {
  // Undefined is permitted only for direct in-process handler calls without a socket.
  // Live HTTP sockets passing null or empty strings fail closed.
  if (address === undefined) return true;
  if (!address) return false;
  return (
    address === '127.0.0.1' ||
    address === '::1' ||
    address === '::ffff:127.0.0.1'
  );
}

function assertLoopbackRequest(request: Request, remoteAddress?: string | null) {
  if (!isLoopbackAddress(remoteAddress)) {
    return ssrJson(
      { error: 'Internal SSR API is restricted to loopback callers.', code: 'LOOPBACK_ONLY' },
      403,
    );
  }
  for (const header of FORWARDED_HEADERS) {
    if (request.headers.has(header)) {
      return ssrJson(
        { error: 'Internal SSR API rejects proxied requests.', code: 'LOOPBACK_ONLY' },
        403,
      );
    }
  }
  const url = new URL(request.url);
  if (!LOOPBACK_HOSTS.has(url.hostname)) {
    return ssrJson(
      { error: 'Internal SSR API requires a loopback request host.', code: 'LOOPBACK_ONLY' },
      403,
    );
  }
  const hostHeader = request.headers.get('host');
  if (hostHeader !== null) {
    const trimmed = hostHeader.trim();
    if (!trimmed || /[\s/@\\?#]/.test(trimmed)) {
      return ssrJson({ error: 'Invalid Host header.', code: 'LOOPBACK_ONLY' }, 403);
    }
    try {
      const parsed = new URL(`http://${trimmed}`);
      if (
        parsed.username ||
        parsed.password ||
        parsed.pathname !== '/' ||
        parsed.search ||
        parsed.hash ||
        !LOOPBACK_HOSTS.has(parsed.hostname)
      ) {
        return ssrJson(
          { error: 'Internal SSR API requires a loopback Host header.', code: 'LOOPBACK_ONLY' },
          403,
        );
      }
    } catch {
      return ssrJson({ error: 'Invalid Host header.', code: 'LOOPBACK_ONLY' }, 403);
    }
  }
  return null;
}

class SsrPayloadTooLargeError extends Error {
  constructor() {
    super('SSR request body exceeds limit.');
  }
}

async function readJsonBody(request: Request): Promise<unknown> {
  if (!request.body) return {};
  const contentLength = request.headers.get('content-length');
  if (contentLength && Number(contentLength) > SSR_MAX_BODY_BYTES) {
    throw new SsrPayloadTooLargeError();
  }
  let bytes: Uint8Array;
  try {
    bytes = await readBytes(new Response(request.body), SSR_MAX_BODY_BYTES);
  } catch (error) {
    if (error instanceof Error && error.message === 'too-large') {
      throw new SsrPayloadTooLargeError();
    }
    throw error;
  }
  if (!bytes.length) return {};
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}

export async function lookupNapplet(data: Lookup) {
  if (data.type === 'named' && data.creator !== '@space-lab') {
    if (!process.env.SPACE_COMMUNITY_DIR) return null;
    const alias = communityStore().lookup(data.creator.replace(/^@/, ''), data.slug);
    if (!alias || !data.creator.startsWith('@') || !visibleAlias(alias)) return null;
    data = { type: 'address', naddr: alias.naddr };
  }
  let napplet = (await resolveNapplet(data)) as
    | Awaited<ReturnType<typeof resolveNapplet>>
    | Awaited<ReturnType<typeof resolvePublicNapplet>>;
  const remote = await resolvePublicNapplet(data);
  if (
    !napplet ||
    ('current' in napplet && remote && newerManifest(remote.manifest, napplet.current))
  )
    napplet = remote;
  if (data.type === 'named' && napplet && 'current' in napplet) {
    const indexed = await indexedLookup({ type: 'address', naddr: napplet.naddr });
    const latestRemote = await resolvePublicNapplet({ type: 'address', naddr: napplet.naddr });
    if (
      indexed.known ||
      indexStore()?.removed(napplet.current) ||
      (latestRemote && newerManifest(latestRemote.manifest, napplet.current))
    )
      if (!latestRemote || latestRemote.revisionId !== napplet.current.id) napplet = latestRemote;
  }
  return napplet
    ? {
        ...napplet,
        permalink: data.type === 'snapshot' ? undefined : withPublicationLink(napplet).permalink,
        relays: 'relays' in napplet ? napplet.relays : (await catalogStatus()).relays,
        siteOrigin: siteOrigin(),
      }
    : null;
}

export async function discoverNapplet(data: Lookup) {
  let napplet = await lookupNapplet(data);
  const result = (state: string | null, message?: string) => ({
    napplet,
    discovery: state,
    ...(message !== undefined ? { message } : {}),
  });
  if (data.type === 'named') return result(null);
  if (!process.env.SPACE_INDEX_DIR) {
    if (napplet) return result(null);
    try {
      discoveryTarget(data.type === 'address' ? data.naddr : data.id);
      return result('searching');
    } catch {
      return result(null);
    }
  }
  let target;
  try {
    target = discoveryTarget(data.type === 'address' ? data.naddr : data.id);
  } catch {
    return result(null);
  }
  const queue = new DiscoveryQueue(process.env.SPACE_INDEX_DIR);
  try {
    const previous = queue.get(target.key);
    if (napplet && (!previous || !['queued', 'searching'].includes(previous.state)))
      return result(null);
    const known =
      target.type === 'snapshot'
        ? indexStore()?.revision(target.id)
        : indexStore()?.row(target.key);
    if (!napplet && known) return result(null);
    let job = previous;
    if (!napplet)
      try {
        job = queue.request(data.type === 'address' ? data.naddr : data.id);
      } catch (error) {
        return result(
          'failed',
          error instanceof Error ? error.message : 'Discovery is unavailable',
        );
      }
    const deadline = Date.now() + 5500;
    while (job && ['queued', 'searching'].includes(job.state) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 150));
      napplet = await lookupNapplet(data);
      job = queue.get(target.key);
      if (
        napplet &&
        'availability' in napplet &&
        napplet.availability === 'ready' &&
        napplet.preview
      )
        break;
    }
    return result(job?.state ?? 'failed');
  } finally {
    queue.close();
  }
}

export async function readClientPolicy() {
  const policy = readPolicy();
  const relays = await profileRelays();
  return {
    siteOrigin: siteOrigin(),
    ...(process.env.SPACE_CVM_PUBKEY
      ? {
          backend: {
            pubkey: process.env.SPACE_CVM_PUBKEY,
            relays: (process.env.SPACE_CVM_PUBLIC_RELAYS || process.env.SPACE_CVM_RELAYS || '')
              .split(',')
              .filter(Boolean),
          },
        }
      : {}),
    relays: browserRelayDefaults(relays, process.env.SPACE_INDEX_HINTS),
    blossom: [
      process.env.SPACE_INDEX_LOCAL_BLOSSOM ||
        process.env.SPACE_BLOSSOM_ORIGIN ||
        'https://blossom.napplet.soy',
    ],
    rules: policy.rules.map(({ type, target }) => ({ type, target })),
    featured: policy.featured.map(({ type, target }) => ({ type, target })),
  };
}

export async function handleInternalSsrRequest(
  request: Request,
  remoteAddress?: string | null,
): Promise<Response> {
  const blocked = assertLoopbackRequest(request, remoteAddress);
  if (blocked) return blocked;

  const requestedVersion = request.headers.get(CONTRACT_VERSION_HEADER);
  if (
    requestedVersion !== null &&
    requestedVersion !== String(CATALOG_SSR_CONTRACT_VERSION)
  ) {
    return ssrJson(
      {
        error: `Unsupported Catalog SSR contract version "${requestedVersion}". Expected v${CATALOG_SSR_CONTRACT_VERSION}.`,
        code: 'CONTRACT_VERSION_MISMATCH',
        supportedVersion: CATALOG_SSR_CONTRACT_VERSION,
      },
      426,
    );
  }

  const { pathname } = new URL(request.url);
  const method = request.method;

  try {
    if (pathname === CATALOG_SSR_ROUTES.contract) {
      if (method !== 'GET') return ssrJson({ error: 'Method not allowed.' }, 405);
      return ssrJson({
        service: 'catalog-api',
        contractVersion: CATALOG_SSR_CONTRACT_VERSION,
        minSupportedVersion: CATALOG_SSR_CONTRACT_VERSION,
        packageVersion: SERVICE_CONTRACTS_VERSION,
        release: process.env.SPACE_RELEASE_ID ?? 'local',
        capabilities: [
          'browse-gallery',
          'gallery',
          'featured',
          'napplet',
          'discovered-napplet',
          'publication',
          'publication-link',
          'creator-names',
          'source',
          'readme',
          'profile',
          'client-policy',
        ],
      });
    }

    if (pathname === CATALOG_SSR_ROUTES.featured) {
      if (method !== 'GET') return ssrJson({ error: 'Method not allowed.' }, 405);
      return ssrJson({ entries: await featuredGallery() });
    }

    if (pathname === CATALOG_SSR_ROUTES.clientPolicy) {
      if (method !== 'GET') return ssrJson({ error: 'Method not allowed.' }, 405);
      return ssrJson(await readClientPolicy());
    }

    if (pathname === CATALOG_SSR_ROUTES.browseGallery) {
      if (method !== 'POST') return ssrJson({ error: 'Method not allowed.' }, 405);
      const search = gallerySearchSchema.parse(await readJsonBody(request));
      return ssrJson(await browseGallery(search));
    }

    if (pathname === CATALOG_SSR_ROUTES.gallery) {
      if (method !== 'POST') return ssrJson({ error: 'Method not allowed.' }, 405);
      const search = gallerySearchSchema.parse(await readJsonBody(request));
      return ssrJson({ entries: await gallery(search) });
    }

    if (pathname === CATALOG_SSR_ROUTES.napplet) {
      if (method !== 'POST') return ssrJson({ error: 'Method not allowed.' }, 405);
      const input = lookupSchema.parse(await readJsonBody(request));
      return ssrJson({ napplet: await lookupNapplet(input) });
    }

    if (pathname === CATALOG_SSR_ROUTES.discoveredNapplet) {
      if (method !== 'POST') return ssrJson({ error: 'Method not allowed.' }, 405);
      const input = lookupSchema.parse(await readJsonBody(request));
      return ssrJson(await discoverNapplet(input));
    }

    if (pathname === CATALOG_SSR_ROUTES.publication) {
      if (method !== 'POST') return ssrJson({ error: 'Method not allowed.' }, 405);
      const { permalink } = ssrPublicationInputSchema.parse(await readJsonBody(request));
      if (!process.env.SPACE_COMMUNITY_DIR || !/^[a-z0-9-]{1,56}-[0-9a-f]{12,64}$/.test(permalink))
        return ssrJson({ napplet: null });
      const naddr = communityStore().publicationAddress(permalink);
      return ssrJson({ napplet: naddr ? await lookupNapplet({ type: 'address', naddr }) : null });
    }

    if (pathname === CATALOG_SSR_ROUTES.publicationLink) {
      if (method !== 'POST') return ssrJson({ error: 'Method not allowed.' }, 405);
      const { naddr } = ssrPublicationLinkInputSchema.parse(await readJsonBody(request));
      let address: string;
      try {
        address = identityAddress(decodeAddress(naddr));
      } catch {
        return ssrJson({ error: 'Invalid napplet address.', code: 'INVALID_REQUEST' }, 400);
      }
      if (!process.env.SPACE_COMMUNITY_DIR) return ssrJson({ permalink: null });
      const known = communityStore().publicationLink(address);
      if (known) return ssrJson({ permalink: known });
      const listing = await lookupNapplet({ type: 'address', naddr });
      return ssrJson({ permalink: listing?.permalink ?? null });
    }

    if (pathname === CATALOG_SSR_ROUTES.creatorNames) {
      if (method !== 'POST') return ssrJson({ error: 'Method not allowed.' }, 405);
      const { creator } = ssrCreatorNamesInputSchema.parse(await readJsonBody(request));
      if (creator === '@space-lab') {
        const aliases = (await gallery({ q: '', tag: '', sort: 'new' })).map((n) => ({
          handle: 'space-lab',
          slug: n.slug,
          pubkey: n.pubkey,
          naddr: n.naddr,
        }));
        return ssrJson({ aliases });
      }
      const aliases = process.env.SPACE_COMMUNITY_DIR
        ? communityStore().creator(creator.slice(1)).filter(visibleAlias)
        : [];
      return ssrJson({ aliases });
    }

    if (pathname === CATALOG_SSR_ROUTES.source) {
      if (method !== 'POST') return ssrJson({ error: 'Method not allowed.' }, 405);
      const input = sourceInput.parse(await readJsonBody(request));
      return ssrJson({ source: await sourceBrowser.view(input) });
    }

    if (pathname === CATALOG_SSR_ROUTES.readme) {
      if (method !== 'POST') return ssrJson({ error: 'Method not allowed.' }, 405);
      const { revision } = ssrReadmeInputSchema.parse(await readJsonBody(request));
      return ssrJson({ readme: await sourceBrowser.readme(revision) });
    }

    if (pathname === CATALOG_SSR_ROUTES.profile) {
      if (method !== 'POST') return ssrJson({ error: 'Method not allowed.' }, 405);
      const input = ssrProfileInputSchema.parse(await readJsonBody(request));
      try {
        return ssrJson({ page: await profilePage(input) });
      } catch (error) {
        if (error instanceof CommunityError && error.status === 404) return ssrJson({ page: null });
        throw error;
      }
    }

    return ssrJson({ error: 'Internal SSR endpoint not found.', code: 'NOT_FOUND' }, 404);
  } catch (error) {
    if (error instanceof z.ZodError) {
      return ssrJson({ error: 'Invalid SSR request parameters.', code: 'INVALID_REQUEST' }, 400);
    }
    if (error instanceof SyntaxError) {
      return ssrJson({ error: 'Malformed JSON request body.', code: 'INVALID_JSON' }, 400);
    }
    if (error instanceof SsrPayloadTooLargeError) {
      return ssrJson({ error: error.message, code: 'PAYLOAD_TOO_LARGE' }, 413);
    }
    if (error instanceof CommunityError) {
      return ssrJson({ error: error.message, code: 'COMMUNITY_ERROR' }, error.status);
    }
    return ssrJson({ error: 'Internal SSR read failed.', code: 'SSR_INTERNAL_ERROR' }, 500);
  }
}
