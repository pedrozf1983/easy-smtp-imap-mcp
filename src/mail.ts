import { ImapFlow, type MessageAddressObject, type MessageStructureObject, type SearchObject } from 'imapflow';
import { explain, imapOptions } from './check.js';
import { htmlToText } from './html.js';
import { MailError } from './mail-error.js';
import { archive, byName, mark, move, openFolder, replyInfo, saveDraft, saveSent, trash, type Draft, type Ref } from './organize.js';
import type { Store } from './store.js';

export const TEXT_PAGE = 20_000;
const MAX_TEXT_BYTES = 2_000_000;
const MAX_ATTACHMENT_BYTES = 5_000_000;
const DEADLINE_MS = 60_000;

export { MailError };

const iso = (value: unknown): string | undefined => {
  const date = new Date(value as string);
  return value && !Number.isNaN(date.getTime()) ? date.toISOString() : undefined;
};

/** O nome vem do remetente: sem separadores de pasta, controles ou ponto no começo. */
export const safeName = (name: string) =>
  name.toWellFormed().replace(/[\/\\\x00-\x1f\x7f]/g, '_').replace(/^\.+/, '').slice(0, 200) || 'anexo';

/** Junta o fluxo e para no teto, mesmo que o servidor ignore o limite pedido. */
export async function collect(content: AsyncIterable<unknown>, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of content) {
    chunks.push(chunk as Buffer);
    total += (chunk as Buffer).length;
    if (total >= maxBytes) break; // sair do laço destrói o fluxo
  }
  return Buffer.concat(chunks).subarray(0, maxBytes);
}

export interface Search {
  pasta: string;
  remetente?: string;
  assunto?: string;
  texto?: string;
  desde?: string;
  ate?: string;
  pagina: number;
  por_pagina: number;
}

const address = (list?: MessageAddressObject[]) =>
  (list ?? []).map((a) => (a.name ? `${a.name} <${a.address ?? ''}>` : (a.address ?? ''))).join(', ');

function leaves(node: MessageStructureObject): MessageStructureObject[] {
  // Um e-mail anexado (message/rfc822) conta como um anexo só.
  return node.childNodes && node.type !== 'message/rfc822' ? node.childNodes.flatMap(leaves) : [node];
}

function parts(structure: MessageStructureObject) {
  const all = leaves(structure).map((node) => ({
    parte: node.part ?? '1',
    tipo: /^[\w.+-]+\/[\w.+-]+$/.test(node.type) ? node.type : 'application/octet-stream',
    nome: node.dispositionParameters?.filename ?? node.parameters?.name,
    disposition: node.disposition,
    base64: node.encoding?.toLowerCase() === 'base64',
    tamanho: node.encoding?.toLowerCase() === 'base64' ? Math.floor(((node.size ?? 0) * 3) / 4) : (node.size ?? 0),
  }));
  const body = (tipo: string) => all.find((p) => p.tipo === tipo && p.disposition !== 'attachment' && !p.nome);
  const text = body('text/plain') ?? body('text/html');
  const attachments = all.filter((p) => p.disposition === 'attachment' || p.nome || !['text/plain', 'text/html'].includes(p.tipo));
  return { text, attachments };
}

async function download(client: ImapFlow, uid: number, part: string, maxBytes: number): Promise<Buffer> {
  const { content } = await client.download(String(uid), part, { uid: true, maxBytes });
  if (!content) throw new MailError('nao_encontrado');
  return collect(content, maxBytes);
}

const validity = (client: ImapFlow) => (client.mailbox ? String(client.mailbox.uidValidity) : '');

async function message(client: ImapFlow, folder: string, uid: number) {
  await openFolder(client, folder, true);
  const found = await client.fetchOne(String(uid), { uid: true, envelope: true, bodyStructure: true }, { uid: true });
  if (!found || !found.bodyStructure) throw new MailError('nao_encontrado');
  return { validade: validity(client), envelope: found.envelope, ...parts(found.bodyStructure) };
}

export type Mail = ReturnType<typeof createMail>;

