/* ตัวช่วยตั้งระบบครั้งแรก — พอร์ตจาก Onboard.gs
 * ต่างจากเดิม: ไม่มีรหัสผ่านตั้งต้นในโค้ด (บัญชีผู้ดูแลแรกสร้างด้วย SETUP_KEY) จึงไม่ตรวจ "ห้ามใช้รหัสตั้งต้น"
 * createDefaultPoints อยู่ใน temperature.js (ใช้ตัวบันทึกจุดวัดร่วมกัน) */

import { AppError, txt } from '../lib/util.js';
import { setting, writeSettings } from '../lib/settings.js';
import { hashPin, makeSalt } from '../lib/crypto.js';
import { assertRole } from './guard.js';
import { getItems } from './items.js';
import { isInstalled } from './auth.js';

const DEFAULT_ADMIN_USER = 'admin';   // ชื่อบัญชีตั้งต้นของระบบเดิม — ใช้ดูว่ายังไม่ได้ตั้งบัญชีจริงหรือไม่

export async function getOnboardState(c) {
  if (!(await isInstalled(c))) return { installed: false, done: false, itemCount: 0, userCount: 0 };
  assertRole(c, ['Admin', 'Editor', 'Viewer']);
  const items = await getItems(c);
  const counts = await c.db.prepare(`SELECT
      (SELECT COUNT(*) FROM users) AS users,
      (SELECT COUNT(*) FROM users WHERE lower(username) = ?1 AND must_change = 1) AS still_default,
      (SELECT COUNT(*) FROM temp_points WHERE COALESCE(NULLIF(status, ''), 'ใช้งาน') = 'ใช้งาน') AS points,
      (SELECT COUNT(*) FROM temp_recorders WHERE pin_hash <> '') AS recorders,
      (SELECT COUNT(*) FROM (
         SELECT item_code, lot_no, SUM(q) AS bal FROM (
           SELECT item_code, lot_no, qty_base AS q FROM stock_in WHERE store = ?2
           UNION ALL SELECT item_code, lot_no, -qty_base FROM stock_out WHERE store = ?2)
         GROUP BY 1, 2 HAVING ROUND(SUM(q), 2) > 0 LIMIT 1)) AS has_lots`
  ).bind(DEFAULT_ADMIN_USER, c.store).first();
  const stillDefault = counts.still_default > 0;
  const inUse = items.length > 0 && !stillDefault;
  const orgName = await setting(c, 'ชื่อหน่วยบริการ', '');
  return {
    installed: true,
    done: (await setting(c, 'ตั้งค่าครั้งแรกเสร็จแล้ว', '')) === 'ใช่' || inUse,
    inUse,
    orgName,
    orgShort: await setting(c, 'ชื่อย่อหน่วยบริการ', ''),
    orgParent: await setting(c, 'สังกัด', ''),
    supplier: await setting(c, 'หน่วยงานต้นสังกัดที่เบิกยา', ''),
    fiscalYear: await setting(c, 'ปีงบประมาณปัจจุบัน', ''),
    itemCount: items.length,
    userCount: counts.users,
    pointCount: counts.points,
    stillDefaultAdmin: stillDefault,
    webAppUrl: c.origin || '',
    checklist: [
      { key: 'org', done: orgName !== '', title: 'ตั้งชื่อหน่วยบริการของตัวเอง', detail: 'ชื่อนี้ขึ้นบนหัวเว็บและหัวเอกสารที่พิมพ์ออกทุกใบ', where: 'ตัวช่วยตั้งระบบ → ขั้นที่ 1' },
      { key: 'admin', done: !stillDefault, title: 'เปลี่ยนรหัสผ่านผู้ดูแลระบบ', detail: 'บัญชีตั้งต้นใช้รหัสผ่านเดียวกันทุกหน่วยงาน ต้องเปลี่ยนก่อนใช้จริง', where: 'ตัวช่วยตั้งระบบ → ขั้นที่ 2' },
      { key: 'items', done: items.length > 0, title: 'ตั้งทะเบียนยาและเวชภัณฑ์', detail: 'นำเข้าจากไฟล์ใบเบิกส่วนกลาง หรือกรอกเองทีละรายการก็ได้', where: 'ทะเบียนยาและวัสดุ' },
      { key: 'users', done: counts.users > 1, title: 'เพิ่มผู้ใช้งานคนอื่น', detail: 'ข้ามได้ถ้ายังใช้คนเดียว เพิ่มทีหลังเมื่อไหร่ก็ได้', where: 'ตั้งค่าระบบ → ผู้ใช้งาน', optional: true },
      { key: 'points', done: counts.points > 0, title: 'ตั้งจุดวัดอุณหภูมิและพิมพ์ QR', detail: 'ตู้เย็นวัคซีนและห้องเก็บยา ติด QR ไว้หน้าตู้ให้สแกนบันทึกได้', where: 'จุดวัด & QR' },
      { key: 'pins', done: counts.recorders > 0, title: 'ตั้ง PIN ส่วนตัวให้ผู้บันทึกอุณหภูมิ', detail: 'แต่ละคนจำ PIN ของตัวเองเลขเดียว สแกน QR แล้วใส่ PIN บันทึกได้เลย', where: 'จุดวัด & QR → ทะเบียนผู้บันทึก' },
      { key: 'stock', done: counts.has_lots > 0, title: 'ลงยอดยกมาตั้งต้น', detail: 'บันทึกเป็นชุดรับเข้าประเภท "ยอดยกมาตั้งต้น" พร้อม Lot และวันหมดอายุ', where: 'บันทึกรับ-จ่าย → รับเข้าหลายรายการ' }
    ]
  };
}

