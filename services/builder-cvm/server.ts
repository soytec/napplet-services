import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { z } from 'zod';
import { EncryptionMode } from '@contextvm/sdk/core';
import { computeCanonicalInvocationIdentity } from '@contextvm/sdk/payments/canonical-identity';
import { ApplesauceRelayPool } from '@contextvm/sdk/relay';
import { PrivateKeySigner } from '@contextvm/sdk/signer';
import { NostrServerTransport, withCommonToolSchemas } from '@contextvm/sdk/transport';
import { verifyEvent, type NostrEvent } from 'nostr-tools';
import {
  accountStatusInputSchema,
  approveSessionCapInputSchema,
  BUILDER_CVM_PRODUCTION_TOOLS,
  BUILDER_CVM_TOOL_NAMES,
  developmentFaucetInputSchema,
  fundedAdmissionInputSchema,
  NAPPLET_CVM_PROTOCOL,
  operationDiagnosticInputSchema,
  previewMcpInputSchema,
  projectsMcpInputSchema,
  publicationMcpInputSchema,
  remixImportMcpInputSchema,
  resumeSessionMcpInputSchema,
  reviseSessionInputSchema,
  serviceInfoInputSchema,
  sessionStatusMcpInputSchema,
  startSessionMcpInputSchema,
  topUpInputObjectSchema,
} from '@soytec/service-contracts/builder-cvm/schemas';
import { BuilderCvmService, type InboundEventContext } from './service.ts';

export interface BuilderCvmServerHooks {
  /** Resolves the verified inbound Nostr event by requestEventId (provided by NostrServerTransport). */
  getNostrRequestEvent?: (requestEventId: string) => NostrEvent | undefined;
  /** Optional hook for publishing CEP-8 / development progress notifications. */
  sendNotification?: (
    clientPubkey: string,
    notification: { jsonrpc: '2.0'; method: string; params: Record<string, unknown> },
    requestEventId?: string,
  ) => Promise<void>;
}

interface RequestExtraMeta {
  clientPubkey?: unknown;
  requestEventId?: unknown;
  contextvm?: { requestEventId?: unknown };
}

function resolveVerifiedCaller(
  meta: unknown,
  hooks: BuilderCvmServerHooks,
): { pubkey: string; eventContext: InboundEventContext } {
  const m = (meta && typeof meta === 'object' ? meta : {}) as RequestExtraMeta;
  const pubkey = m.clientPubkey;
  if (typeof pubkey !== 'string' || !/^[a-f0-9]{64}$/.test(pubkey)) {
    throw new Error('Authenticated ContextVM client public key is required.');
  }
  const requestEventId =
    typeof m.requestEventId === 'string' && m.requestEventId.length > 0
      ? m.requestEventId
      : typeof m.contextvm?.requestEventId === 'string' && m.contextvm.requestEventId.length > 0
        ? m.contextvm.requestEventId
        : undefined;

  if (hooks.getNostrRequestEvent) {
    if (!requestEventId) {
      throw new Error('Signed ContextVM requestEventId is required.');
    }
    const event = hooks.getNostrRequestEvent(requestEventId);
    if (!event || event.id !== requestEventId || event.pubkey !== pubkey || !verifyEvent(event)) {
      throw new Error('Signed ContextVM request event verification failed.');
    }
    return {
      pubkey,
      eventContext: {
        requestEventId: event.id,
        tags: event.tags.map((t) => [...t]),
      },
    };
  }

  return {
    pubkey,
    eventContext: {
      requestEventId: requestEventId ?? `direct:${crypto.randomUUID()}`,
      tags: [],
    },
  };
}

function wrapStructuredResult(value: Record<string, unknown>) {
  return {
    structuredContent: value,
    content: [{ type: 'text' as const, text: JSON.stringify(value) }],
  };
}

/**
 * Creates a standard MCP Server exposing the `napplet-cvm-v1` Market Builder tool surface.
 *
 * Wire format: standard MCP `CallToolResult` carrying both `structuredContent` (machine-readable
 * `napplet-cvm-v1` domain result) and a JSON text content block for compatibility with MCP hosts
 * and `@soytec/service-contracts/builder-cvm` clients.
 */
