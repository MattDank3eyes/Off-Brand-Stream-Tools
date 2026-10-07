'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { createCrypto } = require('../src/crypto');
const { openStore } = require('../src/store');

const FAST = { N: 1024, r: 8, p: 1 };
const SECRET = 'x'.repeat(40);

test('scrypt: per-user salt, verify ok/fail, params embedded', async () => {
  const c = createCrypto(SECRET, FAST);
  const a = await c.hashPassword('correct horse battery');
  const b = await c.hashPassword('correct horse battery');
  assert.notStrictEqual(a, b, 'same password must yield different hashes (random salt)');
  assert.match(a, /^scrypt\$1024\$8\$1\$/);
  assert.ok(await c.verifyPassword('correct horse battery', a));
  assert.ok(!(await c.verifyPassword('wrong', a)));
  assert.ok(!(await c.verifyPassword('x', 'garbage')));
  assert.ok(!(await c.verifyPassword('x', 'scrypt$999999999$8$1$AAAA$AAAA')), 'absurd cost parameters rejected');
});

test('AES-256-GCM: round trip, random IV, tamper and AAD binding fail', () => {
  const c = createCrypto(SECRET, FAST);
  const e1 = c.encrypt('whsec_supersecret', 'u1:stripe');
  const e2 = c.encrypt('whsec_supersecret', 'u1:stripe');
  assert.notStrictEqual(e1, e2);
  assert.ok(!e1.includes('supersecret'));
  assert.strictEqual(c.decrypt(e1, 'u1:stripe'), 'whsec_supersecret');
  assert.throws(() => c.decrypt(e1, 'u2:stripe'), 'ciphertext cannot be moved to another user');
  const raw = Buffer.from(e1.slice(3), 'base64'); raw[raw.length - 1] ^= 1;
  assert.throws(() => c.decrypt('v1:' + raw.toString('base64'), 'u1:stripe'));
  const other = createCrypto('y'.repeat(40), FAST);
  assert.throws(() => other.decrypt(e1, 'u1:stripe'), 'different APP_SECRET cannot decrypt');
});

test('store: schema, unique username/email (case-insensitive), login lookup by either', () => {
  const s = openStore(':memory:');
  const r1 = s.createUser({ username: 'Alice', email: 'Alice@Example.com', passwordHash: 'h' });
  assert.ok(r1.user);
  assert.strictEqual(s.createUser({ username: 'alice', email: 'other@example.com', passwordHash: 'h' }).error, 'username_taken');
  assert.strictEqual(s.createUser({ username: 'bob', email: 'alice@example.COM', passwordHash: 'h' }).error, 'email_taken');
  assert.strictEqual(s.findUserByLogin('ALICE').id, r1.user.id);
  assert.strictEqual(s.findUserByLogin('alice@example.com').id, r1.user.id);
  assert.strictEqual(s.findUserByLogin('nobody'), undefined);
  assert.strictEqual(s.createUser({ username: 'c', email: 'c@example.com', passwordHash: 'h', maxUsers: 1 }).error, 'user_limit');
  assert.notStrictEqual(r1.user.overlay_token, r1.user.webhook_token);
  assert.ok(r1.user.overlay_token.length >= 40);
});
