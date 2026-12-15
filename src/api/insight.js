/* ตัววิเคราะห์ข้อมูลคลังยาในตัวระบบ — พอร์ตจาก Insight.gs
 * ทำงานในระบบเอง ไม่ส่งข้อมูลออกนอกหน่วยงาน
 *   1) วิเคราะห์ยาใกล้หมดอายุรายรายการ พร้อมแนวทางจัดการ และยาที่ใช้แทนกันได้
 *   2) สรุปภาพรวมแดชบอร์ดเป็นข้อค้นพบเรียงตามความสำคัญ */

import { num, nowBkk, STORE_DEFAULT, txt } from '../lib/util.js';
import { LOSS_TYPES, OUT_TYPE, STORE_META } from '../lib/constants.js';
import { fmtBaht, fmtStamp, monthKey, monthLabel, round2, todayIso } from '../lib/dates.js';
import { setting, settingNum } from '../lib/settings.js';
import { assertRole } from './guard.js';
import { getItems } from './items.js';
import { getAppConfig } from './config.js';
import { lotReport } from './lots.js';
import { getTodayTemperatureStatus } from './temperature.js';

/* ชื่อเดิมของตัวช่วย — ตารางยาทดแทนด้านล่างคัดลอกจากระบบเดิมทั้งชุด */
const txt_ = txt, round2_ = round2;

export const INSIGHT_LEVEL = { CRIT: 'วิกฤต', WARN: 'ต้องระวัง', INFO: 'ข้อสังเกต', GOOD: 'ทำได้ดี' };
const INSIGHT_RANK = { 'วิกฤต': 0, 'ต้องระวัง': 1, 'ข้อสังเกต': 2, 'ทำได้ดี': 3 };

/** จัดตัวเลขให้อ่านง่ายในข้อความ */
const nf = n => (Math.round(num(n) * 100) / 100).toLocaleString('en-US');

/* ---------------- อัตราการใช้ ---------------- */

/** ยอดใช้จริงเฉลี่ยต่อเดือนของแต่ละรายการ จาก 6 เดือนล่าสุดที่มีการจ่าย (แทน usageStats_) */
export async function usageStats(c) {
  const { results } = await c.db.prepare(`SELECT item_code, substr(date, 1, 7) AS m, SUM(qty_base) AS q FROM stock_out
      WHERE store = ? AND out_type = ? AND date <> '' GROUP BY 1, 2 ORDER BY MIN(id)`).bind(c.store, OUT_TYPE.USE).all();
  const byItemMonth = {}, monthSet = {};
  results.forEach(r => {
    const id = txt(r.item_code);
    (byItemMonth[id] = byItemMonth[id] || {})[r.m] = round2(num(r.q));
    monthSet[r.m] = true;
  });
  const months = Object.keys(monthSet).sort();
  const win = months.slice(-6);
  const stats = {};
  Object.keys(byItemMonth).forEach(id => {
    const m = byItemMonth[id];
    let sum = 0;
    win.forEach(k => { sum += (m[k] || 0); });
    const used = Object.keys(m).filter(k => m[k] > 0).sort();
    stats[id] = {
      perMonth: win.length ? round2(sum / win.length) : 0,
      lastUsedMonth: used.length ? used[used.length - 1] : '',
      activeMonths: used.length
    };
  });
  return { stats, months, window: win };
}

/* ---------------- 1) วิเคราะห์ยาใกล้หมดอายุ ----------------
 * เทียบ "ของที่เหลือ" กับ "อัตราการใช้ต่อเดือน" และ "เวลาที่เหลือก่อนหมดอายุ"
 * ใช้ทันก็แค่เร่งจ่าย ใช้ไม่ทันต้องรีบส่งคืน/โอนออก หรือเปลี่ยนไปจ่ายแทนรายการอื่นชั่วคราว */
export async function getExpiryPlan(c, ignoredUsername, horizonDays) {
  return expiryPlan(c, horizonDays);
}

