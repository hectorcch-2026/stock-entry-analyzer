'use strict';

/**
 * 全市場新聞敘事（規格 §3.2 / §8）＋ 市況歸因（docs/specs/home-news-topic-timeline.md）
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
 *
 * ── 2026-12 升級：市況歸因版 ────────────────────────────────────
 *
 * 新增四件事，輸出仍是同一個信封（舊欄位全數保留）：
 *   verdict      一句話盤面定調
 *   marketPulse  五大指標快照 + 規則式 regimeHint
 *   topics       2–5 個驅動主軸（標籤切換用）
 *   timeline     事件時間軸（時段／市場時間戳／盤面連動）
 *
 * 三個純函式（summarizeMarketPulse / classifyMarketSession /
 * buildRuleTopics）刻意匯出給單測：它們的失敗模式都是「不拋錯但輸出錯」，
 * 只有固定輸入的斷言抓得到。
 */

const newsHub = require('./news-hub');
const newsKeywords = require('./news-keywords');
const llm = require('./llm');

const cache = new Map();
const TTL_MS = 10 * 60 * 1000;   // 10 分鐘：新聞敘事不需要秒級新鮮

/* 盤面快照只認這五檔（與 lib/cross-market.js 的 ORDER 一致，
   但這裡刻意自己列一次：本模組不 require datasource，保持離線可測）。 */
const MARKET_PULSE_KEYS = ['ES', 'NQ', 'YM', 'SOX', 'VIX'];
const INDEX_KEYS = ['ES', 'NQ', 'YM', 'SOX'];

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

