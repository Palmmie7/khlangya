/* สำรองข้อมูลไป Google Sheets ทุกคืน — แทน Backup.gs (แผนข้อ 6 "ชีตดึงข้อมูลเอง")
 *
 * สคริปต์ในชีตสำรอง (backup-sheet/) ดึงข้อมูลจาก /api ด้วย "กุญแจสำรองข้อมูล" ที่ผู้ดูแลสร้างในระบบ
 * แล้วเขียนเป็นไฟล์หน้าตาเดียวกับระบบเดิม (ชื่อชีต หัวคอลัมน์ไทย ลำดับคอลัมน์) แยกไฟล์ต่อคลัง
 * → ไฟล์สำรองดาวน์โหลดเป็น Excel แล้วนำเข้าคืนด้วย npm run import:gas ได้ทันที
 *
 * Worker ส่งข้อมูลทีละชิ้นราว 100 KB (CPU ราว 2 ms ต่อชิ้น) — งานเขียนชีตไปตกที่ GAS ซึ่งมีเวลา 6 นาที
 * กุญแจเก็บเฉพาะค่าแฮช (meta BACKUP_KEY) แสดงให้ผู้ดูแลเห็นครั้งเดียวตอนสร้าง */

import { AppError, nowBkk, nowMs, num, RawJson, STORE_DEFAULT, STORES, txt } from '../lib/util.js';
import { fmtStamp } from '../lib/dates.js';
import { getMeta, setMetaStmt } from '../lib/settings.js';
import { assertRole } from './guard.js';
import { SPECS } from '../import/gas.js';
import { SHEET_HEADERS } from '../generated/sheet-headers.js';

const PART_BYTES = 100 * 1024;
const MAX_SEGS = 8;
const MAX_LIMIT = 5000;
const enc = new TextEncoder();
const sha256 = async s => [...new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(s)))].map(b => b.toString(16).padStart(2, '0')).join('');
const specOf = t => SPECS.find(s => s.table === t);

/** ตรวจกุญแจ — ผิดตอบเหมือนกันทุกกรณี ไม่บอกว่ามีกุญแจหรือยัง */
async function assertKey(c, key) {
  const k = txt(key);
  const saved = await getMeta(c, 'BACKUP_KEY', '');
  if (!saved || !/^[0-9a-f]{40}$/.test(k) || await sha256(k) !== saved) throw new AppError('กุญแจสำรองข้อมูลไม่ถูกต้อง');
}

/* ============ ฝั่งผู้ดูแล (ต้องเข้าสู่ระบบ) ============ */

/** สร้างกุญแจใหม่ (กุญแจเก่าใช้ไม่ได้ทันที) — แสดงครั้งเดียว ให้คัดลอกไปใส่ในชีตสำรอง */
export async function createBackupKey(c) {
  const me = assertRole(c, ['Admin']);
  const key = (crypto.randomUUID() + crypto.randomUUID()).replace(/-/g, '').slice(0, 40);
  await c.db.batch([
    setMetaStmt(c, 'BACKUP_KEY', await sha256(key)),
    setMetaStmt(c, 'BACKUP_KEY_INFO', JSON.stringify({ at: fmtStamp(nowBkk()), by: me.name }))
  ]);
  return { key, url: c.origin || '', message: 'สร้างกุญแจสำรองข้อมูลแล้ว — คัดลอกไปใส่ในชีตสำรองตอนนี้ ระบบจะไม่แสดงกุญแจนี้อีก' };
}

/** สถานะการสำรอง — รูปแบบเดียวกับ getBackupStatus เดิม (ไม่มีรายการไฟล์ใน Drive เพราะไฟล์อยู่ฝั่งชีตสำรอง) */
export async function getBackupStatus(c) {
  assertRole(c, ['Admin', 'Editor']);
  const [last, info] = await Promise.all([getMeta(c, 'LAST_BACKUP', 'null'), getMeta(c, 'BACKUP_KEY_INFO', 'null')]);
  const parse = s => { try { return JSON.parse(s || 'null'); } catch { return null; } };
  const lastObj = parse(last), keyInfo = parse(info);
  return {
    auto: { enabled: !!keyInfo, count: keyInfo ? 1 : 0 },
    key: keyInfo,
    last: lastObj,
    folderUrl: lastObj && lastObj.folderUrl ? lastObj.folderUrl : '',
    files: [],
    total: 0
  };
}

const VIA_SHEET = 'ระบบใหม่สำรองจากชีตสำรอง (Google Sheets) ทุกคืน — สำรองทันทีหรือเปิด/ปิดการตั้งเวลา ทำที่เมนู "สำรองข้อมูล" ในชีตสำรอง';
export async function createManualBackup(c) { assertRole(c, ['Admin']); throw new AppError(VIA_SHEET); }
export async function setAutoBackup(c) { assertRole(c, ['Admin']); throw new AppError(VIA_SHEET); }

/* ============ ฝั่งชีตสำรอง (ใช้กุญแจแทนการเข้าสู่ระบบ) ============ */

