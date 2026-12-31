import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import nodemailer from 'nodemailer';
import MailComposer from 'nodemailer/lib/mail-composer';
import { explain, smtpOptions } from './check.js';
import type { Mail } from './mail.js';
import { MailError } from './mail-error.js';
import type { Account, Store } from './store.js';
import { HIDDEN } from './text.js';

const TTL_MS = 30 * 60_000;
const MAX_PENDING = 10;
const SMTP_PAUSE_MS = 30_000;

export interface SendInput {
  para: string[];
  cc?: string[];
  cco?: string[];
  assunto?: string;
  texto: string;
  responder_a?: { pasta: string; uid: number; validade: string };
}

/** O que fica gravado, cifrado. É exatamente daqui que o painel mostra e que sai a mensagem. */
interface Content {
  de: string;
  para: string[];
  cc: string[];
  cco: string[];
  assunto: string;
  texto?: string;
  resposta?: { a: string; assunto: string; messageId?: string; references: string[] };
  /** Destinatários que o servidor recusou num envio aceito para os demais. */
  recusados?: string[];
}

export type State = 'pendente' | 'enviando' | 'enviado' | 'enviado_sem_copia' | 'descartado' | 'expirado' | 'falhou' | 'incerto';

export type Pending = Content & { id: string; estado: State; expira_em: string };

export interface SendResult {
  estado: State;
  mensagem: string;
  recusados?: string[];
}

export type Outbox = ReturnType<typeof createOutbox>;

