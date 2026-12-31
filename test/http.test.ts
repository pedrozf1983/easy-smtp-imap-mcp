import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { loadConfig } from '../src/config.js';
import { createHttpServer } from '../src/http.js';

const token = randomBytes(32).toString('hex'); // gerado a cada execução

async function start(t: TestContext, env: Record<string, string> = {}) {
  const server = createHttpServer(loadConfig(env));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return (server.address() as AddressInfo).port;
}

// node:http em vez de fetch, porque fetch não deixa forjar o cabeçalho Host.
function call(port: number, path: string, headers: Record<string, string> = {}, method = 'POST') {
  return new Promise<{ status: number; body: string; headers: Record<string, unknown> }>((done, fail) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      let body = '';
      res.on('data', (d) => (body += d));
      res.on('end', () => done({ status: res.statusCode!, body, headers: res.headers }));
    });
    req.on('error', fail);
    req.end(method === 'POST' ? '{"jsonrpc":"2.0","id":1,"method":"ping"}' : undefined);
  });
}

test('healthcheck responde sem token e não revela nada', async (t) => {
  const port = await start(t, { MCP_TOKEN: token });
  const r = await call(port, '/healthz', {}, 'GET');
  assert.equal(r.status, 200);
  assert.equal(r.body, '{"status":"ok"}');
});

test('recusa /mcp sem token, com token errado ou esquema errado', async (t) => {
  const port = await start(t, { MCP_TOKEN: token });
  for (const headers of [{}, { authorization: 'Bearer errado' }, { authorization: token }, { authorization: `Basic ${token}` }] as Record<string, string>[]) {
    const r = await call(port, '/mcp', headers);
    assert.equal(r.status, 401);
    assert.equal(r.headers['www-authenticate'], 'Bearer');
  }
});

test('sem token configurado, /mcp recusa tudo (falha fechado)', async (t) => {
  const port = await start(t);
  for (const headers of [{}, { authorization: 'Bearer ' }, { authorization: 'Bearer undefined' }] as Record<string, string>[]) {
    assert.equal((await call(port, '/mcp', headers)).status, 401);
  }
});

test('recusa Host e Origin estranhos, mesmo com token válido (DNS rebinding)', async (t) => {
  const port = await start(t, { MCP_TOKEN: token });
  const authorization = `Bearer ${token}`;
  assert.equal((await call(port, '/mcp', { authorization, host: 'atacante.exemplo' })).status, 403);
  assert.equal((await call(port, '/mcp', { authorization, origin: 'https://atacante.exemplo' })).status, 403);
});

test('rota desconhecida responde 404', async (t) => {
  const port = await start(t, { MCP_TOKEN: token });
  assert.equal((await call(port, '/outra', {}, 'GET')).status, 404);
});

test('cliente MCP oficial conecta com token', async (t) => {
  const port = await start(t, { MCP_TOKEN: token });
  const client = new Client({ name: 'teste', version: '0.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  t.after(() => client.close());
  assert.equal(client.getServerVersion()?.name, 'easy-smtp-imap-mcp');
  await client.ping();
});

test('healthcheck também recusa Host estranho', async (t) => {
  const port = await start(t, { MCP_TOKEN: token });
  assert.equal((await call(port, '/healthz', { host: 'atacante.exemplo' }, 'GET')).status, 403);
});

test('esquema Bearer não diferencia maiúsculas', async (t) => {
  const port = await start(t, { MCP_TOKEN: token });
  assert.notEqual((await call(port, '/mcp', { authorization: `bearer ${token}` })).status, 401);
});

test('muitas tentativas erradas viram 429, sem trancar o token certo', async (t) => {
  const port = await start(t, { MCP_TOKEN: token });
  const statuses: number[] = [];
  for (let i = 0; i < 15; i++) statuses.push((await call(port, '/mcp', { authorization: 'Bearer errado' })).status);
  assert.deepEqual([statuses[0], statuses.at(-1)], [401, 429]);
  assert.notEqual((await call(port, '/mcp', { authorization: `Bearer ${token}` })).status, 429);
});

test('servidor limita o tempo de uma requisição', () => {
  const server = createHttpServer(loadConfig({ MCP_TOKEN: token }));
  assert.equal(server.requestTimeout, 30_000);
  assert.equal(server.headersTimeout, 10_000);
});
