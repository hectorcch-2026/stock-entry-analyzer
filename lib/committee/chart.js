'use strict';

/**
 * 委員會專用 K 線圖產生器（零依賴，輸出 PNG）
 * =============================================
 *
 * ── 為什麼不直接擴充 lib/candle-chart.js ─────────────────
 *
 * 那支檔案是給 Telegram 推播用的，它的版面被 30+ 條幾何斷言鎖死
 * （`tests/candle-chart-unit.cjs`、`tests/candle-event-markers.cjs`）。
 * 為了加「均線 + 成交量 + 見頂見底標記」去動它的繪圖區高度，
 * 會讓一批本來在守護「止賺線畫在正確價格座標」的斷言一起失效。
 * 那是把測試當障礙，不是當護欄。
 *
 * 而且兩者的目的根本不同：
 *   · candle-chart.js 回答「我推薦之後，後來怎麼了」→ 重點是參考線與事件
 *   · 本檔案        回答「現在這張圖長什麼樣」  → 重點是結構與量能
 *
 * 共用的是繪圖原語（lib/png.js 的 rect/hline/dashedH）與字型，
 * 渲染邏輯各自獨立。重複的是排版，不是語意。
 *
 * ── 圖上畫什麼（與 prompts.js 的 CHART_CONTRACT 必須一致）──
 *
 *   ① K 線（紅漲綠跌，華人慣例）
 *   ② 五條均線 MA5/10/20/60/120
 *   ③ 成交量柱（下方獨立區，佔 22% 高度）
 *   ④ 見頂 ▼ / 見底 ▲ 箭頭
 *   ⑤ 支撐壓力虛線
 *   ⑥ 右側價格刻度、底部日期、左上代碼
 *
 * ⚠️ 改這裡的繪製內容時，prompts.js 的 CHART_CONTRACT 文字必須同步改。
 *    否則模型會「看到」我們沒畫的東西——已實測會發生（模型說有均線，
 *    而圖上沒有），這種幻覺會直接變成錯誤的投資判斷。
 *
 * ── 為什麼要 so 在意解析度 ────────────────────────────────
 *
 * 模型讀圖靠的是像素。720×420 的圖上，一根 K 線只有 10px 寬、
 * 均線只有 1px 粗——實測模型認得出「有沒有均線」，但認不出
 * 「MA5 上穿 MA10」。因此本檔案預設 960×560，並把均線畫到 1.5px。
 * 檔案大小仍在 15KB 上下，base64 後約 20KB，對 LLM 不是負擔。
 */

const { encodePNG, createCanvas } = require('../png');

/* ---- 配色（與前端 COLORS 對齊，深色模式不適用——送給模型看的不需要主題） ---- */
const C = {
  bg: { r: 255, g: 255, b: 255 },
  grid: { r: 238, g: 240, b: 243 },
  axis: { r: 145, g: 148, b: 155 },
  text: { r: 55, g: 58, b: 64 },
  up: { r: 209, g: 42, b: 42 },        // 漲：紅
  down: { r: 11, g: 122, b: 68 },      // 跌：綠
  peak: { r: 190, g: 30, b: 45 },      // 見頂：深紅
  trough: { r: 12, g: 110, b: 75 },    // 見底：深綠
  sup: { r: 120, g: 130, b: 145 },     // 支撐：灰
  res: { r: 120, g: 130, b: 145 },     // 壓力：灰
  last: { r: 90, g: 96, b: 110 },      // 現價水平線：深灰
};

/* 五條均線的顏色：刻意選「彼此差異大但不搶 K 線」的色系。
   均線是輔助讀結構用的，不該比 K 線本身更醒目。 */
const MA_COLORS = [
  { period: 5, color: { r: 232, g: 149, b: 42 }, width: 1 },    // 橙
  { period: 10, color: { r: 62, g: 132, b: 200 }, width: 1 },   // 藍
  { period: 20, color: { r: 176, g: 82, b: 176 }, width: 1 },   // 紫
  { period: 60, color: { r: 120, g: 120, b: 125 }, width: 2 },  // 灰（較粗，季線重要）
  { period: 120, color: { r: 60, g: 60, b: 65 }, width: 2 },    // 深灰（半年線）
];

