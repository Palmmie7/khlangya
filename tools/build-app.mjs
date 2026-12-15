/* ประกอบหน้าเว็บจากไฟล์ชุดเดียวกับระบบเดิม (../Claude outputs/*.html) → public/
 *
 *   index.html    แอปหลัก (Index.html + include ทุกไฟล์)
 *   qr.html       หน้าบันทึกอุณหภูมิผ่าน QR (PublicTemp.html) — Worker ส่งให้เมื่อเปิด /?p=t&k=โทเคน
 *   sticker.html  โปรแกรมพิมพ์สติกเกอร์ (StickerApp.html)
 *
 * แทนที่ <?!= include('ไฟล์'); ?> ด้วยเนื้อไฟล์ และใส่ตัวแทน google.script.run (src/shim.js) ก่อนสคริปต์ของหน้าเว็บ
 * แก้หน้าเว็บที่ Claude outputs ที่เดียว ได้ทั้งระบบเดิมและระบบใหม่ระหว่างทดสอบคู่ขนาน
 * ไฟล์ผลลัพธ์ไม่เข้า git (สร้างใหม่ทุกครั้งที่ build) */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const SHIM_TAGS = [
  '<script src="/vendor/sql-wasm.js"></script>',
  '<script src="/js/khreport.js"></script>',
  '<script src="/js/khlocal.js"></script>',
  '<script src="/js/gas-shim.js"></script>'
].join('\n');

export function buildApp(root) {
  /* ชุดเผยแพร่เก็บหน้าเว็บไว้ใน web/ · ที่เก็บหลักอยู่ใน ../Claude outputs */
  const src = [join(root, 'web'), join(root, '..', 'Claude outputs')].find(d => existsSync(join(d, 'Index.html'))) || join(root, 'web');
  if (!existsSync(join(src, 'Index.html'))) {
    console.log('ข้าม: ไม่พบหน้าเว็บที่ ' + src);
    return false;
  }
  const read = f => readFileSync(join(src, f + (f.endsWith('.html') ? '' : '.html')), 'utf8');
  const includes = html => html.replace(/<\?!=\s*include\('([A-Za-z0-9_]+)'\);?\s*\?>/g, (_, f) => read(f));
  const leftover = (name, html) => {
    const m = html.match(/<\?[\s\S]{0,80}/);
    if (m) throw new Error(name + ': ยังมีคำสั่งแม่แบบ GAS ที่แปลงไม่ได้ — ' + m[0]);
    return html;
  };
  const withShim = html => html.replace('</head>', SHIM_TAGS + '\n</head>');

  /* แอปหลัก — base target=_top ของ GAS (หน้าเว็บอยู่ใน iframe) ไม่ต้องใช้แล้ว */
  const app = withShim(includes(read('Index')).replace('<base target="_top">\n', ''));
  writeFileSync(join(root, 'public', 'index.html'), leftover('index.html', app), 'utf8');

  /* หน้า QR — โทเคนอ่านจากที่อยู่หน้า (เดิมเซิร์ฟเวอร์ฝังมา) รับเฉพาะรูปแบบโทเคนจริง กันการฝังสคริปต์ผ่านลิงก์ */
  const qr = withShim(includes(read('PublicTemp')).replace('<base target="_top">\n', '').replace(
    /var TOKEN = <\?!=\s*JSON\.stringify\(token\)\s*\?>;/,
    "var TOKEN = (function () { var k = new URLSearchParams(location.search).get('k') || ''; return /^[a-f0-9]{14}$/i.test(k) ? k : ''; })();"));
  writeFileSync(join(root, 'public', 'qr.html'), leftover('qr.html', qr), 'utf8');

  writeFileSync(join(root, 'public', 'sticker.html'), leftover('sticker.html', read('StickerApp')), 'utf8');
  return true;
}
