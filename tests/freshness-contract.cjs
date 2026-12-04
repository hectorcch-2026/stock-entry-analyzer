#!/usr/bin/env node
'use strict';

/**
 * 資料新鮮度契約（T2）
 * ====================
 * 執行：node tests/freshness-contract.cjs
 *
 * ── 這支在防什麼 ────────────────────────────────────────────────
 *
 * 「資料新鮮度晶片」（`docs/specs/feat-freshness-indicator.md`）**不改後端**，
 * 它只是把 `/api/health` 與 `/api/tracker/status` 既有欄位讀出來算一個狀態。
 * 這個設計有一個很安靜的失敗模式：
 *
 *   **上游把欄位改名或移除，前端不會報錯，只會算不出來。**
 *
 * 例如 `ledger.updatedAt` 改成 `ledger.lastWriteAt`：晶片拿不到時間，
 * 依 §3.2「沒有任何時間戳可比對 → 黃」的規定變成永久黃燈。使用者看到的
 * 是「一直延遲」，但資料其實是新的 —— 這種「假警報」比沒有晶片更糟，
 * 因為它會訓練人忽略黃燈。
 *
 * 又如 `job.pendingPickDates` 被移除：`length === 0` 對 undefined 會拋錯，
 * 若程式裡寫了 `(arr || []).length` 就會靜默當成「沒有待併入名單」→ 假綠。
 *
 * 所以契約必須有測試釘住。這支只驗「欄位還在、型別對、語意對」，
 * 不驗數值（數值每天都不一樣），也不驗 UI。
 *
 * ── 為什麼要真的起伺服器，而不是讀程式碼 ────────────────────────
 * 「server.js 裡有 `updatedAt:` 這個字」證明不了它會出現在回應裡。
 * 實際發生過的是：欄位在組裝物件時被後面的 spread 蓋掉、或在某個
 * 分支被換成精簡版 payload。只有打一次真的端點才算驗過。
 *
 * ── 為什麼要驗「status 端點沒有副作用」────────────────────────
 * 規格 §4.1 明寫 `/api/tracker`（不帶 preview）會觸發 dailyRun，
 * 晶片**只能用** `/api/tracker/status`。若哪天有人為了「順便補資料」
 * 把 status 改成也會跑一次 job，晶片每頁開一次就會跑一次選股，
 * 這是成本災難而且不會有任何錯誤訊息。這裡用「連打兩次，lastRunAt 不變」
 * 當守門。
 *
 * 用法：node tests/freshness-contract.cjs
 */

const { spawn } = require('child_process');
const path = require('path');

const ROOT = path.join(__dirname, '..');
/* 刻意用 5318：與 run-e2e-suite 的 PORTS（5177/5199/5299/5301）
   及 sector-flow（5317）都不衝突，單獨執行時不會撞埠。 */
const PORT = Number(process.env.CONTRACT_PORT || 5318);
const BASE = `http://127.0.0.1:${PORT}`;
const BOOT_TIMEOUT_MS = 60000;

let pass = 0;
let fail = 0;
const failures = [];

