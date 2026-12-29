'use strict';

/**
 * Telegram 多人獨立個人持倉與到價提醒帳本（lib/telegram-user-store.js）
 * ============================================================
 * 依 Telegram chatId 隔離每個使用者的：
 *   - 個人持倉（shares / avgCost）
 *   - 個人到價提醒（buyBelow / stopBelow / takeAbove / 24h 冷卻去重）
 *   - 財報倒數預警紀錄（earningsWarned: { [SYMBOL]: 'YYYY-MM-DD' }）
 */

const path = require('path');
const { readJsonSafe, writeJsonAtomic } = require('./json-store');
const watchlist = require('./watchlist');

function resolveFile() {
  const fromEnv = String(process.env.TELEGRAM_USERS_FILE || '').trim();
  if (fromEnv) return fromEnv;
  return path.join(__dirname, '..', 'data', 'telegram-users.json');
}

function loadAll() {
  const raw = readJsonSafe(resolveFile(), { users: {} });
  if (!raw || typeof raw !== 'object' || !raw.users || typeof raw.users !== 'object') {
    return { users: {} };
  }
  return raw;
}

function saveAll(doc) {
  doc.updatedAt = new Date().toISOString();
  writeJsonAtomic(resolveFile(), doc);
}

function ensureUser(doc, chatId) {
  const cid = String(chatId || '').trim();
  if (!doc.users[cid] || typeof doc.users[cid] !== 'object') {
    doc.users[cid] = { chatId: cid, items: [], earningsWarned: {}, updatedAt: new Date().toISOString() };
  }
  if (!Array.isArray(doc.users[cid].items)) doc.users[cid].items = [];
  if (!doc.users[cid].earningsWarned || typeof doc.users[cid].earningsWarned !== 'object') {
    doc.users[cid].earningsWarned = {};
  }
  return doc.users[cid];
}

function getUser(chatId) {
  const cid = String(chatId || '').trim();
  const doc = loadAll();
  const u = doc.users[cid];
  if (!u) return { chatId: cid, items: [], earningsWarned: {} };
  return {
    chatId: cid,
    items: Array.isArray(u.items) ? u.items.slice() : [],
    earningsWarned: Object.assign({}, u.earningsWarned || {}),
  };
}

function listUsers() {
  const doc = loadAll();
  return Object.keys(doc.users).map((cid) => getUser(cid));
}

function upsertItem(chatId, symbol, patch = {}) {
  const cid = String(chatId || '').trim();
  const sym = watchlist.normSymbol(symbol);
  if (!cid || !watchlist.isValidSymbol(sym)) return { ok: false, reason: '代碼格式無效' };

  const doc = loadAll();
  const user = ensureUser(doc, cid);
  let it = user.items.find((x) => x.symbol === sym);
  if (!it) {
    it = {
      symbol: sym,
      name: patch.name ? String(patch.name).trim().slice(0, 80) : null,
      addedAt: new Date().toISOString(),
      position: null,
      alert: null,
    };
    user.items.push(it);
  } else if (patch.name) {
    it.name = String(patch.name).trim().slice(0, 80);
  }

  if (Object.prototype.hasOwnProperty.call(patch, 'position')) {
    it.position = patch.position === null ? null : watchlist.sanitizePosition(patch.position);
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'alert')) {
    if (patch.alert === null) {
      it.alert = null;
    } else {
      const prev = it.alert || {};
      const merged = Object.assign({}, prev, patch.alert);
      if (prev.lastTriggeredAt && !patch.alert.lastTriggeredAt) {
        merged.lastTriggeredAt = prev.lastTriggeredAt;
      }
      it.alert = watchlist.sanitizeAlert(merged);
    }
  }
  user.updatedAt = new Date().toISOString();
  saveAll(doc);
  return { ok: true, item: it };
}

function removeItem(chatId, symbol) {
  const cid = String(chatId || '').trim();
  const sym = watchlist.normSymbol(symbol);
  const doc = loadAll();
  const user = doc.users[cid];
  if (!user || !Array.isArray(user.items)) return { ok: false, removed: false };
  const before = user.items.length;
  user.items = user.items.filter((x) => x.symbol !== sym);
  if (user.items.length === before) return { ok: true, removed: false };
  user.updatedAt = new Date().toISOString();
  saveAll(doc);
  return { ok: true, removed: true };
}

function collectAllSymbols() {
  const doc = loadAll();
  const set = new Set();
  for (const cid of Object.keys(doc.users)) {
    const u = doc.users[cid];
    for (const it of (u && u.items) || []) {
      if (it && it.symbol) set.add(it.symbol);
    }
  }
  return [...set];
}

function evaluateAllUserAlerts(quotesMap, opts = {}) {
  const doc = loadAll();
  const out = [];
  for (const cid of Object.keys(doc.users)) {
    const u = doc.users[cid];
    if (!u || !Array.isArray(u.items) || !u.items.length) continue;
    const ev = watchlist.evaluateAlerts(u.items, quotesMap, opts);
    if (ev.triggered.length) {
      out.push({ chatId: cid, events: ev.triggered });
    }
  }
  return out;
}

function markUserAlertsTriggered(chatId, events, nowIso) {
  const cid = String(chatId || '').trim();
  const stamp = nowIso || new Date().toISOString();
  const doc = loadAll();
  const user = doc.users[cid];
  if (!user || !Array.isArray(user.items)) return 0;
  let count = 0;
  for (const ev of events || []) {
    const it = user.items.find((x) => x.symbol === ev.symbol);
    if (!it || !it.alert) continue;
    if (!it.alert.lastTriggeredAt || typeof it.alert.lastTriggeredAt !== 'object') {
      it.alert.lastTriggeredAt = { buyBelow: null, stopBelow: null, takeAbove: null };
    }
    it.alert.lastTriggeredAt[ev.kind] = stamp;
    count++;
  }
  if (count > 0) saveAll(doc);
  return count;
}

/** 找出尚未針對該次財報日預警過的使用者（<=5 交易日且為官方財報日） */
function findPendingEarningsWarnings(earningsBySym) {
  const doc = loadAll();
  const out = [];
  for (const cid of Object.keys(doc.users)) {
    const u = doc.users[cid];
    if (!u || !Array.isArray(u.items) || !u.items.length) continue;
    const warned = u.earningsWarned || {};
    const hits = [];
    for (const it of u.items) {
      const ea = earningsBySym && earningsBySym[it.symbol];
      if (!ea || !ea.available || ea.estimated || !ea.nextDate) continue;
      if (ea.tradingDaysUntil == null || ea.tradingDaysUntil < 0 || ea.tradingDaysUntil > 5) continue;
      if (warned[it.symbol] === ea.nextDate) continue;
      hits.push({ symbol: it.symbol, earnings: ea });
    }
    if (hits.length) out.push({ chatId: cid, hits });
  }
  return out;
}

function markEarningsWarned(chatId, hits) {
  const cid = String(chatId || '').trim();
  const doc = loadAll();
  const user = ensureUser(doc, cid);
  for (const h of hits || []) {
    if (h && h.symbol && h.earnings && h.earnings.nextDate) {
      user.earningsWarned[h.symbol] = h.earnings.nextDate;
    }
  }
  saveAll(doc);
}

module.exports = {
  getUser,
  listUsers,
  upsertItem,
  removeItem,
  collectAllSymbols,
  evaluateAllUserAlerts,
  markUserAlertsTriggered,
  findPendingEarningsWarnings,
  markEarningsWarned,
};
