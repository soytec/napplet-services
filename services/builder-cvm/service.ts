import { SimplePool, type NostrEvent } from 'nostr-tools';
import { decodeAddress, NAPPLET_KIND, ROOT_NAPPLET_KIND } from '@soytec/protocol/events';
import { validateManifest } from '@soytec/protocol/manifest';
import { verifySignature } from '@soytec/protocol/verify';
import {
  accountStatusInputSchema,
  approveSessionCapInputSchema,
  developmentFaucetInputSchema,
  fundedAdmissionInputSchema,
  NAPPLET_CVM_PROTOCOL,
  operationDiagnosticInputSchema,
  paymentInteractionModeSchema,
  paymentMethodIdSchema,
  PMI_CASHU_V4_DIRECT,
  previewInputSchema,
  projectsInputSchema,
  publicationInputSchema,
  remixImportInputSchema,
  resumeSessionInputSchema,
  reviseSessionInputSchema,
  serviceInfoInputSchema,
  sessionStatusInputSchema,
  startSessionInputSchema,
  topUpInputSchema,
  type AccountStatusResult,
  type FundedAdmissionResult,
  type OperationDiagnosticResult,
  type PendingActionStatusResult,
  type PreviewResult,
  type PublicationResult,
  type ResumeSessionResult,
  type ServiceInfoResult,
  type SessionActionResult,
  type SessionCapApprovalResult,
  type SessionStatusResult,
  type TopUpResult,
} from '@soytec/service-contracts/builder-cvm/schemas';
import {
  calculateUsageCost,
  canonicalJson,
  redactDiagnosticMessage,
  sha256Hex,
} from './crypto-utils.ts';
import {
  BuilderPaymentRegistry,
  DEVELOPMENT_FAUCET_MAX_SAT,
} from './payment-adapter.ts';
import { BuilderCvmStore, type ActionPreparationReady } from './store.ts';
import type { BuilderWorkerAdapter, WorkerProgressEvent } from './worker-adapter.ts';

export interface InboundEventContext {
  readonly requestEventId: string;
  readonly tags: readonly (readonly string[])[];
  readonly canonicalInvocationHash?: string;
}

export interface PublicationRelayPort {
  publish(event: NostrEvent): Promise<Array<{ relay: string; ok: boolean; message?: string }>>;
  verifyPublished?(
    eventId: string,
    ownerPubkey: string,
  ): Promise<Array<{ relay: string; ok: boolean; message?: string }>>;
}

/** Default relay publisher using `nostr-tools` SimplePool against configured Nostr relays. */
export class NostrRelayPublicationPort implements PublicationRelayPort {
  constructor(
    private readonly relays: readonly string[],
    private readonly timeoutMs = 5000,
  ) {}

  async publish(event: NostrEvent): Promise<Array<{ relay: string; ok: boolean; message?: string }>> {
    if (this.relays.length === 0) return [];
    const pool = new SimplePool();
    try {
      const results = await Promise.all(
        this.relays.map(async (relay) => {
          try {
            const promises = pool.publish([relay], event);
            await Promise.race([
              Promise.all(promises),
              new Promise((_, reject) =>
                setTimeout(() => reject(new Error('Relay publish timed out')), this.timeoutMs),
              ),
            ]);
            return { relay, ok: true };
          } catch (error) {
            return {
              relay,
              ok: false,
              message: redactDiagnosticMessage(error instanceof Error ? error.message : String(error), 160),
            };
          }
        }),
      );
      return results;
    } finally {
      pool.close([...this.relays]);
    }
  }

  async verifyPublished(
    eventId: string,
    ownerPubkey: string,
  ): Promise<Array<{ relay: string; ok: boolean; message?: string }>> {
    if (this.relays.length === 0) return [];
    const pool = new SimplePool();
    try {
      const results = await Promise.all(
        this.relays.map(async (relay) => {
          try {
            const events = await pool.querySync([relay], {
              ids: [eventId],
              authors: [ownerPubkey],
              kinds: [NAPPLET_KIND],
              limit: 1,
            });
            return { relay, ok: events.some((e) => e.id === eventId && verifySignature(e)) };
          } catch (error) {
            return {
              relay,
              ok: false,
              message: redactDiagnosticMessage(error instanceof Error ? error.message : String(error), 160),
            };
          }
        }),
      );
      return results;
    } finally {
      pool.close([...this.relays]);
    }
  }
}

export interface BuilderCvmServiceOptions {
  readonly mode: 'development' | 'production';
  readonly store: BuilderCvmStore;
  readonly worker: BuilderWorkerAdapter;
  readonly payments: BuilderPaymentRegistry;
  readonly publicationRelays?: PublicationRelayPort;
  readonly blossomServers?: readonly string[];
  readonly allowDevelopmentFaucet?: boolean;
  readonly enablePublication?: boolean;
  readonly acceptingJobs?: boolean;
  readonly minimumTopUpSat?: bigint;
  readonly maximumTopUpSat?: bigint;
  readonly minActionCapSat?: bigint;
  readonly defaultActionCapSat?: bigint;
  readonly maxActionCapSat?: bigint;
  readonly maxConcurrentJobs?: number;
}

interface ParsedPaymentTags {
  readonly clientPmis: string[];
  readonly mode: 'transparent' | 'explicit_gating';
  readonly directPayment?: { readonly pmi: string; readonly payload: string };
}

function parseInboundPaymentTags(
  tags: readonly (readonly string[])[],
  expectedPmi: string,
): { ok: true; tags: ParsedPaymentTags } | { ok: false; code: string; message: string } {
  const clientPmis: string[] = [];
  let mode: 'transparent' | 'explicit_gating' = 'transparent';
  let seenMode = false;
  let directPayment: { pmi: string; payload: string } | undefined;

  for (const tag of tags) {
    if (tag[0] === 'pmi') {
      if (tag.length !== 2 || !paymentMethodIdSchema.safeParse(tag[1]).success) {
        return { ok: false, code: 'INVALID_PMI_TAG', message: 'Malformed CEP-8 pmi event tag.' };
      }
      if (clientPmis.includes(tag[1])) {
        return { ok: false, code: 'DUPLICATE_PMI_TAG', message: 'Duplicate CEP-8 pmi event tag.' };
      }
      clientPmis.push(tag[1]);
    } else if (tag[0] === 'payment_interaction') {
      if (tag.length !== 2 || seenMode || !paymentInteractionModeSchema.safeParse(tag[1]).success) {
        return {
          ok: false,
          code: 'INVALID_PAYMENT_INTERACTION_TAG',
          message: 'Malformed or duplicate CEP-8 payment_interaction tag.',
        };
      }
      mode = tag[1] as 'transparent' | 'explicit_gating';
      seenMode = true;
    } else if (tag[0] === 'direct_payment') {
      if (tag.length !== 3 || directPayment) {
        return {
          ok: false,
          code: 'INVALID_DIRECT_PAYMENT_TAG',
          message: 'Malformed or duplicate CEP-8 direct_payment tag.',
        };
      }
      if (tag[1] !== expectedPmi || tag[2].length === 0 || tag[2].length > 128_000) {
        return {
          ok: false,
          code: 'UNSUPPORTED_DIRECT_PAYMENT_TAG',
          message: 'CEP-8 direct_payment tag does not match requested PMI or exceeds size limit.',
        };
      }
      directPayment = { pmi: tag[1], payload: tag[2] };
    }
  }

  return { ok: true, tags: { clientPmis, mode, directPayment } };
}

