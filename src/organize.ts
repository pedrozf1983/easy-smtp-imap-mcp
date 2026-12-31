import type { ImapFlow, ListResponse } from 'imapflow';
import MailComposer from 'nodemailer/lib/mail-composer';
import { MailError } from './mail-error.js';

/** Mover para estas pastas é apagar: só com aprovação do dono. */
const TRASH_NAMES =
  /^(lixeira|lixo|lixo eletr[oô]nico|trash|bin|deleted( items| messages)?|itens (exclu[ií]dos|removidos|deletados)|exclu[ií]dos|deletados|spam|junk([ -]?e?-?mail)?|bulk( mail)?|quarentena|quarantine)$/i;

export const isTrash = (f: ListResponse) =>
  f.specialUse === '\\Trash' || f.specialUse === '\\Junk' || f.path.split(f.delimiter || '/').some((part) => TRASH_NAMES.test(part));

export interface Ref {
  pasta: string;
  uids: number[];
  validade: string;
}

export interface Draft {
  para: string[];
  cc?: string[];
  cco?: string[];
  assunto: string;
  texto: string;
}

/** O nome INBOX não diferencia maiúsculas; os demais, sim. */
const normalize = (path: string) => (path.toUpperCase() === 'INBOX' ? 'INBOX' : path);

const selectable = (f: ListResponse) => !f.flags.has('\\Noselect');

/** Abre para escrita e confere que os uids ainda são os que o assistente viu. */
async function select(client: ImapFlow, ref: Ref): Promise<string> {
  await openFolder(client, ref.pasta, false);
  if (client.mailbox && String(client.mailbox.uidValidity) !== ref.validade) throw new MailError('mudou');
  const unique = [...new Set(ref.uids)];
  const found = await client.search({ uid: unique.join(',') }, { uid: true });
  if (!found || found.length !== unique.length) throw new MailError('nao_encontrado');
  return unique.join(',');
}

export async function openFolder(client: ImapFlow, folder: string, readOnly: boolean): Promise<void> {
  try {
    await client.mailboxOpen(folder, { readOnly });
  } catch (error) {
    const e = error as { mailboxMissing?: boolean; responseStatus?: string };
    if (e.mailboxMissing || e.responseStatus === 'NO') throw new MailError('pasta');
    throw error;
  }
}

export async function mark(client: ImapFlow, ref: Ref, seen: boolean) {
  const range = await select(client, ref);
  const total = range.split(',').length;
  if (seen) await client.messageFlagsAdd(range, ['\\Seen'], { uid: true });
  else await client.messageFlagsRemove(range, ['\\Seen'], { uid: true });
  // Confere no servidor, em vez de confiar na resposta do comando.
  const after = await client.fetchAll(range, { uid: true, flags: true }, { uid: true });
  const done = after.filter((m) => m.flags?.has('\\Seen') === seen).length;
  if (done !== total) {
    throw new MailError('marcar_incompleto', `Só ${done} de ${total} e-mails ficaram marcados como pedido. Busque de novo para conferir.`);
  }
  return { marcados: done, como: seen ? 'lido' : 'nao_lido' };
}

async function count(client: ImapFlow, path: string): Promise<{ total: number; next: number }> {
  const status = await client.status(path, { messages: true, uidNext: true });
  if (!status || status.messages === undefined) throw new MailError('falha', 'O servidor não informou a contagem da pasta. Confira antes de repetir.');
  return { total: status.messages, next: status.uidNext ?? 1 };
}

/** Identidade de um e-mail que sobrevive à troca de pasta. */
async function fingerprints(client: ImapFlow, range: string) {
  const found = await client.fetchAll(range, { uid: true, envelope: true, size: true }, { uid: true });
  return found.map((m) => ({ uid: m.uid, key: `${m.envelope?.messageId ?? ''}|${m.size}` }));
}
const list = (uids: number[]) => (uids.length ? `uid ${uids.join(', ')}` : 'nenhum');

