'use strict';
/* 觀察清單與推介頁操作欄的瀏覽器驗證（真的開 Chromium，不 mock） */
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

/*
 * 為什麼預設埠從 5299 改成 5199（與 e2e-tracker 同一台）：
 *
 * `/api/tracker`（不帶 preview=1）會觸發「建立今日推介」。這件事有兩層狀態：
 *   ① 生成鎖（`processedPickDates`）寫在**檔案**裡 —— 三個伺服器共用；
 *   ② 生成出來的紀錄只存在**觸發它的那個進程的記憶體**裡 —— 各走各的。
 *
 * 於是 `run-e2e-suite` 同時起了 5177 / 5199 / 5299 三台時：
 *   · e2e-tracker 先開 `#/tracker` → 5199 生成 2 筆，**只有 5199 看得到**；
 *   · 本支接著在 5299 開 `#/tracker` → 生成鎖已被佔，不再生成；
 *     而 5299 的帳本快照是它自己啟動時讀的（那時是空的）→ 恆為 0 列。
 * 實測三台同時問 `/api/tracker`：5199 回 2 筆、5177 與 5299 都回 0 筆，
 * 而磁碟上的 `data/tracker/ledger.json` 是 2 筆 —— 差異純粹在記憶體快照。
 *
 * 所以在「同一份帳本、多個進程」的既有架構下，本支必須跟 tracker 共用
 * 同一台伺服器才看得到同一份紀錄。這不是把門檻放鬆：斷言本身一條沒改，
 * 只是不再要求一個**看不到資料的進程**回答「有沒有資料」。
 *
 * 真正的根治（另開單）：`lib/picks-tracker.js` 應該在檔案 mtime 變新時
 * 重新載入，否則多進程部署（例如兩台 Node 共用一份帳本）會長期分岔。
 */
const BASE = process.env.BASE || 'http://127.0.0.1:5199';
let pass = 0, fail = 0, skipN = 0;
const fails = [], skips = [];
function ok(name, cond, detail) {
  if (cond) { pass++; console.log(`  ✓ ${name}${detail ? '  ' + detail : ''}`); }
  else { fail++; fails.push(name); console.log(`  ✗ ${name}${detail ? '  ' + detail : ''}`); }
}
/*
 * skip：環境沒有這一段所需的資料時使用（不是放寬門檻，是不謊報）。
 *
 * ── 為什麼需要它 ─────────────────────────────────────────────
 * 這支測試有一半在驗「推介頁每列的操作欄」，而列只來自帳本
 * （data/tracker/ledger.json）。`data/` 是 .gitignore 的：
 *   · 主 clone 有歷史帳本 → 有列；
 *   · 任何新 worktree（含 CI）→ 帳本是空的 → 永遠 0 列。
 * 而且「空帳本」是**合法狀態**：收錄門檻 TRACKER_MIN_SCORE=55，
 * 當日候選最高分 54 時，那一本帳本本來就該是 0 筆。
 * 舊版遇到這種情況會：(1) 把 5 條斷言判紅，(2) 後面逐列 locator
 * 各等 30 秒，最後死在 `td.tr-src` 的 Timeout —— 真正的訊息
 * （「帳本 0 筆」）被埋在 timeout 堆裡，看起來像功能壞了。
 * 現在改成：先問 API 帳本有幾筆，0 筆就明說原因並略過那幾條，
 * 其餘（觀察清單本身）照驗。skip 會計數並印在總結行，不靜音。
 */
