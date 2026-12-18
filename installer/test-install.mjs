/* ทดสอบตัวติดตั้งทั้งเส้นจากไฟล์ ZIP จริง — npm run test:installer   (--keep = ค้างเว็บไว้ดูหลังติดตั้ง)
 *
 * ของจริง: แตก ZIP · .bat ดาวน์โหลด Node และ wrangler · สร้างตาราง (--local) · ตรวจการขึ้นระบบ (deploy --dry-run) · เว็บรันจากไฟล์ในชุดติดตั้ง
 * ของจำลอง: การล็อกอินและ API ของ Cloudflare — ไม่แตะบัญชีจริงใด ๆ */

import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const T = join(tmpdir(), 'khl-install-test');
const HOME = join(T, 'home');
const DIST = join(ROOT, '..', 'ตัวติดตั้ง');
const PORT = 8951, DEV = 8952, MOCK = `http://127.0.0.1:${PORT}`;
const REAL = join(HOME, 'tool', 'node_modules', 'wrangler', 'bin', 'wrangler.js');
let fails = 0;
const check = (n, v, extra = '') => { console.log((v ? '  ✓ ' : '  ✗ ') + n + (v ? '' : ' ' + extra)); if (!v) fails++; };

/* คงเครื่องมือที่ดาวน์โหลดแล้วไว้ได้ด้วย --reuse */
if (!process.argv.includes('--reuse')) rmSync(T, { recursive: true, force: true });
['pkg', 'state'].forEach(d => rmSync(join(T, d), { recursive: true, force: true }));
mkdirSync(HOME, { recursive: true });
/* ไฟล์ ZIP ที่สร้างล่าสุด — เรียงตามชื่อไม่ได้ ("CF-0.2.8" มาหลัง "CF-0.2.15") */
const zip = readdirSync(DIST).filter(f => f.endsWith('.zip'))
  .sort((a, b) => statSync(join(DIST, a)).mtimeMs - statSync(join(DIST, b)).mtimeMs).pop();
console.log('ทดสอบไฟล์ ' + zip);
/* โฟลเดอร์ปลายทางมีวรรคและภาษาไทย เหมือนเครื่องผู้ใช้ */
const pkg = join(T, 'pkg', 'ดาวน์โหลด ของฉัน');
mkdirSync(pkg, { recursive: true });
const ex = spawnSync('powershell.exe', ['-NoProfile', '-Command', 'Expand-Archive -LiteralPath $env:Z -DestinationPath $env:D'],
  /* ล้าง PSModulePath — รันจาก PowerShell 7 แล้ว Windows PowerShell จะโหลดโมดูล Archive ผิดรุ่น (แตกไฟล์ไม่ได้) */
  { env: { ...process.env, PSModulePath: '', Z: join(DIST, zip), D: pkg }, encoding: 'utf8' });
const dir = join(pkg, 'ติดตั้งระบบคลังยา');
check('แตก ZIP แล้วชื่อไทยถูกต้อง', existsSync(join(dir, 'ติดตั้งระบบคลังยา.bat')), ex.stderr);

