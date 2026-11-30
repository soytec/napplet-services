import { describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { EncryptionMode } from '@contextvm/sdk/core';
import { ApplesauceRelayPool } from '@contextvm/sdk/relay';
import { PrivateKeySigner } from '@contextvm/sdk/signer';
import { NostrClientTransport } from '@contextvm/sdk/transport';
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  SimplePool,
  verifyEvent,
  type Filter,
  type NostrEvent,
} from 'nostr-tools';
import {
  buildCashuDirectPaymentTags,
  CEP15_COMMON_SCHEMA_NAMESPACE,
  createBuilderCvmClient,
  NAPPLET_CVM_PROTOCOL,
  parseBuilderAnnouncementTags,
  PMI_CASHU_V4_DIRECT,
  PMI_LIGHTNING_BOLT11,
} from '@soytec/service-contracts/builder-cvm';
import {
  BuilderPaymentRegistry,
  CashuMintPaymentAdapter,
  LightningBolt11PaymentAdapter,
  TestCashuPaymentAdapter,
  TestLightningPaymentAdapter,
} from './payment-adapter.ts';
import { BuilderCvmService, NostrRelayPublicationPort } from './service.ts';
import { startBuilderCvmServer } from './server.ts';
import { BuilderCvmStore } from './store.ts';
import { DeterministicFixtureWorkerAdapter } from './worker-adapter.ts';

function matchesFilter(event: NostrEvent, filter: Filter): boolean {
  if (filter.ids && !filter.ids.includes(event.id)) return false;
  if (filter.authors && !filter.authors.includes(event.pubkey)) return false;
  if (filter.kinds && !filter.kinds.includes(event.kind)) return false;
  if (filter.since !== undefined && event.created_at < filter.since) return false;
  if (filter.until !== undefined && event.created_at > filter.until) return false;
  for (const [key, values] of Object.entries(filter)) {
    if (!key.startsWith('#') || !Array.isArray(values)) continue;
    const tagName = key.slice(1);
    const allowed = values as string[];
    const matchesTag = event.tags.some((t) => t[0] === tagName && allowed.includes(t[1]));
    if (!matchesTag) return false;
  }
  return true;
}

/** Lightweight local NIP-01 WebSocket relay for deterministic encrypted ContextVM E2E tests. */
function startLocalNostrRelay() {
  const events: NostrEvent[] = [];
  const subs = new Map<
    Bun.ServerWebSocket<unknown>,
    Map<string, Filter[]>
  >();

  const storeEvent = (ev: NostrEvent) => {
    if (events.some((e) => e.id === ev.id)) return;
    // Replaceable events (10000-19999)
    if (ev.kind >= 10000 && ev.kind < 20000) {
      for (let i = events.length - 1; i >= 0; i--) {
        if (events[i].kind === ev.kind && events[i].pubkey === ev.pubkey) {
          events.splice(i, 1);
        }
      }
    }
    // Parameterized replaceable events (30000-39999)
    if (ev.kind >= 30000 && ev.kind < 40000) {
      const d = ev.tags.find((t) => t[0] === 'd')?.[1] ?? '';
      for (let i = events.length - 1; i >= 0; i--) {
        if (
          events[i].kind === ev.kind &&
          events[i].pubkey === ev.pubkey &&
          (events[i].tags.find((t) => t[0] === 'd')?.[1] ?? '') === d
        ) {
          events.splice(i, 1);
        }
      }
    }
    // Ephemeral events (20000-29999) are forwarded live without persistence
    if (ev.kind < 20000 || ev.kind >= 30000) {
      events.push(ev);
    }
  };

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req, srv) {
      if (srv.upgrade(req)) return;
      return new Response('local test nostr relay');
    },
    websocket: {
      open(ws) {
        subs.set(ws, new Map());
      },
      close(ws) {
        subs.delete(ws);
      },
      message(ws, raw) {
        let msg: unknown[];
        try {
          msg = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw)) as unknown[];
        } catch {
          return;
        }
        const type = msg[0];
        if (type === 'EVENT') {
          const ev = msg[1] as NostrEvent;
          if (!ev || !verifyEvent(ev)) {
            ws.send(JSON.stringify(['OK', ev?.id ?? '', false, 'invalid: signature']));
            return;
          }
          storeEvent(ev);
          ws.send(JSON.stringify(['OK', ev.id, true, '']));
          for (const [peer, peerSubs] of subs.entries()) {
            for (const [subId, filters] of peerSubs.entries()) {
              if (filters.some((f) => matchesFilter(ev, f))) {
                peer.send(JSON.stringify(['EVENT', subId, ev]));
              }
            }
          }
        } else if (type === 'REQ') {
          const subId = String(msg[1]);
          const filters = msg.slice(2) as Filter[];
          subs.get(ws)?.set(subId, filters);
          for (const ev of events) {
            if (filters.some((f) => matchesFilter(ev, f))) {
              ws.send(JSON.stringify(['EVENT', subId, ev]));
            }
          }
          ws.send(JSON.stringify(['EOSE', subId]));
        } else if (type === 'CLOSE') {
          subs.get(ws)?.delete(String(msg[1]));
        }
      },
    },
  });

  return {
    url: `ws://127.0.0.1:${server.port}`,
    events,
    close: () => server.stop(true),
  };
}

