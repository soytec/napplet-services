import { createHash } from 'node:crypto';
import type { z } from 'zod';
import type { costLineDimensionSchema, usageDimensionSchema } from '@soytec/service-contracts/builder-cvm/schemas';

export type UsageDimension = z.infer<typeof usageDimensionSchema>;
export type CostLineDimension = z.infer<typeof costLineDimensionSchema>;

export interface RationalRate {
  readonly numerator: string;
  readonly denominator: string;
}

export interface BuilderPriceCard {
  readonly id: string;
  readonly version: string;
  readonly kind: 'deterministic_fixture' | 'source_attributed_provider' | 'development_test';
  readonly provider: string;
  readonly currency: 'sat';
  readonly supportedDimensions: readonly UsageDimension[];
  readonly rates: Readonly<Record<UsageDimension, RationalRate>>;
  readonly rounding: 'ceil';
}

export interface UsageMeasurement {
  readonly dimension: UsageDimension;
  readonly units: string;
}

export interface CalculatedCostLine {
  readonly dimension: CostLineDimension;
  readonly units: string;
  readonly numerator: string;
  readonly denominator: string;
  readonly charge: string;
}

/** Deterministic sorted-key JSON serialization for request hashing & pending-action fingerprints. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

export function sha256Hex(input: string | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex');
}

export function accountIdForPubkey(pubkey: string): string {
  if (!/^[a-f0-9]{64}$/.test(pubkey)) {
    throw new Error('Invalid verified pubkey');
  }
  return `acct:${sha256Hex(`napplet-cvm-v1:account:${pubkey}`).slice(0, 24)}`;
}

export function pendingActionFingerprint(input: {
  ownerPubkey: string;
  kind: 'start_session' | 'revise_session' | 'repair';
  sessionId?: string | null;
  expectedVersion: number;
  prompt: string;
  maximum: string;
  remixReference?: string | null;
  repairOperationId?: string | null;
}): string {
  return sha256Hex(
    canonicalJson({
      v: 1,
      ownerPubkey: input.ownerPubkey,
      kind: input.kind,
      sessionId: input.sessionId ?? null,
      expectedVersion: input.expectedVersion,
      prompt: input.prompt,
      maximum: input.maximum,
      remixReference: input.remixReference ?? null,
      repairOperationId: input.repairOperationId ?? null,
    }),
  );
}

/**
 * Exact integer BigInt ceiling division for non-negative integers: ceil(numerator / denominator).
 */
export function ceilDivBigInt(numerator: bigint, denominator: bigint): bigint {
  if (numerator < 0n || denominator <= 0n) {
    throw new Error('Invalid rational operands for integer sat pricing');
  }
  if (numerator === 0n) return 0n;
  return (numerator + denominator - 1n) / denominator;
}

/**
 * Computes exact integer sat usage lines and total debit using a rational price card with ceil rounding.
 * Throws if an unsupported dimension, negative unit, or invalid denominator is encountered.
 */
export function calculateUsageCost(
  usage: readonly UsageMeasurement[],
  priceCard: BuilderPriceCard,
): { totalSat: bigint; lines: CalculatedCostLine[] } {
  let totalSat = 0n;
  const lines: CalculatedCostLine[] = [];
  for (const item of usage) {
    if (!priceCard.supportedDimensions.includes(item.dimension)) {
      throw new Error(`BILLING_UNSUPPORTED_DIMENSION:${item.dimension}`);
    }
    if (!/^(0|[1-9][0-9]*)$/.test(item.units)) {
      throw new Error(`BILLING_INVALID_UNITS:${item.dimension}`);
    }
    const rate = priceCard.rates[item.dimension];
    if (!rate || !/^(0|[1-9][0-9]*)$/.test(rate.numerator) || !/^[1-9][0-9]*$/.test(rate.denominator)) {
      throw new Error(`BILLING_INVALID_RATE:${item.dimension}`);
    }
    const units = BigInt(item.units);
    const num = BigInt(rate.numerator);
    const den = BigInt(rate.denominator);
    const charge = ceilDivBigInt(units * num, den);
    totalSat += charge;
    lines.push({
      dimension: item.dimension,
      units: units.toString(),
      numerator: num.toString(),
      denominator: den.toString(),
      charge: charge.toString(),
    });
  }
  return { totalSat, lines };
}

/**
 * Redacts potential credentials, bearer tokens, Nostr private keys, and host paths
 * before persisting or returning any bounded operation diagnostic message.
 */
export function redactDiagnosticMessage(raw: string, maxLength = 400): string {
  const cleaned = raw
    .replace(/cashu[AB][A-Za-z0-9+/=_-]{8,}/g, '[redacted-cashu]')
    .replace(/nsec1[023456789acdefghjklmnpqrstuvwxyz]{20,}/gi, '[redacted-nsec]')
    .replace(/lnbc[0-9a-z]{20,}/gi, '[redacted-invoice]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [redacted]')
    .replace(/(sk-|pk_|api[_-]?key[=:\s]+|token[=:\s]+|secret[=:\s]+|password[=:\s]+)[A-Za-z0-9._~+/=-]{6,}/gi, '$1[redacted]')
    .replace(/(\/(?:Users|home|var|etc|tmp|private)\/[^\s:'"`]+)/g, '[redacted-path]')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return 'Operation failed without safe detail.';
  return cleaned.length > maxLength ? `${cleaned.slice(0, maxLength - 1)}…` : cleaned;
}

export function normalizeDTag(title: string, sessionId: string): string {
  const base = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  const suffix = sha256Hex(sessionId).slice(0, 8);
  return `${base || 'napplet'}-${suffix}`;
}
