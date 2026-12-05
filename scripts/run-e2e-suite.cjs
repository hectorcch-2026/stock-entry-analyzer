'use strict';

/**
 * 自動起伺服器的 e2e 測試跑手（給 `npm run test:all` 用）
 * ======================================================
 *
 * ── 解決的問題 ─────────────────────────────────────────
 * `test:all` 裡的 e2e 測試假設「外面已經有一台跑在 5177 的伺服器」，
 * 但這件事沒有任何地方檢查或保證。實際後果：
 *
 *   1. 忘記先開伺服器 → 第一個 e2e 就以 ERR_CONNECTION_REFUSED 掛掉，
 *      而且錯誤訊息長得像「測試壞了」，不像「你少做一個準備步驟」。
 *   2. 更麻煩的是**埠號不一致**：大部分 e2e 用 5177，但
 *      `e2e-tracker.cjs` 預設 5199、`e2e-watchlist.cjs` 預設 5299。
 *      就算你記得開伺服器，只開 5177 還是會掛 —— 而且掛在整套測試的
 *      很後面（tracker 是第 33 個），前面的結果都已經跑完，看起來像
 *      「快完成了才出錯」，實際上從一開始就不可能全綠。
 *
 * 這個跑手把「需要三台伺服器」這件事收進程式碼：進去時偵測每個埠，
 * 沒開的就自己 spawn 一台，跑完再只關掉自己開的那些。外部已經在跑的
 * 伺服器**會被換掉**（見 reclaimPort：舊進程載入的是舊程式碼，
 * 沿用等於在幾小時前的程式上驗收）。想沿用請設 E2E_REUSE=1。
 *
 * ── 為什麼不改成統一用一個埠 ───────────────────────────
 * 那需要改三個測試檔的預設值。改是對的，但那是另一件事：若某個測試
 * 真的需要「乾淨的伺服器狀態」（例如追蹤頁依賴伺服器啟動時載入的帳本），
 * 共用一台會讓測試互相污染。這裡先保證「跑得起來且可重現」，
 * 不改動各測試自己的埠約定。
 *
 * 用法：
 *   node scripts/run-e2e-suite.cjs                     # 依序跑所有 e2e
 *   node scripts/run-e2e-suite.cjs tests/e2e-flow.mjs  # 只跑指定檔案
 */

const { spawn, execSync } = require('child_process');
const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');
const HEALTH_TIMEOUT_MS = 60000;

/** e2e 測試會用到的埠。與各測試檔的預設值一致，改測試時這裡要同步。 */
const PORTS = [5177, 5199, 5299, 5301];

/**
 * 預設要跑的 e2e 清單。
 *
 * 這份清單刻意**排除**會自己起伺服器的檔案（`e2e-sector-flow.cjs`、
 * `e2e-rec-basis.cjs`），它們由 `test:all` 直接呼叫。若放進來，會變成
 * 兩層伺服器同時搶同一個埠。
 */