/**
 * NostrClientTransport subclass attaching per-request CEP-8 `pmi`/`payment_interaction`/`direct_payment`
 * tags inside the encrypted signed ContextVM event.
 */
class BuilderCvmClientTransport extends NostrClientTransport {
  private nextExtraTags: string[][] = [];

  setNextRequestTags(tags: string[][]): void {
    this.nextExtraTags = tags.map((t) => [...t]);
  }

  protected override sendMcpMessage(
    message: Parameters<NostrClientTransport['send']>[0],
    recipientPublicKey: string,
    kind: number,
    tags?: NostrEvent['tags'],
    isEncrypted?: boolean,
    onEventCreated?: (eventId: string) => void,
    giftWrapKind?: number,
  ): Promise<string> {
    let outboundTags = tags ? tags.map((t) => [...t]) : [];
    if (this.nextExtraTags.length > 0) {
      const extra = this.nextExtraTags;
      this.nextExtraTags = [];
      const extraNames = new Set(extra.map((t) => t[0]));
      outboundTags = [...outboundTags.filter((t) => !extraNames.has(t[0])), ...extra];
    }
    return super.sendMcpMessage(
      message,
      recipientPublicKey,
      kind,
      outboundTags,
      isEncrypted,
      onEventCreated,
      giftWrapKind,
    );
  }
}

async function connectEncryptedClient(relayUrl: string, serverPubkey: string, secretKeyBytes: Uint8Array) {
  const secretHex = Buffer.from(secretKeyBytes).toString('hex');
  const signer = new PrivateKeySigner(secretHex);
  const pool = new ApplesauceRelayPool([relayUrl]);
  const transport = new BuilderCvmClientTransport({
    signer,
    serverPubkey,
    relayHandler: pool,
    encryptionMode: EncryptionMode.REQUIRED,
    logLevel: 'silent',
    oversizedTransfer: { enabled: false },
  });
  const mcpClient = new Client({ name: 'builder-cvm-e2e-client', version: '1.0.0' }, { capabilities: {} });
  await mcpClient.connect(transport);

  const builderClient = createBuilderCvmClient({
    async callTool(name, args, options) {
      if (options?.eventTags?.length) {
        transport.setNextRequestTags(options.eventTags);
      }
      return await mcpClient.callTool({ name, arguments: args });
    },
  });

  return {
    pubkey: getPublicKey(secretKeyBytes),
    mcpClient,
    builderClient,
    close: async () => {
      await mcpClient.close().catch(() => undefined);
      await pool.disconnect().catch(() => undefined);
    },
  };
}

