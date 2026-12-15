/* จับคู่ชื่อยา ตรวจทะเบียน และแบบฟอร์ม Excel — พอร์ตจาก Match.gs
 * ตรวจทะเบียน (auditItems) เทียบทุกคู่รายการ จึงให้เบราว์เซอร์คำนวณ: เซิร์ฟเวอร์ส่งข้อมูลดิบ (getAuditItemsData) */

import { AppError, insertRowsStmt, nowBkk, num, RawJson, STORE_DEFAULT, txt } from '../lib/util.js';
import { STORE_META } from '../lib/constants.js';
import { fmtNum } from '../lib/dates.js';
import { setting, touchStmts } from '../lib/settings.js';
import { assertRole } from './guard.js';
import { getItems, itemMap, getCentralCatalog, stockedItemIds } from './items.js';
import { getAppConfig } from './config.js';
import { auditItemsCompute, matchAgainstItems, normName, parseSizeText } from '../report/match.js';

const storeMeta = c => STORE_META[c.store] || STORE_META[STORE_DEFAULT];

/** จับคู่รายการกับทะเบียนที่ใช้งาน — candidates = [{ name, unitText }] */
export async function matchAgainstRegistry(c, candidates) {
  return matchAgainstItems(await getItems(c), candidates);
}

/** ข้อมูลดิบสำหรับตรวจทะเบียน — หน้าเว็บคำนวณด้วย KhReport.auditItems (รูปแบบรายงานหนัก) */
export async function getAuditItemsData(c) {
  const [items, stocked] = await Promise.all([getItems(c), stockedItemIds(c)]);
  return new RawJson(JSON.stringify({ items, stocked, storeKey: storeMeta(c).key }));
}

/** ตรวจทะเบียนฝั่งเซิร์ฟเวอร์ — ใช้ทดสอบเทียบผลเท่านั้น (ไม่เปิดเป็นคำสั่ง เพราะเทียบทุกคู่ CPU สูง) */
export async function auditItems(c) {
  return auditItemsCompute(JSON.parse((await getAuditItemsData(c)).text));
}

export async function getItemTemplateData(c, fiscalYear) {
  return {
    items: await getItems(c),
    central: await getCentralCatalog(c, fiscalYear),
    categories: storeMeta(c).categories,
    org: await getAppConfig(c)
  };
}

/** ตรวจแถวจากแบบฟอร์มทะเบียนยา — itemId ว่าง = รายการใหม่ */
export async function previewItemSheet(c, rows) {
  const existing = await itemMap(c);
  const byName = {};
  (await getItems(c)).forEach(i => { byName[normName(i.name)] = i; });
  const cats = storeMeta(c).categories;
  return (rows || []).map((r, i) => {
    const id = txt(r.itemId);
    const cur = id ? existing[id] : byName[normName(r.name)];
    const parsed = parseSizeText(r.sizeText);
    const problems = [];
    if (!txt(r.name)) problems.push('ไม่มีชื่อรายการ');
    if (!cats.includes(txt(r.category))) problems.push('หมวดหมู่ไม่ถูกต้อง');
    if (!(num(r.packSize) > 0)) problems.push('จำนวนต่อหน่วยส่วนกลางต้องมากกว่า 0');
    if (!txt(r.baseUnit)) problems.push('ไม่มีหน่วยนับย่อย');
    if (!txt(r.packUnit)) problems.push('ไม่มีหน่วยส่วนกลาง');
    if (id && !cur) problems.push('ไม่พบรหัส ' + id + ' ในทะเบียน');
    if (txt(r.sizeText) && parsed.hasNumber && num(r.packSize) > 0 && Math.abs(parsed.packSize - num(r.packSize)) > 0.001) {
      problems.push('ขนาดบรรจุ (' + fmtNum(num(r.packSize)) + ') ไม่ตรงกับข้อความ "' + txt(r.sizeText) + '"');
    }
    const changed = [];
    if (cur) {
      if (cur.name !== txt(r.name)) changed.push('ชื่อ');
      if (cur.category !== txt(r.category)) changed.push('หมวดหมู่');
      if (cur.packUnit !== txt(r.packUnit)) changed.push('หน่วยส่วนกลาง');
      if (cur.baseUnit !== txt(r.baseUnit)) changed.push('หน่วยย่อย');
      if (Math.abs(cur.packSize - num(r.packSize)) > 0.001) changed.push('จำนวนต่อหน่วย');
      if (txt(cur.status) !== (txt(r.status) || 'ใช้งาน')) changed.push('สถานะ');
    }
    return {
      row: i + 1, itemId: cur ? cur.itemId : '',
      name: txt(r.name), category: txt(r.category), sizeText: txt(r.sizeText),
      packUnit: txt(r.packUnit), packSize: num(r.packSize), baseUnit: txt(r.baseUnit),
      status: txt(r.status) || 'ใช้งาน', note: txt(r.note),
      action: cur ? (changed.length ? 'แก้ไข' : 'ไม่เปลี่ยน') : 'เพิ่มใหม่',
      changed, problems, ok: problems.length === 0
    };
  });
}

