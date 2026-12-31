import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { ImapFlow } from 'imapflow';
import { createMail } from '../src/mail.js';
import { archive, drafts, isTrash } from '../src/organize.js';
import { ca } from './helpers/fake-mail.js';
import { setup } from './helpers/mcp.js';

const full = { folders: true, plugins: ['SPECIAL-USE', 'UIDPLUS', 'MOVE'] };

async function pick(t: TestContext, options = full, assunto = 'Contrato') {
  const s = await setup(t, options);
  const { data } = await s.call('buscar_emails', { assunto });
  return { ...s, ref: { uids: [data.emails[0].uid as number], validade: data.validade as string } };
}
const subjects = (list: { raw: string }[]) => list.map((m) => /^Subject: (.*)$/m.exec(m.raw)![1]!.trim()).sort();

test('marca como lido e de volta como não lido', async (t) => {
  const { call, ref, imap } = await pick(t);
  const flags = () => imap.messages('INBOX').find((m) => m.uid === ref.uids[0])!.flags;
  assert.equal((await call('marcar_email', { ...ref, como: 'lido' })).error, false);
  assert.ok(flags().includes('\\Seen'));
  assert.equal((await call('marcar_email', { ...ref, como: 'nao_lido' })).error, false);
  assert.ok(!flags().includes('\\Seen'));
});

for (const [label, plugins] of [['com MOVE', ['UIDPLUS', 'MOVE']], ['só com UIDPLUS', ['UIDPLUS']]] as const) {
  test(`mover ${label}: contagens conferem, é reversível e não expurga outros`, async (t) => {
    const { call, ref, imap } = await pick(t, { folders: true, plugins: ['SPECIAL-USE', ...plugins] });
    // Outro e-mail já marcado como apagado (por outro programa) precisa sobreviver.
    imap.messages('INBOX')[0]!.flags.push('\\Deleted');
    const before = subjects(imap.messages('INBOX'));
    const moved = await call('mover_email', { ...ref, destino: 'Enviados' });
    assert.equal(moved.error, false, moved.text);
    assert.equal(imap.messages('INBOX').length, before.length - 1);
    assert.deepEqual(subjects(imap.messages('Enviados')), ['Contrato']);
    assert.equal(moved.data.movidos, 1);

    const back = await call('mover_email', { pasta: 'Enviados', uids: moved.data.uids_novos, validade: moved.data.validade_destino, destino: 'INBOX' });
    assert.equal(back.error, false, back.text);
    assert.deepEqual(subjects(imap.messages('INBOX')), before);
    assert.equal(imap.messages('Enviados').length, 0);
  });
}

test('servidor sem MOVE nem UIDPLUS: recusa mover e nada muda', async (t) => {
  const { call, ref, imap } = await pick(t, { folders: true, plugins: ['SPECIAL-USE'] });
  imap.messages('INBOX')[0]!.flags.push('\\Deleted');
  const r = await call('mover_email', { ...ref, destino: 'Enviados' });
  assert.match(r.text, /não permite mover/i);
  assert.equal(imap.messages('INBOX').length, 4);
  assert.equal(imap.messages('Enviados').length, 0);
});

test('mover para lixeira ou spam é recusado: isso é apagar', async (t) => {
  const { call, ref, imap } = await pick(t);
  for (const destino of ['Lixeira', 'Spam']) {
    const r = await call('mover_email', { ...ref, destino });
    assert.match(r.text, /aprovação/i, destino);
  }
  assert.equal(imap.messages('INBOX').length, 4);
});

test('destino inexistente, uid inexistente ou referência velha: nada muda', async (t) => {
  const { call, ref, imap } = await pick(t);
  assert.match((await call('mover_email', { ...ref, destino: 'Nada' })).text, /pasta não encontrada/i);
  assert.match((await call('mover_email', { ...ref, uids: [...ref.uids, 999], destino: 'Enviados' })).text, /não encontrado/i);
  assert.match((await call('mover_email', { ...ref, validade: '1234', destino: 'Enviados' })).text, /busca de novo/i);
  assert.equal((await call('mover_email', { uids: ref.uids, destino: 'Enviados' })).error, true);
  assert.equal(imap.messages('INBOX').length, 4);
});

