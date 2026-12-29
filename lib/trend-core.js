'use strict';

/**
 * 趨勢信號核心 — 前端與回測的唯一定義
 * ======================================
 *
 * 為什麼要抽成獨立模組而不是「前端一份、回測一份」：
 *   回測的結論只對「被回測的那一份程式」有效。
 *   如果回測腳本自己複製一份 EMA/RSI 與交叉判斷，那麼前端改了參數、
 *   改了門檻、甚至只是修了一個 off-by-one，回測報告就變成在描述
 *   一個已經不存在的版本——而報告上還印著準確率 68%。
 *   那種錯誤沒有任何機制會發現它。
 *
 *   所以：**前端載入 web/trend-core.js（瀏覽器 script），回測 require
 *   這支（CommonJS）**，兩者共用同一份原始碼。前端那份是這支的
 *   逐字複本，由 `tests/trend-core-parity.cjs` 斷言兩者一致——
 *   一旦有人只改一邊，測試會紅。
 *
 * ── 這支模組不做的事 ─────────────────────────────────────
 *   · 不讀 DOM、不碰 canvas、不知道顏色（顏色留在前端）
 *   · 不發網路請求（資料由呼叫端給）
 *   · 不做參數最佳化（參數由呼叫端給，回測照原樣跑）
 *
 * 純 ES5 語法：前端是零依賴 ES5 IIFE，這支必須能直接被瀏覽器載入。
 */

/* eslint-disable no-var */

/**
 * 預設參數。
 *
 * 這些數字是「策略假設」，不是實作細節。回測時可以覆寫，
 * 但**預設值就是前端實際在用的值**——這是回測可信的前提。
 */
var TREND_DEFAULTS = {
  emaFast: 12,
  emaSlow: 26,
  maLong: 50,
  rsiPeriod: 14,
  volPeriod: 20,
  rsiUpLevel: 50,
  volMultiplier: 1,
  cooldownBars: 5,
  /**
   * 標記與 K 線高低點的距離（比例）。0.02 = 2%。
   *
   * 這個參數**必須**在這裡定義。第一版漏了它，於是
   * `lowI * (1 - undefined)` 得到 `NaN`，而 `markerPrice: NaN`
   * 在 JSON 序列化時會變成 `null` —— 前端畫的時候 yOf(null) 得到
   * NaN，標記全部消失。圖上看起來只是「沒有信號」，
   * 完全不會有人想到是參數漏了一個。
   * 回測第一次跑就抓到這個 bug，這正是「先回測再上線」的價值。
   */
  markerOffsetPct: 0.02,
};

/* ==================== 指標（共用 lib/math-core.js） ==================== */

var _MC = (typeof module !== 'undefined' && module.exports && typeof require === 'function')
  ? require('./math-core')
  : (typeof globalThis !== 'undefined' && globalThis.MathCore) || (typeof window !== 'undefined' && window.MathCore);

function sma(vals, p) { return _MC.sma(vals, p); }
function ema(vals, p) { return _MC.ema(vals, p); }
function rsi(vals, p) { return _MC.rsi(vals, p); }
function volumeMA(bars, p) { return _MC.volumeMA(bars, p); }
function isoDate(t) { return _MC.isoDate(t); }

/* ==================== 信號計算 ==================== */

/**
 * 在完整序列上計算三條指標線與全部趨勢信號。
 *
 * @param {Array} full  完整日線序列（由舊到新），每筆 {t,o,h,l,c,v}
 * @param {object} [cfg] 參數覆寫（預設 = TREND_DEFAULTS，即前端實際在用的值）
 * @returns {{
 *   ok: boolean, note: string,
 *   emaFast: Array|null, emaSlow: Array|null, maLong: Array|null,
 *   rsiArr: Array|null, volArr: Array|null,
 *   signals: Array<{idx:number,t:number,date:string,type:'UP'|'DOWN',markerPrice:number,triggerReason:string}>
 * }}
 *
 * 為什麼一定在完整序列上算（而不是可見區間）：
 *   EMA 是遞推的，起點不同結果就不同。若只對「目前看得到的 60 根」算，
 *   放大到最後 60 根時 EMA12 會從那 60 根的第一根重新起算，
 *   於是同一根 K 線的 EMA 值在縮放前後不一樣、信號也會忽有忽無。
 */