export function createBuilderCvmMcpServer(
  service: BuilderCvmService,
  hooks: BuilderCvmServerHooks = {},
): McpServer {
  const server = new McpServer({
    name: 'soytec-napplet-builder-cvm',
    version: '0.1.0',
  });

  const register = (
    name: string,
    description: string,
    inputSchema: z.ZodObject<z.ZodRawShape>,
    handler: (
      callerPubkey: string,
      args: unknown,
      eventContext: InboundEventContext,
    ) => Promise<Record<string, unknown>> | Record<string, unknown>,
  ) => {
    server.registerTool(name, { description, inputSchema }, async (args, extra) => {
      const { pubkey, eventContext } = resolveVerifiedCaller(extra._meta, hooks);
      const canonical = computeCanonicalInvocationIdentity(pubkey, 'tools/call', {
        name,
        arguments: args,
      });
      const result = await handler(pubkey, args, {
        ...eventContext,
        canonicalInvocationHash: canonical.invocationHash,
      });
      return wrapStructuredResult(result);
    });
  };

  register(
    'service_info',
    'Read provider mode, availability, required sat ceilings, runtime variant, and caller-scoped historical estimates.',
    serviceInfoInputSchema,
    (pubkey, args) => service.serviceInfo(pubkey, args) as unknown as Record<string, unknown>,
  );

  register(
    'account_status',
    'Read integer sat balances, top-ups, admissions, and sessions for the verified signed caller identity.',
    accountStatusInputSchema,
    (pubkey, args) => service.accountStatus(pubkey, args) as unknown as Record<string, unknown>,
  );

  register(
    'top_up',
    'Start or settle a separate CEP-8 funding operation (Cashu v4 direct via signed event tags or Lightning BOLT11).',
    topUpInputObjectSchema,
    (pubkey, args, ctx) =>
      service.topUp(pubkey, args, ctx) as Promise<Record<string, unknown>>,
  );

  register(
    'funded_admission',
    'Reserve capacity and an exact integer sat spend cap from unheld settled balance before running work.',
    fundedAdmissionInputSchema,
    (pubkey, args) => service.fundedAdmission(pubkey, args) as unknown as Record<string, unknown>,
  );

  register(
    'approve_session_cap',
    'Approve a higher absolute sat maximum for one owned session and reserve only the unheld balance increase.',
    approveSessionCapInputSchema,
    (pubkey, args) =>
      service.approveSessionCap(pubkey, args) as unknown as Record<string, unknown>,
  );

  register(
    'start_session',
    'Start metered napplet generation under a funded admission, or save an unfunded pre_admission checkpoint.',
    startSessionMcpInputSchema,
    async (pubkey, args, ctx) => {
      let seq = 0;
      const started = Date.now();
      return (await service.startSession(pubkey, args, (ev) => {
        if (!hooks.sendNotification) return;
        seq += 1;
        void hooks
          .sendNotification(
            pubkey,
            {
              jsonrpc: '2.0',
              method: 'notifications/development_progress',
              params: {
                version: 1,
                requestId: ctx.requestEventId,
                tool: 'start_session',
                sequence: seq,
                at: Date.now(),
                elapsedMs: Date.now() - started,
                kind: 'stage',
                stage: ev.stage,
                state: ev.state,
              },
            },
            ctx.requestEventId,
          )
          .catch(() => undefined);
      })) as unknown as Record<string, unknown>;
    },
  );

  register(
    'revise_session',
    'Create a metered revision of an owned session at expectedVersion, or repair a failed validation operation.',
    reviseSessionInputSchema,
    async (pubkey, args, ctx) => {
      let seq = 0;
      const started = Date.now();
      return (await service.reviseSession(pubkey, args, (ev) => {
        if (!hooks.sendNotification) return;
        seq += 1;
        void hooks
          .sendNotification(
            pubkey,
            {
              jsonrpc: '2.0',
              method: 'notifications/development_progress',
              params: {
                version: 1,
                requestId: ctx.requestEventId,
                tool: 'revise_session',
                sequence: seq,
                at: Date.now(),
                elapsedMs: Date.now() - started,
                kind: 'stage',
                stage: ev.stage,
                state: ev.state,
              },
            },
            ctx.requestEventId,
          )
          .catch(() => undefined);
      })) as unknown as Record<string, unknown>;
    },
  );

  register(
    'resume_session',
    'Explicitly approve continuation of one exact pending action or pre-admission checkpoint.',
    resumeSessionMcpInputSchema,
    (pubkey, args) => service.resumeSession(pubkey, args) as Promise<Record<string, unknown>>,
  );

  register(
    'session_status',
    'Read durable owner-scoped session state, verified artifacts, timeline, billing ledger, or pending checkpoint status.',
    sessionStatusMcpInputSchema,
    (pubkey, args) => service.sessionStatus(pubkey, args) as unknown as Record<string, unknown>,
  );

  register(
    'projects',
    'List, read, rename, inspect paginated costs, or restore a verified artifact revision for caller-owned projects.',
    projectsMcpInputSchema,
    (pubkey, args) => service.projects(pubkey, args),
  );

  register(
    'preview',
    'Read a verified immutable artifact descriptor or capability review for an owned session artifact.',
    previewMcpInputSchema,
    (pubkey, args) => service.preview(pubkey, args) as unknown as Record<string, unknown>,
  );

  register(
    'remix_import',
    'Stage bounded HTML parts or validate a signed NIP-5D manifest + naddr into an owned remix reference.',
    remixImportMcpInputSchema,
    (pubkey, args) => service.remixImport(pubkey, args),
  );

  register(
    'publication',
    'Create a publication intent, submit and verify an owner-signed NIP-5D manifest, and check or reconcile relay confirmation.',
    publicationMcpInputSchema,
    (pubkey, args) => service.publication(pubkey, args) as Promise<Record<string, unknown>>,
  );

  register(
    'operation_diagnostic',
    'Read bounded, redacted failure diagnostics for an operation owned by the verified caller.',
    operationDiagnosticInputSchema,
    (pubkey, args) =>
      service.operationDiagnostic(pubkey, args) as unknown as Record<string, unknown>,
  );

  register(
    'development_faucet',
    'Local test-only Cashu faucet (capped at 10,000 test sats, zero real value; refused in production mode).',
    developmentFaucetInputSchema,
    (pubkey, args) => service.developmentFaucet(pubkey, args),
  );

  return server;
}

