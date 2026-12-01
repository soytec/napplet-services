import { afterEach, beforeEach, expect, setSystemTime, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { finalizeEvent, generateSecretKey } from 'nostr-tools';
import { profilePath } from '@soytec/protocol/profile';
import { initializePolicy, updatePolicy } from '../../moderation/src/policy';
import fixtures from '../data/catalog.json';
import { indexStore } from './indexed-catalog';
import { IndexStore } from './index-store';
import { communityEntries } from './public-catalog';
import { publicDetailPath, publicNapplet } from './public-model';
import { robotsResponse, sitemapResponse } from './sitemap';

const names = [
  'SPACE_COMMUNITY_DIR',
  'SPACE_INDEX_DIR',
  'SPACE_MODERATION_FILE',
  'SPACE_PUBLICDEV',
  'SPACE_SITE_ORIGIN',
];
const previous = Object.fromEntries(names.map((key) => [key, process.env[key]]));
const origin = 'https://catalogue.example';
const secret = generateSecretKey();
const now = Math.floor(Date.now() / 1000) - 30;
const request = (init?: RequestInit) => new Request('https://untrusted.example/sitemap.xml', init);
let root: string;
let writer: IndexStore;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'napplet-sitemap-'));
  process.env.SPACE_INDEX_DIR = join(root, 'index');
  process.env.SPACE_COMMUNITY_DIR = join(root, 'names');
  process.env.SPACE_MODERATION_FILE = join(root, 'moderation.json');
  process.env.SPACE_SITE_ORIGIN = origin;
  delete process.env.SPACE_PUBLICDEV;
  initializePolicy(process.env.SPACE_MODERATION_FILE);
  writer = new IndexStore(process.env.SPACE_INDEX_DIR, true);
});
afterEach(async () => {
  setSystemTime();
  writer.close();
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  indexStore();
  await rm(root, { recursive: true, force: true });
});

async function addPublication(
  identifier: string,
  ready = true,
  extraTags: string[][] = [],
  options: { createdAt?: number; key?: Uint8Array } = {},
) {
  const tags = fixtures[0].current.tags.filter(([tag]) => tag !== 'd');
  const manifest = finalizeEvent(
    {
      kind: 35129,
      created_at: options.createdAt ?? now,
      content: '',
      tags: [...tags, ['d', identifier], ...extraTags],
    },
    options.key ?? secret,
  );
  writer.admit(manifest);
  if (ready)
    writer.project(
      manifest.id,
      { ...(await publicNapplet(manifest)), availability: 'ready' },
      0,
      0,
    );
  return manifest;
}

test('sitemap advertises only canonical public pages, refreshes on moderation and deletion, and revalidates', async () => {
  await addPublication('hidden-unavailable', false);
  const manifest = await addPublication('sitemap-sample');
  const entries = await communityEntries();
  const visible = entries.find((entry) => entry.availability === 'ready')!;
  const unavailable = entries.find((entry) => entry.availability === 'unavailable')!;
  const loc = `<loc>${origin}${publicDetailPath(visible)}</loc>`;
  const creatorLoc = `<loc>${origin}${profilePath(manifest.pubkey)}</loc>`;
  const response = await sitemapResponse(request());
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toContain('application/xml');
  const etag = response.headers.get('etag')!;
  const body = await response.text();
  expect(body).toContain(`${loc}<lastmod>${new Date(now * 1000).toISOString()}</lastmod>`);
  expect(body).toContain(`${creatorLoc}<lastmod>${new Date(now * 1000).toISOString()}</lastmod>`);
  expect(body).toContain(`<loc>${origin}/gg</loc>`);
  expect(body).toContain(`<loc>${origin}/docs</loc>`);
  expect(body).not.toContain(publicDetailPath(unavailable));
  expect(body).not.toMatch(/untrusted|\/manage|\/studio|\/play|\/admin|\?q=/);
  const conditional = () => sitemapResponse(request({ headers: { 'If-None-Match': etag } }));
  expect((await conditional()).status).toBe(304);
  const head = await sitemapResponse(request({ method: 'HEAD' }));
  expect(head.headers.get('etag')).toBe(etag);
  expect(await head.text()).toBe('');

  for (const [revision, action] of (['block', 'unblock'] as const).entries()) {
    updatePolicy(
      { action, type: 'event', target: manifest.id, reason: 'Sitemap test', revision },
      manifest.pubkey,
      String(revision + 1).padStart(64, '0'),
    );
    const fresh = await sitemapResponse(request());
    const freshBody = await fresh.text();
    expect(freshBody.includes(loc)).toBe(action === 'unblock');
    expect(freshBody.includes(creatorLoc)).toBe(action === 'unblock');
  }
  writer.admit(
    finalizeEvent(
      { kind: 5, created_at: now + 1, content: '', tags: [['e', manifest.id]] },
      secret,
    ),
  );
  const withdrawn = await conditional();
  expect(withdrawn.status).toBe(200);
  const withdrawnBody = await withdrawn.text();
  expect(withdrawnBody).not.toContain(loc);
  expect(withdrawnBody).not.toContain(creatorLoc);
});

