'use strict';

/**
 * 市場環境溫度計（Market Thermometer）
 * ================================================================
 *
 * ── 這個模組要回答什麼問題 ──────────────────────────────────
 *
 * 「現在的環境，值不值得用滿倉的風險預算？」
 *
 * lib/regime.js 已經回答了「趨勢是多頭還是空頭」，但它只看價格與均線。
 * 那是**技術面**的環境，看不到信用市場與波動率這兩個更早轉向的訊號：
 *
 *   · 高收益債利差（HY OAS）在股市見頂**之前**就會開始走寬，
 *     因為信用市場的參與者是機構、反應比散戶快。
 *   · VIX 反映的是「保險成本」。它在恐慌初期就跳升，
 *     但也在無聊的盤整裡慢慢磨低——兩者都不是均線能表達的。
 *
 * 三個因子互相獨立，任何一個單獨惡化都不足以改變結論，
 * 但兩個以上同時惡化，歷史上幾乎都對應到較差的進場勝率。
 *
 * ── 為什麼是「兩個以上」而不是「任何一個」──────────────────
 *
 * 單一因子翻臉的頻率太高。VIX 從 18 跳到 26 可能只是某天的財報或
 * 一則地緣新聞，一兩週就回落；利差走寬 30bp 也可能只是新債供給。
 * 若只要一個因子惡化就把風險預算砍半，使用者會發現建議倉位在
 * 兩週內來回跳三次，最後乾脆忽略它——那比沒有這個功能更糟。
 *
 * 兩個因子同時惡化，代表「兩個不同的市場參與群體都在降風險」，
 * 那個訊號的雜訊比單一因子低一個量級。
 *
 * ── 為什麼不合成一個 0–100 的分數 ──────────────────────────
 *
 * 分數需要權重，而權重需要回測。三個因子的資料頻率不同
 * （日線／日線／日線，但利差有 T+1 延遲），樣本區間也不同，
 * 硬套一組權重會製造一個「看起來很精確、實際上無法驗證」的數字。
 *
 * 所以這裡輸出的是**投票結果**：三個因子各自的狀態、幾個投了逆風、
 * 以及據此得到的風險倍率。使用者看得到全部的原始值與門檻，
 * 可以自己判斷要不要接受這個建議。
 *
 * ⚠ 與全站一致的契約：**不合成單一結論分數**。
 *   `bias`（環境偏多/偏空）與 `risk`（風險預算）是兩個獨立維度，
 *   而且必須明列 `conflicts`（互相矛盾的因子），不能把它們平均掉。
 */

const regime = require('./regime');
const fred = require('./fred');

/* ============================================================
   門檻
   ============================================================ */

/**
 * 高收益債利差（BAMLH0A0HYM2，單位：百分點）。
 *
 * 為什麼用這三個數字：
 *   · 3.5  —— 2021 與 2024 的低點區，代表信用市場極度寬鬆
 *   · 4.5  —— 長期 median 附近，正常
 *   · 5.5  —— 2022 與 2023 銀行業壓力時的水位，明顯的壓力
 *   · 7.0  —— 2020 疫情、2008 金融海嘯的等級
 *
 * 這些是**絕對錨點**，同時也用百分位做交叉驗證：
 * 若利差在歷史上只出現過 5% 的時間比現在更寬，那不管絕對值多少
 * 都算逆風。兩者取較嚴格的那一個。
 */
const HY = {
  id: 'BAMLH0A0HYM2',
  label: '高收益債利差',
  unit: 'pp',
  tight: 3.5,
  normal: 4.5,
  wide: 5.5,
  stress: 7.0,
  /** 百分位門檻：>= 80 代表「比歷史上 80% 的時間都寬」 */
  pctWide: 80,
};

/**
 * VIX（FRED: VIXCLS）。
 *
 * 20 是長期 median 附近；25 以上是「市場開始付溢價買保護」；
 * 30 以上是恐慌；40 以上是危機。
 */
