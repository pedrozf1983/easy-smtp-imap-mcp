import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { checkConnection } from '../src/check.js';
import { createDashboard } from '../src/dashboard.js';
import { createMail } from '../src/mail.js';
import { createOutbox } from '../src/outbox.js';
import { openStore } from '../src/store.js';
import { ca, fakeImap, fakeSmtp } from './helpers/fake-mail.js';

const adminToken = randomBytes(32).toString('hex'); // gerado a cada execução
const password = 'senha-ficticia-<&"123';

async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'dash-'));
  const store = openStore(join(dir, 'conector.db'), randomBytes(32));
  const outbox = createOutbox(store, createMail(store, { ca }), { ca });
  const server = createDashboard({ adminToken, store, outbox, check: (a, p) => checkConnection(a, p, { ca }) });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => {
    server.closeAllConnections();
    server.close();
    store.close();
  });
  const port = (server.address() as AddressInfo).port;
  const everything: string[] = [];
  let cookie = '';

  function call(path: string, form?: Record<string, string>, headers: Record<string, string> = {}) {
    const body = form && new URLSearchParams(form).toString();
    return new Promise<{ status: number; body: string; headers: Record<string, any> }>((done, fail) => {
      const req = request(
        {
          host: '127.0.0.1', port, path, method: form ? 'POST' : 'GET',
          headers: { cookie, ...(form && { 'content-type': 'application/x-www-form-urlencoded' }), ...headers },
        },
        (res) => {
          let text = '';
          res.on('data', (d) => (text += d));
          res.on('end', () => {
            everything.push(text, JSON.stringify(res.headers));
            const set = res.headers['set-cookie']?.[0];
            if (set) cookie = set.split(';')[0]!;
            done({ status: res.statusCode!, body: text, headers: res.headers });
          });
        },
      );
      req.on('error', fail);
      req.end(body);
    });
  }

  const login = async () => {
    await call('/login', { token: adminToken });
    return (await call('/')).body.match(/name="csrf" value="([^"]+)"/)![1]!;
  };
  const form = async (csrf: string, extra: Record<string, string> = {}) => {
    const imap = await fakeImap(t, password);
    const smtp = await fakeSmtp(t, password);
    return {
      imap,
      smtp,
      fields: {
        csrf, email: 'pessoa@exemplo.com', password,
        imapHost: 'localhost', imapPort: String(imap.port), imapSecurity: 'tls',
        smtpHost: 'localhost', smtpPort: String(smtp.port), smtpSecurity: 'starttls',
        ...extra,
      },
    };
  };
  return { call, login, form, store, everything, dir, resetCookie: () => (cookie = ''), cookie: () => cookie, outbox };
}

test('sem sessão: só a tela de entrada, e nada é gravado', async (t) => {
  const d = await setup(t);
  const home = await d.call('/');
  assert.match(home.body, /name="token"/);
  assert.doesNotMatch(home.body, /name="password"/);
  for (const path of ['/conta', '/testar', '/apagar']) assert.equal((await d.call(path, {})).status, 401);
});

test('chave do painel errada não entra; muitas tentativas viram 429', async (t) => {
  const d = await setup(t);
  const statuses: number[] = [];
  for (let i = 0; i < 15; i++) statuses.push((await d.call('/login', { token: 'errado' })).status);
  assert.deepEqual([statuses[0], statuses.at(-1)], [401, 429]);
  assert.equal((await d.call('/login', { token: adminToken })).status, 303);
});

