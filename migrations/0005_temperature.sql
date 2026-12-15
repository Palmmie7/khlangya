-- อุณหภูมิตู้เย็นและห้องเก็บยา — ใช้ร่วมทั้งหน่วยงาน จึงไม่มีคอลัมน์ store

-- ชีต "ทะเบียนจุดวัดอุณหภูมิ" (25 คอลัมน์)
CREATE TABLE temp_points (
  id            INTEGER PRIMARY KEY,
  point_code    TEXT NOT NULL UNIQUE,       -- รหัสจุด เช่น FR-01 / RM-01
  point_type    TEXT NOT NULL DEFAULT '',   -- ตู้เย็น / ห้องเก็บยา
  name          TEXT NOT NULL DEFAULT '',
  location      TEXT NOT NULL DEFAULT '',
  v1_name       TEXT NOT NULL DEFAULT '',
  v1_unit       TEXT NOT NULL DEFAULT '',
  v1_min        REAL,
  v1_max        REAL,
  v2_enabled    TEXT NOT NULL DEFAULT '',   -- บันทึกค่าที่ 2 (ใช่/ไม่)
  v2_name       TEXT NOT NULL DEFAULT '',
  v2_unit       TEXT NOT NULL DEFAULT '',
  v2_min        REAL,
  v2_max        REAL,
  rounds        TEXT NOT NULL DEFAULT '',   -- รอบที่ต้องบันทึก
  pin_hash      TEXT NOT NULL DEFAULT '',
  pin_salt      TEXT NOT NULL DEFAULT '',
  qr_token      TEXT NOT NULL DEFAULT '',
  qr_enabled    TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT '',
  detail        TEXT NOT NULL DEFAULT '',
  created_at    TEXT NOT NULL DEFAULT '',
  created_by    TEXT NOT NULL DEFAULT '',
  updated_at    TEXT NOT NULL DEFAULT '',
  updated_by    TEXT NOT NULL DEFAULT '',
  round_times   TEXT NOT NULL DEFAULT '',   -- เวลารอบบันทึก
  src_row       INTEGER
);

-- ชีต "ทะเบียนผู้บันทึกอุณหภูมิ"
CREATE TABLE temp_recorders (
  id             INTEGER PRIMARY KEY,
  recorder_code  TEXT NOT NULL UNIQUE,
  name           TEXT NOT NULL DEFAULT '',
  position       TEXT NOT NULL DEFAULT '',
  pin_hash       TEXT NOT NULL DEFAULT '',
  pin_salt       TEXT NOT NULL DEFAULT '',
  status         TEXT NOT NULL DEFAULT '',
  record_count   INTEGER NOT NULL DEFAULT 0,
  last_record_at TEXT NOT NULL DEFAULT '',
  created_at     TEXT NOT NULL DEFAULT '',
  created_by     TEXT NOT NULL DEFAULT '',
  src_row        INTEGER
);

-- ชีต "บันทึกอุณหภูมิ" (20 คอลัมน์)
CREATE TABLE temp_logs (
  id            INTEGER PRIMARY KEY,
  date          TEXT NOT NULL,              -- วันที่ตรวจวัด
  time          TEXT NOT NULL DEFAULT '',   -- 'ชช:นน'
  session       TEXT NOT NULL DEFAULT '',   -- รอบเช้า / รอบบ่าย
  point_type    TEXT NOT NULL DEFAULT '',
  point_code    TEXT NOT NULL,
  point_name    TEXT NOT NULL DEFAULT '',
  location      TEXT NOT NULL DEFAULT '',
  v1_name       TEXT NOT NULL DEFAULT '',
  v1            REAL,
  v1_unit       TEXT NOT NULL DEFAULT '',
  v1_status     TEXT NOT NULL DEFAULT '',
  v2_name       TEXT NOT NULL DEFAULT '',
  v2            REAL,
  v2_unit       TEXT NOT NULL DEFAULT '',
  v2_status     TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT '',   -- สถานะรวม
  note          TEXT NOT NULL DEFAULT '',
  recorded_by   TEXT NOT NULL DEFAULT '',
  channel       TEXT NOT NULL DEFAULT '',   -- ช่องทาง (QR / เว็บ)
  recorded_at   TEXT NOT NULL DEFAULT '',
  src_row       INTEGER
);
CREATE INDEX idx_temp_point_date ON temp_logs (point_code, date);
CREATE INDEX idx_temp_date       ON temp_logs (date);
