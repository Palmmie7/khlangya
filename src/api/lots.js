/* รายงานแยก Lot และรายงานที่ต่อยอดจากยอดคงเหลือ — พอร์ตจาก Stock.gs
 * ระบบเดิมเขียนชีต "รายงานแยก Lot" ใหม่ทุกครั้งที่บันทึก แล้วรายงานอื่นอ่านชีตนั้น
 * ระบบใหม่ให้ฐานข้อมูลรวมยอดราย Lot ทุกครั้งที่ขอ (lotReport) ผลเหมือน generateLotReport + getLotReport */

import { AppError, num, nowBkk, STORES, STORE_DEFAULT, txt } from '../lib/util.js';
import { COLD_CATEGORIES, OUT_TYPE, STORE_META } from '../lib/constants.js';
import {
  catIn, daysUntil, fmtDate, fmtStamp, GROUP_DEFAULT, isoDate, monthKey, parseDate, round2, round6, todayIso
} from '../lib/dates.js';
import { setting, settingNum, writeSettings } from '../lib/settings.js';
import { assertRole } from './guard.js';
import { getItems, itemMap, OPEN_TYPE } from './items.js';

const storeMeta = s => STORE_META[s] || STORE_META[STORE_DEFAULT];
const collator = new Intl.Collator('th');

/** สถานะ Lot (แทน lotStatus_) */
export function lotStatus(expDate, remain, alertDays, criticalDays) {
  if (remain <= 0) return 'หมดสต็อก';
  const days = daysUntil(expDate);
  if (days === null) return 'ไม่ระบุวันหมดอายุ';
  if (days < 0) return 'หมดอายุแล้ว';
  if (days <= criticalDays) return 'ใกล้หมดอายุมาก';
  if (days <= alertDays) return 'ใกล้หมดอายุ';
  return 'ปกติ';
}

/**
 * ยอดราย Lot ของคลัง (แทน generateLotReport + getLotReport)
 *   วันหมดอายุของ Lot = วันหมดอายุแรกที่ไม่ว่างในบันทึกรับเข้า (Lot ที่ไม่มีรับเข้า ใช้ของแถวจ่ายแรก)
 *   ราคาทุน = ถัวเฉลี่ยจากบันทึกรับเข้าที่มีราคา (ปัด 6 ตำแหน่ง) ไม่มีใช้ราคาในทะเบียน
 *   เรียงตามชื่อรายการ แล้ววันหมดอายุ — ลำดับเดียวกับชีตของระบบเดิม
 */
