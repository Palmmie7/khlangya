/* ค่าตั้งระบบและค่าภายใน — แทน settingsMap_ / setting_ / settingNum_ / saveSettings / touch_ ของ Config.gs
 * อ่านตารางตั้งค่าครั้งเดียวต่อคำขอ แล้วจำไว้ในคำขอนั้น */

import { num, nowBkk, txt } from './util.js';
import { DEFAULT_SETTINGS } from './constants.js';
import { fmtStamp } from './dates.js';

export async function settingsMap(c) {
  if (!c._settings) {
    const { results } = await c.db.prepare('SELECT key, value FROM settings').all();
    c._settings = {};
    results.forEach(r => { if (txt(r.key)) c._settings[txt(r.key)] = txt(r.value); });
  }
  return c._settings;
}

/** ค่าว่างถือว่าไม่ได้ตั้ง → ใช้ค่าสำรอง (เหมือน setting_) */
export async function setting(c, key, fallback = '') {
  const v = (await settingsMap(c))[key];
  return v === undefined || v === '' ? fallback : v;
}

/** เหมือน settingNum_: ค่าที่เป็น 0 หรืออ่านไม่ได้ → ใช้ค่าสำรอง */
export async function settingNum(c, key, fallback = 0) {
  const v = num(await setting(c, key, fallback));
  return v || num(fallback);
}

/** บันทึกค่าตั้ง — หัวข้อที่มีอยู่แก้ค่า · หัวข้อที่ยังไม่มีแต่อยู่ในค่าตั้งต้น เพิ่มแถวพร้อมคำอธิบาย · หัวข้ออื่นข้าม (เหมือน saveSettings) */
export async function writeSettings(c, pairs) {
  const map = await settingsMap(c);
  const stmts = [];
  (pairs || []).forEach(p => {
    const key = txt(p.key), value = txt(p.value);
    if (key in map) {
      stmts.push(c.db.prepare('UPDATE settings SET value = ? WHERE key = ?').bind(value, key));
    } else {
      const def = DEFAULT_SETTINGS.find(d => d[0] === key);
      if (!def) return;
      stmts.push(c.db.prepare('INSERT INTO settings (key, value, note) VALUES (?, ?, ?)').bind(def[0], value, def[2]));
    }
    map[key] = value;
  });
  stmts.push(...touchStmts(c));
  await c.db.batch(stmts);
}

/* ---------- ค่าภายใน (ตาราง meta) ---------- */

export async function getMeta(c, key, fallback = '') {
  const r = await c.db.prepare('SELECT value FROM meta WHERE key = ?').bind(key).first();
  return r ? r.value : fallback;
}

export function setMetaStmt(c, key, value) {
  return c.db.prepare('INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = ?2').bind(key, String(value));
}

/** "ข้อมูลเปลี่ยนแล้ว" — แทน touch_: เวลาอัปเดตล่าสุด (แสดงบนหน้าเว็บรูปแบบ วว/ดด/ปปปป ชช:นน:วว) + ตัวนับรุ่นข้อมูล */
export function touchStmts(c) {
  return [
    setMetaStmt(c, 'LAST_UPDATE', fmtStamp(nowBkk())),
    setMetaStmt(c, 'DATA_GEN', String(Date.now()))
  ];
}

export async function touch(c) {
  await c.db.batch(touchStmts(c));
}

/* ---------- บันทึกประวัติแก้ไข (แทน sheet_(SH.EDIT_LOG).appendRow) ---------- */

export function editLogStmt(c, { editor, kind, sheet = '', row = null, ref = '', before = '', after = '', note = '', refId = null }) {
  return c.db.prepare(
    `INSERT INTO edit_log (at, editor, kind, source_sheet, source_row, ref, ref_id, before_data, after_data, note)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(nowBkk(), txt(editor), txt(kind), txt(sheet), row, txt(ref), refId, txt(before), txt(after), txt(note));
}
