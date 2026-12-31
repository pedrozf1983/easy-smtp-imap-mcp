import { createHash, timingSafeEqual } from 'node:crypto';

const digest = (s: string) => createHash('sha256').update(s).digest();

export const sameSecret = (a: string, b: string) => timingSafeEqual(digest(a), digest(b));

/**
 * Conta só as falhas: passando do limite na janela, `fail()` devolve true.
 * Quem apresenta o segredo certo nunca é afetado, então não dá para trancar o dono.
 */
export function failureLimiter(max = 10, windowMs = 60_000) {
  let count = 0;
  let start = 0;
  return {
    fail(): boolean {
      if (Date.now() - start > windowMs) [start, count] = [Date.now(), 0];
      return ++count > max;
    },
  };
}

/** Sem token configurado, ninguém entra. Comparação em tempo constante. */
export function isAuthorized(header: string | undefined, token: string | undefined): boolean {
  const match = /^bearer (.+)$/i.exec(header ?? '');
  return !!token && !!match && sameSecret(match[1]!, token);
}
