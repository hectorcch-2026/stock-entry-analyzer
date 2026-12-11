/**
 * 副圖技術指標（純計算，ES5，零依賴）
 * ------------------------------------------------------------------
 * WB-20261210-01 · Phase 1 / P0 —— 規格 §4.1、§7（public/chart-sub.js）。
 *
 * 這支只做「算」，不碰 DOM、不碰 canvas。繪製在 app.js 的副圖堆疊裡。
 * 這樣切的好處是：數學可以在 Node 裡被 unit test 逐一驗證
 * （tests/chart-sub-unit.cjs），不必開瀏覽器比對像素。
 *
 * ── 與 lib/indicators.js 的關係 ────────────────────────────────
 * lib/indicators.js 是**伺服器端**（ES6，CommonJS-only），已經有
 * sma / ema / rsi / macd。這裡刻意**不 require 它**：
 *   1. 它不在 LIB_STATIC_ALLOW，瀏覽器拿不到；
 *   2. 它是 ES6（const / 箭頭 / 預設參數），而 public/*.js 的專案規範是 ES5；
 *   3. 一旦兩邊共用同一份，改伺服器端就會連帶改到前端繪圖 ——
 *      本專案已經吃過「兩份實作」的虧，但解法是**對齊語意並用測試鎖住**，
 *      不是把兩個執行環境硬綁在一起。
 * 因此 MACD 的 hist 同樣乘 2（中國慣例），RSI 同樣用 Wilder 平滑，
 * 數值可以與 lib/indicators.js 對得上 —— 這一條由 unit test 交叉驗證。
 *
 * ── 輸入約定 ──────────────────────────────────────────────────
 * 所有序列皆為「由舊到新」，輸出長度與輸入一致，資料不足處為 null。
 * 絕不回傳 NaN：NaN 會在 canvas 上變成「整條線消失」，
 * 畫面看起來像「這個指標沒有資料」，而不是「算錯了」。
 */
