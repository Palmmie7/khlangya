/* รับ-จ่าย และ Stock Card — พอร์ตจาก Stock.gs
 * ตรรกะคงตามเดิมทุกขั้น (ลำดับ ปัดเศษ ข้อความแจ้ง) เปลี่ยนเฉพาะชั้นอ่านเขียนข้อมูล
 * ค่าที่ส่งกลับหน้าเว็บใช้รูปแบบเดียวกับที่ชีตแสดง (วันที่ วว/ดด/ปปปป) หน้าเว็บเดิมจึงใช้ต่อได้ */

import { AppError, insertRowsStmt, nowBkk, num, RawJson, STORE_DEFAULT, txt } from '../lib/util.js';
import {
  daysUntil, fiscalYearOf, fmtBaht, fmtDate, fmtNum, fmtStamp, isoDate, monthKey, monthLabel, parseDate, round2, round6, toBase, todayIso
} from '../lib/dates.js';
import { IN_TYPES, STORE_META } from '../lib/constants.js';
import { editLogStmt, setting, touchStmts } from '../lib/settings.js';
import { OPEN_TYPE, refreshItemCostsStmt, rowToItem } from './items.js';
import { getAppConfig } from './config.js';
import { assertOpenDate, assertRole, isFyLocked } from './guard.js';
import { computeStockCard } from '../report/stockcard.js';

export { OPEN_TYPE };
export const OUT_TYPE = {
  USE: 'ใช้งานปกติ',
  EXPIRED: 'หมดอายุคาบคลัง',
  DAMAGED: 'ชำรุด/แตกหัก/เสื่อมสภาพ',
  LOST: 'สูญหาย/นับขาด',
  RETURN: 'คืนส่วนกลาง',
  TRANSFER: 'โอนให้หน่วยอื่น'
};
const OUT_TYPES = [OUT_TYPE.USE, OUT_TYPE.EXPIRED, OUT_TYPE.DAMAGED, OUT_TYPE.LOST, OUT_TYPE.RETURN, OUT_TYPE.TRANSFER];
const LOSS_TYPES = [OUT_TYPE.EXPIRED, OUT_TYPE.DAMAGED, OUT_TYPE.LOST];
const BATCH_TYPE = { IN: 'รับเข้า', OUT: 'เบิกจ่าย', COUNT: 'ตรวจนับ', DISPOSAL: 'ตัดจำหน่าย' };
const STORE_BATCH_PREFIX = { 'คลังยา': '', 'คลังเวชภัณฑ์': 'S' };

/* ============ Stock Card ============
 * รูปแบบรายงานหนัก: SQLite ประกอบข้อมูลดิบแบบย่อเป็น JSON เอง (เวลาในฐานข้อมูลไม่นับเป็น CPU ของ Worker)
 * Worker ส่งข้อความนั้นต่อทันที — เบราว์เซอร์คำนวณด้วย computeStockCard (src/report/stockcard.js)
 * ลำดับคอลัมน์ต้องตรงกับที่ computeStockCard อ่าน */

const STOCKCARD_SQL = (oneItem) => `
  SELECT
    (SELECT json_group_array(json_array(code, name, category, pack_qty, pack_unit, base_unit, cost_pack, cost_base, drug_group))
       FROM (SELECT * FROM items WHERE store = ?1 ${oneItem ? 'AND code = ?2' : ''} ORDER BY id)) AS items,
    (SELECT json_group_array(json_array(id, date, item_code, lot_no, exp_date, qty_base, in_type, received_from, req_no, note,
                                        amount, cost_base, unit_qty, batch_no, recorded_by, recorded_at, updated_at, updated_by))
       FROM (SELECT * FROM stock_in WHERE store = ?1 ${oneItem ? 'AND item_code = ?2' : ''} ORDER BY id)) AS ins,
    (SELECT json_group_array(json_array(id, date, item_code, lot_no, exp_date, qty_base, out_type, issued_to, disposal_no, note,
                                        amount, batch_no, recorded_by, recorded_at, updated_at, updated_by))
       FROM (SELECT * FROM stock_out WHERE store = ?1 ${oneItem ? 'AND item_code = ?2' : ''} ORDER BY id)) AS outs`;

/** ข้อมูลดิบสำหรับ Stock Card — เลือกรายการเดียวส่งเฉพาะรายการนั้น (ผลเท่าเดิม เพราะทุกการคำนวณแยกตามรายการ/Lot) */
export async function getStockCardData(c, filter) {
  const itemId = txt((filter || {}).itemId);
  const st = c.db.prepare(STOCKCARD_SQL(!!itemId));
  const r = await (itemId ? st.bind(c.store, itemId) : st.bind(c.store)).first();
  return new RawJson('{"items":' + r.items + ',"ins":' + r.ins + ',"outs":' + r.outs + '}');
}

/** คำนวณ Stock Card ฝั่งเซิร์ฟเวอร์ — ใช้ในการทดสอบเทียบผลเท่านั้น (หน้าเว็บคำนวณเอง ไม่เปิดเป็นคำสั่ง) */
export async function getStockCard(c, filter) {
  return computeStockCard(JSON.parse((await getStockCardData(c, filter)).text), filter);
}

/* ============ ข้อมูลประกอบการเบิก (แทน remainMap_, lotCostMap_, lotPackMap_, lotExp_, lotOrder_) ============ */

/** ข้อเท็จจริงราย Lot ของรายการที่จะจ่าย — อ่านเฉพาะแถวของรายการเหล่านั้น CPU จึงไม่โตตามขนาดคลัง
 *  (ทุกค่าคิดแยกตามรายการ/Lot ผลจึงเท่ากับอ่านทั้งคลัง) */
async function lotFacts(c, codes) {
  const list = JSON.stringify([...new Set(codes)]);
  const q = t => c.db.prepare(`SELECT * FROM ${t} WHERE store = ? AND item_code IN (SELECT value FROM json_each(?)) ORDER BY id`)
    .bind(c.store, list).all().then(r => r.results);
  const [ins, outs] = await Promise.all([q('stock_in'), q('stock_out')]);
  const remains = {}, costAcc = {}, pack = {}, exp = {}, first = {};
  ins.forEach((r, i) => {
    const k = txt(r.item_code) + '|' + txt(r.lot_no);
    remains[k] = round2((remains[k] || 0) + num(r.qty_base));
    const qty = num(r.qty_base), cb = num(r.cost_base);
    if (qty > 0 && cb > 0) {
      const a = costAcc[k] || (costAcc[k] = { qty: 0, value: 0 });
      a.qty += qty; a.value += qty * cb;
    }
    if (num(r.unit_qty) > 0) pack[k] = num(r.unit_qty);
    if (txt(r.exp_date)) exp[k] = txt(r.exp_date);            // รายการหลังสุดทับ (เหมือน lotExp_)
    const d = parseDate(r.date), t = d ? d.t : 0;
    if (!first[k] || t < first[k].t) first[k] = { t, i, itemId: txt(r.item_code), lotNo: txt(r.lot_no) };
  });
  outs.forEach(r => {
    const k = txt(r.item_code) + '|' + txt(r.lot_no);
    remains[k] = round2((remains[k] || 0) - num(r.qty_base));
  });
  const costs = {};
  Object.keys(costAcc).forEach(k => { costs[k] = costAcc[k].qty > 0 ? round6(costAcc[k].value / costAcc[k].qty) : 0; });
  const order = {};
  Object.values(first).forEach(f => (order[f.itemId] = order[f.itemId] || []).push(f));
  Object.keys(order).forEach(id => { order[id] = order[id].sort((a, b) => (a.t - b.t) || (a.i - b.i)).map(f => f.lotNo); });
  return { remains, costs, pack, exp, order };
}

/** คลังยา: ต้องระบุ Lot ตามการตั้ง "ติดตาม Lot" · คลังเวชภัณฑ์: ไม่บังคับ (แทน lotMust_) */
const lotMust = (c, item) => !!item && item.trackLot && c.store === STORE_DEFAULT;

function validateCommon(row, index, items) {
  const at = 'แถวที่ ' + (index + 1) + ': ';
  const item = items[txt(row.itemId)];
  if (!item) throw new AppError(at + 'ยังไม่ได้เลือกรายการยา/วัสดุ');
  if (!txt(row.lotNo)) throw new AppError(at + item.name + ' — ต้องระบุ Lot No.');
  const base = toBase(row.qty, txt(row.unitMode) || 'base', item);
  if (!(base > 0)) throw new AppError(at + item.name + ' — จำนวนต้องมากกว่า 0');
  return { item, base, at };
}

/** แถวของที่ไม่ติดตาม Lot และไม่ได้เลือก Lot → แตกตาม Lot เก่าก่อน (แทน expandFifo_) */
function expandFifo(c, rows, items, facts, verb) {
  const used = {};
  const out = [];
  rows.forEach((r, i) => {
    const item = items[txt(r.itemId)];
    if (!item || lotMust(c, item) || txt(r.lotNo)) { out.push(r); return; }
    let need = toBase(r.qty, txt(r.unitMode) || 'base', item);
    if (!(need > 0)) { out.push(r); return; }
    const lots = facts.order[item.itemId] || [];
    const total = round2(lots.reduce((s, l) => s + Math.max((facts.remains[item.itemId + '|' + l] || 0) - (used[item.itemId + '|' + l] || 0), 0), 0));
    if (need > total + 0.0001) {
      throw new AppError('แถวที่ ' + (i + 1) + ': ' + item.name + ' — ' + verb + ' ' + fmtNum(need) +
        ' แต่คงเหลือรวมเพียง ' + fmtNum(total) + ' ' + item.baseUnit);
    }
    lots.forEach(l => {
      if (need <= 0.0001) return;
      const k = item.itemId + '|' + l;
      const avail = round2((facts.remains[k] || 0) - (used[k] || 0));
      if (avail <= 0) return;
      const take = round2(Math.min(avail, need));
      used[k] = round2((used[k] || 0) + take);
      need = round2(need - take);
      out.push(Object.assign({}, r, { lotNo: l, qty: take, unitMode: 'base' }));
    });
  });
  return out;
}

