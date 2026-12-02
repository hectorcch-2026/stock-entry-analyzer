'use strict';

/**
 * VCP 候選池快照存儲層（Snapshot Store）
 * =========================================
 *
 * ── 為什麼不能沿用 lib/scheduler.js ────────────────────────
 *
 * scheduler 是為 `/api/picks` 寫的，它的 maybeRun 直接注入 screener.screen，
 * 且 DAILY_DIR 寫死 data/picks。要重用它就得改它的簽名或加分支——
 * 那會動到一條已經在生產環境跑、每天產生帳本資料的路徑。
 *
 * 所以這裡是**平行實作**，只複用 scheduler 的時間函式（交易日判斷、
 * 收盤切點、日期鍵）。兩者共用「同一天只產生一次」的語意，
 * 但落地目錄、產出內容、執行方式都各自獨立。
 *
 * ── 為什麼要背景跑 + 狀態機，而不是同步等 ──────────────────
 *
 * 掃 500 檔 × 5 年日線實測要 90 秒以上。Render 對 HTTP 請求有 30 秒
 * 連線上限（見 DEPLOY.md），同步等一定被切斷，使用者看到的是「失敗」，
 * 但實際上掃描還在背景跑、只是回應送不回去。
 *
 * 所以拆成兩個動作：
 *
 *   startScan()  → 立刻回 { started:true, key }，掃描在背景進行
 *   getStatus()  → 回 { state:'idle'|'running'|'done'|'error', progress, ... }
 *
 * 前端第一次請求拿到「已開始」，之後每 2 秒輪詢一次狀態。
 * 這是唯一能讓「1-2 分鐘的工作」與「30 秒的連線」共存的方式。
 *
 * ── 為什麼狀態要放記憶體而不是檔案 ─────────────────────────
 *
 * 「跑多久了、掃到第幾檔」是**進程內**的短暫事實，程序重啟後就沒有意義。
 * 寫進檔案只會留下一堆「上次跑到 187/500 就死了」的殘骸，
 * 而重啟後那些殘骸還會誤導人以為掃描正在進行。
 *
 * 真正的產出（快照）才落檔。狀態只活在記憶體，重啟即歸零。
 */

const path = require('path');
const fs = require('fs');

const scheduler = require('./scheduler');

/** 快照落地目錄。與 data/picks 分開，避免兩種快照互相干擾。 */
const DAILY_DIR = path.join(__dirname, '..', 'data', 'vcp');

/**
 * 掃描參數。
 *
 * RANGE 用 '5y' 而不是 '2y'：BBW 的 120 日分位與 SMA200 需要足夠歷史，
 * 2 年資料在期間開頭會有一大段無法計算，等於白掃。
 * 而且候選池的稀疏度實測（500 檔 × 5 年 → 12.3% 的日子有候選）
 * 就是用 5 年算的，改期間會讓實際密度與文件記載不一致。
 */
const SCAN_RANGE = '5y';

/** 進程內掃描狀態（不落檔） */
const state = {
  state: 'idle',       // idle | running | done | error
  key: null,           // 正在跑（或剛跑完）的日期鍵
  startedAt: null,
  finishedAt: null,
  progress: { done: 0, total: 0 },
  error: null,
  durationMs: null,
};

/** 避免同一進程重複開掃（兩個使用者同時按） */
let inflight = null;

/* ============================================================
   快照讀寫
   ============================================================ */

function dailyFile(key) {
  return path.join(DAILY_DIR, `${key}.json`);
}

/**
 * 讀取某日快照。不存在或損壞一律回 null。
 *
 * 為什麼損壞要當成「不存在」而不是拋錯：
 * 一個寫到一半就被中斷的檔案（Render 重啟、磁碟滿）不該讓整頁掛掉。
 * 把它當成沒有資料、重新掃一次，比讓使用者看到 500 錯誤合理。
 * 掃描本身是幂等的，重跑沒有副作用。
 */
function readSnapshot(key) {
  try {
    const f = dailyFile(key);
    if (!fs.existsSync(f)) return null;
    const parsed = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || !parsed.pool) return null;
    return parsed;
  } catch (_) {
    return null;
  }
}