function computeTrend(full, cfg) {
  var C = {};
  var k;
  for (k in TREND_DEFAULTS) if (Object.prototype.hasOwnProperty.call(TREND_DEFAULTS, k)) C[k] = TREND_DEFAULTS[k];
  if (cfg) for (k in cfg) if (Object.prototype.hasOwnProperty.call(cfg, k)) C[k] = cfg[k];

  var empty = {
    ok: false, note: '', emaFast: null, emaSlow: null, maLong: null,
    rsiArr: null, volArr: null, signals: [], cfg: C,
  };
  if (!full || !full.length) { empty.note = '序列為空'; return empty; }

  var closes = full.map(function (b) {
    var c = b && b.c;
    return (c != null && isFinite(c)) ? c : null;
  });

  var valid = 0;
  for (var q = 0; q < closes.length; q++) if (closes[q] != null) valid++;

  /**
   * 最低需求：MA50 需要 50 根才有第一個值，且要前一根才能判斷交叉。
   * 不足就明確標示，而不是畫出一條半截的線讓使用者以為那就是全部。
   */
  var need = C.maLong + 2;
  if (valid < need) {
    empty.note = '資料不足（有效 ' + valid + ' 根，趨勢信號至少需 ' + need + ' 根）';
    return empty;
  }

  var clean = closes.map(function (v) { return v == null ? 0 : v; });

  var emaFast = ema(closes, C.emaFast);
  var emaSlow = ema(closes, C.emaSlow);
  var maLong = sma(clean, C.maLong);
  var rsiArr = rsi(clean, C.rsiPeriod);
  var volArr = volumeMA(full, C.volPeriod);

  var signals = [];
  /**
   * 冷卻期狀態：分方向各自記錄上次觸發的索引。
   *
   * 為什麼分方向：需求寫「同一方向信號觸發後，至少間隔 N 個交易日」。
   * 若用單一 lastIdx 共用，一組黃金交叉之後若馬上出現死亡交叉，
   * 空頭信號會被多頭信號的冷卻期吃掉——那正好是「轉折」最該被標出來的位置。
   */
  var lastIdx = { UP: -Infinity, DOWN: -Infinity };

  for (var i = 1; i < full.length; i++) {
    var f0 = emaFast[i - 1], s0 = emaSlow[i - 1];
    var f1 = emaFast[i], s1 = emaSlow[i];
    // 前一根或當根缺值 → 無法判斷交叉（不是「沒有信號」，是「不能判斷」）
    if (f0 == null || s0 == null || f1 == null || s1 == null) continue;
    if (closes[i] == null) continue;

    var crossUp = f0 <= s0 && f1 > s1;
    var crossDown = f0 >= s0 && f1 < s1;
    if (!crossUp && !crossDown) continue;

    var bar = full[i];
    var volMA_i = volArr[i];
    var volNow = (bar && bar.v != null && isFinite(bar.v)) ? bar.v : 0;
    var rsiNow = rsiArr[i];

    var type, reason, markerPrice;

    if (crossUp) {
      // 條件二：RSI(14) > 50；條件三：量 > 20 日均量 × 倍數
      if (rsiNow == null || !(rsiNow > C.rsiUpLevel)) continue;
      if (volMA_i == null || !(volNow > volMA_i * C.volMultiplier)) continue;
      type = 'UP';
      var volRatio = volMA_i > 0 ? volNow / volMA_i : 0;
      reason = 'EMA' + C.emaFast + ' 黃金交叉 EMA' + C.emaSlow
        + ' + RSI ' + rsiNow.toFixed(1) + ' > ' + C.rsiUpLevel
        + ' + 量能 ' + volRatio.toFixed(1) + ' 倍均量';
      /**
       * 標在最低價「下方」2%。
       *
       * 用 low 而不是 close：箭頭要指向「這根 K 線的轉折位置」，
       * 而 K 線的最低點就是這根 K 線在地板上的位置。
       * 用 close 會讓箭頭插進實體裡，看起來像畫錯。
       */
      var lowI = (bar.l != null && isFinite(bar.l)) ? bar.l : closes[i];
      markerPrice = lowI * (1 - C.markerOffsetPct);
    } else {
      // 條件二：當日收盤 < MA50
      if (maLong[i] == null || !(closes[i] < maLong[i])) continue;
      type = 'DOWN';
      reason = 'EMA' + C.emaFast + ' 死亡交叉 EMA' + C.emaSlow
        + ' + 收盤 ' + closes[i].toFixed(2) + ' 低於 MA' + C.maLong;
      var highI = (bar.h != null && isFinite(bar.h)) ? bar.h : closes[i];
      markerPrice = highI * (1 + C.markerOffsetPct);
    }

    // 冷卻期：同方向至少間隔 N 個交易日（含剛好 N）
    if (i - lastIdx[type] < C.cooldownBars) continue;
    lastIdx[type] = i;

    signals.push({
      idx: i,
      t: bar.t,
      date: isoDate(bar.t),
      type: type,
      markerPrice: markerPrice,
      triggerReason: reason,
    });
  }

  return {
    ok: true,
    note: '',
    emaFast: emaFast,
    emaSlow: emaSlow,
    maLong: maLong,
    rsiArr: rsiArr,
    volArr: volArr,
    signals: signals,
    cfg: C,
  };
}

/* ==================== 匯出 ==================== */

var TREND_CORE = {
  TREND_DEFAULTS: TREND_DEFAULTS,
  sma: sma,
  ema: ema,
  rsi: rsi,
  volumeMA: volumeMA,
  isoDate: isoDate,
  computeTrend: computeTrend,
};

if (typeof module !== 'undefined' && module.exports) module.exports = TREND_CORE;
if (typeof window !== 'undefined') window.TrendCore = TREND_CORE;