/* ============ บันทึกเบิกจ่ายหลายรายการ ============
 * กันบันทึกชนกัน: ระบบเดิมใช้ LockService · ที่นี่ใช้
 *   1) ชุดคำสั่ง D1 (สำเร็จทั้งชุดหรือไม่สำเร็จเลย)
 *   2) ตัวกั้นในฐานข้อมูล (trigger stock_out_guard) — จ่ายเกินคงเหลือ ณ ขณะเขียน ทั้งชุดถูกยกเลิก
 *   3) เลขที่ชุดบันทึกซ้ำ (สองเครื่องกดพร้อมกัน) → ลองใหม่ด้วยเลขถัดไป
 *   4) รหัสคำขอ (reqId) ซ้ำ → ไม่บันทึกซ้ำ แจ้งเลขชุดเดิม */
export async function saveBatchOut(c, payload) {
  const p = payload || {};
  const me = assertRole(c, ['Editor', 'Admin']);
  const date = parseDate(p.date);
  if (!date) throw new AppError('กรุณาระบุวันที่ทำรายการ');
  if (date.t > parseDate(nowBkk().slice(0, 10)).t + 86400000) throw new AppError('ลงวันที่ล่วงหน้าไม่ได้');
  await assertOpenDate(c, isoDate(p.date), 'บันทึกเบิกจ่าย');

  const reqId = await assertNewRequest(c, p.reqId);
  const useReqId = !!reqId;

  const rows = (p.rows || []).filter(r => txt(r.itemId));
  if (!rows.length) throw new AppError('ยังไม่มีรายการสำหรับบันทึก');
  if (rows.length > 500) throw new AppError('บันทึกได้ครั้งละไม่เกิน 500 รายการ');

  const codes = rows.map(r => txt(r.itemId));
  const [items, facts] = await Promise.all([itemsByCode(c, codes), lotFacts(c, codes)]);
  const used = {};
  /* เบิกเป็นหน่วยใหญ่ — แปลงด้วยขนาดบรรจุของ Lot ที่เลือก (R8.55) */
  const rowsU = rows.map(r => {
    const it = items[txt(r.itemId)];
    const lp = it && txt(r.lotNo) ? facts.pack[it.itemId + '|' + txt(r.lotNo)] : 0;
    if (!it || txt(r.unitMode) !== 'pack' || !(lp > 0) || lp === (num(it.packSize) || 1)) return r;
    return Object.assign({}, r, { qty: round2(num(r.qty) * lp), unitMode: 'base', typedPack: num(r.qty) });
  });

  const returnDest = await setting(c, 'หน่วยงานต้นสังกัดที่เบิกยา', 'หน่วยงานต้นสังกัด');
  const prepared = expandFifo(c, rowsU, items, facts, 'เบิก').map((r, i) => {
    const v = validateCommon(r, i, items);
    const outType = txt(r.outType) || txt(p.outType) || OUT_TYPE.USE;
    if (!OUT_TYPES.includes(outType)) throw new AppError(v.at + 'ประเภทการตัดจ่ายไม่ถูกต้อง');
    if (LOSS_TYPES.includes(outType)) {
      throw new AppError(v.at + 'ประเภท "' + outType + '" ต้องบันทึกผ่านโหมดตัดจำหน่าย เพราะต้องมีเอกสารอนุมัติ');
    }
    const key = v.item.itemId + '|' + txt(r.lotNo);
    const available = round2((facts.remains[key] || 0) - (used[key] || 0));
    if (available <= 0) throw new AppError(v.at + v.item.name + ' Lot ' + txt(r.lotNo) + ' — ไม่มียอดคงเหลือ');
    if (v.base > available) {
      throw new AppError(v.at + v.item.name + ' Lot ' + txt(r.lotNo) +
        ' — เบิก ' + fmtNum(v.base) + ' แต่คงเหลือเพียง ' + fmtNum(available) + ' ' + v.item.baseUnit);
    }
    used[key] = (used[key] || 0) + v.base;
    const lotExp = facts.exp[key] || '';
    if (outType === OUT_TYPE.USE) {
      const e = parseDate(lotExp);
      if (e) {
        if (date.t >= e.t) {
          throw new AppError(v.at + v.item.name + ' Lot ' + txt(r.lotNo) + ' หมดอายุ ' + fmtDate(lotExp) + ' — ห้ามจ่ายใช้ ' +
            'วันที่ทำรายการต้องอยู่ก่อนวันหมดอายุ ถ้าเป็นของหมดอายุคาบคลังให้บันทึกผ่านโหมด "ตัดจำหน่าย"');
        }
        if (daysUntil(lotExp) < 0 && !txt(r.note)) {
          throw new AppError(v.at + v.item.name + ' Lot ' + txt(r.lotNo) + ' หมดอายุแล้ว (' + fmtDate(lotExp) + ') — ' +
            'การลงย้อนหลังต้องระบุเหตุผลในช่องหมายเหตุ');
        }
      }
    }

    let dest = txt(r.dest) || txt(p.dest);
    if (!dest && c.store !== STORE_DEFAULT && outType === OUT_TYPE.USE) {
      throw new AppError('กรุณาระบุจุดบริการที่เบิก (ช่อง "จ่ายให้จุดบริการ" ด้านบน)');
    }
    dest = dest || 'ใช้ใน รพ.สต.';
    if (outType === OUT_TYPE.RETURN) dest = dest || returnDest;

    const costBase = facts.costs[key] || v.item.costBase || 0;
    return {
      item: v.item, base: v.base, lotNo: txt(r.lotNo), expDate: lotExp,
      unitMode: r.typedPack !== undefined ? 'pack' : (txt(r.unitMode) || 'base'),
      qtyTyped: r.typedPack !== undefined ? r.typedPack : num(r.qty),
      outType, dest, note: txt(r.note),
      costBase, value: round2(v.base * costBase)
    };
  });

  const dateIso = isoDate(p.date);
  const total = round2(prepared.reduce((s, x) => s + x.value, 0));
  const batchId = await commitBatch(c, {
    type: BATCH_TYPE.OUT, dateIso, rowCount: prepared.length, total, note: txt(p.note), reqId: useReqId ? reqId : '',
    build: (batchId, stamp) => [insertRowsStmt(c.db, 'stock_out', OUT_COLS, prepared.map(x => [
      c.store, dateIso, x.item.itemId, x.item.name, x.lotNo, x.expDate, x.base,
      x.unitMode === 'pack' ? x.item.packUnit : x.item.baseUnit, x.qtyTyped,
      x.outType, x.dest, '', x.costBase || null, x.value || null, x.note, batchId, me.name, stamp
    ]))]
  });
  return { batchId, message: 'บันทึกเบิกจ่าย ' + prepared.length + ' รายการ มูลค่ารวม ' + fmtBaht(total) + ' บาท' };
}

/* ============ บันทึกชุด (ใช้ร่วมทุกโหมด) ============ */

export const IN_COLS = ['store', 'date', 'item_code', 'item_name', 'lot_no', 'exp_date', 'qty_base', 'unit_entered', 'qty_entered',
  'cost_pack', 'cost_base', 'amount', 'received_from', 'req_no', 'in_type', 'note', 'batch_no', 'recorded_by', 'recorded_at',
  'requested_qty', 'unit_qty', 'pay_doc_no', 'pay_doc_date'];
export const OUT_COLS = ['store', 'date', 'item_code', 'item_name', 'lot_no', 'exp_date', 'qty_base', 'unit_entered', 'qty_entered',
  'out_type', 'issued_to', 'disposal_no', 'cost_base', 'amount', 'note', 'batch_no', 'recorded_by', 'recorded_at'];

/** ข้อผิดพลาดจากตัวกันในฐานข้อมูล → ข้อความที่ผู้ใช้เข้าใจ */
function stockShortError() {
  return new AppError('ยอดคงเหลือเปลี่ยนระหว่างบันทึก (มีการบันทึก Lot เดียวกันจากเครื่องอื่นพร้อมกัน) — ไม่ได้บันทึกชุดนี้ กรุณาโหลดยอดใหม่แล้วบันทึกอีกครั้ง');
}

/** รหัสคำขอนี้เคยบันทึกแล้วหรือยัง (กดบันทึกซ้ำหลังเน็ตหลุด) */
async function assertNewRequest(c, reqId) {
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(txt(reqId))) return '';
  const done = await c.db.prepare('SELECT batch_no FROM req_ids WHERE store = ? AND req_id = ?').bind(c.store, txt(reqId)).first();
  if (done) throw new AppError('ชุดนี้บันทึกไปแล้ว (' + done.batch_no + ') — ไม่ได้บันทึกซ้ำ กรุณาตรวจที่ ตั้งค่าระบบ → ชุดบันทึก');
  return txt(reqId);
}

/**
 * ออกเลขชุด แล้วเขียนแถวของชุด + ทะเบียนชุด + รหัสคำขอ ในชุดคำสั่งเดียว (สำเร็จทั้งชุดหรือไม่สำเร็จเลย)
 * เลขชุดชนกับอีกเครื่อง → ลองเลขถัดไป · ตัวกันยอดติดลบในฐานข้อมูลปฏิเสธ → แจ้งให้โหลดยอดใหม่
 * build(batchId, stamp) คืนคำสั่งเขียนแถวของชุด
 */
