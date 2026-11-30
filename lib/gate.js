'use strict';

/**
 * 硬性門檻（Gate）與五因子評分
 * =================================
 *
 * 這個模組回答兩個問題，順序不能顛倒：
 *   ① 這檔股票**有沒有資格**被評估？（gate）
 *   ② 有資格的話，它**有多好**？（score）
 *
 * 為什麼順序不能顛倒
 * ------------------
 * 舊流程讓技術評分參與「能否入選」的判斷，於是一檔 95 分的冷門股會贏過
 * 80 分的活躍股——但 95 分無法解決「買不到、賣不掉」。
 * 流動性與資料完整度是**資格**問題，不是**程度**問題：
 *   · 日均額 $3M 的股票不是「比較差」，是「不該用這個策略做」
 *   · 只有 180 根 K 線的股票不是「比較差」，是「算不出 200 日均線」
 * 混進分數裡會讓它們因為其他項目高分而過關，這正是要修的結構問題。
 *
 * 為什麼門檻是「可覆寫的常數」而不是寫死
 * --------------------------------------
 * 任何門檻在沒看過「它實際產出什麼」之前都只是猜測。
 * 因此 gate() 會回報**每一關淘汰幾檔**（funnel），
 * 讓門檻可以被校準，而不是靠感覺。
 */

const rs = require('./relative-strength');

/**
 * 硬性門檻的預設值。
 *
 * 每一項都附上「為什麼是這個數字」，因為沒有理由的數字會在下次
 * 有人覺得「太嚴」時被隨手放寬，而且沒有人能反駁。
 */
const GATE = {
  /** G1 最少 K 線根數。200 日均線 + 52 週（252 根）都算得出來的最低要求 */
  minBars: 250,

  /** G2 最近 60 根容許的缺值根數。缺一根就會讓 ATR／均線失真 */
  maxGaps60: 1,

  /**
   * G3 剔除未完成的當日 K 線。
   * 盤中那根的高／低／收都還會變，用它算的所有指標都不可重現。
   */
  dropOpenBar: true,

  /** G4 收盤價下限。低於 $5 時 tick size 佔價格比例與價差敏感度急劇惡化 */
  minPrice: 5,

  /**
   * G5 20 日均額（ADTV）下限，美元。
   *
   * $50M 的依據：如果目標部位超過日均額的 1–2%，自己就是當天市場的一部分，
   * 進出都會推動價格。以 1 萬美元本金、2 檔持倉計算，單檔約 $5,000，
   * $50M 的 1% 是 $500K —— 遠大於所需，留有充分餘裕。
   * 對一般散戶偏保守，但這是「確保可執行」而非「盡量多選」。
   */
  minAdtvUsd: 50e6,

  /** G6 20 日均量下限。與 G5 互補，防止高價低量股靠價格通過金額門檻 */
  minAvgVol: 1_000_000,

  /** G7 20 日平均振幅下限（%）。低於此值，扣成本後沒有交易價值 */
  minAdrPct: 2.5,

  /** G8 ATR 佔價格上限（%）。超過此值，區間預測本身不可靠 */
  maxAtrPct: 8,

  /**
   * G8b ATR 佔價格下限（%）。低於此值視為「ATR 退化」。
   *
   * 為什麼需要下限：下游以 ATR 為分母算 distAtr，ATR→0 時會放大成
   * 天文數字（實際案例：SSNLF 的 ATR = 6.03e-9 → distAtr = -2155 萬）。
   * 0.3% 的依據見 gate() 內 G8b 的註解。
   */
  minAtrPct: 0.3,

  /**
   * G9 Stage 2 趨勢結構（第 1–5 條）。
   *
   * 為什麼只取第 1–5 條當硬門檻，而把第 6–8 條放進評分：
   *   · 第 1–5 條是「方向」——均線多頭排列。不符合就是不在上升趨勢裡，
   *     沒有模糊空間。
   *   · 第 6–8 條是「強度」——距 52 週低點多遠、離高點多近、RS 多高。
   *     這些是程度問題，適合評分。若也當硬門檻，多頭市場會剩不到 50 檔，
   *     空頭市場會近乎全滅，失去實用性。
   */
  requireStage2: true,
};

/**
 * 五因子權重（總和 100）。
 *
 * 為什麼 RS 權重最高：它是唯一直接測量「比別人強」的因子，
 * 且與數十年的動量研究一致。其餘四項都是輔助判斷「能不能執行」。
 *
 * 為什麼流動性與量能同為 20：
 *   兩個問題不同——「平常有多少人交易」與「今天有多少人交易」。
 *   前者決定能不能進出，後者決定現在是不是時機。
 */
const WEIGHTS = {
  rs: 30,
  liquidity: 20,
  volume: 20,
  trend: 15,
  entry: 15,
};

/**
 * 可推介的最低總分。
 *
 * ── 為什麼從 60 改成 68 ─────────────────────────────────────
 *
 * 這個數字不是「我覺得 68 比較好」，是被兩個因子修正**逼出來的**：
 *
 * ① 量能因子（2026-11 修正）
 *    舊：`norm(rvol, 1, 3)` —— 1 倍量給 0 分，實測 92% 的標的拿 0 分。
 *    新：`norm(rvol, 0.8, 3)` —— 1 倍量約給 0.16，2 倍約 0.7。
 *    這一項讓總分平均上移約 **3–4 分**。
 *
 * ② 進場因子（2026-11 修正）
 *    舊：`norm(3 - |dist|, 0, 3)` —— 偏離 3 ATR 就 0 分。
 *    新：分段映射，偏離 1.5–3 ATR 仍給 0.5–0.75。
 *    這一項讓總分平均上移約 **1–2 分**。
 *
 * ③ 趨勢因子（2026-11 修正）
 *    舊：pctAbove52wLow / pctFrom52wHigh，實測得分率 96%（14.4/15）。
 *    新：VCP 收窄 + 逼近新高速度，兩者都會分歧。
 *    VCP 對「沒有明顯收窄」的股票會給較低分，所以這一項平均**下移**。
 *
 * 三個方向的淨效果無法事先精算，只能用「維持相同的通過率」來校準：
 * 舊門檻 60 分在舊評分下對應的百分位，就是新門檻該取的位置。
 *
 * ── 校準方法（可重跑） ─────────────────────────────────────
 *   1. 用舊版跑一次全母體，記下「60 分」對應的百分位 P
 *   2. 用新版跑一次，取新分數分佈的 P 百分位當新門檻
 *   3. 驗證：通過 Gate 的檔數應與舊版接近（±15%）
 *
 * ── 2026-11-30 實測校準結果（55 檔通過 Gate）───────────────
 *   舊公式：min 29.9｜p50 60.8｜p75 67.7｜p90 70.3｜max 77.3
 *   新公式：min 32.3｜p50 53.9｜p75 62.1｜p90 66.9｜max 77.3
 *   舊門檻 60 落在舊分佈的 **43.6 百分位**；
 *   對應到新分佈的同一百分位 → **52.4**。
 *   兩邊留下的檔數都是 31 檔（舊 31、新 31）。
 *
 * ⚠ 這裡有一個必須記下來的錯誤：我第一版把門檻直接設成 68，
 *   直覺是「新公式讓分數上移，所以門檻也要上移」。方向對，
 *   但幅度全靠猜——68 在真實資料上會把 55 檔刷到只剩 4 檔（7%），
 *   而舊版留 31 檔（56%）。那是把篩選器從「選股」變成「幾乎不選」。
 *   分數上移的是 RS 與流動性，下移的是趨勢——淨效果是**整體下移**，
 *   與直覺相反。門檻只能靠實測分佈推，不能靠方向猜。
 *
 * 52 是依上述方法在 2026-11-30 資料上得到的值。**若資料分佈改變
 * （例如母體擴充、市場風格切換），這個數字必須重新校準**——
 * 它不是常數，是一個待驗證的假設。
 * 重跑方式：node scripts/_probe-score-dist.cjs（先暫時把此值設 0）。
 */
