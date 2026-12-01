'use strict';

/**
 * 市場時鐘 — 判斷「某根 K 線所屬的交易日是否已經收盤」
 * ============================================================
 *
 * 為什麼需要獨立一個模組：
 *   `analyzer.js` 的 `dataQuality.lastBarOpen` 原本只判斷
 *   「最後一根的時間戳是否落在今天（UTC）」。但註解寫的是
 *   「時間戳落在今天，**且已經是盤中**」—— 程式只實作了前半句。
 *
 *   這個缺陷在純美股樣本上幾乎看不出來：美股 16:00 ET 收盤，
 *   對應 20:00／21:00 UTC，而 UTC 換日要等到 24:00。所以
 *   「UTC 同日」與「盤中」在美股上高度重疊，錯誤被掩蓋。
 *   一旦納入港股（16:00 HKT = 08:00 UTC）、A 股（15:00 CST = 07:00 UTC）、
 *   歐股（17:30 CET = 16:30 UTC），收盤時刻全都早於 UTC 換日，
 *   於是**整個交易日連同收盤後的所有時間都會被判成「未收盤」**，
 *   這些市場的標的會全數被 G3 剔除。
 *
 * 為什麼不用 `scheduler.lastSettledCutoff()`：
 *   那個函式的語意是「最近一個已確定的**排程截止點**」——
 *   它刻意取兩個市場中較晚的收盤（美股 20:00 UTC）並回退到最近的
 *   週間日。那是給「今天該不該跑批次」用的日曆判斷，不是
 *   「這一根 K 線能不能用」的判斷。用它會讓港股在美股收盤前
 *   一律被判成未收盤，正是要修的錯。兩者用途不同，不能互換。
 *
 * 判準（三層，逐層降級）：
 *   L1 用 Yahoo meta 的 `gmtoffset` 把時間換到交易所當地時區，
 *      比較「這根 K 線的當地日」與「現在的當地日」：
 *        · 當地日 < 今天 → 已收盤（過去的交易日必然是完整的）
 *        · 當地日 > 今天 → 未收盤（時鐘異常，保守處理）
 *        · 同一當地日   → 進入 L2
 *   L2 同一當地日時，才需要知道「今天幾點收盤」。此時
 *      `currentTradingPeriod.regular.end` 一定對應這一天，
 *      可以直接用（它也會正確反映半日市，例如感恩節後 13:00 收）。
 *      取不到就退回當地 16:00。
 *   L3 完全沒有 meta（測試樁、上游缺欄位）→ 退回舊行為：
 *      最後一根不是 UTC 今天就算已收盤。這是保守方向：
 *      寧可把「其實已收盤」判成未收盤（少放行一檔），
 *      也不要把盤中資料當成收盤價用（會讓回測與實盤不一致）。
 */

/** 收盤後多久才算「定稿」。上游在收盤瞬間仍會改寫最後一根。 */
const SETTLE_MINUTES = 5;

/** 取不到交易所時區時的預設收盤時刻（當地時間，小時）。 */
const DEFAULT_CLOSE_HOUR = 16;

const MS_HOUR = 3600 * 1000;
const MS_DAY = 24 * MS_HOUR;

/**
 * 取得交易所相對 UTC 的位移（毫秒）。
 *
 * Yahoo 的 `gmtoffset` 單位是**秒**，且符號與 Date 一致
 * （美東 −18000 → −5 小時）。缺值時預設美東 −5，
 * 因為本專案的樣本池以美股為主。
 */
function offsetMsOf(meta) {
  const sec = Number(meta && meta.gmtoffset);
  if (Number.isFinite(sec)) return sec * 1000;
  return -5 * MS_HOUR;
}

/**
 * 取得「當地某個交易日」的收盤時刻（以當地毫秒表示，即 UTC 毫秒 + offset）。
 *
 * @param {number} localDayIndex 當地日的索引（floor(localMs / MS_DAY)）
 * @param {object} meta
 * @param {number} offsetMs
 */
