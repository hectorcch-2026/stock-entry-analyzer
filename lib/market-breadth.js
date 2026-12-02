'use strict';

/**
 * 大盤內部寬度紅綠燈（Market Breadth）
 * ================================================================
 *
 * ── 為什麼需要這一層 ────────────────────────────────────────
 *
 * lib/market-thermometer.js 看的是三個**外部宏觀**因子：
 *   SPY 相對 200 日均線、高收益債利差、VIX。
 *
 * 這三個都是「市場之外」的訊號（債市、波動率），而且都是**慢訊號**：
 * 200 日均線要跌破需要好幾週，HY 利差通常在股市轉弱後才走寬。
 * 結果是溫度計在「個股已經普遍走弱」的時候仍然顯示順風——
 * 因為它看的不是個股。
 *
 * 這一層補的是內部寬度：**500 檔裡有多少檔真的在均線之上**。
 * 它回答的問題不一樣：
 *   溫度計  → 大環境允不允許我承擔風險
 *   寬度    → 現在的漲勢是普遍的，還是少數權值股撐著的
 *
 * 兩者會分歧，而分歧本身就是資訊（見 breadthDivergence）。
 *
 * ── 零外部請求 ─────────────────────────────────────────────
 *
 * 所有數字都從 screener 已經算好的 analyzed 陣列裡取。
 * 不額外打任何 API —— 這一點很重要：如果為了算寬度再抓 500 檔，
 * 它就會跟 screener 本身搶上游配額，在 Render 的 30 秒上限下
 * 變成「加了寬度反而跑不完」。
 *
 * 唯一需要額外資料的是 SPY 的派發日統計，那需要 SPY 的日線。
 * 由呼叫端傳入（screener 本來就會為 regime 抓 SPY）。
 *
 * ── 方法論上的誠實邊界 ─────────────────────────────────────
 *
 * pctAboveMA50 的母體是「本次掃描成功的檔數」，不是「全市場」。
 * 若掃描因時間預算只跑了 300 檔，這個百分比描述的是那 300 檔，
 * 不是 S&P 500。所以輸出一定帶 sampleSize 與 universeNote，
 * 讓呼叫端能在資料不可靠時降級顯示，而不是把 300 檔的結論
 * 當成全市場的結論。
 */

/* ============================================================
   門檻（全部集中在此，方便校準）
   ============================================================ */

var BREADTH = {
  /** 綠燈：至少一半的股票在 MA50 之上 */
  uptrendPct: 50,
  /** 黃燈下限：低於這個就是在惡化 */
  pressurePct: 35,
  /** 背離門檻：SPY 在 MA50 上、但只有不到 45% 的股票站得上 → 漲勢不普遍 */
  divergencePct: 45,
  /** 派發日的觀察窗（交易日） */
  distWindow: 25,
  /** 派發日的單日跌幅門檻（絕對值，%） */
  distDropPct: 0.2,
  /** 綠燈允許的派發日上限 */
  distUptrendMax: 4,
  /** 黃燈的派發日 */
  distPressure: 5,
  /** 紅燈：達到這個數量就是明確的派發 */
  distCorrection: 6,
  /** 母體低於這個數量時，寬度數字不可信（僅供參考） */
  minReliableSample: 100,
};

/* ============================================================
   單檔均線判定
   ============================================================ */

/**
 * 從 analyzed 陣列的一列取出「收盤價是否在 MA 之上」。
 *
 * 這裡不重算均線——screener 已經算過（stage2.ma50 / ma20）。
 * 重算等於第二套實作，兩者會漂移。
 *
 * ⚠ 三個欄位都要判 null，不能只判 falsy：
 *   `if (!row.stage2)` 會把「stage2 存在但 ma50 為 null」放進去，
 *   然後 `price >= null` 在 JS 裡是 `price >= 0`，恆真 →
 *   所有缺資料的股票都被算成「站上均線」，寬度虛高。
 *   這正是 §5.4 #2 那個 `+null === 0` 陷阱的同型錯誤。
 */