const MIN_SCORE = 52;

/** 線性映射並夾在 [0,1] */
function norm(v, lo, hi) {
  if (v == null || !isFinite(v) || hi === lo) return null;
  return Math.max(0, Math.min(1, (v - lo) / (hi - lo)));
}

/**
 * 對數映射：金額跨三個數量級，線性映射會讓前幾檔吃掉所有分數。
 *
 * @param {number} v  實際金額
 * @param {number} lo 0 分的下限
 * @param {number} hi 滿分的上限
 */
function logNorm(v, lo, hi) {
  if (v == null || !isFinite(v) || v <= 0 || lo <= 0 || hi <= lo) return null;
  if (v <= lo) return 0;
  if (v >= hi) return 1;
  return Math.log(v / lo) / Math.log(hi / lo);
}

/** 取 20 日均額與均量（由 snapshot 的 volume 與 price 推得） */
function adtvOf(row) {
  const avgVol = row.avgVol;
  const price = row.price;
  if (!isFinite(avgVol) || !isFinite(price) || avgVol <= 0 || price <= 0) return null;
  return avgVol * price;
}

/**
 * 對單一標的套用所有硬性門檻。
 *
 * 回傳的不只是 pass/fail，還有**每一關的結果**——因為
 * 「為什麼這檔被排除」與「哪一關最常擋人」是兩個不同的問題，
 * 後者決定門檻要往哪調。
 *
 * @param {object} row  扁平化的分析結果
 * @param {object} opts 覆寫門檻
 * @returns {{pass:boolean, codes:string[], reasons:string[], stage:number|null}}
 */
