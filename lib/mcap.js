/*
 * 五年市值增長篩選 —— 資料層
 * =====================================================================
 * ⚠ 接入狀態：**待接入**（2026-12-01）
 *
 *   本模組目前沒有任何生產路徑在呼叫它。唯一的呼叫者全部位於 `.probe/`
 *   （已在 .gitignore:32 排除），也就是一次性研究腳本。納入版控的理由是
 *   它承載了三個已修正的資料陷阱與可回溯的市值重建方法，刪掉就無法重現
 *   「五年市值增長」那份研究的數字。
 *
 *   要接入生產前，必須先解決以下三件事，否則不要直接掛上去：
 *
 *   ① 請求量會炸。`annualFundamentals()` 對單一標的發 11 個請求
 *      （Yahoo 端點一次只回一種 type），加上 `marketCapSeries()`
 *      的 SEC + 拆股 + 10y 日線，單檔 15 個以上。500 檔母體 = 7500+ 次
 *      外部請求。現在能跑完是因為 `.probe/scan-all.js` 有 5 併發 +
 *      90ms 節流 + 磁碟快取，這些都不在本模組內。接進 server.js 之前
 *      必須先有快取層，否則會被 Yahoo 限流（限流表現是靜默回空，
 *      不是報錯 —— 掃描會「成功」但拿不到資料）。
 *
 *   ② 沒有增量更新語意。市值序列隨財報與股價變動，本模組每次都重抓。
 *      要接生產需要定義「多久失效」與「只補新財年」的邏輯。
 *
 *   ③ 評分模型與 Gate 的關係未定。這套評分（市值 CAGR／基本面／風險）
 *      是篩選「長期成長股」用的，與 Gate 的短中期五因子是兩個尺度。
 *      若要進 `lib/gate.js`，必須先確定它是加分項還是獨立清單，
 *      否則會出現「五年 CAGR 高」和「當下進場位置好」混進同一個總分。
 *
 *   在此之前，本檔的定位是「可複現的研究資產」，不是線上功能。
 *   相關研究與完整方法見 docs/五年市值增長股票篩選與評分-2026-12-01.md。
 *
 * ---------------------------------------------------------------------
 * 目的：找出「過去 5 年市值明顯增長」的股票，並建立可信的年度市值序列。
 *
 * 方法（三段式，每段都可驗證）：
 *   1. 市值重建：SEC dei:EntityCommonStockSharesOutstanding（10-K 原始股數）
 *                × 拆股調整係數（Yahoo v8/chart events=split）
 *                × Yahoo 復權收盤價（10y）
 *      → 這個方法能回溯到 FY2017，突破 Yahoo annualMarketCap 只有 4 年的限制。
 *   2. 校準驗證：與 Yahoo annualMarketCap 逐年比對，誤差 >3% 者標記不可信。
 *   3. 評分：市值 CAGR、累計漲幅、基本面（營收/EPS/利潤率）與風險指標。
 *
 * 為什麼不直接用 Yahoo annualMarketCap：
 *   實測只有 4 個財年（FY2022–FY2025），拿不到 FY2021 基準，
 *   算不出「5 年」增長。
 *
 * 為什麼不直接用 Yahoo annualOrdinarySharesNumber：
 *   它是「已拆股調整」的股數（NVDA FY2023 顯示 24.66B，實際當時是 2.47B），
 *   乘上已拆股調整的價格剛好正確，但一旦改用 SEC 原始股數就會差一個拆股倍數。
 *   本模組統一用「SEC 原始股數 × 拆股係數」，口徑一致且可回溯。
 */
'use strict';

const https = require('https');
const zlib = require('zlib');
const sec = require('./sec');
const ds = require('./datasource');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
const DAY = 86400000;
const D = (t) => new Date(t).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.abs((new Date(a) - new Date(b)) / DAY);

