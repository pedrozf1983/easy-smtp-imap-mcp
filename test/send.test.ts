import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { createOutbox } from '../src/outbox.js';
import { ca } from './helpers/fake-mail.js';
import { setup } from './helpers/mcp.js';
import { password } from './helpers/mailbox.js';

const full = { folders: true, plugins: ['SPECIAL-USE', 'UIDPLUS', 'MOVE'] };
const draft = { para: ['ana@exemplo.com'], cco: ['oculto@exemplo.com'], assunto: 'Proposta', texto: 'Olá,\nsegue a proposta. ✔' };

async function prepare(t: TestContext, options: Parameters<typeof setup>[1] = {}, args: Record<string, unknown> = draft) {
  const s = await setup(t, { ...full, ...options });
  const r = await s.call('preparar_envio', args);
  assert.equal(r.error, false, r.text);
  return { ...s, id: r.data.id as string, prepared: r.data };
}
const state = async (s: Awaited<ReturnType<typeof prepare>>) => (await s.call('consultar_envio', { id: s.id })).data.estado;

test('preparar não envia nada e devolve o resumo exato', async (t) => {
  const s = await prepare(t);
  assert.equal(s.smtp.sent.length, 0);
  assert.equal(s.smtp.logins.length, 0);
  assert.deepEqual([s.prepared.para, s.prepared.cco, s.prepared.assunto, s.prepared.texto], [draft.para, draft.cco, draft.assunto, draft.texto]);
  assert.match(s.prepared.proximo_passo, /painel/i);
  assert.equal(await state(s), 'pendente');
});

test('aprovar envia exatamente o conteúdo gravado e guarda cópia como lida', async (t) => {
  const s = await prepare(t);
  const result = await s.outbox.approve(s.id);
  assert.equal(result.estado, 'enviado', result.mensagem);
  const [sent] = s.smtp.sent;
  assert.equal(sent!.from, 'pessoa@exemplo.com');
  assert.deepEqual(sent!.to.sort(), ['ana@exemplo.com', 'oculto@exemplo.com']);
  assert.doesNotMatch(sent!.raw, /^Bcc:/m);
  assert.match(sent!.raw, /^Subject: Proposta/m);
  const [copy] = s.imap.messages('Enviados');
  assert.match(copy!.raw, /^Bcc: oculto@exemplo\.com/m);
  assert.ok(copy!.flags.includes('\\Seen'));
  const id = /^Message-ID: (.*)$/m.exec(sent!.raw)![1];
  assert.ok(copy!.raw.includes(id!));
  assert.equal(await state(s), 'enviado');
});

test('aprovar duas vezes, mesmo ao mesmo tempo, envia uma só', async (t) => {
  const s = await prepare(t);
  const results = await Promise.all([s.outbox.approve(s.id), s.outbox.approve(s.id)]);
  await s.outbox.approve(s.id);
  assert.equal(s.smtp.sent.length, 1);
  assert.equal(results.filter((r) => r.estado === 'enviado').length, 1);
});

test('descartar não envia, nem depois', async (t) => {
  const s = await prepare(t);
  s.outbox.discard(s.id);
  await s.outbox.approve(s.id);
  assert.equal(s.smtp.sent.length, 0);
  assert.equal(await state(s), 'descartado');
});

test('expirada não envia', async (t) => {
  const s = await prepare(t, { ttlMs: -1 });
  await s.outbox.approve(s.id);
  assert.equal(s.smtp.sent.length, 0);
  assert.equal(await state(s), 'expirado');
  assert.deepEqual(s.outbox.list(), []);
});

test('consultar não devolve o texto; identificador desconhecido é erro', async (t) => {
  const s = await prepare(t);
  const r = await s.call('consultar_envio', { id: s.id });
  assert.ok(!r.text.includes('segue a proposta'));
  assert.equal((await s.call('consultar_envio', { id: 'f'.repeat(32) })).error, true);
});

test('o texto fica cifrado no banco e some depois de enviado', async (t) => {
  const s = await prepare(t, {}, { ...draft, texto: 'conteudo-sigiloso-123' });
  const { readFileSync } = await import('node:fs');
  assert.ok(!readFileSync(s.dbPath).includes('conteudo-sigiloso-123'));
  await s.outbox.approve(s.id);
  assert.equal(s.outbox.status(s.id)!.texto, undefined);
});

