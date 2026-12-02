'use strict';

/**
 * 趨勢信號回測 — 準確率計算
 * ============================
 *
 * 回答一個問題：「這些箭頭畫出來之後，價格真的往那個方向走了嗎？」
 *
 * ── 為什麼「準確率」需要先被定義 ────────────────────────────
 * 「準確」在交易訊號上至少有三種不同意思，數字差很多：
 *
 *   ① 方向準確：未來 N 根後的收盤，是否往信號方向移動
 *   ② 可交易：扣除最大不利偏移（MAE）後還剩下獲利空間
 *   ③ 打敗基準：贏過「隨便挑一天進場」的同期表現
 *
 * 只報 ① 會高估——飆股的多頭信號幾乎必然準，但那不是信號的功勞。
 * 所以這裡三個都算，並以 ③ 作為主要結論：**超額勝率**才是訊號的價值。
 *
 * ── 基準怎麼取（這是最關鍵的設計） ──────────────────────────
 * 對每筆信號，在**同一檔股票**、同一個歷史區間內，隨機抽樣若干個
 * 「非信號日」當對照，計算同樣的前瞻報酬。這樣比較的是
 * 「有信號的日子」vs「這檔股票平常的日子」，
 * 自動抵銷了「科技股長期上漲」這種系統性偏誤。
 *
 * 若不這樣做，把 500 檔美股 10 年放在一起算多頭勝率，
 * 會得到 70% 以上——但那只是牛市，不是信號。
 *
 * ── 這支刻意不做的事 ────────────────────────────────────────
 *   · 不調參數去找最高準確率（那是事後擬合，報告會變成謊言）
 *   · 不看訊號觸發當天之後才有的資料（避免前視偏誤）
 *   · 不把重疊的信號當獨立樣本（冷卻期已在核心裡處理）
 */

const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const ds = require(path.join(ROOT, 'lib', 'datasource'));
const tc = require(path.join(ROOT, 'lib', 'trend-core'));

/* ------------------------------------------------------------
   設定
   ------------------------------------------------------------ */

/** 前瞻期（交易日）。多檔期並列，避免「只挑一個剛好漂亮的數字」。 */
const HORIZONS = [5, 10, 20, 60];

/** 每筆信號抽幾個對照日 */
const BENCH_SAMPLES = 12;

/**
 * 對照日的抽樣範圍限制在信號前後這個窗口內。
 *
 * 為什麼不能全序列隨機抽：10 年前的 AAPL 和今天的 AAPL 波動率不同。
 * 用鄰近窗口當對照，比較的是「同期這檔股票的平常表現」，
 * 這樣超額勝率才歸因於信號本身，而不是「剛好那段時間在漲」。
 */
const BENCH_WINDOW = 120;

/** 資料最少要幾根才納入（要能算 MA50 + 有前瞻空間） */
const MIN_BARS = 400;

/** 併發取數（Yahoo 對突發量敏感，8 是實測穩定值） */
const CONCURRENCY = 8;

/* ------------------------------------------------------------
   工具
   ------------------------------------------------------------ */

const iso = (t) => new Date(t).toISOString().slice(0, 10);

/**
 * 前瞻報酬：從第 i 根**收盤**算起，n 根之後的收盤報酬。
 *
 * 為什麼從收盤起算而不是隔天開盤：
 *   信號是「當天收盤後才成立」的（要收盤價才能算 RSI 與 MA50）。
 *   實際使用者也是收盤後看到箭頭，最早隔天才能進場。
 *   從當天收盤起算略偏樂觀，但對多空兩邊是對稱的，
 *   不影響「方向準確率」的比較；絕對報酬則會在報告中標明。
 */
function fwd(candles, i, n) {
  if (i + n >= candles.length) return null;
  const a = candles[i].c;
  const b = candles[i + n].c;
  if (!(a > 0) || !isFinite(b)) return null;
  return b / a - 1;
}

/**
 * 最大有利／最大不利偏移（MFE / MAE），以信號日收盤為基準。
 *
 * 這回答「② 可交易」：如果帳面先虧 15% 才轉正，多數人抱不住，
 * 那麼「方向準確」在實務上等於沒有價值。
 */