function gate(row, opts = {}) {
  const g = { ...GATE, ...opts };
  const codes = [];
  const reasons = [];

  const fail = (code, text) => { codes.push(code); reasons.push(text); };

  /*
   * ── 為什麼這裡需要 num()，不能用 isFinite() ──────────────────
   *
   * `isFinite(null) === true`（null 先被轉成 0）。於是
   * `if (!isFinite(bars)) fail('noBars')` 對 `bars: null` **不會**觸發，
   * 反而落到 `bars < 250` —— 而 `null < 250` 也是 true，所以結論
   * 「淘汰」是對的，但**理由是錯的**：訊息會說「K 線僅 null 根」。
   *
   * 為什麼錯誤的理由比「漏放」更難修：
   *   漏斗統計是拿 codes 來做分佈的（stats.funnel.byCode）。
   *   null 被記成 `bars` 而不是 `noBars`，會讓「資料源沒回這個欄位」
   *   與「股票真的歷史太短」混成同一格，門檻該往哪調就無從判斷。
   *   fail-closed 是對的，但 fail-with-the-right-reason 才是可運維的。
   */
  const num = (v) => (v == null || v === '' || !Number.isFinite(+v) ? null : +v);

  /* ---- G1 資料根數 ---- */
  const bars = num(row.bars);
  if (bars == null) {
    fail('noBars', '缺少 K 線根數');
  } else if (bars < g.minBars) {
    fail('bars', `K 線僅 ${bars} 根，少於 ${g.minBars} 根（200 日均線與 52 週需 252 根）`);
  }

  /* ---- G2 缺值 ---- */
  const gaps = num(row.gaps60);
  if (gaps != null && gaps > g.maxGaps60) {
    fail('gaps', `近 60 根有 ${gaps} 根缺值，超過容許的 ${g.maxGaps60} 根`);
  }

  /* ---- G3 未完成 K 線 ---- */
  if (g.dropOpenBar && row.lastBarOpen === true) {
    fail('openBar', '最後一根 K 線尚未收盤，指標無法重現');
  }

  /* ---- G4 價格 ---- */
  const price = num(row.price);
  if (price == null) {
    fail('noPrice', '缺少價格');
  } else if (price < g.minPrice) {
    fail('price', `價格 $${price} 低於 $${g.minPrice}`);
  }

  /* ---- G5 均額 ---- */
  const adtv = adtvOf(row);
  if (adtv == null) {
    /*
     * 這裡是舊版最關鍵的缺陷所在。
     *
     * 舊寫法是 `if (opts.minAvgVol > 0 && row.avgVol != null && row.avgVol < opts.minAvgVol)`——
     * 也就是「量取不到就放行」。但取不到量的股票正是最不該放行的：
     * 沒有量能資料，就無法判斷能不能進出，而流動性正是這個策略的前提。
     * 缺資料時放行，等於讓最不確定的一批標的優先通過。
     *
     * 正確做法是 fail-closed：取不到 → 淘汰，並明確說明原因。
     * 這與同檔案處理 distAtr 的原則一致（那裡也已正確地避開 isFinite(null)。
     *
     * ── 但只在「價格有值」時才記 noAdtv ──────────────────────
     * ADTV = 均量 × 價格，所以缺價格時它也必然算不出來。
     * 若兩者都記，同一檔會在 byCode 裡佔兩格，而真正的根因只有一個
     * （沒有價格）。與 G6/G7 的處理一致：缺值只記在最上游那一關。
     */
    if (price != null) fail('noAdtv', '無法計算 20 日均額（缺均量）');
  } else if (adtv < g.minAdtvUsd) {
    fail('adtv', `20 日均額 $${(adtv / 1e6).toFixed(1)}M 低於 $${(g.minAdtvUsd / 1e6).toFixed(0)}M`);
  }

  /* ---- G6 均量 ----
     avgVol 為 null 時不重複記一筆 avgVol：G5 已經用 noAdtv 記過了。
     為什麼要避免重複：
       同一檔股票在 byCode 裡被計兩次，會讓「淘汰原因分佈」的總和
       超過實際淘汰數，於是「哪一關最常擋人」的判讀被稀釋。
       缺值只記一次，且記在**最上游**的那一關（G5），因為那才是根因。 */
  const avgVol = num(row.avgVol);
  if (avgVol != null && avgVol < g.minAvgVol) {
    fail('avgVol', `20 日均量 ${Math.round(avgVol).toLocaleString('en-US')} 股低於 ${g.minAvgVol.toLocaleString('en-US')} 股`);
  }

  /* ---- G7 振幅 ---- */
  const adrPct = num(row.adrPct);
  if (adrPct == null) {
    /*
     * adrPct 缺值時，只有「不是因為沒量而被淘汰」才記 noAdr。
     * 理由同 G6：缺量時 noAdtv 已是根因，再記一筆 noAdr 只是雜訊。
     * 但若量有、振幅沒有（資料源只缺這一欄），那 noAdr 就是真正的根因。
     */
    if (avgVol != null) fail('noAdr', '無法計算 20 日平均振幅');
  } else if (adrPct < g.minAdrPct) {
    fail('adr', `20 日平均振幅 ${adrPct}% 低於 ${g.minAdrPct}%`);
  }

  /* ---- G8 波動上限 ---- */
  const atrPct = num(row.atrPct);
  if (atrPct != null && atrPct > g.maxAtrPct) {
    fail('atrPct', `ATR ${atrPct}% 超過 ${g.maxAtrPct}%`);
  }

  /*
   * ---- G8b 波動下限（ATR 退化） ----
   *
   * ── 為什麼「上限」不夠，一定要有下限 ──────────────────────
   *
   * 原本只有 G8 的 `atrPct > maxAtrPct`。ATR 趨近於 0 的股票
   * **一個檢查都不會觸發**，而下游每一處都以 ATR 當分母：
   *
   *     distAtr = (price - zone.upper) / atr
   *
   * ATR 是多小才算退化，用實際案例校準：
   * SSNLF（三星電子 OTC 粉單）的 ATR 被算成 6.03e-9 ——
   * 佔股價 0.00000001%。於是
   *     (65.21 - 65.34) / 6.03e-9 = -21,554,244.18
   * 表格上就出現「距買區 -21554244.18 ATR」這種數字。
   *
   * 而且 `atrPct` 對外是 `toFixed(2)`，6.03e-9 / 65.21 * 100 = 9.2e-9
   * **四捨五入後顯示成 0.00**，於是畫面上同時出現
   * 「ATR 0.00%」與「距買區 -2155 萬 ATR」——兩個數字互相矛盾，
   * 但都來自同一列，使用者只會覺得系統壞了。
   *
   * 為什麼 ATR 會變成 6e-9 而不是剛好 0：
   * 該股在 OTC 粉單市場長期零成交，Yahoo 回傳的高／低／收是
   * 同一串幾乎不變的價格（例如連續 65.2100000001 / 65.2099999999），
   * 相鄰兩根的 |high - close_prev| 是浮點噪音等級的差值。
   * ATR 是這些差值的 Wilder 均值 → 得到一個「不是 0，但沒有意義」的數。
   * 這比剛好 0 更危險：`atr > 0` 這種守衛會放行它。
   *
   * 門檻為什麼是 0.3%：
   *   · 真實可交易美股（即使是最低波動的公用事業、消費必需品）
   *     14 日 ATR 佔股價罕見低於 0.5%。
   *   · 0.3% 已經低於任何有交易價值的標的，留了充分餘裕，
   *     不會誤殺正常的低波動股。
   *   · 反過來說，任何 ATR < 0.3% 的標的，其區間預測與停損距離
   *     都會落在 tick size（$0.01）以下——策略根本無法執行。
   *
   * 記在 G8 之後、與 G8 共用 'atrPct' 這個 code 嗎？不共用。
   * 兩者的處置動作不同：G8 是「波動太大，區間不可靠」，
   * G8b 是「波動小到不存在，這檔沒有可交易性」。
   * 混成同一格會讓「該放寬哪一關」的判讀失真——這與本檔
   * 其他缺值分流的原則一致。
   */
  if (atrPct != null && atrPct < g.minAtrPct) {
    /*
     * 訊息不要直接印 atrPct：它是四捨五入到 2 位後的欄位，
     * 退化值印出來就是「0%」或「0.00e+0%」，讀起來像缺值而不是異常。
     * 改用「近乎為零」描述 + 明確指出下限，讓人知道這是被門檻擋下，
     * 不是資料沒拿到。
     */
    const shown = atrPct >= 0.001 && atrPct < 1
      ? `${atrPct.toFixed(3)}%` : '近乎為零';
    fail('atrDegenerate',
      `ATR 佔股價比例${shown === '近乎為零' ? '近乎為零' : '僅 ' + shown}`
      + `（門檻 ${g.minAtrPct}%）—— 無波動的標的無法設定有意義的停損與區間`);
  }

  /*
   * ---- G8c 買區退化 ----
   *
   * 買區（zone）是由 ATR 推導出來的：upper / lower / stop / target
   * 都以「幾個 ATR」表示。當 ATR 退化時，買區會坍縮成一個點：
   *
   *   SSNLF: zoneLower 64.23 == zoneStop 64.23
   *          zoneUpper 65.34 == zoneTarget 65.34
   *
   * 這代表「停損價 = 買區下緣」與「目標價 = 買區上緣」，
   * 也就是**完全沒有風險緩衝**：一進場就同時觸及停損。
   * 更糟的是 rrRatio 仍算得出來（0.13），看起來像一個
   * 合法但偏低的盈虧比，於是它不會被任何既有檢查攔下。
   *
   * 為什麼這裡用「結構退化」而不是再設一個百分比門檻：
   * 門檻會隨波動環境失效，但「停損等於進場區下緣」在幾何上
   * 就是錯的——不論 ATR 是多少。用結構判斷比用數值判斷穩健。
   */
  const zl = num(row.zoneLower);
  const zu = num(row.zoneUpper);
  const zs = num(row.zoneStop);
  const zt = num(row.zoneTarget);
  if (zl != null && zu != null) {
    if (!(zu > zl)) {
      fail('zoneCollapsed', `買區上下緣未構成區間（下 ${zl} / 上 ${zu}）`);
    }
    // 停損必須嚴格低於買區下緣；相等 → 一進場就在停損位
    if (zs != null && zs >= zl) {
      fail('zoneCollapsed', `停損 ${zs} 未低於買區下緣 ${zl}，無風險緩衝`);
    }
  }
  // 目標價必須嚴格高於買區上緣；相等 → 沒有上行空間
  if (zt != null && zu != null && !(zt > zu)) {
    fail('zoneCollapsed', `目標價 ${zt} 未高於買區上緣 ${zu}，區間無延伸空間`);
  }

  /* ---- G9 Stage 2 趨勢結構 ---- */
  /*
   * ── 為什麼診斷要回傳「缺哪幾條」，而不只是一個 stage2 代碼 ──────
   *
   * 原本只 push('stage2', 一長串訊息)。於是漏斗的 byCode 只得到
   * 「370 檔因 stage2 被擋」這一個數字——它回答不了「是哪一條在擋」，
   * 而那正是決定要放寬哪一條的唯一依據。實際量測（2026-11，母體 500）：
   *   ma50AboveLong 67%、ma200Rising 58%、aboveMa150 55%、
   *   aboveMa200 53%、aboveMa50 52%、ma150AboveMa200 47%
   * 六條的分佈其實相當平均，沒有單一條支配——這與「先放寬最常見那條」
   * 的直覺相反，而沒有這個分佈之前根本看不出來。
   *
   * 所以 missingStage2 是給機器看的（進漏斗統計），reasons 仍是給人看的。
   * 兩者都留，因為「哪一關最常擋人」與「這檔為什麼被擋」是不同問題。
   *
   * 註：這裡檢查的是**六個布林**，對應 Minervini 的五條規則——
   * 他的第 1 條「價格站上 150 與 200 日均線」是一條規則，程式拆成
   * aboveMa150 / aboveMa200 兩個欄位。實測（500 檔）這兩者永遠同向，
   * 所以「六取五」與「五規則取四」的結果完全相同（都是 +43 檔），
   * 沒有實際差異。留著六個欄位是因為它們各自是可觀測的獨立事實。
   */
  let missingStage2 = null;
  if (g.requireStage2) {
    const t = row.stage2;
    if (!t) {
      fail('noStage', '缺少均線資料，無法判定趨勢階段');
    } else {
      const missing = [];
      const missingKeys = [];
      if (!t.aboveMa150) { missing.push('價格未站上 150 日均線'); missingKeys.push('aboveMa150'); }
      if (!t.aboveMa200) { missing.push('價格未站上 200 日均線'); missingKeys.push('aboveMa200'); }
      if (!t.ma150AboveMa200) { missing.push('150 日均線未高於 200 日均線'); missingKeys.push('ma150AboveMa200'); }
      if (!t.ma200Rising) { missing.push('200 日均線未上升'); missingKeys.push('ma200Rising'); }
      if (!t.ma50AboveLong) { missing.push('50 日均線未高於長均線'); missingKeys.push('ma50AboveLong'); }
      if (!t.aboveMa50) { missing.push('價格未站上 50 日均線'); missingKeys.push('aboveMa50'); }
      if (missing.length) {
        fail('stage2', `不在第二階段上升趨勢：${missing.join('、')}`);
        missingStage2 = missingKeys;
      } else {
        missingStage2 = [];
      }
    }
  }

  /*
   * missingStage2 只在「有 stage2 資料」時才有值：
   *   null → 沒評估（requireStage2 關閉，或根本缺均線資料走 noStage）
   *   []   → 六條全過
   *   ['aboveMa50', …] → 缺這幾條
   * 這個 null/[] 的分野很重要：把「沒評估」當成「全過」會讓統計失真。
   */
  return { pass: codes.length === 0, codes, reasons, missingStage2 };
}

