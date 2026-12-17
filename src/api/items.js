/* ทะเบียนรายการ บัญชีส่วนกลาง และบัญชีพัสดุ — พอร์ตจาก Items.gs
 * เขียนหลายแถวด้วยคำสั่งเดียว (insertRowsStmt / UPDATE … FROM json_each) เพราะแผนฟรีจำกัด 50 คำสั่งต่อคำขอ */

import { AppError, insertRowsStmt, nowBkk, num, STORE_DEFAULT, txt } from '../lib/util.js';
import { STORE_META } from '../lib/constants.js';
import { DRUG_GROUPS, GROUP_DEFAULT, fmtDate, fmtStamp, fiscalYearOf, normGroup, parseDate, round2, todayIso } from '../lib/dates.js';
import { setting, touchStmts } from '../lib/settings.js';
import { assertRole } from './guard.js';
import {
  cleanAliases, guessTrackLot, mapCentralGroup, matchScore, MATCH_AUTO, MATCH_SUGGEST,
  parseSizeText, parseSupplyUnit, tightName
} from '../report/match.js';

export const OPEN_TYPE = 'ยกมาจากปีงบก่อน';
const storeMeta = c => STORE_META[c.store] || STORE_META[STORE_DEFAULT];
export const itemPrefix = c => storeMeta(c).itemPrefix + '-';

/* ============ อ่านทะเบียน ============ */

export function rowToItem(r) {
  return {
    itemId: txt(r.code),
    name: txt(r.name),
    category: txt(r.category),
    sizeText: txt(r.pack_size),
    packUnit: txt(r.pack_unit) || 'หน่วย',
    packSize: num(r.pack_qty) || 1,
    baseUnit: txt(r.base_unit) || 'หน่วย',
    centralSeq: num(r.central_seq),
    centralName: txt(r.central_name),
    costPack: num(r.cost_pack),
    costBase: num(r.cost_base),
    lastInAt: fmtStamp(r.last_in_date),
    status: txt(r.status) || 'ใช้งาน',
    note: txt(r.note),
    centralPrice: num(r.central_price),
    centralRate: num(r.central_rate),
    centralPriceRound: txt(r.central_ref),
    aliases: txt(r.aliases),
    group: normGroup(r.drug_group),
    trackLot: txt(r.track_lot) !== 'ไม่'
  };
}

/** รายการของคลังที่เปิดอยู่ เรียงตามลำดับในทะเบียน — จำไว้ตลอดคำขอ */
export async function getItems(c) {
  if (!c._items) {
    const { results } = await c.db.prepare('SELECT * FROM items WHERE store = ? ORDER BY id').bind(c.store).all();
    c._items = results.map(rowToItem).filter(i => i.itemId);
  }
  return c._items;
}

export async function getActiveItems(c) {
  return (await getItems(c)).filter(i => i.status === 'ใช้งาน');
}

export async function itemMap(c) {
  const map = {};
  (await getItems(c)).forEach(i => { map[i.itemId] = i; });
  return map;
}

/** เลขรหัสสูงสุดของคลัง (ITEM-123 → 123) — ใช้ออกรหัสใหม่ */
function maxItemNum(c, items) {
  const re = new RegExp('^' + itemPrefix(c) + '(\\d+)$');
  let max = 0;
  items.forEach(i => { const m = i.itemId.match(re); if (m) max = Math.max(max, parseInt(m[1], 10)); });
  return max;
}
export const newCode = (c, n) => itemPrefix(c) + String(n).padStart(3, '0');

/** แถวรายการใหม่สำหรับ insertRowsStmt — คอลัมน์เรียงตาม ITEM_COLS */
export const ITEM_COLS = ['store', 'code', 'name', 'category', 'pack_size', 'pack_unit', 'pack_qty', 'base_unit', 'central_seq', 'central_name',
  'status', 'note', 'updated_at', 'updated_by', 'aliases', 'drug_group', 'track_lot'];
export function itemRow(c, f) {
  return [c.store, f.code, f.name, f.category, f.sizeText || '', f.packUnit, f.packSize, f.baseUnit, f.centralSeq || null, f.centralName || '',
    f.status || 'ใช้งาน', f.note || '', nowBkk(), f.by, f.aliases || '', f.group || '', f.track || ''];
}

/** ยอดคงเหลือรวมต่อรายการ (แทนการรวมจาก getLotReport) */
async function remainByItem(c, ids) {
  const filter = ids ? 'AND item_code IN (SELECT value FROM json_each(?2))' : '';
  const st = c.db.prepare(`SELECT item_code, ROUND(SUM(q), 2) AS remain FROM (
      SELECT item_code, qty_base AS q FROM stock_in WHERE store = ?1 ${filter}
      UNION ALL SELECT item_code, -qty_base FROM stock_out WHERE store = ?1 ${filter}) GROUP BY item_code`);
  const { results } = await (ids ? st.bind(c.store, JSON.stringify(ids)) : st.bind(c.store)).all();
  return Object.fromEntries(results.map(r => [r.item_code, r.remain]));
}

/** รหัสรายการที่มี Lot คงเหลือ > 0 (ใช้ตรวจทะเบียน) */
export async function stockedItemIds(c) {
  const { results } = await c.db.prepare(`SELECT DISTINCT item_code FROM (
      SELECT item_code, lot_no, SUM(q) AS bal FROM (
        SELECT item_code, lot_no, qty_base AS q FROM stock_in WHERE store = ?1
        UNION ALL SELECT item_code, lot_no, -qty_base FROM stock_out WHERE store = ?1) GROUP BY 1, 2)
    WHERE ROUND(bal, 2) > 0`).bind(c.store).all();
  return results.map(r => r.item_code);
}