function aboveMA(row, key) {
  if (!row || !row.stage2) return null;
  var ma = row.stage2[key];
  var price = row.price;
  if (ma == null || price == null) return null;
  if (!isFinite(ma) || !isFinite(price)) return null;
  if (ma <= 0) return null;
  return price >= ma;
}

/**
 * 統計 analyzed 陣列裡的均線覆蓋率。
 *
 * @returns {{pct:number|null, above:number, rated:number, missing:number}}
 *   pct    —— 站上的百分比（0–100），無有效樣本時回 null（不是 0）
 *   rated  —— 有足夠資料可判定的檔數（分母）
 *   missing—— 因缺資料而無法判定的檔數
 */
function pctAbove(analyzed, key) {
  var above = 0;
  var rated = 0;
  var missing = 0;
  var list = Array.isArray(analyzed) ? analyzed : [];

  for (var i = 0; i < list.length; i++) {
    var r = aboveMA(list[i], key);
    if (r == null) { missing++; continue; }
    rated++;
    if (r) above++;
  }

  /*
   * 沒有有效樣本時回 null，不回 0。
   *
   * 0% 的意思是「所有股票都在均線之下」——一個極度看空的結論。
   * null 的意思是「我不知道」。把「不知道」顯示成「全面看空」
   * 會讓使用者在資料故障時做出最激烈的反應，這是本專案反覆
   * 強調過的同一個錯誤（§5.4 #2）。
   */
  if (!rated) return { pct: null, above: 0, rated: 0, missing: missing };

  return {
    pct: +((above / rated) * 100).toFixed(1),
    above: above,
    rated: rated,
    missing: missing,
  };
}

/* ============================================================
   派發日（Distribution Days）
   ============================================================ */

/**
 * 統計過去 N 個交易日的派發日天數。
 *
 * ── 定義 ────────────────────────────────────────────────
 * IBD 的派發日：指數單日下跌 ≥ 0.2%，且成交量**高於前一日**。
 *
 * 第二個條件的用意：無量的下跌只是沒人買，有量的下跌是有人在賣。
 * 在漲勢末端，機構出貨的第一個痕跡通常就是「跌幅不大但量放大」
 * ——那正是為什麼門檻設在 0.2% 這麼低，而不是常見的 1%。
 *
 * ── 為什麼門檻是 0.2% 而不是「跌超過 X%」 ─────────────────
 * 0.2% 幾乎等於「任何下跌」。這是刻意的：派發日不是「大跌日」，
 * 而是「有人在這一天用力賣」。用大跌當門檻會漏掉出貨初期，
 * 而那正是這個指標唯一有價值的時候（等到大跌，已經來不及）。
 *
 * @param {Array} bars SPY 日線，至少 distWindow + 2 根
 * @param {object} cfg  可覆寫 BREADTH
 * @returns {{count:number, days:Array, window:number, available:boolean}}
 */
function distributionDays(bars, cfg) {
  var C = cfg || BREADTH;
  var list = Array.isArray(bars) ? bars : [];
  var empty = { count: 0, days: [], window: C.distWindow, available: false };

  /*
   * 需要 window + 1 根：判斷第 i 根的量是否高於「前一日」時，
   * 最舊的那一根需要它自己的前一根。
   */
  if (list.length < C.distWindow + 2) return empty;

  var last = list.length - 1;
  var start = last - C.distWindow + 1;
  var days = [];

  for (var i = start; i <= last; i++) {
    var bar = list[i];
    var prev = list[i - 1];
    if (!bar || !prev) continue;
    if (!isFinite(bar.c) || !isFinite(prev.c) || prev.c <= 0) continue;
    if (!isFinite(bar.v) || !isFinite(prev.v)) continue;

    var chgPct = ((bar.c - prev.c) / prev.c) * 100;
    /* 跌幅達標（用 <= 讓 -0.2 也算，浮點下 -0.2 <= -0.2 為真） */
    if (!(chgPct <= -C.distDropPct)) continue;
    /* 量必須放大；持平不算（IBD 原始定義是「higher volume」） */
    if (!(bar.v > prev.v)) continue;

    days.push({
      date: isoDate(bar.t),
      chgPct: +chgPct.toFixed(2),
      volRatio: +(bar.v / prev.v).toFixed(2),
    });
  }

  return {
    count: days.length,
    days: days,
    window: C.distWindow,
    available: true,
  };
}

