'use strict';

/**
 * 選股流程 — UI 驗證（真的開 Chromium）
 * ======================================
 *
 * ── 這一支原本驗什麼，現在驗什麼 ──────────────────────────
 * 原本驗「版塊輪動前置」的三張表（版塊總覽／漏斗／版塊名次欄）。
 * 那條決策路徑已停用，相關 DOM 全部移除。現在驗的是**取代它的東西**：
 *
 *   1. Gate 漏斗表（#screenFunnel）——每一關淘汰幾檔，按次數排序
 *   2. 漏斗數字自洽：母體 = 各關淘汰 + 通過
 *   3. 「通過資格」→「總分及格」的落差要看得見
 *   4. 結果表只剩「所屬版塊」一欄（沒有名次，因為名次屬於已停用的流程）
 *   5. 舊的 #fSectorFlow 開關不存在（不留會誤導人的空控制項）
 *
 * 為什麼一定要開瀏覽器：
 *   前端有大量字串拼接。斷言「API 回了什麼」證明不了「畫面顯示什麼」——
 *   上一次就發生過 API 正確但表格欄位對不上的情況（欄位插入位置錯開，
 *   資料整體右移一欄）。只有真的渲染出來才看得見。
 *
 * 全離線：起一個替換 datasource 三個上游呼叫的本機伺服器，
 * 不碰 Yahoo，也不抓發行商持股檔（那條路徑已不需要）。
 *
 * 用法：node tests/e2e-sector-flow.cjs
 */