/* ---- 極簡 3x5 點陣字型（與 candle-chart.js 同一套設計，但獨立維護） ---- */
const G = {
  '0': ['111', '101', '101', '101', '111'], '1': ['010', '110', '010', '010', '111'],
  '2': ['111', '001', '111', '100', '111'], '3': ['111', '001', '111', '001', '111'],
  '4': ['101', '101', '111', '001', '001'], '5': ['111', '100', '111', '001', '111'],
  '6': ['111', '100', '111', '101', '111'], '7': ['111', '001', '010', '010', '010'],
  '8': ['111', '101', '111', '101', '111'], '9': ['111', '101', '111', '001', '111'],
  A: ['111', '101', '111', '101', '101'], B: ['110', '101', '110', '101', '110'],
  C: ['011', '100', '100', '100', '011'], D: ['110', '101', '101', '101', '110'],
  E: ['111', '100', '111', '100', '111'], F: ['111', '100', '111', '100', '100'],
  G: ['011', '100', '101', '101', '011'], H: ['101', '101', '111', '101', '101'],
  I: ['111', '010', '010', '010', '111'], J: ['001', '001', '001', '101', '011'],
  K: ['101', '101', '110', '101', '101'], L: ['100', '100', '100', '100', '111'],
  M: ['101', '111', '111', '101', '101'], N: ['110', '101', '101', '101', '101'],
  O: ['111', '101', '101', '101', '111'], P: ['111', '101', '111', '100', '100'],
  Q: ['111', '101', '101', '111', '001'], R: ['111', '101', '110', '101', '101'],
  S: ['011', '100', '010', '001', '110'], T: ['111', '010', '010', '010', '010'],
  U: ['101', '101', '101', '101', '111'], V: ['101', '101', '101', '101', '010'],
  W: ['101', '101', '111', '111', '101'], X: ['101', '101', '010', '101', '101'],
  Y: ['101', '101', '010', '010', '010'], Z: ['111', '001', '010', '100', '111'],
  '.': ['000', '000', '000', '000', '010'], '-': ['000', '000', '111', '000', '000'],
  '/': ['001', '001', '010', '100', '100'], ':': ['000', '010', '000', '010', '000'],
  '+': ['000', '010', '111', '010', '000'], '%': ['101', '001', '010', '100', '101'],
  ' ': ['000', '000', '000', '000', '000'],
  /* 箭頭：見頂▼／見底▲ 在圖上是文字，必須有字型才畫得出來 */
  '^': ['010', '111', '101', '000', '000'],
  v: ['000', '101', '111', '010', '000'],
};

function text(canvas, str, x, y, scale, color) {
  const s = Math.max(1, Math.round(scale));
  let cx = Math.round(x);
  for (const ch of String(str)) {
    const gl = G[ch] || G[' '];
    for (let r = 0; r < 5; r += 1) {
      for (let c2 = 0; c2 < 3; c2 += 1) {
        if (gl[r][c2] === '1') canvas.rect(cx + c2 * s, Math.round(y) + r * s, s, s, color);
      }
    }
    cx += 4 * s;
  }
  return cx - Math.round(x);
}

function textW(str, scale) {
  const s = Math.max(1, Math.round(scale));
  return String(str).length * 4 * s - s;
}

function fmt(v) {
  const n = Number(v);
  if (!isFinite(n)) return '—';
  return Math.abs(n) < 1 ? n.toFixed(3) : n.toFixed(2);
}

function dayLabel(t) {
  if (t == null) return '';
  let d;
  if (typeof t === 'number') d = new Date(t);
  else if (typeof t === 'string' && /^\d{4}-\d{2}-\d{2}/.test(t)) d = new Date(t + 'T00:00:00Z');
  else d = new Date(t);
  if (!isFinite(d.getTime())) return '';
  return `${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCDate()).padStart(2, '0')}`;
}

