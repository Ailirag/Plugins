import { fileURLToPath } from 'node:url';
import { supervise } from '../index.js';
supervise({ source: fileURLToPath(new URL('./mock-bridge.cjs', import.meta.url)), port: Number(process.argv[2]) },
  async () => ({ value: 'mock-only-test-token' }),
  (_level, text) => { if (text.includes('Worker ready')) setTimeout(() => process.exit(0), 30); });
// Keep the stand-in Host available for startup, but do not invoke its disposer.
setTimeout(() => process.exit(2), 7_000);
