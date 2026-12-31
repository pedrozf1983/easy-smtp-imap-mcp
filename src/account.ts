import type { Account, Security } from './store.js';

/** Valida o formulário. Devolve `undefined` se qualquer campo for inválido. */
export function parseAccount(form: URLSearchParams): { account: Account; password: string } | undefined {
  const text = (name: string) => (form.get(name) ?? '').trim();
  const host = (name: string) => (/^[a-z0-9.-]{1,253}$/i.test(text(name)) ? text(name).toLowerCase() : undefined);
  const port = (name: string) => {
    const n = /^\d{1,5}$/.test(text(name)) ? Number(text(name)) : 0;
    return n >= 1 && n <= 65535 ? n : undefined;
  };
  const security = (name: string): Security | undefined => {
    const v = text(name);
    return v === 'tls' || v === 'starttls' ? v : undefined;
  };

  const email = text('email');
  const password = form.get('password') ?? '';
  const imapHost = host('imapHost');
  const imapPort = port('imapPort');
  const imapSecurity = security('imapSecurity');
  const smtpHost = host('smtpHost');
  const smtpPort = port('smtpPort');
  const smtpSecurity = security('smtpSecurity');

  if (!/^[^\s@<>]{1,64}@[^\s@<>]{1,190}$/.test(email)) return undefined;
  if (!password || password.length > 256 || /[\r\n\0]/.test(password)) return undefined;
  if (!imapHost || !imapPort || !imapSecurity || !smtpHost || !smtpPort || !smtpSecurity) return undefined;
  return { account: { email, imapHost, imapPort, imapSecurity, smtpHost, smtpPort, smtpSecurity }, password };
}
