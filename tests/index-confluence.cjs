#!/usr/bin/env node
'use strict';

/**
 * 四大股指共振 × K 線引擎（lib/index-confluence.js）— 單元測試
 *
 * ── 為什麼要獨立一支，而不是只靠整合測試 ────────────────────────
 * 這支模組有兩個「錯了不會報錯」的失效模式，整合測試永遠抓不到：
 *
 *   ① 缺口「未回補」的驗證起點錯位
 *      從 i 起算 → candles[i].h 必然 < candles[i-1].l（那是缺口的定義）
 *      → 「Max(High) < top」恆真 → **每個**缺口都被標成未回補。
 *      畫面完全正常，只是每個缺口都在說謊。
 *
 *   ② 備援 ETF 沿用期貨的 step / minGap
 *      SPY 距整數關卡 5.38%、QQQ 12.52%（門檻 ±0.5%）→ nearRound 永遠 false；
 *      缺口偵測 4/4 檔全部 0 個。使用者看到「這檔指數很乾淨」，
 *      事實是「我們根本沒在量它」。零錯誤、零警告。
 *
 * 這兩個都只有餵合成資料才驗得出來，所以這支測試用純人造 K 線，
 * 完全離線、不碰 datasource。
 *
 * ── 斷言哲學 ──────────────────────────────────────────────
 * 每個「應該命中」的斷言旁邊都有一個「只差一點」的對照。
 * 否則「全部回 true」的實作也會讓測試全綠。
 */

const assert = require('assert');
const IC = require('../lib/index-confluence');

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

/* ============================================================
   合成 K 線工具
   ============================================================ */

/**
 * 生成一段「平盤」K 線：每根都在 [price-spread, price+spread] 內。
 * t 從 2020-01-01 起每天遞增（日期只需單調，不需真實）。
 */
function flat(n, price, spread) {
  const bars = [];
  const base = Date.UTC(2020, 0, 2);
  const s = spread === undefined ? price * 0.004 : spread;
  for (let i = 0; i < n; i++) {
    const drift = price * 0.0002 * i;   // 極緩慢上漂，避免完全水平
    const c = price + drift;
    bars.push({
      t: base + i * 86400000,
      o: c,
      h: c + s,
      l: c - s,
      c: c,
      v: 1e6,
    });
  }
  return bars;
}

/** 複製一份並改最後一根的收盤（用來對照「只差一點」） */
function withLastClose(bars, close) {
  const out = bars.map((b) => Object.assign({}, b));
  const last = out[out.length - 1];
  last.c = close;
  if (last.h < close) last.h = close;
  if (last.l > close) last.l = close;
  return out;
}

/* ============================================================
   一、缺口偵測：未回補 / 已回補 / 幾何精確度
   ============================================================ */

console.log('\n一、未回補向下跳空');

t('A1 未回補缺口回傳精確的 bottom / top（無索引偏移）', () => {
  /*
   * 手工構造：
   *   第 i-1 根低點 = 100
   *   第 i   根高點 = 92
   *   → 缺口 top=100、bottom=92、size=8
   * 之後所有根都在 92 以下，沒有摸到 100 → 未回補。
   *
   * 用 minGap=5（小於 8），確保是「夠大」的缺口。
   */
  const bars = [
    { t: 1, o: 105, h: 108, l: 100, c: 104, v: 1e6 },   // 跳空前一根，低點 100
    { t: 2, o: 94, h: 92, l: 88, c: 90, v: 1e6 },       // 跳空：高點 92 < 100
    { t: 3, o: 90, h: 91, l: 87, c: 89, v: 1e6 },       // 最高 91 < 100 → 未回補
    { t: 4, o: 89, h: 90, l: 86, c: 88, v: 1e6 },
  ];
  const r = IC.detectUnfilledGap(bars, 5);
  assert.strictEqual(r.found, true, '應偵測到未回補缺口');
  assert.ok(r.gap, 'r.gap 不應為 null');
  assert.strictEqual(r.gap.top, 100, `top 應為 100，實得 ${r.gap.top}`);
  assert.strictEqual(r.gap.bottom, 92, `bottom 應為 92，實得 ${r.gap.bottom}`);
  assert.strictEqual(r.gap.size, 8, `size 應為 8，實得 ${r.gap.size}`);
  assert.strictEqual(r.gap.idx, 1, `idx 應為 1（跳空那根），實得 ${r.gap.idx}`);
});

t('A2 已回補的缺口必須回 null —— 這是「從 i 起算」的致命錯誤所在', () => {
  /*
   * 同上，但第 3 根的高點拉到 101（≥ top 100）→ 已回補。
   * 若實作把驗證迴圈從 i 起算，會用 candles[1].h = 92 < 100
   * 判定「未回補」，於是這裡就會誤報。這條測試就是防它。
   */
  const bars = [
    { t: 1, o: 105, h: 108, l: 100, c: 104, v: 1e6 },
    { t: 2, o: 94, h: 92, l: 88, c: 90, v: 1e6 },
    { t: 3, o: 95, h: 101, l: 94, c: 100, v: 1e6 },     // 摸到 101 >= 100 → 已回補
    { t: 4, o: 100, h: 102, l: 99, c: 101, v: 1e6 },
  ];
  const r = IC.detectUnfilledGap(bars, 5);
  assert.strictEqual(r.found, false, '已回補的缺口不該被回報');
  assert.strictEqual(r.gap, null, 'gap 應為 null');
  assert.strictEqual(r.all.length, 0, `all 應為空，實得 ${r.all.length} 筆`);
});

t('A3 缺口剛好等於 minGap 算有效，少 0.01 就不算', () => {
  const mk = (size) => ([
    { t: 1, o: 110, h: 112, l: 100, c: 108, v: 1e6 },
    { t: 2, o: 100 - size - 1, h: 100 - size, l: 80, c: 85, v: 1e6 },
    { t: 3, o: 85, h: 86, l: 80, c: 82, v: 1e6 },
  ]);
  assert.strictEqual(IC.detectUnfilledGap(mk(8), 8).found, true,
    'size 剛好等於 minGap 應算有效（size >= minGap）');
  assert.strictEqual(IC.detectUnfilledGap(mk(7.99), 8).found, false,
    'size 差 0.01 就不該算有效');
});

t('A4 向上跳空不算（本模組只偵測向下缺口）', () => {
  const bars = [
    { t: 1, o: 90, h: 92, l: 88, c: 90, v: 1e6 },
    { t: 2, o: 105, h: 108, l: 104, c: 106, v: 1e6 },   // 向上跳空：l 104 > 前 h 92
    { t: 3, o: 106, h: 109, l: 105, c: 107, v: 1e6 },
  ];
  const r = IC.detectUnfilledGap(bars, 5);
  assert.strictEqual(r.found, false, '向上跳空不該被當成向下缺口');
});

t('A5 多個缺口時 gap 取最新的一組，all 依新到舊排序', () => {
  const bars = [
    { t: 1, o: 200, h: 205, l: 200, c: 202, v: 1e6 },
    { t: 2, o: 190, h: 190, l: 180, c: 185, v: 1e6 },   // 缺口 #1：top 200 budget bottom 190
    { t: 3, o: 178, h: 178, l: 170, c: 172, v: 1e6 },   // 缺口 #2：top 180 bottom 178
    { t: 4, o: 170, h: 175, l: 168, c: 172, v: 1e6 },
  ];
  const r = IC.detectUnfilledGap(bars, 1);
  assert.ok(r.all.length >= 2, `應至少 2 個缺口，實得 ${r.all.length}`);
  assert.strictEqual(r.gap.idx, 2, `gap 應取最新的 idx=2，實得 ${r.gap.idx}`);
  for (let i = 1; i < r.all.length; i++) {
    assert.ok(r.all[i - 1].idx > r.all[i].idx,
      `all 應依 idx 由新到舊排序（${r.all[i - 1].idx} 應 > ${r.all[i].idx}）`);
  }
});

