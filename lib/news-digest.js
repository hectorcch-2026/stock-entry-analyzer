'use strict';

/**
 * 全市場新聞敘事（規格 §3.2 / §8）
 * ================================================================
 *
 * 端點：GET /api/news/digest?market=us&limit=20
 *
 * ── 它與 /api/stock-news-ai 的差別 ──────────────────────────────
 *
 *   stock-news-ai  單股粒度：一檔股票的新聞，判多空、影響
 *   本模組         全市場粒度：今天這批新聞共同指向什麼
 *
 * 首頁要回答的是「今天市場在講什麼」，不是「AAPL 今天怎樣」。
 * 若直接把單股新聞搬到首頁，會出現「首頁卻在講某一檔」的粒度錯位
 * （規格附錄 A.1 的註記特別點出這件事）。
 *
 * ── 為什麼不新增模型 ────────────────────────────────────────────
 *
 * 規格 §3.2 明訂「複用 lib/news-keywords.js + news-hub.js + ai-analyst.js，
 * 把 prompt 從單股放寬到多股 + 版塊，不新增模型，只是換輸入範圍」。
 * 所以這裡：
 *   · 抓新聞      → news-hub.fetchGoogleNews（全市場查詢，不帶 symbol）
 *   · 關鍵字與主題 → news-keywords.extractKeywords（本來就是多文件輸入）
 *   · 影響標的     → 每則新聞自己的 relatedTickers
 *   · 敘事        → llm.callLlm（一段 300–400 字）
 *
 * ── LLM 可缺席 ──────────────────────────────────────────────────
 *
 * 未設定 API Key 時（llm.isConfigured() === false），退回**規則式敘事**：
 * 用關鍵字與版塊分布拼出「今天 N 則新聞中，M 則圍繞 X」。句子較樸素，
 * 但結構（topStories / narrative / sectors / caveats）完全一致，
 * 前端不需要為「有沒有 LLM」寫兩套渲染。
 */

const newsHub = require('./news-hub');
const newsKeywords = require('./news-keywords');
const llm = require('./llm');
const { createTtlCache } = require('./ttl-cache');

const TTL_MS = 10 * 60 * 1000;   // 10 分鐘：新聞敘事不需要秒級新鮮
const cache = createTtlCache({ ttlMs: TTL_MS, maxSize: 40 });

/** 把 relatedTickers 收集成「影響標的」清單，依出現次數排序 */
function collectTickers(items, max) {
  const count = new Map();
  for (const it of items) {
    const list = Array.isArray(it.relatedTickers) ? it.relatedTickers : [];
    for (const t of list) {
      const s = String(t || '').trim().toUpperCase();
      if (!s) continue;
      count.set(s, (count.get(s) || 0) + 1);
    }
  }
  return [...count.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, max || 12)
    .map(([symbol, n]) => ({ symbol, count: n }));
}

/**
 * 依新聞標題比對概念庫，推出本批新聞的主題傾向。
 *
 * 為什麼不問 LLM「哪些版塊受益」：那會讓模型自由生成版塊名，
 * 而版塊名要能對到前端既有的標籤。用既有概念庫（每個概念自帶
 * `re` 正規式）比對，出來的 id 一定對得上，且可稽核
 * （說明是哪幾個關鍵字／哪幾則新聞命中的）。
 *
 * ⚠ CONCEPTS 的形狀是 `{ id, label, cat, re }`（正規式），
 *   不是 `{ terms: [...] }`。所以是拿 re 去測標題，不是比對詞陣列。
 */
function deriveSectors(stories, limit) {
  const concepts = Array.isArray(newsKeywords.CONCEPTS) ? newsKeywords.CONCEPTS : [];
  if (!concepts.length || !stories.length) return [];
  const out = [];
  for (const c of concepts) {
    if (!c.re) continue;
    const hits = [];
    for (const s of stories) {
      const text = `${s.title || ''} ${s.excerpt || ''}`;
      if (!text) continue;
      // 同一條正規式可能帶 g 旗標（lastIndex 有狀態），複製後再測較安全
      const re = new RegExp(c.re.source, c.re.flags.replace('g', ''));
      if (re.test(text)) hits.push(s.title);
    }
    if (hits.length >= 2) {   // 至少 2 則才算「主題」，避免單則巧合
      out.push({
        key: c.id,
        label: c.label,
        cat: c.cat || '',
        hitCount: hits.length,
        sample: hits.slice(0, 2),
      });
    }
  }
  return out.sort((a, b) => b.hitCount - a.hitCount).slice(0, limit || 6);
}

