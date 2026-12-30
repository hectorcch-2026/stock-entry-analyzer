'use strict';

/**
 * Service Worker — 股票量化分析專業介面
 *
 * 快取策略（依資源性質區分，這是本檔案最重要的設計）：
 *
 *  1. App Shell（HTML / CSS / JS / 圖示）→ Precache + Stale-While-Revalidate
 *     目的：離線時介面仍可開啟，不至於白畫面。
 *
 *  2. 行情 API（/api/analyze、/api/search…）→ Network-First，絕不主動 Precache
 *     關鍵理由：這是金融資料。把舊價當現價顯示，比「打不開」更危險。
 *     做法：優先走網路；僅在網路失敗時才回退快取，
 *     並在回應加上 X-From-Cache 標頭與 X-Cache-Age 秒數，
 *     讓前端能明確標示「這是 N 分鐘前的資料」。
 *
 *  3. 導覽請求（含 ?symbol= 查詢）→ Network-First，離線回退到快取的 index.html
 */

// 版本號一變，下列三個快取名也跟著變，activate 時舊快取會被清掉。
// v1.0.1：styles.css 加入 :where([hidden]){display:none}，
// 歷史版本紀錄（v1.0.1 – v1.0.94，含 WB-20261209-01 / v1.0.77（WB-20261209-02） / WB-20261210-02 / WB-20261210-03）
// 已完整歸檔至 docs/archive/sw-changelog.md
// v1.0.95：共用基礎模組收斂（新增 /lib/math-core.js、納入 /layout-editor.js，精簡 sw.js 註解與前端共用工具）
// v1.0.96：減法定型 — 退場舊版 index-kline.js（主圖合一收斂至 common.js）、整合 AI 多空診斷入口與基礎腳本
// v1.0.97：實戰投資人工具 — 財報日曆倒數與行動卡否決、SEC FCF／淨負債／Form 4、個人帳戶倉位試算、持倉帳本與到價提醒
// v1.0.98：全站介面減法重組與交易閉環 — 頂欄搜尋、兩欄自然流、零捲動總覽決策頁、技術明細精簡、一鍵到價提醒、多股對比與深色模式
// v1.0.99：機構級財務分析（EBIT/EBITDA/ROIC/租賃承諾/SBC/營運資本）＋ 市場一致預期與定價預期差分析
// v1.0.100：SEC 10-K 營收構成與分部業績構成 ＋ 實際 vs 預期增速對照、是否已計入股價檢驗與三情景敏感度推演
// v1.1.0：三池策略精選（順勢強勢／急跌錯殺機構承接／估值預期差修復）＋ 機構承接量價足跡（CLV／縮量守底／CMF／RS）與假空間排雷
// v1.1.1：極簡一屏壓縮 — 個股快覽整合業務與定價燈號、25 列財報明細預設摺疊、選股表壓縮為 4 欄並摺疊舊版重複區
// v1.2.0：白名單制使用者登入（帳號＋密碼）、本機自動管理員免登入、管理員成員權限面板與個人化獨立自選帳本
// v1.2.1：白名單使用者自填 Telegram Chat ID 分人精準推送（網頁自選到價提醒、個人策略池精選含專屬風控股數、TG /id 查詢）
// v1.2.2：個股財報頁「營收構成（10-K）」與「分部營業利潤構成」升級為由左至右橫向樹型圖（支援三層子分部細分）
const VERSION = 'v1.2.2';
const SHELL_CACHE = `shell-${VERSION}`;
const ASSET_CACHE = `assets-${VERSION}`;
const DATA_CACHE = `data-${VERSION}`;

/** 僅在「網路失敗」時才使用的行情快取上限 */
const DATA_TTL_MS = 30 * 60 * 1000; // 超過 30 分鐘的行情快取直接丟棄，不顯示

