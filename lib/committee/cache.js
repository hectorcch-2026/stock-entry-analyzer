'use strict';

/**
 * 委員會診斷 — 當日快取
 * =======================
 *
 * ── 為什麼一定要有快取 ────────────────────────────────────
 *
 * 一次完整診斷 = 3 次 LLM 呼叫（2 次帶圖），實測 18–35 秒。
 * 若不快取：
 *   ① 使用者換個分頁再回來，又扣一次錢；
 *   ② Render 免費實例的請求上限 30 秒／100 秒會被吃光；
 *   ③ 同一檔股票同一天，兩次診斷給出不同結論——這對投資判斷
 *      是災難，不是「模型有創造力」。
 *
 * 第 ③ 點最關鍵：**快取在這裡不只是省錢，是保證一致性。**
 * 早上看到「見底機會 信心 72」，下午重查變成「觀望 信心 40」，
 * 而價格根本沒動多少——使用者會完全失去對這個功能的信任。
 *
 * ── 為什麼用檔案而不是記憶體 ──────────────────────────────
 *
 * Render 免費實例會在閒置後休眠，記憶體快取全部消失。
 * 而「當日有效」的語意要求跨休眠存活。檔案是唯一選擇。
 *
 * 目錄慣例沿用既有模組（lib/screener.js → data/picks、
 * lib/econ-store.js → data/econ-store）。
 *
 * ── 檔案命名 ──────────────────────────────────────────────
 *
 *   data/committee/{日期}/{代碼}.json
 *
 * 用日期當目錄而不是把日期塞進檔名，理由：清理舊快取時
 * 只要刪掉整個日期目錄，不必逐檔比對字串。而且 ls 一眼看得出
 * 「哪幾天有跑過」。
 *
 * ── 代碼要消毒 ────────────────────────────────────────────
 *
 * 代碼來自使用者輸入（`?symbol=`）。若不消毒就拼進路徑，
 * `../../config.json` 這種輸入會直接讀寫到專案根目錄。
 * 本專案其他地方（lib/watchlist.js）也有同樣處理，保持一致。
 *
 * ── 日期必須用「市場當地日期」而不是 UTC ──────────────────
 *
 * 美股收盤是美東 16:00，對應 UTC 20:00–21:00。若用 UTC 日期，
 * 台灣時間早上 8 點查美股會拿到「前一個 UTC 日」的快取，
 * 而那個快取是美股前一個交易日的——使用者會覺得資料沒更新。
 *
 * 因此 dateKey 由呼叫端傳入（server.js 依 market 決定），
 * 本模組不自己猜時區。這是刻意的：時區邏輯只能有一份。
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..', 'data', 'committee');

/** 快取保留天數（超過就清掉，避免免費實例的磁碟慢慢長大） */
const KEEP_DAYS = 7;

/**
 * 消毒代碼，只允許英數、點、連字號、底線。
 *
 * 為什麼不直接用 encodeURIComponent：那會把 `.` 留著（HK 代碼需要），
 * 但也會留下 `%` 系列字元，在某些檔案系統上仍不安全。白名單更明確。
 */
function safeSymbol(symbol) {
  const s = String(symbol || '').trim().toUpperCase();
  const cleaned = s.replace(/[^A-Z0-9._-]/g, '');
  // 空字串或只剩點 → 用固定名稱，避免產出 `.json` 這種隱藏檔
  return cleaned && cleaned.replace(/[._-]/g, '') ? cleaned : 'UNKNOWN';
}

