/* จับคู่ชื่อยา แยกขนาดบรรจุ และตรวจสุขภาพทะเบียน — พอร์ตจาก Items.gs / Match.gs
 * ฟังก์ชันล้วน ใช้ได้ทั้งเซิร์ฟเวอร์และเบราว์เซอร์
 * งานที่เทียบทุกคู่ (ตรวจทะเบียน · จับคู่จำนวนมาก) ให้เบราว์เซอร์คำนวณ — แผนข้อ 7 รูปแบบรายงานหนัก
 * matchScore ผลเท่าเดิมทุกคะแนน แต่เตรียมค่าของแต่ละชื่อไว้ครั้งเดียว (feat) ไม่ต้องตัดคำซ้ำทุกคู่ */

import { num, txt } from '../lib/util.js';
import { fmtNum } from '../lib/dates.js';
import { CATEGORIES } from '../lib/constants.js';

/* ---------- แยกข้อความ "ขนาด" ของไฟล์ส่วนกลาง ---------- */

/** คำที่พบในไฟล์ (ตัวพิมพ์เล็ก) → [หน่วยนับย่อย, หน่วยส่วนกลาง] */
const UNIT_MAP = {
  'tab': ['เม็ด', 'กล่อง'], 'tab.': ['เม็ด', 'กล่อง'], 'tablet': ['เม็ด', 'กล่อง'], 'เม็ด': ['เม็ด', 'กล่อง'],
  'cap': ['แคปซูล', 'กล่อง'], 'capsule': ['แคปซูล', 'กล่อง'],
  'ml': ['ml', 'ขวด'], 'cc': ['ml', 'ขวด'],
  'gm': ['g', 'หลอด'], 'g': ['g', 'หลอด'], 'กรัม': ['g', 'หลอด'],
  'amp': ['amp', 'amp'], 'ampule': ['amp', 'amp'], 'vial': ['vial', 'vial'],
  'bottle': ['ขวด', 'ขวด'], 'ขวด': ['ขวด', 'ขวด'], 'ซอง': ['ซอง', 'กล่อง'], 'หลอด': ['หลอด', 'หลอด'],
  'กล่อง': ['กล่อง', 'กล่อง'], 'แพ็ค': ['แพ็ค', 'แพ็ค'], 'ห่อ': ['ห่อ', 'ห่อ'], 'ลูก': ['ลูก', 'ลูก'],
  'อัน': ['อัน', 'กล่อง'], 'ชิ้น': ['ชิ้น', 'กล่อง'], 'nb': ['แผง', 'แผง'],
  'dose': ['โดส', 'ขวด'], 'doses': ['โดส', 'ขวด'], 'โดส': ['โดส', 'ขวด']
};

/** หมวดตามไฟล์ส่วนกลาง → หมวดในระบบ (แทน mapCentralGroup_) */
export function mapCentralGroup(group) {
  const g = txt(group);
  if (!g) return 'ยาเม็ด';
  if (CATEGORIES.includes(g)) return g;
  if (/EENT/i.test(g)) return 'ยา EENT';
  if (/คุมกำเนิด/.test(g)) return 'ยาและเวชภัณฑ์คุมกำเนิด';
  if (/สมุนไพร/.test(g)) return 'สมุนไพร';
  if (/วัสดุ/.test(g)) return 'วัสดุ';
  if (/น้ำเกลือ/.test(g)) return 'น้ำเกลือ';
  if (/ยาฉีด/.test(g)) return 'ยาฉีด';
  if (/ยาน้ำ/.test(g)) return 'ยาน้ำ';
  if (/ภายนอก/.test(g)) return 'ยาภายนอก';
  return 'ยาเม็ด';
}

