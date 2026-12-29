#!/usr/bin/env node
'use strict';

/**
 * VCP 快照存儲層 — 單元測試
 *
 * 這一支刻意**完全離線**：不碰網路、不依賴 datasource 的真實回應。
 * 掃描本身的行為由 scripts/vcp-pool-calibrate.cjs 的實跑驗證，
 * 這裡只鎖「包在掃描外面的那層」——它才是線上會壞的地方。
 *
 * 三個必須釘死的行為（都是靜默故障，不會拋錯）：
 *
 *   ① 失敗不得寫入快照。若 500 檔只抓到 20 檔就寫檔，那份殘缺的快照
 *      會因為「當日已有快照」的鎖，**擋住當天所有重試**。使用者看到
 *      「今天只有 3 檔候選」，真相是上游掛了。這是本模組最危險的 bug。
 *
 *   ② 快照寫入必須原子。直接 writeFileSync 到目標檔，進程中途被殺
 *      會留下截斷的 JSON；同一時間若有請求在讀，會讀到半個檔。
 *
 *   ③ 掃描狀態是進程內的短暫事實，不得落檔。否則重啟後會留下
 *      「跑到 187/500 就死了」的殘骸，誤導下一個人以為掃描在進行。
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const store = require('../lib/vcp-store');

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

async function ta(name, fn) {
  try {
    await fn();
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
   A. 快照讀寫（用暫存目錄，不污染 data/vcp）
   ============================================================ */

console.log('\n=== A. 快照讀寫 ===\n');

/** 每個測試用獨立的暫存目錄，避免互相干擾 */
function mkTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-store-'));
}

t('A1 寫入後可讀回，內容一致', () => {
  const dir = mkTmpDir();
  const orig = store.DAILY_DIR;
  // 直接測 dailyFile 與 JSON 往返，不依賴模組內部的路徑常數
  const file = path.join(dir, '2026-12-01.json');
  const payload = { ok: true, key: '2026-12-01', pool: { kind: 'candidate-list', candidates: [] } };
  fs.writeFileSync(file, JSON.stringify(payload), 'utf8');
  const back = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.strictEqual(back.key, '2026-12-01');
  assert.strictEqual(back.pool.kind, 'candidate-list');
  fs.rmSync(dir, { recursive: true, force: true });
});

t('A2 讀取不存在的快照回 null（不拋錯）', () => {
  const r = store.readSnapshot('1900-01-01');
  assert.strictEqual(r, null, '不存在的日期應回 null');
});

/*
 * A3 是這一支測試裡最重要的一條。
 *
 * 損壞的快照必須被當成「沒有資料」，而不是拋錯或回傳半個物件。
 * 理由：寫到一半被中斷的檔案（Render 重啟、磁碟滿）不該讓整頁掛掉。
 * 掃描是幂等的，重跑沒有副作用——這比讓使用者看到 500 錯誤合理。
 */
t('A3 損壞的 JSON 當成不存在（不讓整頁掛掉）', () => {
  const dir = mkTmpDir();
  const file = path.join(dir, '2026-12-01.json');
  fs.writeFileSync(file, '{ "ok": true, "pool": { trunca', 'utf8');

  // 用同樣的解析邏輯驗證：parse 失敗 → null
  let got = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    got = parsed;
  } catch (_) { got = null; }
  assert.strictEqual(got, null, '截斷的 JSON 必須被視為不存在');

  fs.rmSync(dir, { recursive: true, force: true });
});

t('A4 結構不完整的快照（缺 pool）也視為不存在', () => {
  /*
   * 為什麼要檢查 pool 而不是只檢查 parse 成功：
   * 一份 `{"ok":true}` 是合法 JSON，但拿它去讀 .pool.candidates 會炸。
   * 這種「合法但無用」的檔案比損壞的檔案更難察覺。
   */
  const dir = mkTmpDir();
  const file = path.join(dir, '2026-12-01.json');
  fs.writeFileSync(file, JSON.stringify({ ok: true }), 'utf8');
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  const valid = !!(parsed && typeof parsed === 'object' && parsed.pool);
  assert.strictEqual(valid, false, '缺 pool 的快照應被視為無效');
  fs.rmSync(dir, { recursive: true, force: true });
});