/** ตารางของแต่ละไฟล์ — ไฟล์คลังยามีตารางที่ใช้ร่วม (ผู้ใช้ ตั้งค่า อุณหภูมิ ประวัติ) เหมือนระบบเดิม */
function fileTables(store) {
  return SPECS.filter(s => (store === STORE_DEFAULT ? true : !s.shared));
}
const whereOf = (spec, store) => (spec.shared ? '' : ' WHERE store = ' + "'" + store.replace(/'/g, "''") + "'");

/** แผนการสำรอง — ไฟล์ละคลัง แต่ละชีต: ชื่อ หัวคอลัมน์ ชนิดคอลัมน์ และชิ้นข้อมูลที่ต้องขอ */
export async function backupInfo(c, key) {
  await assertKey(c, key);
  const jobs = [];
  STORES.forEach(store => fileTables(store).forEach(spec => jobs.push({ store, spec })));
  const r = await c.db.prepare('SELECT ' + jobs.map((j, i) =>
    `(SELECT COUNT(*) FROM ${j.spec.table}${whereOf(j.spec, j.store)}) AS n${i}, ` +
    `(SELECT COALESCE(SUM(length(json_array(${j.spec.cols.map(x => x[0]).join(', ')}))), 0) FROM ${j.spec.table}${whereOf(j.spec, j.store)}) AS b${i}`
  ).join(', ')).first();
  const files = STORES.map(store => ({ store, main: store === STORE_DEFAULT, sheets: [] }));
  const parts = [];
  let cur = null;
  jobs.forEach((j, i) => {
    const n = num(r['n' + i]), bytes = num(r['b' + i]);
    files.find(f => f.store === j.store).sheets.push({
      table: j.spec.table, sheet: j.spec.sheet, headers: SHEET_HEADERS[j.spec.sheet], types: j.spec.cols.map(x => x[1]), rows: n
    });
    const per = Math.max(1, Math.min(MAX_LIMIT, Math.floor(PART_BYTES / Math.max(1, bytes / Math.max(1, n)))));
    for (let off = 0; off < n; off += per) {
      const b = bytes / n * Math.min(per, n - off);
      if (!cur || cur.bytes + b > PART_BYTES || cur.segs.length >= MAX_SEGS) parts.push(cur = { segs: [], bytes: 0 });
      cur.segs.push([j.spec.table, j.store, off, per]);
      cur.bytes += b;
    }
  });
  /* ไฟล์ของคลังที่ยังไม่มีรายการเลย (หน่วยงานที่ใช้คลังเดียว) ไม่ต้องสร้าง */
  const used = files.filter(f => f.main || f.sheets.some(s => s.rows > 0));
  return {
    gen: await getMeta(c, 'DATA_GEN', '0'), serverTime: nowMs(),
    org: (await c.db.prepare(`SELECT value FROM settings WHERE key = 'ชื่อหน่วยบริการ'`).first() || {}).value || '',
    files: used, parts: parts.map(p => p.segs).filter(segs => segs.every(s => used.some(f => f.store === s[1])))
  };
}

/** ข้อมูลหนึ่งชิ้น — segs = [[ตาราง, คลัง, เริ่ม, จำนวนแถว], ...] ตามแผน · แถวเป็นอาร์เรย์ตามลำดับคอลัมน์ของชีตเดิม */
export async function backupPart(c, key, segs) {
  await assertKey(c, key);
  if (!Array.isArray(segs) || !segs.length || segs.length > MAX_SEGS) throw new AppError('คำขอข้อมูลไม่ถูกต้อง');
  const stmts = segs.map(s => {
    const [t, store, off, lim] = Array.isArray(s) ? s : [];
    const spec = specOf(t);
    if (!spec || !STORES.includes(store) || !Number.isInteger(off) || off < 0 || !Number.isInteger(lim) || lim < 1 || lim > MAX_LIMIT) {
      throw new AppError('คำขอข้อมูลไม่ถูกต้อง');
    }
    return c.db.prepare(`SELECT json_group_array(json_array(${spec.cols.map(x => x[0]).join(', ')})) AS j FROM
        (SELECT * FROM ${t}${whereOf(spec, store)} ORDER BY rowid LIMIT ${lim} OFFSET ${off})`);
  });
  const [gen, ...res] = await c.db.batch([c.db.prepare(`SELECT value FROM meta WHERE key = 'DATA_GEN'`), ...stmts]);
  const g = gen.results[0] ? String(gen.results[0].value) : '0';
  return new RawJson('{"gen":' + JSON.stringify(g) + ',"segs":[' + res.map(x => x.results[0].j).join(',') + ']}');
}

/** ชีตสำรองแจ้งว่าสำรองเสร็จ — แสดงบนแดชบอร์ด ("สำรองล่าสุด") */
export async function backupDone(c, key, info) {
  await assertKey(c, key);
  const i = info || {};
  const url = txt(i.folderUrl);
  const last = {
    type: txt(i.type) === 'manual' ? 'manual' : 'daily',
    label: txt(i.type) === 'manual' ? 'สำรองด้วยตนเอง (ชีตสำรอง)' : 'รายวัน (ชีตสำรอง)',
    at: fmtStamp(nowBkk()), by: 'ชีตสำรอง', rows: num(i.rows),
    folderUrl: /^https:\/\/(drive|docs)\.google\.com\//.test(url) ? url : ''
  };
  await c.db.batch([setMetaStmt(c, 'LAST_BACKUP', JSON.stringify(last))]);
  return { ok: true, at: last.at };
}