/** App Shell 預快取清單 */
const SHELL_ASSETS = [
  '/',
  '/index.html',
  '/styles.css',
  '/app.js',
  '/lib/math-core.js',
  '/lib/trend-core.js',
  '/lib/peak-core.js',
  '/lib/trough-core.js',
  /**
   * ⚠ /lib/pattern-core.js **必須**進 SHELL_ASSETS。
   *
   * 它要給瀏覽器（app.js 的 drawChart 讀 window.PatternCore）。
   * 漏收的後果不是「型態圖層壞掉」而是「型態圖層永遠說核心未載入」——
   * 因為離線時取不到檔案、線上時舊 shell 也可能供應不到，
   * 而 app.js 有 typeof 守衛，console 完全乾淨。
   * 那會讓人以為是「這檔股票沒有型態」，實際上是資產沒進快取清單。
   */
  '/lib/pattern-core.js',
  '/lib/signal-bundle.js',
  '/common.js',
  /* 全歷史迷你導覽條（v1.0.89）。 */
  '/chart-nav.js',
  /* 資料新鮮度晶片（v1.0.67）。
     必須預快取的理由與 digest.js 同型，但後果更隱蔽：
     離線時 fetch 一定失敗，晶片會停在灰色「檢查中」而且**不會報錯**
     （freshness.js 把失敗轉成降級狀態，那是設計上的正確行為）。
     於是使用者看到的是一個「正在載入」的灰點，而不是「無法確認」的
     紅點——差別在於前者看起來會自己好，後者不會。 */
  '/freshness.js',
  '/screen.js',
  /* 今日擇要。與 screen.js 同理：不在預快取裡的話，離線開頁時
     SA.digest 是 undefined，區塊會整塊不見（不會報錯）——
     而它正好是使用者最需要看的那一塊（大盤燈號）。 */
  '/digest.js',
  '/vcp.js',
  '/tracker.js',
  '/watchlist.js',
  /* 上欄市場脈動 + 左欄常駐觀察清單。
     必須預快取：這兩塊是**全站常駐**的骨架（每一頁都在），
     漏收的後果是離線開任何一頁時上欄與左欄一起消失——
     而它們不是「某一頁的功能」，是介面外框，缺了會讓人以為網站壞了。 */
  '/pulse.js',
  /* 看盤工作台：搬移主圖與右欄三態。缺它的後果是「離線時整頁退回舊版面」
     ——不是壞掉，而是回到沒有工作台的樣子，最容易誤判成「快取沒更新」。 */
  '/cockpit.js',
  /* 主頁（#/home）。
     必須預快取：它是規格 §2 的模組一，也是導覽列的第一項。
     漏收的後果特別糟 —— #viewHome 的**骨架是靜態 HTML**，
     所以分頁列照樣畫得出來，只有內容永遠停在「正在載入…」。
     使用者會看到一個「有標籤、有版面、但什麼都不出來」的頁面，
     而且 console 完全乾淨（SA.onRoute 沒人註冊，路由靜默不做事）。
     這種半殘狀態比整頁空白更難診斷。 */
  '/home.js',
  '/macro.js',
  '/macro-charts.js',
  /* 區域選取分析（v1.0.50）。
     它在 index.html 只剩一句提示與浮動面板骨架，實際的框選、
     計量計算與面板渲染全由這支負責。
     離線時取不到它 → 在圖上拖曳完全沒有反應，也不會報錯，
     使用者只會覺得「這頁沒有框選功能」。
     ⚠ 載入順序：必須在 app.js 之前 —— app.js 的 applyAnalyzeData
     會呼叫 SA.rangeAnalysis.setSymbol()，本檔未載入時那個通知會落空。 */
  '/range-analysis.js',
  /* 計量參數（雙棲模組，v1.0.50）。
     與 trend-core / peak-core 同級：前端要用它才能在框選放開的
     瞬間算出數字（不等網路），伺服器用同一份算給 AI 引用。
     若不預快取，離線時 window.RangeMetrics 是 undefined，
     框選後面板會顯示「資料不足」——但其實只是這支沒載入，
     錯誤訊息會完全誤導方向。 */
  '/lib/range-metrics.js',
  /* 四工具核心（五均線／Fib／通道／缺口內包）。
     它由 /lib/ 白名單供應，與 trend-core 同級 —— 離線時個股 K 線頁
     的四個圖層要靠它，取不到就只剩空白圖層（不報錯）。 */
  '/lib/cm-tools.js',
  '/rrg-client.js',
  '/rrg-treemap.js',
  '/news-ai.js',
  '/stock-fin.js',
  '/research.js',
  '/committee.js',
  '/layout-editor.js',
  '/auth.js',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-512.png',
  '/icons/apple-touch-icon.png',
  '/icons/favicon-32.png',
  '/icons/icon.svg',
];

/* ==================== 安裝：預快取 App Shell ==================== */
self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      // 逐一加入，個別失敗不影響整體（避免一個圖示 404 就讓 SW 安裝失敗）
      await Promise.all(
        SHELL_ASSETS.map(async (url) => {
          try {
            const res = await fetch(new Request(url, { cache: 'reload' }));
            if (res.ok) await cache.put(url, res);
          } catch {
            /* 忽略單一資源失敗 */
          }
        })
      );
      await self.skipWaiting();
    })()
  );
});

/* ==================== 啟用：清除舊版快取 ==================== */
self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      const keep = new Set([SHELL_CACHE, ASSET_CACHE, DATA_CACHE]);
      await Promise.all(keys.filter((k) => !keep.has(k)).map((k) => caches.delete(k)));
      // 啟用立即接管，避免使用者需重整兩次才拿到新版
      await self.clients.claim();
    })()
  );
});

/* ==================== 訊息：手動控制 ==================== */
self.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type === 'SKIP_WAITING') self.skipWaiting();
  if (data.type === 'CLEAR_DATA_CACHE') {
    event.waitUntil(caches.delete(DATA_CACHE).then(() => {
      if (event.source) event.source.postMessage({ type: 'DATA_CACHE_CLEARED' });
    }));
  }
});

/* ==================== 工具函式 ==================== */

/** 判斷是否為行情 / 資料類 API */
function isDataAPI(url) {
  return url.pathname.startsWith('/api/');
}

/** 判斷是否為導覽請求 */
function isNavigation(req) {
  return req.mode === 'navigate' || (req.method === 'GET' && req.headers.get('accept')?.includes('text/html'));
}