/* ============ ราคาทุนล่าสุด ============ */

/** คำสั่งอัปเดตราคาทุนล่าสุดในทะเบียนจากบันทึกรับเข้าครั้งหลังสุด (แทน refreshItemCost_/refreshItemCosts_)
 *  ไม่นับยอดยกมา · วันเดียวกันใช้แถวที่บันทึกทีหลัง */
export function refreshItemCostsStmt(c, ids) {
  const list = [...new Set((ids || []).map(txt).filter(Boolean))];
  if (!list.length) return null;
  /* SQL ล้วน — ใส่ไว้ท้ายชุดคำสั่งเดียวกับการเพิ่มแถวรับเข้าได้ (เห็นแถวที่เพิ่งเพิ่มในชุดเดียวกัน) */
  /* cost_pack ในทะเบียน = ราคาต่อหน่วยใหญ่ "ตามทะเบียน" เสมอ (CF-0.2.13) — รอบที่รับเป็นหน่วยอื่น (เช่น รพ. จ่ายเป็นเม็ด)
   * แปลงด้วย ราคาที่กรอก ÷ จำนวนต่อหน่วยของรอบนั้น × จำนวนต่อหน่วยในทะเบียน
   * ไม่ใช้ cost_base เพราะข้อมูลที่ย้ายจากระบบเดิมปัดไว้ 2 ตำแหน่ง (0.165 → 0.17 ทำให้กล่อง 1,000 เม็ดเพี้ยนเป็น 170) */
  return c.db.prepare(`UPDATE items SET cost_pack = COALESCE(CASE
        WHEN b.unit_qty > 0 AND ABS(b.unit_qty - COALESCE(NULLIF(items.pack_qty, 0), 1)) >= 0.001
          THEN ROUND(b.cost_pack / b.unit_qty * COALESCE(NULLIF(items.pack_qty, 0), 1), 2)
        ELSE b.cost_pack END, 0),
    cost_base = b.cost_base, last_in_date = b.date
    FROM (SELECT item_code, cost_pack, cost_base, unit_qty, date,
                 ROW_NUMBER() OVER (PARTITION BY item_code ORDER BY date DESC, id DESC) AS rn
            FROM stock_in
           WHERE store = ?1 AND item_code IN (SELECT value FROM json_each(?2)) AND cost_base > 0 AND in_type <> ?3 AND date <> '') AS b
    WHERE b.rn = 1 AND items.store = ?1 AND items.code = b.item_code`).bind(c.store, JSON.stringify(list), OPEN_TYPE);
}

/** ราคาและขนาดบรรจุครั้งก่อน — เติมให้ตอนรับเข้า: รับจริงครั้งล่าสุด → ราคาบัญชีส่วนกลาง (แทน getLastCosts) */
export async function getLastCosts(c, itemIds) {
  const want = {};
  (itemIds || []).forEach(id => { if (txt(id)) want[txt(id)] = null; });
  const ids = Object.keys(want);
  if (ids.length) {
    const { results } = await c.db.prepare(`SELECT item_code, date, cost_pack, cost_base, unit_entered, unit_qty, pay_doc_no FROM stock_in
        WHERE store = ? AND item_code IN (SELECT value FROM json_each(?)) AND cost_pack > 0 ORDER BY id`).bind(c.store, JSON.stringify(ids)).all();
    results.forEach(r => {
      const d = parseDate(r.date);
      if (!d) return;
      const cur = want[r.item_code];
      if (!cur || d.t >= cur.time) {
        want[r.item_code] = {
          time: d.t, costPack: num(r.cost_pack), costBase: num(r.cost_base), date: fmtDate(r.date),
          packUnit: txt(r.unit_entered), packSize: num(r.unit_qty) > 0 ? num(r.unit_qty) : 0, issueNo: txt(r.pay_doc_no)
        };
      }
    });
  }
  const items = await itemMap(c);
  const out = {};
  ids.forEach(id => {
    const v = want[id], item = items[id];
    if (v) {
      out[id] = {
        costPack: v.costPack, costBase: v.costBase, date: v.date,
        packUnit: v.packUnit || (item ? item.packUnit : ''), packSize: v.packSize || (item ? item.packSize : 1),
        issueNo: v.issueNo, source: 'รับจริงครั้งล่าสุด', sourceShort: 'รับล่าสุด ' + v.date
      };
    } else if (item && item.centralPrice > 0) {
      out[id] = {
        costPack: item.centralPrice, costBase: 0, date: '', packUnit: item.packUnit, packSize: item.packSize, issueNo: '',
        source: 'บัญชีส่วนกลาง', sourceShort: 'บัญชีส่วนกลาง' + (item.centralPriceRound ? ' ' + item.centralPriceRound : '')
      };
    } else out[id] = null;
  });
  return out;
}

/* ============ เพิ่ม/แก้ไข/ลบรายการ ============ */

