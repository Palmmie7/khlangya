-- ใบเบิกคิดเป็นหน่วยตามใบเบิกของ รพ. (CF-0.2.13)
-- unit_size = จำนวนหน่วยย่อยต่อ 1 หน่วยที่เบิก (เช่น Paracetamol 1000 tab = 1000 เม็ด, Propanolol 1 tab = 1 เม็ด)
-- ใบเบิกเก่าที่บันทึกก่อนรุ่นนี้เป็น NULL = จำนวนเป็นหน่วยใหญ่ตามทะเบียน
ALTER TABLE requisition_lines ADD COLUMN unit_size REAL;