/** 規則式敘事（無 LLM 時）：用關鍵字與來源統計拼出一段話 */
function ruleNarrative(stories, keywords) {
  const n = stories.length;
  if (!n) return '目前沒有取得足夠的新聞可分析。';
  const topKw = keywords.slice(0, 4).map((k) => k.term).filter(Boolean);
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

/* ============================================================
   一、盤面快照彙總（規格 §4.2-1）

   ── 為什麼要自己再算一次漲跌，不直接用 /api/pulse 的結果 ──────
   getDigest 是 lib 層，不能 require server.js；而 /api/pulse 與這裡
   都吃同一份 crossMarket 快照。兩邊的公式刻意寫成一樣
   （倒數第二根收盤為基準），差別只在「一個回完整信封、一個回摘要」。
   公式若漂移，首頁文字會與上欄脈動條互相矛盾——那種矛盾沒有測試擋得住，
   只有把兩段程式碼放在同一個檔案裡並用同一條註解約束才看得出來。
   ============================================================ */

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function round2(v) {
  return v === null || v === undefined || !Number.isFinite(v) ? null : Number(v.toFixed(2));
}

/**
 * 從 crossMarket.readDashboard 的回傳（或已正規化的 `{ items, dataDate }` 測試樁）
 * 摘要出五大指標與確定性的盤面定調。
 *
 * @param {object|null} snapshot
 * @returns {{available:boolean, dataDate:string|null, regimeHint:string, items:Array}}
 */
function summarizeMarketPulse(snapshot) {
  const empty = { available: false, dataDate: null, regimeHint: '', items: [] };
  if (!snapshot || typeof snapshot !== 'object') return empty;

  const assets = snapshot.assets && typeof snapshot.assets === 'object' ? snapshot.assets : null;
  const list = Array.isArray(snapshot.items) ? snapshot.items : null;
  if (!assets && !list) return empty;

  const items = [];
  for (const key of MARKET_PULSE_KEYS) {
    let price = null;
    let change = null;
    let changePct = null;
    let ok = true;

    if (assets) {
      const a = assets[key];
      if (!a || a.ok === false) {
        items.push({ key, label: key, ok: false, price: null, change: null, changePct: null });
        continue;
      }
      const candles = Array.isArray(a.candles) ? a.candles : [];
      const lastC = candles.length ? num(candles[candles.length - 1].c) : null;
      const prevC = candles.length >= 2 ? num(candles[candles.length - 2].c) : null;
      price = num(a.close);
      if (price === null) price = lastC;
      if (price !== null && prevC) {
        change = price - prevC;
        changePct = (change / prevC) * 100;
      }
    } else {
      const it = list.find((x) => x && String(x.key || '').toUpperCase() === key);
      if (!it || it.ok === false) {
        items.push({ key, label: key, ok: false, price: null, change: null, changePct: null });
        continue;
      }
      price = num(it.price !== undefined ? it.price : it.close);
      change = num(it.change);
      changePct = num(it.changePct);
    }

    if (price === null) ok = false;
    items.push({
      key,
      label: key,
      ok,
      price: ok ? round2(price) : null,
      change: ok ? round2(change) : null,
      changePct: ok ? round2(changePct) : null,
    });
  }

  const valid = items.filter((it) => it.ok && it.price !== null);
  if (!valid.length) return empty;

  const idx = INDEX_KEYS
    .map((k) => valid.find((it) => it.key === k))
    .filter((it) => it && it.changePct !== null);

  let regimeHint = '';
  if (idx.length < 2) {
    regimeHint = '主要指數快照不足，僅以可得指標輔助判讀';
  } else {
    const pcts = idx.map((it) => it.changePct);
    const maxIt = idx.reduce((a, b) => (b.changePct > a.changePct ? b : a));
    const minIt = idx.reduce((a, b) => (b.changePct < a.changePct ? b : a));
    const allUp = pcts.every((p) => p > 0.3);
    const allDown = pcts.every((p) => p < -0.3);
    const spread = maxIt.changePct - minIt.changePct;
    const split = pcts.some((p) => p > 0) && pcts.some((p) => p < 0);

    if (allUp) {
      regimeHint = '四大指數齊揚，盤面風險偏好擴張';
    } else if (allDown) {
      regimeHint = '四大指數齊跌，盤面避險情緒升溫';
    } else if (spread >= 0.6 || split) {
      regimeHint = `指數強弱分歧（領先：${maxIt.key} ／ 承壓：${minIt.key}），資金進行高低切換`;
    } else {
      regimeHint = '主要指數窄幅震盪，盤面等待進一步催化';
    }
  }

  const vix = valid.find((it) => it.key === 'VIX');
  if (vix && vix.changePct !== null) {
    const sign = vix.changePct > 0 ? '+' : '';
    regimeHint += `｜VIX ${vix.price} (${sign}${vix.changePct}%)`;
  }

  return {
    available: true,
    dataDate: snapshot.dataDate || null,
    regimeHint,
    items,
  };
}

/* ============================================================
   二、交易時段判定（規格 §4.2-2）

   ── 為什麼用 Intl 而不是自己減時差 ─────────────────────────────
   美東有 DST（3 月／11 月各切一次），直接固定 UTC-4 會讓每年
   有兩個月的新聞被歸到錯的時段（例如 09:30 的開盤訊息被標成盤前）。
   Intl 帶時區資料庫，是唯一不用引入依賴又正確的作法。
   ============================================================ */

function classifyMarketSession(ts, market) {
  const mk = String(market || 'us').toLowerCase() === 'hk' ? 'hk' : 'us';
  const n = Number(ts);
  if (!ts || !Number.isFinite(n)) {
    return { timeLabel: '時間未標示', sessionLabel: '時段未標示', market: mk, weekday: null };
  }

  const tz = mk === 'hk' ? 'Asia/Hong_Kong' : 'America/New_York';
  let parts;
  try {
    parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
      hour12: false,
    }).formatToParts(new Date(n));
  } catch {
    /* 極舊的 Node 沒有時區資料庫時，退回 UTC 標籤而不是拋錯 */
    const d = new Date(n);
    return {
      timeLabel: `${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')} UTC ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`,
      sessionLabel: '時段未標示',
      market: mk,
      weekday: null,
    };
  }

  const bag = {};
  for (const p of parts) bag[p.type] = p.value;
  let hour = parseInt(bag.hour, 10);
  if (hour === 24) hour = 0;          // hour12:false 的午夜是 24
  const minute = parseInt(bag.minute, 10);
  const weekday = bag.weekday || null;
  const mm = String(bag.month || '').padStart(2, '0');
  const dd = String(bag.day || '').padStart(2, '0');
  const hh = String(hour).padStart(2, '0');
  const mi = String(minute).padStart(2, '0');

  const timeLabel = `${mm}-${dd} ${mk === 'hk' ? 'HKT' : 'ET'} ${hh}:${mi}`;
  let sessionLabel;

  if (weekday === 'Sat' || weekday === 'Sun') {
    sessionLabel = '休市期間';
  } else if (mk === 'hk') {
    const m = hour * 60 + minute;
    if (m < 570) sessionLabel = '盤前';
    else if (m < 720) sessionLabel = '早盤';
    else if (m < 780) sessionLabel = '午休';
    else if (m < 930) sessionLabel = '午盤';
    else if (m <= 968) sessionLabel = '尾盤';
    else sessionLabel = '盤後';
  } else {
    const m = hour * 60 + minute;
    if (m >= 240 && m < 570) sessionLabel = '盤前';        // 04:00–09:29
    else if (m >= 570 && m < 690) sessionLabel = '早盤';    // 09:30–11:29
    else if (m >= 690 && m < 900) sessionLabel = '午盤';    // 11:30–14:59
    else if (m >= 900 && m <= 960) sessionLabel = '尾盤';   // 15:00–16:00
    else if (m > 960 && m <= 1200) sessionLabel = '盤後';   // 16:01–20:00
    else sessionLabel = '隔夜';
  }

  return {
    timeLabel,
    sessionLabel,
    market: mk,
    weekday,
    hour,
    minute,
    minuteOfDay: hour * 60 + minute,
  };
}

