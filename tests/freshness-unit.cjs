#!/usr/bin/env node
'use strict';

/**
 * 資料新鮮度狀態機 — 單元測試（規格 §7.1）
 * ==========================================
 * 執行：node tests/freshness-unit.cjs
 *
 * ── 為什麼這支一定要存在 ────────────────────────────────────────
 *
 * 這功能的失敗模式是「算錯」，而算錯的表現是一顆**綠色**的燈。
 * 綠燈不會拋錯、不會寫 console、不會有人回報——它就是看起來沒問題。
 *
 * 反過來說，若門檻寫反（例如把 `>` 寫成 `<`），症狀是**永遠紅燈**，
 * 使用者幾次之後就學會忽略它，於是真正的故障也一起被忽略。
 *
 * 兩種錯都只能靠固定時間的測資抓出來。所以這裡把「現在」釘死在
 * 2026-12-05T06:00+08:00，逐格驗六個測資與邊界。
 *
 * ── 為什麼用 vm 載入 public/freshness.js，而不是複製一份邏輯 ────
 * 複製一份就變成「測試自己的實作」，正式碼改壞時測試照樣綠。
 * 這裡直接把瀏覽器用的那一份載進沙箱，只取 evaluate 這個純函式
 * （它不碰 DOM、不讀 Date.now，時間由參數注入）。
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'public', 'freshness.js');

let pass = 0;
let fail = 0;
const failures = [];

function ok(name, cond, detail) {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    failures.push(name + (detail ? ' — ' + detail : ''));
    console.log(`  ✗ ${name}${detail ? '\n      ' + detail : ''}`);
  }
}

function section(t) { console.log('\n' + t); }

/* ── 載入受測模組：沙箱裡沒有 document，所以不會自動 init ── */
const sandbox = {};
sandbox.window = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(SRC, 'utf8'), sandbox, { filename: 'public/freshness.js' });

const F = sandbox.Freshness || (sandbox.window && sandbox.window.Freshness);
if (!F || typeof F.evaluate !== 'function') {
  console.error('✗ public/freshness.js 未掛上 window.Freshness.evaluate');
  process.exit(1);
}

/* ── 固定的「現在」：2026-12-05 06:00 HKT ── */
const NOW = new Date('2026-12-05T06:00:00+08:00').getTime();
function ago(h) { return new Date(NOW - h * 3600000).toISOString(); }
function daysAgo(d) { return ago(d * 24); }

/* ── 造快照 ── */
function healthOk(over) {
  const base = {
    ok: true, service: 'stock-entry-analyzer', commit: '6f2fe70', branch: 'main',
    startedAt: NOW - 1366000, uptimeSec: 1366,
    telegram: true, llm: { configured: true, source: 'env', model: 'x' }
  };
  return Object.assign({}, base, over || {});
}
function trackerOk(over) {
  const base = {
    ok: true,
    job: { lastRunAt: NOW - 1800000, lastRunKey: '2026-12-04', pendingPickDates: [] },
    ledger: { records: 14, persistent: true, updatedAt: daysAgo(0.3) },
    notifier: {
      enabled: true, configured: true, today: '2026-12-05', sentToday: false,
      lastSent: { date: '2026-12-04', at: daysAgo(0.3), messages: 1 }
    }
  };
  return Object.assign({}, base, over || {});
}
function snap(hData, tData) {
  return {
    health: hData === null
      ? { state: 'fail', status: 502, data: null, error: { kind: 'http', status: 502 } }
      : { state: 'ok', status: 200, data: hData, error: null },
    tracker: tData === null
      ? { state: 'fail', status: 0, data: null, error: { kind: 'timeout' } }
      : { state: 'ok', status: 200, data: tData, error: null }
  };
}

/* ================================================================
   §7.1 六個測資
   ================================================================ */
section('1. 狀態機六個測資（規格 §7.1）');