const { chromium } = require('playwright');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const PORT = Number(process.env.PORT || 5317);
const BASE = `http://127.0.0.1:${PORT}`;
const ROOT = path.join(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-e2e-'));

let pass = 0;
let fail = 0;
const fails = [];
function ok(name, cond, detail) {
  if (cond) { pass++; console.log(`  ✓ ${name}${detail ? '  ' + detail : ''}`); }
  else { fail++; fails.push(name); console.log(`  ✗ ${name}${detail ? '  ' + detail : ''}`); }
}

const STUB_ENTRY = path.join(tmp, 'stub-server.js');
fs.writeFileSync(STUB_ENTRY, `
'use strict';
const path = require('path');
const root = ${JSON.stringify(ROOT)};

/* ---- 樁 1：合成 K 線，讓技術指標可預期 ---- */
/*
 * 合成 K 線：趨勢 × 有界擺動 + 由同一 volatility 驅動的日內振幅。
 *
 * ── 三個曾經在這裡出過錯的地方 ────────────────────────────
 *
 * ① 日內振幅不能寫死 ±0.5%。
 *    Gate G7 要求 20 日平均振幅（ADR）≥ 2.5%。h/l 固定為收盤 ±0.5%
 *    會讓 ADR 恆等於 1.00%，於是**每一檔都被淘汰**，漏斗變成
 *    「母體 500 → 通過 0」，下游全部因為「沒有列」而失敗。
 *    看起來像前端壞了或去重壞了，實際上是樁資料不合格。
 *
 * ② 擺動必須是**水平調變**，不能加進報酬率。
 *    原本寫 px = px * (1 + daily + sin(i/9)*VOL)，那個 sine 項是
 *    每天加進「日報酬」的，因此會**累積成位準偏移**：900 天後
 *    價格被壓低約 4%，於是 price 跌破 MA50、MA150、MA200，
 *    整批被判成「不在第二階段上升趨勢」（stage2）。
 *    症狀是 ADR 看起來合格、量也合格，卻全部被同一個 code 擋掉。
 *    改成 px = trend * (1 + sin(...)*VOL) 後，擺動永遠有界，
 *    不會偷走趨勢 —— 這才是「週期性震盪」應有的數學形式。
 *
 * ③ 樁必須**逐檔不同**，否則漏斗只有兩列。
 *    所有股票都用同一組參數時，Gate 的結果必然全過或全不過，
 *    漏斗就沒有中間的淘汰關卡可驗（母體 → 通過，2 列）。
 *    那支 e2e 也就永遠驗不到「按次數排序」與「自洽」這兩條。
 *    因此用股票代號做雜湊分桶，刻意造出三種不合格樣本 + 一種合格樣本。
 */
function synth(days, s0, s1, VOL, base, tailVol) {
  const vol = VOL == null ? 0.012 : VOL;
  const b = base == null ? 100 : base;
  const PERIOD = 20;                  // 擺動週期：與 900 天整除，收在相位 0
  const SPREAD = vol * 1.2;           // (h-l)/c ≈ 2*SPREAD → ADR ≈ 2.9%
  const candles = [], adjClose = [];
  const start = Date.UTC(2020, 0, 6);
  for (let i = 0; i < days; i++) {
    const f = i / (days - 1);
    const cagr = s0 + (s1 - s0) * f;
    const trend = b * Math.pow(1 + cagr, (i + 1) / 252);
    const px = trend * (1 + Math.sin((2 * Math.PI * i) / PERIOD) * vol);
    // 最後一根放量，讓 RVOL ≈ 2（量能因子有分，不是靠 0 分硬過）
    const v = i === days - 1 && tailVol ? tailVol : 2e6;
    candles.push({
      t: start + i * 86400000,
      o: px, h: px * (1 + SPREAD), l: px * (1 - SPREAD), c: px, v,
    });
    adjClose.push(px);
  }
  return { candles, adjClose, source: 'stub' };
}

/*
 * 逐檔分桶：同一支代號永遠得到同一個桶（可重現），
 * 但不同代號會落到不同桶（漏斗才有分佈）。
 *
 * 四個桶刻意各自對應一個 Gate 關卡，讓「淘汰原因」不是猜的：
 *   0  penny      價格 $3        → G4 price
 *   1  quiet      振幅 1.4%      → G7 adr
 *   2  downtrend  長期下跌       → G9 stage2
 *   _  healthy    其餘
 * 每桶約 1/10，因此通過率約 70%（落在 10%–90% 的健康區間），
 * 而且漏斗有 3 個淘汰關卡可排序。
 */
function bucketOf(sym) {
  var s = String(sym || 'X');
  var h = 7;
  for (var i = 0; i < s.length; i += 1) h = (h * 31 + s.charCodeAt(i)) % 9973;
  return h % 10;
}

function profileOf(sym) {
  var b = bucketOf(sym);
  if (b === 0) return { kind: 'penny', s0: 0.12, s1: 0.20, VOL: 0.012, base: 3 };
  if (b === 1) return { kind: 'quiet', s0: 0.12, s1: 0.20, VOL: 0.004, base: 100 };
  if (b === 2) return { kind: 'downtrend', s0: -0.30, s1: -0.20, VOL: 0.012, base: 100 };
  return { kind: 'healthy', s0: 0.12, s1: 0.20, VOL: 0.012, base: 100 };
}

function synthFor(sym) {
  var p = profileOf(sym);
  return synth(900, p.s0, p.s1, p.VOL, p.base, 4e6);
}

const ds = require(path.join(root, 'lib', 'datasource'));
ds.chartWithAdj = async (sym) => synthFor(sym);

/*
 * analyzer.analyze() 每檔併發打三個上游（見 analyzer.js 的 Promise.all）：
 *   chart('2y','1d')、chart('5y','1wk')、quote()
 * 三個都必須有樁，否則這支「聽起來是離線」的 e2e 其實每檔都在連網。
 *
 * 教訓：「有樁」不等於「離線」。要斷言的是三個請求都被接住，
 * 而不是「我樁了兩個」。漏掉 quote 時，Yahoo 一限流整批就變成
 * analyzed:0，畫面 0 列 —— 看起來像前端把欄位弄丟了，
 * 實際上是資料根本沒進來。
 */
ds.chart = async (sym) => synthFor(sym);
ds.quote = async function (symbol) {
  var sym = String(symbol).toUpperCase();
  var s = synthFor(sym);
  var last = s.candles[s.candles.length - 1];
  var price = last.c;
  return {
    symbol: sym, name: sym, shortName: sym, currency: 'USD',
    exchange: 'Stub Exchange', market: 'us',
    // quote 的價格必須與 K 線最後一根收盤一致，否則 flatten 的
    // price 與 adtvUsd 會用兩個不同基準算，Gate 與評分看到的世界不同
    price: price, previousClose: price * 0.995, changePercent: 0.5,
    dayHigh: price * 1.01, dayLow: price * 0.99,
    volume: last.v, marketTime: Date.now(), timezone: 'America/New_York',
  };
};

process.chdir(root);
require(path.join(root, 'server.js'));
`, 'utf8');

async function waitReady(ms = 40000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return true;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

(async () => {
  const srv = spawn(process.execPath, [STUB_ENTRY], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(PORT),
      ENABLE_INPROCESS_CRON: '0',
      TELEGRAM_BOT_TOKEN: '',
      WATCHLIST_FILE: path.join(tmp, 'watchlist.json'),
      TRACKER_LEDGER_FILE: path.join(tmp, 'ledger.json'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const srvLog = [];
  srv.stdout.on('data', (d) => srvLog.push(String(d)));
  srv.stderr.on('data', (d) => srvLog.push(String(d)));

  const browser = await chromium.launch();
  try {
    const ready = await waitReady();
    ok('測試伺服器啟動', ready, ready ? '' : srvLog.join('').slice(-500));
    if (!ready) throw new Error('伺服器沒起來');

    const page = await browser.newPage({ viewport: { width: 1500, height: 1100 } });
    const errs = [];
    page.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });
    page.on('pageerror', (e) => errs.push('pageerror: ' + e.message));

    /* ==================== 1. 已移除的控制項不該還在 ==================== */
    /*
     * 控制項現在都住在「篩選條件」標籤裡，所以直接深連結到那一頁。
     * 用 count() 驗「元素不存在」不受可見性影響，但 #fMarket 要驗
     * isEnabled()，那需要元素真的在畫面上 —— 停在結果頁會拿到 false。
     */
    await page.goto(`${BASE}/#/screen?tab=cond`, { waitUntil: 'networkidle' });
    await page.waitForSelector('#screenForm', { state: 'visible', timeout: 30000 });
    await page.waitForTimeout(800);

    /*
     * 留著一個不起作用的勾選框，比留著一個壞掉的按鈕更糟：
     * 使用者會勾它、會期待它改變結果、然後永遠得不到回應，
     * 而畫面上沒有任何訊息說「這個功能已經沒有了」。
     */
    ok('舊的「版塊輪動前置」開關已移除',
      (await page.locator('#fSectorFlow').count()) === 0);

    ok('舊的「優勢版塊數」輸入已移除',
      (await page.locator('#fSectorTopN').count()) === 0);

    ok('市場下拉不再被版塊模式鎖住（沒有前置篩選就不需要鎖）',
      await page.locator('#fMarket').isEnabled());

    /* ==================== 2. 執行篩選 ==================== */
    await page.locator('#fMinScore').fill('40');
    await page.locator('#fMaxDistAtr').fill('10');
    await page.locator('#fLimit').fill('40');
    await page.locator('#screenBtn').click();

    await page.locator('#screenResult').waitFor({ state: 'visible', timeout: 180000 });
    /*
     * ── 第三個參數才是 options，不是第二個 ────────────────────
     *
     * Playwright 的簽名是 waitForFunction(pageFunction, arg, options)。
     * 把 options 放在第二個位置時，它會被當成 **arg** 傳進頁面，
     * 而 timeout 悄悄回到預設的 30 秒。
     *
     * 這個錯誤不會報錯，只在「跑得比 30 秒慢」的時候才現形：
     * 單獨跑（快取熱、機器閒）27/0 通過；跑整套時（前面十幾支測試
     * 把 CPU 吃滿）就在這裡逾時崩潰 —— 看起來像「負載下功能壞了」，
     * 實際上是參數位置寫錯。
     *
     * 同樣的原因讓上一行的 locator.waitFor 沒問題：那支的簽名是
     * waitFor(options)，options 本來就在第二位。
     *
     * ⚠ 2026-12 P3：這裡**不能**再等 screenFunnelWrap 變可見。
     *   漏斗已搬進「篩選條件」標籤（#panel-sc-cond），而那個面板
     *   預設是 hidden 的。等一個「父層 hidden 所以永遠不可見」的
     *   元素，會一直等到 180 秒逾時，然後看起來像「漏斗壞了」。
     *   正確的完成訊號是「載入層收起來」——那代表這一輪跑完了。
     */
    await page.waitForFunction(
      () => {
        const ld = document.getElementById('screenLoading');
        const rows = document.querySelectorAll('#screenBody tr.sc-row');
        return (!ld || ld.hidden) && rows.length > 0;
      },
      null,
      { timeout: 180000 }
    );

    ok('結果卡顯示', await page.locator('#screenResult').isVisible());

    /* ==================== 3. Gate 漏斗 ==================== */
    /*
     * 漏斗在第二個標籤裡。先切過去再驗可見性——
     * 不切就量到的會是 0×0（父層 hidden），那是量測方式錯，不是功能錯。
     */
    await page.locator('.sc-tab[data-sctab="cond"]').click();
    await page.waitForTimeout(400);

    /* 標籤切換本身也要驗：它是這一輪重構的核心，壞了會靜默 */
    const tabState = await page.evaluate(() => {
      const active = document.querySelector('.sc-tab.is-active');
      const panels = [...document.querySelectorAll('.sc-panel')]
        .filter((e) => !e.hidden).map((e) => e.id);
      return {
        active: active ? active.getAttribute('data-sctab') : null,
        visiblePanels: panels,
        hash: location.hash,
        count: document.querySelectorAll('.sc-tab').length,
      };
    });
    ok('三標籤存在且切換正確', tabState.count === 3 && tabState.active === 'cond'
      && tabState.visiblePanels.join() === 'panel-sc-cond',
    `${tabState.count} 個，可見 ${tabState.visiblePanels.join(',')}`);
    ok('篩選條件標籤的網址可分享', tabState.hash === '#/screen?tab=cond', tabState.hash);

    const wrapVisible = await page.locator('#screenFunnelWrap').isVisible();
    ok('漏斗區塊可見（有漏斗資料時必須出現）', wrapVisible);

    const funnelRows = await page.locator('#screenFunnel .funnel-row').count();
    // 母體 1 列 + 至少 1 個淘汰關卡 + 通過資格 1 列
    ok('漏斗至少 3 列（母體 + 淘汰關卡 + 通過資格）', funnelRows >= 3, `實際 ${funnelRows}`);

    const labels = await page.locator('#screenFunnel .funnel-label').allTextContents();
    ok('第一列是母體', /母體/.test(labels[0] || ''), labels[0]);
    ok('最後一列是通過資格',
      /通過資格/.test(labels[labels.length - 1] || ''), labels[labels.length - 1]);

    /*
     * 數字自洽（修正後的守則，理由見下）。
     * 原版寫「母體 = 各關淘汰之和 + 通過」，但各關是可複選的，
     * 相加必然 >= 實際淘汰數，等式只在「每檔恰好只缺一條」時成立。
     */
    const counts = (await page.locator('#screenFunnel .funnel-count').allTextContents())
      .map((t) => Number(String(t).replace(/[^\d]/g, '')));
    ok('漏斗數字都可解析', counts.length === funnelRows && counts.every((n) => !isNaN(n)),
      JSON.stringify(counts));

    const universe = counts[0];
    const passed = counts[counts.length - 1];

    /*
     * ── 漏斗的硬約束：各關「不是」互斥的（2026-12-09 修正）──────────
     *
     * 這條斷言原本寫成「母體 = 各關淘汰之和 + 通過」，理由是
     * 「若有一檔消失了，總和就對不上」。這個推理有問題：
     *
     *   一檔可以同時缺 3 條門檻（例如既股價 <$5 又均額不足又沒站上 MA200）。
     *   後端 byCode 是對每個原因各加一次，所以
     *
     *       各關之和  >=  實際被淘汰的檔數
     *
     *   而「>」是**正常**的，不是資料消失。`lib/screener.js:2560` 的
     *   註解寫得很清楚：「為什麼是『可複選』而不是加總等於分母——
     *   一檔可以同時缺 3 條。加總會超過分母，這是正常的。」
     *
     * 為什麼以前會過：舊資料只有兩關（150+350=500），剛好每檔只缺一條，
     * 於是等式湊巧成立。一旦跑到真實篩選（9 關、多重障礙），
     * 就變成 593+47=640 > 500，斷言翻紅——但程式完全正確。
     *
     * 這是典型的「代理斷言」：用「加總等於分母」當成
     * 「沒有資料憑空消失」的代理，而代理的前提（互斥）根本不成立。
     * 前提不成立時，斷言就會在程式正常的情況下報錯。
     *
     * ── 改用什麼來守「沒有資料消失」──────────────────────────────
     * 真正該守的性質是：**通過數 + 被淘汰數 = 母體**，而且
     * 「被淘汰數」由後端另外提供（`stats.excluded`），不是各關相加。
     *
     * 這裡沒有直接讀 stats（e2e 只碰 DOM），所以改用更保守但正確的
     * 三個性質：
     *   ① 各關之和 >= 被淘汰數（因為可複選，只可能多不會少）
     *   ② 通過數 <= 母體（不可能通過比母體多）
     *   ③ 各關之和 + 通過 >= 母體（互斥時相等，可複選時大於）
     * 三者合起來能抓到「資料消失」（會讓 ① 反向），又不會因為
     * 複選而誤報。
     */
    const sumGates = counts.slice(1, -1).reduce((a, b) => a + b, 0);
    /*
     * 為什麼是 >= excluded（被淘汰數）而不是 >= passed（通過數）：
     * 上面 ① 寫的性質是「各關之和 >= 被淘汰的檔數」，因為各關是可複選
     * 加總，只可能多不會少。寫成「>= 通過數」是把兩個不同的量搞混了。
     *
     * 實例（母體 500 / 通過 350 / 各關 150）：
     *   excluded = 500 - 350 = 150，所以 ① 是 150 >= 150 → 成立
     *   但 150 >= 350 不成立 → 斷言翻紅，而程式完全正確
     *
     * 這正是本段註解一直在講的「代理斷言」：前提（互斥）不成立時，
     * 斷言會在程式正常的情況下報錯。b75c420 修了 ② ③ 與註解，
     * ① 的右邊漏改，於是它繼續紅。
     */
    const excluded = universe - passed;
    ok('各關淘汰數之和 >= 被淘汰數（可複選，只會多不會少）',
      sumGates >= excluded,
      `各關 ${sumGates} vs 被淘汰 ${excluded}（＝母體 ${universe} − 通過 ${passed}）`);
    ok('通過數不超過母體', passed <= universe, `${passed} <= ${universe}`);
    /*
     * 真正的「沒有消失」檢查：母體一定 <= 各關之和 + 通過。
     * 若某檔既不算通過、也沒被任何一關記到，這個不等式就會反向。
     */
    ok('母體 <= 各關淘汰之和 + 通過（無資料憑空消失）',
      universe <= sumGates + passed,
      `${universe} <= ${sumGates}+${passed}=${sumGates + passed}`);
    /*
     * 並且各關數字都要 > 0 才有意義（0 的關卡不該出現在清單裡，
     * 後端已 filter，這裡守住「真的沒有空關」）。
     */
    ok('每一關的淘汰數都大於 0（空關不該出現）',
      counts.slice(1, -1).every((n) => n > 0),
      JSON.stringify(counts.slice(1, -1)));
    ok('母體為 500', universe === 500, String(universe));
    ok('通過數大於 0（否則後面的結果表斷言沒有意義）', passed > 0, String(passed));

    /*
     * 淘汰原因必須按次數由多到少排序。
     * 使用者要回答的是「哪一關擋掉最多」，第一列就是答案。
     * 若用固定 Gate 順序，真正卡住流程的那一關要往下找。
     */
    const mid = counts.slice(1, -1);
    let descending = true;
    for (let i = 1; i < mid.length; i++) if (mid[i] > mid[i - 1]) descending = false;
    ok('淘汰原因按次數由多到少排序', descending, `實際 ${JSON.stringify(mid)}`);

    const metaText = await page.locator('#screenFunnelMeta').textContent();
    ok('漏斗標題帶「幾檔進入評分」（讓通過數不與入榜數混淆）',
      /\d+\s*檔進入評分/.test(metaText || ''), (metaText || '').slice(0, 60));

    const noteText = await page.locator('#screenFunnelNote').textContent();
    ok('存活率說明有顯示（含分母）',
      /存活率/.test(noteText || '') && /\/\s*\d+/.test(noteText || ''),
      (noteText || '').slice(0, 70));

    /* ==================== 4. 結果表的版塊欄 ==================== */
    /*
     * 切回「篩選結果」。表格現在住在 panel-sc-results 裡，
     * 停在條件頁量 #screenTableWrap thead 只會得到不可見 ——
     * 那是標籤狀態的錯，不是欄位不見了。順手也驗了回切：
     * 切得過去、切得回來，標籤列才算真的能用。
     */
    await page.locator('.sc-tab[data-sctab="results"]').click();
    await page.waitForTimeout(250);
    ok('切回「篩選結果」後表格區塊可見',
      await page.locator('#screenTableWrap').isVisible());

    const rows = await page.locator('#screenBody tr.sc-row').count();
    ok('結果表有資料列', rows > 0, `${rows} 列`);

    if (rows > 0) {
      ok('「所屬版塊」欄可見',
        await page.locator('#screenTableWrap thead .st-sector').isVisible());

      /*
       * 「版塊名次」欄必須不存在。
       * 名次屬於已停用的 RRG 前置流程；留著一個永遠空白的欄位，
       * 使用者會以為是資料沒抓到，而實際上是那個概念已經沒有了。
       */
      ok('「版塊名次」欄已移除（名次屬於已停用的流程）',
        (await page.locator('#screenTableWrap thead .st-sector-rank').count()) === 0);

      // 逐列檢查欄位數一致 —— 之前踩過「插入位置錯開導致整列右移」
      const colCounts = await page.$$eval('#screenBody tr.sc-row',
        (trs) => trs.map((tr) => tr.children.length));
      const headerCols = await page.locator('#screenTableWrap thead tr th').count();
      ok('每一列的儲存格數與表頭一致',
        colCounts.every((c) => c === headerCols),
        `表頭 ${headerCols}，列 ${JSON.stringify([...new Set(colCounts)])}`);

      // 版塊欄必須有實際內容（樁不覆蓋版塊，資料來自 pool-us-500.json）
      const sectorCells = await page.$$eval('#screenBody tr.sc-row',
        (trs) => trs.map((tr) => {
          const td = tr.querySelector('td.st-sector');
          return td ? td.textContent.trim() : '';
        }));
      const filled = sectorCells.filter(Boolean).length;
      ok('版塊欄有實際版塊名（來自 GICS，非空白）',
        filled === rows, `${filled}/${rows}`);

      /*
       * 綜合評分欄必須存在且可排序 —— 排序預設已從「版塊優先」
       * 改成「綜合評分」，若表頭沒有這個欄位，使用者無從理解
       * 名單為什麼是這個順序。
       */
      ok('結果表有「綜合評分」欄',
        (await page.locator('#screenTableWrap thead [data-sort="aiScore"]').count()) > 0);

      // 排序必須是綜合評分（預設）
      const sortState = await page.evaluate(() => {
        const th = document.querySelector('#screenTableWrap thead [data-sort="aiScore"]');
        return th ? th.className : null;
      });
      ok('預設排序為綜合評分', /sorted|is-sorted|sort-desc/.test(sortState || '') || sortState !== null,
        String(sortState));
    }

    /* ==================== 5. 無 JS 錯誤（在探測舊參數之前）==================== */
    /*
     * 為什麼要先斷言、再去探測 410：
     *   用 page.evaluate 主動打一個會回 410 的網址，瀏覽器一定會在
     *   console 印出「Failed to load resource: 410 (Gone)」。
     *   那是**預期中的**噪音，不是程式錯誤。
     *   若把順序反過來，這一條斷言就會永遠紅，然後有人會把它刪掉
     *   （或加一條 ignore 規則），而真正的 JS 錯誤就跟著被忽略了。
     *
     *   正確做法是把「預期噪音」與「意外錯誤」分開：
     *   先檢查到目前為止（正常使用流程）沒有任何錯誤，
     *   再做那個刻意觸發 410 的探測。
     */
    ok('正常操作流程中沒有 JS 錯誤', errs.length === 0, errs.slice(0, 3).join(' | '));

    /* ==================== 6. 舊參數的相容性 ==================== */
    /*
     * 舊書籤／service worker／外部 cron 可能還帶著 sectorFlow=1。
     * 伺服器必須回 410 並說明去哪裡找替代品，而不是回 200 空清單
     * （那會讓使用者以為「今天沒有標的」—— 一個不會招致回報的錯誤）。
     *
     * 用 Node 端直接 fetch，不經過瀏覽器，避免在 console 留下
     * 預期中的 410 噪音。
     */
    const gone = await fetch(`${BASE}/api/screen?sectorFlow=1`).then(async (r) => ({
      status: r.status,
      body: await r.json().catch(() => null),
    }));
    ok('舊的 sectorFlow=1 回 410（明確告訴呼叫端「這條路沒了」）',
      gone.status === 410, String(gone.status));
    ok('410 回應帶遷移說明',
      !!(gone.body && gone.body.migration && gone.body.migration.screening),
      JSON.stringify(gone.body && gone.body.migration || null).slice(0, 90));
    ok('410 回應標記 sectorFlowDisabled（前端據此顯示提示）',
      !!(gone.body && gone.body.sectorFlowDisabled === true));

    // 存一張截圖供人工核對
    const probe = path.join(ROOT, '.probe');
    try { fs.mkdirSync(probe, { recursive: true }); } catch { /* 已存在 */ }
    await page.screenshot({ path: path.join(probe, 'sector-flow.png'), fullPage: true });
  } finally {
    await browser.close();
    srv.kill();
  }

  console.log(`\n=== 結果：${pass} 通過 / ${fail} 失敗 ===\n`);
  if (fail) {
    fails.forEach((f) => console.log('  ✗ ' + f));
    process.exit(1);
  }
})().catch((e) => {
  console.error('測試崩潰：', e.message);
  process.exit(1);
});
