/* ===================================================
   AI 選股 — 前端邏輯
   依賴：common.js（window.SA）。不依賴 app.js 的內部函式。
   =================================================== */
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var fmt = SA.fmt, pct = SA.pct, esc = SA.esc, clsOf = SA.clsOf, fmtInt = SA.fmtInt;

  /* ==================== 數值格式（單一來源） ====================
   *
   * 這張表的問題從來不是「有沒有靠右對齊」——CSS 早就寫了 text-align: right。
   * 問題是**每一欄的數字長度不一樣**，於是即使靠右對齊，小數點與位數
   * 仍然參差；再加上單位（ATR／%／: 1）混在數字裡，右緣對齊的是
   * 「整串」而不是「數字」，看起來就像沒對齊。
   *
   * 統一規則：
   *   · 每一欄固定小數位數（見下方各函式呼叫處）
   *   · 單位一律用 unit() 包成獨立的 span，讓它成為固定的右緣
   *   · 缺值一律「—」，不用空白（空白會被誤讀成 0）
   *
   * 為什麼要抽成函式而不是在樣板裡 toFixed：
   *   同一個數字在表格、提示框、摘要都可能出現。分散寫 toFixed
   *   早晚會有一處忘了改，於是「同一欄有些兩位的、有些三位的」。
   */

  /** 固定小數位數；非有限數回 '—' */
  function numFixed(v, d) {
    if (v == null || !isFinite(v)) return '—';
    return Number(v).toFixed(d);
  }

  /** 整數顯示（評分是 0–100 的整數，不該出現 78.00 這種假精度） */
  function num1(v) {
    if (v == null || !isFinite(v)) return '—';
    return String(Math.round(Number(v)));
  }

  /**
   * 單位：獨立成一個 span，靠右對齊時當作固定右緣。
   * 用 CSS 的固定 min-width 讓不同長度的單位（ATR / % / HKD）也能切齊。
   */
  function unit(u) {
    return u ? '<span class="u">' + esc(u) + '</span>' : '';
  }

  /** 「12.34 ATR」／「—」，小數位數固定 */
  function fixedWithUnit(v, d, u) {
    if (v == null || !isFinite(v)) return '—';
    return numFixed(v, d) + unit(u);
  }

  /**
   * 距買區（ATR 倍數）—— 這一欄需要擋「退化值」。
   *
   * 為什麼不能直接用 fixedWithUnit：
   * 後端算的是 (price - zone.upper) / atr。當 ATR 退化到 1e-9 等級
   * （OTC 粉單的零成交股），這個商會變成 ±千萬級。實際案例 SSNLF：
   *   distAtr = -21,554,244.18
   * 表格上就出現「-21554244.18 ATR」這種長度會把整欄撐開的數字，
   * 而且它沒有任何交易上的意義——ATR 都趨近 0 了，「幾個 ATR」
   * 這個單位本身就不成立。
   *
   * 為什麼在**前端**再擋一次，而不是只靠後端 Gate：
   *   · 快照是靜態的。Gate 修好之後，**已經產生的舊快照**仍帶著
   *     這種值，而快照不會重算（那是歷史紀錄）。
   *   · 前端是唯一能保證「無論資料多舊，畫面都不會出現荒謬數字」的一層。
   * 因此這裡採 fail-visible：顯示「異常」而不是硬算出來的數字。
   * 使用者看到「異常」會知道有問題；看到 -2155 萬只會以為是功能壞了。
   */
  function distAtrCell(v) {
    if (v == null || !isFinite(v)) return '—';
    /*
     * 閾值 50：正常標的距買區合理上限是 3–6 個 ATR（放寬後 6），
     * 超過 50 必為計算退化。取 50 而不是 10，是為了不誤標
     * 「真的離買區很遠」這種合法但極端的值——那種值的成因是
     * 價格已大幅上漲，仍屬可解釋範圍。
     *
     * ── 為什麼「異常」要包在一個固定寬度的盒裡 ────────────────
     *
     * 這一欄的整齊是靠「數字右緣成一直線」成立的，而右緣是由
     * 單位 span 的固定 min-width 撐出來的。
     *
     * 「異常」是兩個中文字，寬度與任何數字都不同。若直接輸出，
     * 它的右緣會落在自己的寬度上 —— 與其他列的單位右緣差一個
     * 單位寬度。實測（tests/screen-table-format.cjs B4）就是
     * 「欄 6 有 2 種右緣」。
     *
     * 這種歪法特別難發現：只有少數幾列異常時整欄「大致整齊」，
     * 但會有幾格明顯靠右。與先前修過的欄位錯位一樣，肉眼難以歸因。
     *
     * 解法：給 badge 一個與「數字+單位」同寬的容器並靠右對齊，
     * 讓它參與同一條右緣基準，而不是自成一套。
     */
    if (Math.abs(v) > 50) {
      return '<span class="num-degenerate-wrap">'
        + '<span class="num-degenerate" title="ATR 近乎為零，此倍數無意義">異常</span>'
        + '</span>';
    }
    return numFixed(v, 2) + unit('ATR');
  }

  /**
   * 漲跌：沿用 SA.pct（它已處理正負號），但固定一位小數。
   * 不自己加「+」——SA.pct 內部已經加了，重複加會變成「++1.2%」。
   */
  function pctText(v) {
    if (v == null || !isFinite(v)) return '—';
    return pct(v, 1);
  }

  /**
   * 盈虧比：「2.63 : 1」。
   *
   * 這裡刻意保留「: 1」——它不是單位，是**比值的形式**，
   * 少了它「2.63」會被讀成倍數或分數。但把「: 1」包成 unit，
   * 讓所有數值的小數點仍然對齊。
   */
  function ratioCell(v) {
    if (v == null || !isFinite(v)) return '—';
    return numFixed(v, 2) + unit(': 1');
  }

  /* ==================== 跳空突破標記 ====================
   *
   * ⚠ 命名消歧義（2026-12）：這個徽章過去叫「VCP」，現在叫「跳空」。
   *
   *   為什麼必須改名：同一張表上還有一個來自 v3.0 的「VCP」徽章
   *   （見下方 patternCell）。兩者是完全不同的策略——
   *     跳空突破（本徽章）＝ 跳空 ≥2.5% + RVOL ≥1.8x + CLV ≥0.80 + BBW 分位 <15%
   *       VCP（patternCell）＝ ATR/箱體收縮 + 樞軸突破 + 量能枯竭
   *   它們過去都印出「VCP」兩個字，於是同一列可能出現兩個「VCP」，
   *   使用者無法分辨哪個是哪個。改名後一眼可辨。
   *
   *   ⚠ 但底層欄位名（vcpState / vcpScore / vcpBreakdown）**刻意不動**：
   *     它們已進 action-synthesis 的訊號合成與歷史帳本，改動會破壞
   *     既有資料的相容性。改名只發生在顯示層。
   *
   * ── 為什麼標記放在「代碼 / 名稱」欄，而不是新增一欄 ────────────
   *
   * 三個理由，任一個都足夠：
   *
   * ① 它描述的是「這檔是什麼」，不是「它的某個數值」。表格右側全是
   *    可排序的數值欄，把一個狀態標籤塞進去會破壞那條視覺基準線
   *    （使用者會下意識以為「跳空」那一欄可以按數值排序）。
   *
   * ② 它必須在**每一列**都看得到。新增一欄的話，命中率只有
   *    0.014%（5 年 74 次），99.99% 的儲存格是空的——那會變成一條
   *    幾乎全空的視覺噪音欄，而且會擠壓真正有資訊的數值欄。
   *
   * ③ 貼在代碼旁邊，符合「一眼區分」的要求：掃視代碼欄時，
   *    有標記的那幾列會自然跳出來。
   *
   * ── 四種狀態的視覺策略 ──────────────────────────────────
   *
   *   hit  → 實心徽章 + 分數。這是唯一應該「跳出來」的狀態。
   *   near → 空心徽章，無分數。它只是提示「這裡有東西成形中」。
   *   miss → **完全不顯示**。99% 的股票都是這個狀態，顯示出來
   *          等於在每一列都加一個「不是突破」的標籤。
   *   unknown / off → 不顯示。
   *
   * 為什麼 miss 不顯示但 near 顯示：
   *   near 是「差一條」，它是一個**可能行動的資訊**（明天盯一下）。
   *   miss 是「差三條以上」，那不是資訊，是背景。把背景畫出來
   *   就等於沒有前景。
   */
  function vcpBadge(r) {
    var st = r.vcpState;
    if (st !== 'hit' && st !== 'near') return '';

    var scoreTxt = r.vcpScore != null ? num1(r.vcpScore) : '—';
    var title = vcpTitle(r);

    if (st === 'hit') {
      return '<span class="vcpbadge is-hit" title="' + esc(title) + '">'
        + '<span class="vcpbadge-mark">跳空</span>'
        + '<span class="vcpbadge-score">' + scoreTxt + '</span>'
        + '</span>';
    }
    return '<span class="vcpbadge is-near" title="' + esc(title) + '">'
      + '<span class="vcpbadge-mark">跳空·接近</span>'
      + '</span>';
  }

  /**
   * 徽章的懸停說明。
   *
   * 為什麼要花力氣組這段文字：一個只有「跳空 88」的徽章，使用者
   * 無法判斷它是怎麼來的。而這個分數是四條門檻的加權符合度，
   * 拆開來給他看是唯一能讓他不誤解的方式。
   *
   * ⚠ 這段文字刻意**不出現「買進」「進場」「機會」**。
   *    突破是型態成立，不是該買。用詞一旦鬆動，徽章就會被當訊號。
   */
  function vcpTitle(r) {
    var parts = [];
    if (r.vcpState === 'hit') {
      parts.push('跳空突破：4 條門檻全數成立');
      if (r.vcpScore != null) {
        parts.push('型態符合度 ' + num1(r.vcpScore) + '/100（不是預測報酬，也不是勝率）');
      }
    } else {
      parts.push('跳空突破接近：僅差 1 條未達標');
    }
    if (Array.isArray(r.vcpBreakdown)) {
      r.vcpBreakdown.forEach(function (b) {
        var name = VCP_FEATURE_LABEL[b.key] || b.key;
        var val = b.display != null ? b.display : (b.value == null ? '—' : b.value);
        var mark = b.state === 'pass' ? '✓' : b.state === 'fail' ? '✗' : '?';
        parts.push(mark + ' ' + name + ' ' + val);
      });
    }
    if (r._vcpExempt === 'distAtr') {
      parts.push('※ 本列未套用「距買區」上限：突破當日價格必然遠離下方買區，那是型態定義，不是缺陷');
    }
    parts.push('此為「跳空 + 放量 + 收盤位置 + 布林寬度」判定，與型態欄的 VCP 不同');
    parts.push('僅為型態標記，進場決策仍須經風控層');
    return parts.join('\n');
  }

  /**
   * 特徵名稱。寫在前端是刻意的——它是規格，不是當天資料。
   * API 失敗或欄位缺漏時，這段對照表仍然要在。
   */
  var VCP_FEATURE_LABEL = {
    gapPct: '跳空幅度',
    rvol: '相對量',
    clv: '收盤位置',
    bbwPct: '布林寬度分位',
  };

  /**
   * 四型態的強度優先序（2026-12，規格 v3.0）。
   *
   * 必須與後端 lib/screener.js 的 PATTERN_RANK **完全一致**。
   *
   * ── 為什麼前端也要一份，不能只靠後端排好 ────────────────────
   *
   * 點欄頭排序時，前端會在本地重排（不重跑 8–15 秒的篩選）。
   * 若前端沒有這張表，`pattern` 這個排序鍵在本地就排不動 ——
   * 而它不會報錯：av/bv 都是 undefined，sortRows 判定「兩邊都是
   * null」直接回 0，於是**順序完全不變**。使用者連點五次欄頭，
   * 箭頭有轉、資料不動。
   *
   * 這是「後端有、前端沒有」的典型縫隙，所以兩邊都要有，
   * 而且值必須相同。若日後調整強度順序，兩處都要改。
   */
  var PATTERN_RANK = { HTF: 0, VCP: 1, ENGULF: 2, SPRING: 3 };

  /* ============================================================
     見底品質（2026-12 新增）
     ============================================================
     ── 為什麼需要一整組函式，不是一個 badge ────────────────────

     這一層回答的問題與 VCP 不同：
       VCP   → 「型態成不成立」（是／否，加一個分數）
       見底   → 「這個底部值不值得看，以及**現在離底部多遠**」

     所以它要顯示的是**三個數字**而不是一個狀態：
       · 型態 + 距幾根   STRUCT · 距 3 根
       · 振幅收斂        18.6% → 3.7%
       · 距底安全邊際    +11.1%

     只給一個「見底 92 分」，使用者無從判斷「現在進場會不會追高」——
     而那正是左側交易最關鍵的資訊。

     ── 為什麼數字要拆開顯示，不塞進 tooltip ────────────────────

     「振幅 18.6% → 3.7%」 這句話本身就是結論：賣壓快枯竭了。
     它值得直接佔版面，而不是要使用者 hover 才知道。
     tooltip 留給「分數怎麼算的」這種追問層級的資訊。

     ── 顏色語彙 ──────────────────────────────────────────────

     刻意**不用紅色也不用綠色**（與 VCP 徽章同一個理由）：
     紅漲綠跌在本專案已綁定價格方向的語義。用綠色標「見底」
     會被讀成「這檔在跌」，用紅色會被讀成「在漲」。
     改用品牌色（--brand）表示「這是個值得看的結構」，
     而警示（已拉開／追高）走 --warn。
     ============================================================ */

  /**
   * 型態的中文短名。
   *
   * 為什麼不直接用後端給的 stageLabel：
   *   後端給的是完整描述（「結構修復」），在 10.5px 的表格裡太長，
   *   會把「距 3 根」擠到第二行。這裡只取最必要的前綴。
   *   完整名稱放進 tooltip。
   */
  function troughStageShort(stage) {
    if (stage === 'STRUCT') return '結構';
    if (stage === 'FAILED_BD') return '破底翻';
    if (stage === 'RECLAIM') return '收復';
    if (stage === 'OVERSOLD') return '超賣';
    return stage || '—';
  }

  /**
   * 見底徽章：型態 + 分數。
   *
   * 只有 qualified 的列才顯示。不合格的列在 rows 裡本來就不會出現
   * （見底篩選沒開時則可能出現，但那時 troughQualified 為 false，
   * 而「沒有見底」不是需要標記的異常狀態——它是常態）。
   */
  function troughBadge(r) {
    if (!r || r.troughQualified !== true) return '';
    if (r.troughScore == null) return '';

    var cls = 'troughbadge';
    /* 分數分級：只有「值得優先看」的才給實心 */
    if (r.troughScore >= 85) cls += ' is-strong';
    else if (r.troughScore >= 70) cls += ' is-good';
    else cls += ' is-fair';

    return '<span class="' + cls + '" title="' + esc(troughTitle(r)) + '">'
      + '<span class="troughbadge-mark">' + esc(troughStageShort(r.troughStage)) + '</span>'
      + '<span class="troughbadge-score">' + num1(r.troughScore) + '</span>'
      + '</span>';
  }

  /**
   * 「距 3 根」——見底確認後的第幾根 K 線。
   *
   * 為什麼這比「見底日期」重要：
   *   使用者真正想知道的是「還來不來得及」。距離 2 根與 19 根
   *   是完全不同的處境，而日期還要自己算交易日。
   */
  function troughAgoText(r) {
    if (!r || r.troughQualified !== true) return '';
    var n = r.troughBarsSince;
    if (n == null || !isFinite(n)) return '';
    if (n <= 0) return '當日確認';
    return '距 ' + n + ' 根';
  }

  /**
   * 「振幅 18.6% → 3.7%」——波動收斂的兩個端點。
   *
   * 為什麼要顯示兩個數字而不是只有收斂比：
   *   「收斂 20%」是抽象的；「18.6% → 3.7%」是具體的。
   *   後者讓使用者自己就能判斷「這段整理夠不夠緊」。
   */
  function troughContractionText(r) {
    if (!r || r.troughQualified !== true) return '';
    var c = r.troughContraction;
    if (!c || c.basePct == null || c.recentPct == null) return '';
    return numFixed(c.basePct, 1) + '% → ' + numFixed(c.recentPct, 1) + '%';
  }

  /**
   * 「高於底 +11.1%」——距底安全邊際。
   *
   * 正值一律帶 +：這是整個表格裡唯一「越大越危險」的欄位，
   * 加號提醒使用者它是一個距離，不是漲幅。
   */
  function troughAboveText(r) {
    if (!r || r.troughQualified !== true) return '';
    var v = r.troughAbovePct;
    if (v == null || !isFinite(v)) return '';
    return '高於底 ' + (v > 0 ? '+' : '') + numFixed(v, 1) + '%';
  }

  /**
   * 額外標籤（放量表態 / 已拉開 / 追高風險）。
   *
   * 為什麼要獨立成一行而不是塞進徽章：
   *   這些標籤的性質與「分數」不同——分數說「多好」，
   *   標籤說「要注意什麼」。混在同一個視覺單元裡，
   *   使用者會把「追高風險」讀成「分數很高」的另一種寫法。
   */
  function troughTags(r) {
    if (!r || r.troughQualified !== true) return '';
    var badges = Array.isArray(r.troughBadges) ? r.troughBadges : [];
    if (!badges.length) return '';

    var out = [];
    for (var i = 0; i < badges.length; i++) {
      var b = badges[i];
      if (!b || !b.key) continue;
      /*
       * key → class。
       * spring（破底翻）已經是徽章的型態名稱，不再重複標一次。
       * rvol 與 extended 才需要獨立標籤。
       */
      if (b.key === 'spring') continue;
      var cls = 'troughtag';
      if (b.key === 'rvol') cls += ' is-rvol';
      else if (b.key === 'extended') cls += ' is-warn';
      out.push('<span class="' + cls + '">' + esc(b.label || b.key) + '</span>');
    }
    return out.join('');
  }

  /**
   * 徽章的懸停說明：把分數的組成拆給使用者看。
   *
   * 與 vcpTitle 同一個理由——一個「見底 92」的徽章，
   * 使用者無法判斷它是怎麼來的，也無法比較兩檔的差異在哪。
   */
  function troughTitle(r) {
    var parts = [];
    parts.push('見底品質 ' + num1(r.troughScore) + '/100（結構品質評分，不是預測報酬）');
    parts.push('型態：' + (r.troughStageLabel || r.troughStage || '—')
      + '（' + troughStageShort(r.troughStage) + '）');

    if (r.troughBarsSince != null) {
      parts.push('距確認日 ' + r.troughBarsSince + ' 根'
        + (r.troughDate ? '（' + r.troughDate + '）' : ''));
    }
    if (r.troughPrice != null) {
      parts.push('底部價位 ' + numFixed(r.troughPrice, 2)
        + (r.troughAbovePct != null
          ? '，現價高於底 ' + (r.troughAbovePct > 0 ? '+' : '') + numFixed(r.troughAbovePct, 1) + '%'
          : ''));
    }
    var c = r.troughContraction;
    if (c && c.basePct != null) {
      parts.push('波動收斂：近 10 根 ' + numFixed(c.recentPct, 1) + '%，'
        + '近 40 根 ' + numFixed(c.basePct, 1) + '%，'
        + '收斂到基準的 ' + c.shrinkPct + '%');
    }
    if (r.troughStopLoss != null) {
      parts.push('停損參考 ' + numFixed(r.troughStopLoss, 2)
        + (r.troughStopLossPct != null
          ? '（距現價 -' + numFixed(r.troughStopLossPct, 1) + '%）'
          : ''));
    }
    /* 分數組成：讓「為什麼這檔 92 那檔 68」可被追問 */
    var b = r.troughBreakdown;
    if (b) {
      parts.push('分項（0–100）：型態 ' + b.stage
        + '／收斂 ' + b.contraction
        + '／時效 ' + b.freshness
        + '／距底 ' + b.above
        + (b.rvolExtra ? '／放量加分 +' + b.rvolExtra : ''));
    }
    var badges = Array.isArray(r.troughBadges) ? r.troughBadges : [];
    if (badges.length) {
      parts.push('標記：' + badges.map(function (x) { return x.label; }).join('、'));
    }
    parts.push('這是結構品質評分，不含部位規模與大盤環境——進場決策仍須經風控層');
    return parts.join('\n');
  }

  /**
   * 表格裡的一格：把上面幾個片段組成兩行。
   *
   * 第一行　徽章（型態 + 分數）　距 3 根
   * 第二行　振幅 18.6% → 3.7% · 高於底 +11.1%
   * 第三行　[放量表態] [已拉開]
   *
   * 為什麼用多行而不是單行橫排：
   *   這一格要塞進 9 欄的表格，橫排會把「距買區」等欄位擠掉。
   *   而這三行資訊的優先序很清楚，分行後可依序閱讀。
   */
  function troughCell(r) {
    if (!r || r.troughQualified !== true) return '<span class="trough-empty">—</span>';

    var head = troughBadge(r);
    var ago = troughAgoText(r);
    var ct = troughContractionText(r);
    var above = troughAboveText(r);
    var tags = troughTags(r);

    var html = '<div class="trough-cell">';
    html += '<div class="trough-line1">' + head
      + (ago ? '<span class="trough-ago">' + esc(ago) + '</span>' : '')
      + '</div>';

    var l2 = [];
    if (ct) l2.push('<span class="trough-ct">' + esc(ct) + '</span>');
    if (above) {
      /*
       * 距底 > 20% 時上警示色：這是「已拉開／追高」，不是好消息。
       * 顏色與 troughTags 的 is-warn 一致，讓同一件事在兩處看起來一樣。
       */
      var warn = (r.troughAbovePct != null && r.troughAbovePct > 20);
      l2.push('<span class="trough-above' + (warn ? ' is-warn' : '') + '">'
        + esc(above) + '</span>');
    }
    if (l2.length) html += '<div class="trough-line2">' + l2.join('<span class="trough-dot">·</span>') + '</div>';

    if (tags) html += '<div class="trough-line3">' + tags + '</div>';

    html += '</div>';
    return html;
  }

  /* ==================== 進場型態 v3.0（2026-12） ==================== */

  /**
   * 進場型態徽章：一檔可能同日命中多種型態，所以回傳一整排。
   *
   * ── 為什麼用「型態自己的顏色」而不是統一的品牌色 ──────────────
   *
   * 四型態的操作方式差很多（高緊旗形是動能延續、威科夫震倉要等
   * 後續確認），而圖表圖層（candle-chart）已經用 pattern-core 的
   * PATTERN_TYPES.color 標記它們。表格若用別的顏色，同一檔股票在
   * 表格與圖上會是兩種顏色 —— 使用者分不出「這是同一種型態」。
   *
   * 顏色值由後端 patternMarks[].color 帶過來（單一來源），
   * 前端不自己維護對照表，避免兩邊漂移。
   *
   * ── 為什麼無型態時輸出破折號而不是空白 ─────────────────────
   *
   * 與 troughCell 一致：空白會被讀成「還沒算」，破折號才是
   * 「算了，今天沒有」。這個差別在「今天有沒有訊號」這種
   * 二元問題上尤其重要。
   */
  function patternBadges(r) {
    r = r || {};
    var marks = Array.isArray(r.patternMarks) ? r.patternMarks : [];
    if (!marks.length) return '';
    return marks.map(function (m) {
      var color = m.color || '#64748b';
      return '<span class="patbadge" style="--pat-color:' + esc(color) + '"'
        + ' title="' + esc(patternMarkTitle(m, r)) + '">'
        + '<span class="patbadge-mark">' + esc(m.short || m.label || m.type) + '</span>'
        + '</span>';
    }).join('');
  }

  /**
   * 單一型態標記的懸停說明。
   *
   * ⚠ 與 vcpTitle 同一個原則：**不出現「買進」「進場」「機會」**。
   *    型態成立 ≠ 該買。用詞一鬆，徽章就會被當成訊號。
   */
  function patternMarkTitle(m, r) {
    var parts = [];
    parts.push((m.label || m.type) + '：今日成立');
    if (m.price != null) {
      parts.push('觸發價 ' + numFixed(m.price, 2)
        + (m.stopLoss != null ? '，停損參考 ' + numFixed(m.stopLoss, 2) : ''));
    }
    if (m.riskPct != null) {
      parts.push('初始風險 ' + numFixed(Math.abs(m.riskPct), 1) + '%（v3.0 護欄上限 8%）');
    }
    if (m.volRatio != null) {
      parts.push('量能 ' + numFixed(m.volRatio, 2) + '× 均量');
    }
    if (r.patternToday) parts.push('評估日 ' + r.patternToday);
    parts.push('僅為型態標記，進場決策仍須經風控層');
    return parts.join('\n');
  }

  /**
   * 準命中的懸停說明。
   *
   * ⚠ 措辭必須明確表示「尚未成立」。這是整個功能最容易造成誤導的
   *    一處：使用者看到「VCP 5/8」很可能讀成「快買」，但實際上是
   *    「8 條門檻只過 5 條」。所以每一行都要帶「差」與「尚未成立」。
   */
  function patternNearTitle(n, r) {
    var parts = [];
    parts.push((n.label || n.type) + '：尚未成立（' + n.met + '/' + n.total + '，差 '
      + n.remaining + ' 條）');
    if (Array.isArray(n.missingLabels) && n.missingLabels.length) {
      parts.push('未通過：' + n.missingLabels.join('、'));
    }
    if (r.patternToday) parts.push('評估日 ' + r.patternToday);
    parts.push('這是「準備中」的觀察名單，不是買進訊號');
    return parts.join('\n');
  }

  /** 準命中徽章：虛線框 + 分數，與命中的實線徽章在視覺上明確區隔 */
  function patternNearBadges(r) {
    r = r || {};
    var near = Array.isArray(r.patternNear) ? r.patternNear : [];
    if (!near.length) return '';
    return near.map(function (n) {
      var color = n.color || '#64748b';
      return '<span class="patbadge patbadge-near" style="--pat-color:' + esc(color) + '"'
        + ' title="' + esc(patternNearTitle(n, r)) + '">'
        + '<span class="patbadge-mark">' + esc(n.short || n.label || n.type) + '</span>'
        + '<span class="patbadge-score">' + n.met + '/' + n.total + '</span>'
        + '</span>';
    }).join('');
  }

  /**
   * 型態格：徽章排 + 風險% + 無訊號原因。
   *
   * 三種狀態要分開呈現，因為使用者要採取的行動完全不同：
   *   · 無進場型態訊號     → 這檔今天沒有買點，屬常態
   *   · 不符合流動性門檻   → 這檔太小／太便宜，篩掉它
   *   · K 線不足／有斷層   → 資料問題，換一檔或等資料補齊
   * 全部壓成一句「無訊號」會讓使用者去查錯的方向。
   *
   * 命中與準命中是第四、第五種狀態：命中＝今日成立，準命中＝差幾條。
   * 兩者絕不能長得一樣——命中的徽章是實線，準命中是虛線 + 分數，
   * 且準命中一定標「差 N 條」。
   */
  function patternCell(r) {
    r = r || {};
    if (r.patternHit === true) {
      var badges = patternBadges(r);
      var riskTxt = r.patternRiskPct == null ? '' : numFixed(Math.abs(r.patternRiskPct), 1) + '%';
      var html = '<div class="pat-cell">';
      html += '<div class="pat-line1">' + badges + '</div>';
      if (riskTxt) {
        /*
         * 風險 > 5% 上警示色：v3.0 門檻是 8%，但兩個都「合格」的訊號，
         * 5% 與 7.9% 的操作價值差很多。5% 是一個實務上的分界。
         */
        var warn = Math.abs(r.patternRiskPct) > 5;
        html += '<div class="pat-line2"><span class="pat-risk' + (warn ? ' is-warn' : '') + '">'
          + '風險 ' + riskTxt + '</span></div>';
      }
      html += '</div>';
      return html;
    }

    /*
     * 未命中但有準命中：列出「差幾條」。
     *
     * 這一段是 2026-12 補的。在那之前，未命中一律只顯示「—」，
     * 於是使用者看到整張表都是「—」，無法分辨那是「市場沒有」
     * 還是「門檻永遠不會成立」。
     */
    var near = Array.isArray(r.patternNear) ? r.patternNear : [];
    if (near.length) {
      var minRemain = near[0].remaining;
      var nh = '<div class="pat-cell">';
      nh += '<div class="pat-line1">' + patternNearBadges(r) + '</div>';
      nh += '<div class="pat-line2"><span class="pat-near-hint">差 '
        + minRemain + ' 條</span></div>';
      nh += '</div>';
      return nh;
    }

    /* 沒命中：把原因寫出來（可能是資料不足、被門檻擋、或純粹今天沒訊號） */
    var why = r.patternReason || r.patternNote;
    if (why) {
      return '<span class="pat-empty" title="' + esc(why) + '">—</span>';
    }
    return '<span class="pat-empty">—</span>';
  }

  /**
   * 交易計畫格：建議股數（主）+ 目標價（次）。
   *
   * ── 為什麼要有這一格 ────────────────────────────────────
   *
   * 系統原本只有「停損」，沒有「買多少」。同樣是 7% 停損，
   * 買 10% 與 50% 部位，帳戶風險差 5 倍——而畫面上完全看不出差別。
   *
   * ⚠ 兩層顯示的理由：
   *   主行放股數，是因為那是下單要填的數字，最需要一眼看到。
   *   次行放目標價與來源，因為使用者會問「這個目標怎麼來的」——
   *   targetSource='atr' 代表是 ATR 推估（壓力位太近被跳過），
   *   'resistance' 代表採用了更遠的實際壓力位。
   *
   * 為什麼缺值要顯示「—」而不是空白：
   *   空白會被讀成「0 股」，那是完全相反的結論。
   */
  function planCell(r) {
    /*
     * r 可能是 null / undefined：舊快照、或後端某次改動少了欄位時，
     * 這裡會直接 `r.position` 而拋 TypeError。
     *
     * 拋錯的後果不是「這一格空白」，而是**整個 renderResult 中斷**——
     * 表格維持上一次的內容或全空，而錯誤只出現在 console。
     * 使用者看到的是「按了篩選沒反應」，看不到任何原因。
     * 一格畫不出來是小事，整張表畫不出來是大事，所以這裡先收斂成 {}。
     */
    r = r || {};
    /*
     * 風控否決 → 一律「—」，絕不顯示股數（2026-12-09）。
     *
     * 後端已把被否決列的 r.position 設為 null，但舊快照／快取可能仍
     * 帶著曾經算出來的 shares。前端這裡再擋一道：只要 actionVetoed
     * 為 true，即使 pos.shares > 0 也當作沒有部位，並在 tooltip 明講
     * 原因。這與個股詳情頁「風控否決／不提供股數」完全一致。
     */
    var vetoed = r.actionVetoed === true;
    var pos = vetoed ? null : r.position;
    var tgt = r.zoneTarget;
    var src = r.targetSource;

    var main;
    if (vetoed) {
      main = '—';
    } else if (pos && pos.shares > 0) {
      main = '<span class="st-shares">' + pos.shares + '</span>' + unit('股');
    } else if (pos && pos.shares === 0) {
      main = '<span class="st-shares is-zero" title="風險預算不足以買進 1 股">0</span>' + unit('股');
    } else {
      main = '—';
    }

    var sub = '';
    if (tgt != null && isFinite(tgt)) {
      var srcTxt = src === 'resistance' ? '壓力位' : src === 'atr' ? 'ATR×3' : '';
      sub = '<span class="st-tgt">' + fmt(tgt) + (srcTxt ? ' ' + srcTxt : '') + '</span>';
    }

    /*
     * tooltip 放完整算式與出場規則。這些資訊太長，塞進表格會讓
     * 每一列高度不一致（表格會變成鋸齒狀，難掃視）。
     * 放 title 讓需要的人懸停查看，不需要的人看到乾淨的兩行。
     */
    var tip = [];
    if (vetoed) {
      tip.push('風控否決，不提供建議股數');
    }
    if (pos) {
      tip.push('部位 ' + pos.shares + ' 股 × ' + fmt(r.zoneUpper || r.price)
        + ' ≈ $' + (pos.positionValue || 0).toLocaleString('en-US')
        + '（帳戶 ' + pos.positionPct + '%）');
      tip.push('每股風險 $' + pos.riskPerShare + '，實際風險 ' + pos.actualRiskPct + '%');
      /*
       * 0 股的原因要同時放進**外層** tooltip。
       *
       * 原本只寫在內層 .st-shares.is-zero 的 title 上，但使用者真正
       * 懸停的面積是整格（外層 .st-plan-wrap 有 cursor:help），
       * 外層有自己的 title 時，內層的 title 根本不會顯示——
       * 於是「0 股」旁邊完全沒有解釋，只能被讀成負面評價。
       */
      if (pos.shares === 0 && pos.note) tip.push(pos.note);
      if (pos.capped) tip.push('已受部位上限壓縮');
    }
    if (r.exitPlan && r.exitPlan.length) {
      for (var i = 0; i < r.exitPlan.length; i += 1) {
        tip.push('【' + r.exitPlan[i].label + '】' + r.exitPlan[i].trigger + ' → ' + r.exitPlan[i].action);
      }
    }

    return '<span class="st-plan-wrap"' + (tip.length ? ' title="' + esc(tip.join('\n')) + '"' : '') + '>'
      + '<span class="st-plan-main">' + main + '</span>'
      + sub
      + '</span>';
  }

  /**
   * 行動建議格：一個徽章 + 懸停顯示一句話理由。
   *
   * ── 為什麼這裡只有徽章，沒有股數 ──────────────────────────
   *
   * 後端在篩選路徑上是用「假設 10 萬帳戶 / 1% 風險」算股數的
   * （使用者真正的帳戶規模存在瀏覽器，後端拿不到）。
   * 那個股數對使用者是**錯的**，而錯的數字比沒有數字危險得多——
   * 他會直接照著下單。
   *
   * 所以表格只顯示「哪一種行動」，股數留給個股詳情頁
   * （那裡有完整的帳戶假設說明與 caveats）。
   *
   * ── 為什麼要有 actionCode 的 null 守衛 ────────────────────
   *
   * 舊快照（功能上線前產生的）整批沒有這個欄位。
   * 那時要顯示「—」而不是空白：空白會被讀成「沒有建議」，
   * 而事實是「這批資料沒有算過」。兩者對使用者的意思完全不同。
   *
   * @param {object} r 一列篩選結果
   */
  function actionCell(r) {
    r = r || {};
    if (!r.actionCode || !r.actionLabel) {
      return '<span class="aa-empty" title="此批資料未包含行動建議（可能為功能上線前的舊快照）">—</span>';
    }

    var tone = r.actionTone || 'mute';
    /*
     * 徽章文字用 actionLabel（後端給的是 actionShort，四個字），
     * 因為表格欄寬有限；完整名稱在 title 裡。
     *
     * 圖示另開一個 span：emoji 在部分系統上會被渲染成彩色字型，
     * 與文字混在一起時基線會飄，分開比較好控制。
     */
    var icon = r.actionIcon ? '<span class="aa-icon" aria-hidden="true">' + esc(r.actionIcon) + '</span>' : '';

    /*
     * 被否決的列加一個額外標記。
     *
     * 理由：AVOID_CHASE / WAIT_PULLBACK 的徽章顏色（紅/橙）
     * 已經在說「不要買」，但使用者需要知道**這是風控推翻的**，
     * 而不是「型態本來就這樣」。前者意味著「分數再高也別碰」。
     */
    var vetoMark = r.actionVetoed === true ? '<span class="aa-veto" title="風控層否決">否決</span>' : '';

    var tip = r.actionSummary || r.actionLabel || '';
    if (r.actionVetoed === true) tip = '【風控否決】' + tip;
    tip += '\n（完整行動計畫與建議股數請點「詳情 →」）';

    return '<span class="aa-wrap aa-' + esc(tone) + '" title="' + esc(tip) + '">'
      + icon
      + '<span class="aa-text">' + esc(r.actionLabel) + '</span>'
      + vetoMark
      + '</span>';
  }

  var state = {
    loading: false,
    lastQuery: null,      // 上次查詢參數（供「重試」與「放寬條件」使用）
    rows: [],
    sortBy: 'aiScore',
    sortDir: 'desc',
    meta: null,           // /api/screen/meta 的結果
    picksLoadedAt: null,
    loaded: false,        // 是否已載入過（避免每次切頁都重跑）
    lastStats: null,      // 最近一次篩選的 stats（漏斗/regime/溫度計共用）
    tab: 'results',       // results | cond | tracker ← 規格 Q4 的三標籤
  };

  /* ==================== 三標籤（規格 Q4）====================
   *
   * ── 為什麼另立 sc-tab，而不是沿用 .sub-tab / .home-tab ──────────
   * .sub-tab 已被 scripts/verify-subtabs.mjs 以「全局恰好 4 個」鎖在
   * 個股分析頁；.home-tab 被 tests/e2e-home.cjs 鎖在主頁。兩者都是
   * **已被佔用的測試鉤子**，第三個模組必須用第三個前綴，否則
   * 一跑全套就會出現「四個子分頁都存在 — 10 個」這種假失敗。
   * 視覺樣式共用（見 styles.css 的 .sc-tab 群組），選擇器不共用。
   *
   * ── Q4 把標籤從三個換成另外三個 ────────────────────────────
   * 舊：篩選結果 / 跳空突破候選 / 篩選條件
   * 新：候選結果 / 環境與漏斗 / 推介追蹤
   * 「跳空突破候選」不再是標籤，改成候選結果底部的摺疊區
   * （#scVcpFold）；「推介追蹤」原本是獨立容器 #viewTracker，
   * 現在是第三個標籤。兩者都是搬家，不是新增或刪除。
   *
   * ── 為什麼標籤狀態要同步到 state 與 hash ────────────────────────
   * 規格 Q4 要求三個標籤都能用網址分享。那條路徑進來時，dispatch
   * 會把 query.tab 交給 onScreen()，這裡必須照著切到對應標籤——
   * 否則使用者點分享連結會落在「候選結果」，看到一片「還沒有結果」。
   * 反向也要成立：使用者手動點標籤時改寫 hash，重新整理才會停在
   * 同一個標籤。改寫用 replace，避免把每個標籤點擊都塞進歷史紀錄。
   */
  var SC_TABS = ['results', 'cond', 'tracker'];

  /**
   * 舊 #/vcp 的別名。
   *
   * 它不是標籤——標籤只有三個。它代表「候選結果 + 展開候選池」這個
   * 組合狀態，專門接舊書籤與通知信。common.js 把 #/vcp 轉址成
   * #/screen?tab=vcp，onScreen 收到 'vcp' 就走到這裡。
   *
   * 為什麼不讓 #/vcp 直接轉到 #/screen：
   *   使用者點的是「我要看跳空突破候選」。若只把他丟到候選結果，
   *   他得自己找到底部那個摺疊區再點開——舊連結等於半失效。
   */
  var VCP_ALIAS = 'vcp';

  /** 展開候選池並載入。重複呼叫安全：vcp.js 的 init 會自己判斷是否已載入。 */
  function enterVcpFold() {
    if (typeof SA._vcpEnter === 'function') SA._vcpEnter();
  }

  function openVcpFold() {
    var fold = $('scVcpFold');
    if (!fold) return;
    /* 先設 open 再呼叫 enter：toggle 事件是非同步派發的，
       直接呼叫才能保證「展開的那一刻就開始掃描」，不必等事件。 */
    if (!fold.open) fold.open = true;
    enterVcpFold();
  }

  function setScreenTab(tab, opts) {
    var o = opts || {};
    /* 別名先收斂：之後所有判斷都只看真正的三個標籤。 */
    var isVcpAlias = tab === VCP_ALIAS;
    if (isVcpAlias) tab = 'results';
    if (SC_TABS.indexOf(tab) < 0) tab = 'results';
    state.tab = tab;

    var i;
    for (i = 0; i < SC_TABS.length; i++) {
      var key = SC_TABS[i];
      var btn = $('tab-sc-' + key);
      var panel = $('panel-sc-' + key);
      var on = key === tab;
      if (btn) {
        btn.classList.toggle('is-active', on);
        btn.setAttribute('aria-selected', on ? 'true' : 'false');
        /* roving tabindex：只有選中的那顆在 Tab 序列裡，
           否則鍵盤使用者要按三次才跳過分頁列。 */
        btn.tabIndex = on ? 0 : -1;
      }
      /* 一定要用 hidden 屬性而不是只切 class：面板裡有表格，
         只設 display:none 會讓寬度量成 0，切回來時欄位對齊全跑掉
         （tests/screen-table-format.cjs 量的就是 boundingRect）。 */
      if (panel) panel.hidden = !on;
    }

    /* 篩選條件標籤：漏斗/regime/溫度計的資料跟著最近一次篩選結果走。
       若已經有結果，切過去要立刻補畫（它們在結果卡內被 render 過，
       但面板在 hidden 狀態下畫出來的寬度是 0，圓環與長條都會失真）。 */
    if (tab === 'cond') {
      requestAnimationFrame(function () {
        if (state.lastStats) {
          renderRegime(state.lastStats);
          renderFunnel(state.lastStats);
        }
        repaintThermo();
      });
    }

    /* 推介追蹤標籤：第一次切到才載入帳本（與 VCP 同一個理由——
       不是每個來看名單的人都要付一次 API 往返）。 */
    if (tab === 'tracker' && typeof SA._trackerEnter === 'function') {
      SA._trackerEnter();
    }

    /* 舊 #/vcp 進來時順便把候選池打開，讓使用者看到的就是他要的東西。 */
    if (isVcpAlias) openVcpFold();

    if (!o.silent) syncTabHash(tab);
    return tab;
  }

  /**
   * 把目前標籤寫回 hash：`#/screen?tab=tracker`。
   *
   * 為什麼 results 要寫成不帶參數的 #/screen：
   *   預設狀態不該在網址上留痕。`#/screen?tab=results` 與 `#/screen`
   *   是同一件事，留著只是讓分享出去的連結多一段噪音。
   *
   * 為什麼不會寫出 ?tab=vcp：
   *   'vcp' 是別名，進來就被收斂成 results（見 setScreenTab）。
   *   所以舊連結被改寫成新網址時只會得到 #/screen——不會留下一個
   *   指向不存在的標籤的參數。這也是舊連結能自然退場的原因。
   */
  function syncTabHash(tab) {
    var want = tab === 'results' ? '#/screen' : '#/screen?tab=' + tab;
    if (String(location.hash) === want) return;
    try {
      history.replaceState(null, '', location.pathname + location.search + want);
    } catch (e) {
      location.hash = want;   // file:// 或舊瀏覽器降級
    }
  }

  function bindScreenTabs() {
    SC_TABS.forEach(function (t) {
      var btn = $('tab-sc-' + t);
      if (!btn || btn.dataset.bound) return;
      btn.dataset.bound = '1';
      btn.addEventListener('click', function () { setScreenTab(t); });
      /* 左右方向鍵切換：role=tablist 的標準鍵盤行為 */
      btn.addEventListener('keydown', function (ev) {
        if (ev.key !== 'ArrowRight' && ev.key !== 'ArrowLeft'
          && ev.key !== 'Right' && ev.key !== 'Left') return;
        ev.preventDefault();
        var idx = SC_TABS.indexOf(t);
        var next = ev.key === 'ArrowRight' || ev.key === 'Right'
          ? SC_TABS[(idx + 1) % SC_TABS.length]
          : SC_TABS[(idx - 1 + SC_TABS.length) % SC_TABS.length];
        setScreenTab(next);
        var nb = $('tab-sc-' + next);
        if (nb) nb.focus();
      });
    });

    /*
     * 候選池摺疊區：展開才掃描。
     *
     * 用 toggle 事件而不是 click：使用者在 summary 上按 Enter／空白鍵、
     * 或瀏覽器 find-in-page 自動展開時都會觸發 toggle，click 不會。
     * 只認 open 狀態——收起時不做事（掃描結果留在 vcp.js 的 state 裡，
     * 再展開是毫秒級的重繪，不會重掃 500 檔）。
     */
    var fold = $('scVcpFold');
    if (fold && !fold.dataset.bound) {
      fold.dataset.bound = '1';
      fold.addEventListener('toggle', function () {
        if (fold.open) enterVcpFold();
      });
    }
  }

  /* ==================== 篩選條件 ==================== */
  function readForm() {
    function num(id, dflt) {
      var el = $(id);
      if (!el) return dflt;
      var v = el.value.trim();
      if (!v) return dflt;
      var n = Number(v);
      return isFinite(n) ? n : dflt;
    }
    /*
     * 版塊輪動前置已移除（見 docs/選股邏輯重構_流動性與動能路線.md）。
     *
     * 這個表單不再送 sectorFlow / sectorTopN。版塊資訊仍會出現在結果的
     * 「所屬版塊」欄（來自 pool-us-500.json 的 GICS 欄位），但它是**後置
     * 去重標籤**，不是篩選條件——所以沒有任何「我要不要用版塊」的開關，
     * 因為那不是可選項，而是流程的一部分。
     */
    return {
      market: $('fMarket') ? $('fMarket').value : 'all',
      minScore: num('fMinScore', 55),
      maxDistAtr: num('fMaxDistAtr', 3),
      minPrice: num('fMinPrice', 1),
      maxAtrPct: num('fMaxAtrPct', 12),
      limit: num('fLimit', 30),
      requirePred: $('fRequirePred') ? $('fRequirePred').checked : false,
      /*
       * 帳戶規模與單筆風險：**不影響篩選**，只影響「建議股數」。
       * 送進 query 是為了讓後端能算出部位 —— 這是在後端算而不是
       * 前端算，因為停損距離要用 zoneStop，而那個值來自分析結果，
       * 前端只是把它搬過來，重算一次會出現兩個可能不一致的答案。
       */
      equity: num('fEquity', 100000),
      riskPct: num('fRiskPct', 1),
      /*
       * 跳空突破標記。只送 'vcp=1' 或不送，預設不送（後端預設 false）。
       *
       * 注意它**不影響排序**——後端的 vcpScore 沒有被加進 SORTABLE。
       * 這點很重要：若 VCP 分數能排序，使用者會把它讀成「VCP 分數高
       * 的比較值得買」，而它只是型態符合度，與報酬的關係還沒被驗證到
       * 可以排序的程度（n=12）。
       */
      vcp: $('fVcp') ? $('fVcp').checked : false,
      /*
       * 見底品質篩選（2026-12）。
       *
       * requireTroughQuality 與 vcp 同一個送法：只在開啟時送 '1'，
       * 關閉時完全不送。理由也同——「不送」代表「沒有意見，用預設」，
       * 而「送 0」代表「我明確要求關閉」。日後若預設改變，
       * 不送的呼叫端會自動跟上，送 0 的則不會。
       *
       * minTroughScore 只有在開啟主開關時才有意義：它是在「已通過
       * 三條件」之後再切一刀。若主開關沒開而只送分數下限，
       * 後端仍會照樣過濾（applyFilters 有獨立分支），但使用者的
       * 意圖其實是模糊的——所以這裡在主開關關閉時不送它，
       * 避免出現「我沒開見底篩選，結果卻被見底分數過濾」這種意外。
       */
      requireTroughQuality: $('fTrough') ? $('fTrough').checked : false,
      minTroughScore: ($('fTrough') && $('fTrough').checked)
        ? num('fTroughMin', 0) : 0,
      /*
       * 進場型態篩選（2026-12，規格 v3.0）。
       *
       * 與 vcp / requireTroughQuality 同一個送法：只在開啟時送，關閉時
       * 完全不送（「不送」= 沒意見、用預設；「送 0」= 明確要求關閉）。
       *
       * ── patternTypes 只在主開關開啟時才送 ─────────────────────
       *
       * 後端會讓 patternTypes 自動成立 requirePattern=true（這是修語意，
       * 不是放寬）。所以若主開關關閉卻仍送 patternTypes，會出現
       * 「我明明關掉了型態篩選，結果卻被它篩」——正是 minTroughScore
       * 那段註解要避免的意外。這裡在主開關關閉時不送，
       * 意圖才會是單一的。
       */
      requirePattern: $('fPattern') ? $('fPattern').checked : false,
      patternTypes: ($('fPattern') && $('fPattern').checked)
        ? readPatternTypes() : [],
      /*
       * includeNear：連準命中（差 ≤3 條）一起收。
       *
       * 只在主開關開啟時才送——與 patternTypes 同一個理由：
       * 後端會讓 includeNear 自動成立 requirePattern，若主開關關閉
       * 卻仍送它，等於「我關掉了型態篩選，結果它還是生效了」。
       */
      includeNear: ($('fPattern') && $('fPattern').checked && $('fPatternNear'))
        ? $('fPatternNear').checked : false,
      sortBy: state.sortBy,
      sortDir: state.sortDir,
    };
  }

  /**
   * 讀出勾選的型態種類。全部未勾 = 空陣列 = 不限型態（只要「有型態」）。
   *
   * 「全部不勾」與「全勾」在後端語意不同：
   *   全不勾 → patternTypes=[] → 只要求「今天有任一型態」
   *   全勾   → patternTypes=HTF,VCP,ENGULF,SPRING → 理論上等於前者，
   *            但會多送一個參數。所以這裡刻意讓「全勾」也回空陣列，
   *            避免 URL 上出現四個其實等於「不限」的值。
   */
  function readPatternTypes() {
    var boxes = document.querySelectorAll('input[name="fPatternType"]');
    var all = [];
    var picked = [];
    Array.prototype.forEach.call(boxes, function (b) {
      all.push(b.value);
      if (b.checked) picked.push(b.value);
    });
    if (!all.length) return [];
    /* 全勾或全不勾 → 不限型態（不送 patternTypes） */
    if (picked.length === 0 || picked.length === all.length) return [];
    return picked;
  }

  /** 把型態種類勾選狀態寫回表單（供「恢復預設」與「放寬條件」使用）。 */
  function writePatternTypes(list) {
    var want = Array.isArray(list) ? list : [];
    /* 空清單代表「不限」→ 全部取消勾選，與 readPatternTypes 的約定一致 */
    Array.prototype.forEach.call(
      document.querySelectorAll('input[name="fPatternType"]'),
      function (b) { b.checked = want.indexOf(b.value) >= 0; }
    );
  }

  function writeForm(o) {
    if (!o) return;
    if ($('fMarket')) $('fMarket').value = o.market || 'all';
    if ($('fMinScore')) $('fMinScore').value = o.minScore;
    if ($('fMaxDistAtr')) $('fMaxDistAtr').value = o.maxDistAtr;
    if ($('fMinPrice')) $('fMinPrice').value = o.minPrice;
    if ($('fMaxAtrPct')) $('fMaxAtrPct').value = o.maxAtrPct;
    if ($('fLimit')) $('fLimit').value = o.limit;
    if ($('fRequirePred')) $('fRequirePred').checked = !!o.requirePred;
    if ($('fEquity') && o.equity != null) $('fEquity').value = o.equity;
    if ($('fRiskPct') && o.riskPct != null) $('fRiskPct').value = o.riskPct;
    if ($('fVcp')) $('fVcp').checked = !!o.vcp;
    if ($('fTrough')) $('fTrough').checked = !!o.requireTroughQuality;
    if ($('fTroughMin')) $('fTroughMin').value = o.minTroughScore != null ? o.minTroughScore : 0;
    if ($('fPattern')) $('fPattern').checked = !!o.requirePattern;
    writePatternTypes(o.patternTypes);
    /* includeNear 沒帶時維持不勾（預設 false），不要被 undefined 洗掉 */
    if ($('fPatternNear')) $('fPatternNear').checked = o.includeNear === true;
  }

  function toQuery(o) {
    var q = [];
    Object.keys(o).forEach(function (k) {
      var v = o[k];
      if (v === undefined || v === null || v === '') return;
      if (k === 'requirePred') {
        if (v) q.push('requirePred=1');
        return;
      }
      /*
       * VCP 只在開啟時送，關閉時完全不送。
       *
       * 為什麼不送 vcp=0：
       *   兩者在後端結果相同（boolOf('0') → false），但**語意不同**。
       *   不送 = 「我沒有表達意見，用你的預設」；送 0 = 「我明確要求關閉」。
       *   日後若預設值改成 true（例如累積了足夠樣本），不送的那些呼叫端
       *   會自動跟上新預設，而送 0 的會一直維持關閉——那不是它們的本意。
       *
       *   這與 requirePred 的處理一致，也與 sortBy 的 deprecation 同理：
       *   不要在參數裡留下使用者沒主動表達過的立場。
       */
      if (k === 'vcp') {
        if (v) q.push('vcp=1');
        return;
      }
      /*
       * 見底開關：與 vcp 完全同一個規則，理由也同（見上面那段）。
       *
       * 特別注意 minTroughScore：值為 0 時也不送。
       * 送 minTroughScore=0 在後端等於「門檻 0」＝不過濾，結果相同，
       * 但它會在 URL 上留下一個看起來有意義的參數，
       * 而使用者從沒設定過它。清單乾淨比「多送一個無害的參數」重要。
       */
      if (k === 'requireTroughQuality') {
        if (v) q.push('requireTroughQuality=1');
        return;
      }
      if (k === 'minTroughScore') {
        if (v) q.push('minTroughScore=' + encodeURIComponent(v));
        return;
      }
      /*
       * 進場型態開關：與 vcp / requireTroughQuality 完全同一個規則
       * （開才送、關不送），理由見上面那段。
       */
      if (k === 'requirePattern') {
        if (v) q.push('requirePattern=1');
        return;
      }
      /*
       * includeNear：與 requirePattern 同一規則（開才送、關不送）。
       *
       * 特別注意：這裡**不能**走下面的通用分支 q.push('includeNear=false')。
       * 通用分支會把布林 false 序列化成字串 "false" 送出去，而後端
       * boolOf('false') 會解成 false —— 結果雖然一樣，但 URL 上多了一個
       * 使用者從沒設定過的參數，而且日後若預設改成 true，這條 URL
       * 會一直把它壓在 false。所以明確地在 true 時才送。
       */
      if (k === 'includeNear') {
        if (v) q.push('includeNear=1');
        return;
      }
      /*
       * patternTypes：只在意圖明確（主開關已開、且不是「全勾等於不限」）
       * 時才送。空陣列已在 readPatternTypes 收斂成「不限」，這裡只需
       * 跳過空值；陣列要轉成後端認得的逗號字串。
       */
      if (k === 'patternTypes') {
        if (Array.isArray(v) && v.length) q.push('patternTypes=' + encodeURIComponent(v.join(',')));
        return;
      }
      q.push(encodeURIComponent(k) + '=' + encodeURIComponent(v));
    });
    return q.join('&');
  }

  /* ==================== 錯誤與狀態 ==================== */
  function clearScreenError() {
    var box = $('screenError');
    if (box) box.hidden = true;
  }

  function showScreenError(title, message, hint, actions) {
    var box = $('screenError');
    if (!box) return;
    box.hidden = false;
    $('screenErrorTitle').textContent = title;
    $('screenErrorMessage').textContent = message || '';
    $('screenErrorHint').textContent = hint || '';
    var wrap = $('screenErrorActions');
    wrap.innerHTML = '';
    (actions || []).forEach(function (a) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'err-btn';
      b.textContent = a.label;
      b.addEventListener('click', a.onClick);
      wrap.appendChild(b);
    });
  }

  function setLoading(on, text) {
    state.loading = on;
    SA.setBusy($('screenBtn'), on, '篩選中…', '開始篩選');
    var ld = $('screenLoading');
    if (ld) ld.hidden = !on;
    var lt = $('screenLoadingText');
    if (lt && text) lt.textContent = text;

    /*
     * ── 遮罩：蓋在結果卡上，而不是把表格抽掉 ──────────────────
     *
     * 舊版這裡是 `$('screenTableWrap').hidden = true`，於是載入時
     * 整張 11 欄的表瞬間消失、版面高度塌掉一半，使用者看到的是
     * 「我的表不見了」。改成遮罩後，上一次的表格留在原地，
     * 只是被半透明膜蓋住——語意變成「同一張表正在更新」。
     *
     * 但第一次篩選（還沒有任何表）時沒有東西可蓋。那時遮罩仍要出，
     * 因為使用者需要知道「有在跑」；只是底下是 `#screenEmpty` 或空白，
     * 視覺上就是「一大塊正在算」。所以不需要判斷有沒有表。
     */
    var mask = $('screenMask');
    if (mask) mask.hidden = !on;
    var mt = $('screenMaskText');
    if (mt && text) mt.textContent = text;

    if (on) {
      SA.setStatus('篩選中', 'busy');
      $('screenResult').hidden = false;
      $('screenEmpty').hidden = true;
      /* 骨架條與遮罩同時出現是重複的兩套「載入中」語言。
         遮罩已經是主要訊號，骨架條退場。 */
      if (ld) ld.hidden = true;
      /* 載入中就不該再喊「還沒有結果」——兩塊同時出現等於自相矛盾。 */
      hideIdle();
      clearScreenError();
    }
  }

  /**
   * 「還沒有結果」空檯面（#scIdle）的顯示控制。
   *
   * 為什麼需要兩支而不是一個 toggle：
   *   顯示時機只有一個（進頁面且尚未有結果），但隱藏時機有三個
   *   （開始載入、渲染出結果、顯示空狀態）。給一個 toggle 會讓
   *   三個呼叫點各自記「現在該是 true 還是 false」，早晚有人記錯。
   */
  function showIdle() {
    var el = $('scIdle');
    if (el) el.hidden = false;
  }
  function hideIdle() {
    var el = $('scIdle');
    if (el) el.hidden = true;
  }

  /* ==================== 執行篩選 ==================== */
  /**
   * 送出前先自己驗一遍數字欄位。
   *
   * 為什麼要自己驗：這些欄位是 type=number，若值不符合 min/max/step，
   * 瀏覽器會在「提交」這一步直接攔掉——submit 事件根本不會觸發，
   * 使用者按下按鈕後畫面毫無反應，看起來就像壞掉了。
   * 這裡把攔截點拉到自己的程式碼裡，才能給出「哪一欄不對」的說明。
   */
  var NUM_FIELDS = [
    { id: 'fMinScore', label: '技術評分', min: 0, max: 100 },
    { id: 'fMaxDistAtr', label: '距買區', min: 0, max: 50 },
    { id: 'fMinPrice', label: '股價', min: 0, max: 1e9 },
    { id: 'fMaxAtrPct', label: '波動上限', min: 0.1, max: 100 },
    { id: 'fLimit', label: '結果筆數上限', min: 1, max: 200, integer: true },
  ];

  function validateForm() {
    for (var i = 0; i < NUM_FIELDS.length; i++) {
      var f = NUM_FIELDS[i];
      var el = $(f.id);
      if (!el) continue;
      var raw = String(el.value == null ? '' : el.value).trim();
      if (raw === '') return f.label + '不可留空。';
      var n = Number(raw);
      if (!isFinite(n)) return f.label + '必須是數字（目前是「' + raw + '」）。';
      if (f.integer && Math.round(n) !== n) return f.label + '必須是整數（目前是「' + raw + '」）。';
      if (n < f.min || n > f.max) {
        return f.label + '必須介於 ' + f.min + ' 與 ' + f.max + ' 之間（目前是「' + raw + '」）。';
      }
    }
    return null;
  }

  function runScreen(opts) {
    if (state.loading) return;

    // 無論從按鈕或程式呼叫，都先驗一次
    if (!opts) {
      var bad = validateForm();
      if (bad) {
        setLoading(false);
        $('screenResult').hidden = true;
        showScreenError('篩選條件有誤', bad, '請修正後再試一次，或按「恢復預設」帶回建議值。', [
          { label: '恢復預設條件', onClick: function () { resetForm(); } },
        ]);
        SA.setStatus('條件有誤', 'err');
        return;
      }
    }

    var o = opts || readForm();
    state.lastQuery = o;
    state.sortBy = o.sortBy || state.sortBy;
    state.sortDir = o.sortDir || state.sortDir;

    /*
     * 篩選結果一定在「篩選結果」標籤裡。
     *
     * 為什麼要主動切回去：使用者可能停在「跳空突破候選」或「篩選條件」
     * 標籤上按表單的「開始篩選」。不切的話，他會看到按鈕轉了 10 秒、
     * 然後……什麼都沒變（結果畫在被藏起來的面板裡）。
     * 這是「按了有反應但看不到」的典型靜默失敗。
     */
    /*
     * ⚠ 這裡**不能**傳 silent:true。
     *
     * silent 的意思是「只換畫面，不改網址」，原本用來避免深連結進頁時
     * 把使用者的網址覆寫掉。但這裡是使用者主動按下「開始篩選」——
     * 畫面已經切到結果了，網址卻還停在 ?tab=cond，於是：
     *   · 重新整理後又回到條件頁，看起來像結果不見了
     *   · 複製網址分享給別人，對方點開看到的是條件頁不是那份名單
     * 面板與網址必須一致，所以讓它照常同步。
     */
    if (state.tab !== 'results') setScreenTab('results');

    setLoading(true, '正在逐檔分析（' + (o.market === 'all' ? '全部市場' : o.market === 'hk' ? '港股' : '美股') + '）…');

    // 進度文案輪播：篩選要 8–15 秒，沒有變化的話使用者會以為卡住
    var ticks = 0;
    var msgs = [
      '正在逐檔分析…',
      '計算均線與波動指標…',
      '偵測支撐壓力與買入區間…',
      '套用篩選條件…',
      '排序並彙整結果…',
    ];
    var timer = setInterval(function () {
      ticks++;
      var lt = $('screenLoadingText');
      if (lt) lt.textContent = msgs[Math.min(ticks, msgs.length - 1)];
    }, 1800);

    SA.api('/api/screen?' + toQuery(o))
      .then(function (res) {
        clearInterval(timer);
        setLoading(false);

        /*
         * 已移除功能的 410 回應。
         *
         * 這只在「舊版前端」或「使用者書籤還帶著 sectorFlow=1」時才會發生：
         * 伺服器對那條已停用的路徑回 410 Gone。SA.api 會把它轉成帶 code
         * 的 Error，所以正常流程走不到這裡——但舊快取的 service worker
         * 有可能還在送舊的 HTML/JS 組合，所以必須有話可說。
         *
         * 訊息必須告訴使用者「去哪裡」，而不是只說「不能用了」。
         * 那是停用功能時最容易漏掉的一件事：使用者不會知道替代方案存在。
         */
        if (res && res.sectorFlowDisabled) {
          state.rows = [];
          state.lastStats = {};
          $('screenResult').hidden = true;
          showScreenError(
            '版塊輪動前置已停用',
            (res.error && res.error.message) || '選股不再以版塊作為前置篩選。',
            (res.error && res.error.hint) || '請重新整理頁面（Ctrl/Cmd + Shift + R）以載入新版介面。',
            [{ label: '重新整理', onClick: function () { location.reload(); } }]
          );
          SA.setStatus('介面已更新', 'err');
          return;
        }

        state.rows = res.rows || [];
        // 保留完整統計，供本地重新排序時重用（重排不該讓統計列消失）
        state.lastStats = res.stats || {};
        /*
         * staleness 也要一起保留。
         * 本地重排（重新排序、切換欄位）會用 renderResult({rows, stats})
         * 重新渲染，若只帶那兩個欄位，警告列會在重排後消失——
         * 於是「這是兩天前的資料」這個最重要的警示，會在使用者
         * 點一下排序之後無聲消失。這種「警示只在第一次渲染出現」
         * 的缺陷，正好會讓最需要注意的人最不容易再看到它。
         */
        state.lastStaleness = res.staleness || null;
        renderResult(res);
        SA.setStatus('已更新', 'ok');
      })
      .catch(function (err) {
        clearInterval(timer);
        setLoading(false);
        state.rows = [];
        var desc = SA.describeError(err);

        // 參數錯誤屬於「使用者輸入問題」，顯示在錯誤卡並提供「恢復預設」，
        // 而不是丟一個空結果讓使用者一頭霧水。
        if (desc.kind === 'param') {
          showScreenError(desc.title, desc.message, desc.hint, [
            { label: '恢復預設條件', onClick: function () { resetForm(); } },
          ]);
          $('screenResult').hidden = true;
          SA.setStatus('條件有誤', 'err');
          return;
        }

        var retry = function () { runScreen(o); };
        showScreenError(desc.title, desc.message, desc.hint, [{ label: '重試', onClick: retry }]);
        if (desc.kind === 'offline') SA.showBar('目前離線，無法執行篩選。恢復連線後可重試。', 'stale');
        SA.setStatus('篩選失敗', 'err');
      });
  }

  /* ===================================================
     選股漏斗 — 資格（Gate）與排序（Score）
     =================================================== */

  /*
   * 這一段取代了原本的「表 A：版塊總覽」與「表 B：標的池建立」。
   *
   * 為什麼要換掉而不只是隱藏：
   *   舊的兩張表在描述一條已經不存在的流程（優勢版塊 → 動態池 → 個股）。
   *   留著它們、只是不顯示，等於留下一個隨時會被誤接回去的死介面。
   *   而新的漏斗回答的是使用者真正會問的問題：「為什麼只有這幾檔？」
   *
   * 新的漏斗每一列都是「淘汰」而不是「分類」：
   *   舊表 B 的列是「無版塊歸屬／版塊未入選」，那是流程的中間產物。
   *   新表的列是 Gate 的每一道關卡，直接對應「哪個門檻擋掉了最多股票」。
   *   這個差異讓使用者可以立刻判斷「要放寬哪一條才有用」。
   */

  /** Gate 代碼 → 中文標籤。與 lib/screener.js 的 REASON_LABEL 保持一致。 */
  var GATE_LABEL = {
    noBars: '缺少 K 線根數',
    bars: 'K 線根數不足（&lt;250）',
    gaps: '近期 K 線有缺值',
    openBar: '當日 K 線未收盤',
    noPrice: '缺少價格',
    price: '股價低於 $5',
    noAdtv: '無法計算成交金額',
    adtv: '20 日均額低於 $50M',
    noAdr: '無法計算平均振幅',
    adr: '平均振幅低於 2.5%',
    atrPct: 'ATR% 超過 8%',
    /*
     * atrDegenerate 是上一輪（v1.0.24）新增的代碼，但這裡漏了標籤。
     * 後果是漏斗上直接印出英文字串 `atrDegenerate`，而它旁邊每一列
     * 都是中文說明——使用者會以為那是某種內部錯誤。
     *
     * 這一類「後端加了代碼、前端忘了標籤」的縫隙不會報錯，
     * 只會安靜地顯示一個看不懂的字。所以任何新增 fail() 代碼都應
     * 同步檢查這張表。
     */
    atrDegenerate: 'ATR 近乎為零（退化）',
    zoneCollapsed: '買區結構坍塌',
    noStage: '缺少均線資料',
    stage2: '不在第二階段上升趨勢',
    avgVol: '均量低於 100 萬股',
    /* 偏好條件（非 Gate，但會出現在漏斗裡，同樣要能讀懂） */
    market: '市場不符',
    noScore: '缺少評分',
    score: '技術評分低於下限',
    noZone: '無法計算距買區',
    distAtr: '距買區超過上限',
    pred: '區間預測不可用',
  };

  /**
   * 市場環境（regime）區塊。
   *
   * ── 為什麼它與漏斗分開渲染 ────────────────────────────────
   * renderFunnel 開頭有一段 `if (!f || !f.universe) { hide; return; }`。
   * 若把 regime 併進那個函式，一旦漏斗資料缺失（例如預算用盡、
   * 只跑了 0 檔），regime 也會跟著消失——但 regime 是**獨立於**
   * 篩選結果的資訊，它不該被篩選結果的有無綁住。
   *
   * ── 為什麼 unknown 也要顯示 ────────────────────────────
   * 「無法判定」是一個結論，不是「沒有資訊」。使用者看到一片空白，
   * 會以為功能不存在；看到「無法判定 + 原因」，才知道是資料問題
   * 而且知道去哪裡查。沉默是最糟的失敗模式。
   */
  function renderRegime(st) {
    var wrap = $('screenRegimeWrap');
    if (!wrap) return;
    var r = st && st.marketRegime;
    if (!r || !r.key) {
      wrap.hidden = true;
      return;
    }
    wrap.hidden = false;

    var pill = $('screenRegimePill');
    if (pill) {
      pill.className = 'regime-pill is-' + (r.tone || 'muted');
      pill.textContent = r.label || r.key;
    }

    var sub = $('screenRegimeSub');
    if (sub) {
      /*
       * 明講「未參與篩選」。這句話必須出現，否則使用者會合理假設
       * 這個狀態把某些股票擋掉了——而它完全沒有。
       * 「這個資訊沒有作用」本身就是需要被說明的資訊。
       *
       * 2026-11 起語意升級：它仍然不影響通過名單，但開始影響
       * **建議倉位**（regimeAdvice）。所以這裡不能只說「僅供參考」，
       * 要說清楚它作用的範圍是「部位大小」，不是「名單」。
       */
      var adv = st && st.regimeAdvice;
      var scope = adv && adv.multiplier != null
        ? '不影響名單，只用於建議倉位'
        : '僅供參考，未參與篩選';
      sub.textContent = (r.benchmark ? r.benchmark + ' · ' : '') + scope;
    }

    var detail = $('screenRegimeDetail');
    if (detail) detail.textContent = r.detail || '';

    /*
     * ── 建議風險倍率 ────────────────────────────────────────
     *
     * 這是「標註」升級成「調整建議」的落點。它不改名單，
     * 但把「現在該用多少倉位」講出來，讓環境判斷真的有用。
     *
     * 為什麼要顯示倍率而不是只顯示「減半」：
     *   使用者要的是可執行的數字（單筆風險 0.5%），不是形容詞。
     *   「減半」還要自己換算一次，而換算正是出錯的地方。
     */
    var hint = $('screenRegimeHint');
    if (hint) {
      var adv2 = st && st.regimeAdvice;
      var parts = [];
      if (r.hint) parts.push(r.hint);
      if (adv2 && adv2.multiplier != null) {
        var pctTxt = adv2.effectiveRiskPct != null
          ? '建議單筆風險 ' + adv2.effectiveRiskPct + '%'
            + '（基準 ' + adv2.baseRiskPct + '% × ' + adv2.multiplier + '）'
          : '';
        parts.push(adv2.label + (pctTxt ? '：' + pctTxt : ''));
        if (adv2.reason) parts.push(adv2.reason);
      }
      hint.textContent = parts.join('｜');
      hint.className = 'sf-coverage' + (r.tone === 'warn' || r.tone === 'bad' ? ' is-warn' : '');
    }
  }

  /* ==================== 環境溫度計資料 ====================
   *
   * 為什麼要有這一層小快取，而不是每次 renderThermo 都去 fetch：
   *
   *   renderThermo 會在「使用者按重新篩選」「切回選股頁」「改排序後
   *   重繪」等十幾個路徑被呼叫。若每次都打一次 API，三因子要三個
   *   上游請求（SPY 日線、FRED 利差、FRED VIX），在市集裡很快就會
   *   撞到 FRED 的速率限制。
   *
   * 伺服器端已有 10 分鐘 TTL 快取，所以這裡的價值不是省上游，
   * 而是省往返與避免「同一次操作觸發三次相同請求」。前端再快取
   * 一層，語意上就是「這個頁面生命週期內只問一次」。
   *
   * 為什麼失敗要記下來（_failed）而不是靜默重試：
   *   若每次重繪都重試，一個壞掉的端點會變成每個操作都卡幾秒。
   *   記住失敗，讓同一輪操作只付一次代價。
   */
  var thermoState = {
    data: null,
    at: 0,
    loading: false,
    failed: false,
    market: null,   // 最近一次抓的市場（us|hk）；改變時強制重抓
    /**
     * 是否「已經試過」。
     *
     * 這個旗標存在的理由是一個容易搞錯的區別：
     *   · 還沒試過（頁面剛開）→ 藏起來，合理：什麼都還不知道
     *   · 試過但失敗／不可用 → **必須顯示**「無法判定」
     *
     * 若兩者都藏，使用者會以為「這個站沒有這個功能」；若兩者都
     * 顯示，頁面剛開時會閃一個空框。所以要分開。
     */
    attempted: false,
  };
  var THERMO_TTL_MS = 10 * 60 * 1000;
  var thermoPromise = null;

  function loadThermo(force, market) {
    /*
     * 市場維度（2026-12-09）：帶 ?market=us|hk 抓對應基準（SPY / ^HSI）。
     * 市場改變時視為 force——舊市場的冷卻快取不能擋住新市場的重抓，
     * 否則切到港股還顯示美股的 SPY 溫度計。
     */
    /* 未明確帶入時，一律讀表單目前市場（路由進場的呼叫點不會漏抓） */
    if (market !== 'hk' && market !== 'us') {
      market = ($('fMarket') && $('fMarket').value === 'hk') ? 'hk' : 'us';
    }
    var mk = market === 'hk' ? 'hk' : 'us';
    var marketChanged = thermoState.market && thermoState.market !== mk;
    if (marketChanged) force = true;
    if (thermoState.loading && thermoPromise && !marketChanged) return thermoPromise;
    var fresh = thermoState.data && (Date.now() - thermoState.at) < THERMO_TTL_MS;
    if (fresh && !force) return Promise.resolve(thermoState.data);
    if (thermoState.failed && !force) return Promise.resolve(null);

    thermoState.loading = true;
    thermoState.failed = false;
    thermoState.market = mk;
    thermoPromise = SA.api('/api/market-thermometer?market=' + mk)
      .then(function (d) {
        thermoState.loading = false;
        thermoPromise = null;
        /*
         * ⚠ 這裡原本寫：`if (!d || d.available === false) { data=null; failed=true; return; }`
         *   那個 return 是錯的——它只清掉狀態，**沒有重畫**。
         *
         * 後果：使用者先在正常環境看過「逆風 0.5%」，之後端點回
         * available:false（FRED 掛了），畫面上會**繼續留著上一次的
         * 逆風結論**。那不是「資料過期」，是「顯示與事實相反」，
         * 而且方向剛好是最危險的那一邊（明明不知道，卻顯示要砍半）。
         *
         * 現在改成：無論成功、不可用、失敗，都一律重畫一次。
         */
        var usable = !!(d && d.available !== false && d.temperature);
        thermoState.data = usable ? d : null;
        thermoState.attempted = true;
        if (usable) {
          thermoState.at = Date.now();
        } else {
          thermoState.failed = true;
        }
        repaintThermo();
        return thermoState.data;
      })
      .catch(function () {
        thermoState.loading = false;
        thermoPromise = null;
        thermoState.data = null;
        thermoState.failed = true;
        thermoState.attempted = true;
        /* 失敗也要重畫：把上一次的結論清掉，改成「未取得」。
           留著舊結論比空白更糟——它會讓使用者以為現在還是那個狀態。 */
        repaintThermo();
        return null;
      });
    return thermoPromise;
  }

  /** 用目前手上的資料重畫溫度計（st 只拿來取 riskBudget，可為空） */
  function repaintThermo() {
    if (state.lastStats && Object.keys(state.lastStats).length) {
      renderThermo(state.lastStats);
    } else {
      renderThermo({});
    }
  }

  /* 讓 renderThermo 可以取用（不掛在 window 上，避免污染全域；
     同一個 IIFE 內直接引用變數即可）。 */
  if (window.SA) {
    SA.thermo = {
      data: function () { return thermoState.data; },
      load: loadThermo,
      state: thermoState,
    };
  }

  /**
   * 環境溫度計。
   *
   * ── 它在畫面上要解決什麼 ────────────────────────────────
   *
   * 使用者看到「市場環境：多頭」會得到一個印象：「現在可以進場」。
   * 但多頭環境裡照樣有 2018Q4、2022H1 那種「均線還在上方、信用
   * 利差已經在走寬」的階段——那正是最該減碼的時候。
   *
   * 這個區塊把「另一個角度看同一件事」擺出來，而且**只給證據，
   * 不給結論分數**。三個因子各自列出狀態、原始值、門檻，讓使用者
   * 能自己判斷「這個逆風票我認不認同」。
   *
   * ── 為什麼一定要顯示原始值與門檻 ──────────────────────────
   *
   * 只寫「信用利差：逆風」是無法驗證的斷言。寫出「3.60pp，
   * 門檻 3.5 偏緊 / 4.5 正常」使用者就能判斷這句話合不合理。
   * 這是整個站「不合成單一分數」契約的延伸：可驗證 > 精簡。
   */
  function renderThermo(st) {
    var wrap = $('thermoWrap');
    if (!wrap) return;

    /*
     * 溫度計資料有兩個來源：
     *   ① 篩選回應裡的 stats.regimeAdvice.riskBudget（較新，含合併結果）
     *   ② 頁面自己抓 /api/market-thermometer 時暫存的（較完整，含因子明細）
     *
     * 優先取 ②，因為只有它帶 factors 陣列。① 只用來補「合併後的風險預算」。
     */
    var t = (window.SA && SA.thermo) ? SA.thermo.data() : null;
    var adv = st && st.regimeAdvice;
    var budget = adv && adv.riskBudget;
    var attempted = !!(window.SA && SA.thermo && SA.thermo.state && SA.thermo.state.attempted);

    /*
     * 三種情況，三種處理（這個區別見 thermoState.attempted 的註解）：
     *   ① 有資料           → 正常呈現三因子
     *   ② 沒資料但試過了   → 顯示「無法判定」，不要藏
     *   ③ 沒資料也還沒試   → 藏起來（頁面剛開，什麼都還不知道）
     *
     * 第 ② 種是最容易被做錯的：藏起來會讓使用者以為功能不存在，
     * 而顯示 0 會被讀成「零逆風，很安全」——缺資料看起來像好消息，
     * 是最危險的偏差方向。
     */
    if (!t && !attempted && !budget) { wrap.hidden = true; return; }
    wrap.hidden = false;

    var pill = $('thermoPill');
    var sub = $('thermoSub');
    var summary = $('thermoSummary');
    var factorsBox = $('thermoFactors');
    var hint = $('thermoHint');

    if (!t) {
      /*
       * 試過了，但沒有因子明細。
       *
       * ⚠ 這裡刻意**不**採用 st.regimeAdvice.riskBudget 的數字。
       *
       * 那個 budget 是上一次篩選時的合併結果。若它來自一次「當時
       * 有溫度計資料」的篩選，而現在溫度計掛了，把舊的 0.5% 貼回來
       * 等於**用過期的環境判斷冒充現在**——而使用者的直覺會是
       * 「這是現在的建議」。寧可只說「未取得」，讓他去看上面的
       * 市場環境（那是這次篩選真的算出來的）。
       */
      if (pill) {
        pill.className = 'regime-pill is-muted';
        /* 「無法判定」比「未取得」誠實：前者說「我們判斷了但判斷不出來」，
           後者只說「沒拿到」。而使用者真正需要知道的是「現在該怎麼做」，
           所以語氣要指向「我無法給你建議」，不是「我沒收到資料」。 */
        pill.textContent = '無法判定';
      }
      if (sub) sub.textContent = '三大指標暫不可用';
      if (summary) {
        summary.textContent = '信用利差與波動率本次無法取得，'
          + '環境判斷請以上方「市場環境」為準。';
      }
      if (factorsBox) factorsBox.innerHTML = '';
      if (hint) {
        /*
         * 講清楚「沒有調整」而不是「調整成 1%」。
         * 這兩句話的差別是：前者承認無知，後者暗示我們判斷過了。
         */
        hint.textContent = '本次不調整風險預算（缺資料不代表環境變好）';
        hint.className = 'sf-coverage';
      }
      return;
    }

    if (pill) {
      pill.className = 'regime-pill ' + toneClass(t.tone);
      pill.textContent = t.label || t.temperature || '—';
    }
    if (sub) {
      sub.textContent = t.availableCount != null
        ? (t.availableCount + ' 項可用 · ' + (t.headwindCount || 0) + ' 項逆風')
        : '';
    }
    if (summary) summary.textContent = t.summary || '';

    /* ── 三因子逐條列表 ── */
    if (factorsBox) {
      var f = t.factors || [];
      if (!f.length) {
        factorsBox.innerHTML = '';
      } else {
        factorsBox.innerHTML = f.map(function (x) {
          var stateTxt = x.state === 'tailwind' ? '順風'
            : x.state === 'headwind' ? '逆風'
            : x.state === 'neutral' ? '中性' : '不可用';
          /*
           * 原始值 + 單位。利差是 pp，VIX 是點數，趨勢是距均線百分比。
           * 寫在同一個 span 裡讓它們垂直對齊，掃視時比較容易比較。
           */
          var valTxt = x.value == null ? '—'
            : (x.key === 'trend' ? (x.value >= 0 ? '+' : '') + x.value.toFixed(1) + '%'
              : x.value.toFixed(2));
          /*
           * 百分位只在「有算」的時候顯示。算不出來時寫低調的說明，
           * 不要留一個空括號——那會讓人以為資料壞了。
           */
          var pctTxt = (x.percentile != null && isFinite(x.percentile))
            ? ' · 百分位 ' + x.percentile.toFixed(0)
            : '';
          return '<div class="thermo-row is-' + (x.state || 'unknown') + '">'
            + '<span class="thermo-dot" aria-hidden="true"></span>'
            + '<span class="thermo-label">' + esc(x.label || x.key) + '</span>'
            + '<span class="thermo-val">' + esc(valTxt) + esc(pctTxt) + '</span>'
            + '<span class="thermo-state">' + esc(stateTxt) + '</span>'
            + '<span class="thermo-detail">' + esc(x.detail || '') + '</span>'
            + '</div>';
        }).join('');
      }
    }

    /* ── 底線結論：風險預算 + 規則 ── */
    if (hint) {
      var parts = [];
      if (budget && budget.riskPct != null) {
        var base = adv && adv.baseRiskPct != null ? adv.baseRiskPct : null;
        parts.push('建議單筆風險 ' + budget.riskPct + '%'
          + (base != null && base !== budget.riskPct ? '（基準 ' + base + '%）' : ''));
      } else if (t.riskPct != null) {
        parts.push('建議單筆風險 ' + t.riskPct + '%');
      }
      if (t.rule) parts.push(t.rule);
      if (budget && budget.note) parts.push(budget.note);
      hint.textContent = parts.join('｜');
      hint.className = 'sf-coverage'
        + (t.headwindCount >= 2 ? ' is-warn' : '');
    }
  }

  /** thermo 的 tone 對應到既有的 regime-pill 樣式 */
  function toneClass(tone) {
    if (tone === 'good') return 'is-good';
    if (tone === 'warn') return 'is-warn';
    if (tone === 'bad') return 'is-bad';
    return 'is-muted';
  }

  function renderFunnel(st) {
    var wrap = $('screenFunnelWrap');
    var box = $('screenFunnel');
    if (!box) return;
    var hint = $('scCondHint');

    var f = st.funnel;
    /*
     * 沒有漏斗資料就整塊隱藏，而不是顯示一個空框。
     *
     * 為什麼「空框」比「不出現」糟：空框看起來像載入失敗或壞掉，
     * 使用者會開始找問題；不出現則明確表示「這一輪沒有這個資訊」。
     * 而漏斗資料的存在與否是可判定的（f.universe 有值），不需要猜。
     *
     * 但要留下導引句：整塊空的時候「篩選條件」標籤就什麼都沒有，
     * 使用者會以為點錯或壞了。所以沒有資料 → 導引句在；
     * 有資料 → 導引句收起來（同一句話不必說兩次）。
     */
    if (!f || !f.universe) {
      if (wrap) wrap.hidden = true;
      if (hint) hint.hidden = false;
      return;
    }
    if (wrap) wrap.hidden = false;
    if (hint) hint.hidden = true;

    var meta = $('screenFunnelMeta');
    if (meta) {
      var cost = st.elapsedMs != null ? '耗時 ' + (st.elapsedMs / 1000).toFixed(1) + ' 秒' : '';
      meta.textContent = [cost, f.passedGate != null ? f.passedGate + ' 檔進入評分' : '']
        .filter(Boolean).join('｜');
    }

    var byCode = f.byCode || {};
    /*
     * 排序：淘汰數由多到少。
     *
     * 為什麼不用固定的 Gate 順序（G1→G9）：
     *   使用者要回答的是「哪一關擋掉最多」，不是「這個系統有幾關」。
     *   按次數排序讓第一列就是答案。固定順序會讓罕見的關卡佔據版面，
     *   而真正卡住流程的那一關要往下找。
     */
    var entries = Object.keys(byCode)
      .map(function (k) { return { code: k, n: byCode[k] || 0 }; })
      .filter(function (e) { return e.n > 0; })
      .sort(function (a, b) { return b.n - a.n; });

    /*
     * 市場／幣別聯動（2026-12-09）：首列標題與流動性門檻幣別跟著
     * state.meta.activeMarket 走，避免切到港股仍顯示「在美上市／USD」。
     */
    var activeMarket = (state.meta && state.meta.activeMarket) || 'us';
    var currency = (state.meta && state.meta.currency) || 'USD';
    var uniLabel = activeMarket === 'hk'
      ? '母體（港股核心標的，流動性門檻 ' + currency + '）'
      : '母體（在美上市個股，含中概股，流動性門檻 ' + currency + '）';

    var html = '';
    html += funnelRow('is-total', '', uniLabel, f.universe);
    entries.forEach(function (e) {
      var label = GATE_LABEL[e.code] || e.code;
      html += funnelRow('', '├─', label, e.n);
    });
    html += funnelRow('is-result', '└─', '通過資格（進入評分）', f.passedGate);
    box.innerHTML = html;

    /*
     * 存活的健康區間說明。
     *
     * 為什麼要說出來而不是只給數字：
     *   使用者看到「500 檔只有 12 檔通過」無從判斷這是「市場不好」還是
     *   「程式算錯」。明確標示區間，讓他知道 12 是門檻過嚴的訊號。
     *   這一段文字由後端的 healthy / note 決定，前端不重算——避免兩邊
     *   對「健康」的定義漂移。
     */
    var note = $('screenFunnelNote');
    if (note) {
      var bits = [];
      if (f.survivalRate != null) {
        bits.push('存活率 ' + f.survivalRate + '%（' + f.passedGate + ' / ' + f.universe + '）');
      }
      /*
       * ── 為什麼同時報「兩種分母」，而且不判定哪個對 ──────────
       *
       * RS 百分位的分母有兩種算法，兩者都算得出來，差別只在語意：
       *   全母體（目前採用）：跟「所有分析成功的標的」比
       *   僅過 Gate（舊算法）：跟「已通過硬門檻的同儕」比
       *
       * 前者不會因門檻鬆緊而變動，分數有絕對意義；
       * 後者語意上更貼近「跟同儕比」，但會讓調整 A 條件影響 B 的判定。
       *
       * 後端已經算好兩個值，這裡就照實並列，並把關鍵的那一個數字
       * ——「有多少檔因為這個選擇而跨過及格線」——單獨說出來，
       * 因為那才是使用者判斷「該不該在意」的依據。
       * 平均位移 20 個百分位若沒有改變任何一檔的結論，那就不重要；
       * 位移只有 3 個百分位但翻轉了 5 檔，那才該在意。
       */
      var rs = st.relativeStrength;
      if (rs && rs.comparison && rs.comparison.sampleSize) {
        var c = rs.comparison;
        var shift = (c.meanShift >= 0 ? '+' : '') + c.meanShift;
        var part = 'RS 分母：全母體 ' + rs.universe + ' 檔'
          + '（舊算法僅過 Gate ' + rs.gateOnlyUniverse + ' 檔）'
          + '，百分位平均位移 ' + shift;
        if (c.crossedMinScore != null) {
          part += '，因此跨過 ' + st.minAiScore + ' 分線的有 ' + c.crossedMinScore + ' 檔';
        }
        bits.push(part);
      }
      if (f.note) bits.push(f.note);
      else if (f.healthy === true) bits.push('門檻運作正常（存活率落在 10%–90% 之間）');
      note.textContent = bits.join('｜');
      note.className = 'sf-coverage' + (f.healthy === false ? ' is-warn' : '');
    }
  }

  function funnelRow(cls, marker, label, count) {
    return '<div class="funnel-row ' + cls + '">'
      + '<span class="funnel-label"><span class="funnel-marker">' + marker + '</span>'
      + label + '</span>'
      + '<span class="funnel-count">' + (count == null ? '—' : fmtInt(count)) + ' 檔</span>'
      + '</div>';
  }

  /**
   * 版塊欄的顯示控制。
   *
   * 版塊現在是**後置去重標籤**，資料來自 pool-us-500.json 的 GICS 欄位，
   * 不再有「版塊名次」這種東西（名次屬於已停用的 RRG 前置流程）。
   * 所以兩欄變成一欄：只顯示所屬版塊，不顯示名次。
   */
  /*
   * 顯示／隱藏「所屬版塊」欄。
   *
   * ⚠ 這裡必須**同時**處理表頭與內容列。
   *
   * 舊版只設 `thead th` 的 hidden，`tbody td` 沒動。結果是：
   *   表頭 11 欄（其中 1 欄 display:none）→ 實際排版 10 欄，
   *   內容仍送出 11 個 <td> → 瀏覽器把多出來的那一欄塞在最後。
   * 於是**每一個數值欄都對到隔壁的表頭**：現價的數字出現在「漲跌」底下，
   * 漲跌出現在「技術評分」底下……整張表右移一欄，右側還多出一格空白。
   *
   * 這種錯位最惡劣的地方是它「看起來還能讀」——數字本身是對的，
   * 只有標題與數字配錯，使用者會以為是資料算錯，而不是排版壞了。
   *
   * 現在欄位數由「表頭」與「內容」共同決定（見 renderResult 的
   * hasSectorColumn），這裡只負責把兩邊一起切換。
   */
  function setSectorColumns(on) {
    var nodes = document.querySelectorAll(
      '#screenTableWrap thead .st-sector, #screenTableWrap tbody td.st-sector'
    );
    Array.prototype.forEach.call(nodes, function (n) { n.hidden = !on; });
  }

  /* ==================== 渲染結果 ==================== */
  function renderResult(res) {
    var st = res.stats || {};
    // staleness 可能來自 res，也可能是本地重排時從 state 取回
    var stale = res.staleness || state.lastStaleness || null;
    /* 有結果了，「還沒有結果」那塊就必須收起來——否則它會出現在
       統計列與表格之上，使用者會以為篩選沒生效。 */
    hideIdle();
    $('screenResult').hidden = false;
    $('screenTableWrap').hidden = true;
    $('screenBody').innerHTML = '';
    $('screenEmpty').hidden = true;
    $('screenReasons').hidden = true;
    $('screenNote').hidden = true;

    // 市場環境：獨立於漏斗，資料缺失時仍可能顯示「無法判定」
    renderRegime(st);

    /* 環境溫度計：另一個角度（信用利差＋波動率），
       與上面那個只看價格均線的 regime 是**不同證據**，刻意分開顯示。 */
    renderThermo(st);

    // Gate 漏斗：每一關淘汰幾檔（取代原本的版塊兩張表）
    renderFunnel(st);

    var badge = $('screenStatsBadge');
    badge.textContent = st.returned != null
      ? (st.returned + ' / ' + st.passed + ' 檔')
      : '—';
    badge.className = 'badge badge-neutral';

    // --- 統計列 ---
    var stats = [];
    stats.push(['標的池', (st.pool || 0) + ' 檔']);
    stats.push(['已檢查', (st.checked || 0) + ' 檔']);
    stats.push(['符合條件', (st.passed || 0) + ' 檔']);
    if (st.excluded) stats.push(['條件不符', st.excluded + ' 檔']);
    /*
     * 中概股 —— 2026-11 起是「納入」而不是「排除」。
     *
     * 舊版這裡顯示「已排除中概股 N 檔」。規則撤銷之後，同一句話變成
     * 假訊息：不是「排除 0 檔」，而是「根本沒有排除規則」。
     *
     * 新的顯示原則：**只有真的有中概股時才提**。
     *   0 檔的時候什麼都不說 —— 母體（S&P 500）本來就是美國註冊、
     *   不含中概股，硬要顯示「中概股 0 檔」只是多一句噪音，
     *   而且會讓人以為「這個數字以後會變」。
     *   >0 的時候標明「含中概股 N 檔」，那才是使用者需要知道的事：
     *   這些股票現在確實會被推薦，不會被靜默排除。
     */
    if (st.chinaAdr && st.chinaAdr.count > 0) {
      stats.push(['含中概股', st.chinaAdr.count + ' 檔（已納入篩選）']);
    }
    if (st.nonUsExcluded) {
      stats.push(['已排除非美股', st.nonUsExcluded.count + ' 檔']);
    }
    if (st.failed) stats.push(['取數失敗', st.failed + ' 檔']);
    if (st.elapsedMs != null) stats.push(['耗時', (st.elapsedMs / 1000).toFixed(1) + ' 秒']);
    if (st.truncated) stats.push(['已截斷', '僅顯示前 ' + st.returned + ' 檔']);

    $('screenStats').innerHTML = stats.map(function (s) {
      return '<span class="ss-item"><span class="ss-k">' + esc(s[0]) + '</span>'
        + '<span class="ss-v">' + esc(s[1]) + '</span></span>';
    }).join('');

    // --- 無結果 ---
    if (!res.rows || !res.rows.length) {
      $('screenEmpty').hidden = false;
      var body = '已檢查 ' + (st.checked || 0) + ' 檔，沒有標的同時符合目前所有條件。';
      if (st.failed) body += '（其中 ' + st.failed + ' 檔取數失敗）';
      $('screenEmptyBody').textContent = body;

      var acts = $('screenEmptyActions');
      acts.innerHTML = '';

      // 依排除原因給「放寬哪一條最有效」的建議，而不是只叫使用者「再試試」
      var reasons = st.excludeReasons || [];
      if (reasons.length) {
        var box = $('screenReasons');
        box.hidden = false;
        box.innerHTML = '<p class="sr-title">主要被排除的原因（依出現次數）</p>'
          + '<div class="sr-list">'
          + reasons.map(function (r) {
            return '<span class="sr-item"><span class="sr-c">' + r.count + '</span>'
              + esc(r.reason) + '</span>';
          }).join('')
          + '</div>';
      }

      addRelaxActions(acts, reasons);
      return;
    }

    // --- 表格 ---
    $('screenTableWrap').hidden = false;
    /*
     * 欄位是否顯示，必須由**這批資料**決定，而且表頭與內容要用同一個答案。
     *
     * 條件用 `sector || sectorKnown === false`：
     *   · 有 sector          → 正常顯示版塊名
     *   · sectorKnown===false → 顯示「〔不在母體〕」（不是空白）
     *   · 兩者都沒有          → 這是**舊快照**（欄位根本不存在），整欄隱藏
     *
     * 為什麼要區分最後一種：/api/picks 的歷史快照可能整批沒有版塊欄位。
     * 那時整欄都不該出現；若硬顯示，只會得到一整欄空白，
     * 而空白欄正是「表頭與內容錯位」的溫床。
     *
     * 用 every() 而不是 some()：半套欄位（有些列有、有些列空）比整欄消失
     * 更難讀，也更容易被誤認為資料錯誤。
     */
    var hasSectorColumn = res.rows.length > 0
      && res.rows.every(function (r) { return !!r.sector || r.sectorKnown === false; });

    $('screenBody').innerHTML = res.rows.map(function (r) {
      /*
       * dirCls 決定這一格要不要上底色 / 變色：
       *   in-zone（已進買區，藍底）／near（接近，品牌色）。
       *
       * 但退化值必須排除：distAtr = -2155 萬 也會 <= 0，
       * 若照原式會被塗成「已進買區」——把一個荒謬的計算結果
       * 標成最正面的狀態。這正是「顯示異常」最糟的形態：
       * 不是空白，而是用正確的樣式呈現錯誤的結論。
       */
      var degenerate = r.distAtr != null && isFinite(r.distAtr) && Math.abs(r.distAtr) > 50;
      var dirCls = (r.distAtr == null || degenerate) ? ''
        : r.distAtr <= 0 ? 'in-zone' : r.distAtr <= 1 ? 'near' : '';
      /*
       * 版塊欄：只有一個（所屬版塊），沒有「版塊名次」。
       *
       * 名次屬於已停用的 RRG 前置流程——它回答的是「這個版塊在 11 個 ETF
       * 之間排第幾」，而那個排名現在不影響任何決策。留著一欄名次等於
       * 給使用者一個「看起來重要、實際無用」的數字。
       *
       * 沒值時輸出空儲存格（而不是「—」）：整欄會由 setSectorColumns
       * 依 hasSectorColumn 決定是否顯示，破折號只是多餘的視覺噪音。
       */
      var sectorCell = '<td class="st-sector">'
        + (r.sector
          ? '<span class="st-sector-chip"><span class="sf-sector-key">' + esc(r.sectorLabel || r.sector) + '</span></span>'
          : (r.sectorKnown === false
            ? '<span class="st-sector-chip is-unknown">' + esc(r.sectorLabel || '〔不在母體〕') + '</span>'
            : ''))
        + '</td>';
      return '<tr class="sc-row' + (r.vcpState === 'hit' ? ' is-vcp-hit' : '') + '" data-symbol="' + esc(r.symbol) + '" tabindex="0">'
        + '<td class="st-sym">'
        + '<span class="st-code">' + esc(r.symbol) + '</span>'
        + vcpBadge(r)
        + '<span class="st-name">' + esc(r.name || '') + '</span>'
        + '</td>'
        + sectorCell
        /*
         * ── 數值欄的統一規則（本表的核心）────────────────────
         * 每一格都是「數字 + 固定單位」，且：
         *   1. 同一欄的小數位數固定（不因數值大小變動）
         *   2. 單位用 <span class="u"> 獨立包起來 → 靠右對齊時
         *      單位會切齊在最右側，數字自然在左邊成行（見 styles.css）
         *   3. 缺值一律輸出「—」，不要空白（空白會被讀成 0 或漏資料）
         *
         * 為什麼單位不直接接在字串尾巴：靠右對齊時，「1.5 ATR」與
         * 「11.5 ATR」的小數點會因為整串長度不同而錯開；把單位抽出來
         * 當成固定寬度的右緣，數字部分才會對齊。
         */
        + '<td class="num"><span class="st-score ' + scoreCls(r.aiScore) + '">'
          + (r.aiScore == null ? '—' : num1(r.aiScore)) + '</span></td>'
        + '<td class="num">' + fmt(r.price) + (r.currency ? unit(r.currency) : '') + '</td>'
        + '<td class="num ' + clsOf(r.changePct) + '">' + pctText(r.changePct) + '</td>'
        + '<td class="num"><span class="st-score ' + scoreCls(r.score) + '">'
          + (r.score == null ? '—' : num1(r.score)) + '</span></td>'
        + '<td class="num ' + dirCls + '">' + distAtrCell(r.distAtr) + '</td>'
        + '<td class="num">' + fixedWithUnit(r.atrPct, 1, '%') + '</td>'
        + '<td class="num">' + ratioCell(r.rrRatio) + '</td>'
        + '<td class="num st-trough">' + troughCell(r) + '</td>'
        + '<td class="num st-pattern">' + patternCell(r) + '</td>'
        /*
         * ── 交易計畫欄（部位 + 目標）────────────────────────────
         *
         * 這一欄回答「買多少、看多遠」，是 2026-11 補上的風險控制。
         *
         * 為什麼部位與目標放在同一格而不是兩欄：
         *   表格已有 9 欄，再加兩欄在 1024px 以下會擠到無法閱讀。
         *   而這兩者本來就是同一件事的兩面（部位大小取決於停損距離，
         *   目標決定盈虧比），放一起用兩行呈現，比拆成兩欄更省寬度。
         *
         * 為什麼顯示「股數」而不是「金額」：
         *   股數是可執行的（下單要填股數），金額還要再除一次股價。
         *   金額放在 tooltip 裡，需要時再看。
         */
        + '<td class="num st-plan">' + planCell(r) + '</td>'
        + '<td class="st-act-advice">' + actionCell(r) + '</td>'
        + '<td class="st-verdict">' + verdictPill(r.verdict) + '</td>'
        + '<td class="st-act">'
        /*
         * 兩個動作，主次分明：
         *   · 「詳情 →」是既有主動作（完整技術分析），維持原樣與原 class，
         *     因為 scripts/verify-render-live.mjs 會點 `.row-btn`，
         *     而 tests/screen-table-format.cjs 鎖定它的 12.5px 字級。
         *   · 「研究」是新增的次要動作（多智能體研究，單檔）。
         *
         * 為什麼研究不是主動作：它要 20–60 秒且呼叫外部 LLM，
         * 而「看技術分析」是毫秒級且已有完整資料。把慢的那個做成
         * 主按鈕，等於讓最常見的操作變慢。
         */
        + '<button type="button" class="row-btn" data-symbol="' + esc(r.symbol) + '">詳情 →</button>'
        + '<button type="button" class="row-btn-2" data-research="' + esc(r.symbol) + '">研究</button>'
        + '</td>'
        + '</tr>';
    }).join('');

    /*
     * ⚠ 順序很重要：**先寫入 innerHTML，再切換欄位顯示**。
     *
     * 反過來（先 setSectorColumns 再寫 innerHTML）看起來更直覺，
     * 但實際上完全無效：setSectorColumns 只能標記「當下已存在」的元素，
     * 而內容列的 <td> 是下一步才被 innerHTML 建立出來的 ——
     * 新生的 <td> 沒有 hidden 屬性，於是表頭消失了、內容還在，
     * 整張表右移一欄。
     *
     * 這正是原本那個錯位的成因（當時只切表頭，內容永遠不切）。
     */
    setSectorColumns(hasSectorColumn);

    bindRowClicks();
    syncHScrollHint();

    /*
     * 說明列。這裡是「使用者看不到就會誤解」的資訊集中處：
     *   1. 版塊去重是否真的作用了（conflict / skipped）
     *   2. 超時截斷
     *   3. 後端累積的 notes（含已移除排序鍵的退回說明）
     *
     * 舊版第一條是「集中度提示」，那是在解釋「版塊優先排序製造的集中」。
     * 現在沒有版塊優先排序了，要說的是相反的資訊：「我們刻意避免集中」。
     * 這兩句話不能互換——一句在解釋問題，一句在說明防護。
     */
    var noteLines = [];
    /*
     * 快照新鮮度必須排第一條。
     *
     * 理由：這是唯一會讓「整張表的可信度」歸零的資訊。
     * 使用者看到「版塊去重跳過 1 檔」會覺得系統很仔細，
     * 但若那張表其實是兩天前的、而且是由舊版未含 Gate 的流程產生的，
     * 那麼底下所有數字（分數、價位、判定）都失去了前提。
     *
     * 放在第一條是因為使用者從上往下讀，而這一條推翻的是全部。
     */
    if (stale && stale.stale === true) {
      noteLines.push('⚠️ ' + (stale.note || '此快照非今日資料')
        + '。分數與價位皆為當時的收盤計算結果，請勿當作即時報價使用。');
    }
    if (st.sectorDiversify && st.sectorDiversify.conflict) {
      var sk = (st.sectorDiversify.skipped || []).map(function (s) {
        return s.symbol + '（同屬 ' + s.sector + '）';
      });
      noteLines.push('🔀 版塊去重：已跳過 ' + sk.join('、') + '，避免兩檔押同一個風險');
    }
    if (st.timedOut) {
      noteLines.push('⚠️ ' + (st.notes && st.notes.length ? st.notes[st.notes.length - 1] : '已達單輪時間上限，結果可能不完整。'));
    } else if (st.notes && st.notes.length) {
      noteLines.push('ℹ️ ' + st.notes.join('；'));
    }
    /*
     * 沒有 note 時要主動清空並隱藏。
     * 原本只有 `if (noteLines.length)` 分支，於是上一次渲染留下的
     * 文字會一直掛在那裡——換一組條件重跑之後，畫面上仍寫著
     * 上一次的警告。對現在的「資料過期」警示來說，這等於
     * 過期警示永遠不會消失，久了就被使用者當成背景雜訊忽略。
     */
    var note = $('screenNote');
    if (noteLines.length) {
      note.hidden = false;
      note.innerHTML = noteLines.map(function (line) {
        // esc 會把 HTML 標籤吃掉，所以直接對整行做轉義（這些行本來就沒有標籤）
        return esc(line);
      }).join('<br>');
    } else {
      note.hidden = true;
      note.innerHTML = '';
    }

    updateSortIndicators();
  }

  function scoreCls(s) {
    if (s == null) return '';
    if (s >= 75) return 'sc-high';
    if (s >= 60) return 'sc-mid';
    return 'sc-low';
  }

  function verdictPill(v) {
    if (!v) return '—';
    var tone = v.tone === 'positive' ? 'vp-pos' : v.tone === 'negative' ? 'vp-neg' : 'vp-neu';
    return '<span class="verdict-pill ' + tone + '">' + esc(v.label || '—') + '</span>';
  }

  /**
   * 依「最主要被排除的原因」給對應的放寬按鈕。
   *
   * 原本不論原因一律給同樣三個選項，等於沒回答「該放寬哪一條」。
   * 現在以 reasons[0].code（後端已按次數排序）決定第一顆按鈕，
   * 其餘仍保留通用選項，讓使用者還是能自行調整。
   */
  function addRelaxActions(container, reasons) {
    var top = (reasons && reasons[0] && reasons[0].code) || null;
    var byCode = {
      score: { label: '評分放寬到 40', apply: { minScore: 40 } },
      distAtr: { label: '距買區放寬到 6 ATR', apply: { maxDistAtr: 6 } },
      price: { label: '股價下限降到 0', apply: { minPrice: 0 } },
      atrPct: { label: '波動上限放寬到 20%', apply: { maxAtrPct: 20 } },
      avgVol: { label: '移除均量下限', apply: { minAvgVol: 0 } },
      pred: { label: '不要求區間預測', apply: { requirePred: false } },
      /*
       * 型態兩條（2026-12）。
       *
       * 為什麼一定要有：四型態任一命中在 500 檔母體只有「個位數」，
       * 所以「開了型態篩選、結果 0 檔」是最常見的結局。那時若只給
       * 「評分放寬／距買區放寬」這些與型態無關的按鈕，使用者會照著
       * 按、結果還是 0 檔——按鈕等於在誤導他。
       *
       * 這兩條按鈕直接把型態條件拆掉：
       *   pattern      → 關掉 requirePattern（= 不再要求今天有型態）
       *   patternTypes → 只清空型態種類，保留「今天要有型態」
       *                  （「不限型態種類」比「完全不要型態」更可能是他要的）
       */
      pattern: { label: '不限定今天要有型態', apply: { requirePattern: false, patternTypes: [] } },
      patternTypes: { label: '型態種類改為不限', apply: { patternTypes: [] } },
    };
    var acts = [];
    if (top && byCode[top]) acts.push(byCode[top]);
    acts.push({ label: '評分放寬到 40', apply: { minScore: 40 } });
    acts.push({ label: '距買區放寬到 6 ATR', apply: { maxDistAtr: 6 } });
    acts.push({ label: '恢復預設條件', apply: null });

    // 去重：主因對應的按鈕可能與通用選項重複
    var seen = {};
    acts = acts.filter(function (a) {
      if (seen[a.label]) return false;
      seen[a.label] = true;
      return true;
    });

    acts.forEach(function (a) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'err-btn';
      b.textContent = a.label;
      b.addEventListener('click', function () {
        if (!a.apply) { resetForm(); return; }
        var cur = readForm();
        Object.keys(a.apply).forEach(function (k) { cur[k] = a.apply[k]; });
        writeForm(cur);
        runScreen(cur);
      });
      container.appendChild(b);
    });
  }

  /**
   * 寬表的「右邊還有欄位」提示。
   *
   * 15 欄的表在 1440 下比容器寬約 580px（實測 scrollWidth 1618 / clientWidth 1038），
   * 首欄雖然已經是 sticky，但**「還有欄位」這件事沒有任何視覺線索**：
   * 使用者看到的是表格右緣忽然被切掉，直覺會說「欄位不見了」，
   * 而不是「往右捲」。這裡只做一件事——量出是否溢出，掛一個狀態類別，
   * 讓 CSS 畫右緣漸層與常駐捲軸（捲到底漸層自動消失）。
   * 不新增任何 DOM，避免動到既有的欄位對齊契約。
   */
  function syncHScrollHint() {
    var wrap = $('screenTableWrap');
    if (!wrap) return;
    var over = wrap.scrollWidth - wrap.clientWidth;
    wrap.classList.toggle('is-hscroll', over > 4);
  }

  function bindRowClicks() {
    Array.prototype.forEach.call(document.querySelectorAll('#screenBody .row-btn'), function (b) {
      b.addEventListener('click', function (e) {
        e.stopPropagation();
        goDetail(b.dataset.symbol);
      });
    });
    /*
     * 「研究」按鈕：必須 stopPropagation，否則事件會冒到 <tr>，
     * 於是使用者點「研究」卻被導去詳情頁——研究面板根本沒開。
     * 這是同一列有兩個動作時最常見的錯誤接法。
     */
    Array.prototype.forEach.call(document.querySelectorAll('#screenBody .row-btn-2'), function (b) {
      b.addEventListener('click', function (e) {
        e.stopPropagation();
        goResearch(b.dataset.research);
      });
    });
    Array.prototype.forEach.call(document.querySelectorAll('#screenBody .sc-row'), function (tr) {
      tr.addEventListener('click', function () { goDetail(tr.dataset.symbol); });
      tr.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); goDetail(tr.dataset.symbol); }
      });
    });
  }

  /**
   * 進入多智能體研究（單檔）。
   *
   * 為什麼不透過 hash 路由：見 public/research.js 檔頭——新增路由會
   * 撞上兩支既有測試對「檢視容器恰好 4 個」與「導航必須接上 showView」
   * 的斷言。這裡直接呼叫覆蓋層，不動路由。
   *
   * 為什麼要防 research.js 沒載入：它是獨立檔案，若快取還是舊 shell
   * （sw.js 未升版）就可能不存在。那時要給一句人話，而不是讓
   * 「點擊沒反應」在使用者眼中變成隨機故障。
   */
  function goResearch(symbol) {
    if (!symbol) return;
    if (!SA.research || typeof SA.research.open !== 'function') {
      window.alert('研究功能尚未載入，請重新整理頁面（Ctrl/Cmd + Shift + R）。');
      return;
    }
    SA.research.open(symbol);
  }

  function goDetail(symbol) {
    if (!symbol) return;
    // 以 hash 導航，讓瀏覽器上一頁可以直接回到選股結果
    SA.navigate('#/detail/' + encodeURIComponent(symbol));
  }

  /* ==================== 排序 ==================== */
  function bindSort() {
    Array.prototype.forEach.call(document.querySelectorAll('.st-sort'), function (th) {
      th.addEventListener('click', function () {
        var key = th.dataset.sort;
        if (state.sortBy === key) {
          state.sortDir = state.sortDir === 'desc' ? 'asc' : 'desc';
        } else {
          state.sortBy = key;
          state.sortDir = 'desc';
        }
        // 已有結果時在本地重排（不必重跑整個篩選，那是 8–15 秒的事）
        if (state.rows.length) {
          state.rows = sortRows(state.rows, state.sortBy, state.sortDir);
          renderResult({ rows: state.rows, stats: state.lastStats || {} });
        } else {
          updateSortIndicators();
        }
      });
    });
  }

  function sortRows(rows, key, dir) {
    var d = dir === 'asc' ? 1 : -1;

    /*
     * ── 派生排序鍵（2026-12）────────────────────────────────
     *
     * `pattern` 與 `patternRisk` 都不是 row 上現成的數字欄位，要從
     * patternTypes / patternRiskPct 派生。這與後端 sortRows 的 keyOf
     * 是同一套規則，兩邊必須一致 —— 否則「先在前端點一次欄頭」與
     * 「送 sortBy 給後端重跑」會得到不同順序，而使用者只會覺得
     * 排序壞掉、時好時壞。
     *
     * pattern：取命中的最強型態名次（PATTERN_RANK 越小越強）。
     *          無型態回 null → 由下方 null 規則排到最後。
     * patternRisk：止損空間絕對值，asc = 風險小的在前。
     */
    function keyOf(r) {
      if (key === 'pattern') {
        var types = r.patternTypes;
        if (r.patternHit !== true || !Array.isArray(types) || !types.length) return null;
        var best = null;
        for (var i = 0; i < types.length; i++) {
          var rk = PATTERN_RANK[types[i]];
          if (rk == null) continue;
          if (best === null || rk < best) best = rk;
        }
        return best;
      }
      if (key === 'patternRisk') {
        if (r.patternRiskPct == null) return null;
        return Math.abs(r.patternRiskPct);
      }
      return r[key];
    }

    return rows.slice().sort(function (a, b) {
      var av = keyOf(a), bv = keyOf(b);
      var an = av == null || !isFinite(av);
      var bn = bv == null || !isFinite(bv);
      if (an && bn) return 0;
      if (an) return 1;
      if (bn) return -1;
      if (av === bv) return 0;
      return (av - bv) * d;
    });
  }

  function updateSortIndicators() {
    Array.prototype.forEach.call(document.querySelectorAll('.st-sort'), function (th) {
      var on = th.dataset.sort === state.sortBy;
      th.classList.toggle('sorted', on);
      // aria-sort 讓螢幕閱讀器也能讀出目前排序方向，不只靠視覺箭頭
      if (on) th.setAttribute('aria-sort', state.sortDir === 'desc' ? 'descending' : 'ascending');
      else th.removeAttribute('aria-sort');
      var ind = th.querySelector('.sort-ind');
      if (ind) ind.textContent = on ? (state.sortDir === 'desc' ? '▼' : '▲') : '';
    });
  }

  /* ==================== 每日清單 ==================== */
  function loadPicks(opts) {
    var force = opts && opts.force;
    if (state.loading) return;
    setLoading(true, force ? '正在重跑今日清單（約 8–30 秒）…' : '正在檢查今日清單…');

    var qs = force ? '?run=1' : '?preview=1';

    SA.api('/api/picks' + qs)
      .then(function (res) {
        // 更新排程資訊（無論有無資料都要顯示「今日有沒有」）
        renderSchedule(res);

        if (res.rows && res.rows.length) {
          setLoading(false);
          state.rows = res.rows;
          state.lastStats = res.stats || {};
          renderResult({ rows: res.rows, stats: res.stats || {} });
          var badge = $('screenStatsBadge');
          badge.textContent = res.ran ? '今日清單（剛產生）' : '今日清單';
          badge.className = 'badge high';
          var note = $('screenNote');
          note.hidden = false;
          note.textContent = 'ℹ️ 清單基準日 ' + res.key + '，產生於 '
            + new Date(res.generatedAt).toLocaleString('zh-TW', { hour12: false })
            + '（耗時 ' + ((res.durationMs || 0) / 1000).toFixed(1) + ' 秒）。排序與篩選可在此結果上直接操作。';
          SA.setStatus('已載入清單', 'ok');
          return;
        }

        // 尚未產生：以一般訪問模式觸發惰性補跑
        setLoading(true, '今日清單尚未產生，正在補跑（約 8–30 秒）…');
        return SA.api('/api/picks')
          .then(function (res2) {
            setLoading(false);
            renderSchedule(res2);
            if (res2.rows && res2.rows.length) {
              state.rows = res2.rows;
              state.lastStats = res2.stats || {};
              renderResult({ rows: res2.rows, stats: res2.stats || {} });
              var b2 = $('screenStatsBadge');
              b2.textContent = '今日清單（已補跑）';
              b2.className = 'badge high';
              SA.setStatus('已補跑今日清單', 'ok');
            } else {
              $('screenResult').hidden = false;
              $('screenTableWrap').hidden = true;
              $('screenBody').innerHTML = '';
              $('screenEmpty').hidden = false;
              $('screenEmptyBody').textContent = '今日清單沒有符合條件的標的（' + (res2.reason || '') + '）。';
              SA.setStatus('今日無資料', 'err');
            }
          });
      })
      .catch(function (err) {
        setLoading(false);
        var desc = SA.describeError(err);
        showScreenError(desc.title, desc.message, desc.hint, [
          { label: '改用即時篩選', onClick: function () { runScreen(); } },
        ]);
        SA.setStatus('清單載入失敗', 'err');
      });
  }

  function renderSchedule(res) {
    var sc = res.schedule || {};
    if ($('scSettle')) $('scSettle').textContent = (sc.settleMinutes || 30) + ' 分鐘';
    if ($('scToday')) {
      $('scToday').textContent = res.generatedAt
        ? new Date(res.generatedAt).toLocaleString('zh-TW', { hour12: false })
        : (res.reason || '尚未產生');
    }
    if ($('scHistory')) {
      var h = res.history || [];
      $('scHistory').textContent = h.length ? h.join('、') : '（尚無）';
    }
    if ($('scCron')) {
      $('scCron').textContent = sc.inProcessCron
        ? '已啟用（每 30 分鐘檢查）'
        : '未啟用（免費方案休眠後無效，改由訪問觸發）';
    }
  }

  /* ==================== 表單事件 ==================== */
  function resetForm() {
    var d = (state.meta && state.meta.defaults) || {};
    writeForm({
      market: d.market || 'all',
      minScore: d.minScore != null ? d.minScore : 55,
      maxDistAtr: d.maxDistAtr != null ? d.maxDistAtr : 3,
      minPrice: d.minPrice != null ? d.minPrice : 1,
      maxAtrPct: d.maxAtrPct != null ? d.maxAtrPct : 12,
      limit: d.limit != null ? d.limit : 30,
      requirePred: false,
      /*
       * 見底篩選也必須被重置。
       *
       * 為什麼要明確寫，而不是靠 writeForm 的 `!!o.requireTroughQuality`
       * 自然變成 false：那是**隱式**行為。若日後有人在 writeForm 裡
       * 加了 `if (o.requireTroughQuality !== undefined)` 這種防護，
       * 這裡就會靜默保留上一次的勾選——使用者按了「恢復預設」，
       * 開關卻還亮著，而且沒有任何提示。
       *
       * 明確寫出來，重置的意圖就是可讀的。
       */
      requireTroughQuality: false,
      minTroughScore: 0,
      /*
       * 進場型態同樣必須被重置，理由與上面見底那段完全相同：
       * writeForm 的 `!!o.requirePattern` 是隱式行為，明確寫出來，
       * 「恢復預設」的意圖才可讀，也不會因日後 writeForm 加防護而失效。
       * patternTypes 傳空陣列 = 不限型態（全部取消勾選）。
       */
      requirePattern: false,
      patternTypes: [],
      includeNear: false,
    });
    state.sortBy = 'aiScore';
    state.sortDir = 'desc';
    updateSortIndicators();
    clearScreenError();
    $('screenResult').hidden = true;
    $('screenEmpty').hidden = true;
    /* 重置後策略下拉與「已調整 N 項」徽章都必須跟著回推。
       不做的話，使用者按下「恢復預設」，欄位回到預設值，
       但下拉仍顯示「跳空突破 VCP」——畫面自己打自己。 */
    syncStrategyFromForm();
    syncAdvBadge();
    SA.setStatus('就緒');
  }

  /* ==================== 精簡條件條（規格 Q4）====================
   *
   * ── 這一整段在做什麼 ────────────────────────────────────────
   * ① 進階 ▾ 抽屜的開合（純 DOM，不影響任何送出邏輯）
   * ② 「預設策略」下拉＝一組既有欄位值的**代理**，不送新參數
   * ③ 「已調整 N 項」徽章：把「抽屜裡有非預設值」變成可發現的
   *
   * ── 為什麼策略只改前端欄位，不在後端加 strategy 參數 ────────
   * 後端一旦認識 strategy，就必須維護「策略 → 條件」的第二份
   * 映射，而前端也得知道那份映射才能顯示目前是哪個策略。
   * 兩份映射必然漂移（P1 的雙市場 meta 就是為此才改成 API 回傳）。
   * 這裡的做法是：策略只是幫使用者按下「鍵盤上的那幾格」，
   * 送出的一律是既有的具體參數——後端完全不需要知道「策略」存在。
   *
   * 代價：使用者手改任一欄位後，策略必須退回「自訂」，否則畫面
   * 會宣稱一件已不成立的事。這個回落由 syncStrategyFromForm() 負責。
   */

  /** 策略預設值。key 必須與 #fStrategy 的 option value 一致。 */
  var STRATEGY_PRESETS = {
    /* 每日精選：原始預設值，不開任何開關。 */
    daily: {
      minScore: 55, maxDistAtr: 3, limit: 30,
      minPrice: 1, maxAtrPct: 12,
      vcp: false, trough: false, troughMin: 0, pattern: false, patternNear: false,
    },
    /*
     * 跳空突破 VCP：勾 #fVcp。
     *
     * 為什麼距買區要放到 50：跳空突破當日價格必然遠離下方買區，
     * 實測 50% 的突破日 distAtr > 3.0（見 index.html 那段說明）。
     * 後端雖有「跳空突破豁免距買區」的規則，但把上限放開是讓
     * 「畫面上看到的條件」與「實際被套用的條件」一致——
     * 否則使用者會看到 3，卻得到距離 8 的標的，然後開始懷疑。
     */
    vcp: {
      minScore: 50, maxDistAtr: 50, limit: 30,
      minPrice: 1, maxAtrPct: 12,
      vcp: true, trough: false, troughMin: 0, pattern: false, patternNear: false,
    },
    /*
     * 見底結構：勾 #fTrough。
     *
     * 為什麼評分降到 45：見底結構自己已有一套三條件硬篩（新鮮見底／
     * 趨勢階梯／波動收斂），實測 500 檔只剩 83 檔。若再疊 55 分門檻，
     * 常見結果是 0 檔——那不是「挑得準」，是使用者會以為壞了。
     */
    trough: {
      minScore: 45, maxDistAtr: 4, limit: 30,
      minPrice: 1, maxAtrPct: 12,
      vcp: false, trough: true, troughMin: 0, pattern: false, patternNear: false,
    },
  };

  function setVal(id, v) {
    var el = $(id);
    if (el) el.value = v;
  }
  function setChecked(id, v) {
    var el = $(id);
    if (el) el.checked = !!v;
  }

  /** 把某組策略值寫進表單（不送出、不重新篩選）。 */
  function applyStrategy(name) {
    var p = STRATEGY_PRESETS[name];
    if (!p) return;   /* 'custom' 或未知值：只切下拉，不動欄位 */
    setVal('fMinScore', p.minScore);
    setVal('fMaxDistAtr', p.maxDistAtr);
    setVal('fLimit', p.limit);
    setVal('fMinPrice', p.minPrice);
    setVal('fMaxAtrPct', p.maxAtrPct);
    setChecked('fVcp', p.vcp);
    setChecked('fTrough', p.trough);
    setVal('fTroughMin', p.troughMin);
    setChecked('fPattern', p.pattern);
    setChecked('fPatternNear', p.patternNear);
  }

  /**
   * 依目前表單內容回推「目前是哪個策略」，回不到就回 'custom'。
   *
   * ── 為什麼要「回推」而不是「記住上次選了什麼」────────────
   * 使用者可能按「恢復預設」、可能被 applyMeta 的 defaults 洗掉、
   * 也可能自己手動改了一格。這三種情況都會讓「上次選的策略」
   * 變成一句謊話。每次從實際欄位值回推，是唯一不會說謊的做法。
   */
  function syncStrategyFromForm() {
    var sel = $('fStrategy');
    if (!sel) return;
    var found = null;
    Object.keys(STRATEGY_PRESETS).forEach(function (name) {
      if (found) return;
      var p = STRATEGY_PRESETS[name];
      var same = Number($('fMinScore') && $('fMinScore').value) === p.minScore
        && Number($('fMaxDistAtr') && $('fMaxDistAtr').value) === p.maxDistAtr
        && Number($('fLimit') && $('fLimit').value) === p.limit
        && Number($('fMinPrice') && $('fMinPrice').value) === p.minPrice
        && Number($('fMaxAtrPct') && $('fMaxAtrPct').value) === p.maxAtrPct
        && !!($('fVcp') && $('fVcp').checked) === p.vcp
        && !!($('fTrough') && $('fTrough').checked) === p.trough
        && Number($('fTroughMin') && $('fTroughMin').value) === p.troughMin
        && !!($('fPattern') && $('fPattern').checked) === p.pattern;
      if (same) found = name;
    });
    sel.value = found || 'custom';
  }

  /**
   * 更新「已調整 N 項」徽章。
   *
   * 只數**抽屜裡**的欄位（股價下限、波動上限、四個開關），
   * 因為外層那五格本來就看得見，數進去只是把一個常數顯示出來。
   *
   * ── 為什麼清單要寫死而不是自動掃 DOM ────────────────────────
   * 自動掃描會把 #fStrategy 自己也算進去（它在抽屜外但會變動），
   * 以及一些與篩選無關的欄位。明確列出，語意才確定；
   * 日後新增欄位時忘記加進來，代價只是「徽章少算一項」，
   * 遠小於「自動掃描把不相干的東西算進去」。
   */
  function advDirty() {
    var d = 0;
    if (Number($('fMinPrice') && $('fMinPrice').value) !== 1) d++;
    if (Number($('fMaxAtrPct') && $('fMaxAtrPct').value) !== 12) d++;
    if ($('fVcp') && $('fVcp').checked) d++;
    if ($('fTrough') && $('fTrough').checked) d++;
    if (Number($('fTroughMin') && $('fTroughMin').value) !== 0) d++;
    if ($('fPattern') && $('fPattern').checked) d++;
    if ($('fPatternNear') && $('fPatternNear').checked) d++;
    if ($('fRequirePred') && $('fRequirePred').checked) d++;
    return d;
  }

  function syncAdvBadge() {
    var n = advDirty();
    var badge = $('sfAdvCount');
    if (!badge) return;
    if (n > 0) { badge.textContent = String(n); badge.hidden = false; }
    else { badge.hidden = true; badge.textContent = ''; }
  }

  function setAdvOpen(open) {
    var box = $('sfAdv');
    var btn = $('sfAdvToggle');
    var on = !!open;
    if (box) box.hidden = !on;
    if (btn) btn.setAttribute('aria-expanded', on ? 'true' : 'false');
  }

  function bindQuickBar() {
    var btn = $('sfAdvToggle');
    if (btn) {
      btn.addEventListener('click', function () {
        var box = $('sfAdv');
        setAdvOpen(box ? box.hidden : false);
      });
    }

    var sel = $('fStrategy');
    if (sel) {
      sel.addEventListener('change', function () {
        applyStrategy(sel.value);
        /* 套完策略要立刻回推一次：若某組預設值恰好與另一組相同，
           回推會把它正規化成實際成立的那個名字，避免下拉顯示
           「跳空突破 VCP」而畫面其實等於「每日精選」。 */
        syncStrategyFromForm();
        syncAdvBadge();
        /*
         * 策略若動到抽屜裡的欄位，就自動展開抽屜。
         * 否則使用者選了「跳空突破 VCP」，卻看不到「標記跳空突破」
         * 被勾起來——那會讓他以為策略沒有生效。
         */
        if (advDirty() > 0) setAdvOpen(true);
      });
    }

    /*
     * 手動改任一受策略管的欄位 → 策略退回「自訂」。
     *
     * 用 input 與 change 兩個事件：input 涵蓋打字（每鍵），
     * change 涵蓋勾選框與下拉。只綁 change 的話，使用者打完數字
     * 還沒離開欄位時下拉仍顯示舊策略，看起來像「我改了但它沒反應」。
     */
    var WATCH = ['fMinScore', 'fMaxDistAtr', 'fLimit', 'fMinPrice', 'fMaxAtrPct',
      'fTroughMin'];
    WATCH.forEach(function (id) {
      var el = $(id);
      if (!el) return;
      var h = function () { syncStrategyFromForm(); syncAdvBadge(); };
      el.addEventListener('input', h);
      el.addEventListener('change', h);
    });
    var BOXES = ['fVcp', 'fTrough', 'fPattern', 'fPatternNear', 'fRequirePred'];
    BOXES.forEach(function (id) {
      var el = $(id);
      if (!el) return;
      el.addEventListener('change', function () {
        syncStrategyFromForm();
        syncAdvBadge();
      });
    });

    syncAdvBadge();
    syncStrategyFromForm();
  }

  function bindEvents() {
    var form = $('screenForm');
    if (form) {
      form.addEventListener('submit', function (e) {
        e.preventDefault();
        runScreen();
      });
    }
    if ($('screenReset')) $('screenReset').addEventListener('click', resetForm);
    if ($('screenPicks')) {
      $('screenPicks').addEventListener('click', function () { loadPicks(); });
    }

    /*
     * 版塊前置的開關已移除，連帶不需要「切換時禁用優勢版塊數」的邏輯。
     *
     * 為什麼不是「留著 toggle 但預設不勾」：
     *   一個可以勾選但勾了會回 410 的開關，是比沒有開關更糟的介面。
     *   使用者會勾它、得到錯誤、再回來抱怨。移除它才是誠實的作法——
     *   版塊現在不是「可選的前置條件」，而是流程中固定的一段。
     */

    bindSort();
    bindScreenTabs();
    bindQuickBar();

    /*
     * 市場切換聯動（2026-12-09）：切換 #fMarket 時重抓該市場的
     * /api/screen/meta 與 /api/market-thermometer，並重繪漏斗標題。
     * 不重新跑篩選（那要按「執行篩選」），但所有「描述性」資訊
     * （標的池徽章、提示文案、溫度計基準、漏斗幣別）都要即時跟著換。
     */
    var fMarket = $('fMarket');
    if (fMarket) {
      fMarket.addEventListener('change', function () {
        var mk = fMarket.value === 'hk' ? 'hk' : 'us';
        loadMeta(mk);
        loadThermo(true, mk);
      });
    }
  }

  /** 把 /api/screen/meta 的結果套用到畫面（poolBadge / screenHint / 漏斗標題） */
  function applyMeta(m) {
    if (!m) return;
    state.meta = m;
    var activeMarket = m.activeMarket === 'hk' ? 'hk' : 'us';
    if (m.defaults) writeForm(m.defaults);
    /*
     * writeForm(defaults) 會把 fMarket 洗回 DEFAULTS.market（美股），
     * 覆蓋掉使用者剛選的港股。所以寫回後要還原成這次請求的市場，
     * 讓下拉、meta、溫度計三者保持一致。
     */
    if ($('fMarket')) $('fMarket').value = activeMarket;
    /*
     * writeForm(defaults) 也會改動策略所管的欄位，所以策略下拉必須重推。
     * 不重推的後果：進頁時 defaults 送來 minScore=55，而下拉的 HTML 預設
     * 就是第一個 option「每日精選」——看起來對，但那是巧合。若日後
     * defaults 改成 60，畫面就會顯示「每日精選」而實際是 60。
     */
    syncStrategyFromForm();
    syncAdvBadge();
    var total = Number.isFinite(m.activePoolTotal) ? m.activePoolTotal
      : (m.pool ? m.pool.total : 0);
    if ($('poolBadge')) $('poolBadge').textContent = '標的池 ' + total + ' 檔';
    /* 不能用 textContent 覆寫 #screenHint —— 內部有 #poolCountHint span */
    var hint = $('screenHint');
    if (hint && m.pool) {
      var cnIncluded = !!(m.pool.chinaAdr && m.pool.chinaAdr.included);
      var cnCount = cnIncluded ? (m.pool.chinaAdr.count || 0) : 0;
      var cnText = cnIncluded
        ? (cnCount > 0 ? '（含中概股 ' + cnCount + ' 檔）' : '（含中概股，母體中目前無此類標的）')
        : '（已排除中概股）';
      if (activeMarket === 'hk') {
        hint.innerHTML = '篩選是在本機伺服器即時計算：港股核心標的池 '
          + '<span id="poolCountHint">' + total + '</span>'
          + ' 檔（恆指成分與核心股），幣別 HKD。'
          + '母體較大，單輪有時間上限，未跑完時會標示「僅檢查 N 檔」。';
      } else {
        hint.innerHTML = '篩選是在本機伺服器即時計算：標的池為在美國交易所上市的 '
          + '<span id="poolCountHint">' + total + '</span>'
          + ' 檔個股' + cnText
          + '。母體較大，單輪有時間上限，'
          + '未跑完時會標示「僅檢查 N 檔」。條件放寬可得到更多結果。';
      }
    }
    /* 已有結果時重繪漏斗，讓首列標題與幣別跟著市場更新 */
    if (state.lastStats && Object.keys(state.lastStats).length) {
      renderFunnel(state.lastStats);
    }
  }

  function loadMeta(market) {
    var mk = market === 'hk' ? 'hk' : 'us';
    return SA.api('/api/screen/meta?market=' + mk)
      .then(applyMeta)
      .catch(function () { /* 取不到中繼資料不影響篩選（表單有合理預設） */ });
  }

  /* ==================== 初始化（切到選股頁時） ==================== */
  function init() {
    if (state.loaded) return;
    state.loaded = true;

    bindEvents();

    /* 「還沒有結果」只在真的沒有結果時亮著。每次進頁面都先問一次
       「今日清單有沒有」，那一輪會決定要不要收起來（見下方 loadPicks
       快路徑與 renderResult）。這裡先亮，是為了避免空白面板。 */
    if (!state.rows.length && $('screenResult') && $('screenResult').hidden) showIdle();

    /* 環境溫度計：一次載入即快取在模組內，切回選股頁不重抓。
       伺服器端有 10 分鐘 TTL，所以這裡再抓一次通常也是快取命中。
       失敗不影響任何功能——它只是加分資訊。 */
    /* 環境溫度計與中繼資料都跟著目前市場（寫入表單的值）走。 */
    var initMarket = ($('fMarket') && $('fMarket').value === 'hk') ? 'hk' : 'us';
    loadThermo(false, initMarket);

    // 取回預設值、母體大小與市場幣別（不在前端硬編碼，避免兩邊漂移）
    loadMeta(initMarket);

    // 先問「今日清單有沒有」，有就直接顯示（毫秒級），沒有則提示可補跑。
    // 這樣切到選股頁時不會一進去就卡 15 秒。
    SA.api('/api/picks?preview=1')
      .then(function (res) {
        renderSchedule(res);
        if (res.rows && res.rows.length) {
          state.rows = res.rows;
          state.lastStats = res.stats || {};
          renderResult({ rows: res.rows, stats: res.stats || {} });
          var badge = $('screenStatsBadge');
          badge.textContent = '今日清單';
          badge.className = 'badge high';
        }
      })
      .catch(function () { /* 沒有清單不是錯誤 */ });
  }

  /* ==================== 註冊路由 ==================== */
  /**
   * 進場：套用標籤 + 跑初始化。
   *
   * ── 為什麼 onScreen 現在吃 query ────────────────────────────
   * `#/screen?tab=vcp` 是 #/vcp 舊路由的轉址目標（規格 §12）。
   * 一定要在**第一次進場**就套用，不能只在「已經載入過」的後續切換
   * 才處理——舊書籤就是第一次進場。
   *
   * ── 為什麼 init() 之前先切標籤 ───────────────────────────────
   * init() 會依「今日清單有沒有」決定要不要顯示結果卡。若先 init
   * 再切標籤，VCP 標籤的使用者會經歷一次「結果卡閃現」。先切標籤
   * 至少讓可見的面板是對的；結果卡本身仍由 hidden 控制，不會閃。
   */
  SA.onRoute({
    onScreen: function (query) {
      bindScreenTabs();
      var want = (query && query.tab) || state.tab || 'results';
      /* silent：由路由進來的切換不要改寫 hash，否則一進站就把
         #/vcp 改寫成 #/screen 之後，dispatch 的 sig 去重會與這裡打架。 */
      setScreenTab(want, { silent: true });
      if (state.loaded) loadThermo();
      init();
      SA.setStatus(state.tab === 'tracker' ? '推介追蹤' : '選股', 'ok');
    },
    /*
     * #/vcp 的殘留入口。
     *
     * common.js 遇到 #/vcp 會立刻 location.replace 到 #/screen?tab=vcp，
     * 正常情況下不會走到這裡。留著它是為了「replace 被瀏覽器擋掉」
     * 這條極端路徑：那時 dispatch 會降級成 screen 再派發，內容仍可看。
     *
     * Q4 之後 'vcp' 不是標籤而是別名（候選結果 + 展開候選池），
     * setScreenTab 會自己收斂，這裡不必再判斷。
     */
    onVcp: function () {
      bindScreenTabs();
      setScreenTab('vcp', { silent: true });
      if (state.loaded) loadThermo();
      init();
    },
  });

  // 寬表提示要跟著視窗尺寸重算：1440 溢出、1800 不溢出、捲到底要不要收
  // 都取決於當下的容器寬度，寫死在渲染時算一次會在拉窗後失準。
  window.addEventListener('resize', function () { syncHScrollHint(); });
  (function bindHScrollWatcher() {
    var w = $('screenTableWrap');
    if (w) w.addEventListener('scroll', function () { syncHScrollHint(); });
  })();

  /* ==================== 三池策略精選（v1.1.0，純 ES5） ==================== */
  (function initThreePool() {
    var card = $('threePoolCard');
    if (!card || card.__tpBound) return;
    card.__tpBound = true;

    var tpState = { pool: 'trend', loading: false, seq: 0 };
    var poolBtns = card.querySelectorAll('.tp-pool-btn');
    var chkEarn = $('tpExcludeEarn');
    var chkSec = $('tpStrongSector');
    var runBtn = $('tpRunBtn');
    var statusEl = $('tpStatus');
    var wrapEl = $('tpTableWrap');
    var tbodyEl = $('tpTableBody');
    var descEl = $('tpDesc');

    var DESCS = {
      trend: '順應趨勢與 RRG 領先／改善版塊，尋找貼近買區的高賠率動能標的。',
      oversold: '捕捉優質股急跌後出現「放量長下影承接、縮量守底、資金底背離或相對抗跌」的右側低吸機會。',
      value: '篩選尚未充分計價、華爾街目標空間顯著且業績穩健的戴維斯雙擊候選。'
    };

    function setPool(p) {
      tpState.pool = p;
      for (var i = 0; i < poolBtns.length; i++) {
        var b = poolBtns[i];
        var active = b.getAttribute('data-pool') === p;
        if (active) b.classList.add('is-active');
        else b.classList.remove('is-active');
      }
      if (chkSec) chkSec.checked = (p === 'trend');
      if (descEl && DESCS[p]) descEl.textContent = DESCS[p];
    }

    for (var i = 0; i < poolBtns.length; i++) {
      (function (btn) {
        btn.addEventListener('click', function () {
          setPool(btn.getAttribute('data-pool') || 'trend');
        });
      })(poolBtns[i]);
    }

    function setStatus(text, isErr) {
      if (!statusEl) return;
      if (!text) { statusEl.hidden = true; return; }
      statusEl.hidden = false;
      statusEl.className = 'tp-status' + (isErr ? ' is-err' : '');
      statusEl.textContent = text;
    }

    function runThreePool(force) {
      if (tpState.loading) return;
      tpState.loading = true;
      var seq = ++tpState.seq;
      if (runBtn) { runBtn.disabled = true; runBtn.textContent = '掃描中…'; }
      setStatus('正在執行第 0 層全母體快篩與入圍股機構量價／預期差深度補全（約 10–15 秒）…', false);

      var qs = '/api/screen/three-pool?pool=' + encodeURIComponent(tpState.pool)
        + '&excludeEarnings=' + (chkEarn && chkEarn.checked ? '1' : '0')
        + '&strongSector=' + (chkSec && chkSec.checked ? '1' : '0')
        + (force ? '&refresh=1' : '');

      SA.api(qs).then(function (d) {
        if (seq !== tpState.seq) return;
        tpState.loading = false;
        if (runBtn) { runBtn.disabled = false; runBtn.textContent = '開始三池精選'; }
        renderThreePool(d);
      }).catch(function (err) {
        if (seq !== tpState.seq) return;
        tpState.loading = false;
        if (runBtn) { runBtn.disabled = false; runBtn.textContent = '開始三池精選'; }
        setStatus('三池精選失敗：' + (err && err.message ? err.message : '請稍後重試'), true);
      });
    }

    function renderThreePool(d) {
      if (!tbodyEl || !wrapEl) return;
      var rows = (d && Array.isArray(d.rows)) ? d.rows : [];
      var st = (d && d.stats) || {};
      var noteTxt = (st.notes && st.notes.length) ? st.notes.join(' · ') : '';
      var sec = st.elapsedMs ? (st.elapsedMs / 1000).toFixed(1) + 's' : '';
      setStatus('已完成：回傳 ' + rows.length + ' 檔'
        + (sec ? '（耗時 ' + sec + (d && d.cached ? ' · 快取' : '') + '）' : '')
        + (noteTxt ? ' — ' + noteTxt : ''), false);

      if (!rows.length) {
        wrapEl.hidden = false;
        tbodyEl.innerHTML = '<tr><td colspan="7" class="mt-empty">目前市況下此策略池暫無同時滿足全部嚴格條件之標的，可切換其他策略池或放寬「強勢版塊」開關。</td></tr>';
        return;
      }

      tbodyEl.innerHTML = rows.map(function (r) {
        var uq = r.upsideQuality || {};
        var sm = r.smartMoney || {};
        var cs = r.consensusSummary || {};
        var ea = r.earnings || null;

        var secTag = r.sectorEtf
          ? '<span class="tp-tag">' + esc(r.sectorEtf + (r.sectorQuadrantLabel ? ' ' + r.sectorQuadrantLabel : '')) + '</span>'
          : (r.sector ? '<span class="tp-tag">' + esc(r.sector) + '</span>' : '');

        var upBits = [];
        if (uq.techUpsidePct != null) upBits.push('技術 ' + (uq.techUpsidePct >= 0 ? '+' : '') + numFixed(uq.techUpsidePct, 1) + '%');
        if (uq.consensusUpsidePct != null) upBits.push('共識 ' + (uq.consensusUpsidePct >= 0 ? '+' : '') + numFixed(uq.consensusUpsidePct, 1) + '%');

        var qCls = uq.qualityCode === 'high_conviction' || uq.qualityCode === 'oversold_rebound' ? 'tp-q-good'
          : (uq.qualityCode === 'fake_upside' || uq.qualityCode === 'priced_in' ? 'tp-q-bad' : 'tp-q-mid');

        var smSub = [];
        if (sm.drawdown20Pct != null && sm.drawdown20Pct <= -5) smSub.push('20日回撤 ' + numFixed(sm.drawdown20Pct, 1) + '%');
        if (sm.rs5d != null) smSub.push('5日RS ' + (sm.rs5d >= 0 ? '+' : '') + numFixed(sm.rs5d, 1) + '%');
        if (sm.dropAttribution === 'beta_selloff') smSub.push('隨大勢錯殺');
        if (sm.dropAttribution === 'alpha_drop') smSub.push('⚠️ 個股獨跌');

        var eaTxt = ea && ea.tradingDaysUntil != null
          ? (ea.tradingDaysUntil <= 5 ? '<span class="tp-q-bad">財報 ' + ea.tradingDaysUntil + 'd</span>' : '財報 ' + ea.tradingDaysUntil + 'd')
          : '財報 —';
        var valBits = [eaTxt];
        if (cs.forwardPE != null) valBits.push('P/E ' + numFixed(cs.forwardPE, 1) + 'x');
        if (cs.quarters > 0) valBits.push('超預期 ' + cs.beatCount + '/' + cs.quarters);

        var zoneStr = (r.zoneLower != null && r.zoneUpper != null)
          ? numFixed(r.zoneLower, 2) + '–' + numFixed(r.zoneUpper, 2) : '—';
        var stopStr = r.zoneStop != null ? numFixed(r.zoneStop, 2) : '—';
        var rrStr = r.rrRatio != null ? numFixed(r.rrRatio, 2) + ':1' : '—';

        return '<tr>'
          + '<td><a class="tp-sym" href="#/detail/' + encodeURIComponent(r.symbol) + '">' + esc(r.symbol) + '</a>'
          + '<div class="tp-sub">' + esc(r.name || '') + ' ' + secTag + '</div></td>'
          + '<td class="ta-r"><b>' + esc(numFixed(r.price, 2)) + '</b><div class="tp-sub ' + clsOf(r.changePct) + '">' + esc(pctText(r.changePct)) + '</div></td>'
          + '<td><span class="tp-q ' + qCls + '">' + esc(uq.qualityLabel || '—') + '</span>'
          + '<div class="tp-sub">' + esc(upBits.join(' · ') || '—') + '</div>'
          + '<div class="tp-sub">' + esc(uq.oneLineReason || '') + '</div></td>'
          + '<td><div class="tp-sm-lbl">' + esc(sm.label || '—') + '</div>'
          + '<div class="tp-sub">' + esc(smSub.join(' · ')) + '</div></td>'
          + '<td class="ta-r"><div>' + esc(zoneStr) + '</div>'
          + '<div class="tp-sub">止蝕 ' + esc(stopStr) + ' · ' + esc(rrStr) + '</div></td>'
          + '<td><div class="tp-sub">' + valBits.join('<br>') + '</div></td>'
          + '<td><button class="btn btn-sm tp-watch-btn" type="button" data-sym="' + esc(r.symbol) + '"'
          + ' data-buy="' + esc(r.zoneUpper != null ? r.zoneUpper : '') + '"'
          + ' data-stop="' + esc(r.zoneStop != null ? r.zoneStop : '') + '"'
          + ' data-tgt="' + esc(r.zoneTarget != null ? r.zoneTarget : '') + '">🔔 追蹤</button></td>'
          + '</tr>';
      }).join('');
      wrapEl.hidden = false;

      var wBtns = tbodyEl.querySelectorAll('.tp-watch-btn');
      for (var k = 0; k < wBtns.length; k++) {
        (function (btn) {
          btn.addEventListener('click', function () {
            var sym = btn.getAttribute('data-sym');
            var buy = Number(btn.getAttribute('data-buy'));
            var stop = Number(btn.getAttribute('data-stop'));
            var tgt = Number(btn.getAttribute('data-tgt'));
            btn.disabled = true;
            btn.textContent = '加入中…';
            var alertObj = { enabled: true };
            if (isFinite(buy) && buy > 0) alertObj.buyBelow = buy;
            if (isFinite(stop) && stop > 0) alertObj.stopBelow = stop;
            if (isFinite(tgt) && tgt > 0) alertObj.takeAbove = tgt;
            SA.api('/api/watchlist', { method: 'POST', body: { symbol: sym } }).then(function () {
              return SA.api('/api/watchlist/' + encodeURIComponent(sym), { method: 'PATCH', body: { alert: alertObj } });
            }).then(function () {
              btn.textContent = '✓ 已追蹤';
            }).catch(function () {
              btn.disabled = false;
              btn.textContent = '🔔 追蹤';
            });
          });
        })(wBtns[k]);
      }
    }

    if (runBtn) {
      runBtn.addEventListener('click', function () { runThreePool(false); });
    }
  })();

  // 若 app.js 已在 screen.js 載入前先執行了 startRouter()（例如 readyState !== 'loading'），
  // 補觸發一次進場初始化，避免 SA.thermo 與 /api/market-thermometer 遺漏載入。
  if (document.readyState !== 'loading' && SA.currentRoute && typeof SA.currentRoute === 'function') {
    var curRoute = SA.currentRoute();
    if (curRoute && (curRoute.name === 'screen' || curRoute.name === 'vcp' || curRoute.name === 'tracker')
      && !state.loaded) {
      bindScreenTabs();
      setScreenTab(
        curRoute.name === 'vcp' ? 'vcp'
          : ((curRoute.query && curRoute.query.tab) || state.tab || 'results'),
        { silent: true }
      );
      init();
    }
  }
})();
