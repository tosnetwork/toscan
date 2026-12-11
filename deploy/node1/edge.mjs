// Loopback-only read gateway. It is reached only through the tunnel: either an
// Access-protected hostname or a Workers VPC service with no public hostname.
import { createServer } from 'node:http';
import { isIP } from 'node:net';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { route, walletReads } from './routes.mjs';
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
// Two limits per visitor, so one visitor cannot fill the shared queue above
// and turn every other visitor away. A rate alone cannot: reads that wait on
// a slow upstream stay outstanding however few arrive each second.
// - Outstanding reads: at most VISITOR_IN_FLIGHT serving or waiting at once,
//   less than half of the ACTIVE_READS + WAITING_READS places. A live home
//   page sends about 30 reads together, so one page load fits.
// - Rate: a token bucket of 120 refilled at 20 a second. The home page
//   repeats its 30 reads every 10 seconds (3 a second per tab), so this
//   leaves room for about six open tabs. Least recently seen visitors are
//   forgotten past VISITORS, so memory stays bounded; a forgotten visitor
//   only starts again from a full bucket.
export const VISITOR_IN_FLIGHT = 32;
export const VISITOR_BURST = 120;
export const VISITOR_PER_SECOND = 20;
export const VISITORS = 10_000;
export function createVisitorLimiter(now = () => Date.now()) {
  const buckets = new Map();
  // Seconds until the visitor may read again, or 0 when the read is admitted.
  return (visitor) => {
    const at = now();
    const bucket = buckets.get(visitor) ?? { tokens: VISITOR_BURST, at };
    buckets.delete(visitor);
    const elapsed = Math.max(at - bucket.at, 0) / 1000;
    bucket.tokens = Math.min(VISITOR_BURST, bucket.tokens + elapsed * VISITOR_PER_SECOND);
    bucket.at = at;
    const admitted = bucket.tokens >= 1;
    if (admitted) bucket.tokens -= 1;
    buckets.set(visitor, bucket);
    if (buckets.size > VISITORS) buckets.delete(buckets.keys().next().value);
    return admitted ? 0 : Math.max(1, Math.ceil((1 - bucket.tokens) / VISITOR_PER_SECOND));
  };
}
// The optional wallet upstream for the wallet index reads. Only a bare origin
// (scheme://host[:port], one trailing slash allowed) is accepted, as in Query
// and the container gateway; anything else refuses to start rather than send
// reads somewhere else.
export function walletUpstream(env) {
  const value = String(env.TOS_WALLET_RPC_UPSTREAM ?? '').trim();
  if (!value) return null;
  let parsed = null;
  try { parsed = new URL(value); } catch { /* reported below */ }
  if (!parsed || !/^https?:\/\/[A-Za-z0-9.:_[\]-]+\/?$/.test(value)) {
    throw new Error('TOS_WALLET_RPC_UPSTREAM must be a bare origin (scheme://host[:port]) without a path, query or credentials');
  }
  return value.replace(/\/$/, '');
}
export function edgeHandler(env = process.env, now = () => Date.now()) {
  const admit = createReadQueue();
  const limit = createVisitorLimiter(now);
  // Outstanding reads per named visitor; an entry is removed at zero, so
  // this holds at most the reads in flight.
  const outstanding = new Map();
  const wallet = walletUpstream(env);
  return async (req, res) => {
    const respond = async (status, text, extra = {}) => {
      if (res.destroyed || res.writableEnded) return;
      await new Promise(resolve => {
        const done = () => { res.off('finish', done); res.off('close', done); resolve(); };
        res.once('finish', done); res.once('close', done);
        res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extra });
        res.end(text);
      });
    };
    // The Worker names the visitor (from Cloudflare's CF-Connecting-IP). Only a
    // well-formed address is used; requests without one (the tunnel's own
    // checks) are not attributed to anyone. Limited before queueing, so a
    // refused read never takes a place in the queue.
    const visitor = String(req.headers['x-toscan-client-ip'] ?? '');
    const named = isIP(visitor) !== 0;
    if (named) {
      const busy = (outstanding.get(visitor) ?? 0) >= VISITOR_IN_FLIGHT;
      const wait = busy ? 1 : limit(visitor);
      if (wait > 0) { req.resume(); await respond(429, '{}', { 'Retry-After': String(wait) }); return; }
      outstanding.set(visitor, (outstanding.get(visitor) ?? 0) + 1);
    }
    const settle = () => {
      if (!named) return;
      const left = (outstanding.get(visitor) ?? 1) - 1;
      if (left > 0) outstanding.set(visitor, left); else outstanding.delete(visitor);
    };
    const release = await admit(res);
    if (!release) { settle(); await respond(503, '{}'); return; }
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
      // Wallet index reads go to the wallet upstream when one is configured, with
      // its own key; the node's key never leaves for another service. Every
      // other node read, and all of them without a wallet upstream, goes to
      // the node.
      const toWallet = kind === 'rpc' && wallet !== null && walletReads.has(path.slice(1));
      const key = toWallet ? env.TOS_WALLET_RPC_API_KEY : env.TOS_RPC_API_KEY;
      if (kind === 'rpc' && key) headers['X-API-Key'] = key;
      // The node's per-IP read budget applies per visitor rather than to this
      // gateway as a whole.
      if (kind === 'rpc' && named) headers['X-Real-IP'] = visitor;
      const origin = toWallet ? wallet : kind === 'rpc' ? 'http://127.0.0.1:8081' : 'http://127.0.0.1:18082';
      const upstream = await fetch(`${origin}${path}${url.search}`, { method: req.method, headers, body: req.method === 'POST' ? Buffer.concat(chunks) : undefined, redirect: 'error', signal: AbortSignal.timeout(15000) });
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
    finally { release(); settle(); }
  };
}
export function createEdgeServer(env = process.env, now = () => Date.now()) {
  const server = createServer({ requestTimeout: 20000, headersTimeout: 10000, maxHeaderSize: 8192 }, edgeHandler(env, now));
  server.maxConnections = ACTIVE_READS + WAITING_READS + 4; // Active reads, waiters and four header readers.
  server.setTimeout(30_000, socket => socket.destroy());
  return server;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const server = createEdgeServer();
  server.listen(18083, '127.0.0.1');
}