/* ---------- Cloudflare จำลอง ---------- */
const st = { sub: '', db: null, worker: false, key: '', tries: [], deploys: 0 };
let dev = null;
const body = q => new Promise(r => { let s = ''; q.on('data', d => { s += d; }); q.on('end', () => r(s)); });
async function startDev(key) {
  if (dev) return;
  if (key) st.key = key;
  /* เว็บจำลองรันจากสำเนา — ไม่ล็อกโฟลเดอร์ทำงานของตัวติดตั้ง */
  const site = join(T, 'site');
  rmSync(site, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  cpSync(join(HOME, 'work'), site, { recursive: true });
  dev = spawn(process.execPath, [REAL, 'dev', '-c', 'wrangler.json', '--port', String(DEV), '--ip', '127.0.0.1',
    '--persist-to', join(T, 'state'), '--var', 'SETUP_KEY:' + st.key],
    { cwd: site, env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' }, stdio: 'ignore' });
}
function stopDev() { if (dev) spawnSync('taskkill', ['/pid', String(dev.pid), '/t', '/f']); dev = null; }
const srv = createServer(async (q, s) => {
  const out = (o, c = 200) => { s.writeHead(c, { 'content-type': 'application/json' }); s.end(JSON.stringify(o)); };
  const good = r => out({ success: true, result: r, errors: [] });
  const bad = (code, message) => out({ success: false, errors: [{ code, message }] }, 400);
  const p = q.url.replace('/client/v4', '').split('?')[0];
  const b = await body(q);
  if (q.url === '/_deploy') { st.worker = true; st.deploys++; stopDev(); await startDev(JSON.parse(b).key); return out({}); }
  if (q.url === '/api') {
    if (!st.worker) return out({}, 404);
    try { const r = await fetch(`http://127.0.0.1:${DEV}/api`, { method: 'POST', headers: q.headers['content-type'] ? { 'content-type': q.headers['content-type'] } : {}, body: b }); return out(await r.json()); }
    catch { return out({}, 503); }
  }
  if (q.headers.authorization !== 'Bearer test-token') return bad(9109, 'Unauthorized');
  if (p === '/accounts') return good([{ id: 'acc1', name: 'รพ.สต.ทดสอบ' }]);
  if (p.endsWith('/workers/subdomain') && q.method === 'GET') return st.sub ? good({ subdomain: st.sub }) : bad(10007, 'no subdomain');
  if (p.endsWith('/workers/subdomain')) {
    const n = JSON.parse(b).subdomain; st.tries.push(n);
    if (n === 'taken') return bad(10031, 'unavailable');
    st.sub = n; return good({ subdomain: n });
  }
  if (p.endsWith('/d1/database') && q.method === 'GET') return good(st.db ? [st.db] : []);
  if (p.endsWith('/d1/database')) { st.db = { uuid: '11111111-2222-3333-4444-555555555555', name: JSON.parse(b).name }; return good(st.db); }
  if (p.endsWith('/workers/scripts')) return good(st.worker ? [{ id: 'khlangya' }] : []);
  return bad(404, p);
});
await new Promise(r => srv.listen(PORT, '127.0.0.1', r));

const fake = join(T, 'fake-wrangler.mjs');
writeFileSync(fake, `
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const a = process.argv.slice(2), L = process.env.XDG_CONFIG_HOME, f = L + '/ok';
const real = x => { const r = spawnSync(process.execPath, [${JSON.stringify(REAL)}, ...x], { encoding: 'utf8' }); process.stdout.write(r.stdout); process.stderr.write(r.stderr); if (r.status) process.exit(r.status); };
if (a[0] === 'auth') { if (!existsSync(f)) process.exit(1); console.log(JSON.stringify({ type: 'oauth', token: 'test-token' })); }
else if (a[0] === 'login') { if (!existsSync(L + '/once')) { mkdirSync(L, { recursive: true }); writeFileSync(L + '/once', ''); process.exit(1); } writeFileSync(f, ''); }
else if (a[0] === 'logout') { rmSync(f, { force: true }); }
else if (a[0] === 'd1') real(a.filter(x => x !== '--remote').concat('--local', '--persist-to', ${JSON.stringify(join(T, 'state'))}));
else if (a[0] === 'deploy') {
  real(a.concat('--dry-run'));
  const i = a.indexOf('--secrets-file');
  const key = i > 0 ? JSON.parse(readFileSync(a[i + 1], 'utf8')).SETUP_KEY : '';
  await fetch('${MOCK}/_deploy', { method: 'POST', body: JSON.stringify({ key }) });
}
`);

function install(input) {
  return new Promise(resolve => {
    const bat = join(dir, 'ติดตั้งระบบคลังยา.bat');
    const p = spawn(`"${bat}"`, { shell: true, windowsHide: true, cwd: T, env: {
      ...process.env, KHL_HOME: HOME, KHL_NOPAUSE: '1', KHL_TEST_API: MOCK, KHL_TEST_WRANGLER: fake } });
    let out = '';
    p.stdout.on('data', d => { out += d; process.stdout.write(d); });
    p.stderr.on('data', d => { out += d; });
    p.stdin.write(input.join('\r\n') + '\r\n');
    p.on('close', code => resolve({ code, out }));
  });
}
const call = async (fn, args = [], token = '') =>
  (await fetch(MOCK + '/api', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ fn, args, token }) })).json();