/**
 * 簡單移動平均。
 *
 * 回傳與 candles 等長的陣列，前 period-1 個為 null。
 * 這裡刻意不用 EMA：圖上要跟前端 MA 對得上，前端畫的是 SMA。
 */
function sma(values, period) {
  const out = new Array(values.length).fill(null);
  if (!(period > 0)) return out;
  let sum = 0;
  for (let i = 0; i < values.length; i += 1) {
    const v = Number(values[i]);
    if (!isFinite(v)) { sum = 0; continue; }
    sum += v;
    if (i >= period) sum -= Number(values[i - period]) || 0;
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

/**
 * 產生委員會用的 K 線圖。
 *
 * @param {object} o
 *   symbol    {string}
 *   candles   [{t,o,h,l,c,v}] 由舊到新
 *   bars      顯示根數（預設 120）
 *   peaks     [{index, price, stage}]   見頂標記（index 為該陣列內的索引）
 *   troughs   [{index, price, stage}]   見底標記
 *   supports  [{price}]
 *   resistances [{price}]
 *   width / height
 * @returns {Buffer} PNG
 */
function renderCommitteeChart(o) {
  const opts = o || {};
  const symbol = String(opts.symbol || '');
  const all = Array.isArray(opts.candles) ? opts.candles.filter(
    (b) => b && isFinite(Number(b.c))
  ) : [];

  const W = opts.width || 960;
  const H = opts.height || 560;

  const PAD_L = 10;
  const PAD_R = 74;
  const PAD_T = 34;
  const PAD_B = 24;
  const VOL_RATIO = 0.22;          // 成交量區佔繪圖高度的比例
  const GAP = 10;                  // K 線區與量能區之間的空隙

  const canvas = createCanvas(W, H, C.bg);

  const plotX = PAD_L;
  const plotY = PAD_T;
  const plotW = W - PAD_L - PAD_R;
  const plotH = H - PAD_T - PAD_B;
  const volH = Math.max(40, Math.round(plotH * VOL_RATIO));
  const priceH = plotH - volH - GAP;

  const want = Math.max(20, Math.min(opts.bars || 120, all.length));
  const bars = all.slice(-want);

  if (bars.length < 5) {
    text(canvas, symbol, PAD_L, 8, 3, C.text);
    text(canvas, 'NO DATA', plotX + 24, plotY + plotH / 2, 3, C.axis);
    return encodePNG(W, H, canvas.raw);
  }

  /* ═══ ① 若要畫均線，必須用「含前面 period 根」的資料算 ═══
     只拿顯示區間算 MA120 的話，前 119 根的均線會是 null——
     圖上就會出現「MA120 只畫了最後一根」的怪象，模型會誤讀成
     「均線剛出現」。必須從 all 切片。 */
  const allCloses = all.map((b) => Number(b.c));
  const maSeries = {};
  for (const m of MA_COLORS) {
    const full = sma(allCloses, m.period);
    maSeries[m.period] = full.slice(-want);
  }

  /* ═══ ② 價格範圍（含均線，否則均線會被裁掉） ═══ */
  let hi = -Infinity;
  let lo = Infinity;
  for (const b of bars) {
    if (isFinite(Number(b.h))) hi = Math.max(hi, Number(b.h));
    if (isFinite(Number(b.l))) lo = Math.min(lo, Number(b.l));
  }
  for (const p of Object.keys(maSeries)) {
    for (const v of maSeries[p]) {
      if (v == null || !isFinite(v)) continue;
      hi = Math.max(hi, v);
      lo = Math.min(lo, v);
    }
  }

  /* 支撐壓力只在不致於壓扁 K 線的前提下納入範圍 */
  const refLines = [];
  for (const s of (Array.isArray(opts.supports) ? opts.supports : [])) {
    const v = Number(s && s.price);
    if (isFinite(v) && v > 0) refLines.push({ v, kind: 'sup' });
  }
  for (const s of (Array.isArray(opts.resistances) ? opts.resistances : [])) {
    const v = Number(s && s.price);
    if (isFinite(v) && v > 0) refLines.push({ v, kind: 'res' });
  }

  if (!isFinite(hi) || !isFinite(lo) || hi <= lo) { hi = lo + 1; }
  const baseSpan = hi - lo;
  const limitHi = hi + baseSpan * 0.30;
  const limitLo = Math.max(0, lo - baseSpan * 0.30);
  for (const r of refLines) {
    if (r.v <= limitHi && r.v >= limitLo) {
      hi = Math.max(hi, r.v);
      lo = Math.min(lo, r.v);
    }
  }
  const span = (hi - lo) || 1;
  hi += span * 0.05;
  lo = Math.max(0, lo - span * 0.05);

  const yOf = (p) => plotY + ((hi - p) / (hi - lo)) * priceH;

  /* ═══ ③ 網格與右側價格刻度 ═══ */
  const GN = 5;
  for (let i = 0; i <= GN; i += 1) {
    const p = lo + ((hi - lo) * i) / GN;
    const y = Math.round(yOf(p));
    canvas.hline(plotX, plotX + plotW - 1, y, C.grid, 1);
    text(canvas, fmt(p), plotX + plotW + 5, y - 2, 1, C.axis);
  }

  /* ═══ ④ K 線 ═══ */
  const slot = plotW / bars.length;
  const bodyW = Math.max(1, Math.floor(slot * 0.60));

  for (let i = 0; i < bars.length; i += 1) {
    const b = bars[i];
    const o2 = Number(b.o);
    const c2 = Number(b.c);
    const h2 = Number(b.h);
    const l2 = Number(b.l);
    const up = c2 >= o2;
    const col = up ? C.up : C.down;
    const cx = Math.round(plotX + slot * (i + 0.5));

    if (isFinite(h2) && isFinite(l2)) {
      canvas.vline(cx, yOf(h2), yOf(l2), col, 1);
    }
    if (isFinite(o2) && isFinite(c2)) {
      const y1 = yOf(o2);
      const y2 = yOf(c2);
      const top = Math.min(y1, y2);
      const bh = Math.max(1, Math.abs(y2 - y1));
      canvas.rect(Math.round(cx - bodyW / 2), Math.round(top), bodyW, Math.round(bh), col);
    }
  }

  /* ═══ ⑤ 五條均線（畫在 K 線之上，才會被看到） ═══ */
  for (const m of MA_COLORS) {
    const seq = maSeries[m.period];
    if (!seq) continue;
    let prevY = null;
    for (let i = 0; i < seq.length; i += 1) {
      const v = seq[i];
      if (v == null || !isFinite(v)) { prevY = null; continue; }
      const y = Math.round(yOf(v));
      const x = Math.round(plotX + slot * (i + 0.5));
      if (prevY != null) {
        // 用垂直與水平的小段拼出斜線（沒有畫線原語時的標準做法）
        const py = prevY;
        const px = x - Math.max(1, Math.round(slot));
        const steps = Math.max(Math.abs(y - py), Math.abs(x - px));
        for (let s2 = 0; s2 <= steps; s2 += 1) {
          const xx = Math.round(px + ((x - px) * s2) / (steps || 1));
          const yy = Math.round(py + ((y - py) * s2) / (steps || 1));
          canvas.rect(xx, yy, 1, m.width, m.color);
        }
      }
      prevY = y;
    }
  }

  /* ═══ ⑥ 支撐壓力虛線 ═══ */
  for (const r of refLines) {
    if (r.v > hi || r.v < lo) continue;
    const y = Math.round(yOf(r.v));
    canvas.dashedH(plotX, plotX + plotW - 1, y, r.kind === 'sup' ? C.sup : C.res, 4, 4, 1);
    const tag = (r.kind === 'sup' ? 'S' : 'R') + fmt(r.v);
    const w = textW(tag, 1);
    canvas.rect(plotX + 2, y - 4, w + 3, 8, C.bg);
    text(canvas, tag, plotX + 3, y - 2, 1, r.kind === 'sup' ? C.sup : C.res);
  }

  /* ═══ ⑦ 見頂 ▼ / 見底 ▲ 標記 ═══
     模型要靠這些箭頭知道「系統認為這裡是頂/底」。
     箭頭畫在該根 K 線的上方（見頂）或下方（見底），並往內偏移
     4px，避免貼邊被裁掉。 */
  const drawMarkers = (list, dir) => {
    if (!Array.isArray(list)) return;
    for (const mk of list) {
      const idx = Number(mk && mk.index);
      if (!isFinite(idx) || idx < 0 || idx >= bars.length) continue;
      const b = bars[idx];
      const cx = Math.round(plotX + slot * (idx + 0.5));
      if (dir === 'peak') {
        const y = Math.round(yOf(Number(b.h))) - 6;
        if (y < plotY - 2) continue;
        text(canvas, 'v', cx - 2, y - 6, 1, C.peak);
        canvas.rect(cx, y - 2, 1, 2, C.peak);
      } else {
        const y = Math.round(yOf(Number(b.l))) + 3;
        if (y > plotY + priceH + 2) continue;
        text(canvas, '^', cx - 2, y, 1, C.trough);
        canvas.rect(cx, y - 2, 1, 2, C.trough);
      }
    }
  };
  // peaks/troughs 的 index 是相對「顯示區間」的；呼叫端負責換算
  drawMarkers(opts.peaks, 'peak');
  drawMarkers(opts.troughs, 'trough');

  /* ═══ ⑧ 成交量區 ═══ */
  const volTop = plotY + priceH + GAP;
  const maxV = Math.max.apply(null, bars.map((x) => Number(x.v) || 0)) || 1;
  for (let i = 0; i < bars.length; i += 1) {
    const v = Number(bars[i].v) || 0;
    const vh = Math.max(0, Math.round((v / maxV) * (volH - 4)));
    const up = Number(bars[i].c) >= Number(bars[i].o);
    const col = up
      ? { r: 209, g: 42, b: 42 }
      : { r: 11, g: 122, b: 68 };
    const cx = Math.round(plotX + slot * (i + 0.5));
    if (vh > 0) canvas.rect(Math.round(cx - bodyW / 2), volTop + volH - vh, bodyW, vh, col);
  }
  canvas.hline(plotX, plotX + plotW - 1, volTop + volH, C.grid, 1);
  text(canvas, 'VOL', plotX + plotW + 5, volTop + 2, 1, C.axis);
  text(canvas, fmt(maxV), plotX + plotW + 5, volTop + volH - 6, 1, C.axis);

  /* ═══ ⑨ 底部日期 ═══ */
  const firstD = dayLabel(bars[0].t);
  const lastD = dayLabel(bars[bars.length - 1].t);
  if (firstD) text(canvas, firstD, plotX, H - PAD_B + 9, 1, C.axis);
  if (lastD) text(canvas, lastD, plotX + plotW - textW(lastD, 1), H - PAD_B + 9, 1, C.axis);

  /* ═══ ⑩ 左上代碼 + 均線圖例 ═══
     圖例很重要：模型要能說出「MA5 在 MA20 上方」就必須知道哪條是哪條。
     只寫 MA5/MA10 在圖上，模型無法對應顏色。 */
  text(canvas, symbol, PAD_L, 6, 2, C.text);
  let lx = PAD_L + textW(symbol, 2) + 14;
  for (const m of MA_COLORS) {
    canvas.rect(lx, 10, 8, m.width + 1, m.color);
    const lab = 'MA' + m.period;
    text(canvas, lab, lx + 11, 8, 1, C.text);
    lx += 11 + textW(lab, 1) + 10;
  }

  /* 現價線 */
  const lastClose = Number(bars[bars.length - 1].c);
  if (isFinite(lastClose) && lastClose >= lo && lastClose <= hi) {
    const y = Math.round(yOf(lastClose));
    canvas.dashedH(plotX, plotX + plotW - 1, y, C.last, 2, 3, 1);
  }

  return encodePNG(W, H, canvas.raw);
}

module.exports = {
  renderCommitteeChart,
  MA_COLORS,
  sma,
};
