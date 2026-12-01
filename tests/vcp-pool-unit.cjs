#!/usr/bin/env node
'use strict';

/**
 * 候選池產生器 — 單元測試（全離線、零依賴）
 *
 * 這一支鎖的是「兩層結構不能被混淆」這件事。因為整個模組的價值
 * 就在於「硬性門檻淘汰、排序依據不淘汰」，而這兩者混在一起的 bug
 * 不會拋錯、不會讓數字變怪，只會讓候選池默默變小或悄悄放寬。
 *
 * 三個必須釘死的行為：
 *   ① 排序**永不改變成員資格**（傳進幾個，輸出就幾個）
 *   ② 硬門檻缺值（null）視為不合格，不得被當成通過
 *   ③ 池內少於 2 檔時排序分回 null，不得回 0（否則唯一一檔看起來像墊底）
 */

const assert = require('assert');
const path = require('path');

const pool = require('../lib/vcp-pool');
const fmt = require('../lib/vcp-pool-format');

let pass = 0;
let fail = 0;
const failures = [];

function t(name, fn) {
  try {
    fn();
    pass++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail++;
    failures.push({ name, msg: e.message });
    console.log(`  ✗ ${name}`);
    console.log(`      ${e.message}`);
  }
}

/** 造一個 features 物件（只填本模組會用到的欄位） */
function mkF(over = {}) {
  return {
    gapPct: 0.05,
    rvol: 2.5,
    clv: 0.9,
    bbwPct: 0.10,
    maSqueeze: 0.02,
    atrRatio: 0.8,
    volDryUp: 0.7,
    date: '2026-01-02',
    setupDate: '2026-01-01',
    raw: { close: 100 },
    ...over,
  };
}

console.log('\n=== A 硬性門檻：4 條，全部成立才算通過 ===\n');

t('A1 四條全過 → qualifies 為 true', () => {
  const r = pool.checkHardFilters(mkF());
  assert.strictEqual(r.qualifies, true);
  assert.strictEqual(r.checks.length, 4, '硬性門檻必須剛好 4 條');
});

t('A2 任一條不過 → qualifies 為 false（不得因其他條很好而補償）', () => {
  for (const over of [
    { gapPct: 0.02 }, { rvol: 1.0 }, { clv: 0.5 }, { bbwPct: 0.50 },
  ]) {
    const r = pool.checkHardFilters(mkF(over));
    assert.strictEqual(r.qualifies, false,
      `${JSON.stringify(over)} 應該被擋下，但通過了`);
  }
});

t('A3 缺值（null）視為不合格，不是「無法判斷所以放行」', () => {
  /*
   * fail-closed：不知道有沒有跳空 2.5%，不等於有跳空 2.5%。
   * 若這裡寫成 `pass = raw == null ? null : ...` 然後用 every(pass !== false)
   * 判定，缺值的股票會全部溜進候選池。
   */
  const r = pool.checkHardFilters(mkF({ gapPct: null }));
  assert.strictEqual(r.qualifies, false, '缺值不得通過');
  const gap = r.checks.find((c) => c.key === 'gapPct');
  assert.strictEqual(gap.pass, null, '該條本身應標為 null（無法判定）');
  assert.strictEqual(gap.value, null);
});

t('A4 邊界值：等於門檻不算通過（嚴格大於／嚴格小於）', () => {
  /*
   * gap 用「> 2.5%」、bbw 用「< 15%」，兩者都是嚴格比較。
   * 剛好等於門檻時不通過——這與規格文字一致，也避免
   * 「2.5000001% 與 2.5% 都被算成達標」的浮點爭議。
   */
  assert.strictEqual(pool.checkHardFilters(mkF({ gapPct: 0.025 })).qualifies, false,
    '跳空恰好 2.5% 不應通過（需嚴格大於）');
  assert.strictEqual(pool.checkHardFilters(mkF({ gapPct: 0.0251 })).qualifies, true);
  assert.strictEqual(pool.checkHardFilters(mkF({ bbwPct: 0.15 })).qualifies, false,
    'BBW 恰好 15% 不應通過（需嚴格小於）');
  assert.strictEqual(pool.checkHardFilters(mkF({ bbwPct: 0.149 })).qualifies, true);
});