/* #1 全綠基準：updatedAt 0.3 天、pending 空、lastSent 0.3 天 */
{
  const r = F.evaluate(snap(healthOk(), trackerOk()), NOW);
  ok('#1 全新鮮 → healthy（綠）', r.level === 'healthy', `實際 ${r.level} / ${r.reasons.join(',')}`);
  ok('#1 晶片文字為「資料 MM-DD · 正常」', /^資料 \d{2}-\d{2} · 正常$/.test(r.chipText), r.chipText);
}

/* #2 名單未併入帳本 */
{
  const t = trackerOk();
  t.job.pendingPickDates = ['2026-12-04'];
  const r = F.evaluate(snap(healthOk(), t), NOW);
  ok('#2 有待併入名單 → stale（黃）', r.level === 'stale', `實際 ${r.level}`);
  ok('#2 理由含 PENDING_PICKS', r.reasons.indexOf('PENDING_PICKS') >= 0, r.reasons.join(','));
}

/* #3 今日線上實況：lastSent = 2026-11-28（7 天前）+ pending 空 + 資料新鮮 */
{
  const t = trackerOk();
  t.notifier.lastSent = { date: '2026-11-28', at: '2026-11-27T18:04:02.781Z', messages: 1 };
  const r = F.evaluate(snap(healthOk(), t), NOW);
  ok('#3 推播 7 天未發 → stale（黃），不是 healthy', r.level === 'stale', `實際 ${r.level}`);
  ok('#3 推播列顯示天數非「今天已發」', /天前/.test(r.rows[2].v), r.rows[2].v);
  ok('#3 推播列標記為異常（bad=true）', r.rows[2].bad === true);
}

/* #4 資料過期 4 天（> 72h）→ 降級 */
{
  const t = trackerOk();
  t.ledger.updatedAt = daysAgo(4);
  const r = F.evaluate(snap(healthOk(), t), NOW);
  ok('#4 資料 4 天未更新 → degraded（紅）', r.level === 'degraded', `實際 ${r.level}`);
  ok('#4 晶片文字為「無法確認 · 降級」', r.chipText === '無法確認 · 降級', r.chipText);
}

/* #5 服務掛：health.ok = false */
{
  const r = F.evaluate(snap(healthOk({ ok: false }), trackerOk()), NOW);
  ok('#5 health.ok=false → degraded（紅）', r.level === 'degraded', `實際 ${r.level}`);
  ok('#5 理由含 HEALTH_NOT_OK', r.reasons.indexOf('HEALTH_NOT_OK') >= 0, r.reasons.join(','));
}

/* #5b HTTP 500（請求層失敗）*/
{
  const s = snap(healthOk(), trackerOk());
  s.health = { state: 'fail', status: 500, data: null, error: { kind: 'http', status: 500 } };
  const r = F.evaluate(s, NOW);
  ok('#5b /api/health HTTP 500 → degraded（紅）', r.level === 'degraded', `實際 ${r.level}`);
  ok('#5b 服務列顯示可診斷原因', /無法取得（HTTP 500）/.test(r.rows[3].v), r.rows[3].v);
}

/* #6 一支失敗、另一支正常 → 不得為 healthy */
{
  const r = F.evaluate(snap(healthOk(), null), NOW);   // tracker 逾時
  ok('#6 只有 tracker 失敗 → 不得為 healthy', r.level !== 'healthy', `實際 ${r.level}`);
  ok('#6 降一級為 stale（黃）', r.level === 'stale', `實際 ${r.level}`);
  ok('#6 資料截止列顯示「無法取得（逾時 8s）」', /無法取得（逾時/.test(r.rows[0].v), r.rows[0].v);
  ok('#6 理由含 PARTIAL_ENDPOINT_FAILURE', r.reasons.indexOf('PARTIAL_ENDPOINT_FAILURE') >= 0, r.reasons.join(','));
}

/* ================================================================
   邊界：規格沒列，但錯了會產生假綠燈
   ================================================================ */
section('2. 邊界（全部是「錯了會假綠」的情況）');

