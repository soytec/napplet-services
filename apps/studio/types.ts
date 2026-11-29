import type { ConnectionState } from './connections-model';
import type { Diagnostic } from '../../packages/diagnostics/src';
import type { ProposalState } from './proposal';
import type { PublicationState } from './publication';
import type { StudioJob } from './store';
import type { AgentEvent, AgentFinishReason } from './agent';
import type { MergeState } from './merge';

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
  { id: string; type: 'activity'; text: string } | { id: string; type: 'reasoning' };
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