export async function saveItem(c, form) {
  const me = assertRole(c, ['Editor', 'Admin']);
  const f = form || {};
  const name = txt(f.name), category = txt(f.category);
  const packSize = num(f.packSize) || 1;
  if (!name) throw new AppError('กรุณาระบุชื่อรายการ');
  if (!storeMeta(c).categories.includes(category)) throw new AppError('กรุณาเลือกหมวดหมู่ให้ถูกต้อง');
  if (packSize <= 0) throw new AppError('จำนวนต่อหน่วยส่วนกลางต้องมากกว่า 0');
  if (!txt(f.baseUnit)) throw new AppError('กรุณาระบุหน่วยนับย่อย');
  if (!txt(f.packUnit)) throw new AppError('กรุณาระบุหน่วยส่วนกลาง');

  const items = await getItems(c);
  let itemId = txt(f.itemId);
  const exists = itemId && items.some(i => i.itemId === itemId);
  const dup = items.find(i => tightName(i.name) === tightName(name) && i.itemId !== itemId);
  if (dup) throw new AppError('มีรายการชื่อนี้อยู่แล้ว (' + dup.itemId + ')');

  const aliases = cleanAliases(f.aliases);
  const group = normGroup(f.group);
  const track = f.trackLot === false || txt(f.trackLot) === 'ไม่' ? 'ไม่' : 'ใช่';

  if (exists) {
    const stmts = [c.db.prepare(`UPDATE items SET name = ?, category = ?, pack_size = ?, pack_unit = ?, pack_qty = ?, base_unit = ?,
        central_seq = ?, central_name = ?, status = ?, note = ?, updated_at = ?, updated_by = ?, aliases = ?, drug_group = ?, track_lot = ?
        WHERE store = ? AND code = ?`).bind(name, category, txt(f.sizeText), txt(f.packUnit), packSize, txt(f.baseUnit),
      num(f.centralSeq) || null, txt(f.centralName), txt(f.status) || 'ใช้งาน', txt(f.note), nowBkk(), me.name, aliases, group, track,
      c.store, itemId)];
    const cost = refreshItemCostsStmt(c, [itemId]);
    if (cost) stmts.push(cost);
    await c.db.batch([...stmts, ...touchStmts(c)]);
    return 'แก้ไข ' + name + ' เรียบร้อย';
  }

  /* รหัสใหม่ — ระบบเดิมนับจากรหัสลงท้ายตัวเลขที่ขึ้นต้นด้วยคำนำหน้าของคลัง · ชนกับอีกเครื่องก็ลองรหัสถัดไป */
  const re = /-(\d+)$/;
  let max = 0;
  items.forEach(i => { const m = i.itemId.match(re); if (m && i.itemId.indexOf(itemPrefix(c)) === 0) max = Math.max(max, parseInt(m[1], 10)); });
  for (let attempt = 0; attempt < 3; attempt++) {
    itemId = newCode(c, max + 1 + attempt);
    try {
      await c.db.batch([
        insertRowsStmt(c.db, 'items', ITEM_COLS, [itemRow(c, {
          code: itemId, name, category, sizeText: txt(f.sizeText), packUnit: txt(f.packUnit), packSize, baseUnit: txt(f.baseUnit),
          centralSeq: num(f.centralSeq), centralName: txt(f.centralName), status: txt(f.status), note: txt(f.note), by: me.name,
          aliases, group, track
        })]),
        ...touchStmts(c)
      ]);
      return 'เพิ่ม ' + name + ' เรียบร้อย (' + itemId + ')';
    } catch (e) { if (!/UNIQUE/i.test(String(e.message))) throw e; }
  }
  throw new AppError('มีการเพิ่มรายการพร้อมกันหลายครั้ง กรุณาลองใหม่');
}

/** เพิ่มชื่อพ้อง (ปุ่มลัด "ค้นหาไม่เจอ → เพิ่มคำนี้เป็นชื่อพ้อง") */
export async function addItemAlias(c, itemId, alias) {
  const me = assertRole(c, ['Editor', 'Admin']);
  const word = txt(alias);
  if (!word) throw new AppError('กรุณาระบุชื่อพ้องที่ต้องการเพิ่ม');
  if (word.length > 60) throw new AppError('ชื่อพ้องยาวเกินไป');
  const row = await c.db.prepare('SELECT name, aliases FROM items WHERE store = ? AND code = ?').bind(c.store, txt(itemId)).first();
  if (!row) throw new AppError('ไม่พบรายการที่เลือก');
  const cur = txt(row.aliases), name = txt(row.name);
  if (cur.split(/[,;|]/).some(s => txt(s).toLowerCase() === word.toLowerCase())) {
    return { message: '"' + word + '" เป็นชื่อพ้องของ ' + name + ' อยู่แล้ว', name };
  }
  await c.db.batch([
    c.db.prepare('UPDATE items SET aliases = ?, updated_at = ?, updated_by = ? WHERE store = ? AND code = ?')
      .bind(cleanAliases(cur + ', ' + word), nowBkk(), me.name, c.store, txt(itemId)),
    ...touchStmts(c)
  ]);
  return { message: 'เพิ่ม "' + word + '" เป็นชื่อพ้องของ ' + name + ' แล้ว', name };
}

export async function deleteItem(c, itemId) {
  assertRole(c, ['Admin']);
  const id = txt(itemId);
  const used = await c.db.prepare(`SELECT EXISTS (SELECT 1 FROM stock_in WHERE store = ?1 AND item_code = ?2)
      OR EXISTS (SELECT 1 FROM stock_out WHERE store = ?1 AND item_code = ?2) AS used`).bind(c.store, id).first();
  if (used.used) throw new AppError('รายการนี้มีประวัติรับ-จ่ายแล้ว ลบไม่ได้ — ให้เปลี่ยนสถานะเป็น "ยกเลิก" แทน');
  const r = await c.db.prepare('DELETE FROM items WHERE store = ? AND code = ?').bind(c.store, id).run();
  if (!r.meta.changes) throw new AppError('ไม่พบรายการ');
  await c.db.batch(touchStmts(c));
  return 'ลบรายการเรียบร้อย';
}

/* ============ หน่วยยาเม็ด → กล่อง ============ */

const TABLET_UNITS = ['เม็ด', 'แคปซูล', 'tab', 'tab.', 'cap', 'tablet', 'capsule'];
const isTabletUnit = u => TABLET_UNITS.includes(txt(u).toLowerCase()) || TABLET_UNITS.includes(txt(u));

