import { z } from 'zod';
import {
  accountStatusInputSchema,
  accountStatusResultSchema,
  approveSessionCapInputSchema,
  CEP15_COMMON_SCHEMA_NAMESPACE,
  developmentFaucetInputSchema,
  fundedAdmissionInputSchema,
  fundedAdmissionResultSchema,
  operationDiagnosticInputSchema,
  operationDiagnosticResultSchema,
  paymentInteractionModeSchema,
  paymentMethodIdSchema,
  pendingActionStatusResultSchema,
  PMI_CASHU_V4_DIRECT,
  PMI_LIGHTNING_BOLT11,
  previewInputSchema,
  previewResultSchema,
  projectsInputSchema,
  publicationInputSchema,
  publicationResultSchema,
  remixImportInputSchema,
  resumeSessionInputSchema,
  resumeSessionResultSchema,
  reviseSessionInputSchema,
  serviceInfoInputSchema,
  serviceInfoResultSchema,
  sessionActionResultSchema,
  sessionCapApprovalResultSchema,
  sessionStatusInputSchema,
  sessionStatusResultSchema,
  startSessionInputSchema,
  topUpInputSchema,
  topUpResultSchema,
  type AccountStatusResult,
  type ApproveSessionCapInput,
  type DevelopmentFaucetInput,
  type FundedAdmissionInput,
  type FundedAdmissionResult,
  type OperationDiagnosticInput,
  type OperationDiagnosticResult,
  type PendingActionStatusResult,
  type PreviewInput,
  type PreviewResult,
  type ProjectsInput,
  type PublicationInput,
  type PublicationResult,
  type RemixImportInput,
  type ResumeSessionInput,
  type ResumeSessionResult,
  type ReviseSessionInput,
  type ServiceInfoResult,
  type SessionActionResult,
  type SessionCapApprovalResult,
  type SessionStatusInput,
  type SessionStatusResult,
  type StartSessionInput,
  type TopUpInput,
  type TopUpResult,
} from './schemas.ts';

export type PaymentInteractionMode = z.infer<typeof paymentInteractionModeSchema>;

/** Transport-neutral caller port implemented by MCP `Client`, ContextVM browser clients, or test harnesses. */
export interface BuilderCvmRpcPort {
  callTool(
    name: string,
    args: Record<string, unknown>,
    options?: {
      /** Optional signed Nostr event tags (e.g., CEP-8 `pmi` / `payment_interaction` / `direct_payment`). */
      eventTags?: string[][];
      signal?: AbortSignal;
    },
  ): Promise<unknown>;
}

export class BuilderCvmCallError extends Error {
  constructor(
    message: string,
    public readonly toolName?: string,
  ) {
    super(message);
    this.name = 'BuilderCvmCallError';
  }
}

/**
 * Extracts a domain result object from either a standard MCP `CallToolResult`
 * (`structuredContent` or JSON text block) or a native `napplet-cvm-v1` domain object.
 */
export function extractBuilderToolResult<T = Record<string, unknown>>(
  raw: unknown,
  schema?: z.ZodType<T>,
  toolName?: string,
): T {
  let payload: unknown = raw;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>;
    if (record.isError === true) {
      const content = Array.isArray(record.content) ? record.content : [];
      const firstText = content.find(
        (item): item is { type: 'text'; text: string } =>
          Boolean(item) &&
          typeof item === 'object' &&
          (item as Record<string, unknown>).type === 'text' &&
          typeof (item as Record<string, unknown>).text === 'string',
      );
      throw new BuilderCvmCallError(
        firstText?.text || `Builder CVM tool${toolName ? ` "${toolName}"` : ''} returned an error`,
        toolName,
      );
    }
    if (record.structuredContent !== undefined) {
      payload = record.structuredContent;
    } else if (Array.isArray(record.content)) {
      const firstText = record.content.find(
        (item): item is { type: 'text'; text: string } =>
          Boolean(item) &&
          typeof item === 'object' &&
          (item as Record<string, unknown>).type === 'text' &&
          typeof (item as Record<string, unknown>).text === 'string',
      );
      if (firstText) {
        try {
          payload = JSON.parse(firstText.text);
        } catch {
          throw new BuilderCvmCallError(
            `Builder CVM tool${toolName ? ` "${toolName}"` : ''} returned non-JSON text content`,
            toolName,
          );
        }
      }
    }
  }
  return schema ? schema.parse(payload) : (payload as T);
}

/**
 * Builds CEP-8 signed event tags for Cashu v4 direct top-up payment.
 * Bearer tokens MUST be carried in encrypted event tags, never in JSON tool arguments.
 */
export function buildCashuDirectPaymentTags(
  cashuToken: string,
  mode: PaymentInteractionMode = 'transparent',
): string[][] {
  paymentInteractionModeSchema.parse(mode);
  if (typeof cashuToken !== 'string' || cashuToken.length === 0 || cashuToken.length > 128_000) {
    throw new Error('Cashu token must be a non-empty string up to 128,000 characters.');
  }
  return [
    ['pmi', PMI_CASHU_V4_DIRECT],
    ['payment_interaction', mode],
    ['direct_payment', PMI_CASHU_V4_DIRECT, cashuToken],
  ];
}

