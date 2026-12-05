/* ===================================================
   版塊熱力圖 Treemap（前端）
   ===================================================
   資料流：
     /api/rrg/treemap → { view.units[], groups[], periods[], legend[], scale{} } → 這裡只負責畫。

   設計原則：
     1. 佈局演算法在後端（lib/treemap.js）已驗證過（面積比精確、無重疊），
        前端只重算「螢幕座標」——因為容器寬高只有瀏覽器知道。
        面積權值 areaValue 由後端給定，前端不得自行改動比例。
     2. 四個週期的數值都在同一份回應裡（leaf.returns / unit.returns），
        切換週期是**純本地重繪**，不重新請求。
        這讓「快速連點日→週→月→年」零延遲，也不會有競態。
     3. 顏色語義：0 級 = 無資料（灰），1 級 = 平盤，2..5 = 由淺到深。
        平盤與無資料必須分開，否則使用者無法分辨「沒漲沒跌」與「抓不到資料」。
     4. 紅漲綠跌（華人市場慣例），與本專案其他檢視一致。

   ── 2026-11：可視單位改為「版塊 → 主營業務子領域」 ──────────
   需求：「以子領域作為熱力圖的可視單位，在視覺上明確區分各子領域」，
   並要能「點選版塊後展開、收合及層級切換」。

   關鍵設計：**畫什麼由 view.units 決定，不由 groups 決定。**
     · level='sub'    → units 是子領域（預設）
     · level='sector' → units 是版塊（總覽）
     · expand=XLK     → units 只剩 XLK 的子領域
   這一幀該畫哪些格子全部由後端算好，前端只負責把 units 鋪滿容器。
   好處是「切層級 / 展開 / 收合」全部變成**換一個陣列重畫**，
   不會出現前端自己分組時的浮點誤差與排序不一致。

   子領域的視覺區分靠三件事（缺一不可，實測只用一種會分不出來）：
     1. 同版塊共用色系（色相相同），不同版塊色相不同 → 一眼看出家族
     2. 同版塊內依 index 調整明度（familyTint）→ 鄰居不同深淺
     3. 每個子領域有標題帶（HEAD_SUB）→ 有名字才叫「明確區分」
   =================================================== */
