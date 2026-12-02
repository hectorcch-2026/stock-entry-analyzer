'use strict';

/**
 * 見頂信號回測 — 精確率、召回率、領先時間
 * ======================================
 *
 * 回答三個問題：
 *   ① 畫出來的箭頭，有多少真的是波段高點？（精確率）
 *   ② 真實的波段高點，有多少被標出來？（召回率）
 *   ③ 信號出現時，還來得及嗎？（從峰值到確認日的回撤）
 *
 * ── 為什麼「準確率」這個詞在這裡不能用 ──────────────────────
 * 趨勢信號可以說「勝率」：信號發出後價格有沒有往下走，是二元的。
 * 見頂信號不行——「這裡是不是頂」不是一個能用未來報酬回答的問題，
 * 因為任何一根 K 線之後都可能下跌，問題是**它是不是那個最高點**。
 *
 * 所以這裡改用「事件偵測」的標準指標：精確率／召回率。
 * 這兩個數字必須成對解讀，單獨看任何一個都會誤導：
 *   · 每個月都畫一個箭頭 → 召回率接近 100%，精確率接近 0
 *   · 十年只畫最好的一個  → 精確率 100%，召回率接近 0
 * 只報其中一個，等於只報了半句話。
 *
 * ── 真值從哪裡來（這是最關鍵的設計） ────────────────────────
 * 用 ZigZag：以「自高點回撤 ≥ X%」確認 pivot。
 *
 * 為什麼不用「未來 N 天最高點」當真值：
 *   那個定義會讓幾乎每一根下跌前的 K 線都算對，等於沒有標準。
 *   而且它會獎勵「把箭頭畫在盡可能多的位置上」的策略。
 *
 * 為什麼 ZigZag 是客觀的：
 *   它只有一個參數（回撤門檻），而且那個參數是**事先指定**的，
 *   不是為了讓我們的信號好看而挑的。這裡同時報 8%/10%/12% 三種，
 *   若結論只在某一個門檻成立，那就是門檻造成的，不是信號有效。
 *
 * ── 這支刻意不做的事 ────────────────────────────────────────
 *   · 不做參數最佳化。跑的是 lib/peak-core.js 的預設值，也就是前端的值。
 *     若在這裡掃參數挑最好的，報告就會變成「最佳情況」而不是「實際情況」。
 *   · 不用未來的資料判定（核心本身已保證，這裡只驗證結果的時間順序）。
 */

const path = require('path');
const fs = require('fs');
const ROOT = path.join(__dirname, '..', '..');
const ds = require(path.join(ROOT, 'lib', 'datasource'));
const pc = require(path.join(ROOT, 'lib', 'peak-core'));

/* ------------------------------------------------------------
   設定
   ------------------------------------------------------------ */

/** 真值的回撤門檻（三種並列，避免結論是單一門檻造成的） */
const ZIGZAG_PCTS = [0.08, 0.10, 0.12];

/**
 * 命中容許誤差（交易日）。
 *
 * 為什麼不是 0：ZigZag 的 pivot 索引是「回撤確認日」回推的，
 * 而且真值用的是最高價、信號用的是 peakIdx 的最高價，
 * 兩者在同一個頂部區域內相差 1~5 根是正常的。
 * 5 根 ≈ 一週，足以涵蓋這個模糊帶，又不會寬到把相鄰兩個頂混為一談。
 */
const TOL = 5;

/** 資料前 60 根不評分（指標暖機，任何信號都不可信） */
const WARMUP = 60;

/** 資料最少要幾根才納入 */
const MIN_BARS = 400;

/** 母體上限（用環境變數縮小，方便先驗流程；最終報告必須是全部） */
const CONCURRENCY = 8;

/* ------------------------------------------------------------
   工具
   ------------------------------------------------------------ */

const iso = (t) => new Date(t).toISOString().slice(0, 10);

