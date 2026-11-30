import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { sourceGit } from '@soytec/creator/grasp';
import { inspectProject } from '@soytec/creator/publish/project';
import { checkReportSchema } from '@soytec/creator/publish/check-report';
import { DiagnosticError } from '@soytec/protocol/diagnostics';
import { ContainerJobs, jobPath } from '../../apps/studio/hosting/container.ts';
import { HostedTools } from '../../apps/studio/hosting/runner.ts';
import { selectToolchainProfile } from '../../apps/studio/hosting/toolchain-profile.ts';
import { validateCaptureSize } from '../../apps/studio/publish-check.ts';
import type { Connections } from '../../apps/studio/connections.ts';
import {
  redactDiagnosticMessage,
  sha256Hex,
  type BuilderPriceCard,
  type UsageMeasurement,
} from './crypto-utils.ts';
import type {
  ArtifactCapabilityItem,
  ArtifactFileEntry,
  ArtifactPayloadInput,
  VerifiedArtifactRecord,
} from './store.ts';

export interface BuilderModelProfile {
  readonly id: string;
  readonly provider:
    | 'deterministic_fixture'
    | 'openai_responses'
    | 'openai_chatgpt_development'
    | 'vertex_ai_gemini';
  readonly model: string;
  readonly priceCardId: string;
  readonly deadlineMs: number;
}

export interface WorkerProgressEvent {
  readonly stage:
    | 'model'
    | 'model_recorded'
    | 'worker'
    | 'build'
    | 'verify'
    | 'conformance'
    | 'artifact';
  readonly state: 'running' | 'completed' | 'failed' | 'uncertain';
}

export interface WorkerExecutionRequest {
  readonly kind: 'create' | 'revise';
  readonly sessionId: string;
  readonly operationId: string;
  readonly prompt: string;
  readonly maximumSat: bigint;
  readonly expectedVersion: number;
  readonly ownerPubkey: string;
  readonly remixHtmlBytes: Uint8Array | null;
  readonly currentArtifact: VerifiedArtifactRecord | null;
  readonly repairOperationId?: string | null;
  readonly signal?: AbortSignal;
  readonly onProgress?: (event: WorkerProgressEvent) => void;
}

export type WorkerExecutionResult =
  | {
      readonly status: 'completed';
      readonly usage: readonly UsageMeasurement[];
      readonly artifact: ArtifactPayloadInput;
    }
  | {
      readonly status: 'failed';
      readonly code:
        | 'WORKER_OR_ARTIFACT_FAILED'
        | 'PROVIDER_NOT_ACCEPTED'
        | 'MODEL_RESPONSE_INTERRUPTED';
      readonly category:
        | 'authentication'
        | 'timeout'
        | 'oversized_response'
        | 'connection_failure'
        | 'worker_failure'
        | 'verification_failure'
        | 'provider_error';
      readonly stage: string;
      readonly message: string;
      readonly retryable: boolean;
      readonly usage?: readonly UsageMeasurement[];
    }
  | {
      readonly status: 'usage_unknown';
      readonly category: 'timeout' | 'connection_failure' | 'local_recording_failure';
      readonly stage: string;
      readonly message: string;
    };

export interface BuilderWorkerAdapter {
  readonly runtimeVariant: string;
  readonly providerLabel: string;
  readonly modelProfile: BuilderModelProfile;
  readonly priceCard: BuilderPriceCard;
  execute(request: WorkerExecutionRequest): Promise<WorkerExecutionResult>;
}

export const DEFAULT_FIXTURE_PRICE_CARD: BuilderPriceCard = Object.freeze({
  id: 'price-card:fixture-v1',
  version: '1.0.0',
  kind: 'deterministic_fixture',
  provider: 'deterministic_fixture',
  currency: 'sat',
  supportedDimensions: ['input_tokens', 'output_tokens', 'cached_tokens', 'reasoning_tokens'] as const,
  rates: {
    input_tokens: { numerator: '1', denominator: '100' },
    output_tokens: { numerator: '1', denominator: '25' },
    cached_tokens: { numerator: '1', denominator: '400' },
    reasoning_tokens: { numerator: '1', denominator: '50' },
  },
  rounding: 'ceil',
} satisfies BuilderPriceCard);

