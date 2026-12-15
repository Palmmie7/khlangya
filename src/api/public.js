/* หน้าบันทึกอุณหภูมิผ่าน QR (ไม่ต้องเข้าสู่ระบบ) — พอร์ตจาก Public.gs
 * เจ้าหน้าที่แต่ละคนมี PIN ส่วนตัว สแกน QR ที่ตู้ไหนก็ได้ → ใส่ PIN → ระบบรู้ทันทีว่าใครบันทึก
 * เข้าถึงได้เฉพาะข้อมูลอุณหภูมิของจุดเดียว ไม่แตะข้อมูลคลังยา
 *
 * ระบบเดิมเก็บตัวนับ PIN ผิดและตั๋วชั่วคราวใน CacheService — ระบบใหม่เก็บในตาราง login_fail (คีย์ขึ้นต้น #pin:) และ qr_tickets */

import { AppError, nowBkk, nowMs, num, txt } from '../lib/util.js';
import { fmtDate, isoDate, parseDate, todayIso } from '../lib/dates.js';
import { setting, settingNum } from '../lib/settings.js';
import { hashPin } from '../lib/crypto.js';
import { bumpRecorderStmt, identifyRecorderByPin, qrLogStmt, rowToPoint, saveTemperatureInternal } from './temperature.js';

const TICKET_MS = 20 * 60000;
const PIN_KEY = code => '#pin:' + code;      // ตัวนับต่อจุด
const PIN_KEY_ALL = '#pin:*';                // ตัวนับรวม — PIN ส่วนตัวใช้ได้ทุกจุด กันเดาวนทีละจุด

async function pointByToken(c, token) {
  const t = txt(token);
  if (!/^[a-f0-9]{14}$/i.test(t)) return null;
  return c.db.prepare('SELECT * FROM temp_points WHERE qr_token = ?').bind(t).first();
}

const recentOf = async (c, code) => {
  const { results } = await c.db.prepare('SELECT * FROM temp_logs WHERE point_code = ? ORDER BY id DESC LIMIT 5').bind(code).all();
  return results.map(r => ({
    date: fmtDate(r.date), time: txt(r.time), session: txt(r.session),
    v1: num(r.v1), s1: txt(r.v1_status), v2: r.v2 === null || r.v2 === '' ? null : num(r.v2), s2: txt(r.v2_status),
    overall: txt(r.status), by: txt(r.recorded_by)
  }));
};
const doneTodayOf = async (c, code) => (await c.db.prepare('SELECT session FROM temp_logs WHERE point_code = ? AND date = ? ORDER BY id')
  .bind(code, todayIso()).all()).results.map(r => txt(r.session));

/** ขั้นที่ 1 — เปิดหน้าด้วยโทเคนจาก QR · คืนเฉพาะชื่อจุดและเกณฑ์ ยังไม่เปิดค่าที่บันทึกไว้จนกว่าจะใส่ PIN ถูก */
export async function publicGetPoint(c, token) {
  const r = await pointByToken(c, token);
  if (!r) return { ok: false, message: 'ลิงก์ไม่ถูกต้องหรือหมดอายุแล้ว กรุณาแจ้งผู้ดูแลระบบ' };
  const p = rowToPoint(r);
  if (p.status !== 'ใช้งาน') return { ok: false, message: 'จุดวัดนี้เลิกใช้งานแล้ว' };
  if (!p.qrEnabled) return { ok: false, message: 'จุดวัดนี้ปิดการบันทึกผ่าน QR ไว้' };
  if (!p.hasPin && !(await c.db.prepare(`SELECT 1 FROM temp_recorders WHERE pin_hash <> '' AND status = 'ใช้งาน' LIMIT 1`).first())) {
    return { ok: false, message: 'ยังไม่มีใครตั้ง PIN สำหรับบันทึก กรุณาแจ้งผู้ดูแลระบบให้ตั้ง PIN ให้ก่อน' };
  }
  return {
    ok: true,
    org: await setting(c, 'ชื่อย่อหน่วยบริการ', 'ระบบคลังยา'),
    point: {
      pointId: p.pointId, type: p.type, name: p.name, location: p.location,
      m1Label: p.m1Label, m1Unit: p.m1Unit, m1Min: p.m1Min, m1Max: p.m1Max,
      use2: p.use2, m2Label: p.m2Label, m2Unit: p.m2Unit, m2Min: p.m2Min, m2Max: p.m2Max,
      sessions: p.sessions
    },
    today: todayIso(),
    nowTime: nowBkk().slice(11, 16)
  };
}