t('A6 minGap 無效（null / 0 / 負數）時安全回空，不拋錯', () => {
  const bars = flat(50, 100);
  for (const g of [null, undefined, 0, -5, NaN, '']) {
    const r = IC.detectUnfilledGap(bars, g);
    assert.strictEqual(r.found, false, `minGap=${String(g)} 應回 found:false`);
    assert.strictEqual(r.all.length, 0, `minGap=${String(g)} 的 all 應為空`);
  }
});

t('A7 bars 少於 2 根或非陣列時安全回空', () => {
  assert.strictEqual(IC.detectUnfilledGap([], 5).found, false);
  assert.strictEqual(IC.detectUnfilledGap([{ t: 1, o: 1, h: 1, l: 1, c: 1 }], 5).found, false);
  assert.strictEqual(IC.detectUnfilledGap(null, 5).found, false);
  assert.strictEqual(IC.detectUnfilledGap(undefined, 5).found, false);
});

t('A8 缺值 K 線（h 為 null）不中斷掃描也不誤判', () => {
  /*
   * 幾何（缺口在 i=2 與 i=1 之間）：
   *   i=0  l=100
   *   i=1  h=null, l=100  → h 缺值的那根；它的 l=100 是缺口的 top
   *   i=2  h=92           → prevL=100, curH=92 → size=8 >= 5 ✓
   *   i=3  h=94  (< 100)  → 未回補
   *
   * 若實作在 h 缺值時直接中斷，或把 null 當 0，這裡就會漏掉或誤報。
   */
  const bars = [
    { t: 1, o: 105, h: 108, l: 100, c: 104, v: 1e6 },
    { t: 2, o: 94, h: null, l: 100, c: 90, v: 1e6 },    // h 缺值 → 該根不當缺口下緣
    { t: 3, o: 94, h: 92, l: 88, c: 90, v: 1e6 },       // 與 i=1 的 l=100 構成缺口
    { t: 4, o: 90, h: 94, l: 87, c: 89, v: 1e6 },       // 最高 94 < 100 → 未回補
  ];
  const r = IC.detectUnfilledGap(bars, 5);
  assert.strictEqual(r.found, true, '缺值的中間根應被跳過，不影響後續偵測');
  assert.strictEqual(r.gap.top, 100, `top 應為 100，實得 ${r.gap.top}`);
  assert.strictEqual(r.gap.bottom, 92, `bottom 應為 92，實得 ${r.gap.bottom}`);
  assert.strictEqual(r.gap.idx, 2, `idx 應指向真正跳空的那根（2），實得 ${r.gap.idx}`);

  /* 對照：若 h 缺值被當成 0，size 會變成 100 這種荒謬值，
     且會多出一個 top=100 bottom=0 的假缺口。這裡確認沒有。 */
  assert.ok(r.all.every((g) => g.bottom > 0), '不該出現 bottom=0 的假缺口');
});

/* ============================================================
   二、評分：見頂扣分、null 傳播、VIX 上限
   ============================================================ */

console.log('\n二、共振評分（0–11）');

/** 造一個 classic 已算好的假資產 */
function fakeAsset(over) {
  const o = over || {};
  return {
    key: o.key || 'ES',
    ok: true,
    classic: Object.assign({
      ok: true,
      close: 5000,
      emaBullish: true,
      aboveSma200: true,
      nearFib618: true,
      nearRound: true,
      round: { nearest: 5000, distPct: 0.1 },
    }, o.classic || {}),
    engine: Object.assign({
      ok: true,
      direction: { bias: 'bullish', risk: 'none', confidence: 'high', reasons: [] },
      strength: { score: 0.5, label: 'x', winner: null, conflicts: [], observations: [] },
    }, o.engine || {}),
  };
}

t('B1 五項全中就 11/11（不含引擎修正）', () => {
  const s = IC.scoreAsset(fakeAsset(), { vixCooling: true });
  assert.strictEqual(s.score, 11, `應為 11，實得 ${s.score}`);
  assert.strictEqual(s.maxScore, 11);
  assert.strictEqual(s.evaluatedMax, 11, 'evaluatedMax 應等於 11');
  assert.strictEqual(s.grade, '極強共振');
});

t('B2 risk=high 扣 2 分並標記「⚠️ 指數見頂警示」', () => {
  const a = fakeAsset({ engine: { direction: { bias: 'bullish', risk: 'high', confidence: 'high' } } });
  const s = IC.scoreAsset(a, { vixCooling: true });
  assert.strictEqual(s.score, 9, `11 分扣 2 應為 9，實得 ${s.score}`);
  assert.ok(s.flags.indexOf('⚠️ 指數見頂警示') >= 0,
    `flags 應含見頂警示，實得 ${JSON.stringify(s.flags)}`);
  const item = s.items.find((x) => x.id === 'engineRiskHigh');
  assert.ok(item, '應有 engineRiskHigh 項目');
  assert.strictEqual(item.weight, 0, '扣分項權重應為 0（它不是加分項）');
  assert.strictEqual(item.got, -2, '實際得分應為 -2');
});

t('B3 見頂扣分不足以把一切掃平，但等級必被壓制', () => {
  /*
   * 這條在驗兩件事：
   *   ① 量級 —— 若 penaltyRiskHigh 被改成 -6，所有回檔中的指數
   *      都會被掃成「共振不足」，濾網會過度否決。
   *   ② 等級 —— 滿分被扣後是 9 分，而 9 分的門檻是「極強共振」。
   *      一個剛確認見頂的指數被叫作「極強共振」，卡片上會同時出現
   *      「極強共振」與「⚠️ 指數見頂警示」——那不是文案突兀，
   *      是使用者會讀成「很強」而我們想說「很危險」。
   *      所以分數保持誠實，等級壓到「中性」並留下壓制說明。
   */
  const a = fakeAsset({
    classic: { emaBullish: true, aboveSma200: true, nearFib618: false, nearRound: false },
    engine: { direction: { bias: 'bullish', risk: 'high', confidence: 'high' } },
  });
  const s = IC.scoreAsset(a, { vixCooling: true });
  /* 3(vix) + 0(fib) + 2(sma) + 2(ema) + 0(round) = 7，再 -2 = 5 */
  assert.strictEqual(s.score, 5, `應為 5，實得 ${s.score}`);
  assert.strictEqual(s.grade, '中性',
    `5 分本就落在中性，不該再被壓成其他等級，實得 ${s.grade}`);

  const full = IC.scoreAsset(fakeAsset({
    engine: { direction: { bias: 'bullish', risk: 'high', confidence: 'high' } },
  }), { vixCooling: true });
  assert.strictEqual(full.score, 9, '滿分被扣後應為 9（分數誠實）');
  assert.strictEqual(full.grade, '中性',
    `9 分因見頂壓制為中性（不是極強共振），實得 ${full.grade}`);
  assert.ok(full.scoreNote.indexOf('壓制') >= 0,
    `scoreNote 應說明壓制原因，實得「${full.scoreNote}」`);
});

t('B3b 沒有見頂時 9 分就是極強共振（對照組，證明壓制是條件性的）', () => {
  const s = IC.scoreAsset(fakeAsset({
    classic: { nearFib618: false, nearRound: false, emaBullish: true, aboveSma200: true },
  }), { vixCooling: true });
  /* 3 + 0 + 2 + 2 + 0 = 7 */
  const s9 = IC.scoreAsset(fakeAsset({
    classic: { nearFib618: true, nearRound: false, emaBullish: true, aboveSma200: true },
  }), { vixCooling: true });
  /* 3 + 3 + 2 + 2 + 0 = 10 → 極強共振 */
  assert.strictEqual(s9.grade, '極強共振',
    `10 分且無見頂應為極強共振，實得 ${s9.grade}`);
  assert.strictEqual(s9.scoreNote, '', '沒有壓制也沒有資料缺口時 scoreNote 應為空');
});

t('B4 新鮮見底加 1 分並標記「🟢 指數見底修復」', () => {
  const a = fakeAsset({
    classic: { emaBullish: true, aboveSma200: true, nearFib618: false, nearRound: false },
    engine: {
      direction: { bias: 'neutral', risk: 'none', confidence: 'mid' },
      strength: {
        score: 0.5, label: 'x',
        winner: { kind: 'trough', fresh: true, label: '失敗破底', reliability: 0.45, age: 2 },
        conflicts: [], observations: [],
      },
    },
  });
  const s = IC.scoreAsset(a, { vixCooling: true });
  /* 3 + 0 + 2 + 2 + 0 = 7，+1 = 8 */
  assert.strictEqual(s.score, 8, `應為 8，實得 ${s.score}`);
  assert.ok(s.flags.indexOf('🟢 指數見底修復') >= 0,
    `flags 應含見底修復，實得 ${JSON.stringify(s.flags)}`);
});