export const DEFAULT_FIXTURE_MODEL_PROFILE: BuilderModelProfile = Object.freeze({
  id: 'profile:fixture-v1',
  provider: 'deterministic_fixture',
  model: 'soytec-fixture-v1',
  priceCardId: DEFAULT_FIXTURE_PRICE_CARD.id,
  deadlineMs: 60_000,
});

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function buildDeterministicNappletHtml(input: {
  title: string;
  prompt: string;
  version: number;
  remixHint: string | null;
}): Uint8Array {
  const html = [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    `<title>${escapeHtml(input.title)}</title>`,
    '<style>body{font-family:system-ui,sans-serif;margin:0;padding:24px;background:#0f172a;color:#f8fafc}main{max-width:640px;margin:0 auto}</style>',
    '</head>',
    '<body>',
    `<main data-napplet-version="${input.version}">`,
    `<h1>${escapeHtml(input.title)}</h1>`,
    `<p id="prompt">${escapeHtml(input.prompt.slice(0, 240))}</p>`,
    input.remixHint ? `<p id="remix-basis">${escapeHtml(input.remixHint)}</p>` : '',
    '<button id="action" type="button">Run</button>',
    '<script>document.getElementById("action")?.addEventListener("click",()=>{document.body.dataset.ran="1";});</script>',
    '</main>',
    '</body>',
    '</html>',
  ]
    .filter(Boolean)
    .join('\n');
  return new TextEncoder().encode(html);
}

/**
 * Deterministic zero-Docker, zero-network worker adapter for fast CI and `napplet-cvm-v1`
 * conformance tests. Supports scripted failure/uncertainty injection for recovery testing.
 */
export class DeterministicFixtureWorkerAdapter implements BuilderWorkerAdapter {
  readonly runtimeVariant: string;
  readonly providerLabel: string;
  readonly modelProfile: BuilderModelProfile;
  readonly priceCard: BuilderPriceCard;
  public calls = 0;
  private scriptedNext?: (request: WorkerExecutionRequest) => Promise<WorkerExecutionResult> | WorkerExecutionResult;

  constructor(options?: {
    runtimeVariant?: string;
    providerLabel?: string;
    modelProfile?: BuilderModelProfile;
    priceCard?: BuilderPriceCard;
  }) {
    this.runtimeVariant = options?.runtimeVariant ?? 'soytec-builder-fixture-v1';
    this.providerLabel = options?.providerLabel ?? 'Soytec Deterministic Fixture Builder';
    this.modelProfile = options?.modelProfile ?? DEFAULT_FIXTURE_MODEL_PROFILE;
    this.priceCard = options?.priceCard ?? DEFAULT_FIXTURE_PRICE_CARD;
  }

  /** Program a one-shot custom behavior for the next worker execution (tests only). */
  scriptNextExecution(
    fn: (request: WorkerExecutionRequest) => Promise<WorkerExecutionResult> | WorkerExecutionResult,
  ): void {
    this.scriptedNext = fn;
  }

  async execute(request: WorkerExecutionRequest): Promise<WorkerExecutionResult> {
    this.calls += 1;
    request.signal?.throwIfAborted();
    if (this.scriptedNext) {
      const fn = this.scriptedNext;
      this.scriptedNext = undefined;
      return await fn(request);
    }

    request.onProgress?.({ stage: 'model', state: 'running' });
    request.onProgress?.({ stage: 'model_recorded', state: 'completed' });
    request.onProgress?.({ stage: 'worker', state: 'running' });

    const nextVersion = request.expectedVersion + 1;
    const baseTitle =
      request.currentArtifact?.title ??
      request.prompt.replace(/\s+/g, ' ').trim().slice(0, 64) ??
      'Fixture Napplet';
    const remixHint = request.remixHtmlBytes
      ? `Remixed from sha256:${sha256Hex(request.remixHtmlBytes).slice(0, 16)}`
      : null;
    const htmlBytes = buildDeterministicNappletHtml({
      title: baseTitle || 'Fixture Napplet',
      prompt: request.prompt,
      version: nextVersion,
      remixHint,
    });
    const aggregateSha256 = sha256Hex(htmlBytes);

    request.onProgress?.({ stage: 'verify', state: 'completed' });
    request.onProgress?.({ stage: 'artifact', state: 'completed' });

    const inputTokens = Math.max(100, Math.min(4000, request.prompt.length * 4));
    const outputTokens = Math.max(200, Math.min(8000, htmlBytes.byteLength));
    const usage: UsageMeasurement[] = [
      { dimension: 'input_tokens', units: String(inputTokens) },
      { dimension: 'output_tokens', units: String(outputTokens) },
      { dimension: 'cached_tokens', units: '0' },
      { dimension: 'reasoning_tokens', units: '0' },
    ];

    const files: ArtifactFileEntry[] = [
      { path: 'index.html', sha256: aggregateSha256, bytes: htmlBytes.byteLength },
    ];
    const requiredCapabilities: ArtifactCapabilityItem[] = [];
    const optionalCapabilities: ArtifactCapabilityItem[] = [];

    return {
      status: 'completed',
      usage,
      artifact: {
        title: (baseTitle || 'Fixture Napplet').slice(0, 120),
        description: request.prompt.replace(/\s+/g, ' ').trim().slice(0, 500) || 'Generated napplet',
        htmlBytes,
        aggregateSha256,
        runtimeVariant: this.runtimeVariant,
        files,
        requiredCapabilities,
        optionalCapabilities,
        sourceFiles: {
          'index.html': new TextDecoder().decode(htmlBytes),
        },
      },
    };
  }
}