/**
 * 五因子評分（0–100）。
 *
 * 每一項都回傳「得分／滿分／說明」，讓使用者看得出 78 分是怎麼來的，
 * 而不是只有一個無法解釋的數字。
 *
 * 缺值策略：某項缺值時該項給 0（不是給中間分）。
 * 理由：缺資料代表無法判斷，給中間分等於假裝「它還不錯」；
 * 給 0 會讓它沉下去，而沉下去是缺資料時的正確行為。
 *
 * @param {object} row 已通過 gate 的列
 * @param {object} opts { rsPct } 外部注入的相對強度百分位
 * @returns {{score:number, detail:Array<{key,label,score,max,note}>}}
 */
function score(row, opts = {}) {
  const detail = [];
  let total = 0;

  const push = (key, label, got, max, note) => {
    const s = +(got * max).toFixed(1);
    total += s;
    detail.push({ key, label, score: s, max, note });
  };

  /* ---- ① RS 相對強度 30 ---- */
  const rsPct = isFinite(opts.rsPct) ? opts.rsPct : null;
  if (rsPct == null) {
    push('rs', '相對強度', 0, WEIGHTS.rs, '無法計算（母體內缺少此檔的報酬資料）');
  } else {
    // 百分位 0–100 直接當 0–1 用。50 分位 → 0.5 → 15 分
    push('rs', '相對強度', Math.max(0, Math.min(1, rsPct / 100)), WEIGHTS.rs,
      `3 個月報酬位於母體第 ${rsPct.toFixed(1)} 百分位`);
  }

  /* ---- ② 流動性 20 ---- */
  const adtv = adtvOf(row);
  const liq = logNorm(adtv, GATE.minAdtvUsd, 1e9);
  if (liq == null) {
    push('liquidity', '流動性', 0, WEIGHTS.liquidity, '無法計算 20 日均額');
  } else {
    push('liquidity', '流動性', liq, WEIGHTS.liquidity,
      `20 日均額 $${(adtv / 1e6).toFixed(0)}M（$${(GATE.minAdtvUsd / 1e6).toFixed(0)}M→0 分，$1B→滿分）`);
  }

  /* ---- ③ 量能確認 20 ---- */
  const rvol = row.rvol;
  if (rvol == null) {
    push('volume', '量能確認', 0, WEIGHTS.volume, '無法計算 RVOL');
  } else if (rvol > 5) {
    /*
     * 超過 5 倍反而扣分。
     * 理由：極端量通常伴隨事件（財報、併購、指數調整），而事件日的
     * 走勢在次日極易反向。這不是「更好」，而是「情況不同」。
     * 從 5 倍起線性衰減到 10 倍時給 0.5，避免與「完全沒量」同分。
     */
    const decay = Math.max(0.5, 1 - (rvol - 5) / 10);
    push('volume', '量能確認', decay, WEIGHTS.volume,
      `RVOL ${rvol} 倍屬極端量，常為事件日，次日易反向`);
  } else {
    /*
     * ── 0 分懸崖的修正 ────────────────────────────────────────
     *
     * 舊寫法：`const v = norm(rvol, 1, 3);`
     *   1 倍 → 0 分，3 倍 → 滿分。
     *
     * 問題：**1 倍量是完全正常的一天**，不是壞事。實測（2026-11-30，
     * 25 檔）量能因子平均只有 0.4 / 20 分，標準差 1.38，
     * **23/25 檔（92%）拿 0 分**。這 20 分的權重實質上作廢了，
     * 只在「當天剛好有事件」時才給分，變成一個 0/20 的二極開關。
     *
     * 更嚴重的連帶效果：它讓總分**整體被壓低約 20 分**，於是
     * `MIN_SCORE = 60` 實際上是在「滿分 80」的尺度上取 60 ——
     * 這與「滿分 100 取 60」完全不是同一件事。門檻的語意被一個
     * 因子的設計缺陷綁架了。
     *
     * 新映射：0.8 倍 → 0 分，1 倍 → 約 0.16，2 倍 → 約 0.7，3 倍 → 1。
     * 用 `norm(rvol, 0.8, 3)` 讓「正常的一天」拿到合理的基礎分，
     * 同時保留「量增 = 更好」的單調性。
     *
     * ── 為什麼低於 0.8 倍仍然是 0 分 ────────────────────────────
     * 0.8 倍以下代表當天明顯縮量。縮量本身不是壞事（回檔時縮量是好的），
     * 但「量能確認」這個因子的語意是「有沒有買盤進場」，縮量就是沒有。
     * 若要獎勵縮量回檔，那應該是 entry 因子的事，不該混進這裡。
     *
     * ⚠ 這兩輪改動會讓總分**整體上移**（第一輪約 10–15 分），
     * 所以門檻必須重新校準。但**不要憑方向猜幅度**——
     * 趨勢因子換成 VCP 後是下移的，淨效果與直覺相反。
     * 實測校準的結果與過程記在 MIN_SCORE 的註解裡。
     *
     * ── 為什麼下限從 0.8 再下移到 0.5（第二輪校正）──────────
     *
     * `norm(rvol, 0.8, 3)` 修掉了「1 倍量得 0 分」，但實測
     * （2026-11-30 真實 55 檔）仍然只有 1.8 / 20 分、50/55 掛零。
     *
     * 原因不是程式，是資料：那天是**半日市**（感恩節翌日），
     * 當日量本來就只有平常的一半，rvol 中位數 0.47。
     * 但這也暴露了一個真實的校準錯誤——即使不是半日市，
     * `0.8 → 3` 這個區間意味著「2 倍量得 0.55、3 倍才滿分」，
     * 把「量能確認」定義成「必須爆量 3 倍」，那太嚴苛了：
     * 多數健康的突破發生在 1.2–1.8 倍量，而不是 3 倍。
     *
     * 新映射 `0.5 → 1.5`：
     *   · 0.5 倍以下（明顯縮量）→ 0 分（沒有買盤）
     *   · 1.0 倍（完全正常的一天）→ 0.5 → 10/20（中位分）
     *   · 1.5 倍以上 → 滿分
     * 這樣「正常」落在中位、「有量」才拿滿分，語意才對得上
     * 「量能確認」這四個字。
     *
     * ⚠ 半日市仍是無法迴避的資料問題：那天全市場量都只有一半，
     *   所以量能因子會集體偏低。這是市場事實，不是程式錯誤；
     *   但**門檻不能因此把整份名單刷成空的**（見 MIN_SCORE 的說明）。
     */
    const v = norm(rvol, 0.5, 1.5);
    push('volume', '量能確認', v == null ? 0 : v, WEIGHTS.volume,
      `當日量為前 20 日中位量的 ${rvol} 倍（0.5 倍以下→0 分，1.5 倍以上→滿分）`);
  }

  /* ---- ④ 趨勢品質 15（VCP 收窄 + 逼近新高速度） ---- */
  /*
   * ── 為什麼換掉 pctAbove52wLow / pctFrom52wHigh ────────────────
   *
   * 舊版把 15 分拆成兩半：距 52 週低點 ≥40% 給一半、距高點 ≤5% 給一半。
   * 但通過 Stage 2 的股票**幾乎必然**同時滿足這兩條：
   *   2026-11-30 實測（25 檔）：
   *     · pctAbove52wLow ≥ 40  → 23/25 命中
   *     · pctFrom52wHigh ≤ 5  → 15/25 命中
   *     · 合計平均 14.4/15、標準差 1.08、得分率 96%
   *
   * 也就是 15 分裡有 14.4 分是「通過 G9 就送」，對「哪檔更好」
   * 完全沒有區辨力。這不是指標不好，是它測的東西已經被 Gate 測過了。
   *
   * ── 換成什麼 ──────────────────────────────────────────────
   *
   * ① VCP 波動收窄（10 分）—— 回檔是否逐次變淺。
   *    這是動能策略最強的單一型態特徵（Minervini 的核心），
   *    而且它**必然會分歧**：正在收窄的股票與在 15% 外徘徊的股票，
   *    值完全不同。
   *
   * ② 逼近新高速度（5 分）—— 過去 20 天距 52 週高點的距離縮小多少。
   *    「距高點 4%」是靜態快照，無法區分「剛衝上來」與「卡住上不去」。
   *    收斂速度才測得出動能是否還在增強。
   *
   * ── 缺值處理 ──────────────────────────────────────────────
   * 兩者缺值都給 0 分並在 note 說明。理由與本檔其他因子一致：
   * 缺資料代表無從判斷，給中間分等於假裝「它還不錯」。
   *
   * ── 為什麼 VCP 的 fallback 不扣分 ─────────────────────────
   * 強勢股常常「一路走高、幾乎不回檔」，於是找不到 2 次以上回檔可比。
   * 此時 vcp.tightening 改由「最近 40 根區間緊度」推算（fallback=true）。
   * 若因為「找不到回檔」就給 0 分，等於懲罰最強的股票 ——
   * 那正是舊 entry 因子（偏好貼近均線）犯過的錯。
   */
  let trendScore = 0;
  const trendNotes = [];

  /* ① VCP 收窄：10 分 */
  const vcpT = row.vcpTightening;
  if (vcpT == null) {
    trendNotes.push('無法計算 VCP 收窄（K 線不足）');
  } else {
    trendScore += (vcpT * 10);
    if (row.vcpFallback === true) {
      trendNotes.push(`VCP 無足夠回檔可比較，改用區間緊度 ${row.vcpRangePct != null ? row.vcpRangePct + '%' : '未知'}（${(vcpT * 100).toFixed(0)}% 分）`);
    } else {
      const pairs = row.vcpPairs != null ? row.vcpPairs : 0;
      trendNotes.push(`VCP 回檔逐次收窄 ${(vcpT * 100).toFixed(0)}%（${pairs} 次比較）`);
    }
  }

  /* ② 逼近新高速度：5 分。delta > 0 代表距離縮小 */
  const conv = row.highConvPct;
  if (conv == null) {
    trendNotes.push('無法計算逼近新高速度');
  } else {
    /*
     * 映射：20 天內距高點縮小 ≥8 個百分點給滿分，0 給一半，-8 以下給 0。
     * 為什麼 0 給一半而不是 0：持平代表「沒有惡化」，不該與
     * 「正在遠離」同分。這與量能因子的修正同一個原則——
     * 中立狀態不該拿到最低分。
     */
    const s = Math.max(0, Math.min(1, (conv + 8) / 16));
    trendScore += (s * 5);
    trendNotes.push(`距 52 週高點 20 日內${conv >= 0 ? '縮小' : '擴大'} ${Math.abs(conv).toFixed(1)} 個百分點`);
  }

  push('trend', '趨勢品質', Math.min(1, trendScore / 15), WEIGHTS.trend,
    trendNotes.length ? trendNotes.join('；') : '缺少趨勢資料');

  /* ---- ⑤ 進場位置 15（修正策略混血） ---- */
  /*
   * ── 舊設計的內在矛盾 ──────────────────────────────────────
   *
   * 舊版：`norm(3 - |distMa20Atr|, 0, 3)`
   *   距 20 日均線 0 個 ATR（貼著均線）→ 滿分
   *   距 3 個 ATR（不論上下）→ 0 分
   *
   * 問題是**策略類型不一致**：
   *   · Gate 的 G9 用 Stage 2 —— 這是**突破型**的趨勢範本
   *   · 但這個因子獎勵「回檔到均線」—— 這是**回檔型**的做法
   *
   * 兩者是不同的策略，混在一起會產生一個具體後果：
   * **最強勢的股票（剛突破、離均線較遠）會被扣分。**
   * 一檔剛從 6 週整理突破的股票，離 20 日線 2–3 個 ATR 是
   * 正常且健康的，不是缺點，但在舊公式下拿 0 分。
   *
   * 這也解釋了為什麼實測中 entry 因子與後續表現的關聯很弱。
   *
   * ── 修正方向：改成分段，讓「回檔」與「突破」都能得分 ─────────
   *
   *   |dist| 0–1.5 ATR  → 0.75–1.0（貼近均線，回檔型最佳）
   *   |dist| 1.5–3 ATR  → 0.5–0.75（偏離但仍在合理範圍，突破型可接受）
   *   |dist| 3–5 ATR    → 0.2–0.5（追高，風險增加）
   *   |dist| > 5 ATR    → 0（明顯追高）
   *   跌破均線（負值）→ 額外扣分，因為那代表趨勢可能已壞
   *
   * 這樣「剛突破而離均線 2 ATR」不再被當成 0 分，
   * 而「已經噴出 6 個 ATR」仍然會被壓低 —— 這是真正想區分的東西。
   *
   * ── 為什麼負值要另外處理 ──────────────────────────────────
   * 舊版用絕對值，所以「跌破均線 2 個 ATR」與「站上均線 2 個 ATR」
   * 同分。但前者是趨勢轉壞，後者是強勢突破 —— 兩者不該同分。
   */
  const distMa20Atr = row.distMa20Atr;
  if (distMa20Atr == null) {
    push('entry', '進場位置', 0, WEIGHTS.entry, '缺少均線資料');
  } else {
    const d = distMa20Atr;
    let s5;
    if (d < 0) {
      /* 跌破 20 日均線：離得越遠越糟。0 ～ -3 ATR 給 0.3 → 0 */
      s5 = Math.max(0, Math.min(0.3, 0.3 * (1 + d / 3)));
    } else if (d <= 1.5) {
      s5 = 0.75 + (1.5 - d) / 1.5 * 0.25;
    } else if (d <= 3) {
      s5 = 0.5 + (3 - d) / 1.5 * 0.25;
    } else if (d <= 5) {
      s5 = 0.2 + (5 - d) / 2 * 0.3;
    } else {
      s5 = 0;
    }
    const zone = d < 0 ? '跌破均線' : d <= 1.5 ? '貼近均線（回檔型進場）'
      : d <= 3 ? '偏離均線但在合理範圍（突破型可接受）' : d <= 5 ? '明顯偏離，追高風險' : '遠離均線，不宜追價';
    push('entry', '進場位置', s5, WEIGHTS.entry,
      `距 20 日均線 ${d.toFixed(2)} ATR — ${zone}`);
  }

  return { score: +total.toFixed(1), detail };
}