/* ============================================================
   三、規則層主軸分組（規格 §4.2-3）

   ── 為什麼是固定五桶而不是讓 LLM 自由命名 ────────────────────
   LLM 缺席時畫面仍要能切主軸。固定桶的標籤穩定，使用者下次進來
   還認得同一個名稱；若讓規則層自己「發明」名稱，同一批新聞每次
   跑出來的標籤都不同，切換列就會像在跳動。
   ============================================================ */

const DRIVER_BUCKETS = [
  {
    id: 'macro-rates',
    label: '利率與總經預期',
    tags: ['總經數據', '利率路徑'],
    pattern: 'fed|fomc|powell|interest rate|rate cut|rate hike|yield|treasury|inflation|cpi|pce|payroll|jobs|unemployment|gdp|recession|央行|利率|降息|通膨|殖利率|非農',
    pulseKeys: ['ES', 'VIX'],
  },
  {
    id: 'ai-semis',
    label: 'AI 與科技權值動能',
    tags: ['AI算力', '科技權值'],
    pattern: '\\bai\\b|artificial intelligence|chip|semiconductor|nvidia|tsmc|data center|capex|cloud|hyperscaler|gpu|software|晶片|半導體|算力|雲端',
    pulseKeys: ['SOX', 'NQ'],
  },
  {
    id: 'earnings-guidance',
    label: '企業財報與業績指引',
    tags: ['財報表現', '業績指引'],
    pattern: 'earnings|revenue|guidance|outlook|forecast|profit|margin|eps|beat|miss|quarter|sales|retail|財報|營收|獲利|指引',
    pulseKeys: ['ES', 'NQ'],
  },
  {
    id: 'policy-geopolitics',
    label: '政策監管與關稅地緣',
    tags: ['政策監管', '關稅地緣'],
    pattern: 'tariff|trade war|export control|sanction|regulat|antitrust|probe|lawsuit|white house|congress|oil|crude|opec|geopolit|關稅|監管|制裁|油價',
    pulseKeys: ['ES', 'VIX'],
  },
  {
    id: 'rotation-sentiment',
    label: '資金輪動與市場情緒',
    tags: ['資金輪動', '市場情緒'],
    pattern: 'rally|selloff|rotation|defensive|financial|bank|healthcare|energy|small cap|dow|s&p|nasdaq|vix|volatility|record high|rebound|pullback|buyback|merger|deal|輪動|避險|回購|併購',
    pulseKeys: ['YM', 'SOX'],
  },
];

const OTHER_BUCKET = {
  id: 'other-drivers',
  label: '其他盤面催化',
  tags: ['個股動態'],
  pattern: '',
  pulseKeys: ['ES'],
};

const TONE_LABEL = {
  positive: '偏多',
  negative: '偏空',
  mixed: '多空分歧',
  neutral: '中性',
};

const POS_RE = /beat|surge|rally|record|strong|growth|upgrade|raise[sd]?|gain|jump|soar|bullish|optimis|boost|profit|outperform|優於|上調|創高|大漲|回升|成長|樂觀|強勁|看好/gi;
const NEG_RE = /miss|plunge|fall|drop|cut|downgrade|warn|slump|declin|weak|fear|selloff|loss|probe|lawsuit|暴跌|下調|衰退|疲弱|虧損|恐慌|下跌|裁員|警戒/gi;

/** 某則新聞屬於哪個桶（取命中次數最高者；同分則取較前面的桶） */
function bucketOf(story) {
  const text = `${story.title || ''} ${story.excerpt || ''}`;
  if (!text.trim()) return OTHER_BUCKET;
  let best = null;
  let bestScore = 0;
  for (const b of DRIVER_BUCKETS) {
    const hits = text.match(new RegExp(b.pattern, 'gi'));
    const score = hits ? hits.length : 0;
    if (score > bestScore) { best = b; bestScore = score; }
  }
  return best || OTHER_BUCKET;
}

function toneOf(stories) {
  let pos = 0;
  let neg = 0;
  for (const s of stories) {
    const text = `${s.title || ''} ${s.excerpt || ''}`;
    const p = (text.match(new RegExp(POS_RE.source, 'gi')) || []).length;
    const n = (text.match(new RegExp(NEG_RE.source, 'gi')) || []).length;
    if (p) pos += 1;
    if (n) neg += 1;
  }
  let tone = 'neutral';
  if (!pos && !neg) tone = 'neutral';
  else if (pos >= neg * 2) tone = 'positive';
  else if (neg >= pos * 2) tone = 'negative';
  else tone = 'mixed';
  return { tone, toneLabel: TONE_LABEL[tone], pos, neg };
}

function fmtSignedPct(v) {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) return '—';
  const n = Number(v);
  return `${n > 0 ? '+' : ''}${n.toFixed(2)}%`;
}

function pulseLine(bucket, marketPulse) {
  if (!marketPulse || !marketPulse.available || !Array.isArray(marketPulse.items)) return '';
  for (const key of bucket.pulseKeys || []) {
    const it = marketPulse.items.find((x) => x && x.key === key && x.ok && x.changePct !== null);
    if (it) return `${it.key} ${fmtSignedPct(it.changePct)}`;
  }
  return '';
}

