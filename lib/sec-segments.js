'use strict';

/**
 * SEC EDGAR 營收構成與分部業績解析（lib/sec-segments.js）
 * ============================================================
 * 資料來源：SEC EDGAR 官方 10-K 申報文件
 *   - FilingSummary.xml 定位分部明細表（R*.htm）
 *   - 解析產品線／業務分部營收、按年增速、增長貢獻度與分部營業利潤
 *   - 結合 companyfacts 損益表數據產出 P&L 成本與利潤結構
 *
 * 快取策略：成功結果快取 24 小時；失敗快取 30 分鐘。
 */

const sec = require('./sec');
const { createTtlCache } = require('./ttl-cache');

const UA = 'stock-entry-analyzer/1.0 (segments; contact@example.com)';
const OK_TTL_MS = 24 * 3600 * 1000;
const MISS_TTL_MS = 30 * 60 * 1000;
const cache = createTtlCache({ ttlMs: OK_TTL_MS, maxSize: 120 });

const fix = (v, d = 1) => (v == null || !Number.isFinite(v) ? null : Number(v.toFixed(d)));

async function defaultFetchText(url) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, Accept: '*/*' },
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(t);
  }
}

/** 解析 SEC 表格數字（支援 $, 逗號, 括號負數） */
function parseSecNum(raw) {
  if (raw == null) return null;
  const s = String(raw).replace(/\$/g, '').replace(/,/g, '').replace(/\s+/g, '').trim();
  if (!s || s === '—' || s === '-' || s === '–' || s === 'N/A' || /^\[/.test(s)) return null;
  const neg = /^\((.+)\)$/.exec(s);
  const num = Number(neg ? `-${neg[1]}` : s);
  return Number.isFinite(num) ? num : null;
}

/** 從 SEC 報表表頭偵測金額單位倍率 */
function detectUnitScale(headerText) {
  const h = String(headerText || '').toLowerCase();
  if (/in\s+billions/.test(h)) return 1e9;
  if (/in\s+millions/.test(h)) return 1e6;
  if (/in\s+thousands/.test(h)) return 1e3;
  return 1;
}

/**
 * 純函式：解析 FilingSummary.xml 並挑出最佳的「營收分部」與「分部利潤」明細表。
 */
function pickSegmentReports(xml) {
  const reports = [];
  const re = /<Report[^>]*>([\s\S]*?)<\/Report>/gi;
  let m;
  while ((m = re.exec(String(xml || '')))) {
    const block = m[1];
    const shortName = ((block.match(/<ShortName>([\s\S]*?)<\/ShortName>/i) || [])[1] || '').trim();
    const htmlFile = ((block.match(/<HtmlFileName>([\s\S]*?)<\/HtmlFileName>/i) || [])[1] || '').trim();
    const category = ((block.match(/<MenuCategory>([\s\S]*?)<\/MenuCategory>/i) || [])[1] || '').trim();
    if (!shortName || !htmlFile) continue;
    if (!/details?/i.test(category) && !/\(details?\)/i.test(shortName)) continue;
    if (/unearned|remaining\s+performance|warranty|parenthetical|long-lived|narrative|reconcil|additional\s+information|asset/i.test(shortName)) {
      continue;
    }
    if (/deferred/i.test(shortName) && !/disaggregat/i.test(shortName)) continue;
    reports.push({ shortName, htmlFile });
  }

  let revenueReport = null;
  let profitReport = null;
  let geoReport = null;

  // 1) 優先找產品線／市場營收構成表
  const revPatterns = [
    /disaggregat.*(net\s+sales|revenue)/i,
    /revenue.*by\s+market/i,
    /product.*service\s+offerings/i,
    /revenue.*by\s+product/i,
    /net\s+sales.*by\s+(category|product)/i,
  ];
  for (const pat of revPatterns) {
    const hit = reports.find((r) => pat.test(r.shortName));
    if (hit) { revenueReport = hit; break; }
  }

  // 2) 找分部營業利潤／報告分部表
  const profPatterns = [
    /segment\s+revenue.*operating\s+income/i,
    /reportable\s+segments?/i,
    /information\s+by\s+reportable\s+segment/i,
    /segment.*operating\s+(income|profit|results)/i,
    /segment\s+information.*summary/i,
  ];
  for (const pat of profPatterns) {
    const hit = reports.find((r) => pat.test(r.shortName));
    if (hit) { profitReport = hit; break; }
  }

  // 3) 地區分部備選
  geoReport = reports.find((r) => /geograph|by\s+region|countries/i.test(r.shortName)) || null;

  // 若無獨立產品表但有報告分部表，以報告分部表同時作為營收構成來源
  if (!revenueReport && profitReport) revenueReport = profitReport;
  if (!revenueReport && geoReport) revenueReport = geoReport;

  return { revenueReport, profitReport, geoReport };
}

const EXCLUDE_SEG_RE = /^(corporate|unallocated|eliminations?|reconcil|intersegment|total|consolidated|other\s+reconcil|operating\s+segments?)$/i;
const REV_LINE_RE = /^(net\s+sales|revenues?|total\s+revenues?|total\s+net\s+sales|segment\s+revenues?|sales|revenue\s+from\s+external\s+customers?)$/i;
const OPINC_LINE_RE = /^(operating\s+income|segment\s+operating\s+income|operating\s+profit|income\s+from\s+operations|segment\s+income|operating\s+income\s+\(loss\))$/i;

/**
 * 純函式：解析單一 SEC XBRL R*.htm 明細表，萃取分部營收與分部營業利潤。
 */
function parseSegmentTable(html) {
  const rows = [];
  const trRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  let m;
  while ((m = trRe.exec(String(html || '')))) {
    const cells = [];
    const tdRe = /<(?:td|th)[^>]*>([\s\S]*?)<\/(?:td|th)>/gi;
    let c;
    while ((c = tdRe.exec(m[1]))) {
      const txt = c[1]
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;|&#160;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&#8217;|&#39;/g, "'")
        .replace(/&mdash;|&#8212;/g, '—')
        .replace(/\s+/g, ' ')
        .trim();
      cells.push(txt);
    }
    if (cells.some(Boolean)) rows.push(cells);
  }

  if (rows.length < 3) return null;

  const headerText = rows.slice(0, 3).map((r) => r.join(' ')).join(' ');
  const scale = detectUnitScale(headerText);

  // 擷取最新與前期期間標籤（如 Sep. 26, 2026）
  let periodLatest = null;
  let periodPrior = null;
  for (let i = 0; i < Math.min(4, rows.length); i++) {
    const dateCells = rows[i].filter((c) => /\b(20\d{2})\b/.test(c) && c.length <= 28);
    if (dateCells.length >= 1) {
      periodLatest = dateCells[0];
      periodPrior = dateCells[1] || null;
      break;
    }
  }

  let currentSeg = null;
  let totalRev = null;
  let totalRevPrior = null;
  let totalOpInc = null;
  let totalOpIncPrior = null;
  const segMap = new Map();

  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    const label = r[0] || '';
    if (!label) continue;
    // 碰到 XBRL 定義附註區即停止
    if (label === 'X' || /^- Definition/i.test(label) || /^Namespace Prefix:/i.test(label)) break;
    if (/\[Line Items\]|\[Abstract\]|\[Table\]|\[Axis\]/i.test(label)) continue;
    if (/^(12|3|6|9)\s+Months\s+Ended/i.test(label)) continue;

    const nums = r.slice(1).map(parseSecNum);
    const hasNum = nums.some((n) => n != null);

    if (!hasNum) {
      // 視為分部標題列（排除表頭日期列）
      if (!/\b20\d{2}\b/.test(label) && label.length <= 80) {
        currentSeg = label
          .replace(/\s*\|\s*Operating\s+segments?\s*$/i, '')
          .replace(/\s*\(in\s+\w+\)\s*$/i, '')
          .trim();
      }
      continue;
    }

    const v0 = nums[0] != null ? nums[0] * scale : null;
    const v1 = nums[1] != null ? nums[1] * scale : null;

    if (REV_LINE_RE.test(label)) {
      if (!currentSeg) {
        if (totalRev == null) { totalRev = v0; totalRevPrior = v1; }
      } else if (!EXCLUDE_SEG_RE.test(currentSeg)) {
        const entry = segMap.get(currentSeg) || { name: currentSeg };
        if (entry.revenue == null) {
          entry.revenue = v0;
          entry.revenuePrior = v1;
        }
        segMap.set(currentSeg, entry);
      }
    } else if (OPINC_LINE_RE.test(label)) {
      if (!currentSeg) {
        if (totalOpInc == null) { totalOpInc = v0; totalOpIncPrior = v1; }
      } else if (!EXCLUDE_SEG_RE.test(currentSeg)) {
        const entry = segMap.get(currentSeg) || { name: currentSeg };
        if (entry.operatingIncome == null) {
          entry.operatingIncome = v0;
          entry.operatingIncomePrior = v1;
        }
        segMap.set(currentSeg, entry);
      }
    }
  }

  let segments = Array.from(segMap.values()).filter((s) => s.revenue != null && s.revenue > 0);
  if (!segments.length) return null;

  // 若無總計列，以分部加總為基準
  if (totalRev == null) {
    totalRev = segments.reduce((acc, s) => acc + (s.revenue || 0), 0);
    const priors = segments.filter((s) => s.revenuePrior != null);
    if (priors.length === segments.length) {
      totalRevPrior = priors.reduce((acc, s) => acc + s.revenuePrior, 0);
    }
  }

  // 偵測並去除巢狀子分部（例如 NVDA Compute + Networking = Data Center）
  const rawSum = segments.reduce((acc, s) => acc + s.revenue, 0);
  if (totalRev > 0 && rawSum > totalRev * 1.12 && segments.length >= 3) {
    const dropIdx = new Set();
    for (let i = 0; i < segments.length; i++) {
      // 檢查緊接在後的連續 2-4 個分部加總是否等於 segments[i]
      let acc = 0;
      for (let j = i + 1; j < Math.min(segments.length, i + 5); j++) {
        acc += segments[j].revenue;
        if (Math.abs(acc - segments[i].revenue) / segments[i].revenue < 0.015) {
          for (let k = i + 1; k <= j; k++) dropIdx.add(k);
          segments[i].subSegments = segments.slice(i + 1, j + 1).map((sub) => ({
            name: sub.name,
            revenue: sub.revenue,
            yoyPct: sub.revenuePrior > 0 ? fix(((sub.revenue - sub.revenuePrior) / sub.revenuePrior) * 100, 1) : null,
          }));
          break;
        }
      }
    }
    if (dropIdx.size > 0) {
      segments = segments.filter((_, idx) => !dropIdx.has(idx));
    }
  }

  const posOpSum = segments.reduce((acc, s) => acc + (s.operatingIncome > 0 ? s.operatingIncome : 0), 0);
  // 若分部營業利潤合計大於總營業利潤（存在未分攤總部研發／費用），以正分部合計為 100% 基準
  const opBase = (totalOpInc != null && totalOpInc > 0 && posOpSum <= totalOpInc * 1.05) ? totalOpInc : posOpSum;

  const enriched = segments.map((s) => {
    const sharePct = totalRev > 0 ? fix((s.revenue / totalRev) * 100, 1) : null;
    const yoyPct = s.revenuePrior != null && s.revenuePrior > 0
      ? fix(((s.revenue - s.revenuePrior) / s.revenuePrior) * 100, 1) : null;
    const growthContributionPct = (s.revenuePrior != null && totalRevPrior != null && totalRevPrior > 0)
      ? fix(((s.revenue - s.revenuePrior) / totalRevPrior) * 100, 1) : null;
    const opMarginPct = (s.operatingIncome != null && s.revenue > 0)
      ? fix((s.operatingIncome / s.revenue) * 100, 1) : null;
    const profitSharePct = (s.operatingIncome != null && opBase > 0)
      ? fix((s.operatingIncome / opBase) * 100, 1) : null;
    return {
      name: s.name,
      revenue: Math.round(s.revenue),
      revenuePrior: s.revenuePrior != null ? Math.round(s.revenuePrior) : null,
      sharePct,
      yoyPct,
      growthContributionPct,
      operatingIncome: s.operatingIncome != null ? Math.round(s.operatingIncome) : null,
      opMarginPct,
      profitSharePct,
      subSegments: s.subSegments || null,
    };
  }).sort((a, b) => (b.revenue || 0) - (a.revenue || 0));

  const totalYoyPct = (totalRev != null && totalRevPrior != null && totalRevPrior > 0)
    ? fix(((totalRev - totalRevPrior) / totalRevPrior) * 100, 1) : null;

  return {
    period: periodLatest,
    periodPrior,
    totalRevenue: totalRev != null ? Math.round(totalRev) : null,
    totalRevenueYoyPct: totalYoyPct,
    totalOperatingIncome: totalOpInc != null ? Math.round(totalOpInc) : null,
    segments: enriched,
  };
}

/**
 * 從 SEC companyfacts fundamentals 建構「損益表成本與利潤結構」（適用所有有 SEC 財報的公司）。
 */
function buildPnlStructure(fundamentals) {
  if (!fundamentals || !fundamentals.available || !fundamentals.metrics) return null;
  const m = fundamentals.metrics;
  const rev = m.revenue && m.revenue.value;
  if (!rev || rev <= 0) return null;

  const grossMargin = m.grossMargin != null ? fix(m.grossMargin, 1) : null;
  const cogsPct = grossMargin != null ? fix(100 - grossMargin, 1) : null;
  const rdPct = m.rdToRevenuePct != null ? fix(m.rdToRevenuePct, 1) : null;
  const opMargin = m.operatingMargin != null ? fix(m.operatingMargin, 1) : null;
  const netMargin = m.netMargin != null ? fix(m.netMargin, 1) : null;
  const otherOpexPct = (grossMargin != null && opMargin != null)
    ? fix(Math.max(0, grossMargin - opMargin - (rdPct || 0)), 1) : null;

  return {
    basis: m.revenue.basis || 'FY',
    asOf: m.revenue.to || fundamentals.asOf || null,
    revenue: Math.round(rev),
    revenueYoyPct: m.revenue.yoy != null ? fix(m.revenue.yoy, 1) : null,
    cogsPct,
    grossMarginPct: grossMargin,
    rdPct,
    otherOpexPct,
    operatingMarginPct: opMargin,
    netMarginPct: netMargin,
    ebitdaMarginPct: m.ebitdaMargin != null ? fix(m.ebitdaMargin, 1) : null,
  };
}

/**
 * 取得個股最新 10-K 營收構成與分部營業利潤構成。
 */
async function getSegments(symbol, opts = {}) {
  const sym = String(symbol || '').trim().toUpperCase();
  if (!sym || sym.startsWith('^') || /\.HK$/i.test(sym)) {
    return { available: false, reason: '非美股 SEC 10-K 申報標的，暫無結構化分部明細' };
  }
  const key = `seg:${sym}`;
  if (!opts.force) {
    const hit = cache.get(key);
    if (hit) return hit;
  }

  const fetchText = opts.fetchText || defaultFetchText;
  const secClient = opts.secClient || sec;

  try {
    const resolved = await secClient.resolveCik(sym);
    if (!resolved || !resolved.ok || !resolved.cik) {
      const miss = { available: false, reason: '查無 SEC CIK 代碼' };
      cache.set(key, miss, MISS_TTL_MS);
      return miss;
    }

    const cikPad = resolved.cik;
    const cikNum = String(Number(cikPad));
    const subJson = JSON.parse(await fetchText(`https://data.sec.gov/submissions/CIK${cikPad}.json`));
    const rec = subJson && subJson.filings && subJson.filings.recent;
    if (!rec || !Array.isArray(rec.form)) {
      const miss = { available: false, reason: '查無 SEC 申報清單' };
      cache.set(key, miss, MISS_TTL_MS);
      return miss;
    }

    let idx = -1;
    for (let i = 0; i < rec.form.length; i++) {
      if (rec.form[i] === '10-K') { idx = i; break; }
    }
    if (idx < 0) {
      const miss = { available: false, reason: '此標的無 10-K 年報（可能為 20-F 外國發行人）' };
      cache.set(key, miss, MISS_TTL_MS);
      return miss;
    }

    const acc = rec.accessionNumber[idx];
    const accNoDash = acc.replace(/-/g, '');
    const filedAt = rec.filingDate[idx] || null;
    const baseUrl = `https://www.sec.gov/Archives/edgar/data/${cikNum}/${accNoDash}`;

    const summaryXml = await fetchText(`${baseUrl}/FilingSummary.xml`);
    const picked = pickSegmentReports(summaryXml);
    if (!picked.revenueReport && !picked.profitReport) {
      const miss = { available: false, reason: '10-K 未提供標準 XBRL 分部明細表' };
      cache.set(key, miss, MISS_TTL_MS);
      return miss;
    }

    const toFetch = [];
    if (picked.revenueReport) toFetch.push(picked.revenueReport.htmlFile);
    if (picked.profitReport && (!picked.revenueReport || picked.profitReport.htmlFile !== picked.revenueReport.htmlFile)) {
      toFetch.push(picked.profitReport.htmlFile);
    }

    const htmlMap = {};
    await Promise.all(toFetch.map(async (f) => {
      try { htmlMap[f] = await fetchText(`${baseUrl}/${f}`); } catch {}
    }));

    const revParsed = picked.revenueReport && htmlMap[picked.revenueReport.htmlFile]
      ? parseSegmentTable(htmlMap[picked.revenueReport.htmlFile]) : null;
    const profParsed = picked.profitReport && htmlMap[picked.profitReport.htmlFile]
      ? parseSegmentTable(htmlMap[picked.profitReport.htmlFile]) : null;

    const revenueBreakdown = revParsed ? revParsed.segments : [];
    const profitSegmentsRaw = (profParsed && profParsed.segments.some((s) => s.operatingIncome != null))
      ? profParsed.segments
      : (revParsed && revParsed.segments.some((s) => s.operatingIncome != null) ? revParsed.segments : []);

    if (!revenueBreakdown.length && !profitSegmentsRaw.length) {
      const miss = { available: false, reason: '分部表格格式非標準，無法結構化解析' };
      cache.set(key, miss, MISS_TTL_MS);
      return miss;
    }

    const primary = revParsed || profParsed;
    const topSeg = revenueBreakdown[0] || profitSegmentsRaw[0] || null;
    const fastestSeg = [...revenueBreakdown]
      .filter((s) => s.yoyPct != null && s.sharePct != null && s.sharePct >= 5)
      .sort((a, b) => b.yoyPct - a.yoyPct)[0] || null;
    const topProfitSeg = [...profitSegmentsRaw]
      .filter((s) => s.operatingIncome != null)
      .sort((a, b) => b.operatingIncome - a.operatingIncome)[0] || null;

    const concentrationRisk = topSeg && topSeg.sharePct != null
      ? (topSeg.sharePct >= 60 ? 'high' : topSeg.sharePct >= 40 ? 'medium' : 'low')
      : null;

    const result = {
      available: true,
      source: 'SEC EDGAR 10-K',
      filingForm: '10-K',
      filedAt,
      period: primary.period,
      periodPrior: primary.periodPrior,
      totalRevenue: primary.totalRevenue,
      totalRevenueYoyPct: primary.totalRevenueYoyPct,
      totalOperatingIncome: (profParsed && profParsed.totalOperatingIncome) || primary.totalOperatingIncome || null,
      revenueLabel: picked.revenueReport ? picked.revenueReport.shortName : null,
      profitLabel: picked.profitReport ? picked.profitReport.shortName : null,
      revenueBreakdown,
      profitBreakdown: profitSegmentsRaw,
      summary: {
        topSegment: topSeg ? { name: topSeg.name, sharePct: topSeg.sharePct, yoyPct: topSeg.yoyPct } : null,
        fastestDriver: fastestSeg ? { name: fastestSeg.name, sharePct: fastestSeg.sharePct, yoyPct: fastestSeg.yoyPct, growthContributionPct: fastestSeg.growthContributionPct } : null,
        topProfitEngine: topProfitSeg ? { name: topProfitSeg.name, profitSharePct: topProfitSeg.profitSharePct, opMarginPct: topProfitSeg.opMarginPct } : null,
        concentrationRisk,
      },
      fetchedAt: new Date().toISOString(),
    };

    cache.set(key, result, OK_TTL_MS);
    return result;
  } catch (e) {
    const miss = { available: false, reason: `暫時無法解析分部構成：${e.message}` };
    cache.set(key, miss, MISS_TTL_MS);
    return miss;
  }
}

module.exports = {
  getSegments,
  pickSegmentReports,
  parseSegmentTable,
  buildPnlStructure,
  _clearCache: () => cache.clear(),
};
