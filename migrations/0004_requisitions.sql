-- ใบเบิกส่วนกลาง (หัวเอกสาร + รายการ)

-- ชีต "ใบเบิกส่วนกลาง"
CREATE TABLE requisitions (
  id            INTEGER PRIMARY KEY,
  store         TEXT NOT NULL,
  req_no        TEXT NOT NULL,              -- เลขที่ใบเบิก เช่น บ.2569/001
  fiscal_year   INTEGER,
  round_no      INTEGER,
  month_start   TEXT NOT NULL DEFAULT '',   -- 'ปปปป-ดด'
  month_end     TEXT NOT NULL DEFAULT '',
  doc_date      TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT '',
  item_count    INTEGER,
  prepared_by   TEXT NOT NULL DEFAULT '',
  recorded_at   TEXT NOT NULL DEFAULT '',
  note          TEXT NOT NULL DEFAULT '',
  cover_json    TEXT NOT NULL DEFAULT '',   -- ข้อมูลใบปะหน้า (JSON)
  src_row       INTEGER,
  UNIQUE (store, req_no)
);

-- ชีต "ใบเบิกส่วนกลาง-รายการ"
CREATE TABLE requisition_lines (
  id            INTEGER PRIMARY KEY,
  store         TEXT NOT NULL,
  req_no        TEXT NOT NULL,
  seq           INTEGER,
  item_code     TEXT NOT NULL DEFAULT '',
  item_name     TEXT NOT NULL DEFAULT '',
  size          TEXT NOT NULL DEFAULT '',
  category      TEXT NOT NULL DEFAULT '',
  received      REAL,                       -- รับมา
  used          REAL,                       -- ใช้ไป
  remain        REAL,                       -- คงเหลือ
  req_qty       REAL,                       -- จำนวนที่เบิก
  pack_unit     TEXT NOT NULL DEFAULT '',
  note          TEXT NOT NULL DEFAULT '',
  src_row       INTEGER
);
CREATE INDEX idx_reqline_req ON requisition_lines (store, req_no, seq);
