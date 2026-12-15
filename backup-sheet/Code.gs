/***************************************************************
 * ชีตสำรองข้อมูลระบบคลังยา (Cloudflare) — สคริปต์ในไฟล์ Google Sheets
 *
 * ทุกคืนดึงข้อมูลจากระบบด้วย "กุญแจสำรองข้อมูล" แล้วเขียนเป็นไฟล์หน้าตาเดียวกับระบบเดิม
 *   - ไฟล์นี้ = คลังยา + ตารางที่ใช้ร่วม (ผู้ใช้ ตั้งค่า อุณหภูมิ ประวัติ)
 *   - ไฟล์คลังเวชภัณฑ์ สร้างให้อัตโนมัติข้างไฟล์นี้
 * จากนั้นทำสำเนารายวันเก็บในโฟลเดอร์ (รายวัน 30 วัน · วันที่ 1 ของเดือนเก็บ 2 ปี)
 *
 * กู้คืน: ดาวน์โหลดทั้งสองไฟล์เป็น Excel แล้วรัน npm run import:gas ตามคู่มือ
 * ชีตนี้ใช้ดูอย่างเดียว — แก้ในชีตไม่ย้อนกลับเข้าระบบ
 ***************************************************************/

var P_URL = 'KHLANGYA_URL', P_KEY = 'KHLANGYA_KEY', P_SUP = 'SUP_FILE_ID', P_FOLDER = 'COPY_FOLDER_ID', P_KEEP = 'KEEP_DAYS';
var KEEP_MONTHLY_DAYS = 730;
var PARALLEL = 4;

function onOpen() {
  SpreadsheetApp.getUi().createMenu('สำรองข้อมูล')
    .addItem('ตั้งค่า (ที่อยู่ระบบ + กุญแจ)', 'setupBackup')
    .addItem('สำรองตอนนี้', 'backupNow')
    .addSeparator()
    .addItem('เปิดสำรองอัตโนมัติทุกคืน (02:00 น.)', 'enableNightly')
    .addItem('ปิดสำรองอัตโนมัติ', 'disableNightly')
    .addToUi();
}

function props_() { return PropertiesService.getScriptProperties(); }

/** ถามที่อยู่ระบบและกุญแจ (กุญแจสร้างที่หน้าตั้งค่าของระบบ แสดงครั้งเดียว) */
function setupBackup() {
  var ui = SpreadsheetApp.getUi();
  var u = ui.prompt('ที่อยู่ระบบ', 'เช่น https://xxxx.workers.dev', ui.ButtonSet.OK_CANCEL);
  if (u.getSelectedButton() !== ui.Button.OK) return;
  var url = String(u.getResponseText() || '').trim().replace(/\/+$/, '');
  if (!/^https:\/\/[^\s/]+$/.test(url)) { ui.alert('ที่อยู่ไม่ถูกต้อง — ต้องขึ้นต้นด้วย https:// และไม่มี / ต่อท้าย'); return; }
  var k = ui.prompt('กุญแจสำรองข้อมูล', 'คัดลอกจากหน้าตั้งค่าของระบบ (ผู้ดูแลระบบ → สำรองข้อมูล → สร้างกุญแจ)', ui.ButtonSet.OK_CANCEL);
  if (k.getSelectedButton() !== ui.Button.OK) return;
  var key = String(k.getResponseText() || '').trim();
  var d = ui.prompt('เก็บสำเนารายวันกี่วัน', 'ค่าแนะนำ 30', ui.ButtonSet.OK_CANCEL);
  var keep = Math.min(Math.max(Number(d.getResponseText()) || 30, 3), 365);
  props_().setProperties({ KHLANGYA_URL: url, KHLANGYA_KEY: key, KEEP_DAYS: String(keep) });
  try { call_('backupInfo', [key]); }
  catch (e) { ui.alert('บันทึกแล้ว แต่เชื่อมต่อไม่สำเร็จ: ' + e.message); return; }
  ui.alert('เชื่อมต่อสำเร็จ — กด "สำรองตอนนี้" เพื่อสำรองครั้งแรก แล้วเปิดสำรองอัตโนมัติทุกคืน');
}

