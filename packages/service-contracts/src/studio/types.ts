import type { SignedEvent } from '@soytec/protocol';
import type { Diagnostic } from '@soytec/protocol/diagnostics';
import type { ConnectionState } from './connections-model.ts';

export type Phase =
  | 'idle'
  | 'preparing'
  | 'editing'
  | 'checking'
  | 'ready'
  | 'failed'
  | 'stopped'
  | 'preparing_release'
  | 'publishing';

export type Message = {
  id: string;
  role: 'user' | 'assistant' | 'system';
  text: string;
  at: string;
};

export type Checkpoint = { commit: string; at: string; label: string };
export type Check = {
  name: string;
  state: 'running' | 'passed' | 'failed' | 'skipped';
  detail?: string;
};

export const reasoningLimits = { blocks: 16, characters: 12000 } as const;
export type ReasoningBlock = { id: string; text: string; truncated?: boolean };
export type WorkshopEntry =
  | { id: string; type: 'activity'; text: string }
  | { id: string; type: 'reasoning' };

export const agentFinishReasons = [
  'stop',
  'length',
  'tool-calls',
  'content-filter',
  'error',
  'other',
  'unknown',
] as const;

export type AgentFinishReason = (typeof agentFinishReasons)[number];

export type AgentEvent =
  | { type: 'session'; id: string }
  | { type: 'text'; text: string }
  | { type: 'reasoning'; id?: string; text: string; truncated?: boolean }
  | { type: 'activity'; text: string }
  | { type: 'usage'; cost: number; finishReason?: AgentFinishReason }
  | { type: 'limit' };

export type StudioJob = {
  id: string;
  projectId: string;
  kind: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
  startedAt: string;
  finishedAt: string | null;
};

export type Listing = {
  title: string;
  description: string;
  topics: string[];
  video: boolean;
  portrait: boolean;
  autoplay?: boolean;
  keepMedia?: boolean;
};

export type ListingDetails = Listing & {
  recordingPlanned: boolean;
  updating: boolean;
  existingMedia: { image: boolean; video: boolean };
  reuseNotice?: string;
};

export type Media = {
  name: string;
  label: string;
  mime: 'image/png' | 'video/webm';
  hash: string;
  bytes: number;
  promotional: boolean;
  reused?: boolean;
};

export type SourceFileSummary = {
  path: string;
  hash: string;
  size: number;
};

export type PublishPlanSummary = {
  network: 'local' | 'public';
  pubkey: string;
  identifier: string;
  title: string;
  description: string;
  license: string;
  requires: string[];
  topics: string[];
  servers: string[];
  targets: {
    relay: string;
    blossom: string;
    grasp: string;
    site: string;
    mirrors: string[];
  };
  files: SourceFileSummary[];
  artifactHash: string;
  sourceBytes: number;
  sourceCommit: string;
  remix?: {
    parent?: string;
    origin?: string;
    revision: string;
    sourceCommit?: string;
  };
  manifestFormat?: 'standalone';
  optionalDomains?: string[];
  archetypes?: string[];
  intents?: { intent: string; parameters: string[] }[];
  icon?: {
    file: string;
    hash: string;
    bytes: number;
    mime: 'image/png' | 'image/jpeg' | 'image/webp';
  };
};

export type ReleaseReview = {
  id: string;
  preparedAt: string;
  fingerprint: string;
  plan: PublishPlanSummary;
  media: Media[];
  repository: { address: string | null; origin: string; hosted: boolean };
  previousCurrent?: SignedEvent;
};

export type PublicationProgress = { step: number; detail: string; hint: string; at: number };