export async function lotReport(c, store) {
  const st = store || c.store;
  const ctx = st === c.store ? c : Object.assign({}, c, { store: st, _items: null, _settings: c._settings });
  const [items, alertDays, criticalDays, { results }] = await Promise.all([
    itemMap(ctx),
    settingNum(c, 'เตือนใกล้หมดอายุ (วัน)', 90),
    settingNum(c, 'เตือนใกล้หมดอายุระดับวิกฤต (วัน)', 30),
    c.db.prepare(`
      WITH ins AS (SELECT item_code, lot_no, SUM(qty_base) AS q, MIN(id) AS first FROM stock_in WHERE store = ?1 GROUP BY 1, 2),
           outs AS (SELECT item_code, lot_no, SUM(qty_base) AS q, MIN(id) AS first FROM stock_out WHERE store = ?1 GROUP BY 1, 2),
           cost AS (SELECT item_code, lot_no, SUM(qty_base * cost_base) AS v, SUM(qty_base) AS q FROM stock_in
                     WHERE store = ?1 AND qty_base > 0 AND cost_base > 0 GROUP BY 1, 2),
           k AS (SELECT item_code, lot_no FROM ins UNION SELECT item_code, lot_no FROM outs)
      SELECT k.item_code, k.lot_no, COALESCE(ins.q, 0) AS in_q, COALESCE(outs.q, 0) AS out_q,
        CASE WHEN ins.first IS NOT NULL THEN ins.first ELSE 1000000000000 + outs.first END AS ord,
        CASE WHEN ins.first IS NOT NULL
          THEN COALESCE((SELECT exp_date FROM stock_in s WHERE s.store = ?1 AND s.item_code = k.item_code AND s.lot_no = k.lot_no
                          AND s.exp_date <> '' ORDER BY s.id LIMIT 1), '')
          ELSE COALESCE((SELECT exp_date FROM stock_out s WHERE s.id = outs.first), '') END AS exp_date,
        cost.v AS cost_v, cost.q AS cost_q
      FROM k LEFT JOIN ins USING (item_code, lot_no) LEFT JOIN outs USING (item_code, lot_no) LEFT JOIN cost USING (item_code, lot_no)
      ORDER BY ord`).bind(st).all()
  ]);
  const out = results.map(r => {
    const item = items[r.item_code] || { name: r.item_code, category: '', packSize: 1, baseUnit: 'หน่วย', packUnit: 'หน่วย', costBase: 0 };
    const inQty = round2(r.in_q), outQty = round2(r.out_q);
    const remain = round2(r.in_q - r.out_q);
    const cost = (r.cost_q > 0 ? round6(r.cost_v / r.cost_q) : 0) || item.costBase || 0;
    const expDate = fmtDate(r.exp_date);
    return {
      itemId: txt(r.item_code), name: item.name, category: item.category,
      lotNo: txt(r.lot_no), expDate,
      inQty, outQty, remain, baseUnit: item.baseUnit,
      remainPack: round2(remain / (item.packSize || 1)), packUnit: item.packUnit,
      costBase: cost, value: round2(remain * cost),
      daysLeft: daysUntil(r.exp_date),
      status: lotStatus(r.exp_date, remain, alertDays, criticalDays)
    };
  });
  out.sort((a, b) => {
    if (a.name !== b.name) return collator.compare(String(a.name), String(b.name));
    const da = parseDate(a.expDate), db = parseDate(b.expDate);
    if (da && db) return da.t - db.t;
    return 0;
  });
  return out;
}

export async function getLotReport(c) { return lotReport(c); }

const byExpiry = (a, b) => {
  const da = parseDate(a.expDate), db = parseDate(b.expDate);
  if (da && db) return da.t - db.t;
  if (da) return -1;
  if (db) return 1;
  return 0;
};

/** Lot ที่ยังเบิกได้ของรายการหนึ่ง เรียงหมดอายุก่อนขึ้นก่อน */
export async function getAvailableLots(c, itemId) {
  return (await lotReport(c)).filter(l => l.itemId === txt(itemId) && l.remain > 0).sort(byExpiry);
}

/** ขนาดบรรจุล่าสุด และวันที่รับล่าสุด (ไม่นับยกยอด ถ้ามีแต่ยกยอดใช้วันยกยอด) ต่อ Lot — แทน lotPackMap_ / lotRecvMap_ */
async function lotPackRecv(c) {
  const { results } = await c.db.prepare(`SELECT item_code, lot_no, date, qty_base, unit_qty, in_type FROM stock_in WHERE store = ? ORDER BY id`).bind(c.store).all();
  const packs = {}, real = {}, carry = {};
  results.forEach(r => {
    const k = r.item_code + '|' + r.lot_no;
    if (num(r.unit_qty) > 0) packs[k] = num(r.unit_qty);
    const d = parseDate(r.date);
    if (!d || num(r.qty_base) <= 0) return;
    const bag = r.in_type === OPEN_TYPE ? carry : real;
    if (!bag[k] || d.t > bag[k].t) bag[k] = { t: d.t, text: fmtDate(r.date) };
  });
  const recv = {};
  Object.keys(carry).forEach(k => { recv[k] = carry[k].text; });
  Object.keys(real).forEach(k => { recv[k] = real[k].text; });
  return { packs, recv };
}