export interface HostedStudioWorkerAdapterOptions {
  readonly jobs: Pick<ContainerJobs, 'run'>;
  readonly connections: Connections;
  readonly runtimeVariant?: string;
  readonly providerLabel?: string;
  readonly modelProfile: BuilderModelProfile;
  readonly priceCard: BuilderPriceCard;
  readonly installedProfileDir?: string;
  readonly selectProfile?: typeof selectToolchainProfile;
  readonly inspect?: typeof inspectProject;
}

/**
 * Bridges `napplet-cvm-v1` generation/revision/verification onto the extracted Hosted Studio
 * isolated Docker worker engine (`ContainerJobs`, `HostedTools`, `selectToolchainProfile`,
 * and `@soytec/creator` `inspectProject` / `checkReportSchema`).
 */
export class HostedStudioWorkerAdapter implements BuilderWorkerAdapter {
  readonly runtimeVariant: string;
  readonly providerLabel: string;
  readonly modelProfile: BuilderModelProfile;
  readonly priceCard: BuilderPriceCard;
  private readonly tools: HostedTools;
  private readonly installedProfileDir: string;
  private readonly selectProfile: typeof selectToolchainProfile;
  private readonly inspect: typeof inspectProject;

  constructor(private readonly options: HostedStudioWorkerAdapterOptions) {
    this.runtimeVariant = options.runtimeVariant ?? 'soytec-hosted-docker-v1';
    this.providerLabel = options.providerLabel ?? 'Soytec Hosted Studio Isolated Worker';
    this.modelProfile = options.modelProfile;
    this.priceCard = options.priceCard;
    this.tools = new HostedTools(options.jobs, options.connections);
    this.installedProfileDir = options.installedProfileDir ?? '/opt';
    this.selectProfile = options.selectProfile ?? selectToolchainProfile;
    this.inspect = options.inspect ?? inspectProject;
  }

