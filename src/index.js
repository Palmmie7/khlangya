/* จุดเข้าของ Worker
 *   ไฟล์หน้าเว็บใน public/ — Cloudflare ส่งให้เองโดยไม่เรียกโค้ดนี้
 *   POST /api — { fn, token, args, store } → { ok: true, data } หรือ { ok: false, error }
 */

import { PUBLIC_API, AUTH_API } from './api/table.js';
import { cleanupSessions, sessionUser } from './api/auth.js';
import { cleanupTickets } from './api/public.js';
import { AppError, json, RawJson, STORES, STORE_DEFAULT, txt } from './lib/util.js';

const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

async function handleApi(request, env) {
  let body;
  try { body = await request.json(); }
  catch { return json({ ok: false, error: 'คำขอไม่ถูกต้อง' }, 400); }

  const fn = txt(body && body.fn);
  const args = Array.isArray(body && body.args) ? body.args : [];
  const store = txt(body && body.store);
  const c = {
    env,
    db: env.DB,
    user: null,
    store: STORES.includes(store) ? store : STORE_DEFAULT,
    token: txt(body && body.token),
    origin: new URL(request.url).origin   // ที่อยู่ของระบบ — ใช้ทำ QR (แทนที่อยู่เว็บแอป /exec ของระบบเดิม)
  };

  /* ชื่อคำสั่งเท่านั้น (ไม่มีข้อมูล) — ให้บันทึกของ Cloudflare ผูกเวลา CPU กับคำสั่งได้ */
  console.log('fn', fn.substring(0, 40), c.store);
  try {
    let data;
    if (has(PUBLIC_API, fn)) {
      data = await PUBLIC_API[fn](c, ...args);
    } else if (has(AUTH_API, fn)) {
      c.user = await sessionUser(c, c.token);
      data = await AUTH_API[fn](c, ...args);
    } else {
      throw new AppError('ไม่รู้จักคำสั่ง ' + fn.substring(0, 40));
    }
    if (data instanceof RawJson) {
      return new Response('{"ok":true,"data":' + data.text + '}', {
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
      });
    }
    return json({ ok: true, data: data === undefined ? null : data });
  } catch (e) {
    if (e instanceof AppError) return json({ ok: false, error: e.message });
    console.error('api', fn, e && e.stack || e);
    return json({ ok: false, error: 'เกิดข้อผิดพลาดในระบบ: ' + (e && e.message || e) }, 500);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api') {
      if (request.method !== 'POST') return json({ ok: false, error: 'ใช้ POST เท่านั้น' }, 405);
      return handleApi(request, env);
    }
    /* ป้าย QR หน้าตู้: ?p=t&k=โทเคน (รูปแบบเดียวกับระบบเดิม) → หน้าบันทึกอุณหภูมิ ไม่ต้องเข้าสู่ระบบ */
    if (url.pathname === '/' && url.searchParams.get('p') === 't') {
      return env.ASSETS.fetch(new Request(new URL('/qr', url), request));
    }
    return env.ASSETS.fetch(request);
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(Promise.all([cleanupSessions(env), cleanupTickets(env)]));
  }
};
