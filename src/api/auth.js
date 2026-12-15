/* การเข้าสู่ระบบ — พอร์ตจาก Auth.gs
 * ข้อความแจ้งผู้ใช้และรูปแบบค่าที่ส่งกลับเหมือนระบบเดิม หน้าเว็บเดิมจึงใช้ต่อได้ */

import { hashPin, makeSalt, newToken, sameText } from '../lib/crypto.js';
import { editLogStmt, getMeta, setMetaStmt, setting, settingNum, touchStmts } from '../lib/settings.js';
import { AppError, APP_VERSION, loginError, nowBkk, num, STORES, STORE_DEFAULT, txt } from '../lib/util.js';
import { ACCESS_PENDING, APP_NAME, ROLES } from '../lib/constants.js';
import { fmtStamp } from '../lib/dates.js';
import { assertRole } from './guard.js';
import { bootData } from './config.js';

const FAIL_LIMIT = 8;
const FAIL_WINDOW_MS = 15 * 60 * 1000;
const HOUR_MS = 3600000;
const ACTIVE = 'ใช้งาน';

/* ---------- ผู้ใช้ ---------- */

/** คลังที่ผู้ใช้รับผิดชอบ — Admin ได้ทุกคลัง · ว่าง = คลังยา (เหมือน userStores_) */
export function userStores(role, raw) {
  if (txt(role) === 'Admin') return STORES.slice();
  const list = txt(raw).split(',').map(s => s.trim()).filter(s => STORES.includes(s));
  return list.length ? list : [STORE_DEFAULT];
}

function profile(row) {
  return {
    username: row.username,
    name: row.name,
    position: row.position,
    role: row.role,
    stores: userStores(row.role, row.stores),
    storeList: STORES.slice(),
    mustChangePassword: !!row.must_change
  };
}

function findUser(c, username) {
  return c.db.prepare('SELECT * FROM users WHERE username = ?').bind(txt(username)).first();
}

/* ---------- โทเคน ---------- */

async function sessionHours(c) {
  const h = await settingNum(c, 'จำการเข้าสู่ระบบ (ชั่วโมง)', 12);
  return Math.min(Math.max(h, 0), 720);
}

/* ค่า 0 = ไม่จำในเครื่อง แต่โทเคนยังใช้ได้ 12 ชม. (เหมือน sessionTtlMs_) */
async function sessionTtlMs(c) {
  return ((await sessionHours(c)) || 12) * HOUR_MS;
}

/** ผู้ใช้ของโทเคน — ใช้กับทุกคำสั่งที่ต้องล็อกอิน (แทน sessionUser_) */
export async function sessionUser(c, token) {
  const t = txt(token);
  if (!t) throw loginError('กรุณาเข้าสู่ระบบ');
  const row = await c.db.prepare(
    `SELECT u.*, s.exp AS s_exp FROM sessions s JOIN users u ON u.username = s.username WHERE s.token = ?`
  ).bind(t).first();
  if (!row || row.s_exp < Date.now()) throw loginError('การเข้าสู่ระบบหมดอายุ กรุณาเข้าสู่ระบบอีกครั้ง');
  if (row.status !== ACTIVE) throw loginError('บัญชีนี้ถูกระงับ กรุณาติดต่อผู้ดูแลระบบ');
  return profile(row);
}

/* ---------- คำสั่งสาธารณะ (ไม่ต้องล็อกอิน) ---------- */

export async function isInstalled(c) {
  return !!(await c.db.prepare('SELECT 1 AS x FROM users LIMIT 1').first());
}