const VIX = {
  id: 'VIXCLS',
  label: 'VIX 波動率',
  unit: '',
  calm: 15,
  normal: 20,
  elevated: 25,
  fear: 30,
  panic: 40,
};

/** 需要幾個逆風因子才把風險預算砍半 */
const HEADWIND_VOTES_TO_HALVE = 2;

/** 風險預算（單筆佔帳戶 %） */
const RISK_BASE_PCT = 1;

/**
 * 逆風時的風險倍率（0.5 = 砍半）。
 *
 * ⚠ 這是一個**倍率**，不是絕對值。早期版本把它當成絕對百分比
 * （「砍半後就是 0.5%」），在 base=1 時完全看不出問題，
 * 但只要有人把 base 調成 2%，就會得到 0.5%（等於砍到四分之一），
 * 與規則文字「降至一半」矛盾，而且沒有任何錯誤訊息。
 */
const RISK_HEADWIND_MULT = 0.5;

/* ============================================================
   單因子評估（純函式，方便測試）
   ============================================================ */

/**
 * 評估 SPX 相對 200 日均線。
 *
 * 這裡**直接複用 regime.fromCandles**，不另寫一套判斷。
 * 理由：同一件事在兩個模組裡用兩套邏輯算，遲早會漂移，
 * 而漂移後的症狀是「篩選器說空頭、溫度計說多頭」——使用者會
 * 完全不知道該信哪一個。
 *
 * @param {Array} candles SPY 日線
 */
function evalTrend(candles) {
  const r = regime.fromCandles(candles);
  const available = r.key !== 'unknown';

  if (!available) {
    return {
      key: 'trend',
      label: '標普 500 相對 200 日均線',
      state: 'unavailable',
      vote: 0,
      value: null,
      detail: r.detail || '缺少指數資料',
      regime: r.key || 'unknown',
      regimeLabel: r.label || '無法判定',
    };
  }

  /* 逆風的定義：跌破 200 日線（bear / recovery），或站上但均線下彎（caution）。
     bull 才是唯一的多頭環境，其餘一律視為「不是順風」。
     但只有 bear 與 caution 投逆風票；recovery 不投票——
     它代表「已回升但未確認」，此時砍半會讓使用者在轉折點錯過最好的位置。 */
  let state;
  if (r.key === 'bull') state = 'tailwind';
  else if (r.key === 'bear') state = 'headwind';
  else if (r.key === 'caution') state = 'headwind';
  else if (r.key === 'recovery') state = 'neutral';
  else state = 'neutral';

  return {
    key: 'trend',
    label: '標普 500 相對 200 日均線',
    state,
    vote: state === 'headwind' ? 1 : 0,
    value: r.distPct != null ? r.distPct : null,
    detail: r.detail,
    regime: r.key,
    regimeLabel: r.label,
    ma200: r.ma200 != null ? r.ma200 : null,
    ma200Slope: r.ma200Slope != null ? r.ma200Slope : null,
    bars: r.bars || null,
  };
}

/**
 * 評估高收益債利差。
 *
 * @param {{ok:boolean, points?:Array}} res fred.fetchSeries 的結果
 */