/** "กล่อง [100 อัน]" → {packUnit:'กล่อง', packSize:100, baseUnit:'อัน'} · "6/กล่อง" · "ตัว" (แทน parseSupplyUnit_) */
export function parseSupplyUnit(text) {
  const t = txt(text).replace(/\s+/g, ' ');
  let m = t.match(/^(.+?)\s*\[\s*([\d.,]+)\s*([^\]]*?)\s*\]$/);
  if (m) {
    let pack = txt(m[1].replace(/\(.*?\)/g, '')) || txt(m[3]) || 'หน่วย';
    const size = num(m[2].replace(/,/g, '')) || 1;
    const base = txt(m[3]) || pack;
    if (size > 1 && pack === base) pack = 'แพ็ค';
    return { packUnit: pack, packSize: size, baseUnit: size === 1 ? pack : base };
  }
  m = t.match(/^([\d.,]+)\s*([^\/\d]*?)\s*\/\s*(.+)$/);
  if (m) {
    const size = num(m[1].replace(/,/g, '')) || 1;
    return { packUnit: txt(m[3]), packSize: size, baseUnit: txt(m[2]) || 'ชิ้น' };
  }
  m = t.match(/^([^\/\d]+?)\s*\/\s*([\d.,]+)\s*(\S+)$/);
  if (m && num(m[2]) > 0) return { packUnit: txt(m[1]), packSize: num(m[2]), baseUnit: txt(m[3]) };
  m = t.match(/^1\s+(\S+)$/);
  if (m) return { packUnit: m[1], packSize: 1, baseUnit: m[1] };
  const u = t || 'หน่วย';
  return { packUnit: u, packSize: 1, baseUnit: u };
}

