/* แปลงไฟล์ Excel ที่ดาวน์โหลดจาก Google Sheets ของระบบเดิม (GAS) เป็นแถวของตารางใหม่
 *
 * ใช้ได้ทั้งบนเครื่อง (tools/import-gas.mjs) และในเบราว์เซอร์ (หน้า "ย้ายข้อมูลจากระบบเดิม" ในเฟส 7)
 * จึงไม่ import อะไรเลย — ผู้เรียกส่งไลบรารี SheetJS (XLSX) เข้ามาเอง
 *
 * กติกา (docs/ข้อมูลและการนำเข้า.md ข้อ 4–5)
 *   - อ่านตามตำแหน่งคอลัมน์ตาม SHEET_DEFS ของ Config.gs ไม่ใช่ตามหัวคอลัมน์
 *   - ค่าข้อความเก็บตามเดิม · วันที่ 'ปปปป-ดด-วว' · เวลาบันทึก 'ปปปป-ดด-วว ชช:นน:วว'
 *   - คอลัมน์เวลาบันทึก (ชนิด stamp) ช่องที่ Google Sheets แปลงเป็นวันที่ไปแล้ว = วัน-เดือนสลับ ต้องสลับกลับ
 *   - ไม่ทิ้งแถวเงียบ ๆ ทุกการแก้และการข้ามลงรายงาน
 */

export const STORE_DRUG = 'คลังยา';
export const STORE_SUP = 'คลังเวชภัณฑ์';

/* ---------- อ่านไฟล์ ---------- */

/** อ่านสมุดงานเป็น { ชื่อชีต: แถว[][] } ค่าแต่ละช่องเป็น null | string | number | boolean | { date: {y,m,d,H,M,S} }
 *  วันที่อ่านจากเลขลำดับวันของ Excel โดยตรง ไม่ผ่าน Date ของเครื่อง จึงไม่เพี้ยนตามเขตเวลา */
export function readWorkbook(XLSX, data) {
  const wb = XLSX.read(data, { type: data instanceof ArrayBuffer ? 'array' : 'buffer', cellNF: true, cellDates: false });
  const out = {};
  for (const name of wb.SheetNames) {
    const ws = wb.Sheets[name];
    if (!ws['!ref']) { out[name] = []; continue; }
    const r = XLSX.utils.decode_range(ws['!ref']);
    const rows = [];
    for (let R = r.s.r; R <= r.e.r; R++) {
      const row = [];
      for (let C = r.s.c; C <= r.e.c; C++) {
        const c = ws[XLSX.utils.encode_cell({ r: R, c: C })];
        row.push(cellValue(XLSX, c));
      }
      rows.push(row);
    }
    out[name] = rows;
  }
  return out;
}

function cellValue(XLSX, c) {
  if (!c || c.v === undefined || c.v === null) return null;
  if (c.t === 'n') {
    if (c.z && XLSX.SSF.is_date(c.z)) {
      const p = XLSX.SSF.parse_date_code(c.v);
      return { date: { y: p.y, m: p.m, d: p.d, H: p.H, M: p.M, S: Math.round(p.S) }, serial: c.v };
    }
    return c.v;
  }
  if (c.t === 's') return c.v;
  if (c.t === 'b') return !!c.v;
  return null;   // ช่องผิดพลาด (#N/A ฯลฯ)
}

/* ---------- แปลงค่า ---------- */

const pad = n => String(n).padStart(2, '0');
const ymd = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;
const isDate = v => v && typeof v === 'object' && v.date;
const validYmd = (y, m, d) => m >= 1 && m <= 12 && d >= 1 && d <= new Date(Date.UTC(y, m, 0)).getUTCDate();

/** ปี พ.ศ. → ค.ศ. */
const ce = y => (y > 2400 ? y - 543 : y);

/** ข้อความ วว/ดด/ปปปป [ชช:นน[:วว]] → ส่วนประกอบ (null ถ้าอ่านไม่ได้) */
export function parseThaiText(s) {
  const m = String(s).trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[ T]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (!m) return null;
  const y = ce(+m[3]), mo = +m[2], d = +m[1];
  if (!validYmd(y, mo, d)) return null;
  return { y, m: mo, d, H: m[4] === undefined ? null : +m[4], M: m[5] === undefined ? null : +m[5], S: m[6] === undefined ? 0 : +m[6] };
}

