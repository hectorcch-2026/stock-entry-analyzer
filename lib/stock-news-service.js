'use strict';

/**
 * 個股新聞 + AI 綜合研判調度服務（由 server.js /api/stock-news-ai 抽出）
 * =========================================================================
 * 統一串接 news-hub、article-fetch、ai-analyst、news-sides、
 * news-keywords、news-viewpoints、news-concepts 七支子模組。
 */

const yahoo = require('./datasource');
const analyzer = require('./analyzer');
const macro = require('./macro');
const newsHub = require('./news-hub');
const aiAnalyst = require('./ai-analyst');
const articleFetch = require('./article-fetch');
const newsSides = require('./news-sides');
const newsKeywords = require('./news-keywords');
const newsConcepts = require('./news-concepts');
const newsViewpoints = require('./news-viewpoints');

/**
 * 執行完整的個股新聞 AI 管線。
 *
 * @param {object} opts
 * @param {string} opts.symbol   已正規化代碼
 * @param {string} [opts.name]
 * @param {string} [opts.mode='auto']
 * @param {number} [opts.days=7]
 * @param {number} [opts.limit=12]
 * @param {boolean} [opts.includeSector=true]
 * @param {boolean} [opts.includeBodies=true]
 * @param {boolean} [opts.refresh=false]
 * @param {function} [opts.resolveSectorContext]
 */