/** pre = ข้อมูลที่ผู้เรียกในระบบอ่านไว้แล้ว ({ u, lots }) — ไม่เปิดให้หน้าเว็บส่งมา */
async function expiryPlan(c, horizonDays, pre) {
  assertRole(c, ['Admin', 'Editor', 'Viewer']);
  const [alertDays, critDays, u, lots0, allItems, customRaw] = await Promise.all([
    settingNum(c, 'เตือนใกล้หมดอายุ (วัน)', 90),
    settingNum(c, 'เตือนใกล้หมดอายุระดับวิกฤต (วัน)', 30),
    pre && pre.u ? pre.u : usageStats(c),
    pre && pre.lots ? pre.lots : lotReport(c),
    getItems(c),
    setting(c, 'กลุ่มยาทดแทน (กำหนดเอง)', '')
  ]);
  /* มองล่วงหน้าได้ไกลกว่าเกณฑ์เตือน (สูงสุด 2 ปี) */
  const horizon = Math.max(alertDays, Math.min(730, num(horizonDays) || alertDays));
  const lots = lots0.filter(l => l.remain > 0);
  const itemById = {};
  allItems.forEach(i => { itemById[i.itemId] = i; });
  const stock = {}, near = {};
  lots.forEach(l => {
    if (l.daysLeft === null || l.daysLeft === undefined || l.daysLeft >= 0) stock[l.itemId] = (stock[l.itemId] || 0) + l.remain;
    if (l.daysLeft !== null && l.daysLeft !== undefined && l.daysLeft >= 0 && l.daysLeft <= horizon) near[l.itemId] = true;
  });
  const sctx = { items: allItems, stock, usage: u.stats, near, classes: SUBST_CLASSES.concat(substCustom_(customRaw)) };

  const rows = [];
  lots.forEach(l => {
    const days = l.daysLeft;
    if (days === null || days === undefined || days > horizon) return;
    const st = u.stats[l.itemId] || { perMonth: 0, lastUsedMonth: '', activeMonths: 0 };
    const perMonth = st.perMonth;
    const monthsLeft = days > 0 ? days / 30 : 0;
    const canUse = round2(perMonth * monthsLeft);
    const coverPct = l.remain > 0 ? Math.round((canUse / l.remain) * 100) : 100;
    const surplus = round2(l.remain - canUse);
    let level, action, why, howTo;

    if (days < 0) {
      level = INSIGHT_LEVEL.CRIT;
      action = 'ตัดจำหน่ายทันที';
      why = 'หมดอายุไปแล้ว ' + Math.abs(days) + ' วัน แต่ยังค้างอยู่ในระบบ ทำให้ยอดคงคลังและมูลค่าไม่ตรงความจริง';
      howTo = 'แยกของออกจากชั้นจ่ายก่อน แล้วบันทึกที่ บันทึกรับ-จ่าย → ตัดจำหน่าย ' +
        'พร้อมออกใบขออนุมัติให้ผู้อำนวยการลงนาม';
    } else if (perMonth <= 0) {
      level = days <= critDays ? INSIGHT_LEVEL.CRIT : INSIGHT_LEVEL.WARN;
      action = 'ส่งคืนหรือโอนออกทันที';
      why = 'เหลือ ' + days + ' วัน และรายการนี้ไม่มียอดจ่ายเลยใน 6 เดือนที่ผ่านมา ' +
        'จึงแทบไม่มีโอกาสใช้หมดเอง';
      howTo = 'ติดต่อคลังเวชภัณฑ์ รพ.แม่ข่าย ขอส่งคืน หรือสอบถาม รพ.สต. ใกล้เคียงที่ใช้รายการนี้ ' +
        'ถ้าตกลงได้ให้บันทึกเป็น คืนส่วนกลาง / โอนให้หน่วยอื่น จะไม่ถูกนับเป็นการสูญเสีย';
    } else if (coverPct >= 100) {
      level = INSIGHT_LEVEL.INFO;
      action = 'จ่าย Lot นี้ก่อน (FEFO)';
      why = 'ใช้เฉลี่ยเดือนละ ' + nf(perMonth) + ' ' + l.baseUnit +
        ' อีก ' + days + ' วันใช้ได้ราว ' + nf(canUse) + ' ' + l.baseUnit +
        ' ซึ่งมากกว่าที่เหลืออยู่ ' + nf(l.remain) + ' — ใช้หมดทันถ้าหยิบ Lot นี้ก่อน';
      howTo = 'ติดป้ายหน้าชั้นว่าให้หยิบ Lot ' + l.lotNo + ' ก่อน และงดเบิกรายการนี้เพิ่มในรอบหน้า';
    } else if (coverPct >= 50) {
      level = days <= critDays ? INSIGHT_LEVEL.WARN : INSIGHT_LEVEL.INFO;
      action = 'เร่งใช้ และงดเบิกรอบหน้า';
      why = 'อัตราใช้ปัจจุบันจะใช้ได้ราว ' + coverPct + '% ของที่เหลือ เท่ากับจะเหลือค้างประมาณ ' +
        nf(surplus) + ' ' + l.baseUnit + ' มูลค่าราว ' + fmtBaht(round2(surplus * l.costBase)) + ' บาท';
      howTo = 'จ่าย Lot นี้ก่อนทุกครั้ง แจ้งห้องตรวจให้ใช้รายการนี้เป็นตัวเลือกแรกเมื่อทดแทนกันได้ ' +
        'และตัดรายการนี้ออกจากใบเบิกรอบถัดไป';
    } else {
      level = INSIGHT_LEVEL.CRIT;
      action = 'ส่งคืน/โอนออกส่วนที่เกิน';
      why = 'เหลือ ' + days + ' วัน แต่ใช้ได้แค่ราว ' + coverPct + '% ของที่มี ' +
        'ส่วนเกินประมาณ ' + nf(surplus) + ' ' + l.baseUnit +
        ' มูลค่าราว ' + fmtBaht(round2(surplus * l.costBase)) + ' บาท เสี่ยงกลายเป็นของหมดอายุ';
      howTo = 'รีบติดต่อคลังเวชภัณฑ์ รพ.แม่ข่าย ขอส่งคืนส่วนเกิน หรือกระจายให้หน่วยที่ใช้มากกว่า ' +
        'ยิ่งทำเร็วยิ่งมีโอกาสได้ เพราะปลายทางต้องมีเวลาใช้เหลือพอด้วย';
    }
    /* เกินเกณฑ์เตือน = ยังมีเวลาวางแผน ไม่ใช่เรื่องด่วน */
    if (days > alertDays && level === INSIGHT_LEVEL.CRIT) level = INSIGHT_LEVEL.WARN;

    /* ===== ใช้แทนรายการอื่น ===== */
    let subst = null;
    if (days >= 0) {
      const tItem = itemById[l.itemId] || { itemId: l.itemId, name: l.name, category: l.category, baseUnit: l.baseUnit };
      const fsu = findSubstitutes_(tItem, sctx);
      let extra = 0;
      fsu.list.forEach(x => { if (x.factor && !x.alsoNear && x.perMonth > 0) extra += x.perMonth * x.factor * monthsLeft; });
      extra = round2(extra);
      const coverWith = l.remain > 0 ? Math.round(((canUse + extra) / l.remain) * 100) : 100;
      subst = { list: fsu.list, classNames: fsu.classNames, classNote: fsu.classNote, noSwap: fsu.noSwap, extra, coverWith };
      const users = fsu.list.filter(x => x.perMonth > 0 && !x.alsoNear);
      if (coverPct < 100 && users.length) {
        const names = users.slice(0, 3).map(x => x.name).join(', ');
        const left = round2(Math.max(0, l.remain - canUse - extra));
        action = 'ใช้แทนรายการอื่นชั่วคราว';
        if (extra > 0 && coverWith >= 100) level = days <= critDays ? INSIGHT_LEVEL.WARN : INSIGHT_LEVEL.INFO;
        why += ' · ในคลังมีรายการที่ใช้แทนกันได้และมีการจ่ายอยู่ ' + users.length + ' รายการ';
        howTo = 'ให้ห้องตรวจ/ห้องยาจ่าย ' + l.name + ' แทน ' + names + ' ชั่วคราวจนกว่า Lot ' + l.lotNo + ' จะหมด ' +
          'และงดเบิกรายการที่ถูกใช้แทนในรอบหน้า' +
          (extra > 0 ? (coverWith >= 100 ? ' — ถ้าเปลี่ยนได้ตามนี้ ประเมินว่าใช้หมดทันก่อนหมดอายุ'
            : ' — เปลี่ยนแล้วยังเหลือราว ' + nf(left) + ' ' + l.baseUnit + ' ให้ติดต่อส่งคืน/โอนส่วนที่เกิน')
            : ' — หน่วยนับต่างกัน ประเมินจำนวนไม่ได้ ให้ติดตามยอดทุกสัปดาห์') +
          ' · ' + (users[0].kind === 'same' ? 'ตัวยาเดียวกัน ปรับจำนวนตามความแรง' : 'ต้องให้แพทย์/พยาบาลเวชปฏิบัติพิจารณาก่อนเปลี่ยน');
      }
    }

    rows.push({
      itemId: l.itemId, name: l.name, category: l.category,
      lotNo: l.lotNo, expDate: l.expDate, daysLeft: days,
      remain: l.remain, remainPack: l.remainPack, baseUnit: l.baseUnit, packUnit: l.packUnit,
      value: l.value, status: l.status,
      perMonth, canUse, coverPct,
      surplus: surplus > 0 ? surplus : 0,
      riskValue: surplus > 0 ? round2(surplus * l.costBase) : 0,
      lastUsedMonth: st.lastUsedMonth ? monthLabel(st.lastUsedMonth) : '',
      level, action, why, howTo, subst
    });
  });

  rows.sort((a, b) => (INSIGHT_RANK[a.level] - INSIGHT_RANK[b.level]) || (b.riskValue - a.riskValue) || (a.daysLeft - b.daysLeft));
  const byAction = {};
  rows.forEach(r => {
    const g = byAction[r.action] || (byAction[r.action] = { action: r.action, count: 0, value: 0, items: [] });
    g.count++;
    g.value = round2(g.value + r.value);
    if (g.items.length < 8) g.items.push(r.name + ' (Lot ' + r.lotNo + ')');
  });
  return {
    alertDays, criticalDays: critDays, horizon,
    substCount: rows.filter(r => r.subst && r.subst.list.some(x => x.perMonth > 0)).length,
    generatedAt: fmtStamp(nowBkk()),
    rows,
    totalValue: round2(rows.reduce((s, r) => s + r.value, 0)),
    riskValue: round2(rows.reduce((s, r) => s + r.riskValue, 0)),
    counts: {
      crit: rows.filter(r => r.level === INSIGHT_LEVEL.CRIT).length,
      warn: rows.filter(r => r.level === INSIGHT_LEVEL.WARN).length,
      info: rows.filter(r => r.level === INSIGHT_LEVEL.INFO).length
    },
    groups: Object.values(byAction).sort((a, b) => b.value - a.value),
    hasUsageData: Object.keys(u.stats).length > 0
  };
}

