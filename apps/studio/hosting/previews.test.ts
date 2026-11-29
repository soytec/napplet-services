import { test, expect } from 'bun:test';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools';
import { ASSET_LOCK } from '../../../packages/assets/src';
import { sha256 } from '../../../packages/protocol/src';
import { StudioSessions } from './sessions';
import { HostedPreviews } from './previews';

const PNG_1X1 = new Uint8Array([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0,
  0, 31, 21, 196, 137, 0, 0, 0, 13, 73, 68, 65, 84, 120, 156, 99, 248, 255, 255, 63, 0, 5, 254, 2,
  254, 167, 53, 129, 132, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
]);

test('native hosted previews require Bearer owner auth, serve only verified HTML bytes and declared assets, and reject leaks', async () => {
  const root = await mkdtemp(join(tmpdir(), 'studio-private-preview-'));
  const origin = 'https://studio.example',
    keyA = generateSecretKey(),
    keyB = generateSecretKey(),
    ownerA = getPublicKey(keyA);
  const sessions = new StudioSessions(origin, () => true);
  const authorize = async (key: Uint8Array) => {
    const body = JSON.stringify({ nonce: crypto.randomUUID() });
    const event = finalizeEvent(
      {
        kind: 27235,
        content: '',
        created_at: Math.floor(Date.now() / 1000),
        tags: [
          ['u', origin + '/api/studio/session'],
          ['method', 'POST'],
          ['payload', await sha256(body)],
        ],
      },
      key,
    );
    return sessions.authorize(
      'Nostr ' + Buffer.from(JSON.stringify(event)).toString('base64'),
      body,
    );
  };
  const sessionA = await authorize(keyA);
  const sessionB = await authorize(keyB);
  const previews = new HostedPreviews(origin, sessions);
  try {
    await mkdir(join(root, 'assets'), { recursive: true });
    const assetHash = await sha256(PNG_1X1);
    const assetPath = `assets/${assetHash}.png`;
    await writeFile(join(root, assetPath), PNG_1X1);
    await writeFile(
      join(root, ASSET_LOCK),
      JSON.stringify({
        version: 1,
        assets: [
          {
            id: 'sprite',
            path: assetPath,
            mime: 'image/png',
            bytes: PNG_1X1.length,
            hash: assetHash,
            storage: 'external',
            license: 'CC0-1.0',
            source: 'test fixture',
          },
        ],
      }),
    );
    await writeFile(
      join(root, 'napplet.json'),
      JSON.stringify({ title: 'Private', previewId: crypto.randomUUID(), entry: 'index.html' }),
    );
    await writeFile(join(root, 'index.html'), '<!doctype html><head></head><body>Private game</body>');
    await writeFile(join(root, 'secret.txt'), 'not declared');
    const preview = await previews.open(ownerA, root);
    const authA = { Authorization: 'Bearer ' + sessionA.token };
    const authB = { Authorization: 'Bearer ' + sessionB.token };

    // Anonymous and cross-owner access are refused.
    const anon = await previews.fetch(new Request(preview.url + 'revision'));
    expect(anon.status).toBe(401);
    expect(anon.headers.get('cache-control')).toBe('no-store');
    expect(anon.headers.get('x-content-type-options')).toBe('nosniff');
    expect((await previews.fetch(new Request(preview.url + 'revision', { headers: authB }))).status).toBe(
      403,
    );
    // Cross-site and non-GET requests are refused.
    expect(
      (
        await previews.fetch(
          new Request(preview.url + 'revision', {
            headers: { ...authA, 'Sec-Fetch-Site': 'cross-site' },
          }),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await previews.fetch(
          new Request(preview.url + 'revision', {
            method: 'POST',
            headers: authA,
          }),
        )
      ).status,
    ).toBe(403);

    // Owner fetches revision metadata, verified artifact bytes, and declared local asset.
    const revResponse = await previews.fetch(new Request(preview.url + 'revision', { headers: authA }));
    expect(revResponse.status).toBe(200);
    expect(revResponse.headers.get('cache-control')).toBe('no-store');
    expect(revResponse.headers.get('x-content-type-options')).toBe('nosniff');
    const revision = await revResponse.json();
    expect(revision.title).toBe('Private');
    expect(revision.requires).toContain('resource');
    expect(revision.assets).toEqual([{ hash: assetHash, mime: 'image/png' }]);

    const artifact = await previews.fetch(
      new Request(preview.url + 'artifacts/' + revision.artifactHash, { headers: authA }),
    );
    expect(artifact.status).toBe(200);
    expect(artifact.headers.get('content-type')).toBe('application/octet-stream');
    expect(artifact.headers.get('content-security-policy')).toContain('sandbox');
    expect(artifact.headers.get('cache-control')).toBe('no-store');
    expect(artifact.headers.get('x-content-type-options')).toBe('nosniff');
    const artifactBytes = new Uint8Array(await artifact.arrayBuffer());
    expect(await sha256(artifactBytes)).toBe(revision.artifactHash);
    expect(new TextDecoder().decode(artifactBytes)).toContain('Private game');

    // Wrong artifact hash is 404.
    expect(
      (
        await previews.fetch(
          new Request(preview.url + 'artifacts/' + '0'.repeat(64), { headers: authA }),
        )
      ).status,
    ).toBe(404);

    // Declared asset is served with its verified MIME and sandbox CSP.
    const assetResponse = await previews.fetch(
      new Request(preview.url + 'assets/' + assetHash, { headers: authA }),
    );
    expect(assetResponse.status).toBe(200);
    expect(assetResponse.headers.get('content-type')).toBe('image/png');
    expect(assetResponse.headers.get('content-security-policy')).toContain('sandbox');
    expect(new Uint8Array(await assetResponse.arrayBuffer())).toEqual(PNG_1X1);

    // Raw HTML root, manager/workshop routes, undeclared files and unknown hashes are never served.
    for (const disallowed of ['', 'runtime.js', 'manager', 'napplet.json', 'secret.txt', 'assets/' + 'f'.repeat(64)]) {
      expect(
        (await previews.fetch(new Request(preview.url + disallowed, { headers: authA }))).status,
      ).toBe(404);
    }

    // Symlinked entry inside draft is rejected rather than escaping the preview directory.
    await rm(join(root, 'index.html'));
    await symlink(join(root, 'secret.txt'), join(root, 'index.html'));
    expect((await previews.fetch(new Request(preview.url + 'revision', { headers: authA }))).status).toBe(
      400,
    );

    // Revoking the session immediately terminates preview access.
    sessions.revoke(sessionA.id);
    expect((await previews.fetch(new Request(preview.url + 'revision', { headers: authA }))).status).toBe(
      401,
    );
    preview.stop();
  } finally {
    previews.close();
    await rm(root, { recursive: true, force: true });
  }
});
