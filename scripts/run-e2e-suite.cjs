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
 * 伺服器不會被碰（不關別人的東西）。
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

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');
const HEALTH_TIMEOUT_MS = 60000;

/**
 * e2e 測試會用到的埠。與各測試檔的預設值一致，改測試時這裡要同步。
 *
 * 5310 → `tests/e2e-action-card.mjs`（行動建議置頂卡，含盈虧比雙口徑 G1–G9）。
 * 這一支先前只靠 `test:all` 直接呼叫，卻沒有任何地方負責起 5310 的伺服器，
 * 因此在新環境必然 ERR_CONNECTION_REFUSED——看起來像測試壞了，其實是
 * 少一台伺服器。納入本跑手（見 DEFAULT_E2E）後才真的會被跑到。
 *
 * 5177 → 也給 `tests/e2e-merged-chart.mjs` 用。那一支的預設值是
 * `BASE_URL || 'http://127.0.0.1:5600'`，而 5600 不在這份清單裡；
 * 若不放進 DEFAULT_E2E，它就會變成「工單要求跑綠、但永遠沒人跑」的那一支
 * （WB-20261210-03 §4 明列要它綠）。放進來之後它吃的是各測試共用約定，
 * 不再依賴 5600 這個只有它自己在用的埠。
 */