test('resposta: assunto Re:, In-Reply-To e References do original', async (t) => {
  const s = await setup(t, full);
  const found = (await s.call('buscar_emails', { assunto: 'Contrato' })).data;
  const r = await s.call('preparar_envio', {
    para: ['bruno@exemplo.com'], texto: 'ok', responder_a: { pasta: 'INBOX', uid: found.emails[0].uid, validade: found.validade },
  });
  assert.equal(r.data?.assunto, 'Re: Contrato', r.text);
  await s.outbox.approve(r.data.id);
  assert.match(s.smtp.sent[0]!.raw, /^In-Reply-To: <contrato@exemplo\.com>/m);
  assert.match(s.smtp.sent[0]!.raw, /^References: <raiz@exemplo\.com>\s+<contrato@exemplo\.com>/m);
});

test('entradas recusadas: invisíveis, cabeçalho, endereço não ASCII, limites', async (t) => {
  const s = await setup(t, full);
  const bad = [
    { texto: 'a\u202Eb' }, { texto: 'a\u200Bb' }, { texto: 'a\u{E0041}b' }, { texto: 'a\0b' }, { texto: 'x'.repeat(20_001) },
    { assunto: 'a\r\nBcc: x@y.com' }, { assunto: 'a\u2066b' }, { para: ['ana@exеmplo.com'] }, { para: [] },
    { para: Array.from({ length: 21 }, (_, i) => `a${i}@exemplo.com`) }, { de: 'outro@exemplo.com' }, { headers: { x: 'y' } },
  ];
  for (const extra of bad) {
    assert.equal((await s.call('preparar_envio', { ...draft, ...extra })).error, true, JSON.stringify(extra).slice(0, 60));
  }
  assert.deepEqual(s.outbox.list(), []);
});

test('no máximo 10 pendências', async (t) => {
  const s = await setup(t, full);
  for (let i = 0; i < 10; i++) assert.equal((await s.call('preparar_envio', draft)).error, false);
  assert.match((await s.call('preparar_envio', draft)).text, /pendentes/i);
});

test('cópia falha depois do envio: diz que enviou e não reenvia', async (t) => {
  const s = await prepare(t, { folders: false, plugins: [] });
  s.imap.removeFolder('Enviados');
  const result = await s.outbox.approve(s.id);
  assert.equal(result.estado, 'enviado_sem_copia', result.mensagem);
  assert.match(result.mensagem, /enviad.*cópia/i);
  await s.outbox.approve(s.id);
  assert.equal(s.smtp.sent.length, 1);
});

test('senha recusada no SMTP: uma tentativa, pausa, leitura continua', async (t) => {
  const s = await prepare(t, { smtpPassword: 'outra' });
  const second = (await s.call('preparar_envio', draft)).data.id;
  const first = await s.outbox.approve(s.id);
  assert.equal(first.estado, 'falhou');
  assert.ok(!first.mensagem.includes(password));
  assert.match((await s.outbox.approve(second)).mensagem, /aguarde/i);
  assert.equal(s.smtp.logins.length, 1);
  assert.equal(s.outbox.status(second)!.estado, 'pendente');
  assert.equal(s.store.loginBlocked(), false);
  assert.equal((await s.call('listar_pastas')).error, false);
});

test('servidor recusa a mensagem: falhou, sem texto do servidor', async (t) => {
  const s = await prepare(t, { smtpData: 'refuse' });
  const result = await s.outbox.approve(s.id);
  assert.equal(result.estado, 'falhou');
  assert.ok(!/\bnao\b/.test(result.mensagem));
});

test('conexão cai depois de mandar o corpo: estado incerto, sem reenvio', async (t) => {
  const s = await prepare(t, { smtpData: 'drop' });
  const result = await s.outbox.approve(s.id);
  assert.equal(result.estado, 'incerto', result.mensagem);
  assert.match(result.mensagem, /confira/i);
  await s.outbox.approve(s.id);
  assert.equal(s.smtp.sent.length, 1);
});

test('trocar o cadastro descarta as pendências', async (t) => {
  const s = await prepare(t);
  s.store.save(s.store.get()!, password);
  await s.outbox.approve(s.id);
  assert.equal(s.smtp.sent.length, 0);
});

test('auditoria: preparar, enviar, descartar e expirar, sem conteúdo', async (t) => {
  const s = await prepare(t);
  await s.outbox.approve(s.id);
  s.outbox.discard((await s.call('preparar_envio', draft)).data.id);
  const entries = s.store.auditEntries().reverse().map((e) => `${e.tool}:${e.result}`);
  assert.deepEqual(entries, ['preparar_envio:iniciado', 'preparar_envio:ok', 'enviar:iniciado', 'enviar:ok', 'preparar_envio:iniciado', 'preparar_envio:ok', 'descartar:ok']);
  assert.doesNotMatch(JSON.stringify(entries), /Proposta|ana@|segue/);
});

