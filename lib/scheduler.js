'use strict';

/**
 * 排程器 — 惰性補跑（lazy catch-up）
 *
 * 為什麼不用單純的 setInterval：
 * Render 免費方案閒置 15 分鐘後會休眠（DEPLOY.md:53），進程被凍結，
 * 所有 setTimeout／setInterval 都停止計時。醒來後時間已經跳過，
 * 單靠 interval 會出現「今天該跑的批次沒跑，且永遠不會補」。
 *
 * 因此本模組採三層設計：
 *
 *   L1 訪問觸發（主要）：每次有人開啟選股頁 → maybeRun() 檢查
 *                        「今日是否已過收盤」且「今日資料不存在」
 *                        → 是則當場產生。休眠再久，第一個訪問者也會補上。
 *
 *   L2 進程內定時（輔助）：可選啟動，只在長駐環境（Railway／付費方案）
 *                        真正有效。作為「有人在用但沒點選股頁」時的預熱。
 *
 *   L3 外部 cron（輔助）：暴露 runDaily()，由 Render Cron／GitHub Actions
 *                        呼叫 /api/picks?force=1&token=… 觸發。
 *
 * 三層互不衝突，靠「當日鎖」保證同一天只產生一次。
 */

const path = require('path');
const fs = require('fs');

/** 收盤後多久算「今日已收盤」。留 30 分鐘緩衝給上游更新日線。 */
const SETTLE_MINUTES = 30;

/** 排程資料落地目錄 */
const DAILY_DIR = path.join(__dirname, '..', 'data', 'picks');

/** 進程內狀態：避免同一進程重複觸發 */
const inflight = new Map();

/** 交易日判斷（排除週末）。不含各市場假日——假日會產生一份「資料未更新」的結果，屬可接受。 */
function isTradingDay(d) {
  const day = d.getDay();
  return day !== 0 && day !== 6;
}

/**
 * 計算「最近的已收盤時刻」。
 * 美股與港股都在當地 16:00 收盤，但兩地時區不同，這裡取「任一市場已收盤」即算，
 * 因為清單會涵蓋兩個市場。
 *
 * 以 UTC 為計算基準，輸出一個可比較的毫秒數，避免伺服器時區差異。
 */
function lastSettledCutoff(now = new Date()) {
  // 港股收盤 16:00 HKT = 08:00 UTC
  // 美股收盤 16:00 ET  = 20:00 UTC（夏令時）／21:00 UTC（冬令時）
  // 這裡取較晚者（20:00 UTC）作為統一收盤點，寧可晚跑也不要跑到盤中資料
  const utcCloseHour = 20;
  const cutoff = new Date(Date.UTC(
    now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(),
    utcCloseHour, SETTLE_MINUTES, 0, 0
  ));
  if (now < cutoff) {
    // 今天還沒收盤（或剛收盤未滿緩衝）→ 基準回到昨天
    cutoff.setUTCDate(cutoff.getUTCDate() - 1);
  }
  // 回退到最近的交易日
  while (!isTradingDay(cutoff)) {
    cutoff.setUTCDate(cutoff.getUTCDate() - 1);
  }
  return cutoff;
}

