'use strict';

/**
 * 跳空突破候選池產生器（Candidate Pool Builder）
 * =============================================
 *
 * ⚠ 命名消歧義（2026-12）：本模組過去稱「VCP 候選池」，現改稱
 *   「跳空突破候選池」。門檻為跳空 + RVOL + CLV + BBW 分位，與
 *   v3.0 型態層的 VCP（波動收縮突破）不是同一套判定。
 *   模組檔名與函式名不變，只改顯示文字。
 *
 * ⚠ 這個模組輸出的是【候選清單】，不是買進訊號。
 *
 * 它做的事：把「跳空帶量突破」的當日特徵，篩成一份可檢視的清單，
 * 並在清單**內部**排序，讓你決定先看哪幾檔。
 *
 * 它不做的事：判斷該不該買、給目標價、算部位大小、下單。
 * 那些屬於風控層（lib/gate.js 的 Gate + costGate + positionSize）。
 *
 * ── 兩層結構，不可混用 ────────────────────────────────────
 *
 *   ┌ 硬性門檻（HARD_FILTERS）— 4 條，全部成立才進清單
 *   │   · 當日可觀測：只用突破日（含）之前的資料
 *   │   · 不通過 = 不進候選池，沒有例外、沒有補償
 *   │   · 這 4 條是**資格**，不是分數
 *   │
 *   └ 排序依據（RANK_WEIGHTS）— 3 條，只在清單內部決定先後
 *       · 不淘汰任何人：分數低只代表排在後面
 *       · 權重來自實測，不是憑感覺
 *       · 分數高低不代表勝率高低（見下方實測）
 *
 * 為什麼一定要分開：
 *   如果把這 3 條也當淘汰條件，通過率會歸零（前一份報告已證明
 *   8 條 AND 的乘積效應讓 14,160 天裡 0 天通過）。降級成排序依據後，
 *   它們從「能不能進來」變成「進來之後排第幾」——這正是它們唯一
 *   还能提供資訊的地方。
 */

/* ============================================================
   硬性門檻（4 條，當日可觀測）
   ============================================================ */

/**
 * 每一條都標了：
 *   · key / label      —— 程式與輸出的識別
 *   · threshold / cmp  —— 門檻與方向
 *   · meaning          —— 這個指標在描述什麼（輸出時一起附上）
 *   · whyObservable    —— 為什麼它是「當日可觀測」
 *
 * ⚠ 「當日可觀測」的定義：只用第 i 根（含）之前的資料就能算出。
 * 這排除了任何需要「次日」或「未來 N 日」的條件——例如「缺口不回補」
 * 就不是當日可觀測，因為當天收盤時你還不知道明天會不會回補。
 */
const HARD_FILTERS = [
  {
    key: 'gapPct',
    label: '跳空幅度',
    param: 'gapMin',
    threshold: 0.025,
    cmp: 'gt',
    unit: '%',
    meaning: '今開相對昨收的漲幅。代表開盤前（盤前或隔夜）就有資金願意用更高的價格成交，'
      + '通常來自財報、財測上修或產業消息。這是「機構在開盤前就決定進場」的直接證據。',
    whyObservable: '開盤價在當天 09:30 就已確定，不需要等收盤。',
  },
  {
    key: 'rvol',
    label: '相對成交量',
    param: 'rvolMin',
    threshold: 1.80,
    cmp: 'gt',
    unit: 'x',
    meaning: '當日成交量 ÷ 前 20 日均量。衡量「今天的量是平常的幾倍」。'
      + '1.8 倍代表有明顯超出日常水準的換手，用來排除「無量虛漲」的假突破。',
    whyObservable: '收盤後即可確定當日最終成交量。盤中版本需注意量會陸續累加。',
    note: '分母刻意不含當日，否則爆量會稀釋自己的分母。',
  },
  {
    key: 'clv',
    label: '收盤位置 CLV',
    param: 'clvMin',
    threshold: 0.80,
    cmp: 'gt',
    unit: '',
    meaning: '（收盤 − 最低）÷（最高 − 最低）。1.0 表示收在當日最高點（光頭陽線），'
      + '0 表示收在最低。> 0.8 代表買盤從開盤強到尾盤、沒有被賣壓壓回，'
      + '是「這個突破有實質承接」的證據。',
    whyObservable: '收盤價在收盤時確定。這是收盤後掃描，不是盤中即時訊號。',
    note: '高 = 低（一字線）時無法計算，回 null 並視為不合格——一根沒有區間的 K 線，'
      + '說它「收在最高」是無意義的。',
  },
  {
    key: 'bbwPct',
    label: '布林寬度分位',
    param: 'bbwPctMax',
    threshold: 0.15,
    cmp: 'lt',
    unit: '%',
    meaning: '布林通道寬度（上軌−下軌）÷中軌，取它在過去 120 日的百分位。'
      + '代表「現在的波動比過去半年任何時候都窄」。< 15% 表示股價正處在'
      + '近半年最壓縮的箱型裡——籌碼沉澱、浮額清洗完成，是最容易出現方向性變盤的狀態。',
    whyObservable: '只用第 i 根（含）之前的 120 日資料，不需未來資料。',
    note: '⚠ 這是 4 條裡唯一被實測驗證有預測力的一條（見 docs/VCP突破模型-規格驗證與回測）。'
      + '百分位用「嚴格小於」計算，否則完全橫盤會得到 100%（最窄被判成最寬）。',
  },
];

