const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** Texto legível a partir de HTML. Cada alternativa aceita o fim do texto, para não haver retrocesso caro. */
export function htmlToText(html: string): string {
  let link = '';
  return html
    .replace(/<!--[\s\S]*?(?:-->|$)|<(script|style|head|title)\b[\s\S]*?(?:<\/\1\s*>|$)/gi, '')
    // O endereço do link e o texto da imagem ajudam a triagem.
    .replace(/<a\b[^<>]*>|<\/a\s*>/gi, (tag) => {
      if (tag[1] === '/') {
        const out = link ? ` (${link})` : '';
        link = '';
        return out;
      }
      const href = /\shref\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
      const url = href?.[1] ?? href?.[2] ?? '';
      link = /^(https?:|mailto:)/i.test(url) ? url : '';
      return '';
    })
    .replace(/<img\b[^<>]*?\salt\s*=\s*(?:"([^"<>]+)"|'([^'<>]+)')[^<>]*>/gi, (_tag, a, b) => `[${a ?? b}]`)
    .replace(/<(?:br|\/p|\/div|\/tr|\/li|\/h[1-6])\b[^>]*(?:>|$)/gi, '\n')
    .replace(/<[a-z/!?][^>]*(?:>|$)/gi, '')
    .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (all, name: string) => {
      if (name[0] !== '#') return ENTITIES[name.toLowerCase()] ?? all;
      const code = name[1]?.toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : Number(name.slice(1));
      return code <= 0x10ffff ? String.fromCodePoint(code) : all;
    })
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
