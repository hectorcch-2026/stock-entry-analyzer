'use strict';

/**
 * Telegram 通知模組
 *
 * 設定方式（環境變數 / config.json）：
 *   TELEGRAM_BOT_TOKEN   - BotFather 取得的 token
 *   TELEGRAM_CHAT_ID     - 接收訊息的 chat id
 *
 * 未設定時，模組進入「模擬模式」：不實際發送，僅回傳將發送的內容，
 * 讓前端仍可完整驗證通知流程。
 */

const fs = require('fs');
const path = require('path');
const { readJsonSafe, writeJsonAtomic } = require('./json-store');

function resolveSubscribersFile() {
  const fromEnv = String(process.env.TELEGRAM_SUBSCRIBERS_FILE || '').trim();
  if (fromEnv) return fromEnv;
  return path.join(__dirname, '..', 'data', 'telegram-subscribers.json');
}

function parseChatIds(raw) {
  if (!raw) return [];
  const arr = Array.isArray(raw) ? raw : String(raw).split(/[\s,;]+/);
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    const id = String(item == null ? '' : item).trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function listSubscribers() {
  const raw = readJsonSafe(resolveSubscribersFile(), { subscribers: [] });
  return Array.isArray(raw && raw.subscribers) ? raw.subscribers : [];
}

function addSubscriber(chatId, meta = {}) {
  const id = String(chatId == null ? '' : chatId).trim();
  if (!id) return { ok: false, reason: 'EMPTY_CHAT_ID' };
  const file = resolveSubscribersFile();
  const list = listSubscribers();
  const idx = list.findIndex((s) => String(s.chatId) === id);
  const entry = {
    chatId: id,
    name: String(meta.name || '').trim().slice(0, 80) || null,
    username: String(meta.username || '').trim().slice(0, 60) || null,
    type: String(meta.type || 'private').slice(0, 20),
    subscribedAt: idx >= 0 && list[idx].subscribedAt ? list[idx].subscribedAt : new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  if (idx >= 0) list[idx] = entry;
  else list.push(entry);
  writeJsonAtomic(file, { updatedAt: new Date().toISOString(), subscribers: list });
  return { ok: true, added: idx < 0, subscriber: entry, count: list.length };
}

function removeSubscriber(chatId) {
  const id = String(chatId == null ? '' : chatId).trim();
  if (!id) return { ok: false, removed: false };
  const file = resolveSubscribersFile();
  const list = listSubscribers();
  const next = list.filter((s) => String(s.chatId) !== id);
  if (next.length === list.length) return { ok: true, removed: false, count: next.length };
  writeJsonAtomic(file, { updatedAt: new Date().toISOString(), subscribers: next });
  return { ok: true, removed: true, count: next.length };
}

function isAllowedUser(chatId) {
  const allowRaw = process.env.TELEGRAM_ALLOWED_USERS || '';
  const allowList = parseChatIds(allowRaw);
  if (!allowList.length) return true;
  return allowList.includes(String(chatId == null ? '' : chatId).trim());
}

function loadConfig() {
  const cfg = {
    token: process.env.TELEGRAM_BOT_TOKEN || '',
    chatId: process.env.TELEGRAM_CHAT_ID || '',
  };
  try {
    const p = path.join(__dirname, '..', 'config.json');
    if (fs.existsSync(p)) {
      const j = JSON.parse(fs.readFileSync(p, 'utf8'));
      const t = j.telegram || {};
      cfg.token = cfg.token || t.botToken || '';
      cfg.chatId = cfg.chatId || t.chatId || '';
    }
  } catch { /* 忽略設定檔錯誤 */ }
  const envIds = parseChatIds(cfg.chatId);
  const subIds = listSubscribers().map((s) => s.chatId);
  cfg.chatIds = parseChatIds([...envIds, ...subIds]);
  if (!cfg.chatId && cfg.chatIds.length) cfg.chatId = cfg.chatIds[0];
  return cfg;
}

function isConfigured() {
  const c = loadConfig();
  return Boolean(c.token && c.chatIds.length > 0);
}

/** 產生價格異動 + 新聞的通知文本 */
function buildMessage({ symbol, name, price, changePercent, currency, signals, news }) {
  const arrow = changePercent >= 0 ? '🔴' : '🟢'; // 紅漲綠跌（華人習慣）
  const f = (v, d = 2) => (v == null ? '—' : Number(v).toFixed(d));
  const lines = [];

  // 注意：parse_mode 為 HTML，所有動態文字都必須轉義。
  // 公司名常含 & 或 <（AT&T、H&M、SK Hynix <holdings>…），
  // 未轉義會被 Telegram 當成標籤而整則訊息發送失敗（400 can't parse entities）。
  const safeName = escapeHtml(name || symbol || '');
  const safeSymbol = escapeHtml(symbol || '');
  const safeCur = escapeHtml(currency || '');

  lines.push(`${arrow} <b>${safeName}</b>（${safeSymbol}）`);
  lines.push(`現價：<b>${f(price)} ${safeCur}</b>　${changePercent >= 0 ? '+' : ''}${f(changePercent)}%`);

  if (signals) {
    if (signals.buyZone) lines.push(`建議買入區間：${f(signals.buyZone.lower)} ~ ${f(signals.buyZone.upper)}`);
    if (signals.verdictLabel) lines.push(`技術面評分：${f(signals.score, 1)}/100（${escapeHtml(signals.verdictLabel)}）`);
    if (signals.probUp20 != null) lines.push(`20 日上漲機率：${(signals.probUp20 * 100).toFixed(1)}%`);
  }

  if (Array.isArray(news) && news.length) {
    lines.push('');
    lines.push('📰 相關新聞：');
    for (const n of news.slice(0, 3)) {
      // href 內的 & 也需轉義，否則部分網址會被截斷
      const href = escapeHtml(n.link || '');
      const title = escapeHtml(n.title || '');
      lines.push(href ? `• <a href="${href}">${title}</a>` : `• ${title}`);
    }
  }

  lines.push('');
  lines.push(`<i>更新時間：${new Date().toLocaleString('zh-TW', { timeZone: 'Asia/Hong_Kong' })}</i>`);
  return lines.join('\n');
}

function escapeHtml(s = '') {
  return String(s)
    .replace(/&/g, '&amp;')   // 必須最先，否則後面產生的 & 會被重複轉義
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * 發送通知
 * @returns {Promise<{ok:boolean, mode:string, message:string, error?:string}>}
 */
async function send(payload) {
  return sendText(buildMessage(payload));
}

/**
 * 直接發送一段已組好的 HTML 文本。
 *
 * 為什麼要把「組訊息」與「送出」拆開：
 *   `send()` 只能發「單一個股」那種固定版型。每日推介摘要需要
 *   自己排版（多檔股票、區間、累計損益），硬塞進 buildMessage
 *   會讓那邊長出一堆 if，而單股通知也會跟著變複雜。
 *
 *   拆開之後，逾時、錯誤分類、模擬模式這些**容易寫錯一次**的部分
 *   仍然只有一份，新功能不必重寫一遍網路邏輯。
 *
 * @param {string} text 已轉義的 Telegram HTML
 */
async function sendTextOne(token, chatId, text, replyMarkup) {
  try {
    const payload = {
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    };
    if (replyMarkup) payload.reply_markup = replyMarkup;
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(12000),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || j.ok === false) {
      if (res.status === 403 && /blocked|deactivated|kicked/i.test(j.description || '')) {
        try { removeSubscriber(chatId); } catch {}
      }
      return {
        ok: false, mode: 'telegram', chatId, message: text,
        error: j.description || `HTTP ${res.status}`,
        httpStatus: res.status,
        errorCode: typeof j.error_code === 'number' ? j.error_code : null,
        retryAfter: j.parameters && Number.isFinite(Number(j.parameters.retry_after))
          ? Number(j.parameters.retry_after)
          : null,
        hint: /parse entities/i.test(j.description || '')
          ? '訊息含 Telegram HTML 無法解析的字元；已對文字做轉義，若仍失敗請回報。'
          : undefined,
      };
    }
    return { ok: true, mode: 'telegram', chatId, message: text };
  } catch (e) {
    const blocked = /fetch failed|timeout|aborted|ENOTFOUND|ECONNREFUSED|ECONNRESET|EAI_AGAIN|UND_ERR/i.test(
      `${e.message} ${e.cause?.code || ''} ${e.name || ''}`
    );
    return {
      ok: false,
      mode: 'telegram',
      chatId,
      message: text,
      error: e.message,
      httpStatus: null,
      errorCode: null,
      retryAfter: null,
      networkError: blocked ? 'egress_blocked' : 'network',
      hint: blocked
        ? '此執行環境無法連線到 api.telegram.org（出站網路被限制）。通知功能需在可直連 Telegram 的主機上執行；重點訊息已顯示在上方，可直接複製。'
        : undefined,
    };
  }
}

async function sendText(text, opts = {}) {
  const cfg = loadConfig();
  const targets = opts && opts.chatId
    ? parseChatIds(opts.chatId)
    : cfg.chatIds;

  if (!cfg.token || !targets.length) {
    return {
      ok: true,
      mode: 'simulated',
      message: text,
      hint: '尚未設定 TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID（或尚無訂閱者），訊息僅在本地模擬產生，未實際發送。',
    };
  }

  const replyMarkup = (opts && opts.replyMarkup) || null;
  if (targets.length === 1) {
    return sendTextOne(cfg.token, targets[0], text, replyMarkup);
  }

  const results = await Promise.all(targets.map((cid) => sendTextOne(cfg.token, cid, text, replyMarkup)));
  const delivered = results.filter((r) => r.ok).length;
  const failed = results.length - delivered;
  const firstFail = results.find((r) => !r.ok);
  return {
    ok: delivered > 0,
    mode: 'telegram',
    message: text,
    delivered,
    failed,
    total: results.length,
    error: delivered === 0 && firstFail ? firstFail.error : undefined,
    httpStatus: delivered === 0 && firstFail ? firstFail.httpStatus : 200,
    errorCode: delivered === 0 && firstFail ? firstFail.errorCode : null,
    results,
  };
}

/**
 * 發送一張圖片（配合說明文字）。
 *
 * 用 multipart/form-data 直接上傳 PNG，而不是先上傳取得 file_id：
 *   · 我們每天只發少量圖，重複利用率低，換取「不必管理 file_id 快取」的簡單；
 *   · 圖片只有幾 KB，上傳成本可忽略。
 *
 * caption 同樣走 HTML，所以**必須**與文字訊息用同一套轉義。
 * 這裡不自己轉義，而是要求呼叫端傳已轉義的字串——
 * 理由與 sendText 相同：轉義只該有一份實作。
 *
 * @param {Buffer} pngBuffer PNG 內容
 * @param {string} [caption] 已轉義的圖說（上限 1024 字元，Telegram 限制）
 * @returns {Promise<{ok:boolean, mode:string, error?:string, skipped?:boolean}>}
 */
async function sendPhotoOne(token, chatId, pngBuffer, cap, replyMarkup) {
  try {
    const form = new FormData();
    form.append('chat_id', chatId);
    if (cap) {
      form.append('caption', cap);
      form.append('parse_mode', 'HTML');
    }
    if (replyMarkup) {
      form.append('reply_markup', JSON.stringify(replyMarkup));
    }
    form.append('photo', new Blob([pngBuffer], { type: 'image/png' }), 'chart.png');

    const res = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(20000),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || j.ok === false) {
      if (res.status === 403 && /blocked|deactivated|kicked/i.test(j.description || '')) {
        try { removeSubscriber(chatId); } catch {}
      }
      return {
        ok: false,
        mode: 'telegram',
        chatId,
        error: j.description || `HTTP ${res.status}`,
        httpStatus: res.status,
        errorCode: typeof j.error_code === 'number' ? j.error_code : null,
        retryAfter: j.parameters && Number.isFinite(Number(j.parameters.retry_after))
          ? Number(j.parameters.retry_after)
          : null,
      };
    }
    return { ok: true, mode: 'telegram', chatId };
  } catch (e) {
    const blocked = /fetch failed|timeout|aborted|ENOTFOUND|ECONNREFUSED|ECONNRESET|EAI_AGAIN|UND_ERR/i.test(
      `${e.message} ${e.cause?.code || ''} ${e.name || ''}`
    );
    return {
      ok: false,
      mode: 'telegram',
      chatId,
      error: e.message,
      httpStatus: null,
      errorCode: null,
      retryAfter: null,
      networkError: blocked ? 'egress_blocked' : 'network',
      hint: blocked ? '此執行環境無法連線到 api.telegram.org（出站網路被限制）。' : undefined,
    };
  }
}

async function sendPhoto(pngBuffer, caption, opts = {}) {
  const cfg = loadConfig();
  const targets = opts && opts.chatId
    ? parseChatIds(opts.chatId)
    : cfg.chatIds;

  if (!cfg.token || !targets.length) {
    return {
      ok: true,
      mode: 'simulated',
      skipped: true,
      hint: '尚未設定 Telegram，圖片僅在本地產生，未實際發送。',
    };
  }

  if (!Buffer.isBuffer(pngBuffer) || !pngBuffer.length) {
    return { ok: false, mode: 'telegram', error: '圖片內容為空' };
  }

  let cap = String(caption || '');
  if (cap.length > 1024) cap = `${cap.slice(0, 1010)}…（略）`;

  const replyMarkup = (opts && opts.replyMarkup) || null;
  if (targets.length === 1) {
    return sendPhotoOne(cfg.token, targets[0], pngBuffer, cap, replyMarkup);
  }

  const results = await Promise.all(targets.map((cid) => sendPhotoOne(cfg.token, cid, pngBuffer, cap, replyMarkup)));
  const delivered = results.filter((r) => r.ok).length;
  const firstFail = results.find((r) => !r.ok);
  return {
    ok: delivered > 0,
    mode: 'telegram',
    delivered,
    failed: results.length - delivered,
    total: results.length,
    error: delivered === 0 && firstFail ? firstFail.error : undefined,
    results,
  };
}

async function answerCallbackQuery(callbackQueryId, text = '') {
  const cfg = loadConfig();
  if (!cfg.token || !callbackQueryId) return { ok: false };
  try {
    const res = await fetch(`https://api.telegram.org/bot${cfg.token}/answerCallbackQuery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        callback_query_id: String(callbackQueryId),
        text: text ? String(text).slice(0, 180) : undefined,
      }),
      signal: AbortSignal.timeout(8000),
    });
    return res.json().catch(() => ({ ok: res.ok }));
  } catch {
    return { ok: false };
  }
}

async function sendChatAction(chatId, action = 'typing') {
  const cfg = loadConfig();
  if (!cfg.token || !chatId) return;
  try {
    await fetch(`https://api.telegram.org/bot${cfg.token}/sendChatAction`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: String(chatId), action }),
      signal: AbortSignal.timeout(5000),
    });
  } catch { /* 非關鍵提示，忽略錯誤 */ }
}

module.exports = {
  send, sendText, sendMessage: sendText, sendPhoto,
  answerCallbackQuery, sendChatAction,
  isConfigured, buildMessage, loadConfig, escapeHtml,
  parseChatIds, listSubscribers, addSubscriber, removeSubscriber, isAllowedUser,
};
