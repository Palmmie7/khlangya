-- ตั๋วชั่วคราวของหน้าบันทึกอุณหภูมิผ่าน QR (แทน CacheService ของระบบเดิม)
-- ใส่ PIN ถูกแล้วได้ตั๋วอายุ 20 นาที — บันทึกค่าโดยไม่ต้องส่ง PIN ซ้ำ · งานตั้งเวลารายวันลบตั๋วหมดอายุ
CREATE TABLE qr_tickets (
  ticket        TEXT PRIMARY KEY,
  point_code    TEXT NOT NULL,
  recorder_code TEXT NOT NULL DEFAULT '',
  by_name       TEXT NOT NULL DEFAULT '',
  expires       INTEGER NOT NULL            -- มิลลิวินาที
);
