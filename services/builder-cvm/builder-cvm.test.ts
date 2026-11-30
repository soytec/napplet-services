import { describe, expect, test } from 'bun:test';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { finalizeEvent, generateSecretKey, getPublicKey, type NostrEvent } from 'nostr-tools';
import { encodeAddress, NAPPLET_KIND } from '@soytec/protocol/events';
import {
  buildCashuDirectPaymentTags,
  buildLightningPaymentTags,
  PMI_CASHU_V4_DIRECT,
  PMI_LIGHTNING_BOLT11,
  topUpInputSchema,
  fundedAdmissionInputSchema,
  startSessionInputSchema,
} from '@soytec/service-contracts/builder-cvm';
import { sha256Hex } from './crypto-utils.ts';
import {
  BuilderPaymentRegistry,
  CashuMintPaymentAdapter,
  LightningBolt11PaymentAdapter,
  TestCashuPaymentAdapter,
  TestLightningPaymentAdapter,
} from './payment-adapter.ts';
import { BuilderCvmService, type PublicationRelayPort } from './service.ts';
import { BuilderCvmStore } from './store.ts';
import { DeterministicFixtureWorkerAdapter } from './worker-adapter.ts';

function makeIdentity() {
  const sk = generateSecretKey();
  const pk = getPublicKey(sk);
  return { sk, pk };
}

class InMemoryPublicationRelay implements PublicationRelayPort {
  readonly published: NostrEvent[] = [];
  public failNextPublish = false;

  async publish(event: NostrEvent) {
    if (this.failNextPublish) {
      this.failNextPublish = false;
      return [{ relay: 'ws://127.0.0.1:19999', ok: false, message: 'temporary relay error' }];
    }
    this.published.push(event);
    return [{ relay: 'ws://127.0.0.1:19999', ok: true }];
  }

  async verifyPublished(eventId: string, ownerPubkey: string) {
    const found = this.published.some((e) => e.id === eventId && e.pubkey === ownerPubkey);
    return [{ relay: 'ws://127.0.0.1:19999', ok: found }];
  }
}

async function withHarness(
  options: { mode?: 'development' | 'production'; allowDevelopmentFaucet?: boolean } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'soy-builder-cvm-test-'));
  const dbPath = join(dir, 'builder.sqlite');
  const cashu = new TestCashuPaymentAdapter('01'.repeat(32));
  const lightning = new TestLightningPaymentAdapter();
  const worker = new DeterministicFixtureWorkerAdapter();
  const relay = new InMemoryPublicationRelay();

  const buildService = (store: BuilderCvmStore, overrideWorker?: DeterministicFixtureWorkerAdapter) => {
    const mode = options.mode ?? 'development';
    const payments =
      mode === 'development'
        ? new BuilderPaymentRegistry([cashu, lightning])
        : new BuilderPaymentRegistry([
            new CashuMintPaymentAdapter(),
            new LightningBolt11PaymentAdapter(),
          ]);
    return new BuilderCvmService({
      mode,
      store,
      worker: overrideWorker ?? worker,
      payments,
      publicationRelays: relay,
      allowDevelopmentFaucet: options.allowDevelopmentFaucet ?? mode === 'development',
      enablePublication: true,
    });
  };

  let store = new BuilderCvmStore(dbPath);
  let service = buildService(store);

  const restart = (overrideWorker?: DeterministicFixtureWorkerAdapter) => {
    store.close();
    store = new BuilderCvmStore(dbPath);
    service = buildService(store, overrideWorker);
    return { store, service };
  };

  const cleanup = async () => {
    try {
      store.close();
    } catch {
      // already closed
    }
    await rm(dir, { recursive: true, force: true });
  };

  return {
    dbPath,
    cashu,
    lightning,
    worker,
    relay,
    get store() {
      return store;
    },
    get service() {
      return service;
    },
    restart,
    cleanup,
  };
}

async function fundViaCashu(
  service: BuilderCvmService,
  pubkey: string,
  amount: string,
  idempotencyKey: string,
) {
  const faucet = await service.developmentFaucet(pubkey, { amount });
  expect(faucet.status).toBe('ok');
  const token = String(faucet.token);
  const res = await service.topUp(
    pubkey,
    { idempotencyKey, pmi: PMI_CASHU_V4_DIRECT, mode: 'transparent', amount },
    { requestEventId: `ev:${idempotencyKey}`, tags: buildCashuDirectPaymentTags(token, 'transparent') },
  );
  expect('state' in res && res.state).toBe('settled');
  return { token, topUp: res };
}

