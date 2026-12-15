/* มูลค่ายา การสูญเสีย สรุปรายเดือน ภาพรวมสองคลัง แนวโน้มการใช้ — พอร์ตจาก Value.gs
 * ใช้ราคาทุนเป็นหลัก มูลค่าคิดจากราคาของ Lot ที่รับเข้าจริง
 * ระบบเดิมอ่านบันทึกรับ-จ่ายทั้งชีตแล้ววนบวกทีละแถว · ระบบใหม่ให้ฐานข้อมูลรวมยอดรายเดือน×รายการก่อน (CPU ไม่โตตามจำนวนแถว) */

import { AppError, num, nowBkk, STORES, STORE_DEFAULT, txt } from '../lib/util.js';
import { COLD_CATEGORIES, OUT_TYPE, STORE_META, TRANSFER_TYPES } from '../lib/constants.js';
import {
  addMonths, bkkMidnight, fiscalMonths, fiscalYearOf, fmtDate, fmtStamp, GROUP_DEFAULT, monthKey, monthLabel, normGroup,
  round2, round6, todayIso
} from '../lib/dates.js';
import { settingNum, settingsMap, touchStmts } from '../lib/settings.js';
import { assertRole } from './guard.js';
import { getItems, itemMap, OPEN_TYPE } from './items.js';
import { lotReport } from './lots.js';

/** บริบทของอีกคลัง (ใช้ในภาพรวมสองคลัง) — แคชรายการ/ปีปิดแยกตามคลัง */
export function storeCtx(c, store) {
  return !store || store === c.store ? c : Object.assign({}, c, { store, _items: null, _frozen: null });
}

/** ปีงบที่ปิดยอดแล้วของคลัง เรียงใหม่ไปเก่า (แทน fiscalFrozenYears_) */
export async function frozenYearsList(c) {
  const { results } = await c.db.prepare('SELECT DISTINCT fiscal_year AS y FROM fiscal_summary WHERE store = ?').bind(c.store).all();
  return results.map(r => num(r.y)).filter(Boolean).sort((a, b) => b - a);
}

/* ============ สถิติรายเดือน (แทน computeMonthlyStats_) ============
 * group ระบุ = นับเฉพาะรายการในกลุ่มยานั้น (รายการที่ไม่มีในทะเบียนนับเป็นกลุ่มทั่วไป) */
export async function monthlyStats(c, group) {
  const useGroup = !!txt(group) && txt(group) !== 'ALL';
  const wantGroup = normGroup(group);
  const alertDays = await settingNum(c, 'เตือนใกล้หมดอายุ (วัน)', 90);
  const [items, ins, outs] = await Promise.all([
    useGroup ? itemMap(c) : null,
    c.db.prepare(`SELECT substr(date, 1, 7) AS m, item_code, SUM(COALESCE(amount, 0)) AS v, SUM(qty_base) AS q
        FROM stock_in WHERE store = ?1 AND date <> '' AND in_type <> ?2 GROUP BY 1, 2 ORDER BY MIN(id)`).bind(c.store, OPEN_TYPE).all(),
    c.db.prepare(`SELECT substr(date, 1, 7) AS m, item_code, out_type, SUM(COALESCE(amount, 0)) AS v, SUM(qty_base) AS q,
        SUM(CASE WHEN out_type = ?3 AND exp_date <> '' AND julianday(exp_date) - julianday(date) BETWEEN 0 AND ?2
                 THEN COALESCE(amount, 0) ELSE 0 END) AS rescued
        FROM stock_out WHERE store = ?1 AND date <> '' GROUP BY 1, 2, 3 ORDER BY MIN(id)`).bind(c.store, alertDays, OUT_TYPE.USE).all()
  ]);
  const inGroup = id => !useGroup || ((items[txt(id)] || {}).group || GROUP_DEFAULT) === wantGroup;
  const stats = {};
  const bucket = m => stats[m] || (stats[m] = {
    month: m, label: monthLabel(m), inValue: 0, useValue: 0, lossExpired: 0, lossDamaged: 0, lossLost: 0,
    transferValue: 0, rescuedValue: 0, inQty: 0, useQty: 0, lossQty: 0
  });
  ins.results.forEach(r => {
    if (!inGroup(r.item_code)) return;
    const b = bucket(r.m);
    b.inValue += num(r.v); b.inQty += num(r.q);
  });
  outs.results.forEach(r => {
    if (!inGroup(r.item_code)) return;
    const b = bucket(r.m);
    const t = txt(r.out_type), v = num(r.v), q = num(r.q);
    if (t === OUT_TYPE.USE) { b.useValue += v; b.useQty += q; b.rescuedValue += num(r.rescued); }
    else if (t === OUT_TYPE.EXPIRED) { b.lossExpired += v; b.lossQty += q; }
    else if (t === OUT_TYPE.DAMAGED) { b.lossDamaged += v; b.lossQty += q; }
    else if (t === OUT_TYPE.LOST) { b.lossLost += v; b.lossQty += q; }
    else if (TRANSFER_TYPES.includes(t)) b.transferValue += v;
  });
  return Object.keys(stats).sort().map(m => {
    const b = stats[m];
    b.lossTotal = round2(b.lossExpired + b.lossDamaged + b.lossLost);
    ['inValue', 'useValue', 'transferValue', 'rescuedValue', 'lossExpired', 'lossDamaged', 'lossLost'].forEach(k => { b[k] = round2(b[k]); });
    b.lossRatio = b.inValue > 0 ? round2((b.lossTotal / b.inValue) * 100) : 0;
    return b;
  });
}