function writeSnapshot(key, payload) {
  try {
    if (!fs.existsSync(DAILY_DIR)) fs.mkdirSync(DAILY_DIR, { recursive: true });
    /*
     * 先寫暫存檔再 rename。
     *
     * 為什麼不直接寫目標檔：writeFileSync 不是原子操作。若進程在寫到
     * 一半被殺（Render 休眠、OOM），磁碟上會留一個截斷的 JSON。
     * 下次讀到它就是 parse 失敗 → 當成沒資料 → 重掃。這雖然能自癒，
     * 但若同一時間有另一個請求正在讀，它會讀到半個檔案。
     *
     * rename 在同一檔案系統上是原子的：要嘛是舊檔、要嘛是新檔，
     * 不存在「半個檔」的中間狀態。
     */
    const tmp = dailyFile(key) + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8');
    fs.renameSync(tmp, dailyFile(key));
    return true;
  } catch (_) {
    return false;
  }
}

/** 列出最近 N 天有快照的日期（新的在前） */
function listRecent(limit = 10) {
  try {
    if (!fs.existsSync(DAILY_DIR)) return [];
    return fs.readdirSync(DAILY_DIR)
      .filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f))
      .map((f) => f.replace('.json', ''))
      .sort()
      .reverse()
      .slice(0, limit);
  } catch (_) {
    return [];
  }
}

/* ============================================================
   掃描
   ============================================================ */

/**
 * 掃描全池並產生一份候選池快照。
 *
 * @param {object} deps  { datasource, universe }  universe = [{symbol}]
 * @param {object} opts  { date, onProgress, concurrency }
 * @returns {Promise<object>} 快照 payload
 */
async function scan(deps, opts = {}) {
  const ds = deps.datasource;
  const universe = deps.universe || [];
  const date = opts.date || null;

  /*
   * 併發度。
   *
   * 為什麼不用很高：資料源是免費的 Yahoo 端點，併發 20 以上很容易
   * 被限流（429），而限流後的表現是「某些股票抓不到」——
   * 這些股票會靜默地不進候選池，看起來像「今天沒有候選」，
   * 而不是「抓取失敗」。用偏低的併發度換取「每一檔都真的抓到了」。
   */
  const CONCURRENCY = Math.max(1, Math.min(12, Number(opts.concurrency) || 6));

  const startedAt = Date.now();
  const universeData = [];
  const failed = [];

  let cursor = 0;
  let done = 0;

  async function worker() {
    for (;;) {
      const idx = cursor++;
      if (idx >= universe.length) return;
      const item = universe[idx];
      const symbol = typeof item === 'string' ? item : item.symbol;

      try {
        const r = await ds.chart(symbol, SCAN_RANGE, '1d');
        const candles = (r && r.candles) || [];
        if (candles.length >= 260) {
          universeData.push({ symbol, candles });
        } else {
          /*
           * 歷史不足 260 根：可能是新上市、也可能是抓取回傳了殘缺資料。
           * 記錄下來但不進母體——BBW 的 120 日分位與 SMA200 都需要
           * 足夠歷史，硬算會得到無意義的數字。
           */
          failed.push({ symbol, reason: candles.length ? `歷史不足（${candles.length} 根）` : '無資料' });
        }
      } catch (e) {
        failed.push({ symbol, reason: (e && e.message) || '抓取失敗' });
      }

      done += 1;
      if (typeof opts.onProgress === 'function') {
        opts.onProgress(done, universe.length);
      }
    }
  }

  const workers = [];
  for (let i = 0; i < Math.min(CONCURRENCY, universe.length); i++) workers.push(worker());
  await Promise.all(workers);

  const poolBuilder = require('./vcp-pool');
  const pool = poolBuilder.buildPool(universeData, { date: date || undefined });

  return {
    ok: true,
    key: opts.key || scheduler.dateKey(scheduler.lastSettledCutoff()),
    cutoffUtc: scheduler.lastSettledCutoff().toISOString(),
    generatedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    range: SCAN_RANGE,
    /* 這份快照掃的是哪個市場。
       預設 'us' 以維持既有快照（那些檔案沒有這個欄位）的語意不變；
       有值時前端才能說「本輪候選來自港股核心池 147 檔」，
       而不是讓 12 檔港股候選混在「美股 VCP 候選」的標題底下。 */
    market: deps.market || 'us',
    pool,
    /**
     * 抓取失敗的標的。
     *
     * 為什麼一定要留：若失敗數很多卻沒有記錄，使用者會看到
     * 「今天只有 3 檔候選」，而真相可能是「500 檔裡有 200 檔沒抓到」。
     * 這兩種情況的候選池可信度完全不同，卻在畫面上長得一樣。
     */
    fetchFailed: failed,
    stats: {
      universe: universe.length,
      scanned: universeData.length,
      failed: failed.length,
    },
  };
}

