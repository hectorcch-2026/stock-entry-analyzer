'use strict';

/*
 * 週期粒度守衛（lib/datasource.js）單元測試
 * ================================================================
 *
 * ── 這個測試在防什麼 ────────────────────────────────────────
 *
 * 「小時線」上線時發現一個**靜默錯誤**：騰訊行情收到 interval=1h
 * 會一律回傳**日線**。HTTP 200、資料完整、無錯誤 ——
 * 使用者按下「小時」看到的是日 K，而副標寫著「小時線」。
 *
 * 這種錯誤沒有其他機制能發現：
 *   · 沒有拋例外（console 乾淨）
 *   · 根數看起來合理（66 根日線 vs 66 根小時線）
 *   · 價位也正確（真的是那天的 OHLC）
 * 唯一能分辨的是**相鄰兩根的間隔**：24 小時 vs 1 小時。
 *
 * 所以本測試的核心斷言是「日線序列在 1h 請求下必須被拒絕」。
 * 這個測試完全離線：不呼叫任何上游，用人工造的序列驗證契約。
 *
 * 為什麼要離線：若靠打真實上游來測，一旦上游行為改變（或斷網），
 * 測試本身的紅綠就跟著不可靠 —— 而守衛的職責正是「上游行為不如預期
 * 時要出聲」，用一個會隨上游變動的測試去驗它，等於沒驗。
 *
 * 執行：node tests/granularity-guard.cjs
 */

const assert = require('assert');
const path = require('path');
const ds = require(path.join(__dirname, '..', 'lib', 'datasource'));

let pass = 0;
let fail = 0;
const failures = [];

function t(name, fn) {
  try {
    fn();
    pass += 1;
    console.log('  ✓', name);
  } catch (e) {
    fail += 1;
    failures.push({ name, msg: e.message });
    console.log('  ✗', name, '—', e.message);
  }
}

/**
 * 造等間隔的 K 線。
 * @param {number} n 根數
 * @param {number} stepMs 相鄰間隔（毫秒）
 */
function mkSeries(n, stepMs) {
  const base = Date.UTC(2026, 0, 5, 14, 30, 0);
  const out = [];
  for (let i = 0; i < n; i += 1) {
    out.push({
      t: base + i * stepMs,
      o: 100 + i, h: 101 + i, l: 99 + i, c: 100.5 + i, v: 1000,
    });
  }
  return out;
}

const H = 3600000;
const D = 24 * H;

console.log('\n週期粒度守衛');

/* ── A. 必須擋下的情況（守衛存在的理由） ─────────────────── */
console.log('\nA. 靜默替換必須被擋下');

t('1h 請求 + 日線序列（24h 間隔）→ 拒絕', () => {
  const g = ds.checkGranularity('1h', mkSeries(20, D));
  assert.strictEqual(g.ok, false, '應判定為粒度不符');
  assert.ok(/24\.00 小時/.test(g.reason), `reason 應指出 24 小時，實得 ${g.reason}`);
});

t('1h 請求 + 週線序列（7d 間隔）→ 拒絕', () => {
  const g = ds.checkGranularity('1h', mkSeries(20, 7 * D));
  assert.strictEqual(g.ok, false);
});

t('1m 請求 + 小時序列（1h 間隔）→ 拒絕', () => {
  const g = ds.checkGranularity('1m', mkSeries(20, H));
  assert.strictEqual(g.ok, false);
});

t('30m 請求 + 日線序列（24h 間隔）→ 拒絕', () => {
  const g = ds.checkGranularity('30m', mkSeries(20, D));
  assert.strictEqual(g.ok, false);
});