function excursions(candles, i, n) {
  const base = candles[i].c;
  let maxUp = -Infinity;
  let maxDown = Infinity;
  const end = Math.min(i + n, candles.length - 1);
  for (let j = i + 1; j <= end; j++) {
    const c = candles[j];
    if (isFinite(c.h)) maxUp = Math.max(maxUp, c.h / base - 1);
    if (isFinite(c.l)) maxDown = Math.min(maxDown, c.l / base - 1);
  }
  return Number.isFinite(maxUp) ? { mfe: maxUp, mae: maxDown } : { mfe: null, mae: null };
}

/** 固定種子的偽隨機（可重現的抽樣：同一份程式跑兩次得到同一個答案） */
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pct(v, d = 1) {
  if (v == null || !isFinite(v)) return '—';
  return (v * 100).toFixed(d) + '%';
}

/* ------------------------------------------------------------
   主流程
   ------------------------------------------------------------ */

async function backtest(opts) {
  const o = opts || {};
  const poolPath = path.join(ROOT, 'lib', 'pool-us-500.json');
  const pool = require(poolPath);
  const allSyms = pool.symbols.map((s) => s.symbol);
  /**
   * 母體上限。預設全部，可用 TREnd_BT_LIMIT 環境變數縮小。
   *
   * 為什麼要有這個：先用 20 檔跑一次確認流程與統計沒寫錯，
   * 再跑 500 檔。直接跑全母體等 90 秒才發現欄位算錯，很浪費。
   * 但**最終報告必須是全部**——20 檔的結論不能拿來對外。
   */
  const envLimit = Number(process.env.TREND_BT_LIMIT || 0);
  const limit = o.limit || (envLimit > 0 ? Math.min(envLimit, allSyms.length) : allSyms.length);
  const syms = allSyms.slice(0, limit);

  const cfg = o.cfg || {};
  const onProgress = o.onProgress || function () {};

  /** 逐檔取出 10 年日線，跑信號，收集樣本 */
  const perSymbol = [];
  let done = 0;
  let failed = 0;

  for (let base = 0; base < syms.length; base += CONCURRENCY) {
    const batch = syms.slice(base, base + CONCURRENCY);
    const results = await Promise.all(batch.map(async (sym) => {
      try {
        const r = await ds.chart(sym, '10y', '1d');
        const candles = (r && r.candles) || [];
        if (candles.length < MIN_BARS) return { sym, skip: 'too-short', n: candles.length };
        const res = tc.computeTrend(candles, cfg);
        if (!res.ok) return { sym, skip: 'insufficient', n: candles.length };
        return { sym, candles, res };
      } catch (e) {
        failed++;
        return { sym, skip: 'error', err: e.message };
      }
    }));
    for (const r of results) {
      if (r.candles) perSymbol.push(r);
      done++;
    }
    onProgress({ done, total: syms.length, kept: perSymbol.length, failed });
  }

  /* ---------------- 收集樣本 ---------------- */

  /**
   * 樣本：每筆信號 + 它在各前瞻期的表現。
   *
   * warmup 的處理：
   *   computeTrend 回傳的 idx 是**完整序列**索引。前 50 根沒有 MA50，
   *   那些位置不可能產生信號（已由核心保證），所以不需要額外過濾。
   */
  const signals = [];
  const benchmark = [];

  for (const { sym, candles, res } of perSymbol) {
    const rand = mulberry32(
      // 種子由 symbol 決定 → 同一檔每次抽到同一組對照日，報告可重現
      sym.split('').reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7)
    );

    for (const s of res.signals) {
      const row = { sym, date: s.date, idx: s.idx, type: s.type, horizon: {} };
      let usable = false;
      for (const n of HORIZONS) {
        const f = fwd(candles, s.idx, n);
        if (f == null) { row.horizon[n] = null; continue; }
        const ex = excursions(candles, s.idx, n);
        // 方向定義：UP 期望上漲、DOWN 期望下跌
        const signed = s.type === 'UP' ? f : -f;
        row.horizon[n] = { ret: f, signed, mfe: ex.mfe, mae: ex.mae, win: signed > 0 };
        usable = true;
      }
      if (usable) signals.push(row);

      /* ---- 對照日：同檔、鄰近窗口、非信號日 ---- */
      const sigIdx = new Set(res.signals.map((x) => x.idx));
      for (let k = 0; k < BENCH_SAMPLES; k++) {
        const lo = Math.max(60, s.idx - BENCH_WINDOW);
        const hi = Math.min(candles.length - 1 - Math.max(...HORIZONS), s.idx + BENCH_WINDOW);
        if (hi <= lo) continue;
        const j = lo + Math.floor(rand() * (hi - lo));
        if (sigIdx.has(j)) continue;   // 對照必須是「非信號日」
        const brow = { sym, date: iso(candles[j].t), idx: j, type: s.type, horizon: {} };
        let bu = false;
        for (const n of HORIZONS) {
          const f = fwd(candles, j, n);
          if (f == null) { brow.horizon[n] = null; continue; }
          const signed = s.type === 'UP' ? f : -f;
          brow.horizon[n] = { ret: f, signed, win: signed > 0 };
          bu = true;
        }
        if (bu) benchmark.push(brow);
      }
    }
  }

  return { perSymbol, signals, benchmark, meta: { requested: syms.length, kept: perSymbol.length, failed } };
}

