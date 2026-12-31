import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkConnection } from '../src/check.js';
import type { Account } from '../src/store.js';
import { ca, fakeImap, fakeSmtp } from './helpers/fake-mail.js';

const password = 'senha-ficticia-123';
const account = (imapPort: number, smtpPort: number, extra: Partial<Account> = {}): Account => ({
  email: 'pessoa@exemplo.com',
  imapHost: 'localhost', imapPort, imapSecurity: 'tls',
  smtpHost: 'localhost', smtpPort, smtpSecurity: 'starttls',
  ...extra,
});

test('senha certa: IMAP e SMTP aceitam', async (t) => {
  const imap = await fakeImap(t, password);
  const smtp = await fakeSmtp(t, password);
  const r = await checkConnection(account(imap.port, smtp.port), password, { ca });
  assert.equal(r.ok, true, r.message);
});

test('senha recusada no IMAP: orienta, tenta uma vez só e nem chega ao SMTP', async (t) => {
  const imap = await fakeImap(t, password);
  const smtp = await fakeSmtp(t, password);
  const r = await checkConnection(account(imap.port, smtp.port), 'senha-errada', { ca });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'login');
  assert.match(r.message, /IMAP.*recus.*webmail/is);
  assert.ok(!r.message.includes('senha-errada'));
  assert.equal(imap.logins.length, 1);
  assert.equal(smtp.logins.length, 0);
});

test('senha recusada no SMTP: a mensagem diz que foi o envio', async (t) => {
  const imap = await fakeImap(t, password);
  const smtp = await fakeSmtp(t, 'outra');
  const r = await checkConnection(account(imap.port, smtp.port), password, { ca });
  assert.deepEqual([r.ok, r.reason], [false, 'login']);
  assert.match(r.message, /SMTP/);
  assert.equal(smtp.logins.length, 1);
});

test('certificado não confiável: recusa sem enviar a senha', async (t) => {
  const imap = await fakeImap(t, password);
  const r = await checkConnection(account(imap.port, 1), password);
  assert.equal(r.ok, false);
  assert.match(r.message, /certificado|segura/i);
  assert.equal(imap.logins.length, 0);
});

test('servidor sem STARTTLS: nunca manda a senha em claro', async (t) => {
  const plainImap = await fakeImap(t, password, 'plain');
  const r1 = await checkConnection(account(plainImap.port, 1, { imapSecurity: 'starttls' }), password, { ca });
  assert.equal(r1.ok, false);
  assert.equal(plainImap.logins.length, 0);

  const imap = await fakeImap(t, password);
  const plainSmtp = await fakeSmtp(t, password, 'plain');
  const r2 = await checkConnection(account(imap.port, plainSmtp.port), password, { ca });
  assert.equal(r2.ok, false);
  assert.equal(plainSmtp.logins.length, 0);
});

test('servidor fora do ar: mensagem clara', async () => {
  const r = await checkConnection(account(1, 1), password, { ca });
  assert.deepEqual([r.ok, r.reason], [false, 'network']);
  assert.match(r.message, /endereço e a porta/i);
});

/** Espera o servidor falso perceber o fechamento (bem menos que o timeout do socket). */
async function closed(open: () => number) {
  for (let i = 0; i < 40 && open() > 0; i++) await new Promise((r) => setTimeout(r, 25));
  return open() === 0;
}

test('a conexão IMAP é encerrada com LOGOUT quando tudo dá certo', async (t) => {
  const imap = await fakeImap(t, password);
  const smtp = await fakeSmtp(t, password);
  assert.equal((await checkConnection(account(imap.port, smtp.port), password, { ca })).ok, true);
  assert.ok(imap.commands.includes('LOGOUT'), imap.commands.join());
  assert.ok(await closed(imap.open));
});

test('a conexão IMAP é encerrada quando o SMTP ou o login falham', async (t) => {
  const imap = await fakeImap(t, password);
  const smtp = await fakeSmtp(t, 'outra');
  await checkConnection(account(imap.port, smtp.port), password, { ca });
  assert.ok(await closed(imap.open));
  await checkConnection(account(imap.port, smtp.port), 'senha-errada', { ca });
  assert.ok(await closed(imap.open));
});
