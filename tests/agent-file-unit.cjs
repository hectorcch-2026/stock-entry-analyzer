#!/usr/bin/env node
'use strict';

/**
 * Agent 定義檔解析 — 契約測試（全離線、零依賴）
 * ==============================================
 *
 * 執行：node tests/agent-file-unit.cjs
 *
 * ── 這支測試在防什麼 ──────────────────────────────────────
 *
 * 本專案已經吃過三次「算好了但被靜默丟棄」的虧（analyzer 的 snapshot
 * 白名單）。Agent 定義檔有一個完全同構的風險：
 *
 *   使用者把 `tools` 打成 `tool`，寬容的 parser 默默忽略，
 *   於是那個研究員**沒有工具可用**。它還是會跑、還是會產出一份
 *   像樣的報告 —— 但報告裡全是模型的記憶，不是查到的資料。
 *
 * 這種失敗比直接報錯危險得多，因為輸出看起來完全正常。
 * 所以這裡逐項驗證「錯誤的定義一定會被擋下且訊息可定位」。
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const {
  parseAgentFile, resolveTools, toolMatches, AgentFileError,
} = require(path.join(ROOT, 'lib/agents/agent-file'));
const { loadAgents, resetCache } = require(path.join(ROOT, 'lib/agents/catalog'));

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

function throws(name, fn, re) {
  t(name, () => {
    let err = null;
    try { fn(); } catch (e) { err = e; }
    if (!err) throw new Error('預期拋錯，但沒有拋');
    if (!(err instanceof AgentFileError)) {
      throw new Error(`拋出的不是 AgentFileError，而是 ${err.name}: ${err.message}`);
    }
    if (re && !re.test(err.message)) {
      throw new Error(`訊息不符預期。實際：${err.message}`);
    }
  });
}

/** 組一份合法的 agent 檔，再用 overrides 改壞某一處 */
function md(overrides) {
  const f = {
    name: 'technical',
    label: '技術面研究',
    description: '負責均線結構與量價關係的判斷',
    tier: 'deep',
    tools: '[quote, price_*]',
    steps: '6',
    body: '你是技術面研究員。',
    ...overrides,
  };
  /*
   * ⚠ 這裡刻意**不**寫死六個已知鍵，而是走 overrides 的 key。
   * 第一版寫死 ['name','label',...]，於是 B1 傳進來的 `tool`（打錯字的
   * tools）根本沒被輸出到檔案裡，parser 當然不會報錯 —— 測試因此
   * 「通過一次假的失敗情境」。測試自己出錯比程式出錯更難察覺，
   * 因為它會給出錯誤的信心。
   */
  const lines = ['---'];
  for (const k of Object.keys(f)) {
    if (k === 'body') continue;
    if (f[k] === undefined) continue;
    lines.push(`${k}: ${f[k]}`);
  }
  lines.push('---', f.body);
  return lines.join('\n');
}

console.log('\n=== A 合法定義：每個欄位都要正確落地 ===\n');

t('A1 全部欄位都解析出來（含陣列與數字轉型）', () => {
  const a = parseAgentFile('t.md', md({}));
  const want = {
    name: 'technical',
    label: '技術面研究',
    description: '負責均線結構與量價關係的判斷',
    tier: 'deep',
    steps: 6,
  };
  for (const [k, v] of Object.entries(want)) {
    if (a[k] !== v) throw new Error(`${k} 應為 ${JSON.stringify(v)}，實際 ${JSON.stringify(a[k])}`);
  }
  if (JSON.stringify(a.tools) !== JSON.stringify(['quote', 'price_*'])) {
    throw new Error(`tools 應為 [quote, price_*]，實際 ${JSON.stringify(a.tools)}`);
  }
  if (a.prompt !== '你是技術面研究員。') throw new Error(`prompt 不符：${a.prompt}`);
});