async function runStockNewsPipeline(opts) {
  const {
    symbol,
    mode = 'auto',
    days = 7,
    limit = 12,
    includeSector = true,
    includeBodies = true,
    refresh = false,
    resolveSectorContext,
  } = opts;

  let name = String(opts.name || '').trim() || null;

  const sectorCtx = (!includeSector || typeof resolveSectorContext !== 'function')
    ? Promise.resolve(null)
    : resolveSectorContext(symbol);

  const macroP = macro.getSymbolOverview(symbol, { ctx: null }).catch(() => null);
  const NEWS_POOL = 30;
  const newsP = newsHub.getNews({ symbol, name, days, limit: NEWS_POOL }).catch(() => null);

  const [analysis, sector] = await Promise.all([
    analyzer.analyze(symbol).catch((e) => {
      if (e && e.status === 429) {
        const err = new Error('資料來源請求過於頻繁，請稍候再試');
        err.code = 'RATE_LIMITED';
        err.status = 429;
        throw err;
      }
      return null;
    }),
    sectorCtx,
  ]);
  if (!name && analysis) name = (analysis.meta && analysis.meta.name) || null;

  const preloadedNews = await newsP;
  let newsItems = (preloadedNews && preloadedNews.news) || [];
  let bodyStats = null;
  if (newsItems.length && includeBodies) {
    try {
      const enriched = await articleFetch.enrichNews(newsItems, {
        limit: 10,
        subject: {
          symbol,
          name: name || ((analysis && analysis.meta && analysis.meta.name) || null),
          shortName: (analysis && analysis.meta && analysis.meta.shortName) || null,
        },
      });
      newsItems = enriched.items;
      bodyStats = enriched.stats || null;
    } catch (e) {
      bodyStats = { error: e.message };
    }
  }

  const finP = macroP.then((mo) => newsSides.buildFinancialFacts(mo || null));

  const outP = aiAnalyst.analyzeStock({
    symbol,
    name,
    analysis,
    sector,
    days,
    limit,
    mode,
    refresh,
    news: preloadedNews ? { ...preloadedNews, news: newsItems } : undefined,
  });

  const sidesP = finP.then((fin) => newsSides.analyzeSides(newsItems, fin, {
    symbol,
    name,
    price: analysis ? (analysis.meta || {}).price : null,
    wantLlm: mode !== 'rule',
    refresh: refresh || mode === 'llm',
  }).then((s) => {
    s.financialFacts = {
      available: fin.available,
      period: fin.period,
      asOf: fin.asOf,
      entity: fin.entity,
      facts: fin.facts,
      health: fin.health,
    };
    return s;
  })).catch((e) => ({
    mode: 'none',
    bull: [], bear: [], bullCount: 0, bearCount: 0,
    focus: '看好／看跌分析暫時無法產生。',
    sentiment: 'neutral',
    financial: { line: '', read: '' },
    caveats: [`分析失敗：${e.message}`],
    note: '分析失敗',
  }));

  const [out, sides] = await Promise.all([outP, sidesP]);

  let keywords = { keywords: [], topics: [], stats: { docs: 0 } };
  let viewpoints = { views: [], stats: { views: 0 } };
  let report = null;
  let reportText = '';
  try {
    keywords = newsKeywords.extractKeywords(newsItems, { max: 12 });
    viewpoints = newsViewpoints.buildViewpoints(newsItems, keywords, {
      symbol,
      name: name || ((analysis && analysis.meta && analysis.meta.name) || null),
      shortName: (analysis && analysis.meta && analysis.meta.shortName) || null,
      maxViews: 6,
    });
    report = newsViewpoints.buildReport(newsItems, keywords, viewpoints, {
      symbol,
      name: name || ((analysis && analysis.meta && analysis.meta.name) || null),
      window: { days, limit },
    });
    reportText = newsViewpoints.reportToText(report);
  } catch (e) {
    report = {
      title: '新聞分析匯報',
      summary: { line: `匯報產生失敗：${e.message}`, articleCount: newsItems.length },
      keywords: { count: 0, items: [], topics: [] },
      viewpoints: { count: 0, items: [] },
      sources: [],
      caveats: [`關鍵字／觀點層失敗：${e.message}`],
      blocks: [],
    };
    reportText = '';
  }

  let concepts = {
    concepts: [], hot: [], stats: { conceptCount: 0, hotCount: 0, symbolCount: 0 },
    keywordStocks: [], keywordCoverage: null, available: false, note: null,
  };

  try {
    const full = newsConcepts.mapKeywordsToStocksFull(keywords.keywords, newsItems);
    concepts.keywordStocks = full.items;
    concepts.keywordCoverage = {
      mapped: full.mappedCount,
      total: full.totalCount,
      ratio: full.coverage,
    };
  } catch {
    concepts.keywordStocks = [];
    concepts.keywordCoverage = null;
  }

  try {
    const probe = newsConcepts.collectSymbols(newsItems, { maxConcepts: 4 });
    if (probe.symbols.length) {
      const quotes = {};
      const CONC = 6;
      let cursor = 0;
      const workers = new Array(Math.min(CONC, probe.symbols.length))
        .fill(0)
        .map(async () => {
          for (;;) {
            const i = cursor++;
            if (i >= probe.symbols.length) return;
            const sym = probe.symbols[i];
            try {
              const { meta, candles } = await yahoo.chart(sym, '5d', '1d');
              const n = candles ? candles.length : 0;
              if (n < 2) {
                quotes[sym] = { ok: false, error: 'K 線不足 2 根' };
                continue;
              }
              const prev = candles[n - 2].c;
              const last = candles[n - 1].c;
              if (!(prev > 0) || !Number.isFinite(last)) {
                quotes[sym] = { ok: false, error: '收盤價異常' };
                continue;
              }
              quotes[sym] = {
                ok: true,
                price: (meta && meta.regularMarketPrice) ?? last,
                changePct: ((last - prev) / prev) * 100,
              };
            } catch (e) {
              quotes[sym] = { ok: false, error: e.message || '抓取失敗' };
            }
          }
        });
      await Promise.all(workers);

      const groups = newsConcepts.buildConceptGroups(newsItems, quotes, { maxConcepts: 4 });
      concepts = {
        ...concepts,
        ...groups,
        available: groups.stats.conceptCount > 0,
        note: groups.stats.conceptCount
          ? null
          : '這批新聞未命中已知概念庫，因此沒有概念分組。'
            + '（概念庫目前涵蓋：量子、AI 算力、電力核能、減肥藥、資安、國防、電動車。）',
      };
    } else {
      concepts.note = '這批新聞未命中已知概念庫，因此沒有概念分組。';
    }
  } catch (e) {
    concepts = {
      ...concepts,
      concepts: [], hot: [], stats: { conceptCount: 0, hotCount: 0, symbolCount: 0 },
      available: false,
      note: `概念分析失敗：${e.message}`,
    };
  }

  if (report && concepts && concepts.concepts && concepts.concepts.length) {
    try {
      reportText = newsViewpoints.reportToText({ ...report, concepts });
    } catch { /* 保留舊的 text */ }
  }

  return {
    ...out,
    priceContextAvailable: !!(analysis && out.price && out.price.seriesBars),
    news: { ...(out.news || {}), items: newsItems },
    bodies: bodyStats,
    sides,
    keywords: {
      items: keywords.keywords,
      topics: keywords.topics,
      stats: keywords.stats,
      line: newsKeywords.summarizeTopics(keywords.keywords, keywords.topics),
    },
    viewpoints,
    report: { ...report, text: reportText, concepts },
  };
}

module.exports = { runStockNewsPipeline };
