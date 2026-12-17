/* เครื่องมือพื้นฐาน — พอร์ตจาก Config.gs ของระบบเดิม ชื่อและพฤติกรรมคงเดิมให้มากที่สุด */

export const APP_VERSION = 'CF-0.2.15';
export const APP_TZ = 'Asia/Bangkok';

export const STORES = ['คลังยา', 'คลังเวชภัณฑ์'];
export const STORE_DEFAULT = 'คลังยา';

/** หน้าเว็บเห็นเครื่องหมายนี้ในข้อความผิดพลาดแล้วพาไปหน้าล็อกอิน (JsCore.html → call()) */
export const LOGIN_MARK = '[[LOGIN]]';

/** ข้อผิดพลาดที่ตั้งใจแจ้งผู้ใช้ — ข้อความแสดงบนหน้าจอตรง ๆ */
export class AppError extends Error {}

export function loginError(msg) {
  return new AppError(LOGIN_MARK + (msg || 'กรุณาเข้าสู่ระบบ'));
}

export function txt(v) {
  return String(v === null || v === undefined ? '' : v).trim();
}

/** ตัวเลขแบบเดียวกับ num_ ของระบบเดิม: ตัดจุลภาค · อ่านไม่ได้ทั้งข้อความ = 0 (เช่น "10 tab" = 0) */
export function num(v) {
  if (typeof v === 'number') return isFinite(v) ? v : 0;
  if (v === null || v === undefined || v === '') return 0;
  const n = Number(String(v).replace(/,/g, '').trim());
  return isNaN(n) ? 0 : n;
}

/**
 * เขียนหลายแถวในคำสั่งเดียว — ข้อมูลทั้งชุดส่งเป็น JSON พารามิเตอร์เดียว แล้วให้ SQLite แตกแถวเอง (json_each)
 * เหตุผล: แผนฟรีของ D1 จำกัด 50 คำสั่งต่อคำขอ และ 100 พารามิเตอร์ต่อคำสั่ง
 * rows = [[ค่าคอลัมน์ 1, 2, ...], ...] เรียงตาม cols · ห้ามใส่ null ในคอลัมน์ NOT NULL (ใช้ '' แทน)
 */
export function insertRowsStmt(db, table, cols, rows) {
  const pick = cols.map((_, i) => `json_extract(value, '$[${i}]')`).join(', ');
  return db.prepare(`INSERT INTO ${table} (${cols.join(', ')}) SELECT ${pick} FROM json_each(?)`).bind(JSON.stringify(rows));
}

/** เวลาไทยปัจจุบันเป็น "ปปปป-ดด-วว ชช:นน:วว" (ค.ศ.)
 *  ไทยไม่มีเวลาออมแสง (UTC+7 ตลอดปี) จึงบวก 7 ชั่วโมงตรง ๆ — เดิมสร้างตัวจัดรูปแบบวันที่ใหม่ทุกครั้ง
 *  ใช้ CPU ราว 0.13 ms ต่อครั้ง รายงานแยก Lot เรียกหลายร้อยครั้งจนเกินเพดาน 10 ms ของแผนฟรี */
export const clock = { offset: 0 };
/** เวลาปัจจุบัน (มิลลิวินาที) — ในเบราว์เซอร์ปรับตามนาฬิกาเซิร์ฟเวอร์ (clock.offset) เครื่องที่ตั้งเวลาผิดจะได้วันที่ตรงกับระบบ */
export const nowMs = () => Date.now() + clock.offset;

export function nowBkk(d = new Date(nowMs())) {
  return new Date(d.getTime() + 7 * 3600000).toISOString().slice(0, 19).replace('T', ' ');
}

/** คำตอบที่เป็นข้อความ JSON สำเร็จรูป (เช่น SQLite ประกอบมาให้) — ส่งต่อโดยไม่ต้องแยกอ่านแล้วแปลงซ้ำ ประหยัด CPU */
export class RawJson {
  constructor(text) { this.text = text; }
}

export function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
  });
}