const PORTS = [5177, 5199, 5299, 5301, 5310];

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
  /* 行動建議卡（含 R1 盈虧比雙口徑 G1–G9）。預設打 5310，上面 PORTS 已含它。
     放進本清單的理由：它原本在 test:all 裡被直接呼叫，但沒有任何環節
     負責啟動 5310，等於「永遠紅、永遠沒人跑」。 */
  'tests/e2e-action-card.mjs',
  /* v1.0.72 · 車道 C（R3-B）：左鍵平移、Shift 臨時框選、容器級全螢幕、
     Esc 分層退出、#actionPx 與 #qAsOf。這支量幾何與同源性，不是量
     「元素在不在」——全螢幕沒重算 canvas 時畫面「看起來有變大」，
     只有像素高度對得上 CSS 高度才抓得出來。預設打 5177。 */
  'tests/e2e-chart-fs.cjs',
  /* v1.0.73：桌面縮放列的狀態文字不得讓圖表頭變高（曾 +102px，
     下方內容整段下移）。這支自帶 fixtures、完全離線 ——
     版面契約與今天的股價無關，不該因為連不到行情而紅掉。 */
  'tests/e2e-zoombar-layout.cjs',
  /* WB-20261210-01（P0）：副圖技術指標堆疊。
     這支守五件「畫面看起來正常但其實壞了」的事：
     ① 加了副圖但 canvas 寬高是 0（什麼都沒畫，console 乾淨）
     ② 副圖寬度與主圖不一致（X 軸自己算 → 縮放後慢慢錯開）
     ③ **主圖被副圖擠到 0px** —— 修之前實測 3 層時主圖整張消失，
        console 完全乾淨；150px 下限就是為此加的
     ④ localStorage 沒寫成功（重新載入後配置消失）
     ⑤ 層數上限寫死一處（桌機 3／手機 2 會不一致）
     需要真實 K 線（用 /#/detail/NVDA），預設打 5610。 */
  'tests/e2e-chart-sub.cjs',
  /* v1.0.75（WB-20261206-06）：圖表優先看盤工作台的版面契約 ——
     主圖常駐（下艙捲到底 top 不動）、分屏 32–78% 與持久化、右欄三態、
     `[`／`]`／`W` 鍵位、以及手機與平板完全不進入 cockpit。
     自帶 fixtures，零外網。 */
  'tests/e2e-cockpit.mjs',
  /* v1.0.88（回饋 #33）：兩支「靜默失效」的契約。
     ① e2e-search-hint：紅框亮起、錯誤說明卻 render 在 492px 之外
        （提示行是 #searchForm 的兄弟節點，搬家時被漏掉）。
        文字內容、className、console 全都正確 —— 只有幾何抓得出來。
     ② e2e-layout-budget：下艙的固定卡片把真正的內容推到可視範圍
        之外（1528×742 實測內容 −23px，也就是「有捲軸但什麼都看不到」）。
        量的是「使用者看得到幾 px 內容」，不是某個寫死的高度。
     兩支都自帶 fixtures、完全離線。 */
  'tests/e2e-search-hint.cjs',
  'tests/e2e-layout-budget.cjs',
  /* v1.0.89（回饋：可以左右拖拉）：迷你導覽條契約。
     ⚠ 這支擋的是「畫得出來但不能拖」——實作時真的踩到：
       導覽條加進 .chart-wrap 後內容高度多出 34px 往下溢出，
       正好被 11px 的 .ck-splitter 蓋住。導覽條看得見、console 乾淨、
       pointerdown 一次都收不到。
       所以它斷言的是「中心點命中自己」與「拖曳後視窗真的變了」，
       而不是「元素存在」或「有畫出像素」—— 後兩者當時都是綠的。
     另含手機 ≤820px 完全不佔位的檢查（canvas 高度必須與改動前一致）。 */
  'tests/e2e-chart-nav.cjs',
  /* v1.0.90（回饋 #12 圖例回歸）：圖例位置契約。
     擋的是「修好又被後來的重構弄回去」——#12 在 v1.0.80 修過，
     v1.0.75 的工作台把 #chartLegend 混進 noteIds 搬回下艙，
     節點在、文字在、console 乾淨，只有位置錯了。
     所以它量的是幾何（在 .chart-wrap 內／不與畫布重疊／未被裁切），
     不是「元素存在」——存在這條當時一直是綠的。
     ⚠ #12 與 #15／#17 正面衝突：疊在畫布上滿足 #12 但犯 #15。
       解法是畫布下方、與導覽條同列，兩條同時成立。 */
  'tests/e2e-legend-position.cjs',
  /* v1.0.91（回饋 #9「標題沒有對齊內容」）：篩選結果表欄頭對齊契約。
     擋的是「欄頭比資料偏 3px」——.sort-ind 空著時仍佔 margin-left:3px，
     於是 10 個數值欄有 8 個欄頭往左偏，只有被排序那欄是準的。
     而且點欄頭換排序時偏移會跟著搬家（綜合評分 0→3px、現價 3→0px）。
     ⚠ 它量的是「文字墨水」不是元素盒：th/td 的 padding 都是 9px，
       盒子邊界天生就齊，量盒子的斷言在 bug 存在時仍是綠的。
     ⚠ 含一條「每一欄都有被比對到」——第一版用 innerText 當 key，
       被排序欄多了「▼」導致對不上而靜默跳過，負向驗證時沒轉紅。 */
  'tests/e2e-screen-align.cjs',
  /* v1.0.92（分鐘級盤中 1m/5m/15m/30m）：週期切換的三層靜音失敗契約。
     ① 前端 setTimeframe 把新週期吃掉 → 按鈕高亮、圖是日線。
     ② 後端 interval 白名單漏改 → 送 5m 被靜默改成 1d，回一份
        200 OK、250 根、價位正確的**日 K**。根數與價位全部合理，
        唯一的判據是「相鄰兩根的時間間隔」。
     ③ 快取只比 range 不比 interval → 5m 的 i5d 與 15m 的 i5d
        被當成同一份，按「15 分」畫出 5 分線。
     所以它量中位時間間隔（1/5/15/30/60 分），逐一切換，
     不是斷言「按鈕變色了」——那條在上面三種 bug 下都是綠的。
     另含「未調整價」硬斷言（盤中 adj:none 必須揭露，否則使用者
     會拿未復權價對照日線均線）與按鈕可見性隨寬度（≥1181 顯示，
     以下收合，否則圖表頭 +39px 吃掉一整排 K 線）。 */
  'tests/e2e-intraday.cjs',
  /* v1.0.93（回饋 #28／#35 自訂工具組）：可自訂、可保存的圖層組合。
     使用者原話是「將四個模式**改為**自定義」——關鍵在「改為」，
     所以出廠四個必須能被移出清單，否則就還是「你的四個 + 我的」。
     這支驗五件會靜默失敗的事：
       ① 存了但沒寫進 localStorage（隱私模式 throw 被吞掉）
       ② 套用時只對數量、對錯圖層（逐鍵比對 state.overlays）
       ③ cgRender 用 innerHTML 重建後按鈕沒監聽器（要點一次才發現）
       ④ 移出的出廠模式重新載入又自己跑回來
       ⑤ 「恢復出廠」把自訂的也一起刪了（那是兩件事）
     每個 case 都重新載入 —— 持久化 bug 只在「下一次載入」才顯現，
     測完立刻讀同一個記憶體狀態永遠是綠的。
     ⚠ 它真的抓到過 bug：新增一組時 cgEdit.id 是 null，
       走進更新分支後找不到項目就 return —— 按鈕有反應、console 乾淨、
       但什麼都沒存。負向驗證另有兩組（停用 cgWrite → 8 條紅；
       移除委派 → 8 條紅）。 */
  /* v1.0.94（WB-20261210-03）：主圖合一。
     這支是「把 demo 線併回 main」的核心驗收 —— 點個股／指數互切時
     內容要真的換、圖要真的重畫、且全程只能有一張圖（homeKline 高度 0）。
     它量的是幾何與像素，不是「麵包屑有變」——舊版疊圖時麵包屑也是對的。
     ⚠ 原本預設打 5600 且不在本清單，等於從來沒被任何自動化跑過
     （見 PORTS 註解）。改為預設 5177 並納入清單。 */
  'tests/e2e-merged-chart.mjs',
  'tests/e2e-chart-groups.cjs',
  'scripts/verify-subtabs.mjs',
];

