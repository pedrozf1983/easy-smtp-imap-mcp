import { ImapFlow } from 'imapflow';
import nodemailer from 'nodemailer';
import type { Account } from './store.js';

export type CheckResult =
  | { ok: true; reason?: undefined; message: string }
  | { ok: false; reason: 'login' | 'tls' | 'network'; service?: 'imap' | 'smtp'; message: string };

const TIMEOUT = 15_000;

/** A mensagem é sempre nossa: o texto do servidor ou da biblioteca nunca é repassado. */
export function explain(service: 'IMAP (receber)' | 'SMTP (enviar)', error: unknown): CheckResult {
  const e = error as { authenticationFailed?: boolean; code?: string; message?: string };
  if (e.authenticationFailed || e.code === 'EAUTH') {
    return {
      ok: false,
      reason: 'login',
      message: `O servidor ${service} recusou o endereço ou a senha. Confira os dois e veja no webmail se o acesso por IMAP/SMTP está ativado (no UOL Mail é uma opção nas configurações). Não vamos tentar de novo sozinhos.`,
    };
  }
  if (/cert|self.signed|starttls|ETLS/i.test(`${e.code} ${e.message}`)) {
    return {
      ok: false,
      reason: 'tls',
      message: `Não foi possível abrir uma conexão segura com o servidor ${service}: certificado não confiável ou sem STARTTLS. A senha não foi enviada.`,
    };
  }
  return {
    ok: false,
    reason: 'network',
    message: `Não foi possível falar com o servidor ${service}. Confira o endereço e a porta, o tipo de segurança e a sua internet.`,
  };
}

const tlsOptions = (ca?: string) => ({ rejectUnauthorized: true, ...(ca && { ca }) });

/** Conexão IMAP sempre cifrada, com certificado verificado e sem log. */
export function imapOptions(account: Account, password: string, ca?: string) {
  return {
    host: account.imapHost,
    port: account.imapPort,
    secure: account.imapSecurity === 'tls',
    ...(account.imapSecurity === 'starttls' && { doSTARTTLS: true }),
    auth: { user: account.email, pass: password },
    tls: tlsOptions(ca),
    logger: false as const,
    connectionTimeout: TIMEOUT,
    greetingTimeout: TIMEOUT,
    socketTimeout: TIMEOUT,
  };
}

export function smtpOptions(account: Account, password: string, ca?: string) {
  return {
    host: account.smtpHost,
    port: account.smtpPort,
    secure: account.smtpSecurity === 'tls',
    requireTLS: account.smtpSecurity === 'starttls',
    auth: { user: account.email, pass: password },
    tls: tlsOptions(ca),
    logger: false as const,
    connectionTimeout: TIMEOUT,
    greetingTimeout: TIMEOUT,
    socketTimeout: TIMEOUT,
  };
}

/** Uma única tentativa em cada servidor. `ca` existe para os testes com servidor falso. */
export async function checkConnection(account: Account, password: string, options: { ca?: string } = {}): Promise<CheckResult> {

  const imap = new ImapFlow({ ...imapOptions(account, password, options.ca), verifyOnly: true }); // faz LOGOUT sozinho; coberto em test/check.test.ts
  imap.on('error', () => {});
  try {
    await imap.connect();
  } catch (error) {
    imap.close();
    return { ...explain('IMAP (receber)', error), service: 'imap' } as CheckResult;
  }

  const smtp = nodemailer.createTransport(smtpOptions(account, password, options.ca));
  try {
    await smtp.verify();
  } catch (error) {
    return { ...explain('SMTP (enviar)', error), service: 'smtp' } as CheckResult;
  } finally {
    smtp.close();
  }
  return { ok: true, message: 'Conexão IMAP e SMTP funcionando.' };
}
