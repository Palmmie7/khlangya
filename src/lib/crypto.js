/* เข้ารหัสรหัสผ่าน/PIN — ต้องได้ผลเหมือน hashPin_ ใน Auth.gs ทุกตัวอักษร
 * ผู้ใช้ที่ย้ายมาจากระบบเดิมจึงใช้รหัสผ่านเดิมได้ */

const enc = new TextEncoder();

function hex(buf) {
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

/** SHA-256 ของ "ค่าสุ่ม::รหัสผ่าน" เป็นเลขฐาน 16 ตัวเล็ก */
export async function hashPin(plain, salt) {
  const raw = await crypto.subtle.digest('SHA-256', enc.encode(String(salt) + '::' + String(plain)));
  return hex(raw);
}

/** ค่าสุ่มขึ้นต้นด้วย s ตามระบบเดิม (กันชีตแปลงเป็นตัวเลขตอนสำรองลงชีต) */
export function makeSalt() {
  return 's' + crypto.randomUUID().replace(/-/g, '').substring(0, 15);
}

/** โทเคน 44 ตัว ฐาน 16 — รูปแบบเดียวกับระบบเดิม (หน้าเว็บตรวจด้วย /^[a-f0-9]{44}$/) */
export function newToken() {
  return (crypto.randomUUID() + crypto.randomUUID()).replace(/-/g, '').substring(0, 44);
}

/** เทียบข้อความแบบใช้เวลาเท่ากันทุกครั้ง กันการเดาจากเวลาตอบ */
export function sameText(a, b) {
  a = String(a); b = String(b);
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