/**
 * 開跑前先檢查：清單裡的每個檔案，它預設會連的埠是否真的有人會開。
 *
 * ── 為什麼需要這個檢查 ──────────────────────────────────────
 * 上面 PORTS 的註解已經寫過兩次同一個故事（5310、5600）：測試掛在
 * 清單裡，但沒有任何人負責開它要的埠，於是它**永遠**以
 * ERR_CONNECTION_REFUSED 失敗。失敗訊息長得像「測試壞了」，
 * 於是有人把它從清單註解掉 —— 從此這個功能再也沒有自動化守著。
 *
 * WB-20261210-01 又踩到第三次（`e2e-chart-sub.cjs` 預設 5610）。
 * 前兩次都是「發現後改掉那一個」，沒有留下防止下一個的機制。
 * 這裡補上：清單與 PORTS 不一致時，開跑前就大聲講出來。
 *
 * 只警告不中斷，因為有些檔案（`e2e-stage2-fixes.cjs`）會自己 spawn
 * 伺服器、刻意用別的埠。那些檔案以「有 spawn(process.execPath)」
 * 辨識並跳過 —— 寧可漏報，也不要誤報到讓人開始忽略這個警告。
 */
function auditPorts(files) {
  const selfHosted = (src) => /spawn\(\s*process\.execPath/.test(src);
  /* ⚠ 必須先剝掉註解再掃，否則會把「為什麼從 5610 改成 5177」這種
     說明文字裡的舊埠號當成真的連線目標 —— 那正是我這次踩到的
     假陽性：e2e-chart-sub.cjs 與 e2e-merged-chart.mjs 都已經改成
     5177，但兩支的檔頭都留著舊埠號的解說，於是被誤報。
     一個「會對正確程式碼報錯」的稽核，比沒有稽核更糟：
     它會訓練人忽略警告。 */
  const stripComments = (src) => src
    .replace(/\/\*[\s\S]*?\*\//g, ' ')   // 區塊註解
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1 '); // 行註解（避開 http:// 的 //）
  const problems = [];
  for (const rel of files) {
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs)) continue;
    const raw = fs.readFileSync(abs, 'utf8');
    if (selfHosted(raw)) continue;
    const src = stripComments(raw);
    const found = new Set();
    const re = /(?:127\.0\.0\.1|localhost)[:/'"]*?(\d{4,5})/g;
    let m;
    while ((m = re.exec(src))) found.add(Number(m[1]));
    const pm = src.match(/PORT\s*\|\|\s*(\d{4,5})/);
    if (pm) found.add(Number(pm[1]));
    const bad = [...found].filter((p) => !PORTS.includes(p));
    if (bad.length) problems.push(`${rel} → ${bad.join('、')}`);
  }
  if (problems.length) {
    console.log('\n⚠ 埠號稽核：以下檔案會連到 PORTS 沒有涵蓋的埠，可能永遠紅：');
    problems.forEach((p) => console.log(`   - ${p}`));
    console.log(`   PORTS = ${PORTS.join('、')}`);
    console.log('   若該檔自己 spawn 伺服器可忽略；否則把它的預設埠改成清單內的埠。\n');
  }
  return problems;
}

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
  for (const port of PORTS) {
    if (await isUp(port)) {
      console.log(`  · 埠 ${port} 已有伺服器，沿用`);
      continue;
    }
    console.log(`  · 埠 ${port} 無伺服器，自動啟動`);
    const child = startServer(port);
    started.push(child);
    owned.push(port);
    if (!(await waitUp(port, HEALTH_TIMEOUT_MS))) {
      throw new Error(`埠 ${port} 的伺服器在 ${HEALTH_TIMEOUT_MS / 1000}s 內未就緒`);
    }
  }
  return owned;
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

  /* 開伺服器之前先稽核埠號 —— 順序很重要：稽核要能在
     「跑手自己補了伺服器、測試看起來有救」之前就把矛盾指出來。 */
  auditPorts(files);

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
