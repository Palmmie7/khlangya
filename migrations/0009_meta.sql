-- ค่าภายในของระบบ (แทน Script Properties ของระบบเดิม) — ผู้ใช้ไม่เห็นในหน้าตั้งค่า
--   LAST_UPDATE  เวลาที่ข้อมูลเปลี่ยนล่าสุด (แสดงบนหน้าเว็บ)
--   DATA_GEN     ตัวนับรุ่นข้อมูล
--   FY_REOPEN / FY_REOPEN_sup   ปีงบที่ Admin เปิดชั่วคราว (JSON)
--   ACCREQ       นับคำขอเข้าใช้งานต่อชั่วโมง (กันส่งรัว)
CREATE TABLE meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT ''
);
