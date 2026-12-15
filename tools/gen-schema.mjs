/* สร้าง src/generated/schema.js — โครงตาราง (ชื่อคอลัมน์ ชนิด คีย์หลัก) จาก migrations/*.sql
 * ใช้ทั้งฝั่ง Worker (เลือกคอลัมน์ที่ส่งในสำเนาข้อมูล) และเบราว์เซอร์ (สร้างตารางในฐาน SQLite ในเครื่อง)
 * รันอัตโนมัติใน npm run build · ไฟล์ผลลัพธ์เข้า git (ชุดทดสอบใช้โดยไม่ต้อง build) */

import initSqlJs from 'sql.js';
import { readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

export async function schemaFromMigrations() {
  const SQL = await initSqlJs();
  const db = new SQL.Database();
  const dir = join(ROOT, 'migrations');
  readdirSync(dir).filter(f => f.endsWith('.sql')).sort().forEach(f => db.exec(readFileSync(join(dir, f), 'utf8')));
  const tables = db.exec(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'd1_%' ORDER BY name`)[0].values.map(r => r[0]);
  const out = {};
  tables.forEach(t => {
    out[t] = db.exec(`PRAGMA table_info('${t}')`)[0].values.map(r => [r[1], r[2], r[5]]);   // ชื่อ ชนิด ลำดับคีย์หลัก
  });
  db.close();
  return out;
}

export function schemaSource(schema) {
  return '/* สร้างอัตโนมัติโดย tools/gen-schema.mjs จาก migrations/*.sql — อย่าแก้ด้วยมือ */\n' +
    'export const SCHEMA = ' + JSON.stringify(schema, null, 0).replace(/\],"/g, '],\n  "') + ';\n';
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}` || process.argv[1].endsWith('gen-schema.mjs')) {
  const src = schemaSource(await schemaFromMigrations());
  mkdirSync(join(ROOT, 'src', 'generated'), { recursive: true });
  writeFileSync(join(ROOT, 'src', 'generated', 'schema.js'), src, 'utf8');
  console.log('built src/generated/schema.js');
}