function evalCredit(res) {
  if (!res || !res.ok || !Array.isArray(res.points) || !res.points.length) {
    return {
      key: 'credit',
      label: HY.label,
      state: 'unavailable',
      vote: 0,
      value: null,
      detail: res && res.message ? `無法取得利差資料：${res.message}` : '無法取得利差資料',
    };
  }

  const points = res.points;
  const last = points[points.length - 1];
  /* ⚠ 這裡必須用 Number.isFinite，不能用全域 isFinite，
     而且**不能先 Number(v)**：Number(null) === 0、Number('') === 0。
     若寫 `const value = Number(last.value)` 再用 isFinite 守衛，
     null 會先變成 0，守衛放行（isFinite(0) 是 true），
     於是「沒有利差資料」被讀成「利差 0.00pp，極度寬鬆」→ 投順風票。
     缺資料反而讓環境看起來更好，是最危險的偏差方向。
     這與 lib/regime.js、screener.flatten() 踩過的是同一個陷阱。 */
  const raw = last.value;
  const value = (typeof raw === 'number' && Number.isFinite(raw))
    ? raw
    : (typeof raw === 'string' && raw.trim() !== '' && Number.isFinite(Number(raw)) ? Number(raw) : null);
  if (value === null) {
    return {
      key: 'credit', label: HY.label, state: 'unavailable', vote: 0, value: null,
      detail: '利差序列最後一筆不是有效數字',
    };
  }

  /* ── 百分位只有在「取樣窗口夠長、分布夠廣」時才有意義 ──────────
   *
   * 這裡踩過一個真實的坑，值得完整記錄：
   *
   * FRED 對 BAMLH0A0HYM2 只回約 3 年（784 個觀測）。那 3 年的區間是
   * 2.59–4.61，中位數 3.02。於是「利差 3.60」在**這個窗口裡**高於
   * 94.4% 的觀測值 → 被判定為逆風。
   *
   * 但 3.60 放在 20 年的尺度上只是「略高於平均」，完全不到壓力水位。
   * 錯的不是門檻，是百分位的分母：拿一個窄窗口算百分位，會讓任何
   * 微小波動都變成「歷史極端」，訊號會過度敏感——而且方向是
   * 系統性地偏空（因為窗口剛好是低利差時期，往哪走都算「變寬」）。
   *
   * 所以加了兩道限制：
   *   1. 觀測數少於 MIN_PCT_SAMPLES 時，不計算百分位（回 null）。
   *   2. 窗口內的極差（max−min）小於 MIN_PCT_SPREAD 時，也不計算。
   *      因為那代表這段期間太安靜，任何偏離都會被放大成極端。
   *
   * 沒有百分位時，判斷完全依賴絕對門檻——那是跨周期可比的。
   */
  const MIN_PCT_SAMPLES = 750;    // 約 3 年日資料，是 FRED 預設回傳長度
  const MIN_PCT_SPREAD = 2.5;     // 極差 < 2.5pp 的窗口，百分位沒有鑑別力

  const vals = points.map((p) => Number(p.value)).filter((v) => Number.isFinite(v));
  let pct = null;
  let pctSkipped = null;
  if (vals.length < MIN_PCT_SAMPLES) {
    pctSkipped = `觀測數僅 ${vals.length}，不足以計算可靠的歷史百分位`;
  } else {
    const lo = Math.min(...vals);
    const hi = Math.max(...vals);
    if (hi - lo < MIN_PCT_SPREAD) {
      pctSkipped = `取樣區間極差僅 ${(hi - lo).toFixed(2)}pp（門檻 ${MIN_PCT_SPREAD}pp），`
        + '期間過於平穩，百分位會把微小波動放大成極端，故不採用';
    } else {
      const below = vals.filter((v) => v <= value).length;
      pct = +((below / vals.length) * 100).toFixed(1);
    }
  }

  const andPct = pct != null && pct >= HY.pctWide;
  const andAbs = value >= HY.wide;

  let state;
  if (andAbs || andPct) state = 'headwind';
  else if (value >= HY.normal) state = 'neutral';
  else state = 'tailwind';

  /* 描述要同時給絕對值與（可用的）百分位。只給其中一個都不足以判斷：
     「3.6%」本身是好是壞取決於它相對歷史的位置。 */
  const bits = [`${value.toFixed(2)}pp`];
  if (pct != null) bits.push(`歷史百分位 ${pct}%`);
  bits.push(
    value >= HY.stress ? '已達壓力水位'
      : value >= HY.wide ? `偏寬（門檻 ${HY.wide}pp）`
        : value >= HY.normal ? '中性'
          : `偏緊（低於 ${HY.normal}pp）`
  );

  return {
    key: 'credit',
    label: HY.label,
    state,
    vote: state === 'headwind' ? 1 : 0,
    value: +value.toFixed(2),
    percentile: pct,
    /* 百分位被跳過時把原因寫出來。使用者看到「歷史百分位 —」時
       需要知道那是「算不出來」還是「不適用」，兩者意義不同。 */
    percentileSkipped: pctSkipped,
    asOf: last.date || null,
    detail: bits.join('，'),
    thresholds: { tight: HY.tight, normal: HY.normal, wide: HY.wide, stress: HY.stress },
    /* 明講「是絕對值觸發，還是百分位觸發」。使用者才不會看到
       一個 3.6pp 的利差被標成逆風卻不知道為什麼。 */
    triggeredBy: andAbs ? (andPct ? 'absolute+percentile' : 'absolute')
      : (andPct ? 'percentile' : null),
  };
}

