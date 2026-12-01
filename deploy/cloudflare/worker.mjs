import { route } from '../node1/routes.mjs';
const security = {
  'Content-Security-Policy': "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
};
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const kind = route(url.pathname, request.method);
    let response;
    try {
      if (kind === 'method') response = new Response('Method not allowed', { status: 405 });
      else if (kind) {
        if (!env.ORIGIN || !env.ACCESS_CLIENT_ID || !env.ACCESS_CLIENT_SECRET) throw new Error('origin unavailable');
        const origin = new URL(env.ORIGIN);
        if (origin.protocol !== 'https:' || origin.pathname !== '/' || origin.username || origin.password || origin.search || origin.hash) throw new Error('invalid origin');
        if (Number(request.headers.get('content-length') ?? 0) > 65536) return new Response('Too large', { status: 413 });
        // Do not forward client credentials, cookies, host or redirects.
        const headers = { 'CF-Access-Client-Id': env.ACCESS_CLIENT_ID, 'CF-Access-Client-Secret': env.ACCESS_CLIENT_SECRET, 'Content-Type': 'application/json' };
        const upstream = await fetch(`${origin.origin}${url.pathname}${url.search}`, { method: request.method, body: request.method === 'POST' ? request.body : undefined, headers, redirect: 'manual', signal: AbortSignal.timeout(20000) });
        if (upstream.status >= 300 && upstream.status < 400) throw new Error('origin redirect');
        response = new Response(upstream.body, { status: upstream.status, headers: { 'Content-Type': kind === 'health' ? 'text/plain' : 'application/json', 'Cache-Control': 'no-store' } });
      } else if (url.pathname.startsWith('/tos-rpc') || url.pathname.startsWith('/tos-service-api') || url.pathname.startsWith('/data/')) response = new Response('Not found', { status: 404 });
      else response = await env.ASSETS.fetch(request);
    } catch { response = new Response('Explorer origin unavailable', { status: 502 }); }
    const result = new Response(response.body, response);
    for (const [key, value] of Object.entries(security)) result.headers.set(key, value);
    return result;
  },
};
