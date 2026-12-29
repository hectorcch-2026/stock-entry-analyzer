'use strict';

/**
 * 看盤工作台模組整合契約單測 —— 純 Node、不開瀏覽器。
 * ==========================================================================
 *
 * ── 這支在守什麼 ─────────────────────────────────────────────────
 * 這一輪修的三個缺陷共同特徵是：**畫面看起來完全正常**。
 * 沒有 4xx、沒有 exception、沒有任何一處紅色——所以只能靠斷言守住。
 *
 *   ① 重複請求：loadRecBasis 抓整本帳本（limit=200）再前端掃一筆，
 *      而它一次開頁會被呼叫 2～4 次。症狀只有「網路面板數字比較大」。
 *   ② 換標的沒真的換：快速切換後 state.data 停在半路那一檔。
 *      標題、K 線、買入區間全是錯的股票，但畫面就像一份正常結果。
 *   ③ 查無結果被報成「伺服器故障」：打錯一個字母看到 500。
 *
 * ── 為什麼是「讀原始碼」而不是真的跑 ────────────────────────────
 * public/app.js 是原生 ES5 IIFE，沒有匯出，無法 require。
 * 真正跑起來需要一個能回答 /api/analyze 的伺服器（3–10 秒/次），
 * 那會讓這支測試從「契約」變成「端到端」，不該進 test:offline。
 *
 * 所以分工是：
 *   · 這支（test:offline）：驗**結構與接線**——請求只問自己那一檔、
 *     兩層狀態存在、序號守衛在成功與失敗兩條路徑都有、
 *     判斷來源是意圖而不是畫面。
 *   · 瀏覽器層的實測（數字見 sw.js v1.0.82 的 changelog）負責
 *     驗「真的只打 1 次」「最終 sym 是 AAPL」。
 *
 * 兩者都要有。只驗結構會漏「接對了但條件寫錯」，
 * 只驗數字則無法在 CI 冷啟動時跑。
 *
 * 執行：node tests/integration-conflicts-unit.cjs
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

const APP = read('public/app.js');
const DS = read('lib/datasource.js');

/* 取一個函式的函式體（從 `function NAME(` 起到大括號配平為止）。
   用大括號配平而不是找下一個 `\n  }`，是因為這些函式內部有
   巢狀的 if/for/try，字串比對很容易提早結束。 */
function fnBody(src, name) {
  const start = src.indexOf('function ' + name + '(');
  if (start < 0) throw new Error('找不到函式 ' + name);
  const open = src.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') { depth -= 1; if (depth === 0) return src.slice(open, i + 1); }
  }
  throw new Error('大括號未配平：' + name);
}

/* ==========================================================================
 * A. 帳本請求：只問自己那一檔，且只問一次
 * ========================================================================== */
section('A. loadRecBasis 不得抓整本帳本');

const LOAD_REC = fnBody(APP, 'loadRecBasis');

t('A1 請求帶 symbol 參數，不再抓整個帳本', () => {
  assert.ok(/\/api\/tracker\?symbol=/.test(LOAD_REC),
    'loadRecBasis 沒有把 symbol 放進請求——它會退回抓整本再前端掃描');
  assert.ok(!/limit=200/.test(LOAD_REC),
    '仍在使用 limit=200：用 200 筆的流量找 1 筆資料');
});

