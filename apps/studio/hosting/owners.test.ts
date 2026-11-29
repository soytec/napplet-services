import { test, expect } from 'bun:test';
import { DiagnosticError } from '../../../packages/diagnostics/src';
import type { StudioSurface } from '../surface';
import { OwnerStudios } from './owners';

test('owner logout cancels its controller and reconnect waits for cleanup; expired callers cannot reopen it', async () => {
  const owner = 'b'.repeat(64);
  let authorized = true,
    opened = 0,
    closed = 0;
  let finish!: () => void;
  const cleanup = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const registry = new OwnerStudios(
    () => [owner],
    async () => {
      opened++;
      return {
        state: async () => ({ projects: [] }),
        close: async () => {
          closed++;
          await cleanup;
        },
      } as unknown as StudioSurface;
    },
  );
  const verify = () => {
    if (!authorized) throw new DiagnosticError('STUDIO_AUTH', 'Expired session');
  };
  const read = () => registry.read(owner, 'state', verify);
  await read();
  const closing = registry.deactivate(owner);
  const waiting = read().then(
    () => 'opened',
    () => 'expired',
  );
  await Bun.sleep(5);
  expect(opened).toBe(1);
  expect(closed).toBe(1);
  authorized = false;
  finish();
  await closing;
  expect(await waiting).toBe('expired');
  expect(opened).toBe(1);
  authorized = true;
  await read();
  expect(opened).toBe(2);
  await registry.close();
  expect(closed).toBe(2);
  expect(
    await read().then(
      () => 'opened',
      () => 'stopped',
    ),
  ).toBe('stopped');
  expect(opened).toBe(2);
});
