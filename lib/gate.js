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
   *
   * ⚠ 這個門檻的單位是**美元**。比較前必須先用 fxRates 把原幣金額折算，
   *   否則港幣會高估 7.8 倍、人民幣 7.2 倍。詳見 gate() 內 fxRate 的說明。
   */
  minAdtvUsd: 50e6,

  /*
   * G6（minAvgVol: 1,000,000 股）已於 2026-12 移除。
   *
   * 為什麼不是放寬而是移除：股數門檻與價格成反比，等於假設所有股票
   * 價格相同。實測 AXON（89 萬股 × $497 = $444M）與 RHM.DE
   * （53 萬股 × $1007 = $534M）的均額都是 G5 門檻的 9～10 倍，
   * 卻因為股數不到 100 萬而被剔除。
   *
   * G5 已經完整覆蓋流動性；若擔心極低價股，G4 的 $5 下限也已處理。
   * 保留一個口徑錯誤的門檻，比沒有這個門檻更危險——它會讓
   * 「為什麼這檔被排除」的漏斗統計指向一個不該存在的理由。
   */

  /**
   * G7 20 日平均振幅下限（%）。
   *
   * ── 理由已於 2026-12 改寫（門檻值不變）────────────────────
   *
   * 舊理由：「低於此值，扣成本後沒有交易價值。」
   * **這條被資料否定了。** 實測（490 檔 × 3 年）低振幅組（ADR < 1.5%）
   * 的 f60 價差平均是 **2.88%**——要 2.88% 的來回成本才會損益兩平，
   * 而一般美股的來回成本約 0.05–0.2%，差了 14–57 倍。
   * 也就是低振幅股**不會虧錢**，只是賺得比較少。
   *
   * 真正讓這個門檻有效的理由是**相對報酬**，而且單調且強烈：
   *   ADR < 1.0%：f60 平均 2.4%｜1.0–1.5%：3.2%｜1.5–2.0%：3.4%
   *   2.0–2.5%：4.0%｜2.5–3.5%：5.6%｜3.5–5%：9.2%｜≥5%：13.0%
   * 門檻掃描也完全單調（2.5% 門檻 f60 平均 7.13%、5.0% 門檻 24.33%）。
   *
   * 所以：**擋掉低振幅股票是對的，但理由不是「不敷成本」。**
   *
   * ⚠ 不要依 ADTV 對這個門檻分級。
   *   原建議「高 ADTV 的大型股振幅低，該放寬到 1.2%」的前提是錯的——
   *   實測 ADTV 與 ADR 是**正相關**（ADTV < $50M 組平均 ADR 2.33%，
   *   ≥ $5B 組 3.17%）。因為 ADTV 高的那群包含 NVDA（3.26%）、
   *   SMCI（8.05%）、MRNA（9.72%）；而真正的低振幅股是 MSFT（1.77%）、
   *   AAPL（1.96%）這類**低波動的大型股**。
   *   TSM（1.73%）、2330.TW（0.93%）被誤擋是 **ADR 特殊性**
   *   （母國與美國交易時段不重疊 + 套利機制抑制日內波動），
   *   不是「大型股通性」。要處理它需要 ADR 標記，不能用 ADTV 代理——
   *   用代理會同時放行 KO、PG 這類低振幅非 ADR 股票，而那批報酬確實更差。
   */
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

  /**
   * G9b Stage 2 白名單：明確列出「不參與淘汰」的條件 key。
   *
   * ── 為什麼是白名單而不是「允許缺 N 條」的數字參數 ──────────────
   * 詳見 gate() 內 G9 的註解。簡言之：數字參數假設六條可互相替代，
   * 但它們的資訊量不同；且它很容易被隨手從 0 調到 2 再到 3，而每一次
   * 調動都不需要說明「放寬了哪一條」。白名單讓放寬這件事**看得見**。
   *
   * 預設空陣列 = 六條全必要 = 現行行為一字不改。
   * 這是刻意的：機制先落地，預設值不動，要不要放寬是獨立的一次決策。
   *
   * 合法值：'aboveMa150' | 'aboveMa200' | 'ma150AboveMa200'
   *         | 'ma200Rising' | 'ma50AboveLong' | 'aboveMa50'
   * 非法值會被忽略（不拋錯），因為這是設定檔可能被手改的欄位。
   *
   * ⚠ 邏輯前提：aboveMa150 / aboveMa200 兩條**不可能單獨缺席**
   * （若不成立則 p<m200；而 ma150AboveMa200 成立要求 m150≥m200、
   * aboveMa150 成立要求 p≥m150 ⇒ p≥m200，矛盾）。實測 18.7 萬樣本中
   * 「僅缺 aboveMa150」與「僅缺 aboveMa200」的樣本數皆為 0。
   * 所以把這兩條放進白名單在效果上等於「什麼都沒做」——若真的想放寬
   * 趨勢結構，該動的是 ma50AboveLong，不是這兩條。
   */
  stage2Ignore: [],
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
 *
 * ── entry 從 15 降到 5、trend 從 15 升到 25（2026-12 修正）────
 *
 * 這不是憑感覺調的，是回測結果逼出來的。用 490 檔 × 3 年、73,990 個
 * 觀測點（逐日取樣則 369,950）計算 entry 分數與 f60（60 日前向報酬）的關係：
 *
 *   ① 相關係數是 **負的**（−0.0264）。不是「無效」，是**反向**。
 *   ② 分組看更清楚：entry 拿 0 分的那組 f60 平均 11.52%，
 *      拿 0.75–1.0 分的那組只有 6.13%。差了一倍，方向相反。
 *   ③ 逐年一致（2024 / 2025 / 2026 都是低分組較高），不是單一年度的雜訊。
 *   ④ 以標的為叢集重抽 2,000 次（集群自助法）：
 *      「高分組 − 低分組」= −1.69pp，95% 區間 [−2.99, −0.22]，不跨 0。
 *
 * 為什麼會反向（機制）：G9 已經要求六條多頭排列全部成立，
 * 在這個前提下「離 20 日均線遠」通常代表**剛突破**，動能正在延續；
 * 而「貼著均線」才是動能耗盡、進入整理的狀態。
 * 現行公式假設「離均線遠 = 追高 = 危險」，那個假設在通過 G9 的母體裡不成立。
 *
 * 為什麼不直接反向或歸零：
 *   · 反向映射會在極端行情（≥8 ATR）給滿分，而那是最容易劇烈回檔的位置。
 *     實測 ≥8 ATR 只有 2 個觀測點，不足以支撐任何方向的結論。
 *   · 歸零會讓總分上限從 100 變成 85，MIN_SCORE 的校準前提一併失效。
 *   留 5 分是刻意的：保留「避免極端追高」的保護，同時拿掉 10 分的負貢獻。
 *   這是可逆的小步改動——若日後補到 ≥8 ATR 的足夠樣本，再決定要不要真的反向。
 *
 * 多出的 10 分給 trend 而不是別的因子：
 *   trend（VCP 收窄 + 逼近新高速度）是本次唯一「必然會分歧」的因子
 *   （舊的 52 週區間欄位實測得分率 96%，已於 2026-11 換掉）。
 *   把權重給一個會分歧的因子，排序解析度才會提高。
 */
