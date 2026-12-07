// Loopback-only read gateway. It is reached only through the tunnel: either an
// Access-protected hostname or a Workers VPC service with no public hostname.
import { createServer } from 'node:http';
import { isIP } from 'node:net';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { route } from './routes.mjs';
// Twelve buffered upstream responses at once. With every one an 8 MiB reply
// held by a slow client the process peaked near 305 MiB (freed buffers wait
// for a collection), inside the unit's 384 MiB ceiling. 64 paused waiters cover parallel
// page reads from many visitors. Timers and close listeners are removed on
// every grant, timeout or disconnected client.
export const ACTIVE_READS = 12;
export const WAITING_READS = 64;
export function createReadQueue(timeoutMs = 10_000) {
  let active = 0;
  const waiting = [];
  const permit = () => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = waiting.shift();
      if (next) next.grant();
      else active--;
    };
  };
  return (res) => {
    if (res.destroyed) return Promise.resolve(null);
    if (active < ACTIVE_READS) { active++; return Promise.resolve(permit()); }
    if (waiting.length >= WAITING_READS) return Promise.resolve(null);
    return new Promise(resolve => {
      const cleanup = () => { clearTimeout(timer); res.off('close', cancel); };
      const cancel = () => {
        const index = waiting.indexOf(entry);
        if (index < 0) return;
        waiting.splice(index, 1); cleanup(); resolve(null);
      };
      const entry = { grant() { cleanup(); resolve(permit()); } };
      const timer = setTimeout(cancel, timeoutMs);
      res.once('close', cancel);
      waiting.push(entry);
    });
  };
}
export function edgeHandler(env = process.env) {
  const admit = createReadQueue();
  return async (req, res) => {
    const respond = async (status, text) => {
      if (res.destroyed || res.writableEnded) return;
      await new Promise(resolve => {
        const done = () => { res.off('finish', done); res.off('close', done); resolve(); };
        res.once('finish', done); res.once('close', done);
        res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        res.end(text);
      });
    };
    const release = await admit(res);
    if (!release) { await respond(503, '{}'); return; }
    try {
      const url = new URL(req.url, 'http://localhost');
      const kind = route(url.pathname, req.method);
      if (!kind) { await respond(404, '{}'); return; }
      if (kind === 'method') { await respond(405, '{}'); return; }
      if (kind === 'health') { await respond(200, 'ok\n'); return; }
      if (kind === 'tally') {
        // The route allows only fixed file names, so the name is safe to use.
        const data = await readFile(`${env.PUBLIC_DIRECTORY}/${url.pathname.slice('/data/'.length)}`);
        if (data.length > 8 * 1024 * 1024) throw new Error('oversize');
        await respond(200, data); return;
      }
      const chunks = []; let size = 0;
      for await (const chunk of req) { size += chunk.length; if (size > 65536) { await respond(413, '{}'); return; } chunks.push(chunk); }
      const path = kind === 'rpc' ? url.pathname.slice(8) : url.pathname.slice(16);
      const headers = { 'Content-Type': 'application/json' };
      if (kind === 'rpc' && env.TOS_RPC_API_KEY) headers['X-API-Key'] = env.TOS_RPC_API_KEY;
      // The Worker names the visitor (from Cloudflare's CF-Connecting-IP) so the
      // node's per-IP read budget applies per visitor rather than to this
      // gateway as a whole. Only a well-formed address is passed on.
      const visitor = String(req.headers['x-toscan-client-ip'] ?? '');
      if (kind === 'rpc' && isIP(visitor)) headers['X-Real-IP'] = visitor;
      const upstream = await fetch(`${kind === 'rpc' ? 'http://127.0.0.1:8081' : 'http://127.0.0.1:18082'}${path}${url.search}`, { method: req.method, headers, body: req.method === 'POST' ? Buffer.concat(chunks) : undefined, redirect: 'error', signal: AbortSignal.timeout(15000) });
      // Bound buffered response memory under the service cgroup as well as concurrency.
      // Chunks are viewed, not copied, and dropped once joined, so a reply
      // holds one buffer of at most 8 MiB while it is written out.
      let body = []; let length = 0;
      for await (const part of upstream.body ?? []) {
        length += part.length; if (length > 8 * 1024 * 1024) throw new Error('oversize');
        body.push(Buffer.from(part.buffer, part.byteOffset, part.byteLength));
      }
      const payload = Buffer.concat(body, length); body = [];
      await respond(upstream.status, payload);
    } catch (error) { await respond(error.code === 'ENOENT' ? 404 : 502, '{}'); }
    finally { release(); }
  };
}
export function createEdgeServer(env = process.env) {
  const server = createServer({ requestTimeout: 20000, headersTimeout: 10000, maxHeaderSize: 8192 }, edgeHandler(env));
  server.maxConnections = ACTIVE_READS + WAITING_READS + 4; // Active reads, waiters and four header readers.
  server.setTimeout(30_000, socket => socket.destroy());
  return server;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const server = createEdgeServer();
  server.listen(18083, '127.0.0.1');
}
