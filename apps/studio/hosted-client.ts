import type { EventTemplate, NostrEvent } from 'nostr-tools';
import { sha256 } from '../../packages/protocol/src/artifact';
import type { StudioClient } from './local-client';
import type { StudioStreamEvent } from './types';

type Account = {
  pubkey: string;
  currentPubkey: () => string | undefined;
  sign: (pubkey: string, template: EventTemplate) => Promise<NostrEvent>;
};

export function parseSseChunk(
  buffer: string,
  emit: (event: StudioStreamEvent) => void,
): string {
  const normalized = buffer.replace(/\r\n/g, '\n');
  const blocks = normalized.split('\n\n');
  const remainder = blocks.pop() ?? '';
  for (const block of blocks) {
    const dataLines: string[] = [];
    for (const line of block.split('\n')) {
      if (!line || line.startsWith(':')) continue;
      if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
    if (!dataLines.length) continue;
    const parsed = JSON.parse(dataLines.join('\n')) as StudioStreamEvent;
    if (parsed && typeof parsed === 'object' && typeof parsed.type === 'string') emit(parsed);
  }
  return remainder;
}

/** The shell signs one NIP-98 kind-27235 authorization to mint a tab-scoped Bearer session.
 * All workspace operations, binary uploads, previews and live SSE events flow directly over HTTPS.
 * Publication signing remains a separate exact-event request to the selected shell account. */
export function hostedStudioClient(
  origin: string,
  account: Account,
  fetchImpl: (input: string | URL | Request, init?: RequestInit) => Promise<Response> = globalThis.fetch,
): StudioClient & { close: () => Promise<void> } {
  const parsedOrigin = new URL(origin);
  if (parsedOrigin.protocol !== 'https:' || parsedOrigin.origin !== origin)
    throw new Error('Hosted Studio requires a canonical HTTPS origin.');
  let session: { token: string; expires: number } | undefined;
  let pending: Promise<void> | undefined;
  let closed = false;
  let connectionError: Error | undefined;
  const lifetime = new AbortController();
  const assertAccount = () => {
    if (closed || account.currentPubkey() !== account.pubkey)
      throw new Error('Studio account changed. Reconnect with the selected account.');
  };
  const connect = async () => {
    assertAccount();
    if (connectionError) throw connectionError;
    if (session && session.expires > Date.now()) return;
    if (session) throw new Error('Your Studio session expired. Reconnect before continuing.');
    await (pending ??= (async () => {
      const body = JSON.stringify({ nonce: crypto.randomUUID() });
      const url = origin + '/api/studio/session';
      const event = await account.sign(account.pubkey, {
        kind: 27235,
        content: '',
        created_at: Math.floor(Date.now() / 1000),
        tags: [
          ['u', url],
          ['method', 'POST'],
          ['payload', await sha256(body)],
        ],
      });
      assertAccount();
      const response = await fetchImpl(url, {
        method: 'POST',
        body,
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Nostr ' + btoa(JSON.stringify(event)),
        },
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(10000)]),
      });
      const grant = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(grant.error ?? 'Could not authorize Studio.');
      if (!/^[a-f0-9]{64}$/.test(grant.token) || !Number.isSafeInteger(grant.expires))
        throw new Error('Invalid Studio session.');
      if (closed || account.currentPubkey() !== account.pubkey) {
        await fetchImpl(url, {
          method: 'DELETE',
          headers: { Authorization: 'Bearer ' + grant.token },
          cache: 'no-store',
          credentials: 'omit',
          redirect: 'error',
          referrerPolicy: 'no-referrer',
          signal: AbortSignal.timeout(5000),
          keepalive: true,
        }).catch(() => {});
        assertAccount();
      }
      session = { token: grant.token, expires: grant.expires };
    })()
      .catch((error) => {
        connectionError = error instanceof Error ? error : new Error('Could not connect Studio.');
        throw connectionError;
      })
      .finally(() => {
        pending = undefined;
      }));
  };
  const authenticatedFetch = async (target: string, init: RequestInit = {}): Promise<Response> => {
    const resolved = new URL(target, origin);
    if (resolved.origin !== origin || !resolved.pathname.startsWith('/api/studio/'))
      throw new Error('Hosted Studio requests must stay on the Studio API origin.');
    await connect();
    assertAccount();
    const headers = new Headers(init.headers);
    headers.set('Authorization', 'Bearer ' + session!.token);
    const response = await fetchImpl(resolved.href, {
      ...init,
      headers,
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      signal: AbortSignal.any([lifetime.signal, init.signal ?? AbortSignal.timeout(30000)]),
    });
    assertAccount();
    return response;
  };
  const api = async <T>(path: string, body?: unknown): Promise<T> => {
    const response = await authenticatedFetch(origin + '/api/studio/' + path, {
      method: body === undefined ? 'GET' : 'POST',
      ...(body !== undefined
        ? {
            headers: {
              'Content-Type': 'application/json',
              'X-Request-ID': crypto.randomUUID(),
              'X-Request-Time': String(Date.now()),
            },
            body: JSON.stringify(body),
          }
        : {}),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error ?? 'Studio could not complete that action.');
    return result as T;
  };
  const subscribe: NonNullable<StudioClient['subscribe']> = (onEvent, onError) => {
    let active = true;
    let attempt = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let current = new AbortController();
    const stop = () => {
      active = false;
      clearTimeout(retryTimer);
      current.abort();
    };
    const stream = async () => {
      while (active && !closed) {
        current = new AbortController();
        const signal = AbortSignal.any([lifetime.signal, current.signal]);
        try {
          await connect();
          assertAccount();
          const response = await fetchImpl(origin + '/api/studio/events', {
            method: 'GET',
            headers: {
              Authorization: 'Bearer ' + session!.token,
              Accept: 'text/event-stream',
            },
            cache: 'no-store',
            credentials: 'omit',
            redirect: 'error',
            referrerPolicy: 'no-referrer',
            signal,
          });
          if (response.status === 401 || response.status === 403) {
            const payload = await response.json().catch(() => ({}));
            if (active)
              onError?.(
                new Error(payload.error ?? 'Reconnect Studio using the selected shell account.'),
              );
            return;
          }
          if (!response.ok || !response.body)
            throw new Error('Studio event stream unavailable.');
          attempt = 0;
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done || !active) break;
              buffer = parseSseChunk(
                buffer + decoder.decode(value, { stream: true }),
                (event) => {
                  if (active) onEvent(event);
                },
              );
            }
          } finally {
            await reader.cancel().catch(() => {});
          }
        } catch (error) {
          if (!active || closed || signal.aborted) return;
          const err = error instanceof Error ? error : new Error('Studio event stream disconnected.');
          onError?.(err);
          if (connectionError) return;
        }
        if (!active || closed) return;
        const delay = Math.min(500 * 2 ** Math.min(attempt++, 4), 5000);
        await new Promise<void>((resolve) => {
          retryTimer = setTimeout(resolve, delay);
        });
      }
    };
    void stream();
    return stop;
  };
  return {
    mode: 'hosted',
    api,
    url: (path) => origin + '/api/studio/' + path,
    token: () => session?.token ?? '',
    fetch: authenticatedFetch,
    subscribe,
    media: async (path) => {
      const response = await authenticatedFetch(origin + '/api/studio/' + path);
      if (!response.ok) throw new Error('Could not load this draft’s media.');
      return response.blob();
    },
    upload: async (path, metadata, file, progress, signal) => {
      progress(0);
      const response = await authenticatedFetch(origin + '/api/studio/' + path, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Asset-Info': encodeURIComponent(JSON.stringify(metadata)),
          'X-Request-ID': crypto.randomUUID(),
          'X-Request-Time': String(Date.now()),
        },
        body: file,
        signal,
      });
      const value = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(value.error ?? 'Asset import failed.');
      progress(100);
      return value;
    },
    close: async () => {
      if (closed) return;
      closed = true;
      lifetime.abort();
      const active = session;
      session = undefined;
      if (active) {
        await fetchImpl(origin + '/api/studio/session', {
          method: 'DELETE',
          headers: { Authorization: 'Bearer ' + active.token },
          cache: 'no-store',
          credentials: 'omit',
          redirect: 'error',
          referrerPolicy: 'no-referrer',
          signal: AbortSignal.timeout(5000),
          keepalive: true,
        }).catch(() => {});
      }
    },
  };
}
