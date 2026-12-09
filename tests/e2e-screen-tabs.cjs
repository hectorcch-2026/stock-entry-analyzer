/**
 * Q4 篩選頁 — 三標籤結構（候選結果／環境與漏斗／推介追蹤）與舊路由搬遷回歸測試
 * ================================================================
 *
 * ── 這支測試在防什麼 ────────────────────────────────────────
 *
 * P3 把「篩選結果」「跳空突破候選（原 #/vcp 整頁）」「篩選條件
 * （市場環境／溫度計／資格漏斗）」收進同一頁的三個標籤，並把舊的
 * #/vcp 路由導向 #/screen?tab=vcp。
 *
 * 這一輪所有東西都是「搬家」，不是「新增」，所以畫面乍看之下
 * 怎麼看都正常。真正會無聲壞掉的是下面這幾種：
 *
 *   ① 搬家變成消失。VCP 的 6 張卡少一張、漏斗少一關，畫面依然
 *      乾淨、console 依然無錯。只有數卡片數抓得到。
 *   ② 標籤切了但內容沒跟著切（兩塊同時顯示、或切到空白），
 *      而 hash 沒變 → 使用者分享出去的連結帶錯分頁。
 *   ③ 舊書籤／通知信裡的 #/vcp 失效。這種錯誤只有「從舊連結進來」
 *      才看得到，日常點導覽永遠不會遇到。
 *   ④ dispatch 去重把「只換 tab」當成同一個路由，切標籤變成空操作。
 *   ⑤ 在非結果標籤按下「開始篩選」，結果畫在看不到的面板裡 ——
 *      看起來像「按了沒反應」。
 *   ⑥ 選擇器鉤子撞名：.sub-tab 被鎖在 4 個、.home-tab 鎖在主頁，
 *      若沿用會讓別的測試連帶失敗（或互相掩護）。
 *
 * ── 為什麼不驗「畫面漂亮」 ──────────────────────────────────
 * 版面好不好看由截圖人工看；這裡只鎖契約：數量、可見性、hash、
 * 幾何非零。這四類都能用斷言釘死，而且壞掉時訊息指得出原因。
 *
 * 用法：
 *   BASE_URL=http://127.0.0.1:5199 node tests/e2e-screen-tabs.cjs
 */
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://127.0.0.1:5199';

