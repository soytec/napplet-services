import { z } from 'zod';
import { gallerySearchSchema } from '@soytec/protocol';
import {
  browseGallerySchema,
  clientPolicySchema,
  creatorNameAliasSchema,
  discoveredNappletSchema,
  lookupSchema,
  nappletCardSchema,
  nappletResolutionSchema,
  profilePageSchema,
  type BrowseGalleryResult,
  type ClientPolicy,
  type CreatorNameAlias,
  type DiscoveredNappletResult,
  type Lookup,
  type NappletCard,
  type NappletResolution,
  type ProfilePageResult,
} from './catalog.ts';
import { publicNappletSchema, type PublicNapplet } from './public-model.ts';
import {
  sourceInput,
  sourceReadmeSchema,
  sourceViewSchema,
  type SourceInput,
  type SourceReadme,
  type SourceView,
} from './source.ts';
import {
  assertCompatibleContractVersion,
  CATALOG_SSR_CONTRACT_VERSION,
  CONTRACT_VERSION_HEADER,
  contractHandshakeSchema,
  type ContractHandshake,
} from './version.ts';

const hex = z.string().regex(/^[a-f0-9]{64}$/);
const permalinkPattern = /^[a-z0-9-]{1,56}-[0-9a-f]{12,64}$/;

/** Private loopback SSR read API endpoints exposed by `napplet-services` Catalog API. */
export const CATALOG_SSR_ROUTES = {
  contract: '/internal/ssr/contract',
  browseGallery: '/internal/ssr/browse-gallery',
  gallery: '/internal/ssr/gallery',
  featured: '/internal/ssr/featured',
  napplet: '/internal/ssr/napplet',
  discoveredNapplet: '/internal/ssr/discovered-napplet',
  publication: '/internal/ssr/publication',
  publicationLink: '/internal/ssr/publication-link',
  creatorNames: '/internal/ssr/creator-names',
  source: '/internal/ssr/source',
  readme: '/internal/ssr/readme',
  profile: '/internal/ssr/profile',
  clientPolicy: '/internal/ssr/client-policy',
} as const;

export const ssrPublicationInputSchema = z.object({
  permalink: z.string().max(121),
});

export const ssrPublicationLinkInputSchema = z.object({
  naddr: z.string().max(4096),
});

export const ssrCreatorNamesInputSchema = z.object({
  creator: z.string().regex(/^@[a-z0-9-]{1,32}$/),
});

export const ssrReadmeInputSchema = z.object({
  revision: hex,
});

export const ssrProfileInputSchema = z.object({
  pubkey: z.string().max(100),
  page: z.number().int().min(1).max(10000).default(1),
  all: z.boolean().default(false),
});

export const ssrBrowseGalleryResponseSchema = browseGallerySchema;
export const ssrGalleryResponseSchema = z.object({ entries: z.array(nappletCardSchema) });
export const ssrFeaturedResponseSchema = z.object({ entries: z.array(publicNappletSchema) });
export const ssrNappletResponseSchema = z.object({ napplet: nappletResolutionSchema.nullable() });
export const ssrDiscoveredNappletResponseSchema = discoveredNappletSchema;
export const ssrPublicationResponseSchema = z.object({
  napplet: nappletResolutionSchema.nullable(),
});
export const ssrPublicationLinkResponseSchema = z.object({
  permalink: z.string().regex(permalinkPattern).nullable(),
});
export const ssrCreatorNamesResponseSchema = z.object({
  aliases: z.array(creatorNameAliasSchema),
});
export const ssrSourceResponseSchema = z.object({ source: sourceViewSchema.nullable() });
export const ssrReadmeResponseSchema = z.object({ readme: sourceReadmeSchema.nullable() });
export const ssrProfileResponseSchema = z.object({ page: profilePageSchema.nullable() });
export const ssrClientPolicyResponseSchema = clientPolicySchema;

export class CatalogReadError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code: string = 'CATALOG_READ_ERROR',
  ) {
    super(message);
    this.name = 'CatalogReadError';
  }
}