t('A5 門檻可覆寫，且每條都保留實際數值供檢視', () => {
  const r = pool.checkHardFilters(mkF({ gapPct: 0.03 }), { gapMin: 0.01 });
  assert.strictEqual(r.qualifies, true, '放寬門檻後應通過');
  const gap = r.checks.find((c) => c.key === 'gapPct');
  assert.strictEqual(gap.threshold, 0.01, '應回報覆寫後的門檻');
  assert.strictEqual(gap.value, 0.03, '仍應保留實際數值');
});

t('A6 排序用的三條不參與資格判定', () => {
  /*
   * 這是整個模組的核心不變量：把三條排序特徵弄成極差值，
   * 資格判定必須完全不動。
   */
  const base = pool.checkHardFilters(mkF());
  const weird = pool.checkHardFilters(mkF({
    maSqueeze: 0.99, atrRatio: 9.9, volDryUp: 9.9,
  }));
  assert.strictEqual(base.qualifies, weird.qualifies,
    '排序特徵不得影響資格判定');
});

console.log('\n=== B 排序：永不改變成員資格 ===\n');

t('B1 傳進 N 筆，輸出必定 N 筆（排序 ≠ 篩選）', () => {
  const items = [
    { symbol: 'A', features: { maSqueeze: 0.01, atrRatio: 0.5, volDryUp: 0.5 } },
    { symbol: 'B', features: { maSqueeze: 0.09, atrRatio: 1.5, volDryUp: 1.5 } },
    { symbol: 'C', features: { maSqueeze: 0.05, atrRatio: 1.0, volDryUp: 1.0 } },
  ];
  const out = pool.rankCandidates(items);
  assert.strictEqual(out.length, items.length);
  assert.deepStrictEqual(out.map((x) => x.symbol).sort(), ['A', 'B', 'C']);
});

t('B2 排序確實會改變順序（證明不是原樣回傳）', () => {
  const items = [
    { symbol: 'LOW', features: { maSqueeze: 0.01, atrRatio: 1, volDryUp: 1 } },
    { symbol: 'HIGH', features: { maSqueeze: 0.09, atrRatio: 1, volDryUp: 1 } },
  ];
  const out = pool.rankCandidates(items);
  /*
   * maSqueeze 的 direction 是 'desc'（實測：越不糾結 f60 越好），
   * 所以數值大的 HIGH 應排前面。
   */
  assert.strictEqual(out[0].symbol, 'HIGH',
    'maSqueeze 方向為 desc，數值大者應排前');
  assert.ok(out[0].rankScore > out[1].rankScore);
});

t('B3 權重 0 的特徵不進分子分母', () => {
  /*
   * atrRatio 與 volDryUp 權重為 0。把它們改成極值，排序分不該改變。
   */
  const a = pool.rankCandidates([
    { symbol: 'A', features: { maSqueeze: 0.01, atrRatio: 0.1, volDryUp: 0.1 } },
    { symbol: 'B', features: { maSqueeze: 0.09, atrRatio: 0.1, volDryUp: 0.1 } },
  ]);
  const b = pool.rankCandidates([
    { symbol: 'A', features: { maSqueeze: 0.01, atrRatio: 5.0, volDryUp: 5.0 } },
    { symbol: 'B', features: { maSqueeze: 0.09, atrRatio: 5.0, volDryUp: 5.0 } },
  ]);
  const mapA = Object.fromEntries(a.map((x) => [x.symbol, x.rankScore]));
  const mapB = Object.fromEntries(b.map((x) => [x.symbol, x.rankScore]));
  assert.deepStrictEqual(mapA, mapB, '權重 0 的特徵不應影響排序分');
});

t('B4 池內只有 1 檔 → 排序分為 null，不是 0', () => {
  /*
   * 百分位在單一元素時必然是 0（沒有任何值嚴格小於它）。
   * 若直接回 0，唯一一檔候選看起來像「墊底」，
   * 但真相是「沒有其他標的可以比」。這兩件事必須分開。
   */
  const out = pool.rankCandidates([
    { symbol: 'ONLY', features: { maSqueeze: 0.02, atrRatio: 0.8, volDryUp: 0.7 } },
  ]);
  assert.strictEqual(out.length, 1);
  assert.strictEqual(out[0].rankScore, null,
    '單一候選無法排序，分數必須是 null 而非 0');
});

