/* ทดสอบทั้งเส้นทางกับเซิร์ฟเวอร์บนเครื่อง (npm run dev ต้องเปิดอยู่)
 * ล้างผู้ใช้ก่อนทุกครั้ง: npm run db:reset:local แล้ว npm run smoke
 * ค่าในไฟล์นี้เป็นค่าทดสอบบนเครื่องเท่านั้น */

import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:8787';
const SETUP_KEY = (readFileSync(new URL('../.dev.vars', import.meta.url), 'utf8')
  .match(/^SETUP_KEY=(.*)$/m) || [])[1]?.trim();
const ADMIN = { username: 'admin.test', name: 'ผู้ดูแลทดสอบ', password: 'local-test-pass-01' };

let token = '';
async function api(fn, ...args) {
  const t0 = performance.now();
  const r = await fetch(BASE + '/api', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ fn, token, args, store: 'คลังยา' })
  }).then(x => x.json());
  r.ms = Math.round(performance.now() - t0);
  return r;
}

const steps = [];
async function step(name, fn) {
  try { const ms = await fn(); steps.push(['ผ่าน', name, ms]); }
  catch (e) { steps.push(['ไม่ผ่าน', name, e.message]); }
}

await step('หน้าเว็บเปิดได้', async () => {
  const r = await fetch(BASE + '/');
  assert.equal(r.status, 200);
  assert.match(await r.text(), /ทดสอบระบบคลังยา/);
});
await step('GET /api ถูกปฏิเสธ', async () => {
  assert.equal((await fetch(BASE + '/api')).status, 405);
});
await step('คำสั่งที่ไม่มีอยู่ถูกปฏิเสธ', async () => {
  const r = await api('deleteEverything');
  assert.equal(r.ok, false); assert.match(r.error, /ไม่รู้จักคำสั่ง/);
});
await step('ยังไม่ได้ตั้งระบบ', async () => {
  const r = await api('isInstalled'); assert.deepEqual([r.ok, r.data], [true, false]); return r.ms;
});
await step('ล็อกอินก่อนตั้งระบบไม่ได้', async () => {
  const r = await api('loginUser', 'admin', 'x'); assert.equal(r.ok, false);
});
await step('กุญแจตั้งระบบผิดถูกปฏิเสธ', async () => {
  const r = await api('setupFirstAdmin', 'wrong-key-wrong-key', ADMIN);
  assert.equal(r.ok, false); assert.match(r.error, /กุญแจตั้งระบบไม่ถูกต้อง/);
});
await step('ตั้งระบบครั้งแรกสำเร็จ และได้โทเคน', async () => {
  const r = await api('setupFirstAdmin', SETUP_KEY, ADMIN);
  assert.equal(r.ok, true, r.error); assert.equal(r.data.role, 'Admin');
  assert.match(r.data.session, /^[a-f0-9]{44}$/);
  token = r.data.session; return r.ms;
});
await step('ตั้งระบบซ้ำไม่ได้', async () => {
  const r = await api('setupFirstAdmin', SETUP_KEY, { ...ADMIN, username: 'admin2' });
  assert.equal(r.ok, false); assert.match(r.error, /ตั้งค่าครั้งแรกไปแล้ว/);
});
await step('คำสั่งที่ต้องล็อกอินใช้ได้ด้วยโทเคน', async () => {
  const r = await api('whoAmI'); assert.equal(r.ok, true, r.error);
  assert.equal(r.data.user.username, ADMIN.username); return r.ms;
});
await step('กลับเข้าระบบด้วยโทเคน (resumeSession)', async () => {
  const r = await api('resumeSession', token); assert.equal(r.data.ok, true); return r.ms;
});
await step('รหัสผ่านผิดถูกปฏิเสธ', async () => {
  const r = await api('loginUser', ADMIN.username, 'wrong-password');
  assert.equal(r.ok, false); assert.match(r.error, /ไม่ถูกต้อง/);
});
await step('ล็อกอินด้วยรหัสผ่านถูก (ชื่อผู้ใช้ตัวพิมพ์ใหญ่ก็ได้)', async () => {
  const r = await api('loginUser', ADMIN.username.toUpperCase(), ADMIN.password);
  assert.equal(r.ok, true, r.error); token = r.data.session; return r.ms;
});
await step('ออกจากระบบแล้วโทเคนใช้ไม่ได้ และได้เครื่องหมาย [[LOGIN]]', async () => {
  await api('endSession', token);
  const r = await api('whoAmI'); assert.equal(r.ok, false); assert.match(r.error, /^\[\[LOGIN\]\]/);
});
await step('ผิด 8 ครั้งถูกพัก 15 นาที', async () => {
  for (let i = 0; i < 8; i++) await api('loginUser', ADMIN.username, 'bad-' + i);
  const r = await api('loginUser', ADMIN.username, ADMIN.password);
  assert.equal(r.ok, false); assert.match(r.error, /15 นาที/);
});

for (const [res, name, extra] of steps) console.log(res.padEnd(8), name, extra !== undefined ? `(${extra}${typeof extra === 'number' ? ' ms' : ''})` : '');
const failed = steps.filter(s => s[0] !== 'ผ่าน').length;
console.log(failed ? `\nไม่ผ่าน ${failed} ข้อ` : `\nผ่านทั้งหมด ${steps.length} ข้อ`);
process.exit(failed ? 1 : 0);
