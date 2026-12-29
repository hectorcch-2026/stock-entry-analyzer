'use strict';

/**
 * 統一的原子 JSON 檔案讀寫工具
 * ============================
 * 先寫暫存檔（.tmp.<pid>.<ts> 或 .tmp）再 renameSync，避免進程中斷造成半截檔案。
 * 供 committee/cache、econ-store、picks-tracker、tracker-job、tracker-notify、
 * vcp-store、watchlist 共用。
 */

const fs = require('fs');
const path = require('path');

/** 確保父目錄存在 */
function ensureDir(dirPath) {
  if (dirPath && !fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

/**
 * 原子寫入 JSON 檔案（tmp + renameSync）。
 *
 * @param {string} filePath 目標檔案路徑
 * @param {*} data          可 JSON 序列化的資料
 * @param {object} [opts]
 * @param {number|string} [opts.indent=0] JSON.stringify 縮排（0 = 單行精簡）
 * @param {boolean} [opts.uniqueTmp=false] 是否在 tmp 名稱帶 pid/時間戳避免併發覆寫
 */
function writeJsonAtomic(filePath, data, opts) {
  const o = opts || {};
  ensureDir(path.dirname(filePath));
  const text = o.indent ? JSON.stringify(data, null, o.indent) : JSON.stringify(data);
  const tmp = o.uniqueTmp
    ? `${filePath}.${process.pid}.${Date.now()}.tmp`
    : `${filePath}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, filePath);
}

/**
 * 嘗試讀取並解析 JSON 檔案；檔案不存在或解析失敗時回傳 fallback。
 *
 * @param {string} filePath
 * @param {*} [fallback=null]
 */
function readJsonSafe(filePath, fallback) {
  const fb = fallback === undefined ? null : fallback;
  try {
    if (!fs.existsSync(filePath)) return fb;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fb;
  }
}

/**
 * 讀取並回報狀態（區分「不存在」與「損壞」），供帳本／觀察清單等需要備份損壞檔的模組使用。
 *
 * @param {string} filePath
 * @returns {{ exists: boolean, ok: boolean, data: *, error: Error|null }}
 */
function readJsonDetailed(filePath) {
  if (!fs.existsSync(filePath)) {
    return { exists: false, ok: false, data: null, error: null };
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return { exists: true, ok: true, data: JSON.parse(raw), error: null };
  } catch (err) {
    return { exists: true, ok: false, data: null, error: err };
  }
}

/**
 * 備份損壞的檔案，回傳備份路徑（失敗時回 null）。
 */
function backupCorruptFile(filePath, suffix) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const tag = suffix || new Date().toISOString().replace(/[:.]/g, '-');
    const dst = `${filePath}.corrupt-${tag}`;
    fs.copyFileSync(filePath, dst);
    return dst;
  } catch {
    return null;
  }
}

module.exports = {
  ensureDir,
  writeJsonAtomic,
  readJsonSafe,
  readJsonDetailed,
  backupCorruptFile,
};
