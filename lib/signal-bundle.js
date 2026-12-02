'use strict';

/**
 * 信號整合層（Signal Bundle）
 * ==========================
 *
 * 把 K 線分析產生的**三類信號**收斂成單一、可比較、可判讀的結構，
 * 供前端面板與多智能體研究共用。
 *
 * ── 為什麼需要這一層（而不是讓兩邊各自讀）────────────────────
 *
 * 整合前，專案裡有三個訊號源，彼此不知道對方存在：
 *
 *   ① 趨勢信號（lib/trend-core.js）    EMA12/26 交叉 + RSI + 量能
 *   ② 見頂信號（lib/peak-core.js）     四種型態的階段性高點
 *   ③ 綜合評分（lib/analyzer.js）      0–100 分 + verdict 標籤
 *
 * 前端把 ①②③ 畫在同一張圖上，但**沒有任何一處把它們合起來判讀**。
 * 使用者看到「多頭轉折 ▲」和「▼結構破壞」同時出現時，只能自己猜。
 * 多智能體研究更糟：它的 `quote` 工具只回 analyzer 摘要，
 * **完全看不到 ① 和 ②**——研究員在不知道圖上畫了什麼的情況下
 * 寫結論，然後使用者在同一個畫面上看到兩套互不引用的判斷。
 *
 * 這一層做的事：把三者放進同一個時間軸，標出衝突，給出優先次序。
 *
 * ── 這支模組刻意不做的事 ───────────────────────────────────
 *
 *   · **不重寫任何算法**。趨勢與見頂一律呼叫 TrendCore／PeakCore，
 *     與圖表、與回測是同一份程式。這裡只做「彙整與判定」。
 *   · **不合成單一分數**。理由見下方「為什麼不用一個分數」。
 *   · 不讀 DOM、不碰 canvas、不發網路請求。
 *
 * ── 為什麼不用一個分數 ─────────────────────────────────────
 *
 * 最直覺的做法是 `0.4×趨勢 + 0.4×見頂 + 0.2×評分`，輸出 -100~+100。
 * 這個做法在這裡是**錯的**，理由有三：
 *
 *   1. 權重無從驗證。沒有任何回測能告訴你趨勢該佔 0.4 還是 0.35，
 *      而它會直接決定結論。一個無法驗證的數字看起來最專業、最危險。
 *   2. 它會**藏起衝突**。「多頭轉折 + 結構破壞」 averaging 之後
 *      得到一個中間值，畫面顯示「中性」——但這檔股票的真實狀態
 *      不是中性，是「趨勢還在但結構已經壞了」。那兩件事必須同時看到。
 *   3. 不同信號的**時間尺度**不同。趨勢交叉講的是未來數週，
 *      見頂講的是未來數日。平均等於假設它們可比。
 *
 * 所以輸出的是 `bias`（方向）、`risk`（風險）**兩個獨立維度**，
 * 加上一個明列的 `conflicts` 陣列。衝突不做消解，做成揭露。
 *
 * ── 紅漲綠跌 ──────────────────────────────────────────────
 * 這支模組不碰顏色。方向用 'bullish'/'bearish' 字串表達，
 * 上色留在各前端（本專案慣例：紅漲綠跌）。
 *
 * ── 語言 ──────────────────────────────────────────────────
 * 純 ES5（var / function），CommonJS + window.SignalBundle 雙棲，
 * 與 trend-core.js／peak-core.js 同一模式。
 */

/* eslint-disable no-var */

/* ==================== 依賴 ==================== */

var _TrendCore = null;
var _PeakCore = null;

function trendCore() {
  if (_TrendCore) return _TrendCore;
  if (typeof module !== 'undefined' && module.exports) {
    _TrendCore = require('./trend-core');
  } else if (typeof window !== 'undefined') {
    _TrendCore = window.TrendCore;
  }
  return _TrendCore;
}

function peakCore() {
  if (_PeakCore) return _PeakCore;
  if (typeof module !== 'undefined' && module.exports) {
    _PeakCore = require('./peak-core');
  } else if (typeof window !== 'undefined') {
    _PeakCore = window.PeakCore;
  }
  return _PeakCore;
}

/* ==================== 參數 ==================== */