/* ---------------- 2) ข้อค้นพบภาพรวมสำหรับแดชบอร์ด ---------------- */

const insight = (level, icon, title, detail, action) => ({ level, icon, title, detail, action: action || '' });

/** อ่านข้อมูลทั้งระบบแล้วสรุปเป็นข้อค้นพบเรียงตามความสำคัญ — ทุกข้อมาจากตัวเลขจริง และบอกเสมอว่าควรทำอะไรต่อ */
export async function getDashboardInsights(c) {
  assertRole(c, ['Admin', 'Editor', 'Viewer']);
  const thisMonth = monthKey(todayIso());
  const meta = STORE_META[c.store] || STORE_META[STORE_DEFAULT];
  const [cfg, lots0, items0, u, lossRows, tempToday] = await Promise.all([
    getAppConfig(c), lotReport(c), getItems(c), usageStats(c),
    c.db.prepare(`SELECT substr(date, 1, 7) AS m, out_type, SUM(COALESCE(amount, 0)) AS v FROM stock_out
                   WHERE store = ? AND date <> '' GROUP BY 1, 2`).bind(c.store).all(),
    meta.temperature ? getTodayTemperatureStatus(c) : []
  ]);
  const out = [];
  const lots = lots0.filter(l => l.remain > 0);
  const items = items0.filter(i => i.status === 'ใช้งาน');
  const stockValue = round2(lots.reduce((s, l) => s + l.value, 0));

  /* ---- ก) ของหมดอายุคาบคลัง ---- */
  const expired = lots.filter(l => l.status === 'หมดอายุแล้ว');
  if (expired.length) {
    out.push(insight(INSIGHT_LEVEL.CRIT, 'fa-skull-crossbones',
      'มียาหมดอายุค้างคลัง ' + expired.length + ' Lot มูลค่า ' + fmtBaht(round2(expired.reduce((s, l) => s + l.value, 0))) + ' บาท',
      'ของหมดอายุที่ยังไม่ตัดออกทำให้ยอดคงคลังและมูลค่าในรายงานสูงกว่าความจริง ' +
      'และเสี่ยงหยิบจ่ายผิดพลาด รายการแรกคือ ' + expired[0].name + ' Lot ' + expired[0].lotNo +
      ' เลยกำหนดมา ' + Math.abs(expired[0].daysLeft) + ' วัน',
      'แยกของออกจากชั้นจ่าย แล้วบันทึกตัดจำหน่ายพร้อมใบขออนุมัติ'));
  }

  /* ---- ข) ใกล้หมดอายุที่ใช้ไม่ทัน ---- */
  const plan = await expiryPlan(c, undefined, { u, lots: lots0 });
  const mustMove = plan.rows.filter(r => r.level === INSIGHT_LEVEL.CRIT && r.daysLeft >= 0);
  if (mustMove.length) {
    out.push(insight(INSIGHT_LEVEL.CRIT, 'fa-truck-fast',
      'มี ' + mustMove.length + ' Lot ที่ใช้ไม่ทันก่อนหมดอายุ เสี่ยงเสียเปล่า ' +
      fmtBaht(round2(mustMove.reduce((s, r) => s + r.riskValue, 0))) + ' บาท',
      'เทียบยอดคงเหลือกับอัตราการใช้จริงแล้ว ของกลุ่มนี้จะใช้ไม่หมดทันวันหมดอายุ ' +
      'หนักสุดคือ ' + mustMove[0].name + ' เหลือ ' + mustMove[0].daysLeft + ' วัน ' +
      'แต่ใช้ได้แค่ราว ' + mustMove[0].coverPct + '% ของที่มี',
      'เปิดหน้ามูลค่ายา → แผนจัดการยาใกล้หมดอายุ เพื่อดูรายตัวและแนวทาง'));
  } else if (plan.rows.length) {
    out.push(insight(INSIGHT_LEVEL.INFO, 'fa-hourglass-half',
      'มี ' + plan.rows.length + ' Lot เข้าเกณฑ์ใกล้หมดอายุ แต่ยังอยู่ในวิสัยที่ใช้ทัน',
      'อัตราการใช้ปัจจุบันเพียงพอที่จะใช้ของกลุ่มนี้หมดก่อนวันหมดอายุ ถ้ายึดหลักหยิบของเก่าก่อน',
      'ติดป้าย FEFO ที่ชั้นวาง และตัดรายการเหล่านี้ออกจากใบเบิกรอบหน้า'));
  }

  /* ---- ค) ของค้างนิ่ง ไม่มีการใช้เลย ---- */
  const dead = lots.filter(l => {
    const st = u.stats[l.itemId];
    return (!st || st.perMonth <= 0) && (l.daysLeft === null || l.daysLeft > plan.alertDays);
  });
  if (dead.length >= 3 && u.months.length >= 3) {
    const deadValue = round2(dead.reduce((s, l) => s + l.value, 0));
    const pct = stockValue > 0 ? Math.round((deadValue / stockValue) * 100) : 0;
    out.push(insight(pct >= 30 ? INSIGHT_LEVEL.WARN : INSIGHT_LEVEL.INFO, 'fa-box-archive',
      'ของค้างนิ่ง ' + dead.length + ' Lot มูลค่า ' + fmtBaht(deadValue) + ' บาท (' + pct + '% ของมูลค่าคลัง)',
      'รายการเหล่านี้ไม่มียอดจ่ายเลยใน 6 เดือนที่ผ่านมา เงินจมอยู่กับของที่ยังไม่ได้ใช้ ' +
      'และจะกลายเป็นของใกล้หมดอายุในอนาคต',
      'ทบทวนว่ายังจำเป็นต้องมีในคลังหรือไม่ ถ้าไม่ ให้ลดจำนวนเบิกหรือส่งคืนตั้งแต่ยังมีอายุเหลือมาก'));
  }

  /* ---- ง) ของใกล้หมด เสี่ยงขาด ---- */
  const remainByItem = {};
  lots.forEach(l => { remainByItem[l.itemId] = round2((remainByItem[l.itemId] || 0) + l.remain); });
  const lowStock = [];
  items.forEach(i => {
    const st = u.stats[i.itemId];
    if (!st || st.perMonth <= 0) return;
    const remain = remainByItem[i.itemId] || 0;
    const monthsLeft = remain / st.perMonth;
    if (monthsLeft < 2) lowStock.push({ name: i.name, remain, unit: i.baseUnit, monthsLeft: round2(monthsLeft) });
  });
  if (lowStock.length) {
    lowStock.sort((a, b) => a.monthsLeft - b.monthsLeft);
    const outNow = lowStock.filter(x => x.remain <= 0).length;
    out.push(insight(outNow ? INSIGHT_LEVEL.CRIT : INSIGHT_LEVEL.WARN, 'fa-battery-quarter',
      'มี ' + lowStock.length + ' รายการที่ของเหลือไม่ถึง 2 เดือน' + (outNow ? ' และหมดแล้ว ' + outNow + ' รายการ' : ''),
      'รอบเบิกของหน่วยงานคือทุก 2 เดือน ของที่เหลือน้อยกว่านั้นมีโอกาสขาดมือก่อนของรอบใหม่จะมาถึง ' +
      'เร่งด่วนสุดคือ ' + lowStock[0].name + ' เหลือ ' + nf(lowStock[0].remain) + ' ' + lowStock[0].unit +
      ' พอใช้ราว ' + lowStock[0].monthsLeft + ' เดือน',
      'ใส่รายการเหล่านี้ในใบเบิกรอบถัดไปก่อนเป็นอันดับแรก'));
  }

  /* ---- จ) แนวโน้มการสูญเสีย ---- */
  const lossByMonth = {};
  lossRows.results.forEach(r => {
    if (LOSS_TYPES.includes(txt(r.out_type))) lossByMonth[r.m] = round2((lossByMonth[r.m] || 0) + num(r.v));
  });
  const lossMonths = Object.keys(lossByMonth).sort();
  if (lossMonths.length >= 2) {
    const last = lossMonths[lossMonths.length - 1];
    const prev = lossMonths[lossMonths.length - 2];
    const diff = round2(lossByMonth[last] - lossByMonth[prev]);
    const better = diff < 0;
    out.push(insight(better ? INSIGHT_LEVEL.GOOD : INSIGHT_LEVEL.WARN,
      better ? 'fa-arrow-trend-down' : 'fa-arrow-trend-up',
      'มูลค่าสูญเสีย ' + monthLabel(last) + ' ' + fmtBaht(lossByMonth[last]) + ' บาท ' +
      (better ? 'ลดลง ' : 'เพิ่มขึ้น ') + fmtBaht(Math.abs(diff)) + ' บาทจากเดือนก่อน',
      better
        ? 'แนวโน้มดีขึ้น แสดงว่าการคุมของใกล้หมดอายุและการตรวจนับเริ่มได้ผล'
        : 'ต้องหาสาเหตุว่าเป็นของหมดอายุ ของชำรุด หรือนับขาด เพราะแต่ละอย่างแก้คนละทาง',
      better ? 'บันทึกวิธีที่ใช้ไว้ในหมายเหตุ เพื่อทำซ้ำในรอบถัดไป'
        : 'เปิดหน้ามูลค่ายา ดูว่าการสูญเสียมาจากประเภทไหนมากที่สุด'));
  } else if (lossMonths.length === 1) {
    out.push(insight(INSIGHT_LEVEL.INFO, 'fa-chart-line',
      'เพิ่งมีข้อมูลการสูญเสียเดือนเดียว ยังเทียบแนวโน้มไม่ได้',
      'ต้องมีข้อมูลอย่างน้อย 3 เดือนจึงจะบอกได้ว่าการสูญเสียลดลงจริงหรือเป็นความบังเอิญ',
      'บันทึกต่อเนื่องทุกเดือน แล้วกลับมาดูอีกครั้งในรอบหน้า'));
  }

  /* ---- ฉ) ความครบถ้วนของราคาทุน ---- */
  const noCost = lots.filter(l => !l.costBase).length;
  if (noCost) {
    const pct = Math.round((noCost / lots.length) * 100);
    out.push(insight(pct >= 30 ? INSIGHT_LEVEL.WARN : INSIGHT_LEVEL.INFO, 'fa-tag',
      'มี ' + noCost + ' Lot (' + pct + '%) ที่ยังไม่มีราคาทุน',
      'มูลค่าคลังและมูลค่าการสูญเสียที่รายงานอยู่จะต่ำกว่าความจริง เพราะ Lot เหล่านี้ถูกคิดเป็นศูนย์',
      'ตอนรับเข้ารอบหน้า ระบบจะเติมราคารอบก่อนให้อัตโนมัติ เหลือแค่แก้รายการที่ราคาเปลี่ยน'));
  } else if (lots.length) {
    out.push(insight(INSIGHT_LEVEL.GOOD, 'fa-circle-check',
      'ทุก Lot ในคลังมีราคาทุนครบ',
      'มูลค่าคลัง ' + fmtBaht(stockValue) + ' บาท เชื่อถือได้ ใช้รายงานผู้บริหารได้เลย', ''));
  }

  /* ---- ช) ความครบถ้วนของการบันทึกอุณหภูมิ ---- */
  const missing = tempToday.filter(p => p.missingSessions && p.missingSessions.length);
  if (missing.length) {
    out.push(insight(INSIGHT_LEVEL.WARN, 'fa-temperature-half',
      'วันนี้ยังบันทึกอุณหภูมิไม่ครบ ' + missing.length + ' จุด',
      'การบันทึกไม่ครบเป็นประเด็นที่ถูกหักคะแนนตอนตรวจประเมินคลังวัคซีนบ่อยที่สุด ' +
      'ที่ค้างคือ ' + missing.map(p => p.name + ' (' + p.missingSessions.join('/') + ')').join(', '),
      'สแกน QR ที่ติดไว้หน้าตู้แล้วบันทึกให้ครบก่อนเลิกงาน'));
  } else if (tempToday.length) {
    out.push(insight(INSIGHT_LEVEL.GOOD, 'fa-temperature-half',
      'บันทึกอุณหภูมิครบทุกจุดแล้ววันนี้',
      'ทำแบบนี้ต่อเนื่องทุกวัน รายงานความครบถ้วนรายเดือนจะผ่านเกณฑ์สบาย ๆ', ''));
  }

  /* ---- ซ) ยังไม่มีข้อมูลพอ ---- */
  if (!u.months.length) {
    out.push(insight(INSIGHT_LEVEL.INFO, 'fa-seedling',
      'ระบบยังไม่มีประวัติการจ่ายยา จึงวิเคราะห์อัตราการใช้ไม่ได้',
      'ข้อค้นพบเรื่องของค้างนิ่ง ของเสี่ยงขาด และการใช้ทันก่อนหมดอายุ ต้องอาศัยยอดจ่ายรายเดือน',
      'ลงยอดใช้ย้อนหลังที่ บันทึกรับ-จ่าย → เบิกจ่ายหลายรายการ โดยย้อนวันที่เป็นสิ้นเดือนนั้น'));
  }

  out.sort((a, b) => INSIGHT_RANK[a.level] - INSIGHT_RANK[b.level]);
  return {
    generatedAt: fmtStamp(nowBkk()),
    monthLabel: monthLabel(thisMonth),
    orgName: cfg.orgName,
    stockValue, lotCount: lots.length, itemCount: items.length, dataMonths: u.months.length,
    insights: out,
    counts: {
      crit: out.filter(i => i.level === INSIGHT_LEVEL.CRIT).length,
      warn: out.filter(i => i.level === INSIGHT_LEVEL.WARN).length,
      info: out.filter(i => i.level === INSIGHT_LEVEL.INFO).length,
      good: out.filter(i => i.level === INSIGHT_LEVEL.GOOD).length
    }
  };
}