export async function normalizeTabletPackUnit(c, ignoredUsername, dryRun) {
  const me = assertRole(c, ['Admin']);
  const targets = (await getItems(c)).filter(i => {
    if (txt(i.packUnit) === 'กล่อง') return false;
    if (isTabletUnit(i.packUnit)) return true;
    return isTabletUnit(i.baseUnit) && i.packSize > 1;
  });
  const preview = targets.map(i => ({
    itemId: i.itemId, name: i.name, category: i.category, from: i.packUnit, to: 'กล่อง', packSize: i.packSize, baseUnit: i.baseUnit,
    sizeText: i.sizeText, needSize: isTabletUnit(i.packUnit) && i.packSize <= 1
  }));
  if (dryRun === true) return { count: preview.length, rows: preview.slice(0, 300) };
  if (!preview.length) return { count: 0, rows: [], message: 'ไม่มีรายการที่ต้องแก้ — ยาเม็ดทั้งหมดใช้หน่วย "กล่อง" อยู่แล้ว' };
  await c.db.batch([
    c.db.prepare(`UPDATE items SET pack_unit = 'กล่อง', updated_at = ?, updated_by = ?
        WHERE store = ? AND code IN (SELECT value FROM json_each(?))`).bind(nowBkk(), me.name, c.store, JSON.stringify(preview.map(p => p.itemId))),
    ...touchStmts(c)
  ]);
  return {
    count: preview.length, rows: preview.slice(0, 300),
    message: 'เปลี่ยนหน่วยส่วนกลางเป็น "กล่อง" แล้ว ' + preview.length + ' รายการ — จำนวนต่อกล่องและยอดคงเหลือไม่เปลี่ยน เปลี่ยนเฉพาะคำเรียกหน่วย'
  };
}

/* ============ นำเข้ารายการจากไฟล์ส่วนกลาง ============ */

function nameIndex(items) {
  const byName = {};
  items.forEach(i => {
    byName[tightName(i.name)] = i;
    if (i.centralName) byName[tightName(i.centralName)] = i;
  });
  return byName;
}

export async function previewCentralImport(c, rows) {
  const byName = nameIndex(await getItems(c));
  return (rows || []).map(r => {
    const name = txt(r.name);
    const size = parseSizeText(r.size);
    const match = byName[tightName(name)] || null;
    return {
      seq: num(r.seq), centralName: name, name: match ? match.name : name, sizeText: txt(r.size), centralGroup: txt(r.group),
      category: match ? match.category : mapCentralGroup(r.group),
      packSize: match ? match.packSize : size.packSize, packUnit: match ? match.packUnit : size.packUnit, baseUnit: match ? match.baseUnit : size.baseUnit,
      needReview: size.needReview, matchedId: match ? match.itemId : '', status: match ? 'มีอยู่แล้ว' : 'รายการใหม่', include: true
    };
  });
}

/** คำสั่งเขียนประวัตินำเข้า */
const importLogStmt = (c, by, fy, fileName, added, updated, skipped, note) => c.db.prepare(
  'INSERT INTO import_log (at, by_name, fiscal_year, file_name, added, updated, skipped, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
).bind(nowBkk(), by, num(fy) || null, txt(fileName), added, updated, skipped, note);

const CATALOG_COLS = ['store', 'fiscal_year', 'seq', 'name', 'size', 'category', 'matched_code', 'match_status', 'imported_at'];

