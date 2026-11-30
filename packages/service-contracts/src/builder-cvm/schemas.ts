import { z } from 'zod';

/** Protocol identifier matching the upstream `napplet/cvm` v1 contract catalog. */
export const NAPPLET_CVM_PROTOCOL = 'napplet-cvm-v1' as const;

/** CEP-8 Payment Method Identifier for direct Cashu v4 bearer payments. */
export const PMI_CASHU_V4_DIRECT = 'bitcoin-cashu-v4-direct' as const;

/** CEP-8 Payment Method Identifier for Lightning BOLT11 invoices. */
export const PMI_LIGHTNING_BOLT11 = 'bitcoin-lightning-bolt11' as const;

/** CEP-15 common-schema metadata namespace. */
export const CEP15_COMMON_SCHEMA_NAMESPACE = 'io.contextvm/common-schema' as const;

export const BUILDER_CVM_TOOL_NAMES = [
  'service_info',
  'account_status',
  'top_up',
  'funded_admission',
  'approve_session_cap',
  'start_session',
  'revise_session',
  'resume_session',
  'session_status',
  'projects',
  'preview',
  'remix_import',
  'publication',
  'operation_diagnostic',
  'development_faucet',
] as const;

export type BuilderCvmToolName = (typeof BUILDER_CVM_TOOL_NAMES)[number];

/** Core `napplet-cvm-v1` tools advertised in production mode (excludes dev-only faucet). */
export const BUILDER_CVM_PRODUCTION_TOOLS = [
  'service_info',
  'account_status',
  'top_up',
  'funded_admission',
  'approve_session_cap',
  'start_session',
  'revise_session',
  'resume_session',
  'session_status',
  'projects',
  'preview',
  'remix_import',
  'publication',
  'operation_diagnostic',
] as const;

// ---------------------------------------------------------------------------
// Primitive pattern schemas matching `napplet-cvm-v1.json`
// ---------------------------------------------------------------------------

export const positiveDecimalStringSchema = z.string().regex(/^[1-9][0-9]*$/);
export const nonNegativeDecimalStringSchema = z.string().regex(/^(0|[1-9][0-9]*)$/);
export const signedDecimalStringSchema = z.string().regex(/^-?(0|[1-9][0-9]*)$/);
export const boundedDecimalStringSchema = z.string().regex(/^\d{1,30}$/);
export const hex64Schema = z.string().regex(/^[a-f0-9]{64}$/);
export const hex128Schema = z.string().regex(/^[a-f0-9]{128}$/);
export const paymentMethodIdSchema = z.string().regex(/^[a-z][a-z0-9._-]{0,95}$/);
export const paymentInteractionModeSchema = z.enum(['transparent', 'explicit_gating']);
export const remixReferenceSchema = z.string().regex(/^remix:[a-f0-9]{64}$/);
export const artifactIdSchema = z.string().regex(/^artifact:sha256:[a-f0-9]{64}$/);
export const resourceIdentifierSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,255}$/);
export const usageDimensionSchema = z.enum([
  'input_tokens',
  'output_tokens',
  'cached_tokens',
  'reasoning_tokens',
]);
export const costLineDimensionSchema = z.enum([
  'input_tokens',
  'output_tokens',
  'cached_tokens',
  'reasoning_tokens',
  'service_fee',
]);
export const projectStageSchema = z.enum([
  'pending',
  'active',
  'verified',
  'published',
  'failed',
  'unconfirmed',
  'expired',
]);

// ---------------------------------------------------------------------------
// Tool input schemas (strict — no body `principal` or owner override allowed)
// ---------------------------------------------------------------------------

export const serviceInfoInputSchema = z.object({}).strict();
export const accountStatusInputSchema = z.object({}).strict();

const maxSafeIntegerBigInt = BigInt(Number.MAX_SAFE_INTEGER);

export const topUpInputObjectSchema = z
  .object({
    idempotencyKey: z.string().min(1).max(240),
    pmi: paymentMethodIdSchema,
    mode: paymentInteractionModeSchema,
    amount: positiveDecimalStringSchema
      .refine((v) => BigInt(v) <= maxSafeIntegerBigInt, 'amount exceeds MAX_SAFE_INTEGER')
      .optional(),
    credits: positiveDecimalStringSchema
      .refine((v) => BigInt(v) <= maxSafeIntegerBigInt, 'credits exceeds MAX_SAFE_INTEGER')
      .optional(),
    maxFee: z
      .string()
      .regex(/^[0-9]+$/)
      .refine((v) => BigInt(v) <= maxSafeIntegerBigInt, 'maxFee exceeds MAX_SAFE_INTEGER')
      .optional(),
    topUpId: z.string().min(1).max(240).optional(),
  })
  .strict();

export const topUpInputSchema = topUpInputObjectSchema.refine(
  (v) => (v.amount === undefined) !== (v.credits === undefined),
  'Provide exactly one of amount or credits',
);

export const fundedAdmissionInputSchema = z
  .object({
    idempotencyKey: z.string().min(1).max(240),
    requestedCap: positiveDecimalStringSchema,
    unit: z.literal('sat'),
  })
  .strict();

export const approveSessionCapInputSchema = z
  .object({
    sessionId: resourceIdentifierSchema,
    admissionReference: resourceIdentifierSchema,
    idempotencyKey: z.string().min(1).max(160),
    expectedApprovedCap: positiveDecimalStringSchema,
    maximum: positiveDecimalStringSchema,
    unit: z.literal('sat'),
  })
  .strict();

export const fundedStartSessionInputSchema = z
  .object({
    remixReference: remixReferenceSchema.optional(),
    admissionReference: z.string().min(1).max(256),
    idempotencyKey: z.string().min(1).max(240),
    maximum: positiveDecimalStringSchema,
    idea: z.string().min(1).max(4000),
  })
  .strict();