t('B5 權重 0 且缺值時，不會把總分壓低', () => {
  /*
   * 缺值的項目從分母移除再正規化。否則「有一項算不出來」
   * 會被誤讀成「它比較差」。
   */
  const withMissing = pool.rankCandidates([
    { symbol: 'A', features: { maSqueeze: null, atrRatio: 1, volDryUp: 1 } },
    { symbol: 'B', features: { maSqueeze: 0.05, atrRatio: 1, volDryUp: 1 } },
  ]);
  const a = withMissing.find((x) => x.symbol === 'A');
  assert.strictEqual(a.rankScore, null, '唯一的計分項缺值 → 無法計分');
  assert.deepStrictEqual(a.rankMissing, ['maSqueeze'], '應標記缺了哪一項');
});

t('B6 同分時用 symbol 穩定排序（輸出可重現）', () => {
  const mk = (s) => ({ symbol: s, features: { maSqueeze: 0.05, atrRatio: 1, volDryUp: 1 } });
  const a = pool.rankCandidates([mk('ZZZ'), mk('AAA'), mk('MMM')]);
  const b = pool.rankCandidates([mk('MMM'), mk('ZZZ'), mk('AAA')]);
  assert.deepStrictEqual(a.map((x) => x.symbol), b.map((x) => x.symbol),
    '同一批輸入無論順序，輸出必須一致');
});

console.log('\n=== C buildPool：整合行為 ===\n');

/** 造一段足夠長的合成 K 線，最後一根是想要的型態 */
function mkCandles({ n = 320, gap = 0.05, rvol = 3, clv = 0.9, tight = true } = {}) {
  const out = [];
  let s = 11;
  const rnd = () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648; };
  for (let i = 0; i < n; i += 1) {
    const frac = i / n;
    const env = tight ? (frac < 0.8 ? 1 : Math.max(0.1, 1 - (frac - 0.8) * 4.5)) : 1;
    const amp = (tight ? 0.015 : 0.06) * env;
    const c = 100 + i * 0.02;
    const noise = (rnd() - 0.5) * 2;
    const o = c * (1 + noise * amp * 0.5);
    out.push({
      t: Date.UTC(2020, 0, 1) + i * 86400000,
      o, h: Math.max(o, c) * (1 + amp * 0.6), l: Math.min(o, c) * (1 - amp * 0.6), c,
      v: 1e6 * (tight ? env : 1),
    });
  }
  // 最後一根：跳空爆量長紅
  const prev = out[out.length - 1];
  const o = prev.c * (1 + gap);
  const cl = o + (o * gap * 0.5);
  const h = cl / Math.max(0.01, clv);       // 讓 CLV 接近指定值
  out.push({ t: prev.t + 86400000, o, h: Math.max(h, cl), l: o, c: cl, v: 1e6 * rvol });
  return out;
}

t('C1 通過硬門檻者進 candidates，其餘進 rejected，兩者互斥且完整', () => {
  const good = mkCandles({ gap: 0.06, rvol: 4, clv: 0.95 });
  const bad = mkCandles({ gap: 0.001, rvol: 1, clv: 0.5 });
  const res = pool.buildPool([
    { symbol: 'GOOD', candles: good },
    { symbol: 'BAD', candles: bad },
  ]);
  assert.strictEqual(res.stats.evaluated, 2, '兩檔都要被評估');
  assert.strictEqual(res.stats.qualified + res.stats.rejected, res.stats.evaluated,
    'qualified + rejected 必須等於 evaluated');
  const syms = [...res.candidates.map((c) => c.symbol), ...res.rejected.map((c) => c.symbol)];
  assert.deepStrictEqual(syms.sort(), ['BAD', 'GOOD'], '不得遺漏任何一檔');
});