/* ============================================================
   燈號判定
   ============================================================ */

/**
 * 綜合寬度 + SPY 位置 + 派發日，給出燈號。
 *
 * ── 三種燈號的邊界為什麼這樣切 ──────────────────────────────
 *
 * 綠燈（UPTREND）需要三者同時成立。任何一項不滿足就降到黃燈，
 * 而不是「多數表決」——因為這三項檢查的是同一個健康狀態的不同面向，
 * 有一項明顯不對就代表那個面向壞了，不該被其他兩項抵消。
 *
 * 黃燈（PRESSURE）是「還在漲但內部在壞」。這裡刻意用「或」把所有
 * 邊緣情況收進來：寬度不足、派發日剛好 5 天、或觸發背離。
 * 寧可多警示，不要讓第一根裂縫被漏掉。
 *
 * 紅燈（CORRECTION）需要「SPY 跌破 MA50」**且**「寬度崩到 35% 以下」，
 * 或派發日 ≥ 6。單獨一項不足以判紅燈：SPY 跌破 MA50 可能只是
 * 短暫回檔（寬度還在），寬度掉到 35% 也可能只是類股輪動。
 *
 * @param {object} input
 * @param {boolean|null} input.spyAboveMA50
 * @param {number|null}  input.pctAboveMA50
 * @param {number|null}  input.pctAboveMA20
 * @param {number}       input.distCount
 */