/** มูลค่าคงคลัง ณ วันที่ (exclusive = ไม่รวมรายการของวันนั้น) — ราคาทุนถัวเฉลี่ยของ Lot (แทน stockValueAt_) */
export async function stockValueAt(c, isoDay, exclusive) {
  if (!isoDay) return 0;
  const op = exclusive ? '<' : '<=';
  const [items, { results }] = await Promise.all([
    itemMap(c),
    c.db.prepare(`
      WITH cost AS (SELECT item_code, lot_no, SUM(qty_base * cost_base) AS v, SUM(qty_base) AS q FROM stock_in
                     WHERE store = ?1 AND qty_base > 0 AND cost_base > 0 GROUP BY 1, 2),
           m AS (SELECT item_code, lot_no, qty_base AS q FROM stock_in WHERE store = ?1 AND date <> '' AND date ${op} ?2
                 UNION ALL
                 SELECT item_code, lot_no, -qty_base FROM stock_out WHERE store = ?1 AND date <> '' AND date ${op} ?2)
      SELECT m.item_code, SUM(m.q) AS bal, cost.v AS cv, cost.q AS cq FROM m LEFT JOIN cost USING (item_code, lot_no)
      GROUP BY m.item_code, m.lot_no`).bind(c.store, isoDay).all()
  ]);
  let total = 0;
  results.forEach(r => {
    const qty = round2(r.bal);
    if (qty <= 0) return;
    const cost = (r.cq > 0 ? round6(r.cv / r.cq) : 0) || (items[r.item_code] ? items[r.item_code].costBase : 0) || 0;
    total += qty * cost;
  });
  return round2(total);
}

