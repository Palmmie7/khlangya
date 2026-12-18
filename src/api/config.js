/* ตั้งค่าระบบ — พอร์ตจาก Config.gs
 * คำสั่งที่เกี่ยวกับไฟล์ Google Sheets (สร้างไฟล์คลัง ซ่อมคอลัมน์ ที่อยู่เว็บแอป) ไม่มีความหมายในระบบใหม่
 * แต่ยังตอบด้วยรูปแบบเดิม หน้าเว็บเดิมจึงไม่พัง */

import { AppError, APP_VERSION, nowBkk, num, STORES, STORE_DEFAULT, txt } from '../lib/util.js';
import {
  APP_NAME, COLD_CATEGORIES, DEFAULT_SETTINGS, EXP_YEAR_PALETTE, IN_TYPES, LOSS_TYPES, OUT_TYPES,
  POINT_DEFAULTS, POINT_TYPE, SESSIONS, STORE_META, TRANSFER_TYPES, ACCESS_PENDING
} from '../lib/constants.js';
import { DRUG_GROUPS, GROUP_DEFAULT, fiscalYearOf, fmtDate, todayIso } from '../lib/dates.js';
import { getMeta, setting, settingsMap, writeSettings } from '../lib/settings.js';
import { assertRole } from './guard.js';
import { getItems } from './items.js';
import { getTodayTemperatureStatus } from './temperature.js';