export async function commitCentralImport(c, payload) {
  const me = assertRole(c, ['Editor', 'Admin']);
  const p = payload || {};
  const fiscalYear = txt(p.fiscalYear) || await setting(c, 'ปีงบประมาณปัจจุบัน', String(fiscalYearOf(todayIso())));
  const rows = (p.rows || []).filter(r => r.include !== false);
  if (!rows.length) throw new AppError('ไม่มีรายการที่เลือกไว้สำหรับนำเข้า');
  if (rows.length > 1000) throw new AppError('นำเข้าได้ครั้งละไม่เกิน 1,000 รายการ');
  const cats = storeMeta(c).categories;
  rows.forEach((r, i) => {
    const at = 'แถวที่ ' + (i + 1) + ' (' + txt(r.centralName) + '): ';
    if (!txt(r.name)) throw new AppError(at + 'ไม่มีชื่อรายการ');
    if (!cats.includes(txt(r.category))) throw new AppError(at + 'หมวดหมู่ไม่ถูกต้อง');
    if (num(r.packSize) <= 0) throw new AppError(at + 'จำนวนต่อหน่วยส่วนกลางต้องมากกว่า 0');
    if (!txt(r.baseUnit)) throw new AppError(at + 'ยังไม่ได้ระบุหน่วยนับย่อย');
    if (!txt(r.packUnit)) throw new AppError(at + 'ยังไม่ได้ระบุหน่วยส่วนกลาง');
  });

  const existing = await getItems(c);
  const byName = nameIndex(existing);
  let maxNum = maxItemNum(c, existing);
  const now = nowBkk();
  const updates = [], inserts = [], catalog = [];
  rows.forEach(r => {
    const match = txt(r.matchedId) ? existing.find(i => i.itemId === txt(r.matchedId)) : byName[tightName(r.name)];
    let itemId;
    if (match) {
      itemId = match.itemId;
      updates.push([itemId, txt(r.name), txt(r.category), txt(r.sizeText), txt(r.packUnit), num(r.packSize), txt(r.baseUnit), num(r.seq) || null, txt(r.centralName)]);
    } else {
      itemId = newCode(c, ++maxNum);
      inserts.push(itemRow(c, {
        code: itemId, name: txt(r.name), category: txt(r.category), sizeText: txt(r.sizeText), packUnit: txt(r.packUnit),
        packSize: num(r.packSize), baseUnit: txt(r.baseUnit), centralSeq: num(r.seq), centralName: txt(r.centralName), by: me.name
      }));
    }
    catalog.push([c.store, num(fiscalYear), num(r.seq) || null, txt(r.centralName), txt(r.sizeText), txt(r.centralGroup), itemId,
      match ? 'จับคู่กับรายการเดิม' : 'สร้างรายการใหม่', now]);
  });

  const stmts = [];
  if (updates.length) {
    stmts.push(c.db.prepare(`UPDATE items SET name = json_extract(j.value, '$[1]'), category = json_extract(j.value, '$[2]'),
        pack_size = json_extract(j.value, '$[3]'), pack_unit = json_extract(j.value, '$[4]'), pack_qty = json_extract(j.value, '$[5]'),
        base_unit = json_extract(j.value, '$[6]'), central_seq = json_extract(j.value, '$[7]'), central_name = json_extract(j.value, '$[8]'),
        updated_at = ?, updated_by = ?
      FROM json_each(?) AS j WHERE items.store = ? AND items.code = json_extract(j.value, '$[0]')`).bind(now, me.name, JSON.stringify(updates), c.store));
  }
  if (inserts.length) stmts.push(insertRowsStmt(c.db, 'items', ITEM_COLS, inserts));
  /* ล้างสารบัญของปีงบนั้นก่อน แล้วเขียนใหม่ทั้งชุด */
  stmts.push(c.db.prepare('DELETE FROM central_catalog WHERE store = ? AND fiscal_year = ?').bind(c.store, num(fiscalYear)));
  stmts.push(insertRowsStmt(c.db, 'central_catalog', CATALOG_COLS, catalog));
  stmts.push(importLogStmt(c, me.name, fiscalYear, p.fileName, inserts.length, updates.length, 0, 'นำเข้าจากไฟล์ใบเบิกส่วนกลาง'));
  try {
    await c.db.batch([...stmts, ...touchStmts(c)]);
  } catch (e) {
    if (/UNIQUE/i.test(String(e.message))) throw new AppError('มีการเพิ่มรายการพร้อมกันจากเครื่องอื่น — ไม่ได้บันทึกชุดนี้ กรุณานำเข้าอีกครั้ง');
    throw e;
  }
  return 'นำเข้าเรียบร้อย — เพิ่มใหม่ ' + inserts.length + ' รายการ อัปเดต ' + updates.length + ' รายการ';
}

/** สารบัญส่วนกลางของปีงบ เรียงตามลำดับในไฟล์ · คลังเวชภัณฑ์ใช้บัญชีพัสดุ (แทน getCentralCatalog) */
export async function getCentralCatalog(c, fiscalYear) {
  if (c.store !== STORE_DEFAULT) return supplyCatalogForReq(c);
  const year = txt(fiscalYear) || await setting(c, 'ปีงบประมาณปัจจุบัน', '');
  const { results } = await c.db.prepare('SELECT * FROM central_catalog WHERE store = ? AND fiscal_year = ? ORDER BY id')
    .bind(c.store, num(year)).all();
  return results.map(r => ({
    seq: num(r.seq), centralName: txt(r.name), sizeText: txt(r.size), group: txt(r.category), itemId: txt(r.matched_code), matchStatus: txt(r.match_status)
  })).sort((a, b) => a.seq - b.seq);
}

export async function getCentralYears(c) {
  const { results } = await c.db.prepare('SELECT DISTINCT fiscal_year AS y FROM central_catalog WHERE store = ?').bind(c.store).all();
  return results.map(r => String(r.y)).filter(Boolean).sort().reverse();
}

/* ============ สถานะ / กลุ่มยา ============ */

export async function setItemsStatus(c, ids, status) {
  const me = assertRole(c, ['Editor', 'Admin']);
  const list = (ids || []).map(txt).filter(Boolean);
  if (!list.length) throw new AppError('ยังไม่ได้เลือกรายการ');
  if (list.length > 500) throw new AppError('เปลี่ยนสถานะได้ครั้งละไม่เกิน 500 รายการ');
  const st = txt(status);
  if (!['ใช้งาน', 'ยกเลิก'].includes(st)) throw new AppError('สถานะไม่ถูกต้อง');

  const items = await itemMap(c);
  const remain = st === 'ยกเลิก' ? await remainByItem(c, list) : {};
  const change = [], blocked = [];
  list.forEach(id => {
    const it = items[id];
    if (!it || it.status === st) return;
    /* ยกเลิกรายการที่ยังมีของค้างคลังไม่ได้ จะทำให้ยอดหาย */
    if (st === 'ยกเลิก' && num(remain[id]) > 0) { blocked.push(it.name + ' (เหลือ ' + round2(remain[id]) + ')'); return; }
    change.push(id);
  });
  if (change.length) {
    await c.db.batch([
      c.db.prepare('UPDATE items SET status = ?, updated_at = ?, updated_by = ? WHERE store = ? AND code IN (SELECT value FROM json_each(?))')
        .bind(st, nowBkk(), me.name, c.store, JSON.stringify(change)),
      ...touchStmts(c)
    ]);
  } else await c.db.batch(touchStmts(c));
  let msg = 'เปลี่ยนสถานะเป็น "' + st + '" แล้ว ' + change.length + ' รายการ';
  if (blocked.length) msg += ' — ข้าม ' + blocked.length + ' รายการที่ยังมีของคงเหลือ: ' + blocked.slice(0, 5).join(', ') + (blocked.length > 5 ? ' และอื่นๆ' : '');
  return { message: msg, changed: change.length, blocked };
}

