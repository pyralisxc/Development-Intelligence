import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, mkdir, cp, copyFile, readFile, writeFile, symlink, rm, readdir } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { spawn } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import os from 'node:os';import path from 'node:path';
import yazl from 'yazl';import { create as createTar } from 'tar';
import { stageReleaseDirectory, initializeReleaseState, readReleaseState } from './local-release-state.mjs';
const temp=await mkdtemp(path.join(os.tmpdir(),'di-handoff-'));let app,url,launcher;
try {
 app=path.join(temp,'app');await mkdir(app);await mkdir(path.join(temp,'data'));
 const source=path.join(temp,'source');for(const dir of ['dist/src/accounts','scripts','runtime','node_modules'])await mkdir(path.join(source,dir),{recursive:true});
 const old={sourceRevision:'a'.repeat(40),version:'2.9.0',track:'main',platform:process.platform,architecture:process.arch,data:{readMin:1,readMax:1,write:1},sequence:1};
 await writeFile(path.join(source,'release.json'),JSON.stringify(old));await writeFile(path.join(source,'package.json'),'{"type":"module"}');
 await writeFile(path.join(source,'dist/src/graphCli.js'),'');await writeFile(path.join(source,'dist/src/http.js'),"import {createServer} from 'node:http';export function createDevelopmentIntelligenceServer(){return createServer((_q,r)=>r.end('ok'))}");
 await writeFile(path.join(source,'dist/src/accounts/localComputer.js'),"export async function previewReleaseAccountOrigin(){throw Object.assign(Error('missing'),{code:'ENOENT'})}");
 await copyFile(process.execPath,path.join(source,'runtime',process.platform==='win32'?'node.exe':'node'));
 const scripts=['local-home.mjs','local-launcher.mjs','local-release-task.mjs','local-release-prepare.mjs','local-release-apply.mjs','local-release-probe.mjs','local-release-state.mjs','local-release-verification.mjs','local-release-download.mjs'];
 for(const name of scripts)await copyFile(path.join('scripts',name),path.join(source,'scripts',name));
 const oldId=await stageReleaseDirectory(app,source,old);await initializeReleaseState(app,oldId,old,1);
 for(const name of ['local-bootstrap.mjs','local-process-guard.mjs','local-release-state.mjs'])await copyFile(path.join('scripts',name),path.join(app,name));
 await rm(path.join(app,'versions',oldId,'node_modules'),{recursive:true});await symlink(path.resolve('node_modules'),path.join(app,'versions',oldId,'node_modules'),'junction');
 await writeFile(path.join(app,'local-settings.json'),JSON.stringify({dataDir:path.join(temp,'data')}));
 const {privateKey,publicKey}=generateKeyPairSync('ed25519');await writeFile(path.join(app,'release-trust.json'),JSON.stringify({format:1,mainOrigin:'https://main.test',keys:{main:publicKey.export({type:'spki',format:'pem'})}}));
 const next={...old,sourceRevision:'b'.repeat(40),sequence:2};const bundleRoot=path.join(temp,'bundle'),bundle=path.join(bundleRoot,'Development-Intelligence-Local');await mkdir(bundleRoot);await cp(source,bundle,{recursive:true});await writeFile(path.join(bundle,'release.json'),JSON.stringify(next));
 const archive=path.join(temp,'archive');if(process.platform==='win32'){const zip=new yazl.ZipFile();zip.addEmptyDirectory('Development-Intelligence-Local/node_modules/');async function add(dir,prefix){for(const e of await readdir(dir,{withFileTypes:true})){if(e.name==='node_modules')continue;const rel=prefix+'/'+e.name,absolute=path.join(dir,e.name);if(e.isDirectory())await add(absolute,rel);else zip.addFile(absolute,rel)}}await add(bundle,'Development-Intelligence-Local');zip.end();await pipeline(zip.outputStream,createWriteStream(archive))}else await createTar({cwd:bundleRoot,file:archive,gzip:true},['Development-Intelligence-Local']);
 const bytes=await readFile(archive),payload=Buffer.from(JSON.stringify({...next,format:1,sha256:createHash('sha256').update(bytes).digest('hex'),size:bytes.length,issuedAt:Date.now(),expiresAt:Date.now()+120000}));const envelope={payload:payload.toString('base64url'),signature:sign(null,payload,privateKey).toString('base64url')};
 const fixture=path.join(temp,'fixture.json');await writeFile(fixture,JSON.stringify({envelope,downloadUrl:'https://test.private.blob.vercel-storage.com/package'}));
 const preload=path.join(temp,'fetch.mjs');await writeFile(preload,`import {readFile} from 'node:fs/promises';const native=globalThis.fetch;globalThis.fetch=async (x,o)=>{const u=new URL(x);if(u.hostname==='main.test')return new Response(await readFile(${JSON.stringify(fixture)}),{headers:{'content-type':'application/json'}});if(u.hostname==='test.private.blob.vercel-storage.com')return new Response(await readFile(${JSON.stringify(archive)}));return native(x,o)};`);
 launcher=spawn(process.execPath,[path.join(app,'local-bootstrap.mjs'),'home','--print-url'],{env:{...process.env,NODE_OPTIONS:`--import=${pathToFileURL(preload).href}`},stdio:['ignore','pipe','pipe'],windowsHide:true});let out='';url=await new Promise((resolve,reject)=>{launcher.stdout.on('data',chunk=>{out+=chunk;const line=out.split('\n')[0].trim();if(line.startsWith('http://'))resolve(line)});launcher.once('error',reject);launcher.once('exit',()=>reject(Error('Launcher exited early')))});
 const headers={origin:new URL(url).origin,'content-type':'application/x-www-form-urlencoded'};let response=await fetch(url,{method:'POST',headers,body:'action=release-download'});assert.equal(response.status,200);
 async function waitState(state){for(let i=0;i<600;i++){let x;try{x=JSON.parse(await readFile(path.join(app,'release-operation.json'),'utf8'))}catch{}if(x?.state===state)return x;if(x?.state==='failed')throw Error(x.message);await new Promise(r=>setTimeout(r,100))}throw Error('Timed out waiting for '+state)}
 await waitState('ready');assert.equal((await readReleaseState(app)).current,oldId);const pending=JSON.parse(await readFile(path.join(app,'pending-release.json'),'utf8'));
 await rm(path.join(app,'versions',pending.id,'node_modules'),{recursive:true});await symlink(path.resolve('node_modules'),path.join(app,'versions',pending.id,'node_modules'),'junction');
 response=await fetch(url,{method:'POST',headers,body:'action=release-apply'});assert.equal(response.status,200);await waitState('complete');assert.equal((await readReleaseState(app)).current,pending.id);
 console.log('Launcher download and separate-process activation handoff passed with a simulated signed feed.');
} finally {if(url)await fetch(url,{method:'POST',headers:{origin:new URL(url).origin,'content-type':'application/x-www-form-urlencoded'},body:'action=close'}).catch(()=>{});launcher?.kill();if(app){let entries=[];try{entries=await readdir(path.join(app,'running'))}catch{}for(const e of entries){try{const x=JSON.parse(await readFile(path.join(app,'running',e),'utf8'));if(Number.isSafeInteger(x.pid)&&x.pid>0&&x.pid!==process.pid)process.kill(x.pid)}catch{}}}await rm(temp,{recursive:true,force:true})}
