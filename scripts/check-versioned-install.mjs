import assert from 'node:assert/strict';
import { mkdtemp, mkdir, copyFile, writeFile, readFile, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import path from 'node:path';import os from 'node:os';
import { readReleaseState } from './local-release-state.mjs';
const temporary=await mkdtemp(path.join(os.tmpdir(),'di-install-check-'));
try {
 const source=path.join(temporary,'bundle');for(const dir of ['dist/src','dist/launcher','scripts','runtime','node_modules'])await mkdir(path.join(source,dir),{recursive:true});
 await writeFile(path.join(source,'dist/launcher/release-auth.mjs'),'export {}');
 const release={version:'2.9.0',sourceRevision:'a'.repeat(40),track:'main',sequence:1,minimumLauncher:1,launcherVersion:1,minimumBootstrap:1,engineAPI:1,launcherEngineMin:1,launcherEngineMax:1,platform:process.platform,architecture:process.arch,data:{readMin:1,readMax:1,write:1}};
 await writeFile(path.join(source,'release.json'),JSON.stringify(release));await writeFile(path.join(source,'package.json'),'{"type":"module"}');await writeFile(path.join(source,'package-lock.json'),'{}');
 await writeFile(path.join(source,'release-trust.json'),JSON.stringify({format:2,mainOrigin:'https://main.test',previewOrigin:'https://preview.test'}));
 for(const f of ['graphCli.js','http.js'])await writeFile(path.join(source,'dist','src',f),'');
 for(const f of ['install-local.mjs','local-release-state.mjs','local-legacy-preflight.mjs','local-bootstrap.mjs','local-process-guard.mjs'])await copyFile(path.join('scripts',f),path.join(source,'scripts',f));
 await writeFile(path.join(source,'scripts','local-home.mjs'),'');await writeFile(path.join(source,'scripts','local-launcher.mjs'),'console.log(JSON.stringify(process.argv.slice(2)))');
 await copyFile(process.execPath,path.join(source,'runtime',process.platform==='win32'?'node.exe':'node'));
 const app=path.join(temporary,'app'),data=path.join(temporary,'data'),scratch=path.join(temporary,'scratch');
 const args=[path.join(source,'scripts','install-local.mjs'),'--versioned','--no-registration','--install-dir',app,'--data-dir',data,'--scratch-dir',scratch];
 const installed=spawnSync(process.execPath,args,{encoding:'utf8',windowsHide:true});assert.equal(installed.status,0,installed.stderr);assert.equal(JSON.parse(installed.stdout).desktop,null);
 assert.equal((await readReleaseState(app)).highest.main,1);
 const run=spawnSync(process.execPath,[path.join(app,'local-bootstrap.mjs'),'command','history'],{encoding:'utf8',windowsHide:true});assert.equal(run.status,0,run.stderr);assert.deepEqual(JSON.parse(run.stdout),['history']);
 await writeFile(path.join(data,'sentinel'),'keep');const repeat=spawnSync(process.execPath,args,{encoding:'utf8',windowsHide:true});assert.notEqual(repeat.status,0);assert.match(repeat.stderr,/Migration for existing installations is not available yet/);assert.equal(await readFile(path.join(data,'sentinel'),'utf8'),'keep');
 const other=spawnSync(process.execPath,[path.join(source,'scripts','install-local.mjs'),'--versioned','--no-registration','--install-dir',path.join(temporary,'other'),'--data-dir',data,'--scratch-dir',path.join(temporary,'other-scratch')],{encoding:'utf8',windowsHide:true});assert.notEqual(other.status,0);assert.equal(await readFile(path.join(data,'sentinel'),'utf8'),'keep');
 console.log('Fresh versioned installation launches and refuses existing installation or data.');
} finally {await rm(temporary,{recursive:true,force:true,maxRetries:10,retryDelay:200})}
