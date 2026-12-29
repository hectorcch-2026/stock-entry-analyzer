'use strict';

/**
 * 財報日曆與除息日事件模組（lib/earnings-calendar.js）
 * ============================================================
 *
 * 為個股提供「下次財報日倒數（交易日）」與「除息日」，讓風控層在
 * 財報前 5 個交易日內發出高風險否決（避免財報隔夜跳空擊穿停損）。
 *
 * 資料來源（依序嘗試，單點失敗靜默降級）：
 *   1. Yahoo Finance `quoteSummary?modules=calendarEvents`
 *      - 同時取得 earningsDate（單日或區間）與 exDividendDate
 *   2. SEC EDGAR `/submissions/CIK{cik}.json`（美股備援）
 *      - 依最近 10-Q / 10-K 申報週期（約 91 天）推算下次視窗
 *      - 明確標記 `estimated: true`，供風控層區分（估算值只列警示、不強制否決）
 */

const yahoo = require('./yahoo');
const { createTtlCache } = require('./ttl-cache');

const OK_TTL_MS = 6 * 60 * 60 * 1000;
const MISS_TTL_MS = 30 * 60 * 1000;
const cache = createTtlCache({ ttlMs: OK_TTL_MS, maxSize: 400 });

const DAY_MS = 24 * 60 * 60 * 1000;

/** 轉成 UTC 午夜時間戳（YYYY-MM-DD → ms） */
function parseIsoDayUtc(iso) {
  if (!iso || typeof iso !== 'string') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso.trim());
  if (!m) return null;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isFinite(ms) ? ms : null;
}

