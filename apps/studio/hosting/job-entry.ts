// Bundled into the image. Project code and its commands only execute in the container.
import { appendFile, mkdir, symlink } from 'node:fs/promises';
import { openCodeAgent, type AgentEvent } from '../agent';
import { providers, type Provider } from '../connections-model';
import { run } from '../process';
import { withJobDeadline } from './job-deadline';
import { selectToolchainProfile } from './toolchain-profile';

import { diagnose, formatDiagnostic } from '../../../packages/diagnostics/src';

export async function linkToolchainNodeModules(
  workspace: string,
  profile: string | null,
) {
  // Exclude node_modules without a trailing slash so Git ignores a symlinked directory too.
  await appendFile(workspace + '/.git/info/exclude', '\nnode_modules\n');
  if (profile) await symlink(profile + '/node_modules', workspace + '/node_modules');
}

async function main(context: any, signal: AbortSignal) {
  const profile = await selectToolchainProfile('/workspace');
  // A throwaway Git repository supports soyLI inspection. It never replaces the real history.
  const env = { ...process.env, PATH: '/usr/local/bin:/usr/bin:/bin' };
  await mkdir('/tmp/home', { recursive: true });
  await run(['git', 'init', '-q'], {
    cwd: '/workspace',
    env,
    signal,
    operation: 'initialize isolated source inspection',
  });
  for (const args of [
    ['add', '.'],
    [
      '-c',
      'user.name=Studio job',
      '-c',
      'user.email=studio@localhost',
      'commit',
      '-qm',
      'Isolated job input',
    ],
  ])
    await run(['git', ...args], {
      cwd: '/workspace',
      env,
      signal,
      operation: 'prepare isolated source inspection',
    });
  await linkToolchainNodeModules('/workspace', profile);

  if (context.operation === 'agent') {
    const connection = context.connection as { provider: Provider; model: string; steps: number };
    // HTTP is loopback inside the network-disabled namespace; only the mounted socket
    // can reach the controller. No DNS, generic proxy or arbitrary upstream URL exists.
    const proxy = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      maxRequestBodySize: 2 * 1024 * 1024,
      idleTimeout: 120,
      async fetch(req) {
        const url = new URL(req.url);
        return fetch('http://inference' + url.pathname + url.search, {
          unix: '/input/inference.sock',
          method: req.method,
          body: req.body,
          headers: { 'Content-Type': 'application/json' },
          signal: req.signal,
          redirect: 'error',
        });
      },
    });
    const provider = providers[connection.provider].native ? connection.provider : 'studio';
    try {
      const agent = await openCodeAgent({
        directory: '/tmp/agent',
        executable: '/usr/local/bin/opencode',
        provider: connection.provider,
        model: provider + '/' + connection.model,
        key: '',
        steps: connection.steps,
        endpoint: proxy.url.origin,
        env,
      });
      await agent.run(
        '/workspace',
        context.prompt,
        undefined,
        signal,
        (event: AgentEvent) => {
          if (event.type !== 'session') console.log('SOY_AGENT:' + JSON.stringify(event));
        },
      );
    } finally {
      await proxy.stop(true);
    }
  } else if (context.operation === 'setup') {
    console.log(
      profile
        ? 'Pinned dependencies linked read-only in the isolated workspace.'
        : 'Standalone HTML ready; no dependencies to install.',
    );
  } else if (context.operation === 'command') {
    const allowed = [['run', 'verify'], ['check'], ['run', 'test:conformance'], ['build']];
    if (!allowed.some((args) => JSON.stringify(args) === JSON.stringify(context.args)))
      throw new Error('Unsupported toolchain action.');
    const output = await run(['soyli', ...context.args], {
      cwd: '/workspace',
      env,
      signal,
      operation: 'check isolated project',
      includeStderr: true,
    });
    console.log(output);
  } else throw new Error('Unsupported isolated job.');
}
if (import.meta.main) {
  await (async () => {
    const { context, timeoutMs } = await Bun.file('/input/input.json').json();
    await withJobDeadline(timeoutMs, (signal) => main(context, signal));
  })().catch((error) => {
    const diagnostic = diagnose(error, 'execute isolated project');
    if (diagnostic.code === 'STUDIO_TIMEOUT') console.log('SOY_JOB_TIMEOUT');
    if (diagnostic.code === 'STUDIO_PROFILE') console.log('SOY_JOB_PROFILE');
    console.error(formatDiagnostic(diagnostic));
    process.exitCode = 1;
  });
}
