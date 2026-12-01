// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import { readFile, mkdtemp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { createServer } from 'node:http';
import worker from '../cloudflare/worker.mjs';
import { receive } from './receive-uptime.mjs';
import { edgeHandler } from './edge.mjs';
import { route, reads } from './routes.mjs';

const schema = JSON.parse(await readFile(new URL('../../src/data/uptime/validators-uptime.v1.schema.json', import.meta.url), 'utf8'));
const sample = await readFile(new URL('../../src/data/uptime/synthetic.json', import.meta.url));

describe('native deployment boundaries', () => {
  it('checks credential ordering and refusal with all privileged calls mocked', () => {
    execFileSync('python3', ['-m', 'unittest', 'discover', '-s', 'deploy/node1']);
  });
  it('matches the existing read-only gateway, with no submission escape', async () => {
    const template = await readFile(new URL('../default.conf.template', import.meta.url), 'utf8');
    const methods = template.match(/\(getMasterchainInfo\|([^)]*)\)/)?.[0].slice(1,-1).split('|');
    expect([...reads].sort()).toEqual(methods?.sort());
    expect(route('/tos-rpc/sendMessage', 'POST')).toBeNull();
    expect(route('/tos-rpc/getConfigParam', 'GET')).toBe('method');
    expect(route('/tos-service-api/tasks', 'GET')).toBeNull();
    expect(route('/data/private.json', 'GET')).toBeNull();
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
  it('serves exact public JSON through a loopback server; absent files are not SPA HTML', async () => {
    const dir = await mkdtemp(join(tmpdir(),'toscan-edge-'));
    const server=createServer(edgeHandler({PUBLIC_DIRECTORY:dir}));
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    const address=server.address();
    if (!address || typeof address==='string') throw new Error('missing test listener');
    const origin=`http://127.0.0.1:${address.port}`;
    try {
      expect((await fetch(origin+'/data/validators-uptime.v1.json')).status).toBe(404);
      await receive(Readable.from([sample]),dir,schema);
      expect(await (await fetch(origin+'/data/validators-uptime.v1.json')).text()).toBe(sample.toString());
      expect((await fetch(origin+'/tos-rpc/sendMessage',{method:'POST'})).status).toBe(404);
    } finally { server.closeAllConnections(); await new Promise<void>(resolve=>server.close(()=>resolve())); }
  });
  it('Worker strips incoming credentials, authenticates only to the pinned origin, never redirects or exposes data fallback', async () => {
    const upstream=vi.fn().mockResolvedValue(new Response('{}'));
    vi.stubGlobal('fetch',upstream);
    const env={ORIGIN:'https://origin.example',ACCESS_CLIENT_ID:'id',ACCESS_CLIENT_SECRET:'secret',ASSETS:{fetch:vi.fn().mockResolvedValue(new Response('shell'))}};
    try {
      const response=await worker.fetch(new Request('https://scan.example/data/validators-uptime.v1.json',{headers:{Authorization:'untrusted'}}),env);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(upstream.mock.calls[0]?.[1].headers.Authorization).toBeUndefined();
      expect(upstream.mock.calls[0]?.[1].headers['CF-Access-Client-Secret']).toBe('secret');
      expect((await worker.fetch(new Request('https://scan.example/data/missing'),env)).status).toBe(404);
      expect((await worker.fetch(new Request('https://scan.example/tos-rpc/sendMessage',{method:'POST'}),env)).status).toBe(404);
      upstream.mockResolvedValue(new Response('',{status:302,headers:{Location:'https://elsewhere.example'}}));
      expect((await worker.fetch(new Request('https://scan.example/healthz'),env)).status).toBe(502);
    } finally { vi.unstubAllGlobals(); }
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
    expect(await readFile(join(out, 'toscan-tunnel.service'), 'utf8')).toContain('--metrics 127.0.0.1:18085');
    const edge = await readFile('deploy/node1/edge.mjs', 'utf8');
    expect(edge).toContain("server.listen(18083, '127.0.0.1')");
    expect(edge).toContain('http://127.0.0.1:18082');
    expect(edge).toContain('http://127.0.0.1:8081');
    expect(await readFile(join(out,'postgresql.conf'),'utf8')).toContain('port = 18080');
    expect(query).toContain('ProtectSystem=strict');
    expect(query).toContain('User=toscan');
    expect(query).not.toContain('tos-testnet-validator');
    expect(await readFile(join(out,'postgresql.conf'),'utf8')).toContain("listen_addresses = '127.0.0.1'");
    expect(await readFile(join(out,'toscan-tunnel.service'),'utf8')).toContain('--token-file /run/credentials/toscan-tunnel.service/tunnel-token');
  });
});
