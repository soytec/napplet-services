import { test, expect } from 'bun:test';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools';
import { sha256 } from '@soytec/protocol';
import type { StudioSurface } from '../surface';
import type { StudioState, StudioStreamEvent } from '../types';
import { hostedStudioClient } from '../hosted-client';
import { StudioSessions } from './sessions';
import { OwnerStudios } from './owners';
import { studioHttp } from './http';

test('hosted HTTPS authenticates NIP-98 sessions, enforces owner isolation, idempotency, direct binary uploads and live SSE', async () => {
  const origin = 'https://studio.example';
  const keyA = generateSecretKey(),
    keyB = generateSecretKey(),
    keyC = generateSecretKey();
  const pubA = getPublicKey(keyA),
    pubB = getPublicKey(keyB);
  const listeners = new Map<string, Set<(event: StudioStreamEvent) => void>>();
  const projectIds = new Map<string, string>();
  const sends: Array<{ owner: string; prompt: string }> = [];
  const uploads: Array<{ owner: string; id: string; metadata: unknown; size: number }> = [];
  const largeFileContent = 'x'.repeat(25_000); // >16 KiB proves no CVM transfer spill is needed

  let http: ReturnType<typeof studioHttp>;
  let registry!: OwnerStudios;
  const sessions = new StudioSessions(
    origin,
    (owner) => [pubA, pubB].includes(owner),
    Date.now,
    (owner) => void registry.deactivate(owner),
    (sessionId) => http.closeSession(sessionId),
  );
  registry = new OwnerStudios(
    () => [pubA, pubB],
    async (owner) => {
      const id = crypto.randomUUID();
      projectIds.set(owner, id);
      const set = new Set<(event: StudioStreamEvent) => void>();
      listeners.set(owner, set);
      const ensure = (projectId: string) => {
        if (projectId !== id) throw new Error('Project not found.');
      };
      const snapshot = (): StudioState => ({
        projects: [
          {
            id,
            title: owner,
            createdAt: '2026-11-29T00:00:00.000Z',
            updatedAt: '2026-11-29T00:00:00.000Z',
            phase: 'ready',
            stage: 'Ready to play',
            messages: [],
            activity: [],
            checks: [],
            checkpoints: [],
            estimatedCost: 0,
            steps: 0,
          },
        ],
        model: 'fixture',
      });
      return {
        state: async () => snapshot(),
        send: async (projectId: string, prompt: string) => {
          ensure(projectId);
          sends.push({ owner, prompt });
          for (const listener of set) {
            listener({ type: 'stage', projectId, phase: 'editing', stage: 'Making your changes' });
            listener({
              type: 'agent',
              projectId,
              event: { type: 'activity', text: 'Writing game loop' },
            });
            listener({ type: 'state', state: snapshot() });
          }
        },
        files: async (projectId: string) => {
          ensure(projectId);
          return ['src/main.ts'];
        },
        file: async (projectId: string) => {
          ensure(projectId);
          return largeFileContent;
        },
        importAsset: async (projectId: string, metadata: unknown, bytes: Uint8Array) => {
          ensure(projectId);
          uploads.push({ owner, id: projectId, metadata, size: bytes.length });
          return [
            {
              id: 'hero',
              path: 'assets/hero.png',
              mime: 'image/png',
              bytes: bytes.length,
              hash: await sha256(bytes),
              storage: 'embedded',
              license: 'CC0-1.0',
              source: 'test',
            },
          ];
        },
        signing: {
          connect: async (pubkey: string) => ({ id: crypto.randomUUID(), pubkey }),
          next: async () => null,
          reply: async () => {},
        },
        subscribe: (listener: (event: StudioStreamEvent) => void) => {
          set.add(listener);
          return () => {
            set.delete(listener);
          };
        },
        close: async () => {
          set.clear();
        },
      } as unknown as StudioSurface;
    },
  );
  http = studioHttp({ origin, sessions, registry, heartbeatMs: 60000 });
  const request = (path: string, init?: RequestInit) =>
    http.fetch(new Request(origin + '/api/studio/' + path, init));

  try {
    // Public config endpoint reports direct HTTPS + SSE transport and contract version.
    const configResponse = await request('config');
    expect(configResponse.status).toBe(200);
    expect(configResponse.headers.get('X-Soytec-Contract-Version')).toBe('1');
    expect(await configResponse.json()).toEqual({
      mode: 'hosted',
      transport: 'https-sse',
      contractVersion: 1,
    });
    // Unsupported contract version receives actionable 426 before any mutation starts.
    const incompatible = await request('config', {
      headers: { 'X-Soytec-Contract-Version': '999' },
    });
    expect(incompatible.status).toBe(426);
    expect(await incompatible.json()).toMatchObject({ code: 'CONTRACT_VERSION_MISMATCH' });

    const authorize = async (key: Uint8Array) => {
      const body = JSON.stringify({ nonce: crypto.randomUUID() });
      const proof = finalizeEvent(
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
      const headers = {
        Authorization: 'Nostr ' + Buffer.from(JSON.stringify(proof)).toString('base64'),
        Origin: origin,
      };
      // Tampered body rejected.
      expect((await request('session', { method: 'POST', body: body + ' ', headers })).status).toBe(
        401,
      );
      const res = await request('session', { method: 'POST', body, headers });
      if (res.status !== 200) return res;
      // Replay rejected.
      expect((await request('session', { method: 'POST', body, headers })).status).toBe(401);
      return res;
    };

    // Unadmitted account is rejected.
    expect((await authorize(keyC)).status).toBe(401);

    const tokenA = (await (await authorize(keyA)).json()).token as string;
    const tokenB = (await (await authorize(keyB)).json()).token as string;
    const authA = { Authorization: 'Bearer ' + tokenA, Origin: origin };
    const authB = { Authorization: 'Bearer ' + tokenB, Origin: origin };

    // Cross-origin and cross-site requests rejected.
    expect(
      (
        await request('state', {
          headers: { Authorization: 'Bearer ' + tokenA, Origin: 'https://attacker.example' },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await request('state', {
          headers: { Authorization: 'Bearer ' + tokenA, 'Sec-Fetch-Site': 'cross-site' },
        })
      ).status,
    ).toBe(403);

    // Owner reads own state and large (>16 KiB) file directly over HTTPS.
    const stateA = await (await request('state', { headers: authA })).json();
    const stateB = await (await request('state', { headers: authB })).json();
    const idA = stateA.projects[0].id;
    const idB = stateB.projects[0].id;
    expect(
      await (
        await request(`projects/${idA}/file?path=src%2Fmain.ts`, { headers: authA })
      ).json(),
    ).toBe(largeFileContent);

    // Cross-owner access fails cleanly without leaking internal errors.
    expect(
      (await request(`projects/${idB}/file?path=src%2Fmain.ts`, { headers: authA })).status,
    ).toBe(400);

    // Signer connection must match authenticated account.
    expect(
      (
        await request('signers', {
          method: 'POST',
          headers: {
            ...authA,
            'Content-Type': 'application/json',
            'X-Request-ID': crypto.randomUUID(),
          },
          body: JSON.stringify({ pubkey: pubB }),
        })
      ).status,
    ).toBe(400);

    // Mutation idempotency via X-Request-ID.
    const requestId = crypto.randomUUID();
    const sendInit = (prompt: string, id = requestId) => ({
      method: 'POST',
      headers: { ...authA, 'Content-Type': 'application/json', 'X-Request-ID': id },
      body: JSON.stringify({ prompt }),
    });
    expect(
      (
        await request(`projects/${idA}/messages`, {
          method: 'POST',
          headers: { ...authA, 'Content-Type': 'application/json' },
          body: JSON.stringify({ prompt: 'no id' }),
        })
      ).status,
    ).toBe(400);
    expect((await request(`projects/${idA}/messages`, sendInit('hello world'))).status).toBe(200);
    expect((await request(`projects/${idA}/messages`, sendInit('hello world'))).status).toBe(200);
    expect(sends).toEqual([{ owner: 'nostr:' + pubA, prompt: 'hello world' }]);
    expect((await request(`projects/${idA}/messages`, sendInit('changed prompt'))).status).toBe(
      409,
    );

    // Direct binary asset upload without StudioTransfers staging.
    const assetBytes = new Uint8Array([1, 2, 3, 4, 5]);
    const uploadRes = await request(`projects/${idA}/assets`, {
      method: 'POST',
      headers: {
        ...authA,
        'Content-Type': 'application/octet-stream',
        'X-Asset-Info': encodeURIComponent(
          JSON.stringify({ id: 'hero', license: 'CC0-1.0', source: 'test', storage: 'embedded' }),
        ),
        'X-Request-ID': crypto.randomUUID(),
      },
      body: assetBytes,
    });
    expect(uploadRes.status).toBe(200);
    expect(uploads).toHaveLength(1);
    expect(uploads[0].size).toBe(5);

    // End-to-end hostedStudioClient + live SSE event stream.
    const received: StudioStreamEvent[] = [];
    const client = hostedStudioClient(
      origin,
      {
        pubkey: pubA,
        currentPubkey: () => pubA,
        sign: async (_pk, template) => finalizeEvent(template, keyA),
      },
      (input, init) => {
        const req = input instanceof Request ? input : new Request(String(input), init);
        return http.fetch(req);
      },
    );
    const unsubscribe = client.subscribe!((event) => {
      received.push(event);
    });
    // Wait for initial SSE state event.
    for (let i = 0; i < 50 && !received.length; i++) await Bun.sleep(10);
    expect(received[0]?.type).toBe('state');

    // Trigger live agent output and verify SSE receives stage + agent + state events.
    await client.api(`projects/${idA}/messages`, { prompt: 'live sse prompt' });
    for (let i = 0; i < 50 && !received.some((e) => e.type === 'agent'); i++) await Bun.sleep(10);
    expect(received.some((e) => e.type === 'stage' && e.phase === 'editing')).toBe(true);
    expect(
      received.some(
        (e) =>
          e.type === 'agent' && e.event.type === 'activity' && e.event.text === 'Writing game loop',
      ),
    ).toBe(true);

    // Direct binary upload via hostedStudioClient.
    let finalProgress = 0;
    const uploaded = await client.upload<Array<{ id: string }>>(
      `projects/${idA}/assets`,
      { id: 'hero', license: 'CC0-1.0', source: 'client', storage: 'embedded' },
      new Blob([new Uint8Array([9, 8, 7])]),
      (pct) => {
        finalProgress = pct;
      },
      new AbortController().signal,
    );
    expect(finalProgress).toBe(100);
    expect(uploaded[0].id).toBe('hero');

    // Closing client revokes its session; revoking tokenA kills tokenA too.
    unsubscribe();
    await client.close();
    expect((await request('session', { method: 'DELETE', headers: authA })).status).toBe(200);
    expect((await request('state', { headers: authA })).status).toBe(401);
  } finally {
    http.close();
    await registry.close();
  }
});


test('SSE stream caps are enforced atomically across concurrent opens and hostedStudioClient preserves Headers instances', async () => {
  const origin = 'https://studio.example';
  const key = generateSecretKey();
  const owner = getPublicKey(key);
  let releaseOpen!: () => void;
  const openGate = new Promise<void>((resolve) => {
    releaseOpen = resolve;
  });
  let http!: ReturnType<typeof studioHttp>;
  let registry!: OwnerStudios;
  const sessions = new StudioSessions(
    origin,
    (p) => p === owner,
    Date.now,
    (p) => void registry.deactivate(p),
    (id) => http.closeSession(id),
  );
  registry = new OwnerStudios(
    () => [owner],
    async () => {
      await openGate;
      return {
        state: async () => ({ projects: [], model: 'fixture' }),
        subscribe: () => () => {},
        close: async () => {},
      } as unknown as StudioSurface;
    },
  );
  http = studioHttp({ origin, sessions, registry, heartbeatMs: 60000 });
  try {
    const body = JSON.stringify({ nonce: crypto.randomUUID() });
    const proof = finalizeEvent(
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
    const session = await sessions.authorize(
      'Nostr ' + Buffer.from(JSON.stringify(proof)).toString('base64'),
      body,
    );
    const controllers = Array.from({ length: 6 }, () => new AbortController());
    const pending = controllers.map((controller) =>
      http.fetch(
        new Request(origin + '/api/studio/events', {
          headers: { Authorization: 'Bearer ' + session.token, Origin: origin },
          signal: controller.signal,
        }),
      ),
    );
    releaseOpen();
    const responses = await Promise.all(pending);
    const statuses = responses.map((r) => r.status).sort();
    expect(statuses).toEqual([200, 200, 200, 200, 429, 429]);

    // Closing one active stream releases its slot immediately.
    const firstOpen = responses.findIndex((r) => r.status === 200);
    expect(responses[firstOpen].headers.get('content-type')).toBe(
      'text/event-stream; charset=utf-8',
    );
    expect(responses[firstOpen].headers.get('cache-control')).toBe(
      'no-cache, no-store, no-transform',
    );
    expect(responses[firstOpen].headers.get('x-accel-buffering')).toBe('no');
    await responses[firstOpen].body?.cancel();
    const replacement = await http.fetch(
      new Request(origin + '/api/studio/events', {
        headers: {
          Authorization: 'Bearer ' + session.token,
          Origin: origin,
          Accept: 'text/event-stream',
        },
      }),
    );
    expect(replacement.status).toBe(200);
    expect(replacement.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
    expect(replacement.headers.get('cache-control')).toBe('no-cache, no-store, no-transform');
    expect(replacement.headers.get('x-accel-buffering')).toBe('no');
    await replacement.body?.cancel();
    for (const r of responses) if (r.status === 200) await r.body?.cancel();

    // hostedStudioClient preserves Headers instances and tuple arrays when adding Bearer auth.
    const seenHeaders: Array<{ accept: string | null; custom: string | null; auth: string | null }> =
      [];
    const client = hostedStudioClient(
      origin,
      {
        pubkey: owner,
        currentPubkey: () => owner,
        sign: async (_pk, template) => finalizeEvent(template, key),
      },
      async (input, init) => {
        const req = input instanceof Request ? input : new Request(String(input), init);
        if (new URL(req.url).pathname === '/api/studio/state') {
          seenHeaders.push({
            accept: req.headers.get('accept'),
            custom: req.headers.get('x-custom-probe'),
            auth: req.headers.get('authorization'),
          });
        }
        return http.fetch(req);
      },
    );
    const res1 = await client.fetch!(origin + '/api/studio/state', {
      headers: new Headers({ Accept: 'application/json', 'X-Custom-Probe': 'from-headers' }),
    });
    expect(res1.status).toBe(200);
    const res2 = await client.fetch!(origin + '/api/studio/state', {
      headers: [
        ['Accept', 'application/json'],
        ['X-Custom-Probe', 'from-tuples'],
      ],
    });
    expect(res2.status).toBe(200);
    expect(seenHeaders).toHaveLength(2);
    expect(seenHeaders[0].accept).toBe('application/json');
    expect(seenHeaders[0].custom).toBe('from-headers');
    expect(seenHeaders[0].auth).toMatch(/^Bearer [a-f0-9]{64}$/);
    expect(seenHeaders[1].accept).toBe('application/json');
    expect(seenHeaders[1].custom).toBe('from-tuples');
    expect(seenHeaders[1].auth).toMatch(/^Bearer [a-f0-9]{64}$/);
    await client.close();
  } finally {
    http.close();
    await registry.close();
  }
});