/** 由一組新聞 + 一個桶，組出主軸物件（規則層與 LLM 補漏共用） */
function makeTopic(bucket, memberStories, marketPulse, market) {
  const t = toneOf(memberStories);
  const tickers = collectTickers(memberStories, 4);
  const tier1 = memberStories.filter((s) => s.tier === 1).length;
  const pLine = pulseLine(bucket, marketPulse);
  const toneText = t.tone === 'positive' ? '偏多訊息較集中'
    : t.tone === 'negative' ? '偏空訊息較集中'
      : t.tone === 'mixed' ? '多空訊息交錯'
        : '多空訊號不明顯';

  const parts = [];
  parts.push(`${bucket.label}彙整 ${memberStories.length} 則事件${tier1 ? `（一線來源 ${tier1} 則）` : ''}，${toneText}`);
  if (pLine) parts.push(`同期 ${pLine}`);
  if (tickers.length) parts.push(`關聯標的以 ${tickers.map((x) => x.symbol).join('、')} 為主`);
  parts.push('事件之間以同一驅動力互相牽動，適合沿時間軸觀察先後因果');

  const reactions = {};
  const storyIds = [];
  memberStories.forEach((s, idx) => {
    const storyId = s.__id || idx + 1;
    storyIds.push(storyId);
    const cs = classifyMarketSession(s.time, market);
    const tick = (s.relatedTickers || []).map((x) => String(x).toUpperCase()).filter(Boolean).slice(0, 3);
    reactions[String(storyId)] = `${cs.sessionLabel}${s.publisher ? ` · ${s.publisher}` : ''} Tier ${s.tier || 3} 訊息｜${tick.length ? `牽動 ${tick.join('、')}` : '盤面連動待觀察'}`;
  });

  return {
    id: bucket.id,
    bucket: bucket.id,
    label: bucket.label,
    tags: bucket.tags.slice(0),
    tone: t.tone,
    toneLabel: t.toneLabel,
    summary: parts.join('，') + '。',
    storyCount: storyIds.length,
    storyIds,
    tickers: tickers.map((x) => x.symbol),
    reactions,
    rule: true,
  };
}

/**
 * 規則層：把新聞分進五大驅動桶（＋其他），產出 2–5 個主軸。
 *
 * @param {Array} stories 正規化後的新聞（每則需 title/excerpt/publisher/tier/time）
 * @param {object} marketPulse summarizeMarketPulse 的輸出
 * @param {string} market 'us' | 'hk'
 */
function buildRuleTopics(stories, marketPulse, market) {
  const list = Array.isArray(stories) ? stories : [];
  if (!list.length) return [];

  /* 規格 §4.2-3：取前 12 則參與分組，避免尾部雜訊把主軸稀釋 */
  const focus = list.slice(0, 12);
  const groups = new Map();
  for (const s of focus) {
    const b = bucketOf(s);
    if (!groups.has(b.id)) groups.set(b.id, { bucket: b, stories: [] });
    groups.get(b.id).stories.push(s);
  }

  let arr = [...groups.values()].sort((a, b) => b.stories.length - a.stories.length);

  /* 為了畫面聚焦，最多 4 個桶；其餘合併進第 4 桶（規格明訂） */
  if (arr.length > 4) {
    const keep = arr.slice(0, 4);
    const rest = arr.slice(4);
    const last = keep[keep.length - 1];
    for (const g of rest) last.stories.push(...g.stories);
    arr = keep;
  }

  return arr.map((g) => makeTopic(g.bucket, g.stories, marketPulse, market));
}

/* ============================================================
   四、時間軸（規格 §4.2-3 的每筆 reaction）

   ── 為什麼時間軸與主軸是同一份資料的兩個視角 ─────────────────
   若各自從 stories 重新分組，切換主軸後時間軸的歸屬會與標籤列的
   數字對不上（同一則新聞在兩邊被分到不同桶）。所以時間軸一律
   吃「主軸 → storyIds」的反查表，只有一個真相。
   ============================================================ */

