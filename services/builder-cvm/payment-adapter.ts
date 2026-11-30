import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  PMI_CASHU_V4_DIRECT,
  PMI_LIGHTNING_BOLT11,
} from '@soytec/service-contracts/builder-cvm/schemas';
import { sha256Hex } from './crypto-utils.ts';

export interface PaymentTopUpRequest {
  readonly ownerPubkey: string;
  readonly topUpId: string;
  readonly pmi: string;
  readonly mode: 'transparent' | 'explicit_gating';
  readonly amountSat: bigint;
  readonly directPaymentPayload?: string;
}

export interface PaymentTopUpOutcome {
  readonly state: 'pending' | 'settled' | 'failed' | 'expired';
  readonly status?: string;
  readonly rail: string;
  readonly paymentRequest?: string;
  readonly settlementReference?: string;
  readonly safeDisplayReference?: string;
  readonly expiresAtMs?: number;
  /** Hash of a single-use bearer token (never the raw bearer secret) for replay fencing. */
  readonly spentTokenHash?: string;
  readonly failureCode?: string;
  readonly failureMessage?: string;
}

export interface BuilderPaymentAdapter {
  readonly pmi: string;
  readonly realValue: boolean;
  requestTopUp(input: PaymentTopUpRequest): Promise<PaymentTopUpOutcome>;
  checkTopUp?(input: {
    ownerPubkey: string;
    topUpId: string;
    amountSat: bigint;
  }): Promise<PaymentTopUpOutcome>;
  /** Development-only test token minting. MUST NOT exist on real-value production adapters. */
  mintTestToken?(amountSat: bigint): Promise<string>;
}

export class BuilderPaymentRegistry {
  private readonly adapters = new Map<string, BuilderPaymentAdapter>();

  constructor(adapters: readonly BuilderPaymentAdapter[] = []) {
    for (const adapter of adapters) {
      this.register(adapter);
    }
  }

  register(adapter: BuilderPaymentAdapter): void {
    this.adapters.set(adapter.pmi, adapter);
  }

  get(pmi: string): BuilderPaymentAdapter | undefined {
    return this.adapters.get(pmi);
  }

  pmis(): string[] {
    return [...this.adapters.keys()];
  }

  hasAnyRealValueRail(): boolean {
    return [...this.adapters.values()].some((a) => a.realValue);
  }
}

const TEST_CASHU_PREFIX = 'cashuBtest_';
export const DEVELOPMENT_FAUCET_MAX_SAT = 10_000n;

/**
 * Local test-only Cashu direct payment adapter (`realValue: false`).
 * Mints HMAC-authenticated test bearer tokens capped at 10,000 test sats and verifies
 * exact amount + signature on redemption. Never accepted by production payment adapters.
 */
export class TestCashuPaymentAdapter implements BuilderPaymentAdapter {
  readonly pmi = PMI_CASHU_V4_DIRECT;
  readonly realValue = false;
  private readonly secret: Buffer;

  constructor(secretHex?: string) {
    this.secret = secretHex ? Buffer.from(secretHex, 'hex') : randomBytes(32);
  }

  async mintTestToken(amountSat: bigint): Promise<string> {
    if (amountSat <= 0n || amountSat > DEVELOPMENT_FAUCET_MAX_SAT) {
      throw new Error('FAUCET_AMOUNT_EXCEEDS_CAP');
    }
    const payloadObj = {
      v: 1,
      testOnly: true,
      amountSat: amountSat.toString(),
      nonce: randomBytes(16).toString('hex'),
      issuedAt: Date.now(),
    };
    const body = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
    const mac = createHmac('sha256', this.secret).update(body).digest('base64url');
    return `${TEST_CASHU_PREFIX}${body}.${mac}`;
  }

