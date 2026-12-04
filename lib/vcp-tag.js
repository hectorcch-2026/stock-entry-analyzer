/*
 * 跳空突破標記 —— 把 lib/vcp.js 的判定接進選股結果
 * =====================================================================
 *
 * 這個模組只做一件事：把「跳空突破判定」轉成「選股表格上的一個標記
 * 加一個分數」。它不改變任何選股條件，也不參與 Gate 或 aiScore。
 *
 * ⚠ 命名消歧義（2026-12）：本模組過去叫「VCP 突破標記」，現改稱
 *   「跳空突破」。它的判定其實是「跳空 ≥2.5% + RVOL ≥1.8x +
 *   CLV ≥0.80 + BBW 分位 <15%」，與 v3.0 型態層真正的 VCP
 *   （ATR/箱體收縮後樞軸突破，lib/pattern-core.js）是兩套不同策略。
 *   兩者過去都顯示「VCP」，會在同一列出現兩個「VCP」徽章。
 *   模組檔名與欄位名不變（已進歷史帳本），只改顯示文字。
 *
 * ── 為什麼要獨立成一個檔，而不是塞進 screener 或 analyzer ──────────
 *
 * ① 它必須能被單獨測試。標記規則的正確性（誰該被標、誰不該）是這次
 *    需求的核心，混進 1815 行的 screener 就沒辦法逐條驗證。
 *
 * ② 它有一個與選股完全相反的性質：**選股要「離買區近」，跳空突破
 *    要「離起漲點遠」**。把兩者寫在同一個函式裡，下一個人一定會
 *    不小心讓某個判斷影響另一個。
 *
 * ③ 它可以被關掉。跳空突破不是所有人都想看的東西，而且它的有效性
 *    高度集中在 2023–2024（見 lib/vcp.js 的 PRESETS 說明）。
 *    獨立模組讓「不啟用」是一個明確的狀態，而不是一堆 if。
 *
 * ── 與 lib/vcp.js、lib/vcp-pool.js 的分工 ─────────────────────────
 *
 *   lib/vcp.js       特徵計算 + 三模組判定（Setup/Trigger/Confirmation）
 *   lib/vcp-pool.js  硬門檻資格 + 池內排序（產生「候選池」清單）
 *   本檔             把判定結果轉成「選股列上的標記 + 0–100 分」
 *
 * 三者共用同一套門檻常數（VCP / PRESETS），不各自複製一份數字。
 * 這是刻意的：門檻若在兩處定義，調了一處忘了另一處，就會出現
 * 「候選池說合格、選股頁說不合格」這種無法解釋的矛盾。
 */
'use strict';

const vcpCore = require('./vcp');

/* ============================================================
   標記狀態
   ============================================================ */

/**
 * 標記的四種狀態。**不是布林值**，因為「沒有標記」有兩種完全不同的原因。
 *
 *   'hit'        —— 四條門檻全數成立，是跳空突破
 *   'near'       —— 差一條（且只差一條），型態接近但未成立
 *   'miss'       —— 明確不成立（有條件算出數值且未達標）
 *   'unknown'    —— 資料不足，無法判定（不是「不成立」）
 *   'off'        —— 未啟用
 *
 * ── 為什麼要區分 'miss' 與 'unknown' ────────────────────────────
 *
 * 這是 lib/vcp.js 從第一行就在強調的事，但到了「顯示層」特別容易
 * 被壓成布林。新上市股只有 150 根 K 線，算不出 139 根的 BBW 百分位，
 * 它的狀態是「我們不知道」，不是「它不合格」。
 *
 * 若顯示成「未命中」，使用者會以為這檔被檢查過且不合格——
 * 而真相是它根本沒被檢查。這個差別在回測統計裡會系統性低估新股。
 *
 * ── 'near' 為什麼值得單獨一態 ─────────────────────────────────
 *
 * 實測 51.6 萬個點位只有 74 次突破（0.014%）。若只標 'hit'，
 * 選股頁幾乎永遠看不到任何標記，使用者會認為功能壞了。
 * 'near'（差一條）提供一個「這裡有東西正在成形」的訊號，
 * 且它明確不是突破——不會被誤讀成買進理由。
 */
const MARK_STATE = {
  HIT: 'hit',
  NEAR: 'near',
  MISS: 'miss',
  UNKNOWN: 'unknown',
  OFF: 'off',
};

/* ============================================================
   分數口徑
   ============================================================ */

