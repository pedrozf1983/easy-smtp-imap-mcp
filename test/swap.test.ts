import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { Mail } from '../src/mail.js';
import { fakeMailbox, password } from './helpers/mailbox.js';
import { setup } from './helpers/mcp.js';

const options = { folders: true, plugins: ['SPECIAL-USE', 'UIDPLUS', 'MOVE'] };

/** Uma segunda caixa, para onde o dono troca o cadastro. */
async function world(t: TestContext, extra: Parameters<typeof setup>[1] = {}) {
  const s = await setup(t, { ...options, ...extra });
  const other = await fakeMailbox(t, options);
  const old = s.store.get()!;
  const swap = () => s.store.save({ ...old, imapPort: other.port }, password);
  const { data } = await s.call('buscar_emails', { assunto: 'Contrato' });
  const ref = { pasta: 'INBOX', uids: [data.emails[0].uid as number], validade: data.validade as string };
  return { ...s, other, swap, ref };
}

const changed = { code: 'caixa_mudou' };
const actions: [string, (mail: Mail, ref: { pasta: string; uids: number[]; validade: string }) => Promise<unknown>][] = [
  ['listar', (m) => m.listFolders()],
  ['buscar', (m) => m.search({ pasta: 'INBOX', pagina: 1, por_pagina: 5 })],
  ['ler', (m, r) => m.read(r.pasta, r.uids[0]!, 0)],
  ['anexo', (m, r) => m.attachment(r.pasta, r.uids[0]!, '2')],
  ['marcar', (m, r) => m.mark(r, true)],
  ['mover', (m, r) => m.move(r, 'Enviados')],
  ['arquivar', (m, r) => m.archive(r)],
  ['lixeira', (m, r) => m.trash(r)],
  ['rascunho', (m) => m.draft({ para: ['a@exemplo.com'], assunto: 'x', texto: 'y' })],
  ['dados da resposta', (m, r) => m.replyInfo({ pasta: r.pasta, uid: r.uids[0]!, validade: r.validade })],
];

for (const [name, action] of actions) {
  test(`${name}: na fila quando o cadastro muda, recusa sem tocar na caixa nova`, async (t) => {
    const s = await world(t);
    const running = s.mail.listFolders().catch(() => {});
    const queued = assert.rejects(action(s.mail, s.ref), changed);
    s.swap();
    await queued;
    await running;
    assert.equal(s.other.connections(), 0);
  });
}

test('apagar e cadastrar de novo a mesma caixa também recusa o que esperava', async (t) => {
  const s = await world(t);
  const account = s.store.get()!;
  const queued = assert.rejects(s.mail.listFolders(), changed);
  s.store.remove();
  s.store.save(account, password);
  await queued;
});

test('pedido feito depois da troca roda na caixa nova', async (t) => {
  const s = await world(t);
  s.swap();
  await s.mail.listFolders();
  assert.equal(s.other.connections(), 1);
});

test('pela ferramenta: erro claro pedindo nova busca, e nada muda na caixa nova', async (t) => {
  const s = await world(t);
  // Troca logo depois de o pedido entrar na fila, antes de ele rodar.
  const original = s.store.revision.bind(s.store);
  let swapped = false;
  t.mock.method(s.store, 'revision', () => {
    const value = original();
    if (!swapped) {
      swapped = true;
      queueMicrotask(s.swap);
    }
    return value;
  });
  const r = await s.call('mover_para_lixeira', { ...s.ref, aprovado: true });
  assert.equal(r.error, true, r.text);
  assert.match(r.text, /cadastro.*mudou.*busca/i);
  assert.equal(s.other.connections(), 0);
});

test('preparar resposta com o cadastro trocado no meio não cria pendência', async (t) => {
  const s = await world(t);
  const prepare = assert.rejects(
    s.outbox.prepare({ para: ['a@exemplo.com'], texto: 'oi', responder_a: { pasta: 'INBOX', uid: s.ref.uids[0]!, validade: s.ref.validade } }),
    changed,
  );
  s.swap();
  await prepare;
  assert.deepEqual(s.outbox.list(), []);
});

test('mesma coisa se a troca acontecer depois de lido o e-mail original', async (t) => {
  const s = await world(t);
  const original = s.mail.replyInfo;
  t.mock.method(s.mail, 'replyInfo', async (ref: Parameters<Mail['replyInfo']>[0]) => {
    const info = await original(ref);
    s.swap();
    return info;
  });
  await assert.rejects(
    s.outbox.prepare({ para: ['a@exemplo.com'], texto: 'oi', responder_a: { pasta: 'INBOX', uid: s.ref.uids[0]!, validade: s.ref.validade } }),
    changed,
  );
  assert.deepEqual(s.outbox.list(), []);
});

test('troca durante o envio: a cópia não vai para a caixa nova', async (t) => {
  const s = await world(t);
  const { id } = await s.outbox.prepare({ para: ['a@exemplo.com'], assunto: 'x', texto: 'y' });
  s.smtp.onMessage = s.swap;
  const result = await s.outbox.approve(id);
  assert.equal(result.estado, 'enviado_sem_copia', result.mensagem);
  assert.equal(s.other.connections(), 0);
});

test('senha da caixa antiga recusada depois da troca não bloqueia a nova', async (t) => {
  const s = await world(t);
  s.store.save(s.store.get()!, 'senha-errada');
  const original = s.store.password.bind(s.store);
  t.mock.method(s.store, 'password', () => {
    const value = original();
    queueMicrotask(s.swap);
    return value;
  });
  await assert.rejects(s.mail.listFolders(), { code: 'login' });
  assert.equal(s.store.loginBlocked(), false);
});