function buildTimeline(stories, topics, market) {
  const list = Array.isArray(stories) ? stories : [];
  if (!list.length) return [];

  const topicById = {};
  const topicOfStory = {};
  for (const t of topics || []) {
    topicById[t.id] = t;
    for (const id of t.storyIds || []) topicOfStory[id] = t.id;
  }

  const out = [];
  list.forEach((s, i) => {
    const id = s.__id || i + 1;
    let topicId = topicOfStory[id];
    if (!topicId) {
      /* 第 13 則之後沒參與分組：用同一套桶邏輯找回歸屬，
         找不到就掛到「其他」或第一個主軸，確保每筆事件都能被篩到 */
      const b = bucketOf(s);
      topicId = topicById[b.id] ? b.id : ((topics && topics[0]) ? topics[0].id : 'other-drivers');
    }
    const topic = topicById[topicId];
    const cs = classifyMarketSession(s.time, market);
    const tickers = (s.relatedTickers || []).map((x) => String(x).toUpperCase()).filter(Boolean);
    const reaction = topic && topic.reactions && topic.reactions[String(id)]
      ? topic.reactions[String(id)]
      : `${cs.sessionLabel}${s.publisher ? ` · ${s.publisher}` : ''} Tier ${s.tier || 3} 訊息｜${tickers.length ? `牽動 ${tickers.slice(0, 3).join('、')}` : '盤面連動待觀察'}`;

    out.push({
      id,
      topicId,
      topicLabel: topic ? topic.label : '其他盤面催化',
      title: s.title || '',
      link: s.link || '',
      publisher: s.publisher || '',
      tier: s.tier || 3,
      time: s.time || null,
      ageText: s.ageText || '',
      timeLabel: cs.timeLabel,
      sessionLabel: cs.sessionLabel,
      reaction,
      excerpt: s.excerpt || '',
      tickers,
    });
  });

  /* 預設「盤勢演變」：舊 → 新，無時間戳者排末。
     前端另有 desc 排序，但後端先排好，任何直接呼叫 API 的消費者
     也拿到合理順序。 */
  return out.sort((a, b) => {
    const ta = Number.isFinite(a.time) ? a.time : null;
    const tb = Number.isFinite(b.time) ? b.time : null;
    if (ta === null && tb === null) return a.id - b.id;
    if (ta === null) return 1;
    if (tb === null) return -1;
    return ta - tb || a.id - b.id;
  });
}

function ruleVerdict(topics, marketPulse, stories) {
  const parts = [];
  if (marketPulse && marketPulse.available && marketPulse.regimeHint) {
    parts.push(marketPulse.regimeHint);
  }
  if (topics && topics.length) {
    const top = topics[0];
    parts.push(`新聞主軸集中於「${top.label}」，傾向${top.toneLabel}`);
  } else if (!stories || !stories.length) {
    parts.push('今日尚無足夠新聞可歸因');
  }
  if (!parts.length) parts.push('今日盤面訊息有限，暫以規則式摘要定調');
  return parts.join('；') + '。';
}

/* ============================================================
   五、LLM 市況歸因 Prompt（規格 §4.2-4）
   ============================================================ */

/** 組 prompt：把「單股」放寬成「多則新聞 + 版塊 + 盤面快照」 */
function buildDigestPrompt(p) {
  const stories = (p.stories || []).map((s, i) => {
    const cs = classifyMarketSession(s.time, p.market);
    return {
      id: s.__id || i + 1,
      title: s.title,
      publisher: s.publisher,
      tier: s.tier,
      session: cs.sessionLabel,
      timeLabel: cs.timeLabel,
      tickers: (s.relatedTickers || []).slice(0, 4),
    };
  });

  const pulse = p.marketPulse && p.marketPulse.available
    ? {
      定調: p.marketPulse.regimeHint,
      資料日期: p.marketPulse.dataDate || '未標示',
      指標: (p.marketPulse.items || [])
        .filter((it) => it.ok && it.changePct !== null)
        .map((it) => `${it.key} ${it.price}（${it.changePct > 0 ? '+' : ''}${it.changePct}%）`),
    }
    : '無即時指數快照，僅依新聞歸因';

  const input = {
    市場: p.market,
    今日盤面快照: pulse,
    新聞數: stories.length,
    主要關鍵字: (p.keywords || []).slice(0, 12).map((k) => k.term),
    新聞: stories,
  };

  return [
    '你是一位嚴謹的財經分析師，負責把「今日新聞」與「今日盤面」對起來。',
    '以下是今天全市場的主要財經新聞清單與盤面快照。請產出市況歸因分析。',
    '',
    '嚴格規則（違反會導致輸出被丟棄）：',
    '1. 只能根據提供的標題與盤面快照歸納，**不可新增任何未提供的數字、價格、目標價或預測**。',
    '2. 不可建議買賣或擇時。',
    '3. tier 代表來源權威性（1 最高、3 最低）。tier 1 的權重應高於 tier 3。',
    '4. 主軸 2–5 個；每個主軸只能引用清單中存在的 id，不可重寫標題或連結。',
    '5. 若新聞之間沒有清楚主軸，要明說「今天的新聞主軸分散」，不可硬湊。',
    '6. **一律使用繁體中文**（台灣用語），不可使用簡體字。',
    '7. 只輸出 JSON 物件，不要任何說明文字、不要 markdown 圍欄。',
    '',
    '輸出格式：',
    '{',
    '  "verdict": "30–60 字今日盤面定調（點出指數結構與核心資金動線）",',
    '  "narrative": "250–400 字今日市況歸因總覽（解釋為何今日盤面如此表現）",',
    '  "topics": [',
    '    {',
    '      "id": "t1",',
    '      "label": "主軸名稱（6–12 字）",',
    '      "tags": ["標籤1", "標籤2"],',
    '      "tone": "positive|negative|mixed|neutral",',
    '      "summary": "60–120 字主軸市況解讀",',
    '      "storyIds": [1, 2],',
    '      "reactions": { "1": "20–45 字盤面連動解讀" }',
    '    }',
    '  ]',
    '}',
    '',
    '輸入資料：',
    JSON.stringify(input, null, 2),
  ].join('\n');
}