t('C2 被拒紀錄仍完整保留四項指標的實際數值', () => {
  /*
   * 需求明確要求「保留每檔股票當日四項硬性指標的實際數值」。
   * 這對被拒的股票同樣重要——否則無法事後檢視「為什麼它沒進」。
   */
  const bad = mkCandles({ gap: 0.001, rvol: 1, clv: 0.5 });
  const res = pool.buildPool([{ symbol: 'BAD', candles: bad }]);
  assert.strictEqual(res.rejected.length, 1);
  const r = res.rejected[0];
  assert.strictEqual(r.hardFilters.length, 4, '四項都要保留');
  for (const c of r.hardFilters) {
    assert.ok('value' in c, `${c.key} 缺少實際數值欄位`);
  }
  assert.ok(r.failed.length > 0, '應標明哪幾條沒通過');
});

t('C3 輸出自我標示為候選清單，且帶免責說明', () => {
  const res = pool.buildPool([{ symbol: 'X', candles: mkCandles() }]);
  assert.strictEqual(res.kind, 'candidate-list');
  /*
   * 用「不是｜非」兩種表述都接受，理由：這句話是給人看的文案，
   * 日後微調措辭不該讓測試變紅。真正要釘住的是語意——
   * 必須明確否定「買進訊號」，不能只寫「候選清單」就結束
   * （那只描述它是什麼，沒說它不是什麼）。
   */
  assert.ok(/[不非]是?買進訊號|非買進訊號/.test(res.disclaimer),
    '免責說明必須明講不是買進訊號');
});

t('C4 rejectedByFilter 逐條統計，且允許一檔被多條擋', () => {
  const bad = mkCandles({ gap: 0.001, rvol: 1, clv: 0.5 });
  const res = pool.buildPool([
    { symbol: 'B1', candles: bad },
    { symbol: 'B2', candles: bad },
  ]);
  const total = Object.values(res.stats.rejectedByFilter).reduce((a, b) => a + b, 0);
  assert.ok(total >= res.stats.rejected,
    '一檔可被多條擋，故加總應 >= 被拒數量');
});

t('C5 空輸入不拋錯，回傳空池', () => {
  const res = pool.buildPool([]);
  assert.strictEqual(res.candidates.length, 0);
  assert.strictEqual(res.stats.evaluated, 0);
  assert.strictEqual(res.asOf, null);
});

t('C6 缺資料的 K 線被跳過，不會製造 null 欄位的候選', () => {
  const res = pool.buildPool([
    { symbol: 'SHORT', candles: mkCandles({ n: 30 }).slice(0, 5) },
    { symbol: 'NONE', candles: [] },
  ]);
  for (const c of res.candidates) {
    assert.ok(Number.isFinite(c.close), '候選不該有缺值收盤價');
  }
});

console.log('\n=== D 輸出格式：! 標記與說明 ===\n');

t('D1 每個指標標題都帶 ! 標記', () => {
  const res = pool.buildPool([{ symbol: 'X', candles: mkCandles() }]);
  const text = fmt.render(res, { showMeanings: false });
  // 4 條硬門檻 + 3 條排序 + 排序分說明，至少 8 個 "!"
  const bangs = (text.match(/^  ! /gm) || []).length;
  assert.ok(bangs >= 7, `帶 ! 的指標行太少（實得 ${bangs}），應涵蓋全部 7 個指標`);
});

t('D2 每個 ! 指標都附意義說明', () => {
  const res = pool.buildPool([{ symbol: 'X', candles: mkCandles() }]);
  const text = fmt.render(res, { showMeanings: true });
  for (const h of pool.HARD_FILTERS) {
    assert.ok(text.includes(h.label), `缺少硬門檻 ${h.label} 的標題`);
    // 說明取前 12 字比對，避免換行造成整句比對失敗
    const probe = h.meaning.slice(0, 12);
    assert.ok(text.includes(probe), `${h.label} 缺少意義說明`);
  }
  for (const rf of pool.RANK_FEATURES) {
    assert.ok(text.includes(rf.label), `缺少排序項 ${rf.label} 的標題`);
  }
});

t('D3 沒有候選時仍完整輸出指標說明（說明屬於規格，不依賴當天資料）', () => {
  /*
   * 初版從「第一筆紀錄」讀門檻，候選為 0 時整段空白——
   * 而「今天沒有標的」正是最需要看懂門檻是什麼的時候。
   */
  const res = pool.buildPool([]);
  const text = fmt.render(res, { showMeanings: true });
  for (const h of pool.HARD_FILTERS) {
    assert.ok(text.includes(h.label), `空池時缺少 ${h.label} 的說明`);
  }
});

