/* สำเนาข้อมูลให้เบราว์เซอร์คำนวณรายงาน (แผนข้อ 7 รูปแบบรายงานหนัก ขั้นที่ 2)
 *
 * รายงานที่รวมยอดทั้งคลังใช้ CPU เกินเพดาน 10 ms ของแผนฟรี เมื่อคำนวณใน Worker
 * จึงส่งสำเนาตารางที่รายงานใช้ให้เบราว์เซอร์ แล้วเบราว์เซอร์รันโค้ดรายงานชุดเดียวกันกับฐาน SQLite ในเครื่อง (src/local.js)
 *
 * ประหยัด CPU: SQLite ประกอบ JSON เอง (เวลาในฐานข้อมูลไม่นับเป็น CPU) Worker แค่ต่อข้อความ
 * แต่ Worker ยังต้องอ่านคำตอบจาก D1 ทั้งก้อน (วัดจริง: สำเนา 460 KB ในคำขอเดียวใช้ CPU 7–10 ms)
 * จึงแบ่งส่งเป็นชิ้นละราว 100 KB (ราว 2 ms ต่อชิ้น) — เบราว์เซอร์ขอแผนการแบ่ง (getSnapshotInfo) แล้วโหลดทุกชิ้นพร้อมกัน
 * ไม่ส่ง: ผู้ใช้ รหัสผ่าน เซสชัน ประวัติแก้ไข · จุดวัดอุณหภูมิส่งแค่ "มี PIN หรือไม่" ไม่ส่งค่า PIN */

import { AppError, nowMs, num, RawJson } from '../lib/util.js';
import { getMeta } from '../lib/settings.js';
import { SCHEMA } from '../generated/schema.js';

/** ตารางที่ส่ง — where กรองแถว · mask แทนค่าคอลัมน์ */
export const SNAPSHOT_TABLES = {
  items: {},
  stock_in: {},
  stock_out: {},
  batches: {},
  counts: {},
  disposals: {},
  fiscal_summary: {},
  monthly_value: {},
  settings: { where: "key <> 'โฟลเดอร์ Drive สำหรับเอกสาร'" },
  meta: { where: "key IN ('LAST_UPDATE', 'DATA_GEN', 'LAST_BACKUP', 'FY_REOPEN', 'FY_REOPEN_sup')" },
  temp_points: { mask: { pin_hash: "CASE WHEN pin_hash <> '' THEN 'x' ELSE '' END", pin_salt: "''" } },
  temp_logs: {},
  /* หัวใบเบิก — แดชบอร์ดแสดงใบล่าสุด/ใบที่รอรับของ (CF-0.2.14) · ไม่ส่งข้อมูลใบปะหน้า (ชื่อผู้ลงนาม) */
  requisitions: { mask: { cover_json: "''" } }
};
const PART_BYTES = 100 * 1024;   // ขนาดโดยประมาณต่อคำขอ — CPU ของ Worker โตตามขนาดคำตอบจาก D1
const MAX_SEGS = 8;               // ช่วงข้อมูลต่อคำขอ (แต่ละช่วงคือหนึ่งคำสั่ง SQL)
const MAX_LIMIT = 5000;

/** คอลัมน์ที่ส่งของแต่ละตาราง [ชื่อ ชนิด คีย์หลัก] — จากโครงตารางที่สร้างจาก migrations (ไม่ส่ง src_row) */
export const snapshotCols = t => SCHEMA[t].filter(col => col[0] !== 'src_row');

/** รหัสรุ่นข้อมูล — เปลี่ยนทุกครั้งที่มีการบันทึก (touch) · หน้าเว็บใช้ตัดสินว่าต้องโหลดสำเนาใหม่หรือไม่ */
export async function getDataGen(c) {
  return { gen: await getMeta(c, 'DATA_GEN', '0'), serverTime: nowMs() };
}