(function (global) {
  'use strict';

  var SA = global.SA;

  /* 顏色：漲紅跌綠。深淺由 level 決定（見 levelColor） */
  var UP_BASE = [217, 43, 43];     /* #d92b2b */
  var DOWN_BASE = [15, 157, 88];   /* #0f9d58 */
  var FLAT_BG = '#eef1f5';
  var NODATA_BG = '#d7dce4';
  var BORDER = '#ffffff';
  var TEXT_DARK = '#101828';
  var TEXT_LIGHT = '#ffffff';

  /*
   * 最深的兩級改用固定深色，不用內插。
   *
   * ── 為什麼要換掉內插 ─────────────────────────────────────
   * 舊做法是「白色 → 基色」線性內插，最深一級就是基色本身。
   * 綠色基色 #0f9d58 的相對亮度 0.249：對白字只有 3.51、
   * 對深字 5.06 —— 於是 textColorFor 一律選深字，畫面上就是
   * 「深綠底配黑字」，飽和綠上的黑字非常糊。
   *
   * ── 為什麼要多一級，不能只改最深色 ───────────────────────
   * 若只把最深色加深到 #0B7A45（白字 5.41），再用原公式退一級，
   * 會得到 #0E8A4E，白字對比只有 4.41 —— 差 0.09 就是不過 AA。
   * 所以倒數第二級也要指定，取 #0C8449：白字 4.76，
   * 且亮度 0.171 仍高於最深色 0.144，深淺次序沒有顛倒。
   *
   * 紅色的最深色一併下調（#d92b2b → #C62A2A），原因同上：
   * 否則紅色的倒數第二級也會落在 4.5 以下。
   *
   * 實測對比值（相對白字）：
   *   綠 #0C8449 → 4.76　綠 #0B7A45 → 5.41
   *   紅 #D32F2F → 4.98　紅 #C62A2A → 5.58
   * tests/rrg-treemap-color-unit.cjs 會把這四個值重新算一遍，
   * 任何人改色改到 < 4.5 都會直接亮紅。
   */
  var DOWN_DEEP2 = '#0C8449';
  var DOWN_DEEP = '#0B7A45';
  var UP_DEEP2 = '#D32F2F';
  var UP_DEEP = '#C62A2A';

  var state = {
    data: null,
    period: 'm1',
    loading: false,
    seq: 0,
    error: null,
    /* 佈局結果（每次重繪時算好，供懸停命中測試） */
    layout: null,
    hover: null,       /* 目前懸停的 leaf symbol */
    hoverGroup: null,
    /* 每個週期的分級門檻與級數，由 API 的 legend 提供 */
    scales: {},
    levels: 5,
    /* 層級狀態。level 由後端回傳的 view.level 決定，
       expanded 是本端記錄的「已展開哪個版塊」（null = 未展開）。
       為什麼 expanded 由前端記而不是只信後端：
       使用者點一下就要看到結果，不能等一次往返；
       前端先用本地狀態重畫，再把結果與後端回應對齊。 */
    level: 'sub',
    expanded: null,
    /* 從 units 反查：symbol → unit，供 tooltip 顯示「所屬子領域」 */
    unitBySymbol: {},
    /* 行動端／觸控第一次點擊鎖定的預覽標的 */
    tappedSymbol: null,
  };

  function $(id) { return document.getElementById(id); }

  var el = {};

  function cacheEl() {
    el.wrap = $('rrgTmWrap');
    el.canvas = $('rrgTmCanvas');
    el.tip = $('rrgTmTip');
    el.empty = $('rrgTmEmpty');
    el.meta = $('rrgTmMeta');
    el.legend = $('rrgTmLegend');
    el.periods = $('rrgTmPeriods');
    el.levels = $('rrgTmLevels');
    el.detail = $('rrgTmDetail');
  }

  /* ---------------- 顏色 ---------------- */

  /**
   * 依級別取色。
   *
   * level 1..5 由淺到深；強度用 (level-1)/(LEVELS-1) 線性內插到基色。
   * 為什麼最低一級不是全白：純白會與卡片背景融為一體，
   * 使用者看不出那一格存在。用 18% 起跳，既有顏色又可辨識。
   */
  function levelColor(level, sign) {
    if (level <= 0) return NODATA_BG;          // 無資料
    if (sign === 0) return FLAT_BG;            // 平盤
    var maxLv = state.levels || 5;
    /* 最深兩級直接用固定深色（見上方常數註解）：這兩級要配白字才達 AA，
       而從基色線性退一級會得到 4.41 的白字對比，剛好不過。 */
    if (level >= maxLv) return sign > 0 ? UP_DEEP : DOWN_DEEP;
    if (level >= maxLv - 1) return sign > 0 ? UP_DEEP2 : DOWN_DEEP2;
    var t = maxLv > 1 ? (level - 1) / (maxLv - 1) : 1;
    var base = sign > 0 ? UP_BASE : DOWN_BASE;
    var minA = 0.18;                            // 最淺也帶 18% 基色
    var a = minA + (1 - minA) * t;
    /* 在白色與基色之間內插，得到「同色系、不同深淺」 */
    var r = Math.round(255 + (base[0] - 255) * a);
    var g = Math.round(255 + (base[1] - 255) * a);
    var b = Math.round(255 + (base[2] - 255) * a);
    return 'rgb(' + r + ',' + g + ',' + b + ')';
  }

  /** 將 CSS 色字串（#hex / rgb / hsl）解析為 [r, g, b]（0..255） */
  function parseCssRgb(css) {
    var s = String(css || '').trim();
    var mHex = /^#([0-9a-f]{6})$/i.exec(s);
    if (mHex) {
      var n = parseInt(mHex[1], 16);
      return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
    }
    var mRgb = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i.exec(s);
    if (mRgb) {
      return [Number(mRgb[1]), Number(mRgb[2]), Number(mRgb[3])];
    }
    var mHsl = /^hsla?\(\s*([\d.]+)\s*,\s*([\d.]+)%\s*,\s*([\d.]+)%/i.exec(s);
    if (mHsl) {
      var h = ((Number(mHsl[1]) % 360) + 360) % 360 / 360;
      var sat = Math.max(0, Math.min(1, Number(mHsl[2]) / 100));
      var lig = Math.max(0, Math.min(1, Number(mHsl[3]) / 100));
      if (sat === 0) {
        var g = Math.round(lig * 255);
        return [g, g, g];
      }
      var q = lig < 0.5 ? lig * (1 + sat) : lig + sat - lig * sat;
      var p = 2 * lig - q;
      function hue2rgb(t) {
        if (t < 0) t += 1;
        if (t > 1) t -= 1;
        if (t < 1 / 6) return p + (q - p) * 6 * t;
        if (t < 1 / 2) return q;
        if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
        return p;
      }
      return [
        Math.round(hue2rgb(h + 1 / 3) * 255),
        Math.round(hue2rgb(h) * 255),
        Math.round(hue2rgb(h - 1 / 3) * 255),
      ];
    }
    return null;
  }

  function relLuminance(rgb) {
    function ch(v) {
      var c = Math.max(0, Math.min(255, v)) / 255;
      return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    }
    return 0.2126 * ch(rgb[0]) + 0.7152 * ch(rgb[1]) + 0.0722 * ch(rgb[2]);
  }

  /**
   * 依背景色計算 WCAG 相對亮度並選出對比度 >= 4.5:1 的前景色（#101828 或 #ffffff）。
   * 同時相容舊呼叫 textColorFor(level, sign)。
   */
  function textColorFor(bgCssOrLevel, sign) {
    if (typeof bgCssOrLevel === 'number') {
      if (bgCssOrLevel <= 0 || sign === 0) return TEXT_DARK;
      /* 最深兩級固定白字。不依賴亮度公式的判斷：那四個色雖然目前
         都會被判成白字，但公式是「算出來的結論」，改色的人不會知道
         自己把某一級推到了 4.5 以下。固定下來，再由單測守住對比。 */
      var mx = state.levels || 5;
      if (bgCssOrLevel >= mx - 1) return TEXT_LIGHT;
      return textColorFor(levelColor(bgCssOrLevel, sign));
    }
    var rgb = parseCssRgb(bgCssOrLevel);
    if (!rgb) return TEXT_LIGHT;
    var L = relLuminance(rgb);
    var lDark = 0.00865; /* relLuminance([16, 24, 40]) for #101828 */
    var cDark = (L + 0.05) / (lDark + 0.05);
    var cLight = 1.05 / (L + 0.05);
    return cDark >= cLight ? TEXT_DARK : TEXT_LIGHT;
  }

  /**
   * 版塊色系 → 子領域明度。
   *
   * 目的：讓「同版塊的多個子領域」看起來是同一家族，但相鄰格子深淺不同。
   * 做法：把版塊 HEX 轉 HSL，固定色相與飽和度，只把亮度在
   *   [L-14%, L+10%] 之間依 index 展開（夾在 22%–78% 以免過黑或過白）。
   * 為什麼不一開始就用不同色相：11 個版塊各 5–8 個子領域 = 60 多個
   *   互不相近的顏色，人眼無法分辨，而且會與「紅漲綠跌」的語義打架。
   *   同色系不同明度則不會干擾漲跌判讀 —— 明度只表達「這是同版塊的第幾個子領域」。
   */
  function hexToHsl(hex) {
    var m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ''));
    if (!m) return null;
    var n = parseInt(m[1], 16);
    var r = ((n >> 16) & 255) / 255;
    var g = ((n >> 8) & 255) / 255;
    var b = (n & 255) / 255;
    var max = Math.max(r, g, b);
    var min = Math.min(r, g, b);
    var l = (max + min) / 2;
    var h = 0;
    var s = 0;
    if (max !== min) {
      var d = max - min;
      s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
      if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
      else if (max === g) h = ((b - r) / d + 2) / 6;
      else h = ((r - g) / d + 4) / 6;
    }
    return { h: h * 360, s: s * 100, l: l * 100 };
  }

  function hslCss(h, s, l) {
    return 'hsl(' + Math.round(h) + ',' + Math.round(s) + '%,' + Math.round(l) + '%)';
  }

  /** 子領域的識別色（標題帶用）。同版塊同色相，index 決定明度 */
  function familyTint(unit) {
    if (!unit) return '#64748b';
    if (!unit.parentKey) return unit.color || '#64748b';
    var hsl = hexToHsl(unit.color || '#64748b');
    if (!hsl) return unit.color || '#64748b';
    var n = Math.max(1, unit.colorCount || 1);
    var i = unit.colorIdx || 0;
    /* index 0 最淺、最後一個最深；單一子領域就維持原色 */
    var t = n > 1 ? i / (n - 1) : 0.5;
    var l = hsl.l + 10 - 24 * t;
    if (l < 22) l = 22;
    if (l > 78) l = 78;
    return hslCss(hsl.h, Math.min(100, hsl.s + 4), l);
  }

  /** 取某節點在目前週期的漲跌幅 */
  function pctOf(node) {
    if (!node) return null;
    if (node.returns && typeof node.returns[state.period] === 'number') {
      return node.returns[state.period];
    }
    /* 回退：舊格式或只有單一週期時 */
    if (typeof node.returnPct === 'number') return node.returnPct;
    return null;
  }

  /** 依漲跌幅算級別（前端也要算，因為切換週期是本地重繪） */
  function levelOf(pct) {
    if (pct == null || !isFinite(pct)) return 0;
    var sc = state.scales[state.period];
    if (!sc || !(sc > 0)) return 1;
    var t = Math.min(1, Math.sqrt(Math.min(Math.abs(pct) / sc, 1)));
    return Math.max(1, Math.min(state.levels, Math.ceil(t * state.levels)));
  }

  /* ---------------- 佈局（前端重算螢幕座標） ---------------- */

  /**
   * squarified 佈局。與 lib/treemap.js 同一演算法，
   * 但這裡算的是「像素座標」，權值直接沿用後端給的 areaValue。
   *
   * 為什麼要重複實作：容器寬高只有瀏覽器知道（後端回 1140×560 之類的假設
   * 會在手機上爆掉）。面積**比例**由後端決定，座標由前端決定，職責分明。
   */
  function squarify(items, x, y, w, h) {
    var out = [];
    var list = [];
    for (var i = 0; i < items.length; i++) {
      if (isFinite(items[i].value) && items[i].value > 0) list.push(items[i]);
    }
    list.sort(function (a, b) { return b.value - a.value; });
    if (!list.length || !(w > 0) || !(h > 0)) return out;

    var total = 0;
    for (var t = 0; t < list.length; t++) total += list[t].value;
    if (!(total > 0)) return out;

    var scale = (w * h) / total;
    var rem = [];
    for (var r = 0; r < list.length; r++) {
      rem.push({ item: list[r], area: list[r].value * scale });
    }

    var rx = x, ry = y, rw = w, rh = h;
    var idx = 0;

    while (idx < rem.length) {
      if (!(rw > 0) || !(rh > 0)) {
        for (var z = idx; z < rem.length; z++) {
          out.push({ item: rem[z].item, x: rx, y: ry, w: 0, h: 0 });
        }
        break;
      }

      var horizontal = rw >= rh;
      var span = horizontal ? rw : rh;

      var rowArea = 0, end = idx, bestWorst = Infinity;
      while (end < rem.length) {
        var nextArea = rowArea + rem[end].area;
        var worst = worstRatio(rem, idx, end, nextArea, span);
        if (rowArea > 0 && worst > bestWorst) break;
        rowArea = nextArea;
        bestWorst = worst;
        end++;
      }
      if (end === idx) { rowArea = rem[idx].area; end = idx + 1; }

      var thick = rowArea / span;
      var offset = 0;
      for (var k = idx; k < end; k++) {
        var a = rem[k].area;
        var frac = rowArea > 0 ? a / rowArea : 1;
        if (horizontal) {
          var segW = span * frac;
          out.push({ item: rem[k].item, x: rx + offset, y: ry, w: segW, h: Math.min(thick, rh) });
          offset += segW;
        } else {
          var segH = span * frac;
          out.push({ item: rem[k].item, x: rx, y: ry + offset, w: Math.min(thick, rw), h: segH });
          offset += segH;
        }
      }

      if (horizontal) { ry += thick; rh -= thick; }
      else { rx += thick; rw -= thick; }
      idx = end;
    }
    return out;
  }

  function worstRatio(rem, from, to, sumArea, span) {
    if (!(sumArea > 0) || !(span > 0)) return Infinity;
    var maxA = 0, minA = Infinity;
    for (var k = from; k <= to && k < rem.length; k++) {
      var a = rem[k].area;
      if (a > maxA) maxA = a;
      if (a < minA) minA = a;
    }
    if (!(minA > 0) || !isFinite(minA)) minA = sumArea;
    var s2 = span * span;
    var a1 = (s2 * maxA) / (sumArea * sumArea);
    var a2 = (sumArea * sumArea) / (s2 * minA);
    return Math.max(a1, a2);
  }

  /* ---------------- 繪製 ---------------- */

  function setupCanvas(cv, cssW, cssH) {
    var dpr = Math.min(global.devicePixelRatio || 1, 2);
    cv.width = Math.round(cssW * dpr);
    cv.height = Math.round(cssH * dpr);
    cv.style.width = cssW + 'px';
    cv.style.height = cssH + 'px';
    var ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { ctx: ctx, w: cssW, h: cssH };
  }

  /** 量測文字寬度（用離屏 canvas 快取，避免每次 fillText 都量） */
  var measureCtx = null;
  function textWidth(txt, font) {
    if (!measureCtx) measureCtx = document.createElement('canvas').getContext('2d');
    measureCtx.font = font;
    return measureCtx.measureText(txt).width;
  }

  /**
   * 觸控優先的裝置（手機、平板）。
   *
   * 為什麼不用「寬度 < 768」判斷：iPad 橫放有 1024px 寬卻同樣沒有 hover，
   * 而帶觸控螢幕的筆電既有 hover 也有 coarse 指標。用 pointer 媒體特性
   * 問「有沒有精確指標」比問寬度更貼近真正的差別：能不能 hover。
   */
  function hasCoarsePointer() {
    try {
      return !!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
    } catch (e) {
      return false;
    }
  }

  /** 依可用寬度截斷文字並加省略號 */
  function fitText(txt, maxW, font) {
    if (!txt) return '';
    if (textWidth(txt, font) <= maxW) return txt;
    var lo = 0, hi = txt.length;
    while (lo < hi) {
      var mid = Math.ceil((lo + hi) / 2);
      if (textWidth(txt.slice(0, mid) + '…', font) <= maxW) lo = mid;
      else hi = mid - 1;
    }
    return lo > 0 ? txt.slice(0, lo) + '…' : '';
  }

  /**
   * 取出這一幀要畫的單位。
   *
   * 為什麼要有這個函式而不是直接讀 d.view.units：
   *   舊版 API（沒有 view 欄位）仍可能被快取的 Service Worker 回放，
   *   那時 d.view 是 undefined。若直接讀就整個圖空白 —— 而使用者
   *   只會看到「載入完成但什麼都沒有」，這比報錯更難診斷。
   *   這裡退回「版塊即單位」的行為，讓舊回應也能畫出可用的圖。
   */
  function units() {
    var d = state.data;
    if (!d) return [];
    if (d.view && d.view.units && d.view.units.length) return d.view.units;
    /* 退路：把每個版塊當成一個單位（舊格式的行為） */
    if (!d.groups) return [];
    var out = [];
    for (var i = 0; i < d.groups.length; i++) {
      var g = d.groups[i];
      out.push({
        key: g.key, label: g.label, short: g.short, color: g.color,
        colorIdx: 0, colorCount: 1,
        parentKey: null, parentLabel: null, parentShort: null, parentColor: null,
        leaves: g.leaves, leavesCount: g.leaves.length,
        marketCap: g.marketCap, returnPct: g.returnPct, returns: g.returns,
        areaValue: g.areaValue, sharePct: g.sharePct, sectorSharePct: 100,
      });
    }
    return out;
  }

  /** 這一幀的層級是否為子領域（決定標題帶要顯示什麼） */
  function isSubLevel() {
    var d = state.data;
    if (d && d.view && d.view.level) return d.view.level === 'sub';
    return false;
  }

  /**
   * 主繪製。
   *
   * 版面策略（2026-11 起為兩層）：
   *   - 外層：可視單位（子領域，或版塊）
   *   - 內層：個股（面積 = 個股市值）
   *   - 單位上方留標題帶（子領域 14px / 版塊 15px），不佔用個股面積
   *   - 只有在格子足夠大時才畫標籤，其餘靠 tooltip
   */
  function draw() {
    if (!el.canvas || !el.wrap) return;
    var d = state.data;
    var rect = el.wrap.getBoundingClientRect();
    var cssW = Math.max(240, Math.floor(rect.width));
    /* 高度：桌面固定 520，窄螢幕依寬度縮放（正方形感）但至少 380 */
    var cssH = cssW < 560 ? Math.max(380, Math.round(cssW * 1.15)) : 520;

    var c = setupCanvas(el.canvas, cssW, cssH);
    var ctx = c.ctx, W = c.w, H = c.h;

    ctx.clearRect(0, 0, W, H);

    var list = units();
    if (!d || !list.length) {
      state.layout = null;
      return;
    }

    var PAD = 2;        // 單位之間的白邊
    var sub = isSubLevel();
    /* 加大標題帶高度與點擊熱區（sub: 20px / sector: 22px），方便手指與滑鼠展開 */
    var HEAD = sub ? 20 : 22;

    /* 1) 排單位 */
    var outerItems = [];
    for (var i = 0; i < list.length; i++) {
      outerItems.push({ value: list[i].areaValue, unit: list[i] });
    }
    var outer = squarify(outerItems, 0, 0, W, H);
    var layout = [];

    /* 2) 逐單位畫 */
    for (var o = 0; o < outer.length; o++) {
      var rectO = outer[o];
      var u = rectO.item.unit;

      /* 單位底色（深一點的灰，讓白邊更清楚） */
      ctx.fillStyle = sub ? '#eef1f6' : '#f3f5f8';
      ctx.fillRect(rectO.x, rectO.y, rectO.w, rectO.h);

      var up = pctOf(u);
      var uPctTxt = up == null ? '—' : SA.pct(up, 1);
      /* 標題文字：
           子領域 → 顯示子領域中文名（需求要求「明確區分各子領域」）
           版塊   → 顯示版塊簡稱
         兩者都在後面帶漲跌幅，讓標題帶本身就有資訊量。 */
      var uLabel = sub ? (u.label || u.key) : (u.short || u.key);
      var titleFont = 'bold 11px -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';
      var titleTxt = uLabel + '  ' + uPctTxt;

      if (rectO.w > 34 && rectO.h > HEAD) {
        /* 子領域的標題帶用「所屬版塊色系的明度變化」當底色，
           並依 WCAG 相對亮度自動選用深字或白字（確保對比度 >= 4.5:1）。 */
        var headBg = sub ? familyTint(u) : 'rgba(16,24,40,0.72)';
        var headTc = sub ? textColorFor(headBg) : TEXT_LIGHT;
        var hasExpand = !!expandTargetOf(u) && rectO.w > 56;

        ctx.fillStyle = headBg;
        ctx.fillRect(rectO.x, rectO.y, rectO.w, HEAD);

        ctx.save();
        ctx.beginPath();
        ctx.rect(rectO.x, rectO.y, rectO.w, HEAD);
        ctx.clip();
        ctx.font = titleFont;
        ctx.textBaseline = 'middle';
        ctx.textAlign = 'left';
        ctx.fillStyle = headTc;
        ctx.fillText(fitText(titleTxt, rectO.w - (hasExpand ? 22 : 8), titleFont), rectO.x + 4, rectO.y + HEAD / 2 + 0.5);

        /* 展開指示：清楚提示可點擊展開該版塊 */
        if (hasExpand) {
          ctx.font = titleFont;
          ctx.textAlign = 'right';
          ctx.fillStyle = headTc === TEXT_DARK ? 'rgba(16,24,40,0.82)' : 'rgba(255,255,255,0.92)';
          ctx.fillText('⇱', rectO.x + rectO.w - 5, rectO.y + HEAD / 2 + 0.5);
        }
        ctx.restore();
      }

      /* 內層：個股 */
      var ix = rectO.x + PAD;
      var iy = rectO.y + (rectO.h > HEAD ? HEAD : 0);
      var iw = Math.max(0, rectO.w - PAD * 2);
      var ih = Math.max(0, rectO.h - (rectO.h > HEAD ? HEAD : 0) - PAD);

      var leafItems = [];
      for (var j = 0; j < u.leaves.length; j++) {
        leafItems.push({ value: u.leaves[j].areaValue, leaf: u.leaves[j] });
      }
      var inner = squarify(leafItems, ix, iy, iw, ih);

      var leafRects = [];
      for (var k = 0; k < inner.length; k++) {
        var rO = inner[k];
        var leaf = rO.item.leaf;
        var pct = pctOf(leaf);
        var lv = levelOf(pct);
        var sign = pct == null ? 0 : (pct > 0 ? 1 : (pct < 0 ? -1 : 0));

        /* 格子本體。內縮 0.5px 留白邊，讓相鄰同色格子可分辨 */
        var x0 = rO.x + 0.5, y0 = rO.y + 0.5;
        var w0 = Math.max(0, rO.w - 1), h0 = Math.max(0, rO.h - 1);
        ctx.fillStyle = levelColor(lv, sign);
        ctx.fillRect(x0, y0, w0, h0);

        /* 懸停高亮：加白色內描邊 */
        if (state.hover && leaf.symbol === state.hover) {
          ctx.strokeStyle = 'rgba(255,255,255,0.95)';
          ctx.lineWidth = 2;
          ctx.strokeRect(x0 + 1, y0 + 1, Math.max(0, w0 - 2), Math.max(0, h0 - 2));
          ctx.strokeStyle = 'rgba(16,24,40,0.35)';
          ctx.lineWidth = 1;
          ctx.strokeRect(x0 + 0.5, y0 + 0.5, Math.max(0, w0 - 1), Math.max(0, h0 - 1));
        }

        /* 標籤：格子夠大才畫。門檻用「能不能放下一行代碼」判斷。 */
        if (w0 > 26 && h0 > 16) {
          ctx.save();
          ctx.beginPath();
          ctx.rect(x0, y0, w0, h0);
          ctx.clip();

          var tc = textColorFor(lv, sign);
          var tickFont = 'bold 11px -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';
          var pctFont = '10px -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';
          var pctFontSm = '9px -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';
          var coarse = hasCoarsePointer();
          var cx = x0 + w0 / 2;
          var cy = y0 + h0 / 2;

          var showTicker = w0 >= textWidth(leaf.ticker, tickFont) + 8;
          var pctTxt = pct == null ? '—' : SA.pct(pct, 1);
          var showPct = h0 >= 30 && w0 >= textWidth(pctTxt, pctFont) + 6;

          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillStyle = tc;

          if (showTicker && showPct) {
            ctx.font = tickFont;
            ctx.fillText(leaf.ticker, cx, cy - 7);
            ctx.font = pctFont;
            ctx.fillText(pctTxt, cx, cy + 7);
          } else if (showTicker) {
            ctx.font = tickFont;
            ctx.fillText(leaf.ticker, cx, cy);
          } else if (coarse) {
            /*
             * 代碼放不下時的「孤兒百分比」。
             *
             * 桌面：不畫。沒有主體的「+2.3%」只會讓人問「這是哪一檔」，
             *       而且它會擠掉相鄰格子；桌面有 hover，tooltip 講得更清楚。
             * 觸控（pointer: coarse）：沒有 hover 就沒有 tooltip，
             *       這裡不畫等於整格空白，所以退而求其次給 9px 百分比。
             */
            ctx.font = pctFontSm;
            ctx.fillText(pctTxt, cx, cy);
          }
          ctx.restore();
        }

        leafRects.push({
          x: x0, y: y0, w: w0, h: h0,
          leaf: leaf, unit: u, group: u, pct: pct, level: lv, sign: sign,
        });
      }

      layout.push({
        x: rectO.x, y: rectO.y, w: rectO.w, h: rectO.h,
        /* 標題帶矩形：只有真的畫了標題帶才記錄，否則點擊會命中
           一塊看不見的區域，行為變得不可預期。 */
        head: (rectO.w > 34 && rectO.h > HEAD)
          ? { x: rectO.x, y: rectO.y, w: rectO.w, h: HEAD }
          : null,
        /* unit 是這一幀的格子單位；group 保留給舊程式碼（tooltip 用 g.label）。
           兩者指向同一個物件，避免「一樣的東西兩個名字」時內容不一致。 */
        unit: u, group: u, leaves: leafRects,
      });
    }

    state.layout = layout;

    /* 3) 邊框：整張圖外框，避免邊緣看起來像被裁掉 */
    ctx.strokeStyle = 'rgba(16,24,40,0.12)';
    ctx.lineWidth = 1;
    ctx.strokeRect(0.5, 0.5, W - 1, H - 1);
  }

  /* ---------------- 懸停 ---------------- */

  /** 命中測試：由內層往外找（葉節點優先） */
  function hitTest(px, py) {
    var L = state.layout;
    if (!L) return null;
    for (var i = 0; i < L.length; i++) {
      var grp = L[i];
      for (var j = 0; j < grp.leaves.length; j++) {
        var r = grp.leaves[j];
        if (px >= r.x && px <= r.x + r.w && py >= r.y && py <= r.y + r.h) return r;
      }
    }
    return null;
  }

  /**
   * 標題帶命中測試。
   *
   * 為什麼要獨立一個函式：標題帶在 `draw()` 裡是「畫在單位頂端的一條」，
   * 而 `leaves` 只記錄個股格子。若不另外記錄標題帶的矩形，
   * 點擊就無法區分「點在標題上（要展開）」與「點在個股上（要跳轉）」，
   * 而兩者的行為完全相反 —— 搞錯會讓使用者一點就被帶離頁面。
   */
  function headTest(px, py) {
    var L = state.layout;
    if (!L) return null;
    for (var i = 0; i < L.length; i++) {
      var grp = L[i];
      if (!grp.head) continue;
      var h = grp.head;
      if (px >= h.x && px <= h.x + h.w && py >= h.y && py <= h.y + h.h) return grp;
    }
    return null;
  }

  /**
   * 某個單位「按下標題帶」時該展開哪個版塊。
   *
   * 兩層的答案不一樣，這正是原本寫死 `unit.parentKey` 會壞掉的地方：
   *   子領域層 → 它的父版塊（parentKey）
   *   版塊層   → 它自己（parentKey 是 null；版塊就是頂層）
   *
   * 若只取 parentKey，版塊層的標題帶就永遠展不開 —— 點下去落到
   * 個股命中測試，若剛好壓到某檔股票的格子，使用者還被帶去詳情頁。
   * 因此這裡回傳「要展開的版塊代碼」，呼叫端只負責判斷 null。
   */
  function expandTargetOf(unit) {
    if (!unit) return null;
    if (unit.parentKey) return unit.parentKey;
    /* 版塊層的單位 key 就是版塊代碼（如 XLK）。子領域層若缺 parentKey，
       代表分類資料不完整，此時不提供展開，而不是亂猜一個。 */
    return isSubLevel() ? null : (unit.key || null);
  }

  /* 給 e2e 用的唯讀探針（見 tests/treemap-unit.cjs E29：
     標題帶與個股的命中區必須互斥，且導覽行為不能被吃掉）。 */
  function probeHead(px, py) {
    var g = headTest(px, py);
    if (!g) return null;
    return { unit: g.unit ? g.unit.key : null, expand: expandTargetOf(g.unit) };
  }

  function showTip(hit, clientX, clientY) {
    if (!el.tip) return;
    if (!hit) { el.tip.hidden = true; return; }

    var u = hit.unit;
    var leaf = hit.leaf;
    var d = state.data;
    var periodFull = d && d.periodFull ? d.periodFull : state.period;
    /* 用目前選定週期的全名（如「1 個月」），語意比「m1」清楚 */
    var pLabel = periodFull;
    if (d && d.periods) {
      for (var i = 0; i < d.periods.length; i++) {
        if (d.periods[i].key === state.period) { pLabel = d.periods[i].full; break; }
      }
    }

    var pct = hit.pct;
    var pctCls = pct == null ? 'none' : (pct > 0 ? 'up' : (pct < 0 ? 'down' : 'flat'));
    var pctTxt = pct == null ? '無資料' : SA.pct(pct, 2);

    /* 市值格式化：兆用 T，十億用 B */
    function fmtCap(v) {
      if (v == null || !isFinite(v) || v <= 0) return '—';
      if (v >= 1e12) return (v / 1e12).toFixed(2) + ' T';
      if (v >= 1e9) return (v / 1e9).toFixed(1) + ' B';
      return (v / 1e6).toFixed(0) + ' M';
    }

    /* 子領域那一段只在「這一幀是子領域層」時顯示。
       版塊層時 u.label 就是版塊本身，再顯示一次會變成兩行同樣的字。 */
    var subLine = '';
    if (u.parentKey && u.label) {
      subLine = '<div class="rrg-tm-tip-sub">' +
        '<i style="background:' + familyTint(u) + '"></i>' +
        '<span class="rrg-tm-tip-sub-name">' + SA.esc(u.label) + '</span>' +
        '<span class="rrg-tm-tip-sub-n">' + (u.leavesCount || 0) + ' 檔</span>' +
        '</div>';
    }

    el.tip.innerHTML =
      '<div class="rrg-tm-tip-head">' +
        '<span class="rrg-tm-tip-tick">' + SA.esc(leaf.ticker) + '</span>' +
        '<span class="rrg-tm-tip-name">' + SA.esc(leaf.name || '') + '</span>' +
      '</div>' +
      '<div class="rrg-tm-tip-sec">' +
        '<i style="background:' + (u.parentColor || u.color || '#64748b') + '"></i>' +
        SA.esc(u.parentLabel || u.label || u.key) +
      '</div>' +
      subLine +
      '<dl class="rrg-tm-tip-list">' +
        '<div><dt>' + SA.esc(pLabel) + ' 漲跌</dt>' +
          '<dd class="rrg-tm-tip-pct ' + pctCls + '">' + pctTxt + '</dd></div>' +
        '<div><dt>市值</dt><dd>' + fmtCap(leaf.marketCap) + '</dd></div>' +
        '<div><dt>佔全體</dt><dd>' + (leaf.sharePct != null ? leaf.sharePct.toFixed(2) + '%' : '—') + '</dd></div>' +
        '<div><dt>版塊內</dt><dd>' + (leaf.sectorSharePct != null ? leaf.sectorSharePct.toFixed(1) + '%' : '—') + '</dd></div>' +
        '<div><dt>基金權重</dt><dd>' + (leaf.weight != null ? leaf.weight.toFixed(2) + '%' : '—') + '</dd></div>' +
      '</dl>' +
      '<div class="rrg-tm-tip-foot">點擊前往 AI 分析' +
        (u.parentKey ? ' · 點標題帶展開該版塊' : '') + '</div>';

    el.tip.hidden = false;

    /* 定位：預設在游標右下，靠邊時翻到另一側。
       以視窗為硬約束（容器的 overflow 不該決定 tooltip 能否被看見）。 */
    var tw = el.tip.offsetWidth;
    var th = el.tip.offsetHeight;
    var gap = 14;
    var vw = document.documentElement.clientWidth;
    var vh = document.documentElement.clientHeight;

    var left = clientX + gap;
    if (left + tw > vw - 8) left = clientX - tw - gap;
    if (left < 8) left = 8;

    var top = clientY + gap;
    if (top + th > vh - 8) top = clientY - th - gap;
    if (top < 8) top = 8;

    el.tip.style.left = Math.round(left) + 'px';
    el.tip.style.top = Math.round(top) + 'px';
  }

  /* ---------------- 圖例 ---------------- */

  /**
   * 圖例：顏色 ↔ 漲跌幅。
   *
   * 需求要求「說明顏色所對應的升跌幅度」。
   * 兩側各五級（跌深→跌淺 | 平 | 漲淺→漲深），並標出門檻值。
   * 門檻來自 API 的 legend[period].steps，不寫死，
   * 確保圖例與實際著色永不一致的問題不會發生。
   */
  function renderLegend() {
    if (!el.legend) return;
    var d = state.data;
    if (!d || !d.legend) { el.legend.innerHTML = ''; return; }

    var found = null;
    for (var i = 0; i < d.legend.length; i++) {
      if (d.legend[i].key === state.period) { found = d.legend[i]; break; }
    }
    if (!found) { el.legend.innerHTML = ''; return; }

    var sc = found.thresholdPct;
    var lv = state.levels;
    var steps = found.steps || [];

    /* 由跌到漲排列：-5,-4,-3,-2,-1, 平, +1..+5 */
    var cells = [];

    // 跌（深→淺，即 level 5→1，負向）
    for (var m = lv; m >= 1; m--) {
      cells.push({ level: m, sign: -1 });
    }
    cells.push({ level: 1, sign: 0, flat: true });
    for (var p = 1; p <= lv; p++) {
      cells.push({ level: p, sign: 1 });
    }

    var html = '';
    html += '<div class="rrg-tm-leg-head">' +
      '<span class="rrg-tm-leg-title">' + SA.esc(found.full || found.label) + ' 漲跌幅</span>' +
      '<span class="rrg-tm-leg-range">滿色 ±' + sc + '%</span>' +
      '</div>';
    html += '<div class="rrg-tm-leg-bar">';
    for (var c = 0; c < cells.length; c++) {
      var cell = cells[c];
      var bg = cell.flat ? FLAT_BG : levelColor(cell.level, cell.sign);
      var title;
      if (cell.flat) {
        title = '0%';
      } else {
        /* 對應的區間：level n 涵蓋 (n-1)/lv 到 n/lv 的閾值比例（平方後才是百分比） */
        var lo = sc * Math.pow((cell.level - 1) / lv, 2);
        var hi = cell.level === lv ? sc : sc * Math.pow(cell.level / lv, 2);
        title = (cell.sign > 0 ? '+' : '−') + lo.toFixed(2) + '% ~ ' +
          (cell.sign > 0 ? '+' : '−') + hi.toFixed(2) + '%';
      }
      html += '<i style="background:' + bg + '" title="' + SA.esc(title) + '"></i>';
    }
    html += '</div>';
    html += '<div class="rrg-tm-leg-foot">' +
      '<span>−' + sc + '% 以下</span>' +
      '<span>0%</span>' +
      '<span>+' + sc + '% 以上</span>' +
      '</div>';

    /* 無資料色（只有真的存在無資料節點時才說明，避免圖例塞滿少見情況） */
    var hasNoData = false;
    if (d.groups) {
      for (var gi = 0; gi < d.groups.length && !hasNoData; gi++) {
        for (var li = 0; li < d.groups[gi].leaves.length; li++) {
          if (d.groups[gi].leaves[li].noData) { hasNoData = true; break; }
        }
      }
    }
    if (hasNoData) {
      html += '<div class="rrg-tm-leg-nodata">' +
        '<i style="background:' + NODATA_BG + '"></i>無資料（該週期缺價格）</div>';
    }

    el.legend.innerHTML = html;
  }

  /* ---------------- 週期按鈕 ---------------- */

  function renderPeriods() {
    if (!el.periods) return;
    var d = state.data;
    var list = (d && d.periods) || [
      { key: 'd1', label: '日', full: '1 日' },
      { key: 'w1', label: '週', full: '1 週' },
      { key: 'm1', label: '月', full: '1 個月' },
      { key: 'y1', label: '年', full: '1 年' },
    ];

    var html = '';
    for (var i = 0; i < list.length; i++) {
      var p = list[i];
      var on = p.key === state.period;
      html += '<button type="button" class="rrg-tm-pbtn' + (on ? ' on' : '') + '"' +
        ' data-period="' + SA.esc(p.key) + '"' +
        ' aria-pressed="' + (on ? 'true' : 'false') + '"' +
        ' title="' + SA.esc(p.full) + '">' + SA.esc(p.label) + '</button>';
    }
    el.periods.innerHTML = html;
  }

  /**
   * 主營業務子領域明細表。
   *
   * 需求：「展開時顯示該版塊下的主營業務細分與對應數據。」
   * Treemap 的面積能表達「誰大」，但讀不出精確數字，也讀不出
   * 「有幾個子領域」。這張表補上那兩件事。
   *
   * ── 顯示時機（2026-11 修訂）──────────────────────────
   *   原本只在子領域層顯示，版塊層整張表隱藏。這是錯的：
   *   版塊層時圖上只有 11 個大格子，而版塊層的 title band
   *   其 parentKey 是 null（版塊就是頂層，沒有父層可展開），
   *   於是使用者在版塊層找不到任何「進入子領域」的入口 ——
   *   層級切換變成單向的，切過去只能靠上方按鈕猜怎麼回來。
   *
   *   現在改成「表格永遠鏡射當前這一幀的可視單位」：
   *     子領域層 → 列出子領域（展開到它所屬的版塊）
   *     版塊層   → 列出 11 個版塊（展開即下鑽到該版塊的子領域）
   *   表格因此是兩個層級之間的固定橋樑，而不是子領域層的附屬品。
   */
  function renderDetail() {
    if (!el.detail) return;
    var d = state.data;

    if (!d) {
      el.detail.innerHTML = '';
      el.detail.hidden = true;
      return;
    }

    var list = units();
    if (!list.length) {
      el.detail.innerHTML = '';
      el.detail.hidden = true;
      return;
    }

    var sub = isSubLevel();

    /* 依面積（市值）降冪 —— 與圖上的視覺大小一致，
       否則表格第一列不是最大的格子，使用者會以為資料錯亂。 */
    var sorted = list.slice().sort(function (a, b) {
      return (b.areaValue || 0) - (a.areaValue || 0);
    });

    var showParent = sub && !state.expanded;   // 展開時全部同版塊，不必再標

    var rows = '';
    for (var i = 0; i < sorted.length; i++) {
      var u = sorted[i];
      var pct = pctOf(u);
      var cls = pct == null ? 'none' : (pct > 0 ? 'up' : (pct < 0 ? 'down' : 'flat'));
      var pctTxt = pct == null ? '—' : SA.pct(pct, 2);

      /* 這一列要展開哪個版塊？
         子領域層 → 它所屬的父版塊；版塊層 → 它自己。
         少了這個分支，版塊層的「展開」會送出 data-sector=""，
         後端回 400 BAD_EXPAND，使用者看到的是一顆按了沒反應的按鈕。 */
      var expandKey = sub ? (u.parentKey || '') : (u.key || '');

      rows += '<tr class="rrg-tm-drow" data-sector="' + SA.esc(expandKey) + '">' +
        '<td class="rrg-tm-dname">' +
          '<i class="rrg-tm-ddot" style="background:' + familyTint(u) + '"></i>' +
          SA.esc(u.label || u.key) +
          (showParent && u.parentShort
            ? '<span class="rrg-tm-dparent">' + SA.esc(u.parentShort) + '</span>'
            : '') +
        '</td>' +
        '<td class="num">' + (u.leavesCount || 0) + '</td>' +
        '<td class="num">' + (u.sharePct != null ? u.sharePct.toFixed(2) + '%' : '—') + '</td>' +
        /* 「版塊內」佔比只在子領域層有意義（子領域 ÷ 它的版塊）。
           版塊層這一欄會是 11 列 100%，沒有資訊量，顯示「—」更誠實。 */
        '<td class="num">' + (sub && u.sectorSharePct != null
          ? u.sectorSharePct.toFixed(1) + '%' : '—') + '</td>' +
        '<td class="num rrg-tm-dpct ' + cls + '">' + pctTxt + '</td>' +
        '<td class="rrg-tm-dact"><button type="button" class="rrg-tm-dexp" ' +
          'data-sector="' + SA.esc(expandKey) + '">展開</button></td>' +
      '</tr>';
    }

    /* 標題與表頭都要隨層級改口，否則會出現
       「全部主營業務子領域（11 個）」卻列出 11 個版塊的荒謬句子。 */
    var headNote;
    if (!sub) headNote = '全部版塊（' + sorted.length + ' 個）· 點「展開」看子領域';
    else if (state.expanded) headNote = '此版塊的主營業務子領域（' + sorted.length + ' 個）';
    else headNote = '全部主營業務子領域（' + sorted.length + ' 個）';

    var firstCol = sub ? '子領域' : '版塊';
    var hint = sub
      ? (state.expanded ? '' : '<span class="rrg-tm-dhint">點「展開」只看某個版塊</span>')
      : '<span class="rrg-tm-dhint">版塊層看不出業務差異，展開可細分</span>';

    el.detail.hidden = false;
    el.detail.innerHTML =
      '<div class="rrg-tm-dhead">' +
        '<span class="rrg-tm-dtitle">' + SA.esc(headNote) + '</span>' +
        (state.expanded
          ? '<button type="button" class="rrg-tm-dback" id="rrgTmDetailBack">收合</button>'
          : hint) +
      '</div>' +
      '<div class="rrg-tm-dscroll">' +
        '<table class="rrg-tm-dtable">' +
          '<thead><tr>' +
            '<th scope="col">' + SA.esc(firstCol) + '</th>' +
            '<th scope="col" class="num">檔數</th>' +
            '<th scope="col" class="num">佔全體</th>' +
            '<th scope="col" class="num">' + (sub ? '版塊內' : '—') + '</th>' +
            '<th scope="col" class="num">' + SA.esc(periodLabel()) + '</th>' +
            '<th scope="col"></th>' +
          '</tr></thead>' +
          '<tbody>' + rows + '</tbody>' +
        '</table>' +
      '</div>';
  }

  /** 目前週期的顯示名稱（表格表頭用） */
  function periodLabel() {
    var d = state.data;
    if (d && d.periods) {
      for (var i = 0; i < d.periods.length; i++) {
        if (d.periods[i].key === state.period) return d.periods[i].full + ' 漲跌';
      }
    }
    return '漲跌';
  }

  /**
   * 切換週期（日／週／月／年）。
   *
   * 這裡**不重新打 API**：四個週期的報酬率在第一次載入時就一起回來了
   * （同一份 K 線算四個窗口，比打四次便宜得多）。所以切週期是純本地重繪，
   * 使用者感覺是「瞬間」的。真正需要重新取資料的是層級切換（面積權值
   * 要重新配，見 setLevel）。
   *
   * state.scales 沒有的週期直接忽略而不是報錯 —— 若哪天後端只回三個週期，
   * 舊的按鈕不該讓整個模組炸掉。
   */
  function setPeriod(key) {
    if (!key || key === state.period) return;
    if (!state.scales[key]) return;      // 未知週期直接忽略
    state.period = key;
    renderPeriods();
    renderLegend();
    renderMeta();
    draw();
    renderDetail();
    /* 若 tooltip 開著，關掉——它的內容是舊週期的數字 */
    if (el.tip) el.tip.hidden = true;
    state.hover = null;
    hideMobCard();
  }

  /* ---------------- 層級切換與展開／收合 ---------------- */

  /**
   * 層級選項。優先用 API 回傳的 levels（後端唯一真相），
   * 沒有時退回這兩個——舊回應也得能用。
   */
  function levelList() {
    var d = state.data;
    if (d && d.levels && d.levels.length) return d.levels;
    return [
      { key: 'sub', label: '子領域', full: '以 GICS 主營業務子領域為單位' },
      { key: 'sector', label: '版塊', full: '以版塊為單位' },
    ];
  }

  /**
   * 重繪層級按鈕。
   *
   * 為什麼「全部版塊」要另外做成一個按鈕：
   *   展開某個版塊之後，使用者需要一個明確的出口回到全景。
   *   若只能靠「再點一次同一格」來收合，那是一個隱藏手勢 ——
   *   使用者不會知道可以這樣做，會以為圖卡住了。
   */
  function renderLevels() {
    if (!el.levels) return;
    var list = levelList();
    var html = '';
    for (var i = 0; i < list.length; i++) {
      var lv = list[i];
      var on = lv.key === state.level && !state.expanded;
      html += '<button type="button" class="rrg-tm-lbtn' + (on ? ' on' : '') + '"' +
        ' data-level="' + SA.esc(lv.key) + '"' +
        ' aria-pressed="' + (on ? 'true' : 'false') + '"' +
        ' title="' + SA.esc(lv.full || lv.label) + '">' + SA.esc(lv.label) + '</button>';
    }
    /* 展開狀態下多一顆「返回全部」 */
    if (state.expanded) {
      var exp = null;
      var d = state.data;
      if (d && d.view && d.view.expanded) exp = d.view.expanded;
      html += '<button type="button" class="rrg-tm-lbtn rrg-tm-lbtn-back" data-level="__all"' +
        ' aria-pressed="false" title="回到全部版塊">← 全部版塊</button>';
    }
    el.levels.innerHTML = html;
  }

  /**
   * 切換層級（sub ↔ sector）。
   *
   * 切到版塊層時會一併清除 expanded —— 因為「版塊層 + 展開某版塊」
   * 是兩個互相矛盾的狀態：版塊層的單位就是版塊本身，
   * 再展開只會剩下一個格子，看起來像壞掉。
   */
  function setLevel(key) {
    if (!key) return;
    if (key === '__all') { setExpand(null); return; }
    if (key !== 'sub' && key !== 'sector') return;
    if (key === state.level && !state.expanded) return;

    state.level = key;
    state.expanded = null;
    hideMobCard();
    /* 層級是後端算的（面積權值要同一個分母），所以這裡要重新取一次。
       但只帶 level、不帶 expand，且不強制 refresh —— 走快取很快。 */
    load({ level: key });
  }

  /**
   * 展開／收合某個版塊。
   *
   * @param {string|null} sectorKey null = 收合回全部
   */
  function setExpand(sectorKey) {
    var next = sectorKey ? String(sectorKey).toUpperCase() : null;
    if (next === state.expanded) return;

    state.expanded = next;
    hideMobCard();
    if (next) {
      /* 展開必然是看子領域 —— 「展開版塊」若不分子領域就沒有東西可展開 */
      state.level = 'sub';
    }
    load({ level: state.level, expand: next });
  }

  /** 收合目前展開的版塊 */
  function collapse() {
    if (!state.expanded) return;
    setExpand(null);
  }

  function renderMeta() {
    if (!el.meta) return;
    var d = state.data;
    if (!d) return;
    var pLabel = state.period;
    if (d.periods) {
      for (var i = 0; i < d.periods.length; i++) {
        if (d.periods[i].key === state.period) { pLabel = d.periods[i].full; break; }
      }
    }
    var risen = 0, fell = 0, flat = 0, nodata = 0;
    if (d.groups) {
      for (var gi = 0; gi < d.groups.length; gi++) {
        var lv = d.groups[gi].leaves;
        for (var li = 0; li < lv.length; li++) {
          var v = pctOf(lv[li]);
          if (v == null) nodata++;
          else if (v > 0) risen++;
          else if (v < 0) fell++;
          else flat++;
        }
      }
    }
    var bits = [];
    bits.push('<b>' + SA.esc(pLabel) + '</b>');
    bits.push(d.totals.sectors + ' 個版塊 · ' + d.totals.leaves + ' 檔');
    /* 子領域數：這是「熱力圖有幾個可視單位」的健康指標。
       版塊層時不顯示 —— 那時可視單位就是版塊，講子領域數會混淆。 */
    if (isSubLevel() && d.totals.subUnits) {
      bits.push(d.totals.subUnits + ' 個子領域');
    }
    bits.push('<span class="rrg-tm-up">漲 ' + risen + '</span>');
    bits.push('<span class="rrg-tm-down">跌 ' + fell + '</span>');
    if (flat) bits.push('平 ' + flat);
    if (nodata) bits.push('<span class="rrg-tm-nd">無資料 ' + nodata + '</span>');
    /* 未分類 > 0 是「分類鏈路有問題」的訊號，不是常態。
       正常覆蓋率 100%，出現就必須明說，否則使用者只會覺得圖很亂。 */
    if (d.totals.unclassified) {
      bits.push('<span class="rrg-tm-warn">' + d.totals.unclassified +
        ' 檔無子領域分類（歸入「其他」）</span>');
    }
    /* 面積若不是市值，必須說清楚——
       否則使用者會理所當然把面積讀成市值，而那是錯的。 */
    if (d.areaBasis === 'weight') {
      bits.push('<span class="rrg-tm-warn">市值暫不可用，面積暫以基金權重代替</span>');
    } else if (d.areaBasis === 'equal') {
      bits.push('<span class="rrg-tm-warn">市值與權重皆不可用，各格等大</span>');
    }
    el.meta.innerHTML = bits.join(' · ');
    el.meta.className = 'rrg-tm-meta' + (d.areaBasis && d.areaBasis !== 'marketCap' ? ' warn' : '');
  }

  /* ---------------- 載入 ---------------- */

  function load(opts) {
    opts = opts || {};
    if (!el.wrap) return;
    var mySeq = ++state.seq;
    state.loading = true;
    setStatus('載入中…', 'info');

    /* level / expand 一律跟著請求走。
       為什麼連 level 也要送去後端：子領域的面積權值必須與版塊面積
       共用同一個全域分母（見 lib/treemap.js 的註解），
       前端自己切分會累積浮點誤差，出現「子領域比所屬版塊大」。 */
    var lv = opts.level || state.level;
    var ex = opts.expand === undefined ? state.expanded : opts.expand;

    var url = '/api/rrg/treemap?period=' + encodeURIComponent(state.period) +
      '&level=' + encodeURIComponent(lv) +
      (ex ? '&expand=' + encodeURIComponent(ex) : '') +
      (opts.perSector ? '&perSector=' + opts.perSector : '') +
      (opts.refresh ? '&refresh=1' : '');

    SA.api(url).then(function (d) {
      if (mySeq !== state.seq) return;   // 競態保護：只採用最後一次請求
      state.loading = false;
      state.error = null;
      state.data = d;

      /* 以回應為準對齊層級狀態。
         為什麼不信任本地值：後端可能因為參數不合法而回退
         （例如 expand 指向一個沒有持股的版塊時，view.expanded 會是 null）。
         若前端仍以為自己展開著，按鈕與圖就會互相矛盾。 */
      if (d.view) {
        state.level = d.view.level || state.level;
        state.expanded = d.view.expanded || null;
      }

      /* 建立各週期的門檻表與級數 */
      state.scales = {};
      if (d.legend) {
        for (var i = 0; i < d.legend.length; i++) {
          state.scales[d.legend[i].key] = d.legend[i].thresholdPct;
          if (d.legend[i].levels) state.levels = d.legend[i].levels;
        }
      }
      /* 若後端回報的預設週期有效，沿用它；
         否則沿用前端目前的（使用者可能已經切過） */
      if (d.period && state.scales[d.period] && !state.period) state.period = d.period;
      if (!state.scales[state.period]) state.period = d.period || 'm1';

      if (el.empty) el.empty.hidden = true;

      renderPeriods();
      renderLevels();
      renderLegend();
      renderMeta();
      renderDetail();
      draw();
      showHealth();
    }).catch(function (err) {
      if (mySeq !== state.seq) return;
      state.loading = false;
      state.error = err;
      renderError(err);
    });
  }

  function setStatus(text, kind) {
    if (!el.meta) return;
    el.meta.textContent = text;
    el.meta.className = 'rrg-tm-meta' + (kind === 'err' ? ' err' : '');
  }

  /**
   * 錯誤呈現。區分「可重試」（上游失敗）與「參數錯誤」（使用者該修正），
   * 兩者用不同措辭與是否顯示重試按鈕。
   */
  function renderError(err) {
    var code = err && err.code;
    var retryable = code === 'NETWORK' || code === 'OFFLINE' ||
      (err && err.status >= 500) || code === 'TREEMAP_FAILED' || code === 'CAP_NO_SESSION';

    var msg = (err && err.message) || '載入失敗';
    var hint = (err && err.hint) || '';

    if (el.meta) {
      el.meta.innerHTML = '<span class="rrg-tm-err-msg">' + SA.esc(msg) + '</span>' +
        (hint ? ' <span class="rrg-tm-err-hint">' + SA.esc(hint) + '</span>' : '') +
        (retryable ? ' <button type="button" class="rrg-tm-retry" id="rrgTmRetry">重試</button>' : '');
      el.meta.className = 'rrg-tm-meta err';
    }

    /* 畫布清空並顯示空狀態，避免留著上一次的舊圖（那會被誤讀成新資料） */
    if (el.canvas) {
      var ctx = el.canvas.getContext('2d');
      ctx.clearRect(0, 0, el.canvas.width, el.canvas.height);
    }
    state.layout = null;

    if (el.empty) {
      el.empty.hidden = false;
      var t = el.empty.querySelector('.rrg-tm-empty-title');
      var m = el.empty.querySelector('.rrg-tm-empty-msg');
      if (t) t.textContent = retryable ? '暫時無法載入' : '無法顯示';
      if (m) m.textContent = msg;
    }

    var btn = $('rrgTmRetry');
    if (btn) btn.addEventListener('click', function () { load({ refresh: true }); });

    /* 圖例與週期按鈕清空：沒有資料時留著圖例會誤導 */
    if (el.legend) el.legend.innerHTML = '';
    /* 層級按鈕與明細表也要清掉 —— 留著一顆可按的「子領域」
       會讓使用者以為切過去就有東西，實際上沒有任何資料 */
    if (el.levels) el.levels.innerHTML = '';
    if (el.detail) { el.detail.innerHTML = ''; el.detail.hidden = true; }
    hideMobCard();
  }

  /** 資料稀疏時給一行說明（不是錯誤，只是提醒） */
  function showHealth() {
    var d = state.data;
    if (!d || !d.health) return;
    var h = d.health;
    var bits = [];
    if (d.periods) {
      for (var i = 0; i < d.periods.length; i++) {
        if (d.periods[i].key === state.period) { bits.push('<b>' + SA.esc(d.periods[i].full) + '</b>'); break; }
      }
    }
    if (h.noCapCount) bits.push(h.noCapCount + ' 檔缺市值（以最小面積呈現）');
    if (h.returnFailures) bits.push(h.returnFailures + ' 檔行情取得失敗');
    if (h.holdingsFailures) bits.push(h.holdingsFailures + ' 個版塊持股失敗');
    if (bits.length > 1 && el.meta) {
      /* 保留原有統計，另加提醒 */
      var warn = document.createElement('span');
      warn.className = 'rrg-tm-warn';
      warn.textContent = ' · ' + bits.slice(1).join(' · ');
      el.meta.appendChild(warn);
    }
  }

  /* ---------------- 行動端單擊預覽卡 ---------------- */

  var lastTouchAt = 0;

  function isCoarseOrTouch() {
    if (Date.now() - lastTouchAt < 800) return true;
    if (global.matchMedia && global.matchMedia('(pointer: coarse)').matches) return true;
    return false;
  }

  function navigateLeaf(hit) {
    if (!hit || !hit.leaf) return;
    SA.navigate('#/detail/' + encodeURIComponent(hit.leaf.symbol));
  }

  function hideMobCard() {
    state.tappedSymbol = null;
    if (el.wrap) {
      var card = el.wrap.querySelector('.tm-mob-card');
      if (card) card.hidden = true;
    }
  }

  function showMobCard(hit) {
    if (!el.wrap || !hit || !hit.leaf) return;
    var card = el.wrap.querySelector('.tm-mob-card');
    if (!card) {
      card = document.createElement('div');
      card.className = 'tm-mob-card';
      card.hidden = true;
      el.wrap.appendChild(card);
    }

    var leaf = hit.leaf;
    var u = hit.unit || {};
    var pct = hit.pct;
    var pctTxt = pct == null ? '無資料' : SA.pct(pct, 2);
    var secLabel = u.parentLabel ? (u.parentLabel + (u.label ? ' · ' + u.label : '')) : (u.label || u.key || '');
    var capTxt = '—';
    var capVal = leaf.marketCap;
    if (capVal != null && isFinite(capVal) && capVal > 0) {
      if (capVal >= 1e12) capTxt = (capVal / 1e12).toFixed(2) + 'T';
      else if (capVal >= 1e9) capTxt = (capVal / 1e9).toFixed(1) + 'B';
      else capTxt = (capVal / 1e6).toFixed(0) + 'M';
    }

    card.innerHTML =
      '<div class="tm-mob-head">' +
        '<span class="tm-mob-sym">' + SA.esc(leaf.ticker) + '</span>' +
        '<span class="tm-mob-name">' + SA.esc(leaf.name || '') + '</span>' +
        '<button type="button" class="tm-mob-close" aria-label="關閉預覽">✕</button>' +
      '</div>' +
      '<div class="tm-mob-meta">' +
        SA.esc(secLabel) + ' · 漲跌 ' + SA.esc(pctTxt) + ' · 市值 ' + SA.esc(capTxt) +
      '</div>' +
      '<div class="tm-mob-actions">' +
        '<button type="button" class="tm-mob-btn">查看個股分析 →</button>' +
      '</div>';

    card.hidden = false;
    var closeBtn = card.querySelector('.tm-mob-close');
    if (closeBtn) {
      closeBtn.addEventListener('click', function (ev) {
        ev.stopPropagation();
        hideMobCard();
        state.hover = null;
        draw();
      });
    }
    var goBtn = card.querySelector('.tm-mob-btn');
    if (goBtn) {
      goBtn.addEventListener('click', function (ev) {
        ev.stopPropagation();
        hideMobCard();
        navigateLeaf(hit);
      });
    }
  }

  /* ---------------- 事件 ---------------- */

  function bindEvents() {
    if (el.periods) {
      el.periods.addEventListener('click', function (e) {
        var btn = e.target.closest ? e.target.closest('button[data-period]') : null;
        if (!btn) return;
        setPeriod(btn.getAttribute('data-period'));
      });
    }

    if (el.levels) {
      el.levels.addEventListener('click', function (e) {
        var btn = e.target.closest ? e.target.closest('button[data-level]') : null;
        if (!btn) return;
        setLevel(btn.getAttribute('data-level'));
      });
    }

    /* 明細表的「展開」與「收合」用事件委派：
       表格是 innerHTML 重建的，逐個綁定會在每次重繪時累積監聽器。 */
    if (el.detail) {
      el.detail.addEventListener('click', function (e) {
        var t = e.target;
        if (!t || !t.closest) return;
        if (t.closest('#rrgTmDetailBack')) { setExpand(null); return; }
        var exp = t.closest('button.rrg-tm-dexp');
        if (exp) {
          /* 已經展開同一個版塊時，再點一次 = 收合（切換語義）。
             這比「點兩次都沒反應」好，也比強制要去找「收合」按鈕直覺。 */
          var sec = exp.getAttribute('data-sector');
          setExpand(sec && sec === state.expanded ? null : sec);
          return;
        }
        /* 點整列也可以展開，列比按鈕大、更好點 */
        var row = t.closest('tr.rrg-tm-drow');
        if (row) {
          var s2 = row.getAttribute('data-sector');
          if (s2) setExpand(s2 === state.expanded ? null : s2);
        }
      });
    }

    if (el.canvas) {
      el.canvas.addEventListener('touchstart', function () {
        lastTouchAt = Date.now();
      }, { passive: true });

      el.canvas.addEventListener('mousemove', function (e) {
        if (Date.now() - lastTouchAt < 800) return;
        var r = el.canvas.getBoundingClientRect();
        var px = e.clientX - r.left;
        var py = e.clientY - r.top;
        var hit = hitTest(px, py);
        var sym = hit ? hit.leaf.symbol : null;
        if (sym !== state.hover) {
          state.hover = sym;
          el.canvas.style.cursor = hit ? 'pointer' : 'default';
          draw();
        }
        showTip(hit, e.clientX, e.clientY);
      });

      el.canvas.addEventListener('mouseleave', function () {
        if (state.hover) { state.hover = null; draw(); }
        if (el.tip) el.tip.hidden = true;
      });

      /**
       * 畫布點擊：
       *   · 點在標題帶上       → 展開／收合該版塊（需求：「點選版塊後展開、收合」）
       *   · 點在個股格子上     → 行動／觸控首次點擊顯示預覽卡，二次點擊或桌機點擊跳轉
       *   · 點在空白（無命中） → 若有展開則收合，並關閉預覽卡
       */
      el.canvas.addEventListener('click', function (e) {
        var r = el.canvas.getBoundingClientRect();
        var px = e.clientX - r.left;
        var py = e.clientY - r.top;

        var onHead = headTest(px, py);
        var headExpand = expandTargetOf(onHead && onHead.unit);
        if (headExpand) {
          hideMobCard();
          setExpand(headExpand === state.expanded ? null : headExpand);
          return;
        }

        var hit = hitTest(px, py);
        if (!hit) {
          /* 點空白處收合：給使用者一個「退出」的手勢，
             不必非得去按按鈕。 */
          hideMobCard();
          if (state.expanded) collapse();
          return;
        }

        if (isCoarseOrTouch()) {
          if (state.tappedSymbol !== hit.leaf.symbol) {
            state.tappedSymbol = hit.leaf.symbol;
            state.hover = hit.leaf.symbol;
            if (el.tip) el.tip.hidden = true;
            draw();
            showMobCard(hit);
            return;
          }
          hideMobCard();
        }

        /* 跳到能查到資料的代碼（BRK-B 而非 BRK.B） */
        navigateLeaf(hit);
      });
    }

    /* 尺寸變化時重繪（版面比例依容器寬高而定）。
       debounce 80ms：拖動視窗時不要每個 mousemove 都重排。 */
    var rt = null;
    global.addEventListener('resize', function () {
      if (rt) clearTimeout(rt);
      rt = setTimeout(function () { if (state.data) draw(); }, 80);
    });

    /* Esc 收合：桌機使用者的預期行為，成本極低 */
    global.addEventListener('keydown', function (e) {
      if (!state.expanded) return;
      if (e.key === 'Escape' || e.keyCode === 27) collapse();
    });
  }

  /* ---------------- 生命週期 ---------------- */

  /** 進入檢視時呼叫（由 rrg-client.js 的 onEnter 觸發） */
  function enter() {
    cacheEl();
    if (!el.canvas) return;
    /* 告訴 index.html 的兜底計時器「這裡已經接手了」，
       否則 8 秒後它會誤判為載入失敗而蓋掉正常內容。 */
    if (el.wrap && el.wrap.setAttribute) el.wrap.setAttribute('data-ready', '1');
    if (!state.bound) {
      bindEvents();
      state.bound = true;
    }
    /* 延遲到版面穩定後再載入並量測（display:none → block 的那一刻
       getBoundingClientRect 會是 0，直接畫會得到 0×0 畫布） */
    setTimeout(function () {
      if (!state.data) load({ level: state.level, expand: state.expanded });
      else { draw(); }
    }, 0);
  }

  /** 重新載入（供外部「重新整理」按鈕呼叫） */
  function refresh() { load({ refresh: true, level: state.level, expand: state.expanded }); }

  global.RrgTreemap = {
    enter: enter,
    refresh: refresh,
    draw: draw,
    state: state,
    /* 供 E2E 與除錯使用：程式化切層級／展開，不必模擬滑鼠座標 */
    setLevel: setLevel,
    setExpand: setExpand,
    collapse: collapse,
    units: units,
    probeHead: probeHead,
  };
}(window));