export interface StartBuilderCvmServerOptions {
  readonly service: BuilderCvmService;
  readonly signer: PrivateKeySigner;
  readonly relays: readonly string[];
  readonly publicRelays?: readonly string[];
  readonly announce?: boolean;
  readonly serverName?: string;
  readonly serverAbout?: string;
  readonly serverWebsite?: string;
  readonly allowedPublicKeys?: string[];
  readonly logLevel?: 'debug' | 'info' | 'warn' | 'error' | 'silent';
}

export interface RunningBuilderCvmServer {
  readonly pubkey: string;
  readonly relays: readonly string[];
  readonly mcpServer: McpServer;
  readonly transport: NostrServerTransport;
  close(): Promise<void>;
}

/**
 * Starts a pure ContextVM over Nostr MCP server for `napplet-cvm-v1`:
 * - CEP-4 encryption required (`EncryptionMode.REQUIRED`)
 * - CEP-6 announcements (`kind:11316` / `kind:11317`) when `announce: true`
 * - CEP-8 payment discovery (`pmi`, `payment_interaction`, `cap` for `top_up`)
 * - CEP-15 common-schema hashes (`_meta['io.contextvm/common-schema']` + `i`/`k`/`t` tags)
 * - CEP-17 relay-list publication (`kind:10002`)
 */
export async function startBuilderCvmServer(
  options: StartBuilderCvmServerOptions,
): Promise<RunningBuilderCvmServer> {
  if (!options.relays.length) {
    throw new Error('At least one operational Nostr relay URL is required.');
  }

  const pubkey = await options.signer.getPublicKey();
  const pool = new ApplesauceRelayPool([...options.relays]);
  const announce = options.announce ?? false;

  const baseTransport = new NostrServerTransport({
    signer: options.signer,
    relayHandler: pool,
    encryptionMode: EncryptionMode.REQUIRED,
    injectClientPubkey: true,
    injectRequestEventId: true,
    isAnnouncedServer: announce,
    publishRelayList: announce,
    relayListUrls: [...(options.publicRelays?.length ? options.publicRelays : options.relays)],
    bootstrapRelayUrls: [],
    allowedPublicKeys: options.allowedPublicKeys,
    serverInfo: {
      name: options.serverName ?? 'Soytec Napplet Market Builder CVM',
      about:
        options.serverAbout ??
        'napplet-cvm-v1 compatible Market Builder CVM over encrypted ContextVM (CEP-4/6/8/15/17)',
      ...(options.serverWebsite ? { website: options.serverWebsite } : {}),
    },
    logLevel: options.logLevel ?? 'warn',
  });

  // CEP-8 announcement discovery tags: PMIs, payment interaction modes, and separate top_up range cap.
  const pmis = options.service.payments.pmis();
  const extraTags: string[][] = [
    ['cvm', 'protocol', NAPPLET_CVM_PROTOCOL],
    ['payment_interaction', 'transparent'],
    ['payment_interaction', 'explicit_gating'],
    ...pmis.map((pmi) => ['pmi', pmi]),
  ];
  const pricingTags: string[][] = pmis.length
    ? [
        [
          'cap',
          'top_up',
          `${options.service.minimumTopUpSat.toString()}-${options.service.maximumTopUpSat.toString()}`,
          'sat',
        ],
      ]
    : [];
  baseTransport.setAnnouncementExtraTags(extraTags);
  baseTransport.setAnnouncementPricingTags(pricingTags);
  baseTransport.setSupportedPaymentInteraction('optional');

  // CEP-15 common-schema hashes + NIP-73 i/k/t tags on tools/list and kind:11317 announcements.
  // Production mode never opts `development_faucet` into public CEP-15 schema advertisement.
  const advertisedTools =
    options.service.mode === 'development' && options.service.allowDevelopmentFaucet
      ? BUILDER_CVM_TOOL_NAMES
      : BUILDER_CVM_PRODUCTION_TOOLS;

  const transport = withCommonToolSchemas(baseTransport, {
    tools: advertisedTools.map((name) => ({ name })),
    categories: ['napplet', NAPPLET_CVM_PROTOCOL, 'napplet-builder'],
  });

  const mcpServer = createBuilderCvmMcpServer(options.service, {
    getNostrRequestEvent: (eventId) => transport.getNostrRequestEvent(eventId),
    sendNotification: (clientPubkey, notification, requestEventId) =>
      transport.sendNotification(clientPubkey, notification, requestEventId),
  });

  try {
    await mcpServer.connect(transport);
  } catch (error) {
    await mcpServer.close().catch(() => undefined);
    await pool.disconnect().catch(() => undefined);
    throw error;
  }

  return {
    pubkey,
    relays: [...options.relays],
    mcpServer,
    transport,
    close: async () => {
      await mcpServer.close();
      await pool.disconnect();
    },
  };
}
