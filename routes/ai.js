'use strict';

/**
 * 多智能體研究與多模態投資委員會路由
 * /api/research, /api/committee-diagnosis, /api/committee-cache
 */

const analyzer = require('../lib/analyzer');
const research = require('../lib/agents/orchestrator');
const committee = require('../lib/committee/engine');
const committeeCache = require('../lib/committee/cache');
const { buildServerQuantContext, buildServerChart } = require('../lib/committee/context');

module.exports = async function handleAiRoutes(req, res, pathname, q, ctx) {
  const { sendJSON, sendError, readBody, normalizeSymbol, resolveSymbol } = ctx;

    if (pathname === '/api/research' && req.method === 'GET') {
      const symbol = String(q.symbol || '').trim().toUpperCase();
      if (!symbol) {
        return sendError(res, 400, 'NO_SYMBOL', '缺少 symbol 參數',
          '用法：/api/research?symbol=AAPL');
      }
      if (!/^[A-Z0-9.\-^]{1,24}$/.test(symbol)) {
        return sendError(res, 400, 'BAD_SYMBOL', `不支援的代號「${symbol}」`,
          '只接受英數代號（例如 AAPL、0700.HK、^GSPC）');
      }

      const modeRaw = String(q.mode || 'auto').toLowerCase();
      if (!['auto', 'llm', 'rule'].includes(modeRaw)) {
        return sendError(res, 400, 'BAD_MODE', `不支援的 mode「${q.mode}」`,
          '可用：auto（預設）、llm（強制）、rule（只用規則層）');
      }

      const num = (raw, def, lo, hi) => {
        const n = Number(raw);
        if (!Number.isFinite(n)) return def;
        return Math.max(lo, Math.min(hi, Math.round(n)));
      };
      const limits = {
        subagents: num(q.agents, 3, 1, 4),
        dataCalls: num(q.dataCalls, 4, 1, 8),
        turnMs: num(q.budgetMs, 120000, 20000, 240000),
      };

      if (q.refresh === '1') research.resetCache();

      try {
        const out = await research.research({
          symbol,
          question: q.question ? String(q.question).slice(0, 500) : undefined,
          mode: modeRaw,
          limits,
        });

        /*
         * 200 一律回，即使 mode 是 'rule'。
         * 「LLM 不可用」不是錯誤狀態 —— 規則層資料本身是有效的回應，
         * 只是內容較少。用 5xx 表示會讓前端把可用的資料當成失敗丟掉。
         */
        return sendJSON(res, 200, out);
      } catch (e) {
        if (e && e.code === 'NO_SYMBOL') {
          return sendError(res, 400, 'NO_SYMBOL', e.message, '請帶上 symbol 參數');
        }
        /*
         * Agent 定義壞掉（AgentFileError）是**設定錯誤**，不是使用者輸入錯誤，
         * 所以回 500 並把檔名與行號吐出來 —— 那個訊息是修復的唯一線索。
         */
        if (e && e.name === 'AgentFileError') {
          return sendError(res, 500, 'AGENT_CONFIG', '研究員定義檔有誤', e.message);
        }
        return sendError(res, 502, 'RESEARCH_FAILED', '研究流程失敗', e.message);
      }
    }

    /* ============================================================
       多角色多模態投資委員會（見頂／見底）
       ============================================================
       為什麼是 POST 而不是 GET：

         GET 的語意是「取一個資源」，而且**必須可重複**——瀏覽器、
         中間的快取層、預覽器都可以自己重送。但這支端點會花掉
         三次 LLM 呼叫的錢，而且 chart_base64 可以有幾十 KB，
         塞進 query string 會超過多數伺服器的 URL 長度上限。

         所以 POST。但**語意上它是 idempotent 的**（同一天同一檔
         回傳同一份結果），這也是當日快取的正當性來源。

       為什麼 chart_base64 由前端傳：

         前端已經有一張畫好的 canvas（使用者當下看到的圖層組合）。
         讓後端重畫會產生兩張不同的圖——使用者看到的與模型看到的
         不是同一張，這在除錯時極難解釋。

         但前端截圖有另一個問題：快取以 symbol+date 為 key，
         而截圖會隨使用者開關圖層而變。所以本端點的做法是：
           · 前端傳了 → 用它（尊重使用者當下所見）
           · 前端沒傳 → 後端用 analyzer 的日線 + 訊號自己重畫
         兩條路徑都會讓模型拿到一張有效的圖，不會因為截圖失敗
         就整個功能不能用。
       ============================================================ */
    if (pathname === '/api/committee-diagnosis' && req.method === 'POST') {
      let body = {};
      try {
        // 圖是 base64，限額要放大到 8MB（超過就代表不是正常的圖）
        body = JSON.parse((await readBody(req, 8e6)) || '{}');
      } catch (e) {
        return sendError(res, 400, 'BAD_JSON', '請求內容不是合法 JSON',
          e && e.message === '請求內容過大'
            ? '圖表 base64 過大（上限 8MB），請降低圖表解析度後重試'
            : '請確認 Content-Type 為 application/json 且內容格式正確');
      }

      const rawSymbol = String(body.symbol || '').trim();
      if (!rawSymbol) {
        return sendError(res, 400, 'EMPTY', '請提供股票代碼',
          '例如 {"symbol":"NVDA","chart_base64":"...","quant_context":{}}');
      }

      /* 代碼必須正規化。使用者可能送 "700"（港股）、"nvda"（小寫）、
         或完整名稱。走既有 normalizeSymbol 才能與其他端點一致。 */
      const norm = normalizeSymbol(rawSymbol);
      if (!norm.ok) return sendError(res, 400, norm.code, norm.message, norm.hint);
      const symbol = norm.value;

      /* ---- 當日 key 必須用「市場當地日期」----
         美股 16:00 ET 收盤 = UTC 20:00–21:00。若用 UTC 日期，
         台北時間早上 8 點查美股會落到前一個 UTC 日，
         拿到的是前天交易日的快取——使用者會覺得資料沒更新。
         港股用 HKT（UTC+8）當日，美股用 ET 當日。 */
      const isHK = /\.HK$/i.test(symbol) || norm.market === 'HK';
      let dateKey;
      try {
        dateKey = isHK
          ? new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Hong_Kong' })
          : new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
      } catch (e) {
        // 某些極簡執行環境沒有完整 ICU，toLocaleDateString 帶 timeZone 會拋
        dateKey = new Date().toISOString().slice(0, 10);
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateKey))) {
        dateKey = new Date().toISOString().slice(0, 10);
      }

      const forceRefresh = body.force_refresh === true
        || body.force_refresh === '1' || body.force_refresh === 1;

      /* ---- 量化上下文 ----
         前端會帶完整的 quant_context。若沒帶（curl / 外部呼叫），
         後端自己從 analyzer 補一份——否則模型什麼都不知道。
         這一步比較慢（要抓行情），但只在缺 context 時發生。 */
      let quantContext = body.quant_context && typeof body.quant_context === 'object'
        ? body.quant_context
        : null;
      let analysis = null;

      if (!quantContext) {
        try {
          analysis = await analyzer.analyze(symbol);
          quantContext = buildServerQuantContext(analysis);
        } catch (e) {
          return sendError(res, 502, 'ANALYZE_FAILED',
            `無法取得 ${symbol} 的行情資料，無法執行委員會診斷`,
            e && e.message);
        }
      }

      /* ---- 圖表 ----
         前端有傳就用前端的；沒傳就用後端重畫。
         重畫需要日線 + 訊號，兩者都在 analysis 裡（若前面已抓過就重用）。 */
      let chartBase64 = null;
      const rawChart = typeof body.chart_base64 === 'string' ? body.chart_base64 : '';
      if (rawChart) {
        // 允許帶或不帶 data: 前綴；統一只留純 base64 給模型
        chartBase64 = rawChart.replace(/^data:image\/[a-z]+;base64,/i, '').trim();
        // 太小的不是圖（多半是空字串或壞掉的 canvas）
        if (chartBase64.length < 500) chartBase64 = null;
      }

      let chartSource = chartBase64 ? 'client' : 'none';
      if (!chartBase64) {
        try {
          if (!analysis) analysis = await analyzer.analyze(symbol);
          const built = buildServerChart(symbol, analysis);
          if (built) { chartBase64 = built; chartSource = 'server'; }
        } catch (e) {
          /* 重畫失敗不阻擋：模型仍可基於結構化數據判斷，
             但 prompts 會明確告知「沒有圖」，它就不會假裝看過圖。 */
          chartSource = 'failed';
        }
      }

      let out;
      try {
        out = await committee.diagnose({
          symbol,
          dateKey,
          quantContext,
          chartBase64,
          forceRefresh,
        });
      } catch (e) {
        return sendError(res, 502, 'COMMITTEE_FAILED',
          '委員會診斷失敗', e && e.message);
      }

      if (!out || !out.ok) {
        return sendError(res, 502, 'COMMITTEE_FAILED',
          '委員會診斷未產生結果',
          (out && out.error && out.error.message) || null);
      }

      return sendJSON(res, 200, {
        ok: true,
        symbol,
        dateKey,
        market: isHK ? 'HK' : 'US',
        cacheHit: Boolean(out.cacheHit),
        ageSec: out.ageSec || 0,
        cachedAt: out.cachedAt || null,
        chartIncluded: Boolean(out.chartIncluded),
        chartSource,
        elapsedMs: out.elapsedMs,
        warnings: out.warnings || [],
        result: out.result,
      });
    }

    /* 快取狀態：讓使用者能查「今天跑過哪幾檔」，也方便排查
       「為什麼這檔沒有重新呼叫」——沒有這個端點時，快取命中
       與模型失敗在畫面上長得一樣。 */
    if (pathname === '/api/committee-cache' && req.method === 'GET') {
      return sendJSON(res, 200, { ok: true, cache: committeeCache.info() });
    }


  return false;
};