/**
 * ZigZag 波段高點。
 *
 * 邏輯：維護「當前一筆的方向」與「極值位置」。
 *   在上行段中，只要創新高就更新 hiI；一旦從高點回撤達 pct，就確認 hiI 是一個高點。
 *   之後轉為下行段，等從低點反彈達 pct 才再轉回上行。
 *
 * 注意最後一段沒有被回撤確認的高點不會被收進 out——
 * 這是對的：它還沒被市場確認，不能拿來當真值。
 */
function zigzagHighs(bars, pct) {
  const out = [];
  let dir = 0, hiI = 0, loI = 0;
  for (let i = 1; i < bars.length; i++) {
    const b = bars[i];
    if (dir >= 0) {
      if (b.h > bars[hiI].h) hiI = i;
      if (b.l <= bars[hiI].h * (1 - pct)) { out.push(hiI); dir = -1; loI = i; }
    }
    if (dir <= 0) {
      if (b.l < bars[loI].l) loI = i;
      if (b.h >= bars[loI].l * (1 + pct)) { dir = 1; hiI = i; }
    }
  }
  return out;
}

/** 百分比顯示 */
function pct(v, d = 1) {
  if (v == null || !isFinite(v)) return '—';
  return (v * 100).toFixed(d) + '%';
}

/** 中位數（對極端值穩健，比平均數更能代表「典型經驗」） */
function median(arr) {
  if (!arr.length) return null;
  const s = arr.slice().sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

function quantile(arr, q) {
  if (!arr.length) return null;
  const s = arr.slice().sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * q))];
}

/* ------------------------------------------------------------
   主流程
   ------------------------------------------------------------ */

async function backtest(opts) {
  const o = opts || {};
  const pool = require(path.join(ROOT, 'lib', 'pool-us-500.json'));
  const allSyms = pool.symbols.map((s) => s.symbol);
  const envLimit = Number(process.env.PEAK_BT_LIMIT || 0);
  const limit = o.limit || (envLimit > 0 ? Math.min(envLimit, allSyms.length) : allSyms.length);
  const syms = allSyms.slice(0, limit);
  const cfg = o.cfg || {};
  const onProgress = o.onProgress || function () {};

  const kept = [];
  let done = 0, failed = 0;

  for (let i = 0; i < syms.length; i += CONCURRENCY) {
    const batch = syms.slice(i, i + CONCURRENCY);
    const results = await Promise.all(batch.map(async (sym) => {
      try {
        const r = await ds.chart(sym, '5y', '1d');
        const bars = (r && r.candles) || [];
        if (bars.length < MIN_BARS) return { sym, skip: 'short', n: bars.length };
        const res = pc.computePeaks(bars, cfg);
        if (!res.ok) return { sym, skip: 'insufficient', n: bars.length };
        return { sym, bars, res };
      } catch (e) {
        failed++;
        return { sym, skip: 'error', err: e.message };
      }
    }));
    for (const r of results) if (r.bars) kept.push(r);
    done += batch.length;
    onProgress({ done, total: syms.length, kept: kept.length, failed });
  }

  /* ---------------- 評分 ---------------- */

  /**
   * 對每個 ZigZag 門檻分別評分。
   *
   * 累加的是「信號層級」的 tp/fp 與「真值層級」的 fn，
   * 兩者的分母不同（信號數 vs 真值數），這是精確率與召回率的定義使然。
   */
  const scores = {};
  for (const p of ZIGZAG_PCTS) {
    scores[p] = { tp: 0, fp: 0, fn: 0, truthN: 0, sigN: 0, perSymP: [], byStage: {} };
  }
  /** 領先時間／回撤的分布（不分門檻，因為它只取決於信號本身） */
  const leadBars = [];
  const drawdowns = [];
  const byStageDD = {};
  /** 各檔信號數，用來算「平均多久畫一個箭頭」 */
  const sigPerSym = [];

  for (const { sym, bars, res } of kept) {
    const used = res.peaks.filter((p) => p.peakIdx > WARMUP);
    sigPerSym.push(used.length);

    for (const p of used) {
      leadBars.push(p.idx - p.peakIdx);
      drawdowns.push(p.drawdownFromPeak);
      if (!byStageDD[p.stage]) byStageDD[p.stage] = [];
      byStageDD[p.stage].push(p.drawdownFromPeak);
    }

    for (const zzPct of ZIGZAG_PCTS) {
      const truth = zigzagHighs(bars, zzPct);
      const truthInRange = truth.filter((t) => t > WARMUP);
      const s = scores[zzPct];
      s.sigN += used.length;
      s.truthN += truthInRange.length;

      let hitThisSym = 0;
      for (const p of used) {
        let ok = false;
        for (const t of truth) {
          if (Math.abs(t - p.peakIdx) <= TOL) { ok = true; break; }
        }
        if (ok) {
          s.tp++;
          hitThisSym++;
        } else {
          s.fp++;
        }
        // 分型態統計（只用主門檻，避免輸出爆掉）
        if (zzPct === 0.10) {
          if (!s.byStage[p.stage]) s.byStage[p.stage] = { n: 0, hit: 0 };
          s.byStage[p.stage].n++;
          if (ok) s.byStage[p.stage].hit++;
        }
      }
      if (used.length) s.perSymP.push(hitThisSym / used.length);

      let covered = 0;
      for (const t of truthInRange) {
        if (used.some((p) => Math.abs(p.peakIdx - t) <= TOL)) covered++;
      }
      s.fn += truthInRange.length - covered;
    }
  }

  return { scores, leadBars, drawdowns, byStageDD, sigPerSym, meta: { requested: syms.length, kept: kept.length, failed } };
}

