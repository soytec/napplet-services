import { z } from 'zod';
import { eventSchema, MAX_READ_ARTIFACT_BYTES } from '@soytec/protocol';
import { publicNappletSchema } from './public-model.ts';
import { ruleTypes } from './moderation.ts';

const hex = z.string().regex(/^[a-f0-9]{64}$/);
const permalinkPattern = /^[a-z0-9-]{1,56}-[0-9a-f]{12,64}$/;

export const nappletSchema = z.object({
  slug: z.string().max(256),
  title: z.string().max(160),
  topics: z.array(z.string().max(256)).max(32),
  color: z.string().max(64),
  description: z.string().max(1000),
  instructions: z.string().max(2000),
  handle: z.string().max(64),
  creator: z.string().max(160),
  identifier: z.string().max(256),
  pubkey: hex,
  naddr: z.string().max(4096),
  artifactHash: hex,
  bytes: z.number().int().min(0).max(MAX_READ_ARTIFACT_BYTES),
  current: eventSchema,
  snapshot: eventSchema,
  license: z.string().max(128),
  fixture: z.boolean(),
  archetypes: z.array(z.string().max(256)).max(256).optional(),
  relays: z.array(z.string().max(256)).max(8).optional(),
  permalink: z.string().regex(permalinkPattern).optional(),
});

export type Napplet = z.infer<typeof nappletSchema>;

export const nappletCardSchema = nappletSchema.omit({ current: true, snapshot: true }).extend({
  currentId: hex,
  snapshotId: hex,
  createdAt: z.number().int().nonnegative(),
});

export type NappletCard = z.infer<typeof nappletCardSchema>;

export function toCard({ current, snapshot, ...record }: Napplet): NappletCard {
  return {
    ...record,
    currentId: current.id,
    snapshotId: snapshot.id,
    createdAt: current.created_at,
  };
}

export const lookupSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('named'), creator: z.string().max(40), slug: z.string().max(64) }),
  z.object({ type: z.literal('address'), naddr: z.string().max(4096) }),
  z.object({ type: z.literal('snapshot'), id: hex }),
]);

export type Lookup = z.infer<typeof lookupSchema>;

export const indexHealthSchema = z
  .object({
    enabled: z.boolean(),
    stale: z.boolean(),
    checkedAt: z.number().int().nonnegative().optional(),
    relays: z.array(z.string().max(256)).max(16).optional(),
    count: z.number().int().nonnegative().optional(),
    error: z.string().max(512).nullable().optional(),
  })
  .passthrough();

export type IndexHealth = z.infer<typeof indexHealthSchema>;

export const catalogStatusSchema = z.object({
  index: indexHealthSchema,
  publicdev: z.boolean(),
  publicCount: z.number().int().nonnegative(),
  fetchedAt: z.number().int().nonnegative().nullable(),
  stale: z.boolean(),
  relays: z.array(z.string().max(256)).max(16),
  rejected: z.number().int().nonnegative(),
});

export type CatalogStatus = z.infer<typeof catalogStatusSchema>;

export const catalogHealthSchema = z.object({
  status: z.literal('ok'),
  service: z.string().min(1).max(64),
  contractVersion: z.number().int().positive().optional(),
  catalog: catalogStatusSchema,
  runtime: z.string().min(1).max(32),
  release: z.string().min(1).max(128),
});

export type CatalogHealth = z.infer<typeof catalogHealthSchema>;

const facetCountSchema = z.object({
  value: z.string().max(256),
  count: z.number().int().nonnegative(),
});

export const discoveryFacetsSchema = z.object({
  archetypes: z.array(facetCountSchema),
  intents: z.array(facetCountSchema),
  requiredDomains: z.array(facetCountSchema),
  optionalDomains: z.array(facetCountSchema),
});

export const topicFacetSchema = z.object({
  topic: z.string().max(256),
  count: z.number().int().nonnegative(),
});

export const browseGallerySchema = z.object({
  napplets: z.array(publicNappletSchema),
  page: z.number().int().positive(),
  pages: z.number().int().positive(),
  matches: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  topics: z.array(topicFacetSchema),
  discovery: discoveryFacetsSchema,
  unavailableCount: z.number().int().nonnegative(),
  featured: z.array(publicNappletSchema),
  status: catalogStatusSchema,
});

export type BrowseGalleryResult = z.infer<typeof browseGallerySchema>;

export const nappletResolutionSchema = z.union([
  publicNappletSchema.extend({
    relays: z.array(z.string().max(256)).max(16),
    siteOrigin: z.string().max(256),
  }),
  nappletSchema.extend({
    relays: z.array(z.string().max(256)).max(16),
    siteOrigin: z.string().max(256),
  }),
]);

export type NappletResolution = z.infer<typeof nappletResolutionSchema>;

export const discoveredNappletSchema = z.object({
  napplet: nappletResolutionSchema.nullable(),
  discovery: z.string().max(64).nullable(),
  message: z.string().max(512).optional(),
});

export type DiscoveredNappletResult = z.infer<typeof discoveredNappletSchema>;

export const creatorNameAliasSchema = z.object({
  handle: z.string().max(64),
  slug: z.string().max(64),
  pubkey: hex,
  naddr: z.string().max(4096),
});

export type CreatorNameAlias = z.infer<typeof creatorNameAliasSchema>;

export const clientPolicySchema = z.object({
  siteOrigin: z.string().max(256),
  backend: z
    .object({
      pubkey: hex,
      relays: z.array(z.string().max(256)).max(16),
    })
    .optional(),
  relays: z.array(z.string().max(256)).max(16),
  blossom: z.array(z.string().max(256)).max(8),
  rules: z.array(
    z.object({
      type: z.enum(ruleTypes),
      target: z.string().max(400),
    }),
  ),
  featured: z.array(
    z.object({
      type: z.enum(['address', 'event']),
      target: z.string().max(400),
    }),
  ),
});

export type ClientPolicy = z.infer<typeof clientPolicySchema>;

export const profileViewSchema = z.object({
  pubkey: hex,
  npub: z.string().startsWith('npub1'),
  eventId: hex.nullable(),
  name: z.string().max(256),
  username: z.string().max(256),
  about: z.string().max(4096),
  website: z.string().max(2048).nullable(),
  picture: z.string().max(2048).nullable(),
  banner: z.string().max(2048).nullable(),
  lightning: z.string().max(512),
  nip05: z.string().max(256),
  state: z.enum(['invalid', 'missing', 'ready']),
});

export const profilePageSchema = z.object({
  profile: profileViewSchema,
  warning: z.string().max(512).nullable().optional(),
  relays: z.array(z.string().max(256)).max(16),
  entries: z.array(publicNappletSchema),
  total: z.number().int().nonnegative(),
  hidden: z.number().int().nonnegative(),
  page: z.number().int().positive(),
  pages: z.number().int().positive(),
  all: z.boolean(),
  siteOrigin: z.string().max(256),
});

export type ProfilePageResult = z.infer<typeof profilePageSchema>;

export const wellKnownNappletSchema = z.object({
  version: z.literal(1),
  backend: z.object({
    pubkey: hex,
    relays: z.array(z.string().max(256)).max(16),
  }),
});

export type WellKnownNapplet = z.infer<typeof wellKnownNappletSchema>;