/** ลิงก์ที่ใช้บ่อย — JSON [{name,url,desc}] รับเฉพาะ http/https (กันลิงก์ javascript:) */
export function parseLinks(raw) {
  let a = [];
  try { a = JSON.parse(raw || '[]'); } catch { a = []; }
  if (!Array.isArray(a)) return [];
  return a.map(l => ({ name: txt(l && l.name), url: txt(l && l.url), desc: txt(l && l.desc) }))
    .filter(l => l.name && /^https?:\/\//i.test(l.url));
}

const storeMeta = s => STORE_META[s] || STORE_META[STORE_DEFAULT];

/** ค่าที่หน้าเว็บต้องใช้ (แทน getAppConfig) */
export async function getAppConfig(c) {
  const map = await settingsMap(c);
  const st = c.store;
  const meta = storeMeta(st);
  const keeper = map[meta.keeperKey] || '';
  let shape3d = {};
  try { shape3d = JSON.parse(map['รูปทรง 3D ตามหน่วย'] || '{}') || {}; } catch { shape3d = {}; }
  const links = parseLinks(map['ลิงก์ที่ใช้บ่อย']);
  return {
    store: {
      name: st, key: meta.key, title: meta.title,
      ready: true,                       // ฐานข้อมูลเดียว — ทุกคลังพร้อมเสมอ
      temperature: meta.temperature, groups: meta.groups,
      list: STORES.map(s => ({ name: s, key: storeMeta(s).key, title: storeMeta(s).title, ready: true }))
    },
    version: APP_VERSION,
    appName: APP_NAME,
    orgName: map['ชื่อหน่วยบริการ'] || APP_NAME,
    orgShort: map['ชื่อย่อหน่วยบริการ'] || '',
    orgParent: map['สังกัด'] || '',
    district: map['ใบปะหน้า: อำเภอ'] || '',
    province: map['ใบปะหน้า: จังหวัด'] || '',
    supplier: map['หน่วยงานต้นสังกัดที่เบิกยา'] || '',
    fiscalYear: map['ปีงบประมาณปัจจุบัน'] || '',
    preparerName: map[meta.preparerKey] || (st === STORE_DEFAULT ? '' : keeper),
    preparerPosition: map[meta.preparerPosKey] || (st === STORE_DEFAULT ? '' : (map[meta.keeperPosKey] || '')),
    keeperName: keeper,
    keeperPosition: map[meta.keeperPosKey] || meta.keeperPosDefault,
    directorName: map['ชื่อผู้บริหาร'] || '',
    directorPosition: map['ตำแหน่งผู้บริหาร'] || 'ผู้อำนวยการ',
    monthsPerRound: num(map['จำนวนเดือนต่อรอบเบิก']) || 2,
    expireAlertDays: num(map['เตือนใกล้หมดอายุ (วัน)']) || 90,
    expireCriticalDays: num(map['เตือนใกล้หมดอายุระดับวิกฤต (วัน)']) || 30,
    categories: meta.categories,
    drugGroups: meta.groups ? DRUG_GROUPS : [GROUP_DEFAULT],
    coldCategories: meta.temperature ? COLD_CATEGORIES : [],
    inTypes: IN_TYPES,
    outTypes: OUT_TYPES,
    lossTypes: LOSS_TYPES,
    transferTypes: TRANSFER_TYPES,
    sessions: SESSIONS,
    pointTypes: [POINT_TYPE.FRIDGE, POINT_TYPE.ROOM],
    pointDefaults: POINT_DEFAULTS,
    webAppUrl: c.origin || '',
    lastUpdate: (await getMeta(c, 'LAST_UPDATE', '')) || '-',
    menuIcons: map['สีไอคอนเมนู'] === 'โทนเทา' ? 'โทนเทา' : 'สีสัน',
    shape3d,
    links
  };
}

/** ข้อมูลตอนเปิดคลังทั้งหมดในคำขอเดียว (แทน bootData) — คลังที่มีอุณหภูมิได้สถานะการบันทึกวันนี้ด้วย */
export async function bootData(c) {
  const cfg = await getAppConfig(c);
  const out = { cfg, items: [], temp: [], expColors: null, dashboard: null, pendingAccess: 0 };
  if (c.user && c.user.role === 'Admin') out.pendingAccess = await pendingAccessCount(c);
  out.items = await getItems(c);
  try { out.expColors = await getExpiryYearColors(c); } catch { out.expColors = null; }
  if (cfg.store.temperature) {
    try { out.temp = await getTodayTemperatureStatus(c); } catch { out.temp = []; }
  }
  return out;
}

export async function pendingAccessCount(c) {
  const r = await c.db.prepare('SELECT COUNT(*) AS n FROM users WHERE status = ?').bind(ACCESS_PENDING).first();
  return r ? r.n : 0;
}

/* ---------- ตั้งค่าระบบ (Admin) ---------- */

export async function getSettingsData(c) {
  assertRole(c, ['Admin']);
  const { results } = await c.db.prepare('SELECT key, value, note FROM settings').all();
  const rows = results.map(r => ({ key: r.key, value: r.value, note: r.note }));
  /* คีย์ที่ยังไม่มีในตาราง แสดงค่าตั้งต้นไว้ให้แก้ได้ เซฟแล้วจะเพิ่มแถวให้ */
  const has = {};
  rows.forEach(r => { has[txt(r.key)] = true; });
  DEFAULT_SETTINGS.forEach(d => { if (!has[d[0]]) rows.push({ key: d[0], value: d[1], note: d[2] }); });
  return rows;
}

export async function saveSettings(c, pairs) {
  assertRole(c, ['Admin']);
  await writeSettings(c, pairs);
  return 'บันทึกการตั้งค่าเรียบร้อย';
}

/* ---------- ปีงบประมาณ (แทน getFiscalYears) ---------- */

const fiscalLabel = fy => 'ปีงบ ' + num(fy);

export async function getFiscalYears(c) {
  const cur = fiscalYearOf(todayIso());
  const { results } = await c.db.prepare(`
    SELECT DISTINCT CAST(substr(date, 1, 4) AS INTEGER) + 543 + (CAST(substr(date, 6, 2) AS INTEGER) >= 10) AS fy
      FROM (SELECT date FROM stock_in WHERE store = ?1 UNION SELECT date FROM stock_out WHERE store = ?1)
     WHERE date <> ''`).bind(c.store).all();
  const set = new Set([cur, ...results.map(r => r.fy).filter(Boolean)]);
  return {
    current: cur,
    currentLabel: fiscalLabel(cur),
    years: [...set].sort((a, b) => b - a).map(y => {
      const start = `${y - 544}-10-01`, end = `${y - 543}-09-30`;
      return {
        year: y, label: fiscalLabel(y),
        range: fmtDate(start) + ' – ' + fmtDate(end),
        startISO: start, endISO: end,
        isCurrent: y === cur
      };
    })
  };
}

/* ---------- สีประจำปีที่หมดอายุ ---------- */

export async function getExpiryYearColors(c) {
  let saved = {};
  try { saved = JSON.parse(await setting(c, 'สีประจำปีที่หมดอายุ', '') || '{}') || {}; } catch { saved = {}; }
  /* ทั้งรับเข้าและเบิกจ่าย เพราะบาง Lot จ่ายหมดแล้วแต่ยังต้องมีสีตอนดูย้อนหลัง */
  const { results } = await c.db.prepare(`
    SELECT DISTINCT CAST(substr(exp_date, 1, 4) AS INTEGER) + 543 AS y
      FROM (SELECT exp_date FROM stock_in WHERE store = ?1 UNION SELECT exp_date FROM stock_out WHERE store = ?1)
     WHERE exp_date <> ''`).bind(c.store).all();
  const years = {};
  results.forEach(r => { if (r.y) years[r.y] = true; });
  Object.keys(saved).forEach(y => { if (num(y) > 0) years[y] = true; });
  const out = Object.keys(years).map(Number).sort((a, b) => a - b).map((y, i) => ({
    year: y,
    color: txt(saved[y]) || EXP_YEAR_PALETTE[i % EXP_YEAR_PALETTE.length],
    custom: !!txt(saved[y])
  }));
  return {
    years: out,
    map: out.reduce((m, x) => { m[x.year] = x.color; return m; }, {}),
    palette: EXP_YEAR_PALETTE.slice(),
    thisYear: Number(todayIso().slice(0, 4)) + 543
  };
}

export async function saveExpiryYearColors(c, colors) {
  assertRole(c, ['Editor', 'Admin']);
  const src = colors || {};
  const clean = {};
  Object.keys(src).forEach(y => {
    const year = num(y);
    const hex = txt(src[y]).toLowerCase();
    if (year < 2400 || year > 2700) return;
    if (!/^#[0-9a-f]{6}$/.test(hex)) throw new AppError('รหัสสีของปี ' + y + ' ไม่ถูกต้อง (ต้องเป็นแบบ #rrggbb)');
    clean[year] = hex;
  });
  await writeSettings(c, [{ key: 'สีประจำปีที่หมดอายุ', value: JSON.stringify(clean) }]);
  return 'บันทึกสีประจำปีที่หมดอายุแล้ว ' + Object.keys(clean).length + ' ปี';
}

export async function resetExpiryYearColors(c) {
  assertRole(c, ['Editor', 'Admin']);
  await writeSettings(c, [{ key: 'สีประจำปีที่หมดอายุ', value: '' }]);
  return 'คืนค่าสีประจำปีเป็นค่าตั้งต้นแล้ว';
}

/* ---------- คำสั่งของระบบเดิมที่ไม่ต้องใช้แล้ว — ตอบรูปแบบเดิม ---------- */

/** ที่อยู่ระบบ: ระบบใหม่ใช้ที่อยู่ของ Worker เสมอ ไม่มี /dev /exec */
export async function getWebAppUrlStatus(c) {
  assertRole(c, ['Admin', 'Editor', 'Viewer']);
  const url = c.origin || '';
  return { url, savedUrl: url, liveUrl: url, isExec: true, hasUrl: !!url, stale: false };
}

export async function refreshWebAppUrl(c) {
  assertRole(c, ['Admin']);
  return { url: c.origin || '', message: 'ระบบรุ่นนี้ใช้ที่อยู่เดิมเสมอ ไม่ต้องอัปเดต — QR ที่พิมพ์ไว้ใช้ได้ต่อ' };
}

/** สองคลังอยู่ในฐานข้อมูลเดียวกัน ไม่มีไฟล์แยก */
export async function getStoreStatus(c) {
  assertRole(c, ['Admin']);
  return STORES.map(st => ({ store: st, title: storeMeta(st).title, ready: true, main: st === STORE_DEFAULT, url: '', fileName: 'ฐานข้อมูลของระบบ', error: '' }));
}

export async function setupStoreFile(c, store) {
  assertRole(c, ['Admin']);
  if (!STORES.includes(txt(store)) || txt(store) === STORE_DEFAULT) throw new AppError('คลังไม่ถูกต้อง');
  return { url: '', message: 'ระบบรุ่นนี้เก็บทุกคลังในฐานข้อมูลเดียว ไม่ต้องสร้างไฟล์ — ' + txt(store) + 'พร้อมใช้งานแล้ว' };
}

export async function setupAllSheets(c) {
  assertRole(c, ['Admin']);
  return 'โครงสร้างฐานข้อมูลพร้อมแล้ว (ตั้งให้อัตโนมัติตอนติดตั้ง)';
}

/** ฐานข้อมูลเก็บเลข Lot / เลขเอกสารเป็นข้อความเสมอ จึงไม่มีค่าที่ถูกแปลงเป็นตัวเลข */
export async function repairTextColumns(c, ignoredUsername, dryRun) {
  assertRole(c, ['Admin']);
  return { fixed: 0, exact: 0, approx: 0, risky: [], sheets: [], dryRun: !!dryRun, message: 'ตรวจแล้ว ไม่พบค่าที่ถูกย่อหรือถูกแปลงเป็นตัวเลข' };
}

export async function diagnoseLots(c) {
  assertRole(c, ['Admin']);
  const r = await c.db.prepare(`SELECT
      (SELECT COUNT(*) FROM stock_in WHERE store = ?1 AND lot_no = '') + (SELECT COUNT(*) FROM stock_out WHERE store = ?1 AND lot_no = '') AS blank,
      (SELECT COUNT(*) FROM stock_in WHERE store = ?1 AND lot_no <> '') + (SELECT COUNT(*) FROM stock_out WHERE store = ?1 AND lot_no <> '') AS text`).bind(c.store).first();
  return { counts: { number: 0, sciText: 0, text: r.text, blank: r.blank }, rows: [] };
}

/** จับเวลาคำสั่งหลักฝั่งเซิร์ฟเวอร์ — เวลาในที่นี้รวมเวลารอฐานข้อมูล (ไม่ใช่ CPU) */
export async function diagnoseSpeed(c) {
  assertRole(c, ['Admin']);
  const out = { at: nowBkk(), store: c.store, steps: [], sheets: [] };
  const step = async (label, fn) => {
    const t = Date.now();
    let n = '', err = '';
    try { const r = await fn(); n = Array.isArray(r) ? r.length : ''; } catch (e) { err = String(e.message || e).slice(0, 120); }
    out.steps.push({ label, ms: Date.now() - t, n, err });
  };
  const t0 = Date.now();
  await step('อ่านตั้งค่า', () => getAppConfig(Object.assign({}, c, { _settings: null })));
  await step('อ่านทะเบียนรายการ', () => getItems(Object.assign({}, c, { _items: null })));
  await step('เปิดระบบ (โหลดครั้งแรก)', () => bootData(Object.assign({}, c, { _settings: null, _items: null })));
  const { results } = await c.db.prepare(`SELECT 'บันทึกรับเข้า' AS name, COUNT(*) AS rows FROM stock_in WHERE store = ?1
    UNION ALL SELECT 'บันทึกเบิกจ่าย', COUNT(*) FROM stock_out WHERE store = ?1
    UNION ALL SELECT 'รายการยาและวัสดุ', COUNT(*) FROM items WHERE store = ?1`).bind(c.store).all();
  out.sheets = results.map(r => ({ name: r.name, rows: r.rows, cols: 0, maxRows: r.rows, maxCols: 0 }));
  out.totalMs = Date.now() - t0;
  return out;
}
