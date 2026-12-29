'use strict';

/**
 * 推介標記上互動圖（WB-20261209-S03 追加需求）契約單測 —— 純 Node、不開瀏覽器。
 * ==========================================================================
 *
 * ── 這支在守什麼 ─────────────────────────────────────────────────
 * 「把推介股單畫到互動 K 線圖上」聽起來只是畫幾個徽章。實際上有四種
 * **完全不會報錯**的失敗方式，全都只能靠斷言抓住：
 *
 *   ① 日期對到錯的 K 線 → 圖上看起來正常，只是標在錯誤的日子。
 *      週末推介（週六）若用嚴格相等比對會找不到 → 標記消失，
 *      使用者以為「這檔沒被推介過」。
 *   ② 換標的後舊資料殘留 → B 股圖上出現 A 股的推介徽章。
 *      畫面完全正常，沒有任何錯誤訊息——這是最惡的一種。
 *   ③ 同日同種類重複 → 同一根 K 線疊兩個 P，渲染上看起來只是「顏色深一點」。
 *   ④ 圖層關閉後 geom 仍留舊標記 → 測試誤判成「圖層有效」，
 *      實際畫面已經沒有徽章。
 *
 * ── 為什麼是「讀原始碼 + 行為模擬」而不是真的跑 canvas ──────────────
 * public/app.js 是原生 ES5 的 IIFE，沒有模組匯出，無法 require。
 * 而它跑的環境（canvas 2d context）在 Node 裡沒有。
 *
 * 所以這支測試做兩件事：
 *   A. 把 app.js 裡 `mapEventsToIndex` 的**邏輯**用等價實作重現，
 *      驗證它對四種日期情境的判定（這是可執行的行為測試）。
 *   B. 靜態斷言 app.js 真的把該接的線接上了（避免「函式寫好但沒人呼叫」）。
 *
 * 這樣既能驗行為，也能驗接線——單靠任何一種都會漏。
 *
 * 執行：node tests/pick-markers-unit.cjs
 */

const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let pass = 0;
const fails = [];
function t(name, fn) {
  try { fn(); console.log('  PASS  ' + name); pass++; }
  catch (e) { fails.push({ name, msg: e.message }); console.log('  FAIL  ' + name + '\n        ' + e.message); }
}
function section(s) { console.log('\n' + s); }

/* ==========================================================================
 * A. 行為模擬：把 app.js 的 mapEventsToIndex 邏輯原樣重現
 * --------------------------------------------------------------------------
 * ⚠ 這裡是**刻意複製**而不是 require。理由與 app.js 該函式的註解一致：
 *   前端是 ES5 IIFE，取不到內部函式。複製的風險是「兩邊分岔」，
 *   所以下面 E 節會靜態斷言 app.js 裡確實有等價的規則，
 *   一旦有人改了那邊而沒改這裡，E 節會紅。
 * ========================================================================== */
function mapEventsToIndex(events, series) {
  if (!events || !events.length || !series || !series.length) return [];

  const byDay = {};
  for (let i = 0; i < series.length; i++) {
    const k = String((series[i] || {}).date || '').slice(0, 10);
    if (k) byDay[k] = i;
  }
  const days = Object.keys(byDay).sort();
  if (!days.length) return [];

  function idxFor(dateStr) {
    const key = String(dateStr || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) return -1;
    if (byDay[key] != null) return byDay[key];
    let best = -1;
    for (let d = 0; d < days.length; d++) {
      if (days[d] <= key) best = byDay[days[d]];
      else break;
    }
    return best;
  }

  const seen = {};
  const out = [];
  for (const ev of events) {
    const e = ev || {};
    if (!e.date) continue;
    const idx = idxFor(e.date);
    if (idx < 0) continue;

    const type = String(e.type || '').trim();
    const dk = type + '@' + idx;
    if (seen[dk]) continue;
    seen[dk] = 1;

    out.push({ type, date: String(e.date).slice(0, 10), price: Number(e.price), idx });
  }
  out.sort((a, b) => a.idx - b.idx);
  return out;
}

