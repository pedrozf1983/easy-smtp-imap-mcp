import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setup } from './helpers/mcp.js';

const read = (path: string) => readFileSync(path, 'utf8');
const version = (JSON.parse(read('package.json')) as { version: string }).version;

test('a versão é a mesma no pacote, no servidor e no changelog', async (t) => {
  const { client } = await setup(t);
  assert.equal(version, '0.1.0');
  assert.equal(client.getServerVersion()?.version, version);
  assert.match(read('CHANGELOG.md'), new RegExp(`^## ${version.replaceAll('.', '\\.')} `, 'm'));
});

test('skill e README citam todas as ferramentas que o servidor oferece', async (t) => {
  const { client } = await setup(t);
  const { tools } = await client.listTools();
  for (const file of ['SKILL.md', 'README.md']) {
    const text = read(file);
    for (const { name } of tools) assert.ok(text.includes(`\`${name}\``), `${file} não cita ${name}`);
  }
});

test('a skill explica todos os estados de um envio', () => {
  const skill = read('SKILL.md');
  for (const state of ['pendente', 'enviando', 'enviado', 'enviado_sem_copia', 'descartado', 'expirado', 'falhou', 'incerto']) {
    assert.ok(skill.includes(`\`${state}\``), state);
  }
});

test('o README avisa licença e riscos antes de qualquer instrução', () => {
  const intro = read('README.md').split('\n## ')[0]!.replace(/^>/gm, '').replaceAll('**', '').replace(/\s+/g, ' ');
  for (const phrase of ['PolyForm Noncommercial', 'não comercial', 'por sua conta e risco', 'sem suporte garantido', 'sem garantia']) {
    assert.ok(intro.includes(phrase), phrase);
  }
});

test('o nome do projeto é o mesmo no pacote, no servidor, na skill e no README', async (t) => {
  const { client } = await setup(t);
  const name = 'easy-smtp-imap-mcp';
  assert.equal((JSON.parse(read('package.json')) as { name: string }).name, name);
  assert.equal(client.getServerVersion()?.name, name);
  assert.match(read('SKILL.md'), new RegExp(`^name: ${name}$`, 'm'));
  const readme = read('README.md');
  assert.match(readme, /^# Easy SMTP\/IMAP-MCP\n/);
  assert.ok(readme.includes(`git clone https://github.com/pedrozf1983/${name}.git\ncd ${name}\n`));
});