var BUNDLE_DEFAULTS = {
  /**
   * 信號的「過期」門檻（根）。
   *
   * 一個 40 根前（約兩個月）的多頭轉折，對「現在該不該進場」
   * 幾乎沒有參考價值。若不過濾，整合結果會永遠是「多頭」——
   * 因為上漲的股票歷史上一定有過多頭轉折。那是統計假象，不是判讀。
   *
   * 20 根 ≈ 一個月：與 peak-core 的 highLookback、priorGainLookback
   * 同一個時間尺度。用同一個尺度衡量「近期」，避免三個窗互相矛盾。
   */
  staleBars: 20,

  /**
   * 「新鮮」門檻（根）。在此之內視為正在發生。
   *
   * 5 根 ≈ 一週。分兩級（新鮮 / 有效但已過幾天）而不是一刀切，
   * 是因為「三天前的多頭轉折」和「三週前的多頭轉折」在判讀上
   * 需要不同措辭，但兩者都還沒過期。
   */
  freshBars: 5,

  /**
   * 見頂信號的嚴重度。
   *
   * ── 為什麼四種型態的嚴重度不是照精確率排 ──────────────────
   * 母體回測的精確率是：過熱噴出 69.0% > 趨勢破線 45.5%
   * > 失敗突破 42.4% > 結構破壞 35.2%。
   * 若照精確率排嚴重度，結構破壞會是最輕的——但這是錯的。
   *
   * 精確率回答的是「這裡是不是頂」，嚴重度要回答的是
   * 「該不該現在處理」。結構破壞的精確率最低，是因為它常常
   * 在**已經跌了一段之後**才確認（確認時回撤中位 −9.7%），
   * 那時價格距離真頂很遠，落在 ±5 根的容許誤差之外。
   * 但它一旦觸發，代表上漲結構已經被破壞——那是**已實現的風險**，
   * 不是待確認的懷疑。
   *
   * 所以：全部視為 high。差異用 `immediacy`（還來得及嗎）表達，
   * 不用 severity 表達。把「確定性」和「嚴重性」分開，
   * 才不會得出「最不確定 = 最不嚴重」這種荒謬結論。
   */
  peakRisk: 'high',

  /**
   * 同類信號衝突時的型態可靠度（僅用於「兩者都新鮮時傾向誰」）。
   * 數值取自 reports/peak-backtest/latest.json 的 byStage.precision，
   * 不是憑感覺給的。改參數就要重跑回測並更新這裡，否則會漂移。
   */
  stageReliability: {
    OVERHEAT: 0.690,
    TREND: 0.455,
    FAILED: 0.424,
    STRUCT: 0.352,
  },

  /** 綜合評分的 verdict level → 方向。用於第三方訊號的相容。 */
  scoreBias: {
    'buy': 'bullish',
    'watch-buy': 'bullish',
    'watch': 'neutral',
    'caution': 'bearish',
    'avoid': 'bearish',
  },
};

/* ==================== 工具 ==================== */

function mergeCfg(base, over) {
  var out = {};
  var k;
  for (k in base) if (Object.prototype.hasOwnProperty.call(base, k)) out[k] = base[k];
  if (over) for (k in over) if (Object.prototype.hasOwnProperty.call(over, k)) out[k] = over[k];
  return out;
}

/**
 * 把「幾根之前」翻成一句話。
 *
 * 這個措辭不是裝飾：`age` 是一個數字，使用者無法直接體會
 * 「17 根」是多久。而「三週前」會讓人立刻判斷它還算不算數。
 */
function ageText(age) {
  if (age == null) return '未知';
  if (age <= 0) return '當根';
  if (age === 1) return '前一根';
  if (age <= 5) return age + ' 根前（一週內）';
  if (age <= 10) return age + ' 根前（兩週內）';
  if (age <= 20) return age + ' 根前（一個月內）';
  return age + ' 根前（已超過一個月）';
}

/**
 * 價格四捨五入到 2 位。
 *
 * 若不處理，Yahoo 回來的 152.5500030517578 會原樣進到 LLM 的
 * prompt 與前端畫面。前者讓模型在引用數字時多抄六位小數
 * （看起來像假精度），後者讓面板寬度被撐開。
 * 非數值一律回 null，不要回 NaN——NaN 在 JSON 裡會變成 null，
 * 但字串拼接時會變成 "NaN"，那比 null 更糟。
 */
