import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { decryptSecret, encryptSecret } from '../src/secrets.js';

const key = randomBytes(32);
const password = 'senha-ficticia-123';

test('cifra e decifra; o texto cifrado não contém a senha e muda a cada vez', () => {
  const a = encryptSecret(password, key, 'conta');
  assert.equal(decryptSecret(a, key, 'conta'), password);
  assert.ok(!a.includes(password));
  assert.notDeepEqual(a, encryptSecret(password, key, 'conta'));
});

test('não decifra com outra chave, outro contexto ou dado adulterado', () => {
  const blob = encryptSecret(password, key, 'conta');
  assert.throws(() => decryptSecret(blob, randomBytes(32), 'conta'));
  assert.throws(() => decryptSecret(blob, key, 'outra'));
  blob[blob.length - 1]! ^= 1;
  assert.throws(() => decryptSecret(blob, key, 'conta'));
});