test('cached sitemap expires with signed listings and fails closed on moderation read errors', async () => {
  const deadline = now + 120;
  const manifest = await addPublication('expires-soon', true, [['expiration', String(deadline)]]);
  const loc = publicDetailPath((await communityEntries())[0]);
  const creatorLoc = profilePath(manifest.pubkey);
  const before = await (await sitemapResponse(request())).text();
  expect(before).toContain(loc);
  expect(before).toContain(creatorLoc);
  setSystemTime(new Date(deadline * 1000));
  const after = await (await sitemapResponse(request())).text();
  expect(after).not.toContain(loc);
  expect(after).not.toContain(creatorLoc);
  await Bun.write(process.env.SPACE_MODERATION_FILE!, 'incomplete');
  const error = await sitemapResponse(request());
  expect(error.status).toBe(503);
  expect(error.headers.get('cache-control')).toBe('no-store');
});

test('sitemap lists non-blocked active creators deterministically with latest ready publication lastmod', async () => {
  const keyA = generateSecretKey();
  const keyB = generateSecretKey();
  const keyUnavailable = generateSecretKey();
  const keyBlocked = generateSecretKey();

  const olderA = await addPublication('creator-a-older', true, [], {
    createdAt: now - 60,
    key: keyA,
  });
  await addPublication('creator-a-latest', true, [], { createdAt: now - 10, key: keyA });
  await addPublication('creator-a-unavailable-newer', false, [], { createdAt: now - 5, key: keyA });
  const pubB = await addPublication('creator-b-ready', true, [], { createdAt: now - 20, key: keyB });
  const pubUnavailable = await addPublication('creator-unavailable', false, [], {
    createdAt: now - 15,
    key: keyUnavailable,
  });
  const pubBlocked = await addPublication('creator-blocked', true, [], {
    createdAt: now - 15,
    key: keyBlocked,
  });

  const pathA = profilePath(olderA.pubkey);
  const pathB = profilePath(pubB.pubkey);
  const pathUnavailable = profilePath(pubUnavailable.pubkey);
  const pathBlocked = profilePath(pubBlocked.pubkey);

  const initialBody = await (await sitemapResponse(request())).text();
  expect(initialBody).toContain(
    `<loc>${origin}${pathA}</loc><lastmod>${new Date((now - 10) * 1000).toISOString()}</lastmod>`,
  );
  expect(initialBody).toContain(
    `<loc>${origin}${pathB}</loc><lastmod>${new Date((now - 20) * 1000).toISOString()}</lastmod>`,
  );
  expect(initialBody).toContain(
    `<loc>${origin}${pathBlocked}</loc><lastmod>${new Date((now - 15) * 1000).toISOString()}</lastmod>`,
  );
  expect(initialBody).not.toContain(pathUnavailable);

  // Deterministic lexicographic ordering across creator profile paths
  const renderedProfilePaths = [...initialBody.matchAll(/<loc>https:\/\/catalogue\.example(\/p\/npub1[^<]+)<\/loc>/g)].map(
    (m) => m[1],
  );
  expect(renderedProfilePaths).toEqual([pathA, pathB, pathBlocked].sort());

  // Blocking a creator's pubkey removes their profile URL; unblocking restores it
  updatePolicy(
    { action: 'block', type: 'pubkey', target: pubBlocked.pubkey, reason: 'Blocked creator', revision: 0 },
    olderA.pubkey,
    '1'.padStart(64, '0'),
  );
  const afterBlock = await (await sitemapResponse(request())).text();
  expect(afterBlock).not.toContain(pathBlocked);
  expect(afterBlock).toContain(pathA);
  expect(afterBlock).toContain(pathB);

  updatePolicy(
    { action: 'unblock', type: 'pubkey', target: pubBlocked.pubkey, reason: 'Unblocked creator', revision: 1 },
    olderA.pubkey,
    '2'.padStart(64, '0'),
  );
  const afterUnblock = await (await sitemapResponse(request())).text();
  expect(afterUnblock).toContain(pathBlocked);
});

test('robots advertises allow/disallow rules + configured origin and sitemap pages track unfiltered gallery pagination', async () => {
  const robots = robotsResponse(request());
  expect(robots.headers.get('content-type')).toContain('text/plain');
  const robotsBody = await robots.text();
  expect(robotsBody).toBe(
    [
      'User-agent: *',
      'Allow: /',
      'Allow: /api/og/',
      'Allow: /api/previews/',
      'Disallow: /api/studio/',
      'Disallow: /api/admin',
      'Disallow: /api/manifest',
      'Disallow: /studio',
      'Disallow: /studio-connect',
      'Disallow: /manage',
      'Disallow: /saved',
      'Disallow: /admin',
      '',
      `Sitemap: ${origin}/sitemap.xml`,
      '',
    ].join('\n'),
  );
  const robotsHead = robotsResponse(request({ method: 'HEAD' }));
  expect(robotsHead.headers.get('content-type')).toContain('text/plain');
  expect(await robotsHead.text()).toBe('');

  let lastManifest: Awaited<ReturnType<typeof addPublication>> | undefined;
  for (let i = 0; i < 25; i++) lastManifest = await addPublication(`game-${i}`);
  const body = await (await sitemapResponse(request())).text();
  expect(body).toContain(`<loc>${origin}/?page=2</loc>`);
  expect(body).not.toContain('?page=3');
  expect(body).toContain(`<loc>${origin}${profilePath(lastManifest!.pubkey)}</loc>`);
  expect(new Set(body.match(/<loc>[^<]+<\/loc>/g)).size).toBe(32);
  process.env.SPACE_SITE_ORIGIN = 'https://a&b.example';
  expect(await (await sitemapResponse(request())).text()).toContain(
    '<loc>https://a&amp;b.example/</loc>',
  );
  process.env.SPACE_INDEX_DIR = join(root, 'index-not-ready');
  expect((await sitemapResponse(request())).status).toBe(503);
});
