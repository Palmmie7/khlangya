-- ราคาต่อหน่วยในใบเบิก (CF-0.2.14)
-- unit_price = ราคาต่อ 1 หน่วยที่เบิก (หน่วยตาม unit_size) ที่ใช้ในใบเบิกนั้น — ปกติมาจากไฟล์ใบเบิกต้นฉบับของ รพ.
-- price_src = ที่มาของราคา (ไฟล์ใบเบิก รพ. · รับจริงล่าสุด · ราคาแนะนำ · กรอกเอง)
-- ใช้ตรวจราคาตอนรับเข้าว่าตรงกับใบเบิกหรือไม่ · ใบเบิกเก่าเป็น NULL = คิดราคาจากทะเบียนเหมือนเดิม
ALTER TABLE requisition_lines ADD COLUMN unit_price REAL;
ALTER TABLE requisition_lines ADD COLUMN price_src TEXT;
