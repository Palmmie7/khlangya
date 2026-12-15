/* ย้ายข้อมูลจากโปรแกรมคลังยารุ่นก่อน (ก่อนระบบ GAS) — พอร์ตจาก Legacy.gs
 * ยึดทะเบียนส่วนกลางที่นำเข้าไว้แล้วเป็นหลัก: รายการเดิมจับคู่กับทะเบียนอัตโนมัติ แล้วรับหน่วย ขนาดบรรจุ หมวดจากส่วนกลาง
 * รายการที่ไม่มีคู่ (เช่น วัคซีน) สร้างเป็นรายการใหม่ · ทั้งหมดเขียนในชุดคำสั่งเดียว (สำเร็จทั้งชุดหรือไม่สำเร็จเลย) */

import { AppError, insertRowsStmt, nowBkk, num, txt } from '../lib/util.js';
import { OUT_TYPE, POINT_TYPE, SESSIONS, STORE_META } from '../lib/constants.js';
import { isoDate, parseDate, round2 } from '../lib/dates.js';
import { editLogStmt, setting, touchStmts } from '../lib/settings.js';
import { assertRole } from './guard.js';
import { getItems, ITEM_COLS, itemPrefix, itemRow } from './items.js';
import { matchAgainstRegistry } from './match.js';
import { formSet } from '../report/match.js';
import { getPoints, getRecorders, savePointInternal, valueStatus } from './temperature.js';
import { IN_COLS, OUT_COLS } from './stock.js';

const LEGACY_BATCH_IN = 'LEGACY-IN';
const LEGACY_BATCH_OUT = 'LEGACY-OUT';

/** หมวดเดิม 6 หมวด → หมวดใหม่ (ใช้เมื่อไม่มีคู่ในส่วนกลาง) */
function mapLegacyCategory(oldCat, unitText, name) {
  const c = txt(oldCat);
  if (c === 'วัคซีน') return 'วัคซีน';
  if (c === 'ยาสมุนไพร') return 'สมุนไพร';
  if (c === 'วัสดุทั่วไป' || c === 'วัสดุวิทยาศาสตร์การแพทย์') return 'วัสดุ';
  const f = formSet(name, unitText);
  if (f.indexOf('inj') > -1) return 'ยาฉีด';
  if (f.indexOf('eye') > -1) return 'ยา EENT';
  if (f.indexOf('topical') > -1) return 'ยาภายนอก';
  if (f.indexOf('liquid') > -1) return 'ยาน้ำ';
  return 'ยาเม็ด';
}

/** หน่วยเดิมที่มีขนาดในวงเล็บ เช่น "กล่อง(100)" → หน่วยส่วนกลาง กล่อง · 100 · หน่วยย่อย เม็ด */
function parseLegacyUnit(unitText) {
  const s = txt(unitText);
  const out = { packUnit: s || 'หน่วย', packSize: 1, baseUnit: s || 'หน่วย', hasPackSize: false };
  if (!s) return out;
  const m = s.match(/^(.+?)\s*\(\s*([\d,.]+)\s*\)\s*$/);
  if (m) {
    const unit = txt(m[1]);
    const size = num(String(m[2]).replace(/,/g, ''));
    out.packUnit = unit;
    out.packSize = size > 0 ? size : 1;
    out.baseUnit = /แผง|กล่อง|กระปุก|ขวด/.test(unit) ? 'เม็ด' : 'ชิ้น';
    out.hasPackSize = out.packSize > 1;
    return out;
  }
  if (s.toLowerCase() === 'dose') { out.packUnit = 'vial'; out.baseUnit = 'โดส'; }
  return out;
}