/** `ca` e `ttlMs` existem para os testes. */
export function createOutbox(store: Store, mail: Mail, options: { ca?: string; ttlMs?: number } = {}) {
  let blockedUntil = 0;
  let busy = false;

  const audit = (tool: string, result: string) => {
    try {
      store.audit(tool, result);
    } catch (error) {
      console.error(`Falha ao auditar ${tool}: ${(error as Error).name}`);
    }
  };

  function sweep() {
    for (const row of store.pendingRows()) {
      if (row.state === 'pendente' && row.expires <= Date.now()) {
        store.closePending(row.id, 'expirado');
        audit('expirar', 'ok');
      }
    }
  }

  // Ao ligar: o que estava no meio de um envio pode ter saído, então nunca reenviar.
  for (const row of store.pendingRows()) if (row.state === 'enviando') store.closePending(row.id, 'incerto');
  sweep();

  function get(id: string): Pending | undefined {
    sweep();
    const row = store.pendingRows().find((r) => r.id === id);
    const content = row && store.pendingContent(id);
    return content ? { ...(JSON.parse(content) as Content), id, estado: row!.state as State, expira_em: new Date(row!.expires).toISOString() } : undefined;
  }

  async function prepare(input: SendInput): Promise<Pending> {
    sweep();
    const revision = store.revision();
    const account = store.get();
    if (!account) throw new MailError('sem_conta');
    const checkLimit = () => {
      if (store.pendingRows().filter((r) => r.state === 'pendente').length >= MAX_PENDING) throw new MailError('muitas_pendencias');
    };
    checkLimit();

    let assunto = input.assunto;
    let resposta: Content['resposta'];
    if (input.responder_a) {
      const original = await mail.replyInfo(input.responder_a);
      // O assunto original é de terceiros: sem caracteres escondidos.
      const clean = [...original.assunto].map((c) => (HIDDEN.test(c) || c === '\n' || c === '\t' ? ' ' : c)).join('').slice(0, 290);
      assunto ??= /^re:/i.test(clean) ? clean : `Re: ${clean}`;
      resposta = { a: original.de, assunto: clean, messageId: original.messageId, references: original.references };
    }
    if (!assunto) throw new MailError('sem_assunto');

    // Cada endereço entra uma vez, no primeiro campo em que aparece.
    const seen = new Set<string>();
    const unique = (list: string[] = []) => list.filter((a) => !seen.has(a.toLowerCase()) && seen.add(a.toLowerCase()));
    const content: Content = {
      de: account.email,
      para: unique(input.para),
      cc: unique(input.cc),
      cco: unique(input.cco),
      assunto,
      texto: input.texto,
      resposta,
    };
    // Conferido de novo sem `await` até gravar: preparos simultâneos não passam do teto.
    checkLimit();
    if (store.revision() !== revision) throw new MailError('caixa_mudou');
    const id = randomBytes(16).toString('hex');
    store.addPending(id, Date.now() + (options.ttlMs ?? TTL_MS), JSON.stringify(content));
    return get(id) ?? { ...content, id, estado: 'expirado', expira_em: new Date().toISOString() };
  }

  async function deliver(account: Account, password: string, content: Content, revision: number): Promise<SendResult> {
    const envelope = { from: content.de, to: [...content.para, ...content.cc, ...content.cco] };
    const message = {
      from: content.de,
      to: content.para,
      cc: content.cc,
      bcc: content.cco,
      subject: content.assunto,
      text: content.texto,
      inReplyTo: content.resposta?.messageId,
      references: [...(content.resposta?.references ?? []), content.resposta?.messageId ?? ''].filter(Boolean),
      messageId: `<${randomBytes(16).toString('hex')}@${content.de.split('@')[1]}>`,
      date: new Date(),
    };
    const build = (keepBcc: boolean) => {
      const node = new MailComposer(message).compile();
      node.keepBcc = keepBcc;
      return node.build();
    };
    const raw = await build(false);

    // Saber se o corpo chegou a ser entregue ao transporte separa "não saiu" de "não sei".
    let started = false;
    const body = new Readable({
      read() {
        started = true;
        this.push(raw);
        this.push(null);
      },
    });
    const transport = nodemailer.createTransport(smtpOptions(account, password, options.ca));
    let rejected: string[];
    try {
      const info = await transport.sendMail({ envelope, raw: body });
      rejected = (info.rejected ?? []).map(String);
    } catch (error) {
      const e = error as { code?: string; responseCode?: number };
      if (e.code === 'EAUTH') {
        blockedUntil = Date.now() + SMTP_PAUSE_MS;
        return { estado: 'falhou', mensagem: explain('SMTP (enviar)', error).message };
      }
      if (e.code === 'EENVELOPE' || e.responseCode) return { estado: 'falhou', mensagem: 'O servidor recusou a mensagem ou os destinatários. Nada foi enviado.' };
      if (!started) return { estado: 'falhou', mensagem: `${explain('SMTP (enviar)', error).message} Nada foi enviado.` };
      return { estado: 'incerto', mensagem: 'A conexão caiu durante o envio e não dá para saber se saiu. Confira a pasta de enviados antes de preparar de novo.' };
    } finally {
      transport.close();
    }

    const partial = rejected.length ? ` Atenção: o servidor recusou ${rejected.join(', ')}.` : '';
    const refused = rejected.length ? { recusados: rejected } : {};
    try {
      await mail.saveSent(await build(true), revision);
    } catch {
      return { estado: 'enviado_sem_copia', mensagem: `Enviado, mas a cópia não foi guardada na pasta de enviados. Não envie de novo.${partial}`, ...refused };
    }
    return { estado: 'enviado', mensagem: `Enviado.${partial}`, ...refused };
  }

  async function approve(id: string): Promise<SendResult> {
    const pending = get(id);
    if (!pending) return { estado: 'descartado', mensagem: 'Envio não encontrado.' };
    if (pending.estado !== 'pendente') return { estado: pending.estado, mensagem: `Esse envio já foi tratado (${pending.estado}). Nada foi enviado agora.` };
    if (store.loginBlocked()) {
      return { estado: 'pendente', mensagem: 'A senha foi recusada pelo provedor. Clique em Testar conexão antes de enviar. O envio continua pendente.' };
    }
    if (busy || Date.now() < blockedUntil) return { estado: 'pendente', mensagem: 'Aguarde alguns segundos antes de enviar. O envio continua pendente.' };

    const account = store.get();
    const revision = store.revision();
    let password: string;
    try {
      password = store.password()!;
    } catch {
      return { estado: 'pendente', mensagem: 'Não foi possível decifrar a senha guardada. Cadastre a caixa de novo.' };
    }
    if (!account || account.email !== pending.de) {
      store.closePending(id, 'descartado');
      return { estado: 'descartado', mensagem: 'A caixa cadastrada mudou. O envio foi descartado.' };
    }

    if (!store.claimPending(id)) {
      const estado = get(id)?.estado ?? 'descartado';
      return { estado, mensagem: `Esse envio não está mais disponível (${estado}). Nada foi enviado agora.` };
    }
    // Registra a intenção antes; se nem isso der, não envia e o envio volta a ficar pendente.
    try {
      store.audit('enviar', 'iniciado');
    } catch (error) {
      store.releasePending(id);
      throw error;
    }
    busy = true;
    try {
      const result = await deliver(account, password, pending, revision);
      store.closePending(id, result.estado, result.recusados && { recusados: result.recusados });
      audit('enviar', result.estado === 'enviado' ? 'ok' : result.estado === 'enviado_sem_copia' ? 'ok_sem_copia' : `erro_${result.estado}`);
      return result;
    } finally {
      busy = false;
    }
  }

  function discard(id: string): boolean {
    if (get(id)?.estado !== 'pendente') return false;
    store.closePending(id, 'descartado');
    audit('descartar', 'ok');
    return true;
  }

  return {
    prepare,
    approve,
    discard,
    status: get,
    list(): Pending[] {
      sweep();
      return store.pendingRows().filter((r) => r.state === 'pendente').map((r) => get(r.id)!);
    },
  };
}