export async function loginUser(c, username, password) {
  const u = txt(username);
  const p = String(password ?? '');
  if (!u || !p) throw new AppError('กรุณากรอกชื่อผู้ใช้และรหัสผ่าน');
  if (!(await isInstalled(c))) throw new AppError('ระบบยังไม่ได้ตั้งค่าครั้งแรก — ผู้ติดตั้งต้องสร้างบัญชีผู้ดูแลก่อน');

  const now = Date.now();
  const f = await c.db.prepare('SELECT fails, until FROM login_fail WHERE username = ?').bind(u).first();
  if (f && f.until > now && f.fails >= FAIL_LIMIT) {
    throw new AppError('ใส่รหัสผ่านผิดหลายครั้งเกินไป กรุณารอ 15 นาทีแล้วลองใหม่');
  }

  const row = await findUser(c, u);
  if (!row || !sameText(await hashPin(p, row.salt), row.pass_hash)) {
    await recordFail(c, u);
    throw new AppError('ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง');
  }
  /* บอกสถานะบัญชีหลังรหัสผ่านถูกเท่านั้น — คนเดาสุ่มจะไม่รู้ว่าชื่อไหนมีอยู่จริง */
  if (row.status !== ACTIVE) throw new AppError('บัญชีนี้ถูกระงับหรือยังไม่ได้รับอนุมัติ กรุณาติดต่อผู้ดูแลระบบ');

  const token = newToken();
  const ttl = await sessionTtlMs(c);
  await c.db.batch([
    c.db.prepare('DELETE FROM login_fail WHERE username = ?').bind(u),
    c.db.prepare('UPDATE users SET last_seen = ? WHERE id = ?').bind(nowBkk(), row.id),
    c.db.prepare('INSERT INTO sessions (token, username, exp, seen_at, created_at) VALUES (?, ?, ?, ?, ?)')
      .bind(token, row.username, now + ttl, now, now)
  ]);

  const out = profile(row);
  out.session = token;
  out.remember = (await sessionHours(c)) > 0;
  return out;
}

/** ใช้โทเคนแทนการล็อกอินใหม่ตอนกดรีเฟรช — ค่าที่ส่งกลับเหมือน resumeSession ระบบเดิม */
export async function resumeSession(c, token) {
  const t = txt(token);
  if (!t || !/^[a-f0-9]{44}$/i.test(t)) return { ok: false };
  if (!(await isInstalled(c))) return { ok: false };

  const s = await c.db.prepare('SELECT * FROM sessions WHERE token = ?').bind(t).first();
  if (!s) return { ok: false };
  const now = Date.now();
  if (s.exp < now) {
    await c.db.prepare('DELETE FROM sessions WHERE token = ?').bind(t).run();
    return { ok: false, expired: true };
  }

  const row = await findUser(c, s.username);
  if (!row || row.status !== ACTIVE) {
    await c.db.prepare('DELETE FROM sessions WHERE token = ?').bind(t).run();
    return { ok: false };
  }

  /* ต่ออายุอัตโนมัติ และบันทึก "เข้าใช้ล่าสุด" — เขียนอย่างมากชั่วโมงละครั้ง */
  const ttl = await sessionTtlMs(c);
  const writes = [];
  if (s.exp - now < ttl - HOUR_MS) {
    writes.push(c.db.prepare('UPDATE sessions SET exp = ? WHERE token = ?').bind(now + ttl, t));
  }
  if (now - s.seen_at > HOUR_MS) {
    writes.push(c.db.prepare('UPDATE sessions SET seen_at = ? WHERE token = ?').bind(now, t));
    writes.push(c.db.prepare('UPDATE users SET last_seen = ? WHERE id = ?').bind(nowBkk(), row.id));
  }
  if (writes.length) await c.db.batch(writes);

  const user = profile(row);
  user.session = t;
  user.remember = (await sessionHours(c)) > 0;
  return { ok: true, user };
}

export async function endSession(c, token) {
  const t = txt(token);
  if (t) await c.db.prepare('DELETE FROM sessions WHERE token = ?').bind(t).run();
  return true;
}

/**
 * ตั้งระบบครั้งแรก — สร้างบัญชีผู้ดูแลคนแรก (ระบบใหม่ไม่มีรหัสผ่านตั้งต้นในโค้ด)
 * ต้องมีกุญแจตั้งระบบ (SETUP_KEY) ที่ผู้ติดตั้งตั้งไว้ และทำได้ครั้งเดียวตอนยังไม่มีผู้ใช้เลย
 */
