-- ทะเบียนรายการและบัญชีส่วนกลาง
-- หลักทั้งฐานข้อมูล:
--   * ฐานเดียวทั้งสองคลัง แยกด้วยคอลัมน์ store ('คลังยา' / 'คลังเวชภัณฑ์')
--   * ค่าข้อความ (สถานะ ประเภท ใช่/ไม่) เก็บแบบเดียวกับชีตเดิม — โค้ดที่พอร์ตมาใช้ค่าเดิมได้ทันที
--   * วันที่ 'ปปปป-ดด-วว' (ค.ศ.) · เวลาบันทึก 'ปปปป-ดด-วว ชช:นน:วว' เวลาไทย
--   * src_row = เลขแถวในชีตเดิม (มีเฉพาะข้อมูลที่นำเข้า) ใช้ตรวจเทียบกับระบบเดิม

-- ชีต "รายการยาและวัสดุ" (22 คอลัมน์ตาม SHEET_DEFS — คอลัมน์ที่ 22 ในชีตจริงไม่มีหัว)
CREATE TABLE items (
  id            INTEGER PRIMARY KEY,
  store         TEXT NOT NULL,
  code          TEXT NOT NULL,              -- รหัสรายการ ITEM-001 / SUP-001
  name          TEXT NOT NULL,
  category      TEXT NOT NULL DEFAULT '',
  pack_size     TEXT NOT NULL DEFAULT '',   -- ขนาดบรรจุ (ข้อความ เช่น "50 tab")
  pack_unit     TEXT NOT NULL DEFAULT '',   -- หน่วยส่วนกลาง
  pack_qty      REAL NOT NULL DEFAULT 1,    -- จำนวนต่อหน่วยส่วนกลาง
  base_unit     TEXT NOT NULL DEFAULT '',   -- หน่วยนับย่อย
  central_seq   INTEGER,                    -- ลำดับส่วนกลาง
  central_name  TEXT NOT NULL DEFAULT '',   -- ชื่อตามไฟล์ส่วนกลาง
  cost_pack     REAL,                       -- ราคาทุนล่าสุด/หน่วยส่วนกลาง
  cost_base     REAL,                       -- ราคาทุนล่าสุด/หน่วยย่อย
  last_in_date  TEXT NOT NULL DEFAULT '',   -- รับเข้าครั้งล่าสุดเมื่อ
  status        TEXT NOT NULL DEFAULT 'ใช้งาน',
  note          TEXT NOT NULL DEFAULT '',
  updated_at    TEXT NOT NULL DEFAULT '',
  updated_by    TEXT NOT NULL DEFAULT '',
  central_price REAL,                       -- ราคาตามบัญชีส่วนกลาง
  central_rate  REAL,                       -- อัตราการใช้/เดือน (ส่วนกลาง)
  central_ref   TEXT NOT NULL DEFAULT '',   -- อ้างอิงบัญชีรอบ
  aliases       TEXT NOT NULL DEFAULT '',   -- ชื่อพ้อง/ชื่อสามัญ
  drug_group    TEXT NOT NULL DEFAULT '',   -- กลุ่มยา
  track_lot     TEXT NOT NULL DEFAULT '',   -- ติดตาม Lot/วันหมดอายุ (ใช่/ไม่/ว่าง)
  src_row       INTEGER,
  UNIQUE (store, code)
);

-- ชีต "รายการเบิกส่วนกลาง" — บัญชีรายการจากไฟล์ใบเบิกของ รพ.แม่ข่าย แยกตามปีงบ
CREATE TABLE central_catalog (
  id            INTEGER PRIMARY KEY,
  store         TEXT NOT NULL,
  fiscal_year   INTEGER NOT NULL,           -- ปีงบประมาณ (พ.ศ.)
  seq           INTEGER,
  name          TEXT NOT NULL,              -- ชื่อรายการ (ตามไฟล์)
  size          TEXT NOT NULL DEFAULT '',
  category      TEXT NOT NULL DEFAULT '',   -- หมวดตามไฟล์
  matched_code  TEXT NOT NULL DEFAULT '',   -- รหัสรายการที่จับคู่
  match_status  TEXT NOT NULL DEFAULT '',
  imported_at   TEXT NOT NULL DEFAULT '',
  src_row       INTEGER
);
CREATE INDEX idx_central_year ON central_catalog (store, fiscal_year, seq);

-- ชีตผู้ใช้มีคอลัมน์ที่ 12 "รายละเอียดคำขอ" (คำขอเข้าใช้ระบบ)
ALTER TABLE users ADD COLUMN request_note TEXT NOT NULL DEFAULT '';
