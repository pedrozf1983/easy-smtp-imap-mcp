import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer as createNet, type AddressInfo, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { createServer as createTls } from 'node:tls';
import { SMTPServer } from 'smtp-server';

// Certificado autoassinado, gerado na hora: nenhum arquivo de chave no repositório.
const dir = mkdtempSync(join(tmpdir(), 'fake-mail-'));
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
  '-addext', 'subjectAltName=DNS:localhost', '-keyout', join(dir, 'k.pem'), '-out', join(dir, 'c.pem')], { stdio: 'ignore' });
export const ca = readFileSync(join(dir, 'c.pem'), 'utf8');
export const key = readFileSync(join(dir, 'k.pem'), 'utf8');

export interface Fake {
  port: number;
  /** Tudo o que o cliente enviou em tentativas de login. */
  logins: string[];
  /** Conexões ainda abertas (só IMAP). */
  open: () => number;
  /** Comandos recebidos (só IMAP). */
  commands: string[];
  /** Mensagens aceitas (só SMTP). */
  sent: { from: string; to: string[]; raw: string }[];
  /** Roda quando o SMTP recebe a mensagem, antes de responder. */
  onMessage?: () => void;
}

async function listen(t: TestContext, server: Server, sockets: Set<Socket>) {
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => {
    sockets.forEach((s) => s.destroy());
    server.close();
  });
  return (server.address() as AddressInfo).port;
}

/** IMAP mínimo: só o necessário para entrar e sair. `plain` não oferece STARTTLS. */
export async function fakeImap(t: TestContext, password: string, mode: 'tls' | 'plain' = 'tls'): Promise<Fake> {
  const logins: string[] = [];
  const sockets = new Set<Socket>();
  const commands: string[] = [];
  const open = new Set<Socket>();
  const serve = (socket: Socket) => {
    sockets.add(socket);
    open.add(socket);
    socket.on('close', () => open.delete(socket));
    socket.on('error', () => {});
    socket.write('* OK [CAPABILITY IMAP4rev1] pronto\r\n');
    let buffer = '';
    socket.on('data', (data) => {
      buffer += data;
      let end;
      while ((end = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const [tag, command = ''] = line.split(' ');
        const name = command.toUpperCase();
        commands.push(name);
        if (name === 'CAPABILITY') socket.write(`* CAPABILITY IMAP4rev1\r\n${tag} OK\r\n`);
        else if (name === 'LOGIN' || name === 'AUTHENTICATE') {
          logins.push(line);
          // Desfaz o escape de string entre aspas do IMAP.
          socket.write(line.replace(/\\(["\\])/g, '$1').includes(password) ? `${tag} OK\r\n` : `${tag} NO [AUTHENTICATIONFAILED] credenciais\r\n`);
        } else if (name === 'LOGOUT') socket.end(`* BYE\r\n${tag} OK\r\n`);
        else socket.write(`${tag} BAD\r\n`);
      }
    });
  };
  const server = mode === 'tls' ? createTls({ key, cert: ca }, serve) : createNet(serve);
  return { port: await listen(t, server, sockets), logins, commands, open: () => open.size, sent: [] };
}

/** `data`: o que o servidor faz ao receber a mensagem. */
export async function fakeSmtp(t: TestContext, password: string, mode: 'tls' | 'starttls' | 'plain' = 'starttls', data: 'ok' | 'refuse' | 'drop' = 'ok'): Promise<Fake> {
  const logins: string[] = [];
  const sent: Fake['sent'] = [];
  const fake: Fake = { port: 0, logins, commands: [], open: () => 0, sent };
  const smtp = new SMTPServer({
    key,
    cert: ca,
    secure: mode === 'tls',
    disabledCommands: mode === 'plain' ? ['STARTTLS'] : [],
    allowInsecureAuth: mode === 'plain',
    logger: false,
    onRcptTo(address, _session, done) {
      if (address.address.startsWith('recusado')) done(Object.assign(new Error('nao'), { responseCode: 550 }));
      else done();
    },
    onData(stream, session, done) {
      let raw = '';
      stream.on('data', (chunk) => (raw += chunk));
      stream.on('end', () => {
        fake.onMessage?.();
        sent.push({
          from: session.envelope.mailFrom ? session.envelope.mailFrom.address : '',
          to: session.envelope.rcptTo.map((r) => r.address),
          raw,
        });
        if (data === 'refuse') done(Object.assign(new Error('nao'), { responseCode: 554 }));
        else if (data === 'drop') for (const c of (smtp as any).connections) c._socket.destroy();
        else done();
      });
    },
    onAuth(auth, _session, done) {
      logins.push(`${auth.username} ${auth.password}`);
      if (auth.password === password) done(null, { user: auth.username });
      else done(new Error('senha invalida'));
    },
  });
  smtp.on('error', () => {});
  await new Promise<void>((done) => smtp.listen(0, '127.0.0.1', done));
  t.after(() => new Promise<void>((done) => smtp.close(() => done())));
  Object.assign(fake, { port: (smtp.server.address() as AddressInfo).port });
  return fake;
}