/** `ca` existe para os testes com servidor falso. */
export function createMail(store: Store, options: { ca?: string; deadlineMs?: number; queueMs?: number } = {}) {
  let queue: Promise<unknown> = Promise.resolve();

  async function connect<T>(revision: number, work: (client: ImapFlow, email: string) => Promise<T>): Promise<T> {
    // Conferido sem `await` até ler o cadastro: a ação nunca pega uma caixa trocada.
    if (store.revision() !== revision) throw new MailError('caixa_mudou');
    const account = store.get();
    if (!account) throw new MailError('sem_conta');
    if (store.loginBlocked()) throw new MailError('bloqueado');
    let password: string;
    try {
      password = store.password()!;
    } catch {
      throw new MailError('segredo');
    }

    const client = new ImapFlow(imapOptions(account, password, options.ca));
    client.on('error', () => {});
    // Prazo total da chamada: o timeout de inatividade não basta para quem pinga dados aos poucos.
    let expired = false;
    const timer = setTimeout(() => {
      expired = true;
      client.close();
    }, options.deadlineMs ?? DEADLINE_MS);
    let authenticated = false;
    try {
      try {
        await client.connect();
        authenticated = true;
      } catch (error) {
        if (expired) throw new MailError('demorou');
        const result = explain('IMAP (receber)', error);
        // A recusa da caixa antiga não pode bloquear a nova.
        if (result.reason === 'login' && store.revision() === revision) store.setLoginBlocked(true);
        throw new MailError(result.reason ?? 'network', result.message);
      }
      try {
        return await work(client, account.email);
      } catch (error) {
        if (expired) throw new MailError('demorou');
        throw error;
      }
    } finally {
      // LOGOUT também quando a ação falha; o prazo ainda vale para ele.
      if (authenticated && !expired) await client.logout().catch(() => {});
      clearTimeout(timer);
      client.close();
    }
  }

  /** Uma conexão por vez, para não esbarrar no limite do provedor. */
  function session<T>(work: (client: ImapFlow, email: string) => Promise<T>, revision = store.revision()): Promise<T> {
    // `revision` é a do momento do pedido.
    const queued = Date.now();
    const next = queue.then(() => {
      // Quem esperou demais na fila não é executado: o assistente já pode ter desistido.
      if (Date.now() - queued > (options.queueMs ?? DEADLINE_MS)) throw new MailError('ocupado');
      return connect(revision, work);
    });
    queue = next.catch(() => {});
    return next;
  }

  return {
    /** Registra a ação sem conteúdo de e-mail nem credencial. */
    audit: (tool: string, result: string) => store.audit(tool, result),

    listFolders: () =>
      session(async (client) => {
        const folders = await client.list({ statusQuery: { messages: true, unseen: true } });
        return folders
          .filter((f) => !f.flags.has('\\Noselect'))
          .map((f) => ({ pasta: f.path, total: f.status?.messages ?? 0, nao_lidos: f.status?.unseen ?? 0 }));
      }),

    search: (s: Search) =>
      session(async (client) => {
        await openFolder(client, s.pasta, true);
        const query: SearchObject = {};
        if (s.remetente) query.from = s.remetente;
        if (s.assunto) query.subject = s.assunto;
        if (s.texto) query.text = s.texto;
        if (s.desde) query.since = new Date(`${s.desde}T00:00:00Z`);
        // No IMAP "before" é exclusivo; somamos um dia para "ate" incluir o próprio dia.
        if (s.ate) query.before = new Date(Date.parse(`${s.ate}T00:00:00Z`) + 86_400_000);

        const uids = await client.search(Object.keys(query).length ? query : { all: true }, { uid: true });
        if (!uids) throw new MailError('falha', 'O servidor não conseguiu fazer essa busca.');
        uids.sort((a, b) => b - a);
        const page = uids.slice((s.pagina - 1) * s.por_pagina, s.pagina * s.por_pagina);
        const found = page.length
          ? await client.fetchAll(page.join(','), { uid: true, envelope: true, flags: true, internalDate: true }, { uid: true })
          : [];
        return {
          total: uids.length,
          validade: validity(client),
          pagina: s.pagina,
          emails: found
            .sort((a, b) => b.uid - a.uid)
            .map((m) => ({
              uid: m.uid,
              data: iso(m.internalDate),
              de: address(m.envelope?.from),
              para: address(m.envelope?.to),
              assunto: m.envelope?.subject ?? '',
              lido: m.flags?.has('\\Seen') ?? false,
            })),
        };
      }),

    read: (folder: string, uid: number, start: number) =>
      session(async (client) => {
        const { validade, envelope, text, attachments } = await message(client, folder, uid);
        let body = text ? (await download(client, uid, text.parte, MAX_TEXT_BYTES)).toString('utf8') : '';
        if (text?.tipo === 'text/html') body = htmlToText(body);
        body = body.toWellFormed().replace(/\r\n/g, '\n').trimEnd();
        return {
          validade,
          de: address(envelope?.from),
          para: address(envelope?.to),
          cc: address(envelope?.cc),
          assunto: envelope?.subject ?? '',
          data: iso(envelope?.date),
          texto: body.slice(start, start + TEXT_PAGE),
          proximo_inicio: body.length > start + TEXT_PAGE ? start + TEXT_PAGE : undefined,
          anexos: attachments.map((a) => ({ parte: a.parte, nome: safeName(a.nome ?? '(sem nome)'), tipo: a.tipo, tamanho_aproximado: a.tamanho })),
        };
      }),

    attachment: (folder: string, uid: number, part: string) =>
      session(async (client) => {
        const { attachments } = await message(client, folder, uid);
        const found = attachments.find((a) => a.parte === part);
        if (!found) throw new MailError('nao_e_anexo');
        // Fora do base64 o tamanho codificado exagera; o teto real é conferido no download.
        if (found.tamanho > MAX_ATTACHMENT_BYTES * (found.base64 ? 1.1 : 3)) throw new MailError('grande');
        const data = await download(client, uid, part, MAX_ATTACHMENT_BYTES + 1);
        if (data.length > MAX_ATTACHMENT_BYTES) throw new MailError('grande');
        return { nome: safeName(found.nome ?? 'anexo'), tipo: found.tipo, data };
      }),

    mark: (ref: Ref, seen: boolean) => session((client) => mark(client, ref, seen)),
    move: (ref: Ref, folder: string) => session((client) => move(client, ref, byName(folder))),
    archive: (ref: Ref) => session((client) => move(client, ref, archive)),
    trash: (ref: Ref) => session((client) => move(client, ref, trash)),
    replyInfo: (ref: { pasta: string; uid: number; validade: string }) => session((client) => replyInfo(client, ref)),
    saveSent: (raw: Buffer, revision: number) => session((client) => saveSent(client, raw), revision),
    draft: (draft: Draft) => session((client, email) => saveDraft(client, email, draft)),
  };
}