async function commitBatch(c, o) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const batchId = await nextBatchId(c, o.type);
    const stamp = nowBkk();
    const stmts = [
      ...o.build(batchId, stamp),
      c.db.prepare(`INSERT INTO batches (store, batch_no, kind, txn_date, period, row_count, amount, recorded_by, recorded_at, status, note)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ปกติ', ?)`)
        .bind(c.store, batchId, o.type, o.dateIso, o.period || monthKey(o.dateIso), o.rowCount, round2(o.total), c.user.name, stamp, txt(o.note)),
      ...touchStmts(c)
    ];
    if (o.reqId) stmts.push(c.db.prepare('INSERT INTO req_ids (store, req_id, batch_no, at) VALUES (?, ?, ?, ?)').bind(c.store, o.reqId, batchId, stamp));
    try {
      await c.db.batch(stmts);
      return batchId;
    } catch (e) {
      const msg = String(e && e.message || e);
      if (/STOCK_SHORT/.test(msg)) throw stockShortError();
      if (/req_ids/.test(msg) && /UNIQUE/i.test(msg)) throw new AppError('ชุดนี้บันทึกไปแล้ว — ไม่ได้บันทึกซ้ำ กรุณาตรวจที่ ตั้งค่าระบบ → ชุดบันทึก');
      if (/UNIQUE/i.test(msg) && /batches/.test(msg)) continue;
      if (o.onError) o.onError(msg);
      throw e;
    }
  }
  throw new AppError('มีการบันทึกอื่นพร้อมกันหลายครั้ง กรุณาลองใหม่');
}

/** ทะเบียนเฉพาะรายการที่ระบุ → { รหัส: รายการ } */
async function itemsByCode(c, codes) {
  const { results } = await c.db.prepare('SELECT * FROM items WHERE store = ? AND code IN (SELECT value FROM json_each(?)) ORDER BY id')
    .bind(c.store, JSON.stringify([...new Set(codes)])).all();
  const map = {};
  results.map(rowToItem).filter(i => i.itemId).forEach(i => { map[i.itemId] = i; });
  return map;
}

/** เลขที่ชุดบันทึก เช่น OUT-2611-003 · คลังเวชภัณฑ์ขึ้นต้นด้วย S (แทน nextBatchId_) */
async function nextBatchId(c, type) {
  const prefix = { 'รับเข้า': 'IN', 'เบิกจ่าย': 'OUT', 'ตรวจนับ': 'CNT', 'ตัดจำหน่าย': 'DSP' }[type] || 'BAT';
  const n = nowBkk();
  const head = (STORE_BATCH_PREFIX[c.store] || '') + prefix + '-' + n.slice(2, 4) + n.slice(5, 7) + '-';
  const { results } = await c.db.prepare('SELECT batch_no FROM batches WHERE store = ? AND batch_no LIKE ?').bind(c.store, head + '%').all();
  let max = 0;
  results.forEach(r => { max = Math.max(max, parseInt(String(r.batch_no).substring(head.length), 10) || 0); });
  return head + String(max + 1).padStart(3, '0');
}

/* ============ ตัวช่วยร่วม ============ */

const pad2 = n => String(n).padStart(2, '0');
const storeMeta = c => STORE_META[c.store] || STORE_META[STORE_DEFAULT];
const SHEET_NAME = { IN: 'บันทึกรับเข้า', OUT: 'บันทึกเบิกจ่าย', BATCH: 'ทะเบียนชุดบันทึก' };

/** ลงวันที่ล่วงหน้าเกิน 1 วันไม่ได้ (เหมือน date > now + 1 วัน ของระบบเดิม) */
function assertNotFuture(date) {
  if (date.t > parseDate(nowBkk().slice(0, 10)).t + 86400000) throw new AppError('ลงวันที่ล่วงหน้าไม่ได้');
}

/** Lot อัตโนมัติของที่ไม่บังคับ Lot: NL-ปีเดือนวัน (แทน autoLot_) */
function autoLot(dateIso) {
  const p = parseDate(dateIso) || parseDate(nowBkk().slice(0, 10));
  return 'NL-' + String(p.y).slice(2) + pad2(p.m) + pad2(p.d);
}

/** ระบบเดิมสำรองไฟล์ก่อนงานเสี่ยง (createCheckpoint_) — D1 ย้อนเวลาได้เอง (Time Travel)
 *  จึงลงประวัติเวลาไว้แทน ใช้เป็นจุดอ้างอิงตอนสั่งย้อนฐานข้อมูล */
function checkpointStmt(c, note) {
  return editLogStmt(c, { editor: c.user.name, kind: 'จุดย้อนกลับ', note: txt(note) + ' (ย้อนได้ด้วย D1 Time Travel ณ เวลานี้)' });
}

/** ยอดคงเหลือของ Lot หนึ่ง (แทน lotRemain_) */
async function lotRemain(c, itemId, lotNo) {
  const r = await c.db.prepare(`SELECT
      COALESCE((SELECT SUM(qty_base) FROM stock_in  WHERE store = ?1 AND item_code = ?2 AND lot_no = ?3), 0) -
      COALESCE((SELECT SUM(qty_base) FROM stock_out WHERE store = ?1 AND item_code = ?2 AND lot_no = ?3), 0) AS remain`)
    .bind(c.store, txt(itemId), txt(lotNo)).first();
  return round2(num(r && r.remain));
}

/** ขนาดบรรจุของ Lot ตามรอบรับล่าสุด (แทน lotPackMap_ เฉพาะ Lot เดียว) */
async function lotPack(c, itemId, lotNo) {
  const r = await c.db.prepare('SELECT unit_qty FROM stock_in WHERE store = ? AND item_code = ? AND lot_no = ? AND unit_qty > 0 ORDER BY id DESC LIMIT 1')
    .bind(c.store, txt(itemId), txt(lotNo)).first();
  return r ? num(r.unit_qty) : 0;
}

async function batchHead(c, id) {
  return c.db.prepare('SELECT * FROM batches WHERE store = ? AND batch_no = ? ORDER BY id LIMIT 1').bind(c.store, txt(id)).first();
}

/** ชุดคำสั่งแก้ไข/ลบ — ตัวกันยอดติดลบในฐานข้อมูลปฏิเสธ → ข้อความที่ผู้ใช้เข้าใจ */
async function runEdit(c, stmts) {
  try { await c.db.batch(stmts.filter(Boolean)); }
  catch (e) {
    if (/STOCK_SHORT/.test(String(e && e.message || e))) throw stockShortError();
    throw e;
  }
}

/* ============ โหมด 1: รับเข้าหลายรายการ ============
 * payload = { date, issueNo, issueDate, reqNo, source, inType, note, reqId,
 *             rows: [{ itemId, requested, qty, packUnit, packSize, costPack, lotNo, expDate, note, updatePackSize }] } */
export async function saveBatchIn(c, payload) {
  const p = payload || {};
  const me = assertRole(c, ['Editor', 'Admin']);
  const date = parseDate(p.date);
  if (!date) throw new AppError('กรุณาระบุวันที่รับเข้า');
  assertNotFuture(date);
  const dateIso = isoDate(p.date);
  await assertOpenDate(c, dateIso, 'บันทึกรับเข้า');
  const reqId = await assertNewRequest(c, p.reqId);

  const rows = (p.rows || []).filter(r => txt(r.itemId));
  if (!rows.length) throw new AppError('ยังไม่มีรายการสำหรับบันทึก');
  if (rows.length > 500) throw new AppError('บันทึกได้ครั้งละไม่เกิน 500 รายการ');

  const items = await itemsByCode(c, rows.map(r => txt(r.itemId)));
  const inType = txt(p.inType) || IN_TYPES[0];
  if (!IN_TYPES.includes(inType)) throw new AppError('ประเภทการรับไม่ถูกต้อง');
  const issueIso = parseDate(p.issueDate) ? isoDate(p.issueDate) : dateIso;

  const prepared = rows.map((r, i) => {
    const at = 'แถวที่ ' + (i + 1) + ': ';
    const item = items[txt(r.itemId)];
    if (!item) throw new AppError(at + 'ยังไม่ได้เลือกรายการยา/วัสดุ');
    const packSize = num(r.packSize) > 0 ? num(r.packSize) : (item.packSize || 1);
    const packUnit = txt(r.packUnit) || item.packUnit;
    const qty = num(r.qty);
    if (!(qty > 0)) throw new AppError(at + item.name + ' — จำนวนที่จ่ายต้องมากกว่า 0');

    /* ของที่ไม่ต้องบังคับ Lot: ระบบออก Lot ตามวันที่รับ (NL-ปีเดือนวัน) วันหมดอายุเว้นได้ */
    let lotNo = txt(r.lotNo);
    const exp = parseDate(r.expDate) ? isoDate(r.expDate) : '';
    if (lotMust(c, item)) {
      if (!lotNo) throw new AppError(at + item.name + ' — ต้องระบุ Lot No.');
      if (!exp) throw new AppError(at + item.name + ' — ต้องระบุวันหมดอายุให้ถูกต้อง');
    } else if (!lotNo) lotNo = autoLot(dateIso);

    const costPack = num(r.costPack);
    if (costPack < 0) throw new AppError(at + item.name + ' — ราคาต่อหน่วยต้องไม่ติดลบ');
    return {
      item, base: round2(qty * packSize), exp, packUnit, packSize, costPack,
      costBase: costPack > 0 ? round6(costPack / packSize) : 0,
      lotNo, qty, requested: num(r.requested), note: txt(r.note), value: round2(qty * costPack),
      updatePackSize: r.updatePackSize === true && Math.abs(packSize - (item.packSize || 1)) > 0.001
    };
  });

  const source = txt(p.source) || await setting(c, 'หน่วยงานต้นสังกัดที่เบิกยา', '');
  let total = 0, shortCount = 0;
  prepared.forEach(x => { total += x.value; if (x.requested > 0 && x.qty < x.requested) shortCount++; });
  const packRows = prepared.filter(x => x.updatePackSize);
  const issueNo = txt(p.issueNo);

  const batchId = await commitBatch(c, {
    type: BATCH_TYPE.IN, dateIso, rowCount: prepared.length, total, reqId,
    note: (issueNo ? 'ใบจ่ายเลขที่ ' + issueNo + ' ' : '') + txt(p.note),
    build: (batchId, stamp) => [
      insertRowsStmt(c.db, 'stock_in', IN_COLS, prepared.map(x => [
        c.store, dateIso, x.item.itemId, x.item.name, x.lotNo, x.exp, x.base, x.packUnit, x.qty,
        x.costPack || null, x.costBase || null, x.value || null, source, txt(p.reqNo), inType, x.note,
        batchId, me.name, stamp, x.requested || null, x.packSize, issueNo, issueIso
      ])),
      /* อัปเดตขนาดบรรจุในทะเบียนให้ตรงกับรอบนี้ ถ้าผู้ใช้สั่ง */
      packRows.length ? c.db.prepare(`UPDATE items SET pack_unit = json_extract(j.value, '$[1]'), pack_qty = json_extract(j.value, '$[2]'),
          updated_at = ?, updated_by = ? FROM json_each(?) AS j WHERE items.store = ? AND items.code = json_extract(j.value, '$[0]')`)
        .bind(stamp, me.name, JSON.stringify(packRows.map(x => [x.item.itemId, x.packUnit, x.packSize])), c.store) : null,
      refreshItemCostsStmt(c, prepared.map(x => x.item.itemId))
    ].filter(Boolean)
  });

  let msg = 'บันทึกรับเข้า ' + prepared.length + ' รายการ มูลค่ารวม ' + fmtBaht(total) + ' บาท';
  if (shortCount) msg += ' — มี ' + shortCount + ' รายการที่จ่ายไม่ครบตามที่ขอเบิก';
  if (packRows.length) msg += ' · อัปเดตขนาดบรรจุในทะเบียน ' + packRows.length + ' รายการ';
  return { batchId, message: msg, total: round2(total), shortCount };
}

