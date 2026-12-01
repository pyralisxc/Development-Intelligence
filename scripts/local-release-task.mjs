import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { prepareLocalRelease } from './local-release-prepare.mjs';
import { applyPendingLocalRelease } from './local-release-apply.mjs';
import { rollbackRelease, withReleaseLease } from './local-release-state.mjs';

const [operation, root, argument] = process.argv.slice(2);
if (!root || !['prepare', 'apply', 'rollback'].includes(operation)) throw new Error('Invalid local release operation');
const base = await fs.realpath(root), statusPath = path.join(base, 'release-operation.json');
async function status(value) {
  const temporary = `${statusPath}.${randomBytes(12).toString('hex')}.tmp`;
  try { await fs.writeFile(temporary, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 }); await fs.rename(temporary, statusPath); }
  finally { await fs.rm(temporary, { force: true }); }
}
async function waitForHome(raw) {
  const pid = Number(raw);
  if (!Number.isSafeInteger(pid) || pid < 1 || pid === process.pid) throw new Error('The launcher handoff is invalid');
  for (let attempt = 0; attempt < 300; attempt++) {
    try { process.kill(pid, 0); }
    catch (error) { if (error.code === 'ESRCH') return; throw error; }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('The launcher did not close. Reopen it and try again.');
}
await withReleaseLease(base, async () => {
  await status({ operation, state: 'running', message: operation === 'prepare' ? 'Downloading and checking the release.' : 'Changing the installed release.' });
  try {
    if (operation === 'prepare') {
      const result = await prepareLocalRelease(base, argument, (phase, completed, total) => status({ operation, state: 'running',
        message: phase === 'download' && total ? `Downloading release: ${Math.min(100, Math.floor(completed * 100 / total))}%.` : 'Checking and staging the release.' }));
      await status({ operation, state: result.upToDate ? 'complete' : 'ready', track: result.track, version: result.version, sourceRevision: result.sourceRevision, message: result.upToDate ? 'This installation is already up to date.' : 'The release is ready to apply.' });
    } else {
      await waitForHome(argument);
      // The stable bootstrap exits just after its home child; allow that brief
      // handoff to settle without ever overriding another running engine.
      for (let attempt = 0; ; attempt++) {
        try { if (operation === 'apply') await applyPendingLocalRelease(base); else await rollbackRelease(base); break; }
        catch (error) {
          if (!(error instanceof Error) || !error.message.startsWith('Close the local Workbench') || attempt >= 20) throw error;
          await new Promise(resolve => setTimeout(resolve, 100));
        }
      }
      await status({ operation, state: 'complete', message: operation === 'apply' ? 'The selected release is active.' : 'The previous release is active.' });
    }
  } catch (error) {
    // Never persist provider responses, credentials, URLs or raw exceptions.
    const known = error instanceof Error && /^(Close the local Workbench|Preview developer access|Preview sign-in belongs|The previous release cannot|No previous release|This update cannot|This release is older|This release needs a newer launcher|Release verification is not configured|Release information is unavailable|The launcher did not close|The candidate|Select the prepared release track)/u.test(error.message);
    await status({ operation, state: 'failed', message: known ? error.message : 'The release operation failed. Check the selected account and try again.' });
  }
}, 'task');