function assertVerifiedPubkey(pubkey: string): void {
  if (typeof pubkey !== 'string' || !/^[a-f0-9]{64}$/.test(pubkey)) {
    throw new Error('Verified ContextVM caller public key is required.');
  }
}

export class BuilderCvmService {
  readonly mode: 'development' | 'production';
  readonly store: BuilderCvmStore;
  readonly worker: BuilderWorkerAdapter;
  readonly payments: BuilderPaymentRegistry;
  readonly publicationRelays?: PublicationRelayPort;
  readonly blossomServers: readonly string[];
  readonly allowDevelopmentFaucet: boolean;
  readonly enablePublication: boolean;
  readonly acceptingJobs: boolean;
  readonly minimumTopUpSat: bigint;
  readonly maximumTopUpSat: bigint;
  readonly minActionCapSat: bigint;
  readonly defaultActionCapSat: bigint;
  readonly maxActionCapSat: bigint;
  readonly maxConcurrentJobs: number;

  constructor(options: BuilderCvmServiceOptions) {
    this.mode = options.mode;
    this.store = options.store;
    this.worker = options.worker;
    this.payments = options.payments;
    this.publicationRelays = options.publicationRelays;
    this.blossomServers = options.blossomServers ?? ['https://blossom.napplet.soy'];
    // Development faucet is NEVER enabled in production mode, regardless of flag.
    this.allowDevelopmentFaucet =
      options.mode === 'development' && options.allowDevelopmentFaucet === true;
    this.enablePublication = options.enablePublication ?? Boolean(options.publicationRelays);
    this.acceptingJobs = options.acceptingJobs ?? true;
    this.minimumTopUpSat = options.minimumTopUpSat ?? 10n;
    this.maximumTopUpSat = options.maximumTopUpSat ?? 100_000n;
    this.minActionCapSat = options.minActionCapSat ?? 10n;
    this.defaultActionCapSat = options.defaultActionCapSat ?? 2_000n;
    this.maxActionCapSat = options.maxActionCapSat ?? 50_000n;
    this.maxConcurrentJobs = options.maxConcurrentJobs ?? 2;
  }

  private get costUnit(): 'sat' | 'test_sat' {
    return this.mode === 'development' ? 'test_sat' : 'sat';
  }

  // -------------------------------------------------------------------------
  // 1. service_info
  // -------------------------------------------------------------------------

  serviceInfo(verifiedPubkey: string, rawArgs: unknown = {}): ServiceInfoResult {
    assertVerifiedPubkey(verifiedPubkey);
    serviceInfoInputSchema.parse(rawArgs);
    const pmis = this.payments.pmis();
    const estimates = this.store.getCallerEstimates(
      verifiedPubkey,
      this.worker.modelProfile.id,
      this.worker.priceCard.id,
      this.maxActionCapSat,
      this.costUnit,
    );
    return {
      protocol: NAPPLET_CVM_PROTOCOL,
      mode: this.mode,
      wireFormat: 'mcp-structured-content',
      runtimeVariant: this.worker.runtimeVariant,
      provider: {
        label: this.worker.providerLabel,
        id: this.worker.modelProfile.provider,
        model: this.worker.modelProfile.model,
        profileId: this.worker.modelProfile.id,
        priceCardId: this.worker.priceCard.id,
      },
      availability: {
        acceptingJobs: this.acceptingJobs,
        topUpAvailable: pmis.length > 0,
        sessionCapsAvailable: true,
        previewAvailable: true,
        publicationAvailable: this.enablePublication,
        developmentFaucetAvailable: this.allowDevelopmentFaucet,
        pmis,
        paymentInteraction: ['transparent', 'explicit_gating'],
      },
      ceilings: {
        minimumTopUpSat: this.minimumTopUpSat.toString(),
        maximumTopUpSat: this.maximumTopUpSat.toString(),
        minActionCapSat: this.minActionCapSat.toString(),
        defaultActionCapSat: this.defaultActionCapSat.toString(),
        maxActionCapSat: this.maxActionCapSat.toString(),
        unit: 'sat',
      },
      estimates,
    };
  }

  // -------------------------------------------------------------------------
  // 2. account_status
  // -------------------------------------------------------------------------

  accountStatus(verifiedPubkey: string, rawArgs: unknown = {}): AccountStatusResult {
    assertVerifiedPubkey(verifiedPubkey);
    accountStatusInputSchema.parse(rawArgs);
    return this.store.getAccountStatus(verifiedPubkey);
  }

  // -------------------------------------------------------------------------
  // 3. top_up (CEP-8)
  // -------------------------------------------------------------------------

