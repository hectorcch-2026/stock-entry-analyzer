'use strict';

/**
 * 今日主要內容擇要（Daily Digest）
 * ================================================================
 *
 * ── 這支在做什麼 ────────────────────────────────────────────
 *
 * 把一輪 screener 的結果濃縮成「一頁看得完」的摘要：
 * 大盤燈號、漏斗、前 N 名標的、三組重點名單、板塊共振。
 *
 * ── 為什麼要獨立一支而不是塞在 server.js ────────────────────
 *
 * ① server.js 已經 3,278 行、45 處 pathname 比對。再往裡面加
 *    業務邏輯，任何路由改動都得更全檔理解。
 * ② 摘要的規則（什麼算「安全邊際夠」、什麼算「追高」）是會
 *    被反覆調整的東西，需要能單獨測試、單獨改。塞進路由裡
 *    就只能靠「開一次網頁看看對不對」來驗證。
 * ③ 它是純函式：輸入 screener 結果，輸出摘要。不碰檔案、
 *    不碰網路、不知道 HTTP 存在。
 *
 * ── 一個刻意的設計選擇：這裡不做篩選 ────────────────────────
 *
 * digest **不改變任何結果**，只重新組織已經算好的東西。
 * 所有「哪些股票合格」的判斷都已經在 screener 裡做完了；
 * 這裡若再判斷一次，就會出現兩份規則，而它們遲早會漂移。
 *
 * 唯一的例外是「高於底部超過 20%」這條——它不是篩選，
 * 是**警示分類**：這些股票仍然在榜上，只是被標為追高風險。
 */

/* 摘要的規模參數 */
const DIGEST = {
  /** 精選榜單取幾檔 */
  topN: 8,
  /** 安全邊際：距底 <= 12% */
  safeMarginAbovePct: 12,
  /** 安全邊際：近 10 日振幅 <= 10% */
  safeMarginAmp10Pct: 10,
  /** 追高警示：距底 > 20% */
  overextendedAbovePct: 20,
  /** 板塊共振取前幾名 */
  topSectors: 3,
};

/**
 * 建立今日擇要。
 *
 * @param {object} screenResult  screener.screen() 的回傳（或 picks 快照的內容）
 * @param {object} [meta]        額外資訊（key / generatedAt 等）
 * @returns {object|null}        無法建立時回 null（不回一個空殼）
 */