test('arquivar usa a pasta de arquivo; sem ela, explica', async (t) => {
  const a = await pick(t);
  const r = await a.call('arquivar_email', a.ref);
  assert.equal(r.data.para, 'Arquivo', r.text);
  assert.equal(a.imap.messages('Arquivo').length, 1);

  const b = await pick(t, { folders: false, plugins: ['UIDPLUS', 'MOVE'] });
  assert.match((await b.call('arquivar_email', b.ref)).text, /pasta de arquivo/i);
});

test('cria rascunho com acentos e cópia oculta, sem enviar nada', async (t) => {
  const { call, imap } = await setup(t, full);
  const r = await call('criar_rascunho', {
    para: ['ana@exemplo.com'], cco: ['oculto@exemplo.com'], assunto: 'Orçamento', texto: 'Olá,\nsegue a proposta.',
  });
  assert.equal(r.error, false, r.text);
  assert.equal(r.data.pasta, 'Rascunhos');
  const [draft] = imap.messages('Rascunhos');
  assert.ok(draft!.flags.includes('\\Draft'));
  assert.match(draft!.raw, /^From: pessoa@exemplo\.com/m);
  assert.match(draft!.raw, /^Bcc: oculto@exemplo\.com/m);
  assert.match(draft!.raw, /^Subject: =\?UTF-8\?/im);
});

test('rascunho recusa injeção de cabeçalho e endereço estranho', async (t) => {
  const { call, imap } = await setup(t, full);
  const base = { para: ['ana@exemplo.com'], assunto: 'a', texto: 'b' };
  for (const bad of [{ assunto: 'a\r\nBcc: x@y.z' }, { para: ['a@b.c\r\nBcc: x@y.z'] }, { para: ['"x" <a@b.c>, d@e.f'] }, { para: [] }]) {
    assert.equal((await call('criar_rascunho', { ...base, ...bad })).error, true, JSON.stringify(bad));
  }
  assert.equal(imap.messages('Rascunhos').length, 0);
});

test('cada ação é auditada sem conteúdo', async (t) => {
  const { call, ref, store } = await pick(t);
  await call('marcar_email', { ...ref, como: 'lido' });
  await call('arquivar_email', ref);
  await call('criar_rascunho', { para: ['ana@exemplo.com'], assunto: 'Segredo', texto: 'x' });
  await call('mover_email', { ...ref, destino: 'Lixeira' });
  const entries = store.auditEntries().reverse().map((e) => `${e.tool}:${e.result}`);
  assert.deepEqual(entries, ['buscar_emails:ok', 'marcar_email:iniciado', 'marcar_email:ok', 'arquivar_email:iniciado', 'arquivar_email:ok',
    'criar_rascunho:iniciado', 'criar_rascunho:ok', 'mover_email:iniciado', 'mover_email:erro_precisa_aprovacao']);
});

/** Simula o que um servidor real pode fazer no meio de um lote. */
function interfere(t: TestContext, method: 'messageMove' | 'messageFlagsAdd', before: (client: any, uids: string[]) => Promise<string>) {
  const original = ImapFlow.prototype[method] as (...args: any[]) => Promise<any>;
  t.mock.method(ImapFlow.prototype, method, async function (this: any, range: string, ...rest: any[]) {
    return original.call(this, await before(this, range.split(',')), ...rest);
  });
}

async function two(t: TestContext, plugins = full.plugins) {
  const s = await setup(t, { folders: true, plugins });
  const { data } = await s.call('buscar_emails', { por_pagina: 2 });
  return { ...s, ref: { uids: data.emails.map((e: any) => e.uid as number), validade: data.validade as string } };
}

for (const [label, plugins] of [['MOVE', ['SPECIAL-USE', 'UIDPLUS', 'MOVE']], ['UIDPLUS', ['SPECIAL-USE', 'UIDPLUS']]] as const) {
  test(`movimento parcial (${label}): não diz que moveu tudo e conta o que aconteceu`, async (t) => {
    const { call, ref, imap, store } = await two(t, [...plugins]);
    interfere(t, 'messageMove', async (_c, uids) => uids[0]!);
    const r = await call('mover_email', { ...ref, destino: 'Enviados' });
    assert.equal(r.error, true, r.text);
    assert.match(r.text, /1 de 2/);
    const stayed = imap.messages('INBOX').map((m) => m.uid);
    assert.ok(stayed.includes(ref.uids.find((u: number) => stayed.includes(u))!));
    assert.equal(imap.messages('Enviados').length, 1);
    assert.match(r.text, /continuam em INBOX: uid \d+/);
    assert.match(r.text, /chegaram em Enviados: uid \d+/);
    assert.equal(store.auditEntries()[0]!.result, 'erro_mover_incompleto');
  });
}

