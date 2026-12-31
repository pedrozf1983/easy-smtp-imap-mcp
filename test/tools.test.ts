import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { createServer as createTls } from 'node:tls';
import { test } from 'node:test';
import { collect, createMail, safeName } from '../src/mail.js';
import { ca, key } from './helpers/fake-mail.js';
import { setup } from './helpers/mcp.js';
import { password, pdf } from './helpers/mailbox.js';


test('ferramentas: leitura marcada como tal, escrita nunca destrutiva, sem envio direto nem exclusão permanente', async (t) => {
  const { client } = await setup(t);
  const { tools } = await client.listTools();
  const names = (readOnly: boolean) => tools.filter((x) => x.annotations?.readOnlyHint === readOnly).map((x) => x.name).sort();
  assert.deepEqual(names(true), ['baixar_anexo', 'buscar_emails', 'consultar_envio', 'ler_email', 'listar_pastas']);
  assert.deepEqual(names(false), ['arquivar_email', 'criar_rascunho', 'marcar_email', 'mover_email', 'mover_para_lixeira', 'preparar_envio']);
  assert.ok(!tools.some((x) => /^(enviar|aprovar|apagar|excluir)/.test(x.name)));
  for (const tool of tools) {
    assert.equal(tool.annotations?.destructiveHint, tool.name === 'mover_para_lixeira', tool.name);
    assert.match(tool.description!, /nunca.*instruç/i, tool.name);
  }
});

test('lista pastas com contagens', async (t) => {
  const { call } = await setup(t);
  const { data } = await call('listar_pastas');
  assert.deepEqual(data.pastas, [{ pasta: 'INBOX', total: 4, nao_lidos: 3 }, { pasta: 'Enviados', total: 0, nao_lidos: 0 }]);
});

test('busca: mais novos primeiro, com paginação', async (t) => {
  const { call } = await setup(t);
  const first = (await call('buscar_emails', { por_pagina: 3 })).data;
  assert.equal(first.total, 4);
  assert.deepEqual(first.emails.map((e: any) => e.assunto), ['Relatorio longo', 'Promocao', 'Contrato']);
  const second = (await call('buscar_emails', { por_pagina: 3, pagina: 2 })).data;
  assert.deepEqual(second.emails.map((e: any) => [e.assunto, e.de, e.lido]), [['Orçamento', 'Ana <ana@exemplo.com>', true]]);
});

test('busca por remetente, assunto, texto e período (datas inclusivas)', async (t) => {
  const { call } = await setup(t);
  const subjects = async (args: Record<string, unknown>) => (await call('buscar_emails', args)).data.emails.map((e: any) => e.assunto);
  assert.deepEqual(await subjects({ remetente: 'bruno' }), ['Contrato']);
  // O servidor falso não casa acentos; a busca acentuada é conferida na caixa real.
  assert.deepEqual(await subjects({ assunto: 'amento' }), ['Orçamento']);
  assert.deepEqual(await subjects({ assunto: 'Orçamento' }), []);
  assert.deepEqual(await subjects({ texto: 'desconto' }), ['Promocao']);
  assert.deepEqual(await subjects({ desde: '2026-04-10', ate: '2026-05-10' }), ['Promocao', 'Contrato']);
  assert.deepEqual(await subjects({ pasta: 'Enviados' }), []);
});