/** Lot ทั้งหมดที่มีของเหลือ ใช้เติมดรอปดาวน์ในหน้าบันทึกเป็นชุด */
export async function getAllAvailableLots(c) {
  const [lots, { packs, recv }] = await Promise.all([lotReport(c), lotPackRecv(c)]);
  const map = {};
  lots.filter(l => l.remain > 0).forEach(l => {
    (map[l.itemId] = map[l.itemId] || []).push({
      lotNo: l.lotNo, expDate: l.expDate, remain: l.remain, remainPack: l.remainPack,
      packSize: packs[l.itemId + '|' + l.lotNo] || 0, recvDate: recv[l.itemId + '|' + l.lotNo] || '',
      baseUnit: l.baseUnit, packUnit: l.packUnit, costBase: l.costBase, daysLeft: l.daysLeft, status: l.status
    });
  });
  Object.keys(map).forEach(id => map[id].sort((a, b) => {
    const da = parseDate(a.expDate), db = parseDate(b.expDate);
    return da && db ? da.t - db.t : 0;
  }));
  return map;
}

/* ============ ตรวจนับ ============ */

/** รายการพร้อมยอดตามระบบสำหรับกรอกตรวจนับ — ของที่ไม่ติดตาม Lot รวมเป็นแถวเดียวต่อรายการ */
export async function getCountSheet(c, category) {
  const cat = txt(category);
  const [items, lots] = await Promise.all([itemMap(c), lotReport(c)]);
  const out = [], merged = {};
  lots.filter(l => l.remain > 0 && catIn(cat, l.category)).forEach(l => {
    const it = items[l.itemId];
    if (it && !it.trackLot) {
      if (!merged[l.itemId]) {
        merged[l.itemId] = { itemId: l.itemId, name: l.name, category: l.category, lotNo: '', expDate: '', baseUnit: l.baseUnit, packUnit: l.packUnit, systemQty: 0, systemPack: 0, status: '', actual: '', merged: true };
        out.push(merged[l.itemId]);
      }
      merged[l.itemId].systemQty = round2(merged[l.itemId].systemQty + l.remain);
      merged[l.itemId].systemPack = round2(merged[l.itemId].systemPack + l.remainPack);
      return;
    }
    out.push({ itemId: l.itemId, name: l.name, category: l.category, lotNo: l.lotNo, expDate: l.expDate, baseUnit: l.baseUnit, packUnit: l.packUnit, systemQty: l.remain, systemPack: l.remainPack, status: l.status, actual: '' });
  });
  return out;
}

/** ใบตรวจนับยอดประจำเดือน (พิมพ์ถือไปนับที่ชั้นวาง) — opt = { category, group, includeZero, includeNoLot } */
export async function getCountWorksheet(c, opt) {
  const o = opt || {};
  const cat = txt(o.category), grp = txt(o.group);
  const [items, lots, alertDays] = await Promise.all([itemMap(c), lotReport(c), settingNum(c, 'เตือนใกล้หมดอายุ (วัน)', 90)]);
  const inScope = it => it && it.status === 'ใช้งาน' && catIn(cat, it.category) && !(grp && grp !== 'ALL' && it.group !== grp);
  const byItem = {};
  lots.forEach(l => {
    if (!o.includeZero && !(l.remain > 0)) return;
    if (!inScope(items[l.itemId])) return;
    (byItem[l.itemId] = byItem[l.itemId] || []).push(l);
  });
  if (o.includeNoLot) Object.keys(items).forEach(id => { if (inScope(items[id]) && !byItem[id]) byItem[id] = []; });
  const cats = storeMeta(c.store).categories;
  const rows = Object.keys(byItem).map(id => {
    const it = items[id];
    const size = it.packSize || 1;
    const mine = byItem[id].slice().sort((a, b) => {
      const da = parseDate(a.expDate), db = parseDate(b.expDate);
      if (da && db) return da.t - db.t;
      if (da) return -1;
      if (db) return 1;
      return txt(a.lotNo).localeCompare(txt(b.lotNo));
    });
    const totalBase = mine.reduce((s, l) => s + l.remain, 0);
    return {
      itemId: id, name: it.name, category: it.category, group: it.group, packUnit: it.packUnit, baseUnit: it.baseUnit, packSize: size,
      aliases: it.aliases || '', totalBase: round2(totalBase), totalPack: round2(totalBase / size),
      value: round2(mine.reduce((s, l) => s + l.value, 0)),
      lots: mine.map(l => ({
        lotNo: l.lotNo, expDate: l.expDate, daysLeft: l.daysLeft, remain: l.remain, remainPack: round2(l.remain / size),
        costBase: l.costBase, value: l.value,
        expired: l.daysLeft !== null && l.daysLeft < 0,
        nearExp: l.daysLeft !== null && l.daysLeft >= 0 && l.daysLeft <= alertDays
      }))
    };
  }).sort((a, b) => {
    if (a.category !== b.category) return cats.indexOf(a.category) - cats.indexOf(b.category);
    return collator.compare(a.name, b.name);
  });
  return {
    generatedAt: fmtStamp(nowBkk()), alertDays, category: cat || 'ALL', group: grp || 'ALL',
    itemCount: rows.length, lotCount: rows.reduce((s, r) => s + r.lots.length, 0),
    totalValue: round2(rows.reduce((s, r) => s + r.value, 0)), rows
  };
}