/* ---------------- 1.1) ยาที่ใช้แทนกันได้ (R8.53) ----------------
 * ยาใกล้หมดอายุที่ใช้ไม่ทัน มักไม่ได้แปลว่าไม่มีคนต้องใช้ แต่เพราะห้องตรวจเคยชินกับอีกตัวในกลุ่มเดียวกัน
 * จึงหา "รายการในคลังที่ใช้แทนกันได้และมีการจ่ายอยู่" — ถ้าเปลี่ยนมาจ่ายตัวที่ใกล้หมดอายุแทนชั่วคราว
 * ของจะระบายออกทันโดยไม่ต้องส่งคืน
 *
 * ความรู้ใช้แทนมีสองชั้น
 *   1) ตัวยาเดียวกัน ต่างความแรง/รูปแบบ (เช่น Paracetamol 325 ↔ 500 mg) — หาจากชื่อสามัญคำแรก
 *   2) กลุ่มยาที่ใช้แทนกันได้ตามข้อบ่งใช้หลักในหน่วยบริการปฐมภูมิ (ตารางด้านล่าง)
 *      + กลุ่มที่ผู้ใช้กำหนดเองในตั้งค่าระบบ "กลุ่มยาทดแทน (กำหนดเอง)"
 * ทุกข้อเสนอต้องให้แพทย์/พยาบาลเวชปฏิบัติ/เภสัชกรพิจารณาก่อนเปลี่ยน — ระบบแค่ชี้ว่าเปลี่ยนตรงไหนแล้วระบายของได้
 * จับคู่เฉพาะรายการที่ใช้ทางเดียวกัน (กิน · ทาภายนอก · ตา/หู · ฉีด · พ่นสูด) เท่านั้น
 */