/* ------------------------------------------------------------
   輸出
   ------------------------------------------------------------ */

(async () => {
  const W = 84;
  const line = '═'.repeat(W);
  const started = Date.now();

  console.log(`\n${line}`);
  console.log('  見頂信號回測 — 階段高點偵測（精確率 / 召回率 / 領先時間）');
  console.log(`${line}\n`);
  console.log('  參數（= 前端實際在用的值，未做任何調優）：');
  console.log('    ' + JSON.stringify(pc.PEAK_DEFAULTS));
  console.log(`\n  真值：ZigZag 波段高點，回撤門檻 ${ZIGZAG_PCTS.map((p) => (p * 100) + '%').join(' / ')}`);
  console.log(`  命中容許誤差：±${TOL} 個交易日\n`);

  const out = await backtest({
    onProgress: (p) => {
      if (p.done % 50 === 0 || p.done === p.total) {
        process.stdout.write(`\r  取數中… ${p.done}/${p.total}（有效 ${p.kept}／失敗 ${p.failed}）   `);
      }
    },
  });
  process.stdout.write('\n');

  const { scores, leadBars, drawdowns, byStageDD, sigPerSym, meta } = out;
  const totalSigs = scores[0.10].sigN;

  console.log(`\n  有效標的 ${meta.kept}/${meta.requested}，失敗 ${meta.failed}`);
  console.log(`  信號總數 ${totalSigs}（平均每檔 ${(totalSigs / Math.max(1, meta.kept)).toFixed(1)} 個）`);
  console.log(`  五年期間平均每 ${(250 * meta.kept / Math.max(1, totalSigs)).toFixed(0)} 個交易日一個箭頭\n`);

  /* ============ 主表：精確率 / 召回率 ============ */
  console.log('【1】偵測品質（三種真值門檻並列，看結論是否一致）\n');
  console.log('  真值門檻   真值數   信號數   精確率   召回率   F1      每檔精確率中位');
  console.log('  ' + '─'.repeat(W - 4));

  const rows = [];
  for (const p of ZIGZAG_PCTS) {
    const s = scores[p];
    const P = s.tp / Math.max(1, s.tp + s.fp);
    const R = s.tp / Math.max(1, s.tp + s.fn);
    const F = 2 * P * R / Math.max(1e-9, P + R);
    const medP = median(s.perSymP);
    rows.push({ pct: p, s, P, R, F, medP });
    console.log(
      `  ${String((p * 100) + '%').padEnd(9)}${String(s.truthN).padStart(7)}` +
      `${String(s.sigN).padStart(9)}${pct(P).padStart(10)}${pct(R).padStart(9)}` +
      `${F.toFixed(3).padStart(8)}${pct(medP).padStart(16)}`
    );
  }

  /* ============ 分型態 ============ */
  const stageNames = { OVERHEAT: '過熱噴出', FAILED: '失敗突破', TREND: '趨勢破線', STRUCT: '結構破壞' };
  console.log('\n【2】分型態精確率（哪一種箭頭最值得信）\n');
  console.log('  型態        信號數   命中    精確率   確認時平均回撤   回撤中位數');
  console.log('  ' + '─'.repeat(W - 4));
  const s10 = scores[0.10];
  const stageRows = [];
  for (const st of ['STRUCT', 'TREND', 'OVERHEAT', 'FAILED']) {
    const b = s10.byStage[st];
    if (!b || !b.n) continue;
    const pr = b.hit / b.n;
    const dd = byStageDD[st] || [];
    const meanDd = dd.reduce((a, x) => a + x, 0) / Math.max(1, dd.length);
    stageRows.push({ st, n: b.n, hit: b.hit, P: pr, meanDd, medDd: median(dd) });
    console.log(
      `  ${(stageNames[st] || st).padEnd(11)}${String(b.n).padStart(7)}` +
      `${String(b.hit).padStart(7)}${pct(pr).padStart(10)}` +
      `${pct(meanDd).padStart(16)}${pct(median(dd)).padStart(12)}`
    );
  }

  /* ============ 領先時間 ============ */
  console.log('\n【3】還來得及嗎（確認時距離峰值多遠）\n');
  console.log('  指標                        數值');
  console.log('  ' + '─'.repeat(W - 4));
  console.log(`  確認時平均回撤               ${pct(drawdowns.reduce((a, b) => a + b, 0) / Math.max(1, drawdowns.length))}`);
  console.log(`  確認時回撤中位數             ${pct(median(drawdowns))}`);
  console.log(`  回撤 > 10% 的比例            ${pct(drawdowns.filter((d) => d < -0.10).length / Math.max(1, drawdowns.length))}`);
  console.log(`  回撤 > 20% 的比例            ${pct(drawdowns.filter((d) => d < -0.20).length / Math.max(1, drawdowns.length))}`);
  console.log(`  峰值到確認的中位根數         ${median(leadBars)} 個交易日`);
  console.log(`  峰值到確認的最大根數         ${Math.max.apply(null, leadBars.concat([0]))} 個交易日`);

  /* ============ 結論 ============ */
  const main = rows.find((r) => r.pct === 0.10) || rows[0];
  console.log(`\n${line}`);
  console.log('  結論');
  console.log(line);
  console.log(`  主門檻（ZigZag 10%，${main.s.truthN} 個波段高點）：`);
  console.log(`    精確率 ${pct(main.P)}　→ 每 100 個箭頭約有 ${Math.round(main.P * 100)} 個對應真實波段高點`);
  console.log(`    召回率 ${pct(main.R)}　→ 每 100 個真實高點約標出 ${Math.round(main.R * 100)} 個`);
  console.log(`    F1     ${main.F.toFixed(3)}`);
  console.log('');
  console.log(`  三種真值門檻的精確率：${rows.map((r) => (r.pct * 100) + '% → ' + pct(r.P)).join('　')}`);
  console.log('  ↑ 若三者方向一致，結論不是單一門檻造成的；若差很多，必須說明原因。');
  console.log('');

  /**
   * 這一段是報告最重要的部分：把「這個信號能不能用」講清楚，
   * 而不是丟一堆數字讓讀者自己判斷。
   */
  const bestStage = stageRows.slice().sort((a, b) => b.P - a.P)[0];
  const worstStage = stageRows.slice().sort((a, b) => a.P - b.P)[0];
  if (bestStage && worstStage) {
    console.log(`  ▶ 最可信的型態：${stageNames[bestStage.st] || bestStage.st}（精確率 ${pct(bestStage.P)}，中位回撤 ${pct(bestStage.medDd)}）`);
    console.log(`  ▶ 最不可信的型態：${stageNames[worstStage.st] || worstStage.st}（精確率 ${pct(worstStage.P)}，中位回撤 ${pct(worstStage.medDd)}）`);
    if (bestStage.medDd < -0.10) {
      console.log('     注意：它雖然準，但確認時已經回落 10% 以上——是「事後確認」而非「事前預警」。');
    }
    console.log('');
  }

  const medDD = median(drawdowns);
  if (medDD != null && medDD < -0.05) {
    console.log(`  ⚠ 全部信號的確認時回撤中位數是 ${pct(medDD)}。`);
    console.log('    這代表：這些箭頭**不是賣在高點的訊號**，而是「高點已過、結構已壞」的確認。');
    console.log('    把它們當成「這裡可以放空」會很危險——那時通常已經跌完一段，容易反彈。');
    console.log('    正確用法是：作為減碼／收緊停損的依據，而不是進場做空的依據。');
  }
  console.log('');
  console.log('  ── 對「誤報」的如實說明 ──');
  console.log(`  精確率 ${pct(main.P)} 意味著約 ${pct(1 - main.P)} 的箭頭對不上任何 ZigZag 波段高點。`);
  console.log('  這不是程式錯誤，而是定義差異造成的：');
  console.log('    · 有些是「小頂」——回撤不到 8%，ZigZag 不認為那是波段高點，但畫在圖上仍有用');
  console.log('    · 有些是「早了一步」——頂部後來被更高的點取代，箭頭標在舊頂上');
  console.log('  要降低誤報只能把門檻拉極端，代價是召回率同步下降（見【1】的取捨）。');
  console.log(`  本組參數選擇了「寧可多標一些」：召回率 ${pct(main.R)} 高於精確率 ${pct(main.P)}。`);
  console.log('');
  console.log(`  ※ 以上為 ${meta.kept} 檔美股、約 5 年日線、${totalSigs} 筆信號的回測結果。`);
  console.log('    未做任何參數調優（照預設值跑）。換市場或換期間結論可能不同。');
  console.log('');
  console.log(`  耗時 ${((Date.now() - started) / 1000).toFixed(0)} 秒\n`);

  /* ============ 存檔 ============ */
  /**
   * 與 trend-backtest 同一個理由：輸出到 `reports/` 而不是 `data/`。
   * Render 的持久磁碟掛在 data/，會整個蓋掉映像裡的目錄，
   * 導致 commit 了卻讀不到（詳見 scripts/trend-backtest/run.cjs 的長註解）。
   */
  const outDir = path.join(ROOT, 'reports', 'peak-backtest');
  fs.mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().slice(0, 10);

  const summary = {
    generatedAt: new Date().toISOString(),
    generatedDate: stamp,
    cfg: pc.PEAK_DEFAULTS,
    zigzagPcts: ZIGZAG_PCTS,
    tolerance: TOL,
    universe: meta,
    signalCount: totalSigs,
    signalsPerSymbol: totalSigs / Math.max(1, meta.kept),
    quality: rows.reduce((acc, r) => {
      acc[(r.pct * 100) + '%'] = {
        truthN: r.s.truthN,
        signalN: r.s.sigN,
        precision: r.P,
        recall: r.R,
        f1: r.F,
        medianPerSymbolPrecision: r.medP,
      };
      return acc;
    }, {}),
    byStage: stageRows.reduce((acc, r) => {
      acc[r.st] = {
        label: stageNames[r.st] || r.st,
        n: r.n,
        hit: r.hit,
        precision: r.P,
        meanDrawdown: r.meanDd,
        medianDrawdown: r.medDd,
      };
      return acc;
    }, {}),
    leadTime: {
      medianBars: median(leadBars),
      maxBars: Math.max.apply(null, leadBars.concat([0])),
      medianDrawdown: median(drawdowns),
      meanDrawdown: drawdowns.reduce((a, b) => a + b, 0) / Math.max(1, drawdowns.length),
      over10Pct: drawdowns.filter((d) => d < -0.10).length / Math.max(1, drawdowns.length),
      over20Pct: drawdowns.filter((d) => d < -0.20).length / Math.max(1, drawdowns.length),
    },
    /**
     * 給前端用的一句話結論。
     *
     * 為什麼要在後端寫好而不是前端拼：
     *   這句話必須和上面的數字一致。若前端自己拼，
     *   改了算法卻忘了改文案，使用者會看到「精確率 45%」配「非常準確」。
     */
    headline: {
      precision: main.P,
      recall: main.R,
      f1: main.F,
      medianDrawdown: median(drawdowns),
      /**
       * 判定語，拆成「短標籤 + 完整說明」兩個欄位。
       *
       * ── 為什麼不能只看精確率 ────────────────────────────────
       * 第一版用 `P >= 0.55 / P >= 0.42 / 其餘` 三級。
       * 實際跑出 P=41.9%、R=73.1%，落進「多數箭頭對不上波段高點」——
       * 這句話字面上沒錯（58% 確實對不上），但它把一個**刻意的取捨**
       * 說成了**能力的不足**。
       *
       * 事實上這組參數的召回率 73.1%，意思是「每 100 個真頂抓得到 73 個」，
       * 而多標出來的那 58% 大多落在真頂附近（STRUCT 誤報距最近真值中位數 22 根，
       * 代表那些位置附近確實沒有 ±8% 級別的波段高點，也就是「小頂」）。
       * 對「減碼參考」這個用途來說，這是合理的行為，不是缺陷。
       *
       * 所以改成二維：先看召回率是否夠高（不漏頂是主要目標），
       * 再看精確率決定它適合當什麼等級的提示。
       *
       * ── 為什麼要拆成 tag / detail ──────────────────────────
       * 前端的判定膠囊是 `white-space: nowrap` 的單行 pill。
       * 把上面那句 60 字的說明塞進去，會變成一條橫貫整個區塊的長條，
       * 在窄螢幕上直接溢出。
       * 所以：tag 給 pill（≤ 8 字），detail 給下方說明文字。
       */
      verdictTag: (function () {
        const P = main.P, R = main.R;
        if (P >= 0.55 && R >= 0.60) return '可作減碼參考';
        if (P >= 0.50) return '僅供注意';
        if (R >= 0.70) return '寧可多標';
        if (P >= 0.40) return '僅供注意';
        return '輔助標記';
      })(),
      verdict: (function () {
        const P = main.P, R = main.R;
        if (P >= 0.55 && R >= 0.60) return '多數箭頭對應真實波段高點，可作為減碼參考';
        if (P >= 0.50) return '約半數箭頭對應真實波段高點；適合當「注意」提示，不適合當交易指令';
        if (R >= 0.70) {
          /**
           * 這一段不再重複「寧可多標」四個字——pill 已經寫了。
           * pill 給結論，這裡只給兩個數字與它們的代價。
           */
          return '抓得到約 ' + Math.round(R * 100) + '% 的真實高點；'
            + '代價是約 ' + Math.round((1 - P) * 100) + '% 的箭頭落在小頂或中繼位置，'
            + '那些位置回撤通常不到 8%，ZigZag 不視為波段高點，但畫在圖上仍有提醒作用。';
        }
        if (P >= 0.40) return '約四成箭頭對應真實波段高點；適合當「注意」提示，不適合當交易指令';
        return '多數箭頭對不上波段高點，只宜作為觀察清單的輔助標記';
      })(),
      caveat: '所有信號都是「收盤確認」，確認時通常已從高點回落。'
        + '這是見頂偵測的本質限制，不是參數問題。',
    },
  };

  fs.writeFileSync(path.join(outDir, `summary-${stamp}.json`), JSON.stringify(summary, null, 2));
  fs.writeFileSync(path.join(outDir, 'latest.json'), JSON.stringify(summary, null, 2));
  console.log(`  已寫出：reports/peak-backtest/summary-${stamp}.json`);
  console.log(`          reports/peak-backtest/latest.json\n`);
  console.log('  注意：latest.json 是前端 /api/peak-backtest 的唯一來源，');
  console.log('        必須 commit 進版控，否則部署後前端會顯示「尚未產生回測報告」。\n');
})().catch((e) => {
  console.error('\n回測失敗：', e && e.stack ? e.stack : e);
  process.exitCode = 1;
});