/** ประวัติใบจ่ายที่เคยรับเข้า ใช้กันบันทึกซ้ำและเปิดดูย้อนหลัง */
export async function getReceiptNotes(c, limit) {
  const max = Math.min(Math.max(num(limit) || 50, 1), 300);
  const { results } = await c.db.prepare(`SELECT pay_doc_no, pay_doc_date, req_no, received_from, date, batch_no, recorded_by, amount
      FROM stock_in WHERE store = ? AND pay_doc_no <> '' ORDER BY id`).bind(c.store).all();
  const acc = {};
  results.forEach(r => {
    const no = txt(r.pay_doc_no);
    if (!acc[no]) {
      acc[no] = {
        issueNo: no, issueDate: fmtDate(r.pay_doc_date), reqNo: txt(r.req_no), source: txt(r.received_from),
        date: fmtDate(r.date), batchId: txt(r.batch_no), by: txt(r.recorded_by), count: 0, value: 0
      };
    }
    acc[no].count++;
    acc[no].value = round2(acc[no].value + num(r.amount));
  });
  return Object.values(acc).sort((a, b) => String(b.issueNo).localeCompare(String(a.issueNo))).slice(0, max);
}

/* ============ โหมด 3: ตรวจนับ ============ */

/** ตรวจนับของที่ไม่ติดตาม Lot (นับรวมทั้งรายการ) → กระจายเป็นยอดนับราย Lot (แทน expandCount_)
 *  นับขาด: หักจาก Lot เก่าก่อน · นับเกิน: เพิ่มเข้า Lot ล่าสุด (ไม่มี Lot เลย = ออก Lot ใหม่ตามวันที่นับ) */
function expandCount(c, rows, items, facts, dateIso) {
  const out = [];
  rows.forEach(r => {
    const item = items[txt(r.itemId)];
    if (!item || lotMust(c, item) || txt(r.lotNo)) { out.push(r); return; }
    const actual = toBase(r.actual, txt(r.unitMode) || 'base', item);
    const lots = (facts.order[item.itemId] || []).filter(l => (facts.remains[item.itemId + '|' + l] || 0) > 0);
    if (!lots.length) {
      out.push(Object.assign({}, r, { lotNo: autoLot(dateIso), actual, unitMode: 'base' }));
      return;
    }
    const sys = lots.map(l => round2(facts.remains[item.itemId + '|' + l] || 0));
    const total = round2(sys.reduce((a, b) => a + b, 0));
    const counted = sys.slice();
    let diff = round2(actual - total);
    if (diff > 0) counted[counted.length - 1] = round2(counted[counted.length - 1] + diff);
    else {
      for (let k = 0; k < counted.length && diff < 0; k++) {
        const cut = Math.min(counted[k], -diff);
        counted[k] = round2(counted[k] - cut);
        diff = round2(diff + cut);
      }
    }
    let pushed = 0;
    lots.forEach((l, k) => {
      if (counted[k] === sys[k] && !(k === lots.length - 1 && !pushed)) return;
      out.push(Object.assign({}, r, { lotNo: l, actual: counted[k], unitMode: 'base' }));
      pushed++;
    });
  });
  return out;
}

const COUNT_COLS = ['store', 'period', 'count_date', 'item_code', 'item_name', 'category', 'lot_no', 'exp_date', 'base_unit',
  'system_qty', 'counted_qty', 'diff', 'adjusted', 'note', 'batch_no', 'recorded_by', 'recorded_at'];

export async function saveBatchCount(c, payload) {
  const p = payload || {};
  const me = assertRole(c, ['Editor', 'Admin']);
  const date = parseDate(p.date);
  if (!date) throw new AppError('กรุณาระบุวันที่ตรวจนับ');
  assertNotFuture(date);
  const dateIso = isoDate(p.date);
  await assertOpenDate(c, dateIso, 'บันทึกตรวจนับ');
  const month = txt(p.month);
  if (!/^\d{4}-\d{2}$/.test(month)) throw new AppError('กรุณาเลือกรอบเดือนที่ตรวจนับ');
  const reqId = await assertNewRequest(c, p.reqId);

  const rows = (p.rows || []).filter(r => txt(r.itemId) && r.actual !== '' && r.actual !== null && r.actual !== undefined);
  if (!rows.length) throw new AppError('ยังไม่มีรายการที่กรอกยอดนับจริง');
  if (rows.length > 800) throw new AppError('บันทึกได้ครั้งละไม่เกิน 800 รายการ');

  const codes = rows.map(r => txt(r.itemId));
  const [items, facts] = await Promise.all([itemsByCode(c, codes), lotFacts(c, codes)]);
  const adjust = p.adjust === true;
  /* ยอดที่นับได้น้อยกว่าระบบ: use = เบิกใช้ (ขึ้นในรายงานเบิกจ่าย) · lost = สูญหาย/นับขาด (เดิม) */
  const shortUse = p.shortAs === 'use';
  const useDest = txt(p.useDest) || (c.store === STORE_DEFAULT ? 'ใช้ใน รพ.สต.' : 'ใช้ในหน่วยบริการ');

  const prepared = expandCount(c, rows, items, facts, dateIso).map((r, i) => {
    const at = 'แถวที่ ' + (i + 1) + ': ';
    const item = items[txt(r.itemId)];
    if (!item) throw new AppError(at + 'ไม่พบรายการในทะเบียน');
    if (!txt(r.lotNo)) throw new AppError(at + item.name + ' — ต้องระบุ Lot No.');
    const actual = toBase(r.actual, txt(r.unitMode) || 'base', item);
    if (actual < 0) throw new AppError(at + item.name + ' — ยอดนับจริงต้องไม่ติดลบ');
    const key = item.itemId + '|' + txt(r.lotNo);
    const systemQty = round2(facts.remains[key] || 0);
    const diff = round2(actual - systemQty);
    if (adjust && (diff > 0 || (diff < 0 && !shortUse)) && !txt(r.note)) {
      throw new AppError(at + item.name + ' — มีผลต่าง ' + fmtNum(diff) + ' ต้องระบุเหตุผลก่อนปรับยอด');
    }
    return {
      item, lotNo: txt(r.lotNo), expDate: facts.exp[key] || '', systemQty, actual, diff, note: txt(r.note),
      costBase: facts.costs[key] || item.costBase || 0
    };
  });

  let usedRows = 0;
  const inRows = [], outRows = [];
  if (adjust) {
    prepared.forEach(x => {
      if (x.diff > 0) inRows.push(x);
      else if (x.diff < 0) {
        /* Lot หมดอายุแล้วนับเป็นเบิกใช้ไม่ได้ (กติกาเดียวกับหน้าเบิกจ่าย) — คงเป็นสูญหาย/นับขาด */
        const dl = daysUntil(x.expDate);
        x.asUse = shortUse && !(dl !== null && dl < 0);
        if (x.asUse) usedRows++;
        outRows.push(x);
      }
    });
  }

  const batchId = await commitBatch(c, {
    type: BATCH_TYPE.COUNT, dateIso, period: month, rowCount: prepared.length, total: 0, reqId,
    note: adjust ? 'ปรับยอดคลังตามผลนับแล้ว' : 'บันทึกผลนับอย่างเดียว ไม่ปรับยอด',
    build: (batchId, stamp) => [
      adjust ? checkpointStmt(c, 'ก่อนปรับยอดจากการตรวจนับรอบ ' + month) : null,
      insertRowsStmt(c.db, 'counts', COUNT_COLS, prepared.map(x => [
        c.store, month, dateIso, x.item.itemId, x.item.name, x.item.category, x.lotNo, x.expDate, x.item.baseUnit,
        x.systemQty, x.actual, x.diff, adjust ? 'ปรับแล้ว' : 'ยังไม่ปรับ', x.note, batchId, me.name, stamp
      ])),
      inRows.length ? insertRowsStmt(c.db, 'stock_in', IN_COLS, inRows.map(x => [
        c.store, dateIso, x.item.itemId, x.item.name, x.lotNo, x.expDate, x.diff, x.item.baseUnit, x.diff,
        null, x.costBase || null, round2(x.diff * x.costBase) || null, 'ปรับยอดจากการตรวจนับ', '', 'ปรับยอดเพิ่มจากการตรวจนับ',
        'ตรวจนับรอบ ' + month + ' — ' + x.note, batchId, me.name, stamp, null, null, '', ''
      ])) : null,
      outRows.length ? insertRowsStmt(c.db, 'stock_out', OUT_COLS, outRows.map(x => {
        const qty = Math.abs(x.diff);
        return [
          c.store, dateIso, x.item.itemId, x.item.name, x.lotNo, x.expDate, qty, x.item.baseUnit, qty,
          x.asUse ? OUT_TYPE.USE : OUT_TYPE.LOST, x.asUse ? useDest : 'ปรับยอดจากการตรวจนับ', '',
          x.costBase || null, round2(qty * x.costBase) || null,
          (x.asUse ? 'เบิกใช้ตามผลตรวจนับรอบ ' : 'ตรวจนับรอบ ') + month + (x.note ? ' — ' + x.note : ''),
          batchId, me.name, stamp
        ];
      })) : null
    ].filter(Boolean)
  });

  const diffCount = prepared.filter(x => x.diff !== 0).length;
  let msg = 'บันทึกผลตรวจนับ ' + prepared.length + ' รายการ พบผลต่าง ' + diffCount + ' รายการ';
  if (adjust) {
    msg += ' — ปรับยอดเพิ่ม ' + inRows.length + ' รายการ ปรับยอดลด ' + outRows.length + ' รายการ';
    if (usedRows) msg += ' (บันทึกเป็นเบิกใช้ ' + usedRows + ' รายการ ขึ้นในทะเบียนเบิกจ่ายแล้ว' +
      (usedRows < outRows.length ? ' · Lot หมดอายุ ' + (outRows.length - usedRows) + ' รายการบันทึกเป็นสูญหาย/นับขาด' : '') + ')';
  } else msg += ' (ยังไม่ได้ปรับยอดคลัง)';
  return { batchId, message: msg };
}