/* ============ หน้ามูลค่ายา ============ */
export async function getValueReport(c, monthsBack, group) {
  const back = Math.min(Math.max(num(monthsBack) || 12, 3), 36);
  const filterGroup = txt(group) && txt(group) !== 'ALL' ? normGroup(group) : '';
  const [all, allLots0, items, closedMonths] = await Promise.all([
    monthlyStats(c, filterGroup), lotReport(c), itemMap(c), getClosedMonths(c)
  ]);
  const series = all.slice(-back);
  const allLots = allLots0.filter(l => l.remain > 0);
  const groupOf = l => (items[l.itemId] ? items[l.itemId].group : GROUP_DEFAULT);

  /* แยกมูลค่าตามกลุ่มยาคิดจากทุกกลุ่มเสมอ (การ์ดสัดส่วน) */
  const byGroup = { 'ทั่วไป': 0, 'NCDs': 0 };
  const groupLots = { 'ทั่วไป': 0, 'NCDs': 0 };
  let grandStock = 0;
  allLots.forEach(l => {
    const g = groupOf(l);
    grandStock += l.value;
    byGroup[g] = round2((byGroup[g] || 0) + l.value);
    groupLots[g] = (groupLots[g] || 0) + 1;
  });

  const lots = filterGroup ? allLots.filter(l => groupOf(l) === filterGroup) : allLots;
  let stockValue = 0, noCost = 0;
  const byCategory = {};
  lots.forEach(l => {
    stockValue += l.value;
    if (!l.costBase) noCost++;
    byCategory[l.category] = round2((byCategory[l.category] || 0) + l.value);
  });

  const firstMonth = all.length ? all[0].month : '';
  const monthsRunning = all.length;
  const keys = ['inValue', 'useValue', 'lossTotal', 'lossExpired', 'lossDamaged', 'lossLost', 'transferValue', 'rescuedValue'];
  const totals = {};
  keys.forEach(k => { totals[k] = 0; });
  series.forEach(b => keys.forEach(k => { totals[k] = round2(totals[k] + b[k]); }));

  let trend = null;
  if (monthsRunning >= 6) {
    const half = Math.floor(series.length / 2);
    const avg = arr => arr.length ? round2(arr.reduce((s, x) => s + x.lossTotal, 0) / arr.length) : 0;
    const a = avg(series.slice(0, half)), b = avg(series.slice(half));
    trend = { earlyAvg: a, lateAvg: b, change: round2(b - a), percent: a > 0 ? round2(((b - a) / a) * 100) : null };
  }

  return {
    series, totals,
    stockValue: round2(stockValue), byCategory, byGroup, groupLots,
    grandStockValue: round2(grandStock),
    groupPercent: grandStock > 0 ? round2((byGroup['NCDs'] / grandStock) * 100) : 0,
    filterGroup,
    lotCount: lots.length,
    lotsWithoutCost: noCost,
    costCoverage: lots.length ? Math.round(((lots.length - noCost) / lots.length) * 100) : 100,
    monthsRunning, firstMonth,
    firstMonthLabel: firstMonth ? monthLabel(firstMonth) : '',
    trendReliable: monthsRunning >= 3,
    trend, closedMonths
  };
}

/** แนวโน้มราคาทุนของรายการหนึ่ง จากบันทึกรับเข้า */
export async function getCostTrend(c, itemId) {
  const item = (await itemMap(c))[txt(itemId)];
  if (!item) throw new AppError('ไม่พบรายการ');
  const { results } = await c.db.prepare(`SELECT date, lot_no, cost_pack, cost_base, qty_base, req_no FROM stock_in
      WHERE store = ? AND item_code = ? AND cost_pack > 0 AND in_type <> ? ORDER BY id`).bind(c.store, item.itemId, OPEN_TYPE).all();
  const points = results.map(r => ({
    date: fmtDate(r.date),
    sortKey: bkkMidnight(r.date) ?? bkkMidnight('1970-01-01'),
    lotNo: txt(r.lot_no), costPack: num(r.cost_pack), costBase: num(r.cost_base), qty: num(r.qty_base), docNo: txt(r.req_no)
  })).sort((a, b) => a.sortKey - b.sortKey);
  let change = null;
  if (points.length >= 2) {
    const first = points[0].costPack, last = points[points.length - 1].costPack;
    change = { first, last, diff: round2(last - first), percent: first > 0 ? round2(((last - first) / first) * 100) : null };
  }
  return { item, points, change };
}

/* ============ ปิดยอดรายเดือน ============ */
export async function getClosedMonths(c) {
  const { results } = await c.db.prepare('SELECT month FROM monthly_value WHERE store = ? ORDER BY id').bind(c.store).all();
  return results.map(r => txt(r.month)).filter(Boolean);
}

