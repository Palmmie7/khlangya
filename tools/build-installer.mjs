/* สร้างไฟล์ติดตั้งสำเร็จรูปสำหรับหน่วยงานอื่น — npm run installer
 *   ../ตัวติดตั้ง/ติดตั้งระบบคลังยา-<รุ่น>.zip   (ไม่เข้า git)
 *
 * ในไฟล์มีเฉพาะโปรแกรมที่ประกอบแล้วกับโครงตาราง หยิบตามรายชื่อ ไม่กวาดทั้งโฟลเดอร์
 * และตรวจซ้ำว่าไม่มีชื่อหน่วยงาน อีเมล หรือรหัสฐานข้อมูลของระบบที่ใช้จริงหลุดไป — พบแม้แห่งเดียวหยุดทันที */

import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const OUT = process.env.INSTALLER_OUT || join(ROOT, '..', 'ตัวติดตั้ง');
const STAGE = join(OUT, '_stage');
const PKG = join(STAGE, 'ติดตั้งระบบคลังยา');
const SYS = join(PKG, 'system');
const APP = join(SYS, 'app');
const PUBLIC = ['index.html', 'qr.html', 'sticker.html', 'setup.html',
  'js/khreport.js', 'js/khlocal.js', 'js/gas-shim.js', 'vendor/sql-wasm.js', 'vendor/sql-wasm.wasm'];

execFileSync(process.execPath, [join(ROOT, 'tools', 'build-public.mjs')], { stdio: 'inherit' });
const version = readFileSync(join(ROOT, 'src', 'lib', 'util.js'), 'utf8').match(/APP_VERSION = '([^']+)'/)[1];
const wcfg = readFileSync(join(ROOT, 'wrangler.jsonc'), 'utf8');

rmSync(STAGE, { recursive: true, force: true });
['public/js', 'public/vendor', 'migrations'].forEach(d => mkdirSync(join(APP, d), { recursive: true }));
await build({
  entryPoints: [join(ROOT, 'src', 'index.js')], outfile: join(APP, 'worker.js'),
  bundle: true, format: 'esm', platform: 'neutral', target: 'es2022', charset: 'utf8', legalComments: 'none', logLevel: 'warning'
});
PUBLIC.forEach(f => copyFileSync(join(ROOT, 'public', f), join(APP, 'public', f)));
readdirSync(join(ROOT, 'migrations')).filter(f => /^\d{4}_\w+\.sql$/.test(f))
  .forEach(f => copyFileSync(join(ROOT, 'migrations', f), join(APP, 'migrations', f)));
writeFileSync(join(APP, 'version.txt'), version);
writeFileSync(join(APP, 'config.json'), JSON.stringify({ compatibility_date: wcfg.match(/"compatibility_date": "([^"]+)"/)[1] }));
['install.mjs', 'package.json', 'package-lock.json', 'welcome.txt'].forEach(f => copyFileSync(join(ROOT, 'installer', f), join(SYS, f)));
/* .bat ต้องขึ้นบรรทัดแบบ CRLF ไม่งั้น cmd หาป้าย goto ไม่เจอ */
const crlf = s => s.replace(/\r?\n/g, '\r\n');
writeFileSync(join(PKG, 'ติดตั้งระบบคลังยา.bat'), crlf(readFileSync(join(ROOT, 'installer', 'install.bat'), 'utf8')));
writeFileSync(join(PKG, 'อ่านก่อนติดตั้ง.txt'), '\ufeff' + crlf(readFileSync(join(ROOT, 'installer', 'อ่านก่อนติดตั้ง.txt'), 'utf8')));

const license = [join(ROOT, 'LICENSE'), join(ROOT, 'public-repo', 'LICENSE')].find(existsSync);
writeFileSync(join(PKG, 'LICENSE.txt'), crlf(readFileSync(license, 'utf8')));

/* ---------- ตรวจข้อมูลหลุด ---------- */
/* รูปแบบเฉพาะของหน่วยที่ดูแลโค้ด อยู่ใน private-patterns.mjs ซึ่งไม่เผยแพร่ */
const PRIV = join(ROOT, 'tools', 'private-patterns.mjs');
const BAD = [...(existsSync(PRIV) ? (await import(pathToFileURL(PRIV))).PRIVATE : []),
  /[\w.+-]+@(gmail|hotmail|outlook)\.com/i, /script\.google\.com\/macros\/s\//, /docs\.google\.com\/spreadsheets\/d\/[\w-]{20}/,
  /SETUP_KEY\s*=\s*['"][^'"]/];
const dbId = (wcfg.match(/"database_id": "([0-9a-f-]{36})"/) || [])[1];
if (dbId) BAD.push(new RegExp(dbId));
const walk = d => readdirSync(d).flatMap(f => { const p = join(d, f); return statSync(p).isDirectory() ? walk(p) : [p]; });
const files = walk(PKG);
const leaks = files.flatMap(f => {
  const t = readFileSync(f, 'utf8');
  return BAD.filter(r => r.test(t)).map(r => f.slice(PKG.length + 1) + ' → ' + r + ' : ' + t.slice(Math.max(0, t.search(r) - 40), t.search(r) + 40).replace(/\s+/g, ' '));
});
if (leaks.length) { console.error('หยุด: พบข้อมูลเฉพาะหน่วยงานในไฟล์ติดตั้ง\n' + leaks.join('\n')); process.exit(1); }

const zip = join(OUT, `ติดตั้งระบบคลังยา-${version}.zip`);
rmSync(zip, { force: true });
execFileSync('powershell.exe', ['-NoProfile', '-Command',
  'Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::CreateFromDirectory($env:KZ_SRC, $env:KZ_OUT, "Optimal", $true, [Text.Encoding]::UTF8)'],
  { env: { ...process.env, KZ_SRC: PKG, KZ_OUT: zip }, stdio: 'inherit' });
rmSync(STAGE, { recursive: true, force: true });
console.log(`ไฟล์ติดตั้ง ${files.length} ไฟล์ · ${(statSync(zip).size / 1048576).toFixed(1)} MB → ${zip}`);