describe('BuilderCvmService — napplet-cvm-v1 invariants', () => {
  test('Cashu direct + Lightning BOLT11 funding rails, CEP-8 tag validation, replay & double-spend fencing', async () => {
    const h = await withHarness();
    try {
      const alice = makeIdentity();

      // Cashu faucet cap > 10,000 rejected
      const tooBig = await h.service.developmentFaucet(alice.pk, { amount: '10001' });
      expect(tooBig.status).toBe('denied');
      expect(tooBig.code).toBe('DEVELOPMENT_FAUCET_CAP_EXCEEDED');

      // Mint 1500 test sats
      const faucet = await h.service.developmentFaucet(alice.pk, { amount: '1500' });
      expect(faucet.status).toBe('ok');
      expect(faucet.realValue).toBe(false);
      const token = String(faucet.token);

      // Missing CEP-8 tags denied
      const noTags = await h.service.topUp(
        alice.pk,
        { idempotencyKey: 'tu-notags', pmi: PMI_CASHU_V4_DIRECT, mode: 'transparent', amount: '1500' },
        { requestEventId: 'ev-1', tags: [] },
      );
      expect('status' in noTags && noTags.status).toBe('denied');
      expect('code' in noTags && noTags.code).toBe('CEP8_NEGOTIATION_DENIED');

      // Mismatched amount denied
      const wrongAmount = await h.service.topUp(
        alice.pk,
        { idempotencyKey: 'tu-wrong', pmi: PMI_CASHU_V4_DIRECT, mode: 'transparent', amount: '1000' },
        { requestEventId: 'ev-2', tags: buildCashuDirectPaymentTags(token, 'transparent') },
      );
      expect('code' in wrongAmount && wrongAmount.code).toBe('CASHU_AMOUNT_MISMATCH');

      // Valid Cashu top-up settles once
      const settled = await h.service.topUp(
        alice.pk,
        { idempotencyKey: 'tu-cashu-1', pmi: PMI_CASHU_V4_DIRECT, mode: 'transparent', amount: '1500' },
        { requestEventId: 'ev-3', tags: buildCashuDirectPaymentTags(token, 'transparent') },
      );
      expect('state' in settled && settled.state).toBe('settled');
      expect(h.service.accountStatus(alice.pk).settledBalance).toBe('1500');

      // Exact idempotent replay returns same result without double credit
      const replay = await h.service.topUp(
        alice.pk,
        { idempotencyKey: 'tu-cashu-1', pmi: PMI_CASHU_V4_DIRECT, mode: 'transparent', amount: '1500' },
        { requestEventId: 'ev-3b', tags: buildCashuDirectPaymentTags(token, 'transparent') },
      );
      expect(replay).toEqual(settled);
      expect(h.service.accountStatus(alice.pk).settledBalance).toBe('1500');

      // Changed payload under same key rejected
      const conflict = await h.service.topUp(
        alice.pk,
        { idempotencyKey: 'tu-cashu-1', pmi: PMI_CASHU_V4_DIRECT, mode: 'transparent', amount: '2000' },
        { requestEventId: 'ev-3c', tags: buildCashuDirectPaymentTags(token, 'transparent') },
      );
      expect('code' in conflict && conflict.code).toBe('IDEMPOTENCY_KEY_CONFLICT');

      // Replaying same spent Cashu token under a NEW idempotencyKey is denied — even after DB restart!
      h.restart();
      const doubleSpend = await h.service.topUp(
        alice.pk,
        { idempotencyKey: 'tu-cashu-reuse', pmi: PMI_CASHU_V4_DIRECT, mode: 'transparent', amount: '1500' },
        { requestEventId: 'ev-4', tags: buildCashuDirectPaymentTags(token, 'transparent') },
      );
      expect('code' in doubleSpend && doubleSpend.code).toBe('PAYMENT_TOKEN_ALREADY_SPENT');
      expect(h.service.accountStatus(alice.pk).settledBalance).toBe('1500');

      // Lightning BOLT11 rail: pending invoice does NOT credit until settled
      const lnPending = await h.service.topUp(
        alice.pk,
        { idempotencyKey: 'tu-ln-1', pmi: PMI_LIGHTNING_BOLT11, mode: 'explicit_gating', amount: '500' },
        { requestEventId: 'ev-5', tags: buildLightningPaymentTags('explicit_gating') },
      );
      expect('state' in lnPending && lnPending.state).toBe('pending');
      expect('paymentRequest' in lnPending && lnPending.paymentRequest?.startsWith('lnbc500')).toBe(true);
      expect('explicitGatingIdentity' in lnPending && lnPending.explicitGatingIdentity).toHaveLength(64);
      expect(h.service.accountStatus(alice.pk).settledBalance).toBe('1500');

      // Mark invoice paid and poll -> settles cleanly to 2000 sat, repeated poll never double-credits
      const lnTopUpId = ('topUpId' in lnPending ? lnPending.topUpId : '') as string;
      expect(h.lightning.markInvoicePaid(lnTopUpId)).toBe(true);

      const lnSettled = await h.service.topUp(
        alice.pk,
        { idempotencyKey: 'tu-ln-1', pmi: PMI_LIGHTNING_BOLT11, mode: 'explicit_gating', amount: '500' },
        { requestEventId: 'ev-6', tags: buildLightningPaymentTags('explicit_gating') },
      );
      expect('state' in lnSettled && lnSettled.state).toBe('settled');
      expect(h.service.accountStatus(alice.pk).settledBalance).toBe('2000');

      const lnSettledAgain = await h.service.topUp(
        alice.pk,
        { idempotencyKey: 'tu-ln-1', pmi: PMI_LIGHTNING_BOLT11, mode: 'explicit_gating', amount: '500' },
        { requestEventId: 'ev-7', tags: buildLightningPaymentTags('explicit_gating') },
      );
      expect('state' in lnSettledAgain && lnSettledAgain.state).toBe('settled');
      expect(h.service.accountStatus(alice.pk).settledBalance).toBe('2000');
    } finally {
      await h.cleanup();
    }
  });

  test('production mode honestly refuses development_faucet and rejects test tokens / uncertified rails', async () => {
    const h = await withHarness({ mode: 'production', allowDevelopmentFaucet: true });
    try {
      const alice = makeIdentity();
      const info = h.service.serviceInfo(alice.pk);
      expect(info.mode).toBe('production');
      expect(info.availability.developmentFaucetAvailable).toBe(false);

      const faucet = await h.service.developmentFaucet(alice.pk, { amount: '100' });
      expect(faucet.status).toBe('denied');
      expect(faucet.code).toBe('DEVELOPMENT_FAUCET_UNAVAILABLE');

      const fakeTestToken = await h.cashu.mintTestToken(500n);
      const rejectedTest = await h.service.topUp(
        alice.pk,
        { idempotencyKey: 'prod-tu-1', pmi: PMI_CASHU_V4_DIRECT, mode: 'transparent', amount: '500' },
        { requestEventId: 'ev-p1', tags: buildCashuDirectPaymentTags(fakeTestToken, 'transparent') },
      );
      expect('code' in rejectedTest && rejectedTest.code).toBe('TEST_TOKEN_REJECTED_IN_PRODUCTION');

      const uncertifiedCashu = await h.service.topUp(
        alice.pk,
        { idempotencyKey: 'prod-tu-2', pmi: PMI_CASHU_V4_DIRECT, mode: 'transparent', amount: '500' },
        { requestEventId: 'ev-p2', tags: buildCashuDirectPaymentTags('cashuBrealMintToken', 'transparent') },
      );
      expect('code' in uncertifiedCashu && uncertifiedCashu.code).toBe('PAYMENT_RAIL_NOT_CERTIFIED');

      const uncertifiedLn = await h.service.topUp(
        alice.pk,
        { idempotencyKey: 'prod-tu-3', pmi: PMI_LIGHTNING_BOLT11, mode: 'transparent', amount: '500' },
        { requestEventId: 'ev-p3', tags: buildLightningPaymentTags('transparent') },
      );
      expect('code' in uncertifiedLn && uncertifiedLn.code).toBe('PAYMENT_RAIL_NOT_CERTIFIED');
      expect(h.service.accountStatus(alice.pk).settledBalance).toBe('0');
    } finally {
      await h.cleanup();
    }
  });

  test('funded_admission, start_session, revise_session, approve_session_cap, stale expectedVersion, idempotency, projects/costs/restore & estimates', async () => {
    const h = await withHarness();
    try {
      const alice = makeIdentity();
      await fundViaCashu(h.service, alice.pk, '1000', 'tu-a1');

      // Insufficient balance admission refused cleanly
      const refusedAdm = h.service.fundedAdmission(alice.pk, {
        idempotencyKey: 'adm-too-high',
        requestedCap: '1200',
        unit: 'sat',
      });
      expect(refusedAdm.status).toBe('refused');
      if (refusedAdm.status === 'refused') {
        expect(refusedAdm.code).toBe('INSUFFICIENT_BALANCE');
        expect(refusedAdm.requiredAdditionalFunding).toBe('200');
      }

      // Valid admission holds 400 sat from 1000 available -> 600 available, 400 held
      const adm = h.service.fundedAdmission(alice.pk, {
        idempotencyKey: 'adm-1',
        requestedCap: '400',
        unit: 'sat',
      });
      expect(adm.status).toBe('accepted');
      if (adm.status !== 'accepted') throw new Error('expected accepted');
      expect(adm.approvedCap).toBe('400');
      expect(adm.heldAmount).toBe('400');

      // Idempotent replay of admission returns same reference without double holding
      const admReplay = h.service.fundedAdmission(alice.pk, {
        idempotencyKey: 'adm-1',
        requestedCap: '400',
        unit: 'sat',
      });
      expect(admReplay).toEqual(adm);
      const acctAfterAdm = h.service.accountStatus(alice.pk);
      expect(acctAfterAdm.settledBalance).toBe('1000');
      expect(acctAfterAdm.heldBalance).toBe('400');
      expect(acctAfterAdm.availableBalance).toBe('600');

      // Mismatched admission payload under same idempotencyKey rejected
      const admConflict = h.service.fundedAdmission(alice.pk, {
        idempotencyKey: 'adm-1',
        requestedCap: '500',
        unit: 'sat',
      });
      expect(admConflict.status).toBe('denied');
      if (admConflict.status === 'denied') expect(admConflict.code).toBe('IDEMPOTENCY_KEY_CONFLICT');

      // start_session executes generation once and settles exact BigInt spend
      const started = await h.service.startSession(alice.pk, {
        admissionReference: adm.admissionReference,
        idempotencyKey: 'start-1',
        maximum: '300',
        idea: 'A crisp Pomodoro focus timer with start and reset buttons.',
      });
      expect(started.status).toBe('completed');
      if (started.status !== 'completed' || !('code' in started)) {
        throw new Error('expected ACTION_COMMITTED');
      }
      expect(started.code).toBe('ACTION_COMMITTED');
      expect(started.sessionVersion).toBe(1);
      expect(started.artifactVersion).toBe(1);
      expect(started.artifactId?.startsWith('artifact:sha256:')).toBe(true);
      const firstSpend = BigInt(started.confirmedSpend);
      expect(firstSpend > 0n && firstSpend <= 300n).toBe(true);
      expect(BigInt(started.remainingCap)).toBe(400n - firstSpend);
      expect(h.worker.calls).toBe(1);

      // Duplicate delivery after restart returns exact outcome without calling worker again!
      h.restart();
      const startedReplay = await h.service.startSession(alice.pk, {
        admissionReference: adm.admissionReference,
        idempotencyKey: 'start-1',
        maximum: '300',
        idea: 'A crisp Pomodoro focus timer with start and reset buttons.',
      });
      expect(startedReplay).toEqual(started);
      expect(h.worker.calls).toBe(1);

      // Changed input under same start_session idempotencyKey rejected cleanly
      const startConflict = await h.service.startSession(alice.pk, {
        admissionReference: adm.admissionReference,
        idempotencyKey: 'start-1',
        maximum: '300',
        idea: 'A completely different app prompt.',
      });
      expect(startConflict.status).toBe('denied');
      if (startConflict.status === 'denied') expect(startConflict.code).toBe('IDEMPOTENCY_KEY_CONFLICT');

      // approve_session_cap: stale expectedApprovedCap denied, non-increase denied, valid increase reserves ONLY delta
      const staleCap = h.service.approveSessionCap(alice.pk, {
        sessionId: started.sessionId,
        admissionReference: adm.admissionReference,
        idempotencyKey: 'cap-stale',
        expectedApprovedCap: '399',
        maximum: '700',
        unit: 'sat',
      });
      expect(staleCap).toEqual({ status: 'denied', code: 'SESSION_CAP_STALE_APPROVAL' });

      const nonIncrease = h.service.approveSessionCap(alice.pk, {
        sessionId: started.sessionId,
        admissionReference: adm.admissionReference,
        idempotencyKey: 'cap-same',
        expectedApprovedCap: '400',
        maximum: '400',
        unit: 'sat',
      });
      expect(nonIncrease).toEqual({ status: 'denied', code: 'SESSION_CAP_INCREASE_REQUIRED' });

      const tooHighCap = h.service.approveSessionCap(alice.pk, {
        sessionId: started.sessionId,
        admissionReference: adm.admissionReference,
        idempotencyKey: 'cap-over',
        expectedApprovedCap: '400',
        maximum: '1500',
        unit: 'sat',
      });
      expect(tooHighCap).toEqual({ status: 'denied', code: 'SESSION_CAP_INSUFFICIENT_BALANCE' });

      // Increase cap from 400 -> 700 (delta = 300 from 600 available -> 300 available left!)
      const capApproved = h.service.approveSessionCap(alice.pk, {
        sessionId: started.sessionId,
        admissionReference: adm.admissionReference,
        idempotencyKey: 'cap-up-1',
        expectedApprovedCap: '400',
        maximum: '700',
        unit: 'sat',
      });
      expect(capApproved.status).toBe('approved');
      if (capApproved.status !== 'approved') throw new Error('expected approved');
      expect(capApproved.previousApprovedCap).toBe('400');
      expect(capApproved.approvedCap).toBe('700');
      // Remaining held amount = 700 - firstSpend (differs from approvedCap after spending!)
      expect(BigInt(capApproved.heldAmount)).toBe(700n - firstSpend);
      expect(h.service.accountStatus(alice.pk).availableBalance).toBe('300');

      // Idempotent replay & conflict on approve_session_cap
      expect(
        h.service.approveSessionCap(alice.pk, {
          sessionId: started.sessionId,
          admissionReference: adm.admissionReference,
          idempotencyKey: 'cap-up-1',
          expectedApprovedCap: '400',
          maximum: '700',
          unit: 'sat',
        }),
      ).toEqual(capApproved);
      expect(
        h.service.approveSessionCap(alice.pk, {
          sessionId: started.sessionId,
          admissionReference: adm.admissionReference,
          idempotencyKey: 'cap-up-1',
          expectedApprovedCap: '400',
          maximum: '800',
          unit: 'sat',
        }),
      ).toEqual({ status: 'denied', code: 'SESSION_CAP_IDEMPOTENCY_CONFLICT' });

      // Stale expectedVersion race on revise_session -> STALE_SESSION_VERSION
      const staleRevise = await h.service.reviseSession(alice.pk, {
        sessionId: started.sessionId,
        admissionReference: adm.admissionReference,
        idempotencyKey: 'rev-stale',
        expectedVersion: 0,
        maximum: '200',
        revision: 'Add dark mode toggle',
      });
      expect(staleRevise).toEqual({ status: 'denied', code: 'STALE_SESSION_VERSION' });

      // Valid revise_session advances version to 2
      const revised = await h.service.reviseSession(alice.pk, {
        sessionId: started.sessionId,
        admissionReference: adm.admissionReference,
        idempotencyKey: 'rev-1',
        expectedVersion: 1,
        maximum: '200',
        revision: 'Add a 5-minute break toggle and keyboard shortcut.',
      });
      expect(revised.status).toBe('completed');
      if (revised.status !== 'completed') throw new Error('expected completed');
      expect(revised.sessionVersion).toBe(2);
      expect(revised.artifactVersion).toBe(2);
      expect(revised.artifactId).not.toBe(started.artifactId);

      // session_status billing pagination + invalid cursor check
      const stPage1 = h.service.sessionStatus(alice.pk, {
        sessionId: started.sessionId,
        billing: { limit: 2 },
      });
      expect(stPage1.status).toBe('ok');
      if (stPage1.status === 'ok') {
        expect(stPage1.session.version).toBe(2);
        expect(stPage1.session.verifiedArtifacts).toHaveLength(2);
        expect(stPage1.session.timeline.length).toBeGreaterThanOrEqual(10);
        expect(stPage1.billing.items).toHaveLength(2);
        expect(stPage1.billing.nextCursor).toBeTruthy();
        const stPage2 = h.service.sessionStatus(alice.pk, {
          sessionId: started.sessionId,
          billing: { limit: 10, cursor: stPage1.billing.nextCursor! },
        });
        expect(stPage2.status).toBe('ok');
      }
      expect(
        h.service.sessionStatus(alice.pk, {
          sessionId: started.sessionId,
          billing: { cursor: 'bad-cursor' },
        }),
      ).toEqual({ status: 'invalid_cursor' });

      // projects: list, rename, costs, restore (zero charge, idempotent, optimistic lock)
      const renamed = h.service.projects(alice.pk, {
        action: 'rename',
        id: started.sessionId,
        title: 'Focus Timer Pro',
      });
      expect(renamed.status).toBe('ok');
      const costs = h.service.projects(alice.pk, {
        action: 'costs',
        id: started.sessionId,
        limit: 1,
      }) as { status: string; costs: { total: { confirmed: string; requests: number }; requests: Array<{ lines: Array<{ charge: string }>; charge: string }>; nextCursor: string | null } };
      expect(costs.status).toBe('ok');
      expect(costs.costs.total.requests).toBe(2);
      expect(costs.costs.nextCursor).toBeTruthy();
      expect(
        costs.costs.requests[0].lines.reduce((acc, l) => acc + BigInt(l.charge), 0n).toString(),
      ).toBe(costs.costs.requests[0].charge);

      // Restore artifact v1 at expectedVersion 2 -> version 3, charge "0"
      const restored = h.service.projects(alice.pk, {
        action: 'restore',
        id: started.sessionId,
        artifactId: started.artifactId!,
        expectedVersion: 2,
        idempotencyKey: 'restore-1',
      });
      expect(restored).toEqual({
        status: 'restored',
        sessionVersion: 3,
        artifactVersion: 1,
        artifactId: started.artifactId!,
        charge: '0',
      });
      // Stale restore rejected
      expect(
        h.service.projects(alice.pk, {
          action: 'restore',
          id: started.sessionId,
          artifactId: started.artifactId!,
          expectedVersion: 2,
          idempotencyKey: 'restore-stale',
        }),
      ).toEqual({ status: 'denied', code: 'STALE_SESSION_VERSION' });

      // Caller-scoped estimates populated for Alice, null for Bob
      const bob = makeIdentity();
      const aliceInfo = h.service.serviceInfo(alice.pk);
      const bobInfo = h.service.serviceInfo(bob.pk);
      expect(aliceInfo.estimates?.create?.samples).toBe(1);
      expect(aliceInfo.estimates?.revise?.samples).toBe(1);
      expect(bobInfo.estimates?.create).toBeNull();
      expect(bobInfo.estimates?.revise).toBeNull();
    } finally {
      await h.cleanup();
    }
  });

  test('crash/restart persistence, pre_admission & needs_top_up checkpoint resume, and startup crash recovery to usage_unknown', async () => {
    const h = await withHarness();
    try {
      const alice = makeIdentity();

      // 1. Pre-admission save -> restart -> fund & admit -> resume_session(pending_action)
      const saved = await h.service.startSession(alice.pk, {
        mode: 'pre_admission',
        idempotencyKey: 'pre-1',
        maximum: '200',
        idea: 'A neon brick breaker game',
      });
      expect(saved.status).toBe('saved');
      if (saved.status !== 'saved') throw new Error('expected saved');

      h.restart();
      const pendingStatus = h.service.sessionStatus(alice.pk, {
        kind: 'pending_action',
        checkpointId: saved.checkpointId,
      });
      expect(pendingStatus.status).toBe('saved');

      await fundViaCashu(h.service, alice.pk, '300', 'tu-pre-1');
      const adm = h.service.fundedAdmission(alice.pk, {
        idempotencyKey: 'adm-pre-1',
        requestedCap: '200',
        unit: 'sat',
      });
      if (adm.status !== 'accepted') throw new Error('expected accepted');

      // Mismatched fingerprint denied
      const wrongFp = await h.service.resumeSession(alice.pk, {
        kind: 'pending_action',
        checkpointId: saved.checkpointId,
        expectedCheckpointVersion: 1,
        expectedSessionVersion: 0,
        idempotencyKey: 'res-wrong-fp',
        approvePendingAction: true,
        admissionReference: adm.admissionReference,
        pendingAction: {
          reference: saved.reference,
          fingerprint: 'f'.repeat(64),
          kind: 'start_session',
          maximum: '200',
        },
      });
      expect(wrongFp).toEqual({ status: 'denied', code: 'RESUME_PENDING_ACTION_MISMATCH' });

      // Valid resume completes generation
      const resumedStart = await h.service.resumeSession(alice.pk, {
        kind: 'pending_action',
        checkpointId: saved.checkpointId,
        expectedCheckpointVersion: 1,
        expectedSessionVersion: 0,
        idempotencyKey: 'res-pre-1',
        approvePendingAction: true,
        admissionReference: adm.admissionReference,
        pendingAction: {
          reference: saved.reference,
          fingerprint: saved.fingerprint,
          kind: 'start_session',
          maximum: '200',
        },
      });
      expect(resumedStart.status).toBe('completed');
      if (resumedStart.status !== 'completed') throw new Error('expected completed');

      // 2. Trigger needs_top_up on revise_session (remainingCap < 300) -> restart -> top_up + approve_session_cap -> resume_session
      const needsFunding = await h.service.reviseSession(alice.pk, {
        sessionId: resumedStart.sessionId,
        admissionReference: adm.admissionReference,
        idempotencyKey: 'rev-need-cap',
        expectedVersion: 1,
        maximum: '300',
        revision: 'Add power-ups and sound effects.',
      });
      expect(needsFunding.status).toBe('needs_top_up');
      if (needsFunding.status !== 'needs_top_up') throw new Error('expected needs_top_up');
      expect(needsFunding.code).toBe('ACTION_AFFORDABILITY_REQUIRED');
      expect(needsFunding.nextRequiredAction).toBe('top_up_and_approve_cap');

      // Incompatible runtime variant on restart denied with RESUME_COMPATIBILITY_DENIED
      const incompatWorker = new DeterministicFixtureWorkerAdapter({
        runtimeVariant: 'other-runtime-v99',
      });
      h.restart(incompatWorker);
      const incompatResume = await h.service.resumeSession(alice.pk, {
        sessionId: resumedStart.sessionId,
        checkpointId: needsFunding.checkpoint.reference,
        expectedSessionVersion: 1,
        expectedCheckpointVersion: 1,
        idempotencyKey: 'res-incompat',
        approvePendingAction: true,
        capApprovalReference: 'cap:missing',
        pendingAction: {
          reference: needsFunding.pendingActionReference,
          fingerprint: needsFunding.pendingActionFingerprint,
          kind: needsFunding.pendingActionKind,
          maximum: needsFunding.actionMaximum,
        },
      });
      expect(incompatResume).toEqual({ status: 'denied', code: 'RESUME_COMPATIBILITY_DENIED' });

      // Restart back on compatible runtime, fund & approve higher session cap
      h.restart();
      await fundViaCashu(h.service, alice.pk, '500', 'tu-cap-boost');
      const capUp = h.service.approveSessionCap(alice.pk, {
        sessionId: resumedStart.sessionId,
        admissionReference: adm.admissionReference,
        idempotencyKey: 'cap-boost-1',
        expectedApprovedCap: '200',
        maximum: '600',
        unit: 'sat',
      });
      if (capUp.status !== 'approved') throw new Error('expected approved');

      const restoredRevise = await h.service.resumeSession(alice.pk, {
        sessionId: resumedStart.sessionId,
        checkpointId: needsFunding.checkpoint.reference,
        expectedSessionVersion: 1,
        expectedCheckpointVersion: 1,
        idempotencyKey: 'res-cap-ok',
        approvePendingAction: true,
        capApprovalReference: capUp.approvalReference,
        pendingAction: {
          reference: needsFunding.pendingActionReference,
          fingerprint: needsFunding.pendingActionFingerprint,
          kind: needsFunding.pendingActionKind,
          maximum: needsFunding.actionMaximum,
        },
      });
      expect(restoredRevise).toEqual({
        status: 'restored',
        code: 'RESUME_RESTORED',
        sessionId: resumedStart.sessionId,
        checkpointId: needsFunding.checkpoint.reference,
        pendingActionReference: needsFunding.pendingActionReference,
      });

      const statusAfterResume = h.service.sessionStatus(alice.pk, {
        sessionId: resumedStart.sessionId,
      });
      expect(statusAfterResume.status).toBe('ok');
      if (statusAfterResume.status === 'ok') {
        expect(statusAfterResume.session.version).toBe(2);
        expect(statusAfterResume.session.verifiedArtifacts).toHaveLength(2);
      }

      // 3. Simulate mid-dispatch process crash: insert an active 'dispatching' action and restart DB
      const opCrash = `op:crash-${crypto.randomUUID()}`;
      h.store.db
        .query(
          `INSERT INTO session_actions
           (action_id, operation_id, session_id, owner_pubkey, idempotency_key, ordinal, kind, prompt,
            state, expected_version, result_version, maximum, confirmed_spend, usage_json, lines_json,
            profile_id, price_card_id, provider, model, reconciliation_state, reconciliation_evidence_id,
            diagnostic_code, duration_ms, created_at_ms, completed_at_ms)
           VALUES ('act:crash', ?, ?, ?, 'rev-crash', 3, 'revise', 'crash test', 'dispatching', 2, NULL,
                   '100', NULL, NULL, NULL, 'p', 'c', 'deterministic_fixture', 'm', 'not_required', NULL,
                   'none', NULL, ?, NULL)`,
        )
        .run(opCrash, resumedStart.sessionId, alice.pk, Date.now());
      h.store.db
        .query(`UPDATE sessions SET state = 'active', progress = 'running' WHERE session_id = ?`)
        .run(resumedStart.sessionId);

      // Reopen SQLite -> crash recovery fences session to usage_unknown
      h.restart();
      const postCrashStatus = h.service.sessionStatus(alice.pk, {
        sessionId: resumedStart.sessionId,
      });
      expect(postCrashStatus.status).toBe('ok');
      if (postCrashStatus.status === 'ok') {
        expect(postCrashStatus.session.state).toBe('usage_unknown');
        expect(postCrashStatus.session.nextAction).toBe('billing_reconciliation');
      }
      const blocked = await h.service.reviseSession(alice.pk, {
        sessionId: resumedStart.sessionId,
        admissionReference: adm.admissionReference,
        idempotencyKey: 'rev-after-crash',
        expectedVersion: 2,
        maximum: '100',
        revision: 'Should be blocked by usage_unknown fence',
      });
      expect(blocked).toEqual({ status: 'denied', code: 'BILLING_RECONCILIATION_REQUIRED' });
      const diag = h.service.operationDiagnostic(alice.pk, { operationId: opCrash });
      expect(diag.status).toBe('ok');
      if (diag.status === 'ok') expect(diag.category).toBe('local_recording_failure');
    } finally {
      await h.cleanup();
    }
  });

  test('worker failure, secret-redacted diagnostic, repairOperationId, provider non-acceptance, usage_unknown, and billing_invariant_failed', async () => {
    const h = await withHarness();
    try {
      const alice = makeIdentity();
      await fundViaCashu(h.service, alice.pk, '1000', 'tu-fail');
      const adm = h.service.fundedAdmission(alice.pk, {
        idempotencyKey: 'adm-fail',
        requestedCap: '800',
        unit: 'sat',
      });
      if (adm.status !== 'accepted') throw new Error('expected accepted');

      const ok = await h.service.startSession(alice.pk, {
        admissionReference: adm.admissionReference,
        idempotencyKey: 'start-ok',
        maximum: '200',
        idea: 'Working initial version',
      });
      if (ok.status !== 'completed' || !('code' in ok)) throw new Error('expected completed');

      // 1. Worker verification failure retains prior verified artifact & redacts secrets from diagnostic!
      h.worker.scriptNextExecution(() => ({
        status: 'failed',
        code: 'WORKER_OR_ARTIFACT_FAILED',
        category: 'verification_failure',
        stage: 'verify',
        message:
          'TS2345 failed near /Users/operator/secret/app.ts with token=sk-supersecret123 cashuBabc1234567890 nsec1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq',
        retryable: true,
        usage: [{ dimension: 'input_tokens', units: '100' }],
      }));
      const failedRev = await h.service.reviseSession(alice.pk, {
        sessionId: ok.sessionId,
        admissionReference: adm.admissionReference,
        idempotencyKey: 'rev-fail-1',
        expectedVersion: 1,
        maximum: '200',
        revision: 'Break TS compilation',
      });
      expect(failedRev.status).toBe('failed');
      if (failedRev.status !== 'failed') throw new Error('expected failed');
      expect(failedRev.code).toBe('WORKER_OR_ARTIFACT_FAILED');
      expect(failedRev.sessionVersion).toBe(1);
      expect(failedRev.artifactVersion).toBe(1);

      const diag = h.service.operationDiagnostic(alice.pk, { operationId: failedRev.operationId });
      expect(diag.status).toBe('ok');
      if (diag.status === 'ok') {
        expect(diag.message).not.toContain('sk-supersecret123');
        expect(diag.message).not.toContain('cashuBabc1234567890');
        expect(diag.message).not.toContain('nsec1');
        expect(diag.message).not.toContain('/Users/operator');
      }

      // Wrong repairOperationId denied before worker dispatch
      const badRepair = await h.service.reviseSession(alice.pk, {
        sessionId: ok.sessionId,
        admissionReference: adm.admissionReference,
        idempotencyKey: 'rev-bad-repair',
        expectedVersion: 1,
        maximum: '200',
        revision: 'Fix error',
        repairOperationId: 'op:does-not-exist',
      });
      expect(badRepair).toEqual({ status: 'denied', code: 'REPAIR_OPERATION_NOT_FOUND_OR_DENIED' });

      // Valid repairOperationId succeeds and advances version to 2
      const repaired = await h.service.reviseSession(alice.pk, {
        sessionId: ok.sessionId,
        admissionReference: adm.admissionReference,
        idempotencyKey: 'rev-good-repair',
        expectedVersion: 1,
        maximum: '200',
        revision: 'Fix the TS type error',
        repairOperationId: failedRev.operationId,
      });
      expect(repaired.status).toBe('completed');

      // 2. Proven non-acceptance charges 0 sat
      h.worker.scriptNextExecution(() => ({
        status: 'failed',
        code: 'PROVIDER_NOT_ACCEPTED',
        category: 'provider_error',
        stage: 'model',
        message: 'Upstream returned HTTP 503 before accepting request.',
        retryable: true,
      }));
      const nonAccepted = await h.service.reviseSession(alice.pk, {
        sessionId: ok.sessionId,
        admissionReference: adm.admissionReference,
        idempotencyKey: 'rev-non-accept',
        expectedVersion: 2,
        maximum: '100',
        revision: 'Try another change',
      });
      expect(nonAccepted.status).toBe('failed');
      if (nonAccepted.status === 'failed') {
        expect(nonAccepted.code).toBe('PROVIDER_NOT_ACCEPTED');
        expect(nonAccepted.confirmedSpend).toBe('0');
      }

      // 3. Billing invariant failure (usage exceeds action maximum) refuses debit and fences session
      h.worker.scriptNextExecution(async (req) => {
        const normal = await new DeterministicFixtureWorkerAdapter().execute(req);
        if (normal.status !== 'completed') return normal;
        return {
          ...normal,
          usage: [{ dimension: 'output_tokens', units: '500000' }],
        };
      });
      const balBeforeInvariant = h.service.accountStatus(alice.pk).settledBalance;
      const invariantFail = await h.service.reviseSession(alice.pk, {
        sessionId: ok.sessionId,
        admissionReference: adm.admissionReference,
        idempotencyKey: 'rev-inv-fail',
        expectedVersion: 2,
        maximum: '50',
        revision: 'Trigger billing invariant',
      });
      expect(invariantFail.status).toBe('billing_invariant_failed');
      expect(h.service.accountStatus(alice.pk).settledBalance).toBe(balBeforeInvariant);
    } finally {
      await h.cleanup();
    }
  });

  test('cross-identity isolation, body principal rejection, remix_import, immutable preview & user-signed NIP-5D publication', async () => {
    const h = await withHarness();
    try {
      const alice = makeIdentity();
      const bob = makeIdentity();

      // Strict schemas reject any body principal / owner override
      expect(() =>
        topUpInputSchema.parse({
          idempotencyKey: 'x',
          pmi: PMI_CASHU_V4_DIRECT,
          mode: 'transparent',
          amount: '100',
          principal: bob.pk,
        }),
      ).toThrow();
      expect(() =>
        fundedAdmissionInputSchema.parse({
          idempotencyKey: 'x',
          requestedCap: '100',
          unit: 'sat',
          owner: bob.pk,
        }),
      ).toThrow();
      expect(() =>
        startSessionInputSchema.parse({
          admissionReference: 'adm:1',
          idempotencyKey: 'x',
          maximum: '100',
          idea: 'hi',
          pubkey: bob.pk,
        }),
      ).toThrow();

      // 1. remix_import with chunked asset_part + signed NIP-5D manifest + naddr
      const remixHtml = new TextEncoder().encode(
        '<!doctype html><html><head><title>Original</title></head><body>Hi</body></html>',
      );
      const remixHash = sha256Hex(remixHtml);
      const remixD = 'orig-napplet';
      const signedOriginal = finalizeEvent(
        {
          kind: NAPPLET_KIND,
          created_at: Math.floor(Date.now() / 1000),
          tags: [
            ['d', remixD],
            ['title', 'Original App'],
            ['x', remixHash],
            ['m', 'text/html'],
            ['server', 'https://blossom.napplet.soy'],
          ],
          content: 'An original remixable napplet.',
        },
        bob.sk,
      );
      const originalNaddr = encodeAddress({
        kind: NAPPLET_KIND,
        pubkey: bob.pk,
        identifier: remixD,
      });

      const part1 = Buffer.from(remixHtml.slice(0, 32)).toString('base64');
      const part2 = Buffer.from(remixHtml.slice(32)).toString('base64');
      expect(
        await h.service.remixImport(alice.pk, {
          action: 'asset_part',
          eventId: signedOriginal.id,
          artifactHash: remixHash,
          index: 0,
          total: 2,
          data: part1,
        }),
      ).toMatchObject({ status: 'staged', received: 1, total: 2 });
      expect(
        await h.service.remixImport(alice.pk, {
          action: 'asset_part',
          eventId: signedOriginal.id,
          artifactHash: remixHash,
          index: 1,
          total: 2,
          data: part2,
        }),
      ).toMatchObject({ status: 'staged', received: 2, total: 2 });

      // Tampered manifest signature rejected
      const badRemix = await h.service.remixImport(alice.pk, {
        naddr: originalNaddr,
        event: { ...signedOriginal, sig: '0'.repeat(128) },
        assetUploaded: true,
      });
      expect(badRemix.code).toBe('REMIX_MANIFEST_SIGNATURE_INVALID');

      // Valid remix import produces Alice-owned remixReference
      const imported = await h.service.remixImport(alice.pk, {
        naddr: originalNaddr,
        event: signedOriginal,
        assetUploaded: true,
      });
      expect(imported.status).toBe('ok');
      expect(imported.assetVerified).toBe(true);
      const remixRef = String(imported.remixReference);

      // Fund Alice & Bob
      await fundViaCashu(h.service, alice.pk, '1000', 'tu-alice');
      await fundViaCashu(h.service, bob.pk, '1000', 'tu-bob');
      const admAlice = h.service.fundedAdmission(alice.pk, {
        idempotencyKey: 'adm-alice',
        requestedCap: '500',
        unit: 'sat',
      });
      const admBob = h.service.fundedAdmission(bob.pk, {
        idempotencyKey: 'adm-bob',
        requestedCap: '500',
        unit: 'sat',
      });
      if (admAlice.status !== 'accepted' || admBob.status !== 'accepted') {
        throw new Error('expected accepted');
      }

      // Bob CANNOT use Alice's remixReference!
      const bobStealRemix = await h.service.startSession(bob.pk, {
        admissionReference: admBob.admissionReference,
        idempotencyKey: 'bob-steal-remix',
        maximum: '200',
        idea: 'Steal remix',
        remixReference: remixRef,
      });
      expect(bobStealRemix).toEqual({ status: 'denied', code: 'REMIX_REFERENCE_NOT_FOUND_OR_DENIED' });

      // Alice generates using her own remixReference
      const session = await h.service.startSession(alice.pk, {
        admissionReference: admAlice.admissionReference,
        idempotencyKey: 'alice-remix-start',
        maximum: '200',
        idea: 'Add leaderboard to the original app',
        remixReference: remixRef,
      });
      if (session.status !== 'completed' || !('code' in session)) {
        throw new Error('expected completed');
      }

      // 2. Cross-identity isolation: Bob denied on EVERY Alice resource
      expect(h.service.sessionStatus(bob.pk, { sessionId: session.sessionId })).toEqual({
        status: 'not_found_or_denied',
      });
      expect(h.service.projects(bob.pk, { action: 'list' })).toEqual({
        status: 'ok',
        projects: [],
        nextCursor: null,
      });
      expect(h.service.projects(bob.pk, { action: 'get', id: session.sessionId })).toEqual({
        status: 'not_found_or_denied',
      });
      expect(
        h.service.projects(bob.pk, { action: 'rename', id: session.sessionId, title: 'Hacked' }),
      ).toEqual({ status: 'not_found_or_denied' });
      expect(h.service.projects(bob.pk, { action: 'costs', id: session.sessionId })).toEqual({
        status: 'not_found_or_denied',
      });
      expect(
        h.service.projects(bob.pk, {
          action: 'restore',
          id: session.sessionId,
          artifactId: session.artifactId!,
          expectedVersion: 1,
          idempotencyKey: 'bob-restore',
        }),
      ).toEqual({ status: 'not_found_or_denied' });
      expect(
        await h.service.reviseSession(bob.pk, {
          sessionId: session.sessionId,
          admissionReference: admBob.admissionReference,
          idempotencyKey: 'bob-rev',
          expectedVersion: 1,
          maximum: '200',
          revision: 'Hijack',
        }),
      ).toEqual({ status: 'denied', code: 'SESSION_NOT_FOUND_OR_DENIED' });
      expect(
        h.service.approveSessionCap(bob.pk, {
          sessionId: session.sessionId,
          admissionReference: admAlice.admissionReference,
          idempotencyKey: 'bob-cap',
          expectedApprovedCap: '500',
          maximum: '600',
          unit: 'sat',
        }),
      ).toEqual({ status: 'denied', code: 'SESSION_CAP_NOT_FOUND_OR_DENIED' });
      expect(
        h.service.preview(bob.pk, {
          action: 'descriptor',
          sessionId: session.sessionId,
          artifactId: session.artifactId!,
          runtimeVariant: h.worker.runtimeVariant,
        }).status,
      ).toBe('denied');
      expect(
        h.service.operationDiagnostic(bob.pk, { operationId: session.operationId }),
      ).toEqual({ status: 'not_found_or_denied' });

      // 3. Preview works for Alice, detects incompatible runtime, and rejects tampered bytes
      const desc = h.service.preview(alice.pk, {
        action: 'descriptor',
        sessionId: session.sessionId,
        artifactId: session.artifactId!,
        runtimeVariant: h.worker.runtimeVariant,
      });
      expect(desc.status).toBe('ready');
      expect(desc.nextAction).toBe('review_capabilities');

      const caps = h.service.preview(alice.pk, {
        action: 'review_capabilities',
        sessionId: session.sessionId,
        artifactId: session.artifactId!,
        runtimeVariant: h.worker.runtimeVariant,
      });
      expect(caps.status).toBe('ready');
      expect(caps.nextAction).toBe('sign_manifest');

      const wrongRt = h.service.preview(alice.pk, {
        action: 'descriptor',
        sessionId: session.sessionId,
        artifactId: session.artifactId!,
        runtimeVariant: 'wrong-runtime',
      });
      expect(wrongRt.status).toBe('incompatible');

      // 4. Publication: strictly user-signed NIP-5D manifest verification!
      const intent = await h.service.publication(alice.pk, {
        action: 'create_intent',
        sessionId: session.sessionId,
        artifactId: session.artifactId!,
        runtimeVariant: h.worker.runtimeVariant,
        idempotencyKey: 'pub-intent-1',
        purpose: 'Publish verified focus remix',
        consent: 'approved',
      });
      expect(intent.status).toBe('intent_ready');
      if (intent.status !== 'intent_ready' || !intent.manifestTemplate) {
        throw new Error('expected intent_ready with manifestTemplate');
      }

      // Bob cannot read or submit Alice's publication intent
      expect(
        await h.service.publication(bob.pk, { action: 'status', intentId: intent.intentId }),
      ).toEqual({ status: 'denied', code: 'PUBLICATION_NOT_FOUND_OR_DENIED' });

      const baseCommand = {
        commandId: 'cmd-1',
        intentId: intent.intentId,
        intentFingerprint: intent.fingerprint!,
        operationIds: { deploy: 'dep-1', ownerManifest: 'man-1', attestation: 'att-1' },
      };

      // Foreign signer (Bob signing Alice's intent) denied!
      const bobSigned = finalizeEvent(
        { ...intent.manifestTemplate, created_at: Math.floor(Date.now() / 1000) },
        bob.sk,
      );
      expect(
        await h.service.publication(alice.pk, {
          action: 'submit_signed_manifest',
          intentId: intent.intentId,
          command: baseCommand,
          event: bobSigned as never,
        }),
      ).toMatchObject({ status: 'denied', code: 'PUBLICATION_SIGNER_MISMATCH' });

      // Invalid Schnorr signature denied!
      const aliceSigned = finalizeEvent(
        { ...intent.manifestTemplate, created_at: Math.floor(Date.now() / 1000) },
        alice.sk,
      );
      expect(
        await h.service.publication(alice.pk, {
          action: 'submit_signed_manifest',
          intentId: intent.intentId,
          command: baseCommand,
          event: { ...aliceSigned, sig: 'a'.repeat(128) } as never,
        }),
      ).toMatchObject({ status: 'denied', code: 'PUBLICATION_SIGNATURE_INVALID' });

      // Wrong artifact hash `x` in Alice-signed manifest denied!
      const wrongHashEvent = finalizeEvent(
        {
          ...intent.manifestTemplate,
          tags: intent.manifestTemplate.tags.map((t) => (t[0] === 'x' ? ['x', '0'.repeat(64)] : t)),
          created_at: Math.floor(Date.now() / 1000),
        },
        alice.sk,
      );
      expect(
        await h.service.publication(alice.pk, {
          action: 'submit_signed_manifest',
          intentId: intent.intentId,
          command: baseCommand,
          event: wrongHashEvent as never,
        }),
      ).toMatchObject({ status: 'denied', code: 'PUBLICATION_ARTIFACT_MISMATCH' });

      // Valid owner-signed manifest with temporary relay failure -> publication_reconciliation_pending -> reconcile -> complete!
      h.relay.failNextPublish = true;
      const pendingPub = await h.service.publication(alice.pk, {
        action: 'submit_signed_manifest',
        intentId: intent.intentId,
        command: baseCommand,
        event: aliceSigned as never,
      });
      expect(pendingPub.status).toBe('publication_reconciliation_pending');

      const reconciled = await h.service.publication(alice.pk, {
        action: 'reconcile',
        intentId: intent.intentId,
      });
      expect(reconciled.status).toBe('complete');
      if (reconciled.status === 'complete') {
        expect(reconciled.ownerEventId).toBe(aliceSigned.id);
        expect(reconciled.safeRelayEvidenceCount).toBe(1);
        // Unverified manifest `server` tags must never be counted as confirmed Blossom uploads.
        expect(reconciled.safeServerEvidenceCount).toBe(0);
      }
      expect(h.relay.published).toHaveLength(1);
      expect(h.relay.published[0].id).toBe(aliceSigned.id);

      // Tampering stored artifact bytes on disk causes BOTH preview and new publication intents to fail closed!
      h.store.db
        .query(`UPDATE artifacts SET html_bytes = ? WHERE session_id = ? AND artifact_id = ?`)
        .run(new TextEncoder().encode('<html>tampered</html>'), session.sessionId, session.artifactId!);
      expect(
        h.service.preview(alice.pk, {
          action: 'descriptor',
          sessionId: session.sessionId,
          artifactId: session.artifactId!,
          runtimeVariant: h.worker.runtimeVariant,
        }),
      ).toEqual({ status: 'denied', safeReasonCode: 'preview_not_available', nextAction: 'preview' });
      expect(
        await h.service.publication(alice.pk, {
          action: 'create_intent',
          sessionId: session.sessionId,
          artifactId: session.artifactId!,
          runtimeVariant: h.worker.runtimeVariant,
          idempotencyKey: 'pub-tampered',
          purpose: 'Should fail integrity check',
          consent: 'approved',
        }),
      ).toEqual({ status: 'denied', code: 'PUBLICATION_ARTIFACT_INTEGRITY_FAILED' });
    } finally {
      await h.cleanup();
    }
  });

  test('CLI identity helper, production env refusal, and PM2 ecosystem config', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'soy-builder-cli-'));
    try {
      const keyPath = join(dir, 'identity');
      const idProc = Bun.spawn([process.execPath, 'services/builder-cvm/main.ts', '--identity'], {
        cwd: join(import.meta.dir, '../..'),
        env: { ...process.env, BUILDER_CVM_KEY_PATH: keyPath },
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [idCode, idOut] = await Promise.all([idProc.exited, new Response(idProc.stdout).text()]);
      expect(idCode).toBe(0);
      expect(idOut.trim()).toMatch(/^[a-f0-9]{64}$/);

      // Production mode MUST fail closed if BUILDER_CVM_DEV_FAUCET=1 is set!
      const badProd = Bun.spawn([process.execPath, 'services/builder-cvm/main.ts'], {
        cwd: join(import.meta.dir, '../..'),
        env: {
          ...process.env,
          BUILDER_CVM_MODE: 'production',
          BUILDER_CVM_DEV_FAUCET: '1',
          BUILDER_CVM_KEY_PATH: keyPath,
          BUILDER_CVM_DATA_PATH: join(dir, 'prod.sqlite'),
          BUILDER_CVM_RELAYS: 'ws://127.0.0.1:19998',
        },
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [badCode, badErr] = await Promise.all([
        badProd.exited,
        new Response(badProd.stderr).text(),
      ]);
      expect(badCode).not.toBe(0);
      expect(badErr).toContain('BUILDER_CVM_DEV_FAUCET=1 is forbidden');

      // PM2 config loads cleanly with secret-free defaults
      const req = createRequire(import.meta.url);
      const pm2Cfg = req('../../infra/builder-cvm.ecosystem.config.cjs') as {
        apps: Array<{ name: string; args: string[]; env: Record<string, string> }>;
      };
      expect(pm2Cfg.apps).toHaveLength(1);
      expect(pm2Cfg.apps[0].name).toBe('napplet-builder-cvm');
      expect(pm2Cfg.apps[0].args).toEqual(['services/builder-cvm/main.ts']);
      expect(pm2Cfg.apps[0].env.BUILDER_CVM_MODE).toBe('production');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('regression: top_up by topUpId rejects sat inflation / pmi / mode mismatch and short-circuits terminal states', async () => {
    const h = await withHarness();
    try {
      const alice = makeIdentity();

      // Issue a 10-sat Lightning invoice
      const pending = await h.service.topUp(
        alice.pk,
        { idempotencyKey: 'ln-10-init', pmi: PMI_LIGHTNING_BOLT11, mode: 'transparent', amount: '10' },
        { requestEventId: 'ev-ln-1', tags: buildLightningPaymentTags('transparent') },
      );
      expect('topUpId' in pending && pending.state === 'pending').toBe(true);
      if (!('topUpId' in pending)) throw new Error('expected topUpId');

      expect(h.lightning.markInvoicePaid(pending.topUpId)).toBe(true);

      // Attack 1: attempt to reconcile the 10-sat invoice with inflated amount "100000" under a new idempotencyKey
      const inflated = await h.service.topUp(
        alice.pk,
        {
          idempotencyKey: 'ln-10-inflate',
          topUpId: pending.topUpId,
          pmi: PMI_LIGHTNING_BOLT11,
          mode: 'transparent',
          amount: '100000',
        },
        { requestEventId: 'ev-ln-2', tags: buildLightningPaymentTags('transparent') },
      );
      expect(inflated).toMatchObject({ status: 'denied', code: 'TOP_UP_MISMATCH' });
      expect(h.service.accountStatus(alice.pk).settledBalance).toBe('0');

      // Attack 2: mismatched mode
      const wrongMode = await h.service.topUp(
        alice.pk,
        {
          idempotencyKey: 'ln-10-mode',
          topUpId: pending.topUpId,
          pmi: PMI_LIGHTNING_BOLT11,
          mode: 'explicit_gating',
          amount: '10',
        },
        { requestEventId: 'ev-ln-3', tags: buildLightningPaymentTags('explicit_gating') },
      );
      expect(wrongMode).toMatchObject({ status: 'denied', code: 'TOP_UP_MISMATCH' });

      // Attack 3: mismatched pmi
      const cashuFaucet = await h.service.developmentFaucet(alice.pk, { amount: '10' });
      const wrongPmi = await h.service.topUp(
        alice.pk,
        {
          idempotencyKey: 'ln-10-pmi',
          topUpId: pending.topUpId,
          pmi: PMI_CASHU_V4_DIRECT,
          mode: 'transparent',
          amount: '10',
        },
        {
          requestEventId: 'ev-ln-4',
          tags: buildCashuDirectPaymentTags(String(cashuFaucet.token), 'transparent'),
        },
      );
      expect(wrongPmi).toMatchObject({ status: 'denied', code: 'TOP_UP_MISMATCH' });
      expect(h.service.accountStatus(alice.pk).settledBalance).toBe('0');

      // Direct checkTopUp adapter also enforces exact invoice amount
      const directAdapterMismatch = await h.lightning.checkTopUp({
        ownerPubkey: alice.pk,
        topUpId: pending.topUpId,
        amountSat: 100000n,
      });
      expect(directAdapterMismatch.state).toBe('failed');
      expect(directAdapterMismatch.failureCode).toBe('TOP_UP_AMOUNT_MISMATCH');

      // Legitimate reconciliation credits exact persisted 10 sats
      const settled = await h.service.topUp(
        alice.pk,
        {
          idempotencyKey: 'ln-10-settle',
          topUpId: pending.topUpId,
          pmi: PMI_LIGHTNING_BOLT11,
          mode: 'transparent',
          amount: '10',
        },
        { requestEventId: 'ev-ln-5', tags: buildLightningPaymentTags('transparent') },
      );
      expect('state' in settled && settled.state === 'settled' && settled.amount === '10').toBe(true);
      expect(h.service.accountStatus(alice.pk).settledBalance).toBe('10');

      // Terminal-state re-poll with a brand-new idempotencyKey short-circuits without re-crediting
      const postTerminal = await h.service.topUp(
        alice.pk,
        {
          idempotencyKey: 'ln-10-post-terminal',
          topUpId: pending.topUpId,
          pmi: PMI_LIGHTNING_BOLT11,
          mode: 'transparent',
          amount: '10',
        },
        { requestEventId: 'ev-ln-6', tags: buildLightningPaymentTags('transparent') },
      );
      expect('state' in postTerminal && postTerminal.state === 'settled' && postTerminal.amount === '10').toBe(true);
      expect(h.service.accountStatus(alice.pk).settledBalance).toBe('10');

      // Post-terminal attempt with inflated amount is still denied
      const postTerminalInflate = await h.service.topUp(
        alice.pk,
        {
          idempotencyKey: 'ln-10-post-inflate',
          topUpId: pending.topUpId,
          pmi: PMI_LIGHTNING_BOLT11,
          mode: 'transparent',
          amount: '99999',
        },
        { requestEventId: 'ev-ln-7', tags: buildLightningPaymentTags('transparent') },
      );
      expect(postTerminalInflate).toMatchObject({ status: 'denied', code: 'TOP_UP_MISMATCH' });
    } finally {
      await h.cleanup();
    }
  });

  test('regression: Variant A resume guards (checkpoint/session states), admission-rebind denial, and interrupted resume_session crash recovery', async () => {
    const h = await withHarness();
    try {
      const alice = makeIdentity();
      await fundViaCashu(h.service, alice.pk, '1500', 'tu-guard');

      const adm1 = h.service.fundedAdmission(alice.pk, {
        idempotencyKey: 'adm-g1',
        requestedCap: '200',
        unit: 'sat',
      });
      const adm2 = h.service.fundedAdmission(alice.pk, {
        idempotencyKey: 'adm-g2',
        requestedCap: '400',
        unit: 'sat',
      });
      if (adm1.status !== 'accepted' || adm2.status !== 'accepted') throw new Error('expected accepted');

      const start = await h.service.startSession(alice.pk, {
        admissionReference: adm1.admissionReference,
        idempotencyKey: 'start-g1',
        maximum: '150',
        idea: 'Guard test app',
      });
      if (start.status !== 'completed' || !('code' in start)) throw new Error('expected completed');

      // 1. Attempting revise_session with a DIFFERENT unbound admission (adm2) must be denied (no stranded hold!)
      const rebindAttempt = await h.service.reviseSession(alice.pk, {
        sessionId: start.sessionId,
        admissionReference: adm2.admissionReference,
        idempotencyKey: 'rev-rebind-deny',
        expectedVersion: 1,
        maximum: '100',
        revision: 'Try switching admissions',
      });
      expect(rebindAttempt).toEqual({ status: 'denied', code: 'ADMISSION_NOT_FOUND_OR_DENIED' });
      const acctCheck = h.service.accountStatus(alice.pk);
      const sumHeld = acctCheck.admissions.reduce((acc, a) => acc + BigInt(a.heldAmount), 0n);
      expect(BigInt(acctCheck.heldBalance)).toBe(sumHeld);

      // 2. Trigger needs_top_up checkpoint, approve higher cap, then test Variant A state guards!
      const needCap = await h.service.reviseSession(alice.pk, {
        sessionId: start.sessionId,
        admissionReference: adm1.admissionReference,
        idempotencyKey: 'rev-g-needcap',
        expectedVersion: 1,
        maximum: '300',
        revision: 'Needs cap increase',
      });
      if (needCap.status !== 'needs_top_up') throw new Error('expected needs_top_up');

      const capUp = h.service.approveSessionCap(alice.pk, {
        sessionId: start.sessionId,
        admissionReference: adm1.admissionReference,
        idempotencyKey: 'cap-g-up',
        expectedApprovedCap: '200',
        maximum: '500',
        unit: 'sat',
      });
      if (capUp.status !== 'approved') throw new Error('expected approved');

      const resumeCmd = (key: string) => ({
        sessionId: start.sessionId,
        checkpointId: needCap.checkpoint.reference,
        expectedSessionVersion: 1,
        expectedCheckpointVersion: 1 as const,
        idempotencyKey: key,
        approvePendingAction: true as const,
        capApprovalReference: capUp.approvalReference,
        pendingAction: {
          reference: needCap.pendingActionReference,
          fingerprint: needCap.pendingActionFingerprint,
          kind: needCap.pendingActionKind,
          maximum: needCap.actionMaximum,
        },
      });

      // Reject Variant A when checkpoint state is 'bound', 'superseded', or 'failed'
      for (const badCpState of ['bound', 'superseded', 'failed'] as const) {
        h.store.db
          .query(`UPDATE checkpoints SET state = ? WHERE checkpoint_id = ?`)
          .run(badCpState, needCap.checkpoint.reference);
        expect(await h.service.resumeSession(alice.pk, resumeCmd(`res-bad-cp-${badCpState}`))).toEqual({
          status: 'denied',
          code: 'RESUME_STALE_OR_CONFLICTING',
        });
      }
      // Restore checkpoint state to needs_top_up and verify session state guards
      h.store.db
        .query(`UPDATE checkpoints SET state = 'needs_top_up' WHERE checkpoint_id = ?`)
        .run(needCap.checkpoint.reference);
      for (const badSesState of ['active', 'usage_unknown', 'billing_invariant_failed'] as const) {
        h.store.db
          .query(`UPDATE sessions SET state = ? WHERE session_id = ?`)
          .run(badSesState, start.sessionId);
        expect(
          await h.service.resumeSession(alice.pk, resumeCmd(`res-bad-ses-${badSesState}`)),
        ).toEqual({
          status: 'denied',
          code: 'RESUME_STALE_OR_CONFLICTING',
        });
      }

      // 3. Simulate crash mid-resume_session (Variant A): session_action 'dispatching' with tool_name='resume_session',
      // idempotency record 'pending', and checkpoint 'bound' -> restart DB -> recovers cleanly!
      h.store.db
        .query(`UPDATE sessions SET state = 'needs_top_up' WHERE session_id = ?`)
        .run(start.sessionId);

      // Prepare Variant A directly inside store (leaving action in 'dispatching' as if process died before worker finished!)
      const crashResumeKey = 'res-crash-mid-dispatch';
      const crashCmd = resumeCmd(crashResumeKey);
      const { canonicalJson, sha256Hex: hashFn } = await import('./crypto-utils.ts');
      const prep = h.store.prepareResumeAtomic({
        ownerPubkey: alice.pk,
        args: crashCmd,
        requestHash: hashFn(canonicalJson(crashCmd)),
        currentRuntimeVariant: h.worker.runtimeVariant,
        profileId: h.worker.modelProfile.id,
        priceCardId: h.worker.priceCard.id,
        provider: h.worker.modelProfile.provider,
        model: h.worker.modelProfile.model,
      });
      expect(prep.kind).toBe('ready_session_checkpoint');

      // Crash and reopen SQLite!
      h.restart();

      // Checkpoint must no longer be stuck in 'bound'
      const cpAfterCrash = h.store.db
        .query(`SELECT state FROM checkpoints WHERE checkpoint_id = ?`)
        .get(needCap.checkpoint.reference) as { state: string };
      expect(cpAfterCrash.state).toBe('reconciliation_pending');

      // Replaying exact resume_session returns the recovered RESUME_ACTION_RECONCILIATION without re-dispatching!
      const callsBefore = h.worker.calls;
      const replayedAfterCrash = await h.service.resumeSession(alice.pk, crashCmd);
      expect(replayedAfterCrash).toEqual({
        status: 'reconciliation_pending',
        code: 'RESUME_ACTION_RECONCILIATION',
        sessionId: start.sessionId,
        checkpointId: needCap.checkpoint.reference,
        pendingActionReference: needCap.pendingActionReference,
      });
      expect(h.worker.calls).toBe(callsBefore);
    } finally {
      await h.cleanup();
    }
  });
});