let pass = 0;
let fail = 0;
const failures = [];
function ok(cond, name, detail) {
  if (cond) { pass++; console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; failures.push(name + (detail ? ` — ${detail}` : '')); console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`); }
}

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errs.push('console: ' + m.text()); });

  try {
    /* ════════════ A. 三標籤存在，且鉤子不與其他頁共用 ════════════ */
    console.log('\nA. 標籤結構');
    await page.goto(BASE + '/#/screen', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#screenForm', { state: 'attached', timeout: 60000 });
    await page.waitForTimeout(800);

    const tabs = await page.evaluate(() => {
      const list = [...document.querySelectorAll('.sc-tab')];
      return {
        count: list.length,
        keys: list.map((b) => b.getAttribute('data-sctab')),
        labels: list.map((b) => (b.querySelector('.sc-tab-t') || {}).textContent || ''),
        panels: [...document.querySelectorAll('.sc-panel')].map((p) => p.id),
        activePanel: [...document.querySelectorAll('.sc-panel')]
          .filter((p) => !p.hidden).map((p) => p.id),
        activeTab: (document.querySelector('.sc-tab.is-active') || {}).getAttribute
          ? document.querySelector('.sc-tab.is-active').getAttribute('data-sctab') : null,
        /* 另外兩套分頁鉤子的數量：撞名就會在這裡現形 */
        subTabs: document.querySelectorAll('.sub-tab').length,
        homeTabs: document.querySelectorAll('.home-tab').length,
        inNav: document.querySelectorAll('#mainNav [data-route="vcp"]').length,
      };
    });
    ok(tabs.count === 3, '篩選頁有三個標籤', `${tabs.count} 個`);
    ok(tabs.keys.join() === 'results,cond,tracker', '標籤鍵與順序正確（Q4）', tabs.keys.join(','));
    ok(tabs.labels.join('/') === '候選結果/環境與漏斗/推介追蹤',
      '標籤文字正確（規格 Q4）', tabs.labels.join('/'));
    ok(tabs.panels.length === 3 && tabs.panels.every((p) => /^panel-sc-/.test(p)),
      '三個面板都存在', tabs.panels.join(','));
    ok(tabs.activeTab === 'results' && tabs.activePanel.join() === 'panel-sc-results',
      '預設停在「候選結果」，且只顯示一個面板', `${tabs.activeTab} / ${tabs.activePanel.join(',')}`);
    /*
     * 鉤子不得共用。視覺樣式可以複製，選擇器不能——
     * .sub-tab 被 verify-subtabs 鎖在 4 個，.home-tab 被 e2e-home
     * 鎖在主頁；篩選頁若也用同一組 class，兩個測試會互相掩護。
     */
    ok(tabs.subTabs === 4 && tabs.homeTabs === 3,
      '三套分頁鉤子互不干擾', `sub=${tabs.subTabs} home=${tabs.homeTabs}`);
    ok(tabs.inNav === 0, '導覽列不再有「跳空突破池」', `${tabs.inNav} 個`);

    /*
     * Q4：跳空突破候選不再是標籤，改成候選結果底部的摺疊區。
     * 這條斷言守的是「摺疊 ≠ 刪除」：區塊必須存在、預設收起、
     * 而且卡片數量與摺疊前一致（見 F 段）。
     * 為什麼要驗「預設收起」：若預設展開，一進站就會自動掃 500 檔，
     * 使用者得等 1–2 分鐘才看得到今日名單——那正是 Q4 要修的問題。
     */
    const fold = await page.evaluate(() => {
      const f = document.getElementById('scVcpFold');
      return {
        exists: !!f,
        open: f ? f.open : null,
        inResults: f ? document.getElementById('panel-sc-results').contains(f) : false,
        hasBody: !!(f && f.querySelector('#panel-sc-vcp')),
      };
    });
    ok(fold.exists, '候選池摺疊區 #scVcpFold 存在');
    ok(fold.open === false, '摺疊區預設收起（不自動掃 500 檔）', `open=${fold.open}`);
    ok(fold.inResults, '摺疊區在「候選結果」面板內');
    ok(fold.hasBody, '摺疊區內仍有 #panel-sc-vcp 容器（舊測試鉤子沒斷）');

    /* ════════════ B. 標籤列在首屏，表單收在「篩選條件」裡（規格 §5.1）════════════ */
    console.log('\nB. 版面位置');
    const layout = await page.evaluate(() => {
      const bar = document.querySelector('.sc-tabs');
      const vs = document.getElementById('viewScreen');
      const form = document.querySelector('.screen-form-card');
      const cond = document.getElementById('panel-sc-cond');
      const R = (e) => { const r = e.getBoundingClientRect(); return { top: Math.round(r.top), h: Math.round(r.height) }; };
      return {
        barTop: bar ? R(bar).top : -1,
        vsTop: vs ? R(vs).top : -1,
        barIsFirst: vs ? vs.firstElementChild === bar : false,
        formInCond: cond && form ? cond.contains(form) : false,
        formH: form ? Math.round(form.getBoundingClientRect().height) : 0,
        vh: window.innerHeight,
      };
    });
    /*
     * 規格 §5.1 的示意圖畫的是標籤列在中欄最頂端。
     * 這條斷言是為了擋住「表單又長回標籤列上方」——
     * 表單卡實測 876px，一旦壓在標籤列上面，1440×900 的視窗裡
     * 使用者開頁就完全看不到有三個標籤，整個重構等於白做。
     * 而且那種退化在截圖上「看起來很正常」，只有量 y 座標抓得到。
     */
    ok(layout.barIsFirst, '標籤列是 viewScreen 的第一個元素', `first=${layout.barIsFirst}`);
    ok(layout.barTop < layout.vh, '標籤列在首屏內可見',
      `bar@${layout.barTop} < 視窗高 ${layout.vh}`);
    ok(layout.formInCond, '篩選表單收在「環境與漏斗」標籤內', `inside=${layout.formInCond}`);

    /*
     * 表單高度要在「切到條件頁之後」量。
     * 預設停在結果頁，cond 面板是 hidden，此刻量到的 0px 是標籤狀態的
     * 正確結果，不是表單塌掉 —— 先切再量，否則這條斷言會永遠紅。
     */
    await page.click('.sc-tab[data-sctab="cond"]');
    await page.waitForTimeout(400);
    const formH = await page.evaluate(() => {
      const f = document.querySelector('.screen-form-card');
      const r = f.getBoundingClientRect();
      return { h: Math.round(r.height), w: Math.round(r.width) };
    });
    ok(formH.h > 200, '切到條件頁後表單有實際高度', `${formH.h}px`);
    ok(formH.w > 0, '表單有實際寬度（不是被壓成 0）', `${formH.w}px`);
    await page.click('.sc-tab[data-sctab="results"]');
    await page.waitForTimeout(250);

    /* ════════════ C. 切標籤：面板、hash、aria 全部同步 ════════════ */
    console.log('\nC. 標籤切換');
    for (const [key, hash] of [['cond', '#/screen?tab=cond'], ['tracker', '#/screen?tab=tracker'], ['results', '#/screen']]) {
      await page.click(`.sc-tab[data-sctab="${key}"]`);
      await page.waitForTimeout(320);
      const s = await page.evaluate(() => {
        const act = document.querySelector('.sc-tab.is-active');
        return {
          active: act ? act.getAttribute('data-sctab') : null,
          selected: act ? act.getAttribute('aria-selected') : null,
          visible: [...document.querySelectorAll('.sc-panel')]
            .filter((p) => !p.hidden).map((p) => p.id),
          hash: location.hash,
          /* numerator：非 active 的標籤必須是 tabindex=-1（鍵盤只停一個） */
          focusable: [...document.querySelectorAll('.sc-tab')]
            .filter((b) => b.tabIndex === 0).length,
        };
      });
      ok(s.active === key && s.selected === 'true',
        `切到「${key}」後 aria 同步`, `${s.active}/${s.selected}`);
      ok(s.visible.length === 1 && s.visible[0] === 'panel-sc-' + key,
        `切到「${key}」後只顯示對應面板`, s.visible.join(','));
      ok(s.hash === hash, `「${key}」的網址可分享`, s.hash);
      ok(s.focusable === 1, `「${key}」只有一個標籤可被 Tab 停留`, `${s.focusable} 個`);
    }

    /* ════════════ D. 深連結：直接開 ?tab=cond 要落在條件頁 ════════════ */
    console.log('\nD. 深連結');
    await page.goto(BASE + '/#/screen?tab=cond', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#screenForm', { state: 'attached', timeout: 60000 });
    await page.waitForTimeout(900);
    const deep = await page.evaluate(() => ({
      hash: location.hash,
      active: (document.querySelector('.sc-tab.is-active') || {}).getAttribute
        ? document.querySelector('.sc-tab.is-active').getAttribute('data-sctab') : null,
      visible: [...document.querySelectorAll('.sc-panel')].filter((p) => !p.hidden).map((p) => p.id),
    }));
    ok(deep.active === 'cond' && deep.visible.join() === 'panel-sc-cond',
      '直接開 ?tab=cond 會落在「環境與漏斗」', `${deep.active} / ${deep.visible.join(',')}`);
    ok(deep.hash === '#/screen?tab=cond', '深連結的 hash 不被改寫', deep.hash);

    /* ════════════ E. 舊路由 #/vcp 導向新位置 ════════════ */
    console.log('\nE. 舊路由搬遷');
    await page.goto(BASE + '/#/vcp', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#screenForm', { state: 'attached', timeout: 60000 });
    await page.waitForTimeout(1600);
    const legacy = await page.evaluate(() => ({
      hash: location.hash,
      active: (document.querySelector('.sc-tab.is-active') || {}).getAttribute
        ? document.querySelector('.sc-tab.is-active').getAttribute('data-sctab') : null,
      viewShown: !document.getElementById('viewScreen').hidden,
      foldOpen: (document.getElementById('scVcpFold') || {}).open,
      navActive: (document.querySelector('#mainNav .nav-item.active') || {}).getAttribute
        ? document.querySelector('#mainNav .nav-item.active').getAttribute('data-route') : null,
    }));
    /*
     * 舊書籤、通知信、外部 cron 都還帶著 #/vcp。導覽項目雖然移除了，
     * 但這條連結**不能**掉到空白頁——那是最不會有人回報的錯誤
     * （使用者以為功能被刪了）。
     *
     * Q4 之後 #/vcp 的落點變了：它不再對應一個標籤，而是
     * 「候選結果 + 展開候選池」。所以驗的是 active === 'results'
     * 且摺疊區已展開——使用者看到的仍然是同一份候選清單。
     */
    ok(legacy.hash === '#/screen?tab=vcp', '舊的 #/vcp 導向 #/screen?tab=vcp', legacy.hash);
    ok(legacy.active === 'results' && legacy.viewShown,
      '導向後停在「候選結果」且頁面顯示', `${legacy.active} / shown=${legacy.viewShown}`);
    ok(legacy.foldOpen === true, '舊連結自動展開候選池（不必使用者自己找）', `open=${legacy.foldOpen}`);
    ok(legacy.navActive === 'screen', '左側導覽高亮在「篩選」', String(legacy.navActive));

    /* ════════════ E2. 舊路由 #/tracker 導向第三個標籤 ════════════ */
    console.log('\nE2. 舊路由 #/tracker');
    await page.goto(BASE + '/#/tracker', { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2200);
    const legacyTrk = await page.evaluate(() => ({
      hash: location.hash,
      active: (document.querySelector('.sc-tab.is-active') || {}).getAttribute
        ? document.querySelector('.sc-tab.is-active').getAttribute('data-sctab') : null,
      visible: [...document.querySelectorAll('.sc-panel')].filter((p) => !p.hidden).map((p) => p.id),
      trackerH: Math.round((document.getElementById('trackerRoot') || { getBoundingClientRect: () => ({ height: 0 }) }).getBoundingClientRect().height),
      navActive: (document.querySelector('#mainNav .nav-item.active') || {}).getAttribute
        ? document.querySelector('#mainNav .nav-item.active').getAttribute('data-route') : null,
    }));
    /*
     * 通知信與書籤同樣帶著 #/tracker。Q4 把它從獨立容器收成第三個標籤，
     * 轉址若漏了，那些連結會落到 parseHash 的預設分支（看盤工作台），
     * 使用者會以為推介帳本被刪掉。
     */
    ok(legacyTrk.hash === '#/screen?tab=tracker', '舊的 #/tracker 導向 #/screen?tab=tracker', legacyTrk.hash);
    ok(legacyTrk.active === 'tracker', '導向後停在「推介追蹤」標籤', String(legacyTrk.active));
    ok(legacyTrk.visible.join() === 'panel-sc-tracker', '只顯示推介追蹤面板', legacyTrk.visible.join(','));
    ok(legacyTrk.trackerH > 200, '推介帳本有實際版面（不是空白）', `${legacyTrk.trackerH}px`);
    ok(legacyTrk.navActive === 'screen', '左側導覽仍高亮在「篩選」', String(legacyTrk.navActive));

    /* ════════════ F. 內容一個都沒少 ════════════ */
    console.log('\nF. 內容保留（搬家不是刪除）');
    /* 回到 #/vcp 讓摺疊區處於展開狀態再量——收起時高度必然是 0，
       量到的 0 不代表內容不見。 */
    await page.goto(BASE + '/#/vcp', { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(1600);
    const vcp = await page.evaluate(() => {
      const p = document.getElementById('panel-sc-vcp');
      const cards = p ? p.querySelectorAll('.card') : [];
      const txt = p ? p.textContent : '';
      return {
        cards: cards.length,
        h2: p ? p.querySelectorAll('h2').length : 0,
        height: p ? Math.round(p.getBoundingClientRect().height) : 0,
        hasFourGates: /硬門檻|四條|4 條/.test(txt),
        hasNotBuySignal: /不是買進訊號/.test(txt),
        hasWeightZero: /0\s*%/.test(txt),
      };
    });
    /*
     * 6 張卡是這一輪的硬約束（規格 §0「現有分析模型一個都不能刪」）。
     * 少一張時畫面完全正常——只是少了一段，沒人會發現。
     */
    ok(vcp.cards >= 6, 'VCP 候選的 6 張卡全在', `${vcp.cards} 張`);
    ok(vcp.h2 >= 5, 'VCP 的五個 h2 區塊都在', `${vcp.h2} 個`);
    ok(vcp.height > 200, 'VCP 面板有實際版面（不是塌成 0）', `${vcp.height}px`);
    ok(vcp.hasFourGates, '四條硬門檻的說明還在');
    ok(vcp.hasNotBuySignal, '「不是買進訊號」的警語還在');
    ok(vcp.hasWeightZero, '權重 0% 的說明還在');

    /* ════════════ G. 在條件頁按「開始篩選」要切回結果（靜音失效）════════════ */
    console.log('\nG. 靜音失效：在條件標籤上執行篩選');
    await page.click('.sc-tab[data-sctab="cond"]');
    await page.waitForTimeout(400);
    /* 表單現在住在這個面板裡，所以按鈕在這裡才可見 */
    ok(await page.locator('#screenBtn').isVisible(), '條件頁的「開始篩選」按鈕可見');
    await page.fill('#fMinScore', '55');
    await page.click('#screenBtn');
    /*
     * 這裡只驗「有沒有切回結果」。不驗資料本身——那是
     * e2e-sector-flow / e2e-v14-ui 的職責。
     * 但下面這條「有沒有切回」正是 P3 最容易漏的：
     * 結果畫在 hidden 面板裡，使用者會說「按了沒反應」。
     */
    const during = await page.evaluate(() => ({
      active: (document.querySelector('.sc-tab.is-active') || {}).getAttribute
        ? document.querySelector('.sc-tab.is-active').getAttribute('data-sctab') : null,
      hash: location.hash,
    }));
    ok(during.active === 'results', '按下篩選後自動切回「候選結果」', String(during.active));
    ok(during.hash === '#/screen', '切回後 hash 也回到 #/screen', during.hash);

    /* ════════════ H. 幾何：不溢出、標籤可點 ════════════ */
    console.log('\nH. 版面');
    for (const w of [1440, 390, 375]) {
      await page.setViewportSize({ width: w, height: 900 });
      await page.waitForTimeout(400);
      const g = await page.evaluate(() => {
        const btns = [...document.querySelectorAll('.sc-tab')].map((b) => {
          const r = b.getBoundingClientRect();
          return { w: Math.round(r.width), h: Math.round(r.height), l: Math.round(r.left) };
        });
        return {
          overflow: document.documentElement.scrollWidth - window.innerWidth,
          btns,
          barOverflow: (() => {
            const bar = document.querySelector('.sc-tabs');
            return bar ? bar.scrollWidth - bar.clientWidth : 0;
          })(),
        };
      });
      ok(g.overflow <= 1, `${w}px 無水平溢出`, `overflow=${g.overflow}`);
      ok(g.btns.every((b) => b.w > 0 && b.h >= 36),
        `${w}px 三個標籤都可點（寬>0、高≥36）`, JSON.stringify(g.btns));
      /* 標籤不得互相重疊：左緣必須嚴格遞增 */
      ok(g.btns[0].l < g.btns[1].l && g.btns[1].l < g.btns[2].l,
        `${w}px 標籤不重疊`, g.btns.map((b) => b.l).join('<'));
    }

    /* ════════════ I. Console ════════════ */
    console.log('\nI. Console');
    const real = errs.filter((e) => !/favicon|Failed to load resource.*(410|404)/i.test(e));
    ok(real.length === 0, '沒有 JS 例外', real.slice(0, 3).join(' | '));

  } finally {
    await browser.close();
  }

  console.log(`\n=== 結果：${pass} 通過，${fail} 失敗 ===\n`);
  if (fail) {
    failures.forEach((f) => console.log('  ✗ ' + f));
    process.exit(1);
  }
})().catch((e) => {
  console.error('測試崩潰：', e.message);
  process.exit(1);
});
