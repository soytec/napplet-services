import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { encodeAddress } from '@soytec/protocol';
import { readBinding, writeBinding, effectiveProject } from '@soytec/creator/publish/binding';
import { projectIdentity, projectSchema } from '@soytec/creator/publish/config';
import { regularFile } from '@soytec/creator/publish/project';
import { readModule } from '@soytec/creator/dynamic/module-source';
import { manifestSchema } from '@soytec/creator/dynamic/contracts';
import type { Network } from '@soytec/creator/identity/signer';

async function syncBackendContext(directory: string, creator: string) {
  let raw: Uint8Array;
  try {
    raw = await regularFile(directory, 'napplet.json', 16384);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw e;
  }
  const project = await effectiveProject(
    directory,
    projectSchema.parse(JSON.parse(new TextDecoder().decode(raw))),
  );
  if (!project.backend) return;
  const napplet = encodeAddress({ kind: 35129, pubkey: creator, identifier: projectIdentity(project) });
  const context = {
    version: 1,
    napplet,
    provider: project.backend.provider,
    boards: project.backend.boards.map((b) => b.board),
    ...(project.backend.modules?.length
      ? {
          modules: await Promise.all(
            project.backend.modules.map(async (path) => {
              const mod = await readModule(path, (p) => regularFile(directory, p, 1024 * 1024));
              return manifestSchema.parse(JSON.parse(mod.files[path])).name;
            }),
          ),
        }
      : {}),
  };
  const bytes = new TextEncoder().encode(JSON.stringify(context, null, 2) + '\n');
  let previous: Uint8Array | undefined;
  try {
    previous = await regularFile(directory, '.napplet-space/soy-backend.json', 16384);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  if (!previous || !Buffer.from(previous).equals(Buffer.from(bytes))) {
    await mkdir(join(directory, '.napplet-space'), { recursive: true, mode: 0o700 });
    await writeFile(join(directory, '.napplet-space/soy-backend.json'), bytes, { mode: 0o600 });
  }
}

/** Public build context follows the user's selection; this never selects credentials. */
export async function prepareSharingIdentity(directory: string, network: Network, pubkey: string) {
  const binding = (await readBinding(directory)) ?? { version: 1 as const, project: {} };
  if (binding.project.creator?.pubkey !== pubkey || binding.project.creator.network !== network) {
    binding.project.creator = { pubkey, network };
    await writeBinding(directory, binding);
  }
  await syncBackendContext(directory, pubkey);
}