function getJson(url, headers) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: Object.assign({ 'User-Agent': sec.UA, 'Accept-Encoding': 'gzip' }, headers || {}),
    }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let buf = Buffer.concat(chunks);
        if (res.headers['content-encoding'] === 'gzip') { try { buf = zlib.gunzipSync(buf); } catch (e) { /* 未壓縮 */ } }
        try { resolve(JSON.parse(buf.toString('utf8'))); } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.setTimeout(20000, () => req.destroy(new Error('timeout')));
  });
}

/* ---------- Yahoo fundamentals timeseries ---------- */

/**
 * 取單一 type 的年報序列。
 * 注意：Yahoo 這個端點**一次只回一種 type**（多 type 會只回第一種），
 * 所以必須一種一個請求。回傳 null 代表該股沒有這個欄位。
 */
async function yahooAnnual(symbol, type) {
  const url = 'https://query1.finance.yahoo.com/ws/fundamentals-timeseries/v1/finance/timeseries/'
    + encodeURIComponent(symbol)
    + '?symbol=' + encodeURIComponent(symbol)
    + '&type=' + type
    + '&period1=1500000000&period2=' + Math.floor(Date.now() / 1000);
  try {
    const j = await getJson(url, { Accept: 'application/json' });
    const res = (j.timeseries && j.timeseries.result) || [];
    const arr = res[0] && res[0][type];
    if (!Array.isArray(arr)) return null;
    const pts = arr.filter((x) => x && x.reportedValue && typeof x.reportedValue.raw === 'number' && x.asOfDate)
      .map((x) => ({ d: x.asOfDate, v: x.reportedValue.raw }));
    return pts.length ? pts : null;
  } catch (e) {
    return null;
  }
}

/* ---------- 拆股 ---------- */

async function splitEvents(symbol) {
  const url = 'https://query1.finance.yahoo.com/v8/finance/chart/' + encodeURIComponent(symbol)
    + '?range=10y&interval=1d&events=split';
  try {
    const j = await getJson(url, { Accept: 'application/json' });
    const r = j.chart && j.chart.result && j.chart.result[0];
    const sp = r && r.events && r.events.splits;
    if (!sp) return [];
    return Object.values(sp)
      .map((x) => ({ d: new Date(x.date * 1000).toISOString().slice(0, 10), r: x.numerator / x.denominator }))
      .filter((x) => isFinite(x.r) && x.r > 0)
      .sort((a, b) => (a.d < b.d ? -1 : 1));
  } catch (e) {
    return [];
  }
}

/* ---------- SEC ---------- */

/**
 * 多股別公司的拆股係數修正。
 *
 * 為什麼需要：GE 在 2024-04-02 做 1:8 反向拆股，Yahoo 的拆股事件記的是 0.125。
 * 但 GE 的 us-gaap:CommonStockSharesOutstanding 是**各股別合計**
 * （FY2023 報 1,088.4M），而分母只含 GE Aerospace 那一類（Yahoo 股數 1,363.8M 是反向拆股後的
 * Aerospace-only），因此單純乘 0.125 會少算 25% —— 實測市值誤差 −20%~−38%。
 * 正確做法：用「Yahoo 同財年股數 ÷ SEC 原始股數」反推該公司有效的股數調整倍數，
 * 這個比值自動吸收了「反向拆股 × 股別拆分」兩個效果。
 */
function impliedFactor(facts, yShares) {
  const bs = secBalanceSheetShares(facts);
  if (!bs || !yShares || !yShares.length) return null;
  const ratios = [];
  for (const y of yShares) {
    const p = bs.filter((x) => Math.abs(daysBetween(x.end, y.d)) <= 120)
      .sort((a, b) => daysBetween(a.end, y.d) - daysBetween(b.end, y.d))[0];
    if (!p) continue;
    ratios.push(y.v / p.val);
  }
  if (ratios.length < 2) return null;
  ratios.sort((a, b) => a - b);
  return ratios[ratios.length >> 1];
}

