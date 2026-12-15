/* นำเข้าข้อมูลจากไฟล์ Excel ของระบบเดิม (Google Sheets) — รันซ้ำได้ทุกเมื่อ
 *
 *   npm run import:gas                          แปลงไฟล์ในโฟลเดอร์วันที่ล่าสุด เขียน SQL + รายงาน (ยังไม่แตะฐาน)
 *   npm run import:gas -- --apply=local         แปลงแล้วนำเข้าฐานบนเครื่อง และตรวจจำนวนแถว
 *   npm run import:gas -- --apply=remote        นำเข้าฐานบน Cloudflare จริง (ทำเมื่อผลบนเครื่องผ่านแล้วเท่านั้น)
 *   npm run import:gas -- --apply=remote --check-only   ตรวจจำนวนแถวในฐานอย่างเดียว ไม่นำเข้าซ้ำ
 *   npm run import:gas -- <โฟลเดอร์>             ใช้ไฟล์จากโฟลเดอร์ที่ระบุ
 *
 * ไฟล์ข้อมูลอยู่ใน ฐานข้อมูลเดิม/ (ไม่เข้า git) — ดู docs/ข้อมูลและการนำเข้า.md
 */

import { readFileSync, readdirSync, statSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join, basename, relative } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as XLSX from 'xlsx';
import { readWorkbook, convert, toSql, expectedCounts } from '../src/import/gas.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DATA = join(ROOT, 'ฐานข้อมูลเดิม');
const OUT_SQL = join(DATA, 'แปลงแล้ว', 'import.sql');

const args = process.argv.slice(2);
const apply = (args.find(a => a.startsWith('--apply=')) || '').split('=')[1] || '';
const folderArg = args.find(a => !a.startsWith('--'));
const checkOnly = args.includes('--check-only');   // ตรวจจำนวนแถวในฐานอย่างเดียว ไม่นำเข้าซ้ำ

function latestSourceFolder() {
  const base = join(DATA, 'ต้นฉบับ');
  if (!existsSync(base)) throw new Error(`ไม่พบโฟลเดอร์ ${base}`);
  const dirs = readdirSync(base).filter(d => statSync(join(base, d)).isDirectory()).sort();
  if (!dirs.length) throw new Error(`ไม่มีโฟลเดอร์วันที่ใน ${base}`);
  return join(base, dirs[dirs.length - 1]);
}