const DEFAULT_E2E = [
  'tests/hidden-visibility.mjs',
  'tests/adv-modules.mjs',
  'tests/chart-overlays.mjs',
  'tests/e2e-layout.mjs',
  'tests/e2e-flow.mjs',
  'tests/e2e-notify.mjs',
  'tests/e2e-pwa.mjs',
  'tests/e2e-ios-standalone.mjs',
  'tests/e2e-news-ai.mjs',
  'tests/e2e-macro-charts.mjs',
  'tests/e2e-tracker.cjs',
  'tests/e2e-watchlist.cjs',
  /* Phase 3：冷啟動緩衝。這兩支用 5301，上面 PORTS 必須含它。 */
  'tests/e2e-committee.cjs',
  'tests/e2e-swr-wake.cjs',
  'tests/e2e-thermometer-ui.cjs',
  /* 日線／週線切換。這支斷言「畫出來的根數與首尾日期」，
     而不是按鈕 class —— 只改旗標沒換序列時按鈕照樣會高亮，
     不讀幾何根本抓不到。 */
  'tests/e2e-timeframe.cjs',
  /* 小時層級（v1.0.59）。放在 timeframe 之後：它同時覆蓋兩張圖，
     核心判準是「相鄰 K 線的中位間隔是不是 1 小時」——上游若把 1h
     靜默換成日線（騰訊就會），按鈕仍會高亮、根數也對，只有幾何看得出來。
     這支用 5301，上面 PORTS 已含它。 */
  'tests/e2e-hourly.cjs',
  /* 三欄工作台骨架 P0（v1.0.60）。這支量的是「幾何」而不是「有沒有元素」：
     1440/1180/834/390 四個尺寸下 .workbench 的 grid-template-columns、
     左右欄位置、葉節點溢出與 <9px 文字數。元素存在但被壓成 0 寬、
     或右欄掉到看不見的地方，只有讀 getBoundingClientRect 才抓得到。
     它預設打 5301，上面 PORTS 已含它。 */
  'tests/e2e-workbench-p0.cjs',
  /* 主頁模組（規格 §3）。
     三類靜音失敗靠它擋：① 三個標籤切了但沒載資料（畫面停在
     「正在載入…」且 console 乾淨）② 直接開 #/home 時 onHome 沒被
     呼叫（app.js 先 startRouter，那一刻 handler 還是 null）
     ③ viewBox 與渲染寬度脫鉤導致整張圖等比放大。
     它預設打 5199（開發埠），所以必須帶 BASE_URL 或在 5199 上跑。 */
  'tests/e2e-home.cjs',
  /* P2：二級錨點列與左欄連動。
     這支擋掉三種「畫面看不出來」的失效：
     ① 錨點改用 h2/h3 → verify-blocks 的「H2 ≥ 43」閘門虛胖，
        之後真的刪卡也不會有人發現（所以它同時驗錨點不含標題標籤）。
     ② 錨點數與實際可見卡片數不一致 → 點了跳到空白。
     ③ scroll-margin 寫死常數 → 標題被 sticky 列遮住，
        截圖上只看到「跳過去了」，內容其實藏在列後面。
     預設打 5199，須帶 BASE_URL 或在 5199 上跑。 */
  'tests/e2e-anchors.cjs',
  /* 六項「畫面沒壞、console 也沒錯」的缺陷：未定義的 --text-1 token、
     空轉 spinner、右欄強制佔位、.cm-* 前綴衝突、MODES 漏鍵殘留、
     DPR 無上限與畫布撐破容器。每一項都只能靠斷言鎖住。 */
  'tests/e2e-fixes.cjs',
  /* P3：篩選頁三標籤（結果／候選／條件）與 #/vcp 搬遷。
     這一輪全是「搬家」，畫面本來就正常，所以只靠肉眼驗不出來。
     它鎖四件事：① VCP 的 6 張卡搬完還在（少一張沒人會發現）
     ② 切標籤時面板／hash／aria 三者同步（不同步就分享到錯分頁）
     ③ 舊的 #/vcp 連結仍導向新位置（舊書籤與通知信唯一的入口）
     ④ 三套分頁鉤子不撞名（.sub-tab / .home-tab / .sc-tab）。
     預設打 5199，須帶 BASE_URL 或在 5199 上跑。 */
  'tests/e2e-screen-tabs.cjs',
  'tests/e2e-stage2-fixes.cjs',
  /* 資料新鮮度晶片（v1.0.67）。
     這支擋的是「畫面看起來正常」的四種失效：首屏先閃綠燈（只有延遲
     API 才抓得到）、1180 把導覽擠成兩行、手機抽屜貼在頁首下方而不是
     視窗底部、面板 z-index 被壓住（看得見但點不到）。
     它預設打 5301，上面 PORTS 已含它。 */
  'tests/e2e-freshness.cjs',
  'scripts/verify-subtabs.mjs',
];

const started = [];
let shuttingDown = false;

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function isUp(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: AbortSignal.timeout(2000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function waitUp(port, ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await isUp(port)) return true;
    await sleep(300);
  }
  return false;
}

/**
 * 誰在聽這個埠。
 *
 * 為什麼需要它：見 reclaimPort 的註解。Windows 用 netstat + taskkill，
 * 其他平台用 lsof + kill。取不到就回 0，呼叫端據此決定要不要放棄。
 */
function listenerPid(port) {
  try {
    if (process.platform === 'win32') {
      const out = execSync(`netstat -ano -p tcp`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      const line = out.split(/\r?\n/).find((l) => new RegExp(`:${port}\\s.*LISTENING`, 'i').test(l));
      if (!line) return 0;
      const pid = line.trim().split(/\s+/).pop();
      return Number(pid) || 0;
    }
    const out = execSync(`lsof -ti tcp:${port} -sTCP:LISTEN`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return Number(out.trim().split(/\r?\n/)[0]) || 0;
  } catch {
    return 0;
  }
}

/**
 * 把佔用測試埠的舊伺服器清掉，讓本次跑手自己起一台。
 *
 * ── 為什麼非殺不可（這是被反覆誤導之後才加的）──────────────────
 * 原本的設計是「外部已在跑的就沿用，不碰別人的東西」。立意良善，
 * 但實測踩到一個很貴的坑：上一次執行被中斷後留下的孤兒伺服器還在，
 * 它**載入的是那一刻的 lib/ 程式碼**（Node 的 require 有快取，改檔
 * 不會生效）。於是下一次跑整套時，跑手看到埠「已經在了」就沿用，
 * 測試其實是在**幾小時前的舊程式碼**上跑——修好的東西繼續紅，
 * 而且紅得毫無道理：單獨跑同一支測試（埠上是新伺服器）全綠，
 * 進到整套就紅。這種紅燈會讓人去改根本沒壞的地方。
 *
 * 判定不需要猜：伺服器在埠上、但不是本跑手起的，就無法保證它跑的是
 * 現在的程式碼。與其驗指紋，不如直接換一台——這四個埠是測試專用。
 * 想保留舊行為（例如正在手動看那個伺服器）可設 E2E_REUSE=1。
 */
async function reclaimPort(port) {
  if (!(await isUp(port))) return 0;
  const pid = listenerPid(port);
  if (!pid) {
    console.log(`  · 埠 ${port} 有伺服器但查不到 PID，沿用（風險自負）`);
    return 0;
  }
  console.log(`  · 埠 ${port} 被 PID ${pid} 佔用（可能是舊程式碼），清掉後重起`);
  try {
    if (process.platform === 'win32') execSync(`taskkill /F /PID ${pid}`, { stdio: 'ignore' });
    else execSync(`kill -9 ${pid}`, { stdio: 'ignore' });
  } catch { /* 已結束 */ }
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (!(await isUp(port))) return pid;
    await sleep(200);
  }
  console.log(`  · 埠 ${port} 清不掉，仍被佔用`);
  return 0;
}

function startServer(port) {
  /*
   * 一定要用 detached: false + 自己管生命週期：若用 detached，
   * 測試跑手被中斷時子進程會變成孤兒繼續佔住埠，下一次執行就
   * 會以為「伺服器已經在了」而接到一台狀態不明的舊伺服器。
   */
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), ENABLE_INPROCESS_CRON: '0' },
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  child.__port = port;
  return child;
}