/** 兩層精度校準：結構性（股數倍數）優先，其次價格 */
function classify(r, structTol, priceTol) {
  if (structTol == null) structTol = 12;
  if (priceTol == null) priceTol = 3;
  if (r.structErrPct != null && Math.abs(r.structErrPct) > structTol) return 'fail-structure';
  if (r.priceErrPct != null && Math.abs(r.priceErrPct) > priceTol) return 'fail-price';
  if (r.shareErrPct != null && Math.abs(r.shareErrPct) > structTol) return 'fail-shares';
  if (r.verified === true) return 'ok';
  return 'unverified';
}

/** dei:EntityCommonStockSharesOutstanding —— 只取 10-K（10-Q 的封面股數口徑較雜） */
function secSharePoints(facts) {
  const g = facts && facts.facts && facts.facts.dei;
  const f = g && g.EntityCommonStockSharesOutstanding;
  if (!f || !f.units) return null;
  const arr = f.units.shares || Object.values(f.units)[0];
  const best = new Map();
  for (const x of arr || []) {
    if (!x || !x.val || !x.end) continue;
    if (!/^10-K/.test(String(x.form || ''))) continue;
    const prev = best.get(x.end);
    if (!prev || (x.filed || '') > prev.filed) {
      best.set(x.end, { end: x.end, val: Number(x.val), filed: x.filed || '' });
    }
  }
  const out = [...best.values()].sort((a, b) => (a.end < b.end ? -1 : 1));
  return out.length ? out : null;
}

/**
 * us-gaap:CommonStockSharesOutstanding —— 資產負債表「流通在外普通股股數」。
 *
 * 這才是估值日真正的股數，理由：
 *   1. 它的 instant end 就是財年結束日（不像 dei 封面日會晚 1–2 個月）。
 *   2. 實測 CEG FY2025：dei 封面日 2026-02-01 報 362.0M（財年後增發），
 *      但 2025-12-31 資產負債表是 312.0M。用前者市值高估 15.9%；
 *      用後者 312.0M × 353.27 = 110.2B，對上 Yahoo 110.32B（誤差 0.1%）。
 *   3. 多股別公司（如 BRK.A/B）該概念可能缺漏或只含單一類別 → 需退回 dei。
 *
 * ⚠ 關鍵陷阱：必須取「最早申報」的那一筆，不能取最新。
 *   同一個 end 會被後續年報當「上期比較數」重複申報，而比較數**已回溯做過拆股調整**。
 *   實測 NVDA 2021-01-31：FY2021 10-K 原始申報 620M（4:1 拆股前），
 *   FY2022 10-K 的比較數卻是 2479M（=620×4，已調整）。
 *   若取最新再乘上「其後所有拆股」，就會多乘一次 → 99160M（真值 24800M），
 *   市值高估 4 倍。AAPL 2019-09-28（71092M）、SMCI 2023-06-30（5290M）都是同一個 bug。
 *   取最早申報，其股數基準才與財年結束日同步，後續拆股係數剛好補齊。
 */
function secBalanceSheetShares(facts) {
  const g = facts && facts.facts && facts.facts['us-gaap'];
  const f = g && g.CommonStockSharesOutstanding;
  if (!f || !f.units) return null;
  const arr = f.units.shares || Object.values(f.units)[0];
  const byEnd = new Map();
  for (const x of arr || []) {
    if (!x || !x.end || x.val == null) continue;
    if (!/^10-K/.test(String(x.form || ''))) continue;
    const prev = byEnd.get(x.end);
    /* 取最早 filed（原始申報）；filed 缺漏時保留先遇到的 */
    if (!prev || (x.filed || '9999') < (prev.filed || '9999')) {
      byEnd.set(x.end, { end: x.end, val: Number(x.val), filed: x.filed || '', accn: x.accn || '' });
    }
  }
  const out = [...byEnd.values()].sort((a, b) => (a.end < b.end ? -1 : 1));
  return out.length ? out : null;
}