/** 把 Date 轉成 YYYY-MM-DD（UTC） */
function dateKey(d) {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function dailyFile(key) {
  return path.join(DAILY_DIR, `${key}.json`);
}

/** 讀取某日的排程結果。不存在回 null。 */
function readDaily(key) {
  try {
    const f = dailyFile(key);
    if (!fs.existsSync(f)) return null;
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch (_) {
    return null;
  }
}

function writeDaily(key, payload) {
  try {
    if (!fs.existsSync(DAILY_DIR)) fs.mkdirSync(DAILY_DIR, { recursive: true });
    fs.writeFileSync(dailyFile(key), JSON.stringify(payload), 'utf8');
    return true;
  } catch (e) {
    return false;
  }
}

/**
 * 從 stats 抽出「門檻校準」需要的那幾個數字。
 *
 * ── 為什麼只留這幾個欄位 ────────────────────────────────
 * 校準門檻時要回答的問題只有兩個：
 *   ① 存活率走到哪裡去了？（門檻整體太嚴還是太鬆）
 *   ② 哪一關擋掉最多？（該調哪一個數字）
 * 其餘欄位（耗時、版塊分佈、個股清單）對這兩個問題沒有貢獻，
 * 卻是體積的大宗。逐日累積的序列若太肥，最後就沒人會讀它。
 *
 * ── 為什麼 byCode 要保留全部而不是只留前 3 名 ──────────────
 * 「哪一關擋最多」會隨市場狀態改變。若只留前 3 名，一個原本排第 4
 * 的關卡在它變成第 1 名之前，歷史序列裡完全看不到它的軌跡——
 * 而那正是需要它的時刻。
 *
 * @param {string} key    日期（YYYY-MM-DD）
 * @param {object} stats  screener.screen() 的 stats
 * @returns {object|null}
 */
function buildFunnelLog(key, stats) {
  const f = stats && stats.funnel;
  if (!f) return null;
  return {
    date: key,
    universe: f.universe || 0,
    // passed = 通過 Gate 的檔數（資格）。survived = 其中總分及格的。
    // 兩個都必須記錄：只記 passed 就無法分辨「沒過資格」與「分數不夠」。
    passed: f.passedGate || 0,
    survived: f.survived != null ? f.survived : null,
    excluded: f.excluded || 0,
    failed: f.failed || 0,
    survivalRate: f.survivalRate,
    healthy: f.healthy,
    byCode: f.byCode || {},
    minAiScore: stats.minAiScore != null ? stats.minAiScore : null,
    sectorCoverageRate: stats.sectorDiversify ? stats.sectorDiversify.sectorCoverageRate : null,
  };
}

/**
 * 把人看的漏斗日誌組成一行。
 *
 * 為什麼要一行而不是多行 JSON：
 *   Render 的日誌檢視器是按時間排列的純文字。多行 JSON 會被切碎、
 *   難以在數百行裡掃讀，也無法用 grep 找「存活率低於 5% 的日子」。
 *   一行結構化文字同時滿足「人掃讀」與「grep」。
 *
 * 為什麼失敗時也要有內容：
 *   一行 `funnel: 無資料（screen 失敗）` 在時間序列上是有意義的訊息——
 *   它證明這一輪跑過但沒產出，而不是排程根本沒觸發。這兩件事的
 *   排查方向完全相反。
 */
function formatFunnelLine(key, payload) {
  const fl = payload.funnelLog;
  if (!fl) {
    return `[scheduler] ${key} 漏斗：無資料（${payload.ok ? 'screen 未回傳 stats' : 'screen 失敗'}）`
      + `${payload.error ? `｜${payload.error.code || ''} ${payload.error.message || ''}` : ''}`;
  }

  /*
   * 淘汰原因取前 3 名，格式 `code=count`。
   * 為什麼不用中文標籤：日誌要能用 grep 統計，代碼比中文穩定
   * （中文標籤會隨文案調整而變，代碼不會）。
   */
  const top = Object.entries(fl.byCode)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([c, n]) => `${c}=${n}`)
    .join(' ');

  /*
   * 健康狀態用 OK / TIGHT / LOOSE 三個英文字，理由同上：可 grep。
   * 這一欄是唯一需要「一眼看出異常」的欄位，所以放在最前面。
   */
  const flag = fl.healthy === false
    ? (fl.survivalRate != null && fl.survivalRate < 10 ? 'TIGHT' : 'LOOSE')
    : (fl.healthy === true ? 'OK' : '?');

  return `[scheduler] ${key} 漏斗 ${flag}｜`
    + `母體 ${fl.universe} → 通過 ${fl.passed}（${fl.survivalRate != null ? fl.survivalRate : '?'}%）`
    + `｜淘汰 ${fl.excluded} 失敗 ${fl.failed}`
    + `${top ? `｜主因 ${top}` : ''}`
    + `${payload.durationMs != null ? `｜${(payload.durationMs / 1000).toFixed(1)}s` : ''}`;
}

/**
 * 惰性補跑核心。
 *
 * @param {object} deps        { analyzer, symbols }
 * @param {object} opts        { force:boolean }  force=true 時不論是否已存在都重跑
 * @param {object} runner      { screen }  注入 screener.screen，避免循環依賴
 * @param {function} log       記錄函式（預設 console.log）。測試可注入收集器。
 * @returns {{ran:boolean, key:string, reason:string, payload?:object}}
 */
async function maybeRun(deps, runner, opts = {}) {
  const log = typeof opts.log === 'function' ? opts.log : console.log;
  const cutoff = lastSettledCutoff();
  const key = dateKey(cutoff);

  if (!opts.force) {
    const existing = readDaily(key);
    if (existing) {
      return { ran: false, key, reason: '今日已有資料', payload: existing };
    }
  }

  // 同一進程內避免併發重複跑（兩個使用者同時開啟選股頁）
  if (inflight.has(key)) {
    const payload = await inflight.get(key);
    return { ran: false, key, reason: '已有執行中的批次，等待其結果', payload };
  }

  const task = (async () => {
    const startedAt = Date.now();
    // 排程用寬鬆條件（不跟隨使用者查詢）：目的是產出一份「今日候選池」，
    // 使用者進到選股頁時再依自己的條件即時篩選。若這裡就套用嚴格條件，
    // 使用者一放寬條件就沒有現成資料可用，等於每天都要重跑一次全集。
    //
    // 時間上限要跟互動查詢分開看：母體 500 檔，用預設 90 秒跑不完，
    // 每日清單會變成「只檢查前 200 多檔」，那就不是「每日候選池」而是
    // 「每日前段候選」。這裡改用較寬的預算（可用 SCREEN_BUDGET_MS 覆寫），
    // 因為這是背景批次，沒有使用者在螢幕前等。
    const backlogBudget = (typeof runner.budgetFromEnv === 'function'
      ? runner.budgetFromEnv(4 * 60 * 1000)
      : 4 * 60 * 1000);
    const res = await runner.screen(deps, { limit: 60, maxDistAtr: 3.0, minScore: 50 }, {
      budgetMs: backlogBudget,
      concurrency: Number(process.env.SCREEN_CONCURRENCY) || undefined,
    });
    const payload = {
      ok: res.ok,
      key,
      cutoffUtc: cutoff.toISOString(),
      generatedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAt,
      // 排程用固定條件（不跟隨使用者查詢），使用者查詢時另有即時篩選
      opts: res.opts,
      /*
       * rows 與 picks 是兩份不同的名單，都必須存下來。
       *
       * rows  = 排行榜（去重前，最多 limit 檔）—— 給「歷史清單」瀏覽
       * picks = 推介名單（去重後，最多 topN 檔）—— 給帳本追蹤
       *
       * 為什麼兩份都要存而不是只存 picks：
       *   使用者回頭看「那天的候選池長什麼樣」需要排行榜。
       *   但帳本只該追蹤去重後的推介名單。只存一份，就有一邊會錯。
       *
       * 為什麼 picks 一定要先算好再存，不能讓帳本自己取前 N 名：
       *   去重規則是「同版塊順延」，帳本不知道這條規則。它若自己
       *   取前 2 名，會拿到兩檔同版塊，去重就等於白做。
       */
      rows: res.rows || [],
      picks: res.picks || [],
      stats: res.stats || null,
      error: res.error || null,
      source: 'lazy-catchup',
      /*
       * 漏斗日誌。這是「門檻校準」唯一的長期資料來源。
       *
       * 為什麼要獨立一份（stats.funnel 已經有了）：
       *   stats 是給當次回應用的，會隨回應格式演進而變動，也可能因為
       *   體積考量被截斷。而「這個月存活率怎麼走」需要一份穩定、精簡、
       *   逐日累積的序列。這裡只留校準真正需要的欄位，並加上當日日期，
       *   讓它能被直接 append 到時間序列而不必回頭解析整份 stats。
       */
      funnelLog: buildFunnelLog(key, res.stats),
    };
    // 只有成功才寫檔；失敗留給下次訪問重試，不寫壞檔
    if (res.ok && res.rows && res.rows.length > 0) {
      writeDaily(key, payload);
    }
    /*
     * 不論成功失敗都寫一行到日誌。
     *
     * 為什麼失敗也要寫：門檻校準的前提是「知道每一輪發生什麼」。
     * 只記錄成功的輪次，會讓「連續三天跑不起來」看起來像「三天沒資料」——
     * 前者是故障，後者是週末。兩者在時間序列上的意義完全不同。
     */
    log(formatFunnelLine(key, payload));
    return payload;
  })();

  inflight.set(key, task);
  try {
    const payload = await task;
    return { ran: true, key, reason: opts.force ? '強制重跑' : '今日尚未產生，已補跑', payload };
  } finally {
    inflight.delete(key);
  }
}

/** 列出最近 N 天有資料的日期（新的在前）。用於前端「歷史」下拉。 */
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

/**
 * L2：啟動進程內定時器。
 * 僅在明確設定 ENABLE_INPROCESS_CRON=1 時啟用——因為在多數免費方案上它無效，
 * 開了反而製造「以為有排程」的假象。
 */
function startInterval(deps, runner, intervalMs = 30 * 60 * 1000, log = console.log) {
  if (String(process.env.ENABLE_INPROCESS_CRON || '') !== '1') {
    log('[scheduler] 進程內定時未啟用（ENABLE_INPROCESS_CRON≠1）。改由訪問觸發與外部 cron 補跑。');
    return null;
  }
  log(`[scheduler] 進程內定時已啟用，每 ${Math.round(intervalMs / 60000)} 分鐘檢查一次`);
  const timer = setInterval(async () => {
    try {
      const r = await maybeRun(deps, runner, { log });
      if (r.ran) log(`[scheduler] ${r.key} 已產生（${r.payload?.rows?.length ?? 0} 檔）`);
    } catch (e) {
      log(`[scheduler] 執行失敗：${e.message}`);
    }
  }, intervalMs);
  if (timer.unref) timer.unref();
  return timer;
}

module.exports = {
  SETTLE_MINUTES,
  DAILY_DIR,
  isTradingDay,
  lastSettledCutoff,
  dateKey,
  dailyFile,
  readDaily,
  writeDaily,
  buildFunnelLog,
  formatFunnelLine,
  maybeRun,
  listRecent,
  startInterval,
};