/* ============ แจ้งเตือน / ทะเบียนใกล้หมดอายุ ============ */

/** ของใกล้หมดอายุของทุกคลัง (เด้งตอนเข้าระบบ) */
export async function getExpiryAlert(c) {
  const [alertDays, criticalDays] = await Promise.all([
    settingNum(c, 'เตือนใกล้หมดอายุ (วัน)', 90), settingNum(c, 'เตือนใกล้หมดอายุระดับวิกฤต (วัน)', 30)
  ]);
  const out = [];
  for (const st of STORES) {
    try {
      const lots = (await lotReport(c, st)).filter(l => l.remain > 0 &&
        (l.status === 'หมดอายุแล้ว' || l.status === 'ใกล้หมดอายุมาก' || l.status === 'ใกล้หมดอายุ'));
      lots.sort((a, b) => (a.daysLeft || 0) - (b.daysLeft || 0));
      const expired = lots.filter(l => l.status === 'หมดอายุแล้ว');
      const critical = lots.filter(l => l.status === 'ใกล้หมดอายุมาก');
      out.push({
        store: st, key: storeMeta(st).key, title: storeMeta(st).title,
        expired: expired.length, critical: critical.length, near: lots.length - expired.length - critical.length,
        value: round2(lots.reduce((a, l) => a + (l.value || 0), 0)), total: lots.length,
        lots: lots.slice(0, 30).map(l => ({
          name: l.name, lotNo: l.lotNo, expDate: l.expDate, daysLeft: l.daysLeft, status: l.status,
          remainPack: l.remainPack, packUnit: l.packUnit, remain: l.remain, baseUnit: l.baseUnit, value: l.value
        }))
      });
    } catch { /* คลังที่อ่านไม่ได้ข้ามไป ไม่ให้การแจ้งเตือนทำให้เข้าระบบไม่ได้ */ }
  }
  return { alertDays, criticalDays, stores: out };
}

/** ทะเบียนยาใกล้หมดอายุ — Lot ที่มีของ หมดอายุภายใน n เดือน (วันตัด = วันเดียวกันของเดือนที่ n) */
export async function getExpiryRegister(c, opt) {
  const o = opt || {};
  const months = Math.max(1, Math.min(60, Math.round(num(o.months) || 6)));
  const today = parseDate(todayIso());
  const cutD = new Date(Date.UTC(today.y, today.m - 1 + months, today.d));
  const cutDays = Math.round((cutD.getTime() - today.t) / 86400000);
  const cat = txt(o.category), grp = txt(o.group);
  const [items, lots] = await Promise.all([itemMap(c), lotReport(c)]);
  const rows = [];
  lots.forEach(l => {
    if (!(l.remain > 0) || l.daysLeft === null || l.daysLeft > cutDays) return;
    if (l.daysLeft < 0 && !o.includeExpired) return;
    if (!catIn(cat, l.category)) return;
    const it = items[l.itemId] || {};
    if (grp && grp !== 'ALL' && it.group !== grp) return;
    rows.push({
      itemId: l.itemId, name: l.name, category: l.category, group: it.group || '',
      lotNo: l.lotNo, expDate: l.expDate, expISO: isoDate(l.expDate), expMonth: monthKey(l.expDate),
      daysLeft: l.daysLeft, status: l.status, remain: l.remain, baseUnit: l.baseUnit, remainPack: l.remainPack, packUnit: l.packUnit, value: l.value
    });
  });
  rows.sort((a, b) => (a.daysLeft - b.daysLeft) || collator.compare(String(a.name), String(b.name)));
  return {
    months, cutDate: cutD.toISOString().slice(0, 10), generatedAt: fmtStamp(nowBkk()).slice(0, 16),
    category: cat || 'ALL', group: grp || 'ALL', includeExpired: !!o.includeExpired,
    itemCount: Object.keys(rows.reduce((m, r) => { m[r.itemId] = 1; return m; }, {})).length,
    lotCount: rows.length, expiredCount: rows.filter(r => r.daysLeft < 0).length,
    totalValue: round2(rows.reduce((a, r) => a + (r.value || 0), 0)), rows
  };
}