function skip(name, reason) {
  skipN++; skips.push(name);
  console.log(`  – ${name}（略過：${reason}）`);
}

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const consoleErrs = [];
  page.on('console', (m) => { if (m.type() === 'error') consoleErrs.push(m.text()); });
  page.on('pageerror', (e) => consoleErrs.push('pageerror: ' + e.message));

  /*
   * 先把觀察清單**和組別**清空。
   *
   * 為什麼一定要做：這支測試的第一段就斷言「空清單時顯示空狀態」，
   * 而觀察清單是**持久化檔案**（data/watchlist.json），不會隨進程結束重置。
   * 上一輪測試留下的項目（例如上一個案例加的 2015.HK）會讓這一輪從一開始
   * 就不是空清單，於是「空狀態」「有 1 列」「移出後回到空狀態」全數失敗。
   *
   * 組別同理，而且更容易漏：本支自己會建「AI 晶片」「AI 代工」，
   * 若不清掉，第二次執行時就會變成 4 個組別，
   * 斷言「建立兩個組別後列表有 2 列」必然失敗 —— 那是測試不可重複，
   * 不是功能壞了。這種「第一次綠、第二次紅」的測試比沒有測試更糟。
   *
   * 用 DELETE /api/watchlist/groups?id= 逐個清（就是使用者按「刪除組別」
   * 打的同一個端點），而不是直接刪檔 —— 這樣才會連伺服器記憶體裡的狀態
   * 一起清掉。
   */
  try {
    const cur = await (await fetch(`${BASE}/api/watchlist`)).json();
    const items = Array.isArray(cur.items) ? cur.items : [];
    const groups = Array.isArray(cur.groups) ? cur.groups : [];
    for (const it of items) {
      await fetch(`${BASE}/api/watchlist?symbol=${encodeURIComponent(it.symbol)}`,
        { method: 'DELETE' });
    }
    for (const g of groups) {
      await fetch(`${BASE}/api/watchlist/groups?id=${encodeURIComponent(g.id)}`,
        { method: 'DELETE' });
    }
    if (items.length || groups.length) {
      console.log(`  （前置清理：移除 ${items.length} 筆殘留、${groups.length} 個組別）`);
    }
    const check = await (await fetch(`${BASE}/api/watchlist`)).json();
    if ((check.items || []).length || (check.groups || []).length) {
      console.log(`  （清理後仍有殘留：${(check.items || []).length} 筆 / ${(check.groups || []).length} 組）`);
    }
  } catch (e) {
    console.log(`  （前置清理失敗，將以現況續跑：${e.message}）`);
  }

  // ---- 1. 觀察清單頁（空狀態） ----
  await page.goto(`${BASE}/#/watch`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(600);
  /* P2：觀察清單從頂欄移到「★ 自選」抽屜，但 #/watch 路由與管理頁
     （#wtAddForm 等完整功能）依 owner #90/#91 裁示保留。
     所以這裡不再驗「導覽列有一顆」，改驗「入口還在且指得到」：
     頂欄那顆按鈕存在，且抽屜 footer 的「管理觀察清單 →」指向 #/watch。
     覆蓋深度不降——原本驗的是「有入口」，現在仍驗「有入口」，只是入口搬了。 */
  ok('頂欄有「★ 自選」抽屜入口', await page.locator('#railToggle').count() === 1);
  ok('抽屜內有管理觀察清單連結（指向 #/watch）',
    await page.locator('#railLeft a.rail-add[href="#/watch"]').count() === 1);
  ok('觀察清單頁有顯示（不是隱藏）', await page.locator('#viewWatch').isVisible());
  ok('空清單時顯示空狀態', await page.locator('#wtEmpty').isVisible());
  ok('空清單時表格隱藏', !(await page.locator('#wtTableWrap').isVisible()));

  // ---- 2. 推介頁的操作欄 ----
  await page.goto(`${BASE}/#/tracker`, { waitUntil: 'networkidle' });
  /* 等「有列或有錯誤」而不是睡一個固定秒數。
     推介頁的每一列都要向即時報價補現價，機器忙或在整套 e2e 尾段跑時，
     等 1.5 秒常常不夠 —— 於是測試回報「0 列」，看起來像表格壞了，
     實際上只是還沒畫完（上一次全量跑就撞到這個假陽性）。
     而且真的失敗時要印出頁面上的錯誤訊息，不是只印「0 列」。 */
  const trState = await page.waitForFunction(() => {
    const rows = document.querySelectorAll('#trBody tr.tr-row').length;
    if (rows) return { rows };
    const err = document.querySelector('#trError');
    if (err && !err.hidden) {
      const msg = (document.getElementById('trErrorMessage') || {}).textContent || '';
      return { rows: 0, err: (msg || '').trim().slice(0, 90) };
    }
    /* 空帳本是合法狀態（見上方 skip 的說明），要當成「有結論」而不是
       「還沒畫完」——否則這裡會白等 25 秒，最後回報逾時。 */
    const empty = document.getElementById('trEmpty');
    if (empty && !empty.hidden) return { rows: 0, empty: '帳本 0 筆（畫面為空狀態）' };
    return false;
  }, { timeout: 25000 }).then((h) => h.jsonValue())
    .catch(() => ({ rows: 0, err: '等待 25 秒仍無列、無錯誤、也無空狀態' }));

  /* 再問一次 API 的帳本筆數：用來分辨「環境沒資料」與「畫面該畫卻沒畫」。
     preview=1 是唯讀，不會觸發計算，也不會寫檔。 */
  const ledgerCount = await page.evaluate(() => fetch('/api/tracker?preview=1')
    .then((r) => r.json())
    .then((j) => (Number.isFinite(Number(j.count)) ? Number(j.count) : -1))
    .catch(() => -1));

  let rowCount = trState.rows;
  const trWhy = trState.err || trState.empty || '未知';
  if (!rowCount) {
    console.log(`  （推介頁狀態：${rowCount} 列${trState.err ? '，錯誤：' + trState.err : ''}；帳本 ${ledgerCount} 筆）`);
  }
  /* 帳本有資料卻畫不出列 = 真的壞了（判紅）；帳本本來就 0 筆 = 環境沒資料（略過）。
     兩者混為一談的話，前者會被當成「又是環境問題」而長期隱形。 */
  if (!rowCount && ledgerCount > 0) {
    ok('推介頁有資料列', false, `帳本 ${ledgerCount} 筆但畫面 0 列（${trWhy}）`);
  } else if (!rowCount) {
    skip('推介頁有資料列', ledgerCount === 0 ? `${trWhy}；/api/tracker 回 0 筆` : `無法確認帳本筆數，畫面 ${trWhy}`);
  } else {
    ok('推介頁有資料列', true, `${rowCount} 列`);
  }

  const firstRow = page.locator('#trBody tr.tr-row').first();
  /* 沒有列就不要繼續逐列驗 —— 後面的 locator 會各等 30 秒，
     整支測試會從「1 個失敗」變成「一次 2 分鐘的逾時風暴」，
     真正的錯誤訊息反而被埋在 timeout 堆裡。 */
  let seededSymbol = null;
  if (!rowCount) {
    skip('每列都有「個股分析」連結', '無列可驗');
    skip('每列都有「加入觀察」按鈕', '無列可驗');
    skip('個股分析連結指向 #/detail/代碼', '無列可驗');
    skip('按鈕帶有股票代碼', '無列可驗');

    /* 後面的觀察清單章節需要「一檔帶推介來源的股票」。
       帳本沒列時改走同一條資料路徑的另一端：拿 /api/picks 的當日候選，
       以 fromPick 加入觀察清單 —— 與使用者在推介頁按「加入觀察」寫入的
       是同一組欄位（見 server.js 的 POST /api/watchlist）。
       這樣第 4 節的來源欄斷言仍然驗得到，而不是跟著帳本一起被跳過。 */
    const pk = await page.evaluate(() => fetch('/api/picks?preview=1')
      .then((r) => r.json())
      .catch(() => null));
    const list = pk && (Array.isArray(pk.picks) && pk.picks.length ? pk.picks
      : (Array.isArray(pk.rows) ? pk.rows : []));
    const pick = list && list[0];
    if (pick && pick.symbol) {
      const seeded = await page.evaluate((p) => fetch('/api/watchlist', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          symbol: p.symbol,
          name: p.name,
          market: p.market,
          currency: p.currency,
          fromPick: p.symbol + '@' + p.key,
        }),
      }).then((r) => r.ok).catch(() => false), { ...pick, key: pk.key || '' });
      if (seeded) seededSymbol = pick.symbol;
    }
    if (seededSymbol) {
      ok('以推介來源加入觀察清單（帳本無列時替代「加入觀察」按鈕）', true, seededSymbol);
    } else {
      skip('以推介來源加入觀察清單', '當日候選清單也取不到，後續章節無資料');
    }
    skip('加入後按鈕變為「已加入觀察」', '帳本無列，沒有按鈕可按');
    skip('加入後 aria-pressed=true', '帳本無列，沒有按鈕可按');
    skip('後端清單真的有這筆', '改由上方 API 種子路徑驗證，見第 4 節「觀察清單有 1 列」');
  } else {
    ok('每列都有「個股分析」連結', await firstRow.locator('a.tr-op-detail').count() === 1);
    ok('每列都有「加入觀察」按鈕', await firstRow.locator('button.tr-op-watch').count() === 1);

    const href = await firstRow.locator('a.tr-op-detail').getAttribute('href');
    ok('個股分析連結指向 #/detail/代碼', /^#\/detail\/[A-Z0-9.]+$/.test(href), href);

    const symbol = await firstRow.locator('button.tr-op-watch').getAttribute('data-symbol');
    ok('按鈕帶有股票代碼', !!symbol, symbol);

    // ---- 3. 加入觀察 ----
    await firstRow.locator('button.tr-op-watch').click();
    await page.waitForTimeout(900);
    const btnText = await firstRow.locator('button.tr-op-watch').innerText();
    ok('加入後按鈕變為「已加入觀察」', /已加入/.test(btnText), btnText);
    ok('加入後 aria-pressed=true',
      await firstRow.locator('button.tr-op-watch').getAttribute('aria-pressed') === 'true');

    // 後端真的存了嗎
    const api = await page.evaluate(() => fetch('/api/watchlist').then((r) => r.json()));
    ok('後端清單真的有這筆', api.items.some((x) => x.symbol === symbol),
      JSON.stringify(api.items.map((x) => x.symbol)));

    /* 記下這輪的清單是靠「按鈕＋推介來源」建立的：
       第 4 節才不會再多補一檔手動加入的東西進來（那會讓清單變 2 列，
       後面「有 1 列」的斷言全部連坐）。 */
    seededSymbol = symbol;
  }

  // ---- 4. 觀察清單頁顯示它 ----
  /* 上一節若連「當日候選」都取不到（全新 worktree、picks 目錄也是空的），
     退一步用手動加入把清單補成一列，讓後面的組別／移出章節仍有資料可驗。
     那時來源欄本來就會是「手動加入」，所以兩條來源斷言改為略過 ——
     不是靜音，是換一條路徑驗證同一件事（清單能顯示、能操作）。 */
  let fromPickSeeded = !!seededSymbol;
  if (!seededSymbol) {
    const okAdd = await page.evaluate(() => fetch('/api/watchlist', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ symbol: 'AAPL', name: 'Apple Inc.', market: 'US', currency: 'USD' }),
    }).then((r) => r.ok).catch(() => false));
    if (!okAdd) skip('觀察清單有一檔可驗的股票', '手動加入也失敗（伺服器不可用？）');
  }

  await page.goto(`${BASE}/#/watch`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(800);
  ok('觀察清單表格顯示', await page.locator('#wtTableWrap').isVisible());
  const wtRows = await page.locator('#wtBody tr.tr-row').count();
  ok('觀察清單有 1 列', wtRows === 1, `${wtRows} 列`);
  ok('代碼是連結', await page.locator('#wtBody a.wt-link').count() === 1);
  ok('有「個股分析」連結', await page.locator('#wtBody a.tr-op-detail').count() === 1);
  ok('有「移出觀察」按鈕', await page.locator('#wtBody button.tr-op-remove').count() === 1);
  // 來源欄：類別名是 wt-src-pick（watchlist 前綴），不是 tr-src-pick。
  // 先取字串再斷言——把 innerText() 直接寫在 ok() 的參數裡，
  // 元素不存在時會拋 Timeout 而不是「這一項失敗」，害後面的檢查全部跑不到。
  // 這裡再加 .catch：欄位真的不見時回空字串，讓下面兩條各自判紅，
  // 而不是整支測試死在一個未捕捉的 Timeout（原本就是這樣收場的）。
  const srcText = await page.locator('#wtBody td.tr-src').first()
    .innerText().catch(() => '');
  const srcPickCount = await page.locator('#wtBody .wt-src-pick').count();
  if (fromPickSeeded) {
    ok('來源欄顯示「推介 id」而非「手動加入」', srcPickCount === 1, srcText);
    ok('來源內容帶代碼與推介日', /@\d{4}-\d{2}-\d{2}/.test(srcText), srcText);
  } else {
    skip('來源欄顯示「推介 id」而非「手動加入」', '本輪無帳本亦無候選，改用「手動加入」補資料');
    skip('來源內容帶代碼與推介日', '本輪無帳本亦無候選，改用「手動加入」補資料');
  }

  // ---- 5. 點個股分析要真的換頁 ----
  const detailLink = page.locator('#wtBody a.tr-op-detail').first();
  if (await detailLink.count()) {
    await detailLink.click();
    await page.waitForTimeout(900);
    ok('點「個股分析」後路由變為 detail', /#\/detail\//.test(page.url()), page.url());
    ok('個股詳情頁可見', await page.locator('#viewChart').isVisible());
  } else {
    skip('點「個股分析」後路由變為 detail', '觀察清單沒有列，沒有連結可點');
    skip('個股詳情頁可見', '觀察清單沒有列，沒有連結可點');
  }

  // ---- 5.5 組別：建立／重複改名／分組歸屬（介面層） ----
  /* 「組別名稱可重複編輯」與「項目分組後在介面中正確顯示」只能在
     真瀏覽器裡驗 —— 後端 grouped() 正確、前端畫錯，一樣是壞的。
     這一節刻意先建兩個**中文名前綴相同**的組別：'AI 晶片' 與 'AI 代工'
     剝掉非英數後都剩 'AI'，正是 id 撞號會出事的形狀。 */
  await page.goto(`${BASE}/#/watch`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(600);

  ok('有組別區塊', await page.locator('#wtGroupsBox').isVisible());
  ok('沒有組別時顯示提示', await page.locator('#wtGroupEmpty').isVisible());

  async function addGroup(name) {
    await page.locator('#wtGroupInput').fill(name);
    await page.locator('#wtGroupBtn').click();
    await page.waitForTimeout(500);
  }
  await addGroup('AI 晶片');
  await addGroup('AI 代工');

  const groupRows = await page.locator('#wtGroupList li.wt-group-row').count();
  ok('建立兩個組別後列表有 2 列', groupRows === 2, `${groupRows} 列`);

  const gids = await page.$$eval('#wtGroupList li.wt-group-row',
    (els) => els.map((e) => e.getAttribute('data-gid')));
  ok('兩個組別的 id 不相同（中文名撞號回歸）',
    gids.length === 2 && gids[0] !== gids[1], JSON.stringify(gids));

  // 組別下拉要出現在每一列
  ok('每列都有組別下拉', await page.locator('#wtBody select.wt-group-select').count() === 1);

  // 重複改名：改三次都要生效
  const firstGid = gids[0];
  for (const nm of ['AI 晶片（觀察）', 'AI 晶片（核心）', 'AI 晶片（核心持股）']) {
    await page.locator(`#wtGroupList li[data-gid="${firstGid}"] button[data-act="group-rename"]`).click();
    await page.waitForTimeout(200);
    const inp = page.locator(`#wtGroupList li[data-gid="${firstGid}"] input[data-act="group-edit-input"]`);
    await inp.fill(nm);
    await inp.press('Enter');
    await page.waitForTimeout(500);
    const shown = await page.locator(`#wtGroupList li[data-gid="${firstGid}"] .wt-group-name`).innerText();
    ok(`組別改名為「${nm}」`, shown.trim() === nm, shown.trim());
  }
  ok('改名三次後仍只有 2 個組別（改名不是新增）',
    await page.locator('#wtGroupList li.wt-group-row').count() === 2);

  // 改名後重整，名字要還在（持久化）
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForTimeout(700);
  const afterReload = await page.locator(`#wtGroupList li[data-gid="${firstGid}"] .wt-group-name`).innerText();
  ok('重整後組別名稱仍是改後的值', afterReload.trim() === 'AI 晶片（核心持股）', afterReload.trim());

  // 把那一檔股票分到第一組，重整後歸屬要正確顯示
  const gidA = firstGid;
  /* 選組別為什麼不直接用 page.selectOption：
     實測它會在這張表上拋「element is not visible」並卡滿 30 秒，
     而同一個瞬間 DOM 量到的 box 是 150×30、checkVisibility() 也是 true ——
     也就是說那不是畫面真的藏起來，是 selectOption 的可見性前置檢查與
     這顆 <select> 對不上。把「可見」抽出來當一條獨立斷言（失敗就判紅，
     不會吞掉），再用使用者選取時同一個 change 事件驅動它，兩件事就分開了：
     看得見（斷言）與切得動（行為）。 */
  const groupSel = page.locator('#wtBody select.wt-group-select[data-symbol]');
  ok('組別下拉看得見（不是隱藏欄位）', await groupSel.first().isVisible());
  await groupSel.first().evaluate((el, v) => {
    el.value = v;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, gidA);
  await page.waitForTimeout(600);
  const apiGrp = await page.evaluate(() => fetch('/api/watchlist').then((r) => r.json()));
  const groupedItem = apiGrp.items.find((x) => x.groupId);
  ok('後端真的記下了 groupId', !!groupedItem && groupedItem.groupId === gidA,
    JSON.stringify(groupedItem && groupedItem.groupId));
  ok('後端 grouped() 把該檔放進第一組',
    apiGrp.grouped.groups[0].items.length === 1, JSON.stringify(apiGrp.grouped.groups.map((g) => g.items.length)));

  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForTimeout(700);
  ok('重整後有分組區塊標題', await page.locator('#wtBody tr.wt-sec-row').count() >= 1);
  /* 分段標題是 <tr class="wt-sec-row"><td>組名<span class="wt-sec-n">N 檔</span></td></tr>。
     td 的 textContent 會把組名與「N 檔」黏在一起，所以取 td 的第一個
     text node（或直接比對整串是否**以組名開頭**），不要比對 .wt-sec-n
     —— 那個 span 只有「N 檔」。 */
  const secTexts = await page.$$eval('#wtBody tr.wt-sec-row td',
    (els) => els.map((e) => e.textContent.trim()));
  ok('分組區塊含改名後的組名',
    secTexts.some((t) => t.indexOf('AI 晶片（核心持股）') === 0), JSON.stringify(secTexts));
  /* 未分組區塊只在「真的有未分組股票」時才畫（見 render() 的註解：
     空的未分組橫列只是佔位、沒有資訊）。此時那一檔已被分組，
     所以正確行為是**沒有**未分組標題。這裡驗的是這條規則本身。 */
  ok('唯一一檔已分組時不畫空的「未分組」橫列',
    !secTexts.some((t) => t.indexOf('未分組') === 0), JSON.stringify(secTexts));
  const selVal = await page.locator('#wtBody select.wt-group-select').first().inputValue();
  ok('該列的下拉顯示目前所屬組別', selVal === gidA, `${selVal} vs ${gidA}`);

  // ---- 5.6 刪除組別：要確認，且股票不能被刪 ----
  const beforeDelItems = (await page.evaluate(() => fetch('/api/watchlist').then((r) => r.json()))).items.length;
  await page.locator(`#wtGroupList li[data-gid="${gidA}"] button[data-act="group-del"]`).click();
  await page.waitForTimeout(400);
  ok('刪除組別前出現確認框', await page.locator('#wtConfirm').isVisible());
  /* 「股票不會被刪」這句話在 #wtConfirmExtra（次要說明區），
     不在 #wtConfirmBody。body 只有一句「組別本身會被刪除」。
     兩處都要驗：body 說明後果，extra 提供安心的數字。 */
  const delBody = await page.locator('#wtConfirmBody').innerText().catch(() => '');
  const delExtra = await page.locator('#wtConfirmExtra').innerText().catch(() => '');
  ok('確認框主文說明組別會被刪', delBody.trim().length > 0, delBody.trim().slice(0, 40));
  /* 這一句不是文案潔癖：沒有它，使用者不敢整理自己的清單。 */
  ok('確認框副文說明股票不會被刪、會移到未分組',
    /不會被刪除/.test(delExtra) && /未分組/.test(delExtra), delExtra.trim().slice(0, 80));

  await page.locator('#wtConfirmCancel').click();
  await page.waitForTimeout(400);
  ok('取消刪組別後組別還在',
    await page.locator(`#wtGroupList li[data-gid="${gidA}"]`).count() === 1);

  await page.locator(`#wtGroupList li[data-gid="${gidA}"] button[data-act="group-del"]`).click();
  await page.waitForTimeout(400);
  await page.locator('#wtConfirmOk').click();
  await page.waitForTimeout(700);
  ok('確定後組別被移除', await page.locator(`#wtGroupList li[data-gid="${gidA}"]`).count() === 0);
  const afterDel = await page.evaluate(() => fetch('/api/watchlist').then((r) => r.json()));
  ok('刪組別後股票沒有被刪', afterDel.items.length === beforeDelItems,
    `刪前 ${beforeDelItems}，刪後 ${afterDel.items.length}`);
  ok('刪組別後該檔回到未分組',
    afterDel.items.every((x) => !x.groupId || x.groupId !== gidA),
    JSON.stringify(afterDel.items.map((x) => x.groupId)));

  // ---- 6. 移出觀察（要先過確認） ----
  await page.goto(`${BASE}/#/watch`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(700);
  await page.locator('#wtBody button.tr-op-remove').first().click();
  await page.waitForTimeout(400);

  /* 「刪除前需有確認機制」是這一版明確的驗收條件，所以這裡必須驗
     兩件事，而不是只把確認框按掉：
       ① 確認框真的出現，而且**在按確定之前資料不動**；
       ② 按取消不會刪、按確定才刪。
     只驗 ② 的話，一個「確認框閃一下就自動確認」的實作也會通過。 */
  ok('按「移出觀察」後出現確認框', await page.locator('#wtConfirm').isVisible());
  const confirmBody = await page.locator('#wtConfirmBody').innerText().catch(() => '');
  ok('確認框有說明文字（不是空殼）', confirmBody.trim().length > 0, confirmBody.slice(0, 40));

  // ① 先按取消：資料必須原封不動
  await page.locator('#wtConfirmCancel').click();
  await page.waitForTimeout(400);
  ok('按取消後確認框關閉', !(await page.locator('#wtConfirm').isVisible()));
  const apiKeep = await page.evaluate(() => fetch('/api/watchlist').then((r) => r.json()));
  ok('按取消不會刪除', apiKeep.items.length === 1, `${apiKeep.items.length} 筆`);
  ok('按取消後那一列還在', await page.locator('#wtBody tr.tr-row').count() === 1);

  // ② 再來一次，這次按確定
  await page.locator('#wtBody button.tr-op-remove').first().click();
  await page.waitForTimeout(400);
  ok('再次點擊仍出現確認框', await page.locator('#wtConfirm').isVisible());
  await page.locator('#wtConfirmOk').click();
  await page.waitForTimeout(900);
  ok('移出後回到空狀態', await page.locator('#wtEmpty').isVisible());
  const api2 = await page.evaluate(() => fetch('/api/watchlist').then((r) => r.json()));
  ok('後端清單已清空', api2.items.length === 0, JSON.stringify(api2.items));

  // ---- 7. 重新整理後狀態仍正確（不是只改了前端） ----
  await page.goto(`${BASE}/#/tracker`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1400);
  if (rowCount) {
    const again = await page.locator('#trBody tr.tr-row').first()
      .locator('button.tr-op-watch').innerText();
    ok('移出後推介頁按鈕回到「加入觀察」', !/已加入/.test(again), again);
  } else {
    skip('移出後推介頁按鈕回到「加入觀察」', '帳本無列，推介頁沒有按鈕可驗');
  }

  // ---- 8. 沒有 console 錯誤 ----
  const realErrs = consoleErrs.filter((e) => !/favicon|manifest|404/i.test(e));
  ok('無 JS 錯誤', realErrs.length === 0, realErrs.slice(0, 3).join(' | '));

  // ---- 9. 截圖 ----
  await page.goto(`${BASE}/#/watch`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(500);
  await page.evaluate(() => fetch('/api/watchlist', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ symbol: '2015.HK', name: 'Li Auto Inc.', market: 'HK', currency: 'HKD', fromPick: '2015.HK@2026-11-26' }),
  }).then((r) => r.json()).then(() => fetch('/api/watchlist', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ symbol: 'BEKE', name: 'KE Holdings Inc.', market: 'US', currency: 'USD', fromPick: 'BEKE@2026-11-26' }),
  })));
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForTimeout(700);
  fs.mkdirSync(path.join(__dirname, '..', '.probe'), { recursive: true });
  await page.screenshot({ path: path.join(__dirname, '..', '.probe', 'watch.png'), fullPage: true });
  await page.goto(`${BASE}/#/tracker`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1400);
  await page.screenshot({ path: path.join(__dirname, '..', '.probe', 'tracker-ops.png'), fullPage: true });

  await browser.close();
  /* 總結要把略過也印出來。只印「通過／失敗」會讓「這一輪其實沒驗到推介頁」
     看起來跟「全驗過」一樣 —— 那正是舊版紅燈明明在報環境問題、卻被讀成
     功能壞掉的反面：兩種誤讀一樣貴。 */
  console.log(`\n=== 觀察清單 e2e：${pass} 通過 / ${fail} 失敗`
    + `${skipN ? ' / ' + skipN + ' 略過' : ''} ===`);
  if (skips.length) { console.log('略過項：' + skips.join('、')); }
  if (fail) { console.log('失敗項：' + fails.join('、')); process.exit(1); }
})().catch((e) => { console.error('測試異常：', e && e.stack || e); process.exit(1); });