/* ============================================================
   六、LLM 輸出校驗（規格 §4.2-4 的「嚴格校驗與向下相容」）
   ============================================================ */

const TONES = ['positive', 'negative', 'mixed', 'neutral'];

/**
 * 把 LLM 回傳的 topics 對映回真實 stories。
 * 標題／時間／連結一律取原始 stories，不信任模型重寫的內容。
 */
function mergeLlmTopics(rawTopics, stories, ruleTopics, marketPulse, market) {
  if (!Array.isArray(rawTopics) || !rawTopics.length) return [];

  const seen = new Set();
  const out = [];

  for (const raw of rawTopics.slice(0, 6)) {
    if (!raw || typeof raw !== 'object') continue;
    const label = String(raw.label || '').trim().slice(0, 24);
    if (!label) continue;

    const ids = [];
    for (const v of Array.isArray(raw.storyIds) ? raw.storyIds : []) {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1 || n > stories.length) continue;
      if (seen.has(n) || ids.indexOf(n) >= 0) continue;   // 越界與重複一律忽略
      ids.push(n);
      seen.add(n);
    }
    if (!ids.length) continue;   // 沒有可對映的新聞，這張卡沒有意義

    const tone = TONES.indexOf(String(raw.tone)) >= 0 ? String(raw.tone) : 'neutral';
    const tags = Array.isArray(raw.tags)
      ? raw.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 3)
      : [];

    const reactions = {};
    if (raw.reactions && typeof raw.reactions === 'object') {
      for (const k of Object.keys(raw.reactions)) {
        const n = Number(k);
        if (Number.isInteger(n) && n >= 1 && n <= stories.length) {
          const txt = String(raw.reactions[k] || '').trim();
          if (txt) reactions[String(n)] = txt.slice(0, 90);
        }
      }
    }

    const members = ids.map((n) => stories[n - 1]);
    const tickers = collectTickers(members, 4).map((x) => x.symbol);

    out.push({
      id: `t${out.length + 1}`,
      label,
      tags,
      tone,
      toneLabel: TONE_LABEL[tone],
      summary: String(raw.summary || '').trim().slice(0, 160)
        || `${label}共 ${ids.length} 則事件，${TONE_LABEL[tone]}`,
      storyCount: ids.length,
      storyIds: ids,
      tickers,
      reactions,
      rule: false,
    });
  }

  if (!out.length) return [];

  /* 前排重要新聞若沒被任何 storyIds 涵蓋 → 自動補進對應規則桶，
     避免「一線新聞在畫面上消失」（規格明訂）。 */
  const uncovered = [];
  stories.slice(0, 8).forEach((s, i) => {
    const id = s.__id || i + 1;
    if (!seen.has(id)) uncovered.push({ id, story: s });
  });

  for (const u of uncovered) {
    const b = bucketOf(u.story);
    const same = out.find((t) => t.label === b.label);
    if (same) {
      if (same.storyIds.indexOf(u.id) < 0) {
        same.storyIds.push(u.id);
        same.storyCount = same.storyIds.length;
        const cs = classifyMarketSession(u.story.time, market);
        const tick = (u.story.relatedTickers || []).map((x) => String(x).toUpperCase()).slice(0, 3);
        if (!same.reactions[String(u.id)]) {
          same.reactions[String(u.id)] = `${cs.sessionLabel}${u.story.publisher ? ` · ${u.story.publisher}` : ''} Tier ${u.story.tier || 3} 訊息｜${tick.length ? `牽動 ${tick.join('、')}` : '盤面連動待觀察'}`;
        }
        same.tickers = collectTickers(same.storyIds.map((n) => stories[n - 1]), 4).map((x) => x.symbol);
      }
      continue;
    }
    const add = makeTopic(b, [u.story], marketPulse, market);
    add.storyIds = [u.id];
    add.storyCount = 1;
    add.reactions = {
      [String(u.id)]: `${classifyMarketSession(u.story.time, market).sessionLabel}${u.story.publisher ? ` · ${u.story.publisher}` : ''} Tier ${u.story.tier || 3} 訊息｜盤面連動待觀察`,
    };
    add.id = `t${out.length + 1}`;
    out.push(add);
    seen.add(u.id);
  }

  /* 超過 5 個主軸就把尾部合併到第 5 個，避免標籤列橫向爆版 */
  if (out.length > 5) {
    const keep = out.slice(0, 5);
    const rest = out.slice(5);
    const last = keep[4];
    for (const t of rest) {
      for (const id of t.storyIds) {
        if (last.storyIds.indexOf(id) < 0) last.storyIds.push(id);
      }
      Object.assign(last.reactions, t.reactions);
    }
    last.storyCount = last.storyIds.length;
    last.tickers = collectTickers(last.storyIds.map((n) => stories[n - 1]), 4).map((x) => x.symbol);
    return keep;
  }

  return out;
}