/* ============ ยอด ณ วันที่ ============ */

/** คงเหลือของทุกรายการ ณ สิ้นวันที่กำหนด (หน่วยย่อย) */
export async function getBalancesAt(c, toDate) {
  const iso = isoDate(toDate);
  if (!iso) throw new AppError('วันที่ไม่ถูกต้อง');
  const { results } = await c.db.prepare(`SELECT item_code, SUM(q) AS bal FROM (
      SELECT item_code, qty_base AS q FROM stock_in WHERE store = ?1 AND date <> '' AND date <= ?2
      UNION ALL SELECT item_code, -qty_base FROM stock_out WHERE store = ?1 AND date <> '' AND date <= ?2)
    WHERE item_code <> '' GROUP BY item_code`).bind(c.store, iso).all();
  const bal = {};
  results.forEach(r => { bal[r.item_code] = round2(r.bal); });
  return bal;
}

/** ยอดราย Lot ณ สิ้นวันของแต่ละวันที่ (สูงสุด 6 วัน) → { วันที่: { 'รหัส|Lot': ยอด } } */
export async function getLotBalancesAt(c, dates) {
  const ends = (dates || []).slice(0, 6).map(x => {
    const iso = isoDate(x);
    if (!iso) throw new AppError('วันที่ไม่ถูกต้อง');
    return { key: txt(x), iso, bal: {} };
  });
  if (!ends.length) return {};
  const maxIso = ends.reduce((m, e) => (e.iso > m ? e.iso : m), '');
  const { results } = await c.db.prepare(`SELECT item_code, lot_no, date, SUM(q) AS q FROM (
      SELECT item_code, lot_no, date, qty_base AS q FROM stock_in WHERE store = ?1 AND date <> '' AND date <= ?2
      UNION ALL SELECT item_code, lot_no, date, -qty_base FROM stock_out WHERE store = ?1 AND date <> '' AND date <= ?2)
    GROUP BY 1, 2, 3`).bind(c.store, maxIso).all();
  results.forEach(r => {
    const k = r.item_code + '|' + r.lot_no;
    ends.forEach(e => { if (r.date <= e.iso) e.bal[k] = round2((e.bal[k] || 0) + r.q); });
  });
  const out = {};
  ends.forEach(e => { out[e.key] = e.bal; });
  return out;
}