t('30m 請求 + 小時序列（2 倍差距）→ 放行（容許倍數刻意設 3，見下）', () => {
  /*
   * ── 為什麼 2 倍不算「粒度不符」────────────────────────────
   *
   * 容許倍數設 3，不是設 1（嚴格相等）。
   * 真實盤中資料本來就有大於名目間隔的空檔：
   *   港股的午休（12:00→13:00）讓部分間隔是 2 倍；
   *   美股盤前／盤後與半日市也會產生零星長間隔。
   * 用中位數已經濾掉「少數」長間隔，但把倍數壓到 1 或 1.5
   * 仍會讓這些市場的正常資料被誤判成「粒度不符」——
   * 那比漏擋一個 2 倍替換更糟：正常的圖直接畫不出來。
   *
   * 這個專案實際只用 1h，而 1h vs 日線是 24 倍，
   * 3 倍門檻把它擋得綽綽有餘（見上方 A 組斷言）。
   * 這條斷言是用來鎖住「3 倍是有意的選擇」這個事實。
   */
  assert.strictEqual(ds.checkGranularity('30m', mkSeries(20, H)).ok, true);
});

/* ── B. 必須放行的情況（不可誤殺） ───────────────────────── */
console.log('\nB. 正確粒度必須放行');

t('1h 請求 + 小時序列 → 放行', () => {
  assert.strictEqual(ds.checkGranularity('1h', mkSeries(20, H)).ok, true);
});

t('5m 請求 + 5 分鐘序列 → 放行', () => {
  assert.strictEqual(ds.checkGranularity('5m', mkSeries(20, 5 * 60000)).ok, true);
});

t('1h 請求 + 含週末空檔的小時序列 → 放行（中位數不受少數長間隔影響）', () => {
  /*
   * 這是「為什麼用中位數」的關鍵案例。
   * 真實小時線在週五收盤到週一開盤之間有 60+ 小時空檔，
   * 但那只佔全部間隔的一小部分。若用平均數，這個空檔會把
   * 平均值拉高到可能誤判；中位數則穩定落在 1 小時。
   */
  const s = mkSeries(50, H);
  // 在第 40 與 41 根之間插一個週末空檔（把後面整段往後推 60 小時）
  for (let i = 41; i < s.length; i += 1) s[i].t += 60 * H;
  assert.strictEqual(ds.checkGranularity('1h', s).ok, true);
});

t('日線請求不做檢查（既有行為不受影響）', () => {
  // 即使間隔看起來「怪」，1d 也不檢查 —— 見 lib/datasource.js 的說明
  assert.strictEqual(ds.checkGranularity('1d', mkSeries(20, 37 * H)).ok, true);
});

t('週線請求不做檢查', () => {
  assert.strictEqual(ds.checkGranularity('1wk', mkSeries(20, 999 * H)).ok, true);
});

/* ── C. 邊界：不足 2 根無法判斷，不可誤殺 ────────────────── */
console.log('\nC. 邊界情況');

t('只有 1 根 → 放行（無法算間隔，不該因此拒絕）', () => {
  assert.strictEqual(ds.checkGranularity('1h', mkSeries(1, H)).ok, true);
});

t('空陣列 → 放行（空資料由其他層處理，不是粒度的問題）', () => {
  assert.strictEqual(ds.checkGranularity('1h', []).ok, true);
});

t('null → 放行（不因型別而拋錯）', () => {
  assert.strictEqual(ds.checkGranularity('1h', null).ok, true);
});

t('未定義的週期（如 3m）→ 放行（不在守衛範圍）', () => {
  assert.strictEqual(ds.checkGranularity('3m', mkSeries(20, D)).ok, true);
});

/* ── D. medianGapMs 本身 ─────────────────────────────────── */
console.log('\nD. 中位間隔計算');

t('等間隔序列的中位數等於該間隔', () => {
  assert.strictEqual(ds.medianGapMs(mkSeries(10, H)), H);
});

t('少於 2 根回 null', () => {
  assert.strictEqual(ds.medianGapMs(mkSeries(1, H)), null);
  assert.strictEqual(ds.medianGapMs([]), null);
});

t('亂序時間戳不產生負間隔', () => {
  const s = mkSeries(10, H);
  // 交換兩根的時間，模擬上游排序異常
  const tmp = s[3].t; s[3].t = s[4].t; s[4].t = tmp;
  const g = ds.medianGapMs(s);
  assert.ok(g === null || g > 0, `中位間隔不可為負，實得 ${g}`);
});

