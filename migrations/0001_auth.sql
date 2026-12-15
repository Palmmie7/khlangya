-- เฟส 0: ตั้งค่า ผู้ใช้ และการเข้าสู่ระบบ
-- ตารางข้อมูลคลังมาในเฟส 1–2 (ดู docs/แผนย้ายระบบ.md ข้อ 6)

-- ตั้งค่าระบบ — แทนชีต "ตั้งค่าระบบ" และ Script Properties
CREATE TABLE settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT '',
  note  TEXT NOT NULL DEFAULT ''
);

-- ผู้ใช้ — คอลัมน์ตามชีต "ผู้ใช้งานระบบ" (รหัสผ่านเข้ารหัสแบบเดิม นำเข้าได้ตรง ๆ)
CREATE TABLE users (
  id          INTEGER PRIMARY KEY,
  username    TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name        TEXT NOT NULL DEFAULT '',
  position    TEXT NOT NULL DEFAULT '',
  role        TEXT NOT NULL,                    -- Admin / Editor / Viewer / Executive
  pass_hash   TEXT NOT NULL,                    -- SHA-256 ของ "ค่าสุ่ม::รหัสผ่าน" (เหมือน hashPin_ ระบบเดิม)
  salt        TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'ใช้งาน',
  must_change INTEGER NOT NULL DEFAULT 0,       -- 1 = ต้องเปลี่ยนรหัสผ่าน
  created_at  TEXT NOT NULL DEFAULT '',         -- ปปปป-ดด-วว ชช:นน:วว เวลาไทย
  last_seen   TEXT NOT NULL DEFAULT '',
  stores      TEXT NOT NULL DEFAULT ''          -- คลังที่รับผิดชอบ คั่นด้วย ,
);

-- โทเคนเข้าสู่ระบบ — เวลาเป็นมิลลิวินาที
CREATE TABLE sessions (
  token      TEXT PRIMARY KEY,
  username   TEXT NOT NULL COLLATE NOCASE,
  exp        INTEGER NOT NULL,
  seen_at    INTEGER NOT NULL,                  -- บันทึก "เข้าใช้ล่าสุด" ห่างกันอย่างน้อย 1 ชั่วโมง
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_sessions_user ON sessions (username);
CREATE INDEX idx_sessions_exp  ON sessions (exp);

-- นับการใส่รหัสผ่านผิด — ผิด 8 ครั้งพักบัญชี 15 นาที (เหมือนระบบเดิม)
CREATE TABLE login_fail (
  username TEXT PRIMARY KEY COLLATE NOCASE,
  fails    INTEGER NOT NULL,
  until    INTEGER NOT NULL
);