test('e-mail apagado por outro programa durante o mover: informa que sumiu', async (t) => {
  const { call, ref } = await two(t);
  interfere(t, 'messageMove', async (client, uids) => {
    await client.messageDelete(uids[1]!, { uid: true });
    return uids.join(',');
  });
  const r = await call('mover_email', { ...ref, destino: 'Enviados' });
  assert.match(r.text, /1 de 2/);
  assert.match(r.text, /sem confirmação/i);
});

test('mover completo devolve contagens e o par origem/destino', async (t) => {
  const { call, ref } = await two(t);
  const { data } = await call('mover_email', { ...ref, destino: 'Enviados' });
  assert.deepEqual(data.contagem, { INBOX: { antes: 4, depois: 2 }, Enviados: { antes: 0, depois: 2 } });
  assert.deepEqual(data.pares.map((p: any) => p.origem).sort(), [...ref.uids].sort());
  assert.deepEqual(data.pares.map((p: any) => p.destino), data.uids_novos);
});

test('marcar confere as marcas depois', async (t) => {
  const { call, ref } = await two(t);
  interfere(t, 'messageFlagsAdd', async (_c, uids) => uids[0]!);
  const r = await call('marcar_email', { ...ref, como: 'lido' });
  assert.match(r.text, /1 de 2/);
});

test('inbox e INBOX são a mesma pasta', async (t) => {
  const { call, ref, imap } = await two(t);
  const r = await call('mover_email', { ...ref, pasta: 'inbox', destino: 'INBOX' });
  assert.match(r.text, /já está nessa pasta/);
  assert.equal(imap.messages('INBOX').length, 4);
});

test('mais nomes de lixeira e spam contam como apagar, mesmo sem marcação', () => {
  for (const path of ['Junk Email', 'Junk E-mail', 'Bulk', 'Bulk Mail', 'Quarentena', 'Itens removidos', 'INBOX/Excluídos', 'Deletados']) {
    assert.ok(isTrash({ path, delimiter: '/' } as never), path);
  }
  assert.ok(!isTrash({ path: 'Clientes', delimiter: '/' } as never));
});

test('arquivo e rascunhos não selecionáveis são ignorados', () => {
  const noselect = { path: 'Arquivo', name: 'Arquivo', flags: new Set(['\\Noselect']), specialUse: '\\Archive' } as never;
  assert.throws(() => archive([noselect]), /arquivo/i);
  assert.equal(drafts([{ ...(noselect as object), name: 'Rascunhos', specialUse: '\\Drafts' } as never]), undefined);
});

test('ação que passou tempo demais na fila não é executada', async (t) => {
  const { store, imap } = await setup(t, full);
  const mail = createMail(store, { ca, deadlineMs: 5000, queueMs: -1 });
  await assert.rejects(mail.listFolders(), /caixa está ocupada/i);
  assert.equal(imap.connections(), 0);
});

test('falha da auditoria depois da ação não faz o assistente repetir', async (t) => {
  const { call, imap, store } = await setup(t, full);
  const real = store.audit;
  t.mock.method(store, 'audit', (tool: string, result: string) => {
    if (result === 'ok') throw new Error('disco cheio');
    real(tool, result);
  });
  t.mock.method(console, 'error', () => {});
  const r = await call('criar_rascunho', { para: ['ana@exemplo.com'], assunto: 'a', texto: 'b' });
  assert.equal(r.error, false, r.text);
  assert.equal(imap.messages('Rascunhos').length, 1);
  assert.deepEqual(store.auditEntries().map((e) => e.result), ['iniciado']);
});

test('destinatário precisa de domínio com ponto e sem pontos seguidos', async (t) => {
  const { call, imap } = await setup(t, full);
  for (const para of ['a@b', 'a@b..com', 'a..b@c.com']) {
    assert.equal((await call('criar_rascunho', { para: [para], assunto: 'a', texto: 'b' })).error, true, para);
  }
  assert.equal(imap.messages('Rascunhos').length, 0);
});