export async function setupFirstAdmin(c, setupKey, form) {
  const key = txt(c.env.SETUP_KEY);
  /* ใช้ครั้งเดียวก่อนมีผู้ดูแล — 8 ตัวพอ เพราะโควตาฟรี 100,000 คำสั่งต่อวันทำให้สุ่มเดาไม่ทัน */
  if (key.length < 8) {
    throw new AppError('ผู้ติดตั้งยังไม่ได้ตั้งกุญแจตั้งระบบ (SETUP_KEY อย่างน้อย 8 ตัวอักษร) ในหน้า Cloudflare');
  }
  if (!sameText(txt(setupKey), key)) throw new AppError('กุญแจตั้งระบบไม่ถูกต้อง');

  const f = form || {};
  const username = txt(f.username);
  const password = String(f.password ?? '');
  if (!/^[A-Za-z0-9._-]{3,30}$/.test(username)) {
    throw new AppError('ชื่อผู้ใช้ต้องเป็นภาษาอังกฤษหรือตัวเลข 3–30 ตัว (ใช้ . _ - ได้)');
  }
  if (password.length < 8) throw new AppError('รหัสผ่านต้องยาวอย่างน้อย 8 ตัวอักษร');

  const salt = makeSalt();
  /* เพิ่มได้เฉพาะตอนยังไม่มีผู้ใช้ — สองเครื่องกดพร้อมกันจะสำเร็จเพียงเครื่องเดียว */
  const r = await c.db.prepare(
    `INSERT INTO users (username, name, position, role, pass_hash, salt, status, must_change, created_at, stores)
     SELECT ?, ?, ?, 'Admin', ?, ?, ?, 0, ?, ?
     WHERE NOT EXISTS (SELECT 1 FROM users)`
  ).bind(
    username, txt(f.name) || 'ผู้ดูแลระบบ', txt(f.position),
    await hashPin(password, salt), salt, ACTIVE, nowBkk(), STORES.join(',')
  ).run();
  if (!r.meta.changes) throw new AppError('ระบบตั้งค่าครั้งแรกไปแล้ว — เข้าสู่ระบบด้วยบัญชีผู้ดูแลที่มีอยู่');

  return loginUser(c, username, password);
}

/* ---------- ใส่รหัสผิด (ใช้ร่วมกับการเปลี่ยนรหัสผ่าน เหมือน LOGINFAIL_ ของระบบเดิม) ---------- */

async function failCount(c, username) {
  const f = await c.db.prepare('SELECT fails, until FROM login_fail WHERE username = ?').bind(username).first();
  return f && f.until > Date.now() ? f.fails : 0;
}

async function recordFail(c, username) {
  const now = Date.now();
  await c.db.prepare(
    `INSERT INTO login_fail (username, fails, until) VALUES (?1, 1, ?2)
     ON CONFLICT (username) DO UPDATE SET
       fails = CASE WHEN until > ?3 THEN fails + 1 ELSE 1 END,
       until = ?2`
  ).bind(username, now + FAIL_WINDOW_MS, now).run();
}

/** ยกเลิกทุกโทเคนของบัญชีหนึ่ง (เว้นโทเคนที่ระบุ) — ใช้เมื่อเปลี่ยนรหัสผ่าน ปิดบัญชี หรือลบบัญชี */
function revokeStmt(c, username, keepToken = '') {
  return c.db.prepare('DELETE FROM sessions WHERE username = ? AND token <> ?').bind(txt(username), txt(keepToken));
}

/* ---------- คำสั่งสาธารณะเพิ่มเติม ---------- */

/** ข้อมูลหน้าล็อกอิน — ให้แค่ชื่อหน่วยงานกับรุ่น */
export async function getLoginInfo(c) {
  let org = APP_NAME;
  try { org = (await setting(c, 'ชื่อหน่วยบริการ', org)) || org; } catch { /* ยังไม่มีตาราง */ }
  return { orgName: org, version: APP_VERSION, appName: APP_NAME };
}

/** คลังเริ่มต้นของผู้ใช้ — ผู้รับผิดชอบคลังเดียวเริ่มที่คลังของตัวเอง */
function defaultStoreFor(u) {
  const mine = (u && u.stores) || [];
  return u && u.role === 'Editor' && mine.length === 1 ? mine[0] : STORE_DEFAULT;
}

/** กลับเข้าระบบ + โหลดข้อมูลคลังในคำขอเดียว (R8.63) — โหลดคลังไม่สำเร็จก็ยังเข้าระบบได้ */
export async function resumeBoot(c, token, store) {
  const r = await resumeSession(c, token);
  if (!r || !r.ok) return r || { ok: false };
  const u = Object.assign({}, r.user);
  delete u.session; delete u.remember;
  c.user = u;
  c.store = STORES.includes(txt(store)) ? txt(store) : defaultStoreFor(u);
  r.store = c.store;
  try { r.boot = await bootData(c); } catch (e) { r.boot = null; r.bootError = e.message; }
  return r;
}

