import { z } from 'zod';
import { DiagnosticError, diagnose } from '../../../packages/diagnostics/src';
import type { StudioSurface } from '../surface';
import type { StudioStreamEvent } from '../types';
import { dispatchStudio } from '../dispatch';
import { StudioRequests } from './requests';

const capacityExemptMutation =
  /^(?:signers(?:\/|$)|connections\/(?:remove|test|models|llm-start|llm-read|llm-cancel)|projects\/[^/]+\/(?:stop|refresh-publication))/;

/** Authenticated owner registry. The verified Bearer session selects the private
 * controller; no request may choose its owner, disk path, worker image or executable. */
export class OwnerStudios {
  private stopped = false;
  private owners = new Map<string, Promise<StudioSurface>>();
  private closing = new Map<string, Promise<void>>();
  private limits = new Map<string, { since: number; count: number }>();
  readonly requests: StudioRequests;
  constructor(
    private admitted: () => readonly string[],
    private open: (owner: string) => Promise<StudioSurface>,
    private options: {
      requests?: StudioRequests;
      beforeMutation?: (owner: string) => Promise<void>;
    } = {},
  ) {
    this.requests = options.requests ?? new StudioRequests();
  }
  private rateLimit(account: string) {
    const now = Date.now();
    for (const [key, value] of this.limits) if (now - value.since >= 60000) this.limits.delete(key);
    const limit = this.limits.get(account) ?? { since: now, count: 0 };
    if (++limit.count > 240)
      throw new DiagnosticError('STUDIO_RATE', 'Wait a minute before retrying.');
    this.limits.set(account, limit);
  }
  private async acquire(account: string, verifyActive?: () => void) {
    if (this.stopped)
      throw new DiagnosticError('STUDIO_CLOSED', 'Studio is restarting. Reconnect shortly.');
    if (
      !/^[a-f0-9]{64}$/.test(account) ||
      !(this.admitted().includes('*') || this.admitted().includes(account))
    )
      throw new DiagnosticError('STUDIO_ACCESS', 'This account is not admitted to hosted Studio.');
    await this.closing.get(account);
    if (this.stopped)
      throw new DiagnosticError('STUDIO_CLOSED', 'Studio is restarting. Reconnect shortly.');
    verifyActive?.();
    let owner = this.owners.get(account);
    if (!owner) {
      if (this.owners.size >= 64)
        throw new DiagnosticError(
          'STUDIO_CAPACITY',
          'This host is at its workspace capacity. Try later.',
        );
      owner = Promise.resolve()
        .then(() => this.open('nostr:' + account))
        .catch((error) => {
          this.owners.delete(account);
          throw error;
        });
      this.owners.set(account, owner);
    }
    const studio = await owner;
    if (this.stopped)
      throw new DiagnosticError('STUDIO_CLOSED', 'Studio is restarting. Reconnect shortly.');
    verifyActive?.();
    return studio;
  }
  async read(account: string, path: string, verifyActive?: () => void): Promise<Response> {
    this.rateLimit(account);
    const studio = await this.acquire(account, verifyActive);
    return dispatchStudio(studio, path);
  }
  async mutate(
    account: string,
    path: string,
    body: unknown,
    requestId: string,
    createdAt: number,
    verifyActive?: () => void,
  ): Promise<{ status: number; value: unknown }> {
    this.rateLimit(account);
    z.uuid().parse(requestId);
    const studio = await this.acquire(account, verifyActive);
    const hash = new Bun.CryptoHasher('sha256')
      .update(JSON.stringify({ path, body }))
      .digest('hex');
    return (await this.requests.run(account, requestId, createdAt, hash, async () => {
      try {
        verifyActive?.();
        if (!capacityExemptMutation.test(path)) await this.options.beforeMutation?.(account);
        if (path === 'signers' && (body as { pubkey?: string })?.pubkey !== account)
          throw new DiagnosticError(
            'STUDIO_ACCOUNT',
            'Publication must use the selected shell account.',
          );
        const response = await dispatchStudio(studio, path, body);
        return { status: response.status, value: await response.json() };
      } catch (error) {
        const d = diagnose(error, 'Studio control');
        return {
          status:
            d.code === 'STUDIO_AUTH'
              ? 401
              : d.code === 'STUDIO_ACCESS'
                ? 403
                : d.code === 'STUDIO_BUSY'
                  ? 409
                  : d.code === 'STUDIO_RATE'
                    ? 429
                    : d.code === 'STUDIO_CAPACITY'
                      ? 503
                      : 400,
          value: {
            error: d.code.startsWith('STUDIO_')
              ? d.message
              : 'The workspace operation failed. Inspect the draft status before retrying.',
            code: d.code,
          },
        };
      }
    })) as { status: number; value: unknown };
  }
  async uploadAsset(
    account: string,
    projectId: string,
    metadata: unknown,
    bytes: Uint8Array,
    requestId: string,
    createdAt: number,
    verifyActive?: () => void,
  ): Promise<{ status: number; value: unknown }> {
    this.rateLimit(account);
    z.uuid().parse(requestId);
    const studio = await this.acquire(account, verifyActive);
    const bytesHash = new Bun.CryptoHasher('sha256').update(bytes).digest('hex');
    const hash = new Bun.CryptoHasher('sha256')
      .update(JSON.stringify({ path: `projects/${projectId}/assets`, metadata, bytesHash }))
      .digest('hex');
    return (await this.requests.run(account, requestId, createdAt, hash, async () => {
      try {
        verifyActive?.();
        await this.options.beforeMutation?.(account);
        return { status: 200, value: await studio.importAsset(projectId, metadata, bytes) };
      } catch (error) {
        const d = diagnose(error, 'Studio asset upload');
        return {
          status:
            d.code === 'STUDIO_AUTH'
              ? 401
              : d.code === 'STUDIO_ACCESS'
                ? 403
                : d.code === 'STUDIO_BUSY'
                  ? 409
                  : d.code === 'STUDIO_CAPACITY'
                    ? 503
                    : 400,
          value: {
            error: d.code.startsWith('STUDIO_')
              ? d.message
              : 'Asset import failed. Inspect the draft status before retrying.',
            code: d.code,
          },
        };
      }
    })) as { status: number; value: unknown };
  }
  async subscribe(
    account: string,
    listener: (event: StudioStreamEvent) => void,
    verifyActive?: () => void,
  ) {
    const studio = await this.acquire(account, verifyActive);
    const unsubscribe = studio.subscribe?.(listener) ?? (() => {});
    const initial = await studio.state();
    return { initial, unsubscribe };
  }
  async deactivate(account: string) {
    const existing = this.closing.get(account);
    if (existing) return existing;
    const owner = this.owners.get(account);
    if (!owner) return;
    const closing = (async () => {
      try {
        await (await owner).close();
      } finally {
        if (this.owners.get(account) === owner) this.owners.delete(account);
        this.closing.delete(account);
      }
    })();
    this.closing.set(account, closing);
    return closing;
  }
  async close() {
    this.stopped = true;
    await Promise.allSettled([...this.owners.values()].map(async (s) => (await s).close()));
    await this.requests.drain();
    this.requests.close();
  }
}
