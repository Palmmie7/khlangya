/* ตัวติดตั้งระบบคลังยาสำหรับหน่วยงาน — เรียกจาก "ติดตั้งระบบคลังยา.bat"
 *
 * ผู้ติดตั้งล็อกอิน Cloudflare แล้วกด Allow ที่เหลือทำให้เอง:
 *   หาบัญชี → ตั้งที่อยู่เว็บ → สร้างฐานข้อมูล → สร้างตาราง → ขึ้นระบบ → เปิดหน้าสร้างผู้ดูแล
 * รันซ้ำได้: ถ้าบัญชีนี้มีระบบอยู่แล้วจะเป็นการอัปเดต ไม่สร้างฐานข้อมูลใหม่และไม่ลบข้อมูล
 *
 * ล็อกอินเก็บแยกไว้ในโฟลเดอร์ทำงานของตัวติดตั้ง (ไม่ปนกับ wrangler ที่อาจมีในเครื่อง) และออกจากระบบเมื่อจบ */

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const HOME = process.env.KHL_HOME || join(process.env.LOCALAPPDATA || homedir(), 'KhlangyaSetup');
const WORK = join(HOME, 'work');
const WRANGLER = join(HOME, 'tool', 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const WORKER = 'khlangya';
const DB_NAME = 'khlangya-db';
const VERSION = readFileSync(join(HERE, 'app', 'version.txt'), 'utf8').trim();

/* ช่องสำหรับชุดทดสอบเท่านั้น — รับเฉพาะเครื่องตัวเอง โทเคนจึงไม่ถูกส่งออกไปที่อื่น */
const T = process.env.KHL_TEST_API || '';
const TEST = /^http:\/\/127\.0\.0\.1:\d+$/.test(T) ? T : '';
const API = TEST ? TEST + '/client/v4' : 'https://api.cloudflare.com/client/v4';

const rl = createInterface({ input: process.stdin, output: process.stdout });
const lines = [];
const waiting = [];
rl.on('line', l => { const w = waiting.shift(); if (w) w(l); else lines.push(l); });
rl.on('close', () => { while (waiting.length) waiting.shift()(null); });
async function ask(q) {
  process.stdout.write(q);
  const l = lines.length ? lines.shift() : await new Promise(r => waiting.push(r));
  if (l === null) throw new Stop('ปิดหน้าต่างก่อนติดตั้งเสร็จ');
  return l.trim();
}

/** หยุดพร้อมข้อความที่ผู้ติดตั้งอ่านเข้าใจ */
class Stop extends Error {}
const say = (s = '') => console.log(s);
let stepNo = 0;
const step = s => say(`\n[${++stepNo}/6] ${s}`);
const ok = s => say('      ✓ ' + s);
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ---------- wrangler ---------- */

const ENV = {
  ...process.env,
  XDG_CONFIG_HOME: join(HOME, 'login'),
  WRANGLER_SEND_METRICS: 'false',
  NO_COLOR: '1'
};
['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_API_KEY', 'CLOUDFLARE_EMAIL', 'CLOUDFLARE_ACCOUNT_ID', 'CF_API_TOKEN', 'CF_ACCOUNT_ID']
  .forEach(k => delete ENV[k]);

function wrangler(args, { show = false, env = {} } = {}) {
  const cmd = TEST ? [join(process.env.KHL_TEST_WRANGLER), ...args] : [WRANGLER, ...args];
  return new Promise(resolve => {
    const p = spawn(process.execPath, cmd, { cwd: WORK, env: { ...ENV, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', d => { out += d; if (show) process.stdout.write(d); });
    p.stderr.on('data', d => { err += d; if (show) process.stderr.write(d); });
    p.on('error', e => resolve({ code: 1, out, err: err + e.message }));
    p.on('close', code => resolve({ code, out, err }));
  });
}

function writeLog(name, r) {
  const f = join(HOME, 'ติดตั้ง-' + name + '.log');
  writeFileSync(f, r.out + '\n' + r.err, 'utf8');
  return f;
}

/* ---------- Cloudflare API ---------- */

async function token() {
  const r = await wrangler(['auth', 'token', '--json']);
  const m = r.out.match(/\{[\s\S]*\}/);
  let t = '';
  try { t = JSON.parse(m[0]).token || ''; } catch { /* ยังไม่ได้ล็อกอิน */ }
  return r.code === 0 ? t : '';
}

async function cf(method, path, body) {
  const t = await token();
  if (!t) throw new Stop('การล็อกอิน Cloudflare หมดอายุ — ปิดหน้าต่างนี้แล้วเริ่มใหม่');
  let res, j;
  try {
    res = await fetch(API + path, {
      method,
      headers: { authorization: 'Bearer ' + t, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined
    });
    j = await res.json();
  } catch (e) {
    throw new Stop('เชื่อมต่อ Cloudflare ไม่ได้ — ตรวจอินเทอร์เน็ตแล้วเริ่มใหม่ (' + e.message + ')');
  }
  if (j.success) return j.result;
  const e = (j.errors || [])[0] || {};
  const er = new Error(`${e.message || 'HTTP ' + res.status} (${e.code || res.status})`);
  er.code = e.code || res.status;
  throw er;
}

function openUrl(url) {
  if (TEST) { say('[open] ' + url); return; }
  const p = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore' });
  p.on('error', () => { });
  p.unref();
}

/* ---------- ขั้นตอน ---------- */

async function login() {
  step('ล็อกอิน Cloudflare');
  if (await token()) { ok('ล็อกอินไว้แล้ว'); return; }
  say('      ระบบจะเก็บข้อมูลไว้ในบัญชี Cloudflare ของหน่วยงานท่านเอง (ใช้แผนฟรี ไม่ต้องใส่บัตร)');
  const has = await ask('      มีบัญชี Cloudflare แล้วหรือยัง?  มีแล้ว กด Enter · ยังไม่มี พิมพ์ 1 แล้วกด Enter : ');
  if (has === '1') {
    say('      กำลังเปิดหน้าสมัคร — สมัครด้วยอีเมล แล้วกดลิงก์ยืนยันในอีเมลให้เรียบร้อย');
    openUrl('https://dash.cloudflare.com/sign-up');
    await ask('      สมัครและยืนยันอีเมลเสร็จแล้ว กด Enter : ');
  }
  for (;;) {
    say('      กำลังเปิดเบราว์เซอร์ — ล็อกอิน แล้วกดปุ่ม Allow / Authorize ภายใน 2 นาที');
    const r = await wrangler(['login']);
    if (r.code === 0 && await token()) { ok('ล็อกอินสำเร็จ'); return; }
    writeLog('login', r);
    say('      ยังล็อกอินไม่สำเร็จ (หมดเวลา หรือยังไม่ได้กด Allow)');
    await ask('      กด Enter เพื่อลองใหม่ : ');
  }
}

async function pickAccount() {
  const list = await cf('GET', '/accounts?per_page=50');
  if (!list.length) throw new Stop('ไม่พบบัญชี Cloudflare ที่ใช้งานได้');
  if (list.length === 1) { ok('บัญชี: ' + list[0].name); return list[0].id; }
  say('      ล็อกอินนี้เข้าได้หลายบัญชี เลือกบัญชีของหน่วยงาน:');
  list.forEach((a, i) => say(`        ${i + 1}. ${a.name}`));
  for (;;) {
    const n = Number(await ask('      พิมพ์หมายเลขแล้วกด Enter : '));
    if (list[n - 1]) return list[n - 1].id;
  }
}

async function waitVerified(e) {
  if (!/verif/i.test(e.message)) throw e;
  say('      Cloudflare แจ้งว่ายังไม่ได้ยืนยันอีเมล — เปิดอีเมลแล้วกดลิงก์ยืนยันจาก Cloudflare');
  await ask('      ยืนยันแล้ว กด Enter : ');
}

async function subdomain(acc) {
  step('ตั้งที่อยู่เว็บของหน่วยงาน');
  try {
    const r = await cf('GET', `/accounts/${acc}/workers/subdomain`);
    if (r && r.subdomain) { ok(`https://${WORKER}.${r.subdomain}.workers.dev`); return r.subdomain; }
  } catch (e) {
    if (e instanceof Stop || e.code !== 10007) throw e;   // 10007 = ยังไม่เคยตั้ง
  }
  const auto = 'rpst-' + randomBytes(3).toString('hex');
  say('      ตั้งชื่อหน่วยงานเป็นภาษาอังกฤษตัวเล็ก ใช้เป็นที่อยู่เว็บ เปลี่ยนทีหลังยาก');
  say(`      เช่น พิมพ์ bansuan จะได้ https://${WORKER}.bansuan.workers.dev`);
  for (;;) {
    const name = (await ask(`      ชื่อ (กด Enter เฉย ๆ = ${auto}) : `)).toLowerCase() || auto;
    if (!/^[a-z0-9]([a-z0-9-]{1,40}[a-z0-9])$/.test(name)) {
      say('      ใช้ได้เฉพาะ a-z 0-9 และ - ยาว 3 ตัวขึ้นไป');
      continue;
    }
    try {
      const r = await cf('PUT', `/accounts/${acc}/workers/subdomain`, { subdomain: name });
      ok(`https://${WORKER}.${r.subdomain}.workers.dev`);
      return r.subdomain;
    } catch (e) {
      if (e instanceof Stop) throw e;
      if (e.code === 10031) { say('      ชื่อนี้มีคนใช้แล้ว ลองชื่ออื่น'); continue; }
      await waitVerified(e);
    }
  }
}

async function siteCall(url, fn) {
  const r = await fetch(url + '/api', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ fn, args: [] }), signal: AbortSignal.timeout(15000)
  });
  const j = await r.json();
  if (!j.ok) throw new Error(j.error);
  return j.data;
}

const verNum = v => (String(v).match(/\d+/g) || []).reduce((n, x) => n * 1000 + Number(x), 0);

/** มีระบบอยู่แล้วหรือยัง — คืน { dbId, installed } */
async function database(acc, url) {
  step('เตรียมฐานข้อมูล');
  const found = (await cf('GET', `/accounts/${acc}/d1/database?name=${DB_NAME}&per_page=100`)).filter(d => d.name === DB_NAME);
  const scripts = await cf('GET', `/accounts/${acc}/workers/scripts`);
  const hasWorker = scripts.some(s => s.id === WORKER);

  if (!found.length) {
    if (hasWorker) {
      throw new Stop(`บัญชีนี้มีโปรแกรมชื่อ "${WORKER}" อยู่แล้วแต่ไม่พบฐานข้อมูล "${DB_NAME}" — หยุดไว้ก่อนเพื่อไม่ให้ทับของเดิม`);
    }
    for (;;) {
      try {
        const d = await cf('POST', `/accounts/${acc}/d1/database`, { name: DB_NAME, primary_location_hint: 'apac' });
        ok('สร้างฐานข้อมูลใหม่แล้ว');
        return { dbId: d.uuid, installed: false };
      } catch (e) {
        if (e instanceof Stop) throw e;
        await waitVerified(e);
      }
    }
  }

  const dbId = found[0].uuid;
  if (!hasWorker) { ok('พบฐานข้อมูลจากการติดตั้งครั้งก่อน ทำต่อจากเดิม'); return { dbId, installed: false }; }

  let installed, cur;
  try { installed = await siteCall(url, 'isInstalled'); cur = await siteCall(url, 'getAppVersion'); }
  catch (e) { throw new Stop('พบระบบเดิมในบัญชีนี้ แต่ตรวจสถานะไม่ได้ จึงไม่ทำต่อเพื่อความปลอดภัยของข้อมูล (' + e.message + ')'); }
  if (!installed) { ok('พบการติดตั้งที่ยังไม่เสร็จ ทำต่อจากเดิม'); return { dbId, installed: false }; }
  if (verNum(cur) > verNum(VERSION)) {
    throw new Stop(`ระบบที่ใช้อยู่ (${cur}) ใหม่กว่าไฟล์ติดตั้งนี้ (${VERSION}) — ไม่ต้องติดตั้ง`);
  }
  say(`      บัญชีนี้มีระบบใช้งานอยู่แล้ว (${cur})`);
  const a = await ask(`      พิมพ์ 1 แล้วกด Enter เพื่ออัปเดตเป็น ${VERSION} (ข้อมูลเดิมอยู่ครบ) · กด Enter เฉย ๆ = ยกเลิก : `);
  if (a !== '1') throw new Stop('ยกเลิกแล้ว ไม่มีอะไรเปลี่ยนแปลง');
  return { dbId, installed: true };
}

function prepare(acc, dbId) {
  rmSync(WORK, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });   // โปรแกรมสแกนไวรัสอาจจับไฟล์ไว้ชั่วครู่
  mkdirSync(WORK, { recursive: true });
  cpSync(join(HERE, 'app'), WORK, { recursive: true });
  writeFileSync(join(WORK, 'wrangler.json'), JSON.stringify({
    name: WORKER,
    account_id: acc,
    main: 'worker.js',
    no_bundle: true,
    compatibility_date: JSON.parse(readFileSync(join(HERE, 'app', 'config.json'), 'utf8')).compatibility_date,
    workers_dev: true,
    send_metrics: false,
    assets: { directory: './public', binding: 'ASSETS', run_worker_first: ['/'] },
    d1_databases: [{ binding: 'DB', database_name: DB_NAME, database_id: dbId, migrations_dir: 'migrations' }],
    triggers: { crons: ['0 18 * * *'] },
    observability: { enabled: true }
  }, null, 2), 'utf8');
}

async function runOrRetry(name, args) {
  for (let i = 1; ; i++) {
    const r = await wrangler(args, { env: { CI: '1' } });
    if (r.code === 0) return r;
    const log = writeLog(name, r);
    if (/verif\w* your email|email.{0,30}verif/i.test(r.out + r.err)) { await waitVerified(new Error('verify')); i = 0; continue; }
    if (i >= 3) {
      const why = (r.err + r.out).split('\n').find(l => /error/i.test(l)) || '';
      throw new Stop(`ขั้นตอนนี้ไม่สำเร็จ: ${why.trim()}\n      รายละเอียดอยู่ที่ ${log}`);
    }
    say('      ยังไม่สำเร็จ กำลังลองใหม่...');
    await sleep(TEST ? 10 : 5000);
  }
}

async function waitLive(url) {
  step('รอให้เว็บเปิดใช้งาน (ที่อยู่ใหม่อาจใช้เวลา 1–5 นาที)');
  const end = Date.now() + 8 * 60000;
  let good = 0;
  while (Date.now() < end) {
    try {
      /* ขึ้นแล้วแต่บางจุดยังเป็นรุ่นเดิม — ต้องได้รุ่นใหม่ติดกัน 2 ครั้ง */
      good = (await siteCall(url, 'getAppVersion')) === VERSION ? good + 1 : 0;
      if (good >= 2) { ok('เว็บพร้อมใช้งาน'); return true; }
    } catch { good = 0; }
    process.stdout.write('.');
    await sleep(TEST ? 50 : 4000);
  }
  return false;
}

function desktopShortcut(url) {
  if (TEST) return;
  for (const d of [join(homedir(), 'Desktop'), join(process.env.OneDrive || '', 'Desktop')]) {
    if (!d || !existsSync(d)) continue;
    try { writeFileSync(join(d, 'ระบบคลังยา.url'), `[InternetShortcut]\r\nURL=${url}/\r\n`, 'utf8'); return true; } catch { /* ไม่มีสิทธิ์เขียนก็ข้าม */ }
  }
  return false;
}

async function main() {
  say('==============================================');
  say('  ติดตั้งระบบคลังยาและเวชภัณฑ์ รพ.สต.  ' + VERSION);
  say('==============================================');
  mkdirSync(WORK, { recursive: true });

  await login();
  const acc = await pickAccount();
  const sub = await subdomain(acc);
  const url = TEST || `https://${WORKER}.${sub}.workers.dev`;
  const { dbId, installed } = await database(acc, url);
  prepare(acc, dbId);

  step('สร้างตารางข้อมูล');
  await runOrRetry('database', ['d1', 'migrations', 'apply', 'DB', '--remote', '-c', 'wrangler.json']);
  ok('เรียบร้อย');

  step('นำระบบขึ้น Cloudflare');
  const key = installed ? '' : randomBytes(18).toString('hex');
  const args = ['deploy', '-c', 'wrangler.json'];
  const secret = join(HOME, 'setup-key.json');
  if (key) { writeFileSync(secret, JSON.stringify({ SETUP_KEY: key }), 'utf8'); args.push('--secrets-file', secret); }
  try { await runOrRetry('deploy', args); } finally { rmSync(secret, { force: true }); }
  ok('เรียบร้อย');

  const live = await waitLive(url);
  const first = `${url}/setup#k=${key}`;
  const icon = desktopShortcut(url);

  say('\n==============================================');
  say(installed ? '  อัปเดตเสร็จแล้ว' : '  ติดตั้งเสร็จแล้ว');
  say('  ที่อยู่ระบบ: ' + url);
  if (icon) say('  วางไอคอน "ระบบคลังยา" ไว้บนหน้าจอให้แล้ว');
  if (!live) say('  เว็บยังไม่ตอบ รออีกสักครู่แล้วเปิดลิงก์ด้านล่าง');
  if (installed) {
    if (live) openUrl(url);
  } else {
    say('\n  ขั้นสุดท้าย: สร้างบัญชีผู้ดูแลในหน้าเว็บที่เปิดขึ้นมา');
    say('  ถ้าหน้าเว็บไม่เปิด คัดลอกลิงก์นี้ไปเปิด (ใช้ได้ครั้งเดียว อย่าส่งให้ผู้อื่น):');
    say('  ' + first);
    if (live) openUrl(first);
  }
  say('==============================================');
}

let code = 0;
try { await main(); }
catch (e) {
  code = 1;
  say('\n  ✗ ' + (e instanceof Stop ? e.message : 'เกิดข้อผิดพลาด: ' + e.message));
  say('  เปิดตัวติดตั้งซ้ำได้เลย ระบบจะทำต่อจากเดิม');
}
/* ออกจากระบบเสมอ — เครื่องที่ใช้ร่วมกันจะได้ไม่มีสิทธิ์เข้าบัญชี Cloudflare ค้างอยู่ */
if (existsSync(join(HOME, 'login'))) {
  await wrangler(['logout']);
  rmSync(join(HOME, 'login'), { recursive: true, force: true });
}
rl.close();
process.exitCode = code;
