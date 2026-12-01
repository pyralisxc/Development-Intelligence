import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { releaseDirectory } from './local-release-state.mjs';

/** Start the candidate with empty disposable data, never the user's graph. */
export async function probeStagedRelease(root, id) {
  const engine = await releaseDirectory(root, id), temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'di-release-probe-'));
  try {
    const settings = path.join(temporary, 'settings.json');
    await fs.writeFile(settings, JSON.stringify({ dataDir: temporary, scratchDir: temporary, port: 8787 }));
    const code = `import { pathToFileURL } from 'node:url';
      const { createDevelopmentIntelligenceServer } = await import(pathToFileURL(process.argv[1]).href);
      const server = createDevelopmentIntelligenceServer();
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) });
      const origin = 'http://127.0.0.1:' + server.address().port;
      const health = await fetch(origin + '/health');
      const page = await fetch(origin + '/workbench');
      if (!health.ok || !page.ok) throw Error('Candidate did not serve the local Workbench');
      server.closeAllConnections?.(); server.close(); process.exit(0);`;
    const runtime = path.join(engine, 'runtime', process.platform === 'win32' ? 'node.exe' : 'node');
    const env = { PATH: process.env.PATH || '', SystemRoot: process.env.SystemRoot || '', WINDIR: process.env.WINDIR || '',
      TEMP: temporary, TMP: temporary, HOME: temporary, DEVINT_AUTH_MODE: 'none', DEVINT_ALLOW_UNAUTHENTICATED: '1',
      DEVINT_LOCAL_SETTINGS: settings, DEVINT_LOCAL_GRAPH_DIR: temporary, DEVINT_PROJECTS_JSON: '{}' };
    const child = spawn(runtime, ['--input-type=module', '-e', code, path.join(engine, 'dist', 'src', 'http.js')], { env, stdio: 'ignore', windowsHide: true });
    const exit = await new Promise((resolve, reject) => {
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; child.kill(); }, 60_000);
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('exit', code => { clearTimeout(timer); if (timedOut) reject(new Error('The candidate startup check timed out')); else resolve(code); });
    });
    if (exit !== 0) throw new Error('The candidate could not start a local Workbench');
  } finally { await fs.rm(temporary, { recursive: true, force: true }); }
}
