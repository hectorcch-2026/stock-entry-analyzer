'use strict';

/**
 * 白名單使用者個人化 Telegram 推送引擎（lib/user-tg-dispatcher.js）
 * ============================================================
 * 當白名單使用者於個人設定填入自己的 Telegram Chat ID 後，提供：
 *   1. 網頁獨立自選帳本到價提醒 → 僅私訊推給本人
 *   2. 依個人策略池（順勢／錯殺承接／估值修復）與預設市場推送專屬精選
 *   3. 依個人帳戶規模（equity）與單筆風險（riskPct）自動換算建議買入股數
 */

const telegram = require('./telegram');
const watchlistMod = require('./watchlist');
const quoteBatch = require('./quote-batch');
const threePoolScreener = require('./three-pool-screener');
const poolMod = require('./pool');
const gate = require('./gate');

const CHAT_ID_RE = /^-?\d{5,20}$/;

function isValidChatId(v) {
  return CHAT_ID_RE.test(String(v || '').trim());
}

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function fmt(v, d = 2) {
  return v == null || !Number.isFinite(Number(v)) ? '—' : Number(v).toFixed(d);
}

/**
 * 巡檢所有已綁定 Telegram Chat ID 之白名單使用者的網頁自選帳本，
 * 將觸發的到價提醒僅私訊推給該使用者本人（含 24h 冷卻去重）。
 */
async function checkWebUserAlerts({ authStore, getWatchStoreForUser, getQuotes, sendToChat } = {}) {
  if (!authStore || typeof getWatchStoreForUser !== 'function') {
    return { checkedUsers: 0, notifiedUsers: 0, totalTriggered: 0 };
  }
  const sendFn = sendToChat || ((cid, html) => telegram.sendMessage(cid, html, { parseMode: 'HTML' }));
  const quoteFn = getQuotes || ((syms) => quoteBatch.getQuotes(syms));

  const users = authStore.listUsers().filter((u) => u && u.enabled !== false && u.profile && isValidChatId(u.profile.telegramChatId));
  if (!users.length) return { checkedUsers: 0, notifiedUsers: 0, totalTriggered: 0 };

  // 收集所有使用者的有效提醒標的，一次批次查價
  const userPlans = [];
  const symSet = new Set();
  for (const u of users) {
    const store = getWatchStoreForUser(u);
    if (!store || typeof store.list !== 'function') continue;
    const items = store.list();
    const active = items.filter((it) => it && it.alert && it.alert.enabled !== false);
    if (!active.length) continue;
    for (const it of active) symSet.add(String(it.symbol || '').toUpperCase());
    userPlans.push({ user: u, store, items });
  }
  if (!symSet.size) return { checkedUsers: users.length, notifiedUsers: 0, totalTriggered: 0 };

  const batch = await quoteFn(Array.from(symSet)).catch(() => null);
  const priceMap = {};
  for (const qRow of (batch && batch.quotes) || []) {
    if (qRow && qRow.symbol && Number.isFinite(qRow.price)) {
      priceMap[String(qRow.symbol).toUpperCase()] = { price: qRow.price, currency: qRow.currency || '' };
    }
  }

  let notifiedUsers = 0;
  let totalTriggered = 0;
  for (const plan of userPlans) {
    const ev = watchlistMod.evaluateAlerts(plan.items, priceMap);
    if (!ev.triggered.length) continue;

    const u = plan.user;
    const chatId = String(u.profile.telegramChatId).trim();
    const posBySym = {};
    for (const it of plan.items) {
      if (it && it.symbol && it.position && it.position.shares > 0) {
        posBySym[String(it.symbol).toUpperCase()] = it.position;
      }
    }

    const lines = [`<b>🔔 ${esc(u.displayName || u.username)} 專屬到價提醒</b>`];
    for (const tr of ev.triggered) {
      let extra = '';
      const pos = posBySym[String(tr.symbol).toUpperCase()];
      if (pos && pos.avgCost > 0) {
        const pnlPct = ((tr.price - pos.avgCost) / pos.avgCost) * 100;
        extra = `｜持倉 ${pos.shares} 股（${pnlPct >= 0 ? '+' : ''}${fmt(pnlPct, 1)}%）`;
      }
      lines.push(`• <code>${esc(tr.symbol)}</code>｜${esc(tr.label)}：現價 <b>${fmt(tr.price)}</b>（門檻 ${fmt(tr.threshold)}）${esc(extra)}`);
    }
    try {
      await sendFn(chatId, lines.join('\n'));
      plan.store.markAlertsTriggered(ev.triggered);
      if (typeof plan.store.save === 'function') plan.store.save();
      notifiedUsers++;
      totalTriggered += ev.triggered.length;
    } catch (e) {
      console.warn(`[user-tg] 推送提醒給 ${u.username} 失敗:`, e.message);
    }
  }

  return { checkedUsers: users.length, notifiedUsers, totalTriggered };
}

/**
 * 純函式：依使用者個人設定（帳戶規模、風險 %、偏好策略池）格式化專屬三池精選推送。
 */
