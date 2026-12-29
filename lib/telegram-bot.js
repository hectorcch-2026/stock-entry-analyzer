'use strict';

/**
 * Telegram 多人雙向對話 Bot（lib/telegram-bot.js）
 * ============================================================
 * 透過 Webhook（POST /api/telegram/webhook）讓多位使用者同時私訊或於群組中：
 *   /start          訂閱每日推介與盤中到價提醒
 *   /stop           取消廣播訂閱（仍可隨時手動查股）
 *   /picks          查詢最近 AI 推介清單
 *   /watch          查詢觀察清單與啟用中的到價提醒
 *   /check <代碼>   查詢即時現價、行動建議、買區／停損／目標與財報倒數
 *   直接輸入代碼    （私訊中直接輸入 AAPL、0700、騰訊 等即可查詢）
 */

const telegram = require('./telegram');
const earningsCalendar = require('./earnings-calendar');

const esc = telegram.escapeHtml;
const fmt = (v, d = 2) => (v == null || !Number.isFinite(Number(v)) ? '—' : Number(v).toFixed(d));

const BOT_COMMANDS = [
  { command: 'start', description: '訂閱每日推介與到價提醒' },
  { command: 'check', description: '查詢個股分析（例：/check AAPL）' },
  { command: 'picks', description: '查看最新 AI 推介清單' },
  { command: 'watch', description: '查看觀察清單與到價提醒' },
  { command: 'stop', description: '取消廣播推播訂閱' },
  { command: 'help', description: '指令說明' },
];

function helpMessage() {
  return [
    '<b>📈 股票量化分析助手（多人互動版）</b>',
    '',
    '• <b>直接傳股票代碼或中文名</b>：例如 <code>AAPL</code>、<code>NVDA</code>、<code>0700</code>、<code>騰訊</code>',
    '• <code>/check AAPL</code> — 查現價、行動建議、買區／停損／目標與財報倒數',
    '• <code>/picks</code> — 查看最新 AI 選股推介紀錄',
    '• <code>/watch</code> — 查看觀察清單與到價提醒',
    '• <code>/start</code> — 訂閱每日推介與到價推播',
    '• <code>/stop</code> — 取消推播訂閱',
  ].join('\n');
}

function formatAnalyzeReply(data) {
  const m = data.meta || {};
  const ap = data.actionPlan || {};
  const lv = ap.levels || {};
  const ea = data.earnings || {};
  const arrow = (m.changePercent || 0) >= 0 ? '🔴' : '🟢';
  const chgStr = m.changePercent != null
    ? `${m.changePercent >= 0 ? '+' : ''}${fmt(m.changePercent, 2)}%`
    : '—';

  const lines = [
    `${arrow} <b>${esc(m.name || m.shortName || m.symbol || '')}</b>（<code>${esc(m.symbol || '')}</code>）`,
    `現價：<b>${fmt(m.price)} ${esc(m.currency || '')}</b>　${chgStr}`,
  ];

  if (ap.ok && ap.actionLabel) {
    lines.push(`結論：<b>${esc(ap.actionLabel)}</b>` + (typeof data.score === 'number' ? `（評分 ${fmt(data.score, 0)}）` : ''));
    if (ap.oneLineSummary) lines.push(esc(ap.oneLineSummary));
  }

  if (lv.entryLower != null && lv.entryUpper != null) {
    lines.push(`• 建議進場：<code>${fmt(lv.entryLower)} – ${fmt(lv.entryUpper)}</code>`);
  }
  if (lv.stop != null) {
    lines.push(`• 防守停損：<code>${fmt(lv.stop)}</code>` + (lv.stopDistancePct != null ? `（-${fmt(lv.stopDistancePct, 1)}%）` : ''));
  }
  if (lv.target != null) {
    lines.push(`• 目標價位：<code>${fmt(lv.target)}</code>` + (lv.upsidePct != null ? `（+${fmt(lv.upsidePct, 1)}%）` : ''));
  }
  const rr = lv.riskRewardAtPrice != null ? lv.riskRewardAtPrice : lv.riskReward;
  if (rr != null) lines.push(`• 盈虧比：<b>${fmt(rr, 2)} : 1</b>`);

  if (ea.available && ea.nextDate) {
    const cd = ea.tradingDaysUntil != null && ea.tradingDaysUntil >= 0
      ? `（倒數 ${ea.tradingDaysUntil} 交易日）` : '';
    lines.push(`📅 下次財報：<b>${esc(ea.nextDate)}</b>${cd}${ea.estimated ? ' <i>推算</i>' : ''}`);
  }
  if (ea.exDividendDate) {
    lines.push(`💰 除息日：${esc(ea.exDividendDate)}`);
  }

  return lines.join('\n');
}