export const preAdmissionStartSessionInputSchema = z
  .object({
    remixReference: remixReferenceSchema.optional(),
    mode: z.literal('pre_admission'),
    idempotencyKey: z.string().min(1).max(240),
    maximum: positiveDecimalStringSchema,
    idea: z.string().min(1).max(4000),
  })
  .strict();

export const startSessionInputSchema = z.union([
  fundedStartSessionInputSchema,
  preAdmissionStartSessionInputSchema,
]);

export const startSessionMcpInputSchema = z
  .object({
    remixReference: remixReferenceSchema.optional(),
    admissionReference: z.string().min(1).max(256).optional(),
    mode: z.literal('pre_admission').optional(),
    idempotencyKey: z.string().min(1).max(240),
    maximum: positiveDecimalStringSchema,
    idea: z.string().min(1).max(4000),
  })
  .strict();

export const reviseSessionInputSchema = z
  .object({
    sessionId: z.string().min(1).max(256),
    admissionReference: z.string().min(1).max(256),
    idempotencyKey: z.string().min(1).max(240),
    expectedVersion: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    maximum: positiveDecimalStringSchema,
    revision: z.string().min(1).max(4000),
    repairOperationId: z.string().min(1).max(240).optional(),
  })
  .strict();

export const resumeSessionCheckpointInputSchema = z
  .object({
    sessionId: z.string().min(1).max(256),
    checkpointId: z.string().min(1).max(256),
    expectedSessionVersion: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    expectedCheckpointVersion: z.literal(1),
    idempotencyKey: z.string().min(1).max(240),
    approvePendingAction: z.literal(true),
    capApprovalReference: z.string().min(1).max(256),
    pendingAction: z
      .object({
        reference: z.string().min(1).max(256),
        fingerprint: hex64Schema,
        kind: z.enum(['start_session', 'revise_session', 'repair']),
        maximum: nonNegativeDecimalStringSchema,
      })
      .strict(),
  })
  .strict();

export const resumeSessionPendingActionInputSchema = z
  .object({
    kind: z.literal('pending_action'),
    checkpointId: z.string().min(1).max(256),
    expectedCheckpointVersion: z.literal(1),
    expectedSessionVersion: z.literal(0),
    idempotencyKey: z.string().min(1).max(240),
    approvePendingAction: z.literal(true),
    admissionReference: z.string().min(1).max(256),
    pendingAction: z
      .object({
        reference: z.string().min(1).max(256),
        fingerprint: hex64Schema,
        kind: z.literal('start_session'),
        maximum: positiveDecimalStringSchema,
      })
      .strict(),
  })
  .strict();

export const resumeSessionInputSchema = z.union([
  resumeSessionCheckpointInputSchema,
  resumeSessionPendingActionInputSchema,
]);

export const resumeSessionMcpInputSchema = z
  .object({
    kind: z.literal('pending_action').optional(),
    sessionId: z.string().min(1).max(256).optional(),
    checkpointId: z.string().min(1).max(256),
    expectedSessionVersion: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    expectedCheckpointVersion: z.literal(1),
    idempotencyKey: z.string().min(1).max(240),
    approvePendingAction: z.literal(true),
    capApprovalReference: z.string().min(1).max(256).optional(),
    admissionReference: z.string().min(1).max(256).optional(),
    pendingAction: z
      .object({
        reference: z.string().min(1).max(256),
        fingerprint: hex64Schema,
        kind: z.enum(['start_session', 'revise_session', 'repair']),
        maximum: nonNegativeDecimalStringSchema,
      })
      .strict(),
  })
  .strict();

export const sessionStatusBySessionInputSchema = z
  .object({
    sessionId: z.string().min(1).max(256),
    billing: z
      .object({
        limit: z.number().int().min(1).max(50).optional(),
        cursor: z.string().min(1).max(240).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export const sessionStatusPendingActionInputSchema = z
  .object({
    kind: z.literal('pending_action'),
    checkpointId: z.string().min(1).max(256),
  })
  .strict();

export const sessionStatusInputSchema = z.union([
  sessionStatusBySessionInputSchema,
  sessionStatusPendingActionInputSchema,
]);

export const sessionStatusMcpInputSchema = z
  .object({
    sessionId: z.string().min(1).max(256).optional(),
    billing: z
      .object({
        limit: z.number().int().min(1).max(50).optional(),
        cursor: z.string().min(1).max(240).optional(),
      })
      .strict()
      .optional(),
    kind: z.literal('pending_action').optional(),
    checkpointId: z.string().min(1).max(256).optional(),
  })
  .strict();

export const projectsListInputSchema = z
  .object({
    action: z.literal('list'),
    limit: z.number().int().min(1).max(50).optional(),
    after: z.string().min(1).max(240).optional(),
    stage: projectStageSchema.optional(),
  })
  .strict();

export const projectsGetInputSchema = z
  .object({
    action: z.literal('get'),
    id: z.string().min(1).max(240),
  })
  .strict();

export const projectsRenameInputSchema = z
  .object({
    action: z.literal('rename'),
    id: z.string().min(1).max(240),
    title: z.string().min(1).max(120),
  })
  .strict();

export const projectsCostsInputSchema = z
  .object({
    action: z.literal('costs'),
    id: z.string().min(1).max(240),
    limit: z.number().int().min(1).max(50).optional(),
    after: z.string().min(1).max(240).optional(),
  })
  .strict();

export const projectsRestoreInputSchema = z
  .object({
    action: z.literal('restore'),
    id: z.string().min(1).max(240),
    artifactId: artifactIdSchema,
    expectedVersion: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    idempotencyKey: z.string().min(1).max(240),
  })
  .strict();

export const projectsInputSchema = z.discriminatedUnion('action', [
  projectsListInputSchema,
  projectsGetInputSchema,
  projectsRenameInputSchema,
  projectsCostsInputSchema,
  projectsRestoreInputSchema,
]);

export const projectsMcpInputSchema = z
  .object({
    action: z.enum(['list', 'get', 'rename', 'costs', 'restore']),
    id: z.string().min(1).max(240).optional(),
    limit: z.number().int().min(1).max(50).optional(),
    after: z.string().min(1).max(240).optional(),
    stage: projectStageSchema.optional(),
    title: z.string().min(1).max(120).optional(),
    artifactId: artifactIdSchema.optional(),
    expectedVersion: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    idempotencyKey: z.string().min(1).max(240).optional(),
  })
  .strict();

export const previewInputSchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('descriptor'),
      sessionId: z.string().min(1).max(256),
      artifactId: z.string().min(1).max(256),
      runtimeVariant: z.string().min(1).max(128),
    })
    .strict(),
  z
    .object({
      action: z.literal('review_capabilities'),
      sessionId: z.string().min(1).max(256),
      artifactId: z.string().min(1).max(256),
      runtimeVariant: z.string().min(1).max(128),
    })
    .strict(),
]);