t('B5 不新鮮的見底不加分（只有 fresh===true 才算）', () => {
  const mk = (fresh) => fakeAsset({
    classic: { nearFib618: false, nearRound: false, emaBullish: true, aboveSma200: true },
    engine: {
      direction: { bias: 'neutral', risk: 'none', confidence: 'mid' },
      strength: {
        score: 0.4, label: 'x',
        winner: { kind: 'trough', fresh: fresh, label: 'x', reliability: 0.45, age: 15 },
        conflicts: [], observations: [],
      },
    },
  });
  const fresh = IC.scoreAsset(mk(true), { vixCooling: true });
  const stale = IC.scoreAsset(mk(false), { vixCooling: true });
  assert.strictEqual(fresh.score, 8, `新鮮見底應 8 分，實得 ${fresh.score}`);
  assert.strictEqual(stale.score, 7, `不新鮮的見底應維持 7 分（不加分），實得 ${stale.score}`);
});

t('B6 aboveSma200=null 不計分也不扣分，maxScore 相應下調', () => {
  /*
   * 這是整個模組最重要的一條 null 傳播規則。
   * null 當 false 會讓「算不出 SMA200」變成「指數很弱」，
   * 使用者看到低分會做出錯誤決策——而我們其實只是資料不夠。
   */
  const a = fakeAsset({ classic: { aboveSma200: null } });
  const s = IC.scoreAsset(a, { vixCooling: true });
  /* 11 分裡少了 2 分的項目 → 可評上限 9，其餘四項全中 → 9 */
  assert.strictEqual(s.evaluatedMax, 9,
    `evaluatedMax 應下調為 9，實得 ${s.evaluatedMax}`);
  assert.strictEqual(s.maxScore, 11, 'maxScore（結構上限）仍是 11');
  assert.strictEqual(s.score, 9, `應為 9（不是 11-2 的 9，而是四項全中），實得 ${s.score}`);
  /* 關鍵：不能是 9 卻被說成「11 分只拿 9」 */
  assert.ok(s.scoreNote.indexOf('2 分') >= 0,
    `scoreNote 應說明有 2 分未評，實得「${s.scoreNote}」`);
  const it = s.items.find((x) => x.id === 'aboveSma200');
  assert.strictEqual(it.hit, null, 'items 中該項的 hit 應為 null（不是 false）');
  assert.strictEqual(it.got, 0);
});

t('B7 aboveSma200=false 才是真扣分（對照組）', () => {
  const a = fakeAsset({ classic: { aboveSma200: false } });
  const s = IC.scoreAsset(a, { vixCooling: true });
  assert.strictEqual(s.score, 9, `其餘四項 9 分，實得 ${s.score}`);
  assert.strictEqual(s.evaluatedMax, 11, 'false 是可評的，上限不下調');
  assert.strictEqual(s.scoreNote, '', '沒有未評項目時 scoreNote 應為空字串');
  const it = s.items.find((x) => x.id === 'aboveSma200');
  assert.strictEqual(it.hit, false, 'hit 應為 false');
});

t('B8 vixCooling=null 時不計分，且不能讀成「已退潮」', () => {
  /*
   * !null === true，若實作寫 `hit: !vixCooling` 就會把「不知道」
   * 讀成「確定退潮」並白送 3 分。這是最危險的誤判方向。
   */
  const a = fakeAsset();
  const s = IC.scoreAsset(a, { vixCooling: null });
  assert.strictEqual(s.evaluatedMax, 8, `可評上限應為 8，實得 ${s.evaluatedMax}`);
  assert.strictEqual(s.score, 8, `其餘四項 8 分，實得 ${s.score}`);
  const it = s.items.find((x) => x.id === 'vixCooling');
  assert.strictEqual(it.hit, null, 'vixCooling 項的 hit 應為 null');
  assert.strictEqual(it.got, 0, '不應白送 3 分');
});

t('B9 VIX 自己不評 vixCooling，結構上限是 8 而非 11', () => {
  const a = fakeAsset({ key: 'VIX' });
  const s = IC.scoreAsset(a, { vixCooling: false });
  assert.strictEqual(s.maxScore, 8, `VIX 上限應為 8，實得 ${s.maxScore}`);
  assert.strictEqual(s.score, 8, `VIX 四項全中應為 8，實得 ${s.score}`);
  assert.strictEqual(s.items.filter((x) => x.id === 'vixCooling').length, 0,
    'VIX 不該有 vixCooling 項目');
  assert.strictEqual(s.grade, '強共振', '8/8 應是強共振（不是「只有 8 分」）');
});

t('B10 分數永遠夾在 [0, maxScore]（見頂扣分不會變成負數）', () => {
  const a = fakeAsset({
    classic: { emaBullish: false, aboveSma200: false, nearFib618: false, nearRound: false },
    engine: { direction: { bias: 'bearish', risk: 'high', confidence: 'high' } },
  });
  const s = IC.scoreAsset(a, { vixCooling: false });
  assert.ok(s.score >= 0, `分數不應為負，實得 ${s.score}`);
  assert.strictEqual(s.score, 0, '全不中再扣分應夾在 0');
});

t('B11 缺 classic 整包時不下強弱結論（等級為「資料不足」）', () => {
  /*
   * 這條抓到一個很容易漏的病：若只有 vixCooling 評得出來且命中，
   * 分數是 3/11 → 落在「共振不足」。
   * 使用者讀到會以為「這檔指數很弱」，事實是「我們只量了 3 分的東西」。
   * 所以可評權重不到結構上限一半時，等級必須是「資料不足」。
   */
  for (const bad of [null, undefined, {}, { classic: null, engine: null }]) {
    const s = IC.scoreAsset(bad, { vixCooling: true });
    assert.strictEqual(typeof s.score, 'number', 'score 應為數字');
    assert.strictEqual(s.grade, '資料不足',
      `壞輸入的等級應為「資料不足」（不是「共振不足」），實得 ${s.grade}`);
    assert.ok(s.scoreNote.indexOf('評得出來') >= 0 || s.scoreNote.indexOf('未評') >= 0,
      `scoreNote 應說明資料不足，實得「${s.scoreNote}」`);
    assert.ok(s.evaluatedMax < s.maxScore,
      'evaluatedMax 應小於 maxScore（證明確實有項目未評）');
  }
});

t('B12 只有 vixCooling 命中時不得被讀成「指數很弱」（等級是未知不是弱）', () => {
  /* 直接針對上一個缺陷的最小重現 */
  const s = IC.scoreAsset({}, { vixCooling: true });
  assert.strictEqual(s.score, 3, '分數確實是 3（vixCooling 命中）');
  assert.strictEqual(s.evaluatedMax, 3, '可評權重只有 3');
  assert.notStrictEqual(s.grade, '共振不足',
    '3/3 可評項目全中，不能說它「共振不足」——那是把資料缺口讀成弱勢');
  assert.strictEqual(s.grade, '資料不足');
});

/* ============================================================
   三、備援 ETF 的 step / minGap 比例換算
   ============================================================ */

console.log('\n三、備援映射與比例換算');

t('C1 四個 ETF 備援都設了 fallbackRatio，且大於 0', () => {
  for (const k of IC.ASSET_KEYS) {
    const a = IC.ASSETS[k];
    assert.ok(a.fallback, `${k} 應有 fallback`);
    assert.ok(!(a.fallback === a.primary),
      `${k} 的 fallback 不能等於 primary（${a.fallback}）`);
    assert.ok(typeof a.fallbackRatio === 'number' && a.fallbackRatio > 0,
      `${k} 應有正的 fallbackRatio，實得 ${a.fallbackRatio}`);
  }
});