  async topUp(
    verifiedPubkey: string,
    rawArgs: unknown,
    eventContext: InboundEventContext,
  ): Promise<TopUpResult> {
    assertVerifiedPubkey(verifiedPubkey);
    const args = topUpInputSchema.parse(rawArgs);
    const amountStr = args.amount ?? args.credits!;
    const amountSat = BigInt(amountStr);

    if (amountSat < this.minimumTopUpSat || amountSat > this.maximumTopUpSat) {
      return {
        status: 'denied',
        code: 'TOP_UP_AMOUNT_OUT_OF_BOUNDS',
        message: `Top-up amount must be between ${this.minimumTopUpSat} and ${this.maximumTopUpSat} sat.`,
      };
    }

    const parsedTags = parseInboundPaymentTags(eventContext.tags, args.pmi);
    if (!parsedTags.ok) {
      return { status: 'denied', code: parsedTags.code, message: parsedTags.message };
    }
    if (!parsedTags.tags.clientPmis.includes(args.pmi) || parsedTags.tags.mode !== args.mode) {
      return {
        status: 'denied',
        code: 'CEP8_NEGOTIATION_DENIED',
        message: 'Signed event CEP-8 pmi/payment_interaction tags do not match top_up arguments.',
      };
    }

    const adapter = this.payments.get(args.pmi);
    if (!adapter) {
      return {
        status: 'denied',
        code: 'TOP_UP_PMI_UNAVAILABLE',
        message: `Payment method ${args.pmi} is not enabled on this server.`,
      };
    }
    if (this.mode === 'production' && !adapter.realValue) {
      return {
        status: 'denied',
        code: 'TEST_PAYMENT_RAIL_DISABLED_IN_PRODUCTION',
        message: 'Test-value payment rails cannot settle top-ups in production mode.',
      };
    }

    // Request hash intentionally hashes semantic fields + directPayment digest (never raw bearer secret).
    const directPaymentHash = parsedTags.tags.directPayment
      ? sha256Hex(parsedTags.tags.directPayment.payload)
      : null;
    const requestHash = sha256Hex(
      canonicalJson({
        pmi: args.pmi,
        mode: args.mode,
        amount: amountStr,
        maxFee: args.maxFee ?? null,
        topUpId: args.topUpId ?? null,
        directPaymentHash,
      }),
    );

    const idem = this.store.checkIdempotency(
      verifiedPubkey,
      'top_up',
      args.idempotencyKey,
      requestHash,
    );
    if (idem.kind === 'conflict') {
      return {
        status: 'denied',
        code: 'IDEMPOTENCY_KEY_CONFLICT',
        message: 'Idempotency key was already used with different top_up arguments.',
      };
    }
    if (idem.kind === 'replay' && idem.status === 'completed' && idem.response) {
      return idem.response as TopUpResult;
    }

    const existingById = args.topUpId
      ? this.store.getTopUpForOwner(verifiedPubkey, args.topUpId)
      : this.store.getTopUpByIdempotencyKey(verifiedPubkey, args.idempotencyKey);

    if (args.topUpId && !existingById) {
      return {
        status: 'denied',
        code: 'TOP_UP_NOT_FOUND_OR_DENIED',
        message: 'Top-up reference not found for caller.',
      };
    }

    const invocationHash =
      eventContext.canonicalInvocationHash ??
      sha256Hex(canonicalJson({ method: 'tools/call', name: 'top_up', args }));

    if (existingById) {
      if (
        existingById.pmi !== args.pmi ||
        existingById.mode !== args.mode ||
        BigInt(existingById.amount) !== amountSat
      ) {
        return {
          status: 'denied',
          code: 'TOP_UP_MISMATCH',
          message: 'Top-up reconciliation arguments do not match the original pmi, mode, or amount.',
        };
      }
      // Short-circuit terminal top-up states without re-entering requestTopUp or mutating balances.
      if (existingById.state !== 'pending') {
        const terminalResult: TopUpResult = {
          topUpId: existingById.topUpId,
          state: existingById.state,
          ...(existingById.status ? { status: existingById.status } : {}),
          amount: existingById.amount,
          unit: 'sat',
          ...(existingById.expiresAtMs
            ? { expiresAt: new Date(existingById.expiresAtMs).toISOString() }
            : {}),
          ...(existingById.settlementReference
            ? { settlementReference: existingById.settlementReference }
            : {}),
          paymentInteraction: existingById.mode,
          ...(existingById.mode === 'explicit_gating'
            ? { explicitGatingIdentity: invocationHash }
            : {}),
          ...(existingById.paymentRequest ? { paymentRequest: existingById.paymentRequest } : {}),
        };
        this.store.overwriteCompletedIdempotency(
          verifiedPubkey,
          'top_up',
          args.idempotencyKey,
          requestHash,
          terminalResult,
        );
        return terminalResult;
      }
    }

    const authoritativeAmountSat = existingById ? BigInt(existingById.amount) : amountSat;
    const authoritativeAmountStr = authoritativeAmountSat.toString();
    const topUpId = existingById?.topUpId ?? `tu:${crypto.randomUUID()}`;
    const outcome =
      existingById && existingById.state === 'pending' && adapter.checkTopUp
        ? await adapter.checkTopUp({
            ownerPubkey: verifiedPubkey,
            topUpId,
            amountSat: authoritativeAmountSat,
          })
        : await adapter.requestTopUp({
            ownerPubkey: verifiedPubkey,
            topUpId,
            pmi: args.pmi,
            mode: args.mode,
            amountSat: authoritativeAmountSat,
            directPaymentPayload: parsedTags.tags.directPayment?.payload,
          });

    if (outcome.state === 'failed') {
      return {
        status: 'denied',
        code: outcome.failureCode ?? 'TOP_UP_FAILED',
        message: redactDiagnosticMessage(outcome.failureMessage ?? 'Payment settlement failed.'),
      };
    }

    if (outcome.spentTokenHash && this.store.isPaymentTokenSpent(outcome.spentTokenHash)) {
      return {
        status: 'denied',
        code: 'PAYMENT_TOKEN_ALREADY_SPENT',
        message: 'Direct payment bearer token has already been redeemed.',
      };
    }

    const wireResult: TopUpResult = {
      topUpId,
      state: outcome.state,
      ...(outcome.status ? { status: outcome.status } : {}),
      rail: outcome.rail,
      amount: authoritativeAmountStr,
      unit: 'sat',
      ...(outcome.safeDisplayReference ? { safeDisplayReference: outcome.safeDisplayReference } : {}),
      ...(outcome.expiresAtMs ? { expiresAt: new Date(outcome.expiresAtMs).toISOString() } : {}),
      ...(outcome.settlementReference ? { settlementReference: outcome.settlementReference } : {}),
      paymentInteraction: args.mode,
      ...(args.mode === 'explicit_gating' ? { explicitGatingIdentity: invocationHash } : {}),
      ...(outcome.paymentRequest ? { paymentRequest: outcome.paymentRequest } : {}),
    };

    const recorded = this.store.recordTopUpOutcomeAtomic({
      ownerPubkey: verifiedPubkey,
      idempotencyKey: args.idempotencyKey,
      requestHash,
      topUpId,
      pmi: args.pmi,
      mode: args.mode,
      amountSat: authoritativeAmountSat,
      state: outcome.state,
      status: outcome.status,
      paymentRequest: outcome.paymentRequest,
      settlementReference: outcome.settlementReference,
      expiresAtMs: outcome.expiresAtMs,
      spentTokenHash: outcome.spentTokenHash,
      wireResponse: wireResult,
    });

    if (recorded.mismatched) {
      return {
        status: 'denied',
        code: 'TOP_UP_MISMATCH',
        message: 'Top-up state or parameters conflict with persisted invoice record.',
      };
    }
    if (recorded.tokenAlreadySpent) {
      return {
        status: 'denied',
        code: 'PAYMENT_TOKEN_ALREADY_SPENT',
        message: 'Direct payment bearer token has already been redeemed.',
      };
    }

    return wireResult;
  }

