/* แดชบอร์ดหน้าแรก — พอร์ตจาก Stock.gs (getDashboard และตัวช่วย) */

import { num, STORE_DEFAULT, txt } from '../lib/util.js';
import { LOSS_TYPES, OUT_TYPE, STORE_META } from '../lib/constants.js';
import { addMonths, daysUntil, fmtDate, fmtStamp, GROUP_DEFAULT, monthKey, monthLabel, round2, todayIso } from '../lib/dates.js';
import { getMeta, settingNum } from '../lib/settings.js';
import { getAppConfig, getFiscalYears } from './config.js';
import { getItems, OPEN_TYPE } from './items.js';
import { lotReport } from './lots.js';
import { getBatches } from './stock.js';
import { fyCloseStatus } from './fiscal.js';
import { monthlyStats, stockValueAt } from './value.js';
import { getTodayTemperatureStatus, temperatureWeek } from './temperature.js';

const daysAgo = iso => { const d = daysUntil(iso); return d === null ? null : -d; };

export async function getDashboard(c) {
  const thisMonth = monthKey(todayIso());
  const meta = STORE_META[c.store] || STORE_META[STORE_DEFAULT];
  const [cfg, lots, items, months, monthIn, monthOut, crit, alert] = await Promise.all([
    getAppConfig(c), lotReport(c), getItems(c), monthlyStats(c),
    c.db.prepare(`SELECT SUM(COALESCE(amount, 0)) AS v FROM stock_in WHERE store = ? AND substr(date, 1, 7) = ? AND in_type <> ?`)
      .bind(c.store, thisMonth, OPEN_TYPE).first(),
    c.db.prepare(`SELECT out_type, SUM(COALESCE(amount, 0)) AS v FROM stock_out WHERE store = ? AND substr(date, 1, 7) = ? GROUP BY 1`)
      .bind(c.store, thisMonth).all(),
    settingNum(c, 'เตือนใกล้หมดอายุระดับวิกฤต (วัน)', 30),
    settingNum(c, 'เตือนใกล้หมดอายุ (วัน)', 90)
  ]);

  let stockValue = 0, lotsWithoutCost = 0;
  const byCategory = {};
  /* แยกมูลค่าตามกลุ่มยา ให้เห็นภาระยา NCDs ตั้งแต่หน้าแรก */
  const byGroup = { 'ทั่วไป': 0, 'NCDs': 0 };
  const gmap = {};
  items.forEach(i => { gmap[i.itemId] = i.group || GROUP_DEFAULT; });
  const expiring = [], expired = [];
  lots.forEach(l => {
    if (l.remain <= 0) return;
    stockValue += l.value;
    if (!l.costBase) lotsWithoutCost++;
    byCategory[l.category] = round2((byCategory[l.category] || 0) + l.value);
    const g = gmap[l.itemId] || GROUP_DEFAULT;
    byGroup[g] = round2((byGroup[g] || 0) + l.value);
    if (l.status === 'หมดอายุแล้ว') expired.push(l);
    else if (l.status === 'ใกล้หมดอายุมาก' || l.status === 'ใกล้หมดอายุ') expiring.push(l);
  });
  expiring.sort((a, b) => (a.daysLeft || 0) - (b.daysLeft || 0));
  expired.sort((a, b) => (a.daysLeft || 0) - (b.daysLeft || 0));
  const activeLots = lots.filter(l => l.remain > 0).length;

  let monthUse = 0, monthLoss = 0;
  monthOut.results.forEach(r => {
    const t = txt(r.out_type);
    if (LOSS_TYPES.includes(t)) monthLoss += num(r.v);
    else if (t === OUT_TYPE.USE) monthUse += num(r.v);
  });

  const [stockValueChange, fyClose, tempToday, tempWeek, recentBatches, lastActivity, statusStrip, fiscal, health, reqStatus] = await Promise.all([
    valueChange(c, lots),
    fyCloseStatus(c, lots),
    meta.temperature ? getTodayTemperatureStatus(c) : null,
    temperatureWeek(c, 7),
    getBatches(c, 5),
    lastActivityOf(c),
    statusStripOf(c),
    getFiscalYears(c),
    stockHealth(c, lots, items, thisMonth),
    requisitionStatus(c)
  ]);

  return {
    config: cfg,
    itemCount: items.filter(i => i.status === 'ใช้งาน').length,
    lotCount: activeLots,
    stockValue: round2(stockValue),
    lotsWithoutCost,
    costCoverage: activeLots ? Math.round(((activeLots - lotsWithoutCost) / activeLots) * 100) : 100,
    byCategory, byGroup,
    chronicPercent: stockValue > 0 ? Math.round((byGroup['NCDs'] / stockValue) * 100) : 0,
    expiringCount: expiring.length,
    expiredCount: expired.length,
    expiringValue: round2(expiring.reduce((s, l) => s + l.value, 0)),
    expiredValue: round2(expired.reduce((s, l) => s + l.value, 0)),
    expiringTop: expiring.slice(0, 12),
    expiredTop: expired.slice(0, 12),
    monthIn: round2(num(monthIn && monthIn.v)),
    monthUse: round2(monthUse),
    monthLoss: round2(monthLoss),
    monthKey: thisMonth,
    monthLabel: monthLabel(thisMonth),
    monthlySeries: months.slice(-6),
    compare: monthCompare(months, thisMonth),
    stockValueChange,
    expiryBuckets: expiryBuckets(lots, crit, alert),
    topItems: topValueItems(lots, 8),
    topByCategory: topValueByCategory(lots),
    temperatureToday: tempToday,
    fyClose,
    temperatureWeek: tempWeek,
    recentBatches,
    lastActivity,
    statusStrip,
    fiscal,
    health,
    reqStatus
  };
}

