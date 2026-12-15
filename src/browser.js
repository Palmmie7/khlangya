/* ตัวคำนวณที่ส่งให้เบราว์เซอร์ — รวมเป็นไฟล์เดียวที่ public/js/khreport.js (tools/build-public.mjs)
 * หน้าเว็บเรียกผ่าน window.KhReport — งานที่เทียบหรือไล่ข้อมูลทั้งคลัง (รูปแบบรายงานหนัก แผนข้อ 7) */

export { computeStockCard } from './report/stockcard.js';
export {
  auditItemsCompute as auditItems,      // ข้อมูลจาก getAuditItemsData
  matchAgainstItems,                    // matchAgainstItems(getItems(), candidates) แทน matchAgainstRegistry
  matchScore, parseSizeText, parseSupplyUnit, tightName
} from './report/match.js';
