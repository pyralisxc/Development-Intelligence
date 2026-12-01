import { createServer } from 'node:http';
import { createServer as tcpServer } from 'node:net';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';
// Exercise the account-link protocol against a disposable real Redis process.
// The REST adapter below is only the transport needed by the Upstash client.
const server = process.env.DEVINT_TEST_REDIS_SERVER || 'redis-server';
const cli = process.env.DEVINT_TEST_REDIS_CLI || 'redis-cli';
const exec=promisify(execFile);
const testScope = randomBytes(12).toString('hex');
const mainScope = `test_${testScope}_main`, previewScope = `test_${testScope}_preview`;
const allocator=tcpServer(); await new Promise(r=>allocator.listen(0,'127.0.0.1',r)); const port=allocator.address().port; await new Promise(r=>allocator.close(r));
const child=spawn(server,['--bind','127.0.0.1','--port',String(port),'--save','','--appendonly','no'],{windowsHide:true,stdio:'ignore'});
let proxy;
try {
 for(let i=0;;i++){try{await exec(cli,['-p',String(port),'PING']);break}catch(e){if(i===30)throw e;await new Promise(r=>setTimeout(r,100))}}
 const execute=async command=>{const {stdout}=await exec(cli,['-p',String(port),'--raw',...command.map(String)],{maxBuffer:1024*1024});let out=stdout.trimEnd();const name=String(command[0]).toUpperCase();let result=out;if(['EVAL','SADD','SREM','SISMEMBER','DEL'].includes(name))result=Number(out);else if(name==='GET'&&(out===''||out==='(nil)'))result=null;return {result}};
 proxy=createServer(async(req,res)=>{try{let raw='';for await(const x of req)raw+=x;const commands=JSON.parse(raw);const result=Array.isArray(commands[0])?await Promise.all(commands.map(execute)):await execute(commands);res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(result));}catch(e){res.writeHead(500,{'content-type':'application/json'});res.end(JSON.stringify({error:e.message}));}});
 await new Promise(r=>proxy.listen(0,'127.0.0.1',r));
 process.env.UPSTASH_REDIS_REST_URL=`http://127.0.0.1:${proxy.address().port}`;process.env.UPSTASH_REDIS_REST_TOKEN='test';process.env.DEVINT_PREVIEW_LINK_KEY=randomBytes(32).toString('hex');process.env.DEVINT_MAIN_ACCOUNT_ORIGIN='https://main.test';process.env.DEVINT_ACCOUNT_NAMESPACE=mainScope;
 const m=await import('../dist/src/accounts/developerAccess.js');
 const user='main-user', preview='preview-user';await m.setDeveloperGrant(user,true);const code=await m.issueDeveloperLinkCode(user);const nonce=randomBytes(32).toString('base64url');
 const link=await m.redeemDeveloperLinkCode(code,nonce);if(await m.redeemDeveloperLinkCode(code,nonce)!==link)throw Error('Retry changed credential');
 try{await m.redeemDeveloperLinkCode(code,randomBytes(32).toString('base64url'));throw Error('Second reservation accepted')}catch(e){if(e.message==='Second reservation accepted')throw e}
 if(!await m.inspectDeveloperLink(link))throw Error('Grant missing');await m.setDeveloperGrant(user,false);if(await m.inspectDeveloperLink(link))throw Error('Revocation did not deny');await m.setDeveloperGrant(user,true);await m.revokeDeveloperLink(link);if(await m.inspectDeveloperLink(link))throw Error('Unlink did not revoke');
 const invalidated=await m.issueDeveloperLinkCode('unlink-all-user');await m.revokeAllDeveloperLinks('unlink-all-user');try{await m.redeemDeveloperLinkCode(invalidated,randomBytes(32).toString('base64url'));throw Error('Unlink all left a valid code')}catch(e){if(e.message==='Unlink all left a valid code')throw e}
 const raceCode=await m.issueDeveloperLinkCode('race-user');const race=await Promise.allSettled([m.redeemDeveloperLinkCode(raceCode,randomBytes(32).toString('base64url')),m.redeemDeveloperLinkCode(raceCode,randomBytes(32).toString('base64url'))]);if(race.filter(x=>x.status==='fulfilled').length!==1)throw Error('Concurrent redemption did not produce one winner');
 const code2=await m.issueDeveloperLinkCode('second-main-user');await m.setDeveloperGrant('second-main-user',true);
 const nativeFetch=globalThis.fetch;let drop=true;globalThis.fetch=async(input,init)=>{if(String(input).startsWith('https://main.test/')){const body=JSON.parse(init.body);process.env.DEVINT_ACCOUNT_NAMESPACE=mainScope;try{let value;if(body.action==='redeem')value={link:await m.redeemDeveloperLinkCode(body.value,body.nonce)};else if(body.action==='inspect')value={allowed:await m.inspectDeveloperLink(body.value)};else {await m.revokeDeveloperLink(body.value);value={revoked:true}};if(drop&&body.action==='redeem'){drop=false;throw Error('simulated lost response')}return new Response(JSON.stringify(value),{status:200,headers:{'content-type':'application/json'}})}finally{process.env.DEVINT_ACCOUNT_NAMESPACE=previewScope}}return nativeFetch(input,init)};
 process.env.DEVINT_ACCOUNT_NAMESPACE=previewScope;try{await m.attachPreviewAccount(preview,code2);throw Error('Lost response was not simulated')}catch(e){if(e.message==='Lost response was not simulated')throw e}
 await m.attachPreviewAccount(preview,code2);if(!await m.previewDeveloperAllowed(preview))throw Error('Retry did not attach');await m.unlinkPreviewAccount(preview);if(await m.previewDeveloperAllowed(preview))throw Error('Preview unlink failed');
 console.log('Redis-backed grant, replay binding, lost-response retry, revocation and unlink checks passed.');
}finally{proxy?.close();child.kill()}
