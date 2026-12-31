import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { openStore, type Account } from '../src/store.js';

const key = randomBytes(32);
const password = 'senha-ficticia-123';
const account: Account = {
  email: 'pessoa@exemplo.com',
  imapHost: 'imap.exemplo.com', imapPort: 993, imapSecurity: 'tls',
  smtpHost: 'smtp.exemplo.com', smtpPort: 587, smtpSecurity: 'starttls',
};

function setup(t: TestContext) {
  const dir = join(mkdtempSync(join(tmpdir(), 'store-')), 'data');
  const path = join(dir, 'conector.db');
  const store = openStore(path, key);
  t.after(() => store.close());
  const files = () => readdirSync(dir).map((f) => readFileSync(join(dir, f)));
  return { dir, path, store, files };
}

test('salva, lê e nunca grava a senha em claro; arquivos só do dono', (t) => {
  const { dir, path, store, files } = setup(t);
  assert.equal(store.get(), undefined);
  store.save(account, password);
  assert.deepEqual(store.get(), account);
  assert.equal(store.password(), password);
  assert.ok(files().every((f) => !f.includes(password)));
  assert.equal(statSync(dir).mode & 0o077, 0);
  assert.equal(statSync(path).mode & 0o077, 0);
});

test('apagar destrói o segredo, inclusive os bytes no arquivo', (t) => {
  const { path, store, files } = setup(t);
  store.save(account, password);
  const peek = new DatabaseSync(path);
  const secret = Buffer.from((peek.prepare('SELECT secret FROM account').get() as { secret: Uint8Array }).secret);
  peek.close();
  assert.ok(files().some((f) => f.includes(secret)));
  store.remove();
  assert.equal(store.get(), undefined);
  assert.equal(store.password(), undefined);
  assert.ok(files().every((f) => !f.includes(secret)));
});

test('se alguém trocar o servidor no banco, a senha não é decifrada', (t) => {
  const { path, store } = setup(t);
  store.save(account, password);
  const attacker = new DatabaseSync(path);
  attacker.prepare("UPDATE account SET imapHost = 'atacante.exemplo'").run();
  attacker.close();
  assert.throws(() => store.password());
});

test('auditoria guarda ferramenta, quando e resultado', (t) => {
  const { store } = setup(t);
  store.audit('testar_conexao', 'ok');
  const [entry] = store.auditEntries();
  assert.deepEqual([entry!.tool, entry!.result], ['testar_conexao', 'ok']);
  assert.ok(!Number.isNaN(Date.parse(entry!.at)));
});

test('pasta que já existia não tem as permissões mudadas', (t) => {
  const dir = join(mkdtempSync(join(tmpdir(), 'store-')), 'de-outro-uso');
  mkdirSync(dir);
  chmodSync(dir, 0o755);
  const store = openStore(join(dir, 'conector.db'), key);
  t.after(() => store.close());
  assert.equal(statSync(dir).mode & 0o777, 0o755);
  assert.equal(statSync(join(dir, 'conector.db')).mode & 0o077, 0);
});

test('bloqueio de login persiste e só sai com novo cadastro ou teste aprovado', (t) => {
  const { store } = setup(t);
  assert.equal(store.loginBlocked(), false);
  store.setLoginBlocked(true);
  assert.equal(store.loginBlocked(), true);
  store.save(account, password);
  assert.equal(store.loginBlocked(), false);
});

test('envio pendente só pode ser tomado uma vez, e nunca depois de expirar', (t) => {
  const { store } = setup(t);
  store.addPending('um', Date.now() + 60_000, '{}');
  store.addPending('velho', Date.now() - 1, '{}');
  assert.equal(store.claimPending('um'), true);
  assert.equal(store.claimPending('um'), false);
  assert.equal(store.claimPending('velho'), false);
  assert.equal(store.claimPending('nao-existe'), false);
});

test('envio interrompido no meio vira incerto ao religar, nunca é reenviado', async (t) => {
  const { createOutbox } = await import('../src/outbox.js');
  const { store } = setup(t);
  store.addPending('a', Date.now() + 60_000, JSON.stringify({ de: 'pessoa@exemplo.com', para: [], cc: [], cco: [], assunto: 'x' }));
  store.claimPending('a');
  const outbox = createOutbox(store, {} as never);
  assert.equal(outbox.status('a')!.estado, 'incerto');
  assert.equal((await outbox.approve('a')).estado, 'incerto');
});