function enableNightly() {
  disableNightly(true);
  ScriptApp.newTrigger('nightlyBackup').timeBased().atHour(2).everyDays(1).inTimezone('Asia/Bangkok').create();
  SpreadsheetApp.getUi().alert('เปิดสำรองอัตโนมัติทุกคืนเวลา 02:00 น. แล้ว');
}
function disableNightly(silent) {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'nightlyBackup') ScriptApp.deleteTrigger(t); });
  if (silent !== true) SpreadsheetApp.getUi().alert('ปิดสำรองอัตโนมัติแล้ว');
}

function backupNow() {
  var r = runBackup_('manual');
  SpreadsheetApp.getUi().alert('สำรองเรียบร้อย ' + r.rows + ' แถว (' + r.seconds + ' วินาที)');
}
function nightlyBackup() { runBackup_('daily'); }

/* ============ เรียกระบบ ============ */

function request_(fn, args) {
  return {
    url: props_().getProperty(P_URL) + '/api', method: 'post', contentType: 'application/json',
    payload: JSON.stringify({ fn: fn, args: args }), muteHttpExceptions: true
  };
}
function parse_(res) {
  var body;
  try { body = JSON.parse(res.getContentText()); } catch (e) { throw new Error('ระบบตอบกลับผิดรูปแบบ (HTTP ' + res.getResponseCode() + ')'); }
  if (!body.ok) throw new Error(body.error || 'เกิดข้อผิดพลาด');
  return body.data;
}
function call_(fn, args) {
  if (!props_().getProperty(P_URL)) throw new Error('ยังไม่ได้ตั้งค่า — เมนู สำรองข้อมูล → ตั้งค่า');
  return parse_(UrlFetchApp.fetch(request_(fn, args).url, request_(fn, args)));
}

/* ============ แปลงค่าลงเซลล์ (ให้ตัวนำเข้าอ่านคืนได้ตรง) ============
 * date  → วันที่จริง (แสดง วว/ดด/ปปปป)
 * stamp → ข้อความ "วว/ดด/ปปปป ชช:นน:วว" (ช่องเป็นข้อความ กันชีตแปลงสลับวัน-เดือน)
 * yesno → ใช่ / ไม่ · ตัวเลขว่าง → ช่องว่าง */
function toCell_(type, v) {
  if (v === null || v === undefined) return '';
  if (type === 'date') {
    var m = String(v).match(/^(\d{4})-(\d{2})-(\d{2})/);
    return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : String(v);
  }
  if (type === 'stamp') {
    var s = String(v).match(/^(\d{4})-(\d{2})-(\d{2})(?: (\d{2}:\d{2}(?::\d{2})?))?$/);
    return s ? s[3] + '/' + s[2] + '/' + s[1] + (s[4] ? ' ' + s[4] : '') : String(v);
  }
  if (type === 'yesno') return Number(v) === 1 ? 'ใช่' : 'ไม่';
  if (type === 'num' || type === 'int') return typeof v === 'number' ? v : (String(v) === '' ? '' : Number(v));
  return String(v);
}
function formatOf_(type) {
  if (type === 'date') return 'dd/MM/yyyy';
  if (type === 'num' || type === 'int') return 'General';
  return '@';
}

/* ============ สำรอง ============ */

/** ดึงทุกชิ้นตามแผน — ถ้ามีคนบันทึกระหว่างดึง (รุ่นข้อมูลเปลี่ยน) ดึงใหม่ทั้งหมด */
function fetchAll_(key) {
  for (var attempt = 0; attempt < 3; attempt++) {
    var info = call_('backupInfo', [key]);
    var got = [];
    for (var i = 0; i < info.parts.length; i += PARALLEL) {
      var batch = info.parts.slice(i, i + PARALLEL).map(function (segs) { return request_('backupPart', [key, segs]); });
      UrlFetchApp.fetchAll(batch).forEach(function (res) { got.push(parse_(res)); });
    }
    if (got.some(function (g) { return g.gen !== info.gen; })) continue;
    var data = {};
    info.parts.forEach(function (segs, i) {
      segs.forEach(function (seg, k) {
        var id = seg[0] + '|' + seg[1];
        data[id] = (data[id] || []).concat(got[i].segs[k]);
      });
    });
    return { info: info, data: data };
  }
  throw new Error('ข้อมูลในระบบเปลี่ยนระหว่างสำรองหลายครั้ง — จะลองใหม่รอบถัดไป');
}