const WEIGHTS = {
  rs: 30,
  liquidity: 20,
  volume: 20,
  trend: 25,
  entry: 5,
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
 *
 * ── 2026-12 改權重後的重校準（entry 15→5、trend 15→25）───────
 *
 * 改權重一定會移動分數分佈，所以必須重校，不能假設「差不多」。
 * 這次用**線上真實資料**重算（`/api/screen?minScore=0&limit=200`，
 * 取回通過 Gate 的 54 檔，用新舊兩套權重各算一次）：
 *
 *   舊（entry15 / trend15）：min 52.8｜p25 65.8｜p50 72.6｜p75 78.6｜max 88.7｜平均 71.10
 *   新（entry 5 / trend25）：min 51.0｜p25 60.8｜p50 68.8｜p75 75.9｜max 85.6｜平均 68.12
 *   平均位移 **−2.98 分**（方向符合預期：entry 是負貢獻因子，降權後
 *   低 entry 分的股票分數上升、高 entry 分的下降，淨效果略微下移）。
 *
 * 但**通過檔數幾乎不變**：52 分在舊分佈的落點是 0%（最低 52.8），
 * 在新分佈是 1.9%（最低 51.0）——54 檔只少 1 檔。
 * 所以門檻維持 52，不調整。
 *
 * ⚠ 這個「幾乎不砍人」的結果本身是一個值得注意的訊號：
 *   現行 52 分是在**舊 RS 算法**（分母 = 通過 Gate 的 41 檔）下校準的；
 *   方案 A 把分母改成「已分析的 500 檔」後，全體 RS 百分位平均上移 20.4，
 *   分數隨之上移，於是 52 分變成一個幾乎不生效的門檻。
 *   真正的篩選實際上發生在 Gate，MIN_SCORE 目前只扮演「擋掉極端值」的角色。
 *   這是既有狀態，不是本次改權重造成的，但**下次調整門檻時必須考慮它**。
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
 * 解析這個列物件的匯率（每美元可換多少原幣）。
 *
 * 回傳 `undefined` 代表「呼叫端沒有提供匯率表」——此時退回舊行為（假設 1:1）。
 * 回傳 `null` 代表「提供了表，但這個幣別解析失敗」——呼叫端應 fail-closed。
 *
 * 為什麼要區分這兩者：
 *   沒有匯率表的情境是**舊呼叫端與單元測試**。它們的列物件本來就以美元計價，
 *   假設 1:1 是正確的，不該因為新功能而全部開始失敗。
 *   有匯率表但缺這個幣別，才是真正該擋的情況。
 */
function rateFor(row, fxRates) {
  if (!fxRates) return undefined;
  const cur = String(row.currency || 'USD').toUpperCase();
  if (cur === 'USD') return 1;
  const r = fxRates[cur];
  if (r == null) return null;
  const n = Number(r);
  return Number.isFinite(n) && n > 0 ? n : null;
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

  /*
   * 匯率：G4 與 G5 都是美元門檻，但列上的 price 與 avgVol×price 是原幣。
   * rate = 每美元可換多少原幣（HKD ≈ 7.8、CNY ≈ 7.2、USD = 1）。
   */
  const fxRate = rateFor(row, g.fxRates);
  const fxMissing = fxRate === null;

  /* ---- G4 價格 ---- */
  const price = num(row.price);
  if (price == null) {
    fail('noPrice', '缺少價格');
  } else if (fxMissing) {
    /*
     * 匯率取不到時不判價格：這一檔會被 G5 的 noFx 擋掉，
     * 在這裡再多記一筆只是噪音（與 G6/G7 缺值只記最上游那一關的原則一致）。
     */
  } else {
    /* 未提供匯率表時 fxRate 為 undefined，乘 1 即舊行為 */
    const priceUsd = fxRate === undefined ? price : price / fxRate;
    if (priceUsd < g.minPrice) {
      const native = fxRate === undefined || fxRate === 1
        ? ''
        : `（${price} ${String(row.currency || '').toUpperCase()} ≈ $${priceUsd.toFixed(2)}）`;
      fail('price', `價格 $${priceUsd.toFixed(2)} 低於 $${g.minPrice}${native}`);
    }
  }

  /* ---- G5 均額 ---- */
  const adtvLocal = adtvOf(row);
  let adtv = null;
  if (adtvLocal != null) {
    if (fxRate === undefined) adtv = adtvLocal;
    else if (fxRate === null) adtv = null;
    else adtv = adtvLocal / fxRate;
  }
  if (fxMissing && adtvLocal != null) {
    /*
     * 有量有價、但幣別無法折算 → 這才是真正的根因，必須單獨記一筆。
     * 不記的話它會落到 noAdtv（「缺均量」），而均量其實有值。
     */
    fail('noFx', `無法取得 ${String(row.currency || '').toUpperCase()} 對美元匯率，無法換算 20 日均額`);
  } else if (adtv == null) {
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
    const native = fxRate === undefined || fxRate === 1
      ? ''
      : `（原幣 ${(adtvLocal / 1e6).toFixed(0)}M ${String(row.currency || '').toUpperCase()}）`;
    fail('adtv', `20 日均額 $${(adtv / 1e6).toFixed(1)}M 低於 $${(g.minAdtvUsd / 1e6).toFixed(0)}M${native}`);
  }

  /* ---- G6（20 日均量 100 萬股）已於 2026-12 移除 ----
   *
   * 為什麼移除：G5 的「20 日均額 ≥ $50M」已經完整覆蓋流動性，
   * 而 G6 是**股數**門檻，與價格成反比——它系統性懲罰高價股。
   * 實測被它誤擋的標的：
   *   AXON   89 萬股 × $497  = $444M 均額（G5 的 8.9 倍）
   *   RHM.DE 53 萬股 × $1007 = $534M 均額（G5 的 10.7 倍）
   * 兩者都遠超 $50M，卻因為「股數不到 100 萬」被剔除。
   *
   * 更關鍵的是：這個門檻與幣別無關地錯。同樣 100 萬股，
   * 在 $5 的股票上是 $5M 均額（該擋），在 $1000 的股票上是 $1B（不該擋）。
   * 用股數當流動性代理，等於假設所有股票價格相同。
   *
   * 若擔心極低價股，G4 的 $5 下限已經處理；不需要第二道。
   */

  /* ---- G7 振幅 ---- */
  const avgVol = num(row.avgVol);
  const adrPct = num(row.adrPct);
  if (adrPct == null) {
    /*
     * adrPct 缺值時，只有「不是因為沒量而被淘汰」才記 noAdr。
     * 理由同 G6：缺量時 noAdtv 已是根因，再記一筆 noAdr 只是雜訊。
     * 但若量有、振幅沒有（資料源只缺這一欄），那 noAdr 就是真正的根因。
     */
    if (avgVol != null) fail('noAdr', '無法計算 20 日平均振幅');
  } else if (adrPct < g.minAdrPct) {
    /* 訊息措辭與 GATE.minAdrPct 的註解一致：理由是報酬偏低，不是不敷成本 */
    fail('adr', `20 日平均振幅 ${adrPct}% 低於 ${g.minAdrPct}%（振幅越低，後續報酬越差）`);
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
   *
   * ── 為什麼沒有 `stage2AllowMissing` 這個參數（2026-12 決策）──────
   *
   * 這個參數從未存在於正式程式碼，只存在於回測腳本裡。原本評估過
   * 「允許缺 N 條」的放寬方式，回測結論是**不採用**，理由有兩個：
   *
   * ① 放寬本身在報酬上沒有代價，所以「風險」不是拒絕的理由。
   *    490 檔 × 3 年實測，allowMissing=2 的 f60 平均 6.74%、現行嚴格
   *    6.80%（差 −0.06pp，集群自助法 [−1.18, 0.71] 不顯著），
   *    左尾（f60 < −20%）反而從 10.6% 降到 9.8%。
   *    原文件「放寬會變差」的說法在完整母體上不成立。
   *
   * ② 真正該拒絕的是**表達方式**，不是放寬這件事。
   *    「允許缺 2 條」假設六條可以互相替代，但它們的資訊量不同——
   *    缺 ma200Rising 與缺 ma50AboveLong 是完全不同的事。
   *    計數式的參數還有一個實務缺點：它很容易被隨手從 0 調到 2 再到 3，
   *    而每一次調動都不需要說明「放寬了哪一條」。
   *
   * 所以：維持六條全必要。若日後真的要放寬，應該寫成明確的白名單
   * （例如只忽略 ma50AboveLong），讓「放寬了什麼」在程式碼裡看得見，
   * 而不是加一個數字參數。回測顯示「只留 aboveMa200」與 allowMissing=2
   * 的效果幾乎相同（通過率 18.8% vs 20.6%），但前者可以解釋。
   */
  let missingStage2 = null;
  /*
   * stage2Ignored：缺了、但被白名單放行的條件。
   *
   * 為什麼要獨立一欄，而不是塞進 missingStage2：
   *   missingStage2 的語意是「這幾條把你擋下來了」，下游漏斗統計直接
   *   拿它做「哪一條最常擋人」的分佈。若把「被放行」的條件也混進去，
   *   那個分佈就會把已通過的列算成障礙，統計立刻失真。
   *   所以：missingStage2 = 實際造成淘汰的，stage2Ignored = 宣告放行的。
   *
   * 預設 stage2Ignore 為空 ⇒ 這一欄恆為 []，且 missingStage2 與舊版
   * 完全相同 ⇒ 預設行為零變動。
   */
  let stage2Ignored = null;
  if (g.requireStage2) {
    const t = row.stage2;
    if (!t) {
      fail('noStage', '缺少均線資料，無法判定趨勢階段');
    } else {
      const ignore = new Set(Array.isArray(g.stage2Ignore) ? g.stage2Ignore : []);
      const missing = [];
      const missingKeys = [];
      const ignored = [];
      const chk = (ok, label, key) => {
        if (ok) return;
        if (ignore.has(key)) { ignored.push(key); return; }
        missing.push(label);
        missingKeys.push(key);
      };
      chk(t.aboveMa150, '價格未站上 150 日均線', 'aboveMa150');
      chk(t.aboveMa200, '價格未站上 200 日均線', 'aboveMa200');
      chk(t.ma150AboveMa200, '150 日均線未高於 200 日均線', 'ma150AboveMa200');
      chk(t.ma200Rising, '200 日均線未上升', 'ma200Rising');
      chk(t.ma50AboveLong, '50 日均線未高於長均線', 'ma50AboveLong');
      chk(t.aboveMa50, '價格未站上 50 日均線', 'aboveMa50');
      stage2Ignored = ignored;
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
   *   []   → 沒有任何條件造成淘汰
   *   ['aboveMa50', …] → 缺這幾條
   * 這個 null/[] 的分野很重要：把「沒評估」當成「全過」會讓統計失真。
   *
   * stage2Ignored 同理為 null/[] 分野，[] 表示「沒有條件被放行」。
   */
  return { pass: codes.length === 0, codes, reasons, missingStage2, stage2Ignored };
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

  /* ---- ② 流動性 20 ----
   *
   * 這裡同樣必須用美元金額。`$50M→0 分、$1B→滿分` 是美元標尺，
   * 直接餵原幣金額會讓港幣標的的流動性分數虛高約 7.8 倍——
   * 症狀是「港股在流動性這項幾乎都拿滿分」，看起來像港股比較好交易。
   *
   * opts.fxRates 由 screener 傳入（見 screen() 的說明）。
   * 未提供時退回 1:1，讓舊呼叫端與單元測試行為不變。
   */
  const adtvLocal = adtvOf(row);
  const fxRate = rateFor(row, opts.fxRates);
  const adtv = adtvLocal == null || fxRate === null
    ? null
    : (fxRate === undefined ? adtvLocal : adtvLocal / fxRate);
  const liq = logNorm(adtv, GATE.minAdtvUsd, 1e9);
  if (liq == null) {
    push('liquidity', '流動性', 0, WEIGHTS.liquidity,
      fxRate === null
        ? `無法取得 ${String(row.currency || '').toUpperCase()} 匯率，無法換算 20 日均額`
        : '無法計算 20 日均額');
  } else {
    const native = fxRate === undefined || fxRate === 1
      ? ''
      : `，原幣 ${(adtvLocal / 1e6).toFixed(0)}M ${String(row.currency || '').toUpperCase()}`;
    push('liquidity', '流動性', liq, WEIGHTS.liquidity,
      `20 日均額 $${(adtv / 1e6).toFixed(0)}M${native}（$${(GATE.minAdtvUsd / 1e6).toFixed(0)}M→0 分，$1B→滿分）`);
  }

  /* ---- ③ 量能確認 20 ---- */
  const rvol = row.rvol;
  if (rvol == null) {
    push('volume', '量能確認', 0, WEIGHTS.volume, '無法計算 RVOL');
  } else if (rvol > 5) {
    /*
     * 超過 5 倍反而扣分。從 5 倍起線性衰減到 10 倍時給 0.5，
     * 避免與「完全沒量」同分。
     *
     * ── 理由已於 2026-12 改寫（功能不變）──────────────────────
     *
     * 舊理由：「事件日的走勢在次日極易反向。」
     * **這條被資料否定了。** 用 490 檔 × 3 年、逐日取樣（369,950 個觀測點）
     * 計算 5 日前向報酬，各量能分組全部為正：
     *   rvol < 1：+0.22%｜1–2：+0.39%｜2–3：+0.66%｜3–5：+0.58%
     *   5–8：+0.44%｜8–15：+0.55%｜≥15：+2.03%
     * 5 倍以上的每一組都沒有轉負，「次日易反向」在 2024 年之後不存在。
     *
     * 那 decay 為什麼還留著？因為真正讓它有效的機制是**可執行性**，
     * 不是報酬預測：
     *
     *   rvol 15 倍的股票，當天可能吃掉數個月的平均成交額。這種日子
     *   通常有事件，而事件當天的成交集中在少數幾小時，
     *   那個價格**不是可以照價重複成交的價格**。
     *   回測假設「以當日收盤附近成交」，這個假設在事件日不成立。
     *
     * 所以這是「這個報價不能拿來當進場價」的問題，不是
     * 「買了會跌」的問題。兩者該用完全不同的方式處理。
     *
     * ── 為什麼不乾脆移除 ──────────────────────────────────────
     * ① 它只命中 0.4% 的通過者（141 / 36,760 個觀測點），
     *    改動的期望收益微乎其微。
     * ② 那 0.4% 的平均 f20 看似很好（5.25% vs 2.09%），但剔除
     *    貢獻最大的 5 檔（SMCI / ECHO / PLTR / APP / HOOD）後
     *    掉到 1.94%，**低於對照組的 2.09%**。
     *    也就是那個「好處」是 5 檔極端值撐起來的，不是普遍現象。
     *
     * 留著錯的理由比沒有理由更危險：下一個人會拿「次日會反向」
     * 去推論「那就做空」，而資料不支持那個結論。
     */
    const decay = Math.max(0.5, 1 - (rvol - 5) / 10);
    push('volume', '量能確認', decay, WEIGHTS.volume,
      `RVOL ${rvol} 倍屬極端量，常為事件日——該價格不可視為可重複成交的價格（可執行性風險，非報酬預測）`);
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
  /*
   * ── 為什麼這裡用「歸一化的 0–1」而不是絕對點數 ──────────────
   *
   * 原本這裡算的是絕對點數（`vcpT * 10 + s * 5`，滿分 15），
   * 然後除以 15 傳給 push()。這樣寫在 `WEIGHTS.trend === 15` 時正確，
   * 但它把「權重」與「分數怎麼算」綁在一起了：
   * 一旦改 WEIGHTS.trend，這裡的 10/5/15 三個數字就全部失去意義，
   * 而且**不會報錯**——trend 因子最高只能拿到 15 分，
   * 權重改成 25 就有 10 分永遠發不出去，總分上限靜默地從 100 變成 90。
   *
   * 所以改成只算比例：兩項各佔 2/3 與 1/3（對應原本的 10:5），
   * 乘上 WEIGHTS.trend 的動作交給 push() 統一處理。
   */
  let trendFrac = 0;
  const trendNotes = [];

  /* ① VCP 收窄：佔 trend 的 2/3（對應舊制 10/15） */
  const vcpT = row.vcpTightening;
  if (vcpT == null) {
    trendNotes.push('無法計算 VCP 收窄（K 線不足）');
  } else {
    trendFrac += (vcpT * (2 / 3));
    if (row.vcpFallback === true) {
      trendNotes.push(`VCP 無足夠回檔可比較，改用區間緊度 ${row.vcpRangePct != null ? row.vcpRangePct + '%' : '未知'}（${(vcpT * 100).toFixed(0)}% 分）`);
    } else {
      const pairs = row.vcpPairs != null ? row.vcpPairs : 0;
      trendNotes.push(`VCP 回檔逐次收窄 ${(vcpT * 100).toFixed(0)}%（${pairs} 次比較）`);
    }
  }

  /* ② 逼近新高速度：佔 trend 的 1/3（對應舊制 5/15）。delta > 0 代表距離縮小 */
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
    trendFrac += (s * (1 / 3));
    trendNotes.push(`距 52 週高點 20 日內${conv >= 0 ? '縮小' : '擴大'} ${Math.abs(conv).toFixed(1)} 個百分點`);
  }

  push('trend', '趨勢品質', Math.min(1, trendFrac), WEIGHTS.trend,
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
   * ⚠ 2026-12 補充：實測結果比「很弱」嚴重得多——**它是負的**。
   *   用 490 檔 × 3 年、73,990 個觀測點計算，entry 分數與 f60 的
   *   相關係數是 −0.0264；entry 拿 0 分那組的 f60 平均 11.52%，
   *   拿 0.75–1.0 分那組只有 6.13%，逐年一致，集群自助法也顯著。
   *
   *   也就是說：**現行公式獎勵的對象，正好是後續報酬較差的那一批。**
   *   機制在下面會說明（G9 已保證多頭排列，「離均線遠」是剛突破而非追高）。
   *
   *   這一輪的處置是**降權 15 → 5**（見 WEIGHTS 的註解），不是改公式。
   *   原因是極端值樣本不足（≥8 ATR 只有 2 個觀測點），
   *   任何方向的重新映射都缺乏支撐。先降權、再等資料。
   *   下面的分段映射維持原樣——它至少擋住了「6 ATR 以上追高」這一端，
   *   而那一端是唯一有把握的部分。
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

/**
 * 成本門檻：這一筆交易需要多少「勝率優勢」才不虧。
 *
 * 為什麼需要它，而現有的 positionSize / score 不能取代：
 *   `positionSize` 算的是「最壞虧多少」，`score` 算的是「訊號多好」。
 *   兩者都不知道「摩擦成本」的存在——所以一檔停損只有 1% 的股票
 *   可以在 entry 拿滿分、positionSize 也正常，但它在扣掉來回成本後
 *   根本不可能有正期望值。
 *
 * 推導（三行，無假設）：
 *   EV(p) = p·b − (1−p)·a − c·S = 0        （a 停損距離、b 目標距離、c 成本率）
 *   ⇒ 打平勝率 p* = (a + c·S) / (a + b)
 *   而零漂移下對稱隨機漫步的勝率是 p₀ = a/(a+b)
 *   ⇒ 必需的超額勝率 dP* = p* − p₀ = c·S / (a + b)
 *
 * 這個式子的性質（也是它可信的理由）：
 *   · 不含 σ、不含 ATR、不含漂移、不含分佈、不含 R
 *   · 換標的、換成本都會變 → 它不是恆真式
 *
 * 「可用 edge」與「所需 edge」都是勝率百分點，相除得的比值就是 margin：
 *   可用 = ε·p₀        （願意讓給成本的勝率，ε 為比例）
 *   所需 = F$/(a+b)    （成本折算回勝率）
 *   margin = ε·p₀ ÷ F$/(a+b) = ε·a$ / F$
 *
 * 代數上 `(a+b)`、`S`、`b`、`R`、`σ` 全部消掉，只剩兩個量：
 *   **停損的美元距離 a$** 與 **每股來回成本 F$**。
 * 所以臨界停損為 a$ = F$/ε —— 低於這個美元距離，再好的目標也救不回來。
 *
 * 三個容易寫錯、且寫錯後仍「看起來像對的」的地方（本函式初版全中）：
 *   1. 可用 edge 不是 ε 本身，是 ε·p₀。少乘 p₀ 會讓 margin 虛高 1/p₀ 倍
 *      （CBOE 的 p₀=0.33 ⇒ 虛高 3 倍）。
 *   2. `F$` 是「每股多少美元」，不是「bps」。$0.07/股在 CBOE（$400）只是 1.75bp，
 *      在 EW（$106）卻是 6.60bp。同一個 bp 數在高低價股上完全不是同一件事，
 *      這正是「篩選器偏好高價股」的來源。
 *   3. 臨界停損的單位是美元：`F$/ε`。若寫成 `c/ε` 會得到一個純數（0.05），
 *      看起來像美元但什麼都不是。
 *
 * @param {object} p
 * @param {number} p.price   現價／進場價（美股報價，即 S）
 * @param {number} p.stop    停損價
 * @param {number} p.target  目標價
 * @param {number} [p.costBp=10]  來回成本，基點（按名義金額比例計）。
 *                                與 costPS 二選一，costPS 優先。
 * @param {number} [p.costPS]     來回成本，每股美元（F$）。給了就忽略 costBp。
 *                                這是「打電話問券商」得到的那個數字。
 * @param {number} [p.tolPct=0.02] 邊際 ε：願意把停損距離的幾成讓給成本。
 *                                 是**比例**（0.02），不是百分點（2）。
 * @returns {object|null} 參數不合法時回 null
 *
 * ── 固定 bp 時，這個函式會退化成「停損寬度過濾器」 ──────────────
 *
 * 這是使用上最容易誤解的一點，必須寫在函式旁邊。
 *
 * 固定 bp 時 costPS = c·S，代入 margin 得
 *
 *     margin = ε·(a/S) / c
 *
 * 股價 S 在分子分母**精確消項**。於是「margin ≥ 1」等價於純幾何條件
 *
 *     a/S ≥ c/ε          （a = 停損美元距離，c = 單邊成本比例）
 *
 * 目標價、盈虧比 R、span 全部不參與判定，只有「停損佔股價幾 %」在決定
 * 通過與否。這不是 bug，是代數結果（tests/gate-unit.cjs K15/K16 釘住它），
 * 但有一個實務後果必須知道：
 *
 *   c=10bp、ε=2.5% ⇒ 邊界 4%，而多數候選的停損都落在 4%~10%
 *   ⇒ 實測 2026-11-24 / 11-26 兩日各 59 檔候選，通過率 84.7% / 81.4%。
 *
 * 也就是說：**成本在現行參數下幾乎不構成約束**。真正被擋掉的只有
 * 「停損窄於 4%」的極少數（多為港股低價股，a$ 只有幾毛錢）。
 *
 * 要做真正的成本判斷必須走 costPS（每股美元）路徑——那時 S 不會消項，
 * 高價股因 a$ 大而佔優，才回到成本模型的原始語意。兩模型差異見 K6。
 *
 * ── 邊界事實：margin ≥ 1 在恰好相等時不可靠 ───────────────────
 *
 * 理論上 margin 恰為 1 應通過，但 costPS/span 與 tolPct*p0 是兩條不同
 * 浮點路徑，實測邊界上得到 0.9999999…，判定為不通過。任何純浮點實作
 * 都如此，所以呼叫端不應依賴「剛好等於 1」的行為。
 */
function costGate(p) {
  const o = p || {};
  const num = (v) => (Number.isFinite(v) ? v : null);

  const price = num(o.price);
  const stop = num(o.stop);
  const target = num(o.target);
  const tolPct = num(o.tolPct) != null ? num(o.tolPct) : 0.02;

  if (price == null || stop == null || target == null) return null;
  if (price <= 0 || !(tolPct > 0) || tolPct >= 1) return null;

  /*
   * F$ 的兩種來源。costPS 直接給每股美元；否則由 bp 換算
   * （bp 是「佔名義金額的比例」，乘上股價才是每股美元）。
   */
  const givenCostPS = num(o.costPS);
  const costBp = givenCostPS != null
    ? (givenCostPS / price) * 10000
    : (num(o.costBp) != null ? num(o.costBp) : 10);
  const costPS = givenCostPS != null ? givenCostPS : (costBp / 10000) * price;

  if (costPS < 0 || costBp < 0) return null;

  const a = price - stop;
  const b = target - price;

  /*
   * 停損必須嚴格低於進場、目標必須嚴格高於進場。
   * 否則幾何不成立，算出來的 dP* 沒有意義（a≤0 會讓 p₀ 變負或爆掉）。
   */
  if (!(a > 0) || !(b > 0)) return null;

  const span = a + b;
  const p0 = a / span;

  const requiredPp = (costPS / span) * 100;      // dP*：成本折算回勝率
  const availablePp = tolPct * p0 * 100;         // ε·p₀：願意讓出的勝率
  const margin = requiredPp > 0 ? availablePp / requiredPp : Infinity;

  /*
   * 兩個門檻數字，都是「換一檔股票時真正該看的」：
   *   criticalStopDollars = F$/ε  —— 停損美元距離窄於它，任何目標都救不回成本
   *   maxCostPS = ε·a$            —— 這一筆能承受的最高每股成本（可向券商核對）
   */
  const criticalStopDollars = costPS / tolPct;
  const maxCostPS = tolPct * a;

  return {
    a: +a.toFixed(4),
    b: +b.toFixed(4),
    span: +span.toFixed(4),
    R: +(b / a).toFixed(4),
    widthPct: +((span / price) * 100).toFixed(4),
    p0: +p0.toFixed(6),
    requiredPp: +requiredPp.toFixed(4),
    availablePp: +availablePp.toFixed(4),
    margin: Number.isFinite(margin) ? +margin.toFixed(4) : null,
    pass: margin >= 1,
    /*
     * 這一欄與 R、寬度、ATR% 都無關——只與每股成本與你的邊際胃口有關。
     * （把目標拉遠會同時放大分子與分母，精確相消，margin 一格都不動。）
     */
    criticalStopDollars: +criticalStopDollars.toFixed(4),
    maxCostPS: +maxCostPS.toFixed(4),
    inputs: { costPS: +costPS.toFixed(4), costBp: +costBp.toFixed(2), tolPct },
  };
}

module.exports = {
  GATE,
  WEIGHTS,
  MIN_SCORE,
  norm,
  logNorm,
  adtvOf,
  rateFor,
  gate,
  score,
  positionSize,
  costGate,
  exitPlan,
  regimeAdvice,
  diversifyBySector,
  relativeStrength: rs,
};
