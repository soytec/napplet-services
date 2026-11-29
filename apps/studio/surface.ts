import type { Studio } from './studio';
import type { BrowserSigning } from './signing';
import type { StudioStreamEvent } from './types';

type AsyncMethods<T> = {
  [K in keyof T]: T[K] extends (...args: infer A) => infer R
    ? (...args: A) => R | Promise<Awaited<R>>
    : never;
};
export type StudioSurface = Pick<
  Studio,
  | 'state'
  | 'connectionAction'
  | 'assets'
  | 'importAsset'
  | 'assetMedia'
  | 'create'
  | 'reviewMerge'
  | 'mergeProposal'
  | 'send'
  | 'stop'
  | 'check'
  | 'restore'
  | 'browserGit'
  | 'files'
  | 'file'
  | 'diff'
  | 'preview'
  | 'listing'
  | 'preparePublication'
  | 'publish'
  | 'prepareProposal'
  | 'propose'
  | 'refreshPublication'
  | 'fixPublication'
  | 'publicationMedia'
  | 'close'
> & {
  signing: AsyncMethods<Pick<BrowserSigning, 'connect' | 'next' | 'reply'>>;
  subscribe?: (listener: (event: StudioStreamEvent) => void) => () => void;
};
