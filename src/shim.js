/* ตัวแทน google.script.run สำหรับหน้าเว็บชุดเดิม (Claude outputs/*.html) บน Cloudflare — รวมเป็น public/js/gas-shim.js
 *
 * หน้าเว็บเดิมเรียกเซิร์ฟเวอร์ผ่าน google.script.run ทั้งหมด (call() ใน JsCore · srv() ในหน้า QR)
 * ตัวแทนนี้แปลงเป็น fetch ไป /api ของ Worker โดยไม่ต้องแก้หน้าเว็บ — แก้หน้าเว็บที่เดียวใช้ได้ทั้งสองระบบระหว่างคู่ขนาน
 *
 *   api(fn, โทเคน, อาร์กิวเมนต์, คลัง)  → POST /api { fn, token, args, store }
 *   คำสั่งก่อนเข้าสู่ระบบ (loginUser …)   → POST /api { fn, args }
 *   รายงานทั้งคลัง (KhLocal.LOCAL_FNS)   → คำนวณในเครื่องจากสำเนาข้อมูล (แผนข้อ 7 ขั้นที่ 2)
 *   getStockCard / auditItems           → ข้อมูลดิบจาก Worker แล้วคำนวณในเครื่อง (KhReport)
 *
 * ต้องโหลดหลัง sql-wasm.js · khreport.js · khlocal.js และก่อนสคริปต์ของหน้าเว็บ */

/* global KhLocal, KhReport, initSqlJs */

const READ_FN = /^(get|preview|audit|diagnose|bootData|isInstalled|resumeSession|resumeBoot|whoAmI|match)/;
const GEN_TTL = 8000;      // ตรวจรุ่นข้อมูลซ้ำได้ทุก 8 วินาที (ข้อมูลที่คนอื่นเพิ่งบันทึกจะเห็นภายในเวลานี้)

function post(body) {
  return fetch('/api', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    .catch(e => { throw new Error('NetworkError: เชื่อมต่อเซิร์ฟเวอร์ไม่ได้ — ตรวจอินเทอร์เน็ตแล้วลองใหม่ (' + (e && e.message || e) + ')'); })
    .then(r => r.json().catch(() => ({ ok: false, error: 'เซิร์ฟเวอร์ตอบกลับผิดรูปแบบ (HTTP ' + r.status + ')' })))
    .then(r => {
      if (!r.ok) throw new Error(r.error || 'เกิดข้อผิดพลาด');
      return r.data;
    });
}

/* ---------- ตัวคำนวณในเครื่อง ---------- */
const S = { eng: null, token: '', genAt: 0, stale: true, loading: null, me: null };

function engine(token) {
  if (S.eng && S.token === token && !S.stale && Date.now() - S.genAt < GEN_TTL) return Promise.resolve(S.eng);
  return post({ fn: 'getDataGen', token, args: [] }).then(g => {
    S.genAt = Date.now();
    S.stale = false;
    if (S.eng && S.token === token && S.eng.gen === g.gen) return S.eng;
    if (!S.loading) {
      S.loading = KhLocal.loadSnapshot((fn, ...a) => post({ fn, token, args: a }))
        .then(snap => KhLocal.create(initSqlJs, snap, { origin: location.origin, sqlJsConfig: { locateFile: f => '/vendor/' + f } }))
        .then(e => { if (S.eng) S.eng.close(); S.eng = e; S.token = token; S.loading = null; return e; },
          err => { S.loading = null; throw err; });
    }
    return S.loading;
  });
}
function whoAmI(token) {
  if (S.me && S.me.token === token) return Promise.resolve(S.me.user);
  return post({ fn: 'whoAmI', token, args: [] }).then(w => { S.me = { token, user: w.user }; return w.user; });
}

/* คำสั่งที่ระบบเดิมคำนวณบนเซิร์ฟเวอร์ แต่ระบบใหม่คำนวณในเครื่อง */
const SPECIAL = {
  getStockCard: (token, args, store) => post({ fn: 'getStockCardData', token, args: [args[0] || {}], store })
    .then(d => KhReport.computeStockCard(d, args[0] || {})),
  auditItems: (token, args, store) => post({ fn: 'getAuditItemsData', token, args: [], store }).then(d => KhReport.auditItems(d)),
  getStickerAppHtml: () => fetch('/sticker.html').then(r => { if (!r.ok) throw new Error('เปิดโปรแกรมพิมพ์สติกเกอร์ไม่ได้'); return r.text(); }),
  /* ซ่อมวันเวลาที่ชีตสลับวัน/เดือน — ระบบใหม่เก็บวันเวลาเป็นค่ามาตรฐาน ไม่มีปัญหานี้ */
  repairStampDates: (token, args) => Promise.resolve({ dryRun: !!args[1], fixed: 0, groups: [], cells: [], skipped: [], files: [] })
};

function apiCall(fn, token, args, store) {
  if (SPECIAL[fn]) return SPECIAL[fn](token, args, store);
  if (KhLocal.LOCAL_FNS.indexOf(fn) > -1) {
    return Promise.all([engine(token), whoAmI(token)]).then(([e, user]) => e.run(fn, store, user, args))
      .then(v => JSON.parse(JSON.stringify(v === undefined ? null : v)));
  }
  return post({ fn, token, args, store }).then(v => {
    if (!READ_FN.test(fn)) S.stale = true;      // บันทึกแล้ว — รายงานในเครื่องต้องโหลดสำเนาใหม่
    return v;
  });
}

function setTitle(v) {
  const cfg = v && (v.cfg || (v.boot && v.boot.cfg));
  if (cfg && cfg.appName) document.title = cfg.appName + (cfg.orgShort ? ' · ' + cfg.orgShort : '');
}

/* ---------- google.script.run ---------- */
function runner(ok, fail) {
  return new Proxy({}, {
    get(_, name) {
      if (name === 'withSuccessHandler') return f => runner(f, fail);
      if (name === 'withFailureHandler') return f => runner(ok, f);
      if (name === 'withUserObject') return () => runner(ok, fail);
      return function () {
        const a = Array.prototype.slice.call(arguments);
        let p;
        if (name === 'api') p = apiCall(a[0], a[1] || '', a[2] || [], a[3]);
        else {
          if (name === 'loginUser' || name === 'resumeSession' || name === 'resumeBoot' || name === 'endSession') { S.me = null; S.stale = true; }
          p = post({ fn: name, args: a });
        }
        p.then(v => { try { setTitle(v); } catch (e) { /* ไม่สำคัญ */ } if (ok) ok(v); },
          e => { if (fail) fail(e instanceof Error ? e : new Error(String(e))); });
      };
    }
  });
}

const params = () => {
  const out = {};
  new URLSearchParams(location.search).forEach((v, k) => { out[k] = v; });
  return out;
};

window.google = {
  script: {
    run: runner(),
    url: { getLocation: cb => cb({ parameter: params(), parameters: {}, hash: location.hash.replace(/^#/, '') }) },
    history: { push() {}, replace() {}, setChangeHandler() {} },
    host: { close() {}, setHeight() {}, setWidth() {}, origin: location.origin, editor: {} }
  }
};
