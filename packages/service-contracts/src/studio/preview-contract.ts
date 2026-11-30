import { z } from 'zod';

/** Browser-safe schema shared by HostedPreviews and napplet.soy's native draft player. */
export const draftPreviewRevisionSchema = z
  .object({
    id: z.string().regex(/^[a-f0-9]{64}$/),
    title: z.string().max(256),
    artifactHash: z.string().regex(/^[a-f0-9]{64}$/),
    hostIdentity: z.string().min(1).max(256),
    requires: z.array(z.string().max(64)).max(32),
    relays: z.array(z.string().max(2048)).max(8),
    servers: z.array(z.string().max(2048)).max(8),
    uploadServers: z.array(z.string().max(2048)).max(8),
    assets: z
      .array(
        z
          .object({
            hash: z.string().regex(/^[a-f0-9]{64}$/),
            mime: z.string().min(1).max(128),
          })
          .strict(),
      )
      .max(256),
  })
  .strict();

export type DraftPreviewRevision = z.infer<typeof draftPreviewRevisionSchema>;
