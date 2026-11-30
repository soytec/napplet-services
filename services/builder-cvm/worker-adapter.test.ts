import { describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DiagnosticError } from '@soytec/protocol/diagnostics';
import { Connections } from '../../apps/studio/connections.ts';
import type { ContainerJobs } from '../../apps/studio/hosting/container.ts';
import { sha256Hex } from './crypto-utils.ts';
import {
  DEFAULT_FIXTURE_MODEL_PROFILE,
  DEFAULT_FIXTURE_PRICE_CARD,
  HostedStudioWorkerAdapter,
} from './worker-adapter.ts';

describe('HostedStudioWorkerAdapter', () => {
  test('bridges generation, isolated verification, and checkReportSchema via HostedTools + ContainerJobs', async () => {
    const connDir = await mkdtemp(join(tmpdir(), 'soy-builder-conn-'));
    try {
      const connections = new Connections(connDir);
      await connections.initialize({ key: 'test-key-not-used-over-network', model: 'gpt-4o-mini' });

      const builtHtml = '<!doctype html><html><head><title>Isolated App</title></head><body>OK</body></html>';
      const builtBytes = new TextEncoder().encode(builtHtml);
      const calls: string[] = [];

      const mockJobs: Pick<ContainerJobs, 'run'> = {
        async run(files, command, options) {
          calls.push(command.join(' '));
          if (command.includes('/opt/studio/job-entry.js')) {
            options.onLine?.('SOY_AGENT:' + JSON.stringify({ type: 'text', text: 'Updated index.html' }));
            options.onLine?.('SOY_AGENT:' + JSON.stringify({ type: 'usage', cost: 0.01 }));
            const nextFiles: Record<string, string> = {
              ...files,
              'index.html': Buffer.from(builtBytes).toString('base64'),
            };
            return {
              files: nextFiles,
              output: 'agent completed',
            };
          }
          if (command[0] === '/opt/studio/capture') {
            const report = {
              profile: 'standalone',
              browser: 'chromium',
              warnings: [],
            };
            const captureFiles: Record<string, string> = {
              '.studio-result/result.json': Buffer.from(JSON.stringify(report), 'utf8').toString('base64'),
            };
            return {
              files: captureFiles,
              output: 'capture ok',
            };
          }
          throw new Error(`Unexpected container command: ${command.join(' ')}`);
        },
      };

      const adapter = new HostedStudioWorkerAdapter({
        jobs: mockJobs,
        connections,
        modelProfile: { ...DEFAULT_FIXTURE_MODEL_PROFILE, provider: 'openai_responses', model: 'gpt-4o-mini' },
        priceCard: DEFAULT_FIXTURE_PRICE_CARD,
        selectProfile: async () => null,
        inspect: async (root, network, pubkey) => ({
          root,
          plan: {
            network,
            pubkey,
            identifier: 'isolated-app',
            title: 'Isolated App',
            description: 'Verified inside isolated Docker worker',
            license: 'MIT',
            requires: ['canvas'],
            optionalDomains: ['nostr'],
            topics: [],
            servers: [],
            targets: {
              relay: 'wss://napplet.soy/relay',
              blossom: 'https://blossom.napplet.soy',
              grasp: 'https://git.napplet.soy',
              site: 'https://napplet.soy',
              mirrors: [],
            },
            files: [{ path: 'index.html', hash: sha256Hex(builtBytes), size: builtBytes.byteLength }],
            artifactHash: sha256Hex(builtBytes),
            sourceBytes: builtBytes.byteLength,
            sourceCommit: 'a'.repeat(40),
          },
          contents: new Map([['index.html', builtBytes]]),
          fingerprint: sha256Hex(builtBytes),
          repository: undefined,
        }),
      });

      const result = await adapter.execute({
        kind: 'create',
        sessionId: 'ses:1',
        operationId: 'op:1',
        prompt: 'Build an isolated canvas app',
        maximumSat: 500n,
        expectedVersion: 0,
        ownerPubkey: 'a'.repeat(64),
        remixHtmlBytes: null,
        currentArtifact: null,
      });

      expect(result.status).toBe('completed');
      if (result.status !== 'completed') throw new Error('expected completed');
      expect(calls).toEqual(['bun --no-env-file /opt/studio/job-entry.js', '/opt/studio/capture']);
      expect(result.artifact.aggregateSha256).toBe(sha256Hex(builtBytes));
      expect(result.artifact.title).toBe('Isolated App');
      expect(result.artifact.requiredCapabilities.map((c) => c.capability)).toEqual(['canvas']);
      expect(result.artifact.optionalCapabilities.map((c) => c.capability)).toEqual(['nostr']);
    } finally {
      await rm(connDir, { recursive: true, force: true });
    }
  });

  test('maps STUDIO_TIMEOUT without observed usage to usage_unknown and STUDIO_PROFILE to non-retryable failure', async () => {
    const connDir = await mkdtemp(join(tmpdir(), 'soy-builder-conn-err-'));
    try {
      const connections = new Connections(connDir);
      await connections.initialize({ key: 'test-key', model: 'gpt-4o-mini' });

      const timeoutAdapter = new HostedStudioWorkerAdapter({
        jobs: {
          async run() {
            return {
              files: {},
              output: 'timed out',
              failure: new DiagnosticError('STUDIO_TIMEOUT', 'Worker exceeded deadline'),
            };
          },
        },
        connections,
        modelProfile: DEFAULT_FIXTURE_MODEL_PROFILE,
        priceCard: DEFAULT_FIXTURE_PRICE_CARD,
        selectProfile: async () => null,
      });

      const timedOut = await timeoutAdapter.execute({
        kind: 'create',
        sessionId: 'ses:t',
        operationId: 'op:t',
        prompt: 'Slow job',
        maximumSat: 500n,
        expectedVersion: 0,
        ownerPubkey: 'b'.repeat(64),
        remixHtmlBytes: null,
        currentArtifact: null,
      });
      expect(timedOut.status).toBe('usage_unknown');
      if (timedOut.status === 'usage_unknown') expect(timedOut.category).toBe('timeout');

      const profileAdapter = new HostedStudioWorkerAdapter({
        jobs: { async run() { throw new Error('must not run container on missing profile'); } },
        connections,
        modelProfile: DEFAULT_FIXTURE_MODEL_PROFILE,
        priceCard: DEFAULT_FIXTURE_PRICE_CARD,
        selectProfile: async () => {
          throw new DiagnosticError('STUDIO_PROFILE', 'Missing operator dependency profile');
        },
      });
      const missingProfile = await profileAdapter.execute({
        kind: 'create',
        sessionId: 'ses:p',
        operationId: 'op:p',
        prompt: 'Custom deps',
        maximumSat: 500n,
        expectedVersion: 0,
        ownerPubkey: 'b'.repeat(64),
        remixHtmlBytes: null,
        currentArtifact: null,
      });
      expect(missingProfile.status).toBe('failed');
      if (missingProfile.status === 'failed') {
        expect(missingProfile.code).toBe('WORKER_OR_ARTIFACT_FAILED');
        expect(missingProfile.retryable).toBe(false);
      }

      // Verify hostile sourceFiles paths (traversal, .git, backslash, NUL, leading slash) are never written!
      const seenFiles: string[] = [];
      const containmentAdapter = new HostedStudioWorkerAdapter({
        jobs: {
          async run(files, command) {
            if (command.includes('/opt/studio/job-entry.js')) {
              seenFiles.push(...Object.keys(files));
              return { files, output: 'ok' };
            }
            return {
              files: {
                '.studio-result/result.json': Buffer.from(
                  JSON.stringify({ profile: 'standalone', browser: 'chromium' }),
                ).toString('base64'),
              },
              output: 'ok',
            };
          },
        },
        connections,
        modelProfile: DEFAULT_FIXTURE_MODEL_PROFILE,
        priceCard: DEFAULT_FIXTURE_PRICE_CARD,
        selectProfile: async () => null,
        inspect: async (root, network, pubkey) => {
          const safeBytes = new TextEncoder().encode('<!doctype html><html><body>Safe</body></html>');
          return {
            root,
            plan: {
              network,
              pubkey,
              identifier: 'safe-app',
              title: 'Safe',
              description: 'Safe',
              license: 'MIT',
              requires: [],
              topics: [],
              servers: [],
              targets: {
                relay: 'wss://napplet.soy/relay',
                blossom: 'https://blossom.napplet.soy',
                grasp: 'https://git.napplet.soy',
                site: 'https://napplet.soy',
                mirrors: [],
              },
              files: [{ path: 'index.html', hash: sha256Hex(safeBytes), size: safeBytes.byteLength }],
              artifactHash: sha256Hex(safeBytes),
              sourceBytes: safeBytes.byteLength,
              sourceCommit: 'a'.repeat(40),
            },
            contents: new Map([['index.html', safeBytes]]),
            fingerprint: sha256Hex(safeBytes),
            repository: undefined,
          };
        },
      });

      const safeHtml = new TextEncoder().encode('<!doctype html><html><body>Safe</body></html>');
      const contained = await containmentAdapter.execute({
        kind: 'revise',
        sessionId: 'ses:c',
        operationId: 'op:c',
        prompt: 'Revise safely',
        maximumSat: 500n,
        expectedVersion: 1,
        ownerPubkey: 'c'.repeat(64),
        remixHtmlBytes: null,
        currentArtifact: {
          artifactId: `artifact:sha256:${sha256Hex(safeHtml)}`,
          sessionId: 'ses:c',
          ownerPubkey: 'c'.repeat(64),
          artifactVersion: 1,
          aggregateSha256: sha256Hex(safeHtml),
          runtimeVariant: 'soytec-hosted-docker-v1',
          title: 'Safe',
          description: 'Safe',
          htmlBytes: safeHtml,
          files: [],
          requiredCapabilities: [],
          optionalCapabilities: [],
          capabilityDigest: '0'.repeat(64),
          sourceFiles: {
            'index.html': '<!doctype html><html><body>Safe</body></html>',
            '../outside.txt': 'escape',
            '/etc/passwd': 'abs',
            '.git/config': 'poisoned',
            'a\\b.txt': 'backslash',
            'null\0byte.txt': 'nul',
          },
          createdAtMs: Date.now(),
        },
      });
      expect(contained.status).toBe('completed');
      expect(seenFiles).toEqual(['index.html']);
    } finally {
      await rm(connDir, { recursive: true, force: true });
    }
  });
});