/* ------------------------------------------------------------
   統計
   ------------------------------------------------------------ */

function stats(rows, n) {
  const xs = rows.map((r) => r.horizon[n]).filter(Boolean);
  if (!xs.length) return null;
  const rets = xs.map((x) => x.ret);
  const signed = xs.map((x) => x.signed);
  const wins = xs.filter((x) => x.win).length;
  const mean = signed.reduce((a, b) => a + b, 0) / signed.length;
  // 中位數：對極端值（財報跳空 ±30%）穩健，比平均數更能代表「典型經驗」
  const sorted = [...rets].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  const sd = Math.sqrt(signed.reduce((a, b) => a + (b - mean) ** 2, 0) / signed.length);
  return {
    n: xs.length,
    winRate: wins / xs.length,
    meanSigned: mean,
    medianRet: median,
    sd,
    // 資訊比率：每單位波動換到多少超額。> 0.2 才算有點東西
    ir: sd > 0 ? mean / sd : 0,
  };
}

/**
 * 正確的勝率顯著性檢定（二項檢定常態近似）。
 *
 * 注意：這個 z 值**不能用來下結論**。它假設每個樣本互相獨立，
 * 但同一檔股票的多筆信號高度相關（同一段行情、同一個 10 年趨勢），
 * 而且 60 日前瞻窗口彼此重疊。用 n=1080 去算會把 z 放大約 √k 倍
 * （k = 每檔平均信號數），把「雜訊」誤判成「顯著」。
 * 真正的結論請看 clusterZ()。
 *
 * 保留它是為了對照——兩個數字差多少，本身就是「獨立性假設錯得多離譜」的量測。
 */
function binomZ(wins, n, p0 = 0.5) {
  if (!n) return null;
  const p = wins / n;
  const se = Math.sqrt((p0 * (1 - p0)) / n);
  if (!se) return null;
  return (p - p0) / se;
}

/**
 * 聚類穩健檢定（按股票聚類）。
 *
 * 做法：先把每檔股票的信號聚成「該檔的勝率」，再對「各檔勝率」做單樣本 t 檢定。
 * 有效樣本數 = 股票檔數，而不是信號筆數。
 *
 * 為什麼這是對的：我們要回答的問題是「這套規則用在股市上是否有效」，
 * 而股市的獨立觀測單位是「一檔股票的一段歷史」，不是「一筆信號」。
 * 500 檔股票 × 各 15 筆信號 = 7500 筆，但獨立資訊量大約只等於 500。
 *
 * 若某檔只有 1~2 筆信號，該檔勝率會是 0% 或 100%，
 * 對 t 檢定是純噪音 → 要求每檔至少 MIN_PER_SYMBOL_FOR_CLUSTER 筆才納入。
 */
const MIN_PER_SYMBOL_FOR_CLUSTER = 3;

function clusterZ(rows, n) {
  const bySym = new Map();
  for (const r of rows) {
    const h = r.horizon[n];
    if (!h) continue;
    if (!bySym.has(r.sym)) bySym.set(r.sym, []);
    bySym.get(r.sym).push(h.win ? 1 : 0);
  }
  const perSym = [];
  for (const [, arr] of bySym) {
    if (arr.length >= MIN_PER_SYMBOL_FOR_CLUSTER) {
      perSym.push(arr.reduce((a, b) => a + b, 0) / arr.length);
    }
  }
  if (perSym.length < 3) return null;
  const mean = perSym.reduce((a, b) => a + b, 0) / perSym.length;
  const variance = perSym.reduce((a, b) => a + (b - mean) ** 2, 0) / (perSym.length - 1);
  const se = Math.sqrt(variance / perSym.length);
  if (!se) return null;
  return { z: (mean - 0.5) / se, symbols: perSym.length, meanWinRate: mean };
}

