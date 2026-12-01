import assert from 'node:assert/strict';
import { sign, verify } from 'sigstore';

const repo = process.env.GITHUB_REPOSITORY, ref = process.env.GITHUB_REF, id = process.env.GITHUB_REPOSITORY_ID;
if (!repo || !ref || !id) throw new Error('GitHub workflow identity is missing');
const identity = `https://github.com/${repo}/.github/workflows/sigstore-proof.yml@${ref}`;
const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const payload = Buffer.from('DI release signing workflow identity proof');
const bundle = await sign(payload);
const policy = { certificateIssuer: 'https://token.actions.githubusercontent.com', certificateIdentityURI: `^${escape(identity)}$`,
  certificateOIDs: { '1.3.6.1.4.1.57264.1.15': id } };
await verify(bundle, payload, policy);
await assert.rejects(verify(bundle, payload, { ...policy, certificateIdentityURI: '^https://invalid\.example/$' }));
await assert.rejects(verify(bundle, payload, { ...policy, certificateOIDs: { '1.3.6.1.4.1.57264.1.15': '0' } }));
await assert.rejects(verify(bundle, Buffer.from('tampered'), policy));
console.log('Keyless signing verified the exact workflow and repository identity.');
