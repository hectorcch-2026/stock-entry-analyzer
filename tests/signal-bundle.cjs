#!/usr/bin/env node
'use strict';

/**
 * 信號整合層 — 單一來源、優先次序、時效與降級（純離線、零依賴）
 * ==================================================================
 *
 * 執行：node tests/signal-bundle.cjs
 *
 * ── 這支測試在防什麼 ────────────────────────────────────────
 *
 * signal-bundle 是「多智能體研究」與「K 線圖」之間唯一的接合點。
 * 它的失效方式全部是**靜音的**：
 *
 *   · 自己重寫一份 EMA/RSI → 數字看起來合理，但與圖上的箭頭無關。
 *     回測報告描述的那條線，和使用者畫面上看到的那條，會慢慢分家。
 *   · 用 peakIdx（真頂日）算 age → 剛確認的信號被當成舊聞丟掉。
 *     風險提示在最需要它的那一刻消失，而且不報錯。
 *   · 訊號衝突時自己挑一邊 → 使用者永遠不會知道有兩個訊號在打架。
 *   · 缺一半資料時仍輸出方向 → 「趨勢算不出來」被讀成「偏空」。
 *   · 回傳 Promise 欄位 → JSON.stringify 變 {}，前端拿到空物件而非錯誤。
 *
 * 所以這裡不測「算得準不準」（那是 peak-backtest 的責任），
 * 而是測「整合的規則有沒有被遵守」。
 *
 * 資料：tests/fixtures/nvda-daily.json（2511 根，已進版控，離線可重現）。
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

const SB = require(path.join(ROOT, 'lib', 'signal-bundle.js'));
const TC = require(path.join(ROOT, 'lib', 'trend-core.js'));
const PC = require(path.join(ROOT, 'lib', 'peak-core.js'));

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
function ok(cond, msg) { if (!cond) throw new Error(msg); }
function eq(a, b, msg) {
  if (a !== b) throw new Error(`${msg}（期望 ${JSON.stringify(b)}，實得 ${JSON.stringify(a)}）`);
}
function section(s) { console.log(`\n=== ${s} ===`); }

const SRC = read('lib/signal-bundle.js');
const APP = read('public/app.js');
const RESEARCH = read('public/research.js');
const INDEX = read('public/index.html');
const SERVER = read('server.js');
const SW = read('public/sw.js');
const TOOLS = read('lib/agents/research-tools.js');
const ORCH = read('lib/agents/orchestrator.js');
const TECH = read('lib/agents/defs/technical.md');

const iso = (t) => {
  const d = new Date(t);
  const mm = d.getUTCMonth() + 1;
  const dd = d.getUTCDate();
  return d.getUTCFullYear() + '-' + (mm < 10 ? '0' : '') + mm + '-' + (dd < 10 ? '0' : '') + dd;
};

const NVDA = (() => {
  try {
    return JSON.parse(read('tests/fixtures/nvda-daily.json'));
  } catch (e) {
    return null;
  }
})();

/** 截斷到某一天（含），回傳該日的索引與切片 */
function cutAt(date) {
  const i = NVDA.findIndex((b) => iso(b.t) === date);
  if (i < 0) throw new Error(`快照裡沒有 ${date}`);
  return { idx: i, bars: NVDA.slice(0, i + 1) };
}

/* ==================================================================
 * A. 單一真相：不重寫任何算法
 * ================================================================== */

section('A. 單一真相（不重寫算法）');

