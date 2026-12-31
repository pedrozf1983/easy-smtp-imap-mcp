import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { loadConfig } from '../../src/config.js';
import { createHttpServer } from '../../src/http.js';
import { createMail } from '../../src/mail.js';
import { createOutbox } from '../../src/outbox.js';
import { openStore } from '../../src/store.js';
import { ca, fakeSmtp } from './fake-mail.js';
import { fakeMailbox, password, user, type MailboxOptions } from './mailbox.js';

const token = randomBytes(32).toString('hex');

export async function setup(t: TestContext, options: MailboxOptions & { register?: boolean; smtpPassword?: string; smtpData?: 'ok' | 'refuse' | 'drop'; ttlMs?: number } = {}) {
  const imap = await fakeMailbox(t, options);
  const smtp = await fakeSmtp(t, options.smtpPassword ?? password, 'starttls', options.smtpData);
  const dbPath = join(mkdtempSync(join(tmpdir(), 'tools-')), 'db');
  const store = openStore(dbPath, randomBytes(32));
  if (options.register !== false) {
    store.save({ email: user, imapHost: 'localhost', imapPort: imap.port, imapSecurity: 'tls', smtpHost: 'localhost', smtpPort: smtp.port, smtpSecurity: 'starttls' }, password);
  }
  const mail = createMail(store, { ca });
  const outbox = createOutbox(store, mail, { ca, ttlMs: options.ttlMs });
  const server = createHttpServer(loadConfig({ MCP_TOKEN: token }), mail, outbox);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const client = new Client({ name: 'teste', version: '0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  t.after(async () => {
    await client.close();
    server.closeAllConnections();
    server.close();
    store.close();
  });
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: any[] };
    const text = result.content.find((c) => c.type === 'text')?.text ?? '';
    return { error: !!result.isError, text, data: !result.isError && text ? JSON.parse(text) : undefined, content: result.content };
  };
  const uidOf = async (assunto: string) => (await call('buscar_emails', { assunto })).data.emails[0].uid as number;
  return { client, call, uidOf, imap, store, smtp, outbox, mail, dbPath };
}

