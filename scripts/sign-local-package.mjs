import { promises as fs } from 'node:fs';
import { createLocalReleaseEnvelope } from './publish-local-release.mjs';

const [archive, metadataPath] = process.argv.slice(2);
const { envelope } = await createLocalReleaseEnvelope({ archive, metadataPath });
await fs.writeFile(`${archive}.sigstore.json`, JSON.stringify(envelope) + '\n', { flag: 'wx', mode: 0o600 });
console.log('Created a verified workflow-signed package envelope.');