export async function closeMonth(c, month) {
  const me = assertRole(c, ['Admin']);
  const m = txt(month);
  if (!/^\d{4}-\d{2}$/.test(m)) throw new AppError('รูปแบบเดือนไม่ถูกต้อง');
  if (m >= monthKey(todayIso())) throw new AppError('ปิดยอดได้เฉพาะเดือนที่ผ่านไปแล้ว');
  const [all, opening, closing] = await Promise.all([
    monthlyStats(c), stockValueAt(c, m + '-01', true), stockValueAt(c, addMonths(m, 1) + '-01', true)
  ]);
  const s = all.find(x => x.month === m) || {
    inValue: 0, useValue: 0, lossExpired: 0, lossDamaged: 0, lossLost: 0, lossTotal: 0, transferValue: 0, rescuedValue: 0, lossRatio: 0
  };
  await c.db.batch([
    c.db.prepare(`INSERT INTO monthly_value (store, month, open_value, in_value, use_value, loss_expired, loss_damaged, loss_lost, loss_total,
        transfer_value, close_value, warned_value, loss_pct, closed_at, closed_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (store, month) DO UPDATE SET open_value = excluded.open_value, in_value = excluded.in_value, use_value = excluded.use_value,
        loss_expired = excluded.loss_expired, loss_damaged = excluded.loss_damaged, loss_lost = excluded.loss_lost, loss_total = excluded.loss_total,
        transfer_value = excluded.transfer_value, close_value = excluded.close_value, warned_value = excluded.warned_value,
        loss_pct = excluded.loss_pct, closed_at = excluded.closed_at, closed_by = excluded.closed_by`)
      .bind(c.store, m, opening, s.inValue, s.useValue, s.lossExpired, s.lossDamaged, s.lossLost, s.lossTotal,
        s.transferValue, closing, s.rescuedValue, s.lossRatio, nowBkk(), me.name),
    ...touchStmts(c)
  ]);
  return 'ปิดยอดเดือน ' + monthLabel(m) + ' เรียบร้อย';
}

export async function getMonthlyValueTable(c) {
  const { results } = await c.db.prepare('SELECT * FROM monthly_value WHERE store = ? ORDER BY id').bind(c.store).all();
  return results.map(r => ({
    month: txt(r.month), label: monthLabel(r.month),
    opening: num(r.open_value), inValue: num(r.in_value), useValue: num(r.use_value),
    lossExpired: num(r.loss_expired), lossDamaged: num(r.loss_damaged), lossLost: num(r.loss_lost), lossTotal: num(r.loss_total),
    transferValue: num(r.transfer_value), closing: num(r.close_value), rescuedValue: num(r.warned_value),
    lossRatio: num(r.loss_pct), closedAt: fmtStamp(r.closed_at), closedBy: txt(r.closed_by)
  })).sort((a, b) => a.month.localeCompare(b.month));
}

/** มูลค่าคงคลังรายรายการ สำหรับส่งออกรายงาน */
export async function getStockValueByItem(c) {
  const [items, lots] = await Promise.all([itemMap(c), lotReport(c)]);
  const acc = {};
  lots.filter(l => l.remain > 0).forEach(l => {
    if (!acc[l.itemId]) {
      const it = items[l.itemId] || {};
      acc[l.itemId] = {
        itemId: l.itemId, name: l.name, category: l.category, group: it.group || GROUP_DEFAULT,
        baseUnit: l.baseUnit, packUnit: l.packUnit, packSize: it.packSize || 1,
        remain: 0, remainPack: 0, value: 0, lots: 0, noCostLots: 0
      };
    }
    const a = acc[l.itemId];
    a.remain = round2(a.remain + l.remain);
    a.remainPack = round2(a.remainPack + l.remainPack);
    a.value = round2(a.value + l.value);
    a.lots++;
    if (!l.costBase) a.noCostLots++;
  });
  return Object.values(acc).sort((a, b) => b.value - a.value);
}

/* ============ ภาพรวมสองคลัง ============
 * คลังยาเปิดใช้เสมอ · คลังอื่นถือว่าเปิดใช้เมื่อมีรายการในทะเบียน (ระบบเดิมดูว่าสร้างไฟล์ของคลังแล้วหรือยัง) */
export async function storeReady(c, store) {
  if (store === STORE_DEFAULT) return true;
  return !!(await c.db.prepare('SELECT 1 FROM items WHERE store = ? LIMIT 1').bind(store).first());
}

