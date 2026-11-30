import { indexStore } from '../packages/backend/src/indexed-catalog';

// Relay failures remain visible in health, but external discovery is best-effort.
// Readiness requires a live worker for this release, not every remote relay online.
const maxAgeMs = Number(process.env.SPACE_INDEX_HEALTH_MAX_AGE_MS || 30_000);
const expectedRelease = process.env.SPACE_RELEASE_ID ?? 'local';
const health = indexStore()?.state<{ checkedAt: number; release: string }>('worker');

const ok =
  !!health &&
  typeof health.checkedAt === 'number' &&
  Date.now() - health.checkedAt < maxAgeMs &&
  health.release === expectedRelease;

if (!ok) {
  console.error(
    `Indexer health check failed (expected release=${expectedRelease}, observed=${JSON.stringify(health ?? null)}).`,
  );
  process.exit(1);
}
