/* ตรวจว่าการเข้ารหัสรหัสผ่านได้ผลเหมือน hashPin_ ใน Auth.gs
 * ระบบเดิม: Utilities.computeDigest(SHA_256, salt + '::' + plain, UTF_8) แล้วแปลงเป็นฐาน 16 ตัวเล็ก
 * ใช้ node:crypto เป็นตัวเทียบ (มาตรฐาน SHA-256 เดียวกัน) */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { hashPin, makeSalt, newToken, sameText } from '../src/lib/crypto.js';

const gasEquivalent = (plain, salt) =>
  createHash('sha256').update(String(salt) + '::' + String(plain), 'utf8').digest('hex');

test('hashPin ตรงกับวิธีของระบบเดิม รวมตัวอักษรไทยและสัญลักษณ์', async () => {
  const cases = [
    ['Passw0rd!', 's0123456789abcde'],
    ['รหัสผ่านไทย๒๕๖๙', 'sabcdef012345678'],
    ['1234', 's1'],
    ['', 'sempty'],
    ['a::b', 's::']
  ];
  for (const [plain, salt] of cases) {
    assert.equal(await hashPin(plain, salt), gasEquivalent(plain, salt));
  }
});

test('ค่าสุ่มขึ้นต้นด้วย s ยาว 16 ตัว', () => {
  const s = makeSalt();
  assert.match(s, /^s[a-f0-9]{15}$/);
  assert.notEqual(s, makeSalt());
});

test('โทเคนรูปแบบเดียวกับระบบเดิม (44 ตัว ฐาน 16)', () => {
  assert.match(newToken(), /^[a-f0-9]{44}$/);
});

test('sameText', () => {
  assert.equal(sameText('abc', 'abc'), true);
  assert.equal(sameText('abc', 'abd'), false);
  assert.equal(sameText('abc', 'ab'), false);
});