/** สรุปมูลค่าคงคลังในช่วงวันที่ แยกกลุ่มยา: ยกมา + รับเข้า − จ่ายออก = คงคลังสิ้นงวด */
export async function getStockValueSummary(c, f) {
  const o = f || {};
  const from = isoDate(o.from), to = isoDate(o.to);
  if (!from || !to) throw new AppError('วันที่ไม่ถูกต้อง');
  const cat = txt(o.category), grp = txt(o.group), only = txt(o.itemId);   // itemId: รายงานรับ-จ่ายรายเดือนกรองรายการเดียวได้
  const [items, { results }] = await Promise.all([
    itemMap(c),
    c.db.prepare(`
      WITH cost AS (SELECT item_code, lot_no, SUM(qty_base * cost_base) AS v, SUM(qty_base) AS q FROM stock_in
                     WHERE store = ?1 AND qty_base > 0 AND cost_base > 0 GROUP BY 1, 2),
           m AS (
             SELECT item_code, lot_no, qty_base AS q, (date < ?2 OR in_type = ?4) AS open, 1 AS sign FROM stock_in
              WHERE store = ?1 AND date <> '' AND date <= ?3
             UNION ALL
             SELECT item_code, lot_no, -qty_base, date < ?2, -1 FROM stock_out WHERE store = ?1 AND date <> '' AND date <= ?3)
      SELECT m.item_code, m.lot_no, SUM(m.q) AS close, SUM(CASE WHEN m.open THEN m.q ELSE 0 END) AS open,
        SUM(CASE WHEN NOT m.open AND m.sign > 0 THEN m.q ELSE 0 END) AS in_q,
        SUM(CASE WHEN NOT m.open AND m.sign < 0 THEN -m.q ELSE 0 END) AS out_q,
        cost.v AS cost_v, cost.q AS cost_q
      FROM m LEFT JOIN cost USING (item_code, lot_no) GROUP BY m.item_code, m.lot_no`).bind(c.store, from, to, OPEN_TYPE).all()
  ]);
  const out = {};
  const g0 = g => out[g] || (out[g] = { open: 0, inV: 0, outV: 0, close: 0, lots: 0, items: {} });
  const flow = {};
  results.forEach(r => {
    const item = items[r.item_code];
    if (!item || !catIn(cat, item.category) || (only && r.item_code !== only)) return;
    const g = item.group || GROUP_DEFAULT;
    if (grp && grp !== 'ALL' && g !== grp) return;
    const cost = (r.cost_q > 0 ? round6(r.cost_v / r.cost_q) : 0) || item.costBase || 0;
    const fl = flow[g] || (flow[g] = { inV: 0, outV: 0 });
    fl.inV += r.in_q * cost;
    fl.outV += r.out_q * cost;
    const s = g0(g);
    if (r.open > 0) s.open += r.open * cost;
    if (r.close > 0.0001) { s.close += r.close * cost; s.lots++; s.items[r.item_code] = 1; }
  });
  Object.keys(flow).forEach(g => { const s = g0(g); s.inV = flow[g].inV; s.outV = flow[g].outV; });
  Object.keys(out).forEach(g => {
    const s = out[g];
    out[g] = { open: round2(s.open), inV: round2(s.inV), outV: round2(s.outV), close: round2(s.close), lots: s.lots, items: Object.keys(s.items).length };
  });
  return out;
}

/* ============ ทะเบียนคุมการเบิกจ่าย (ใบเบิกย่อย) ============ */

export async function getDispenseRegister(c, filter) {
  const f = filter || {};
  const from = isoDate(f.from), to = isoDate(f.to);
  const cat = txt(f.category), grp = txt(f.group), itemId = txt(f.itemId);
  const onlyUse = f.onlyUse !== false;
  const meta = storeMeta(c.store);
  const where = ['store = ?', "date <> ''"], params = [c.store];
  if (onlyUse) { where.push('out_type = ?'); params.push(OUT_TYPE.USE); }
  if (itemId) { where.push('item_code = ?'); params.push(itemId); }
  if (from) { where.push('date >= ?'); params.push(from); }
  if (to) { where.push('date <= ?'); params.push(to); }
  const [items, { results }] = await Promise.all([
    itemMap(c), c.db.prepare(`SELECT * FROM stock_out WHERE ${where.join(' AND ')} ORDER BY id`).bind(...params).all()
  ]);
  const rows = [];
  results.forEach(r => {
    const item = items[txt(r.item_code)];
    if (!item) return;
    if (!catIn(cat, item.category)) return;
    if (grp && grp !== 'ALL' && (item.group || GROUP_DEFAULT) !== grp) return;
    const d = parseDate(r.date);
    if (!d) return;
    const size = item.packSize || 1;
    rows.push({
      date: fmtDate(r.date), sortKey: d.t - 7 * 3600000,
      itemId: item.itemId, name: item.name, category: item.category,
      group: meta.groups ? (item.group || GROUP_DEFAULT) : item.category,
      baseUnit: item.baseUnit, packUnit: item.packUnit, packSize: size,
      qty: num(r.qty_base), qtyPack: round2(num(r.qty_base) / size),
      lotNo: txt(r.lot_no), expDate: fmtDate(r.exp_date),
      type: txt(r.out_type), party: txt(r.issued_to), docNo: txt(r.disposal_no),
      value: num(r.amount), note: txt(r.note), by: txt(r.recorded_by)
    });
  });
  rows.sort((a, b) => a.sortKey - b.sortKey || collator.compare(String(a.name), String(b.name)));
  return rows;
}