/* 2.1 首屏尚未回應 → unknown，不得先綠 */
{
  const r = F.evaluate({ health: { state: 'pending' }, tracker: { state: 'pending' } }, NOW);
  ok('未回應 → unknown（灰「檢查中」）', r.level === 'unknown' && r.chipText === '檢查中', `${r.level}/${r.chipText}`);
}

/* 2.2 兩支都失敗 → degraded */
{
  const r = F.evaluate(snap(null, null), NOW);
  ok('兩支端點皆失敗 → degraded（紅）', r.level === 'degraded', `實際 ${r.level}`);
  ok('四列全部「無法取得」', r.rows.every((x) => /無法取得/.test(x.v)), JSON.stringify(r.rows.map((x) => x.v)));
}

/* 2.3 updatedAt 不存在 → 黃，不得綠 */
{
  const t = trackerOk();
  t.ledger.updatedAt = null;
  const r = F.evaluate(snap(healthOk(), t), NOW);
  ok('updatedAt 缺失 → stale（黃），不得綠', r.level === 'stale', `實際 ${r.level}`);
  ok('理由含 NO_UPDATED_AT', r.reasons.indexOf('NO_UPDATED_AT') >= 0, r.reasons.join(','));
}

/* 2.4 updatedAt 是壞字串 → 同樣視為「不知道」，不得綠 */
{
  const t = trackerOk();
  t.ledger.updatedAt = 'not-a-date';
  const r = F.evaluate(snap(healthOk(), t), NOW);
  ok('updatedAt 無法解析 → stale（不得綠）', r.level === 'stale', `實際 ${r.level}`);
}

/* 2.5 磁碟沒掛上（persistent=false）→ 降級 */
{
  const t = trackerOk();
  t.ledger.persistent = false;
  const r = F.evaluate(snap(healthOk(), t), NOW);
  ok('ledger.persistent=false → degraded（資料隨時會消失）', r.level === 'degraded', `實際 ${r.level}`);
  ok('理由含 LEDGER_NOT_PERSISTENT', r.reasons.indexOf('LEDGER_NOT_PERSISTENT') >= 0, r.reasons.join(','));
}

/* 2.6 從未發送（lastSent=null）→ 黃，不是綠 */
{
  const t = trackerOk();
  t.notifier.lastSent = null;
  const r = F.evaluate(snap(healthOk(), t), NOW);
  ok('推播從未發送 → stale（黃）', r.level === 'stale', `實際 ${r.level}`);
  ok('推播列顯示「從未發送」', r.rows[2].v === '從未發送', r.rows[2].v);
}

/* 2.7 心跳門檻邊界：剛好 72h 合格、72.5h 不合格 */
{
  const t1 = trackerOk();
  t1.notifier.lastSent = { date: '2026-12-02', at: ago(72) };
  const r1 = F.evaluate(snap(healthOk(), t1), NOW);
  ok('心跳剛好 72h → 仍為 healthy（G0-2 門檻 72h）', r1.level === 'healthy', `實際 ${r1.level} / ${r1.reasons.join(',')}`);

  const t2 = trackerOk();
  t2.notifier.lastSent = { date: '2026-12-02', at: ago(72.5) };
  const r2 = F.evaluate(snap(healthOk(), t2), NOW);
  ok('心跳 72.5h → stale', r2.level === 'stale', `實際 ${r2.level}`);
}

/* 2.8 資料年齡邊界：剛好 24h 合格、24.5h 不合格 */
{
  const t1 = trackerOk();
  t1.ledger.updatedAt = ago(24);
  const r1 = F.evaluate(snap(healthOk(), t1), NOW);
  ok('資料剛好 24h → 仍為 healthy', r1.level === 'healthy', `實際 ${r1.level}`);

  const t2 = trackerOk();
  t2.ledger.updatedAt = ago(24.5);
  const r2 = F.evaluate(snap(healthOk(), t2), NOW);
  ok('資料 24.5h → stale', r2.level === 'stale', `實際 ${r2.level}`);

  const t3 = trackerOk();
  t3.ledger.updatedAt = ago(72.5);
  const r3 = F.evaluate(snap(healthOk(), t3), NOW);
  ok('資料 72.5h → degraded（不是 stale）', r3.level === 'degraded', `實際 ${r3.level}`);
}

