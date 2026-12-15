/* วันที่ ตัวเลข และหน่วย — พอร์ตจาก Config.gs
 * ฐานข้อมูลเก็บวันที่เป็น 'ปปปป-ดด-วว' · หน้าเว็บเดิมรับ 'วว/ดด/ปปปป' (ค่าที่ชีตแสดง) จึงแปลงตอนส่งออก
 * ไม่ใช้ Date ของเครื่องกับวันที่ล้วน — คิดเป็นเลขวันแบบ UTC กันเพี้ยนตามเขตเวลา */

import { nowBkk, num, txt } from './util.js';

const pad = n => String(n).padStart(2, '0');

function build(y, m, d) {
  if (y > 2400) y -= 543;
  if (!(m >= 1 && m <= 12 && d >= 1 && d <= 31)) return null;
  const t = Date.UTC(y, m - 1, d);
  const x = new Date(t);
  if (x.getUTCMonth() !== m - 1) return null;   // 31/02 ฯลฯ
  return { y, m, d, t };
}

/** อ่านวันที่จาก 'ปปปป-ดด-วว' · 'วว/ดด/ปปปป' · 'วว-ดด-ปปปป' (ปี พ.ศ. ได้) → { y, m, d, t } หรือ null — แทน parseDate_ */
export function parseDate(v) {
  const s = txt(v);
  if (!s) return null;
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T].*)?$/);
  if (m) return build(+m[1], +m[2], +m[3]);
  m = s.match(/^(\d{1,2})[\/-](\d{1,2})[\/-](\d{4})(?:\s.*)?$/);
  if (m) return build(+m[3], +m[2], +m[1]);
  return null;
}

export const isoDate = v => { const p = parseDate(v); return p ? `${p.y}-${pad(p.m)}-${pad(p.d)}` : ''; };

/** 'วว/ดด/ปปปป' — แทน fmtDate_ */
export const fmtDate = v => { const p = parseDate(v); return p ? `${pad(p.d)}/${pad(p.m)}/${p.y}` : ''; };

/** เวลาบันทึก 'ปปปป-ดด-วว ชช:นน:วว' → 'วว/ดด/ปปปป ชช:นน:วว' (แบบที่ระบบเดิมเขียนลงชีต) */
export function fmtStamp(v) {
  const s = txt(v);
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?: (\d{2}:\d{2}:\d{2}))?$/);
  if (!m) return s;
  return `${m[3]}/${m[2]}/${m[1]}${m[4] ? ' ' + m[4] : ''}`;
}

export const monthKey = v => { const p = parseDate(v); return p ? `${p.y}-${pad(p.m)}` : ''; };

export const THAI_MONTHS = ['มกราคม', 'กุมภาพันธ์', 'มีนาคม', 'เมษายน', 'พฤษภาคม', 'มิถุนายน',
  'กรกฎาคม', 'สิงหาคม', 'กันยายน', 'ตุลาคม', 'พฤศจิกายน', 'ธันวาคม'];

/** 'ปปปป-ดด' → 'ตุลาคม 69' (แทน monthLabel_) */
export function monthLabel(mk) {
  const m = txt(mk).match(/^(\d{4})-(\d{2})$/);
  if (!m) return txt(mk);
  return THAI_MONTHS[Number(m[2]) - 1] + ' ' + String(Number(m[1]) + 543).slice(-2);
}

/** เลื่อนเดือน 'ปปปป-ดด' ไป n เดือน (แทน addMonths_) */
export function addMonths(mk, n) {
  const m = txt(mk).match(/^(\d{4})-(\d{2})$/);
  if (!m) return mk;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1 + n, 1));
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`;
}

/** 12 เดือนของปีงบ ต.ค. → ก.ย. (แทน fiscalMonths_) */
export function fiscalMonths(fy) {
  const start = `${num(fy) - 544}-10`;
  return Array.from({ length: 12 }, (_, i) => addMonths(start, i));
}

/** เวลาเที่ยงคืนเวลาไทยของวันที่หนึ่ง (มิลลิวินาที) — ใช้คิดระยะเวลาถึงวันหมดอายุเทียบกับเวลาปัจจุบัน */
export function bkkMidnight(v) {
  const p = parseDate(v);
  return p ? p.t - 7 * 3600000 : null;
}

export const todayIso = () => nowBkk().slice(0, 10);

/** จำนวนวันจากวันนี้ (เวลาไทย) ถึงวันที่กำหนด — แทน daysUntil_ */
export function daysUntil(v) {
  const p = parseDate(v);
  if (!p) return null;
  return Math.round((p.t - parseDate(todayIso()).t) / 86400000);
}

/** ปีงบ (พ.ศ.) — ต.ค. ขึ้นไปนับเป็นปีถัดไป · แทน fiscalYearOf_ */
export function fiscalYearOf(v) {
  const p = parseDate(v);
  if (!p) return 0;
  return p.y + 543 + (p.m >= 10 ? 1 : 0);
}

export const round2 = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
export const round6 = n => Math.round((Number(n) || 0) * 1e6) / 1e6;

export function fmtNum(n) {
  const v = Number(n) || 0;
  return (Math.round(v * 100) / 100).toLocaleString('en-US', { maximumFractionDigits: 2 });
}

export function fmtBaht(n) {
  return (Math.round((Number(n) || 0) * 100) / 100)
    .toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** จำนวนที่กรอก → หน่วยย่อย · แทน toBase_ */
export function toBase(qty, unitMode, item) {
  const n = num(qty);
  if (unitMode === 'pack') return round2(n * (num(item && item.packSize) || 1));
  return round2(n);
}

/* กลุ่มยา — แทน normGroup_ */
export const DRUG_GROUPS = ['ทั่วไป', 'NCDs'];
export const GROUP_DEFAULT = 'ทั่วไป';
export function normGroup(v) {
  const t = txt(v);
  if (!t) return GROUP_DEFAULT;
  if (DRUG_GROUPS.includes(t)) return t;
  if (/เรื้อรัง|chronic|NCD|ncd/.test(t)) return 'NCDs';
  return GROUP_DEFAULT;
}

/** ตัวกรองหมวด: ว่าง/ALL = ทุกหมวด · หลายหมวดคั่นด้วย || · แทน catIn_ */
export function catIn(filter, category) {
  if (!filter || filter === 'ALL') return true;
  return filter.split('||').includes(txt(category));
}
