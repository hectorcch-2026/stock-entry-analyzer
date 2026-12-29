'use strict';

/**
 * 統一的記憶體 TTL 快取（帶容量上限與批次清除）
 * ==============================================
 * 取代各模組各自複製的 new Map() + cacheGet/cacheSet/resetCache 樣板。
 */

const registry = new Set();

/**
 * 建立一個獨立的 TTL 快取實例。
 *
 * @param {object} [opts]
 * @param {number} [opts.ttlMs=300000] 預設存活時間（毫秒）
 * @param {number} [opts.maxSize=0]    最大筆數（0 = 不限制；超過時淘汰最舊的一半）
 * @param {boolean} [opts.register=true] 是否納入 resetAll() 管理
 */
function createTtlCache(opts) {
  const o = opts || {};
  const defaultTtl = Number(o.ttlMs) > 0 ? Number(o.ttlMs) : 5 * 60 * 1000;
  const maxSize = Number(o.maxSize) > 0 ? Number(o.maxSize) : 0;
  const store = new Map();

  function get(key) {
    const hit = store.get(key);
    if (!hit) return undefined;
    if (Date.now() > hit.exp) {
      store.delete(key);
      return undefined;
    }
    return hit.val;
  }

  /** 與既有模組慣例相容：未命中時回 null（非 undefined） */
  function getOrNull(key) {
    const v = get(key);
    return v === undefined ? null : v;
  }

  /** 支援在讀取時指定自訂 TTL（供 yahoo / eastmoney / tencent 等依端點決定 TTL 的模組使用） */
  function getWithTtl(key, ttlMs) {
    const hit = store.get(key);
    if (!hit) return null;
    const ttl = Number(ttlMs) > 0 ? Number(ttlMs) : defaultTtl;
    if (Date.now() - hit.at > ttl) {
      store.delete(key);
      return null;
    }
    return hit.val;
  }

  function getEntry(key) {
    const hit = store.get(key);
    if (!hit) return null;
    if (Date.now() > hit.exp) {
      store.delete(key);
      return null;
    }
    return hit;
  }

  function set(key, val, ttlMs) {
    const ttl = Number(ttlMs) > 0 ? Number(ttlMs) : defaultTtl;
    const now = Date.now();
    store.set(key, { val, at: now, exp: now + ttl });
    if (maxSize > 0 && store.size > maxSize) {
      // 淘汰過期項，若仍超過上限則刪掉最舊的一半
      for (const [k, entry] of store.entries()) {
        if (now > entry.exp) store.delete(k);
      }
      if (store.size > maxSize) {
        const oldest = [...store.entries()].sort((a, b) => a[1].at - b[1].at);
        const dropCount = Math.max(1, Math.ceil(maxSize / 2));
        for (const [k] of oldest.slice(0, dropCount)) store.delete(k);
      }
    }
    return val;
  }

  /** 不驅逐過期項的檢視（供 fx.js 等需要 last-good 備援的模組使用） */
  function peek(key) {
    const hit = store.get(key);
    if (!hit) return null;
    return { val: hit.val, at: hit.at, exp: hit.exp, stale: Date.now() > hit.exp };
  }

  function has(key) {
    return get(key) !== undefined;
  }

  function del(key) {
    return store.delete(key);
  }

  function clear() {
    store.clear();
  }

  function size() {
    return store.size;
  }

  const api = {
    get,
    getOrNull,
    getWithTtl,
    getEntry,
    peek,
    set,
    has,
    delete: del,
    clear,
    reset: clear,
    size,
    raw: store,
    ttlMs: defaultTtl,
  };

  if (o.register !== false) registry.add(api);
  return api;
}

/** 一次清空所有已註冊的快取（供測試或全域重整使用） */
function resetAll() {
  for (const c of registry) c.clear();
}

module.exports = { createTtlCache, resetAll };