function closeLocalMs(localDayIndex, meta, offsetMs) {
  const dayStart = localDayIndex * MS_DAY;
  const reg = meta && meta.currentTradingPeriod && meta.currentTradingPeriod.regular;
  if (reg && Number.isFinite(Number(reg.end))) {
    const regEndLocal = Number(reg.end) * 1000 + offsetMs;
    /* 只有當這個時段真的落在同一個當地日時才採用，避免拿到別天的時段 */
    if (Math.floor(regEndLocal / MS_DAY) === localDayIndex) return regEndLocal;
  }
  return dayStart + DEFAULT_CLOSE_HOUR * MS_HOUR;
}

/**
 * 判斷最後一根 K 線是否已經收盤。
 *
 * @param {number} barMs  該根 K 線的時間戳（毫秒）
 * @param {number} [nowMs] 現在時間（毫秒），測試可注入
 * @param {object} [meta]  Yahoo chart meta（需 gmtoffset，可選 currentTradingPeriod）
 * @returns {boolean|null} true = 已收盤；false = 仍在盤中／尚未定稿；null = 無法判斷
 */
function isBarSettled(barMs, nowMs, meta) {
  /*
   * 必須先擋 null／undefined，不能直接 Number()。
   * `Number(null) === 0` 且 `isFinite(0) === true`，於是「沒有時間戳」
   * 會被當成 1970-01-01，然後回一個看起來正常的 true（已收盤）。
   * 那會讓「資料缺失」靜默地變成「這根是舊的、可以用」，
   * 正是 G 系列最不能接受的方向。
   */
  if (barMs == null || barMs === '') return null;
  const bar = Number(barMs);
  if (!Number.isFinite(bar)) return null;
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();

  const hasOffset = meta && Number.isFinite(Number(meta.gmtoffset));
  if (!hasOffset) {
    /*
     * L3：沒有任何時區資訊 → 退回舊行為。
     * 這是本模組唯一保留舊語意的地方，且只在資料不足時發生。
     */
    const d = new Date(bar);
    const t = new Date(now);
    const sameUtcDay = d.getUTCFullYear() === t.getUTCFullYear()
      && d.getUTCMonth() === t.getUTCMonth()
      && d.getUTCDate() === t.getUTCDate();
    return !sameUtcDay;
  }

  /* L1：先比當地日 */
  const offsetMs = offsetMsOf(meta);
  const barLocal = bar + offsetMs;
  const nowLocal = now + offsetMs;
  const barDay = Math.floor(barLocal / MS_DAY);
  const nowDay = Math.floor(nowLocal / MS_DAY);

  if (barDay < nowDay) return true;
  if (barDay > nowDay) return false;

  /* L2：同一當地日 → 比對收盤時刻 */
  const close = closeLocalMs(barDay, meta, offsetMs);
  return nowLocal >= close + SETTLE_MINUTES * 60 * 1000;
}

/**
 * `dataQuality` 需要的兩個欄位。
 *
 * 為什麼回傳物件而不是單一布林：
 *   只回 `lastBarOpen` 的話，使用者看到「未收盤」無法判斷是
 *   「真的在盤中」還是「上游沒給時區所以保守判定」。兩者的後續
 *   處置不同（前者等收盤，後者要補資料源），必須能區分。
 *
 * @returns {{lastBarOpen: boolean|null, lastBarSettled: boolean|null, sessionCloseAt: string|null, clockSource: string}}
 */
function lastBarState(barMs, nowMs, meta) {
  const settled = isBarSettled(barMs, nowMs, meta);
  const hasOffset = meta && Number.isFinite(Number(meta.gmtoffset));
  let closeIso = null;
  if (hasOffset && Number.isFinite(Number(barMs))) {
    const offsetMs = offsetMsOf(meta);
    const barLocal = Number(barMs) + offsetMs;
    const barDay = Math.floor(barLocal / MS_DAY);
    closeIso = new Date(closeLocalMs(barDay, meta, offsetMs) - offsetMs).toISOString();
  }
  return {
    /* lastBarOpen 保留原語意（true = 尚未收盤，會被 G3 剔除） */
    lastBarOpen: settled == null ? null : !settled,
    lastBarSettled: settled,
    sessionCloseAt: closeIso,
    clockSource: hasOffset ? 'exchange-tz' : 'utc-fallback',
  };
}

module.exports = {
  isBarSettled,
  lastBarState,
  offsetMsOf,
  closeLocalMs,
  SETTLE_MINUTES,
  DEFAULT_CLOSE_HOUR,
};
