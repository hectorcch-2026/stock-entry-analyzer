'use strict';

/**
 * 技術指標基礎運算核心（Node CommonJS + 瀏覽器 UMD 共用）
 * ======================================================
 * 提供 sma / ema / emaSmaSeed / rsi / volumeMA / isoDate / isoDateUTC 的唯一定義，
 * 避免 lib/indicators、trend-core、peak-core、trough-core、pattern-core、
 * committee/chart 各自複製相同公式而產生漂移。
 *
 * 純 ES5 語法：可直接透過 <script src="/lib/math-core.js"> 在瀏覽器載入。
 */
/* eslint-disable no-var */
(function (root) {
  /** 簡單移動平均。資料不足處為 null。 */
  function sma(vals, p) {
    var n = vals ? vals.length : 0;
    var out = new Array(n).fill(null);
    if (!(p > 0)) return out;
    var sum = 0;
    for (var i = 0; i < n; i++) {
      var v = vals[i];
      sum += (v == null || !isFinite(v)) ? 0 : Number(v);
      if (i >= p) {
        var prev = vals[i - p];
        sum -= (prev == null || !isFinite(prev)) ? 0 : Number(prev);
      }
      if (i >= p - 1) out[i] = sum / p;
    }
    return out;
  }

  /**
   * 指數移動平均（種子 = 第一根有效值）。
   * 與 indicators / trend-core / peak-core / trough-core 同源。
   */
  function ema(vals, p) {
    var n = vals ? vals.length : 0;
    var out = new Array(n).fill(null);
    if (!(p > 0)) return out;
    var k = 2 / (p + 1);
    var prev = null;
    for (var i = 0; i < n; i++) {
      var v = vals[i];
      if (v == null || !isFinite(v)) { out[i] = prev; continue; }
      prev = prev == null ? v : v * k + prev * (1 - k);
      out[i] = prev;
    }
    return out;
  }

  /**
   * 指數移動平均（種子 = 前 p 根有效值的 SMA，前 p-1 根為 null）。
   * 供 pattern-core 的回踩均線測試使用。
   */
  function emaSmaSeed(vals, p) {
    var n = vals ? vals.length : 0;
    var out = new Array(n);
    var k = 2 / (p + 1);
    var seed = null;
    var sum = 0;
    var cnt = 0;
    for (var i = 0; i < n; i++) {
      var v = vals[i];
      if (v === null || v === undefined || !isFinite(v)) { out[i] = null; continue; }
      if (seed === null) {
        sum += v;
        cnt += 1;
        if (cnt >= p) { seed = sum / p; out[i] = seed; }
        else out[i] = null;
      } else {
        seed = v * k + seed * (1 - k);
        out[i] = seed;
      }
    }
    return out;
  }

  /** RSI（Wilder 平滑）。 */
  function rsi(vals, p) {
    p = p || 14;
    var n = vals ? vals.length : 0;
    var out = new Array(n).fill(null);
    if (n <= p) return out;
    var gain = 0, loss = 0;
    for (var i = 1; i <= p; i++) {
      var d0 = vals[i] - vals[i - 1];
      if (d0 >= 0) gain += d0; else loss -= d0;
    }
    var avgGain = gain / p, avgLoss = loss / p;
    out[p] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
    for (var j = p + 1; j < n; j++) {
      var d = vals[j] - vals[j - 1];
      var g = d > 0 ? d : 0, l = d < 0 ? -d : 0;
      avgGain = (avgGain * (p - 1) + g) / p;
      avgLoss = (avgLoss * (p - 1) + l) / p;
      out[j] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
    }
    return out;
  }

  /** 成交量移動平均（支援數字陣列或 K 線物件陣列）。 */
  function volumeMA(input, p) {
    p = p || 20;
    var vols = input.map(function (item) {
      var v = (item && typeof item === 'object') ? item.v : item;
      return (v != null && isFinite(v)) ? Number(v) : 0;
    });
    return sma(vols, p);
  }

  /** 固定格式日期（YYYY-MM-DD，本機時區，供 trend-core / peak-core 使用） */
  function isoDate(t) {
    var dt = new Date(t);
    if (isNaN(dt.getTime())) return '';
    var mm = dt.getMonth() + 1, dd = dt.getDate();
    return dt.getFullYear() + '-' + (mm < 10 ? '0' : '') + mm + '-' + (dd < 10 ? '0' : '') + dd;
  }

  /** 固定格式日期（YYYY-MM-DD，UTC，供 trough-core 使用） */
  function isoDateUTC(t) {
    var d = new Date(t);
    if (isNaN(d.getTime())) return '';
    var m = d.getUTCMonth() + 1;
    var x = d.getUTCDate();
    return d.getUTCFullYear() + '-' + (m < 10 ? '0' : '') + m + '-' + (x < 10 ? '0' : '') + x;
  }

  var api = {
    sma: sma,
    ema: ema,
    emaSmaSeed: emaSmaSeed,
    rsi: rsi,
    volumeMA: volumeMA,
    isoDate: isoDate,
    isoDateUTC: isoDateUTC,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.MathCore = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