function px(v, d) {
  if (v == null || !isFinite(v)) return null;
  var n = d == null ? 2 : d;
  return +Number(v).toFixed(n);
}

/** 回撤：輸入是負的比例（-0.343），輸出「回落 34.3%」，不帶負號。 */
function ddText(dd) {
  if (dd == null || !isFinite(dd)) return null;
  return Math.abs(dd * 100).toFixed(1) + '%';
}

/* ==================== 觀察項 ==================== */

/**
 * 把三類原始信號轉成統一的「觀察項」。
 *
 * 統一欄位是後續所有判定的前提：若趨勢信號用 `date`、見頂用 `peakDate`、
 * 評分用 `asOf`，那麼每一個比較都要記得三套欄位名——那正是本專案
 * 在 research-tools 踩過的坑（欄位名對了但層級錯了，失敗是靜音的）。
 *
 * @returns {Array<{kind,direction,idx,date,age,fresh,label,detail,reliability,immediacy}>}
 */
function toObservations(bars, trendRes, peakRes, lastIdx, C) {
  var out = [];

  /* ---- ① 趨勢信號 ---- */
  var sigs = (trendRes && trendRes.signals) || [];
  for (var i = 0; i < sigs.length; i++) {
    var s = sigs[i];
    var age = lastIdx - s.idx;
    if (age > C.staleBars) continue;
    out.push({
      kind: 'trend',
      direction: s.type === 'UP' ? 'bullish' : 'bearish',
      idx: s.idx,
      date: s.date,
      age: age,
      fresh: age <= C.freshBars,
      label: s.type === 'UP' ? '多頭轉折' : '空頭轉折',
      detail: s.triggerReason || '',
      /*
       * 趨勢信號沒有母體級的精確率（回測用的是「超額報酬」而非精確率），
       * 所以這裡不給 reliability，留 null。寧可缺一個欄位，
       * 也不要填一個看起來像統計量、其實是猜的數字。
       */
      reliability: null,
      immediacy: 'immediate',
    });
  }

  /* ---- ② 見頂信號 ---- */
  var peaks = (peakRes && peakRes.peaks) || [];
  for (var j = 0; j < peaks.length; j++) {
    var p = peaks[j];
    /*
     * 用 `idx`（確認日）算年齡，不是 `peakIdx`（真頂日）。
     *
     * 這個選擇很重要：aging 問的是「這個判斷有多新」，
     * 而判斷是在確認日做出的。07-29 確認的結構破壞，
     * 就算真頂在 07-22，它的資訊新鮮度仍是 07-29 起算。
     * 若用 peakIdx，會把一個剛確認的信號算成「一週前的舊聞」，
     * 於是它被 staleBars 過濾掉——風險提示在最重要的時刻消失。
     */
    var pAge = lastIdx - p.idx;
    if (pAge > C.staleBars) continue;
    out.push({
      kind: 'peak',
      direction: 'bearish',
      idx: p.idx,
      date: p.date,
      age: pAge,
      fresh: pAge <= C.freshBars,
      label: p.stageLabel || p.stage,
      detail: p.reason || '',
      reliability: C.stageReliability[p.stage] != null ? C.stageReliability[p.stage] : null,
      /*
       * immediacy：還來得及嗎。取自回測的「確認時回撤」。
       * 這是四種型態唯一真正該有差異的維度。
       */
      immediacy: (p.drawdownFromPeak != null && p.drawdownFromPeak > -0.03)
        ? 'immediate' : 'late',
      /* 額外保留，供前端顯示 */
      stage: p.stage,
      peakDate: p.peakDate,
      peakPrice: p.peakPrice,
      drawdownFromPeak: p.drawdownFromPeak,
    });
  }

  /*
   * 排序：新的在前。同一個 age 時，見頂優先於趨勢。
   *
   * 為什麼見頂優先：不對稱性。這是本模組最重要的判定前提，
   * 見下方 resolve()。
   */
  out.sort(function (a, b) {
    if (a.age !== b.age) return a.age - b.age;
    if (a.kind !== b.kind) return a.kind === 'peak' ? -1 : 1;
    return 0;
  });

  return out;
}

/* ==================== 判定 ==================== */