/* ============================================================
   六之二、覆蓋率收斂（主軸數字＝時間軸筆數）

   ── 為什麼一定要做這一步 ─────────────────────────────────────
   規則層只分前 12 則（規格 §4.2-3 的聚焦規則），LLM 也可能只引用
   其中幾則。若時間軸對「沒被任何主軸認領」的新聞逕自找一個主軸掛上，
   畫面就會出現「標籤寫 3 則、點進去卻有 12 筆」——兩個數字都來自
   同一份資料卻互相矛盾，使用者只會覺得介面在騙人。
   所以：先讓每一則新聞剛好屬於一個主軸，再從主軸反推時間軸。
   ============================================================ */

function bucketDefById(id) {
  for (const b of DRIVER_BUCKETS) if (b.id === id) return b;
  return OTHER_BUCKET;
}

function refreshRuleTopic(t, stories, marketPulse, market) {
  if (!t.rule) return;
  const members = t.storyIds.map((n) => stories[n - 1]).filter(Boolean);
  if (!members.length) return;
  const fresh = makeTopic(bucketDefById(t.bucket || t.id), members, marketPulse, market);
  t.tone = fresh.tone;
  t.toneLabel = fresh.toneLabel;
  t.summary = fresh.summary;
  t.tickers = fresh.tickers;
}

function ensureCoverage(topics, stories, marketPulse, market) {
  const list = Array.isArray(topics) ? topics : [];
  const all = Array.isArray(stories) ? stories : [];
  if (!all.length) return list;

  /* 每個主軸的「主要桶」：LLM 的標籤是自由命名，無法靠 label 對桶，
     只能看它認領的新聞多數落在哪一桶。 */
  const dominant = {};
  for (const t of list) {
    const count = {};
    for (const id of t.storyIds || []) {
      const s = all[id - 1];
      if (!s) continue;
      const bid = bucketOf(s).id;
      count[bid] = (count[bid] || 0) + 1;
    }
    let best = null;
    let bestN = 0;
    for (const k of Object.keys(count)) {
      if (count[k] > bestN) { best = k; bestN = count[k]; }
    }
    dominant[t.id] = best;
  }

  const covered = new Set();
  for (const t of list) for (const id of t.storyIds || []) covered.add(id);

  for (let i = 0; i < all.length; i += 1) {
    const s = all[i];
    const id = s.__id || i + 1;
    if (covered.has(id)) continue;

    const bid = bucketOf(s).id;
    let target = null;
    for (const t of list) {
      if (dominant[t.id] === bid) { target = t; break; }
    }

    if (!target) {
      if (list.length < 5) {
        /* 這個桶完全沒有對應主軸（例如今日某類催化只有尾部幾則）→
           補一張規則主軸，讓它仍然可被篩選，而不是掛在別人名下。 */
        const add = makeTopic(bucketDefById(bid), [s], marketPulse, market);
        add.id = `t${list.length + 1}`;
        list.push(add);
        dominant[add.id] = bid;
        covered.add(id);
        continue;
      }
      target = list[list.length - 1];   // 已滿 5 個，併入最後一個
    }

    if (target.storyIds.indexOf(id) < 0) {
      target.storyIds.push(id);
      target.storyCount = target.storyIds.length;
      const cs = classifyMarketSession(s.time, market);
      const tick = (s.relatedTickers || []).map((x) => String(x).toUpperCase()).slice(0, 3);
      if (!target.reactions[String(id)]) {
        target.reactions[String(id)] = `${cs.sessionLabel}${s.publisher ? ` · ${s.publisher}` : ''} Tier ${s.tier || 3} 訊息｜${tick.length ? `牽動 ${tick.join('、')}` : '盤面連動待觀察'}`;
      }
      target.tickers = collectTickers(target.storyIds.map((n) => all[n - 1]), 4).map((x) => x.symbol);
      covered.add(id);
    }
  }

  /* 規則主軸的 summary 寫著「彙整 N 則事件」，N 變了就要重算，
     否則標籤與內文又會各說各話。 */
  for (const t of list) {
    t.storyCount = t.storyIds.length;
    t.tickers = collectTickers(t.storyIds.map((n) => all[n - 1]), 4).map((x) => x.symbol);
    refreshRuleTopic(t, all, marketPulse, market);
  }

  return list;
}

/* ============================================================
   七、主函式
   ============================================================ */

/**
 * 主函式。
 *
 * @param {object} opts
 * @param {string} [opts.market]  'us'（目前僅美股全市場）
 * @param {number} [opts.limit]   取幾則（預設 20）
 * @param {boolean} [opts.force]  繞過快取
 * @param {object} [opts.marketSnapshot] crossMarket.readDashboard 的結果（可為 null）
 * @returns {Promise<object>}
 */