t('C2 期貨/ETF 比例與規格一致（ES/SPY、NQ/QQQ、YM/DIA、SOX/SOXX）', () => {
  const expect = { ES: 10.043, NQ: 41.274, YM: 100.023, SOX: 68.114 };
  for (const k of Object.keys(expect)) {
    const got = IC.ASSETS[k].fallbackRatio;
    assert.ok(Math.abs(got - expect[k]) / expect[k] < 1e-3,
      `${k} 的 ratio 應為 ${expect[k]}，實得 ${got}`);
  }
  /* VIX 的備援 ^VIX9D 是「同為波動率點數」，不做換算 */
  assert.strictEqual(IC.ASSETS.VIX.fallbackRatio, 1,
    'VIX 的備援 ^VIX9D 與 ^VIX 同單位，ratio 必須是 1（不能借用 ETF 的換算）');
});

t('C3 換算後的 step 能讓 ETF 價格落在整數關卡容差內（不換算就會全落空）', () => {
  /*
   * 核心驗證。實測（規格書未處理的缺陷）：
   *   SPY 7426/100 尺度 → 距最近整數關卡 5.38%
   *   → 門檻 ±0.5% 永遠不成立 → nearRound 永遠 false
   *
   * 換算後 effStep = 100/10.043 ≈ 9.96，
   * 以 SPY=744.9 為例，nearest = round(744.9/9.957)*9.957 = 745.0（差 0.04%）。
   *
   * 這裡用「換算後 step」與「未換算 step」各算一次，證明前者命中、後者落空。
   */
  const ratio = IC.ASSETS.ES.fallbackRatio;
  const rawStep = IC.ASSETS.ES.step;
  const spyPrice = 744.9;

  const effStep = rawStep / ratio;
  const nearEff = Math.round(spyPrice / effStep) * effStep;
  const distEff = Math.abs((spyPrice - nearEff) / spyPrice) * 100;

  const nearRaw = Math.round(spyPrice / rawStep) * rawStep;
  const distRaw = Math.abs((spyPrice - nearRaw) / spyPrice) * 100;

  assert.ok(distEff <= IC.DEFAULTS.roundTolerancePct,
    `換算後距離 ${distEff.toFixed(2)}% 應在 ±${IC.DEFAULTS.roundTolerancePct}% 內`);
  assert.ok(distRaw > IC.DEFAULTS.roundTolerancePct,
    `未換算距離 ${distRaw.toFixed(2)}% 應超出容差（這正是規格書的缺陷所在）`);
});

t('C4 換算後的 minGap 不會把缺口全濾掉（1y 內至少偵測到缺口）', () => {
  /*
   * 用真實尺度的合成資料：SPY 在 740 附近跳空 3 點。
   *   ES 的 minGap = 15 點 → 換算後 15/10.043 ≈ 1.49 點
   *   3 點 > 1.49 → 應命中
   *   若不換算（15 點），3 點 < 15 → 靜音，一個缺口都抓不到。
   */
  const ratio = IC.ASSETS.ES.fallbackRatio;
  const rawMinGap = IC.ASSETS.ES.minGap;
  const effMinGap = rawMinGap / ratio;

  const bars = flat(40, 740);
  /* 在倒數第 3 根插入一個 3 點的向下跳空 */
  const i = bars.length - 3;
  const prevLow = bars[i].l;
  const newHigh = prevLow - 3;
  bars[i] = { t: bars[i].t, o: newHigh + 0.5, h: newHigh, l: newHigh - 4, c: newHigh - 2, v: 1e6 };
  /* 之後不能摸回 prevLow（否則算回補） */
  for (let j = i + 1; j < bars.length; j++) {
    if (bars[j].h >= prevLow) bars[j].h = prevLow - 0.5;
    if (bars[j].c >= prevLow) bars[j].c = prevLow - 1;
    if (bars[j].o >= prevLow) bars[j].o = prevLow - 1;
  }

  const withConv = IC.detectUnfilledGap(bars, effMinGap);
  const withoutConv = IC.detectUnfilledGap(bars, rawMinGap);

  assert.strictEqual(withConv.found, true,
    `換算後 minGap=${effMinGap.toFixed(2)} 應抓到 3 點缺口`);
  assert.strictEqual(withoutConv.found, false,
    `未換算 minGap=${rawMinGap} 會把 3 點缺口濾掉——這就是靜音歸零`);
});

t('C5 analyzeAsset 會把實際生效的 step/minGap 記在 effective，原始值留在 requested', () => {
  const bars = flat(60, 740, 2);
  const a = IC.analyzeAsset(bars, {
    key: 'ES', label: 'ES', labelZh: 'ES 標普 500',
    symbol: 'ES=F', usedSymbol: 'SPY', isFallback: true,
    fallbackRatio: IC.ASSETS.ES.fallbackRatio,
    step: IC.ASSETS.ES.step / IC.ASSETS.ES.fallbackRatio,
    minGap: IC.ASSETS.ES.minGap / IC.ASSETS.ES.fallbackRatio,
    requestedStep: IC.ASSETS.ES.step,
    requestedMinGap: IC.ASSETS.ES.minGap,
  });
  assert.strictEqual(a.isFallback, true);
  assert.ok(Math.abs(a.effective.step - 9.96) < 0.1,
    `effective.step 應約 9.96，實得 ${a.effective.step}`);
  assert.strictEqual(a.effective.requestedStep, 100,
    `requestedStep 應保留原始 100，實得 ${a.effective.requestedStep}`);
  assert.strictEqual(a.effective.requestedMinGap, 15);
  /* 兩者必須不同，否則就是「宣稱換算了但沒有」 */
  assert.notStrictEqual(a.effective.step, a.effective.requestedStep,
    'effective.step 與 requestedStep 不應相同（備援時必須不同）');
});

/* ============================================================
   四、大盤濾網四態
   ============================================================ */

console.log('\n四、applyFilter（pass / downgrade / block / unavailable）');

/** 造一份快照：可指定每個指數的 score/bias/risk */
function fakeSnap(over) {
  const o = over || {};
  const mk = (key, score, bias, risk) => ({
    key, ok: true,
    labelZh: key,
    engine: { ok: true, direction: { bias: bias || 'bullish', risk: risk || 'none', confidence: 'mid' } },
  });
  const assets = Object.assign({
    VIX: { key: 'VIX', ok: true, labelZh: 'VIX', classic: { ok: true, emaBullish: false }, engine: { ok: false, skipped: true } },
    ES: mk('ES', 8, 'bullish', 'none'),
    NQ: mk('NQ', 8, 'bullish', 'none'),
    YM: mk('YM', 8, 'bullish', 'none'),
    SOX: mk('SOX', 8, 'bullish', 'none'),
  }, o.assets || {});
  const scores = {};
  for (const k of IC.ASSET_KEYS) {
    scores[k] = { score: 8, maxScore: k === 'VIX' ? 8 : 11, grade: '強共振', items: [], flags: [] };
  }
  Object.assign(scores, o.scores || {});
  return Object.assign({
    ok: true,
    vixCooling: false,
    avgConfluenceScore: 8,
    scoredCount: 4,
    assets,
    scores,
    gapAlerts: [],
    gapAlertCount: 0,
    missing: [],
    usingFallback: [],
    summary: '',
  }, o, { assets, scores });
}

t('D1 快照不可用 → unavailable，且明確標記 notPass（不是靜默通過）', () => {
  for (const bad of [null, undefined, { ok: false }]) {
    const r = IC.applyFilter({ bias: 'bullish' }, bad);
    assert.strictEqual(r.verdict, 'unavailable',
      `快照不可用時應為 unavailable，實得 ${r.verdict}`);
    assert.strictEqual(r.notPass, true,
      'unavailable 必須明確 notPass=true——把「不知道」報成「通過」等於濾網靜音失效');
    assert.strictEqual(r.sizeMultiplier, 1,
      'unavailable 不該動部位（它不是否決，是不知道）');
    assert.ok(r.reasons.length > 0, '應說明原因');
  }
});