export async function saveOnboardOrg(c, payload) {
  assertRole(c, ['Admin']);
  const p = payload || {};
  if (!txt(p.orgName)) throw new AppError('กรุณากรอกชื่อหน่วยบริการ');
  await writeSettings(c, [
    { key: 'ชื่อหน่วยบริการ', value: txt(p.orgName) },
    { key: 'ชื่อย่อหน่วยบริการ', value: txt(p.orgShort) || txt(p.orgName) },
    { key: 'สังกัด', value: txt(p.orgParent) },
    { key: 'หน่วยงานต้นสังกัดที่เบิกยา', value: txt(p.supplier) },
    { key: 'ปีงบประมาณปัจจุบัน', value: txt(p.fiscalYear) },
    { key: 'จำนวนเดือนต่อรอบเบิก', value: txt(p.roundMonths) || '2' },
    { key: 'เตือนใกล้หมดอายุ (วัน)', value: txt(p.expireAlertDays) || '90' },
    { key: 'ชื่อผู้รับผิดชอบคลังยา', value: txt(p.keeperName) },
    { key: 'ตำแหน่งผู้รับผิดชอบคลังยา', value: txt(p.keeperPosition) },
    { key: 'ชื่อผู้บริหาร', value: txt(p.directorName) },
    { key: 'ตำแหน่งผู้บริหาร', value: txt(p.directorPosition) }
  ]);
  return 'บันทึกข้อมูลหน่วยงานเรียบร้อย';
}

/** ตั้งบัญชีผู้ดูแล: ชื่อ-ตำแหน่งจริง รหัสผ่านใหม่ และเปลี่ยนชื่อผู้ใช้ได้ */
export async function saveOnboardAdmin(c, payload) {
  const me = assertRole(c, ['Admin']);
  const p = payload || {};
  const name = txt(p.name);
  const pass = String(p.password || '');
  if (!name) throw new AppError('กรุณากรอกชื่อ-สกุลผู้ดูแลระบบ');
  if (pass.length < 8) throw new AppError('รหัสผ่านต้องมีอย่างน้อย 8 ตัวอักษร');
  if (String(p.password2 || '') !== pass) throw new AppError('รหัสผ่านทั้งสองช่องไม่ตรงกัน');

  const newUser = txt(p.username) || txt(me.username);
  const found = await c.db.prepare('SELECT * FROM users WHERE username = ?').bind(me.username).first();
  if (!found) throw new AppError('ไม่พบบัญชีผู้ดูแลระบบปัจจุบัน');
  const rename = newUser.toLowerCase() !== txt(me.username).toLowerCase();
  if (rename) {
    if (await c.db.prepare('SELECT 1 FROM users WHERE username = ?').bind(newUser).first()) throw new AppError('มีชื่อผู้ใช้นี้อยู่แล้ว');
    if (!/^[A-Za-z0-9_.]{3,20}$/.test(newUser)) throw new AppError('ชื่อผู้ใช้ใช้ได้เฉพาะ a-z 0-9 _ . ความยาว 3–20 ตัว');
  }
  const salt = makeSalt();
  await c.db.batch([
    c.db.prepare('UPDATE users SET username = ?, name = ?, position = ?, pass_hash = ?, salt = ?, must_change = 0 WHERE id = ?')
      .bind(rename ? newUser : found.username, name, txt(p.position), await hashPin(pass, salt), salt, found.id),
    c.db.prepare('DELETE FROM sessions WHERE username IN (?, ?)').bind(me.username, newUser)
  ]);
  return { username: newUser, message: 'ตั้งบัญชีผู้ดูแลระบบเรียบร้อย — กรุณาเข้าสู่ระบบใหม่ด้วยรหัสผ่านที่เพิ่งตั้ง' };
}

export async function finishOnboard(c) {
  assertRole(c, ['Admin']);
  await writeSettings(c, [{ key: 'ตั้งค่าครั้งแรกเสร็จแล้ว', value: 'ใช่' }]);
  return 'เรียบร้อย — เปิดตัวช่วยนี้ได้อีกที่หน้าตั้งค่าระบบ';
}

export async function reopenOnboard(c) {
  assertRole(c, ['Admin']);
  await writeSettings(c, [{ key: 'ตั้งค่าครั้งแรกเสร็จแล้ว', value: '' }]);
  return 'เปิดตัวช่วยตั้งระบบอีกครั้งแล้ว';
}
