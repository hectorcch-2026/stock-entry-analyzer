/**
 * lib/action-synthesis.js — 直觀行動建議統合引擎
 * ============================================================
 *
 * ── 這個模組存在的理由 ────────────────────────────────────
 *
 * 系統已經算出一堆「結論」，但它們散在五個地方，而且彼此不知道對方：
 *
 *   analyzer.score           0–100 的技術評分（「這檔好不好」）
 *   signal-bundle.risk       'high' / 'elevated' / 'none'（「有沒有見頂」）
 *   trough-quality           見底品質（「這個底能不能用」）
 *   vcpBreakout.hit          四條硬門檻是否成立（「今天有沒有突破」）
 *   market-thermometer       環境係數（「現在該不該縮手」）
 *
 * 使用者打開個股頁，看到的是「72 分 · 可分批佈局」配上「距買區 1.8 ATR」。
 * 他真正的問題是「那我現在該做什麼」，而這個問題**沒有任何一個模組
 * 在回答**。分數高不代表該買（可能盈虧比 0.8）；見頂風險高也不代表
 * 該賣（可能只是短線過熱）。
 *
 * 本模組把這五個結論壓成一句可執行的話 + 一組具體數字。
 *
 * ── 三層結構，順序不可交換 ────────────────────────────────
 *
 *   第一層　風險一票否決（Veto）
 *     風控看到問題時，**不管評分多高**都直接改寫結論。這是「不對稱
 *     損失」的體現：漏掉一個頂的代價是已實現虧損，錯過一次進場
 *     可以再等。所以評分再漂亮也翻不過風控。
 *
 *   第二層　交易劇本定性（Setup Archetype）
 *     通過風控後，回答「這是一個什麼樣的機會」。四種互斥劇本，
 *     依序匹配，先到先得——順序本身代表「證據強度」。
 *
 *   第三層　人話摘要與倉位試算
 *     回答「買多少、為什麼」。倉位由 gate.positionSize() 算，
 *     本模組不自己發明公式。
 *
 * ── 為什麼叫 synthesis 而不是 decision ────────────────────
 *
 * 「決策」暗示系統替使用者做了決定。實際上這裡做的是**統合與翻譯**：
 * 五個模組各自的結論被並置、排序、翻成中文，最後給出建議。
 * 真正的決策仍然在人手上——這也是為什麼每個結論都帶 `why`。
 *
 * ── 雙棲（Node + 瀏覽器 ES5）──────────────────────────────
 *
 * 本檔必須能同時被 `require()` 與 `<script>` 載入，因為：
 *   · Node 側：/api/analyze 要在回傳前掛上 actionPlan
 *   · 瀏覽器側：前端要能在不重打 API 的情況下重算（例如改帳戶規模）
 *
 * 但 `positionSize()` 住在 lib/gate.js，而 gate.js **不在**
 * server.js 的 LIB_STATIC_ALLOW 白名單裡（它含評分權重與內部邏輯，
 * 刻意不對瀏覽器開放）。所以倉位計算走**惰性注入**：
 *   Node   → 自動 require('./gate') 取得 positionSize
 *   瀏覽器 → 拿不到，sizing.applicable = false 並明確說明原因
 *
 * 「算不出來就說算不出來」是這個專案反覆付出代價換來的規則：
 * 顯示 0 股的意思是「風控算過了，答案是 0」，不是「我不知道」。
 */

'use strict';

/* ============================================================
   常數
   ============================================================ */

/**
 * 六種行動代碼。
 *
 * ── 為什麼是六個而不是三個 ────────────────────────────────
 *
 * 「買 / 不買 / 觀望」三種標籤在這個策略裡沒有用，因為
 * 「不買」有兩種完全不同的意思：一種是「現在太貴，等回檔」
 * （WAIT_PULLBACK），一種是「這檔結構有問題，別碰」（AVOID_CHASE）。
 * 使用者對這兩個結論的下一步動作完全不同——前者加自選等通知，
 * 後者直接刪掉。
 *
 * 同理「買」也分三種：突破追進、貼底低吸、回測佈局。
 * 三者的停損位置、部位大小、持有預期都不同。
 *
 * `short` 給表格用（欄位窄，只放得下四個字），
 * `label` 給卡片標題用，`hint` 給懸停說明用。
 */
var ACTIONS = {
  AVOID_CHASE: {
    code: 'AVOID_CHASE',
    icon: '🔴',
    tone: 'neg',
    label: '暫緩追價 / 逢高減碼',
    short: '暫緩追價',
    hint: '風控層已否決這次進場；分數再高也不抵消',
  },
  WAIT_PULLBACK: {
    code: 'WAIT_PULLBACK',
    icon: '🟡',
    tone: 'warn',
    label: '盈虧比偏低 / 等回檔',
    short: '等回檔',
    hint: '結構沒問題，但現在買進賺賠不對等',
  },
  WAIT_EARNINGS: {
    code: 'WAIT_EARNINGS',
    icon: '🟡',
    tone: 'warn',
    label: '財報將近 / 暫緩建倉',
    short: '財報觀望',
    hint: '未來 5 個交易日內有財報公告，隔夜跳空可能直接擊穿停損',
  },
  BREAKOUT_CONFIRM: {
    code: 'BREAKOUT_CONFIRM',
    icon: '🟢',
    tone: 'pos',
    label: '突破確認 / 順勢跟進',
    short: '突破確認',
    hint: '型態已成立，關鍵在停損是否守住',
  },
  TROUGH_RECOVERY: {
    code: 'TROUGH_RECOVERY',
    icon: '🟢',
    tone: 'pos',
    label: '見底修復 / 支撐區低吸',
    short: '見底修復',
    hint: '貼近底部，安全邊際相對大',
  },
  BULL_PULLBACK: {
    code: 'BULL_PULLBACK',
    icon: '🟢',
    tone: 'pos',
    label: '多頭回測 / 分批佈局',
    short: '多頭回測',
    hint: '趨勢向上且未偏離均線，可分批',
  },
  NEUTRAL_WATCH: {
    code: 'NEUTRAL_WATCH',
    icon: '⚪',
    tone: 'mute',
    label: '中性觀望 / 繼續追蹤',
    short: '中性觀望',
    hint: '條件未齊備，先放觀察名單',
  },
};

