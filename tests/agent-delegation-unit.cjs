#!/usr/bin/env node
'use strict';

/**
 * 委派機制 — 契約測試（全離線）
 * ==============================
 *
 * 執行：node tests/agent-delegation-unit.cjs
 *
 * ── 為什麼要專門測「委派」而不是只測 agent 能不能跑 ──────────────
 *
 * 多智能體的成本風險**全部集中在委派這一層**，而不是在各個 agent 裡。
 * 一個 agent 再怎麼亂花，上限就是它自己的步數；但委派可以放大：
 *
 *   主 agent 派 3 個 → 每個各打 5 次上游 = 15 次
 *   若委派能巢狀，3 × 3 × 5 = 45 次
 *
 * 而本專案踩過 Yahoo 403，正是「一次請求打了幾百次上游」造成的。
 * 所以這裡逐項驗證四個約束真的成立：
 *
 *   ① 白名單：不能派遣不存在的研究員
 *   ② 預算：派遣數與資料呼叫數都不能超額
 *   ③ 不巢狀：子 agent 的工具清單裡沒有 run_agent
 *   ④ 失敗降級：子 agent 失敗不會讓整個回合拋錯
 *
 * 這些都是「不看輸出看不出來」的性質 —— 超額派遣在畫面上只表現為
 * 「這次跑得比較慢」，不會有任何錯誤訊息。所以必須用測試釘住。
 */

const path = require('path');

const ROOT = path.join(__dirname, '..');
const { createTurn, Semaphore, limitDataTools } = require(path.join(ROOT, 'lib/agents/delegation'));
const { defineTool, ToolRefusalError } = require(path.join(ROOT, 'lib/agents/tools'));

let pass = 0;
let fail = 0;
const failures = [];

function t(name, fn) {
  try {
    fn();
    pass++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail++;
    failures.push({ name, msg: e.message });
    console.log(`  ✗ ${name}`);
    console.log(`      ${e.message}`);
  }
}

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

/* ---- 測試替身 ---- */

function mkAgent(name, opts) {
  return {
    name,
    label: name,
    description: `${name} 的說明文字足夠長`,
    tier: (opts && opts.tier) || 'quick',
    steps: (opts && opts.steps) || 2,
    prompt: `你是 ${name}。`,
    resolvedTools: (opts && opts.tools) || ['echo'],
  };
}

function mkEchoTool(counter, opts) {
  return defineTool({
    name: 'echo',
    kind: (opts && opts.kind) || 'data',
    description: '測試用的假工具，回傳傳入的值',
    params: { v: { type: 'string', required: false, max: 50 } },
    run({ v }) {
      if (counter) counter.n++;
      return { echo: v || 'ok', n: counter ? counter.n : 0 };
    },
  });
}