/**
 * 從觀察項解出立場與衝突。
 *
 * ── 優先次序的四條規則（依序套用）──────────────────────────
 *
 * R1「風險優先於機會」
 *     出場／風險訊號（見頂）壓過進場訊號（多頭轉折、偏多評分）。
 *     這是**不對稱**的：漏掉一個頂（沒減碼）的損失是已實現的，
 *     錯過一個進場（少賺）的損失是機會成本。前者不可逆，後者可以再等。
 *     所以兩者同時新鮮時，不平均、不投票，直接以風險方為 bias。
 *
 * R2「新鮮優先於過期」
 *     超過 staleBars 的觀察項在 toObservations 就已丟棄，
 *     所以這裡不需要再處理。留這條說明是為了讓人知道
 *     「過濾發生在哪」，而不是在這裡找不到就以為沒做。
 *
 * R3「同向衝突看可靠度」
 *     兩個同方向但不同型態的見頂訊號同時新鮮（例如 OVERHEAT 與 STRUCT），
 *     取可靠度較高者作為代表敘述——但**兩者都保留在 conflicts 裡**，
 *     因為它們的 immediacy 不同（一個還來得及、一個已經晚了），
 *     合併會丟掉「該現在處理還是認賠」的關鍵差異。
 *
 * R4「無法判定時說無法判定」
 *     只有中性訊號、或訊號互相抵消且可靠度接近時，bias 給 'conflict'
 *     或 'neutral'，不硬選一邊。
 */