/**
 * 門檻常數。
 *
 * 每一個數字旁邊都寫了「為什麼是這個值」，因為這些值會直接被
 * 使用者質疑，而「業界慣例」不是答案。
 */
var AS_DEFAULTS = {
  /**
   * 盈虧比下限 1.2。
   *
   * 為什麼不是教科書的 2：analyzer 的買區算法是「以錨定技術位為上緣、
   * 退一個 ATR 為下緣」，停損在下緣再退一個 ATR。這個結構下 1.2 已經
   * 是「有正期望值」的邊界；要求 2 會把絕大多數通過 Stage 2 的股票
   * （它們本來就貼在 52 週高點附近）全部刷掉。
   *
   * 而 analyzer 的 positionHint 也切在 1.2（'盈虧比一般，建議輕倉'），
   * 兩處用同一個數字是刻意的：同一個概念不該有兩套門檻。
   */
  rrMin: 1.2,
  /** 見底修復劇本：距底 15% 以內才算「還在支撐區」 */
  troughNearPct: 15,
  /** 多頭回測劇本：評分門檻 */
  bullPullbackScore: 70,
  /** 多頭回測劇本：距 MA20 的 ATR 倍數上限（再遠就不叫「回測」了） */
  bullPullbackAtr: 1.5,
  /** 帳戶規模預設值（前端沒提供時的示範值，畫面上會標明是假設） */
  equity: 100000,
  /** 單筆風險預算預設 1%（與 market-thermometer.RISK_BASE_PCT 一致） */
  riskPct: 1,
  /** oneLineSummary 的字數上限 */
  summaryMax: 60,
  /**
   * 現價「高出進場上緣」多少才值得提示等回檔（%）。
   *
   * ── 為什麼不能設 0.1（= 只要高於就提示）─────────────────
   *
   * analyzer 的 buyZone 結構是：
   *     upper = Math.min(anchor.price * 1.004, price * 0.999)
   *
   * 那個 `price * 0.999` 的上界意味著 **upper 永遠略低於現價**。
   * 所以「現價 > upper」在幾何上是恆真的——用 0.1% 當門檻，
   * 每一檔股票都會被標上「需等回檔」，包含那些現價就貼在
   * 區間上緣、本來就該買的。
   *
   * 實測（2026-12，AAPL/MSFT/NVDA/TSLA 四檔）：
   *   0.1% 門檻 → 4/4 全中，其中 MSFT 只差 0.9%
   *   1%   門檻 → 3/4 中，MSFT 正確放行
   *
   * 一個永遠成立的警示等於沒有警示，而且會訓練使用者忽略
   * 整個 caveats 區塊——那會讓真正的警示（見頂、盈虧比不足）
   * 也一起被忽略。
   *
   * 1% 是「實際決策門檻」：差 1% 以內不值得等（可能等不到就跑了），
   * 差 3% 以上就明確該等。
   */
  priceAboveZonePct: 1,
  /** 財報日曆風控門檻（交易日）：<=5 天正式公告直接否決新建倉；<=15 天列為提醒 */
  earningsVetoDays: 5,
  earningsWarnDays: 15,
};

/** 衝突嚴重度排序（數字越大越嚴重） */
var SEV_RANK = { high: 3, medium: 2, low: 1 };

/* ============================================================
   小工具
   ============================================================ */

/**
 * 缺值語意：null / undefined / '' / NaN → null，其餘轉數字。
 *
 * ⚠ 這是本專案最重要的一條紀律。`isFinite(null) === true`
 * （null 先被轉成 0），所以 `isFinite(v) ? v.toFixed() : null`
 * 會在 null 上呼叫 toFixed 而拋 TypeError。
 * 更隱蔽的是 `+null === 0`：把「不知道」顯示成「0」。
 */
function num(v) {
  if (v === null || v === undefined || v === '') return null;
  var n = +v;
  return isFinite(n) ? n : null;
}

/** 字串安全轉換（給 why / note 用，避免 [object Object]） */
function str(v) {
  if (v === null || v === undefined) return '';
  return String(v);
}

/** 四捨五入到指定位數，缺值回 null */
function fix(v, d) {
  var n = num(v);
  if (n === null) return null;
  var p = Math.pow(10, d == null ? 2 : d);
  return Math.round(n * p) / p;
}

/**
 * 取得 positionSize 實作。
 *
 * 三層來源，順序固定：
 *   1. 呼叫端顯式注入（deps.positionSize）—— 測試用，也讓未來
 *      換算法時不必改這個檔案
 *   2. Node 環境自動 require('./gate')
 *   3. 都沒有 → null（瀏覽器側的正常情況）
 *
 * 為什麼用 try/catch 包 require：瀏覽器裡某些打包工具會提供一個
 * 假的 require，呼叫它不會拋錯但會回 undefined。包起來兩種情況都安全。
 */