(async () => {
  console.log('\n=== A 白名單：只能派遣已宣告的研究員 ===\n');

  await ta('A1 未宣告的 agent 名不在白名單裡（enum 由名單產生）', async () => {
    const turn = createTurn({
      agents: [mkAgent('technical'), mkAgent('news')],
      dataTools: [mkEchoTool()],
      coreTools: [],
      limits: { subagents: 2, dataCalls: 2 },
    });
    const runAgentTool = turn.mainTools().find((x) => x.name === 'run_agent');
    assert(runAgentTool, '主 agent 的工具清單裡沒有 run_agent');
    const schema = runAgentTool.toOpenAI().function.parameters;
    const en = schema.properties.agent.enum;
    assert(Array.isArray(en), 'agent 參數沒有 enum —— 模型可以幻想任何名字');
    assert(en.includes('technical') && en.includes('news'), `enum 少了已宣告的名稱：${en}`);
    assert(!en.includes('macro'), 'enum 竟然包含未宣告的 macro');
  });

  await ta('A2 沒有 agent 時不提供 run_agent（不是提供一個空殼）', async () => {
    const turn = createTurn({ agents: [], dataTools: [mkEchoTool()], coreTools: [], limits: {} });
    const has = turn.mainTools().some((x) => x.name === 'run_agent');
    assert(!has, '沒有 agent 卻仍提供 run_agent，呼叫後只會拿到一個沒用的錯誤');
  });

  await ta('A3 brief 有長度下限（防止「請研究一下」這種空 brief）', async () => {
    const turn = createTurn({
      agents: [mkAgent('technical')],
      dataTools: [mkEchoTool()], coreTools: [], limits: {},
    });
    const tool = turn.mainTools().find((x) => x.name === 'run_agent');
    const r = tool.validate({ agent: 'technical', brief: '短' });
    assert(!r.ok, '過短的 brief 竟然通過驗證');
    assert(/至少/.test(r.error), `錯誤訊息應說明長度下限：${r.error}`);
  });

  console.log('\n=== B 預算：派遣數與資料呼叫數都不能超額 ===\n');

  await ta('B4 派遣數超過上限會被拒絕（且訊息可執行）', async () => {
    const turn = createTurn({
      agents: [mkAgent('technical'), mkAgent('news')],
      dataTools: [mkEchoTool()], coreTools: [],
      limits: { subagents: 1, dataCalls: 5, turnMs: 5000 },
    });
    const runAgentTool = turn.mainTools().find((x) => x.name === 'run_agent');
    /* 第一次派遣會進去（然後因為沒有 LLM 而很快失敗），
       第二次必須在「進入」之前就被擋下。 */
    try {
      await runAgentTool.run({ agent: 'technical', brief: '這是一段足夠長的 brief 內容用於測試' }, {});
    } catch { /* 子 agent 內部失敗不影響這條斷言 */ }

    let err = null;
    try {
      await runAgentTool.run({ agent: 'news', brief: '這是一段足夠長的 brief 內容用於測試' }, {});
    } catch (e) { err = e; }
    assert(err, '超過派遣上限竟然沒有拋錯');
    assert(/上限/.test(err.message), `訊息應說明已達上限：${err.message}`);
  });

  await ta('B5 Semaphore 真的把併發壓在 limit 以下（不是只有計數）', async () => {
    const sem = new Semaphore(2);
    let live = 0;
    let peak = 0;
    const job = () => sem.with(async () => {
      live++;
      peak = Math.max(peak, live);
      await new Promise((r) => setTimeout(r, 20));
      live--;
    });
    await Promise.all(Array.from({ length: 8 }, job));
    assert(peak <= 2, `併發峰值 ${peak} 超過上限 2`);
    assert(peak >= 2, `併發峰值只有 ${peak}，Semaphore 可能把所有工作序列化了`);
  });

  await ta('B6 完成的工作把許可「直接移交」，不會出現許可短暫變多的縫隙', async () => {
    const sem = new Semaphore(1);
    let live = 0;
    let peak = 0;
    const job = (ms) => sem.with(async () => {
      live++;
      peak = Math.max(peak, live);
      await new Promise((r) => setTimeout(r, ms));
      live--;
    });
    /* 長短交錯：若實作是「先釋放再讓別人競爭」，這裡會看到 peak=2 */
    await Promise.all([job(30), job(5), job(5), job(5)]);
    assert(peak === 1, `併發峰值 ${peak}，許可移交有縫隙`);
  });

  await ta('B7 只有 data 工具佔用呼叫額度，core 工具不佔', async () => {
    const counter = { n: 0 };
    const dataTool = mkEchoTool(counter, { kind: 'data' });
    const coreTool = defineTool({
      name: 'calc',
      kind: 'core',
      description: '測試用的純計算工具，不應佔用資料額度',
      params: {},
      run() { return { ok: true }; },
    });
    const wrapped = limitDataTools([dataTool, coreTool], new Semaphore(1));
    const wData = wrapped.find((x) => x.name === 'echo');
    const wCore = wrapped.find((x) => x.name === 'calc');
    /* core 應該被原樣返回（同一個物件），data 則被包裝 */
    assert(wCore === coreTool, 'core 工具被包裝了 —— 它不該佔用資料額度');
    assert(wData !== dataTool, 'data 工具沒有被包裝 —— 額度會失效');
  });

  console.log('\n=== C 不巢狀：子 agent 拿不到 run_agent ===\n');

  await ta('C8 主 agent 有 run_agent，但子 agent 的工具集裡沒有', async () => {
    const turn = createTurn({
      agents: [mkAgent('technical')],
      dataTools: [mkEchoTool()], coreTools: [],
      limits: { subagents: 2, dataCalls: 3 },
    });
    const mainNames = turn.mainTools().map((x) => x.name);
    assert(mainNames.includes('run_agent'), '主 agent 沒有 run_agent');

    /*
     * 子 agent 的工具集在 delegation.js 裡是從 allTools（data+core）挑，
     * 而 run_agent 是 mainTools() 才加上去的 —— 結構上就不可能給到子 agent。
     * 這裡用行為驗證：派遣一次，確認記錄裡的工具呼叫不含 run_agent。
     */
    const tool = turn.mainTools().find((x) => x.name === 'run_agent');
    try {
      await tool.run({ agent: 'technical', brief: '這是一段足夠長的 brief 內容用於測試巢狀' }, {});
    } catch { /* 預期失敗 */ }
    const rec = turn.runs[0];
    assert(rec, '沒有產生派遣記錄');
    const nested = (rec.toolCalls || []).filter((c) => c.name === 'run_agent');
    assert(nested.length === 0, `子 agent 竟然呼叫了 run_agent（${nested.length} 次）—— 委派可以巢狀`);
  });

  console.log('\n=== D 失敗降級：子 agent 失敗不拖垮回合 ===\n');

  await ta('D9 子 agent 失敗 → 丟出 ToolRefusalError（可被 loop 包成工具錯誤）', async () => {
    const turn = createTurn({
      agents: [mkAgent('technical')],
      dataTools: [mkEchoTool()], coreTools: [],
      limits: { subagents: 2, dataCalls: 2, turnMs: 3000 },
    });
    const tool = turn.mainTools().find((x) => x.name === 'run_agent');
    let err = null;
    try {
      /* 沒有 LLM apiKey 時 runAgent 會回 failed → delegate 應轉成 ToolRefusalError */
      await tool.run({ agent: 'technical', brief: '這是一段足夠長的 brief 內容用於測試失敗' }, {});
    } catch (e) { err = e; }

    /*
     * 兩種可接受的結果：
     *   · ToolRefusalError（明確失敗，被降級成工具錯誤）
     *   · 成功回傳（若環境有 apiKey 且模型剛好直接作答）
     * 不可接受的是「拋出非 ToolRefusalError 的例外」—— 那會穿透 loop
     * 的 try/catch，變成整個請求 500。
     */
    if (err) {
      assert(err instanceof ToolRefusalError || err.name === 'ToolRefusalError',
        `拋出的不是 ToolRefusalError，而是 ${err.name}：${err.message}`);
    }
  });

  await ta('D10 派遣記錄一定留下（成功或失敗都要有），失敗帶錯誤原因', async () => {
    const turn = createTurn({
      agents: [mkAgent('technical')],
      dataTools: [mkEchoTool()], coreTools: [],
      limits: { subagents: 2, dataCalls: 2, turnMs: 3000 },
    });
    const tool = turn.mainTools().find((x) => x.name === 'run_agent');
    try {
      await tool.run({ agent: 'technical', brief: '這是一段足夠長的 brief 內容用於測試記錄' }, {});
    } catch { /* 忽略 */ }

    const rec = turn.runs[0];
    assert(rec, '派遣竟然沒有留下記錄 —— 使用者無從知道問過誰');
    assert(typeof rec.ms === 'number' && rec.ms >= 0, '記錄沒有耗時');
    assert(['completed', 'capped', 'failed'].includes(rec.status),
      `記錄狀態不合法：${rec.status}`);
    if (rec.status === 'failed') {
      assert(rec.error && rec.error.message, '失敗的記錄沒有錯誤原因');
    }
  });

  console.log('\n=== E 統計與觀測 ===\n');

  await ta('E11 stats() 反映真實的派遣數與上限', async () => {
    const turn = createTurn({
      agents: [mkAgent('technical')],
      dataTools: [mkEchoTool()], coreTools: [],
      limits: { subagents: 2, dataCalls: 5, turnMs: 10000 },
    });
    const s = turn.stats();
    assert(s.subagentsLimit === 2, `subagentsLimit 應為 2，實際 ${s.subagentsLimit}`);
    assert(s.dataCallsLimit === 5, `dataCallsLimit 應為 5，實際 ${s.dataCallsLimit}`);
    assert(s.subagentsStarted === 0, '尚未派遣就已計數');
    assert(typeof s.elapsedMs === 'number', 'elapsedMs 不是數字');
  });

  console.log('\n=== F 參數驗證（防模型亂傳）===\n');

  await ta('F12 數字參數超出範圍會被拒絕', async () => {
    const tool = defineTool({
      name: 'numtest',
      description: '測試數字範圍驗證的工具定義',
      params: { n: { type: 'number', required: true, min: 1, max: 10 } },
      run: ({ n }) => ({ n }),
    });
    const bad = tool.validate({ n: 99 });
    assert(!bad.ok, '超出上限竟然通過');
    const good = tool.validate({ n: 5 });
    assert(good.ok, `合法值被拒：${good.error}`);
  });

  await ta('F13 必填參數缺失會被拒絕並指名', async () => {
    const tool = defineTool({
      name: 'reqtest',
      description: '測試必填參數驗證的工具定義',
      params: { symbol: { type: 'string', required: true } },
      run: ({ symbol }) => ({ symbol }),
    });
    const r = tool.validate({});
    assert(!r.ok && /symbol/.test(r.error), `訊息應指名 symbol：${r.error}`);
  });

  await ta('F14 未宣告的參數被忽略（不會意外傳進工具）', async () => {
    let received = null;
    const tool = defineTool({
      name: 'stricttest',
      description: '測試多餘參數不會傳入工具定義',
      params: { a: { type: 'string', required: false } },
      run: (args) => { received = args; return {}; },
    });
    await tool.run({ a: 'x', evil: 'DROP TABLE' }, {});
    assert(received && !('evil' in received), '未宣告的參數被傳進工具了');
    assert(received.a === 'x', '合法參數遺失');
  });

  console.log(`\n=== 結果：${pass} 通過 / ${fail} 失敗 ===\n`);
  if (fail) {
    for (const f of failures) console.log(`  ✗ ${f.name}\n      ${f.msg}`);
    process.exit(1);
  }
})();