function resolve(obs, scoreBiasLevel, C) {
  var fresh = [];
  var valid = [];
  for (var i = 0; i < obs.length; i++) {
    valid.push(obs[i]);
    if (obs[i].fresh) fresh.push(obs[i]);
  }

  var bull = [];
  var bear = [];
  var peaks = [];
  for (var j = 0; j < valid.length; j++) {
    var o = valid[j];
    if (o.kind === 'peak') peaks.push(o);
    else if (o.direction === 'bullish') bull.push(o);
    else if (o.direction === 'bearish') bear.push(o);
  }

  var conflicts = [];
  var bias = 'neutral';
  var risk = 'none';
  var reasons = [];
  var winner = null;

  var freshPeak = null;
  for (var k = 0; k < peaks.length; k++) if (peaks[k].fresh) { freshPeak = peaks[k]; break; }
  var freshBull = null;
  for (var m = 0; m < bull.length; m++) if (bull[m].fresh) { freshBull = bull[m]; break; }

  /* ---- R1：見頂 vs 多頭 ---- */
  if (freshPeak && freshBull) {
    bias = 'bearish';
    risk = C.peakRisk;
    winner = freshPeak;
    conflicts.push({
      id: 'peak-vs-bull',
      severity: 'high',
      sides: [
        { kind: 'peak', label: freshPeak.label, date: freshPeak.date, age: freshPeak.age },
        { kind: 'trend', label: freshBull.label, date: freshBull.date, age: freshBull.age },
      ],
      /*
       * resolution 用一句可查證的話，不是「綜合判斷」這種空話。
       * 使用者要能反駁這句話，否則它只是權威。
       */
      resolution: '以見頂訊號為準（風險優先於機會）',
      why: '兩者都在 ' + Math.max(freshPeak.age, freshBull.age) + ' 根內成立。'
        + '多頭轉折說的是「趨勢方向」，見頂訊號說的是「這個方向可能結束」——'
        + '後者是對前者的否定，不是另一個平行意見。'
        + '且漏掉風險的代價不可逆，錯過進場可以再等。',
    });
  } else if (freshPeak) {
    /* ---- 只有見頂，且新鮮 ---- */
    bias = 'bearish';
    risk = C.peakRisk;
    winner = freshPeak;
  } else if (freshBull) {
    bias = 'bullish';
    risk = 'elevated';
    winner = freshBull;
  } else if (peaks.length) {
    /*
     * 見頂存在但不新鮮（超過 freshBars 但未過期）。
     * 這時不能忽略它——它是最近一個月內發生的事，
     * 但也不能當成「現在正在跌」。降級為 elevated。
     */
    bias = 'bearish';
    risk = 'elevated';
    winner = peaks[0];
    reasons.push('見頂訊號已出現 ' + ageText(peaks[0].age)
      + '，不在最近 ' + C.freshBars + ' 根內，風險仍在但非立即。');
  } else if (bull.length) {
    bias = 'bullish';
    risk = 'elevated';
    winner = bull[0];
    reasons.push('多頭轉折在 ' + ageText(bull[0].age) + '，已非最新。');
  } else if (bear.length) {
    bias = 'bearish';
    risk = 'elevated';
    winner = bear[0];
  }

  /* ---- R3：同向多個見頂，可靠度最高者代表敘述 ---- */
  if (peaks.length > 1) {
    var best = peaks[0];
    for (var n = 1; n < peaks.length; n++) {
      if ((peaks[n].reliability || 0) > (best.reliability || 0)) best = peaks[n];
    }
    conflicts.push({
      id: 'peak-multi',
      severity: 'medium',
      sides: peaks.slice(0, 4).map(function (p) {
        return { kind: 'peak', label: p.label, date: p.date, age: p.age };
      }),
      resolution: '取「' + best.label + '」為代表敘述（精確率最高）',
      why: '期間內有 ' + peaks.length + ' 個見頂訊號。它們不矛盾，'
        + '但 immediacy 不同（有的還來得及、有的已回落一段），'
        + '所以全部保留在清單中，只用可靠度決定標題敘述。',
    });
  }

  /* ---- 與綜合評分的衝突（第三方訊號）---- */
  if (scoreBiasLevel && scoreBiasLevel !== 'neutral') {
    var sb = C.scoreBias[scoreBiasLevel] || 'neutral';
    if (sb === 'bullish' && bias === 'bearish') {
      conflicts.push({
        id: 'peak-vs-score',
        severity: 'high',
        sides: [
          { kind: 'score', label: '綜合評分偏多', date: null, age: null },
          { kind: 'peak', label: winner ? winner.label : '見頂', date: winner ? winner.date : null, age: winner ? winner.age : null },
        ],
        resolution: '以見頂訊號為準（時效優先）',
        why: '綜合評分是 0–100 的加權總分，其中多數分量是「當下的狀態」'
          + '（均線位置、量能、基本面），而不是「轉折事件」。'
          + '一個高分股票正在做頭，分數不會立刻下降——它會維持在高檔直到'
          + '跌勢確立。所以評分不具備否定見頂訊號的時效性。',
      });
    } else if (sb === 'bearish' && bias === 'bullish') {
      conflicts.push({
        id: 'bull-vs-score',
        severity: 'medium',
        sides: [
          { kind: 'score', label: '綜合評分偏空', date: null, age: null },
          { kind: 'trend', label: winner ? winner.label : '多頭轉折', date: winner ? winner.date : null, age: winner ? winner.age : null },
        ],
        resolution: '並列呈現，傾向以較新的那一方為主',
        why: '多頭轉折是剛發生的事件，評分偏低可能反映的是「還沒漲的那段」——'
          + '這正是多頭轉折要捕捉的東西。但評分含基本面，若基本面在惡化，'
          + '技術面的轉折容易失敗，所以不直接否定。',
      });
    }
  }

  /* ---- R4：什麼都沒有 ---- */
  if (!winner) {
    bias = 'neutral';
    risk = 'none';
    if (!valid.length) {
      reasons.push('最近 ' + C.staleBars + ' 根內沒有任何趨勢或見頂訊號。'
        + '這不代表沒有風險，只代表規則沒有觸發。');
    }
  }

  /* ---- 信心度 ---- */
  /*
   * confidence 不是統計機率，是「這次判讀有多穩」的粗略分級。
   * 用三級（high/medium/low）而不是 0~1 的數字，因為後者會被
   * 誤讀成「73% 機率上漲」。一個不能這樣解讀的數字不該長成那個樣子。
   */
  var confidence = 'low';
  if (winner) {
    confidence = winner.fresh ? 'medium' : 'low';
    if (winner.kind === 'peak' && winner.reliability != null && winner.reliability >= 0.6) {
      confidence = winner.fresh ? 'high' : 'medium';
    }
    if (conflicts.length && conflicts[0].severity === 'high') {
      /* 有高嚴重度衝突時，不給 high——衝突本身就是不確定 */
      confidence = winner.fresh ? 'medium' : 'low';
    }
  }

  return {
    bias: bias,
    risk: risk,
    confidence: confidence,
    winner: winner,
    reasons: reasons,
    conflicts: conflicts,
    counts: { bullish: bull.length, bearish: bear.length, peak: peaks.length, fresh: fresh.length },
  };
}