function build(screenResult, meta) {
  if (!screenResult || screenResult.ok !== true) return null;

  const rows = Array.isArray(screenResult.rows) ? screenResult.rows : [];
  const stats = screenResult.stats || {};
  const m = meta || {};

  /*
   * ── 候選母體 ──────────────────────────────────────────────
   *
   * 優先取「通過見底品質」的檔，因為那是這一輪最嚴的篩選、
   * 也是使用者最想看的。若一檔都沒通過（行情真的很差，
   * 或快照是舊版流程產生的、根本沒有 troughQuality 欄位），
   * 退回 aiScore 排序的前 N 名。
   *
   * ⚠ 這個 fallback 必須被標記出來（source 欄位），
   *   否則使用者看到榜單，會以為那是見底精選，
   *   實際上是「隨便排前八名」。
   */
  const qualified = rows.filter((r) => r && r.troughQualified === true);
  let pool;
  let source;
  if (qualified.length) {
    pool = qualified.slice().sort((a, b) => (b.troughScore || 0) - (a.troughScore || 0));
    source = 'trough-quality';
  } else {
    pool = rows.slice().sort((a, b) => (b.score || 0) - (a.score || 0));
    source = 'ai-score-fallback';
  }

  const topCandidates = pool.slice(0, DIGEST.topN).map((r) => ({
    symbol: r.symbol,
    name: r.name || r.symbol,
    sectorLabel: r.sectorLabel || r.sector || null,
    aiScore: numOrNull(r.score),
    troughScore: numOrNull(r.troughScore),
    troughStage: r.troughStage || null,
    troughStageLabel: r.troughStageLabel || null,
    troughBarsSince: numOrNull(r.troughBarsSince),
    troughAbovePct: numOrNull(r.troughAbovePct),
    /*
     * amp40 / amp10 從 troughContraction 取。
     *
     * 為什麼摘要要這兩個而不是直接給 ratio：
     *   ratio（0.19）的意思是「收斂到剩 19%」，但那需要讀者先在
     *   腦中換算。amp40 → amp10 的絕對值（22.7% → 5.8%）直接
     *   說明「從多大的晃動縮到多小」，不必換算就有畫面。
     */
    amp40: r.troughContraction ? numOrNull(r.troughContraction.basePct) : null,
    amp10: r.troughContraction ? numOrNull(r.troughContraction.recentPct) : null,
    badges: Array.isArray(r.troughBadges) ? r.troughBadges.map((b) => b.label || b).filter(Boolean) : [],
    badgeKeys: Array.isArray(r.troughBadges) ? r.troughBadges.map((b) => b.key).filter(Boolean) : [],
  }));

  /*
   * ── 三組重點名單 ──────────────────────────────────────────
   *
   * 這三組不是「篩選結果的一部分」，而是從合格母體裡切出來的
   * 視角。同一檔股票可以同時出現在兩組（例如既有安全邊際、
   * 又有放量），那沒有問題——它們回答的是不同問題。
   */
  const safeMargin = [];
  const volumeConfirmed = [];
  const overextended = [];

  for (const r of qualified) {
    const c = r.troughContraction || {};
    const above = numOrNull(r.troughAbovePct);
    const amp10 = numOrNull(c.recentPct);
    const keys = Array.isArray(r.troughBadges) ? r.troughBadges.map((b) => b.key) : [];

    /* 安全邊際夠：離底不遠、且已經收斂到不晃 */
    if (above != null && above <= DIGEST.safeMarginAbovePct
        && amp10 != null && amp10 <= DIGEST.safeMarginAmp10Pct) {
      safeMargin.push({
        symbol: r.symbol,
        troughAbovePct: above,
        amp10: amp10,
        troughScore: numOrNull(r.troughScore),
      });
    }

    /* 量能確認：RVOL 爆量或口袋支點，任一成立 */
    if (keys.indexOf('rvol') >= 0 || keys.indexOf('pocket_pivot') >= 0) {
      volumeConfirmed.push({
        symbol: r.symbol,
        /* 是哪一種量能訊號，讓前端能顯示不同標籤 */
        kind: keys.indexOf('pocket_pivot') >= 0 ? 'pocket_pivot' : 'rvol',
        rvol: r.troughRvol ? numOrNull(r.troughRvol.rvol) : null,
        ppRatio: r.troughPocketPivot ? numOrNull(r.troughPocketPivot.ratio) : null,
        troughScore: numOrNull(r.troughScore),
      });
    }

    /* 追高警示 */
    if (above != null && above > DIGEST.overextendedAbovePct) {
      overextended.push({
        symbol: r.symbol,
        troughAbovePct: above,
        troughScore: numOrNull(r.troughScore),
      });
    }
  }

  /* 各組內部排序：安全邊際由近到遠、追高由高到低、量能由強到弱 */
  safeMargin.sort((a, b) => a.troughAbovePct - b.troughAbovePct);
  overextended.sort((a, b) => b.troughAbovePct - a.troughAbovePct);
  volumeConfirmed.sort((a, b) => (b.troughScore || 0) - (a.troughScore || 0));

  /*
   * ── 漏斗 ──────────────────────────────────────────────────
   *
   * 母體 → 新鮮見底 → 趨勢階梯 → 最終精選。
   *
   * 這四層不是各自獨立的計數，而是「逐層收斂」：
   * 第二層是母體的子集、第三層是第二層的子集。
   * 所以每一層都附上「上一層的百分比」——單看絕對數字
   * 看不出收斂得多劇烈，看比例才知道哪一層最嚴。
   */
  const funnel = buildFunnel(rows, stats, qualified);

  /*
   * ── 大盤燈號 ──────────────────────────────────────────────
   * 直接轉手 stats.marketBreadth，不重新判斷。
   * 若沒有（舊快照、或寬度計算失敗），明確回 null 並說明。
   */
  const breadth = stats.marketBreadth || null;
  const regime = breadth ? {
    level: breadth.level,
    levelLabel: breadth.levelLabel,
    tone: breadth.tone,
    pctAboveMA20: breadth.pctAboveMA20,
    pctAboveMA50: breadth.pctAboveMA50,
    spyDistDays25: breadth.spyDistDays25,
    spyAboveMA50: breadth.spyAboveMA50,
    breadthDivergence: breadth.breadthDivergence === true,
    reasons: Array.isArray(breadth.reasons) ? breadth.reasons : [],
    advice: breadth.advice || null,
    reliable: breadth.reliable !== false,
    universeNote: breadth.universeNote || null,
  } : {
    level: 'UNKNOWN',
    levelLabel: '資料不足',
    tone: 'unknown',
    reasons: ['此快照沒有大盤寬度資訊（可能由舊版流程產生）'],
    advice: null,
    reliable: false,
  };

  const sr = stats.sectorResonance;
  const topSectors = (sr && Array.isArray(sr.top))
    ? sr.top.slice(0, DIGEST.topSectors)
    : [];

  return {
    /* ── 身分 ── */
    scanDate: m.key || null,
    generatedAt: m.generatedAt || screenResult.generatedAt || null,

    regime: regime,

    funnel: funnel,

    /*
     * 榜單來源。見底的 source 說明必須一路帶到前端——
     * 使用者看到「今日精選 8 檔」時，有權知道那是
     * 「見底品質前八」還是「反正排前八」。
     */
    source: source,
    sourceLabel: source === 'trough-quality'
      ? '見底品質精選'
      : '綜合評分（本輪無合格見底標的）',

    topCandidates: topCandidates,

    highlights: {
      safeMarginSymbols: safeMargin,
      volumeConfirmedSymbols: volumeConfirmed,
      overextendedSymbols: overextended,
      topSectors: topSectors,
      /*
       * 三組的計數另外給，因為前端要決定「這一段要不要顯示」。
       * 空陣列與「沒有這一組」在畫面上長得不一樣：
       * 前者該說「今天沒有符合條件的」，後者不該出現。
       */
      counts: {
        safeMargin: safeMargin.length,
        volumeConfirmed: volumeConfirmed.length,
        overextended: overextended.length,
      },
    },
  };
}