/** `destination` recebe a lista de pastas e devolve a escolhida. */
export async function move(client: ImapFlow, ref: Ref, destination: (folders: ListResponse[]) => ListResponse) {
  // Sem MOVE nem UIDPLUS, a biblioteca faria EXPUNGE geral, apagando de vez outros e-mails.
  if (!client.capabilities.has('MOVE') && !client.capabilities.has('UIDPLUS')) throw new MailError('sem_mover');
  const source = normalize(ref.pasta);
  const target = destination(await client.list()).path;
  if (normalize(target) === source) throw new MailError('mesma_pasta');

  const before = { source: (await count(client, source)).total, target: await count(client, target) };
  const range = await select(client, { ...ref, pasta: source });
  const requested = range.split(',').map(Number);
  const originals = await fingerprints(client, range);

  try {
    let result: Awaited<ReturnType<ImapFlow['messageMove']>> = false;
    try {
      result = await client.messageMove(range, target, { uid: true });
    } catch {
      // Pode ter movido parte do lote: a conferência abaixo diz o que aconteceu.
    }

    // MOVE não é atômico: confere o que saiu, o que chegou e as duas contagens.
    const remaining = (await client.search({ uid: range }, { uid: true })) || [];
    const all = await client.search({ all: true }, { uid: true });
    const after = { source: all ? all.length : 0, target: (await count(client, target)).total };
    const gone = requested.filter((u) => !remaining.includes(u));
    const gained = Math.max(0, after.target - before.target.total);

    const map = result ? result.uidMap : undefined;
    let validity = result && result.uidValidity !== undefined ? String(result.uidValidity) : undefined;
    let pairs = map ? [...map].map(([origem, destino]) => ({ origem, destino })) : [];
    if (!map && gained > 0) {
      // Sem os uid novos, procura no destino os mesmos e-mails entre os que acabaram de chegar.
      await openFolder(client, target, true);
      validity = client.mailbox ? String(client.mailbox.uidValidity) : undefined;
      const arrived = (await fingerprints(client, `${before.target.next}:*`)).filter((m) => m.uid >= before.target.next);
      for (const original of originals.filter((o) => gone.includes(o.uid))) {
        const index = arrived.findIndex((m) => m.key === original.key);
        if (index >= 0) pairs.push({ origem: original.uid, destino: arrived.splice(index, 1)[0]!.uid });
      }
    }
    const confirmed = pairs.filter((p) => gone.includes(p.origem)).map((p) => p.origem);
    const moved = confirmed.length;

    if (moved !== requested.length || gained < moved) {
      throw new MailError(
        'mover_incompleto',
        `O servidor não concluiu: só ${moved} de ${requested.length} e-mails foram movidos com confirmação. ` +
          `Ainda continuam em ${source}: ${list(remaining)}. Já chegaram em ${target}: ${list(pairs.map((p) => p.destino))}. ` +
          `Saíram sem confirmação de chegada (apagados ou movidos por outro programa?): ${list(gone.filter((u) => !confirmed.includes(u)))}. ` +
          `Contagem: ${source} ${before.source} → ${after.source}, ${target} ${before.target.total} → ${after.target}. Confira antes de repetir.`,
      );
    }
    return {
      movidos: moved,
      de: source,
      para: target,
      contagem: {
        [source]: { antes: before.source, depois: after.source },
        [target]: { antes: before.target.total, depois: after.target },
      },
      // Para desfazer: mover_email a partir de `para`, com estes uid e esta validade.
      pares: pairs,
      uids_novos: pairs.map((p) => p.destino),
      validade_destino: validity,
    };
  } catch (error) {
    if (error instanceof MailError) throw error;
    throw new MailError('mover_incompleto', `Não foi possível conferir o que foi movido. Confira ${source} e ${target} antes de repetir.`);
  }
}

export const byName = (path: string) => (folders: ListResponse[]) => {
  const found = folders.find((f) => normalize(f.path) === normalize(path) && selectable(f));
  if (!found) throw new MailError('pasta');
  if (isTrash(found)) throw new MailError('precisa_aprovacao');
  return found;
};

export const archive = (folders: ListResponse[]) => {
  const open = folders.filter(selectable);
  const found = open.find((f) => f.specialUse === '\\Archive') ?? open.find((f) => /^(arquivo|arquivados|archive)$/i.test(f.name));
  if (!found) throw new MailError('sem_arquivo');
  if (isTrash(found)) throw new MailError('precisa_aprovacao');
  return found;
};

/** Só a lixeira de verdade: spam e quarentena não são destino de exclusão. */
const TRASH_ONLY = /^(lixeira|lixo|trash|bin|deleted( items| messages)?|itens (exclu[ií]dos|removidos|deletados)|exclu[ií]dos|deletados)$/i;

export const trash = (folders: ListResponse[]) => {
  const open = folders.filter((f) => selectable(f) && f.specialUse !== '\\Junk');
  const found = open.find((f) => f.specialUse === '\\Trash') ?? open.find((f) => TRASH_ONLY.test(f.name));
  if (!found) throw new MailError('sem_lixeira');
  return found;
};

export async function replyInfo(client: ImapFlow, ref: { pasta: string; uid: number; validade: string }) {
  await openFolder(client, ref.pasta, true);
  if (client.mailbox && String(client.mailbox.uidValidity) !== ref.validade) throw new MailError('mudou');
  const found = await client.fetchOne(String(ref.uid), { uid: true, envelope: true, headers: ['references'] }, { uid: true });
  if (!found) throw new MailError('nao_encontrado');
  const valid = /^<[^<>\s\x00-\x1f]{1,250}>$/;
  const header = found.headers?.toString('utf8').replace(/^references:/i, '') ?? '';
  const sender = found.envelope?.from?.[0];
  return {
    assunto: found.envelope?.subject ?? '',
    de: sender?.address ?? '',
    messageId: valid.test(found.envelope?.messageId ?? '') ? found.envelope!.messageId : undefined,
    references: (header.match(/<[^<>\s]+>/g) ?? []).filter((id) => valid.test(id)).slice(-20),
  };
}

export async function saveSent(client: ImapFlow, raw: Buffer) {
  const open = (await client.list()).filter(selectable);
  const target = open.find((f) => f.specialUse === '\\Sent') ?? open.find((f) => /^(itens enviados|enviados|sent( items| messages)?)$/i.test(f.name));
  if (!target || !(await client.append(target.path, raw, ['\\Seen']))) throw new MailError('falha_escrita');
}

export const drafts = (folders: ListResponse[]) => {
  const open = folders.filter(selectable);
  return open.find((f) => f.specialUse === '\\Drafts') ?? open.find((f) => /^(rascunhos|drafts)$/i.test(f.name));
};

export async function saveDraft(client: ImapFlow, from: string, draft: Draft) {
  const target = drafts(await client.list());
  if (!target) throw new MailError('sem_rascunhos');

  const node = new MailComposer({ from, to: draft.para, cc: draft.cc, bcc: draft.cco, subject: draft.assunto, text: draft.texto }).compile();
  node.keepBcc = true; // é rascunho: a cópia oculta precisa ficar guardada
  const saved = await client.append(target.path, await node.build(), ['\\Draft', '\\Seen']);
  if (!saved) throw new MailError('falha_escrita');
  return {
    salvo: true,
    pasta: target.path,
    uid: saved.uid,
    observacao: saved.uid === undefined ? 'O rascunho foi salvo, mas o servidor não informou o uid. Não crie de novo.' : undefined,
  };
}