function resolveSizer(deps) {
  /*
   * 顯式注入優先，而且**傳 null 就是明確關閉**。
   *
   * 為什麼 null 要能被區分出來：測試需要驗「沒有 sizer 時的行為」
   * （那是瀏覽器的真實情境），而如果 null 只是「沒給」，就會落到
   * 下面的 require 分支拿到真的 gate——於是「降級路徑」永遠測不到，
   * 而它在正式環境裡是**唯一會走的路徑**。
   * 用 hasOwnProperty 判斷而不是 `=== null`，才能同時支援
   * `{positionSize: undefined}` 這種「明確給了但給空」的寫法。
   */
  if (deps && Object.prototype.hasOwnProperty.call(deps, 'positionSize')) {
    return typeof deps.positionSize === 'function' ? deps.positionSize : null;
  }
  if (typeof require === 'function') {
    try {
      var g = require('./gate');
      if (g && typeof g.positionSize === 'function') return g.positionSize;
    } catch (e) { /* 瀏覽器或 gate 不可用：預期內，不報錯 */ }
  }
  return null;
}

/* ============================================================
   第一層：風險一票否決
   ============================================================ */

/**
 * 收集所有否決理由（不是只取第一條）。
 *
 * ── 為什麼要全部收集 ──────────────────────────────────────
 *
 * signal-bundle 的設計原則是「衝突不做消解，做成揭露」。
 * 這裡沿用同一條原則：如果一檔股票同時「見頂」又「盈虧比 0.7」，
 * 使用者該知道兩件事，而不是只看到第一條。
 *
 * 只顯示第一條還有一個實務問題：他可能為了繞過第一條而努力
 * （例如等回檔把盈虧比修好），結果發現還有第二條擋著——
 * 那等於白等。
 *
 * @returns {Array<{id,severity,action,why}>} 已按嚴重度降序
 */
function collectVetoes(ctx) {
  var out = [];

  /*
   * V1：訊號層判定風險為「高」。
   *
   * bundle.risk 的值域是 'high' / 'elevated' / 'none'（見 signal-bundle.js）。
   * 只有 'high' 構成否決——那是 R1「見到頂部型態」的分支，
   * 意思是「這裡可能就是頂」。'elevated' 只代表訊號不夠新鮮，
   * 那是「注意」不是「別買」，降級成 caveat 處理。
   *
   * severity 給 2：這是唯一「結構性」的否決，其餘都是「價格不對」。
   */
  if (ctx.bundle && ctx.bundle.risk === 'high') {
    var w = ctx.bundle.winner;
    var wl = w && (w.label || w.stageLabel) ? str(w.label || w.stageLabel) : '';
    out.push({
      id: 'signal-risk-high',
      severity: 2,
      action: 'AVOID_CHASE',
      why: '訊號層判定風險為「高」' + (wl ? '（' + wl + '）' : '') + '——見頂型態已成立',
    });
  }

  /*
   * V2：盈虧比低於 1.2。
   *
   * ⚠ 只有「算得出來且真的偏低」才否決。rr == null 不等於 0，
   * 那是「無法計算」（目標價或停損缺值），代表**我們不知道**，
   * 不該據此否決。這條界線在本專案已經踩錯過很多次：
   * 把「資料缺失」寫成「結論」，使用者會以為系統判斷過了。
   */
  if (ctx.rr !== null && ctx.rr < ctx.cfg.rrMin) {
    out.push({
      id: 'low-risk-reward',
      severity: 1,
      action: 'WAIT_PULLBACK',
      why: '盈虧比 ' + ctx.rr + ' 低於 ' + ctx.cfg.rrMin
        + '（賺 ' + fix(ctx.target != null ? ctx.target - ctx.price : null, 2)
        + ' / 賠 ' + fix(ctx.price != null && ctx.stop != null ? ctx.price - ctx.stop : null, 2)
        + '），現在買進賺賠不對等',
    });
  }

  /*
   * V3：財報日逼近（<= 5 個交易日且非推測日期）。
   * 財報隔夜跳空會直接越過停損單，使倉位風控失效，故暫緩新建倉。
   * severity 給 1.5：低於見頂結構否決（2），高於純價位盈虧比否決（1）。
   */
  if (ctx.earnings && ctx.earnings.available === true && !ctx.earnings.estimated) {
    var eTd = num(ctx.earnings.tradingDaysUntil);
    if (eTd !== null && eTd >= 0 && eTd <= ctx.cfg.earningsVetoDays) {
      out.push({
        id: 'earnings-imminent',
        severity: 1.5,
        action: 'WAIT_EARNINGS',
        why: '財報將於 ' + str(ctx.earnings.nextDate) + ' 公布（倒數 ' + eTd
          + ' 個交易日），隔夜跳空可能直接擊穿停損，暫緩新建倉',
      });
    }
  }

  out.sort(function (a, b) { return b.severity - a.severity; });
  return out;
}

/* ============================================================
   第二層：交易劇本定性
   ============================================================ */

/**
 * 依序匹配四種互斥劇本。
 *
 * ── 順序為什麼是這個順序 ──────────────────────────────────
 *
 * 1. VCP 突破   —— 證據最硬。四條可量測的門檻（跳空、相對量、
 *                  收盤位置、布林寬度分位）全部成立，不是主觀判斷。
 * 2. 見底修復   —— 證據次硬。通過四道關卡（新鮮、階梯、收斂）
 *                  且有分數，但仍然依賴「見底型態」這個未經完整
 *                  回測的先驗。
 * 3. 多頭回測   —— 證據最軟。只看「評分高 + 貼近 MA20」兩件事，
 *                  沒有事件支撐，是純狀態描述。
 * 4. 中性觀望   —— 其餘。
 *
 * 先到先得而不是取最高分，因為這四種不是同一個尺度的分數，
 * 硬要比大小等於把蘋果和橘子加起來。
 */