/* ============================================================
   排序依據（3 條，不淘汰）
   ============================================================ */

/**
 * ── 權重從哪裡來（這一節是整份程式碼最重要的說明）────────────
 *
 * 權重不是憑感覺配的，是在「已通過 4 條硬門檻的候選樣本」上量出來的。
 * 母體：S&P 500 池 × 5 年日線，取所有通過硬門檻的日子，n = 163。
 * 方法：算每個特徵與 60 日前瞻報酬（f60）的相關係數，並看逐年是否一致。
 *
 *   ┌ 特徵        r(全部)   2023    2024    2025    2026    t 值    判定
 *   ├ ATR 收縮比   +0.011  −0.030  −0.043  +0.087  +0.327   0.14   無訊號
 *   ├ 均線糾結     +0.191  +0.358  +0.102  +0.433  +0.045   2.44   顯著，但方向相反
 *   └ 量能萎縮     −0.062  −0.160  −0.171  +0.128  +0.252   0.79   無訊號
 *
 * 結論與使用者原本的直覺不同，必須明講：
 *
 * ① **ATR 收縮比與量能萎縮，在候選池內部沒有排序能力。**
 *    r ≈ 0、t 值不顯著、逐年正負亂跳。這不代表它們「錯」，
 *    只代表它們的資訊**已經被硬門檻吸納**——能通過「BBW < 15%」的
 *    股票，本來就已經是壓縮過的，再比「誰壓縮得更徹底」沒有額外資訊。
 *    所以權重給 0，但它們仍照常計算並輸出，供你自行檢視。
 *
 * ② **均線糾結度有顯著訊號，但方向與「越糾結越好」相反。**
 *    正相關 r = +0.191 代表**越不糾結（越大）反而 f60 越好**。
 *    分組看更清楚（低/中/高三分位）：
 *      低（最糾結）= +1.6%   中 = +4.2%   高（最鬆）= +9.9%
 *    低減高 = −8.3pp，是所有特徵裡差距最大的。
 *
 *    機制猜測：能突破且站得住的不一定是「均線全黏在一起」的，
 *    更可能是「均線剛開始張開」的——那代表趨勢正在加速而非剛啟動。
 *    但這只是猜測，**相關係數不等於因果**，也可能只是與市值／波動度
 *    共線造成的假象。所以給它較高權重，但方向標記為 'asc'（越大越好），
 *    並在輸出中誠實標示「方向與原始假設相反」。
 *
 * 為什麼總權重是 100 而不是保留 1 給 ATR：一個權重 0 的項目放進
 * 「權重」表會讓人以為它在計分。它在 RANK_FEATURES 裡仍被列出，
 * 但明確標為 weight: 0 且提供數值——看得見，但不影響排序。
 */
const RANK_WEIGHTS = {
  maSqueeze: 1.0,    // 唯一顯著（r=0.191, t=2.44），方向相反
  atrRatio: 0.0,     // 無訊號（r=0.011, t=0.14）
  volDryUp: 0.0,     // 無訊號（r=−0.062, t=0.79）
};