/** 驗證日期格式，避免 `../` 之類的路徑穿越 */
function safeDate(dateKey) {
  const s = String(dateKey || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  // 格式不對就退回今天（UTC）——寧可寫到今天的目錄，也不要拋錯
  return new Date().toISOString().slice(0, 10);
}

function dirFor(dateKey) {
  return path.join(ROOT, safeDate(dateKey));
}

function fileFor(symbol, dateKey) {
  return path.join(dirFor(dateKey), safeSymbol(symbol) + '.json');
}

/**
 * 讀取當日快取。
 *
 * @param {string} symbol
 * @param {string} dateKey YYYY-MM-DD
 * @returns {object|null} 快取內容（含 cachedAt / ageSec），沒有就 null
 */
function read(symbol, dateKey) {
  const f = fileFor(symbol, dateKey);
  try {
    if (!fs.existsSync(f)) return null;
    const raw = fs.readFileSync(f, 'utf8');
    const j = JSON.parse(raw);
    if (!j || typeof j !== 'object') return null;
    const ageSec = Math.max(0, Math.round((Date.now() - Number(j.cachedAt || 0)) / 1000));
    return Object.assign({}, j, { cacheHit: true, ageSec });
  } catch (e) {
    /*
     * 讀壞了就當沒有。
     *
     * 這裡刻意不拋錯也不刪檔：JSON 壞掉可能是寫入時實例被中斷
     * （Render 免費實例常見）。下次寫入會整個覆蓋，自然修好。
     * 若在這裡刪檔，遇到「權限不足」就會連刪都失敗並拋錯，
     * 反而讓本來能繼續的請求整個失敗。
     */
    return null;
  }
}

/**
 * 寫入當日快取。
 *
 * 先寫暫存檔再 rename —— rename 在同一檔案系統上是原子操作。
 * 若直接寫目標檔，中途被 Render 砍掉會留下半個 JSON，
 * 而那個半個 JSON 會被下一次 read 誤判成「有快取但格式錯」。
 *
 * @returns {boolean} 是否寫入成功（失敗不拋錯，快取不該讓主流程失敗）
 */
function write(symbol, dateKey, payload) {
  const dir = dirFor(dateKey);
  const f = fileFor(symbol, dateKey);
  const tmp = f + '.tmp-' + process.pid + '-' + Date.now();
  try {
    fs.mkdirSync(dir, { recursive: true });
    const body = JSON.stringify(Object.assign({}, payload, {
      cachedAt: Date.now(),
      cacheDate: safeDate(dateKey),
    }), null, 2);
    fs.writeFileSync(tmp, body, 'utf8');
    fs.renameSync(tmp, f);
    return true;
  } catch (e) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) { /* 清不掉就算了 */ }
    return false;
  }
}

/**
 * 清掉過期日期目錄。
 *
 * 只在寫入時順手呼叫（不打擾請求路徑），且失敗完全靜默。
 * 這是「避免無限長大」的衛生措施，不是功能。
 */
function pruneOld() {
  try {
    if (!fs.existsSync(ROOT)) return 0;
    const cutoff = Date.now() - KEEP_DAYS * 86400000;
    let removed = 0;
    for (const name of fs.readdirSync(ROOT)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(name)) continue;
      const t = new Date(name + 'T00:00:00Z').getTime();
      if (!isFinite(t) || t >= cutoff) continue;
      try {
        fs.rmSync(path.join(ROOT, name), { recursive: true, force: true });
        removed += 1;
      } catch (_) { /* 單一目錄刪不掉不影響其他 */ }
    }
    return removed;
  } catch (e) {
    return 0;
  }
}

/** 供測試與診斷用 */
function info() {
  try {
    const days = fs.existsSync(ROOT)
      ? fs.readdirSync(ROOT).filter((n) => /^\d{4}-\d{2}-\d{2}$/.test(n)).sort()
      : [];
    let files = 0;
    for (const d of days) {
      try { files += fs.readdirSync(path.join(ROOT, d)).filter((n) => n.endsWith('.json')).length; }
      catch (_) { /* 略過 */ }
    }
    return { root: ROOT, days, files, keepDays: KEEP_DAYS };
  } catch (e) {
    return { root: ROOT, days: [], files: 0, keepDays: KEEP_DAYS };
  }
}

module.exports = {
  ROOT,
  KEEP_DAYS,
  safeSymbol,
  safeDate,
  fileFor,
  read,
  write,
  pruneOld,
  info,
};