/* ============================================================
   背景執行 + 狀態
   ============================================================ */

/**
 * 啟動一次背景掃描（不等待完成）。
 *
 * 若今日已有快照且未指定 force，直接回「不需要跑」。
 * 若已有掃描在進行，回「已在進行中」而不是啟動第二個——
 * 兩個同時掃 500 檔只會互相拖慢並觸發限流。
 *
 * @returns {{started:boolean, key:string, reason:string}}
 */
function startScan(deps, opts = {}) {
  /* key 與 date 是兩件事，不可合併：
     · key  = 快照檔名（港股是 `2026-12-02-hk`）
     · date = 用哪一根 K 線當基準，會被拿去跟 K 線的 ISO 日期字串比對
     若把 `-hk` 當成 date 傳下去，buildPool 的 findIndex 全部落空，
     每一檔都退回「最後一根」——港股快照會靜默地用錯基準日，
     而畫面上看不出任何異常。 */
  const key = opts.key || opts.date || scheduler.dateKey(scheduler.lastSettledCutoff());

  if (!opts.force) {
    const existing = readSnapshot(key);
    if (existing) {
      return { started: false, key, reason: '今日已有快照' };
    }
  }

  if (inflight) {
    return { started: false, key: state.key, reason: '已有掃描進行中' };
  }

  state.state = 'running';
  state.key = key;
  state.startedAt = Date.now();
  state.finishedAt = null;
  state.progress = { done: 0, total: (deps.universe || []).length };
  state.error = null;
  state.durationMs = null;

  inflight = (async () => {
    try {
      const payload = await scan(deps, {
        date: opts.date,
        key,                       // 快照檔名（可能帶 -hk 後綴）
        concurrency: opts.concurrency,
        onProgress: (d, t) => {
          state.progress = { done: d, total: t };
        },
      });

      /*
       * 只有「掃到足夠標的」才寫檔。
       *
       * 門檻設在母體的 10%：如果 500 檔只成功抓到 20 檔，那份快照
       * 幾乎一定是「上游掛了」而不是「今天真的只有這些股票」。
       * 寫下去會留下一份看起來正常、實際上嚴重殘缺的歷史紀錄，
       * 而且因為「今日已有快照」的鎖，它會擋住當天所有重試。
       *
       * 不寫檔的話，下一個訪問者會重新觸發掃描——這才是正確的自癒。
       */
      const minOk = Math.max(1, Math.floor((payload.stats.universe || 0) * 0.1));
      if (payload.stats.scanned >= minOk) {
        writeSnapshot(key, payload);
        state.state = 'done';
      } else {
        state.state = 'error';
        state.error = `僅成功掃描 ${payload.stats.scanned} / ${payload.stats.universe} 檔，`
          + '疑似上游異常，本次結果不寫入快照（下次訪問會重試）';
      }
      state.finishedAt = Date.now();
      state.durationMs = state.finishedAt - state.startedAt;
      return payload;
    } catch (e) {
      state.state = 'error';
      state.error = (e && e.message) || '掃描失敗';
      state.finishedAt = Date.now();
      state.durationMs = state.finishedAt - state.startedAt;
      throw e;
    } finally {
      inflight = null;
    }
  })();

  // 避免 unhandled rejection：錯誤已記錄在 state.error，由 getStatus 回報
  inflight.catch(() => {});

  return { started: true, key, reason: opts.force ? '強制重掃' : '今日尚無快照，已開始掃描' };
}

/** 等待進行中的掃描完成（供強制同步模式與測試使用） */
async function waitForScan() {
  if (!inflight) return null;
  try {
    return await inflight;
  } catch (_) {
    return null;
  }
}

/** 目前狀態（給前端輪詢） */
function getStatus() {
  return {
    state: state.state,
    key: state.key,
    progress: { ...state.progress },
    startedAt: state.startedAt,
    finishedAt: state.finishedAt,
    durationMs: state.durationMs,
    error: state.error,
    running: state.state === 'running',
  };
}

/** 重設狀態（測試用；生產環境不該呼叫） */
function _reset() {
  state.state = 'idle';
  state.key = null;
  state.startedAt = null;
  state.finishedAt = null;
  state.progress = { done: 0, total: 0 };
  state.error = null;
  state.durationMs = null;
  inflight = null;
}

module.exports = {
  DAILY_DIR,
  SCAN_RANGE,
  dailyFile,
  readSnapshot,
  writeSnapshot,
  listRecent,
  scan,
  startScan,
  waitForScan,
  getStatus,
  _reset,
};