  // -------------------------------------------------------------------------
  // 4. funded_admission
  // -------------------------------------------------------------------------

  fundedAdmission(verifiedPubkey: string, rawArgs: unknown): FundedAdmissionResult {
    assertVerifiedPubkey(verifiedPubkey);
    const args = fundedAdmissionInputSchema.parse(rawArgs);
    if (!this.acceptingJobs) {
      return {
        status: 'capacity_unavailable',
        retryAfterSeconds: 10,
        admissionReference: `adm-intent:${crypto.randomUUID()}`,
        unit: 'sat',
        payment: { generationPriceWaivedForAdmission: true },
      };
    }
    const requestHash = sha256Hex(
      canonicalJson({ requestedCap: args.requestedCap, unit: args.unit }),
    );
    return this.store.admitFundedAtomic(
      verifiedPubkey,
      args.idempotencyKey,
      requestHash,
      BigInt(args.requestedCap),
      {
        minActionCapSat: this.minActionCapSat,
        maxActionCapSat: this.maxActionCapSat,
        maxConcurrentJobs: this.maxConcurrentJobs,
      },
    );
  }

  // -------------------------------------------------------------------------
  // 5. approve_session_cap
  // -------------------------------------------------------------------------

  approveSessionCap(verifiedPubkey: string, rawArgs: unknown): SessionCapApprovalResult {
    assertVerifiedPubkey(verifiedPubkey);
    const args = approveSessionCapInputSchema.parse(rawArgs);
    const requestHash = sha256Hex(
      canonicalJson({
        sessionId: args.sessionId,
        admissionReference: args.admissionReference,
        expectedApprovedCap: args.expectedApprovedCap,
        maximum: args.maximum,
        unit: args.unit,
      }),
    );
    return this.store.approveSessionCapAtomic(
      verifiedPubkey,
      args,
      requestHash,
      this.maxActionCapSat,
    );
  }

  // -------------------------------------------------------------------------
  // 6. start_session
  // -------------------------------------------------------------------------

  async startSession(
    verifiedPubkey: string,
    rawArgs: unknown,
    onProgress?: (event: WorkerProgressEvent) => void,
  ): Promise<SessionActionResult | PendingActionStatusResult> {
    assertVerifiedPubkey(verifiedPubkey);
    const args = startSessionInputSchema.parse(rawArgs);

    if ('mode' in args) {
      const requestHash = sha256Hex(
        canonicalJson({
          mode: args.mode,
          maximum: args.maximum,
          idea: args.idea,
          remixReference: args.remixReference ?? null,
        }),
      );
      return this.store.savePreAdmissionCheckpointAtomic({
        ownerPubkey: verifiedPubkey,
        idempotencyKey: args.idempotencyKey,
        requestHash,
        idea: args.idea,
        maximum: args.maximum,
        remixReference: args.remixReference,
        runtimeVariant: this.worker.runtimeVariant,
      }) as PendingActionStatusResult | SessionActionResult;
    }

    const requestHash = sha256Hex(
      canonicalJson({
        admissionReference: args.admissionReference,
        maximum: args.maximum,
        idea: args.idea,
        remixReference: args.remixReference ?? null,
      }),
    );
    const prep = this.store.prepareStartActionAtomic({
      ownerPubkey: verifiedPubkey,
      admissionReference: args.admissionReference,
      idempotencyKey: args.idempotencyKey,
      requestHash,
      maximum: args.maximum,
      idea: args.idea,
      remixReference: args.remixReference,
      runtimeVariant: this.worker.runtimeVariant,
      profileId: this.worker.modelProfile.id,
      priceCardId: this.worker.priceCard.id,
      provider: this.worker.modelProfile.provider,
      model: this.worker.modelProfile.model,
      minActionCapSat: this.minActionCapSat,
    });
    if (prep.kind === 'replay' || prep.kind === 'immediate') {
      return prep.response;
    }
    return await this.executePreparedAction({
      ownerPubkey: verifiedPubkey,
      toolName: 'start_session',
      idempotencyKey: args.idempotencyKey,
      requestHash,
      kind: 'create',
      prompt: args.idea,
      prepared: prep,
      onProgress,
    });
  }

  // -------------------------------------------------------------------------
  // 7. revise_session
  // -------------------------------------------------------------------------

  async reviseSession(
    verifiedPubkey: string,
    rawArgs: unknown,
    onProgress?: (event: WorkerProgressEvent) => void,
  ): Promise<SessionActionResult> {
    assertVerifiedPubkey(verifiedPubkey);
    const args = reviseSessionInputSchema.parse(rawArgs);
    const requestHash = sha256Hex(
      canonicalJson({
        sessionId: args.sessionId,
        admissionReference: args.admissionReference,
        expectedVersion: args.expectedVersion,
        maximum: args.maximum,
        revision: args.revision,
        repairOperationId: args.repairOperationId ?? null,
      }),
    );
    const prep = this.store.prepareReviseActionAtomic({
      ownerPubkey: verifiedPubkey,
      sessionId: args.sessionId,
      admissionReference: args.admissionReference,
      idempotencyKey: args.idempotencyKey,
      requestHash,
      expectedVersion: args.expectedVersion,
      maximum: args.maximum,
      revision: args.revision,
      repairOperationId: args.repairOperationId,
      runtimeVariant: this.worker.runtimeVariant,
      profileId: this.worker.modelProfile.id,
      priceCardId: this.worker.priceCard.id,
      provider: this.worker.modelProfile.provider,
      model: this.worker.modelProfile.model,
      minActionCapSat: this.minActionCapSat,
    });
    if (prep.kind === 'replay' || prep.kind === 'immediate') {
      return prep.response;
    }
    return await this.executePreparedAction({
      ownerPubkey: verifiedPubkey,
      toolName: 'revise_session',
      idempotencyKey: args.idempotencyKey,
      requestHash,
      kind: 'revise',
      prompt: args.revision,
      repairOperationId: args.repairOperationId ?? null,
      prepared: prep,
      onProgress,
    });
  }

  // -------------------------------------------------------------------------
  // 8. resume_session
  // -------------------------------------------------------------------------