t('A2 省略選填欄位時有正確預設（tier=quick、steps=8、tools=[]）', () => {
  const a = parseAgentFile('t.md', md({ tier: undefined, steps: undefined, tools: undefined }));
  if (a.tier !== 'quick') throw new Error(`tier 預設應為 quick，實際 ${a.tier}`);
  if (a.steps !== 8) throw new Error(`steps 預設應為 8，實際 ${a.steps}`);
  if (!Array.isArray(a.tools) || a.tools.length !== 0) throw new Error('tools 預設應為空陣列');
});

t('A3 label 省略時退回 name（不是 undefined）', () => {
  const a = parseAgentFile('t.md', md({ label: undefined }));
  if (a.label !== 'technical') throw new Error(`label 應退回 name，實際 ${a.label}`);
});

t('A4 容許前導空白（縮排是最常見的無心之過）', () => {
  const text = '---\n  name: a\n  label: ab\n  description: 一二三四五六七八九十\n---\nbody';
  const a = parseAgentFile('t.md', text);
  if (a.name !== 'a') throw new Error(`name 應為 a，實際 ${a.name}`);
});

t('A5 CRLF 檔案可正常解析', () => {
  const a = parseAgentFile('t.md', md({}).replace(/\n/g, '\r\n'));
  if (a.name !== 'technical') throw new Error('CRLF 解析失敗');
});

console.log('\n=== B 錯誤定義必須被擋下（且訊息可定位）===\n');

throws('B1 未知鍵（tools 打成 tool）→ 指名可用鍵',
  () => parseAgentFile('t.md', md({ tools: undefined, tool: '[quote]' })),
  /未知的鍵「tool」/);

throws('B2 重複鍵 → 指出第幾行',
  () => parseAgentFile('t.md', '---\nname: a\nname: b\nlabel: ab\ndescription: 一二三四五六七八九十\n---\nbody'),
  /重複設定/);

throws('B3 缺少 description → 說明它是主 agent 的唯一依據',
  () => parseAgentFile('t.md', md({ description: undefined })),
  /缺少必填鍵「description」/);

throws('B4 缺少 name', () => parseAgentFile('t.md', md({ name: undefined })), /缺少必填鍵「name」/);

throws('B5 沒有開頭的 ---', () => parseAgentFile('t.md', 'name: a\n---\nbody'), /必須以/);

throws('B6 沒有結尾的 ---', () => parseAgentFile('t.md', '---\nname: a\nbody'), /沒有結尾/);

throws('B7 本文為空（提示詞不能空）', () => parseAgentFile('t.md', md({ body: '' })), /沒有內容/);

throws('B8 name 含大寫或空白', () => parseAgentFile('t.md', md({ name: 'Bad Name' })), /不合法/);

throws('B9 tier 不是 deep/quick', () => parseAgentFile('t.md', md({ tier: 'medium' })), /只能是 deep 或 quick/);

throws('B10 steps 不是數字', () => parseAgentFile('t.md', md({ steps: 'many' })), /必須是整數/);

throws('B11 steps 超出上限', () => parseAgentFile('t.md', md({ steps: '999' })), /介於 1/);

throws('B12 tools 不是陣列（少了中括號）', () => parseAgentFile('t.md', md({ tools: 'quote, price' })), /必須是陣列/);

throws('B13 陣列中有空項目（多打逗號）',
  () => parseAgentFile('t.md', md({ tools: '[quote,,price]' })), /空項目/);

throws('B14 description 過短（無法讓主 agent 判斷）',
  () => parseAgentFile('t.md', md({ description: '很短' })), /長度必須介於/);

console.log('\n=== C 工具樣式解析 ===\n');

t('C1 精確名稱可匹配', () => {
  if (!toolMatches('quote', 'quote')) throw new Error('quote 應匹配 quote');
  if (toolMatches('quote', 'quotes')) throw new Error('quote 不應匹配 quotes');
});

