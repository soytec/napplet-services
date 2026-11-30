import { describe, expect, test } from 'bun:test';
import {
  assertCompatibleContractVersion,
  CATALOG_SSR_CONTRACT_VERSION,
  CONTRACT_VERSION_HEADER,
  HOSTED_STUDIO_CONTRACT_VERSION,
  SERVICE_CONTRACTS_VERSION,
} from './version.ts';
import { createCatalogReadClient, CatalogReadError, CATALOG_SSR_ROUTES } from './ssr.ts';
import { OG_VERSION, publicDetailPath, publicLink } from './public-model.ts';
import { draftPreviewRevisionSchema } from './studio/preview-contract.ts';
import { hostedStudioClient, parseSseChunk, studioStreamEventSchema } from './studio/hosted-client.ts';
import { providers, validEndpoint } from './studio/connections-model.ts';
import { normalizeTarget } from './moderation.ts';
import {
  buildCashuDirectPaymentTags,
  buildLightningPaymentTags,
  createBuilderCvmClient,
  extractBuilderToolResult,
  NAPPLET_CVM_PROTOCOL,
  parseBuilderAnnouncementTags,
  PMI_CASHU_V4_DIRECT,
  PMI_LIGHTNING_BOLT11,
  topUpInputSchema,
} from './builder-cvm/index.ts';
import { verifyContracts } from '../../../scripts/verify-contracts.ts';