export const previewMcpInputSchema = z
  .object({
    action: z.enum(['descriptor', 'review_capabilities']),
    sessionId: z.string().min(1).max(256),
    artifactId: z.string().min(1).max(256),
    runtimeVariant: z.string().min(1).max(128),
  })
  .strict();

export const signedNappletManifestEventSchema = z
  .object({
    id: hex64Schema,
    pubkey: hex64Schema,
    created_at: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    kind: z.literal(35129),
    tags: z.array(z.array(z.string().max(4096)).min(1).max(16)).max(128),
    content: z.string().max(64000),
    sig: hex128Schema,
  })
  .strict();

export const signedRemixManifestEventSchema = z
  .object({
    id: hex64Schema,
    pubkey: hex64Schema,
    sig: hex128Schema,
    kind: z.union([z.literal(15129), z.literal(35129)]),
    created_at: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    content: z.string().max(8000),
    tags: z.array(z.array(z.string().max(2048)).max(8)).max(256),
  })
  .strict();

export const remixImportManifestInputSchema = z
  .object({
    naddr: z.string().min(1).max(4096),
    event: signedRemixManifestEventSchema,
    assetUploaded: z.boolean().optional(),
  })
  .strict();

export const remixImportAssetPartInputSchema = z
  .object({
    action: z.literal('asset_part'),
    eventId: hex64Schema,
    artifactHash: hex64Schema,
    index: z.number().int().min(0).max(15),
    total: z.number().int().min(1).max(16),
    data: z
      .string()
      .min(1)
      .max(10668)
      .regex(/^[A-Za-z0-9+/]+={0,2}$/),
  })
  .strict()
  .refine((v) => v.index < v.total, 'index must be strictly less than total');

export const remixImportInputSchema = z.union([
  remixImportManifestInputSchema,
  remixImportAssetPartInputSchema,
]);

export const remixImportMcpInputSchema = z
  .object({
    action: z.literal('asset_part').optional(),
    naddr: z.string().min(1).max(4096).optional(),
    event: signedRemixManifestEventSchema.optional(),
    assetUploaded: z.boolean().optional(),
    eventId: hex64Schema.optional(),
    artifactHash: hex64Schema.optional(),
    index: z.number().int().min(0).max(15).optional(),
    total: z.number().int().min(1).max(16).optional(),
    data: z
      .string()
      .min(1)
      .max(10668)
      .regex(/^[A-Za-z0-9+/]+={0,2}$/)
      .optional(),
  })
  .strict();

export const signedPublicationCommandSchema = z
  .object({
    commandId: z.string().min(1).max(256),
    intentId: z.string().min(1).max(256),
    intentFingerprint: hex64Schema,
    operationIds: z
      .object({
        deploy: z.string().min(1).max(256),
        ownerManifest: z.string().min(1).max(256),
        attestation: z.string().min(1).max(256),
      })
      .strict(),
  })
  .strict();

export const publicationCreateIntentInputSchema = z
  .object({
    action: z.literal('create_intent'),
    sessionId: z.string().min(1).max(256),
    artifactId: z.string().min(1).max(256),
    runtimeVariant: z.string().min(1).max(128),
    idempotencyKey: z.string().min(1).max(240),
    purpose: z.string().min(1).max(512),
    consent: z.literal('approved'),
  })
  .strict();

export const publicationSubmitSignedManifestInputSchema = z
  .object({
    action: z.literal('submit_signed_manifest'),
    intentId: z.string().min(1).max(256),
    command: signedPublicationCommandSchema,
    event: signedNappletManifestEventSchema,
  })
  .strict();

export const publicationStatusInputSchema = z
  .object({
    action: z.literal('status'),
    intentId: z.string().min(1).max(256),
  })
  .strict();

export const publicationReconcileInputSchema = z
  .object({
    action: z.literal('reconcile'),
    intentId: z.string().min(1).max(256),
  })
  .strict();

export const publicationInputSchema = z.discriminatedUnion('action', [
  publicationCreateIntentInputSchema,
  publicationSubmitSignedManifestInputSchema,
  publicationStatusInputSchema,
  publicationReconcileInputSchema,
]);