  async resumeSession(
    verifiedPubkey: string,
    rawArgs: unknown,
    onProgress?: (event: WorkerProgressEvent) => void,
  ): Promise<ResumeSessionResult | SessionActionResult> {
    assertVerifiedPubkey(verifiedPubkey);
    const args = resumeSessionInputSchema.parse(rawArgs);
    const requestHash = sha256Hex(canonicalJson(args));
    const prep = this.store.prepareResumeAtomic({
      ownerPubkey: verifiedPubkey,
      args,
      requestHash,
      currentRuntimeVariant: this.worker.runtimeVariant,
      profileId: this.worker.modelProfile.id,
      priceCardId: this.worker.priceCard.id,
      provider: this.worker.modelProfile.provider,
      model: this.worker.modelProfile.model,
    });

    if (prep.kind === 'replay' || prep.kind === 'denied') {
      return prep.response!;
    }

    const prepared = prep.prepared!;
    const resumeOverride: ResumeSessionResult | undefined =
      prep.kind === 'ready_session_checkpoint'
        ? {
            status: 'restored',
            code: 'RESUME_RESTORED',
            sessionId: prepared.sessionId,
            checkpointId: prep.checkpointId!,
            pendingActionReference: prep.pendingActionReference!,
          }
        : undefined;

    const actionOutcome = await this.executePreparedAction({
      ownerPubkey: verifiedPubkey,
      toolName: 'resume_session',
      idempotencyKey: args.idempotencyKey,
      requestHash,
      kind: prep.actionKind === 'start_session' ? 'create' : 'revise',
      prompt: prep.prompt ?? '',
      repairOperationId: prep.repairOperationId ?? null,
      prepared,
      checkpointId: prep.checkpointId,
      resumeResponseOverride: resumeOverride,
      onProgress,
    });

    if (prep.kind === 'ready_session_checkpoint') {
      if (actionOutcome.status === 'completed') {
        return resumeOverride!;
      }
      const reconResult: ResumeSessionResult = {
        status: 'reconciliation_pending',
        code:
          actionOutcome.status === 'usage_unknown' ||
          actionOutcome.status === 'billing_invariant_failed'
            ? 'RESUME_ACTION_RECONCILIATION'
            : 'RESUME_RESTORE_RECONCILIATION',
        sessionId: prepared.sessionId,
        checkpointId: prep.checkpointId!,
        pendingActionReference: prep.pendingActionReference!,
      };
      this.store.overwriteCompletedIdempotency(
        verifiedPubkey,
        'resume_session',
        args.idempotencyKey,
        requestHash,
        reconResult,
      );
      return reconResult;
    }

    return actionOutcome;
  }

  private async executePreparedAction(input: {
    ownerPubkey: string;
    toolName: 'start_session' | 'revise_session' | 'resume_session';
    idempotencyKey: string;
    requestHash: string;
    kind: 'create' | 'revise';
    prompt: string;
    repairOperationId?: string | null;
    prepared: ActionPreparationReady;
    checkpointId?: string;
    resumeResponseOverride?: ResumeSessionResult;
    onProgress?: (event: WorkerProgressEvent) => void;
  }): Promise<SessionActionResult> {
    const startedAt = Date.now();
    let outcome;
    try {
      outcome = await this.worker.execute({
        kind: input.kind,
        sessionId: input.prepared.sessionId,
        operationId: input.prepared.operationId,
        prompt: input.prompt,
        maximumSat: BigInt(input.prepared.maximum),
        expectedVersion: input.prepared.expectedVersion,
        ownerPubkey: input.ownerPubkey,
        remixHtmlBytes: input.prepared.remixHtmlBytes,
        currentArtifact: input.prepared.currentArtifact,
        repairOperationId: input.repairOperationId,
        onProgress: input.onProgress,
      });
    } catch (error) {
      return this.store.markActionUsageUnknownAtomic({
        ownerPubkey: input.ownerPubkey,
        toolName: input.toolName,
        idempotencyKey: input.idempotencyKey,
        requestHash: input.requestHash,
        sessionId: input.prepared.sessionId,
        actionId: input.prepared.actionId,
        operationId: input.prepared.operationId,
        category: 'connection_failure',
        stage: 'worker',
        diagnosticMessage: error instanceof Error ? error.message : String(error),
      });
    }
    const durationMs = Math.max(1, Date.now() - startedAt);

    if (outcome.status === 'usage_unknown') {
      return this.store.markActionUsageUnknownAtomic({
        ownerPubkey: input.ownerPubkey,
        toolName: input.toolName,
        idempotencyKey: input.idempotencyKey,
        requestHash: input.requestHash,
        sessionId: input.prepared.sessionId,
        actionId: input.prepared.actionId,
        operationId: input.prepared.operationId,
        category: outcome.category,
        stage: outcome.stage,
        diagnosticMessage: outcome.message,
      });
    }

    if (outcome.status === 'failed') {
      let spendSat = 0n;
      let lines;
      if (outcome.usage && outcome.usage.length > 0 && outcome.code === 'WORKER_OR_ARTIFACT_FAILED') {
        try {
          const calc = calculateUsageCost(outcome.usage, this.worker.priceCard);
          spendSat = calc.totalSat;
          lines = calc.lines;
        } catch (err) {
          return this.store.markActionBillingInvariantFailedAtomic({
            ownerPubkey: input.ownerPubkey,
            toolName: input.toolName,
            idempotencyKey: input.idempotencyKey,
            requestHash: input.requestHash,
            sessionId: input.prepared.sessionId,
            actionId: input.prepared.actionId,
            operationId: input.prepared.operationId,
            code: 'BILLING_RATE_CALCULATION_FAILED',
            diagnosticMessage: err instanceof Error ? err.message : String(err),
          });
        }
      }
      return this.store.commitActionFailureAtomic({
        ownerPubkey: input.ownerPubkey,
        toolName: input.toolName,
        idempotencyKey: input.idempotencyKey,
        requestHash: input.requestHash,
        sessionId: input.prepared.sessionId,
        actionId: input.prepared.actionId,
        operationId: input.prepared.operationId,
        admissionReference: input.prepared.admissionReference,
        code: outcome.code,
        confirmedSpendSat: spendSat,
        usage: outcome.usage,
        lines,
        category: outcome.category,
        stage: outcome.stage,
        diagnosticMessage: outcome.message,
        retryable: outcome.retryable,
        durationMs,
        checkpointIdToFail: input.checkpointId,
      });
    }

    let calc;
    try {
      calc = calculateUsageCost(outcome.usage, this.worker.priceCard);
    } catch (err) {
      return this.store.markActionBillingInvariantFailedAtomic({
        ownerPubkey: input.ownerPubkey,
        toolName: input.toolName,
        idempotencyKey: input.idempotencyKey,
        requestHash: input.requestHash,
        sessionId: input.prepared.sessionId,
        actionId: input.prepared.actionId,
        operationId: input.prepared.operationId,
        code: 'BILLING_RATE_CALCULATION_FAILED',
        diagnosticMessage: err instanceof Error ? err.message : String(err),
      });
    }

    return this.store.commitActionSuccessAtomic({
      ownerPubkey: input.ownerPubkey,
      toolName: input.toolName,
      idempotencyKey: input.idempotencyKey,
      requestHash: input.requestHash,
      sessionId: input.prepared.sessionId,
      actionId: input.prepared.actionId,
      operationId: input.prepared.operationId,
      admissionReference: input.prepared.admissionReference,
      confirmedSpendSat: calc.totalSat,
      usage: outcome.usage,
      lines: calc.lines,
      provider: this.worker.modelProfile.provider,
      model: this.worker.modelProfile.model,
      profileId: this.worker.modelProfile.id,
      priceCardId: this.worker.priceCard.id,
      artifact: outcome.artifact,
      durationMs,
      checkpointIdToComplete: input.checkpointId,
      resumeResponseOverride: input.resumeResponseOverride,
    });
  }