/**
 * 排序特徵的完整定義（含說明與方向）。
 *
 * direction 的語意：
 *   'desc' —— 數值越大分數越高
 *   'asc'  —— 數值越小分數越高
 *
 * ⚠ maSqueeze 用 'asc' 之外的 'desc'，與「越糾結越好」的直覺相反。
 *   這不是 bug，是實測結果。若日後樣本變大、方向翻轉，只需改這裡。
 */
const RANK_FEATURES = [
  {
    key: 'maSqueeze',
    label: '均線糾結度',
    param: 'maSqueezeMax',
    meaning: 'SMA(5,10,20) 三條的極差 ÷ 收盤價。數值越小代表三條均線越靠攏，'
      + '短中期持倉成本越一致。原始假設是「越糾結，突破時的解套賣壓越小」。',
    direction: 'desc',
    weight: RANK_WEIGHTS.maSqueeze,
    evidence: {
      // t 用標準式 r·√((n−2)/(1−r²))，與 scripts/vcp-pool-calibrate.cjs 一致。
      // 舊版寫 2.44 是用了簡化式 r·√n（忽略 1−r² 與 n−2 的修正），
      // 兩式都過 1.96 門檻，但既然要標數字就該用嚴謹的那個。
      r: 0.191, t: 2.47, n: 163,
      yearly: { 2023: 0.358, 2024: 0.102, 2025: 0.433, 2026: 0.045 },
      note: '唯一達到 95% 顯著的特徵，但方向與原始假設相反：越不糾結，f60 反而越好。'
        + '三分位實測：最糾結 +1.6%、中等 +4.2%、最鬆 +9.9%（低減高 = −8.3pp）。',
    },
  },
  {
    key: 'atrRatio',
    label: 'ATR 收縮比',
    param: 'atrRatioMax',
    meaning: 'ATR(5) ÷ ATR(50)。小於 1 代表近 5 日波動低於過去 50 日平均，'
      + '是「短期波動被壓縮」的直接量度。',
    direction: 'asc',
    weight: RANK_WEIGHTS.atrRatio,
    evidence: {
      r: 0.011, t: 0.14, n: 163,
      yearly: { 2023: -0.030, 2024: -0.043, 2025: 0.087, 2026: 0.327 },
      note: '與 f60 幾乎零相關，t 值遠低於顯著水準，逐年正負不一致。'
        + '推測其資訊已被 BBW 分位門檻吸納（能通過 BBW<15% 的已經壓縮過）。'
        + '權重設 0，但仍計算並輸出供檢視。',
    },
  },
  {
    key: 'volDryUp',
    label: '量能萎縮比',
    param: 'volDryUpMax',
    meaning: 'VolSMA(5) ÷ VolSMA(50)，取突破**前一日**。小於 1 代表突破前夕量能萎縮，'
      + '用以確認浮額已清洗、賣壓枯竭。',
    direction: 'asc',
    weight: RANK_WEIGHTS.volDryUp,
    evidence: {
      // t 必須與 r 同號。原本寫 +0.79 是錯的（r 為負，t 不可能是正的），
      // 由測試 E5 抓到。這種錯誤不會讓任何結論改變（都遠低於 1.96），
      // 但錯的數字比沒數字更糟——它會讓下一個人以為自己看錯了。
      r: -0.062, t: -0.79, n: 163,
      yearly: { 2023: -0.160, 2024: -0.171, 2025: 0.128, 2026: 0.252 },
      note: '弱負相關但不顯著，逐年正負在 2025 年翻轉。權重設 0。',
    },
  },
];

/* ============================================================
   統計工具
   ============================================================ */

/** 百分位排名：在 arr 中嚴格小於 v 的比例（0–1） */
function pctRank(arr, v) {
  const vals = arr.filter((x) => Number.isFinite(x));
  if (!vals.length || !Number.isFinite(v)) return null;
  let below = 0;
  for (const x of vals) if (x < v) below += 1;
  return below / vals.length;
}