export const publicationMcpInputSchema = z
  .object({
    action: z.enum(['create_intent', 'submit_signed_manifest', 'status', 'reconcile']),
    sessionId: z.string().min(1).max(256).optional(),
    artifactId: z.string().min(1).max(256).optional(),
    runtimeVariant: z.string().min(1).max(128).optional(),
    idempotencyKey: z.string().min(1).max(240).optional(),
    purpose: z.string().min(1).max(512).optional(),
    consent: z.literal('approved').optional(),
    intentId: z.string().min(1).max(256).optional(),
    command: signedPublicationCommandSchema.optional(),
    event: signedNappletManifestEventSchema.optional(),
  })
  .strict();

export const operationDiagnosticInputSchema = z
  .object({
    operationId: z.string().min(1).max(240),
  })
  .strict();

export const developmentFaucetInputSchema = z
  .object({
    amount: z.string().regex(/^[1-9][0-9]{0,4}$/),
  })
  .strict();

// ---------------------------------------------------------------------------
// Wire Result Schemas matching `napplet-cvm-v1.json`
// ---------------------------------------------------------------------------

export const generationEstimateEntrySchema = z
  .object({
    samples: z.number().int().min(1).max(30),
    basis: z.enum(['create', 'revise', 'all']),
    cost: z
      .object({
        low: z.string().regex(/^(0|[1-9][0-9]{0,18})$/),
        high: z.string().regex(/^(0|[1-9][0-9]{0,18})$/),
      })
      .strict(),
    seconds: z
      .object({
        low: z.number().int().positive(),
        high: z.number().int().positive(),
      })
      .strict(),
  })
  .strict();

export const generationEstimatesSchema = z
  .object({
    unit: z.enum(['test_sat', 'sat']),
    windowDays: z.literal(30),
    create: generationEstimateEntrySchema.nullable(),
    revise: generationEstimateEntrySchema.nullable(),
  })
  .strict();

export const serviceInfoResultSchema = z
  .object({
    protocol: z.literal(NAPPLET_CVM_PROTOCOL),
    mode: z.enum(['development', 'production']),
    wireFormat: z.literal('mcp-structured-content'),
    runtimeVariant: z.string().min(1).max(128),
    provider: z
      .object({
        label: z.string().min(1).max(128),
        id: z.string().min(1).max(128),
        model: z.string().min(1).max(128),
        profileId: z.string().min(1).max(128),
        priceCardId: z.string().min(1).max(128),
      })
      .strict(),
    availability: z
      .object({
        acceptingJobs: z.boolean(),
        topUpAvailable: z.boolean(),
        sessionCapsAvailable: z.boolean(),
        previewAvailable: z.boolean(),
        publicationAvailable: z.boolean(),
        developmentFaucetAvailable: z.boolean(),
        pmis: z.array(paymentMethodIdSchema),
        paymentInteraction: z.array(paymentInteractionModeSchema),
      })
      .strict(),
    ceilings: z
      .object({
        minimumTopUpSat: positiveDecimalStringSchema,
        maximumTopUpSat: positiveDecimalStringSchema,
        minActionCapSat: positiveDecimalStringSchema,
        defaultActionCapSat: positiveDecimalStringSchema,
        maxActionCapSat: positiveDecimalStringSchema,
        unit: z.literal('sat'),
      })
      .strict(),
    estimates: generationEstimatesSchema.nullable(),
  })
  .strict();

export const accountStatusResultSchema = z
  .object({
    status: z.literal('ok'),
    accountId: z.string().min(1),
    unit: z.literal('sat'),
    settledBalance: nonNegativeDecimalStringSchema,
    heldBalance: nonNegativeDecimalStringSchema,
    availableBalance: nonNegativeDecimalStringSchema,
    topUps: z.array(
      z
        .object({
          topUpId: z.string().min(1),
          pmi: paymentMethodIdSchema,
          amount: positiveDecimalStringSchema,
          state: z.enum(['pending', 'settled', 'failed', 'expired']),
          createdAt: z.string().min(1),
        })
        .strict(),
    ),
    admissions: z.array(
      z
        .object({
          admissionReference: z.string().min(1),
          approvedCap: positiveDecimalStringSchema,
          heldAmount: nonNegativeDecimalStringSchema,
          spentAmount: nonNegativeDecimalStringSchema,
          sessionId: z.string().min(1).nullable(),
          state: z.enum(['active', 'closed']),
        })
        .strict(),
    ),
    sessions: z.array(
      z
        .object({
          sessionId: z.string().min(1),
          title: z.string().min(1).max(120),
          version: z.number().int().min(0),
          state: z.string().min(1),
          approvedCap: nonNegativeDecimalStringSchema,
          actualSpend: nonNegativeDecimalStringSchema,
        })
        .strict(),
    ),
  })
  .strict();

export const topUpResultSchema = z.union([
  z
    .object({
      topUpId: z.string().min(1),
      state: z.enum(['pending', 'settled', 'failed', 'expired']),
      status: z.string().min(1).optional(),
      rail: z.string().min(1).optional(),
      amount: positiveDecimalStringSchema.optional(),
      unit: z.literal('sat').optional(),
      safeDisplayReference: z.string().min(1).optional(),
      expiresAt: z.string().min(1).optional(),
      settlementReference: z.string().min(1).optional(),
      paymentInteraction: paymentInteractionModeSchema,
      explicitGatingIdentity: hex64Schema.optional(),
      paymentRequest: z.string().min(1).optional(),
      checkoutUrl: z.string().url().optional(),
    })
    .strict(),
  z
    .object({
      status: z.literal('denied'),
      code: z.string().min(1),
      message: z.string().max(512).optional(),
    })
    .strict(),
]);