/* ============ โหมด 4: ตัดจำหน่าย (ต้องมีเอกสารอนุมัติ) ============ */

/** เลขที่ใบตัดจำหน่าย เช่น ตจ.2570/001 — ปีงบคิดจากวันที่จริง (แทน nextDisposalNo_) */
async function nextDisposalNo(c) {
  const head = storeMeta(c).disposalHead + fiscalYearOf(todayIso()) + '/';
  const { results } = await c.db.prepare('SELECT doc_no FROM disposals WHERE store = ? AND substr(doc_no, 1, ?) = ?')
    .bind(c.store, head.length, head).all();
  let max = 0;
  results.forEach(r => { max = Math.max(max, parseInt(String(r.doc_no).substring(head.length), 10) || 0); });
  return head + String(max + 1).padStart(3, '0');
}

const DISPOSAL_COLS = ['store', 'doc_no', 'doc_date', 'disposal_type', 'reason', 'proposer', 'proposer_pos', 'approver', 'approver_pos',
  'approved_date', 'item_count', 'amount', 'attachment', 'status', 'recorded_by', 'recorded_at'];

export async function saveBatchDisposal(c, payload) {
  const p = payload || {};
  const me = assertRole(c, ['Editor', 'Admin']);
  const doc = p.doc || {};
  const date = parseDate(p.date);
  const docDate = parseDate(doc.docDate);
  if (!date) throw new AppError('กรุณาระบุวันที่ตัดจ่ายออกจากคลัง');
  const dateIso = isoDate(p.date);
  await assertOpenDate(c, dateIso, 'บันทึกตัดจำหน่าย');
  if (!docDate) throw new AppError('กรุณาระบุวันที่ของเอกสาร');
  if (!txt(doc.proposer)) throw new AppError('กรุณาระบุชื่อผู้เสนอ');
  if (!txt(doc.approver)) throw new AppError('กรุณาระบุชื่อผู้อนุมัติ');
  if (!txt(doc.reason)) throw new AppError('กรุณาระบุเหตุผลการตัดจำหน่าย');
  const dispType = txt(doc.type);
  if (!LOSS_TYPES.includes(dispType)) throw new AppError('ประเภทการตัดจำหน่ายต้องเป็นหมดอายุ ชำรุด หรือสูญหาย');
  const reqId = await assertNewRequest(c, p.reqId);

  const rows = (p.rows || []).filter(r => txt(r.itemId));
  if (!rows.length) throw new AppError('ยังไม่มีรายการสำหรับตัดจำหน่าย');
  if (rows.length > 500) throw new AppError('บันทึกได้ครั้งละไม่เกิน 500 รายการ');

  const codes = rows.map(r => txt(r.itemId));
  const [items, facts] = await Promise.all([itemsByCode(c, codes), lotFacts(c, codes)]);
  const used = {};
  const prepared = expandFifo(c, rows, items, facts, 'ตัดจำหน่าย').map((r, i) => {
    const v = validateCommon(r, i, items);
    const key = v.item.itemId + '|' + txt(r.lotNo);
    const available = round2((facts.remains[key] || 0) - (used[key] || 0));
    if (v.base > available) {
      throw new AppError(v.at + v.item.name + ' Lot ' + txt(r.lotNo) +
        ' — ตัดจำหน่าย ' + fmtNum(v.base) + ' แต่คงเหลือเพียง ' + fmtNum(available) + ' ' + v.item.baseUnit);
    }
    used[key] = (used[key] || 0) + v.base;
    const costBase = facts.costs[key] || v.item.costBase || 0;
    return {
      item: v.item, base: v.base, lotNo: txt(r.lotNo), expDate: facts.exp[key] || '',
      unitMode: txt(r.unitMode) || 'base', qtyTyped: num(r.qty), note: txt(r.note), costBase, value: round2(v.base * costBase)
    };
  });

  const docNo = txt(doc.docNo) || await nextDisposalNo(c);
  const dup = await c.db.prepare('SELECT 1 FROM disposals WHERE store = ? AND doc_no = ?').bind(c.store, docNo).first();
  if (dup) throw new AppError('เลขที่เอกสาร ' + docNo + ' มีอยู่แล้ว');
  const total = prepared.reduce((s, x) => s + x.value, 0);

  const batchId = await commitBatch(c, {
    type: BATCH_TYPE.DISPOSAL, dateIso, rowCount: prepared.length, total, reqId, note: 'ตามเอกสาร ' + docNo,
    build: (batchId, stamp) => [
      insertRowsStmt(c.db, 'stock_out', OUT_COLS, prepared.map(x => [
        c.store, dateIso, x.item.itemId, x.item.name, x.lotNo, x.expDate, x.base,
        x.unitMode === 'pack' ? x.item.packUnit : x.item.baseUnit, x.qtyTyped,
        dispType, 'ตัดจำหน่ายออกจากคลัง', docNo, x.costBase || null, x.value || null, x.note, batchId, me.name, stamp
      ])),
      insertRowsStmt(c.db, 'disposals', DISPOSAL_COLS, [[
        c.store, docNo, isoDate(doc.docDate), dispType, txt(doc.reason), txt(doc.proposer), txt(doc.proposerPos),
        txt(doc.approver), txt(doc.approverPos), parseDate(doc.approveDate) ? isoDate(doc.approveDate) : '',
        prepared.length, round2(total), txt(doc.fileUrl), 'อนุมัติแล้ว', me.name, stamp
      ]])
    ],
    onError: msg => { if (/UNIQUE/i.test(msg) && /disposals/.test(msg)) throw new AppError('เลขที่เอกสาร ' + docNo + ' มีอยู่แล้ว'); }
  });
  return {
    batchId, docNo,
    message: 'ตัดจำหน่าย ' + prepared.length + ' รายการ ตามเอกสาร ' + docNo + ' มูลค่ารวม ' + fmtBaht(total) + ' บาท'
  };
}

const disposalOut = r => ({
  docNo: txt(r.doc_no), docDate: fmtDate(r.doc_date), type: txt(r.disposal_type), reason: txt(r.reason),
  proposer: txt(r.proposer), proposerPos: txt(r.proposer_pos), approver: txt(r.approver), approverPos: txt(r.approver_pos),
  approveDate: fmtDate(r.approved_date), count: num(r.item_count), value: num(r.amount),
  fileUrl: txt(r.attachment), status: txt(r.status), savedBy: txt(r.recorded_by), savedAt: fmtStamp(r.recorded_at)
});

export async function getDisposals(c, limit) {
  const max = Math.min(Math.max(num(limit) || 100, 1), 500);
  const { results } = await c.db.prepare('SELECT * FROM disposals WHERE store = ? ORDER BY id DESC LIMIT ?').bind(c.store, max).all();
  return results.map(disposalOut);
}

/** ข้อมูลเต็มของใบตัดจำหน่ายหนึ่งใบ สำหรับพิมพ์แบบฟอร์ม */
export async function getDisposalDetail(c, docNo) {
  const no = txt(docNo);
  const head = (await getDisposals(c, 500)).find(d => d.docNo === no);
  if (!head) throw new AppError('ไม่พบเอกสารเลขที่ ' + docNo);
  const { results } = await c.db.prepare('SELECT * FROM stock_out WHERE store = ? AND disposal_no = ? ORDER BY id').bind(c.store, no).all();
  const items = await itemsByCode(c, results.map(r => r.item_code));
  const lines = results.map(r => {
    const item = items[txt(r.item_code)] || {};
    return {
      itemId: txt(r.item_code), name: txt(r.item_name), lotNo: txt(r.lot_no), expDate: fmtDate(r.exp_date),
      qty: num(r.qty_base), baseUnit: item.baseUnit || '', packUnit: item.packUnit || '',
      qtyPack: round2(num(r.qty_base) / (item.packSize || 1)),
      costBase: num(r.cost_base), value: num(r.amount), note: txt(r.note)
    };
  });
  return { doc: head, lines, org: await getAppConfig(c) };
}