  // -------------------------------------------------------------------------
  // 9. session_status
  // -------------------------------------------------------------------------

  sessionStatus(
    verifiedPubkey: string,
    rawArgs: unknown,
  ): SessionStatusResult | PendingActionStatusResult {
    assertVerifiedPubkey(verifiedPubkey);
    const args = sessionStatusInputSchema.parse(rawArgs);
    if ('kind' in args) {
      return this.store.getPendingActionStatus(verifiedPubkey, args.checkpointId);
    }
    return this.store.getSessionStatus(verifiedPubkey, args.sessionId, args.billing);
  }

  // -------------------------------------------------------------------------
  // 10. projects
  // -------------------------------------------------------------------------

  projects(verifiedPubkey: string, rawArgs: unknown): Record<string, unknown> {
    assertVerifiedPubkey(verifiedPubkey);
    const args = projectsInputSchema.parse(rawArgs);
    if (args.action === 'list') {
      return this.store.listProjects(verifiedPubkey, {
        limit: args.limit,
        after: args.after,
        stage: args.stage,
        unit: this.costUnit,
      });
    }
    if (args.action === 'get') {
      return this.store.getProject(verifiedPubkey, args.id, this.costUnit);
    }
    if (args.action === 'rename') {
      return this.store.renameProject(verifiedPubkey, args.id, args.title, this.costUnit);
    }
    if (args.action === 'costs') {
      return this.store.getProjectCosts(verifiedPubkey, args.id, {
        limit: args.limit,
        after: args.after,
        unit: this.costUnit,
      });
    }
    const requestHash = sha256Hex(
      canonicalJson({
        id: args.id,
        artifactId: args.artifactId,
        expectedVersion: args.expectedVersion,
      }),
    );
    return this.store.restoreProjectArtifactAtomic(verifiedPubkey, args, requestHash);
  }

  // -------------------------------------------------------------------------
  // 11. preview (Immutable Verified Artifact Descriptor / Capability Review)
  // -------------------------------------------------------------------------

  preview(verifiedPubkey: string, rawArgs: unknown): PreviewResult {
    assertVerifiedPubkey(verifiedPubkey);
    const args = previewInputSchema.parse(rawArgs);
    const verified = this.store.getVerifiedArtifactForOwner(
      verifiedPubkey,
      args.sessionId,
      args.artifactId,
    );
    if (!verified.ok) {
      return {
        status: 'denied',
        safeReasonCode: 'preview_not_available',
        nextAction: 'preview',
      };
    }
    const artifact = verified.artifact;
    if (args.runtimeVariant !== artifact.runtimeVariant) {
      return {
        status: 'incompatible',
        artifactId: artifact.artifactId,
        runtimeVariant: artifact.runtimeVariant,
        safeReasonCode: 'runtime_incompatible',
        nextAction: 'preview',
      };
    }

    if (args.action === 'descriptor') {
      return {
        status: 'ready',
        artifactId: artifact.artifactId,
        aggregateSha256: artifact.aggregateSha256,
        previewGrantId: `prv:${sha256Hex(`${verifiedPubkey}:${artifact.artifactId}`).slice(0, 24)}`,
        expiresAtMs: Date.now() + 30 * 60 * 1000,
        capabilityDigest: artifact.capabilityDigest,
        runtimeVariant: artifact.runtimeVariant,
        files: artifact.files,
        nextAction: 'review_capabilities',
      };
    }

    return {
      status: 'ready',
      artifactId: artifact.artifactId,
      aggregateSha256: artifact.aggregateSha256,
      capabilityDigest: artifact.capabilityDigest,
      runtimeVariant: artifact.runtimeVariant,
      required: artifact.requiredCapabilities,
      optional: artifact.optionalCapabilities,
      nextAction: 'sign_manifest',
    };
  }

  // -------------------------------------------------------------------------
  // 12. remix_import
  // -------------------------------------------------------------------------

  async remixImport(verifiedPubkey: string, rawArgs: unknown): Promise<Record<string, unknown>> {
    assertVerifiedPubkey(verifiedPubkey);
    const args = remixImportInputSchema.parse(rawArgs);

    if ('action' in args) {
      const decoded = Buffer.from(args.data, 'base64');
      if (decoded.toString('base64') !== args.data) {
        return {
          status: 'denied',
          code: 'REMIX_ASSET_PART_NON_CANONICAL_BASE64',
        };
      }
      if (decoded.byteLength === 0 || decoded.byteLength > 8_000) {
        return {
          status: 'denied',
          code: 'REMIX_ASSET_PART_OUT_OF_BOUNDS',
        };
      }
      const staged = this.store.stageRemixAssetPart({
        ownerPubkey: verifiedPubkey,
        eventId: args.eventId,
        artifactHash: args.artifactHash,
        index: args.index,
        total: args.total,
        bytes: new Uint8Array(decoded),
      });
      return {
        status: 'staged',
        eventId: args.eventId,
        artifactHash: args.artifactHash,
        index: args.index,
        received: staged.received,
        total: staged.total,
      };
    }

    if (!verifySignature(args.event as NostrEvent)) {
      return { status: 'denied', code: 'REMIX_MANIFEST_SIGNATURE_INVALID' };
    }

    let validated;
    try {
      validated = await validateManifest(args.event);
    } catch (error) {
      return {
        status: 'denied',
        code: 'REMIX_MANIFEST_INVALID',
        message: redactDiagnosticMessage(error instanceof Error ? error.message : String(error), 200),
      };
    }

    let decodedAddr;
    try {
      decodedAddr = decodeAddress(args.naddr);
    } catch {
      return { status: 'denied', code: 'REMIX_NADDR_INVALID' };
    }

    const expectedIdentifier =
      args.event.kind === ROOT_NAPPLET_KIND
        ? args.event.id
        : args.event.tags.find((t) => t[0] === 'd')?.[1] ?? '';
    if (
      decodedAddr.kind !== args.event.kind ||
      decodedAddr.pubkey !== args.event.pubkey ||
      decodedAddr.identifier !== expectedIdentifier
    ) {
      return { status: 'denied', code: 'REMIX_NADDR_MISMATCH' };
    }

    let htmlBytes: Uint8Array | null = null;
    if (args.assetUploaded) {
      const staged = this.store.consumeStagedRemixAsset(
        verifiedPubkey,
        args.event.id,
        validated.artifactHash,
      );
      if (!staged.ok) {
        return { status: 'denied', code: staged.code };
      }
      htmlBytes = staged.bytes;
    }

    const saved = this.store.saveRemixImport({
      ownerPubkey: verifiedPubkey,
      eventId: args.event.id,
      naddr: args.naddr,
      artifactHash: validated.artifactHash,
      title: validated.title ?? 'Remixed Napplet',
      description: validated.description || 'Imported napplet remix basis',
      htmlBytes,
      manifest: args.event,
    });

    return {
      status: 'ok',
      remixReference: saved.remixReference,
      eventId: saved.eventId,
      artifactHash: saved.artifactHash,
      title: saved.title,
      description: saved.description,
      assetVerified: Boolean(htmlBytes),
    };
  }