/**
 * 評估 VIX。
 *
 * @param {{ok:boolean, points?:Array}} res
 */
function evalVol(res) {
  if (!res || !res.ok || !Array.isArray(res.points) || !res.points.length) {
    return {
      key: 'vol', label: VIX.label, state: 'unavailable', vote: 0, value: null,
      detail: res && res.message ? `無法取得 VIX：${res.message}` : '無法取得 VIX 資料',
    };
  }
  const last = res.points[res.points.length - 1];
  /* 同 evalCredit：不可先 Number()，否則 null → 0 → 守衛放行。
     VIX 0 會被讀成「極度平靜」，那是最樂觀的誤判。 */
  const rawV = last.value;
  const value = (typeof rawV === 'number' && Number.isFinite(rawV))
    ? rawV
    : (typeof rawV === 'string' && rawV.trim() !== '' && Number.isFinite(Number(rawV)) ? Number(rawV) : null);
  if (value === null) {
    return {
      key: 'vol', label: VIX.label, state: 'unavailable', vote: 0, value: null,
      detail: 'VIX 序列最後一筆不是有效數字',
    };
  }

  /* VIX 的高低是「水位」而不是「離開均線多遠」。
     這裡刻意不用百分位：VIX 的分布極度右偏（長期在 12–20，
     但偶爾跳到 80），百分位會讓「VIX = 22」看起來像 70 百分位，
     而實際上 22 只是「稍微緊張」，還不到該砍倉的程度。
     對這種右偏分布，絕對門檻比百分位可靠。 */
  let state;
  if (value >= VIX.elevated) state = 'headwind';
  else if (value >= VIX.normal) state = 'neutral';
  else state = 'tailwind';

  const label = value >= VIX.panic ? '恐慌'
    : value >= VIX.fear ? '恐懼'
      : value >= VIX.elevated ? `偏高（門檻 ${VIX.elevated}）`
        : value >= VIX.normal ? '中性'
          : '平靜';

  return {
    key: 'vol',
    label: VIX.label,
    state,
    vote: state === 'headwind' ? 1 : 0,
    value: +value.toFixed(2),
    asOf: last.date || null,
    detail: `${value.toFixed(2)}，${label}`,
    thresholds: { calm: VIX.calm, normal: VIX.normal, elevated: VIX.elevated, fear: VIX.fear },
  };
}

/**
 * 把即時 ^VIX 報價轉成 evalVol() 可吃的結構（2026-12-09）。
 *
 * 為什麼要轉成 evalVol 而不是另寫一套判斷：
 *   VIX 的門檻（15/20/25/30/40）只能有一份。兩邊各寫一套，遲早會
 *   出現「pulse 說 21.83 正常、溫度計說 21.83 偏高」這種同頁打架。
 *   包成 { ok, points } 就能直接共用 evalVol 的門檻與 detail 文案。
 *
 * @param {object} q datasource.quote('^VIX') 的回傳 { price, marketTime, ... }
 * @returns {{ok:boolean, points:Array, live:boolean}|null}
 */
function volResFromQuote(q) {
  if (!q) return null;
  const raw = q.price != null ? q.price : q.value;
  const value = (typeof raw === 'number' && Number.isFinite(raw))
    ? raw
    : (typeof raw === 'string' && raw.trim() !== '' && Number.isFinite(Number(raw)) ? Number(raw) : null);
  /* VIX 0 是無效值（見 evalVol 的守護），不可當成「極度平靜」 */
  if (value === null || value <= 0) return null;
  let asOf = null;
  if (q.marketTime != null && Number.isFinite(Number(q.marketTime))) {
    try {
      const d = new Date(Number(q.marketTime));
      if (!isNaN(d.getTime())) asOf = d.toISOString();
    } catch (_) { /* 時間戳壞了不影響數值本身 */ }
  }
  return { ok: true, points: [{ value, date: asOf }], live: true };
}