/** ข้อความ ปปปป-ดด-วว [ชช:นน:วว] (ISO) */
function parseIsoText(s) {
  const m = String(s).trim().match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/);
  if (!m) return null;
  const y = ce(+m[1]), mo = +m[2], d = +m[3];
  if (!validYmd(y, mo, d)) return null;
  return { y, m: mo, d, H: m[4] === undefined ? null : +m[4], M: m[5] === undefined ? null : +m[5], S: m[6] === undefined ? 0 : +m[6] };
}

function fmtParts(p, withTime) {
  const day = ymd(p.y, p.m, p.d);
  if (!withTime || p.H === null || p.H === undefined) return day;
  return `${day} ${pad(p.H)}:${pad(p.M || 0)}:${pad(p.S || 0)}`;
}

/** เวลาในช่องวันที่ของ Excel มีหรือไม่ (เที่ยงคืนพอดีถือว่าไม่มี) */
const hasTime = p => (p.H || 0) + (p.M || 0) + (p.S || 0) > 0;

/** ตัวแปลงตามชนิดคอลัมน์ — คืน { v, fix? , bad? } */
export const CONVERT = {
  text(v) {
    if (v === null) return { v: '' };
    if (isDate(v)) {
      const p = v.date;
      return { v: `${pad(p.d)}/${pad(p.m)}/${p.y}`, fix: 'ช่องข้อความเป็นวันที่ — แปลงกลับเป็นข้อความ วว/ดด/ปปปป' };
    }
    if (typeof v === 'number') return { v: Number.isInteger(v) ? String(v) : String(v) };
    if (typeof v === 'boolean') return { v: v ? 'TRUE' : 'FALSE' };
    return { v: String(v).trim() };
  },
  num(v) {
    if (v === null || v === '') return { v: null };
    if (typeof v === 'number') return { v };
    if (isDate(v)) return { v: null, bad: 'ช่องตัวเลขเป็นวันที่' };
    const n = Number(String(v).replace(/,/g, '').trim());
    if (String(v).trim() === '') return { v: null };
    return Number.isFinite(n) ? { v: n, fix: 'ตัวเลขที่เป็นข้อความ' } : { v: null, bad: `ช่องตัวเลขอ่านไม่ได้: "${String(v).slice(0, 30)}"` };
  },
  int(v) {
    const r = CONVERT.num(v);
    if (r.v !== null && !Number.isInteger(r.v)) return { v: Math.round(r.v), fix: 'ปัดเป็นจำนวนเต็ม' };
    return r;
  },
  /** วันที่ที่ระบบเดิมเขียนเป็นวันที่จริง (วันที่รับ วันที่จ่าย วันหมดอายุ) — ไม่สลับ */
  date(v) {
    if (v === null || v === '') return { v: '' };
    if (isDate(v)) {
      const p = v.date;
      if (p.y > 2400) return { v: ymd(ce(p.y), p.m, p.d), fix: 'ปี พ.ศ. ในช่องวันที่ → ค.ศ.' };
      return { v: ymd(p.y, p.m, p.d) };
    }
    const p = parseThaiText(v) || parseIsoText(v);
    if (p) return { v: ymd(p.y, p.m, p.d), fix: 'วันที่เป็นข้อความ วว/ดด/ปปปป' };
    return { v: '', bad: `วันที่อ่านไม่ได้: "${String(v).slice(0, 30)}"` };
  },
  /** เวลาบันทึกที่ระบบเดิมเขียนเป็นข้อความ — ช่องที่กลายเป็นวันที่แล้ว = วัน-เดือนสลับ */
  stamp(v) {
    if (v === null || v === '') return { v: '' };
    if (isDate(v)) {
      const p = v.date;
      if (p.d <= 12 && validYmd(ce(p.y), p.d, p.m)) {
        return { v: fmtParts({ ...p, y: ce(p.y), m: p.d, d: p.m, H: hasTime(p) ? p.H : null }, true), swap: true };
      }
      return { v: fmtParts({ ...p, y: ce(p.y), H: hasTime(p) ? p.H : null }, true), bad: 'ช่องเวลาบันทึกเป็นวันที่แต่สลับกลับไม่ได้ (วันเกิน 12) — ใช้ตามที่อ่านได้' };
    }
    const p = parseThaiText(v) || parseIsoText(v);
    if (p) return { v: fmtParts(p, true) };
    return { v: String(v).trim(), bad: `เวลาบันทึกอ่านไม่ได้: "${String(v).slice(0, 30)}" — เก็บข้อความเดิม` };
  },
  /** รอบเดือน → 'ปปปป-ดด' */
  month(v) {
    /* ข้อความ 'ปปปป-ดด' (ไฟล์สำรองจากระบบใหม่ — ระบบเดิมชีตแปลงเป็นวันที่เอง) */
    const t = typeof v === 'string' ? v.trim().match(/^(\d{4})-(\d{2})$/) : null;
    if (t && +t[2] >= 1 && +t[2] <= 12) return { v: `${t[1]}-${t[2]}` };
    const r = CONVERT.date(v);
    return { ...r, v: r.v ? r.v.slice(0, 7) : '' };
  },
  /** เวลา ชช:นน */
  time(v) {
    if (v === null || v === '') return { v: '' };
    if (isDate(v)) return { v: `${pad(v.date.H)}:${pad(v.date.M)}` };
    if (typeof v === 'number' && v >= 0 && v < 1) {
      const mins = Math.round(v * 1440);
      return { v: `${pad(Math.floor(mins / 60) % 24)}:${pad(mins % 60)}` };
    }
    const m = String(v).trim().match(/^(\d{1,2}):(\d{2})/);
    return m ? { v: `${pad(+m[1])}:${m[2]}` } : { v: String(v).trim(), bad: `เวลาอ่านไม่ได้: "${String(v).slice(0, 20)}"` };
  },
  /** ใช่/ไม่ → 1/0 */
  yesno(v) {
    const s = CONVERT.text(v).v;
    return { v: s === 'ใช่' || s.toUpperCase() === 'TRUE' ? 1 : 0 };
  }
};