async function ensureServers() {
  const owned = [];
  const reuse = process.env.E2E_REUSE === '1';
  for (const port of PORTS) {
    if (reuse && (await isUp(port))) {
      console.log(`  · 埠 ${port} 已有伺服器，沿用（E2E_REUSE=1，風險自負）`);
      continue;
    }
    if (!reuse) await reclaimPort(port);
    console.log(`  · 埠 ${port} 啟動伺服器`);
    const child = startServer(port);
    started.push(child);
    owned.push(port);
    if (!(await waitUp(port, HEALTH_TIMEOUT_MS))) {
      throw new Error(`埠 ${port} 的伺服器在 ${HEALTH_TIMEOUT_MS / 1000}s 內未就緒`);
    }
  }
  return owned;
}

/**
 * 每個檔案跑之前確認埠還活著。
 *
 * 慢速測試（e2e-home 要等新聞 4–5 秒、e2e-news-ai 要等 LLM）跑十幾分鐘，
 * 中途若某台伺服器被系統或前一個測試的清理邏輯帶走，後面所有檔案都會
 * 變成 ERR_CONNECTION_REFUSED —— 而那個訊息看起來像「測試檔壞了」。
 * 這裡補一台新的，讓紅燈只可能來自程式碼本身。
 */
async function ensurePortsUp() {
  for (const port of PORTS) {
    if (await isUp(port)) continue;
    console.log(`  · 埠 ${port} 已失效，重新啟動`);
    const child = startServer(port);
    started.push(child);
    if (!(await waitUp(port, HEALTH_TIMEOUT_MS))) {
      console.log(`  · 埠 ${port} 重啟失敗，後續用到它的測試會失敗`);
    }
  }
}

async function killAll() {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of started) {
    try { child.kill('SIGTERM'); } catch { /* 已結束 */ }
  }
  // 給它一點時間收尾，之後強制清掉，避免殘留佔埠
  await sleep(500);
  for (const child of started) {
    try { child.kill('SIGKILL'); } catch { /* 已結束 */ }
  }
}

function runOne(rel) {
  return new Promise((resolve) => {
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs)) {
      console.log(`\n✗ 找不到測試檔：${rel}`);
      resolve(1);
      return;
    }
    console.log(`\n──────── ${rel} ────────`);
    const child = spawn(process.execPath, [abs], {
      cwd: ROOT,
      stdio: 'inherit',
      env: process.env,
    });
    child.on('exit', (code, signal) => resolve(signal ? 1 : (code || 0)));
    child.on('error', () => resolve(1));
  });
}

(async () => {
  const files = process.argv.slice(2).length ? process.argv.slice(2) : DEFAULT_E2E;

  console.log('啟動 e2e 前置伺服器');
  let ownedPorts;
  try {
    ownedPorts = await ensureServers();
  } catch (e) {
    console.error(`\n前置失敗：${e.message}`);
    await killAll();
    process.exit(1);
  }
  if (ownedPorts.length) console.log(`  （本次自行啟動：${ownedPorts.join('、')}）`);

  // 中斷時也要收乾淨，否則埠會被佔住
  const onSignal = async (sig) => {
    console.log(`\n收到 ${sig}，清理伺服器…`);
    await killAll();
    process.exit(130);
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  const failed = [];
  for (const f of files) {
    await ensurePortsUp();
    const code = await runOne(f);
    if (code !== 0) failed.push(f);
  }

  await killAll();

  console.log('\n════════ e2e 彙總 ════════');
  if (!failed.length) {
    console.log(`  全部通過（${files.length} 個檔案）`);
    process.exit(0);
  }
  console.log(`  失敗 ${failed.length} / ${files.length}：`);
  failed.forEach((f) => console.log(`   - ${f}`));
  process.exit(1);
})();