/** 建立「離線且無快取」的標準化錯誤回應 */
function offlineResponse(message) {
  return new Response(
    JSON.stringify({
      ok: false,
      error: {
        code: 'OFFLINE',
        message: message || '目前處於離線狀態，且沒有可用的快取資料。',
        hint: '請恢復網路連線後重試。介面本身仍可瀏覽，但即時行情需要連線。',
      },
    }),
    { status: 503, headers: { 'Content-Type': 'application/json; charset=utf-8' } }
  );
}

/**
 * 行情 API：Network-First
 * 網路失敗時才回退快取，並標示資料新鮮度。
 */
async function handleDataRequest(req) {
  const cache = await caches.open(DATA_CACHE);
  try {
    const res = await fetch(req);
    // 只快取成功的 GET 回應（POST 如 /api/notify 不快取）
    if (req.method === 'GET' && res.ok) {
      const copy = res.clone();
      const headers = new Headers(copy.headers);
      headers.set('X-Cached-At', String(Date.now()));
      const body = await copy.blob();
      await cache.put(req, new Response(body, { status: copy.status, statusText: copy.statusText, headers }));
    }
    return res;
  } catch (err) {
    // 網路失敗 → 嘗試用快取
    const cached = await cache.match(req);
    if (cached) {
      const cachedAt = Number(cached.headers.get('X-Cached-At') || 0);
      const age = Date.now() - cachedAt;
      // 過期行情直接丟棄，避免顯示嚴重過時的價格
      if (!cachedAt || age > DATA_TTL_MS) {
        await cache.delete(req);
        return offlineResponse('快取的行情資料已過期（超過 30 分鐘），為避免誤判進場時機，已停止顯示。');
      }
      const headers = new Headers(cached.headers);
      headers.set('X-From-Cache', 'true');
      headers.set('X-Cache-Age', String(Math.round(age / 1000)));
      const body = await cached.blob();
      return new Response(body, { status: 200, statusText: 'OK (from cache)', headers });
    }
    return offlineResponse();
  }
}

/**
 * 靜態資源：Stale-While-Revalidate
 * 先回快取（快），同時背景更新（新）。
 */
async function handleAssetRequest(req) {
  const cache = await caches.open(ASSET_CACHE);
  const cached = await cache.match(req);

  const network = fetch(req)
    .then((res) => {
      if (res && res.ok) cache.put(req, res.clone());
      return res;
    })
    .catch(() => null);

  if (cached) {
    // 有快取就先回，背景繼續更新
    network.catch(() => {});
    return cached;
  }
  const res = await network;
  if (res) return res;

  // 靜態資源找不到時回退 shell 快取
  const shell = await caches.open(SHELL_CACHE);
  return (await shell.match(req)) || new Response('', { status: 504 });
}

/** 導覽請求：Network-First，離線回退 index.html */
async function handleNavigation(req) {
  try {
    const res = await fetch(req);
    const shell = await caches.open(SHELL_CACHE);
    shell.put('/index.html', res.clone());
    return res;
  } catch {
    const shell = await caches.open(SHELL_CACHE);
    const cached = (await shell.match('/index.html')) || (await shell.match('/'));
    if (cached) {
      const headers = new Headers(cached.headers);
      headers.set('X-Offline', 'true');
      const body = await cached.blob();
      return new Response(body, { status: 200, statusText: 'OK (offline shell)', headers });
    }
    return new Response(
      '<!doctype html><meta charset="utf-8"><title>離線</title><body style="font-family:system-ui;padding:2rem;max-width:32rem;margin:auto"><h1 style="font-size:1.25rem">目前離線</h1><p>無法載入應用程式介面，且裝置上沒有可用的快取。請恢復網路連線後重試。</p></body>',
      { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
    );
  }
}

/* ==================== 請求攔截 ==================== */
self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);

  // 只處理同源請求（行情 API 同源；避免干擾外部資源）
  if (url.origin !== self.location.origin) return;

  // 非 GET：直接走網路（如 POST /api/notify）
  if (req.method !== 'GET') return;

  // 健康檢查與設定：永遠走網路，不快取
  if (url.pathname === '/api/health' || url.pathname === '/api/config') return;

  if (isDataAPI(url)) {
    event.respondWith(handleDataRequest(req));
    return;
  }

  if (isNavigation(req)) {
    event.respondWith(handleNavigation(req));
    return;
  }

  event.respondWith(handleAssetRequest(req));
});

/* ==================== 推播（預留：供未來伺服器端價格異動通知） ==================== */
self.addEventListener('push', (event) => {
  let payload = {};
  try { payload = event.data ? event.data.json() : {}; } catch { payload = {}; }
  const title = payload.title || '股票量化分析 · 價格異動';
  const options = {
    body: payload.body || '',
    icon: '/icons/icon-192.png',
    badge: '/icons/favicon-32.png',
    tag: payload.tag || 'price-alert',
    data: { url: payload.url || '/' },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = event.notification.data?.url || '/';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const c of list) {
        if ('focus' in c) { c.navigate(target); return c.focus(); }
      }
      return self.clients.openWindow(target);
    })
  );
});