describe('@soytec/service-contracts', () => {
  test('contract version handshake enforces compatibility bounds', () => {
    const valid = {
      service: 'catalog-api' as const,
      contractVersion: CATALOG_SSR_CONTRACT_VERSION,
      minSupportedVersion: 1,
      packageVersion: SERVICE_CONTRACTS_VERSION,
      capabilities: ['ssr-read', 'contract-handshake'],
    };
    expect(assertCompatibleContractVersion(valid, 1)).toEqual(valid);
    expect(() => assertCompatibleContractVersion(valid, 2)).toThrow('Incompatible catalog-api');
    expect(() =>
      assertCompatibleContractVersion({ ...valid, minSupportedVersion: 2, contractVersion: 3 }, 1),
    ).toThrow('Incompatible catalog-api');
  });

  test('CatalogReadClient enforces loopback origin by default and validates contract headers', async () => {
    expect(() => createCatalogReadClient({ baseUrl: 'https://napplet.soy' })).toThrow(
      'restricted to loopback',
    );
    expect(() => createCatalogReadClient({ baseUrl: 'http://user:pass@127.0.0.1:19350' })).toThrow(
      'credentials',
    );

    const seenHeaders: Record<string, string | null> = {};
    const client = createCatalogReadClient({
      baseUrl: 'http://127.0.0.1:19350',
      fetch: async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        const h = new Headers(init?.headers);
        seenHeaders.version = h.get(CONTRACT_VERSION_HEADER);
        if (url.pathname === CATALOG_SSR_ROUTES.contract) {
          return Response.json(
            {
              service: 'catalog-api',
              contractVersion: 1,
              minSupportedVersion: 1,
              packageVersion: SERVICE_CONTRACTS_VERSION,
              capabilities: ['ssr-read'],
            },
            { headers: { [CONTRACT_VERSION_HEADER]: '1' } },
          );
        }
        return Response.json({ error: 'Not found' }, { status: 404 });
      },
    });
    const hs = await client.handshake();
    expect(hs.service).toBe('catalog-api');
    expect(seenHeaders.version).toBe('1');

    const mismatchClient = createCatalogReadClient({
      baseUrl: 'http://127.0.0.1:19350',
      fetch: async () =>
        Response.json(
          { error: 'Upgrade required', code: 'CONTRACT_VERSION_MISMATCH' },
          { status: 426, headers: { [CONTRACT_VERSION_HEADER]: '2' } },
        ),
    });
    await expect(mismatchClient.handshake()).rejects.toBeInstanceOf(CatalogReadError);
  });

  test('Hosted Studio contracts validate SSE frames, draft previews, endpoints, and canonical HTTPS origin', () => {
    const events: unknown[] = [];
    const remainder = parseSseChunk(
      'event: stage\ndata: {"type":"stage","projectId":"p1","phase":"editing","stage":"Writing"}\n\n: keepalive\n\ndata: partial',
      (e) => events.push(e),
    );
    expect(remainder).toBe('data: partial');
    expect(events).toHaveLength(1);
    expect(studioStreamEventSchema.parse(events[0])).toEqual({
      type: 'stage',
      projectId: 'p1',
      phase: 'editing',
      stage: 'Writing',
    });

    expect(validEndpoint(providers.openrouter.url)).toBe(true);
    expect(validEndpoint('http://example.com/v1')).toBe(false);
    expect(validEndpoint('http://127.0.0.1:11434/v1')).toBe(true);
    expect(HOSTED_STUDIO_CONTRACT_VERSION).toBe(1);

    const preview = draftPreviewRevisionSchema.parse({
      id: 'a'.repeat(64),
      title: 'Draft',
      artifactHash: 'b'.repeat(64),
      hostIdentity: 'draft-1',
      requires: ['canvas'],
      relays: ['wss://napplet.soy/relay'],
      servers: ['https://blossom.napplet.soy'],
      uploadServers: ['https://blossom.napplet.soy'],
      assets: [{ hash: 'c'.repeat(64), mime: 'image/png' }],
    });
    expect(preview.assets[0].mime).toBe('image/png');

    expect(() =>
      hostedStudioClient('http://napplet.soy', {
        pubkey: 'a'.repeat(64),
        currentPubkey: () => 'a'.repeat(64),
        sign: async () => {
          throw new Error('unused');
        },
      }),
    ).toThrow('canonical HTTPS origin');
  });

  test('hostedStudioClient.subscribe stops retrying immediately on HTTP 426 contract mismatch', async () => {
    const pubkey = 'a'.repeat(64);
    let eventCalls = 0;
    const errors: Error[] = [];
    const client = hostedStudioClient(
      'https://napplet.soy',
      {
        pubkey,
        currentPubkey: () => pubkey,
        sign: async (_pk, template) => ({
          ...template,
          pubkey,
          id: 'b'.repeat(64),
          sig: 'c'.repeat(128),
        }),
      },
      async (input) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        if (url.pathname === '/api/studio/session') {
          return Response.json({ token: 'd'.repeat(64), expires: Date.now() + 60000 });
        }
        if (url.pathname === '/api/studio/events') {
          eventCalls++;
          return Response.json(
            { error: 'Unsupported Studio contract version.', code: 'CONTRACT_VERSION_MISMATCH' },
            { status: 426 },
          );
        }
        return Response.json({ error: 'Not found' }, { status: 404 });
      },
    );
    const stop = client.subscribe!(
      () => {},
      (err) => errors.push(err),
    );
    try {
      await new Promise((r) => setTimeout(r, 80));
      expect(eventCalls).toBe(1);
      expect(errors).toHaveLength(1);
      expect(errors[0].message).toContain('Unsupported Studio contract version.');
    } finally {
      stop();
      await client.close();
    }
  });

  test('public catalog link/detail helpers and moderation target normalization are deterministic', () => {
    const rev = 'd'.repeat(64);
    expect(OG_VERSION).toBe('4');
    expect(publicLink({ naddr: null, revisionId: rev })).toEqual({
      to: '/r/$snapshot',
      params: { snapshot: rev },
    });
    expect(publicDetailPath({ naddr: null, revisionId: rev })).toBe(`/r/${rev}`);
    expect(normalizeTarget('pubkey', rev)).toBe(rev);
  });

  test('builder-cvm browser contracts validate CEP-8 tags, announcements, strict schemas, and client wrapper', async () => {
    expect(NAPPLET_CVM_PROTOCOL).toBe('napplet-cvm-v1');
    expect(() =>
      topUpInputSchema.parse({
        idempotencyKey: 'k1',
        pmi: PMI_CASHU_V4_DIRECT,
        mode: 'transparent',
        amount: '500',
        principal: 'a'.repeat(64),
      }),
    ).toThrow();
    expect(() =>
      topUpInputSchema.parse({
        idempotencyKey: 'k1',
        pmi: PMI_CASHU_V4_DIRECT,
        mode: 'transparent',
        amount: '500',
        credits: '500',
      }),
    ).toThrow();

    const tags = buildCashuDirectPaymentTags('cashuBtoken123', 'explicit_gating');
    expect(tags).toEqual([
      ['pmi', PMI_CASHU_V4_DIRECT],
      ['payment_interaction', 'explicit_gating'],
      ['direct_payment', PMI_CASHU_V4_DIRECT, 'cashuBtoken123'],
    ]);
    expect(buildLightningPaymentTags('transparent')).toEqual([
      ['pmi', PMI_LIGHTNING_BOLT11],
      ['payment_interaction', 'transparent'],
    ]);

    const parsed = parseBuilderAnnouncementTags([
      ['pmi', PMI_CASHU_V4_DIRECT],
      ['pmi', PMI_LIGHTNING_BOLT11],
      ['payment_interaction', 'transparent'],
      ['payment_interaction', 'explicit_gating'],
      ['cap', 'top_up', '100-100000', 'sat'],
      ['i', 'b'.repeat(64), 'start_session'],
      ['k', 'io.contextvm/common-schema'],
      ['t', 'napplet-cvm-v1'],
    ]);
    expect(parsed.pmis).toEqual([PMI_CASHU_V4_DIRECT, PMI_LIGHTNING_BOLT11]);
    expect(parsed.topUpCap).toEqual({ minimum: '100', maximum: '100000', unit: 'sat' });
    expect(parsed.commonSchemas.start_session).toBe('b'.repeat(64));
    expect(parsed.hasCommonSchemaMarker).toBe(true);
    expect(parsed.categories).toEqual(['napplet-cvm-v1']);

    let capturedTags: string[][] | undefined;
    const client = createBuilderCvmClient({
      async callTool(name, _args, options) {
        capturedTags = options?.eventTags;
        if (name === 'top_up') {
          return {
            structuredContent: {
              topUpId: 'tu-1',
              state: 'settled',
              amount: '500',
              unit: 'sat',
              paymentInteraction: 'transparent',
            },
            content: [],
          };
        }
        return { isError: true, content: [{ type: 'text', text: 'boom' }] };
      },
    });
    const res = await client.topUp(
      { idempotencyKey: 'tu-k1', pmi: PMI_CASHU_V4_DIRECT, mode: 'transparent', amount: '500' },
      { cashuToken: 'cashuBsecret' },
    );
    expect('topUpId' in res && res.state).toBe('settled');
    expect(capturedTags).toEqual(buildCashuDirectPaymentTags('cashuBsecret', 'transparent'));
    expect(() =>
      extractBuilderToolResult({ isError: true, content: [{ type: 'text', text: 'failed' }] }),
    ).toThrow('failed');
  });

  test('packed @soytec/service-contracts passes browser-safety, Bun.build(browser), and external consumer tsc', async () => {
    await verifyContracts({ skipBuild: false });
  }, 30000);
});