export const fundedAdmissionResultSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('accepted'),
      admissionReference: z.string().min(1),
      approvedCap: positiveDecimalStringSchema,
      heldAmount: positiveDecimalStringSchema,
      unit: z.literal('sat'),
      payment: z.object({ generationPriceWaivedForAdmission: z.literal(true) }).strict(),
    })
    .strict(),
  z
    .object({
      status: z.literal('capacity_unavailable'),
      retryAfterSeconds: z.number().int().positive(),
      admissionReference: z.string().min(1),
      unit: z.literal('sat'),
      payment: z.object({ generationPriceWaivedForAdmission: z.literal(true) }).strict(),
    })
    .strict(),
  z
    .object({
      status: z.literal('refused'),
      code: z.string().min(1),
      retryable: z.boolean(),
      unit: z.literal('sat'),
      requiredAdditionalFunding: nonNegativeDecimalStringSchema.optional(),
    })
    .strict(),
  z
    .object({
      status: z.literal('reconciliation_pending'),
      retryAfterSeconds: z.number().int().positive(),
      admissionReference: z.string().min(1),
      unit: z.literal('sat'),
      payment: z.object({ generationPriceWaivedForAdmission: z.literal(true) }).strict(),
    })
    .strict(),
  z
    .object({
      status: z.literal('denied'),
      code: z.string().min(1),
    })
    .strict(),
]);

export const sessionCapDeniedCodeSchema = z.enum([
  'SESSION_CAP_NOT_FOUND_OR_DENIED',
  'SESSION_CAP_STALE_APPROVAL',
  'SESSION_CAP_INSUFFICIENT_BALANCE',
  'SESSION_CAP_INCREASE_REQUIRED',
  'SESSION_CAP_IDEMPOTENCY_CONFLICT',
]);

export const sessionCapApprovalResultSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('approved'),
      sessionId: resourceIdentifierSchema,
      admissionReference: resourceIdentifierSchema,
      approvalReference: resourceIdentifierSchema,
      previousApprovedCap: positiveDecimalStringSchema,
      approvedCap: positiveDecimalStringSchema,
      heldAmount: nonNegativeDecimalStringSchema,
      unit: z.literal('sat'),
    })
    .strict(),
  z
    .object({
      status: z.literal('denied'),
      code: sessionCapDeniedCodeSchema,
    })
    .strict(),
]);

export const sessionActionResultSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('needs_top_up'),
      code: z.literal('ACTION_AFFORDABILITY_REQUIRED'),
      accountId: z.string().min(1),
      sessionId: z.string().min(1),
      pendingActionReference: z.string().min(1),
      pendingActionFingerprint: hex64Schema,
      pendingActionKind: z.enum(['start_session', 'revise_session', 'repair']),
      actionMaximum: nonNegativeDecimalStringSchema,
      requiredAdditionalFunding: nonNegativeDecimalStringSchema,
      requiredCapApproval: nonNegativeDecimalStringSchema,
      settledBalance: nonNegativeDecimalStringSchema,
      availableBalance: nonNegativeDecimalStringSchema,
      remainingCap: nonNegativeDecimalStringSchema,
      graceDeadlineMs: z.number().int().min(0),
      checkpoint: z
        .object({
          state: z.literal('live_worker'),
          reference: z.string().min(1),
        })
        .strict(),
      nextRequiredAction: z.enum(['top_up', 'approve_cap', 'top_up_and_approve_cap']),
    })
    .strict(),
  z
    .object({
      status: z.literal('completed'),
      code: z.literal('ACTION_COMMITTED'),
      accountId: z.string().min(1),
      sessionId: z.string().min(1),
      sessionVersion: z.number().int().positive(),
      artifactVersion: z.number().int().positive(),
      artifactId: z.string().min(1).optional(),
      confirmedSpend: nonNegativeDecimalStringSchema,
      remainingCap: nonNegativeDecimalStringSchema,
      remainingBalance: nonNegativeDecimalStringSchema,
      nextAction: z.literal('revise_session'),
      operationId: z.string().min(1),
      generation: z
        .object({
          provider: z.string().min(1),
          model: z.string().min(1),
          profileId: z.string().min(1),
          priceCardId: z.string().min(1),
          usage: z
            .array(
              z
                .object({
                  dimension: z.string().min(1),
                  units: z.string().regex(/^[0-9]+$/),
                })
                .strict(),
            )
            .min(1),
          source: z.literal('durably recorded'),
          worker: z.literal('verified'),
        })
        .strict()
        .optional(),
    })
    .strict(),
  z
    .object({
      status: z.literal('failed'),
      code: z.enum([
        'WORKER_OR_ARTIFACT_FAILED',
        'RECONCILED_RECEIPT_FOUND',
        'PROVIDER_NOT_ACCEPTED',
        'MODEL_RESPONSE_INTERRUPTED',
      ]),
      accountId: z.string().min(1),
      sessionId: z.string().min(1),
      sessionVersion: z.number().int().min(0),
      artifactVersion: z.number().int().min(0),
      confirmedSpend: nonNegativeDecimalStringSchema,
      remainingCap: nonNegativeDecimalStringSchema,
      remainingBalance: nonNegativeDecimalStringSchema,
      nextAction: z.literal('revise_session'),
      operationId: z.string().min(1),
    })
    .strict(),
  z
    .object({
      status: z.literal('billing_invariant_failed'),
      code: z.string().min(1),
      accountId: z.string().min(1),
      sessionId: z.string().min(1),
      nextAction: z.literal('billing_reconciliation'),
      operationId: z.string().min(1),
    })
    .strict(),
  z
    .object({
      status: z.literal('usage_unknown'),
      code: z.literal('USAGE_UNKNOWN'),
      accountId: z.string().min(1),
      sessionId: z.string().min(1),
      nextAction: z.literal('billing_reconciliation'),
      operationId: z.string().min(1),
    })
    .strict(),
  z
    .object({
      status: z.literal('denied'),
      code: z.string().min(1),
    })
    .strict(),
]);

