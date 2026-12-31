import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { hostHeaderValidation, originValidation } from '@modelcontextprotocol/node';
import { parseAccount } from './account.js';
import { failureLimiter, sameSecret } from './auth.js';
import type { CheckResult } from './check.js';
import type { Outbox } from './outbox.js';
import { homePage, layout, loginPage } from './pages.js';
import type { Account, Store } from './store.js';

const SESSION_MS = 60 * 60_000;
const PAUSE_SECONDS = { login: 30, other: 10 };
const MAX_BODY = 16_384;
const LOCAL = ['localhost', '127.0.0.1', '[::1]'];
const HEADERS = {
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'cache-control': 'no-store',
  'referrer-policy': 'same-origin', // "no-referrer" faria o navegador mandar Origin: null nos formulários
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
};

interface Deps {
  adminToken: string;
  store: Store;
  check: (account: Account, password: string) => Promise<CheckResult>;
  outbox?: Outbox;
}

async function readForm(req: IncomingMessage): Promise<URLSearchParams | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size <= MAX_BODY) chunks.push(chunk as Buffer);
  }
  return size > MAX_BODY ? undefined : new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}

const send = (res: ServerResponse, status: number, html: string) =>
  void res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' }).end(html);
const redirect = (res: ServerResponse, to: string) => void res.writeHead(303, { location: to }).end();

/** Painel do dono. Servidor separado do MCP, para nunca passar pelo proxy público. */
export function createDashboard({ adminToken, store, check, outbox }: Deps): Server {
  const validHost = hostHeaderValidation(LOCAL);
  const validOrigin = originValidation(LOCAL);
  const sessions = new Map<string, { csrf: string; expires: number; flash?: string }>();
  const failures = failureLimiter();
  let blockedUntil = 0;
  let busy = false;

  const session = (req: IncomingMessage) => {
    const id = /(?:^|;\s*)sessao=([a-f0-9]{64})/.exec(req.headers.cookie ?? '')?.[1];
    const found = id ? sessions.get(id) : undefined;
    return found && found.expires > Date.now() ? found : undefined;
  };

  const page = (csrf: string, message?: string) =>
    homePage({ csrf, saved: store.get(), audit: store.auditEntries(), pending: outbox?.list() ?? [], blocked: store.loginBlocked(), message });

  /** Uma tentativa por vez e pausa após qualquer falha (maior se a senha foi recusada). */
  async function tryLogin(account: Account, password: string): Promise<CheckResult | 'aguarde'> {
    if (busy || Date.now() < blockedUntil) return 'aguarde';
    busy = true;
    try {
      const result = await check(account, password);
      if (!result.ok) blockedUntil = Date.now() + PAUSE_SECONDS[result.reason === 'login' ? 'login' : 'other'] * 1000;
      return result;
    } finally {
      busy = false;
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const path = (req.url ?? '').split('?')[0];
    const current = session(req);

    if (req.method === 'GET') {
      if (path !== '/') return send(res, 404, layout(''));
      if (!current) return send(res, 200, loginPage());
      const message = current.flash;
      current.flash = undefined;
      return send(res, 200, page(current.csrf, message));
    }
    if (req.method !== 'POST') return send(res, 405, layout(''));

    const form = await readForm(req);
    if (!form) return send(res, 413, layout('', 'Formulário grande demais.'));

    if (path === '/login') {
      if (!sameSecret(form.get('token') ?? '', adminToken)) {
        return send(res, failures.fail() ? 429 : 401, loginPage('Chave incorreta.'));
      }
      for (const [id, s] of sessions) if (s.expires <= Date.now()) sessions.delete(id);
      const id = randomBytes(32).toString('hex');
      sessions.set(id, { csrf: randomBytes(32).toString('hex'), expires: Date.now() + SESSION_MS });
      res.setHeader('set-cookie', `sessao=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}`);
      return redirect(res, '/');
    }

    if (!current) return send(res, 401, loginPage('Entre novamente.'));
    if (!sameSecret(form.get('csrf') ?? '', current.csrf)) return send(res, 403, layout('', 'Pedido recusado. Recarregue a página.'));
    const wait = () => {
      const seconds = Math.max(1, Math.ceil((blockedUntil - Date.now()) / 1000));
      send(res, 429, page(current.csrf, `Aguarde ${seconds} segundos antes de tentar de novo, para o provedor não bloquear a sua conta.`));
    };

    // Só aqui um e-mail é enviado: com sessão do dono, CSRF e clique.
    if (outbox && (path === '/enviar' || path === '/descartar')) {
      const id = form.get('id') ?? '';
      if (path === '/descartar') {
        current.flash = outbox.discard(id) ? 'Envio descartado.' : 'Esse envio não estava mais pendente. Nada foi alterado.';
      } else current.flash = (await outbox.approve(id)).mensagem;
      return redirect(res, '/');
    }

    if (path === '/conta') {
      const parsed = parseAccount(form);
      if (!parsed) return send(res, 400, page(current.csrf, 'Há um campo inválido. Confira endereço, senha, servidores e portas.'));
      const result = await tryLogin(parsed.account, parsed.password);
      if (result === 'aguarde') return wait();
      if (!result.ok) {
        store.audit('cadastrar_conta', `erro_${result.reason}`);
        return send(res, 422, page(current.csrf, result.message));
      }
      try {
        store.save(parsed.account, parsed.password);
      } catch (error) {
        store.audit('cadastrar_conta', 'erro_salvar');
        throw error;
      }
      store.audit('cadastrar_conta', 'ok');
      current.flash = `Cadastro salvo. ${result.message}`;
      return redirect(res, '/');
    }

    if (path === '/testar') {
      const account = store.get();
      if (!account) return send(res, 400, page(current.csrf, 'Não há caixa cadastrada.'));
      let password: string;
      try {
        password = store.password()!;
      } catch {
        return send(res, 422, page(current.csrf, 'Não foi possível decifrar a senha guardada (a MASTER_KEY mudou?). Apague o cadastro e faça de novo.'));
      }
      const result = await tryLogin(account, password);
      if (result === 'aguarde') return wait();
      store.audit('testar_conexao', result.ok ? 'ok' : `erro_${result.reason}`);
      // Só o IMAP decide o bloqueio da leitura; chegar ao SMTP prova que o IMAP aceitou a senha.
      if (result.ok || result.service === 'smtp') store.setLoginBlocked(false);
      else if (result.reason === 'login') store.setLoginBlocked(true);
      current.flash = result.message;
      return redirect(res, '/');
    }

    if (path === '/apagar') {
      if (form.get('confirmar') !== 'sim') return send(res, 400, page(current.csrf, 'Marque a caixa de confirmação para apagar.'));
      store.remove();
      store.audit('apagar_cadastro', 'ok');
      current.flash = 'Cadastro e senha apagados.';
      return redirect(res, '/');
    }
    return send(res, 404, layout(''));
  }

  const server = createServer((req, res) => {
    if (!validHost(req, res) || !validOrigin(req, res)) return;
    for (const [name, value] of Object.entries(HEADERS)) res.setHeader(name, value);
    handle(req, res).catch((error: Error) => {
      // Só o nome do erro: a mensagem poderia carregar dados do formulário.
      console.error(`Erro no painel: ${error.name}`);
      if (!res.headersSent) send(res, 500, layout('', 'Erro interno.'));
    });
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  return server;
}