export async function setItemsGroup(c, ids, group) {
  const me = assertRole(c, ['Editor', 'Admin']);
  const list = (ids || []).map(txt).filter(Boolean);
  if (!list.length) throw new AppError('ยังไม่ได้เลือกรายการ');
  if (list.length > 800) throw new AppError('เปลี่ยนกลุ่มได้ครั้งละไม่เกิน 800 รายการ');
  const g = txt(group);
  if (!DRUG_GROUPS.includes(g)) throw new AppError('กลุ่มยาไม่ถูกต้อง');
  const items = await itemMap(c);
  const change = list.filter(id => items[id] && items[id].group !== g);
  if (change.length) {
    await c.db.batch([
      c.db.prepare('UPDATE items SET drug_group = ?, updated_at = ?, updated_by = ? WHERE store = ? AND code IN (SELECT value FROM json_each(?))')
        .bind(g, nowBkk(), me.name, c.store, JSON.stringify(change)),
      ...touchStmts(c)
    ]);
  }
  return 'เปลี่ยนเป็นกลุ่ม "' + g + '" แล้ว ' + change.length + ' รายการ';
}

/**
 * นำเข้ากลุ่มยาจากไฟล์ — rows = [{ name, group }] หรือ [{ itemId, group }] · dryRun คืนผลจับคู่ก่อน
 * แถวที่มีรหัสจับคู่ทันที · แถวที่มีแต่ชื่อใช้ตัวจับคู่ชื่อ (หนัก — หน้าเว็บรุ่นใหม่จับคู่ในเครื่องแล้วส่งรหัสมา)
 */
export async function importDrugGroups(c, rows, dryRun) {
  if (!dryRun) assertRole(c, ['Editor', 'Admin']);
  const src = (rows || []).filter(r => r && (txt(r.name) || txt(r.itemId)));
  if (!src.length) throw new AppError('ไม่พบข้อมูลในไฟล์');
  const items = await getItems(c);
  const byId = {};
  items.forEach(i => { byId[i.itemId] = i; });
  const matched = [], unmatched = [], ambiguous = [];
  src.forEach(r => {
    const g = normGroup(r.group);
    const id = txt(r.itemId);
    if (id && byId[id]) { matched.push({ itemId: id, name: byId[id].name, from: txt(r.name) || id, group: g, score: 100 }); return; }
    const name = txt(r.name);
    if (!name) { unmatched.push({ from: id || '(ว่าง)', group: g }); return; }
    let best = null, second = 0;
    items.forEach(it => {
      const sc = matchScore(name, txt(r.unit), it.name, it.packUnit);
      if (!best || sc > best.score) { second = best ? best.score : 0; best = { it, score: sc }; }
      else if (sc > second) second = sc;
    });
    if (best && best.score >= MATCH_AUTO) {
      if (best.score - second < 6) ambiguous.push({ from: name, group: g, guess: best.it.name, guessId: best.it.itemId, score: best.score });
      else matched.push({ itemId: best.it.itemId, name: best.it.name, from: name, group: g, score: best.score });
    } else if (best && best.score >= MATCH_SUGGEST) ambiguous.push({ from: name, group: g, guess: best.it.name, guessId: best.it.itemId, score: best.score });
    else unmatched.push({ from: name, group: g });
  });
  const summary = {
    matched: matched.length, ambiguous: ambiguous.length, unmatched: unmatched.length,
    chronic: matched.filter(m => m.group === 'NCDs').length,
    rows: matched.slice(0, 400), ambiguousRows: ambiguous.slice(0, 200), unmatchedRows: unmatched.slice(0, 200), dryRun: !!dryRun
  };
  if (dryRun) return summary;
  const change = matched.filter(m => byId[m.itemId] && byId[m.itemId].group !== m.group).map(m => [m.itemId, m.group]);
  if (change.length) {
    await c.db.batch([
      c.db.prepare(`UPDATE items SET drug_group = json_extract(j.value, '$[1]'), updated_at = ?
          FROM json_each(?) AS j WHERE items.store = ? AND items.code = json_extract(j.value, '$[0]')`).bind(nowBkk(), JSON.stringify(change), c.store),
      ...touchStmts(c)
    ]);
  }
  summary.changed = change.length;
  summary.message = 'นำเข้ากลุ่มยาแล้ว — ปรับ ' + change.length + ' รายการ' +
    (ambiguous.length ? ' (ต้องตรวจเอง ' + ambiguous.length + ')' : '') + (unmatched.length ? ' (จับคู่ไม่ได้ ' + unmatched.length + ')' : '');
  return summary;
}

/** จำนวนรายการ (ใช้งาน) ต่อกลุ่ม */
export async function getGroupCounts(c) {
  const out = { 'ทั่วไป': 0, 'NCDs': 0, ยังไม่จัด: 0 };
  const { results } = await c.db.prepare('SELECT status, drug_group FROM items WHERE store = ?').bind(c.store).all();
  results.forEach(r => {
    if (txt(r.status) && txt(r.status) !== 'ใช้งาน') return;
    if (!txt(r.drug_group)) out['ยังไม่จัด']++;
    out[normGroup(r.drug_group)]++;
  });
  return out;
}

/* ============ วัคซีนมาตรฐาน EPI ============ */