/* 2.9 上游旗標關閉 → 至少黃 */
{
  const r1 = F.evaluate(snap(healthOk({ telegram: false }), trackerOk()), NOW);
  ok('telegram=false → stale（黃）', r1.level === 'stale', `實際 ${r1.level}`);

  const r2 = F.evaluate(snap(healthOk({ llm: { configured: false } }), trackerOk()), NOW);
  ok('llm.configured=false → stale（黃）', r2.level === 'stale', `實際 ${r2.level}`);
}

/* 2.10 pendingPickDates 欄位缺失 → 不得綠（避免 `arr || []` 的假綠） */
{
  const t = trackerOk();
  delete t.job.pendingPickDates;
  const r = F.evaluate(snap(healthOk(), t), NOW);
  ok('pendingPickDates 欄位缺失 → stale（不得綠）', r.level === 'stale', `實際 ${r.level}`);
  ok('理由含 NO_PENDING_FIELD', r.reasons.indexOf('NO_PENDING_FIELD') >= 0, r.reasons.join(','));
}

/* ================================================================
   顯示層的硬規則
   ================================================================ */
section('3. 顯示層規則');

/* 3.1 lastRunKey 是「名單日」，文案不得寫成「今天跑過」 */
{
  const t = trackerOk();
  t.job.lastRunKey = '2026-12-04';       // 週五，今天是週六
  const r = F.evaluate(snap(healthOk(), t), NOW);
  ok('排程列寫「名單日 12-04」', /^名單日 12-04$/.test(r.rows[1].v), r.rows[1].v);
  ok('排程列不得出現「今日」或「今天已執行」', !/今日|今天/.test(r.rows[1].v + r.rows[1].note), r.rows[1].note);
}

/* 3.2 每個 level 的 aria-label 都要說得出狀態（螢幕閱讀器在手機上只看到圓點） */
{
  ['unknown', 'healthy', 'stale', 'degraded'].forEach(function () { /* 佔位，逐項在下列斷言 */ });
  const cases = [
    ['healthy', snap(healthOk(), trackerOk())],
    ['stale', snap(healthOk(), (function () { const t = trackerOk(); t.notifier.lastSent = null; return t; })())],
    ['degraded', snap(healthOk({ ok: false }), trackerOk())],
    ['unknown', { health: { state: 'pending' }, tracker: { state: 'pending' } }]
  ];
  cases.forEach((c) => {
    const r = F.evaluate(c[1], NOW);
    ok(`aria-label 於 ${c[0]} 有實際文字`, /^資料新鮮度：/.test(r.ariaLabel) && r.ariaLabel.length > 8, r.ariaLabel);
  });
}

/* 3.3 四列一定要有 4 筆，且不得為空字串（紅線：失敗也要可診斷） */
{
  const r = F.evaluate(snap(healthOk(), trackerOk()), NOW);
  ok('面板固定四列', r.rows.length === 4, `實際 ${r.rows.length}`);
  ok('四列的標籤與值皆非空', r.rows.every((x) => x.k && x.v), JSON.stringify(r.rows));
  ok('四列的說明文字皆非空', r.rows.every((x) => x.note), JSON.stringify(r.rows.map((x) => x.note)));
}

/* 3.4 模組不得依賴 DOM 才能算狀態（Node 環境已證明可 evaluate） */
{
  ok('無 document 環境下仍可 evaluate（純函式）', typeof F.evaluate === 'function');
  ok('沙箱內未被自動 init（沒有 document 就不碰 DOM）', typeof sandbox.document === 'undefined');
}

console.log('\n────────────────────────────');
console.log(`通過 ${pass} / 失敗 ${fail}`);
if (fail) {
  console.log('\n失敗項目：');
  failures.forEach((f) => console.log('  · ' + f));
  process.exit(1);
}
console.log('EXIT 0');
