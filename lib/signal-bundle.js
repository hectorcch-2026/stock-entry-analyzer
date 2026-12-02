'use strict';

/**
 * 信號整合層（Signal Bundle）
 * ==========================
 *
 * 把 K 線分析產生的**四類信號**收斂成單一、可比較、可判讀的結構，
 * 供前端面板與多智能體研究共用。
 *
 * ── 為什麼需要這一層（而不是讓兩邊各自讀）────────────────────
 *
 * 整合前，專案裡有四個訊號源，彼此不知道對方存在：
 *
 *   ① 趨勢信號（lib/trend-core.js）    EMA12/26 交叉 + RSI + 量能
 *   ② 見頂信號（lib/peak-core.js）     四種型態的階段性高點
 *   ③ 見底信號（lib/trough-core.js）   四種型態的階段性低點（②的鏡像）
 *   ④ 綜合評分（lib/analyzer.js）      0–100 分 + verdict 標籤
 *
 * 前端把 ①②③④ 畫在同一張圖上，但**沒有任何一處把它們合起來判讀**。
 * 使用者看到「多頭轉折 ▲」和「▼結構破壞」同時出現時，只能自己猜。
 * 多智能體研究更糟：它的 `quote` 工具只回 analyzer 摘要，
 * **完全看不到 ① ② ③**——研究員在不知道圖上畫了什麼的情況下
 * 寫結論，然後使用者在同一個畫面上看到兩套互不引用的判斷。
 *
 * 這一層做的事：把四者放進同一個時間軸，標出衝突，給出優先次序。
 *
 * ── 這支模組刻意不做的事 ───────────────────────────────────
 *
 *   · **不重寫任何算法**。趨勢、見頂、見底一律呼叫 TrendCore／
 *     PeakCore／TroughCore，與圖表、與回測是同一份程式。
 *     這裡只做「彙整與判定」。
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
var _TroughCore = null;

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

/**
 * 見底核心是**可選依賴**，這是刻意的。
 *
 * 見頂核心是既有功能，缺了它整個 bundle 沒有意義（維持原本的
 * ok:false 失敗語意）。見底是後加的能力，若某個環境只供應了舊版
 * 靜態檔（Service Worker 尚未更新、或 /lib/ 白名單沒放行），
 * 它不該讓整個面板一起壞掉——應該退化成「沒有見底訊號」，
 * 並在 sources.trough 明確標記 ok:false 與原因。
 */
