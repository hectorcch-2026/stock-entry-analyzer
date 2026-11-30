'use strict';

/**
 * 工具定義與註冊表
 * ================
 *
 * 對應上游 `src/tools/`（ToolSpec / ToolRegistry）與 `src/contracts/` 的
 * `defineTool`。同樣沒有引入 zod，改用一個小的 `check()` 描述約束。
 *
 * ── 這裡最重要的設計決定：`kind` 只有兩種 ──────────────────
 *
 *   'data'  → 會發出網路請求（行情、財報、新聞）
 *   'core'  → 純計算或純讀取（指標、部位換算、證據查詢）
 *
 * 這個分類不是裝飾，它決定**限流**：
 *
 *   上游把每個 data 工具用同一個 Semaphore 包起來，並把**同一批
 *   實例**交給所有子 agent，於是十個子 agent 共用一個呼叫池，
 *   而不是各自一個。這正是「委派不能放大上游負載」的機制。
 *
 * 對本專案的意義更直接：Yahoo 的 403 限流是這裡踩過的坑（全母體
 * 掃描 500×3 次請求會觸發）。如果多智能體讓每個子 agent 各自打
 * Yahoo，一個單檔研究就會變成十幾次上游請求 —— 所以沿用同一個
 * 共用池，並把預設值壓在很低（4 次）。
 *
 * ── `maxOutput` 為什麼存在 ────────────────────────────────
 *
 * 工具回傳會被塞進 LLM 的 context。一個 500 根 K 線的陣列有幾萬
 * token，一次就吃掉整個視窗，而且模型真正需要的只是「最近 20 根的
 * 摘要 + 幾個關鍵價位」。工具自己先壓縮，比事後截斷可靠 ——
 * 事後截斷會切掉尾端，而尾端常常正是最新、最相關的資料。
 */

const { AgentFileError } = require('./agent-file');

class ToolRefusalError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ToolRefusalError';
    /* 標記成「可回報給模型」：模型看得到原因，可以換個做法重試 */
    this.refusable = true;
  }
}

/**
 * 極簡的參數驗證。
 *
 * 刻意不用 JSON Schema 全套：這裡只有字串、數字、布林、列舉四種，
 * 而完整 schema 驗證又要拉一個依賴進來。`check` 回傳錯誤字串或 null。
 */
function buildParams(spec) {
  const params = spec.params || {};
  const properties = {};
  const required = [];

  for (const [name, def] of Object.entries(params)) {
    const type = def.type || 'string';
    const prop = { type, description: def.description || '' };
    if (def.enum) prop.enum = def.enum;
    if (type === 'number' || type === 'integer') {
      if (def.min != null) prop.minimum = def.min;
      if (def.max != null) prop.maximum = def.max;
    }
    if (type === 'string') {
      if (def.min != null) prop.minLength = def.min;
      if (def.max != null) prop.maxLength = def.max;
    }
    properties[name] = prop;
    if (def.required) required.push(name);
  }

  return { type: 'object', properties, required, additionalProperties: false };
}

/** 驗證一次呼叫的參數；回傳 `{ok, value}` 或 `{ok:false, error}` */
function validateArgs(spec, raw) {
  const params = spec.params || {};
  const input = raw && typeof raw === 'object' ? raw : {};
  const out = {};

  for (const [name, def] of Object.entries(params)) {
    const v = input[name];

    if (v == null || v === '') {
      if (def.required) return { ok: false, error: `缺少必填參數「${name}」` };
      continue;
    }

    const type = def.type || 'string';
    if (type === 'string') {
      if (typeof v !== 'string') return { ok: false, error: `參數「${name}」必須是字串` };
      const s = v.trim();
      if (def.min != null && s.length < def.min) {
        return { ok: false, error: `參數「${name}」至少 ${def.min} 字` };
      }
      if (def.max != null && s.length > def.max) {
        return { ok: false, error: `參數「${name}」最多 ${def.max} 字（目前 ${s.length}）` };
      }
      if (def.enum && !def.enum.includes(s)) {
        return { ok: false, error: `參數「${name}」只能是 ${def.enum.join(' / ')}` };
      }
      out[name] = s;
    } else if (type === 'number' || type === 'integer') {
      const n = typeof v === 'number' ? v : Number(v);
      if (!Number.isFinite(n)) return { ok: false, error: `參數「${name}」必須是數字` };
      if (type === 'integer' && !Number.isInteger(n)) {
        return { ok: false, error: `參數「${name}」必須是整數` };
      }
      if (def.min != null && n < def.min) return { ok: false, error: `參數「${name}」不得小於 ${def.min}` };
      if (def.max != null && n > def.max) return { ok: false, error: `參數「${name}」不得大於 ${def.max}` };
      out[name] = n;
    } else if (type === 'boolean') {
      out[name] = v === true || v === 'true';
    } else if (type === 'array') {
      if (!Array.isArray(v)) return { ok: false, error: `參數「${name}」必須是陣列` };
      out[name] = v;
    } else {
      return { ok: false, error: `未知的參數型別 ${type}` };
    }
  }

  return { ok: true, value: out };
}

/**
 * 建立一個工具。
 * @param {object} spec {name, description, kind, params, parallelSafe, run}
 */
function defineTool(spec) {
  if (!spec || !spec.name) throw new AgentFileError('defineTool: 缺少 name');
  if (!/^[a-z][a-z0-9_]*$/.test(spec.name)) {
    throw new AgentFileError(`defineTool: 工具名稱「${spec.name}」不合法（小寫字母開頭，僅小寫／數字／_）`);
  }
  if (!spec.description || spec.description.length < 10) {
    throw new AgentFileError(`defineTool(${spec.name}): description 至少 10 字——模型只憑它決定何時呼叫`);
  }
  const kind = spec.kind === 'core' ? 'core' : 'data';
  const schema = buildParams(spec);

  return {
    name: spec.name,
    description: spec.description,
    kind,
    parallelSafe: spec.parallelSafe !== false,
    /** OpenAI tools 陣列中的單一項目 */
    toOpenAI() {
      return {
        type: 'function',
        function: {
          name: spec.name,
          description: spec.description,
          parameters: schema,
        },
      };
    },
    validate(args) {
      return validateArgs(spec, args);
    },
    async run(args, ctx) {
      const checked = validateArgs(spec, args);
      if (!checked.ok) throw new ToolRefusalError(checked.error);
      return spec.run(checked.value, ctx || {});
    },
  };
}

/** 依名稱集合挑工具；找不到就拋錯（不在執行期默默少給工具） */
function registry(names, pool) {
  const byName = new Map(pool.map((t) => [t.name, t]));
  const out = [];
  for (const n of names) {
    const t = byName.get(n);
    if (!t) throw new AgentFileError(`工具「${n}」不存在`);
    out.push(t);
  }
  return out;
}

module.exports = {
  ToolRefusalError,
  defineTool,
  validateArgs,
  buildParams,
  registry,
};
