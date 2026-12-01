// Forced SSH command: accepts only one schema-checked public file on stdin.
// No command arguments, paths or environment from the publisher are evaluated.
import { readFile, open, rename, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import Ajv2020 from 'ajv/dist/2020.js';
export async function receive(input, directory, schema) {
  const chunks = []; let length = 0;
  for await (const chunk of input) { length += chunk.length; if (length > 8 * 1024 * 1024) throw new Error('publication too large'); chunks.push(Buffer.from(chunk)); }
  const bytes = Buffer.concat(chunks);
  const validate = new Ajv2020().compile(schema);
  if (!validate(JSON.parse(bytes.toString('utf8')))) throw new Error('invalid public publication');
  const path = `${directory}/.uptime-${randomUUID()}.part`;
  try {
    const file = await open(path, 'wx', 0o644);
    try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
    await rename(path, `${directory}/validators-uptime.v1.json`);
    const parent = await open(directory, 'r');
    try { await parent.sync(); } finally { await parent.close(); }
  } finally { await unlink(path).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
}
if (process.argv[1]?.endsWith('/receive-uptime.mjs')) {
  try { await receive(process.stdin, '/var/lib/toscan-public', JSON.parse(await readFile(new URL('../../src/data/uptime/validators-uptime.v1.schema.json', import.meta.url), 'utf8'))); }
  catch { console.error('Public publication refused'); process.exitCode = 1; }
}