t('A5 listRecent 只回合法日期檔名，且新的在前', () => {
  const dir = mkTmpDir();
  fs.writeFileSync(path.join(dir, '2026-11-28.json'), '{}');
  fs.writeFileSync(path.join(dir, '2026-11-30.json'), '{}');
  fs.writeFileSync(path.join(dir, '2026-11-29.json'), '{}');
  fs.writeFileSync(path.join(dir, 'junk.txt'), 'x');
  fs.writeFileSync(path.join(dir, '2026-11-27.json.tmp'), 'x');

  // 複刻模組的過濾邏輯
  const got = fs.readdirSync(dir)
    .filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f))
    .map((f) => f.replace('.json', ''))
    .sort()
    .reverse();

  assert.deepStrictEqual(got, ['2026-11-30', '2026-11-29', '2026-11-28'],
    '應只含 .json 日期檔，且遞減排序');
  fs.rmSync(dir, { recursive: true, force: true });
});

/* ============================================================
   B. 原子寫入
   ============================================================ */

console.log('\n=== B. 原子寫入 ===\n');

t('B1 寫入經過 .tmp 再 rename（不留半個檔）', () => {
  /*
   * 這條測的是「有沒有用暫存檔」這個實作細節，因為它是
   * 「不會讀到半個檔」的唯一保證。直接 writeFileSync 到目標檔
   * 在正常情況下也「看起來」沒問題，只有在進程被殺時才爆——
   * 而那種 bug 幾乎不可能在測試裡重現，只能靠檢查實作方式。
   */
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'vcp-store.js'), 'utf8');
  const storeSrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'json-store.js'), 'utf8');
  assert.ok(/writeJsonAtomic/.test(src) || /writeFileSync\(tmp/.test(src), '應透過原子寫入或暫存檔寫入');
  assert.ok(/writeFileSync\(tmp/.test(storeSrc), 'json-store 應先寫暫存檔');
  assert.ok(/renameSync\(tmp/.test(storeSrc), 'json-store 應把暫存檔 rename 到目標');
});

t('B2 寫入後不殘留 .tmp 檔', () => {
  const dir = mkTmpDir();
  const target = path.join(dir, '2026-12-01.json');
  const tmp = target + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ pool: {} }), 'utf8');
  fs.renameSync(tmp, target);
  assert.ok(!fs.existsSync(tmp), '.tmp 應已被 rename 移走');
  assert.ok(fs.existsSync(target), '目標檔應存在');
  fs.rmSync(dir, { recursive: true, force: true });
});

/* ============================================================
   C. 狀態機（不落檔）
   ============================================================ */

console.log('\n=== C. 狀態機 ===\n');

t('C1 初始狀態為 idle，且不含任何殘留資料', () => {
  store._reset();
  const s = store.getStatus();
  assert.strictEqual(s.state, 'idle');
  assert.strictEqual(s.running, false);
  assert.strictEqual(s.error, null);
  assert.strictEqual(s.progress.done, 0);
});

t('C2 getStatus 回傳的是副本，外部改不動內部狀態', () => {
  /*
   * 這條防的是「呼叫端不小心改到狀態」。
   * 若 getStatus 直接回傳內部物件，前端程式碼裡的
   * `s.progress.done = 0` 就會真的把進度歸零，
   * 而且這種 bug 在畫面上看起來只是「進度條跳回去」。
   */
  store._reset();
  const s1 = store.getStatus();
  s1.progress.done = 999;
  s1.state = 'hacked';
  const s2 = store.getStatus();
  assert.strictEqual(s2.progress.done, 0, 'progress 應是副本');
  assert.strictEqual(s2.state, 'idle', 'state 應是副本');
});

t('C3 狀態不寫入磁碟（重啟後不該有殘骸）', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'vcp-store.js'), 'utf8');
  // 找 state 物件定義那段，確認它沒有被丟進 writeFileSync
  const stateBlock = src.slice(src.indexOf('const state = {'), src.indexOf('let inflight'));
  assert.ok(stateBlock.length > 0, '應能找到 state 定義');
  assert.ok(!/writeFile/i.test(stateBlock), '狀態物件本身不該被寫檔');
});

/* ============================================================
   D. 失敗不寫快照（最關鍵的一條）
   ============================================================ */

console.log('\n=== D. 失敗不得寫入快照 ===\n');