export const pendingActionStatusResultSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('saved'),
      checkpointId: z.string().min(1),
      reference: z.string().min(1),
      fingerprint: hex64Schema,
      maximum: positiveDecimalStringSchema,
      shortfall: z.string().regex(/^[0-9]+$/),
      version: z.literal(1),
      expiresAtMs: z.number().int().positive(),
      nextAction: z.literal('funded_admission'),
    })
    .strict(),
  z
    .object({
      status: z.enum(['bound', 'completed', 'failed']),
      checkpointId: z.string().min(1),
      reference: z.string().min(1),
      fingerprint: hex64Schema,
      maximum: positiveDecimalStringSchema,
      version: z.literal(1),
      expiresAtMs: z.number().int().positive(),
      nextAction: z.enum(['wait_for_current_action', 'revise_session', 'retry_resume']),
    })
    .strict(),
  z
    .object({
      status: z.literal('not_found_or_denied'),
    })
    .strict(),
]);

export const resumeSessionDeniedCodeSchema = z.enum([
  'RESUME_INVALID_COMMAND',
  'RESUME_CHECKPOINT_NOT_FOUND_OR_DENIED',
  'RESUME_PENDING_APPROVAL_REQUIRED',
  'RESUME_PENDING_ACTION_MISMATCH',
  'RESUME_CAP_APPROVAL_REQUIRED',
  'RESUME_COMPATIBILITY_DENIED',
  'RESUME_BALANCE_INSUFFICIENT',
  'RESUME_CAP_INSUFFICIENT',
  'RESUME_STALE_OR_CONFLICTING',
]);

export const resumeSessionResultSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('restored'),
      code: z.literal('RESUME_RESTORED'),
      sessionId: z.string().min(1),
      checkpointId: z.string().min(1),
      pendingActionReference: z.string().min(1),
    })
    .strict(),
  z
    .object({
      status: z.literal('reconciliation_pending'),
      code: z.enum([
        'RESUME_ALLOCATION_RECONCILIATION',
        'RESUME_RESTORE_RECONCILIATION',
        'RESUME_CHECKPOINT_RECONCILIATION',
        'RESUME_ACTION_RECONCILIATION',
      ]),
      sessionId: z.string().min(1),
      checkpointId: z.string().min(1),
      pendingActionReference: z.string().min(1),
    })
    .strict(),
  z
    .object({
      status: z.literal('denied'),
      code: resumeSessionDeniedCodeSchema,
    })
    .strict(),
]);

export const sessionStatusResultSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('ok'),
      session: z
        .object({
          id: z.string().min(1),
          version: z.number().int().min(0),
          state: z.enum([
            'prepared',
            'active',
            'failed',
            'usage_unknown',
            'billing_invariant_failed',
            'verified',
            'needs_top_up',
            'expired',
          ]),
          progress: z.enum([
            'waiting_for_dispatch',
            'waiting_for_funding',
            'running',
            'verified',
            'failed',
            'reconciliation_required',
          ]),
          maximum: nonNegativeDecimalStringSchema,
          actualSpend: nonNegativeDecimalStringSchema,
          remainingBalance: nonNegativeDecimalStringSchema,
          remainingCap: nonNegativeDecimalStringSchema,
          failedValidationOperationId: z.string().min(1).optional(),
          latestVerifiedArtifact: z
            .object({
              id: z.string().min(1),
              version: z.number().int().min(0),
            })
            .strict()
            .nullable(),
          verifiedArtifacts: z.array(
            z
              .object({
                id: z.string().min(1),
                version: z.number().int().positive(),
              })
              .strict(),
          ),
          timeline: z.array(
            z
              .object({
                stage: z.enum([
                  'source_recorded',
                  'provider_recorded',
                  'worker_completed',
                  'artifact_verified',
                  'ledger_settled',
                ]),
                at: z.string().min(1),
                detail: z.string().min(1).max(160),
              })
              .strict(),
          ),
          nextAction: z.enum([
            'revise_session',
            'resume_session',
            'billing_reconciliation',
            'wait_for_current_action',
            'top_up',
            'approve_cap',
            'top_up_and_approve_cap',
            'none',
          ]),
          continuation: z
            .union([
              z
                .object({
                  status: z.literal('needs_top_up'),
                  pendingAction: z
                    .object({
                      reference: z.string().min(1),
                      fingerprint: hex64Schema,
                      kind: z.enum(['start_session', 'revise_session', 'repair']),
                    })
                    .strict(),
                  actionMaximum: nonNegativeDecimalStringSchema,
                  requiredAdditionalFunding: nonNegativeDecimalStringSchema,
                  requiredCapApproval: nonNegativeDecimalStringSchema,
                  settledBalance: nonNegativeDecimalStringSchema,
                  availableBalance: nonNegativeDecimalStringSchema,
                  remainingCap: nonNegativeDecimalStringSchema,
                  graceDeadlineMs: z.number().int().min(0),
                  checkpoint: z
                    .object({
                      state: z.literal('live_worker'),
                      reference: z.string().min(1),
                    })
                    .strict(),
                  nextRequiredAction: z.enum([
                    'top_up',
                    'approve_cap',
                    'top_up_and_approve_cap',
                  ]),
                })
                .strict(),
              z
                .object({
                  status: z.literal('expired'),
                  checkpoint: z.object({ reference: z.string().min(1) }).strict(),
                  retentionDeadlineMs: z.number().int().min(0),
                  deletionState: z.enum([
                    'scheduled',
                    'deleted',
                    'failed',
                    'unknown',
                    'not_recorded',
                  ]),
                  nextRequiredAction: z.literal('none'),
                })
                .strict(),
              z
                .object({
                  status: z.enum(['resume_required', 'restore_pending', 'restored']),
                  checkpoint: z.object({ reference: z.string().min(1) }).strict(),
                  nextRequiredAction: z.enum(['resume_session', 'wait_for_current_action']),
                })
                .strict(),
            ])
            .nullable(),
        })
        .strict(),
      action: z
        .object({
          id: z.string().min(1),
          operationId: z.string().min(1),
          state: z.enum([
            'prepared',
            'dispatching',
            'usage_unknown',
            'completed',
            'failed',
            'billing_invariant_failed',
          ]),
          authorization: z
            .object({
              reference: z.string().min(1),
              maximum: nonNegativeDecimalStringSchema,
            })
            .strict(),
          price: z
            .object({
              cardId: z.string().min(1),
              profileId: z.string().min(1),
            })
            .strict(),
          reconciliation: z
            .object({
              state: z.enum(['not_required', 'pending', 'claimed']),
              evidenceId: z.string().min(1).nullable(),
            })
            .strict(),
          diagnostic: z
            .object({
              code: z.enum([
                'none',
                'action_failed',
                'usage_unknown',
                'billing_invariant_failed',
              ]),
              evidenceId: z.string().min(1).nullable(),
            })
            .strict(),
        })
        .strict()
        .nullable(),
      billing: z
        .object({
          items: z.array(
            z
              .object({
                id: z.string().min(1),
                sequence: nonNegativeDecimalStringSchema,
                sessionId: z.string().min(1).optional(),
                actionId: z.string().min(1).optional(),
                operationId: z.string().min(1).optional(),
                kind: z.enum([
                  'credit',
                  'cap_hold',
                  'action_reservation',
                  'receipt',
                  'debit',
                  'release',
                  'reconciliation',
                ]),
                unit: z.literal('sat'),
                amount: signedDecimalStringSchema,
                settledAvailable: nonNegativeDecimalStringSchema,
                held: nonNegativeDecimalStringSchema,
                sessionSpend: nonNegativeDecimalStringSchema,
              })
              .strict(),
          ),
          nextCursor: z.string().min(1).nullable(),
        })
        .strict(),
    })
    .strict(),
  z.object({ status: z.literal('not_found_or_denied') }).strict(),
  z.object({ status: z.literal('invalid_cursor') }).strict(),
  z.object({ status: z.literal('service_unavailable') }).strict(),
]);

