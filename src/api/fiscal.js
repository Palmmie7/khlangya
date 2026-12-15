/* ปีงบประมาณ: สรุปรายปี ปิดปีงบ อัตราการใช้ย้อนหลัง เปิดปีชั่วคราว — พอร์ตจาก Fiscal.gs
 * ข้อมูลดิบไม่แยกปีงบ ระบบคิดปีงบจากวันที่ แล้วกรองตอนแสดงผล · ปิดปีงบ = เขียนสรุปแช่แข็งไว้ในตาราง fiscal_summary
 * (การกันแก้ข้อมูลในปีที่ปิดแล้ว อยู่ใน guard.js) */

import { AppError, insertRowsStmt, nowBkk, nowMs, num, STORE_DEFAULT, txt } from '../lib/util.js';
import { COLD_CATEGORIES, LOSS_TYPES, OUT_TYPE, STORE_META } from '../lib/constants.js';
import { fiscalYearOf, fmtDate, fmtStamp, GROUP_DEFAULT, round2, todayIso } from '../lib/dates.js';
import { editLogStmt, getMeta, setMetaStmt, touchStmts } from '../lib/settings.js';
import { assertRole, fyReopenKey } from './guard.js';
import { getActiveItems, itemMap, OPEN_TYPE } from './items.js';
import { lotReport } from './lots.js';
import { frozenYearsList } from './value.js';

const FY_SUM_SHEET = 'สรุปรายปีงบประมาณ';
const FY_WARN_DAY = 1;       // วันที่ของเดือน ก.ย. ที่เริ่มเตือน
const FY_CLOSE_DAY = 15;     // วันที่ของเดือน ก.ย. ที่เริ่มกดปิดยอดได้
const pad2 = n => String(n).padStart(2, '0');

export const currentFiscalYear = () => fiscalYearOf(todayIso());
export const fiscalLabel = fy => 'ปีงบ ' + num(fy);
/** ช่วงวันของปีงบ (ISO) — 1 ต.ค. ปีก่อน ถึง 30 ก.ย. */
export function fiscalRange(fy) {
  const y = num(fy) || currentFiscalYear();
  return { start: `${y - 544}-10-01`, end: `${y - 543}-09-30` };
}
const closeOpensAt = fy => `${num(fy) - 543}-09-${pad2(FY_CLOSE_DAY)}`;

/** ปีที่ Admin เปิดชั่วคราว { ปี: { by, at, reason } } */
export async function fyReopened(c) {
  try { return JSON.parse(await getMeta(c, fyReopenKey(c), '{}')) || {}; } catch { return {}; }
}

/** แถวดิบที่ใช้คิดสรุปปีงบ — อ่านครั้งเดียว ใช้ได้หลายปี */
async function fiscalData(c) {
  const [items, ins, outs] = await Promise.all([
    itemMap(c),
    c.db.prepare(`SELECT item_code, lot_no, date, qty_base, amount, in_type, cost_pack, cost_base, unit_qty FROM stock_in
                   WHERE store = ? AND date <> '' ORDER BY id`).bind(c.store).all(),
    c.db.prepare(`SELECT item_code, lot_no, date, qty_base, amount, out_type FROM stock_out
                   WHERE store = ? AND date <> '' ORDER BY id`).bind(c.store).all()
  ]);
  return { items, ins: ins.results, outs: outs.results };
}

