import { promises as fs, unlinkSync } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { withReleaseLease } from './local-release-state.mjs';

// Loaded before a versioned Node engine starts. Registration and release
// activation share the OS-backed lease, preventing a new engine from slipping
// between the updater's process check and pointer change.
const root = process.env.DEVINT_INSTALL_ROOT;
if (root) {
  const dir = path.join(root, 'running');
  const file = path.join(dir, `${randomBytes(16).toString('hex')}.json`);
  let registered = false;
  for (let attempt = 0; attempt < 100 && !registered; attempt++) {
    try {
      await withReleaseLease(root, async () => {
        await fs.mkdir(dir, { recursive: true, mode: 0o700 });
        await fs.writeFile(file, JSON.stringify({ pid: process.pid }), { flag: 'wx', mode: 0o600 });
      });
      registered = true;
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes('lease is in use') || attempt === 99) throw error;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  process.once('exit', () => { try { unlinkSync(file); } catch {} });
}