  async requestTopUp(input: PaymentTopUpRequest): Promise<PaymentTopUpOutcome> {
    const token = input.directPaymentPayload;
    if (!token || !token.startsWith(TEST_CASHU_PREFIX)) {
      return {
        state: 'failed',
        rail: 'cashu_test',
        failureCode: 'INVALID_CASHU_TOKEN',
        failureMessage: 'Direct Cashu payment requires a valid signed direct_payment tag.',
      };
    }
    const encoded = token.slice(TEST_CASHU_PREFIX.length);
    const dot = encoded.indexOf('.');
    if (dot <= 0 || dot === encoded.length - 1) {
      return {
        state: 'failed',
        rail: 'cashu_test',
        failureCode: 'INVALID_CASHU_TOKEN',
        failureMessage: 'Malformed Cashu test token.',
      };
    }
    const body = encoded.slice(0, dot);
    const sig = encoded.slice(dot + 1);
    const expectedMac = createHmac('sha256', this.secret).update(body).digest('base64url');
    const a = Buffer.from(sig);
    const b = Buffer.from(expectedMac);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      return {
        state: 'failed',
        rail: 'cashu_test',
        failureCode: 'INVALID_CASHU_SIGNATURE',
        failureMessage: 'Cashu test token verification failed.',
      };
    }
    let parsed: { testOnly?: boolean; amountSat?: string; nonce?: string };
    try {
      parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as {
        testOnly?: boolean;
        amountSat?: string;
        nonce?: string;
      };
    } catch {
      return {
        state: 'failed',
        rail: 'cashu_test',
        failureCode: 'INVALID_CASHU_TOKEN',
        failureMessage: 'Malformed Cashu token payload.',
      };
    }
    if (parsed.testOnly !== true || !parsed.amountSat || !parsed.nonce) {
      return {
        state: 'failed',
        rail: 'cashu_test',
        failureCode: 'INVALID_CASHU_TOKEN',
        failureMessage: 'Invalid Cashu test token claims.',
      };
    }
    if (BigInt(parsed.amountSat) !== input.amountSat) {
      return {
        state: 'failed',
        rail: 'cashu_test',
        failureCode: 'CASHU_AMOUNT_MISMATCH',
        failureMessage: 'Cashu token value does not match requested top-up amount.',
      };
    }
    const spentTokenHash = sha256Hex(`cashu-test-nonce:${parsed.nonce}`);
    return {
      state: 'settled',
      status: 'credited',
      rail: 'cashu_test',
      settlementReference: `cashu-settle:${spentTokenHash.slice(0, 24)}`,
      safeDisplayReference: `cashu:${spentTokenHash.slice(0, 12)}`,
      spentTokenHash,
    };
  }
}

/**
 * Local test-only Lightning BOLT11 adapter (`realValue: false`).
 * Issues pending test invoices; caller or test harness marks invoices paid explicitly
 * before `top_up` reconciliation credits the account.
 */
export class TestLightningPaymentAdapter implements BuilderPaymentAdapter {
  readonly pmi = PMI_LIGHTNING_BOLT11;
  readonly realValue = false;
  private readonly invoices = new Map<
    string,
    { amountSat: bigint; payReq: string; paid: boolean; expiresAtMs: number }
  >();

  markInvoicePaid(topUpId: string): boolean {
    const entry = this.invoices.get(topUpId);
    if (!entry) return false;
    entry.paid = true;
    return true;
  }

  async requestTopUp(input: PaymentTopUpRequest): Promise<PaymentTopUpOutcome> {
    const existing = this.invoices.get(input.topUpId);
    if (existing) {
      return this.checkTopUp({
        ownerPubkey: input.ownerPubkey,
        topUpId: input.topUpId,
        amountSat: input.amountSat,
      });
    }
    const expiresAtMs = Date.now() + 15 * 60 * 1000;
    const payReq = `lnbc${input.amountSat.toString()}n1test${sha256Hex(input.topUpId).slice(0, 32)}`;
    this.invoices.set(input.topUpId, {
      amountSat: input.amountSat,
      payReq,
      paid: false,
      expiresAtMs,
    });
    return {
      state: 'pending',
      status: 'invoice_issued',
      rail: 'lightning_test',
      paymentRequest: payReq,
      safeDisplayReference: `ln:${input.topUpId.slice(0, 12)}`,
      expiresAtMs,
    };
  }

  async checkTopUp(input: {
    ownerPubkey: string;
    topUpId: string;
    amountSat: bigint;
  }): Promise<PaymentTopUpOutcome> {
    const entry = this.invoices.get(input.topUpId);
    if (!entry) {
      return {
        state: 'failed',
        rail: 'lightning_test',
        failureCode: 'INVOICE_NOT_FOUND',
        failureMessage: 'Lightning invoice not found.',
      };
    }
    if (entry.amountSat !== input.amountSat) {
      return {
        state: 'failed',
        rail: 'lightning_test',
        failureCode: 'TOP_UP_AMOUNT_MISMATCH',
        failureMessage: 'Requested top-up amount does not match the issued Lightning invoice.',
      };
    }
    if (entry.paid) {
      return {
        state: 'settled',
        status: 'credited',
        rail: 'lightning_test',
        paymentRequest: entry.payReq,
        settlementReference: `ln-preimage:${sha256Hex(`paid:${input.topUpId}`).slice(0, 24)}`,
        safeDisplayReference: `ln:${input.topUpId.slice(0, 12)}`,
        expiresAtMs: entry.expiresAtMs,
      };
    }
    if (entry.expiresAtMs <= Date.now()) {
      return {
        state: 'expired',
        status: 'invoice_expired',
        rail: 'lightning_test',
        paymentRequest: entry.payReq,
        expiresAtMs: entry.expiresAtMs,
      };
    }
    return {
      state: 'pending',
      status: 'invoice_pending',
      rail: 'lightning_test',
      paymentRequest: entry.payReq,
      safeDisplayReference: `ln:${input.topUpId.slice(0, 12)}`,
      expiresAtMs: entry.expiresAtMs,
    };
  }
}