/** Builds CEP-8 signed event tags for Lightning BOLT11 top-up initiation/reconciliation. */
export function buildLightningPaymentTags(
  mode: PaymentInteractionMode = 'transparent',
): string[][] {
  paymentInteractionModeSchema.parse(mode);
  return [
    ['pmi', PMI_LIGHTNING_BOLT11],
    ['payment_interaction', mode],
  ];
}

export interface ParsedBuilderAnnouncement {
  pmis: string[];
  paymentInteractions: PaymentInteractionMode[];
  topUpCap: { minimum: string; maximum: string; unit: string } | null;
  commonSchemas: Record<string, string>;
  hasCommonSchemaMarker: boolean;
  categories: string[];
}

/** Parses CEP-8 (`pmi`/`payment_interaction`/`cap`) and CEP-15 (`i`/`k`/`t`) tags from announcement events. */
export function parseBuilderAnnouncementTags(
  tags: readonly (readonly string[])[],
): ParsedBuilderAnnouncement {
  const pmis: string[] = [];
  const paymentInteractions: PaymentInteractionMode[] = [];
  let topUpCap: ParsedBuilderAnnouncement['topUpCap'] = null;
  const commonSchemas: Record<string, string> = {};
  let hasCommonSchemaMarker = false;
  const categories: string[] = [];

  for (const tag of tags) {
    if (tag[0] === 'pmi' && tag.length === 2 && paymentMethodIdSchema.safeParse(tag[1]).success) {
      if (!pmis.includes(tag[1])) pmis.push(tag[1]);
    } else if (
      tag[0] === 'payment_interaction' &&
      tag.length === 2 &&
      paymentInteractionModeSchema.safeParse(tag[1]).success
    ) {
      const mode = tag[1] as PaymentInteractionMode;
      if (!paymentInteractions.includes(mode)) paymentInteractions.push(mode);
    } else if (tag[0] === 'cap' && tag.length >= 4 && (tag[1] === 'top_up' || tag[1] === 'tool:top_up')) {
      const range = /^([1-9][0-9]*)-([1-9][0-9]*)$/.exec(tag[2]);
      if (range) {
        topUpCap = { minimum: range[1], maximum: range[2], unit: tag[3] };
      }
    } else if (tag[0] === 'i' && tag.length >= 3 && /^[a-f0-9]{64}$/i.test(tag[1])) {
      commonSchemas[tag[2]] = tag[1].toLowerCase();
    } else if (tag[0] === 'k' && tag[1] === CEP15_COMMON_SCHEMA_NAMESPACE) {
      hasCommonSchemaMarker = true;
    } else if (tag[0] === 't' && tag.length >= 2 && tag[1]) {
      if (!categories.includes(tag[1])) categories.push(tag[1]);
    }
  }

  return {
    pmis,
    paymentInteractions,
    topUpCap,
    commonSchemas,
    hasCommonSchemaMarker,
    categories,
  };
}

