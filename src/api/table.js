/* รายชื่อคำสั่งที่หน้าเว็บเรียกได้ — คำสั่งที่ไม่อยู่ในนี้เรียกไม่ได้ (แทน apiTable_ / CALL_PUBLIC)
 * ทุกคำสั่งรับ c (บริบทของคำขอ: db, env, user, store, token, origin) เป็นอาร์กิวเมนต์แรก
 * อาร์กิวเมนต์ที่เหลือเรียงเหมือนฟังก์ชันเดิมใน .gs (รวม requesterUsername ที่ไม่ได้ใช้แล้ว) หน้าเว็บเดิมจึงเรียกได้ตรง ๆ */

import {
  changeOwnPassword, decideAccessRequest, deleteUser, endSession, getLoginInfo, getUsersData, isInstalled,
  loginUser, requestAccess, resumeBoot, resumeSession, saveUser, setupFirstAdmin
} from './auth.js';
import {
  bootData, diagnoseLots, diagnoseSpeed, getAppConfig, getExpiryYearColors, getFiscalYears, getSettingsData,
  getStoreStatus, getWebAppUrlStatus, refreshWebAppUrl, repairTextColumns, resetExpiryYearColors,
  saveExpiryYearColors, saveSettings, setupAllSheets, setupStoreFile
} from './config.js';
import { finishOnboard, getOnboardState, reopenOnboard, saveOnboardAdmin, saveOnboardOrg } from './onboard.js';
import {
  addEpiVaccines, addItemAlias, addItemsFromCatalog, commitCentralImport, deleteItem, getActiveItems, getCentralCatalog,
  getCentralYears, getGroupCounts, getItems, getLastCosts, getSupplyCatalog, importDrugGroups, importSupplyCatalog,
  normalizeTabletPackUnit, previewCentralImport, previewEpiVaccines, saveItem, setItemsGroup, setItemsStatus
} from './items.js';
import { commitItemSheet, getAuditItemsData, getItemTemplateData, matchAgainstRegistry, previewItemSheet } from './match.js';
import {
  buildInDraftFromRequisition, buildRequisitionDraft, getCoverSheet, getRequisitionDetail, getRequisitions,
  getSuggestedRounds, importRoundSheet, previewRoundSheet, saveCoverDefaults, saveCoverSheet, saveRequisition, setRequisitionStatus
} from './central.js';
import {
  changeBatchDate, deleteMovement, getBatches, getDisposalDetail, getDisposals, getMovement, getReceiptNotes, getStockCardData,
  previewBatchDateChange, saveBatchCount, saveBatchDisposal, saveBatchIn, saveBatchOut, updateMovement, voidBatch
} from './stock.js';
import {
  getAllAvailableLots, getAvailableLots, getBalancesAt, getCountSheet, getCountWorksheet, getDispenseRegister, getExpiryAlert,
  getExpiryRegister, getLotBalancesAt, getLotReport, getShelfData, getStockValueSummary, saveShelfLayout
} from './lots.js';
import {
  closeMonth, getClosedMonths, getCostTrend, getMonthlyValueTable, getOverview, getStockValueByItem, getUsageTrend, getValueReport
} from './value.js';
import {
  archiveFiscalYear, closeFiscalYear, getArchiveStatus, getFiscalSummary, getUsageHistory, setFiscalYearOpen
} from './fiscal.js';
import { getDashboardInsights, getExpiryPlan } from './insight.js';
import { getDashboard } from './dashboard.js';
import {
  createDefaultPoints, deletePoint, deleteRecorder, deleteTempEntry, getAllQrInfo, getPointQrInfo, getPoints, getQrLog, getRecorders,
  getTemperatureRecords, getTodayTemperatureStatus, regenerateQrToken, savePoint, saveRecorder, saveTempEntries, saveTempEntry,
  saveTemperature, setPointPin, setRecorderPin
} from './temperature.js';
import { publicGetPoint, publicSaveTemperature, publicUnlock } from './public.js';
import { backupDone, backupInfo, backupPart, createBackupKey, createManualBackup, getBackupStatus, setAutoBackup } from './backup.js';
import { getLegacyImportState, importLegacyData, previewLegacyItems } from './legacy.js';
import { getDataGen, getSnapshotInfo, getSnapshotPart } from './snapshot.js';
import { LOCAL_API } from './local-api.js';
import { APP_VERSION } from '../lib/util.js';

/** ไม่ต้องล็อกอิน (CALL_PUBLIC ของระบบเดิม + ตั้งระบบครั้งแรก) */
export const PUBLIC_API = {
  getAppVersion: async () => APP_VERSION,
  isInstalled,
  getLoginInfo,
  loginUser,
  resumeSession,
  resumeBoot,
  endSession,
  requestAccess,
  setupFirstAdmin,
  /* Public.gs — หน้าบันทึกอุณหภูมิผ่าน QR (โทเคนของจุด + PIN แทนการเข้าสู่ระบบ) */
  publicGetPoint, publicUnlock, publicSaveTemperature,
  /* ชีตสำรองข้อมูล (backup-sheet/) — ใช้กุญแจสำรองข้อมูลแทนการเข้าสู่ระบบ */
  backupInfo, backupPart, backupDone
};