export type PublishedResult = {
  status: 'announced_pending_index' | 'indexed' | 'prepared';
  unchanged: boolean;
  jobId: string;
  creator: string;
  identifier: string;
  sourceCommit: string;
  sourceArchive: string;
  sourceRepository: { address: string | null; origin: string; hosted: boolean };
  artifactHash: string;
  naddr: `naddr1${string}`;
  snapshotId: string | null;
  currentId: string | null;
  url: string;
  snapshotUrl: string | null;
  websiteReady: boolean;
  websiteCheckedAt: number | null;
  websiteStatus: 'pending' | 'ready' | 'superseded' | 'unavailable';
  targets: {
    relay: string;
    blossom: string;
    grasp: string;
    site: string;
    mirrors: string[];
  };
  preview: { hash: string; url: string; descriptorId: string | null } | null;
  video: {
    width: number;
    height: number;
    durationMs: number;
    hash: string;
    bytes: number;
    url: string;
  } | null;
  icon: { hash: string; mime: 'image/jpeg' | 'image/png' | 'image/webp'; url: string } | null;
  mirrors: Record<string, boolean>;
  mirrorErrors: Record<
    string,
    {
      eventId: string;
      eventKind: number;
      attemptedAt: number;
      diagnostic: Diagnostic;
    }
  >;
  outbox: {
    checkedAt: number;
    source: 'nip65' | 'none' | 'unavailable';
    eventId?: string;
    relays: string[];
    ignored: number;
    lookupError?: Diagnostic;
    copies: Record<string, boolean>;
    errors: Record<
      string,
      {
        eventId: string;
        eventKind: number;
        attemptedAt: number;
        diagnostic: Diagnostic;
      }
    >;
  } | null;
  receipts: {
    assets?: Record<string, boolean>;
    preview?: boolean;
    video?: boolean;
    icon?: boolean;
    descriptor?: boolean;
    source: boolean;
    artifact: boolean;
    archive: boolean;
    snapshot: boolean;
    current: boolean;
  };
  error: {
    code: string;
    stage: string;
    message: string;
    retryable: boolean;
  } | null;
};

export type PublicationState = {
  lastPublished?: ReleaseReview;
  progress?: PublicationProgress;
  review?: ReleaseReview;
  preparationFailed?: boolean;
  attempt?: {
    review: ReleaseReview;
    stage: string;
    status: 'running' | 'failed' | 'published';
    result?: PublishedResult;
    error?: Diagnostic;
  };
};

export type ProposalReview = {
  id: string;
  pubkey: string;
  description: string;
  commit: string;
  base: string;
  fingerprint: string;
  artifactHash: string;
  repository: string;
  name: string;
  clones: string[];
  relays: string[];
  preparedAt: string;
};

export type ProposalProgressState = {
  step: number;
  detail: string;
  at: number;
  complete?: boolean;
};

export type ProposalResult = {
  proposal: unknown;
  revision: unknown;
  head: unknown;
  base: unknown;
  repository: unknown;
  preview: string | undefined;
  status: string;
  sourcePublished: boolean;
  nappletReleased: boolean;
};

export type ProposalState = {
  progress?: ProposalProgressState;
  review?: ProposalReview;
  attempt?: {
    review: ProposalReview;
    status: 'running' | 'failed' | 'proposed';
    result?: ProposalResult;
    error?: Diagnostic;
  };
};

export type MergeReview = {
  id: string;
  pubkey: string;
  proposal: string;
  author?: string;
  title?: string;
  revision: string;
  repository: string;
  branch: string;
  target: string;
  state: string;
  head: string;
  candidate?: string;
  commit?: string;
  fingerprint?: string;
  manifest: SignedEvent;
};

export type MergeState = {
  status: 'preparing' | 'review' | 'publishing' | 'failed' | 'merged';
  review?: MergeReview;
  detail: string;
};

export type Project = {
  id: string;
  title: string;
  source?: string;
  /** Exact published manifest selected by the source import, not the draft build. */
  sourceRevision?: string;
  /** Derived by the controller from the real upstream binding, never the job copy. */
  proposalAvailable?: boolean;
  createdAt: string;
  updatedAt: string;
  phase: Phase;
  stage: string;
  messages: Message[];
  activity: string[];
  workshop?: WorkshopEntry[];
  reasoning?: ReasoningBlock[];
  reasoningOlder?: boolean;
  checks: Check[];
  checkpoints: Checkpoint[];
  session?: string;
  connectionKey?: string;
  turnSteps?: number;
  turnLimit?: number;
  turnStartedAt?: string;
  budgetReached?: boolean;
  timeLimitReached?: boolean;
  turnTimeLimitMs?: number;
  agentFinishReason?: AgentFinishReason;
  initialized?: boolean;
  setup?: boolean;
  baseline?: string;
  preview?: string;
  previewUrl?: string;
  error?: Diagnostic;
  publication?: PublicationState;
  proposal?: ProposalState;
  merge?: MergeState;
  publicationIntent?: string;
  estimatedCost: number;
  steps: number;
};

export type StudioState = {
  projects: Project[];
  model: string;
  browserGit?: boolean;
  connections?: ConnectionState;
  busy?: string;
  jobs?: StudioJob[];
};

export type StudioStreamEvent =
  | { type: 'state'; state: StudioState }
  | { type: 'stage'; projectId: string; phase: Phase; stage: string }
  | { type: 'agent'; projectId: string; event: Exclude<AgentEvent, { type: 'session' }> };

export const working = (phase: Phase) =>
  ['preparing', 'editing', 'checking', 'preparing_release', 'publishing'].includes(phase);