function formatPersonalizedDigest(user, screenOut) {
  const p = (user && user.profile) || {};
  const equity = Number(p.equity) || 100000;
  const riskPct = Number(p.riskPct) || 1;
  const meta = (screenOut && screenOut.poolMeta) || {};
  const rows = (screenOut && Array.isArray(screenOut.rows)) ? screenOut.rows.slice(0, 5) : [];

  const lines = [
    `<b>🎯 ${esc(user.displayName || user.username)} 專屬策略精選</b>`,
    `策略池：<b>${esc(meta.label || p.defaultPool || '順勢強勢池')}</b>（${esc((p.defaultMarket || 'us').toUpperCase())}）`,
    `風控口徑：帳戶 <b>$${fmt(equity, 0)}</b> × 單筆風險 <b>${fmt(riskPct, 1)}%</b>（上限 $${fmt(equity * riskPct / 100, 0)}）`,
    '',
  ];

  if (!rows.length) {
    lines.push('目前市況下此策略池暫無同時滿足嚴格條件之標的，系統將持續監測。');
    return lines.join('\n');
  }

  for (const r of rows) {
    const uq = r.upsideQuality || {};
    const sm = r.smartMoney || {};
    const entry = Number.isFinite(r.zoneUpper) ? r.zoneUpper : r.price;
    const stop = Number.isFinite(r.zoneStop) ? r.zoneStop : null;
    const sizing = (entry != null && stop != null && entry > stop)
      ? gate.positionSize({ equity, riskPct, entry, stop })
      : null;

    const upStr = uq.effectiveUpsidePct != null ? `空間 ${uq.effectiveUpsidePct >= 0 ? '+' : ''}${fmt(uq.effectiveUpsidePct, 1)}%` : '';
    const zoneStr = (r.zoneLower != null && r.zoneUpper != null) ? `買區 ${fmt(r.zoneLower)}–${fmt(r.zoneUpper)}` : '';
    const stopStr = stop != null ? `止蝕 ${fmt(stop)}` : '';
    const sizeStr = sizing && sizing.shares > 0 ? `建議 <b>${sizing.shares} 股</b>` : '';

    lines.push(
      `• <code>${esc(r.symbol)}</code> $${fmt(r.price)}｜${esc(uq.qualityLabel || '—')}｜${esc(sm.label || '—')}\n`
      + `  ${[esc(upStr), esc(zoneStr), esc(stopStr), sizeStr].filter(Boolean).join(' · ')}`
    );
  }
  lines.push('', '<i>直接回覆代碼（如 NVDA）即可查看完整 K 線與 AI 研報診斷。</i>');
  return lines.join('\n');
}

/**
 * 立即發送單一使用者的專屬策略精選至其綁定的 Telegram Chat ID。
 */
async function sendPersonalizedPoolDigest(user, { analyzer, datasource, sendToChat } = {}) {
  const chatId = String((user && user.profile && user.profile.telegramChatId) || '').trim();
  if (!isValidChatId(chatId)) {
    return { ok: false, code: 'NO_TG_ID', message: '請先於個人設定填入有效的數字 Telegram Chat ID（可於 Bot 輸入 /id 取得）' };
  }
  const p = user.profile || {};
  const strategyPool = p.defaultPool || 'trend';
  const market = p.defaultMarket === 'hk' ? 'hk' : 'us';
  const out = await threePoolScreener.runThreePoolScreen(
    { analyzer, datasource, symbols: poolMod.byMarket(market) },
    { strategyPool, market, excludeImminentEarnings: true, limit: 5 }
  );
  const html = formatPersonalizedDigest(user, out);
  const sendFn = sendToChat || ((cid, text) => telegram.sendMessage(cid, text, { parseMode: 'HTML' }));
  const res = await sendFn(chatId, html);
  if (res && res.ok === false) {
    return { ok: false, code: 'TG_SEND_FAILED', message: res.error || 'Telegram 傳送失敗（請確認已先於 Bot 點擊 /start）' };
  }
  return { ok: true, chatId, count: (out.rows || []).length, pool: strategyPool };
}

/**
 * 依所有已綁定 Telegram 的白名單成員，按各自策略池與風控參數批次推送專屬精選（同池共用掃描結果）。
 */
async function broadcastPersonalizedDigests({ authStore, analyzer, datasource, sendToChat } = {}) {
  const users = authStore.listUsers().filter((u) => u && u.enabled !== false && u.profile && isValidChatId(u.profile.telegramChatId));
  if (!users.length) return { ok: true, sent: 0, failed: 0, total: 0 };

  const sendFn = sendToChat || ((cid, text) => telegram.sendMessage(cid, text, { parseMode: 'HTML' }));
  const poolCache = new Map();
  let sent = 0;
  let failed = 0;

  for (const u of users) {
    const p = u.profile || {};
    const strategyPool = p.defaultPool || 'trend';
    const market = p.defaultMarket === 'hk' ? 'hk' : 'us';
    const key = `${strategyPool}:${market}`;
    try {
      let out = poolCache.get(key);
      if (!out) {
        out = await threePoolScreener.runThreePoolScreen(
          { analyzer, datasource, symbols: poolMod.byMarket(market) },
          { strategyPool, market, excludeImminentEarnings: true, limit: 5 }
        );
        poolCache.set(key, out);
      }
      const html = formatPersonalizedDigest(u, out);
      const res = await sendFn(String(p.telegramChatId).trim(), html);
      if (res && res.ok === false) failed++;
      else sent++;
    } catch {
      failed++;
    }
  }
  return { ok: true, sent, failed, total: users.length };
}

module.exports = {
  isValidChatId,
  checkWebUserAlerts,
  formatPersonalizedDigest,
  sendPersonalizedPoolDigest,
  broadcastPersonalizedDigests,
};
