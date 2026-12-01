import { MAX_ASSET_BYTES } from '@soytec/creator/assets';
import { readBytes } from '@soytec/runtime/bytes';
import { DiagnosticError, diagnose } from '@soytec/protocol/diagnostics';
import {
  CONTRACT_VERSION_HEADER,
  HOSTED_STUDIO_CONTRACT_VERSION,
} from '@soytec/service-contracts/version';
import type { StudioStreamEvent } from '../types';
import type { StudioSessions } from './sessions';
import type { OwnerStudios } from './owners';
import type { HostedPreviews } from './previews';

const encoder = new TextEncoder();

function sseFrame(event: StudioStreamEvent) {
  return encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
}

function errorStatus(code: string) {
  if (code === 'STUDIO_AUTH') return 401;
  if (code === 'STUDIO_ACCESS') return 403;
  if (code === 'STUDIO_REPLAY' || code === 'STUDIO_BUSY') return 409;
  if (code === 'STUDIO_RATE') return 429;
  if (code === 'STUDIO_CAPACITY') return 503;
  return 400;
}

/** Direct NIP-98 HTTPS + Bearer session + SSE event stream for Hosted Studio. */
export function studioHttp(options: {
  origin: string;
  sessions: StudioSessions;
  registry: OwnerStudios;
  previews?: HostedPreviews;
  heartbeatMs?: number;
}) {
  const headers = {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    [CONTRACT_VERSION_HEADER]: String(HOSTED_STUDIO_CONTRACT_VERSION),
  };
  let authorizations = 0,
    windowStart = Date.now(),
    uploads = 0;
  const activeStreams = new Map<string, Set<{ owner: string; close: () => void }>>();
  let totalStreams = 0;

  const ownerStreamCount = (owner: string) => {
    let count = 0;
    for (const set of activeStreams.values())
      for (const entry of set) if (entry.owner === owner) count++;
    return count;
  };
  const closeSession = (sessionId: string) => {
    const set = activeStreams.get(sessionId);
    if (!set) return;
    for (const entry of [...set]) entry.close();
  };
  const closeAllStreams = () => {
    for (const sessionId of [...activeStreams.keys()]) closeSession(sessionId);
  };

  const fetch = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const json = (value: unknown, status = 200) => Response.json(value, { status, headers });
    if (
      url.origin !== options.origin ||
      (request.headers.has('Origin') && request.headers.get('Origin') !== options.origin) ||
      request.headers.get('Sec-Fetch-Site') === 'cross-site'
    )
      return json({ error: 'Forbidden origin.' }, 403);
    if (options.previews && url.pathname.startsWith('/api/studio/preview/'))
      return options.previews.fetch(request);
    try {
      const requestedContract = request.headers.get(CONTRACT_VERSION_HEADER);
      if (
        requestedContract !== null &&
        requestedContract !== String(HOSTED_STUDIO_CONTRACT_VERSION)
      )
        return json(
          {
            error: `Unsupported Studio contract version "${requestedContract}". Reload the tab to upgrade to v${HOSTED_STUDIO_CONTRACT_VERSION}.`,
            code: 'CONTRACT_VERSION_MISMATCH',
          },
          426,
        );
      if (url.pathname === '/api/studio/config' && request.method === 'GET')
        return json({
          mode: 'hosted',
          transport: 'https-sse',
          contractVersion: HOSTED_STUDIO_CONTRACT_VERSION,
        });
      if (url.pathname === '/api/studio/session' && request.method === 'POST') {
        if (Date.now() - windowStart > 60000) {
          windowStart = Date.now();
          authorizations = 0;
        }
        if (++authorizations > 60)
          return json({ error: 'Too many connection attempts. Try again in a minute.' }, 429);
        const body = new TextDecoder().decode(await readBytes(new Response(request.body), 1024));
        const session = await options.sessions.authorize(
          request.headers.get('Authorization') ?? '',
          body,
        );
        return json({ token: session.token, expires: session.expires });
      }
      const token = request.headers.get('Authorization')?.match(/^Bearer ([a-f0-9]{64})$/)?.[1] ?? '';
      const session = options.sessions.bearer(token);
      const verifyActive = () => {
        if (options.sessions.bearer(token).owner !== session.owner)
          throw new DiagnosticError('STUDIO_AUTH', 'Reconnect Studio using the selected shell account.');
      };
      if (url.pathname === '/api/studio/session' && request.method === 'DELETE') {
        closeSession(session.id);
        options.sessions.revoke(session.id);
        return json({ ok: true });
      }
      if (url.pathname === '/api/studio/events' && request.method === 'GET') {
        if (totalStreams >= 64 || ownerStreamCount(session.owner) >= 4)
          return json({ error: 'Too many active Studio event streams.' }, 429);
        let closed = false;
        let heartbeat: ReturnType<typeof setInterval> | undefined;
        let unsubscribe: (() => void) | undefined;
        let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
        let send: ((event: StudioStreamEvent) => void) | undefined;
        const entry = {
          owner: session.owner,
          close: () => {
            if (closed) return;
            closed = true;
            if (heartbeat) clearInterval(heartbeat);
            request.signal.removeEventListener('abort', entry.close);
            unsubscribe?.();
            unsubscribe = undefined;
            const set = activeStreams.get(session.id);
            if (set) {
              set.delete(entry);
              if (!set.size) activeStreams.delete(session.id);
            }
            totalStreams = Math.max(0, totalStreams - 1);
            try {
              streamController?.close();
            } catch {
              /* stream already closed */
            }
          },
        };
        // Reserve the slot synchronously before awaiting owner init to prevent TOCTOU overflow.
        let set = activeStreams.get(session.id);
        if (!set) {
          set = new Set();
          activeStreams.set(session.id, set);
        }
        set.add(entry);
        totalStreams++;
        request.signal.addEventListener('abort', entry.close, { once: true });
        let initial;
        try {
          if (request.signal.aborted) {
            entry.close();
            return new Response(null, { status: 499, headers });
          }
          const subscription = await options.registry.subscribe(
            session.owner,
            (event) => send?.(event),
            verifyActive,
          );
          if (closed) {
            subscription.unsubscribe();
            throw new DiagnosticError(
              'STUDIO_AUTH',
              'Reconnect Studio using the selected shell account.',
            );
          }
          initial = subscription.initial;
          unsubscribe = subscription.unsubscribe;
        } catch (error) {
          entry.close();
          throw error;
        }
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            streamController = controller;
            if (closed || request.signal.aborted) {
              entry.close();
              return;
            }
            send = (event) => {
              if (closed) return;
              try {
                controller.enqueue(sseFrame(event));
              } catch {
                entry.close();
              }
            };
            heartbeat = setInterval(() => {
              if (closed) return;
              try {
                verifyActive();
                controller.enqueue(encoder.encode(': keepalive\n\n'));
              } catch {
                entry.close();
              }
            }, options.heartbeatMs ?? 25000);
            heartbeat.unref?.();
            send({ type: 'state', state: initial });
          },
          cancel() {
            entry.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-store, no-transform',
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'no-referrer',
            'X-Accel-Buffering': 'no',
          },
        });
      }
      if (!url.pathname.startsWith('/api/studio/')) return json({ error: 'Not found.' }, 404);
      const dispatchPath = url.pathname.slice('/api/studio/'.length);
      if (!dispatchPath) return json({ error: 'Not found.' }, 404);

      if (request.method === 'GET') {
        const response = await options.registry.read(
          session.owner,
          dispatchPath + url.search,
          verifyActive,
        );
        const resultHeaders = new Headers(response.headers);
        const contentType = resultHeaders.get('content-type') ?? 'application/octet-stream';
        resultHeaders.set('Cache-Control', 'no-store');
        resultHeaders.set('X-Content-Type-Options', 'nosniff');
        resultHeaders.set('Referrer-Policy', 'no-referrer');
        resultHeaders.set(
          'Content-Security-Policy',
          contentType.startsWith('application/json')
            ? "default-src 'none'; frame-ancestors 'none'"
            : "default-src 'none'; sandbox",
        );
        return new Response(response.body, { status: response.status, headers: resultHeaders });
      }

      if (request.method === 'POST') {
        const requestId = request.headers.get('X-Request-ID') ?? '';
        if (!/^[a-f0-9-]{36}$/.test(requestId))
          return json({ error: 'Missing request ID.', code: 'STUDIO_REQUEST' }, 400);
        const rawTime = request.headers.get('X-Request-Time');
        const createdAt = rawTime === null ? Date.now() : Number(rawTime);
        if (!Number.isSafeInteger(createdAt))
          return json({ error: 'Invalid request timestamp.', code: 'STUDIO_REQUEST' }, 400);

        const assetUpload = /^projects\/([a-f0-9-]{36})\/assets$/.exec(dispatchPath);
        if (assetUpload) {
          if (request.headers.get('Content-Type') !== 'application/octet-stream')
            return json({ error: 'Binary asset upload required.', code: 'STUDIO_REQUEST' }, 400);
          const rawMetadata = request.headers.get('X-Asset-Info') ?? '';
          if (!rawMetadata || rawMetadata.length > 8192)
            return json({ error: 'Asset metadata is required and bounded.', code: 'STUDIO_REQUEST' }, 400);
          if (uploads >= 4)
            return json({ error: 'Upload service busy. Retry shortly.', code: 'STUDIO_RATE' }, 429);
          uploads++;
          try {
            const metadata = JSON.parse(decodeURIComponent(rawMetadata));
            const bytes = await readBytes(new Response(request.body), MAX_ASSET_BYTES);
            // A session can be revoked while the body is streaming.
            verifyActive();
            const result = await options.registry.uploadAsset(
              session.owner,
              assetUpload[1],
              metadata,
              bytes,
              requestId,
              createdAt,
              verifyActive,
            );
            return json(result.value, result.status);
          } finally {
            uploads--;
          }
        }

        if (request.headers.get('Content-Type') !== 'application/json')
          return json({ error: 'JSON request required.', code: 'STUDIO_REQUEST' }, 400);
        const limit = /^signers\/[a-f0-9-]{36}$/.test(dispatchPath)
          ? 128 * 1024
          : dispatchPath === 'connections/llm-start'
            ? 8 * 1024 * 1024
            : 64 * 1024;
        const raw = await readBytes(new Response(request.body), limit);
        verifyActive();
        const body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
        const result = await options.registry.mutate(
          session.owner,
          dispatchPath + url.search,
          body,
          requestId,
          createdAt,
          verifyActive,
        );
        return json(result.value, result.status);
      }

      return json({ error: 'Method not allowed.' }, 405);
    } catch (error) {
      const d = diagnose(error, 'Studio request');
      return json(
        {
          error: d.code.startsWith('STUDIO_')
            ? d.message
            : 'The workspace operation failed. Inspect the draft status before retrying.',
          code: d.code,
        },
        errorStatus(d.code),
      );
    }
  };

  return { fetch, closeSession, close: closeAllStreams };
}