/**
 * 處理單一 Telegram Update（Webhook / Polling 共用）。
 */
async function handleUpdate(update, deps = {}) {
  const msg = update && (update.message || update.edited_message);
  if (!msg || !msg.chat || !msg.text) return { handled: false, reason: 'NO_TEXT' };

  const chatId = String(msg.chat.id);
  const chatType = msg.chat.type || 'private';
  const rawText = String(msg.text || '').trim();
  if (!rawText) return { handled: false, reason: 'EMPTY' };

  const sendReply = deps.sendReply || ((text) => telegram.sendText(text, { chatId }));

  if (!telegram.isAllowedUser(chatId)) {
    await sendReply('⛔ 此機器人目前僅限授權名單使用。');
    return { handled: true, command: 'denied', chatId };
  }

  // 解析指令（支援 /cmd@botname 形式）
  const cmdMatch = /^\/([a-zA-Z0-9_]+)(?:@[a-zA-Z0-9_]+)?(?:\s+([\s\S]+))?$/.exec(rawText);
  if (cmdMatch) {
    const cmd = cmdMatch[1].toLowerCase();
    const arg = (cmdMatch[2] || '').trim();

    if (cmd === 'start') {
      const name = [msg.from && msg.from.first_name, msg.from && msg.from.last_name].filter(Boolean).join(' ')
        || msg.chat.title || '';
      const sub = telegram.addSubscriber(chatId, {
        name,
        username: (msg.from && msg.from.username) || '',
        type: chatType,
      });
      await sendReply(
        `✅ <b>已訂閱股票通知</b>（目前共 ${sub.count || 1} 位訂閱者）\n`
        + `你的 Chat ID：<code>${esc(chatId)}</code>\n\n`
        + helpMessage()
      );
      return { handled: true, command: 'start', chatId };
    }

    if (cmd === 'stop') {
      telegram.removeSubscriber(chatId);
      await sendReply('🔕 已取消自動推播訂閱（你仍可隨時傳代碼向我查股；傳 /start 可重新訂閱）。');
      return { handled: true, command: 'stop', chatId };
    }

    if (cmd === 'help') {
      await sendReply(helpMessage());
      return { handled: true, command: 'help', chatId };
    }

    if (cmd === 'picks') {
      const recs = deps.trackerStore && typeof deps.trackerStore.list === 'function'
        ? deps.trackerStore.list({ limit: 8 })
        : [];
      if (!recs.length) {
        await sendReply('目前帳本尚無近期推介紀錄。');
        return { handled: true, command: 'picks', chatId };
      }
      const lines = ['<b>🎯 最新 AI 推介紀錄</b>'];
      for (const r of recs) {
        lines.push(`• <code>${esc(r.symbol)}</code>｜${esc(r.pickDate || '')}｜買區 ${fmt(r.buyLow)}–${fmt(r.buyHigh)}｜停損 ${fmt(r.stopPrice)}（${esc(r.status || '')}）`);
      }
      await sendReply(lines.join('\n'));
      return { handled: true, command: 'picks', chatId };
    }

    if (cmd === 'watch') {
      const items = deps.watchStore && typeof deps.watchStore.list === 'function'
        ? deps.watchStore.list()
        : [];
      if (!items.length) {
        await sendReply('目前觀察清單是空的。');
        return { handled: true, command: 'watch', chatId };
      }
      const lines = [`<b>★ 觀察清單（共 ${items.length} 檔）</b>`];
      for (const it of items.slice(0, 15)) {
        const bits = [];
        if (it.position && it.position.shares > 0) bits.push(`持倉 ${it.position.shares} 股`);
        if (it.alert && it.alert.enabled !== false) {
          const a = it.alert;
          if (a.buyBelow) bits.push(`低吸≤${a.buyBelow}`);
          if (a.stopBelow) bits.push(`停損≤${a.stopBelow}`);
          if (a.takeAbove) bits.push(`停利≥${a.takeAbove}`);
        }
        lines.push(`• <code>${esc(it.symbol)}</code> ${esc(it.name || '')}` + (bits.length ? ` — ${esc(bits.join(' / '))}` : ''));
      }
      await sendReply(lines.join('\n'));
      return { handled: true, command: 'watch', chatId };
    }

    if (cmd === 'check' || cmd === 's' || cmd === 'q') {
      if (!arg) {
        await sendReply('請輸入股票代碼，例如：<code>/check AAPL</code> 或 <code>/check 0700</code>');
        return { handled: true, command: 'check_empty', chatId };
      }
      return handleStockQuery(arg, chatId, deps, sendReply);
    }

    await sendReply('不認識的指令，請傳 /help 查看可用功能。');
    return { handled: true, command: 'unknown', chatId };
  }

  // 群組內不打擾一般聊天（除非明確用 /check 等指令）；私訊中直接輸入代碼／名稱即查詢
  if (chatType !== 'private') return { handled: false, reason: 'GROUP_CHAT_IGNORED' };
  if (rawText.length > 24) {
    await sendReply('請直接輸入股票代碼（如 <code>AAPL</code>、<code>0700</code>）或傳 /help 查看指令。');
    return { handled: true, command: 'too_long', chatId };
  }
  return handleStockQuery(rawText, chatId, deps, sendReply);
}