test('cookie de sessão protegido e cabeçalhos de segurança', async (t) => {
  const d = await setup(t);
  const r = await d.call('/login', { token: adminToken });
  assert.match(r.headers['set-cookie'][0], /HttpOnly; SameSite=Strict/);
  const home = await d.call('/');
  assert.match(home.headers['content-security-policy'], /default-src 'none'/);
  assert.match(home.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.equal(home.headers['cache-control'], 'no-store');
  assert.equal(home.headers['referrer-policy'], 'same-origin');
  assert.equal((await d.call('/', undefined, { host: 'atacante.exemplo' })).status, 403);
  assert.equal((await d.call('/', undefined, { origin: 'https://atacante.exemplo' })).status, 403);
});

test('POST sem o código CSRF é recusado', async (t) => {
  const d = await setup(t);
  await d.login();
  const { fields } = await d.form('errado');
  assert.equal((await d.call('/conta', fields)).status, 403);
  assert.equal(d.store.get(), undefined);
});

test('cadastra, testa e a senha nunca volta em tela, resposta, log ou banco', async (t) => {
  const d = await setup(t);
  const logged: unknown[] = [];
  for (const m of ['log', 'error', 'warn', 'info', 'debug'] as const) t.mock.method(console, m, (...a: unknown[]) => logged.push(a));
  const csrf = await d.login();
  const { fields, imap } = await d.form(csrf);
  assert.equal((await d.call('/conta', fields)).status, 303);
  assert.equal(d.store.password(), password);
  assert.match((await d.call('/')).body, /pessoa@exemplo\.com/);
  assert.equal((await d.call('/testar', { csrf })).status, 303);
  assert.equal(imap.logins.length, 2);
  const seen = d.everything.join('') + JSON.stringify(logged);
  assert.ok(!seen.includes('senha-ficticia'));
  assert.ok(readdirSync(d.dir).every((f) => !readFileSync(join(d.dir, f)).includes(password)));
  assert.deepEqual(d.store.auditEntries().map((e) => [e.tool, e.result]), [['testar_conexao', 'ok'], ['cadastrar_conta', 'ok']]);
});

test('login recusado: não salva, explica e bloqueia nova tentativa imediata', async (t) => {
  const d = await setup(t);
  const csrf = await d.login();
  const { fields, imap } = await d.form(csrf, { password: 'senha-errada' });
  const first = await d.call('/conta', fields);
  assert.equal(first.status, 422);
  assert.match(first.body, /webmail/i);
  assert.ok(!first.body.includes('senha-errada'));
  const second = await d.call('/conta', fields);
  assert.equal(second.status, 429);
  assert.equal(imap.logins.length, 1);
  assert.equal(d.store.get(), undefined);
});

test('campos inválidos são recusados antes de qualquer conexão, sem injetar HTML', async (t) => {
  const d = await setup(t);
  const csrf = await d.login();
  const { fields, imap } = await d.form(csrf);
  for (const bad of [{ imapHost: '<script>x</script>' }, { imapPort: '0' }, { smtpSecurity: 'nenhuma' }, { email: 'x' }, { password: 'a\r\nb' }, { password: '' }]) {
    const r = await d.call('/conta', { ...fields, ...bad });
    assert.equal(r.status, 400, JSON.stringify(bad));
    assert.ok(!r.body.includes('<script>x'));
  }
  assert.equal(imap.logins.length, 0);
});

test('corpo grande demais é recusado', async (t) => {
  const d = await setup(t);
  assert.equal((await d.call('/login', { token: 'x'.repeat(40_000) })).status, 413);
});

test('apagar exige confirmação e destrói o cadastro', async (t) => {
  const d = await setup(t);
  const csrf = await d.login();
  const { fields } = await d.form(csrf);
  await d.call('/conta', fields);
  assert.equal((await d.call('/apagar', { csrf })).status, 400);
  assert.ok(d.store.get());
  assert.equal((await d.call('/apagar', { csrf, confirmar: 'sim' })).status, 303);
  assert.equal(d.store.password(), undefined);
});

test('falha de rede também pede uma pausa curta antes de repetir', async (t) => {
  const d = await setup(t);
  const csrf = await d.login();
  const { fields } = await d.form(csrf, { imapPort: '1' });
  assert.equal((await d.call('/conta', fields)).status, 422);
  const second = await d.call('/conta', fields);
  assert.equal(second.status, 429);
  assert.match(second.body, /Aguarde 10 segundos/);
});

test('se salvar falhar, a auditoria não diz ok', async (t) => {
  const d = await setup(t);
  const csrf = await d.login();
  const { fields } = await d.form(csrf);
  t.mock.method(d.store, 'save', () => {
    throw new Error('disco cheio');
  });
  t.mock.method(console, 'error', () => {});
  assert.equal((await d.call('/conta', fields)).status, 500);
  assert.deepEqual(d.store.auditEntries().map((e) => [e.tool, e.result]), [['cadastrar_conta', 'erro_salvar']]);
});

test('o aviso de uma sessão não aparece em outra', async (t) => {
  const d = await setup(t);
  const csrf = await d.login();
  const { fields } = await d.form(csrf);
  await d.call('/conta', fields); // o redirect ainda não foi seguido
  const first = d.cookie();
  d.resetCookie();
  await d.login();
  assert.doesNotMatch((await d.call('/')).body, /Cadastro salvo/);
  assert.match((await d.call('/', undefined, { cookie: first })).body, /Cadastro salvo/);
});

test('teste aprovado no painel libera o bloqueio deixado pelo assistente', async (t) => {
  const d = await setup(t);
  const csrf = await d.login();
  const { fields } = await d.form(csrf);
  await d.call('/conta', fields);
  d.store.setLoginBlocked(true);
  assert.equal((await d.call('/testar', { csrf })).status, 303);
  assert.equal(d.store.loginBlocked(), false);
});

test('só a recusa do IMAP bloqueia a leitura; recusa do SMTP não', async (t) => {
  const d = await setup(t);
  const csrf = await d.login();
  const { fields } = await d.form(csrf);
  await d.call('/conta', fields);
  const smtp = await fakeSmtp(t, 'outra');
  d.store.save({ ...d.store.get()!, smtpPort: smtp.port }, password);
  d.store.setLoginBlocked(true);
  await d.call('/testar', { csrf });
  assert.equal(d.store.loginBlocked(), false);
});

test('painel mostra o envio pendente e só envia com sessão, CSRF e clique', async (t) => {
  const d = await setup(t);
  const csrf = await d.login();
  const { fields, smtp } = await d.form(csrf);
  await d.call('/conta', fields);
  const id = (await d.outbox.prepare({ para: ['ana@exemplo.com'], cco: ['oculto@exemplo.com'], assunto: 'Oi <b>', texto: '\nlinha <script>' })).id;
  const page = (await d.call('/')).body;
  for (const shown of ['ana@exemplo.com', 'oculto@exemplo.com', 'Oi &#60;b&#62;', 'linha &#60;script&#62;']) assert.ok(page.includes(shown), shown);
  assert.equal((await d.call('/enviar', { id, csrf: 'errado' })).status, 403);
  const session = d.cookie();
  d.resetCookie();
  assert.equal((await d.call('/enviar', { id, csrf })).status, 401);
  assert.equal(smtp.sent.length, 0);
  assert.equal((await d.call('/enviar', { id, csrf }, { cookie: session })).status, 303);
  assert.equal(smtp.sent.length, 1);
  assert.match((await d.call('/', undefined, { cookie: session })).body, /Enviado/);
});

test('painel descarta sem enviar', async (t) => {
  const d = await setup(t);
  const csrf = await d.login();
  const { fields, smtp } = await d.form(csrf);
  await d.call('/conta', fields);
  const id = (await d.outbox.prepare({ para: ['ana@exemplo.com'], assunto: 'a', texto: 'b' })).id;
  assert.equal((await d.call('/descartar', { id, csrf })).status, 303);
  assert.equal(smtp.sent.length, 0);
  assert.equal(d.outbox.status(id)!.estado, 'descartado');
});

test('descartar o que não existe ou já foi tratado não diz que descartou', async (t) => {
  const d = await setup(t);
  const csrf = await d.login();
  await d.call('/descartar', { id: 'f'.repeat(32), csrf });
  const page = (await d.call('/')).body;
  assert.doesNotMatch(page, /Envio descartado/);
  assert.match(page, /não estava mais pendente/);
});

test('painel avisa que o envio está parado quando o login está bloqueado', async (t) => {
  const d = await setup(t);
  const csrf = await d.login();
  const { fields } = await d.form(csrf);
  await d.call('/conta', fields);
  await d.outbox.prepare({ para: ['ana@exemplo.com'], assunto: 'a', texto: 'b' });
  d.store.setLoginBlocked(true);
  assert.match((await d.call('/')).body, /senha foi recusada/i);
});

test('a expiração é mostrada no fuso de quem roda, com o nome do fuso', async (t) => {
  const { homePage } = await import('../src/pages.js');
  const original = process.env.TZ;
  t.after(() => {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  });
  process.env.TZ = 'Asia/Tokyo';
  const page = homePage({
    csrf: 'x', saved: undefined, audit: [],
    pending: [{ id: 'a', estado: 'pendente', de: 'a@b.co', para: ['c@d.co'], cc: [], cco: [], assunto: 's', texto: 't', expira_em: '2026-01-01T00:00:00.000Z' }],
  });
  // O ICU do Node 24 escreve "GMT+9"; o do 26, "+9 GMT".
  assert.match(page, /01\/01\/2026, 09:00:00 (GMT\+9|\+9 GMT)/);
});
