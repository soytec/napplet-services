import { PrivateKeySigner } from '@contextvm/sdk/signer';
import { CvmConnection, validateProvider } from '@soytec/runtime/multiplayer/client';

const relays = (process.env.SPACE_CVM_RELAYS ?? '')
  .split(',')
  .map((entry) => entry.trim())
  .filter(Boolean);
const provider = validateProvider({ pubkey: process.env.SPACE_CVM_PUBKEY, relays }, relays);

for (let attempt = 0; attempt < 3; attempt += 1) {
  const connection = new CvmConnection(provider, new PrivateKeySigner());
  try {
    const result = await connection.tool('soy_session');
    if (result.version !== 1) throw new Error('Wrong CVM backend contract version.');
    if (process.env.SPACE_DYNAMIC_ENABLED === '1') {
      const families = Array.isArray(result.families) ? (result.families as string[]) : [];
      const dynamic = result.dynamic as
        | { isolation?: { profile?: string }; admission?: string }
        | undefined;
      if (
        !families.includes('soy.backends.v1') ||
        dynamic?.isolation?.profile !== 'soy-linux-bwrap-v1' ||
        dynamic?.admission !== 'allowlist'
      ) {
        throw new Error('Dynamic backend isolation/admission health is unavailable.');
      }
    }
    break;
  } catch (error) {
    if (attempt === 2) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    }
    await Bun.sleep(500);
  } finally {
    await connection.close();
  }
}
