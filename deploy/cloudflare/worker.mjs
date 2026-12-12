import { route } from '../node1/routes.mjs';
// Cloudflare Web Analytics injects its beacon script from this one host; the
// beacon reports to the site's own /cdn-cgi/rum, which 'self' already covers.
const ANALYTICS_SCRIPT_HOST = 'https://static.cloudflareinsights.com';
/**
 * The Content-Security-Policy. An HTML page gets a fresh nonce: Cloudflare's
 * JavaScript Detections injects an inline script into HTML and copies the
 * nonce from this header onto it. No other inline script is allowed.
 */
export function contentSecurityPolicy(nonce) {
  const scripts = nonce ? `'self' 'nonce-${nonce}' ${ANALYTICS_SCRIPT_HOST}` : `'self' ${ANALYTICS_SCRIPT_HOST}`;
  return `default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src ${scripts}; frame-ancestors 'none'; base-uri 'self'; form-action 'self'`;
}
/** 128 random bits, base64: unguessable, and new for every page. */
function freshNonce() {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
}
const security = {
  'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
  // HTTPS only for a year once seen, so a first plain-HTTP request cannot be
  // used to downgrade later visits. Subdomains are left to their own policy.
  'Strict-Transport-Security': 'max-age=31536000',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
};
const STATIC_FILE = /^\/(?:assets\/[^/]+|[^/]+\.(?:svg|png|ico|json|txt|xml|webmanifest|js|css|map|woff2?))$/;
// The tunnel to the origin drops all its connections at once for a few
// seconds at a time. Every allowed route is a read, so a request that could
// not reach the origin at all is sent again after these waits. An answer
// from the origin, whatever its status, is final, and so is a timeout: it
// may mean the origin is slow rather than unreachable. The 40-second limit
// applies to each attempt, not to the request as a whole.
export const ORIGIN_RETRY_DELAYS_MS = [500, 1000, 2000, 3000];
const ORIGIN_TIMEOUT_MS = 40000;
const MAX_BODY_BYTES = 65536;
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
// Up to 20% either way, so visitors that failed together do not all come
// back to the origin at the same instant.
const jittered = (ms) => Math.round(ms * (0.8 + Math.random() * 0.4));

/**
 * Reads a request body into one buffer, keeping no more than the limit: the
 * stream is cancelled as soon as it goes over, without waiting for its end.
 * Returns null for an oversized body.
 */
async function readBounded(stream) {
  if (!stream) return new ArrayBuffer(0);
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
  return body.buffer;
}
// With a standby origin, these answers from one origin send the read to the
// other: the gateway or Query is down, overloaded or not ready. Any other
// answer, 429 included, is the origin's own and is final.
export const FAILOVER_STATUSES = new Set([502, 503, 504]);
// The standby's own health, read from the standby alone (never failed over),
// so the external monitor notices a broken standby before it is needed.
export const STANDBY_PROBES = new Map([
  ['/standby/data/host-health.v1.json', '/data/host-health.v1.json'],
  ['/standby/tos-service-api/explorer/status', '/tos-service-api/explorer/status'],
]);
/**
 * Sends a read to the origins in turn: the primary, then the standby if there
 * is one, alternating for the bounded retries. With one origin this is the
 * plain retry above. The first switch to the standby is immediate; a wait
 * comes only before an origin is tried again. A timeout ends the read on a
 * single origin, and on two after both have been tried, so a slow origin
 * costs at most one more attempt. The last attempt's answer or failure is
 * final.
 */