/**
 * 規則符合度權重（0–100 分）。
 *
 * ── 這不是「勝率」也不是「預期報酬」，是「符合程度」──────────────
 *
 * 區分這兩件事很重要：勝率需要樣本外驗證，而目前符合條件的樣本
 * 只有 n=12（f60 中位 +28.9%）。用 12 筆算出來的勝率貼在 500 檔
 * 的畫面上，等於用一個統計上站不住的數字去影響決策。
 *
 * 所以這裡算的是「這個型態有多標準」：四條門檻各自超出多少。
 * 它是**可解釋的、可重算的、不宣稱預測能力**的。
 *
 * ── 為什麼是這四個權重 ───────────────────────────────────────
 *
 * 依「該指標在型態定義中的角色」分配，不是依回測相關係數：
 *
 *   gapPct  35 —— 跳空是「突破」的定義本身。沒有跳空就只是盤中拉升，
 *                那是完全不同的現象（案例研究：跳空代表隔夜資訊事件，
 *                盤中拉升多半是資金推動，續航性不同）。
 *   rvol    30 —— 量能確認。沒有量的突破是最常見的假突破，權重次高。
 *   clv     25 —— 收盤位置。收在當日高點附近代表買方掌控到收盤，
 *                收在低點則是「開高走低」，那是失敗的突破。
 *   bbwPct  10 —— 前置壓縮。它是「事前」條件，重要性高但**可觀測性差**
 *                （需要 139 根歷史），且實測中三條壓縮條件同時要求
 *                會讓樣本歸零。給 10 分是「有加分但不主導」。
 *
 * 四者合計 100。這組權重沒有做過最佳化，也不該做——
 * 一旦用報酬最佳化它，它就變成一個在 n=12 上過擬合的參數。
 */
const SCORE_WEIGHTS = {
  gapPct: 35,
  rvol: 30,
  clv: 25,
  bbwPct: 10,
};

/**
 * 各項的「滿分點」——數值到這裡就給滿分，超過不再加分。
 *
 * ── 為什麼要有上限，而不是線性一直往上 ──────────────────────────
 *
 * 跳空 20% 不會比跳空 8% 更可靠，只代表當天有更極端的事件。
 * 實測 ≥8 ATR 的樣本只有 2 個，且那是最容易劇烈回檔的位置。
 * 讓分數隨極端值無限上升，等於獎勵最危險的情況。
 *
 * 上限的訂法：取實測分佈的 p90 附近（跳空 p90 = 7.66%，
 * 見 490 檔 × 5 年回測）。到那裡就滿分，再上去不加。
 */
const SCORE_FULL = {
  gapPct: 0.06,    // 6% 跳空給滿分（實測 p90 = 7.66%，但多數落在 2.5–5%）
  rvol: 3.0,       // 3.0 倍量給滿分（1.8 是門檻，2.5–3 已是強量）
  clv: 1.0,        // CLV 最大就是 1（收在最高價）
  bbwPct: 0.0,     // BBW 分位 0（歷史最窄）給滿分
};

/** 低於門檻不給分，等於「不符合」——與 HARD_FILTERS 的門檻一致，不重複定義 */
function thresholdOf(key) {
  const map = {
    gapPct: vcpCore.VCP.gapMin,
    rvol: vcpCore.VCP.rvolMin,
    clv: vcpCore.VCP.clvMin,
    bbwPct: vcpCore.VCP.bbwPctMax,
  };
  return map[key];
}

/**
 * 單項分數：把「數值 → 門檻 → 滿分點」映射到 0–1。
 *
 * 低於門檻 → 0（不符合就是 0，不給同情分）
 * 門檻 → 0
 * 滿分點 → 1
 * 之間線性
 *
 * 為什麼低於門檻直接 0 而不是繼續線性往下：
 * 一個跳空 2% 的標的（未達 2.5% 門檻）不是「比較差的突破」，
 * 它根本**不是突破**。給它 0.2 分會讓總分看起來「只差一點」，
 * 而事實是差了一整個類別。
 */
function featureScore(key, value) {
  if (!Number.isFinite(value)) return null;
  const lo = thresholdOf(key);
  const hi = SCORE_FULL[key];
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return null;

  // bbwPct 與其他三項方向相反：越小越好
  const rising = key !== 'bbwPct';

  if (rising) {
    if (value <= lo) return 0;
    if (value >= hi) return 1;
    if (hi <= lo) return 1;
    return (value - lo) / (hi - lo);
  }
  // bbwPct：門檻是上限（< 0.15），滿分是 0（歷史最窄）
  if (value >= lo) return 0;
  if (value <= hi) return 1;
  return (lo - value) / (lo - hi);
}

/* ============================================================
   主入口
   ============================================================ */

/**
 * 對一檔標的算出 VCP 標記。
 *
 * @param {Array} candles 完整日線（含當日）。至少需要 200 根才算得完整，
 *                        不足時仍會回傳結果，但狀態多半是 'unknown'。
 * @param {object} [opts]
 * @param {boolean} [opts.enabled=true]  false 時直接回 'off'
 * @param {string}  [opts.preset]        'empirical'（預設）或 'spec'
 * @returns {object|null} null 只在 completely 無資料時回傳
 */
