'use strict';

/**
 * 選股、VCP 候選池與每日快照路由
 * /api/screen, /api/screen/meta, /api/vcp-pool, /api/picks
 */

const datasource = require('../lib/datasource');
const analyzer = require('../lib/analyzer');
const forecast = require('../lib/forecast');
const screener = require('../lib/screener');
const scheduler = require('../lib/scheduler');
const pool = require('../lib/pool');
const gics = require('../lib/gics');
const sectorFlow = require('../lib/sector-flow');
const vcpStore = require('../lib/vcp-store');
const vcpPoolFormat = require('../lib/vcp-pool');
const marketThermometer = require('../lib/market-thermometer');
const threePoolScreener = require('../lib/three-pool-screener');

module.exports = async function handleScreenRoutes(req, res, pathname, q, ctx) {
  const { thermometerCache, sendJSON, sendError, allowDestructive } = ctx;

    if (pathname === '/api/screen/three-pool') {
      const strategyPool = String(q.pool || 'trend').trim().toLowerCase();
      if (!threePoolScreener.POOL_META[strategyPool]) {
        return sendError(res, 400, 'INVALID_POOL', `不支援的策略池：${strategyPool}`, '可用參數：pool=trend|oversold|value');
      }
      const market = String(q.market || 'us').trim().toLowerCase() === 'hk' ? 'hk' : 'us';
      const excludeImminentEarnings = !(q.excludeEarnings === '0' || q.excludeEarnings === 'false');
      const strongSectorOnly = q.strongSector === undefined || q.strongSector === ''
        ? undefined
        : (q.strongSector === '1' || q.strongSector === 'true');
      const limit = Number(q.limit) || 15;
      const force = q.refresh === '1' || q.force === '1';

      const out = await threePoolScreener.runThreePoolScreen(
        { analyzer, datasource, symbols: pool.byMarket(market) },
        { strategyPool, market, excludeImminentEarnings, strongSectorOnly, limit, force }
      );
      return sendJSON(res, 200, out);
    }

    if (pathname === '/api/screen') {
      /*
       * 版塊輪動決策路徑已停用（P0-6）
       * ────────────────────────────────────────────────────────────
       *
       * 舊行為：sectorFlow=1 → 三階段漏斗（優勢版塊 → 動態池 → 個股）。
       * 新行為：明確回報「已停用」並附替代路徑，**不降級成一般篩選**。
       *
       * 為什麼不降級成一般篩選就好：
       *   使用者送了 sectorFlow=1，意思是「我要版塊前置的結果」。若默默
       *   回一份全母體篩選清單，他會拿著一份沒有版塊依據的名單去做決策，
       *   而且以為那就是版塊輪動的產物。那是最糟的失敗模式——假成功。
       *
       * 為什麼用 410 而不是 200 + ok:false：
       *   200 的語意是「這個資源現在存在，內容是這些」。這條路徑已經
       *   被移除，不是「暫時算不出來」。410 Gone 讓快取層、監控、外部
       *   呼叫端都能用標準語意判斷「不要再試了，去改呼叫方式」。
       *   而 ok:false + code 仍一併附上，讓既有前端錯誤卡能顯示人話。
       *
       * 為什麼不在這裡直接 redirect 到一般篩選：
       *   靜默改寫使用者的意圖比報錯更危險。前端會看到 410 並提供
       *   「改用一般篩選」按鈕——那是一個有意識的選擇，不是被偷偷換掉。
       */
      const useSectorFlow = q.sectorFlow === '1' || q.sectorFlow === 'true';

      if (useSectorFlow) {
        const off = await sectorFlow.buildSectorFlow({ datasource }, {});
        return sendJSON(res, 410, {
          ok: false,
          error: {
            code: off.code || sectorFlow.DISABLED_CODE,
            message: off.message,
            hint: off.hint,
          },
          migration: off.migration || null,
          // 讓前端不必另外打一支 API 就知道「該把勾選框關掉」
          sectorFlowDisabled: true,
          decisionPath: {
            enabled: sectorFlow.DECISION_PATH_ENABLED,
            replacement: '五因子評分（RS／流動性／量能／趨勢／進場）+ GICS 版塊後置去重',
          },
          rows: [],
          stats: null,
          poolSummary: pool.summary(),
        });
      }

      const norm = screener.normalizeOptions(q);
      if (!norm.ok) {
        /*
         * 這行提示是 API 的**唯一**參數文件——使用者拼錯參數時，
         * 能看到的就只有這裡。所以 vcp 必須列進來：它是一個會
         * 改變篩選結果的開關（符合突破時豁免距買區上限），
         * 沒列在這裡等於對使用者隱藏了這個能力。
         */
        return sendError(res, 400, norm.code, norm.message,
          `可用參數：market（all/us/hk）、minScore、maxDistAtr、minPrice、minAvgVol、maxAtrPct、`
          + `requirePred、vcp（1/0，標記跳空突破）、limit（1-200）、`
          + `requireTroughQuality（1/0，見底品質硬性三條件）、minTroughScore（0-100，見底分數下限）、`
          + `sortBy（${[...screener.SORTABLE].join('/')}）、sortDir（asc/desc）`);
      }

      // market=hk 現在回港股核心池；all/us 仍是美股母體
      const symbols = pool.byMarket(norm.opts.market);
      const p = pool.summary();
      if (!symbols.length) {
        /* 走到這裡只剩兩種可能：港股池快照遺失，或呼叫端傳了預期外的市場。
           兩者都要說清楚是「母體檔有問題」，而不是「今天沒有符合條件的標的」——
           後者會讓使用者一直重試，而重試永遠不會成功。 */
        const isHKAsk = String(norm.opts.market).toLowerCase() === 'hk';
        return sendJSON(res, 200, {
          ok: true, opts: norm.opts, rows: [],
          stats: {
            pool: 0, checked: 0, passed: 0, returned: 0, excluded: 0, failed: 0,
            excludeReasons: [],
            notes: [isHKAsk
              ? '港股核心池快照（lib/pool-hk-core.json）遺失或內容無效，無法執行港股篩選'
              : '標的池僅納入在美國交易所上市的個股，因此該市場沒有成員'],
          },
          poolSummary: p,
        });
      }

      /*
       * 把環境溫度計傳給篩選器。
       *
       * 這裡刻意**不等待**溫度計太久：它是加分資訊，不該讓篩選
       * 多等一次 FRED。但也不能完全不傳，否則風險預算只看得到
       * 價格趨勢，看不到信用市場。
       *
       * 做法：若快取還新鮮就直接用；否則給一個短上限（3.5 秒）
       * 去抓，逾時就當作沒有這一層——篩選照常跑完，只是風險預算
       * 退回 regime 的結論。
       */
      let thermoForScreen = null;
      {
        const TTL = 10 * 60 * 1000;
        if (thermometerCache.us.data && (Date.now() - thermometerCache.us.at) < TTL) {
          thermoForScreen = thermometerCache.us.data;
        } else {
          try {
            /* 選股頁以美股為基準（與預設市場一致）；港股篩選的溫度計
               由前端 /api/market-thermometer?market=hk 另抓。 */
            const p = marketThermometer.read({ datasource, market: 'us' });
            const timeout = new Promise((resolve) => setTimeout(() => resolve(null), 3500));
            const got = await Promise.race([p, timeout]);
            if (got) {
              thermometerCache.us = { at: Date.now(), data: got };
              thermoForScreen = got;
            }
          } catch (_) {
            thermoForScreen = null;
          }
        }
      }

      /*
       * 大盤共振快照：與溫度計一起準備，因為兩者都是「全市場屬性」。
       *
       * 這裡**不新增等待時間**——溫度計那段已經有 3.5 秒上限，
       * 共振快照有自己的 10 分鐘快取，且與溫度計平行發出。
       * 若快照拿不到就傳 null，screener 會整段跳過共振標註，
       * 選股照常產出（不該讓一個裝飾性標籤拖垮主流程）。
       *
       * 為什麼優先用快取、不主動 refresh：
       *   一次會打 5 個上游代碼。使用者按「重新篩選」時
       *   期待的是新的選股結果，不是新的指數快照——
       *   指數快照 10 分鐘內不會有實質變化。
       */
      let confluenceForScreen = null;
      try {
        const p = indexConfluence.readIndexConfluence({ datasource });
        const timeout = new Promise((resolve) => setTimeout(() => resolve(null), 4000));
        confluenceForScreen = await Promise.race([p, timeout]);
      } catch (_) {
        confluenceForScreen = null;
      }

      const out = await screener.screen(
        {
          analyzer, forecast, datasource, symbols,
          thermometer: thermoForScreen,
          indexConfluence: confluenceForScreen,
        },
        q,
        {
          concurrency: Number(process.env.SCREEN_CONCURRENCY) || screener.DEFAULT_CONCURRENCY,
          budgetMs: screener.budgetFromEnv(screener.DEFAULT_BUDGET_MS),
        }
      );
      if (!out.ok) {
        return sendError(res, 400, out.error.code, out.error.message);
      }
      return sendJSON(res, 200, {
        ...out,
        poolSummary: p,
        /* 快照摘要一併回傳，讓前端能顯示「本次大盤共振 7/11」
           而不必再打一次 /api/index-confluence */
        indexConfluence: confluenceForScreen ? {
          ok: confluenceForScreen.ok === true,
          avgConfluenceScore: confluenceForScreen.avgConfluenceScore,
          scoredCount: confluenceForScreen.scoredCount,
          vixCooling: confluenceForScreen.vixCooling,
          gapAlertCount: confluenceForScreen.gapAlertCount,
          missing: confluenceForScreen.missing,
          summary: confluenceForScreen.summary,
          cached: confluenceForScreen.cached === true,
        } : null,
      });
    }

    /*
     * 跳空突破候選池
     * ----------------------------------------------------------
     * 輸出是【候選清單】，不是買進訊號。4 條硬門檻只做資格篩選，
     * 排序分只做池內先後。詳見 docs/VCP候選池-使用說明與權重依據。
     *
     * ── 為什麼這個端點與 /api/picks 長得不一樣 ─────────────
     *
     * /api/picks 一次掃 500 檔用 4 分鐘預算，但它跑的是 screener，
     * 可以靠 budgetMs 中途截斷、回報「已檢查 N 檔」。
     *
     * VCP 不能截斷：它要對「每一檔」算 BBW 的 120 日分位，
     * 少掃一檔就是少一個候選，沒有「部分結果」這種東西。
     * 而完整掃描實測 90 秒以上，遠超 Render 的 30 秒連線上限。
     *
     * 所以拆成「啟動 + 輪詢」：
     *
     *   GET /api/vcp-pool
     *     今日已有快照 → 直接回資料（毫秒級）
     *     今日尚無快照 → 啟動背景掃描，回 state:'running'
     *     掃描進行中   → 回 state:'running' + 進度
     *     剛完成       → 回資料
     *     失敗         → 回 state:'error' + 原因
     *
     *   GET /api/vcp-pool?preview=1   只讀，絕不觸發掃描
     *   GET /api/vcp-pool?run=1       強制重掃（需 token，與 picks 同一把）
     *   GET /api/vcp-pool?format=text CLI 同款排版文字（除錯／貼報告用）
     *   GET /api/vcp-pool?status=1    只回狀態（輪詢用，不帶資料，回應極小）
     */
    if (pathname === '/api/vcp-pool') {
      const force = q.run === '1' || q.force === '1';
      const previewOnly = q.preview === '1';
      const statusOnly = q.status === '1';
      const wantText = q.format === 'text';
      const token = process.env.PICKS_TOKEN || '';

      if (force && token && String(q.token || '') !== token) {
        return sendError(res, 403, 'FORBIDDEN', '強制重掃需要有效的 token',
          '請在 query 帶上 token=…（伺服器端設定 PICKS_TOKEN）');
      }

      // 輪詢用：只回狀態，不帶任何資料。前端每 2 秒打一次，回應必須極小。
      if (statusOnly) {
        /* 輪詢也必須帶同一個 market，否則港股頁會輪詢到美股的 key，
           永遠等不到自己那一份快照完成（表現是「一直轉圈」）。 */
        const pollMarket = String(q.market || 'us').toLowerCase() === 'hk' ? 'hk' : 'us';
        const st = vcpStore.getStatus();
        const baseNow = scheduler.dateKey(scheduler.lastSettledCutoff());
        const keyNow = pollMarket === 'hk' ? `${baseNow}-hk` : baseNow;
        const existing = vcpStore.readSnapshot(keyNow);
        return sendJSON(res, 200, {
          ok: true,
          ...st,
          market: pollMarket,
          hasSnapshot: !!existing,
          key: st.key || keyNow,
        });
      }

      /*
       * ══════════════════════════════════════════════════════════
       * 快照 key 必須分市場
       * ══════════════════════════════════════════════════════════
       *
       * 原本 key 就是日期（`2026-12-02`），一份快照。
       * 支援港股之後，若兩邊共用同一個 key，第一個掃完的市場會寫檔，
       * 第二個市場的使用者讀到的是**另一個市場的候選**——而且是
       * 「今日已有快照」的鎖擋著，讓它永遠不會被修正。
       *
       * 這種錯誤的表現是「港股候選裡出現 NVDA」，但畫面上完全正常，
       * 沒有任何欄位會洩漏它其實是美股快照。所以 key 必須含市場。
       *
       * 美股的 key 保持原樣（不帶後綴），這樣既有的歷史快照檔
       * 仍然讀得到，不會因為改版而讓過去 7 天的紀錄變成孤兒。
       */
      const vcpMarket = String(q.market || 'us').toLowerCase() === 'hk' ? 'hk' : 'us';
      /*
       * 這裡原本寫 `status.key`，但 status 這個識別字在整個區塊內從未宣告
       * （statusOnly 分支裡的狀態變數叫 st，且是塊級作用域）。
       * 後果是任何不帶 ?status=1 的請求都會拋 ReferenceError，
       * 被外層 catch 轉成 500 UPSTREAM_ERROR，形成「端點永遠失敗」。
       * 改為直接向 store 取當前快照 key，語義與原意一致。
       */
      const baseKey = (vcpStore.getStatus() || {}).key || scheduler.dateKey(scheduler.lastSettledCutoff());
      const key = vcpMarket === 'hk' ? `${baseKey}-hk` : baseKey;
      let snapshot = vcpStore.readSnapshot(key);

      /*
       * 觸發條件：沒有快照、且不是在「只讀」或「已在跑」的狀態。
       * force 時無條件啟動（由 startScan 內部的 inflight 鎖保證不重入）。
       */
      let triggered = null;
      if (!previewOnly && (force || !snapshot)) {
        /*
         * 母體依 ?market= 選擇。港股池只有 147 檔（美股 500 檔的 30%），
         * 以同樣併發度掃描約需 5–7 秒，在需求要求的 15–20 秒內。
         */
        triggered = vcpStore.startScan(
          { datasource, universe: pool.byMarket(vcpMarket), market: vcpMarket },
          {
            force,
            /* key 是「快照檔名」，date 是「用哪一根 K 線當基準」。
               兩者必須分開：港股 key 是 `2026-12-02-hk`，但 buildPool
               會拿 date 去跟 K 線的 ISO 日期做**字串精確比對**，
               傳 `-hk` 進去會讓每一檔都 findIndex 不到 → 全部退回
               最後一根，等於港股快照悄悄用了錯誤的基準日。 */
            key,
            concurrency: Number(process.env.VCP_CONCURRENCY) || undefined,
          }
        );
        // 剛啟動時再讀一次：若是「已在進行中」，snapshot 仍是 null
        if (!snapshot) snapshot = vcpStore.readSnapshot(key);
      }

      const st = vcpStore.getStatus();

      /*
       * 掃描中且還沒有任何資料 → 回 202。
       *
       * 為什麼不是 200：這不是錯誤，但也還不是結果。用 202（Accepted）
       * 讓呼叫端能從狀態碼就分辨「要繼續等」與「可以用了」，
       * 不必去 parse 回應內容才知道。
       */
      if (!snapshot && (st.running || st.state === 'running')) {
        return sendJSON(res, 202, {
          ok: true,
          pending: true,
          key,
          state: 'running',
          progress: st.progress,
          elapsedMs: st.startedAt ? Date.now() - st.startedAt : null,
          message: `正在掃描 ${st.progress.total} 檔（已完成 ${st.progress.done}），`
            + '約需 1–2 分鐘。前端請每 2 秒輪詢 ?status=1 直到 done。',
        });
      }

      if (!snapshot && st.state === 'error') {
        return sendError(res, 503, 'SCAN_FAILED', st.error || '掃描失敗',
          '可稍後重試，或帶 ?run=1&token=… 強制重掃');
      }

      if (!snapshot) {
        return sendJSON(res, 200, {
          ok: true,
          pending: false,
          key,
          state: previewOnly ? 'idle' : 'idle',
          hasSnapshot: false,
          message: previewOnly
            ? `今日（${key}）尚無快照。這是只讀請求，未觸發掃描。`
            : `今日（${key}）尚無快照，且掃描未啟動。`,
          history: vcpStore.listRecent(10),
        });
      }

      /*
       * ── 新鮮度 ─────────────────────────────────────────────
       *
       * 快照的 key 是「最近已收盤日」，不是「今天」。美股在台北時間
       * 白天還沒收盤，此時 key 會是前一個交易日——這是正確的行為，
       * 但如果畫面上只寫「資料日期」，使用者會以為資料壞了。
       *
       * 所以 ageDays 用「key 與今天相差幾個日曆日」表示，
       * 並在 note 裡明講「這是最近一個已收盤交易日」。
       */
      const ageDays = (() => {
        try {
          const k = new Date(key + 'T00:00:00Z').getTime();
          const t = new Date(scheduler.dateKey(new Date()) + 'T00:00:00Z').getTime();
          return Math.max(0, Math.round((t - k) / 86400000));
        } catch (_) { return null; }
      })();

      const payload = snapshot.pool;

      /*
       * 只回「當日有候選」的完整結構，也回被拒統計。
       * 被拒明細（rejected 陣列，最多可達數百筆）預設不回——它對
       * 前端沒有用處，卻會讓回應膨脹數十倍。需要時帶 ?rejected=1。
       */
      const out = {
        ok: true,
        kind: payload.kind,
        disclaimer: payload.disclaimer,
        key,
        state: 'done',
        pending: false,
        hasSnapshot: true,
        generatedAt: snapshot.generatedAt,
        cutoffUtc: snapshot.cutoffUtc,
        durationMs: snapshot.durationMs,
        range: snapshot.range,
        thresholds: payload.thresholds,
        rankWeights: payload.rankWeights,
        candidates: payload.candidates,
        stats: payload.stats,
        fetchFailed: snapshot.stats ? {
          universe: snapshot.stats.universe,
          scanned: snapshot.stats.scanned,
          failed: snapshot.stats.failed,
        } : null,
        staleness: {
          snapshotKey: key,
          ageDays,
          // key 落後今天 0–1 天屬正常（盤前／假日），不動它就用「最近交易日」表述
          stale: ageDays == null ? null : ageDays > 3,
          note: ageDays == null
            ? '無法判斷快照日期'
            : (ageDays > 3
              ? `此快照為 ${ageDays} 天前，可能已過期`
              : `資料日期 ${key}（最近一個已收盤交易日）`),
        },
        history: vcpStore.listRecent(10),
      };

      if (q.rejected === '1') out.rejected = payload.rejected;

      if (wantText) {
        // CLI 同款排版，方便貼進報告或直接看一眼
        return sendJSON(res, 200, {
          ok: true,
          key,
          text: vcpPoolFormat.render(payload, { limit: Number(q.limit) || 20 }),
        });
      }

      return sendJSON(res, 200, out);
    }

    /*
     * 每日候選清單 — 惰性補跑（lazy catch-up）
     *
     * 這個端點同時扮演三個角色（見 lib/scheduler.js）：
     *   1. 一般訪問（預設）：今日已有資料就毫秒級回傳；今日尚無資料則
     *      當場補跑一次（約 8–40 秒）。這正是「休眠再久，第一個訪問者
     *      也會補上當日清單」的實作方式。
     *   2. ?preview=1：只讀不跑。前端要「先問有沒有、再決定要不要等」時使用。
     *   3. ?run=1：強制重跑（外部 cron 用）。若設定了 PICKS_TOKEN 則需帶 token。
     */
    if (pathname === '/api/picks') {
      const force = q.run === '1' || q.force === '1';
      const previewOnly = q.preview === '1';
      const token = process.env.PICKS_TOKEN || '';
      if (force && token && String(q.token || '') !== token) {
        return sendError(res, 403, 'FORBIDDEN', '強制重跑需要有效的 token', '請在 query 帶上 token=…（伺服器端設定 PICKS_TOKEN）');
      }

      let out;
      if (previewOnly && !force) {
        // 純讀取：不觸發計算，只回報「今日有沒有、最近幾天有」
        const cutoff = scheduler.lastSettledCutoff();
        const key = scheduler.dateKey(cutoff);
        const existing = scheduler.readDaily(key);
        out = {
          ran: false,
          key,
          reason: existing ? '今日已有資料' : '今日尚無資料（一般訪問會自動補跑）',
          payload: existing,
        };
      } else {
        out = await scheduler.maybeRun(
          { analyzer, forecast, datasource, symbols: pool.byMarket('all') },
          screener,
          { force }
        );
      }

      const payload = out.payload || null;
      /*
       * 舊快照回填（讀取時補齊，不改寫檔案）。
       *
       * ── 為什麼需要這一段 ──────────────────────────────────
       * /api/picks 讀的是**當天的靜態快照**。GICS 版塊／子產業與中概股標記
       * 是 2026-11 才加進 rows 的，所以在那之前產生的快照整批沒有這些欄位。
       *
       * 這造成兩個使用者看得到的問題：
       *   1. 「所屬版塊」整欄空白 → 前端為避免表頭對不上而整欄隱藏，
       *      使用者看到的是「這張表沒有版塊」，而不是「這批資料比較舊」。
       *   2. 版塊去重的說明列消失（沒有 sector 就無法判斷衝突）。
       *
       * 補齊的資料**完全來自 pool-us-500.json**（本機檔案，零上游請求），
       * 所以對舊快照補標籤是純查表的動作，不會因為上游限流而失敗。
       *
       * 刻意**不回寫快照檔**：快照是「當時的歷史紀錄」，改寫它等於
       * 用今天的母體去粉飾昨天的結果。補齊只發生在回應這一層。
       */
      const backfill = (list) => (list || []).map((r) => {
        if (r.sector || r.sectorKnown !== undefined) return r;
        const p = pool.get(r.symbol);
        if (p && p.sector) {
          const sec = gics.sectorByGics(p.sector);
          const withSector = Object.assign({}, r, {
            sector: p.sector,
            sectorLabel: sec ? sec.label : p.sector,
            sectorGics: p.sector,
            sectorKey: sec ? sec.key : null,
            sectorSource: 'pool-backfill',
            sectorKnown: true,
          });
          if (p.subIndustry) {
            withSector.subIndustryEn = p.subIndustry;
            withSector.subIndustry = gics.subIndustryZh(p.subIndustry);
            withSector.subIndustryKey = gics.subKey(p.subIndustry);
          }
          if (p.chinaAdr) withSector.chinaAdr = true;
          return withSector;
        }
        /* 查不到（港股、或代碼寫法不同）：明確標成「不在母體」，
           而不是 null —— null 會讓前端無法區分「舊快照沒這個欄位」
           與「這檔不在母體」，兩者的顯示方式應該不同。 */
        return Object.assign({}, r, {
          sector: null, sectorLabel: '〔不在母體〕', sectorKnown: false,
        });
      });

      /*
       * ── 快照新鮮度（staleness）────────────────────────────────
       *
       * 為什麼必須明示，不能靠呼叫端自己看 generatedAt 判斷：
       *
       * 這個端點供應的是「當天收盤後的靜態快照」。若排程沒跑成功
       * （休眠超時、上游全掛、Render 重啟），它會**繼續供應前一天的
       * 快照**，而回應看起來完全正常：ok:true、rows 有 60 筆。
       *
       * 實際發生的情況：2026-11-27 的快照被供應了兩天，
       * 表格上出現 SSNLF 這種「ATR 0%、距買區 -2155 萬 ATR」的列。
       * 使用者看到的是「今天的選股結果」，實際是兩天前、由舊版
       * 未含 Gate 的流程產生的資料——兩層誤解疊在一起，
       * 而畫面上沒有任何一處提到「這批資料不是今天的」。
       *
       * 因此這裡把「這份快照是哪一天的、離現在幾天、是否已過期」
       * 明示成結構化欄位，讓前端可以據此顯示警示，
       * 也讓外部呼叫端能用程式判斷，而不是去 parse generatedAt。
       */
      const ageDays = (() => {
        if (!payload || !payload.cutoffUtc) return null;
        const cut = new Date(payload.cutoffUtc).getTime();
        if (!isFinite(cut)) return null;
        return Math.max(0, Math.floor((Date.now() - cut) / 86400000));
      })();

      /*
       * ── 今日擇要（digest）──────────────────────────────────────
       *
       * 為什麼在回應層才算，而不是產生快照時就算好存進檔案：
       *
       *   ① digest 依賴 rows 的 sector 欄位，而舊快照的 sector 是在
       *      **這裡**（backfill）才補上的。若在產生快照時算，舊快照
       *      的 digest 會是「板塊共振：無資料」，即使補齊後明明有。
       *   ② 摘要規則是會反覆調整的東西（什麼算安全邊際、什麼算追高）。
       *      存在快照裡就意味著「昨天的摘要永遠用昨天的規則」，
       *      調整後無法回溯比較。
       *   ③ 它是純函式，成本是對 60 筆做一次 map/filter，不到 1 毫秒 ——
       *      沒有「先算好省 CPU」的必要。
       *
       * ⚠ 刻意排在 backfill 之後：digest 要吃補齊後的 sectorLabel，
       *   否則同一份資料在「當日」與「隔日」會算出不同的板塊前四名。
       */
      const rowsFilled = backfill(payload ? payload.rows : []);
      const picksFilled = backfill(payload ? (payload.picks || []) : []);

      let digest = null;
      try {
        const Digester = require('../lib/digest');
        digest = Digester.build(
          {
            ok: true,
            rows: rowsFilled,
            picks: picksFilled,
            stats: payload ? payload.stats : null,
            generatedAt: payload ? payload.generatedAt : null,
          },
          { key: out.key, generatedAt: payload ? payload.generatedAt : null }
        );
      } catch (e) {
        /*
         * digest 失敗不該讓整個 /api/picks 掛掉 —— 它是錦上添花的摘要，
         * 主表格才是本體。但要留下痕跡（digestError），
         * 否則前端只會看到「今日擇要區塊不見了」，查不出原因。
         */
        digest = null;
        console.warn('[picks] digest 建立失敗：' + e.message);
      }

      return sendJSON(res, 200, {
        ok: true,
        key: out.key,
        ran: out.ran,
        reason: out.reason,
        generatedAt: payload ? payload.generatedAt : null,
        cutoffUtc: payload ? payload.cutoffUtc : null,
        durationMs: payload ? payload.durationMs : null,
        opts: payload ? payload.opts : null,
        /* 今日擇要（前端 #daily-digest 的唯一資料來源） */
        digest: digest,
        /*
         * 快照新鮮度。includeStale 的閾值是 1 個交易日：
         * 週末與假日不算過期（美股休市本來就沒有新資料），
         * 但跨越一個以上交易日仍供應舊資料就是過期，
         * 因為那段時間該有新的收盤資料。
         */
        staleness: {
          snapshotDate: payload ? scheduler.dateKey(new Date(payload.cutoffUtc)) : null,
          ageDays,
          // 供前端顯示：相隔幾個日曆日
          stale: ageDays == null ? null : ageDays > 0,
          note: ageDays == null
            ? '尚無任何快照'
            : (ageDays > 0
              ? `此為 ${ageDays} 天前的快照，非今日收盤資料`
              : '今日快照'),
        },
        /*
         * rows 與 picks 的差別（前端與外部呼叫端都必須知道）：
         *   rows  = 排行榜（去重前，最多 limit 檔）→ 給人瀏覽、排序
         *   picks = 推介名單（去重後，最多 topN 檔）→ 給帳本追蹤
         * 兩者都回，讓呼叫端各取所需；只回其中一份必然有一邊拿錯資料。
         */
        rows: rowsFilled,
        picks: picksFilled,
        stats: payload ? payload.stats : null,
        history: scheduler.listRecent(10),
        poolSummary: pool.summary(),
        schedule: {
          settleMinutes: scheduler.SETTLE_MINUTES,
          inProcessCron: String(process.env.ENABLE_INPROCESS_CRON || '') === '1',
          note: '本服務採「訪問觸發 + 當日鎖」補跑：休眠再久，第一個訪問者也會補上當日清單。',
        },
      });
    }

    /* ==========================================================
       推介追蹤（每日精選推介追蹤）
       ----------------------------------------------------------
       與 /api/picks 的分工：
         /api/picks     「今天有哪些候選」——每天一份快照，會整份重寫
         /api/tracker   「過去推薦了什麼、現在怎麼樣」——跨日累積的帳本

       端點：
         GET /api/tracker                      帳本清單 + 累計盈虧摘要
         GET /api/tracker?run=1                立即更新（強制，需 token）
         GET /api/tracker?preview=1            只讀，不觸發任何計算
         GET /api/tracker?notify=1             立刻推一則 Telegram（需 token，無視每日鎖）
         GET /api/tracker/status               排程狀態（上次執行、待補日期）+ 推送狀態
         GET /api/tracker/status?notifyPreview=1  預覽會推送的訊息內容（不送出）

       為什麼更新與讀取要分開：
         更新會打上游抓日線，數十檔要十幾秒。前端開頁時只需要「現在有什麼」，
         不該被迫等一次完整更新。預設讀取走「訪問觸發但節流」——
         第一次有人開頁會更新，30 分鐘內再開就直接讀檔。
       ========================================================== */

    /*
     * ── 單檔推介事件（給互動 K 線圖用）──────────────────────────
     *
     * GET /api/tracker/events?symbol=AAPL
     *
     * ── 為什麼需要這個端點，而不是讓前端讀 /api/tracker ──────────
     * /api/tracker 回的是**整本帳本**（所有推介過的股票、所有欄位、
     * 含 reasons 全文與 newsAi）。個股頁只為了一檔去拉全部，
     * 在帳本變大之後會變成明顯的延遲，而其中 99% 的內容會被丟掉。
     *
     * 這裡只回「這一檔的關鍵日期與價位」——四個欄位乘上幾筆，
     * 通常不到 1KB。
     *
     * ── 為什麼不併進 /api/analyze ───────────────────────────────
     * /api/analyze 的輸出有一份手寫的白名單（tests/analyzer-snapshot-contract
     * 在守它），任何新欄位沒列進去就會被靜默丟掉；而列進去又要動
     * 那份契約測試。推介事件與「這檔股票的技術分析」是兩種壽命的資料：
     * 分析每次重算，推介是歷史事實、不會變。混在一起會讓快取語意
     * 變得混亂（分析可快取 10 分鐘，推介可以快取一天）。
     *
     * 分成獨立端點後，兩邊都能各自快取，互不干擾。
     *
     * ── 回傳格式 ────────────────────────────────────────────────
     * 刻意貼近 lib/candle-chart.js 的 normalizeEvents 輸入格式，
     * 讓同一個 events 陣列可以同時餵給伺服器端 PNG 與前端 canvas：
     *   { ok:true, symbol, events:[{type,date,price}], records:[…] }
     * 沒有推介記錄時回 ok:true + 空陣列（不是 404）——「這檔沒被推介過」
     * 是正常狀態，不是錯誤；前端不該為此顯示紅字。
     */

    if (pathname === '/api/screen/meta') {
      /*
       * 市場維度聯動（2026-12-09）：前端切換市場時不必自行硬編碼
       * 標的池大小與幣別，直接讀這裡的 activeMarket / currency /
       * activePoolTotal。港股總數讀 pool.hongKong（(count 或 total)，
       * 美股讀 pool.total。
       */
      const market = q.market === 'hk' ? 'hk' : 'us';
      const poolSummary = pool.summary();
      const hk = poolSummary.hongKong || {};
      const hkTotal = Number.isFinite(hk.total) ? hk.total
        : (Number.isFinite(hk.count) ? hk.count : 0);
      return sendJSON(res, 200, {
        ok: true,
        defaults: screener.DEFAULTS,
        sortable: [...screener.SORTABLE].map((k) => ({ key: k, label: screener.SORTABLE_LABEL[k] || k })),
        pool: poolSummary,
        activeMarket: market,
        currency: market === 'hk' ? 'HKD' : 'USD',
        activePoolTotal: market === 'hk' ? hkTotal : poolSummary.total,
      });
    }


  return false;
};