t('D2 做多 + 指數見頂 → block（唯一會攔人的情況）', () => {
  const snap = fakeSnap({ assets: { ES: { key: 'ES', ok: true, labelZh: 'ES',
    engine: { ok: true, direction: { bias: 'bullish', risk: 'high', confidence: 'high' },
      strength: { winner: { kind: 'peak', label: '失敗突破' } } } } } });
  const r = IC.applyFilter({ bias: 'bullish', risk: 'none' }, snap);
  assert.strictEqual(r.verdict, 'block', `應為 block，實得 ${r.verdict}`);
  assert.strictEqual(r.sizeMultiplier, 0, 'block 時部位倍數應為 0');
  assert.ok(r.tag && r.tag.indexOf('見頂') >= 0, `tag 應提到見頂，實得 ${r.tag}`);
  assert.ok(r.reasons.some((x) => x.indexOf('衝突') >= 0), '應說明這是直接衝突');
});

t('D3 做多 + 共振不足 → downgrade（不攔，只縮部位）', () => {
  const snap = fakeSnap({ scores: { ES: { score: 3, maxScore: 11, grade: '共振不足' } } });
  const r = IC.applyFilter({ bias: 'bullish', risk: 'none' }, snap);
  assert.strictEqual(r.verdict, 'downgrade', `應為 downgrade，實得 ${r.verdict}`);
  assert.strictEqual(r.sizeMultiplier, IC.DEFAULTS.downgradeSizeMult,
    `部位倍數應為 ${IC.DEFAULTS.downgradeSizeMult}`);
  assert.ok(r.warnings.some((x) => x.indexOf('不該重倉') >= 0), '應警告不該重倉');
});

t('D4 做多 + 指數偏空 → downgrade', () => {
  const snap = fakeSnap({ assets: { ES: { key: 'ES', ok: true, labelZh: 'ES',
    engine: { ok: true, direction: { bias: 'bearish', risk: 'elevated', confidence: 'mid' } } } } });
  const r = IC.applyFilter({ bias: 'bullish' }, snap);
  assert.strictEqual(r.verdict, 'downgrade');
  assert.ok(r.tag.indexOf('偏空') >= 0, `tag 應提及偏空，實得 ${r.tag}`);
});

t('D5 做多 + 一切正常 → pass', () => {
  const snap = fakeSnap({ vixCooling: true });
  const r = IC.applyFilter({ bias: 'bullish' }, snap);
  assert.strictEqual(r.verdict, 'pass', `應為 pass，實得 ${r.verdict}`);
  assert.strictEqual(r.sizeMultiplier, 1, 'pass 不該縮部位');
  assert.strictEqual(r.notPass, undefined, 'pass 不該標 notPass');
  assert.ok(r.reasons.some((x) => x.indexOf('恐慌退潮') >= 0),
    'VIX 退潮時應在理由中說明');
});

t('D6 neutral / conflict 一律 pass（沒有方向就沒有衝突可濾）', () => {
  const snap = fakeSnap({ assets: { ES: { key: 'ES', ok: true, labelZh: 'ES',
    engine: { ok: true, direction: { bias: 'bearish', risk: 'high', confidence: 'high' } } } } });
  for (const bias of ['neutral', 'conflict']) {
    const r = IC.applyFilter({ bias: bias }, snap);
    assert.strictEqual(r.verdict, 'pass',
      `bias=${bias} 應 pass（即使指數見頂），實得 ${r.verdict}`);
    assert.strictEqual(r.sizeMultiplier, 1, `bias=${bias} 不該動部位`);
  }
});

t('D7 做空 + 指數強多 → downgrade（不是攔截）', () => {
  const snap = fakeSnap({ scores: { ES: { score: 9, maxScore: 11, grade: '極強共振' } } });
  const r = IC.applyFilter({ bias: 'bearish' }, snap);
  assert.strictEqual(r.verdict, 'downgrade',
    '做空遇強多應降級——指數只提醒，不代替個股做決定');
  assert.strictEqual(r.sizeMultiplier, IC.DEFAULTS.downgradeSizeMult);
  assert.notStrictEqual(r.verdict, 'block',
    '做空不該被指數攔截（與做多不對稱是刻意的）');
});

t('D8 做空 + 指數普通 → pass', () => {
  const snap = fakeSnap({ scores: { ES: { score: 6, maxScore: 11 } } });
  const r = IC.applyFilter({ bias: 'bearish' }, snap);
  assert.strictEqual(r.verdict, 'pass', `應為 pass，實得 ${r.verdict}`);
});

t('D9 主導指數缺資料時退回次要，並記錄 substituted', () => {
  const snap = fakeSnap({
    assets: {
      SOX: { key: 'SOX', ok: false, note: '取數失敗' },
      NQ: { key: 'NQ', ok: true, labelZh: 'NQ',
        engine: { ok: true, direction: { bias: 'bullish', risk: 'none', confidence: 'mid' } } },
    },
  });
  const r = IC.applyFilter({ bias: 'bullish', subIndustryKey: 'semiconductors' }, snap);
  assert.strictEqual(r.verdict, 'pass');
  assert.strictEqual(r.index.isFallback === true || r.primaryIndex === 'SOX' || r.primaryIndex === 'NQ', true);
  assert.ok(r.index.substituted,
    `主導與實際不同時應有 substituted 說明，index=${JSON.stringify(r.index)}`);
});

t('D10 半導體順風標籤：SOX >= 7 且無見頂才貼', () => {
  const semi = { bias: 'bullish', subIndustryKey: 'semiconductors' };
  const good = IC.applyFilter(semi, fakeSnap({ scores: { SOX: { score: 8, maxScore: 11 } } }));
  assert.ok(good.tag && good.tag.indexOf('SOX') >= 0,
    `SOX 8 分應貼順風標籤，實得 tag=${good.tag}`);

  const weak = IC.applyFilter(semi, fakeSnap({ scores: { SOX: { score: 5, maxScore: 11 } } }));
  assert.ok(!weak.tag || weak.tag.indexOf('順風') < 0,
    `SOX 5 分不該貼順風標籤，實得 tag=${weak.tag}`);

  const peaked = IC.applyFilter(semi, fakeSnap({
    scores: { SOX: { score: 8, maxScore: 11 } },
    assets: { SOX: { key: 'SOX', ok: true, labelZh: 'SOX',
      engine: { ok: true, direction: { bias: 'bullish', risk: 'high', confidence: 'high' },
        strength: { winner: { kind: 'peak', label: '失敗突破' } } } } },
  }));
  assert.strictEqual(peaked.verdict, 'block', 'SOX 見頂時做多應 block');
});

t('D11 回傳結構四態都不缺欄位（前端不必自己補）', () => {
  const cases = [
    IC.applyFilter({ bias: 'bullish' }, fakeSnap()),
    IC.applyFilter({ bias: 'bullish' }, fakeSnap({ scores: { ES: { score: 2, maxScore: 11 } } })),
    IC.applyFilter({ bias: 'bullish' }, fakeSnap({ assets: { ES: { key: 'ES', ok: true, labelZh: 'ES',
      engine: { ok: true, direction: { bias: 'bullish', risk: 'high', confidence: 'high' } } } } })),
    IC.applyFilter({ bias: 'bullish' }, null),
  ];
  for (const r of cases) {
    for (const k of ['ok', 'verdict', 'label', 'reasons', 'warnings', 'sizeMultiplier', 'primaryIndex', 'index']) {
      assert.ok(Object.prototype.hasOwnProperty.call(r, k),
        `回傳缺少欄位 ${k}（verdict=${r.verdict}）`);
    }
    assert.ok(Array.isArray(r.reasons), 'reasons 必須是陣列');
    assert.ok(Array.isArray(r.warnings), 'warnings 必須是陣列');
    assert.ok(['pass', 'downgrade', 'block', 'unavailable'].indexOf(r.verdict) >= 0,
      `verdict 不在值域內：${r.verdict}`);
  }
});

/* ============================================================
   五、主導指數選擇
   ============================================================ */

console.log('\n五、pickPrimaryIndex');

t('E1 半導體（三種寫法都認）→ SOX', () => {
  const cases = [
    { subIndustryKey: 'semiconductors' },
    { subIndustryEn: 'Semiconductors' },
    { subIndustry: '半導體晶片' },
    { sector: 'Information Technology', subIndustry: '半導體' },
  ];
  for (const c of cases) {
    const p = IC.pickPrimaryIndex(c);
    assert.strictEqual(p.primary, 'SOX',
      `${JSON.stringify(c)} 應指向 SOX，實得 ${p.primary}`);
  }
});