const pad = n => String(n).padStart(2, '0');
function stampNow() {
  const d = new Date(Date.now() + 7 * 3600000);   // เวลาไทย
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

/* ---------- แปลง ---------- */

const folder = folderArg ? folderArg : latestSourceFolder();
const xlsxFiles = readdirSync(folder).filter(f => /\.xlsx$/i.test(f) && !f.startsWith('~$'));
if (!xlsxFiles.length) { console.error(`ไม่มีไฟล์ .xlsx ใน ${folder}`); process.exit(1); }

const t0 = Date.now();
const files = xlsxFiles.map(name => ({ name, sheets: readWorkbook(XLSX, readFileSync(join(folder, name))) }));
const { rows, report, check } = convert(files);
const at = stampNow();
const sql = toSql(rows, { source: relative(ROOT, folder), at });
mkdirSync(join(DATA, 'แปลงแล้ว'), { recursive: true });
writeFileSync(OUT_SQL, sql, 'utf8');
const expected = expectedCounts(rows);

/* ---------- รายงาน ---------- */

const lines = [];
const P = s => lines.push(s);
P(`# รายงานนำเข้า ${at}`);
P('');
P(`ต้นทาง: \`${relative(ROOT, folder)}\` · ใช้เวลาแปลง ${((Date.now() - t0) / 1000).toFixed(1)} วินาที · ไฟล์ SQL ${(sql.length / 1024).toFixed(0)} KB`);
P('');
P('## ไฟล์');
P('');
P('| ไฟล์ | คลัง | ชีต |');
P('|---|---|---:|');
for (const f of report.files) P(`| ${f.name} | ${f.store}${f.main ? ' (ไฟล์หลัก)' : ''} | ${f.sheets} |`);
P('');
P('## เทียบยอดกับชีต "รายงานแยก Lot" ของระบบเดิม');
P('');
const lotOk = check.mismatched.length === 0 && check.onlyInSheet.length === 0 && check.onlyInImport.length === 0;
P(`${lotOk ? 'ผ่าน' : 'ไม่ผ่าน'} — Lot ในชีต ${check.lots} · ตรงกัน ${check.matched} · ยอดไม่ตรง ${check.mismatched.length} · มีในชีตแต่ไม่มีในข้อมูลนำเข้า ${check.onlyInSheet.length} · มีในข้อมูลนำเข้าแต่ไม่มีในชีต ${check.onlyInImport.length}`);
for (const [title, list] of [['ยอดไม่ตรง', check.mismatched], ['มีในชีตแต่ไม่มีในข้อมูลนำเข้า', check.onlyInSheet], ['มีในข้อมูลนำเข้าแต่ไม่มีในชีต', check.onlyInImport]]) {
  if (!list.length) continue;
  P('');
  P(`### ${title}`);
  P('');
  list.slice(0, 30).forEach(s => P(`- ${s}`));
  if (list.length > 30) P(`- … และอีก ${list.length - 30} รายการ`);
}
P('');
P('## จำนวนแถว');
P('');
P('| ตาราง | อ่าน | นำเข้า | ข้าม | แยกคลัง |');
P('|---|---:|---:|---:|---|');
for (const [table, t] of Object.entries(report.tables)) {
  const by = expected[table] ? Object.entries(expected[table]).map(([s, n]) => `${s} ${n}`).join(' · ') : '';
  P(`| ${table} | ${t.read} | ${t.kept} | ${t.skipped} | ${by} |`);
}
P('');
P('## สิ่งที่แก้ให้ระหว่างแปลง');
P('');
let anyEvent = false;
for (const [table, t] of Object.entries(report.tables)) {
  for (const [kind, e] of Object.entries(t.events)) {
    anyEvent = true;
    P(`- **${table}** · ${kind} — ${e.count} ช่อง${e.detail ? ` (${e.detail})` : ''}`);
    e.examples.forEach(x => P(`  - ตัวอย่าง: ${x}`));
  }
}
if (!anyEvent) P('ไม่มี');
if (report.multiExpiry && report.multiExpiry.length) {
  P('');
  P('## ควรตรวจในระบบเดิม: Lot เดียวกันแต่วันหมดอายุต่างกัน');
  P('');
  P('รับเข้าหลายครั้งด้วยเลข Lot เดียวกันแต่ใส่วันหมดอายุไม่เท่ากัน — มักเป็นการพิมพ์ผิด นำเข้าตามที่บันทึกไว้ทุกแถว ระบบคิดวันหมดอายุของ Lot จากการรับครั้งแรก (เหมือนระบบเดิม)');
  P('');
  report.multiExpiry.forEach(s => P(`- ${s}`));
}
if (report.notes.length) {
  P('');
  P('## หมายเหตุ');
  P('');
  report.notes.forEach(n => P(`- ${n}`));
}
if (report.problems.length) {
  P('');
  P('## ปัญหา');
  P('');
  report.problems.forEach(n => P(`- ${n}`));
}
P('');
P('## หมายเหตุการนำเข้าผู้ใช้');
P('');
P('บัญชีที่ชื่อซ้ำกับบัญชีที่สร้างบน Cloudflare ไว้แล้วจะถูกข้าม (คงบัญชีบน Cloudflare)');

/* ---------- นำเข้าฐาน ---------- */

function wrangler(argv) {
  const cmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  const r = spawnSync(cmd, ['wrangler', ...argv], { cwd: ROOT, encoding: 'utf8', shell: process.platform === 'win32', maxBuffer: 64 * 1024 * 1024 });
  return { ok: r.status === 0, out: (r.stdout || '') + (r.stderr || '') };
}

let applyOk = null;
if (apply === 'local' || apply === 'remote') {
  const where = apply === 'local' ? '--local' : '--remote';
  const rel = p => relative(ROOT, p).replace(/\\/g, '/');
  console.log(`กำลัง${checkOnly ? 'ตรวจ' : 'นำเข้า'}ฐาน${apply === 'local' ? 'บนเครื่อง' : 'บน Cloudflare'} …`);
  if (!checkOnly) {
    const mig = wrangler(['d1', 'migrations', 'apply', 'DB', where]);
    if (!mig.ok) { console.error(mig.out); process.exit(1); }
    const ex = wrangler(['d1', 'execute', 'DB', where, '--yes', '--file', rel(OUT_SQL)]);
    if (!ex.ok) { console.error(ex.out); process.exit(1); }
  }

  /* ตรวจจำนวนแถวในฐานเทียบกับที่แปลงได้ — คำสั่งเดียวคืนผลเป็น JSON
   * (ฐานบน Cloudflare ไม่ส่งผลของคำสั่งที่รันจากไฟล์กลับมา จึงใช้ --command · ข้อความเป็น ASCII ล้วน กันปัญหาเครื่องหมายบน Windows) */
  const SHARED = ['settings', 'users', 'temp_points', 'temp_recorders', 'temp_logs', 'qr_log', 'edit_log', 'import_log', 'point_log'];
  const fields = Object.keys(expected).map(t => `'${t}', ` + (t === 'users'
    ? '(SELECT COUNT(*) FROM users WHERE src_row IS NOT NULL)'
    : SHARED.includes(t)
      ? `(SELECT COUNT(*) FROM ${t})`
      : `(SELECT json_group_object(store, n) FROM (SELECT store, COUNT(*) AS n FROM ${t} GROUP BY store))`));
  const q = wrangler(['d1', 'execute', 'DB', where, '--json', '--command', `"SELECT json_object(${fields.join(', ')}) AS r"`]);
  const have = {};
  try {
    const r = JSON.parse(JSON.parse(q.out.slice(q.out.indexOf('[')))[0].results[0].r);
    for (const [t, v] of Object.entries(r)) have[t] = typeof v === 'number' ? { 'ใช้ร่วม': v } : (typeof v === 'string' ? JSON.parse(v) : v || {});
  } catch { console.error(q.out); process.exit(1); }

  P('');
  P(`## ผลนำเข้า${apply === 'local' ? 'ฐานบนเครื่อง' : 'ฐานบน Cloudflare'}`);
  P('');
  P('| ตาราง | คลัง | ควรมี | ในฐาน | |');
  P('|---|---|---:|---:|---|');
  applyOk = true;
  for (const [t, by] of Object.entries(expected)) {
    for (const [s, n] of Object.entries(by)) {
      const h = (have[t] || {})[s] || 0;
      /* ผู้ใช้: ชื่อซ้ำกับบัญชีที่มีอยู่ถูกข้ามได้ จึงยอมให้น้อยกว่า */
      const ok = t === 'users' ? h <= n && h > 0 : h === n;
      if (!ok) applyOk = false;
      P(`| ${t} | ${s} | ${n} | ${h} | ${ok ? 'ตรง' : '**ไม่ตรง**'}${t === 'users' && h < n ? ` (ข้ามชื่อซ้ำ ${n - h})` : ''} |`);
    }
  }
}

mkdirSync(join(DATA, 'รายงานนำเข้า'), { recursive: true });
const reportPath = join(DATA, 'รายงานนำเข้า', `${at.replace(/[: ]/g, '-')}${apply ? '_' + apply : ''}.md`);
writeFileSync(reportPath, lines.join('\n') + '\n', 'utf8');

/* ---------- สรุปบนจอ ---------- */

const totalKept = Object.values(report.tables).reduce((a, t) => a + t.kept, 0);
const totalSkip = Object.values(report.tables).reduce((a, t) => a + t.skipped, 0);
console.log(`แปลง ${report.files.length} ไฟล์ · นำเข้าได้ ${totalKept} แถว · ข้าม ${totalSkip} แถว`);
console.log(`เทียบรายงานแยก Lot: ${check.matched}/${check.lots} ตรง${lotOk ? '' : ` · ไม่ตรง ${check.mismatched.length} · ขาด ${check.onlyInSheet.length} · เกิน ${check.onlyInImport.length}`}`);
if (applyOk !== null) console.log(`ตรวจจำนวนแถวในฐาน: ${applyOk ? 'ตรงทุกตาราง' : 'มีตารางไม่ตรง — ดูรายงาน'}`);
if (report.problems.length) console.log('ปัญหา:\n- ' + report.problems.join('\n- '));
console.log(`SQL:    ${relative(ROOT, OUT_SQL)}`);
console.log(`รายงาน: ${relative(ROOT, reportPath)}`);
process.exit(report.problems.length || !lotOk || applyOk === false ? 1 : 0);