/** ตรวจไฟล์ก่อนนำเข้า — จับคู่กับทะเบียนส่วนกลางให้อัตโนมัติ · rows = [{ itemId, name, category, unitText, status }] */
export async function previewLegacyItems(c, rows) {
  const list = rows || [];
  const matches = await matchAgainstRegistry(c, list.map(r => ({ name: r.name, unitText: r.unitText })));
  return list.map((r, i) => {
    const u = parseLegacyUnit(r.unitText);
    const m = matches[i];
    const hit = m.best;
    const matched = m.level === 'auto' && hit;
    return {
      legacyId: txt(r.itemId), name: txt(r.name), oldCategory: txt(r.category), oldUnit: txt(r.unitText),
      legacyPackUnit: u.packUnit, legacyPackSize: u.packSize, legacyBaseUnit: u.baseUnit,
      matchLevel: m.level, matchScore: hit ? hit.score : 0,
      candidates: m.matches.map(x => ({
        itemId: x.itemId, name: x.name, sizeText: x.sizeText, score: x.score,
        category: x.category, packUnit: x.packUnit, packSize: x.packSize, baseUnit: x.baseUnit
      })),
      targetItemId: matched ? hit.itemId : '',
      targetName: matched ? hit.name : txt(r.name),
      sizeText: matched ? hit.sizeText : txt(r.unitText),
      category: matched ? hit.category : mapLegacyCategory(r.category, r.unitText, r.name),
      packUnit: matched ? hit.packUnit : u.packUnit,
      packSize: matched ? hit.packSize : u.packSize,
      baseUnit: matched ? hit.baseUnit : u.baseUnit,
      /* หน่วยเดิมมีขนาดในวงเล็บ → ยอดเดิมเป็นหน่วยนั้น · หน่วยเดี่ยว → ยอดเดิม = 1 หน่วยส่วนกลางของรายการใหม่ */
      qtyBasis: u.hasPackSize ? 'legacyPack' : 'newPack',
      sizeMismatch: !!(matched && u.hasPackSize && Math.abs(u.packSize - hit.packSize) > 0.001),
      include: txt(r.status) !== 'ยกเลิก'
    };
  });
}

/** ระบบมีข้อมูลอะไรอยู่แล้วบ้าง — ใช้เตือนก่อนนำเข้า */
export async function getLegacyImportState(c) {
  const r = await c.db.prepare(`SELECT
      (SELECT COUNT(*) FROM items WHERE store = ?1) AS items,
      (SELECT COUNT(*) FROM items WHERE store = ?1 AND (central_name <> '' OR COALESCE(central_seq, 0) <> 0)) AS centralLinked,
      (SELECT COUNT(*) FROM stock_in WHERE store = ?1) AS stockIn,
      (SELECT COUNT(*) FROM stock_out WHERE store = ?1) AS stockOut,
      (SELECT COUNT(*) FROM temp_points) AS points,
      (SELECT COUNT(*) FROM temp_logs) AS temps,
      (SELECT COUNT(*) FROM temp_recorders) AS recorders`).bind(c.store).first();
  return {
    items: num(r.items), centralLinked: num(r.centralLinked), stockIn: num(r.stockIn), stockOut: num(r.stockOut),
    points: num(r.points), temps: num(r.temps), recorders: num(r.recorders)
  };
}

function legacyToBase(qty, spec) {
  const n = num(qty);
  if (spec.qtyBasis === 'base') return round2(n);
  if (spec.qtyBasis === 'legacyPack') return round2(n * (num(spec.legacyPackSize) || 1));
  return round2(n * (num(spec.packSize) || 1));
}
function legacyTypedUnit(spec) {
  if (spec.qtyBasis === 'base') return txt(spec.baseUnit);
  if (spec.qtyBasis === 'legacyPack') return txt(spec.legacyPackUnit);
  return txt(spec.packUnit);
}