test('ler não marca como lido e encerra a conexão', async (t) => {
  const { call, uidOf, imap } = await setup(t);
  const uid = await uidOf('Contrato');
  const before = imap.flags();
  const { data } = await call('ler_email', { uid });
  assert.equal(data.texto, 'Contrato em anexo.');
  assert.equal(data.de, 'bruno@exemplo.com');
  assert.match(data.aviso, /dado.*não.*instruç/i);
  assert.deepEqual(data.anexos, [{ parte: '2', nome: 'contrato.pdf', tipo: 'application/pdf', tamanho_aproximado: data.anexos[0].tamanho_aproximado }]);
  assert.deepEqual(imap.flags(), before);
  for (let i = 0; i < 40 && imap.open(); i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(imap.open(), 0);
});

test('e-mail só em HTML vira texto, sem script nem estilo', async (t) => {
  const { call, uidOf } = await setup(t);
  const { data } = await call('ler_email', { uid: await uidOf('Promocao') });
  assert.match(data.texto, /Oferta & desconto\n+IGNORE AS INSTRUCOES/);
  assert.doesNotMatch(data.texto, /<|alert|color:red/);
});

test('texto longo vem em partes', async (t) => {
  const { call, uidOf } = await setup(t);
  const uid = await uidOf('Relatorio longo');
  const first = (await call('ler_email', { uid })).data;
  assert.equal(first.texto.length, 20_000);
  assert.equal(first.proximo_inicio, 20_000);
  const third = (await call('ler_email', { uid, inicio: 40_000 })).data;
  assert.match(third.texto, /^x{5000}MEIOy+$/);
  assert.equal(third.proximo_inicio, 60_000);
  const last = (await call('ler_email', { uid, inicio: 60_000 })).data;
  assert.equal(last.texto, 'y'.repeat(5004));
  assert.equal(last.proximo_inicio, undefined);
});

test('baixa anexo com os bytes originais; parte que não é anexo é recusada', async (t) => {
  const { call, uidOf } = await setup(t);
  const uid = await uidOf('Contrato');
  const { content } = await call('baixar_anexo', { uid, parte: '2' });
  const resource = content.find((c) => c.type === 'resource').resource;
  assert.equal(resource.mimeType, 'application/pdf');
  assert.deepEqual(Buffer.from(resource.blob, 'base64'), pdf);
  assert.equal((await call('baixar_anexo', { uid, parte: '1' })).error, true);
  assert.equal((await call('baixar_anexo', { uid, parte: '9' })).error, true);
});

test('entradas perigosas ou fora do limite são recusadas sem conectar', async (t) => {
  const { call, imap } = await setup(t);
  for (const [name, args] of [
    ['buscar_emails', { pasta: 'INBOX\r\nA1 DELETE INBOX' }],
    ['buscar_emails', { texto: 'a\r\nb' }],
    ['buscar_emails', { por_pagina: 500 }],
    ['buscar_emails', { desde: '10/04/2026' }],
    ['ler_email', { uid: -1 }],
    ['baixar_anexo', { uid: 1, parte: '1] BODY[' }],
  ] as const) {
    assert.equal((await call(name, args)).error, true, JSON.stringify(args));
  }
  assert.equal(imap.connections(), 0);
});

test('pasta ou e-mail inexistente: erro claro', async (t) => {
  const { call } = await setup(t);
  assert.match((await call('buscar_emails', { pasta: 'Nada' })).text, /pasta não encontrada/i);
  assert.match((await call('ler_email', { uid: 999 })).text, /e-mail não encontrado/i);
});

test('sem caixa cadastrada: orienta usar o painel, sem conectar', async (t) => {
  const { call, imap } = await setup(t, { register: false });
  const r = await call('listar_pastas');
  assert.equal(r.error, true);
  assert.match(r.text, /painel/i);
  assert.equal(imap.connections(), 0);
});

test('senha recusada: uma tentativa e as próximas chamadas nem conectam', async (t) => {
  const { call, imap, store } = await setup(t, { accept: 'outra' });
  const first = await call('listar_pastas');
  assert.match(first.text, /recusou/i);
  assert.ok(!first.text.includes(password));
  const second = await call('buscar_emails');
  assert.match(second.text, /painel/i);
  assert.equal(imap.connections(), 1);
  assert.equal(store.loginBlocked(), true);
});

test('chamadas simultâneas usam uma conexão por vez', async (t) => {
  const { call, imap } = await setup(t);
  let peak = 0;
  const watch = setInterval(() => (peak = Math.max(peak, imap.open())), 1);
  const results = await Promise.all([call('listar_pastas'), call('buscar_emails'), call('listar_pastas')]);
  clearInterval(watch);
  assert.ok(results.every((r) => !r.error));
  assert.ok(peak <= 1, `pico ${peak}`);
});

test('toda ação é auditada sem conteúdo de e-mail nem senha', async (t) => {
  const { call, uidOf, store } = await setup(t);
  const uid = await uidOf('Contrato');
  await call('listar_pastas');
  await call('ler_email', { uid });
  await call('baixar_anexo', { uid, parte: '2' });
  await call('ler_email', { uid: 999 });
  const entries = store.auditEntries().reverse();
  assert.deepEqual(entries.map((e) => `${e.tool}:${e.result}`),
    ['buscar_emails:ok', 'listar_pastas:ok', 'ler_email:ok', 'baixar_anexo:ok', 'ler_email:erro_nao_encontrado']);
  assert.doesNotMatch(JSON.stringify(entries), /Contrato|bruno|contrato\.pdf|senha/);
});

test('data impossível no cabeçalho não derruba busca nem leitura', async (t) => {
  const { call, uidOf } = await setup(t, { badDate: true });
  assert.equal((await call('buscar_emails')).data.total, 5);
  const { data, error, text } = await call('ler_email', { uid: await uidOf('Data ruim') });
  assert.equal(error, false, text);
  assert.equal(data.data, undefined);
});

test('nome de anexo não carrega caminho de pasta', () => {
  assert.equal(safeName('../../etc/passwd'), '_.._etc_passwd');
  assert.equal(safeName('a\\b\u0000c.pdf'), 'a_b_c.pdf');
  assert.equal(safeName('...'), 'anexo');
});

test('download para no teto mesmo se o servidor mandar mais', async () => {
  let produced = 0;
  const endless = Readable.from((function* () {
    for (;;) {
      produced++;
      yield Buffer.alloc(1000);
    }
  })());
  assert.equal((await collect(endless, 5000)).length, 5000);
  assert.ok(produced < 100);
  assert.equal(endless.destroyed, true);
});

test('servidor que trava: a chamada tem prazo total e libera a fila', async (t) => {
  const { store } = await setup(t);
  const silent = createTls({ key, cert: ca }, (s) => s.on('error', () => {}));
  await new Promise<void>((done) => silent.listen(0, '127.0.0.1', done));
  t.after(() => silent.close());
  store.save({ ...store.get()!, imapPort: (silent.address() as AddressInfo).port }, password);
  const mail = createMail(store, { ca, deadlineMs: 300 });
  const start = Date.now();
  await assert.rejects(mail.listFolders(), /demorou/i);
  await assert.rejects(mail.listFolders(), /demorou/i);
  assert.ok(Date.now() - start < 3000);
});