/* ---------- โครงคอลัมน์ของแต่ละชีต (ลำดับตาม SHEET_DEFS ใน Config.gs) ---------- */

const T = (...names) => names.map(n => [n, 'text']);

export const SPECS = [
  { table: 'settings', sheet: 'ตั้งค่าระบบ', shared: true, cols: [['key', 'text'], ['value', 'text'], ['note', 'text']] },
  {
    table: 'users', sheet: 'ผู้ใช้งานระบบ', shared: true, cols: [
      ['username', 'text'], ['name', 'text'], ['position', 'text'], ['role', 'text'],
      ['pass_hash', 'text'], ['salt', 'text'], ['status', 'text'], ['must_change', 'yesno'],
      ['created_at', 'stamp'], ['last_seen', 'stamp'], ['stores', 'text'], ['request_note', 'text']
    ]
  },
  {
    table: 'items', sheet: 'รายการยาและวัสดุ', cols: [
      ['code', 'text'], ['name', 'text'], ['category', 'text'], ['pack_size', 'text'], ['pack_unit', 'text'],
      ['pack_qty', 'num'], ['base_unit', 'text'], ['central_seq', 'int'], ['central_name', 'text'],
      ['cost_pack', 'num'], ['cost_base', 'num'], ['last_in_date', 'stamp'], ['status', 'text'], ['note', 'text'],
      ['updated_at', 'stamp'], ['updated_by', 'text'], ['central_price', 'num'], ['central_rate', 'num'],
      ['central_ref', 'text'], ['aliases', 'text'], ['drug_group', 'text'], ['track_lot', 'text']
    ]
  },
  {
    table: 'central_catalog', sheet: 'รายการเบิกส่วนกลาง', cols: [
      ['fiscal_year', 'int'], ['seq', 'int'], ['name', 'text'], ['size', 'text'], ['category', 'text'],
      ['matched_code', 'text'], ['match_status', 'text'], ['imported_at', 'stamp']
    ]
  },
  {
    table: 'stock_in', sheet: 'บันทึกรับเข้า', cols: [
      ['date', 'date'], ['item_code', 'text'], ['item_name', 'text'], ['lot_no', 'text'], ['exp_date', 'date'],
      ['qty_base', 'num'], ['unit_entered', 'text'], ['qty_entered', 'num'], ['cost_pack', 'num'], ['cost_base', 'num'],
      ['amount', 'num'], ['received_from', 'text'], ['req_no', 'text'], ['in_type', 'text'], ['note', 'text'],
      ['batch_no', 'text'], ['recorded_by', 'text'], ['recorded_at', 'stamp'], ['updated_at', 'stamp'], ['updated_by', 'text'],
      ['requested_qty', 'num'], ['unit_qty', 'num'], ['pay_doc_no', 'text'], ['pay_doc_date', 'date']
    ]
  },
  {
    /* วันหมดอายุในบันทึกเบิกจ่ายปนสองรูปแบบ — อ่านไว้ก่อน แล้วยึดตามบันทึกรับเข้าของ Lot เดียวกัน (fixOutExpiry) */
    table: 'stock_out', sheet: 'บันทึกเบิกจ่าย', cols: [
      ['date', 'date'], ['item_code', 'text'], ['item_name', 'text'], ['lot_no', 'text'], ['exp_date', 'date'],
      ['qty_base', 'num'], ['unit_entered', 'text'], ['qty_entered', 'num'], ['out_type', 'text'], ['issued_to', 'text'],
      ['disposal_no', 'text'], ['cost_base', 'num'], ['amount', 'num'], ['note', 'text'], ['batch_no', 'text'],
      ['recorded_by', 'text'], ['recorded_at', 'stamp'], ['updated_at', 'stamp'], ['updated_by', 'text']
    ]
  },
  {
    table: 'batches', sheet: 'ทะเบียนชุดบันทึก', cols: [
      ['batch_no', 'text'], ['kind', 'text'], ['txn_date', 'stamp'], ['period', 'month'], ['row_count', 'int'],
      ['amount', 'num'], ['recorded_by', 'text'], ['recorded_at', 'stamp'], ['status', 'text'], ['note', 'text']
    ]
  },
  {
    table: 'disposals', sheet: 'ทะเบียนใบตัดจำหน่าย', cols: [
      ['doc_no', 'text'], ['doc_date', 'date'], ['disposal_type', 'text'], ['reason', 'text'], ['proposer', 'text'],
      ['proposer_pos', 'text'], ['approver', 'text'], ['approver_pos', 'text'], ['approved_date', 'date'],
      ['item_count', 'int'], ['amount', 'num'], ['attachment', 'text'], ['status', 'text'], ['recorded_by', 'text'],
      ['recorded_at', 'stamp']
    ]
  },
  {
    table: 'requisitions', sheet: 'ใบเบิกส่วนกลาง', cols: [
      ['req_no', 'text'], ['fiscal_year', 'int'], ['round_no', 'int'], ['month_start', 'month'], ['month_end', 'month'],
      ['doc_date', 'date'], ['status', 'text'], ['item_count', 'int'], ['prepared_by', 'text'], ['recorded_at', 'stamp'],
      ['note', 'text'], ['cover_json', 'text']
    ]
  },
  {
    table: 'requisition_lines', sheet: 'ใบเบิกส่วนกลาง-รายการ', cols: [
      ['req_no', 'text'], ['seq', 'int'], ['item_code', 'text'], ['item_name', 'text'], ['size', 'text'], ['category', 'text'],
      ['received', 'num'], ['used', 'num'], ['remain', 'num'], ['req_qty', 'num'], ['pack_unit', 'text'], ['note', 'text']
    ]
  },
  {
    table: 'counts', sheet: 'บันทึกตรวจนับสต็อก', cols: [
      ['period', 'month'], ['count_date', 'date'], ['item_code', 'text'], ['item_name', 'text'], ['category', 'text'],
      ['lot_no', 'text'], ['exp_date', 'date'], ['base_unit', 'text'], ['system_qty', 'num'], ['counted_qty', 'num'],
      ['diff', 'num'], ['adjusted', 'text'], ['note', 'text'], ['batch_no', 'text'], ['recorded_by', 'text'],
      ['recorded_at', 'stamp']
    ]
  },
  {
    table: 'fiscal_summary', sheet: 'สรุปรายปีงบประมาณ', cols: [
      ['fiscal_year', 'int'], ['item_code', 'text'], ['item_name', 'text'], ['category', 'text'], ['drug_group', 'text'],
      ['pack_unit', 'text'], ['pack_qty', 'num'], ['base_unit', 'text'], ['carry_in', 'num'], ['in_qty', 'num'],
      ['use_qty', 'num'], ['loss_qty', 'num'], ['transfer_qty', 'num'], ['end_base', 'num'], ['end_pack', 'num'],
      ['use_pack', 'num'], ['avg_use_pack', 'num'], ['in_value', 'num'], ['use_value', 'num'], ['loss_value', 'num'],
      ['end_value', 'num'], ['closed_at', 'stamp'], ['closed_by', 'text']
    ]
  },
  {
    table: 'monthly_value', sheet: 'สรุปมูลค่ารายเดือน', cols: [
      ['month', 'month'], ['open_value', 'num'], ['in_value', 'num'], ['use_value', 'num'], ['loss_expired', 'num'],
      ['loss_damaged', 'num'], ['loss_lost', 'num'], ['loss_total', 'num'], ['transfer_value', 'num'], ['close_value', 'num'],
      ['warned_value', 'num'], ['loss_pct', 'num'], ['closed_at', 'stamp'], ['closed_by', 'text']
    ]
  },
  {
    table: 'temp_points', sheet: 'ทะเบียนจุดวัดอุณหภูมิ', shared: true, cols: [
      ['point_code', 'text'], ['point_type', 'text'], ['name', 'text'], ['location', 'text'], ['v1_name', 'text'],
      ['v1_unit', 'text'], ['v1_min', 'num'], ['v1_max', 'num'], ['v2_enabled', 'text'], ['v2_name', 'text'],
      ['v2_unit', 'text'], ['v2_min', 'num'], ['v2_max', 'num'], ['rounds', 'text'], ['pin_hash', 'text'],
      ['pin_salt', 'text'], ['qr_token', 'text'], ['qr_enabled', 'text'], ['status', 'text'], ['detail', 'text'],
      ['created_at', 'stamp'], ['created_by', 'text'], ['updated_at', 'stamp'], ['updated_by', 'text'], ['round_times', 'text']
    ]
  },
  {
    table: 'temp_recorders', sheet: 'ทะเบียนผู้บันทึกอุณหภูมิ', shared: true, cols: [
      ['recorder_code', 'text'], ['name', 'text'], ['position', 'text'], ['pin_hash', 'text'], ['pin_salt', 'text'],
      ['status', 'text'], ['record_count', 'int'], ['last_record_at', 'stamp'], ['created_at', 'stamp'], ['created_by', 'text']
    ]
  },
  {
    table: 'temp_logs', sheet: 'บันทึกอุณหภูมิ', shared: true, cols: [
      ['date', 'date'], ['time', 'time'], ['session', 'text'], ['point_type', 'text'], ['point_code', 'text'],
      ['point_name', 'text'], ['location', 'text'], ['v1_name', 'text'], ['v1', 'num'], ['v1_unit', 'text'],
      ['v1_status', 'text'], ['v2_name', 'text'], ['v2', 'num'], ['v2_unit', 'text'], ['v2_status', 'text'],
      ['status', 'text'], ['note', 'text'], ['recorded_by', 'text'], ['channel', 'text'], ['recorded_at', 'stamp']
    ]
  },
  { table: 'qr_log', sheet: 'ประวัติบันทึกผ่าน QR', shared: true, cols: [['at', 'stamp'], ...T('point_code', 'point_name', 'result', 'recorder_name', 'detail')] },
  {
    table: 'edit_log', sheet: 'ประวัติแก้ไขข้อมูล', shared: true, cols: [
      ['at', 'stamp'], ['editor', 'text'], ['kind', 'text'], ['source_sheet', 'text'], ['source_row', 'int'],
      ['ref', 'text'], ['before_data', 'text'], ['after_data', 'text'], ['note', 'text']
    ]
  },
  {
    table: 'import_log', sheet: 'ประวัตินำเข้าทะเบียน', shared: true, cols: [
      ['at', 'stamp'], ['by_name', 'text'], ['fiscal_year', 'int'], ['file_name', 'text'],
      ['added', 'int'], ['updated', 'int'], ['skipped', 'int'], ['note', 'text']
    ]
  },
  { table: 'point_log', sheet: 'ประวัติจัดการจุดวัด', shared: true, cols: [['at', 'stamp'], ...T('action', 'point_code', 'before_data', 'after_data', 'by_name')] }
];