/* ============ ยกเลิกทั้งชุด ============ */
export async function voidBatch(c, batchId, reason) {
  const me = assertRole(c, ['Admin']);
  const id = txt(batchId);
  if (!id) throw new AppError('ไม่พบเลขที่ชุดบันทึก');
  if (!txt(reason)) throw new AppError('กรุณาระบุเหตุผลที่ยกเลิก');
  const head = await batchHead(c, id);
  await assertOpenDate(c, head ? head.txn_date : '', 'ย้อนกลับชุดบันทึก');

  const q = (sql) => c.db.prepare(sql).bind(c.store, id).all().then(r => r.results);
  const [ins, outs, cnt] = await Promise.all([
    q('SELECT item_code, lot_no, qty_base FROM stock_in WHERE store = ? AND batch_no = ?'),
    q('SELECT item_code, lot_no, qty_base, disposal_no FROM stock_out WHERE store = ? AND batch_no = ?'),
    q('SELECT COUNT(*) AS n FROM counts WHERE store = ? AND batch_no = ?')
  ]);

  /* ย้อนแล้ว Lot ต้องไม่ติดลบ — เช่น ย้อนชุดรับเข้าที่จ่ายของไปแล้ว (ตรวจทุก Lot ของรายการที่เกี่ยวข้อง) */
  const facts = await lotFacts(c, [...ins, ...outs].map(r => txt(r.item_code)));
  const after = Object.assign({}, facts.remains);
  ins.forEach(r => { const k = txt(r.item_code) + '|' + txt(r.lot_no); after[k] = round2((after[k] || 0) - num(r.qty_base)); });
  const docNos = {};
  outs.forEach(r => {
    const k = txt(r.item_code) + '|' + txt(r.lot_no);
    after[k] = round2((after[k] || 0) + num(r.qty_base));
    if (txt(r.disposal_no)) docNos[txt(r.disposal_no)] = true;
  });
  const neg = Object.keys(after).filter(k => after[k] < -0.001);
  if (neg.length) {
    const names = await itemsByCode(c, neg.map(k => k.split('|')[0]));
    throw new AppError('ย้อนชุดนี้ไม่ได้ — ของใน Lot ต่อไปนี้ถูกจ่ายไปแล้ว ยอดจะติดลบ: ' +
      neg.slice(0, 5).map(k => { const p = k.split('|'); return ((names[p[0]] || {}).name || p[0]) + ' Lot ' + p[1] + ' (' + fmtNum(after[k]) + ')'; }).join(', ') +
      (neg.length > 5 ? ' และอีก ' + (neg.length - 5) + ' Lot' : '') +
      ' — ให้ย้อนชุดที่จ่ายออกก่อน หรือแก้จำนวนทีละรายการใน Stock Card');
  }

  const removed = ins.length + outs.length + num(cnt[0] && cnt[0].n);
  const docs = Object.keys(docNos);
  await runEdit(c, [
    checkpointStmt(c, 'ก่อนยกเลิกชุดบันทึก ' + id),
    /* ใบตัดจำหน่ายของชุดนี้เปลี่ยนเป็น "ยกเลิก" ไม่ค้างเป็น "อนุมัติแล้ว" */
    docs.length ? c.db.prepare(`UPDATE disposals SET status = 'ยกเลิก' WHERE store = ? AND doc_no IN (SELECT value FROM json_each(?))`)
      .bind(c.store, JSON.stringify(docs)) : null,
    /* ลบแถวจ่ายก่อนแถวรับ — ตัวกันในฐานข้อมูลตรวจยอดทีละแถว */
    c.db.prepare('DELETE FROM stock_out WHERE store = ? AND batch_no = ?').bind(c.store, id),
    c.db.prepare('DELETE FROM stock_in WHERE store = ? AND batch_no = ?').bind(c.store, id),
    c.db.prepare('DELETE FROM counts WHERE store = ? AND batch_no = ?').bind(c.store, id),
    c.db.prepare(`UPDATE batches SET status = 'ยกเลิกแล้ว', note = ? WHERE store = ? AND batch_no = ?`)
      .bind('ยกเลิกโดย ' + me.name + ' เมื่อ ' + fmtStamp(nowBkk()) + ' — ' + txt(reason), c.store, id),
    editLogStmt(c, { editor: me.name, kind: 'ยกเลิกชุดบันทึก', sheet: SHEET_NAME.BATCH, ref: id, before: removed + ' แถว', after: 'ลบออก', note: txt(reason) }),
    ...touchStmts(c)
  ]);
  return 'ยกเลิกชุด ' + id + ' แล้ว (ลบ ' + removed + ' แถว)';
}

export async function getBatches(c, limit) {
  const max = Math.min(Math.max(num(limit) || 50, 1), 300);
  const { results } = await c.db.prepare('SELECT * FROM batches WHERE store = ? ORDER BY id DESC LIMIT ?').bind(c.store, max).all();
  return results.map(r => ({
    batchId: txt(r.batch_no), type: txt(r.kind), date: fmtDate(r.txn_date), month: txt(r.period),
    count: num(r.row_count), value: num(r.amount), operator: txt(r.recorded_by), savedAt: fmtStamp(r.recorded_at),
    status: txt(r.status), note: txt(r.note)
  }));
}

/* ============ แก้ไข/ลบทีละรายการจาก Stock Card ============
 * ระบบเดิมอ้างแถวด้วยเลขแถวในชีต · ระบบใหม่ใช้ id ของแถว (Stock Card ส่ง row = id มาให้แล้ว) */

async function movementRow(c, src, row, missing) {
  const isIn = txt(src) === 'IN';
  const id = num(row);
  const r = id > 0 ? await c.db.prepare(`SELECT * FROM ${isIn ? 'stock_in' : 'stock_out'} WHERE store = ? AND id = ?`).bind(c.store, id).first() : null;
  if (!r) throw new AppError(missing);
  return { isIn, r, id };
}

export async function getMovement(c, src, row) {
  const { isIn, r, id } = await movementRow(c, src, row, 'ไม่พบรายการที่ต้องการแก้ไข');
  const it0 = (await itemsByCode(c, [r.item_code]))[txt(r.item_code)] || {};
  /* ขนาดบรรจุ: รับเข้า = ของรอบรับนั้น · จ่าย = ตาม Lot ที่จ่าย (ใช้แปลงเป็นหน่วยใหญ่ในฟอร์ม) */
  const pack0 = isIn ? (num(r.unit_qty) > 0 ? num(r.unit_qty) : 0)
    : ((await lotPack(c, r.item_code, r.lot_no)) || num(it0.packSize) || 1);
  const outCount = isIn
    ? num((await c.db.prepare('SELECT COUNT(*) AS n FROM stock_out WHERE store = ? AND item_code = ? AND lot_no = ?')
      .bind(c.store, r.item_code, r.lot_no).first()).n) : 0;
  return {
    src: txt(src), row: id,
    itemId: txt(r.item_code), name: txt(r.item_name),
    date: isoDate(r.date), dateText: fmtDate(r.date),
    lotNo: txt(r.lot_no), expDate: isoDate(r.exp_date), expText: fmtDate(r.exp_date),
    baseQty: num(r.qty_base), typedUnit: txt(r.unit_entered), typedQty: num(r.qty_entered),
    baseUnit: it0.baseUnit || 'หน่วย', packUnit: it0.packUnit || '', regPackSize: num(it0.packSize) || 1,
    costPack: isIn ? num(r.cost_pack) : 0,
    costBase: num(r.cost_base),
    value: num(r.amount),
    packSize: pack0,
    canEditCost: isIn,
    lotOutCount: outCount,
    kind: isIn ? 'รับเข้า' : 'เบิกจ่าย',
    detail: isIn ? txt(r.in_type) : txt(r.out_type),
    party: isIn ? txt(r.received_from) : txt(r.issued_to),
    docNo: isIn ? txt(r.req_no) : txt(r.disposal_no),
    note: txt(r.note), batchId: txt(r.batch_no), by: txt(r.recorded_by),
    savedAt: fmtStamp(r.recorded_at), editedAt: fmtStamp(r.updated_at), editedBy: txt(r.updated_by)
  };
}

const TRAIL_RE = /\s*\[แก้ไข[^\]]*\]/g;
const carryError = () => new AppError('แถวนี้เป็นยอดยกมาจากปีงบก่อนที่ระบบสร้างตอนย้ายข้อมูลไปเก็บถาวร — แก้หรือลบไม่ได้ ' +
  'ถ้ายอดผิด ให้ปรับด้วยการตรวจนับ');
const staleError = () => new AppError('ข้อมูลเปลี่ยนไประหว่างที่เปิดหน้าแก้ไขค้างไว้ — กรุณาปิดหน้านี้ แล้วกดโหลด Stock Card ใหม่');