export const SUBST_CLASSES = [
  { name: 'ยาแก้ปวดลดไข้', kw: ['paracetamol', 'acetaminophen', 'พาราเซตามอล', 'ยาจันทน์ลีลา', 'ยาเขียวหอม'],
    note: 'ยาสมุนไพรจันทน์ลีลา/เขียวหอมใช้แทนพาราเซตามอลได้ในไข้ตัวร้อนทั่วไป (เขียวหอมเหมาะกับไข้มีผื่น เช่น หัด อีสุกอีใส)' },
  { name: 'ยาแก้ปวดลดอักเสบ (NSAIDs)', routes: ["oral"], kw: ['ibuprofen', 'diclofenac', 'naproxen', 'piroxicam', 'mefenamic', 'meloxicam', 'indomethacin', 'etoricoxib', 'celecoxib', 'ไอบูโพรเฟน', 'ไดโคลฟีแนค'],
    note: 'ใช้แทนกันได้ในอาการปวด/อักเสบกล้ามเนื้อ ข้อ ปวดประจำเดือน · ห้ามใช้หลายตัวพร้อมกัน · ระวังผู้ป่วยโรคไต แผลในกระเพาะ ตั้งครรภ์ไตรมาส 3' },
  { name: 'ยาแก้ปวดประจำเดือน', routes: ["oral"], kw: ['mefenamic', 'ยาประสะไพล', 'ibuprofen', 'naproxen'],
    note: 'ยาประสะไพล (สมุนไพร) ใช้แทนได้ในปวดประจำเดือน/ประจำเดือนไม่สม่ำเสมอ · ห้ามในหญิงตั้งครรภ์' },
  { name: 'ยาทาแก้ปวดกล้ามเนื้อ', routes: ["ext"], kw: ['diclofenac', 'piroxicam', 'methyl salicylate', 'analgesic', 'counterirritant', 'ไพล', 'น้ำมันไพล', 'ยาหม่อง', 'บาล์ม', 'balm'],
    note: 'ครีม/น้ำมันไพลเป็นยาสมุนไพรในบัญชียาหลัก ใช้แทนยาทาแก้ปวดได้ในปวดเคล็ดขัดยอก · ห้ามทาบนแผลเปิด' },
  { name: 'ยาคลายกล้ามเนื้อ', kw: ['orphenadrine', 'tolperisone', 'methocarbamol', 'eperisone', 'chlorzoxazone', 'norgesic'],
    note: 'ใช้แทนกันได้ในกล้ามเนื้อเกร็ง/ปวดหลัง · ระวังง่วงในผู้ขับขี่และผู้สูงอายุ' },
  { name: 'ยาแก้แพ้ (ต้านฮิสตามีน)', kw: ['chlorpheniramine', 'cpm', 'hydroxyzine', 'brompheniramine', 'diphenhydramine', 'cetirizine', 'loratadine', 'fexofenadine', 'desloratadine', 'levocetirizine', 'คลอร์เฟนิรามีน'],
    note: 'CPM/Hydroxyzine ทำให้ง่วง (Hydroxyzine เด่นเรื่องแก้คัน) · Cetirizine/Loratadine ง่วงน้อย ใช้แทนได้ในแพ้อากาศ ผื่นลมพิษ · แจ้งผู้ป่วยถ้าเปลี่ยนจากตัวไม่ง่วงเป็นตัวง่วง' },
  { name: 'ยาละลาย/ขับเสมหะ', kw: ['bromhexine', 'ambroxol', 'carbocysteine', 'acetylcysteine', 'guaifenesin', 'glyceryl guaiacolate', 'ggc'],
    note: 'ใช้แทนกันได้ในไอมีเสมหะ · รูปแบบน้ำ ↔ เม็ด ต้องปรับขนาดตามอายุ/น้ำหนัก' },
  { name: 'ยาบรรเทาอาการไอ', kw: ['dextromethorphan', 'brown mixture', 'm. tussis', 'mist tussis', 'glycyrrhiza', 'มะขามป้อม', 'มะแว้ง', 'ยาแก้ไอ'],
    note: 'ยาแก้ไอมะขามป้อม/ประสะมะแว้ง (สมุนไพร) ใช้แทนได้ในไอ ระคายคอ · Dextromethorphan เหมาะกับไอแห้ง' },
  { name: 'ยาลดกรด/ท้องอืด อาหารไม่ย่อย', kw: ['antacid', 'aluminium hydroxide', 'aluminum hydroxide', 'alum milk', 'simethicone', 'sodamint', 'sodium bicarbonate', 'carminative', 'ขมิ้นชัน', 'ยาธาตุ', 'ยาขับลม', 'ประสะกานพลู'],
    note: 'ขมิ้นชัน/ยาธาตุอบเชย/ประสะกานพลู (สมุนไพร) ใช้แทนได้ในท้องอืด อาหารไม่ย่อย · ยาลดกรดจับยาอื่น ควรเว้นห่าง 1–2 ชม.' },
  { name: 'ยาลดการหลั่งกรด', kw: ['omeprazole', 'lansoprazole', 'pantoprazole', 'esomeprazole', 'rabeprazole', 'famotidine', 'ranitidine', 'cimetidine'],
    note: 'PPI ใช้แทนกันได้ (Omeprazole 20 ≈ Lansoprazole 30 ≈ Pantoprazole 40 mg) · H2 blocker อ่อนกว่า PPI' },
  { name: 'ยาแก้คลื่นไส้อาเจียน', kw: ['domperidone', 'metoclopramide', 'dimenhydrinate'],
    note: 'ใช้แทนกันได้ในคลื่นไส้อาเจียนทั่วไป · Metoclopramide ระวังอาการข้างเคียงทางระบบประสาทในเด็ก/ผู้สูงอายุ' },
  { name: 'ยาแก้เวียนศีรษะ', kw: ['betahistine', 'cinnarizine', 'flunarizine', 'dimenhydrinate'],
    note: 'ใช้แทนกันได้ในเวียนศีรษะบ้านหมุน · Cinnarizine/Flunarizine ทำให้ง่วง' },
  { name: 'ยาแก้ปวดเกร็งท้อง', kw: ['hyoscine', 'buscopan', 'butylscopolamine', 'dicyclomine', 'drotaverine'],
    note: 'ใช้แทนกันได้ในปวดบิดเกร็งท้อง · ระวังต้อหินมุมปิด ต่อมลูกหมากโต' },
  { name: 'ยาระบาย', kw: ['bisacodyl', 'senna', 'sennoside', 'มะขามแขก', 'lactulose', 'milk of magnesia', 'm.o.m', 'ispaghula', 'psyllium'],
    note: 'มะขามแขก (สมุนไพร) ใช้แทน Senna/Bisacodyl ได้ในท้องผูกครั้งคราว · ไม่ควรใช้ต่อเนื่องนาน' },
  { name: 'ยาแก้ท้องเสีย (ไม่ใช่ ORS)', kw: ['activated charcoal', 'carbon', 'smectite', 'smecta', 'ยาเหลืองปิดสมุทร', 'ยาธาตุบรรจบ'],
    note: 'ยาเหลืองปิดสมุทร/ธาตุบรรจบ (สมุนไพร) ใช้แทนได้ในท้องเสียไม่รุนแรง · ORS ยังเป็นหลักเสมอ' },
  { name: 'ผงเกลือแร่ (ORS)', kw: ['ors', 'oral rehydration', 'ผงเกลือแร่', 'โออาร์เอส'],
    note: 'ORS ต่างยี่ห้อ/ต่างขนาดซองใช้แทนกันได้ ผสมน้ำตามปริมาณที่ระบุบนซองนั้น' },
  { name: 'ยาริดสีดวงทวาร', kw: ['เพชรสังฆาต', 'diosmin', 'hesperidin', 'daflon'],
    note: 'เพชรสังฆาต (สมุนไพร) ใช้แทนได้ในริดสีดวงทวารระยะแรก' },
  { name: 'ยาลดความดันกลุ่ม CCB', kw: ['amlodipine', 'nifedipine', 'felodipine', 'manidipine', 'lercanidipine'],
    note: 'ยาโรคเรื้อรัง — แพทย์ต้องสั่งเปลี่ยน ทำได้ตอนต่อยารอบนัด (Amlodipine 5 ≈ Felodipine 5 ≈ Nifedipine SR 30 mg) · ติดตามความดันหลังเปลี่ยน' },
  { name: 'ยาลดความดันกลุ่ม ACEI', kw: ['enalapril', 'captopril', 'lisinopril', 'ramipril', 'perindopril'],
    note: 'ยาโรคเรื้อรัง — แพทย์ต้องสั่งเปลี่ยน (Enalapril 10 ≈ Lisinopril 10 ≈ Ramipril 2.5 mg) · ห้ามในหญิงตั้งครรภ์' },
  { name: 'ยาลดความดันกลุ่ม ARB', kw: ['losartan', 'valsartan', 'irbesartan', 'telmisartan', 'candesartan'],
    note: 'ยาโรคเรื้อรัง — แพทย์ต้องสั่งเปลี่ยน (Losartan 50 ≈ Valsartan 80 ≈ Irbesartan 150 mg) · ห้ามในหญิงตั้งครรภ์' },
  { name: 'ยากลุ่ม Beta blocker', kw: ['atenolol', 'propranolol', 'metoprolol', 'bisoprolol', 'carvedilol'],
    note: 'ยาโรคเรื้อรัง — แพทย์ต้องสั่งเปลี่ยน · Propranolol ไม่จำเพาะหัวใจ ห้ามในหอบหืด · ห้ามหยุดยาทันที' },
  { name: 'ยาขับปัสสาวะกลุ่ม Thiazide', kw: ['hydrochlorothiazide', 'hctz', 'chlorthalidone', 'indapamide'],
    note: 'ยาโรคเรื้อรัง — แพทย์ต้องสั่งเปลี่ยน · ติดตามโพแทสเซียม' },
  { name: 'ยาลดไขมัน (Statin)', kw: ['simvastatin', 'atorvastatin', 'rosuvastatin', 'pravastatin', 'lovastatin'],
    note: 'ยาโรคเรื้อรัง — แพทย์ต้องสั่งเปลี่ยน (Simvastatin 20 ≈ Atorvastatin 10 ≈ Rosuvastatin 5 mg โดยประมาณ)' },
  { name: 'ยาเบาหวานกลุ่ม Sulfonylurea', kw: ['glipizide', 'glibenclamide', 'gliclazide', 'glimepiride'],
    note: 'ยาโรคเรื้อรัง — แพทย์ต้องสั่งเปลี่ยน · Glibenclamide เสี่ยงน้ำตาลต่ำในผู้สูงอายุ · ติดตามน้ำตาลหลังเปลี่ยน' },
  { name: 'ยาเสริมธาตุเหล็ก', kw: ['ferrous', 'iron', 'triferdine', 'obimin', 'ธาตุเหล็ก', 'เฟอรัส'],
    note: 'Ferrous sulfate/fumarate ใช้แทนกันได้ · หญิงตั้งครรภ์ใช้ยาเม็ดเสริมไอโอดีน เหล็ก และกรดโฟลิก (Triferdine) ตามแนวทาง' },
  { name: 'วิตามินบี/วิตามินรวม', kw: ['vitamin b', 'vit b', 'b-co', 'bco', 'b complex', 'b1-6-12', 'b 1-6-12', 'thiamine', 'neurobion', 'multivitamin', 'mtv'],
    note: 'ใช้แทนกันได้ในการเสริมวิตามินทั่วไป · ชาปลายมือปลายเท้าใช้ B1-6-12' },
  { name: 'แคลเซียม', kw: ['calcium carbonate', 'calcium', 'caltrate', 'แคลเซียม'],
    note: 'แคลเซียมต่างยี่ห้อ/ขนาดใช้แทนกันได้ ปรับจำนวนเม็ดให้ได้ปริมาณแคลเซียมเท่าเดิม' },
  { name: 'ยาถ่ายพยาธิ', kw: ['albendazole', 'mebendazole'],
    note: 'ใช้แทนกันได้ในพยาธิลำไส้ทั่วไป (Albendazole 400 mg ครั้งเดียว ≈ Mebendazole 100 mg วันละ 2 ครั้ง 3 วัน) · ห้ามในหญิงตั้งครรภ์ไตรมาสแรก' },
  { name: 'ยาทาสเตียรอยด์', routes: ["ext"], kw: ['triamcinolone', 'ta cream', 'betamethasone', 'hydrocortisone', 'clobetasol', 'mometasone', 'fluocinolone', 'desonide'],
    note: 'ใช้แทนเฉพาะความแรงใกล้กัน: Hydrocortisone (อ่อน) · TA 0.02% (ปานกลาง) · TA 0.1%/Betamethasone (แรง) · Clobetasol (แรงมาก) · ใบหน้า/เด็กใช้ตัวอ่อน' },
  { name: 'ยาทาฆ่าเชื้อรา', routes: ["ext"], kw: ['clotrimazole', 'miconazole', 'ketoconazole', 'terbinafine', 'tolnaftate', 'whitfield', 'ทองพันชั่ง'],
    note: 'ใช้แทนกันได้ในกลาก เกลื้อน ฮ่องกงฟุต · Whitfield ระคายเคืองมากกว่า ไม่ใช้บริเวณซอกพับ' },
  { name: 'ยาทาแก้ผื่นคัน', routes: ["ext"], kw: ['calamine', 'คาลาไมน์', 'พญายอ', 'เสลดพังพอน'],
    note: 'ครีม/โลชั่นพญายอ (สมุนไพร) ใช้แทนได้ในผื่นคัน แมลงกัดต่อย เริม งูสวัด' },
  { name: 'ยาทาแผลไฟไหม้', routes: ["ext"], kw: ['silver sulfadiazine', 'ssd', 'ว่านหางจระเข้', 'aloe'],
    note: 'เจลว่านหางจระเข้ใช้แทนได้ในแผลไฟไหม้/น้ำร้อนลวกระดับตื้น · แผลกว้างหรือลึกใช้ Silver sulfadiazine' },
  { name: 'น้ำยาฆ่าเชื้อแผล', routes: ["ext"], kw: ['povidone', 'betadine', 'chlorhexidine', 'hibitane', 'hibiscrub'],
    note: 'ใช้แทนกันได้ในการทำความสะอาดฆ่าเชื้อผิว/แผล · ระวังผู้แพ้ไอโอดีน' },
  { name: 'ยาหยอด/ป้ายตาฆ่าเชื้อ', routes: ["eent"], kw: ['chloramphenicol', 'tetracycline', 'gentamicin', 'ofloxacin', 'tobramycin'],
    note: 'ใช้แทนกันได้ในตาแดงจากแบคทีเรีย · ยาป้ายเหมาะก่อนนอน ยาหยอดใช้กลางวัน' },
  { name: 'น้ำตาเทียม', routes: ["eent"], kw: ['artificial tear', 'hypromellose', 'tears', 'น้ำตาเทียม'],
    note: 'ใช้แทนกันได้ในตาแห้ง' },
  { name: 'ยาขยายหลอดลม', kw: ['salbutamol', 'ventolin', 'terbutaline', 'berodual', 'fenoterol'],
    note: 'ใช้แทนกันได้ในหอบเฉียบพลัน · ยาพ่น ↔ ยาพ่นเท่านั้น ยากิน ↔ ยากินเท่านั้น' },
  { name: 'ยาเม็ดคุมกำเนิด (ฮอร์โมนรวม)', routes: ["oral"], kw: ['คุมกำเนิด', 'levonorgestrel', 'ethinyl', 'desogestrel', 'gestodene', 'norgestrel', 'anna', 'microgynon', 'nordette'],
    ex: /ฉุกเฉิน|postinor|madonna|0\.75|1\.5 ?mg|ฉีด|depo|medroxy/i,
    note: 'ฮอร์โมนรวมขนาดต่ำต่างยี่ห้อใช้แทนกันได้ แนะนำให้เริ่มแผงใหม่ต่อเนื่องจากแผงเดิม · ไม่ใช้แทนยาคุมฉุกเฉิน' },
  { name: 'ยาปฏิชีวนะ', routes: ["oral","inj"], noSwap: true,
    kw: ['amoxicillin', 'dicloxacillin', 'cloxacillin', 'penicillin', 'erythromycin', 'roxithromycin', 'azithromycin', 'clarithromycin', 'doxycycline', 'norfloxacin', 'ciprofloxacin', 'ofloxacin', 'co-trimoxazole', 'cotrimoxazole', 'bactrim', 'cephalexin', 'cefalexin', 'metronidazole', 'tetracycline'],
    note: 'ยาปฏิชีวนะใช้แทนข้ามตัวยาไม่ได้ ขึ้นกับเชื้อและข้อบ่งใช้ — ใช้แทนได้เฉพาะตัวยาเดียวกันต่างความแรง/รูปแบบ หรือให้แพทย์พิจารณาเป็นรายกรณี' },
];