/** สรุปความเคลื่อนไหวรายรายการของปีงบหนึ่ง คิดสดจากข้อมูลดิบ (แทน fiscalItemStats_) */
export function fiscalItemStats(data, fy) {
  const year = num(fy) || currentFiscalYear();
  const range = fiscalRange(year);
  const { items } = data;
  const acc = {};
  const bucket = id => {
    if (!acc[id]) {
      const it = items[id] || {};
      acc[id] = {
        itemId: id, name: it.name || id, category: it.category || '', group: it.group || GROUP_DEFAULT,
        packUnit: it.packUnit || 'หน่วย', packSize: it.packSize || 1, baseUnit: it.baseUnit || 'หน่วย',
        opening: 0, inQty: 0, useQty: 0, lossQty: 0, transferQty: 0, inValue: 0, useValue: 0, lossValue: 0
      };
    }
    return acc[id];
  };

  /* ยอดราย Lot ณ สิ้นปีงบ — มูลค่าคงเหลือปลายปีใช้ราคาต่อหน่วยใหญ่ ÷ ขนาดบรรจุ ของการรับครั้งล่าสุดของ Lot */
  const lotEnd = {};
  data.ins.forEach(r => {
    const d = r.date, id = txt(r.item_code);
    if (d <= range.end) {
      const k = id + '|' + txt(r.lot_no);
      const L = lotEnd[k] || (lotEnd[k] = { itemId: id, qty: 0, cost: 0 });
      L.qty += num(r.qty_base);
      const per = num(r.unit_qty) || (items[id] || {}).packSize || 0;
      const cost = (num(r.cost_pack) && per) ? num(r.cost_pack) / per : num(r.cost_base);
      if (cost) L.cost = cost;
    }
    const b = bucket(id);
    if (d < range.start || (txt(r.in_type) === OPEN_TYPE && d <= range.end)) { b.opening += num(r.qty_base); return; }
    if (d > range.end) return;
    b.inQty += num(r.qty_base);
    b.inValue += num(r.amount);
  });
  data.outs.forEach(r => {
    const d = r.date, id = txt(r.item_code);
    if (d <= range.end) {
      const k = id + '|' + txt(r.lot_no);
      const L = lotEnd[k] || (lotEnd[k] = { itemId: id, qty: 0, cost: 0 });
      L.qty -= num(r.qty_base);
    }
    const b = bucket(id);
    const qty = num(r.qty_base), val = num(r.amount), type = txt(r.out_type);
    if (d < range.start) { b.opening -= qty; return; }
    if (d > range.end) return;
    if (type === OUT_TYPE.USE) { b.useQty += qty; b.useValue += val; }
    else if (LOSS_TYPES.includes(type)) { b.lossQty += qty; b.lossValue += val; }
    else b.transferQty += qty;
  });

  /* ปีที่ยังไม่จบหารด้วยเดือนที่ผ่านมา ไม่ใช่ 12 */
  const today = todayIso();
  let monthsElapsed = 12;
  if (today <= range.end) {
    const y = Number(today.slice(0, 4)), m = Number(today.slice(5, 7));
    monthsElapsed = Math.min(Math.max((y - (year - 544)) * 12 + (m - 10) + 1, 1), 12);
  }
  const closeVal = {};
  Object.values(lotEnd).forEach(L => { if (L.qty > 0) closeVal[L.itemId] = (closeVal[L.itemId] || 0) + L.qty * L.cost; });

  const rows = Object.keys(acc).map(id => {
    const b = acc[id];
    b.closingValue = round2(closeVal[id] || 0);
    const size = b.packSize || 1;
    b.opening = round2(b.opening);
    b.closing = round2(b.opening + b.inQty - b.useQty - b.lossQty - b.transferQty);
    b.closingPack = round2(b.closing / size);
    b.usePack = round2(b.useQty / size);
    b.ratePack = round2(b.usePack / monthsElapsed);
    ['inQty', 'useQty', 'lossQty', 'transferQty', 'inValue', 'useValue', 'lossValue'].forEach(k => { b[k] = round2(b[k]); });
    return b;
  }).filter(b => b.opening || b.inQty || b.useQty || b.lossQty || b.transferQty);
  rows.sort((a, b) => b.useValue - a.useValue);
  return {
    year, label: fiscalLabel(year), start: fmtDate(range.start), end: fmtDate(range.end),
    monthsElapsed, closed: today > range.end, rows
  };
}

/** สรุปรายปีงบ (คิดสด) */
export async function getFiscalSummary(c, fy) {
  const [data, frozen, reopen] = await Promise.all([fiscalData(c), frozenYearsList(c), fyReopened(c)]);
  const s = fiscalItemStats(data, fy);
  const totals = { inValue: 0, useValue: 0, lossValue: 0 };
  s.rows.forEach(r => { Object.keys(totals).forEach(k => { totals[k] = round2(totals[k] + r[k]); }); });
  return {
    year: s.year, label: s.label, start: s.start, end: s.end, monthsElapsed: s.monthsElapsed, closed: s.closed,
    itemCount: s.rows.length, totals,
    frozen, reopened: Object.keys(reopen).map(Number),
    closeFrom: fmtDate(closeOpensAt(s.year)),
    canCloseNow: s.year < currentFiscalYear() || todayIso() >= closeOpensAt(s.year),
    rows: s.rows.slice(0, 400)
  };
}

