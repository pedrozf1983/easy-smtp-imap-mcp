import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { ImapFlow } from 'imapflow';
import { trash } from '../src/organize.js';
import { setup } from './helpers/mcp.js';

const full = { folders: true, plugins: ['SPECIAL-USE', 'UIDPLUS', 'MOVE'] };

async function two(t: TestContext, plugins = full.plugins) {
  const s = await setup(t, { folders: true, plugins });
  const { data } = await s.call('buscar_emails', { por_pagina: 2 });
  return { ...s, ref: { uids: data.emails.map((e: any) => e.uid as number), validade: data.validade as string } };
}

test('sem aprovação explícita nada se move e nem se conecta', async (t) => {
  const { call, ref, imap } = await two(t);
  const before = imap.connections();
  for (const extra of [{}, { aprovado: false }, { aprovado: 'sim' }]) {
    assert.equal((await call('mover_para_lixeira', { ...ref, ...extra })).error, true, JSON.stringify(extra));
  }
  assert.equal(imap.connections(), before);
  assert.equal(imap.messages('INBOX').length, 4);
});

test('com aprovação move para a lixeira, confere contagem e dá como desfazer', async (t) => {
  const { call, ref, imap } = await two(t);
  const r = await call('mover_para_lixeira', { ...ref, aprovado: true });
  assert.equal(r.error, false, r.text);
  assert.equal(r.data.para, 'Lixeira');
  assert.deepEqual(r.data.contagem.Lixeira, { antes: 0, depois: 2 });
  const back = await call('mover_email', { pasta: 'Lixeira', uids: r.data.uids_novos, validade: r.data.validade_destino, destino: 'INBOX' });
  assert.equal(back.error, false, back.text);
  assert.equal(imap.messages('INBOX').length, 4);
});

test('destino é só a lixeira de verdade, nunca spam ou quarentena', () => {
  const folder = (name: string, specialUse?: string) => ({ path: name, name, specialUse, delimiter: '/', flags: new Set() }) as never;
  const pick = (...folders: never[]) => (trash(folders) as { path: string }).path;
  assert.equal(pick(folder('Quarentena'), folder('Lixo Eletrônico', '\\Junk'), folder('Itens Excluídos')), 'Itens Excluídos');
  assert.throws(() => pick(folder('Quarentena'), folder('Lixo Eletrônico'), folder('Spam')), /lixeira/i);
});

test('mover que estoura no meio do lote ainda relata o que aconteceu', async (t) => {
  const { call, ref, imap } = await two(t);
  const original = ImapFlow.prototype.messageMove;
  t.mock.method(ImapFlow.prototype, 'messageMove', async function (this: ImapFlow, range: string, to: string, options: object) {
    await original.call(this, range.split(',')[0]!, to, options);
    throw new Error('queda no meio');
  });
  const r = await call('mover_email', { ...ref, destino: 'Enviados' });
  assert.match(r.text, /1 de 2/, r.text);
  assert.ok(!r.text.includes('queda no meio'));
  assert.equal(imap.messages('Enviados').length, 1);
});

test('sem mapa de uid, e-mail novo no destino não mascara um que não chegou', async (t) => {
  const { call, ref } = await two(t, ['SPECIAL-USE', 'MOVE']);
  const original = ImapFlow.prototype.messageMove;
  t.mock.method(ImapFlow.prototype, 'messageMove', async function (this: ImapFlow, range: string, to: string, options: object) {
    const [first, second] = range.split(',');
    await this.messageDelete(second!, { uid: true });
    const result = await original.call(this, first!, to, options);
    await this.append(to, 'Message-ID: <novo@exemplo.com>\r\nSubject: chegou agora\r\n\r\noi');
    return result;
  });
  const r = await call('mover_email', { ...ref, destino: 'Enviados' });
  assert.equal(r.error, true, r.text);
  assert.match(r.text, /1 de 2/);
});

test('sem mapa de uid, o mover completo ainda devolve os pares pelo Message-ID', async (t) => {
  const { call, ref } = await two(t, ['SPECIAL-USE', 'MOVE']);
  const r = await call('mover_email', { ...ref, destino: 'Enviados' });
  assert.equal(r.error, false, r.text);
  assert.equal(r.data.uids_novos.length, 2);
});