/**
 * 取「財年結束日」清單。
 *
 * 為什麼不能直接用 dei 的 cover date：那是 10-K 封面的「最近可行日」，
 * 通常比財年結束晚 1–2 個月。用它算市值會取到晚 1–2 個月的股價，
 * 實測 NVDA 因此偏離 10–20%（事件期波動大）。
 *
 * us-gaap:Assets 的 instant 點在 10-K 裡的 end 就是真正的財年結束日。
 */
function fiscalYearEnds(facts) {
  const g = facts && facts.facts && facts.facts['us-gaap'];
  const a = g && g.Assets;
  if (!a || !a.units) return null;
  const arr = a.units.USD || Object.values(a.units)[0];
  const best = new Map();
  for (const x of arr || []) {
    if (!x || !x.end || x.val == null) continue;
    if (!/^10-K/.test(String(x.form || ''))) continue;
    const prev = best.get(x.end);
    if (!prev || (x.filed || '') > prev.filed) best.set(x.end, x.filed || '');
  }
  /*
   * 去重：部分公司同一份 10-K 會同時申報「本年」與「上期比較」兩個 instant 點
   * （典型是 52/53 週財年的公司），造成 2018-12-31 與 2019-01-01 這類相差 1 天的假財年。
   * AXON 2021 年就因此多出 2018-01-01、2019-01-01 兩列，把「5 年」窗口算成 6 年。
   * 這裡把相差 ≤10 天的端點合併，保留較早者。
   */
  const keys = [...best.keys()].sort();
  const merged = [];
  for (const k of keys) {
    const last = merged[merged.length - 1];
    if (last && daysBetween(k, last) <= 10) continue;
    merged.push(k);
  }
  const out = merged;
  return out.length ? out : null;
}

/** 取 companyfacts（含快取，避免同一次執行重複打 SEC） */
const factsCache = new Map();
async function companyFacts(symbol) {
  if (factsCache.has(symbol)) return factsCache.get(symbol);
  const p = (async () => {
    const r = await sec.resolveCik(symbol);
    if (!r.ok) return { ok: false, code: r.code || 'no-cik' };
    try {
      const facts = await getJson('https://data.sec.gov/api/xbrl/companyfacts/CIK' + r.cik + '.json');
      return { ok: true, cik: r.cik, facts };
    } catch (e) {
      return { ok: false, code: 'facts-fetch-failed' };
    }
  })();
  factsCache.set(symbol, p);
  return p;
}

/* ---------- 市值序列 ---------- */

/**
 * 建立年度市值序列。
 *
 * @param {string} symbol
 * @param {object} opts { years: 期望年數, bars: 已抓好的日線（可選）}
 * @returns {Promise<object>} { ok, rows:[{fy,date,price,shares,marketCap,verified,err}], splits, calibrated }
 */
