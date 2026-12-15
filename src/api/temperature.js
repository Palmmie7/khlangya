/* อุณหภูมิตู้เย็นและห้องเก็บยา — พอร์ตจาก Environment.gs (+ createDefaultPoints จาก Onboard.gs)
 * ตู้เย็น: ค่าที่ 1 = ช่องธรรมดา ค่าที่ 2 = ช่องแช่แข็ง · ห้องเก็บยา: ค่าที่ 1 = อุณหภูมิห้อง ค่าที่ 2 = ความชื้น
 * ตารางอุณหภูมิใช้ร่วมทั้งหน่วยงาน ไม่มีคอลัมน์ store
 * ระบบเดิมอ้างแถวบันทึกด้วยเลขแถวในชีต (row) — ระบบใหม่ใช้ id ของแถว
 * หน้าบันทึกผ่าน QR (ไม่ต้องเข้าสู่ระบบ) อยู่ใน public.js */

import { AppError, insertRowsStmt, nowBkk, nowMs, num, txt } from '../lib/util.js';
import { POINT_DEFAULTS, POINT_TYPE, SESSIONS, SESSION_TIMES } from '../lib/constants.js';
import { fiscalYearOf, fmtDate, fmtStamp, isoDate, monthKey, monthLabel, parseDate, round2, THAI_MONTHS, todayIso } from '../lib/dates.js';
import { editLogStmt, touchStmts } from '../lib/settings.js';
import { hashPin, makeSalt } from '../lib/crypto.js';
import { assertRole, canEditStore, isFyLocked } from './guard.js';
import { getAppConfig } from './config.js';

const TEMP_SHEET = 'บันทึกอุณหภูมิ';
const THAI_DOW = ['อา.', 'จ.', 'อ.', 'พ.', 'พฤ.', 'ศ.', 'ส.'];
const WEAK_PINS = ['1234', '12345', '123456', '4321', '0000'];
const pad2 = n => String(n).padStart(2, '0');

/* ============ จุดวัด ============ */

/** เวลารอบบันทึก 'รอบเช้า=09:00,รอบบ่าย=15:00' (แทน parseSessionTimes_) */
export function parseSessionTimes(text) {
  const out = Object.assign({}, SESSION_TIMES);
  txt(text).split(',').forEach(part => {
    const m = part.split('=');
    const t = txt(m[1]);
    if (txt(m[0]) && /^\d{1,2}:\d{2}$/.test(t)) out[txt(m[0])] = t.length === 4 ? '0' + t : t;
  });
  return out;
}

function sessionTimesText(form, sessions) {
  const src = form.sessionTimes || {};
  return sessions.map(s => {
    const t = txt(src[s]) || SESSION_TIMES[s] || '';
    const m = t.match(/^(\d{1,2}):(\d{2})$/);
    if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) throw new AppError('เวลา' + s + ' ต้องเป็นแบบ 24 ชั่วโมง เช่น 08:30');
    return s + '=' + (m[1].length === 1 ? '0' : '') + m[1] + ':' + m[2];
  }).join(',');
}

/** แถวจุดวัด → รูปแบบเดิม (แทน pointRowToObj_) */
export function rowToPoint(r) {
  return {
    pointId: txt(r.point_code), type: txt(r.point_type), name: txt(r.name), location: txt(r.location),
    m1Label: txt(r.v1_name), m1Unit: txt(r.v1_unit), m1Min: num(r.v1_min), m1Max: num(r.v1_max),
    use2: txt(r.v2_enabled) === 'ใช่',
    m2Label: txt(r.v2_name), m2Unit: txt(r.v2_unit), m2Min: num(r.v2_min), m2Max: num(r.v2_max),
    sessions: txt(r.rounds) ? txt(r.rounds).split(',').map(s => s.trim()).filter(Boolean) : SESSIONS.slice(),
    hasPin: !!txt(r.pin_hash),
    qrToken: txt(r.qr_token),
    qrEnabled: txt(r.qr_enabled) === 'ใช่',
    status: txt(r.status) || 'ใช้งาน',
    detail: txt(r.detail),
    createdAt: fmtStamp(r.created_at), createdBy: txt(r.created_by),
    updatedAt: fmtStamp(r.updated_at), updatedBy: txt(r.updated_by),
    sessionTimes: parseSessionTimes(r.round_times)
  };
}

export async function getPoints(c, includeInactive) {
  const { results } = await c.db.prepare('SELECT * FROM temp_points ORDER BY id').all();
  return results.map(rowToPoint).filter(p => p.pointId && (includeInactive || p.status === 'ใช้งาน'));
}

async function pointRow(c, pointId) {
  return c.db.prepare('SELECT * FROM temp_points WHERE point_code = ?').bind(txt(pointId)).first();
}

const makeQrToken = () => crypto.randomUUID().replace(/-/g, '').substring(0, 14);
const pointLogStmt = (c, action, code, before, after, by) => c.db.prepare(
  'INSERT INTO point_log (at, action, point_code, before_data, after_data, by_name) VALUES (?, ?, ?, ?, ?, ?)'
).bind(nowBkk(), action, txt(code), txt(before), txt(after), txt(by));

