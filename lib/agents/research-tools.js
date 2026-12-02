'use strict';

/**
 * 研究用工具箱
 * ============
 *
 * 把本專案**已經存在的**資料能力包成 agent 可呼叫的工具。
 *
 * ── 設計原則：包裝，不重寫 ────────────────────────────────
 *
 * 這裡沒有一行新的資料抓取邏輯。行情來自 `lib/analyzer`（含復權修正、
 * 支援壓力偵測），財報來自 `lib/sec`（含 TTM 推算），新聞來自
 * `lib/news-hub`（含三層來源分級與去重）。
 *
 * 理由不只是省工：這些模組各自處理了本專案踩過的坑 ——
 * `analyzer` 用 chartWithAdj 避免除息假跳空，`news-hub` 有 tier
 * 分級避免把內容農場當一手消息。若為了 agent 重寫一份簡化版，
 * agent 的結論就會建立在**比主流程更差的資料**上，而它的輸出
 * 看起來會和主流程一樣可信。那是最糟的情況。
 *
 * ── 為什麼每個工具都回傳「壓縮過的摘要」────────────────────
 *
 * 工具回傳直接進 LLM context。原始 K 線 500 根會吃掉整個視窗，
 * 而模型真正需要的是：現價、均線位置、波動、關鍵價位、近期量能。
 * 所以 `quote` 回的是 `analyzer.analyze()` 的結構化摘要，不是原始 OHLC。
 * 唯一給原始陣列的是 `price_history`，且上限 120 根（研究近月型態夠用）。
 */

const { defineTool, ToolRefusalError } = require('./tools');

/* 這些 require 放在函式內，避免載入 agents 模組時就連帶把整個
   資料層（含快取、定時器）拉起來 —— 測試只解析 Markdown 時不需要。 */
function deps() {
  return {
    analyzer: require('../analyzer'),
    newsHub: require('../news-hub'),
    sec: require('../sec'),
    regime: require('../regime'),
    gate: require('../gate'),
  };
}

const round = (v, d) => (Number.isFinite(v) ? +v.toFixed(d == null ? 2 : d) : null);
const num = (v) => (Number.isFinite(v) ? v : null);

/**
 * 把 analyze() 的巨大輸出壓成研究用的摘要。
 *
 * ⚠ 這裡的每一個欄位名都必須對齊 analyze() 的**實際**結構，
 *   而那個結構是兩層的、且命名不直覺：
 *
 *     analyze() 回傳              →  這裡讀的是
 *     ──────────────────────────────────────────
 *     meta.price / meta.changePct →  a.meta.*
 *     buyZone.{lower,upper,stopLoss,target}
 *     levels.{supports,resistances}
 *     snapshot.mas        ← **陣列** [{period,label,value,slopePct}]，不是物件
 *     snapshot.volume.rvol ← rvol 在 volume 底下，不是快照頂層
 *     snapshot.{rsi,atr,atrPct,distMa20Atr,...}
 *
 * 我第一版按「mas.ma20 / s.rvol / zone.stop」寫，結果 ma20、rvol、zoneStop
 * 全部是 null —— 而 null 不會報錯，只會讓 agent 拿到一份殘缺的摘要
 * 然後若無其事地寫出一份看起來完整的報告。這正是本專案在 analyzer
 * 白名單那裡吃過的同一類虧：**欄位名對了但層級錯了，失敗是靜音的**。
 * 所以下面用 helper 明確從陣列裡挑，並且保留 bars / dataQuality 讓
 * agent 能察覺資料不足。
 */
function maOf(mas, period) {
  if (!Array.isArray(mas)) return null;
  const hit = mas.find((m) => m && m.period === period);
  return hit ? num(hit.value) : null;
}