/**
 * 建立漏斗。
 *
 * ── 這版（2026-12）為什麼重寫 ────────────────────────────────
 *
 * 舊版從 rows + excludeReasons 反推「誰被擋在門外」，實跑得到一片 0：
 *
 *   ① `requireTroughQuality=1` 時 applyFilters 直接把不合格的列濾掉，
 *      它們不在 rows 裡 → 掃 rows 統計永遠是 0。
 *   ② excludeReasons 來自 topReasons()，只保留前 6 名，而實測前 6 名
 *      全被 Gate 原因（不在第二階段 370、振幅太低 138、波動超過上限 19…）
 *      佔滿，見底原因根本擠不進榜。
 *
 * 現在改為消費 screener 在 applyFilters **之前**、直接從 analyzed 算好的
 * stats.troughFunnel —— 那份統計既不受篩選開關影響，也不受 topReasons
 * 截斷影響。rows 反推與 excludeReasons 只留作舊快照的備援。
 *
 * ── 漏斗的軸線（刻意不含「通過 Gate」）──────────────────────
 *
 * 舊版把「通過 Gate」放進漏斗，於是開了 requireTroughQuality 之後
 * 第二層與第三層永遠是同一個數字（22 → 22），看起來像壞掉。
 * 它不是壞掉，是混了兩條不同的軸：
 *   Gate      管的是量能／振幅／評分下限
 *   見底漏斗  管的是「新鮮度 → 趨勢位置 → 收斂」
 * 兩者彼此獨立，硬串成一條會讓讀者以為「Gate 通過數」就是「新鮮見底數」。
 * 所以這裡只走見底這一條軸；Gate 的數字另外用 passedGate 給，不進漏斗。
 *
 * ── 逐層回推為什麼要夾住 ────────────────────────────────────
 *
 * 被擋原因是用**文案比對**分類的（/趨勢階梯/、/見底已/…）。哪天
 * trough-quality.js 改了措辭，某個計數就會少算，於是出現
 * 「新鮮見底 18」小於「精選 22」——漏斗倒著長。那種圖比沒有圖更容易
 * 誤導，所以每一層都 Math.max(..., 上一層之後), 且以 finalCount 為下限。
 */