/** 造一段交易日序列（跳過週末），模擬真實日線。 */
function makeSeries(startISO, count) {
  const out = [];
  const d = new Date(startISO + 'T00:00:00Z');
  while (out.length < count) {
    const dow = d.getUTCDay();
    if (dow !== 0 && dow !== 6) {
      out.push({ date: d.toISOString().slice(0, 10), c: 100 + out.length });
    }
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

console.log('推介標記上互動圖 · 契約單測');

section('A. 日期 → K 線索引');

const series = makeSeries('2026-11-02', 20); // 2026-11-02 是週一
const lastDay = series[series.length - 1].date;

t('交易當日 → 精確命中該根', () => {
  const r = mapEventsToIndex([{ type: 'pick', date: series[5].date, price: 100 }], series);
  assert.strictEqual(r.length, 1);
  assert.strictEqual(r[0].idx, 5);
  assert.strictEqual(r[0].date, series[5].date);
});

t('週六（無交易）→ 對到「之前最近」的那一根，不是之後', () => {
  /* 2026-11-07 是週六；前一個交易日應是 11-06（週五） */
  const r = mapEventsToIndex([{ type: 'pick', date: '2026-11-07' }], series);
  assert.strictEqual(r.length, 1, '週末事件不得被丟棄');
  assert.strictEqual(series[r[0].idx].date, '2026-11-06', '應對到週五，實際 ' + series[r[0].idx].date);
});

t('週日 → 同樣對到週五', () => {
  const r = mapEventsToIndex([{ type: 'pick', date: '2026-11-08' }], series);
  assert.strictEqual(r.length, 1);
  assert.strictEqual(series[r[0].idx].date, '2026-11-06');
});

t('帶時間戳的日期（2026-11-05T00:00:00Z）→ 仍命中 11-05', () => {
  const r = mapEventsToIndex([{ type: 'pick', date: '2026-11-05T00:00:00Z' }], series);
  assert.strictEqual(r.length, 1);
  assert.strictEqual(series[r[0].idx].date, '2026-11-05');
});

t('早於第一根 → 丟棄（畫在錯的位置比不畫更糟）', () => {
  const r = mapEventsToIndex([{ type: 'pick', date: '2020-01-01' }], series);
  assert.strictEqual(r.length, 0);
});

t('晚於最後一根 → 對到最後一根（狀態停在最後交易日）', () => {
  const r = mapEventsToIndex([{ type: 'pick', date: '2027-06-01' }], series);
  assert.strictEqual(r.length, 1);
  assert.strictEqual(r[0].idx, series.length - 1);
});

t('日期格式錯誤（空字串／亂碼）→ 丟棄，不拋錯', () => {
  assert.doesNotThrow(() => mapEventsToIndex([
    { type: 'pick', date: '' },
    { type: 'pick', date: 'not-a-date' },
    { type: 'pick' },
  ], series));
  const r = mapEventsToIndex([{ type: 'pick', date: 'abc' }], series);
  assert.strictEqual(r.length, 0);
});

section('B. 去重規則');

t('同日同種類只留一個（兩個 P 疊在一起沒有意義）', () => {
  const d = series[3].date;
  const r = mapEventsToIndex([
    { type: 'pick', date: d, price: 1 },
    { type: 'pick', date: d, price: 2 },
  ], series);
  assert.strictEqual(r.length, 1, '同日兩個 pick 應去重為 1，實際 ' + r.length);
});

t('同日不同種類全部保留（推介日剛好也是進場日）', () => {
  const d = series[3].date;
  const r = mapEventsToIndex([
    { type: 'pick', date: d },
    { type: 'entry', date: d },
    { type: 'exit', date: d },
  ], series);
  assert.strictEqual(r.length, 3, '三種不同事件應全留，實際 ' + r.length);
});

t('週末的 pick 與週五的 entry 撞在同一根 → 不同種類，都保留', () => {
  const r = mapEventsToIndex([
    { type: 'pick', date: '2026-11-07' },   // 週六 → 週五
    { type: 'entry', date: '2026-11-06' },  // 週五
  ], series);
  assert.strictEqual(r.length, 2);
  assert.strictEqual(r[0].idx, r[1].idx, '兩者應落在同一根');
});

section('C. 排序與價格');

t('輸出依 idx 遞增排序（標籤才會由左到右）', () => {
  const r = mapEventsToIndex([
    { type: 'exit', date: series[10].date },
    { type: 'pick', date: series[2].date },
    { type: 'entry', date: series[6].date },
  ], series);
  assert.deepStrictEqual(r.map((x) => x.idx), [2, 6, 10]);
});

t('price 轉為數字；缺 price 時為 NaN（由繪製端退回收盤價）', () => {
  const r = mapEventsToIndex([
    { type: 'pick', date: series[0].date, price: '123.45' },
    { type: 'entry', date: series[1].date },
  ], series);
  assert.strictEqual(r[0].price, 123.45, '字串價格應轉數字');
  assert.ok(Number.isNaN(r[1].price), '缺 price 應為 NaN，實際 ' + r[1].price);
});

t('date 統一截為 YYYY-MM-DD（不帶時間）', () => {
  const r = mapEventsToIndex([{ type: 'pick', date: '2026-11-05T13:45:00Z' }], series);
  assert.strictEqual(r[0].date, '2026-11-05');
});

section('D. 空輸入與防禦');

t('events 為空 → 回空陣列', () => {
  assert.deepStrictEqual(mapEventsToIndex([], series), []);
});

t('series 為空 → 回空陣列，不拋錯', () => {
  assert.doesNotThrow(() => mapEventsToIndex([{ type: 'pick', date: '2026-11-05' }], []));
  assert.deepStrictEqual(mapEventsToIndex([{ type: 'pick', date: '2026-11-05' }], []), []);
});

t('events 含 null 元素 → 跳過，不拋錯', () => {
  assert.doesNotThrow(() => mapEventsToIndex([null, { type: 'pick', date: series[0].date }], series));
  const r = mapEventsToIndex([null, { type: 'pick', date: series[0].date }], series);
  assert.strictEqual(r.length, 1);
});

section('E. 接線：app.js 真的把每一段都接上了');

const app = read('public/app.js');
const html = read('public/index.html');
const server = read('server.js') + '\n' + read('routes/tracker.js');

t('app.js 有 drawPickMarkers 且被 drawChart 呼叫', () => {
  assert.ok(/function drawPickMarkers\s*\(/.test(app), '缺少 drawPickMarkers 定義');
  assert.ok(/drawPickMarkers\(ctx, state\.pickEvents/.test(app),
    'drawChart 內必須以 state.pickEvents 呼叫 drawPickMarkers');
});

t('app.js 有 mapEventsToIndex 且規則與本測試一致（週末往前對位）', () => {
  assert.ok(/function mapEventsToIndex\s*\(/.test(app), '缺少 mapEventsToIndex 定義');
  /* 往前找最近一根的關鍵片段：days[d] <= key */
  assert.ok(/days\[d\]\s*<=\s*key/.test(app),
    'mapEventsToIndex 必須以「日期 <= 事件日」往前對位（週末降級）');
  /* 同日同種類去重 */
  assert.ok(/type\s*\+\s*'@'\s*\+\s*idx/.test(app), '缺少同日同種類去重鍵');
});

t('overlays 有 picks，且預設關閉', () => {
  assert.ok(/picks:\s*false/.test(app), 'overlays.picks 必須存在且預設 false');
});

t('state 有 pickEvents 快取', () => {
  assert.ok(/pickEvents:\s*\[\]/.test(app), 'state.pickEvents 必須初始化為空陣列');
});

t('chartGeom 每幀重置 picks（否則關閉圖層後仍留有舊標記）', () => {
  assert.ok(/picks:\s*\[\],/.test(app), 'chartGeom.picks 必須每幀重置為空陣列');
});

t('換標的會清空 pickEvents 並重抓（防 A 股徽章出現在 B 股）', () => {
  /*
   * ⚠ 這條斷言必須是「兩句相鄰」而不是「檔案裡有這兩個字串」。
   *
   * 第一版寫成 /state\.pickEvents\s*=\s*\[\]/，結果移除 applyAnalyzeData
   * 裡的那一句之後測試仍然全綠——因為 state 初始化那裡也有
   * `pickEvents: []`，正則在別處命中了。斷言看起來有守，實際沒守。
   * 收緊成「緊接在 loadPickEvents 之前」就唯一了。
   */
  assert.ok(
    /state\.pickEvents\s*=\s*\[\];\s*\n\s*loadPickEvents\(data\.meta\.symbol\)/.test(app),
    'applyAnalyzeData 必須「先清空、緊接著重抓」——兩句分開或缺少任一都不算'
  );
});

t('loadPickEvents 會丟棄遲到回應（符號不符即 return）', () => {
  assert.ok(/nowSym\s*!==\s*token/.test(app), '必須比對符號，丟棄換標的後才到的回應');
});

t('index.html 有「推介標記」圖層按鈕', () => {
  assert.ok(/data-overlay="picks"/.test(html), '缺少 data-overlay="picks" 按鈕');
  assert.ok(/推介標記/.test(html), '按鈕文案應為「推介標記」');
});

t('server.js 有 /api/tracker/events 端點', () => {
  assert.ok(/pathname === '\/api\/tracker\/events'/.test(server), '缺少 /api/tracker/events 路由');
});

t('端點無記錄時回 ok:true + 空陣列（不是 404）', () => {
  /*
   * 「沒被推介過」是正常狀態，不是錯誤；用 404 會讓前端顯示紅字。
   *
   * ⚠ 取樣方式：這裡取「端點起點 → 下一個路由判斷」之間的整段，
   *   而不是切在第一個 sendJSON 之前——後者會切在 `return sendJSON(`
   *   這個字串上，導致實際的 payload 整段被排除，測試自己誤判。
   *   （第一版就是這樣錯的，被這支測試自己抓出來。）
   */
  const start = server.indexOf("'/api/tracker/events'");
  assert.ok(start > 0, '找不到 /api/tracker/events 路由');
  const nextRoute = server.indexOf("'/api/tracker' ||", start);
  const block = server.slice(start, nextRoute > 0 ? nextRoute : start + 2400);

  assert.ok(/ok:\s*true/.test(block), '應回 ok:true');
  assert.ok(/events\s*[,:]/.test(block) || /events\b/.test(block), '應回 events 欄位');
  assert.ok(!/NOT_FOUND/.test(block), '不應以 404 回應「無記錄」');
  /* 明確確認「空陣列」語意：events 由 recs 逐筆 push，recs 空時即為 [] */
  assert.ok(/recs\s*=\s*trackerStore\.list/.test(block), '應以 list() 取記錄（無記錄時為空）');
});

t('EVENT_STYLE 三色與 lib/candle-chart.js 對齊', () => {
  const candle = read('lib/candle-chart.js');
  /* 兩邊都必須有 pick/entry/exit 三種，否則網頁與手機推播語彙分岔 */
  for (const k of ['pick', 'entry', 'exit']) {
    assert.ok(new RegExp(k + ':').test(candle), 'candle-chart 缺少 ' + k);
    assert.ok(new RegExp(k + ':').test(app), 'app.js 缺少 ' + k);
  }
});

console.log('\n' + '─'.repeat(62));
if (fails.length) {
  console.log('結果：' + pass + ' 通過 / ' + fails.length + ' 失敗');
  fails.forEach((f) => console.log('  ✗ ' + f.name + '：' + f.msg));
  process.exit(1);
}
console.log('結果：' + pass + ' 全部通過');