/** คอลัมน์ที่ห้ามว่าง (ตาราง NOT NULL ที่ไม่มีค่าตั้งต้น) — ว่างแล้วข้ามแถวและลงรายงาน */
const REQUIRED = {
  users: ['username', 'pass_hash', 'salt', 'role'],
  items: ['code', 'name'],
  central_catalog: ['fiscal_year', 'name'],
  stock_in: ['date', 'item_code', 'qty_base'],
  stock_out: ['date', 'item_code', 'qty_base'],
  batches: ['batch_no'],
  disposals: ['doc_no'],
  requisitions: ['req_no'],
  requisition_lines: ['req_no'],
  counts: ['item_code'],
  fiscal_summary: ['fiscal_year', 'item_code'],
  monthly_value: ['month'],
  temp_points: ['point_code'],
  temp_recorders: ['recorder_code'],
  temp_logs: ['date', 'point_code'],
  settings: ['key']
};

/** ค่าตั้งต้นของคอลัมน์ NOT NULL ที่อาจว่างในชีต */
const DEFAULTS = { items: { pack_qty: 1, status: 'ใช้งาน' }, users: { status: 'ใช้งาน' } };

/* ---------- รายงาน ---------- */

function newReport() {
  return { files: [], tables: {}, notes: [], problems: [] };
}