/**
 * 把一組數值轉成 0–1 的分數陣列（供排序用）。
 *
 * ── 為什麼用「池內百分位」而不是固定門檻或 z-score ────────────
 * 排序的本質是「在這一池裡誰比較好」，不是「絕對值多好」。
 * 用池內百分位有三個好處：
 *   · 不受極端值影響（z-score 會被一筆爆量拉歪）
 *   · 池子大小改變時行為穩定（z-score 會有小樣本不穩）
 *   · 分數本身可解釋：「80 分」= 贏過池內 80% 的候選
 *
 * direction='desc' 時，數值越大分數越高（分數 = 百分位本身）
 * direction='asc'  時，數值越小分數越高（分數 = 1 − 百分位）
 *
 * ── 少於 2 個有效值時回 null，不回 0 ────────────────────────
 *
 * 這是個容易忽略的邊界：池子裡只有 1 檔時，百分位必然是
 * 「沒有任何值嚴格小於它」⇒ 0。於是唯一一檔候選拿到 0 分，
 * 看起來像「它很差」——但真相是「沒有其他東西可以比」。
 *
 * 這兩件事在輸出上必須分開，否則使用者會把「無法排序」讀成
 * 「排序結果墊底」。所以有效值 < 2 時一律回 null，讓上層顯示 n/a，
 * 並在報告中標明「池內檔數不足，無法排序」。
 *
 * （2 檔以上就有排序意義：至少能分出先後，即使解析度低。）
 *
 * @param {Array<number|null>} values
 * @param {'asc'|'desc'} direction
 * @returns {Array<number|null>} 0–1，缺值或無法排序時回 null
 */
function normalizeToScore(values, direction) {
  const finite = values.filter((v) => Number.isFinite(v));
  if (finite.length < 2) return values.map(() => null);
  return values.map((v) => {
    if (!Number.isFinite(v)) return null;
    const p = pctRank(finite, v);
    if (p == null) return null;
    return direction === 'desc' ? p : 1 - p;
  });
}

/* ============================================================
   主流程
   ============================================================ */

/**
 * 檢查單一標的在第 i 根是否符合 4 條硬門檻。
 *
 * 回傳物件裡 `checks` 保留每一條的實際數值與通過狀態，
 * 即使整體不通過也完整保留——這是「方便後續檢視」的要求。
 *
 * @param {object} f  lib/vcp.js 的 features() 回傳值
 * @param {object} [cfg] 門檻覆寫
 */
function checkHardFilters(f, cfg = {}) {
  if (!f) return null;
  const checks = HARD_FILTERS.map((hf) => {
    const threshold = Number.isFinite(cfg[hf.param]) ? cfg[hf.param] : hf.threshold;
    const raw = f[hf.key];
    let pass;
    if (!Number.isFinite(raw)) {
      pass = null;      // 無法判定 ≠ 不合格
    } else if (hf.cmp === 'gt') {
      pass = raw > threshold;
    } else {
      pass = raw < threshold;
    }
    return {
      key: hf.key,
      label: hf.label,
      value: Number.isFinite(raw) ? raw : null,
      threshold,
      cmp: hf.cmp,
      unit: hf.unit,
      pass,
      meaning: hf.meaning,
    };
  });

  /*
   * 資格判定：必須「全部明確成立」。
   * null（無法判定）不算成立——這是刻意的 fail-closed，
   * 因為「不知道有沒有跳空 2.5%」不該被當成「有」。
   */
  const qualifies = checks.every((c) => c.pass === true);
  return { checks, qualifies };
}

/**
 * 對一批候選做排序。
 *
 * ⚠ 這個函式**不改變成員資格**。傳進來的每一個項目都會出現在輸出裡，
 * 只是順序與分數不同。這是「排序 ≠ 篩選」的程式級保證。
 *
 * @param {Array<{symbol, features, ...}>} items 已通過硬門檻的候選
 * @returns {Array} 加上 rankScore / rankDetail 並依分數降冪排序的副本
 */
