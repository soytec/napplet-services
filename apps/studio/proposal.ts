import { z } from 'zod';
import { collaborationContext, propose } from '@soytec/creator/collaboration';
import { readRepository, tag } from '@soytec/creator/collaboration/protocol';
import { committedSource, inspectHistory } from '@soytec/creator/publish/git-source';
import { inspectProject, regularFile } from '@soytec/creator/publish/project';
import { projectSchema } from '@soytec/creator/publish/config';
import { readBinding } from '@soytec/creator/publish/binding';
import { sourceGit } from '@soytec/creator/grasp';
import { DiagnosticError, type Diagnostic } from '@soytec/protocol/diagnostics';
import { prepareSharingIdentity } from './sharing-identity';
import { checkPublication } from './publish-check';
import type { PublishOptions } from '@soytec/creator/publish';
import type { Network } from '@soytec/creator/identity/signer';
import type { ProposalProgress } from '@soytec/creator/collaboration/progress';
import type { ProposalProgressState } from './proposal-progress';

export const proposalInput = z.object({ description: z.string().trim().min(1).max(8000) }).strict();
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
export type ProposalState = {
  progress?: ProposalProgressState;
  review?: ProposalReview;
  attempt?: {
    review: ProposalReview;
    status: 'running' | 'failed' | 'proposed';
    result?: Awaited<ReturnType<typeof propose>>;
    error?: Diagnostic;
  };
};

export async function prepareProposal(
  root: string,
  pubkey: string,
  input: unknown,
  hooks: { verify: () => Promise<void>; checkpoint: () => Promise<string> },
  signal: AbortSignal,
  network: Network = 'public',
): Promise<ProposalReview> {
  const { description } = proposalInput.parse(input);
  if (!(await readBinding(root))?.upstream)
    throw new DiagnosticError(
      'STUDIO_UPSTREAM',
      'This remix has no upstream Git repository to receive a proposal.',
      {
        operation: 'prepare Studio proposal',
        recovery:
          'Your edits and preview are saved. Use Publish to share your own remix, subject to the original license. To propose changes to the original, its author must publish a Git source reference and revision, then you can remix that release. Running soyLI diagnostics or prompting the maker cannot add that missing upstream.',
      },
    );
  await prepareSharingIdentity(root, network, pubkey);
  await hooks.verify();
  const commit = await hooks.checkpoint();
  await inspectHistory(root, commit);
  const inspected = await inspectProject(root, network, pubkey);
  if (
    projectSchema.parse(
      JSON.parse(new TextDecoder().decode(await regularFile(root, 'napplet.json', 16384))),
    ).backend?.modules?.length
  )
    throw new DiagnosticError(
      'STUDIO_BACKEND',
      'Use soyLI for projects with dynamic backend modules.',
    );
  const context = await collaborationContext({
    directory: root,
    network,
    signal,
    accounts: {
      current: async () => ({ id: 'studio-review', pubkey, type: 'remote', status: 'ready' }),
      signer: async () => {
        throw new Error('Review cannot sign.');
      },
    },
  });
  const repo = await readRepository(context.nostr, context.binding!.upstream!.address);
  const base = await sourceGit(root, ['merge-base', context.binding!.upstream!.commit, commit]);
  if (base === commit)
    throw new DiagnosticError('STUDIO_NO_CHANGES', 'There are no changes to propose.');
  signal.throwIfAborted();
  if (
    (await committedSource(root)) !== commit ||
    (await inspectProject(root, network, pubkey)).fingerprint !== inspected.fingerprint
  )
    throw new DiagnosticError(
      'REVIEW_CHANGED',
      'The project changed while preparing its proposal.',
    );
  return {
    id: crypto.randomUUID(),
    pubkey,
    description,
    commit,
    base,
    fingerprint: inspected.fingerprint,
    artifactHash: inspected.plan.artifactHash,
    repository: repo.address,
    name: tag(repo.event, 'name') ?? repo.identifier,
    clones: repo.clones,
    relays: repo.relays,
    preparedAt: new Date().toISOString(),
  };
}

export async function proposeReviewed(
  root: string,
  review: ProposalReview,
  accounts: NonNullable<PublishOptions['accounts']>,
  signal: AbortSignal,
  resume = false,
  network: Network = 'public',
  check: PublishOptions['check'] = (contents) =>
    checkPublication(contents, false, undefined, false, signal),
  onProgress?: ProposalProgress,
) {
  if ((await accounts.current())?.pubkey !== review.pubkey)
    throw new DiagnosticError(
      'CREATOR_MISMATCH',
      'Connect the account shown in this proposal review.',
    );
  const options = {
    directory: root,
    network,
    accounts,
    signal,
    resume,
    description: review.description,
    expectedReview: review,
    check,
    onProgress,
  };
  try {
    return await propose(options);
  } catch (error) {
    // A refusal before signing saves no proposal journal. The same reviewed,
    // unchanged source may be tried again; all other failures retain their cause.
    if (resume && error instanceof DiagnosticError && error.code === 'PROPOSAL_NOT_SAVED')
      return propose({ ...options, resume: false });
    throw error;
  }
}
