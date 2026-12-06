#!/usr/bin/env node
'use strict';

/**
 * 規則層宏觀關聯：實測數值句 ＋ 快取鍵 — 單元測試（R3-A / D20261205-04）
 * ========================================================================
 * 執行：`node tests/sector-macro-thesis-value-unit.cjs`
 *
 * ── 這一支在防什麼 ────────────────────────────────────────
 *
 * ① **thesis 是教科書空話**（E7 紅燈）。
 *    舊版每條關聯只寫理論（「利率下行 → 成長股評價修復」）。那句話
 *    任何一天都成立，因此它沒有回答「今天」。規則層若只給理論，
 *    使用者無法判斷這條關聯現在到底有沒有在運作，而且 E2E 的 E7
 *    會直接紅燈（可用指標的說明必須含數字）。
 *
 * ② **快取鍵漏參數**，切換設定卻拿到舊結果。
 *    舊鍵只有 `timeframe|benchmark|mode`，但排名與關聯同時取決於
 *    `window`（回溯長度）、`period`（K 線週期）與 `trail`（尾跡）。
 *    症狀極安靜：圖上的點全變了，右邊的排名還是上一組。
 *
 * ── 不變量（測試真正在釘的東西） ──────────────────────────
 *   · 可用的關聯，thesis 一定含數字（規則層不得是空話）
 *   · `direction === 'flat'` 時**數值句**不得出現「上行／下行」
 *     （持平被寫成「就要上行」是最常見的誤讀；理論句是條件式的，
 *      不受此限）
 *   · thesis = 理論句 + 數值句，兩段都不能少
 *   · 沒有數值時明說「暫缺」，不得捏造
 *   · 四個參數任一個改變，快取鍵必須跟著變
 */

const assert = require('assert');
const path = require('path');

const sma = require(path.join(__dirname, '..', 'lib', 'sector-macro-ai.js'));

let pass = 0;
let fail = 0;

function t(name, fn) {
  try {
    fn();
    pass++;
    console.log(`  PASS  ${name}`);
  } catch (e) {
    fail++;
    console.log(`  FAIL  ${name}`);
    console.log(`        ${e.message}`);
  }
}

/* ============================================================
   A. macroFactSentence：三態（有值 / 持平 / 缺值）
   ============================================================ */

console.log('=== A macroFactSentence ===');

const up = {
  key: 'dgs10', label: '10Y', short: '10Y', unit: '%',
  value: 4.28, asOf: '2026-11-28', percentile: 62.5,
  change: 0.12, direction: 'up', changeWindow: '較前一交易日',
};

t('有值 → 含實際值、截至日、變化量、方向、百分位', () => {
  const s = sma.macroFactSentence(up);
  assert.ok(/4\.28/.test(s), `缺實際值：${s}`);
  assert.ok(/2026-11-28/.test(s), `缺截至日：${s}`);
  assert.ok(/\+0\.12/.test(s), `缺變化量：${s}`);
  assert.ok(/方向上行/.test(s), `缺方向：${s}`);
  assert.ok(/62\.5/.test(s), `缺百分位：${s}`);
});

t('百分比型指標的變化量單位是個百分點（不能寫成 %）', () => {
  const s = sma.macroFactSentence(up);
  assert.ok(/個百分點/.test(s), `單位錯：${s}`);
  assert.ok(!/\+0\.12%/.test(s), `把 0.12 個百分點寫成 0.12%：${s}`);
});

t('flat 時不得出現「上行／下行」字樣', () => {
  const s = sma.macroFactSentence(Object.assign({}, up, { direction: 'flat', change: 0.001 }));
  assert.ok(!/上行|下行/.test(s), `持平卻寫了方向詞：${s}`);
  assert.ok(/持平/.test(s), `持平沒有講清楚：${s}`);
});

t('缺值 → 明說暫缺，不捏造數字', () => {
  const s = sma.macroFactSentence({ key: 'cpiYoy', unit: '%', value: null, direction: null });
  assert.ok(/暫缺/.test(s), `缺值沒有明說：${s}`);
  assert.ok(!/\d/.test(s.replace(/[^\d]/g, '') || ''), `缺值仍出現數字：${s}`);
});