/* ============================================================
   合成
   ============================================================ */

/**
 * 把三個因子合成溫度計讀數。
 *
 * 純函式：吃三個「已評估好的因子」，不碰網路。這樣才能用固定
 * 輸入測出所有分支（含三個因子全部 unavailable 的極端情況）。
 *
 * @param {object[]} factors
 * @param {{baseRiskPct?:number}} [opts]
 */
function compose(factors, opts) {
  const list = Array.isArray(factors) ? factors.filter(Boolean) : [];
  const base = Number.isFinite(opts && opts.baseRiskPct) && opts.baseRiskPct > 0
    ? opts.baseRiskPct
    : RISK_BASE_PCT;

  const available = list.filter((f) => f.state !== 'unavailable');
  const headwind = list.filter((f) => f.state === 'headwind');
  const tailwind = list.filter((f) => f.state === 'tailwind');
  const neutral = list.filter((f) => f.state === 'neutral');

  /**
   * ── 資料不足時絕不下結論 ────────────────────────────────
   *
   * 若可用的因子少於 2 個，湊不出「兩個以上逆風」這個規則，
   * 所以直接回 unknown 並且**不調整風險預算**。
   *
   * 為什麼不因為「資料抓不到」而砍半：
   *   那是把「我們的取數失敗」變成「你該縮手」的建議。
   *   一次 FRED 逾時就讓使用者把倉位砍半，這種功能會很快被關掉。
   */
  if (available.length < 2) {
    return {
      temperature: 'unknown',
      label: '無法判定',
      tone: 'muted',
      riskPct: base,
      riskMultiplier: 1,
      headwindCount: headwind.length,
      tailwindCount: tailwind.length,
      neutralCount: neutral.length,
      availableCount: available.length,
      factors: list,
      conflicts: [],
      summary: `僅 ${available.length} 個因子有資料（至少需要 2 個），本次不做環境判斷，風險預算維持 ${base}%`,
      action: 'none',
    };
  }

  /* 溫度 = 逆風因子數。三個全逆風是 3，全順風是 0。
     這不是一個「分數」，而是計數——它的意義完全透明，
     使用者可以自己數一遍驗算。 */
  const heat = headwind.length;
  const needed = HEADWIND_VOTES_TO_HALVE;
  const halve = heat >= needed;
  /* 砍半後的值要在組文案之前算好——summary 會用到它。
     宣告在 if/else 之前是必要的，不能等到最後才算。 */
  const halvedPct = +(base * RISK_HEADWIND_MULT).toFixed(2);

  let temperature, label, tone, summary;
  if (heat >= 3) {
    temperature = 'cold';
    label = '全面逆風';
    tone = 'bad';
    summary = `三個因子全部轉為逆風（${headwind.map((f) => f.label).join('、')}），`
      + `風險預算由 ${base}% 降至 ${halvedPct}%`;
  } else if (halve) {
    temperature = 'cool';
    label = '偏冷（逆風）';
    tone = 'warn';
    summary = `${heat} 個因子轉為逆風（${headwind.map((f) => f.label).join('、')}），`
      + `已達 ${needed} 個門檻，風險預算由 ${base}% 降至 ${halvedPct}%`;
  } else if (heat === 1) {
    temperature = 'warm';
    label = '偏暖（單一雜訊）';
    tone = 'warn';
    summary = `僅 ${headwind[0].label} 轉為逆風，`
      + `未達 ${needed} 個門檻，風險預算維持 ${base}%`;
  } else {
    temperature = 'hot';
    label = '順風';
    tone = 'good';
    summary = tailwind.length
      ? `無因子轉為逆風（${tailwind.map((f) => f.label).join('、')}偏多），風險預算維持 ${base}%（不因環境好而加碼）`
      : `無因子轉為逆風，風險預算維持 ${base}%`;
  }

  /* 砍半是「乘 0.5」，不是「設成 0.5%」（宣告已移到上方，此處只算結果）。
     兩者在 base=1 時結果相同（1×0.5 = 0.5），所以那個 bug 在預設值下
     完全看不出來——但一旦有人把 base 設成 2%，硬編碼的 0.5 就變成
     「砍到四分之一」，與規則文字「由 X% 降至一半」不符。
     使用者調高風險承受度，得到的卻是更保守的建議，而且沒有任何錯誤訊息。 */
  const riskPct = halve ? Math.min(base, halvedPct) : base;

  /* conflicts：趨勢與信用/波動不同調。
     這是最有價值的資訊之一——「指數還在均線上、但信用市場在走寬」
     正是 2007 與 2021 年底的典型型態。明列出來比平均掉更有用。 */
  const conflicts = [];
  const trend = list.find((f) => f.key === 'trend');
  const credit = list.find((f) => f.key === 'credit');
  const vol = list.find((f) => f.key === 'vol');

  if (trend && trend.state === 'tailwind' && credit && credit.state === 'headwind') {
    conflicts.push('指數仍在 200 日均線之上（技術面順風），但高收益債利差已走寬——'
      + '信用市場通常早於股市反應，這種背離在歷史上常出現在波段高點前');
  }
  if (trend && trend.state === 'tailwind' && vol && vol.state === 'headwind') {
    conflicts.push('指數仍在 200 日均線之上，但 VIX 已進入偏高區間——'
      + '價格尚未反映波動，代表市場在買保險但還沒真正下跌');
  }
  if (credit && credit.state === 'tailwind' && vol && vol.state === 'headwind') {
    conflicts.push('信用市場仍寬鬆，但波動率已升溫——若利差隨後跟進走寬，'
      + '通常是更明確的轉弱訊號');
  }
  if (trend && trend.state === 'headwind' && credit && credit.state === 'tailwind') {
    conflicts.push('指數已跌破均線，但信用市場仍寬鬆——'
      + '這較常見於單純的技術性回檔，而非系統性風險')
  }

  return {
    temperature,
    label,
    tone,
    riskPct: +riskPct.toFixed(2),
    riskMultiplier: +(riskPct / base).toFixed(2),
    headwindCount: heat,
    tailwindCount: tailwind.length,
    neutralCount: neutral.length,
    availableCount: available.length,
    factors: list,
    conflicts,
    summary,
    /*
     * action 讓前端不必自己推導「該不該顯示警告」。
     * 'halve' 是一個明確的可執行狀態；'none' 代表不調整。
     */
    action: halve ? 'halve' : 'none',
    rule: `逆風因子達 ${needed} 個（含）以上時，單筆風險由 ${base}% 降至 ${halvedPct}%`,
  };
}

