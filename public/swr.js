/**
 * Stale-While-Revalidate 本地快取層
 * ================================================================
 *
 * ── 它要解決什麼問題 ─────────────────────────────────────────
 *
 * 這個站台部署在 Render 免費方案。免費實例在閒置約 15 分鐘後會休眠，
 * 下一個請求要等 20–30 秒才會被喚醒。使用者看到的是：
 * 輸入代碼 → 轉圈 25 秒 → 畫面才出來。
 *
 * 那個 25 秒有一個很糟的性質：**它與資料新舊無關**。
 * 早上 9:00 查過的 2330，9:05 再查一次，還是要等 25 秒去拿一份
 * 只差 5 分鐘的資料。使用者完全感受不到「他已經查過」這件事。
 *
 * 這個模組讓「查過的股票」在下一次查詢時**立刻**有東西可看，
 * 同時背景仍然去拿最新資料。這叫 stale-while-revalidate：
 *   1. 先給舊的（stale），標明「幾分鐘前的資料」
 *   2. 同時發請求拿新的（revalidate）
 *   3. 新的到了就換上去
 *
 * ── 為什麼用 localStorage 而不是 IndexedDB ──────────────────
 *
 * 需求寫的是「IndexedDB／LocalStorage」。這裡選 localStorage，
 * 理由是三件很具體的事：
 *
 *   1. **資料量小。** /api/analyze 的回應約 60–120 KB，
 *      10 檔就是 1 MB 上下。localStorage 上限是 5 MB，
 *      裝得下，而且有 LRU 淘汰。
 *   2. **IndexedDB 是全部非同步的。** 連「讀一個 key」都要
 *      開 transaction、等 onsuccess。要在 analyze() 的第一行
 *      同步拿到快取（才能立刻渲染），用 IndexedDB 就得把整個
 *      呼叫鏈改成 async —— 那是對現有 5000 行 app.js 的大改，
 *      而收益只是「容量從 5MB 變成 50MB」，我們用不到。
 *   3. **失敗模式比較好。** localStorage 在無痕模式會直接拋錯，
 *      一個 try/catch 就解決。IndexedDB 的失敗是非同步事件，
 *      要處理 onblocked、versionchange、quota 三種，程式碼多三倍。
 *
 * ── 為什麼一定要有容量上限與淘汰 ────────────────────────────
 *
 * localStorage 爆掉時的錯誤是 QuotaExceededError，而且是**寫入時**
 * 才發生。若不主動淘汰，使用者在查到第 15 檔時會突然發現
 * 「快取完全失效」——因為每一次 setItem 都失敗，而程式若吞掉錯誤，
 * 症狀就是「快取明明有開，但從來沒生效」。
 *
 * 所以：固定上限 10 檔，超過就按 lastUsed 淘汰最舊的。
 * 寧可少留幾檔，不要讓整個機制靜默失效。
 */
