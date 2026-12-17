/* ใบเบิกส่วนกลาง — พอร์ตจาก Central.gs
 * ร่างใบเบิกให้ฐานข้อมูลรวมยอดใช้ต่อรายการต่อเดือน (แทนการอ่านบันทึกเบิกจ่ายทั้งชีต) */

import { AppError, insertRowsStmt, nowBkk, num, STORE_DEFAULT, txt } from '../lib/util.js';
import { COLD_CATEGORIES, OUT_TYPE, STORE_META } from '../lib/constants.js';
import {
  addMonths, bkkMidnight, fiscalMonths, fiscalYearOf, fmtBaht, fmtDate, fmtStamp, isoDate, monthLabel, parseDate, round2, todayIso
} from '../lib/dates.js';
import { setting, settingNum, settingsMap, touchStmts, writeSettings } from '../lib/settings.js';
import { assertRole } from './guard.js';
import { getAppConfig } from './config.js';
import { getCentralCatalog, getItems, getLastCosts, itemMap, OPEN_TYPE } from './items.js';
import { MATCH_SUGGEST, mapCentralGroup, matchAgainstItems, matchScore, parseSizeText, tightName } from '../report/match.js';

const storeMeta = c => STORE_META[c.store] || STORE_META[STORE_DEFAULT];

/* ===== หน่วยตามใบเบิกของ รพ. (CF-0.2.13 ผู้ใช้กำหนด 17 ธ.ค. 2569) =====
 * ใบเบิกนับเป็นหน่วยที่ รพ. ใช้ในบัญชี (ข้อความ "ขนาด" เช่น 1000 tab · 1 tab · 350 cap · 60 ml)
 * ส่วนตรวจนับ/สต็อกยังนับเป็นหน่วยใหญ่ตามทะเบียน — แปลงกันผ่านหน่วยย่อย (ระบบเก็บยอดเป็นหน่วยย่อยอยู่แล้ว)
 * อ่านไม่ออกหรือหน่วยไม่ตรงหน่วยย่อยในทะเบียน → ใช้หน่วยใหญ่ตามทะเบียนแทน */
const UNIT_SYN = [['tab', 'tabs', 'tablet', 'เม็ด'], ['cap', 'caps', 'capsule', 'แคปซูล'], ['ml', 'มล', 'cc'], ['g', 'gm', 'กรัม', 'gram'],
  ['amp', 'แอมป์', 'ampule', 'ampoule'], ['vial', 'ไวแอล'], ['bottle', 'ขวด'], ['ซอง', 'sachet'], ['หลอด', 'tube'], ['nb', 'nebule'],
  ['ห่อ'], ['ลูก'], ['แพ็ค', 'pack'], ['ม้วน', 'roll'], ['อัน'], ['กล่อง', 'box'], ['แผง']];
const unitKey = u => String(u || '').toLowerCase().replace(/[\s.]/g, '');
function sameUnit(a, b) {
  const x = unitKey(a), y = unitKey(b);
  if (!x || !y) return false;
  if (x === y) return true;
  return UNIT_SYN.some(g => { const n = g.map(unitKey); return n.includes(x) && n.includes(y); });
}