/**
 * 關鍵字的顯示字串。
 *
 * extractKeywords 回傳的每個項目長這樣：{ id, label, cat, coverage, ... }
 * ——有 label，**沒有 term**。第一版這裡寫 k.term，於是：
 *   · themes      → [undefined, undefined, undefined] → JSON 變 [null,null,null]
 *   · keywords    → 只剩 coverage，前端拿不到詞
 *   · LLM prompt  → 「主要關鍵字: [null,null,…]」餵給模型
 * 三處都不拋錯，只是輸出悄悄變空：首頁新聞區的主題膠囊全消失，
 * 而敘事看起來仍「有在跑」，所以沒人發現。
 *
 * 前端 home.js 的 t.label 遇到 null 會整個 renderNews 拋錯，
 * 連帶 5 張新聞卡與敘事一起消失 —— 一個欄位名錯了，賠掉整個面板。
 */
function kwLabel(k) {
  if (!k) return '';
  if (typeof k === 'string') return k.trim();
  return String(k.label || k.term || '').trim();
}

/** 規則式敘事（無 LLM 時）：用關鍵字與來源統計拼出一段話 */
function ruleNarrative(stories, keywords) {
  const n = stories.length;
  if (!n) return '目前沒有取得足夠的新聞可分析。';
  const topKw = keywords.slice(0, 4).map(kwLabel).filter(Boolean);
  const tier1 = stories.filter((s) => s.tier === 1).length;
  const parts = [];
  parts.push(`今天收到 ${n} 則主要新聞${tier1 ? `，其中 ${tier1} 則來自一線財經媒體` : ''}。`);
  if (topKw.length) {
    parts.push(`出現頻率最高的關鍵字是「${topKw.join('、')}」，這批新聞的主軸大致圍繞這些主題。`);
  }
  const publishers = new Map();
  for (const s of stories) {
    if (s.publisher) publishers.set(s.publisher, (publishers.get(s.publisher) || 0) + 1);
  }
  const topPub = [...publishers.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3);
  if (topPub.length) {
    parts.push(`主要來源包含 ${topPub.map(([p, c]) => `${p}（${c} 則）`).join('、')}。`);
  }
  parts.push('（未設定 AI 分析，以下為規則式摘要。）');
  return parts.join('');
}

/** 組 prompt：把「單股」放寬成「多則新聞 + 版塊」 */
function buildDigestPrompt(p) {
  const stories = p.stories.map((s, i) => ({
    i: i + 1,
    title: s.title,
    publisher: s.publisher,
    tier: s.tier,
    age: s.ageText,
  }));
  const input = {
    市場: p.market,
    新聞數: stories.length,
    主要關鍵字: p.keywords.slice(0, 12).map(kwLabel).filter(Boolean),
    新聞: stories,
  };
  return [
    '你是一位嚴謹的財經分析師。以下是**今天全市場**的主要財經新聞清單。',
    '請寫一段 300–400 字的「當日市場敘事」，說明這批新聞共同指向什麼。',
    '',
    '嚴格規則（違反會導致輸出被丟棄）：',
    '1. 只能根據提供的標題歸納，**不可新增任何數字、價格、目標價或預測**。',
    '2. 不可建議買賣或擇時。',
    '3. tier 代表來源權威性（1 最高、3 最低）。歸納時 tier 1 的權重應高於 tier 3。',
    '4. 若新聞之間沒有清楚的主軸，要明說「今天的新聞主軸分散」，不可硬湊。',
    '5. **一律使用繁體中文**（台灣用語），不可使用簡體字。',
    '6. 只輸出 JSON 物件，不要任何說明文字、不要 markdown 圍欄。',
    '',
    '輸出格式：',
    '{ "narrative": "300–400 字的當日市場敘事", "themes": ["主軸1","主軸2"] }',
    '',
    '輸入資料：',
    JSON.stringify(input, null, 2),
  ].join('\n');
}

/**
 * 主函式。
 *
 * @param {object} opts
 * @param {string} [opts.market]  'us'（目前僅美股全市場）
 * @param {number} [opts.limit]   取幾則（預設 20）
 * @param {boolean} [opts.force]  繞過快取
 * @returns {Promise<object>}
 */