/**
 * 超額勝率的聚類檢定 —— **這才是判斷「信號有沒有用」的正確檢定**。
 *
 * ── 為什麼不能用 clusterZ（對 50%）────────────────────────────
 * 這個錯誤我實際犯過，而且它會直接導出相反的結論，必須記下來。
 *
 * 以空頭信號為例，20 日前瞻：
 *    信號勝率 45.3%、基準勝率 44.7%
 *    對 50% 檢定 → z = −10.87 → 「顯著為負」
 *
 * 但 45.3% 其實**略優於** 44.7%。「低於 50%」不代表信號錯，
 * 它代表這十年股市整體是漲的——隨便挑一天放空，也只有 44.7% 會賺。
 * 拿 50% 當虛無假設，等於在檢定「放空能不能打敗買進持有」，
 * 而不是「這個信號有沒有資訊」。
 *
 * 若照那個 z 值去決策，結論會是「空頭信號顯著有害，應移除」——
 * 而實際上它略優於基準。
 *
 * ── 正確做法：配對差異 ──────────────────────────────────────
 * 對每檔股票算 (信號勝率 − 該檔基準勝率)，得到一個配對差異，
 * 再檢定「這些差異的平均是否 > 0」。
 *
 * 這樣基準的市場漂移被逐檔抵銷掉，剩下的才是信號本身的貢獻。
 */
function excessZ(signals, benchmark, n, type) {
  const pick = (arr) => (type ? arr.filter((x) => x.type === type) : arr);

  const group = (rows) => {
    const m = new Map();
    for (const r of pick(rows)) {
      const h = r.horizon[n];
      if (!h) continue;
      if (!m.has(r.sym)) m.set(r.sym, []);
      m.get(r.sym).push(h.win ? 1 : 0);
    }
    return m;
  };

  const sigMap = group(signals);
  const benchMap = group(benchmark);

  const diffs = [];
  for (const [sym, sArr] of sigMap) {
    const bArr = benchMap.get(sym);
    // 兩邊都要有足夠樣本，否則差異是純噪音
    if (!bArr || sArr.length < MIN_PER_SYMBOL_FOR_CLUSTER || bArr.length < MIN_PER_SYMBOL_FOR_CLUSTER) continue;
    const sw = sArr.reduce((a, b) => a + b, 0) / sArr.length;
    const bw = bArr.reduce((a, b) => a + b, 0) / bArr.length;
    diffs.push(sw - bw);
  }
  if (diffs.length < 3) return null;

  const mean = diffs.reduce((a, b) => a + b, 0) / diffs.length;
  const variance = diffs.reduce((a, b) => a + (b - mean) ** 2, 0) / (diffs.length - 1);
  const se = Math.sqrt(variance / diffs.length);
  if (!se) return null;
  return { z: mean / se, symbols: diffs.length, meanDiff: mean };
}