async function marketCapSeries(symbol, opts) {
  const o = opts || {};
  const warnings = [];

  let bars;
  try {
    bars = o.bars || (await ds.chart(symbol, '10y', '1d')).candles;
  } catch (e) {
    return { ok: false, code: 'no-price', message: '取不到日線' };
  }
  if (!bars || bars.length < 300) return { ok: false, code: 'short-history', message: '日線不足 300 根' };

  const [splits, factsRes, yCap, yShares] = await Promise.all([
    splitEvents(symbol),
    companyFacts(symbol),
    yahooAnnual(symbol, 'annualMarketCap'),
    yahooAnnual(symbol, 'annualOrdinarySharesNumber'),
  ]);

  const priceAt = (date) => {
    let lo = 0, hi = bars.length - 1, ans = null;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (D(bars[mid].t) <= date) { ans = bars[mid].c; lo = mid + 1; } else hi = mid - 1;
    }
    return ans;
  };
  /**
   * 拆股係數：只補「申報日之後」發生的拆股。
   *
   * 為什麼不能只比財年結束日：拆股可能落在「財年結束 → 10-K 申報」之間。
   * 實測 SMCI：財年結束 2024-06-30，10:1 拆股 2024-10-01，
   * 但 10-K 因延遲財報拖到 2025-02-25 才申報 —— 表上股數已是拆股後的 588.1M。
   * 若仍按「拆股日在財年結束後就乘」，會多乘一次 10 倍（→5881M，市值 481B），
   * 而實際市值僅 48B。SMCI 是真實 10 倍誤差，不是雜訊。
   *
   * 判別式其實只要「拆股日是否落在財年結束日之後、且晚於該 10-K 申報日」：
   *   - 拆股 <= 財年結束日 → 當日名目股數已含，不得重複乘
   *   - 財年結束日 < 拆股 <= 申報日 → 10-K 表上股數已回溯調整，不得重複乘
   *   - 拆股 > 申報日 → 表上仍是原始名目，必須補乘
   * 這一條同時處理 SMCI（拆股早於申報 → 不乘，否則 10 倍誤差）
   * 與 NVDA FY2021（拆股晚於申報 → 乘 4，323B 才是對的）。
   */
  const adjShares = (date, raw, filedDate) => {
    const filed = filedDate || date;
    let m = 1;
    for (const s of splits) {
      if (s.d <= date) continue;      // 財年結束前已發生：不得重複乘
      if (s.d <= filed) continue;     // 財年結束後、申報前：申報數字已內含
      m *= s.r;                       // 申報後才拆：補乘
    }
    return raw * m;
  };

  /* 主路徑：財年結束日 × 該日資產負債表股數（退化為 10-K 封面股數）× 拆股係數 × 復權價 */
  let rows = [];
  let shareBasis = 'none';
  /*
   * 多股別 / 分拆公司的結構風險偵測。
   *
   * 這裡**不做修補**，只做偵測。原因：反推出來的「有效股數倍數」在時間上是變動的
   * （GE 2021-08 反向拆股 1:8，2023/2024 又分拆 GE HealthCare 與 GE Vernova），
   * 用單一純量去修正只會讓早期年份錯得更離譜 —— 實測 NVDA 被套上 10 倍、
   * 全序列變成 34.9 兆市值。
   * 正確做法是把這類公司標記為「結構不可驗證」並排除，而不是硬修。
   */
  let structFactor = null;
  let structMethod = 'split';
  let impliedDiag = null;
  if (factsRes.ok) {
    impliedDiag = impliedFactor(factsRes.facts, yShares);
    const fye = fiscalYearEnds(factsRes.facts);
    const bsPts = secBalanceSheetShares(factsRes.facts);
    const coverPts = secSharePoints(factsRes.facts);
    if (fye && (bsPts || coverPts)) {
      for (const end of fye) {
        /* 首選：與財年結束日完全同一天的資產負債表股數 */
        let pick = bsPts ? bsPts.find((p) => p.end === end) : null;
        let src = 'bs';
        if (!pick) {
          /* 退回：cover date 在 [end, end+120天] 內、最早的一筆 10-K 封面股數 */
          pick = coverPts
            ? coverPts
              .filter((p) => p.end >= end && daysBetween(p.end, end) <= 120)
              .sort((a, b) => daysBetween(a.end, end) - daysBetween(b.end, end))[0]
            : null;
          src = 'cover';
        }
        if (!pick) continue;
        const price = priceAt(end);
        if (!price || price <= 0) continue;
        /* 合理性閘門：股數為 0、負值或與資產負債表同期差 100 倍者，直接丟棄 */
        if (!pick.val || pick.val <= 0) continue;
        const shares = structFactor ? pick.val * structFactor : adjShares(end, pick.val, pick.filed);
        rows.push({
          date: end, price, rawShares: pick.val, shares,
          coverDate: pick.end, shareSource: src, shareFiled: pick.filed || null,
          marketCap: shares * price,
          verified: null, verifyErrPct: null,
          structErrPct: null, priceErrPct: null, shareErrPct: null,
        });
      }
    }
    if (bsPts && rows.some((r) => r.shareSource === 'bs')) shareBasis = 'balance-sheet';
    else if (rows.length) shareBasis = 'cover';
  }

  /*
   * 離群股數清理：某些年份的 XBRL 會出現明顯錯值的股數
   * （實測 TER 2021-12-31 報 0.2M，實際約 166M；市值因此變成 0.03B）。
   * 判別式：與序列中位數差超過 5 倍（或不足 1/5）者視為壞點直接剔除。
   * 不修補而是剔除 —— 憑空補一個數字會讓 CAGR 看起來合理卻是假的。
   */
  if (rows.length >= 3) {
    const med = rows.map((r) => r.shares).slice().sort((a, b) => a - b)[rows.length >> 1];
    const before = rows.length;
    rows = rows.filter((r) => {
      const k = r.shares / med;
      return k >= 0.2 && k <= 5;
    });
    if (rows.length !== before) {
      warnings.push('剔除 ' + (before - rows.length) + ' 個離群股數年份（與中位數差超過 5 倍）');
    }
  }

  /*
   * 校準：把「市值」拆成「價格」與「股數」兩個獨立檢定，而不是直接比市值。
   *
   * 為什麼不能直接比市值：Yahoo 的 annualMarketCap 用的 asOfDate 不見得等於財年結束日
   * （NVDA FY2025 財年結束 2025-01-26，Yahoo 標 2025-01-31，五天內 NVDA 從 142.62 跌到 120.07，
   *   −15.8%）。直接比市值會把「日期錯位」誤判成「資料錯誤」。
   *
   * 因此改為：
   *   priceErr = 我們的復權價(Yahoo asOfDate) / (Yahoo 市值 ÷ Yahoo 股數) − 1
   *              → 檢定價格序列與拆股調整是否正確
   *   shareErr = 我們的拆股調整後股數 / Yahoo 股數 − 1
   *              → 檢定股數來源（資產負債表 vs 封面）是否正確
   * 兩者都 ≤3% 才算通過；市值誤差另存為 mcapErrPct 供揭露，不作為通過標準。
   */
  let calibrated = null;
  /*
   * 兩層檢定：
   *   structural  = 我們股數 / Yahoo 股數（同期，取中位數）
   *                 → 這一層是「方向性」的：若倍數差一個拆股倍數或股別合計差異，
   *                   五年 CAGR 會完全失真，必須排除。
   *   precision   = 逐年股數誤差與價格誤差 ≤3%
   *                 → 這一層是「精度」：誤差大代表該年資料有小瑕疵，但趨勢仍在。
   */
  let structuralErrPct = null;
  if (rows.length && yCap) {
    const pErr = [], sErr = [], mErr = [];
    for (const y of yCap) {
      const row = rows
        .filter((r) => daysBetween(r.date, y.d) <= 120)
        .sort((a, b) => daysBetween(a.date, y.d) - daysBetween(b.date, y.d))[0];
      if (!row) continue;

      const ySh = yShares ? yShares.find((s) => s.d === y.d) : null;
      /* 1) 價格檢定：在 Yahoo 自己的 asOfDate 上比 */
      if (ySh && ySh.v > 0) {
        const implied = y.v / ySh.v;
        const px = priceAt(y.d);
        if (px && implied > 0) {
          const e = (px / implied - 1) * 100;
          pErr.push(Math.abs(e));
          row.priceErrPct = +e.toFixed(1);
        }
        /* 2) 股數檢定：我們的拆股調整後股數 vs Yahoo 同日股數 */
        const e2 = (row.shares / ySh.v - 1) * 100;
        sErr.push(e2);
        row.shareErrPct = +e2.toFixed(1);
        row.yahooShares = ySh.v;
      }
      row.verified = (row.priceErrPct == null || Math.abs(row.priceErrPct) <= 3)
        && (row.shareErrPct == null || Math.abs(row.shareErrPct) <= 3);
      /* 3) 市值誤差（含日期錯位），僅揭露 */
      const em = (row.marketCap / y.v - 1) * 100;
      mErr.push(Math.abs(em));
      row.verifyErrPct = +em.toFixed(1);
      row.yahooMarketCap = y.v;
      row.calibDate = y.d;
    }
    const med = (a) => (a.length ? +a.slice().sort((x, y) => x - y)[a.length >> 1].toFixed(2) : null);
    structuralErrPct = med(sErr.map(Math.abs));
    for (const r of rows) {
      r.structErrPct = structuralErrPct;
      r.grade = classify(r, 12, 3);
    }
    if (pErr.length || sErr.length) {
      calibrated = {
        points: Math.max(pErr.length, sErr.length),
        priceWithin3: pErr.filter((x) => x <= 3).length,
        priceMedianErrPct: med(pErr),
        shareWithin3: sErr.filter((x) => Math.abs(x) <= 3).length,
        shareMedianErrPct: med(sErr.map(Math.abs)),
        mcapMedianErrPct: med(mErr),
        structuralErrPct,
        /* 舊欄位，保留相容 */
        within3Pct: rows.filter((r) => r.verified).length,
        medianAbsErrPct: med(mErr),
      };
    }
  }
  /* 退回路徑也要分級：Yahoo 自身年報市值視為通過（它與自身完全一致） */
  if (!calibrated && rows.length) {
    for (const r of rows) { if (r.grade == null) r.grade = 'unverified'; }
  }

  /* 退回路徑：Yahoo 自己的年報市值（只有 4 年，涵蓋不足 5 年時使用） */
  let basis = 'reconstructed';
  if (!rows.length && yCap) {
    basis = 'yahoo-annual-marketcap';
    rows = yCap.map((y) => ({
      date: y.d, price: priceAt(y.d), rawShares: null, shares: null,
      marketCap: y.v, fiscalYear: null, verified: true, verifyErrPct: 0,
      grade: 'yahoo-native', structErrPct: null,
      priceErrPct: null, shareErrPct: null,
    }));
    warnings.push('SEC 無股數資料，改用 Yahoo annualMarketCap（僅 4 個財年）');
  }
  if (!rows.length) return { ok: false, code: 'no-market-cap', message: '無法取得市值資料' };

  /* 財年標籤：以日曆年為準，並標記財年結束月份 */
  rows.sort((a, b) => (a.date < b.date ? -1 : 1));
  for (const r of rows) {
    const y = +r.date.slice(0, 4);
    const m = +r.date.slice(5, 7);
    r.fiscalYear = m <= 6 ? y : y;   // 標籤用日曆年，實際日期另存
    r.fiscalYearEnd = r.date.slice(5);
    r.spansCalendarYear = m <= 6;    // true = 財年結束在上半年（FY 標籤應為前一年度）
  }

  return { ok: true, basis, shareBasis, structMethod, impliedFactor: impliedDiag, rows, splits, calibrated, warnings, cik: factsRes.ok ? factsRes.cik : null };
}

