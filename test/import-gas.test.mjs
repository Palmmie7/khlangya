/* ทดสอบกติกาแปลงข้อมูลจากระบบเดิม — โดยเฉพาะวันที่สลับวัน-เดือน (docs/ข้อมูลและการนำเข้า.md ข้อ 5) */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { convert, parseThaiText, toSql } from '../src/import/gas.js';

const D = (y, m, d, H = 0, M = 0, S = 0) => ({ date: { y, m, d, H, M, S } });

/** สมุดงานจำลอง: ไฟล์หลัก 1 ไฟล์ */
function mainBook(sheets) {
  return { name: 'main.xlsx', sheets: { 'ผู้ใช้งานระบบ': [['Username']], ...sheets } };
}
const IN_HEAD = new Array(24).fill('h');
const OUT_HEAD = new Array(19).fill('h');
function inRow(o) {
  const r = new Array(24).fill(null);
  Object.assign(r, { 0: D(2026, 9, 17), 1: 'ITEM-001', 2: 'ยา ก', 3: 'L1', 4: D(2028, 8, 28), 5: 100, 17: '17/09/2026 10:00:00' }, o);
  return r;
}
function outRow(o) {
  const r = new Array(19).fill(null);
  Object.assign(r, { 0: D(2026, 10, 1), 1: 'ITEM-001', 2: 'ยา ก', 3: 'L1', 4: '28/08/2028', 5: 30 }, o);
  return r;
}

test('ข้อความ วว/ดด/ปปปป อ่านแบบไทย และแปลงปี พ.ศ.', () => {
  assert.deepEqual(parseThaiText('17/09/2026 13:49:24'), { y: 2026, m: 9, d: 17, H: 13, M: 49, S: 24 });
  assert.equal(parseThaiText('09/10/2569').y, 2026);
  assert.equal(parseThaiText('31/02/2026'), null);
});

test('เวลาบันทึกที่ถูก Sheets แปลงเป็นวันที่ → สลับวัน-เดือนกลับ', () => {
  /* 9 ต.ค. 2026 10:48:35 ถูกเก็บเป็น 10 ก.ย. */
  const { rows, report } = convert([mainBook({ 'บันทึกรับเข้า': [IN_HEAD, inRow({ 17: D(2026, 9, 10, 10, 48, 35) })] })]);
  assert.equal(rows.stock_in[0].recorded_at, '2026-10-09 10:48:35');
  assert.equal(report.tables.stock_in.events['สลับวัน-เดือนกลับ: recorded_at'].count, 1);
});

test('เวลาบันทึกที่ยังเป็นข้อความ → อ่านตรง ๆ ไม่สลับ', () => {
  const { rows } = convert([mainBook({ 'บันทึกรับเข้า': [IN_HEAD, inRow({ 17: '17/09/2026 23:35:36' })] })]);
  assert.equal(rows.stock_in[0].recorded_at, '2026-09-17 23:35:36');
});

test('วันที่จริง (วันที่รับ วันหมดอายุ) ไม่สลับ', () => {
  const { rows } = convert([mainBook({ 'บันทึกรับเข้า': [IN_HEAD, inRow({ 0: D(2026, 7, 3), 4: D(2028, 1, 5) })] })]);
  assert.equal(rows.stock_in[0].date, '2026-07-03');
  assert.equal(rows.stock_in[0].exp_date, '2028-01-05');
});

test('วันหมดอายุในบันทึกเบิกจ่าย ยึดตามบันทึกรับเข้าของ Lot เดียวกัน', () => {
  const { rows, report } = convert([mainBook({
    'บันทึกรับเข้า': [IN_HEAD, inRow({ 4: D(2028, 1, 5) })],
    'บันทึกเบิกจ่าย': [OUT_HEAD, outRow({ 4: D(2028, 5, 1) })]   // ในแถวเป็น 1 พ.ค. (สลับจาก 5 ม.ค.)
  })]);
  assert.equal(rows.stock_out[0].exp_date, '2028-01-05');
  assert.ok(Object.keys(report.tables.stock_out.events).some(k => k.includes('วัน-เดือนสลับ')));
});

test('Lot ที่รับหลายครั้งด้วยวันหมดอายุต่างกัน: คงค่าในบันทึกเบิกจ่ายที่ตรงกับครั้งใดครั้งหนึ่ง', () => {
  const { rows, report } = convert([mainBook({
    'บันทึกรับเข้า': [IN_HEAD, inRow({ 4: D(2029, 7, 9) }), inRow({ 4: D(2027, 7, 9) })],
    'บันทึกเบิกจ่าย': [OUT_HEAD, outRow({ 4: '09/07/2027' })]
  })]);
  assert.equal(rows.stock_out[0].exp_date, '2027-07-09');
  assert.equal(report.multiExpiry.length, 1);
});

test('รหัส Lot ที่เป็นตัวเลขเก็บเป็นข้อความ', () => {
  const { rows } = convert([mainBook({ 'บันทึกรับเข้า': [IN_HEAD, inRow({ 3: 124026 })] })]);
  assert.equal(rows.stock_in[0].lot_no, '124026');
});

test('แถวที่ขาดค่าจำเป็นถูกข้ามและลงรายงาน ไม่หายเงียบ', () => {
  const { rows, report } = convert([mainBook({ 'บันทึกรับเข้า': [IN_HEAD, inRow({}), inRow({ 5: null })] })]);
  assert.equal(rows.stock_in.length, 1);
  assert.equal(report.tables.stock_in.skipped, 1);
});

test('เทียบรายงานแยก Lot: ตรงและไม่ตรง', () => {
  const lotSheet = [new Array(15).fill('h'), ['ITEM-001', 'ยา ก', 'ยาเม็ด', 'L1', '05/01/2028', 100, 30, 70]];
  const ok = convert([mainBook({
    'บันทึกรับเข้า': [IN_HEAD, inRow({})], 'บันทึกเบิกจ่าย': [OUT_HEAD, outRow({})], 'รายงานแยก Lot': lotSheet
  })]).check;
  assert.deepEqual([ok.lots, ok.matched, ok.mismatched.length], [1, 1, 0]);
  const bad = convert([mainBook({
    'บันทึกรับเข้า': [IN_HEAD, inRow({ 5: 90 })], 'บันทึกเบิกจ่าย': [OUT_HEAD, outRow({})], 'รายงานแยก Lot': lotSheet
  })]).check;
  assert.equal(bad.mismatched.length, 1);
});

test('SQL ป้องกันเครื่องหมายคำพูด และผู้ใช้ใช้ INSERT OR IGNORE', () => {
  const sql = toSql({
    stock_in: [{ store: 'คลังยา', note: "it's", src_row: 2 }],
    users: [{ username: 'a', src_row: 2 }]
  });
  assert.match(sql, /'it''s'/);
  assert.match(sql, /DELETE FROM users WHERE src_row IS NOT NULL;/);
  assert.match(sql, /INSERT OR IGNORE INTO users/);
});