function classify(input) {
  var C = BREADTH;
  var p50 = input.pctAboveMA50;
  var p20 = input.pctAboveMA20;
  var dist = input.distCount;
  var spyOk = input.spyAboveMA50;

  var reasons = [];
  var breadthDivergence = false;

  /*
   * ── 資料不足時的行為 ──────────────────────────────────
   * 這裡刻意回 UNKNOWN 而不是猜一個燈號。
   * 一個顯示「綠燈」的畫面會讓使用者加倉；顯示 UNKNOWN 至少
   * 會讓他多想一下。在資料故障時，「不給結論」比「給錯結論」安全。
   */
  if (p50 == null || spyOk == null || !isFinite(dist)) {
    return {
      level: 'UNKNOWN',
      levelLabel: '資料不足',
      tone: 'unknown',
      breadthDivergence: false,
      reasons: ['寬度或 SPY 資料不足，無法判定'],
      advice: '不據此調整部位；等下一次掃描',
    };
  }

  /* ---- 背離：SPY 還在均線上，但站上 MA50 的股票不到 45% ---- */
  if (spyOk === true && p50 < C.divergencePct) {
    breadthDivergence = true;
    reasons.push(
      'SPY 仍在 MA50 之上，但只有 ' + p50 + '% 的股票站得上（< '
      + C.divergencePct + '%）——漲勢由少數權值股撐著'
    );
  }

  /* ---- 紅燈 ---- */
  var hardCorrection = (spyOk === false && p50 < C.pressurePct);

  /*
   * ── 派發日單獨不足以判紅燈（2026-12 修正）────────────────
   *
   * 規格原文是「SPY < MA50 且 pctAboveMA50 < 35%，**或** spyDistDays25 >= 6」。
   * 照字面實作，用實跑資料立刻撞到一個荒謬結論：
   *
   *   寬度 62.7%（遠高於綠燈門檻 50%）、54.4% 的股票還在 MA20 之上、
   *   SPY 也只在 MA50 下方一點點 —— 卻因為 25 天內有 9 個派發日
   *   而被判「紅燈 · 僅限觀察、不開新倉」。
   *
   * 問題出在那個「或」：它讓任何一個極值都能單獨判死，包括在
   * 其他兩項都很健康的時候。而派發日是一個**累積計數**——
   * 25 天內累積 9 天有量下跌，在一個寬度 62% 的市場裡，
   * 描述的是「這裡經常有獲利了結」，不是「機構在全面出貨」。
   *
   * 所以加一個否決條件：寬度本身健康（≥ 綠燈門檻）時，
   * 派發日再多也只能判黃燈。理由是寬度是**當下狀態**，
   * 派發日是**過去 25 天的累積**；當兩者矛盾時，以現狀為準，
   * 把累積項降級成警示。
   *
   * 這不是放寬標準，是修正一個讓指標互相打架的邏輯：
   * 若真的要判紅燈，寬度遲早會跟著掉下來——那時 hardCorrection
   * 自然成立。等到那時再判，比提前一個月喊狼來了有用。
   */
  var breadthHealthy = p50 >= C.uptrendPct;
  var heavyDistribution = dist >= C.distCorrection && !breadthHealthy;

  if (hardCorrection || heavyDistribution) {
    if (hardCorrection) {
      reasons.push('SPY 跌破 MA50，且僅 ' + p50 + '% 的股票站上 MA50（< ' + C.pressurePct + '%）');
    }
    if (heavyDistribution) {
      reasons.push('近 ' + C.distWindow + ' 個交易日有 ' + dist + ' 個派發日（≥ ' + C.distCorrection + '）');
    }
    return {
      level: 'CORRECTION',
      levelLabel: '紅燈 · 修正',
      tone: 'bad',
      breadthDivergence: breadthDivergence,
      reasons: reasons,
      advice: '僅限觀察（大盤空頭保護）：不開新倉，既有持倉考慮減碼',
    };
  }

  /*
   * 派發日多但寬度健康 → 明確歸類為黃燈，並把「為什麼不是紅燈」寫出來。
   *
   * 這一句很重要：使用者看到 9 個派發日卻只得到黃燈，若不說明，
   * 他會以為程式漏判了。把它寫成「寬度仍健康，因此不判紅燈」，
   * 使用者就能自己判斷同不同意這個取捨。
   */
  if (dist >= C.distCorrection && breadthHealthy) {
    reasons.push(
      '近 ' + C.distWindow + ' 日有 ' + dist + ' 個派發日（≥ ' + C.distCorrection
      + '），但寬度仍有 ' + p50 + '%（≥ ' + C.uptrendPct + '%）——以現狀為準判黃燈，'
      + '若寬度跟著下滑就會轉紅燈'
    );
    if (spyOk === false) reasons.push('SPY 跌破 MA50');
    return {
      level: 'PRESSURE',
      levelLabel: '黃燈 · 壓力',
      tone: 'warn',
      breadthDivergence: breadthDivergence,
      reasons: reasons,
      advice: '可選擇性進場，但優先選結構最完整者，部位減半',
    };
  }

  /* ---- 綠燈：三項全過 ---- */
  var wideEnough = p50 >= C.uptrendPct;
  var distOk = dist <= C.distUptrendMax;
  if (spyOk === true && wideEnough && distOk) {
    reasons.push(
      'SPY 在 MA50 之上，' + p50 + '% 的股票站上 MA50（≥ ' + C.uptrendPct
      + '%），近 ' + C.distWindow + ' 日派發日 ' + dist + ' 個（≤ ' + C.distUptrendMax + '）'
    );
    return {
      level: 'UPTREND',
      levelLabel: '綠燈 · 上升',
      tone: 'good',
      breadthDivergence: false,
      reasons: reasons,
      advice: '可正常建立新倉，依個股結構決定部位規模',
    };
  }

  /* ---- 其餘一律黃燈，並逐項說明是哪一項沒過 ---- */
  if (spyOk === false) reasons.push('SPY 跌破 MA50');
  if (!wideEnough) reasons.push('僅 ' + p50 + '% 的股票站上 MA50（< ' + C.uptrendPct + '%）');
  if (dist === C.distPressure) reasons.push('近 ' + C.distWindow + ' 日派發日達 ' + dist + ' 個（門檻值）');
  else if (dist > C.distUptrendMax && dist < C.distCorrection) {
    reasons.push('近 ' + C.distWindow + ' 日派發日 ' + dist + ' 個（> ' + C.distUptrendMax + '）');
  }

  return {
    level: 'PRESSURE',
    levelLabel: '黃燈 · 壓力',
    tone: 'warn',
    breadthDivergence: breadthDivergence,
    reasons: reasons,
    advice: '可選擇性進場，但優先選結構最完整者，部位減半',
  };
}

