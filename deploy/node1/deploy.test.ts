// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import { readFile, mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { Readable } from 'node:stream';
import worker, { EDGE_CACHE_SECONDS } from '../cloudflare/worker.mjs';
import { receive } from './receive-uptime.mjs';
import { ACTIVE_READS, VISITOR_IN_FLIGHT, VISITORS, VISITOR_BURST, VISITOR_PER_SECOND, WAITING_READS, createEdgeServer, createReadQueue, createVisitorLimiter, walletUpstream } from './edge.mjs';
import { route, reads, walletReads } from './routes.mjs';

const schema = JSON.parse(await readFile(new URL('../../src/data/uptime/validators-uptime.v1.schema.json', import.meta.url), 'utf8'));
const sample = await readFile(new URL('../../src/data/uptime/synthetic.json', import.meta.url));

describe('native deployment boundaries', () => {
  // The Python deploy suite includes real SQLite and socket work; its run
  // time depends on the runner's disk, not on this test's logic.
  it('checks credential ordering and refusal with all privileged calls mocked', () => {
    execFileSync('python3', ['-m', 'unittest', 'discover', '-s', 'deploy/node1']);
  }, 60_000);
  it('matches the existing read-only gateway, with no submission escape', async () => {
    const template = await readFile(new URL('../default.conf.template', import.meta.url), 'utf8');
    const methods = template.match(/\(getMasterchainInfo\|([^)]*)\)/)?.[0].slice(1,-1).split('|');
    expect([...reads].sort()).toEqual(methods?.sort());
    expect(route('/tos-rpc/sendMessage', 'POST')).toBeNull();
    expect(route('/tos-rpc/getConfigParam', 'GET')).toBe('method');
    expect(route('/tos-rpc/getValidatorNodeInfos', 'POST')).toBe('rpc');
    expect(methods).toContain('getValidatorNodeInfos');
    expect(route('/tos-service-api/tasks', 'GET')).toBeNull();
    expect(route('/data/private.json', 'GET')).toBeNull();
    expect(route('/data/host-health.v1.json', 'GET')).toBe('tally');
    expect(route('/data/host-health.v1.json', 'POST')).toBe('method');
    expect(route('/data/../host-health.v1.json', 'GET')).toBeNull();
    expect(route('/tos-service-api/explorer/staking/pools/0%3Aabcd', 'GET')).toBe('query');
    expect(route('/tos-service-api/explorer/status', 'POST')).toBe('method');
  });
  it('atomically replaces only a closed-schema public file; invalid/oversize input preserves it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'toscan-public-'));
    await receive(Readable.from([sample]), dir, schema);
    expect(await readFile(join(dir,'validators-uptime.v1.json'))).toEqual(sample);
    const extra = {...JSON.parse(sample.toString()), private_roster: 'not public'};
    await expect(receive(Readable.from([JSON.stringify(extra)]),dir,schema)).rejects.toThrow();
    await expect(receive(Readable.from([Buffer.alloc(8*1024*1024+1)]),dir,schema)).rejects.toThrow();
    expect(await readFile(join(dir,'validators-uptime.v1.json'))).toEqual(sample);
    expect(await readdir(dir)).toEqual(['validators-uptime.v1.json']);
  });
  it('accepts a judged sample with its block range and refuses a malformed range', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'toscan-public-'));
    const value = JSON.parse(sample.toString());
    Object.assign(value.samples[0], { first_seqno: 1200, last_seqno: 1799 });
    const ranged = Buffer.from(JSON.stringify(value));
    await receive(Readable.from([ranged]), dir, schema);
    expect(await readFile(join(dir,'validators-uptime.v1.json'))).toEqual(ranged);
    for (const bad of [0, '1200', 1.5]) {
      const broken = structuredClone(value); broken.samples[0].last_seqno = bad;
      await expect(receive(Readable.from([JSON.stringify(broken)]),dir,schema)).rejects.toThrow();
    }
    expect(await readFile(join(dir,'validators-uptime.v1.json'))).toEqual(ranged);
  });
  it('accepts any integer threshold from 1 to 100 and refuses others without replacing the file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'toscan-threshold-'));
    const withThreshold = (threshold: unknown) => JSON.stringify({...JSON.parse(sample.toString()), threshold_percent: threshold});
    await receive(Readable.from([withThreshold(80)]), dir, schema);
    const accepted = await readFile(join(dir,'validators-uptime.v1.json'));
    expect(JSON.parse(accepted.toString()).threshold_percent).toBe(80);
    for (const bad of [0, 101, 80.5, '80', null]) {
      await expect(receive(Readable.from([withThreshold(bad)]),dir,schema)).rejects.toThrow();
    }
    const missing = JSON.parse(sample.toString());
    delete missing.threshold_percent;
    await expect(receive(Readable.from([JSON.stringify(missing)]),dir,schema)).rejects.toThrow();
    expect(await readFile(join(dir,'validators-uptime.v1.json'))).toEqual(accepted);
  });
  it('serves exact public JSON through a loopback server; absent files are not SPA HTML', async () => {
    const dir = await mkdtemp(join(tmpdir(),'toscan-edge-'));
    const server=createEdgeServer({PUBLIC_DIRECTORY:dir});
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    const address=server.address();
    if (!address || typeof address==='string') throw new Error('missing test listener');
    const origin=`http://127.0.0.1:${address.port}`;
    try {
      expect((await fetch(origin+'/data/validators-uptime.v1.json')).status).toBe(404);
      await receive(Readable.from([sample]),dir,schema);
      expect(await (await fetch(origin+'/data/validators-uptime.v1.json')).text()).toBe(sample.toString());
      expect((await fetch(origin+'/tos-rpc/sendMessage',{method:'POST'})).status).toBe(404);
      // The host summary is served from the same directory, by its fixed name only.
      expect((await fetch(origin+'/data/host-health.v1.json')).status).toBe(404);
      await writeFile(join(dir,'host-health.v1.json'),'{"ok":true}\n');
      await writeFile(join(dir,'secret.json'),'{}');
      expect(await (await fetch(origin+'/data/host-health.v1.json')).text()).toBe('{"ok":true}\n');
      expect((await fetch(origin+'/data/secret.json')).status).toBe(404);
    } finally { server.closeAllConnections(); await new Promise<void>(resolve=>server.close(()=>resolve())); }
  });
  it('Worker strips incoming credentials, authenticates only to the pinned origin, never redirects or exposes data fallback', async () => {
    const upstream=vi.fn().mockResolvedValue(new Response('{}'));
    const deadline = vi.spyOn(AbortSignal, 'timeout');
    vi.stubGlobal('fetch',upstream);
    const env={ORIGIN:'https://origin.example',ACCESS_CLIENT_ID:'id',ACCESS_CLIENT_SECRET:'secret',ASSETS:{fetch:vi.fn().mockResolvedValue(new Response('shell'))}};
    try {
      const response=await worker.fetch(new Request('https://scan.example/data/validators-uptime.v1.json',{headers:{Authorization:'untrusted'}}),env);
      expect(response.status).toBe(200);
      expect(deadline).toHaveBeenCalledWith(40000);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(upstream.mock.calls[0]?.[1].headers.Authorization).toBeUndefined();
      expect(upstream.mock.calls[0]?.[1].headers['CF-Access-Client-Secret']).toBe('secret');
      expect((await worker.fetch(new Request('https://scan.example/data/missing'),env)).status).toBe(404);
      expect((await worker.fetch(new Request('https://scan.example/tos-rpc/sendMessage',{method:'POST'}),env)).status).toBe(404);
      upstream.mockResolvedValue(new Response('',{status:302,headers:{Location:'https://elsewhere.example'}}));
      expect((await worker.fetch(new Request('https://scan.example/healthz'),env)).status).toBe(502);
    } finally { deadline.mockRestore(); vi.unstubAllGlobals(); }
  });
  it('Worker reaches the origin through a VPC binding without Access headers or client credentials', async () => {
    const global=vi.fn();
    vi.stubGlobal('fetch',global);
    const vpc={fetch:vi.fn().mockResolvedValue(new Response('{}'))};
    // Access credentials left bound beside the VPC binding must not be sent.
    const env={ORIGIN_VPC:vpc,ORIGIN:'https://origin.example',ACCESS_CLIENT_ID:'id',ACCESS_CLIENT_SECRET:'secret',ASSETS:{fetch:vi.fn().mockResolvedValue(new Response('shell'))}};
    try {
      const response=await worker.fetch(new Request('https://scan.example/tos-rpc/getMasterchainInfo?x=1',{method:'POST',body:'{"seqno":7}',headers:{Authorization:'untrusted',Cookie:'c=1','CF-Access-Client-Id':'client','CF-Access-Client-Secret':'client-secret'}}),env);
      expect(response.status).toBe(200);
      expect(global).not.toHaveBeenCalled();
      const [target,init]=vpc.fetch.mock.calls[0]!;
      expect(target).toBe('http://127.0.0.1:18083/tos-rpc/getMasterchainInfo?x=1');
      expect(init.method).toBe('POST');
      expect(await new Response(init.body).text()).toBe('{"seqno":7}');
      expect(init.headers).toEqual({'Content-Type':'application/json'});
      expect(init.redirect).toBe('manual');
      // Upstream statuses and bodies pass through unchanged.
      vpc.fetch.mockResolvedValueOnce(new Response('{"error":"rate limited"}',{status:429}));
      const limited=await worker.fetch(new Request('https://scan.example/tos-rpc/getMasterchainInfo',{method:'POST',body:'{}'}),env);
      expect(limited.status).toBe(429);
      expect(await limited.text()).toBe('{"error":"rate limited"}');
      vpc.fetch.mockClear();
      expect((await worker.fetch(new Request('https://scan.example/tos-rpc/sendMessage',{method:'POST'}),env)).status).toBe(404);
      expect(vpc.fetch).not.toHaveBeenCalled();
      vpc.fetch.mockResolvedValue(new Response('',{status:302,headers:{Location:'https://elsewhere.example'}}));
      expect((await worker.fetch(new Request('https://scan.example/healthz'),env)).status).toBe(502);
    } finally { vi.unstubAllGlobals(); }
  });
  it('publishes the uptime file to every listed explorer host and reports a host that fails', async () => {
    const { mkdtemp, writeFile, chmod: chmodFile, readFile: read } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { execFile } = await import('node:child_process');
    const dir = await mkdtemp(join(tmpdir(), 'publish-'));
    const publication = join(dir, 'validators-uptime.v1.json');
    await writeFile(publication, '{"schema":1}');
    // A fake ssh records each host and what it received; the host named
    // "down" fails.
    await writeFile(join(dir, 'ssh'), `#!/bin/sh\nfor last; do :; done\nprintf '%s ' "$last" >> "${dir}/hosts"\n[ "$last" = stall ] && exec sleep 30\ncat >> "${dir}/received"\n[ "$last" != down ]\n`);
    await writeFile(join(dir, 'tally'), '#!/bin/sh\nexit 0\n');
    await chmodFile(join(dir, 'ssh'), 0o755); await chmodFile(join(dir, 'tally'), 0o755);
    const run = (hosts: string, timeout = '1') => new Promise<{ code: number; stderr: string }>((resolve) => {
      execFile('sh', [join(process.cwd(), 'deploy/node1/publish.sh')], {
        env: { PATH: `${dir}:/usr/bin:/bin`, PUBLISH_COMMAND: join(dir, 'tally'), PUBLICATION: publication, PUBLISH_HOST: hosts, PUBLISH_KEY: join(dir, 'key'), KNOWN_HOSTS: join(dir, 'known'), PUBLISH_TIMEOUT_SECONDS: timeout },
      }, (error, _stdout, stderr) => resolve({ code: error ? Number(error.code) : 0, stderr }));
    });
    expect(await run('primary standby')).toEqual({ code: 0, stderr: '' });
    expect(await read(join(dir, 'hosts'), 'utf8')).toBe('primary standby ');
    expect(await read(join(dir, 'received'), 'utf8')).toBe('{"schema":1}{"schema":1}');
    // A failing host is reported, and the next one is still published to.
    await writeFile(join(dir, 'hosts'), '');
    const partial = await run('down standby');
    expect(partial.code).toBe(1);
    expect(partial.stderr).toContain('publish to down failed');
    expect(await read(join(dir, 'hosts'), 'utf8')).toBe('down standby ');
    // A host that stalls is cut off after its time, and the next one is
    // still published to.
    await writeFile(join(dir, 'hosts'), '');
    const started = Date.now();
    const stalled = await run('stall standby');
    expect(stalled.code).toBe(1);
    expect(stalled.stderr).toContain('publish to stall failed');
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(await read(join(dir, 'hosts'), 'utf8')).toBe('stall standby ');
    // A host list of spaces only names no host, and nothing is published.
    await writeFile(join(dir, 'hosts'), '');
    const empty = await run('   ');
    expect(empty.code).toBe(2);
    expect(empty.stderr).toContain('PUBLISH_HOST names no host');
    expect(await read(join(dir, 'hosts'), 'utf8')).toBe('');
    // A bound of 0 (no bound at all) or too long for two hosts is refused
    // before anything is published.
    for (const bad of ['0', '81', '1.5', '-1']) {
      await writeFile(join(dir, 'hosts'), '');
      const refused = await run('primary standby', bad);
      expect(refused.code).toBe(2);
      expect(refused.stderr).toContain('PUBLISH_TIMEOUT_SECONDS must be');
      expect(await read(join(dir, 'hosts'), 'utf8')).toBe('');
    }
    // A single host works as before.
    await writeFile(join(dir, 'hosts'), '');
    expect((await run('primary')).code).toBe(0);
    expect(await read(join(dir, 'hosts'), 'utf8')).toBe('primary ');
  });

  it('Worker reads the standby health paths from the standby alone, never the primary', async () => {
    const primary = { fetch: vi.fn(async () => new Response('{"from":"primary"}')) };
    const standby = { fetch: vi.fn(async () => new Response('{"from":"standby"}')) };
    const env = { ORIGIN_VPC: primary, ORIGIN_VPC_STANDBY: standby, ASSETS: { fetch: vi.fn() } };
    for (const [path, target] of [['/standby/data/host-health.v1.json', '/data/host-health.v1.json'], ['/standby/tos-service-api/explorer/status', '/tos-service-api/explorer/status']]) {
      standby.fetch.mockClear();
      const response = await worker.fetch(new Request(`https://scan.example${path}?x=1`, { headers: { 'CF-Connecting-IP': '203.0.113.7', Cookie: 'a=b' } }), env);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('{"from":"standby"}');
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      // Only the fixed target path and the visitor (for the gateway's
      // per-visitor limits); no query or cookie.
      const [url, init] = standby.fetch.mock.calls[0]! as unknown as [string, RequestInit];
      expect(url).toBe(`http://127.0.0.1:18083${target}`);
      expect(init.headers).toEqual({ 'X-Toscan-Client-Ip': '203.0.113.7' });
    }
    expect(primary.fetch).not.toHaveBeenCalled();
    // A failing standby is reported as such, not replaced by the primary.
    standby.fetch.mockImplementationOnce(async () => { throw new TypeError('Network connection lost'); });
    expect((await worker.fetch(new Request('https://scan.example/standby/data/host-health.v1.json'), env)).status).toBe(502);
    standby.fetch.mockImplementationOnce(async () => new Response('{}', { status: 503 }));
    expect((await worker.fetch(new Request('https://scan.example/standby/tos-service-api/explorer/status'), env)).status).toBe(503);
    expect(primary.fetch).not.toHaveBeenCalled();
    // The gateway's per-visitor refusal reaches the caller with its wait.
    standby.fetch.mockImplementationOnce(async () => new Response('{}', { status: 429, headers: { 'Retry-After': '3' } }));
    const limited = await worker.fetch(new Request('https://scan.example/standby/data/host-health.v1.json', { headers: { 'CF-Connecting-IP': '203.0.113.7' } }), env);
    expect(limited.status).toBe(429);
    expect(limited.headers.get('Retry-After')).toBe('3');
    // Reads only, and nothing without a standby.
    expect((await worker.fetch(new Request('https://scan.example/standby/data/host-health.v1.json', { method: 'POST', body: '{}' }), env)).status).toBe(405);
    expect((await worker.fetch(new Request('https://scan.example/standby/data/host-health.v1.json'), { ORIGIN_VPC: primary, ASSETS: env.ASSETS })).status).toBe(404);
    expect(primary.fetch).not.toHaveBeenCalled();
    // Any other path under /standby/ is an ordinary app route, not a probe.
    env.ASSETS.fetch.mockResolvedValue(new Response('<html>shell</html>', { headers: { 'Content-Type': 'text/html' } }));
    await worker.fetch(new Request('https://scan.example/standby/tos-rpc/getMasterchainInfo'), env);
    expect(standby.fetch).toHaveBeenCalledTimes(4);
  });

  it('a visitor reading the standby health paths is held to the gateway per-visitor limit', async () => {
    // The real Worker in front of the real gateway, with a fixed clock.
    const { edgeHandler } = await import('./edge.mjs');
    const dir = await mkdtemp(join(tmpdir(), 'standby-limit-'));
    await writeFile(join(dir, 'host-health.v1.json'), '{"ok":true}');
    const handler = edgeHandler({ PUBLIC_DIRECTORY: dir }, () => 1_000_000);
    const gateway = { fetch: async (url: string, init: { headers?: Record<string, string> } = {}) => {
      const { createServer } = await import('node:http');
      const server = createServer(handler);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as { port: number }).port;
      try {
        const response = await fetch(url.replace('http://127.0.0.1:18083', `http://127.0.0.1:${port}`), { headers: init.headers });
        return new Response(await response.arrayBuffer(), { status: response.status, headers: response.headers });
      } finally { await new Promise((resolve) => server.close(resolve)); }
    } };
    const env = { ORIGIN_VPC: { fetch: vi.fn() }, ORIGIN_VPC_STANDBY: gateway, ASSETS: { fetch: vi.fn() } };
    const statuses: number[] = [];
    for (let index = 0; index < 121; index++) {
      const response = await worker.fetch(new Request('https://scan.example/standby/data/host-health.v1.json', { headers: { 'CF-Connecting-IP': '203.0.113.7' } }), env);
      statuses.push(response.status);
    }
    expect(statuses.slice(0, 120).every((status) => status === 200)).toBe(true);
    expect(statuses[120]).toBe(429);
    // Another visitor is unaffected.
    expect((await worker.fetch(new Request('https://scan.example/standby/data/host-health.v1.json', { headers: { 'CF-Connecting-IP': '198.51.100.9' } }), env)).status).toBe(200);
  });

  it('Worker sends a read to the standby origin when the primary is unreachable or failing, and only then', async () => {
    vi.useFakeTimers();
    const unreachable = () => Promise.reject(new TypeError('Network connection lost'));
    const primary = { fetch: vi.fn() }, standby = { fetch: vi.fn() };
    const env = { ORIGIN_VPC: primary, ORIGIN_VPC_STANDBY: standby, ASSETS: { fetch: vi.fn() } };
    const run = async (request: Request) => {
      const started = Date.now();
      const pending = worker.fetch(request, env);
      await vi.runAllTimersAsync();
      const response = await pending;
      return { response, waited: Date.now() - started };
    };
    const status = () => new Request('https://scan.example/tos-service-api/explorer/status');
    const reset = () => { primary.fetch.mockReset(); standby.fetch.mockReset(); };
    try {
      // A healthy primary answers alone.
      reset(); primary.fetch.mockResolvedValue(new Response('{"from":"primary"}'));
      expect(await (await run(status())).response.text()).toBe('{"from":"primary"}');
      expect(standby.fetch).not.toHaveBeenCalled();

      // An unreachable primary: the standby answers at once, with the same
      // read (path, body and visitor) and no wait.
      reset(); primary.fetch.mockImplementation(unreachable); standby.fetch.mockResolvedValue(new Response('{"from":"standby"}'));
      const moved = await run(new Request('https://scan.example/tos-rpc/getMasterchainInfo?x=1', { method: 'POST', body: '{"seqno":7}', headers: { 'CF-Connecting-IP': '203.0.113.7' } }));
      expect(await moved.response.text()).toBe('{"from":"standby"}');
      expect(moved.waited).toBe(0);
      const [target, init] = standby.fetch.mock.calls[0]!;
      expect(target).toBe('http://127.0.0.1:18083/tos-rpc/getMasterchainInfo?x=1');
      expect(await new Response(init.body).text()).toBe('{"seqno":7}');
      expect(init.headers['X-Toscan-Client-Ip']).toBe('203.0.113.7');

      // A failing primary (gateway or Query down, overloaded or not ready)
      // also moves the read; its answer body is released.
      for (const failing of [502, 503, 504]) {
        reset();
        let released = false;
        const body = new ReadableStream({ cancel() { released = true; } });
        primary.fetch.mockResolvedValue(new Response(body, { status: failing }));
        standby.fetch.mockResolvedValue(new Response('{"from":"standby"}'));
        const { response } = await run(status());
        expect(response.status).toBe(200);
        expect(released).toBe(true);
      }

      // The primary's own answers are final: 429, 404, 400 and 500 included.
      for (const own of [429, 404, 400, 500]) {
        reset(); primary.fetch.mockResolvedValue(new Response('{}', { status: own }));
        expect((await run(status())).response.status).toBe(own);
        expect(standby.fetch).not.toHaveBeenCalled();
      }

      // Both down: the read alternates between them with the usual waits, five
      // attempts in all, then the usual 502.
      reset(); primary.fetch.mockImplementation(unreachable); standby.fetch.mockImplementation(unreachable);
      const down = await run(status());
      expect(down.response.status).toBe(502);
      expect(primary.fetch).toHaveBeenCalledTimes(3);
      expect(standby.fetch).toHaveBeenCalledTimes(2);

      // Both failing with 503: the last answer is passed on.
      reset(); primary.fetch.mockImplementation(async () => new Response('{"ok":false}', { status: 503 })); standby.fetch.mockImplementation(async () => new Response('{"ok":false}', { status: 503 }));
      expect((await run(status())).response.status).toBe(503);
      expect(primary.fetch.mock.calls.length + standby.fetch.mock.calls.length).toBe(5);

      // A slow primary costs one more attempt, on the standby, and no wait.
      const timeout = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
      reset(); primary.fetch.mockRejectedValue(timeout); standby.fetch.mockResolvedValue(new Response('{"from":"standby"}'));
      const slow = await run(status());
      expect(slow.response.status).toBe(200);
      expect(slow.waited).toBe(0);
      reset(); primary.fetch.mockRejectedValue(timeout); standby.fetch.mockRejectedValue(timeout);
      expect((await run(status())).response.status).toBe(502);
      expect(primary.fetch).toHaveBeenCalledTimes(1);
      expect(standby.fetch).toHaveBeenCalledTimes(1);

      // A standby binding without the primary VPC binding is not used.
      reset(); standby.fetch.mockResolvedValue(new Response('{}'));
      expect((await worker.fetch(status(), { ORIGIN_VPC_STANDBY: standby, ASSETS: { fetch: vi.fn() } })).status).toBe(502);
      expect(standby.fetch).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it('Worker rides out a brief origin outage by sending the same read again', async () => {
    vi.useFakeTimers();
    const unreachable = () => Promise.reject(new TypeError('Network connection lost'));
    const vpc = { fetch: vi.fn() };
    const env = { ORIGIN_VPC: vpc, ASSETS: { fetch: vi.fn() } };
    const run = async (request: Request) => {
      const pending = worker.fetch(request, env);
      await vi.runAllTimersAsync();
      return pending;
    };
    try {
      // Two failed attempts, then the origin is back: the visitor sees the answer,
      // and every attempt carried the same body.
      vpc.fetch.mockImplementationOnce(unreachable).mockImplementationOnce(unreachable).mockResolvedValueOnce(new Response('{"ok":true}'));
      const recovered = await run(new Request('https://scan.example/tos-rpc/getMasterchainInfo', { method: 'POST', body: '{"seqno":7}' }));
      expect(recovered.status).toBe(200);
      expect(await recovered.text()).toBe('{"ok":true}');
      expect(vpc.fetch).toHaveBeenCalledTimes(3);
      for (const [, init] of vpc.fetch.mock.calls) expect(await new Response(init.body).text()).toBe('{"seqno":7}');
      expect(recovered.headers.get('strict-transport-security')).toBe('max-age=31536000');

      // A lasting outage ends after the bounded retries with the usual 502.
      vpc.fetch.mockReset().mockImplementation(unreachable);
      const down = await run(new Request('https://scan.example/tos-service-api/explorer/status'));
      expect(down.status).toBe(502);
      expect(vpc.fetch).toHaveBeenCalledTimes(5);

      // An answer from the origin is final, whatever its status.
      vpc.fetch.mockReset().mockResolvedValue(new Response('{"ok":false}', { status: 503 }));
      expect((await run(new Request('https://scan.example/tos-service-api/explorer/status'))).status).toBe(503);
      expect(vpc.fetch).toHaveBeenCalledTimes(1);

      // A timeout may mean a slow origin, not an unreachable one: no second wait.
      const timeout = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
      vpc.fetch.mockReset().mockRejectedValue(timeout);
      expect((await run(new Request('https://scan.example/tos-service-api/explorer/status'))).status).toBe(502);
      expect(vpc.fetch).toHaveBeenCalledTimes(1);

      // A body over the limit is refused even without a declared length, as
      // soon as it goes over: the stream never ends, and it is cancelled.
      vpc.fetch.mockReset();
      let cancelled = false;
      let pulled = 0;
      const endless = new ReadableStream({
        pull(c) { pulled += 16384; c.enqueue(new Uint8Array(16384)); },
        cancel() { cancelled = true; },
      });
      const big = await run(new Request('https://scan.example/tos-rpc/getMasterchainInfo', { method: 'POST', body: endless, duplex: 'half' } as RequestInit));
      expect(big.status).toBe(413);
      expect(big.headers.get('content-security-policy')).toContain("default-src 'self'");
      expect(big.headers.get('strict-transport-security')).toBe('max-age=31536000');
      expect(cancelled).toBe(true);
      // A declared oversized length is refused before reading, with the same headers.
      const declared = await run(new Request('https://scan.example/tos-rpc/getMasterchainInfo', { method: 'POST', body: 'x', headers: { 'Content-Length': '70000' } }));
      expect(declared.status).toBe(413);
      expect(declared.headers.get('x-frame-options')).toBe('DENY');
      expect(pulled).toBeLessThanOrEqual(65536 + 3 * 16384);
      expect(vpc.fetch).not.toHaveBeenCalled();
      // A body of exactly the limit is still sent.
      vpc.fetch.mockReset().mockResolvedValue(new Response('{}'));
      const exact = await run(new Request('https://scan.example/tos-rpc/getMasterchainInfo', { method: 'POST', body: new Uint8Array(65536) }));
      expect(exact.status).toBe(200);
      expect((await new Response(vpc.fetch.mock.calls[0]![1].body).arrayBuffer()).byteLength).toBe(65536);
    } finally { vi.useRealTimers(); }
  });
  it('renders capped, hardened units and loopback database settings without privileges', async () => {
    const out=await mkdtemp(join(tmpdir(),'toscan-units-'));
    execFileSync('python3',['deploy/node1/render.py',out]);
    const query=await readFile(join(out,'toscan-query.service'),'utf8');
    expect(query).toContain('MemoryMax=1G');
    for (const name of ['query', 'source', 'edge', 'tunnel']) {
      expect(await readFile(join(out, `toscan-${name}.service`), 'utf8')).toContain(`ExecStartPre=/usr/bin/python3 /opt/toscan/releases/60cd8be8c6f40201e70c3a457e3ebb035810dfbf/deploy/node1/check_ports.py ${name}`);
    }
    expect(await readFile(join(out, 'postgresql-16-main.conf'), 'utf8')).toContain('check_ports.py database');
    // The database keeps its working set in memory, inside the explorer's
    // ceiling, which still leaves the node most of the host.
    const bytes = (text: string, key: string) => {
      const match = new RegExp(`^${key}=(\\d+)([MG])$`, 'm').exec(text);
      if (!match) throw new Error(`${key} missing`);
      return Number(match[1]) * (match[2] === 'G' ? 1024 : 1);
    };
    const database = await readFile(join(out, 'postgresql-16-main.conf'), 'utf8');
    const slice = await readFile(join(out, 'toscan.slice'), 'utf8');
    expect(bytes(database, 'MemoryHigh')).toBeGreaterThanOrEqual(3072);
    expect(bytes(database, 'MemoryMax')).toBeGreaterThan(bytes(database, 'MemoryHigh'));
    expect(bytes(slice, 'MemoryHigh')).toBeGreaterThan(bytes(database, 'MemoryMax'));
    expect(bytes(slice, 'MemoryMax')).toBeLessThanOrEqual(6144);
    expect(await readFile(join(out, 'postgresql.conf'), 'utf8')).toContain('effective_cache_size = 3GB');
    // The slice keeps its low weight under contention, its CPU ceiling stays
    // bounded, and the busiest explorer units fit inside it.
    const quota = (text: string) => Number(/^CPUQuota=(\d+)%$/m.exec(text)?.[1]);
    expect(slice).toMatch(/^CPUWeight=10$/m);
    expect(quota(slice)).toBeLessThanOrEqual(300);
    expect(quota(database)).toBeGreaterThanOrEqual(100);
    expect(quota(database)).toBeLessThan(quota(slice));
    expect(quota(await readFile(join(out, 'toscan-query.service'), 'utf8'))).toBeGreaterThanOrEqual(100);
    const backup = await readFile(join(out, 'toscan-backup.service'), 'utf8');
    expect(backup).toContain('ExecStart=/usr/bin/python3 /opt/toscan/releases/60cd8be8c6f40201e70c3a457e3ebb035810dfbf/deploy/node1/backup.py');
    expect(backup).toContain('Type=oneshot');
    expect(backup).toContain('ProtectSystem=strict');
    expect(backup).toContain('MemoryMax=1G');
    expect(await readFile(join(out, 'toscan-backup.timer'), 'utf8')).toContain('OnCalendar=*-*-* 03:30:00 UTC');
    const health = await readFile(join(out, 'toscan-health.service'), 'utf8');
    expect(health).toContain('User=toscan-publish\nGroup=toscan-publish\n');
    expect(health).toContain('ExecStart=/usr/bin/python3 -I /opt/toscan/releases/60cd8be8c6f40201e70c3a457e3ebb035810dfbf/deploy/node1/host_health.py /var/lib/toscan-public/host-health.v1.json --mount / --state /var/lib/toscan-health/restarts.json --index-state /var/lib/toscan-health/index.json\n');
    expect(health).toContain('StateDirectory=toscan-health\nStateDirectoryMode=0700\n');
    for (const line of ['ProtectSystem=strict', 'ReadWritePaths=/var/lib/toscan-public', 'IPAddressDeny=any\nIPAddressAllow=127.0.0.1\n', 'RestrictAddressFamilies=AF_UNIX AF_INET\n', 'NoNewPrivileges=true', 'CapabilityBoundingSet=\n'])
      expect(health).toContain(line);
    expect(await readFile(join(out, 'toscan-health.timer'), 'utf8')).toContain('OnUnitActiveSec=2min');
    const archive = await readFile(join(out, 'toscan-archive.service'), 'utf8');
    expect(archive).toContain('User=tos\nGroup=toscan-source\n');
    expect(archive).toContain('ExecStart=/usr/bin/python3 -I /opt/toscan/tools/import-indexer-archive.py /var/lib/toscan-archive/blocks.sqlite --watch /var/lib/tos/fullnode/archive/packages');
    expect(archive).toContain('ExecStartPre=/bin/rm -f /var/lib/toscan-archive/blocks.sqlite /var/lib/toscan-archive/blocks.sqlite-journal');
    expect(archive).toContain('UMask=0027');
    // The host health check reads only the cache file's time: others may
    // traverse the directory but not list it, and the file stays 0640.
    expect(archive).toContain('StateDirectory=toscan-archive\nStateDirectoryMode=0751\n');
    expect(archive).toContain('RuntimeMaxSec=3d');
    expect(archive).toContain('PrivateNetwork=true');
    expect(archive).toContain('ProtectSystem=strict');
    // The node account owns every node key, so the unit sees an allow-list:
    // where node state can live is replaced by empty mounts, including the
    // node directory's parent with any sibling validator database.
    expect(archive).toContain('TemporaryFileSystem=/media:ro /mnt:ro /opt:ro /srv:ro /var/lib:ro /var/lib/tos:ro\n');
    expect(archive).toContain('BindReadOnlyPaths=/var/lib/tos/fullnode/archive/packages /opt/toscan/tools/import-indexer-archive.py\n');
    expect(archive).toContain('BindPaths=/var/lib/toscan-archive\n');
    expect(archive).toContain('InaccessiblePaths=-/etc/tos -/etc/toscan -/var/backups\n');
    expect(archive).not.toContain('ReadWritePaths');
    expect(archive).not.toMatch(/Bind(ReadOnly)?Paths=.*(keys|keyring|config\.json|validator)/);
    expect(() => execFileSync('python3', ['deploy/node1/render.py', out, '--node-user', 'tos;rm'], { stdio: 'pipe' })).toThrow();
    expect(() => execFileSync('python3', ['deploy/node1/render.py', out, '--node-dir', 'relative'], { stdio: 'pipe' })).toThrow();
    for (const shared of ['/tosdb', '/var/tosdb', '/etc/tosdb', '/var/lib/tos/../fullnode']) {
      expect(() => execFileSync('python3', ['deploy/node1/render.py', out, '--node-dir', shared], { stdio: 'pipe' })).toThrow();
    }
    const other = await mkdtemp(join(tmpdir(), 'toscan-units-'));
    execFileSync('python3', ['deploy/node1/render.py', other, '--node-dir', '/srv/tos/node', '--node-user', 'tosnode']);
    const moved = await readFile(join(other, 'toscan-archive.service'), 'utf8');
    expect(moved).toContain('User=tosnode\n');
    expect(moved).toContain('--watch /srv/tos/node/archive/packages');
    expect(moved).toContain('TemporaryFileSystem=/media:ro /mnt:ro /opt:ro /srv:ro /srv/tos:ro /var/lib:ro\n');
    expect(moved).toContain('BindReadOnlyPaths=/srv/tos/node/archive/packages ');
    const tunnel = await readFile(join(out, 'toscan-tunnel.service'), 'utf8');
    expect(tunnel).toContain('--metrics 127.0.0.1:18085');
    // The flag belongs to the tunnel command, before its run subcommand.
    expect(tunnel).toMatch(/cloudflared --no-autoupdate tunnel --edge-ip-version 4 --metrics 127\.0\.0\.1:18085 run --token-file /);
    const edge = await readFile('deploy/node1/edge.mjs', 'utf8');
    expect(edge).toContain("server.listen(18083, '127.0.0.1')");
    expect(edge).toContain('http://127.0.0.1:18082');
    expect(edge).toContain('http://127.0.0.1:8081');
    expect(await readFile(join(out,'postgresql.conf'),'utf8')).toContain('port = 18080');
    expect(await readFile(join(out,'postgresql.conf'),'utf8')).toMatch(/^jit = off$/m);
    expect(query).toContain('ProtectSystem=strict');
    expect(query).toContain('User=toscan');
    expect(query).not.toContain('tos-testnet-validator');
    expect(await readFile(join(out,'postgresql.conf'),'utf8')).toContain("listen_addresses = '127.0.0.1'");
    expect(await readFile(join(out,'toscan-tunnel.service'),'utf8')).toContain('--token-file /run/credentials/toscan-tunnel.service/tunnel-token');
  });
});

// Delayed upstream makes a single page's parallel reads overlap deterministically.
it.each([7, 20])('queues a page burst of %i reads without shedding', async (count) => {
  const { request } = await import('node:http');
  const upstream = vi.fn(async () => {
    await new Promise(resolve => setTimeout(resolve, 20));
    return new Response('{}');
  });
  vi.stubGlobal('fetch', upstream);
  const server = createEdgeServer({});
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing listener');
  try {
    const codes = await Promise.all(Array.from({ length: count }, () => new Promise<number>((resolve, reject) => {
      const req = request({ hostname: '127.0.0.1', port: address.port, path: '/tos-service-api/explorer/status' }, res => {
        res.resume(); res.on('end', () => resolve(res.statusCode ?? 0));
      });
      req.on('error', reject); req.end();
    })));
    expect(codes).toEqual(Array(count).fill(200));
  } finally {
    vi.unstubAllGlobals(); server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it('keeps upstream work bounded, drains FIFO, and sheds a full queue under sustained load', async () => {
  const { request } = await import('node:http');
  let releaseUpstream: () => void = () => {};
  const held = new Promise<void>(resolve => { releaseUpstream = resolve; });
  let active = 0, peak = 0;
  const started: string[] = [], arrived: string[] = [];
  const upstream = vi.fn(async (url: string) => {
    started.push(new URL(url).searchParams.get('id') ?? '');
    active++; peak = Math.max(peak, active);
    await held;
    active--;
    return new Response('{}');
  });
  vi.stubGlobal('fetch', upstream);
  const server = createEdgeServer({});
  server.prependListener('request', req => {
    arrived.push(new URL(req.url ?? '/', 'http://localhost').searchParams.get('id') ?? '');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing listener');
  let rejected = 0;
  let queueIsFull: () => void = () => {};
  const saturated = new Promise<void>(resolve => { queueIsFull = resolve; });
  const total = ACTIVE_READS + WAITING_READS + 4;
  const pending = Array.from({ length: total }, (_, id) => new Promise<number>((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port: address.port, path: `/tos-service-api/explorer/status?id=${id}` }, res => {
      res.resume(); res.on('end', () => {
        if (res.statusCode === 503 && ++rejected === 4) queueIsFull();
        resolve(res.statusCode ?? 0);
      });
    });
    req.on('error', reject); req.end();
  }));
  const saturationTimeout = setTimeout(queueIsFull, 2000);
  try {
    await saturated;
    expect(rejected).toBe(4);
    expect(started).toHaveLength(ACTIVE_READS);
    releaseUpstream();
    const codes = await Promise.all(pending);
    expect(codes.filter(code => code === 200)).toHaveLength(ACTIVE_READS + WAITING_READS);
    expect(codes.filter(code => code === 503)).toHaveLength(4);
    expect(peak).toBe(ACTIVE_READS);
    expect(started).toEqual(arrived.slice(0, ACTIVE_READS + WAITING_READS));
  } finally {
    clearTimeout(saturationTimeout);
    releaseUpstream(); await Promise.allSettled(pending);
    vi.unstubAllGlobals(); server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it('expires queued waits, removes disconnected waiters, and reuses permits without leaking listeners', async () => {
  const { EventEmitter } = await import('node:events');
  const response = () => Object.assign(new EventEmitter(), { destroyed: false });
  vi.useFakeTimers();
  const admit = createReadQueue();
  const busy = await Promise.all(Array.from({ length: ACTIVE_READS }, () => admit(response())));
  const disconnected = response(), expired = response();
  const cancelled = admit(disconnected);
  const timedOut = admit(expired);
  let expiry: unknown = 'waiting';
  void timedOut.then(value => { expiry = value; });
  disconnected.emit('close');
  try {
    expect(await cancelled).toBeNull();
    await vi.advanceTimersByTimeAsync(9999);
    expect(expiry).toBe('waiting');
    await vi.advanceTimersByTimeAsync(1);
    expect(expiry).toBeNull();
    expect(await timedOut).toBeNull();
    expect(disconnected.listenerCount('close')).toBe(0);
    expect(expired.listenerCount('close')).toBe(0);
    busy[0]?.();
    const next = await admit(response());
    expect(typeof next).toBe('function');
    next?.();
  } finally { for (const release of busy) release?.(); vi.useRealTimers(); }
});

describe('per-visitor read limit', () => {
  it('admits a burst, refills at the steady rate, keeps visitors apart and stays bounded', () => {
    let clock = 1_000_000;
    const limit = createVisitorLimiter(() => clock);
    for (let i = 0; i < VISITOR_BURST; i++) expect(limit('203.0.113.7')).toBe(0);
    expect(limit('203.0.113.7')).toBe(1);
    // Another visitor is unaffected.
    expect(limit('198.51.100.1')).toBe(0);
    // One read's worth of refill admits exactly one more.
    clock += 1000 / VISITOR_PER_SECOND;
    expect(limit('203.0.113.7')).toBe(0);
    expect(limit('203.0.113.7')).toBe(1);
    // A long idle period refills to the burst, never beyond it.
    clock += 3_600_000;
    for (let i = 0; i < VISITOR_BURST; i++) expect(limit('203.0.113.7')).toBe(0);
    expect(limit('203.0.113.7')).toBe(1);
    // A clock that steps back neither refills nor breaks the bucket.
    clock -= 60_000;
    expect(limit('203.0.113.7')).toBe(1);
    // Past VISITORS, the least recently seen visitor (.8, since .7 was seen
    // last) is forgotten and starts again from a full bucket.
    clock += 120_000;
    const fresh = createVisitorLimiter(() => clock);
    for (let i = 0; i < VISITOR_BURST; i++) fresh('203.0.113.7');
    for (let i = 0; i < VISITOR_BURST; i++) fresh('203.0.113.8');
    expect(fresh('203.0.113.7')).toBe(1);
    for (let i = 0; i < VISITORS - 1; i++) fresh(`v${i}`);
    // Checked kept-first: re-adding the forgotten one evicts the next oldest.
    expect(fresh('203.0.113.7')).toBe(1);
    expect(fresh('203.0.113.8')).toBe(0);
  });

  it('answers 429 with Retry-After before queueing or reading upstream, and leaves unnamed requests alone', async () => {
    const upstream = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', upstream);
    // A clock that never moves, so no read is refilled while the test runs.
    const server = createEdgeServer({}, () => 1_000_000);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing listener');
    const { request } = await import('node:http');
    const call = (visitor: string | null) => new Promise<{ status: number; retry: string | undefined }>((resolve, reject) => {
      const headers: Record<string, string> = visitor === null ? {} : { 'x-toscan-client-ip': visitor };
      const req = request({ hostname: '127.0.0.1', port: address.port, path: '/tos-service-api/explorer/status', method: 'GET', headers }, res => {
        res.resume(); res.on('end', () => resolve({ status: res.statusCode ?? 0, retry: res.headers['retry-after'] as string | undefined }));
      });
      req.on('error', reject); req.end();
    });
    try {
      for (let i = 0; i < VISITOR_BURST; i++) expect((await call('203.0.113.7')).status).toBe(200);
      expect(await call('203.0.113.7')).toEqual({ status: 429, retry: '1' });
      expect(upstream).toHaveBeenCalledTimes(VISITOR_BURST);
      expect((await call('198.51.100.1')).status).toBe(200);
      // Without a well-formed visitor address nobody is charged.
      for (const unnamed of [null, 'not-an-ip']) {
        for (let i = 0; i < VISITOR_BURST + 5; i++) expect((await call(unnamed)).status).toBe(200);
      }
    } finally {
      vi.unstubAllGlobals(); server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('caps the outstanding reads of one visitor below the shared queue, and frees them when reads finish', async () => {
    // Upstream reads wait until released, so they stay outstanding.
    const pending: Array<() => void> = [];
    const upstream = vi.fn(() => new Promise<Response>(resolve => { pending.push(() => resolve(new Response('{}'))); }));
    vi.stubGlobal('fetch', upstream);
    const server = createEdgeServer({}, () => 1_000_000);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing listener');
    const { request, Agent } = await import('node:http');
    const agent = new Agent({ keepAlive: false, maxSockets: 100 });
    const call = (visitor: string) => new Promise<number>((resolve, reject) => {
      const req = request({ hostname: '127.0.0.1', port: address.port, agent, path: '/tos-service-api/explorer/status', method: 'GET', headers: { 'x-toscan-client-ip': visitor } }, res => {
        res.resume(); res.on('end', () => resolve(res.statusCode ?? 0));
      });
      req.on('error', reject); req.end();
    });
    const settled = (p: Promise<number>) => Promise.race([p, new Promise<string>(resolve => setTimeout(() => resolve('pending'), 50))]);
    try {
      expect(VISITOR_IN_FLIGHT).toBeLessThan((ACTIVE_READS + WAITING_READS) / 2);
      const held = Array.from({ length: VISITOR_IN_FLIGHT }, () => call('203.0.113.7'));
      await vi.waitFor(() => expect(upstream).toHaveBeenCalledTimes(ACTIVE_READS));
      expect(await call('203.0.113.7')).toBe(429);
      // Another visitor still gets a place in the queue.
      const other = call('198.51.100.1');
      expect(await settled(other)).toBe('pending');
      // Finished reads free their places again.
      while (pending.length) { pending.shift()?.(); await new Promise(resolve => setTimeout(resolve, 5)); }
      for (const status of await Promise.all([...held, other])) expect(status).toBe(200);
      const again = call('203.0.113.7');
      await vi.waitFor(() => expect(pending.length).toBe(1));
      pending.shift()?.();
      expect(await again).toBe(200);
    } finally {
      for (const release of pending) release();
      vi.unstubAllGlobals(); agent.destroy(); server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('Worker keeps a successful explorer read at the edge for a few seconds, and nothing else', async () => {
    const store=new Map<string,Response>();
    const cache={
      match:vi.fn(async(key:Request)=>store.get(key.url)?.clone()),
      put:vi.fn(async(key:Request,value:Response)=>{store.set(key.url,value);}),
    };
    vi.stubGlobal('caches',{default:cache});
    const vpc={fetch:vi.fn(async()=>new Response('{"ok":true,"n":1}'))};
    const env={ORIGIN_VPC:vpc,ASSETS:{fetch:vi.fn()}};
    const waits:Promise<unknown>[]=[];
    const ctx={waitUntil:(p:Promise<unknown>)=>{waits.push(p);}};
    try {
      const first=await worker.fetch(new Request('https://scan.example/tos-service-api/explorer/blocks?limit=20',{headers:{'CF-Connecting-IP':'198.51.100.7'}}),env,ctx);
      expect(first.status).toBe(200);
      expect(await first.text()).toBe('{"ok":true,"n":1}');
      expect(first.headers.get('Cache-Control')).toBe('no-store');
      await Promise.all(waits);
      expect(cache.put).toHaveBeenCalledTimes(1);
      const [key,kept]=cache.put.mock.calls[0]!;
      expect(key.url).toBe('https://scan.example/tos-service-api/explorer/blocks?limit=20');
      expect(kept.headers.get('Cache-Control')).toBe(`max-age=${EDGE_CACHE_SECONDS}`);
      // A second visitor's read of the same URL is answered at the edge.
      const second=await worker.fetch(new Request('https://scan.example/tos-service-api/explorer/blocks?limit=20',{headers:{'CF-Connecting-IP':'203.0.113.9'}}),env,ctx);
      expect(await second.text()).toBe('{"ok":true,"n":1}');
      expect(second.headers.get('Cache-Control')).toBe('no-store');
      expect(vpc.fetch).toHaveBeenCalledTimes(1);
      // Another query string is another read.
      await worker.fetch(new Request('https://scan.example/tos-service-api/explorer/blocks?limit=50'),env,ctx);
      expect(vpc.fetch).toHaveBeenCalledTimes(2);
      // Failures, limits and other answers are never kept.
      cache.put.mockClear();
      for(const status of [404,429,500,503]){
        vpc.fetch.mockResolvedValueOnce(new Response('{}',{status}));
        expect((await worker.fetch(new Request(`https://scan.example/tos-service-api/explorer/missing${status}`),env,ctx)).status).toBe(status);
      }
      // Node RPC reads, the health check, the tallies and the standby probes are never kept.
      vpc.fetch.mockResolvedValue(new Response('{}'));
      await worker.fetch(new Request('https://scan.example/tos-rpc/getMasterchainInfo',{method:'POST',body:'{}'}),env,ctx);
      await worker.fetch(new Request('https://scan.example/healthz'),env,ctx);
      await worker.fetch(new Request('https://scan.example/data/host-health.v1.json'),env,ctx);
      await Promise.all(waits);
      expect(cache.put).not.toHaveBeenCalled();
      // A cache that fails is skipped, not fatal.
      cache.match.mockRejectedValueOnce(new Error('cache down'));
      expect((await worker.fetch(new Request('https://scan.example/tos-service-api/explorer/status'),env,ctx)).status).toBe(200);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('Worker relays a well-formed Retry-After only with a 429', async () => {
    const env = (status: number, retry: string) => ({ ORIGIN_VPC: { fetch: vi.fn().mockResolvedValue(new Response('{}', { status, headers: { 'Retry-After': retry } })) }, ASSETS: { fetch: vi.fn() } });
    const get = (e: object) => worker.fetch(new Request('https://scan.example/tos-service-api/explorer/status', { headers: { 'CF-Connecting-IP': '203.0.113.7' } }), e);
    const limited = await get(env(429, '1'));
    expect(limited.status).toBe(429);
    expect(limited.headers.get('Retry-After')).toBe('1');
    expect((await get(env(429, 'Wed, 21 Oct 2015 07:28:00 GMT'))).headers.get('Retry-After')).toBeNull();
    expect((await get(env(503, '5'))).headers.get('Retry-After')).toBeNull();
  });
});

describe('visitor attribution for the node read budget', () => {
  it('Worker names the visitor from Cloudflare only, never from a request header', async () => {
    const send = vi.fn().mockResolvedValue(new Response('{}'));
    const env = { ORIGIN_VPC: { fetch: send }, ASSETS: { fetch: vi.fn() } };
    await worker.fetch(new Request('https://scan.example/tos-rpc/getMasterchainInfo', { method: 'POST', body: '{}', headers: { 'CF-Connecting-IP': '203.0.113.7', 'X-Toscan-Client-Ip': '198.51.100.1' } }), env);
    expect(send.mock.calls[0]?.[1].headers['X-Toscan-Client-Ip']).toBe('203.0.113.7');
    await worker.fetch(new Request('https://scan.example/tos-rpc/getMasterchainInfo', { method: 'POST', body: '{}', headers: { 'X-Toscan-Client-Ip': '198.51.100.1' } }), env);
    expect(send.mock.calls[1]?.[1].headers['X-Toscan-Client-Ip']).toBeUndefined();
  });

  it('edge passes a well-formed visitor address to the node as X-Real-IP, for node reads only', async () => {
    const upstream = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', upstream);
    const server = createEdgeServer({});
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing listener');
    const { request } = await import('node:http');
    const call = (path: string, visitor: string, method = 'POST') => new Promise<void>((resolve, reject) => {
      const req = request({ hostname: '127.0.0.1', port: address.port, path, method, headers: { 'x-toscan-client-ip': visitor, 'content-type': 'application/json' } }, res => { res.resume(); res.on('end', () => resolve()); });
      req.on('error', reject); req.end(method === 'POST' ? '{}' : undefined);
    });
    const sent = (index: number) => (upstream.mock.calls[index] as unknown as [string, { headers: Record<string, string> }])[1].headers;
    try {
      await call('/tos-rpc/getMasterchainInfo', '203.0.113.7');
      expect(sent(0)['X-Real-IP']).toBe('203.0.113.7');
      await call('/tos-rpc/getMasterchainInfo', '2001:db8::1');
      expect(sent(1)['X-Real-IP']).toBe('2001:db8::1');
      for (const bad of ['not-an-ip', '203.0.113.7, 10.0.0.1', '999.1.1.1']) {
        await call('/tos-rpc/getMasterchainInfo', bad);
      }
      expect(sent(2)['X-Real-IP']).toBeUndefined();
      expect(sent(3)['X-Real-IP']).toBeUndefined();
      expect(sent(4)['X-Real-IP']).toBeUndefined();
      await call('/tos-service-api/explorer/status', '203.0.113.7', 'GET');
      expect(sent(5)['X-Real-IP']).toBeUndefined();
    } finally {
      vi.unstubAllGlobals(); server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});

describe('wallet index reads through the gateway', () => {
  // Each gateway request, as [origin, method, key sent upstream].
  const through = async (env: Record<string, string>, paths: string[]) => {
    const upstream = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', upstream);
    const server = createEdgeServer(env);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing listener');
    const { request } = await import('node:http');
    try {
      for (const path of paths) {
        await new Promise<void>((resolve, reject) => {
          const method = path.startsWith('/tos-rpc/') ? 'POST' : 'GET';
          const req = request({ hostname: '127.0.0.1', port: address.port, path, method, headers: { 'content-type': 'application/json', 'x-toscan-client-ip': '203.0.113.7' } }, res => { res.resume(); res.on('end', () => resolve()); });
          req.on('error', reject); req.end(method === 'POST' ? '{}' : undefined);
        });
      }
      return upstream.mock.calls.map(call => {
        const [target, init] = call as unknown as [string, { headers: Record<string, string> }];
        const cut = target.lastIndexOf('/');
        return [target.slice(0, cut), target.slice(cut + 1), init.headers['X-API-Key'] ?? null, init.headers['X-Real-IP'] ?? null];
      });
    } finally {
      vi.unstubAllGlobals(); server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  };
  const paths = ['/tos-rpc/getAccountTokens', '/tos-rpc/getAccountNfts', '/tos-rpc/getTokenData', '/tos-rpc/getAccountEvents', '/tos-rpc/getAccountAgents', '/tos-rpc/getMasterchainInfo', '/tos-service-api/explorer/status'];

  it('sends every node read to the node when no wallet upstream is configured', async () => {
    expect(walletUpstream({})).toBeNull();
    expect(walletUpstream({ TOS_WALLET_RPC_UPSTREAM: '  ' })).toBeNull();
    const node = 'http://127.0.0.1:8081';
    for (const env of [{ TOS_RPC_API_KEY: 'node-key' }, { TOS_RPC_API_KEY: 'node-key', TOS_WALLET_RPC_UPSTREAM: '', TOS_WALLET_RPC_API_KEY: 'unused' }]) {
      expect(await through(env, paths)).toEqual([
        [node, 'getAccountTokens', 'node-key', '203.0.113.7'], [node, 'getAccountNfts', 'node-key', '203.0.113.7'],
        [node, 'getTokenData', 'node-key', '203.0.113.7'], [node, 'getAccountEvents', 'node-key', '203.0.113.7'],
        [node, 'getAccountAgents', 'node-key', '203.0.113.7'],
        [node, 'getMasterchainInfo', 'node-key', '203.0.113.7'], ['http://127.0.0.1:18082/explorer', 'status', null, null],
      ]);
    }
  });

  it('sends only the holdings and events reads to the wallet upstream, with its own key', async () => {
    expect([...walletReads].sort()).toEqual(['getAccountEvents', 'getAccountNfts', 'getAccountTokens']);
    // The single-event lookup is not a gateway route at all.
    expect(route('/tos-rpc/getAccountEvent', 'POST')).toBeNull();
    const node = 'http://127.0.0.1:8081', wallet = 'http://wallet.internal:9000';
    expect(await through({ TOS_RPC_API_KEY: 'node-key', TOS_WALLET_RPC_UPSTREAM: `${wallet}/`, TOS_WALLET_RPC_API_KEY: 'wallet-key' }, paths)).toEqual([
      [wallet, 'getAccountTokens', 'wallet-key', '203.0.113.7'], [wallet, 'getAccountNfts', 'wallet-key', '203.0.113.7'],
      [node, 'getTokenData', 'node-key', '203.0.113.7'], [wallet, 'getAccountEvents', 'wallet-key', '203.0.113.7'],
      [node, 'getAccountAgents', 'node-key', '203.0.113.7'],
      [node, 'getMasterchainInfo', 'node-key', '203.0.113.7'], ['http://127.0.0.1:18082/explorer', 'status', null, null],
    ]);
    // A wallet upstream without a key is never given the node's.
    const keyless = await through({ TOS_RPC_API_KEY: 'node-key', TOS_WALLET_RPC_UPSTREAM: wallet }, paths.slice(0, 3));
    expect(keyless.map(call => call[2])).toEqual([null, null, 'node-key']);
  });

  it('answers 502 for wallet index reads while the wallet upstream is down and keeps serving node reads', async () => {
    vi.stubGlobal('fetch', vi.fn(async (target: string) => {
      if (target.startsWith('http://wallet.internal')) throw new TypeError('fetch failed');
      return new Response('{"ok":true}');
    }));
    const server = createEdgeServer({ TOS_WALLET_RPC_UPSTREAM: 'http://wallet.internal:9000' });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing listener');
    try {
      const { request } = await import('node:http');
      const status = (path: string) => new Promise<number | undefined>((resolve, reject) => {
        const req = request({ hostname: '127.0.0.1', port: address.port, path, method: 'POST', headers: { 'content-type': 'application/json' } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
        req.on('error', reject); req.end('{}');
      });
      expect(await status('/tos-rpc/getAccountTokens')).toBe(502);
      expect(await status('/tos-rpc/getAccountEvents')).toBe(502);
      expect(await status('/tos-rpc/getMasterchainInfo')).toBe(200);
    } finally {
      vi.unstubAllGlobals(); server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  // What every configuration path must refuse: anything but scheme://host[:port].
  const refused = ['wallet:9', 'file:///etc/passwd', 'ftp://wallet', 'http://user:secret@wallet', 'http://wallet/?a=1', 'http://wallet/#x', 'http://wallet?a=1', 'nonsense',
    'http://wallet/rpc', 'http://wallet:9000/rpc/', 'http://wallet//', 'http://wallet/.', 'http://wall et', 'http://', 'http://wallet;', 'http://wallet$x'];

  it('refuses to start with a wallet upstream that is not a bare http or https origin', () => {
    for (const value of refused) {
      expect(() => createEdgeServer({ TOS_WALLET_RPC_UPSTREAM: value }), value).toThrow('TOS_WALLET_RPC_UPSTREAM');
    }
    expect(walletUpstream({ TOS_WALLET_RPC_UPSTREAM: ' https://[::1]:9000/ ' })).toBe('https://[::1]:9000');
  });

  const hook = new URL('../wallet-rpc-upstream.envsh', import.meta.url).pathname;
  // The two values as the container start-up exports them for the template.
  const resolved = (env: Record<string, string>) => execFileSync('/bin/sh', ['-euc', '. "$1"; printf "%s|%s" "$TOS_WALLET_RPC_UPSTREAM" "$TOS_WALLET_RPC_API_KEY"', 'sh', hook], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

  it('container gateway routes the same methods and falls back to the node when unset', async () => {
    const template = await readFile(new URL('../default.conf.template', import.meta.url), 'utf8');
    const block = template.match(/location ~ \^\/tos-rpc\/\(([A-Za-z|]+)\)\$ \{\n(?: {4}.*\n)*? {4}proxy_pass \$\{TOS_WALLET_RPC_UPSTREAM\};\n(?: {4}.*\n)*? {2}\}/);
    expect(block?.[1]?.split('|').sort()).toEqual([...walletReads].sort());
    expect(block?.[0]).toContain('proxy_set_header X-API-Key "${TOS_WALLET_RPC_API_KEY}";');
    expect(block?.[0]).not.toContain('${TOS_RPC_API_KEY}');
    expect(block?.[0]).toContain('limit_except POST { deny all; }');
    // nginx takes the first matching regex location, so it must come first.
    expect(template.indexOf(block![0])).toBeLessThan(template.indexOf('location ~ ^/tos-rpc/(getMasterchainInfo|'));
    for (const method of walletReads) expect(reads.has(method)).toBe(true);
    const dockerfile = await readFile(new URL('../../Dockerfile', import.meta.url), 'utf8');
    expect(dockerfile).toContain('COPY deploy/wallet-rpc-upstream.envsh /docker-entrypoint.d/18-wallet-rpc-upstream.envsh');
    expect(resolved({ TOS_RPC_UPSTREAM: 'http://node:8011', TOS_RPC_API_KEY: 'node-key' })).toBe('http://node:8011|node-key');
    expect(resolved({ TOS_RPC_UPSTREAM: 'http://node:8011', TOS_RPC_API_KEY: 'node-key', TOS_WALLET_RPC_UPSTREAM: '', TOS_WALLET_RPC_API_KEY: 'stray' })).toBe('http://node:8011|node-key');
    expect(resolved({ TOS_RPC_UPSTREAM: 'http://node:8011' })).toBe('http://node:8011|');
    expect(resolved({ TOS_RPC_UPSTREAM: 'http://node:8011', TOS_RPC_API_KEY: 'node-key', TOS_WALLET_RPC_UPSTREAM: 'http://wallet:9000' })).toBe('http://wallet:9000|');
    expect(resolved({ TOS_RPC_UPSTREAM: 'http://node:8011', TOS_RPC_API_KEY: 'node-key', TOS_WALLET_RPC_UPSTREAM: 'http://wallet:9000', TOS_WALLET_RPC_API_KEY: 'wallet-key' })).toBe('http://wallet:9000|wallet-key');
    // One trailing slash is the same origin; nginx would refuse it as a path.
    expect(resolved({ TOS_RPC_UPSTREAM: 'http://node:8011', TOS_WALLET_RPC_UPSTREAM: 'https://[::1]:9000/' })).toBe('https://[::1]:9000|');
  });

  it('container start-up stops with a reason on a wallet upstream that is not a bare origin', () => {
    for (const value of refused) {
      let stderr = 'started';
      try { resolved({ TOS_RPC_UPSTREAM: 'http://node:8011', TOS_WALLET_RPC_UPSTREAM: value }); }
      catch (error) { stderr = String((error as { stderr?: string }).stderr); }
      expect(stderr, value).toContain('TOS_WALLET_RPC_UPSTREAM must be a bare origin');
    }
  });

  // nginx parses the rendered gateway configuration; nothing is served.
  const nginx = ['/usr/sbin/nginx', '/usr/bin/nginx', '/usr/local/bin/nginx', '/opt/homebrew/bin/nginx'].find(path => existsSync(path));
  it.skipIf(!nginx)('nginx accepts the rendered gateway for every supported wallet upstream (skipped: no nginx binary on this machine)', async () => {
    const template = await readFile(new URL('../default.conf.template', import.meta.url), 'utf8');
    const check = async (values: Record<string, string>) => {
      const dir = await mkdtemp(join(tmpdir(), 'toscan-nginx-'));
      // Only the variables the image defines are substituted, as its entrypoint does.
      const rendered = template.replace(/\$\{([A-Z_]+)\}/g, (text, name: string) => values[name] ?? text);
      await writeFile(join(dir, 'default.conf'), rendered);
      await writeFile(join(dir, 'nginx.conf'), `pid ${dir}/nginx.pid;\nerror_log stderr;\nevents {}\nhttp {\n  access_log off;\n  client_body_temp_path ${dir}/body;\n  proxy_temp_path ${dir}/proxy;\n  fastcgi_temp_path ${dir}/fastcgi;\n  uwsgi_temp_path ${dir}/uwsgi;\n  scgi_temp_path ${dir}/scgi;\n  include ${dir}/default.conf;\n}\n`);
      try { execFileSync(nginx!, ['-t', '-e', 'stderr', '-p', dir, '-c', join(dir, 'nginx.conf')], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); return 'ok'; }
      catch (error) { return String((error as { stderr?: string }).stderr); }
    };
    const node = { TOS_RPC_UPSTREAM: 'http://127.0.0.1:8011', TOS_RPC_API_KEY: 'node-key', TOS_SERVICE_UPSTREAM: 'http://127.0.0.1:8081' };
    const viaHook = (wallet: Record<string, string>) => {
      const [upstream, key] = resolved({ ...node, ...wallet }).split('|');
      return check({ ...node, TOS_WALLET_RPC_UPSTREAM: upstream ?? '', TOS_WALLET_RPC_API_KEY: key ?? '' });
    };
    expect(await viaHook({})).toBe('ok');
    expect(await viaHook({ TOS_WALLET_RPC_UPSTREAM: 'http://127.0.0.1:19081' })).toBe('ok');
    expect(await viaHook({ TOS_WALLET_RPC_UPSTREAM: 'http://127.0.0.1:19081/', TOS_WALLET_RPC_API_KEY: 'wallet-key' })).toBe('ok');
    expect(await viaHook({ TOS_WALLET_RPC_UPSTREAM: 'http://[::1]:19081' })).toBe('ok');
    // What the start-up hook exists to prevent: rendered without it, a
    // trailing slash or a path stops nginx, and with it the whole gateway.
    for (const unsupported of ['http://127.0.0.1:19081/', 'http://127.0.0.1:19081/rpc']) {
      expect(await check({ ...node, TOS_WALLET_RPC_UPSTREAM: unsupported, TOS_WALLET_RPC_API_KEY: '' })).toContain('"proxy_pass" cannot have URI part');
    }
  });

  it('production validation accepts an unset wallet upstream and rejects a malformed one', () => {
    const base = { PATH: process.env.PATH ?? '', NODE_ENV: 'production', VITE_TOS_NETWORK: 'testnet', VITE_PUBLIC_ORIGIN: 'https://explorer.example', VITE_ENABLE_PREVIEW: 'false',
      TOS_RPC_UPSTREAM: 'http://tos-node:8011', TOS_SERVICE_UPSTREAM: 'http://query:8081', TOS_SOURCE_EXPLORER: 'http://tos-service:8080', DATABASE_URL: 'postgresql://toscan:ci-only@postgres:5432/toscan' };
    const validate = (extra: Record<string, string>) => {
      try { execFileSync(process.execPath, ['scripts/validate-production-env.mjs'], { env: { ...base, ...extra }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); return 'PASS'; }
      catch (error) { return String((error as { stderr?: string }).stderr); }
    };
    expect(validate({})).toBe('PASS');
    expect(validate({ TOS_WALLET_RPC_UPSTREAM: '' })).toBe('PASS');
    expect(validate({ TOS_WALLET_RPC_UPSTREAM: 'http://tos-rpc:8080', TOS_WALLET_RPC_API_KEY: 'k' })).toBe('PASS');
    expect(validate({ TOS_WALLET_RPC_UPSTREAM: 'tos-rpc:8080' })).toContain('TOS_WALLET_RPC_UPSTREAM must use http: or https:');
    expect(validate({ TOS_WALLET_RPC_UPSTREAM: 'http://127.0.0.1:8080' })).toContain('TOS_WALLET_RPC_UPSTREAM must not use a development-only host');
    expect(validate({ TOS_WALLET_RPC_UPSTREAM: 'http://tos-rpc:8080/' })).toBe('PASS');
    for (const value of ['http://user:secret@tos-rpc:8080', 'http://tos-rpc:8080/rpc', 'http://tos-rpc:8080/rpc/', 'http://tos-rpc:8080/?a=1', 'http://tos-rpc:8080//']) {
      expect(validate({ TOS_WALLET_RPC_UPSTREAM: value }), value).toContain('TOS_WALLET_RPC_UPSTREAM must be a bare origin');
    }
    expect(validate({ TOS_WALLET_RPC_API_KEY: 'k' })).toContain('TOS_WALLET_RPC_API_KEY is set without TOS_WALLET_RPC_UPSTREAM');
  });
});

describe('Worker security headers', () => {
  it('sends HSTS with every response and keeps the CSP and framing rules', async () => {
    const env = { ORIGIN_VPC: { fetch: vi.fn().mockResolvedValue(new Response('{}')) }, ASSETS: { fetch: vi.fn().mockResolvedValue(new Response('shell')) } };
    for (const request of [
      new Request('https://scan.example/'),
      new Request('https://scan.example/tos-service-api/explorer/status'),
      new Request('https://scan.example/tos-rpc/sendMessage', { method: 'POST' }),
    ]) {
      const response = await worker.fetch(request, env);
      expect(response.headers.get('strict-transport-security')).toBe('max-age=31536000');
      expect(response.headers.get('content-security-policy')).toBe("default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' https://static.cloudflareinsights.com; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
      expect(response.headers.get('x-frame-options')).toBe('DENY');
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    }
  });

  it('gives each HTML page its own script nonce and never lets the page be reused', async () => {
    const shell = () => new Response('<!doctype html>', { headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: '"abc"', 'Last-Modified': 'Mon, 07 Dec 2026 00:00:00 GMT', 'Cache-Control': 'public, max-age=0, must-revalidate' } });
    const env = { ORIGIN_VPC: { fetch: vi.fn() }, ASSETS: { fetch: vi.fn(async () => shell()) } };
    const nonces = new Set<string>();
    for (const path of ['/', '/blocks', '/']) {
      const response = await worker.fetch(new Request(`https://scan.example${path}`), env);
      const csp = response.headers.get('content-security-policy') ?? '';
      const nonce = /script-src 'self' 'nonce-([A-Za-z0-9+/]{22}==)' https:\/\/static\.cloudflareinsights\.com;/.exec(csp)?.[1];
      expect(nonce, csp).toBeDefined();
      nonces.add(nonce!);
      expect(csp).not.toContain('unsafe-inline\' https');
      expect(csp).not.toMatch(/script-src[^;]*unsafe-inline/);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('etag')).toBeNull();
      expect(response.headers.get('last-modified')).toBeNull();
    }
    expect(nonces.size).toBe(3);
    // A browser holding the old shell revalidates; the asset server would answer 304.
    const revalidating = vi.fn(async (request: Request) => request.headers.get('if-none-match') === '"abc"' || request.headers.has('if-modified-since')
      ? new Response(null, { status: 304, headers: { ETag: '"abc"', 'Cache-Control': 'public, max-age=0, must-revalidate' } })
      : shell());
    const conditional = await worker.fetch(new Request('https://scan.example/validators', { headers: { 'If-None-Match': '"abc"', 'If-Modified-Since': 'Mon, 07 Dec 2026 00:00:00 GMT', Range: 'bytes=0-3', Accept: 'text/html' } }), { ...env, ASSETS: { fetch: revalidating } });
    expect(conditional.status).toBe(200);
    expect(await conditional.text()).toBe('<!doctype html>');
    expect(conditional.headers.get('content-security-policy')).toMatch(/'nonce-[A-Za-z0-9+/]{22}=='/);
    expect(conditional.headers.get('cache-control')).toBe('no-store');
    expect(conditional.headers.get('etag')).toBeNull();
    const forwarded = revalidating.mock.lastCall![0];
    expect(['if-none-match', 'if-modified-since', 'range'].filter(h => forwarded.headers.has(h))).toEqual([]);
    expect(forwarded.headers.get('accept')).toBe('text/html');
    // A built script keeps the policy without a nonce and its own caching.
    env.ASSETS.fetch = vi.fn(async () => new Response('x', { headers: { 'Content-Type': 'text/javascript', 'Cache-Control': 'public, max-age=31536000, immutable' } }));
    const asset = await worker.fetch(new Request('https://scan.example/assets/index-abc.js'), env);
    expect(asset.headers.get('content-security-policy')).not.toContain('nonce-');
    expect(asset.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
  });
});

describe('Worker app routes', () => {
  it('serves the app shell for explorer routes without letting the asset server rewrite the path', async () => {
    const assets = vi.fn(async (request: Request) => new Response(new URL(request.url).pathname));
    const env = { ORIGIN_VPC: { fetch: vi.fn() }, ASSETS: { fetch: assets } };
    for (const path of ['/tx/-1%3A55/5/YG%2FWu%2Bx%3D', '/message/YG%2FWu', '/address/-1:55', '/domain/alice.tos', '/blocks', '/']) {
      const response = await worker.fetch(new Request(`https://scan.example${path}`), env);
      expect(response.status, path).toBe(200);
      expect(await response.text(), path).toBe('/');
    }
    for (const path of ['/assets/index-abc123.js', '/favicon.svg', '/openapi.json', '/robots.txt', '/site.webmanifest', '/og-toscan.png']) {
      await worker.fetch(new Request(`https://scan.example${path}`), env);
      expect(new URL(assets.mock.lastCall?.[0].url ?? '').pathname, path).toBe(path);
    }
  });
});

describe('Worker refused explorer paths', () => {
  it('answers a path the allow-list refuses as a final invalid request, without reaching the origin', async () => {
    const origin = vi.fn();
    const env = { ORIGIN_VPC: { fetch: origin }, ASSETS: { fetch: vi.fn() } };
    for (const path of ["/tos-service-api/explorer/", "/tos-service-api/explorer/assets/%3Cscript%3Ealert(1)%3C%2Fscript%3E/holders", "/tos-service-api/explorer/labels/a'b", "/tos-service-api/explorer/assets/a*b~c!"]) {
      const response = await worker.fetch(new Request(`https://scan.example${path}`), env);
      expect(response.status, path).toBe(400);
      expect(await response.json()).toEqual({ ok: false, error: { message: 'This is not a valid explorer request.' } });
      expect(response.headers.get('cache-control')).toBe('no-store');
    }
    expect((await worker.fetch(new Request('https://scan.example/tos-service-api/tasks'), env)).status).toBe(404);
    expect((await worker.fetch(new Request('https://scan.example/tos-rpc/sendMessage', { method: 'POST' }), env)).status).toBe(404);
    expect(origin).not.toHaveBeenCalled();
  });
});