export interface ProductionCashuRedeemer {
  redeemToken(input: {
    token: string;
    expectedAmountSat: bigint;
    topUpId: string;
  }): Promise<
    | { ok: true; settlementReference: string; spentTokenHash: string }
    | { ok: false; code: string; message: string }
  >;
}

/**
 * Production Cashu CEP-8 adapter (`realValue: true`).
 * Strictly rejects test faucet tokens and fails closed unless a certified mint redeemer is supplied.
 * Never exposes `mintTestToken`.
 */
export class CashuMintPaymentAdapter implements BuilderPaymentAdapter {
  readonly pmi = PMI_CASHU_V4_DIRECT;
  readonly realValue = true;

  constructor(private readonly redeemer?: ProductionCashuRedeemer) {}

  async requestTopUp(input: PaymentTopUpRequest): Promise<PaymentTopUpOutcome> {
    const token = input.directPaymentPayload;
    if (!token) {
      return {
        state: 'failed',
        rail: 'cashu_v4',
        failureCode: 'MISSING_DIRECT_PAYMENT',
        failureMessage: 'Cashu direct payment requires a direct_payment event tag.',
      };
    }
    if (token.startsWith(TEST_CASHU_PREFIX)) {
      return {
        state: 'failed',
        rail: 'cashu_v4',
        failureCode: 'TEST_TOKEN_REJECTED_IN_PRODUCTION',
        failureMessage: 'Development test tokens are never accepted on a real-value Cashu rail.',
      };
    }
    if (!this.redeemer) {
      return {
        state: 'failed',
        rail: 'cashu_v4',
        failureCode: 'PAYMENT_RAIL_NOT_CERTIFIED',
        failureMessage: 'Live Cashu mint redeemer is not configured on this operator instance.',
      };
    }
    const redeemed = await this.redeemer.redeemToken({
      token,
      expectedAmountSat: input.amountSat,
      topUpId: input.topUpId,
    });
    if (!redeemed.ok) {
      return {
        state: 'failed',
        rail: 'cashu_v4',
        failureCode: redeemed.code,
        failureMessage: redeemed.message,
      };
    }
    return {
      state: 'settled',
      status: 'credited',
      rail: 'cashu_v4',
      settlementReference: redeemed.settlementReference,
      safeDisplayReference: `cashu:${redeemed.spentTokenHash.slice(0, 12)}`,
      spentTokenHash: redeemed.spentTokenHash,
    };
  }
}

export interface ProductionLightningBackend {
  createInvoice(input: {
    amountSat: bigint;
    topUpId: string;
    description: string;
  }): Promise<{ paymentRequest: string; expiresAtMs: number }>;
  checkInvoice(input: {
    topUpId: string;
    expectedAmountSat: bigint;
  }): Promise<{ state: 'pending' | 'settled' | 'expired' | 'failed'; settlementReference?: string }>;
}

/**
 * Production Lightning BOLT11 CEP-8 adapter (`realValue: true`).
 * Fails closed unless a certified Lightning/NWC backend is configured.
 */
export class LightningBolt11PaymentAdapter implements BuilderPaymentAdapter {
  readonly pmi = PMI_LIGHTNING_BOLT11;
  readonly realValue = true;

  constructor(private readonly backend?: ProductionLightningBackend) {}

  async requestTopUp(input: PaymentTopUpRequest): Promise<PaymentTopUpOutcome> {
    if (!this.backend) {
      return {
        state: 'failed',
        rail: 'lightning_bolt11',
        failureCode: 'PAYMENT_RAIL_NOT_CERTIFIED',
        failureMessage: 'Live Lightning BOLT11 backend is not configured on this operator instance.',
      };
    }
    const inv = await this.backend.createInvoice({
      amountSat: input.amountSat,
      topUpId: input.topUpId,
      description: `napplet-cvm top-up ${input.topUpId}`,
    });
    return {
      state: 'pending',
      status: 'invoice_issued',
      rail: 'lightning_bolt11',
      paymentRequest: inv.paymentRequest,
      safeDisplayReference: `ln:${input.topUpId.slice(0, 12)}`,
      expiresAtMs: inv.expiresAtMs,
    };
  }

  async checkTopUp(input: {
    ownerPubkey: string;
    topUpId: string;
    amountSat: bigint;
  }): Promise<PaymentTopUpOutcome> {
    if (!this.backend) {
      return {
        state: 'failed',
        rail: 'lightning_bolt11',
        failureCode: 'PAYMENT_RAIL_NOT_CERTIFIED',
        failureMessage: 'Live Lightning BOLT11 backend is not configured on this operator instance.',
      };
    }
    const checked = await this.backend.checkInvoice({
      topUpId: input.topUpId,
      expectedAmountSat: input.amountSat,
    });
    return {
      state: checked.state,
      rail: 'lightning_bolt11',
      ...(checked.settlementReference ? { settlementReference: checked.settlementReference } : {}),
      safeDisplayReference: `ln:${input.topUpId.slice(0, 12)}`,
    };
  }
}