function matchSetup(ctx) {
  var vcp = ctx.vcp;
  var tq = ctx.tq;

  /* 1. VCP 突破 */
  if (vcp && vcp.hit === true) {
    return {
      code: 'BREAKOUT_CONFIRM',
      why: 'VCP 四條門檻全數成立'
        + (vcp.conditionsTotal ? '（' + vcp.conditionsMet + '/' + vcp.conditionsTotal + '）' : '')
        + '，今日突破',
    };
  }

  /*
   * 2. 見底修復
   *
   * 兩個必要條件：
   *   a) qualified === true —— 四道關卡都過了（這是 trough-quality 的欄位
   *      名，不是規格書寫的 `pass`；本專案已多次因「名字看起來合理」
   *      而接錯線）
   *   b) 距底 0 ~ 15% —— 貼底才有安全邊際
   *
   * ⚠ 為什麼要卡 `>= 0`：aboveTroughPct 是「現價相對底部價格的漲幅」，
   * 跌破底時它是負的。負值雖然 < 15，但那意味著見底型態**已被否證**，
   * 不是「更貼底所以更好」。少了這個下界，一根破底長黑會被標成
   * 「見底修復 / 支撐區低吸」——完全相反的結論。
   */
  var above = tq ? num(tq.aboveTroughPct) : null;
  if (tq && tq.qualified === true && above !== null && above >= 0 && above <= ctx.cfg.troughNearPct) {
    return {
      code: 'TROUGH_RECOVERY',
      why: '見底品質 ' + fix(tq.score, 1) + ' 分'
        + (tq.stageLabel ? '（' + str(tq.stageLabel) + '）' : '')
        + '，距底僅 +' + above + '%',
    };
  }

  /* 3. 多頭回測 */
  var d = ctx.distMa20Atr;
  if (ctx.score !== null && ctx.score >= ctx.cfg.bullPullbackScore
      && d !== null && d >= 0 && d <= ctx.cfg.bullPullbackAtr) {
    return {
      code: 'BULL_PULLBACK',
      why: '評分 ' + ctx.score + '，距 MA20 僅 ' + d + ' ATR（趨勢未破壞）',
    };
  }

  /* 4. 其餘 */
  return {
    code: 'NEUTRAL_WATCH',
    why: '未同時滿足突破、見底修復或多頭回測任一條件',
  };
}

/* ============================================================
   第三層：倉位試算
   ============================================================ */

/**
 * 算建議部位。
 *
 * ── 為什麼風控否決時要給 0 股而不是「照算」 ────────────────
 *
 * 這是最容易寫錯、也最容易造成實際損失的一處。
 * 如果不論否決與否都照算，畫面上會出現：
 *
 *     🔴 暫緩追價 / 逢高減碼
 *     建議部位：120 股（約 $18,400）
 *
 * 兩行字互相打架，而使用者會讀到後面那一行——因為它是數字，
 * 看起來更具體。於是系統一邊說「別買」，一邊告訴他買多少。
 *
 * 所以否決時 `applicable = false`、`shares = 0`，
 * 並在 note 說明「不提供部位」。這不是保守，是一致性。
 */
function buildSizing(ctx, sizer, vetoed) {
  var out = {
    applicable: false,
    shares: 0,
    amount: 0,
    positionPct: null,
    riskPerShare: null,
    riskBudget: null,
    actualRiskPct: null,
    capped: false,
    note: '',
  };

  if (vetoed) {
    out.note = '風控已否決這次進場，故不提供部位建議';
    return out;
  }

  var entry = ctx.entryUpper;
  var stop = ctx.stop;

  if (entry === null || stop === null) {
    out.note = '缺少進場價或停損價，無法試算（不會用猜測值代填）';
    return out;
  }
  if (!(entry > stop)) {
    out.note = '停損價未低於進場價（' + stop + ' vs ' + entry + '），無法試算';
    return out;
  }

  if (!sizer) {
    out.note = '此環境未載入倉位計算模組，僅提供價位不提供股數';
    return out;
  }

  var res = null;
  try {
    res = sizer({
      equity: ctx.equity,
      riskPct: ctx.riskPct,
      entry: entry,
      stop: stop,
    });
  } catch (e) {
    out.note = '倉位試算失敗：' + (e && e.message ? e.message : '未知錯誤');
    return out;
  }

  if (!res) {
    out.note = '倉位試算回空值（參數不合法）';
    return out;
  }

  out.applicable = true;
  out.shares = res.shares || 0;
  out.amount = num(res.positionValue);
  out.positionPct = num(res.positionPct);
  out.riskPerShare = num(res.riskPerShare);
  out.riskBudget = num(res.riskBudget);
  out.actualRiskPct = num(res.actualRiskPct);
  out.capped = res.capped === true;
  out.note = str(res.note);

  return out;
}

/* ============================================================
   第三層（續）：人話摘要
   ============================================================ */

/**
 * 生成一句話摘要：點出**最大優勢**與**最大風險**。
 *
 * ── 為什麼要限制在 60 字 ──────────────────────────────────
 *
 * 這行字會出現在決策卡最上面。卡片寬度在 360px 手機上約 300px，
 * 13px 字體一行約 22 字。超過 60 字就是三行以上，那就不再是
 * 「一句話」，而使用者會跳過它——跳過之後他看的就是下面那堆數字，
 * 而那正是我們想避免的。
 *
 * ── 為什麼要在句子裡放進風險，而不是只說好話 ──────────────
 *
 * 只說「突破確認，可順勢跟進」是一句廣告。使用者的決策品質取決於
 * 他知不知道**最可能虧錢的原因**。所以固定結構是：
 *
 *     最大優勢；但最大風險
 *
 * 這個「但」是必要的，它讓兩件事同時出現在一個呼吸裡。
 */