t('C2 前綴萬用字元可匹配多個', () => {
  if (!toolMatches('price_*', 'price_history')) throw new Error('price_* 應匹配 price_history');
  if (!toolMatches('price_*', 'price_quote')) throw new Error('price_* 應匹配 price_quote');
  if (toolMatches('price_*', 'quote')) throw new Error('price_* 不應匹配 quote');
});

t('C3 resolveTools 展開樣式並去重', () => {
  const a = { name: 'x', tools: ['quote', 'price_*', 'quote'] };
  const got = resolveTools(a, ['quote', 'price_history', 'news']);
  const uniq = [...new Set(got)];
  if (got.length !== uniq.length) throw new Error(`有重複：${JSON.stringify(got)}`);
  if (!got.includes('quote') || !got.includes('price_history')) {
    throw new Error(`展開結果不對：${JSON.stringify(got)}`);
  }
});

throws('C4 宣告不存在的工具 → 拋錯而不是默默少給',
  () => resolveTools({ name: 'x', tools: ['nope'] }, ['quote']),
  /不存在/);

console.log('\n=== D 內建定義檔全部可載入 ===\n');

t('D1 lib/agents/defs 下每個 .md 都能解析', () => {
  resetCache();
  const agents = loadAgents({ toolNames: ['quote', 'kline_signals', 'price_history', 'statements', 'news', 'market_regime', 'position_size', 'exit_plan'], refresh: true });
  if (!Array.isArray(agents) || agents.length < 4) {
    throw new Error(`內建 agent 太少（${agents ? agents.length : 0}），應至少 4 個`);
  }
  for (const a of agents) {
    if (!a.name || !a.prompt || !a.description) {
      throw new Error(`agent ${a.name || '(無名)'} 缺必要欄位`);
    }
  }
});

t('D2 每個內建 agent 宣告的工具都真實存在（不是幻想）', () => {
  const names = ['quote', 'kline_signals', 'price_history', 'statements', 'news', 'market_regime', 'position_size', 'exit_plan'];
  const agents = loadAgents({ toolNames: names, refresh: true });
  for (const a of agents) {
    for (const tn of a.resolvedTools) {
      if (!names.includes(tn)) throw new Error(`${a.name} 用到不存在的工具 ${tn}`);
    }
  }
});

t('D3 至少有一個 deep 與一個 quick（tier 影響預算，不能全部同一級）', () => {
  const agents = loadAgents({ toolNames: ['quote', 'kline_signals', 'price_history', 'statements', 'news', 'market_regime', 'position_size', 'exit_plan'], refresh: true });
  const tiers = new Set(agents.map((a) => a.tier));
  if (!tiers.has('deep') || !tiers.has('quick')) {
    throw new Error(`tier 分佈不對：${[...tiers].join(',')}`);
  }
});

t('D4 name 不重複（重複會讓白名單行為取決於 Map 插入序）', () => {
  const agents = loadAgents({ toolNames: ['quote', 'kline_signals', 'price_history', 'statements', 'news', 'market_regime', 'position_size', 'exit_plan'], refresh: true });
  const seen = new Set();
  for (const a of agents) {
    if (seen.has(a.name)) throw new Error(`重複的 agent 名稱：${a.name}`);
    seen.add(a.name);
  }
});

t('D5 每個 agent 的 description 長度在可用範圍（10–400）', () => {
  const agents = loadAgents({ toolNames: ['quote', 'kline_signals', 'price_history', 'statements', 'news', 'market_regime', 'position_size', 'exit_plan'], refresh: true });
  for (const a of agents) {
    if (a.description.length < 10 || a.description.length > 400) {
      throw new Error(`${a.name} 的 description 長度 ${a.description.length} 超範圍`);
    }
  }
});

console.log(`\n=== 結果：${pass} 通過 / ${fail} 失敗 ===\n`);
if (fail) {
  for (const f of failures) console.log(`  ✗ ${f.name}\n      ${f.msg}`);
  process.exit(1);
}