async function handleStockQuery(query, chatId, deps, sendReply) {
  try {
    if (!deps.resolveSymbol || !deps.analyzer) {
      await sendReply('⚠️ 伺服器分析模組未就緒，請稍後再試。');
      return { handled: true, command: 'check_err', chatId };
    }
    const resolved = await deps.resolveSymbol(query);
    const earnPromise = Promise.race([
      earningsCalendar.getUpcoming(resolved.symbol).catch(() => null),
      new Promise((r) => setTimeout(() => r(null), 2500)),
    ]);
    const data = await deps.analyzer.analyze(resolved.symbol);
    data.earnings = await earnPromise;
    if (typeof deps.buildActionPlan === 'function') {
      data.actionPlan = deps.buildActionPlan(data, null, data.earnings);
    }
    await sendReply(formatAnalyzeReply(data));
    return { handled: true, command: 'check', symbol: resolved.symbol, chatId };
  } catch (e) {
    await sendReply(`⚠️ 查無「${esc(query)}」或行情暫時不可用：${esc(e.message || '請稍後再試')}`);
    return { handled: true, command: 'check_fail', chatId };
  }
}

async function registerBotMenu() {
  const cfg = telegram.loadConfig();
  if (!cfg.token) return { ok: false, error: '未設定 TELEGRAM_BOT_TOKEN' };
  const res = await fetch(`https://api.telegram.org/bot${cfg.token}/setMyCommands`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ commands: BOT_COMMANDS }),
    signal: AbortSignal.timeout(10000),
  });
  return res.json();
}

async function setWebhook(webhookUrl, secretToken) {
  const cfg = telegram.loadConfig();
  if (!cfg.token) return { ok: false, error: '未設定 TELEGRAM_BOT_TOKEN' };
  const body = { url: webhookUrl, allowed_updates: ['message'] };
  if (secretToken) body.secret_token = secretToken;
  const res = await fetch(`https://api.telegram.org/bot${cfg.token}/setWebhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });
  return res.json();
}

module.exports = {
  handleUpdate,
  formatAnalyzeReply,
  helpMessage,
  registerBotMenu,
  setWebhook,
  BOT_COMMANDS,
};