function buildSummary(ctx, action, setup, veto, caveats) {
  /* ---- 優勢側 ---- */
  var good;
  if (veto) {
    /*
     * 否決時優勢側講「本來好在哪裡」。
     * 這不是安慰獎：使用者需要知道「這檔值不值得放回觀察名單」。
     * 一檔被盈虧比否決的突破股，等回檔後仍然是好標的；
     * 一檔被見頂否決的股票，可能結構已經壞了。兩者的後續處置不同。
     */
    good = ctx.shadowSetup && ctx.shadowSetup.code !== 'NEUTRAL_WATCH'
      ? '型態本來符合' + ACTIONS[ctx.shadowSetup.code].short
      : '技術面評分 ' + ctx.score;
  } else if (action.code === 'NEUTRAL_WATCH') {
    good = '評分 ' + (ctx.score === null ? '—' : ctx.score) + '，條件未齊備';
  } else {
    good = setup.why;
  }

  /* ---- 風險側 ----
     ⚠ 不能直接拿 caveats[0]。
     caveats 是給人看的完整句子（含價位與百分比），最前面那條在
     實測裡長達 45 字，塞進 60 字上限的摘要會把優勢側整句擠掉，
     截斷後變成「…但現價 351.19 已高於建議進場上緣 339.33（+…」——
     一句被切斷的話，比沒有這句話更糟。
     所以風險側要用**結構化資料自己組一句短的**，而不是搬 caveats。 */
  var bad = '';
  if (veto) {
    bad = veto.why;
  } else if (ctx.priceAboveZonePct !== null && ctx.priceAboveZonePct !== undefined) {
    bad = '現價高於進場區 +' + ctx.priceAboveZonePct + '%';
  } else if (caveats.length) {
    bad = caveats[0];
  } else if (ctx.stop !== null && ctx.price !== null && ctx.price > 0) {
    var stopDist = fix(((ctx.price - ctx.stop) / ctx.price) * 100, 1);
    bad = '跌破 ' + ctx.stop + ' 需無條件出場（-' + stopDist + '%）';
  } else {
    bad = '停損位未定，僅能以波動幅度控制風險';
  }

  var s = bad ? good + '；但' + bad : good;

  /*
   * 硬截斷。用 slice 而不是「靠解釋」——解釋不會讓字變少。
   * 截在 summaryMax - 1 再加省略號，確保總長不超過上限。
   */
  if (s.length > ctx.cfg.summaryMax) {
    s = s.slice(0, ctx.cfg.summaryMax - 1) + '…';
  }
  return s;
}

/**
 * 找出最嚴重的一條衝突。
 *
 * ── 為什麼只取一條而不是全部列出 ──────────────────────────
 *
 * 決策卡最上面只能放一句話。signal-bundle 的 conflicts 可能有五條，
 * 全列出會把卡片變成第二個衝突面板——那正是「置頂摘要」要解決的問題。
 * 完整清單在旁邊的訊號面板裡看得到，這裡只負責「先講最重要那條」。
 *
 * severity 相同時取**陣列順序在前**的：signal-bundle 的 push 順序
 * 本身有語意（R1 的衝突先 push），照順序取等於尊重那個語意。
 */
function pickPrimaryConflict(bundle) {
  if (!bundle || !Array.isArray(bundle.conflicts) || !bundle.conflicts.length) return null;
  var best = null;
  var bestRank = -1;
  for (var i = 0; i < bundle.conflicts.length; i++) {
    var c = bundle.conflicts[i];
    if (!c) continue;
    var r = SEV_RANK[c.severity] != null ? SEV_RANK[c.severity] : 0;
    if (r > bestRank) {
      bestRank = r;
      best = c;
    }
  }
  if (!best) return null;
  return {
    id: str(best.id),
    severity: str(best.severity) || 'low',
    resolution: str(best.resolution),
    why: str(best.why),
    /* 兩邊各是什麼，讓使用者能自己核對 */
    sides: Array.isArray(best.sides)
      ? best.sides.map(function (s) {
        return { kind: str(s && s.kind), label: str(s && s.label), date: s && s.date ? s.date : null };
      })
      : [],
  };
}

/* ============================================================
   對外主入口
   ============================================================ */

/**
 * 統合五個來源，產出一份可執行的行動建議。
 *
 * @param {object} input
 * @param {object} input.analysis      analyzer.analyze() 的結果（必要）
 * @param {object} [input.bundle]      signal-bundle.build() 的結果
 * @param {object} [input.thermometer] market-thermometer.read() 的結果
 * @param {number} [input.equity]      帳戶規模，預設 100000
 * @param {number} [input.riskPct]     單筆風險預算 %，預設 1（會再乘環境係數）
 * @param {object} [input.troughQuality] trough-quality.evaluate() 的結果
 * @param {object} [deps]              依賴注入 { positionSize }
 * @returns {object}
 */
