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
 const source=path.join(temp,'source');for(const dir of ['dist/src/accounts','dist/launcher','scripts','runtime','node_modules'])await mkdir(path.join(source,dir),{recursive:true});
 for(const dir of ['scratch','project','shortcuts'])await mkdir(path.join(temp,dir));
 await writeFile(path.join(temp,'data','graph-sentinel'),'keep');
 const old={sourceRevision:'a'.repeat(40),version:'2.9.0',track:'main',platform:process.platform,architecture:process.arch,minimumLauncher:1,launcherVersion:1,minimumBootstrap:1,engineAPI:1,launcherEngineMin:1,launcherEngineMax:1,data:{readMin:1,readMax:1,write:1},sequence:1};
 await writeFile(path.join(source,'release.json'),JSON.stringify(old));await writeFile(path.join(source,'package.json'),'{"type":"module"}');
 await writeFile(path.join(source,'dist/src/graphCli.js'),'');await writeFile(path.join(source,'dist/src/http.js'),"import {createServer} from 'node:http';export function createDevelopmentIntelligenceServer(){return createServer((_q,r)=>r.end('ok'))}");
 await writeFile(path.join(source,'dist/src/accounts/localComputer.js'),"export async function previewReleaseAccountOrigin(){throw Object.assign(Error('missing'),{code:'ENOENT'})}");
 await writeFile(path.join(source,'dist/launcher/release-auth.mjs'),"import {existsSync} from 'node:fs'; export async function previewReleaseAccountOrigin(){throw Object.assign(Error('missing'),{code:'ENOENT'})} export async function signInPreviewReleases(_home,_origin,_open,signal){if(existsSync(process.env.DI_TEST_RELEASE_HOLD_PATH)) await new Promise((_,reject)=>{if(signal.aborted)reject(Error('cancelled'));else signal.addEventListener('abort',()=>reject(Error('cancelled')),{once:true})}); throw Error('fixture private details')} export async function signOutPreviewReleases(){}");
 await copyFile(process.execPath,path.join(source,'runtime',process.platform==='win32'?'node.exe':'node'));
 const scripts=['local-home.mjs','local-launcher.mjs','local-release-task.mjs','local-release-prepare.mjs','local-release-apply.mjs','local-release-probe.mjs','local-release-state.mjs','local-release-verification.mjs','local-release-download.mjs','local-uninstall-helper.mjs'];
 for(const name of scripts)await copyFile(path.join('scripts',name),path.join(source,'scripts',name));
 // Isolated fake-feed tests may include raw fixture errors to diagnose intermittent failures; the shipped task keeps errors sanitized.
 const taskPath=path.join(source,'scripts','local-release-task.mjs');
 const task=await readFile(taskPath,'utf8');
 await writeFile(taskPath,task.replace("'The release operation failed. Check the selected account and try again.'",'String(error.stack || error)'));
 const oldId=await stageReleaseDirectory(app,source,old);await initializeReleaseState(app,oldId,old,1);
 await mkdir(path.join(app,'runtime'));await copyFile(process.execPath,path.join(app,'runtime',process.platform==='win32'?'node.exe':'node'));
 for(const name of ['local-bootstrap.mjs','local-process-guard.mjs','local-release-state.mjs'])await copyFile(path.join('scripts',name),path.join(app,name));
 const {privateKey,publicKey}=generateKeyPairSync('ed25519');
 async function testDependencies(id){const modules=path.join(app,'versions',id,'node_modules');for(const name of ['tar','yauzl'])await symlink(path.resolve('node_modules',name),path.join(modules,name),'junction');const fake=path.join(modules,'sigstore');await mkdir(fake);await writeFile(path.join(fake,'package.json'),'{"type":"module","exports":"./index.js"}');await writeFile(path.join(fake,'index.js'),`import {verify as check} from 'node:crypto';const key=${JSON.stringify(publicKey.export({type:'spki',format:'pem'}))};export async function verify(bundle,payload){if(!check(null,payload,key,Buffer.from(bundle.fixtureSignature||'','base64url')))throw Error('invalid fixture signature')}`)}
 await testDependencies(oldId);
 await writeFile(path.join(app,'local-settings.json'),JSON.stringify({installDir:app,dataDir:path.join(temp,'data'),scratchDir:path.join(temp,'scratch'),repoPath:path.join(temp,'project'),desktopDir:path.join(temp,'shortcuts')}));
 await writeFile(path.join(app,'release-trust.json'),JSON.stringify({format:2,mainOrigin:'https://main.test',previewOrigin:'https://preview.test'}));
 const next={...old,sourceRevision:'b'.repeat(40),sequence:2};const bundleRoot=path.join(temp,'bundle'),bundle=path.join(bundleRoot,'Development-Intelligence-Local');await mkdir(bundleRoot);await cp(source,bundle,{recursive:true});await writeFile(path.join(bundle,'release.json'),JSON.stringify(next));
 const archive=path.join(temp,'archive');if(process.platform==='win32'){const zip=new yazl.ZipFile();zip.addEmptyDirectory('Development-Intelligence-Local/node_modules/');async function add(dir,prefix){for(const e of await readdir(dir,{withFileTypes:true})){if(e.name==='node_modules')continue;const rel=prefix+'/'+e.name,absolute=path.join(dir,e.name);if(e.isDirectory())await add(absolute,rel);else zip.addFile(absolute,rel)}}await add(bundle,'Development-Intelligence-Local');zip.end();await pipeline(zip.outputStream,createWriteStream(archive))}else await createTar({cwd:bundleRoot,file:archive,gzip:true},['Development-Intelligence-Local']);
 const bytes=await readFile(archive),payload=Buffer.from(JSON.stringify({...next,format:1,sha256:createHash('sha256').update(bytes).digest('hex'),size:bytes.length,issuedAt:Date.now(),expiresAt:Date.now()+120000}));const envelope={payload:payload.toString('base64url'),bundle:{fixtureSignature:sign(null,payload,privateKey).toString('base64url')}};
 const fixture=path.join(temp,'fixture.json');await writeFile(fixture,JSON.stringify({envelope,downloadUrl:'https://test.private.blob.vercel-storage.com/package'}));
 const preload=path.join(temp,'fetch.mjs');await writeFile(preload,`import {readFile} from 'node:fs/promises';const native=globalThis.fetch;globalThis.fetch=async (x,o)=>{const u=new URL(x);if(u.hostname==='main.test')return new Response(await readFile(${JSON.stringify(fixture)}),{headers:{'content-type':'application/json'}});if(u.hostname==='test.private.blob.vercel-storage.com')return new Response(await readFile(${JSON.stringify(archive)}));return native(x,o)};`);
 launcher=spawn(process.execPath,[path.join(app,'local-bootstrap.mjs'),'home','--print-url'],{env:{...process.env,DI_TEST_RELEASE_HOLD_PATH:path.join(temp,'hold-auth'),NODE_OPTIONS:`--import=${pathToFileURL(preload).href}`},stdio:['ignore','pipe','pipe'],windowsHide:true});let out='';url=await new Promise((resolve,reject)=>{launcher.stdout.on('data',chunk=>{out+=chunk;const line=out.split('\n')[0].trim();if(line.startsWith('http://'))resolve(line)});launcher.once('error',reject);launcher.once('exit',()=>reject(Error('Launcher exited early')))});
 const headers={origin:new URL(url).origin,'content-type':'application/x-www-form-urlencoded'};
 let response=await fetch(url,{method:'POST',headers,body:'action=release-signin'});assert.equal(response.status,200);
 let signInPage='';for(let attempt=0;attempt<100;attempt++){signInPage=await (await fetch(url)).text();if(signInPage.includes('Preview sign-in did not complete'))break;await new Promise(r=>setTimeout(r,100))}
 assert.match(signInPage,/Preview sign-in did not complete/);assert.doesNotMatch(signInPage,/fixture private details/);
 await writeFile(path.join(temp,'hold-auth'),'hold');
 response=await fetch(url,{method:'POST',headers,body:'action=release-signin'});assert.equal(response.status,200);
 response=await fetch(url,{method:'POST',headers,body:'action=release-signout'});assert.equal(response.status,400);
 response=await fetch(url,{method:'POST',headers,body:'action=release-signin-cancel'});assert.equal(response.status,200);
 let cancelledPage='';for(let attempt=0;attempt<100;attempt++){cancelledPage=await (await fetch(url)).text();if(cancelledPage.includes('Preview sign-in cancelled'))break;await new Promise(r=>setTimeout(r,100))}
 assert.match(cancelledPage,/Preview sign-in cancelled/);
 response=await fetch(url,{method:'POST',headers,body:'action=release-signout'});assert.equal(response.status,200);
 response=await fetch(url,{method:'POST',headers,body:'action=release-download'});assert.equal(response.status,200);
 async function waitState(state){for(let i=0;i<600;i++){let x;try{x=JSON.parse(await readFile(path.join(app,'release-operation.json'),'utf8'))}catch{}if(x?.state===state)return x;if(x?.state==='failed')throw Error(x.message);await new Promise(r=>setTimeout(r,100))}throw Error('Timed out waiting for '+state)}
 await waitState('ready');assert.equal((await readReleaseState(app)).current,oldId);const pending=JSON.parse(await readFile(path.join(app,'pending-release.json'),'utf8'));
 await testDependencies(pending.id);
 response=await fetch(url,{method:'POST',headers,body:'action=release-apply'});assert.equal(response.status,200);await waitState('complete');assert.equal((await readReleaseState(app)).current,pending.id);
 launcher=spawn(process.execPath,[path.join(app,'local-bootstrap.mjs'),'home','--print-url'],{env:{...process.env,NODE_OPTIONS:`--import=${pathToFileURL(preload).href}`},stdio:['ignore','pipe','pipe'],windowsHide:true});out='';url=await new Promise((resolve,reject)=>{launcher.stdout.on('data',chunk=>{out+=chunk;const line=out.split('\n')[0].trim();if(line.startsWith('http://'))resolve(line)});launcher.once('error',reject);launcher.once('exit',()=>reject(Error('Updated launcher exited early')))});
 const removeHeaders={origin:new URL(url).origin,'content-type':'application/x-www-form-urlencoded'};
 response=await fetch(url,{method:'POST',headers:removeHeaders,body:'action=uninstall-confirm'});assert.equal(response.status,200);assert.match(await response.text(),/Project source, graph data/);
 response=await fetch(url,{method:'POST',headers:removeHeaders,body:'action=uninstall'});assert.equal(response.status,200);
 for(let attempt=0;attempt<600;attempt++){try{await readFile(path.join(app,'release-state.json'));const x=JSON.parse(await readFile(path.join(app,'release-operation.json'),'utf8'));if(x?.operation==='uninstall'&&x.state==='failed')throw Error(x.message);await new Promise(r=>setTimeout(r,100))}catch(error){if(error.code==='ENOENT')break;throw error}}
 await assert.rejects(readFile(path.join(app,'release-state.json')));assert.equal(await readFile(path.join(temp,'data','graph-sentinel'),'utf8'),'keep');
 console.log('Launcher download, activation and data-preserving uninstall handoffs passed with a simulated signed feed.');
} finally {if(url)await fetch(url,{method:'POST',headers:{origin:new URL(url).origin,'content-type':'application/x-www-form-urlencoded'},body:'action=close'}).catch(()=>{});launcher?.kill();if(app){let entries=[];try{entries=await readdir(path.join(app,'running'))}catch{}for(const e of entries){try{const x=JSON.parse(await readFile(path.join(app,'running',e),'utf8'));if(Number.isSafeInteger(x.pid)&&x.pid>0&&x.pid!==process.pid)process.kill(x.pid)}catch{}}}await rm(temp,{recursive:true,force:true})}