/** Date / ms → YYYY-MM-DD（UTC） */
function toIsoDayUtc(ms) {
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

/**
 * 計算兩個 UTC 日期之間的交易日差（不含週六日；不含聯邦假日）。
 *   - 同一天：0
 *   - 目標在未來：正整數
 *   - 目標在過去：負整數
 */
function countTradingDays(fromIso, toIso) {
  const a = parseIsoDayUtc(fromIso);
  const b = parseIsoDayUtc(toIso);
  if (a === null || b === null) return null;
  if (a === b) return 0;

  const sign = b > a ? 1 : -1;
  const start = Math.min(a, b);
  const end = Math.max(a, b);
  let count = 0;
  for (let t = start + DAY_MS; t <= end; t += DAY_MS) {
    const dow = new Date(t).getUTCDay();
    if (dow !== 0 && dow !== 6) count++;
  }
  return count * sign;
}

/**
 * 依下次財報日與當前時間產出標準化風險等級與摘要。
 * 純函式，便於離線單元測試。
 */
function classifyEarnings(nextDateIso, nowMs = Date.now(), opts = {}) {
  const todayIso = toIsoDayUtc(nowMs);
  const exDividendDate = opts.exDividendDate || null;
  const windowEnd = opts.windowEnd || null;
  const estimated = !!opts.estimated;
  const source = opts.source || null;

  if (!nextDateIso) {
    return {
      available: false,
      nextDate: null,
      windowEnd: null,
      daysUntil: null,
      tradingDaysUntil: null,
      risk: 'unknown',
      riskLabel: '未取得財報日',
      estimated: false,
      exDividendDate,
      source,
      note: opts.note || '無法取得下次財報日期',
    };
  }

  const targetMs = parseIsoDayUtc(nextDateIso);
  const todayMs = parseIsoDayUtc(todayIso);
  if (targetMs === null || todayMs === null) {
    return {
      available: false,
      nextDate: null,
      windowEnd: null,
      daysUntil: null,
      tradingDaysUntil: null,
      risk: 'unknown',
      riskLabel: '日期格式無效',
      estimated: false,
      exDividendDate,
      source,
      note: '財報日期格式無法解析',
    };
  }

  const daysUntil = Math.round((targetMs - todayMs) / DAY_MS);
  const tradingDaysUntil = countTradingDays(todayIso, nextDateIso);

  let risk = 'safe';
  let riskLabel = '財報安全期';
  let note = '';

  if (tradingDaysUntil < 0) {
    risk = 'past';
    riskLabel = '近期已公布';
    note = `最近一次財報日為 ${nextDateIso}（已過 ${Math.abs(daysUntil)} 天）`;
  } else if (tradingDaysUntil <= 5) {
    risk = 'imminent';
    riskLabel = estimated ? '預估逼近財報' : '財報逼近（高跳空風險）';
    note = (estimated ? '依 SEC 歷史申報週期推算，' : '')
      + `距下次財報（${nextDateIso}）僅剩 ${tradingDaysUntil} 個交易日`
      + (estimated ? '，請自行核對官方公告日' : '，財報隔夜跳空可能直接擊穿停損');
  } else if (tradingDaysUntil <= 15) {
    risk = 'soon';
    riskLabel = estimated ? '預估近三週財報' : '財報將近（注意部位）';
    note = (estimated ? '依 SEC 歷史申報週期推算，' : '')
      + `距下次財報（${nextDateIso}）約 ${tradingDaysUntil} 個交易日，建議控制持倉暴露`;
  } else {
    risk = 'safe';
    riskLabel = '財報安全期';
    note = `距下次財報（${nextDateIso}）尚有 ${tradingDaysUntil} 個交易日`
      + (estimated ? '（SEC 週期推算）' : '');
  }

  return {
    available: true,
    nextDate: nextDateIso,
    windowEnd: windowEnd && windowEnd !== nextDateIso ? windowEnd : null,
    daysUntil,
    tradingDaysUntil,
    risk,
    riskLabel,
    estimated,
    exDividendDate,
    source,
    note,
  };
}

/** 從 Yahoo quoteSummary 的 calendarEvents 解析財報日與除息日 */
function parseYahooCalendar(summary, nowMs = Date.now()) {
  const cal = summary && summary.calendarEvents;
  if (!cal || typeof cal !== 'object') return null;

  const extractIso = (obj) => {
    if (!obj) return null;
    if (typeof obj.fmt === 'string' && /^\d{4}-\d{2}-\d{2}/.test(obj.fmt)) return obj.fmt.slice(0, 10);
    if (typeof obj.raw === 'number' && Number.isFinite(obj.raw)) return toIsoDayUtc(obj.raw * 1000);
    return null;
  };

  const exDivIso = extractIso(cal.exDividendDate);
  const rawDates = (cal.earnings && Array.isArray(cal.earnings.earningsDate))
    ? cal.earnings.earningsDate.map(extractIso).filter(Boolean).sort()
    : [];

  if (!rawDates.length && !exDivIso) return null;

  const nextDate = rawDates[0] || null;
  const windowEnd = rawDates.length > 1 ? rawDates[rawDates.length - 1] : null;
  return classifyEarnings(nextDate, nowMs, {
    windowEnd,
    exDividendDate: exDivIso,
    estimated: false,
    source: 'yahoo',
    note: !nextDate && exDivIso ? `無財報日（除息日 ${exDivIso}）` : undefined,
  });
}

/**
 * 依 SEC 10-Q / 10-K 申報紀錄推算下一次財報視窗（備援）。
 * 只取最新一次季報/年報申報日，以 91 天為週期推進至 >= 今天。
 */
function estimateFromSecFilings(filings, nowMs = Date.now()) {
  if (!Array.isArray(filings) || !filings.length) return null;
  const periodic = filings
    .filter((f) => f && (f.form === '10-Q' || f.form === '10-K') && f.filedAt)
    .map((f) => ({ form: f.form, ms: parseIsoDayUtc(f.filedAt) }))
    .filter((f) => f.ms !== null)
    .sort((a, b) => b.ms - a.ms);

  if (!periodic.length) return null;

  const todayMs = parseIsoDayUtc(toIsoDayUtc(nowMs));
  // 若最新申報已超過 1 年，視為資料過舊不推估
  if (todayMs - periodic[0].ms > 380 * DAY_MS) return null;

  let nextMs = periodic[0].ms + 91 * DAY_MS;
  let guard = 0;
  while (nextMs < todayMs && guard < 4) {
    nextMs += 91 * DAY_MS;
    guard++;
  }
  const nextIso = toIsoDayUtc(nextMs);
  return classifyEarnings(nextIso, nowMs, {
    estimated: true,
    source: 'sec-cadence',
  });
}

/**
 * 取得個股下次財報日與除息日。
 * @param {string} symbol
 * @param {object} [opts] { force, nowMs, yahooClient, secClient }
 */
async function getUpcoming(symbol, opts = {}) {
  const sym = String(symbol || '').trim().toUpperCase();
  if (!sym || sym.startsWith('^')) {
    return classifyEarnings(null, opts.nowMs, { note: '指數無財報日曆' });
  }

  const key = `earn:${sym}`;
  if (!opts.force) {
    const hit = cache.get(key);
    if (hit) return hit;
  }

  const nowMs = opts.nowMs || Date.now();
  const yClient = opts.yahooClient || yahoo;
  let result = null;
  let exDivFallback = null;

  // 1) Yahoo Finance quoteSummary
  if (yClient && typeof yClient.quoteSummary === 'function') {
    try {
      const summary = await yClient.quoteSummary(sym, ['calendarEvents']);
      const parsed = parseYahooCalendar(summary, nowMs);
      if (parsed && parsed.available) {
        result = parsed;
      } else if (parsed && parsed.exDividendDate) {
        exDivFallback = parsed.exDividendDate;
      }
    } catch { /* 靜默轉入備援 */ }
  }

  // 2) 美股 SEC EDGAR 10-Q/10-K 申報週期備援
  if (!result && !/\.HK$/i.test(sym)) {
    try {
      const secClient = opts.secClient || require('./sec');
      if (secClient && typeof secClient.resolveCik === 'function' && typeof secClient.getRecentFilings === 'function') {
        const hit = await secClient.resolveCik(sym);
        if (hit && hit.ok && hit.cik) {
          const res = await secClient.getRecentFilings(hit.cik, 12);
          const list = Array.isArray(res) ? res : (res && res.ok && Array.isArray(res.filings) ? res.filings : []);
          const est = estimateFromSecFilings(list, nowMs);
          if (est && est.available) {
            if (exDivFallback && !est.exDividendDate) est.exDividendDate = exDivFallback;
            result = est;
          }
        }
      }
    } catch { /* 靜默降級 */ }
  }

  if (!result) {
    result = classifyEarnings(null, nowMs, {
      exDividendDate: exDivFallback,
      note: /\.HK$/i.test(sym) ? '港股暫無財報日曆來源' : '目前無法取得下次財報日期',
    });
  }

  cache.set(key, result, result.available ? OK_TTL_MS : MISS_TTL_MS);
  return result;
}

module.exports = {
  getUpcoming,
  classifyEarnings,
  countTradingDays,
  parseYahooCalendar,
  estimateFromSecFilings,
  _clearCache: () => cache.clear(),
};
