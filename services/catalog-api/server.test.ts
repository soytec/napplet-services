import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CATALOG_SSR_CONTRACT_VERSION,
  CATALOG_SSR_ROUTES,
  CONTRACT_VERSION_HEADER,
  createCatalogReadClient,
  CatalogReadError,
  catalogHealthSchema,
  wellKnownNappletSchema,
} from '@soytec/service-contracts';
import fixtures from '../../packages/backend/data/catalog.json';
import { CommunityStore } from '../../packages/community/src/store';
import { initializePolicy } from '../../packages/moderation/src/policy';
import { handleCatalogApiRequest, startCatalogApiServer } from './server';

const savedEnv: Record<string, string | undefined> = {};
function setEnv(values: Record<string, string | undefined>) {
  for (const [k, v] of Object.entries(values)) {
    if (!(k in savedEnv)) savedEnv[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

const cleanup: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
    delete savedEnv[k];
  }
});

describe('standalone Catalog API server', () => {
  test('serves public endpoints (/api/health, /.well-known/napplet.json, /api/admin-access, /api/manifest, /api/lifecycle-history, /api/og/:id, /api/previews/:id, /api/profile-og, /cli/download/:version/:file, /sitemap.xml, /robots.txt)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'catalog-api-pub-'));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const policyFile = join(dir, 'moderation.json');
    const cvmPubkey = 'a'.repeat(64);
    const adminPubkey = 'b'.repeat(64);
    setEnv({
      SPACE_SITE_ORIGIN: 'https://napplet.soy',
      SPACE_MODERATION_FILE: policyFile,
      SPACE_ADMIN_PUBKEYS: adminPubkey,
      SPACE_CVM_PUBKEY: cvmPubkey,
      SPACE_CVM_PUBLIC_RELAYS: 'wss://napplet.soy/relay',
      SPACE_COMMUNITY_DIR: join(dir, 'community'),
      SPACE_OG_CACHE_DIR: join(dir, 'og-cache'),
      SPACE_RELEASE_ID: 'test-release-1',
    });
    initializePolicy(policyFile);
    const community = new CommunityStore(join(dir, 'community'));
    community.close();

    const started = startCatalogApiServer({ port: 0 });
    cleanup.push(() => started.close(true));

    // /api/health
    const healthRes = await fetch(`${started.origin}/api/health`);
    expect(healthRes.status).toBe(200);
    const health = catalogHealthSchema.parse(await healthRes.json());
    expect(health.service).toBe('catalog-api');
    expect(health.contractVersion).toBe(CATALOG_SSR_CONTRACT_VERSION);
    expect(health.release).toBe('test-release-1');

    // /.well-known/napplet.json
    const wkRes = await fetch(`${started.origin}/.well-known/napplet.json`);
    expect(wkRes.status).toBe(200);
    expect(wkRes.headers.get('access-control-allow-origin')).toBe('*');
    const wk = wellKnownNappletSchema.parse(await wkRes.json());
    expect(wk.backend.pubkey).toBe(cvmPubkey);
    expect(wk.backend.relays).toEqual(['wss://napplet.soy/relay']);

    // /api/admin-access
    const adminRes = await fetch(`${started.origin}/api/admin-access?pubkey=${adminPubkey}`);
    expect(adminRes.status).toBe(200);
    expect(await adminRes.json()).toEqual({ authorized: true });
    const otherAdminRes = await fetch(`${started.origin}/api/admin-access?pubkey=${'c'.repeat(64)}`);
    expect(await otherAdminRes.json()).toEqual({ authorized: false });

    // /api/admin rejects unauthenticated GET with 401
    const unauthAdmin = await fetch(`${started.origin}/api/admin`);
    expect(unauthAdmin.status).toBe(401);

    // /api/names GET returns aliases list for a valid fixture naddr
    const fixture = fixtures[0];
    const namesRes = await fetch(
      `${started.origin}/api/names?naddr=${encodeURIComponent(fixture.naddr)}`,
    );
    expect(namesRes.status).toBe(200);
    expect(await namesRes.json()).toEqual({ aliases: [] });

    // /api/manifest returns signed fixture manifest
    const manifestRes = await fetch(
      `${started.origin}/api/manifest?reference=${encodeURIComponent(fixture.naddr)}`,
    );
    expect(manifestRes.status).toBe(200);
    const manifestJson = (await manifestRes.json()) as { manifest: { id: string } };
    expect(manifestJson.manifest.id).toBe(fixture.current.id);

    // /api/publications & /api/lifecycle-history
    const pubsRes = await fetch(
      `${started.origin}/api/publications?address=${encodeURIComponent(fixture.naddr)}&current=${fixture.current.id}`,
    );
    expect(pubsRes.status).toBe(200);
    const pubsJson = (await pubsRes.json()) as { version: number; status: string };
    expect(pubsJson.version).toBe(1);
    const historyRes = await fetch(
      `${started.origin}/api/lifecycle-history?reference=${encodeURIComponent(fixture.naddr)}`,
    );
    expect(historyRes.status).toBe(200);

    // /api/og/:id renders PNG for fixture snapshot (GET and HEAD)
    const ogRes = await fetch(`${started.origin}/api/og/${fixture.snapshot.id}`);
    expect(ogRes.status).toBe(200);
    expect(ogRes.headers.get('content-type')).toBe('image/png');
    const ogHead = await fetch(`${started.origin}/api/og/${fixture.snapshot.id}`, { method: 'HEAD' });
    expect(ogHead.status).toBe(200);
    expect(ogHead.headers.get('content-type')).toBe('image/png');

    // /api/previews/:id and /api/previews/:id/video return 404 cleanly for uncached fixture
    const previewRes = await fetch(`${started.origin}/api/previews/${fixture.current.id}`);
    expect(previewRes.status).toBe(404);
    const videoRes = await fetch(`${started.origin}/api/previews/${fixture.current.id}/video`);
    expect(videoRes.status).toBe(404);

    // /api/profile-og handles invalid pubkey cleanly via profileMediaResponse
    const profileOgRes = await fetch(`${started.origin}/api/profile-og?pubkey=invalid`);
    expect([400, 503]).toContain(profileOgRes.status);

    // /cli/download/:version/:file validates version & file format
    const badDownloadRes = await fetch(`${started.origin}/cli/download/bad-version/nope.txt`);
    expect(badDownloadRes.status).toBe(404);

    // /robots.txt & /sitemap.xml
    const robotsRes = await fetch(`${started.origin}/robots.txt`);
    expect(robotsRes.status).toBe(200);
    const robotsText = await robotsRes.text();
    expect(robotsText).toContain('Allow: /api/og/');
    expect(robotsText).toContain('Allow: /api/previews/');
    expect(robotsText).toContain('Disallow: /api/studio/');
    expect(robotsText).toContain('Disallow: /studio');
    expect(robotsText).toContain('Sitemap: https://napplet.soy/sitemap.xml');
    const sitemapRes = await fetch(`${started.origin}/sitemap.xml`);
    expect(sitemapRes.status).toBe(200);
    expect(await sitemapRes.text()).toContain('<urlset');

    // Method enforcement & unknown routes
    const badMethod = await fetch(`${started.origin}/api/health`, { method: 'POST' });
    expect(badMethod.status).toBe(405);
    const missing = await fetch(`${started.origin}/api/does-not-exist`);
    expect(missing.status).toBe(404);
  });

  test('private loopback /internal/ssr/* serves CatalogReadClient end-to-end and enforces loopback + contract version', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'catalog-api-ssr-'));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const policyFile = join(dir, 'moderation.json');
    setEnv({
      SPACE_SITE_ORIGIN: 'https://napplet.soy',
      SPACE_MODERATION_FILE: policyFile,
      SPACE_COMMUNITY_DIR: join(dir, 'community'),
      SPACE_CVM_PUBKEY: 'd'.repeat(64),
      SPACE_CVM_PUBLIC_RELAYS: 'wss://napplet.soy/relay',
      SPACE_INDEX_DIR: undefined,
      SPACE_PUBLIC_DIR: undefined,
    });
    initializePolicy(policyFile);
    const community = new CommunityStore(join(dir, 'community'));
    community.close();

    const started = startCatalogApiServer({ port: 0 });
    cleanup.push(() => started.close(true));

    // Direct CatalogReadClient integration over real loopback HTTP!
    const client = createCatalogReadClient({ baseUrl: started.origin });
    const handshake = await client.handshake();
    expect(handshake.service).toBe('catalog-api');
    expect(handshake.contractVersion).toBe(CATALOG_SSR_CONTRACT_VERSION);
    expect(handshake.capabilities).toContain('browse-gallery');

    const galleryCards = await client.gallery({ sort: 'new' });
    expect(galleryCards.length).toBeGreaterThan(0);

    const browse = await client.browseGallery({ sort: 'curated' });
    expect(browse.page).toBe(1);
    expect(Array.isArray(browse.napplets)).toBe(true);
    expect(Array.isArray(browse.featured)).toBe(true);

    const featured = await client.featured();
    expect(Array.isArray(featured)).toBe(true);

    const fixture = fixtures[0];
    const resolved = await client.napplet({ type: 'named', creator: '@space-lab', slug: fixture.slug });
    expect(resolved).not.toBeNull();
    expect(resolved!.title).toBe(fixture.title);
    expect(resolved!.siteOrigin).toBe('https://napplet.soy');

    const byAddress = await client.napplet({ type: 'address', naddr: fixture.naddr });
    expect(byAddress).not.toBeNull();

    const discovered = await client.discoveredNapplet({ type: 'snapshot', id: fixture.snapshot.id });
    expect(discovered.napplet).not.toBeNull();
    expect(discovered.discovery).toBeNull();

    const aliases = await client.creatorNames('@space-lab');
    expect(aliases.some((a) => a.slug === fixture.slug)).toBe(true);

    const pubLink = await client.publicationLink(fixture.naddr);
    expect(pubLink === null || typeof pubLink === 'string').toBe(true);

    const pubLookup = await client.publication('nonexistent-000000000000');
    expect(pubLookup).toBeNull();

    const sourceHtml = await client.source({ revision: fixture.snapshot.id, view: 'html' });
    expect(sourceHtml).not.toBeNull();
    expect(sourceHtml!.selected?.path).toBe('index.html');

    const readme = await client.readme(fixture.snapshot.id);
    expect(readme).toBeNull();

    const policy = await client.clientPolicy();
    expect(policy.siteOrigin).toBe('https://napplet.soy');
    expect(policy.backend?.pubkey).toBe('d'.repeat(64));
    expect(policy.relays.length).toBeGreaterThan(0);

    // Defense-in-depth checks on /internal/ssr/*
    // 1. Rejects proxied requests with X-Forwarded-For, X-Real-IP, Via, or Forwarded
    for (const [header, value] of [
      ['X-Forwarded-For', '203.0.113.9'],
      ['X-Real-IP', '203.0.113.9'],
      ['Via', '1.1 edge-proxy'],
      ['Forwarded', 'for=203.0.113.9'],
    ] as const) {
      const proxied = await fetch(`${started.origin}${CATALOG_SSR_ROUTES.contract}`, {
        headers: { [header]: value },
      });
      expect(proxied.status).toBe(403);
    }

    // 2. Rejects non-loopback, null, or empty remoteAddress (fails closed)
    for (const remoteAddress of ['198.51.100.22', null, ''] as const) {
      const remoteRes = await handleCatalogApiRequest(
        new Request(`http://127.0.0.1:19350${CATALOG_SSR_ROUTES.contract}`),
        { remoteAddress },
      );
      expect(remoteRes.status).toBe(403);
    }

    // 3. Rejects non-loopback or smuggled Host headers (userinfo, path)
    const badHost = await handleCatalogApiRequest(
      new Request(`http://napplet.soy${CATALOG_SSR_ROUTES.contract}`),
      { remoteAddress: '127.0.0.1' },
    );
    expect(badHost.status).toBe(403);

    for (const smuggledHost of [
      'evil.example@127.0.0.1:19350',
      '127.0.0.1:19350/extra',
      '127.0.0.1:19350?x=1',
      'evil.example',
    ]) {
      const smuggledRes = await handleCatalogApiRequest(
        new Request(`http://127.0.0.1:19350${CATALOG_SSR_ROUTES.contract}`, {
          headers: { Host: smuggledHost },
        }),
        { remoteAddress: '127.0.0.1' },
      );
      expect(smuggledRes.status).toBe(403);
    }

    // 4. Malformed naddr on /internal/ssr/publication-link returns 400 (not 500)
    const badNaddr = await fetch(`${started.origin}${CATALOG_SSR_ROUTES.publicationLink}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', [CONTRACT_VERSION_HEADER]: '1' },
      body: JSON.stringify({ naddr: 'not-a-valid-naddr' }),
    });
    expect(badNaddr.status).toBe(400);
    expect(await badNaddr.json()).toMatchObject({ code: 'INVALID_REQUEST' });

    // 4. Rejects incompatible X-Soytec-Contract-Version with 426 Upgrade Required
    const mismatch = await fetch(`${started.origin}${CATALOG_SSR_ROUTES.contract}`, {
      headers: { [CONTRACT_VERSION_HEADER]: '999' },
    });
    expect(mismatch.status).toBe(426);
    expect(await mismatch.json()).toMatchObject({ code: 'CONTRACT_VERSION_MISMATCH' });

    // 5. Rejects malformed JSON with 400 and oversized body with 413
    const badJson = await fetch(`${started.origin}${CATALOG_SSR_ROUTES.napplet}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', [CONTRACT_VERSION_HEADER]: '1' },
      body: '{not-json',
    });
    expect(badJson.status).toBe(400);

    const tooBig = await fetch(`${started.origin}${CATALOG_SSR_ROUTES.napplet}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', [CONTRACT_VERSION_HEADER]: '1' },
      body: 'x'.repeat(70 * 1024),
    });
    expect(tooBig.status).toBe(413);

    // 6. Client surfaces CatalogReadError on 426 mismatch
    const badClient = createCatalogReadClient({
      baseUrl: started.origin,
      fetch: (input, init) => {
        const h = new Headers(init?.headers);
        h.set(CONTRACT_VERSION_HEADER, '999');
        return fetch(input, { ...init, headers: h });
      },
    });
    await expect(badClient.handshake()).rejects.toBeInstanceOf(CatalogReadError);
  });

  test('returns 503 on /.well-known/napplet.json when SPACE_CVM_PUBKEY is unset', async () => {
    setEnv({ SPACE_CVM_PUBKEY: undefined });
    const res = await handleCatalogApiRequest(
      new Request('http://127.0.0.1:19350/.well-known/napplet.json'),
    );
    expect(res.status).toBe(503);
  });

  test('serves profile SSR data gracefully when community store is configured', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'catalog-api-prof-'));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const policyFile = join(dir, 'moderation.json');
    setEnv({
      SPACE_SITE_ORIGIN: 'https://napplet.soy',
      SPACE_MODERATION_FILE: policyFile,
      SPACE_COMMUNITY_DIR: undefined,
    });
    initializePolicy(policyFile);
    const started = startCatalogApiServer({ port: 0 });
    cleanup.push(() => started.close(true));
    const client = createCatalogReadClient({ baseUrl: started.origin });
    const page = await client.profile({ pubkey: fixtures[0].pubkey, page: 1, all: false });
    expect(page).not.toBeNull();
    expect(page!.profile.pubkey).toBe(fixtures[0].pubkey);
  });
});
