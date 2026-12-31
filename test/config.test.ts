import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../src/config.js';

const token = randomBytes(32).toString('hex'); // gerado a cada execução

test('sem variáveis: escuta só em loopback e sem token', () => {
  const c = loadConfig({});
  assert.equal(c.host, '127.0.0.1');
  assert.equal(c.port, 8765);
  assert.equal(c.token, undefined);
  assert.deepEqual(c.allowedHosts, ['localhost', '127.0.0.1', '[::1]']);
});

test('recusa expor na rede sem token', () => {
  assert.throws(() => loadConfig({ MCP_HOST: '0.0.0.0', PUBLIC_URL: 'https://mail.exemplo.com' }), /MCP_TOKEN/);
});

test('recusa expor na rede sem HTTPS declarado', () => {
  assert.throws(() => loadConfig({ MCP_HOST: '0.0.0.0', MCP_TOKEN: token }), /PUBLIC_URL/);
});

test('recusa PUBLIC_URL sem https', () => {
  assert.throws(() => loadConfig({ MCP_TOKEN: token, PUBLIC_URL: 'http://mail.exemplo.com' }), /https/);
});

test('recusa PUBLIC_URL sem token, mesmo em loopback (proxy exporia o serviço)', () => {
  assert.throws(() => loadConfig({ PUBLIC_URL: 'https://mail.exemplo.com' }), /MCP_TOKEN/);
});

test('com token e HTTPS declarado, aceita rede e libera o host público', () => {
  const c = loadConfig({ MCP_HOST: '0.0.0.0', MCP_TOKEN: token, PUBLIC_URL: 'https://mail.exemplo.com/mcp' });
  assert.equal(c.host, '0.0.0.0');
  assert.ok(c.allowedHosts.includes('mail.exemplo.com'));
});

test('no Docker (porta publicada só em loopback) aceita 0.0.0.0, mas só com token', () => {
  assert.equal(loadConfig({ MCP_HOST: '0.0.0.0', MCP_TOKEN: token, MCP_PUBLISHED_ON_LOOPBACK: 'true' }).host, '0.0.0.0');
  assert.throws(() => loadConfig({ MCP_HOST: '0.0.0.0', MCP_PUBLISHED_ON_LOOPBACK: 'true' }), /MCP_TOKEN/);
});

test('token vazio conta como ausente', () => {
  assert.equal(loadConfig({ MCP_TOKEN: '' }).token, undefined);
});

test('recusa token curto, com espaço ou o valor de exemplo, sem ecoar o valor', () => {
  for (const bad of ['curto123', `${token} x`, 'troque-este-valor-ficticio-nao-use-000000', 'a'.repeat(40), 'z'.repeat(64), token.slice(1)]) {
    assert.throws(
      () => loadConfig({ MCP_TOKEN: bad }),
      (e: Error) => /MCP_TOKEN/.test(e.message) && !e.message.includes(bad),
    );
  }
});

test('recusa porta inválida', () => {
  for (const MCP_PORT of ['abc', '0', '70000', '80.5']) {
    assert.throws(() => loadConfig({ MCP_PORT }), /MCP_PORT/);
  }
});

test('recusa PUBLIC_URL que não é endereço', () => {
  assert.throws(() => loadConfig({ MCP_TOKEN: token, PUBLIC_URL: 'mail.exemplo.com' }), /PUBLIC_URL/);
});

test('de PUBLIC_URL só o nome do host é usado (porta e caminho são ignorados)', () => {
  const c = loadConfig({ MCP_TOKEN: token, PUBLIC_URL: 'https://mail.exemplo.com:8443/algo' });
  assert.equal(c.allowedHosts.at(-1), 'mail.exemplo.com');
});

const admin = randomBytes(32).toString('hex'); // gerado a cada execução
const master = randomBytes(32).toString('hex'); // gerado a cada execução

test('painel desligado por padrão', () => {
  assert.equal(loadConfig({}).dashboard, undefined);
});

test('painel liga com as duas chaves; fica em loopback na porta 8766', () => {
  const c = loadConfig({ ADMIN_TOKEN: admin, MASTER_KEY: master });
  assert.equal(c.dashboard!.host, '127.0.0.1');
  assert.equal(c.dashboard!.port, 8766);
  assert.equal(c.dashboard!.masterKey.length, 32);
});

test('recusa configuração incompleta ou insegura do painel, sem ecoar segredos', () => {
  const bad: Record<string, string>[] = [
    { ADMIN_TOKEN: admin },
    { MASTER_KEY: master },
    { ADMIN_TOKEN: 'curta', MASTER_KEY: master },
    { ADMIN_TOKEN: admin, MASTER_KEY: 'curta' },
    { ADMIN_TOKEN: token, MASTER_KEY: master, MCP_TOKEN: token },
    { ADMIN_TOKEN: admin, MASTER_KEY: admin },
    { ADMIN_TOKEN: admin, MASTER_KEY: master, DASHBOARD_HOST: '0.0.0.0' },
    { ADMIN_TOKEN: admin, MASTER_KEY: master, DASHBOARD_PORT: '8765' },
  ];
  for (const env of bad) {
    assert.throws(
      () => loadConfig(env),
      (e: Error) => !e.message.includes(admin) && !e.message.includes(master) && !e.message.includes(token),
      Object.keys(env).join(),
    );
  }
});

test('chaves iguais só mudando maiúsculas também são recusadas', () => {
  assert.throws(() => loadConfig({ MCP_TOKEN: admin, ADMIN_TOKEN: master, MASTER_KEY: admin.toUpperCase() }), /diferentes/);
});

test('recusa chave com padrão repetido ou pouca variedade', () => {
  for (const MCP_TOKEN of ['0123'.repeat(16), '0123456789abcdef'.repeat(4), '01234567'.repeat(7) + '76543210']) {
    assert.throws(() => loadConfig({ MCP_TOKEN }), /MCP_TOKEN/);
  }
});