function ok(name, cond, detail) {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${name}${detail ? '  ' + detail : ''}`);
  } else {
    fail += 1;
    failures.push(name + (detail ? ' — ' + detail : ''));
    console.log(`  ✗ ${name}${detail ? '\n      ' + detail : ''}`);
  }
}

function section(t) { console.log('\n' + t); }

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function isUp() {
  try {
    const res = await fetch(BASE + '/api/health', { signal: AbortSignal.timeout(2000) });
    return res.ok;
  } catch {
    return false;
  }
}

async function boot() {
  if (await isUp()) {
    console.log(`  · 埠 ${PORT} 已有伺服器，沿用（視為外部伺服器，跑完不關）`);
    return null;
  }
  console.log(`  · 埠 ${PORT} 無伺服器，自動啟動`);
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), ENABLE_INPROCESS_CRON: '0' },
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  const deadline = Date.now() + BOOT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (await isUp()) return child;
    await sleep(300);
  }
  try { child.kill('SIGKILL'); } catch { /* 已結束 */ }
  throw new Error(`伺服器在 ${BOOT_TIMEOUT_MS / 1000}s 內未就緒`);
}

async function getJson(pathname) {
  const res = await fetch(BASE + pathname, { signal: AbortSignal.timeout(20000) });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* 留 null，由呼叫端判失敗 */ }
  return { status: res.status, body, raw: text.slice(0, 200) };
}

/* 型別斷言的小工具：把「欄位必須存在且型別正確」寫成一行 */
function has(obj, key) {
  return obj != null && Object.prototype.hasOwnProperty.call(obj, key);
}
function isNum(v) { return typeof v === 'number' && isFinite(v); }
function isBool(v) { return typeof v === 'boolean'; }
function isStr(v) { return typeof v === 'string' && v.length > 0; }
function isArr(v) { return Array.isArray(v); }

async function main() {
  console.log('=== 資料新鮮度契約（T2）===');

  const child = await boot();
  try {
    /* ────────────────────────────────────────────────────────────
       1. /api/health —— 晶片「服務列」與「是否可判定」的唯一來源
       ──────────────────────────────────────────────────────────── */
    section('1. /api/health');

    const health = await getJson('/api/health');
    ok('/api/health HTTP 200', health.status === 200, `實際 ${health.status}`);
    ok('/api/health 回傳可解析 JSON', health.body != null, health.raw);

    const h = health.body || {};
    ok('health.ok 為 boolean（§3.2 降級的判定依據）', isBool(h.ok), `實際 ${typeof h.ok}`);
    /* commit 在 Render 上一定有（來自 GIT_COMMIT／環境變數），但在本機
       直接 `node server.js` 時是 null。契約要求的是「欄位存在」＋
       「有值時必須是字串」——把 null 當成破壞會讓本機永遠紅，
       而本機紅的測試最後一定會被跳過，那等於沒有這條測試。 */
    ok('health.commit 欄位存在（服務列顯示用；本機開發時可為 null）',
      has(h, 'commit') && (h.commit === null || isStr(h.commit)),
      `實際 ${JSON.stringify(h.commit)}`);
    ok('health.telegram 為 boolean（延遲判定的一項）', isBool(h.telegram), `實際 ${typeof h.telegram}`);
    ok('health.llm 存在且為物件', h.llm != null && typeof h.llm === 'object', `實際 ${typeof h.llm}`);
    ok(
      'health.llm.configured 為 boolean（延遲判定的一項）',
      h.llm != null && isBool(h.llm.configured),
      `實際 ${h.llm ? typeof h.llm.configured : 'llm 缺失'}`
    );
    ok('health.uptimeSec 為有限數字（服務列顯示用）', isNum(h.uptimeSec), `實際 ${JSON.stringify(h.uptimeSec)}`);

    /* ────────────────────────────────────────────────────────────
       2. /api/tracker/status —— 晶片三個列的全部來源
       ──────────────────────────────────────────────────────────── */
    section('2. /api/tracker/status');

    const status = await getJson('/api/tracker/status');
    ok('/api/tracker/status HTTP 200', status.status === 200, `實際 ${status.status}`);
    ok('/api/tracker/status 回傳可解析 JSON', status.body != null, status.raw);

    const s = status.body || {};
    ok('status.ok 為 boolean', isBool(s.ok), `實際 ${typeof s.ok}`);

    /* --- job：排程列 --- */
    ok('status.job 存在', s.job != null && typeof s.job === 'object', `實際 ${typeof s.job}`);
    const job = s.job || {};
    /* 未跑過 job 的新環境（或本機）lastRunKey 是 null——這是合法狀態，
       晶片會顯示「名單日 —」。真正會壞的是「欄位不見」或「格式改了」，
       所以驗「存在 + null 或 YYYY-MM-DD」。 */
    ok(
      'job.lastRunKey 存在且為 null 或 YYYY-MM-DD（文案要寫「名單日」，不是「今天跑過」）',
      has(job, 'lastRunKey') &&
      (job.lastRunKey === null || (isStr(job.lastRunKey) && /^\d{4}-\d{2}-\d{2}$/.test(job.lastRunKey))),
      `實際 ${JSON.stringify(job.lastRunKey)}`
    );
    ok('job.lastRunAt 存在且為 null 或有限數字（毫秒時間戳）',
      has(job, 'lastRunAt') && (job.lastRunAt === null || isNum(job.lastRunAt)),
      `實際 ${JSON.stringify(job.lastRunAt)}`);
    ok('job.pendingPickDates 為陣列（長度 > 0 即判延遲）',
      isArr(job.pendingPickDates),
      `實際 ${isArr(job.pendingPickDates) ? 'Array(' + job.pendingPickDates.length + ')' : typeof job.pendingPickDates}`);

    /* lastRunKey 語意檢查：它是「最近已收盤交易日」，不可晚於今天。
       週末會回退到週五，所以只驗「不得在未來」。 */
    if (isStr(job.lastRunKey)) {
      const keyDate = new Date(job.lastRunKey + 'T00:00:00+08:00');
      ok(
        'job.lastRunKey 不是未來日期（週末會回退到週五，屬正常）',
        !isNaN(keyDate.getTime()) && keyDate.getTime() <= Date.now() + 86400000,
        `lastRunKey=${job.lastRunKey}`
      );
    }

    /* --- ledger：資料截止列 --- */
    ok('status.ledger 存在', s.ledger != null && typeof s.ledger === 'object', `實際 ${typeof s.ledger}`);
    const ledger = s.ledger || {};
    const updatedAt = ledger.updatedAt;
    const updatedOk = isStr(updatedAt) && !isNaN(new Date(updatedAt).getTime());
    /* 空帳本（完全沒跑過 job）updatedAt 是 null。晶片對此的處置是
       「不得綠」（§3.2），不是「契約壞了」——所以這裡允許 null，
       但一旦有值就必須可解析，否則畫面會算出 NaN 天數。 */
    ok(
      'ledger.updatedAt 存在且為 null 或可解析的 ISO 8601（資料截止列唯一來源）',
      has(ledger, 'updatedAt') && (updatedAt === null || updatedOk),
      `實際 ${JSON.stringify(updatedAt)}`
    );
    /* 空帳本（首次部署）時 updatedAt 可能是 null，這不算契約破壞；
       但只要是字串就必須可解析——否則晶片會算出 NaN 天數。 */
    if (updatedAt != null) {
      ok(
        'ledger.updatedAt 不是未來時間（超過 5 分鐘即視為時鐘錯亂）',
        !updatedOk || new Date(updatedAt).getTime() <= Date.now() + 5 * 60 * 1000,
        `updatedAt=${updatedAt}`
      );
    }
    ok(
      'ledger.persistent 為 boolean（false 即判降級：Render 磁碟沒掛上）',
      isBool(ledger.persistent),
      `實際 ${JSON.stringify(ledger.persistent)}`
    );

    /* --- notifier：推播列 --- */
    ok('status.notifier 存在', s.notifier != null && typeof s.notifier === 'object', `實際 ${typeof s.notifier}`);
    const n = s.notifier || {};
    ok('notifier.sentToday 為 boolean', isBool(n.sentToday), `實際 ${typeof n.sentToday}`);
    ok('notifier.enabled 為 boolean', isBool(n.enabled), `實際 ${typeof n.enabled}`);
    ok('notifier.configured 為 boolean', isBool(n.configured), `實際 ${typeof n.configured}`);

    /* lastSent 允許為 null（從未發送過），但一旦存在就必須有 date。
       這是晶片「N 天前」的唯一來源——缺了就只能寫「無法取得」。 */
    const lastSent = n.lastSent;
    if (lastSent == null) {
      ok('notifier.lastSent 為 null（從未發送）→ 晶片須判「延遲」而非「正常」', true);
    } else {
      ok(
        'notifier.lastSent.date 為 YYYY-MM-DD 字串',
        isStr(lastSent.date) && /^\d{4}-\d{2}-\d{2}$/.test(lastSent.date),
        `實際 ${JSON.stringify(lastSent.date)}`
      );
    }

    /* ────────────────────────────────────────────────────────────
       3. 副作用守門：晶片每頁開一次，絕不能觸發 dailyRun
       ──────────────────────────────────────────────────────────── */
    section('3. status 端點不得有副作用');

    const before = (await getJson('/api/tracker/status')).body || {};
    await sleep(1200);
    const after = (await getJson('/api/tracker/status')).body || {};
    const beforeRunAt = (before.job || {}).lastRunAt;
    const afterRunAt = (after.job || {}).lastRunAt;
    ok(
      '連打兩次 /api/tracker/status，job.lastRunAt 不變（確認它只讀不跑）',
      beforeRunAt === afterRunAt,
      `第一次 ${beforeRunAt} / 第二次 ${afterRunAt}`
    );
    ok(
      '連打兩次 /api/tracker/status，ledger.updatedAt 不變（確認不寫帳本）',
      (before.ledger || {}).updatedAt === (after.ledger || {}).updatedAt,
      `第一次 ${(before.ledger || {}).updatedAt} / 第二次 ${(after.ledger || {}).updatedAt}`
    );

    /* ────────────────────────────────────────────────────────────
       4. 反向守門：/api/tracker（無 preview）會觸發計算 —— 晶片禁止使用
       ──────────────────────────────────────────────────────────── */
    section('4. 反向守門（規格 §4.1 的禁止項）');

    /* 這一段在 T2 當下可能還沒有 freshness.js（它屬 T3）。
       檔案不存在時「略過」而不是「失敗」——否則 T2 會因為 T3 還沒做而紅，
       而那不是契約壞掉。檔案一出現，這兩條就自動生效。 */
    const fs = require('fs');
    const freshPath = path.join(ROOT, 'public', 'freshness.js');
    if (!fs.existsSync(freshPath)) {
      console.log('  · 略過（public/freshness.js 尚未建立，T3 完成後自動生效）');
    } else {
      const src = fs.readFileSync(freshPath, 'utf8');
      ok(
        'public/freshness.js 只呼叫 /api/tracker/status，不含裸 /api/tracker',
        !/['"]\/api\/tracker['"]/.test(src),
        '若改動請確認沒有為了「順便更新」而呼叫會跑 job 的端點'
      );
      ok(
        'public/freshness.js 不含 /api/tracker?preview 之類的寫法',
        !/\/api\/tracker\?/.test(src)
      );
    }
  } finally {
    if (child) {
      try { child.kill('SIGTERM'); } catch { /* 已結束 */ }
      await sleep(400);
      try { child.kill('SIGKILL'); } catch { /* 已結束 */ }
    }
  }

  console.log('\n────────────────────────────');
  console.log(`通過 ${pass} / 失敗 ${fail}`);
  if (fail) {
    console.log('\n失敗項目：');
    failures.forEach((f) => console.log('  · ' + f));
    process.exit(1);
  }
  console.log('EXIT 0');
}

main().catch((err) => {
  console.error('\n✗ 契約測試異常中斷：', err && err.message ? err.message : err);
  process.exit(1);
});