/** payload = { src, row, date, lotNo, expDate, baseQty, note, reason, costPack?, recalcOut?, packSize?, expectItemId?, expectBatchId? } */
export async function updateMovement(c, payload) {
  const me = assertRole(c, ['Editor', 'Admin']);
  const p = payload || {};
  const { isIn, r: cur, id } = await movementRow(c, p.src, p.row, 'ไม่พบรายการที่ต้องการแก้ไข');
  const table = isIn ? 'stock_in' : 'stock_out';

  const reason = txt(p.reason);
  if (!reason) throw new AppError('กรุณาระบุเหตุผลที่แก้ไข เพื่อให้ตรวจสอบย้อนหลังได้');
  if (reason.length > 200) throw new AppError('เหตุผลยาวเกินไป');
  if (isIn && txt(cur.in_type) === OPEN_TYPE) throw carryError();
  const itemId = txt(cur.item_code);
  const item = (await itemsByCode(c, [itemId]))[itemId];
  if (!item) throw new AppError('ไม่พบรายการยานี้ในทะเบียน');

  if (txt(p.expectItemId) && txt(p.expectItemId) !== itemId) {
    throw new AppError('ข้อมูลเปลี่ยนไประหว่างที่เปิดหน้าแก้ไขค้างไว้ (แถวนี้กลายเป็น "' + txt(cur.item_name) + '" แล้ว) — ' +
      'กรุณาปิดหน้านี้ แล้วกดโหลด Stock Card ใหม่');
  }
  if (txt(p.expectBatchId) && txt(cur.batch_no) !== txt(p.expectBatchId)) throw staleError();

  /* ---- ตรวจค่าใหม่ ---- */
  const newDate = parseDate(p.date);
  if (!newDate) throw new AppError('วันที่ไม่ถูกต้อง');
  assertNotFuture(newDate);
  const newIso = isoDate(p.date);
  const newLot = txt(p.lotNo);
  if (!newLot) throw new AppError('ต้องระบุ Lot No.');
  if (!parseDate(p.expDate)) throw new AppError('ต้องระบุวันหมดอายุให้ถูกต้อง');
  const newExp = isoDate(p.expDate);
  const newQty = num(p.baseQty);
  if (!(newQty > 0)) throw new AppError('จำนวนต้องมากกว่า 0');

  const oldQty = num(cur.qty_base);
  const oldLot = txt(cur.lot_no);

  /* ขนาดบรรจุของรอบรับนี้ — แก้ได้เฉพาะรับเข้า · รายการจ่ายใช้ขนาดบรรจุของ Lot ที่จ่าย */
  const oldPack = isIn ? (num(cur.unit_qty) > 0 ? num(cur.unit_qty) : (item.packSize || 1)) : 0;
  let packSize = isIn ? oldPack : ((await lotPack(c, itemId, newLot)) || item.packSize || 1);
  let packChanged = false;
  if (isIn && txt(p.packSize) !== '') {
    const np = num(p.packSize);
    if (!(np > 0)) throw new AppError('ขนาดบรรจุต้องมากกว่า 0');
    if (np > 100000) throw new AppError('ขนาดบรรจุมากผิดปกติ — กรุณาตรวจตัวเลข');
    if (Math.abs(np - oldPack) > 0.0001) { packSize = np; packChanged = true; }
  }
  const costGivenIn = isIn && p.costPack !== undefined && p.costPack !== null && txt(p.costPack) !== '';
  if (costGivenIn && num(p.costPack) < 0) throw new AppError('ราคาทุนต้องไม่ติดลบ');
  const oldExp = fmtDate(cur.exp_date);
  const oldDate = fmtDate(cur.date);

  /* ปีงบที่ปิดยอดแล้ว: แก้ได้เฉพาะ Lot / วันหมดอายุ · แก้จำนวน วันที่ หรือราคา ต้องเปิดปีงบชั่วคราวก่อน */
  if (await isFyLocked(c, fiscalYearOf(cur.date)) || await isFyLocked(c, fiscalYearOf(newIso))) {
    const sameNumbers = fmtDate(newIso) === oldDate && Math.abs(newQty - oldQty) < 0.0001 && !packChanged &&
      (!costGivenIn || Math.abs(num(p.costPack) - num(cur.cost_pack)) < 0.0001);
    if (!sameNumbers) {
      await assertOpenDate(c, cur.date, 'แก้จำนวน วันที่ หรือราคาของรายการ');
      await assertOpenDate(c, newIso, 'ย้ายรายการไปวันที่');
    }
  }

  /* ---- แก้แล้วยอดคงเหลือต้องไม่ติดลบ (ตรวจทั้ง Lot เดิมและ Lot ใหม่ · ฐานข้อมูลตรวจซ้ำตอนเขียน) ---- */
  const sameLot = newLot === oldLot;
  const unitTxt = item.baseUnit;
  if (isIn) {
    const r0 = await lotRemain(c, itemId, oldLot);
    if (sameLot) {
      if (r0 + (newQty - oldQty) < -0.001) {
        throw new AppError('แก้แล้วยอดคงเหลือของ Lot ' + oldLot + ' จะติดลบ (คงเหลือตอนนี้ ' + round2(r0) + ' ' + unitTxt +
          ' — จ่ายออกไปแล้วมากกว่าจำนวนใหม่) — ให้แก้รายการจ่ายก่อน');
      }
    } else if (r0 - oldQty < -0.001) {
      throw new AppError('ย้ายแถวรับเข้านี้ไป Lot ' + newLot + ' ไม่ได้ — Lot เดิม ' + oldLot + ' ถูกจ่ายไปแล้ว ' +
        'ถ้าย้าย ยอด Lot เดิมจะติดลบ ' + fmtNum(round2(r0 - oldQty)) + ' ' + unitTxt + ' — ให้แก้ Lot ของรายการจ่ายไปพร้อมกัน');
    }
  } else if (sameLot) {
    const r0 = await lotRemain(c, itemId, oldLot);
    if (r0 + (oldQty - newQty) < -0.001) {
      throw new AppError('แก้แล้วยอดคงเหลือของ Lot ' + oldLot + ' จะติดลบ (คงเหลือตอนนี้ ' + round2(r0) + ' ' + unitTxt + ')');
    }
  } else {
    const targetRemain = await lotRemain(c, itemId, newLot);
    if (targetRemain - newQty < -0.001) {
      throw new AppError('Lot ' + newLot + ' มีของไม่พอให้ตัดจ่าย ' + round2(newQty) + ' ' + unitTxt + ' (คงเหลือ ' + round2(targetRemain) + ')');
    }
  }

  /* ---- ค่าใหม่ของแถว ---- */
  const typedUnit = txt(cur.unit_entered) || item.packUnit;
  /* ลงไว้เป็นหน่วยย่อย (เช่น เม็ด) จำนวนที่พิมพ์ = จำนวนหน่วยย่อย ไม่ต้องหาร */
  const typedInBase = typedUnit === item.baseUnit && item.packUnit !== item.baseUnit;
  const set = {
    date: newIso, lot_no: newLot, exp_date: newExp, qty_base: newQty,
    qty_entered: typedInBase ? newQty : round2(newQty / (packSize || 1))
  };
  if (packChanged) set.unit_qty = packSize;

  /* ---- ราคาทุน ---- */
  let costBase = num(cur.cost_base);
  let costChanged = false, priceChanged = false, oldCostPack = 0, newCostPack = 0;
  if (isIn) {
    oldCostPack = num(cur.cost_pack);
    newCostPack = costGivenIn ? num(p.costPack) : oldCostPack;
    priceChanged = costGivenIn && Math.abs(newCostPack - oldCostPack) > 0.0001;
    /* ราคาต่อหน่วยใหญ่คงเดิม แต่ขนาดบรรจุเปลี่ยน → ราคาต่อหน่วยย่อยเปลี่ยน */
    if (priceChanged || (packChanged && newCostPack > 0)) {
      costBase = newCostPack > 0 ? round6(newCostPack / (packSize || 1)) : 0;
      if (priceChanged) set.cost_pack = newCostPack || null;
      set.cost_base = costBase || null;
      costChanged = true;
    }
  }
  if (costBase > 0) set.amount = round2(newQty * costBase);
  else if (costChanged) set.amount = null;

  /* แก้ราคารับเข้าแล้ว ให้คิดมูลค่ารายการจ่ายจาก Lot นี้ใหม่ ถ้าผู้ใช้สั่ง (แทน recalcLotOutValues_) */
  let outFix = null, outFixed = 0;
  if (costChanged && p.recalcOut === true) {
    const { results } = await c.db.prepare('SELECT id, qty_base FROM stock_out WHERE store = ? AND item_code = ? AND lot_no = ?')
      .bind(c.store, itemId, newLot).all();
    outFixed = results.length;
    if (outFixed) {
      outFix = c.db.prepare(`UPDATE stock_out SET cost_base = json_extract(j.value, '$[1]'), amount = json_extract(j.value, '$[2]')
          FROM json_each(?) AS j WHERE stock_out.id = json_extract(j.value, '$[0]')`)
        .bind(JSON.stringify(results.map(o => [o.id, costBase || null, costBase > 0 ? round2(num(o.qty_base) * costBase) : null])));
    }
  }

  /* ---- ร่องรอยการแก้ ---- */
  const changes = [];
  if (fmtDate(newIso) !== oldDate) changes.push('วันที่ ' + oldDate + '→' + fmtDate(newIso));
  if (newLot !== oldLot) changes.push('Lot ' + oldLot + '→' + newLot);
  if (fmtDate(newExp) !== oldExp) changes.push('หมดอายุ ' + oldExp + '→' + fmtDate(newExp));
  if (packChanged) changes.push('ขนาดบรรจุ ' + fmtNum(oldPack) + '→' + fmtNum(packSize) + ' ' + item.baseUnit + '/' + typedUnit);
  if (Math.abs(newQty - oldQty) > 0.001) changes.push('จำนวน ' + round2(oldQty) + '→' + round2(newQty) + ' ' + item.baseUnit);
  if (priceChanged) changes.push('ราคาทุน ' + fmtBaht(oldCostPack) + '→' + fmtBaht(newCostPack) + '/' + typedUnit);
  if (costChanged) {
    changes.push('ราคาต่อ' + item.baseUnit + ' ' + fmtBaht(num(cur.cost_base)) + '→' + fmtBaht(costBase) +
      (outFixed ? ' (ปรับมูลค่ารายการจ่าย ' + outFixed + ' แถว)' : ''));
  }
  const stamp = nowBkk();
  const trail = '[แก้ไข ' + fmtStamp(stamp) + ' โดย ' + me.name + ': ' + (changes.length ? changes.join(' · ') : 'ปรับข้อความ') + ' — ' + reason + ']';
  const newNote = txt(p.note) || txt(cur.note).replace(TRAIL_RE, '').trim();
  set.note = (newNote ? newNote + ' ' : '') + trail;
  set.updated_at = stamp;
  set.updated_by = me.name;

  const cols = Object.keys(set);
  await runEdit(c, [
    c.db.prepare(`UPDATE ${table} SET ${cols.map(k => k + ' = ?').join(', ')} WHERE store = ? AND id = ?`)
      .bind(...cols.map(k => set[k]), c.store, id),
    outFix,
    refreshItemCostsStmt(c, [itemId]),
    ...touchStmts(c)
  ]);
  return { message: changes.length ? 'แก้ไขเรียบร้อย — ' + changes.join(' · ') : 'บันทึกการแก้ไขเรียบร้อย', changes };
}

/** ลบรายการเคลื่อนไหวทีละแถว — ใช้ตอนบันทึกผิดรายการยาไปเลย
 *  กันพลาด: ตรวจว่าแถวยังเป็นแถวเดิม · ลบแล้วยอดไม่ติดลบ · ลงจุดย้อนกลับก่อนลบเสมอ */