/* ===== ความพอใช้ของคลัง (CF-0.2.14) =====
 * เทียบคงเหลือกับอัตราใช้ต่อเดือน (เฉลี่ย 3 เดือนเต็มล่าสุด ไม่นับเดือนนี้ที่ยังไม่จบ)
 *   หมด = ไม่มีของแต่ยังมีการใช้ · ต่ำ = พอใช้ไม่ถึง 1 เดือน · พอดี = 1–6 เดือน · เกิน = มากกว่า 6 เดือน (เงินจม)
 *   ไม่เคลื่อนไหว = มีของแต่ไม่มีการใช้เลยใน 6 เดือนเต็มล่าสุด */
const OVER_MONTHS = 6;
async function stockHealth(c, lots, items, thisMonth) {
  const m3 = [1, 2, 3].map(k => addMonths(thisMonth, -k)), m6 = [1, 2, 3, 4, 5, 6].map(k => addMonths(thisMonth, -k));
  const { results } = await c.db.prepare(`SELECT item_code, substr(date, 1, 7) AS mk, SUM(qty_base) AS q FROM stock_out
      WHERE store = ? AND out_type = ? AND substr(date, 1, 7) >= ? AND substr(date, 1, 7) < ? GROUP BY 1, 2`)
    .bind(c.store, OUT_TYPE.USE, m6[5], thisMonth).all();
  const use3 = {}, use6 = {};
  results.forEach(r => {
    const id = txt(r.item_code);
    use6[id] = (use6[id] || 0) + num(r.q);
    if (m3.includes(r.mk)) use3[id] = (use3[id] || 0) + num(r.q);
  });
  const stock = {};
  lots.forEach(l => {
    if (l.remain <= 0) return;
    const s = stock[l.itemId] || (stock[l.itemId] = { remain: 0, value: 0 });
    s.remain += l.remain; s.value += l.value;
  });
  const hasHistory = results.length > 0;
  const rows = [];
  items.forEach(i => {
    if (i.status !== 'ใช้งาน') return;
    const s = stock[i.itemId] || { remain: 0, value: 0 };
    const rate = (use3[i.itemId] || 0) / 3;
    const size = i.packSize || 1;
    let level;
    if (rate > 0) level = s.remain <= 0.0001 ? 'out' : (s.remain < rate ? 'low' : (s.remain > rate * OVER_MONTHS ? 'over' : 'ok'));
    else if (s.remain > 0) level = (use6[i.itemId] || 0) > 0 ? 'slow' : 'idle';
    else return;
    const monthsLeft = rate > 0 ? round2(s.remain / rate) : null;
    const costBase = s.remain > 0 ? s.value / s.remain : 0;
    rows.push({
      itemId: i.itemId, name: i.name, category: i.category, group: i.group || GROUP_DEFAULT, level,
      remainPack: round2(s.remain / size), packUnit: i.packUnit, ratePack: round2(rate / size), monthsLeft,
      value: round2(s.value),
      excessValue: level === 'over' ? round2((s.remain - rate * OVER_MONTHS) * costBase) : 0
    });
  });
  const count = k => rows.filter(r => r.level === k).length;
  const sum = (k, f) => round2(rows.filter(r => r.level === k).reduce((t, r) => t + r[f], 0));
  return {
    hasHistory, windowLabel: monthLabel(m3[2]) + ' – ' + monthLabel(m3[0]), overMonths: OVER_MONTHS,
    counts: { out: count('out'), low: count('low'), ok: count('ok'), over: count('over'), slow: count('slow'), idle: count('idle') },
    overValue: sum('over', 'excessValue'), idleValue: sum('idle', 'value'),
    need: rows.filter(r => r.level === 'out' || r.level === 'low').sort((a, b) => a.monthsLeft - b.monthsLeft || b.ratePack - a.ratePack).slice(0, 12),
    over: rows.filter(r => r.level === 'over').sort((a, b) => b.excessValue - a.excessValue).slice(0, 8),
    idle: rows.filter(r => r.level === 'idle').sort((a, b) => b.value - a.value).slice(0, 8)
  };
}

