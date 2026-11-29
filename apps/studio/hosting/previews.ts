import { resolve } from 'node:path';
import { z } from 'zod';
import { MAX_READ_ARTIFACT_BYTES, sha256 } from '../../../packages/protocol/src/artifact';
import { builtRequirements } from '../../../packages/publish/src/artifact';
import { regularFile } from '../../../packages/publish/src/project';
import { assetBytes, readAssets } from '../../../packages/assets/src';
import { relatedAssetHtml } from '../../../packages/assets/src/related';
import { DiagnosticError } from '../../../packages/diagnostics/src';
import { draftPreviewRevisionSchema, type DraftPreviewRevision } from '../preview-contract';
import type { StudioSessions } from './sessions';

export { draftPreviewRevisionSchema, type DraftPreviewRevision };

const relayUrl = z
  .string()
  .max(2048)
  .transform((value) => new URL(value))
  .refine(
    (url) => ['ws:', 'wss:'].includes(url.protocol) && !url.username && !url.password && !url.hash,
  )
  .transform((url) => url.href);

const previewConfigSchema = z.object({
  title: z.string().max(256).optional(),
  previewId: z.uuid(),
  entry: z.enum(['index.html', 'dist/index.html']),
  requires: z
    .array(z.string().regex(/^[a-z]+$/))
    .max(32)
    .default([]),
  relays: z.array(relayUrl).max(8).default([]),
  servers: z.array(z.url().max(2048)).max(8).default([]),
});

const decoder = new TextDecoder('utf-8', { fatal: true });

async function readDraftPreview(directory: string) {
  const configBytes = await regularFile(directory, 'napplet.json', 16384);
  const configText = decoder.decode(configBytes);
  const config = previewConfigSchema.parse(JSON.parse(configText));
  const originalBytes = await regularFile(directory, config.entry, MAX_READ_ARTIFACT_BYTES);
  const managed = await readAssets(directory);
  const bytes = await relatedAssetHtml(originalBytes, managed);
  if (bytes.length > MAX_READ_ARTIFACT_BYTES)
    throw new DiagnosticError('STUDIO_PREVIEW', 'This draft exceeds the preview size limit.');
  const artifactHash = await sha256(bytes);
  const info: DraftPreviewRevision = {
    id: await sha256(`${artifactHash}:${configText}:${JSON.stringify(managed)}`),
    title: config.title ?? 'Draft preview',
    artifactHash,
    hostIdentity: `hosted-preview:${config.previewId}:${artifactHash}`,
    requires: [
      ...new Set([
        ...config.requires,
        ...(managed.assets.some((asset) => asset.storage === 'external') ? ['resource'] : []),
        ...(config.entry === 'dist/index.html' ? await builtRequirements(bytes) : []),
      ]),
    ],
    relays: config.relays,
    servers: config.servers,
    uploadServers: config.servers,
    assets: managed.assets.map((asset) => ({ hash: asset.hash, mime: asset.mime })),
  };
  return { info, bytes };
}

/** Serves verified built draft HTML bytes and declared local preview assets directly
 * to the shell's native NIP-5D player without spawning per-draft loopback servers.
 * Raw draft HTML is never served as an executable HTML page. */
export class HostedPreviews {
  private previews = new Map<string, { owner: string; directory: string }>();
  constructor(
    private origin: string,
    private sessions: StudioSessions,
  ) {}
  async open(owner: string, directory: string) {
    if (this.previews.size >= 128)
      throw new DiagnosticError(
        'STUDIO_PREVIEW',
        'The host has too many open previews. Try again later.',
      );
    const id = crypto.randomUUID();
    this.previews.set(id, { owner, directory: resolve(directory) });
    return {
      url: this.origin + '/api/studio/preview/' + id + '/',
      stop: () => {
        this.previews.delete(id);
      },
    };
  }
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const headers = {
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    };
    const forbidden = () =>
      new Response('Reconnect Studio to open this private preview.', { status: 403, headers });
    const unauthorized = () =>
      new Response('Reconnect Studio to open this private preview.', { status: 401, headers });
    const notFound = () => new Response('Preview resource not found.', { status: 404, headers });
    if (
      request.method !== 'GET' ||
      url.origin !== this.origin ||
      (request.headers.has('Origin') && request.headers.get('Origin') !== this.origin) ||
      request.headers.get('Sec-Fetch-Site') === 'cross-site'
    )
      return forbidden();
    const token = request.headers.get('Authorization')?.match(/^Bearer ([a-f0-9]{64})$/)?.[1] ?? '';
    let session;
    try {
      session = this.sessions.bearer(token);
    } catch {
      return unauthorized();
    }
    const match = /^\/api\/studio\/preview\/([a-f0-9-]{36})(\/.*)$/.exec(url.pathname);
    if (!match) return notFound();
    const [, id, path] = match;
    const entry = this.previews.get(id);
    if (!entry || entry.owner !== session.owner) return forbidden();
    try {
      if (path === '/revision') {
        const current = await readDraftPreview(entry.directory);
        return Response.json(current.info, {
          headers: {
            ...headers,
            'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
          },
        });
      }
      const artifact = /^\/artifacts\/([a-f0-9]{64})$/.exec(path);
      if (artifact) {
        const current = await readDraftPreview(entry.directory);
        if (artifact[1] !== current.info.artifactHash) return notFound();
        return new Response(new Uint8Array(current.bytes), {
          headers: {
            ...headers,
            'Content-Type': 'application/octet-stream',
            'Content-Security-Policy': "default-src 'none'; sandbox",
          },
        });
      }
      const assetMatch = /^\/assets\/([a-f0-9]{64})$/.exec(path);
      if (assetMatch) {
        const asset = (await readAssets(entry.directory)).assets.find(
          (item) => item.hash === assetMatch[1],
        );
        if (!asset) return notFound();
        const bytes = await assetBytes(entry.directory, asset);
        return new Response(new Uint8Array(bytes), {
          headers: {
            ...headers,
            'Content-Type': asset.mime,
            'Content-Security-Policy': "default-src 'none'; sandbox",
          },
        });
      }
      return notFound();
    } catch {
      return new Response('Private preview is unavailable.', { status: 400, headers });
    }
  }
  close() {
    this.previews.clear();
  }
}