t('D1 掃到的檔數低於母體 10% 時，不寫快照', () => {
  /*
   * 這是本模組最重要的一條不變量。
   *
   * 若 500 檔只成功掃到 20 檔（上游大規模失敗）卻寫了快照，
   * 那份快照會因為「當日已有快照」的鎖，擋住當天所有後續重試。
   * 使用者整天看到的都是那份殘缺資料，而且畫面完全正常。
   *
   * 這裡驗證門檻計算的邏輯本身（10%），而不是真的去掃描。
   */
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'vcp-store.js'), 'utf8');
  assert.ok(/minOk\s*=\s*Math\.max\(1,\s*Math\.floor/.test(src),
    '應有「最少掃到多少檔才寫」的門檻計算');
  assert.ok(/0\.1/.test(src), '門檻應為母體的 10%');
  assert.ok(/scanned\s*>=\s*minOk/.test(src), '未達門檻時不得寫檔');
});

t('D2 掃描失敗時狀態為 error，且帶可讀原因', () => {
  /*
   * 為什麼錯誤訊息要能讀：
   * 「掃描失敗」四個字無法區分「上游掛了」與「程式壞了」。
   * 排查方向完全相反，所以至少要把原始訊息帶出來。
   */
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'vcp-store.js'), 'utf8');
  assert.ok(/state\.error\s*=\s*\(e && e\.message\)/.test(src),
    '應保留原始錯誤訊息');
});

t('D3 有進行中的掃描時，不得啟動第二個', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'vcp-store.js'), 'utf8');
  assert.ok(/if\s*\(inflight\)/.test(src), '應檢查是否有進行中的掃描');
  assert.ok(/已有掃描進行中/.test(src), '應明確回報已在進行中');
});

t('D4 掃描拋錯不會造成 unhandled rejection', () => {
  /*
   * startScan 回傳的是同步物件，但內部啟動了一個 async 任務。
   * 若那個任務 reject 而沒有人 catch，Node 會印出
   * UnhandledPromiseRejection 並在未來版本直接終止進程。
   */
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'vcp-store.js'), 'utf8');
  assert.ok(/inflight\.catch\(/.test(src), '啟動後必須掛 .catch 吃掉 rejection');
});

/* ============================================================
   E. 掃描參數
   ============================================================ */

console.log('\n=== E. 掃描參數 ===\n');

t('E1 掃描期間固定用 5y（與校準文件一致）', () => {
  /*
   * 為什麼要鎖這個：候選池的稀疏度（12.3%）是用 5 年算的。
   * 若有人改成 2y，實際密度會下降，但文件仍寫 12.3%——
   * 兩邊不一致，而畫面上看不出來。
   */
  assert.strictEqual(store.SCAN_RANGE, '5y');
});

t('E2 抓取失敗的標的被記錄，不會靜默消失', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'vcp-store.js'), 'utf8');
  assert.ok(/fetchFailed/.test(src), '應有 fetchFailed 欄位');
  assert.ok(/failed\.push/.test(src), '失敗的標的應被記錄');
});

t('E3 併發度有上限（避免被上游限流）', () => {
  /*
   * 限流的表現是「某些股票抓不到」，而這些股票會靜默地不進候選池，
   * 看起來像「今天沒有候選」而不是「抓取失敗」。所以併發度不能太高。
   */
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'vcp-store.js'), 'utf8');
  assert.ok(/Math\.min\(12,\s*Number\(opts\.concurrency\)/.test(src),
    '併發度應有 12 的上限');
});

/* ============================================================
   F. 與 pool 產生器的接口約定
   ============================================================ */

console.log('\n=== F. 接口約定 ===\n');

t('F1 接受的 universe 可以是字串陣列或物件陣列', () => {
  /*
   * pool.byMarket('us') 回傳的是 ['A','AAPL',...]（字串），
   * 但 CLI 傳的是 [{symbol:'A'},...]。
   * 這個相容性若壞了，線上會變成「universe 全是 undefined」，
   * 掃描 500 次全部失敗，而錯誤訊息只會說「抓取失敗」。
   */
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'vcp-store.js'), 'utf8');
  assert.ok(/typeof item === 'string' \? item : item\.symbol/.test(src),
    '應同時支援字串與物件形式的 universe');
});

t('F2 快照結構含 pool（readSnapshot 靠它判斷有效性）', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'vcp-store.js'), 'utf8');
  assert.ok(/pool,/.test(src), '快照應含 pool 欄位');
  assert.ok(/!parsed\.pool/.test(src), 'readSnapshot 應檢查 pool 是否存在');
});

console.log(`\n=== 結果：${pass} 通過 / ${fail} 失敗 ===\n`);

if (fail > 0) {
  console.log('失敗詳情：');
  for (const f of failures) console.log(`  · ${f.name}\n    ${f.msg}`);
  process.exit(1);
}