const EPI_VACCINES = [
  ['BCG (10 doses)', 10, 'เด็กแรกเกิดถึง 5 ปี / นักเรียน ป.1 เก็บตก'],
  ['HB (2 doses)', 2, 'เด็กแรกเกิดถึง 5 ปี / นักเรียน ป.1 เก็บตก'],
  ['DTP-HB-Hib (10 doses)', 10, 'เด็กแรกเกิดถึง 5 ปี'],
  ['DTP-HB-Hib (1 dose)', 1, 'เด็กแรกเกิดถึง 5 ปี'],
  ['OPV (20 doses)', 20, 'เด็กแรกเกิดถึง 5 ปี / นักเรียน ป.1 เก็บตก'],
  ['IPV (1 dose)', 1, 'เด็กแรกเกิดถึง 5 ปี / นักเรียน ป.1 เก็บตก'],
  ['MMR (1 dose)', 1, 'เด็กแรกเกิดถึง 5 ปี / นักเรียน ป.1 เก็บตก'],
  ['DTP (10 doses)', 10, 'เด็กแรกเกิดถึง 5 ปี'],
  ['JAJE (1 dose)', 1, 'เด็กแรกเกิดถึง 5 ปี'],
  ['LAJE เชื้อเป็น (1 dose)', 1, 'เด็กแรกเกิดถึง 5 ปี / นักเรียน ป.1 เก็บตก'],
  ['LE เชื้อตาย (1 dose)', 1, 'เด็กแรกเกิดถึง 5 ปี'],
  ['Rota (1 dose)', 1, 'เด็กแรกเกิดถึง 5 ปี'],
  ['dT (10 doses)', 10, 'นักเรียน ป.1 เก็บตก / ป.6 / หญิงตั้งครรภ์ / ผู้ใหญ่'],
  ['dT single dose (1 dose)', 1, 'คลินิกวัคซีนผู้ใหญ่'],
  ['HPV (1 dose)', 1, 'นักเรียนหญิง ป.5'],
  ['Influenza (1 dose)', 1, 'หญิงตั้งครรภ์ / กลุ่มเสี่ยง'],
  ['aP (1 dose)', 1, 'หญิงตั้งครรภ์'],
  ['MR (10 doses)', 10, 'นักศึกษาทางการแพทย์และสาธารณสุข'],
  ['HB บุคลากรทางการแพทย์ (1 dose)', 1, 'คลินิกวัคซีนผู้ใหญ่']
];

export async function previewEpiVaccines(c) {
  const byName = nameIndex(await getItems(c));
  return EPI_VACCINES.map((v, idx) => {
    const match = byName[tightName(v[0])];
    return {
      seq: 900 + idx, name: v[0], sizeText: v[1] + (v[1] === 1 ? ' dose' : ' doses'), packSize: v[1], packUnit: 'ขวด', baseUnit: 'โดส',
      target: v[2], exists: !!match, itemId: match ? match.itemId : '', include: !match
    };
  });
}

export async function addEpiVaccines(c, rows) {
  const me = assertRole(c, ['Editor', 'Admin']);
  const list = (rows || []).filter(r => r.include !== false && txt(r.name));
  if (!list.length) throw new AppError('ยังไม่ได้เลือกวัคซีนที่จะเพิ่ม');
  const existing = await getItems(c);
  const byName = {};
  existing.forEach(i => { byName[tightName(i.name)] = true; });
  let maxNum = maxItemNum(c, existing), skipped = 0;
  const inserts = [];
  list.forEach(r => {
    const name = txt(r.name);
    if (byName[tightName(name)]) { skipped++; return; }
    inserts.push(itemRow(c, {
      code: newCode(c, ++maxNum), name, category: 'วัคซีน', sizeText: txt(r.sizeText), packUnit: txt(r.packUnit) || 'ขวด',
      packSize: num(r.packSize) || 1, baseUnit: txt(r.baseUnit) || 'โดส', centralSeq: num(r.seq), centralName: name,
      note: txt(r.target) ? 'กลุ่มเป้าหมาย: ' + txt(r.target) : '', by: me.name
    }));
    byName[tightName(name)] = true;
  });
  const fy = await setting(c, 'ปีงบประมาณปัจจุบัน', String(fiscalYearOf(todayIso())));
  const stmts = [];
  if (inserts.length) stmts.push(insertRowsStmt(c.db, 'items', ITEM_COLS, inserts));
  stmts.push(importLogStmt(c, me.name, fy, 'รายการวัคซีนมาตรฐาน EPI', inserts.length, 0, skipped, 'เพิ่มรายการวัคซีนจากรายการมาตรฐานในระบบ'));
  await c.db.batch([...stmts, ...touchStmts(c)]);
  return 'เพิ่มวัคซีนเข้าทะเบียน ' + inserts.length + ' รายการ' + (skipped ? ' — ข้าม ' + skipped + ' รายการที่มีอยู่แล้ว' : '');
}

/* ============ บัญชีพัสดุของโรงพยาบาล (คลังเวชภัณฑ์) ============ */

function assertSupplyStore(c) {
  if (c.store === STORE_DEFAULT) throw new AppError('บัญชีพัสดุใช้กับคลังเวชภัณฑ์ — กรุณาสลับไปคลังเวชภัณฑ์ก่อน');
}

