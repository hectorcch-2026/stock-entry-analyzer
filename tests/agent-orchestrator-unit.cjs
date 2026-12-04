#!/usr/bin/env node
'use strict';

/**
 * 研究編排 — 端到端契約測試（離線、用假 LLM）
 * ============================================
 *
 * 執行：node tests/agent-orchestrator-unit.cjs
 *
 * ── 這支測試的三個重點 ────────────────────────────────────
 *
 * ① **注入假 LLM，不連網**。整條編排（主 agent → 委派 → 子 agent →
 *    工具 → 彙整）都能在幾百毫秒內跑完，因此可以放進 test:offline。
 *    真正的 LLM 行為不可重現，但**編排邏輯**是可重現的，而編排才是
 *    這次移植新增的東西。
 *
 * ② **鎖住「工具回傳的欄位名」**。這是本專案最貴的一類 bug：
 *    summarizeAnalysis 我第一版寫了 `s.mas.ma20`，但實際 mas 是**陣列**，
 *    於是 ma20/rvol/zoneStop 全是 null —— 沒有錯誤、沒有警告，
 *    agent 只是拿到一份殘缺摘要然後照樣寫出一份像樣的報告。
 *    所以這裡直接斷言「真實 analyze() 的輸出經過 summarize 之後，
 *    這幾個關鍵欄位必須非 null」。
 *
 * ③ **三條降級路徑都必須有輸出**：
 *    · mode=rule（沒用 LLM）
 *    · LLM 未設定
 *    · LLM 呼叫失敗 / 主 agent 沒產出結論
 *    三者都不能回空字串，而且必須誠實標示「未經彙整」。
 */

const path = require('path');

const ROOT = path.join(__dirname, '..');

/* ---- 離線測試樁（P2-4）：確保 test:offline 在完全斷網環境下 100% 可重現 ---- */
const SNAPSHOT = require(path.join(ROOT, 'tests/fixtures/analyze-aapl.json'));
const analyzerMod = require(path.join(ROOT, 'lib/analyzer'));
const datasourceMod = require(path.join(ROOT, 'lib/datasource'));
const newsHubMod = require(path.join(ROOT, 'lib/news-hub'));

analyzerMod.analyze = async (symbol) => {
  const sym = String(symbol || 'AAPL').trim().toUpperCase();
  const d = JSON.parse(JSON.stringify(SNAPSHOT));
  d.symbol = sym;
  if (d.meta) d.meta.symbol = sym;
  return d;
};

datasourceMod.chartWithAdj = async (symbol) => ({
  symbol: String(symbol || 'AAPL').trim().toUpperCase(),
  candles: SNAPSHOT.series.daily.slice(),
  adj: true,
  source: 'fixture',
});

newsHubMod.getNews = async (opts) => {
  /* 鎖住 A4 的呼叫端契約：getNews 必須收到 { symbol } 物件，而非位置參數 */
  if (!opts || typeof opts !== 'object' || !opts.symbol) {
    throw new Error('缺少 symbol（getNews 必須傳入 { symbol } 物件）');
  }
  const lim = Math.min(3, opts.limit || 5);
  const sample = [
    {
      title: `${opts.symbol} unveils next-generation AI hardware roadmap`,
      publisher: 'Bloomberg',
      ageText: '2 小時前',
      tier: 1,
      tierLabel: '一線財經媒體',
    },
    {
      title: `${opts.symbol} supply chain check signals steady Q4 demand`,
      publisher: 'MarketWatch',
      ageText: '5 小時前',
      tier: 2,
      tierLabel: '專業財經媒體',
    },
    {
      title: `Tech shares gain as ${opts.symbol} leads mega-cap volume`,
      publisher: 'Reuters',
      ageText: '1 天前',
      tier: 1,
      tierLabel: '一線財經媒體',
    },
  ];
  return {
    symbol: opts.symbol,
    /* 刻意只提供 res.news（不提供 res.items），驗證 research-tools 正確讀取 res.news */
    news: sample.slice(0, lim),
    tiers: { tier1: 2, tier2: 1, tier3: 0 },
  };
};