export const projectCostsSchema = z
  .object({
    sessionId: z.string().min(1),
    unit: z.enum(['test_sat', 'sat']),
    total: z
      .object({
        confirmed: boundedDecimalStringSchema,
        pending: z.number().int().min(0),
        requests: z.number().int().min(0),
      })
      .strict(),
    requests: z
      .array(
        z
          .object({
            id: z.string().min(1),
            requestKey: z.string().min(1),
            number: z.number().int().positive(),
            kind: z.enum(['create', 'revise']),
            prompt: z.string().max(512).nullable(),
            state: z.string().min(1),
            version: z.number().int().nullable(),
            createdAt: z.string().min(1),
            charge: boundedDecimalStringSchema.nullable(),
            maximum: boundedDecimalStringSchema,
            lines: z.array(
              z
                .object({
                  dimension: costLineDimensionSchema,
                  units: boundedDecimalStringSchema,
                  numerator: boundedDecimalStringSchema,
                  denominator: boundedDecimalStringSchema,
                  charge: boundedDecimalStringSchema,
                })
                .strict(),
            ),
          })
          .strict(),
      )
      .max(50),
    nextCursor: z.string().min(1).nullable(),
  })
  .strict();

export const projectSummarySchema = z
  .object({
    id: z.string().min(1),
    sessionId: z.string().min(1),
    title: z.string().min(1).max(120),
    stage: projectStageSchema,
    version: z.number().int().min(0),
    latestArtifactId: z.string().min(1).nullable(),
    latestArtifactVersion: z.number().int().min(0).nullable(),
    spend: z
      .object({
        unit: z.enum(['test_sat', 'sat']),
        confirmed: boundedDecimalStringSchema,
        pending: z.number().int().min(0),
        requests: z.number().int().min(0),
      })
      .strict(),
    publication: z
      .object({
        intentId: z.string().min(1),
        state: z.string().min(1),
        ownerEventId: hex64Schema.nullable(),
      })
      .strict()
      .nullable(),
    unpublishedChanges: z.boolean(),
    createdAt: z.string().min(1),
    updatedAt: z.string().min(1),
  })
  .strict();

export const previewCapabilityItemSchema = z
  .object({
    capability: z.string().min(1),
    requirement: z.enum(['required', 'optional']),
    purpose: z.string().min(1).max(512),
    consent: z.enum(['required', 'optional']),
    available: z.boolean(),
  })
  .strict();

export const previewResultSchema = z
  .object({
    status: z.enum(['ready', 'incompatible', 'expired', 'denied']),
    artifactId: z.string().min(1).optional(),
    aggregateSha256: hex64Schema.optional(),
    previewGrantId: z.string().min(1).optional(),
    expiresAtMs: z.number().int().positive().optional(),
    capabilityDigest: hex64Schema.optional(),
    runtimeVariant: z.string().min(1).optional(),
    files: z
      .array(
        z
          .object({
            path: z.string().min(1),
            sha256: hex64Schema,
            bytes: z.number().int().min(0),
          })
          .strict(),
      )
      .optional(),
    required: z.array(previewCapabilityItemSchema).optional(),
    optional: z.array(previewCapabilityItemSchema).optional(),
    safeReasonCode: z
      .enum(['preview_not_available', 'runtime_incompatible', 'preview_expired', 'runtime_denied'])
      .optional(),
    nextAction: z.enum(['preview', 'review_capabilities', 'sign_manifest']),
  })
  .strict();