/** "500 tab" → { packSize, packUnit, baseUnit, needReview, hasNumber } (แทน parseSizeText_) */
export function parseSizeText(sizeText) {
  const s = txt(sizeText);
  const out = { packSize: 1, packUnit: 'หน่วย', baseUnit: 'หน่วย', needReview: false, hasNumber: false };
  if (!s) { out.needReview = true; return out; }
  if (/\[\s*[\d.,]+|^[\d.,]+\s*[^\/\d]*\/\s*[^\d\s]/.test(s)) {
    const sup = parseSupplyUnit(s);
    return { packSize: sup.packSize, packUnit: sup.packUnit, baseUnit: sup.baseUnit, needReview: false, hasNumber: true };
  }
  const m = s.match(/^([\d.,]+)\s*(.*)$/);
  let numPart = '', unitPart = s;
  if (m) { numPart = m[1]; unitPart = m[2]; }
  unitPart = unitPart.replace(/\(.*?\)/g, '').trim();
  const pair = UNIT_MAP[unitPart.toLowerCase()];
  if (pair) { out.baseUnit = pair[0]; out.packUnit = pair[1]; }
  else if (unitPart) { out.baseUnit = unitPart; out.packUnit = unitPart; out.needReview = true; }
  else { out.needReview = true; }
  if (numPart) {
    const n = num(numPart);
    out.packSize = n > 0 ? n : 1;
    out.hasNumber = n > 0;
  } else {
    out.packSize = 1;
    out.needReview = true;
  }
  if (out.baseUnit === out.packUnit && out.packSize !== 1) out.packUnit = 'กล่อง';
  return out;
}

/** ชื่อแบบบีบอัด ใช้เทียบว่าซ้ำไหม (แทน tightName_) */
export const tightName = name => txt(name).toLowerCase().replace(/[\s\.\-_,()]/g, '');

/** จัดรูปชื่อพ้อง — คั่นด้วยจุลภาค ตัดช่องว่างเกินและตัวซ้ำ (แทน cleanAliases_) */
export function cleanAliases(v) {
  const seen = {};
  return txt(v).split(/[,;|\n]/).map(s => txt(s)).filter(s => {
    if (!s) return false;
    const k = s.toLowerCase();
    if (seen[k]) return false;
    seen[k] = true;
    return true;
  }).join(', ');
}

/** เดาว่าเวชภัณฑ์ควรติดตาม Lot ไหม (แทน guessTrackLot_) */
const SUP_TRACK_RE = /ปลอดเชื้อ|sterile|ชุดตรวจ|แถบตรวจ|test|strip|น้ำยา|solution|ไหม|suture|เข็ม|needle|syringe|ไซริงค์|กระบอกฉีด|catheter|สายสวน|สายให้|ถุงมือ|glove|เจล|gel|ครีม|cream|cement|composite|resin|bond|etch|fluoride|ฟลูออไรด์|alginate|ฟิล์ม|film|ผ้าก๊อ[สซ]|gauze|swab|alcohol|แอลกอฮอล์|chlorhexidine|povidone|betadine|vaccine|หลอดเก็บเลือด|tube|lancet|เลนซ์/i;
export function guessTrackLot(name, category) {
  if (category === 'วัสดุสำนักงาน' || category === 'วัสดุงานบ้านงานครัว') return false;
  return SUP_TRACK_RE.test(txt(name));
}

/* ---------- คะแนนความเหมือนของชื่อยา (Match.gs) ---------- */

const FORM_PATTERNS = [
  ['solid', /(tablet|tabs|tab|capsule|caps|cap|เม็ด|แคปซูล)/],
  ['liquid', /(syrup|syr|suspension|susp|solution|sol|drops|drop|elixir|ยาน้ำ)/],
  ['topical', /(cream|gel|ointment|oint|paste|lotion|balm|ครีม|เจล|ขี้ผึ้ง)/],
  ['inj', /(injection|inj|vial|ampule|amp|ฉีด)/],
  ['eye', /(ophthalmic|oph|eye|e\.d)/],
  ['supp', /(suppository|suppo|supp|enema)/]
];
/* regex สร้างครั้งเดียว (ระบบเดิมสร้างใหม่ทุกครั้ง — ผลเหมือนกัน) */
const FORM_WORD = FORM_PATTERNS.map(f => [f[0], new RegExp('\\b' + f[1].source + '\\b')]);
const FORM_WORD_G = FORM_PATTERNS.map(f => new RegExp('\\b' + f[1].source + '\\b', 'g'));
const UNIT_FORM = {
  'tab': 'solid', 'tab.': 'solid', 'cap': 'solid', 'เม็ด': 'solid', 'แคปซูล': 'solid',
  'ml': 'liquid', 'cc': 'liquid', 'bottle': 'liquid', 'ขวด': 'liquid',
  'gm': 'topical', 'g': 'topical', 'กรัม': 'topical', 'หลอด': 'topical', 'ตลับ': 'topical',
  'vial': 'inj', 'amp': 'inj'
};

export function normName(s) {
  return String(s === null || s === undefined ? '' : s).toLowerCase()
    .replace(/\(.*?\)/g, ' ').replace(/[^a-z0-9฀-๿.]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function drugBase(s) {
  let n = normName(s).replace(/[\d.]+\s*(mg|mcg|g|ml|iu|%)/g, ' ');
  FORM_WORD_G.forEach(re => { n = n.replace(re, ' '); });
  return n.replace(/\s+/g, ' ').trim();
}

export function strengthSet(s) {
  const out = {};
  const re = /([\d.]+)\s*(mg|mcg|g|ml|iu|%)/g;
  let m;
  const t = String(s || '').toLowerCase();
  while ((m = re.exec(t)) !== null) out[parseFloat(m[1]) + '|' + m[2]] = true;
  return Object.keys(out).sort();
}

export function formSet(text, unitText) {
  const t = ' ' + normName(text) + ' ';
  const out = {};
  FORM_WORD.forEach(([k, re]) => { if (re.test(t)) out[k] = true; });
  const uf = UNIT_FORM[txt(unitText).toLowerCase().split('(')[0].trim()];
  if (uf) out[uf] = true;
  return Object.keys(out);
}

function bigramDice(a, b) {
  const A = String(a || '').replace(/\s/g, ''), B = String(b || '').replace(/\s/g, '');
  if (!A || !B) return 0;
  if (A === B) return 1;
  if (A.length < 2 || B.length < 2) return A === B ? 1 : 0;
  const counts = {};
  let total = 0;
  for (let i = 0; i < A.length - 1; i++) { const g = A.substr(i, 2); counts[g] = (counts[g] || 0) + 1; total++; }
  let inter = 0, totalB = 0;
  for (let j = 0; j < B.length - 1; j++) { const g = B.substr(j, 2); totalB++; if (counts[g] > 0) { counts[g]--; inter++; } }
  return (2 * inter) / (total + totalB);
}

const sameSet = (a, b) => a.length === b.length && a.join(',') === b.join(',');
const intersects = (a, b) => a.some(x => b.includes(x));

/** ค่าที่เตรียมไว้ของชื่อหนึ่ง — ใช้ซ้ำได้กับทุกคู่ */
export function feat(name, unit) {
  return { n: normName(name), f: formSet(name, unit), b: drugBase(name), s: strengthSet(name) };
}

/** คะแนน 0–100 จากค่าที่เตรียมไว้ (ผลเท่า matchScore_ ของระบบเดิม) */
export function scoreFeat(A, B) {
  const conflict = A.f.length && B.f.length && !intersects(A.f, B.f);
  let s;
  if (A.n && A.n === B.n) s = 100;
  else if (A.b && B.b && A.b === B.b) {
    if (A.s.length && B.s.length) s = sameSet(A.s, B.s) ? 97 : 70;
    else s = 92;
  } else {
    s = Math.max(bigramDice(A.b, B.b) * 92, bigramDice(A.n, B.n) * 100);
    if (A.s.length && B.s.length) s = sameSet(A.s, B.s) ? Math.min(100, s + 8) : s - 18;
  }
  if (conflict) s = Math.min(s, 58);
  return Math.max(0, Math.round(s));
}

export const matchScore = (nameA, unitA, nameB, unitB) => scoreFeat(feat(nameA, unitA), feat(nameB, unitB));

export const MATCH_AUTO = 88;
export const MATCH_SUGGEST = 60;

/** จับคู่รายการกับทะเบียน (ใช้งานอยู่) → [{ index, name, unitText, level, best, matches }] (แทน matchAgainstRegistry) */
export function matchAgainstItems(items, candidates) {
  const reg = (items || []).filter(i => i.status === 'ใช้งาน').map(it => ({ it, f: feat(it.name, it.sizeText) }));
  return (candidates || []).map((c, idx) => {
    const cf = feat(c.name, c.unitText);
    const scored = reg.map(({ it, f }) => ({
      itemId: it.itemId, name: it.name, sizeText: it.sizeText, category: it.category,
      packUnit: it.packUnit, packSize: it.packSize, baseUnit: it.baseUnit,
      centralSeq: it.centralSeq,
      score: scoreFeat(cf, f)
    })).sort((a, b) => b.score - a.score).slice(0, 4);
    const best = scored[0] || null;
    let level = 'none';
    if (best && best.score >= MATCH_AUTO) level = 'auto';
    else if (best && best.score >= MATCH_SUGGEST) level = 'suggest';
    return { index: idx, name: txt(c.name), unitText: txt(c.unitText), level, best: level === 'none' ? null : best, matches: scored.filter(s => s.score >= MATCH_SUGGEST) };
  });
}

/* ---------- ตรวจสุขภาพทะเบียน (แทน auditItems) ----------
 * data = { items: [รายการแบบ getItems], stocked: [รหัสรายการที่มีของคงเหลือ], storeKey: 'drug' | 'sup' } */
export function auditItemsCompute(data) {
  const items = data.items || [];
  const issues = [];
  const add = (level, type, item, message, fix) => issues.push({
    level, type, itemId: item.itemId, name: item.name, category: item.category, message, fix: fix || ''
  });

  const seen = {};
  items.forEach(a => {
    const k = normName(a.name);
    if (seen[k]) add('error', 'ชื่อซ้ำ', a, 'ชื่อซ้ำกับ ' + seen[k].itemId + ' (' + seen[k].name + ')', 'ลบรายการที่ซ้ำ หรือเปลี่ยนชื่อให้ต่างกัน');
    else seen[k] = a;
  });
  const fs = items.map(it => feat(it.name, it.sizeText));
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      if (fs[i].n === fs[j].n) continue;
      const sc = scoreFeat(fs[i], fs[j]);
      if (sc >= 93) add('warn', 'ชื่อคล้ายกัน', items[i], 'คล้ายกับ ' + items[j].itemId + ' — ' + items[j].name + ' (' + sc + '%)', 'ตรวจว่าเป็นรายการเดียวกันหรือไม่');
    }
  }

  items.forEach(it => {
    if (!it.baseUnit || !it.packUnit) { add('error', 'หน่วยไม่ครบ', it, 'ยังไม่ได้ระบุหน่วยนับย่อยหรือหน่วยส่วนกลาง', 'แก้ไขรายการแล้วเติมหน่วยให้ครบ'); return; }
    if (!(it.packSize > 0)) add('error', 'ขนาดบรรจุผิด', it, 'จำนวนต่อหน่วยส่วนกลางต้องมากกว่า 0', 'ใส่จำนวนต่อหน่วยให้ถูกต้อง');
    if (it.baseUnit === it.packUnit && it.packSize > 1) {
      add('warn', 'หน่วยขัดกัน', it, 'หน่วยย่อยกับหน่วยส่วนกลางเป็นคำเดียวกัน (' + it.baseUnit + ') แต่ตั้งไว้ ' + it.packSize + ' ต่อหน่วย',
        'ถ้า 1 ' + it.packUnit + ' = ' + it.packSize + ' ชิ้นย่อย ให้เปลี่ยนชื่อหน่วยย่อย เช่น เม็ด');
    }
    if (it.baseUnit !== it.packUnit && it.packSize === 1) {
      add('warn', 'หน่วยขัดกัน', it, 'หน่วยย่อย (' + it.baseUnit + ') ต่างจากหน่วยส่วนกลาง (' + it.packUnit + ') แต่ตั้งไว้ 1 ต่อหน่วย',
        'ตรวจว่า 1 ' + it.packUnit + ' มีกี่ ' + it.baseUnit);
    }
  });

  items.forEach(it => {
    if (!it.sizeText) return;
    const parsed = parseSizeText(it.sizeText);
    if (parsed.hasNumber && Math.abs(parsed.packSize - it.packSize) > 0.001) {
      add('warn', 'ขนาดไม่ตรงกับไฟล์ส่วนกลาง', it,
        'ไฟล์ส่วนกลางระบุ "' + it.sizeText + '" (' + fmtNum(parsed.packSize) + ') แต่ทะเบียนตั้งไว้ ' + fmtNum(it.packSize),
        'แก้ให้ตรงกัน มิฉะนั้นจำนวนในใบเบิกจะเพี้ยน');
    }
  });

  const CAT_FORM = { 'ยาเม็ด': 'solid', 'ยาน้ำ': 'liquid', 'ยาฉีด': 'inj', 'ยาภายนอก': 'topical', 'ยา EENT': 'eye' };
  items.forEach(it => {
    const want = CAT_FORM[it.category];
    if (!want) return;
    const f = formSet(it.name + ' ' + it.sizeText, it.packUnit);
    if (f.length && !f.includes(want)) add('info', 'หมวดหมู่น่าจะไม่ตรง', it, 'อยู่หมวด "' + it.category + '" แต่ชื่อ/หน่วยบอกว่าเป็นรูปแบบ ' + f.join(', '), 'ตรวจหมวดหมู่อีกครั้ง');
  });

  const drugStore = data.storeKey === 'drug';
  items.forEach(it => {
    if (!drugStore || ['วัสดุ', 'สมุนไพร', 'วัคซีน'].includes(it.category)) return;
    if (!strengthSet(it.name).length) add('info', 'ชื่อไม่มีความแรง', it, 'ชื่อยาไม่มีตัวเลขความแรง เช่น 500 mg', 'เติมความแรงให้ชื่อชัดเจนขึ้น');
    if (/\s{2,}/.test(it.name) || it.name !== it.name.trim()) add('info', 'ชื่อมีช่องว่างเกิน', it, 'ชื่อมีช่องว่างซ้ำหรือเว้นวรรคหัวท้าย', 'ลบช่องว่างส่วนเกิน');
  });

  items.forEach(it => {
    if (it.category === 'วัคซีน') return;
    if (!it.centralName && !it.centralSeq) {
      add('info', 'ยังไม่ผูกกับไฟล์ส่วนกลาง', it, 'รายการนี้ไม่มีคู่ในทะเบียนส่วนกลาง จะไม่ปรากฏในใบเบิก', 'ถ้าเป็นรายการที่ต้องเบิก ให้นำเข้าไฟล์ส่วนกลางแล้วจับคู่ใหม่');
    }
  });

  const remain = {};
  (data.stocked || []).forEach(id => { remain[id] = true; });
  items.forEach(it => {
    if (remain[it.itemId] && !it.costPack) add('info', 'ยังไม่มีราคาทุน', it, 'มีของในคลังแต่ยังไม่เคยกรอกราคาทุน', 'กรอกราคาตอนรับเข้าครั้งถัดไป หรือแก้ย้อนหลังในชีตบันทึกรับเข้า');
  });

  const count = { error: 0, warn: 0, info: 0 };
  issues.forEach(i => { count[i.level]++; });
  const byType = {};
  issues.forEach(i => { byType[i.type] = (byType[i.type] || 0) + 1; });
  return {
    total: items.length, issues, count, byType,
    clean: items.length - Object.keys(issues.reduce((a, i) => { a[i.itemId] = 1; return a; }, {})).length
  };
}
