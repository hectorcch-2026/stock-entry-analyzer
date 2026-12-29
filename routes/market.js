'use strict';

/**
 * 行情、分析、K 線與跨市場路由
 * /api/health, /api/config, /api/market-thermometer, /api/index-confluence,
 * /api/pulse, /api/quote, /api/confluence/ohlc, /api/search, /api/analyze,
 * /api/kline, /api/range-analysis, /api/trend-backtest, /api/peak-backtest
 */

const fs = require('fs');
const path = require('path');
const yahoo = require('../lib/datasource');
const datasource = yahoo;
const analyzer = require('../lib/analyzer');
const forecast = require('../lib/forecast');
const telegram = require('../lib/telegram');
const llm = require('../lib/llm');
const kline = require('../lib/kline');
const KLINE_INTRADAY_INTERVALS = kline.INTRADAY_INTERVALS;
const rangeAnalysis = require('../lib/range-analysis');
const rangeAi = require('../lib/range-ai');
const credibility = require('../lib/credibility');
const quoteBatch = require('../lib/quote-batch');
const marketThermometer = require('../lib/market-thermometer');
const indexConfluence = require('../lib/index-confluence');
const crossMarket = require('../lib/cross-market');
const earningsCalendar = require('../lib/earnings-calendar');

module.exports = async function handleMarketRoutes(req, res, pathname, q, ctx) {
  const {
    ROOT_DIR, STARTED_AT, thermometerCache,
    sendJSON, sendError, readBody, normalizeSymbol, resolveSymbol, buildActionPlan,
    isLocalRequest, allowDestructive,
  } = ctx;

    if (pathname === '/api/health') {
      return sendJSON(res, 200, {
        ok: true,
        service: 'stock-entry-analyzer',
        time: Date.now(),
        /*
         * 版本識別。為什麼必須有：
         * 部署後最常問的一句話是「線上跑的是哪一版」，而在補上這一欄之前，
         * 這個問題**無法從外部回答**——health 只回 ok，weights 藏在
         * /api/screen 的回應裡（那要跑一次完整篩選才拿得到）。
         * 結果就是：要確認部署生效，得先猜哪個欄位會變，再反推。
         * Render 會把 git commit 放進 RENDER_GIT_COMMIT，直接讀即可。
         */
        commit: (process.env.RENDER_GIT_COMMIT || process.env.GIT_COMMIT || '').slice(0, 7) || null,
        branch: process.env.RENDER_GIT_BRANCH || null,
        // 啟動時刻：配合 time 可算出 uptime，用來判斷是否剛重啟完
        startedAt: STARTED_AT,
        uptimeSec: Math.round((Date.now() - STARTED_AT) / 1000),
        telegram: telegram.isConfigured(),
        // LLM 狀態：部署後要確認環境變數有沒生效，看這裡最快。
        // 只回報「有沒有、指向哪、用哪個模型」與金鑰指紋，不外洩金鑰。
        llm: llm.describeConfig(),
      });
    }

    if (pathname === '/api/config') {
      return sendJSON(res, 200, {
        ok: true,
        telegramConfigured: telegram.isConfigured(),
        llmConfigured: llm.isConfigured(),
        aiMode: llm.isConfigured() ? 'llm' : 'rule',
        weights: analyzer.WEIGHTS,
      });
    }

    /*
     * ══════════════════════════════════════════════════════════
     *  Demo 留言板  GET /api/demo-feedback   POST /api/demo-feedback
     * ══════════════════════════════════════════════════════════
     *
     * 用途：本機 Demo 讓使用者邊點邊寫「哪裡怪／哪裡好」。
     * 刻意做得極簡：一條留言 = 時間 + 頁面 + 視窗寬 + 文字 + 可選座標。
     *
     * 為什麼存檔案而不是只存記憶體：
     *   使用者按 F5 或我重啟服務後留言要還在，否則測到一半就沒了。
     *   落在 data/demo-feedback.json —— data/ 已在 .gitignore 內，
     *   不會被 commit，也不會污染版控。
     *
     * 為什麼帶 page / viewport：
     *   「右邊那欄太窄」這種話，沒有頁面與寬度就無法重現。
     *   前端自動附上，使用者不必自己描述。
     *
     * ── 上限（v1.0.94 · 線上安全）──────────────────────────────
     *   · 單筆 text   = 2000 字（normalize 的 clip）
     *   · comp 60 / compLabel 80 / page 300 / viewport 40 / version 20
     *   · 批次 items  <= DEMO_FEEDBACK_MAX（500）筆，超過回 400 TOO_MANY
     *   · 整包 body   <= 1 MB（readBody 的 limit，超過直接斷線）
     *   · 總量        = 500 筆，超過丟最舊
     *   · DELETE 只允許本機或有效管理 token，否則 403
     */

    if (pathname === '/api/market-thermometer' && req.method === 'GET') {
      const force = q.refresh === '1';
      /*
       * 市場維度（2026-12-09）：us（預設，SPY）或 hk（^HSI）。
       * 快取依市場分鍵，切換市場時各自獨立，不會互相覆蓋。
       */
      const market = q.market === 'hk' ? 'hk' : 'us';
      const slot = thermometerCache[market];
      const TTL = 10 * 60 * 1000;
      const now = Date.now();
      if (!force && slot.data && (now - slot.at) < TTL) {
        return sendJSON(res, 200, {
          ok: true,
          ...slot.data,
          cached: true,
          cacheAgeMs: now - slot.at,
        });
      }
      try {
        const data = await marketThermometer.read({
          datasource,
          market,
          baseRiskPct: Number(q.riskPct) > 0 ? Number(q.riskPct) : undefined,
        });
        thermometerCache[market] = { at: now, data };
        return sendJSON(res, 200, { ok: true, ...data, cached: false });
      } catch (e) {
        /* 溫度計失敗不是致命錯誤：它只是「建議倉位」的加成資訊。
           回 200 + available:false，讓前端能顯示「本次無法判定」
           而不是讓整頁掛在一個非必要的區塊上。 */
        return sendJSON(res, 200, {
          ok: true,
          available: false,
          error: e.message,
          temperature: 'unknown',
          riskPct: marketThermometer.RISK_BASE_PCT,
          note: '環境溫度計暫時無法取得資料，本次不做環境判斷',
        });
      }
    }

    /*
     * ══════════════════════════════════════════════════════════
     *  GET /api/index-confluence
     * ══════════════════════════════════════════════════════════
     *
     * 四大股指（ES / NQ / YM / SOX）＋ VIX 的共振快照。
     *
     * 回傳兩層：
     *   assets  —— 逐檔的完整分析（classic / engine / gap），方向二用
     *   scores  —— 逐檔共振評分（0–11）與 flags，方向一與前端用
     *   gapAlerts —— 跨資產彙總的上方缺口阻力清單
     *
     * ── 快取策略 ─────────────────────────────────────────
     *   10 分鐘記憶體快取，由 index-confluence 自己管（它同時做了
     *   併發去重）。這裡不再包一層，否則會有兩個 TTL 要同步。
     *   ?refresh=1 略過快取——但只在明確要求時，因為這個端點會
     *   一次打 5 個上游代碼（含 VIX 與 4 檔期貨）。
     *
     * ── 為什麼失敗也回 200 ────────────────────────────────
     *   這是「大盤環境」的資訊。它取不到不該讓個股分析跟著失敗，
     *   所以回 200 + ok:false + 逐檔的 note，讓前端能顯示
     *   「本次無法判定大盤」而不是整頁錯誤。
     */
    if (pathname === '/api/index-confluence' && req.method === 'GET') {
      const force = q.refresh === '1';
      try {
        const snap = await indexConfluence.readIndexConfluence({
          datasource,
          refresh: force,
        });
        return sendJSON(res, 200, {
          ok: snap.ok === true,
          vixCooling: snap.vixCooling,
          avgConfluenceScore: snap.avgConfluenceScore,
          scoredCount: snap.scoredCount,
          gapAlertCount: snap.gapAlertCount,
          gapAlerts: snap.gapAlerts,
          missing: snap.missing,
          usingFallback: snap.usingFallback,
          summary: snap.summary,
          generatedAt: snap.generatedAt,
          elapsedMs: snap.elapsedMs,
          sources: snap.sources,
          cached: snap.cached === true,
          cacheAgeMs: snap.cacheAgeMs,
          /*
           * assets 與 scores 逐檔原樣輸出。不裁剪欄位：
           * 前端要做「五格卡片」與「個股詳情頁對照」用的是不同子集，
           * 在這裡裁剪等於要維護兩份白名單。
           */
          assets: snap.assets,
          scores: snap.scores,
          /* 設定一併輸出，讓前端能顯示「門檻是 4 分」而不是寫死 */
          thresholds: {
            filterWeakScore: indexConfluence.DEFAULTS.filterWeakScore,
            filterStrongScore: indexConfluence.DEFAULTS.filterStrongScore,
            gapApproachPct: indexConfluence.DEFAULTS.gapApproachPct,
            downgradeSizeMult: indexConfluence.DEFAULTS.downgradeSizeMult,
          },
          labels: Object.keys(indexConfluence.ASSETS).reduce((acc, k) => {
            acc[k] = {
              label: indexConfluence.ASSETS[k].label,
              labelZh: indexConfluence.ASSETS[k].labelZh,
              primary: indexConfluence.ASSETS[k].primary,
              fallback: indexConfluence.ASSETS[k].fallback,
              step: indexConfluence.ASSETS[k].step,
              minGap: indexConfluence.ASSETS[k].minGap,
            };
            return acc;
          }, {}),
        });
      } catch (e) {
        return sendJSON(res, 200, {
          ok: false,
          error: e.message,
          avgConfluenceScore: null,
          scoredCount: 0,
          assets: {},
          scores: {},
          gapAlerts: [],
          gapAlertCount: 0,
          missing: indexConfluence.ASSET_KEYS.slice(),
          usingFallback: [],
          summary: '四大股指共振取數失敗，本次無法判定大盤環境',
        });
      }
    }

    /* ==========================================================
       上欄市場脈動（常駐報價條）
       ----------------------------------------------------------
       GET /api/pulse

       為什麼要獨立一支，而不是讓前端每頁打 /api/confluence/ohlc：
         OHLC 那支回的是整包 K 線（每檔 160 根 × 6 欄），單次就上百 KB。
         上欄只需要「現價 / 漲跌 / 共振分數」五個數字，全站每一頁都要
         顯示。若每頁都拉整包 K 線，等於為了五個數字傳一整張圖。

       為什麼不會多打上游：
         這裡直接複用 readDashboard 的日線快照（快取 10 分鐘）。
         同一份快取被首頁 K 線圖與這支共用，所以脈動條的「多出來
         的成本」只是把已算好的 close 挑出來，沒有額外請求。

       為什麼漲跌要用「最近兩根」計算而不是 meta：
         snapshot 的 d 只有 close / open / high / low（最後一根）與
         window（首尾日期），沒有 prevClose。上欄要顯示「今日漲跌」，
         所以用倒數第二根收盤當基準。這與個股頁 quote() 用
         chartPreviousClose 的語意一致：都是「相對前一交易日」。
       ========================================================== */
    if (pathname === '/api/pulse' && req.method === 'GET') {
      try {
        const snap = await crossMarket.readDashboard({
          datasource,
          refresh: q.refresh === '1',
          range: '1y',
          interval: '1d',
        });
        const assets = (snap && snap.assets) ? snap.assets : {};
        const out = { ok: !!(snap && snap.ok), generatedAt: snap && snap.generatedAt, items: [] };

        for (const key of crossMarket.ORDER) {
          const d = assets[key];
          const label = (crossMarket.ASSETS[key] && crossMarket.ASSETS[key].titleZh) || key;
          if (!d || !d.ok) {
            out.items.push({ key, label, ok: false, reason: (d && d.reason) || '無資料' });
            continue;
          }
          /*
           * 前一交易日收盤：倒數第二根。只有一根時退回 open，
           * 再沒有就 null（前端顯示「缺」，不留白假裝 0）。
           */
          const candles = Array.isArray(d.candles) ? d.candles : [];
          const prev = candles.length >= 2 ? Number(candles[candles.length - 2].c) : null;
          const close = Number(d.close);
          const change = Number.isFinite(close) && Number.isFinite(prev) ? close - prev : null;
          out.items.push({
            key,
            label,
            ok: true,
            ticker: d.cfg && d.cfg.ticker,
            price: Number.isFinite(close) ? Number(close.toFixed(2)) : null,
            change: change === null ? null : Number(change.toFixed(2)),
            changePct: change === null || !prev ? null : Number(((change / prev) * 100).toFixed(2)),
            score: Number.isFinite(d.score) ? d.score : null,
            vixCooling: key === 'VIX' ? snap.vixCooling : undefined,
          });
        }

        out.avgScore = Number.isFinite(snap && snap.avgScore) ? snap.avgScore : null;
        out.scoredCount = (snap && snap.scoredCount) || 0;
        out.grade = (snap && snap.avgScore !== null && snap.avgScore !== undefined)
          ? crossMarket.gradeOf(snap.avgScore, 10).grade
          : null;
        out.dataDate = (snap && snap.dataDate) || crossMarket.latestDataDate(snap);
        return sendJSON(res, 200, out);
      } catch (e) {
        return sendJSON(res, 200, { ok: false, error: e.message, items: [] });
      }
    }

    /* ==========================================================
       批次報價（規格 §3.4 / §8）—— 左欄常駐觀察清單的唯一資料源
       ----------------------------------------------------------
         GET /api/quote?symbols=AAPL,MSFT,NVDA[&refresh=1]

       為什麼要用逗號串而不是 symbols[]= 陣列：
         本專案所有端點都走簡單 query 字串，前端 SA.api 也是純字串拼。
         引入陣列序列化會讓「同一個代碼清單」出現兩種合法寫法，
         測試與快取鍵都得處理兩者。單一寫法較不容易漂移。

       為什麼要限制 40 檔：
         觀察清單典型 10–20 檔；40 是「有人把整個母體貼進來」的
         防呆線。超過就截斷而不是報錯——報錯會讓左欄整個空掉。

       回傳統一信封 {ok, asOf, quotes[], cached}。
       單檔失敗在該筆帶 error，**不讓整批失敗**（見 quote-batch 註解）。
       ========================================================== */
    if (pathname === '/api/quote' && req.method === 'GET') {
      try {
        const raw = String(q.symbols || q.s || '').trim();
        if (!raw) {
          return sendError(res, 400, 'EMPTY', '請提供股票代碼',
            '例如 /api/quote?symbols=AAPL,MSFT');
        }
        const symbols = raw.split(',').map((s) => s.trim()).filter(Boolean);
        const out = await quoteBatch.getQuotes(symbols, { force: q.refresh === '1' });
        return sendJSON(res, 200, out);
      } catch (e) {
        return sendJSON(res, 200, {
          ok: false, asOf: Date.now(), quotes: [],
          error: { code: 'QUOTE_FAILED', message: e.message },
        });
      }
    }

    /* ==========================================================
       全市場新聞敘事（規格 §3.2 / §8）—— 主頁新聞標籤的資料源
       ----------------------------------------------------------
         GET /api/news/digest?market=us&limit=20[&refresh=1]

       與 /api/stock-news-ai 的差別：那支是**單股**粒度（一檔股票的新聞），
       這支是**全市場**粒度（今天這批新聞共同指向什麼）。
       首頁若搬入單股新聞卡，會出現「首頁卻在講某一檔」的粒度錯位
       （規格附錄 A.1 已明列此點），所以兩支必須分開，不能共用。
       ========================================================== */

    if (pathname === '/api/confluence/ohlc' && req.method === 'GET') {
      try {
        const only = (q.symbol || '').toUpperCase();
        /* 只接受已知標的，避免變成「任意字串查詢」的入口 */
        if (only && crossMarket.ORDER.indexOf(only) < 0) {
          return sendError(res, 400, 'BAD_SYMBOL',
            '不支援的標的', `可用：${crossMarket.ORDER.join(' / ')}`);
        }
        /*
         * 週期參數：只白名單放行，不轉發任意字串。
         *
         * 這兩個值會一路傳進 datasource 再拼進上游 URL，若放任使用者
         * 傳任意字串，等於開了一個可以把我們的代理當跳板去打其他
         * Yahoo 端點的後門。白名單同時也是「前端只有這兩種選項」的
         * 伺服器端對應宣告。
         */
        const RANGES = ['3mo', '6mo', '1y', '2y', '5y'];
        /*
         * 小時線（1h）也走同一個端點。
         *
         * ── 為什麼小時線的 range 是另一組值 ──────────────────────
         * 同一個字面區間在不同週期下的根數差一個數量級：
         * 日線「3 個月」≈ 63 根，小時線「3 個月」≈ 438 根。
         * 而 Yahoo 對 interval=1h 只支援到 2y（實測 5y/10y 回 422）。
         * 所以小時線用 5d / 1mo / 3mo 這一組，全部在上游支援範圍內，
         * 且最接近規格要求的「最多 250 根」。
         *
         * 白名單合併成一個清單而不是依 interval 分兩張表：
         * 這裡的職責只是「擋掉任意字串」（見上方後門說明），
         * 真正的區間／週期對應由 cross-market 決定，避免兩處各有一份
         * 會漂移的對照表。不匹配的值會落到預設值，不會傳進上游 URL。
         */
        const HRANGES = ['5d', '1mo', '3mo'];
        const INTERVALS = ['1d', '1wk', '1h'];
        const interval = INTERVALS.indexOf(q.interval) >= 0 ? q.interval : '1d';
        const allowed = interval === '1h' ? HRANGES : RANGES;
        const fallbackRange = interval === '1h' ? '1mo' : '1y';
        const range = allowed.indexOf(q.range) >= 0 ? q.range : fallbackRange;

        const snap = await crossMarket.readDashboard({
          datasource,
          refresh: q.refresh === '1',
          range,
          interval,
        });
        const payload = crossMarket.ohlcPayload(snap, only || null);
        payload.range = range;
        payload.interval = interval;
        /*
         * 不快取（沿用專案「API 一律 no-store」的既有約定）。
         *
         * 原本想給 max-age=600 省流量，但那樣會與 Service Worker 的
         * 離線回退互相干擾——使用者重新整理後可能拿到舊的 K 線。
         * 真正該省的重複請求已經由 readDashboard 的 10 分鐘資料快取
         * 吸收了（上游行情不會被重打），這裡回的是記憶體現成資料。
         */
        return sendJSON(res, 200, payload);
      } catch (e) {
        return sendJSON(res, 200, {
          ok: false,
          error: e.message,
          assets: {},
          vixCooling: null,
        });
      }
    }


    if (pathname === '/api/search') {
      const query = (q.q || '').trim();
      if (!query) return sendError(res, 400, 'EMPTY', '請輸入搜尋關鍵字', '可輸入代碼（AAPL / 0700）或名稱（騰訊 / Apple）');
      if (query.length > 40) return sendError(res, 400, 'TOO_LONG', '搜尋關鍵字過長');
      const results = await yahoo.search(query);
      if (!results.length) {
        return sendJSON(res, 200, { ok: true, count: 0, results: [], message: `查無「${query}」相關結果，請嘗試其他關鍵字` });
      }
      return sendJSON(res, 200, { ok: true, count: results.length, results });
    }

    if (pathname === '/api/analyze') {
      const raw = (q.symbol || q.s || '').trim();
      if (!raw) return sendError(res, 400, 'EMPTY', '請輸入股票代碼或名稱', '例如 AAPL、0700.HK、騰訊');
      const resolved = await resolveSymbol(raw);

      /*
       * ══════════════════════════════════════════════════════
       * 中概股不再回 403（2026-11 需求變更）
       * ══════════════════════════════════════════════════════
       * 舊版這裡有一道 `403 EXCLUDED_CHINA_ADR`：使用者直接查 BABA 會被擋，
       * 理由是「若只擋選股母體、放行單檔查詢，那分析這條路就繞過了規則」。
       *
       * 那道邏輯在當時是對的，但它成立的前提（「中概股是必須排除的」）
       * 已經被撤銷了。留著它會產生一個比原本的 bug 更嚴重的問題：
       *   · 母體不再排除中概股，但個股頁仍擋 → 同一檔股票在篩選結果
       *     看得到、點進去看不到，使用者只會覺得系統壞了。
       *   · 而且錯誤訊息會說「已依固定規則排除」，那句話現在是假的。
       *
       * 所以整段移除，不是把條件改鬆。中概股現在與其他美股完全相同。
       *
       * ⚠ 港股仍然可以查（原本就允許）：美股限定是「母體範圍」，
       *   個股查詢是使用者指名的研究，兩者作用域不同。
       */

      const earningsPromise = Promise.race([
        earningsCalendar.getUpcoming(resolved.symbol).catch(() => null),
        new Promise((r) => setTimeout(() => r(null), 3000)),
      ]);

      const data = await analyzer.analyze(resolved.symbol);

      /*
       * FP（K 線區間預測）與既有分析並行取數，但**不共用序列**：
       * FP 需要 10y 已復權序列，既有分析用 2y 未復權序列。
       * 兩者互不干擾，AC-01 要求的 probabilities / backtest 逐位元相同
       * 才得以成立（見 docs/K線預測與AI選股規格書_v1.1.md §2.4）。
       *
       * 以附帶方式（不是必要欄位）加入：FP 失敗時僅少一個卡片，
       * 不影響既有分析結果的可用性。
       */
      try {
        // analyzer 提供 snapshot.atrPct（ATR 佔現價百分比），作為
        // judge() 在回測未回傳 meanSigma 時的備援基準
        const atrPct = data?.snapshot?.atrPct;
        data.pred = await forecast.buildPrediction(datasource, resolved.symbol, {
          atrPct: typeof atrPct === 'number' ? atrPct : null,
        });
      } catch (e) {
        // 保底：即使建構過程意外擲出，也回傳結構完整的 pred
        data.pred = {
          symbol: resolved.symbol,
          status: 'error',
          reason: `預測模組異常：${e.message}`,
          horizons: {},
          note: '此為歷史分位數推估的價格區間，非價格預測，不構成投資建議',
        };
      }

      if (resolved.assumed) data.assumedMarket = resolved.assumed;
      /*
       * fuzzy 提示：resolveSymbol 若已經給了更精確的說明（例如「VIX 是
       * 槓桿 ETF，已改指到 ^VIX」），就用它的，不要被這句通用文案覆蓋。
       * 通用文案在「打錯字、系統猜了一個」的情境下是對的；但在
       * 「輸入是 ETF 名、實際給了指數」的情境下，它會把最重要的一句
       * 話（你看的不是你以為的東西）蓋掉。
       */
      if (resolved.fuzzy) {
        data.fuzzyMatchNote = resolved.fuzzyMatchNote
          || '未找到完全相符的標的，已顯示最相近的結果，請確認是否正確。';
      }
      if (resolved.candidates) data.candidates = resolved.candidates;

      /*
       * 統計可信度（取代方向機率，見 lib/credibility.js 的說明）。
       *
       * 這裡只用**已經算好的** pred 做加權評估，不重新取數、不重跑回測，
       * 因此對 /api/analyze 的耗時影響可忽略（純計算，< 1ms）。
       * 失敗時回傳 available:false，不影響主分析。
       */
      try {
        data.predCredibility = credibility.assess(data.pred, data.meta?.price);
      } catch (e) {
        data.predCredibility = { available: false, reason: `可信度評估失敗：${e.message}` };
      }

      /*
       * ── 行動建議（2026-12 新增）────────────────────────────
       *
       * 放在最後、且**只用溫度計快取**：
       *   · 快取路徑是純記憶體讀取，零成本
       *   · 沒有快取就傳 null，合成層會標記「未套用環境係數」
       *     而不是去發三個上游請求
       *
       * 為什麼不 await marketThermometer.read()：
       *   個股頁的使用者要的是「這一檔怎麼做」，不是「市場幾度」。
       *   為了補上環境係數而多等 3–8 秒（SPY + FRED × 2，FRED 常逾時），
       *   是拿主要目的去換次要資訊。而且 FRED 限流會影響到
       *   真正需要它的選股頁。
       *
       * 失敗時 actionPlan = null，前端整塊隱藏——
       * 不做「半殘的卡片」，那比沒有卡片更難讀。
       */
      data.earnings = await earningsPromise;

      const thermoCache = thermometerCache.us.data
        && (Date.now() - thermometerCache.us.at) < (60 * 60 * 1000)
        ? thermometerCache.us.data
        : null;
      data.actionPlan = buildActionPlan(data, thermoCache, data.earnings);

      /*
       * ── 主導指數共振（2026-12 新增）───────────────────────────
       *
       * 與溫度計同一個原則：**只用快取，不發請求**。
       *
       * 為什麼：個股頁要回答的是「這檔怎麼做」。指數共振是把它放到
       * 大盤背景裡看，那是補充資訊。若為了它去抓 5 個上游代碼
       * （且要等它們回來才能回應），單檔分析會從 3 秒變 8 秒，
       * 而使用者當下根本沒在等這件事。
       *
       * 快取怎麼會有：使用者開過選股頁（/api/picks 或 /api/screen
       * 都會觸發共振計算）之後就有了。這與溫度計的設計完全一致——
       * 「先看過大盤，個股頁才有大盤可對照」是合理的動線。
       *
       * 沒有快取時給 null，前端不顯示那一行（不做「暫無資料」的假區塊）。
       */
      data.indexConfluence = null;
      try {
        /*
         * indexConfluence.cached 是 { data, at } 的包裝（模組內部槽位），
         * 不是快照本身。取 .data 才是快照——若直接當快照用，
         * cachedSnap.ok 會是 undefined，整段靜默跳過，
         * 症狀是「個股頁永遠沒有共振資訊」而且沒有任何錯誤。
         */
        const slot = indexConfluence.cached;
        const cachedSnap = slot && slot.data ? slot.data : null;
        /*
         * ⚠ cacheAgeMs 本身**就是「距今幾毫秒」**，不是時間戳。
         * 不能再寫 Date.now() - cacheAgeMs —— 那會得到一個巨大的負數，
         * 於是「小於 TTL」永遠不成立，整段靜默跳過。
         * 症狀是「個股頁永遠沒有共振資訊」，而且沒有任何錯誤訊息。
         * （這個坑與 isFinite(null) 同類：看起來像在比時間，其實量綱錯了。）
         */
        const ageMs = indexConfluence.cacheAgeMs;
        if (cachedSnap && ageMs !== null && ageMs < indexConfluence.DEFAULTS.cacheTtlMs) {
          const IC = indexConfluence;

          /*
           * ── 產業從 pool 查，不從 analysis.meta ────────────────
           *
           * analyzer 完全不產 sector（它只做技術面），meta 裡沒有那個欄位。
           * 若硬用 `data.meta.sector`，永遠是 undefined →
           * pickPrimaryIndex 一律回 ES → 半導體股也會去對照標普。
           * 那不會報錯，只會讓「半導體該看 SOX」這件事靜默失效。
           *
           * 資料來源與 screener 完全一致（lib/pool 的快照），
           * 所以個股頁與選股表對同一檔股票會指向同一個指數。
           * 查不到（不在母體、港股、使用者自訂代碼）就退回 ES，
           * 那是誠實的預設而不是猜測——一般股的主要指數本來就是 ES。
           */
          let poolRow = null;
          try {
            const poolMod = require('../lib/pool');
            const sym = data.meta && data.meta.symbol;
            poolRow = sym && typeof poolMod.get === 'function' ? poolMod.get(sym) : null;
          } catch (_) { poolRow = null; }

          const gicsMod = require('../lib/gics');
          const sectorRaw = poolRow ? poolRow.sector : null;
          const subRaw = poolRow ? poolRow.subIndustry : null;
          const secMeta = sectorRaw ? gicsMod.sectorByGics(sectorRaw) : null;

          const stockInfo = {
            symbol: data.meta && data.meta.symbol,
            sector: sectorRaw,
            sectorLabel: secMeta ? secMeta.label : sectorRaw,
            subIndustry: subRaw ? gicsMod.subIndustryZh(subRaw) : null,
            subIndustryEn: subRaw,
            subIndustryKey: subRaw ? gicsMod.subKey(subRaw) : null,
          };

          const primary = IC.pickPrimaryIndex(stockInfo);

          /*
           * bias / risk 從 actionPlan.inputs 取。
           *
           * 為什麼不是 actionPlan.bundleBias：那個欄位不存在（我第一版
           * 寫錯，`x || 'neutral'` 於是永遠得到 neutral，整段濾網
           * 靜默失效——所有股票都會被判成「無方向，不套用大盤濾網」）。
           * 合成層把輸入值留在 inputs 裡，那才是唯一可信的來源。
           */
          const planInputs = (data.actionPlan && data.actionPlan.inputs) || {};
          const filtered = IC.applyFilter({
            symbol: data.meta && data.meta.symbol,
            bias: planInputs.bundleBias || 'neutral',
            risk: planInputs.bundleRisk || 'none',
            score: typeof data.score === 'number' ? data.score : null,
            sector: stockInfo.sector,
            subIndustry: stockInfo.subIndustry,
            subIndustryEn: stockInfo.subIndustryEn,
            subIndustryKey: stockInfo.subIndustryKey,
            sectorLabel: stockInfo.sectorLabel,
          }, cachedSnap);

          data.indexConfluence = {
            avgConfluenceScore: cachedSnap.avgConfluenceScore,
            scoredCount: cachedSnap.scoredCount,
            vixCooling: cachedSnap.vixCooling,
            gapAlertCount: cachedSnap.gapAlertCount,
            summary: cachedSnap.summary,
            /* 主導指數：這檔該看哪一檔（半導體→SOX、科技→NQ、其餘→ES） */
            primaryIndex: filtered.primaryIndex,
            primaryWhy: primary.why,
            verdict: filtered.verdict,
            verdictLabel: filtered.label,
            tag: filtered.tag,
            indexScore: filtered.index ? filtered.index.score : null,
            indexMaxScore: filtered.index ? filtered.index.maxScore : null,
            indexBias: filtered.index ? filtered.index.bias : null,
            indexRisk: filtered.index ? filtered.index.risk : null,
            reasons: filtered.reasons,
            sizeMultiplier: filtered.sizeMultiplier,
            /* 快取年齡要揭露：這是「N 分鐘前的大盤」，不是此刻的 */
            cacheAgeMs: ageMs,
            stale: false,
          };
        }
      } catch (e) {
        /* 共振只是補充資訊，任何失敗都不該影響個股分析的回應 */
        console.warn('[analyze] 共振對照失敗：' + (e && e.message ? e.message : String(e)));
        data.indexConfluence = null;
      }

      data.ok = true;
      return sendJSON(res, 200, data);
    }

    /*
     * K 線序列 — 時間區間切換
     *
     * 為什麼獨立於 /api/analyze：
     *   analyze 只回 250 根（控制回應大小），但切換到 2y/5y 需要更長歷史。
     *   若把 analyze 的切片放大，既有前端與 15 項 AC-01 斷言會全部受影響。
     */
    if (pathname === '/api/kline') {
      const raw = (q.symbol || '').trim();
      if (!raw) return sendError(res, 400, 'EMPTY', '請提供股票代碼', '例如 AAPL、0700.HK');

      /*
       * 週期白名單。與 /api/confluence/ohlc 一致。
       *
       * 這裡同樣不能轉發任意字串：interval 會一路拼進上游 URL。
       * 非法值一律退回 '1d'，不報錯 —— 那是「舊前端沒帶這個參數」
       * 的正常情況，不該讓它變成 400。
       *
       * 1wk 於 2026-12 加入（規格 §3.6 的 1H/1D/1W 三檔週期）。
       * 它本來就會被 datasource 直接透傳給上游，只是在這裡被白名單
       * 攔成 '1d' —— 也就是「選了週線卻拿到日線」，而且**不會報錯**，
       * 圖上只是看起來「週線怎麼這麼多根」。
       *
       * ⚠ v1.0.92 又踩了同一個坑：分鐘級（1m/5m/15m/30m）沒加進這份
       *   白名單，於是前端送 &interval=5m 會被靜默改成 '1d'。
       *   症狀極難認：/api/kline 回 200、candles 有 250 根、價位正確，
       *   只有「相鄰兩根相差一天」這件事是錯的 —— 而那是唯一的線索。
       *
       *   現在白名單與 lib/kline.js 的 INTRADAY_INTERVALS 共用同一份
       *   定義，新增週期只需要改那一個地方。
       *
       * ⚠ 「沒帶參數」與「帶了錯的值」必須分開處理。
       *   原本兩者都退回 '1d'：送 interval=7m 會回一份 200 OK 的日 K，
       *   而且因為 interval 已被改成 '1d'，後面的 normalizeRange
       *   會把 i5d 判斷成「日線不認得的區間」→ 使用者看到的是
       *   「不支援的時間區間 i5d」，但真正的問題是 7m。
       *   錯的訊息比沒有訊息更糟：它會把人往錯的方向查。
       */
      const KIV = ['1d', '1h', '1wk'].concat(KLINE_INTRADAY_INTERVALS);
      const rawIv = q.interval == null || q.interval === '' ? null : String(q.interval);
      if (rawIv !== null && KIV.indexOf(rawIv) < 0) {
        return sendError(res, 400, 'BAD_INTERVAL',
          `不支援的 K 線週期「${rawIv}」`, '可用值：' + KIV.join('、'));
      }
      const interval = rawIv || '1d';

      // range 先驗證，避免為了「非法區間」白跑一次上游取數
      const norm = kline.normalizeRange(q.range, interval);
      if (!norm.ok) return sendError(res, 400, norm.code, norm.message, norm.hint);

      const resolved = await resolveSymbol(raw);
      const res1 = await kline.getSeries(datasource, resolved.symbol, q.range || null, null, interval);
      if (!res1.ok) return sendError(res, 404, res1.code, res1.message, res1.hint);

      return sendJSON(res, 200, { ok: true, ...res1, requestedSymbol: raw });
    }

    /*
     * 區間走勢分析
     * ────────────────────────────────────────────────────────────
     * 使用者框一段時間，回傳「該區間的結構化分析 + 可選的 AI 敘述」。
     *
     * ── 為什麼 AI 不是主角 ──────────────────────────────────
     * 把 K 線丟給 LLM 說「分析這段」，它會生出看起來合理、
     * 但**無法核對**的高低點。本端點的做法是：
     *   lib/range-analysis 先算出所有數字（確定性）
     *   lib/range-ai 只把結論換句話說（可失敗、可回退）
     * 這樣每個數字都能追到計算過程，模型亂講會被 auditNumbers 攔下。
     *
     * ── 參數 ────────────────────────────────────────────────
     *   symbol  AAPL、0700.HK
     *   from    起始日 YYYY-MM-DD
     *   to      結束日 YYYY-MM-DD
     *   range   選填，取數視窗（3m/6m/1y/2y/5y）。預設 2y，
     *           因為使用者可能指定很久以前的區間，視窗太短會抓不到。
     *   ai      1 = 嘗試 LLM 敘述；其他值（預設）只回規則型
     *
     *   ── POST body（v1.0.51 新增，選填） ─────────────────────
     *   { layers: [{key,label,meaning}], drawn: {key: 文字} }
     *   前端的「已選圖層」與「目前排圖結果」。
     *
     *   為什麼用 POST 而不是繼續塞 query string：
     *   十個圖層各自的排列結果（八階 Fib 的八個價位、通道三軌、
     *   缺口清單…）加起來輕鬆超過 2 KB，而查詢字串在部分代理與
     *   CDN 上會被截斷。截斷後伺服器收到的是一段不完整的 JSON，
     *   解析失敗就變成「500 / 格式錯誤」——使用者完全無從得知
     *   真正原因是「他的圖層開太多」。GET 路徑完全保留，既有呼叫端
     *   一行都不必改。
     *
     *   ⚠ 圖層資訊只影響「AI 那一段怎麼講」，不影響任何數字計算。
     *   這是刻意的：若讓前端送來的圖層影響 range-analysis 的計算，
     *   同一個區間就會因為「開了什麼圖層」而得出不同的支撐壓力，
     *   那些數字就再也不能核對了。
     *
     * ── 為什麼 ai 預設關閉 ───────────────────────────────────
     * LLM 一次要 5–15 秒。使用者在圖上框選區間時期待「立即」看到
     * 數字結論，AI 敘述是第二步。預設關閉讓第一次請求穩定在 1 秒內，
     * 使用者想聽白話說明再按一次。
     */
    if (pathname === '/api/range-analysis' && (req.method === 'GET' || req.method === 'POST')) {
      const rawSymbol = (q.symbol || '').trim();
      if (!rawSymbol) {
        return sendError(res, 400, 'EMPTY', '請提供股票代碼', '例如 AAPL、0700.HK');
      }

      /* POST body：只取圖層資訊。
       *
       * 解析失敗**不中斷請求** —— 圖層是加分項，不是必要條件。
       * 若因為一段壞 JSON 就讓整個分析回 400，使用者會失去
       * 他本來就拿得到的計量參數，代價遠大於少了一層解讀。
       * 失敗時 layerCtx 保持 null，narrate 會退回「純數字解讀」。 */
      let layerCtx = null;
      if (req.method === 'POST') {
        try {
          const bodyRaw = await readBody(req, 5e5);
          const j = JSON.parse(bodyRaw || '{}');
          if (j && (Array.isArray(j.layers) || j.drawn)) {
            layerCtx = { layers: Array.isArray(j.layers) ? j.layers : [], drawn: j.drawn || {} };
          }
        } catch (e) {
          layerCtx = null;
        }
      }

      /* 日期格式先驗證：格式錯就別去打上游，省一次往返也省一次配額。 */
      const dateRe = /^\d{4}-\d{2}-\d{2}$/;
      if (q.from && !dateRe.test(q.from)) {
        return sendError(res, 400, 'BAD_DATE', `起始日期格式錯誤「${q.from}」`, '請用 YYYY-MM-DD');
      }
      if (q.to && !dateRe.test(q.to)) {
        return sendError(res, 400, 'BAD_DATE', `結束日期格式錯誤「${q.to}」`, '請用 YYYY-MM-DD');
      }
      if (q.from && q.to && q.from > q.to) {
        return sendError(res, 400, 'BAD_RANGE', '起始日期晚於結束日期', '請確認先後順序');
      }

      /* 框選路徑的兩個索引（可見區間的 0-based，含頭含尾）。
       *
       * 為什麼用索引而不是日期：框選發生在「可見的那 120 根」上，
       * 前端只知道它框了第 37 到第 82 根。若硬要換成日期再傳，
       * 得先假設時區與交易日曆，反而多一層可能出錯的換算。
       * 索引是畫面與資料之間唯一不會有歧義的座標。
       *
       * 兩個都給才算框選；只給一個視為參數錯誤，不猜。 */
      const hasIdx = q.i0 != null || q.i1 != null;
      let idx0 = null;
      let idx1 = null;
      if (hasIdx) {
        /* 只給一個就是參數錯，不能靜默退回日期路徑。
         * 退回的話使用者會拿到「整份 2 年資料」的分析結果，
         * 而他以為自己框了 40 根——數字看起來合理，範圍完全錯。 */
        if (q.i0 == null || q.i1 == null) {
          return sendError(res, 400, 'BAD_INDEX', '框選必須同時提供 i0 與 i1',
            '只給一個索引無法確定範圍；若要按日期分析請改用 from / to');
        }
        const a = Number(q.i0);
        const b = Number(q.i1);
        if (!Number.isInteger(a) || !Number.isInteger(b) || a < 0 || b < 0) {
          return sendError(res, 400, 'BAD_INDEX', '框選索引必須是兩個非負整數',
            '請提供 i0 與 i1（可見區間內的 0-based 索引，含頭含尾）');
        }
        if (a > b) {
          return sendError(res, 400, 'BAD_INDEX', '框選起點晚於終點', 'i0 必須小於或等於 i1');
        }
        /* 上限保護：一次框一萬根沒有意義，而且會讓後續計算變慢。
         * 800 根已涵蓋 3 年的日線，足夠任何合理分析。 */
        if (b - a + 1 > 800) {
          return sendError(res, 400, 'RANGE_TOO_LARGE',
            `一次最多框選 800 根 K 線，目前選了 ${b - a + 1} 根`,
            '請縮小選取範圍');
        }
        idx0 = a;
        idx1 = b;
      }

      const norm = kline.normalizeRange(q.range || '2y');
      if (!norm.ok) return sendError(res, 400, norm.code, norm.message, norm.hint);

      try {
        const resolved = await resolveSymbol(rawSymbol);
        const series = await kline.getSeries(
          datasource, resolved.symbol, q.range || '2y', null
        );
        if (!series.ok) {
          return sendError(res, 404, series.code || 'NO_DATA',
            series.message || `${resolved.symbol} 取不到日線資料`,
            series.hint || null);
        }

        /* 框選索引的基準是「前端拿到的完整序列」。
         *
         * 前端呼叫 /api/kline 取的是同一份 series.candles（同 range、
         * 同 symbol、同快取），所以索引可以直接對應。但為了不讓
         * 越界索引變成靜默錯誤（切片成空陣列 → 「沒有資料」），
         * 這裡明確擋下並回報實際長度。
         *
         * 用 `vs`（可視起點）而不是直接 slice：框選的是完整序列的
         * 子區間，不是「可見視窗的子區間」。前端負責把 viewStart
         * 加進去，伺服器只認完整序列座標。 */
        if (hasIdx) {
          const total = series.candles.length;
          if (idx1 >= total) {
            return sendError(res, 400, 'INDEX_OUT_OF_RANGE',
              `框選範圍超出資料長度（選到第 ${idx1 + 1} 根，實際只有 ${total} 根）`,
              '請縮小選取範圍或改用較長的 range');
          }
        }

        const sliced = hasIdx
          ? series.candles.slice(idx0, idx1 + 1)
          : series.candles;

        const result = rangeAnalysis.analyzeRange(sliced, {
          symbol: resolved.symbol,
          /* 框選時不再按日期二次篩選：切片已經就是使用者選的那段。
           * 若同時給日期，會出現「框了 40 根但日期只涵蓋 12 根」
           * 的矛盾，那種結果比不給更難解釋。 */
          from: hasIdx ? null : (q.from || null),
          to: hasIdx ? null : (q.to || null),
        });

        /* 框選時把「使用者實際選了哪幾根」記進結果，
           面板才能顯示「第 38–83 根」而不必前端自己算。 */
        if (hasIdx) {
          result.selection = {
            i0: idx0,
            i1: idx1,
            count: idx1 - idx0 + 1,
            totalAvailable: series.candles.length,
          };
        }

        /* 復權狀態要外露：未復權的價格在除息日前偏高，
           使用者拿它跟現價比會覺得「怎麼對不上」。 */
        result.adj = series.adj || 'none';
        result.source = series.source || null;
        result.rangeLabel = series.rangeLabel || null;

        const wantAi = String(q.ai || '') === '1';
        let narrative = null;
        if (wantAi) {
          /* 把圖層資訊一起交給 narrate。
           *
           * narrate 內部會把它接在 facts 之後送給模型，並且
           * **只允許模型引用這些已列出的價位** —— 圖層文字同樣
           * 進白名單，所以模型不能拿圖層裡沒有的價位講故事。
           * 這一點比「多給模型一些上下文」更重要：
           * 多給上下文會提高流暢度，多給白名單才會降低幻覺。 */
          narrative = await rangeAi.narrate(result, { layerContext: layerCtx });
        } else {
          narrative = rangeAi.buildRuleNarrative(result, { layerContext: layerCtx });
          narrative.note = '未啟用 AI（ai=1 可取得白話敘述）';
        }

        /* 回傳給前端的圖層摘要。
         *
         * 只回「有沒有產出」與「幾個有產出」，不回整包 drawn ——
         * 前端已經有那份資料（就是它自己送出去的），再回一次
         * 只是讓回應變大。但 note 必須回：那是「某層算不出來」
         * 的唯一線索，少了它使用者會以為 AI 忽略了那層。 */
        const layerSummary = (function () {
          if (!layerCtx) return null;
          const ls = Array.isArray(layerCtx.layers) ? layerCtx.layers : [];
          const dr = layerCtx.drawn || {};
          const drawnKeys = Object.keys(dr).filter((k) => {
            const v = dr[k];
            return typeof v === 'string' && v.length > 0;
          });
          const emptyLayers = ls
            .filter((l) => l && l.key && !dr[l.key])
            .map((l) => l.label || l.key);
          return {
            layers: ls,
            drawnCount: drawnKeys.length,
            note: emptyLayers.length
              ? `以下圖層在這一幀沒有產出可引用的價位：${emptyLayers.join('、')}`
              : null,
          };
        })();

        /* 注意 spread 的順序：
         *
         *   result.ok 代表「這一段能不能給出結論」（可能是 false）
         *   外層 ok   代表「這次請求有沒有成功」（一定是 true）
         *
         * 這兩個是不同的東西。原本寫成 `{ ok: true, ...result }`，
         * result.ok=false 會把外層的 true 蓋掉，於是前端看到
         * ok:false 就當成「伺服器故障」，顯示「無法取得資料」——
         * 而實際上資料取到了，只是區間內沒有交易日。
         * 使用者因此收到一句完全不對的原因，也就無從修正他的選擇。
         *
         * 現在把 httpOk 與 ok 分開：ok 一律 true（請求成功），
         * 分析結果的可用性放在 analyzeOk。
         */
        return sendJSON(res, 200, {
          ...result,
          ok: true,
          httpOk: true,
          analyzeOk: result.ok === true,
          narrative,
          layerContext: layerSummary,
        });
      } catch (e) {
        return sendJSON(res, 200, {
          ok: false,
          error: {
            code: 'RANGE_FAIL',
            message: `區間分析失敗：${e.message}`,
            hint: '請稍後重試或改用其他區間',
          },
        });
      }
    }

    /*

     * 前端畫箭頭時要能回答「這個箭頭歷史上準不準」。
     * 沒有這個數字的箭頭只是裝飾，而使用者會當成建議。
     *
     * 資料來源：`reports/trend-backtest/latest.json`，由 `npm run trend:backtest`
     * 產出（scripts/trend-backtest/run.cjs）。**不在請求時即時計算**——
     * 那個回測要跑 500 檔 × 10 年，是分鐘級的批次工作，
     * 放進 HTTP 請求裡會直接逾時，而且每天結果都一樣，沒有即時算的價值。
     *
     * 為什麼路徑是 reports/ 而不是 data/（這一點踩過）：
     *   Render 的持久磁碟掛在 data/（見 render.yaml），
     *   **掛載點會蓋掉映像裡整個 data/ 目錄**。
     *   檔案 commit 進 repo 也一樣讀不到，端點會一直回 404，
     *   而程式看起來完全正常——最難查的那種錯。
     *   reports/ 不參與磁碟掛載，是唯讀產出物的正確位置。
     *
     * 檔案不存在時回 404 + 明確代碼，不是 500：
     * 「還沒跑過回測」是正常狀態（新環境、剛 clone），
     * 不是伺服器故障。前端據此顯示「尚無統計資料」而不是報錯。
     */
    if (pathname === '/api/trend-backtest' && req.method === 'GET') {
      const p = path.join(ROOT_DIR, 'reports', 'trend-backtest', 'latest.json');
      if (!fs.existsSync(p)) {
        return sendError(res, 404, 'BACKTEST_ABSENT',
          '尚未產生趨勢信號回測報告',
          '請在伺服器執行 npm run trend:backtest 後重新整理');
      }
      const raw = await fs.promises.readFile(p, 'utf8');
      const rep = JSON.parse(raw);
      return sendJSON(res, 200, { ok: true, ...rep });
    }

    /*
     * 見頂信號回測統計
     * ────────────────────────────────────────────────────────────
     * 與上面 trend-backtest 同一個模式：讀 `reports/peak-backtest/latest.json`
     * （由 npm run peak:backtest 產出），不在請求時即時計算。
     *
     * 為什麼要獨立一個端點而不是併進 trend-backtest：
     *   兩者的統計**單位不同**。趨勢信號算的是「勝率」（未來是否往某方向走），
     *   見頂信號算的是「精確率／召回率」（是否命中真實波段高點）。
     *   併成一個回應會讓前端很難說明「這個 45% 是什麼的 45%」——
     *   而混淆這兩種百分比，正是最容易誤導使用者的地方。
     *
     * 同樣回 404 + BACKTEST_ABSENT 而不是 500：沒跑過回測是新環境的正常狀態。
     */
    if (pathname === '/api/peak-backtest' && req.method === 'GET') {
      const p = path.join(ROOT_DIR, 'reports', 'peak-backtest', 'latest.json');
      if (!fs.existsSync(p)) {
        return sendError(res, 404, 'BACKTEST_ABSENT',
          '尚未產生見頂信號回測報告',
          '請在伺服器執行 npm run peak:backtest 後重新整理');
      }
      const raw = await fs.promises.readFile(p, 'utf8');
      const rep = JSON.parse(raw);
      return sendJSON(res, 200, { ok: true, ...rep });
    }

    /*
     * AI 選股 — 即時篩選
     *
     * 全部條件走 URL query，由 screener.normalizeOptions 統一驗證。
     * 參數錯誤一律 400 BAD_PARAMS，並把「哪一個欄位錯、錯在哪」寫在人話裡，
     * 讓前端能直接顯示，而不是丟一句「請求失敗」。
     */

  return false;
};
