import { chmodSync, closeSync, mkdirSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { decryptSecret, encryptSecret } from './secrets.js';

export type Security = 'tls' | 'starttls';

export interface Account {
  email: string;
  imapHost: string;
  imapPort: number;
  imapSecurity: Security;
  smtpHost: string;
  smtpPort: number;
  smtpSecurity: Security;
}

const FIELDS = ['email', 'imapHost', 'imapPort', 'imapSecurity', 'smtpHost', 'smtpPort', 'smtpSecurity'] as const;
const context = (a: Account) => JSON.stringify(FIELDS.map((f) => a[f]));

export type Store = ReturnType<typeof openStore>;

export function openStore(path: string, masterKey: Buffer) {
  // Só ajusta permissão de pasta criada aqui; uma pasta que já existia fica como está.
  if (mkdirSync(dirname(path), { recursive: true, mode: 0o700 })) chmodSync(dirname(path), 0o700);
  closeSync(openSync(path, 'a', 0o600));
  chmodSync(path, 0o600);

  const db = new DatabaseSync(path);
  // secure_delete zera os bytes apagados; o journal padrão (DELETE) não deixa cópia em WAL.
  db.exec(`PRAGMA secure_delete = ON;
    CREATE TABLE IF NOT EXISTS account (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      email TEXT NOT NULL, imapHost TEXT NOT NULL, imapPort INTEGER NOT NULL, imapSecurity TEXT NOT NULL,
      smtpHost TEXT NOT NULL, smtpPort INTEGER NOT NULL, smtpSecurity TEXT NOT NULL, secret BLOB NOT NULL);
    CREATE TABLE IF NOT EXISTS login_block (id INTEGER PRIMARY KEY CHECK (id = 1));
    CREATE TABLE IF NOT EXISTS pending (id TEXT PRIMARY KEY, expires INTEGER NOT NULL, state TEXT NOT NULL, data BLOB NOT NULL);
    CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY, at TEXT NOT NULL, tool TEXT NOT NULL, result TEXT NOT NULL);`);

  const row = () => db.prepare('SELECT * FROM account WHERE id = 1').get() as (Account & { secret: Uint8Array }) | undefined;
  const pick = (a: Account) => Object.fromEntries(FIELDS.map((f) => [f, a[f]])) as unknown as Account;

  const seal = (id: string, content: string) => encryptSecret(content, masterKey, `pending:${id}`);
  /** `undefined` se não existir ou se a chave não decifrar. */
  const open = (id: string): string | undefined => {
    const found = db.prepare('SELECT data FROM pending WHERE id = ?').get(id) as { data: Uint8Array } | undefined;
    try {
      return found && decryptSecret(found.data, masterKey, `pending:${id}`);
    } catch {
      return undefined;
    }
  };

  /** Encerra a pendência: apaga o corpo e mantém só o resumo. */
  const close = (id: string, state: string, extra: object = {}) => {
    const content = open(id);
    let summary = Buffer.alloc(0);
    if (content) {
      const { texto: _texto, ...rest } = JSON.parse(content) as { texto?: string };
      summary = Buffer.from(seal(id, JSON.stringify({ ...rest, ...extra })));
    }
    db.prepare('UPDATE pending SET state = ?, data = ? WHERE id = ?').run(state, summary, id);
  };

  // Trocar ou apagar a caixa descarta o que estava aguardando aprovação.
  const discardPending = () => {
    for (const row of db.prepare("SELECT id FROM pending WHERE state = 'pendente'").all() as { id: string }[]) close(row.id, 'descartado');
  };

  // Muda a cada cadastro ou remoção: o que foi pedido antes não vale para a caixa nova.
  let revision = 0;

  return {
    revision: (): number => revision,
    addPending(id: string, expires: number, content: string): void {
      db.prepare("INSERT INTO pending (id, expires, state, data) VALUES (?, ?, 'pendente', ?)").run(id, expires, seal(id, content));
      db.exec("DELETE FROM pending WHERE state <> 'pendente' AND rowid NOT IN (SELECT rowid FROM pending ORDER BY rowid DESC LIMIT 50)");
    },
    pendingRows(): { id: string; expires: number; state: string }[] {
      return db.prepare('SELECT id, expires, state FROM pending ORDER BY rowid').all() as never;
    },
    pendingContent: open,
    closePending: close,
    /** Uso único: só uma chamada consegue tirar de "pendente". */
    claimPending(id: string): boolean {
      return db.prepare("UPDATE pending SET state = 'enviando' WHERE id = ? AND state = 'pendente' AND expires > ?").run(id, Date.now()).changes === 1;
    },
    /** Devolve à fila um envio que não chegou a ser tentado. */
    releasePending(id: string): void {
      db.prepare("UPDATE pending SET state = 'pendente' WHERE id = ? AND state = 'enviando'").run(id);
    },
    get(): Account | undefined {
      const found = row();
      return found && pick(found);
    },
    password(): string | undefined {
      const found = row();
      return found && decryptSecret(found.secret, masterKey, context(found));
    },
    /** Senha recusada pelo provedor: o assistente não tenta de novo até o dono agir. */
    loginBlocked(): boolean {
      return !!db.prepare('SELECT 1 FROM login_block').get();
    },
    setLoginBlocked(blocked: boolean): void {
      db.exec(blocked ? 'INSERT OR IGNORE INTO login_block (id) VALUES (1)' : 'DELETE FROM login_block');
    },
    save(account: Account, password: string): void {
      revision++;
      db.exec('DELETE FROM login_block');
      discardPending();
      db.prepare(`INSERT OR REPLACE INTO account (id, ${FIELDS.join(', ')}, secret) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(...FIELDS.map((f) => account[f]), encryptSecret(password, masterKey, context(account)));
    },
    remove(): void {
      revision++;
      db.exec('DELETE FROM account; DELETE FROM login_block');
      discardPending();
    },
    /** Sem conteúdo de e-mail e sem credencial. */
    audit(tool: string, result: string): void {
      db.prepare('INSERT INTO audit (at, tool, result) VALUES (?, ?, ?)').run(new Date().toISOString(), tool, result);
    },
    auditEntries(limit = 20): { at: string; tool: string; result: string }[] {
      return db.prepare('SELECT at, tool, result FROM audit ORDER BY id DESC LIMIT ?').all(limit) as never;
    },
    close(): void {
      db.close();
    },
  };
}
