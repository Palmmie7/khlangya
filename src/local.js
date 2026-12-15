/* ตัวคำนวณรายงานในเบราว์เซอร์ (แผนข้อ 7 ขั้นที่ 2) — รวมเป็น public/js/khlocal.js (window.KhLocal)
 *
 * รายงานที่รวมยอดทั้งคลังใช้ CPU เกินเพดานแผนฟรีเมื่อคำนวณใน Worker
 * เบราว์เซอร์จึงโหลดสำเนาข้อมูล (getSnapshot) ลงฐาน SQLite ในเครื่อง (sql.js) แล้วรันโค้ดรายงานชุดเดียวกับฝั่งเซิร์ฟเวอร์
 * ผลจึงตรงกับเซิร์ฟเวอร์ทุกช่อง (ชุดทดสอบ test/parity/local-engine.mjs) ซึ่งตรงกับระบบเดิมอยู่แล้ว
 *
 * ใช้:
 *   const eng = await KhLocal.create(initSqlJs, snapshot)   // snapshot = ผลของ getSnapshot
 *   eng.gen                                                // รุ่นข้อมูล — เทียบกับ getDataGen เพื่อรู้ว่าต้องโหลดใหม่
 *   await eng.run('getDashboard', 'คลังยา', user, [])      // user = ผู้ใช้ที่ล็อกอิน (whoAmI) */

import { clock } from './lib/util.js';
import { SCHEMA } from './generated/schema.js';
import { LOCAL_API } from './api/local-api.js';

export { LOCAL_API };
export const LOCAL_FNS = Object.keys(LOCAL_API);

/** ตัวแทน D1 แบบอ่านอย่างเดียว บนฐาน sql.js — รองรับ prepare().bind().all() / first() / raw() ที่โค้ดรายงานใช้ */
class Stmt {
  constructor(db, sql) { this.db = db; this.sql = sql; this.args = []; }
  bind(...args) {
    const s = new Stmt(this.db, this.sql);
    s.args = args.map(v => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v));
    return s;
  }
  rows() {
    const st = this.db.prepare(this.sql);
    try {
      if (this.args.length) st.bind(this.args);
      const out = [];
      while (st.step()) out.push(st.getAsObject());
      return out;
    } finally { st.free(); }
  }
  async all() { return { results: this.rows(), success: true, meta: {} }; }
  async first(col) {
    const r = this.rows()[0];
    if (!r) return null;
    return col === undefined ? r : r[col];
  }
  async raw() { return this.rows().map(r => Object.values(r)); }
  async run() { throw new Error('ฐานข้อมูลในเครื่องอ่านได้อย่างเดียว'); }
}

class ReadOnlyDb {
  constructor(db) { this.db = db; }
  prepare(sql) { return new Stmt(this.db, sql); }
  async batch(stmts) {
    if (stmts.some(s => !/^\s*(SELECT|WITH)\b/i.test(s.sql))) throw new Error('ฐานข้อมูลในเครื่องอ่านได้อย่างเดียว');
    return Promise.all(stmts.map(s => s.all()));
  }
}

const q = name => '"' + String(name).replace(/"/g, '""') + '"';

/** โหลดสำเนาข้อมูลทั้งหมด — ขอแผน (getSnapshotInfo) แล้วโหลดทุกชิ้นพร้อมกันทีละไม่เกิน 4 คำขอ
 *  call(fn, ...args) = ตัวเรียกเซิร์ฟเวอร์ของหน้าเว็บ (คืน data) · มีคนบันทึกระหว่างโหลด (gen ไม่ตรง) → โหลดใหม่ */
export async function loadSnapshot(call, opts = {}) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const info = await call('getSnapshotInfo');
    const got = new Array(info.parts.length);
    let next = 0;
    const worker = async () => {
      while (next < info.parts.length) {
        const i = next++;
        got[i] = await call('getSnapshotPart', info.parts[i]);
      }
    };
    await Promise.all(Array.from({ length: Math.min(opts.parallel || 4, info.parts.length) }, worker));
    if (got.some(p => p.gen !== info.gen)) continue;
    const tables = {};
    Object.keys(info.tables).forEach(t => { tables[t] = { cols: info.tables[t].cols, rows: [] }; });
    info.parts.forEach((segs, i) => segs.forEach((seg, k) => { tables[seg[0]].rows.push(...got[i].segs[k]); }));
    return { gen: info.gen, serverTime: info.serverTime, tables };
  }
  throw new Error('ข้อมูลเปลี่ยนระหว่างโหลดหลายครั้ง กรุณาลองใหม่');
}

/** สร้างฐานในเครื่องจากสำเนาข้อมูล — ชนิดคอลัมน์ตามโครงตารางจริง (ตัวเลข/ข้อความ/การปัดเศษ ได้ผลเหมือน D1) */
export async function create(initSqlJs, snapshot, opts = {}) {
  const SQL = await initSqlJs(opts.sqlJsConfig);
  const db = new SQL.Database();
  db.exec('BEGIN');
  Object.keys(snapshot.tables).forEach(t => {
    if (!SCHEMA[t]) return;
    const { cols, rows } = snapshot.tables[t];
    const pk = cols.filter(c => c[2]).map(c => q(c[0]));
    db.exec(`CREATE TABLE ${q(t)} (${cols.map(c => q(c[0]) + ' ' + (c[1] || '')).join(', ')}${pk.length ? ', PRIMARY KEY (' + pk.join(', ') + ')' : ''})`);
    if (!rows.length) return;
    const ins = db.prepare(`INSERT INTO ${q(t)} VALUES (${cols.map(() => '?').join(', ')})`);
    rows.forEach(r => { ins.run(r); });
    ins.free();
  });
  /* ดัชนีเดียวกับฐานจริงสำหรับตารางรับ-จ่าย (รายงานค้นตามรายการ/Lot) */
  [['stock_in', 'store, item_code, lot_no'], ['stock_out', 'store, item_code, lot_no'], ['temp_logs', 'point_code, date']]
    .filter(([t]) => snapshot.tables[t]).forEach(([t, cols]) => db.exec(`CREATE INDEX i_${t} ON ${t} (${cols})`));
  db.exec('COMMIT');

  /* นาฬิกาเครื่องอาจตั้งผิด — ใช้เวลาเซิร์ฟเวอร์ตอนส่งสำเนาเป็นฐาน */
  if (snapshot.serverTime && opts.syncClock !== false) clock.offset = snapshot.serverTime - Date.now();

  const shim = new ReadOnlyDb(db);
  return {
    gen: snapshot.gen,
    db: shim,
    /** รันคำสั่งรายงาน — c เหมือนฝั่งเซิร์ฟเวอร์ แต่ฐานข้อมูลเป็นสำเนาในเครื่อง */
    async run(fn, store, user, args) {
      if (!Object.prototype.hasOwnProperty.call(LOCAL_API, fn)) throw new Error('คำสั่ง ' + fn + ' ไม่ได้คำนวณในเครื่อง');
      const c = { db: shim, env: {}, store, user, origin: opts.origin || '' };
      return LOCAL_API[fn](c, ...(args || []));
    },
    close() { db.close(); }
  };
}