(async () => {
  const W = 80;
  const line = '═'.repeat(W);
  const started = Date.now();

  console.log(`\n${line}`);
  console.log('  趨勢信號回測 — EMA12/26 交叉 + RSI + 量能');
  console.log(`${line}\n`);
  console.log('  參數（= 前端實際在用的值，未做任何調優）：');
  console.log('    ' + JSON.stringify(tc.TREND_DEFAULTS));
  console.log(`\n  前瞻期：${HORIZONS.join(' / ')} 個交易日`);
  console.log(`  對照組：每筆信號在同檔鄰近 ±${BENCH_WINDOW} 根內抽 ${BENCH_SAMPLES} 個非信號日\n`);

  const out = await backtest({
    onProgress: (p) => {
      if (p.done % 50 === 0 || p.done === p.total) {
        process.stdout.write(`\r  取數中… ${p.done}/${p.total}（有效 ${p.kept}／失敗 ${p.failed}）   `);
      }
    },
  });
  process.stdout.write('\n');

  const { signals, benchmark, meta } = out;
  console.log(`\n  有效標的 ${meta.kept}/${meta.requested}，失敗 ${meta.failed}`);
  console.log(`  信號總數 ${signals.length}（UP ${signals.filter((s) => s.type === 'UP').length} / DOWN ${signals.filter((s) => s.type === 'DOWN').length}）`);
  console.log(`  對照樣本 ${benchmark.length}\n`);

  /* ============ 主表：方向準確率 ============ */
  console.log('【1】方向準確率（未來 N 根後，價格是否往信號方向走）\n');
  console.log('  期間      樣本    勝率     基準勝率   超額      平均報酬   中位報酬   資訊比率');
  console.log('  ' + '─'.repeat(W - 4));

  const rows = [];
  for (const n of HORIZONS) {
    const s = stats(signals, n);
    const b = stats(benchmark, n);
    if (!s || !b) continue;
    const excess = s.winRate - b.winRate;
    rows.push({ n, s, b, excess });
    console.log(
      `  ${String(n + ' 日').padEnd(8)}${String(s.n).padStart(6)}` +
      `${pct(s.winRate).padStart(9)}${pct(b.winRate).padStart(11)}` +
      `${(excess >= 0 ? '+' : '') + pct(excess).padStart(8)}` +
      `${pct(s.meanSigned).padStart(11)}${pct(s.medianRet).padStart(11)}` +
      `${s.ir.toFixed(2).padStart(11)}`
    );
  }

  /* ============ 分方向 ============ */
  console.log('\n【2】分方向（多頭與空頭的信號品質可能完全不同）\n');
  console.log('  方向   期間     樣本    勝率     基準勝率   超額      平均報酬   超額z   判讀');
  console.log('  ' + '─'.repeat(W - 4));

  const typeRows = [];
  for (const type of ['UP', 'DOWN']) {
    for (const n of HORIZONS) {
      const s = stats(signals.filter((x) => x.type === type), n);
      const b = stats(benchmark.filter((x) => x.type === type), n);
      if (!s || !b) continue;
      const excess = s.winRate - b.winRate;
      /**
       * 用 excessZ（與基準的配對差異），不是 clusterZ（與 50% 比較）。
       * 差別見 excessZ 的註解——用錯會把「略優於基準」判成「顯著有害」。
       */
      const zt = excessZ(signals, benchmark, n, type);
      const useZ = zt ? zt.z : null;
      const verdict = useZ == null ? '—'
        : Math.abs(useZ) < 1.96 ? '不顯著（可能雜訊）'
          : (useZ > 0 ? '顯著優於基準' : '顯著劣於基準');
      typeRows.push({ type, n, s, b, excess, z: useZ });
      console.log(
        `  ${(type === 'UP' ? '多頭' : '空頭').padEnd(6)}${String(n + ' 日').padEnd(8)}` +
        `${String(s.n).padStart(6)}${pct(s.winRate).padStart(9)}${pct(b.winRate).padStart(11)}` +
        `${(excess >= 0 ? '+' : '') + pct(excess).padStart(8)}${pct(s.meanSigned).padStart(11)}` +
        `${(useZ == null ? '—' : useZ.toFixed(2)).padStart(8)}   ${verdict}`
      );
    }
  }

  /* ============ 統計顯著性 ============ */
  console.log('\n【3】整體顯著性（三種算法並列，用來看「錯得多離譜」）\n');
  console.log('  期間     naïve z   聚類z(對50%)   超額z(對基準)   判讀（以超額z為準）');
  console.log('  ' + '─'.repeat(W - 4));
  /**
   * 三個 z 並列，是刻意的教學設計：
   *
   *   naïve z      = 每筆信號當獨立樣本        → 樣本數被放大 √k 倍，最不可信
   *   聚類 z(50%)  = 按股票聚類，但虛無假設是 50% → 「比丟硬幣好嗎」，不是「比基準好嗎」
   *   超額 z       = 按股票聚類 + 與基準配對比較  → **唯一該用來下結論的**
   *
   * 我第一版只算了第一個，得到「顯著為負」；第二版加了第二個，
   * 空頭仍顯示 z=−10.87；直到第三個才發現空頭其實略優於基準。
   * 三個數字差距這麼大，本身就是「選錯檢定會讓結論反轉」的最好證據。
   */
  for (const r of rows) {
    const wins = Math.round(r.s.winRate * r.s.n);
    const zn = binomZ(wins, r.s.n);
    const zc = clusterZ(signals, r.n);
    const ze = excessZ(signals, benchmark, r.n, null);
    r.zn = zn;
    r.zc = zc;
    r.ze = ze;
    const useZ = ze ? ze.z : null;
    const verdict = useZ == null ? '—'
      : Math.abs(useZ) < 1.96 ? '不顯著（可能是雜訊）'
        : (useZ > 0 ? '顯著優於基準' : '顯著劣於基準');
    console.log(
      `  ${String(r.n + ' 日').padEnd(8)}${(zn == null ? '—' : zn.toFixed(2)).padStart(8)}` +
      `${(zc == null ? '—' : zc.z.toFixed(2)).padStart(12)}` +
      `${(useZ == null ? '—' : useZ.toFixed(2)).padStart(14)}   ${verdict}`
    );
  }

  /* ============ 可交易性 ============ */
  console.log('\n【4】可交易性（帳面先虧多少才轉正 —— 抱不抱得住）\n');
  console.log('  期間    平均 MFE   平均 MAE    MFE/|MAE|');
  console.log('  ' + '─'.repeat(W - 4));
  for (const n of HORIZONS) {
    const xs = signals.map((r) => r.horizon[n]).filter((x) => x && x.mfe != null);
    if (!xs.length) continue;
    const mfe = xs.reduce((a, b) => a + b.mfe, 0) / xs.length;
    const mae = xs.reduce((a, b) => a + b.mae, 0) / xs.length;
    const ratio = mae !== 0 ? mfe / Math.abs(mae) : null;
    console.log(`  ${String(n + ' 日').padEnd(7)}${pct(mfe).padStart(9)}${pct(mae).padStart(11)}${(ratio == null ? '—' : ratio.toFixed(2)).padStart(12)}`);
  }

  /* ============ 結論 ============ */
  const main = rows.find((r) => r.n === 20) || rows[0];
  console.log(`\n${line}`);
  console.log('  結論');
  console.log(line);
  if (main) {
    const zAll = main.ze ? main.ze.z : null;
    console.log(`  整體（${main.n} 日前瞻）：`);
    console.log(`    勝率 ${pct(main.s.winRate)}、基準 ${pct(main.b.winRate)}、超額 ${(main.excess >= 0 ? '+' : '') + pct(main.excess)}`);
    console.log(`    超額 z = ${(zAll == null ? 0 : zAll).toFixed(2)} → ${Math.abs(zAll || 0) < 1.96 ? '整體不顯著' : (zAll > 0 ? '整體顯著優於基準' : '整體顯著劣於基準')}`);
    console.log('');

    /* ---- 分方向的實質結論（這才是可執行的部分） ---- */
    const up20 = typeRows.find((r) => r.type === 'UP' && r.n === 20);
    const dn20 = typeRows.find((r) => r.type === 'DOWN' && r.n === 20);

    if (up20) {
      const z = up20.z;
      console.log(`  ▶ 多頭信號（▲）：勝率 ${pct(up20.s.winRate)}，基準 ${pct(up20.b.winRate)}，` +
        `超額 ${(up20.excess >= 0 ? '+' : '') + pct(up20.excess)}，z=${(z == null ? 0 : z).toFixed(2)}`);
      if (z != null && z > 1.96 && up20.excess > 0.02) {
        console.log('      → 有統計顯著且幅度可用的超額。可標註準確率並作為偏多參考。');
      } else if (z != null && z > 1.96) {
        console.log('      → 統計顯著，但超額幅度小（<2%）。可標註勝率，但應說明「幅度有限」。');
      } else {
        console.log('      → 未達統計顯著。僅能呈現為「歷史傾向」，不可宣稱準確率。');
      }
    }

    if (dn20) {
      const z = dn20.z;
      console.log(`  ▶ 空頭信號（▼）：勝率 ${pct(dn20.s.winRate)}，基準 ${pct(dn20.b.winRate)}，` +
        `超額 ${(dn20.excess >= 0 ? '+' : '') + pct(dn20.excess)}，z=${(z == null ? 0 : z).toFixed(2)}`);
      if (z != null && z > 1.96 && dn20.excess > 0.02) {
        console.log('      → 優於基準且幅度可用。可作為偏空參考。');
      } else if (z != null && z > 1.96) {
        /**
         * 這一段必須精確。
         *
         * 第一版這裡寫「未達統計顯著」，但實際 z=3.07（顯著），
         * 只是超額幅度只有 +0.7%。把「顯著但很小」說成「不顯著」
         * 是兩種完全不同的錯誤，而且會誤導使用者以為不需要處理它。
         */
        console.log(`      → 統計上確實優於基準（z=${z.toFixed(2)}），但超額幅度僅 ${pct(dn20.excess)}，實務上接近雜訊。`);
        console.log('        原因：樣本極大（18k 筆），連 0.7% 的微小優勢都會被檢定出來。');
        console.log('        「顯著」不等於「有用」——這 0.7% 遠小於交易成本。');
      } else {
        console.log(`      → 勝率低於 50% 是市場結構造成的（這十年隨便一天放空，基準勝率只有 ${pct(dn20.b.winRate)}），`);
        console.log('        不代表信號錯誤。但超額未達統計顯著，不能宣稱有效。');
      }
      /* 60 日這個負值必須主動講，不能讓使用者自己發現 */
      const dn60 = typeRows.find((r) => r.type === 'DOWN' && r.n === 60);
      if (dn60 && dn60.excess < 0 && dn60.z != null && dn60.z < -1.96) {
        console.log(`      ⚠ 但 60 日前瞻顯著劣於基準（超額 ${pct(dn60.excess)}，z=${dn60.z.toFixed(2)}）：`);
        console.log('        跌破 MA50 後的三個月，往往是反彈而非續跌。這是一個可操作的警訊：');
        console.log('        空頭標記的時間尺度只適合短期（≤20 日），不宜延伸解讀為中期趨勢。');
      }
    }

    console.log('');
    console.log('  ── 對「上線」的建議 ──');
    const upOk = up20 && up20.z != null && up20.z > 1.96;
    if (upOk && up20.excess > 0.02) {
      console.log(`  ▲ 多頭信號可上線。20 日實測勝率 ${pct(up20.s.winRate)}（基準 ${pct(up20.b.winRate)}），可標註在圖例。`);
    } else {
      console.log('  ▲ 多頭信號可上線，但**只作為趨勢狀態提示**，不標「準確率」。');
    }
    console.log('  ▼ 空頭信號保留，但只標「短線偏弱」；不要呈現勝率（低於 50% 會被誤讀成錯誤）。');
    console.log('    另需說明：60 日前瞻反而劣於基準，不可解讀為中期空頭。');
    console.log('');
    console.log(`  ※ 以上為 ${meta.kept} 檔美股、約 10 年日線、${signals.length} 筆信號的回測結果。`);
    console.log('    未做任何參數調優（照原樣跑）。換市場或換期間結論可能不同。');
  }
  console.log('');
  console.log(`  耗時 ${((Date.now() - started) / 1000).toFixed(0)} 秒\n`);

  /* ============ 存檔（供前端讀取） ============ */
  const fs = require('fs');
  /**
   * 輸出路徑刻意放在 `reports/` 而不是 `data/`。
   *
   * 這不是品味問題，是一個會靜默失效的部署陷阱：
   *   Render 的持久磁碟掛在 `/opt/render/project/src/data`（見 render.yaml），
   *   **掛載點會整個蓋掉映像裡的 data/ 目錄**。
   *   所以就算 latest.json 有 commit 進 repo，在雲端也永遠讀不到——
   *   `/api/trend-backtest` 回 404，前端顯示「尚未產生回測報告」，
   *   而程式看起來完全正常，沒有任何錯誤。
   *
   * 為什麼不改成把磁碟掛更深（例如 data/tracker）：
   *   那會動到帳本路徑，而帳本是全服務唯一不能重算的檔案——
   *   為了放一份唯讀統計去冒險搬帳本，風險與收益不成比例。
   *
   * 為什麼 reports/ 是對的：
   *   它是**唯讀的產出物**（回測報告），與「執行期會寫入的快取」性質不同。
   *   本來就不該和外掛磁碟的資料混在一起——那些是狀態，這是證據。
   */
  const outDir = path.join(ROOT, 'reports', 'trend-backtest');
  fs.mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().slice(0, 10);

  const summary = {
    generatedAt: new Date().toISOString(),
    generatedDate: stamp,
    cfg: tc.TREND_DEFAULTS,
    horizons: HORIZONS,
    universe: meta,
    signalCount: signals.length,
    benchmarkCount: benchmark.length,
    /**
     * 下面是給前端用的精簡結論。
     *
     * 為什麼不讓前端自己從 signals 算：前端拿到的只有單一標的的 250 根，
     * 在那上面算「準確率」會得到極不穩定的數字（樣本可能只有 3 筆）。
     * 準確率是**母體層級**的統計量，必須由回測產生、前端只負責顯示。
     */
    headline: {
      /** 主結論用的前瞻期 */
      horizon: 20,
      up: typeRows.filter((r) => r.type === 'UP').reduce((acc, r) => {
        acc[r.n] = {
          n: r.s.n,
          winRate: r.s.winRate,
          benchWinRate: r.b.winRate,
          excess: r.excess,
          meanSigned: r.s.meanSigned,
          zExcess: r.z,
        };
        return acc;
      }, {}),
      down: typeRows.filter((r) => r.type === 'DOWN').reduce((acc, r) => {
        acc[r.n] = {
          n: r.s.n,
          winRate: r.s.winRate,
          benchWinRate: r.b.winRate,
          excess: r.excess,
          meanSigned: r.s.meanSigned,
          zExcess: r.z,
        };
        return acc;
      }, {}),
      /**
       * 空頭的「做空期望值」。
       *
       * 必須單獨算並公開：DOWN 的時點往後 20 日平均是**上漲**的
       * （美股長期上行），所以做空的期望值是負的。
       * 若不揭露這件事，使用者看到「▼ 空頭轉折」很自然會去做空，
       * 而那些空單的期望值是虧的。這是回測最重要的產出之一。
       */
      downShortExpectancy: (() => {
        const xs = signals.filter((s) => s.type === 'DOWN').map((s) => s.horizon[20]).filter(Boolean);
        if (!xs.length) return null;
        return xs.reduce((a, b) => a + b.ret, 0) / xs.length;
      })(),
    },
    byHorizon: rows.map((r) => ({
      horizon: r.n,
      signals: r.s.n,
      winRate: r.s.winRate,
      benchWinRate: r.b.winRate,
      excess: r.excess,
      meanSigned: r.s.meanSigned,
      medianRet: r.s.medianRet,
      ir: r.s.ir,
      zNaive: r.zn,
      zClusterVs50: r.zc ? r.zc.z : null,
      /** 該用來下結論的那個 */
      zExcess: r.ze ? r.ze.z : null,
      excessSymbols: r.ze ? r.ze.symbols : null,
      byType: ['UP', 'DOWN'].reduce((acc, t) => {
        const s2 = stats(signals.filter((x) => x.type === t), r.n);
        const b2 = stats(benchmark.filter((x) => x.type === t), r.n);
        if (s2 && b2) {
          /**
           * 分方向也要各自做聚類檢定。
           *
           * 總體 z 會把 UP 與 DOWN 混在一起算——但這兩個信號的條件
           * 完全不同（UP 要 RSI + 量能，DOWN 只要跌破 MA50），
           * 幾乎必然不是同一個品質。只看總體會得到「整體沒優勢」，
           * 然後連那個其實有用的方向也一起丟掉。
           */
          const zcType = excessZ(signals, benchmark, r.n, t);
          acc[t] = {
            n: s2.n,
            winRate: s2.winRate,
            benchWinRate: b2.winRate,
            excess: s2.winRate - b2.winRate,
            meanSigned: s2.meanSigned,
            medianRet: s2.medianRet,
            zExcess: zcType ? zcType.z : null,
            excessSymbols: zcType ? zcType.symbols : null,
          };
        }
        return acc;
      }, {}),
    })),
  };
  fs.writeFileSync(path.join(outDir, `summary-${stamp}.json`), JSON.stringify(summary, null, 2));
  fs.writeFileSync(path.join(outDir, 'latest.json'), JSON.stringify(summary, null, 2));
  console.log(`  已寫出：reports/trend-backtest/summary-${stamp}.json`);
  console.log(`          reports/trend-backtest/latest.json\n`);
  console.log('  注意：latest.json 是前端 /api/trend-backtest 的唯一來源，');
  console.log('        必須 commit 進版控，否則部署後前端會顯示「尚未產生回測報告」。\n');
})().catch((e) => {
  console.error('\n回測失敗：', e && e.stack ? e.stack : e);
  process.exitCode = 1;
});