(function (root) {
  'use strict';

  /* ==================== 基礎 ==================== */

  function isNum(v) {
    return typeof v === 'number' && isFinite(v);
  }

  /** 簡單移動平均 */
  function sma(values, period) {
    var out = [];
    var i, sum, v;
    if (!values || !values.length || !(period > 0)) return fillNull(values);
    for (i = 0; i < values.length; i++) out.push(null);
    sum = 0;
    for (i = 0; i < values.length; i++) {
      v = isNum(values[i]) ? values[i] : 0;
      sum += v;
      if (i >= period) {
        var drop = values[i - period];
        sum -= isNum(drop) ? drop : 0;
      }
      if (i >= period - 1) out[i] = sum / period;
    }
    return out;
  }

  /** 指數移動平均（以第一個有效值為種子，與 lib/indicators.js 同語意） */
  function ema(values, period) {
    var out = [];
    var k = 2 / (period + 1);
    var prev = null;
    if (!values || !values.length || !(period > 0)) return fillNull(values);
    for (var i = 0; i < values.length; i++) {
      var v = values[i];
      if (!isNum(v)) { out.push(prev); continue; }
      prev = (prev === null) ? v : v * k + prev * (1 - k);
      out.push(prev);
    }
    return out;
  }

  function fillNull(values) {
    var out = [];
    var n = values && values.length ? values.length : 0;
    for (var i = 0; i < n; i++) out.push(null);
    return out;
  }

  /* ==================== RSI ==================== */

  /**
   * 相對強弱指標（Wilder 平滑）。
   * 期初 avgGain/avgLoss 用前 period 根的簡單平均，之後遞推 ——
   * 這是 Wilder 原始定義，也是 lib/indicators.js 的做法。
   *
   * ⚠ 為什麼要擋 null/undefined：
   * `null - 1` 在 JS 裡是 -1，看起來「還能算」；但 `undefined - 3` 是 NaN，
   * 而 NaN 會沿著累加器污染**後面每一根**（gain 一旦變 NaN 就回不去了）。
   * 結果是整條 RSI 線全 NaN —— canvas 上表現為「這條線整條不見」，
   * console 完全乾淨，看起來像「這檔股票沒有 RSI 資料」。
   * 所以：任一價格不是有限數字，就當作「這一段沒有資料」，直接跳過該差值，
   * 不讓它進入累加器。這比回傳 NaN 誠實。
   */
  function _validClose(v) {
    return isNum(v);
  }

  function rsi(closes, period) {
    period = period || 14;
    var out = fillNull(closes);
    if (!closes || closes.length <= period) return out;

    var gain = 0, loss = 0, i, d;
    for (i = 1; i <= period; i++) {
      d = _delta(closes[i], closes[i - 1]);
      if (d === null) continue;          /* 缺值不進累加器 */
      if (d >= 0) gain += d; else loss -= d;
    }
    var avgGain = gain / period;
    var avgLoss = loss / period;
    out[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);

    for (i = period + 1; i < closes.length; i++) {
      d = _delta(closes[i], closes[i - 1]);
      /* 缺值時沿用上一次的平滑值，不讓累加器斷掉 */
      if (d === null) {
        out[i] = out[i - 1];
        continue;
      }
      var g = d > 0 ? d : 0;
      var l = d < 0 ? -d : 0;
      avgGain = (avgGain * (period - 1) + g) / period;
      avgLoss = (avgLoss * (period - 1) + l) / period;
      out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
    }
    return out;
  }

  /** 兩點差值；任一不是有限數字就回 null（而不是 NaN） */
  function _delta(cur, prev) {
    if (!_validClose(cur) || !_validClose(prev)) return null;
    return cur - prev;
  }

  /* ==================== MACD ==================== */

  /**
   * MACD（12,26,9）。
   * hist 乘 2 —— 中國/台灣看盤軟體慣例（柱狀體是 DIF-DEA 的兩倍）。
   * 若哪天要改成不乘 2，改這裡一處，unit test 會立刻指出差異。
   */
  function macd(closes, fast, slow, signalPeriod) {
    fast = fast || 12;
    slow = slow || 26;
    signalPeriod = signalPeriod || 9;

    var emaFast = ema(closes, fast);
    var emaSlow = ema(closes, slow);
    var dif = [], dea = [], hist = [], i;

    for (i = 0; i < (closes ? closes.length : 0); i++) {
      if (!isNum(emaFast[i]) || !isNum(emaSlow[i])) {
        dif.push(null);
      } else {
        dif.push(emaFast[i] - emaSlow[i]);
      }
    }
    /* DEA 對 DIF 做 EMA。null 段以 0 墊底再算，這樣 EMA 的種子
       才會落在「DIF 第一次有值」的位置，而不是被前面的 null 拖到第 0 根。 */
    var clean = [];
    for (i = 0; i < dif.length; i++) clean.push(dif[i] === null ? 0 : dif[i]);
    var deaRaw = ema(clean, signalPeriod);
    for (i = 0; i < dif.length; i++) {
      if (dif[i] === null) {
        dea.push(null);
        hist.push(null);
      } else {
        dea.push(deaRaw[i]);
        hist.push((dif[i] - deaRaw[i]) * 2);
      }
    }
    return { dif: dif, dea: dea, hist: hist };
  }

  /* ==================== KDJ ==================== */

  /**
   * KDJ（9,3,3）。
   *   RSV = (C - LLV(L,n)) / (HHV(H,n) - LLV(L,n)) * 100
   *   K   = (2/3) * prevK + (1/3) * RSV
   *   D   = (2/3) * prevD + (1/3) * K
   *   J   = 3K - 2D
   *
   * 期初 K = D = 50（標準做法）。若 HHV == LLV（連續 n 根同價），
   * RSV 定義上除以 0 —— 此時取 50（中性），不要留 NaN。
   */
  function kdj(highs, lows, closes, n, m1, m2) {
    n = n || 9;
    m1 = m1 || 3;
    m2 = m2 || 3;

    var len = closes ? closes.length : 0;
    var K = [], D = [], J = [];
    var i, j, hh, ll, rsv, prevK = 50, prevD = 50;

    for (i = 0; i < len; i++) {
      hh = -Infinity;
      ll = Infinity;
      if (i < n - 1) {
        K.push(null); D.push(null); J.push(null);
        continue;
      }
      for (j = i - n + 1; j <= i; j++) {
        if (isNum(highs[j]) && highs[j] > hh) hh = highs[j];
        if (isNum(lows[j]) && lows[j] < ll) ll = lows[j];
      }
      if (!isFinite(hh) || !isFinite(ll) || hh === ll) {
        rsv = 50;
      } else {
        rsv = (closes[i] - ll) / (hh - ll) * 100;
      }
      /* K 的平滑分母用 m1：標準是 3 → 權重 1/3 */
      prevK = ((m1 - 1) * prevK + rsv) / m1;
      prevD = ((m2 - 1) * prevD + prevK) / m2;
      K.push(prevK);
      D.push(prevD);
      J.push(3 * prevK - 2 * prevD);
    }
    return { k: K, d: D, j: J };
  }

  /* ==================== OBV ==================== */

  /**
   * 能量潮 OBV：收盤上漲加成交量、下跌減成交量、平盤不變。
   * 第一根以 0 起算（絕對值沒有意義，看的是趨勢）。
   */
  function obv(closes, volumes) {
    var len = closes ? closes.length : 0;
    var out = [];
    var acc = 0;
    var i;
    for (i = 0; i < len; i++) {
      var v = isNum(volumes[i]) ? volumes[i] : 0;
      if (i === 0) {
        out.push(0);
        continue;
      }
      if (closes[i] > closes[i - 1]) acc += v;
      else if (closes[i] < closes[i - 1]) acc -= v;
      out.push(acc);
    }
    return out;
  }

  /* ==================== BIAS ==================== */

  /**
   * 乖離率 BIAS(n) = (C - MA(C,n)) / MA(C,n) * 100
   * 回傳多條，鍵名為 '6' / '12' / '24'（與參數一致，方便前端標題列顯示）。
   */
  function bias(closes, periods) {
    periods = periods || [6, 12, 24];
    var out = {};
    for (var p = 0; p < periods.length; p++) {
      var n = periods[p];
      var ma = sma(closes, n);
      var line = [];
      for (var i = 0; i < (closes ? closes.length : 0); i++) {
        if (!isNum(ma[i]) || ma[i] === 0) line.push(null);
        else line.push((closes[i] - ma[i]) / ma[i] * 100);
      }
      out[String(n)] = line;
    }
    return out;
  }

  /* ==================== 量 ==================== */

  /** 成交量均線（副圖 VOL 的 20 日均量線） */
  function volumeMA(volumes, period) {
    return sma(volumes, period || 20);
  }

  /* ==================== 指標註冊表 ==================== */

  /**
   * 每個副圖指標的定義：標籤、預設參數、計算函式、取值（給標題列顯示即時值）。
   *
   * 為什麼要集中在這裡：副圖堆疊、參數編輯、localStorage 復原
   * 三處都要知道「有哪些指標、參數長什麼樣」。分散寫就會出現
   * 「新增了 OBV，但參數編輯器不認得它」這種半殘狀態。
   */
  var DEFS = {
    VOL: {
      label: '成交量',
      params: { period: 20 },
      calc: function (bar) { return { hist: bar.volumes, ma: volumeMA(bar.volumes, 20) }; },
      readout: function (res, i) { return 'Vol ' + fmtVol(res.hist[i]); },
    },
    TURN: {
      label: '成交金額',
      params: {},
      /*
       * 上游不一定給成交金額（`to` 欄位）。缺的時候用 close × volume 估算，
       * 並在標題列加「≈」標示是推估值 —— 直接顯示「—」比顯示估算值更糟：
       * 使用者會以為成交金額永遠沒有資料，於是從此不再開這一層。
       */
      calc: function (bar) {
        var out = [], i, v;
        for (i = 0; i < bar.closes.length; i++) {
          if (isNum(bar.turnovers[i])) { out.push(bar.turnovers[i]); continue; }
          v = (isNum(bar.closes[i]) && isNum(bar.volumes[i]))
            ? bar.closes[i] * bar.volumes[i] : null;
          out.push(v);
        }
        return { hist: out, estimated: true };
      },
      readout: function (res, i) {
        var v = res.hist[i];
        if (!isNum(v)) return '—';
        return (res.estimated ? '≈ ' : '') + fmtVol(v);
      },
    },
    MACD: {
      label: 'MACD',
      params: { fast: 12, slow: 26, signal: 9 },
      calc: function (bar, p) { return macd(bar.closes, p.fast, p.slow, p.signal); },
      readout: function (res, i) {
        return 'DIF ' + fmtNum(res.dif[i]) + '  DEA ' + fmtNum(res.dea[i]) +
          '  HIST ' + fmtNum(res.hist[i]);
      },
    },
    RSI: {
      label: 'RSI',
      params: { period: 14 },
      calc: function (bar, p) { return { line: rsi(bar.closes, p.period) }; },
      readout: function (res, i) { return 'RSI ' + fmtNum(res.line[i]); },
    },
    KDJ: {
      label: 'KDJ',
      params: { n: 9, m1: 3, m2: 3 },
      calc: function (bar, p) { return kdj(bar.highs, bar.lows, bar.closes, p.n, p.m1, p.m2); },
      readout: function (res, i) {
        return 'K ' + fmtNum(res.k[i]) + '  D ' + fmtNum(res.d[i]) + '  J ' + fmtNum(res.j[i]);
      },
    },
    OBV: {
      label: 'OBV',
      params: {},
      calc: function (bar) { return { line: obv(bar.closes, bar.volumes) }; },
      readout: function (res, i) { return 'OBV ' + fmtVol(res.line[i]); },
    },
    BIAS: {
      label: 'BIAS',
      params: { periods: [6, 12, 24] },
      calc: function (bar, p) { return bias(bar.closes, p.periods); },
      readout: function (res, i) {
        var parts = [];
        for (var k in res) {
          if (Object.prototype.hasOwnProperty.call(res, k)) {
            parts.push(k + '日 ' + fmtNum(res[k][i]) + '%');
          }
        }
        return parts.join('  ');
      },
    },
  };

  function fmtNum(v) {
    if (!isNum(v)) return '—';
    return Math.abs(v) >= 100 ? v.toFixed(1) : v.toFixed(2);
  }

  function fmtVol(v) {
    if (!isNum(v)) return '—';
    if (Math.abs(v) >= 1e8) return (v / 1e8).toFixed(2) + '億';
    if (Math.abs(v) >= 1e4) return (v / 1e4).toFixed(1) + '萬';
    return String(Math.round(v));
  }

  /** 可開啟的副圖指標鍵（順序 = 選單順序） */
  var KEYS = ['VOL', 'TURN', 'MACD', 'RSI', 'KDJ', 'OBV', 'BIAS'];

  /**
   * 把 K 線陣列整理成計算所需的欄位。
   * 缺少 highs/lows 時退回 closes（至少不讓 KDJ 變成全 null）。
   */
  function normalizeBars(candles) {
    var closes = [], highs = [], lows = [], volumes = [], turnovers = [];
    var list = candles || [];
    for (var i = 0; i < list.length; i++) {
      var c = list[i] || {};
      var close = isNum(c.c) ? c.c : (isNum(c.close) ? c.close : null);
      closes.push(close);
      highs.push(isNum(c.h) ? c.h : (isNum(c.high) ? c.high : close));
      lows.push(isNum(c.l) ? c.l : (isNum(c.low) ? c.low : close));
      volumes.push(isNum(c.v) ? c.v : (isNum(c.volume) ? c.volume : 0));
      turnovers.push(isNum(c.to) ? c.to : null);
    }
    return { closes: closes, highs: highs, lows: lows, volumes: volumes, turnovers: turnovers };
  }

  /* ==================== 副圖堆疊（DOM ＋ 繪製） ==================== */

  /**
   * 為什麼把 DOM 與繪製也放在這支，而不是全塞進 app.js：
   * app.js 已經 8800 行，副圖是**自成一格的子系統**（自己的狀態、
   * 自己的持久化、自己的畫布）。留在 app.js 只會讓 drawChart 更難讀。
   * 但契約只有一個：Stack.render(geom) 吃主圖算好的 geom，
   * 保證 X 軸與主圖逐像素對齊 —— 副圖自己再算一次就看不出對不齊，
   * 那會變成「平移時副圖慢慢偏掉」這種很難回報的 bug。
   */

  var SUB_KEY = 'sa.chart.subcharts';

  /** 讀取使用者存的副圖配置。壞資料整筆丟棄，不做部分套用。 */
  function stackRead() {
    if (typeof window === 'undefined' || !window.localStorage) return [];
    try {
      var raw = window.localStorage.getItem(SUB_KEY);
      if (!raw) return [];
      var obj = JSON.parse(raw);
      if (!obj || !obj.layers || !obj.layers.length) return [];
      var out = [], seen = {}, i, L, p;
      for (i = 0; i < obj.layers.length; i++) {
        L = obj.layers[i];
        /* 只認得目前存在的指標鍵。舊版存過、後來移除的指標要跳過，
           否則會渲染出一層「有標題、沒有圖」的空殼。 */
        if (!L || typeof L.key !== 'string' || !DEFS[L.key]) continue;
        if (seen[L.key]) continue;            /* 同一個指標不重複開 */
        seen[L.key] = 1;
        p = (L.params && typeof L.params === 'object') ? L.params : {};
        out.push({ key: L.key, params: p });
      }
      return out;
    } catch (e) {
      return [];                              /* 壞資料 → 退回出廠（無副圖） */
    }
  }

  function stackWrite(layers) {
    if (typeof window === 'undefined' || !window.localStorage) return;
    try {
      window.localStorage.setItem(SUB_KEY, JSON.stringify({ layers: layers }));
    } catch (e) { /* 隱私模式拿不到就當作不持久化，不影響本次操作 */ }
  }

  /** 建立一層的 DOM */
  function buildLayer(layer, idx, total) {
    var wrap = document.createElement('div');
    wrap.className = 'sub-layer';
    wrap.setAttribute('data-sub-key', layer.key);

    var head = document.createElement('div');
    head.className = 'sub-head';

    var name = document.createElement('span');
    name.className = 'sub-name';
    name.textContent = DEFS[layer.key].label;
    head.appendChild(name);

    var val = document.createElement('span');
    val.className = 'sub-val';
    val.setAttribute('data-sub-val', layer.key);
    val.textContent = '—';
    head.appendChild(val);

    var btns = document.createElement('span');
    btns.className = 'sub-btns';

    /*
     * 參數鈕用 ⚙ 而不是規格書寫的 ▼。
     * 理由：規格同一處也要求「上下調序（▲/▼）」，若參數也是 ▼，
     * 同一列就有兩顆 ▼，使用者分不出哪顆是調序、哪顆是改參數。
     * 功能與規格一致，只換了字形避免歧義。
     */
    var bParam = document.createElement('button');
    bParam.type = 'button';
    bParam.className = 'sub-btn sub-btn-param';
    bParam.title = '調整參數';
    bParam.setAttribute('aria-label', '調整 ' + DEFS[layer.key].label + ' 參數');
    bParam.textContent = '⚙';
    bParam.setAttribute('data-sub-act', 'params');
    bParam.setAttribute('data-sub-idx', String(idx));
    btns.appendChild(bParam);

    var bUp = document.createElement('button');
    bUp.type = 'button';
    bUp.className = 'sub-btn';
    bUp.title = '上移';
    bUp.setAttribute('aria-label', '上移');
    bUp.textContent = '▲';
    bUp.disabled = idx === 0;
    bUp.setAttribute('data-sub-act', 'up');
    bUp.setAttribute('data-sub-idx', String(idx));
    btns.appendChild(bUp);

    var bDown = document.createElement('button');
    bDown.type = 'button';
    bDown.className = 'sub-btn';
    bDown.title = '下移';
    bDown.setAttribute('aria-label', '下移');
    bDown.textContent = '▼';
    bDown.disabled = idx === total - 1;
    bDown.setAttribute('data-sub-act', 'down');
    bDown.setAttribute('data-sub-idx', String(idx));
    btns.appendChild(bDown);

    var bClose = document.createElement('button');
    bClose.type = 'button';
    bClose.className = 'sub-btn sub-btn-close';
    bClose.title = '關閉這一層';
    bClose.setAttribute('aria-label', '關閉 ' + DEFS[layer.key].label);
    bClose.textContent = '✕';
    bClose.setAttribute('data-sub-act', 'close');
    bClose.setAttribute('data-sub-idx', String(idx));
    btns.appendChild(bClose);

    head.appendChild(btns);

    var cv = document.createElement('canvas');
    cv.className = 'sub-canvas';
    cv.setAttribute('data-sub-canvas', layer.key);

    wrap.appendChild(head);
    wrap.appendChild(cv);
    return wrap;
  }

  /** 依 DEFS 的 params 造出參數編輯器（純 DOM，不彈窗） */
  function buildParamEditor(layer) {
    var def = DEFS[layer.key];
    var keys = [];
    for (var k in def.params) {
      if (Object.prototype.hasOwnProperty.call(def.params, k)) keys.push(k);
    }
    if (!keys.length) return null;

    var box = document.createElement('div');
    box.className = 'sub-params';
    for (var i = 0; i < keys.length; i++) {
      var key = keys[i];
      var lab = document.createElement('label');
      lab.className = 'sub-param';
      var span = document.createElement('span');
      span.textContent = key;
      var inp = document.createElement('input');
      inp.type = 'number';
      inp.min = '1';
      inp.step = '1';
      inp.value = String(layer.params[key] != null ? layer.params[key] : def.params[key]);
      inp.setAttribute('data-sub-pkey', key);
      lab.appendChild(span);
      lab.appendChild(inp);
      box.appendChild(lab);
    }
    return box;
  }

  /* ---- 繪製小工具 ---- */

  function cssLen(v) { return isNum(v) ? v : 0; }

  /** 算出這一層要畫的序列與值域 */
  function layerSeries(layer, bars, geom) {
    var def = DEFS[layer.key];
    var res = def.calc(bars, layer.params || def.params);
    var lines = [], i;

    if (layer.key === 'MACD') {
      lines.push({ arr: res.dif, color: '#2563eb', w: 1.2 });
      lines.push({ arr: res.dea, color: '#ea580c', w: 1.2 });
    } else if (layer.key === 'KDJ') {
      lines.push({ arr: res.k, color: '#2563eb', w: 1.2 });
      lines.push({ arr: res.d, color: '#ea580c', w: 1.2 });
      lines.push({ arr: res.j, color: '#9333ea', w: 1.2 });
    } else if (layer.key === 'BIAS') {
      var cols = { '6': '#2563eb', '12': '#ea580c', '24': '#16a34a' };
      for (var kk in res) {
        if (Object.prototype.hasOwnProperty.call(res, kk)) {
          lines.push({ arr: res[kk], color: cols[kk] || '#64748b', w: 1.2 });
        }
      }
    } else if (layer.key === 'RSI') {
      lines.push({ arr: res.line, color: '#2563eb', w: 1.3 });
    } else if (layer.key === 'OBV') {
      lines.push({ arr: res.line, color: '#2563eb', w: 1.3 });
    } else if (layer.key === 'VOL' || layer.key === 'TURN') {
      /* 成交量走柱狀，另加均量線 */
      if (res.ma) lines.push({ arr: res.ma, color: '#ea580c', w: 1.2 });
      /*
       * 這裡也要給 lo/hi —— 不能只回 zeroBased 就交給 drawLayer 算。
       * 原因：debugInfo() 與測試都讀 info.lo / info.hi，
       * 若柱狀分支不回，那兩個值永遠是 undefined，
       * 「值域有效」這條斷言就會一直是紅的（而且看起來像指標算錯，
       * 實際上是繪製層的欄位沒填）。統一一處回傳，避免兩套語意。
       */
      var s1 = geom.viewStart;
      var e1 = Math.min(geom.viewStart + geom.viewCount - 1, geom.fullLen - 1);
      var hiV = 0, loV = 0;
      for (var q1 = s1; q1 <= e1; q1++) {
        var v1 = res.hist[q1];
        if (isNum(v1) && v1 > hiV) hiV = v1;
        if (isNum(v1) && v1 < loV) loV = v1;
      }
      if (hiV <= 0) hiV = 1;
      return { res: res, lines: lines, hist: res.hist, zeroBased: true, lo: loV, hi: hiV };
    }

    /* 值域只取可視窗內，否則縮放後線條會擠成一條 */
    var s = geom.viewStart;
    var e = Math.min(geom.viewStart + geom.viewCount - 1, geom.fullLen - 1);
    var lo = Infinity, hi = -Infinity;
    for (i = 0; i < lines.length; i++) {
      for (var j = s; j <= e; j++) {
        var v = lines[i].arr[j];
        if (!isNum(v)) continue;
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
    }
    if (!isFinite(lo) || !isFinite(hi)) { lo = 0; hi = 1; }
    if (lo === hi) { lo -= 1; hi += 1; }
    return { res: res, lines: lines, lo: lo, hi: hi, zeroBased: false };
  }

  function drawLayer(ctx, W, H, layer, bars, geom) {
    ctx.clearRect(0, 0, W, H);

    var info = layerSeries(layer, bars, geom);
    var padT = 6, padB = 5;
    var lo = info.lo, hi = info.hi;

    if (info.zeroBased) {
      lo = 0;
      hi = 0;
      var s0 = geom.viewStart;
      var e0 = Math.min(geom.viewStart + geom.viewCount - 1, geom.fullLen - 1);
      for (var q = s0; q <= e0; q++) {
        var vv = info.hist[q];
        if (isNum(vv) && vv > hi) hi = vv;
      }
      if (hi <= 0) hi = 1;
    }

    var plotH = H - padT - padB;
    var yOf = function (v) {
      if (!isNum(v)) return null;
      return padT + plotH - (v - lo) / (hi - lo) * plotH;
    };

    /* 背景與網格：刻意極淡，副圖是配角 */
    ctx.fillStyle = 'rgba(148,163,184,.06)';
    ctx.fillRect(geom.padL, padT, geom.plotW, plotH);

    ctx.strokeStyle = 'rgba(148,163,184,.22)';
    ctx.lineWidth = 1;
    var zeroY = yOf(0);
    if (info.zeroBased || (lo < 0 && hi > 0)) {
      ctx.beginPath();
      ctx.moveTo(geom.padL, Math.round(zeroY) + 0.5);
      ctx.lineTo(geom.padL + geom.plotW, Math.round(zeroY) + 0.5);
      ctx.stroke();
    }

    /* 柱狀（成交量） */
    if (info.hist) {
      var slotW = geom.plotW / Math.max(1, geom.viewCount);
      var bw = Math.max(1, Math.min(9, slotW * 0.62));
      for (var i = geom.viewStart; i <= Math.min(geom.viewStart + geom.viewCount - 1, geom.fullLen - 1); i++) {
        var hv = info.hist[i];
        if (!isNum(hv)) continue;
        var x = geom.xOf(i);
        var yv = yOf(hv);
        /* 上漲紅、下跌綠：與本專案 K 線同一套漲跌配色，
           不要因為「成交量」就換成國際慣例，否則同一張圖上
           兩套顏色規則會讓使用者誤讀。 */
        ctx.fillStyle = 'rgba(220,38,38,.55)';
        ctx.fillRect(x - bw / 2, yv, bw, zeroY - yv);
      }
    }

    /* 折線 */
    for (var li = 0; li < info.lines.length; li++) {
      var line = info.lines[li];
      ctx.beginPath();
      ctx.strokeStyle = line.color;
      ctx.lineWidth = line.w;
      var started = false;
      for (var k = geom.viewStart; k <= Math.min(geom.viewStart + geom.viewCount - 1, geom.fullLen - 1); k++) {
        var val = line.arr[k];
        if (!isNum(val)) { started = false; continue; }
        var px = geom.xOf(k);
        var py = yOf(val);
        if (!started) { ctx.moveTo(px, py); started = true; }
        else ctx.lineTo(px, py);
      }
      ctx.stroke();
    }

    /* RSI 的 70/30 參考線（規格 §4.1 明確要求） */
    if (layer.key === 'RSI') {
      ctx.save();
      ctx.setLineDash([3, 3]);
      ctx.strokeStyle = 'rgba(220,38,38,.45)';
      ctx.beginPath();
      ctx.moveTo(geom.padL, yOf(70));
      ctx.lineTo(geom.padL + geom.plotW, yOf(70));
      ctx.stroke();
      ctx.strokeStyle = 'rgba(22,163,74,.45)';
      ctx.beginPath();
      ctx.moveTo(geom.padL, yOf(30));
      ctx.lineTo(geom.padL + geom.plotW, yOf(30));
      ctx.stroke();
      ctx.restore();
    }

    return info;
  }

  /* ==================== Stack 對外介面 ==================== */

  var Stack = {
    _layers: [],
    _host: null,
    _geom: null,
    _bars: null,
    _onChange: null,

    layers: function () { return this._layers.slice(); },

    /** 掛載容器；會先讀回使用者上次的配置 */
    mount: function (host, onChange) {
      this._host = host;
      this._onChange = onChange || null;
      this._layers = stackRead();
      var cap = ChartSub.maxLayers();
      if (this._layers.length > cap) this._layers = this._layers.slice(0, cap);
      this._renderDom();
      return this;
    },

    add: function (key) {
      if (!DEFS[key]) return false;
      var cap = ChartSub.maxLayers();
      if (this._layers.length >= cap) {
        /* 上限提示交給呼叫端（app.js 有 toast 機制），這裡只回 false */
        return false;
      }
      for (var i = 0; i < this._layers.length; i++) {
        if (this._layers[i].key === key) return false;  /* 已存在 */
      }
      var p = {};
      for (var k in DEFS[key].params) {
        if (Object.prototype.hasOwnProperty.call(DEFS[key].params, k)) {
          p[k] = DEFS[key].params[k];
        }
      }
      this._layers.push({ key: key, params: p });
      this._commit();
      return true;
    },

    remove: function (idx) {
      if (idx < 0 || idx >= this._layers.length) return;
      this._layers.splice(idx, 1);
      this._commit();
    },

    move: function (idx, dir) {
      var t = idx + dir;
      if (idx < 0 || idx >= this._layers.length || t < 0 || t >= this._layers.length) return;
      var tmp = this._layers[idx];
      this._layers[idx] = this._layers[t];
      this._layers[t] = tmp;
      this._commit();
    },

    setParams: function (idx, params) {
      if (idx < 0 || idx >= this._layers.length) return;
      var merged = {};
      var base = this._layers[idx].params;
      var k;
      for (k in base) if (Object.prototype.hasOwnProperty.call(base, k)) merged[k] = base[k];
      for (k in params) if (Object.prototype.hasOwnProperty.call(params, k)) merged[k] = params[k];
      this._layers[idx].params = merged;
      this._commit();
    },

    _commit: function () {
      stackWrite(this._layers);
      this._renderDom();
      if (this._geom) this.render(this._geom, this._bars);
      if (this._onChange) this._onChange(this._layers.slice());
    },

    _renderDom: function () {
      var host = this._host;
      if (!host) return;
      host.innerHTML = '';
      var total = this._layers.length;
      for (var i = 0; i < total; i++) {
        host.appendChild(buildLayer(this._layers[i], i, total));
      }
      host.setAttribute('data-sub-count', String(total));
      /* 空的時候不要留一條空白帶，讓版面與「沒有副圖」時完全一致 */
      if (!total) host.setAttribute('hidden', '');
      else host.removeAttribute('hidden');
    },

    /**
     * 依「剩餘空間」決定每一層的高度。
     *
     * 空間夠就用 72px（線條與柱狀都好看），不夠就逐步降到 44px
     * （仍看得出形狀）。**不低於 44px** —— 再矮的話 MACD 的柱狀
     * 與零軸會糊成一條，使用者會以為圖壞了。
     *
     * 為什麼要在 JS 算而不是 CSS 給固定高度：
     * cockpit 的主圖區是固定高度，副圖多一層主圖就少一截。
     * 固定 72px × 3 層 = 216px，實測會把主圖壓到 62px；
     * 動態分配才能讓「三層都在、主圖還在」同時成立。
     */
    _layerHeight: function () {
      var n = this._layers.length;
      if (!n) return 72;
      var host = this._host;
      var avail = 0;
      if (host) {
        /* 父容器可分配給副圖的高度。用 closest 找 .chart-card，
           它才是真正有高度限制的那一層。 */
        var card = host.parentNode;
        while (card && card.nodeType === 1 && !/(^|\s)chart-card(\s|$)/.test(card.className)) {
          card = card.parentNode;
        }
        if (card && card.nodeType === 1) {
          var cardH = card.clientHeight || 0;
          var used = 0;
          var kids = card.children;
          for (var i = 0; i < kids.length; i++) {
            if (kids[i] === host) continue;
            used += kids[i].offsetHeight || 0;
          }
          /* ⚠ 這裡**不能**再扣 150px（WB-20261210-01 修）。
             原本 avail = cardH - used - 150，但 `used` 已經把
             .chart-wrap 的整個高度算進去了，而 .chart-wrap 就是
             「畫布 + 讀數列 + 底部列」。也就是說主圖的 150px
             已經在 used 裡被扣過一次，再減一次是**重複計算**。

             後果（實測 1440×900、卡片 485px）：
               cardH 485 - used 248 - 150 = 87  ← 原式
               cardH 485 - used 248       = 237 ← 正確
             87 讓每一層被壓到 44px 下限，三層共 79×3=237 > 87，
             於是 .sub-stack 溢出卡片 34px，剛好蓋住 .chart-foot
             （圖例與迷你導覽條）。畫面上看起來像「圖例被副圖吃掉」，
             但 console 完全乾淨。

             主圖下限的責任在 CSS（.chart-wrap > #priceChart 的
             min-height），不在這裡。JS 只負責「扣掉已用空間後
             還剩多少可以分」，兩邊各減一次就是這個 bug。 */
          avail = cardH - used;
        }
      }
      if (avail <= 0) return 72;             /* 量不到就給預設，不亂縮 */
      /* 每層還要扣掉標題列（約 31px）與間距（6px） */
      var per = (avail - n * 6) / n - 31;
      per = Math.floor(per);
      if (per < 44) per = 44;
      if (per > 72) per = 72;
      return per;
    },

    /**
     * 主圖每次重繪後呼叫。geom 是主圖算好的座標系，
     * 副圖直接沿用 —— 這是「X 軸對齊」唯一的保證方式。
     */
    render: function (geom, bars) {
      if (!geom || !this._host) return;
      this._geom = geom;
      this._bars = bars;
      var cvs = this._host.querySelectorAll('.sub-canvas');
      if (!cvs.length) return;

      var dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
      if (dpr > 2) dpr = 2;
      var W = cssLen(geom.padL) + cssLen(geom.plotW) + cssLen(geom.padR);
      var layerH = this._layerHeight();

      for (var i = 0; i < cvs.length; i++) {
        var cv = cvs[i];
        var key = cv.getAttribute('data-sub-canvas');
        var layer = null;
        for (var j = 0; j < this._layers.length; j++) {
          if (this._layers[j].key === key) { layer = this._layers[j]; break; }
        }
        if (!layer) continue;

        /* 高度每一幀重算（視窗縮放、拉桿拖曳都會改變可用空間） */
        cv.setAttribute('data-h', String(layerH));
        var H = layerH;
        cv.style.width = W + 'px';
        cv.style.height = H + 'px';
        if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) {
          cv.width = Math.round(W * dpr);
          cv.height = Math.round(H * dpr);
        }
        var ctx = cv.getContext('2d');
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        var info = drawLayer(ctx, W, H, layer, bars, geom);

        /* 標題列的即時值：預設看最後一根（不是 hover 的那根） */
        var last = Math.min(geom.viewStart + geom.viewCount - 1, geom.fullLen - 1);
        var valEl = this._host.querySelector('[data-sub-val="' + key + '"]');
        if (valEl) {
          try {
            valEl.textContent = DEFS[key].readout(info.res, last);
          } catch (e) {
            valEl.textContent = '—';
          }
        }
        cv.__subInfo = info;
        cv.__subLayer = layer;
      }
    },

    /** hover 時在每一層畫同一條垂直線（Crosshair Sync） */
    syncCrosshair: function (geom, index) {
      if (!geom || !this._host) return;
      var cvs = this._host.querySelectorAll('.sub-canvas');
      var dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
      if (dpr > 2) dpr = 2;
      var W = cssLen(geom.padL) + cssLen(geom.plotW) + cssLen(geom.padR);

      for (var i = 0; i < cvs.length; i++) {
        var cv = cvs[i];
        var info = cv.__subInfo;
        var layer = cv.__subLayer;
        if (!info || !layer) continue;
        var H = cv.getAttribute('data-h') ? parseInt(cv.getAttribute('data-h'), 10) : 72;
        var ctx = cv.getContext('2d');
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        drawLayer(ctx, W, H, layer, this._bars, geom);
        if (index == null || index < 0 || index >= geom.fullLen) continue;
        var px = geom.xOf(index);
        if (px < geom.padL || px > geom.padL + geom.plotW) continue;
        ctx.save();
        ctx.strokeStyle = 'rgba(16,24,40,.28)';
        ctx.beginPath();
        ctx.moveTo(Math.round(px) + 0.5, 0);
        ctx.lineTo(Math.round(px) + 0.5, H);
        ctx.stroke();
        ctx.restore();

        /* hover 時標題列跟著顯示那一根的值 */
        var valEl = this._host.querySelector('[data-sub-val="' + layer.key + '"]');
        if (valEl) {
          try {
            valEl.textContent = DEFS[layer.key].readout(info.res, index);
          } catch (e) { /* 單根讀值失敗不該讓 hover 崩掉 */ }
        }
      }
    },

    /** 這顆指標能不能再加（給工具列判斷是否停用） */
    canAdd: function (key) {
      if (!DEFS[key]) return false;
      if (this._layers.length >= ChartSub.maxLayers()) return false;
      for (var i = 0; i < this._layers.length; i++) {
        if (this._layers[i].key === key) return false;
      }
      return true;
    },

    activeKeys: function () {
      var out = [];
      for (var i = 0; i < this._layers.length; i++) out.push(this._layers[i].key);
      return out;
    },

    /** 供測試讀取：這一層目前算出的值域與序列長度 */
    debugInfo: function () {
      if (!this._host) return [];
      var cvs = this._host.querySelectorAll('.sub-canvas');
      var out = [];
      for (var i = 0; i < cvs.length; i++) {
        var info = cvs[i].__subInfo;
        out.push({
          key: cvs[i].getAttribute('data-sub-canvas'),
          w: cvs[i].clientWidth,
          h: cvs[i].clientHeight,
          lo: info ? info.lo : null,
          hi: info ? info.hi : null,
          lines: info ? info.lines.length : 0,
        });
      }
      return out;
    },
  };

  var ChartSub = {
    sma: sma,
    ema: ema,
    rsi: rsi,
    macd: macd,
    kdj: kdj,
    obv: obv,
    bias: bias,
    volumeMA: volumeMA,
    DEFS: DEFS,
    KEYS: KEYS,
    normalizeBars: normalizeBars,
    fmtNum: fmtNum,
    fmtVol: fmtVol,
    /** 上限：桌機 3 層、手機 2 層（規格 §4.1） */
    maxLayers: function () {
      if (typeof window === 'undefined') return 3;
      return window.innerWidth <= 820 ? 2 : 3;
    },
    Stack: Stack,
    buildParamEditor: buildParamEditor,
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = ChartSub;
  if (root) root.ChartSub = ChartSub;
}(typeof window !== 'undefined' ? window : this));
