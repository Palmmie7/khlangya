/* ตรวจสิทธิ์ก่อนทำงาน — พอร์ตจาก Auth.gs (canEditStore_, assertRole_) และ Fiscal.gs (assertOpenDate_) */

import { AppError, loginError, STORE_DEFAULT } from '../lib/util.js';
import { fiscalYearOf, fmtDate } from '../lib/dates.js';
import { getMeta } from '../lib/settings.js';

const roleLabel = r => (r === 'Executive' ? 'ผู้บริหาร — ดูอย่างเดียว' : r);

export function canEditStore(user, store) {
  if (!user) return false;
  if (user.role === 'Admin') return true;
  if (user.role !== 'Editor') return false;
  return (user.stores || []).includes(store || STORE_DEFAULT);
}

/** งานแก้ไข (allowed ไม่มี Viewer) ต้องเป็นผู้รับผิดชอบคลังที่กำลังเปิดอยู่ด้วย */
export function assertRole(c, allowed) {
  const u = c.user;
  if (!u) throw loginError('กรุณาเข้าสู่ระบบ');
  const asViewer = u.role === 'Executive' && allowed.includes('Viewer');
  if (!allowed.includes(u.role) && !asViewer) {
    throw new AppError('สิทธิ์ของคุณ (' + roleLabel(u.role) + ') ไม่สามารถทำรายการนี้ได้');
  }
  if (u.role !== 'Admin' && !allowed.includes('Viewer') && !canEditStore(u, c.store)) {
    throw new AppError('คุณดู' + c.store + 'ได้อย่างเดียว — แก้ไขได้เฉพาะผู้รับผิดชอบ' + c.store);
  }
  return u;
}

/* ---------- ปีงบที่ปิดยอดแล้ว ---------- */

/** ปีงบที่ปิดยอดแล้ว = ปีที่มีในสรุปรายปีงบ (เหมือน fiscalFrozenYears_) */
async function frozenYears(c) {
  if (!c._frozen) {
    const { results } = await c.db.prepare('SELECT DISTINCT fiscal_year AS y FROM fiscal_summary WHERE store = ?').bind(c.store).all();
    c._frozen = results.map(r => r.y);
  }
  return c._frozen;
}

/** ปีที่ Admin เปิดชั่วคราว — ระบบเดิมเก็บใน Script Properties คีย์ FY_REOPEN / FY_REOPEN_sup ย้ายมาเป็นตาราง meta */
export const fyReopenKey = c => (c.store === STORE_DEFAULT ? 'FY_REOPEN' : 'FY_REOPEN_sup');
async function reopened(c) {
  try { return JSON.parse(await getMeta(c, fyReopenKey(c), '{}')) || {}; } catch { return {}; }
}

/** ปีงบนี้ปิดยอดแล้วและไม่ได้เปิดชั่วคราว (แทน isFyLocked_) */
export async function isFyLocked(c, fy) {
  if (!fy) return false;
  return (await frozenYears(c)).includes(fy) && !(await reopened(c))[fy];
}

/** เรียกก่อนเขียนทุกครั้งที่ข้อมูลผูกกับวันที่ */
export async function assertOpenDate(c, v, what) {
  const fy = fiscalYearOf(v);
  if (!(await isFyLocked(c, fy))) return;
  throw new AppError('ปีงบ ' + fy + ' ปิดยอดแล้ว — ' + (what || 'บันทึกหรือแก้ไขรายการ') +
    'ที่ลงวันที่ ' + fmtDate(v) + ' ไม่ได้\n' +
    'ถ้าจำเป็นต้องลงเพิ่ม ให้ผู้ดูแลระบบกด "เปิดปีงบ ' + fy + ' ชั่วคราว" ที่หน้าปีงบประมาณ แล้วกดปิดยอดใหม่หลังลงเสร็จ');
}