(function () {
  'use strict';

  var PREFIX = 'sa.swr.';
  var INDEX_KEY = PREFIX + 'index';
  var MAX_ENTRIES = 10;

  /* ── 可用性偵測 ──────────────────────────────────────────
   localStorage 在無痕模式（Safari 舊版）、或使用者封鎖網站資料時
   會直接拋錯。這裡在載入時探測一次，之後所有操作都看這個旗標，
   避免每個呼叫點都寫 try/catch。 */
  var available = (function () {
    try {
      var k = PREFIX + 'probe';
      window.localStorage.setItem(k, '1');
      window.localStorage.removeItem(k);
      return true;
    } catch (e) {
      return false;
    }
  })();

  /** 讀索引（記錄有哪些 key、什麼時候用過） */
  function readIndex() {
    if (!available) return [];
    try {
      var raw = window.localStorage.getItem(INDEX_KEY);
      if (!raw) return [];
      var arr = JSON.parse(raw);
      if (!Array.isArray(arr)) return [];
      /* 只留結構正確的項目。索引一旦被外部污染，
         後續的 every/filter 都會拋錯，而那種錯很難追。 */
      return arr.filter(function (x) {
        return x && typeof x.k === 'string' && typeof x.t === 'number';
      });
    } catch (e) {
      return [];
    }
  }

  function writeIndex(arr) {
    if (!available) return;
    try {
      window.localStorage.setItem(INDEX_KEY, JSON.stringify(arr));
    } catch (e) {
      /* 索引寫不進去通常代表已經滿了。這裡不遞迴清，
         留給 put() 的淘汰邏輯處理，避免無限遞迴。 */
    }
  }

  /** 把某個 key 標記為剛用過 */
  function touch(k) {
    var idx = readIndex();
    var found = false;
    for (var i = 0; i < idx.length; i++) {
      if (idx[i].k === k) { idx[i].t = Date.now(); found = true; break; }
    }
    if (!found) idx.push({ k: k, t: Date.now() });
    writeIndex(idx);
  }

  /** 淘汰最舊的，直到數量低於上限 */
  function evictIfNeeded(keepKey) {
    var idx = readIndex();
    if (idx.length <= MAX_ENTRIES) return;
    idx.sort(function (a, b) { return a.t - b.t; });   // 舊的在前
    var removed = 0;
    while (idx.length > MAX_ENTRIES) {
      var victim = idx.shift();
      if (!victim) break;
      if (victim.k === keepKey) { idx.push(victim); break; }
      try { window.localStorage.removeItem(PREFIX + victim.k); } catch (e) { /* 忽略 */ }
      removed++;
    }
    writeIndex(idx);
    return removed;
  }

  /**
   * 存一筆。
   *
   * @param {string} key    例如 'analyze:2330.TW'
   * @param {*}      data   要存的資料（必須可 JSON 序列化）
   * @param {object} [meta] 額外資訊（例如 {symbol, market}）
   */
  function put(key, data, meta) {
    if (!available || !key) return false;
    var entry = {
      v: 1,
      at: Date.now(),
      data: data,
      meta: meta || null,
    };
    try {
      window.localStorage.setItem(PREFIX + key, JSON.stringify(entry));
      touch(key);
      evictIfNeeded(key);
      return true;
    } catch (e) {
      /*
       * 寫入失敗（容量滿、或其他原因）。
       *
       * 這裡的處理是「清掉自己剛剛寫的東西，然後淘汰一半」再試一次。
       * 為什麼不直接把所有快取清空：那會讓使用者在下一次查詢時
       * 全部 miss，等於把一次寫入失敗放大成「整個快取重建」。
       * 淘汰一半能保住最近用過的幾檔，那幾檔正是最可能再被查的。
       */
      try { window.localStorage.removeItem(PREFIX + key); } catch (e2) { /* 忽略 */ }
      var idx = readIndex();
      idx.sort(function (a, b) { return a.t - b.t; });
      var half = Math.floor(idx.length / 2);
      for (var i = 0; i < half; i++) {
        try { window.localStorage.removeItem(PREFIX + idx[i].k); } catch (e3) { /* 忽略 */ }
      }
      writeIndex(idx.slice(half));
      try {
        window.localStorage.setItem(PREFIX + key, JSON.stringify(entry));
        touch(key);
        return true;
      } catch (e4) {
        return false;
      }
    }
  }

  /**
   * 取一筆。過期就當作沒有——但仍然把過期資料一起回傳，
   * 讓呼叫端自己決定要不要用（例如顯示「這是 3 天前的」）。
   *
   * @param {string} key
   * @param {number} [maxAgeMs] 超過這個年齡就標記 stale，預設不設限
   * @returns {null|{data:*, at:number, ageMs:number, stale:boolean, meta:object}}
   */
  function get(key, maxAgeMs) {
    if (!available || !key) return null;
    try {
      var raw = window.localStorage.getItem(PREFIX + key);
      if (!raw) return null;
      var entry = JSON.parse(raw);
      if (!entry || typeof entry !== 'object' || typeof entry.at !== 'number' || !('data' in entry)) return null;
      var age = Date.now() - entry.at;
      var stale = typeof maxAgeMs === 'number' && maxAgeMs > 0 && age > maxAgeMs;
      touch(key);
      return {
        data: entry.data,
        at: entry.at,
        ageMs: age,
        ageMin: Math.round(age / 60000),
        stale: stale,
        meta: entry.meta || null,
      };
    } catch (e) {
      /* 內容壞掉（被截斷、被別人寫髒）就當沒有，並順手清掉，
         否則每次 get 都會在同一個壞資料上失敗。 */
      try { window.localStorage.removeItem(PREFIX + key); } catch (e2) { /* 忽略 */ }
      return null;
    }
  }

  function remove(key) {
    if (!available || !key) return;
    try { window.localStorage.removeItem(PREFIX + key); } catch (e) { /* 忽略 */ }
    var idx = readIndex().filter(function (x) { return x.k !== key; });
    writeIndex(idx);
  }

  /** 清空本模組自己的快取（不動其他 key，例如使用者的子分頁偏好） */
  function clear() {
    if (!available) return 0;
    var idx = readIndex();
    var n = 0;
    for (var i = 0; i < idx.length; i++) {
      try { window.localStorage.removeItem(PREFIX + idx[i].k); n++; } catch (e) { /* 忽略 */ }
    }
    try { window.localStorage.removeItem(INDEX_KEY); } catch (e) { /* 忽略 */ }
    return n;
  }

  /** 目前有幾筆、佔多少位元組（給除錯與「管理快取」介面用） */
  function stats() {
    var idx = readIndex();
    var bytes = 0;
    for (var i = 0; i < idx.length; i++) {
      try {
        var raw = window.localStorage.getItem(PREFIX + idx[i].k);
        if (raw) bytes += raw.length;
      } catch (e) { /* 忽略 */ }
    }
    return {
      available: available,
      count: idx.length,
      max: MAX_ENTRIES,
      bytes: bytes,
      keys: idx.map(function (x) { return x.k; }),
    };
  }

  /* ── 對外介面 ──────────────────────────────────────────── */
  window.SA = window.SA || {};
  window.SA.swr = {
    available: available,
    put: put,
    get: get,
    remove: remove,
    clear: clear,
    stats: stats,
    MAX_ENTRIES: MAX_ENTRIES,
    /* 讓呼叫端自己組 key，避免各處字串拼接不一致 */
    key: function (kind, id) {
      return String(kind || 'x') + ':' + String(id || '').toUpperCase();
    },
  };
})();
