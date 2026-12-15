/* คำสั่งอ่านที่คำนวณในเบราว์เซอร์ (src/local.js) แทน Worker — รายงานที่รวมยอดทั้งคลัง
 * ใช้ CPU บน Cloudflare 6–40 ms เกินเพดานแผนฟรี 10 ms (วัดจริง 23 พ.ย. 2569)
 * Worker ไม่เปิดคำสั่งเหล่านี้ (table.js) — หน้าเว็บโหลดสำเนาข้อมูล (getSnapshot) แล้วเรียกผ่าน KhLocal
 * ฟังก์ชันชุดเดียวกับฝั่งเซิร์ฟเวอร์ — ชุดทดสอบเทียบกับระบบเดิมใช้ตัวเดียวกันนี้ */

import {
  getAllAvailableLots, getAvailableLots, getBalancesAt, getCountSheet, getCountWorksheet, getDispenseRegister, getExpiryAlert,
  getExpiryRegister, getLotBalancesAt, getLotReport, getShelfData, getStockValueSummary
} from './lots.js';
import { getOverview, getStockValueByItem, getUsageTrend, getValueReport } from './value.js';
import { getFiscalSummary, getUsageHistory } from './fiscal.js';
import { getDashboardInsights, getExpiryPlan } from './insight.js';
import { getDashboard } from './dashboard.js';
import { getTempLogSheet, getTempMonthEditor, getTemperatureChart, getTemperatureMonthlyReport } from './temperature.js';

export const LOCAL_API = {
  /* Stock.gs — รายงานแยก Lot และรายงานที่ต่อยอดจากยอดคงเหลือ */
  getLotReport, getAvailableLots, getAllAvailableLots, getCountSheet, getCountWorksheet,
  getExpiryAlert, getExpiryRegister, getBalancesAt, getLotBalancesAt, getStockValueSummary,
  getDispenseRegister, getShelfData,
  /* Value.gs · Fiscal.gs · Insight.gs · แดชบอร์ด */
  getValueReport, getStockValueByItem, getOverview, getUsageTrend,
  getFiscalSummary, getUsageHistory,
  getExpiryPlan, getDashboardInsights, getDashboard,
  /* Environment.gs — กราฟและรายงานรายเดือน (ข้อมูลอุณหภูมิโตทุกวัน) */
  getTemperatureChart, getTemperatureMonthlyReport, getTempLogSheet, getTempMonthEditor
};