function evaluate(candles, opts = {}) {
  const enabled = opts.enabled !== false;
  if (!enabled) {
    return {
      state: MARK_STATE.OFF,
      hit: false,
      near: false,
      score: null,
      label: '未啟用',
      tone: 'off',
      reasons: [],
      breakdown: [],
      thresholds: null,
      preset: null,
      setupDate: null,
      date: null,
      conditionsMet: 0,
      conditionsTotal: 4,
      missing: [],
    };
  }

  if (!Array.isArray(candles) || candles.length < 30) {
    return {
      state: MARK_STATE.UNKNOWN,
      hit: false,
      near: false,
      score: null,
      label: '資料不足',
      tone: 'unknown',
      reasons: ['K 線不足 30 根，無法計算 VCP 特徵'],
      breakdown: [],
      thresholds: null,
      preset: opts.preset || 'empirical',
      setupDate: null,
      date: null,
      conditionsMet: 0,
      conditionsTotal: 4,
      missing: ['candles'],
    };
  }

  /*
   * 用最後一根做判定。
   *
   * 為什麼用 features + classify 而不是 evaluate()：
   * lib/vcp.js 的 evaluate() 會自動把「次日確認」算進去，但選股是
   * **當日**在做的事——當天收盤時還不知道明天會不會回補缺口。
   * 用 evaluate() 等於偷看未來，而且會讓同一檔在盤後被標記、
   * 隔天可能又消失（因為次日資料進來了、判定變了）。
   * 這裡明確只用當根，讓標記在當天是穩定的。
   */
  const i = candles.length - 1;
  let f;
  try {
    f = vcpCore.features(candles, i, {});
  } catch (e) {
    return {
      state: MARK_STATE.UNKNOWN,
      hit: false,
      near: false,
      score: null,
      label: '計算失敗',
      tone: 'unknown',
      reasons: ['特徵計算失敗：' + e.message],
      breakdown: [],
      thresholds: null,
      preset: opts.preset || 'empirical',
      setupDate: null,
      date: null,
      conditionsMet: 0,
      conditionsTotal: 4,
      missing: [],
    };
  }
  if (!f) {
    return {
      state: MARK_STATE.UNKNOWN,
      hit: false,
      near: false,
      score: null,
      label: '無法判定',
      tone: 'unknown',
      reasons: ['無法從現有 K 線算出 VCP 特徵'],
      breakdown: [],
      thresholds: null,
      preset: opts.preset || 'empirical',
      setupDate: null,
      date: null,
      conditionsMet: 0,
      conditionsTotal: 4,
      missing: [],
    };
  }

  const preset = opts.preset || 'empirical';
  /*
   * empirical preset 只把 4 條當淘汰條件（gap/rvol/clv/bbw）。
   * 這與 lib/vcp-pool.js 的 HARD_FILTERS 完全一致——同一個型態定義
   * 不該在兩個地方有兩套門檻。
   */
  const cls = vcpCore.classify(f, { preset });

  /*
   * 只取這四條，且**只取 trigger 裡的 gap/clv/rvol 與 setup 裡的 bbwPct**。
   *
   * 為什麼不直接用 cls.verdict：
   * cls 的 verdict 在 'spec' preset 下會要求 atrRatio / maSqueeze /
   * volDryUp / trendOk 全部成立——那組實測通過率為 0（14,160 天裡
   * 一天都沒有）。用它當標記會讓標記永遠不出現。
   * 而 empirical preset 的 verdict 雖然只要求四條，但它把條件散在
   * setup 與 trigger 兩個陣列裡，直接遍歷會漏掉「這條是哪一類」的資訊。
   *
   * 所以這裡明確列出四條，順序與權重表一致。
   */
  const pick = (arr, key) => (arr || []).find((x) => x.key === key) || null;
  const rows = [
    { key: 'gapPct', c: pick(cls.trigger, 'gapPct') },
    { key: 'rvol', c: pick(cls.trigger, 'rvol') },
    { key: 'clv', c: pick(cls.trigger, 'clv') },
    { key: 'bbwPct', c: pick(cls.setup, 'bbwPct') },
  ];

  const missing = rows.filter((r) => !r.c || r.c.state === 'unknown').map((r) => r.key);
  const failed = rows.filter((r) => r.c && r.c.state === 'fail').map((r) => r.key);
  const met = rows.filter((r) => r.c && r.c.state === 'pass').length;

  /*
   * 分數計算。
   *
   * 缺值項目從分母移除後重新正規化——與 lib/vcp-pool.js 的 rankScore
   * 同一套處理。理由也一樣：缺一項不該讓總分被結構性壓低，
   * 那會讓「算不出來」看起來像「比較差」。
   *
   * 但這裡有一個額外限制：**四項中缺超過兩項就不給分**。
   * 只憑一項算出來的分數不是「不完整」，是沒有意義。
   */
  const breakdown = rows.map((r) => {
    const val = r.c ? r.c.value : null;
    const sc = featureScore(r.key, val);
    return {
      key: r.key,
      label: r.c ? r.c.label : r.key,
      value: Number.isFinite(val) ? val : null,
      threshold: r.c ? r.c.threshold : thresholdOf(r.key),
      pass: r.c ? r.c.pass === true : null,
      state: r.c ? r.c.state : 'unknown',
      score: sc,
      weight: SCORE_WEIGHTS[r.key],
      display: r.c && r.c.display ? r.c.display : null,
    };
  });

  let score = null;
  if (missing.length <= 2) {
    let num = 0;
    let den = 0;
    for (const b of breakdown) {
      if (b.score != null) {
        num += b.score * b.weight;
        den += b.weight;
      }
    }
    if (den > 0) score = +((num / den) * 100).toFixed(1);
  }

  /*
   * 狀態判定。順序刻意如此：
   *   1. 全部成立 → hit
   *   2. 有明確失敗 → 看差幾條決定 near 還是 miss
   *   3. 沒失敗但有缺值 → unknown
   *
   * 為什麼「差一條」也算 near 而不是 miss：
   * 型態是連續形成的，今天差一條、明天可能就成立。
   * 把它標成 miss 會讓使用者以為「這檔被判死刑」，但它很可能
   * 只是還沒到。near 明確表達「接近但未成立」，不誤導也不丟資訊。
   */
  let state;
  if (failed.length === 0 && missing.length === 0) {
    state = MARK_STATE.HIT;
  } else if (failed.length === 1 && missing.length === 0) {
    state = MARK_STATE.NEAR;
  } else if (failed.length === 0 && missing.length > 0) {
    state = MARK_STATE.UNKNOWN;
  } else {
    state = MARK_STATE.MISS;
  }

  /*
   * 標籤與色調。
   *
   * ⚠ 刻意不用「買進」「進場」「機會」這類字。
   * 突破是「型態成立」，不是「該買」。這個模組只回答型態，
   * 進場決策屬於 Gate + 風控層。用詞一旦鬆動，標記就會被當成訊號。
   *
   * ⚠ 命名消歧義（2026-12）：標籤由「VCP 突破」改為「跳空突破」。
   *   原因：v3.0 型態層另有一個真正的「VCP」（波動收縮突破），
   *   本模組的「VCP」其實是**跳空 + 放量**策略，兩者判定完全不同。
   *   兩個都叫 VCP 會在同一列上出現兩個「VCP」徽章，使用者無法分辨。
   *   底層欄位名（vcpState / vcpLabel 等）不改，以免破壞歷史帳本相容性。
   */
  const label = state === MARK_STATE.HIT ? '跳空突破'
    : state === MARK_STATE.NEAR ? '跳空接近'
      : state === MARK_STATE.UNKNOWN ? '跳空未判定'
        : '';

  const tone = state === MARK_STATE.HIT ? 'hit'
    : state === MARK_STATE.NEAR ? 'near'
      : state === MARK_STATE.UNKNOWN ? 'unknown'
        : 'miss';

  /* 只有 hit 與 near 需要理由；miss 給理由會讓表格充滿負面文字 */
  const reasons = [];
  if (state === MARK_STATE.HIT) {
    reasons.push('四條門檻全數成立：跳空、相對量、收盤位置、布林寬度分位');
  } else if (state === MARK_STATE.NEAR) {
    const failLabels = breakdown.filter((b) => b.state === 'fail')
      .map((b) => b.label + '（' + (b.display || b.value) + '，需 ' + (b.threshold != null ? b.threshold : '—') + '）');
    reasons.push('僅差 1 條未達標：' + failLabels.join('、'));
  } else if (state === MARK_STATE.UNKNOWN) {
    reasons.push('有 ' + missing.length + ' 條因歷史資料不足無法計算，不做判定');
  }

  return {
    state,
    hit: state === MARK_STATE.HIT,
    near: state === MARK_STATE.NEAR,
    score,
    label,
    tone,
    reasons,
    breakdown,
    thresholds: cls.thresholds,
    preset,
    setupDate: f.setupDate || null,
    date: f.date || null,
    conditionsMet: met,
    conditionsTotal: 4,
    missing,
    /* 供前端顯示「差哪一條」 */
    failedKeys: failed,
  };
}

module.exports = {
  MARK_STATE,
  SCORE_WEIGHTS,
  SCORE_FULL,
  featureScore,
  thresholdOf,
  evaluate,
};