function note(rep, table, kind, detail, where) {
  const t = rep.tables[table] || (rep.tables[table] = { read: 0, kept: 0, skipped: 0, events: {} });
  const e = t.events[kind] || (t.events[kind] = { count: 0, examples: [], detail });
  e.count++;
  if (e.examples.length < 5 && where) e.examples.push(where);
}

/* ---------- แปลงทั้งสมุดงาน ---------- */

/** ระบุว่าไฟล์เป็นของคลังไหน: ไฟล์หลักมีชีตผู้ใช้ · ไฟล์คลังเวชภัณฑ์มีรหัสรายการขึ้นต้น SUP- */
export function identifyStore(sheets) {
  if (sheets['ผู้ใช้งานระบบ']) return { store: STORE_DRUG, main: true };
  const items = sheets['รายการยาและวัสดุ'] || [];
  const firstCode = (items.slice(1).find(r => r && r[0]) || [])[0];
  if (String(firstCode || '').startsWith('SUP-')) return { store: STORE_SUP, main: false };
  return null;
}

/**
 * แปลงหลายไฟล์ → { rows: { ตาราง: [แถว] }, report }
 * files: [{ name, sheets }] จาก readWorkbook
 */
export function convert(files) {
  const rep = newReport();
  const rows = {};
  const seen = {};
  for (const f of files) {
    const id = identifyStore(f.sheets);
    if (!id) { rep.problems.push(`ไม่รู้ว่าไฟล์ "${f.name}" เป็นของคลังไหน — ข้าม`); continue; }
    if (seen[id.store]) { rep.problems.push(`มีไฟล์ของ${id.store}มากกว่าหนึ่งไฟล์ ("${seen[id.store]}" และ "${f.name}") — ใช้ไฟล์แรก`); continue; }
    seen[id.store] = f.name;
    rep.files.push({ name: f.name, store: id.store, main: id.main, sheets: Object.keys(f.sheets).length });

    for (const spec of SPECS) {
      if (spec.shared && !id.main) continue;
      const data = f.sheets[spec.sheet];
      if (!data) {
        if (spec.shared || spec.table !== 'settings') rep.notes.push(`${id.store}: ไม่มีชีต "${spec.sheet}"`);
        continue;
      }
      const out = rows[spec.table] || (rows[spec.table] = []);
      convertSheet(spec, data, spec.shared ? null : id.store, out, rep);
    }
  }
  if (!seen[STORE_DRUG]) rep.problems.push('ไม่พบไฟล์หลัก (ไฟล์ที่มีชีต "ผู้ใช้งานระบบ")');

  fixOutExpiry(rows, rep);
  const check = compareLotReport(files, rows, rep);
  return { rows, report: rep, check };
}

