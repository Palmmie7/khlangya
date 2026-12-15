/* ตัวคำนวณ Stock Card — ฟังก์ชันล้วน ไม่แตะฐานข้อมูล ใช้ได้ทั้งในเบราว์เซอร์และใน Node
 *
 * รูปแบบรายงานหนัก (docs/แผนย้ายระบบ.md ข้อ 7):
 *   เซิร์ฟเวอร์ส่งข้อมูลดิบแบบย่อที่ SQLite ประกอบเป็น JSON ให้เอง (getStockCardData) — Worker แทบไม่ใช้ CPU
 *   เบราว์เซอร์เรียกฟังก์ชันนี้คำนวณ — ผลเหมือน getStockCard ของ Stock.gs ทุกช่อง (ทดสอบใน test/parity/stockcard.mjs)
 *
 * data = { items: [[รหัส, ชื่อ, หมวด, ขนาดบรรจุ, หน่วยใหญ่, หน่วยย่อย, ทุน/หน่วยใหญ่, ทุน/หน่วยย่อย, กลุ่มยา], ...],
 *          ins:   [[id, วันที่, รหัส, Lot, หมดอายุ, จำนวน, ประเภทรับ, รับจาก, เลขใบขอเบิก, หมายเหตุ, มูลค่า, ทุน/หน่วยย่อย, ขนาดต่อหน่วยที่รับ,
 *                   เลขชุด, ผู้บันทึก, บันทึกเมื่อ, แก้ไขล่าสุด, ผู้แก้ไข], ...],
 *          outs:  [[id, วันที่, รหัส, Lot, หมดอายุ, จำนวน, ประเภทจ่าย, จ่ายให้, เลขใบตัดจำหน่าย, หมายเหตุ, มูลค่า,
 *                   เลขชุด, ผู้บันทึก, บันทึกเมื่อ, แก้ไขล่าสุด, ผู้แก้ไข], ...] }
 * ลำดับคอลัมน์ต้องตรงกับ STOCKCARD_SQL ใน src/api/stock.js */

import { num, txt } from '../lib/util.js';
import { fmtDate, fmtStamp, normGroup, parseDate, round2, round6, catIn, GROUP_DEFAULT } from '../lib/dates.js';

export const OPEN_TYPE = 'ยกมาจากปีงบก่อน';

/** แถวทะเบียนแบบย่อ → รายการ (ค่าตั้งต้นเหมือน rowToItem_) */
function itemOf(r) {
  return {
    itemId: txt(r[0]), name: txt(r[1]), category: txt(r[2]),
    packSize: num(r[3]) || 1, packUnit: txt(r[4]) || 'หน่วย', baseUnit: txt(r[5]) || 'หน่วย',
    costPack: num(r[6]), costBase: num(r[7]), group: normGroup(r[8])
  };
}

/** เลขวันจาก 'ปปปป-ดด-วว' โดยตรง (ไม่ต้องจัดรูปแบบแล้วอ่านกลับ) */
const dayT = iso => { const d = parseDate(iso); return d ? d.t : 0; };