/* ==================== 對外 ==================== */

/**
 * 建構信號整合結果。
 *
 * @param {object} o
 * @param {Array}  o.bars          OHLCV 序列（與圖表同一份）
 * @param {object} [o.trendCfg]    趨勢參數覆寫（不給＝用 TrendCore 預設）
 * @param {object} [o.peakCfg]     見頂參數覆寫（不給＝用 PeakCore 預設）
 * @param {number} [o.score]       analyzer 的 0–100 分（可選）
 * @param {string} [o.scoreLevel]  analyzer verdict 的 level（可選）
 * @param {object} [o.cfg]         本模組參數覆寫
 * @returns {object}
 */
function build(o) {
  var opts = o || {};
  var C = mergeCfg(BUNDLE_DEFAULTS, opts.cfg);
  var bars = opts.bars || [];

  var TC = trendCore();
  var PC = peakCore();

  var empty = {
    ok: false, note: '', bars: bars.length, asOf: null,
    observations: [], conflicts: [], bias: 'neutral', risk: 'none',
    confidence: 'low', reasons: [], sources: null, counts: null, cfg: C,
  };

  if (!TC || typeof TC.computeTrend !== 'function') {
    empty.note = '趨勢核心未載入（/lib/trend-core.js）';
    return empty;
  }
  if (!PC || typeof PC.computePeaks !== 'function') {
    empty.note = '見頂核心未載入（/lib/peak-core.js）';
    return empty;
  }
  if (!bars.length) {
    empty.note = '序列為空';
    return empty;
  }

  var trendRes = TC.computeTrend(bars, opts.trendCfg);
  var peakRes = PC.computePeaks(bars, opts.peakCfg);

  var lastIdx = bars.length - 1;
  var lastBar = bars[lastIdx];
  var price = lastBar && lastBar.c != null ? lastBar.c : null;

  var obs = toObservations(bars, trendRes, peakRes, lastIdx, C);
  var verdict = resolve(obs, opts.scoreLevel || null, C);

  /*
   * 「來源健康度」必須一起回。
   *
   * 若趨勢核心因資料不足而 ok:false，但見頂核心有結果，
   * 那麼整合結果的方向完全由見頂決定——這時候如果不揭露
   * 「趨勢那一半其實沒算出來」，使用者會以為是「兩邊都看過了，
   * 結論偏空」。那是把「缺一半資料」誤讀成「有一致結論」。
   */
  var sources = {
    trend: {
      ok: !!(trendRes && trendRes.ok),
      note: (trendRes && trendRes.note) || '',
      signals: (trendRes && trendRes.signals) ? trendRes.signals.length : 0,
    },
    peak: {
      ok: !!(peakRes && peakRes.ok),
      note: (peakRes && peakRes.note) || '',
      signals: (peakRes && peakRes.peaks) ? peakRes.peaks.length : 0,
    },
    score: {
      provided: opts.score != null && isFinite(opts.score),
      value: opts.score != null && isFinite(opts.score) ? opts.score : null,
      level: opts.scoreLevel || null,
    },
  };

  var partial = !sources.trend.ok || !sources.peak.ok;

  return {
    ok: !partial,
    note: partial
      ? ('部分訊號源不可用：'
        + (sources.trend.ok ? '' : '趨勢（' + sources.trend.note + '）')
        + (!sources.trend.ok && !sources.peak.ok ? '、' : '')
        + (sources.peak.ok ? '' : '見頂（' + sources.peak.note + '）'))
      : '',
    bars: bars.length,
    asOf: {
      idx: lastIdx,
      date: TC.isoDate ? TC.isoDate(lastBar.t) : null,
      price: price,
    },
    bias: verdict.bias,
    risk: verdict.risk,
    confidence: verdict.confidence,
    winner: verdict.winner,
    reasons: verdict.reasons,
    conflicts: verdict.conflicts,
    counts: verdict.counts,
    observations: obs,
    sources: sources,
    cfg: C,
  };
}