/** ใช้ภายใน — ไม่ตรวจสิทธิ์ (ตัวช่วยตั้งระบบเรียกได้) */
export async function savePointInternal(c, form, operatorName) {
  const type = txt(form.type);
  if (![POINT_TYPE.FRIDGE, POINT_TYPE.ROOM].includes(type)) throw new AppError('ประเภทจุดวัดไม่ถูกต้อง');
  if (!txt(form.name)) throw new AppError('กรุณาระบุชื่อจุดวัด');
  const def = POINT_DEFAULTS[type];
  const pick = (v, d) => (v === '' || v === undefined ? d : num(v));
  const m1Min = pick(form.m1Min, def.m1Min), m1Max = pick(form.m1Max, def.m1Max);
  const use2 = form.use2 === undefined ? def.use2 : (form.use2 === true || form.use2 === 'ใช่');
  const m2Min = pick(form.m2Min, def.m2Min), m2Max = pick(form.m2Max, def.m2Max);
  if (m1Min >= m1Max) throw new AppError('เกณฑ์ต่ำสุดของ "' + (txt(form.m1Label) || def.m1Label) + '" ต้องน้อยกว่าเกณฑ์สูงสุด');
  if (use2 && m2Min >= m2Max) throw new AppError('เกณฑ์ต่ำสุดของ "' + (txt(form.m2Label) || def.m2Label) + '" ต้องน้อยกว่าเกณฑ์สูงสุด');

  const sessions = (form.sessions && form.sessions.length) ? form.sessions.map(txt) : SESSIONS.slice();
  const timesText = sessionTimesText(form, sessions);
  const stamp = nowBkk();
  const body = {
    point_type: type, name: txt(form.name), location: txt(form.location),
    v1_name: txt(form.m1Label) || def.m1Label, v1_unit: txt(form.m1Unit) || def.m1Unit, v1_min: m1Min, v1_max: m1Max,
    v2_enabled: use2 ? 'ใช่' : 'ไม่',
    v2_name: txt(form.m2Label) || def.m2Label, v2_unit: txt(form.m2Unit) || def.m2Unit, v2_min: m2Min, v2_max: m2Max,
    rounds: sessions.join(','),
    qr_enabled: form.qrEnabled === false ? 'ไม่' : 'ใช่', status: txt(form.status) || 'ใช้งาน', detail: txt(form.detail),
    round_times: timesText
  };
  const pointId = txt(form.pointId);
  const cur = pointId ? await pointRow(c, pointId) : null;
  if (cur) {
    const set = Object.assign({}, body, { updated_at: stamp, updated_by: operatorName });
    const cols = Object.keys(set);
    const after = rowToPoint(Object.assign({}, cur, set));
    await c.db.batch([
      c.db.prepare(`UPDATE temp_points SET ${cols.map(k => k + ' = ?').join(', ')} WHERE point_code = ?`).bind(...cols.map(k => set[k]), pointId),
      pointLogStmt(c, 'แก้ไขจุดวัด', pointId, JSON.stringify(rowToPoint(cur)), JSON.stringify(after), operatorName),
      ...touchStmts(c)
    ]);
    return pointId;
  }
  /* รหัสใหม่ FR-01 / RM-01 — ชนกับอีกเครื่อง (point_code UNIQUE) ลองเลขถัดไป */
  const prefix = type === POINT_TYPE.FRIDGE ? 'FR' : 'RM';
  const { results } = await c.db.prepare('SELECT point_code FROM temp_points WHERE point_code LIKE ?').bind(prefix + '-%').all();
  let max = 0;
  results.forEach(r => { max = Math.max(max, parseInt(String(r.point_code).substring(3), 10) || 0); });
  for (let attempt = 0; attempt < 3; attempt++) {
    const id = prefix + '-' + String(max + 1 + attempt).padStart(2, '0');
    const row = Object.assign({ point_code: id, pin_hash: '', pin_salt: '', qr_token: makeQrToken(), created_at: stamp, created_by: operatorName, updated_at: '', updated_by: '' }, body);
    const cols = Object.keys(row);
    try {
      await c.db.batch([
        c.db.prepare(`INSERT INTO temp_points (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).bind(...cols.map(k => row[k])),
        pointLogStmt(c, 'เพิ่มจุดวัด', id, '', txt(form.name), operatorName),
        ...touchStmts(c)
      ]);
      return id;
    } catch (e) {
      if (/UNIQUE/i.test(String(e.message))) continue;
      throw e;
    }
  }
  throw new AppError('มีการเพิ่มจุดวัดพร้อมกันหลายครั้ง กรุณาลองใหม่');
}

export async function savePoint(c, form) {
  const me = assertRole(c, ['Admin']);
  const id = await savePointInternal(c, form || {}, me.name);
  return 'บันทึกจุดวัด ' + id + ' เรียบร้อย';
}

export async function deletePoint(c, pointId) {
  const me = assertRole(c, ['Admin']);
  if (!(await pointRow(c, pointId))) throw new AppError('ไม่พบจุดวัด');
  if (await c.db.prepare('SELECT 1 FROM temp_logs WHERE point_code = ? LIMIT 1').bind(txt(pointId)).first()) {
    throw new AppError('จุดนี้มีประวัติการบันทึกแล้ว ลบไม่ได้ — ให้เปลี่ยนสถานะเป็น "เลิกใช้งาน" แทน');
  }
  await c.db.batch([
    c.db.prepare('DELETE FROM temp_points WHERE point_code = ?').bind(txt(pointId)),
    pointLogStmt(c, 'ลบจุดวัด', pointId, '', '', me.name),
    ...touchStmts(c)
  ]);
  return 'ลบจุดวัดเรียบร้อย';
}

/** สร้างจุดวัดตั้งต้น (ตู้เย็นวัคซีน + ห้องเก็บยา) ถ้ายังไม่มี — ตัวช่วยตั้งระบบ (แทน createDefaultPoints) */
export async function createDefaultPoints(c) {
  const me = assertRole(c, ['Admin']);
  const existing = await getPoints(c, false);
  const made = [];
  const detail = 'สร้างอัตโนมัติจากตัวช่วยตั้งระบบ — แก้ชื่อและเกณฑ์ได้';
  if (!existing.some(p => p.type === 'ตู้เย็น')) {
    await savePointInternal(c, {
      type: 'ตู้เย็น', name: 'ตู้เย็นวัคซีน 1', location: 'ห้องเก็บยา',
      m1Label: 'อุณหภูมิช่องธรรมดา', m1Unit: '°C', m1Min: 2, m1Max: 8,
      use2: true, m2Label: 'อุณหภูมิช่องแช่แข็ง', m2Unit: '°C', m2Min: -25, m2Max: -15,
      sessions: SESSIONS.slice(), qrEnabled: true, status: 'ใช้งาน', detail
    }, me.name);
    made.push('ตู้เย็นวัคซีน 1');
  }
  if (!existing.some(p => p.type === 'ห้องเก็บยา')) {
    await savePointInternal(c, {
      type: 'ห้องเก็บยา', name: 'ห้องเก็บยา', location: 'อาคารบริการ',
      m1Label: 'อุณหภูมิห้อง', m1Unit: '°C', m1Min: 15, m1Max: 30,
      use2: true, m2Label: 'ความชื้นสัมพัทธ์', m2Unit: '%RH', m2Min: 0, m2Max: 70,
      sessions: SESSIONS.slice(), qrEnabled: true, status: 'ใช้งาน', detail
    }, me.name);
    made.push('ห้องเก็บยา');
  }
  return made.length ? 'สร้างจุดวัดให้แล้ว: ' + made.join(' และ ') + ' — อย่าลืมตั้ง PIN และพิมพ์ QR' : 'มีจุดวัดอยู่แล้ว ไม่ได้สร้างเพิ่ม';
}

/* ============ PIN และ QR ============ */

function assertPinRules(p, extraWeak) {
  if (!/^\d{4,6}$/.test(p)) throw new AppError('PIN ต้องเป็นตัวเลข 4–6 หลัก');
  if (/^(\d)\1+$/.test(p)) throw new AppError('PIN ต้องไม่เป็นเลขซ้ำกันทั้งหมด');
  if (WEAK_PINS.concat(extraWeak || []).includes(p)) throw new AppError('PIN นี้เดาง่ายเกินไป กรุณาตั้งใหม่');
}

export async function setPointPin(c, pointId, pin) {
  const me = assertRole(c, ['Admin']);
  const p = String(pin || '');
  assertPinRules(p);
  if (!(await pointRow(c, pointId))) throw new AppError('ไม่พบจุดวัด');
  const salt = makeSalt();
  await c.db.batch([
    c.db.prepare('UPDATE temp_points SET pin_hash = ?, pin_salt = ? WHERE point_code = ?').bind(await hashPin(p, salt), salt, txt(pointId)),
    pointLogStmt(c, 'ตั้ง PIN ใหม่', pointId, '', '', me.name),
    ...touchStmts(c)
  ]);
  return 'ตั้ง PIN ของจุด ' + pointId + ' เรียบร้อย';
}

/** ที่อยู่หน้าบันทึกผ่าน QR — รูปแบบ ?p=t&k=โทเคน เหมือนระบบเดิม (ที่อยู่ของ Worker แทนเว็บแอป /exec) */
const qrUrl = (c, token) => (c.origin ? c.origin + '/?p=t&k=' + token : '');

export async function regenerateQrToken(c, pointId) {
  const me = assertRole(c, ['Admin']);
  if (!(await pointRow(c, pointId))) throw new AppError('ไม่พบจุดวัด');
  await c.db.batch([
    c.db.prepare('UPDATE temp_points SET qr_token = ? WHERE point_code = ?').bind(makeQrToken(), txt(pointId)),
    pointLogStmt(c, 'สร้างโทเคน QR ใหม่', pointId, '', '', me.name),
    ...touchStmts(c)
  ]);
  return getPointQrInfo(c, pointId);
}

/** ข้อมูลสร้าง QR และพิมพ์ป้ายติดหน้าตู้ */
export async function getPointQrInfo(c, pointId) {
  const r = await pointRow(c, pointId);
  if (!r) throw new AppError('ไม่พบจุดวัด');
  const p = rowToPoint(r);
  return { point: p, url: qrUrl(c, p.qrToken), baseUrl: c.origin || '', org: await getAppConfig(c) };
}

export async function getAllQrInfo(c) {
  assertRole(c, ['Admin', 'Editor', 'Viewer']);
  const [org, points] = await Promise.all([getAppConfig(c), getPoints(c, false)]);
  return { baseUrl: c.origin || '', org, points: points.map(p => ({ point: p, url: qrUrl(c, p.qrToken) })) };
}

export function qrLogStmt(c, pointId, pointName, result, byName, detail) {
  return c.db.prepare('INSERT INTO qr_log (at, point_code, point_name, result, recorder_name, detail) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(nowBkk(), txt(pointId), txt(pointName), txt(result), txt(byName), txt(detail));
}

export async function getQrLog(c, limit) {
  assertRole(c, ['Admin']);
  const max = Math.min(Math.max(num(limit) || 100, 1), 500);
  const { results } = await c.db.prepare('SELECT * FROM qr_log ORDER BY id DESC LIMIT ?').bind(max).all();
  return results.map(r => ({
    at: fmtStamp(r.at), pointId: txt(r.point_code), pointName: txt(r.point_name),
    result: txt(r.result), by: txt(r.recorder_name), detail: txt(r.detail)
  }));
}

/* ============ ผู้บันทึกอุณหภูมิ (PIN ส่วนตัว — สแกน QR ใส่ PIN ระบบรู้ว่าใครบันทึก) ============ */

const rowToRecorder = r => ({
  recorderId: txt(r.recorder_code), name: txt(r.name), position: txt(r.position),
  hasPin: !!txt(r.pin_hash), status: txt(r.status) || 'ใช้งาน',
  count: num(r.record_count), lastAt: fmtStamp(r.last_record_at),
  createdAt: fmtStamp(r.created_at), createdBy: txt(r.created_by)
});

export async function getRecorders(c, includeInactive) {
  const { results } = await c.db.prepare('SELECT * FROM temp_recorders ORDER BY id').all();
  return results.map(rowToRecorder).filter(r => r.recorderId && (includeInactive || r.status === 'ใช้งาน'));
}

export async function saveRecorder(c, form) {
  const me = assertRole(c, ['Admin']);
  const f = form || {};
  const name = txt(f.name);
  if (!name) throw new AppError('กรุณาระบุชื่อ-สกุลผู้บันทึก');
  let id = txt(f.recorderId);
  const all = await getRecorders(c, true);
  const cur = id ? all.find(r => r.recorderId === id) : null;
  const dup = all.find(r => r.name === name && r.recorderId !== id);
  if (dup) throw new AppError('มีผู้บันทึกชื่อนี้อยู่แล้ว (' + dup.recorderId + ')');
  if (cur) {
    await c.db.batch([
      c.db.prepare('UPDATE temp_recorders SET name = ?, position = ?, status = ? WHERE recorder_code = ?').bind(name, txt(f.position), txt(f.status) || 'ใช้งาน', id),
      ...touchStmts(c)
    ]);
    return 'แก้ไขผู้บันทึก ' + name + ' เรียบร้อย';
  }
  let max = 0;
  all.forEach(r => { const m = r.recorderId.match(/^RC-(\d+)$/); if (m) max = Math.max(max, parseInt(m[1], 10)); });
  for (let attempt = 0; attempt < 3; attempt++) {
    id = 'RC-' + String(max + 1 + attempt).padStart(2, '0');
    try {
      await c.db.batch([
        c.db.prepare(`INSERT INTO temp_recorders (recorder_code, name, position, pin_hash, pin_salt, status, record_count, last_record_at, created_at, created_by)
          VALUES (?, ?, ?, '', '', ?, 0, '', ?, ?)`).bind(id, name, txt(f.position), txt(f.status) || 'ใช้งาน', nowBkk(), me.name),
        ...touchStmts(c)
      ]);
      return 'เพิ่มผู้บันทึก ' + name + ' เรียบร้อย (' + id + ') — อย่าลืมตั้ง PIN ให้ด้วย';
    } catch (e) {
      if (/UNIQUE/i.test(String(e.message))) continue;
      throw e;
    }
  }
  throw new AppError('มีการเพิ่มผู้บันทึกพร้อมกันหลายครั้ง กรุณาลองใหม่');
}

export async function deleteRecorder(c, recorderId) {
  assertRole(c, ['Admin']);
  const r = await c.db.prepare('DELETE FROM temp_recorders WHERE recorder_code = ?').bind(txt(recorderId)).run();
  if (!r.meta || !r.meta.changes) throw new AppError('ไม่พบผู้บันทึก');
  await c.db.batch(touchStmts(c));
  return 'ลบผู้บันทึกเรียบร้อย (ประวัติที่เคยบันทึกไว้ยังอยู่ครบ)';
}

/** หาว่า PIN นี้เป็นของผู้บันทึกคนไหน (เฉพาะที่ใช้งาน) — null ถ้าไม่ตรงใคร */
export async function identifyRecorderByPin(c, pin) {
  const p = String(pin || '');
  if (!p) return null;
  const { results } = await c.db.prepare(`SELECT recorder_code, name, position, pin_hash, pin_salt FROM temp_recorders
      WHERE pin_hash <> '' AND pin_salt <> '' AND status = 'ใช้งาน' ORDER BY id`).all();
  for (const r of results) {
    if (await hashPin(p, r.pin_salt) === r.pin_hash) return { recorderId: txt(r.recorder_code), name: txt(r.name), position: txt(r.position) };
  }
  return null;
}

/** ตั้ง PIN ส่วนตัว — ต้องไม่ซ้ำกับของคนอื่น เพราะระบบใช้ PIN ระบุตัวคน */
export async function setRecorderPin(c, recorderId, pin) {
  assertRole(c, ['Admin']);
  const p = String(pin || '');
  assertPinRules(p, ['1122', '2580']);
  const r = await c.db.prepare('SELECT name FROM temp_recorders WHERE recorder_code = ?').bind(txt(recorderId)).first();
  if (!r) throw new AppError('ไม่พบผู้บันทึก');
  const clash = await identifyRecorderByPin(c, p);
  if (clash && clash.recorderId !== txt(recorderId)) throw new AppError('PIN นี้ซ้ำกับของ ' + clash.name + ' กรุณาเลือกเลขอื่น');
  const salt = makeSalt();
  await c.db.batch([
    c.db.prepare('UPDATE temp_recorders SET pin_hash = ?, pin_salt = ? WHERE recorder_code = ?').bind(await hashPin(p, salt), salt, txt(recorderId)),
    ...touchStmts(c)
  ]);
  return 'ตั้ง PIN ให้ ' + txt(r.name) + ' เรียบร้อย';
}

export const bumpRecorderStmt = (c, recorderId) =>
  c.db.prepare('UPDATE temp_recorders SET record_count = record_count + 1, last_record_at = ? WHERE recorder_code = ?').bind(nowBkk(), txt(recorderId));

/* ============ บันทึกอุณหภูมิ ============ */

export function valueStatus(value, min, max) {
  const v = Number(value);
  if (!isFinite(v)) return 'ไม่ระบุ';
  if (v < min) return 'ต่ำกว่าเกณฑ์';
  if (v > max) return 'สูงกว่าเกณฑ์';
  return 'ปกติ';
}

/** เดือนที่ปิดยอด หรืออยู่ในปีงบที่ล็อก บันทึก/แก้ย้อนหลังไม่ได้ (แทน tempMonthLock_) */
async function tempMonthLock(c, v) {
  const d = parseDate(v);
  if (!d) return '';
  const m = monthKey(v);
  if (await c.db.prepare('SELECT 1 FROM monthly_value WHERE store = ? AND month = ?').bind(c.store, m).first()) return 'เดือน ' + monthLabel(m) + ' ปิดยอดแล้ว';
  const fy = fiscalYearOf(v);
  if (await isFyLocked(c, fy)) return 'ปีงบ ' + fy + ' ปิดยอดแล้ว';
  return '';
}
async function assertTempMonthOpen(c, v) {
  const why = await tempMonthLock(c, v);
  if (why) throw new AppError(why + ' — แก้ไขหรือบันทึกย้อนหลังในเดือนนี้ไม่ได้');
}

/** ตรวจค่า → สถานะ (ใช้ทั้งบันทึกใหม่และแก้) */
function checkValues(point, form, strictBlank) {
  const v1 = Number(form.value1);
  if (!isFinite(v1) || (strictBlank && txt(form.value1) === '')) throw new AppError('กรุณากรอก' + point.m1Label);
  if (v1 < point.m1Min - 50 || v1 > point.m1Max + 50) throw new AppError(point.m1Label + ' ที่กรอก (' + v1 + ') ผิดปกติมาก' + (strictBlank ? '' : ' กรุณาตรวจสอบอีกครั้ง'));
  let v2 = null;
  if (point.use2) {
    v2 = Number(form.value2);
    if (!isFinite(v2) || (strictBlank && txt(form.value2) === '')) throw new AppError('กรุณากรอก' + point.m2Label);
    if (v2 < point.m2Min - 50 || v2 > point.m2Max + 50) throw new AppError(point.m2Label + ' ที่กรอก (' + v2 + ') ผิดปกติมาก' + (strictBlank ? '' : ' กรุณาตรวจสอบอีกครั้ง'));
  }
  const s1 = valueStatus(v1, point.m1Min, point.m1Max);
  const s2 = point.use2 ? valueStatus(v2, point.m2Min, point.m2Max) : '';
  const overall = (s1 === 'ปกติ' && (!point.use2 || s2 === 'ปกติ')) ? 'ปกติ' : 'ผิดเกณฑ์';
  if (overall !== 'ปกติ' && !txt(form.note)) throw new AppError('ค่าที่วัดได้อยู่นอกเกณฑ์ กรุณาระบุการแก้ไขที่ดำเนินการในช่องหมายเหตุ');
  return { v1, v2, s1, s2, overall };
}

/**
 * บันทึกค่าหนึ่งรอบ (แทน saveTemperatureInternal_) — form = { pointId, date, time, session, value1, value2, note }
 * channel = 'ระบบ' / 'QR' / 'บันทึกย้อนหลัง' · extra = คำสั่งที่ต้องเขียนพร้อมกัน (หรือฟังก์ชันรับผลตรวจค่า → คำสั่ง)
 * กันบันทึกซ้ำรอบเดียวกันของวันเดียวกันในคำสั่งเขียนเลย (สองเครื่องกดพร้อมกันก็ไม่ซ้ำ)
 */
export async function saveTemperatureInternal(c, form, operatorName, channel, extra) {
  const r = await pointRow(c, form.pointId);
  const point = r ? rowToPoint(r) : null;
  if (!point) throw new AppError('ไม่พบจุดวัด');
  if (point.status !== 'ใช้งาน') throw new AppError('จุดวัดนี้เลิกใช้งานแล้ว');
  if (!parseDate(form.date)) throw new AppError('กรุณาระบุวันที่ตรวจวัด');
  const dateIso = isoDate(form.date);
  const timeText = txt(form.time);
  const tm = timeText.match(/^(\d{1,2}):(\d{2})$/);
  if (!tm || Number(tm[1]) > 23 || Number(tm[2]) > 59) throw new AppError('กรุณาระบุเวลาแบบ 24 ชั่วโมง เช่น 08:30');
  const session = txt(form.session);
  if (!point.sessions.includes(session)) throw new AppError('รอบบันทึกต้องเป็น: ' + point.sessions.join(' หรือ '));
  await assertTempMonthOpen(c, dateIso);
  const measuredAt = Date.parse(`${dateIso}T${pad2(tm[1])}:${tm[2]}:00+07:00`);
  if (measuredAt > nowMs() + 5 * 60000) throw new AppError('ลงวันเวลาล่วงหน้าไม่ได้');
  const v = checkValues(point, form, false);
  const dayText = fmtDate(dateIso);
  const name = txt(operatorName) || 'ไม่ระบุผู้บันทึก';
  await assertNotRecorded(c, { pointId: point.pointId, session, date: dateIso });
  const extraStmts = typeof extra === 'function' ? extra(v) : (extra || []);

  const res = await c.db.batch([
    c.db.prepare(`INSERT INTO temp_logs (date, time, session, point_type, point_code, point_name, location, v1_name, v1, v1_unit, v1_status,
        v2_name, v2, v2_unit, v2_status, status, note, recorded_by, channel, recorded_at)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE NOT EXISTS (SELECT 1 FROM temp_logs WHERE point_code = ? AND session = ? AND date = ?)`).bind(
      dateIso, timeText, session, point.type, point.pointId, point.name, point.location,
      point.m1Label, v.v1, point.m1Unit, v.s1,
      point.use2 ? point.m2Label : '', point.use2 ? v.v2 : null, point.use2 ? point.m2Unit : '', v.s2,
      v.overall, txt(form.note), name, channel, nowBkk(),
      point.pointId, session, dateIso),
    ...extraStmts,
    ...touchStmts(c)
  ]);
  if (!res[0].meta || !res[0].meta.changes) {
    /* อีกเครื่องบันทึกรอบนี้ไปก่อนเสี้ยววินาที — ไม่ได้แทรกแถวซ้ำ (ตัวนับสถิติผู้บันทึกอาจเพิ่มไป 1 ครั้ง) */
    throw new AppError('จุดนี้บันทึก' + session + 'ของวันที่ ' + dayText + ' ไปแล้ว');
  }
  return { message: 'บันทึก ' + point.name + ' ' + session + ' เวลา ' + timeText + ' น. เรียบร้อย', overall: v.overall, status1: v.s1, status2: v.s2 };
}

/** ตรวจซ้ำก่อนเขียน — คำสั่งพ่วงในชุดเดียวกันจะไม่ถูกเขียนถ้ารอบนี้บันทึกแล้ว (ใช้ก่อน saveTemperatureInternal ที่มีคำสั่งพ่วง) */
async function assertNotRecorded(c, form) {
  const dateIso = isoDate(form.date);
  if (!dateIso) return;
  const hit = await c.db.prepare('SELECT 1 FROM temp_logs WHERE point_code = ? AND session = ? AND date = ?')
    .bind(txt(form.pointId), txt(form.session), dateIso).first();
  if (hit) throw new AppError('จุดนี้บันทึก' + txt(form.session) + 'ของวันที่ ' + fmtDate(dateIso) + ' ไปแล้ว');
}

/** บันทึกจากในระบบ — ระบุผู้บันทึกจริงได้ ถ้าเจ้าหน้าที่คนอื่นเป็นคนไปวัดมา */
export async function saveTemperature(c, form) {
  const me = assertRole(c, ['Viewer', 'Editor', 'Admin']);
  if (me.role === 'Executive') throw new AppError('สิทธิ์ผู้บริหารดูข้อมูลได้อย่างเดียว — บันทึกอุณหภูมิไม่ได้');
  const f = form || {};
  let byName = me.name, recorderId = '';
  if (txt(f.recorderId)) {
    const rec = (await getRecorders(c, true)).find(r => r.recorderId === txt(f.recorderId));
    if (!rec) throw new AppError('ไม่พบผู้บันทึกที่เลือก');
    byName = rec.name;
    recorderId = rec.recorderId;
  } else if (txt(f.recorderName)) byName = txt(f.recorderName);
  return saveTemperatureInternal(c, f, byName, 'ระบบ', recorderId ? [bumpRecorderStmt(c, recorderId)] : []);
}

const rowToRecord = r => ({
  date: fmtDate(r.date), time: txt(r.time), session: txt(r.session),
  type: txt(r.point_type), pointId: txt(r.point_code), pointName: txt(r.point_name), location: txt(r.location),
  m1Label: txt(r.v1_name), v1: num(r.v1), m1Unit: txt(r.v1_unit), s1: txt(r.v1_status),
  m2Label: txt(r.v2_name), v2: r.v2 === null || r.v2 === '' ? null : num(r.v2), m2Unit: txt(r.v2_unit), s2: txt(r.v2_status),
  overall: txt(r.status), note: txt(r.note), by: txt(r.recorded_by), channel: txt(r.channel), savedAt: fmtStamp(r.recorded_at)
});

export async function getTemperatureRecords(c, limit, pointId) {
  const max = Math.min(Math.max(num(limit) || 100, 1), 1000);
  const st = txt(pointId)
    ? c.db.prepare('SELECT * FROM temp_logs WHERE point_code = ? ORDER BY id DESC LIMIT ?').bind(txt(pointId), max)
    : c.db.prepare('SELECT * FROM temp_logs ORDER BY id DESC LIMIT ?').bind(max);
  return (await st.all()).results.map(rowToRecord);
}

/** สถานะการบันทึกวันนี้ของทุกจุด — รอบที่ยังขาด และค่าล่าสุด */
export async function getTodayTemperatureStatus(c) {
  const today = todayIso();
  const [points, { results: todayRows }, { results: lastRows }] = await Promise.all([
    getPoints(c, false),
    c.db.prepare('SELECT point_code, session FROM temp_logs WHERE date = ? ORDER BY id').bind(today).all(),
    c.db.prepare(`SELECT t.* FROM temp_logs t JOIN (SELECT point_code, MAX(id) AS id FROM temp_logs GROUP BY point_code) l ON l.id = t.id`).all()
  ]);
  const lastBy = {};
  lastRows.forEach(r => { lastBy[r.point_code] = r; });
  return points.map(p => {
    const doneSessions = todayRows.filter(r => r.point_code === p.pointId).map(r => txt(r.session));
    const last = lastBy[p.pointId];
    return {
      pointId: p.pointId, type: p.type, name: p.name, location: p.location,
      m1Label: p.m1Label, m1Unit: p.m1Unit, m1Min: p.m1Min, m1Max: p.m1Max,
      use2: p.use2, m2Label: p.m2Label, m2Unit: p.m2Unit, m2Min: p.m2Min, m2Max: p.m2Max,
      sessions: p.sessions, sessionTimes: p.sessionTimes, doneSessions,
      missingSessions: p.sessions.filter(s => doneSessions.indexOf(s) === -1),
      hasPin: p.hasPin, qrEnabled: p.qrEnabled,
      last: last ? {
        date: fmtDate(last.date), time: txt(last.time), session: txt(last.session),
        v1: num(last.v1), s1: txt(last.v1_status),
        v2: last.v2 === null || last.v2 === '' ? null : num(last.v2), s2: txt(last.v2_status),
        overall: txt(last.status), by: txt(last.recorded_by), channel: txt(last.channel)
      } : null
    };
  });
}

/** อุณหภูมิย้อนหลัง N วันของทุกจุด (ค่าที่ 1 เฉลี่ยรายวัน) — กราฟเส้นบนแดชบอร์ด (แทน temperatureWeek_) */
export async function temperatureWeek(c, days) {
  const n = Math.min(Math.max(num(days) || 7, 3), 31);
  const t0 = Date.parse(todayIso() + 'T00:00:00Z');
  const keys = [], labels = [];
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(t0 - i * 86400000);
    keys.push(d.toISOString().slice(0, 10));
    labels.push(d.getUTCDate() + '/' + (d.getUTCMonth() + 1));
  }
  const [points, { results }] = await Promise.all([
    getPoints(c, false),
    c.db.prepare(`SELECT point_code, date, SUM(COALESCE(v1, 0)) AS s, COUNT(*) AS n FROM temp_logs
                   WHERE date >= ? AND date <= ? GROUP BY point_code, date`).bind(keys[0], keys[keys.length - 1]).all()
  ]);
  const bucket = {};
  results.forEach(r => { bucket[r.point_code + '|' + isoDate(r.date)] = r; });
  return {
    labels,
    points: points.map(p => ({
      pointId: p.pointId, name: p.name, type: p.type,
      unit: p.m1Unit, min: p.m1Min, max: p.m1Max,
      values: keys.map(k => { const b = bucket[p.pointId + '|' + k]; return b ? round2(b.s / b.n) : null; }),
      missing: keys.filter(k => !bucket[p.pointId + '|' + k]).length
    }))
  };
}

/* ============ กราฟและรายงานรายเดือน (คำนวณในเบราว์เซอร์ — local-api.js) ============ */

/** กราฟอุณหภูมิย้อนหลังของจุดหนึ่ง — days = 0 คือทั้งหมด */
export async function getTemperatureChart(c, pointId, days) {
  const raw = num(days);
  const all = raw === 0;
  const back = all ? 0 : Math.min(Math.max(raw || 30, 1), 3650);
  const point = (await getPoints(c, true)).find(p => p.pointId === txt(pointId));
  if (!point) throw new AppError('ไม่พบจุดวัด');
  /* ระบบเดิมตัดที่ "เวลานี้ของ N วันก่อน" วันแรกของช่วงจึงไม่ถูกนับ — วันที่ต้องมากกว่าวันตัด */
  const cutoff = new Date(Date.parse(todayIso() + 'T00:00:00Z') - back * 86400000).toISOString().slice(0, 10);
  const { results } = await c.db.prepare(`SELECT date, time, v1, v2, status FROM temp_logs WHERE point_code = ? AND date <> ''
      ${all ? '' : 'AND date > ?'} ORDER BY id`).bind(...(all ? [point.pointId] : [point.pointId, cutoff])).all();
  const rows = results.map(r => ({
    label: fmtDate(r.date) + ' ' + txt(r.time),
    sortKey: Date.parse(isoDate(r.date) + 'T00:00:00+07:00'),
    time: txt(r.time),
    v1: num(r.v1), v2: r.v2 === null || r.v2 === '' ? null : num(r.v2),
    overall: txt(r.status)
  })).sort((a, b) => a.sortKey - b.sortKey || String(a.time).localeCompare(String(b.time)));
  return {
    point, rows, days: back, all,
    rangeLabel: all ? 'ทั้งหมดที่บันทึกไว้' : 'ย้อนหลัง ' + back + ' วัน',
    outCount: rows.filter(r => r.overall !== 'ปกติ').length
  };
}

const daysIn = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();

/** สรุปการบันทึกรายเดือนของแต่ละจุด สำหรับรายงานส่งตรวจประเมิน */
export async function getTemperatureMonthlyReport(c, month) {
  const m = txt(month) || monthKey(todayIso());
  const [points, { results: rows }] = await Promise.all([
    getPoints(c, true),
    c.db.prepare('SELECT * FROM temp_logs WHERE substr(date, 1, 7) = ? ORDER BY id').bind(m).all()
  ]);
  const days = daysIn(Number(m.substring(0, 4)), Number(m.substring(5, 7)));
  return {
    month: m, label: monthLabel(m), daysInMonth: days,
    points: points.map(p => {
      const mine = rows.filter(r => txt(r.point_code) === p.pointId);
      const expected = days * p.sessions.length;
      const abnormal = mine.filter(r => txt(r.status) !== 'ปกติ');
      return {
        pointId: p.pointId, name: p.name, type: p.type, sessions: p.sessions,
        expected, recorded: mine.length,
        percent: expected ? Math.round((mine.length / expected) * 100) : 0,
        abnormal: abnormal.length,
        abnormalRows: abnormal.map(r => ({
          date: fmtDate(r.date), time: txt(r.time), session: txt(r.session),
          v1: num(r.v1), s1: txt(r.v1_status),
          v2: r.v2 === null || r.v2 === '' ? null : num(r.v2), s2: txt(r.v2_status),
          note: txt(r.note), by: txt(r.recorded_by)
        }))
      };
    })
  };
}

const vOrNull = v => (v === null || v === undefined || v === '' ? null : num(v));

/** แบบบันทึกอุณหภูมิรายเดือน — ตารางวันที่ 1..สิ้นเดือน × รอบ เหมือนแบบฟอร์มกระดาษ (ช่องที่ขาดเว้นว่าง) */
export async function getTempLogSheet(c, month, pointId) {
  const m = txt(month) || monthKey(todayIso());
  const mm = m.match(/^(\d{4})-(\d{2})$/);
  if (!mm) throw new AppError('เดือนไม่ถูกต้อง');
  const year = Number(mm[1]), mon = Number(mm[2]);
  const days = daysIn(year, mon);
  const want = txt(pointId);
  const [allPoints, { results: all }] = await Promise.all([
    getPoints(c, true),
    c.db.prepare('SELECT * FROM temp_logs WHERE substr(date, 1, 7) = ? ORDER BY id').bind(m).all()
  ]);
  const points = allPoints.filter(p => !want || p.pointId === want);
  if (!points.length) throw new AppError('ไม่พบจุดวัดที่เลือก');

  const out = points.map(p => {
    const mine = all.filter(r => txt(r.point_code) === p.pointId);
    const cell = {};
    mine.forEach(r => {
      const d = parseDate(r.date);
      if (!d) return;
      cell[d.d + '|' + txt(r.session)] = {
        time: txt(r.time), v1: vOrNull(r.v1), s1: txt(r.v1_status), v2: vOrNull(r.v2), s2: txt(r.v2_status),
        overall: txt(r.status), note: txt(r.note), by: txt(r.recorded_by), channel: txt(r.channel), row: r.id
      };
    });
    const dayRows = [];
    let miss = 0;
    for (let d = 1; d <= days; d++) {
      const dow = new Date(Date.UTC(year, mon - 1, d)).getUTCDay();
      const cells = p.sessions.map(s => { const x = cell[d + '|' + s]; if (!x) miss++; return x || null; });
      dayRows.push({
        day: d, dateText: pad2(d) + '/' + pad2(mon) + '/' + year, dow: THAI_DOW[dow], weekend: dow === 0 || dow === 6,
        cells,
        note: cells.filter(x => x && txt(x.note)).map(x => txt(x.note)).join(' / '),
        abnormal: cells.some(x => x && x.overall && x.overall !== 'ปกติ')
      });
    }
    const v1s = mine.map(r => num(r.v1)).filter(v => isFinite(v));
    const v2s = p.use2 ? mine.map(r => num(r.v2)).filter(v => isFinite(v)) : [];
    const abnormal = mine.filter(r => txt(r.status) !== 'ปกติ');
    const expected = days * p.sessions.length;
    const byMap = {};
    mine.forEach(r => { const n = txt(r.recorded_by); if (n) byMap[n] = (byMap[n] || 0) + 1; });
    return {
      pointId: p.pointId, name: p.name, type: p.type, location: p.location,
      sessions: p.sessions, sessionTimes: p.sessionTimes,
      m1Label: p.m1Label, m1Unit: p.m1Unit, m1Min: p.m1Min, m1Max: p.m1Max,
      use2: p.use2, m2Label: p.m2Label, m2Unit: p.m2Unit, m2Min: p.m2Min, m2Max: p.m2Max,
      status: p.status,
      days: dayRows,
      expected, recorded: mine.length, missing: miss,
      percent: expected ? Math.round((mine.length / expected) * 100) : 0,
      abnormal: abnormal.length,
      v1Min: v1s.length ? Math.min(...v1s) : null,
      v1Max: v1s.length ? Math.max(...v1s) : null,
      v1Avg: v1s.length ? round2(v1s.reduce((a, b) => a + b, 0) / v1s.length) : null,
      v2Min: v2s.length ? Math.min(...v2s) : null,
      v2Max: v2s.length ? Math.max(...v2s) : null,
      v2Avg: v2s.length ? round2(v2s.reduce((a, b) => a + b, 0) / v2s.length) : null,
      recorders: Object.keys(byMap).sort((a, b) => byMap[b] - byMap[a]).map(n => ({ name: n, count: byMap[n] })),
      /* รายการที่ผิดเกณฑ์ พร้อมการแก้ไข — แนบท้ายแบบฟอร์มตามระบบลูกโซ่ความเย็น */
      issues: abnormal.map(r => ({
        date: fmtDate(r.date), time: txt(r.time), session: txt(r.session),
        v1: vOrNull(r.v1), s1: txt(r.v1_status), v2: vOrNull(r.v2), s2: txt(r.v2_status),
        note: txt(r.note), by: txt(r.recorded_by)
      }))
    };
  });
  return { month: m, label: monthLabel(m), daysInMonth: days, monthName: THAI_MONTHS[mon - 1], yearBE: year + 543, points: out };
}

/** แบบบันทึกรายเดือน + สิทธิ์แก้ (Editor/Admin ที่รับผิดชอบคลัง และเดือนยังไม่ล็อก) */
export async function getTempMonthEditor(c, month, pointId) {
  const s = await getTempLogSheet(c, month, pointId);
  const u = c.user || {};
  s.lock = await tempMonthLock(c, s.month + '-01');
  s.canEdit = (u.role === 'Admin' || u.role === 'Editor') && canEditStore(u, c.store) && !s.lock;
  return s;
}

/* ============ บันทึก/แก้/ลบรายช่อง (หน้าแบบบันทึกรายเดือน) ============ */

/** บันทึกช่องว่าง หรือแก้ช่องที่มีค่าแล้ว (form.row) — ใช้ตัวบันทึกหลายช่องกับช่องเดียว */
export async function saveTempEntry(c, form) {
  const [r] = await saveTempEntriesCore(c, [form || {}], {}, true);
  if (!r.ok) throw new AppError(r.error);
  return { message: r.message, overall: r.overall };
}

const LOG_COLS = ['at', 'editor', 'kind', 'source_sheet', 'source_row', 'ref', 'ref_id', 'before_data', 'after_data', 'note'];
const TEMP_COLS = ['date', 'time', 'session', 'point_type', 'point_code', 'point_name', 'location', 'v1_name', 'v1', 'v1_unit', 'v1_status',
  'v2_name', 'v2', 'v2_unit', 'v2_status', 'status', 'note', 'recorded_by', 'channel', 'recorded_at'];

const logText = r => [fmtDate(r.date), r.time, r.session, r.point_type, r.point_code, r.point_name, r.location, r.v1_name, r.v1, r.v1_unit,
  r.v1_status, r.v2_name, r.v2, r.v2_unit, r.v2_status, r.status, r.note, r.recorded_by].map(v => (v === null || v === undefined ? '' : String(v))).join(' | ');

/**
 * แกนของการบันทึก/แก้รายช่อง — อ่านข้อมูลที่ต้องใช้ครั้งเดียว ตรวจทีละช่อง แล้วเขียนทุกช่องในชุดคำสั่งเดียว
 * (เพดาน 50 คำสั่งต่อคำขอของแผนฟรี — ทำทีละช่องแบบระบบเดิม เดือนเดียวก็เกิน)
 * ช่องที่ผิดพลาดไม่ทำให้ช่องอื่นล้ม · single = เรียกจาก saveTempEntry (ไม่ใช้ค่ารวมจาก opt)
 */
async function saveTempEntriesCore(c, list, opt, single) {
  const me = assertRole(c, ['Editor', 'Admin']);
  const o = opt || {};
  const [points, recorders] = await Promise.all([getPoints(c, true), getRecorders(c, true)]);
  const pointBy = {};
  points.forEach(p => { pointBy[p.pointId] = p; });
  const recName = id => { const r = recorders.find(x => x.recorderId === txt(id)); return r ? r.name : ''; };

  /* แถวเดิมที่จะแก้ และรอบที่บันทึกแล้วของวันที่เกี่ยวข้อง (กันซ้ำ) */
  const dates = [...new Set(list.map(f => isoDate(f.date)).filter(Boolean))];
  const ids = list.map(f => num(f.row)).filter(n => n > 0);
  const [existing, editRows] = await Promise.all([
    dates.length ? c.db.prepare('SELECT id, point_code, session, date FROM temp_logs WHERE date IN (SELECT value FROM json_each(?))').bind(JSON.stringify(dates)).all() : { results: [] },
    ids.length ? c.db.prepare('SELECT * FROM temp_logs WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(ids)).all() : { results: [] }
  ]);
  const taken = new Set(existing.results.map(r => r.point_code + '|' + r.session + '|' + r.date));
  const rowById = {};
  editRows.results.forEach(r => { rowById[r.id] = r; });
  const lockCache = {};
  const lockOf = async iso => {
    const m = monthKey(iso);
    if (!(m in lockCache)) lockCache[m] = await tempMonthLock(c, iso);
    return lockCache[m];
  };

  const stamp = nowBkk();
  const inserts = [], updates = [], logs = [], out = [];
  for (const f0 of list) {
    const f = single ? f0 : Object.assign({}, f0, { recorderId: txt(o.recorderId), recorderName: txt(o.recorderName), note: txt(f0.note) || txt(o.note) });
    const res = { date: txt(f0.date), session: txt(f0.session) };
    try {
      if (!parseDate(f.date)) throw new AppError('วันที่ไม่ถูกต้อง');
      const dateIso = isoDate(f.date);
      const lock = await lockOf(dateIso);
      if (lock) throw new AppError(lock + ' — แก้ไขหรือบันทึกย้อนหลังในเดือนนี้ไม่ได้');
      const byName = (txt(f.recorderId) && recName(f.recorderId)) || txt(f.recorderName) || me.name;
      const point = pointBy[txt(f.pointId)];
      if (!point) throw new AppError('ไม่พบจุดวัด');
      const tm = txt(f.time).match(/^(\d{1,2}):(\d{2})$/);
      const session = txt(f.session);

      if (!txt(f.row)) {
        /* ช่องใหม่ — กติกาเดียวกับการบันทึกปกติ */
        if (point.status !== 'ใช้งาน') throw new AppError('จุดวัดนี้เลิกใช้งานแล้ว');
        if (!tm || Number(tm[1]) > 23 || Number(tm[2]) > 59) throw new AppError('กรุณาระบุเวลาแบบ 24 ชั่วโมง เช่น 08:30');
        if (!point.sessions.includes(session)) throw new AppError('รอบบันทึกต้องเป็น: ' + point.sessions.join(' หรือ '));
        if (Date.parse(`${dateIso}T${pad2(tm[1])}:${tm[2]}:00+07:00`) > nowMs() + 5 * 60000) throw new AppError('ลงวันเวลาล่วงหน้าไม่ได้');
        const v = checkValues(point, f, false);
        const key = point.pointId + '|' + session + '|' + dateIso;
        if (taken.has(key)) throw new AppError('จุดนี้บันทึก' + session + 'ของวันที่ ' + fmtDate(dateIso) + ' ไปแล้ว');
        taken.add(key);
        inserts.push([dateIso, txt(f.time), session, point.type, point.pointId, point.name, point.location,
          point.m1Label, v.v1, point.m1Unit, v.s1, point.use2 ? point.m2Label : '', point.use2 ? v.v2 : null, point.use2 ? point.m2Unit : '', v.s2,
          v.overall, txt(f.note), byName, 'บันทึกย้อนหลัง', stamp]);
        logs.push([stamp, me.name, 'บันทึกอุณหภูมิย้อนหลัง', TEMP_SHEET, null, point.pointId, null, '',
          fmtDate(dateIso) + ' ' + session + ' ' + txt(f.value1) + (txt(f.value2) ? ' / ' + txt(f.value2) : ''), byName]);
        Object.assign(res, { ok: true, overall: v.overall, message: 'บันทึก ' + point.name + ' ' + session + ' เวลา ' + txt(f.time) + ' น. เรียบร้อย' });
      } else {
        /* แก้ของเดิม — ตรวจค่าแบบเดียวกัน แต่ไม่ติดกันบันทึกซ้ำ */
        const cur = rowById[num(f.row)];
        if (!cur) throw new AppError('ไม่พบบันทึกนี้ — กรุณาโหลดหน้าใหม่');
        if (txt(cur.point_code) !== point.pointId || txt(cur.session) !== session || isoDate(cur.date) !== dateIso) {
          throw new AppError('ข้อมูลเปลี่ยนไปแล้ว — กรุณาโหลดหน้าใหม่แล้วลองอีกครั้ง');
        }
        if (!tm || Number(tm[1]) > 23 || Number(tm[2]) > 59) throw new AppError('กรุณาระบุเวลาแบบ 24 ชั่วโมง เช่น 08:30');
        const v = checkValues(point, f, true);
        const next = Object.assign({}, cur, {
          time: pad2(tm[1]) + ':' + tm[2], v1: v.v1, v1_status: v.s1, v2: point.use2 ? v.v2 : null, v2_status: v.s2,
          status: v.overall, note: txt(f.note), recorded_by: byName
        });
        updates.push([cur.id, next.time, next.v1, next.v1_status, next.v2, next.v2_status, next.status, next.note, next.recorded_by]);
        logs.push([stamp, me.name, 'แก้ไขบันทึกอุณหภูมิ', TEMP_SHEET, null, point.pointId, cur.id, logText(cur), logText(next), txt(f.reason)]);
        Object.assign(res, { ok: true, overall: v.overall, message: 'แก้ไข ' + point.name + ' ' + session + ' วันที่ ' + fmtDate(dateIso) + ' เรียบร้อย' });
      }
    } catch (err) {
      if (!(err instanceof AppError)) throw err;
      Object.assign(res, { ok: false, error: String(err.message || err) });
    }
    out.push(res);
  }

  if (inserts.length || updates.length) {
    const stmts = [];
    if (inserts.length) stmts.push(insertRowsStmt(c.db, 'temp_logs', TEMP_COLS, inserts));
    if (updates.length) {
      stmts.push(c.db.prepare(`UPDATE temp_logs SET time = json_extract(j.value, '$[1]'), v1 = json_extract(j.value, '$[2]'),
          v1_status = json_extract(j.value, '$[3]'), v2 = json_extract(j.value, '$[4]'), v2_status = json_extract(j.value, '$[5]'),
          status = json_extract(j.value, '$[6]'), note = json_extract(j.value, '$[7]'), recorded_by = json_extract(j.value, '$[8]')
        FROM json_each(?) AS j WHERE temp_logs.id = json_extract(j.value, '$[0]')`).bind(JSON.stringify(updates)));
    }
    stmts.push(insertRowsStmt(c.db, 'edit_log', LOG_COLS, logs), ...touchStmts(c));
    await c.db.batch(stmts);
  }
  return out;
}

export async function deleteTempEntry(c, form) {
  const me = assertRole(c, ['Editor', 'Admin']);
  const f = form || {};
  if (!parseDate(f.date)) throw new AppError('วันที่ไม่ถูกต้อง');
  const dateIso = isoDate(f.date);
  await assertTempMonthOpen(c, dateIso);
  const id = num(f.row);
  const cur = id > 0 ? await c.db.prepare('SELECT * FROM temp_logs WHERE id = ?').bind(id).first() : null;
  if (!cur) throw new AppError('ไม่พบบันทึกนี้ — กรุณาโหลดหน้าใหม่');
  if (txt(cur.point_code) !== txt(f.pointId) || txt(cur.session) !== txt(f.session) || isoDate(cur.date) !== dateIso) {
    throw new AppError('ข้อมูลเปลี่ยนไปแล้ว — กรุณาโหลดหน้าใหม่แล้วลองอีกครั้ง');
  }
  await c.db.batch([
    editLogStmt(c, { editor: me.name, kind: 'ลบบันทึกอุณหภูมิ', sheet: TEMP_SHEET, refId: cur.id, ref: txt(f.pointId), before: logText(cur), note: txt(f.reason) }),
    c.db.prepare('DELETE FROM temp_logs WHERE id = ?').bind(cur.id),
    ...touchStmts(c)
  ]);
  return 'ลบบันทึก' + txt(f.session) + ' วันที่ ' + fmtDate(dateIso) + ' แล้ว';
}

/** บันทึก/แก้หลายช่องในคำขอเดียว (โหมดกรอกหลายช่อง) — ช่องที่ผิดพลาดไม่ทำให้ช่องอื่นล้ม คืนผลรายช่อง
 *  opt = { recorderId, recorderName, note } ใช้กับทุกรายการ · note ใช้กับค่าผิดเกณฑ์ที่ยังไม่มีหมายเหตุ */
export async function saveTempEntries(c, list, opt) {
  assertRole(c, ['Editor', 'Admin']);
  const rows = (list || []).slice(0, 200);
  if (!rows.length) throw new AppError('ยังไม่มีช่องที่กรอก');
  return (await saveTempEntriesCore(c, rows, opt, false)).map(r => {
    const x = { date: r.date, session: r.session, ok: r.ok };
    if (r.ok) x.overall = r.overall; else x.error = r.error;
    return x;
  });
}