/**
 * 依帳戶風險回推部位大小（純函式）。
 *
 * ── 為什麼需要這個函式 ────────────────────────────────────
 *
 * 系統原本有停損（zoneStop），但**沒有「買多少」**。
 * 同樣是 7% 停損，買 10% 部位與買 50% 部位，帳戶風險差 5 倍。
 * 這是風險控制裡最容易做、原本卻完全空白的一塊。
 *
 * ── ⚠ riskPct 的語意必須說清楚 ────────────────────────────
 *
 * `riskPct` 是「**帳戶最大虧損百分比**」，不是「部位佔帳戶的百分比」。
 * 這兩個讀法在單一案例上都會算出「看起來合理」的數字，但差 7 倍：
 *
 *   正確讀法（帳戶風險 1%）：
 *     equity = $100,000、entry = $100、stop = $93
 *     riskPerShare = $7
 *     riskBudget   = $100,000 × 1% = $1,000
 *     shares       = ⌊1,000 ÷ 7⌋ = 142 股
 *     部位金額     = 142 × $100 = $14,200（14.2% 帳戶）
 *     實際風險     = 142 × $7 = $994 ≈ 1% 帳戶  ✓
 *
 *   錯誤讀法（部位 1% 帳戶）：
 *     positionValue = $1,000 → shares = 10 股
 *     實際風險 = 10 × $7 = $70 = 0.07% 帳戶（風險太小，資金效率極差）
 *
 *   另一種錯誤（把 riskPct 當部位 %，但用 100% 部位）：
 *     shares = 1,000 股 → 部位 $100,000、風險 $7,000 = 7% 帳戶（放大 7 倍）
 *
 * 所以這個函式一定要有測試釘住，因為三種寫法在畫面上都「看起來合理」。
 *
 * @param {{equity:number, riskPct:number, entry:number, stop:number,
 *          maxPositionPct?:number}} p
 * @returns {null|{shares:number, riskPerShare:number, riskBudget:number,
 *                 positionValue:number, positionPct:number,
 *                 actualRisk:number, actualRiskPct:number, capped:boolean}}
 */