t('沒有 change 時不寫變化量（不補 0）', () => {
  const s = sma.macroFactSentence(Object.assign({}, up, { change: null, direction: 'flat' }));
  assert.ok(!/較前/.test(s), `沒有變化量卻寫了「較前一交易日」：${s}`);
  assert.ok(!/\+\-?\d/.test(s), `憑空生出變化量：${s}`);
});

/* ============================================================
   B. buildMacroLinks：每條可用關聯的 thesis 都必須有數字
   ============================================================ */

console.log('\n=== B buildMacroLinks thesis 含數值 ===');

const snap = [
  { key: 'fedTargetUpper', label: '政策利率', short: '政策利率', available: true, unit: '%', value: 3.75, asOf: '2026-11-01', percentile: 71.2, change: -0.25, direction: 'down', changeWindow: '較上期' },
  { key: 'dgs10', label: '10Y', short: '10Y', available: true, unit: '%', value: 4.28, asOf: '2026-11-28', percentile: 62.5, change: 0.01, direction: 'flat', changeWindow: '較前一交易日' },
  { key: 'termSpread', label: '期限利差', short: '利差', available: true, unit: '%', value: 0.42, asOf: '2026-11-28', percentile: 12.0, change: 0.03, direction: 'up', changeWindow: '較前一交易日' },
  /* 缺值：不得讓整條消失，但要標 available:false 且 thesis 為 null */
  { key: 'realYield10', label: '實質利率', short: '實質', available: false, reason: 'FRED 無回應' },
];

const ranking = [
  { key: 'XLK', label: '科技', short: 'XLK', rank: 1, quadrant: 'leading', strengthScore: 98 },
  { key: 'XLF', label: '金融', short: 'XLF', rank: 3, quadrant: 'improving', strengthScore: 88 },
  { key: 'XLU', label: '公用', short: 'XLU', rank: 9, quadrant: 'lagging', strengthScore: 60 },
  { key: 'XLRE', label: '房地產', short: 'XLRE', rank: 10, quadrant: 'lagging', strengthScore: 55 },
  { key: 'XLY', label: '非必需', short: 'XLY', rank: 6, quadrant: 'weakening', strengthScore: 72 },
  { key: 'XLI', label: '工業', short: 'XLI', rank: 4, quadrant: 'leading', strengthScore: 82 },
  { key: 'XLB', label: '原物料', short: 'XLB', rank: 7, quadrant: 'improving', strengthScore: 70 },
];

const links = sma.buildMacroLinks(snap, ranking);
const available = links.filter((l) => l.available);

t('每條可用關聯的 thesis 至少含一個數字（E7 的條件）', () => {
  const bad = available.filter((l) => !/\d/.test(l.thesis || ''));
  assert.strictEqual(bad.length, 0, `沒有數字：${bad.map((b) => b.indicator).join(',')}`);
});

/* 不變量用「結構」驗，不用關鍵字猜：
   thesis 必須以 thesisFact 結尾，且前面還留著一段理論句。
   釘關鍵字（殖利率／折現…）會把測試綁死在某一條指標的文案上，
   改一個字就紅燈，卻沒真的守住任何語義。 */
t('thesis 仍保留理論句（數字句不是取代，是附加）', () => {
  for (const l of available) {
    assert.ok(l.thesis.endsWith(l.thesisFact), `${l.indicator} 的 thesis 未以數值句結尾`);
    const theory = l.thesis.slice(0, l.thesis.length - l.thesisFact.length).trim();
    assert.ok(theory.length >= 8, `${l.indicator} 的理論句被數值句吃掉了（剩「${theory}」）`);
    assert.ok(/[。！？]$/.test(theory), `${l.indicator} 的理論句不是完整句：${theory}`);
  }
});

/* 這條只約束「數值句」。
   理論句是條件式的（「長端上行若來自景氣預期改善…」），裡面的「上行」
   是假設前提，不是對今天的判斷——把它一起禁掉等於要求理論句不能談方向，
   反而會逼作者寫出更空洞的話。 */