function synthesize(input, deps) {
  var i = input || {};
  var analysis = i.analysis || null;

  /*
   * 沒有分析結果就沒有建議。回一個結構完整的空殼而不是 null：
   * 呼叫端（前端渲染）不必到處寫 if，只要看 ok。
   * 這也是本專案 flatten() 教訓的延伸——欄位不存在與欄位是空值
   * 在 JSON 序列化後長得不一樣，前者整個鍵會消失。
   */
  if (!analysis || typeof analysis !== 'object') {
    return {
      ok: false,
      reason: '缺少分析結果，無法產生行動建議',
      actionCode: null,
      actionLabel: null,
      oneLineSummary: '',
      primaryConflict: null,
      caveats: ['缺少分析結果'],
    };
  }

  var cfg = {};
  for (var k in AS_DEFAULTS) {
    if (Object.prototype.hasOwnProperty.call(AS_DEFAULTS, k)) cfg[k] = AS_DEFAULTS[k];
  }
  /* 呼叫端可覆寫門檻（測試與未來調參用），但不接受未定義的鍵 */
  var over = i.cfg || {};
  for (var k2 in over) {
    if (Object.prototype.hasOwnProperty.call(over, k2) && Object.prototype.hasOwnProperty.call(cfg, k2)) {
      if (num(over[k2]) !== null) cfg[k2] = num(over[k2]);
    }
  }

  var zone = analysis.buyZone || {};
  var snap = analysis.snapshot || {};
  var meta = analysis.meta || {};
  var bundle = i.bundle || null;
  var thermo = i.thermometer || null;
  var tq = i.troughQuality || analysis.troughQuality || null;
  var vcp = analysis.vcpBreakout || null;
  var earnings = i.earnings || analysis.earnings || null;

  var caveats = [];

  /* ---- 取出所有輸入值（全部走 num()，缺值一律 null）---- */
  var score = num(analysis.score);
  var price = num(snap.price) !== null ? num(snap.price) : num(meta.price);
  var distMa20Atr = num(snap.distMa20Atr);
  var rr = num(zone.riskReward);
  /* 盈虧比雙口徑（R1 · 標準 S5）。舊版後端沒有這三個欄位，一律 null，
     前端會退回只顯示買區值並標明口徑——不做「自動猜」。 */
  var rrAtPrice = num(zone.riskRewardAtPrice);
  var rrAtZone = num(zone.riskRewardAtZone) !== null ? num(zone.riskRewardAtZone) : rr;
  var rrStatus = zone.rrStatus ? str(zone.rrStatus) : null;
  var entryZoneState = zone.entryZoneState ? str(zone.entryZoneState) : null;
  var entryLower = num(zone.lower);
  var entryUpper = num(zone.upper);
  var stop = num(zone.stopLoss) !== null ? num(zone.stopLoss) : num(zone.stop);
  var target = num(zone.target);

  /* ---- 環境係數 ----
     thermometer.riskMultiplier = riskPct / baseRiskPct，正常是 1，
     逆風達門檻時是 0.5。拿不到就是 1（不因為「取數失敗」而懲罰使用者，
     那會把我們的技術問題變成他的倉位問題）。 */
  var regimeMult = 1;
  var regimeKnown = false;
  if (thermo) {
    var m = num(thermo.riskMultiplier);
    if (m !== null && m > 0) { regimeMult = m; regimeKnown = true; }
    else if (num(thermo.riskPct) !== null) {
      /* 舊版溫度計沒有 riskMultiplier 時用它推回來 */
      var base = 1;
      regimeMult = fix(num(thermo.riskPct) / base, 2);
      if (regimeMult > 0) regimeKnown = true;
    }
  }
  var regimeCapped = regimeKnown && regimeMult < 1;

  /* ---- 帳戶與風險預算 ---- */
  var equity = num(i.equity);
  var equityAssumed = false;
  if (equity === null || equity <= 0) { equity = cfg.equity; equityAssumed = true; }
  var baseRisk = num(i.riskPct);
  if (baseRisk === null || baseRisk <= 0) baseRisk = cfg.riskPct;
  var riskPct = fix(baseRisk * regimeMult, 3);

  /*
   * 現價高於進場上緣的幅度（%）。null 代表不適用（在區間內或資料不足）。
   * 宣告在 caveats 之前，因為摘要要用它組一句短話（見 buildSummary 的說明）。
   */
  var priceAboveZonePct = null;

  /* ---- 缺值揭露（不是錯誤，是「我們不知道」）---- */

  /*
   * ⚠ 第一優先的 caveat：現價高於建議進場區。
   *
   * ── 為什麼這一條要排在所有缺值揭露之前 ────────────────────
   *
   * 實測 AAPL（2026-12）：買區 333.59–339.33，現價 351.19，
   * 結論是「🟢 見底修復 / 支撐區低吸」，建議 72 股。
   *
   * 每一個欄位都是對的，但合起來是**不可執行的建議**：
   * 你不可能在 351 元「低吸」一個 339 元的區間。使用者要嘛
   * 追價買進（偏離系統設計的風險控制），要嘛看著卡片不知從何下手。
   *
   * 這正是本專案反覆遇到的那一類錯誤：**每個數字都對，結論卻錯**。
   * 部位是以 buyZone.upper 算的，而現價不在區間內——這中間的
   * 落差必須明說，不能讓使用者自己發現。
   *
   * 不改變 actionCode 的理由：型態判斷（見底修復）與價位判斷
   * （現在貴不貴）是兩件事，混成一個代碼會讓兩者都失真。
   * 用 caveat 並列，使用者才知道「這是好標的，但現在不是好價位」。
   */
  if (price !== null && entryUpper !== null && entryUpper > 0) {
    var zoneGapPct = ((price - entryUpper) / entryUpper) * 100;
    /*
     * 門檻不是「只要高於就報」，理由見 AS_DEFAULTS.priceAboveZonePct：
     * buyZone.upper 的公式含 `price * 0.999`，所以「現價 > upper」
     * 在幾何上幾乎恆真。用 0 當門檻會讓每一檔都被標「需等回檔」，
     * 而永遠成立的警示等於沒有警示。
     */
    if (zoneGapPct > cfg.priceAboveZonePct) {
      priceAboveZonePct = fix(zoneGapPct, 1);
      /*
       * 顯示用四捨五入到小數兩位。
       *
       * 不取整的話畫面會出現「現價 351.190002」，那是浮點運算的尾巴，
       * 不是資料精度——上游給的是 351.19。四捨五入不是美化，是
       * **不要讓使用者以為系統算到了小數第六位**（那暗示一個
       * 根本不存在的精確度）。
       */
      caveats.push('現價 ' + fix(price, 2) + ' 已高於建議進場上緣 ' + fix(entryUpper, 2)
        + '（+' + priceAboveZonePct + '%），需等回檔才落在價位內');
    }
  }

  if (earnings && earnings.available === true) {
    var earnTd = num(earnings.tradingDaysUntil);
    if (earnings.estimated && earnTd !== null && earnTd >= 0 && earnTd <= cfg.earningsVetoDays) {
      caveats.push('依 SEC 週期推算，財報可能落於 ' + str(earnings.nextDate) + '（約 ' + earnTd + ' 個交易日），建倉前請確認官方公告日');
    } else if (earnTd !== null && earnTd > cfg.earningsVetoDays && earnTd <= cfg.earningsWarnDays) {
      caveats.push('距下次財報（' + str(earnings.nextDate) + '）僅約 ' + earnTd + ' 個交易日'
        + (earnings.estimated ? '（週期推算）' : '') + '，請留意事件波動並控制倉位');
    }
  }

  if (!bundle) {
    caveats.push('缺少訊號整合結果，未套用見頂風險否決');
  } else if (bundle.risk === 'elevated') {
    caveats.push('訊號層風險「偏高」（' + (bundle.winner && bundle.winner.label ? str(bundle.winner.label) : '訊號不新鮮') + '）');
  }
  if (rr === null) caveats.push('無法計算盈虧比（目標價或停損缺值），未做盈虧比把關');
  if (equityAssumed) caveats.push('未提供帳戶規模，部位以假設 ' + cfg.equity + ' 計算');
  if (!regimeKnown) caveats.push('環境溫度計不可用，未套用環境係數');
  if (!tq) caveats.push('無見底品質資料，未評估見底修復劇本');
  if (!vcp) caveats.push('無 VCP 突破標記，未評估突破劇本');
  if (price === null) caveats.push('缺少現價，多項判斷受限');

  /* ============ 執行三層 ============ */

  var ctx = {
    cfg: cfg,
    bundle: bundle,
    score: score,
    price: price,
    distMa20Atr: distMa20Atr,
    rr: rr,
    entryUpper: entryUpper,
    stop: stop,
    target: target,
    tq: tq,
    vcp: vcp,
    earnings: earnings,
    equity: equity,
    riskPct: riskPct,
    shadowSetup: null,
    priceAboveZonePct: priceAboveZonePct,
  };

  /* ---- 第一層：否決 ---- */
  var vetoes = collectVetoes(ctx);
  var veto = vetoes.length ? vetoes[0] : null;

  /* ---- 第二層：劇本（否決時仍計算，作為 shadowSetup 揭露）---- */
  var setup = matchSetup(ctx);
  ctx.shadowSetup = setup;

  /*
   * 最終行動代碼：否決優先。
   *
   * 這裡是整個模組的權力中樞，只有這一行決定「風控能不能翻掉評分」。
   * 把它寫成一個三元運算式而不是 if/else 分支，是因為分支會讓人
   * 以為「有些情況下評分可以勝出」——沒有那種情況。
   */
  var actionCode = veto ? veto.action : setup.code;

  /* 保險：未預期的代碼一律退回中性，不讓 undefined 流到前端 */
  if (!ACTIONS[actionCode]) actionCode = 'NEUTRAL_WATCH';
  var def = ACTIONS[actionCode];

  /* ---- 第三層：倉位 + 摘要 ---- */
  var sizing = buildSizing(ctx, resolveSizer(deps), !!veto);

  /*
   * 摘要要用「最終結論」與「原本的劇本」兩份資訊，
   * 所以傳進去的 action 是 def（最終），setup 是原本匹配到的。
   */
  var oneLine = buildSummary(ctx, def, setup, veto, caveats);
  var primaryConflict = pickPrimaryConflict(bundle);

  /*
   * ── 評分與結論的落差（單獨揭露，不混進 caveats）─────────────
   *
   * 實測 AAPL（2026-12）：技術評分 47.1（verdict = '中性觀望'），
   * 行動建議卻是「🟢 見底修復 / 支撐區低吸」。
   *
   * 這在結構上不矛盾——見底品質的四道關卡（新鮮度、均線階梯、
   * 波動收斂）與 0–100 的加權評分是兩個不同的尺，前者問「這個底
   * 能不能用」，後者問「這檔整體有多強」。一檔整體偏弱但剛做完
   * 破底翻的股票，本來就會這樣。
   *
   * 但使用者在同一頁看到「47 分」與「🟢 低吸」，會以為系統自相矛盾。
   * 所以要明說：這是兩把尺，不是一個錯字。
   *
   * 為什麼不塞進 caveats：caveats 是「資料缺漏與價格落差」的清單，
   * 混進一條「指標之間本來就不同」會讓那份清單失去一致性。
   * 前端可以把它放在評分旁邊，位置更貼切。
   */
  var scoreConsistency = null;
  if (score !== null) {
    var positiveAction = def.tone === 'pos';
    var lowScore = score < 58;  /* 對齊 verdictOf 的 'watch-buy' 門檻 */
    var highScoreNeg = score >= 72 && def.tone === 'neg';
    if (positiveAction && lowScore) {
      scoreConsistency = {
        gap: true,
        note: '技術評分 ' + score + '（整體偏弱），但見底結構成立——'
          + '兩者量的是不同的事：評分看整體強度，見底品質看這個底能不能用',
      };
    } else if (highScoreNeg) {
      scoreConsistency = {
        gap: true,
        note: '技術評分 ' + score + ' 偏高，但風控層已否決進場——'
          + '評分反映「當下狀態」，見頂訊號反映「狀態可能結束」，'
          + '後者具時效性，優先於前者',
      };
    }
  }

  return {
    ok: true,

    /* ---- 最終結論（前端主要讀這幾個）---- */
    actionCode: def.code,
    actionLabel: def.icon + ' ' + def.label,
    actionShort: def.short,
    actionIcon: def.icon,
    actionTone: def.tone,
    actionHint: def.hint,
    oneLineSummary: oneLine,

    /* ---- 第二層的完整揭露 ---- */
    setup: {
      code: setup.code,
      label: ACTIONS[setup.code] ? ACTIONS[setup.code].label : '',
      short: ACTIONS[setup.code] ? ACTIONS[setup.code].short : '',
      why: setup.why,
      /* 否決時，這裡是「本來會是哪一種劇本」 */
      shadowed: !!veto,
    },

    /* ---- 第一層的完整揭露 ---- */
    vetoed: !!veto,
    vetoes: vetoes,
    primaryVeto: veto,

    /* ---- 環境係數 ---- */
    regime: {
      known: regimeKnown,
      multiplier: regimeMult,
      capped: regimeCapped,
      temperature: thermo && thermo.temperature ? str(thermo.temperature) : null,
      label: thermo && thermo.label ? str(thermo.label) : null,
      summary: thermo && thermo.summary ? str(thermo.summary) : null,
    },

    /* ---- 倉位 ---- */
    sizing: {
      applicable: sizing.applicable,
      shares: sizing.shares,
      amount: sizing.amount,
      positionPct: sizing.positionPct,
      riskPerShare: sizing.riskPerShare,
      riskBudget: sizing.riskBudget,
      actualRiskPct: sizing.actualRiskPct,
      capped: sizing.capped,
      note: sizing.note,
      equity: equity,
      equityAssumed: equityAssumed,
      riskPct: riskPct,
      baseRiskPct: baseRisk,
    },
    /* 便利別名（規格書明確要求的兩個名字） */
    suggestedShares: sizing.shares,
    suggestedAmount: sizing.amount,

    /* ---- 價位（從 buyZone 搬過來，前端不必再挖 analysis）---- */
    levels: {
      entryLower: entryLower,
      entryUpper: entryUpper,
      stop: stop,
      target: target,
      price: price,
      riskReward: rr,
      /* 現價口徑為主，買區口徑並列（標準 S5）。rrStatus != 'ok' 時
         riskRewardAtPrice 為 null，前端必須顯示「不適用」＋原因，
         不得回頭拿買區的數字充當現價數字。 */
      riskRewardAtPrice: rrAtPrice,
      riskRewardAtZone: rrAtZone,
      rrStatus: rrStatus,
      entryZoneState: entryZoneState,
      /* 停損距離 %：使用者最需要的一個風險數字 */
      stopDistancePct: (price !== null && price > 0 && stop !== null)
        ? fix(((price - stop) / price) * 100, 2) : null,
      /* 上漲空間 % */
      upsidePct: (price !== null && price > 0 && target !== null)
        ? fix(((target - price) / price) * 100, 2) : null,
    },

    /* ---- 風險提示 ---- */
    primaryConflict: primaryConflict,
    caveats: caveats,
    /* 評分與行動結論的落差說明（null 代表沒有落差） */
    scoreConsistency: scoreConsistency,

    /* ---- 診斷用：讓「為什麼是這個結論」可被追問 ---- */
    inputs: {
      score: score,
      distMa20Atr: distMa20Atr,
      riskReward: rr,
      bundleRisk: bundle && bundle.risk ? str(bundle.risk) : null,
      bundleBias: bundle && bundle.bias ? str(bundle.bias) : null,
      troughQualified: tq ? tq.qualified === true : null,
      troughScore: tq ? num(tq.score) : null,
      troughAbovePct: tq ? num(tq.aboveTroughPct) : null,
      vcpHit: vcp ? vcp.hit === true : null,
      vcpState: vcp && vcp.state ? str(vcp.state) : null,
      earningsDate: earnings && earnings.nextDate ? str(earnings.nextDate) : null,
      earningsDays: earnings && earnings.available ? num(earnings.tradingDaysUntil) : null,
      earningsRisk: earnings && earnings.risk ? str(earnings.risk) : null,
    },
  };
}

/* ============================================================
   匯出（雙棲）
   ============================================================ */

var ACTION_SYNTHESIS = {
  ACTIONS: ACTIONS,
  AS_DEFAULTS: AS_DEFAULTS,
  synthesize: synthesize,
  /* 內部函式也導出：測試要能單獨驗證某一層，不必每次都跑完整條 */
  _collectVetoes: collectVetoes,
  _matchSetup: matchSetup,
  _buildSizing: buildSizing,
  _buildSummary: buildSummary,
  _pickPrimaryConflict: pickPrimaryConflict,
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = ACTION_SYNTHESIS;
}

/*
 * 瀏覽器側掛到 SA 命名空間。用 `window.SA = window.SA || {}` 而不是
 * 假設它已存在：這支檔案可能比 app.js 先載入（sw.js 的 SHELL_ASSETS
 * 順序決定），先載入時 SA 還沒建立。
 */
if (typeof window !== 'undefined') {
  window.SA = window.SA || {};
  window.SA.actionSynthesis = ACTION_SYNTHESIS;
}