  // -------------------------------------------------------------------------
  // 13. publication (Strictly User-Signed NIP-5D Manifest Verification)
  // -------------------------------------------------------------------------

  async publication(verifiedPubkey: string, rawArgs: unknown): Promise<PublicationResult> {
    assertVerifiedPubkey(verifiedPubkey);
    const args = publicationInputSchema.parse(rawArgs);
    if (!this.enablePublication) {
      return { status: 'publication_unavailable', nextAction: 'preview' };
    }

    if (args.action === 'create_intent') {
      const requestHash = sha256Hex(
        canonicalJson({
          sessionId: args.sessionId,
          artifactId: args.artifactId,
          runtimeVariant: args.runtimeVariant,
          purpose: args.purpose,
          consent: args.consent,
        }),
      );
      const created = this.store.createPublicationIntentAtomic({
        ownerPubkey: verifiedPubkey,
        sessionId: args.sessionId,
        artifactId: args.artifactId,
        runtimeVariant: args.runtimeVariant,
        idempotencyKey: args.idempotencyKey,
        requestHash,
        purpose: args.purpose,
        blossomServers: this.blossomServers,
      });
      if (!created.ok) {
        return {
          status: 'denied',
          code: created.code,
          ...(created.message ? { message: created.message } : {}),
        };
      }
      const intent = created.intent;
      return {
        status: intent.state,
        intentId: intent.intentId,
        artifactId: intent.artifactId,
        fingerprint: intent.fingerprint,
        normalizedDTag: intent.normalizedDTag,
        capabilityDigest: intent.capabilityDigest,
        expiresAtMs: intent.expiresAtMs,
        manifestTemplate: intent.template,
        ...(intent.ownerEventId ? { ownerEventId: intent.ownerEventId } : {}),
        nextAction: intent.state === 'complete' ? 'none' : 'sign_manifest',
      };
    }

    if (args.action === 'status') {
      const intent = this.store.getPublicationIntentForOwner(verifiedPubkey, args.intentId);
      if (!intent) {
        return { status: 'denied', code: 'PUBLICATION_NOT_FOUND_OR_DENIED' };
      }
      return {
        status: intent.state,
        intentId: intent.intentId,
        artifactId: intent.artifactId,
        fingerprint: intent.fingerprint,
        normalizedDTag: intent.normalizedDTag,
        capabilityDigest: intent.capabilityDigest,
        expiresAtMs: intent.expiresAtMs,
        ...(intent.ownerEventId ? { ownerEventId: intent.ownerEventId } : {}),
        safeRelayEvidenceCount: intent.safeRelayEvidenceCount,
        safeServerEvidenceCount: intent.safeServerEvidenceCount,
        nextAction:
          intent.state === 'complete'
            ? 'none'
            : intent.state === 'intent_ready'
              ? 'sign_manifest'
              : 'reconcile_publication',
      };
    }

    if (args.action === 'reconcile') {
      const intent = this.store.getPublicationIntentForOwner(verifiedPubkey, args.intentId);
      if (!intent) {
        return { status: 'denied', code: 'PUBLICATION_NOT_FOUND_OR_DENIED' };
      }
      if (!intent.signedEvent || !intent.ownerEventId) {
        return {
          status: intent.state,
          intentId: intent.intentId,
          artifactId: intent.artifactId,
          fingerprint: intent.fingerprint,
          normalizedDTag: intent.normalizedDTag,
          capabilityDigest: intent.capabilityDigest,
          expiresAtMs: intent.expiresAtMs,
          nextAction: 'sign_manifest',
        };
      }
      let relayResults = intent.relayResults;
      if (intent.state !== 'complete' && this.publicationRelays) {
        relayResults = this.publicationRelays.verifyPublished
          ? await this.publicationRelays.verifyPublished(intent.ownerEventId, verifiedPubkey)
          : await this.publicationRelays.publish(intent.signedEvent as unknown as NostrEvent);
        if (!relayResults.some((r) => r.ok)) {
          relayResults = await this.publicationRelays.publish(
            intent.signedEvent as unknown as NostrEvent,
          );
        }
        const updated = this.store.recordPublicationSubmissionAtomic({
          ownerPubkey: verifiedPubkey,
          intentId: intent.intentId,
          signedEvent: intent.signedEvent,
          ownerEventId: intent.ownerEventId,
          relayResults,
          safeServerEvidenceCount: intent.safeServerEvidenceCount,
        });
        return {
          status: updated.state,
          intentId: updated.intentId,
          artifactId: updated.artifactId,
          fingerprint: updated.fingerprint,
          normalizedDTag: updated.normalizedDTag,
          ownerEventId: updated.ownerEventId ?? undefined,
          safeRelayEvidenceCount: updated.safeRelayEvidenceCount,
          safeServerEvidenceCount: updated.safeServerEvidenceCount,
          nextAction: updated.state === 'complete' ? 'none' : 'reconcile_publication',
        };
      }
      return {
        status: intent.state,
        intentId: intent.intentId,
        artifactId: intent.artifactId,
        fingerprint: intent.fingerprint,
        normalizedDTag: intent.normalizedDTag,
        ...(intent.ownerEventId ? { ownerEventId: intent.ownerEventId } : {}),
        safeRelayEvidenceCount: intent.safeRelayEvidenceCount,
        safeServerEvidenceCount: intent.safeServerEvidenceCount,
        nextAction: intent.state === 'complete' ? 'none' : 'reconcile_publication',
      };
    }

    // action === 'submit_signed_manifest'
    const intent = this.store.getPublicationIntentForOwner(verifiedPubkey, args.intentId);
    if (!intent) {
      return { status: 'denied', code: 'PUBLICATION_NOT_FOUND_OR_DENIED' };
    }
    if (
      args.command.intentId !== intent.intentId ||
      args.command.intentFingerprint !== intent.fingerprint
    ) {
      return { status: 'denied', code: 'PUBLICATION_INTENT_MISMATCH' };
    }
    if (intent.expiresAtMs <= Date.now() && intent.state === 'intent_ready') {
      return { status: 'denied', code: 'PUBLICATION_INTENT_EXPIRED' };
    }

    // Re-verify stored immutable artifact bytes before publishing!
    const verifiedArtifact = this.store.getVerifiedArtifactForOwner(
      verifiedPubkey,
      intent.sessionId,
      intent.artifactId,
    );
    if (!verifiedArtifact.ok) {
      return { status: 'denied', code: 'PUBLICATION_ARTIFACT_INTEGRITY_FAILED' };
    }

    // Strictly verify owner's cryptographic signature — NEVER accept unsigned or foreign-signed manifests!
    const event = args.event as NostrEvent;
    if (event.kind !== NAPPLET_KIND) {
      return { status: 'denied', code: 'PUBLICATION_MANIFEST_INVALID' };
    }
    if (event.pubkey !== verifiedPubkey) {
      return {
        status: 'denied',
        code: 'PUBLICATION_SIGNER_MISMATCH',
        message: 'Manifest must be signed by the verified owner pubkey.',
      };
    }
    if (!verifySignature(event)) {
      return {
        status: 'denied',
        code: 'PUBLICATION_SIGNATURE_INVALID',
        message: 'NIP-5D manifest Schnorr signature or event ID is invalid.',
      };
    }

    let validatedManifest;
    try {
      validatedManifest = await validateManifest(event);
    } catch (error) {
      return {
        status: 'denied',
        code: 'PUBLICATION_MANIFEST_INVALID',
        message: redactDiagnosticMessage(error instanceof Error ? error.message : String(error), 200),
      };
    }

    const dTag = event.tags.find((t) => t[0] === 'd')?.[1];
    if (dTag !== intent.normalizedDTag) {
      return {
        status: 'denied',
        code: 'PUBLICATION_DTAG_MISMATCH',
        message: 'Signed manifest d tag does not match the prepared publication intent.',
      };
    }
    if (
      validatedManifest.artifactHash !== intent.artifactSha256 ||
      validatedManifest.artifactHash !== verifiedArtifact.artifact.aggregateSha256
    ) {
      return {
        status: 'denied',
        code: 'PUBLICATION_ARTIFACT_MISMATCH',
        message: 'Signed manifest artifact hash (x) does not match the verified immutable artifact.',
      };
    }

    // Idempotent submission if the exact signed event is already complete; reject competing event IDs.
    if (intent.state === 'complete') {
      if (intent.ownerEventId !== event.id) {
        return {
          status: 'denied',
          code: 'PUBLICATION_ALREADY_COMPLETED',
          message: 'Publication intent is already complete with a different signed event.',
        };
      }
      return {
        status: 'complete',
        intentId: intent.intentId,
        artifactId: intent.artifactId,
        fingerprint: intent.fingerprint,
        normalizedDTag: intent.normalizedDTag,
        ownerEventId: intent.ownerEventId,
        safeRelayEvidenceCount: intent.safeRelayEvidenceCount,
        safeServerEvidenceCount: intent.safeServerEvidenceCount,
        nextAction: 'none',
      };
    }

    const relayResults = this.publicationRelays
      ? await this.publicationRelays.publish(event)
      : [];
    // Honest evidence reporting: zero Blossom server receipts until a dedicated Blossom
    // verification port independently confirms the immutable `x` hash on those origins.
    const updated = this.store.recordPublicationSubmissionAtomic({
      ownerPubkey: verifiedPubkey,
      intentId: intent.intentId,
      signedEvent: args.event,
      ownerEventId: event.id,
      relayResults,
      safeServerEvidenceCount: 0,
    });

    return {
      status: updated.state,
      intentId: updated.intentId,
      artifactId: updated.artifactId,
      fingerprint: updated.fingerprint,
      normalizedDTag: updated.normalizedDTag,
      ownerEventId: updated.ownerEventId ?? undefined,
      attestationId: args.command.operationIds.attestation,
      deploymentId: args.command.operationIds.deploy,
      safeRelayEvidenceCount: updated.safeRelayEvidenceCount,
      safeServerEvidenceCount: updated.safeServerEvidenceCount,
      nextAction: updated.state === 'complete' ? 'none' : 'reconcile_publication',
    };
  }

