'use strict';

/**
 * 委派執行期（Turn Runtime）
 * ==========================
 *
 * 移植自上游 `src/engine/delegation.ts` 的 `TurnRuntime`。這是整個移植
 * 工作中最核心的一塊 —— 「多智能體」的價值與風險都集中在這裡。
 *
 * ── 一次委派的完整生命週期 ────────────────────────────────
 *
 *   主 agent 某一步決定要問 specialist
 *     → run_agent({ agent, brief, evidence? })
 *       ├─ 併發上限檢查（同步，在第一個 await 之前）
 *       ├─ 資料呼叫預算（共用 Semaphore，子 agent 也用同一個池）
 *       ├─ 建 run id（turn.agent.N）並記錄血緣
 *       ├─ 組一個**全新** context（只有 brief + 指定附件）
 *       ├─ 跑子 agent 的 tool-calling 迴圈
 *       └─ settle()：無論怎麼結束，都只產生一個終態
 *
 * ── 四個不能省的約束（上游的設計，逐條說明為什麼）──────────
 *
 * ① **白名單**：`agent` 參數只接受已宣告的名字。
 *    不這樣做的話，模型會發明一個「macro_expert」然後得到「找不到」，
 *    再試一次、再失敗，把步數燒光。枚舉讓錯誤在**呼叫前**就被擋下。
 *
 * ② **brief 自包含**：子 agent 看不到主 agent 的對話。
 *    這是隔離的代價也是隔離的價值：它不會被主 agent 的成見污染
 *    （「我懷疑這檔有問題，你去確認」會讓子 agent 只找支持證據）。
 *    所以 brief 必須寫清楚目標、要回答什麼、邊界在哪。
 *
 * ③ **共用資料預算**：十個子 agent 共用一個 Semaphore，而不是各一個。
 *    上游的理由是「delegation cannot multiply the load on a source」。
 *    對本專案尤其關鍵：Yahoo 403 限流是踩過的坑，若每個子 agent
 *    獨立打上游，一個研究請求就會變成十幾次外部請求。
 *
 * ④ **失敗降級成工具錯誤**：子 agent 掛掉不能讓整個請求 500。
 *    主 agent 看到一行錯誤訊息，繼續用其他子 agent 的結果作答 ——
 *    少一個角度，但還是一份答案。
 */

const { runAgent } = require('./loop');
const { ToolRefusalError, defineTool } = require('./tools');

/**
 * 併發信號量。
 *
 * 上游的實作有一個細節值得保留：完成的工作把許可**直接交給**下一個
 * 等待者，而不是先釋放再讓別人競爭。差別在併發邊界上 ——
 * 先釋放再競爭會出現「許可短暫變多」的瞬間，讓實際併發超過上限。
 */
class Semaphore {
  constructor(limit) {
    this.limit = Math.max(1, limit | 0);
    this.active = 0;
    this.waiting = [];
  }

  async with(task, signal) {
    if (this.active >= this.limit) {
      await new Promise((resolve, reject) => {
        const waiter = { start: null, cancel: null };
        waiter.start = () => {
          if (signal) signal.removeEventListener('abort', waiter.cancel);
          resolve();
        };
        waiter.cancel = () => {
          const i = this.waiting.indexOf(waiter);
          if (i >= 0) this.waiting.splice(i, 1);
          reject(new ToolRefusalError('資料呼叫在排隊時被取消'));
        };
        if (signal) {
          if (signal.aborted) { reject(new ToolRefusalError('資料呼叫已取消')); return; }
          signal.addEventListener('abort', waiter.cancel, { once: true });
        }
        this.waiting.push(waiter);
      });
    } else {
      this.active++;
    }

    try {
      return await task();
    } finally {
      const next = this.waiting.shift();
      if (next) next.start();
      else this.active--;
    }
  }
}

/** 把工具包成「每次呼叫都先取許可」的版本。只包 data，core 不佔額度。 */
function limitDataTools(tools, sem) {
  return tools.map((t) => {
    if (t.kind !== 'data') return t;
    return {
      ...t,
      run: (args, ctx) => sem.with(() => t.run(args, ctx)),
    };
  });
}

/**
 * 建一個「回合」（turn）。
 *
 * @param {object} o
 * @param {Array}  o.agents      可派遣的 agent（已解析 agent 定義）
 * @param {Array}  o.dataTools   會打上游的工具
 * @param {Array}  o.coreTools   純計算工具
 * @param {object} [o.limits]    { subagents: 3, dataCalls: 4, turnMs: 120000 }
 * @param {object} [o.cfg]       LLM 設定
 * @returns {object} turn API
 */