const FY_COLS = ['store', 'fiscal_year', 'item_code', 'item_name', 'category', 'drug_group', 'pack_unit', 'pack_qty', 'base_unit',
  'carry_in', 'in_qty', 'use_qty', 'loss_qty', 'transfer_qty', 'end_base', 'end_pack', 'use_pack', 'avg_use_pack',
  'in_value', 'use_value', 'loss_value', 'end_value', 'closed_at', 'closed_by'];

/** ปิดปีงบ — เขียนสรุปแช่แข็ง (ปิดซ้ำได้ ลบของปีเดิมก่อน) · ข้อมูลดิบไม่ถูกแตะ
 *  ระบบเดิมสำรองไฟล์ทั้งก้อนเป็นของปีนั้นด้วย — ระบบใหม่มีสำรองรายคืนไป Google Sheets แทน */
export async function closeFiscalYear(c, fy) {
  const me = assertRole(c, ['Admin']);
  const year = num(fy);
  if (!year) throw new AppError('กรุณาระบุปีงบประมาณ');
  const cur = currentFiscalYear();
  if (year > cur) throw new AppError('ปิดปีงบที่ยังมาไม่ถึงไม่ได้');
  if (year === cur && todayIso() < closeOpensAt(year)) {
    throw new AppError('ปีงบ ' + year + ' ยังไม่จบ — ปิดยอดได้ตั้งแต่ ' + fmtDate(closeOpensAt(year)) + ' เป็นต้นไป');
  }
  const s = fiscalItemStats(await fiscalData(c), year);
  if (!s.rows.length) throw new AppError('ปีงบ ' + year + ' ยังไม่มีความเคลื่อนไหวให้ปิดยอด');
  const stamp = nowBkk();
  const reopen = await fyReopened(c);
  const stmts = [
    c.db.prepare('DELETE FROM fiscal_summary WHERE store = ? AND fiscal_year = ?').bind(c.store, year),
    insertRowsStmt(c.db, 'fiscal_summary', FY_COLS, s.rows.map(r => [
      c.store, year, r.itemId, r.name, r.category, r.group, r.packUnit, r.packSize, r.baseUnit,
      r.opening, r.inQty, r.useQty, r.lossQty, r.transferQty, r.closing, r.closingPack, r.usePack, r.ratePack,
      r.inValue, r.useValue, r.lossValue, r.closingValue, stamp, me.name
    ]))
  ];
  /* ปิดแล้ว = แช่แข็ง — ถ้าเคยเปิดชั่วคราวไว้ ให้ล็อกกลับ */
  if (reopen[year]) {
    delete reopen[year];
    stmts.push(setMetaStmt(c, fyReopenKey(c), JSON.stringify(reopen)),
      editLogStmt(c, { editor: me.name, kind: 'ล็อกปีงบกลับ', sheet: FY_SUM_SHEET, ref: 'FY' + year, before: 'เปิดชั่วคราว', after: 'ปิดยอดใหม่' }));
  }
  await c.db.batch([...stmts, ...touchStmts(c)]);
  return { year, itemCount: s.rows.length, backup: null, message: 'ปิดปีงบ ' + year + ' เรียบร้อย — เก็บสรุป ' + s.rows.length + ' รายการ' };
}

