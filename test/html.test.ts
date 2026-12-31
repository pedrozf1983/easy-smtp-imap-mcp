import assert from 'node:assert/strict';
import { test } from 'node:test';
import { htmlToText } from '../src/html.js';

test('tira marcação, comentários e scripts sem fechamento, e traduz entidades', () => {
  assert.equal(htmlToText('<p>a &lt;b&gt; &#233; &#x41;</p><!-- x --><br>fim<script>não fecha'), 'a <b> é A\n\nfim');
});

test('HTML hostil e enorme não trava', () => {
  const start = Date.now();
  htmlToText('<script'.repeat(200_000) + '<'.repeat(200_000) + '<!--'.repeat(100_000));
  assert.ok(Date.now() - start < 1000);
});

test('mantém o endereço dos links e o texto alternativo das imagens', () => {
  const html = '<a href="https://exemplo.com/pagar?a=1&amp;b=2">Pagar agora</a> <img src=x alt="Logo"> <a href="javascript:x()">nada</a> <a name=z>sem</a>';
  assert.equal(htmlToText(html), 'Pagar agora (https://exemplo.com/pagar?a=1&b=2) [Logo] nada sem');
});
