/* ===================================================
   區域選取分析 — 框選互動 + 浮動面板
   ===================================================

   ── 這個模組取代了什麼 ────────────────────────────────────────
   舊版是「填兩個日期 + 按分析」，分析結果渲染在圖表下方的卡片裡。
   現在是「直接在圖上拖曳框選」，放開後在選取區旁彈出面板。

   為什麼要換：日期輸入要求使用者把「眼睛看到的那段形狀」
   翻譯成兩個日期。圖上看到的區間與輸入的日期之間永遠有落差
   （假日、視窗邊界、他其實只想框那 30 根）。
   框選讓「視覺範圍」就是「分析範圍」，中間沒有換算。

   ── 與既有手勢的衝突，以及怎麼解 ────────────────────────────
   這張圖原本就有：滾輪縮放、拖曳平移、雙指縮放、單指平移、hover。
   框選要吃掉「拖曳」，所以必須重新分配：

     桌面  拖曳 = 框選        Alt/中鍵拖曳 = 平移
     手機  單指拖曳 = 框選    雙指 = 縮放（不變）
     兩者  滾輪／雙指 = 縮放（不變）

   Alt 平移是刻意選的：桌機使用者要平移時按著 Alt，
   這個習慣在 GIS 與設計工具裡很常見；而「只是想平移」的頻率
   遠低於「想框一段」，所以讓框選拿走主要手勢是合理的。

   ── 效能：拖曳期間絕不重繪 canvas ───────────────────────────
   既有 drawChart 一次要 33ms（實測 hover 中位數），
   若在 mousemove 裡呼叫它，拖曳會變成 30fps 的卡頓。

   所以拖曳中的框是「一個 absolute 定位的 div」（#raMarquee），
   只改 left/width 兩個樣式屬性，不動 canvas。
   放開滑鼠才重繪一次，把選取區的底色畫上去。
   這樣滑動永遠跟手，不論資料有幾根。

  ── 計算在哪裡做 ────────────────────────────────────────────
  計量參數由 window.RangeMetrics 算（與伺服器同一份雙棲模組），
  在放開的瞬間同步算出，面板立刻有數字，不必等網路。
  趨勢／支撐壓力／型態這些較重的判讀才打 /api/range-analysis。

   ── AI 分析是「圖層中的一個工具」（v1.0.51） ────────────────
  這一段是後來補上的，動機很簡單：框選原本是「隨時隨地想拖就拖」，
  它不屬於任何圖層，也不會因為你關掉什麼而改變行為。但使用者真正
  在做的事是「用我現在開的這幾個圖層去看某一段」——圖層是眼睛，
  框選是範圍，兩者本來就該綁在一起。

  所以改成：
    1. 「AI 分析」在顯示圖層列裡有自己的一顆按鈕（外觀同圖層鈕）。
    2. 工具未開啟時，在圖上拖曳**不會**建立選取（狀態列說明原因）。
    3. 已開啟時框選，送出分析會一併帶上「現在開了哪些圖層」與
       「圖上實際畫出來的排列結果」，AI 據此解讀，而不是只看 K 線。

  為什麼預設是「開啟」而不是「關閉」：
    需求寫的是「必須先點選該工具才能選區域」，這句話在工具關閉後
    完全成立；但預設關閉等於讓所有既有使用者第一次拖曳毫無反應，
    而那個「沒有任何事發生」的體驗，與「功能壞了」無法區分。
    DEFAULT_TOOL_ON = false 就是嚴格模式，一行即可切換。
   =================================================== */
