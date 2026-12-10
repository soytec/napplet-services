import { z } from 'zod';

/** Package version matching `@soytec/service-contracts`. */
export const SERVICE_CONTRACTS_VERSION = '0.1.3' as const;

/** Major contract version for the private loopback Catalog SSR read API (`/internal/ssr/*`). */
export const CATALOG_SSR_CONTRACT_VERSION = 1 as const;

/** Major contract version for Hosted Studio NIP-98 HTTPS + SSE (`/api/studio/*`). */
export const HOSTED_STUDIO_CONTRACT_VERSION = 1 as const;

/** Major contract version for the `napplet-cvm-v1`-compatible Market Builder CVM adapter. */
export const BUILDER_CVM_CONTRACT_VERSION = 1 as const;

/** Header carrying the numeric contract version on requests and responses. */
export const CONTRACT_VERSION_HEADER = 'X-Soytec-Contract-Version' as const;

export const contractHandshakeSchema = z
  .object({
    service: z.enum(['catalog-api', 'hosted-studio', 'builder-cvm']),
    contractVersion: z.number().int().positive(),
    minSupportedVersion: z.number().int().positive(),
    packageVersion: z.string().min(1).max(64),
    release: z.string().min(1).max(128).optional(),
    capabilities: z.array(z.string().min(1).max(64)).max(64).default([]),
  })
  .strict();

export type ContractHandshake = z.infer<typeof contractHandshakeSchema>;

export function assertCompatibleContractVersion(
  handshake: ContractHandshake,
  expectedVersion: number,
) {
  if (
    expectedVersion < handshake.minSupportedVersion ||
    expectedVersion > handshake.contractVersion
  ) {
    throw new Error(
      `Incompatible ${handshake.service} contract version: client expects v${expectedVersion}, service supports v${handshake.minSupportedVersion}..v${handshake.contractVersion}.`,
    );
  }
  return handshake;
}