/** O corpo cifrado antigo não pode continuar no arquivo do banco. */
function secretOf(dbPath: string, id: string) {
  const db = new DatabaseSync(dbPath);
  const row = db.prepare('SELECT data FROM pending WHERE id = ?').get(id) as { data: Uint8Array };
  db.close();
  return Buffer.from(row.data);
}

for (const [label, end] of [
  ['trocar o cadastro', (s: any) => s.store.save(s.store.get(), password)],
  ['apagar o cadastro', (s: any) => s.store.remove()],
  ['religar no meio de um envio', (s: any) => {
    s.store.claimPending(s.id);
    createOutbox(s.store, s.mail, { ca });
  }],
] as const) {
  test(`${label} apaga o corpo e mantém só o resumo`, async (t) => {
    const s = await prepare(t, {}, { ...draft, texto: 'corpo-a-apagar '.repeat(50) });
    const before = secretOf(s.dbPath, s.id);
    end(s);
    const left = s.outbox.status(s.id)!;
    assert.notEqual(left.estado, 'pendente');
    assert.deepEqual([left.texto, left.assunto], [undefined, 'Proposta']);
    assert.ok(!readFileSync(s.dbPath).includes(before));
  });
}

test('pendência vencida enquanto desligado perde o corpo ao religar', async (t) => {
  const s = await prepare(t, { ttlMs: -1 });
  createOutbox(s.store, s.mail, { ca });
  assert.equal(JSON.parse(s.store.pendingContent(s.id)!).texto, undefined);
});

test('preparos simultâneos não passam do teto de 10', async (t) => {
  const s = await setup(t, full);
  for (let i = 0; i < 9; i++) await s.outbox.prepare(draft);
  const { data } = await s.call('buscar_emails', { assunto: 'Contrato' });
  const reply = { ...draft, responder_a: { pasta: 'INBOX', uid: data.emails[0].uid as number, validade: data.validade as string } };
  const results = await Promise.allSettled(Array.from({ length: 5 }, () => s.outbox.prepare(reply)));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(s.outbox.list().length, 10);
});

test('se a tomada da pendência falhar, não fica um "iniciado" sem desfecho', async (t) => {
  const s = await prepare(t);
  t.mock.method(s.store, 'claimPending', () => false);
  await s.outbox.approve(s.id);
  assert.ok(!s.store.auditEntries().some((e) => e.tool === 'enviar'));
});

test('se a auditoria da intenção falhar, nada sai e o envio continua pendente', async (t) => {
  const s = await prepare(t);
  t.mock.method(s.store, 'audit', () => {
    throw new Error('disco cheio');
  });
  await assert.rejects(s.outbox.approve(s.id));
  assert.equal(s.smtp.sent.length, 0);
  assert.equal(s.outbox.status(s.id)!.estado, 'pendente');
});

test('destinatários recusados em parte aparecem também para o assistente', async (t) => {
  const s = await prepare(t, {}, { ...draft, para: ['ana@exemplo.com', 'recusado@exemplo.com'] });
  await s.outbox.approve(s.id);
  const { data } = await s.call('consultar_envio', { id: s.id });
  assert.deepEqual([data.estado, data.recusados], ['enviado', ['recusado@exemplo.com']]);
});

test('com o login bloqueado, aprovar não tenta o SMTP', async (t) => {
  const s = await prepare(t);
  s.store.setLoginBlocked(true);
  const result = await s.outbox.approve(s.id);
  assert.match(result.mensagem, /testar conexão/i);
  assert.equal(result.estado, 'pendente');
  assert.equal(s.smtp.logins.length, 0);
});

test('destinatários repetidos entre para, cc e cco entram uma vez só', async (t) => {
  const s = await prepare(t, {}, { ...draft, para: ['ana@exemplo.com', 'ANA@exemplo.com'], cc: ['ana@exemplo.com', 'bia@exemplo.com'], cco: ['Bia@exemplo.com', 'oculto@exemplo.com'] });
  assert.deepEqual([s.prepared.para, s.prepared.cc, s.prepared.cco], [['ana@exemplo.com'], ['bia@exemplo.com'], ['oculto@exemplo.com']]);
});
