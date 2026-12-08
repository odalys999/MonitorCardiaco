import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeBlock, encodeBlock, gzip, gunzip, validValue } from '../supabase/functions/monitor/codec.mjs';
import { encryptToken, passwordHash, toBase64, verifyPassword } from '../supabase/functions/monitor/security.mjs';

test('binary and gzip preserve exact text, absence and signed microseconds', async () => {
  const rows = [
    { timestamp: '-9223372036854775808', value: '1.12345678912345678900e-600' },
    { timestamp: '-1', value: '"Ñ\\u0000雪"' },
    { timestamp: '0', value: null },
    { timestamp: '1', value: 'false' },
    { timestamp: '2', value: '""' },
    { timestamp: '9223372036854775807', value: '-0.00' },
  ];
  const raw = encodeBlock('dispositivo', 'canal œ', rows);
  const compressed = await gzip(raw);
  assert.deepEqual(decodeBlock(await gunzip(compressed)), { device: 'dispositivo', variable: 'canal œ', rows });
  assert.throws(() => decodeBlock(raw.slice(0, -1)));
  assert.throws(() => encodeBlock('test', 'other', [...rows].reverse()));
  assert.equal(validValue('{"number":10}'), false);
  assert.equal(validValue('=expression'), false);
  const corrupt = compressed.slice();
  corrupt[0] ^= 0xff;
  await assert.rejects(gunzip(corrupt));
});

test('deletion hash and token encryption are salted, scoped and never returned as plaintext', async () => {
  const first = await passwordHash('isolated password');
  const second = await passwordHash('isolated password');
  assert.notEqual(first, second);
  assert.equal(await verifyPassword('isolated password', first), true);
  assert.equal(await verifyPassword('wrong', first), false);
  const key = toBase64(new Uint8Array(32).fill(55));
  const a = await encryptToken('test-token', 'a', key);
  const b = await encryptToken('test-token', 'a', key);
  const c = await encryptToken('test-token', 'b', key);
  assert.equal(a.fingerprint, b.fingerprint);
  assert.notEqual(a.fingerprint, c.fingerprint);
  assert.notEqual(a.encrypted, b.encrypted);
  assert(!JSON.stringify(a).includes('test-token'));
});