export async function importSupplyCatalog(c, rows, fiscalYear) {
  const me = assertRole(c, ['Editor', 'Admin']);
  assertSupplyStore(c);
  const fy = num(fiscalYear) || fiscalYearOf(todayIso());
  const cats = storeMeta(c).categories;
  const list = (rows || []).map(r => ({ name: txt(r.name), unitText: txt(r.unitText), category: txt(r.category), sub: txt(r.sub) }))
    .filter(r => r.name && cats.includes(r.category));
  if (!list.length) throw new AppError('ไม่พบรายการที่นำเข้าได้ — ตรวจว่าเลือกไฟล์บัญชีพัสดุถูกไฟล์');
  if (list.length > 3000) throw new AppError('รายการมากเกินไป (สูงสุด 3,000)');
  const seen = {};
  const uniq = list.filter(r => { const k = tightName(r.name); if (seen[k]) return false; seen[k] = true; return true; });
  const byName = {};
  (await getItems(c)).forEach(i => { byName[tightName(i.name)] = i.itemId; });
  const now = nowBkk();
  const values = uniq.map((r, i) => {
    const id = byName[tightName(r.name)] || '';
    return [c.store, fy, i + 1, r.name, r.unitText, r.category + (r.sub ? ' · ' + r.sub : ''), id, id ? 'มีในทะเบียน' : '', now];
  });
  await c.db.batch([
    c.db.prepare('DELETE FROM central_catalog WHERE store = ? AND fiscal_year = ?').bind(c.store, fy),
    insertRowsStmt(c.db, 'central_catalog', CATALOG_COLS, values),
    importLogStmt(c, me.name, fy, 'บัญชีพัสดุ รพ.', uniq.length, 0, list.length - uniq.length, c.store),
    ...touchStmts(c)
  ]);
  const counts = {};
  uniq.forEach(r => { counts[r.category] = (counts[r.category] || 0) + 1; });
  return {
    count: uniq.length, counts,
    message: 'นำเข้าบัญชีพัสดุปีงบ ' + fy + ' แล้ว ' + uniq.length + ' รายการ' + (list.length > uniq.length ? ' (ตัดชื่อซ้ำ ' + (list.length - uniq.length) + ')' : '')
  };
}

async function latestCatalog(c) {
  const { results } = await c.db.prepare(`SELECT * FROM central_catalog WHERE store = ?1
      AND fiscal_year = (SELECT MAX(fiscal_year) FROM central_catalog WHERE store = ?1) ORDER BY id`).bind(c.store).all();
  return results;
}

/** ลำดับรายการในใบเบิกคลังเวชภัณฑ์: ทุกรายการที่ใช้งาน เรียงตามบัญชีพัสดุ รพ. รายการนอกบัญชีต่อท้าย */
async function supplyCatalogForReq(c) {
  const rows = await latestCatalog(c);
  const seqByName = {};
  rows.forEach(r => {
    const k = tightName(r.name);
    if (!(k in seqByName)) seqByName[k] = { seq: num(r.seq), name: txt(r.name), size: txt(r.size), group: txt(r.category) };
  });
  let extra = 9000;
  return (await getItems(c)).filter(i => i.status === 'ใช้งาน').map(i => {
    const cc = seqByName[tightName(i.name)];
    return {
      seq: cc ? cc.seq : ++extra, centralName: cc ? cc.name : i.name, sizeText: cc ? cc.size : i.sizeText,
      group: cc ? cc.group : i.category, itemId: i.itemId, matchStatus: cc ? 'ตรงกับบัญชี' : 'นอกบัญชี'
    };
  }).sort((a, b) => a.seq - b.seq);
}

export async function getSupplyCatalog(c) {
  assertSupplyStore(c);
  const { results: ys } = await c.db.prepare('SELECT DISTINCT fiscal_year AS y FROM central_catalog WHERE store = ?').bind(c.store).all();
  const years = ys.map(r => num(r.y)).filter(Boolean).sort((a, b) => b - a);
  const rows = await latestCatalog(c);
  const byName = {};
  (await getItems(c)).forEach(i => { byName[tightName(i.name)] = i.itemId; });
  return {
    fy: years[0] || 0, years,
    rows: rows.map(r => {
      const catText = txt(r.category);
      const category = catText.split(' · ')[0];
      const u = parseSupplyUnit(r.size);
      return {
        seq: num(r.seq), name: txt(r.name), unitText: txt(r.size), category,
        sub: catText.indexOf(' · ') > -1 ? catText.substring(catText.indexOf(' · ') + 3) : '',
        packUnit: u.packUnit, packSize: u.packSize, baseUnit: u.baseUnit,
        trackLot: guessTrackLot(r.name, category), itemId: byName[tightName(r.name)] || ''
      };
    })
  };
}

export async function addItemsFromCatalog(c, list) {
  const me = assertRole(c, ['Editor', 'Admin']);
  assertSupplyStore(c);
  const rows = (list || []).filter(r => txt(r.name));
  if (!rows.length) throw new AppError('ยังไม่ได้เลือกรายการ');
  if (rows.length > 1000) throw new AppError('เพิ่มได้ครั้งละไม่เกิน 1,000 รายการ');
  const items = await getItems(c);
  const existing = {};
  items.forEach(i => { existing[tightName(i.name)] = true; });
  let maxNum = maxItemNum(c, items), skipped = 0;
  const cats = storeMeta(c).categories;
  const inserts = [];
  rows.forEach(r => {
    const name = txt(r.name), k = tightName(name), cat = txt(r.category);
    if (existing[k] || !cats.includes(cat)) { skipped++; return; }
    existing[k] = true;
    inserts.push(itemRow(c, {
      code: newCode(c, ++maxNum), name, category: cat, sizeText: txt(r.unitText), packUnit: txt(r.packUnit) || 'หน่วย',
      packSize: num(r.packSize) > 0 ? num(r.packSize) : 1, baseUnit: txt(r.baseUnit) || txt(r.packUnit) || 'หน่วย',
      centralSeq: num(r.seq), centralName: name, note: txt(r.sub), by: me.name, group: GROUP_DEFAULT, track: r.trackLot === false ? 'ไม่' : 'ใช่'
    }));
  });
  const stmts = inserts.length ? [insertRowsStmt(c.db, 'items', ITEM_COLS, inserts)] : [];
  await c.db.batch([...stmts, ...touchStmts(c)]);
  return { added: inserts.length, skipped, message: 'เพิ่มเข้าทะเบียน ' + inserts.length + ' รายการ' + (skipped ? ' · ข้าม ' + skipped + ' รายการที่มีอยู่แล้ว' : '') };
}
