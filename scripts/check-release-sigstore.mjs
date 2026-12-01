import assert from 'node:assert/strict';
import { sign, verify } from 'sigstore';

const repo = process.env.GITHUB_REPOSITORY, ref = process.env.GITHUB_REF, id = process.env.GITHUB_REPOSITORY_ID;
if (!repo || !ref || !id) throw new Error('GitHub workflow identity is missing');
const identity = `https://github.com/${repo}/.github/workflows/sigstore-proof.yml@${ref}`;
const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Fulcio's newer identity extensions carry DER UTF8String bytes.
const der = value => { if (Buffer.byteLength(value) > 127) throw new Error('Identity is too long'); return `\x0c${String.fromCharCode(Buffer.byteLength(value))}${value}`; };
const payload = Buffer.from('DI release signing workflow identity proof');
const bundle = await sign(payload);
const policy = { certificateIssuer: 'https://token.actions.githubusercontent.com', certificateIdentityURI: `^${escape(identity)}$`,
  certificateOIDs: { '1.3.6.1.4.1.57264.1.15': der(id), '1.3.6.1.4.1.57264.1.14': der(ref), '1.3.6.1.4.1.57264.1.13': der(process.env.GITHUB_SHA) } };
await verify(bundle, payload, policy);
await assert.rejects(verify(bundle, payload, { ...policy, certificateIdentityURI: '^https://invalid\.example/$' }));
await assert.rejects(verify(bundle, payload, { ...policy, certificateOIDs: { '1.3.6.1.4.1.57264.1.15': der('0') } }));
await assert.rejects(verify(bundle, Buffer.from('tampered'), policy));
console.log('Keyless signing verified the exact workflow and repository identity.');