/** อัตราการใช้ย้อนหลังหลายปีงบ — ปีที่ปิดแล้วอ่านสรุปแช่แข็ง ปีที่ยังไม่ปิดคิดสด */
export async function getUsageHistory(c, backYears) {
  const back = Math.min(Math.max(num(backYears) || 3, 1), 6);
  const cur = currentFiscalYear();
  const years = [];
  for (let i = back; i >= 1; i--) years.push(cur - i);
  const [data, frozenRows, lots, items, frozenYears] = await Promise.all([
    fiscalData(c),
    c.db.prepare(`SELECT fiscal_year, item_code, use_pack, avg_use_pack, end_pack FROM fiscal_summary
                   WHERE store = ? AND fiscal_year IN (SELECT value FROM json_each(?)) ORDER BY id`).bind(c.store, JSON.stringify(years)).all(),
    lotReport(c), getActiveItems(c), frozenYearsList(c)
  ]);
  const frozen = {};
  frozenRows.results.forEach(r => {
    const y = num(r.fiscal_year);
    (frozen[y] = frozen[y] || {})[txt(r.item_code)] = { usePack: num(r.use_pack), ratePack: num(r.avg_use_pack), closingPack: num(r.end_pack) };
  });
  years.forEach(y => {
    if (frozen[y]) return;
    frozen[y] = {};
    fiscalItemStats(data, y).rows.forEach(r => { frozen[y][r.itemId] = { usePack: r.usePack, ratePack: r.ratePack, closingPack: r.closingPack }; });
  });
  const curStats = fiscalItemStats(data, cur);
  const curBy = {};
  curStats.rows.forEach(r => { curBy[r.itemId] = r; });
  const onHand = {};
  lots.filter(l => l.remain > 0).forEach(l => { onHand[l.itemId] = round2((onHand[l.itemId] || 0) + l.remain); });

  const rows = items.map(it => {
    const size = it.packSize || 1;
    const per = years.map(y => (frozen[y][it.itemId] ? frozen[y][it.itemId].usePack : 0));
    const used = per.filter(v => v > 0);
    const avg = used.length ? round2(used.reduce((a, b) => a + b, 0) / used.length) : 0;
    const curRow = curBy[it.itemId];
    return {
      itemId: it.itemId, name: it.name, category: it.category, group: it.group,
      sizeText: it.sizeText, packUnit: it.packUnit, packSize: size, baseUnit: it.baseUnit,
      perYear: per, yearsWithData: used.length, avg,
      curUsePack: curRow ? curRow.usePack : 0,
      curRatePack: curRow ? curRow.ratePack : 0,
      onHandPack: round2((onHand[it.itemId] || 0) / size),
      /* ประมาณการปีหน้า = ค่าเฉลี่ยย้อนหลัง ปัดขึ้น · ไม่มีประวัติใช้ยอดใช้ปีปัจจุบัน */
      suggest: Math.ceil(avg > 0 ? avg : (curRow ? curRow.usePack : 0)),
      centralRate: it.centralRate || 0
    };
  }).filter(r => r.avg > 0 || r.curUsePack > 0 || r.onHandPack > 0);
  const cats = (STORE_META[c.store] || STORE_META[STORE_DEFAULT]).categories;
  rows.sort((a, b) => (a.category !== b.category ? cats.indexOf(a.category) - cats.indexOf(b.category) : a.name.localeCompare(b.name, 'th')));
  return {
    currentYear: cur, currentLabel: fiscalLabel(cur), years, yearLabels: years.map(String),
    frozenYears, monthsElapsed: curStats.monthsElapsed, rows
  };
}

/** Admin เปิด/ล็อกปีงบที่ปิดยอดแล้วชั่วคราว */
export async function setFiscalYearOpen(c, fy, open, reason) {
  const me = assertRole(c, ['Admin']);
  const year = num(fy);
  if (!(await frozenYearsList(c)).includes(year)) throw new AppError('ปีงบ ' + year + ' ยังไม่ได้ปิดยอด ไม่ต้องเปิด');
  const why = txt(reason);
  if (open && !why) throw new AppError('กรุณาระบุเหตุผลที่ต้องเปิดปีงบที่ปิดแล้ว');
  const map = await fyReopened(c);
  if (open) map[year] = { by: me.name, at: fmtStamp(nowBkk()), reason: why };
  else delete map[year];
  await c.db.batch([
    setMetaStmt(c, fyReopenKey(c), JSON.stringify(map)),
    editLogStmt(c, {
      editor: me.name, kind: open ? 'เปิดปีงบชั่วคราว' : 'ล็อกปีงบกลับ', sheet: FY_SUM_SHEET, ref: 'FY' + year,
      before: open ? 'ปิดยอดแล้ว' : 'เปิดชั่วคราว', after: open ? 'เปิดชั่วคราว' : 'ปิดยอดแล้ว', note: why
    }),
    ...touchStmts(c)
  ]);
  return open
    ? 'เปิดปีงบ ' + year + ' ชั่วคราวแล้ว — ลงข้อมูลเสร็จให้กด "ปิดยอดปีงบ ' + year + ' ใหม่อีกครั้ง" ตัวเลขสรุปจะอัปเดตและล็อกกลับเอง'
    : 'ล็อกปีงบ ' + year + ' กลับแล้ว (สรุปเดิมไม่เปลี่ยน)';
}