/** ตัวนับที่ยังไม่หมดเวลา */
async function failsOf(c, key, now) {
  const f = await c.db.prepare('SELECT fails, until FROM login_fail WHERE username = ?').bind(key).first();
  return f && f.until > now ? num(f.fails) : 0;
}
const setFailStmt = (c, key, fails, until) => c.db.prepare(
  'INSERT INTO login_fail (username, fails, until) VALUES (?1, ?2, ?3) ON CONFLICT (username) DO UPDATE SET fails = ?2, until = ?3'
).bind(key, fails, until);

/**
 * ขั้นที่ 2 — ใส่ PIN · ลอง PIN ส่วนตัวของเจ้าหน้าที่ก่อน (รู้ชื่อผู้บันทึกทันที)
 * ไม่ตรงจึงลอง PIN ประจำจุด (สำรอง — ต้องพิมพ์ชื่อเอง)
 * ผิดครบ N ครั้งต่อจุด หรือ 3N ครั้งรวมทุกจุด → ล็อกชั่วคราว
 */
export async function publicUnlock(c, token, pin) {
  const r = await pointByToken(c, token);
  if (!r) throw new AppError('ลิงก์ไม่ถูกต้อง');
  const point = rowToPoint(r);
  const [maxFail, lockMin] = await Promise.all([
    settingNum(c, 'จำนวนครั้งใส่ PIN ผิดสูงสุด', 5), settingNum(c, 'ระยะเวลาล็อกเมื่อใส่ PIN ผิด (นาที)', 15)
  ]);
  const now = nowMs();
  const until = now + lockMin * 60000;
  const [fails, failsAll] = await Promise.all([failsOf(c, PIN_KEY(point.pointId), now), failsOf(c, PIN_KEY_ALL, now)]);
  if (fails >= maxFail || failsAll >= maxFail * 3) {
    await qrLogStmt(c, point.pointId, point.name, 'ถูกล็อกชั่วคราว', '', 'ใส่ PIN ผิดครบ ' + maxFail + ' ครั้ง').run();
    throw new AppError('ใส่ PIN ผิดหลายครั้งเกินไป จุดนี้ถูกล็อกชั่วคราว กรุณารอ ' + lockMin + ' นาที');
  }
  /* จองครั้งนี้ไว้ก่อน — ถ้า PIN ถูกค่อยล้าง กันการยิงพร้อมกันหลายคำขอ */
  await c.db.batch([setFailStmt(c, PIN_KEY(point.pointId), fails + 1, until), setFailStmt(c, PIN_KEY_ALL, failsAll + 1, until)]);

  const p = String(pin || '');
  const recorder = await identifyRecorderByPin(c, p);
  if (!recorder) {
    if (!r.pin_hash || await hashPin(p, r.pin_salt) !== r.pin_hash) {
      await qrLogStmt(c, point.pointId, point.name, 'PIN ไม่ถูกต้อง', '', 'ครั้งที่ ' + (fails + 1)).run();
      throw new AppError('PIN ไม่ถูกต้อง');
    }
  }
  const byName = recorder ? recorder.name : '';
  const ticket = crypto.randomUUID();
  await c.db.batch([
    c.db.prepare('DELETE FROM login_fail WHERE username = ?').bind(PIN_KEY(point.pointId)),   // PIN ถูก — ล้างตัวนับของจุดนี้
    setFailStmt(c, PIN_KEY_ALL, failsAll, until),                                             // ตัวนับรวม: คืนครั้งที่จองไว้
    c.db.prepare('INSERT INTO qr_tickets (ticket, point_code, recorder_code, by_name, expires) VALUES (?, ?, ?, ?, ?)')
      .bind(ticket, point.pointId, recorder ? recorder.recorderId : '', byName, now + TICKET_MS),
    qrLogStmt(c, point.pointId, point.name, 'เปิดหน้าสำเร็จ', byName, recorder ? 'PIN ส่วนตัว' : 'PIN ประจำจุด')
  ]);
  const [recent, doneToday] = await Promise.all([recentOf(c, point.pointId), doneTodayOf(c, point.pointId)]);
  return {
    ok: true, ticket, identified: !!recorder, byName, position: recorder ? recorder.position : '',
    recent, doneToday, remainingSessions: point.sessions.filter(s => doneToday.indexOf(s) === -1)
  };
}