/* ============================================================
   取數 + 組裝
   ============================================================ */

/**
 * 抓取三個因子的原始資料並產生溫度計讀數。
 *
 * @param {{datasource:object, market?:('us'|'hk'), benchmark?:string,
 *          timeoutMs?:number, indexConfluence?:boolean}} deps
 * @returns {Promise<object>}
 */
async function read(deps) {
  const ds = deps && deps.datasource;
  /*
   * 市場（2026-12-09）：hk 用 ^HSI 當趨勢基準，其餘用 SPY。
   * 明確傳入 deps.benchmark 時尊重呼叫端（測試／特殊情境可覆寫）。
   * benchmark 會一併寫進 sources.trend，讓同頁兩邊的基準一致可見。
   */
  const market = (deps && deps.market === 'hk') ? 'hk' : 'us';
  const defaultBenchmark = market === 'hk' ? '^HSI' : 'SPY';
  const benchmark = (deps && deps.benchmark) || defaultBenchmark;
  const timeoutMs = (deps && deps.timeoutMs) || 25000;
  const startedAt = Date.now();

  /* 三個請求平行發出。它們互不依賴，串行只會讓總時間變成三倍，
     而這個函式會被「開頁」路徑呼叫，時間直接影響使用者感受。

     第四個是「四大股指共振」——它自己內部也平行抓 5 檔，
     所以在這裡一起發，不會讓總時間變成兩倍。 */
  const [chartRes, hyRes, vixRes, confluenceSnap] = await Promise.all([
    (async () => {
      if (!ds || typeof ds.chart !== 'function') return null;
      try {
        return await ds.chart(benchmark, '2y', '1d');
      } catch (_) {
        return null;
      }
    })(),
    fred.fetchSeries(HY.id, { timeoutMs }).catch(() => null),
    /*
     * VIX 取數（2026-12-09）：即時 ^VIX 優先，FRED VIXCLS 僅作 fallback。
     *
     * 並行發出即時報價與 FRED，用 Promise.race 的語意「誰先拿到有效的
     * 即時值就用誰」——但這裡用 then 改寫：即時 quote 成功且有效就回傳
     * 標記 live 的結構；失敗或無效才回退 FRED 的結果。這樣 single page
     * 的 /api/pulse（讀即時 ^VIX）與溫度計不會再出現兩個不同 VIX。
     */
    (async () => {
      const live = await (async () => {
        if (!ds || typeof ds.quote !== 'function') return null;
        try {
          return volResFromQuote(await ds.quote('^VIX'));
        } catch (_) {
          return null;
        }
      })();
      if (live) return live;
      return fred.fetchSeries(VIX.id, { timeoutMs }).catch(() => null);
    })(),
    /*
     * 共振因子：只有明確給 datasource 才跑。
     *
     * 為什麼用 deps.indexConfluence 開關而不是無條件跑：
     *   這支溫度計也會被「排程 / 背景任務」呼叫，那些路徑不需要
     *   再多打 5 個上游代碼。要不要採用是呼叫端的決定，
     *   而不是模組內寫死——這也讓現有 42 條單元測試完全不受影響
     *   （沒注入就沒有第四個因子，compose() 的行為一字不變）。
     */
    (async () => {
      if (!deps || deps.indexConfluence === false) return null;
      if (!ds) return null;
      try {
        const IC = require('./index-confluence');
        return await IC.readIndexConfluence({ datasource: ds });
      } catch (_) {
        return null;
      }
    })(),
  ]);

  const candles = (chartRes && chartRes.candles) || [];
  const trend = evalTrend(candles);

  /*
   * 共振因子注入。
   *
   * ── 為什麼是「轉成因子」而不是改 compose ──────────────────
   * compose(factors) 只讀 state / vote / label / detail 四個欄位，
   * 所以只要回一個同構物件就能參與投票，compose 一行都不用改。
   * 這讓「逆風門檻是 2 個」這條規則自動涵蓋新因子——
   * 若共振與另外兩個因子同時逆風，就是 3 個 → 全面逆風。
   *
   * ── 為什麼 vote 要由因子自己算 ─────────────────────────
   * 共振的逆風條件是「平均 < 4 且 VIX 站上 EMA8」的合取，
   * 不是單一條件的布林值。把這個判斷留在 index-confluence，
   * 兩邊才不會各有一套門檻。
   */
  const volLive = !!(vixRes && vixRes.live === true);
  const volFactor = evalVol(vixRes);
  /* 即時源要讓 value 旁邊的說明也標清楚，避免「數值對了但來源寫 FRED」。 */
  if (volLive && volFactor && volFactor.value != null) {
    volFactor.label = '^VIX 即時';
    volFactor.detail += '（^VIX 即時）';
  }
  const factors = [trend, evalCredit(hyRes), volFactor];
  let confluenceFactor = null;
  if (confluenceSnap) {
    try {
      const IC = require('./index-confluence');
      confluenceFactor = IC.asThermometerFactor(confluenceSnap);
      /* unavailable 不進陣列：它會拉低 availableCount，
         卻不提供任何資訊。compose 已經會跳過 unavailable，
         但留在陣列裡會讓 factors 清單多一筆「無資料」雜訊。 */
      if (confluenceFactor && confluenceFactor.state !== 'unavailable') {
        factors.push(confluenceFactor);
      }
    } catch (_) {
      confluenceFactor = null;
    }
  }

  const out = compose(factors, { baseRiskPct: deps && deps.baseRiskPct });

  return {
    ...out,
    benchmark,
    market,
    generatedAt: new Date().toISOString(),
    elapsedMs: Date.now() - startedAt,
    /* 共振因子的原始快照另存一份，讓 action-synthesis / 前端
       要「指數共振分」時不必再打一次 /api/index-confluence */
    confluence: confluenceSnap ? {
      ok: confluenceSnap.ok === true,
      avgConfluenceScore: confluenceSnap.avgConfluenceScore,
      scoredCount: confluenceSnap.scoredCount,
      vixCooling: confluenceSnap.vixCooling,
      missing: confluenceSnap.missing,
      gapAlertCount: confluenceSnap.gapAlertCount,
      summary: confluenceSnap.summary,
      factor: confluenceFactor,
    } : null,
    sources: {
      trend: candles.length ? `${benchmark} 日線 ${candles.length} 根` : `缺少 ${benchmark} 指數資料`,
      credit: `FRED ${HY.id}`,
      vol: volLive
        ? `^VIX 即時${volFactor.value != null ? ` ${volFactor.value}` : ''}`
        : `FRED ${VIX.id} (fallback)`,
      confluence: confluenceSnap
        ? `ES/NQ/YM/SOX 共振 ${confluenceSnap.avgConfluenceScore == null ? '?' : confluenceSnap.avgConfluenceScore}/11`
        : '未啟用',
    },
  };
}

