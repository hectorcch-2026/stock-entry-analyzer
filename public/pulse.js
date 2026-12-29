/* ===================================================
   上欄：市場脈動（常駐報價條）＋ 三欄工作台骨架的互動
   ===================================================

   這一支負責三件事，都屬於「全站共用、不屬於任何一頁」的層級：

     ① 上欄市場脈動：ES / NQ / YM / SOX / VIX 五個報價膠囊
     ② 左欄常駐觀察清單：接既有的 SA.watchlist，常駐顯示
     ③ 手機版左欄抽屜的開／關

   ── 為什麼要獨立一支，而不是塞進 app.js ─────────────────────
   app.js 已經 7000+ 行，背著個股分析、K 線、通知、回測等一堆職責。
   上欄與左欄的生命週期與路由完全無關（切頁不重繪），是本專案裡唯一
   「全站層級」的 UI。把它們混進 app.js 只會讓「哪一段是每頁都跑的」
   更難判斷。

   ── 為什麼資料源是 /api/pulse ───────────────────────────────
   五個數字而已，不需要整包 K 線。pulse 在後端複用 readDashboard
   的 10 分鐘快取，額外成本近乎為零（見 server.js 的說明）。

   ── 為什麼左欄不自己抓 /api/watchlist，而用 SA.watchlist ────
   watchlist.js 已經是清單的唯一前端真相來源，並且會在變動時發出
   watchlist:changed 事件。左欄自己再抓一次會出現「同一份清單、
   兩份狀態」的老問題（改了一邊、另一邊沒跟上）。這裡只訂閱事件。
   =================================================== */
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var esc = SA.esc;

  /* ============================================================
     ① 上欄市場脈動
     ============================================================ */

  var PULSE_INTERVAL_MS = 60 * 1000;   // 前端每分鐘重抓一次（後端另快取 30 秒）
  var pulseTimer = null;

  /** 漲跌方向 → class（紅漲綠跌，與全站一致） */
  function dirClass(pct) {
    if (pct === null || pct === undefined || !isFinite(pct)) return 'flat';
    if (pct > 0) return 'up';
    if (pct < 0) return 'down';
    return 'flat';
  }

  function fmtPrice(v) {
    if (v === null || v === undefined || !isFinite(v)) return '—';
    // 指數動輒五位數，用 toLocaleString 加千分位讓 27,385 一眼可讀
    return Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function fmtPct(v) {
    if (v === null || v === undefined || !isFinite(v)) return '缺';
    var s = (v > 0 ? '+' : '') + v.toFixed(2) + '%';
    return s;
  }

  function pulseItemHtml(it) {
    /*
     * 顯示名稱，而不是代碼（回饋 #25 附帶）。
     *
     * 使用者要的是「一眼知道這是哪個市場」。`ES`／`NQ`／`YM` 是
     * CME 期貨代碼，只有交易員認得；中文名「標普 500」「納斯達克 100」
     * 「道瓊工業」才回答得了一般使用者的問題。
     *
     * 代碼不丟掉，移到第二行當小字：需要核對的人（例如想確認
     * 這是期貨還是現貨）仍然找得到，而它不再佔據主要視覺。
     */
    var key = String(it.key || '');
    var label = String(it.label || it.key || '');
    /* 後端的 label 常帶尾綴（「ES 標普 500 期貨」「VIX 恐慌指數」），
       顯示時把開頭重複的代碼去掉，避免「ES  ES 標普 500」。 */
    var name = label.replace(/^[A-Z0-9^]+\s+/, '').trim() || label || key;

    if (!it.ok) {
      /*
       * 缺資料要說「缺」，不能留白。
       * 留白會被讀成「值為零」——在大盤報價條上，那等於說「這個指數是 0」。
       */
      return '<button type="button" class="pulse-item" disabled title="' + esc(it.reason || '無資料') + '">'
        + '<span class="pulse-nm">' + esc(name) + '</span>'
        + '<span class="pulse-miss">缺</span>'
        + '</button>';
    }
    var cls = dirClass(it.changePct);
    var arrow = cls === 'up' ? '▲' : (cls === 'down' ? '▼' : '');
    return '<button type="button" class="pulse-item" data-key="' + esc(key) + '" '
      + 'title="' + esc(label || key) + '：' + fmtPrice(it.price) + '（' + fmtPct(it.changePct) + '）">'
      + '<span class="pulse-nm">' + esc(name) + '</span>'
      + '<span class="pulse-px">' + fmtPrice(it.price) + '</span>'
      + '<span class="pulse-chg ' + cls + '">' + (arrow ? arrow + ' ' : '') + fmtPct(it.changePct) + '</span>'
      + '<span class="pulse-key">' + esc(key) + '</span>'
      + '</button>';
  }

  /**
   * 右欄：市場環境（共振分數拆解）。
   *
   * ── 為什麼右欄放這個，而不是留空 ─────────────────────────
   * 規格 §3.1 說主頁的右欄「留空，讓新聞區左右對稱居中」。但那是
   * **主頁**的設計；其餘模組的右欄要放「延伸資訊」。P0 階段還沒有
   * 任何模組提供延伸資訊，若就這樣留一個 hidden 的 300px 欄位，
   * 每一頁右邊都會空出一塊死白——使用者會以為版面壞了。
   *
   * 選擇用「共振分數拆解」填它的理由：
   *   ① 它**完全免費**：資料來自剛剛那一次 /api/pulse，
   *      不新增任何請求（pulse 的五檔評分本來就在回傳裡）。
   *   ② 它與上欄**互補而非重複**：上欄是「價格與漲跌」，
   *      這裡是「共振分數與評級」——同一份資料的兩個切面。
   *   ③ 它對每個人都有用，不是某一頁的專屬內容。
   *
   * ⚠ 不動 #daily-digest。它由 digest.js 產生、被 e2e-daily-digest.cjs
   *   以 id 鎖定；搬進右欄屬於 P1（主頁模組）的事，不該混進 P0。
   */
  function railEnvHtml(data) {
    var items = (data && data.items) || [];
    var scored = items.filter(function (it) { return it.ok && it.score !== null && it.score !== undefined; });
    var rows = scored.map(function (it) {
      return '<div class="rail-env-row">'
        + '<span class="rail-env-key">' + esc(it.key) + '</span>'
        + '<span class="rail-env-bar"><i style="width:' + (it.score * 10) + '%"></i></span>'
        + '<span class="rail-env-num">' + it.score + '/10</span>'
        + '</div>';
    }).join('');

    var head = '';
    if (data && data.avgScore !== null && data.avgScore !== undefined) {
      head = '<div class="rail-env-total">'
        + '<span class="rail-env-score">' + data.avgScore.toFixed(1) + '</span>'
        + '<span class="rail-env-unit">/10</span>'
        + (data.grade ? '<span class="rail-env-grade">' + esc(data.grade) + '</span>' : '')
        + '</div>';
    }
    return head + (rows || '<p class="re-body">本次取不到評分資料。</p>');
  }

  /*
   * 這些路由的右欄一律收起（與 styles.css 的路由收合規則一對一）。
   *
   * detail＝#/stock/SYMBOL 個股詳情：主體是 K 線，右欄只會把圖壓窄。
   * macro＝宏觀圖表：同上。
   *
   * 為什麼 CSS 已經 display:none 了還要改這裡：
   *   CSS 只管「畫不畫」，JS 若不收，rail.hidden 仍是 false、
   *   is-rail-right-on 仍留著，pulse 會繼續把資料寫進一個看不見的容器，
   *   而 grid 的軌道數由類別決定——兩邊不一致時，下一個改版面的人
   *   會以為右欄是「有內容但被藏起來」，從而重複排查。
   *   兩處必須同步，且以這裡為語意來源。
   */
  var HIDE_RIGHT_RAIL_ROUTES = { screen: true, tracker: true, rrg: true, home: true, detail: true, macro: true };
  var lastPulseData = null;

  /*
   * ── 現貨口徑的第二備援（D20261208-01）────────────────────────
   *
   * 為什麼需要第二層：`/api/pulse` 的 payload **兩個現貨線索都沒有**。
   *   1. 沒有 `dataDateSpot`（後端只把 `dataDate` 放進來，見 server.js
   *      的 `/api/pulse` 分支；`dataDateSpot` 目前只出現在
   *      `/api/confluence/ohlc`）。
   *   2. `items` 也只有 price/change，**沒有逐檔日期**，所以
   *      `maxNonFuturesDate(items)` 一定回 null。
   * 實測（線上 v1.0.75 與本分支皆同）：`pulse` 的 keys 只有
   * ok/generatedAt/items/avgScore/scoredCount/grade/dataDate。
   *
   * 所以在「後端補欄位」之前，前端退一步去問 `/api/index-confluence`
   * ——那份 payload 的 `assets[k].asOf` 有逐檔日期（VIX 12/07、
   * ES/NQ/YM 12/08），排除期指後取最大值就是現貨口徑。
   *
   * 成本：一個頁面最多一次。`home.js` / `digest.js` 本來就會抓同一支
   * （伺服器端命中快取約 16ms），車道 B 的 `SA.api` in-flight 去重
   * 上線後這兩次會合併成一次；在此之前也只是多一支便宜的快取請求，
   * 換掉的是「頁首與報價卡日期打架」這個每天都會看到的不一致。
   */
  var spotExtraIso = null;
  var spotExtraTried = false;

  /** 逐檔日期排除期指後取最新日（與 pulseDateBit 同一口徑） */
  function spotDateFromAssets(assets) {
    var best = null;
    for (var k in assets) {
      if (!Object.prototype.hasOwnProperty.call(assets, k)) continue;
      if (FUTURES.indexOf(String(k).toUpperCase()) >= 0) continue;
      var a = assets[k] || {};
      var day = a.asOf || a.date || null;
      if (day && (!best || String(day) > String(best))) best = String(day);
    }
    return best;
  }

  /** 只在「兩條路都拿不到現貨日期」時補一次，成功後就地重繪時間語意 */
  function ensureSpotExtra() {
    if (spotExtraTried || spotExtraIso) return;
    if (!window.SA || typeof SA.api !== 'function') return;
    spotExtraTried = true;
    SA.apiCached('/api/index-confluence').then(function (body) {
      var d = (body && body.data) ? body.data : body;
      var best = spotDateFromAssets((d && d.assets) || {});
      if (!best) return;
      spotExtraIso = best;
      /* renderPulse 是幂等的（重建 items、右欄、meta），直接重跑一次
         比另外寫一段「只換 meta」的程式碼更不容易走鐘。 */
      if (lastPulseData) renderPulse(lastPulseData);
    }).catch(function () {
      /* 拿不到就維持舊文案「資料至 M/D」——寧可少一個範圍詞，
         也不要出現「現貨至 —」。 */
    });
  }

  function getActiveRouteName() {
    var wb = $('workbench');
    if (wb && wb.getAttribute('data-route')) return wb.getAttribute('data-route');
    if (window.SA && typeof SA.currentRoute === 'function') return SA.currentRoute().name;
    return 'predict';
  }

  function syncRightRail() {
    var rail = $('railRight');
    var wb = $('workbench');
    if (rail) rail.hidden = true;
    if (wb) wb.classList.remove('is-rail-right-on');
  }

  function renderRailEnv(data) {
    lastPulseData = data || null;
    syncRightRail();
  }

  /* ── 現貨／期指日期口徑（D20261208-01）───────────────────────
   *
   * 期指（CME 的 ES/NQ/YM）交易時段比現貨長，盤後仍會產生「隔天」
   * 那根 K；現貨（VIX/SOX）要等收盤。所以「五檔取最新」的 dataDate
   * 常常比個股報價卡的現貨日快一天，兩個日期在同一畫面打架。
   *
   * 為什麼要在前端也做一次 fallback：
   *   後端 /api/pulse 的 dataDateSpot 是車道 A 的產物，而前端是車道 C
   *   的產物，兩端可能分開上線。任何一端先到時，另一端都必須畫得出
   *   正確日期；最壞情況退回舊文案，但**不能**印出「現貨至 —」。
   */
  var FUTURES = ['ES', 'NQ', 'YM'];

  /** '2026-12-07' → '12/7'（不補零，與個股報價卡 #qAsOf 一致） */
  function mdOf(iso) {
    var m = /^\d{4}-(\d{2})-(\d{2})/.exec(String(iso || ''));
    if (!m) return '';
    return Number(m[1]) + '/' + Number(m[2]);
  }

  /** 從 items（陣列）取非期指的最新資料日；取不到回 null */
  function maxNonFuturesDate(items) {
    var best = null;
    for (var i = 0; i < (items || []).length; i++) {
      var it = items[i];
      if (!it || !it.ok) continue;
      if (FUTURES.indexOf(String(it.key || '').toUpperCase()) >= 0) continue;
      var day = it.date || it.lastDate || (it.window && it.window[1]) || null;
      if (day && (!best || String(day) > String(best))) best = String(day);
    }
    return best;
  }

  /** 組出「行情 · 現貨至 M/D（期指 M/D）」這一段；沒有日期回 null */
  function pulseDateBit(data, items, extraSpot) {
    var allIso = (data && data.dataDate) ? String(data.dataDate) : null;
    var spotIso = (data && data.dataDateSpot)
      ? String(data.dataDateSpot)
      : (maxNonFuturesDate(items) || extraSpot || null);
    if (!allIso && !spotIso) return null;

    if (!spotIso) {
      // 後端與 items 都沒有現貨口徑 → 退回既有文案（不要硬掰）
      return '行情 · 資料至 ' + mdOf(allIso);
    }

    var text = '行情 · 現貨至 ' + mdOf(spotIso);
    var title = '';
    if (allIso && spotIso && allIso > spotIso) {
      text += '（期指 ' + mdOf(allIso) + '）';
      title = '頁首日期取五檔最新；現貨收盤 ' + mdOf(spotIso) + '、期指最新 ' + mdOf(allIso);
    } else {
      title = '現貨收盤 ' + mdOf(spotIso) + '（與個股報價卡同一口徑）';
    }
    return { html: '<span title="' + esc(title) + '">' + esc(text) + '</span>' };
  }

  /**
   * 上欄膠囊的顯示順序（D20261209 · 回饋 #2）
   *
   * ── 為什麼在「前端」重排，而不去改 lib/cross-market.js 的 ORDER ──
   * ORDER 那條陣列同時是**評分迭代與共振平均的計算順序**（cross-market.js
   * 內有 6 處迭代它）。為了版面去動它，等於把顯示偏好滲進計算語意，
   * 日後沒有人分得出「這個順序是算的還是看的」。
   * 所以後端不動，只在前端排顯示。
   *
   * ── 為什麼 VIX 要移出首位（使用者的原話：第一個不應該排 VIX）──
   * VIX 是**情緒濾網**，不是指數。它回答「現在該不該緊張」，
   * 而不是「哪個市場在漲」。放在第一格會被讀成「今天最重要的事」，
   * 但使用者開頁真正要先看的是四大指數的方向。
   * 移到最後，語意上變成「先看方向，再看情緒」。
   *
   * ── 為什麼四大指數按 ES→NQ→YM→SOX 排 ────────────────────
   * 這是市值／代表性的自然降序（標普最大、那斯達克次之、道瓊第三），
   * SOX 是產業指數放最後。原本後端的 ORDER 是 VIX/ES/NQ/YM/SOX，
   * 拿掉 VIX 之後剩下的剛好就是這個次序，不需要人工權重。
   */
  /*
   * ── 排序（回饋 #25）──────────────────────────────────────────
   * 使用者原話：「應該按市值大小排序，第一個不應該排 VIX」。
   *
   * 原本是固定順序 ES → NQ → YM → SOX → VIX，但實際 payload 的順序
   * 來自後端 ORDER = ['VIX','ES','NQ','YM','SOX']，VIX 排第一。
   * 於是「恐慌指數」站在最顯眼的位置 —— 它是**反向濾網**，
   * 不是「大盤怎麼樣」的答案。使用者一眼掃過去先看到 VIX，
   * 得到的第一印象是錯的。
   *
   * ── 為什麼不能用「點數 × 權重」當代理（我先試過，錯了）──────
   * 第一版用 price 乘一個係數，結果 YM（50,508 點）排到第一、
   * 把 ES（7,218 點）擠到第三。原因是道瓊是**價格加權**指數，
   * 點數天生比其他指數大一個量級，而點數與市值毫無關係。
   * 用點數排序 = 用「指數怎麼編的」排序，不是用「市場多大」排序。
   *
   * 所以直接用市值（美元，量級估算），與 cockpit.js 的 INDICES
   * 用同一組數字，兩處不會互相矛盾。
   *
   * VIX 永遠最後：它與其他四檔不是同一種東西（情緒而非規模），
   * 而且它的值是百分點，任何乘以點數的算法都會讓它亂跳。
   */
  var CAP_USD = {
    ES: 5.2e13,   // 標普 500（美股總市值代表）
    NQ: 2.6e13,   // 納斯達克 100
    YM: 1.6e13,   // 道瓊工業
    SOX: 2.8e12,  // 費城半導體
    VIX: -1,      // 反向情緒指標，永久墊底
  };

  function weightOf(it) {
    var key = String((it && it.key) || '').toUpperCase();
    var cap = CAP_USD[key];
    if (cap !== undefined) return cap;
    /* 未列名的指數（例如日後加入的亞洲股指）：用既定欄位，
       沒有就排在中段 —— 不猜、也不讓它壓過已知的四檔大盤。 */
    if (Number.isFinite(Number(it && it.capUsd))) return Number(it.capUsd);
    return 1e12;
  }

  function sortForDisplay(items) {
    return items.slice().sort(function (a, b) {
      var wa = weightOf(a);
      var wb = weightOf(b);
      if (wb !== wa) return wb - wa;
      /* 同分時退回鍵名，讓每次重繪的順序穩定（否則會左右跳動） */
      return String(a && a.key || '').localeCompare(String(b && b.key || ''));
    });
  }

  function renderPulse(data) {
    var inner = $('pulseInner');
    var bar = $('pulseBar');
    if (!inner || !bar) return;

    var items = sortForDisplay((data && data.items) || []);
    inner.innerHTML = items.map(pulseItemHtml).join('');
    var sumEl = $('pulseCollapsedSummary');
    if (sumEl) {
      sumEl.innerHTML = items.map(function (it) {
        var chg = (it.changePct != null && isFinite(it.changePct))
          ? '<span class="' + dirClass(it.changePct) + '">' + (it.changePct > 0 ? '+' : '') + it.changePct.toFixed(2) + '%</span>'
          : '';
        return '<span class="pcs-item"><b>' + esc(it.short || it.label || it.key || '') + '</b> ' + chg + '</span>';
      }).join('<span class="pcs-sep">·</span>');
    }
    bar.hidden = false;
    /* 亞洲股指與美股並行抓，不互相等待：
       /api/pulse 與 /api/quote 是兩條獨立的路徑，任一慢都不該擋住另一邊。
       失敗時 loadAsiaIndices 自己吞掉，這裡不需要 catch。 */
    loadAsiaIndices();
    if (window.SA && typeof SA.updateStickyHeights === 'function') {
      SA.updateStickyHeights();
    }

    /* 右欄同步（同一份資料，不額外請求） */
    renderRailEnv(data);

    var meta = $('pulseMeta');
    if (meta) {
      var bits = [];
      if (data && data.avgScore !== null && data.avgScore !== undefined) {
        bits.push('共振 ' + data.avgScore.toFixed(1) + '/10');
      }
      if (data && data.grade) bits.push(data.grade);
      /*
       * ── 三種時間語意之一：這裡講的是**行情**的資料日 ─────────
       *
       * 「行情 · 」前綴是為了和首頁的「新聞 · 3 小時前」、
       * 「AI · 生成於 08:12」區隔 —— 三者混用時，使用者會把
       * 「3 小時前的報導」讀成「3 小時前的報價」。
       *
       * ── 為什麼要加「現貨至」（D20261208-01）─────────────────
       * /api/pulse 的 dataDate 取五檔最新值，而期指（ES/NQ/YM）
       * 盤後仍在產生「隔天」那根，於是頁首寫「資料至 12/08」、
       * 同一畫面的個股報價卡寫「資料至 12/7」—— 兩個日期打架，
       * 使用者會誤以為美股現貨已收盤。
       *
       * 現在優先用現貨口徑（dataDateSpot，或自行從 items 排除
       * 期指取最大值），並在 title 註明期指最新日；期指與現貨同日
       * 時只寫「現貨至 12/7」，不製造多餘雜訊。
       * 兩端獨立部署時 dataDateSpot 可能還不存在 → 自動回退成舊的
       * 「資料至 M/D」，不會出現「現貨至 —」。
       */
      var dateBit = pulseDateBit(data, items, spotExtraIso);
      if (dateBit) bits.push(dateBit);
      meta.innerHTML = bits.map(function (b) {
        if (b && typeof b === 'object' && b.html) return b.html;
        return '<span>' + esc(b) + '</span>';
      }).join('');
      meta.hidden = bits.length === 0;
      /* dateBit 是物件＝真的拿到現貨口徑；是字串＝走了舊文案。
         後者才需要去補一次（見 ensureSpotExtra 的說明）。 */
      if (!dateBit || typeof dateBit !== 'object') ensureSpotExtra();
    }

    /* 點膠囊 → 直接導向主圖顯示對應現貨指數（主圖合一） */
    Array.prototype.forEach.call(inner.querySelectorAll('.pulse-item[data-key]'), function (btn) {
      btn.addEventListener('click', function () {
        var key = btn.getAttribute('data-key');
        if (window.SA && SA.homeKline && typeof SA.homeKline.selectKey === 'function') {
          SA.homeKline.selectKey(key);
        }
        document.dispatchEvent(new CustomEvent('pulse:select', { detail: { key: key } }));
      });
    });
  }

  function loadPulse() {
    if (!window.SA || !SA.api) return;
    SA.api('/api/pulse')
      .then(function (data) { renderPulse(data); })
      .catch(function () {
        /* 上欄取數失敗不該影響任何一頁。靜默即可——
           狀態燈（topbar-meta）會反映整體連線狀態。

           但右欄的「有內容」狀態必須撤回：上一次成功時加了
           .is-rail-right-on，若這次失敗而不清掉，使用者會看到一個
           300px 寬、標題寫著「延伸資訊」卻空無一物的欄位。
           那比沒有右欄更糟——它看起來像壞掉。 */
        lastPulseData = null;
        syncRightRail();
        if (window.SA && typeof SA.updateStickyHeights === 'function') {
          SA.updateStickyHeights();
        }
      });
  }

  /* ============================================================
     ①-b 脈動條收合（回饋 #31）
     ============================================================

     ── 為什麼要記住狀態 ────────────────────────────────────────
     使用者收合它是因為「我要專心看圖」。如果切一頁、重新整理就又
     彈開，他每次都得再收一次 —— 那就等於沒有這個鍵。
     存 localStorage，跨頁與重整整都沿用。

     ── 為什麼收合狀態放在 body 上 ──────────────────────────────
     .pulse-bar 自己的 class 也能做到同樣的顯示切換，但 --pulse-h
     是 common.js 從 #pulseBar 的**實際高度**量出來的。放 body 上
     還有一個好處：任何需要知道「現在有沒有收合」的地方
     （例如之後要調整 .rail 的 top）用一個選擇器就查得到。

     ── 為什麼要主動通知 updateStickyHeights ───────────────────
     ResizeObserver 會觀察 #pulseBar，改變高度通常會自己觸發。
     但 display:none 的子元素在切回的同一幀內高度可能還沒穩定，
     分頁列的 sticky top 會用舊值算一次，看起來像「卡在半路」。
     所以在切換後明確再量一次。 */
  var PULSE_COLLAPSE_KEY = 'sa.pulse.collapsed';

  function readCollapsed() {
    try {
      var v = window.localStorage.getItem(PULSE_COLLAPSE_KEY);
      // 預設收合為單行精簡條（32px），釋放首屏高度；使用者主動展開則記住 '0'
      if (v === null) return true;
      return v === '1';
    } catch (e) {
      return true;
    }
  }

  function writeCollapsed(on) {
    try {
      window.localStorage.setItem(PULSE_COLLAPSE_KEY, on ? '1' : '0');
    } catch (e) { /* 存不住只影響下次，不影響這次 */ }
  }

  function applyCollapsed(on) {
    document.body.classList.toggle('pulse-collapsed', !!on);
    var btn = $('pulseToggle');
    if (btn) {
      btn.setAttribute('aria-expanded', on ? 'false' : 'true');
      btn.title = on ? '展開市場脈動' : '收合市場脈動（可再點開）';
      btn.setAttribute('aria-label', on ? '展開市場脈動' : '收合市場脈動');
    }
    if (window.SA && typeof SA.updateStickyHeights === 'function') {
      SA.updateStickyHeights();
    }
  }

  function initPulseCollapse() {
    var btn = $('pulseToggle');
    if (!btn) return;
    applyCollapsed(readCollapsed());
    btn.addEventListener('click', function () {
      var next = !document.body.classList.contains('pulse-collapsed');
      applyCollapsed(next);
      writeCollapsed(next);
    });
  }

  function startPulse() {
    /* 收合狀態要在第一次載數之前就先套用：
       否則使用者上次收起來的脈動條會先以展開狀態閃一下再收，
       102px 的高度跳動比「一直展開」更刺眼。
       applyCollapsed 內部會處理「按鈕還不存在」的情況。 */
    initPulseCollapse();
    loadPulse();
    if (pulseTimer) clearInterval(pulseTimer);
    pulseTimer = setInterval(loadPulse, PULSE_INTERVAL_MS);
  }

  /* ============================================================
     ② 左欄常駐觀察清單
     ============================================================ */

  /*
   * 左欄的報價狀態。
   *
   * ── 為什麼報價與清單分開兩次載入（骨架先出、值後填）───────────
   *   /api/watchlist 是本機檔案（近乎零延遲），/api/quote 要打上游
   *   （每檔 2 個請求、冷啟動數百毫秒）。若等報價才一起畫，切頁時
   *   左欄會空數百毫秒；先畫骨架再填值，使用者立刻看到清單。
   *
   * ── 為什麼 key 用大寫 ────────────────────────────────────────
   *   代碼在 watchlist 裡可能大小寫不一（aapl / AAPL）。報價回來是
   *   上游正規化後的形式（AAPL），用大寫對照最不容易漏接。
   */
  var railQuotes = {};      // { AAPL: { price, changePct, spark, ... } }
  var railQuoteTimer = null;
  var RAIL_QUOTE_INTERVAL_MS = 60 * 1000;

  /** 20 點 sparkline → SVG path。30×16px，紅漲綠跌。 */
  function sparkPath(points) {
    if (!points || points.length < 2) return '';
    var vals = points.map(function (v) { return Number(v); }).filter(function (v) { return isFinite(v); });
    if (vals.length < 2) return '';
    var w = 46;
    var h = 16;
    var min = Math.min.apply(null, vals);
    var max = Math.max.apply(null, vals);
    var span = max - min || 1;
    var step = w / (vals.length - 1);
    var d = '';
    for (var i = 0; i < vals.length; i += 1) {
      var x = (i * step).toFixed(2);
      var y = (h - ((vals[i] - min) / span) * h).toFixed(2);
      d += (i ? ' L' : 'M') + x + ' ' + y;
    }
    return d;
  }

  function sparkSvg(q) {
    var d = q && q.spark ? sparkPath(q.spark) : '';
    if (!d) return '';
    var cls = dirClass(q.changePct);
    return '<svg class="rail-spark ' + cls + '" width="46" height="16" viewBox="0 0 46 16" '
      + 'preserveAspectRatio="none" aria-hidden="true"><path d="' + d + '" fill="none" '
      + 'stroke="currentColor" stroke-width="1.25" stroke-linejoin="round" stroke-linecap="round"/></svg>';
  }

  function fmtRailPrice(v) {
    if (v === null || v === undefined || !isFinite(v)) return '—';
    var n = Number(v);
    /* 港股／高價股小數位不同：4 位數以上用小數兩位，低價股多給一位 */
    var digits = n >= 100 ? 2 : (n >= 1 ? 2 : 4);
    return n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  }

  function checkAlertHit(it, price) {
    if (!it || !it.alert || it.alert.enabled === false || !isFinite(price) || price <= 0) return null;
    var al = it.alert;
    if (al.stopBelow > 0 && price <= al.stopBelow) return '停損警戒 ≤ ' + al.stopBelow;
    if (al.buyBelow > 0 && price <= al.buyBelow) return '低吸目標 ≤ ' + al.buyBelow;
    if (al.takeAbove > 0 && price >= al.takeAbove) return '停利目標 ≥ ' + al.takeAbove;
    return null;
  }

  function railItemHtml(it) {
    var sym = it.symbol || '';
    var name = it.name || '';
    var q = railQuotes[String(sym).toUpperCase()] || null;
    var cls = q ? dirClass(q.changePct) : 'flat';
    var chg = (q && q.changePct !== null && q.changePct !== undefined && isFinite(q.changePct))
      ? '<span class="rail-item-chg ' + cls + '">' + (q.changePct > 0 ? '+' : '') + q.changePct.toFixed(2) + '%</span>'
      : '<span class="rail-item-chg flat">—</span>';
    var price = q
      ? '<span class="rail-item-px">' + fmtRailPrice(q.price) + '</span>'
      : '<span class="rail-item-px is-loading">…</span>';

    var subTags = [];
    if (it.position && it.position.shares > 0 && it.position.avgCost > 0 && q && isFinite(q.price)) {
      var pnlPct = ((q.price - it.position.avgCost) / it.position.avgCost) * 100;
      subTags.push('<span class="rail-pnl ' + (pnlPct >= 0 ? 'up' : 'down') + '">持倉 '
        + (pnlPct >= 0 ? '+' : '') + pnlPct.toFixed(1) + '%</span>');
    }
    var hitMsg = q && isFinite(q.price) ? checkAlertHit(it, q.price) : null;
    var alertDot = hitMsg
      ? '<span class="rail-alert-dot" title="到價觸發：' + esc(hitMsg) + '" aria-label="到價提醒觸發">●</span>'
      : '';

    return '<li><a class="rail-item' + (hitMsg ? ' is-alert-hit' : '') + '" href="#/detail/' + encodeURIComponent(sym) + '" data-symbol="' + esc(sym) + '">'
      + '<span class="rail-item-main">'
      + '<span class="rail-item-sym">' + esc(sym) + alertDot + '</span>'
      + (subTags.length ? subTags.join('') : (name ? '<span class="rail-item-name">' + esc(name) + '</span>' : ''))
      + '</span>'
      + '<span class="rail-item-quote">' + price + chg + '</span>'
      + sparkSvg(q)
      + '</a></li>';
  }

  function renderRail(items) {
    var list = $('railWtList');
    var empty = $('railWtEmpty');
    var count = $('railWtCount');
    if (!list || !empty) return;

    var arr = items || [];
    if (count) count.textContent = arr.length ? String(arr.length) : '—';

    if (!arr.length) {
      list.hidden = true;
      list.innerHTML = '';
      empty.hidden = false;
      return;
    }
    empty.hidden = true;
    list.innerHTML = arr.map(railItemHtml).join('');
    list.hidden = false;
  }

  function refreshRail() {
    if (window.SA && SA.watchlist && typeof SA.watchlist.items === 'function') {
      var items = SA.watchlist.items() || [];
      renderRail(items);
      loadRailQuotes(items);
    }
  }

  /**
   * 批次抓觀察清單報價（/api/quote）。
   *
   * 為什麼不逐檔打：10–20 檔逐檔打是 10–20 個連線；
   * /api/quote 一次多檔並行，且後端有 60 秒快取。
   * 為什麼失敗只吞掉不報錯：左欄是輔助資訊，抓不到報價時
   * 清單本身仍在（骨架先出了），顯示「—」即可，不必跳錯誤訊息。
   */
  function loadRailQuotes(items) {
    if (!window.SA || !SA.api) return;
    var syms = (items || []).map(function (x) { return String(x.symbol || '').trim(); })
      .filter(Boolean);
    if (!syms.length) { railQuotes = {}; return; }
    SA.api('/api/quote?symbols=' + encodeURIComponent(syms.join(',')))
      .then(function (data) {
        if (!data || !data.quotes) return;
        var map = {};
        data.quotes.forEach(function (q) { map[String(q.symbol || '').toUpperCase()] = q; });
        railQuotes = map;
        renderRail(items);
      })
      .catch(function () { /* 靜默：左欄報價抓不到不該干擾使用者 */ });
  }

  /**
   * 亞洲股指（回饋 #25：「還需要添加其他股指（台股、韓股、日股等）
   * 而且要用中文顯示」＋ #30「應該有更多股指數據顯示，並以滾動條顯示」）。
   *
   * ── 為什麼這四檔不是由 /api/pulse 提供 ────────────────────
   * /api/pulse 的資產清單是 lib/cross-market.js 的 ORDER，那五檔
   * （VIX/ES/NQ/YM/SOX）是「美股共振」模型的輸入，硬塞亞洲股進去
   * 會改變 avgScore 的語意（共振分數是美股指標的加權，不是全球）。
   * 所以亞洲股指走 /api/quote —— 與觀察清單同一條路徑、同一份快取，
   * 而且 /api/quote 已經驗證支援 ^TWII / ^KS11 / ^N225 / ^HSI。
   *
   * ── 為什麼放在同一條脈動條而不是第二條 ────────────────────
   * 使用者要的是「一眼看到亞洲現在怎麼樣」，兩條條會吃掉兩倍高度。
   * 同一條、可橫向捲動，順序上美股在前（本模型的基準）亞洲在後。
   *
   * ── 抓不到怎麼辦 ─────────────────────────────────────────
   * 亞洲盤與美股盤不同步，任一檔抓不到都不該讓整條消失。
   * 失敗的那一檔顯示「缺」（與 VIX 缺資料同一個契約：不留白，
   * 留白會被讀成 0），絕不補 0。
   */
  var ASIA_INDICES = [
    { sym: '^TWII', name: '台灣加權', capUsd: 2.4e12 },
    { sym: '^KS11', name: '韓國綜合', capUsd: 2.1e12 },
    { sym: '^N225', name: '日經 225', capUsd: 4.5e12 },
    { sym: '^HSI', name: '恒生指數', capUsd: 3.8e12 },
  ];

  function asiaItemHtml(def, q) {
    var ok = q && q.ok !== false && Number.isFinite(Number(q.price));
    if (!ok) {
      return '<button type="button" class="pulse-item is-asia" disabled '
        + 'title="' + esc(def.name + '（' + def.sym + '）暫時取不到報價') + '">'
        + '<span class="pulse-nm">' + esc(def.name) + '</span>'
        + '<span class="pulse-miss">缺</span>'
        + '</button>';
    }
    var cls = dirClass(q.changePct);
    var arrow = cls === 'up' ? '▲' : (cls === 'down' ? '▼' : '');
    /* 先把 title 組好再 esc —— 全部塞進一行運算式時括號層級很難數，
       而且出錯的症狀是「整支檔案語法錯誤」，不是「tooltip 少一個字」。 */
    var tip = def.name + '（' + def.sym + '）：' + fmtPrice(q.price)
      + '（' + fmtPct(q.changePct) + '）';
    return '<button type="button" class="pulse-item is-asia" data-key="' + esc(def.sym) + '" '
      + 'data-asia="1" title="' + esc(tip) + '">'
      + '<span class="pulse-nm">' + esc(def.name) + '</span>'
      + '<span class="pulse-px">' + fmtPrice(q.price) + '</span>'
      + '<span class="pulse-chg ' + cls + '">' + (arrow ? arrow + ' ' : '') + fmtPct(q.changePct) + '</span>'
      + '</button>';
  }

  function loadAsiaIndices() {
    if (!window.SA || !SA.api) return;
    var syms = ASIA_INDICES.map(function (x) { return x.sym; });
    SA.api('/api/quote?symbols=' + encodeURIComponent(syms.join(',')))
      .then(function (data) {
        var map = {};
        ((data && data.quotes) || []).forEach(function (q) {
          map[String(q.symbol || '').toUpperCase()] = q;
        });
        var html = ASIA_INDICES.map(function (d) {
          return asiaItemHtml(d, map[d.sym.toUpperCase()]);
        }).join('');
        var box = $('pulseAsia');
        if (box) {
          box.innerHTML = html;
          /* 分隔線：讓「美股共振」與「亞洲股指」在視覺上分得開，
             否則使用者會以為美亞混在同一組分數裡。 */
          box.hidden = false;
        }
        bindAsiaClicks();
        if (window.SA && typeof SA.updateStickyHeights === 'function') {
          SA.updateStickyHeights();
        }
      })
      .catch(function () { /* 靜默：亞洲股指抓不到不該讓整條脈動消失 */ });
  }

  function bindAsiaClicks() {
    var box = $('pulseAsia');
    if (!box) return;
    Array.prototype.forEach.call(box.querySelectorAll('.pulse-item[data-asia]'), function (btn) {
      btn.addEventListener('click', function () {
        var sym = btn.getAttribute('data-key');
        if (sym) SA.navigate('#/detail/' + encodeURIComponent(sym));
      });
    });
  }

  function startRailQuotes() {
    if (railQuoteTimer) clearInterval(railQuoteTimer);
    railQuoteTimer = setInterval(refreshRail, RAIL_QUOTE_INTERVAL_MS);
  }

  /* ============================================================
     ③ 手機版左欄抽屜
     ============================================================ */

  var MOBILE_BP = 820;

  function isMobile() { return window.innerWidth <= MOBILE_BP; }

  var releaseDrawerTrap = null;

  function setDrawer(open) {
    var rail = $('railLeft');
    var backdrop = $('railBackdrop');
    var toggle = $('railToggle');
    var wasOpen = !!(rail && rail.classList.contains('is-open'));
    if (rail) rail.classList.toggle('is-open', open);
    if (backdrop) {
      backdrop.hidden = !open;
      backdrop.classList.toggle('is-shown', open);
    }
    if (toggle) toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open && !wasOpen && rail && window.SA && typeof SA.trapFocus === 'function') {
      if (releaseDrawerTrap) releaseDrawerTrap();
      releaseDrawerTrap = SA.trapFocus(rail, closeDrawer);
    } else if (!open && wasOpen && releaseDrawerTrap) {
      var rel = releaseDrawerTrap;
      releaseDrawerTrap = null;
      rel(isMobile() ? toggle : null);
    }
  }

  function closeDrawer() { setDrawer(false); }

  var RAIL_COLLAPSE_KEY = 'sa.rail.collapsed';
  function applyRailCollapsed(on) {
    document.body.classList.toggle('rail-left-collapsed', !!on);
    var t = $('railToggle');
    if (t && !isMobile()) t.setAttribute('aria-expanded', on ? 'false' : 'true');
    if (window.SA && typeof SA.drawChart === 'function') {
      requestAnimationFrame(function () { SA.drawChart(); });
    }
  }

  function bindDrawer() {
    var toggle = $('railToggle');
    var backdrop = $('railBackdrop');
    var closeBtn = $('railClose');
    try {
      if (window.localStorage.getItem(RAIL_COLLAPSE_KEY) === '1') applyRailCollapsed(true);
    } catch (e) {}
    if (toggle) {
      toggle.addEventListener('click', function () {
        if (!isMobile()) {
          var next = !document.body.classList.contains('rail-left-collapsed');
          applyRailCollapsed(next);
          try { window.localStorage.setItem(RAIL_COLLAPSE_KEY, next ? '1' : '0'); } catch (e) {}
          return;
        }
        var rail = $('railLeft');
        setDrawer(!(rail && rail.classList.contains('is-open')));
      });
    }
    /* 抽屜內的 ✕。
       為什麼需要它、而不是只靠點遮罩：手機上遮罩只剩左右兩側各約 45px
       （300px 抽屜佔掉 390 螢幕的大部分），誤觸機率極高；而且使用者
       「想把這個面板關掉」的第一直覺就是找右上角的叉。 */
    if (closeBtn) closeBtn.addEventListener('click', closeDrawer);
    if (backdrop) backdrop.addEventListener('click', closeDrawer);
    /* Esc 關閉抽屜（與放大 overlay 的手勢一致） */
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') closeDrawer();
    });
    /* 放大視窗超過斷點時，把抽屜狀態歸零——
       否則桌機上會留著一個 transform:none 的 fixed 左欄。 */
    window.addEventListener('resize', function () {
      if (!isMobile()) setDrawer(false);
    });
    /* 點左欄任一列／「管理觀察清單 →」後自動收起抽屜
       （否則 300px 的抽屜會蓋住剛切過去的內容）。

       ── 為什麼要涵蓋 .rail-add ──────────────────────────────
       它是抽屜 footer 的「管理觀察清單 →」（href="#/watch"）。
       只處理 .rail-item 的話，手機上點它會：路由切到 #/watch、
       但抽屜與遮罩還開著，使用者看到的是「抽屜裡的舊內容壓在
       管理頁上」，得再點一次 ✕ 才看得到剛切過去的頁面。 */
    var rail = $('railLeft');
    if (rail) {
      rail.addEventListener('click', function (e) {
        if (!isMobile() || !e.target || !e.target.closest) return;
        if (e.target.closest('.rail-item') || e.target.closest('.rail-add')) closeDrawer();
      });
    }
  }

  /* ============================================================
     啟動
     ============================================================ */

  function init() {
    bindDrawer();
    refreshRail();
    startPulse();
    startRailQuotes();

    /*
     * ── 為什麼要在這裡主動觸發一次 watchlist 載入 ──────────────
     * watchlist.js 只在 #/watch 路由的 init() 裡呼叫 load()。
     * 但左欄是**全站常駐**的——使用者停在首頁、從沒去過觀察清單頁時，
     * SA.watchlist.items() 還是空的，左欄就會一直是「清單空」。
     *
     * 解法不是讓左欄自己去打 /api/watchlist（那會變成「同一份清單、
     * 兩份狀態」的老問題），而是請唯一的真相來源去載：reload() 載完
     * 會發 watchlist:changed，下面那個監聽器自然就把左欄畫好了。
     * 也就是說，左欄與 watchlist.js 之間仍然只有事件這一個耦合點。
     */
    if (window.SA && SA.watchlist && typeof SA.watchlist.reload === 'function') {
      SA.watchlist.reload();
    }

    /* 清單在別處（推介頁加入／觀察頁刪除）變動時，左欄跟著更新。
       這是左欄與 watchlist.js 之間唯一的耦合點——
       它只認事件，不認對方怎麼實作。 */
    document.addEventListener('watchlist:changed', function () {
      refreshRail();
    });
  }

  /* 對外：供測試與其他模組手動觸發 */
  SA.pulse = {
    load: loadPulse,
    render: renderPulse,
    refreshRail: refreshRail,
    loadRailQuotes: loadRailQuotes,
    syncRightRail: syncRightRail,
    sparkPath: sparkPath,
    railItemHtml: railItemHtml,
    isMobile: isMobile,
    setDrawer: setDrawer,
    closeDrawer: closeDrawer,
    get railQuotes() { return railQuotes; },
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
