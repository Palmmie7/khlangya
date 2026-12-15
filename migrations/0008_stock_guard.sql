-- กันบันทึกชนกัน (แทน LockService ของระบบเดิม)

-- รหัสคำขอจากหน้าเว็บ — เน็ตหลุดแล้วกดบันทึกซ้ำ จะไม่บันทึกเป็นสองชุด (แทน withReqId_ ที่เก็บใน CacheService)
CREATE TABLE req_ids (
  store    TEXT NOT NULL,
  req_id   TEXT NOT NULL,
  batch_no TEXT NOT NULL,
  at       TEXT NOT NULL,
  PRIMARY KEY (store, req_id)
);

-- จ่ายเกินยอดคงเหลือของ Lot ไม่ได้ — ตรวจในฐานข้อมูล ณ ขณะเขียน
-- สองเครื่องจ่าย Lot เดียวกันพร้อมกัน: ชุดที่เขียนทีหลังถูกยกเลิกทั้งชุด (ชุดคำสั่ง D1 สำเร็จทั้งชุดหรือไม่สำเร็จเลย)
-- ตรวจเฉพาะการเพิ่มแถวจ่าย เหมือนระบบเดิมที่ตรวจยอดคงเหลือปัจจุบันก่อนจ่าย
CREATE TRIGGER stock_out_guard
BEFORE INSERT ON stock_out
WHEN NEW.qty_base > 0 AND
  ROUND(
    COALESCE((SELECT SUM(qty_base) FROM stock_in  WHERE store = NEW.store AND item_code = NEW.item_code AND lot_no = NEW.lot_no), 0)
  - COALESCE((SELECT SUM(qty_base) FROM stock_out WHERE store = NEW.store AND item_code = NEW.item_code AND lot_no = NEW.lot_no), 0)
  - NEW.qty_base, 6) < 0
BEGIN
  SELECT RAISE(ABORT, 'STOCK_SHORT');
END;