export async function getOverview(c) {
  const thisMonth = monthKey(todayIso());
  const cur = fiscalYearOf(todayIso());
  const [alertDays, settings] = await Promise.all([settingNum(c, 'เตือนใกล้หมดอายุ (วัน)', 90), settingsMap(c)]);
  const stores = await Promise.all(STORES.map(async st => {
    const meta = STORE_META[st] || STORE_META[STORE_DEFAULT];
    const base = { store: st, key: meta.key, title: meta.title, ready: await storeReady(c, st) };
    if (!base.ready) return base;
    const sc = storeCtx(c, st);
    try {
      const [lots0, items0, months, last, frozenYears] = await Promise.all([
        lotReport(sc), getItems(sc), monthlyStats(sc),
        c.db.prepare(`SELECT batch_no, kind, txn_date, recorded_by FROM batches WHERE store = ? AND status = 'ปกติ' ORDER BY id DESC LIMIT 1`).bind(st).first(),
        frozenYearsList(sc)
      ]);
      const lots = lots0.filter(l => l.remain > 0);
      const items = items0.filter(i => i.status === 'ใช้งาน');
      let value = 0, expired = 0, expiredValue = 0, expiring = 0, expiringValue = 0, noCost = 0;
      const byItem = {}, byCat = {};
      lots.forEach(l => {
        value += l.value;
        byCat[l.category] = round2((byCat[l.category] || 0) + l.value);
        if (!l.costBase && !COLD_CATEGORIES.includes(l.category)) noCost++;
        if (l.daysLeft !== null && l.daysLeft < 0) { expired++; expiredValue += l.value; }
        else if (l.daysLeft !== null && l.daysLeft <= alertDays) { expiring++; expiringValue += l.value; }
        const b = byItem[l.itemId] || (byItem[l.itemId] = { name: l.name, category: l.category, value: 0 });
        b.value = round2(b.value + l.value);
      });
      const m = months.find(x => x.month === thisMonth) || {};
      const fyMonths = fiscalMonths(cur);
      const fy = months.filter(x => fyMonths.includes(x.month)).reduce((a, x) => ({
        inValue: a.inValue + x.inValue, useValue: a.useValue + x.useValue, lossValue: a.lossValue + x.lossTotal
      }), { inValue: 0, useValue: 0, lossValue: 0 });
      return Object.assign(base, {
        itemCount: items.length, lotCount: lots.length,
        stockValue: round2(value), noCostLots: noCost,
        expiredLots: expired, expiredValue: round2(expiredValue),
        expiringLots: expiring, expiringValue: round2(expiringValue),
        month: { inValue: m.inValue || 0, useValue: m.useValue || 0, lossValue: m.lossTotal || 0 },
        fiscal: { year: cur, inValue: round2(fy.inValue), useValue: round2(fy.useValue), lossValue: round2(fy.lossValue) },
        byCategory: byCat,
        top: Object.values(byItem).sort((a, b) => b.value - a.value).slice(0, 5),
        lastBatch: last ? { id: txt(last.batch_no), type: txt(last.kind), date: fmtDate(last.txn_date), by: txt(last.recorded_by) } : null,
        frozenYears
      });
    } catch (e) {
      return Object.assign(base, { error: String(e.message || e) });
    }
  }));
  const ok = stores.filter(s => s.ready && !s.error);
  const sum = k => round2(ok.reduce((a, s) => a + (s[k] || 0), 0));
  return {
    monthLabel: monthLabel(thisMonth), fiscalYear: cur, alertDays,
    org: settings['ชื่อหน่วยบริการ'] || '',
    stores,
    totals: {
      stockValue: sum('stockValue'), expiredValue: sum('expiredValue'), expiringValue: sum('expiringValue'),
      monthIn: round2(ok.reduce((a, s) => a + s.month.inValue, 0)),
      monthUse: round2(ok.reduce((a, s) => a + s.month.useValue, 0)),
      fyUse: round2(ok.reduce((a, s) => a + s.fiscal.useValue, 0)),
      fyLoss: round2(ok.reduce((a, s) => a + s.fiscal.lossValue, 0))
    }
  };
}

/* ============ แนวโน้มการใช้ยา ============
 * นับเฉพาะการเบิกจ่าย "ใช้งานปกติ" · ค่าเฉลี่ยคิดเฉพาะเดือนที่มีการบันทึกจ่ายแล้วและจบเดือนแล้ว */
const TH_MON_S = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];
export function monthShort(mk) {
  const m = txt(mk).match(/^(\d{4})-(\d{2})$/);
  return m ? TH_MON_S[Number(m[2]) - 1] + ' ' + String(Number(m[1]) + 543).slice(-2) : mk;
}