describe('Encrypted ContextVM end-to-end over local Nostr relay', () => {
  test('CEP-4 encryption, CEP-6 11316/11317, CEP-8 Cashu direct top_up, CEP-15 schema hashes, CEP-17 10002, multi-identity isolation & user-signed publication', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'soy-builder-e2e-'));
    const relay = startLocalNostrRelay();
    const store = new BuilderCvmStore(join(dir, 'builder.sqlite'));
    const serverSigner = new PrivateKeySigner(Buffer.from(generateSecretKey()).toString('hex'));

    const service = new BuilderCvmService({
      mode: 'development',
      store,
      worker: new DeterministicFixtureWorkerAdapter(),
      payments: new BuilderPaymentRegistry([
        new TestCashuPaymentAdapter('02'.repeat(32)),
        new TestLightningPaymentAdapter(),
      ]),
      publicationRelays: new NostrRelayPublicationPort([relay.url]),
      allowDevelopmentFaucet: true,
      enablePublication: true,
    });

    const running = await startBuilderCvmServer({
      service,
      signer: serverSigner,
      relays: [relay.url],
      publicRelays: [relay.url],
      announce: true,
      logLevel: 'silent',
    });

    const aliceSk = generateSecretKey();
    const bobSk = generateSecretKey();
    let alice: Awaited<ReturnType<typeof connectEncryptedClient>> | undefined;
    let bob: Awaited<ReturnType<typeof connectEncryptedClient>> | undefined;

    try {
      // Allow announcement events (11316, 11317, 10002) to land on relay
      await new Promise((r) => setTimeout(r, 150));

      const lookup = new SimplePool();
      let ann11316: NostrEvent[];
      let ann11317: NostrEvent[];
      let relayList10002: NostrEvent[];
      try {
        [ann11316, ann11317, relayList10002] = await Promise.all([
          lookup.querySync([relay.url], { kinds: [11316], authors: [running.pubkey] }),
          lookup.querySync([relay.url], { kinds: [11317], authors: [running.pubkey] }),
          lookup.querySync([relay.url], { kinds: [10002], authors: [running.pubkey] }),
        ]);
      } finally {
        lookup.close([relay.url]);
      }

      // Verify CEP-6 (11316/11317), CEP-8 (pmi/cap), CEP-15 (i/k/t), CEP-17 (10002)
      expect(ann11316).toHaveLength(1);
      expect(verifyEvent(ann11316[0])).toBe(true);
      expect(ann11317).toHaveLength(1);
      expect(verifyEvent(ann11317[0])).toBe(true);
      expect(relayList10002).toHaveLength(1);
      expect(relayList10002[0].tags.some((t) => t[0] === 'r' && t[1] === relay.url)).toBe(true);

      const parsedServerAnn = parseBuilderAnnouncementTags(ann11316[0].tags);
      expect(parsedServerAnn.pmis).toContain(PMI_CASHU_V4_DIRECT);
      expect(parsedServerAnn.pmis).toContain(PMI_LIGHTNING_BOLT11);
      expect(parsedServerAnn.topUpCap).toEqual({ minimum: '10', maximum: '100000', unit: 'sat' });

      const parsedToolsAnn = parseBuilderAnnouncementTags(ann11317[0].tags);
      expect(parsedToolsAnn.hasCommonSchemaMarker).toBe(true);
      expect(parsedToolsAnn.categories).toContain(NAPPLET_CVM_PROTOCOL);
      expect(parsedToolsAnn.commonSchemas.start_session).toMatch(/^[a-f0-9]{64}$/);
      expect(parsedToolsAnn.commonSchemas.publication).toMatch(/^[a-f0-9]{64}$/);

      // Connect Alice & Bob over encrypted ContextVM (CEP-4 EncryptionMode.REQUIRED)
      alice = await connectEncryptedClient(relay.url, running.pubkey, aliceSk);
      bob = await connectEncryptedClient(relay.url, running.pubkey, bobSk);

      // Verify tools/list carries matching CEP-15 schema hashes
      const listed = await alice.mcpClient.listTools();
      for (const tool of listed.tools) {
        const meta = (tool._meta ?? {}) as Record<string, { schemaHash?: string }>;
        const hash = meta[CEP15_COMMON_SCHEMA_NAMESPACE]?.schemaHash;
        expect(hash).toBe(parsedToolsAnn.commonSchemas[tool.name]);
      }

      // Alice calls service_info -> faucet -> encrypted CEP-8 Cashu direct top_up
      const info = await alice.builderClient.serviceInfo();
      expect(info.protocol).toBe(NAPPLET_CVM_PROTOCOL);
      expect(info.availability.developmentFaucetAvailable).toBe(true);

      const faucet = await alice.builderClient.developmentFaucet({ amount: '1200' });
      expect(faucet.status).toBe('ok');
      const token = String(faucet.token);

      const topUp = await alice.builderClient.topUp(
        {
          idempotencyKey: 'e2e-tu-1',
          pmi: PMI_CASHU_V4_DIRECT,
          mode: 'transparent',
          amount: '1200',
        },
        { eventTags: buildCashuDirectPaymentTags(token, 'transparent') },
      );
      expect('state' in topUp && topUp.state).toBe('settled');

      // Alice reserves cap -> generates -> revises -> previews -> signs & publishes NIP-5D manifest!
      const adm = await alice.builderClient.fundedAdmission({
        idempotencyKey: 'e2e-adm-1',
        requestedCap: '600',
        unit: 'sat',
      });
      expect(adm.status).toBe('accepted');
      if (adm.status !== 'accepted') throw new Error('expected accepted');

      const generated = await alice.builderClient.startSession({
        admissionReference: adm.admissionReference,
        idempotencyKey: 'e2e-start-1',
        maximum: '300',
        idea: 'An encrypted ContextVM synth pad',
      });
      expect(generated.status).toBe('completed');
      if (generated.status !== 'completed' || !('code' in generated)) {
        throw new Error('expected completed');
      }

      const preview = await alice.builderClient.preview({
        action: 'descriptor',
        sessionId: generated.sessionId,
        artifactId: generated.artifactId!,
        runtimeVariant: info.runtimeVariant,
      });
      expect(preview.status).toBe('ready');

      const pubIntent = await alice.builderClient.publication({
        action: 'create_intent',
        sessionId: generated.sessionId,
        artifactId: generated.artifactId!,
        runtimeVariant: info.runtimeVariant,
        idempotencyKey: 'e2e-pub-1',
        purpose: 'Publish synth pad via ContextVM',
        consent: 'approved',
      });
      expect(pubIntent.status).toBe('intent_ready');
      if (pubIntent.status !== 'intent_ready' || !pubIntent.manifestTemplate) {
        throw new Error('expected intent_ready');
      }

      // Alice signs locally with her own Nostr secret key (CVM never sees Alice's key!)
      const signedManifest = finalizeEvent(
        { ...pubIntent.manifestTemplate, created_at: Math.floor(Date.now() / 1000) },
        aliceSk,
      );
      const published = await alice.builderClient.publication({
        action: 'submit_signed_manifest',
        intentId: pubIntent.intentId,
        command: {
          commandId: 'e2e-cmd-1',
          intentId: pubIntent.intentId,
          intentFingerprint: pubIntent.fingerprint!,
          operationIds: { deploy: 'd1', ownerManifest: 'm1', attestation: 'a1' },
        },
        event: signedManifest as never,
      });
      expect(published.status).toBe('complete');

      // Confirm Alice's exact signed NIP-5D event (kind 35129) is stored on the local Nostr relay!
      const publishedOnRelay = relay.events.find((e) => e.id === signedManifest.id);
      expect(publishedOnRelay).toBeDefined();
      expect(publishedOnRelay?.kind).toBe(35129);
      expect(publishedOnRelay?.pubkey).toBe(alice.pubkey);
      expect(verifyEvent(publishedOnRelay!)).toBe(true);

      // Cross-identity isolation over the live encrypted ContextVM wire: Bob cannot access Alice's work!
      // Body `principal` override over the encrypted wire is strictly rejected before dispatch!
      const spoofedCall = await bob.mcpClient.callTool({
        name: 'account_status',
        arguments: { principal: alice.pubkey },
      });
      expect(spoofedCall.isError).toBe(true);

      expect(await bob.builderClient.accountStatus()).toMatchObject({
        settledBalance: '0',
        sessions: [],
      });
      expect(
        await bob.builderClient.sessionStatus({ sessionId: generated.sessionId }),
      ).toEqual({ status: 'not_found_or_denied' });
      expect(
        await bob.builderClient.preview({
          action: 'descriptor',
          sessionId: generated.sessionId,
          artifactId: generated.artifactId!,
          runtimeVariant: info.runtimeVariant,
        }),
      ).toMatchObject({ status: 'denied' });
      expect(
        await bob.builderClient.publication({ action: 'status', intentId: pubIntent.intentId }),
      ).toEqual({ status: 'denied', code: 'PUBLICATION_NOT_FOUND_OR_DENIED' });

      // Verify CEP-4 EncryptionMode.REQUIRED rejects unencrypted plaintext ContextVM requests!
      const plainPool = new ApplesauceRelayPool([relay.url]);
      const plainTransport = new NostrClientTransport({
        signer: new PrivateKeySigner(Buffer.from(generateSecretKey()).toString('hex')),
        serverPubkey: running.pubkey,
        relayHandler: plainPool,
        encryptionMode: EncryptionMode.DISABLED,
        logLevel: 'silent',
        oversizedTransfer: { enabled: false },
      });
      const plainClient = new Client({ name: 'plain-client', version: '1.0.0' }, { capabilities: {} });
      try {
        await expect(
          plainClient.connect(plainTransport, { timeout: 600 }),
        ).rejects.toThrow();
      } finally {
        await plainClient.close().catch(() => undefined);
        await plainPool.disconnect().catch(() => undefined);
      }
    } finally {
      await alice?.close();
      await bob?.close();
      await running.close();
      store.close();
      relay.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 30000);

  test('production-mode ContextVM server omits development_faucet from CEP-15 advertisement and refuses faucet calls', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'soy-builder-e2e-prod-'));
    const relay = startLocalNostrRelay();
    const store = new BuilderCvmStore(join(dir, 'prod.sqlite'));
    const serverSigner = new PrivateKeySigner(Buffer.from(generateSecretKey()).toString('hex'));

    const prodService = new BuilderCvmService({
      mode: 'production',
      store,
      worker: new DeterministicFixtureWorkerAdapter(),
      payments: new BuilderPaymentRegistry([
        new CashuMintPaymentAdapter(),
        new LightningBolt11PaymentAdapter(),
      ]),
      allowDevelopmentFaucet: true, // MUST be ignored in production mode
      enablePublication: false,
    });

    const running = await startBuilderCvmServer({
      service: prodService,
      signer: serverSigner,
      relays: [relay.url],
      announce: true,
      logLevel: 'silent',
    });

    let client: Awaited<ReturnType<typeof connectEncryptedClient>> | undefined;
    try {
      await new Promise((r) => setTimeout(r, 150));
      const ann11317 = relay.events.find((e) => e.kind === 11317 && e.pubkey === running.pubkey);
      expect(ann11317).toBeDefined();
      const parsed = parseBuilderAnnouncementTags(ann11317!.tags);
      expect(parsed.commonSchemas.development_faucet).toBeUndefined();
      expect(parsed.commonSchemas.service_info).toMatch(/^[a-f0-9]{64}$/);

      client = await connectEncryptedClient(relay.url, running.pubkey, generateSecretKey());
      const info = await client.builderClient.serviceInfo();
      expect(info.mode).toBe('production');
      expect(info.availability.developmentFaucetAvailable).toBe(false);
      expect(info.availability.publicationAvailable).toBe(false);

      const denied = await client.builderClient.developmentFaucet({ amount: '100' });
      expect(denied).toMatchObject({ status: 'denied', code: 'DEVELOPMENT_FAUCET_UNAVAILABLE' });

      const pubUnavailable = await client.builderClient.publication({
        action: 'status',
        intentId: 'pub:any',
      });
      expect(pubUnavailable).toEqual({ status: 'publication_unavailable', nextAction: 'preview' });
    } finally {
      await client?.close();
      await running.close();
      store.close();
      relay.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 30000);
});
