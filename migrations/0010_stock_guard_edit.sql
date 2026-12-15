-- กันยอดติดลบตอนแก้ไขและลบ (ต่อจาก 0008 ที่กันตอนเพิ่มแถวจ่าย)
-- ระบบเดิมตรวจยอดก่อนแก้/ลบภายในล็อก · ระบบใหม่ตรวจในฐานข้อมูล ณ ขณะเขียน กันสองเครื่องแก้พร้อมกัน

-- ลบแถวรับเข้า (ย้อนชุด / ลบรายการ): Lot ต้องไม่ติดลบหลังลบ
CREATE TRIGGER stock_in_delete_guard
BEFORE DELETE ON stock_in
WHEN OLD.qty_base > 0 AND
  ROUND(
    COALESCE((SELECT SUM(qty_base) FROM stock_in  WHERE store = OLD.store AND item_code = OLD.item_code AND lot_no = OLD.lot_no), 0)
  - COALESCE((SELECT SUM(qty_base) FROM stock_out WHERE store = OLD.store AND item_code = OLD.item_code AND lot_no = OLD.lot_no), 0)
  - OLD.qty_base, 6) < 0
BEGIN
  SELECT RAISE(ABORT, 'STOCK_SHORT');
END;

-- แก้แถวรับเข้า (ลดจำนวน / ย้าย Lot): Lot เดิมต้องไม่ติดลบหลังแก้
CREATE TRIGGER stock_in_update_guard
BEFORE UPDATE OF qty_base, lot_no, item_code ON stock_in
WHEN
  ROUND(
    COALESCE((SELECT SUM(qty_base) FROM stock_in  WHERE store = OLD.store AND item_code = OLD.item_code AND lot_no = OLD.lot_no), 0)
  - OLD.qty_base
  + CASE WHEN NEW.item_code = OLD.item_code AND NEW.lot_no = OLD.lot_no THEN NEW.qty_base ELSE 0 END
  - COALESCE((SELECT SUM(qty_base) FROM stock_out WHERE store = OLD.store AND item_code = OLD.item_code AND lot_no = OLD.lot_no), 0), 6) < 0
BEGIN
  SELECT RAISE(ABORT, 'STOCK_SHORT');
END;

-- แก้แถวจ่าย (เพิ่มจำนวน / ย้าย Lot): Lot ใหม่ต้องมีของพอ
CREATE TRIGGER stock_out_update_guard
BEFORE UPDATE OF qty_base, lot_no, item_code ON stock_out
WHEN NEW.qty_base > 0 AND
  ROUND(
    COALESCE((SELECT SUM(qty_base) FROM stock_in  WHERE store = NEW.store AND item_code = NEW.item_code AND lot_no = NEW.lot_no), 0)
  - COALESCE((SELECT SUM(qty_base) FROM stock_out WHERE store = NEW.store AND item_code = NEW.item_code AND lot_no = NEW.lot_no), 0)
  + CASE WHEN NEW.item_code = OLD.item_code AND NEW.lot_no = OLD.lot_no THEN OLD.qty_base ELSE 0 END
  - NEW.qty_base, 6) < 0
BEGIN
  SELECT RAISE(ABORT, 'STOCK_SHORT');
END;