async function getDigest(opts) {
  const o = opts || {};
  const market = String(o.market || 'us').toLowerCase();
  const limit = Number.isFinite(o.limit) ? Math.min(Math.max(o.limit, 5), 30) : 20;
  const key = `${market}|${limit}`;

  if (!o.force) {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < TTL_MS) {
      return { ...hit.value, cached: true };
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
  /* 給每則新聞一個穩定 id：主軸 storyIds、reaction 鍵、時間軸全部靠它對映 */
  stories.forEach((s, i) => { s.__id = i + 1; });

  /* 關鍵字：用標題 + 摘要抽，minDocs 放寬到 1（全市場樣本較雜） */
  const kw = newsKeywords.extractKeywords(
    stories.map((s) => ({ title: s.title, body: s.excerpt || '' })),
    { max: 15, minDocs: 1 }
  );
  const keywords = kw.keywords || [];
  const sectors = deriveSectors(stories, 6);
  const tickers = collectTickers(stories, 12);

  /* 盤面快照：由 server.js 注入（本模組不 require datasource，維持離線可測） */
  const marketPulse = summarizeMarketPulse(o.marketSnapshot);

  /* 規則層主軸：無論有沒有 LLM 都先算 —— LLM 缺席時直接用它，
     LLM 有回但漏了前排新聞時也用它補漏。 */
  const ruleTopics = buildRuleTopics(stories, marketPulse, market);

  /* 敘事：有 LLM 用 LLM，沒有就用規則式 */
  let narrative = '';
  let themes = [];
  let aiMode = 'rule';
  let verdict = '';
  let topics = [];

  if (llm.isConfigured() && stories.length) {
    try {
      const res = await llm.callLlm({
        prompt: buildDigestPrompt({ market, stories, keywords, marketPulse }),
        json: true,
        maxTokens: 2800,
      });
      if (res && res.ok && res.json && res.json.narrative) {
        narrative = String(res.json.narrative).trim();
        themes = Array.isArray(res.json.themes) ? res.json.themes.slice(0, 5) : [];
        aiMode = 'llm';

        if (typeof res.json.verdict === 'string' && res.json.verdict.trim()) {
          verdict = res.json.verdict.trim().slice(0, 160);
        }
        /* 規格 §4.2-4 的向下相容：舊式回應只有 narrative + themes，
           沒有 topics。此時不可把 aiMode 打回 rule，否則 caveat 會
           錯說「未設定 AI」，而那段文字明明是模型寫的。 */
        if (Array.isArray(res.json.topics) && res.json.topics.length) {
          topics = mergeLlmTopics(res.json.topics, stories, ruleTopics, marketPulse, market);
        }
      }
    } catch {
      /* LLM 失敗不阻擋：退回規則式，前端結構不變 */
    }
  }

  if (!narrative) {
    narrative = ruleNarrative(stories, keywords);
    themes = keywords.slice(0, 3).map((k) => k.term);
    aiMode = 'rule';
  }

  if (!topics.length) topics = ruleTopics;
  /* 主軸要認領全部新聞，否則「標籤筆數」與「時間軸筆數」會互相矛盾 */
  topics = ensureCoverage(topics, stories, marketPulse, market);
  if (!verdict) verdict = ruleVerdict(topics, marketPulse, stories);

  const timeline = buildTimeline(stories, topics, market);

  /* caveats：明說資料限制（規格 §9「缺資料要說缺什麼」） */
  const caveats = [];
  const tier1 = stories.filter((s) => s.tier === 1).length;
  if (!tier1 && stories.length) caveats.push('本批新聞沒有來自一線財經媒體的交叉驗證，僅為一般來源');
  if (stories.length && stories.length < 5) caveats.push(`本次僅取得 ${stories.length} 則新聞，樣本偏少`);
  if (aiMode === 'rule') caveats.push('未設定 AI 分析，敘事與主軸由規則式摘要產生');
  if (!marketPulse.available) caveats.push('未取得即時指數快照，本次僅依新聞標題歸因，未對照盤面漲跌');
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
    verdict,
    marketPulse,
    topics,
    timeline,
    sectors,
    tickers,
    keywords: keywords.slice(0, 12).map((k) => ({ term: k.term, coverage: k.coverage })),
    aiMode,
    caveats,
    degraded,
    generatedAt: new Date().toISOString(),
  };

  if (stories.length) cache.set(key, { at: Date.now(), value });
  return { ...value, cached: false };
}

function resetCache() { cache.clear(); }

module.exports = {
  getDigest,
  ruleNarrative,
  deriveSectors,
  collectTickers,
  buildDigestPrompt,
  summarizeMarketPulse,
  classifyMarketSession,
  buildRuleTopics,
  buildTimeline,
  resetCache,
  TTL_MS,
  MARKET_PULSE_KEYS,
  DRIVER_BUCKETS,
};
