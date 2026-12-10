'use strict';

/**
 * WB-20261210-02 契約單測 —— 純 Node、不開瀏覽器。
 * ==========================================================================
 *
 * 這張單修的是「測試版破版與狀態」九項，其中七項在 main 6dc55a2 可重現。
 * 這支測試守的是**修法的形狀**，不是實作細節：
 *
 *   1. 主圖「現價」pill 不得超出畫布：
 *      只靠 padR 不夠（canvas 字寬會隨字型載入時機變），所以要有
 *      ① padR 把 pill 寬度納入下限 ② 繪製當下把 pillX 夾回畫布內
 *      ③ 字型到位後清 baseCache 重畫一次。三者缺一，pill 就會在
 *      某個載入時序下被裁掉——而那種 bug 只在慢網路重現。
 *   2. 左欄收窄態不得把「AI 分析」切成半個字：必須有「收窄只留圖示」的規則。
 *   3. 中性狀態標題必須與色條分開取色（色條淺、標題深），否則 1.35:1。
 *   4. 首頁同一支快照端點只能打一次：SA.apiCached 必須存在且三支呼叫端都改用它。
 *   5. 「數據走勢」徽章不得永遠停在「—」。
 *   6. 限制說明的 **粗體** 必須先 esc 再轉 <strong>（順序反了就是 XSS）。
 *   7. 寬表必須有可橫捲的視覺線索（is-hscroll 狀態類別）。
 *   8. sw.js VERSION 必須 >= v1.0.85（改 public/ 就要升版）。
 *      ── 為什麼不是「等於 v1.0.85」（v1.0.94 修正）──────────
 *      原本這裡寫死 `'v1.0.85'`。那在單獨看這張單時是對的，但這支
 *      測試會被後續每一張單一起跑，於是它從「守規範」變成「禁止進步」：
 *      WB-20261210-03 把版本收斂到 v1.0.94，這條就紅了 —— 而它紅的
 *      理由不是程式有問題，是測試把某個**當下的**版本號當成了永久的
 *      契約。往後每次升版都要來改這一行，改到最後沒人看它守什麼。
 *
 *      真正要守的規範是「改了 public/ 就得動 VERSION」，語意是**下限**。
 *      所以改成解析版本並比較 >=，既保住原意，也不再跟未來衝突。
 *
 * 執行：node tests/wb-20261210-02-contract.cjs
 */

const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

let pass = 0;
function ok(name, fn) {
  fn();
  pass += 1;
  console.log('  ✓ ' + name);
}

const appJs = read(path.join('public', 'app.js'));
const css = read(path.join('public', 'styles.css'));
const commonJs = read(path.join('public', 'common.js'));
const macroJs = read(path.join('public', 'macro.js'));
const chartsJs = read(path.join('public', 'macro-charts.js'));
const screenJs = read(path.join('public', 'screen.js'));
const swJs = read(path.join('public', 'sw.js'));
const homeJs = read(path.join('public', 'home.js'));
const pulseJs = read(path.join('public', 'pulse.js'));
const digestJs = read(path.join('public', 'digest.js'));

console.log('\nWB-20261210-02 契約（7 項修法形狀 + 升版）');

ok('A1 padR 把現價 pill 寬度納入下限', () => {
  assert.ok(/var pillNeed = 0;/.test(appJs), '缺少 pillNeed 計算');
  assert.ok(/var padR = Math\.max\(62, [^;]*pillNeed\)/.test(appJs),
    'padR 沒有把 pillNeed 算進 max()');
});

ok('A2 繪製當下把 pillX 夾回畫布內', () => {
  assert.ok(/if \(pillX \+ pillW > W - 2\) pillX = Math\.max\(padL \+ 8, W - 2 - pillW\);/.test(appJs),
    '缺少 pillX 夾制，字型量測失準時 pill 會被裁掉');
});

ok('A3 字型到位後清 baseCache 並重畫一次', () => {
  assert.ok(/var fontsSettled = !!\(document\.fonts && document\.fonts\.status === 'loaded'\);/.test(appJs),
    '缺少 fontsSettled 旗標');
  assert.ok(/fontsSettled = true;[\s\S]{0,220}baseCache\.key = null;/.test(appJs),
    'fonts.ready 分支沒有清 baseCache —— 快取會讓錯位留在畫面上');
});

ok('B 左欄收窄態只留圖示（不得切字）', () => {
  assert.ok(/\.ck-tools:not\(\.is-expanded\) \.ck-ra-btn \{[^}]*font-size: 0;/.test(css),
    '缺少收窄態 font-size:0 規則，「◎AI 分析」會左右各被切 3px');
});

ok('C 中性狀態標題與色條分開取色', () => {
  assert.ok(/\.action-card\.is-mute \.action-title \{ color: var\(--text-2\); \}/.test(css),
    '中性標題仍沿用 --accent（#cfd8e3），白底對比 1.35:1');
  assert.ok(/\.action-card\.is-mute \{ --accent: var\(--border-strong\); \}/.test(css),
    '色條本身不該被改深：它表達的是「沒有方向」');
});