function troughCore() {
  if (_TroughCore) return _TroughCore;
  if (typeof module !== 'undefined' && module.exports) {
    try {
      _TroughCore = require('./trough-core');
    } catch (e) {
      _TroughCore = null;
    }
  } else if (typeof window !== 'undefined') {
    _TroughCore = window.TroughCore || null;
  }
  return _TroughCore;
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

  /**
   * 見底信號的「機會等級」。
   *
   * 對稱於 peakRisk，但語意不是風險而是機會。
   * 同樣四種型態全部視為同一級，差異用 immediacy 表達：
   * 「還追得上嗎」比「有多確定」更影響該做的事。
   *
   * 為什麼不用 severity 分高低：見底的四型態在**方向**上一致
   * （都是反轉向上的證據），差別在於「確認得早或晚」。
   * 早期的（失敗破底）訊號最弱但最早，晚期的（結構修復）最強但最晚。
   * 用一個數字排序會誘導使用者去追最強的那個，而那正是最慢的那個。
   */
  troughEdge: 'high',

  /**
   * 見底型態的**先驗**可靠度（未經回測）。
   *
   * ── 這裡與 stageReliability 不對稱，是刻意的 ──────────────
   * 上面 stageReliability 的數字取自 reports/peak-backtest/latest.json
   * 的 byStage.precision，是實測值。這裡沒有對應的回測報告
   * （scripts/trough-backtest 是本輪才建的），所以填的是
   * TroughCore 宣告的先驗值。
   *
   * 兩者混用會產生一個很糟的後果：同一個 reliability 欄位，
   * 一半是實測、一半是猜的，而呼叫方無法分辨。所以 sources.trough
   * 會帶 reliabilitySource: 'prior'，且前端與 prompt 都必須據此
   * 標註「未經回測」。回測跑完後把這裡換成實測值、把
   * reliabilitySource 改成 'backtest'，才算真的可比。
   */
  troughStagePrior: {
    STRUCT: 0.60,
    RECLAIM: 0.50,
    OVERSOLD: 0.45,
    FAILED_BD: 0.40,
  },

  /**
   * 見底觀察項的可靠度來源標記。
   *
   * 'prior'     = 未經回測的宣告值（現況）
   * 'backtest'  = 來自 reports/trough-backtest/latest.json
   */
  troughReliabilitySource: 'prior',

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
function toObservations(bars, trendRes, peakRes, troughRes, lastIdx, C) {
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

  /* ---- ③ 見底信號（② 的鏡像）---- */
  var troughs = (troughRes && troughRes.troughs) || [];
  for (var q = 0; q < troughs.length; q++) {
    var tr = troughs[q];
    /*
     * 與見頂同樣用 `idx`（確認日）算年齡，不用 troughIdx（真底日）。
     * 理由完全對稱：判斷是在確認日做出的。
     * 07-29 的真底，若在 08-07 才確認，它的資訊新鮮度從 08-07 起算。
     */
    var tAge = lastIdx - tr.idx;
    if (tAge > C.staleBars) continue;
    out.push({
      kind: 'trough',
      /*
       * 見底是**機會方向**。這與 peak 的 'bearish' 對稱，
       * 但要注意 resolve() 裡仍未把它當成一般的 bull 訊號處理——
       * 見底有自己的分支，理由見 resolve 的 R1 說明。
       */
      direction: 'bullish',
      idx: tr.idx,
      date: tr.date,
      age: tAge,
      fresh: tAge <= C.freshBars,
      label: tr.stageLabel || tr.stage,
      detail: tr.reason || '',
      reliability: C.troughStagePrior[tr.stage] != null ? C.troughStagePrior[tr.stage] : null,
      /*
       * immediacy：還追得上嗎。
       *
       * ── 這裡與見頂的方向相反，很容易寫錯 ────────────────────
       * 見頂：drawdownFromPeak 接近 0（還沒跌）→ immediate，
       *       已跌一段 → late（來不及了）。
       * 見底：reboundFromTrough 接近 0（還沒漲）→ immediate，
       *       已漲一段 → late（追高風險上升）。
       *
       * 兩者都是「事件發生後，價格已走了多少」。語意一致，
       * 但一個是負值、一個是正值，所以門檻符號相反。
       */
      immediacy: (tr.reboundFromTrough != null && tr.reboundFromTrough < 0.03)
        ? 'immediate' : 'late',
      /* 額外保留，供前端顯示 */
      stage: tr.stage,
      troughDate: tr.troughDate,
      troughPrice: tr.troughPrice,
      reboundFromTrough: tr.reboundFromTrough,
      /* 標記可靠度來源，讓呼叫方知道該不該引用成統計量 */
      reliabilitySource: C.troughReliabilitySource,
    });
  }

  /*
   * 排序：新的在前。同一個 age 時，見頂優先於見底，再優先於趨勢。
   *
   * 為什麼見頂優先：不對稱性。這是本模組最重要的判定前提，
   * 見下方 resolve()。
   *
   * 見底排在見頂之後但排在趨勢之前，理由是同理但方向相反：
   * 見底是「具體的低點事件」，趨勢是「方向狀態」。當兩者同時新鮮時，
   * 事件比狀態更值得先看——但兩者的方向都是 bullish，
   * 排序不影響 bias，只影響 presented 的敘事順序。
   */
  var KIND_ORDER = { peak: 0, trough: 1, trend: 2 };
  out.sort(function (a, b) {
    if (a.age !== b.age) return a.age - b.age;
    var ka = KIND_ORDER[a.kind] != null ? KIND_ORDER[a.kind] : 9;
    var kb = KIND_ORDER[b.kind] != null ? KIND_ORDER[b.kind] : 9;
    return ka - kb;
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

  /**
   * ── 分桶：見頂／見底各自獨立，不併入 bull ────────────────────
   *
   * 見底觀察項的 direction 是 'bullish'（見底是機會方向），若這裡
   * 不先用 kind 攔下來，它會落進 bull 桶，於是「見底」被當成
   * 「多頭轉折」的一種——兩者的時間尺度、確認方式、可靠度來源
   * 都不同，混在一桶會讓 R1 的「多頭 vs 見頂」變成
   * 「見底 vs 見頂」，而那是完全不同的判讀。
   *
   * 分桶也保證了既有行為不變：沒有見底訊號時，bull 桶的內容
   * 與改動前完全一致。
   */
  var bull = [];
  var bear = [];
  var peaks = [];
  var troughs = [];
  for (var j = 0; j < valid.length; j++) {
    var o = valid[j];
    if (o.kind === 'peak') peaks.push(o);
    else if (o.kind === 'trough') troughs.push(o);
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
  var freshTrough = null;
  for (var n0 = 0; n0 < troughs.length; n0++) if (troughs[n0].fresh) { freshTrough = troughs[n0]; break; }

  /* ---- R1：見頂與任何多方訊號同時新鮮 → 見頂為準 ---- */
  if (freshPeak) {
    bias = 'bearish';
    risk = C.peakRisk;
    winner = freshPeak;

    /*
     * 見頂 vs 見底：這是**新增的衝突型態**，也是本輪改動裡
     * 最需要在畫面上明說的一件事。
     *
     * 為什麼仍以見頂為準（R1 不變）：不對稱性沒有被見底改變。
     * 漏掉一個頂的損失是已實現的；錯過一個底可以再等。
     * 額外還有一個理由：見底的可靠度目前是**未經回測的先驗值**，
     * 用它去推翻一個有回測支持的見頂訊號，是用弱的證據
     * 去否決強的證據。
     */
    if (freshTrough) {
      conflicts.push({
        id: 'peak-vs-trough',
        severity: 'high',
        sides: [
          { kind: 'peak', label: freshPeak.label, date: freshPeak.date, age: freshPeak.age },
          { kind: 'trough', label: freshTrough.label, date: freshTrough.date, age: freshTrough.age },
        ],
        resolution: '以見頂訊號為準（風險優先於機會）',
        why: '同一段期間內同時出現見頂與見底，代表價格正在區間震盪而不是單向趨勢，'
          + '兩邊的訊號都在捕捉「雜訊邊界」。此時依 R1 以風險方為 bias，'
          + '但見底訊號不會被丟棄——它留在觀察清單裡，'
          + '若後續跌破該低點，它就是被否證的證據；若守住，它是反彈的起點。',
      });
    }

    if (freshBull) {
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
    }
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

    /*
     * ---- 已過生鮮期的見頂 ＋ 較新的見底 ----
     *
     * ── 這裡是本輪改動唯一真正危險的地方，判法必須說清楚 ──────
     *
     * 誘惑是「新鮮的證據決定方向」：見底是這幾根才確認的，
     * 見頂已經六根前，所以 bias 該翻多。R2（新鮮優先於過期）
     * 似乎支持這個做法。
     *
     * 但這樣做會**推翻既有的見頂判斷**，而那是本次需求明確
     * 禁止的（「確保不影響現有的見頂判斷」）。理由不只是需求，
     * 判讀上也站不住：
     *
     *   1. 見底的可靠度是**未經回測的先驗值**。用弱證據去翻轉
     *      一個有母體回測支持的訊號方向，是把證據等級搞混。
     *   2. 「見頂後出現見底」最常見的實際型態是**跌深反彈**，
     *      不是底部反轉。反彈的定義就是「在原趨勢內往回走」，
     *      把它讀成趨勢反轉，正是這種組合最容易犯的錯。
     *   3. 兩個訊號的時間尺度不同：見頂講未來數週的結構，
     *      見底講數日內的低點。用後者覆蓋前者是拿短打蓋長線。
     *
     * 所以：**方向仍偏空，見頂仍是 winner**。見底的資訊不丟棄，
     * 而是以 `peak-stale-vs-trough` 衝突的形式明列，
     * 讓使用者看到「有一個新的反轉嘗試正在進行，但還不足以改判」。
     *
     * 這與 R1 一致：風險優先於機會，而機會訊號較弱時尤其如此。
     */
    if (freshTrough) {
      reasons.push('同期間內另有較新的見底訊號（' + freshTrough.label + '，'
        + ageText(freshTrough.age) + '）。方向未因此改判：'
        + '見頂尚未過期，且見底的可靠度未經回測。'
        + '此組合在歷史上更常是「跌深反彈」而非「底部反轉」。');
      conflicts.push({
        id: 'peak-stale-vs-trough',
        severity: 'high',
        sides: [
          { kind: 'peak', label: peaks[0].label, date: peaks[0].date, age: peaks[0].age },
          { kind: 'trough', label: freshTrough.label, date: freshTrough.date, age: freshTrough.age },
        ],
        resolution: '仍以見頂訊號為準，見底列為觀察（尚未改判）',
        why: '見底較新，但見頂仍在 ' + C.staleBars + ' 根有效期內。'
          + '「見頂後見底」最常見的實際型態是跌深反彈，不是底部反轉；'
          + '且見底的型態可靠度目前是未經回測的先驗值，'
          + '不足以推翻有母體回測支持的見頂訊號。'
          + '若後續價格站上見頂前的高點，這個衝突才算被否證。',
      });
    }
  } else if (freshTrough) {
    /*
     * ── 走到這裡代表「沒有任何見頂訊號」 ────────────────────
     * 這個位置是刻意的：見底分支全部排在 peaks.length 之後，
     * 所以只要存在見頂（無論新鮮與否），見底都不可能改寫方向。
     * 「不影響既有見頂判斷」因此是結構上的保證，不是靠測試。
     */
    bias = 'bullish';
    /*
     * 風險不降到 'none'。
     *
     * 兩個理由：① 見底的可靠度是未經回測的先驗值，憑它把風險
     * 歸零，等於用沒有統計支持的證據做出最強的安全宣稱。
     * ② 「底部」只有在後續沒跌破時才成立，確認當下無法排除
     * 二次探底。維持 elevated 與 freshBull 分支一致。
     */
    risk = 'elevated';
    winner = freshTrough;
  } else if (troughs.length) {
    /*
     * 見底存在但不新鮮：與 peaks.length 分支精確對稱。
     * 同樣排在 peaks.length 之後，同樣不會覆蓋見頂。
     */
    bias = 'bullish';
    risk = 'elevated';
    winner = troughs[0];
    reasons.push('見底訊號已出現 ' + ageText(troughs[0].age)
      + '，不在最近 ' + C.freshBars + ' 根內，機會仍在但非立即。');
    if (troughs[0].reliabilitySource === 'prior') {
      reasons.push('注意：見底型態的可靠度目前為**未經回測的先驗值**，'
        + '不可當成統計機率引用。');
    }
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

  /* ---- R3 的鏡像：同向多個見底，先驗可靠度最高者代表敘述 ---- */
  if (troughs.length > 1) {
    var bestT = troughs[0];
    for (var n2 = 1; n2 < troughs.length; n2++) {
      if ((troughs[n2].reliability || 0) > (bestT.reliability || 0)) bestT = troughs[n2];
    }
    conflicts.push({
      id: 'trough-multi',
      severity: 'low',
      sides: troughs.slice(0, 4).map(function (p) {
        return { kind: 'trough', label: p.label, date: p.date, age: p.age };
      }),
      resolution: '取「' + bestT.label + '」為代表敘述（先驗可靠度最高）',
      /*
       * severity 給 low 而不是 peak-multi 的 medium，理由是證據強度不同：
       * 見頂那邊的可靠度是回測實測值，見底這邊是先驗值。
       * 用同一個嚴重度會暗示兩者證據等級相同。
       */
      why: '期間內有 ' + troughs.length + ' 個見底訊號。它們不矛盾，'
        + '但確認早晚不同（越晚確認的已反彈越多，追價風險越高），'
        + '所以全部保留，只用先驗可靠度決定標題敘述。'
        + '此處可靠度未經回測，僅供排序參考。',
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
          /*
           * 這裡原本硬寫 kind: 'trend'。改成 winner.kind 是因為
           * 現在 winner 可能是見底訊號——硬寫會讓衝突卡片把
           * 一個見底事件標成「多頭轉折」，使用者在畫面上找不到
           * 對應的標記。
           */
          { kind: winner ? winner.kind : 'trend', label: winner ? winner.label : '多頭轉折', date: winner ? winner.date : null, age: winner ? winner.age : null },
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
      reasons.push('最近 ' + C.staleBars + ' 根內沒有任何趨勢、見頂或見底訊號。'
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
    /*
     * 見底**明確不升級為 high**，即使 STRUCT 的先驗值是 0.60。
     * 因為 high 在見頂那邊代表「有母體回測的精確率撐著」，
     * 而在見底這邊只是宣告值。同一個等級標籤若對應到兩種
     * 不同的證據強度，它就失去意義。
     */

    /*
     * ── 高嚴重度衝突要降信心，但只看**見頂自己**的衝突 ────────
     *
     * 原本的寫法是 `conflicts[0].severity === 'high'`——只看第一筆。
     * 加入見底後這變成 bug：見底新增的 peak-vs-trough 可能排在
     * 前面，於是**見頂的 confidence 被見底拖低**。例如
     * 2019-03-22：見頂是「過熱噴出」（回測 69%，該給 high），
     * 卻因為同一天有個「結構修復」見底，confidence 被降到 medium。
     *
     * 那違反本次需求（不得影響現有見頂判斷），判讀上也不對：
     * 「有一個較弱的相反訊號存在」不該讓一個高精確率的見頂
     * 變得不確定——它該降低的是**方向的可信度**，而那已經
     * 反映在 bias 的取捨與 conflicts 的揭露裡了。
     *
     * 所以這裡明確排除 trough 相關的衝突。見底自己要降信心
     * 的話，是它自己的分支在處理（見底永遠不給 high）。
     */
    var TROUGH_CONFLICT_IDS = { 'peak-vs-trough': 1, 'peak-stale-vs-trough': 1, 'trough-multi': 1 };
    var hasOwnHighConflict = false;
    for (var ci = 0; ci < conflicts.length; ci++) {
      if (conflicts[ci].severity !== 'high') continue;
      if (TROUGH_CONFLICT_IDS[conflicts[ci].id]) continue;
      hasOwnHighConflict = true;
      break;
    }
    if (hasOwnHighConflict) {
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
    counts: { bullish: bull.length, bearish: bear.length, peak: peaks.length, trough: troughs.length, fresh: fresh.length },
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
 * @param {object} [o.troughCfg]   見底參數覆寫（不給＝用 TroughCore 預設）
 * @param {number} [o.score]       analyzer 的 0–100 分（可選）
 * @param {string} [o.scoreLevel]  analyzer verdict 的 level（可選）
 * @param {object} [o.cfg]         本模組參數覆寫
 * @returns {object}
 */
function build(o) {
  /*
   * ── 入口正規化：同時接受「陣列」與「{bars}」兩種呼叫形式 ──────────
   *
   * 歷史遺留造成的雙重標準，必須在這裡收斂，而不是去改呼叫端：
   *
   *   public/app.js:2550        SB.build({ bars: full })      ← 物件
   *   scripts/lib-run-one-signal.cjs:51  SB.build({ bars })   ← 物件
   *   server.js:482             sb.build(daily, {symbol})     ← 陣列
   *   server.js:586             sb.build(daily, {symbol})     ← 陣列
   *
   * 陣列沒有 `.bars` 屬性，於是 `opts.bars` 是 undefined → bars 變 [] →
   * 直接命中下面「序列為空」的 early return。回傳 ok:false，所有信號歸零。
   *
   * ── 為什麼這個 bug 存活了這麼久 ──────────────────────────
   * 因為它的失效**完全靜音**：
   *   · build() 不拋錯，只是回一個 ok:false 的空結果
   *   · server.js 的兩處呼叫端都用 `bundle.peaks || []` 兜底，
   *     undefined 變成空陣列，連 TypeError 都沒有
   *   · 前端 K 線圖自己用正確寫法算過一遍，所以**圖上有箭頭**
   *
   * 結果就是：使用者看到的一切都正常，只有兩處默默壞掉——
   * AI 委員會的量化上下文（signals 全歸零，模型看不到任何信號），
   * 以及伺服器重繪的委員會圖表（一個箭頭都不畫）。
   *
   * 選擇在入口吸收兩種形式、而不是改呼叫端，理由是：這個函式的
   * 參數形式已經有兩個正確用法在流通，再要求呼叫端記住「要包一層」
   * 只是把同一個坑留給下一個人。入口認得陣列，就不會再有人踩。
   *
   * 判定方式用 Array.isArray 而不是 `o.bars === undefined`：
   * 後者無法區分「傳了物件但沒帶 bars」與「傳了陣列」，
   * 那兩種情況的錯誤訊息應該不同（前者是呼叫端真的漏了資料）。
   */
  var opts;
  if (Array.isArray(o)) {
    /* 第二個參數（若有的話）仍然有效：sb.build(daily, { symbol }) */
    opts = Array.prototype.slice.call(arguments, 1)[0] || {};
    opts = Object.assign({}, opts, { bars: o });
  } else {
    opts = o || {};
  }
  var C = mergeCfg(BUNDLE_DEFAULTS, opts.cfg);
  var bars = Array.isArray(opts.bars) ? opts.bars : [];

  var TC = trendCore();
  var PC = peakCore();
  var TRC = troughCore();

  /*
   * 空結果也帶 peaks / troughs：呼叫端一律讀得到陣列。
   * 若這裡漏掉，呼叫端的 `bundle.peaks || []` 會兜出一個新陣列，
   * 看起來沒問題，但「欄位不存在」與「欄位是空陣列」在下游
   * 是兩種語意——前者會讓 JSON 序列化時整個鍵消失。
   */
  var empty = {
    ok: false, note: '', bars: bars.length, asOf: null,
    observations: [], conflicts: [], bias: 'neutral', risk: 'none',
    confidence: 'low', reasons: [], sources: null, counts: null, cfg: C,
    peaks: [], troughs: [],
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

  /*
   * 見底核心缺席時 troughRes 為 null，後續 troughs 一律為空陣列，
   * 判定鏈會逐字走回改動前的路徑。這是「不影響既有見頂判斷」
   * 在程式結構上的保證：不是靠測試比對，而是靠分支不存在。
   */
  var troughRes = null;
  if (TRC && typeof TRC.computeTroughs === 'function') {
    troughRes = TRC.computeTroughs(bars, opts.troughCfg);
  }

  var lastIdx = bars.length - 1;
  var lastBar = bars[lastIdx];
  var price = lastBar && lastBar.c != null ? lastBar.c : null;

  var obs = toObservations(bars, trendRes, peakRes, troughRes, lastIdx, C);
  var verdict = resolve(obs, opts.scoreLevel || null, C);

  /*
   * ── 從 observations 派生 peaks / troughs ─────────────────────
   *
   * build() 原本只回 observations（用 kind 區分的混合陣列），但
   * server.js 的兩處呼叫端都在讀 `bundle.peaks` 與 `bundle.troughs`
   * ——那兩個鍵從來就不存在，所以永遠讀到 undefined。
   *
   * 這是第二層 bug，與上面入口的參數問題是獨立的：就算參數餵對，
   * `bundle.peaks || []` 依然會兜出空陣列。
   *
   * 為什麼現在補在出口而不是去改呼叫端：
   *   「用 kind 區分的單一列表」在內部很好用（排序、衝突偵測都
   *   需要跨類型一起看），但對外呼叫端要的是「只要見底」這種
   *   分類視角。與其讓每個呼叫端自己寫 filter，不如在邊界提供。
   *
   * 為什麼是派生而不是另存一份：
   *   兩份資料源遲早會不同步。observations 是唯一真相，
   *   peaks/troughs 只是它的投影，每次 build 時重新投影即可。
   *
   * ⚠ 這裡刻意**不**包含已被 staleBars 過濾掉的舊信號。
   *   observations 是「現在還有效的觀察項」，10 根前的見頂
   *   不在裡面是正確的——它的資訊已經過期。若有人需要完整歷史，
   *   應該直接呼叫 peak-core / trough-core，而不是從 bundle 撈。
   */
  function pickObservations(kind) {
    var out = [];
    for (var i = 0; i < obs.length; i++) {
      if (obs[i] && obs[i].kind === kind) out.push(obs[i]);
    }
    return out;
  }

  /*
   * 「來源健康度」必須一起回。
   *
   * 若趨勢核心因資料不足而 ok:false，但見頂核心有結果，
   * 那麼整合結果的方向完全由見頂決定——這時候如果不揭露
   * 「趨勢那一半其實沒算出來」，使用者會以為是「兩邊都看過了，
   * 結論偏空」。那是把「缺一半資料」誤讀成「有一致結論」。
   *
   * 見底同理，且它多一層風險：見底的可靠度是未經回測的先驗值。
   * 若不把 reliabilitySource 一起回，前端與 LLM 會把它當成
   * 與見頂同級的實測統計量引用——那是本專案最不想要的錯誤。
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
    trough: {
      /**
       * 注意：trough.ok 為 false **不算 partial**（不影響 bundle.ok）。
       * 見底是後加的可選能力，它缺席時舊有判讀仍然完整有效。
       * 若把它算進 partial，任何尚未更新靜態檔的環境都會讓整個
       * 面板變成 ok:false，那是把「少一個新功能」誤報成「壞了」。
       */
      ok: !!(troughRes && troughRes.ok),
      optional: true,
      note: troughRes
        ? ((troughRes && troughRes.note) || '')
        : '見底核心未載入（/lib/trough-core.js）',
      signals: (troughRes && troughRes.troughs) ? troughRes.troughs.length : 0,
      /* 見底型態可靠度的來源。'prior' = 未經回測，引用時必須標明。 */
      reliabilitySource: C.troughReliabilitySource,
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
    /*
     * 分類投影。順序與 observations 一致（新的在前），
     * 呼叫端若需要「最近一個」直接取 [0]，
     * 不需要再自己排序——排序規則留在 toObservations 一處。
     */
    peaks: pickObservations('peak'),
    troughs: pickObservations('trough'),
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
    } else if (w.kind === 'trough') {
      /*
       * 與見頂對稱的一段，差別在「已反彈」是正數。
       * 這一行的存在本身就是給 LLM 的欄位對照表：
       * 它在敘述裡引用底部價位時，不該把 rebound 寫成回撤。
       */
      lines.push('  真底：' + w.troughDate + '，谷值 ' + px(w.troughPrice)
        + '，確認時已反彈 ' + (w.reboundFromTrough != null
          ? (w.reboundFromTrough * 100).toFixed(1) + '%' : '未知'));
    }
  }

  /*
   * 見底訊號的可靠度警語。
   *
   * 這一段是刻意寫進 prompt 的，不是給人看的裝飾。
   * LLM 看到「可靠度 0.60」會理所當然地寫成「六成機率見底」，
   * 而那個數字是宣告值。不寫這段，模型就會替一個猜的數字
   * 加上統計學的語氣。
   */
  if (b.sources && b.sources.trough && b.sources.trough.ok
      && b.sources.trough.reliabilitySource === 'prior' && b.counts && b.counts.trough > 0) {
    lines.push('');
    lines.push('補充：見底訊號的型態可靠度為**未經回測的先驗值**，'
      + '不可當成精確率或機率引用。可以說「這個型態通常較可靠」，'
      + '不可以說「有 60% 機率」。若你的結論依賴見底訊號，'
      + '請在「研究覆蓋」段落說明這個限制。');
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

  if (b.sources && b.sources.trough && !b.sources.trough.ok) {
    lines.push('');
    lines.push('· 見底訊號不可用：' + (b.sources.trough.note || '未知原因')
      + '（此為可選訊號源，其餘判讀不受影響，但不得聲稱已檢查底部反轉）');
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