function positionSize(p) {
  const o = p || {};
  const num = (v) => (Number.isFinite(v) ? v : null);

  const equity = num(o.equity);
  const entry = num(o.entry);
  const stop = num(o.stop);
  const riskPct = num(o.riskPct);

  if (equity == null || entry == null || stop == null || riskPct == null) return null;
  if (equity <= 0 || entry <= 0 || riskPct <= 0) return null;

  const riskPerShare = entry - stop;
  /*
   * 停損必須嚴格低於進場價。等於或高於都代表這個交易沒有定義風險，
   * 算出來的股數會是 0 或負數——那不是「部位很小」，是「參數錯了」。
   */
  if (!(riskPerShare > 0)) return null;

  const riskBudget = equity * (riskPct / 100);
  let shares = Math.floor(riskBudget / riskPerShare);
  let capped = false;

  /*
   * 部位上限（預設 25% 帳戶）。
   *
   * 為什麼需要：停損很窄的股票（例如 1 ATR = 0.5%）會算出
   * 極大的股數——$1,000 風險 ÷ $0.5 = 2,000 股，若股價 $100
   * 就是 $200,000 部位，超過帳戶總額。那不是「風險控制得很好」，
   * 是「用了槓桿而不自知」。
   */
  const maxPct = num(o.maxPositionPct) != null ? num(o.maxPositionPct) : 25;
  const maxValue = equity * (maxPct / 100);
  if (shares * entry > maxValue) {
    shares = Math.floor(maxValue / entry);
    capped = true;
  }

  if (shares <= 0) {
    return {
      shares: 0, riskPerShare: +riskPerShare.toFixed(2), riskBudget: +riskBudget.toFixed(2),
      positionValue: 0, positionPct: 0, actualRisk: 0, actualRiskPct: 0, capped,
      note: '風險預算不足以買進 1 股（停損距離相對帳戶規模過大）',
    };
  }

  const positionValue = shares * entry;
  const actualRisk = shares * riskPerShare;

  return {
    shares,
    riskPerShare: +riskPerShare.toFixed(2),
    riskBudget: +riskBudget.toFixed(2),
    positionValue: +positionValue.toFixed(2),
    positionPct: +((positionValue / equity) * 100).toFixed(1),
    actualRisk: +actualRisk.toFixed(2),
    actualRiskPct: +((actualRisk / equity) * 100).toFixed(2),
    capped,
    note: capped
      ? `部位已受 ${maxPct}% 上限壓縮；實際風險 ${((actualRisk / equity) * 100).toFixed(2)}% 低於預算 ${riskPct}%`
      : `實際風險 ${((actualRisk / equity) * 100).toFixed(2)}%，符合 ${riskPct}% 預算`,
  };
}

