'use strict';

/**
 * Agent 檔解析器（Markdown + `---` frontmatter）
 * ==============================================
 *
 * 移植自 TauricResearch/TradingAgents 的 `src/agents/agent-file.ts`，
 * 但**沒有引入 zod**（本專案零 runtime 依賴），改用約 90 行手寫驗證。
 *
 * ── 為什麼要保留「Markdown 檔」而不是改成 JS 物件 ─────────────
 *
 * 上游把 agent 放在 `~/.tauric/.../agents/*.md`，理由是「加一個 agent
 * 不用改程式」。這個好處值得保留：agent 的內容本質上是**提示詞**，
 * 提示詞的迭代頻率遠高於程式碼，而把它放進 .js 會讓每次調整措辭
 * 都變成一次程式碼變更（要跑 lint、要 review 邏輯）。
 *
 * ── 為什麼語法要「小且嚴」────────────────────────────────
 *
 * 上游原文：an unknown key, a repeated key or any other syntax is an
 * error that names the file and line, never a guess.
 *
 * 這條原則比它看起來重要。frontmatter 是給人寫的，而人會打錯字：
 * 把 `tools` 寫成 `tool` 時，寬容的 parser 會默默忽略，於是那個
 * agent 沒有工具可用 —— 它還是會跑、還是會產出報告，只是報告裡
 * 全是模型的記憶而不是查到的資料。這種失敗模式比直接報錯危險得多，
 * 因為**輸出看起來完全正常**。
 *
 * 所以這裡對未知鍵、重複鍵、型別錯誤一律拋錯，且訊息帶檔名與行號。
 */

/* 上限與預設值。數字與上游 contracts/limits.ts 對齊，但獨立宣告，
   避免兩邊耦合（本專案的 agent 數量比上游少得多）。 */
const LIMITS = {
  STEPS_DEFAULT: 8,
  STEPS_MAX: 40,
  LABEL_MIN: 2,
  LABEL_MAX: 40,
  DESC_MIN: 10,
  DESC_MAX: 400,
};

/**
 * agent 名稱：小寫字母開頭，只允許小寫字母、數字、- 與 _。
 *
 * 這同時是**工具參數的白名單來源**（見 delegation.js 的 run_agent），
 * 所以格式必須嚴格：名稱會進到 `z.enum(names)` 等效的比對裡，
 * 也會被當成 run id 的一段（`turn.agent.1`）。
 */
const NAME_RE = /^[a-z][a-z0-9_-]*$/;

/** 工具名稱或樣式：`price_*` 這種前綴萬用字元是允許的。 */
const TOOL_RE = /^[a-z*][a-z0-9_*]*$/;

class AgentFileError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AgentFileError';
  }
}

/**
 * 切出 frontmatter 與本文。
 *
 * 刻意不做「找不到 --- 就當成沒有設定」這種容錯：
 * 沒有 frontmatter 的 agent 檔一定是寫錯了（名稱從哪來？），
 * 而默默接受會產生一個 name 為 undefined 的 agent。
 */
function split(file, text) {
  const lines = String(text == null ? '' : text).replace(/\r\n/g, '\n').split('\n');
  if (lines[0] !== '---') {
    throw new AgentFileError(`${file}: 必須以 ` + '`---`' + ` 開頭（第一行目前是「${String(lines[0] || '').slice(0, 40)}」）`);
  }
  const end = lines.indexOf('---', 1);
  if (end < 0) {
    throw new AgentFileError(`${file}: 設定區塊沒有結尾的 ` + '`---`');
  }

  const fields = {};
  const types = [];   // 記錄哪些鍵是陣列，交由驗證階段判斷

  for (let i = 1; i < end; i++) {
    const line = lines[i];
    if (!line.trim()) continue;

    /*
     * 只接受 `key: value`，且 key 僅小寫與底線。
     *
     * 不支援巢狀、不支援多行值、不支援引號。這些都是 YAML 的功能，
     * 而 YAML 的完整語法（錨點、多文件、tab 縮排規則）實作成本遠高於
     * 手寫 parser 的好處 —— 上游也是基於同樣理由自訂了這個小語法。
     *
     * ── 一處刻意與上游不同：容許前導空白 ──────────────────
     * 上游用 `^([a-z_]+): (.+)$`，縮排一格的 `  tools: [a]` 會直接報錯。
     * 這裡改成 `^\s*`。理由：縮排是打檔案時**最常見的無心之過**，
     * 而它不會造成任何語意模糊 —— 縮排與否讀起來是同一件事。
     *
     * 嚴格的價值在於「未知鍵／重複鍵／型別錯」這些**會靜默改變行為**
     * 的情況（見檔頭說明），不在於處罰空白。兩者混為一談只會讓
     * 使用者覺得工具在找麻煩，進而少用。真正的巢狀結構（`- item`）
     * 仍然會被下面這行擋掉。
     */
    const m = /^\s*([a-z_]+): (.+)$/.exec(line);
    if (!m) {
      throw new AgentFileError(`${file}:${i + 1}: 應為「key: value」格式，實際是「${line.slice(0, 60)}」`);
    }
    const [, key, raw] = m;
    if (key in fields) {
      throw new AgentFileError(`${file}:${i + 1}: 鍵「${key}」重複設定`);
    }

    const value = raw.trim();
    if (/^\[.*\]$/.test(value)) {
      const inner = value.slice(1, -1).trim();
      const items = inner ? inner.split(',').map((s) => s.trim()) : [];
      if (items.some((s) => !s)) {
        throw new AgentFileError(`${file}:${i + 1}: 「${key}」的陣列中有空項目（多打了逗號？）`);
      }
      fields[key] = items;
      types.push(key);
    } else {
      fields[key] = value;
    }
  }

  const body = lines.slice(end + 1).join('\n').trim();
  if (!body) {
    throw new AgentFileError(`${file}: 設定區塊之後沒有內容（agent 的提示詞不能是空的）`);
  }

  return { fields, body, arrayKeys: types };
}

