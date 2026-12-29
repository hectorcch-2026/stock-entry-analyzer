'use strict';

/**
 * 宏觀經濟、企業財報、經濟資料庫與解讀路由
 * /api/macro, /api/macro/charts, /api/macro/:symbol, /api/data-dict,
 * /api/rates/forecast, /api/econ/*, /api/interpret
 */

const yahoo = require('../lib/datasource');
const macro = require('../lib/macro');
const interpret = require('../lib/interpret');
const econSync = require('../lib/econ-sync');
const macroCharts = require('../lib/macro-charts');
const ratesForecast = require('../lib/rates-forecast');

module.exports = async function handleMacroRoutes(req, res, pathname, q, ctx) {
  const { sendJSON, sendError, readBody, normalizeSymbol, allowDestructive } = ctx;

    if (pathname === '/api/macro' && req.method === 'GET') {
      if (q.preview === '1') {
        // 只回報快取狀態，不觸發上游抓取（前端用來決定要不要求 Loading）
        const hit = macro.cache.get('macro:series');
        return sendJSON(res, 200, {
          ok: true, preview: true, cached: !!hit,
          note: hit ? '已有快取，載入會很快' : '無快取，首次載入需抓取 18 個序列（約 5–15 秒）',
        });
      }
      const out = await macro.getMacroOverview({ force: q.refresh === '1' });
      return sendJSON(res, 200, out);
    }

    /* ----------------------------------------------------------
       宏觀走勢圖（需求 4）

       GET /api/macro/charts?ids=rates,spread&range=5y&maxPoints=260

       ids 省略時回全部 6 張圖。每張圖已由後端確認「同圖多線單位相同」，
       前端不需要（也不應該）自行組合序列——疊錯單位會讓某條線被壓成直線，
       而畫面看起來只像「這指標沒變化」。

       ⚠️ 這一段必須排在 /api/macro/:symbol 之前：
          `/api/macro/charts` 一樣符合 startsWith('/api/macro/')，
          若排後面會被當成「代碼叫作 charts 的股票」而回 400。
       ---------------------------------------------------------- */
    if (pathname === '/api/macro/charts' && req.method === 'GET') {
      const ids = q.ids ? String(q.ids).split(',').map((s) => s.trim()).filter(Boolean) : null;
      const out = await macroCharts.getCharts({
        ids,
        range: q.range || null,
        maxPoints: q.maxPoints ? Number(q.maxPoints) : 260,
        force: q.refresh === '1',
      });
      if (!out.ok) return sendError(res, 400, out.code, out.message, out.hint);
      return sendJSON(res, 200, out);
    }

    // /api/macro/AAPL
    if (pathname.startsWith('/api/macro/') && req.method === 'GET') {
      const raw = decodeURIComponent(pathname.slice('/api/macro/'.length)).trim();
      if (!raw) return sendError(res, 400, 'EMPTY', '請在路徑提供股票代碼，例如 /api/macro/AAPL');

      const norm = normalizeSymbol(raw);
      if (!norm.ok) return sendError(res, 400, norm.code, norm.message, norm.hint);

      // 市值／股價由既有 analyze 提供，供本益比計算；失敗不影響財報本身
      let ctx = null;
      try {
        const d = await analyzer.analyze(norm.value);
        ctx = {
          price: d.meta.price, currency: d.meta.currency,
          // meta 沒有 asOf 欄位（曾誤寫成 d.meta.asOf，導致 priceAsOf 恆為 null）。
          // 報價時點應取 marketTime：三個資料源（yahoo/eastmoney/tencent）都統一為毫秒時間戳。
          // 轉成 YYYY-MM-DD，與其他 evidence 的 asOf 格式一致（如 CPI 的 2026-10-01）。
          priceAsOf: d.meta.marketTime ? new Date(d.meta.marketTime).toISOString().slice(0, 10) : null,
          name: d.meta.name,
        };
      } catch (e) {
        ctx = { price: null, note: `無法取得股價（${e.message}），本益比將不計算` };
      }

      const out = await macro.getSymbolOverview(norm.value, {
        force: q.refresh === '1', ctx,
      });
      if (!out.ok) return sendError(res, 400, out.code, out.message, out.hint);
      return sendJSON(res, 200, { ...out, requestedSymbol: raw });
    }

    if (pathname === '/api/data-dict' && req.method === 'GET') {
      const out = await macro.getDataDictionary();
      return sendJSON(res, 200, out);
    }

    /* ----------------------------------------------------------
       利率期貨隱含路徑（需求 5）

       GET /api/rates/forecast?quarters=8&refresh=1

       資料來自 CME 3 個月 SOFR 期貨（SR3）與 30 天聯邦基金期貨（ZQ）。
       每個季度點都附 contract / price / impliedRate / asOf / sourceUrl，
       可逐點回查上游。
       ---------------------------------------------------------- */
    if (pathname === '/api/rates/forecast' && req.method === 'GET') {
      const quarters = q.quarters ? Number(q.quarters) : ratesForecast.DEFAULT_QUARTERS;
      if (!isFinite(quarters) || quarters < 1 || quarters > 12) {
        return sendError(res, 400, 'BAD_QUARTERS',
          'quarters 必須是 1–12 的整數', '預設 8 季；期貨流動性只到 2028 年底，超過部分的合約可能不存在');
      }
      const out = await ratesForecast.getRateForecast({
        quarters: Math.round(quarters),
        force: q.refresh === '1',
      });
      return sendJSON(res, 200, out);
    }

    /*
     * 經濟資料庫（econ-store）端點
     * ==============================
     *
     * GET  /api/econ/status            資料庫概況（各表筆數、檔案大小）
     * GET  /api/econ/series            指標主檔清單
     * GET  /api/econ/query             查觀測值
     *        ?series=cpiYoy&from=2026-01&to=2026-10&order=desc&limit=12
     * POST /api/econ/sync              從上游同步（預設只補過期的）
     *        body: { keys?: string[], force?: boolean }
     * POST /api/econ/observations      寫入觀測值（upsert）
     *        body: { rows: [{ seriesKey, period, value, ... }] }
     * PATCH /api/econ/observations     更新既有紀錄（找不到回 404，不新增）
     *        body: { seriesKey, period, value }
     *
     * 為什麼查詢走 GET、寫入走 POST/PATCH：
     *   語義要跟 HTTP 方法一致，否則快取與重試語義會錯亂
     *   （重試一個 GET 永遠安全，重試一個 POST 可能重複寫入——
     *    這也是 upsert 必須冪等的原因）。
     */
    if (pathname === '/api/econ/status' && req.method === 'GET') {
      const store = econSync.getStore();
      return sendJSON(res, 200, {
        ok: true,
        storage: store.memoryOnly ? 'memory' : 'file',
        file: store.filePath,
        schemaVersion: require('../lib/econ-store').SCHEMA_VERSION,
        ...store.stats(),
      });
    }

    if (pathname === '/api/econ/series' && req.method === 'GET') {
      const store = econSync.getStore();
      return sendJSON(res, 200, { ok: true, series: store.listSeries() });
    }

    if (pathname === '/api/econ/query' && req.method === 'GET') {
      const store = econSync.getStore();
      const seriesKey = q.series || q.seriesKey || null;
      if (seriesKey && !store.getSeries(seriesKey)) {
        // 明確區分「沒這個指標」與「有指標但沒資料」，否則使用者無從判斷
        return sendError(res, 404, 'UNKNOWN_SERIES', `資料庫沒有指標 ${seriesKey}`,
          '先呼叫 POST /api/econ/sync 建立指標主檔');
      }
      const limit = q.limit != null ? Number(q.limit) : undefined;
      if (q.limit != null && (!Number.isFinite(limit) || limit <= 0)) {
        return sendError(res, 400, 'BAD_LIMIT', 'limit 必須是正整數');
      }
      const rows = store.query({
        seriesKey,
        from: q.from,
        to: q.to,
        order: q.order === 'desc' ? 'desc' : 'asc',
        limit,
      });
      return sendJSON(res, 200, {
        ok: true,
        series: seriesKey,
        count: rows.length,
        rows,
      });
    }

    if (pathname === '/api/econ/sync' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const keys = Array.isArray(body.keys) ? body.keys : null;
      const store = econSync.getStore();

      // 先無條件補主檔（純本地操作，不打上游）。
      // 實測踩過：手動 POST 進來的序列會被自動補成 { label: 'cpiYoy' }，
      // 若只在需要重抓時才寫主檔，這些序列永遠停在「label 等於 key」的狀態。
      // 補主檔很便宜（一個 Map 賦值），每次 sync 都做，讓它自我修復。
      const allKeys = keys || require('../lib/fred').SERIES.map((s) => s.key);
      let metaFilled = 0;
      for (const k of allKeys) {
        const def = require('../lib/fred').BY_KEY.get(k);
        if (def) {
          const r = store.writeSeries(econSync.seriesMetaFromFred(def));
          if (r.action !== 'unchanged') metaFilled += 1;
        }
      }

      // 未指定 force 時，先篩掉還新鮮的序列，避免無謂打上游
      let targets = keys;
      let skippedFresh = [];
      if (!body.force) {
        targets = [];
        for (const k of allKeys) {
          const need = econSync.needsRefresh(k, { store });
          if (need.needed) targets.push(k); else skippedFresh.push({ key: k, reason: need.reason });
        }
        if (!targets.length) {
          return sendJSON(res, 200, {
            ok: true,
            synced: false,
            message: '所有序列的本地資料都還新鮮，未向上游發出任何請求',
            metaFilled,
            skippedFresh,
            stats: store.stats(),
          });
        }
      }

      const out = await econSync.syncAll(targets, { force: !!body.force });
      return sendJSON(res, 200, { ...out, metaFilled, skippedFresh });
    }

    if (pathname === '/api/econ/observations' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const rows = Array.isArray(body.rows) ? body.rows : (body.seriesKey ? [body] : null);
      if (!rows || !rows.length) {
        return sendError(res, 400, 'EMPTY', '請提供 rows 陣列，或單筆 { seriesKey, period, value }');
      }
      const store = econSync.getStore();
      const report = store.writeMany(rows);
      // 全部被拒才算失敗；部分成功仍回 200 並在 errors 說明
      const status = report.inserted + report.updated + report.unchanged > 0 ? 200 : 422;
      return sendJSON(res, status, { ok: status === 200, ...report });
    }

    if (pathname === '/api/econ/observations' && req.method === 'PATCH') {
      const body = JSON.parse((await readBody(req)) || '{}');
      if (!body.seriesKey || body.period == null) {
        return sendError(res, 400, 'EMPTY', '請提供 seriesKey 與 period 以定位既有紀錄');
      }
      const store = econSync.getStore();
      const out = store.update(body.seriesKey, body.period, body);
      if (!out.ok) {
        const status = out.code === 'NOT_FOUND' ? 404 : 400;
        return sendError(res, status, out.code, out.message,
          out.code === 'NOT_FOUND' ? '更新不會自動新增；若這是新資料請用 POST' : null);
      }
      return sendJSON(res, 200, { ok: true, ...out });
    }

    /*
     * 解讀端點。
     *
     * scope=macro        宏觀解讀（含 LLM 潤飾，若已設定 Key）
     * scope=fundamentals 財報解讀（需 symbol）
     *
     * mode 參數：
     *   mode=rule（預設）  只回規則層結果
     *   mode=llm          額外嘗試 LLM 潤飾，失敗自動退回 rule 並在 note 說明
     */
    if (pathname === '/api/interpret' && req.method === 'GET') {
      const scope = (q.scope || 'macro').toLowerCase();
      const wantLlm = String(q.mode || 'rule').toLowerCase() === 'llm';

      if (scope === 'macro') {
        const ov = await macro.getMacroOverview({ force: q.refresh === '1' });
        let llmOut = null;
        if (wantLlm) llmOut = await interpret.polishWithLlm(ov.interpretation);
        return sendJSON(res, 200, {
          ok: true,
          scope: 'macro',
          interpretation: ov.interpretation,
          // polishWithLlm 只回 { text, mode, note }，不含模型名。
          // 這裡補上「設定中的模型」與「設定來源」，排查時才能確認
          // 是走了哪個模型、以及是環境變數還是 config.json 生效。
          // 這些不是機密（describeConfig 只給金鑰指紋），能省一輪猜謎。
          //
          // 注意變數名用 llmOut：若命名為 llm 會遮蔽上方的 llm 模組，
          // 導致 llm.describeConfig() 變成「對回傳物件呼叫不存在的方法」。
          llm: llmOut ? {
            text: llmOut.text, mode: llmOut.mode, note: llmOut.note,
            model: llm.describeConfig().model,
            configSource: llm.describeConfig().source,
          } : null,
          generatedAt: ov.generatedAt,
        });
      }

      if (scope === 'fundamentals') {
        const raw = (q.symbol || '').trim();
        if (!raw) return sendError(res, 400, 'EMPTY', 'scope=fundamentals 需提供 symbol 參數');
        const norm = normalizeSymbol(raw);
        if (!norm.ok) return sendError(res, 400, norm.code, norm.message, norm.hint);

        const out = await macro.getSymbolOverview(norm.value, {});
        let llmOut = null;
        if (wantLlm && out.interpretation && out.interpretation.available !== false) {
          llmOut = await interpret.polishWithLlm(out.interpretation);
        }
        return sendJSON(res, 200, {
          ok: true,
          scope: 'fundamentals',
          symbol: out.symbol,
          interpretation: out.interpretation,
          llm: llmOut ? {
            text: llmOut.text, mode: llmOut.mode, note: llmOut.note,
            model: llm.describeConfig().model,
            configSource: llm.describeConfig().source,
          } : null,
          generatedAt: out.generatedAt,
        });
      }

      return sendError(res, 400, 'BAD_SCOPE', `不支援的 scope：${scope}`, '可用：macro、fundamentals');
    }

    /**
     * RRG 版塊輪動地圖
     * ────────────────────────────────────────────────────────
     * GET /api/rrg?timeframe=weekly&window=1y&trail=5&period=14
     *             &benchmark=SPY&sectors=XLK,XLF&refresh=1
     *
     * 參數全部可省略，一律走 lib/rrg.js 的預設值。
     * 非法值不靜默忽略 —— 回 400 並在 hint 列出合法選項，
     * 因為「打了錯字卻得到一張看起來正常的圖」比報錯更危險。
     */

  return false;
};