/** นำเข้าจริง — payload = { items:[ผลจาก preview], stockIn:[], stockOut:[], points:[], temps:[], recorders:[], fileName, force } */
export async function importLegacyData(c, payload) {
  const me = assertRole(c, ['Admin']);
  const p = payload || {};
  const state = await getLegacyImportState(c);
  if (!p.force && (state.stockIn > 0 || state.stockOut > 0)) {
    throw new AppError('ระบบมีบันทึกรับ-จ่ายอยู่แล้ว ' + (state.stockIn + state.stockOut) + ' แถว — ถ้าต้องการนำเข้าทับ ให้ติ๊กยืนยันในหน้านำเข้า');
  }
  const items = (p.items || []).filter(r => r.include !== false);
  if (!items.length) throw new AppError('ไม่มีรายการยาที่เลือกไว้สำหรับนำเข้า');

  /* ---- ตรวจความถูกต้องทั้งชุดก่อน ---- */
  const cats = (STORE_META[c.store] || {}).categories || [];
  const seen = {};
  items.forEach((r, i) => {
    const at = 'ทะเบียนยาแถวที่ ' + (i + 1) + ' (' + txt(r.name) + '): ';
    if (!txt(r.legacyId)) throw new AppError(at + 'ไม่มีรหัสรายการเดิม');
    if (seen[txt(r.legacyId)]) throw new AppError(at + 'รหัสเดิม ' + r.legacyId + ' ซ้ำในไฟล์');
    seen[txt(r.legacyId)] = true;
    if (!txt(r.targetName || r.name)) throw new AppError(at + 'ไม่มีชื่อรายการ');
    if (!cats.includes(txt(r.category))) throw new AppError(at + 'หมวดหมู่ไม่ถูกต้อง');
    if (num(r.packSize) <= 0) throw new AppError(at + 'จำนวนต่อหน่วยส่วนกลางต้องมากกว่า 0');
    if (!txt(r.baseUnit) || !txt(r.packUnit)) throw new AppError(at + 'ยังระบุหน่วยไม่ครบ');
  });
  const inRows = (p.stockIn || []).filter(r => txt(r.itemId) && num(r.qty) > 0);
  const outRows = (p.stockOut || []).filter(r => txt(r.itemId) && num(r.qty) > 0);
  const specOf = {};
  items.forEach(r => { specOf[txt(r.legacyId)] = r; });
  const missing = [...new Set(inRows.concat(outRows).map(r => txt(r.itemId)).filter(id => !specOf[id]))];
  if (missing.length) {
    throw new AppError('มีรายการรับ-จ่ายที่อ้างถึงรหัสเดิมที่ไม่ได้เลือกนำเข้า: ' + missing.slice(0, 8).join(', ') +
      (missing.length > 8 ? ' และอีก ' + (missing.length - 8) : ''));
  }

  const stamp = nowBkk();
  const summary = { linked: 0, created: 0, stockIn: 0, stockOut: 0, points: 0, temps: 0, recorders: 0 };

  /* ---- 1) ผูกรายการเดิมเข้ากับทะเบียนปัจจุบัน ---- */
  const existing = await getItems(c);
  const has = new Set(existing.map(i => i.itemId));
  const re = new RegExp('^' + itemPrefix(c) + '(\\d+)$');
  let maxNum = 0;
  existing.forEach(i => { const m = i.itemId.match(re); if (m) maxNum = Math.max(maxNum, parseInt(m[1], 10)); });
  const idMap = {}, nameOf = {};
  existing.forEach(i => { nameOf[i.itemId] = i.name; });
  const newItems = [];
  items.forEach(r => {
    const target = txt(r.targetItemId);
    if (target && has.has(target)) { idMap[txt(r.legacyId)] = target; summary.linked++; return; }
    maxNum++;
    const code = itemPrefix(c) + String(maxNum).padStart(3, '0');
    idMap[txt(r.legacyId)] = code;
    nameOf[code] = txt(r.targetName || r.name);
    newItems.push(itemRow(c, {
      code, name: txt(r.targetName || r.name), category: txt(r.category), sizeText: txt(r.sizeText),
      packUnit: txt(r.packUnit), packSize: num(r.packSize), baseUnit: txt(r.baseUnit),
      note: 'ย้ายจากระบบเดิม (' + txt(r.legacyId) + ')', by: me.name
    }));
    summary.created++;
  });

  const source = await setting(c, 'หน่วยงานต้นสังกัดที่เบิกยา', '');
  const dt = v => (parseDate(v) ? isoDate(v) : '');
  const noteOf = r => 'ย้ายจากระบบเดิม' + (txt(r.note) ? ' — ' + txt(r.note) : '');
  /* ---- 2) รับเข้า (ยอดยกมาตั้งต้น) ---- */
  const inVals = inRows.map(r => {
    const spec = specOf[txt(r.itemId)], code = idMap[txt(r.itemId)];
    return [c.store, dt(r.date), code, nameOf[code] || txt(spec.targetName), txt(r.lotNo), dt(r.expDate),
      legacyToBase(r.qty, spec), legacyTypedUnit(spec), num(r.qty), null, null, null,
      txt(r.source) || source, txt(r.docNo), 'ยอดยกมาตั้งต้น', noteOf(r), LEGACY_BATCH_IN, me.name, stamp, null, null, '', ''];
  });
  /* ---- 3) เบิกจ่าย ---- */
  const outVals = outRows.map(r => {
    const spec = specOf[txt(r.itemId)], code = idMap[txt(r.itemId)];
    return [c.store, dt(r.date), code, nameOf[code] || txt(spec.targetName), txt(r.lotNo), dt(r.expDate),
      legacyToBase(r.qty, spec), legacyTypedUnit(spec), num(r.qty), OUT_TYPE.USE, txt(r.dest) || 'ใช้ใน รพ.สต.', '',
      null, null, noteOf(r), LEGACY_BATCH_OUT, me.name, stamp];
  });
  summary.stockIn = inVals.length;
  summary.stockOut = outVals.length;

  /* ---- 6) ผู้บันทึกอุณหภูมิ (คำนวณก่อน เขียนในชุดเดียวกับรายการ) ---- */
  const recs = await getRecorders(c, true);
  const recNames = new Set(recs.map(r => r.name));
  let maxRec = 0;
  recs.forEach(r => { const m = r.recorderId.match(/^RC-(\d+)$/); if (m) maxRec = Math.max(maxRec, parseInt(m[1], 10)); });
  const newRecs = [];
  (p.recorders || []).forEach(r => {
    const name = txt(r.name);
    if (!name || recNames.has(name)) return;
    recNames.add(name);
    maxRec++;
    newRecs.push(['RC-' + String(maxRec).padStart(2, '0'), name, txt(r.position), '', '', 'ใช้งาน', 0, '', stamp, me.name]);
  });
  summary.recorders = newRecs.length;

  /* เขียนทะเบียน รับ-จ่าย ผู้บันทึก ชุดบันทึก และประวัติ ในชุดเดียว — ตัวกันยอดติดลบตรวจแถวจ่ายหลังแถวรับ */
  const batchStmt = (id, kind, n) => c.db.prepare(`INSERT INTO batches (store, batch_no, kind, txn_date, period, row_count, amount, recorded_by, recorded_at, status, note)
      VALUES (?, ?, ?, ?, '', ?, 0, ?, ?, 'ปกติ', 'ย้ายจากระบบเดิม — ย้อนกลับทั้งชุดได้ที่หน้าตั้งค่า')
      ON CONFLICT (store, batch_no) DO UPDATE SET row_count = batches.row_count + excluded.row_count, recorded_at = excluded.recorded_at`)
    .bind(c.store, id, kind, stamp.slice(0, 10), n, me.name, stamp);
  const stmts = [editLogStmt(c, { editor: me.name, kind: 'จุดย้อนกลับ', note: 'ก่อนย้ายข้อมูลจากระบบเดิม (ย้อนได้ด้วย D1 Time Travel ณ เวลานี้)' })];
  if (newItems.length) stmts.push(insertRowsStmt(c.db, 'items', ITEM_COLS, newItems));
  if (inVals.length) stmts.push(insertRowsStmt(c.db, 'stock_in', IN_COLS, inVals), batchStmt(LEGACY_BATCH_IN, 'รับเข้า', inVals.length));
  if (outVals.length) stmts.push(insertRowsStmt(c.db, 'stock_out', OUT_COLS, outVals), batchStmt(LEGACY_BATCH_OUT, 'เบิกจ่าย', outVals.length));
  if (newRecs.length) {
    stmts.push(insertRowsStmt(c.db, 'temp_recorders',
      ['recorder_code', 'name', 'position', 'pin_hash', 'pin_salt', 'status', 'record_count', 'last_record_at', 'created_at', 'created_by'], newRecs));
  }
  try {
    await c.db.batch([...stmts, ...touchStmts(c)]);
  } catch (e) {
    if (/STOCK_SHORT/.test(String(e.message))) throw new AppError('ข้อมูลเดิมมีการจ่ายเกินยอดรับของบาง Lot — ไม่ได้นำเข้า กรุณาตรวจไฟล์รับ-จ่ายเดิม');
    throw e;
  }

  /* ---- 4) จุดวัดอุณหภูมิ (สร้างทีละจุดผ่านตัวบันทึกจุดวัด) ---- */
  const nameToId = {};
  (await getPoints(c, true)).forEach(x => { nameToId[x.name] = x.pointId; });
  for (const pt of p.points || []) {
    const name = txt(pt.name);
    if (!name || nameToId[name]) continue;
    nameToId[name] = await savePointInternal(c, {
      type: txt(pt.type) === POINT_TYPE.ROOM ? POINT_TYPE.ROOM : POINT_TYPE.FRIDGE,
      name, location: txt(pt.location), m1Min: pt.m1Min, m1Max: pt.m1Max, use2: true, m2Min: pt.m2Min, m2Max: pt.m2Max,
      detail: 'ย้ายจากระบบเดิม'
    }, me.name);
    summary.points++;
  }

  /* ---- 5) บันทึกอุณหภูมิ + ประวัตินำเข้า ---- */
  const pointById = {};
  (await getPoints(c, true)).forEach(x => { pointById[x.pointId] = x; });
  const temps = [];
  (p.temps || []).forEach(t => {
    const pt = pointById[nameToId[txt(t.pointName)]];
    if (!pt || !parseDate(t.date)) return;
    const v1 = Number(t.v1);
    const v2 = (t.v2 === '' || t.v2 === null || t.v2 === undefined) ? null : Number(t.v2);
    const s1 = isFinite(v1) ? valueStatus(v1, pt.m1Min, pt.m1Max) : 'ไม่ระบุ';
    const s2 = (pt.use2 && v2 !== null && isFinite(v2)) ? valueStatus(v2, pt.m2Min, pt.m2Max) : '';
    const overall = (s1 === 'ปกติ' && (!pt.use2 || s2 === 'ปกติ' || s2 === '')) ? 'ปกติ' : 'ผิดเกณฑ์';
    temps.push([isoDate(t.date), txt(t.time), txt(t.session) || SESSIONS[0], pt.type, pt.pointId, pt.name, pt.location,
      pt.m1Label, isFinite(v1) ? v1 : null, pt.m1Unit, s1, pt.use2 ? pt.m2Label : '', v2, pt.use2 ? pt.m2Unit : '', s2,
      overall, txt(t.note), txt(t.by) || 'ย้ายจากระบบเดิม', 'นำเข้า', stamp]);
  });
  summary.temps = temps.length;
  const tail = [c.db.prepare(`INSERT INTO import_log (at, by_name, fiscal_year, file_name, added, updated, skipped, note) VALUES (?, ?, ?, ?, ?, ?, 0, ?)`)
    .bind(stamp, me.name, num(await setting(c, 'ปีงบประมาณปัจจุบัน', '')) || null, txt(p.fileName), summary.created, summary.linked,
      'ย้ายระบบเดิม: ผูกกับทะเบียนส่วนกลาง ' + summary.linked + ' รายการ, สร้างใหม่ ' + summary.created +
      ', รับเข้า ' + summary.stockIn + ', เบิกจ่าย ' + summary.stockOut + ', จุดวัด ' + summary.points +
      ', อุณหภูมิ ' + summary.temps + ', ผู้บันทึก ' + summary.recorders)];
  if (temps.length) {
    tail.unshift(insertRowsStmt(c.db, 'temp_logs', ['date', 'time', 'session', 'point_type', 'point_code', 'point_name', 'location',
      'v1_name', 'v1', 'v1_unit', 'v1_status', 'v2_name', 'v2', 'v2_unit', 'v2_status', 'status', 'note', 'recorded_by', 'channel', 'recorded_at'], temps));
  }
  await c.db.batch([...tail, ...touchStmts(c)]);

  return {
    summary,
    message: 'ย้ายข้อมูลเรียบร้อย — ผูกกับทะเบียนส่วนกลาง ' + summary.linked + ' รายการ, สร้างรายการใหม่ ' + summary.created + ' รายการ, ' +
      'รับเข้า ' + summary.stockIn + ' แถว, เบิกจ่าย ' + summary.stockOut + ' แถว, จุดวัด ' + summary.points + ' จุด, ' +
      'อุณหภูมิ ' + summary.temps + ' แถว, ผู้บันทึก ' + summary.recorders + ' คน'
  };
}
