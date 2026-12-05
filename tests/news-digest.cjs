'use strict';

/**
 * lib/news-digest.js 單元測試（離線、決定性）
 * ================================================================
 *
 * 風險同樣是「不拋錯但輸出錯」：
 *   · 概念命中用錯資料形狀（CONCEPTS 是 {id,label,re}，不是 {terms}）
 *     → sectors 恆為空，畫面看起來只是「今天沒主題」
 *   · 影響標的沒有彙總 → 膠囊列永遠空
 *   · 無 LLM 時沒有退回規則式 → narrative 是空字串，首頁新聞區空白
 *   · 去重失效 → 同一事件多來源各佔一則，把真正的新聞擠掉
 *   · caveats 沒寫「未設定 AI」→ 使用者以為那段敘事是 AI 寫的
 *
 * 驗證方式：把 newsHub.fetchGoogleNews 與 llm.callLlm 換成 stub，
 * 餵固定的假新聞，斷言輸出結構與內容。
 *
 * 執行：node tests/news-digest.cjs
 */

const assert = require('assert');

let pass = 0;
let fail = 0;
const failures = [];

function ok(name, fn) {
  try {
    fn();
    pass += 1;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail += 1;
    failures.push({ name, error: e });
    console.log(`  ✗ ${name}\n      ${e.message}`);
  }
}

async function okAsync(name, fn) {
  try {
    await fn();
    pass += 1;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail += 1;
    failures.push({ name, error: e });
    console.log(`  ✗ ${name}\n      ${e.message}`);
  }
}

const newsHub = require('../lib/news-hub');
const llm = require('../lib/llm');
const nd = require('../lib/news-digest');

const origFetch = newsHub.fetchGoogleNews;
const origCall = llm.callLlm;
const origConfigured = llm.isConfigured;

/** 假新聞：涵蓋兩個主題（ai / revenue），且有重複事件 */
function fakeItems() {
  const now = Date.now();
  const t = (h) => new Date(now - h * 3600000).toUTCString();
  return [
    /*
     * 前兩則是同一事件、不同來源。dedupeKey 取「前 8 個詞」，所以兩則的
     * 前 8 個詞必須一致才會被視為同事件——這正是要驗的行為（標題尾段
     * 各家改寫不同，但開頭的事件描述相同）。
     */
    { title: 'AI capex boom lifts chip stocks again amid data center spend surges', source: 'Reuters', link: 'https://x/1', pubDate: t(2), description: 'Data center spend on AI surges.', relatedTickers: ['NVDA', 'AMD'] },
    { title: 'AI capex boom lifts chip stocks again amid rising demand', source: 'Bloomberg', link: 'https://x/2', pubDate: t(3), description: 'Same event, second source.', relatedTickers: ['NVDA'] },
    { title: 'Tech giants report strong revenue growth', source: 'WSJ', link: 'https://x/3', pubDate: t(4), description: 'Revenue beats on cloud.', relatedTickers: ['MSFT', 'GOOGL'] },
    { title: 'Quarterly revenue outlook raised by retailers', source: 'CNBC', link: 'https://x/4', pubDate: t(5), description: 'Retail sales and revenue outlook improve.', relatedTickers: ['AMZN'] },
    { title: 'Analysts debate AI sustainability', source: 'Barron\'s', link: 'https://x/5', pubDate: t(6), description: 'Is the AI revenue real?', relatedTickers: ['NVDA', 'MSFT'] },
  ];
}

/** 18 則、涵蓋五桶的假新聞（用來驗「超過 12 則」的覆蓋率收斂） */
function manyItems() {
  const now = Date.now();
  const t = (h) => new Date(now - h * 3600000).toUTCString();
  const seeds = [
    'Fed rate cut hopes build as inflation cools',
    'Nvidia chip demand surges on AI capex',
    'Retail earnings beat with raised guidance',
    'Tariff probe widens on crude oil imports',
    'Bank stocks rally on rotation into financials',
    'Analysts flag semiconductor valuation risk',
  ];
  const out = [];
  for (let i = 0; i < 18; i += 1) {
    out.push({
      /* 前 8 個詞必須彼此不同，否則 dedupeKey 會把它們併成同一事件 */
      title: `Update ${i}: ${seeds[i % seeds.length]}`,
      source: 'Reuters',
      link: `https://x/m${i}`,
      pubDate: t(i + 1),
      description: '',
      relatedTickers: ['NVDA'],
    });
  }
  return out;
}