t('E2 科技 / 通訊 → NQ', () => {
  for (const sec of ['Information Technology', 'Communication Services',
    'technology', 'communication services']) {
    const p = IC.pickPrimaryIndex({ sector: sec });
    assert.strictEqual(p.primary, 'NQ', `sector=${sec} 應指向 NQ，實得 ${p.primary}`);
  }
});

t('E3 其餘產業 → ES', () => {
  for (const sec of ['Health Care', 'Financials', 'Energy',
    'Consumer Staples', 'Utilities', 'Industrials', 'Materials']) {
    const p = IC.pickPrimaryIndex({ sector: sec });
    assert.strictEqual(p.primary, 'ES', `sector=${sec} 應指向 ES，實得 ${p.primary}`);
  }
});

t('E4 空輸入安全回 ES', () => {
  for (const bad of [null, undefined, {}, { sector: null }, { sector: '' }]) {
    const p = IC.pickPrimaryIndex(bad);
    assert.strictEqual(p.primary, 'ES', `壞輸入應回 ES，實得 ${p.primary}`);
    assert.ok(typeof p.why === 'string' && p.why.length > 0, '應有 why 說明');
  }
});

t('E5 半導體的次要指數是 NQ（不是 ES）', () => {
  const p = IC.pickPrimaryIndex({ subIndustryKey: 'semiconductors' });
  assert.strictEqual(p.secondary, 'NQ',
    `半導體的次要指數應為 NQ，實得 ${p.secondary}`);
});

/* ============================================================
   六、溫度計因子
   ============================================================ */

console.log('\n六、asThermometerFactor');

t('F1 快照不可用 → state=unavailable、vote=0（不投票）', () => {
  for (const bad of [null, undefined, { ok: false }]) {
    const f = IC.asThermometerFactor(bad);
    assert.strictEqual(f.state, 'unavailable', `實得 ${f.state}`);
    assert.strictEqual(f.vote, 0, 'unavailable 不該投票');
    assert.strictEqual(f.key, 'confluence', 'key 必須固定，compose 靠它去重');
  }
});

t('F2 平均 < 4 且 VIX 站上 EMA8 → headwind、vote=1', () => {
  const f = IC.asThermometerFactor(fakeSnap({ avgConfluenceScore: 3, vixCooling: false }));
  assert.strictEqual(f.state, 'headwind', `應為 headwind，實得 ${f.state}`);
  assert.strictEqual(f.vote, 1, '逆風應投 1 票');
  assert.ok(typeof f.detail === 'string' && f.detail.length > 0, '應有說明');
});

t('F3 只有共振低、VIX 已退潮 → 不投票（那是輪動不是風險）', () => {
  const f = IC.asThermometerFactor(fakeSnap({ avgConfluenceScore: 3, vixCooling: true }));
  assert.notStrictEqual(f.state, 'headwind',
    '共振低但 VIX 退潮代表輪動，不該投逆風');
  assert.strictEqual(f.vote, 0);
});

t('F4 只有 VIX 高、共振仍強 → 不投票（避險成本上升但趨勢還在）', () => {
  const f = IC.asThermometerFactor(fakeSnap({ avgConfluenceScore: 9, vixCooling: false }));
  assert.notStrictEqual(f.state, 'headwind');
  assert.strictEqual(f.vote, 0);
});

t('F5 共振強且 VIX 退潮 → tailwind、vote=0', () => {
  const f = IC.asThermometerFactor(fakeSnap({ avgConfluenceScore: 9, vixCooling: true }));
  assert.strictEqual(f.state, 'tailwind', `應為 tailwind，實得 ${f.state}`);
  assert.strictEqual(f.vote, 0, '順風不投逆風票');
});

t('F6 vixCooling=null 時不投票（不能把未知讀成確定）', () => {
  const f = IC.asThermometerFactor(fakeSnap({ avgConfluenceScore: 2, vixCooling: null }));
  assert.strictEqual(f.vote, 0,
    'vixCooling 未知時不該投逆風——!null 會把「不知道」讀成「確定退潮」');
  assert.notStrictEqual(f.state, 'headwind');
});

t('F7 因子物件與 compose() 的契約相容（四個必要欄位都在）', () => {
  const f = IC.asThermometerFactor(fakeSnap({ avgConfluenceScore: 3, vixCooling: false }));
  for (const k of ['key', 'label', 'state', 'vote']) {
    assert.ok(Object.prototype.hasOwnProperty.call(f, k), `缺少 compose 需要的欄位 ${k}`);
  }
  assert.ok(['headwind', 'tailwind', 'neutral', 'unavailable'].indexOf(f.state) >= 0,
    `state 不在 compose 的值域內：${f.state}`);
  assert.strictEqual(typeof f.vote, 'number', 'vote 必須是數字');
});

/* ============================================================
   七、快照組裝
   ============================================================ */

console.log('\n七、buildSnapshot');

t('G1 平均分只算有效的四大股指，不把取數失敗當 0 分', () => {
  /*
   * 這條防的是「取數失敗一檔」被算成「大盤轉弱」。
   * 若失敗的資產以 0 進平均，avg 會從 8 掉到 6，看起來像大盤變差。
   */
  const mkA = (score) => ({
    key: 'ES', ok: true, labelZh: 'ES',
    classic: { ok: true, emaBullish: true, aboveSma200: true, nearFib618: true, nearRound: true },
    engine: { ok: true, direction: { bias: 'bullish', risk: 'none' }, strength: { winner: null } },
  });
  const assets = {
    VIX: { key: 'VIX', ok: true, labelZh: 'VIX', classic: { ok: true, emaBullish: false }, engine: { ok: false, skipped: true } },
    ES: mkA(),
    NQ: mkA(),
    YM: mkA(),
    SOX: { key: 'SOX', ok: false, labelZh: 'SOX', error: true, note: '取數失敗' },
  };
  const snap = IC.buildSnapshot(assets, {});
  assert.strictEqual(snap.scoredCount, 3, `應只有 3 檔參與平均，實得 ${snap.scoredCount}`);
  assert.strictEqual(snap.avgConfluenceScore, 11,
    `三檔都是 11 分，平均應為 11（不是被拉低的 8.25），實得 ${snap.avgConfluenceScore}`);
  assert.ok(snap.missing.indexOf('SOX') >= 0, 'missing 應含 SOX');
});

t('G2 vixCooling 從 VIX 的 emaBullish 反推，null 時保持 null', () => {
  const base = {
    ES: { key: 'ES', ok: true, classic: { ok: true, emaBullish: true } },
    NQ: { key: 'NQ', ok: true, classic: { ok: true, emaBullish: true } },
    YM: { key: 'YM', ok: true, classic: { ok: true, emaBullish: true } },
    SOX: { key: 'SOX', ok: true, classic: { ok: true, emaBullish: true } },
  };
  const cooling = IC.buildSnapshot(Object.assign({}, base, {
    VIX: { key: 'VIX', ok: true, classic: { ok: true, emaBullish: false } },
  }), {});
  assert.strictEqual(cooling.vixCooling, true, 'emaBullish=false → 退潮');

  const notCooling = IC.buildSnapshot(Object.assign({}, base, {
    VIX: { key: 'VIX', ok: true, classic: { ok: true, emaBullish: true } },
  }), {});
  assert.strictEqual(notCooling.vixCooling, false, 'emaBullish=true → 未退潮');

  const unknown = IC.buildSnapshot(Object.assign({}, base, {
    VIX: { key: 'VIX', ok: false, classic: { ok: false, emaBullish: null } },
  }), {});
  assert.strictEqual(unknown.vixCooling, null,
    'VIX 資料不可用時 vixCooling 必須是 null（不是 true）');
});