export function computeStockCard(data, filter) {
  const f = filter || {};
  const items = {};
  (data.items || []).forEach(r => { const it = itemOf(r); if (it.itemId) items[it.itemId] = it; });
  const from = parseDate(f.from);
  const to = parseDate(f.to);
  const cat = txt(f.category);
  const grp = txt(f.group);
  const itemId = txt(f.itemId);

  const byId = (a, b) => a[0] - b[0];
  const moves = [];
  (data.ins || []).slice().sort(byId).forEach(r => {
    const inType = txt(r[6]);
    moves.push({
      src: 'IN', row: r[0],
      date: fmtDate(r[1]), itemId: txt(r[2]), lotNo: txt(r[3]), expDate: fmtDate(r[4]),
      inQty: num(r[5]), outQty: 0, kind: inType === OPEN_TYPE ? 'ยกมา' : 'รับเข้า', detail: inType,
      party: txt(r[7]), docNo: txt(r[8]), note: txt(r[9]),
      value: num(r[10]), costBase: num(r[11]), packSz: num(r[12]), batchId: txt(r[13]), by: txt(r[14]),
      savedAt: fmtStamp(r[15]), editedAt: fmtStamp(r[16]), editedBy: txt(r[17]),
      _t: dayT(r[1])
    });
  });
  (data.outs || []).slice().sort(byId).forEach(r => {
    moves.push({
      src: 'OUT', row: r[0],
      date: fmtDate(r[1]), itemId: txt(r[2]), lotNo: txt(r[3]), expDate: fmtDate(r[4]),
      inQty: 0, outQty: num(r[5]), kind: 'เบิกจ่าย', detail: txt(r[6]),
      party: txt(r[7]), docNo: txt(r[8]), note: txt(r[9]),
      value: num(r[10]), batchId: txt(r[11]), by: txt(r[12]),
      savedAt: fmtStamp(r[13]), editedAt: fmtStamp(r[14]), editedBy: txt(r[15]),
      _t: dayT(r[1])
    });
  });

  /* ลำดับเวลา: วันที่ → รับก่อนจ่าย (วันเดียวกัน) → ลำดับที่บันทึก · แถวไม่มีวันที่ถือว่าเกิดก่อนทุกแถว */
  const inScope = m => {
    const item = items[m.itemId];
    if (!item) return false;
    if (itemId && m.itemId !== itemId) return false;
    if (!catIn(cat, item.category)) return false;
    if (grp && grp !== 'ALL' && item.group !== grp) return false;
    return true;
  };
  const fromT = from ? from.t : 0;
  const endT = to ? to.t + 86399000 : 0;
  const scope = moves.filter(inScope).sort((a, b) =>
    (a._t - b._t) || (a.src === b.src ? 0 : a.src === 'IN' ? -1 : 1) || (a.row - b.row));
  const before = m => from && m._t < fromT;
  const inRange = m => !before(m) && !(to && m._t > endT);

  /* มูลค่า (R8.52): ราคาทุนต่อหน่วยย่อยของ Lot = ถัวเฉลี่ยจากทุกครั้งที่รับ · ไม่มีราคาใช้ราคาในทะเบียน
   * มูลค่ารายการ = มูลค่าคงเหลือ Lot หลังรายการ − ก่อนรายการ ⇒ ยกมา + รับ − จ่าย = คงเหลือ ตรงทุกสตางค์ */
  const lotCostSum = {}, lotCostQty = {};
  moves.forEach(m => {
    if (m.src !== 'IN' || !(m.inQty > 0)) return;
    const cc = m.costBase > 0 ? m.costBase : (m.value > 0 ? m.value / m.inQty : 0);
    if (!(cc > 0)) return;
    const k = m.itemId + '|' + m.lotNo;
    lotCostSum[k] = (lotCostSum[k] || 0) + m.inQty * cc;
    lotCostQty[k] = (lotCostQty[k] || 0) + m.inQty;
  });
  const costSrc = {};
  const unitCost = (lotKey, id) => {
    if (lotCostQty[lotKey] > 0) { costSrc[lotKey] = 'lot'; return lotCostSum[lotKey] / lotCostQty[lotKey]; }
    const it = items[id];
    const cc = it ? (it.costBase > 0 ? it.costBase : it.costPack > 0 ? it.costPack / (it.packSize || 1) : 0) : 0;
    costSrc[lotKey] = cc > 0 ? 'item' : 'none';
    return cc;
  };

  const lotPack = {}, lotExp = {};
  moves.forEach(m => {
    if (m.src !== 'IN') return;
    const k = m.itemId + '|' + m.lotNo;
    if (m.packSz > 0) lotPack[k] = m.packSz;
    if (m.expDate) lotExp[k] = m.expDate;
  });

  const qItem = {}, qLot = {}, vItem = {}, vLot = {}, lotsOf = {};
  const openItem = {}, openLot = {}, openVal = {}, openLotVal = {}, openLots = {};
  scope.forEach(m => {
    const k = m.itemId + '|' + m.lotNo;
    const cc = unitCost(k, m.itemId);
    const q0 = qLot[k] || 0, q1 = round2(q0 + m.inQty - m.outQty);
    const v0 = vLot[k] || 0, v1 = round2(q1 * cc);
    qLot[k] = q1; vLot[k] = v1;
    if (!(m.packSz > 0)) m.packSz = lotPack[k] || (items[m.itemId].packSize || 1);
    /* ลำดับ Lot ใช้ Object.keys เหมือนระบบเดิม (Lot ที่เป็นตัวเลขล้วนขึ้นก่อน) — ผลต้องเหมือนกันทุกช่อง */
    const lo = lotsOf[m.itemId] || (lotsOf[m.itemId] = {});
    lo[m.lotNo] = 1;
    m.lotsAfter = Object.keys(lo).map(x => {
      const kk = m.itemId + '|' + x;
      return { lotNo: x, qty: qLot[kk] || 0, value: vLot[kk] || 0, expDate: lotExp[kk] || '' };
    }).filter(l => Math.abs(l.qty) > 0.0001);
    qItem[m.itemId] = round2((qItem[m.itemId] || 0) + m.inQty - m.outQty);
    vItem[m.itemId] = round2((vItem[m.itemId] || 0) + v1 - v0);
    m.unitCost = round6(cc);
    m.costSrc = costSrc[k];
    m.moveValue = round2(m.inQty > 0 ? v1 - v0 : v0 - v1);
    m.recordedValue = m.value;
    m.valueDiff = m.value > 0 ? round2(m.value - m.moveValue) : 0;
    m.lotBalance = q1;
    m.lotBalanceValue = v1;
    m.balance = qItem[m.itemId];
    m.balanceValue = vItem[m.itemId];
    if (before(m)) {
      openItem[m.itemId] = qItem[m.itemId]; openVal[m.itemId] = vItem[m.itemId];
      openLot[k] = q1; openLotVal[k] = v1;
      openLots[m.itemId] = m.lotsAfter;
    }
  });

  const filtered = scope.filter(inRange);
  filtered.forEach(m => {
    const item = items[m.itemId];
    const size = item.packSize || 1;
    const lotKey = m.itemId + '|' + m.lotNo;
    const pk = v => round2(num(v) / size);
    delete m._t;

    m.name = item.name;
    m.category = item.category;
    m.group = item.group || GROUP_DEFAULT;
    m.baseUnit = item.baseUnit;
    m.packUnit = item.packUnit;
    m.packSize = size;

    m.balancePack = pk(m.balance);
    m.lotBalancePack = pk(m.lotBalance);

    m.openItem = round2(openItem[m.itemId] || 0);
    m.openItemPack = pk(m.openItem);
    m.openItemValue = round2(openVal[m.itemId] || 0);
    m.openLot = round2(openLot[lotKey] || 0);
    m.openLotPack = pk(m.openLot);
    m.openLotValue = round2(openLotVal[lotKey] || 0);
    m.openLots = openLots[m.itemId] || [];

    m.itemRemainNow = round2(qItem[m.itemId] || 0);
    m.itemRemainNowPack = pk(m.itemRemainNow);
    m.itemValueNow = round2(vItem[m.itemId] || 0);
    m.lotRemainNow = round2(qLot[lotKey] || 0);
    m.lotRemainNowPack = pk(m.lotRemainNow);

    m.inPack = pk(m.inQty);
    m.outPack = pk(m.outQty);
    m.dateText = fmtDate(m.date);
  });

  /* ===== ยอดยกมาของ Lot ที่ไม่มีความเคลื่อนไหวในช่วง (R8.68) =====
   * เดิม Lot ที่มีของเหลือก่อนวันเริ่มช่วง แต่ไม่มีรับ-จ่ายในช่วง ไม่ขึ้นใน Stock Card เลย
   * (เช่น เลือกปีงบนี้ ยาที่ยกมาแต่ยังไม่ได้จ่ายหายไปทั้งรายการ) จึงเพิ่มแถว "ยกมา" Lot ละ 1 แถว ณ วันเริ่มช่วง
   * แถวนี้ไม่ใช่ความเคลื่อนไหว (openOnly · รับ/จ่าย 0) หน้าเว็บใช้แสดงยอดยกมาเท่านั้น และอยู่ก่อนแถวจริงทั้งหมด */
  const opening = [];
  if (from) {
    const moved = {};
    filtered.forEach(m => { moved[m.itemId + '|' + m.lotNo] = 1; });
    const fromText = fmtDate(txt(f.from));
    Object.keys(openLot).forEach(k => {
      if (moved[k] || Math.abs(openLot[k]) < 0.0001) return;
      const cut = k.indexOf('|'), id = k.slice(0, cut), lotNo = k.slice(cut + 1);
      const item = items[id];
      const size = item.packSize || 1;
      const pk = v => round2(num(v) / size);
      const oi = round2(openItem[id] || 0), ol = round2(openLot[k]);
      opening.push({
        src: 'OPEN', row: 0, openOnly: true, date: fromText, itemId: id, lotNo: lotNo, expDate: lotExp[k] || '',
        inQty: 0, outQty: 0, kind: 'ยกมา', detail: 'ยอดยกมา', party: 'ยอดคงเหลือก่อนวันเริ่มช่วง', docNo: '', note: '',
        value: 0, costBase: 0, packSz: lotPack[k] || size, batchId: '', by: '', savedAt: '', editedAt: '', editedBy: '',
        lotsAfter: openLots[id] || [], unitCost: round6(unitCost(k, id)), costSrc: costSrc[k],
        moveValue: 0, recordedValue: 0, valueDiff: 0,
        lotBalance: ol, lotBalanceValue: round2(openLotVal[k] || 0), balance: oi, balanceValue: round2(openVal[id] || 0),
        name: item.name, category: item.category, group: item.group || GROUP_DEFAULT,
        baseUnit: item.baseUnit, packUnit: item.packUnit, packSize: size,
        balancePack: pk(oi), lotBalancePack: pk(ol),
        openItem: oi, openItemPack: pk(oi), openItemValue: round2(openVal[id] || 0),
        openLot: ol, openLotPack: pk(ol), openLotValue: round2(openLotVal[k] || 0), openLots: openLots[id] || [],
        itemRemainNow: round2(qItem[id] || 0), itemRemainNowPack: pk(qItem[id] || 0), itemValueNow: round2(vItem[id] || 0),
        lotRemainNow: round2(qLot[k] || 0), lotRemainNowPack: pk(qLot[k] || 0),
        inPack: 0, outPack: 0, dateText: fromText
      });
    });
  }

  return opening.concat(filtered);
}
