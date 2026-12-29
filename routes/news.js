'use strict';

/**
 * 新聞聚合、全市場新聞敘事與個股新聞 AI 路由
 * /api/news, /api/news/digest, /api/stock-news-ai
 */

const yahoo = require('../lib/datasource');
const newsDigest = require('../lib/news-digest');
const stockNewsService = require('../lib/stock-news-service');
const crossMarket = require('../lib/cross-market');

module.exports = async function handleNewsRoutes(req, res, pathname, q, ctx) {
  const { sendJSON, sendError, normalizeSymbol, resolveSectorContext } = ctx;

    if (pathname === '/api/news/digest' && req.method === 'GET') {
      try {
        const out = await newsDigest.getDigest({
          market: q.market || 'us',
          limit: q.limit != null && q.limit !== '' ? Number(q.limit) : 20,
          force: q.refresh === '1',
        });
        return sendJSON(res, 200, out);
      } catch (e) {
        return sendJSON(res, 200, {
          ok: false, count: 0, topStories: [], narrative: '',
          error: { code: 'DIGEST_FAILED', message: e.message },
        });
      }
    }

    /*
     * 指數 OHLC 序列：首頁互動 K 線圖的唯一資料來源。
     *
     * ── 為什麼只剩這一支 ────────────────────────────────────
     * 原本這裡有三支：/api/confluence（五格評分卡文字）、
     * /api/confluence/chart.png（五子圖點陣）、以及這支 OHLC。
     * #/confluence 整頁下線、改用首頁互動圖之後，前兩支的產出
     * 沒有任何畫面在消費——留著只會讓每次請求白算四檔分數與
     * 一張 1600×1180 的點陣圖，還讓後續維護者誤以為那些欄位
     * 仍有人在讀。所以連同后端的 renderDashboard / describe
     * 一起移除，這裡只留畫圖真正需要的東西。
     *
     * ── 為什麼要由後端算工具價位 ───────────────────────────
     * Fib 錨點、通道軌道、缺口邊界、五均線都在 lib/cm-tools.js
     * 算好再送過來，前端只負責把座標畫出來。若讓瀏覽器自己算，
     * 就會出現「首頁互動圖的錨點與個股頁 K 線圖的錨點不同」的
     * 漂移，而兩張圖各自看起來都合理，沒有任何機制會發現。
     *
     * ── 為什麼不讓前端自己抓 Yahoo ─────────────────────────
     * 前端直連會被 CORS 擋；走自家代理等於把「抓取＋清洗＋補洞」
     * 在後端再實作一次，遲早與 readDashboard 的清洗規則不一致。
     */

    if (pathname === '/api/news') {
      const raw = (q.symbol || '').trim();
      if (!raw) return sendError(res, 400, 'EMPTY', '請提供股票代碼');
      const items = await yahoo.news(raw, 8, (q.name || '').trim() || null);
      return sendJSON(res, 200, { ok: true, count: items.length, news: items });
    }

    /* ==========================================================
       宏觀經濟與基本面
       ----------------------------------------------------------
       四個端點，職責各自獨立：

         GET /api/macro              宏觀儀表板（全市場，不帶代碼）
         GET /api/macro/:symbol      個股財報 + 宏觀背景
         GET /api/data-dict          資料字典（欄位定義／來源／值域／範例）
         GET /api/interpret          解讀（可指定 scope 與 symbol）

       全部回傳統一信封 {ok, ...}，失敗時 {ok:false, error:{code,message,hint}}，
       與本專案既有端點一致，前端可用同一套 SA.api() 處理。
       ========================================================== */


    if (pathname === '/api/stock-news-ai' && req.method === 'GET') {
      const raw = (q.symbol || q.s || '').trim();
      if (!raw) {
        return sendError(res, 400, 'EMPTY', '請提供股票代碼',
          '例如 AAPL、0700.HK、9988');
      }
      const norm = normalizeSymbol(raw);
      if (!norm.ok) return sendError(res, 400, norm.code, norm.message, norm.hint);

      const modeRaw = String(q.mode || 'auto').toLowerCase();
      if (!['auto', 'llm', 'rule'].includes(modeRaw)) {
        return sendError(res, 400, 'BAD_MODE', `不支援的 mode「${q.mode}」`,
          '可用：auto（預設，能呼叫 LLM 就呼叫）、llm（強制）、rule（只用規則層）');
      }

      const daysRaw = q.days;
      let days = 7;
      if (daysRaw != null && daysRaw !== '') {
        const n = Number(daysRaw);
        if (!Number.isFinite(n) || n < 1 || n > 30) {
          return sendError(res, 400, 'BAD_DAYS', `days 必須是 1–30 的整數（收到「${daysRaw}」）`);
        }
        days = Math.floor(n);
      }

      const limitRaw = q.limit;
      let limit = 12;
      if (limitRaw != null && limitRaw !== '') {
        const n = Number(limitRaw);
        if (!Number.isFinite(n) || n < 1 || n > 30) {
          return sendError(res, 400, 'BAD_LIMIT', `limit 必須是 1–30 的整數（收到「${limitRaw}」）`);
        }
        limit = Math.floor(n);
      }

      const payload = await stockNewsService.runStockNewsPipeline({
        symbol: norm.value,
        name: String(q.name || '').trim() || null,
        mode: modeRaw,
        days,
        limit,
        includeSector: q.sector !== '0',
        includeBodies: q.bodies !== '0',
        refresh: q.refresh === '1',
        resolveSectorContext,
      });
      return sendJSON(res, 200, payload);
    }

  return false;
};