/* ── E. 契約：函式已對外公開 ─────────────────────────────── */
console.log('\nE. 對外契約');

t('checkGranularity / medianGapMs / INTERVAL_MS 已匯出', () => {
  assert.strictEqual(typeof ds.checkGranularity, 'function');
  assert.strictEqual(typeof ds.medianGapMs, 'function');
  assert.ok(ds.INTERVAL_MS && ds.INTERVAL_MS['1h'] === H);
});

/* ── F. 來源排序：暫時降級不得變成永久降級 ─────────────────── */
console.log('\nF. 來源熔斷恢復（D20261206-05）');

/*
 * 這一組在防一個「沒有錯誤訊息、但整站功能靜默消失」的故障：
 *
 *   Yahoo 被 429 限流 → 冷卻 5 分鐘 → 備援騰訊成功 → lastSource='tencent'
 *   → 5 分鐘後冷卻解除，Yahoo 明明活了，卻因為「上次成功者優先」
 *     仍排在騰訊後面 → 全站從此跑在騰訊源上（新聞、復權價全失效），
 *     直到有人重啟行程。
 *
 * 斷言的是排序本身（純函式），不需要真的等 5 分鐘。
 */
const T = ds.__test;

t('冷卻期內 Yahoo 讓位，備援排在前面', () => {
  T.reset();
  T.penalize('yahoo');
  T.setLastSource('tencent');
  const order = T.orderedProviders().map((p) => p.name);
  assert.strictEqual(order[0], 'tencent', `冷卻期內應由備援領頭，實得 ${order.join(',')}`);
  assert.strictEqual(order[order.length - 1], 'yahoo', '冷卻者應墊底但不排除');
});

t('冷卻到期後 Yahoo 回歸第一位（不會被 lastSource 永久霸佔）', () => {
  T.reset();
  T.penalize('yahoo');
  T.setLastSource('tencent');
  // 模擬冷卻到期：真實情況由 5 分鐘計時器自動清除，這裡直接解除
  T.clearPenalty('yahoo');
  assert.strictEqual(T.isPenalized('yahoo'), false);
  const order = T.orderedProviders().map((p) => p.name);
  assert.strictEqual(order[0], 'yahoo', `冷卻解除後首選應回歸，實得 ${order.join(',')}`);
});

t('復權取數（chartWithAdj）優先具復權能力來源：yahoo → eastmoney → tencent', () => {
  T.reset();
  T.setLastSource('tencent');   // 上一次成功是騰訊（adj:none）
  const order = T.orderedProvidersByAdj().map((p) => p.name);
  assert.deepStrictEqual(order, ['yahoo', 'eastmoney', 'tencent'],
    `復權優先序錯了：${order.join(',')}`);
});

t('復權取數時，冷卻中的來源仍墊底（不因復權能力強就排前面白等）', () => {
  T.reset();
  T.penalize('yahoo');
  T.setLastSource('yahoo');
  const order = T.orderedProvidersByAdj().map((p) => p.name);
  assert.strictEqual(order[order.length - 1], 'yahoo', `冷卻者應墊底，實得 ${order.join(',')}`);
  assert.strictEqual(order[0], 'eastmoney', `應由東方財富接手，實得 ${order.join(',')}`);
});

t('ADJ_RANK 明示騰訊為 0（未復權，只能當最後備援）', () => {
  assert.strictEqual(T.ADJ_RANK.tencent, 0);
  assert.ok(T.ADJ_RANK.yahoo > T.ADJ_RANK.eastmoney, 'Yahoo 應高於東方財富');
  T.reset();
});

console.log(`\n=== 結果：${pass} 通過，${fail} 失敗 ===\n`);
if (fail) {
  console.log('失敗項目：');
  failures.forEach((f, i) => console.log(`  ${i + 1}. ${f.name} — ${f.msg}`));
  process.exit(1);
}
