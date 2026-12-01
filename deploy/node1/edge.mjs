// Loopback-only read gateway. The tunnel's entire hostname also requires Access.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { route } from './routes.mjs';
export function edgeHandler(env = process.env) {
  let active = 0;
  return async (req, res) => {
    const respond = (status, text) => { res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); res.end(text); };
    if (active >= 4) { respond(503, '{}'); return; }
    active++;
    try {
      const url = new URL(req.url, 'http://localhost');
      const kind = route(url.pathname, req.method);
      if (!kind) { respond(404, '{}'); return; }
      if (kind === 'method') { respond(405, '{}'); return; }
      if (kind === 'health') { respond(200, 'ok\n'); return; }
      if (kind === 'tally') {
        const data = await readFile(`${env.PUBLIC_DIRECTORY}/validators-uptime.v1.json`);
        if (data.length > 8 * 1024 * 1024) throw new Error('oversize');
        respond(200, data); return;
      }
      const chunks = []; let size = 0;
      for await (const chunk of req) { size += chunk.length; if (size > 65536) { respond(413, '{}'); return; } chunks.push(chunk); }
      const path = kind === 'rpc' ? url.pathname.slice(8) : url.pathname.slice(16);
      const headers = { 'Content-Type': 'application/json' };
      if (kind === 'rpc' && env.TOS_RPC_API_KEY) headers['X-API-Key'] = env.TOS_RPC_API_KEY;
      const upstream = await fetch(`${kind === 'rpc' ? 'http://127.0.0.1:8081' : 'http://127.0.0.1:18082'}${path}${url.search}`, { method: req.method, headers, body: req.method === 'POST' ? Buffer.concat(chunks) : undefined, redirect: 'error', signal: AbortSignal.timeout(15000) });
      // Bound buffered response memory under the service cgroup as well as concurrency.
      const body = []; let length = 0;
      for await (const part of upstream.body ?? []) { length += part.length; if (length > 8 * 1024 * 1024) throw new Error('oversize'); body.push(Buffer.from(part)); }
      respond(upstream.status, Buffer.concat(body));
    } catch (error) { respond(error.code === 'ENOENT' ? 404 : 502, '{}'); }
    finally { active--; }
  };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const server = createServer({ requestTimeout: 20000, headersTimeout: 10000, maxHeaderSize: 8192 }, edgeHandler());
  server.maxConnections = 16;
  server.listen(18083, '127.0.0.1');
}