function convertSheet(spec, data, store, out, rep) {
  const t = rep.tables[spec.table] || (rep.tables[spec.table] = { read: 0, kept: 0, skipped: 0, events: {} });
  const where = r => `${store ? store + ' ' : ''}${spec.sheet} แถว ${r}`;
  for (let i = 1; i < data.length; i++) {
    const raw = data[i] || [];
    if (!raw.some(v => v !== null && v !== '')) continue;   // แถวว่าง
    t.read++;
    const srcRow = i + 1;
    const rec = store ? { store } : {};
    spec.cols.forEach(([field, type], c) => {
      const r = CONVERT[type](c < raw.length ? raw[c] : null);
      rec[field] = r.v;
      if (r.swap) note(rep, spec.table, `สลับวัน-เดือนกลับ: ${field}`, 'ช่องเวลาบันทึกที่ Google Sheets แปลงเป็นวันที่แบบเดือน/วัน', where(srcRow));
      if (r.fix) note(rep, spec.table, `${r.fix}: ${field}`, null, where(srcRow));
      if (r.bad) note(rep, spec.table, `${r.bad}`, null, where(srcRow));
    });
    const extra = raw.slice(spec.cols.length).filter(v => v !== null && v !== '').length;
    if (extra) note(rep, spec.table, 'มีค่าเกินจำนวนคอลัมน์ที่รู้จัก — ไม่นำเข้า', null, where(srcRow));

    const d = DEFAULTS[spec.table] || {};
    for (const k of Object.keys(d)) if (rec[k] === null || rec[k] === '') rec[k] = d[k];

    const missing = (REQUIRED[spec.table] || []).filter(k => rec[k] === null || rec[k] === '');
    if (missing.length) {
      t.skipped++;
      note(rep, spec.table, `ข้ามแถว: ค่าว่างในคอลัมน์ที่ต้องมี (${missing.join(', ')})`, null, where(srcRow));
      continue;
    }
    rec.src_row = srcRow;
    t.kept++;
    out.push(rec);
  }
}

