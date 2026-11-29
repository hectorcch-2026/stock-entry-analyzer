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

/** 可推介的最低總分。低於此寧可當天只推 1 檔或 0 檔 */
const MIN_SCORE = 60;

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
    // 1.0 倍 → 0 分；3.0 倍 → 滿分
    const v = norm(rvol, 1, 3);
    push('volume', '量能確認', v == null ? 0 : v, WEIGHTS.volume,
      `當日量為前 20 日中位量的 ${rvol} 倍（1 倍→0 分，3 倍→滿分）`);
  }

  /* ---- ④ 趨勢品質 15（第 6–8 條） ---- */
  const t = row.stage2 || {};
  let trendScore = 0;
  const trendNotes = [];
  // 距 52 週低點 ≥30%（40% 給滿分）
  if (isFinite(t.pctAbove52wLow)) {
    const s1 = norm(t.pctAbove52wLow, 30, 40);
    trendScore += (s1 == null ? 0 : s1) * 0.5;
    trendNotes.push(`距 52 週低點 ${t.pctAbove52wLow.toFixed(0)}%`);
  }
  // 距 52 週高點 ≤25%（5% 以內給滿分）
  if (isFinite(t.pctFrom52wHigh)) {
    const s2 = norm(25 - t.pctFrom52wHigh, 0, 20);
    trendScore += (s2 == null ? 0 : s2) * 0.5;
    trendNotes.push(`距 52 週高點 ${t.pctFrom52wHigh.toFixed(0)}%`);
  }
  push('trend', '趨勢品質', Math.min(1, trendScore), WEIGHTS.trend,
    trendNotes.length ? trendNotes.join('、') : '缺少 52 週區間資料');

  /* ---- ⑤ 進場位置 15 ---- */
  /*
   * 距 20 日均線的 ATR 倍數：越接近（絕對值越小）越高分。
   * 為什麼用絕對值：太遠代表追高（風險大），太負代表已跌破（趨勢可能壞了）。
   * 理想是「貼著均線」——那是有支撐又有趨勢的位置。
   */
  const distMa20Atr = row.distMa20Atr;
  if (distMa20Atr == null) {
    push('entry', '進場位置', 0, WEIGHTS.entry, '缺少均線資料');
  } else {
    const abs = Math.abs(distMa20Atr);
    const s5 = norm(3 - abs, 0, 3);
    push('entry', '進場位置', s5 == null ? 0 : s5, WEIGHTS.entry,
      `距 20 日均線 ${distMa20Atr.toFixed(2)} ATR（越貼近均線越高分）`);
  }

  return { score: +total.toFixed(1), detail };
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
  diversifyBySector,
  relativeStrength: rs,
};