/**
 * 出場規則（純函式）。
 *
 * ── 為什麼需要 ────────────────────────────────────────────
 *
 * 報酬 = 進場 × 出場，而原本的系統只處理進場。
 * `zoneStop` 有定義，但那是「停損」不是「出場」——
 * 停損決定**最大虧損**，不決定**賺多少**。
 * 沒有移動停利、沒有分批、沒有「跌破均線出場」，
 * 等於把報酬的上半部交給運氣。
 *
 * ── 三條規則 ──────────────────────────────────────────────
 *
 * ① 移動停利到保本：獲利達 1R（= 進場時承受的風險）後，停損上移到成本價。
 *    這是最基本的一條，效果是「把贏的單變成不會輸的單」。
 *
 * ② 跌破 20 日均線出場：收盤 < MA20 且量放大 → 出。
 *    量放大是必要條件，因為無量跌破常常是洗盤。
 *
 * ③ 目標分批：達 +20% 出一半，剩餘用移動停利。
 *    這是 CANSLIM 的做法，作用是把「紙上富貴」變成實際獲利。
 *
 * @param {{entry:number, stop:number, target:number, ma20:number|null}} p
 * @returns {null|Array<{key,label,trigger,action,note}>}
 */
function exitPlan(p) {
  const o = p || {};
  const num = (v) => (Number.isFinite(v) ? v : null);

  const entry = num(o.entry);
  const stop = num(o.stop);
  if (entry == null || stop == null || !(entry > stop)) return null;

  const risk = entry - stop;
  const oneR = entry + risk;          // 1R 目標價
  const twoR = entry + risk * 2;
  const ma20 = num(o.ma20);
  const target = num(o.target);

  const rules = [];

  rules.push({
    key: 'breakeven',
    label: '移動停利到保本',
    trigger: `收盤價 ≥ ${oneR.toFixed(2)}（+1R）`,
    action: `停損上移至成本價 ${entry.toFixed(2)}`,
    note: '把已獲利的單變成不會虧損的單；此後最大風險為 0',
  });

  rules.push({
    key: 'ma20',
    label: '跌破 20 日均線出場',
    trigger: ma20 != null ? `收盤 < ${ma20.toFixed(2)}（MA20）且量 > 20 日均量` : '收盤跌破 20 日均線且量放大',
    action: '全數出場',
    note: '量放大是必要條件——無量跌破常是洗盤，不是趨勢結束',
  });

  /* 目標分批：只有當目標價真的高於 2R 才有意義 */
  const half = Math.max(twoR, target != null ? target : 0);
  if (half > entry) {
    rules.push({
      key: 'scaleout',
      label: '目標分批出場',
      trigger: `收盤價達 ${half.toFixed(2)}（${(((half - entry) / entry) * 100).toFixed(1)}%）`,
      action: '先出一半，剩餘部位改用移動停利',
      note: '避免「看對但沒賺到」；剩下的部位讓趨勢自己決定能走多遠',
    });
  }

  return rules;
}