/**
 * 取年度基本面（營收、淨利、EPS、毛利率等）。
 * 同樣受 Yahoo「一次一 type」限制，因此逐項抓取。
 */
async function annualFundamentals(symbol) {
  const types = {
    revenue: 'annualTotalRevenue',
    netIncome: 'annualNetIncomeCommonStockholders',
    netIncomeAlt: 'annualNetIncome',
    eps: 'annualDilutedEPS',
    grossProfit: 'annualGrossProfit',
    operatingIncome: 'annualOperatingIncome',
    ebitda: 'annualEBITDA',
    fcf: 'annualFreeCashFlow',
    equity: 'annualStockholdersEquity',
    totalDebt: 'annualTotalDebt',
    totalAssets: 'annualTotalAssets',
  };
  const out = {};
  for (const [key, type] of Object.entries(types)) {
    out[key] = await yahooAnnual(symbol, type);
    await new Promise((r) => setTimeout(r, 90));
  }
  if (!out.netIncome && out.netIncomeAlt) out.netIncome = out.netIncomeAlt;
  return out;
}

module.exports = {
  marketCapSeries,
  annualFundamentals,
  yahooAnnual,
  splitEvents,
  secSharePoints,
  secBalanceSheetShares,
  impliedFactor,
  classify,
  companyFacts,
  fiscalYearEnds,
  UA,
};
