'use strict';

/**
 * Agent 目錄：載入、驗證、彙整
 * ============================
 *
 * 對應上游 `src/agents/catalog.ts` + `skill-dir.ts`。
 *
 * ── 載入策略：內建 + 使用者目錄，同名時使用者覆寫 ─────────────
 *
 * 內建 agent（lib/agents/defs/*.md）保證「裝好就有東西可用」，
 * 使用者目錄（AGENTS_DIR 環境變數）則允許不改程式碼就調整提示詞。
 *
 * 覆寫是**整份取代**，不是合併。合併 frontmatter 會產生「這個欄位
 * 到底來自哪個檔」的問題，而且兩份 prompt 拼起來的語意無法預測。
 *
 * ── 為什麼載入失敗要「整批」失敗而不是跳過壞檔 ────────────────
 *
 * 一個寫壞的 agent 檔若被默默跳過，主 agent 的名單裡就少一個角色，
 * 而它會**照常回答**，只是答案少了一個角度。使用者不會發現。
 * 這正是本專案在 analyzer 白名單那裡吃過的虧（靜默丟棄最難查）。
 * 所以這裡任何一個檔壞掉就整批拋錯，並指出是哪個檔案的第幾行。
 */

const fs = require('fs');
const path = require('path');

const {
  parseAgentFile, resolveTools, AgentFileError,
} = require('./agent-file');

const BUILTIN_DIR = path.join(__dirname, 'defs');

function readDir(dir, into, seen) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    if (e.code === 'ENOENT') return;
    throw e;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    const file = path.join(dir, entry.name);
    const text = fs.readFileSync(file, 'utf8');
    const agent = parseAgentFile(file, text);
    if (seen.has(agent.name)) {
      /*
       * 同名衝突必須擋。兩個 agent 都用 `technical` 會讓 run_agent 的
       * 白名單出現重複項，行為取決於 Map 的插入順序 —— 等於隨機。
       */
      throw new AgentFileError(
        `agent 名稱「${agent.name}」重複：${seen.get(agent.name)} 與 ${file}`,
      );
    }
    seen.set(agent.name, file);
    into.push({ ...agent, file });
  }
}

let cache = null;

/**
 * 載入全部 agent。
 * @param {object} [opts]
 * @param {string[]} [opts.toolNames] 可用工具名稱（用來驗證 agent 宣告的工具存在）
 * @param {boolean}  [opts.refresh]   清快取
 * @returns {Array<object>} agent 陣列（依 name 排序，輸出穩定）
 */
function loadAgents(opts) {
  const o = opts || {};
  if (cache && !o.refresh) return withToolCheck(cache, o.toolNames);

  const agents = [];
  const seen = new Map();

  readDir(BUILTIN_DIR, agents, seen);

  const userDir = process.env.AGENTS_DIR;
  if (userDir && userDir.trim()) {
    readDir(path.resolve(userDir.trim()), agents, seen);
  }

  if (!agents.length) {
    throw new AgentFileError(`找不到任何 agent 定義（內建目錄 ${BUILTIN_DIR} 是空的？）`);
  }

  agents.sort((a, b) => a.name.localeCompare(b.name));
  cache = agents;
  return withToolCheck(agents, o.toolNames);
}

/**
 * 把 agent 宣告的工具樣式解析成實際名稱。
 *
 * 分開做是因為「有哪些工具」由 research-tools 決定，而那個模組會
 * 拉起整個資料層。只解析 Markdown 的測試不該被迫載入它。
 */
function withToolCheck(agents, toolNames) {
  if (!Array.isArray(toolNames) || !toolNames.length) return agents;
  return agents.map((a) => ({ ...a, resolvedTools: resolveTools(a, toolNames) }));
}

function resetCache() {
  cache = null;
}

/** 主 agent 看到的名單（上游 agentList() 的等效） */
function renderRoster(agents) {
  return agents.map((a) => `- ${a.name}：${a.description}`).join('\n');
}

module.exports = {
  BUILTIN_DIR,
  loadAgents,
  resetCache,
  renderRoster,
};
