import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type {
  AccountStatusResult,
  ApproveSessionCapInput,
  FundedAdmissionResult,
  GenerationEstimates,
  OperationDiagnosticResult,
  PendingActionStatusResult,
  ProjectCosts,
  ProjectSummary,
  ResumeSessionInput,
  ResumeSessionResult,
  SessionActionResult,
  SessionCapApprovalResult,
  SessionStatusResult,
} from './types.ts';
import {
  accountIdForPubkey,
  normalizeDTag,
  pendingActionFingerprint,
  redactDiagnosticMessage,
  sha256Hex,
  type CalculatedCostLine,
  type UsageMeasurement,
} from './crypto-utils.ts';

export const BUILDER_CVM_SQLITE_SCHEMA_VERSION = 1 as const;

export interface ArtifactFileEntry {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface ArtifactCapabilityItem {
  readonly capability: string;
  readonly requirement: 'required' | 'optional';
  readonly purpose: string;
  readonly consent: 'required' | 'optional';
  readonly available: boolean;
}

export interface ArtifactPayloadInput {
  readonly title: string;
  readonly description: string;
  readonly htmlBytes: Uint8Array;
  readonly aggregateSha256: string;
  readonly runtimeVariant: string;
  readonly files: readonly ArtifactFileEntry[];
  readonly requiredCapabilities: readonly ArtifactCapabilityItem[];
  readonly optionalCapabilities: readonly ArtifactCapabilityItem[];
  readonly sourceFiles?: Readonly<Record<string, string>>;
}

export interface VerifiedArtifactRecord {
  readonly artifactId: string;
  readonly sessionId: string;
  readonly ownerPubkey: string;
  readonly artifactVersion: number;
  readonly aggregateSha256: string;
  readonly runtimeVariant: string;
  readonly title: string;
  readonly description: string;
  readonly htmlBytes: Uint8Array;
  readonly files: ArtifactFileEntry[];
  readonly requiredCapabilities: ArtifactCapabilityItem[];
  readonly optionalCapabilities: ArtifactCapabilityItem[];
  readonly capabilityDigest: string;
  readonly sourceFiles: Record<string, string>;
  readonly createdAtMs: number;
}

export interface AdmissionLimits {
  readonly minActionCapSat: bigint;
  readonly maxActionCapSat: bigint;
  readonly maxConcurrentJobs: number;
}

export interface ActionPreparationReady {
  readonly kind: 'ready';
  readonly sessionId: string;
  readonly actionId: string;
  readonly operationId: string;
  readonly accountId: string;
  readonly admissionReference: string;
  readonly expectedVersion: number;
  readonly maximum: string;
  readonly remixHtmlBytes: Uint8Array | null;
  readonly currentArtifact: VerifiedArtifactRecord | null;
}

export type ActionPreparationOutcome =
  | ActionPreparationReady
  | { readonly kind: 'replay'; readonly response: SessionActionResult }
  | { readonly kind: 'immediate'; readonly response: SessionActionResult };

export interface ResumePreparationOutcome {
  readonly kind: 'replay' | 'denied' | 'ready_pending_start' | 'ready_session_checkpoint';
  readonly response?: ResumeSessionResult | SessionActionResult;
  readonly prepared?: ActionPreparationReady;
  readonly checkpointId?: string;
  readonly pendingActionReference?: string;
  readonly prompt?: string;
  readonly actionKind?: 'start_session' | 'revise_session' | 'repair';
  readonly remixReference?: string | null;
  readonly repairOperationId?: string | null;
}

export interface TopUpRecord {
  readonly topUpId: string;
  readonly ownerPubkey: string;
  readonly idempotencyKey: string;
  readonly pmi: string;
  readonly mode: 'transparent' | 'explicit_gating';
  readonly amount: string;
  readonly state: 'pending' | 'settled' | 'failed' | 'expired';
  readonly status: string | null;
  readonly paymentRequest: string | null;
  readonly settlementReference: string | null;
  readonly expiresAtMs: number | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface PublicationIntentRecord {
  readonly intentId: string;
  readonly ownerPubkey: string;
  readonly sessionId: string;
  readonly artifactId: string;
  readonly artifactSha256: string;
  readonly runtimeVariant: string;
  readonly idempotencyKey: string;
  readonly purpose: string;
  readonly fingerprint: string;
  readonly normalizedDTag: string;
  readonly capabilityDigest: string;
  readonly template: { kind: 35129; tags: string[][]; content: string };
  readonly state: 'intent_ready' | 'publication_reconciliation_pending' | 'partial' | 'complete';
  readonly ownerEventId: string | null;
  readonly signedEvent: Record<string, unknown> | null;
  readonly relayResults: Array<{ relay: string; ok: boolean; message?: string }>;
  readonly safeRelayEvidenceCount: number;
  readonly safeServerEvidenceCount: number;
  readonly expiresAtMs: number;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface RemixImportRecord {
  readonly remixReference: string;
  readonly ownerPubkey: string;
  readonly eventId: string;
  readonly naddr: string;
  readonly artifactHash: string;
  readonly title: string;
  readonly description: string;
  readonly htmlBytes: Uint8Array | null;
  readonly manifest: Record<string, unknown>;
  readonly createdAtMs: number;
}

type DiagnosticCategory =
  | 'authentication'
  | 'timeout'
  | 'oversized_response'
  | 'connection_failure'
  | 'local_recording_failure'
  | 'worker_failure'
  | 'verification_failure'
  | 'billing_invariant'
  | 'provider_error';

function assertPubkey(pubkey: string): void {
  if (!/^[a-f0-9]{64}$/.test(pubkey)) {
    throw new Error('Verified 64-hex caller pubkey is required.');
  }
}

function isoUtc(ms: number): string {
  return new Date(ms).toISOString();
}

function deriveTitleFromIdea(idea: string): string {
  const cleaned = idea.replace(/\s+/g, ' ').trim();
  if (!cleaned) return 'Untitled napplet';
  return cleaned.length > 64 ? `${cleaned.slice(0, 61)}...` : cleaned;
}

export class BuilderCvmStore {
  readonly db: Database;
  private readonly nowFn: () => number;

  constructor(
    public readonly path: string,
    options?: { now?: () => number },
  ) {
    this.nowFn = options?.now ?? (() => Date.now());
    if (path !== ':memory:') {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    }
    this.db = new Database(path, { create: true });
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.migrate();
    this.recoverInterruptedActionsOnStartup();
  }

  close(): void {
    this.db.close();
  }

  private now(): number {
    return this.nowFn();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS accounts (
        owner_pubkey TEXT PRIMARY KEY,
        account_id TEXT NOT NULL UNIQUE,
        settled_balance TEXT NOT NULL DEFAULT '0',
        held_balance TEXT NOT NULL DEFAULT '0',
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS idempotency_records (
        owner_pubkey TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        status TEXT NOT NULL,
        response_json TEXT,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (owner_pubkey, tool_name, idempotency_key)
      );

      CREATE TABLE IF NOT EXISTS top_ups (
        top_up_id TEXT PRIMARY KEY,
        owner_pubkey TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        pmi TEXT NOT NULL,
        mode TEXT NOT NULL,
        amount TEXT NOT NULL,
        state TEXT NOT NULL,
        status TEXT,
        payment_request TEXT,
        settlement_reference TEXT,
        expires_at_ms INTEGER,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        UNIQUE (owner_pubkey, idempotency_key)
      );

      CREATE TABLE IF NOT EXISTS spent_payment_tokens (
        token_hash TEXT PRIMARY KEY,
        pmi TEXT NOT NULL,
        top_up_id TEXT NOT NULL,
        spent_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS admissions (
        admission_reference TEXT PRIMARY KEY,
        owner_pubkey TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        approved_cap TEXT NOT NULL,
        held_amount TEXT NOT NULL,
        spent_amount TEXT NOT NULL DEFAULT '0',
        state TEXT NOT NULL,
        session_id TEXT,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        UNIQUE (owner_pubkey, idempotency_key)
      );

      CREATE TABLE IF NOT EXISTS cap_approvals (
        approval_reference TEXT PRIMARY KEY,
        owner_pubkey TEXT NOT NULL,
        session_id TEXT NOT NULL,
        admission_reference TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        previous_approved_cap TEXT NOT NULL,
        approved_cap TEXT NOT NULL,
        held_amount TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        UNIQUE (owner_pubkey, idempotency_key)
      );

      CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY,
        owner_pubkey TEXT NOT NULL,
        admission_reference TEXT NOT NULL,
        title TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL,
        progress TEXT NOT NULL,
        maximum TEXT NOT NULL,
        actual_spend TEXT NOT NULL DEFAULT '0',
        latest_artifact_id TEXT,
        latest_artifact_version INTEGER NOT NULL DEFAULT 0,
        failed_validation_operation_id TEXT,
        remix_reference TEXT,
        runtime_variant TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_owner_updated ON sessions (owner_pubkey, updated_at_ms DESC, session_id DESC);

      CREATE TABLE IF NOT EXISTS session_actions (
        action_id TEXT PRIMARY KEY,
        operation_id TEXT NOT NULL UNIQUE,
        session_id TEXT NOT NULL,
        owner_pubkey TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        tool_name TEXT NOT NULL DEFAULT 'start_session',
        checkpoint_id TEXT,
        resume_mode TEXT,
        ordinal INTEGER NOT NULL,
        kind TEXT NOT NULL,
        prompt TEXT,
        state TEXT NOT NULL,
        expected_version INTEGER NOT NULL,
        result_version INTEGER,
        maximum TEXT NOT NULL,
        confirmed_spend TEXT,
        usage_json TEXT,
        lines_json TEXT,
        profile_id TEXT NOT NULL,
        price_card_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        reconciliation_state TEXT NOT NULL DEFAULT 'not_required',
        reconciliation_evidence_id TEXT,
        diagnostic_code TEXT NOT NULL DEFAULT 'none',
        duration_ms INTEGER,
        created_at_ms INTEGER NOT NULL,
        completed_at_ms INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_actions_session_ordinal ON session_actions (session_id, ordinal DESC);
      CREATE INDEX IF NOT EXISTS idx_actions_owner_completed ON session_actions (owner_pubkey, completed_at_ms DESC);

      CREATE TABLE IF NOT EXISTS artifacts (
        artifact_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        owner_pubkey TEXT NOT NULL,
        artifact_version INTEGER NOT NULL,
        aggregate_sha256 TEXT NOT NULL,
        runtime_variant TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        html_bytes BLOB NOT NULL,
        files_json TEXT NOT NULL,
        capabilities_json TEXT NOT NULL,
        capability_digest TEXT NOT NULL,
        source_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        PRIMARY KEY (session_id, artifact_id)
      );
      CREATE INDEX IF NOT EXISTS idx_artifacts_session_ver ON artifacts (session_id, artifact_version ASC);

      CREATE TABLE IF NOT EXISTS session_timeline (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        stage TEXT NOT NULL,
        at_iso TEXT NOT NULL,
        detail TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_timeline_session ON session_timeline (session_id, id ASC);

      CREATE TABLE IF NOT EXISTS ledger_entries (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        entry_id TEXT NOT NULL UNIQUE,
        owner_pubkey TEXT NOT NULL,
        session_id TEXT,
        action_id TEXT,
        operation_id TEXT,
        kind TEXT NOT NULL,
        unit TEXT NOT NULL,
        amount TEXT NOT NULL,
        settled_available TEXT NOT NULL,
        held TEXT NOT NULL,
        session_spend TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ledger_session_seq ON ledger_entries (session_id, sequence ASC);

      CREATE TABLE IF NOT EXISTS checkpoints (
        checkpoint_id TEXT PRIMARY KEY,
        owner_pubkey TEXT NOT NULL,
        session_id TEXT,
        kind TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        reference TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        maximum TEXT NOT NULL,
        state TEXT NOT NULL,
        runtime_variant TEXT NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS remix_parts (
        owner_pubkey TEXT NOT NULL,
        event_id TEXT NOT NULL,
        artifact_hash TEXT NOT NULL,
        part_index INTEGER NOT NULL,
        total_parts INTEGER NOT NULL,
        data_blob BLOB NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        PRIMARY KEY (owner_pubkey, event_id, artifact_hash, part_index)
      );

      CREATE TABLE IF NOT EXISTS remix_imports (
        remix_reference TEXT PRIMARY KEY,
        owner_pubkey TEXT NOT NULL,
        event_id TEXT NOT NULL,
        naddr TEXT NOT NULL,
        artifact_hash TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        html_bytes BLOB,
        manifest_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS publication_intents (
        intent_id TEXT PRIMARY KEY,
        owner_pubkey TEXT NOT NULL,
        session_id TEXT NOT NULL,
        artifact_id TEXT NOT NULL,
        artifact_sha256 TEXT NOT NULL,
        runtime_variant TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        purpose TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        normalized_d_tag TEXT NOT NULL,
        capability_digest TEXT NOT NULL,
        template_json TEXT NOT NULL,
        state TEXT NOT NULL,
        owner_event_id TEXT,
        signed_event_json TEXT,
        relay_results_json TEXT NOT NULL DEFAULT '[]',
        safe_relay_evidence_count INTEGER NOT NULL DEFAULT 0,
        safe_server_evidence_count INTEGER NOT NULL DEFAULT 0,
        expires_at_ms INTEGER NOT NULL,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        UNIQUE (owner_pubkey, idempotency_key)
      );

      CREATE TABLE IF NOT EXISTS operation_diagnostics (
        operation_id TEXT PRIMARY KEY,
        owner_pubkey TEXT NOT NULL,
        session_id TEXT NOT NULL,
        category TEXT NOT NULL,
        code TEXT NOT NULL,
        stage TEXT NOT NULL,
        message TEXT NOT NULL,
        retryable INTEGER NOT NULL,
        recorded_at_ms INTEGER NOT NULL
      );

      PRAGMA user_version = ${BUILDER_CVM_SQLITE_SCHEMA_VERSION};
    `);
  }

  /**
   * Any action left in `dispatching` across a crash/restart cannot be proven
   * non-accepted by the provider; transition it to `usage_unknown` with a dispatch fence.
   */
  private recoverInterruptedActionsOnStartup(): void {
    const now = this.now();
    const tx = this.db.transaction(() => {
      const orphaned = this.db
        .query(
          `SELECT action_id, operation_id, session_id, owner_pubkey, idempotency_key,
                  tool_name, checkpoint_id, resume_mode, kind
           FROM session_actions WHERE state = 'dispatching'`,
        )
        .all() as Array<{
        action_id: string;
        operation_id: string;
        session_id: string;
        owner_pubkey: string;
        idempotency_key: string;
        tool_name: string;
        checkpoint_id: string | null;
        resume_mode: string | null;
        kind: string;
      }>;
      for (const row of orphaned) {
        const evidenceId = `diag:${row.operation_id}`;
        this.db
          .query(
            `UPDATE session_actions
             SET state = 'usage_unknown',
                 reconciliation_state = 'pending',
                 reconciliation_evidence_id = ?,
                 diagnostic_code = 'usage_unknown',
                 completed_at_ms = ?
             WHERE action_id = ?`,
          )
          .run(evidenceId, now, row.action_id);
        this.db
          .query(
            `UPDATE sessions
             SET state = 'usage_unknown',
                 progress = 'reconciliation_required',
                 updated_at_ms = ?
             WHERE session_id = ?`,
          )
          .run(now, row.session_id);
        this.db
          .query(
            `INSERT OR REPLACE INTO operation_diagnostics
             (operation_id, owner_pubkey, session_id, category, code, stage, message, retryable, recorded_at_ms)
             VALUES (?, ?, ?, 'local_recording_failure', 'USAGE_UNKNOWN', 'model', ?, 0, ?)`,
          )
          .run(
            row.operation_id,
            row.owner_pubkey,
            row.session_id,
            'Process restarted while provider action was dispatching; provider usage outcome is unconfirmed and requires reconciliation.',
            now,
          );

        let checkpointRef: string | null = null;
        if (row.checkpoint_id) {
          const cpRow = this.db
            .query(`SELECT reference FROM checkpoints WHERE checkpoint_id = ? AND owner_pubkey = ?`)
            .get(row.checkpoint_id, row.owner_pubkey) as { reference: string } | null;
          checkpointRef = cpRow?.reference ?? null;
          this.db
            .query(
              `UPDATE checkpoints SET state = 'reconciliation_pending', updated_at_ms = ?
               WHERE checkpoint_id = ? AND owner_pubkey = ? AND state = 'bound'`,
            )
            .run(now, row.checkpoint_id, row.owner_pubkey);
        } else {
          this.db
            .query(
              `UPDATE checkpoints SET state = 'reconciliation_pending', updated_at_ms = ?
               WHERE session_id = ? AND owner_pubkey = ? AND state = 'bound'`,
            )
            .run(now, row.session_id, row.owner_pubkey);
        }

        const toolName =
          row.tool_name || (row.kind === 'create' ? 'start_session' : 'revise_session');
        const accountId = accountIdForPubkey(row.owner_pubkey);
        const recoveredResponse: SessionActionResult | ResumeSessionResult =
          toolName === 'resume_session' &&
          row.resume_mode === 'session_checkpoint' &&
          row.checkpoint_id &&
          checkpointRef
            ? {
                status: 'reconciliation_pending',
                code: 'RESUME_ACTION_RECONCILIATION',
                sessionId: row.session_id,
                checkpointId: row.checkpoint_id,
                pendingActionReference: checkpointRef,
              }
            : {
                status: 'usage_unknown',
                code: 'USAGE_UNKNOWN',
                accountId,
                sessionId: row.session_id,
                nextAction: 'billing_reconciliation',
                operationId: row.operation_id,
              };
        this.db
          .query(
            `UPDATE idempotency_records
             SET status = 'completed', response_json = ?, updated_at_ms = ?
             WHERE owner_pubkey = ? AND tool_name = ? AND idempotency_key = ?`,
          )
          .run(
            JSON.stringify(recoveredResponse),
            now,
            row.owner_pubkey,
            toolName,
            row.idempotency_key,
          );
      }
    });
    tx();
  }

  ensureAccount(ownerPubkey: string): {
    ownerPubkey: string;
    accountId: string;
    settledBalance: bigint;
    heldBalance: bigint;
    availableBalance: bigint;
  } {
    assertPubkey(ownerPubkey);
    const now = this.now();
    const accountId = accountIdForPubkey(ownerPubkey);
    this.db
      .query(
        `INSERT OR IGNORE INTO accounts
         (owner_pubkey, account_id, settled_balance, held_balance, created_at_ms, updated_at_ms)
         VALUES (?, ?, '0', '0', ?, ?)`,
      )
      .run(ownerPubkey, accountId, now, now);
    const row = this.db
      .query(
        `SELECT owner_pubkey, account_id, settled_balance, held_balance
         FROM accounts WHERE owner_pubkey = ?`,
      )
      .get(ownerPubkey) as {
      owner_pubkey: string;
      account_id: string;
      settled_balance: string;
      held_balance: string;
    };
    const settled = BigInt(row.settled_balance);
    const held = BigInt(row.held_balance);
    return {
      ownerPubkey: row.owner_pubkey,
      accountId: row.account_id,
      settledBalance: settled,
      heldBalance: held,
      availableBalance: settled - held,
    };
  }

  private appendLedgerEntry(input: {
    ownerPubkey: string;
    sessionId?: string | null;
    actionId?: string | null;
    operationId?: string | null;
    kind:
      | 'credit'
      | 'cap_hold'
      | 'action_reservation'
      | 'receipt'
      | 'debit'
      | 'release'
      | 'reconciliation';
    amount: bigint;
    settledAvailable: bigint;
    held: bigint;
    sessionSpend: bigint;
  }): void {
    const entryId = `ldg:${crypto.randomUUID()}`;
    this.db
      .query(
        `INSERT INTO ledger_entries
         (entry_id, owner_pubkey, session_id, action_id, operation_id, kind, unit, amount, settled_available, held, session_spend, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, 'sat', ?, ?, ?, ?, ?)`,
      )
      .run(
        entryId,
        input.ownerPubkey,
        input.sessionId ?? null,
        input.actionId ?? null,
        input.operationId ?? null,
        input.kind,
        input.amount.toString(),
        input.settledAvailable.toString(),
        input.held.toString(),
        input.sessionSpend.toString(),
        this.now(),
      );
  }

  checkIdempotency(
    ownerPubkey: string,
    toolName: string,
    idempotencyKey: string,
    requestHash: string,
  ):
    | { kind: 'new' }
    | { kind: 'conflict' }
    | { kind: 'replay'; status: 'pending' | 'completed'; response: unknown } {
    assertPubkey(ownerPubkey);
    const row = this.db
      .query(
        `SELECT request_hash, status, response_json
         FROM idempotency_records
         WHERE owner_pubkey = ? AND tool_name = ? AND idempotency_key = ?`,
      )
      .get(ownerPubkey, toolName, idempotencyKey) as
      | { request_hash: string; status: string; response_json: string | null }
      | null;
    if (!row) return { kind: 'new' };
    if (row.request_hash !== requestHash) return { kind: 'conflict' };
    return {
      kind: 'replay',
      status: row.status === 'completed' ? 'completed' : 'pending',
      response: row.response_json ? JSON.parse(row.response_json) : null,
    };
  }

  private saveIdempotency(
    ownerPubkey: string,
    toolName: string,
    idempotencyKey: string,
    requestHash: string,
    status: 'pending' | 'completed',
    response: unknown,
  ): void {
    const now = this.now();
    this.db
      .query(
        `INSERT INTO idempotency_records
         (owner_pubkey, tool_name, idempotency_key, request_hash, status, response_json, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (owner_pubkey, tool_name, idempotency_key)
         DO UPDATE SET status = excluded.status, response_json = excluded.response_json, updated_at_ms = excluded.updated_at_ms`,
      )
      .run(
        ownerPubkey,
        toolName,
        idempotencyKey,
        requestHash,
        status,
        response === undefined ? null : JSON.stringify(response),
        now,
        now,
      );
  }

  overwriteCompletedIdempotency(
    ownerPubkey: string,
    toolName: string,
    idempotencyKey: string,
    requestHash: string,
    response: unknown,
  ): void {
    assertPubkey(ownerPubkey);
    this.saveIdempotency(ownerPubkey, toolName, idempotencyKey, requestHash, 'completed', response);
  }

  // -------------------------------------------------------------------------
  // Account Status & Top-Ups
  // -------------------------------------------------------------------------

  getAccountStatus(ownerPubkey: string): AccountStatusResult {
    const acct = this.ensureAccount(ownerPubkey);
    const topUps = this.db
      .query(
        `SELECT top_up_id, pmi, amount, state, created_at_ms
         FROM top_ups WHERE owner_pubkey = ?
         ORDER BY created_at_ms DESC LIMIT 50`,
      )
      .all(ownerPubkey) as Array<{
      top_up_id: string;
      pmi: string;
      amount: string;
      state: 'pending' | 'settled' | 'failed' | 'expired';
      created_at_ms: number;
    }>;
    const admissions = this.db
      .query(
        `SELECT admission_reference, approved_cap, held_amount, spent_amount, session_id, state
         FROM admissions WHERE owner_pubkey = ?
         ORDER BY created_at_ms DESC LIMIT 50`,
      )
      .all(ownerPubkey) as Array<{
      admission_reference: string;
      approved_cap: string;
      held_amount: string;
      spent_amount: string;
      session_id: string | null;
      state: 'active' | 'closed';
    }>;
    const sessions = this.db
      .query(
        `SELECT session_id, title, version, state, maximum, actual_spend
         FROM sessions WHERE owner_pubkey = ?
         ORDER BY updated_at_ms DESC LIMIT 50`,
      )
      .all(ownerPubkey) as Array<{
      session_id: string;
      title: string;
      version: number;
      state: string;
      maximum: string;
      actual_spend: string;
    }>;

    return {
      status: 'ok',
      accountId: acct.accountId,
      unit: 'sat',
      settledBalance: acct.settledBalance.toString(),
      heldBalance: acct.heldBalance.toString(),
      availableBalance: acct.availableBalance.toString(),
      topUps: topUps.map((row) => ({
        topUpId: row.top_up_id,
        pmi: row.pmi,
        amount: row.amount,
        state: row.state,
        createdAt: isoUtc(row.created_at_ms),
      })),
      admissions: admissions.map((row) => ({
        admissionReference: row.admission_reference,
        approvedCap: row.approved_cap,
        heldAmount: row.held_amount,
        spentAmount: row.spent_amount,
        sessionId: row.session_id,
        state: row.state,
      })),
      sessions: sessions.map((row) => ({
        sessionId: row.session_id,
        title: row.title,
        version: row.version,
        state: row.state,
        approvedCap: row.maximum,
        actualSpend: row.actual_spend,
      })),
    };
  }

  getTopUpForOwner(ownerPubkey: string, topUpId: string): TopUpRecord | null {
    assertPubkey(ownerPubkey);
    const row = this.db
      .query(
        `SELECT top_up_id, owner_pubkey, idempotency_key, pmi, mode, amount, state, status,
                payment_request, settlement_reference, expires_at_ms, created_at_ms, updated_at_ms
         FROM top_ups WHERE top_up_id = ? AND owner_pubkey = ?`,
      )
      .get(topUpId, ownerPubkey) as Record<string, unknown> | null;
    if (!row) return null;
    return {
      topUpId: String(row.top_up_id),
      ownerPubkey: String(row.owner_pubkey),
      idempotencyKey: String(row.idempotency_key),
      pmi: String(row.pmi),
      mode: row.mode as 'transparent' | 'explicit_gating',
      amount: String(row.amount),
      state: row.state as TopUpRecord['state'],
      status: row.status ? String(row.status) : null,
      paymentRequest: row.payment_request ? String(row.payment_request) : null,
      settlementReference: row.settlement_reference ? String(row.settlement_reference) : null,
      expiresAtMs: row.expires_at_ms !== null ? Number(row.expires_at_ms) : null,
      createdAtMs: Number(row.created_at_ms),
      updatedAtMs: Number(row.updated_at_ms),
    };
  }

  getTopUpByIdempotencyKey(ownerPubkey: string, idempotencyKey: string): TopUpRecord | null {
    assertPubkey(ownerPubkey);
    const row = this.db
      .query(
        `SELECT top_up_id FROM top_ups WHERE owner_pubkey = ? AND idempotency_key = ?`,
      )
      .get(ownerPubkey, idempotencyKey) as { top_up_id: string } | null;
    return row ? this.getTopUpForOwner(ownerPubkey, row.top_up_id) : null;
  }

  isPaymentTokenSpent(tokenHash: string): boolean {
    const row = this.db
      .query(`SELECT token_hash FROM spent_payment_tokens WHERE token_hash = ?`)
      .get(tokenHash);
    return Boolean(row);
  }

  recordTopUpOutcomeAtomic(input: {
    ownerPubkey: string;
    idempotencyKey: string;
    requestHash: string;
    topUpId: string;
    pmi: string;
    mode: 'transparent' | 'explicit_gating';
    amountSat: bigint;
    state: 'pending' | 'settled' | 'failed' | 'expired';
    status?: string;
    paymentRequest?: string;
    settlementReference?: string;
    expiresAtMs?: number;
    spentTokenHash?: string;
    wireResponse: unknown;
  }): { alreadySettled: boolean; tokenAlreadySpent: boolean; mismatched: boolean } {
    assertPubkey(input.ownerPubkey);
    const now = this.now();
    const tx = this.db.transaction(() => {
      const acct = this.ensureAccount(input.ownerPubkey);
      const existing = this.db
        .query(`SELECT state, amount, pmi, mode FROM top_ups WHERE top_up_id = ? AND owner_pubkey = ?`)
        .get(input.topUpId, input.ownerPubkey) as
        | { state: string; amount: string; pmi: string; mode: string }
        | null;

      if (existing) {
        if (
          BigInt(existing.amount) !== input.amountSat ||
          existing.pmi !== input.pmi ||
          existing.mode !== input.mode
        ) {
          return { alreadySettled: false, tokenAlreadySpent: false, mismatched: true };
        }
        if (existing.state === 'settled') {
          this.saveIdempotency(
            input.ownerPubkey,
            'top_up',
            input.idempotencyKey,
            input.requestHash,
            'completed',
            input.wireResponse,
          );
          return { alreadySettled: true, tokenAlreadySpent: false, mismatched: false };
        }
        if (existing.state === 'failed' || existing.state === 'expired') {
          return { alreadySettled: false, tokenAlreadySpent: false, mismatched: true };
        }
      }

      const creditSat = existing ? BigInt(existing.amount) : input.amountSat;

      if (input.state === 'settled' && input.spentTokenHash) {
        const spent = this.db
          .query(`SELECT top_up_id FROM spent_payment_tokens WHERE token_hash = ?`)
          .get(input.spentTokenHash) as { top_up_id: string } | null;
        if (spent && spent.top_up_id !== input.topUpId) {
          return { alreadySettled: false, tokenAlreadySpent: true, mismatched: false };
        }
        this.db
          .query(
            `INSERT OR IGNORE INTO spent_payment_tokens (token_hash, pmi, top_up_id, spent_at_ms)
             VALUES (?, ?, ?, ?)`,
          )
          .run(input.spentTokenHash, input.pmi, input.topUpId, now);
      }

      if (!existing) {
        this.db
          .query(
            `INSERT INTO top_ups
             (top_up_id, owner_pubkey, idempotency_key, pmi, mode, amount, state, status,
              payment_request, settlement_reference, expires_at_ms, created_at_ms, updated_at_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            input.topUpId,
            input.ownerPubkey,
            input.idempotencyKey,
            input.pmi,
            input.mode,
            creditSat.toString(),
            input.state,
            input.status ?? null,
            input.paymentRequest ?? null,
            input.settlementReference ?? null,
            input.expiresAtMs ?? null,
            now,
            now,
          );
      } else {
        this.db
          .query(
            `UPDATE top_ups
             SET state = ?, status = ?, settlement_reference = COALESCE(?, settlement_reference), updated_at_ms = ?
             WHERE top_up_id = ? AND owner_pubkey = ?`,
          )
          .run(
            input.state,
            input.status ?? null,
            input.settlementReference ?? null,
            now,
            input.topUpId,
            input.ownerPubkey,
          );
      }

      if (input.state === 'settled') {
        const nextSettled = acct.settledBalance + creditSat;
        const nextAvailable = nextSettled - acct.heldBalance;
        this.db
          .query(
            `UPDATE accounts SET settled_balance = ?, updated_at_ms = ? WHERE owner_pubkey = ?`,
          )
          .run(nextSettled.toString(), now, input.ownerPubkey);
        this.appendLedgerEntry({
          ownerPubkey: input.ownerPubkey,
          kind: 'credit',
          amount: creditSat,
          settledAvailable: nextAvailable,
          held: acct.heldBalance,
          sessionSpend: 0n,
        });
      }

      this.saveIdempotency(
        input.ownerPubkey,
        'top_up',
        input.idempotencyKey,
        input.requestHash,
        input.state === 'settled' || input.state === 'failed' || input.state === 'expired'
          ? 'completed'
          : 'pending',
        input.wireResponse,
      );
      return { alreadySettled: false, tokenAlreadySpent: false, mismatched: false };
    });
    return tx();
  }

  // -------------------------------------------------------------------------
  // Funded Admission & Session Cap Approval
  // -------------------------------------------------------------------------

  admitFundedAtomic(
    ownerPubkey: string,
    idempotencyKey: string,
    requestHash: string,
    requestedCap: bigint,
    limits: AdmissionLimits,
  ): FundedAdmissionResult {
    assertPubkey(ownerPubkey);
    const now = this.now();
    const tx = this.db.transaction((): FundedAdmissionResult => {
      const idem = this.checkIdempotency(ownerPubkey, 'funded_admission', idempotencyKey, requestHash);
      if (idem.kind === 'conflict') {
        return { status: 'denied', code: 'IDEMPOTENCY_KEY_CONFLICT' };
      }
      if (idem.kind === 'replay' && idem.response) {
        return idem.response as FundedAdmissionResult;
      }

      const acct = this.ensureAccount(ownerPubkey);
      if (requestedCap < limits.minActionCapSat || requestedCap > limits.maxActionCapSat) {
        const res: FundedAdmissionResult = {
          status: 'refused',
          code: 'REQUESTED_CAP_OUT_OF_BOUNDS',
          retryable: false,
          unit: 'sat',
        };
        this.saveIdempotency(ownerPubkey, 'funded_admission', idempotencyKey, requestHash, 'completed', res);
        return res;
      }

      const activeJobsRow = this.db
        .query(`SELECT COUNT(*) AS cnt FROM session_actions WHERE state = 'dispatching'`)
        .get() as { cnt: number };
      if (activeJobsRow.cnt >= limits.maxConcurrentJobs) {
        return {
          status: 'capacity_unavailable',
          retryAfterSeconds: 5,
          admissionReference: `adm-intent:${crypto.randomUUID()}`,
          unit: 'sat',
          payment: { generationPriceWaivedForAdmission: true },
        };
      }

      if (acct.availableBalance < requestedCap) {
        const shortfall = requestedCap - acct.availableBalance;
        const res: FundedAdmissionResult = {
          status: 'refused',
          code: 'INSUFFICIENT_BALANCE',
          retryable: true,
          unit: 'sat',
          requiredAdditionalFunding: shortfall.toString(),
        };
        this.saveIdempotency(ownerPubkey, 'funded_admission', idempotencyKey, requestHash, 'completed', res);
        return res;
      }

      const admissionReference = `adm:${crypto.randomUUID()}`;
      const nextHeld = acct.heldBalance + requestedCap;
      const nextAvailable = acct.settledBalance - nextHeld;
      this.db
        .query(`UPDATE accounts SET held_balance = ?, updated_at_ms = ? WHERE owner_pubkey = ?`)
        .run(nextHeld.toString(), now, ownerPubkey);
      this.db
        .query(
          `INSERT INTO admissions
           (admission_reference, owner_pubkey, idempotency_key, approved_cap, held_amount, spent_amount, state, session_id, created_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, '0', 'active', NULL, ?, ?)`,
        )
        .run(
          admissionReference,
          ownerPubkey,
          idempotencyKey,
          requestedCap.toString(),
          requestedCap.toString(),
          now,
          now,
        );
      this.appendLedgerEntry({
        ownerPubkey,
        kind: 'cap_hold',
        amount: requestedCap,
        settledAvailable: nextAvailable,
        held: nextHeld,
        sessionSpend: 0n,
      });

      const accepted: FundedAdmissionResult = {
        status: 'accepted',
        admissionReference,
        approvedCap: requestedCap.toString(),
        heldAmount: requestedCap.toString(),
        unit: 'sat',
        payment: { generationPriceWaivedForAdmission: true },
      };
      this.saveIdempotency(ownerPubkey, 'funded_admission', idempotencyKey, requestHash, 'completed', accepted);
      return accepted;
    });
    return tx();
  }

  approveSessionCapAtomic(
    ownerPubkey: string,
    input: ApproveSessionCapInput,
    requestHash: string,
    maxSessionCapSat: bigint,
  ): SessionCapApprovalResult {
    assertPubkey(ownerPubkey);
    const now = this.now();
    const tx = this.db.transaction((): SessionCapApprovalResult => {
      const idem = this.checkIdempotency(
        ownerPubkey,
        'approve_session_cap',
        input.idempotencyKey,
        requestHash,
      );
      if (idem.kind === 'conflict') {
        return { status: 'denied', code: 'SESSION_CAP_IDEMPOTENCY_CONFLICT' };
      }
      if (idem.kind === 'replay' && idem.response) {
        return idem.response as SessionCapApprovalResult;
      }

      const session = this.db
        .query(
          `SELECT session_id, admission_reference, actual_spend
           FROM sessions WHERE session_id = ? AND owner_pubkey = ?`,
        )
        .get(input.sessionId, ownerPubkey) as
        | { session_id: string; admission_reference: string; actual_spend: string }
        | null;
      if (!session || session.admission_reference !== input.admissionReference) {
        return { status: 'denied', code: 'SESSION_CAP_NOT_FOUND_OR_DENIED' };
      }

      const admission = this.db
        .query(
          `SELECT approved_cap, held_amount, spent_amount, state
           FROM admissions WHERE admission_reference = ? AND owner_pubkey = ?`,
        )
        .get(input.admissionReference, ownerPubkey) as
        | { approved_cap: string; held_amount: string; spent_amount: string; state: string }
        | null;
      if (!admission || admission.state !== 'active') {
        return { status: 'denied', code: 'SESSION_CAP_NOT_FOUND_OR_DENIED' };
      }

      if (admission.approved_cap !== input.expectedApprovedCap) {
        return { status: 'denied', code: 'SESSION_CAP_STALE_APPROVAL' };
      }

      const prevCap = BigInt(admission.approved_cap);
      const nextCap = BigInt(input.maximum);
      if (nextCap <= prevCap || nextCap > maxSessionCapSat) {
        return { status: 'denied', code: 'SESSION_CAP_INCREASE_REQUIRED' };
      }

      const delta = nextCap - prevCap;
      const acct = this.ensureAccount(ownerPubkey);
      if (acct.availableBalance < delta) {
        return { status: 'denied', code: 'SESSION_CAP_INSUFFICIENT_BALANCE' };
      }

      const nextAdmissionHeld = BigInt(admission.held_amount) + delta;
      const nextAccountHeld = acct.heldBalance + delta;
      const nextAccountAvailable = acct.settledBalance - nextAccountHeld;
      const approvalReference = `cap:${crypto.randomUUID()}`;

      this.db
        .query(`UPDATE accounts SET held_balance = ?, updated_at_ms = ? WHERE owner_pubkey = ?`)
        .run(nextAccountHeld.toString(), now, ownerPubkey);
      this.db
        .query(
          `UPDATE admissions
           SET approved_cap = ?, held_amount = ?, updated_at_ms = ?
           WHERE admission_reference = ? AND owner_pubkey = ?`,
        )
        .run(nextCap.toString(), nextAdmissionHeld.toString(), now, input.admissionReference, ownerPubkey);
      this.db
        .query(
          `UPDATE sessions SET maximum = ?, updated_at_ms = ? WHERE session_id = ? AND owner_pubkey = ?`,
        )
        .run(nextCap.toString(), now, input.sessionId, ownerPubkey);
      this.db
        .query(
          `INSERT INTO cap_approvals
           (approval_reference, owner_pubkey, session_id, admission_reference, idempotency_key,
            previous_approved_cap, approved_cap, held_amount, created_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          approvalReference,
          ownerPubkey,
          input.sessionId,
          input.admissionReference,
          input.idempotencyKey,
          prevCap.toString(),
          nextCap.toString(),
          nextAdmissionHeld.toString(),
          now,
        );
      this.appendLedgerEntry({
        ownerPubkey,
        sessionId: input.sessionId,
        kind: 'cap_hold',
        amount: delta,
        settledAvailable: nextAccountAvailable,
        held: nextAccountHeld,
        sessionSpend: BigInt(session.actual_spend),
      });

      const approved: SessionCapApprovalResult = {
        status: 'approved',
        sessionId: input.sessionId,
        admissionReference: input.admissionReference,
        approvalReference,
        previousApprovedCap: prevCap.toString(),
        approvedCap: nextCap.toString(),
        heldAmount: nextAdmissionHeld.toString(),
        unit: 'sat',
      };
      this.saveIdempotency(
        ownerPubkey,
        'approve_session_cap',
        input.idempotencyKey,
        requestHash,
        'completed',
        approved,
      );
      return approved;
    });
    return tx();
  }

  // -------------------------------------------------------------------------
  // Sessions: Pre-admission, Start, Revise, Settlement, Failure & Diagnostics
  // -------------------------------------------------------------------------

  savePreAdmissionCheckpointAtomic(input: {
    ownerPubkey: string;
    idempotencyKey: string;
    requestHash: string;
    idea: string;
    maximum: string;
    remixReference?: string;
    runtimeVariant: string;
    ttlMs?: number;
  }): PendingActionStatusResult | { status: 'denied'; code: string } {
    assertPubkey(input.ownerPubkey);
    const now = this.now();
    const tx = this.db.transaction((): PendingActionStatusResult | { status: 'denied'; code: string } => {
      const idem = this.checkIdempotency(
        input.ownerPubkey,
        'start_session',
        input.idempotencyKey,
        input.requestHash,
      );
      if (idem.kind === 'conflict') {
        return { status: 'denied', code: 'IDEMPOTENCY_KEY_CONFLICT' };
      }
      if (idem.kind === 'replay' && idem.response) {
        return idem.response as PendingActionStatusResult;
      }

      if (input.remixReference) {
        const ownedRemix = this.db
          .query(`SELECT remix_reference FROM remix_imports WHERE remix_reference = ? AND owner_pubkey = ?`)
          .get(input.remixReference, input.ownerPubkey);
        if (!ownedRemix) {
          return { status: 'denied', code: 'REMIX_REFERENCE_NOT_FOUND_OR_DENIED' };
        }
      }

      const acct = this.ensureAccount(input.ownerPubkey);
      const maxSat = BigInt(input.maximum);
      const shortfall = acct.availableBalance >= maxSat ? 0n : maxSat - acct.availableBalance;
      const checkpointId = `chk:${crypto.randomUUID()}`;
      const reference = `pending:${crypto.randomUUID()}`;
      const fingerprint = pendingActionFingerprint({
        ownerPubkey: input.ownerPubkey,
        kind: 'start_session',
        sessionId: null,
        expectedVersion: 0,
        prompt: input.idea,
        maximum: input.maximum,
        remixReference: input.remixReference ?? null,
      });
      const expiresAtMs = now + (input.ttlMs ?? 30 * 60 * 1000);
      this.db
        .query(
          `INSERT INTO checkpoints
           (checkpoint_id, owner_pubkey, session_id, kind, version, reference, fingerprint,
            payload_json, maximum, state, runtime_variant, expires_at_ms, created_at_ms, updated_at_ms)
           VALUES (?, ?, NULL, 'start_session', 1, ?, ?, ?, ?, 'saved', ?, ?, ?, ?)`,
        )
        .run(
          checkpointId,
          input.ownerPubkey,
          reference,
          fingerprint,
          JSON.stringify({ idea: input.idea, remixReference: input.remixReference ?? null }),
          input.maximum,
          input.runtimeVariant,
          expiresAtMs,
          now,
          now,
        );

      const saved: PendingActionStatusResult = {
        status: 'saved',
        checkpointId,
        reference,
        fingerprint,
        maximum: input.maximum,
        shortfall: shortfall.toString(),
        version: 1,
        expiresAtMs,
        nextAction: 'funded_admission',
      };
      this.saveIdempotency(
        input.ownerPubkey,
        'start_session',
        input.idempotencyKey,
        input.requestHash,
        'completed',
        saved,
      );
      return saved;
    });
    return tx();
  }

  prepareStartActionAtomic(input: {
    ownerPubkey: string;
    admissionReference: string;
    idempotencyKey: string;
    requestHash: string;
    maximum: string;
    idea: string;
    remixReference?: string;
    runtimeVariant: string;
    profileId: string;
    priceCardId: string;
    provider: string;
    model: string;
    minActionCapSat: bigint;
    graceMs?: number;
  }): ActionPreparationOutcome {
    assertPubkey(input.ownerPubkey);
    const now = this.now();
    const tx = this.db.transaction((): ActionPreparationOutcome => {
      const idem = this.checkIdempotency(
        input.ownerPubkey,
        'start_session',
        input.idempotencyKey,
        input.requestHash,
      );
      if (idem.kind === 'conflict') {
        return { kind: 'immediate', response: { status: 'denied', code: 'IDEMPOTENCY_KEY_CONFLICT' } };
      }
      if (idem.kind === 'replay') {
        if (idem.status === 'completed' && idem.response) {
          return { kind: 'replay', response: idem.response as SessionActionResult };
        }
        return { kind: 'immediate', response: { status: 'denied', code: 'SESSION_ACTION_IN_PROGRESS' } };
      }

      const acct = this.ensureAccount(input.ownerPubkey);
      let remixHtmlBytes: Uint8Array | null = null;
      if (input.remixReference) {
        const remix = this.db
          .query(
            `SELECT html_bytes FROM remix_imports WHERE remix_reference = ? AND owner_pubkey = ?`,
          )
          .get(input.remixReference, input.ownerPubkey) as { html_bytes: Uint8Array | null } | null;
        if (!remix) {
          return {
            kind: 'immediate',
            response: { status: 'denied', code: 'REMIX_REFERENCE_NOT_FOUND_OR_DENIED' },
          };
        }
        remixHtmlBytes = remix.html_bytes ? new Uint8Array(remix.html_bytes) : null;
      }

      const admission = this.db
        .query(
          `SELECT approved_cap, held_amount, spent_amount, state, session_id
           FROM admissions WHERE admission_reference = ? AND owner_pubkey = ?`,
        )
        .get(input.admissionReference, input.ownerPubkey) as
        | {
            approved_cap: string;
            held_amount: string;
            spent_amount: string;
            state: string;
            session_id: string | null;
          }
        | null;
      if (!admission || admission.state !== 'active') {
        return {
          kind: 'immediate',
          response: { status: 'denied', code: 'ADMISSION_NOT_FOUND_OR_DENIED' },
        };
      }
      if (admission.session_id !== null) {
        return {
          kind: 'immediate',
          response: { status: 'denied', code: 'ADMISSION_ALREADY_BOUND' },
        };
      }

      const maxSat = BigInt(input.maximum);
      if (maxSat < input.minActionCapSat) {
        return {
          kind: 'immediate',
          response: { status: 'denied', code: 'ACTION_MAXIMUM_BELOW_MINIMUM' },
        };
      }

      const remainingCap = BigInt(admission.approved_cap) - BigInt(admission.spent_amount);
      const heldAmount = BigInt(admission.held_amount);
      if (remainingCap < maxSat || heldAmount < maxSat) {
        const sessionId = `ses:${crypto.randomUUID()}`;
        const checkpointId = `chk:${crypto.randomUUID()}`;
        const pendingRef = `pending:${crypto.randomUUID()}`;
        const fingerprint = pendingActionFingerprint({
          ownerPubkey: input.ownerPubkey,
          kind: 'start_session',
          sessionId,
          expectedVersion: 0,
          prompt: input.idea,
          maximum: input.maximum,
          remixReference: input.remixReference ?? null,
        });
        const capDeficit = maxSat > remainingCap ? maxSat - remainingCap : 0n;
        const requiredAdditionalFunding =
          acct.availableBalance >= capDeficit ? 0n : capDeficit - acct.availableBalance;
        const nextRequiredAction: 'top_up' | 'approve_cap' | 'top_up_and_approve_cap' =
          requiredAdditionalFunding > 0n && capDeficit > 0n
            ? 'top_up_and_approve_cap'
            : requiredAdditionalFunding > 0n
              ? 'top_up'
              : 'approve_cap';
        const graceDeadlineMs = now + (input.graceMs ?? 15 * 60 * 1000);

        this.db
          .query(
            `INSERT INTO sessions
             (session_id, owner_pubkey, admission_reference, title, version, state, progress, maximum,
              actual_spend, latest_artifact_id, latest_artifact_version, failed_validation_operation_id,
              remix_reference, runtime_variant, created_at_ms, updated_at_ms)
             VALUES (?, ?, ?, ?, 0, 'needs_top_up', 'waiting_for_funding', ?, '0', NULL, 0, NULL, ?, ?, ?, ?)`,
          )
          .run(
            sessionId,
            input.ownerPubkey,
            input.admissionReference,
            deriveTitleFromIdea(input.idea),
            admission.approved_cap,
            input.remixReference ?? null,
            input.runtimeVariant,
            now,
            now,
          );
        this.db
          .query(`UPDATE admissions SET session_id = ?, updated_at_ms = ? WHERE admission_reference = ?`)
          .run(sessionId, now, input.admissionReference);
        this.db
          .query(
            `INSERT INTO checkpoints
             (checkpoint_id, owner_pubkey, session_id, kind, version, reference, fingerprint,
              payload_json, maximum, state, runtime_variant, expires_at_ms, created_at_ms, updated_at_ms)
             VALUES (?, ?, ?, 'start_session', 1, ?, ?, ?, ?, 'needs_top_up', ?, ?, ?, ?)`,
          )
          .run(
            checkpointId,
            input.ownerPubkey,
            sessionId,
            pendingRef,
            fingerprint,
            JSON.stringify({ idea: input.idea, remixReference: input.remixReference ?? null }),
            input.maximum,
            input.runtimeVariant,
            graceDeadlineMs,
            now,
            now,
          );

        const needsTopUp: SessionActionResult = {
          status: 'needs_top_up',
          code: 'ACTION_AFFORDABILITY_REQUIRED',
          accountId: acct.accountId,
          sessionId,
          pendingActionReference: pendingRef,
          pendingActionFingerprint: fingerprint,
          pendingActionKind: 'start_session',
          actionMaximum: input.maximum,
          requiredAdditionalFunding: requiredAdditionalFunding.toString(),
          requiredCapApproval: capDeficit.toString(),
          settledBalance: acct.settledBalance.toString(),
          availableBalance: acct.availableBalance.toString(),
          remainingCap: remainingCap.toString(),
          graceDeadlineMs,
          checkpoint: { state: 'live_worker', reference: checkpointId },
          nextRequiredAction,
        };
        this.saveIdempotency(
          input.ownerPubkey,
          'start_session',
          input.idempotencyKey,
          input.requestHash,
          'completed',
          needsTopUp,
        );
        return { kind: 'immediate', response: needsTopUp };
      }

      const sessionId = `ses:${crypto.randomUUID()}`;
      const actionId = `act:${crypto.randomUUID()}`;
      const operationId = `op:${crypto.randomUUID()}`;

      this.db
        .query(
          `INSERT INTO sessions
           (session_id, owner_pubkey, admission_reference, title, version, state, progress, maximum,
            actual_spend, latest_artifact_id, latest_artifact_version, failed_validation_operation_id,
            remix_reference, runtime_variant, created_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?, 0, 'active', 'running', ?, '0', NULL, 0, NULL, ?, ?, ?, ?)`,
        )
        .run(
          sessionId,
          input.ownerPubkey,
          input.admissionReference,
          deriveTitleFromIdea(input.idea),
          admission.approved_cap,
          input.remixReference ?? null,
          input.runtimeVariant,
          now,
          now,
        );
      this.db
        .query(`UPDATE admissions SET session_id = ?, updated_at_ms = ? WHERE admission_reference = ?`)
        .run(sessionId, now, input.admissionReference);
      this.db
        .query(
          `INSERT INTO session_actions
           (action_id, operation_id, session_id, owner_pubkey, idempotency_key, tool_name, checkpoint_id, resume_mode,
            ordinal, kind, prompt, state, expected_version, result_version, maximum, confirmed_spend,
            usage_json, lines_json, profile_id, price_card_id, provider, model, reconciliation_state,
            reconciliation_evidence_id, diagnostic_code, duration_ms, created_at_ms, completed_at_ms)
           VALUES (?, ?, ?, ?, ?, 'start_session', NULL, NULL, 1, 'create', ?, 'dispatching', 0, NULL, ?, NULL,
                   NULL, NULL, ?, ?, ?, ?, 'not_required', NULL, 'none', NULL, ?, NULL)`,
        )
        .run(
          actionId,
          operationId,
          sessionId,
          input.ownerPubkey,
          input.idempotencyKey,
          input.idea.slice(0, 512),
          input.maximum,
          input.profileId,
          input.priceCardId,
          input.provider,
          input.model,
          now,
        );
      this.appendLedgerEntry({
        ownerPubkey: input.ownerPubkey,
        sessionId,
        actionId,
        operationId,
        kind: 'action_reservation',
        amount: maxSat,
        settledAvailable: acct.availableBalance,
        held: acct.heldBalance,
        sessionSpend: 0n,
      });
      this.saveIdempotency(
        input.ownerPubkey,
        'start_session',
        input.idempotencyKey,
        input.requestHash,
        'pending',
        null,
      );

      return {
        kind: 'ready',
        sessionId,
        actionId,
        operationId,
        accountId: acct.accountId,
        admissionReference: input.admissionReference,
        expectedVersion: 0,
        maximum: input.maximum,
        remixHtmlBytes,
        currentArtifact: null,
      };
    });
    return tx();
  }

  prepareReviseActionAtomic(input: {
    ownerPubkey: string;
    sessionId: string;
    admissionReference: string;
    idempotencyKey: string;
    requestHash: string;
    expectedVersion: number;
    maximum: string;
    revision: string;
    repairOperationId?: string;
    runtimeVariant: string;
    profileId: string;
    priceCardId: string;
    provider: string;
    model: string;
    minActionCapSat: bigint;
    graceMs?: number;
  }): ActionPreparationOutcome {
    assertPubkey(input.ownerPubkey);
    const now = this.now();
    const tx = this.db.transaction((): ActionPreparationOutcome => {
      const idem = this.checkIdempotency(
        input.ownerPubkey,
        'revise_session',
        input.idempotencyKey,
        input.requestHash,
      );
      if (idem.kind === 'conflict') {
        return { kind: 'immediate', response: { status: 'denied', code: 'IDEMPOTENCY_KEY_CONFLICT' } };
      }
      if (idem.kind === 'replay') {
        if (idem.status === 'completed' && idem.response) {
          return { kind: 'replay', response: idem.response as SessionActionResult };
        }
        return { kind: 'immediate', response: { status: 'denied', code: 'SESSION_ACTION_IN_PROGRESS' } };
      }

      const session = this.db
        .query(
          `SELECT session_id, admission_reference, version, state, maximum, actual_spend,
                  latest_artifact_id, failed_validation_operation_id, runtime_variant
           FROM sessions WHERE session_id = ? AND owner_pubkey = ?`,
        )
        .get(input.sessionId, input.ownerPubkey) as
        | {
            session_id: string;
            admission_reference: string;
            version: number;
            state: string;
            maximum: string;
            actual_spend: string;
            latest_artifact_id: string | null;
            failed_validation_operation_id: string | null;
            runtime_variant: string;
          }
        | null;
      if (!session) {
        return { kind: 'immediate', response: { status: 'denied', code: 'SESSION_NOT_FOUND_OR_DENIED' } };
      }

      const admission = this.db
        .query(
          `SELECT approved_cap, held_amount, spent_amount, state, session_id
           FROM admissions WHERE admission_reference = ? AND owner_pubkey = ?`,
        )
        .get(input.admissionReference, input.ownerPubkey) as
        | {
            approved_cap: string;
            held_amount: string;
            spent_amount: string;
            state: string;
            session_id: string | null;
          }
        | null;
      if (
        !admission ||
        admission.state !== 'active' ||
        session.admission_reference !== input.admissionReference ||
        admission.session_id !== session.session_id
      ) {
        return { kind: 'immediate', response: { status: 'denied', code: 'ADMISSION_NOT_FOUND_OR_DENIED' } };
      }

      if (session.state === 'usage_unknown' || session.state === 'billing_invariant_failed') {
        return {
          kind: 'immediate',
          response: { status: 'denied', code: 'BILLING_RECONCILIATION_REQUIRED' },
        };
      }
      if (session.state === 'active') {
        return { kind: 'immediate', response: { status: 'denied', code: 'SESSION_ACTION_IN_PROGRESS' } };
      }
      if (session.version !== input.expectedVersion) {
        return { kind: 'immediate', response: { status: 'denied', code: 'STALE_SESSION_VERSION' } };
      }

      if (input.repairOperationId) {
        if (
          !session.failed_validation_operation_id ||
          session.failed_validation_operation_id !== input.repairOperationId
        ) {
          return {
            kind: 'immediate',
            response: { status: 'denied', code: 'REPAIR_OPERATION_NOT_FOUND_OR_DENIED' },
          };
        }
        const diag = this.db
          .query(
            `SELECT operation_id FROM operation_diagnostics
             WHERE operation_id = ? AND owner_pubkey = ? AND session_id = ?`,
          )
          .get(input.repairOperationId, input.ownerPubkey, session.session_id);
        if (!diag) {
          return {
            kind: 'immediate',
            response: { status: 'denied', code: 'REPAIR_OPERATION_NOT_FOUND_OR_DENIED' },
          };
        }
      } else if (session.version === 0 && !session.latest_artifact_id) {
        return {
          kind: 'immediate',
          response: { status: 'denied', code: 'SESSION_NOT_REVISION_READY' },
        };
      }

      const maxSat = BigInt(input.maximum);
      if (maxSat < input.minActionCapSat) {
        return {
          kind: 'immediate',
          response: { status: 'denied', code: 'ACTION_MAXIMUM_BELOW_MINIMUM' },
        };
      }

      const acct = this.ensureAccount(input.ownerPubkey);
      const remainingCap = BigInt(admission.approved_cap) - BigInt(admission.spent_amount);
      const heldAmount = BigInt(admission.held_amount);
      const pendingKind: 'revise_session' | 'repair' = input.repairOperationId
        ? 'repair'
        : 'revise_session';

      if (remainingCap < maxSat || heldAmount < maxSat) {
        const checkpointId = `chk:${crypto.randomUUID()}`;
        const pendingRef = `pending:${crypto.randomUUID()}`;
        const fingerprint = pendingActionFingerprint({
          ownerPubkey: input.ownerPubkey,
          kind: pendingKind,
          sessionId: session.session_id,
          expectedVersion: input.expectedVersion,
          prompt: input.revision,
          maximum: input.maximum,
          repairOperationId: input.repairOperationId ?? null,
        });
        const capDeficit = maxSat > remainingCap ? maxSat - remainingCap : 0n;
        const requiredAdditionalFunding =
          acct.availableBalance >= capDeficit ? 0n : capDeficit - acct.availableBalance;
        const nextRequiredAction: 'top_up' | 'approve_cap' | 'top_up_and_approve_cap' =
          requiredAdditionalFunding > 0n && capDeficit > 0n
            ? 'top_up_and_approve_cap'
            : requiredAdditionalFunding > 0n
              ? 'top_up'
              : 'approve_cap';
        const graceDeadlineMs = now + (input.graceMs ?? 15 * 60 * 1000);

        this.db
          .query(
            `UPDATE sessions SET state = 'needs_top_up', progress = 'waiting_for_funding', updated_at_ms = ?
             WHERE session_id = ?`,
          )
          .run(now, session.session_id);
        this.db
          .query(
            `INSERT INTO checkpoints
             (checkpoint_id, owner_pubkey, session_id, kind, version, reference, fingerprint,
              payload_json, maximum, state, runtime_variant, expires_at_ms, created_at_ms, updated_at_ms)
             VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, 'needs_top_up', ?, ?, ?, ?)`,
          )
          .run(
            checkpointId,
            input.ownerPubkey,
            session.session_id,
            pendingKind,
            pendingRef,
            fingerprint,
            JSON.stringify({
              revision: input.revision,
              repairOperationId: input.repairOperationId ?? null,
              expectedVersion: input.expectedVersion,
            }),
            input.maximum,
            input.runtimeVariant,
            graceDeadlineMs,
            now,
            now,
          );

        const needsTopUp: SessionActionResult = {
          status: 'needs_top_up',
          code: 'ACTION_AFFORDABILITY_REQUIRED',
          accountId: acct.accountId,
          sessionId: session.session_id,
          pendingActionReference: pendingRef,
          pendingActionFingerprint: fingerprint,
          pendingActionKind: pendingKind,
          actionMaximum: input.maximum,
          requiredAdditionalFunding: requiredAdditionalFunding.toString(),
          requiredCapApproval: capDeficit.toString(),
          settledBalance: acct.settledBalance.toString(),
          availableBalance: acct.availableBalance.toString(),
          remainingCap: remainingCap.toString(),
          graceDeadlineMs,
          checkpoint: { state: 'live_worker', reference: checkpointId },
          nextRequiredAction,
        };
        this.saveIdempotency(
          input.ownerPubkey,
          'revise_session',
          input.idempotencyKey,
          input.requestHash,
          'completed',
          needsTopUp,
        );
        return { kind: 'immediate', response: needsTopUp };
      }

      let currentArtifact: VerifiedArtifactRecord | null = null;
      if (session.latest_artifact_id) {
        const verified = this.getVerifiedArtifactForOwner(
          input.ownerPubkey,
          session.session_id,
          session.latest_artifact_id,
        );
        if (verified.ok) currentArtifact = verified.artifact;
      }

      const ordinalRow = this.db
        .query(`SELECT COALESCE(MAX(ordinal), 0) AS max_ord FROM session_actions WHERE session_id = ?`)
        .get(session.session_id) as { max_ord: number };
      const ordinal = ordinalRow.max_ord + 1;
      const actionId = `act:${crypto.randomUUID()}`;
      const operationId = `op:${crypto.randomUUID()}`;

      this.db
        .query(`UPDATE sessions SET state = 'active', progress = 'running', updated_at_ms = ? WHERE session_id = ?`)
        .run(now, session.session_id);
      this.db
        .query(
          `UPDATE checkpoints SET state = 'superseded', updated_at_ms = ?
           WHERE session_id = ? AND owner_pubkey = ? AND state = 'needs_top_up'`,
        )
        .run(now, session.session_id, input.ownerPubkey);
      this.db
        .query(
          `INSERT INTO session_actions
           (action_id, operation_id, session_id, owner_pubkey, idempotency_key, tool_name, checkpoint_id, resume_mode,
            ordinal, kind, prompt, state, expected_version, result_version, maximum, confirmed_spend,
            usage_json, lines_json, profile_id, price_card_id, provider, model, reconciliation_state,
            reconciliation_evidence_id, diagnostic_code, duration_ms, created_at_ms, completed_at_ms)
           VALUES (?, ?, ?, ?, ?, 'revise_session', NULL, NULL, ?, 'revise', ?, 'dispatching', ?, NULL, ?, NULL,
                   NULL, NULL, ?, ?, ?, ?, 'not_required', NULL, 'none', NULL, ?, NULL)`,
        )
        .run(
          actionId,
          operationId,
          session.session_id,
          input.ownerPubkey,
          input.idempotencyKey,
          ordinal,
          input.revision.slice(0, 512),
          input.expectedVersion,
          input.maximum,
          input.profileId,
          input.priceCardId,
          input.provider,
          input.model,
          now,
        );
      this.appendLedgerEntry({
        ownerPubkey: input.ownerPubkey,
        sessionId: session.session_id,
        actionId,
        operationId,
        kind: 'action_reservation',
        amount: maxSat,
        settledAvailable: acct.availableBalance,
        held: acct.heldBalance,
        sessionSpend: BigInt(session.actual_spend),
      });
      this.saveIdempotency(
        input.ownerPubkey,
        'revise_session',
        input.idempotencyKey,
        input.requestHash,
        'pending',
        null,
      );

      return {
        kind: 'ready',
        sessionId: session.session_id,
        actionId,
        operationId,
        accountId: acct.accountId,
        admissionReference: input.admissionReference,
        expectedVersion: input.expectedVersion,
        maximum: input.maximum,
        remixHtmlBytes: null,
        currentArtifact,
      };
    });
    return tx();
  }

  commitActionSuccessAtomic(input: {
    ownerPubkey: string;
    toolName: 'start_session' | 'revise_session' | 'resume_session';
    idempotencyKey: string;
    requestHash: string;
    sessionId: string;
    actionId: string;
    operationId: string;
    admissionReference: string;
    confirmedSpendSat: bigint;
    usage: readonly UsageMeasurement[];
    lines: readonly CalculatedCostLine[];
    provider: string;
    model: string;
    profileId: string;
    priceCardId: string;
    artifact: ArtifactPayloadInput;
    durationMs: number;
    checkpointIdToComplete?: string;
    resumeResponseOverride?: ResumeSessionResult;
  }): SessionActionResult {
    assertPubkey(input.ownerPubkey);
    const now = this.now();
    const tx = this.db.transaction((): SessionActionResult => {
      const acct = this.ensureAccount(input.ownerPubkey);
      const session = this.db
        .query(
          `SELECT version, actual_spend, latest_artifact_version
           FROM sessions WHERE session_id = ? AND owner_pubkey = ?`,
        )
        .get(input.sessionId, input.ownerPubkey) as {
        version: number;
        actual_spend: string;
        latest_artifact_version: number;
      };
      const action = this.db
        .query(`SELECT maximum FROM session_actions WHERE action_id = ? AND owner_pubkey = ?`)
        .get(input.actionId, input.ownerPubkey) as { maximum: string };
      const admission = this.db
        .query(
          `SELECT approved_cap, held_amount, spent_amount
           FROM admissions WHERE admission_reference = ? AND owner_pubkey = ?`,
        )
        .get(input.admissionReference, input.ownerPubkey) as {
        approved_cap: string;
        held_amount: string;
        spent_amount: string;
      };

      const maxSat = BigInt(action.maximum);
      const spend = input.confirmedSpendSat;
      const admissionHeld = BigInt(admission.held_amount);
      const admissionSpent = BigInt(admission.spent_amount);
      const remainingCapBefore = BigInt(admission.approved_cap) - admissionSpent;

      // Enforce exact billing invariants BEFORE committing debit!
      if (
        spend < 0n ||
        spend > maxSat ||
        spend > admissionHeld ||
        spend > remainingCapBefore ||
        spend > acct.settledBalance ||
        spend > acct.heldBalance
      ) {
        return this.recordBillingInvariantViolationInner({
          ownerPubkey: input.ownerPubkey,
          toolName: input.toolName,
          idempotencyKey: input.idempotencyKey,
          requestHash: input.requestHash,
          accountId: acct.accountId,
          sessionId: input.sessionId,
          actionId: input.actionId,
          operationId: input.operationId,
          code: 'BILLING_SPEND_EXCEEDS_CAP_OR_BALANCE',
          message: 'Computed debit exceeded approved action maximum or held balance.',
          now,
        });
      }

      // Verify immutable artifact digest matches actual bytes!
      const computedHash = sha256Hex(input.artifact.htmlBytes);
      if (computedHash !== input.artifact.aggregateSha256) {
        return this.recordFailureInner({
          ownerPubkey: input.ownerPubkey,
          toolName: input.toolName,
          idempotencyKey: input.idempotencyKey,
          requestHash: input.requestHash,
          sessionId: input.sessionId,
          actionId: input.actionId,
          operationId: input.operationId,
          admissionReference: input.admissionReference,
          code: 'WORKER_OR_ARTIFACT_FAILED',
          confirmedSpendSat: spend,
          usage: input.usage,
          lines: input.lines,
          category: 'verification_failure',
          stage: 'artifact',
          diagnosticMessage: 'Built artifact bytes failed SHA-256 integrity verification.',
          retryable: true,
          durationMs: input.durationMs,
          now,
        });
      }

      const artifactId = `artifact:sha256:${computedHash}`;
      const nextSessionVersion = session.version + 1;
      const nextArtifactVersion = session.latest_artifact_version + 1;
      const nextSettled = acct.settledBalance - spend;
      const nextAccountHeld = acct.heldBalance - spend;
      const nextAccountAvailable = nextSettled - nextAccountHeld;
      const nextAdmissionHeld = admissionHeld - spend;
      const nextAdmissionSpent = admissionSpent + spend;
      const nextRemainingCap = BigInt(admission.approved_cap) - nextAdmissionSpent;
      const nextSessionSpend = BigInt(session.actual_spend) + spend;

      const capabilityDigest = sha256Hex(
        JSON.stringify({
          required: input.artifact.requiredCapabilities,
          optional: input.artifact.optionalCapabilities,
        }),
      );

      this.db
        .query(
          `UPDATE accounts
           SET settled_balance = ?, held_balance = ?, updated_at_ms = ?
           WHERE owner_pubkey = ?`,
        )
        .run(nextSettled.toString(), nextAccountHeld.toString(), now, input.ownerPubkey);
      this.db
        .query(
          `UPDATE admissions
           SET held_amount = ?, spent_amount = ?, updated_at_ms = ?
           WHERE admission_reference = ? AND owner_pubkey = ?`,
        )
        .run(
          nextAdmissionHeld.toString(),
          nextAdmissionSpent.toString(),
          now,
          input.admissionReference,
          input.ownerPubkey,
        );
      this.db
        .query(
          `INSERT OR REPLACE INTO artifacts
           (artifact_id, session_id, owner_pubkey, artifact_version, aggregate_sha256, runtime_variant,
            title, description, html_bytes, files_json, capabilities_json, capability_digest, source_json, created_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          artifactId,
          input.sessionId,
          input.ownerPubkey,
          nextArtifactVersion,
          computedHash,
          input.artifact.runtimeVariant,
          input.artifact.title.slice(0, 120),
          input.artifact.description.slice(0, 500),
          input.artifact.htmlBytes,
          JSON.stringify(input.artifact.files),
          JSON.stringify({
            required: input.artifact.requiredCapabilities,
            optional: input.artifact.optionalCapabilities,
          }),
          capabilityDigest,
          JSON.stringify(input.artifact.sourceFiles ?? {}),
          now,
        );
      this.db
        .query(
          `UPDATE sessions
           SET version = ?, state = 'verified', progress = 'verified', actual_spend = ?,
               latest_artifact_id = ?, latest_artifact_version = ?,
               failed_validation_operation_id = NULL, updated_at_ms = ?
           WHERE session_id = ? AND owner_pubkey = ?`,
        )
        .run(
          nextSessionVersion,
          nextSessionSpend.toString(),
          artifactId,
          nextArtifactVersion,
          now,
          input.sessionId,
          input.ownerPubkey,
        );
      this.db
        .query(
          `UPDATE session_actions
           SET state = 'completed', result_version = ?, confirmed_spend = ?, usage_json = ?,
               lines_json = ?, duration_ms = ?, completed_at_ms = ?
           WHERE action_id = ? AND owner_pubkey = ?`,
        )
        .run(
          nextSessionVersion,
          spend.toString(),
          JSON.stringify(input.usage),
          JSON.stringify(input.lines),
          Math.max(1, Math.round(input.durationMs)),
          now,
          input.actionId,
          input.ownerPubkey,
        );

      const atIso = isoUtc(now);
      const timelineStages: Array<[string, string]> = [
        ['source_recorded', 'Source edits recorded for isolated build'],
        ['provider_recorded', `Usage recorded for ${input.model}`],
        ['worker_completed', `Worker finished under ${input.artifact.runtimeVariant}`],
        ['artifact_verified', `Verified immutable artifact ${artifactId.slice(0, 28)}...`],
        ['ledger_settled', `Settled ${spend.toString()} sat`],
      ];
      for (const [stage, detail] of timelineStages) {
        this.db
          .query(
            `INSERT INTO session_timeline (session_id, stage, at_iso, detail) VALUES (?, ?, ?, ?)`,
          )
          .run(input.sessionId, stage, atIso, detail.slice(0, 160));
      }

      this.appendLedgerEntry({
        ownerPubkey: input.ownerPubkey,
        sessionId: input.sessionId,
        actionId: input.actionId,
        operationId: input.operationId,
        kind: 'debit',
        amount: -spend,
        settledAvailable: nextAccountAvailable,
        held: nextAccountHeld,
        sessionSpend: nextSessionSpend,
      });

      if (input.checkpointIdToComplete) {
        this.db
          .query(
            `UPDATE checkpoints SET state = 'completed', session_id = ?, updated_at_ms = ?
             WHERE checkpoint_id = ? AND owner_pubkey = ?`,
          )
          .run(input.sessionId, now, input.checkpointIdToComplete, input.ownerPubkey);
      }

      const committed: SessionActionResult = {
        status: 'completed',
        code: 'ACTION_COMMITTED',
        accountId: acct.accountId,
        sessionId: input.sessionId,
        sessionVersion: nextSessionVersion,
        artifactVersion: nextArtifactVersion,
        artifactId,
        confirmedSpend: spend.toString(),
        remainingCap: nextRemainingCap.toString(),
        remainingBalance: nextAccountAvailable.toString(),
        nextAction: 'revise_session',
        operationId: input.operationId,
        generation: {
          provider: input.provider,
          model: input.model,
          profileId: input.profileId,
          priceCardId: input.priceCardId,
          usage: input.usage.map((u) => ({ dimension: u.dimension, units: u.units })),
          source: 'durably recorded',
          worker: 'verified',
        },
      };

      this.saveIdempotency(
        input.ownerPubkey,
        input.toolName,
        input.idempotencyKey,
        input.requestHash,
        'completed',
        input.resumeResponseOverride ?? committed,
      );
      return committed;
    });
    return tx();
  }

  commitActionFailureAtomic(input: {
    ownerPubkey: string;
    toolName: 'start_session' | 'revise_session' | 'resume_session';
    idempotencyKey: string;
    requestHash: string;
    sessionId: string;
    actionId: string;
    operationId: string;
    admissionReference: string;
    code:
      | 'WORKER_OR_ARTIFACT_FAILED'
      | 'RECONCILED_RECEIPT_FOUND'
      | 'PROVIDER_NOT_ACCEPTED'
      | 'MODEL_RESPONSE_INTERRUPTED';
    confirmedSpendSat: bigint;
    usage?: readonly UsageMeasurement[];
    lines?: readonly CalculatedCostLine[];
    category: DiagnosticCategory;
    stage: string;
    diagnosticMessage: string;
    retryable: boolean;
    durationMs: number;
    checkpointIdToFail?: string;
  }): SessionActionResult {
    assertPubkey(input.ownerPubkey);
    const now = this.now();
    const tx = this.db.transaction(() =>
      this.recordFailureInner({ ...input, now }),
    );
    return tx();
  }

  private recordFailureInner(input: {
    ownerPubkey: string;
    toolName: 'start_session' | 'revise_session' | 'resume_session';
    idempotencyKey: string;
    requestHash: string;
    sessionId: string;
    actionId: string;
    operationId: string;
    admissionReference: string;
    code:
      | 'WORKER_OR_ARTIFACT_FAILED'
      | 'RECONCILED_RECEIPT_FOUND'
      | 'PROVIDER_NOT_ACCEPTED'
      | 'MODEL_RESPONSE_INTERRUPTED';
    confirmedSpendSat: bigint;
    usage?: readonly UsageMeasurement[];
    lines?: readonly CalculatedCostLine[];
    category: DiagnosticCategory;
    stage: string;
    diagnosticMessage: string;
    retryable: boolean;
    durationMs: number;
    checkpointIdToFail?: string;
    now: number;
  }): SessionActionResult {
    const acct = this.ensureAccount(input.ownerPubkey);
    const session = this.db
      .query(
        `SELECT version, actual_spend, latest_artifact_id, latest_artifact_version
         FROM sessions WHERE session_id = ? AND owner_pubkey = ?`,
      )
      .get(input.sessionId, input.ownerPubkey) as {
      version: number;
      actual_spend: string;
      latest_artifact_id: string | null;
      latest_artifact_version: number;
    };
    const action = this.db
      .query(`SELECT maximum FROM session_actions WHERE action_id = ? AND owner_pubkey = ?`)
      .get(input.actionId, input.ownerPubkey) as { maximum: string };
    const admission = this.db
      .query(
        `SELECT approved_cap, held_amount, spent_amount
         FROM admissions WHERE admission_reference = ? AND owner_pubkey = ?`,
      )
      .get(input.admissionReference, input.ownerPubkey) as {
      approved_cap: string;
      held_amount: string;
      spent_amount: string;
    };

    const spend = input.confirmedSpendSat;
    if (
      spend < 0n ||
      spend > BigInt(action.maximum) ||
      spend > BigInt(admission.held_amount) ||
      spend > acct.settledBalance
    ) {
      return this.recordBillingInvariantViolationInner({
        ownerPubkey: input.ownerPubkey,
        toolName: input.toolName,
        idempotencyKey: input.idempotencyKey,
        requestHash: input.requestHash,
        accountId: acct.accountId,
        sessionId: input.sessionId,
        actionId: input.actionId,
        operationId: input.operationId,
        code: 'BILLING_FAILURE_CHARGE_EXCEEDS_CAP',
        message: 'Reported failure spend violated cap or balance invariant.',
        now: input.now,
      });
    }

    const nextSettled = acct.settledBalance - spend;
    const nextAccountHeld = acct.heldBalance - spend;
    const nextAccountAvailable = nextSettled - nextAccountHeld;
    const nextAdmissionHeld = BigInt(admission.held_amount) - spend;
    const nextAdmissionSpent = BigInt(admission.spent_amount) + spend;
    const nextRemainingCap = BigInt(admission.approved_cap) - nextAdmissionSpent;
    const nextSessionSpend = BigInt(session.actual_spend) + spend;

    if (spend > 0n) {
      this.db
        .query(
          `UPDATE accounts SET settled_balance = ?, held_balance = ?, updated_at_ms = ? WHERE owner_pubkey = ?`,
        )
        .run(nextSettled.toString(), nextAccountHeld.toString(), input.now, input.ownerPubkey);
      this.db
        .query(
          `UPDATE admissions SET held_amount = ?, spent_amount = ?, updated_at_ms = ?
           WHERE admission_reference = ? AND owner_pubkey = ?`,
        )
        .run(
          nextAdmissionHeld.toString(),
          nextAdmissionSpent.toString(),
          input.now,
          input.admissionReference,
          input.ownerPubkey,
        );
      this.appendLedgerEntry({
        ownerPubkey: input.ownerPubkey,
        sessionId: input.sessionId,
        actionId: input.actionId,
        operationId: input.operationId,
        kind: 'debit',
        amount: -spend,
        settledAvailable: nextAccountAvailable,
        held: nextAccountHeld,
        sessionSpend: nextSessionSpend,
      });
    }

    // Never erase a prior verified artifact! Retain verified state if a good version exists.
    const nextSessionState = session.latest_artifact_id ? 'verified' : 'failed';
    const nextSessionProgress = session.latest_artifact_id ? 'verified' : 'failed';
    const failedValidationOpId =
      input.code === 'WORKER_OR_ARTIFACT_FAILED' ? input.operationId : null;

    this.db
      .query(
        `UPDATE sessions
         SET state = ?, progress = ?, actual_spend = ?,
             failed_validation_operation_id = COALESCE(?, failed_validation_operation_id),
             updated_at_ms = ?
         WHERE session_id = ? AND owner_pubkey = ?`,
      )
      .run(
        nextSessionState,
        nextSessionProgress,
        nextSessionSpend.toString(),
        failedValidationOpId,
        input.now,
        input.sessionId,
        input.ownerPubkey,
      );
    this.db
      .query(
        `UPDATE session_actions
         SET state = 'failed', confirmed_spend = ?, usage_json = ?, lines_json = ?,
             diagnostic_code = 'action_failed', duration_ms = ?, completed_at_ms = ?
         WHERE action_id = ? AND owner_pubkey = ?`,
      )
      .run(
        spend.toString(),
        input.usage ? JSON.stringify(input.usage) : null,
        input.lines ? JSON.stringify(input.lines) : null,
        Math.max(1, Math.round(input.durationMs)),
        input.now,
        input.actionId,
        input.ownerPubkey,
      );
    this.db
      .query(
        `INSERT OR REPLACE INTO operation_diagnostics
         (operation_id, owner_pubkey, session_id, category, code, stage, message, retryable, recorded_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.operationId,
        input.ownerPubkey,
        input.sessionId,
        input.category,
        input.code,
        input.stage.slice(0, 64),
        redactDiagnosticMessage(input.diagnosticMessage),
        input.retryable ? 1 : 0,
        input.now,
      );
    if (input.checkpointIdToFail) {
      this.db
        .query(
          `UPDATE checkpoints SET state = 'failed', updated_at_ms = ? WHERE checkpoint_id = ? AND owner_pubkey = ?`,
        )
        .run(input.now, input.checkpointIdToFail, input.ownerPubkey);
    }

    const result: SessionActionResult = {
      status: 'failed',
      code: input.code,
      accountId: acct.accountId,
      sessionId: input.sessionId,
      sessionVersion: session.version,
      artifactVersion: session.latest_artifact_version,
      confirmedSpend: spend.toString(),
      remainingCap: nextRemainingCap.toString(),
      remainingBalance: nextAccountAvailable.toString(),
      nextAction: 'revise_session',
      operationId: input.operationId,
    };
    this.saveIdempotency(
      input.ownerPubkey,
      input.toolName,
      input.idempotencyKey,
      input.requestHash,
      'completed',
      result,
    );
    return result;
  }

  markActionUsageUnknownAtomic(input: {
    ownerPubkey: string;
    toolName: 'start_session' | 'revise_session' | 'resume_session';
    idempotencyKey: string;
    requestHash: string;
    sessionId: string;
    actionId: string;
    operationId: string;
    category: 'timeout' | 'connection_failure' | 'local_recording_failure';
    stage: string;
    diagnosticMessage: string;
  }): SessionActionResult {
    assertPubkey(input.ownerPubkey);
    const now = this.now();
    const tx = this.db.transaction((): SessionActionResult => {
      const acct = this.ensureAccount(input.ownerPubkey);
      const evidenceId = `diag:${input.operationId}`;
      this.db
        .query(
          `UPDATE session_actions
           SET state = 'usage_unknown', reconciliation_state = 'pending',
               reconciliation_evidence_id = ?, diagnostic_code = 'usage_unknown', completed_at_ms = ?
           WHERE action_id = ? AND owner_pubkey = ?`,
        )
        .run(evidenceId, now, input.actionId, input.ownerPubkey);
      this.db
        .query(
          `UPDATE sessions
           SET state = 'usage_unknown', progress = 'reconciliation_required', updated_at_ms = ?
           WHERE session_id = ? AND owner_pubkey = ?`,
        )
        .run(now, input.sessionId, input.ownerPubkey);
      this.db
        .query(
          `INSERT OR REPLACE INTO operation_diagnostics
           (operation_id, owner_pubkey, session_id, category, code, stage, message, retryable, recorded_at_ms)
           VALUES (?, ?, ?, ?, 'USAGE_UNKNOWN', ?, ?, 0, ?)`,
        )
        .run(
          input.operationId,
          input.ownerPubkey,
          input.sessionId,
          input.category,
          input.stage.slice(0, 64),
          redactDiagnosticMessage(input.diagnosticMessage),
          now,
        );
      const res: SessionActionResult = {
        status: 'usage_unknown',
        code: 'USAGE_UNKNOWN',
        accountId: acct.accountId,
        sessionId: input.sessionId,
        nextAction: 'billing_reconciliation',
        operationId: input.operationId,
      };
      this.saveIdempotency(
        input.ownerPubkey,
        input.toolName,
        input.idempotencyKey,
        input.requestHash,
        'completed',
        res,
      );
      return res;
    });
    return tx();
  }

  markActionBillingInvariantFailedAtomic(input: {
    ownerPubkey: string;
    toolName: 'start_session' | 'revise_session' | 'resume_session';
    idempotencyKey: string;
    requestHash: string;
    sessionId: string;
    actionId: string;
    operationId: string;
    code: string;
    diagnosticMessage: string;
  }): SessionActionResult {
    assertPubkey(input.ownerPubkey);
    const now = this.now();
    const tx = this.db.transaction(() => {
      const acct = this.ensureAccount(input.ownerPubkey);
      return this.recordBillingInvariantViolationInner({
        ownerPubkey: input.ownerPubkey,
        toolName: input.toolName,
        idempotencyKey: input.idempotencyKey,
        requestHash: input.requestHash,
        accountId: acct.accountId,
        sessionId: input.sessionId,
        actionId: input.actionId,
        operationId: input.operationId,
        code: input.code,
        message: input.diagnosticMessage,
        now,
      });
    });
    return tx();
  }

  private recordBillingInvariantViolationInner(input: {
    ownerPubkey: string;
    toolName: 'start_session' | 'revise_session' | 'resume_session';
    idempotencyKey: string;
    requestHash: string;
    accountId: string;
    sessionId: string;
    actionId: string;
    operationId: string;
    code: string;
    message: string;
    now: number;
  }): SessionActionResult {
    const evidenceId = `diag:${input.operationId}`;
    this.db
      .query(
        `UPDATE session_actions
         SET state = 'billing_invariant_failed', reconciliation_state = 'pending',
             reconciliation_evidence_id = ?, diagnostic_code = 'billing_invariant_failed', completed_at_ms = ?
         WHERE action_id = ? AND owner_pubkey = ?`,
      )
      .run(evidenceId, input.now, input.actionId, input.ownerPubkey);
    this.db
      .query(
        `UPDATE sessions
         SET state = 'billing_invariant_failed', progress = 'reconciliation_required', updated_at_ms = ?
         WHERE session_id = ? AND owner_pubkey = ?`,
      )
      .run(input.now, input.sessionId, input.ownerPubkey);
    this.db
      .query(
        `INSERT OR REPLACE INTO operation_diagnostics
         (operation_id, owner_pubkey, session_id, category, code, stage, message, retryable, recorded_at_ms)
         VALUES (?, ?, ?, 'billing_invariant', ?, 'ledger', ?, 0, ?)`,
      )
      .run(
        input.operationId,
        input.ownerPubkey,
        input.sessionId,
        input.code.slice(0, 128),
        redactDiagnosticMessage(input.message),
        input.now,
      );
    const res: SessionActionResult = {
      status: 'billing_invariant_failed',
      code: input.code,
      accountId: input.accountId,
      sessionId: input.sessionId,
      nextAction: 'billing_reconciliation',
      operationId: input.operationId,
    };
    this.saveIdempotency(
      input.ownerPubkey,
      input.toolName,
      input.idempotencyKey,
      input.requestHash,
      'completed',
      res,
    );
    return res;
  }

  // -------------------------------------------------------------------------
  // Checkpoints & resume_session
  // -------------------------------------------------------------------------

  getPendingActionStatus(ownerPubkey: string, checkpointId: string): PendingActionStatusResult {
    assertPubkey(ownerPubkey);
    const row = this.db
      .query(
        `SELECT checkpoint_id, reference, fingerprint, maximum, version, state, expires_at_ms
         FROM checkpoints WHERE checkpoint_id = ? AND owner_pubkey = ?`,
      )
      .get(checkpointId, ownerPubkey) as
      | {
          checkpoint_id: string;
          reference: string;
          fingerprint: string;
          maximum: string;
          version: number;
          state: string;
          expires_at_ms: number;
        }
      | null;
    if (!row) return { status: 'not_found_or_denied' };
    if (row.state === 'saved') {
      const acct = this.ensureAccount(ownerPubkey);
      const maxSat = BigInt(row.maximum);
      const shortfall = acct.availableBalance >= maxSat ? 0n : maxSat - acct.availableBalance;
      return {
        status: 'saved',
        checkpointId: row.checkpoint_id,
        reference: row.reference,
        fingerprint: row.fingerprint,
        maximum: row.maximum,
        shortfall: shortfall.toString(),
        version: 1,
        expiresAtMs: row.expires_at_ms,
        nextAction: 'funded_admission',
      };
    }
    const mappedState =
      row.state === 'completed' || row.state === 'restored'
        ? 'completed'
        : row.state === 'failed'
          ? 'failed'
          : 'bound';
    const nextAction =
      mappedState === 'completed'
        ? 'revise_session'
        : mappedState === 'failed'
          ? 'retry_resume'
          : 'wait_for_current_action';
    return {
      status: mappedState,
      checkpointId: row.checkpoint_id,
      reference: row.reference,
      fingerprint: row.fingerprint,
      maximum: row.maximum,
      version: 1,
      expiresAtMs: row.expires_at_ms,
      nextAction,
    };
  }

  prepareResumeAtomic(input: {
    ownerPubkey: string;
    args: ResumeSessionInput;
    requestHash: string;
    currentRuntimeVariant: string;
    profileId: string;
    priceCardId: string;
    provider: string;
    model: string;
  }): ResumePreparationOutcome {
    assertPubkey(input.ownerPubkey);
    const now = this.now();
    const tx = this.db.transaction((): ResumePreparationOutcome => {
      const idem = this.checkIdempotency(
        input.ownerPubkey,
        'resume_session',
        input.args.idempotencyKey,
        input.requestHash,
      );
      if (idem.kind === 'conflict') {
        return { kind: 'denied', response: { status: 'denied', code: 'RESUME_STALE_OR_CONFLICTING' } };
      }
      if (idem.kind === 'replay' && idem.response) {
        return { kind: 'replay', response: idem.response as ResumeSessionResult | SessionActionResult };
      }

      const cp = this.db
        .query(
          `SELECT checkpoint_id, session_id, kind, version, reference, fingerprint,
                  payload_json, maximum, state, runtime_variant, expires_at_ms
           FROM checkpoints WHERE checkpoint_id = ? AND owner_pubkey = ?`,
        )
        .get(input.args.checkpointId, input.ownerPubkey) as
        | {
            checkpoint_id: string;
            session_id: string | null;
            kind: 'start_session' | 'revise_session' | 'repair';
            version: number;
            reference: string;
            fingerprint: string;
            payload_json: string;
            maximum: string;
            state: string;
            runtime_variant: string;
            expires_at_ms: number;
          }
        | null;
      if (!cp) {
        return {
          kind: 'denied',
          response: { status: 'denied', code: 'RESUME_CHECKPOINT_NOT_FOUND_OR_DENIED' },
        };
      }
      if (cp.runtime_variant !== input.currentRuntimeVariant) {
        return { kind: 'denied', response: { status: 'denied', code: 'RESUME_COMPATIBILITY_DENIED' } };
      }
      if (cp.expires_at_ms <= now || cp.state === 'completed' || cp.state === 'restored') {
        return { kind: 'denied', response: { status: 'denied', code: 'RESUME_STALE_OR_CONFLICTING' } };
      }
      if (
        cp.reference !== input.args.pendingAction.reference ||
        cp.fingerprint !== input.args.pendingAction.fingerprint ||
        cp.kind !== input.args.pendingAction.kind ||
        cp.maximum !== input.args.pendingAction.maximum
      ) {
        return {
          kind: 'denied',
          response: { status: 'denied', code: 'RESUME_PENDING_ACTION_MISMATCH' },
        };
      }

      const payload = JSON.parse(cp.payload_json) as Record<string, unknown>;
      const maxSat = BigInt(cp.maximum);
      const acct = this.ensureAccount(input.ownerPubkey);

      // Variant B: Pre-admission pending_action resume (creates session & runs saved start_session)
      const args = input.args;
      if ('kind' in args) {
        if (cp.session_id !== null || cp.state !== 'saved') {
          return { kind: 'denied', response: { status: 'denied', code: 'RESUME_STALE_OR_CONFLICTING' } };
        }
        const admission = this.db
          .query(
            `SELECT approved_cap, held_amount, spent_amount, state, session_id
             FROM admissions WHERE admission_reference = ? AND owner_pubkey = ?`,
          )
          .get(args.admissionReference, input.ownerPubkey) as
          | {
              approved_cap: string;
              held_amount: string;
              spent_amount: string;
              state: string;
              session_id: string | null;
            }
          | null;
        if (!admission || admission.state !== 'active' || admission.session_id !== null) {
          return {
            kind: 'denied',
            response: { status: 'denied', code: 'RESUME_CAP_APPROVAL_REQUIRED' },
          };
        }
        const remainingCap = BigInt(admission.approved_cap) - BigInt(admission.spent_amount);
        if (remainingCap < maxSat) {
          return { kind: 'denied', response: { status: 'denied', code: 'RESUME_CAP_INSUFFICIENT' } };
        }
        if (BigInt(admission.held_amount) < maxSat) {
          return {
            kind: 'denied',
            response: { status: 'denied', code: 'RESUME_BALANCE_INSUFFICIENT' },
          };
        }

        const idea = String(payload.idea ?? '');
        const remixReference = typeof payload.remixReference === 'string' ? payload.remixReference : null;
        let remixHtmlBytes: Uint8Array | null = null;
        if (remixReference) {
          const remix = this.db
            .query(`SELECT html_bytes FROM remix_imports WHERE remix_reference = ? AND owner_pubkey = ?`)
            .get(remixReference, input.ownerPubkey) as { html_bytes: Uint8Array | null } | null;
          if (remix?.html_bytes) remixHtmlBytes = new Uint8Array(remix.html_bytes);
        }

        const sessionId = `ses:${crypto.randomUUID()}`;
        const actionId = `act:${crypto.randomUUID()}`;
        const operationId = `op:${crypto.randomUUID()}`;
        this.db
          .query(
            `INSERT INTO sessions
             (session_id, owner_pubkey, admission_reference, title, version, state, progress, maximum,
              actual_spend, latest_artifact_id, latest_artifact_version, failed_validation_operation_id,
              remix_reference, runtime_variant, created_at_ms, updated_at_ms)
             VALUES (?, ?, ?, ?, 0, 'active', 'running', ?, '0', NULL, 0, NULL, ?, ?, ?, ?)`,
          )
          .run(
            sessionId,
            input.ownerPubkey,
            args.admissionReference,
            deriveTitleFromIdea(idea),
            admission.approved_cap,
            remixReference,
            input.currentRuntimeVariant,
            now,
            now,
          );
        this.db
          .query(`UPDATE admissions SET session_id = ?, updated_at_ms = ? WHERE admission_reference = ?`)
          .run(sessionId, now, args.admissionReference);
        this.db
          .query(`UPDATE checkpoints SET state = 'bound', session_id = ?, updated_at_ms = ? WHERE checkpoint_id = ?`)
          .run(sessionId, now, cp.checkpoint_id);
        this.db
          .query(
            `INSERT INTO session_actions
             (action_id, operation_id, session_id, owner_pubkey, idempotency_key, tool_name, checkpoint_id, resume_mode,
              ordinal, kind, prompt, state, expected_version, result_version, maximum, confirmed_spend,
              usage_json, lines_json, profile_id, price_card_id, provider, model, reconciliation_state,
              reconciliation_evidence_id, diagnostic_code, duration_ms, created_at_ms, completed_at_ms)
             VALUES (?, ?, ?, ?, ?, 'resume_session', ?, 'pending_action', 1, 'create', ?, 'dispatching', 0, NULL, ?, NULL,
                     NULL, NULL, ?, ?, ?, ?, 'not_required', NULL, 'none', NULL, ?, NULL)`,
          )
          .run(
            actionId,
            operationId,
            sessionId,
            input.ownerPubkey,
            args.idempotencyKey,
            cp.checkpoint_id,
            idea.slice(0, 512),
            cp.maximum,
            input.profileId,
            input.priceCardId,
            input.provider,
            input.model,
            now,
          );
        this.appendLedgerEntry({
          ownerPubkey: input.ownerPubkey,
          sessionId,
          actionId,
          operationId,
          kind: 'action_reservation',
          amount: maxSat,
          settledAvailable: acct.availableBalance,
          held: acct.heldBalance,
          sessionSpend: 0n,
        });
        this.saveIdempotency(
          input.ownerPubkey,
          'resume_session',
          args.idempotencyKey,
          input.requestHash,
          'pending',
          null,
        );
        return {
          kind: 'ready_pending_start',
          checkpointId: cp.checkpoint_id,
          pendingActionReference: cp.reference,
          prompt: idea,
          actionKind: 'start_session',
          remixReference,
          prepared: {
            kind: 'ready',
            sessionId,
            actionId,
            operationId,
            accountId: acct.accountId,
            admissionReference: args.admissionReference,
            expectedVersion: 0,
            maximum: cp.maximum,
            remixHtmlBytes,
            currentArtifact: null,
          },
        };
      }

      // Variant A: Session checkpoint resume (requires needs_top_up checkpoint, non-fenced session, capApprovalReference & matching session version)
      if (!cp.session_id || cp.session_id !== args.sessionId) {
        return {
          kind: 'denied',
          response: { status: 'denied', code: 'RESUME_CHECKPOINT_NOT_FOUND_OR_DENIED' },
        };
      }
      if (cp.state !== 'needs_top_up') {
        return { kind: 'denied', response: { status: 'denied', code: 'RESUME_STALE_OR_CONFLICTING' } };
      }
      const session = this.db
        .query(
          `SELECT session_id, admission_reference, version, state, actual_spend, latest_artifact_id
           FROM sessions WHERE session_id = ? AND owner_pubkey = ?`,
        )
        .get(args.sessionId, input.ownerPubkey) as
        | {
            session_id: string;
            admission_reference: string;
            version: number;
            state: string;
            actual_spend: string;
            latest_artifact_id: string | null;
          }
        | null;
      if (!session) {
        return {
          kind: 'denied',
          response: { status: 'denied', code: 'RESUME_CHECKPOINT_NOT_FOUND_OR_DENIED' },
        };
      }
      if (
        session.state === 'active' ||
        session.state === 'usage_unknown' ||
        session.state === 'billing_invariant_failed' ||
        session.state === 'expired'
      ) {
        return { kind: 'denied', response: { status: 'denied', code: 'RESUME_STALE_OR_CONFLICTING' } };
      }
      if (session.version !== args.expectedSessionVersion) {
        return { kind: 'denied', response: { status: 'denied', code: 'RESUME_STALE_OR_CONFLICTING' } };
      }

      const approval = this.db
        .query(
          `SELECT admission_reference FROM cap_approvals
           WHERE approval_reference = ? AND owner_pubkey = ? AND session_id = ?`,
        )
        .get(args.capApprovalReference, input.ownerPubkey, session.session_id) as
        | { admission_reference: string }
        | null;
      if (!approval) {
        return { kind: 'denied', response: { status: 'denied', code: 'RESUME_CAP_APPROVAL_REQUIRED' } };
      }

      const admission = this.db
        .query(
          `SELECT approved_cap, held_amount, spent_amount, state
           FROM admissions WHERE admission_reference = ? AND owner_pubkey = ?`,
        )
        .get(approval.admission_reference, input.ownerPubkey) as
        | { approved_cap: string; held_amount: string; spent_amount: string; state: string }
        | null;
      if (!admission || admission.state !== 'active') {
        return { kind: 'denied', response: { status: 'denied', code: 'RESUME_CAP_APPROVAL_REQUIRED' } };
      }
      const remainingCap = BigInt(admission.approved_cap) - BigInt(admission.spent_amount);
      if (remainingCap < maxSat) {
        return { kind: 'denied', response: { status: 'denied', code: 'RESUME_CAP_INSUFFICIENT' } };
      }
      if (BigInt(admission.held_amount) < maxSat) {
        return { kind: 'denied', response: { status: 'denied', code: 'RESUME_BALANCE_INSUFFICIENT' } };
      }

      let currentArtifact: VerifiedArtifactRecord | null = null;
      if (session.latest_artifact_id) {
        const verified = this.getVerifiedArtifactForOwner(
          input.ownerPubkey,
          session.session_id,
          session.latest_artifact_id,
        );
        if (verified.ok) currentArtifact = verified.artifact;
      }

      const ordinalRow = this.db
        .query(`SELECT COALESCE(MAX(ordinal), 0) AS max_ord FROM session_actions WHERE session_id = ?`)
        .get(session.session_id) as { max_ord: number };
      const ordinal = ordinalRow.max_ord + 1;
      const actionId = `act:${crypto.randomUUID()}`;
      const operationId = `op:${crypto.randomUUID()}`;
      const prompt = String(payload.revision ?? payload.idea ?? '');
      const actionType = cp.kind === 'start_session' ? 'create' : 'revise';

      this.db
        .query(`UPDATE sessions SET state = 'active', progress = 'running', updated_at_ms = ? WHERE session_id = ?`)
        .run(now, session.session_id);
      this.db
        .query(`UPDATE checkpoints SET state = 'bound', updated_at_ms = ? WHERE checkpoint_id = ?`)
        .run(now, cp.checkpoint_id);
      this.db
        .query(
          `INSERT INTO session_actions
           (action_id, operation_id, session_id, owner_pubkey, idempotency_key, tool_name, checkpoint_id, resume_mode,
            ordinal, kind, prompt, state, expected_version, result_version, maximum, confirmed_spend,
            usage_json, lines_json, profile_id, price_card_id, provider, model, reconciliation_state,
            reconciliation_evidence_id, diagnostic_code, duration_ms, created_at_ms, completed_at_ms)
           VALUES (?, ?, ?, ?, ?, 'resume_session', ?, 'session_checkpoint', ?, ?, ?, 'dispatching', ?, NULL, ?, NULL,
                   NULL, NULL, ?, ?, ?, ?, 'not_required', NULL, 'none', NULL, ?, NULL)`,
        )
        .run(
          actionId,
          operationId,
          session.session_id,
          input.ownerPubkey,
          input.args.idempotencyKey,
          cp.checkpoint_id,
          ordinal,
          actionType,
          prompt.slice(0, 512),
          session.version,
          cp.maximum,
          input.profileId,
          input.priceCardId,
          input.provider,
          input.model,
          now,
        );
      this.appendLedgerEntry({
        ownerPubkey: input.ownerPubkey,
        sessionId: session.session_id,
        actionId,
        operationId,
        kind: 'action_reservation',
        amount: maxSat,
        settledAvailable: acct.availableBalance,
        held: acct.heldBalance,
        sessionSpend: BigInt(session.actual_spend),
      });
      this.saveIdempotency(
        input.ownerPubkey,
        'resume_session',
        input.args.idempotencyKey,
        input.requestHash,
        'pending',
        null,
      );

      let remixHtmlBytes: Uint8Array | null = null;
      const remixReference = typeof payload.remixReference === 'string' ? payload.remixReference : null;
      if (remixReference) {
        const remix = this.db
          .query(`SELECT html_bytes FROM remix_imports WHERE remix_reference = ? AND owner_pubkey = ?`)
          .get(remixReference, input.ownerPubkey) as { html_bytes: Uint8Array | null } | null;
        if (remix?.html_bytes) remixHtmlBytes = new Uint8Array(remix.html_bytes);
      }

      return {
        kind: 'ready_session_checkpoint',
        checkpointId: cp.checkpoint_id,
        pendingActionReference: cp.reference,
        prompt,
        actionKind: cp.kind,
        remixReference,
        repairOperationId:
          typeof payload.repairOperationId === 'string' ? payload.repairOperationId : null,
        prepared: {
          kind: 'ready',
          sessionId: session.session_id,
          actionId,
          operationId,
          accountId: acct.accountId,
          admissionReference: approval.admission_reference,
          expectedVersion: session.version,
          maximum: cp.maximum,
          remixHtmlBytes,
          currentArtifact,
        },
      };
    });
    return tx();
  }

  // -------------------------------------------------------------------------
  // Session Status, Projects, Costs, Restore & Historical Estimates
  // -------------------------------------------------------------------------

  getSessionStatus(
    ownerPubkey: string,
    sessionId: string,
    billing?: { limit?: number; cursor?: string },
  ): SessionStatusResult {
    assertPubkey(ownerPubkey);
    const session = this.db
      .query(
        `SELECT session_id, admission_reference, version, state, progress, maximum, actual_spend,
                latest_artifact_id, latest_artifact_version, failed_validation_operation_id
         FROM sessions WHERE session_id = ? AND owner_pubkey = ?`,
      )
      .get(sessionId, ownerPubkey) as
      | {
          session_id: string;
          admission_reference: string;
          version: number;
          state:
            | 'prepared'
            | 'active'
            | 'failed'
            | 'usage_unknown'
            | 'billing_invariant_failed'
            | 'verified'
            | 'needs_top_up'
            | 'expired';
          progress:
            | 'waiting_for_dispatch'
            | 'waiting_for_funding'
            | 'running'
            | 'verified'
            | 'failed'
            | 'reconciliation_required';
          maximum: string;
          actual_spend: string;
          latest_artifact_id: string | null;
          latest_artifact_version: number;
          failed_validation_operation_id: string | null;
        }
      | null;
    if (!session) return { status: 'not_found_or_denied' };

    const limit = billing?.limit ?? 20;
    let afterSeq = 0;
    if (billing?.cursor) {
      const m = /^seq:(\d+)$/.exec(billing.cursor);
      if (!m) return { status: 'invalid_cursor' };
      afterSeq = Number(m[1]);
      if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) return { status: 'invalid_cursor' };
    }

    const acct = this.ensureAccount(ownerPubkey);
    const admission = this.db
      .query(
        `SELECT approved_cap, spent_amount FROM admissions
         WHERE admission_reference = ? AND owner_pubkey = ?`,
      )
      .get(session.admission_reference, ownerPubkey) as { approved_cap: string; spent_amount: string } | null;
    const remainingCap = admission
      ? BigInt(admission.approved_cap) - BigInt(admission.spent_amount)
      : 0n;

    const verifiedArtifacts = (
      this.db
        .query(
          `SELECT artifact_id, artifact_version FROM artifacts
           WHERE session_id = ? AND owner_pubkey = ?
           ORDER BY artifact_version ASC`,
        )
        .all(sessionId, ownerPubkey) as Array<{ artifact_id: string; artifact_version: number }>
    ).map((a) => ({ id: a.artifact_id, version: a.artifact_version }));

    const timeline = (
      this.db
        .query(`SELECT stage, at_iso, detail FROM session_timeline WHERE session_id = ? ORDER BY id ASC`)
        .all(sessionId) as Array<{
        stage:
          | 'source_recorded'
          | 'provider_recorded'
          | 'worker_completed'
          | 'artifact_verified'
          | 'ledger_settled';
        at_iso: string;
        detail: string;
      }>
    ).map((t) => ({ stage: t.stage, at: t.at_iso, detail: t.detail }));

    const latestActionRow = this.db
      .query(
        `SELECT action_id, operation_id, state, maximum, price_card_id, profile_id,
                reconciliation_state, reconciliation_evidence_id, diagnostic_code
         FROM session_actions WHERE session_id = ? AND owner_pubkey = ?
         ORDER BY ordinal DESC LIMIT 1`,
      )
      .get(sessionId, ownerPubkey) as
      | {
          action_id: string;
          operation_id: string;
          state:
            | 'prepared'
            | 'dispatching'
            | 'usage_unknown'
            | 'completed'
            | 'failed'
            | 'billing_invariant_failed';
          maximum: string;
          price_card_id: string;
          profile_id: string;
          reconciliation_state: 'not_required' | 'pending' | 'claimed';
          reconciliation_evidence_id: string | null;
          diagnostic_code:
            | 'none'
            | 'action_failed'
            | 'usage_unknown'
            | 'billing_invariant_failed';
        }
      | null;

    const latestCheckpoint = this.db
      .query(
        `SELECT checkpoint_id, kind, reference, fingerprint, maximum, state, expires_at_ms
         FROM checkpoints WHERE session_id = ? AND owner_pubkey = ?
         ORDER BY created_at_ms DESC LIMIT 1`,
      )
      .get(sessionId, ownerPubkey) as
      | {
          checkpoint_id: string;
          kind: 'start_session' | 'revise_session' | 'repair';
          reference: string;
          fingerprint: string;
          maximum: string;
          state: string;
          expires_at_ms: number;
        }
      | null;

    let continuation: Extract<SessionStatusResult, { status: 'ok' }>['session']['continuation'] = null;
    if (latestCheckpoint && session.state === 'needs_top_up') {
      const maxSat = BigInt(latestCheckpoint.maximum);
      const capDeficit = maxSat > remainingCap ? maxSat - remainingCap : 0n;
      const reqFunding = acct.availableBalance >= capDeficit ? 0n : capDeficit - acct.availableBalance;
      const nextRequiredAction: 'top_up' | 'approve_cap' | 'top_up_and_approve_cap' =
        reqFunding > 0n && capDeficit > 0n
          ? 'top_up_and_approve_cap'
          : reqFunding > 0n
            ? 'top_up'
            : 'approve_cap';
      if (latestCheckpoint.expires_at_ms <= this.now()) {
        continuation = {
          status: 'expired',
          checkpoint: { reference: latestCheckpoint.checkpoint_id },
          retentionDeadlineMs: latestCheckpoint.expires_at_ms,
          deletionState: 'scheduled',
          nextRequiredAction: 'none',
        };
      } else if (capDeficit === 0n && reqFunding === 0n) {
        continuation = {
          status: 'resume_required',
          checkpoint: { reference: latestCheckpoint.checkpoint_id },
          nextRequiredAction: 'resume_session',
        };
      } else {
        continuation = {
          status: 'needs_top_up',
          pendingAction: {
            reference: latestCheckpoint.reference,
            fingerprint: latestCheckpoint.fingerprint,
            kind: latestCheckpoint.kind,
          },
          actionMaximum: latestCheckpoint.maximum,
          requiredAdditionalFunding: reqFunding.toString(),
          requiredCapApproval: capDeficit.toString(),
          settledBalance: acct.settledBalance.toString(),
          availableBalance: acct.availableBalance.toString(),
          remainingCap: remainingCap.toString(),
          graceDeadlineMs: latestCheckpoint.expires_at_ms,
          checkpoint: { state: 'live_worker', reference: latestCheckpoint.checkpoint_id },
          nextRequiredAction,
        };
      }
    }

    let nextAction: Extract<SessionStatusResult, { status: 'ok' }>['session']['nextAction'] = 'revise_session';
    if (session.state === 'usage_unknown' || session.state === 'billing_invariant_failed') {
      nextAction = 'billing_reconciliation';
    } else if (session.state === 'active') {
      nextAction = 'wait_for_current_action';
    } else if (session.state === 'needs_top_up' && continuation) {
      nextAction = continuation.nextRequiredAction;
    } else if (session.state === 'expired') {
      nextAction = 'none';
    }

    const ledgerRows = this.db
      .query(
        `SELECT sequence, entry_id, session_id, action_id, operation_id, kind, unit, amount,
                settled_available, held, session_spend
         FROM ledger_entries
         WHERE session_id = ? AND owner_pubkey = ? AND sequence > ?
         ORDER BY sequence ASC
         LIMIT ?`,
      )
      .all(sessionId, ownerPubkey, afterSeq, limit + 1) as Array<{
      sequence: number;
      entry_id: string;
      session_id: string | null;
      action_id: string | null;
      operation_id: string | null;
      kind:
        | 'credit'
        | 'cap_hold'
        | 'action_reservation'
        | 'receipt'
        | 'debit'
        | 'release'
        | 'reconciliation';
      unit: 'sat';
      amount: string;
      settled_available: string;
      held: string;
      session_spend: string;
    }>;
    const hasMore = ledgerRows.length > limit;
    const pageRows = hasMore ? ledgerRows.slice(0, limit) : ledgerRows;
    const nextCursor = hasMore ? `seq:${pageRows[pageRows.length - 1].sequence}` : null;

    return {
      status: 'ok',
      session: {
        id: session.session_id,
        version: session.version,
        state: session.state,
        progress: session.progress,
        maximum: session.maximum,
        actualSpend: session.actual_spend,
        remainingBalance: acct.availableBalance.toString(),
        remainingCap: remainingCap.toString(),
        ...(session.failed_validation_operation_id
          ? { failedValidationOperationId: session.failed_validation_operation_id }
          : {}),
        latestVerifiedArtifact: session.latest_artifact_id
          ? { id: session.latest_artifact_id, version: session.latest_artifact_version }
          : null,
        verifiedArtifacts,
        timeline,
        nextAction,
        continuation,
      },
      action: latestActionRow
        ? {
            id: latestActionRow.action_id,
            operationId: latestActionRow.operation_id,
            state: latestActionRow.state,
            authorization: {
              reference: session.admission_reference,
              maximum: latestActionRow.maximum,
            },
            price: {
              cardId: latestActionRow.price_card_id,
              profileId: latestActionRow.profile_id,
            },
            reconciliation: {
              state: latestActionRow.reconciliation_state,
              evidenceId: latestActionRow.reconciliation_evidence_id,
            },
            diagnostic: {
              code: latestActionRow.diagnostic_code,
              evidenceId:
                latestActionRow.diagnostic_code === 'none'
                  ? null
                  : `diag:${latestActionRow.operation_id}`,
            },
          }
        : null,
      billing: {
        items: pageRows.map((r) => ({
          id: r.entry_id,
          sequence: String(r.sequence),
          ...(r.session_id ? { sessionId: r.session_id } : {}),
          ...(r.action_id ? { actionId: r.action_id } : {}),
          ...(r.operation_id ? { operationId: r.operation_id } : {}),
          kind: r.kind,
          unit: r.unit,
          amount: r.amount,
          settledAvailable: r.settled_available,
          held: r.held,
          sessionSpend: r.session_spend,
        })),
        nextCursor,
      },
    };
  }

  private buildProjectSummary(
    ownerPubkey: string,
    row: {
      session_id: string;
      title: string;
      version: number;
      state: string;
      latest_artifact_id: string | null;
      latest_artifact_version: number;
      actual_spend: string;
      created_at_ms: number;
      updated_at_ms: number;
    },
    unit: 'sat' | 'test_sat',
  ): ProjectSummary {
    const counts = this.db
      .query(
        `SELECT COUNT(*) AS total_req,
                SUM(CASE WHEN confirmed_spend IS NULL THEN 1 ELSE 0 END) AS pending_req
         FROM session_actions WHERE session_id = ? AND owner_pubkey = ?`,
      )
      .get(row.session_id, ownerPubkey) as { total_req: number; pending_req: number | null };
    const pub = this.db
      .query(
        `SELECT intent_id, state, owner_event_id, artifact_id
         FROM publication_intents WHERE session_id = ? AND owner_pubkey = ?
         ORDER BY updated_at_ms DESC LIMIT 1`,
      )
      .get(row.session_id, ownerPubkey) as
      | { intent_id: string; state: string; owner_event_id: string | null; artifact_id: string }
      | null;

    let stage: ProjectSummary['stage'] = 'pending';
    if (pub?.state === 'complete') stage = 'published';
    else if (row.state === 'verified') stage = 'verified';
    else if (row.state === 'active') stage = 'active';
    else if (row.state === 'failed') stage = 'failed';
    else if (row.state === 'usage_unknown' || row.state === 'billing_invariant_failed') stage = 'unconfirmed';
    else if (row.state === 'expired') stage = 'expired';
    else stage = 'pending';

    return {
      id: row.session_id,
      sessionId: row.session_id,
      title: row.title,
      stage,
      version: row.version,
      latestArtifactId: row.latest_artifact_id,
      latestArtifactVersion: row.latest_artifact_id ? row.latest_artifact_version : null,
      spend: {
        unit,
        confirmed: row.actual_spend,
        pending: counts.pending_req ?? 0,
        requests: counts.total_req,
      },
      publication: pub
        ? {
            intentId: pub.intent_id,
            state: pub.state,
            ownerEventId: pub.owner_event_id,
          }
        : null,
      unpublishedChanges:
        Boolean(row.latest_artifact_id) &&
        (!pub || pub.state !== 'complete' || pub.artifact_id !== row.latest_artifact_id),
      createdAt: isoUtc(row.created_at_ms),
      updatedAt: isoUtc(row.updated_at_ms),
    };
  }

  listProjects(
    ownerPubkey: string,
    options: { limit?: number; after?: string; stage?: ProjectSummary['stage']; unit: 'sat' | 'test_sat' },
  ): { status: 'ok'; projects: ProjectSummary[]; nextCursor: string | null } {
    assertPubkey(ownerPubkey);
    const limit = Math.min(Math.max(options.limit ?? 20, 1), 50);
    const rows = this.db
      .query(
        `SELECT session_id, title, version, state, latest_artifact_id, latest_artifact_version,
                actual_spend, created_at_ms, updated_at_ms
         FROM sessions WHERE owner_pubkey = ?
         ORDER BY updated_at_ms DESC, session_id DESC`,
      )
      .all(ownerPubkey) as Array<{
      session_id: string;
      title: string;
      version: number;
      state: string;
      latest_artifact_id: string | null;
      latest_artifact_version: number;
      actual_spend: string;
      created_at_ms: number;
      updated_at_ms: number;
    }>;

    let summaries = rows.map((r) => this.buildProjectSummary(ownerPubkey, r, options.unit));
    if (options.stage) {
      summaries = summaries.filter((p) => p.stage === options.stage);
    }
    if (options.after) {
      const idx = summaries.findIndex((p) => p.id === options.after);
      summaries = idx >= 0 ? summaries.slice(idx + 1) : [];
    }
    const hasMore = summaries.length > limit;
    const page = hasMore ? summaries.slice(0, limit) : summaries;
    return {
      status: 'ok',
      projects: page,
      nextCursor: hasMore ? page[page.length - 1].id : null,
    };
  }

  getProject(
    ownerPubkey: string,
    id: string,
    unit: 'sat' | 'test_sat',
  ): { status: 'ok'; project: ProjectSummary } | { status: 'not_found_or_denied' } {
    assertPubkey(ownerPubkey);
    const row = this.db
      .query(
        `SELECT session_id, title, version, state, latest_artifact_id, latest_artifact_version,
                actual_spend, created_at_ms, updated_at_ms
         FROM sessions WHERE session_id = ? AND owner_pubkey = ?`,
      )
      .get(id, ownerPubkey) as
      | {
          session_id: string;
          title: string;
          version: number;
          state: string;
          latest_artifact_id: string | null;
          latest_artifact_version: number;
          actual_spend: string;
          created_at_ms: number;
          updated_at_ms: number;
        }
      | null;
    if (!row) return { status: 'not_found_or_denied' };
    return { status: 'ok', project: this.buildProjectSummary(ownerPubkey, row, unit) };
  }

  renameProject(
    ownerPubkey: string,
    id: string,
    title: string,
    unit: 'sat' | 'test_sat',
  ): { status: 'ok'; project: ProjectSummary } | { status: 'not_found_or_denied' } {
    assertPubkey(ownerPubkey);
    const cleaned = title.trim();
    if (!cleaned || cleaned.length > 120) return { status: 'not_found_or_denied' };
    const result = this.db
      .query(`UPDATE sessions SET title = ?, updated_at_ms = ? WHERE session_id = ? AND owner_pubkey = ?`)
      .run(cleaned, this.now(), id, ownerPubkey);
    if (result.changes === 0) return { status: 'not_found_or_denied' };
    return this.getProject(ownerPubkey, id, unit);
  }

  getProjectCosts(
    ownerPubkey: string,
    id: string,
    options: { limit?: number; after?: string; unit: 'sat' | 'test_sat' },
  ): { status: 'ok'; costs: ProjectCosts } | { status: 'not_found_or_denied' } {
    assertPubkey(ownerPubkey);
    const session = this.db
      .query(`SELECT session_id, actual_spend FROM sessions WHERE session_id = ? AND owner_pubkey = ?`)
      .get(id, ownerPubkey) as { session_id: string; actual_spend: string } | null;
    if (!session) return { status: 'not_found_or_denied' };

    const limit = Math.min(Math.max(options.limit ?? 20, 1), 50);
    let beforeOrdinal = Number.MAX_SAFE_INTEGER;
    if (options.after) {
      const m = /^ord:(\d+)$/.exec(options.after);
      if (!m) return { status: 'not_found_or_denied' };
      beforeOrdinal = Number(m[1]);
    }

    const totals = this.db
      .query(
        `SELECT COUNT(*) AS reqs,
                SUM(CASE WHEN confirmed_spend IS NULL THEN 1 ELSE 0 END) AS pend
         FROM session_actions WHERE session_id = ? AND owner_pubkey = ?`,
      )
      .get(id, ownerPubkey) as { reqs: number; pend: number | null };

    const rows = this.db
      .query(
        `SELECT action_id, idempotency_key, ordinal, kind, prompt, state, result_version,
                created_at_ms, confirmed_spend, maximum, lines_json
         FROM session_actions
         WHERE session_id = ? AND owner_pubkey = ? AND ordinal < ?
         ORDER BY ordinal DESC
         LIMIT ?`,
      )
      .all(id, ownerPubkey, beforeOrdinal, limit + 1) as Array<{
      action_id: string;
      idempotency_key: string;
      ordinal: number;
      kind: 'create' | 'revise';
      prompt: string | null;
      state: string;
      result_version: number | null;
      created_at_ms: number;
      confirmed_spend: string | null;
      maximum: string;
      lines_json: string | null;
    }>;

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    return {
      status: 'ok',
      costs: {
        sessionId: id,
        unit: options.unit,
        total: {
          confirmed: session.actual_spend,
          pending: totals.pend ?? 0,
          requests: totals.reqs,
        },
        requests: page.map((r) => {
          const parsedLines = r.lines_json ? (JSON.parse(r.lines_json) as CalculatedCostLine[]) : [];
          // Return usage lines ONLY when their exact BigInt sum matches the committed charge.
          const linesSum = parsedLines.reduce((acc, l) => acc + BigInt(l.charge), 0n);
          const safeLines =
            r.confirmed_spend !== null && linesSum === BigInt(r.confirmed_spend) ? parsedLines : [];
          return {
            id: r.action_id,
            requestKey: r.idempotency_key,
            number: r.ordinal,
            kind: r.kind,
            prompt: r.prompt,
            state: r.state,
            version: r.result_version,
            createdAt: isoUtc(r.created_at_ms),
            charge: r.confirmed_spend,
            maximum: r.maximum,
            lines: safeLines.map((l) => ({
              dimension: l.dimension,
              units: l.units,
              numerator: l.numerator,
              denominator: l.denominator,
              charge: l.charge,
            })),
          };
        }),
        nextCursor: hasMore ? `ord:${page[page.length - 1].ordinal}` : null,
      },
    };
  }

  restoreProjectArtifactAtomic(
    ownerPubkey: string,
    input: { id: string; artifactId: string; expectedVersion: number; idempotencyKey: string },
    requestHash: string,
  ):
    | {
        status: 'restored';
        sessionVersion: number;
        artifactVersion: number;
        artifactId: string;
        charge: '0';
      }
    | { status: 'not_found_or_denied' }
    | { status: 'denied'; code: string } {
    assertPubkey(ownerPubkey);
    const now = this.now();
    const tx = this.db.transaction(() => {
      const idem = this.checkIdempotency(
        ownerPubkey,
        'projects:restore',
        input.idempotencyKey,
        requestHash,
      );
      if (idem.kind === 'conflict') {
        return { status: 'denied' as const, code: 'IDEMPOTENCY_KEY_CONFLICT' };
      }
      if (idem.kind === 'replay' && idem.response) {
        return idem.response as {
          status: 'restored';
          sessionVersion: number;
          artifactVersion: number;
          artifactId: string;
          charge: '0';
        };
      }

      const session = this.db
        .query(`SELECT version, state FROM sessions WHERE session_id = ? AND owner_pubkey = ?`)
        .get(input.id, ownerPubkey) as { version: number; state: string } | null;
      if (!session) return { status: 'not_found_or_denied' as const };
      if (
        session.state === 'active' ||
        session.state === 'usage_unknown' ||
        session.state === 'billing_invariant_failed'
      ) {
        return { status: 'denied' as const, code: 'SESSION_NOT_REVISION_READY' };
      }
      if (session.version !== input.expectedVersion) {
        return { status: 'denied' as const, code: 'STALE_SESSION_VERSION' };
      }

      const verified = this.getVerifiedArtifactForOwner(ownerPubkey, input.id, input.artifactId);
      if (!verified.ok) return { status: 'not_found_or_denied' as const };

      const nextVersion = session.version + 1;
      this.db
        .query(
          `UPDATE sessions
           SET version = ?, latest_artifact_id = ?, latest_artifact_version = ?,
               state = 'verified', progress = 'verified', updated_at_ms = ?
           WHERE session_id = ? AND owner_pubkey = ?`,
        )
        .run(
          nextVersion,
          verified.artifact.artifactId,
          verified.artifact.artifactVersion,
          now,
          input.id,
          ownerPubkey,
        );

      const res = {
        status: 'restored' as const,
        sessionVersion: nextVersion,
        artifactVersion: verified.artifact.artifactVersion,
        artifactId: verified.artifact.artifactId,
        charge: '0' as const,
      };
      this.saveIdempotency(
        ownerPubkey,
        'projects:restore',
        input.idempotencyKey,
        requestHash,
        'completed',
        res,
      );
      return res;
    });
    return tx();
  }

  getCallerEstimates(
    ownerPubkey: string,
    profileId: string,
    priceCardId: string,
    actionCeilingSat: bigint,
    unit: 'sat' | 'test_sat',
  ): GenerationEstimates {
    assertPubkey(ownerPubkey);
    const cutoff = this.now() - 30 * 24 * 60 * 60 * 1000;
    const rows = this.db
      .query(
        `SELECT kind, confirmed_spend, duration_ms
         FROM session_actions
         WHERE owner_pubkey = ? AND state = 'completed'
           AND profile_id = ? AND price_card_id = ?
           AND reconciliation_state = 'not_required'
           AND confirmed_spend IS NOT NULL
           AND duration_ms IS NOT NULL AND duration_ms > 0 AND duration_ms <= 3600000
           AND completed_at_ms >= ?
         ORDER BY completed_at_ms DESC LIMIT 60`,
      )
      .all(ownerPubkey, profileId, priceCardId, cutoff) as Array<{
      kind: 'create' | 'revise';
      confirmed_spend: string;
      duration_ms: number;
    }>;

    const buildRange = (target: 'create' | 'revise') => {
      const exact = rows.filter((r) => r.kind === target).slice(0, 30);
      const selected = exact.length > 0 ? exact : rows.slice(0, 30);
      if (selected.length === 0) return null;
      const basis: 'create' | 'revise' | 'all' = exact.length > 0 ? target : 'all';
      const costs = selected.map((r) => BigInt(r.confirmed_spend));
      const durations = selected.map((r) => r.duration_ms);
      let minCost = costs[0];
      let maxCost = costs[0];
      for (const c of costs) {
        if (c < minCost) minCost = c;
        if (c > maxCost) maxCost = c;
      }
      const paddedLowCost = (minCost * 75n) / 100n;
      let paddedHighCost = (maxCost * 125n + 99n) / 100n;
      if (paddedHighCost > actionCeilingSat) paddedHighCost = actionCeilingSat;
      if (paddedHighCost < paddedLowCost) paddedHighCost = paddedLowCost;

      const minSec = Math.min(...durations) / 1000;
      const maxSec = Math.max(...durations) / 1000;
      const lowSec = Math.max(5, Math.floor((minSec * 0.75) / 5) * 5);
      const highSec = Math.max(lowSec + 5, Math.ceil((maxSec * 1.25) / 5) * 5);
      return {
        samples: selected.length,
        basis,
        cost: { low: paddedLowCost.toString(), high: paddedHighCost.toString() },
        seconds: { low: lowSec, high: highSec },
      };
    };

    return {
      unit,
      windowDays: 30,
      create: buildRange('create'),
      revise: buildRange('revise'),
    };
  }

  // -------------------------------------------------------------------------
  // Verified Immutable Artifacts (Preview & Publication Authority)
  // -------------------------------------------------------------------------

  getVerifiedArtifactForOwner(
    ownerPubkey: string,
    sessionId: string,
    artifactId: string,
  ):
    | { ok: true; artifact: VerifiedArtifactRecord }
    | { ok: false; reason: 'not_found_or_denied' | 'integrity_failed' } {
    assertPubkey(ownerPubkey);
    const row = this.db
      .query(
        `SELECT artifact_id, session_id, owner_pubkey, artifact_version, aggregate_sha256,
                runtime_variant, title, description, html_bytes, files_json, capabilities_json,
                capability_digest, source_json, created_at_ms
         FROM artifacts
         WHERE session_id = ? AND artifact_id = ? AND owner_pubkey = ?`,
      )
      .get(sessionId, artifactId, ownerPubkey) as
      | {
          artifact_id: string;
          session_id: string;
          owner_pubkey: string;
          artifact_version: number;
          aggregate_sha256: string;
          runtime_variant: string;
          title: string;
          description: string;
          html_bytes: Uint8Array;
          files_json: string;
          capabilities_json: string;
          capability_digest: string;
          source_json: string;
          created_at_ms: number;
        }
      | null;
    if (!row) return { ok: false, reason: 'not_found_or_denied' };

    const bytes = new Uint8Array(row.html_bytes);
    const computed = sha256Hex(bytes);
    if (
      computed !== row.aggregate_sha256 ||
      row.artifact_id !== `artifact:sha256:${row.aggregate_sha256}`
    ) {
      return { ok: false, reason: 'integrity_failed' };
    }

    const caps = JSON.parse(row.capabilities_json) as {
      required: ArtifactCapabilityItem[];
      optional: ArtifactCapabilityItem[];
    };
    return {
      ok: true,
      artifact: {
        artifactId: row.artifact_id,
        sessionId: row.session_id,
        ownerPubkey: row.owner_pubkey,
        artifactVersion: row.artifact_version,
        aggregateSha256: row.aggregate_sha256,
        runtimeVariant: row.runtime_variant,
        title: row.title,
        description: row.description,
        htmlBytes: bytes,
        files: JSON.parse(row.files_json) as ArtifactFileEntry[],
        requiredCapabilities: caps.required,
        optionalCapabilities: caps.optional,
        capabilityDigest: row.capability_digest,
        sourceFiles: JSON.parse(row.source_json) as Record<string, string>,
        createdAtMs: row.created_at_ms,
      },
    };
  }

  // -------------------------------------------------------------------------
  // Remix Staging & Owned Imports
  // -------------------------------------------------------------------------

  stageRemixAssetPart(input: {
    ownerPubkey: string;
    eventId: string;
    artifactHash: string;
    index: number;
    total: number;
    bytes: Uint8Array;
    ttlMs?: number;
  }): { received: number; total: number } {
    assertPubkey(input.ownerPubkey);
    const now = this.now();
    const expiresAtMs = now + (input.ttlMs ?? 15 * 60 * 1000);
    const tx = this.db.transaction(() => {
      this.db.query(`DELETE FROM remix_parts WHERE expires_at_ms <= ?`).run(now);
      this.db
        .query(
          `INSERT OR REPLACE INTO remix_parts
           (owner_pubkey, event_id, artifact_hash, part_index, total_parts, data_blob, expires_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.ownerPubkey,
          input.eventId,
          input.artifactHash,
          input.index,
          input.total,
          input.bytes,
          expiresAtMs,
        );
      const countRow = this.db
        .query(
          `SELECT COUNT(*) AS cnt FROM remix_parts
           WHERE owner_pubkey = ? AND event_id = ? AND artifact_hash = ? AND total_parts = ?`,
        )
        .get(input.ownerPubkey, input.eventId, input.artifactHash, input.total) as { cnt: number };
      return { received: countRow.cnt, total: input.total };
    });
    return tx();
  }

  consumeStagedRemixAsset(
    ownerPubkey: string,
    eventId: string,
    artifactHash: string,
  ): { ok: true; bytes: Uint8Array } | { ok: false; code: string } {
    assertPubkey(ownerPubkey);
    const now = this.now();
    const parts = this.db
      .query(
        `SELECT part_index, total_parts, data_blob, expires_at_ms
         FROM remix_parts
         WHERE owner_pubkey = ? AND event_id = ? AND artifact_hash = ?
         ORDER BY part_index ASC`,
      )
      .all(ownerPubkey, eventId, artifactHash) as Array<{
      part_index: number;
      total_parts: number;
      data_blob: Uint8Array;
      expires_at_ms: number;
    }>;
    if (parts.length === 0) return { ok: false, code: 'REMIX_ASSET_PARTS_MISSING' };
    if (parts.some((p) => p.expires_at_ms <= now)) return { ok: false, code: 'REMIX_ASSET_EXPIRED' };
    const total = parts[0].total_parts;
    if (parts.length !== total || parts.some((p, i) => p.part_index !== i || p.total_parts !== total)) {
      return { ok: false, code: 'REMIX_ASSET_INCOMPLETE' };
    }
    const totalLen = parts.reduce((acc, p) => acc + p.data_blob.byteLength, 0);
    if (totalLen === 0 || totalLen > 128 * 1024) {
      return { ok: false, code: 'REMIX_ASSET_TOO_LARGE' };
    }
    const combined = new Uint8Array(totalLen);
    let offset = 0;
    for (const part of parts) {
      const chunk = new Uint8Array(part.data_blob);
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    if (sha256Hex(combined) !== artifactHash) {
      return { ok: false, code: 'REMIX_ASSET_HASH_MISMATCH' };
    }
    this.db
      .query(
        `DELETE FROM remix_parts WHERE owner_pubkey = ? AND event_id = ? AND artifact_hash = ?`,
      )
      .run(ownerPubkey, eventId, artifactHash);
    return { ok: true, bytes: combined };
  }

  saveRemixImport(input: {
    ownerPubkey: string;
    eventId: string;
    naddr: string;
    artifactHash: string;
    title: string;
    description: string;
    htmlBytes: Uint8Array | null;
    manifest: Record<string, unknown>;
  }): RemixImportRecord {
    assertPubkey(input.ownerPubkey);
    const now = this.now();
    const remixReference = `remix:${sha256Hex(`${input.ownerPubkey}:${input.eventId}:${input.artifactHash}`)}`;
    this.db
      .query(
        `INSERT OR REPLACE INTO remix_imports
         (remix_reference, owner_pubkey, event_id, naddr, artifact_hash, title, description, html_bytes, manifest_json, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        remixReference,
        input.ownerPubkey,
        input.eventId,
        input.naddr,
        input.artifactHash,
        input.title.slice(0, 120),
        input.description.slice(0, 500),
        input.htmlBytes,
        JSON.stringify(input.manifest),
        now,
      );
    return {
      remixReference,
      ownerPubkey: input.ownerPubkey,
      eventId: input.eventId,
      naddr: input.naddr,
      artifactHash: input.artifactHash,
      title: input.title.slice(0, 120),
      description: input.description.slice(0, 500),
      htmlBytes: input.htmlBytes,
      manifest: input.manifest,
      createdAtMs: now,
    };
  }

  // -------------------------------------------------------------------------
  // Publication Intents (User-Signed NIP-5D Manifests Only)
  // -------------------------------------------------------------------------

  createPublicationIntentAtomic(input: {
    ownerPubkey: string;
    sessionId: string;
    artifactId: string;
    runtimeVariant: string;
    idempotencyKey: string;
    requestHash: string;
    purpose: string;
    blossomServers: readonly string[];
    ttlMs?: number;
  }):
    | { ok: true; intent: PublicationIntentRecord }
    | { ok: false; code: string; message?: string } {
    assertPubkey(input.ownerPubkey);
    const now = this.now();
    const tx = this.db.transaction(() => {
      const idem = this.checkIdempotency(
        input.ownerPubkey,
        'publication:create_intent',
        input.idempotencyKey,
        input.requestHash,
      );
      if (idem.kind === 'conflict') {
        return { ok: false as const, code: 'IDEMPOTENCY_KEY_CONFLICT' };
      }
      if (idem.kind === 'replay' && idem.response) {
        const savedIntentId = (idem.response as { intentId?: string }).intentId;
        if (savedIntentId) {
          const existing = this.getPublicationIntentForOwner(input.ownerPubkey, savedIntentId);
          if (existing) return { ok: true as const, intent: existing };
        }
      }

      const verified = this.getVerifiedArtifactForOwner(
        input.ownerPubkey,
        input.sessionId,
        input.artifactId,
      );
      if (!verified.ok) {
        return {
          ok: false as const,
          code:
            verified.reason === 'integrity_failed'
              ? 'PUBLICATION_ARTIFACT_INTEGRITY_FAILED'
              : 'PUBLICATION_ARTIFACT_NOT_FOUND_OR_DENIED',
        };
      }
      if (verified.artifact.runtimeVariant !== input.runtimeVariant) {
        return { ok: false as const, code: 'PUBLICATION_RUNTIME_MISMATCH' };
      }

      const intentId = `pub:${crypto.randomUUID()}`;
      const normalizedDTag = normalizeDTag(verified.artifact.title, input.sessionId);
      const fingerprint = sha256Hex(
        JSON.stringify({
          v: 1,
          intentId,
          ownerPubkey: input.ownerPubkey,
          sessionId: input.sessionId,
          artifactId: verified.artifact.artifactId,
          artifactSha256: verified.artifact.aggregateSha256,
          normalizedDTag,
          capabilityDigest: verified.artifact.capabilityDigest,
          purpose: input.purpose,
        }),
      );
      const tags: string[][] = [
        ['d', normalizedDTag],
        ['title', verified.artifact.title],
        ['summary', verified.artifact.description],
        ['x', verified.artifact.aggregateSha256],
        ['m', 'text/html'],
        ['size', String(verified.artifact.htmlBytes.byteLength)],
        ...input.blossomServers.map((s) => ['server', s]),
        ...verified.artifact.requiredCapabilities.map((c) => ['R', c.capability]),
        ...verified.artifact.optionalCapabilities.map((c) => ['O', c.capability]),
      ];
      const template: { kind: 35129; tags: string[][]; content: string } = {
        kind: 35129,
        tags,
        content: verified.artifact.description,
      };
      const expiresAtMs = now + (input.ttlMs ?? 30 * 60 * 1000);

      this.db
        .query(
          `INSERT INTO publication_intents
           (intent_id, owner_pubkey, session_id, artifact_id, artifact_sha256, runtime_variant,
            idempotency_key, purpose, fingerprint, normalized_d_tag, capability_digest, template_json,
            state, owner_event_id, signed_event_json, relay_results_json, safe_relay_evidence_count,
            safe_server_evidence_count, expires_at_ms, created_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'intent_ready', NULL, NULL, '[]', 0, 0, ?, ?, ?)`,
        )
        .run(
          intentId,
          input.ownerPubkey,
          input.sessionId,
          verified.artifact.artifactId,
          verified.artifact.aggregateSha256,
          input.runtimeVariant,
          input.idempotencyKey,
          input.purpose,
          fingerprint,
          normalizedDTag,
          verified.artifact.capabilityDigest,
          JSON.stringify(template),
          expiresAtMs,
          now,
          now,
        );

      this.saveIdempotency(
        input.ownerPubkey,
        'publication:create_intent',
        input.idempotencyKey,
        input.requestHash,
        'completed',
        { intentId },
      );

      return {
        ok: true as const,
        intent: this.getPublicationIntentForOwner(input.ownerPubkey, intentId)!,
      };
    });
    return tx();
  }

  getPublicationIntentForOwner(ownerPubkey: string, intentId: string): PublicationIntentRecord | null {
    assertPubkey(ownerPubkey);
    const row = this.db
      .query(
        `SELECT intent_id, owner_pubkey, session_id, artifact_id, artifact_sha256, runtime_variant,
                idempotency_key, purpose, fingerprint, normalized_d_tag, capability_digest, template_json,
                state, owner_event_id, signed_event_json, relay_results_json, safe_relay_evidence_count,
                safe_server_evidence_count, expires_at_ms, created_at_ms, updated_at_ms
         FROM publication_intents WHERE intent_id = ? AND owner_pubkey = ?`,
      )
      .get(intentId, ownerPubkey) as Record<string, unknown> | null;
    if (!row) return null;
    return {
      intentId: String(row.intent_id),
      ownerPubkey: String(row.owner_pubkey),
      sessionId: String(row.session_id),
      artifactId: String(row.artifact_id),
      artifactSha256: String(row.artifact_sha256),
      runtimeVariant: String(row.runtime_variant),
      idempotencyKey: String(row.idempotency_key),
      purpose: String(row.purpose),
      fingerprint: String(row.fingerprint),
      normalizedDTag: String(row.normalized_d_tag),
      capabilityDigest: String(row.capability_digest),
      template: JSON.parse(String(row.template_json)) as {
        kind: 35129;
        tags: string[][];
        content: string;
      },
      state: row.state as PublicationIntentRecord['state'],
      ownerEventId: row.owner_event_id ? String(row.owner_event_id) : null,
      signedEvent: row.signed_event_json
        ? (JSON.parse(String(row.signed_event_json)) as Record<string, unknown>)
        : null,
      relayResults: JSON.parse(String(row.relay_results_json)) as Array<{
        relay: string;
        ok: boolean;
        message?: string;
      }>,
      safeRelayEvidenceCount: Number(row.safe_relay_evidence_count),
      safeServerEvidenceCount: Number(row.safe_server_evidence_count),
      expiresAtMs: Number(row.expires_at_ms),
      createdAtMs: Number(row.created_at_ms),
      updatedAtMs: Number(row.updated_at_ms),
    };
  }

  recordPublicationSubmissionAtomic(input: {
    ownerPubkey: string;
    intentId: string;
    signedEvent: Record<string, unknown>;
    ownerEventId: string;
    relayResults: Array<{ relay: string; ok: boolean; message?: string }>;
    safeServerEvidenceCount: number;
  }): PublicationIntentRecord {
    assertPubkey(input.ownerPubkey);
    const now = this.now();
    const okRelays = input.relayResults.filter((r) => r.ok).length;
    const state: PublicationIntentRecord['state'] =
      okRelays > 0 ? 'complete' : 'publication_reconciliation_pending';
    this.db
      .query(
        `UPDATE publication_intents
         SET state = ?, owner_event_id = ?, signed_event_json = ?, relay_results_json = ?,
             safe_relay_evidence_count = ?, safe_server_evidence_count = ?, updated_at_ms = ?
         WHERE intent_id = ? AND owner_pubkey = ?`,
      )
      .run(
        state,
        input.ownerEventId,
        JSON.stringify(input.signedEvent),
        JSON.stringify(input.relayResults),
        okRelays,
        input.safeServerEvidenceCount,
        now,
        input.intentId,
        input.ownerPubkey,
      );
    return this.getPublicationIntentForOwner(input.ownerPubkey, input.intentId)!;
  }

  // -------------------------------------------------------------------------
  // Operation Diagnostics (Owner-Scoped & Bounded)
  // -------------------------------------------------------------------------

  getOperationDiagnosticForOwner(
    ownerPubkey: string,
    operationId: string,
  ): OperationDiagnosticResult {
    assertPubkey(ownerPubkey);
    const row = this.db
      .query(
        `SELECT operation_id, category, code, stage, message, retryable, recorded_at_ms
         FROM operation_diagnostics WHERE operation_id = ? AND owner_pubkey = ?`,
      )
      .get(operationId, ownerPubkey) as
      | {
          operation_id: string;
          category: DiagnosticCategory;
          code: string;
          stage: string;
          message: string;
          retryable: number;
          recorded_at_ms: number;
        }
      | null;
    if (!row) return { status: 'not_found_or_denied' };
    return {
      status: 'ok',
      operationId: row.operation_id,
      category: row.category,
      code: row.code,
      stage: row.stage,
      message: row.message,
      retryable: row.retryable === 1,
      recordedAt: isoUtc(row.recorded_at_ms),
    };
  }
}