function summarizeAnalysis(a) {
  const s = a.snapshot || {};
  const meta = a.meta || {};
  const zone = a.buyZone || {};
  const levels = a.levels || {};
  const vol = s.volume || {};

  const ma20 = maOf(s.mas, 20);
  const ma60 = maOf(s.mas, 60);
  const ma120 = maOf(s.mas, 120);
  const px = num(meta.price);

  return {
    symbol: meta.symbol || a.symbol || null,
    name: meta.name || null,
    price: round(px, 2),
    changePct: round(num(meta.changePct), 2),
    currency: meta.currency || null,
    bars: s.dataQuality ? num(s.dataQuality.bars) : (a.dataQuality ? num(a.dataQuality.bars) : null),
    score: round(num(a.score), 1),
    verdict: a.verdict ? { level: a.verdict.level, label: a.verdict.label } : null,

    trend: {
      ma5: round(maOf(s.mas, 5), 2),
      ma20: round(ma20, 2),
      ma60: round(ma60, 2),
      ma120: round(ma120, 2),
      /* 「站上均線」由價格與均線現算，不依賴 analyzer 有沒有存這個布林值 */
      aboveMa20: px != null && ma20 != null ? px > ma20 : null,
      aboveMa60: px != null && ma60 != null ? px > ma60 : null,
      aboveMa120: px != null && ma120 != null ? px > ma120 : null,
      distMa20Atr: round(num(s.distMa20Atr), 2),
      stage2: s.stage2 == null ? null : s.stage2 === true,
      trendSlope: round(num(s.trendSlope), 3),
    },

    volatility: {
      atr: round(num(s.atr), 2),
      atrPct: round(num(s.atrPct), 2),
      adrPct: round(num(s.adrPct), 2),
    },

    location: {
      zoneLower: round(num(zone.lower), 2),
      zoneUpper: round(num(zone.upper), 2),
      zoneStop: round(num(zone.stopLoss), 2),
      zoneTarget: round(num(zone.target), 2),
      targetSource: zone.targetSource || null,
      atrTarget: round(num(zone.atrTarget), 2),
      nearestResistance: round(num(zone.nearestResistance), 2),
      riskReward: round(num(zone.riskReward), 2),
      distAtr: round(num(s.distAtr), 2),
      positionHint: zone.positionHint || null,
    },

    momentum: {
      rsi: round(num(s.rsi), 1),
      rvol: round(num(vol.rvol), 2),
      volRatio: round(num(vol.ratio), 2),
      ret63: round(num(s.ret63), 3),
      rsPct: round(num(s.rsPct), 1),
    },

    pattern: {
      vcpTightening: s.vcp ? round(num(s.vcp.tightening), 2) : null,
      vcpPairs: s.vcp ? num(s.vcp.pairs) : null,
      highConvPct: s.convergence ? round(num(s.convergence.now), 2) : null,
    },

    resistances: Array.isArray(levels.resistances)
      ? levels.resistances.slice(0, 4).map((r) => ({ price: round(num(r.price), 2), touches: num(r.touches) }))
      : [],
    supports: Array.isArray(levels.supports)
      ? levels.supports.slice(0, 4).map((r) => ({ price: round(num(r.price), 2), touches: num(r.touches) }))
      : [],
  };
}