const colsSql = t => {
  const spec = SNAPSHOT_TABLES[t];
  return snapshotCols(t).map(col => (spec.mask && spec.mask[col[0]]) || col[0]).join(', ');
};
const fromSql = t => t + (SNAPSHOT_TABLES[t].where ? ' WHERE ' + SNAPSHOT_TABLES[t].where : '');

/** แผนการแบ่งสำเนาข้อมูล — โครงตาราง + รายการคำขอ แต่ละคำขอเป็นช่วงข้อมูล [ตาราง, เริ่ม, จำนวนแถว] รวมราว 100 KB
 *  ฐานข้อมูลวัดขนาดให้ (เวลาในฐานข้อมูลไม่นับเป็น CPU) */
export async function getSnapshotInfo(c) {
  const names = Object.keys(SNAPSHOT_TABLES);
  const r = await c.db.prepare('SELECT ' + names.map(t =>
    `(SELECT COUNT(*) FROM ${fromSql(t)}) AS "${t}_n", (SELECT COALESCE(SUM(length(json_array(${colsSql(t)}))), 0) FROM ${fromSql(t)}) AS "${t}_b"`
  ).join(', ') + `, (SELECT value FROM meta WHERE key = 'DATA_GEN') AS gen`).first();

  /* แบ่งแต่ละตารางเป็นช่วงตามขนาดเฉลี่ยต่อแถว แล้วรวมช่วงเล็ก ๆ เป็นคำขอเดียว */
  const segs = [];
  names.forEach(t => {
    const n = num(r[t + '_n']), bytes = num(r[t + '_b']);
    if (!n) return;
    const per = Math.max(1, Math.min(MAX_LIMIT, Math.floor(PART_BYTES / Math.max(1, bytes / n))));
    for (let off = 0; off < n; off += per) segs.push({ seg: [t, off, per], bytes: bytes / n * Math.min(per, n - off) });
  });
  const parts = [];
  let cur = null;
  segs.forEach(x => {
    if (!cur || cur.bytes + x.bytes > PART_BYTES || cur.segs.length >= MAX_SEGS) parts.push(cur = { segs: [], bytes: 0 });
    cur.segs.push(x.seg);
    cur.bytes += x.bytes;
  });
  const tables = {};
  names.forEach(t => { tables[t] = { cols: snapshotCols(t) }; });
  return { gen: r.gen === null || r.gen === undefined ? '0' : String(r.gen), serverTime: nowMs(), tables, parts: parts.map(p => p.segs) };
}

/** ข้อมูลหนึ่งชิ้นของสำเนา — segs = [[ตาราง, เริ่ม, จำนวนแถว], ...] ตามแผนจาก getSnapshotInfo
 *  ส่ง gen กลับด้วย ถ้ามีคนบันทึกระหว่างโหลด เบราว์เซอร์จะรู้และโหลดใหม่ */
export async function getSnapshotPart(c, segs) {
  if (!Array.isArray(segs) || !segs.length || segs.length > MAX_SEGS) throw new AppError('คำขอข้อมูลไม่ถูกต้อง');
  const stmts = segs.map(s => {
    const [t, off, lim] = Array.isArray(s) ? s : [];
    if (!Object.prototype.hasOwnProperty.call(SNAPSHOT_TABLES, t) || !Number.isInteger(off) || off < 0 ||
      !Number.isInteger(lim) || lim < 1 || lim > MAX_LIMIT) throw new AppError('คำขอข้อมูลไม่ถูกต้อง');
    return c.db.prepare(`SELECT json_group_array(json_array(${colsSql(t)})) AS j FROM
        (SELECT * FROM ${fromSql(t)} ORDER BY rowid LIMIT ${lim} OFFSET ${off})`);
  });
  const [gen, ...res] = await c.db.batch([c.db.prepare(`SELECT value FROM meta WHERE key = 'DATA_GEN'`), ...stmts]);
  const g = gen.results[0] ? String(gen.results[0].value) : '0';
  return new RawJson('{"gen":' + JSON.stringify(g) + ',"segs":[' + res.map(x => x.results[0].j).join(',') + ']}');
}
