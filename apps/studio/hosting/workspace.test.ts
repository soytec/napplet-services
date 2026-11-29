import { test, expect } from 'bun:test';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, lstat, readlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sourceGit } from '../../../packages/grasp/src/client';
import { jobPath } from './container';
import { linkToolchainNodeModules } from './job-entry';
import { workspaceFiles, applyWorkspace } from './workspace';

const encode = (text: string) => Buffer.from(text).toString('base64');
test('container edits preserve history, reject protected/secret changes atomically and detect concurrent edits', async () => {
  const root = await mkdtemp(join(tmpdir(), 'studio-import-'));
  try {
    await mkdir(join(root, 'src'));
    await writeFile(join(root, 'src/main.ts'), 'before');
    await writeFile(join(root, 'package.json'), '{}');
    await writeFile(join(root, '.gitignore'), '.env\ndist/\n');
    await writeFile(join(root, '.env'), 'PRIVATE_TEST_VALUE=never-export');
    await sourceGit(root, ['init', '-q']);
    await sourceGit(root, ['add', '.']);
    await sourceGit(root, [
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@localhost',
      'commit',
      '-qm',
      'baseline',
    ]);
    const head = await sourceGit(root, ['rev-parse', 'HEAD']);
    const before = await workspaceFiles(root);
    expect(before['.env']).toBeUndefined();
    expect(before['.git/config']).toBeUndefined();
    await expect(
      applyWorkspace(
        root,
        before,
        {
          ...before,
          'src/main.ts': encode('new'),
          'package.json': encode('{"scripts":{"build":"evil"}}'),
        },
        'agent',
      ),
    ).rejects.toThrow('protected');
    expect(await readFile(join(root, 'src/main.ts'), 'utf8')).toBe('before');
    await expect(
      applyWorkspace(root, before, { ...before, '.env': encode('private') }, 'agent'),
    ).rejects.toThrow();
    await expect(
      applyWorkspace(
        root,
        before,
        { ...before, 'src/main.ts': encode('unexpected build edit') },
        'build',
      ),
    ).rejects.toThrow('protected');
    await applyWorkspace(root, before, { ...before, 'src/main.ts': encode('new') }, 'agent');
    expect(await sourceGit(root, ['rev-parse', 'HEAD'])).toBe(head);
    await expect(applyWorkspace(root, before, before, 'agent')).rejects.toThrow('changed while');
    const fresh = await workspaceFiles(root);
    await applyWorkspace(
      root,
      fresh,
      { ...fresh, 'dist/index.html': encode('<html>built</html>') },
      'build',
    );
    expect(await readFile(join(root, 'dist/index.html'), 'utf8')).toBe('<html>built</html>');
    await rm(join(root, 'dist'), { recursive: true });
    await symlink(join(root, 'src'), join(root, 'dist'));
    await expect(
      applyWorkspace(root, fresh, { ...fresh, 'dist/main.ts': encode('escape') }, 'build'),
    ).rejects.toThrow('link');
    expect(await readFile(join(root, 'src/main.ts'), 'utf8')).toBe('new');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('symlinked node_modules is excluded by jobPath, Git exclude and workspaceFiles, while other symlinks are refused', async () => {
  const root = await mkdtemp(join(tmpdir(), 'studio-node-modules-symlink-'));
  try {
    const workspace = join(root, 'workspace');
    const profile = join(root, 'opt-profile');
    const outsideSecret = join(root, 'outside-secret.txt');
    await mkdir(join(workspace, 'src'), { recursive: true });
    await mkdir(join(profile, 'node_modules/pkg'), { recursive: true });
    await writeFile(join(profile, 'node_modules/pkg/index.js'), 'export const ok = true;\n');
    await writeFile(outsideSecret, 'host-secret-must-not-escape');
    await writeFile(join(workspace, 'src/main.ts'), 'export const value = 1;\n');
    // Starter .gitignore uses a trailing slash, which does not match a symlink on its own.
    await writeFile(join(workspace, '.gitignore'), 'node_modules/\ndist/\n');
    await sourceGit(workspace, ['init', '-q']);
    await sourceGit(workspace, ['add', '.']);
    await sourceGit(workspace, [
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@localhost',
      'commit',
      '-qm',
      'baseline',
    ]);
    await linkToolchainNodeModules(workspace, profile);
    expect((await lstat(join(workspace, 'node_modules'))).isSymbolicLink()).toBe(true);
    expect(await readlink(join(workspace, 'node_modules'))).toBe(profile + '/node_modules');
    expect((await sourceGit(workspace, ['status', '--porcelain'])).trim()).toBe('');

    expect(jobPath('node_modules')).toBe(false);
    expect(jobPath('node_modules/pkg/index.js')).toBe(false);
    expect(jobPath('sub/node_modules/pkg/index.js')).toBe(false);

    const exported = await workspaceFiles(workspace);
    expect(Object.keys(exported).sort()).toEqual(['.gitignore', 'src/main.ts']);
    expect(exported['node_modules']).toBeUndefined();
    expect(exported['node_modules/pkg/index.js']).toBeUndefined();

    // Even if an attacker creates a symlink pointing outside the workspace, workspaceFiles never follows it.
    await symlink(outsideSecret, join(workspace, 'src/escape.ts'));
    await expect(workspaceFiles(workspace)).rejects.toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