function buildFunnel(rows, stats, qualified) {
  const s = stats || {};
  const tf = (s.troughFunnel && typeof s.troughFunnel === 'object') ? s.troughFunnel : null;

  /* ── 母體：優先用「真的跑過分析」的檔數，不受篩選開關影響 ── */
  let universe = numOrNull(tf && tf.analyzed);
  if (universe == null) universe = numOrNull(s.pool);
  if (universe == null) universe = rows.length || 0;

  /* ── 精選：troughFunnel.qualified 直接數 analyzed，比 rows 可靠 ── */
  let finalCount = numOrNull(tf && tf.qualified);
  if (finalCount == null) finalCount = qualified.length;
  if (finalCount == null) finalCount = 0;

  /*
   * ── 有見底評估的檔數（第二層的起點）──────────────────────
   *
   * ⚠ 只有 stats.troughFunnel.evaluated 才算數。
   *
   * 這裡刻意**不**退回「rows 裡有 troughScore 的檔數」——因為 rows 已經
   * 被篩選過，它只包含最後上榜的那 20 檔。拿它當「有評估的檔數」，
   * 就會算出 universe 500 − evaluated 20 = 「480 檔沒有見底評估」，
   * 而事實是 500 檔全都評估過，只是 480 檔不合格。
   *
   * 這個錯誤的性質很惡劣：它不是數字不對，而是**把結論反過來**——
   * 「資料缺失」被寫成事實，使用者會以為系統壞了一半。
   * 實跑就撞到了（舊快照路徑下 note 顯示「480 檔沒有見底品質評估」）。
   *
   * 所以：拿不到 evaluated 就當「不知道」，整條見底漏斗不成立，
   * 退回 Gate 那條軸，而不是用一個猜出來的數字去撐場面。
   */
  const evaluated = numOrNull(tf && tf.evaluated);

  const blocked = resolveBlocked(rows, s, tf);
  const passedGate = numOrNull(s.passed) || rows.length;

  /*
   * ── 逐層收斂：順序扣減 ────────────────────────────────────
   *
   * 關鍵事實（查 trough-quality.js 的 evaluate() 確認過）：
   * 四道關卡是**順序短路**（early return），所以一個檔只會被記一次：
   *
   *   L731  日線不足 / L735 無見底信號   → other
   *   L753  見底已 N 根（太舊）          → staleTrough
   *   L760  趨勢階梯未過                → trendLadder
   *   L775  波動未收斂                  → notContracted
   *   全部通過                          → qualified
   *
   * 互斥是好事：代表四個數字加起來必然等於「評估數 − 精選數」。
   * 實跑驗證：
   *   evaluated 500, qualified 103 → 差 397
   *   blockedBy  249 + 118 + 29 + 1 = 397  ✓
   *
   * 因此每一層就是「上一層減掉這一關擋下的」：
   *
   *   有見底信號   = 評估數 − other          （500 − 1   = 499）
   *   新鮮見底     = 有信號 − staleTrough    （499 − 118 = 381）
   *   通過趨勢階梯 = 新鮮見底 − trendLadder  （381 − 249 = 132）
   *   見底精選     = 通過階梯 − notContracted（132 − 29 = 103）✓
   *
   * ⚠ 第一層必須扣掉 other。少了這一步，實跑會得到「新鮮見底 382」，
   *   而 382 − 118 = 264 之後怎麼扣都對不到 133 —— 差的就是那 1 檔
   *   「無見底信號」：它連見底都沒發生，不該進入「新鮮見底」的分母。
   *
   * ── 為什麼还要自己算一遍 qualified，而不是直接信 screener ──
   *
   * 因為這樣才有**兩條獨立路徑互相校驗**：一條是 trough-quality 自己
   * 判的，一條是漏斗把 blockedBy 扣回來的。兩者對得上，數字才敢給人看；
   * 對不上就代表分類器（靠文案 regex）漂移了，必須明講而不是默默顯示。
   * 這是下面 reconcile 那段存在的理由。
   */
  const signalCount = clampStage((evaluated || 0) - blocked.other, finalCount);
  const stageFresh = clampStage(signalCount - blocked.staleTrough, finalCount);
  const stageLadder = clampStage(stageFresh - blocked.trendLadder, finalCount);
  const derivedFinal = clampStage(stageLadder - blocked.notContracted, 0);

  let stages;
  let note = null;
  let mode = 'gate';
  let derived = null;
  let reconciled = null;

  if (evaluated != null && evaluated > 0) {
    mode = 'trough';

    /*
     * 兩條獨立路徑的校驗。
     *
     * 路徑 A：screener 的 troughFunnel.qualified（trough-quality 自己判的）
     * 路徑 B：把 blockedBy 從評估數一路扣回來的 derivedFinal
     *
     * 兩者相等 → 分類器與判定器一致，可以放心顯示。
     * 兩者不等 → 分類器靠文案 regex，很可能 trough-quality.js 改了措辭
     *            導致某類被歸進 other，或整批掉進「其他」。這時漏斗的
     *            中間層不可信，必須收回來（只顯示母體與精選），並說明。
     *
     * 為什麼要這麼嚴格：漏斗一旦失真，它給的是**錯誤的因果解釋**。
     * 「少 300 檔是因為趨勢階梯太嚴」這句話，如果其實是因為資料缺失，
     * 使用者會去放寬一個根本不該放寬的條件。
     */
    derived = derivedFinal;
    if (derived === finalCount) {
      reconciled = true;
      stages = [
        { key: 'universe', label: '掃描母體', count: universe, from: null },
        { key: 'signal', label: '有見底信號', count: signalCount, from: 'universe' },
        { key: 'fresh', label: '新鮮見底', count: stageFresh, from: 'signal' },
        { key: 'ladder', label: '通過趨勢階梯', count: stageLadder, from: 'fresh' },
        { key: 'qualified', label: '見底品質精選', count: finalCount, from: 'ladder' },
      ];
    } else {
      reconciled = false;
      stages = [
        { key: 'universe', label: '掃描母體', count: universe, from: null },
        { key: 'qualified', label: '見底品質精選', count: finalCount, from: 'universe' },
      ];
      note = '漏斗中間層與精選數對不上（扣回 ' + derived + ' 檔 vs 實際 '
        + finalCount + ' 檔），已收回不顯示逐關拆解——這通常意味著'
        + '被擋原因的文案分類需要更新';
    }

    if (reconciled) {
      const notEvaluated = Math.max(0, universe - evaluated);
      /*
       * 只在不一致時說話。實跑 500 檔裡偶有幾檔沒有 trough 評估
       * （K 線根數不足、缺均線），不講的話，母體 → 有信號的落差
       * 會被誤讀成「N 檔見底太舊」。
       */
      if (notEvaluated > 0) {
        note = '掃描母體中有 ' + notEvaluated
          + ' 檔沒有見底品質評估（K 線或均線資料不足），不計入第二層起算';
      }
    }
  } else {
    /*
     * 沒有 troughFunnel 的快照（舊版流程產生，或 stats 缺欄位）。
     *
     * 退回「Gate 資格」那條軸。這裡的兩個數字都是真的（通過 Gate 數、
     * 見底精選數都由 rows 直接數得到），缺的只是「有多少檔做過見底評估」
     * ——也就是中間那幾關的拆解。
     *
     * 所以 note 要說的是「少了拆解」，不是「數字沒意義」。
     * 這兩件事差很多：前者是「我知道 57 → 103，但不知道中間怎麼掉的」，
     * 後者是「這兩個數字別看」——而它們其實是準的。
     */
    mode = 'gate';
    stages = [
      { key: 'universe', label: '掃描母體', count: universe, from: null },
      { key: 'gate', label: '通過 Gate', count: passedGate, from: 'universe' },
      { key: 'qualified', label: '見底品質精選', count: finalCount, from: 'gate' },
    ];
    note = rows.length > 0
      ? '此快照未記錄見底評估總數（舊版流程），無法拆解逐關淘汰；此處改用 Gate 軸呈現'
      : null;
  }

  /*
   * 每一層附上「佔母體百分比」與「佔上一層百分比」。
   *
   * 兩個都要，因為它們回答不同問題：
   *   佔母體 → 這一輪撈到多少（絕對稀缺性）
   *   佔上層 → 這一關淘汰得多兇（關卡嚴格度）
   */
  for (const st of stages) {
    st.pctOfUniverse = universe ? +(((st.count || 0) / universe) * 100).toFixed(1) : null;
    if (st.from) {
      const prev = stages.find((x) => x.key === st.from);
      st.pctOfPrev = (prev && prev.count) ? +(((st.count || 0) / prev.count) * 100).toFixed(1) : null;
    } else {
      st.pctOfPrev = 100;
    }
  }

  return {
    /*
     * 這條漏斗走的是哪條軸：
     *   'trough' → 見底品質（母體 → 新鮮見底 → 趨勢階梯 → 精選）
     *   'gate'   → Gate 資格（母體 → 通過 Gate → 精選，舊快照專用）
     * 前端據此決定要不要顯示中間那層與 note。
     */
    mode: mode,
    universe: universe,
    passedGate: passedGate,
    qualified: finalCount,
    evaluated: evaluated,
    /*
     * 兩條路徑的校驗結果。
     *   reconciled === true  → 逐關拆解可信
     *   reconciled === false → 已收回中間層，只留母體與精選
     *   reconciled === null  → gate 軸（沒有 troughFunnel，無從校驗）
     */
    reconciled: reconciled,
    derivedQualified: derived,
    /* 舊欄名保留：withQualityScore 曾是「有 troughScore 的 rows 數」 */
    withQualityScore: evaluated,

    /*
     * 被擋在門外的原因分佈。
     *
     * 這一組是「為什麼只有 N 檔」的直接答案，比漏斗圖更有用。
     * 使用者看到「500 檔 → 22 檔」會問「另外 478 檔怎麼了」，
     * 這四個數字就是回答。
     *
     * `other` 是文案比對接不住的部分（例如缺均線、K 線不足）。
     * 它必須單獨露出來，不能用「其他」兩個字吞掉——否則分類器一改措辭，
     * 被吞掉的數字就永遠沒人發現。
     */
    blockedBy: {
      trendLadder: blocked.trendLadder,
      staleTrough: blocked.staleTrough,
      notContracted: blocked.notContracted,
      other: blocked.other,
      /* 這組數字是從哪裡來的，前端 debug 時要看 */
      source: blocked.source,
    },

    stages: stages,

    note: note,
  };
}

