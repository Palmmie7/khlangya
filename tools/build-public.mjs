/* สร้างไฟล์ฝั่งเบราว์เซอร์ — รันอัตโนมัติก่อน npm run dev และ npm run deploy
 *   src/generated/schema.js   โครงตารางจาก migrations (เข้า git)
 *   public/js/khreport.js     ตัวคำนวณ Stock Card และตรวจทะเบียน (window.KhReport)
 *   public/js/khlocal.js      ตัวคำนวณรายงานทั้งคลังบนฐานในเครื่อง (window.KhLocal)
 *   public/vendor/sql-wasm.*  SQLite สำหรับเบราว์เซอร์ (sql.js) คัดลอกจาก node_modules
 *   public/js/gas-shim.js     ตัวแทน google.script.run ให้หน้าเว็บชุดเดิม (src/shim.js)
 *   public/index.html · qr.html · sticker.html  หน้าเว็บประกอบจาก ../Claude outputs (tools/build-app.mjs)
 * ไฟล์ใน public/js และ public/vendor ไม่เข้า git (สร้างใหม่ได้เสมอ) */

import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { schemaFromMigrations, schemaSource } from './gen-schema.mjs';
import { buildApp } from './build-app.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

mkdirSync(join(ROOT, 'src', 'generated'), { recursive: true });
writeFileSync(join(ROOT, 'src', 'generated', 'schema.js'), schemaSource(await schemaFromMigrations()), 'utf8');

await build({
  entryPoints: [join(ROOT, 'src', 'browser.js')],
  outfile: join(ROOT, 'public', 'js', 'khreport.js'),
  bundle: true,
  format: 'iife',
  globalName: 'KhReport',
  target: 'es2019',
  minify: true,
  legalComments: 'none',
  logLevel: 'warning'
});
await build({
  entryPoints: [join(ROOT, 'src', 'local.js')],
  outfile: join(ROOT, 'public', 'js', 'khlocal.js'),
  bundle: true,
  format: 'iife',
  globalName: 'KhLocal',
  target: 'es2019',
  minify: true,
  legalComments: 'none',
  logLevel: 'warning'
});
await build({
  entryPoints: [join(ROOT, 'src', 'shim.js')],
  outfile: join(ROOT, 'public', 'js', 'gas-shim.js'),
  bundle: true,
  format: 'iife',
  target: 'es2019',
  minify: true,
  legalComments: 'none',
  logLevel: 'warning'
});
buildApp(ROOT);
mkdirSync(join(ROOT, 'public', 'vendor'), { recursive: true });
['sql-wasm.js', 'sql-wasm.wasm'].forEach(f => copyFileSync(join(ROOT, 'node_modules', 'sql.js', 'dist', f), join(ROOT, 'public', 'vendor', f)));
console.log('built schema · khreport · khlocal · gas-shim · sql-wasm · หน้าเว็บ (index · qr · sticker)');