t('A1 只依賴 TrendCore／PeakCore，不自己算指標', () => {
  /*
   * 檢查「指標實作」是否出現在本模組。
   *
   * 判準是**算式**而不是數字比對：RSI 的特徵是
   * `100 - 100 / (1 + avgGain / avgLoss)`，EMA 的特徵是 `2 / (p + 1)`。
   * 若這些算式出現在這裡，就是有人在 signal-bundle 又寫了一份指標。
   *
   * 不用「0.66／0.34」這種常數比對：那兩個數字在註解裡也會出現
   * （例如「回撤 -0.343」，那是金額不是係數），會變成誤報。
   * 測試誤報比漏報更糟——它會訓練人忽略紅燈。
   */
  ok(!/100\s*-\s*100\s*\/\s*\(\s*1\s*\+/.test(SRC),
    '出現 RSI 的核心算式 → 這裡重寫了 RSI');
  ok(!/2\s*\/\s*\(\s*[a-zA-Z]\w*\s*\+\s*1\s*\)/.test(SRC),
    '出現 EMA 的平滑係數算式 2/(p+1) → 這裡重寫了 EMA');
  ok(!/function\s+sma\s*\(|function\s+ema\s*\(|function\s+rsi\s*\(/.test(SRC),
    '出現自製的 sma/ema/rsi 函式 → 指標必須來自 trend-core');
  ok(/require\('\.\/trend-core'\)/.test(SRC), '沒有 require trend-core');
  ok(/require\('\.\/peak-core'\)/.test(SRC), '沒有 require peak-core');
});

t('A2 前端與後端 require 的是同一支檔案（不是各自實作）', () => {
  ok(/window\.SignalBundle\s*=\s*SIGNAL_BUNDLE/.test(SRC), '沒有掛上 window.SignalBundle');
  ok(/module\.exports\s*=\s*SIGNAL_BUNDLE/.test(SRC), '沒有 module.exports');
  ok(/require\('\.\.\/signal-bundle'\)/.test(TOOLS),
    'research-tools 沒有 require lib/signal-bundle → 研究員看到的不是同一份判定');
  ok(/SignalBundle/.test(APP), 'app.js 沒有使用 SignalBundle');
  /*
   * research.js 不直接呼叫 SignalBundle：覆蓋層顯示的是**伺服器回傳的**
   * signals（由 orchestrator 產生）。若它也自己算一份，同一個畫面上
   * 會有兩個來源，而且會在「伺服器算的」與「前端算的」不同時說謊。
   * 它只需要渲染，判定留在後端。
   */
  ok(/body\.signals/.test(RESEARCH),
    'research.js 沒有讀取伺服器回傳的 signals');
  ok(!/SignalBundle\.build|window\.SignalBundle\s*\./.test(RESEARCH),
    'research.js 自己呼叫 SignalBundle.build → 前端與伺服器會各算一份，畫面可能自相矛盾');
});

t('A3 index.html 在 trend-core／peak-core 之後、app.js 之前載入 signal-bundle', () => {
  const iT = INDEX.indexOf('/lib/trend-core.js');
  const iP = INDEX.indexOf('/lib/peak-core.js');
  const iS = INDEX.indexOf('/lib/signal-bundle.js');
  const iA = INDEX.indexOf('/app.js');
  ok(iS > 0, 'index.html 沒有引入 /lib/signal-bundle.js');
  ok(iS > iT, 'signal-bundle 必須排在 trend-core 之後（它會取用 TrendCore）');
  ok(iS > iP, 'signal-bundle 必須排在 peak-core 之後（它會取用 PeakCore）');
  ok(iS < iA, 'signal-bundle 必須排在 app.js 之前（app.js 載入時就會用到）');
});

t('A4 server.js 白名單包含 signal-bundle（否則雲端 404、本地卻正常）', () => {
  const m = SERVER.match(/LIB_STATIC_ALLOW\s*=\s*new Set\(\[([\s\S]*?)\]\)/);
  ok(m, '找不到 LIB_STATIC_ALLOW 定義');
  ok(m[1].includes('/lib/signal-bundle.js'),
    '白名單沒有 /lib/signal-bundle.js：部署後前端取不到，摘要區塊會靜音地不顯示');
});

t('A5 sw.js 的 SHELL_ASSETS 包含 signal-bundle，且版本已升', () => {
  ok(/['"]\/lib\/signal-bundle\.js['"]/.test(SW),
    'SHELL_ASSETS 沒有 signal-bundle.js → 離線時取不到，整合功能會消失');
  const v = SW.match(/const VERSION = 'v(\d+)\.(\d+)\.(\d+)'/);
  ok(v, '找不到 VERSION');
  const n = Number(v[2]) * 1000 + Number(v[3]);
  ok(n > 30, `VERSION 仍是 v1.0.30 或更低；加入新資源必須升版，否則舊 shell 不會更新`);
});

t('A6 signal-bundle 不含任何密鑰或內部評分權重', () => {
  /*
   * 白名單機制的前提是「被放行的檔案可以公開」。
   * 這裡檢查它真的只做整合，沒有夾帶不該見光的東西。
   */
  ok(!/api[_-]?key|secret|token/i.test(SRC), '出現疑似密鑰字樣');
  ok(!/require\('\.\/analyzer'\)/.test(SRC),
    'require 了 analyzer → 內部評分權重會跟著被供應到瀏覽器');
});

/* ==================================================================
 * B. 輸出形狀（前端與 LLM 都靠這個契約）
 * ================================================================== */

section('B. 輸出形狀');

const FULL_RUN = NVDA ? SB.build({ bars: NVDA }) : null;

t('B1 必要欄位齊全且型別正確', () => {
  const b = FULL_RUN;
  ok(b, 'build() 沒有回傳結果');
  eq(typeof b.ok, 'boolean', 'ok 必須是 boolean');
  eq(typeof b.bias, 'string', 'bias 必須是 string');
  eq(typeof b.risk, 'string', 'risk 必須是 string');
  eq(typeof b.confidence, 'string', 'confidence 必須是 string');
  ok(Array.isArray(b.observations), 'observations 必須是陣列');
  ok(Array.isArray(b.conflicts), 'conflicts 必須是陣列');
  ok(Array.isArray(b.reasons), 'reasons 必須是陣列');
  ok(b.asOf && typeof b.asOf.idx === 'number', 'asOf.idx 缺失');
  ok(b.counts && typeof b.counts.peak === 'number', 'counts.peak 缺失');
});

t('B2 bias／risk／confidence 只能是約定值（前端據此上色）', () => {
  const BIAS = ['bullish', 'bearish', 'neutral', 'conflict'];
  const RISK = ['high', 'elevated', 'none'];
  const CONF = ['high', 'medium', 'low'];
  const seen = new Set();
  for (let i = 60; i < NVDA.length; i += 13) {
    const b = SB.build({ bars: NVDA.slice(0, i + 1) });
    ok(BIAS.indexOf(b.bias) >= 0, `未知的 bias：${b.bias}`);
    ok(RISK.indexOf(b.risk) >= 0, `未知的 risk：${b.risk}`);
    ok(CONF.indexOf(b.confidence) >= 0, `未知的 confidence：${b.confidence}`);
    seen.add(b.bias);
  }
  /* 全序列掃描必須真的出現過不只一種立場，否則上面的斷言等於沒跑 */
  ok(seen.size >= 2, `掃描到的 bias 只有 ${seen.size} 種（${[...seen].join('/')}），測試覆蓋不足`);
});

t('B3 每個觀察項都有統一的欄位（不分支三套命名）', () => {
  const b = FULL_RUN;
  ok(b.observations.length > 0, '全序列沒有任何觀察項，無法驗證形狀');
  const NEED = ['kind', 'direction', 'idx', 'date', 'age', 'fresh', 'label'];
  for (const o of b.observations) {
    for (const k of NEED) {
      ok(Object.prototype.hasOwnProperty.call(o, k), `觀察項（${o.kind}）缺欄位 ${k}`);
    }
    eq(typeof o.age, 'number', 'age 必須是數字');
    eq(typeof o.fresh, 'boolean', 'fresh 必須是 boolean');
    ok(o.idx >= 0, 'idx 必須非負');
  }
});

t('B4 回傳值可直接 JSON 序列化（沒有 Promise／函式藏在裡面）', () => {
  /*
   * JSON.stringify(Promise) 會得到 {}，前端看到的是空物件而不是錯誤。
   * 這種 bug 在畫面上完全靜音——這是本專案實際踩過的坑。
   */
  const b = FULL_RUN;
  const s = JSON.stringify(b);
  ok(s && s.length > 100, '序列化結果過短');
  const back = JSON.parse(s);
  eq(back.bias, b.bias, '序列化後 bias 改變');
  eq(back.observations.length, b.observations.length, '序列化後觀察項數量改變');
  for (const k of Object.keys(b)) {
    ok(b[k] === null || typeof b[k] !== 'function', `欄位 ${k} 是函式，不該出現在回傳值裡`);
  }
});

t('B5 toPromptBlock 是純字串，且帶齊關鍵段落', () => {
  const blk = SB.toPromptBlock(FULL_RUN);
  eq(typeof blk, 'string', 'toPromptBlock 必須回傳字串');
  ok(blk.indexOf('K 線信號') >= 0, '缺少標題，LLM 不知道這是什麼');
  ok(blk.indexOf('方向傾向') >= 0, '缺少方向判定');
  ok(blk.indexOf('風險等級') >= 0, '缺少風險等級');
  ok(/不是預測/.test(blk), '缺少「不是預測」的免責，LLM 會當成既成事實引用');
});

/* ==================================================================
 * C. 優先次序四條規則
 * ================================================================== */

section('C. 優先次序');

t('C1 R1 風險優先於機會：見頂與多頭同時新鮮 → 偏空，且列入 high 衝突', () => {
  const b = SB.build({ bars: cutAt('2024-09-26').bars });
  eq(b.bias, 'bearish', '同時有多頭轉折與見頂時，bias 必須是 bearish（不平均、不投票）');
  eq(b.risk, 'high', '見頂新鮮時 risk 必須是 high');
  const c = b.conflicts.filter((x) => x.id === 'peak-vs-bull')[0];
  ok(c, '沒有列出 peak-vs-bull 衝突——衝突被藏起來了');
  eq(c.severity, 'high', 'peak-vs-bull 必須是 high（這是最該被看到的一種）');
  ok(c.resolution && c.resolution.indexOf('見頂') >= 0, 'resolution 沒有說明採用哪一方');
  ok(c.why && c.why.indexOf('不可逆') >= 0, 'why 沒有給出可反駁的理由（不對稱性）');
  eq(b.counts.bullish, 1, '多頭訊號必須仍被計數（保留證據）');
  eq(b.counts.peak, 1, '見頂訊號必須仍被計數');
});

t('C2 R1 的贏家是「新鮮的見頂」，不是比較新的那一方', () => {
  const b = SB.build({ bars: cutAt('2024-09-26').bars });
  ok(b.winner, '沒有 winner');
  eq(b.winner.kind, 'peak', `winner 是 ${b.winner.kind}，應該要是 peak（風險優先）`);
  /*
   * 這個樣本裡多頭轉折（09-24，age 2）比見頂（09-26，age 0）舊，
   * 但即使反過來（見頂較舊、多頭較新），R1 仍要求以見頂為準。
   * 下面用 2026-05-20 的樣本驗證「只有見頂、沒有多頭」時的獨立路徑。
   */
  const b2 = SB.build({ bars: cutAt('2026-05-20').bars });
  eq(b2.bias, 'bearish', '只有見頂時必須偏空');
  eq(b2.winner.kind, 'peak', 'winner 必須是見頂');
});

t('C3 R3 同向多個見頂：全部保留，取可靠度最高者作代表', () => {
  const b = SB.build({ bars: cutAt('2026-05-20').bars });
  ok(b.counts.peak >= 2, `這個樣本應有 2 個以上見頂，實得 ${b.counts.peak}`);
  const c = b.conflicts.filter((x) => x.id === 'peak-multi')[0];
  ok(c, '多個見頂時沒有列出 peak-multi 衝突');
  eq(c.severity, 'medium', 'peak-multi 應為 medium（同向、不矛盾，只是措辭取捨）');
  ok(c.sides.length >= 2, 'sides 少於 2，等於沒有並列');
  eq(b.observations.filter((o) => o.kind === 'peak').length, b.counts.peak,
    'observations 裡的見頂數量與 counts 不符——有訊號被偷偷丟掉');
});

t('C4 R3 的代表敘述取可靠度最高者，不是取最新或最舊', () => {
  const b = SB.build({ bars: cutAt('2026-05-20').bars });
  const peaks = b.observations.filter((o) => o.kind === 'peak');
  const best = peaks.reduce((a, x) => ((x.reliability || 0) > (a.reliability || 0) ? x : a));
  const c = b.conflicts.filter((x) => x.id === 'peak-multi')[0];
  ok(c.resolution.indexOf(best.label) >= 0,
    `resolution（${c.resolution}）沒有指向可靠度最高的「${best.label}」`);
});

t('C5 peak-vs-score：評分偏多而 K 線偏空 → high 衝突，仍以見頂為準', () => {
  const b = SB.build({ bars: cutAt('2026-05-20').bars, score: 78, scoreLevel: 'buy' });
  eq(b.bias, 'bearish', '有偏多評分時不該翻多（評分不具備否定見頂的時效性）');
  const c = b.conflicts.filter((x) => x.id === 'peak-vs-score')[0];
  ok(c, '沒有列出 peak-vs-score 衝突');
  eq(c.severity, 'high', 'peak-vs-score 必須是 high');
  ok(c.why.indexOf('時效') >= 0 || c.why.indexOf('狀態') >= 0,
    'why 沒有說明「評分是狀態、見頂是事件」這個關鍵差異');
});

t('C6 不提供評分時不該憑空生出評分衝突', () => {
  const b = SB.build({ bars: cutAt('2026-05-20').bars });
  ok(!b.conflicts.some((x) => x.id === 'peak-vs-score'),
    '沒給 score 卻出現 peak-vs-score 衝突');
  eq(b.sources.score.provided, false, 'sources.score.provided 應為 false');
  eq(b.sources.score.value, null, 'sources.score.value 應為 null');
});

t('C7 R4 無法判定時說無法判定（不硬選一邊）', () => {
  const b = SB.build({ bars: cutAt('2018-06-12').bars });
  eq(b.bias, 'neutral', '沒有訊號時不該給出方向');
  eq(b.risk, 'none', '沒有訊號時 risk 應為 none');
  eq(b.winner, null, '沒有訊號時不該有 winner');
  ok(b.reasons.length > 0, '沒有訊號時必須說明「為什麼是中性」，不能只給一個空結果');
  ok(b.reasons.join('').indexOf('規則沒有觸發') >= 0,
    'reasons 沒有區分「沒有風險」與「規則沒觸發」——這是兩件不同的事');
});

t('C8 中性結果不會被誤讀成「安全」（措辭必須保留不確定性）', () => {
  const b = SB.build({ bars: cutAt('2018-06-12').bars });
  const txt = SB.toPromptBlock(b);
  ok(txt.indexOf('規則沒有觸發') >= 0 || txt.indexOf('不代表') >= 0,
    '中性情況下的 prompt 沒有提醒「這不代表沒有風險」');
});

/* ==================================================================
 * D. 時效：aging 用確認日（idx），不是真頂日（peakIdx）
 * ================================================================== */

section('D. 時效與 aging');

t('D1 見頂的年齡用 idx 算（確認日），不是 peakIdx（真頂日）', () => {
  /*
   * 2019-01-28 的結構破壞，真頂在 2018-12-13——相差 29 根。
   * 若用 peakIdx 算 age，age=29 > staleBars=20，這個剛確認的訊號
   * 會被當成舊聞丟掉，bias 從 bearish 變成 bullish。
   * 那正是「風險提示在最需要它的時刻消失」。
   */
  const cut = cutAt('2019-01-28');
  const b = SB.build({ bars: cut.bars });
  const p = PC.computePeaks(cut.bars).peaks.filter((x) => x.date === '2019-01-28')[0];
  ok(p, '快照裡 2019-01-28 沒有見頂信號，測試前提不成立');
  const gap = p.idx - p.peakIdx;
  ok(gap > 20, `前提不成立：idx 與 peakIdx 只差 ${gap} 根，無法驗證 aging 的選擇`);

  const obs = b.observations.filter((o) => o.kind === 'peak' && o.idx === p.idx)[0];
  ok(obs, '剛確認的見頂不在 observations 裡——它被 staleBars 過濾掉了（用了 peakIdx？）');
  eq(obs.age, 0, 'age 應為 0（今天確認的），實得 ' + obs.age);
  eq(obs.fresh, true, 'age=0 的訊號必須是 fresh');
  eq(b.bias, 'bearish', '剛確認的見頂必須讓 bias 偏空');
});

t('D2 peakDate／drawdownFromPeak 仍保留（前端要畫在真頂上）', () => {
  const b = SB.build({ bars: cutAt('2019-01-28').bars });
  const obs = b.observations.filter((o) => o.kind === 'peak')[0];
  ok(obs.peakDate, '缺 peakDate，前端無法把箭頭畫在真頂上');
  ok(obs.peakDate !== obs.date, '此樣本的真頂日應與確認日不同（否則測不到雙軸）');
  eq(typeof obs.drawdownFromPeak, 'number', '缺 drawdownFromPeak');
  ok(obs.drawdownFromPeak <= 0, 'drawdownFromPeak 應為負值或 0');
  ok(obs.peakPrice > 0, '缺 peakPrice');
});

t('D3 超過 staleBars 的觀察項一律不出現', () => {
  const C = SB.BUNDLE_DEFAULTS;
  for (const at of ['2026-05-20', '2024-09-26', '2019-01-28', '2022-01-19']) {
    const b = SB.build({ bars: cutAt(at).bars });
    for (const o of b.observations) {
      ok(o.age <= C.staleBars, `${at}：出現 age=${o.age} 的觀察項（上限 ${C.staleBars}）`);
    }
  }
});

t('D4 freshBars 之內標記 fresh，之外不標（兩級而非一刀切）', () => {
  const C = SB.BUNDLE_DEFAULTS;
  let sawFresh = false;
  let sawStale = false;
  for (let i = 60; i < NVDA.length; i += 11) {
    const b = SB.build({ bars: NVDA.slice(0, i + 1) });
    for (const o of b.observations) {
      eq(o.fresh, o.age <= C.freshBars, `age=${o.age} 的 fresh 標記錯誤（門檻 ${C.freshBars}）`);
      if (o.fresh) sawFresh = true;
      else sawStale = true;
    }
  }
  ok(sawFresh, '掃描期間完全沒有 fresh 的觀察項，測試沒驗到主要路徑');
  ok(sawStale, '掃描期間完全沒有「有效但不新鮮」的觀察項，兩級分級沒有被驗到');
});

t('D5 見頂不新鮮時降級為 elevated，而不是直接忽略', () => {
  /*
   * 2026-05-20 有兩個見頂：05-14（age 4，fresh）與 04-27（age 17，非 fresh）。
   * 這裡要找一個「只有非新鮮見頂」的樣本，確認它不會被當成「沒風險」。
   */
  let found = null;
  for (let i = 60; i < NVDA.length; i += 3) {
    const b = SB.build({ bars: NVDA.slice(0, i + 1) });
    const peaks = b.observations.filter((o) => o.kind === 'peak');
    if (peaks.length && !peaks.some((o) => o.fresh) && b.bias === 'bearish') {
      found = { b, i };
      break;
    }
  }
  ok(found, '找不到「只有非新鮮見頂」的樣本，無法驗證降級行為');
  eq(found.b.risk, 'elevated', '非新鮮的見頂應降為 elevated，不是 high 也不是 none');
  ok(found.b.reasons.join('').indexOf('非立即') >= 0 || found.b.reasons.join('').indexOf('不在最近') >= 0,
    '降級時沒有說明「風險仍在但非立即」——使用者會以為它跟 fresh 一樣急');
});

/* ==================================================================
 * E. 無未來函數
 * ================================================================== */

section('E. 無未來函數');

t('E1 任何觀察項的索引都不超過 asOf（不可能引用未來的 K 線）', () => {
  for (const at of ['2026-05-20', '2024-09-26', '2019-01-28', '2026-07-29', '2026-10-06']) {
    const b = SB.build({ bars: cutAt(at).bars });
    for (const o of b.observations) {
      ok(o.idx <= b.asOf.idx, `${at}：觀察項 idx=${o.idx} 超過 asOf.idx=${b.asOf.idx}`);
      ok(o.age >= 0, `${at}：age 為負（${o.age}）`);
    }
  }
});

t('E2 截斷序列的觀察項，在延長後必須原樣存在——例外只有「過期」與「冷卻期替換」', () => {
  /*
   * 這是回測正確性的核心：若今天的判定會隨明天的資料改變，
   * 那麼「歷史上每一次的判定」都不成立。
   *
   * ── 但有三種「合法的改變」────────────────────────────────
   * ① 過期：觀察項的 age 超過 staleBars，被 toObservations 丟棄。
   *    這是 R2 的職責，不是看未來——它在新截斷點上確實已經太舊。
   * ② 冷卻期替換（見頂）：cooldownBars=10 內出現更高的頂，
   *    用新的取代舊的。那是「同一個頂的解析度提高」，不是兩個頂。
   *    這正是 Phase A 得到 ΔF +0.099（總改善 98%）的那一項。
   * ③ 無（沒有第三種）。
   *
   * 所以斷言要精確：消失的觀察項必須落在 ① 或 ②，
   * 而且 ② 的替代者峰值必須更高。不符合任何一種的消失才是 bug。
   *
   * 為什麼不寫成「一律不許消失」：那會逼人去關掉 cooldownReplace，
   * 或把 staleBars 調到很大來讓測試變綠。測試不該逼人變笨。
   */
  const C = SB.BUNDLE_DEFAULTS;
  const P = PC.PEAK_DEFAULTS;

  const cases = [
    ['2024-09-26', '2024-11-29'],
    /* 這一組專門驗冷卻期替換：10-01 距離 09-26 只有 3 根，
       09-26 的見頂還沒過期，所以消失一定是被取代而不是被丟棄。 */
    ['2024-09-26', '2024-10-01'],
    ['2026-05-20', '2026-07-29'],
    ['2019-01-28', '2019-04-26'],
  ];

  let seenExpired = 0;
  let seenReplaced = 0;

  for (const [a, bDate] of cases) {
    const cutB = cutAt(bDate);
    const A = SB.build({ bars: cutAt(a).bars });
    const B = SB.build({ bars: cutB.bars });
    const srcPeaks = PC.computePeaks(cutB.bars).peaks;

    for (const o of A.observations) {
      const same = B.observations.filter((x) => x.kind === o.kind && x.idx === o.idx)[0];

      if (!same) {
        /* ① 過期：在新截斷點上 age 已超過 staleBars */
        const ageAtB = cutB.idx - o.idx;
        if (ageAtB > C.staleBars) { seenExpired++; continue; }

        /* ② 冷卻期替換：只可能發生在見頂上 */
        ok(o.kind === 'peak',
          `${a} 的「${o.label}」(idx ${o.idx}) 在延長到 ${bDate} 後消失，`
          + `age 只有 ${ageAtB} 根（未過期）而且不是見頂——`
          + '趨勢訊號不會被事後改寫，這是真的看未來');
        const repl = srcPeaks.filter(
          (p) => p.idx > o.idx && p.idx - o.idx < P.cooldownBars
        );
        ok(repl.length > 0,
          `${a} 的「${o.label}」(idx ${o.idx}) 未過期卻消失，`
          + '且冷卻期內沒有替代者——這是真的看未來');
        const higher = repl.some((p) => p.peakPrice > o.peakPrice);
        ok(higher,
          `${a} 的「${o.label}」被取代，但替代者峰值（`
          + repl.map((p) => p.peakPrice.toFixed(2)).join('/')
          + '）沒有高於原峰值 ' + o.peakPrice.toFixed(2)
          + '——依 cooldownReplace 規則，較低的頂應該被丟棄而不是取代');
        seenReplaced++;
        continue;
      }

      /* 存在 → 內容必須完全相同（這才是「沒有被改寫」） */
      eq(same.label, o.label, `${a} 的「${o.label}」在延長後型態改變`);
      if (o.kind === 'peak') {
        eq(same.peakDate, o.peakDate, `${a} 見頂的真頂日在延長後改變`);
        eq(same.peakPrice, o.peakPrice, `${a} 見頂的峰價在延長後改變`);
        eq(same.drawdownFromPeak, o.drawdownFromPeak,
          `${a} 見頂的回撤（確認時的已實現跌幅）在延長後改變`);
      }
    }
  }

  /*
   * 兩條例外路徑都必須真的被走到，否則上面等於只驗了「都存在」的情況。
   * 沒有覆蓋到的分支，在真的壞掉時不會有人知道。
   */
  ok(seenExpired > 0, '四組樣本都沒有觸發「過期」路徑，R2 的過濾沒被驗到');
  ok(seenReplaced > 0, '四組樣本都沒有觸發「冷卻期替換」路徑，cooldownReplace 沒被驗到');
});

t('E2b 冷卻期替換在整合層是可觀測的（不是被藏起來的特例）', () => {
  /*
   * 既然 E2 承認「見頂可以被取代」，那就要確認：
   * 在它還沒被取代的那一刻，判定是成立的（bias 偏空）。
   * 否則「會消失」就變成「從來沒出現過」的藉口。
   */
  const at = SB.build({ bars: cutAt('2024-09-26').bars });
  eq(at.bias, 'bearish', '2024-09-26 當天的整合判定必須偏空（當下它確實是有效的訊號）');
  ok(at.observations.some((o) => o.kind === 'peak' && o.idx === cutAt('2024-09-26').idx),
    '2024-09-26 的見頂不在當天的 observations 裡');
});

t('E3 asOf 永遠是序列最後一根（不是「最佳訊號日」）', () => {
  const cut = cutAt('2024-09-26');
  const b = SB.build({ bars: cut.bars });
  eq(b.asOf.idx, cut.bars.length - 1, 'asOf.idx 不等於最後一根');
  eq(b.asOf.date, '2024-09-26', 'asOf.date 不是最後一根的日期');
  eq(b.asOf.price, cut.bars[cut.bars.length - 1].c, 'asOf.price 不是最後一根的收盤');
});

/* ==================================================================
 * F. 來源降級（缺一半資料不能靜音變成「有結論」）
 * ================================================================== */

section('F. 來源降級');

t('F1 序列太短時兩邊都標不可用，並給出具體原因', () => {
  const b = SB.build({ bars: NVDA.slice(0, 10) });
  eq(b.ok, false, '資料不足時 ok 必須是 false');
  eq(b.sources.trend.ok, false, 'trend 應標為不可用');
  eq(b.sources.peak.ok, false, 'peak 應標為不可用');
  ok(b.sources.trend.note.indexOf('至少需') >= 0, 'trend 的 note 沒有說明還差多少根');
  ok(b.sources.peak.note.indexOf('至少需') >= 0, 'peak 的 note 沒有說明還差多少根');
  ok(b.note.indexOf('部分訊號源不可用') >= 0, '頂層 note 沒有揭露降級');
});

t('F2 只有一邊不可用時，不會被讀成「兩邊一致」', () => {
  /*
   * 30 根：peak 可用（需 27 根），trend 不可用（需 52 根）。
   * 若不解釋，使用者會以為「兩個都看過了，結論偏空」。
   */
  const b = SB.build({ bars: NVDA.slice(0, 30) });
  eq(b.sources.trend.ok, false, '前提不成立：30 根時 trend 應不可用');
  eq(b.sources.peak.ok, true, '前提不成立：30 根時 peak 應可用');
  eq(b.ok, false, '一半來源不可用時 ok 必須是 false');
  ok(b.note.indexOf('趨勢') >= 0, 'note 沒有指出是「趨勢」那一半不可用');
  const txt = SB.toPromptBlock(b);
  ok(txt.indexOf('資料限制') >= 0, 'prompt 沒有要求在結論裡揭露資料限制');
  ok(txt.indexOf('趨勢訊號不可用') >= 0, 'prompt 沒有寫出哪一半不可用');
});

t('F3 空輸入／null 回傳結構完整的空結果（不是拋錯或 undefined）', () => {
  for (const inp of [{ bars: [] }, {}, { bars: null }]) {
    const b = SB.build(inp);
    ok(b && typeof b === 'object', '空輸入沒有回傳物件');
    eq(b.ok, false, '空輸入的 ok 應為 false');
    eq(b.bias, 'neutral', '空輸入的 bias 應為 neutral');
    eq(b.risk, 'none', '空輸入的 risk 應為 none');
    ok(Array.isArray(b.observations) && b.observations.length === 0, '空輸入的 observations 應為空陣列');
    ok(b.note, '空輸入必須有 note 說明原因');
  }
});

t('F4 核心未載入時給人話，而不是拋錯', () => {
  ok(/_TrendCore|trendCore\(\)/.test(SRC), '找不到 TrendCore 的取值路徑（無法驗證降級）');
  ok(SRC.indexOf('趨勢核心未載入') >= 0, '缺 TrendCore 時沒有給出可讀的 note');
  ok(SRC.indexOf('見頂核心未載入') >= 0, '缺 PeakCore 時沒有給出可讀的 note');
});

/* ==================================================================
 * G. 穩定排序與呈現順序
 * ================================================================== */

section('G. 排序');

t('G1 觀察項按 age 由新到舊排序', () => {
  for (const at of ['2026-05-20', '2024-09-26', '2026-07-29']) {
    const b = SB.build({ bars: cutAt(at).bars });
    for (let i = 1; i < b.observations.length; i++) {
      ok(b.observations[i].age >= b.observations[i - 1].age,
        `${at}：第 ${i} 項的 age 比前一項新，排序錯亂`);
    }
  }
});

t('G2 同 age 時見頂排在見底與趨勢之前（風險先被看到）', () => {
  /*
   * 這不是外觀偏好：使用者由上往下讀，先看到的會被當成重點。
   * 同等新鮮度時把風險放在機會前面，與 R1 的不對稱性同一個理由。
   *
   * 加入見底（第三種 kind）後，這個位置的排序變成三段：
   *   peak（風險） < trough（機會事件） < trend（方向狀態）
   * 原本的測試假設「非 peak 即 trend」，那個二分在第三種 kind
   * 出現後失效——所以這裡改成檢查完整次序，而不是只檢查後者。
   */
  const ORDER = { peak: 0, trough: 1, trend: 2 };
  let checked = 0;
  let sawTroughPair = 0;
  for (let i = 60; i < NVDA.length; i += 7) {
    const b = SB.build({ bars: NVDA.slice(0, i + 1) });
    for (let j = 1; j < b.observations.length; j++) {
      const prev = b.observations[j - 1];
      const cur = b.observations[j];
      if (prev.age !== cur.age || prev.kind === cur.kind) continue;
      const a = ORDER[prev.kind];
      const c = ORDER[cur.kind];
      ok(a != null && c != null, '出現未定義的 kind：' + prev.kind + ' / ' + cur.kind);
      ok(a < c, '同 age 時排序錯誤：' + prev.kind + ' 排在 ' + cur.kind
        + ' 之前（應為 peak < trough < trend）');
      checked++;
      if (prev.kind === 'peak' || cur.kind === 'trough') sawTroughPair++;
    }
  }
  ok(checked > 0, '掃描期間沒有遇到「同 age 不同 kind」的情況，這條規則沒被驗到');
  /* 這條不是硬性要求（樣本裡可能剛好沒有），但把它印出來便於判斷 */
  if (sawTroughPair === 0) {
    console.log('    （註：本次掃描未遇到含 trough 的同 age 組合，'
      + 'peak<trough 這一段僅由規則保證，未被樣本覆蓋）');
  }
});

/* ==================================================================
 * H. 參數與回測報告對齊
 * ================================================================== */

section('H. 參數對齊');

t('H1 stageReliability 與回測報告的精確率一致（不是憑感覺填的）', () => {
  const p = path.join(ROOT, 'reports/peak-backtest/latest.json');
  ok(fs.existsSync(p), 'reports/peak-backtest/latest.json 不存在，無法驗證參數來源');
  const j = JSON.parse(fs.readFileSync(p, 'utf8'));
  ok(j && j.byStage, 'latest.json 缺 byStage');
  for (const stage of Object.keys(SB.BUNDLE_DEFAULTS.stageReliability)) {
    const conf = SB.BUNDLE_DEFAULTS.stageReliability[stage];
    const rep = j.byStage[stage];
    ok(rep, `latest.json 的 byStage 沒有 ${stage}`);
    ok(typeof rep.precision === 'number', `byStage.${stage}.precision 不是數字`);
    ok(Math.abs(rep.precision - conf) < 0.0006,
      `${stage} 的可靠度 ${conf} 與回測報告 ${rep.precision.toFixed(4)} 不一致——`
      + '改了參數卻沒重跑回測，兩者會慢慢漂移');
  }
});

t('H2 staleBars 與 peak-core 的近期窗同尺度（避免三個窗互相矛盾）', () => {
  const C = SB.BUNDLE_DEFAULTS;
  const P = PC.PEAK_DEFAULTS;
  eq(C.staleBars, P.highLookback,
    `staleBars(${C.staleBars}) 與 peak-core 的 highLookback(${P.highLookback}) 不一致：`
    + '兩個「近期」定義不同時，同一根 K 線會被一個模組算新、另一個算舊');
  eq(C.staleBars, P.priorGainLookback,
    `staleBars 與 priorGainLookback 不一致`);
});

t('H3 freshBars 小於 staleBars（分級才有意義）', () => {
  const C = SB.BUNDLE_DEFAULTS;
  ok(C.freshBars < C.staleBars,
    `freshBars(${C.freshBars}) 不小於 staleBars(${C.staleBars})，兩級分級退化為一刀切`);
  ok(C.freshBars > 0, 'freshBars 必須為正');
});

t('H4 四種見頂型態的嚴重度相同（不是照精確率排）', () => {
  /*
   * 這是本模組最容易被「優化」掉的一段。
   * 若有人照精確率把 STRUCT 調成 low，就等於宣告
   * 「最不確定 = 最不嚴重」——但結構破壞代表已實現的風險。
   */
  const C = SB.BUNDLE_DEFAULTS;
  eq(C.peakRisk, 'high', 'peakRisk 應為 high');
  const rel = C.stageReliability;
  ok(rel.STRUCT < rel.OVERHEAT, '前提不成立：STRUCT 的精確率應低於 OVERHEAT');
  /* 嚴重度不隨精確率變動 → 模擬四種型態都新鮮時，risk 一律 high */
  const b = SB.build({ bars: cutAt('2026-07-29').bars }); /* STRUCT */
  eq(b.risk, 'high', 'STRUCT 型態的 risk 必須是 high');
  const b2 = SB.build({ bars: cutAt('2026-05-20').bars }); /* OVERHEAT */
  eq(b2.risk, 'high', 'OVERHEAT 型態的 risk 必須是 high');
});

t('H5 immediacy 用回撤區分「還來得及」與「已經晚了」', () => {
  const b = SB.build({ bars: cutAt('2026-07-29').bars });
  const p = b.observations.filter((o) => o.kind === 'peak')[0];
  ok(p, '找不到見頂觀察項');
  const expect = (p.drawdownFromPeak != null && p.drawdownFromPeak > -0.03) ? 'immediate' : 'late';
  eq(p.immediacy, expect,
    `確認時回撤 ${(p.drawdownFromPeak * 100).toFixed(1)}% 的 immediacy 判定錯誤`);
  ok(p.immediacy === 'immediate' || p.immediacy === 'late', `未知的 immediacy：${p.immediacy}`);
});

/* ==================================================================
 * I. 前端／研究員的接線
 * ================================================================== */

section('I. 接線');

t('I1 research-tools 有 kline_signals 工具，且用 1y 而非 1mo', () => {
  ok(/name:\s*'kline_signals'/.test(TOOLS), '找不到 kline_signals 工具');
  ok(/chartWithAdj\(symbol,\s*'1y'/.test(TOOLS),
    'kline_signals 沒有取 1y：見頂需要 27 根、staleBars=20，1mo 邊界會抖動');
  ok(/sb\.build\(/.test(TOOLS), 'kline_signals 沒有呼叫 SignalBundle.build');
  ok(/promptBlock/.test(TOOLS), 'kline_signals 沒有回傳 promptBlock，研究員讀不到整理好的判讀');
});

t('I2 kline_signals 已註冊進工具清單（否則 LLM 看不到它）', () => {
  ok(/return\s*\[[^\]]*klineSignals[^\]]*\]/.test(TOOLS),
    'kline_signals 沒有出現在回傳的工具陣列裡——定義了卻沒註冊，等於不存在');
});

t('I3 technical 研究員宣告了 kline_signals，且被要求先呼叫', () => {
  ok(/kline_signals/.test(TECH), 'technical.md 的 tools 沒有 kline_signals');
  ok(/先.*圖上.*標|先看圖上/.test(TECH),
    'technical.md 沒有要求「先看圖上已經標了什麼」，研究員會憑均線猜');
  ok(/衝突/.test(TECH), 'technical.md 沒有說明遇到訊號衝突時該怎麼處理');
});

t('I4 orchestrator 會把 kline_signals 的結果留成 signals', () => {
  ok(/signalSnapshot/.test(ORCH), 'orchestrator 沒有記錄 signalSnapshot');
  /*
   * from 只在**兩處**以字面值出現：
   *   ① shapeSignals(v, 'agent:kline_signals')   ← 研究員真的查了
   *   ② shapeSignals(sb.build(...), 'rule:signal-bundle')  ← 伺服器代算
   * 兩者都是 shapeSignals 的第二個參數，不是 `from:` 這個字面。
   * 斷言要看的是「這兩個標記有沒有被傳進去」。
   */
  ok(/'agent:kline_signals'/.test(ORCH),
    '缺少 agent 來源標記，無法區分「研究員真的查了」與「伺服器代算」');
  ok(/'rule:signal-bundle'/.test(ORCH),
    '缺少 rule 來源標記：前端無法分辨「研究員看過」與「伺服器代算」');
  ok(/shapeSignals\(v,\s*'agent:kline_signals'\)/.test(ORCH),
    'llm 路徑沒有把 agent 標記傳進 shapeSignals');
  ok(/shapeSignals\(sb\.build\([^)]*\),\s*'rule:signal-bundle'\)/.test(ORCH)
     || /shapeSignals\([^,]*'rule:signal-bundle'\)/.test(ORCH),
    'rule 路徑沒有把來源標記傳進 shapeSignals');
  ok(/shapeSignals/.test(ORCH),
    '缺少單一形狀產生器：rule 與 llm 兩路會各自長出不同欄位');
  /* 兩路都必須走 shapeSignals，否則欄位會漂移 */
  const snips = ORCH.match(/shapeSignals\(/g) || [];
  ok(snips.length >= 3, `shapeSignals 只出現 ${snips.length} 次（定義 + 兩路呼叫應為 3）`);
  /* 反向斷言：llm 路徑不該再自己列欄位（第一版就是這樣漂移的） */
  ok(!/signalSnapshot\s*=\s*\{\s*\n\s*bias:/.test(ORCH),
    'llm 路徑又自己拼了一份 signalSnapshot 物件 → 欄位一定會與 rule 路徑漂移');
});

t('I5 orchestrator 的 rule 路徑有 await（不是回傳 Promise 欄位）', () => {
  ok(/await\s+ruleSignalSnapshot\s*\(/.test(ORCH),
    'ruleSignalSnapshot 沒有被 await：JSON.stringify(Promise) 會變成 {}，前端拿到空物件而無錯誤');
  ok(/async\s+function\s+ruleSignalSnapshot/.test(ORCH),
    'ruleSignalSnapshot 必須是 async 函式');
});

t('I6 研究覆蓋層會渲染信號區塊', () => {
  ok(/function\s+renderSignals\s*\(/.test(RESEARCH), 'research.js 沒有 renderSignals');
  ok(/renderSignals\(body\.signals\)/.test(RESEARCH),
    'renderResult 沒有插入 renderSignals —— 研究員算完但畫面不顯示');
  ok(/biasLabel|biasText/.test(RESEARCH), '信號區塊沒有使用統一的 bias 文案');
});

t('I7 研究完成後會通知 K 線頁（不是等下次重繪）', () => {
  ok(/SA\.onResearchDone/.test(RESEARCH), 'research.js 沒有呼叫 onResearchDone');
  ok(/SA\.onResearchDone\s*=\s*function/.test(APP),
    'app.js 沒有接上 onResearchDone：關掉覆蓋層後摘要不會立刻出現');
  ok(/function\s+renderResearchDigest\s*\(/.test(APP), 'app.js 沒有 renderResearchDigest');
  ok(/renderResearchDigest\(\)/.test(APP), 'renderResearchDigest 沒有被呼叫');
});

t('I8 摘要區塊嚴格比對 symbol（防張冠李戴）', () => {
  const fn = APP.slice(APP.indexOf('function renderResearchDigest'));
  const body = fn.slice(0, fn.indexOf('\n  var SIG_RISK_TXT') > 0 ? fn.indexOf('\n  var SIG_RISK_TXT') : 4000);
  ok(/toUpperCase\(\)\s*!==|!==\s*String\(d\.symbol\)\.toUpperCase/.test(body),
    '摘要區塊沒有嚴格比對 symbol：從 NVDA 換到 AAPL 時會顯示 NVDA 的結論');
  ok(/box\.hidden\s*=\s*true/.test(body), '不符時沒有隱藏，會留下舊摘要');
});

t('I9 摘要的一致性比對呼叫 SignalBundle，不是自己重寫判定', () => {
  /*
   * 第一版在 renderResearchDigest 裡自己寫「有見頂就看空」。
   * 那會變成拿 SignalBundle 的輸出跟另一套邏輯比——
   * 不一致時畫面說「方向改變」，但改變的其實是算法。
   */
  ok(/function\s+currentSignalBundle/.test(APP), 'app.js 沒有 currentSignalBundle');
  ok(/SB\.build\(/.test(APP), 'app.js 沒有呼叫 SignalBundle.build');
  const fn = APP.slice(APP.indexOf('function renderResearchDigest'));
  const tail = fn.slice(0, 6000);
  ok(!/state\.peaks\.peaks\s*\[\s*p\.length\s*-\s*1\s*\]/.test(tail),
    'renderResearchDigest 仍在用 state.peaks 自己推 bias（只看見頂、不看趨勢）');
});

t('I10 摘要的 SignalBundle 結果有快取鍵（hover 時不重算整條序列）', () => {
  ok(/signalBundleCache/.test(APP), '沒有快取：drawChart 每幀都會重算 250 根的指標');
  ok(/signalBundleCache\.key\s*===\s*key/.test(APP), '快取沒有比對鍵，換股後會取到舊結果');
  ok(/full\.length,\s*a\.t,\s*b\.t/.test(APP) || /full\.length.*a\.t.*b\.t/.test(APP),
    '快取鍵沒有包含「長度 + 首尾時間戳」，收到新 K 線時不會失效');
});

/* ==================================================================
 * J. 相容性（原有功能不能壞）
 * ================================================================== */

section('J. 相容性');

t('J1 signals 只是附加欄位，研究結果的原有結構不變', () => {
  /*
   * 舊版前端（service worker 供應的舊 shell）讀不到 signals 時，
   * 必須仍能正常渲染——所以 signals 只能「多一個」，
   * 不能改動 answer／agents／mode 等既有欄位。
   */
  ok(!/body\.signals\s*=\s*/.test(RESEARCH) || /if\s*\(body\.signals\)/.test(RESEARCH),
    'signals 被無條件覆寫或無條件使用，舊回應會壞');
  ok(/if\s*\(body\.signals\)/.test(RESEARCH), 'renderResult 沒有先判斷 signals 是否存在');
  ok(/if\s*\(d\.signals\s*&&\s*d\.signals\.bias\)/.test(APP),
    '摘要區塊沒有先判斷 signals 是否存在');
});

t('J2 摘要區塊在沒有研究過時整塊隱藏（不佔版面）', () => {
  const fn = APP.slice(APP.indexOf('function renderResearchDigest'));
  ok(/if\s*\(!d\s*\|\|\s*!d\.symbol\)\s*\{\s*box\.hidden\s*=\s*true/.test(fn),
    '沒有摘要時沒有隱藏，會出現一個空白框');
});

t('J3 研究覆蓋層的失敗路徑不受影響（信號是附加資訊，不是前置條件）', () => {
  ok(/lastDigest\s*=\s*makeDigest/.test(RESEARCH), '沒有保存 digest');
  ok(/try\s*\{[\s\S]{0,200}onResearchDone[\s\S]{0,200}\}\s*catch/.test(RESEARCH),
    'onResearchDone 沒有包 try/catch：監聽者拋錯會讓已成功的結果看起來像失敗');
  ok(/lastDigest\s*=\s*null|function\s+clearDigest/.test(RESEARCH) || /SA\.research\.lastDigest/.test(RESEARCH),
    '沒有清除 digest 的路徑');
});

t('J4 三處研究工作入口共用同一個覆蓋層（沒有分岔成三份）', () => {
  const opens = (APP + RESEARCH).match(/SA\.research\.open\s*\(/g) || [];
  ok(opens.length >= 2, `只找到 ${opens.length} 處呼叫 open()，整合可能被寫成第二份實作`);
  ok(/SA\.research\s*=\s*\{/.test(RESEARCH), 'research.js 沒有匯出 SA.research');
});

t('J5 不給 cfg 時，觀察項與核心預設逐項相同', () => {
  /*
   * 這裡要防的是「signal-bundle 偷偷用自己的參數重算一遍」。
   * 若它傳了自訂 cfg 給核心，那麼整合結果背後的箭頭就與圖上畫的
   * 不是同一批——回測報告也就不再描述使用者看到的東西。
   *
   * 測法：同一段序列，用 build() 得到的來源計數與型態，
   * 必須與直接呼叫核心預設完全相同。
   */
  const bars = NVDA.slice(NVDA.length - 300);
  const b = SB.build({ bars });
  const t1 = TC.computeTrend(bars);
  const p1 = PC.computePeaks(bars);

  eq(b.sources.trend.signals, (t1.signals || []).length,
    '趨勢信號數與核心預設不同 → build() 用了自訂 trendCfg');
  eq(b.sources.peak.signals, (p1.peaks || []).length,
    '見頂信號數與核心預設不同 → build() 用了自訂 peakCfg');

  /* 型態也要逐項對上（數量相同但型態不同也是一種漂移） */
  const mine = b.observations.filter((o) => o.kind === 'peak').map((o) => o.stage).sort();
  const core = (p1.peaks || [])
    .filter((p) => bars.length - 1 - p.idx <= SB.BUNDLE_DEFAULTS.staleBars)
    .map((p) => p.stage).sort();
  eq(mine.join(','), core.join(','), '觀察項的見頂型態與核心預設不一致');

  /* build() 必須真的呼叫核心，不能自己算 */
  const buildBody = SRC.slice(SRC.indexOf('function build(o)'));
  ok(/TC\.computeTrend\(bars,\s*opts\.trendCfg\)/.test(buildBody),
    '找不到 computeTrend 的呼叫（測試前提改變，請更新斷言）');
  ok(/PC\.computePeaks\(bars,\s*opts\.peakCfg\)/.test(buildBody),
    '找不到 computePeaks 的呼叫（測試前提改變，請更新斷言）');
});

t('J6 綜合評分只增加衝突，不改寫 bias／risk', () => {
  /*
   * 這條釘住一個容易被無意改壞的契約。
   *
   * 前端面板刻意**不傳**評分（見 public/app.js 的 currentSignalBundle），
   * 而研究員的 kline_signals 工具會**傳**它自己拿到的評分。
   * 兩邊不對稱，但比對仍然成立的前提是：
   * 評分只能往 conflicts 裡加一筆，不能改寫 bias 或 risk。
   *
   * 若哪天有人在 resolve() 裡讓評分參與投票，這條會立刻變紅——
   * 那時前端面板與研究結論的 bias 就會指向不同證據，
   * 而畫面上不會有任何錯誤訊息。
   */
  if (!NVDA) return;
  const c = cutAt('2019-08-22'); /* 已知為 bullish／elevated */
  const plain = SB.build({ bars: c.bars });
  const scored = SB.build({ bars: c.bars, score: 22, scoreLevel: 'avoid' });

  eq(plain.bias, 'bullish', '這個基準日的前提變了（原本應為 bullish）');
  eq(scored.bias, plain.bias,
    '評分改寫了 bias → 前端與研究員會看到不同方向，且不會報錯');
  eq(scored.risk, plain.risk, '評分改寫了 risk');
  eq(scored.confidence, plain.confidence, '評分改寫了 confidence');

  /* 但衝突必須真的出現，否則代表評分被靜默忽略 */
  ok(scored.conflicts.some((x) => x.id === 'bull-vs-score'),
    '評分偏低且訊號偏多時，應出現 bull-vs-score 衝突（否則評分被靜默丟棄）');
  eq(plain.conflicts.length, 0, '不傳評分時不該有評分相關衝突');
});

/* ==================================================================
 * K. 實測基準（使用者指定的驗證點）
 * ================================================================== */

section('K. 實測基準');

const BASE = [
  { date: '2026-05-14', why: '強勢噴出頂；整合結果必須偏空且風險高' },
  { date: '2026-07-29', why: '跌破前波低點；結構破壞剛確認（age 0）' },
  { date: '2026-10-06', why: '衝高全數回吐；失敗突破' },
];

if (NVDA) {
  for (let k = 0; k < BASE.length; k++) {
    const c = BASE[k];
    t(`K${k + 1} ${c.date} 的整合結果必須偏空且風險高（${c.why}）`, () => {
      const b = SB.build({ bars: cutAt(c.date).bars });
      eq(b.ok, true, '來源不完整');
      eq(b.bias, 'bearish', `bias 是 ${b.bias}，應為 bearish`);
      eq(b.risk, 'high', `risk 是 ${b.risk}，應為 high`);
      ok(b.winner && b.winner.kind === 'peak', 'winner 不是見頂');
      ok(b.observations.some((o) => o.kind === 'peak' && o.age <= 5),
        '沒有新鮮的見頂觀察項——這一天的意義就是「剛發生」');
    });
  }
}

t('K4 三個基準日的 prompt 區塊都帶出「偏空」與「高風險」', () => {
  for (const c of BASE) {
    const b = SB.build({ bars: cutAt(c.date).bars });
    const txt = SB.toPromptBlock(b);
    ok(txt.indexOf('偏空') >= 0, `${c.date} 的 prompt 沒有寫出偏空`);
    ok(txt.indexOf('風險等級：**高**') >= 0, `${c.date} 的 prompt 沒有寫出風險高`);
  }
});

/* ==================================================================
 * L. 見底訊號整合（與見頂對稱，且不得影響見頂）
 * ================================================================== */

section('L. 見底整合');

const TRC = require(path.join(ROOT, 'lib', 'trough-core.js'));

/**
 * 在「見底核心缺席」的狀態下跑一次 build，然後把模組快取完全還原。
 *
 * 為什麼要這樣做而不是比對 gold 檔案：這裡要驗的命題是
 * 「見底的加入沒有改變任何結論」。最直接的證明就是**同一份資料、
 * 同一個版本，只把見底關掉**，看兩邊是否相同。gold 檔案會隨
 * 其他參數漂移，反而遮住真正的差異。
 */
function buildWithoutTrough(bars) {
  const SB_PATH = require.resolve(path.join(ROOT, 'lib', 'signal-bundle.js'));
  const TR_PATH = require.resolve(path.join(ROOT, 'lib', 'trough-core.js'));
  const Module = require('module');

  const m = new Module(TR_PATH, null);
  m.filename = TR_PATH;
  m.loaded = true;
  m.exports = {};
  require.cache[TR_PATH] = m;
  delete require.cache[SB_PATH];
  try {
    return require(SB_PATH).build({ bars });
  } finally {
    delete require.cache[SB_PATH];
    delete require.cache[TR_PATH];
  }
}

t('L1 見底核心已載入，且 build() 有實際產出見底觀察項', () => {
  ok(TRC && typeof TRC.computeTroughs === 'function', 'trough-core 未匯出 computeTroughs');
  const b = SB.build({ bars: NVDA });
  eq(b.sources.trough.ok, true, 'sources.trough 不是 ok'
    + '（note: ' + b.sources.trough.note + '）');
  ok(b.sources.trough.signals > 0, '全序列沒有任何見底訊號，這條測試等於沒驗到');
  ok(b.counts.trough !== undefined, 'counts 缺 trough 欄位');
});

t('L2 見底觀察項的欄位與見頂對稱', () => {
  const b = SB.build({ bars: NVDA });
  const t1 = b.observations.filter((o) => o.kind === 'trough');
  ok(t1.length > 0, '找不到見底觀察項');
  const PEAK_FIELDS = ['idx', 'date', 'age', 'fresh', 'label', 'detail', 'reliability', 'immediacy'];
  for (const o of t1.slice(0, 5)) {
    for (const f of PEAK_FIELDS) {
      ok(Object.prototype.hasOwnProperty.call(o, f),
        '見底觀察項缺欄位 ' + f + '（與見頂不對稱）');
    }
    ok(o.direction === 'bullish', '見底方向不是 bullish');
    /* 真底欄位（對稱 peakDate/peakPrice/drawdownFromPeak） */
    ok(o.troughDate != null && o.troughPrice != null, '缺 troughDate／troughPrice');
    ok(o.reboundFromTrough != null, '缺 reboundFromTrough（對稱 drawdownFromPeak）');
  }
});

t('L3 見底可靠度必須標記來源為 prior（未經回測）', () => {
  /*
   * 這條是防止最危險的誤讀：把宣告值當成實測精確率。
   * 若哪天跑完回測、把來源改成 backtest，這條會失敗——那時
   * 應該改成驗證新來源，而不是直接刪掉測試。
   */
  const b = SB.build({ bars: NVDA });
  eq(b.sources.trough.reliabilitySource, 'prior',
    'reliabilitySource 不是 prior，但回測報告還不存在（reports/trough-backtest/）');
  for (const o of b.observations.filter((x) => x.kind === 'trough')) {
    eq(o.reliabilitySource, 'prior', '觀察項沒帶 reliabilitySource');
  }
});

t('L4 見底可靠度與 TroughCore 宣告的先驗值一致（不是另外填的）', () => {
  const b = SB.build({ bars: NVDA });
  const ts = b.observations.filter((o) => o.kind === 'trough');
  ok(ts.length > 0, '沒有見底觀察項');
  for (const o of ts) {
    const prior = TRC.TROUGH_STAGE_PRIOR[o.stage];
    ok(prior != null, '未知的見底型態：' + o.stage);
    eq(o.reliability, prior,
      `${o.stage} 的可靠度 ${o.reliability} 與核心宣告的 ${prior} 不一致`);
  }
});

t('L5 見底 immediacy 的方向與見頂相反（已反彈越多越晚）', () => {
  /*
   * 見頂：drawdownFromPeak 接近 0 → immediate。
   * 見底：reboundFromTrough 接近 0 → immediate。
   * 兩者符號相反，這裡釘住見底那一側，防止有人照抄見頂的比較式。
   */
  const b = SB.build({ bars: NVDA });
  const ts = b.observations.filter((o) => o.kind === 'trough');
  ok(ts.length > 0, '沒有見底觀察項');
  let sawImm = 0;
  let sawLate = 0;
  for (const o of ts) {
    if (o.reboundFromTrough < 0.03) {
      eq(o.immediacy, 'immediate', `${o.date} 反彈 ${o.reboundFromTrough} 卻標成 late`);
      sawImm++;
    } else {
      eq(o.immediacy, 'late', `${o.date} 反彈 ${o.reboundFromTrough} 卻標成 immediate`);
      sawLate++;
    }
  }
  ok(sawImm + sawLate > 0, '沒有可驗證的樣本');
  ok(sawImm > 0, '整個序列沒有任何「還追得上」的見底，樣本不足');
});

t('L6 有見頂時，見底絕不改寫 bias／risk／winner（需求硬約束）', () => {
  /*
   * 這是本次改動最核心的契約，也是唯一真正的「回歸」防線。
   *
   * 做法不是自己猜「應該是 bearish」，而是**與停用見底的結果逐項比對**。
   * 理由：某些切點上，原本 winner 就是 trend 而不是 peak
   * （例如見頂已過生鮮期、同時有多頭轉折——那是 freshBull 分支的
   * 既有行為）。若硬寫「必須是 peak」，測的就不是回歸，而是我
   * 對舊行為的誤解。
   *
   * 真正要釘住的性質是：**只要該切點有任何見頂觀察項，
   * 見底在場與否都不得改變 bias／risk／winner。**
   */
  let checked = 0;
  let sawPeakWinner = 0;
  for (let i = 60; i < NVDA.length; i += 11) {
    const bars = NVDA.slice(0, i + 1);
    const withT = SB.build({ bars });
    if (!withT.counts.peak) continue;

    const without = buildWithoutTrough(bars);
    const d = TC.isoDate(bars[bars.length - 1].t);

    eq(withT.bias, without.bias,
      `${d} 有見頂，但見底把 bias 從 ${without.bias} 改成 ${withT.bias}`);
    eq(withT.risk, without.risk,
      `${d} 有見頂，但見底把 risk 從 ${without.risk} 改成 ${withT.risk}`);
    eq(withT.confidence, without.confidence,
      `${d} 有見頂，但見底把 confidence 改了`);
    eq(withT.winner ? withT.winner.kind : null,
      without.winner ? without.winner.kind : null,
      `${d} 有見頂，但見底把 winner 換掉了`);
    if (without.winner && without.winner.kind === 'peak') sawPeakWinner++;
    checked++;
  }
  ok(checked > 0, '掃描期間沒有遇到「有見頂」的切點，L6 等於沒驗');
  ok(sawPeakWinner > 0,
    '掃描期間沒有任何「見頂當 winner」的切點——這條最關鍵的分支沒被覆蓋到');
});

t('L7 沒有見頂時，新鮮見底能把 bias 轉多（對稱能力真的存在）', () => {
  /*
   * 與 L6 一體兩面：若見底永遠不能改方向，那它就是個沒用的裝飾。
   * 這條證明「在沒有見頂的世界裡，見底確實能定調」。
   *
   * 注意不斷言 winner 一定是 trough：多頭轉折與見底同向且可能更新，
   * winner 只是「代表敘述」。方向（bias）與風險才是判讀。
   */
  let found = 0;
  for (let i = 60; i < NVDA.length; i += 5) {
    const bars = NVDA.slice(0, i + 1);
    const b = SB.build({ bars });
    if (b.counts.peak > 0) continue;
    if (!b.counts.trough) continue;
    const fresh = b.observations.some((o) => o.kind === 'trough' && o.fresh);
    if (!fresh) continue;
    const d = TC.isoDate(bars[bars.length - 1].t);
    eq(b.bias, 'bullish', `${d} 無見頂＋新鮮見底，bias 應為 bullish，實得 ${b.bias}`);
    ok(b.risk !== 'none', `${d} 見底不該把風險歸零（可靠度未經回測）`);
    found++;
  }
  ok(found > 0, '整個序列找不到「無見頂＋新鮮見底」的樣本，L7 等於沒驗');
});

t('L8 見頂與見底同時新鮮時，必須出現 peak-vs-trough 衝突', () => {
  let found = 0;
  for (let i = 60; i < NVDA.length; i += 3) {
    const b = SB.build({ bars: NVDA.slice(0, i + 1) });
    const fp = b.observations.some((o) => o.kind === 'peak' && o.fresh);
    const ft = b.observations.some((o) => o.kind === 'trough' && o.fresh);
    if (!fp || !ft) continue;
    found++;
    const c = b.conflicts.filter((x) => x.id === 'peak-vs-trough' || x.id === 'peak-stale-vs-trough');
    ok(c.length > 0, '同時有新鮮見頂與見底，卻沒有產生任何 peak-vs-trough 類衝突'
      + '——兩者矛盾被靜默掉了');
    eq(c[0].severity, 'high', '這個衝突的嚴重度必須是 high');
    /* 衝突必須真的處理，不是只列出 */
    ok(/以見頂/.test(c[0].resolution) || /見頂訊號為準/.test(c[0].resolution),
      '衝突的 resolution 沒有說明以見頂為準：' + c[0].resolution);
    if (found >= 20) break;
  }
  ok(found > 0, '樣本裡沒遇到「同時新鮮」的情況，L8 等於沒驗');
});

t('L9 見底核心缺席時，整個 bundle 仍可運作（可選依賴的降級）', () => {
  /*
   * 模擬「靜態檔還沒更新」：把 trough-core 換成空 exports。
   * 這時 build() 不能拋錯、不能讓 ok 變 false，
   * 只能在 sources.trough 標記不可用。
   */
  const b = buildWithoutTrough(NVDA.slice(0, 400));

  eq(b.sources.trough.ok, false, '見底缺席時 sources.trough 應為 ok:false');
  eq(b.counts.trough, 0, '見底缺席時不該有見底觀察項');
  ok(/未載入/.test(b.sources.trough.note), '沒有說明缺席原因：' + b.sources.trough.note);
  /*
   * 關鍵：ok **不能**因此變 false。
   * 見底是後加的可選能力，缺席等於「少一個新功能」，不是「壞了」。
   */
  eq(b.ok, true, '見底缺席害得整個 bundle 變成 ok:false'
    + '（把「少一個新功能」誤報成「壞了」）');
});

t('L10 見底缺席不影響判讀：與空 trough 的結果一致', () => {
  /*
   * 對照組：正常載入但序列本身沒有見底訊號。
   * 兩者的 bias／risk／confidence 必須相同——否則代表
   * 「見底核心在場與否」本身會改變結論，那是不該有的耦合。
   *
   * 切點是動態找的（不能硬寫第幾根）：見底的觸發位置會隨
   * TroughCore 的參數變動，硬寫會讓測試在別人的改動下
   * 以「前提變了」的形式失敗，看起來像程式壞了。
   */
  let bars = null;
  for (let i = 60; i < NVDA.length; i += 3) {
    const cand = NVDA.slice(0, i + 1);
    const b = SB.build({ bars: cand });
    /* 要「沒有見底」且「有見頂」，才算驗到耦合 */
    if (b.counts.trough === 0 && b.counts.peak > 0) { bars = cand; break; }
  }
  ok(bars != null, '找不到「有見頂但無見底」的切點，L10 無法驗證');

  const ref = SB.build({ bars });
  eq(ref.counts.trough, 0, '動態挑到的切點其實有見底，邏輯錯誤');

  const b = buildWithoutTrough(bars);

  eq(b.bias, ref.bias, '見底核心缺席改變了 bias');
  eq(b.risk, ref.risk, '見底核心缺席改變了 risk');
  eq(b.confidence, ref.confidence, '見底核心缺席改變了 confidence');
  eq(b.winner ? b.winner.kind : null, ref.winner ? ref.winner.kind : null,
    '見底核心缺席改變了 winner');
});

t('L11 K1–K3 三個見頂基準日，加入見底後結論完全不變', () => {
  for (const c of BASE) {
    const b = SB.build({ bars: cutAt(c.date).bars });
    eq(b.bias, 'bearish', `${c.date} 的 bias 被見底改寫成 ${b.bias}`);
    eq(b.risk, 'high', `${c.date} 的 risk 被見底改寫成 ${b.risk}`);
    ok(b.winner && b.winner.kind === 'peak', `${c.date} 的 winner 不是見頂`);
  }
});

t('L12 prompt 區塊帶出見底的「未經回測」警語（防止 LLM 編造機率）', () => {
  /* 找一個 winner 是見底的切點 */
  let target = null;
  for (let i = 60; i < NVDA.length; i += 5) {
    const b = SB.build({ bars: NVDA.slice(0, i + 1) });
    if (b.winner && b.winner.kind === 'trough') { target = b; break; }
  }
  ok(target != null, '找不到 winner 為見底的切點，無法驗證警語');
  const txt = SB.toPromptBlock(target);
  ok(/未經回測的先驗值/.test(txt), 'prompt 沒有警告見底可靠度未經回測');
  ok(/真底/.test(txt), 'prompt 沒有寫出真底價位（與見頂的真頂不對稱）');
});

/* ==================================================================
 * 結果
 * ================================================================== */

console.log(`\n${'='.repeat(56)}`);
console.log(`通過 ${pass} / 失敗 ${fail}`);
if (fail) {
  console.log('\n失敗明細：');
  for (const f of failures) console.log(`  · ${f.name}\n      ${f.msg}`);
  process.exit(1);
}
console.log('全部通過');