t('G3 全部取數失敗時 ok=false 且 avg=null，summary 說明缺什麼', () => {
  const snap = IC.buildSnapshot({}, {});
  assert.strictEqual(snap.ok, false);
  assert.strictEqual(snap.avgConfluenceScore, null, 'avg 應為 null 而不是 0');
  assert.strictEqual(snap.scoredCount, 0);
  assert.ok(snap.missing.length === 5, `missing 應含 5 檔，實得 ${snap.missing.length}`);
  assert.ok(snap.summary.indexOf('取不到') >= 0, `summary 應說明失敗：${snap.summary}`);
});

t('G4 缺口預警只留在 1.5% 內的，且依距離排序', () => {
  const mkGap = (key, d) => ({
    key, ok: true, labelZh: key,
    classic: { ok: true, emaBullish: true, aboveSma200: true, nearFib618: true, nearRound: true },
    engine: { ok: true, direction: { bias: 'bullish', risk: 'none' }, strength: {} },
    gap: { found: true, nearest: { bottom: 100, top: 105, distancePct: d, date: '2026-01-01', size: 5, insideGap: false } },
  });
  const snap = IC.buildSnapshot({
    VIX: { key: 'VIX', ok: true, classic: { ok: true, emaBullish: false }, engine: { ok: false }, gap: { nearest: null } },
    ES: mkGap('ES', 0.8),
    NQ: mkGap('NQ', 3.2),
    YM: mkGap('YM', 1.2),
    SOX: mkGap('SOX', 0.3),
  }, {});
  assert.strictEqual(snap.gapAlerts.length, 4, '四檔都有缺口資料，都應列入清單');
  assert.ok(snap.gapAlerts[0].distancePct <= snap.gapAlerts[1].distancePct, '應依距離遞增排序');
  const alerts = snap.gapAlerts.filter((g) => g.alert);
  assert.strictEqual(alerts.length, 3,
    `0.8 / 1.2 / 0.3 都在 ${IC.DEFAULTS.gapApproachPct}% 內（只有 3.2 超出），實得 ${alerts.length} 筆`);
  assert.strictEqual(snap.gapAlertCount, 3);
  for (const a of alerts) {
    assert.ok(a.distancePct >= 0 && a.distancePct <= IC.DEFAULTS.gapApproachPct,
      `alert 項距離應在 0~${IC.DEFAULTS.gapApproachPct}% 內，實得 ${a.distancePct}`);
  }
});

t('G5 使用備援時 usingFallback 有值且寫進 summary', () => {
  const mkA = (key, fb) => ({
    key, ok: true, labelZh: key, isFallback: fb === true, usedSymbol: fb ? 'SPY' : 'ES=F',
    classic: { ok: true, emaBullish: true, aboveSma200: true, nearFib618: true, nearRound: true },
    engine: { ok: true, direction: { bias: 'bullish', risk: 'none' }, strength: {} },
  });
  const snap = IC.buildSnapshot({
    VIX: { key: 'VIX', ok: true, classic: { ok: true, emaBullish: false }, engine: { ok: false } },
    ES: mkA('ES', true),
    NQ: mkA('NQ'), YM: mkA('YM'), SOX: mkA('SOX'),
  }, {});
  assert.ok(snap.usingFallback.indexOf('ES') >= 0, 'usingFallback 應含 ES');
  assert.ok(snap.summary.indexOf('備援') >= 0, `summary 應提及備援：${snap.summary}`);
});

/* ============================================================
   八、computeEngine 的降級路徑（不碰網路）
   ============================================================ */

console.log('\n八、computeEngine 降級與鍵價位');

t('H1 K 線不足時回 ok=false 並說明門檻，不拋錯', () => {
  for (const n of [0, 1, 5, 29]) {
    const r = IC.computeEngine(flat(n, 100), {});
    assert.strictEqual(r.ok, false, `${n} 根應回 ok=false`);
    assert.ok(r.note.indexOf('30') >= 0, `note 應說明需要 30 根：${r.note}`);
    assert.strictEqual(r.direction, null, '失敗時 direction 應為 null');
  }
});

t('H2 正常序列回四個診斷區塊，欄位齊備', () => {
  const r = IC.computeEngine(flat(260, 100, 0.5), {});
  assert.strictEqual(r.ok, true, `應成功，note=${r.note}`);
  for (const k of ['direction', 'strength', 'keyLevels', 'timeWindow']) {
    assert.ok(r[k], `缺少診斷區塊 ${k}`);
  }
  /* 方向四欄位 */
  for (const k of ['bias', 'risk', 'confidence', 'reasons']) {
    assert.ok(Object.prototype.hasOwnProperty.call(r.direction, k), `direction 缺 ${k}`);
  }
  /* 時間視窗的 note 不該是空的 */
  assert.ok(typeof r.timeWindow.note === 'string' && r.timeWindow.note.length > 0,
    'timeWindow.note 應有說明句');
});

t('H3 成交量無效時 vp 回帶 reason 的物件（不是裸 null）', () => {
  /*
   * ^SOX 這類純指數在資料源沒有成交欄位 → buildVolumeProfile 回 available:false。
   * 若這裡回裸 null，前端只能顯示空白，使用者會以為「這檔指數很乾淨」，
   * 事實是「我們根本沒在量它」。必須能區分「沒有值」與「值為空」。
   */
  const bars = flat(260, 100, 0.5).map((b) => Object.assign({}, b, { v: 0 }));
  const r = IC.computeEngine(bars, {});
  assert.strictEqual(r.ok, true, '沒有成交量不該讓整個引擎失敗');
  assert.ok(r.keyLevels, 'keyLevels 應存在');
  const vp = r.keyLevels.vp;
  assert.ok(vp, 'vp 不應是 null —— 必須是可判讀的物件');
  assert.strictEqual(vp.available, false, `vp.available 應為 false，實得 ${vp.available}`);
  assert.strictEqual(vp.poc, null, 'poc 應為 null');
  assert.ok(typeof vp.reason === 'string' && vp.reason.length > 0,
    `vp.reason 應說明原因，實得 ${JSON.stringify(vp.reason)}`);
});

t('H4 有成交量時 vp 回 available:true 與實際數值', () => {
  const r = IC.computeEngine(flat(260, 100, 0.5), {});
  const vp = r.keyLevels.vp;
  assert.strictEqual(vp.available, true, `實得 ${JSON.stringify(vp)}`);
  assert.ok(typeof vp.poc === 'number', `poc 應為數字，實得 ${vp.poc}`);
  assert.ok(vp.poc > 0, 'poc 應為正數');
});

t('H5 每個 keyLevels.levels 都帶 role 與 distPct（呼叫端不必猜語意）', () => {
  const r = IC.computeEngine(flat(260, 100, 0.5), {});
  assert.ok(Array.isArray(r.keyLevels.levels), 'levels 必須是陣列');
  assert.ok(r.keyLevels.levels.length > 0, '應至少有一個價位');
  const roles = new Set();
  for (const lv of r.keyLevels.levels) {
    assert.ok(lv.role, `價位缺少 role：${JSON.stringify(lv)}`);
    assert.ok(Object.prototype.hasOwnProperty.call(lv, 'distPct'),
      `價位缺少 distPct：${JSON.stringify(lv)}`);
    assert.ok(typeof lv.label === 'string' && lv.label.length > 0,
      `價位缺少中文標籤：${JSON.stringify(lv)}`);
    roles.add(lv.role);
  }
  assert.ok(roles.has('poc'), `應含 poc，實得 ${[...roles].join(',')}`);
  assert.ok(roles.has('avwap'), `應含 avwap，實得 ${[...roles].join(',')}`);
});

/* ============================================================
   九、VIX 語意約束
   ============================================================ */

console.log('\n九、VIX 的特殊處理');

t('I1 VIX 不跑 K 線引擎（見頂在 VIX 上是反向語意）', () => {
  const a = IC.analyzeAsset(flat(260, 20, 0.2), {
    key: 'VIX', label: 'VIX', labelZh: 'VIX 恐慌指數',
    symbol: '^VIX', step: 2.5, minGap: 0.5,
  });
  assert.strictEqual(a.engine.ok, false, 'VIX 的 engine.ok 應為 false');
  assert.strictEqual(a.engine.skipped, true, '應標記 skipped');
  assert.ok(a.engine.note.indexOf('VIX') >= 0, `note 應說明原因：${a.engine.note}`);
  assert.strictEqual(a.classic.ok, true, 'classic 仍應正常計算');
});