/**
 * ขอสิทธิ์เข้าใช้งานจากหน้าล็อกอิน — สร้างบัญชีสถานะ "รออนุมัติ" (ล็อกอินไม่ได้จนกว่า Admin อนุมัติ)
 * กันส่งรัว: ทั้งระบบไม่เกิน 10 คำขอ/ชั่วโมง · ค้างได้ไม่เกิน 30 · ขอสิทธิ์ Admin ไม่ได้ · ช่องดักบอท
 */
export async function requestAccess(c, form) {
  const f = form || {};
  if (txt(f.website)) return { ok: true, message: 'ส่งคำขอแล้ว' };   // ช่องซ่อนดักบอท
  if (!(await isInstalled(c))) throw new AppError('ระบบยังไม่ได้ติดตั้ง กรุณาติดต่อผู้ดูแลระบบ');

  const username = txt(f.username);
  const name = txt(f.name);
  const position = txt(f.position).substring(0, 80);
  const phone = txt(f.phone).replace(/[^\d\-+ ]/g, '').substring(0, 20);
  const reason = txt(f.reason).replace(/\s+/g, ' ').substring(0, 300);
  const role = txt(f.role) === 'Editor' ? 'Editor' : 'Viewer';
  const stores = (Array.isArray(f.stores) ? f.stores : []).map(txt).filter(s => STORES.includes(s));
  const password = String(f.password || '');

  if (!/^[A-Za-z0-9._-]{3,30}$/.test(username)) throw new AppError('ชื่อผู้ใช้ใช้ได้เฉพาะ a-z 0-9 . _ - ยาว 3–30 ตัว');
  if (name.length < 4 || name.length > 80) throw new AppError('กรุณากรอกชื่อ-สกุลให้ครบ');
  if (password.length < 6 || password.length > 100) throw new AppError('รหัสผ่านต้องมีอย่างน้อย 6 ตัวอักษร');
  if (role === 'Editor' && !stores.length) throw new AppError('กรุณาเลือกคลังที่ต้องการบันทึกข้อมูลอย่างน้อย 1 คลัง');

  let rate = { n: 0, until: 0 };
  try { rate = JSON.parse(await getMeta(c, 'ACCREQ', '{}')) || rate; } catch { /* ค่าเสีย — เริ่มนับใหม่ */ }
  const now = Date.now();
  const sent = rate.until > now ? num(rate.n) : 0;
  if (sent >= 10) throw new AppError('มีคำขอเข้ามามากในชั่วโมงนี้ กรุณาลองใหม่ภายหลัง หรือติดต่อผู้ดูแลระบบโดยตรง');

  if (await findUser(c, username)) throw new AppError('ชื่อผู้ใช้ "' + username + '" มีอยู่แล้ว หรือมีคำขอค้างอยู่ — กรุณาเลือกชื่ออื่น');
  const pending = await c.db.prepare('SELECT COUNT(*) AS n FROM users WHERE status = ?').bind(ACCESS_PENDING).first();
  if (pending.n >= 30) throw new AppError('มีคำขอรออนุมัติค้างอยู่มาก กรุณาติดต่อผู้ดูแลระบบโดยตรง');

  const note = 'ขอสิทธิ์ ' + (role === 'Editor' ? 'บันทึกข้อมูล' : 'ดูอย่างเดียว') +
    (phone ? ' · โทร ' + phone : '') + (reason ? ' · ' + reason : '') + ' · ยื่นเมื่อ ' + fmtStamp(nowBkk());
  const salt = makeSalt();
  try {
    await c.db.batch([
      c.db.prepare(
        `INSERT INTO users (username, name, position, role, pass_hash, salt, status, must_change, created_at, stores, request_note)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`
      ).bind(username, name, position, role, await hashPin(password, salt), salt, ACCESS_PENDING, nowBkk(),
        (role === 'Editor' ? stores : [STORE_DEFAULT]).join(','), note),
      setMetaStmt(c, 'ACCREQ', JSON.stringify({ n: sent + 1, until: rate.until > now ? rate.until : now + 3600000 }))
    ]);
  } catch (e) {
    if (/UNIQUE/i.test(String(e.message))) throw new AppError('ชื่อผู้ใช้ "' + username + '" มีอยู่แล้ว หรือมีคำขอค้างอยู่ — กรุณาเลือกชื่ออื่น');
    throw e;
  }
  return {
    ok: true,
    message: 'ส่งคำขอแล้ว — แจ้งผู้ดูแลระบบให้อนุมัติ จากนั้นเข้าสู่ระบบด้วยชื่อผู้ใช้ "' + username + '" และรหัสผ่านที่ตั้งไว้'
  };
}

