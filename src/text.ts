/**
 * Caracteres que fariam o painel mostrar algo diferente do que sai: controles, inversão de
 * direção, largura zero e as "tags" invisíveis do Unicode. Quebra de linha e tab são permitidos.
 */
export const HIDDEN =
  /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u00AD\u061C\u180E\u200B\u200C\u200E\u200F\u2028-\u202E\u2060-\u2064\u2066-\u206F\uFEFF\uFFF9-\uFFFB\u{E0000}-\u{E007F}]/u;