async function getDigest(opts) {
  const o = opts || {};
  const market = String(o.market || 'us').toLowerCase();
  const limit = Number.isFinite(o.limit) ? Math.min(Math.max(o.limit, 5), 30) : 20;
  const key = `${market}|${limit}`;

  if (!o.force) {
    const hit = cache.getOrNull(key);
    if (hit) {
      return { ...hit, cached: true };
    }
  }

  /* 全市場新聞：用市場級關鍵字餵 Google News。
     為什麼不用 news-hub.getNews：那支硬性要求 symbol（單股設計）。
     這裡直接呼叫底層 fetchGoogleNews，做同樣的解析與去重。 */
  const query = market === 'hk'
    ? '香港 股市 港股 when:1d'
    : 'stock market when:1d';

  let raw = [];
  const degraded = [];
  try {
    const items = await newsHub.fetchGoogleNews({
      query,
      hl: market === 'hk' ? 'zh-TW' : 'en-US',
      origin: 'gnews-market',
    });
    raw = items;
  } catch (e) {
    degraded.push({
      source: 'gnews-market',
      message: `全市場新聞查詢暫時不可用（${e.message || '未知錯誤'}）`,
    });
  }

  /* 正規化：沿用 news-hub 的清理邏輯，但保留全市場條目 */
  const now = Date.now();
  const cleaned = [];
  for (const it of raw) {
    const title = newsHub.stripPublisherSuffix(it.title, it.source).trim();
    if (!title || !newsHub.looksLikeHeadline(title)) continue;
    const ts = newsHub.parsePubDate(it.pubDate);
    cleaned.push({
      title,
      publisher: it.source || '',
      link: it.link || '',
      time: ts,
      ageText: newsHub.ageText(ts, now),
      excerpt: newsHub.trimText(it.description, 240),
      tier: newsHub.tierOf(it.source || ''),
      relatedTickers: it.relatedTickers || [],
    });
  }

  /* 去重（同事件多來源留 tier 高者），再依 tier → 時間排序 */
  const byKey = new Map();
  for (const it of cleaned) {
    const k = newsHub.dedupeKey(it.title);
    if (!k) continue;
    const prev = byKey.get(k);
    if (!prev) { byKey.set(k, it); continue; }
    const better = (it.tier < prev.tier)
      || (it.tier === prev.tier && (it.time || 0) > (prev.time || 0));
    byKey.set(k, better ? it : prev);
  }
  const deduped = [...byKey.values()].sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    return (b.time || 0) - (a.time || 0);
  });

  const stories = deduped.slice(0, limit);

  /* 關鍵字：用標題 + 摘要抽，minDocs 放寬到 1（全市場樣本較雜） */
  const kw = newsKeywords.extractKeywords(
    stories.map((s) => ({ title: s.title, body: s.excerpt || '' })),
    { max: 15, minDocs: 1 }
  );
  const keywords = kw.keywords || [];
  const sectors = deriveSectors(stories, 6);
  const tickers = collectTickers(stories, 12);

  /* 敘事：有 LLM 用 LLM，沒有就用規則式 */
  let narrative = '';
  let themes = [];
  let aiMode = 'rule';
  if (llm.isConfigured() && stories.length) {
    try {
      const res = await llm.callLlm({
        prompt: buildDigestPrompt({ market, stories, keywords }),
        json: true,
        maxTokens: 1200,
      });
      if (res && res.ok && res.json && res.json.narrative) {
        narrative = String(res.json.narrative).trim();
        themes = Array.isArray(res.json.themes) ? res.json.themes.slice(0, 5) : [];
        aiMode = 'llm';
      }
    } catch {
      /* LLM 失敗不阻擋：退回規則式，前端結構不變 */
    }
  }
  if (!narrative) {
    narrative = ruleNarrative(stories, keywords);
    themes = keywords.slice(0, 3).map(kwLabel).filter(Boolean);
    aiMode = 'rule';
  }

  /* caveats：明說資料限制（規格 §9「缺資料要說缺什麼」） */
  const caveats = [];
  const tier1 = stories.filter((s) => s.tier === 1).length;
  if (!tier1) caveats.push('本批新聞沒有來自一線財經媒體的交叉驗證，僅為一般來源');
  if (stories.length < 5) caveats.push(`本次僅取得 ${stories.length} 則新聞，樣本偏少`);
  if (aiMode === 'rule') caveats.push('未設定 AI 分析，敘事由規則式摘要產生');
  for (const d of degraded) caveats.push(d.message);

  const value = {
    ok: true,
    asOf: new Date().toISOString().slice(0, 10),
    market,
    window: { days: 1 },
    count: stories.length,
    topStories: stories.slice(0, 8),
    narrative,
    themes,
    sectors,
    tickers,
    keywords: keywords.slice(0, 12).map((k) => ({ term: kwLabel(k), coverage: k.coverage }))
      .filter((k) => k.term),
    aiMode,
    caveats,
    degraded,
    generatedAt: new Date().toISOString(),
  };

  if (stories.length) cache.set(key, value);
  return { ...value, cached: false };
}

function resetCache() { cache.clear(); }

module.exports = {
  getDigest,
  ruleNarrative,
  deriveSectors,
  collectTickers,
  buildDigestPrompt,
  resetCache,
  TTL_MS,
};