(function () {
  'use strict';

  var SA = window.SA = window.SA || {};

  /* ---------------- 常數：選取範圍的限制 ---------------- */

  /* 最少 2 根：少於 2 根連變化率都算不出來（沒有前一根可比）。
   * 拖不到 2 根就放開 → 視為誤觸，不彈面板。 */
  var MIN_BARS = 2;

  /* 最多 240 根。上限的理由不是效能（前端算 240 根仍然瞬間），
   * 而是**判讀品質**：超過 240 根時，區間內通常已經歷多個
   * 多空循環，「這段在漲還是在跌」這個問題本身就失去意義。
   * 與其給一個必然失真的答案，不如請使用者縮小範圍。 */
  var MAX_BARS = 240;

  /* 拖曳判定門檻（px）。低於這個距離視為「點擊」而非「拖曳」，
   * 保留原本的 hover／點按看單根資訊的行為。 */
  var DRAG_THRESHOLD = 6;

  /* 面板與選取區的最小間距（px） */
  var PANEL_GAP = 12;
  /* 面板與視窗邊界的安全距離 */
  var VIEWPORT_PAD = 10;

  /* ── AI 工具：開關與嚴格模式 ────────────────────────────────
   * DEFAULT_TOOL_ON 決定「載入時 AI 分析工具是開還是關」。
   *
   * ── 為什麼現在是 false（WB-20261206-02 · R3-B）───────────
   * 工具預設開啟時，左鍵拖曳＝框選，而「框選」是需要先想清楚要問什麼的
   * 低頻動作；「把圖往左右推一點」才是看盤時最高頻的動作。把高頻手勢
   * 讓給低頻功能，結果是每次想平移都得記得按 Alt —— 那是把成本轉嫁
   * 給使用者。
   *
   * 現在的手勢分工：
   *   · 左鍵拖曳（工具關閉）        → 平移          ← 預設，最省事
   *   · Shift + 左鍵拖曳（工具關閉） → 臨時框選      ← 不必先點按鈕
   *   · 左鍵拖曳（工具開啟）        → 框選
   *   · Alt + 左鍵（工具開啟）      → 平移
   *
   * ⚠ 所有檢查都讀 state.toolOn，不是讀這個常數，所以把常數改回 true
   *   就是完整回到舊行為，其餘邏輯不必動。 */
  var DEFAULT_TOOL_ON = false;

  /* 圖層 key → 中文標籤。
   * 這份對照刻意不從 DOM 讀 —— 使用者可能在某個視圖下
   * 該按鈕不存在，那時分析會少講一層而且沒有錯誤訊息。
   * 寫死在這裡，缺 key 時 fallback 成 key 本身，不會靜默丟掉。 */
  var LAYER_LABEL = {
    peak: '見頂',
    levels: '支撐壓力',
    trough: '見底',
    boll: '布林',
    vol: '量能',
    vp: '籌碼分佈',
    cmma: '五均線',
    fib: 'Fib 八階',
    chan: '通道',
    gaps: '缺口／內包',
    pattern: '進場型態',
  };

  /* 圖層的「讀圖意義」——送進 prompt 前先翻成人話。
   * AI 拿到 "cmma: true" 只能猜；拿到「五均線：檢視 EMA8/21/50/100/200
   * 的多空排列」才知道該往哪個方向解讀。 */
  var LAYER_MEANING = {
    peak: '找階段性高點（過熱噴出／失敗突破／結構破壞／趨勢破線四型）',
    levels: '找支撐壓力與買入區間帶，判斷現價在區間中的位置',
    trough: '找階段性低點（超賣恐慌／失敗破底／趨勢收復／結構修復四型）',
    boll: '看 20 日布林通道（2 倍標準差）的開口與位置',
    vol: '看成交量柱與量價配合',
    vp: '看成交量分佈（POC／VAH／VAL 三個籌碼密集價位）',
    cmma: '看 EMA8／EMA21／SMA50／SMA100／SMA200 五條均線的多空排列',
    fib: '看八階斐波那契回撤（0／0.236／0.382／0.5／0.618／0.786／0.886／1）',
    chan: '看平行通道的上軌／中軸／下軌與突破',
    gaps: '看未回補缺口與 Inside Bar',
    pattern: '找進場型態（VCP 突破／高緊旗形／回踩吞沒／威科夫震倉），'
      + '重點是突破價位、量比與止損參考',
  };

  /* 依陣列順序輸出，確保「排列結果」的敘述穩定可對照，
     不受 JS 物件鍵序影響（整數型 key 會被提前，這裡雖非整數，
     但固定順序讓測試與 prompt 都可預期）。 */
  var LAYER_ORDER = ['peak', 'levels', 'trough', 'boll', 'vol', 'vp',
    'cmma', 'fib', 'chan', 'gaps', 'pattern'];

  var state = {
    symbol: null,
    /* 最近一次的有效選取 {i0, i1, count}（完整序列座標） */
    sel: null,
    /* 最近一次的完整結果（供「重試 AI」用） */
    last: null,
    metrics: null,
    running: false,
    aiRunning: false,
    aiDone: false,
    /* 拖曳狀態 */
    drag: null,
    /* 面板是否開啟 */
    open: false,
    /* 這個模組自己的 timer，換標的要能全部取消 */
    timers: [],
    /* ── v1.0.51：AI 分析作為「圖層工具」的狀態 ──
     * toolOn         工具是否已選（未選時拖曳不建立選取）
     * lastLayers     這次分析送出的圖層快照（供面板顯示與重試）
     * aiHintShown    是否已提示過「請先開啟工具」（只提示一次，不洗版） */
    toolOn: DEFAULT_TOOL_ON,
    lastLayers: null,
    aiHintShown: false,
    heavySeq: 0,
    aiSeq: 0,
    heavyAbort: null,
    aiAbort: null,
  };

  var releaseFocusTrap = null;

  /**
   * 這台相機只能拍日線。
   *
   * 為什麼分鐘級也要擋：本模組的計量參數（日波動率、年化 ×√252、
   * 區間累積漲跌）全部以「一根 = 一個交易日」為單位定義。
   * 餵 5 分 K 進去，標籤寫「日」而數字是「5 分鐘」，是一句
   * 看起來專業的錯話 —— 而且不會有任何錯誤訊息。
   *
   * ⚠ 這裡不能再靠列舉。原本寫死 'hour' || 'week'，加上 5m/15m/30m
   *   之後新週期全部漏掉，於是分鐘級下選取區域會算出「日」波動率。
   *   改成「不在日線白名單裡就擋」。
   */
  function isBlockedTf() {
    var st = SA.state || {};
    var tf = st.tf || 'day';
    return tf !== 'day';
  }

  /** 給呼叫端用的「為什麼被擋」說明 */
  function blockedWhy() {
    var st = SA.state || {};
    var tf = st.tf || 'day';
    if (tf === 'week') return '週線模式不支援區域選取（計量參數以「日」為單位定義），請切回日線';
    if (tf === 'hour') return '小時線模式不支援區域選取（計量參數以「日」為單位定義），請切回日線';
    return '盤中（' + String(tf).replace(/m$/, '') + ' 分鐘）模式不支援區域選取'
      + '（計量參數以「日」為單位定義），請切回日線';
  }

  function syncCursor() {
    var cv = $('priceChart');
    if (cv) cv.classList.toggle('is-tool-off', !state.toolOn || isBlockedTf());
  }

  function abortHeavy() {
    state.heavySeq += 1;
    if (state.heavyAbort) {
      try { state.heavyAbort.abort(); } catch (e) { /* ignore */ }
      state.heavyAbort = null;
    }
    state.running = false;
  }

  function abortAi() {
    state.aiSeq += 1;
    if (state.aiAbort) {
      try { state.aiAbort.abort(); } catch (e) { /* ignore */ }
      state.aiAbort = null;
    }
    state.aiRunning = false;
  }

  function $(id) { return document.getElementById(id); }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function num(v, d) {
    if (v == null || !isFinite(v)) return '—';
    var p = Math.pow(10, d == null ? 2 : d);
    return String(Math.round(v * p) / p);
  }

  function fmtDate(t) {
    if (!t) return '—';
    var d = new Date(t);
    return d.getFullYear() + '/' + (d.getMonth() + 1) + '/' + d.getDate();
  }

  function clearTimers() {
    state.timers.forEach(function (id) { clearTimeout(id); });
    state.timers = [];
  }

  function later(fn, ms) {
    var id = setTimeout(fn, ms);
    state.timers.push(id);
    return id;
  }

  /* ---------------- 幾何：索引 ↔ 像素 ---------------- */

  /* 讀 canvas 的幾何契約（app.js 每幀掛在 #priceChart.__geom）。
   *
   * 這裡只讀不寫：任何改動都會與 drawChart 的下一幀衝突。
   * 回 null 表示「圖還沒畫好」，呼叫端必須放棄這次操作而不是猜。 */
  function geom() {
    var cv = $('priceChart');
    var g = cv && cv.__geom;
    if (!g || !g.series || !g.series.length) return null;
    return { cv: cv, g: g };
  }

  /* ---------------- 圖層：讀「現在開了哪些」與「畫出了什麼」 ----------------

     需求②「結合使用者已選的工具與目前排圖結果」有兩層，這裡各一支函式：

       activeLayers()  使用者勾了哪些圖層（意圖）
       layerContext()  這些圖層在圖上實際產出了什麼（結果）

     兩者都必要。只送意圖，AI 會說「你開了布林」然後沒有下文；
     只送結果，AI 不知道那個價位是被哪個圖層畫出來的。 */

  function activeLayers() {
    var ov = (SA.state && SA.state.overlays) || null;
    if (!ov) return [];
    var out = [];
    LAYER_ORDER.forEach(function (k) {
      if (ov[k]) out.push({ key: k, label: LAYER_LABEL[k] || k, meaning: LAYER_MEANING[k] || '' });
    });
    return out;
  }

  /* 取小數兩位並轉字串；null / NaN 一律回 null（不要回 "null"）。 */
  function px(v) {
    if (v == null || !isFinite(v)) return null;
    return String(Math.round(v * 100) / 100);
  }

  /* 把「本幀畫出來的排列結果」整理成可送出的純資料。
   *
   * 全部只讀 g（__geom），不重算任何指標 —— 重算會出現
     「AI 說的價位與你在圖上看到的不一樣」這種無法解釋的分歧。
   *
   * 每個區塊都做「空結果 → 明確說明」的處理：
     沒有標記就寫「此區間內未出現」，而不是留一個空陣列。
     留空陣列模型會自己補話，那正是幻覺的來源。 */
  function layerContext() {
    var gm = geom();
    if (!gm) return null;
    var g = gm.g;
    var on = {};
    activeLayers().forEach(function (l) { on[l.key] = true; });

    var ctx = { layers: activeLayers(), drawn: {} };
    var d = ctx.drawn;

    /* 選取範圍。**必須有 fallback** —— 這個函式會被 renderAiReady 與
     * 對外 API 呼叫，而那兩處都不能保證 state.sel 還在：
     * 換標的、按 Esc、關閉工具都會把它清成 null。
     *
     * 沒有這一段的後果是 TypeError（讀 null.i0），而且發生在
     * 渲染路徑上 —— 整個面板會停在「正在解讀…」不動，
     * console 只有一行看不出因果的錯誤。
     * 沒有選取時退回「整個可見區間」，語意上也正確：
     * 使用者看到的就是那一段。 */
    var lo = 0;
    var hi = Math.max(0, (g.n || 1) - 1);
    if (state.sel && state.sel.i0 != null && state.sel.i1 != null) {
      lo = state.sel.i0 - (g.viewStart || 0);
      hi = state.sel.i1 - (g.viewStart || 0);
      if (lo > hi) { var tmp = lo; lo = hi; hi = tmp; }
      lo = Math.max(0, lo);
      hi = Math.min((g.n || 1) - 1, hi);
    }
    var inSel = function (i) { return i >= lo && i <= hi; };

    /* ── 趨勢（trend key 已於 v1.0.50 自圖層列移除，但 state.overlays.trend
       仍可能存在——MODES 舊組合會寫回。這裡不讀它，只讀畫出來的標記，
       沒有標記就不提，避免 AI 講一個畫面上根本不存在的東西。 ── */
    if (g.trend && g.trend.length) {
      var tUp = 0; var tDown = 0;
      g.trend.forEach(function (s) { if (s.type === 'up') tUp += 1; else if (s.type === 'down') tDown += 1; });
      if (tUp || tDown) {
        d.trendMarkers = '多空轉折標記 ' + g.trend.length + ' 個（向上 ' + tUp + '、向下 ' + tDown + '）';
      }
    }

    /* ── 見頂 ── */
    if (on.peak) {
      var pks = (g.peaks || []).filter(function (p) { return inSel(p.peakIdx); });
      if (!pks.length) {
        d.peaks = '選取區間內沒有觸發見頂信號';
      } else {
        d.peaks = pks.map(function (p) {
          return (p.stageLabel || peakLabel(p.stage)) + '（' + (p.peakDate || p.date) + '）';
        }).join('、');
      }
    }

    /* ── 見底 ── */
    if (on.trough) {
      var trs = (g.troughs || []).filter(function (p) { return inSel(p.troughIdx); });
      if (!trs.length) {
        d.troughs = '選取區間內沒有觸發見底信號';
      } else {
        d.troughs = trs.map(function (p) {
          return (p.stageLabel || troughLabel(p.stage)) + '（' + (p.troughDate || p.date) + '）';
        }).join('、');
      }
    }

    /* ── 支撐壓力／買入區間：直接讀本幀畫出的水平線 ──
       讀 g.tiers 而不是重算 levels —— 那些線受 B2 配額限制（最多 5 條），
       重算會列出畫面上被降級省略的線，於是「AI 說的壓力」在圖上找不到。 */
    if (on.levels) {
      var tiers = (g.tiers || []);
      if (!tiers.length) {
        d.levels = '本幀沒有畫出支撐壓力線（可能超出配額或資料不足）';
      } else {
        d.levels = tiers.map(function (l) {
          return (l.label || l.tier) + ' ' + px(l.v);
        }).join('、');
      }
    }

    /* ── 籌碼分佈 ──
       POC／VAH／VAL 畫在 canvas 上，但沒有掛進 __geom（那是繪製階段的
       區域變數）。這裡不去猜、也不從 DOM 圖例的字串反推 ——
       反推會把「讀不到」變成「讀到錯的數字」，比缺一項更糟。
       只回報「這一層有開」，具體價位由伺服器端的分析提供。 */
    if (on.vp) d.vp = '已開啟（POC／VAH／VAL 籌碼密集價位）';

    /* ── 四工具：全在 g.cm ── */
    var cm = g.cm;
    if (cm) {
      if (on.cmma && cm.ma) {
        var m = cm.ma;
        var seg = [];
        ['ema8', 'ema21', 'sma50', 'sma100', 'sma200'].forEach(function (k) {
          if (m[k] != null && isFinite(m[k])) seg.push(k.toUpperCase() + ' ' + px(m[k]));
        });
        if (seg.length) {
          /* 多空排列：EMA8 > EMA21 > SMA50 為多頭排列（口語「多排」） */
          var aligned = (m.ema8 != null && m.ema21 != null && m.sma50 != null)
            ? (m.ema8 >= m.ema21 && m.ema21 >= m.sma50 ? '多頭排列'
              : (m.ema8 <= m.ema21 && m.ema21 <= m.sma50 ? '空頭排列' : '均線糾結')) : null;
          d.cmma = seg.join('、') + (aligned ? '（' + aligned + '）' : '');
        } else {
          d.cmma = '五均線無法計算（資料長度不足）';
        }
      }

      if (on.fib && cm.fib && cm.fib.levels) {
        var ks = cm.fib.keys || Object.keys(cm.fib.levels);
        var fseg = [];
        ks.forEach(function (k) {
          var v = cm.fib.levels[k];
          if (v != null && isFinite(v)) fseg.push(k + '=' + px(v));
        });
        if (fseg.length) {
          /* 不再加「八階：」前綴 —— layerFacts 會用圖層標籤開頭，
             兩處都寫就變成「Fib 八階：八階：0=…」。 */
          d.fib = fseg.join('、');
          if (cm.fib.anchor) {
            d.fib += '（錨定 ' + (cm.fib.anchor.lowDate || '') + ' 低 '
              + px(cm.fib.anchor.lowPrice) + ' → ' + (cm.fib.anchor.highDate || '')
              + ' 高 ' + px(cm.fib.anchor.highPrice) + '）';
          }
        } else {
          d.fib = '八階 Fibonacci 無法計算（找不到有效的波幅錨點）';
        }
      }

      if (on.chan && cm.channel) {
        var ch = cm.channel;
        var lastOf = function (arr) {
          if (!arr) return null;
          for (var i = arr.length - 1; i >= 0; i -= 1) {
            if (arr[i] != null && isFinite(arr[i])) return arr[i];
          }
          return null;
        };
        var up = lastOf(ch.upper); var mid = lastOf(ch.mid); var low2 = lastOf(ch.lower);
        if (up != null || low2 != null) {
          d.chan = '上軌 ' + (px(up) || '—') + '、中軸 ' + (px(mid) || '—')
            + '、下軌 ' + (px(low2) || '—')
            + (ch.kind ? '（' + ch.kind + '）' : '')
            + (ch.enclosed === true ? '，完整包絡' : '');
        } else {
          d.chan = '通道無法計算（轉折點不足）';
        }
      }

      if (on.gaps) {
        var un = (cm.gaps || []).filter(function (gp) { return !gp.filled; });
        if (!un.length) {
          d.gaps = '選取視窗內沒有未回補缺口';
        } else {
          d.gaps = un.slice(-5).map(function (gp) {
            return (gp.dir === 'up' ? '向上' : '向下') + '缺口 '
              + px(gp.bottom) + '~' + px(gp.top);
          }).join('、');
        }
        if (cm.insideBars && cm.insideBars.length) {
          d.gaps += '；Inside Bar ' + cm.insideBars.length + ' 個';
        }
      }
    }

    /* ── 布林與量能：這兩個不走 g.cm，由繪製時直接算。
       布林讀不到個別值（畫的是path），只回報「有無開啟」，
       並由伺服器端的分析補上數字——誠實的作法，
       勝過在這裡硬猜一組上下軌。 ── */
    if (on.boll) d.boll = '已開啟（20 日均線 ±2 倍標準差）';
    if (on.vol) d.vol = '已開啟（下方成交量柱）';

    /**
     * ── 進場型態：讀 state.patterns，不重算 ──────────────────
     *
     * 為什麼不呼叫 PatternCore.scanPatterns()：
     *   drawChart 已經算過一次並存在 state.patterns（含快取鍵）。
     *   這裡再算一次會得到相同結果，但代價是每次開面板都多花 10ms，
     *   而更糟的是「兩次計算可能不同」——若序列在兩次呼叫之間更新
     *   （例如剛換標的），送給 AI 的型態就與畫面不一致了。
     *
     * 只取「落在選取區間內」的型態：使用者框了一段，問的是那一段，
     * 把區間外的型態塞給 AI 會讓它講出圖上根本沒有的價位。
     */
    if (on.pattern) {
      var pt = (SA.state && SA.state.patterns) || null;
      var marks = (pt && pt.ok && pt.marks) ? pt.marks : [];
      var vtStart = g.viewStart || 0;
      var inRange = marks.filter(function (m) {
        return m.idx >= lo + vtStart && m.idx <= hi + vtStart;
      });
      if (!pt) {
        d.pattern = '圖層已開啟，但型態尚未計算完成';
      } else if (!pt.ok) {
        d.pattern = '型態計算未完成（' + (pt.note || '原因不明') + '）';
      } else if (!inRange.length) {
        d.pattern = '選取區間內沒有符合條件的進場型態';
      } else {
        d.pattern = inRange.map(function (m) {
          var seg = m.label + '（' + (m.date || '') + '）收盤 ' + px(m.price);
          if (m.pivotPrice != null) seg += '、樞軸 ' + px(m.pivotPrice);
          if (m.volRatio != null) seg += '、量比 ' + m.volRatio.toFixed(2) + '×';
          if (m.stopLoss != null) seg += '、止損參考 ' + px(m.stopLoss);
          return seg;
        }).join('；');
      }
    }

    return ctx;
  }

  /* 標記型態的中文標籤。
   *
   * ⚠ 兩件事必須對齊 lib/peak-core.js 與 lib/trough-core.js：
   *   1. stage 的值是**大寫**（'OVERHEAT'/'FAILED'/'TREND'/'STRUCT'），
   *      不是 camelCase。寫成 blowoff/failedBreak 會全部落到 fallback，
   *      AI 收到的就是「OVERHEAT（2025-12-05）」這種半中半英的字串，
   *      而使用者看到的是圖上的「過熱噴出」——兩邊對不起來。
   *   2. 見底與見頂有兩個同名 code（STRUCT / TREND vs RECLAIM），
   *      但 label 不同（結構破壞 vs 結構修復）。所以兩張表必須分開，
   *      不能合併成一張「通用」對照。
   *
   * 這份複本的存在理由：g.peaks / g.troughs 的 drawn 項只帶 stage，
   * 不帶 stageLabel（後者是繪製時才組的區域變數）。
   * 若改成從 __geom 帶 label，就得動 app.js 的繪製路徑 ——
   * 為了顯示一個字串去改熱路徑，代價不對。 */
  var PEAK_LABEL = {
    OVERHEAT: '過熱噴出', FAILED: '失敗突破', STRUCT: '結構破壞', TREND: '趨勢破線',
  };
  var TROUGH_LABEL = {
    OVERSOLD: '超賣恐慌', FAILED_BD: '失敗破底', STRUCT: '結構修復', RECLAIM: '趨勢收復',
  };
  function peakLabel(s) { return PEAK_LABEL[s] || s || '見頂'; }
  function troughLabel(s) { return TROUGH_LABEL[s] || s || '見底'; }

  /* 游標 x → 可見區間的索引（0-based）。
   * 與 app.js 的 onMove 用同一個公式，否則框選範圍與 hover 會差一根。 */
  function idxAt(g, clientX) {
    var rect = $('priceChart').getBoundingClientRect();
    var x = clientX - rect.left;
    var i = Math.round((x - g.padL - g.slot / 2) / g.slot);
    return Math.max(0, Math.min(g.n - 1, i));
  }

  /* 可見索引 → 完整序列索引。
   * 前端拿到的 candles 是完整序列，可見區間是它的一段切片。
   * 送給伺服器的索引必須是完整序列座標，否則縮放過就會對不上。 */
  function toFull(g, visibleIdx) {
    return (g.viewStart || 0) + visibleIdx;
  }

  /* ---------------- 框選：拖曳 ---------------- */

  function marqueeEl() {
    var el = $('raMarquee');
    if (el) return el;
    el = document.createElement('div');
    el.className = 'ra-marquee';
    el.id = 'raMarquee';
    el.hidden = true;
    /* 掛在 canvas 的父容器（.chart-wrap）內，
       這樣座標系與 canvas 完全一致，不必換算頁面偏移。 */
    var cv = $('priceChart');
    (cv && cv.parentNode ? cv.parentNode : document.body).appendChild(el);
    return el;
  }

  function hintEl() {
    var el = $('raDragHint');
    return el || null;
  }

  /* 把選取區畫成半透明矩形。
   * 用「兩個索引」而不是「兩個像素」當真實來源：
   * 視窗縮放時像素會變，索引不會。
   *
   * marquee 的父容器是 .chart-wrap，而 canvas 也是它的子元素，
   * 兩者左上角相同，所以座標可以直接用（不必扣父容器偏移）。
   * 這一點若搞錯，框會整體偏移 padL 那麼多而看起來「差一格」。
   */
  function paintMarquee(g, i0, i1) {
    var el = marqueeEl();
    if (!el) return;
    var a = Math.min(i0, i1);
    var b = Math.max(i0, i1);

    /* xOf 回的是該根的中心點，所以左右各加減半個 slot。 */
    var x0 = g.xOf(a) - g.slot / 2;
    var x1 = g.xOf(b) + g.slot / 2;

    el.hidden = false;
    el.style.left = Math.max(0, x0) + 'px';
    el.style.width = Math.max(2, x1 - Math.max(0, x0)) + 'px';
    /* 垂直範圍就是繪圖區（不含上下的軸標籤區） */
    el.style.top = g.padT + 'px';
    el.style.height = g.plotH + 'px';
  }

  function showDragHint(text, clientX, clientY) {
    var el = hintEl();
    if (!el) return;
    if (!text) { el.hidden = true; return; }
    el.hidden = false;
    el.textContent = text;
    /* 跟著游標，但不超出視窗右緣 */
    var w = el.offsetWidth || 120;
    var left = Math.min(window.innerWidth - w - 8, clientX + 14);
    el.style.left = Math.max(8, left) + 'px';
    el.style.top = Math.max(8, clientY - 34) + 'px';
  }

  /* ---------------- 工具開關（對外 API 與按鈕共用同一條路徑） ----------------

     為什麼要有這支而不是讓按鈕直接改 state.toolOn：
     對外 API（SA.rangeAnalysis.setTool）與 DOM 按鈕都必須走同一條，
     否則會出現「程式設 true 但按鈕沒亮」這種兩邊不同步的狀態。
     這正是既有 applyMode 的問題（它自己同步 class、不通知任何人）。 */

  function paintToolBtn() {
    var b = $('raToolBtn');
    if (!b) return;
    var on = !!state.toolOn;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
    /* title 每次重寫，但**必須保留快捷鍵說明**。
     *
     * 這是實際踩到的：第一版 paintToolBtn 寫的 title 沒提快捷鍵，
     * 而 HTML 靜態 title 有 —— 於是 init() 一跑，靜態那份就被蓋掉，
     * 使用者在工具列上再也看不到「A 切換」這個線索。
     * 靜態屬性被 JS 覆寫是很常見的資訊遺失方式，因此這裡直接
     * 把快捷鍵寫進產生器，而不是依賴 HTML 的初始值。 */
    b.title = (on
      ? 'AI 分析：已啟用，可在圖上拖曳框選一段進行分析（再點一次關閉；Alt＋拖曳可平移）'
      : 'AI 分析：停用中。左鍵拖曳是平移；按住 Shift 拖曳可直接框選，或點此啟用工具')
      + '　·　快捷鍵 A 切換';
  }

  function setTool(on) {
    var next = !!on;
    if (next === state.toolOn) { paintToolBtn(); return; }
    state.toolOn = next;

    if (!next) {
      /* 關閉工具時把進行中的拖曳與既有選取一起收掉。
       *
       * 若不收：畫面上會留著一塊「已選取」的底色與一個面板，
       * 但使用者已經把工具關了 —— 那個殘留物沒有任何操作能解釋它，
       * 而且下次拖曳不會更新它。與其留下孤兒，不如清乾淨。 */
      state.drag = null;
      abortHeavy();
      abortAi();
      var cv = $('priceChart');
      if (cv) cv.classList.remove('is-selecting');
      var mq = $('raMarquee');
      if (mq) { mq.hidden = true; mq.classList.remove('is-committed'); }
      showDragHint('', 0, 0);
      clearSelection();
      setStatus('AI 分析工具已停用　·　左鍵拖曳＝平移，Shift＋拖曳＝框選', null);
    } else {
      state.aiHintShown = false;
      setStatus('AI 分析已啟用　·　在圖上按住拖曳即可框選一段，放開後自動分析（Alt＋拖曳仍可平移）', null);
    }

    paintToolBtn();
    /* 圖表游標要跟著換：工具關閉或非日線時不該顯示 col-resize */
    syncCursor();
  }

  /* 工具沒開時呼叫：說明一次原因與兩條可行路徑。
   *
   * 為什麼要「只提示一次」：使用者可能在工具關閉的狀態下連續按幾次
   * （想確認是不是壞了）。每按一次就重寫一次狀態列，訊息會閃個不停，
   * 反而更像故障。第一次講清楚，之後就安靜。
   *
   * ⚠ 什麼時候**不該**呼叫它：左鍵拖曳。工具關閉時拖曳就是平移，
   * 那是預設手勢、不是誤操作，提示只會讓正常操作看起來像失敗。
   * 目前唯一的呼叫點是「R 重選」——那是真的走不通的死路。 */
  function warnToolOff() {
    if (state.aiHintShown) return;
    state.aiHintShown = true;
    setStatus('要框選請按 A 開啟「AI 分析」，或按住 Shift 直接拖曳。', 'warn');
    /* 提示同時讓那顆按鈕閃一下：只在文字裡講「去點某個東西」，
       使用者的下一個動作是回頭找——閃一下省掉那趟搜尋。 */
    var b = $('raToolBtn');
    if (b) {
      b.classList.add('is-nudge');
      later(function () { b.classList.remove('is-nudge'); }, 1600);
    }
  }

  function beginDrag(clientX, clientY, ev) {
    /*
     * ── 誰有資格框選 ─────────────────────────────────────
     * 工具關閉時，左鍵拖曳是「平移」，由 app.js 的 mousedown 接手；
     * 此時**不要**呼叫 warnToolOff()。使用者是在平移，不是在找按鈕，
     * 每次拖曳都跳一句「請先點 AI 分析」只會被當成故障訊息。
     *
     * 工具關閉但按著 Shift → 臨時框選（不必先切工具）。
     * 這條是 WB-20261206-02 新增：預設手勢換成平移之後，
     * 如果不給一個「當場就能框」的入口，框選等於被藏起來。
     *
     * 事件順序注意：pointerdown 比 mousedown 早，所以這裡先跑。
     * 這裡回 false 之後，app.js 的 mousedown 才會看到同一個手勢並開始平移。
     */
    var shift = !!(ev && ev.shiftKey);
    if (!state.toolOn && !shift) {
      /* 純平移手勢：安靜退出，不提示、不動狀態 */
      return false;
    }

    if (isBlockedTf()) {
      syncCursor();
      var blocked = seriesInfo();
      setStatus((blocked && blocked.why) || '目前週期不支援區域選取，請切回日線', 'warn');
      return false;
    }

    var gm = geom();
    if (!gm) return false;

    var g = gm.g;
    var rect = $('priceChart').getBoundingClientRect();
    var x = clientX - rect.left;
    /* 必須在繪圖區內（右側價格軸留白不算） */
    if (x < g.padL - 2 || x > g.padL + g.plotW + 2) return false;

    var i = idxAt(g, clientX);
    state.drag = {
      active: false,        /* 尚未超過門檻 */
      i0: i,
      i1: i,
      x0: clientX,
      y0: clientY,
      moved: false,
      /* 記錄這次是否按著 Alt（Alt = 平移，交給 app.js 處理） */
      alt: !!(ev && (ev.altKey || ev.button === 1)),
    };
    return true;
  }

  function updateDrag(clientX, clientY) {
    var d = state.drag;
    if (!d || d.alt) return;
    var gm = geom();
    if (!gm) return;

    /* 超過門檻才真的進入框選。
     * 沒有這一步，任何一次點擊都會被當成「框了 1 根」而彈面板。 */
    if (!d.active) {
      if (Math.abs(clientX - d.x0) < DRAG_THRESHOLD) return;
      d.active = true;
      $('priceChart').classList.add('is-selecting');
      closePanel();   /* 開始新框選時，先把舊面板收掉 */
    }

    d.i1 = idxAt(gm.g, clientX);
    d.moved = true;

    var a = Math.min(d.i0, d.i1);
    var b = Math.max(d.i0, d.i1);
    var count = b - a + 1;

    /* 超過上限時「吸附」到上限，而不是拒絕。
     * 使用者拖過頭是常態（他只想框一段，手滑出去），
     * 直接擋掉會讓人以為框選壞了。吸附並在提示裡講清楚即可。 */
    var clamped = false;
    if (count > MAX_BARS) {
      if (d.i1 > d.i0) d.i1 = d.i0 + MAX_BARS - 1;
      else d.i1 = d.i0 - MAX_BARS + 1;
      d.i1 = Math.max(0, Math.min(gm.g.n - 1, d.i1));
      clamped = true;
      count = Math.abs(d.i1 - d.i0) + 1;
    }

    paintMarquee(gm.g, d.i0, d.i1);
    showDragHint(
      (clamped ? '已達上限 ' + MAX_BARS + ' 根　·　' : '')
      + count + ' 根'
      + (count < MIN_BARS ? '（太少）' : ''),
      clientX, clientY
    );
  }

  function endDrag() {
    var d = state.drag;
    state.drag = null;
    var cv = $('priceChart');
    if (cv) cv.classList.remove('is-selecting');

    var el = $('raMarquee');
    if (el) el.hidden = true;
    showDragHint('', 0, 0);

    if (!d || d.alt || !d.active) return;   /* 只是點擊，交給既有 hover */

    var a = Math.min(d.i0, d.i1);
    var b = Math.max(d.i0, d.i1);
    var count = b - a + 1;

    if (count < MIN_BARS) {
      setStatus('選取範圍太短（' + count + ' 根），至少要 ' + MIN_BARS
        + ' 根才能計算變化率。請重新拖曳。', 'warn');
      return;
    }

    var gm = geom();
    if (!gm) return;

    var full0 = toFull(gm.g, a);
    var full1 = toFull(gm.g, b);
    selectRange(full0, full1);
  }

  /* ---------------- 序列來源：決定「哪一份資料」與「哪個 range ---------------- */

  /* 這個函式存在的唯一理由是修掉一個嚴重的座標錯誤。
   *
   * 原本前端固定用 range=2y 打 /api/range-analysis，但畫面上畫的是
   * 250 根（1 年）。於是「框第 61–100 根」送給伺服器後，伺服器從
   * 501 根的序列切第 61–100 根 —— 那是**一年前**的同一個位置。
   * 面板照樣有數字、趨勢照樣有方向，只是分析的區間完全不是
   * 使用者框的那一段。這種錯誤沒有任何視覺線索，比當掉更危險。
   *
   * 修法：索引只在本機使用，送給伺服器的是「日期」。日期在
   * 交易日上是一對一的，沒有基準問題；range 只負責讓伺服器
   * 取到「涵蓋這些日期」的足夠資料。
   *
   * 週線直接擋掉：計量模組的「日波動率」「年化 ×√252」都是以
   * 日線為單位定義的，餵週線進去的話標籤寫「日」、數字是「週」，
   * 是一句看起來專業的錯話。與其給錯答案，不如說清楚不支援。 */
  function seriesInfo() {
    var st = SA.state || {};
    /* 週線／小時線／分鐘級：一律不支援，reason 交給呼叫端顯示 */
    if (isBlockedTf()) {
      return { blocked: true, why: blockedWhy() };
    }
    var d = st.data;
    if (!d || !d.series) return null;
    /* 使用者切過 2y／5y 時，畫面上是 state.kline.candles，
       而 range 必須跟著它，否則伺服器取的視窗不含這些日期。
       ⚠ 只認 interval==='1d' 的那份：盤中序列若殘留在 state.kline
          （例如剛從 5m 切回日線），拿它去算區間統計會把 250 根
          5 分 K 當成 250 個交易日。 */
    if (st.kline && st.kline.candles && st.kline.candles.length
        && String(st.kline.interval || '1d') === '1d') {
      return { cs: st.kline.candles, range: st.klineRange || '2y' };
    }
    var daily = d.series.daily;
    if (!daily || !daily.length) return null;
    /* 預設畫面是 250 根，等同 range=1y */
    return { cs: daily, range: '1y' };
  }

  /* 由完整序列切出選取的 K 線。
   * 刻意用「畫面正在畫的那一份」，而不是另外打 /api/kline ——
   * 另打一次可能命中不同快取，於是「你框的那段」與「我算的那段」
   * 不是同一段。 */
  function candlesFor(full0, full1) {
    var info = seriesInfo();
    if (!info || info.blocked) return null;
    var cs = info.cs;
    if (full1 >= cs.length) return null;
    return cs.slice(full0, full1 + 1);
  }

  /* t（毫秒）→ YYYY-MM-DD（UTC）。
   * 必須與伺服器 lib/range-analysis 的 isoDate 一致：兩邊都用
   * toISOString，才不會因為時區差一天而少一根。 */
  function isoDay(t) {
    if (!t) return null;
    var d = new Date(t);
    if (isNaN(d.getTime())) return null;
    return d.toISOString().slice(0, 10);
  }

  function selectRange(full0, full1) {
    var info = seriesInfo();
    if (!info) {
      setStatus('圖表資料尚未就緒，請稍候再試', 'warn');
      return;
    }
    if (info.blocked) {
      setStatus(info.why, 'warn');
      return;
    }

    var cs = candlesFor(full0, full1);
    if (!cs) {
      setStatus('圖表資料尚未就緒，請稍候再試', 'warn');
      return;
    }

    /* 選取狀態同時記「索引」與「日期」：
     *   索引 → 本機畫遮罩、本機算計量參數（快）
     *   日期 → 送給伺服器（跨端唯一不會有基準歧義的座標）
     * 兩者都是一對一的，所以不會出現「畫的是 A、算的是 B」。 */
    var firstDay = isoDay(cs[0].t);
    var lastDay = isoDay(cs[cs.length - 1].t);
    state.sel = {
      i0: full0,
      i1: full1,
      count: full1 - full0 + 1,
      from: firstDay,
      to: lastDay,
      range: info.range,
    };

    /* 先在本地算計量參數 — 不等網路，面板立刻有數字。
     * 這是整個模組最重要的一步：使用者放開滑鼠的瞬間就看到東西，
     * 而不是看著轉圈。 */
    var RM = window.RangeMetrics;
    var m = RM ? RM.compute(cs) : null;
    state.metrics = m;

    openPanel();
    if (!m || !m.ok) {
      renderMetricsBlocked(m);
      renderSummaryBlocked(m);
      renderAiIdle('資料不足，未進行 AI 分析');
      setStatus('選取範圍資料不足', 'warn');
      return;
    }

    renderSummary(m);
    renderMetrics(m);
    paintSelectionOverlay();

    /* 再打 API 取趨勢／支撐壓力／型態（較重的判讀）。
     * 這一步是非阻塞的：面板已經顯示數字，這只是補上第二、三塊。 */
    fetchHeavy(state.sel);
  }

  function paintSelectionOverlay() {
    var gm = geom();
    if (!gm || !state.sel) return;
    /* 用「可見區間」的索引重畫底色。state.sel 是完整座標，
       要扣掉 viewStart 才是可見座標。 */
    var v0 = state.sel.i0 - (gm.g.viewStart || 0);
    var v1 = state.sel.i1 - (gm.g.viewStart || 0);
    var el = marqueeEl();
    if (!el) return;
    /* 完全在視窗外就不畫（縮放後可能整個跑出去） */
    if (v1 < 0 || v0 > gm.g.n - 1) { el.hidden = true; return; }
    paintMarquee(gm.g, Math.max(0, v0), Math.min(gm.g.n - 1, v1));
    el.classList.add('is-committed');
  }

  /* 打伺服器取「較重的判讀」。
   *
   * 傳日期而不傳索引 —— 這是上面 seriesInfo 那段註解講的座標錯誤的修正。
   * 伺服器收到 from/to 後用它自己的序列按日期篩選，不論它那份是
   * 250 根還是 501 根，篩出來的交易日都一樣。索引只在瀏覽器內部用。
   *
   * range 仍要傳：它決定伺服器取多長的序列。若選取的是 5y 的一小段，
   * 傳 range=1y 會讓伺服器取到不含該段日期的資料，篩完變成空的。 */
  function fetchHeavy(sel) {
    if (!state.symbol) return;
    var s = sel || state.sel;
    if (!s || !s.from || !s.to) return;

    abortHeavy();
    abortAi();
    var mySeq = state.heavySeq;
    var ac = typeof AbortController === 'function' ? new AbortController() : null;
    state.heavyAbort = ac;
    state.running = true;
    renderAiLoading();
    setStatus('已選取 ' + s.count + ' 根 K 線，正在分析…', 'busy');

    var url = '/api/range-analysis?symbol=' + encodeURIComponent(state.symbol)
      + '&from=' + s.from + '&to=' + s.to
      + '&range=' + encodeURIComponent(s.range || '1y');

    var fetchOpts = { headers: { Accept: 'application/json' } };
    if (ac) fetchOpts.signal = ac.signal;

    fetch(url, fetchOpts)
      .then(function (r) {
        return r.json().then(function (j) {
          return { status: r.status, body: j };
        }, function () {
          return { status: r.status, body: null };
        });
      })
      .then(function (res) {
        if (mySeq !== state.heavySeq) return;
        state.heavyAbort = null;
        state.running = false;
        var j = res.body;

        if (!j) {
          renderHeavyError('伺服器回應格式錯誤', true);
          setStatus('分析失敗：伺服器回應格式錯誤', 'error');
          return;
        }

        if (j.ok === false) {
          var err = j.error || {};
          renderHeavyError(err.message || '無法取得分析結果', true, err.hint);
          setStatus('分析失敗：' + (err.message || '無法取得分析結果'), 'error');
          return;
        }

        if (j.analyzeOk === false) {
          state.last = j;
          var why = (j.blockers && j.blockers.length)
            ? j.blockers.join('；')
            : '此區間資料不足以分析';
          renderHeavyBlocked(why);
          setStatus('已選取 ' + s.count + ' 根，但資料不足以判讀', 'warn');
          return;
        }

        state.last = j;
        if (j.metrics && j.metrics.ok) {
          state.metrics = j.metrics;
          renderMetrics(j.metrics);
        }
        renderHeavy(j);
        renderAiReady();
        setStatus('已選取 ' + s.count + ' 根 K 線（'
          + fmtDate(j.range && j.range.actualFrom ? Date.parse(j.range.actualFrom) : null)
          + ' – '
          + fmtDate(j.range && j.range.actualTo ? Date.parse(j.range.actualTo) : null)
          + '）', 'ok');
      })
      .catch(function (e) {
        if (mySeq !== state.heavySeq) return;
        if (e && e.name === 'AbortError') return;
        state.heavyAbort = null;
        state.running = false;
        renderHeavyError('連線失敗：' + (e && e.message ? e.message : '未知錯誤'), true);
        setStatus('分析失敗：連線中斷，可重試', 'error');
      });
  }

  /* ---------------- 面板：開關與定位 ---------------- */

  function openPanel() {
    var p = $('raPanel');
    if (!p) return;
    p.hidden = false;
    state.open = true;
    if (releaseFocusTrap) {
      try { releaseFocusTrap(); } catch (e) { /* ignore */ }
      releaseFocusTrap = null;
    }
    if (window.SA && typeof SA.trapFocus === 'function') {
      releaseFocusTrap = SA.trapFocus(p, function () {
        closePanel(true);
        clearSelection();
      });
    }
    /* 先顯示再定位：hidden 的元素量不到尺寸，
       在那之前算位置只會得到 0，面板會黏在左上角。 */
    positionPanel();
    requestAnimationFrame(positionPanel);
  }

  function closePanel(restoreFocus) {
    var p = $('raPanel');
    if (!p) return;
    if (!state.open && p.hidden) return;
    p.hidden = true;
    state.open = false;
    var el = $('raMarquee');
    if (el) { el.hidden = true; el.classList.remove('is-committed'); }
    if (releaseFocusTrap) {
      try { releaseFocusTrap(); } catch (e) { /* ignore */ }
      releaseFocusTrap = null;
    }
    if (restoreFocus && (!document.activeElement || document.activeElement === document.body)) {
      var cv = $('priceChart');
      if (cv && typeof cv.focus === 'function') {
        try { cv.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
      }
    }
  }

  function clearSelection() {
    abortHeavy();
    abortAi();
    closePanel();
    state.sel = null;
    state.last = null;
    state.metrics = null;
    state.aiDone = false;
    /* 提示文字必須反映工具狀態。
     * 工具關著卻寫「在圖上拖曳即可框選」是在教使用者做一件不會成功的事 ——
     * 他會拖、會沒反應、然後合理判斷這個功能壞了。
     * 但兩種狀態下「尚未選取」都是事實，選取狀態不可因為工具關著就不講：
     * 狀態列是使用者唯一能確認「我現在有沒有框到東西」的地方。 */
    setStatus(state.toolOn
      ? '尚未選取　·　在圖上按住拖曳即可框選，放開後自動分析'
      : '尚未選取　·　左鍵拖曳＝平移；按住 Shift 拖曳（或按 A 開啟工具）可框選', null);
    var r = $('raRecent');
    if (r) r.hidden = true;
  }

  /* 面板定位：貼在選取區旁邊，優先放在右側；右側不夠就放左側；
     兩側都不夠就放在上方或下方，總之**不覆蓋選取區**。
     這是需求明文要求的一點，也是這個函式存在的唯一理由。 */
  function positionPanel() {
    var p = $('raPanel');
    var cv = $('priceChart');
    var gm = geom();
    if (!p || !cv || !gm || !state.sel || p.hidden) return;

    var cvRect = cv.getBoundingClientRect();
    var pw = p.offsetWidth;
    var ph = p.offsetHeight;
    var vw = window.innerWidth;
    var vh = window.innerHeight;

    /* 選取區在「視窗座標」中的左右界 */
    var v0 = Math.max(0, state.sel.i0 - (gm.g.viewStart || 0));
    var v1 = Math.min(gm.g.n - 1, state.sel.i1 - (gm.g.viewStart || 0));
    var selLeft = cvRect.left + gm.g.xOf(v0) - gm.g.slot / 2;
    var selRight = cvRect.left + gm.g.xOf(v1) + gm.g.slot / 2;
    var selTop = cvRect.top + gm.g.padT;
    var selBottom = cvRect.top + gm.g.padT + gm.g.plotH;

    var left;
    var top;

    /* 窄螢幕（手機）：一律貼齊底部，變成底部抽屜。
       在手機上「放在選取區旁邊」等於必然遮住一大塊圖，
       而且手指會擋住面板。改成底部固定、可捲動，是唯一合理的選擇。 */
    if (vw <= 720) {
      p.classList.add('is-bottom');
      p.style.left = '0px';
      p.style.top = 'auto';
      p.style.right = '0px';
      p.style.bottom = '0px';
      p.style.maxHeight = Math.min(vh * 0.62, vh - 60) + 'px';
      return;
    }
    p.classList.remove('is-bottom');
    p.style.bottom = 'auto';
    p.style.right = 'auto';
    p.style.maxHeight = Math.min(vh - 2 * VIEWPORT_PAD, 640) + 'px';

    /* 右側放得下？ */
    if (selRight + PANEL_GAP + pw <= vw - VIEWPORT_PAD) {
      left = selRight + PANEL_GAP;
    } else if (selLeft - PANEL_GAP - pw >= VIEWPORT_PAD) {
      left = selLeft - PANEL_GAP - pw;
    } else {
      /* 兩側都放不下（選取區幾乎佔滿寬度）：
         放在圖的上方或下方，且不覆蓋整個圖。
         這裡選「貼齊右緣、垂直置中」，並限制高度，
         至少讓選取區的上下仍可見。 */
      left = vw - pw - VIEWPORT_PAD;
      p.classList.add('is-floating');
    }

    /* 垂直：與選取區上緣對齊，但不超出視窗 */
    top = selTop;
    if (top + ph > vh - VIEWPORT_PAD && top + ph > selBottom) {
      top = Math.max(VIEWPORT_PAD, vh - ph - VIEWPORT_PAD);
    }
    top = Math.max(VIEWPORT_PAD, Math.min(top, vh - ph - VIEWPORT_PAD));

    /* 最終防線：若算出來的位置仍與選取區重疊，往右推。
     * 這一步不能省——上面三個分支在極端情況下（面板很寬、
     * 選取區置中）仍可能重疊。 */
    var overlaps = !(left + pw < selLeft || left > selRight
      || top + ph < selTop || top > selBottom);
    if (overlaps) {
      var candidate = selRight + PANEL_GAP;
      if (candidate + pw <= vw - VIEWPORT_PAD) left = candidate;
      else left = Math.max(VIEWPORT_PAD, selLeft - PANEL_GAP - pw);
    }

    p.style.left = Math.round(left) + 'px';
    p.style.top = Math.round(top) + 'px';
  }

  /* ---------------- 面板：三塊內容 ---------------- */

  function setStatus(msg, kind) {
    var el = $('raStatus');
    if (!el) return;
    el.textContent = msg;
    el.className = 'ra-status' + (kind ? ' is-' + kind : '');
  }

  /* ── 第 1 塊：選取摘要 ─────────────────────────────────────
     只放「你選了哪一段」，不放任何計算結果。
     這樣使用者一眼就能確認「我框到的和我想要的是同一段」。 */
  function renderSummary(m) {
    var el = $('raSummary');
    if (!el) return;
    var v = m.values;
    el.innerHTML = '<h4 class="ra-h">選取摘要</h4>'
      + '<div class="ra-sum-row">'
      + '<span class="ra-sum-k">期間</span>'
      + '<span class="ra-sum-v">' + esc(fmtDate(v.firstT)) + ' – ' + esc(fmtDate(v.lastT)) + '</span>'
      + '</div>'
      + '<div class="ra-sum-row">'
      + '<span class="ra-sum-k">資料筆數</span>'
      + '<span class="ra-sum-v">' + v.bars + ' 根 K 線'
      + (m.thin ? '<span class="ra-warn-inline">樣本偏少</span>' : '') + '</span>'
      + '</div>'
      + '<div class="ra-sum-row">'
      + '<span class="ra-sum-k">價格區間</span>'
      + '<span class="ra-sum-v">' + num(v.low) + ' – ' + num(v.high) + '</span>'
      + '</div>'
      + (m.notes && m.notes.length
        ? '<p class="ra-note">' + esc(m.notes.join('；')) + '</p>' : '');

    updateTitle(v);
  }

  function renderSummaryBlocked(m) {
    var el = $('raSummary');
    if (!el) return;
    el.innerHTML = '<h4 class="ra-h">選取摘要</h4>'
      + '<p class="ra-blocked-text">'
      + esc(m && m.reason ? m.reason : '選取範圍內的資料不足') + '</p>'
      + '<p class="ra-blocked-hint">請拖曳選取至少 ' + MIN_BARS
      + ' 根 K 線（建議 10 根以上）。</p>';
    updateTitle(null);
  }

  function updateTitle(v) {
    var t = $('raPanelTitle');
    var sc = $('raPanelScope');
    if (!t || !sc) return;
    t.textContent = '區域分析';
    if (!v) { sc.textContent = '資料不足'; return; }
    sc.textContent = v.bars + ' 根　·　' + fmtDate(v.firstT) + ' – ' + fmtDate(v.lastT);
  }

  /* ── 第 2 塊：計量參數 ─────────────────────────────────────
     每一格都附 definition（hover 顯示）。不附的話，
     「變異程度 24.74%」這種數字使用者無從判斷是高還是低。 */
  function renderMetrics(m) {
    var el = $('raMetrics');
    if (!el) return;
    var cells = (m.metrics || []).map(function (x) {
      var tone = x.tone ? ' is-' + x.tone : '';
      return '<div class="ra-cell"'
        + (x.definition ? ' title="' + esc(x.definition) + '"' : '')
        + '>'
        + '<span class="ra-cell-k">' + esc(x.label) + '</span>'
        + '<span class="ra-cell-v' + tone + '">' + esc(x.display) + '</span>'
        + '<span class="ra-cell-u">' + esc(x.unit || '') + '</span>'
        + '</div>';
    }).join('');
    /* 保留既有的走勢判讀區：renderMetrics 會被呼叫兩次
       （本地算完一次、伺服器回來再覆寫一次），第二次若直接
       覆寫 innerHTML，第一次附加的判讀區就消失了。 */
    var keepJudge = el.querySelector('.ra-judge-box');
    el.innerHTML = '<h4 class="ra-h">計量參數</h4>'
      + '<div class="ra-grid">' + cells + '</div>'
      + '<p class="ra-foot">滑過任一格可看計算定義。數字依實際交易日的 K 線計算。</p>';
    if (keepJudge) el.appendChild(keepJudge);
  }

  function renderMetricsBlocked(m) {
    var el = $('raMetrics');
    if (!el) return;
    el.innerHTML = '<h4 class="ra-h">計量參數</h4>'
      + '<p class="ra-blocked-text">'
      + esc(m && m.reason ? m.reason : '無法計算') + '</p>';
  }

  /* ── 第 3 塊：AI 分析 ──────────────────────────────────────
     固定三區塊：重點摘要 / 異常或趨勢說明 / 可行建議。
     資料不足時三塊都要出現，各自說明自己的狀態——
     只顯示一句「無法分析」會讓人以為功能壞了。 */
  function renderAiIdle(msg) {
    var el = $('raAi');
    if (!el) return;
    el.innerHTML = '<h4 class="ra-h">AI 分析</h4>'
      + '<p class="ra-idle">' + esc(msg || '尚未開始') + '</p>';
  }

  function renderAiLoading() {
    var el = $('raAi');
    if (!el) return;
    el.innerHTML = '<h4 class="ra-h">AI 分析</h4>'
      + '<div class="ra-loading" role="status" aria-live="polite">'
      + '<span class="ra-spinner" aria-hidden="true"></span>'
      + '<span>正在解讀這段走勢…</span>'
      + '</div>'
      + '<p class="ra-foot">計量參數已先顯示，這一步不影響上面的數字。</p>';
    state.aiDone = false;
  }

  function renderAiReady() {
    var el = $('raAi');
    if (!el) return;
    /* 按鈕上直接寫清楚「會用哪些圖層解讀」。
     *
     * 這是需求②在使用者端唯一的可見證據：若不寫出來，
     * 使用者無法分辨「AI 讀了圖層」與「AI 只是講了 K 線」，
     * 而後者他隨處都看得到，沒有理由留在這裡等 15 秒。 */
    var lay = activeLayers();
    var layTxt = lay.length
      ? '將結合 ' + lay.length + ' 個已開圖層（' + lay.map(function (l) { return l.label; }).join('、') + '）'
      : '目前沒有開啟任何圖層，只會依 K 線數字解讀';
    el.innerHTML = '<h4 class="ra-h">AI 分析</h4>'
      + '<p class="ra-idle">數字已就緒。按下按鈕取得白話說明。</p>'
      + '<button type="button" class="ra-ai-btn" id="raAiBtn">'
      + '<span class="ra-ai-txt">用白話說明</span>'
      + '</button>'
      + '<p class="ra-layer-line">' + esc(layTxt) + '</p>'
      + '<p class="ra-ai-note" id="raAiNote"></p>';
    bindAiBtn();
  }

  function bindAiBtn() {
    var b = $('raAiBtn');
    if (!b || b.dataset.bound) return;
    b.dataset.bound = '1';
    b.addEventListener('click', function () { runAi(); });
  }

  function runAi() {
    if (!state.sel) return;
    abortAi();
    var mySeq = state.aiSeq;
    var ac = typeof AbortController === 'function' ? new AbortController() : null;
    state.aiAbort = ac;

    var ctx = layerContext();
    state.lastLayers = ctx;

    state.aiRunning = true;
    var el = $('raAi');
    if (el) {
      var layTxt = (ctx && ctx.layers && ctx.layers.length)
        ? ctx.layers.map(function (l) { return l.label; }).join('、')
        : '無圖層';
      el.innerHTML = '<h4 class="ra-h">AI 分析</h4>'
        + '<div class="ra-loading" role="status" aria-live="polite">'
        + '<span class="ra-spinner" aria-hidden="true"></span>'
        + '<span>正在生成說明，約 5–15 秒…</span>'
        + '</div>'
        + '<p class="ra-layer-line">解讀依據：' + esc(layTxt) + '</p>'
        + '<p class="ra-foot">期間圖表仍可縮放與平移，不會被鎖住。</p>';
    }

    var url = '/api/range-analysis?symbol=' + encodeURIComponent(state.symbol)
      + '&from=' + state.sel.from + '&to=' + state.sel.to
      + '&range=' + encodeURIComponent(state.sel.range || '1y')
      + '&ai=1';

    var fetchOpts = {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        layers: (ctx && ctx.layers) || [],
        drawn: (ctx && ctx.drawn) || {},
      }),
    };
    if (ac) fetchOpts.signal = ac.signal;

    fetch(url, fetchOpts)
      .then(function (r) {
        return r.json().then(function (j) {
          return { ok: r.ok, status: r.status, body: j };
        }, function () {
          return { ok: r.ok, status: r.status, body: null };
        });
      })
      .then(function (res) {
        if (mySeq !== state.aiSeq) return;
        state.aiAbort = null;
        state.aiRunning = false;
        var j = res.body;
        if (!res.ok) {
          var httpWhy = (j && j.error && j.error.message) ? j.error.message : ('AI 說明暫時無法取得（HTTP ' + res.status + '）');
          renderAiError(httpWhy, true);
          return;
        }
        if (!j || j.ok === false) {
          var why = j && j.error && j.error.message ? j.error.message : 'AI 說明暫時無法取得';
          renderAiError(why, true);
          return;
        }
        if (j.analyzeOk === false) {
          renderAiBlocked(j.blockers);
          return;
        }
        renderAiSections(j.narrative, j);
      })
      .catch(function (e) {
        if (mySeq !== state.aiSeq) return;
        if (e && e.name === 'AbortError') return;
        state.aiAbort = null;
        state.aiRunning = false;
        renderAiError('AI 說明暫時無法取得（連線中斷）', true);
      });
  }

  /* 三區塊渲染。nav.sections 恆為 3 段（見 lib/range-ai.js 的 parseSections），
     但模型可能漏寫某段，那時 state='missing'，要明確顯示「未提供」。 */
  function renderAiSections(nav, j) {
    var el = $('raAi');
    if (!el) return;
    var secs = (nav && nav.sections) || [];
    if (!secs.length) {
      renderAiError('AI 回應格式不符', true);
      return;
    }
    state.aiDone = true;

    var meta = nav.mode === 'llm'
      ? '<span class="ra-ai-mode is-llm">AI 敘述</span>'
      : '<span class="ra-ai-mode is-rule">固定格式敘述</span>';
    if (nav.note) meta += '<span class="ra-ai-meta-note">' + esc(nav.note) + '</span>';

    /* ── 圖層依據：把「這次到底參考了什麼」寫在畫面上 ──
     *
     * 這一行不是裝飾。沒有它，使用者無法判斷 AI 的結論是
     * 「用我開的圖層讀出來的」還是「只看 K 線講的」。
     * 而當圖層沒開滿或某層算不出來時，這一行也是唯一的線索 ——
     * 否則他會以為 AI 忽略了通道，實際上是通道本來就沒有值。 */
    var layerLine = '';
    var lc = (j && j.layerContext) || null;
    if (lc && lc.layers && lc.layers.length) {
      var chips = lc.layers.map(function (l) {
        return '<span class="ra-layer-chip">' + esc(l.label) + '</span>';
      }).join('');
      layerLine = '<div class="ra-layer-box">'
        + '<span class="ra-layer-k">解讀依據</span>'
        + '<span class="ra-layer-chips">' + chips + '</span>'
        + '</div>';
      if (lc.drawnCount) {
        layerLine += '<p class="ra-layer-line">其中 ' + lc.drawnCount
          + ' 個在圖上產出了具體價位或標記。</p>';
      }
      if (lc.note) {
        layerLine += '<p class="ra-layer-line is-warn">' + esc(lc.note) + '</p>';
      }
    } else {
      layerLine = '<p class="ra-layer-line">未帶入圖層資訊，僅依 K 線數字解讀。</p>';
    }

    var body = secs.map(function (s) {
      var missing = s.state === 'missing';
      return '<div class="ra-sec' + (s.state === 'blocked' ? ' is-blocked' : '')
        + (missing ? ' is-missing' : '') + '">'
        + '<h5 class="ra-sec-t">' + esc(s.title) + '</h5>'
        + '<p class="ra-sec-b">'
        + (missing ? '這一段未提供（模型未輸出此區塊）' : esc(s.body))
        + '</p></div>';
    }).join('');

    el.innerHTML = '<h4 class="ra-h">AI 分析</h4>'
      + '<div class="ra-ai-meta">' + meta + '</div>'
      + layerLine
      + body
      + '<div class="ra-ai-actions">'
      + '<button type="button" class="ra-btn-mini" id="raAiAgain">重新生成</button>'
      + '</div>';
    var again = $('raAiAgain');
    if (again) again.addEventListener('click', runAi);
  }

  function renderAiBlocked(blockers) {
    var el = $('raAi');
    if (!el) return;
    var why = (blockers && blockers.length) ? blockers.join('；') : '資料不足';
    /* 三塊都出現，理由各不同。 */
    el.innerHTML = '<h4 class="ra-h">AI 分析</h4>'
      + '<div class="ra-sec is-blocked">'
      + '<h5 class="ra-sec-t">重點摘要</h5>'
      + '<p class="ra-sec-b">無法產生摘要：' + esc(why) + '。</p></div>'
      + '<div class="ra-sec is-blocked">'
      + '<h5 class="ra-sec-t">異常或趨勢說明</h5>'
      + '<p class="ra-sec-b">選取範圍內的 K 線不足，無法判斷趨勢或異常波動。'
      + '為避免臆測，這裡不提供推測性描述。</p></div>'
      + '<div class="ra-sec is-blocked">'
      + '<h5 class="ra-sec-t">可行建議</h5>'
      + '<p class="ra-sec-b">資料不足時不提供觀察重點。請改選較長的區間後重新分析。</p></div>'
      + '<div class="ra-ai-actions">'
      + '<button type="button" class="ra-btn-mini" id="raReselect2">重新選取</button>'
      + '</div>';
    var b = $('raReselect2');
    if (b) b.addEventListener('click', startReselect);
  }

  function renderAiError(msg, retry) {
    var el = $('raAi');
    if (!el) return;
    el.innerHTML = '<h4 class="ra-h">AI 分析</h4>'
      + '<div class="ra-error">'
      + '<p class="ra-error-t">' + esc(msg) + '</p>'
      + '<p class="ra-error-h">上面的計量參數不受影響，已算出的數字仍然有效。</p>'
      + (retry
        ? '<button type="button" class="ra-btn-mini is-primary" id="raAiRetry">重試</button>'
        : '')
      + '</div>';
    var b = $('raAiRetry');
    if (b) b.addEventListener('click', runAi);
  }

  /* 伺服器回來的「走勢判讀」併入計量區尾端，不另開第四塊。
     需求明定三塊（摘要／計量／AI），所以趨勢判讀只能附在
     計量參數下面，以「走勢判讀」小標呈現。
     這樣既保住三塊結構，又不會讓使用者少看到方向結論。 */
  function judgeBox(create) {
    var el = $('raMetrics');
    if (!el) return null;
    var box = el.querySelector('.ra-judge-box');
    if (!box && create) {
      box = document.createElement('div');
      box.className = 'ra-judge-box';
      el.appendChild(box);
    }
    return box || null;
  }

  function renderHeavy(j) {
    var t = j.trend || {};
    var box = judgeBox(true);
    if (!box) return;
    box.innerHTML = '<h5 class="ra-sub2">走勢判讀</h5>'
      + '<div class="ra-judge">'
      + '<span class="ra-judge-tag is-' + esc(t.direction || 'flat') + '">'
      + esc(t.directionLabel || '未定') + '</span>'
      + '<span class="ra-judge-txt">'
      + esc(buildJudgeText(j)) + '</span>'
      + '</div>';
    /* 這裡不呼叫 renderAiReady()：呼叫端在同一個 then 裡已經做了，
       重複呼叫會重建按鈕、把 data-bound 標記與事件一起丟掉。 */
  }

  /* 走勢判讀的一句話，全部由已算好的欄位組成，不含推論。 */
  function buildJudgeText(j) {
    var t = j.trend || {};
    var parts = [];
    if (t.changePct != null) parts.push('變動 ' + num(t.changePct, 2) + '%');
    if (t.slopePerDay != null) parts.push('斜率 ' + num(t.slopePerDay, 4) + '%/日');
    var l = j.levels || {};
    if (l.supports && l.supports.length) {
      parts.push('支撐 ' + l.supports.map(function (s) { return num(s.price); }).join('、'));
    }
    if (l.resistances && l.resistances.length) {
      parts.push('壓力 ' + l.resistances.map(function (s) { return num(s.price); }).join('、'));
    }
    if (j.flatNotice) parts.push('未達趨勢門檻，屬盤整');
    return parts.length ? parts.join('　·　') : '無足夠特徵可判讀';
  }

  function renderHeavyBlocked(why) {
    var box = judgeBox(true);
    if (!box) return;
    box.innerHTML = '<h5 class="ra-sub2">走勢判讀</h5>'
      + '<p class="ra-blocked-text">' + esc(why) + '</p>';
    renderAiBlocked([why]);
  }

  function renderHeavyError(msg, retry, hint) {
    var el = $('raAi');
    if (!el) return;
    el.innerHTML = '<h4 class="ra-h">AI 分析</h4>'
      + '<div class="ra-error">'
      + '<p class="ra-error-t">' + esc(msg) + (hint ? '　' + esc(hint) : '') + '</p>'
      + '<p class="ra-error-h">上面的計量參數已算出，不受影響。</p>'
      + (retry
        ? '<button type="button" class="ra-btn-mini is-primary" id="raHeavyRetry">重試</button>'
        : '')
      + '</div>';
    var b = $('raHeavyRetry');
    if (b) {
      b.addEventListener('click', function () {
        if (state.sel) fetchHeavy(state.sel);
      });
    }
  }

  /* ---------------- 重選 / 關閉 ---------------- */

  function startReselect() {
    closePanel();
    var cv = $('priceChart');
    if (cv) cv.classList.add('is-reselect-hint');
    setStatus('重新框選：在圖上按住拖曳即可。按 Esc 取消。', 'busy');
    later(function () {
      if (cv) cv.classList.remove('is-reselect-hint');
    }, 2400);
  }

  function bindPanel() {
    var close = $('raPanelClose');
    if (close) close.addEventListener('click', function () { closePanel(true); });
    var re = $('raReselect');
    if (re) re.addEventListener('click', startReselect);

    /* ── 需求③：可運作的按鍵啟動流程 ──────────────────────────
     *
     * 「AI 分析」按鈕在顯示圖層列裡（index.html 的 #raToolBtn）。
     * 這裡綁 click，並且刻意**不使用** data-overlay 屬性 ——
     * app.js 有一個 document.querySelectorAll('.tab') 的迴圈，
     * 它會把每個 .tab 的 dataset.overlay 當 key 去切 state.overlays。
     * 若這顆按鈕也叫 .tab 又帶 data-overlay，那個迴圈會寫入
     * state.overlays['ai'] = true，而 'ai' 不是圖層 ——
     * updateLayersCount() 會多數一項，圖例多一格，且不會報錯。
     *
     * 所以按鈕用 class="tab tab-ai" 但沒有 data-overlay，
     * app.js 那個迴圈對它的 dataset.overlay 會是 undefined，
     * 條件不成立直接跳過（見 app.js 的守衛）。
     * 保險起見，這裡再用 stopPropagation 斷開事件流。 */
    var tool = $('raToolBtn');
    if (tool) {
      tool.addEventListener('click', function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
        setTool(!state.toolOn);
      });
    }

    /* 鍵盤快捷鍵：A 開關工具、R 重選。
     *
     * 為什麼需要：需求③要求「完整且可運作的啟動流程」。
     * 只靠滑鼠點那顆按鈕在手機上很難命中（按鈕在收合的
     * <details> 裡），而有快捷鍵就能先按 A 再拖曳。
     *
     * 已存在的 Esc 監聽在此處一併擴充，不另開一個 listener ——
     * 兩個 keydown 監聽會讓 Esc 的行為分散在兩處，改一邊忘一邊。 */
    document.addEventListener('keydown', function (ev) {
      /* 在輸入框裡打字時不要攔，否則搜尋框打 a 會切工具 */
      var t = ev.target;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      if (ev.metaKey || ev.ctrlKey || ev.altKey) return;

      if (ev.key === 'Escape') {
        if (!state.open) return;
        closePanel(true);
        clearSelection();
        return;
      }
      if (ev.key === 'a' || ev.key === 'A') {
        /* 只在圖表所在的分頁有意義。用 #priceChart 是否可見來判斷，
           不必知道路由名稱（路由是 common.js 的事）。 */
        var cv = $('priceChart');
        if (!cv || !cv.offsetParent) return;
        ev.preventDefault();
        setTool(!state.toolOn);
        return;
      }
      if (ev.key === 'r' || ev.key === 'R') {
        var cv2 = $('priceChart');
        if (!cv2 || !cv2.offsetParent) return;
        /* 工具沒開時 R 沒有對象——但這裡是真正的死路（使用者想重選卻
           按了沒反應），所以要說明，而不是靜默 return。 */
        if (!state.toolOn) { warnToolOff(); return; }
        ev.preventDefault();
        startReselect();
      }
    });

    var jump = $('raJump');
    if (jump) {
      jump.addEventListener('click', function (ev) {
        ev.preventDefault();
        var cv = $('priceChart');
        if (!cv) return;
        cv.scrollIntoView({ behavior: 'smooth', block: 'center' });
        cv.focus({ preventScroll: true });
        cv.classList.add('is-reselect-hint');
        later(function () { cv.classList.remove('is-reselect-hint'); }, 2400);
      });
    }

    /* 視窗尺寸變化時重新定位（面板是 fixed，不會自動跟著選取區） */
    window.addEventListener('resize', function () {
      if (!state.open) return;
      /* 改尺寸後可見區間可能整個變了，先重畫底色再定位 */
      paintSelectionOverlay();
      positionPanel();
    });

    /* 圖表捲出視窗時把面板收掉：
       面板是 fixed，圖捲走後它會孤零零留在畫面上，
       使用者會以為那是別的東西。 */
    window.addEventListener('scroll', function () {
      if (!state.open) return;
      var cv = $('priceChart');
      if (!cv) return;
      var r = cv.getBoundingClientRect();
      if (r.bottom < 80 || r.top > window.innerHeight - 80) closePanel();
    }, { passive: true });
  }

  /* ---------------- 綁定圖表事件 ---------------- */

  function bindChart() {
    var cv = $('priceChart');
    if (!cv || cv.dataset.raBound) return;
    cv.dataset.raBound = '1';

    cv.addEventListener('pointerenter', syncCursor);

    /* 用 pointer 事件而不是 mouse + touch 兩套：
     * Pointer Events 把滑鼠、觸控、觸控筆統一成一套，
     * 不必維護兩份幾乎相同的邏輯（app.js 那裡就是兩份，
     * 這也是它難改的原因之一）。 */
    cv.addEventListener('pointerdown', function (ev) {
      if (ev.button != null && ev.button !== 0) return;
      /* Alt／中鍵 → 交給 app.js 的平移邏輯，這裡不插手 */
      if (ev.altKey) return;
      if (beginDrag(ev.clientX, ev.clientY, ev)) {
        /* 必須捕獲指標：在圖上按下後滑到圖外仍要收到事件，
           否則使用者拖出邊界就「卡住」，放開也收不到。 */
        try { cv.setPointerCapture(ev.pointerId); } catch (e) { /* 舊瀏覽器忽略 */ }
      }
    });

    cv.addEventListener('pointermove', function (ev) {
      if (!state.drag) return;
      updateDrag(ev.clientX, ev.clientY);
    });

    cv.addEventListener('pointerup', function (ev) {
      if (!state.drag) return;
      endDrag();
      try { cv.releasePointerCapture(ev.pointerId); } catch (e) { /* 忽略 */ }
    });

    /* pointercancel：系統手勢（例如從螢幕邊緣滑入）會中斷拖曳。
       沒有這個，狀態會卡在「拖曳中」而框選再也不生效。 */
    cv.addEventListener('pointercancel', function () {
      state.drag = null;
      var el = $('raMarquee');
      if (el) el.hidden = true;
      showDragHint('', 0, 0);
      cv.classList.remove('is-selecting');
    });

    /* 雙指縮放／滾輪縮放後，選取區的像素位置變了，要重畫。
       用 wheel 與 touchmove 監聽而不是改 drawChart：
       我們只重畫那個 div，不動 canvas。 */
    cv.addEventListener('wheel', function () { later(paintSelectionOverlay, 60); }, { passive: true });
    cv.addEventListener('touchmove', function () { later(paintSelectionOverlay, 90); }, { passive: true });

    /* 拖曳中禁止瀏覽器把 pointermove 當成捲動手勢 */
    cv.style.touchAction = 'pan-y pinch-zoom';
  }

  /* ---------------- 對外 ---------------- */

  SA.rangeAnalysis = {
    /* app.js 每次成功查詢後呼叫 */
    setSymbol: function (sym) {
      var changed = state.symbol !== sym;
      state.symbol = sym || null;
      if (changed) {
        clearTimers();
        clearSelection();
        state.lastLayers = null;
      }
      syncCursor();
    },
    syncTf: syncCursor,
    /* ── 工具開關（v1.0.51） ──
     * 為什麼對外開這幾支：
     *   1. 測試要能明確設定工具狀態，不必模擬點擊一顆可能在
     *      收合 <details> 裡的按鈕。
     *   2. 未來若把工具列搬到別的地方（例如圖表上方的浮動工具條），
     *      新按鈕只要呼叫 setTool 即可，不必知道內部 state 長相。
     *   3. 讓「工具是否已選」成為可查詢的事實，而不是藏在閉包裡。 */
    setTool: setTool,
    isToolOn: function () { return !!state.toolOn; },
    _toolConst: { DEFAULT_TOOL_ON: DEFAULT_TOOL_ON },
    /* 供測試斷言「送出去的圖層資訊長什麼樣」 */
    _layerContext: layerContext,
    _layers: activeLayers,
    /* 供測試與「重選」按鈕用 */
    clear: clearSelection,
    reselect: startReselect,
    /* 對外暴露少量狀態，供端到端測試斷言 */
    _state: state,
    _const: { MIN_BARS: MIN_BARS, MAX_BARS: MAX_BARS, DRAG_THRESHOLD: DRAG_THRESHOLD },
    /* 讓測試能直接觸發一次選取，不必真的模擬拖曳 */
    _selectForTest: function (i0, i1) { selectRange(i0, i1); },
    init: function () {
      bindPanel();
      bindChart();
      /* 初始外觀：按鈕與游標都要反映 DEFAULT_TOOL_ON，
         否則 HTML 靜態寫的 class 會與實際狀態不一致 ——
         使用者看到按鈕是亮的但拖曳沒反應，那是最糟的第一印象。 */
      paintToolBtn();
      syncCursor();
    },
  };

  /* DOM 就緒即初始化。
     #priceChart 由靜態 HTML 提供（個股頁），不依賴 app.js 建立，
     所以不必等它——但 setSymbol 要等 app.js 呼叫。 */
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { SA.rangeAnalysis.init(); });
  } else {
    SA.rangeAnalysis.init();
  }
})();