function rankCandidates(items) {
  if (!Array.isArray(items) || !items.length) return [];

  const scored = RANK_FEATURES.map((rf) => {
    const raw = items.map((it) => (it.features ? it.features[rf.key] : null));
    const scores = normalizeToScore(raw, rf.direction);
    return { rf, raw, scores };
  });

  const out = items.map((it, idx) => {
    const detail = scored.map((s) => ({
      key: s.rf.key,
      label: s.rf.label,
      value: s.raw[idx],
      score: s.scores[idx],
      weight: s.rf.weight,
      direction: s.rf.direction,
      evidence: s.rf.evidence,
      meaning: s.rf.meaning,
      note: s.rf.evidence.note,
    }));

    /*
     * 加權總分：只有 weight > 0 的項目進分子分母。
     * 缺值（score = null）的項目從該檔的分母中移除，再按剩餘權重
     * 正規化——否則缺一項會讓總分被結構性壓低，看起來像「它比較差」，
     * 但其實只是「它有一項算不出來」。這兩件事必須區分。
     */
    let num = 0;
    let den = 0;
    for (const d of detail) {
      if (d.weight > 0 && d.score != null) {
        num += d.score * d.weight;
        den += d.weight;
      }
    }
    const rankScore = den > 0 ? num / den : null;

    return {
      ...it,
      rankScore: rankScore == null ? null : +(rankScore * 100).toFixed(1),
      rankDetail: detail,
      /** 有幾項排序因數缺值（供輸出標示，不影響資格） */
      rankMissing: detail.filter((d) => d.weight > 0 && d.score == null).map((d) => d.key),
    };
  });

  /*
   * 排序：分數高者在前；同分或缺分數時，用 symbol 穩定排序，
   * 確保同一批輸入每次輸出順序一致（可重現，便於比對）。
   */
  return out.slice().sort((a, b) => {
    const av = a.rankScore == null ? -Infinity : a.rankScore;
    const bv = b.rankScore == null ? -Infinity : b.rankScore;
    if (av !== bv) return bv - av;
    return String(a.symbol).localeCompare(String(b.symbol));
  });
}

/**
 * 從 K 線陣列產生候選池。
 *
 * 這是模組對外的主要入口。
 *
 * @param {Array<{symbol, candles}>} universe 一批標的與其日線
 * @param {object} [opts]
 * @param {number} [opts.dateIndex] 指定用哪一根（預設最後一根）
 * @param {string} [opts.date]      指定日期字串（優先於 dateIndex）
 * @param {object} [opts.thresholds] 覆寫 4 條硬門檻
 * @param {object} [opts.vcpOpts]   轉給 vcp.features 的選項（如 setupIndex）
 * @returns {{asOf, generatedAt, candidates, rejected, stats}}
 */