async function sendToOrigins(origins, path, init) {
  for (let attempt = 0; ; attempt++) {
    const send = origins[attempt % origins.length];
    const final = attempt >= ORIGIN_RETRY_DELAYS_MS.length;
    try {
      const response = await send(path, { ...init, signal: AbortSignal.timeout(ORIGIN_TIMEOUT_MS) });
      if (origins.length < 2 || final || !FAILOVER_STATUSES.has(response.status)) return response;
      await response.body?.cancel().catch(() => {});
    } catch (error) {
      if (final) throw error;
      if (error?.name === 'TimeoutError' && attempt + 1 >= origins.length) throw error;
    }
    if (attempt + 1 >= origins.length) await sleep(jittered(ORIGIN_RETRY_DELAYS_MS[attempt]));
  }
}
class TooLarge extends Error {}
// Explorer reads are public: no credential, cookie or visitor detail reaches
// the origin except the visitor's address, used only for rate limits, so an
// answer does not depend on who asked. A successful one is kept in this
// Cloudflare location's cache for a few seconds; repeated reads of the same
// list or status then skip the round trip to the origin, which is where the
// slow tail of an API read is spent. Browsers still get no-store. Freshness
// is measured in tens of seconds, so a few seconds more is well inside it.
export const EDGE_CACHE_SECONDS = 5;
const edgeCache = () => globalThis.caches?.default;
const edgeCacheKey = (url) => new Request(url.toString(), { method: 'GET' });
const CONDITIONAL_HEADERS = ['If-None-Match', 'If-Modified-Since', 'If-Match', 'If-Unmodified-Since', 'If-Range', 'Range'];
/** The app shell request, without anything that could make the answer partial or a 304. */
function shellRequest(url, request) {
  const headers = new Headers(request.headers);
  for (const name of CONDITIONAL_HEADERS) headers.delete(name);
  return new Request(new URL('/', url), { method: request.method, headers });
}
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const kind = route(url.pathname, request.method);
    let response;
    try {
      const probe = STANDBY_PROBES.get(url.pathname);
      if (probe !== undefined) {
        if (request.method !== 'GET') response = new Response('Method not allowed', { status: 405 });
        else if (!env.ORIGIN_VPC_STANDBY) response = new Response('Not found', { status: 404 });
        else {
          // The visitor is named as on every other read, so the gateway's
          // per-visitor limits apply to these paths too.
          const named = request.headers.get('CF-Connecting-IP');
          const headers = named ? { 'X-Toscan-Client-Ip': named } : {};
          const upstream = await env.ORIGIN_VPC_STANDBY.fetch(`http://127.0.0.1:18083${probe}`, { method: 'GET', headers, redirect: 'manual', signal: AbortSignal.timeout(ORIGIN_TIMEOUT_MS) });
          const relayed = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
          const retry = upstream.headers.get('Retry-After') ?? '';
          if (upstream.status === 429 && /^[0-9]{1,4}$/.test(retry)) relayed['Retry-After'] = retry;
          response = upstream.status >= 300 && upstream.status < 400
            ? new Response('Bad gateway', { status: 502 })
            : new Response(upstream.body, { status: upstream.status, headers: relayed });
        }
      } else if (kind === 'method') response = new Response('Method not allowed', { status: 405 });
      else if (kind) {
        // Either a Workers VPC binding to the tunnel (the origin has no public
        // hostname), or a public tunnel hostname protected by Access service auth.
        // A standby origin, its own gateway through its own tunnel, is used
        // only with the VPC binding.
        let origins;
        if (env.ORIGIN_VPC) {
          origins = [env.ORIGIN_VPC, env.ORIGIN_VPC_STANDBY].filter(Boolean)
            .map((binding) => (path, init) => binding.fetch(`http://127.0.0.1:18083${path}`, init));
        } else {
          if (!env.ORIGIN || !env.ACCESS_CLIENT_ID || !env.ACCESS_CLIENT_SECRET) throw new Error('origin unavailable');
          const origin = new URL(env.ORIGIN);
          if (origin.protocol !== 'https:' || origin.pathname !== '/' || origin.username || origin.password || origin.search || origin.hash) throw new Error('invalid origin');
          origins = [(path, init) => fetch(`${origin.origin}${path}`, { ...init, headers: { ...init.headers, 'CF-Access-Client-Id': env.ACCESS_CLIENT_ID, 'CF-Access-Client-Secret': env.ACCESS_CLIENT_SECRET } })];
        }
        if (Number(request.headers.get('content-length') ?? 0) > MAX_BODY_BYTES) throw new TooLarge();
        // Do not forward client credentials, cookies, host or redirects. The
        // visitor address comes only from Cloudflare, never from the request.
        const headers = { 'Content-Type': 'application/json' };
        const visitor = request.headers.get('CF-Connecting-IP');
        if (visitor) headers['X-Toscan-Client-Ip'] = visitor;
        // The body is read once, bounded as it arrives, so a retry can send
        // it again.
        const body = request.method === 'POST' ? await readBounded(request.body) : undefined;
        if (body === null) throw new TooLarge();
        const cache = kind === 'query' ? edgeCache() : undefined;
        const cached = cache ? await cache.match(edgeCacheKey(url)).catch(() => undefined) : undefined;
        const upstream = cached ?? await sendToOrigins(origins, `${url.pathname}${url.search}`, { method: request.method, body, headers, redirect: 'manual' });
        if (upstream.status >= 300 && upstream.status < 400) throw new Error('origin redirect');
        const relayed = { 'Content-Type': kind === 'health' ? 'text/plain' : 'application/json', 'Cache-Control': 'no-store' };
        if (cache && !cached && upstream.status === 200) {
          const [kept, sent] = upstream.body ? upstream.body.tee() : [null, null];
          const store = cache.put(edgeCacheKey(url), new Response(kept, { status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': `max-age=${EDGE_CACHE_SECONDS}` } })).catch(() => {});
          if (ctx?.waitUntil) ctx.waitUntil(store);
          response = new Response(sent, { status: 200, headers: relayed });
        } else {
        // The gateway's per-visitor limit says when to try again; only a
        // whole number of seconds is passed on.
        const retry = upstream.headers.get('Retry-After') ?? '';
        if (upstream.status === 429 && /^[0-9]{1,4}$/.test(retry)) relayed['Retry-After'] = retry;
        response = new Response(upstream.body, { status: upstream.status, headers: relayed });
        }
      } else if (url.pathname.startsWith('/tos-service-api/explorer/')) {
        // A path the allow-list refuses (empty, or with characters no
        // identifier uses) can only come from input that is no identifier. Answer in the query service's own shape so the
        // page shows a final "invalid request" instead of retrying an outage.
        response = new Response(JSON.stringify({ ok: false, error: { message: 'This is not a valid explorer request.' } }), { status: 400, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
      } else if (url.pathname.startsWith('/tos-rpc') || url.pathname.startsWith('/tos-service-api') || url.pathname.startsWith('/data/')) response = new Response('Not found', { status: 404 });
      // Only built files are served by path. Every other path is an explorer
      // route and gets the app shell as it stands: the asset server would
      // otherwise canonicalize the path with a redirect, decoding %2F into a
      // separator and breaking routes whose hashes contain '/'.
      // The shell is always fetched whole: a 304 would leave the browser on a
      // page it already holds, whose injected script carries an older nonce.
      else response = await env.ASSETS.fetch(STATIC_FILE.test(url.pathname) ? request : shellRequest(url, request));
    } catch (error) {
      response = error instanceof TooLarge ? new Response('Too large', { status: 413 }) : new Response('Explorer origin unavailable', { status: 502 });
    }
    const result = new Response(response.body, response);
    for (const [key, value] of Object.entries(security)) result.headers.set(key, value);
    if (/^text\/html\b/i.test(result.headers.get('Content-Type') ?? '')) {
      result.headers.set('Content-Security-Policy', contentSecurityPolicy(freshNonce()));
      // A page must never be reused under a later header with another nonce:
      // its injected script would then be refused. The shell is small.
      result.headers.set('Cache-Control', 'no-store');
      result.headers.delete('ETag');
      result.headers.delete('Last-Modified');
    } else {
      result.headers.set('Content-Security-Policy', contentSecurityPolicy(null));
    }
    return result;
  },
};
