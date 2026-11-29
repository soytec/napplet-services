import { PublishError, type Recording } from '@soytec/creator/publish/config';
import type { CheckReport } from '@soytec/creator/publish/check-report';
import { DiagnosticError } from '@soytec/protocol/diagnostics';

export const CAPTURE_SIZES = [
  { width: 960, height: 600 },
  { width: 360, height: 640 },
] as const;

export function validateCaptureSize(size?: { width: number; height: number }) {
  if (!size) return CAPTURE_SIZES[0];
  const supported = CAPTURE_SIZES.some(
    (entry) => entry.width === size.width && entry.height === size.height,
  );
  if (!supported) {
    throw new PublishError(
      'PREVIEW_CAPTURE',
      `Capture sizes must be 960x600 or 360x640 (got ${size.width}x${size.height}).`,
      'capture',
    );
  }
  return size;
}

export type PublicationCheckResult = CheckReport & {
  preview?: Uint8Array;
  video?: Uint8Array;
};

/**
 * Hosted Studio executes browser capture and sandbox verification inside
 * ephemeral Docker workers (`HostedTools.adapters()`), never directly on the
 * controller host. This helper validates viewport invariants up front and
 * surfaces an actionable diagnostic if a caller omits the isolated adapter.
 */
export async function checkPublication(
  _contents: Map<string, Uint8Array>,
  _capture = false,
  _recording?: Recording,
  _allowNetwork = false,
  signal?: AbortSignal,
  size?: { width: number; height: number },
): Promise<PublicationCheckResult> {
  validateCaptureSize(size);
  signal?.throwIfAborted();
  throw new DiagnosticError(
    'STUDIO_CAPTURE',
    'Hosted Studio requires an isolated worker capture adapter; local browser execution is disabled on the controller host.',
    {
      operation: 'check isolated studio publication',
      recovery:
        'Provide HostedTools.adapters() (or an explicit publicationCheck/capture adapter in tests) backed by the pinned soyLI worker image.',
    },
  );
}