/** ทางที่ใช้ยา — จับคู่แทนกันได้เฉพาะทางเดียวกัน */
function substRoute_(it) {
  const s = (txt_(it.name) + ' ' + txt_(it.category)).toLowerCase();
  if (/inhal|mdi|evohaler|accuhaler|turbuhaler|nebul|พ่นสูด|ยาพ่น/.test(s)) return 'inh';
  if (/eye|ear|หยอดตา|ป้ายตา|หยอดหู|eent|ophth/.test(s)) return 'eent';
  if (/inj|ฉีด|vial|amp\b|ampoule/.test(s)) return 'inj';
  if (/cream|ointment|oint\b|gel\b|lotion|balm|ครีม|ขี้ผึ้ง|เจล|โลชั่น|ยาหม่อง|บาล์ม|น้ำมันไพล|ภายนอก|ทาภายนอก|povidone|betadine|chlorhexidine|hibi|whitfield|calamine|คาลาไมน์|ssd\b|silver sulf/.test(s)) return 'ext';
  return 'oral';
}

function substHas_(name, kw) {
  const n = ' ' + txt_(name).toLowerCase() + ' ';
  const k = kw.toLowerCase();
  if (/[฀-๿]/.test(k)) return n.indexOf(k) > -1;
  const esc = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp('[^a-z]' + esc + (k.length <= 4 ? '(?![a-z])' : ''), 'i').test(n);
}

