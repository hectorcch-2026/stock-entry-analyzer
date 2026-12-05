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

  await okAsync('規則模式：themes／keywords 必須是字串，不得為 null', async () => {
    /*
     * 這一條補的是真實事故：themes 用 k.term 取值，而 extractKeywords 給的是
     * label，於是 themes 變 [undefined×3] → JSON 序列化成 [null,null,null]。
     * 前端 t.label 在 null 上取屬性拋錯，整個新聞面板（5 張卡＋敘事＋主題）
     * 一起消失 —— 而伺服器端完全沒有報錯，既有測試也全綠。
     *
     * 所以這裡不看「有沒有丟錯」，只看輸出形狀：
     *   · themes 每項都要是非空字串
     *   · keywords 每項都要有非空 term
     *   · 經過 JSON 來回一趟仍是如此（null 正是序列化才現形的）
     */
    nd.resetCache();
    newsHub.fetchGoogleNews = async () => fakeItems();
    llm.isConfigured = () => false;
    const out = await nd.getDigest({ market: 'us', limit: 20, force: true });

    assert.ok(Array.isArray(out.themes), 'themes 必須是陣列');
    assert.ok(out.themes.length > 0, '規則模式下 themes 不應為空（關鍵字本來就有）');
    for (const t of out.themes) {
      assert.strictEqual(typeof t, 'string', `themes 每項必須是字串，實得 ${JSON.stringify(t)}`);
      assert.ok(t.trim().length > 0, 'themes 不得有空字串');
    }

    assert.ok(Array.isArray(out.keywords), 'keywords 必須是陣列');
    for (const k of out.keywords) {
      assert.strictEqual(typeof k.term, 'string',
        `keywords[].term 必須是字串，實得 ${JSON.stringify(k)}`);
      assert.ok(k.term.trim().length > 0, 'keywords[].term 不得為空');
    }

    /* 序列化後再檢查一次：undefined 就是在這一步變成 null 的 */
    const wire = JSON.parse(JSON.stringify({ themes: out.themes, keywords: out.keywords }));
    assert.ok(!wire.themes.some((t) => t === null),
      `JSON 後 themes 出現 null：${JSON.stringify(wire.themes)}`);
    assert.ok(!wire.keywords.some((k) => k.term == null),
      `JSON 後 keywords 出現空 term：${JSON.stringify(wire.keywords)}`);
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