/* ---------- จัดการผู้ใช้ (Admin) ---------- */

export async function getUsersData(c) {
  assertRole(c, ['Admin']);
  const { results } = await c.db.prepare('SELECT * FROM users ORDER BY id').all();
  return results.map(r => ({
    username: r.username, name: r.name, position: r.position, role: r.role,
    status: r.status, mustChange: r.must_change ? 'ใช่' : 'ไม่',
    createdAt: fmtStamp(r.created_at), lastLogin: fmtStamp(r.last_seen),
    stores: userStores(r.role, r.stores),
    requestNote: r.request_note || ''
  }));
}

export async function saveUser(c, form) {
  assertRole(c, ['Admin']);
  const f = form || {};
  const username = txt(f.username);
  const name = txt(f.name);
  const role = txt(f.role);
  if (!username) throw new AppError('กรุณาระบุชื่อผู้ใช้');
  if (!name) throw new AppError('กรุณาระบุชื่อ-สกุล');
  if (!ROLES.includes(role)) throw new AppError('สิทธิ์ไม่ถูกต้อง');
  const stores = (Array.isArray(f.stores) ? f.stores : txt(f.stores).split(',')).map(txt).filter(s => STORES.includes(s));
  /* ผู้บริหารไม่ได้รับผิดชอบคลังใด (แก้ไขไม่ได้อยู่แล้ว) — ไม่ต้องเลือกคลัง */
  if (role !== 'Admin' && role !== 'Executive' && !stores.length) throw new AppError('กรุณาเลือกคลังที่ผู้ใช้รับผิดชอบอย่างน้อย 1 คลัง');
  const storeText = role === 'Admin' || role === 'Executive' ? STORES.join(',') : stores.join(',');
  const status = txt(f.status) || ACTIVE;

  const found = await findUser(c, username);
  if (found) {
    const stmts = [c.db.prepare('UPDATE users SET name = ?, position = ?, role = ?, status = ?, stores = ? WHERE id = ?')
      .bind(name, txt(f.position), role, status, storeText, found.id)];
    if (txt(f.password)) {
      const salt = makeSalt();
      stmts.push(c.db.prepare('UPDATE users SET pass_hash = ?, salt = ?, must_change = 0 WHERE id = ?')
        .bind(await hashPin(f.password, salt), salt, found.id));
      /* แก้รหัสของตัวเอง: เครื่องนี้ใช้ต่อได้ · ของคนอื่น: ทุกเครื่องต้องล็อกอินใหม่ */
      const self = c.user && c.user.username.toLowerCase() === found.username.toLowerCase();
      stmts.push(revokeStmt(c, found.username, self ? c.token : ''));
    }
    if (txt(f.status) && txt(f.status) !== ACTIVE) stmts.push(revokeStmt(c, found.username));
    stmts.push(...touchStmts(c));
    await c.db.batch(stmts);
    return 'แก้ไขผู้ใช้ ' + username + ' เรียบร้อย';
  }

  if (!/^[A-Za-z0-9._-]{3,30}$/.test(username)) throw new AppError('ชื่อผู้ใช้ใช้ได้เฉพาะ a-z 0-9 . _ - ยาว 3–30 ตัว');
  if (!txt(f.password) || String(f.password).length < 6) throw new AppError('รหัสผ่านต้องมีอย่างน้อย 6 ตัวอักษร');
  const salt = makeSalt();
  await c.db.batch([
    c.db.prepare(
      `INSERT INTO users (username, name, position, role, pass_hash, salt, status, must_change, created_at, stores)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
    ).bind(username, name, txt(f.position), role, await hashPin(f.password, salt), salt, status, nowBkk(), storeText),
    ...touchStmts(c)
  ]);
  return 'เพิ่มผู้ใช้ ' + username + ' เรียบร้อย';
}

/** เปลี่ยนรหัสของตัวเอง — ชื่อผู้ใช้มาจากโทเคน ไม่ใช่จากที่หน้าเว็บส่งมา (อาร์กิวเมนต์แรกคงไว้ตามรูปแบบเดิม) */
export async function changeOwnPassword(c, ignoredUsername, oldPassword, newPassword) {
  if (!c.user) throw loginError('กรุณาเข้าสู่ระบบ');
  const found = await findUser(c, c.user.username);
  if (!found) throw new AppError('ไม่พบผู้ใช้งาน');
  if ((await failCount(c, found.username)) >= FAIL_LIMIT) throw new AppError('ใส่รหัสผ่านผิดหลายครั้งเกินไป กรุณารอ 15 นาทีแล้วลองใหม่');
  if (!sameText(await hashPin(oldPassword, found.salt), found.pass_hash)) {
    await recordFail(c, found.username);
    throw new AppError('รหัสผ่านเดิมไม่ถูกต้อง');
  }
  if (String(newPassword || '').length < 6) throw new AppError('รหัสผ่านใหม่ต้องมีอย่างน้อย 6 ตัวอักษร');
  if (String(newPassword) === String(oldPassword)) throw new AppError('รหัสผ่านใหม่ต้องไม่ซ้ำกับรหัสเดิม');
  const salt = makeSalt();
  await c.db.batch([
    c.db.prepare('DELETE FROM login_fail WHERE username = ?').bind(found.username),
    c.db.prepare('UPDATE users SET pass_hash = ?, salt = ?, must_change = 0 WHERE id = ?').bind(await hashPin(newPassword, salt), salt, found.id),
    revokeStmt(c, found.username, c.token)   // อุปกรณ์อื่นต้องล็อกอินใหม่ เครื่องนี้ใช้ต่อได้
  ]);
  return 'เปลี่ยนรหัสผ่านเรียบร้อย';
}

export async function deleteUser(c, username) {
  const me = assertRole(c, ['Admin']);
  if (txt(username).toLowerCase() === txt(me.username).toLowerCase()) throw new AppError('ลบบัญชีของตัวเองไม่ได้');
  const found = await findUser(c, username);
  if (!found) throw new AppError('ไม่พบผู้ใช้งาน');
  const admins = await c.db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'Admin' AND status = ?").bind(ACTIVE).first();
  if (found.role === 'Admin' && admins.n <= 1) throw new AppError('ต้องมีผู้ดูแลระบบอย่างน้อยหนึ่งคน');
  await c.db.batch([
    revokeStmt(c, found.username),
    c.db.prepare('DELETE FROM users WHERE id = ?').bind(found.id),
    ...touchStmts(c)
  ]);
  return 'ลบผู้ใช้ ' + username + ' เรียบร้อย';
}

/** Admin: อนุมัติ (สถานะ → ใช้งาน) หรือไม่อนุมัติ (ลบคำขอ) — เฉพาะบัญชีที่ยังรออนุมัติ */
export async function decideAccessRequest(c, username, approve) {
  const me = assertRole(c, ['Admin']);
  const found = await findUser(c, username);
  if (!found) throw new AppError('ไม่พบคำขอของ ' + username);
  if (found.status !== ACCESS_PENDING) throw new AppError('บัญชี ' + username + ' ไม่ได้อยู่ในสถานะรออนุมัติแล้ว');
  await c.db.batch([
    approve === true
      ? c.db.prepare('UPDATE users SET status = ? WHERE id = ?').bind(ACTIVE, found.id)
      : c.db.prepare('DELETE FROM users WHERE id = ?').bind(found.id),
    editLogStmt(c, {
      editor: me.name, kind: approve === true ? 'อนุมัติคำขอใช้งาน' : 'ไม่อนุมัติคำขอใช้งาน',
      sheet: 'ผู้ใช้งานระบบ', ref: username, before: ACCESS_PENDING, after: approve === true ? ACTIVE : 'ลบคำขอ'
    }),
    ...touchStmts(c)
  ]);
  return approve === true
    ? 'อนุมัติ ' + username + ' แล้ว — เข้าสู่ระบบด้วยรหัสผ่านที่ตั้งไว้ตอนขอได้ทันที'
    : 'ไม่อนุมัติและลบคำขอของ ' + username + ' แล้ว';
}

/* ---------- งานทุกคืน ---------- */

export async function cleanupSessions(env) {
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM sessions WHERE exp < ?').bind(now),
    env.DB.prepare('DELETE FROM login_fail WHERE until < ?').bind(now)
  ]);
}