/**
 * 把溫度計的風險預算與 regime 的建議倉位合併。
 *
 * ── 為什麼是取「較保守」的那一個，而不是相乘 ──────────────
 *
 * 相乘會產生奇怪的值：1% × 0.5 × 0.5 = 0.25%。那是「兩個模型都
 * 同意要保守」的結果，但兩個模型看的是同一件事的不同側面，
 * 相乘等於重複懲罰。
 *
 * 取最小值則語意清楚：「哪一層看到更危險的訊號，就用它。」
 * 而且結果只會是使用者看得懂的幾個值（1%、0.5%、0），
 * 不會出現 0.37% 這種無法解釋的數字。
 *
 * @param {{riskPct:number}} thermo
 * @param {{riskPct:number, label?:string}} advice gate.regimeAdvice 的輸出
 */
function combineWithRegime(thermo, advice) {
  const a = thermo && Number.isFinite(thermo.riskPct) ? thermo.riskPct : null;
  const b = advice && Number.isFinite(advice.riskPct) ? advice.riskPct : null;

  if (a == null && b == null) return { riskPct: RISK_BASE_PCT, source: 'default', note: '兩層都沒有可用建議，採用預設 1%' };
  if (a == null) return { riskPct: b, source: 'regime', note: `採用部位建議（${advice.label || 'regime'}）` };
  if (b == null) return { riskPct: a, source: 'thermometer', note: '僅溫度計有建議' };

  if (a === b) return { riskPct: a, source: 'both', note: '環境溫度計與部位建議一致' };
  const chosen = Math.min(a, b);
  const which = chosen === a ? 'thermometer' : 'regime';
  return {
    riskPct: chosen,
    source: which,
    note: which === 'thermometer'
      ? `環境溫度計較保守（${a}% vs ${b}%），採用 ${a}%`
      : `部位建議較保守（${b}% vs ${a}%），採用 ${b}%`,
  };
}

module.exports = {
  HY,
  VIX,
  RISK_BASE_PCT,
  RISK_HEADWIND_MULT,
  HEADWIND_VOTES_TO_HALVE,
  evalTrend,
  evalCredit,
  evalVol,
  volResFromQuote,
  compose,
  read,
  combineWithRegime,
};