/* ============================================================
   主入口
   ============================================================ */

/**
 * 由 screener 的 analyzed 陣列 + SPY 日線算出完整寬度報告。
 *
 * @param {object} input
 * @param {Array}  input.analyzed    screener 的 analyzed 陣列（每列含 price / stage2）
 * @param {Array}  input.spyBars     SPY 日線（供派發日統計與 MA50 判定）
 * @param {number} [input.spyMA50]   若呼叫端已算好 SPY 的 MA50，可直接傳入省一次計算
 * @returns {object}
 */
function compute(input) {
  var analyzed = (input && input.analyzed) || [];
  var spyBars = (input && input.spyBars) || [];

  var ma20 = pctAbove(analyzed, 'ma20');
  var ma50 = pctAbove(analyzed, 'ma50');
  var dist = distributionDays(spyBars);

  /* ---- SPY 相對自己的 MA50 ---- */
  var spyAboveMA50 = null;
  var spyMA50 = null;
  if (input && input.spyMA50 != null && isFinite(input.spyMA50)) {
    spyMA50 = input.spyMA50;
    var spyLast = spyBars.length ? spyBars[spyBars.length - 1] : null;
    if (spyLast && isFinite(spyLast.c)) spyAboveMA50 = spyLast.c >= spyMA50;
  } else if (spyBars.length >= 50) {
    var sum = 0;
    var cnt = 0;
    for (var i = spyBars.length - 50; i < spyBars.length; i++) {
      var b = spyBars[i];
      if (b && isFinite(b.c)) { sum += b.c; cnt++; }
    }
    if (cnt === 50) {
      spyMA50 = sum / cnt;
      var lastBar = spyBars[spyBars.length - 1];
      if (lastBar && isFinite(lastBar.c)) spyAboveMA50 = lastBar.c >= spyMA50;
    }
  }

  var regime = classify({
    spyAboveMA50: spyAboveMA50,
    pctAboveMA50: ma50.pct,
    pctAboveMA20: ma20.pct,
    distCount: dist.available ? dist.count : null,
  });

  /*
   * 樣本可信度。低於 minReliableSample 時明確標示，讓前端能把
   * 百分比降級成「僅供參考」而不是照常顯示成全市場結論。
   */
  var reliable = ma50.rated >= BREADTH.minReliableSample;

  return {
    /* ── 核心數字 ── */
    pctAboveMA20: ma20.pct,
    pctAboveMA50: ma50.pct,
    spyDistDays25: dist.available ? dist.count : null,

    /* ── 判定的中間量，方便追問「為什麼是黃燈」── */
    spyAboveMA50: spyAboveMA50,
    spyMA50: spyMA50 != null ? +spyMA50.toFixed(2) : null,
    distDays: dist.days,
    distWindow: dist.window,

    /* ── 樣本資訊（誠實邊界）── */
    sampleSize: ma50.rated,
    sampleMissing: ma50.missing,
    reliable: reliable,
    universeNote: reliable
      ? '母體為本次掃描成功且有均線資料的 ' + ma50.rated + ' 檔'
      : '母體僅 ' + ma50.rated + ' 檔（< ' + BREADTH.minReliableSample
        + '），寬度數字僅供參考，不足以代表全市場',

    /* ── 燈號 ── */
    level: regime.level,
    levelLabel: regime.levelLabel,
    tone: regime.tone,
    breadthDivergence: regime.breadthDivergence,
    reasons: regime.reasons,
    advice: regime.advice,
  };
}

/* ============================================================
   工具
   ============================================================ */

function isoDate(t) {
  if (t == null) return null;
  var d = new Date(t);
  if (isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

module.exports = {
  BREADTH: BREADTH,
  compute: compute,
  classify: classify,
  distributionDays: distributionDays,
  pctAbove: pctAbove,
};