function createTurn(o) {
  const agents = o.agents || [];
  const cfg = o.cfg || {};
  const limits = {
    subagents: o.limits && o.limits.subagents != null ? o.limits.subagents : 3,
    dataCalls: o.limits && o.limits.dataCalls != null ? o.limits.dataCalls : 4,
    turnMs: o.limits && o.limits.turnMs != null ? o.limits.turnMs : 120000,
  };

  const startedAt = Date.now();
  const turnEnds = startedAt + limits.turnMs;

  /* ④ 的機制：所有 agent（含主 agent）共用同一個池與同一個包裝後的實例。
     注意是**同一批實例** —— 若每個 agent 各自 map 一次，就會各自拿到
     一個包裝函式，但它們背後仍然是同一個 sem，所以還是共用。
     真正的重點是下面把這個陣列直接傳給子 agent，不重新建。 */
  const sem = new Semaphore(limits.dataCalls);
  const dataTools = limitDataTools(o.dataTools || [], sem);
  const coreTools = o.coreTools || [];
  const allTools = [...dataTools, ...coreTools];

  const byName = new Map(allTools.map((t) => [t.name, t]));

  /* 血緣：每個 run 記下它是誰派的 */
  const runs = [];
  let started = 0;

  /* turn.subject 是「這次研究在講哪個標的」。
     放在 turn 上而不是每個 run 上，因為同一輪的所有子 agent
     研究的都是同一個標的；讓每個 run 各自帶一份只會有不一致。 */
  const subject = o.subject || null;

  /* 同一個道理：用哪個 LLM，整棵呼叫樹只能有一個答案。
     沒有它，子 agent 會退回 module 層的真實 llm ——
     測試注入假物件時看起來一切正常，實際上在打真的 API。 */
  const llmClient = o.llm || null;

  /**
   * 解析可派遣的 agent 白名單。
   * 名稱重複在這裡不該發生（catalog 已擋），但這裡再防一次，
   * 因為 turn 也可能被測試直接餵陣列。
   */
  const roster = new Map();
  for (const a of agents) {
    if (roster.has(a.name)) {
      throw new ToolRefusalError(`agent 名稱重複：${a.name}`);
    }
    roster.set(a.name, a);
  }

  /** 給主 agent 的 run_agent 工具 */
  function agentTool() {
    const names = [...roster.keys()];
    if (!names.length) return null;

    return defineTool({
      name: 'run_agent',
      kind: 'core',      // 委派本身不打上游；它底下的工具才打
      parallelSafe: true,
      description:
        '派遣一個專責研究員去查一個子問題。它有自己的 context 與工具，'
        + `看不到你和別人的對話，只會看到你寫的 brief。可派遣：${names.join(', ')}。`
        + '它在自己的回合裡消耗資料呼叫額度，額度與你共用。',
      params: {
        agent: {
          type: 'string', required: true, enum: names,
          description: '要派遣的研究員',
        },
        brief: {
          type: 'string', required: true, min: 20, max: 2000,
          description:
            '它全部的認知。必須自包含：要回答什麼、標的與日期、'
            + '該優先用什麼資料、什麼不在它的範圍內。它看不到你的對話。',
        },
      },
      async run({ agent: name, brief }) {
        return delegate(name, brief);
      },
    });
  }

  /**
   * 實際派遣。這個函式是 ①②③④ 的集中地。
   */
  async function delegate(name, brief) {
    const agentFile = roster.get(name);
    if (!agentFile) {
      /* 正常情況走不到這裡（enum 已在參數層擋下），但 keep 一個明確錯誤
         比讓它變成 undefined 之後才炸好。 */
      throw new ToolRefusalError(`沒有名為「${name}」的研究員`);
    }

    /* ① 併發上限：在第一個 await 之前就取號，平行呼叫不會超額 */
    if (started >= limits.subagents) {
      throw new ToolRefusalError(
        `本次研究已派遣 ${limits.subagents} 位研究員（上限）。請用現有結果作答。`,
      );
    }
    const runId = `${name}.${++started}`;
    const record = {
      run: runId, agent: name, label: agentFile.label || name,
      status: 'running', startedAt: Date.now(), ms: 0,
      usage: null, toolCalls: [], error: null,
      /*
       * ── report：這裡為什麼一定要存 ────────────────────────────
       *
       * 原本 record 只記「誰跑了、跑多久、成功沒」，報告本身
       * 只回給主 agent（delegate 的 return 有 report），不留在
       * runs 裡。結果就是 orchestrator 的 publicRun() 拿不到任何
       * 研究結論，前端只看到一排「technical ✓ 3200ms」——
       * 使用者反映的「K 線分析沒有多智能體功能」根因就在這裡：
       * 多智能體確實在跑，但它的產出對使用者完全不可見。
       *
       * 存整份 report 而不是摘要，是因為 consensus 需要逐段判讀
       * （找多空立場、找分歧點）。摘要做不出那些。記憶體成本
       * 有上界：subagents 上限 3、每份報告約 1–3KB。
       */
      report: null,
      /* 各研究員宣告的角色與工具：前端要顯示「分工」，靠這兩個欄位 */
      tier: agentFile.tier || 'quick',
      tools: (agentFile.resolvedTools || []).slice(),
      startedAtIso: new Date().toISOString(),
    };
    runs.push(record);

    /* ③ 子 agent 的工具集：只有它宣告的 data 工具 + 全部 core 工具。
       注意這裡刻意**不**給 run_agent —— 委派不能巢狀。
       巢狀會讓步數與預算的推算失去上界（3 個各派 3 個就是 9 個）。 */
    const own = (agentFile.resolvedTools || [])
      .map((n) => byName.get(n))
      .filter(Boolean);

    /* 牆鐘上限：留 1/4 給主 agent 收尾（上游同樣的算法） */
    const left = Math.max(5000, turnEnds - Date.now());
    const timeMs = Math.min(agentFile.tier === 'deep' ? left : left * 0.7, left);

    try {
      const out = await runAgent({
        agent: agentFile,
        tools: own,
        brief,
        cfg,
        steps: agentFile.steps,
        timeMs,
        /* 標的由 turn 統一持有，不在每個工具裡各補一次預設值。
           見 loop.js 的 buildSystem 說明：模型「知道」在研究什麼，
           但呼叫工具時仍可能省略必填的 symbol。 */
        subject,
        llm: llmClient,
      });

      record.ms = Date.now() - record.startedAt;
      record.usage = out.usage;
      record.toolCalls = out.toolCalls || [];
      record.status = out.status;
      record.cap = out.cap || null;
      record.error = out.error || null;
      /*
       * 留檔。capped（步數用盡但已有部分內容）也要存——
       * 半份報告仍然是有價值的證據，而且 consensus 需要標記
       * 「這一份不完整」，否則會被當成完整意見投票。
       */
      record.report = out.report || null;

      /* ② 只有成功的才有報告可回。capped 也有（只是不完整），要回。 */
      if (out.status === 'failed') {
        throw new ToolRefusalError(
          `${agentFile.label || name} 研究失敗：${(out.error && out.error.message) || '未知原因'}`,
        );
      }

      return {
        agent: name,
        label: agentFile.label || name,
        status: out.status,
        /* capped 要明講，否則主 agent 會把半份報告當完整報告引用 */
        truncated: out.status === 'capped',
        report: out.report,
      };
    } catch (e) {
      record.ms = Date.now() - record.startedAt;
      if (record.status === 'running') {
        record.status = 'failed';
        record.error = { kind: 'exception', message: e.message };
      }
      /* ④ 失敗一律降級成工具錯誤（ToolRefusalError 會被 loop 包成
         「工具執行失敗：…」回給主 agent，不會中斷回合）。 */
      if (e instanceof ToolRefusalError) throw e;
      throw new ToolRefusalError(`派遣「${name}」時發生錯誤：${e.message}`);
    }
  }

  return {
    /** 給主 agent 的工具清單：資料工具 + 核心工具 + run_agent */
    mainTools() {
      const at = agentTool();
      return at ? [...allTools, at] : [...allTools];
    },
    /** 名單（給主 agent 的提示用） */
    rosterText() {
      return [...roster.values()]
        .map((a) => `- ${a.name}（${a.label || a.name}，${a.tier}）：${a.description}`)
        .join('\n');
    },
    runs,
    /* 對外公開，因為 delegate() 會讀它來組 system prompt */
    subject,
    limits,
    stats() {
      return {
        subagentsStarted: started,
        subagentsLimit: limits.subagents,
        dataCallsLimit: limits.dataCalls,
        turnMs: limits.turnMs,
        elapsedMs: Date.now() - startedAt,
      };
    },
  };
}

module.exports = { createTurn, Semaphore, limitDataTools };
