'use strict';

/**
 * 大盤股指共用行情抓取與快取層（lib/index-confluence + lib/cross-market 共用）
 * =========================================================================
 * 兩個模組原本各自抓取同一組五大資產（^VIX / ES=F / NQ=F / YM=F / ^SOX），
 * 改由本模組集中透過 WeakMap<datasource, TtlCache> 共用 bar 快取：
 *   · 正式環境共用同一個 datasource 單例 → /api/index-confluence、/api/pulse、
 *     /api/confluence/ohlc 共用同一份上游 K 線快取，避免重複請求 Yahoo Finance。
 *   · 單元測試傳入各自的 mock datasource → 自動隔離，不互相污染。
 */

const { createTtlCache } = require('./ttl-cache');

const DEFAULT_TTL_MS = 10 * 60 * 1000;
const cachesByDs = new WeakMap();
const allCaches = new Set();

function cacheFor(ds) {
  let c = cachesByDs.get(ds);
  if (!c) {
    c = createTtlCache({ ttlMs: DEFAULT_TTL_MS, maxSize: 40 });
    cachesByDs.set(ds, c);
    allCaches.add(c);
  }
  return c;
}

function dayKeyNow() {
  return new Date().toISOString().slice(0, 10);
}

/**
 * 抓取並快取單一指數標的的復權 K 線。
 *
 * @param {object} ds        lib/datasource 或 mock
 * @param {string} symbol    標的代碼（如 ES=F、^VIX、^SOX）
 * @param {string} range     區間（如 '1y'、'1mo'）
 * @param {string} interval  週期（如 '1d'、'1h'）
 * @param {object} [opts]    { refresh?: boolean, ttlMs?: number }
 */
async function fetchIndexBars(ds, symbol, range, interval, opts) {
  const o = opts || {};
  const cache = cacheFor(ds);
  const key = `${dayKeyNow()}|${symbol}|${range}|${interval}`;
  if (!o.refresh) {
    const hit = cache.getOrNull(key);
    if (hit) return hit;
  }
  const res = await ds.chartWithAdj(symbol, range, interval);
  const candles = (res && Array.isArray(res.candles)) ? res.candles : [];
  if (candles.length) {
    cache.set(key, res, o.ttlMs || DEFAULT_TTL_MS);
  }
  return res;
}

function clearCache() {
  for (const c of allCaches) c.clear();
}

module.exports = { fetchIndexBars, clearCache, dayKeyNow, DEFAULT_TTL_MS };