/** หน่วยที่เบิก: size = หน่วยย่อยต่อ 1 หน่วยที่เบิก · unit = ชื่อหน่วยที่ใช้นับในใบเบิก · byReg = ใช้หน่วยทะเบียนแทน */
export function hospUnit(sizeText, item) {
  const reg = { size: item.packSize || 1, unit: item.packUnit, byReg: true };
  const s = txt(sizeText).replace(/,/g, '');
  const m = s.match(/^(\d+(?:\.\d+)?)\s*([^\s(]*)/);
  if (!m) {
    const w = s.split(/[\s(]/)[0];
    if (sameUnit(w, item.packUnit)) return { ...reg, byReg: false };
    if (sameUnit(w, item.baseUnit)) return { size: 1, unit: item.baseUnit, byReg: false };
    return reg;
  }
  const n = Number(m[1]), u = m[2];
  if (!(n > 0)) return reg;
  if (sameUnit(u, item.baseUnit)) {
    if (Math.abs(n - (item.packSize || 1)) < 0.001) return { ...reg, byReg: false };
    return { size: n, unit: n === 1 ? item.baseUnit : item.packUnit, byReg: false };
  }
  if (n === 1 && sameUnit(u, item.packUnit)) return { ...reg, byReg: false };
  return reg;
}

/** ราคาต่อ 1 หน่วยที่เบิก (size = หน่วยย่อยต่อหน่วย) — ราคารับจริงล่าสุดก่อน แล้วจึงราคาแนะนำจากบัญชีส่วนกลาง
 *  คิดผ่านราคาต่อหน่วยย่อย จึงถูกต้องแม้หน่วยของ รพ. ไม่เท่าหน่วยใหญ่ในทะเบียน (เช่น รพ. คิดต่อเม็ด ทะเบียนเป็นแผง)
 *  ราคาบัญชีส่วนกลางถือเป็นราคาต่อหน่วยใหญ่ตามทะเบียน (ใบที่ขนาดไม่ตรงไม่ได้รับราคาใหม่จากไฟล์) */
export function unitPriceFor(item, size) {
  const reg = num(item.packSize) || 1, sz = num(size) || reg;
  /* ราคาต่อหน่วยใหญ่ในทะเบียนก่อน (ไม่ปัด) — cost_base ของข้อมูลเดิมปัดไว้ 2 ตำแหน่ง ใช้เมื่อไม่มีอย่างอื่น */
  if (num(item.costPack) > 0) return Math.abs(sz - reg) < 0.001 ? round2(num(item.costPack)) : round2(num(item.costPack) / reg * sz);
  if (num(item.costBase) > 0) return round2(num(item.costBase) * sz);
  if (num(item.centralPrice) > 0) return round2(num(item.centralPrice) / reg * sz);
  return 0;
}
const priceSourceOf = item => num(item.costBase) > 0 || num(item.costPack) > 0 ? 'รับจริงล่าสุด'
  : (num(item.centralPrice) > 0 ? 'ราคาแนะนำ (บัญชีส่วนกลาง)' : '');
const thisMonth = () => todayIso().slice(0, 7);

function monthsBetween(fromMonth, toMonth) {
  const list = [];
  let cur = txt(fromMonth);
  for (let i = 0; i < 24; i++) {
    list.push(cur);
    if (cur === txt(toMonth)) break;
    cur = addMonths(cur, 1);
  }
  return list;
}

async function monthsPerRound(c) {
  return Math.min(Math.max(Math.round((await settingNum(c, 'จำนวนเดือนต่อรอบเบิก', 2)) || 2), 1), 12);
}

/** รอบเบิกของปีงบ (ต.ค. → ก.ย.) — รอบที่มีเดือนนี้ติดธง current */
export async function getSuggestedRounds(c, fiscalYear) {
  const per = await monthsPerRound(c);
  const fy = num(fiscalYear) || fiscalYearOf(todayIso());
  const months = fiscalMonths(fy);
  const today = thisMonth();
  const rounds = [];
  for (let i = 0; i < 12; i += per) {
    const from = months[i], to = months[Math.min(i + per - 1, 11)];
    rounds.push({
      round: rounds.length + 1, fromMonth: from, toMonth: to, current: today >= from && today <= to,
      label: 'รอบที่ ' + (rounds.length + 1) + ' — ' + monthLabel(from) + ' ถึง ' + monthLabel(to)
    });
  }
  return rounds;
}

/** คงเหลือที่ใช้ทันก่อนหมดอายุ — ไล่ Lot ตามวันหมดอายุด้วยอัตราใช้ต่อเดือน (แทน usableStock_) */
function usableStock(lots, ratePerMonth) {
  const now = Date.now();
  const list = (lots || []).filter(l => l.remain > 0).map(l => {
    const t = bkkMidnight(l.expDate);
    return { remain: l.remain, months: t !== null ? (t - now) / (30.44 * 86400000) : Infinity };
  }).sort((a, b) => a.months - b.months);
  let usable = 0, wasted = 0, t = 0;
  list.forEach(l => {
    if (l.months <= 0) { wasted += l.remain; return; }
    if (!(ratePerMonth > 0)) { usable += l.remain; return; }
    const start = Math.max(t, 0);
    if (start >= l.months) { wasted += l.remain; return; }
    const canUse = Math.min(l.remain, (l.months - start) * ratePerMonth);
    usable += canUse;
    wasted += l.remain - canUse;
    t = start + canUse / ratePerMonth;
  });
  return { usable: round2(usable), wasted: round2(wasted) };
}

/** สารบัญของปีงบที่ขอ — ปีนั้นยังไม่นำเข้า ใช้ปีล่าสุดก่อนหน้า */
async function catalogForYear(c, fiscalYear) {
  const exact = await getCentralCatalog(c, fiscalYear);
  if (exact.length || c.store !== STORE_DEFAULT) return { year: txt(fiscalYear), list: exact };
  const r = await c.db.prepare('SELECT MAX(fiscal_year) AS y FROM central_catalog WHERE store = ? AND fiscal_year <= ?').bind(c.store, num(fiscalYear)).first();
  return r && r.y ? { year: String(r.y), list: await getCentralCatalog(c, String(r.y)) } : { year: txt(fiscalYear), list: [] };
}

/** Lot ที่มีของ พร้อมวันหมดอายุ (แบบเดียวกับรายงานแยก Lot: วันหมดอายุจากการรับครั้งแรก) */
async function lotsWithStock(c) {
  const { results } = await c.db.prepare(`
    WITH m AS (SELECT item_code, lot_no, qty_base AS q FROM stock_in WHERE store = ?1
               UNION ALL SELECT item_code, lot_no, -qty_base FROM stock_out WHERE store = ?1)
    SELECT item_code, lot_no, ROUND(SUM(q), 2) AS remain,
      COALESCE(
        (SELECT exp_date FROM stock_in s WHERE s.store = ?1 AND s.item_code = m.item_code AND s.lot_no = m.lot_no AND s.exp_date <> '' ORDER BY id LIMIT 1),
        (SELECT exp_date FROM stock_out s WHERE s.store = ?1 AND s.item_code = m.item_code AND s.lot_no = m.lot_no AND s.exp_date <> '' ORDER BY id LIMIT 1),
        '') AS exp_date
    FROM m GROUP BY item_code, lot_no HAVING ROUND(SUM(q), 2) > 0`).bind(c.store).all();
  return results;
}

/**
 * ร่างใบเบิก — ตัวช่วยหลายฐาน (smart / round / avg3 / avg6) ช่องจำนวนที่เบิกให้ผู้ใช้กรอกเอง
 * smart = อัตราใช้ต่อเดือน × (เดือนต่อรอบ + เดือนสำรอง) − คงเหลือที่ใช้ทันก่อนหมดอายุ
 *         อัตราใช้ = เฉลี่ย 3 เดือน "เต็มเดือน" ก่อนเดือนที่สร้างใบเบิก (CF-0.2.6 ผู้ใช้กำหนด 14 ธ.ค. 2569)
 *           สร้างเดือน ธ.ค. → ใช้ ก.ย. ต.ค. พ.ย. (ไม่นับ ธ.ค. เพราะยังไม่ครบเดือน ยอดยังไม่นิ่ง)
 *           ร่างย้อนหลังของรอบที่ผ่านมาแล้ว → 3 เดือนก่อนเดือนแรกของรอบ
 *         จ่ายเป็นก้อน (มีจ่ายแค่ 1 ใน 3 เดือน) → ใช้เฉลี่ย 6 เดือนเต็มแทน กันค่าแนะนำแกว่งตามเดือนที่บังเอิญจ่าย
 * ยอดขั้นต่ำ (Min) = จุดที่ต้องเบิกเพิ่ม · ยาโรคเรื้อรัง (NCDs) = ใช้ 1 รอบเบิก · ทั่วไป = ใช้ครึ่งเดือน (ยืม รพ.สต. ข้างเคียงได้)
 * ยอดเป้าหมาย (Max) = อัตราใช้ × (เดือนต่อรอบ + เดือนสำรอง) — ไม่ต่ำกว่า Min
 */
export async function buildRequisitionDraft(c, opts) {
  const o = opts || {};
  const fiscalYear = txt(o.fiscalYear) || String(fiscalYearOf(todayIso()));
  const fromMonth = txt(o.fromMonth), toMonth = txt(o.toMonth);
  if (!/^\d{4}-\d{2}$/.test(fromMonth) || !/^\d{4}-\d{2}$/.test(toMonth)) throw new AppError('กรุณาเลือกเดือนเริ่มและเดือนสิ้นสุดของรอบเบิก');
  const months = monthsBetween(fromMonth, toMonth);

  const [items, cat, useRows, recvRows, lots, per, safetyText, supplier] = await Promise.all([
    itemMap(c),
    catalogForYear(c, fiscalYear),
    c.db.prepare(`SELECT item_code, substr(date, 1, 7) AS mk, SUM(qty_base) AS q FROM stock_out
        WHERE store = ? AND out_type = ? AND date <> '' GROUP BY 1, 2`).bind(c.store, OUT_TYPE.USE).all().then(r => r.results),
    c.db.prepare(`SELECT item_code, SUM(qty_base) AS q FROM stock_in WHERE store = ? AND in_type <> ?
        AND substr(date, 1, 7) IN (SELECT value FROM json_each(?)) GROUP BY 1`).bind(c.store, OPEN_TYPE, JSON.stringify(months)).all().then(r => r.results),
    lotsWithStock(c),
    monthsPerRound(c),
    setting(c, 'จำนวนเดือนสำรองในใบเบิก', '1'),
    setting(c, 'หน่วยงานต้นสังกัดที่เบิกยา', '')
  ]);
  const catalog = cat.list;
  const fyMonths = fiscalMonths(fiscalYear);
  const outsideFy = months.filter(m => !fyMonths.includes(m)).map(monthLabel);
  const safety = Math.max(num(safetyText), 0);
  const coverMonths = per + safety;
  const nowMonth = thisMonth();
  /* เดือนสุดท้ายของช่วงคิดอัตราใช้ = เดือนก่อนเดือนที่สร้าง และไม่เลยเดือนก่อนเดือนแรกของรอบ */
  const prevNow = addMonths(nowMonth, -1), prevFrom = addMonths(fromMonth, -1);
  const rateEnd = prevNow < prevFrom ? prevNow : prevFrom;
  const winMonths = [], win6Months = [];
  for (let k = 2; k >= 0; k--) winMonths.push(addMonths(rateEnd, -k));
  for (let k = 5; k >= 0; k--) win6Months.push(addMonths(rateEnd, -k));

  const useByItemMonth = {}, activeMonthSet = {};
  useRows.forEach(r => {
    (useByItemMonth[r.item_code] = useByItemMonth[r.item_code] || {})[r.mk] = round2(r.q);
    activeMonthSet[r.mk] = true;
  });
  const received = {};
  recvRows.forEach(r => { received[r.item_code] = round2(r.q); });

  const activeMonths = Object.keys(activeMonthSet).filter(m => m <= toMonth).sort();
  const doneMonths = activeMonths.filter(m => m < nowMonth);
  const avgBase = doneMonths.length ? doneMonths : activeMonths;
  const win3 = avgBase.slice(-3), win6 = avgBase.slice(-6);
  const rateMonths = winMonths.filter(m => activeMonthSet[m]);
  const rate6Months = win6Months.filter(m => activeMonthSet[m]);

  const remain = {}, lotsByItem = {};
  lots.forEach(l => {
    remain[l.item_code] = round2((remain[l.item_code] || 0) + l.remain);
    (lotsByItem[l.item_code] = lotsByItem[l.item_code] || []).push({ remain: l.remain, expDate: fmtDate(l.exp_date) });
  });
  const avgOver = (id, window) => {
    if (!window.length) return 0;
    const byMonth = useByItemMonth[id] || {};
    return window.reduce((s, m) => s + (byMonth[m] || 0), 0) / window.length;
  };

  let withUseInRound = 0;
  const lines = catalog.map(cl => {
    const item = items[cl.itemId];
    if (!item) return null;
    const hu = hospUnit(cl.sizeText || item.sizeText, item);
    const size = hu.size || 1;
    const byMonth = useByItemMonth[item.itemId] || {};
    const usedBase = round2(months.reduce((s, m) => s + (byMonth[m] || 0), 0));
    if (usedBase > 0) withUseInRound++;
    const usedPack = round2(usedBase / size);
    const avg3Base = avgOver(item.itemId, win3), avg6Base = avgOver(item.itemId, win6);
    const avg3Pack = round2(avg3Base / size), avg6Pack = round2(avg6Base / size);
    const remainBase = remain[item.itemId] || 0;
    const winBase = winMonths.reduce((s, m) => s + (byMonth[m] || 0), 0);
    const rate3 = rateMonths.length
      ? rateMonths.reduce((s, m) => s + (byMonth[m] || 0), 0) / rateMonths.length
      : (win3.length ? avg3Base : 0);
    /* จ่ายเป็นก้อน: 3 เดือนมีจ่ายแค่เดือนเดียว และมีข้อมูลย้อนหลังพอ (≥ 4 เดือน) → เฉลี่ย 6 เดือน */
    const used3 = rateMonths.filter(m => (byMonth[m] || 0) > 0).length;
    const rate6 = rate6Months.length ? rate6Months.reduce((s, m) => s + (byMonth[m] || 0), 0) / rate6Months.length : 0;
    const lumpy = rateMonths.length >= 3 && used3 === 1 && rate6Months.length >= 4 && rate6 > 0;
    const rateBase = lumpy ? rate6 : rate3;
    const ncd = (item.group || '') === 'NCDs';
    const minBase = rateBase * (ncd ? per : 0.5);
    const stock = usableStock(lotsByItem[item.itemId], rateBase);
    const targetBase = Math.max(rateBase * coverMonths, minBase);
    const needBase = Math.max(targetBase - stock.usable, 0);
    const level = stock.usable <= 0.0001 ? (rateBase > 0 ? 'out' : 'none') : (stock.usable < minBase - 0.0001 ? 'low' : 'ok');
    const usedMonths = Object.keys(byMonth).filter(m => byMonth[m] > 0).sort();
    const lastUsed = usedMonths.length ? usedMonths[usedMonths.length - 1] : '';
    return {
      seq: cl.seq, itemId: item.itemId, name: item.name,
      centralName: cl.centralName || item.centralName || item.name, sizeText: cl.sizeText || item.sizeText,
      group: cl.group, category: item.category, packUnit: hu.unit, baseUnit: item.baseUnit, packSize: size,
      hospSize: size, unitByReg: hu.byReg, regPackUnit: item.packUnit, regPackSize: item.packSize || 1,
      receivedBase: received[item.itemId] || 0, receivedPack: round2((received[item.itemId] || 0) / size),
      usedBase, usedPack, remainBase, remainPack: round2(remainBase / size),
      avg3Pack, avg6Pack, monthsLeft: avg6Base > 0 ? round2(remainBase / avg6Base) : null,
      lastUsedLabel: lastUsed ? monthLabel(lastUsed) : '',
      monthly: months.map(m => ({ month: m, label: monthLabel(m), base: byMonth[m] || 0, pack: round2((byMonth[m] || 0) / size) })),
      ratePack: round2(rateBase / size), windowPack: round2(winBase / size),
      window: winMonths.map(m => ({ month: m, label: monthLabel(m), pack: round2((byMonth[m] || 0) / size) })),
      targetPack: round2(targetBase / size), usablePack: round2(stock.usable / size), wastePack: round2(stock.wasted / size),
      minPack: round2(minBase / size), level, rateBasis: lumpy ? 'avg6' : 'avg3', ncd,
      suggestions: {
        smart: needBase > 0 ? Math.ceil(round2(needBase / size) - 0.01) : 0,
        round: Math.ceil(usedPack), avg3: Math.ceil(avg3Pack * months.length), avg6: Math.ceil(avg6Pack * months.length)
      },
      suggest: needBase > 0 ? Math.ceil(round2(needBase / size) - 0.01) : 0,
      unitPrice: unitPriceFor(item, size),
      priceSource: priceSourceOf(item),
      centralRate: item.centralRate || 0, request: ''
    };
  }).filter(Boolean);

  /* สำหรับไฟล์/เอกสารตามแบบฟอร์ม รพ. (CF-0.2.9)
   * unmatched = แถวในบัญชีส่วนกลางที่ยังไม่จับคู่กับรายการในระบบ — แบบฟอร์มต้องมีครบทุกแถวตามลำดับ
   * nearExpiry = Lot ที่หมดอายุภายใน 7 เดือน (ตามแนวทางในชีต "บริหารยาใกล้หมดอายุ" ของ รพ.) ไม่รวมวัคซีน (เบิกคนละแบบฟอร์ม) */
  const unmatched = catalog.filter(cl => !items[cl.itemId])
    .map(cl => ({ seq: cl.seq, centralName: cl.centralName, sizeText: cl.sizeText, group: cl.group }));
  const today = todayIso();
  const lim = addMonths(today.slice(0, 7), 7) + today.slice(7);
  const nearExpiry = lots.map(l => {
    const it = items[l.item_code];
    const exp = isoDate(l.exp_date);
    if (!it || !exp || exp > lim || COLD_CATEGORIES.includes(it.category)) return null;
    return {
      itemId: it.itemId, name: it.name, lotNo: txt(l.lot_no), expIso: exp, expDate: fmtDate(exp), expired: exp < today,
      remainBase: round2(l.remain), baseUnit: it.baseUnit || '', packUnit: it.packUnit || '', packSize: it.packSize || 1
    };
  }).filter(Boolean).sort((a, b) => a.expIso < b.expIso ? -1 : (a.expIso > b.expIso ? 1 : String(a.name).localeCompare(String(b.name), 'th')));

  return {
    unmatched, nearExpiry,
    fiscalYear, catalogYear: cat.year, outsideFy, monthsPerRound: per, safetyMonths: safety, coverMonths,
    rateWindow: (rateMonths.length ? rateMonths : win3).map(monthLabel), rateWindow6: rate6Months.map(monthLabel),
    createdMonth: monthLabel(nowMonth),
    windowMonths: winMonths.map(m => ({ month: m, label: monthLabel(m) })),
    windowNoData: winMonths.filter(m => !activeMonthSet[m]).map(monthLabel),
    windowPartial: winMonths.includes(nowMonth) ? monthLabel(nowMonth) : '',
    fromMonth, toMonth, months: months.map(m => ({ month: m, label: monthLabel(m) })), monthCount: months.length,
    periodLabel: monthLabel(fromMonth) + ' ถึง ' + monthLabel(toMonth), supplier,
    lines, catalogCount: catalog.length, missingCount: catalog.length - lines.length,
    withUseInRound, activeMonths: activeMonths.map(m => ({ month: m, label: monthLabel(m) })),
    window3: win3.map(monthLabel), window6: win6.map(monthLabel),
    defaultBasis: activeMonths.length ? 'smart' : 'round',
    totalUseRows: Object.keys(useByItemMonth).length
  };
}

/* ============ บันทึก / อ่านใบเบิก ============ */

async function nextReqNo(c, fiscalYear) {
  const head = storeMeta(c).reqHead + txt(fiscalYear) + '/';
  const { results } = await c.db.prepare('SELECT req_no FROM requisitions WHERE store = ? AND req_no LIKE ?').bind(c.store, head + '%').all();
  let max = 0;
  results.forEach(r => { max = Math.max(max, parseInt(String(r.req_no).substring(head.length), 10) || 0); });
  return head + String(max + 1).padStart(3, '0');
}

const LINE_COLS = ['store', 'req_no', 'seq', 'item_code', 'item_name', 'size', 'category', 'received', 'used', 'remain', 'req_qty', 'pack_unit', 'note', 'unit_size',
  'unit_price', 'price_src'];

/** เขียนหัว + รายการใบเบิก (แทนแถวเดิมทั้งหมดของเลขที่นั้น) — ลองเลขถัดไปถ้าชนกับเครื่องอื่น */
async function writeRequisition(c, given, fiscalYear, head, lineRows) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const reqNo = given || await nextReqNo(c, fiscalYear);
    const exists = given ? await c.db.prepare('SELECT 1 FROM requisitions WHERE store = ? AND req_no = ?').bind(c.store, reqNo).first() : null;
    const h = [head.fiscalYear, head.round, head.fromMonth, head.toMonth, head.docDate, head.status, head.count, head.by, nowBkk(), head.note];
    const stmts = [
      exists
        ? c.db.prepare(`UPDATE requisitions SET fiscal_year = ?, round_no = ?, month_start = ?, month_end = ?, doc_date = ?, status = ?,
            item_count = ?, prepared_by = ?, recorded_at = ?, note = ? WHERE store = ? AND req_no = ?`).bind(...h, c.store, reqNo)
        : c.db.prepare(`INSERT INTO requisitions (fiscal_year, round_no, month_start, month_end, doc_date, status, item_count, prepared_by,
            recorded_at, note, store, req_no) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(...h, c.store, reqNo),
      c.db.prepare('DELETE FROM requisition_lines WHERE store = ? AND req_no = ?').bind(c.store, reqNo),
      insertRowsStmt(c.db, 'requisition_lines', LINE_COLS, lineRows.map(l => [c.store, reqNo, ...l])),
      ...touchStmts(c)
    ];
    try { await c.db.batch(stmts); return reqNo; }
    catch (e) { if (given || !/UNIQUE/i.test(String(e.message))) throw e; }
  }
  throw new AppError('มีการบันทึกใบเบิกพร้อมกันหลายครั้ง กรุณาลองใหม่');
}

export async function saveRequisition(c, payload) {
  const me = assertRole(c, ['Editor', 'Admin']);
  const p = payload || {};
  const fiscalYear = txt(p.fiscalYear) || await setting(c, 'ปีงบประมาณปัจจุบัน', String(fiscalYearOf(todayIso())));
  const docDate = isoDate(p.docDate) || todayIso();
  const lines = (p.lines || []).filter(l => num(l.request) > 0);
  if (!lines.length) throw new AppError('ยังไม่มีรายการที่ระบุจำนวนเบิก');
  /* แก้ใบเดิม (CF-0.2.10): ใบที่รับของแล้วแก้ไม่ได้ · ไม่ส่งสถานะมา = คงสถานะเดิม */
  let status = txt(p.status);
  if (txt(p.reqNo)) {
    const old = await c.db.prepare('SELECT status FROM requisitions WHERE store = ? AND req_no = ?').bind(c.store, txt(p.reqNo)).first();
    if (!old) throw new AppError('ไม่พบใบเบิกเลขที่ ' + txt(p.reqNo) + ' — อาจถูกลบไปแล้ว');
    if (txt(old.status) === LOCKED_STATUS) throw new AppError('ใบเบิก ' + txt(p.reqNo) + ' รับของแล้ว แก้ไขไม่ได้');
    status = status || txt(old.status);
  }
  const reqNo = await writeRequisition(c, txt(p.reqNo), fiscalYear, {
    fiscalYear: num(fiscalYear), round: num(p.round) || null, fromMonth: txt(p.fromMonth), toMonth: txt(p.toMonth), docDate,
    status: status || 'ร่าง', count: lines.length, by: me.name, note: txt(p.note)
  }, lines.map(l => [num(l.seq) || null, txt(l.itemId), txt(l.centralName) || txt(l.name), txt(l.sizeText), txt(l.group),
    round2(num(l.receivedPack)), round2(num(l.usedPack)), round2(num(l.remainPack)), num(l.request), txt(l.packUnit), txt(l.note),
    num(l.hospSize) > 0 ? num(l.hospSize) : null,
    /* ราคาที่ใช้ในใบเบิกนี้ (CF-0.2.14) — ตอนรับเข้าระบบเทียบราคาในใบจ่ายกับค่านี้ */
    num(l.unitPrice) > 0 ? Math.round(num(l.unitPrice) * 10000) / 10000 : null, num(l.unitPrice) > 0 ? txt(l.priceSource) : null]));
  return { reqNo, message: (txt(p.reqNo) ? 'บันทึกการแก้ไขใบเบิก ' : 'บันทึกใบเบิก ') + reqNo + ' จำนวน ' + lines.length + ' รายการเรียบร้อย' };
}

/** ใบเบิกที่รับของแล้ว ผูกกับชุดรับเข้า จึงแก้ไข/ลบไม่ได้ */
const LOCKED_STATUS = 'รับของแล้ว';

/** ลบใบเบิกพร้อมรายการและใบปะหน้า (CF-0.2.10) — เฉพาะใบที่ยังไม่ได้รับของ */
export async function deleteRequisition(c, reqNo) {
  assertRole(c, ['Editor', 'Admin']);
  const no = txt(reqNo);
  const r = await c.db.prepare('SELECT status FROM requisitions WHERE store = ? AND req_no = ?').bind(c.store, no).first();
  if (!r) throw new AppError('ไม่พบใบเบิกเลขที่ ' + no);
  if (txt(r.status) === LOCKED_STATUS) throw new AppError('ใบเบิก ' + no + ' รับของแล้ว ลบไม่ได้');
  await c.db.batch([
    c.db.prepare('DELETE FROM requisition_lines WHERE store = ? AND req_no = ?').bind(c.store, no),
    c.db.prepare('DELETE FROM requisitions WHERE store = ? AND req_no = ?').bind(c.store, no),
    ...touchStmts(c)
  ]);
  return 'ลบใบเบิก ' + no + ' แล้ว';
}

const headOf = r => ({
  reqNo: txt(r.req_no), fiscalYear: r.fiscal_year === null ? '' : String(r.fiscal_year), round: num(r.round_no),
  fromMonth: txt(r.month_start), toMonth: txt(r.month_end),
  periodLabel: monthLabel(r.month_start) + ' ถึง ' + monthLabel(r.month_end),
  docDate: fmtDate(r.doc_date), status: txt(r.status), count: num(r.item_count),
  by: txt(r.prepared_by), savedAt: fmtStamp(r.recorded_at), note: txt(r.note)
});

export async function getRequisitions(c, limit) {
  const max = Math.min(Math.max(num(limit) || 50, 1), 300);
  const { results } = await c.db.prepare('SELECT * FROM requisitions WHERE store = ? ORDER BY id DESC LIMIT ?').bind(c.store, max).all();
  return results.map(headOf);
}

export async function getRequisitionDetail(c, reqNo) {
  const r = await c.db.prepare('SELECT * FROM requisitions WHERE store = ? AND req_no = ?').bind(c.store, txt(reqNo)).first();
  if (!r) throw new AppError('ไม่พบใบเบิกเลขที่ ' + reqNo);
  const { results } = await c.db.prepare('SELECT * FROM requisition_lines WHERE store = ? AND req_no = ? ORDER BY id').bind(c.store, txt(reqNo)).all();
  const lines = results.map(l => ({
    seq: num(l.seq), itemId: txt(l.item_code), centralName: txt(l.item_name), sizeText: txt(l.size), group: txt(l.category),
    receivedPack: num(l.received), usedPack: num(l.used), remainPack: num(l.remain), request: num(l.req_qty),
    packUnit: txt(l.pack_unit), note: txt(l.note), unitSize: l.unit_size === null || l.unit_size === undefined ? null : num(l.unit_size),
    unitPrice: num(l.unit_price) > 0 ? num(l.unit_price) : null, priceSource: txt(l.price_src)
  })).sort((a, b) => a.seq - b.seq);
  return { head: headOf(r), lines, org: await getAppConfig(c) };
}

export async function setRequisitionStatus(c, reqNo, status) {
  assertRole(c, ['Editor', 'Admin']);
  if (!['ร่าง', 'ส่งแล้ว', 'รับของแล้ว', 'ยกเลิก', 'ย้อนหลัง'].includes(txt(status))) throw new AppError('สถานะไม่ถูกต้อง');
  const r = await c.db.prepare('UPDATE requisitions SET status = ? WHERE store = ? AND req_no = ?').bind(txt(status), c.store, txt(reqNo)).run();
  if (!r.meta.changes) throw new AppError('ไม่พบใบเบิก');
  await c.db.batch(touchStmts(c));
  return 'เปลี่ยนสถานะใบเบิก ' + reqNo + ' เป็น "' + status + '" แล้ว';
}

/** แถวสำหรับสร้างชุดรับเข้าจากใบเบิกที่ส่งไปแล้ว */
export async function buildInDraftFromRequisition(c, reqNo) {
  const detail = await getRequisitionDetail(c, reqNo);
  const items = await itemMap(c);
  const lastCosts = await getLastCosts(c, detail.lines.map(l => l.itemId));
  return detail.lines.map(l => {
    const item = items[l.itemId] || {};
    /* ใบเบิกรุ่นใหม่จำหน่วยของ รพ. ไว้ (unitSize) — ชุดรับเข้าตั้งจำนวนต่อหน่วยตามนั้น ให้ผู้รับตรวจกับใบจ่ายจริง */
    const regSize = item.packSize || 1;
    const size = l.unitSize > 0 ? l.unitSize : regSize;
    const differ = Math.abs(size - regSize) > 0.001;
    const lc = lastCosts[l.itemId];
    /* ราคารอบก่อนคิดต่อหน่วยของรอบนั้น — แปลงเป็นราคาต่อหน่วยที่เบิกผ่านราคาต่อหน่วยย่อยเมื่อขนาดไม่เท่ากัน */
    const lastSize = lc ? (lc.packSize || regSize) : regSize;
    const lastCost = !lc ? '' : (Math.abs(lastSize - size) < 0.001 ? lc.costPack : round2(lc.costPack / lastSize * size));
    /* ราคาในใบเบิก (CF-0.2.14) มาก่อนราคารอบก่อน — ผู้รับตรวจกับใบจ่ายว่าตรงกันหรือไม่ */
    const reqPrice = num(l.unitPrice) > 0 ? num(l.unitPrice) : 0;
    return {
      itemId: l.itemId, name: item.name || l.centralName, packUnit: differ ? (l.packUnit || item.packUnit) : (item.packUnit || l.packUnit),
      baseUnit: item.baseUnit || '', packSize: size, regPackSize: regSize, qty: l.request, unitMode: 'pack', lotNo: '', expDate: '',
      costPack: reqPrice > 0 ? reqPrice : lastCost, lastCost: lc || null, reqPrice, reqSize: size, reqPriceSource: reqPrice > 0 ? l.priceSource : '',
      note: 'รับตามใบเบิก ' + reqNo
    };
  });
}

/* ============ นำเข้าไฟล์ใบเบิกรอบย้อนหลัง ============ */

export async function previewRoundSheet(c, rows) {
  const list = (rows || []).filter(r => txt(r.name));
  if (!list.length) throw new AppError('อ่านรายการจากไฟล์ไม่ได้');
  if (list.length > 1000) throw new AppError('ไฟล์มีรายการมากเกินไป (เกิน 1,000 แถว)');
  const items = await getItems(c);
  const byName = {}, bySeq = {};
  items.forEach(i => { byName[tightName(i.name)] = i; if (i.centralName) byName[tightName(i.centralName)] = i; });
  items.forEach(i => { if (i.centralSeq) bySeq[i.centralSeq] = i; });

  const fuzzyIdx = [];
  const out = list.map((r, idx) => {
    const name = txt(r.name), sizeText = txt(r.size);
    const size = parseSizeText(sizeText);
    let match = byName[tightName(name)] || null;
    if (!match && num(r.seq) > 0 && bySeq[num(r.seq)]) {
      const cand = bySeq[num(r.seq)];
      if (matchScore(name, sizeText, cand.name, cand.sizeText) >= MATCH_SUGGEST) match = cand;
    }
    if (!match) fuzzyIdx.push(idx);
    return {
      index: idx, seq: num(r.seq), centralName: name, sizeText, group: txt(r.group), category: mapCentralGroup(r.group),
      price: round2(num(r.price)), rate: round2(num(r.rate)), onhand: round2(num(r.onhand)), request: round2(num(r.request)), value: round2(num(r.value)),
      filePackSize: size.packSize, filePackUnit: size.packUnit,
      itemId: match ? match.itemId : '', itemName: match ? match.name : '',
      regPackSize: match ? match.packSize : 0, regPackUnit: match ? match.packUnit : '', regSizeText: match ? match.sizeText : '',
      level: match ? 'auto' : 'none', alternatives: [], packChanged: false, include: true
    };
  });
  if (fuzzyIdx.length) {
    matchAgainstItems(items, fuzzyIdx.map(i => ({ name: out[i].centralName, unitText: out[i].sizeText }))).forEach((m, k) => {
      const o = out[fuzzyIdx[k]];
      o.alternatives = (m.matches || []).map(x => ({ itemId: x.itemId, name: x.name, sizeText: x.sizeText, score: x.score }));
      if (m.level === 'auto' && m.best) {
        Object.assign(o, { itemId: m.best.itemId, itemName: m.best.name, regPackSize: m.best.packSize, regPackUnit: m.best.packUnit, regSizeText: m.best.sizeText, level: 'auto' });
      } else if (m.level === 'suggest') o.level = 'suggest';
    });
  }
  out.forEach(o => {
    if (!o.itemId) return;
    o.packChanged = o.filePackSize > 0 && (Math.abs(o.filePackSize - o.regPackSize) > 0.001 || o.filePackUnit !== o.regPackUnit);
  });
  return {
    rows: out, total: out.length, matched: out.filter(o => o.itemId).length, unmatched: out.filter(o => !o.itemId).length,
    withPrice: out.filter(o => o.price > 0).length, withRequest: out.filter(o => o.request > 0).length,
    packChanged: out.filter(o => o.packChanged).length, totalValue: round2(out.reduce((s, o) => s + o.value, 0))
  };
}

export async function importRoundSheet(c, payload) {
  const me = assertRole(c, ['Editor', 'Admin']);
  const p = payload || {};
  const rows = (p.rows || []).filter(r => r.include !== false && txt(r.itemId));
  if (!rows.length) throw new AppError('ยังไม่มีรายการที่จับคู่กับทะเบียนไว้');
  const month = txt(p.month);
  if (!/^\d{4}-\d{2}$/.test(month)) throw new AppError('กรุณาระบุเดือนของรอบนี้');
  const fiscalYear = txt(p.fiscalYear) || await setting(c, 'ปีงบประมาณปัจจุบัน', String(fiscalYearOf(todayIso())));
  const docDate = isoDate(p.docDate) || month + '-01';
  const roundLabel = txt(p.roundLabel) || monthLabel(month);
  const items = await itemMap(c);
  const now = nowBkk();

  let priceUpdated = 0, rateUpdated = 0, packUpdated = 0;
  const updates = [];
  rows.forEach(r => {
    if (!items[txt(r.itemId)]) return;
    const pack = p.updatePackSize === true && r.applyPack !== false && num(r.filePackSize) > 0 && r.packChanged ? 1 : 0;
    const setPrice = p.updatePrice === true && num(r.price) > 0 ? 1 : 0;
    const setRate = p.updateRate === true && num(r.rate) > 0 ? 1 : 0;
    packUpdated += pack; priceUpdated += setPrice; rateUpdated += setRate;
    if (pack || setPrice || setRate) {
      updates.push([txt(r.itemId), pack, txt(r.sizeText), txt(r.filePackUnit), num(r.filePackSize), setPrice, round2(num(r.price)), setRate, round2(num(r.rate))]);
    }
  });

  const stmts = [];
  if (updates.length) {
    /* ขนาดบรรจุเปลี่ยนตามไฟล์ (ถ้าเลือก) · ราคา/อัตราใช้เปลี่ยนแล้วบันทึกรอบอ้างอิงและผู้แก้ไข (เหมือนระบบเดิม) */
    stmts.push(c.db.prepare(`UPDATE items SET
        pack_size = CASE WHEN json_extract(j.value, '$[1]') = 1 THEN json_extract(j.value, '$[2]') ELSE pack_size END,
        pack_unit = CASE WHEN json_extract(j.value, '$[1]') = 1 THEN json_extract(j.value, '$[3]') ELSE pack_unit END,
        pack_qty = CASE WHEN json_extract(j.value, '$[1]') = 1 THEN json_extract(j.value, '$[4]') ELSE pack_qty END,
        central_price = CASE WHEN json_extract(j.value, '$[5]') = 1 THEN json_extract(j.value, '$[6]') ELSE central_price END,
        central_rate = CASE WHEN json_extract(j.value, '$[7]') = 1 THEN json_extract(j.value, '$[8]') ELSE central_rate END,
        central_ref = CASE WHEN json_extract(j.value, '$[5]') + json_extract(j.value, '$[7]') > 0 THEN ?1 ELSE central_ref END,
        updated_at = CASE WHEN json_extract(j.value, '$[5]') + json_extract(j.value, '$[7]') > 0 THEN ?2 ELSE updated_at END,
        updated_by = CASE WHEN json_extract(j.value, '$[5]') + json_extract(j.value, '$[7]') > 0 THEN ?3 ELSE updated_by END
      FROM json_each(?4) AS j WHERE items.store = ?5 AND items.code = json_extract(j.value, '$[0]')`)
      .bind(roundLabel, now, me.name, JSON.stringify(updates), c.store));
  }
  if (stmts.length) await c.db.batch(stmts);

  let reqNo = '', reqLines = 0, reqValue = 0;
  if (p.saveRequisition !== false) {
    const lines = rows.filter(r => num(r.request) > 0);
    if (lines.length) {
      reqLines = lines.length;
      reqValue = round2(lines.reduce((s, l) => s + num(l.value), 0));
      reqNo = await writeRequisition(c, txt(p.reqNo), fiscalYear, {
        fiscalYear: num(fiscalYear), round: num(p.round) || null, fromMonth: month, toMonth: month, docDate, status: 'ย้อนหลัง',
        count: lines.length, by: me.name,
        note: 'นำเข้าย้อนหลังจากไฟล์ ' + (txt(p.fileName) || roundLabel) + ' · มูลค่ารวม ' + fmtBaht(reqValue) + ' บาท' + (txt(p.note) ? ' · ' + txt(p.note) : '')
      }, lines.map(l => [num(l.seq) || null, txt(l.itemId), txt(l.centralName), txt(l.sizeText), txt(l.group),
        0, round2(num(l.rate)), round2(num(l.onhand)), round2(num(l.request)), txt(l.filePackUnit) || txt(l.regPackUnit),
        'มูลค่า ' + fmtBaht(num(l.value)) + ' บาท · ราคา/หน่วย ' + fmtBaht(num(l.price)), null, null, null]));
    }
  }
  await c.db.batch([
    c.db.prepare('INSERT INTO import_log (at, by_name, fiscal_year, file_name, added, updated, skipped, note) VALUES (?, ?, ?, ?, 0, ?, 0, ?)')
      .bind(now, me.name, num(fiscalYear) || null, txt(p.fileName), priceUpdated,
        'นำเข้ารอบย้อนหลัง ' + roundLabel + ' — ราคา ' + priceUpdated + ' · อัตราใช้ ' + rateUpdated + ' · ขนาดบรรจุ ' + packUpdated +
        (reqNo ? ' · ใบเบิก ' + reqNo + ' (' + reqLines + ' รายการ)' : '')),
    ...touchStmts(c)
  ]);
  const bits = [];
  if (priceUpdated) bits.push('ราคาบัญชีส่วนกลาง ' + priceUpdated + ' รายการ');
  if (rateUpdated) bits.push('อัตราการใช้ ' + rateUpdated + ' รายการ');
  if (packUpdated) bits.push('ขนาดบรรจุ ' + packUpdated + ' รายการ');
  if (reqNo) bits.push('ใบเบิก ' + reqNo + ' จำนวน ' + reqLines + ' รายการ มูลค่า ' + fmtBaht(reqValue) + ' บาท');
  return { message: 'นำเข้ารอบ ' + roundLabel + ' เรียบร้อย' + (bits.length ? ' — ' + bits.join(' · ') : ''), reqNo, lines: reqLines, value: round2(reqValue) };
}

/* ============ ใบปะหน้าใบเบิก ============ */

async function coverDefaults(c) {
  const map = await settingsMap(c);
  const s = (k, fb = '') => { const v = map[k]; return v === undefined || v === '' ? fb : v; };
  const g = k => s('ใบปะหน้า: ' + k);
  const meta = storeMeta(c);
  return {
    title1: g('หัวเรื่องบรรทัดที่ 1'), title2: g('หัวเรื่องบรรทัดที่ 2'),
    fromOrg: s('ชื่อหน่วยบริการ'), fromShort: s('ชื่อย่อหน่วยบริการ'), toOrg: s('หน่วยงานต้นสังกัดที่เบิกยา'),
    district: g('อำเภอ'), province: g('จังหวัด'),
    requesterName: g('ชื่อผู้เบิก') || s('ชื่อผู้บริหาร'), requesterPos: g('ตำแหน่งผู้เบิก'),
    approverName: g('ชื่อผู้อนุมัติเบิก'), approverPos: g('ตำแหน่งผู้อนุมัติเบิก'),
    receiverName: g('ชื่อผู้รับเวชภัณฑ์') || s(meta.keeperKey), receiverPos: g('ตำแหน่งผู้รับเวชภัณฑ์') || s(meta.keeperPosKey),
    issuerName: g('ชื่อผู้อนุมัติจ่าย'), issuerPos: g('ตำแหน่งผู้อนุมัติจ่าย'),
    pharmHeadName: g('ชื่อหัวหน้ากลุ่มงานเภสัชกรรม'), pharmHeadPos: g('ตำแหน่งหัวหน้ากลุ่มงานเภสัชกรรม'),
    storeHeadName: g('ชื่อหัวหน้างานคลังเวชภัณฑ์'), storeHeadPos: g('ตำแหน่งหัวหน้างานคลังเวชภัณฑ์')
  };
}

export async function getCoverSheet(c, reqNo) {
  const out = {
    cover: await coverDefaults(c), reqNo: '', docNo: '', fiscalYear: await setting(c, 'ปีงบประมาณปัจจุบัน', ''),
    docDate: fmtDate(todayIso()), pickupDate: '', lineCount: 0, totalValue: 0, saved: false, note: ''
  };
  const no = txt(reqNo);
  if (!no) return out;
  const head = await c.db.prepare('SELECT * FROM requisitions WHERE store = ? AND req_no = ?').bind(c.store, no).first();
  if (!head) return out;
  out.reqNo = txt(head.req_no);
  out.fiscalYear = head.fiscal_year === null ? out.fiscalYear : String(head.fiscal_year) || out.fiscalYear;
  out.docDate = fmtDate(head.doc_date) || out.docDate;
  out.lineCount = num(head.item_count);
  out.note = txt(head.note);
  out.saved = true;
  out.docNo = head.round_no === null ? '' : String(head.round_no);
  /* มูลค่ารวม = จำนวนเบิก × ราคาบัญชีส่วนกลาง (หรือราคาทุนล่าสุด) */
  const items = await itemMap(c);
  const { results } = await c.db.prepare('SELECT item_code, req_qty, unit_size, unit_price FROM requisition_lines WHERE store = ? AND req_no = ?').bind(c.store, no).all();
  let total = 0;
  results.forEach(r => {
    /* ราคาที่บันทึกไว้กับใบเบิก (CF-0.2.14) ก่อน — ใบเก่าคิดจากทะเบียน */
    if (num(r.unit_price) > 0) { total += num(r.req_qty) * num(r.unit_price); return; }
    const it = items[txt(r.item_code)];
    if (!it) return;
    total += num(r.req_qty) * unitPriceFor(it, num(r.unit_size) > 0 ? num(r.unit_size) : it.packSize);
  });
  out.totalValue = round2(total);
  if (txt(head.cover_json)) {
    try {
      const saved = JSON.parse(head.cover_json);
      Object.keys(saved).forEach(k => {
        if (['docNo', 'docDate', 'pickupDate', 'lineCount', 'totalValue', 'fiscalYear'].includes(k)) {
          if (saved[k] !== '' && saved[k] !== null && saved[k] !== undefined) out[k] = saved[k];
        } else out.cover[k] = saved[k];
      });
    } catch { /* ข้อมูลเก่าเสียก็ใช้ค่าตั้งต้น */ }
  }
  return out;
}

export async function saveCoverSheet(c, reqNo, data) {
  assertRole(c, ['Editor', 'Admin']);
  const no = txt(reqNo);
  if (!no) throw new AppError('ต้องบันทึกใบเบิกก่อน จึงจะเก็บใบปะหน้าไว้ได้');
  const clean = {};
  Object.keys(data || {}).forEach(k => {
    const v = data[k];
    if (typeof v === 'number') { clean[k] = v; return; }
    const t = txt(v);
    if (t.length > 300) throw new AppError('ข้อความในช่อง "' + k + '" ยาวเกินไป');
    clean[k] = t;
  });
  const json = JSON.stringify(clean);
  if (json.length > 8000) throw new AppError('ข้อมูลใบปะหน้ายาวเกินไป');
  const r = await c.db.prepare('UPDATE requisitions SET cover_json = ? WHERE store = ? AND req_no = ?').bind(json, c.store, no).run();
  if (!r.meta.changes) throw new AppError('ไม่พบใบเบิกเลขที่ ' + no);
  await c.db.batch(touchStmts(c));
  return 'บันทึกใบปะหน้าของใบเบิก ' + no + ' เรียบร้อย';
}

export async function saveCoverDefaults(c, cover) {
  assertRole(c, ['Admin']);
  const cv = cover || {};
  const map = {
    title1: 'หัวเรื่องบรรทัดที่ 1', title2: 'หัวเรื่องบรรทัดที่ 2', district: 'อำเภอ', province: 'จังหวัด',
    requesterName: 'ชื่อผู้เบิก', requesterPos: 'ตำแหน่งผู้เบิก', approverName: 'ชื่อผู้อนุมัติเบิก', approverPos: 'ตำแหน่งผู้อนุมัติเบิก',
    receiverName: 'ชื่อผู้รับเวชภัณฑ์', receiverPos: 'ตำแหน่งผู้รับเวชภัณฑ์', issuerName: 'ชื่อผู้อนุมัติจ่าย', issuerPos: 'ตำแหน่งผู้อนุมัติจ่าย',
    pharmHeadName: 'ชื่อหัวหน้ากลุ่มงานเภสัชกรรม', pharmHeadPos: 'ตำแหน่งหัวหน้ากลุ่มงานเภสัชกรรม',
    storeHeadName: 'ชื่อหัวหน้างานคลังเวชภัณฑ์', storeHeadPos: 'ตำแหน่งหัวหน้างานคลังเวชภัณฑ์'
  };
  const pairs = Object.keys(map).filter(k => cv[k] !== undefined).map(k => ({ key: 'ใบปะหน้า: ' + map[k], value: txt(cv[k]) }));
  if (cv.toOrg !== undefined) pairs.push({ key: 'หน่วยงานต้นสังกัดที่เบิกยา', value: txt(cv.toOrg) });
  if (!pairs.length) throw new AppError('ไม่มีค่าที่จะบันทึก');
  await writeSettings(c, pairs);
  return 'ตั้งเป็นค่าตั้งต้นของใบปะหน้าทุกใบแล้ว';
}