(async () => {
  console.log('\n=== 1. collectTickers（影響標的彙總）===');

  ok('依出現次數排序，重複的加總', () => {
    const items = [
      { relatedTickers: ['NVDA', 'AMD'] },
      { relatedTickers: ['NVDA'] },
      { relatedTickers: ['MSFT'] },
      { relatedTickers: ['NVDA'] },
    ];
    const out = nd.collectTickers(items, 10);
    assert.strictEqual(out[0].symbol, 'NVDA');
    assert.strictEqual(out[0].count, 3);
    assert.ok(out.find((t) => t.symbol === 'AMD'), 'AMD 應在清單中');
  });

  ok('大小寫與空白正規化', () => {
    const out = nd.collectTickers([{ relatedTickers: [' aapl ', 'AAPL'] }], 10);
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].symbol, 'AAPL');
    assert.strictEqual(out[0].count, 2);
  });

  ok('空輸入回空陣列', () => {
    assert.deepStrictEqual(nd.collectTickers([], 10), []);
    assert.deepStrictEqual(nd.collectTickers([{ relatedTickers: null }], 10), []);
  });

  console.log('\n=== 2. deriveSectors（概念比對，注意 CONCEPTS 是 regex 形狀）===');

  ok('AI 與營收主題能被命中', () => {
    const stories = [
      { title: 'AI capex boom lifts chip stocks', excerpt: 'data center spend on AI' },
      { title: 'Analysts debate AI sustainability', excerpt: 'AI revenue question' },
      { title: 'Tech giants report strong revenue growth', excerpt: 'revenue beats' },
    ];
    const out = nd.deriveSectors(stories, 6);
    assert.ok(out.length >= 1, '至少命中一個概念');
    const keys = out.map((s) => s.key);
    assert.ok(keys.includes('ai') || keys.includes('revenue'),
      `應命中 ai 或 revenue，實得 ${keys.join(',')}`);
  });

  ok('只有一則命中不算主題（門檻 2）', () => {
    const stories = [{ title: 'AI is everywhere' }];
    const out = nd.deriveSectors(stories, 6);
    assert.strictEqual(out.length, 0, '單則新聞不該成為主題');
  });

  ok('空輸入回空陣列', () => {
    assert.deepStrictEqual(nd.deriveSectors([], 6), []);
  });

  console.log('\n=== 3. ruleNarrative（無 LLM 的退路）===');

  ok('有新聞時產出非空敘事且含則數', () => {
    const stories = [
      { title: 'A', tier: 1, publisher: 'Reuters' },
      { title: 'B', tier: 2, publisher: 'CNBC' },
    ];
    const s = nd.ruleNarrative(stories, [{ term: 'AI' }, { term: 'revenue' }]);
    assert.ok(s.length > 10, '敘事要有實質內容');
    assert.ok(s.includes('2'), '要提到新聞則數');
    assert.ok(/規則式/.test(s), '要標明是規則式摘要');
  });

  ok('沒有新聞時給明確訊息，不是空字串', () => {
    const s = nd.ruleNarrative([], []);
    assert.ok(s.length > 0);
    assert.ok(/沒有|不足/.test(s));
  });

  console.log('\n=== 4. getDigest 整合（stub 上游）===');

  await okAsync('去重：同事件多來源只留一則', async () => {
    nd.resetCache();
    newsHub.fetchGoogleNews = async () => fakeItems();
    llm.isConfigured = () => false;   // 走規則式
    const out = await nd.getDigest({ market: 'us', limit: 20, force: true });
    /* 前兩則是同一事件，去重後應只剩一則「AI capex」 */
    const aiTitles = out.topStories.filter((s) => /AI capex/i.test(s.title));
    assert.strictEqual(aiTitles.length, 1, `同事件應去重成 1 則，實得 ${aiTitles.length}`);
  });

  await okAsync('無 LLM：aiMode=rule 且 caveats 明說', async () => {
    nd.resetCache();
    newsHub.fetchGoogleNews = async () => fakeItems();
    llm.isConfigured = () => false;
    const out = await nd.getDigest({ market: 'us', limit: 20, force: true });
    assert.strictEqual(out.aiMode, 'rule');
    assert.ok(out.narrative && out.narrative.length > 10, '規則式敘事不可為空');
    assert.ok(out.caveats.some((c) => /規則式|未設定/.test(c)),
      '必須在 caveats 說明這段是規則式產生');
  });

  await okAsync('有 LLM：採用模型敘事並標 aiMode=llm', async () => {
    nd.resetCache();
    newsHub.fetchGoogleNews = async () => fakeItems();
    llm.isConfigured = () => true;
    llm.callLlm = async () => ({
      ok: true,
      json: { narrative: '這是模型產生的當日敘事。', themes: ['主題一', '主題二'] },
    });
    const out = await nd.getDigest({ market: 'us', limit: 20, force: true });
    assert.strictEqual(out.aiMode, 'llm');
    assert.strictEqual(out.narrative, '這是模型產生的當日敘事。');
    assert.deepStrictEqual(out.themes, ['主題一', '主題二']);
  });

  await okAsync('LLM 失敗：自動退回規則式（不讓首頁空白）', async () => {
    nd.resetCache();
    newsHub.fetchGoogleNews = async () => fakeItems();
    llm.isConfigured = () => true;
    llm.callLlm = async () => { throw new Error('timeout'); };
    const out = await nd.getDigest({ market: 'us', limit: 20, force: true });
    assert.strictEqual(out.aiMode, 'rule', 'LLM 拋錯時應退回規則式');
    assert.ok(out.narrative.length > 10, '敘事不可為空');
  });

  await okAsync('上游抓取失敗：ok 仍為 true，degraded 記錄原因', async () => {
    nd.resetCache();
    newsHub.fetchGoogleNews = async () => { throw new Error('network down'); };
    llm.isConfigured = () => false;
    const out = await nd.getDigest({ market: 'us', limit: 20, force: true });
    assert.strictEqual(out.ok, true, '單一來源失敗不該讓整個端點 500');
    assert.strictEqual(out.count, 0);
    assert.ok(out.degraded.length > 0, '要記錄降級原因');
    assert.ok(out.narrative.length > 0, '仍要給一句話（不可空白）');
  });

  await okAsync('快取命中（第二次不重打上游）', async () => {
    nd.resetCache();
    let calls = 0;
    newsHub.fetchGoogleNews = async () => { calls += 1; return fakeItems(); };
    llm.isConfigured = () => false;
    await nd.getDigest({ market: 'us', limit: 20 });
    const after1 = calls;
    const out2 = await nd.getDigest({ market: 'us', limit: 20 });
    assert.strictEqual(out2.cached, true);
    assert.strictEqual(calls, after1, '命中快取時不該重打上游');
  });

  await okAsync('輸出結構完整（前端只寫一套渲染）', async () => {
    nd.resetCache();
    newsHub.fetchGoogleNews = async () => fakeItems();
    llm.isConfigured = () => false;
    const out = await nd.getDigest({ market: 'us', limit: 20, force: true });
    for (const k of ['ok', 'asOf', 'market', 'window', 'count', 'topStories',
      'narrative', 'themes', 'sectors', 'tickers', 'keywords', 'aiMode', 'caveats']) {
      assert.ok(k in out, `輸出缺少欄位 ${k}`);
    }
    assert.ok(Array.isArray(out.topStories));
    assert.ok(Array.isArray(out.caveats));
  });

  /* ============================================================
     5. classifyMarketSession（規格 §4.2-2）
     ============================================================ */
  console.log('\n=== 5. classifyMarketSession（時段判定）===');

  /* 2026-12 為 EST（UTC-5）；用 UTC 建時間戳，斷言才不受執行機器時區影響 */
  const usET = (h, m, day) => Date.UTC(2026, 11, day || 4, h + 5, m || 0);

  ok('美股盤前 08:30 → 盤前，時間標籤為 ET', () => {
    const r = nd.classifyMarketSession(usET(8, 30), 'us');
    assert.strictEqual(r.sessionLabel, '盤前');
    assert.strictEqual(r.timeLabel, '12-04 ET 08:30');
  });

  ok('美股 09:30 開盤 → 早盤（不是盤前）', () => {
    assert.strictEqual(nd.classifyMarketSession(usET(9, 30), 'us').sessionLabel, '早盤');
  });

  ok('美股 11:30 → 午盤，15:00 → 尾盤，16:30 → 盤後，02:00 → 隔夜', () => {
    assert.strictEqual(nd.classifyMarketSession(usET(11, 30), 'us').sessionLabel, '午盤');
    assert.strictEqual(nd.classifyMarketSession(usET(15, 0), 'us').sessionLabel, '尾盤');
    assert.strictEqual(nd.classifyMarketSession(usET(16, 30), 'us').sessionLabel, '盤後');
    assert.strictEqual(nd.classifyMarketSession(usET(2, 0), 'us').sessionLabel, '隔夜');
  });

  ok('週末 → 休市期間（2026-12-05 為週六）', () => {
    const sat = Date.UTC(2026, 11, 5, 17, 0);   // ET 12:00
    assert.strictEqual(nd.classifyMarketSession(sat, 'us').sessionLabel, '休市期間');
  });

  ok('無時間戳 → 明確標示，不是空字串', () => {
    const r = nd.classifyMarketSession(null, 'us');
    assert.strictEqual(r.timeLabel, '時間未標示');
    assert.strictEqual(r.sessionLabel, '時段未標示');
  });

  ok('港股時段（HKT）獨立判定', () => {
    const hk = (h, m) => Date.UTC(2026, 11, 4, h - 8, m || 0);
    assert.strictEqual(nd.classifyMarketSession(hk(8, 0), 'hk').sessionLabel, '盤前');
    assert.strictEqual(nd.classifyMarketSession(hk(10, 15), 'hk').sessionLabel, '早盤');
    assert.strictEqual(nd.classifyMarketSession(hk(10, 15), 'hk').timeLabel, '12-04 HKT 10:15');
    assert.strictEqual(nd.classifyMarketSession(hk(12, 20), 'hk').sessionLabel, '午休');
    assert.strictEqual(nd.classifyMarketSession(hk(14, 0), 'hk').sessionLabel, '午盤');
    assert.strictEqual(nd.classifyMarketSession(hk(15, 45), 'hk').sessionLabel, '尾盤');
    assert.strictEqual(nd.classifyMarketSession(hk(17, 0), 'hk').sessionLabel, '盤後');
  });

  /* ============================================================
     6. summarizeMarketPulse（規格 §4.2-1）
     ============================================================ */
  console.log('\n=== 6. summarizeMarketPulse（盤面定調）===');

  const pulseOf = (es, nq, ym, sox, vix) => ({
    dataDate: '2026-12-04',
    items: [
      { key: 'ES', price: 6000, change: es, changePct: es },
      { key: 'NQ', price: 21000, change: nq, changePct: nq },
      { key: 'YM', price: 44000, change: ym, changePct: ym },
      { key: 'SOX', price: 5100, change: sox, changePct: sox },
      { key: 'VIX', price: 15.2, change: -0.4, changePct: vix },
    ],
  });

  ok('四大指數齊揚 → 風險偏好擴張', () => {
    const p = nd.summarizeMarketPulse(pulseOf(0.8, 1.2, 0.5, 0.9, -3.1));
    assert.strictEqual(p.available, true);
    assert.ok(/齊揚/.test(p.regimeHint), p.regimeHint);
    assert.strictEqual(p.dataDate, '2026-12-04');
  });

  ok('四大指數齊跌 → 避險情緒升溫', () => {
    const p = nd.summarizeMarketPulse(pulseOf(-0.8, -1.3, -0.5, -1.1, 8.2));
    assert.ok(/齊跌/.test(p.regimeHint), p.regimeHint);
  });

  ok('強弱分歧 → 指出領先與承壓指數', () => {
    const p = nd.summarizeMarketPulse(pulseOf(0.9, -0.9, 0.2, -0.1, 2.0));
    assert.ok(/分歧/.test(p.regimeHint), p.regimeHint);
    assert.ok(p.regimeHint.includes('ES'), '要指出領先指數');
    assert.ok(p.regimeHint.includes('NQ'), '要指出承壓指數');
  });

  ok('窄幅震盪（差距 < 0.6 且同向）→ 等待催化', () => {
    const p = nd.summarizeMarketPulse(pulseOf(0.1, 0.2, 0.05, 0.25, -1.0));
    assert.ok(/窄幅震盪/.test(p.regimeHint), p.regimeHint);
  });

  ok('VIX 有值時附加在定調句尾', () => {
    const p = nd.summarizeMarketPulse(pulseOf(0.8, 1.2, 0.5, 0.9, -3.1));
    assert.ok(/VIX 15\.2 \(-3\.1%\)/.test(p.regimeHint), p.regimeHint);
  });

  ok('漲跌由 candles 倒數第二根推得（與 /api/pulse 同公式）', () => {
    const snap = {
      dataDate: '2026-12-04',
      assets: {
        ES: { ok: true, close: 103, candles: [{ c: 100 }, { c: 102 }] },
        NQ: { ok: true, close: 210, candles: [{ c: 200 }, { c: 210 }] },
        YM: { ok: true, close: 440, candles: [{ c: 430 }, { c: 440 }] },
        SOX: { ok: true, close: 52, candles: [{ c: 50 }, { c: 52 }] },
        VIX: { ok: false },
      },
    };
    const p = nd.summarizeMarketPulse(snap);
    const es = p.items.find((x) => x.key === 'ES');
    /* 基準是倒數第二根（100），不是最後一根（102）—— 這就是規格指定的公式 */
    assert.strictEqual(es.changePct, 3, `ES 漲幅應為 3.00%，實得 ${es.changePct}`);
    assert.ok(/齊揚/.test(p.regimeHint), p.regimeHint);
  });

  ok('無可用指標 → available:false 且 items 為空', () => {
    for (const bad of [null, undefined, {}, { assets: {} }, { items: [] }]) {
      const p = nd.summarizeMarketPulse(bad);
      assert.strictEqual(p.available, false);
      assert.strictEqual(p.dataDate, null);
      assert.deepStrictEqual(p.items, []);
    }
  });

  /* ============================================================
     7. buildRuleTopics（規格 §4.2-3）
     ============================================================ */
  console.log('\n=== 7. buildRuleTopics（規則層主軸）===');

  const S = (title, extra) => Object.assign({ title, excerpt: '', tier: 2, time: usET(9, 45), relatedTickers: [] }, extra || {});

  ok('五大驅動桶各自命中對應新聞', () => {
    /* 一次只餵一則：單桶不會觸發「最多 4 個」的合併，才能逐桶驗正規式 */
    const cases = [
      ['Fed signals rate cut as inflation cools', 'macro-rates'],
      ['Nvidia chip demand lifts semiconductor stocks', 'ai-semis'],
      ['Company earnings beat as revenue guidance raised', 'earnings-guidance'],
      ['New tariff and export control on crude oil imports', 'policy-geopolitics'],
      ['Bank stocks rally on rotation into financials', 'rotation-sentiment'],
    ];
    for (const [title, want] of cases) {
      const topics = nd.buildRuleTopics([S(title)], null, 'us');
      assert.strictEqual(topics[0].id, want, `「${title}」應歸入 ${want}，實得 ${topics[0].id}`);
    }
  });

  ok('未命中任何桶 → 歸入其他盤面催化', () => {
    const topics = nd.buildRuleTopics([S('Something entirely unrelated happens')], null, 'us');
    assert.strictEqual(topics.length, 1);
    assert.strictEqual(topics[0].id, 'other-drivers');
    assert.ok(topics[0].label.includes('其他'));
  });

  ok('最多 4 個主軸，超出者合併且不漏新聞', () => {
    const stories = [];
    const seed = [
      'Fed rate cut hopes build',
      'Nvidia chip capex surges',
      'Earnings beat with revenue guidance',
      'Tariff probe widens on oil imports',
      'Bank rally drives rotation',
    ];
    for (let i = 0; i < 5; i += 1) {
      for (let j = 0; j < 2; j += 1) stories.push(S(`${seed[i]} ${j}`));
    }
    stories.push(S('Fed rate hike fears return'));
    stories.push(S('Treasury yield spikes again'));
    /* 13 則：前 12 則參與分組，第 13 則由時間軸自行歸屬 */
    const topics = nd.buildRuleTopics(stories, null, 'us');
    assert.ok(topics.length <= 4, `主軸過多：${topics.length}`);
    const covered = topics.reduce((n, t) => n + t.storyIds.length, 0);
    assert.strictEqual(covered, 12, `合併後不該漏新聞，實得 ${covered}`);
  });

  ok('傾向：偏多／偏空／多空分歧／中性', () => {
    const pos = nd.buildRuleTopics([
      S('Chip stocks surge on record demand'),
      S('Nvidia strong growth beats expectations'),
    ], null, 'us');
    assert.strictEqual(pos[0].tone, 'positive');
    assert.strictEqual(pos[0].toneLabel, '偏多');

    const neg = nd.buildRuleTopics([
      S('Semiconductor stocks plunge on weak demand'),
      S('Chip selloff deepens as losses mount'),
    ], null, 'us');
    assert.strictEqual(neg[0].tone, 'negative');
    assert.strictEqual(neg[0].toneLabel, '偏空');

    const mix = nd.buildRuleTopics([
      S('Chip stocks surge on record demand'),
      S('Semiconductor stocks plunge on weak demand'),
    ], null, 'us');
    assert.strictEqual(mix[0].tone, 'mixed');
    assert.strictEqual(mix[0].toneLabel, '多空分歧');

    const neu = nd.buildRuleTopics([S('Chip industry conference scheduled')], null, 'us');
    assert.strictEqual(neu[0].tone, 'neutral');
    assert.strictEqual(neu[0].toneLabel, '中性');
  });

  ok('summary 含主軸名與則數，reaction 帶時段與 tier', () => {
    const stories = [
      S('Fed signals rate cut', { tier: 1, publisher: 'Reuters', relatedTickers: ['TLT'] }),
      S('Treasury yield slips after CPI', { tier: 2, publisher: 'CNBC' }),
    ];
    const t = nd.buildRuleTopics(stories, null, 'us')[0];
    assert.ok(t.summary.includes('利率與總經預期'), t.summary);
    assert.ok(t.summary.includes('2 則'), t.summary);
    assert.ok(t.summary.length >= 20, '摘要要有實質內容');
    assert.ok(/盤前|早盤|午盤|尾盤|盤後|隔夜|休市期間/.test(t.reactions['1']), t.reactions['1']);
    assert.ok(/Tier 1/.test(t.reactions['1']), t.reactions['1']);
  });

  ok('空輸入回空陣列（前端顯示明確空狀態）', () => {
    assert.deepStrictEqual(nd.buildRuleTopics([], null, 'us'), []);
  });

  /* ============================================================
     8. getDigest：規則層 topics / timeline 同構輸出
     ============================================================ */
  console.log('\n=== 8. getDigest：規則層 topics / timeline ===');

  await okAsync('無 LLM 時仍產出 topics、timeline 與 verdict', async () => {
    nd.resetCache();
    newsHub.fetchGoogleNews = async () => fakeItems();
    llm.isConfigured = () => false;
    const out = await nd.getDigest({ market: 'us', limit: 20, force: true });
    assert.ok(Array.isArray(out.topics) && out.topics.length >= 1, '規則層要有主軸');
    assert.ok(Array.isArray(out.timeline) && out.timeline.length === out.count,
      `時間軸應覆蓋全部 ${out.count} 則，實得 ${out.timeline.length}`);
    assert.ok(out.verdict && out.verdict.length > 5, '定調句不可為空');
  });

  await okAsync('timeline 每筆都有時段、時間戳與盤面連動', async () => {
    nd.resetCache();
    newsHub.fetchGoogleNews = async () => fakeItems();
    llm.isConfigured = () => false;
    const out = await nd.getDigest({ market: 'us', limit: 20, force: true });
    for (const ev of out.timeline) {
      assert.ok(ev.timeLabel && ev.timeLabel !== '時間未標示', `缺時間標籤：${ev.title}`);
      assert.ok(ev.sessionLabel, '缺時段');
      assert.ok(ev.reaction && ev.reaction.length > 5, `缺盤面連動：${ev.title}`);
      assert.ok(ev.topicId, '缺主軸歸屬');
      assert.ok(typeof ev.tier === 'number', '缺來源等級');
    }
  });

  await okAsync('timeline 預設舊→新，且每則新聞都被某個主軸涵蓋', async () => {
    nd.resetCache();
    newsHub.fetchGoogleNews = async () => fakeItems();
    llm.isConfigured = () => false;
    const out = await nd.getDigest({ market: 'us', limit: 20, force: true });
    const times = out.timeline.map((e) => e.time).filter((t) => Number.isFinite(t));
    for (let i = 1; i < times.length; i += 1) {
      assert.ok(times[i] >= times[i - 1], '時間軸預設應由舊到新');
    }
    const covered = new Set();
    out.topics.forEach((t) => t.storyIds.forEach((id) => covered.add(id)));
    assert.strictEqual(covered.size, out.count, '主軸 storyIds 必須覆蓋全部新聞');
  });

  await okAsync('有盤面快照時：marketPulse.available 且定調引用指數', async () => {
    nd.resetCache();
    newsHub.fetchGoogleNews = async () => fakeItems();
    llm.isConfigured = () => false;
    const out = await nd.getDigest({
      market: 'us', limit: 20, force: true,
      marketSnapshot: pulseOf(0.9, -0.8, 0.2, -0.2, 1.5),
    });
    assert.strictEqual(out.marketPulse.available, true);
    assert.ok(/分歧/.test(out.marketPulse.regimeHint), out.marketPulse.regimeHint);
    assert.ok(out.verdict.includes('分歧'), '定調句要帶入盤面結構');
    assert.ok(!out.caveats.some((c) => /未取得即時指數快照/.test(c)), '有快照時不該報缺');
  });

  await okAsync('無盤面快照時：caveat 明確揭露，不假裝有數字', async () => {
    nd.resetCache();
    newsHub.fetchGoogleNews = async () => fakeItems();
    llm.isConfigured = () => false;
    const out = await nd.getDigest({ market: 'us', limit: 20, force: true });
    assert.strictEqual(out.marketPulse.available, false);
    assert.ok(out.caveats.some((c) => /未取得即時指數快照/.test(c)),
      `caveats 應說明缺快照，實得 ${out.caveats.join(' / ')}`);
  });

  await okAsync('超過 12 則：主軸筆數必須等於時間軸歸屬筆數', async () => {
    nd.resetCache();
    newsHub.fetchGoogleNews = async () => manyItems();
    llm.isConfigured = () => false;
    const out = await nd.getDigest({ market: 'us', limit: 20, force: true });
    assert.strictEqual(out.count, 18, `假資料應有 18 則，實得 ${out.count}`);

    const counts = {};
    for (const e of out.timeline) counts[e.topicId] = (counts[e.topicId] || 0) + 1;

    const sum = out.topics.reduce((n, t) => n + t.storyIds.length, 0);
    assert.strictEqual(sum, 18, `每則新聞都要有主軸歸屬，實得 ${sum}/18`);
    for (const t of out.topics) {
      assert.strictEqual(t.storyCount, t.storyIds.length, `「${t.label}」storyCount 與 storyIds 不一致`);
      assert.strictEqual(counts[t.id] || 0, t.storyCount,
        `「${t.label}」標籤 ${t.storyCount} 則，時間軸卻有 ${counts[t.id] || 0} 筆`);
    }
    assert.ok(out.topics.length <= 5, `主軸不可超過 5 個，實得 ${out.topics.length}`);
  });

  /* ============================================================
     9. getDigest：LLM topics 對映（不可信任模型重寫的標題）
     ============================================================ */
  console.log('\n=== 9. getDigest：LLM topics 對映與補漏 ===');

  await okAsync('storyIds 越界與重複被忽略，標題取自原始新聞', async () => {
    nd.resetCache();
    newsHub.fetchGoogleNews = async () => fakeItems();
    llm.isConfigured = () => true;
    llm.callLlm = async () => ({
      ok: true,
      json: {
        verdict: '模型定調句。',
        narrative: '這是模型產生的當日市況歸因敘事，長度足夠通過檢查。',
        topics: [{
          id: 't1',
          label: 'AI 與科技權值動能',
          tags: ['AI算力'],
          tone: 'positive',
          summary: '模型寫的主軸解讀文字。',
          storyIds: [1, 1, 999, 0],
          reactions: { 1: '模型寫的盤面連動解讀。', 999: '越界應被丟棄' },
        }],
      },
    });
    const out = await nd.getDigest({ market: 'us', limit: 20, force: true });
    assert.strictEqual(out.aiMode, 'llm');
    assert.strictEqual(out.verdict, '模型定調句。');
    assert.strictEqual(out.topics[0].label, 'AI 與科技權值動能');
    assert.deepStrictEqual(out.topics[0].storyIds.filter((id) => id === 1).length, 1, '重複 id 要去重');
    assert.ok(!out.topics[0].storyIds.includes(999), '越界 id 要忽略');
    assert.ok(out.topics[0].reactions['999'] === undefined, '越界 reaction 要丟棄');

    const ev = out.timeline.find((e) => e.id === 1);
    /* 標題一律取原始 stories，模型就算回傳 title 也不採用 */
    assert.strictEqual(ev.title, out.topStories[0].title, '時間軸標題應來自原始新聞');
    assert.strictEqual(ev.reaction, '模型寫的盤面連動解讀。', 'LLM reaction 應被採用');
  });

  await okAsync('LLM 漏掉的前排新聞會自動補進對應主軸', async () => {
    nd.resetCache();
    newsHub.fetchGoogleNews = async () => fakeItems();
    llm.isConfigured = () => true;
    llm.callLlm = async () => ({
      ok: true,
      json: {
        narrative: '模型敘事，涵蓋今日盤面與新聞主軸的關聯說明，長度足夠。',
        topics: [{
          label: 'AI 與科技權值動能',
          tone: 'positive',
          summary: 'AI 主軸解讀。',
          storyIds: [1],
        }],
      },
    });
    const out = await nd.getDigest({ market: 'us', limit: 20, force: true });
    const covered = new Set();
    out.topics.forEach((t) => t.storyIds.forEach((id) => covered.add(id)));
    assert.strictEqual(covered.size, out.count,
      `前排新聞不可漏失，覆蓋 ${covered.size}/${out.count}`);
    assert.ok(out.topics.length >= 2, '補漏後應多出對應主軸');
  });

  await okAsync('LLM 回傳空 topics 陣列 → 退回規則層主軸', async () => {
    nd.resetCache();
    newsHub.fetchGoogleNews = async () => fakeItems();
    llm.isConfigured = () => true;
    llm.callLlm = async () => ({
      ok: true,
      json: { narrative: '只有敘事沒有主軸的模型回應。', topics: [] },
    });
    const out = await nd.getDigest({ market: 'us', limit: 20, force: true });
    assert.strictEqual(out.aiMode, 'llm');
    assert.ok(out.topics.length >= 1, '沒有可用 topics 時要用規則層');
    assert.ok(out.timeline.length === out.count, '時間軸仍要完整');
  });

  /* ============================================================
     10. 向下相容：舊式 LLM 回應（只有 narrative + themes）
     ============================================================ */
  console.log('\n=== 10. 向下相容：舊式 LLM 回應 ===');

  await okAsync('舊式回應仍維持 aiMode=llm，並補出 topics/timeline/verdict', async () => {
    nd.resetCache();
    newsHub.fetchGoogleNews = async () => fakeItems();
    llm.isConfigured = () => true;
    llm.callLlm = async () => ({
      ok: true,
      json: { narrative: '舊格式模型敘事，沒有 topics 欄位。', themes: ['主題一', '主題二'] },
    });
    const out = await nd.getDigest({ market: 'us', limit: 20, force: true });
    assert.strictEqual(out.aiMode, 'llm', '不可因為缺 topics 就打回 rule');
    assert.strictEqual(out.narrative, '舊格式模型敘事，沒有 topics 欄位。');
    assert.deepStrictEqual(out.themes, ['主題一', '主題二']);
    assert.ok(out.topics.length >= 1, '要由規則層補出主軸');
    assert.ok(out.timeline.length === out.count, '要補出完整時間軸');
    assert.ok(out.verdict.length > 5, '要補出定調句');
    assert.ok(!out.caveats.some((c) => /未設定 AI/.test(c)), '不可錯說未設定 AI');
  });

  /* 還原被 stub 的函式 */
  newsHub.fetchGoogleNews = origFetch;
  llm.callLlm = origCall;
  llm.isConfigured = origConfigured;

  console.log('\n────────────────────────────────────────');
  console.log(`  結果：${pass} 通過 / ${fail} 失敗`);
  console.log('────────────────────────────────────────\n');

  if (fail) {
    failures.forEach((f) => {
      console.log(`FAILED: ${f.name}`);
      console.log(f.error && f.error.stack ? f.error.stack.split('\n').slice(0, 5).join('\n') : f.error);
      console.log('');
    });
    process.exit(1);
  }
})();