/**
 * 驗證並組出 AgentFile。
 * @returns {{name:string,label:string,description:string,tier:'deep'|'quick',
 *            tools:string[],skills:string[],steps:number,prompt:string}}
 */
function parseAgentFile(file, text) {
  const { fields, body, arrayKeys } = split(file, text);

  const KNOWN = new Set(['name', 'label', 'description', 'tier', 'tools', 'skills', 'steps']);
  for (const k of Object.keys(fields)) {
    if (!KNOWN.has(k)) {
      throw new AgentFileError(
        `${file}: 未知的鍵「${k}」。可用：${[...KNOWN].join(', ')}`,
      );
    }
  }

  const out = {};

  /* ---- name（必填） ---- */
  if (!fields.name) throw new AgentFileError(`${file}: 缺少必填鍵「name」`);
  if (typeof fields.name !== 'string' || !NAME_RE.test(fields.name)) {
    throw new AgentFileError(
      `${file}: name「${fields.name}」不合法，只允許小寫字母開頭、其後為小寫字母／數字／-／_`,
    );
  }
  out.name = fields.name;

  /* ---- label（選填，預設用 name） ---- */
  out.label = fields.label == null ? fields.name : fields.label;
  if (typeof out.label !== 'string' || out.label.length < LIMITS.LABEL_MIN
    || out.label.length > LIMITS.LABEL_MAX) {
    throw new AgentFileError(
      `${file}: label 長度必須介於 ${LIMITS.LABEL_MIN}–${LIMITS.LABEL_MAX} 字（目前 ${String(out.label).length}）`,
    );
  }

  /* ---- description（必填；它是主 agent 唯一的選擇依據） ---- */
  if (!fields.description) {
    throw new AgentFileError(
      `${file}: 缺少必填鍵「description」—— 主 agent 只憑這句話決定要不要找你，不能省略`,
    );
  }
  if (fields.description.length < LIMITS.DESC_MIN || fields.description.length > LIMITS.DESC_MAX) {
    throw new AgentFileError(
      `${file}: description 長度必須介於 ${LIMITS.DESC_MIN}–${LIMITS.DESC_MAX} 字（目前 ${fields.description.length}）`,
    );
  }
  out.description = fields.description;

  /* ---- tier ---- */
  const tier = fields.tier == null ? 'quick' : fields.tier;
  if (tier !== 'deep' && tier !== 'quick') {
    throw new AgentFileError(`${file}: tier 只能是 deep 或 quick（目前「${tier}」）`);
  }
  out.tier = tier;

  /* ---- tools / skills（陣列） ---- */
  for (const key of ['tools', 'skills']) {
    if (fields[key] == null) { out[key] = []; continue; }
    if (!arrayKeys.includes(key)) {
      throw new AgentFileError(`${file}: ${key} 必須是陣列，例如 [${key === 'tools' ? 'quote, statements' : 'company-snapshot'}]`);
    }
    out[key] = fields[key];
  }
  for (const t of out.tools) {
    if (!TOOL_RE.test(t)) {
      throw new AgentFileError(
        `${file}: 工具名稱「${t}」不合法，只允許小寫字母／數字／_，或 ` + '`*`' + ` 樣式（如 price_*）`,
      );
    }
  }

  /* ---- steps ---- */
  if (fields.steps == null) {
    out.steps = LIMITS.STEPS_DEFAULT;
  } else {
    if (!/^\d+$/.test(fields.steps)) {
      throw new AgentFileError(`${file}: steps 必須是整數（目前「${fields.steps}」）`);
    }
    const n = Number(fields.steps);
    if (n < 1 || n > LIMITS.STEPS_MAX) {
      throw new AgentFileError(`${file}: steps 必須介於 1–${LIMITS.STEPS_MAX}（目前 ${n}）`);
    }
    out.steps = n;
  }

  out.prompt = body;
  return out;
}

/**
 * 工具樣式比對：`price_*` 對 `price_quote`、`price_history` 成立。
 * 不含 `*` 時即精確比對。
 */
function toolMatches(pattern, name) {
  if (pattern === name) return true;
  if (!pattern.includes('*')) return false;
  const re = new RegExp('^' + pattern.split('*').map(escapeRe).join('.*') + '$');
  return re.test(name);
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 把 agent 宣告的 tools（含樣式）解析成實際的工具有哪些。 */
function resolveTools(agent, availableNames) {
  const set = new Set();
  for (const pattern of agent.tools) {
    let hit = false;
    for (const name of availableNames) {
      if (toolMatches(pattern, name)) { set.add(name); hit = true; }
    }
    if (!hit) {
      throw new AgentFileError(
        `agent「${agent.name}」宣告的工具「${pattern}」不存在（可用：${availableNames.join(', ')}）`,
      );
    }
  }
  return [...set];
}

module.exports = {
  LIMITS,
  AgentFileError,
  parseAgentFile,
  resolveTools,
  toolMatches,
};