export type CatalogReadClientOptions = {
  /** Base URL for the private loopback Catalog API (default `http://127.0.0.1:19350`). */
  baseUrl?: string;
  /** Optional custom fetch implementation (useful for tests or custom transports). */
  fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  /** Allow non-loopback URLs (default false; private SSR reads should stay on loopback). */
  allowNonLoopback?: boolean;
  /** Request timeout in milliseconds (default 10000). */
  timeoutMs?: number;
};

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

function validateBaseUrl(baseUrl: string, allowNonLoopback: boolean) {
  const url = new URL(baseUrl);
  if (url.username || url.password || url.search || url.hash) {
    throw new CatalogReadError('Catalog SSR baseUrl must not include credentials, query, or hash.', 400, 'INVALID_BASE_URL');
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new CatalogReadError('Catalog SSR baseUrl must use http: or https:.', 400, 'INVALID_BASE_URL');
  }
  if (!allowNonLoopback && !LOOPBACK_HOSTS.has(url.hostname)) {
    throw new CatalogReadError(
      `Catalog SSR read API is restricted to loopback hosts (got "${url.hostname}").`,
      400,
      'NON_LOOPBACK_ORIGIN',
    );
  }
  return url.origin;
}

export type CatalogReadClient = {
  readonly baseUrl: string;
  readonly contractVersion: typeof CATALOG_SSR_CONTRACT_VERSION;
  handshake(signal?: AbortSignal): Promise<ContractHandshake>;
  browseGallery(
    search?: Partial<z.input<typeof gallerySearchSchema>>,
    signal?: AbortSignal,
  ): Promise<BrowseGalleryResult>;
  gallery(
    search?: Partial<z.input<typeof gallerySearchSchema>>,
    signal?: AbortSignal,
  ): Promise<NappletCard[]>;
  featured(signal?: AbortSignal): Promise<PublicNapplet[]>;
  napplet(input: Lookup, signal?: AbortSignal): Promise<NappletResolution | null>;
  discoveredNapplet(input: Lookup, signal?: AbortSignal): Promise<DiscoveredNappletResult>;
  publication(permalink: string, signal?: AbortSignal): Promise<NappletResolution | null>;
  publicationLink(naddr: string, signal?: AbortSignal): Promise<string | null>;
  creatorNames(creator: string, signal?: AbortSignal): Promise<CreatorNameAlias[]>;
  source(input: z.input<typeof sourceInput>, signal?: AbortSignal): Promise<SourceView | null>;
  readme(revision: string, signal?: AbortSignal): Promise<SourceReadme | null>;
  profile(
    input: z.input<typeof ssrProfileInputSchema>,
    signal?: AbortSignal,
  ): Promise<ProfilePageResult | null>;
  clientPolicy(signal?: AbortSignal): Promise<ClientPolicy>;
};

