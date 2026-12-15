-- ยอดสรุปที่ปิดแล้ว (แช่แข็ง ไม่คำนวณใหม่) และประวัติต่าง ๆ

-- ชีต "สรุปรายปีงบประมาณ" — เขียนตอนปิดปีงบ ใช้เป็นฐานคิดอัตราการใช้ปีถัดไป
CREATE TABLE fiscal_summary (
  id            INTEGER PRIMARY KEY,
  store         TEXT NOT NULL,
  fiscal_year   INTEGER NOT NULL,
  item_code     TEXT NOT NULL,
  item_name     TEXT NOT NULL DEFAULT '',
  category      TEXT NOT NULL DEFAULT '',
  drug_group    TEXT NOT NULL DEFAULT '',
  pack_unit     TEXT NOT NULL DEFAULT '',
  pack_qty      REAL,
  base_unit     TEXT NOT NULL DEFAULT '',
  carry_in      REAL,                       -- ยกมาต้นปี (หน่วยย่อย)
  in_qty        REAL,
  use_qty       REAL,
  loss_qty      REAL,
  transfer_qty  REAL,                       -- คืน/โอนออก
  end_base      REAL,                       -- คงเหลือปลายปี (หน่วยย่อย)
  end_pack      REAL,                       -- คงเหลือปลายปี (หน่วยใหญ่)
  use_pack      REAL,                       -- เบิกใช้ (หน่วยใหญ่)
  avg_use_pack  REAL,                       -- อัตราใช้เฉลี่ย/เดือน (หน่วยใหญ่)
  in_value      REAL,
  use_value     REAL,
  loss_value    REAL,
  end_value     REAL,
  closed_at     TEXT NOT NULL DEFAULT '',
  closed_by     TEXT NOT NULL DEFAULT '',
  src_row       INTEGER,
  UNIQUE (store, fiscal_year, item_code)
);

-- ชีต "สรุปมูลค่ารายเดือน" — เขียนตอนปิดเดือน
CREATE TABLE monthly_value (
  id             INTEGER PRIMARY KEY,
  store          TEXT NOT NULL,
  month          TEXT NOT NULL,             -- 'ปปปป-ดด'
  open_value     REAL,
  in_value       REAL,
  use_value      REAL,
  loss_expired   REAL,
  loss_damaged   REAL,
  loss_lost      REAL,
  loss_total     REAL,
  transfer_value REAL,
  close_value    REAL,
  warned_value   REAL,                      -- มูลค่าที่เตือนทัน
  loss_pct       REAL,
  closed_at      TEXT NOT NULL DEFAULT '',
  closed_by      TEXT NOT NULL DEFAULT '',
  src_row        INTEGER,
  UNIQUE (store, month)
);

-- ชีต "ประวัติแก้ไขข้อมูล" — แถวเดิมอ้างเลขแถวในชีต (source_row) เก็บไว้ตามเดิม รายการใหม่อ้าง ref_id
CREATE TABLE edit_log (
  id            INTEGER PRIMARY KEY,
  at            TEXT NOT NULL DEFAULT '',
  editor        TEXT NOT NULL DEFAULT '',
  kind          TEXT NOT NULL DEFAULT '',
  source_sheet  TEXT NOT NULL DEFAULT '',
  source_row    INTEGER,
  ref           TEXT NOT NULL DEFAULT '',   -- รหัสอ้างอิง
  ref_id        INTEGER,                    -- id ในตารางใหม่ (รายการที่บันทึกหลังย้ายระบบ)
  before_data   TEXT NOT NULL DEFAULT '',
  after_data    TEXT NOT NULL DEFAULT '',
  note          TEXT NOT NULL DEFAULT '',
  src_row       INTEGER
);
CREATE INDEX idx_edit_at ON edit_log (at);

-- ชีต "ประวัติบันทึกผ่าน QR"
CREATE TABLE qr_log (
  id            INTEGER PRIMARY KEY,
  at            TEXT NOT NULL DEFAULT '',
  point_code    TEXT NOT NULL DEFAULT '',
  point_name    TEXT NOT NULL DEFAULT '',
  result        TEXT NOT NULL DEFAULT '',
  recorder_name TEXT NOT NULL DEFAULT '',
  detail        TEXT NOT NULL DEFAULT '',
  src_row       INTEGER
);
CREATE INDEX idx_qr_at ON qr_log (at);

-- ชีต "ประวัตินำเข้าทะเบียน"
CREATE TABLE import_log (
  id            INTEGER PRIMARY KEY,
  at            TEXT NOT NULL DEFAULT '',
  by_name       TEXT NOT NULL DEFAULT '',
  fiscal_year   INTEGER,
  file_name     TEXT NOT NULL DEFAULT '',
  added         INTEGER,
  updated       INTEGER,
  skipped       INTEGER,
  note          TEXT NOT NULL DEFAULT '',
  src_row       INTEGER
);

-- ชีต "ประวัติจัดการจุดวัด"
CREATE TABLE point_log (
  id            INTEGER PRIMARY KEY,
  at            TEXT NOT NULL DEFAULT '',
  action        TEXT NOT NULL DEFAULT '',
  point_code    TEXT NOT NULL DEFAULT '',
  before_data   TEXT NOT NULL DEFAULT '',
  after_data    TEXT NOT NULL DEFAULT '',
  by_name       TEXT NOT NULL DEFAULT '',
  src_row       INTEGER
);