export const publicationResultSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.enum(['intent_ready', 'publication_reconciliation_pending', 'partial', 'complete']),
      intentId: z.string().min(1),
      artifactId: z.string().min(1).optional(),
      fingerprint: hex64Schema.optional(),
      normalizedDTag: z.string().min(1).optional(),
      capabilityDigest: hex64Schema.optional(),
      expiresAtMs: z.number().int().positive().optional(),
      manifestTemplate: z
        .object({
          kind: z.literal(35129),
          tags: z.array(z.array(z.string())),
          content: z.string(),
        })
        .strict()
        .optional(),
      ownerEventId: hex64Schema.optional(),
      attestationId: z.string().min(1).optional(),
      deploymentId: z.string().min(1).optional(),
      safeServerEvidenceCount: z.number().int().min(0).optional(),
      safeRelayEvidenceCount: z.number().int().min(0).optional(),
      nextAction: z.enum(['sign_manifest', 'publish', 'reconcile_publication', 'none']),
    })
    .strict(),
  z
    .object({
      status: z.literal('publication_unavailable'),
      nextAction: z.literal('preview'),
    })
    .strict(),
  z
    .object({
      status: z.literal('denied'),
      code: z.string().min(1),
      message: z.string().max(512).optional(),
    })
    .strict(),
]);

export const operationDiagnosticResultSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('ok'),
      operationId: z.string().min(1),
      category: z.enum([
        'authentication',
        'timeout',
        'oversized_response',
        'connection_failure',
        'local_recording_failure',
        'worker_failure',
        'verification_failure',
        'billing_invariant',
        'provider_error',
      ]),
      code: z.string().min(1).max(128),
      stage: z.string().min(1).max(64),
      message: z.string().min(1).max(512),
      retryable: z.boolean(),
      recordedAt: z.string().min(1),
    })
    .strict(),
  z.object({ status: z.literal('not_found_or_denied') }).strict(),
]);

export const developmentProgressNotificationSchema = z
  .object({
    version: z.literal(1),
    requestId: z.union([z.string().min(1).max(128), z.number().int()]),
    tool: z.enum([
      'funded_admission',
      'start_session',
      'revise_session',
      'resume_session',
      'preview',
      'remix_import',
    ]),
    sequence: z.number().int().min(1).max(10000),
    at: z.number().int(),
    elapsedMs: z.number().int().min(0).max(3600000),
    kind: z.enum(['stage', 'heartbeat']),
    stage: z.enum([
      'source_import',
      'request',
      'admission',
      'model',
      'model_stream',
      'model_recorded',
      'worker',
      'create',
      'init',
      'skills',
      'install',
      'build',
      'verify',
      'conformance',
      'dry-run',
      'artifact',
      'cvm_share',
      'ledger',
      'preview',
    ]),
    state: z.enum(['running', 'completed', 'failed', 'uncertain']),
    bytes: z.number().int().min(0).max(32000000).optional(),
    provider: z
      .enum(['deterministic_fixture', 'openai_responses', 'openai_chatgpt_development'])
      .optional(),
    model: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[a-zA-Z0-9._:/-]+$/)
      .optional(),
  })
  .strict();

export type ServiceInfoInput = z.infer<typeof serviceInfoInputSchema>;
export type AccountStatusInput = z.infer<typeof accountStatusInputSchema>;
export type TopUpInput = z.infer<typeof topUpInputSchema>;
export type FundedAdmissionInput = z.infer<typeof fundedAdmissionInputSchema>;
export type ApproveSessionCapInput = z.infer<typeof approveSessionCapInputSchema>;
export type StartSessionInput = z.infer<typeof startSessionInputSchema>;
export type ReviseSessionInput = z.infer<typeof reviseSessionInputSchema>;
export type ResumeSessionInput = z.infer<typeof resumeSessionInputSchema>;
export type SessionStatusInput = z.infer<typeof sessionStatusInputSchema>;
export type ProjectsInput = z.infer<typeof projectsInputSchema>;
export type PreviewInput = z.infer<typeof previewInputSchema>;
export type RemixImportInput = z.infer<typeof remixImportInputSchema>;
export type PublicationInput = z.infer<typeof publicationInputSchema>;
export type OperationDiagnosticInput = z.infer<typeof operationDiagnosticInputSchema>;
export type DevelopmentFaucetInput = z.infer<typeof developmentFaucetInputSchema>;

export type ServiceInfoResult = z.infer<typeof serviceInfoResultSchema>;
export type AccountStatusResult = z.infer<typeof accountStatusResultSchema>;
export type TopUpResult = z.infer<typeof topUpResultSchema>;
export type FundedAdmissionResult = z.infer<typeof fundedAdmissionResultSchema>;
export type SessionCapApprovalResult = z.infer<typeof sessionCapApprovalResultSchema>;
export type SessionActionResult = z.infer<typeof sessionActionResultSchema>;
export type PendingActionStatusResult = z.infer<typeof pendingActionStatusResultSchema>;
export type ResumeSessionResult = z.infer<typeof resumeSessionResultSchema>;
export type SessionStatusResult = z.infer<typeof sessionStatusResultSchema>;
export type ProjectCosts = z.infer<typeof projectCostsSchema>;
export type ProjectSummary = z.infer<typeof projectSummarySchema>;
export type PreviewResult = z.infer<typeof previewResultSchema>;
export type PublicationResult = z.infer<typeof publicationResultSchema>;
export type OperationDiagnosticResult = z.infer<typeof operationDiagnosticResultSchema>;
export type DevelopmentProgressNotification = z.infer<typeof developmentProgressNotificationSchema>;