/* ============ ชั้นวาง 3 มิติ ============ */

const SHELF_LAYOUT_KEY = 'ผังห้อง 3D';

async function shelfZone(c, st) {
  const ctx = Object.assign({}, c, { store: st, _items: null });
  const since = new Date(parseDate(todayIso()).t - 90 * 86400000).toISOString().slice(0, 10);
  const [items, lots, { results }] = await Promise.all([
    getItems(ctx), lotReport(ctx),
    c.db.prepare(`SELECT item_code, SUM(qty_base) AS q FROM stock_out WHERE store = ? AND out_type = ? AND date <> '' AND date >= ? GROUP BY 1`)
      .bind(st, OUT_TYPE.USE, since).all()
  ]);
  const used = {};
  results.forEach(r => { used[r.item_code] = r.q; });
  const lotsBy = {};
  lots.forEach(l => { if (l.remain > 0) (lotsBy[l.itemId] = lotsBy[l.itemId] || []).push(l); });
  const cats = storeMeta(st).categories.slice();
  const rows = [];
  items.forEach(it => {
    const mine = (lotsBy[it.itemId] || []).sort((a, b) => (a.daysLeft === null ? 1e9 : a.daysLeft) - (b.daysLeft === null ? 1e9 : b.daysLeft));
    if (it.status !== 'ใช้งาน' && !mine.length) return;
    const remain = round2(mine.reduce((a, l) => a + l.remain, 0));
    const perMonth = (used[it.itemId] || 0) / 3;
    const months = perMonth > 0 ? round2(remain / perMonth) : null;
    let status = 'ok';
    if (!mine.length) status = 'empty';
    else if (mine.some(l => l.status === 'หมดอายุแล้ว')) status = 'expired';
    else if (mine.some(l => l.status === 'ใกล้หมดอายุมาก' || l.status === 'ใกล้หมดอายุ')) status = 'near';
    else if (months !== null && months < 1) status = 'low';
    const cat = it.category || 'ไม่ระบุหมวด';
    if (!cats.includes(cat)) cats.push(cat);
    rows.push({
      itemId: it.itemId, name: it.name, category: cat, packUnit: it.packUnit, baseUnit: it.baseUnit,
      remain, remainPack: round2(remain / (it.packSize || 1)), months, status,
      value: round2(mine.reduce((a, l) => a + (l.value || 0), 0)),
      lots: mine.slice(0, 8).map(l => ({ lotNo: l.lotNo, expDate: l.expDate, daysLeft: l.daysLeft, remainPack: l.remainPack, status: l.status }))
    });
  });
  rows.sort((a, b) => collator.compare(String(a.name), String(b.name)));
  return { categories: cats.filter(cc => rows.some(r => r.category === cc)), cold: storeMeta(st).temperature ? COLD_CATEGORIES : [], items: rows };
}

/** ข้อมูลชั้นวางของทุกคลัง (คนละโซนในห้องเดียว) + ผังห้องที่จัดไว้ */
export async function getShelfData(c) {
  const zones = [];
  for (const st of STORES) {
    try {
      const z = await shelfZone(c, st);
      if (!z.items.length) continue;
      zones.push(Object.assign(z, { store: st, key: storeMeta(st).key, title: storeMeta(st).title }));
    } catch { /* คลังที่อ่านไม่ได้ข้ามไป */ }
  }
  let layout = null;
  try { layout = JSON.parse((await setting(c, SHELF_LAYOUT_KEY, '')) || 'null'); } catch { layout = null; }
  return { current: c.store, zones, layout };
}