export async function getUsageTrend(c, monthsBack, group, category) {
  const back = Math.min(Math.max(num(monthsBack) || 12, 3), 36);
  const wantGroup = txt(group) && txt(group) !== 'ALL' ? normGroup(group) : '';
  const cat = txt(category) && txt(category) !== 'ALL' ? txt(category) : '';
  const thisMonth = monthKey(todayIso());
  const months = [];
  for (let k = back - 1; k >= 0; k--) months.push(addMonths(thisMonth, -k));
  const idx = {};
  months.forEach((m, i) => { idx[m] = i; });
  const zeros = () => months.map(() => 0);

  const [items, per0, { results }] = await Promise.all([
    itemMap(c),
    settingNum(c, 'จำนวนเดือนต่อรอบเบิก', 2),
    c.db.prepare(`SELECT substr(date, 1, 7) AS m, item_code, SUM(qty_base) AS q, SUM(COALESCE(amount, 0)) AS v FROM stock_out
        WHERE store = ? AND out_type = ? AND date >= ? AND date <> '' GROUP BY 1, 2 ORDER BY MIN(id)`).bind(c.store, OUT_TYPE.USE, months[0] + '-01').all()
  ]);
  const byCat = {}, byItem = {}, active = {};
  results.forEach(r => {
    const i = idx[r.m];
    if (i === undefined) return;
    active[r.m] = true;
    const it = items[txt(r.item_code)];
    if (!it) return;
    if (wantGroup && (it.group || GROUP_DEFAULT) !== wantGroup) return;
    const value = num(r.v), qty = num(r.q), size = it.packSize || 1;
    const cc = it.category || 'ไม่ระบุหมวด';
    if (!byCat[cc]) byCat[cc] = { name: cc, value: zeros() };
    byCat[cc].value[i] += value;
    if (cat && cc !== cat) return;
    if (!byItem[it.itemId]) {
      byItem[it.itemId] = { itemId: it.itemId, name: it.name, category: cc, packUnit: it.packUnit, baseUnit: it.baseUnit, packSize: size, qty: zeros(), value: zeros() };
    }
    byItem[it.itemId].qty[i] += qty / size;
    byItem[it.itemId].value[i] += value;
  });

  const avgIdx = months.map((m, i) => (active[m] && m < thisMonth ? i : -1)).filter(i => i >= 0);
  const per = Math.min(Math.max(Math.round(per0 || 2), 1), 12);
  const sumAt = (arr, list) => list.reduce((s, i) => s + arr[i], 0);
  const stats = arr => {
    const total = arr.reduce((s, x) => s + x, 0);
    const avg = avgIdx.length ? sumAt(arr, avgIdx) / avgIdx.length : 0;
    const last3 = avgIdx.slice(-3), prev3 = avgIdx.slice(-6, -3);
    const a = last3.length ? sumAt(arr, last3) / last3.length : 0;
    const b = prev3.length ? sumAt(arr, prev3) / prev3.length : 0;
    return { total: round2(total), avg: round2(avg), max: round2(Math.max(...arr)), trend: prev3.length === 3 && b > 0 ? round2(((a - b) / b) * 100) : null };
  };
  const cats = Object.values(byCat).map(x => { x.value = x.value.map(round2); x.stats = stats(x.value); return x; })
    .sort((a, b) => b.stats.total - a.stats.total);
  const list = Object.values(byItem).map(it => {
    it.qty = it.qty.map(round2);
    it.value = it.value.map(round2);
    it.q = stats(it.qty);
    it.v = stats(it.value);
    it.avgRound = round2(it.q.avg * per);
    return it;
  }).sort((a, b) => b.v.total - a.v.total || b.q.total - a.q.total);
  const grand = list.reduce((s, x) => s + x.v.total, 0);
  list.forEach(x => { x.share = grand > 0 ? round2((x.v.total / grand) * 100) : 0; });
  return {
    months, labels: months.map(monthShort), thisMonth, avgMonths: avgIdx.length, monthsPerRound: per,
    categories: cats, items: list.slice(0, 80), itemCount: list.length, category: cat, group: wantGroup
  };
}