try {
  console.log('\n== ติดตั้งจากศูนย์ ==');
  const a = await install(['', '', 'taken', 'Ban Suan!', 'bansuan']);
  check('ติดตั้งสำเร็จ', a.code === 0, a.out.slice(-900));
  check('ล็อกอินไม่ผ่านครั้งแรกแล้วลองใหม่ได้', /ยังล็อกอินไม่สำเร็จ[\s\S]*ล็อกอินสำเร็จ/.test(a.out));
  check('ชื่อซ้ำ/ชื่อผิดรูปแบบให้ตั้งใหม่', st.tries.join() === 'taken,bansuan', st.tries.join());
  const key = (a.out.match(/setup#k=([a-f0-9]{36})/) || [])[1] || '';
  check('เปิดหน้าตั้งระบบพร้อมกุญแจ', key && a.out.includes('[open] ' + MOCK + '/setup#k=' + key));
  check('ไม่ทิ้งล็อกอินและกุญแจไว้ในเครื่อง', !existsSync(join(HOME, 'login')) && !existsSync(join(HOME, 'setup-key.json')));
  check('หน้า /setup เปิดได้', (await (await fetch(`http://127.0.0.1:${DEV}/setup`)).text()).includes('ตั้งระบบครั้งแรก'));

  console.log('\n== รันซ้ำก่อนตั้งผู้ดูแล (ปิดหน้าเว็บไปก่อน) ==');
  const b = await install(['', '']);
  const key2 = (b.out.match(/setup#k=([a-f0-9]{36})/) || [])[1] || '';
  check('ทำต่อได้และออกกุญแจใหม่', b.code === 0 && key2 && key2 !== key, b.out.slice(-600));
  const admin = { username: 'tester', password: 'x' + key2.slice(0, 12), name: 'ผู้ทดสอบ' };
  check('กุญแจเก่าใช้ไม่ได้', !(await call('setupFirstAdmin', [key, admin])).ok);

  if (process.argv.includes('--keep')) {
    console.log(`\nเปิดดู: http://127.0.0.1:${DEV}/setup#k=${key2}`);
    await new Promise(() => { });
  }
  const u = await call('setupFirstAdmin', [key2, admin]);
  check('สร้างผู้ดูแลได้', u.ok, JSON.stringify(u));
  const tk = u.data && u.data.session;
  check('บันทึกชื่อหน่วยงานได้', (await call('saveOnboardOrg', [{ orgName: 'รพ.สต.บ้านสวน' }], tk)).ok);
  check('สร้างผู้ดูแลซ้ำไม่ได้', !(await call('setupFirstAdmin', [key2, { ...admin, username: 'other' }])).ok);
  const boot = await call('bootData', [], tk);
  check('เปิดระบบเปล่าได้', boot.ok, JSON.stringify(boot).slice(0, 300));

  console.log('\n== รันซ้ำหลังใช้งานแล้ว = อัปเดต ==');
  const c0 = await install(['', '', '']);
  check('กด Enter เฉย ๆ = ยกเลิก ไม่แตะระบบ', c0.code === 1 && st.deploys === 2, 'deploys ' + st.deploys);
  const c = await install(['', '', '1']);
  check('อัปเดตสำเร็จ ไม่ออกกุญแจตั้งระบบ', c.code === 0 && !/setup#k/.test(c.out), c.out.slice(-600));
  check('ข้อมูลเดิมอยู่ครบ', (await call('getLoginInfo')).data.orgName === 'รพ.สต.บ้านสวน');

  console.log('\n== กันทับของเดิม ==');
  const keep = st.db; st.db = null;
  const d = await install(['', '']);
  check('มีโปรแกรมชื่อเดียวกันแต่ไม่มีฐานข้อมูล → หยุด', d.code === 1 && /หยุดไว้ก่อน/.test(d.out) && !st.db);
  st.db = keep;
  const vf = join(dir, 'system', 'app', 'version.txt'), v = readFileSync(vf, 'utf8');
  writeFileSync(vf, 'CF-0.1.0');
  const e = await install(['', '']);
  check('ไฟล์ติดตั้งเก่ากว่าระบบ → ไม่ลดรุ่น', e.code === 1 && /ใหม่กว่า/.test(e.out));
  writeFileSync(vf, v);
} finally { stopDev(); srv.close(); }
console.log(fails ? `\nไม่ผ่าน ${fails} ข้อ` : '\nผ่านทุกข้อ');
process.exit(fails ? 1 : 0);