t('flat 的指標，數值句不出現「上行／下行」', () => {
  const flat = links.filter((l) => l.direction === 'flat');
  assert.ok(flat.length > 0, '這組快照沒有 flat 指標，測不到東西');
  for (const l of flat) {
    assert.ok(!/上行|下行/.test(l.thesisFact), `${l.indicator} 持平卻寫了方向詞：${l.thesisFact}`);
    assert.ok(/持平/.test(l.thesisFact), `${l.indicator} 持平沒有講清楚：${l.thesisFact}`);
  }
});

t('缺值指標：available=false、thesis=null、有原因', () => {
  const na = links.find((l) => l.indicator === 'realYield10');
  assert.strictEqual(na.available, false);
  assert.strictEqual(na.thesis, null);
  assert.ok(na.reason, '缺值沒有說明原因');
});

t('basis 契約不變（規則層一律 rule）', () => {
  for (const l of available) assert.strictEqual(l.basis, 'rule', `${l.indicator} basis 不是 rule`);
});

t('thesisFact 與 thesis 一致（前端可單獨引用數值句）', () => {
  for (const l of available) {
    assert.ok(l.thesis.indexOf(l.thesisFact) >= 0, `${l.indicator} 的 thesisFact 未出現在 thesis 中`);
  }
});

/* ============================================================
   C. cacheKeyOf：參數必須全部進鍵
   ============================================================ */

console.log('\n=== C cacheKeyOf ===');

const baseRrg = {
  timeframe: 'weekly', window: '1y', benchmark: 'SPY', period: 'W', trail: 5,
};

t('鍵含五個參數 + mode', () => {
  const k = sma.cacheKeyOf(baseRrg, 'rule');
  for (const piece of ['sec-macro', 'weekly', '1y', 'SPY', 'W', '5', 'rule']) {
    assert.ok(k.split('|').indexOf(piece) >= 0, `鍵少了「${piece}」：${k}`);
  }
});

t('換 window 必須換鍵（切回溯長度不得命中舊排名）', () => {
  assert.notStrictEqual(
    sma.cacheKeyOf(baseRrg, 'rule'),
    sma.cacheKeyOf(Object.assign({}, baseRrg, { window: '3y' }), 'rule'));
});

t('換 period 必須換鍵', () => {
  assert.notStrictEqual(
    sma.cacheKeyOf(baseRrg, 'rule'),
    sma.cacheKeyOf(Object.assign({}, baseRrg, { period: 'M' }), 'rule'));
});

t('換 trail 必須換鍵', () => {
  assert.notStrictEqual(
    sma.cacheKeyOf(baseRrg, 'rule'),
    sma.cacheKeyOf(Object.assign({}, baseRrg, { trail: 10 }), 'rule'));
});

t('換 timeframe / benchmark 必須換鍵', () => {
  assert.notStrictEqual(sma.cacheKeyOf(baseRrg, 'rule'),
    sma.cacheKeyOf(Object.assign({}, baseRrg, { timeframe: 'daily' }), 'rule'));
  assert.notStrictEqual(sma.cacheKeyOf(baseRrg, 'rule'),
    sma.cacheKeyOf(Object.assign({}, baseRrg, { benchmark: 'QQQ' }), 'rule'));
});

t('mode 不同 → 鍵不同（rule 與 auto 的產物不可互換）', () => {
  assert.notStrictEqual(sma.cacheKeyOf(baseRrg, 'rule'), sma.cacheKeyOf(baseRrg, 'auto'));
});

t('缺欄位用佔位符，不會與前綴互撞', () => {
  const a = sma.cacheKeyOf({ timeframe: 'weekly' }, 'rule');
  const b = sma.cacheKeyOf({ timeframe: 'weekly', window: '1y' }, 'rule');
  assert.notStrictEqual(a, b);
  assert.strictEqual(a.split('|').length, b.split('|').length, '欄位數不一致，會撞鍵');
});

console.log(`\n結果：${pass} 通過 / ${fail} 失敗`);
if (fail) process.exit(1);