/** ชื่อสามัญคำแรก — ตัวยาเดียวกันต่างความแรง */
function substGeneric_(name) {
  const n = txt_(name).toLowerCase();
  const m = n.match(/[a-z]{4,}/);
  if (m) return m[0];
  const t = n.split(/\s+/)[0];
  return t && t.length >= 3 ? t : '';
}
function substCombo_(name) { return /\+|\/|compound|\bco-|ผสม/i.test(txt_(name)); }
function substMg_(name) { const m = txt_(name).match(/(\d+(?:\.\d+)?)\s*mg/i); return m ? Number(m[1]) : 0; }

/** กลุ่มที่ผู้ใช้กำหนดเอง — ตั้งค่า "กลุ่มยาทดแทน (กำหนดเอง)" รูปแบบ  ชื่อกลุ่ม: คำ1, คำ2; กลุ่ม2: คำ3, คำ4 */
export function substCustom_(rawSetting) {
  const raw = txt_(rawSetting);
  if (!raw) return [];
  return raw.split(/[;\n]+/).map(seg => {
    const p = seg.split(':');
    if (p.length < 2) return null;
    const kw = p.slice(1).join(':').split(',').map(s => txt_(s)).filter(Boolean);
    return kw.length >= 2 ? { name: txt_(p[0]) || 'กลุ่มที่กำหนดเอง', kw: kw, custom: true,
      note: 'กลุ่มที่หน่วยงานกำหนดเองในตั้งค่าระบบ' } : null;
  }).filter(Boolean);
}