export interface BuilderCvmClient {
  serviceInfo(signal?: AbortSignal): Promise<ServiceInfoResult>;
  accountStatus(signal?: AbortSignal): Promise<AccountStatusResult>;
  topUp(
    input: TopUpInput,
    options?: { cashuToken?: string; eventTags?: string[][]; signal?: AbortSignal },
  ): Promise<TopUpResult>;
  fundedAdmission(input: FundedAdmissionInput, signal?: AbortSignal): Promise<FundedAdmissionResult>;
  approveSessionCap(
    input: ApproveSessionCapInput,
    signal?: AbortSignal,
  ): Promise<SessionCapApprovalResult>;
  startSession(
    input: StartSessionInput,
    signal?: AbortSignal,
  ): Promise<SessionActionResult | PendingActionStatusResult>;
  reviseSession(input: ReviseSessionInput, signal?: AbortSignal): Promise<SessionActionResult>;
  resumeSession(
    input: ResumeSessionInput,
    signal?: AbortSignal,
  ): Promise<ResumeSessionResult | SessionActionResult>;
  sessionStatus(
    input: SessionStatusInput,
    signal?: AbortSignal,
  ): Promise<SessionStatusResult | PendingActionStatusResult>;
  projects(input: ProjectsInput, signal?: AbortSignal): Promise<Record<string, unknown>>;
  preview(input: PreviewInput, signal?: AbortSignal): Promise<PreviewResult>;
  remixImport(input: RemixImportInput, signal?: AbortSignal): Promise<Record<string, unknown>>;
  publication(input: PublicationInput, signal?: AbortSignal): Promise<PublicationResult>;
  operationDiagnostic(
    input: OperationDiagnosticInput,
    signal?: AbortSignal,
  ): Promise<OperationDiagnosticResult>;
  developmentFaucet(
    input: DevelopmentFaucetInput,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>>;
}

/** Creates a strictly-validated, browser-safe `napplet-cvm-v1` client over any ContextVM RPC port. */
export function createBuilderCvmClient(rpc: BuilderCvmRpcPort): BuilderCvmClient {
  return {
    async serviceInfo(signal) {
      serviceInfoInputSchema.parse({});
      const raw = await rpc.callTool('service_info', {}, { signal });
      return extractBuilderToolResult(raw, serviceInfoResultSchema, 'service_info');
    },
    async accountStatus(signal) {
      accountStatusInputSchema.parse({});
      const raw = await rpc.callTool('account_status', {}, { signal });
      return extractBuilderToolResult(raw, accountStatusResultSchema, 'account_status');
    },
    async topUp(input, options) {
      const parsed = topUpInputSchema.parse(input);
      const eventTags =
        options?.eventTags ??
        (parsed.pmi === PMI_CASHU_V4_DIRECT && options?.cashuToken
          ? buildCashuDirectPaymentTags(options.cashuToken, parsed.mode)
          : parsed.pmi === PMI_LIGHTNING_BOLT11
            ? buildLightningPaymentTags(parsed.mode)
            : [
                ['pmi', parsed.pmi],
                ['payment_interaction', parsed.mode],
              ]);
      const raw = await rpc.callTool('top_up', parsed, { eventTags, signal: options?.signal });
      return extractBuilderToolResult(raw, topUpResultSchema, 'top_up');
    },
    async fundedAdmission(input, signal) {
      const parsed = fundedAdmissionInputSchema.parse(input);
      const raw = await rpc.callTool('funded_admission', parsed, { signal });
      return extractBuilderToolResult(raw, fundedAdmissionResultSchema, 'funded_admission');
    },
    async approveSessionCap(input, signal) {
      const parsed = approveSessionCapInputSchema.parse(input);
      const raw = await rpc.callTool('approve_session_cap', parsed, { signal });
      return extractBuilderToolResult(raw, sessionCapApprovalResultSchema, 'approve_session_cap');
    },
    async startSession(input, signal) {
      const parsed = startSessionInputSchema.parse(input);
      const raw = await rpc.callTool('start_session', parsed, { signal });
      if ('mode' in parsed && parsed.mode === 'pre_admission') {
        return extractBuilderToolResult(raw, pendingActionStatusResultSchema, 'start_session');
      }
      return extractBuilderToolResult(raw, sessionActionResultSchema, 'start_session');
    },
    async reviseSession(input, signal) {
      const parsed = reviseSessionInputSchema.parse(input);
      const raw = await rpc.callTool('revise_session', parsed, { signal });
      return extractBuilderToolResult(raw, sessionActionResultSchema, 'revise_session');
    },
    async resumeSession(input, signal) {
      const parsed = resumeSessionInputSchema.parse(input);
      const raw = await rpc.callTool('resume_session', parsed, { signal });
      if ('kind' in parsed && parsed.kind === 'pending_action') {
        return extractBuilderToolResult(raw, sessionActionResultSchema, 'resume_session');
      }
      return extractBuilderToolResult(raw, resumeSessionResultSchema, 'resume_session');
    },
    async sessionStatus(input, signal) {
      const parsed = sessionStatusInputSchema.parse(input);
      const raw = await rpc.callTool('session_status', parsed, { signal });
      if ('kind' in parsed && parsed.kind === 'pending_action') {
        return extractBuilderToolResult(raw, pendingActionStatusResultSchema, 'session_status');
      }
      return extractBuilderToolResult(raw, sessionStatusResultSchema, 'session_status');
    },
    async projects(input, signal) {
      const parsed = projectsInputSchema.parse(input);
      const raw = await rpc.callTool('projects', parsed, { signal });
      return extractBuilderToolResult(raw, undefined, 'projects');
    },
    async preview(input, signal) {
      const parsed = previewInputSchema.parse(input);
      const raw = await rpc.callTool('preview', parsed, { signal });
      return extractBuilderToolResult(raw, previewResultSchema, 'preview');
    },
    async remixImport(input, signal) {
      const parsed = remixImportInputSchema.parse(input);
      const raw = await rpc.callTool('remix_import', parsed, { signal });
      return extractBuilderToolResult(raw, undefined, 'remix_import');
    },
    async publication(input, signal) {
      const parsed = publicationInputSchema.parse(input);
      const raw = await rpc.callTool('publication', parsed, { signal });
      return extractBuilderToolResult(raw, publicationResultSchema, 'publication');
    },
    async operationDiagnostic(input, signal) {
      const parsed = operationDiagnosticInputSchema.parse(input);
      const raw = await rpc.callTool('operation_diagnostic', parsed, { signal });
      return extractBuilderToolResult(raw, operationDiagnosticResultSchema, 'operation_diagnostic');
    },
    async developmentFaucet(input, signal) {
      const parsed = developmentFaucetInputSchema.parse(input);
      const raw = await rpc.callTool('development_faucet', parsed, { signal });
      return extractBuilderToolResult(raw, undefined, 'development_faucet');
    },
  };
}
