import { chmod, mkdir, open, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { PrivateKeySigner } from '@contextvm/sdk/signer';
import { generateSecretKey } from 'nostr-tools';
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

export async function loadOrCreateBuilderIdentity(keyPath: string): Promise<PrivateKeySigner> {
  await mkdir(dirname(keyPath), { recursive: true, mode: 0o700 });
  try {
    const handle = await open(keyPath, 'wx', 0o600);
    try {
      await handle.writeFile(Buffer.from(generateSecretKey()).toString('hex'));
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  await chmod(keyPath, 0o600);
  const secret = (await readFile(keyPath, 'utf8')).trim();
  if (!/^[a-f0-9]{64}$/.test(secret)) {
    throw new Error('Invalid Builder CVM identity key file (expected 64 lowercase hex chars).');
  }
  return new PrivateKeySigner(secret);
}

function splitCsv(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function parsePositiveBigIntEnv(name: string, fallback: bigint): bigint {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  if (!/^[1-9][0-9]*$/.test(raw)) {
    throw new Error(`Invalid integer sat configuration for ${name}.`);
  }
  return BigInt(raw);
}

export async function startBuilderCvmFromEnv() {
  const root = resolve(import.meta.dir, '../..');
  const mode: 'development' | 'production' =
    process.env.BUILDER_CVM_MODE === 'development' ? 'development' : 'production';
  const keyPath =
    process.env.BUILDER_CVM_KEY_PATH || resolve(root, '.local/builder-cvm/identity');
  const dataPath =
    process.env.BUILDER_CVM_DATA_PATH || resolve(root, '.local/builder-cvm/builder.sqlite');
  const relays = splitCsv(process.env.BUILDER_CVM_RELAYS);
  const publicRelays = splitCsv(process.env.BUILDER_CVM_PUBLIC_RELAYS);
  const publicationRelays = splitCsv(process.env.BUILDER_CVM_PUBLICATION_RELAYS);
  const blossomServers = splitCsv(process.env.BUILDER_CVM_BLOSSOM_SERVERS);
  const announce = process.env.BUILDER_CVM_ANNOUNCE === '1';
  const allowDevelopmentFaucet =
    mode === 'development' && process.env.BUILDER_CVM_DEV_FAUCET === '1';

  if (mode === 'production' && process.env.BUILDER_CVM_DEV_FAUCET === '1') {
    throw new Error('BUILDER_CVM_DEV_FAUCET=1 is forbidden when BUILDER_CVM_MODE=production.');
  }

  const signer = await loadOrCreateBuilderIdentity(keyPath);
  const store = new BuilderCvmStore(dataPath);

  const payments = new BuilderPaymentRegistry(
    mode === 'development'
      ? [new TestCashuPaymentAdapter(), new TestLightningPaymentAdapter()]
      : [new CashuMintPaymentAdapter(), new LightningBolt11PaymentAdapter()],
  );

  // Fixture worker is permitted only in development mode unless explicitly certified via HostedStudioWorkerAdapter.
  if (mode === 'production' && process.env.BUILDER_CVM_ALLOW_UNCONFIGURED_WORKER !== '1') {
    store.close();
    throw new Error(
      'Production mode requires an operator-configured HostedStudioWorkerAdapter and certified payment rails. See services/builder-cvm/README.md.',
    );
  }

  const worker = new DeterministicFixtureWorkerAdapter();
  const relayPubTarget = publicationRelays.length ? publicationRelays : relays;
  const service = new BuilderCvmService({
    mode,
    store,
    worker,
    payments,
    publicationRelays: relayPubTarget.length
      ? new NostrRelayPublicationPort(relayPubTarget)
      : undefined,
    blossomServers: blossomServers.length ? blossomServers : ['https://blossom.napplet.soy'],
    allowDevelopmentFaucet,
    enablePublication: process.env.BUILDER_CVM_ENABLE_PUBLICATION === '1' || mode === 'development',
    minimumTopUpSat: parsePositiveBigIntEnv('BUILDER_CVM_MIN_TOP_UP_SAT', 10n),
    maximumTopUpSat: parsePositiveBigIntEnv('BUILDER_CVM_MAX_TOP_UP_SAT', 100_000n),
    minActionCapSat: parsePositiveBigIntEnv('BUILDER_CVM_MIN_ACTION_CAP_SAT', 10n),
    defaultActionCapSat: parsePositiveBigIntEnv('BUILDER_CVM_DEFAULT_ACTION_CAP_SAT', 2_000n),
    maxActionCapSat: parsePositiveBigIntEnv('BUILDER_CVM_MAX_ACTION_CAP_SAT', 50_000n),
  });

  const running = await startBuilderCvmServer({
    service,
    signer,
    relays,
    publicRelays: publicRelays.length ? publicRelays : relays,
    announce,
    serverName: process.env.BUILDER_CVM_SERVER_NAME || 'Soytec Napplet Market Builder CVM',
    serverWebsite: process.env.BUILDER_CVM_SERVER_WEBSITE || 'https://napplet.soy',
    logLevel: (process.env.BUILDER_CVM_LOG_LEVEL as 'warn' | 'info' | 'silent' | undefined) ?? 'warn',
  });

  console.log(`Builder CVM (${mode}) listening as ${running.pubkey}`);
  return {
    ...running,
    service,
    store,
    close: async () => {
      await running.close();
      store.close();
    },
  };
}

if (import.meta.main) {
  try {
    const root = resolve(import.meta.dir, '../..');
    const keyPath =
      process.env.BUILDER_CVM_KEY_PATH || resolve(root, '.local/builder-cvm/identity');
    if (process.argv.includes('--identity')) {
      const signer = await loadOrCreateBuilderIdentity(keyPath);
      console.log(await signer.getPublicKey());
    } else {
      const running = await startBuilderCvmFromEnv();
      for (const signal of ['SIGINT', 'SIGTERM'] as const) {
        process.once(signal, () => {
          void running.close().finally(() => process.exit(0));
        });
      }
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