/** เขียนชีตของไฟล์หนึ่ง — ล้างของเดิม แล้วเขียนหัวคอลัมน์ไทย + ข้อมูล */
function writeFile_(ss, file, data) {
  var rows = 0;
  file.sheets.forEach(function (spec) {
    var sh = ss.getSheetByName(spec.sheet) || ss.insertSheet(spec.sheet);
    sh.clear();
    var w = spec.headers.length;
    sh.getRange(1, 1, 1, w).setValues([spec.headers]).setFontWeight('bold').setBackground('#e2e8f0');
    sh.setFrozenRows(1);
    var list = data[spec.table + '|' + file.store] || [];
    if (list.length) {
      spec.types.forEach(function (t, c) { sh.getRange(2, c + 1, list.length, 1).setNumberFormat(formatOf_(t)); });
      sh.getRange(2, 1, list.length, w).setValues(list.map(function (r) {
        return spec.types.map(function (t, c) { return toCell_(t, r[c]); });
      }));
    }
    rows += list.length;
  });
  /* แผ่นงานว่างที่ติดมากับไฟล์ใหม่ */
  ss.getSheets().forEach(function (sh) {
    if (ss.getSheets().length > 1 && /^(Sheet|แผ่นงาน|ชีต)\s*\d+$/.test(sh.getName()) && sh.getLastRow() === 0) ss.deleteSheet(sh);
  });
  return rows;
}

function folderOf_(file) {
  var it = DriveApp.getFileById(file.getId()).getParents();
  return it.hasNext() ? it.next() : DriveApp.getRootFolder();
}
function copyFolder_() {
  var id = props_().getProperty(P_FOLDER);
  if (id) { try { return DriveApp.getFolderById(id); } catch (e) { } }
  var f = folderOf_(SpreadsheetApp.getActive()).createFolder('สำเนาสำรองรายวัน');
  props_().setProperty(P_FOLDER, f.getId());
  return f;
}
function supFile_(org) {
  var id = props_().getProperty(P_SUP);
  if (id) { try { return SpreadsheetApp.openById(id); } catch (e) { } }
  var ss = SpreadsheetApp.create('สำรองข้อมูล คลังเวชภัณฑ์' + (org ? ' — ' + org : ''));
  DriveApp.getFileById(ss.getId()).moveTo(folderOf_(SpreadsheetApp.getActive()));
  props_().setProperty(P_SUP, ss.getId());
  return ss;
}

function runBackup_(type) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) throw new Error('กำลังสำรองอยู่ กรุณาลองใหม่');
  try {
    var t0 = Date.now();
    var key = props_().getProperty(P_KEY);
    var all = fetchAll_(key);
    var rows = 0;
    var main = SpreadsheetApp.getActive();
    var written = [];
    all.info.files.forEach(function (f) {
      var ss = f.main ? main : supFile_(all.info.org);
      rows += writeFile_(ss, f, all.data);
      written.push(ss);
    });
    SpreadsheetApp.flush();

    /* สำเนารายวัน (วันที่ 1 ของเดือน = รายเดือน เก็บ 2 ปี) */
    var folder = copyFolder_();
    var tz = 'Asia/Bangkok';
    var stamp = Utilities.formatDate(new Date(), tz, 'yyyyMMdd-HHmm');
    var tag = type === 'manual' ? 'manual' : (Utilities.formatDate(new Date(), tz, 'd') === '1' ? 'monthly' : 'daily');
    written.forEach(function (ss) { DriveApp.getFileById(ss.getId()).makeCopy('[' + tag + '] ' + ss.getName() + ' ' + stamp, folder); });
    cleanCopies_(folder);

    call_('backupDone', [key, { type: type, rows: rows, folderUrl: folder.getUrl() }]);
    return { rows: rows, seconds: Math.round((Date.now() - t0) / 1000) };
  } finally {
    lock.releaseLock();
  }
}

function cleanCopies_(folder) {
  var keep = Number(props_().getProperty(P_KEEP)) || 30;
  var files = folder.getFiles();
  var now = Date.now();
  while (files.hasNext()) {
    var f = files.next();
    var n = f.getName();
    var age = (now - f.getDateCreated().getTime()) / 86400000;
    var limit = (n.indexOf('[monthly]') === 0 || n.indexOf('[manual]') === 0) ? KEEP_MONTHLY_DAYS : keep;
    if (age > limit) f.setTrashed(true);
  }
}