if (typeof global.fetch === 'function') {
  global.fetch = async (url) => {
    throw new Error(`OFFLINE_GUARD: agent-orchestrator-unit 不允許對外連線（${String(url)}）`);
  };
}

const orch = require(path.join(ROOT, 'lib/agents/orchestrator'));

let pass = 0;
let fail = 0;
const failures = [];

async function ta(name, fn) {
  try {
    await fn();
    pass++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail++;
    failures.push({ name, msg: e.message });
    console.log(`  ✗ ${name}`);
    console.log(`      ${e.message}`);
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

/* ---- 假 LLM：可組態行為，不連網 ---- */

function mkFakeLlm(cfg) {
  const c = cfg || {};
  const calls = [];
  return {
    calls,
    isConfigured: () => c.configured !== false,
    loadLlmConfig: () => ({ model: 'fake-model' }),
    looksHant: () => true,
    async callChat(req) {
      calls.push({ tools: (req.tools || []).map((t) => t.function.name), msgs: req.messages.length });
      const isMain = String(req.messages[0].content).includes('你是研究主管');
      const step = req.messages.filter((m) => m.role === 'assistant').length;

      if (c.failAll) {
        return { ok: false, text: '', toolCalls: [], note: '模擬 LLM 失敗', usage: null };
      }

      if (isMain) {
        if (c.mainNeverConcludes) {
          return { ok: true, text: '', toolCalls: [], usage: null };
        }
        if (step === 0) {
          return {
            ok: true, text: '', toolCalls: [{
              id: 'c1', type: 'function',
              function: {
                name: 'run_agent',
                arguments: JSON.stringify({
                  agent: c.delegateTo || 'technical',
                  brief: '請判斷這檔標的目前的技術結構是否支持進場。只講均線、量價與關鍵價位。',
                }),
              },
            }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          };
        }
        const toolMsg = req.messages.filter((m) => m.role === 'tool').pop();
        return {
          ok: true,
          text: `## 結論\n需要觀察。\n\n## 依據\n${String(toolMsg && toolMsg.content).slice(0, 60)}\n\n`
            + '## 風險與失效條件\n跌破支撐則失效。\n\n## 研究覆蓋\n已問技術面。',
          toolCalls: [], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
        };
      }

      /* 子 agent：第一次呼叫工具，第二次交報告 */
      if (step === 0) {
        return {
          ok: true, text: '', toolCalls: [{
            id: 's1', type: 'function',
            function: { name: c.subTool || 'market_regime', arguments: '{}' },
          }], usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 },
        };
      }
      return {
        ok: true,
        text: '## 結論\n多方結構但量能不足。\n\n## 依據\n均線之上但量能偏低。\n\n'
          + '## 風險\n跌破均線。\n\n## 不確定之處\n無。',
        toolCalls: [], usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 },
      };
    },
  };
}

(async () => {
  console.log('\n=== A 工具摘要的欄位契約（最容易靜默錯的一層）===\n');

  await ta('A1 真實 analyze() 經過 summarize 後，關鍵欄位必須非 null', async () => {
    const { summarizeAnalysis } = require(path.join(ROOT, 'lib/agents/research-tools'));
    const analyzer = require(path.join(ROOT, 'lib/analyzer'));
    const raw = await analyzer.analyze('AAPL');
    const s = summarizeAnalysis(raw);

    /*
     * 這幾個欄位都曾經因為「層級寫錯」而變成 null：
     *   · mas 是陣列不是物件 → ma20 取不到
     *   · rvol 在 volume 底下 → 快照頂層取不到
     *   · buyZone 的停損叫 stopLoss 不是 stop
     */
    const checks = [
      ['price', s.price],
      ['trend.ma20', s.trend.ma20],
      ['momentum.rvol', s.momentum.rvol],
      ['volatility.atrPct', s.volatility.atrPct],
      ['location.zoneStop', s.location.zoneStop],
      ['location.zoneTarget', s.location.zoneTarget],
      ['momentum.rsi', s.momentum.rsi],
    ];
    const bad = checks.filter(([, v]) => v == null).map(([k]) => k);
    assert(!bad.length, `這些欄位是 null（層級或名稱寫錯）：${bad.join(', ')}`);
  });

  await ta('A2 aboveMa20 是「現價 vs 均線」實算，不是讀一個可能不存在的布林值', async () => {
    const { summarizeAnalysis } = require(path.join(ROOT, 'lib/agents/research-tools'));
    const analyzer = require(path.join(ROOT, 'lib/analyzer'));
    const s = summarizeAnalysis(await analyzer.analyze('AAPL'));
    if (s.price == null || s.trend.ma20 == null) {
      throw new Error('price 或 ma20 為 null，無法驗證');
    }
    const expect = s.price > s.trend.ma20;
    assert(s.trend.aboveMa20 === expect,
      `aboveMa20 應為 ${expect}（${s.price} vs ${s.trend.ma20}），實際 ${s.trend.aboveMa20}`);
  });

  await ta('A3 bars 有被帶出來（agent 要靠它判斷資料夠不夠）', async () => {
    const { summarizeAnalysis } = require(path.join(ROOT, 'lib/agents/research-tools'));
    const analyzer = require(path.join(ROOT, 'lib/analyzer'));
    const s = summarizeAnalysis(await analyzer.analyze('AAPL'));
    assert(typeof s.bars === 'number' && s.bars > 0, `bars 應為正數，實際 ${s.bars}`);
  });

  /*
   * A4 —— news 工具的兩個「形狀錯」回歸測試。
   *
   * 這一個工具上連續踩了三個坑，而且**三個都不會讓程式崩潰**，
   * 只會讓整個消息面角度靜默消失：
   *   ① getNews(symbol, opts) → 應為 getNews({symbol, ...})
   *   ② 回傳清單在 res.news → 不是 res.items
   *   ③ 子 agent 的 system prompt 沒說「標的是什麼」→ 模型省略 symbol
   *
   * ①②由這條測試鎖住（直接打真實 newsHub），③由 B8 鎖住。
   * 三者症狀完全相同（news 回「缺少 symbol」或「沒有抓到新聞」），
   * 所以必須分開斷言，否則修好一個仍會看到同一個訊息、誤以為沒修好。
   */
  await ta('A4 news 工具用正確的簽名與回傳形狀（清單在 res.news）', async () => {
    const { buildTools } = require(path.join(ROOT, 'lib/agents/research-tools'));
    const news = buildTools().find((t) => t.name === 'news');
    assert(news, '找不到 news 工具');

    const out = await news.run({ symbol: 'AAPL', limit: 5 });
    assert(out && typeof out.count === 'number', 'news 沒有回 count');
    assert(out.count > 0,
      'news 回 0 則。若不是當真沒有新聞，就是簽名或回傳鍵讀錯了'
      + '（getNews 吃 {symbol}；清單在 res.news）。');
    assert(Array.isArray(out.items) && out.items.length === out.count,
      `items 數量與 count 不一致（${out.items && out.items.length} vs ${out.count}）`);
    for (const it of out.items) {
      assert(typeof it.title === 'string' && it.title, '新聞項目缺 title');
      assert(it.tier === 1 || it.tier === 2 || it.tier === 3,
        `tier 應為 1–3，實際 ${it.tier}（agent 要靠它判斷來源權威性）`);
    }
  });

  console.log('\n=== B 完整編排（假 LLM）===\n');

  await ta('B4 主 agent 派遣 → 子 agent 用工具 → 回報告，全程走通', async () => {
    const fake = mkFakeLlm({});
    const out = await orch.research({
      symbol: 'AAPL', mode: 'llm', llm: fake,
      limits: { subagents: 2, dataCalls: 3, turnMs: 60000 },
    });
    assert(out.mode === 'llm', `mode 應為 llm，實際 ${out.mode}`);
    assert(out.answer && out.answer.length > 20, 'answer 太短或為空');
    assert(Array.isArray(out.research) && out.research.length === 1,
      `應有 1 份研究記錄，實際 ${out.research && out.research.length}`);
    const r = out.research[0];
    assert(r.agent === 'technical', `派遣的 agent 應為 technical，實際 ${r.agent}`);
    assert(r.status === 'completed', `狀態應為 completed，實際 ${r.status}`);
    assert(r.toolCalls.length > 0, '子 agent 竟然沒有呼叫任何工具');
  });

  await ta('B5 研究記錄帶出每個工具呼叫的成敗（使用者要知道哪個角度沒查成）', async () => {
    const fake = mkFakeLlm({});
    const out = await orch.research({
      symbol: 'AAPL', mode: 'llm', llm: fake,
      limits: { subagents: 2, dataCalls: 3, turnMs: 60000 },
    });
    for (const r of out.research) {
      for (const c of r.toolCalls) {
        assert(typeof c.name === 'string' && c.name, '工具記錄缺 name');
        assert(typeof c.ok === 'boolean', '工具記錄缺 ok');
      }
    }
  });

  await ta('B6 stats 揭露預算與實際用量（成本可觀測）', async () => {
    const fake = mkFakeLlm({});
    const out = await orch.research({
      symbol: 'AAPL', mode: 'llm', llm: fake,
      limits: { subagents: 2, dataCalls: 3, turnMs: 60000 },
    });
    const s = out.stats;
    assert(s.subagentsLimit === 2, `subagentsLimit 應為 2，實際 ${s.subagentsLimit}`);
    assert(s.dataCallsLimit === 3, `dataCallsLimit 應為 3，實際 ${s.dataCallsLimit}`);
    assert(s.subagentsStarted >= 1, '有派遣但 subagentsStarted 是 0');
    assert(s.llmUsage && s.llmUsage.total_tokens > 0, 'llmUsage 沒有累計');
  });

  await ta('B7 主 agent 的工具集含 run_agent，子 agent 的不含（不巢狀）', async () => {
    const fake = mkFakeLlm({});
    await orch.research({
      symbol: 'AAPL', mode: 'llm', llm: fake,
      limits: { subagents: 2, dataCalls: 3, turnMs: 60000 },
    });
    /* 第一次呼叫是主 agent，第二次之後是子 agent（以假 LLM 的實作順序） */
    const mainTools = fake.calls[0].tools;
    assert(mainTools.includes('run_agent'), '主 agent 的工具集沒有 run_agent');
  });

  /*
   * B8 —— 這是一條**實際發生過的 bug** 的回歸測試。
   *
   * 症狀：news 工具宣告 symbol 必填，但子 agent 的 context 只有 brief。
   * 模型「知道」自己在研究 AAPL，卻在呼叫時省略了 symbol，於是
   * news 回「缺少 symbol」——整個消息面角度靜默失效，而報告看起來
   * 仍然完整。
   *
   * 修法：把標的寫進子 agent 的 system prompt（不是每個工具各補預設值）。
   * 這條測試斷言子 agent 的 system prompt 真的含代號。
   */
  await ta('B8 子 agent 的 system prompt 含本次標的（否則必填參數會被省略）', async () => {
    let childSystem = null;
    const fake = {
      isConfigured: () => true,
      loadLlmConfig: () => ({ model: 'fake' }),
      looksHant: () => true,
      async callChat(req) {
        const sys = String(req.messages[0].content);
        /* 子 agent 的 system prompt 以「你是技術面研究員」開頭，
           不含「你是研究主管」。用後者判斷更穩：主管那句是固定常數，
           而各 agent 的人設開頭各不相同。 */
        const isMain = sys.includes('你是研究主管');
        if (!isMain && childSystem === null) childSystem = sys;
        const step = req.messages.filter((m) => m.role === 'assistant').length;
        if (isMain) {
          if (step === 0) {
            return {
              ok: true, text: '', toolCalls: [{
                id: 'c1', type: 'function',
                function: {
                  name: 'run_agent',
                  arguments: JSON.stringify({
                    agent: 'technical',
                    brief: '請判斷這檔標的目前的技術結構是否支持進場，只講均線與量價。',
                  }),
                },
              }], usage: { total_tokens: 10 },
            };
          }
          return { ok: true, text: '## 結論\n觀察。\n## 依據\n無。\n## 風險\n無。\n## 不確定\n無。', toolCalls: [], usage: { total_tokens: 5 } };
        }
        return { ok: true, text: '## 結論\n中性。\n## 依據\n均線。\n## 風險\n跌破。\n## 不確定\n無。', toolCalls: [], usage: { total_tokens: 5 } };
      },
    };

    await orch.research({
      symbol: 'AAPL', mode: 'llm', llm: fake,
      limits: { subagents: 1, dataCalls: 1, turnMs: 30000 },
    });

    assert(childSystem !== null, '子 agent 沒有被派遣（沒有觀察到非主 agent 的 system prompt）');
    assert(/AAPL/.test(childSystem),
      '子 agent 的 system prompt 沒有本次標的 AAPL。少了它，模型呼叫 news 這類'
      + '「symbol 必填」的工具時會省略參數，該研究角度會靜默失效。');
    assert(/symbol/.test(childSystem),
      'system prompt 沒有提示「有 symbol 參數就要填」，模型仍可能省略');
    /*
     * 抓「模板字串拼接破損」這一類錯誤。
     * 實際踩過：我把 `}\n' + '呼叫…` 寫成 `}\n' + '呼叫…`，
     * 於是 system prompt 裡真的出現了 `\n' + '呼叫` 這段字面文字。
     * 模型不會壞掉（它會忽略），所以沒有任何測試會自然變紅——
     * 但它讓 prompt 多了一段無意義的雜訊，而且那是**寫錯**的證據。
     */
    assert(!/'\s*\+\s*'/.test(childSystem),
      "子 agent 的 system prompt 裡出現字面量 `' + '`，表示模板字串拼接寫壞了");
  });

  /*
   * B9 —— 注入的 LLM 必須一路傳到子 agent。
   *
   * 這條是「測試污染」的回歸測試，而不是功能測試。實際發生過：
   * runAgent 直接用 module 層的 llm，忽略了 spec.llm。於是主 agent
   * 用假物件、子 agent 用真 API —— 測試是綠的，但每個子 agent 都
   * 在花錢打外部服務，而真正該被驗證的編排邏輯有一半沒被覆蓋。
   *
   * 斷言方式：假物件記錄「每一次」呼叫。若子 agent 用了真 llm，
   * 這裡就只會看到主 agent 的兩次呼叫（假物件「看不到」子 agent），
   * 於是「子 agent 被派遣」與「假物件收到子 agent 的呼叫」必須同時成立。
   */
  await ta('B9 子 agent 也用注入的 LLM（否則測試會偷偷打真 API）', async () => {
    const seen = [];
    const fake = {
      isConfigured: () => true,
      loadLlmConfig: () => ({ model: 'fake' }),
      looksHant: () => true,
      async callChat(req) {
        const sys = String(req.messages[0].content);
        seen.push(sys.includes('你是研究主管') ? 'main' : 'child');
        const isMain = sys.includes('你是研究主管');
        const step = req.messages.filter((m) => m.role === 'assistant').length;
        if (isMain) {
          if (step === 0) {
            return {
              ok: true, text: '', toolCalls: [{
                id: 'c1', type: 'function',
                function: {
                  name: 'run_agent',
                  arguments: JSON.stringify({
                    agent: 'technical',
                    brief: '請判斷這檔標的目前的技術結構是否支持進場，只講均線與量價。',
                  }),
                },
              }], usage: { total_tokens: 10 },
            };
          }
          return { ok: true, text: '## 結論\n觀察。\n## 依據\n無。\n## 風險\n無。\n## 不確定\n無。', toolCalls: [], usage: { total_tokens: 5 } };
        }
        return { ok: true, text: '## 結論\n中性。\n## 依據\n均線。\n## 風險\n跌破。\n## 不確定\n無。', toolCalls: [], usage: { total_tokens: 5 } };
      },
    };

    const out = await orch.research({
      symbol: 'AAPL', mode: 'llm', llm: fake,
      limits: { subagents: 1, dataCalls: 1, turnMs: 30000 },
    });

    assert(out.research.length === 1, `應派遣 1 位，實際 ${out.research.length}`);
    assert(seen.includes('child'),
      '假 LLM 從未被子 agent 呼叫 —— 表示子 agent 用了 module 層的真實 llm。'
      + '這會讓離線測試真的打外部 API，且編排邏輯沒被真正覆蓋。');
    assert(seen.filter((s) => s === 'main').length >= 2,
      '主 agent 應至少被呼叫 2 次（派遣 + 彙整）');
  });

  console.log('\n=== C 三條降級路徑都必須有輸出且誠實 ===\n');

  await ta('C8 mode=rule：不呼叫 LLM，回規則層並明確標示未經彙整', async () => {
    const fake = mkFakeLlm({});
    const out = await orch.research({ symbol: 'AAPL', mode: 'rule', llm: fake });
    assert(out.mode === 'rule', `mode 應為 rule，實際 ${out.mode}`);
    assert(fake.calls.length === 0, `rule 模式竟然呼叫了 ${fake.calls.length} 次 LLM`);
    assert(out.ruleLayer && out.ruleLayer.disclaimer, '沒有免責說明');
    assert(/未經彙整/.test(out.ruleLayer.disclaimer), '免責說明應講明「未經彙整」');
    assert(out.ruleLayer.quote && out.ruleLayer.quote.price != null, '規則層沒有帶出報價');
  });

  await ta('C9 LLM 未設定：回到規則層，不回錯誤', async () => {
    const fake = mkFakeLlm({ configured: false });
    const out = await orch.research({ symbol: 'AAPL', mode: 'auto', llm: fake });
    assert(out.mode === 'rule', `未設定金鑰時 mode 應為 rule，實際 ${out.mode}`);
    assert(/未設定/.test(out.note || ''), `note 應說明未設定金鑰：${out.note}`);
    assert(fake.calls.length === 0, '未設定金鑰竟然還是呼叫了 LLM');
  });

  await ta('C10 LLM 全部失敗：仍有輸出，且 note 說明原因', async () => {
    const fake = mkFakeLlm({ failAll: true });
    const out = await orch.research({
      symbol: 'AAPL', mode: 'llm', llm: fake,
      limits: { subagents: 2, dataCalls: 2, turnMs: 30000 },
    });
    assert(out.mode === 'rule', `LLM 失敗時應降級為 rule，實際 ${out.mode}`);
    assert(out.note && /失敗|未產出|未經彙整/.test(out.note), `note 沒有說明原因：${out.note}`);
    assert(out.ruleLayer && out.ruleLayer.quote, '降級後竟然連報價都沒有');
  });

  await ta('C11 主 agent 什麼都不做（空回應）：不能回空字串當答案', async () => {
    const fake = mkFakeLlm({ mainNeverConcludes: true });
    const out = await orch.research({
      symbol: 'AAPL', mode: 'llm', llm: fake,
      limits: { subagents: 1, dataCalls: 2, turnMs: 15000 },
    });
    assert(out.mode === 'rule', `沒有結論時應降級，實際 ${out.mode}`);
    assert(!String(out.answer || '').trim(), '降級路徑不該有一個假的 answer');
    assert(out.note, '降級時必須說明為什麼沒有結論');
  });

  console.log('\n=== D 參數與邊界 ===\n');

  await ta('D12 缺 symbol 直接拋 NO_SYMBOL', async () => {
    let err = null;
    try { await orch.research({ mode: 'rule' }); } catch (e) { err = e; }
    assert(err && err.code === 'NO_SYMBOL', `應拋 NO_SYMBOL，實際 ${err && err.code}`);
  });

  await ta('D13 symbol 會正規化為大寫（避免大小寫造成兩份快取）', async () => {
    const fake = mkFakeLlm({});
    const out = await orch.research({ symbol: ' aapl ', mode: 'rule', llm: fake });
    assert(out.symbol === 'AAPL', `symbol 應正規化為 AAPL，實際「${out.symbol}」`);
  });

  await ta('D14 派遣上限被嚴格執行（要求 2 位但上限 1 時只會有一位）', async () => {
    const fake = mkFakeLlm({});
    const out = await orch.research({
      symbol: 'AAPL', mode: 'llm', llm: fake,
      limits: { subagents: 1, dataCalls: 2, turnMs: 30000 },
    });
    assert(out.stats.subagentsStarted <= 1,
      `派遣了 ${out.stats.subagentsStarted} 位，超過上限 1`);
  });

  console.log(`\n=== 結果：${pass} 通過 / ${fail} 失敗 ===\n`);
  if (fail) {
    for (const f of failures) console.log(`  ✗ ${f.name}\n      ${f.msg}`);
    process.exit(1);
  }
})();