/** วันหมดอายุของบันทึกเบิกจ่าย ยึดตามบันทึกรับเข้าของ Lot เดียวกัน (docs ข้อ 5.3)
 *  Lot ที่รับหลายครั้งด้วยวันหมดอายุต่างกัน: ถ้าค่าในแถวตรงกับครั้งใดครั้งหนึ่งให้คงไว้ */
function fixOutExpiry(rows, rep) {
  const exps = new Map();   // Lot → วันหมดอายุทุกค่าในบันทึกรับเข้า ตามลำดับแถว
  for (const r of rows.stock_in || []) {
    const k = `${r.store}|${r.item_code}|${r.lot_no}`;
    if (!r.exp_date) continue;
    const list = exps.get(k) || [];
    if (!list.includes(r.exp_date)) list.push(r.exp_date);
    exps.set(k, list);
  }
  rep.multiExpiry = [...exps.entries()].filter(([, v]) => v.length > 1)
    .map(([k, v]) => { const [s, i, l] = k.split('|'); return `${s} ${i} Lot ${l}: ${v.join(' และ ')}`; });

  const swapDm = s => s && s.length === 10 ? `${s.slice(0, 4)}-${s.slice(8, 10)}-${s.slice(5, 7)}` : '';
  for (const r of rows.stock_out || []) {
    const list = exps.get(`${r.store}|${r.item_code}|${r.lot_no}`);
    const where = `${r.store} บันทึกเบิกจ่าย แถว ${r.src_row}`;
    if (!list) {
      if (r.exp_date) note(rep, 'stock_out', 'วันหมดอายุ: ไม่พบ Lot นี้ในบันทึกรับเข้า — ใช้ค่าในแถว', null, where);
      continue;
    }
    if (list.includes(r.exp_date)) continue;
    const sw = swapDm(r.exp_date);
    const to = list.includes(sw) ? sw : list[0];
    note(rep, 'stock_out',
      to === sw ? 'วันหมดอายุ: แก้ตามบันทึกรับเข้า (ในแถวเป็นวัน-เดือนสลับ)' : 'วันหมดอายุ: แก้ตามบันทึกรับเข้า (ในแถวไม่ตรง — บันทึกรับเข้าน่าจะถูกแก้ภายหลัง)',
      null, `${where}: ${r.exp_date || '(ว่าง)'} → ${to}`);
    r.exp_date = to;
  }
}

/* ---------- เทียบกับชีต "รายงานแยก Lot" ของระบบเดิม ---------- */

const near = (a, b) => Math.abs((a || 0) - (b || 0)) < 1e-6;