export function createCatalogReadClient(options: CatalogReadClientOptions = {}): CatalogReadClient {
  const origin = validateBaseUrl(
    options.baseUrl ?? 'http://127.0.0.1:19350',
    options.allowNonLoopback ?? false,
  );
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 10000;

  async function requestJson<T>(
    path: string,
    schema: z.ZodType<T>,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    const requestSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs);
    const headers = new Headers({
      Accept: 'application/json',
      [CONTRACT_VERSION_HEADER]: String(CATALOG_SSR_CONTRACT_VERSION),
    });
    const init: RequestInit = {
      method: body === undefined ? 'GET' : 'POST',
      headers,
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      signal: requestSignal,
    };
    if (body !== undefined) {
      headers.set('Content-Type', 'application/json');
      init.body = JSON.stringify(body);
    }
    const response = await fetchImpl(`${origin}${path}`, init);
    const serverVersion = response.headers.get(CONTRACT_VERSION_HEADER);
    if (serverVersion !== null) {
      const parsed = Number(serverVersion);
      if (!Number.isSafeInteger(parsed) || parsed !== CATALOG_SSR_CONTRACT_VERSION) {
        throw new CatalogReadError(
          `Catalog SSR contract version mismatch: client expects v${CATALOG_SSR_CONTRACT_VERSION}, server returned "${serverVersion}".`,
          426,
          'CONTRACT_VERSION_MISMATCH',
        );
      }
    }
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      const message =
        payload && typeof payload === 'object' && typeof (payload as { error?: unknown }).error === 'string'
          ? (payload as { error: string }).error
          : `Catalog SSR request to ${path} failed (${response.status}).`;
      const code =
        payload && typeof payload === 'object' && typeof (payload as { code?: unknown }).code === 'string'
          ? (payload as { code: string }).code
          : response.status === 426
            ? 'CONTRACT_VERSION_MISMATCH'
            : 'CATALOG_READ_ERROR';
      throw new CatalogReadError(message, response.status, code);
    }
    return schema.parse(payload);
  }

  return {
    baseUrl: origin,
    contractVersion: CATALOG_SSR_CONTRACT_VERSION,
    async handshake(signal) {
      const handshake = await requestJson(
        CATALOG_SSR_ROUTES.contract,
        contractHandshakeSchema,
        undefined,
        signal,
      );
      return assertCompatibleContractVersion(handshake, CATALOG_SSR_CONTRACT_VERSION);
    },
    browseGallery(search = {}, signal) {
      return requestJson(
        CATALOG_SSR_ROUTES.browseGallery,
        ssrBrowseGalleryResponseSchema,
        gallerySearchSchema.parse({ tag: '', q: '', sort: 'curated', ...search }),
        signal,
      );
    },
    async gallery(search = {}, signal) {
      const result = await requestJson(
        CATALOG_SSR_ROUTES.gallery,
        ssrGalleryResponseSchema,
        gallerySearchSchema.parse({ tag: '', q: '', sort: 'curated', ...search }),
        signal,
      );
      return result.entries;
    },
    async featured(signal) {
      const result = await requestJson(
        CATALOG_SSR_ROUTES.featured,
        ssrFeaturedResponseSchema,
        undefined,
        signal,
      );
      return result.entries;
    },
    async napplet(input, signal) {
      const result = await requestJson(
        CATALOG_SSR_ROUTES.napplet,
        ssrNappletResponseSchema,
        lookupSchema.parse(input),
        signal,
      );
      return result.napplet;
    },
    discoveredNapplet(input, signal) {
      return requestJson(
        CATALOG_SSR_ROUTES.discoveredNapplet,
        ssrDiscoveredNappletResponseSchema,
        lookupSchema.parse(input),
        signal,
      );
    },
    async publication(permalink, signal) {
      const result = await requestJson(
        CATALOG_SSR_ROUTES.publication,
        ssrPublicationResponseSchema,
        ssrPublicationInputSchema.parse({ permalink }),
        signal,
      );
      return result.napplet;
    },
    async publicationLink(naddr, signal) {
      const result = await requestJson(
        CATALOG_SSR_ROUTES.publicationLink,
        ssrPublicationLinkResponseSchema,
        ssrPublicationLinkInputSchema.parse({ naddr }),
        signal,
      );
      return result.permalink;
    },
    async creatorNames(creator, signal) {
      const result = await requestJson(
        CATALOG_SSR_ROUTES.creatorNames,
        ssrCreatorNamesResponseSchema,
        ssrCreatorNamesInputSchema.parse({ creator }),
        signal,
      );
      return result.aliases;
    },
    async source(input, signal) {
      const result = await requestJson(
        CATALOG_SSR_ROUTES.source,
        ssrSourceResponseSchema,
        sourceInput.parse(input) as SourceInput,
        signal,
      );
      return result.source;
    },
    async readme(revision, signal) {
      const result = await requestJson(
        CATALOG_SSR_ROUTES.readme,
        ssrReadmeResponseSchema,
        ssrReadmeInputSchema.parse({ revision }),
        signal,
      );
      return result.readme;
    },
    async profile(input, signal) {
      const result = await requestJson(
        CATALOG_SSR_ROUTES.profile,
        ssrProfileResponseSchema,
        ssrProfileInputSchema.parse(input),
        signal,
      );
      return result.page;
    },
    clientPolicy(signal) {
      return requestJson(
        CATALOG_SSR_ROUTES.clientPolicy,
        ssrClientPolicyResponseSchema,
        undefined,
        signal,
      );
    },
  };
}