function buildPool(universe, opts = {}) {
  const vcp = require('./vcp');

  const candidates = [];
  const rejected = [];

  for (const item of universe || []) {
    const candles = item.candles || [];
    if (!candles.length) continue;

    let i;
    if (opts.date) {
      i = candles.findIndex((c) => new Date(c.t).toISOString().slice(0, 10) === opts.date);
      if (i < 0) continue;
    } else {
      i = Number.isInteger(opts.dateIndex) ? opts.dateIndex : candles.length - 1;
      if (i < 0 || i >= candles.length) continue;
    }

    const f = vcp.features(candles, i, opts.vcpOpts || {});
    const hf = checkHardFilters(f, opts.thresholds || {});
    if (!f || !hf) continue;

    /*
     * 排序用的三個特徵，全部取自 f，並且**不參與資格判定**。
     * 這裡把它們獨立成 rankFeatures 物件，是為了在輸出結構上
     * 讓「資格」與「排序」涇渭分明——看程式碼就知道兩者不同層。
     */
    const rankFeatures = {
      maSqueeze: f.maSqueeze,
      atrRatio: f.atrRatio,
      volDryUp: f.volDryUp,
    };

    const record = {
      symbol: item.symbol,
      date: f.date,
      setupDate: f.setupDate,
      hardFilters: hf.checks,
      features: rankFeatures,
      close: f.raw.close,
    };

    if (hf.qualifies) {
      candidates.push(record);
    } else {
      rejected.push({
        ...record,
        /** 哪幾條沒通過（給人看）；null 表示無法判定 */
        failed: hf.checks.filter((c) => c.pass !== true).map((c) => c.key),
      });
    }
  }

  const ranked = rankCandidates(candidates);

  const asOf = ranked.length ? ranked[0].date : (candidates[0] && candidates[0].date) || null;

  return {
    /**
     * ⚠ 這一行是刻意的：輸出必須自我標示為「候選清單」。
     * 任何把它讀成「買進訊號」的用法都是誤用。
     */
    kind: 'candidate-list',
    /**
     * 這句文案會被前端直接顯示在頁面最上方。
     *
     * 用「不是買進訊號」而不是「非買進訊號」：後者是書面語的否定，
     * 讀起來像法律免責條款，容易被略過。前者是口語，讀者會停下來。
     * 這段文字唯一的任務就是讓人停下來想一秒，所以選更直白的那個。
     */
    disclaimer: '這是候選清單，不是買進訊號。4 條硬門檻只做「資格篩選」，'
      + '排序分數只做「池內先後」。進場決策仍須經風控層（Gate + 成本門檻 + 部位大小）。',
    asOf,
    generatedAt: new Date().toISOString(),
    thresholds: HARD_FILTERS.reduce((acc, h) => {
      const override = opts.thresholds && opts.thresholds[h.param];
      acc[h.param] = Number.isFinite(override) ? override : h.threshold;
      return acc;
    }, {}),
    rankWeights: RANK_WEIGHTS,
    candidates: ranked,
    rejected,
    stats: {
      universe: (universe || []).length,
      evaluated: ranked.length + rejected.length,
      qualified: ranked.length,
      rejected: rejected.length,
      /**
       * 為什麼被拒——逐條統計。
       * 一檔可以同時缺多條，所以加總會大於 rejected 數量，這是正常的。
       */
      rejectedByFilter: HARD_FILTERS.reduce((acc, h) => {
        acc[h.key] = rejected.filter((r) => r.failed.includes(h.key)).length;
        return acc;
      }, {}),
    },
  };
}

/* ============================================================
   終端機／純文字報告排版（原 lib/vcp-pool-format.js 已合併至此）
   ============================================================ */
const HARD_ORDER = ['gapPct', 'rvol', 'clv', 'bbwPct'];

/** 把 0.025 印成 "> 2.50%" 這種帶方向的門檻文字 */
function thrText(c) {
  const sign = c.cmp === 'gt' ? '>' : '<';
  if (c.unit === '%') return `${sign} ${(c.threshold * 100).toFixed(2)}%`;
  if (c.unit === 'x') return `${sign} ${c.threshold.toFixed(2)}x`;
  return `${sign} ${c.threshold.toFixed(2)}`;
}

/** 把實際值印成帶單位的字串 */
function valText(c) {
  if (!Number.isFinite(c.value)) return 'n/a';
  if (c.unit === '%') return `${(c.value * 100).toFixed(2)}%`;
  if (c.unit === 'x') return `${c.value.toFixed(2)}x`;
  return c.value.toFixed(3);
}

/**
 * 印出完整報告。
 *
 * @param {object} pool buildPool() 的回傳值
 * @param {object} [opts]
 * @param {number} [opts.limit=20] 最多印幾檔
 * @param {boolean} [opts.showMeanings=true] 是否附指標意義說明
 */
