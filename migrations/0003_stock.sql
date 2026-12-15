-- ความเคลื่อนไหวของคลัง: รับเข้า เบิกจ่าย ชุดบันทึก ใบตัดจำหน่าย ตรวจนับ
-- ยอดคงเหลือแยก Lot ไม่มีตาราง — คำนวณจาก stock_in − stock_out (แทนชีต "รายงานแยก Lot")

-- ชีต "บันทึกรับเข้า" (24 คอลัมน์)
CREATE TABLE stock_in (
  id            INTEGER PRIMARY KEY,
  store         TEXT NOT NULL,
  date          TEXT NOT NULL,              -- วันที่รับ
  item_code     TEXT NOT NULL,
  item_name     TEXT NOT NULL DEFAULT '',
  lot_no        TEXT NOT NULL DEFAULT '',
  exp_date      TEXT NOT NULL DEFAULT '',
  qty_base      REAL NOT NULL,              -- จำนวน (หน่วยย่อย)
  unit_entered  TEXT NOT NULL DEFAULT '',   -- หน่วยที่กรอก
  qty_entered   REAL,                       -- จำนวนที่กรอก
  cost_pack     REAL,                       -- ราคาทุน/หน่วยส่วนกลาง
  cost_base     REAL,                       -- ราคาทุน/หน่วยย่อย
  amount        REAL,                       -- มูลค่ารวม
  received_from TEXT NOT NULL DEFAULT '',
  req_no        TEXT NOT NULL DEFAULT '',   -- เลขที่ใบขอเบิก
  in_type       TEXT NOT NULL DEFAULT '',   -- ประเภทการรับ
  note          TEXT NOT NULL DEFAULT '',
  batch_no      TEXT NOT NULL DEFAULT '',   -- เลขที่ชุดบันทึก
  recorded_by   TEXT NOT NULL DEFAULT '',
  recorded_at   TEXT NOT NULL DEFAULT '',
  updated_at    TEXT NOT NULL DEFAULT '',
  updated_by    TEXT NOT NULL DEFAULT '',
  requested_qty REAL,                       -- ขอเบิก
  unit_qty      REAL,                       -- จำนวนต่อหน่วยที่รับ
  pay_doc_no    TEXT NOT NULL DEFAULT '',   -- เลขที่ใบจ่าย
  pay_doc_date  TEXT NOT NULL DEFAULT '',   -- วันที่ใบจ่าย
  src_row       INTEGER
);
CREATE INDEX idx_in_lot   ON stock_in (store, item_code, lot_no);
CREATE INDEX idx_in_date  ON stock_in (store, date);
CREATE INDEX idx_in_batch ON stock_in (store, batch_no);

-- ชีต "บันทึกเบิกจ่าย" (19 คอลัมน์)
CREATE TABLE stock_out (
  id            INTEGER PRIMARY KEY,
  store         TEXT NOT NULL,
  date          TEXT NOT NULL,
  item_code     TEXT NOT NULL,
  item_name     TEXT NOT NULL DEFAULT '',
  lot_no        TEXT NOT NULL DEFAULT '',
  exp_date      TEXT NOT NULL DEFAULT '',
  qty_base      REAL NOT NULL,
  unit_entered  TEXT NOT NULL DEFAULT '',
  qty_entered   REAL,
  out_type      TEXT NOT NULL DEFAULT '',   -- ประเภทการตัดจ่าย
  issued_to     TEXT NOT NULL DEFAULT '',   -- จ่ายให้/หน่วยงาน
  disposal_no   TEXT NOT NULL DEFAULT '',   -- เลขที่ใบตัดจำหน่าย
  cost_base     REAL,
  amount        REAL,
  note          TEXT NOT NULL DEFAULT '',
  batch_no      TEXT NOT NULL DEFAULT '',
  recorded_by   TEXT NOT NULL DEFAULT '',
  recorded_at   TEXT NOT NULL DEFAULT '',
  updated_at    TEXT NOT NULL DEFAULT '',
  updated_by    TEXT NOT NULL DEFAULT '',
  src_row       INTEGER
);
CREATE INDEX idx_out_lot   ON stock_out (store, item_code, lot_no);
CREATE INDEX idx_out_date  ON stock_out (store, date);
CREATE INDEX idx_out_batch ON stock_out (store, batch_no);

-- ชีต "ทะเบียนชุดบันทึก"
CREATE TABLE batches (
  id            INTEGER PRIMARY KEY,
  store         TEXT NOT NULL,
  batch_no      TEXT NOT NULL,
  kind          TEXT NOT NULL DEFAULT '',   -- ประเภท (รับเข้า/เบิกจ่าย/...)
  txn_date      TEXT NOT NULL DEFAULT '',   -- วันที่ทำรายการ
  period        TEXT NOT NULL DEFAULT '',   -- รอบเดือน 'ปปปป-ดด'
  row_count     INTEGER,
  amount        REAL,
  recorded_by   TEXT NOT NULL DEFAULT '',
  recorded_at   TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT '',
  note          TEXT NOT NULL DEFAULT '',
  src_row       INTEGER,
  UNIQUE (store, batch_no)
);

-- ชีต "ทะเบียนใบตัดจำหน่าย"
CREATE TABLE disposals (
  id            INTEGER PRIMARY KEY,
  store         TEXT NOT NULL,
  doc_no        TEXT NOT NULL,
  doc_date      TEXT NOT NULL DEFAULT '',
  disposal_type TEXT NOT NULL DEFAULT '',
  reason        TEXT NOT NULL DEFAULT '',
  proposer      TEXT NOT NULL DEFAULT '',
  proposer_pos  TEXT NOT NULL DEFAULT '',
  approver      TEXT NOT NULL DEFAULT '',
  approver_pos  TEXT NOT NULL DEFAULT '',
  approved_date TEXT NOT NULL DEFAULT '',
  item_count    INTEGER,
  amount        REAL,
  attachment    TEXT NOT NULL DEFAULT '',   -- ลิงก์ไฟล์แนบ
  status        TEXT NOT NULL DEFAULT '',
  recorded_by   TEXT NOT NULL DEFAULT '',
  recorded_at   TEXT NOT NULL DEFAULT '',
  src_row       INTEGER,
  UNIQUE (store, doc_no)
);

-- ชีต "บันทึกตรวจนับสต็อก"
CREATE TABLE counts (
  id            INTEGER PRIMARY KEY,
  store         TEXT NOT NULL,
  period        TEXT NOT NULL DEFAULT '',   -- รอบเดือน 'ปปปป-ดด'
  count_date    TEXT NOT NULL DEFAULT '',
  item_code     TEXT NOT NULL,
  item_name     TEXT NOT NULL DEFAULT '',
  category      TEXT NOT NULL DEFAULT '',
  lot_no        TEXT NOT NULL DEFAULT '',
  exp_date      TEXT NOT NULL DEFAULT '',
  base_unit     TEXT NOT NULL DEFAULT '',
  system_qty    REAL,
  counted_qty   REAL,
  diff          REAL,
  adjusted      TEXT NOT NULL DEFAULT '',   -- ปรับยอดแล้ว
  note          TEXT NOT NULL DEFAULT '',
  batch_no      TEXT NOT NULL DEFAULT '',
  recorded_by   TEXT NOT NULL DEFAULT '',
  recorded_at   TEXT NOT NULL DEFAULT '',
  src_row       INTEGER
);
CREATE INDEX idx_counts_period ON counts (store, period);