/** ปีงบนั้นมีความเคลื่อนไหวไหม */
async function fiscalHasData(c, fy) {
  const r = fiscalRange(fy);
  const hit = await c.db.prepare(`SELECT EXISTS (SELECT 1 FROM stock_in WHERE store = ?1 AND date BETWEEN ?2 AND ?3)
      OR EXISTS (SELECT 1 FROM stock_out WHERE store = ?1 AND date BETWEEN ?2 AND ?3) AS x`).bind(c.store, r.start, r.end).first();
  return !!(hit && hit.x);
}

/** สถานะการปิดปีงบสำหรับแดชบอร์ด — null เมื่อไม่ต้องเตือน
 *  1 ก.ย. เริ่มเตือน · 15 ก.ย. กดปิดยอดได้ · เลย 30 ก.ย. ยังไม่ปิด = เตือนสีแดง */
export async function fyCloseStatus(c, lots) {
  const today = todayIso();
  const cur = currentFiscalYear();
  const [frozen, reopen] = await Promise.all([frozenYearsList(c), fyReopened(c)]);
  let fy = 0, stage = '';
  const prev = cur - 1;
  if (!frozen.includes(prev) && await fiscalHasData(c, prev)) { fy = prev; stage = 'overdue'; }
  else if (!frozen.includes(cur) && today >= `${cur - 543}-09-${pad2(FY_WARN_DAY)}`) {
    fy = cur;
    stage = today >= closeOpensAt(cur) ? 'open' : 'soon';
  }
  const reopened = Object.keys(reopen).map(Number).filter(y => frozen.includes(y));
  if (!fy && !reopened.length) return null;
  const out = { fy, stage, reopened: reopened.map(y => ({ fy: y, by: reopen[y].by, at: reopen[y].at, reason: reopen[y].reason })) };
  if (fy) {
    const end = fiscalRange(fy).end;
    /* สิ้นวันที่ 30 ก.ย. เวลาไทย */
    const endMs = Date.parse(end + 'T23:59:59+07:00');
    out.deadline = fmtDate(end);
    out.daysLeft = Math.ceil((endMs - nowMs()) / 86400000);
    out.closeFrom = fmtDate(closeOpensAt(fy));
    /* สิ่งที่ต้องเคลียร์ก่อนปิด — วัคซีนได้ฟรี ไม่นับว่าไม่มีราคา */
    const live = (lots || []).filter(l => l.remain !== 0);
    out.checks = {
      negativeLots: live.filter(l => l.remain < 0).length,
      noCostLots: live.filter(l => l.remain > 0 && !l.costBase && !COLD_CATEGORIES.includes(l.category)).length,
      expiredLots: live.filter(l => l.remain > 0 && l.status === 'หมดอายุแล้ว').length
    };
  }
  return out;
}

/* ---------- ย้ายปีงบเก่าไปไฟล์เก็บถาวร ----------
 * ระบบเดิมย้ายปีเก่าออกจากชีตเพราะชีตใหญ่แล้วช้า · ฐานข้อมูลใหม่เก็บทุกปีได้โดยไม่ช้าลง จึงไม่ต้องย้าย
 * คงคำสั่งไว้ให้หน้าเว็บเดิมแสดงเหตุผลได้ */
const NO_ARCHIVE = 'ระบบใหม่เก็บข้อมูลทุกปีงบในฐานข้อมูลเดียว ไม่ช้าลงเมื่อข้อมูลมากขึ้น จึงไม่ต้องย้ายปีเก่าไปเก็บถาวร';
export async function getArchiveStatus() {
  return { candidate: 0, canArchive: false, reason: NO_ARCHIVE, archives: [] };
}
export async function archiveFiscalYear(c) {
  assertRole(c, ['Admin']);
  throw new AppError(NO_ARCHIVE);
}
