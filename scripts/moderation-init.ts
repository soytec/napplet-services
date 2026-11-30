import { resolve } from 'node:path';
import { initializePolicy } from '../packages/moderation/src/policy';

if (!process.argv[2]) {
  console.error('Usage: bun scripts/moderation-init.ts /absolute/path/policy.json');
  process.exit(1);
}

initializePolicy(resolve(process.argv[2]));
console.log('Moderation policy initialized.');