t('A2 limit 收斂到 1（後端 list 先精確過濾才裁切，所以安全）', () => {
  assert.ok(/limit=1(&|'|")/.test(LOAD_REC), 'limit 沒有收到 1');
});

t('A3 symbol 有做 encode（港股 0700.HK 與特殊代碼不出錯）', () => {
  assert.ok(/encodeURIComponent\(want\)/.test(LOAD_REC),
    'symbol 沒有 encodeURIComponent，代碼含點號時行為不確定');
});

t('A4 有「查過就不再問」的快取，且用 hasOwnProperty 判斷', () => {
  assert.ok(/recBasisCache/.test(LOAD_REC), '缺少 recBasisCache');
  assert.ok(/hasOwnProperty\.call\(recBasisCache/.test(LOAD_REC),
    '沒有用 hasOwnProperty：`if (cache[k])` 會把「查過但沒被推介」誤判成「沒查過」，'
    + '而那種股票每次呼叫都要重打一次 API——正好是最常見的情況');
});

t('A5 有「正在查就不重發」的在途狀態', () => {
  assert.ok(/recBasisInflight/.test(LOAD_REC), '缺少 recBasisInflight');
});

t('A6 失敗不寫入快取（暫時故障不得變成永久空白）', () => {
  /* catch 區塊裡不可以出現 recBasisCache[...] = 的賦值 */
  const catchIdx = LOAD_REC.lastIndexOf('.catch(');
  assert.ok(catchIdx > 0, '找不到 catch 區塊');
  const catchBody = LOAD_REC.slice(catchIdx);
  assert.ok(!/recBasisCache\[/.test(catchBody),
    'catch 裡寫入了快取：一次網路抖動會讓整個分頁都看不到推介依據，'
    + '而且沒有任何提示說它去哪了');
});

/* ==========================================================================
 * B. analyze 序號守衛：成功與失敗兩條路徑都要攔
 * ========================================================================== */
section('B. analyze 的遲到回應不得覆蓋新資料');

t('B1 存在 analyzeSeq 且每次 analyze 都推進', () => {
  assert.ok(/var analyzeSeq = 0;/.test(APP), '缺少 analyzeSeq 宣告');
  assert.ok(/var mySeq = \+\+analyzeSeq;/.test(APP), 'analyze 沒有搶序號');
});

t('B2 成功路徑有守衛，且在 applyAnalyzeData 之前', () => {
  const thenIdx = APP.indexOf('if (mySeq !== analyzeSeq) { clearInterval(timer); return; }');
  assert.ok(thenIdx > 0, '成功路徑沒有比對 mySeq');
  const applyIdx = APP.indexOf('applyAnalyzeData(data);', thenIdx);
  assert.ok(applyIdx > thenIdx,
    '守衛不在 applyAnalyzeData 之前——順序若顛倒，守衛形同不存在');
});

t('B3 失敗路徑也有守衛（遲到的失敗不得清掉正在看的資料）', () => {
  const matches = APP.match(/if \(mySeq !== analyzeSeq\)/g) || [];
  assert.ok(matches.length >= 2,
    '只有 ' + matches.length + ' 處守衛；失敗路徑也必須有，'
    + '否則遲到的 catch 會把 state.data 設成 null，清掉使用者正在看的那一檔');
});

t('B4 遲到時仍然收掉自己的 timer', () => {
  /* 這是最容易漏的一半：只 return 不收 timer，會讓舊請求的
     輪播繼續改 loadingText，看起來像卡住。 */
  const re = /if \(mySeq !== analyzeSeq\) \{ clearInterval\(timer\); return; \}/g;
  const n = (APP.match(re) || []).length;
  assert.strictEqual(n, 2, '應該恰好 2 處（成功＋失敗），實際 ' + n);
});

/* ==========================================================================
 * C. 換標的的判斷來源：意圖而非畫面
 * ========================================================================== */
section('C. onDetail 的重複查詢判斷要用「意圖」');

t('C1 存在 activeSymbol，且 analyze 會設定它', () => {
  assert.ok(/var activeSymbol = null;/.test(APP), '缺少 activeSymbol');
  assert.ok(/activeSymbol = v\.symbol;/.test(APP), 'analyze 沒有記錄意圖');
});

t('C2 後端解析出代碼後會補正 activeSymbol', () => {
  assert.ok(/activeSymbol = String\(data\.meta\.symbol\)\.toUpperCase\(\)/.test(APP),
    '名稱輸入（騰訊 → 0700.HK）解析後沒有補正 activeSymbol，'
    + '之後從別處再點同一檔會多發一次請求');
});

t('C3 onDetail 不再用 state.data 判斷是否重複', () => {
  /* 這一行是上一個缺陷的根因。它必須消失。 */
  assert.ok(!/state\.data\.meta\.symbol\.toUpperCase\(\) === symbol\.toUpperCase\(\)/.test(APP),
    'onDetail 仍在比對 state.data.meta.symbol。那個值要請求回來才更新，'
    + '快速切換時它一直是初始那一檔，於是「已在看 X」被誤判成立、'
    + '最後一檔的請求根本不會發出——比競態更難查，因為完全沒有痕跡');
  assert.ok(/if \(activeSymbol && activeSymbol === String\(symbol\)\.toUpperCase\(\)\)/.test(APP),
    'onDetail 沒有改用 activeSymbol');
});

/* ==========================================================================
 * D. validateInput 要回傳可查帳本的代碼
 * ========================================================================== */
section('D. validateInput 的正規化代碼');

t('D1 每個回傳分支都有 symbol 欄位', () => {
  const body = fnBody(APP, 'validateInput');
  const returns = body.match(/return \{[^}]*\}/g) || [];
  assert.ok(returns.length >= 5, '回傳分支數異常：' + returns.length);
  returns.forEach((r) => {
    assert.ok(/symbol:/.test(r), '這個分支沒有 symbol 欄位：' + r.slice(0, 70));
  });
});

t('D2 港股短碼會補零並接 .HK', () => {
  const body = fnBody(APP, 'validateInput');
  assert.ok(/symbol: pad \+ '\.HK'/.test(body), '0700 沒有被正規化成 0700.HK');
});

t('D3 名稱類輸入的 symbol 為 null（解析前不知道是哪一檔）', () => {
  const body = fnBody(APP, 'validateInput');
  assert.ok(/CN_RE\.test[\s\S]{0,220}symbol: null/.test(body),
    '名稱分支應該回 null，讓 applyAnalyzeData 拿到 meta.symbol 後再查');
});

/* ==========================================================================
 * E. 查無結果不得回 500
 * ========================================================================== */
section('E. /api/search 的查無結果語意');

t('E1 firstSuccess 把空結果標成 NOT_FOUND 而非未知錯誤', () => {
  assert.ok(/const e = new Error\('查無結果'\);/.test(DS), '缺少查無結果的 Error');
  assert.ok(/e\.code = 'NOT_FOUND'/.test(DS),
    '沒有標 code：這個 Error 會落到 server.js 最外層的通用 catch 變成 500');
});

t('E2 search() 把 NOT_FOUND 轉成空陣列（讓端點的 200 分支到得了）', () => {
  const body = fnBody(DS, 'search');
  assert.ok(/if \(e && e\.code === 'NOT_FOUND'\) return \[\];/.test(body),
    'search() 沒有轉換：server.js 那段「count: 0 + 查無結果提示」永遠不會執行，'
    + '使用者打錯一個字母會看到「伺服器或資料來源暫時無法回應」');
});

t('E3 非 NOT_FOUND 的錯誤仍要往上拋（真的掛了就是 5xx）', () => {
  const body = fnBody(DS, 'search');
  const idx = body.indexOf("e.code === 'NOT_FOUND'");
  assert.ok(idx > 0, '找不到該判斷');
  assert.ok(/throw e;/.test(body.slice(idx)), '轉換後沒有保留 throw——真正的故障會被吞掉');
});

/* ==========================================================================
 * F. 端點本身不能被破壞
 * ========================================================================== */
section('F. server.js 既有契約不變');

const SERVER = read('server.js') + '\n' + read('routes/market.js') + '\n' + read('routes/tracker.js');

t('F1 /api/search 查無結果回 200 的分支仍然存在', () => {
  const seg = SERVER.slice(SERVER.indexOf("pathname === '/api/search'"));
  assert.ok(/count: 0, results: \[\]/.test(seg.slice(0, 700)),
    '端點的 200 分支被改掉了');
});

t('F2 /api/tracker 仍接受 symbol 參數', () => {
  assert.ok(/symbol: q\.symbol \|\| null/.test(SERVER),
    'listOpts.symbol 不見了——前端改用的 ?symbol= 會失效');
});

/* ==========================================================================
 * 收尾
 * ========================================================================== */
console.log('\n' + '='.repeat(60));
if (fails.length) {
  console.log('  失敗 ' + fails.length + '　通過 ' + pass);
  fails.forEach((f) => console.log('    · ' + f.name));
  process.exit(1);
}
console.log('  結果：' + pass + ' 全部通過');