function render(pool, opts = {}) {
  const W = 86;
  const line = '='.repeat(W);
  const thin = '-'.repeat(W);
  const limit = Number.isInteger(opts.limit) ? opts.limit : 20;
  const showMeanings = opts.showMeanings !== false;
  const L = [];

  L.push('');
  L.push(line);
  L.push('  跳空突破 — 候選池（GAP-UP BREAKOUT CANDIDATE POOL）');
  L.push('  ⚠ 這是候選清單，不是買進訊號');
  L.push(line);
  L.push('');
  L.push(`  資料日期：${pool.asOf || 'n/a'}    產生時間：${pool.generatedAt}`);
  L.push(`  評估標的：${pool.stats.universe} 檔 → 通過硬門檻 ${pool.stats.qualified} 檔`);
  L.push('');
  L.push(`  ${pool.disclaimer}`);
  L.push('');

  /* ============ 第一層：硬性門檻 ============ */
  L.push(thin);
  L.push('  【第一層】硬性門檻（4 條，全部成立才進候選池）');
  L.push(thin);
  L.push('');
  L.push('  這些是「資格」，不是分數。任一條不成立就不進清單，沒有補償機制。');
  L.push('  全部皆為當日可觀測（只用突破日及之前的資料）。');
  L.push('');

  const f0 = pool.candidates[0] || pool.rejected[0];
  /*
   * ⚠ 這裡刻意不從樣本紀錄取門檻，而是從 HARD_FILTERS 定義本身取。
   *
   * 初版寫成「從第一筆候選／被拒紀錄讀 hardFilters」，結果候選為 0 時
   * 整段說明空白——而「今天沒有標的」正是最需要讀者看懂門檻是什麼的時候。
   * 說明文字屬於**規格**，不該依賴當天剛好有資料。
   */
for (const hf of HARD_FILTERS) {
    const c = {
      label: hf.label,
      threshold: pool.thresholds && Number.isFinite(pool.thresholds[hf.param])
        ? pool.thresholds[hf.param] : hf.threshold,
      cmp: hf.cmp,
      unit: hf.unit,
      meaning: hf.meaning,
      note: hf.note,
    };
    const blocked = pool.stats.rejectedByFilter[hf.key] || 0;
    L.push(`  ! ${c.label.padEnd(14)} ${thrText(c).padEnd(14)} 擋下 ${blocked} 檔`);
    if (showMeanings) {
      wrap(c.meaning, W - 8, '      ').forEach((s) => L.push(s));
      if (c.note) {
        wrap(`※ ${c.note}`, W - 8, '      ').forEach((s) => L.push(s));
      }
    }
    L.push('');
  }

  /* ============ 第二層：排序 ============ */
  L.push(thin);
  L.push('  【第二層】排序依據（3 條，只在候選池內部決定先後）');
  L.push(thin);
  L.push('');
  L.push('  ⚠ 這些不淘汰任何人。分數低只是排在後面，仍然是一筆候選。');
  L.push('  ⚠ 分數高低不代表勝率高低——它只代表「在這一批候選裡相對較好」。');
  L.push('');

  const rf = pool.rankDetailSample || null;
  /*
   * 同樣的理由：排序說明來自 RANK_FEATURES 定義，不依賴當天有無候選。
   */
for (const rfDef of RANK_FEATURES) {
    const w = `${(rfDef.weight * 100).toFixed(0)}%`;
    const dir = rfDef.direction === 'desc' ? '數值越大→分數越高' : '數值越小→分數越高';
    const tag = rfDef.weight === 0 ? '（不計分）' : '';
    L.push(`  ! ${rfDef.label.padEnd(12)} 權重 ${w.padStart(4)}${tag}   ${dir}`);
    if (showMeanings) {
      wrap(rfDef.meaning, W - 8, '      ').forEach((s) => L.push(s));
      if (rfDef.evidence) {
        wrap(`實測：r=${rfDef.evidence.r}（n=${rfDef.evidence.n}, t=${rfDef.evidence.t}）。${rfDef.evidence.note}`,
          W - 8, '      ').forEach((s) => L.push(s));
      }
    }
    L.push('');
  }

  /* ============ 候選清單 ============ */
  L.push(thin);
  L.push(`  【候選清單】共 ${pool.candidates.length} 檔（依排序分數由高到低）`);
  L.push(thin);
  L.push('');

  if (!pool.candidates.length) {
    L.push('  今天沒有符合條件的標的。');
    L.push('');
  } else {
    /*
     * 表頭：4 條硬門檻的實際數值 + 排序分數。
     * 用 "!" 標在欄名上，與上面的說明對應。
     */
    L.push('  排名  代號    收盤      !跳空      !RVOL     !CLV      !BBW分位   !排序分');
    L.push('  ' + '-'.repeat(W - 4));
    pool.candidates.slice(0, limit).forEach((c, idx) => {
      const g = (k) => {
        const x = c.hardFilters.find((y) => y.key === k);
        return x ? valText(x) : 'n/a';
      };
      L.push('  ' + String(idx + 1).padStart(4)
        + '  ' + String(c.symbol).padEnd(7)
        + String(Number.isFinite(c.close) ? c.close.toFixed(2) : 'n/a').padStart(8)
        + g('gapPct').padStart(10)
        + g('rvol').padStart(10)
        + g('clv').padStart(9)
        + g('bbwPct').padStart(11)
        + String(c.rankScore == null ? 'n/a' : c.rankScore.toFixed(1)).padStart(10));
    });
    if (pool.candidates.length > limit) {
      L.push('');
      L.push(`  （另有 ${pool.candidates.length - limit} 檔未列出，用 --limit 調整）`);
    }
    L.push('');
    L.push('  ! 排序分 0–100：池內百分位的加權平均。80 分 = 贏過池內 80% 的候選。');
    L.push('    僅用於決定「先看哪幾檔」，不代表期望報酬或勝率。');
    if (pool.candidates.length < 2) {
      /*
       * 只有 1 檔時百分位退化成 0，看起來像「墊底」。
       * 這裡明講「無法排序」，避免使用者把缺資訊讀成壞結果。
       */
      L.push('    ⚠ 池內只有 1 檔，無法做池內比較，故排序分顯示 n/a。');
      L.push('      這不代表它不好，只代表沒有其他標的可以相比。');
    }
    L.push('');

    /* 排序分數的組成明細（只印前幾檔，供檢視） */
    if (pool.candidates.length >= 2) {
      const first = pool.candidates[0];
      L.push('  排序分明細（第 1 名）：');
      for (const d of first.rankDetail) {
        const v = Number.isFinite(d.value)
          ? (d.key === 'maSqueeze' || d.key === 'atrRatio' ? (d.value * 100).toFixed(2) + '%' : d.value.toFixed(3))
          : 'n/a';
        const s = d.score == null ? 'n/a' : (d.score * 100).toFixed(0);
        const contrib = d.weight > 0 && d.score != null
          ? `  貢獻 ${(d.score * d.weight * 100).toFixed(1)} 分`
          : '  不計分（權重 0）';
        L.push(`    ${d.label.padEnd(12)} 值 ${v.padStart(9)}   池內分數 ${String(s).padStart(3)}${contrib}`);
      }
      if (first.rankMissing && first.rankMissing.length) {
        L.push(`    ⚠ 缺值項目（已從分母排除，未壓低總分）：${first.rankMissing.join(', ')}`);
      }
      L.push('');
    }
  }

  /* ============ 被拒統計 ============ */
  L.push(thin);
  L.push('  【被拒統計】');
  L.push(thin);
  L.push('');
  L.push('  一檔可同時缺多條，故加總大於被拒總數，這是正常的。');
  L.push('');
  for (const key of HARD_ORDER) {
    const n = pool.stats.rejectedByFilter[key] || 0;
    const total = pool.stats.rejected || 1;
    const bar = '#'.repeat(Math.round((n / total) * 30));
    L.push(`    ${key.padEnd(10)} ${String(n).padStart(4)} 檔  ${bar}`);
  }
  L.push('');

  /* ============ 備註 ============ */
  L.push(thin);
  L.push('  【"!" 標記的意義】');
  L.push(thin);
  L.push('');
  wrap('標題含 "!" 的指標，代表它的數字有需要先知道的前提，不能直接照字面讀：'
    + '方向可能與直覺相反、測量點可能不在當天、分母可能有特別處理、'
    + '或它的資訊已被其他條件吸納。每一項的具體說明都附在上方對應位置。',
  W - 6, '  ').forEach((s) => L.push(s));
  L.push('');

  return L.join('\n');
}

/** 簡單文字換行（中英混排按字數估，夠用即可） */
function wrap(text, width, indent) {
  const out = [];
  let cur = '';
  for (const ch of String(text)) {
    cur += ch;
    // 粗略估計：中文佔 2 寬
    const w = [...cur].reduce((a, c) => a + (/[\u4e00-\u9fff]/.test(c) ? 2 : 1), 0);
    if (w >= width) {
      out.push(indent + cur);
      cur = '';
    }
  }
  if (cur) out.push(indent + cur);
  return out;
}


module.exports = {
  HARD_FILTERS,
  render,
  thrText,
  valText,
  wrap,
  RANK_FEATURES,
  RANK_WEIGHTS,
  buildPool,
  checkHardFilters,
  rankCandidates,
  normalizeToScore,
  pctRank,
};