export async function deleteMovement(c, payload) {
  const me = assertRole(c, ['Editor', 'Admin']);
  const p = payload || {};
  const { isIn, r: cur, id } = await movementRow(c, p.src, p.row, 'ไม่พบรายการที่ต้องการลบ');
  const sheetName = isIn ? SHEET_NAME.IN : SHEET_NAME.OUT;

  const reason = txt(p.reason);
  if (!reason) throw new AppError('กรุณาระบุเหตุผลที่ลบ เพื่อให้ตรวจสอบย้อนหลังได้');
  if (reason.length > 200) throw new AppError('เหตุผลยาวเกินไป');
  if (isIn && txt(cur.in_type) === OPEN_TYPE) throw carryError();
  const itemId = txt(cur.item_code);
  const lotNo = txt(cur.lot_no);
  const qty = num(cur.qty_base);
  await assertOpenDate(c, cur.date, 'ลบรายการ');

  if (txt(p.expectItemId) && txt(p.expectItemId) !== itemId) {
    throw new AppError('ข้อมูลเปลี่ยนไประหว่างที่เปิดหน้านี้ค้างไว้ (แถวนี้กลายเป็น "' + txt(cur.item_name) + '" แล้ว) — ' +
      'กรุณาปิดหน้านี้ แล้วกดโหลด Stock Card ใหม่');
  }
  if (txt(p.expectLotNo) && txt(p.expectLotNo) !== lotNo) throw staleError();

  /* ลบรายการรับเข้าเท่ากับเอาของออกจาก Lot — ถ้าของนั้นถูกจ่ายไปแล้ว ยอดจะติดลบ */
  if (isIn) {
    const remain = await lotRemain(c, itemId, lotNo);
    if (round2(remain - qty) < 0) {
      throw new AppError('ลบไม่ได้ — Lot ' + lotNo + ' ถูกจ่ายออกไปแล้วบางส่วน ' +
        'ถ้าลบรายการรับเข้านี้ ยอดคงเหลือจะติดลบ ' + round2(remain - qty) + ' ' + (txt(cur.unit_entered) || 'หน่วย') +
        '\n\nให้ลบรายการเบิกจ่ายของ Lot นี้ออกก่อน แล้วค่อยกลับมาลบรายการรับเข้า');
    }
  }

  /* ข้อมูลเดิมทั้งแถว (18 ช่องแรกเหมือนระบบเดิม) เก็บไว้ในประวัติแก้ไข */
  const before = (isIn
    ? [fmtDate(cur.date), itemId, cur.item_name, lotNo, fmtDate(cur.exp_date), qty, cur.unit_entered, cur.qty_entered,
      cur.cost_pack, cur.cost_base, cur.amount, cur.received_from, cur.req_no, cur.in_type, cur.note, cur.batch_no, cur.recorded_by, fmtStamp(cur.recorded_at)]
    : [fmtDate(cur.date), itemId, cur.item_name, lotNo, fmtDate(cur.exp_date), qty, cur.unit_entered, cur.qty_entered,
      cur.out_type, cur.issued_to, cur.disposal_no, cur.cost_base, cur.amount, cur.note, cur.batch_no, cur.recorded_by, fmtStamp(cur.recorded_at), fmtStamp(cur.updated_at)]
  ).map(v => (v === null || v === undefined ? '' : String(v))).join(' | ');

  await runEdit(c, [
    checkpointStmt(c, 'ก่อนลบรายการ ' + sheetName + ' id ' + id),
    editLogStmt(c, { editor: me.name, kind: 'ลบรายการเคลื่อนไหว', sheet: sheetName, refId: id, ref: itemId + ' / ' + lotNo, before, after: '(ลบทั้งแถว)', note: reason }),
    c.db.prepare(`DELETE FROM ${isIn ? 'stock_in' : 'stock_out'} WHERE store = ? AND id = ?`).bind(c.store, id),
    isIn ? refreshItemCostsStmt(c, [itemId]) : null,
    ...touchStmts(c)
  ]);
  return { message: 'ลบรายการ ' + txt(cur.item_name) + ' (Lot ' + lotNo + ') เรียบร้อย', backupUrl: '', itemId, lotNo };
}

/* ============ แก้วันที่ของทั้งชุดบันทึก ============
 * กรณีที่เจอบ่อย: ลงข้อมูลย้อนหลังแต่ลืมเปลี่ยนวันที่ในหัวฟอร์ม ข้อมูลเลยไปกองอยู่เดือนปัจจุบัน
 * แถวตรวจนับ: ระบบเดิมเขียนวันที่ทับช่องรอบเดือน (ช่องแรกของชีตตรวจนับ) — ที่นี่แก้ "วันที่นับ" แทน รอบเดือนคงเดิม */

async function batchRows(c, id) {
  const q = (sql) => c.db.prepare(sql).bind(c.store, id).all().then(r => r.results);
  const [ins, outs, cnts] = await Promise.all([
    q('SELECT id, date, item_name, lot_no, qty_base, note FROM stock_in WHERE store = ? AND batch_no = ? ORDER BY id'),
    q('SELECT id, date, item_name, lot_no, qty_base, note FROM stock_out WHERE store = ? AND batch_no = ? ORDER BY id'),
    q('SELECT id, count_date AS date, item_name, lot_no, counted_qty AS qty_base FROM counts WHERE store = ? AND batch_no = ? ORDER BY id')
  ]);
  return [
    { label: 'รับเข้า', table: 'stock_in', rows: ins },
    { label: 'เบิกจ่าย', table: 'stock_out', rows: outs },
    { label: 'ตรวจนับ', table: 'counts', rows: cnts }
  ];
}

export async function previewBatchDateChange(c, batchId, newDate) {
  const id = txt(batchId);
  if (!id) throw new AppError('กรุณาระบุเลขที่ชุดบันทึก');
  const d = parseDate(newDate) ? isoDate(newDate) : '';
  const parts = [];
  let total = 0, oldDate = '';
  (await batchRows(c, id)).forEach(sp => {
    if (!sp.rows.length) return;
    if (!oldDate) oldDate = fmtDate(sp.rows[0].date);
    total += sp.rows.length;
    parts.push({
      label: sp.label, count: sp.rows.length,
      sample: sp.rows.slice(0, 5).map(r => ({ name: txt(r.item_name), lotNo: txt(r.lot_no), qty: num(r.qty_base), date: fmtDate(r.date) }))
    });
  });
  const head = await batchHead(c, id);
  return {
    batchId: id, found: total > 0, total, parts,
    oldDate, oldMonth: oldDate ? monthLabel(monthKey(oldDate)) : '',
    newDate: d ? fmtDate(d) : '', newMonth: d ? monthLabel(monthKey(d)) : '',
    type: head ? txt(head.kind) : '', operator: head ? txt(head.recorded_by) : '', savedAt: head ? fmtStamp(head.recorded_at) : ''
  };
}

/** เปลี่ยนเฉพาะ "วันที่ทำรายการ" ของทุกแถวในชุด — ไม่แตะจำนวน Lot วันหมดอายุ หรือราคา */
export async function changeBatchDate(c, batchId, newDate, reason) {
  const me = assertRole(c, ['Editor', 'Admin']);
  const id = txt(batchId);
  if (!id) throw new AppError('กรุณาระบุเลขที่ชุดบันทึก');
  const d = parseDate(newDate);
  if (!d) throw new AppError('วันที่ใหม่ไม่ถูกต้อง');
  assertNotFuture(d);
  const dIso = isoDate(newDate);
  const head = await batchHead(c, id);
  await assertOpenDate(c, head ? head.txn_date : '', 'ย้ายวันที่ชุดบันทึก');
  await assertOpenDate(c, dIso, 'ย้ายชุดบันทึกไปวันที่');
  const why = txt(reason);
  if (!why) throw new AppError('กรุณาระบุเหตุผลที่แก้ เพื่อให้ตรวจสอบย้อนหลังได้');

  const stamp = nowBkk(), stampText = fmtStamp(stamp);
  const dateText = fmtDate(dIso);
  const specs = await batchRows(c, id);
  const changed = specs.reduce((s, sp) => s + sp.rows.length, 0);
  if (!changed) throw new AppError('ไม่พบรายการของชุดบันทึก ' + id);
  const oldDate = fmtDate(specs.find(sp => sp.rows.length).rows[0].date);

  const stmts = [];
  specs.slice(0, 2).forEach(sp => {
    if (!sp.rows.length) return;
    const rows = sp.rows.map(r => {
      const cur = txt(r.note).replace(TRAIL_RE, '').trim();
      const trail = '[แก้ไข ' + stampText + ' โดย ' + me.name + ': วันที่ ' + fmtDate(r.date) + '→' + dateText + ' — ' + why + ']';
      return [r.id, (cur ? cur + ' ' : '') + trail];
    });
    stmts.push(c.db.prepare(`UPDATE ${sp.table} SET date = ?, updated_at = ?, updated_by = ?, note = json_extract(j.value, '$[1]')
        FROM json_each(?) AS j WHERE ${sp.table}.id = json_extract(j.value, '$[0]')`).bind(dIso, stamp, me.name, JSON.stringify(rows)));
  });
  if (specs[2].rows.length) stmts.push(c.db.prepare('UPDATE counts SET count_date = ? WHERE store = ? AND batch_no = ?').bind(dIso, c.store, id));
  if (head) {
    const note = txt(head.note).replace(/\s*\[แก้วันที่[^\]]*\]/g, '').trim();
    stmts.push(c.db.prepare('UPDATE batches SET txn_date = ?, period = ?, note = ? WHERE id = ?').bind(
      dIso, monthKey(dIso),
      (note ? note + ' ' : '') + '[แก้วันที่ ' + stampText + ' โดย ' + me.name + ': ' + oldDate + '→' + dateText + ' — ' + why + ']', head.id));
  }
  await runEdit(c, [...stmts, ...touchStmts(c)]);
  return {
    message: 'ย้ายชุด ' + id + ' จากวันที่ ' + oldDate + ' ไปเป็น ' + dateText + ' เรียบร้อย ' + changed + ' แถว',
    changed, oldDate, newDate: dateText, newMonth: monthLabel(monthKey(dIso))
  };
}