/** ใบเบิกส่วนกลางล่าสุด + จำนวนใบที่ยังไม่ได้รับของ */
async function requisitionStatus(c) {
  let results;
  try {
    ({ results } = await c.db.prepare(`SELECT req_no, status, doc_date, month_start, month_end, item_count FROM requisitions
      WHERE store = ? AND status NOT IN ('ยกเลิก', 'ย้อนหลัง') ORDER BY id DESC LIMIT 20`).bind(c.store).all());
  } catch { return null; }   /* สำเนาข้อมูลรุ่นเก่าในเบราว์เซอร์ยังไม่มีตารางนี้ — ไม่ให้แดชบอร์ดทั้งหน้าพัง */
  const pending = results.filter(r => ['ร่าง', 'ส่งแล้ว'].includes(txt(r.status)));
  const last = results[0];
  return {
    last: last ? {
      reqNo: txt(last.req_no), status: txt(last.status), docDate: fmtDate(last.doc_date), count: num(last.item_count),
      periodLabel: monthLabel(last.month_start) + (last.month_end && last.month_end !== last.month_start ? ' – ' + monthLabel(last.month_end) : '')
    } : null,
    draft: pending.filter(r => txt(r.status) === 'ร่าง').length,
    sent: pending.filter(r => txt(r.status) === 'ส่งแล้ว').length
  };
}

/** เทียบยอดเดือนนี้กับเดือนก่อน — percent = null เมื่อเดือนก่อนเป็นศูนย์ */
function monthCompare(all, thisMonth) {
  const prevKey = addMonths(thisMonth, -1);
  const cur = all.find(x => x.month === thisMonth) || { inValue: 0, useValue: 0, lossTotal: 0 };
  const prev = all.find(x => x.month === prevKey);
  const diff = (a, b) => (!prev
    ? { value: round2(a), prev: null, change: null, percent: null }
    : { value: round2(a), prev: round2(b), change: round2(a - b), percent: b > 0 ? round2(((a - b) / b) * 100) : null });
  return {
    prevMonth: prevKey, prevLabel: monthLabel(prevKey), hasPrev: !!prev,
    inValue: diff(cur.inValue, prev ? prev.inValue : 0),
    useValue: diff(cur.useValue, prev ? prev.useValue : 0),
    lossTotal: diff(cur.lossTotal, prev ? prev.lossTotal : 0)
  };
}

/** มูลค่าคงคลังตอนนี้ เทียบกับสิ้นเดือนที่แล้ว (ยอดย้อนหลังจริงจากบันทึกรับ-จ่าย) */
async function valueChange(c, lots) {
  const prevValue = await stockValueAt(c, monthKey(todayIso()) + '-01', true);
  const curValue = round2(lots.filter(l => l.remain > 0).reduce((s, l) => s + l.value, 0));
  return {
    current: curValue, prev: round2(prevValue), change: round2(curValue - prevValue),
    percent: prevValue > 0 ? round2(((curValue - prevValue) / prevValue) * 100) : null
  };
}

/** แบ่ง Lot ตามเวลาที่เหลือก่อนหมดอายุ (กราฟแท่ง) */
function expiryBuckets(lots, crit, alert) {
  const defs = [
    { key: 'expired', label: 'หมดอายุแล้ว', test: d => d !== null && d < 0 },
    { key: 'crit', label: 'ภายใน ' + crit + ' วัน', test: d => d !== null && d >= 0 && d <= crit },
    { key: 'warn', label: crit + '–' + alert + ' วัน', test: d => d !== null && d > crit && d <= alert },
    { key: 'ok', label: 'เกิน ' + alert + ' วัน', test: d => d === null || d > alert }
  ];
  return defs.map(def => {
    const hit = lots.filter(l => l.remain > 0 && def.test(l.daysLeft));
    return { key: def.key, label: def.label, count: hit.length, value: round2(hit.reduce((s, l) => s + l.value, 0)) };
  });
}

