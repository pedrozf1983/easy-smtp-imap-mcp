import type { Pending } from './outbox.js';
import type { Account } from './store.js';

const escape = (s: unknown) =>
  String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const UOL = {
  email: '',
  imapHost: 'imap.uol.com.br', imapPort: 993, imapSecurity: 'tls',
  smtpHost: 'smtps.uol.com.br', smtpPort: 587, smtpSecurity: 'starttls',
} satisfies Account;

export function layout(body: string, message?: string): string {
  return `<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Conector de e-mail</title>
<style>body{font:16px system-ui;max-width:34rem;margin:2rem auto;padding:0 1rem}label{display:block;margin:.6rem 0}
input,select{display:block;width:100%;padding:.4rem;box-sizing:border-box}input[type=checkbox]{display:inline;width:auto}
button{padding:.5rem 1rem;margin-top:.5rem}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#f3f4f6;padding:.6rem}section{margin-bottom:1rem}.aviso{border:2px solid #b45309;padding:.6rem}</style>
<h1>Conector de e-mail</h1>${message ? `<p class="aviso">${escape(message)}</p>` : ''}${body}</html>`;
}

export const loginPage = (message?: string) =>
  layout(`<form method="post" action="/login"><label>Chave do painel (ADMIN_TOKEN, no seu .env)
<input type="password" name="token" required autocomplete="current-password"></label><button>Entrar</button></form>`, message);

const input = (label: string, name: keyof Account, value: unknown) =>
  `<label>${label}<input name="${name}" value="${escape(value)}" required></label>`;

const security = (name: keyof Account, value: string) =>
  `<label>Segurança<select name="${name}">${[['tls', 'TLS direto'], ['starttls', 'STARTTLS']]
    .map(([v, l]) => `<option value="${v}"${v === value ? ' selected' : ''}>${l}</option>`)
    .join('')}</select></label>`;

function pendingSection(pending: Pending[], hidden: string, blocked: boolean): string {
  if (!pending.length) return '';
  const row = (label: string, value: string) => (value ? `<p><strong>${label}:</strong> ${escape(value)}</p>` : '');
  return `<h2>Envios aguardando a sua aprovação (${pending.length})</h2>${
    blocked ? '<p class="aviso"><strong>Envio parado:</strong> a senha foi recusada pelo provedor. Clique em Testar conexão antes de enviar.</p>' : ''
  }${pending
    .map(
      (p) => `<section class="aviso">${row('De', p.de)}${row('Para', p.para.join(', '))}${row('Cc', p.cc.join(', '))}${row('Cco (oculta)', p.cco.join(', '))}
${row('Assunto', p.assunto)}${row('Resposta ao e-mail de', p.resposta ? `${p.resposta.a} — ${p.resposta.assunto}` : '')}
<pre>
${escape(p.texto ?? '')}</pre>${row('Expira em', new Date(p.expira_em).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'long' }))}
<form method="post" action="/enviar">${hidden}<input type="hidden" name="id" value="${escape(p.id)}"><button>Enviar este e-mail</button></form>
<form method="post" action="/descartar">${hidden}<input type="hidden" name="id" value="${escape(p.id)}"><button>Descartar</button></form></section>`,
    )
    .join('')}`;
}

export function homePage(options: {
  csrf: string;
  saved: Account | undefined;
  audit: { at: string; tool: string; result: string }[];
  pending: Pending[];
  blocked?: boolean;
  message?: string;
}): string {
  const { csrf, saved, audit, pending, blocked = false, message } = options;
  const a = saved ?? UOL;
  const hidden = `<input type="hidden" name="csrf" value="${escape(csrf)}">`;
  const current = saved
    ? `<p>Caixa cadastrada: <strong>${escape(saved.email)}</strong> (senha guardada cifrada; não é possível vê-la).</p>
<form method="post" action="/testar">${hidden}<button>Testar conexão</button></form>
<form method="post" action="/apagar">${hidden}<label><input type="checkbox" name="confirmar" value="sim"> Quero apagar o cadastro e a senha guardada</label><button>Apagar cadastro</button></form>
<h2>Trocar o cadastro</h2>`
    : '<h2>Cadastrar caixa</h2>';
  return layout(`${pendingSection(pending, hidden, blocked)}${current}<form method="post" action="/conta">${hidden}
${input('Endereço de e-mail', 'email', a.email)}
<label>Senha da caixa<input type="password" name="password" required autocomplete="off"></label>
${input('Servidor IMAP', 'imapHost', a.imapHost)}${input('Porta IMAP', 'imapPort', a.imapPort)}${security('imapSecurity', a.imapSecurity)}
${input('Servidor SMTP', 'smtpHost', a.smtpHost)}${input('Porta SMTP', 'smtpPort', a.smtpPort)}${security('smtpSecurity', a.smtpSecurity)}
<button>Testar e salvar</button></form>
<h2>Últimas ações</h2><ul>${audit.map((e) => `<li>${escape(e.at)} — ${escape(e.tool)}: ${escape(e.result)}</li>`).join('')}</ul>`, message);
}