t('D4 輸出明講「不是買進訊號」', () => {
  const res = pool.buildPool([{ symbol: 'X', candles: mkCandles() }]);
  const text = fmt.render(res);
  assert.ok(/不是買進訊號/.test(text), '標題區必須有明確警語');
  assert.ok(/候選清單/.test(text), '必須自我標示為候選清單');
});

console.log('\n=== E 結構不變量 ===\n');

t('E1 排序權重總和為 1（或 0），且與 RANK_FEATURES 一致', () => {
  const sum = Object.values(pool.RANK_WEIGHTS).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sum - 1) < 1e-9, `權重總和應為 1，實得 ${sum}`);
  for (const rf of pool.RANK_FEATURES) {
    assert.strictEqual(rf.weight, pool.RANK_WEIGHTS[rf.key],
      `${rf.key} 的權重與 RANK_WEIGHTS 不一致`);
  }
});

t('E2 硬門檻與排序依據的 key 不得重疊（否則層級會混）', () => {
  const hard = new Set(pool.HARD_FILTERS.map((h) => h.key));
  for (const rf of pool.RANK_FEATURES) {
    assert.ok(!hard.has(rf.key),
      `${rf.key} 同時出現在硬門檻與排序依據——兩層結構被混用了`);
  }
});

t('E3 每一條排序特徵都必須附實測證據', () => {
  for (const rf of pool.RANK_FEATURES) {
    assert.ok(rf.evidence, `${rf.key} 缺少實測證據`);
    assert.ok(Number.isFinite(rf.evidence.r), `${rf.key} 缺少相關係數`);
    assert.ok(Number.isFinite(rf.evidence.n), `${rf.key} 缺少樣本數`);
    assert.ok(typeof rf.evidence.note === 'string' && rf.evidence.note.length > 10,
      `${rf.key} 缺少說明`);
  }
});

t('E4 只有 maSqueeze 有權重，另兩條為 0（反映實測結論）', () => {
  assert.ok(pool.RANK_WEIGHTS.maSqueeze > 0, 'maSqueeze 應有權重');
  assert.strictEqual(pool.RANK_WEIGHTS.atrRatio, 0, 'ATR 比實測無訊號，權重應為 0');
  assert.strictEqual(pool.RANK_WEIGHTS.volDryUp, 0, '量能萎縮實測無訊號，權重應為 0');
});

/*
 * E5 的由來：這條是被一個真實的不一致逼出來的。
 *
 * lib/vcp-pool.js 原本寫 t = 2.44，但腳本用標準式算出 2.47。
 * 查下去發現 2.44 = r·√n（簡化式，忽略 1−r² 與 n−2 的修正），
 * 而 2.47 = r·√((n−2)/(1−r²))（標準式）。兩者都過 1.96，所以
 * 沒有任何測試變紅——數字錯了卻靜默通過，正是最該防的情況。
 *
 * 這條測試用「給定的 r 與 n」重算 t，逼 evidence 里的 t 必須自洽。
 * 它抓不到「r 本身算錯」（那需要重跑校準），但能抓到
 * 「r 改了 t 沒改」「t 用了不同公式」「手動微調過某個數字」。
 */
t('E5 evidence 的 t 值必須與 r、n 自洽（用標準式重算）', () => {
  for (const rf of pool.RANK_FEATURES) {
    const { r, t, n } = rf.evidence;
    if (!Number.isFinite(r) || !Number.isFinite(t) || !Number.isFinite(n)) continue;
    const denom = Math.max(1e-12, 1 - r * r);
    const expected = r * Math.sqrt((n - 2) / denom);
    assert.ok(Math.abs(expected - t) < 0.02,
      `${rf.key} 的 t=${t} 與 r=${r}, n=${n} 重算出的 ${expected.toFixed(2)} 不符`
      + '（可能是用了 r·√n 的簡化式，或改了 r 忘了改 t）');
  }
});

console.log(`\n=== 結果：${pass} 通過 / ${fail} 失敗 ===\n`);
if (fail) {
  failures.forEach((f) => console.log(`  ✗ ${f.name}\n      ${f.msg}`));
  process.exit(1);
}