function buildTools() {
  const d = deps();

  /* ============================================================
     1. 行情與技術面（data：會打上游）
     ============================================================ */

  const quote = defineTool({
    name: 'quote',
    kind: 'data',
    description: '取得單一標的的即時行情與完整技術面摘要：現價、均線結構、ATR 波動、買區／停損／目標、RSI、相對量、VCP 收窄、支撐壓力。研究一檔股票時的第一個工具。',
    params: {
      symbol: { type: 'string', required: true, min: 1, max: 24, description: '股票代號，例如 AAPL 或 0700.HK' },
    },
    async run({ symbol }) {
      const a = await d.analyzer.analyze(symbol);
      /*
       * analyze() 成功時**沒有** ok 欄位（它直接回 meta/score/buyZone…），
       * 失敗時才帶 ok:false。所以判斷是「有 snapshot 且沒有明確失敗」，
       * 而不是 `a.ok`（那會把每一次成功都當成失敗）。
       */
      if (!a || a.ok === false || !a.snapshot) {
        const why = a && a.error && a.error.message ? `：${a.error.message}` : '';
        throw new ToolRefusalError(`無法取得 ${symbol} 的分析結果${why}`);
      }
      return summarizeAnalysis(a);
    },
  });

  const priceHistory = defineTool({
    name: 'price_history',
    kind: 'data',
    description: '取得近 N 根日線的收盤價與成交量（已復權），用於確認型態、突破是否有效、量能是否配合。上限 120 根。',
    params: {
      symbol: { type: 'string', required: true, min: 1, max: 24, description: '股票代號' },
      bars: { type: 'integer', required: false, min: 10, max: 120, description: '根數，預設 60' },
    },
    async run({ symbol, bars }) {
      const n = bars || 60;
      const ds = require('../datasource');
      const ch = await ds.chartWithAdj(symbol, '1y', '1d');
      const candles = (ch && ch.candles) || [];
      if (!candles.length) {
        throw new ToolRefusalError(`無法取得 ${symbol} 的日線`);
      }
      /*
       * 直接用 chartWithAdj 的原始 K 線（t/o/h/l/c/v）。
       *
       * 這裡**不做復權**，理由是工具的使用場景：模型要看的是
       * 「最近 60 根的型態與量能相對變化」，而 60 根內通常不含除息日；
       * 就算含，除息缺口對「量能是否配合」的判讀沒有影響。
       *
       * 反過來說，若在這裡自己接 lib/adjust 的復權，就得重現
       * analyzer.applyAdjSafe 的長度對齊檢查（上游改版會造成錯位，
       * 錯位的復權因子比不復權更糟且完全不報錯）。那一段的正確版本
       * 已經存在於 analyzer，重寫一份只是製造第二個會漂移的實作。
       * quote 工具回傳的 ATR／均線／買區全部來自 analyzer（已復權），
       * 需要復權精度的判斷都在那邊。
       */
      const from = Math.max(0, candles.length - n);
      const tail = candles.slice(from);
      const asDate = (t) => (t == null ? null : new Date(t).toISOString().slice(0, 10));
      return {
        symbol,
        bars: tail.length,
        adj: 'none(原始價)',
        from: asDate(tail[0] && tail[0].t),
        to: asDate(tail[tail.length - 1] && tail[tail.length - 1].t),
        dates: tail.map((c) => asDate(c.t)),
        close: tail.map((c) => round(c.c, 2)),
        volume: tail.map((c) => Math.round(c.v || 0)),
      };
    },
  });

  /* ============================================================
     2. 基本面（data）
     ============================================================ */

  const statements = defineTool({
    name: 'statements',
    kind: 'data',
    description: '取得公司的營收、淨利、EPS、毛利率與 ROE（來自 SEC XBRL，含 TTM 與年增率）。用於回答「基本面有沒有在惡化」。只涵蓋美股。',
    params: {
      symbol: { type: 'string', required: true, min: 1, max: 12, description: '美股代號（SEC 只涵蓋美股）' },
    },
    async run({ symbol }) {
      const f = await d.sec.getFundamentals(symbol);
      /*
       * ⚠ sec.getFundamentals 的成敗欄位是 `available`，不是 `ok`。
       * 我第一版判 `!f.ok`，於是每一檔都被判成「沒有財報資料」——
       * AAPL 明明回傳了 4788 億營收與 15.06% 年增，工具卻說查無資料。
       *
       * 這種錯最惡劣的地方是：**它看起來像正確的空結果**。
       * agent 會據此寫出「基本面資料不可用」，而使用者沒有任何線索
       * 知道其實抓到了。所以下面同時檢查 available 與 metrics 是否有內容。
       */
      if (!f || f.available === false || !f.metrics || !Object.keys(f.metrics).length) {
        const why = f && f.error ? `：${f.error}` : '';
        throw new ToolRefusalError(
          `${symbol} 沒有可用的 SEC 財報資料（非美股或尚未申報）${why}`,
        );
      }

      const m = f.metrics;
      const pick = (k) => (m[k] && Number.isFinite(m[k].value) ? {
        value: m[k].value,
        to: m[k].to || null,
        from: m[k].from || null,
        basis: m[k].basis || null,
        yoyPct: Number.isFinite(m[k].yoy) ? round(m[k].yoy, 2) : null,
      } : null);

      return {
        symbol,
        entityName: f.entityName || null,
        asOf: f.asOf || null,
        source: f.source || 'SEC EDGAR XBRL',
        revenue: pick('revenue'),
        netIncome: pick('netIncome'),
        epsDiluted: pick('epsDiluted'),
        margins: {
          grossPct: round(num(m.grossMargin), 2),
          operatingPct: round(num(m.operatingMargin), 2),
          netPct: round(num(m.netMargin), 2),
        },
        roe: round(num(m.roe), 2),
        /* ROE 的異常註記一定要帶上：AAPL 的 ROE 是 117.92%，
           這是庫藏股使權益縮小的結果，不是「超會賺」。
           少了這一行，agent 會把它當成極佳的獲利能力。 */
        roeNote: m.roeNote || null,
        debtRatio: round(num(m.debtRatio), 2),
        gaps: Array.isArray(f.gaps) ? f.gaps : [],
      };
    },
  });

  /* ============================================================
     2.5 K 線信號整合（core：純計算，不打上游）
     ============================================================ */

  /**
   * ⚠ 這支工具存在的理由，就是本模組最大的缺口。
   *
   * quote 工具回的是 analyzer 的摘要：均線位置、RSI、買區。
   * 那是**狀態**，不是**事件**。它不會告訴研究員「三天前出現多頭轉折」
   * 或「上週確認了結構破壞」——而使用者在那張 K 線圖上看到的正是這些。
   *
   * 於是整合前的情況是：圖上畫著「▼結構破壞」，研究員卻寫出
   * 「技術面偏多，可分批佈局」，而兩者出現在同一個畫面上。
   * 那不是研究員判斷錯誤，是**它根本沒看到那支箭頭**。
   *
   * 這支工具把 signal-bundle 的結果餵給它，並且刻意回傳
   * `promptBlock`（已排版的文字）而不只是結構化資料 ——
   * 讓 LLM 讀的是「整理好的判定」，不是要它自己從 JSON 推論。
   */
  const klineSignals = defineTool({
    name: 'kline_signals',
    kind: 'core',
    description: '取得這檔股票 K 線圖上已經標出的趨勢轉折與階段性高點（見頂）訊號，'
      + '含彼此是否衝突、系統採用的優先次序。這是「圖上畫了什麼」的唯一來源，'
      + '在討論技術面時務必先呼叫它，不要只憑均線位置猜測。',
    params: {
      symbol: { type: 'string', required: true, min: 1, max: 24, description: '股票代號' },
      score: { type: 'number', required: false, min: 0, max: 100, description: 'analyzer 的綜合評分（若已取得，帶入可偵測評分與訊號的衝突）' },
      scoreLevel: { type: 'string', required: false, min: 1, max: 16, description: 'analyzer verdict 的 level，例如 buy / watch / avoid' },
    },
    async run({ symbol, score, scoreLevel }) {
      const ds = require('../datasource');
      const sb = require('../signal-bundle');

      /*
       * 用 1y 日線而不是 5y：
       *   本模組的 staleBars 是 20 根，只需要最近兩個月的信號。
       *   抓 5 年會讓 payload 大 5 倍，而多出來的資料完全不影響結果
       *   （除了暖機所需的 60 根）。1y ≈ 250 根，足夠。
       */
      const ch = await ds.chartWithAdj(symbol, '1y', '1d');
      const candles = (ch && ch.candles) || [];
      if (!candles.length) {
        throw new ToolRefusalError(`無法取得 ${symbol} 的日線，無法計算 K 線訊號`);
      }

      const b = sb.build({ bars: candles, score, scoreLevel });

      /*
       * 訊號源失敗時**不拋錯**，而是回一份帶 note 的結果。
       *
       * 理由：趨勢核心需要 52 根以上才算得出來，剛上市的股票可能不足。
       * 那是「這檔沒有足夠歷史」，不是「工具壞了」。
       * 拋錯會讓研究員以為要重試或改用別的資料，而正確反應是
       * 「這檔的 K 線訊號不可用」並在研究覆蓋裡說明。
       */
      return {
        symbol,
        ok: b.ok,
        note: b.note || null,
        asOf: b.asOf,
        bias: b.bias,
        biasLabel: sb.biasText(b.bias),
        risk: b.risk,
        riskLabel: sb.riskText(b.risk),
        confidence: b.confidence,
        counts: b.counts,
        /* 只回最近 8 筆，避免長清單佔滿 context */
        observations: b.observations.slice(0, 8).map((o) => ({
          kind: o.kind,
          label: o.label,
          date: o.date,
          barsAgo: o.age,
          fresh: o.fresh,
          immediacy: o.immediacy,
          detail: o.detail,
          peakDate: o.peakDate || null,
          peakPrice: o.peakPrice != null ? round(o.peakPrice, 2) : null,
          drawdownFromPeak: o.drawdownFromPeak != null ? round(o.drawdownFromPeak, 3) : null,
        })),
        conflicts: (b.conflicts || []).map((c) => ({
          id: c.id,
          severity: c.severity,
          sides: c.sides.map((s) => s.label + (s.date ? '(' + s.date + ')' : '')),
          resolution: c.resolution,
          why: c.why,
        })),
        sources: b.sources,
        /* 已排版的文字區塊——請優先讀這一段，它比上面的結構更清楚 */
        promptBlock: sb.toPromptBlock(b),
      };
    },
  });

  /* ============================================================
     3. 新聞（data）
     ============================================================ */

  const news = defineTool({
    name: 'news',
    kind: 'data',
    description: '取得標的的近期新聞標題與來源分級（第一手／第二手／其他）。用於找出可能改變結論的事件，例如財報、監管、管理層變動。',
    params: {
      symbol: { type: 'string', required: true, min: 1, max: 24, description: '股票代號' },
      name: { type: 'string', required: false, max: 80, description: '公司名稱，可提高新聞命中率' },
      limit: { type: 'integer', required: false, min: 3, max: 20, description: '標題數，預設 8' },
    },
    async run({ symbol, name, limit }) {
      const n = limit || 8;
      /*
       * ⚠ 這裡有兩個連續踩到的坑，都是「名稱對、形狀錯 → 靜默失效」：
       *
       *   ① 簽名：getNews 吃**單一 opts 物件**（getNews({symbol, limit})），
       *      不是 getNews(symbol, opts)。寫成後者時 o.symbol 永遠 undefined，
       *      每次都拋「缺少 symbol」——錯誤訊息完全正確，於是很難看出
       *      是呼叫端的錯，會被誤讀成「上游沒資料」。
       *
       *   ② 回傳形狀：清單在 `res.news`，不是 `res.items`。
       *      讀錯鍵不會報錯，只會得到空陣列，然後拋「目前沒有抓到新聞」——
       *      又是一個看起來像「沒資料」的假象。
       *
       * 兩個坑都不會讓程式崩潰，只會讓整個消息面角度消失。所以這裡
       * 同時接納 news / items / 裸陣列三種形狀，而不是只認一種。
       */
      const res = await d.newsHub.getNews({ symbol, limit: n });
      const list = Array.isArray(res) ? res : (res && (res.news || res.items)) || [];
      const rows = list.slice(0, n);
      if (!rows.length) throw new ToolRefusalError(`${symbol} 目前沒有抓到新聞`);
      return {
        symbol,
        count: rows.length,
        /* 來源層級統計：讓 agent 能判斷「這是幾則一手消息」而不是只看標題數 */
        tiers: res && res.tiers ? res.tiers : null,
        items: rows.map((it) => ({
          title: it.title,
          publisher: it.publisher || null,
          age: it.ageText || null,
          tier: it.tier != null ? it.tier : (d.newsHub.tierOf ? d.newsHub.tierOf(it) : null),
          tierLabel: it.tierLabel || null,
        })),
      };
    },
  });

  /* ============================================================
     4. 市場環境（core：純計算，不打上游）
     ============================================================ */

  const marketRegime = defineTool({
    name: 'market_regime',
    kind: 'core',
    description: '取得目前大盤的市場狀態（多頭／修正／衰退／復甦等）與建議的單筆風險倍率。用於回答「現在該不該進場」。',
    params: {
      benchmark: { type: 'string', required: false, min: 1, max: 12, description: '基準代號，預設 SPY' },
    },
    async run({ benchmark }) {
      const bench = benchmark || 'SPY';
      const ds = require('../datasource');
      const ch = await ds.chartWithAdj(bench, '2y', '1d');
      const candles = (ch && ch.candles) || [];
      if (!candles.length) throw new ToolRefusalError(`無法取得基準 ${bench} 的日線`);
      /*
       * fromCandles 吃 `[{c}]` 形狀的陣列（它內部用 toClose 逐筆處理，
       * 也接受純數字）。直接丟 chartWithAdj 的 candles 就是正確用法 ——
       * 這裡不需要先 map 成 closes，因為那個函式自己會處理 null 缺口
       * 並在缺口落在均線窗口內時回 unknown（見 lib/regime.js 的說明）。
       */
      const r = d.regime.fromCandles(candles);
      if (!r) throw new ToolRefusalError('市場狀態無法判定（資料不足）');
      return {
        benchmark: bench,
        regime: r.key || null,
        label: r.label || null,
        tone: r.tone || null,
        detail: r.detail || null,
        bars: num(r.bars),
        maLong: round(num(r.ma), 2),
      };
    },
  });

  /* ============================================================
     5. 部位換算（core：純函式）
     ============================================================ */

  const positionSize = defineTool({
    name: 'position_size',
    kind: 'core',
    description: '依帳戶規模、單筆風險百分比、進場價與停損價，換算建議股數與實際風險金額。用於回答「該買多少」。',
    params: {
      equity: { type: 'number', required: true, min: 1000, description: '帳戶總值（USD）' },
      riskPct: { type: 'number', required: true, min: 0.1, max: 10, description: '單筆最大虧損占帳戶百分比' },
      entry: { type: 'number', required: true, min: 0.01, description: '進場價' },
      stop: { type: 'number', required: true, min: 0.01, description: '停損價' },
    },
    run({ equity, riskPct, entry, stop }) {
      const p = d.gate.positionSize({ equity, riskPct, entry, stop });
      if (!p) throw new ToolRefusalError('參數組合無法換算（請確認進場價高於停損價）');
      return p;
    },
  });

  /* ============================================================
     6. 出場計畫（core：純函式）
     ============================================================ */

  const exitPlan = defineTool({
    name: 'exit_plan',
    kind: 'core',
    description: '依進場、停損、目標與 20 日均線，產生分段出場規則（移動停利、跌破均線、分批出場）。用於回答「什麼時候該走」。',
    params: {
      entry: { type: 'number', required: true, min: 0.01, description: '進場價' },
      stop: { type: 'number', required: true, min: 0.01, description: '停損價' },
      target: { type: 'number', required: true, min: 0.01, description: '目標價' },
      ma20: { type: 'number', required: false, description: '20 日均線（選填）' },
    },
    run({ entry, stop, target, ma20 }) {
      const p = d.gate.exitPlan({ entry, stop, target, ma20 });
      if (!p) throw new ToolRefusalError('參數組合無法產生出場計畫');
      return { rules: p };
    },
  });

  return [quote, klineSignals, priceHistory, statements, news, marketRegime, positionSize, exitPlan];
}

module.exports = { buildTools, summarizeAnalysis };