/** รายการที่มีมูลค่าคงคลังสูงสุด รวมทุก Lot ของรายการเดียวกัน */
function topValueItems(lots, limit) {
  const by = {};
  lots.forEach(l => {
    if (l.remain <= 0) return;
    const b = by[l.itemId] || (by[l.itemId] = { itemId: l.itemId, name: l.name, category: l.category, value: 0, remain: 0, baseUnit: l.baseUnit });
    b.value = round2(b.value + l.value);
    b.remain = round2(b.remain + l.remain);
  });
  return Object.values(by).filter(x => x.value > 0).sort((a, b) => b.value - a.value).slice(0, num(limit) || 8);
}

/** มูลค่าคงคลังรายรายการ แยกตามหมวด ให้หน้าจอเลือกดูทีละหมวด */
function topValueByCategory(lots) {
  const out = {};
  topValueItems(lots, 9999).forEach(x => {
    if (!out[x.category]) out[x.category] = [];
    if (out[x.category].length < 8) out[x.category].push(x);
  });
  return out;
}

/** การบันทึกล่าสุดของแต่ละงาน — วันที่ทำรายการล่าสุด (วันเดียวกันใช้แถวแรก) */
async function lastActivityOf(c) {
  const q = (sql, ...a) => c.db.prepare(sql).bind(...a).first();
  const [inM, outM, cnt, temp] = await Promise.all([
    q(`SELECT date AS d, recorded_by AS by FROM stock_in WHERE store = ? AND date <> '' ORDER BY date DESC, id ASC LIMIT 1`, c.store),
    q(`SELECT date AS d, recorded_by AS by FROM stock_out WHERE store = ? AND date <> '' ORDER BY date DESC, id ASC LIMIT 1`, c.store),
    q(`SELECT count_date AS d, recorded_by AS by FROM counts WHERE store = ? AND count_date <> '' ORDER BY count_date DESC, id ASC LIMIT 1`, c.store),
    c.db.prepare(`SELECT date AS d, recorded_by AS by FROM temp_logs WHERE date <> '' ORDER BY date DESC, id ASC LIMIT 1`).first()
  ]);
  const out = r => (r ? { date: fmtDate(r.d), by: txt(r.by), days: daysAgo(r.d) } : null);
  return { inMove: out(inM), outMove: out(outM), count: out(cnt), temperature: out(temp) };
}

/** แถบสถานะบนหัวแดชบอร์ด — แก้ข้อมูลล่าสุด · รับเข้า/เบิกจ่ายล่าสุด · สำรองล่าสุด */
async function statusStripOf(c) {
  /* วันที่ทำรายการล่าสุด ถ้าวันเดียวกันหลายแถว ใช้แถวที่เวลากดบันทึก (ตามรูปแบบที่ชีตแสดง) มากสุด */
  const latest = async table => {
    const { results } = await c.db.prepare(`SELECT date, recorded_at, recorded_by FROM ${table}
        WHERE store = ?1 AND date = (SELECT MAX(date) FROM ${table} WHERE store = ?1 AND date <> '') ORDER BY id`).bind(c.store).all();
    let best = null;
    results.forEach(r => {
      const stamp = fmtStamp(r.recorded_at);
      if (!best || stamp > best.stamp) best = { d: r.date, stamp, by: txt(r.recorded_by) };
    });
    return best ? { date: fmtDate(best.d), time: (best.stamp.split(' ')[1] || '').substring(0, 5), by: best.by, days: daysAgo(best.d) } : null;
  };
  const [lastEdit, backupRaw, lastIn, lastOut] = await Promise.all([
    getMeta(c, 'LAST_UPDATE', ''), getMeta(c, 'LAST_BACKUP', 'null'), latest('stock_in'), latest('stock_out')
  ]);
  let backup = null;
  try { backup = JSON.parse(backupRaw || 'null'); } catch { backup = null; }
  return { lastEdit, lastIn, lastOut, backup: backup ? { at: backup.at, label: backup.label, by: backup.by } : null };
}