/**
 * รายการในคลังที่ใช้แทนรายการ target ได้
 * ctx = { items, stock: itemId → คงเหลือ Lot ที่ยังไม่หมดอายุ, usage: itemId → {perMonth}, near: itemId → true, classes }
 */
export function findSubstitutes_(target, ctx) {
  const route = substRoute_(target);
  const gen = substGeneric_(target.name), combo = substCombo_(target.name);
  const tClasses = ctx.classes.filter(c => (!c.routes || c.routes.indexOf(route) > -1) &&
    (!c.ex || !c.ex.test(target.name)) && c.kw.some(k => substHas_(target.name, k)));
  const noSwap = tClasses.some(c => c.noSwap);
  const out = [];
  ctx.items.forEach(it => {
    if (it.itemId === target.itemId || it.status !== 'ใช้งาน') return;
    if (substRoute_(it) !== route) return;
    const perMonth = (ctx.usage[it.itemId] || {}).perMonth || 0;
    const stock = ctx.stock[it.itemId] || 0;
    if (perMonth <= 0 && stock <= 0) return;
    let kind = '', cls = null;
    if (gen && substGeneric_(it.name) === gen && substCombo_(it.name) === combo) kind = 'same';
    else if (!noSwap) {
      cls = tClasses.find(c => !c.noSwap && (!c.ex || !c.ex.test(it.name)) && c.kw.some(k => substHas_(it.name, k)));
      if (cls) kind = cls.custom ? 'custom' : 'class';
    }
    if (!kind) return;
    /* ตัวยาเดียวกันต่างความแรง: 1 หน่วยของตัวแทน = กี่หน่วยของตัวที่ต้องระบาย (เทียบ mg) */
    const ta = substMg_(target.name), ca = substMg_(it.name);
    let factor = null;
    if (txt_(it.baseUnit) === txt_(target.baseUnit)) {
      if (kind === 'same') factor = ta > 0 && ca > 0 ? ca / ta : 1;
      else factor = 1;
    }
    out.push({
      itemId: it.itemId, name: it.name, category: it.category, baseUnit: it.baseUnit,
      stock: round2_(stock), perMonth: round2_(perMonth), kind: kind,
      reason: kind === 'same' ? 'ตัวยาเดียวกัน ต่างความแรง/ขนาด' : cls.name,
      note: kind === 'same' ? (ta && ca && ta !== ca ? 'ปรับจำนวนตามความแรง (' + ca + ' mg ↔ ' + ta + ' mg)' : 'ใช้แทนกันได้โดยตรง') : cls.note,
      factor: factor, factorApprox: kind !== 'same',
      alsoNear: !!ctx.near[it.itemId]
    });
  });
  out.sort((a, b) => (a.kind === 'same' ? 0 : 1) - (b.kind === 'same' ? 0 : 1) || b.perMonth - a.perMonth);
  return {
    list: out.slice(0, 6),
    classNames: tClasses.map(c => c.name),
    classNote: tClasses.length ? tClasses[0].note : '',
    noSwap: noSwap
  };
}