/** ต้องล็อกอิน — c.user คือผู้ใช้ของโทเคน */
export const AUTH_API = {
  whoAmI: async c => ({ user: c.user, store: c.store }),

  /* Config.gs */
  getAppConfig, bootData, getSettingsData, saveSettings, getFiscalYears,
  getExpiryYearColors, saveExpiryYearColors, resetExpiryYearColors,
  getWebAppUrlStatus, refreshWebAppUrl, getStoreStatus, setupStoreFile, setupAllSheets,
  repairTextColumns, diagnoseLots, diagnoseSpeed,

  /* Auth.gs */
  getUsersData, saveUser, changeOwnPassword, deleteUser, decideAccessRequest,

  /* Onboard.gs (createDefaultPoints ย้ายพร้อมโมดูลอุณหภูมิ) */
  getOnboardState, saveOnboardOrg, saveOnboardAdmin, finishOnboard, reopenOnboard,

  /* Items.gs */
  getItems, getActiveItems, saveItem, addItemAlias, deleteItem, getLastCosts, normalizeTabletPackUnit,
  previewCentralImport, commitCentralImport, getCentralCatalog, getCentralYears, setItemsStatus,
  previewEpiVaccines, addEpiVaccines, setItemsGroup, importDrugGroups, getGroupCounts,
  importSupplyCatalog, getSupplyCatalog, addItemsFromCatalog,

  /* Match.gs — ตรวจทะเบียน: เซิร์ฟเวอร์ส่งข้อมูลดิบ (getAuditItemsData) เบราว์เซอร์คำนวณ (KhReport.auditItems) */
  matchAgainstRegistry, getAuditItemsData, getItemTemplateData, previewItemSheet, commitItemSheet,

  /* Central.gs */
  getSuggestedRounds, buildRequisitionDraft, saveRequisition, getRequisitions, getRequisitionDetail, setRequisitionStatus,
  buildInDraftFromRequisition, previewRoundSheet, importRoundSheet, getCoverSheet, saveCoverSheet, saveCoverDefaults,

  /* Stock.gs — บันทึก 4 โหมด ยกเลิกชุด แก้ไขรายการ · Stock Card: เซิร์ฟเวอร์ส่งข้อมูลดิบ เบราว์เซอร์คำนวณ (รูปแบบรายงานหนัก)
   * (getStickerAppHtml ย้ายพร้อมหน้าเว็บเฟส 4) */
  getStockCardData, saveBatchIn, getReceiptNotes, saveBatchOut, saveBatchCount, saveBatchDisposal,
  getDisposals, getDisposalDetail, voidBatch, getBatches,
  getMovement, updateMovement, deleteMovement, previewBatchDateChange, changeBatchDate,

  /* Stock.gs — รายงานแยก Lot ใบตรวจนับ วันหมดอายุ ยอด ณ วันที่ ทะเบียนจ่าย ชั้นวาง */
  getLotReport, getAvailableLots, getAllAvailableLots, getCountSheet, getCountWorksheet,
  getExpiryAlert, getExpiryRegister, getBalancesAt, getLotBalancesAt, getStockValueSummary,
  getDispenseRegister, getShelfData, saveShelfLayout,

  /* โมดูล 4: Value.gs · Fiscal.gs · Insight.gs · แดชบอร์ด (Stock.gs) */
  getValueReport, getCostTrend, getClosedMonths, closeMonth, getMonthlyValueTable, getStockValueByItem, getOverview, getUsageTrend,
  getFiscalSummary, closeFiscalYear, getUsageHistory, setFiscalYearOpen, getArchiveStatus, archiveFiscalYear,
  getExpiryPlan, getDashboardInsights, getDashboard,

  /* Environment.gs — จุดวัด PIN QR ผู้บันทึก บันทึก/แก้/ลบอุณหภูมิ (+ createDefaultPoints จาก Onboard.gs)
   * กราฟและแบบบันทึกรายเดือนคำนวณในเบราว์เซอร์ (local-api.js) */
  getPoints, getTodayTemperatureStatus, savePoint, deletePoint, setPointPin, regenerateQrToken, getPointQrInfo, getAllQrInfo,
  getQrLog, getRecorders, saveRecorder, deleteRecorder, setRecorderPin, saveTemperature, getTemperatureRecords,
  saveTempEntry, deleteTempEntry, saveTempEntries, createDefaultPoints,

  /* Backup.gs — สำรองผ่านชีตสำรอง (backup.js) · Legacy.gs — ย้ายจากโปรแกรมรุ่นก่อน */
  createBackupKey, getBackupStatus, createManualBackup, setAutoBackup,
  previewLegacyItems, getLegacyImportState, importLegacyData,

  /* สำเนาข้อมูลให้เบราว์เซอร์คำนวณรายงาน (snapshot.js · local.js) */
  getSnapshotInfo, getSnapshotPart, getDataGen
};

/* รายงานที่รวมยอดทั้งคลังคำนวณในเบราว์เซอร์เท่านั้น (local-api.js) — Worker ไม่เปิดให้เรียก จะได้ไม่ชนเพดาน CPU */
Object.keys(LOCAL_API).forEach(k => { delete AUTH_API[k]; });
