'use strict';

/**
 * 版塊輪動（RRG）、版塊持股、熱力圖與版塊宏觀 AI 路由
 * /api/rrg, /api/rrg/holdings, /api/rrg/treemap, /api/sector-macro-ai
 */

const datasource = require('../lib/datasource');
const macro = require('../lib/macro');
const rrg = require('../lib/rrg');
const rrgService = require('../lib/rrg-service');
const sectorHoldings = require('../lib/sector-holdings');
const treemap = require('../lib/treemap');
const treemapService = require('../lib/treemap-service');
const sectorMacroAi = require('../lib/sector-macro-ai');

module.exports = async function handleSectorRoutes(req, res, pathname, q, ctx) {
  const { sendJSON, sendError } = ctx;

    if (pathname === '/api/rrg' && req.method === 'GET') {
      const tf = rrg.normTimeframe(q.timeframe);
      if (!tf.ok) return sendError(res, 400, tf.code, tf.message, tf.hint);

      const win = rrg.normWindow(q.window, tf.key);
      if (!win.ok) return sendError(res, 400, win.code, win.message, win.hint);

      const trail = rrg.normTrail(q.trail);
      if (!trail.ok) return sendError(res, 400, trail.code, trail.message, trail.hint);

      const period = rrg.normPeriod(q.period, tf.key);
      if (!period.ok) return sendError(res, 400, period.code, period.message, period.hint);

      const bench = rrg.normBenchmark(q.benchmark);
      if (!bench.ok) return sendError(res, 400, bench.code, bench.message, bench.hint);

      const sec = rrg.normSectors(q.sectors);
      if (!sec.ok) return sendError(res, 400, sec.code, sec.message, sec.hint);
      if (!sec.keys.length) {
        return sendError(res, 400, 'NO_SECTORS', '版塊清單為空，無法繪圖',
          `可用版塊：${rrg.SECTORS.map((s) => s.key).join(', ')}`);
      }

      if (q.refresh === '1') rrgService.resetCache();

      const m = await rrgService.getMatrix(datasource, {
        timeframe: tf.key, benchmarkKey: bench.key,
      });
      /*
       * ── NN_BENCHMARK 診斷：預設精簡，?debug=1 才帶失敗明細 ─────────
       *
       * 原本只回「基準 SPY 的資料取不到」，這句話無法回答是哪一環失敗：
       * Yahoo 連不上、adjClose 缺失、還是根數不足——三者修法完全不同。
       *
       * 實際案例：線上 /api/analyze?symbol=SPY 可取得 521 根，
       * /api/rrg 卻回 NO_BENCHMARK。「能取到」與「取不到」同時成立，
       * 證明失敗在 RRG 自己的取數路徑（chartWithAdj），不是行情源壞了。
       * 沒有 failures 陣列時只能猜，所以這裡把它帶出來。
       *
       * 只含標的代號、錯誤代碼與訊息，不含金鑰或內部路徑。
       */
      if (!m.ok) {
        if (q.debug === '1') {
          return sendJSON(res, 503, {
            ok: false,
            error: { code: m.code, message: m.message, hint: m.hint || null },
            diagnostics: {
              timeframe: tf.key,
              benchmark: bench.key,
              failures: m.failures || [],
            },
          });
        }
        return sendError(res, 503, m.code, m.message, m.hint);
      }

      const out = rrg.buildRRG({
        dates: m.dates,
        t: m.t,
        rows: m.rows,
        benchmarkKey: bench.key,
        sectorKeys: sec.keys,
        period: period.value,
        windowBars: win.bars,
        trail: trail.value,
        meta: { sectors: rrg.SECTORS },
      });

      if (!out.ok) {
        // INSUFFICIENT_DATA 屬「資料真的不夠」，用 422 與其他模組一致
        const status = out.code === 'INSUFFICIENT_DATA' ? 422 : 503;
        return sendJSON(res, status, {
          ok: false,
          error: { code: out.code, message: out.message, hint: out.hint },
          coverage: out.coverage || [],
          diagnostics: out.diagnostics || null,
        });
      }

      return sendJSON(res, 200, {
        ok: true,
        timeframe: tf.key,
        timeframeLabel: rrg.TIMEFRAMES[tf.key].label,
        window: win.key,
        windowLabel: rrg.WINDOWS[win.key].label,
        windowNote: win.note || null,
        trail: trail.value,
        period: period.value,
        periodIsDefault: !!period.isDefault,
        benchmark: bench.key,
        benchmarkLabel: bench.def.label,
        benchmarkNote: bench.def.note,
        asOf: out.points[0] ? out.points[0].asOf : null,
        points: out.points,
        coverage: out.coverage,
        diagnostics: out.diagnostics,
        // 資料健全度：前端需要主動提示，不能假裝沒這回事
        unknownSectors: sec.unknown,
        failures: m.failures,
        adjFallback: m.adjFallback,
        source: m.source,
        cached: !!m.cached,
        fetchedAt: m.fetchedAt,
        meta: {
          sectors: rrg.SECTORS,
          benchmarks: rrg.BENCHMARKS,
          timeframes: Object.entries(rrg.TIMEFRAMES).map(([k, v]) => ({ key: k, label: v.label })),
          windows: Object.entries(rrg.WINDOWS).map(([k, v]) => ({ key: k, label: v.label })),
          trailMin: rrg.TRAIL_MIN,
          trailMax: rrg.TRAIL_MAX,
        },
      });
    }

    /**
     * 版塊權重股 + 四區間報酬
     * ────────────────────────────────────────────────────────
     * GET /api/rrg/holdings?sector=XLK&limit=10
     *
     * 為什麼放在 /api/rrg 之下：
     *   它服務的是同一個檢視（版塊輪動），使用者心智上是「點開 XLK 看裡面有誰」。
     *   獨立成 /api/holdings 會讓兩個端點的版塊代碼驗證各自為政，
     *   日後新增版塊容易只改一邊。
     *
     * 為什麼持股與報酬合成一支端點：
     *   前端若分兩次請求，會出現「表格已長出 10 列但數字全是空白」的中間狀態，
     *   使用者會誤以為資料壞了。合成一支讓「有列就有數」成為不變式。
     */
    if (pathname === '/api/rrg/holdings' && req.method === 'GET') {
      const sectorKey = String(q.sector || '').toUpperCase().trim();
      if (!sectorKey) {
        return sendError(res, 400, 'MISSING_SECTOR', '缺少 sector 參數',
          `可用版塊：${sectorHoldings.SECTOR_KEYS.join('、')}`);
      }

      const limitRaw = q.limit;
      let limit = 10;
      if (limitRaw != null && limitRaw !== '') {
        const n = Number(limitRaw);
        // 上限跟著 sector-holdings.MAX_HOLDINGS 走，不再另外寫死 50
        if (!Number.isFinite(n) || n < 1 || n > sectorHoldings.MAX_HOLDINGS) {
          return sendError(res, 400, 'BAD_LIMIT',
            `limit 必須是 1–${sectorHoldings.MAX_HOLDINGS} 的整數（收到「${limitRaw}」）`,
            '不帶此參數時預設列出前 10 大權重股');
        }
        limit = Math.floor(n);
      }

      let h;
      try {
        h = await sectorHoldings.getHoldings(sectorKey, {
          limit,
          refresh: q.refresh === '1',
        });
      } catch (e) {
        // 版塊代碼錯 → 400（使用者可修正）；上游抓不到 → 503（稍後再試）
        const status = e.code === 'BAD_SECTOR' ? 400 : 503;
        return sendError(res, status, e.code || 'HOLDINGS_FAILED', e.message, e.hint);
      }

      const tickers = h.holdings.map((x) => x.ticker);
      const ret = await sectorHoldings.getReturns(datasource, tickers);

      const sectorMeta = rrg.SECTORS.find((s) => s.key === sectorKey) || { key: sectorKey };

      const rows = h.holdings.map((x) => {
        const d = ret.byTicker[x.ticker];
        const failed = ret.failures.find((f) => f.ticker === x.ticker);
        return {
          ticker: x.ticker,
          name: x.name,
          weight: x.weight,
          /* 行情代碼可能與顯示代碼不同（BRK.B → BRK-B）。
             前端跳轉分析頁要用能查得到資料的那一個，否則點進去會 404。 */
          quoteSymbol: d && d.quoteSymbol ? d.quoteSymbol : sectorHoldings.toQuoteSymbol(x.ticker),
          // 四個區間的報酬（%）。null 代表資料不足或取用失敗，前端顯示「—」
          returns: d ? {
            d1: d.returns.d1,
            w1: d.returns.w1,
            m1: d.returns.m1,
            m3: d.returns.m3,
          } : { d1: null, w1: null, m1: null, m3: null },
          lastClose: d ? d.lastClose : null,
          adjUsed: d ? !!d.adjUsed : false,
          bars: d ? d.bars : 0,
          // 取用失敗的那幾檔要說清楚原因，不要讓「—」變成無解的謎
          unavailable: d ? null : (failed ? failed.message : '無資料'),
        };
      });

      return sendJSON(res, 200, {
        ok: true,
        sector: sectorKey,
        sectorLabel: sectorMeta.label || sectorKey,
        sectorShort: sectorMeta.short || sectorKey,
        sectorColor: sectorMeta.color || null,
        fundName: h.fundName,
        asOf: h.asOf,
        limits: {
          requested: limit,
          returned: rows.length,
          totalInFund: h.total,
          truncated: !!h.truncated,
        },
        periods: sectorHoldings.PERIODS.map((p) => ({
          key: p.key, label: p.label, tradingDays: p.tradingDays,
        })),
        rows,
        failures: ret.failures,
        source: h.source,
        holdingsCached: !!h.cached,
      });
    }

    /**
     * 版塊 Treemap（矩形樹狀圖）
     * ────────────────────────────────────────────────────────
     * GET /api/rrg/treemap?period=m1&sectors=XLK,XLF&perSector=10
     *
     * 為什麼四個週期合成一支端點（回傳所有週期都算好）：
     *   若前端每切一次週期就打一次 API，切換會有 1～3 秒延遲，
     *   而需求明確要求「切換後即時更新」。實測四個週期共用同一次
     *   行情抓取（251 根 K 棒已經包含 1/5/21 根的資訊），
     *   多算三個週期的成本是**零**——只是同一組序列多取三個索引。
     *
     * 因此設計成：一次請求回傳全部週期，前端切換是純本地重繪。
     * 這也讓「快速連點日→週→月→年」不會產生四個競態請求。
     *
     * 參數：
     *   period     d1|w1|m1|y1（預設 m1）——決定預設顯示哪個週期，不影響回傳內容
     *   sectors    逗號分隔版塊代碼（預設全部 11 個）
     *   perSector  每版塊檔數 1–30（預設 10）
     *   level      sub|sector（預設 sub）——可視單位是子領域還是版塊
     *   expand     版塊代碼（例如 XLK）——只顯示該版塊的子領域
     *   refresh=1  略過快取
     *
     * ── 為什麼 level 與 expand 都由後端算，而不是前端自己分組 ────
     *   子領域的面積權值必須與版塊面積用**同一個全域分母**，
     *   否則前端自行切分會累積浮點誤差，出現「子領域比所屬版塊大」。
     *   而且前端拿不到母體分類（那是後端資料）。
     *   所以後端一次把兩種層級都算好放在同一份回應裡：
     *   `groups[].subGroups[]` 是完整階層，`view.units[]` 是這一幀該畫的格子。
     *   前端切層級時只要換一個陣列來畫，零請求、零誤差。
     */
    if (pathname === '/api/rrg/treemap' && req.method === 'GET') {
      // 版塊驗證：與 /api/rrg 共用同一套規則，避免兩邊各自為政
      const sectorCheck = rrg.normSectors(q.sectors);
      if (!sectorCheck.ok) {
        return sendError(res, 400, sectorCheck.code, sectorCheck.message, sectorCheck.hint);
      }
      if (!sectorCheck.keys.length) {
        return sendError(res, 400, 'NO_SECTORS', '版塊清單為空，無法繪圖',
          `可用版塊：${rrg.SECTORS.map((s) => s.key).join(', ')}`);
      }

      const periodRaw = q.period == null || q.period === '' ? 'm1' : String(q.period).toLowerCase();
      if (!treemap.PERIOD_KEYS.includes(periodRaw)) {
        return sendError(res, 400, 'BAD_PERIOD',
          `不支援的週期「${q.period}」`,
          `可用週期：${treemap.PERIODS.map((p) => `${p.key}（${p.full}）`).join('、')}`);
      }

      let perSector = treemap.DEFAULT_PER_SECTOR;
      const tsRaw = q.perSector;
      if (tsRaw != null && tsRaw !== '') {
        const n = Number(tsRaw);
        if (!Number.isFinite(n) || n < 1 || n > treemap.MAX_PER_SECTOR) {
          return sendError(res, 400, 'BAD_PER_SECTOR',
            `perSector 必須是 1–${treemap.MAX_PER_SECTOR} 的整數（收到「${tsRaw}」）`,
            `不帶此參數時預設每版塊前 ${treemap.DEFAULT_PER_SECTOR} 檔`);
        }
        perSector = Math.floor(n);
      }

      const sectorMeta = {};
      for (const s of rrg.SECTORS) sectorMeta[s.key] = s;

      /* level：可視單位層級。只接受這兩個值，其餘視為參數錯誤 ——
         靜默回退成預設值會讓「我明明帶了 level=sector」變成
         「怎麼看起來一樣」，那比 400 更難查。 */
      const levelRaw = q.level == null || q.level === '' ? 'sub' : String(q.level).toLowerCase();
      if (levelRaw !== 'sub' && levelRaw !== 'sector') {
        return sendError(res, 400, 'BAD_LEVEL',
          `不支援的層級「${q.level}」`,
          '可用層級：sub（GICS 子領域，預設）、sector（版塊）');
      }

      /* expand：只顯示某個版塊的子領域。空字串 = 不展開。
         這裡只做「是不是已知版塊」的檢查，未知版塊直接 400，
         而不是安靜地回全部 —— 那會讓「點 XLZ 展開」顯示全部版塊，
         使用者會以為展開功能壞了。 */
      const expandRaw = q.expand == null || q.expand === '' ? null : String(q.expand).toUpperCase();
      if (expandRaw && !sectorMeta[expandRaw]) {
        return sendError(res, 400, 'BAD_EXPAND',
          `不支援的版塊「${q.expand}」`,
          `可用版塊：${rrg.SECTORS.map((s) => s.key).join(', ')}`);
      }

      let data;
      try {
        data = await treemapService.getTreemap(datasource, {
          sectors: sectorCheck.keys,
          perSector,
          period: periodRaw,
          refresh: q.refresh === '1',
          sectorMeta,
          level: levelRaw,
          expand: expandRaw,
        });
      } catch (e) {
        return sendError(res, 503, e.code || 'TREEMAP_FAILED', e.message, e.hint);
      }

      /* 四個週期一次算好，前端切換零延遲。
         做法：把每個葉節點的四個週期數值都附上。 */
      const periods = treemap.PERIODS.map((p) => ({
        key: p.key, label: p.label, full: p.full, tradingDays: p.tradingDays,
      }));

      return sendJSON(res, 200, {
        ...data,
        periods,
        /* 層級選項：由後端定義，前端照著畫按鈕。
           寫在後端是為了讓「有哪些層級」與「view.level 實際回傳什麼」
           永遠一致 —— 若兩處各寫一份，加第三層時一定漏改一邊。 */
        levels: [
          { key: 'sub', label: '子領域', full: '以 GICS 主營業務子領域為單位', hint: '每個版塊拆成多個子領域格子' },
          { key: 'sector', label: '版塊', full: '以版塊為單位', hint: '整張圖只有 11 個格子' },
        ],
        /* 圖例刻度：每個週期的分級門檻，讓前端能畫出「顏色 ↔ 漲跌幅」對照。
           由後端提供而不是前端寫死，確保圖例與實際著色永遠一致。 */
        legend: treemap.PERIODS.map((p) => ({
          key: p.key,
          label: p.label,
          full: p.full,
          thresholdPct: treemap.SCALE[p.key],
          levels: treemap.LEVELS,
          // 各級別的門檻值（由淺到深），供圖例標示
          steps: Array.from({ length: treemap.LEVELS }, (_, i) => ({
            level: i + 1,
            minPct: (treemap.SCALE[p.key] / treemap.LEVELS) * i,
            maxPct: i === treemap.LEVELS - 1
              ? treemap.SCALE[p.key]
              : (treemap.SCALE[p.key] / treemap.LEVELS) * (i + 1),
          })),
        })),
      });
    }

    /**
     * 新聞 + AI 分析（個股頁「新聞與 AI 分析」區塊）
     * ────────────────────────────────────────────────────────
     * GET /api/stock-news-ai?symbol=AAPL&days=7&limit=12&mode=auto&refresh=1
     *
     * 為什麼要自己抓分析資料（而不是要求前端把 /api/analyze 的結果送上來）：
     *   1. 使用者直接開這個端點（或換裝置、換分頁）時也要能用；
     *   2. AI 需要的價格脈絡（5/20/60 日漲跌、ATR、RSI、20 日區間位置）
     *      必須與個股頁顯示的數字同源，否則 AI 的推理會引用到對不上的數字；
     *   3. 前端已有 /api/analyze 的結果時，可用 `analysis=1` 之外的參數省一次抓取
     *      —— 但正確性優先於省一次請求。
     *
     * 降級策略（見 docs/新聞與AI分析_資料契約與來源策略.md §5）：
     *   任何單一來源失敗都不得回 500。新聞全失敗 → 仍回 200 並帶 AI 的技術面-only 判讀；
     *   LLM 失敗 → 退回規則層並在 ai.note 說明原因。
     */

    if (pathname === '/api/sector-macro-ai' && req.method === 'GET') {
      const tf = rrg.normTimeframe(q.timeframe);
      if (!tf.ok) return sendError(res, 400, tf.code, tf.message, tf.hint);

      const win = rrg.normWindow(q.window, tf.key);
      if (!win.ok) return sendError(res, 400, win.code, win.message, win.hint);

      const trail = rrg.normTrail(q.trail);
      if (!trail.ok) return sendError(res, 400, trail.code, trail.message, trail.hint);

      const period = rrg.normPeriod(q.period, tf.key);
      if (!period.ok) return sendError(res, 400, period.code, period.message, period.hint);

      const bench = rrg.normBenchmark(q.benchmark);
      if (!bench.ok) return sendError(res, 400, bench.code, bench.message, bench.hint);

      const modeRaw = String(q.mode || 'auto').toLowerCase();
      if (!['auto', 'llm', 'rule'].includes(modeRaw)) {
        return sendError(res, 400, 'BAD_MODE', `不支援的 mode「${q.mode}」`,
          '可用：auto（預設）、llm（強制）、rule（只用規則層）');
      }

      if (q.refresh === '1') {
        rrgService.resetCache();
        sectorMacroAi.resetCache();
      }

      // 預設板塊全集：AI 要判斷「誰強誰弱」必須看全部 11 個，
      // 只給 3 個版塊的排名沒有比較基準。此端點刻意不吃 sectors 參數。
      const m = await rrgService.getMatrix(datasource, {
        timeframe: tf.key, benchmarkKey: bench.key,
      });
      if (!m.ok) return sendError(res, 503, m.code, m.message, m.hint);

      const matrix = rrg.buildRRG({
        dates: m.dates,
        t: m.t,
        rows: m.rows,
        benchmarkKey: bench.key,
        sectorKeys: rrg.SECTORS.map((s) => s.key),
        period: period.value,
        windowBars: win.bars,
        trail: trail.value,
        meta: { sectors: rrg.SECTORS },
      });

      if (!matrix.ok) {
        const status = matrix.code === 'INSUFFICIENT_DATA' ? 422 : 503;
        return sendJSON(res, status, {
          ok: false,
          error: { code: matrix.code, message: matrix.message, hint: matrix.hint },
          coverage: matrix.coverage || [],
        });
      }

      const out = await sectorMacroAi.analyzeSectorMacro({
        rrg: {
          points: matrix.points,
          timeframe: tf.key,
          timeframeLabel: rrg.TIMEFRAMES[tf.key].label,
          window: win.key,
          windowLabel: rrg.WINDOWS[win.key].label,
          period: period.value,
          trail: trail.value,
          benchmark: bench.key,
          benchmarkLabel: bench.def.label,
          asOf: matrix.points[0] ? matrix.points[0].asOf : null,
          adjFallback: m.adjFallback || [],
        },
        mode: modeRaw,
        refresh: q.refresh === '1',
      });

      return sendJSON(res, 200, {
        ...out,
        benchmarkLabel: bench.def.label,
        windowLabel: rrg.WINDOWS[win.key].label,
        coverage: matrix.coverage || [],
        failures: m.failures || [],
      });
    }

    /*
     * GET /api/research?symbol=AAPL&question=…&mode=auto
     *               &agents=3&dataCalls=4&budgetMs=120000&refresh=1
     *
     * 多智能體研究（移植自 TauricResearch/TradingAgents 的委派模型）。
     *
     * ── 為什麼是「單檔」而不是「整份名單」──────────────────────
     *
     * 一次研究會派 2–3 個研究員，每個各自打 quote / statements / news。
     * 若開放給整份 30–40 檔的名單，就是幾百次上游請求 —— 這正是先前
     * 觸發 Yahoo 403 的規模。所以這個端點一次只處理一個標的，
     * 由使用者從結果列點進來（一次點一檔），成本可預期且可控。
     *
     * ── 參數為什麼要限縮 ──────────────────────────────────────
     *
     * agents / dataCalls 直接決定外部請求量，必須有上限：
     *   agents    1–4（預設 3）
     *   dataCalls 1–8（預設 4）
     *   budgetMs  20–240 秒（預設 120）
     * 不設上限的話，一個 curl 就能讓伺服器替它打上百次上游。
     */

  return false;
};