/** ตรวจค่าผังห้องจากหน้าเว็บ — เก็บเฉพาะฟิลด์ที่รู้จัก ตัวเลขอยู่ในช่วงที่เป็นไปได้ (แทน cleanShelfLayout_) */
function cleanShelfLayout(raw) {
  const r = raw || {};
  const clamp = (v, a, b, d) => { const n = Number(v); return isFinite(n) ? Math.min(b, Math.max(a, n)) : d; };
  const str = (v, n) => txt(v).substring(0, n);
  const room = r.room || {};
  const W = clamp(room.W, 1, 30, 5), D = clamp(room.D, 1, 30, 3), H = clamp(room.H, 2, 5, 2.6);
  const door = Array.isArray(room.door) ? room.door : [];
  const dw = Math.min(D, clamp(num(door[1]) - num(door[0]), 0.4, 30, 0.6));
  const d0 = clamp(door[0], 0, D - dw, 0), d1 = d0 + dw;
  const TYPES = ['open', 'swing', 'sliding', 'sliding1', 'fridge', 'pallet', 'desk'];
  const fixtures = (Array.isArray(r.fixtures) ? r.fixtures : []).slice(0, 60).map(f0 => {
    const f = f0 || {};
    const id = txt(f.id);
    if (!/^[A-Za-z0-9_-]{1,24}$/.test(id) || id === 'wait') throw new AppError('รหัสตู้ไม่ถูกต้อง');
    const levelCats = {};
    Object.keys(f.levelCats || {}).slice(0, 40).forEach(cc => {
      const v = (Array.isArray(f.levelCats[cc]) ? f.levelCats[cc] : []).map(n => Math.round(num(n))).filter(n => n >= 1 && n <= 12).slice(0, 12);
      if (v.length && cc !== '__proto__') levelCats[str(cc, 80)] = v;
    });
    const range = txt(f.range), color = txt(f.color);
    return {
      id, type: TYPES.includes(txt(f.type)) ? txt(f.type) : 'open',
      title: str(f.title, 80) || 'ตู้', color: /^#[0-9a-fA-F]{6}$/.test(color) ? color : '#64748b',
      cats: (Array.isArray(f.cats) ? f.cats : []).slice(0, 40).map(cc => str(cc, 80)).filter(Boolean),
      levelCats, range: /^[A-Za-z]-[A-Za-z]$/.test(range) ? range : '', note: str(f.note, 300),
      face: ['S', 'N', 'E', 'W'].includes(txt(f.face)) ? txt(f.face) : 'S',
      x: clamp(f.x, 0, W, 0), z: clamp(f.z, 0, D, 0), w: clamp(f.w, 0.1, 10, 1), d: clamp(f.d, 0.1, 10, 0.4), h: clamp(f.h, 0.1, 4, 1.5),
      levels: Math.round(clamp(f.levels, 1, 12, 1)), units: Math.round(clamp(f.units, 1, 10, 1))
    };
  });
  if (new Set(fixtures.map(f => f.id)).size !== fixtures.length) throw new AppError('รหัสตู้ซ้ำกัน');
  const items = {};
  const src = r.items || {};
  Object.keys(src).slice(0, 3000).forEach(k => {
    const p = src[k], id = str(k, 40);
    if (id && id !== '__proto__' && Array.isArray(p) && fixtures.some(f => f.id === txt(p[0]))) {
      items[id] = [txt(p[0]), Math.max(0, Math.round(num(p[1]))), Math.max(-1, Math.round(num(p[2])))];
    }
  });
  return {
    v: 1,
    room: { W, D, H, door: [d0, d1], doorH: clamp(room.doorH, 1.5, H - 0.1, 2), doorOpen: txt(room.doorOpen) === 'out' ? 'out' : 'in', doorHinge: txt(room.doorHinge) === 'top' ? 'top' : 'bottom' },
    fixtures, items
  };
}

export async function saveShelfLayout(c, layout) {
  assertRole(c, ['Admin', 'Editor']);
  const clean = cleanShelfLayout(layout);
  const text = JSON.stringify(clean);
  if (text.length > 48000) throw new AppError('ผังใหญ่เกินไป — ลดจำนวนรายการที่จับวางเองลงก่อน');
  await writeSettings(c, [{ key: SHELF_LAYOUT_KEY, value: text }]);
  return clean;
}