/** ยอดรับ/จ่าย/คงเหลือต่อ Lot ที่คำนวณจากแถวที่นำเข้า ต้องตรงกับชีตรายงานแยก Lot ทุก Lot */
function compareLotReport(files, rows, rep) {
  const mine = new Map();
  const key = (s, i, l) => `${s}|${i}|${l}`;
  const add = (r, f) => {
    const k = key(r.store, r.item_code, r.lot_no);
    const m = mine.get(k) || { in: 0, out: 0 };
    m[f] += r.qty_base || 0;
    mine.set(k, m);
  };
  (rows.stock_in || []).forEach(r => add(r, 'in'));
  (rows.stock_out || []).forEach(r => add(r, 'out'));

  const result = { lots: 0, matched: 0, mismatched: [], onlyInSheet: [], onlyInImport: [] };
  const theirs = new Set();
  for (const f of files) {
    const id = identifyStore(f.sheets);
    const data = id && f.sheets['รายงานแยก Lot'];
    if (!data) continue;
    for (let i = 1; i < data.length; i++) {
      const r = data[i] || [];
      if (!r[0]) continue;
      const item = CONVERT.text(r[0]).v, lot = CONVERT.text(r[3]).v;
      const k = key(id.store, item, lot);
      theirs.add(k);
      result.lots++;
      const sheet = { in: CONVERT.num(r[5]).v, out: CONVERT.num(r[6]).v, remain: CONVERT.num(r[7]).v };
      const m = mine.get(k);
      if (!m) { result.onlyInSheet.push(`${id.store} ${item} Lot ${lot}`); continue; }
      if (near(m.in, sheet.in) && near(m.out, sheet.out) && near(m.in - m.out, sheet.remain)) result.matched++;
      else result.mismatched.push(`${id.store} ${item} Lot ${lot}: ชีต รับ ${sheet.in} จ่าย ${sheet.out} เหลือ ${sheet.remain} · นำเข้า รับ ${m.in} จ่าย ${m.out} เหลือ ${m.in - m.out}`);
    }
  }
  for (const k of mine.keys()) if (!theirs.has(k)) result.onlyInImport.push(k.replace(/\|/g, ' '));
  return result;
}

/* ---------- เขียน SQL ---------- */

function lit(v) {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL';
  return "'" + String(v).replace(/'/g, "''") + "'";
}

/** ลำดับตาราง และวิธีล้างข้อมูลรอบก่อน — นำเข้าซ้ำได้ทุกเมื่อ */
const CLEAR = {
  users: 'DELETE FROM users WHERE src_row IS NOT NULL;',   // บัญชีที่สร้างบน Cloudflare เองไม่ถูกลบ
  settings: null                                            // ใช้ INSERT OR REPLACE ทับรายหัวข้อ
};

/** สร้างคำสั่ง SQL ทั้งชุด — ผู้ใช้ชื่อซ้ำกับบัญชีที่มีอยู่แล้วจะถูกข้าม (INSERT OR IGNORE) */
export function toSql(rows, meta = {}) {
  const lines = [
    '-- สร้างโดย tools/import-gas.mjs — ห้ามแก้มือ สร้างใหม่ได้ทุกเมื่อ',
    `-- ต้นทาง: ${(meta.source || '').replace(/\n/g, ' ')}`,
    `-- สร้างเมื่อ: ${meta.at || ''}`,
    ''
  ];
  /* ล้างของเดิมทั้งหมดก่อน ย้อนลำดับตาราง (บันทึกเบิกจ่ายก่อนบันทึกรับเข้า) — ตัวกันยอดติดลบ
   * ในฐานข้อมูล (stock_in_delete_guard) ไม่ยอมให้ลบแถวรับเข้าขณะที่ยังมีแถวจ่ายของ Lot นั้นอยู่ */
  for (const spec of SPECS.slice().reverse()) {
    if (!rows[spec.table]) continue;
    const clear = spec.table in CLEAR ? CLEAR[spec.table] : `DELETE FROM ${spec.table};`;
    if (clear) lines.push(clear);
  }
  lines.push('');
  for (const spec of SPECS) {
    const list = rows[spec.table];
    if (!list) continue;
    const verb = spec.table === 'settings' ? 'INSERT OR REPLACE' : spec.table === 'users' ? 'INSERT OR IGNORE' : 'INSERT';
    for (const r of list) {
      const cols = Object.keys(r).filter(k => spec.table !== 'settings' || k !== 'src_row');
      lines.push(`${verb} INTO ${spec.table} (${cols.join(', ')}) VALUES (${cols.map(k => lit(r[k])).join(', ')});`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

/** จำนวนแถวที่ควรมีในฐานหลังนำเข้า แยกคลัง — ใช้ตรวจหลังรัน SQL */
export function expectedCounts(rows) {
  const out = {};
  for (const [table, list] of Object.entries(rows)) {
    const by = {};
    for (const r of list) by[r.store || 'ใช้ร่วม'] = (by[r.store || 'ใช้ร่วม'] || 0) + 1;
    out[table] = by;
  }
  return out;
}