/**
 * 給 LLM 看的文字區塊。
 *
 * ── 為什麼要在後端生成而不是讓前端拼 ────────────────────────
 * 研究員是一段獨立的 LLM 呼叫，它只看到我們餵給它的字串。
 * 若前端拼、後端也拼，兩邊措辭會漂移，於是「研究員讀到的」
 * 和「使用者在畫面上看到的」變成兩份不同的描述。
 * 同一個判定只該有一個措辭來源。
 *
 * 格式刻意用純文字條列而不是 JSON：LLM 對「已整理好的條列」
 * 的遵循度明顯高於「請自己從 JSON 解讀」，而這裡的資訊量很小，
 * 不需要 JSON 的結構性。
 */
function toPromptBlock(bundle) {
  if (!bundle || !bundle.ok && !bundle.observations) return '';
  var b = bundle;

  var lines = [];
  lines.push('## K 線信號的整合判讀（系統已算好，請直接採用，不要自行重算）');
  lines.push('');

  if (b.asOf) {
    lines.push('截至 ' + b.asOf.date + '，收盤 ' + px(b.asOf.price)
      + '（共 ' + b.bars + ' 根日線）。');
  }

  lines.push('方向傾向：**' + biasText(b.bias) + '**；風險等級：**' + riskText(b.risk)
    + '**；判讀信心：' + confText(b.confidence) + '。');

  if (b.winner) {
    var w = b.winner;
    lines.push('');
    lines.push('主要依據：' + w.label + '（' + w.date + '，' + ageText(w.age) + '）');
    if (w.detail) lines.push('  條件：' + w.detail);
    if (w.kind === 'peak') {
      lines.push('  真頂：' + w.peakDate + '，峰值 ' + px(w.peakPrice)
        + '，確認時已回落 ' + ddText(w.drawdownFromPeak));
    }
  }

  if (b.conflicts && b.conflicts.length) {
    lines.push('');
    lines.push('### 訊號衝突（必須在結論裡處理，不可略過）');
    for (var i = 0; i < b.conflicts.length; i++) {
      var c = b.conflicts[i];
      lines.push('');
      lines.push('衝突 ' + (i + 1) + '（嚴重度 ' + c.severity + '）：'
        + c.sides.map(function (s) {
          return s.label + (s.date ? '(' + s.date + ')' : '');
        }).join('  vs  '));
      lines.push('  系統判定：' + c.resolution);
      lines.push('  理由：' + c.why);
    }
  }

  if (b.reasons && b.reasons.length) {
    lines.push('');
    for (var j = 0; j < b.reasons.length; j++) lines.push('· ' + b.reasons[j]);
  }

  if (b.sources && (!b.sources.trend.ok || !b.sources.peak.ok)) {
    lines.push('');
    lines.push('### 資料限制（必須寫進「研究覆蓋」那一段）');
    if (!b.sources.trend.ok) lines.push('· 趨勢訊號不可用：' + (b.sources.trend.note || '未知原因'));
    if (!b.sources.peak.ok) lines.push('· 見頂訊號不可用：' + (b.sources.peak.note || '未知原因'));
  }

  lines.push('');
  lines.push('注意：以上是**規則層**的判定，不是預測。'
    + '它描述「目前有哪些訊號成立、彼此是否衝突」，'
    + '不保證價格會往哪個方向走。你可以在結論中引用它，'
    + '但不要把它當成既成事實去覆蓋你自己的研究發現；'
    + '若你的研究與它相左，請明確指出並說明依據。');

  return lines.join('\n');
}

/* ---- 文案（單一來源：前端與 LLM 共用） ---- */

function biasText(b) {
  if (b === 'bullish') return '偏多';
  if (b === 'bearish') return '偏空（或應減碼）';
  if (b === 'conflict') return '訊號衝突';
  return '中性';
}

function riskText(r) {
  if (r === 'high') return '高';
  if (r === 'elevated') return '偏高';
  return '未特別升高';
}

function confText(c) {
  if (c === 'high') return '高';
  if (c === 'medium') return '中';
  return '低';
}

/* ==================== 匯出 ==================== */

var SIGNAL_BUNDLE = {
  BUNDLE_DEFAULTS: BUNDLE_DEFAULTS,
  build: build,
  toPromptBlock: toPromptBlock,
  biasText: biasText,
  riskText: riskText,
  confText: confText,
  ageText: ageText,
};

if (typeof module !== 'undefined' && module.exports) module.exports = SIGNAL_BUNDLE;
if (typeof window !== 'undefined') window.SignalBundle = SIGNAL_BUNDLE;