/**
 * 把一層的計數夾在合理範圍：不得小於下一層（精選），不得大於上一層。
 *
 * @param {number} v   算出來的計數
 * @param {number} min 下限（通常是最終精選數）
 */
function clampStage(v, min) {
  let n = numOrNull(v);
  if (n == null) n = min || 0;
  if (n < (min || 0)) n = min || 0;
  if (n < 0) n = 0;
  return Math.round(n);
}

/**
 * 被擋在門外的原因分佈。
 *
 * 三個來源的優先序：
 *   ① stats.troughFunnel —— screener 直接從 analyzed 統計，最準，不受開關影響
 *   ② rows 反推          —— 只有 troughReason 還留在列上時可用
 *                           （開了 requireTroughQuality 就全是 0，因為列被濾掉了）
 *   ③ excludeReasons     —— 伺服器統一累計，但被 topReasons 截斷到前 6 名
 *
 * ②③ 只在 ① 缺席時才用，且兩者取大值：重複計數的風險遠小於漏計。
 * 漏計會讓漏斗看起來「幾乎沒東西被擋」，那比數字偏高更難查。
 */
function resolveBlocked(rows, stats, tf) {
  if (tf && tf.blockedBy) {
    const b = tf.blockedBy;
    return {
      trendLadder: numOrNull(b.trendLadder) || 0,
      staleTrough: numOrNull(b.staleTrough) || 0,
      notContracted: numOrNull(b.notContracted) || 0,
      other: numOrNull(b.other) || 0,
      source: 'trough-funnel',
    };
  }

  let trend = 0;
  let stale = 0;
  let contraction = 0;
  let other = 0;

  for (const r of rows) {
    if (!r) continue;
    if (typeof r.troughScore !== 'number' && !r.troughReason) continue;
    if (r.troughQualified === true) continue;
    const why = String(r.troughReason || '');
    if (/趨勢階梯/.test(why)) trend += 1;
    else if (/見底已/.test(why)) stale += 1;
    else if (/波動未收斂|收斂/.test(why)) contraction += 1;
    else other += 1;
  }

  const ex = Array.isArray(stats && stats.excludeReasons) ? stats.excludeReasons : [];
  const fe = { trend: 0, stale: 0, contraction: 0 };
  for (const e of ex) {
    const reason = String((e && e.reason) || '');
    const n = numOrNull(e && e.count) || 0;
    if (!n) continue;
    /*
     * 排除原因的文案由 applyFilters 產生，格式是
     *   「未通過見底品質（<troughReason>）」
     * 括號內才是真正的子原因。所以比對時直接掃整串。
     */
    if (/趨勢階梯/.test(reason)) fe.trend += n;
    else if (/見底已/.test(reason)) fe.stale += n;
    else if (/波動未收斂|收斂/.test(reason)) fe.contraction += n;
  }

  return {
    trendLadder: Math.max(trend, fe.trend),
    staleTrough: Math.max(stale, fe.stale),
    notContracted: Math.max(contraction, fe.contraction),
    other: other,
    source: 'rows-fallback',
  };
}

/** 把值轉成有限數字，否則回 null（不讓 +null 變 0） */
function numOrNull(v) {
  if (v == null) return null;
  const n = typeof v === 'number' ? v : Number(v);
  if (!isFinite(n)) return null;
  return n;
}

module.exports = { DIGEST, build };