export async function commitItemSheet(c, rows) {
  const me = assertRole(c, ['Editor', 'Admin']);
  const list = (rows || []).filter(r => r.ok !== false && r.action !== 'ไม่เปลี่ยน');
  if (!list.length) throw new AppError('ไม่มีรายการที่ต้องบันทึก');
  list.forEach((r, i) => {
    if (r.problems && r.problems.length) throw new AppError('แถวที่ ' + (r.row || i + 1) + ': ' + r.problems.join(' · '));
  });
  const items = await getItems(c);
  const known = new Set(items.map(i => i.itemId));
  const re = new RegExp('^' + storeMeta(c).itemPrefix + '-(\\d+)$');
  let maxNum = 0;
  items.forEach(i => { const m = i.itemId.match(re); if (m) maxNum = Math.max(maxNum, parseInt(m[1], 10)); });
  const now = nowBkk();
  const updates = [], inserts = [];
  list.forEach(r => {
    const body = [txt(r.name), txt(r.category), txt(r.sizeText), txt(r.packUnit), num(r.packSize), txt(r.baseUnit), txt(r.status) || 'ใช้งาน', txt(r.note)];
    if (txt(r.itemId) && known.has(txt(r.itemId))) updates.push([txt(r.itemId), ...body]);
    else inserts.push([c.store, storeMeta(c).itemPrefix + '-' + String(++maxNum).padStart(3, '0'), ...body, now, me.name]);
  });
  const stmts = [];
  if (updates.length) {
    stmts.push(c.db.prepare(`UPDATE items SET name = json_extract(j.value, '$[1]'), category = json_extract(j.value, '$[2]'),
        pack_size = json_extract(j.value, '$[3]'), pack_unit = json_extract(j.value, '$[4]'), pack_qty = json_extract(j.value, '$[5]'),
        base_unit = json_extract(j.value, '$[6]'), status = json_extract(j.value, '$[7]'), note = json_extract(j.value, '$[8]'),
        updated_at = ?, updated_by = ?
      FROM json_each(?) AS j WHERE items.store = ? AND items.code = json_extract(j.value, '$[0]')`).bind(now, me.name, JSON.stringify(updates), c.store));
  }
  if (inserts.length) {
    stmts.push(insertRowsStmt(c.db, 'items',
      ['store', 'code', 'name', 'category', 'pack_size', 'pack_unit', 'pack_qty', 'base_unit', 'status', 'note', 'updated_at', 'updated_by'], inserts));
  }
  const fy = await setting(c, 'ปีงบประมาณปัจจุบัน', '');
  stmts.push(c.db.prepare('INSERT INTO import_log (at, by_name, fiscal_year, file_name, added, updated, skipped, note) VALUES (?, ?, ?, ?, ?, ?, 0, ?)')
    .bind(now, me.name, num(fy) || null, 'แบบฟอร์มทะเบียนยา', inserts.length, updates.length, 'นำเข้าจากแบบฟอร์ม Excel'));
  try {
    await c.db.batch([...stmts, ...touchStmts(c)]);
  } catch (e) {
    if (/UNIQUE/i.test(String(e.message))) throw new AppError('มีการเพิ่มรายการพร้อมกันจากเครื่องอื่น — ไม่ได้บันทึกชุดนี้ กรุณานำเข้าอีกครั้ง');
    throw e;
  }
  return 'บันทึกเรียบร้อย — เพิ่มใหม่ ' + inserts.length + ' รายการ แก้ไข ' + updates.length + ' รายการ';
}