  // -------------------------------------------------------------------------
  // 14. operation_diagnostic
  // -------------------------------------------------------------------------

  operationDiagnostic(verifiedPubkey: string, rawArgs: unknown): OperationDiagnosticResult {
    assertVerifiedPubkey(verifiedPubkey);
    const args = operationDiagnosticInputSchema.parse(rawArgs);
    return this.store.getOperationDiagnosticForOwner(verifiedPubkey, args.operationId);
  }

  // -------------------------------------------------------------------------
  // 15. development_faucet (Dev-Gated Only; Refused Honestly in Prod Mode)
  // -------------------------------------------------------------------------

  async developmentFaucet(
    verifiedPubkey: string,
    rawArgs: unknown,
  ): Promise<Record<string, unknown>> {
    assertVerifiedPubkey(verifiedPubkey);
    const args = developmentFaucetInputSchema.parse(rawArgs);
    if (!this.allowDevelopmentFaucet || this.mode !== 'development') {
      return {
        status: 'denied',
        code: 'DEVELOPMENT_FAUCET_UNAVAILABLE',
        message: 'development_faucet is disabled in production mode.',
      };
    }
    const amountSat = BigInt(args.amount);
    if (amountSat <= 0n || amountSat > DEVELOPMENT_FAUCET_MAX_SAT) {
      return {
        status: 'denied',
        code: 'DEVELOPMENT_FAUCET_CAP_EXCEEDED',
        message: `development_faucet is capped at ${DEVELOPMENT_FAUCET_MAX_SAT.toString()} test sats.`,
      };
    }
    const cashu = this.payments.get(PMI_CASHU_V4_DIRECT);
    if (!cashu || cashu.realValue || !cashu.mintTestToken) {
      return {
        status: 'denied',
        code: 'DEVELOPMENT_FAUCET_UNAVAILABLE',
        message: 'Local test Cashu adapter is not installed.',
      };
    }
    const token = await cashu.mintTestToken(amountSat);
    return {
      status: 'ok',
      pmi: PMI_CASHU_V4_DIRECT,
      amount: amountSat.toString(),
      unit: 'test_sat',
      realValue: false,
      token,
    };
  }
}