/** ขั้นที่ 3 — บันทึกค่า ด้วยตั๋วจากขั้นที่ 2 (อายุ 20 นาที) */
export async function publicSaveTemperature(c, payload) {
  const p = payload || {};
  const tk = /^[0-9a-f-]{36}$/i.test(txt(p.ticket))
    ? await c.db.prepare('SELECT * FROM qr_tickets WHERE ticket = ? AND expires > ?').bind(txt(p.ticket), nowMs()).first() : null;
  if (!tk) throw new AppError('หมดเวลาทำรายการ กรุณาสแกน QR และใส่ PIN ใหม่อีกครั้ง');
  const pointId = txt(tk.point_code);
  /* ใส่ PIN ส่วนตัวมา ระบบรู้ชื่ออยู่แล้ว ไม่ต้องให้พิมพ์ */
  const byName = txt(tk.by_name) || txt(p.byName);
  if (!byName) throw new AppError('กรุณากรอกชื่อผู้บันทึก');
  if (byName.length > 60) throw new AppError('ชื่อผู้บันทึกยาวเกินไป');
  if (txt(p.note).length > 300) throw new AppError('หมายเหตุยาวเกินไป (ไม่เกิน 300 ตัวอักษร)');
  /* หน้า QR ไม่ต้องล็อกอิน จึงลงย้อนหลังได้ไม่เกินเมื่อวาน — ย้อนหลังกว่านั้นลงผ่านระบบ */
  if (parseDate(p.date)) {
    const lag = (Date.parse(todayIso() + 'T00:00:00Z') - Date.parse(isoDate(p.date) + 'T00:00:00Z')) / 86400000;
    if (lag > 1) throw new AppError('หน้า QR ลงย้อนหลังได้ไม่เกิน 1 วัน — ถ้าต้องลงย้อนหลังกว่านี้ ให้เข้าระบบแล้วบันทึกที่เมนูอุณหภูมิ');
  }
  const point = await c.db.prepare('SELECT name FROM temp_points WHERE point_code = ?').bind(pointId).first();
  try {
    const result = await saveTemperatureInternal(c, {
      pointId, date: p.date, time: p.time, session: p.session, value1: p.value1, value2: p.value2, note: txt(p.note)
    }, byName, 'QR', v => [
      ...(tk.recorder_code ? [bumpRecorderStmt(c, tk.recorder_code)] : []),
      qrLogStmt(c, pointId, point ? point.name : '', 'บันทึกสำเร็จ', byName, txt(p.session) + ' ' + txt(p.time) + ' น. — ' + v.overall)
    ]);
    return {
      ok: true, message: result.message, overall: result.overall, status1: result.status1, status2: result.status2, byName,
      recent: await recentOf(c, pointId), doneToday: await doneTodayOf(c, pointId)
    };
  } catch (e) {
    await qrLogStmt(c, pointId, '', 'บันทึกไม่สำเร็จ', byName, String(e.message || e)).run();
    throw e;
  }
}

/** งานตั้งเวลารายวัน — ลบตั๋วที่หมดอายุ */
export async function cleanupTickets(env) {
  await env.DB.prepare('DELETE FROM qr_tickets WHERE expires < ?').bind(Date.now()).run();
}