/**
 * 依市場狀態給出的風險倍率建議（不改變通過名單）。
 *
 * ── 為什麼是「建議」而不是「門檻」 ─────────────────────────
 *
 * 這個決定在上一輪已經做過，理由仍然成立：把 regime 當硬門檻
 * 會讓「今天沒有資料」與「市場不好」混成同一件事，
 * 而且 regime 本身只用了價格與均線，是一個簡化模型，
 * 不該讓它否決 500 檔的篩選結果。
 *
 * 但「只標註、不行動」也少了價值。折衷做法是給一個**建議倍率**：
 * 使用者仍看到完整名單，但知道在當前環境下該用多少倉位。
 *
 * ── 倍率的依據（對應 2026-11 貼文的邏輯）───────��────────────
 *
 * 該貼文判斷 S&P 的順序是「由上而下」：
 *   · 200 日均線是**反轉分界**——沒站上就還不算反轉
 *   · 28 日均線是**短線力道的測試位**——反彈到這裡容易失敗
 *   · 突破需要**追價買盤**（量能確認）
 *
 * 這與本系統的四種狀態可以對應：
 *   bull     ：站上 200 日線且上揚  → 正常部位（1.0）
 *   caution  ：站上但均線走平下彎    → 減半（0.5）
 *   recovery ：跌破但已回升          → 減半（0.5），等站穩再說
 *   bear     ：跌破且下彎            → 只觀察（0）
 *   unknown  ：無法判定              → 不調整（1.0），不因缺資料懲罰
 *
 * ⚠ unknown 給 1.0 而不是 0：缺資料是我們的問題，不是市場的問題。
 *   給 0 等於讓一次上游失敗變成「今天不要做」的建議，那太荒謬。
 *
 * @param {{key:string,label:string}} regime
 * @returns {{multiplier:number, riskPct:number, label:string, reason:string}}
 */
function regimeAdvice(regime, baseRiskPct = 1) {
  const base = Number.isFinite(baseRiskPct) && baseRiskPct > 0 ? baseRiskPct : 1;
  const key = regime && regime.key ? regime.key : 'unknown';

  const MAP = {
    bull: { m: 1, label: '正常部位', reason: '指數在長期均線之上且均線上揚，突破成功率高' },
    caution: { m: 0.5, label: '減半部位', reason: '指數雖在均線之上，但均線走平或下彎，突破容易失敗' },
    recovery: { m: 0.5, label: '減半部位', reason: '指數跌破長期均線但已回升，趨勢尚未確認，宜小倉試單' },
    bear: { m: 0, label: '只觀察', reason: '指數在長期均線之下且均線下彎，逆勢選股風險高' },
    unknown: { m: 1, label: '不調整', reason: '缺少指數資料，不因資料缺失而改變建議倉位' },
  };

  const hit = MAP[key] || MAP.unknown;
  return {
    multiplier: hit.m,
    riskPct: +(base * hit.m).toFixed(2),
    label: hit.label,
    reason: hit.reason,
    regimeKey: key,
  };
}

/**
 * 版塊去重（後置）。
 *
 * 這取代了「先用版塊篩母體」的做法，是本次重構的核心改變之一。
 *
 * 差別：
 *   · 舊：先選 2 個版塊 → 母體剩 92 檔 → 再挑 2 檔（資訊損失 82%）
 *   · 新：全部 500 檔評分 → 排序 → 若前 2 名同版塊則順延（資訊損失 0）
 *
 * 保留的是板塊輪動真正想要的東西（不要同一個風險押兩次），
 * 去掉的是它脆弱的資料依賴（爬取 ETF 成分股）。
 *
 * @param {Array} sorted 已按分數排序的列
 * @param {number} topN  要取幾檔
 * @returns {{picked:Array, skipped:Array, conflict:boolean, note:string|null}}
 */
function diversifyBySector(sorted, topN = 2) {
  const list = Array.isArray(sorted) ? sorted : [];
  const n = Math.max(1, Math.floor(Number(topN) || 1));
  const picked = [];
  const skipped = [];
  const usedSectors = new Set();
  let conflict = false;

  /*
   * 先收集「不同版塊的最高分者」，再按分數排序取前 n。
   *
   * 為什麼要多這一步而不是直接順序掃描取前 n：
   *   順序掃描會讓「第二個版塊的第一名」被排除——例如
   *   [A(XLK,90), B(XLK,88), C(XLV,85)]，順序掃描會取 A 後跳過 B，
   *   但此時 picked 已滿 2（A、C），結果正確。
   *   反例是 [A(XLK,90), B(XLK,88), C(XLV,70)]，取 A、C 也正確。
   *   真正的問題在於：若 n=1，順序掃描與取最高分是同一個結果。
   *   這裡保留順序掃描，因為 sorted 已經是分數降冪，
   *   「第一個遇到的該版塊成員」必然是該版塊的最高分者——
   *   這個性質讓順序掃描與「先取各版塊最高分再排序」等價，
   *   但少一次排序，也少一個出錯的地方。
   */

  for (const row of list) {
    const sec = row.sector ? String(row.sector).toUpperCase() : null;

    // 沒有版塊標籤的列不參與去重（無從判斷是否重複），但要留下來而不是丟掉
    if (!sec) {
      if (picked.length < n) picked.push(row);
      continue;
    }

    if (usedSectors.has(sec)) {
      /*
       * 已收滿 n 檔時仍要記錄「這檔是因為版塊重複而被跳過」，
       * 但 conflict 的語意是「去重規則真的作用了」——
       * 只有當它影響到最終名單時才算。
       *
       * 這裡刻意把兩種情況分開：
       *   · 名單未滿 → 這檔是因為同版塊被跳過（影響結果）→ conflict = true
       *   · 名單已滿 → 這檔本來就不會入選（與去重無關）→ 只記錄不設 conflict
       * 混在一起會讓報表說「已去重」但實際上名單本來就滿了，
       * 使用者會誤以為去重改變了什麼。
       */
      if (picked.length < n) {
        conflict = true;
        skipped.push({ symbol: row.symbol, sector: sec, score: row.aiScore, reason: 'sector-duplicate' });
      }
      continue;
    }

    if (picked.length >= n) {
      // 名單已滿，該版塊還未被使用——不需要記錄
      continue;
    }

    usedSectors.add(sec);
    picked.push(row);
  }

  let note = null;
  if (conflict) {
    const names = [...usedSectors].join('、');
    note = `已按版塊去重：${skipped.map((s) => `${s.symbol}（同屬 ${s.sector}）`).join('、')} 順延，`
      + `最終涵蓋 ${names}`;
  }

  return { picked, skipped, conflict, note };
}

module.exports = {
  GATE,
  WEIGHTS,
  MIN_SCORE,
  norm,
  logNorm,
  adtvOf,
  gate,
  score,
  positionSize,
  exitPlan,
  regimeAdvice,
  diversifyBySector,
  relativeStrength: rs,
};