t('I2 四大股指都會跑引擎（對照組）', () => {
  for (const k of IC.INDEX_KEYS) {
    const a = IC.analyzeAsset(flat(260, 5000, 20), {
      key: k, label: k, labelZh: k, symbol: k,
      step: 100, minGap: 15,
    });
    assert.strictEqual(a.engine.ok, true, `${k} 的引擎應正常運行：${a.engine.note}`);
  }
});

t('I3 ASSET_KEYS / INDEX_KEYS 的組成符合規格', () => {
  assert.deepStrictEqual(IC.ASSET_KEYS.slice().sort(),
    ['ES', 'NQ', 'SOX', 'VIX', 'YM'],
    `ASSET_KEYS 應為五檔，實得 ${IC.ASSET_KEYS}`);
  assert.deepStrictEqual(IC.INDEX_KEYS.slice().sort(),
    ['ES', 'NQ', 'SOX', 'YM'],
    `INDEX_KEYS 應為四檔且不含 VIX，實得 ${IC.INDEX_KEYS}`);
  assert.ok(IC.INDEX_KEYS.indexOf('VIX') < 0, 'INDEX_KEYS 不該含 VIX（它不是股指）');
});

t('I4 每檔資產都有 step / minGap 且為正數', () => {
  for (const k of IC.ASSET_KEYS) {
    const a = IC.ASSETS[k];
    assert.ok(typeof a.step === 'number' && a.step > 0, `${k}.step 應為正數`);
    assert.ok(typeof a.minGap === 'number' && a.minGap > 0, `${k}.minGap 應為正數`);
    assert.ok(a.labelZh && a.labelZh.length > 0, `${k} 應有中文標籤`);
  }
});

/* ============================================================
   十、screener.attachConfluence（榜上標註）
   ============================================================ */

console.log('\n十、screener.attachConfluence');

/** 造一列像 flatten() 產出的物件 */
function fakeRow(over) {
  return Object.assign({
    symbol: 'NVDA',
    aiScore: 82,
    sectorGics: 'Information Technology',
    sectorLabel: '資訊科技',
    subIndustry: '半導體晶片',
    subIndustryEn: 'Semiconductors',
    subIndustryKey: 'semiconductors',
    bundleBias: 'bullish',
    bundleRisk: 'none',
    confluenceVerdict: null,
  }, over || {});
}

t('J1 無快照時寫入完整預設值（前端不必自己防禦 undefined）', () => {
  const S = require('../lib/screener');
  const row = fakeRow();
  S.attachConfluence(row, null);
  /* 每個欄位都要存在且為 null，不能是 undefined（JSON 序列化後鍵會消失） */
  for (const k of ['confluenceVerdict', 'confluenceLabel', 'confluenceTag',
    'confluenceIndex', 'confluenceScore', 'confluenceMaxScore', 'confluenceWhy']) {
    assert.ok(Object.prototype.hasOwnProperty.call(row, k),
      `row 缺少欄位 ${k}（無快照時鍵也必須存在）`);
    assert.strictEqual(row[k], null, `${k} 應為 null，實得 ${row[k]}`);
  }
});

t('J2 半導體列指向 SOX，並帶回分數', () => {
  const S = require('../lib/screener');
  const row = fakeRow();
  S.attachConfluence(row, fakeSnap({ scores: { SOX: { score: 8, maxScore: 11 } } }));
  assert.strictEqual(row.confluenceIndex, 'SOX',
    `半導體應指向 SOX，實得 ${row.confluenceIndex}`);
  assert.strictEqual(row.confluenceScore, 8, `分數應為 8，實得 ${row.confluenceScore}`);
  assert.strictEqual(row.confluenceMaxScore, 11);
  assert.ok(row.confluenceVerdict, 'verdict 應有值');
});

t('J3 一般產業列指向 ES（對照組）', () => {
  const S = require('../lib/screener');
  const row = fakeRow({
    symbol: 'JPM', sectorGics: 'Financials', sectorLabel: '金融',
    subIndustry: null, subIndustryEn: null, subIndustryKey: null,
  });
  S.attachConfluence(row, fakeSnap());
  assert.strictEqual(row.confluenceIndex, 'ES',
    `金融股應指向 ES，實得 ${row.confluenceIndex}`);
});

t('J4 指數見頂 + 個股做多 → block，但**不從榜上移除**', () => {
  /*
   * 這是本設計最關鍵的一條：指數有權否決但沒有權刪除。
   * 若實作把 block 變成「從 rows 濾掉」，使用者永遠看不到這檔股票，
   * 也就永遠不知道「它其實漲了，只是我們把他藏起來」。
   */
  const S = require('../lib/screener');
  const row = fakeRow();
  S.attachConfluence(row, fakeSnap({
    assets: { SOX: { key: 'SOX', ok: true, labelZh: 'SOX',
      engine: { ok: true, direction: { bias: 'bullish', risk: 'high', confidence: 'high' } } } },
    scores: { SOX: { score: 9, maxScore: 11 } },
  }));
  assert.strictEqual(row.confluenceVerdict, 'block',
    `應為 block，實得 ${row.confluenceVerdict}`);
  assert.ok(row.confluenceTag && row.confluenceTag.indexOf('見頂') >= 0,
    `tag 應提及見頂，實得 ${row.confluenceTag}`);
  /* 關鍵：row 還在，只是被標註 */
  assert.strictEqual(row.symbol, 'NVDA', 'row 本身不該被銷毀');
  assert.strictEqual(row.aiScore, 82, '評分不該被改動');
});

t('J5 共振不足 → downgrade，sizeMult 0.6，但 position 不被改', () => {
  const S = require('../lib/screener');
  const row = fakeRow({ position: { shares: 100, amount: 5000 } });
  S.attachConfluence(row, fakeSnap({ scores: { SOX: { score: 2, maxScore: 11 } } }));
  assert.strictEqual(row.confluenceVerdict, 'downgrade');
  assert.strictEqual(row.confluenceSizeMult, 0.6);
  /* 股數與金額必須原封不動——它們是依實際停損寬度算出來的 */
  assert.strictEqual(row.position.shares, 100, 'position 不該被共振倍數改寫');
  assert.strictEqual(row.position.amount, 5000);
});

t('J6 半導體順風時 tag 帶 [SOX 費半共振順風]', () => {
  const S = require('../lib/screener');
  const row = fakeRow();
  S.attachConfluence(row, fakeSnap({ scores: { SOX: { score: 8, maxScore: 11 } } }));
  assert.ok(row.confluenceTag && row.confluenceTag.indexOf('SOX') >= 0,
    `應貼 SOX 順風標籤，實得 ${row.confluenceTag}`);
});

t('J7 缺 bias 的列走 neutral → pass（沒有方向就沒有衝突可濾）', () => {
  const S = require('../lib/screener');
  const row = fakeRow({ bundleBias: null, bundleRisk: null });
  S.attachConfluence(row, fakeSnap());
  assert.strictEqual(row.confluenceVerdict, 'pass',
    `bias 未知應 pass，實得 ${row.confluenceVerdict}`);
});

t('J8 單列拋錯不影響其他列（逐列獨立）', () => {
  const S = require('../lib/screener');
  /* 傳一個會讓 applyFilter 內部爆掉的物件（symbol 有 toJSON 陷阱太複雜，
     改用 frozen 物件模擬「寫入失敗」的情境） */
  const bad = Object.freeze(fakeRow({ symbol: 'BAD' }));
  assert.doesNotThrow(() => S.attachConfluence(bad, fakeSnap()),
    '遇到無法寫入的 row 不該拋錯');
  const good = fakeRow({ symbol: 'OK' });
  S.attachConfluence(good, fakeSnap());
  assert.ok(good.confluenceVerdict, '其他列應正常標註');
});

/* ============================================================
   結果
   ============================================================ */

console.log(`\n=== 結果：${pass} 通過 / ${fail} 失敗 ===\n`);
if (fail) {
  failures.forEach((f) => console.log(`  ✗ ${f.name}\n      ${f.msg}`));
  process.exit(1);
}