  async execute(request: WorkerExecutionRequest): Promise<WorkerExecutionResult> {
    validateCaptureSize();
    const signal = request.signal ?? AbortSignal.timeout(this.modelProfile.deadlineMs);
    const workspace = await mkdtemp(join(tmpdir(), 'soy-builder-cvm-'));
    let agentDispatched = false;
    let usageObserved = false;
    let outputChars = 0;

    try {
      // Seed ephemeral workspace from prior verified artifact, remix basis, or standalone starter.
      const resolvedWorkspace = resolve(workspace);
      if (request.currentArtifact && Object.keys(request.currentArtifact.sourceFiles).length > 0) {
        for (const [relPath, text] of Object.entries(request.currentArtifact.sourceFiles)) {
          if (!jobPath(relPath)) continue;
          const target = resolve(resolvedWorkspace, relPath);
          if (!target.startsWith(resolvedWorkspace + sep)) continue;
          await mkdir(dirname(target), { recursive: true });
          await writeFile(target, text, 'utf8');
        }
      } else if (request.remixHtmlBytes) {
        await writeFile(join(workspace, 'index.html'), request.remixHtmlBytes);
      } else {
        const starter = buildDeterministicNappletHtml({
          title: request.prompt.slice(0, 64) || 'Napplet',
          prompt: request.prompt,
          version: 0,
          remixHint: null,
        });
        await writeFile(join(workspace, 'index.html'), starter);
      }

      // HostedTools.job() uses workspaceFiles() (git ls-files) to export safe non-ignored files.
      await sourceGit(workspace, ['init', '-q']);

      // Enforce exact installed toolchain profile for dependency-bearing projects.
      const profilePath = await this.selectProfile(workspace, this.installedProfileDir);
      const adapters = this.tools.adapters(signal);

      request.onProgress?.({ stage: 'model', state: 'running' });
      agentDispatched = true;
      await adapters.agent!.run(workspace, request.prompt, undefined, signal, (event) => {
        if (event.type === 'text' || event.type === 'reasoning') {
          outputChars += event.text.length;
        } else if (event.type === 'usage') {
          usageObserved = true;
        }
      });
      request.onProgress?.({ stage: 'model_recorded', state: 'completed' });

      if (profilePath !== null) {
        request.onProgress?.({ stage: 'build', state: 'running' });
        await adapters.projectCommand!(workspace, ['build'], {
          signal,
          operation: 'build napplet inside isolated worker',
        });
      }

      request.onProgress?.({ stage: 'verify', state: 'running' });
      const inspected = await this.inspect(workspace, 'public', request.ownerPubkey);
      const reportRaw = await adapters.publicationCheck!(inspected.contents, signal);
      // Validate isolated sandbox check report shape (strip media buffer keys added by HostedTools).
      const { preview: _preview, video: _video, ...reportMetadata } = reportRaw;
      checkReportSchema.parse(reportMetadata);

      const indexBytes =
        inspected.contents.get('index.html') ?? (await readFile(join(workspace, 'index.html')));
      const htmlBytes = new Uint8Array(indexBytes);
      const aggregateSha256 = sha256Hex(htmlBytes);

      const files: ArtifactFileEntry[] = [...inspected.contents.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([path, bytes]) => ({
          path,
          sha256: sha256Hex(bytes),
          bytes: bytes.byteLength,
        }));
      if (!files.some((f) => f.path === 'index.html')) {
        files.unshift({ path: 'index.html', sha256: aggregateSha256, bytes: htmlBytes.byteLength });
      }

      const requiredCapabilities: ArtifactCapabilityItem[] = (inspected.plan.requires ?? []).map(
        (cap) => ({
          capability: cap,
          requirement: 'required',
          purpose: `Declared required capability: ${cap}`,
          consent: 'required',
          available: true,
        }),
      );
      const optionalCapabilities: ArtifactCapabilityItem[] = (
        inspected.plan.optionalDomains ?? []
      ).map((cap) => ({
        capability: cap,
        requirement: 'optional',
        purpose: `Declared optional capability: ${cap}`,
        consent: 'optional',
        available: true,
      }));

      const sourceFiles: Record<string, string> = {};
      for (const [path, bytes] of inspected.contents.entries()) {
        if (path.endsWith('.html') || path.endsWith('.ts') || path.endsWith('.js') || path.endsWith('.json')) {
          sourceFiles[path] = new TextDecoder().decode(bytes);
        }
      }

      request.onProgress?.({ stage: 'artifact', state: 'completed' });
      const estInputTokens = Math.max(100, Math.ceil(request.prompt.length / 4));
      const estOutputTokens = Math.max(100, Math.ceil(Math.max(outputChars, htmlBytes.byteLength) / 4));
      const usage: UsageMeasurement[] = [
        { dimension: 'input_tokens', units: String(estInputTokens) },
        { dimension: 'output_tokens', units: String(estOutputTokens) },
        { dimension: 'cached_tokens', units: '0' },
        { dimension: 'reasoning_tokens', units: '0' },
      ];

      return {
        status: 'completed',
        usage,
        artifact: {
          title: (inspected.plan.title || request.prompt.slice(0, 64) || 'Napplet').slice(0, 120),
          description: (
            inspected.plan.description ||
            request.prompt.slice(0, 500) ||
            'Generated napplet'
          ).slice(0, 500),
          htmlBytes,
          aggregateSha256,
          runtimeVariant: this.runtimeVariant,
          files,
          requiredCapabilities,
          optionalCapabilities,
          sourceFiles,
        },
      };
    } catch (error) {
      if (error instanceof DiagnosticError) {
        if (error.code === 'STUDIO_TIMEOUT' && agentDispatched && !usageObserved) {
          return {
            status: 'usage_unknown',
            category: 'timeout',
            stage: 'model',
            message: redactDiagnosticMessage(error.message),
          };
        }
        return {
          status: 'failed',
          code: 'WORKER_OR_ARTIFACT_FAILED',
          category: error.code === 'STUDIO_CAPTURE' ? 'verification_failure' : 'worker_failure',
          stage: error.code === 'STUDIO_CAPTURE' ? 'verify' : 'worker',
          message: redactDiagnosticMessage(`${error.code}: ${error.message}`),
          retryable: error.code !== 'STUDIO_PROFILE',
        };
      }
      if (agentDispatched && !usageObserved) {
        return {
          status: 'usage_unknown',
          category: 'connection_failure',
          stage: 'model',
          message: redactDiagnosticMessage(error instanceof Error ? error.message : String(error)),
        };
      }
      return {
        status: 'failed',
        code: 'WORKER_OR_ARTIFACT_FAILED',
        category: 'worker_failure',
        stage: 'worker',
        message: redactDiagnosticMessage(error instanceof Error ? error.message : String(error)),
        retryable: true,
      };
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  }
}