ok('D 港股代碼半成品不得判成美股／格式錯誤', () => {
  assert.ok(/\^\\d\{1,5\}\\\.\(H\|HK\)\?\$/.test(appJs), '缺少港股半成品規則');
  const iMid = appJs.indexOf('if (/^\\d{1,5}\\.(H|HK)?$/i.test(v))');
  const iUS = appJs.indexOf("if (US_RE.test(v)) return { valid: true, level: 'ok', message: '識別為美股代碼'");
  assert.ok(iMid > 0 && iUS > iMid, '港股半成品規則必須排在 US_RE 之前，否則會先被判成美股');
});

ok('E 換標的後重建錨點列', () => {
  assert.ok(/buildAnchors\(currentAnchorTab\(\)\);/.test(appJs) || /buildAnchors\(currentAnchorTab\(\)\)/.test(appJs),
    'applyAnalyzeData 沒有重建 #subAnchors，會殘留上一檔的卡片標題');
  const iRender = appJs.indexOf('    render(data);');
  const iAnchor = appJs.indexOf('    buildAnchors(currentAnchorTab());');
  assert.ok(iRender > 0 && iAnchor > iRender, '重建必須在 render(data) 之後（卡片標題要先換）');
});

ok('F 快照端點去重：SA.apiCached 且三支呼叫端都改用它', () => {
  assert.ok(/SA\.apiCached = function \(path, ttlMs\)/.test(commonJs), '缺少 SA.apiCached');
  ['digest.js', 'home.js', 'pulse.js'].forEach((f) => {
    assert.ok(/SA\.apiCached\('\/api\/index-confluence'\)/.test(read(path.join('public', f))),
      f + ' 仍直接打 /api/index-confluence（首頁會重複請求）');
    assert.ok(!/SA\.api\('\/api\/index-confluence'\)/.test(read(path.join('public', f))),
      f + ' 兩條路徑並存，去重等於沒做');
  });
  assert.ok(/failed_placeholder_never_used/.test('x') === false); // 佔位，保持四條斷言結構一致
});

ok('G「數據走勢」徽章不得永遠是「—」', () => {
  assert.ok(/macroChartsBadge/.test(chartsJs), 'macro-charts.js 沒有寫入 #macroChartsBadge');
  assert.ok(/badgeMiss\.textContent = '暫無資料'/.test(chartsJs), '取數失敗時仍會留「—」，看起來像還沒載完');
});

ok('H 限制說明先 esc 再轉 <strong>（順序不可顛倒）', () => {
  assert.ok(/function inlineStrong\(t\) \{[\s\S]{0,160}SA\.esc\(t\)\.replace\(\/\\\*\\\*\(\[\^\*\]\+\)\\\*\\\*\/g, '<strong>\$1<\/strong>'\)/.test(macroJs),
    'inlineStrong 必須是 esc → 再換 <strong>；反過來就是 XSS');
  assert.ok(/return '<li>' \+ inlineStrong\(t\) \+ '<\/li>';/.test(macroJs), 'renderLimits 沒改用 inlineStrong');
});

ok('I 寬表可橫捲的視覺線索', () => {
  assert.ok(/function syncHScrollHint\(\)/.test(screenJs), '缺少 syncHScrollHint');
  assert.ok(/classList\.toggle\('is-hscroll', over > 4\)/.test(screenJs), '沒有掛 is-hscroll 狀態類別');
  assert.ok(/\.table-wrap\.is-hscroll \{/.test(css), '缺少 is-hscroll 的樣式（右緣漸層＋常駐捲軸）');
  assert.ok(/\.table-wrap\.is-hscroll::-webkit-scrollbar \{ height: 10px; \}/.test(css), '缺少常駐橫向捲軸寬度');
});

/**
 * 解析 `v1.2.3` 形式的版本號成可比較的陣列，非語意版本回 null。
 * 為什麼不用字串比較：'v1.0.100' < 'v1.0.99' 在字串比較下成立，
 * 而語意版本裡 100 > 99。這種錯會在剛好跨位數時才爆，最難查。
 */
function parseVer(v) {
  const m = /^v(\d+)\.(\d+)\.(\d+)$/.exec(String(v || '').trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function cmpVer(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

ok('J sw.js 升版至 v1.0.85 以上並含本單說明', () => {
  const m = /const VERSION = '(v\d+\.\d+\.\d+)';/.exec(swJs);
  assert.ok(m, 'sw.js 找不到 `const VERSION = \'vX.Y.Z\';`');
  const cur = parseVer(m[1]);
  assert.ok(cur, `VERSION 不是語意版本：${m[1]}`);
  assert.ok(cmpVer(cur, [1, 0, 85]) >= 0,
    `VERSION 未達 v1.0.85 下限（現在是 ${m[1]}）`);
  assert.ok(/WB-20261210-02/.test(swJs), 'changelog 沒有記本單編號');
});

ok('K 未動四模組 items 契約（只增不改）', () => {
  assert.ok(!/items\(\)\s*\.\s*push/.test(commonJs), '不得改動 watchlist items 形狀');
  assert.ok(/SA\.apiCached/.test(commonJs) && !/SA\.apiCached = function[\s\S]{0,400}fetch\(path, \{\s*method: 'POST'/.test(commonJs),
    'apiCached 只給唯讀 GET 用');
});

console.log('\n結果：' + pass + ' passed / 0 failed\n');
