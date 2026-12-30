'use strict';

/**
 * Telegram 多人雙向互動看盤助手（lib/telegram-bot.js）
 * ============================================================
 * 四大實戰能力：
 *   1. 查股回傳 K 線 PNG 圖（含買區／停損／目標標線）＋ 4 顆互動按鈕
 *      （一鍵套用到價提醒、SEC 財報與 FCF、AI 多空診斷、近期新聞 AI）
 *   2. 依 Telegram chatId 隔離的個人持倉與到價提醒（/my /alert /buy /del）
 *   3. 戰情快報（/market /news /picks）＋ 盤中自動到價／財報倒數私訊預警
 *   4. 自然語言 AI 問股（先取後端真實數據，再由 LLM 整理回覆，不編造價格）
 */

const telegram = require('./telegram');
const userStore = require('./telegram-user-store');
const earningsCalendar = require('./earnings-calendar');
const candleChart = require('./candle-chart');
const macro = require('./macro');
const fomc = require('./fomc');
const marketThermometer = require('./market-thermometer');
const indexConfluence = require('./index-confluence');
const rrgService = require('./rrg-service');
const rrg = require('./rrg');
const quoteBatch = require('./quote-batch');
const datasource = require('./datasource');
const newsHub = require('./news-hub');
const newsDigest = require('./news-digest');
const insightSignals = require('./insight-signals');
const threePoolScreener = require('./three-pool-screener');
const poolMod = require('./pool');
const llm = require('./llm');
const alias = require('./alias');

const esc = telegram.escapeHtml;
const fmt = (v, d = 2) => (v == null || !Number.isFinite(Number(v)) ? '—' : Number(v).toFixed(d));
const fmtUsd = (v) => {
  if (v == null || !Number.isFinite(Number(v))) return '—';
  const a = Math.abs(v);
  if (a >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  return fmt(v, 0);
};

const BOT_COMMANDS = [
  { command: 'start', description: '訂閱每日推介與盤中預警' },
  { command: 'check', description: '查股附 K 線圖（例：/check AAPL）' },
  { command: 'my', description: '我的個人持倉浮盈與到價提醒' },
  { command: 'alert', description: '設個人提醒（例：/alert AAPL <=210）' },
  { command: 'buy', description: '記個人持倉（例：/buy AAPL 50 215）' },
  { command: 'del', description: '移除個人追蹤（例：/del AAPL）' },
  { command: 'market', description: '大盤溫度計、共振分與領先版塊' },
  { command: 'news', description: '今日市場頭條 AI 擇要' },
  { command: 'picks', description: '查看最新 AI 推介清單' },
  { command: 'watch', description: '查看網站觀察清單' },
  { command: 'stop', description: '取消自動廣播訂閱' },
  { command: 'help', description: '完整指令與自然語言用法' },
];

function helpMessage() {
  return [
    '<b>📈 股票量化分析助手（全功能互動版）</b>',
    '',
    '<b>🔍 查股與問答</b>',
    '• 直接傳代碼或名稱：<code>AAPL</code>、<code>0700</code>、<code>騰訊</code>（附 K 線圖＋按鈕）',
    '• 直接用中文發問：例如「比較 NVDA 和 AMD 誰盈虧比好？」「現在哪個版塊最強？」',
    '',
    '<b>💼 個人持倉與專屬提醒（每人獨立）</b>',
    '• <code>/my</code> — 查看個人持倉即時浮盈＋到價提醒',
    '• <code>/alert AAPL &lt;=210</code> 或 <code>/alert NVDA &gt;=150</code>',
    '• <code>/alert AAPL 210 198 245</code> — 一次設低吸／停損／停利',
    '• <code>/buy AAPL 50 215</code> — 記錄持倉 50 股、均價 215',
    '• <code>/del AAPL</code> — 移除個人清單項目',
    '',
    '<b>🌐 大盤戰情與訂閱</b>',
    '• <code>/market</code> — 大盤溫度計＋指數共振＋FOMC＋領先版塊',
    '• <code>/news</code> — 今日市場頭條 AI 擇要',
    '• <code>/picks</code> — 三池策略精選｜<code>/watch</code> — 網站觀察清單',
    '• <code>/id</code> — 取得你的個人 Chat ID（用於網頁個人設定綁定）',
    '• <code>/start</code> 訂閱推播｜<code>/stop</code> 取消訂閱',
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

const QUESTION_BANK = [
  { id: 'veto', text: '為什麼被風控否決？該等什麼條件？', match: (d) => !!(d.actionPlan && d.actionPlan.vetoed) },
  { id: 'earn', text: '財報將近，適合續抱還是先控倉？', match: (d) => !!(d.earnings && d.earnings.available && d.earnings.tradingDaysUntil != null && d.earnings.tradingDaysUntil <= 15) },
  { id: 'pullback', text: '現在偏離買區，該等哪個回檔價位？', match: (d) => !!(d.actionPlan && d.actionPlan.caveats && d.actionPlan.caveats.some((c) => c.includes('高於建議進場'))) },
  { id: 'risk', text: '這檔現在最大的下行風險是什麼？', match: () => true },
  { id: 'split', text: '如果想分批建倉，價位與停損怎麼配？', match: () => true },
  { id: 'support', text: '關鍵支撐跌破時該怎麼應對？', match: () => true },
  { id: 'fcf', text: '財報體質、現金流與負債安全嗎？', match: (d) => !/\.HK$/i.test((d.meta && d.meta.symbol) || '') },
  { id: 'sector', text: '放回大盤與版塊輪動看，這檔算強勢嗎？', match: () => true },
  { id: 'horizon', text: '目前型態偏短線波段還是中長線佈局？', match: () => true },
];

/** 依個股當下狀態動態挑選 2 題隨機延伸問題（優先帶入命中情境題） */
function pickFollowupQuestions(data, count = 2, rng = Math.random) {
  const priority = QUESTION_BANK.filter((q) => q.id === 'veto' || q.id === 'earn' || q.id === 'pullback')
    .filter((q) => q.match(data || {}));
  const general = QUESTION_BANK.filter((q) => q.id !== 'veto' && q.id !== 'earn' && q.id !== 'pullback')
    .filter((q) => q.match(data || {}));

  const shuffle = (arr) => {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      const tmp = a[i]; a[i] = a[j]; a[j] = tmp;
    }
    return a;
  };

  const out = [];
  for (const q of shuffle(priority)) {
    if (out.length >= count) break;
    out.push(q);
  }
  for (const q of shuffle(general)) {
    if (out.length >= count) break;
    out.push(q);
  }
  return out;
}

function buildStockKeyboard(data) {
  const sym = String((data.meta && data.meta.symbol) || '').toUpperCase();
  if (!sym) return null;
  const lv = (data.actionPlan && data.actionPlan.levels) || {};
  const b = lv.entryUpper != null ? Number(lv.entryUpper).toFixed(2) : '';
  const s = lv.stop != null ? Number(lv.stop).toFixed(2) : '';
  const t = lv.target != null ? Number(lv.target).toFixed(2) : '';
  // Telegram callback_data 上限 64 bytes
  const alertCb = `act:alert:${sym}:${b}:${s}:${t}`.slice(0, 64);

  const rows = [
    [
      { text: '🔔 一鍵設到價提醒', callback_data: alertCb },
      { text: '🏢 財報與 FCF', callback_data: `act:fin:${sym}` },
    ],
    [
      { text: '⚖️ AI 多空診斷', callback_data: `act:ai:${sym}` },
      { text: '📰 近期新聞 AI', callback_data: `act:news:${sym}` },
    ],
  ];

  // 動態隨機生成 2 個與該股當下狀態相關的延伸問題按鈕
  const qs = pickFollowupQuestions(data, 2);
  for (const q of qs) {
    rows.push([{ text: `💬 ${q.text}`, callback_data: `act:q:${sym}:${q.id}` }]);
  }

  return { inline_keyboard: rows };
}

/** 解析 /alert 參數：支援 `AAPL <=210`、`AAPL >=250` 或 `AAPL 210 198 245` */
function parseAlertArgs(argStr) {
  const parts = String(argStr || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length < 2) return null;
  const symbol = parts[0].toUpperCase();
  const rest = parts.slice(1);

  if (rest.length === 1) {
    const m = /^(<=|<|>=|>)?\s*(\d+(?:\.\d+)?)$/.exec(rest[0]);
    if (!m) return null;
    const op = m[1] || '<=';
    const val = Number(m[2]);
    if (!Number.isFinite(val) || val <= 0) return null;
    if (op === '>=' || op === '>') return { symbol, alert: { takeAbove: val, enabled: true } };
    return { symbol, alert: { buyBelow: val, enabled: true } };
  }

  const nums = rest.map((x) => Number(x.replace(/^[<>]=?/, '')));
  if (nums.some((n) => !Number.isFinite(n) || n <= 0)) return null;
  const alert = { enabled: true };
  if (nums[0]) alert.buyBelow = nums[0];
  if (nums[1]) alert.stopBelow = nums[1];
  if (nums[2]) alert.takeAbove = nums[2];
  return { symbol, alert };
}

/** 從自然語言提問中擷取最多 3 檔股票代碼／中文別名 */
function extractQuerySymbols(text) {
  const found = [];
  const seen = new Set();
  const add = (s) => {
    const k = String(s || '').trim().toUpperCase();
    if (!k || seen.has(k) || found.length >= 3) return;
    seen.add(k);
    found.push(k);
  };

  // 1) 港股數字代碼（0700 / 0700.HK / 9988）
  for (const m of String(text || '').matchAll(/\b(\d{4,5})(?:\.HK)?\b/gi)) {
    const digits = m[1].replace(/^0+/, '') || '0';
    const pad = digits.length <= 4 ? digits.padStart(4, '0') : digits.padStart(5, '0');
    add(pad + '.HK');
  }
  // 2) 美股代碼（排除常見英文停用詞）
  const STOP = new Set(['AI', 'FCF', 'ROE', 'EPS', 'PE', 'PB', 'RSI', 'MA', 'EMA', 'ATR', 'VCP', 'RRG', 'VIX', 'USD', 'HKD', 'ETF', 'SEC', 'FED', 'FOMC', 'CPI', 'GDP', 'OK', 'VS', 'AND', 'OR', 'THE', 'FOR', 'BUY', 'SELL']);
  for (const m of String(text || '').matchAll(/\b([A-Z]{2,5}(?:\.[A-Z])?)\b/g)) {
    if (!STOP.has(m[1])) add(m[1]);
  }
  // 3) 常見中文別名（從 lib/alias.js 反查）
  if (alias.hasChinese(text)) {
    const zhWords = String(text).match(/[\u4e00-\u9fff]{2,6}/g) || [];
    for (const w of zhWords) {
      const sug = alias.suggestions(w);
      if (sug && sug.length && sug[0].symbol) add(sug[0].symbol);
    }
  }
  return found;
}

/** 判斷是否為自然語言提問（非單純代碼輸入） */
function isNaturalLanguageQuestion(text) {
  const s = String(text || '').trim();
  if (s.length > 16) return true;
  if (/[？?嗎呢吧誰哪怎麼比較建議分析目前現在]/.test(s)) return true;
  if (/\s+/.test(s) && s.split(/\s+/).length >= 3) return true;
  return false;
}

/* ============================================================
   互動按鈕回調處理（callback_query）
   ============================================================ */
async function handleCallbackQuery(cb, deps = {}) {
  const chatId = cb && cb.message && cb.message.chat ? String(cb.message.chat.id) : null;
  const dataStr = String((cb && cb.data) || '');
  if (!chatId || !dataStr) return { handled: false };

  const sendReply = deps.sendReply || ((text, opts) => telegram.sendText(text, Object.assign({ chatId }, opts)));
  if (cb.id && !deps.skipAnswer) {
    telegram.answerCallbackQuery(cb.id, '處理中…').catch(() => {});
  }

  if (!telegram.isAllowedUser(chatId)) {
    await sendReply('⛔ 此機器人目前僅限授權名單使用。');
    return { handled: true, action: 'denied', chatId };
  }

  const parts = dataStr.split(':');
  if (parts[0] !== 'act' || parts.length < 3) return { handled: false };
  const act = parts[1];
  const sym = String(parts[2] || '').toUpperCase();

  if (act === 'alert') {
    const buyBelow = Number(parts[3]) || null;
    const stopBelow = Number(parts[4]) || null;
    const takeAbove = Number(parts[5]) || null;
    if (!buyBelow && !stopBelow && !takeAbove) {
      await sendReply(`⚠️ <code>${esc(sym)}</code> 目前沒有可套用的建議價位，可用 <code>/alert ${esc(sym)} &lt;=價位</code> 手動設定。`);
      return { handled: true, action: 'alert_empty', chatId };
    }
    userStore.upsertItem(chatId, sym, {
      alert: { buyBelow, stopBelow, takeAbove, enabled: true },
    });
    const bits = [];
    if (buyBelow) bits.push(`低吸 ≤ ${buyBelow}`);
    if (stopBelow) bits.push(`停損 ≤ ${stopBelow}`);
    if (takeAbove) bits.push(`停利 ≥ ${takeAbove}`);
    await sendReply(`🔔 已為你設定 <code>${esc(sym)}</code> 專屬到價提醒：\n• ${esc(bits.join(' ｜ '))}\n\n輸入 <code>/my</code> 可隨時查看或管理。`);
    return { handled: true, action: 'alert', symbol: sym, chatId };
  }

  if (act === 'fin') {
    if (!deps.skipAnswer) telegram.sendChatAction(chatId, 'typing').catch(() => {});
    try {
      const ov = deps.getSymbolOverview
        ? await deps.getSymbolOverview(sym)
        : await macro.getSymbolOverview(sym);
      const fund = ov && ov.fundamentals;
      const cons = ov && ov.consensus && ov.consensus.available ? ov.consensus : null;
      if ((!fund || !fund.available) && !cons) {
        await sendReply(`🏢 <code>${esc(sym)}</code> 暫無 SEC 財報及市場一致預期資料。`);
        return { handled: true, action: 'fin_na', symbol: sym, chatId };
      }
      const m = (fund && fund.metrics) || {};
      const lines = [`<b>🏢 ${esc((fund && fund.entityName) || sym)}（<code>${esc(sym)}</code>）機構級財務與預期分析</b>`];
      if (fund && fund.available) {
        if (m.revenue) {
          lines.push(`• 營業收入（${esc(m.revenue.basis)}）：<b>${fmtUsd(m.revenue.value)}</b>` + (m.revenue.yoy != null ? `（YoY ${m.revenue.yoy >= 0 ? '+' : ''}${fmt(m.revenue.yoy, 1)}%）` : ''));
        }
        const profitBits = [];
        if (m.ebit) profitBits.push(`EBIT ${fmtUsd(m.ebit.value)}`);
        if (m.ebitda) profitBits.push(`EBITDA ${fmtUsd(m.ebitda.value)}`);
        if (m.epsDiluted) profitBits.push(`稀釋 EPS ${fmt(m.epsDiluted.value)}`);
        if (profitBits.length) lines.push(`• 盈利指標：${esc(profitBits.join(' ｜ '))}`);

        const margins = [];
        if (m.grossMargin != null) margins.push(`毛利 ${fmt(m.grossMargin, 1)}%`);
        if (m.operatingMargin != null) margins.push(`營益 ${fmt(m.operatingMargin, 1)}%`);
        if (m.netMargin != null) margins.push(`淨利 ${fmt(m.netMargin, 1)}%`);
        if (m.roic != null) margins.push(`ROIC ${fmt(m.roic, 1)}%`);
        if (margins.length) lines.push(`• 利潤與資本效率：${esc(margins.join(' / '))}`);

        if (m.freeCashFlow) {
          lines.push(`• 自由現金流 FCF：<b>${fmtUsd(m.freeCashFlow.value)}</b>`
            + (m.fcfMargin != null ? `（FCF 率 ${fmt(m.fcfMargin, 1)}%` : '')
            + (m.fcfToNetIncome != null ? `｜FCF/淨利 ${fmt(m.fcfToNetIncome, 2)}x` : '')
            + (m.fcfMargin != null || m.fcfToNetIncome != null ? '）' : ''));
        }

        const levBits = [];
        if (m.debtRatio != null) levBits.push(`資產負債率 ${fmt(m.debtRatio, 1)}%`);
        if (m.currentRatio != null) levBits.push(`流動比率 ${fmt(m.currentRatio, 2)}x`);
        if (m.netDebt != null) levBits.push(`${m.netDebt <= 0 ? '淨現金' : '淨負債'} ${fmtUsd(Math.abs(m.netDebt))}`);
        if (m.netDebtToEbitda != null) levBits.push(`淨負債/EBITDA ${fmt(m.netDebtToEbitda, 2)}x`);
        if (m.interestCoverage != null) levBits.push(`利息覆蓋 ${fmt(m.interestCoverage, 1)}x`);
        if (levBits.length) lines.push(`• 負債與償債：${esc(levBits.join(' ｜ '))}`);

        if (m.operatingLeaseLiability != null || m.leasePaymentsDue != null) {
          lines.push(`• 準表外經營租賃：負債 ${fmtUsd(m.operatingLeaseLiability)}`
            + (m.broadTotalDebt != null ? `（廣義有息負債 ${fmtUsd(m.broadTotalDebt)}）` : ''));
        }

        const capBits = [];
        if (m.shareChangeYoyPct != null) capBits.push(`股本年變動 ${m.shareChangeYoyPct >= 0 ? '+' : ''}${fmt(m.shareChangeYoyPct, 1)}%`);
        if (m.sbcToFcfPct != null) capBits.push(`SBC/FCF ${fmt(m.sbcToFcfPct, 1)}%`);
        if (m.rdToRevenuePct != null) capBits.push(`R&D 費用率 ${fmt(m.rdToRevenuePct, 1)}%`);
        if (capBits.length) lines.push(`• 資本配置與研發：${esc(capBits.join(' ｜ '))}`);
      }

      if (cons) {
        lines.push('', '<b>📊 預測值 vs 公佈值及市場定價</b>');
        const ss = cons.surpriseSummary || {};
        if (ss.quarters > 0) {
          const lastQ = cons.history[cons.history.length - 1];
          lines.push(`• 近 ${ss.quarters} 季業績驚喜：<b>${ss.beatCount}/${ss.quarters} 季超預期</b>（均幅 ${ss.avgSurprisePct >= 0 ? '+' : ''}${fmt(ss.avgSurprisePct, 1)}%`
            + (lastQ ? `；最近季實際 ${fmt(lastQ.epsActual)} vs 預期 ${fmt(lastQ.epsEstimate)}` : '') + '）');
        }
        const f0q = cons.forward && cons.forward['0q'];
        const f0y = cons.forward && cons.forward['0y'];
        if (f0q) lines.push(`• 當季一致預測：EPS <b>${fmt(f0q.epsAvg)}</b>｜營收 ${fmtUsd(f0q.revAvg)}`);
        if (f0y) lines.push(`• 當財年一致預測：EPS <b>${fmt(f0y.epsAvg)}</b>｜營收 ${fmtUsd(f0y.revAvg)}`);

        const v = cons.valuation || {};
        const vBits = [];
        if (v.forwardPE != null) vBits.push(`遠期 P/E ${fmt(v.forwardPE, 1)}x`);
        if (v.pegRatio != null) vBits.push(`PEG ${fmt(v.pegRatio, 2)}x`);
        if (v.evToEbitda != null) vBits.push(`EV/EBITDA ${fmt(v.evToEbitda, 1)}x`);
        if (vBits.length) lines.push(`• 市場定價倍數：${esc(vBits.join(' ｜ '))}`);

        const t = cons.analystTargets || {};
        if (t.mean != null) {
          lines.push(`• 華爾街目標價（${t.count || '—'} 位）：均價 <b>${fmt(t.mean)}</b>`
            + (t.upsidePct != null ? `（${t.upsidePct >= 0 ? '+' : ''}${fmt(t.upsidePct, 1)}%）` : '')
            + (t.low != null && t.high != null ? `｜區間 ${fmt(t.low)}–${fmt(t.high)}` : ''));
        }
      }

      const seg = ov && ov.segments && ov.segments.available ? ov.segments : null;
      if (seg) {
        lines.push('', `<b>🧩 營收與業績構成（10-K｜${esc(seg.period || '')}）</b>`);
        if (Array.isArray(seg.revenueBreakdown) && seg.revenueBreakdown.length) {
          const topRev = seg.revenueBreakdown.slice(0, 4).map((x) =>
            `${x.name} ${fmt(x.sharePct, 1)}%` + (x.yoyPct != null ? `(${x.yoyPct >= 0 ? '+' : ''}${fmt(x.yoyPct, 1)}%)` : '')
          );
          lines.push(`• 營收構成：${esc(topRev.join(' ｜ '))}`);
        }
        if (Array.isArray(seg.profitBreakdown) && seg.profitBreakdown.length) {
          const topProf = seg.profitBreakdown.slice(0, 3).map((x) =>
            `${x.name} ${fmt(x.profitSharePct, 1)}%` + (x.opMarginPct != null ? `(利潤率 ${fmt(x.opMarginPct, 1)}%)` : '')
          );
          lines.push(`• 分部營業利潤：${esc(topProf.join(' ｜ '))}`);
        }
      }

      const gap = ov && ov.expectationGap && ov.expectationGap.available ? ov.expectationGap : null;
      if (gap) {
        const pi = gap.pricedIn || {};
        const piIcon = pi.status === 'priced_in' ? '🔴' : pi.status === 'underpriced' ? '🟢' : pi.status === 'contested' ? '🟡' : '⚪';
        lines.push('', `<b>🎯 是否已計入股價：${piIcon} ${esc(pi.label || '—')}</b>`);
        if (gap.growthComparison && gap.growthComparison.stance !== 'unknown') {
          lines.push(`• 增速對照：${esc(gap.growthComparison.label)}`);
        }
        if (pi.rationale) lines.push(`• 定價研判：${esc(pi.rationale)}`);
        if (gap.scenarios && Array.isArray(gap.scenarios.rows)) {
          const scTxt = gap.scenarios.rows.map((r) => `${r.key === 'bull' ? '樂觀' : r.key === 'base' ? '基準' : '悲觀'} $${fmt(r.impliedPrice)}(${r.vsPricePct >= 0 ? '+' : ''}${fmt(r.vsPricePct, 1)}%)`);
          lines.push(`• 敏感度推演：${esc(scTxt.join(' ｜ '))}`);
        }
      }

      const ins = ov && ov.insiders;
      if (ins && ins.available) {
        lines.push(`• 近 90 日 Form 4 內部人申報：<b>${ins.count90d} 宗</b>` + (ins.latestDate ? `（最新 ${esc(ins.latestDate)}）` : ''));
      }
      if (m.offBalanceNote) lines.push(`<i>註：${esc(m.offBalanceNote)}</i>`);
      await sendReply(lines.join('\n'));
      return { handled: true, action: 'fin', symbol: sym, chatId };
    } catch (e) {
      await sendReply(`⚠️ 取得 <code>${esc(sym)}</code> 財報失敗：${esc(e.message || '稍後重試')}`);
      return { handled: true, action: 'fin_err', chatId };
    }
  }

  if (act === 'news') {
    if (!deps.skipAnswer) telegram.sendChatAction(chatId, 'typing').catch(() => {});
    try {
      const res = await newsHub.getNews({ symbol: sym, days: 14, limit: 12 });
      let rawItems = (res && Array.isArray(res.news)) ? res.news : [];
      if (!rawItems.length && typeof datasource.news === 'function') {
        const yNews = await datasource.news(sym).catch(() => []);
        if (Array.isArray(yNews)) rawItems = yNews;
      }
      if (!rawItems.length) {
        await sendReply(`📰 <code>${esc(sym)}</code> 近兩週暫無可取得新聞。`);
        return { handled: true, action: 'news_empty', chatId };
      }
      const filtered = insightSignals.filterSubjectNews(rawItems, { symbol: sym });
      const items = filtered.chosen;
      const lines = [`<b>📰 ${esc(sym)} 主角新聞精選（${items.length} 則｜催化劑 ${filtered.catalystCount} 則` + (filtered.filteredOut ? `｜已濾除 ${filtered.filteredOut} 則雜訊` : '') + '）</b>'];
      if (llm.isConfigured()) {
        const titles = items.slice(0, 6).map((x) => `[${x.kind === 'catalyst' ? '催化劑' : '一般'}] ${x.title || ''}`).filter(Boolean);
        if (titles.length) {
          const sum = await llm.callLlm({
            prompt: `請用繁體中文 2 句話（90 字內、純文字無 Markdown）歸納以下 ${sym} 主角新聞：區分會改變基本面的催化劑與短線雜訊，不講空話：\n` + titles.join('\n'),
            temperature: 0.2,
            json: false,
          }).catch(() => null);
          if (sum && sum.ok && sum.text) lines.push(esc(sum.text.trim()), '');
        }
      }
      for (const it of items.slice(0, 5)) {
        const tag = it.kind === 'catalyst' ? '🔥' : '•';
        const title = esc(it.title || '');
        const link = it.link && /^https?:\/\//i.test(it.link) ? it.link : '';
        const src = it.publisher || it.source ? ` <i>(${esc(it.publisher || it.source)})</i>` : '';
        lines.push(link ? `${tag} <a href="${esc(link)}">${title}</a>${src}` : `${tag} ${title}${src}`);
      }
      await sendReply(lines.join('\n'));
      return { handled: true, action: 'news', symbol: sym, chatId };
    } catch (e) {
      await sendReply(`⚠️ 取得 <code>${esc(sym)}</code> 新聞失敗：${esc(e.message || '稍後重試')}`);
      return { handled: true, action: 'news_err', chatId };
    }
  }

  if (act === 'q') {
    const qid = parts[3] || 'risk';
    const qObj = QUESTION_BANK.find((x) => x.id === qid) || QUESTION_BANK.find((x) => x.id === 'risk');
    const questionText = `${sym}：${qObj.text}`;
    const nextQs = pickFollowupQuestions({ meta: { symbol: sym } }, 2).filter((x) => x.id !== qid);
    const replyMarkup = {
      inline_keyboard: [
        ...nextQs.map((x) => [{ text: `💬 ${x.text}`, callback_data: `act:q:${sym}:${x.id}` }]),
        [{ text: '🔄 換一組延伸問題', callback_data: `act:moreq:${sym}` }],
      ],
    };
    const wrappedSend = (text) => sendReply(`<i>❓ ${esc(questionText)}</i>\n\n${text}`, { replyMarkup });
    return handleNaturalQuestion(questionText, chatId, deps, wrappedSend);
  }

  if (act === 'moreq') {
    const qs = pickFollowupQuestions({ meta: { symbol: sym } }, 3);
    const replyMarkup = {
      inline_keyboard: [
        ...qs.map((x) => [{ text: `💬 ${x.text}`, callback_data: `act:q:${sym}:${x.id}` }]),
        [{ text: '🔄 再換一組', callback_data: `act:moreq:${sym}` }],
      ],
    };
    await sendReply(`<b>💬 關於 <code>${esc(sym)}</code>，你想進一步了解哪一題？</b>`, { replyMarkup });
    return { handled: true, action: 'moreq', symbol: sym, chatId };
  }

  if (act === 'pool') {
    const poolKey = parts[2] || 'trend';
    return runTelegramThreePool(poolKey, chatId, deps, sendReply);
  }

  if (act === 'ai') {
    if (!deps.skipAnswer) telegram.sendChatAction(chatId, 'typing').catch(() => {});
    try {
      const [data, earn, ov, rawNews] = await Promise.all([
        deps.analyzer.analyze(sym),
        Promise.race([earningsCalendar.getUpcoming(sym).catch(() => null), new Promise((r) => setTimeout(() => r(null), 2000))]),
        Promise.race([macro.getSymbolOverview(sym).catch(() => null), new Promise((r) => setTimeout(() => r(null), 2500))]),
        Promise.race([newsHub.getNews({ symbol: sym, days: 14, limit: 10 }).catch(() => null), new Promise((r) => setTimeout(() => r(null), 2000))]),
      ]);
      data.earnings = earn;
      const ap = typeof deps.buildActionPlan === 'function' ? deps.buildActionPlan(data, null, earn) : null;
      const u = userStore.getUser(chatId);
      const userPos = (u.items.find((x) => x.symbol === sym) || {}).position || null;
      const summary = await buildAiBullBear(sym, data, ap, {
        fundamentals: ov && ov.fundamentals,
        insiders: ov && ov.insiders,
        consensus: ov && ov.consensus,
        segments: ov && ov.segments,
        expectationGap: ov && ov.expectationGap,
        rawNews: (rawNews && rawNews.news) || [],
        userPosition: userPos,
      });
      await sendReply(summary);
      return { handled: true, action: 'ai', symbol: sym, chatId };
    } catch (e) {
      await sendReply(`⚠️ AI 多空診斷失敗：${esc(e.message || '稍後重試')}`);
      return { handled: true, action: 'ai_err', chatId };
    }
  }

  return { handled: false };
}

async function runTelegramThreePool(poolKey, chatId, deps, sendReply) {
  if (!deps.skipAnswer) telegram.sendChatAction(chatId, 'typing').catch(() => {});
  const validPool = threePoolScreener.POOL_META[poolKey] ? poolKey : 'trend';
  try {
    const out = await threePoolScreener.runThreePoolScreen(
      { analyzer: deps.analyzer, datasource, symbols: poolMod.byMarket('us') },
      { strategyPool: validPool, market: 'us', excludeImminentEarnings: true, limit: 6 }
    );
    const meta = out.poolMeta || {};
    const rows = out.rows || [];
    if (!rows.length) {
      await sendReply(`<b>${esc(meta.label || validPool)}</b>\n\n目前市況下暫無同時滿足全部嚴格條件之標的。`);
      return { handled: true, action: 'pool_empty', pool: validPool, chatId };
    }
    const lines = [`<b>${esc(meta.label || validPool)}（精選前 ${rows.length} 檔）</b>`];
    for (const r of rows) {
      const uq = r.upsideQuality || {};
      const sm = r.smartMoney || {};
      const upStr = uq.effectiveUpsidePct != null ? `有效空間 ${uq.effectiveUpsidePct >= 0 ? '+' : ''}${fmt(uq.effectiveUpsidePct, 1)}%` : '';
      const zoneStr = r.zoneLower != null && r.zoneUpper != null ? `買區 ${fmt(r.zoneLower)}–${fmt(r.zoneUpper)}` : '';
      const stopStr = r.zoneStop != null ? `止蝕 ${fmt(r.zoneStop)}` : '';
      lines.push(
        `• <code>${esc(r.symbol)}</code> $${fmt(r.price)}｜${esc(uq.qualityLabel || '—')}｜${esc(sm.label || '—')}\n`
        + `  ${esc([upStr, zoneStr, stopStr].filter(Boolean).join(' · '))}`
      );
    }
    lines.push('', '<i>直接回覆代碼（如 NVDA）即可查看完整 K 線與 AI 多空診斷。</i>');
    const replyMarkup = {
      inline_keyboard: [[
        { text: '🚀 順勢', callback_data: 'act:pool:trend' },
        { text: '🛡️ 錯殺承接', callback_data: 'act:pool:oversold' },
        { text: '💎 估值修復', callback_data: 'act:pool:value' },
      ]],
    };
    await sendReply(lines.join('\n'), { replyMarkup });
    return { handled: true, action: 'pool', pool: validPool, chatId };
  } catch (e) {
    await sendReply(`⚠️ 三池精選失敗：${esc(e.message || '稍後重試')}`);
    return { handled: true, action: 'pool_err', chatId };
  }
}

async function buildAiBullBear(sym, data, ap, extra = {}) {
  const m = data.meta || {};
  const lv = (ap && ap.levels) || {};
  const newsFiltered = insightSignals.filterSubjectNews(extra.rawNews || [], {
    symbol: sym,
    name: m.name,
    shortName: m.shortName,
  });
  const anomalies = insightSignals.detectDivergences({
    analysis: data,
    actionPlan: ap,
    earnings: data.earnings,
    fundamentals: extra.fundamentals,
    insiders: extra.insiders,
    consensus: extra.consensus || null,
    segments: extra.segments || null,
    expectationGap: extra.expectationGap || null,
    sector: extra.sector || null,
    newsFiltered,
  });
  const playbooks = insightSignals.buildPlaybooks({
    analysis: data,
    actionPlan: ap,
    earnings: data.earnings,
    userPosition: extra.userPosition || null,
  });
  const fm = (extra.fundamentals && extra.fundamentals.available && extra.fundamentals.metrics) || {};
  const facts = {
    symbol: sym,
    price: m.price,
    changePct: m.changePercent,
    score: data.score,
    action: ap && ap.actionLabel,
    vetoed: ap && ap.vetoed,
    buyZone: lv.entryLower != null ? [lv.entryLower, lv.entryUpper] : null,
    stop: lv.stop,
    target: lv.target,
    rr: lv.riskRewardAtPrice != null ? lv.riskRewardAtPrice : lv.riskReward,
    earnings: data.earnings && data.earnings.available ? { date: data.earnings.nextDate, tradingDaysUntil: data.earnings.tradingDaysUntil } : null,
    fcfMarginPct: fm.fcfMargin ?? null,
    fcfToNetIncome: fm.fcfToNetIncome ?? null,
    roicPct: fm.roic ?? null,
    netDebtB: fm.netDebt != null ? Number((fm.netDebt / 1e9).toFixed(2)) : null,
    netDebtToEbitda: fm.netDebtToEbitda ?? null,
    interestCoverage: fm.interestCoverage ?? null,
    shareChangeYoyPct: fm.shareChangeYoyPct ?? null,
    form4Count90d: extra.insiders && extra.insiders.available ? extra.insiders.count90d : null,
    consensus: extra.consensus && extra.consensus.available ? {
      beatRatio: `${extra.consensus.surpriseSummary.beatCount}/${extra.consensus.surpriseSummary.quarters}`,
      avgSurprisePct: extra.consensus.surpriseSummary.avgSurprisePct,
      forwardPE: extra.consensus.valuation.forwardPE,
      pegRatio: extra.consensus.valuation.pegRatio,
      evToEbitda: extra.consensus.valuation.evToEbitda,
      targetMean: extra.consensus.analystTargets.mean,
      targetUpsidePct: extra.consensus.analystTargets.upsidePct,
    } : null,
    segments: extra.segments && extra.segments.available ? {
      topSegment: extra.segments.summary && extra.segments.summary.topSegment,
      fastestDriver: extra.segments.summary && extra.segments.summary.fastestDriver,
      topProfitEngine: extra.segments.summary && extra.segments.summary.topProfitEngine,
      concentrationRisk: extra.segments.summary && extra.segments.summary.concentrationRisk,
    } : null,
    pricedIn: extra.expectationGap && extra.expectationGap.available ? {
      status: extra.expectationGap.pricedIn && extra.expectationGap.pricedIn.label,
      growthStance: extra.expectationGap.growthComparison && extra.expectationGap.growthComparison.label,
    } : null,
  };

  if (llm.isConfigured()) {
    const prompt = insightSignals.buildInsightPrompt({
      symbol: sym,
      facts,
      anomalies,
      playbooks,
      newsFiltered,
      userPosition: extra.userPosition || null,
    });
    const r = await llm.callLlm({ prompt, temperature: 0.25, json: false }).catch(() => null);
    if (r && r.ok && r.text) {
      return `<b>⚖️ ${esc(sym)} 深度多空洞察</b>\n\n${esc(r.text.trim())}`;
    }
  }

  return `<b>⚖️ ${esc(sym)} 深度多空洞察</b>\n\n${insightSignals.formatRuleInsight({ symbol: sym, facts, anomalies, playbooks, newsFiltered })}`;
}

/* ============================================================
   自然語言 AI 問答（Tier 4）
   ============================================================ */
async function handleNaturalQuestion(text, chatId, deps, sendReply) {
  if (!deps.skipAnswer) telegram.sendChatAction(chatId, 'typing').catch(() => {});
  const syms = extractQuerySymbols(text);
  const askMarket = /大盤|市場|環境|版塊|輪動|宏觀|利率|資金|領先|最強/.test(text);

  const context = {};
  if (syms.length && deps.resolveSymbol && deps.analyzer) {
    context.stocks = [];
    for (const rawSym of syms) {
      try {
        const res = await deps.resolveSymbol(rawSym);
        const [data, earn, ov] = await Promise.all([
          deps.analyzer.analyze(res.symbol),
          Promise.race([earningsCalendar.getUpcoming(res.symbol).catch(() => null), new Promise((r) => setTimeout(() => r(null), 2000))]),
          Promise.race([macro.getSymbolOverview(res.symbol).catch(() => null), new Promise((r) => setTimeout(() => r(null), 2500))]),
        ]);
        const ap = typeof deps.buildActionPlan === 'function' ? deps.buildActionPlan(data, null, earn) : null;
        const lv = (ap && ap.levels) || {};
        const fm = (ov && ov.fundamentals && ov.fundamentals.available && ov.fundamentals.metrics) || {};
        context.stocks.push({
          symbol: res.symbol,
          name: data.meta && data.meta.name,
          price: data.meta && data.meta.price,
          changePct: data.meta && data.meta.changePercent,
          score: data.score,
          action: ap && ap.actionLabel,
          buyZone: lv.entryLower != null ? [lv.entryLower, lv.entryUpper] : null,
          stop: lv.stop,
          target: lv.target,
          rr: lv.riskRewardAtPrice != null ? lv.riskRewardAtPrice : lv.riskReward,
          earnings: earn && earn.available ? { date: earn.nextDate, tradingDays: earn.tradingDaysUntil } : null,
          fcfMarginPct: fm.fcfMargin ?? null,
          roePct: fm.roe ?? null,
          netDebtB: fm.netDebt != null ? Number((fm.netDebt / 1e9).toFixed(2)) : null,
        });
      } catch { /* 單檔失敗不影響其他 */ }
    }
  }

  if (askMarket) {
    try {
      const [thermo, mat] = await Promise.all([
        marketThermometer.read({ datasource }).catch(() => null),
        rrgService.getMatrix(datasource, { timeframe: 'weekly', benchmarkKey: 'SPY' }).catch(() => null),
      ]);
      if (thermo) context.thermometer = { label: thermo.label, temperature: thermo.temperature, riskPct: thermo.riskPct };
      if (mat && mat.ok) {
        const built = rrg.buildRRG({
          dates: mat.dates, t: mat.t, rows: mat.rows, benchmarkKey: 'SPY',
          period: rrg.normPeriod(null, 'weekly').value,
          windowBars: rrg.normWindow(null, 'weekly').bars,
          trail: rrg.normTrail(null).value,
          meta: { sectors: rrg.SECTORS },
        });
        if (built && built.ok) {
          context.sectors = built.points.map((p) => ({
            key: p.key, label: p.label, quadrant: p.quadrantLabel, ratio: p.ratio, momentum: p.momentum,
          }));
        }
      }
    } catch {}
  }

  if (!context.stocks?.length && !context.thermometer && !context.sectors) {
    await sendReply('我可以幫你查個股、比較標的或看大盤版塊！\n例如直接問：「比較 NVDA 和 AMD 誰盈虧比好？」或「現在哪個版塊最強？」\n傳 <code>/help</code> 查看完整指令。');
    return { handled: true, command: 'nl_empty', chatId };
  }

  if (llm.isConfigured()) {
    const prompt = [
      '你是專業的股票量化分析助手。請根據下方提供的真實數據回答使用者的提問（繁體中文，精簡 250 字內，不使用 Markdown 符號）。',
      '嚴格規定：只能使用下方 JSON 中的數字，絕對不可編造未出現的價格或數據；不構成投資建議。',
      '',
      `使用者問題：${text}`,
      '',
      `真實數據：${JSON.stringify(context)}`,
    ].join('\n');
    const r = await llm.callLlm({ prompt, temperature: 0.25, json: false }).catch(() => null);
    if (r && r.ok && r.text) {
      await sendReply(`<b>🤖 AI 分析回覆</b>\n\n${esc(r.text.trim())}`);
      return { handled: true, command: 'nl_llm', chatId };
    }
  }

  // 無 LLM 時的結構化對照回覆
  const lines = ['<b>📊 數據對照摘要</b>'];
  for (const s of context.stocks || []) {
    lines.push(`• <code>${esc(s.symbol)}</code> 現價 ${fmt(s.price)}｜評分 ${fmt(s.score, 0)}｜${esc(s.action || '—')}｜盈虧比 ${fmt(s.rr, 2)}:1`
      + (s.earnings ? `｜財報 ${esc(s.earnings.date)} (${s.earnings.tradingDays}d)` : ''));
  }
  if (context.thermometer) {
    lines.push(`• 大盤溫度計：${esc(context.thermometer.label || context.thermometer.temperature)}（建議單筆風險 ${fmt(context.thermometer.riskPct, 2)}%）`);
  }
  if (context.sectors) {
    const leading = context.sectors.filter((x) => /領先|改善/.test(x.quadrant || '')).slice(0, 4);
    if (leading.length) lines.push(`• 強勢／轉強版塊：${esc(leading.map((x) => `${x.label}(${x.key})`).join('、'))}`);
  }
  await sendReply(lines.join('\n'));
  return { handled: true, command: 'nl_rule', chatId };
}

/* ============================================================
   主更新入口（Message + Callback Query）
   ============================================================ */
async function handleUpdate(update, deps = {}) {
  if (update && update.callback_query) {
    return handleCallbackQuery(update.callback_query, deps);
  }

  const msg = update && (update.message || update.edited_message);
  if (!msg || !msg.chat || !msg.text) return { handled: false, reason: 'NO_TEXT' };

  const chatId = String(msg.chat.id);
  const chatType = msg.chat.type || 'private';
  const rawText = String(msg.text || '').trim();
  if (!rawText) return { handled: false, reason: 'EMPTY' };

  const sendReply = deps.sendReply || ((text, opts) => telegram.sendText(text, Object.assign({ chatId }, opts)));

  if (!telegram.isAllowedUser(chatId)) {
    await sendReply('⛔ 此機器人目前僅限授權名單使用。');
    return { handled: true, command: 'denied', chatId };
  }

  const cmdMatch = /^\/([a-zA-Z0-9_]+)(?:@[a-zA-Z0-9_]+)?(?:\s+([\s\S]+))?$/.exec(rawText);
  if (cmdMatch) {
    const cmd = cmdMatch[1].toLowerCase();
    const arg = (cmdMatch[2] || '').trim();

    if (cmd === 'id' || cmd === 'whoami') {
      await sendReply(
        `🆔 你的個人 Telegram Chat ID：\n<code>${esc(String(chatId))}</code>\n\n`
        + '將此數字複製貼到網站右上角「👤 個人設定 → 個人 Telegram Chat ID」並儲存，即可開啟專屬到價提醒與個人策略池推播。'
      );
      return { handled: true, command: 'id', chatId };
    }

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
      await sendReply('🔕 已取消自動廣播訂閱（你的個人提醒與手動查股仍可正常使用；傳 /start 重新訂閱）。');
      return { handled: true, command: 'stop', chatId };
    }

    if (cmd === 'help') {
      await sendReply(helpMessage());
      return { handled: true, command: 'help', chatId };
    }

    if (cmd === 'alert') {
      const parsed = parseAlertArgs(arg);
      if (!parsed) {
        await sendReply('用法：\n• <code>/alert AAPL &lt;=210</code>（跌到 210 提醒）\n• <code>/alert NVDA &gt;=150</code>（漲到 150 提醒）\n• <code>/alert AAPL 210 198 245</code>（一次設低吸／停損／停利）');
        return { handled: true, command: 'alert_help', chatId };
      }
      const u = userStore.upsertItem(chatId, parsed.symbol, { alert: parsed.alert });
      if (!u.ok) {
        await sendReply(`⚠️ 設定失敗：${esc(u.reason || '代碼無效')}`);
        return { handled: true, command: 'alert_err', chatId };
      }
      const a = u.item.alert || {};
      const bits = [];
      if (a.buyBelow) bits.push(`低吸 ≤ ${a.buyBelow}`);
      if (a.stopBelow) bits.push(`停損 ≤ ${a.stopBelow}`);
      if (a.takeAbove) bits.push(`停利 ≥ ${a.takeAbove}`);
      await sendReply(`🔔 已設定個人提醒 <code>${esc(u.item.symbol)}</code>：${esc(bits.join(' ｜ '))}`);
      return { handled: true, command: 'alert', symbol: u.item.symbol, chatId };
    }

    if (cmd === 'buy') {
      const parts = arg.split(/\s+/).filter(Boolean);
      const sym = parts[0];
      const shares = Number(parts[1]);
      const avgCost = Number(parts[2]);
      if (!sym || !Number.isFinite(shares) || shares <= 0 || !Number.isFinite(avgCost) || avgCost <= 0) {
        await sendReply('用法：<code>/buy AAPL 50 215.5</code>（代碼 股數 均價）');
        return { handled: true, command: 'buy_help', chatId };
      }
      const u = userStore.upsertItem(chatId, sym, { position: { shares, avgCost } });
      if (!u.ok) {
        await sendReply(`⚠️ 記錄失敗：${esc(u.reason || '代碼無效')}`);
        return { handled: true, command: 'buy_err', chatId };
      }
      await sendReply(`💼 已記錄個人持倉：<code>${esc(u.item.symbol)}</code> ${shares} 股 @ ${avgCost}（成本 ${(shares * avgCost).toFixed(0)}）\n輸入 <code>/my</code> 查看即時浮盈。`);
      return { handled: true, command: 'buy', symbol: u.item.symbol, chatId };
    }

    if (cmd === 'del') {
      if (!arg) {
        await sendReply('用法：<code>/del AAPL</code>');
        return { handled: true, command: 'del_help', chatId };
      }
      const r = userStore.removeItem(chatId, arg);
      await sendReply(r.removed ? `🗑 已從你的個人清單移除 <code>${esc(arg.toUpperCase())}</code>` : `個人清單裡找不到 <code>${esc(arg.toUpperCase())}</code>`);
      return { handled: true, command: 'del', chatId };
    }

    if (cmd === 'my') {
      const u = userStore.getUser(chatId);
      if (!u.items.length) {
        await sendReply('你的個人清單目前是空的。\n• 查股後按「🔔 一鍵設到價提醒」\n• 或輸入 <code>/alert AAPL &lt;=210</code>、<code>/buy AAPL 50 215</code>');
        return { handled: true, command: 'my_empty', chatId };
      }
      const quotesMap = {};
      if (deps.quotesMap) {
        Object.assign(quotesMap, deps.quotesMap);
      } else {
        try {
          const batch = await quoteBatch.getQuotes(u.items.map((x) => x.symbol));
          for (const q of (batch && batch.quotes) || []) {
            if (q && q.symbol && Number.isFinite(q.price)) quotesMap[String(q.symbol).toUpperCase()] = q.price;
          }
        } catch {}
      }
      let totalCost = 0;
      let totalMkt = 0;
      const lines = [`<b>💼 我的個人持倉與提醒（${u.items.length} 檔）</b>`];
      for (const it of u.items) {
        const px = quotesMap[it.symbol];
        const bits = [];
        if (it.position && it.position.shares > 0) {
          const cost = it.position.shares * (it.position.avgCost || 0);
          totalCost += cost;
          let pStr = `持倉 ${it.position.shares} 股 @ ${fmt(it.position.avgCost)}`;
          if (px && it.position.avgCost > 0) {
            const mkt = it.position.shares * px;
            totalMkt += mkt;
            const pct = ((px - it.position.avgCost) / it.position.avgCost) * 100;
            pStr += `（現 ${fmt(px)} / ${pct >= 0 ? '+' : ''}${fmt(pct, 1)}%）`;
          }
          bits.push(pStr);
        } else if (px) {
          bits.push(`現價 ${fmt(px)}`);
        }
        if (it.alert && it.alert.enabled !== false) {
          const a = it.alert;
          const ab = [];
          if (a.buyBelow) ab.push(`低吸≤${a.buyBelow}`);
          if (a.stopBelow) ab.push(`停損≤${a.stopBelow}`);
          if (a.takeAbove) ab.push(`停利≥${a.takeAbove}`);
          if (ab.length) bits.push(`🔔 ${ab.join(' ')}`);
        }
        lines.push(`• <code>${esc(it.symbol)}</code> ${esc(bits.join(' ｜ '))}`);
      }
      if (totalCost > 0 && totalMkt > 0) {
        const pnl = totalMkt - totalCost;
        const pct = (pnl / totalCost) * 100;
        lines.push('', `總成本 ${fmt(totalCost, 0)}｜總浮盈 <b>${pnl >= 0 ? '+' : ''}${fmt(pnl, 0)}（${pct >= 0 ? '+' : ''}${fmt(pct, 1)}%）</b>`);
      }
      await sendReply(lines.join('\n'));
      return { handled: true, command: 'my', chatId };
    }

    if (cmd === 'market') {
      if (!deps.skipAnswer) telegram.sendChatAction(chatId, 'typing').catch(() => {});
      const [thermo, conf, sched, mat] = await Promise.all([
        (deps.readThermometer ? deps.readThermometer() : marketThermometer.read({ datasource })).catch(() => null),
        (deps.readConfluence ? deps.readConfluence() : indexConfluence.readDashboard({ datasource })).catch(() => null),
        (deps.readFomc ? deps.readFomc() : fomc.getSchedule()).catch(() => null),
        (deps.readRrg ? deps.readRrg() : rrgService.getMatrix(datasource, { timeframe: 'weekly', benchmarkKey: 'SPY' })).catch(() => null),
      ]);
      const lines = ['<b>🌐 大盤戰情快報</b>'];
      if (thermo && thermo.available !== false) {
        lines.push(`• 環境溫度計：<b>${esc(thermo.label || thermo.temperature || '—')}</b>（建議單筆風險 ${fmt(thermo.riskPct, 2)}%）`);
      }
      if (conf && conf.avgConfluenceScore != null) {
        lines.push(`• 指數共振均值：<b>${fmt(conf.avgConfluenceScore, 1)} / 11</b>`);
      }
      if (sched && sched.available && sched.next) {
        lines.push(`• 下次 FOMC：<b>${esc(sched.next.date)}</b>（倒數 ${sched.next.daysUntil} 天）`);
      }
      if (mat && mat.ok) {
        const built = rrg.buildRRG({
          dates: mat.dates, t: mat.t, rows: mat.rows, benchmarkKey: 'SPY',
          period: rrg.normPeriod(null, 'weekly').value,
          windowBars: rrg.normWindow(null, 'weekly').bars,
          trail: rrg.normTrail(null).value,
          meta: { sectors: rrg.SECTORS },
        });
        if (built && built.ok) {
          const lead = built.points.filter((p) => p.quadrant === 'leading').map((p) => `${p.label}(${p.key})`);
          const imp = built.points.filter((p) => p.quadrant === 'improving').map((p) => `${p.label}(${p.key})`);
          if (lead.length) lines.push(`• RRG 領先版塊：${esc(lead.join('、'))}`);
          if (imp.length) lines.push(`• RRG 轉強版塊：${esc(imp.join('、'))}`);
        }
      }
      await sendReply(lines.join('\n'));
      return { handled: true, command: 'market', chatId };
    }

    if (cmd === 'news') {
      if (!deps.skipAnswer) telegram.sendChatAction(chatId, 'typing').catch(() => {});
      try {
        const d = await newsDigest.getDigest({ market: 'us', limit: 12 });
        const stories = (d && (d.topStories || d.stories || d.items)) || [];
        if (!stories.length && !(d && d.narrative)) {
          await sendReply('📰 目前暫無今日市場頭條資料。');
          return { handled: true, command: 'news_empty', chatId };
        }
        const lines = ['<b>📰 今日市場頭條擇要</b>'];
        if (d && d.narrative) {
          const narr = typeof d.narrative === 'string'
            ? d.narrative
            : (d.narrative.summary || d.narrative.lead || '');
          if (narr) lines.push(esc(String(narr).slice(0, 280)), '');
        }
        for (const st of stories.slice(0, 6)) {
          const title = esc(st.title || st.headline || '');
          const link = st.link || st.url;
          const src = st.source || st.publisher ? ` <i>(${esc(st.source || st.publisher)})</i>` : '';
          lines.push(link && /^https?:\/\//i.test(link) ? `• <a href="${esc(link)}">${title}</a>${src}` : `• ${title}${src}`);
        }
        await sendReply(lines.join('\n'));
        return { handled: true, command: 'news', chatId };
      } catch (e) {
        await sendReply(`⚠️ 取得頭條新聞失敗：${esc(e.message || '稍後重試')}`);
        return { handled: true, command: 'news_err', chatId };
      }
    }

    if (cmd === 'picks') {
      const subPool = String(arg || '').trim().toLowerCase();
      if (subPool === 'trend' || subPool === 'oversold' || subPool === 'value') {
        return runTelegramThreePool(subPool, chatId, deps, sendReply);
      }
      const recs = deps.trackerStore && typeof deps.trackerStore.list === 'function'
        ? deps.trackerStore.list({ limit: 5 })
        : [];
      const lines = ['<b>🎯 三池策略精選 ＆ 近期推介</b>'];
      if (recs.length) {
        lines.push('<b>近期帳本紀錄：</b>');
        for (const r of recs) {
          lines.push(`• <code>${esc(r.symbol)}</code>｜${esc(r.pickDate || '')}｜買區 ${fmt(r.buyLow)}–${fmt(r.buyHigh)}｜止蝕 ${fmt(r.stopPrice)}（${esc(r.status || '')}）`);
        }
        lines.push('');
      }
      lines.push('請點選下方策略池即時掃描（自動避開 5 日內業績公布）：');
      const replyMarkup = {
        inline_keyboard: [
          [{ text: '🚀 順勢強勢池', callback_data: 'act:pool:trend' }],
          [{ text: '🛡️ 急跌錯殺機構承接池', callback_data: 'act:pool:oversold' }],
          [{ text: '💎 估值預期差修復池', callback_data: 'act:pool:value' }],
        ],
      };
      await sendReply(lines.join('\n'), { replyMarkup });
      return { handled: true, command: 'picks', chatId };
    }

    if (cmd === 'watch') {
      const items = deps.watchStore && typeof deps.watchStore.list === 'function'
        ? deps.watchStore.list()
        : [];
      if (!items.length) {
        await sendReply('目前網站觀察清單是空的。輸入 <code>/my</code> 可查看你的個人清單。');
        return { handled: true, command: 'watch', chatId };
      }
      const lines = [`<b>★ 網站觀察清單（共 ${items.length} 檔）</b>`];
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

  // 群組不干擾一般聊天
  if (chatType !== 'private') return { handled: false, reason: 'GROUP_CHAT_IGNORED' };

  // 私訊：自然語言問答 vs 直接代碼查詢
  if (isNaturalLanguageQuestion(rawText)) {
    return handleNaturalQuestion(rawText, chatId, deps, sendReply);
  }
  return handleStockQuery(rawText, chatId, deps, sendReply);
}

async function handleStockQuery(query, chatId, deps, sendReply) {
  try {
    if (!deps.resolveSymbol || !deps.analyzer) {
      await sendReply('⚠️ 伺服器分析模組未就緒，請稍後再試。');
      return { handled: true, command: 'check_err', chatId };
    }
    if (!deps.skipAnswer) telegram.sendChatAction(chatId, 'upload_photo').catch(() => {});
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

    const caption = formatAnalyzeReply(data);
    const replyMarkup = buildStockKeyboard(data);
    const candles = (data.series && Array.isArray(data.series.daily)) ? data.series.daily.slice(-90) : [];

    // 若有 K 線資料且未注入純文字 mock，直接附 K 線 PNG 圖＋互動按鈕
    if (candles.length >= 10 && !deps.sendReply) {
      try {
        const lv = (data.actionPlan && data.actionPlan.levels) || {};
        const png = candleChart.renderCandleChart({
          symbol: resolved.symbol,
          candles,
          pick: {
            buyLow: lv.entryLower,
            buyHigh: lv.entryUpper,
            stopPrice: lv.stop,
            targetPrice: lv.target,
          },
          width: 720,
          height: 420,
        });
        const r = await telegram.sendPhoto(png, caption, { chatId, replyMarkup });
        if (r && r.ok) return { handled: true, command: 'check', symbol: resolved.symbol, withChart: true, chatId };
      } catch { /* 畫圖失敗則降級純文字 */ }
    }

    await sendReply(caption, { replyMarkup });
    return { handled: true, command: 'check', symbol: resolved.symbol, chatId };
  } catch (e) {
    await sendReply(`⚠️ 查無「${esc(query)}」或行情暫時不可用：${esc(e.message || '請稍後再試')}`);
    return { handled: true, command: 'check_fail', chatId };
  }
}

/* ============================================================
   盤中背景排程：每人獨立到價提醒 ＋ 財報前 5 日主動預警
   ============================================================ */
async function runScheduledChecks(deps = {}) {
  const syms = userStore.collectAllSymbols();
  if (!syms.length) return { checkedSymbols: 0, alertUsers: 0, earningsUsers: 0 };

  const quotesMap = {};
  try {
    const batch = deps.getQuotes ? await deps.getQuotes(syms) : await quoteBatch.getQuotes(syms);
    for (const q of (batch && batch.quotes) || []) {
      if (q && q.symbol && Number.isFinite(q.price)) {
        quotesMap[String(q.symbol).toUpperCase()] = { price: q.price, currency: q.currency || '' };
      }
    }
  } catch {}

  const sendFn = deps.sendText || ((cid, text) => telegram.sendText(text, { chatId: cid }));

  // 1) 個人到價提醒（只私訊推給設定該提醒的使用者）
  const alertHits = userStore.evaluateAllUserAlerts(quotesMap);
  for (const hit of alertHits) {
    const lines = ['<b>🔔 你的專屬到價提醒觸發</b>'];
    for (const ev of hit.events) {
      lines.push(`• <code>${esc(ev.symbol)}</code>｜${esc(ev.label)}：現價 <b>${fmt(ev.price)}</b>（門檻 ${fmt(ev.threshold)}）`);
    }
    await sendFn(hit.chatId, lines.join('\n')).catch(() => {});
    userStore.markUserAlertsTriggered(hit.chatId, hit.events);
  }

  // 2) 財報前 5 個交易日主動預警（每檔每次財報只提醒一次）
  const earnBySym = {};
  for (const s of syms.slice(0, 40)) {
    try {
      earnBySym[s] = deps.getEarnings
        ? await deps.getEarnings(s)
        : await earningsCalendar.getUpcoming(s);
    } catch {}
  }
  const earnHits = userStore.findPendingEarningsWarnings(earnBySym);
  for (const hit of earnHits) {
    const lines = ['<b>📅 財報逼近主動預警（≤ 5 個交易日）</b>'];
    for (const h of hit.hits) {
      lines.push(`• <code>${esc(h.symbol)}</code>：下次財報 <b>${esc(h.earnings.nextDate)}</b>（倒數 ${h.earnings.tradingDaysUntil} 交易日），請留意隔夜跳空風險並控制倉位。`);
    }
    await sendFn(hit.chatId, lines.join('\n')).catch(() => {});
    userStore.markEarningsWarned(hit.chatId, hit.hits);
  }

  return { checkedSymbols: syms.length, alertUsers: alertHits.length, earningsUsers: earnHits.length };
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
  const body = { url: webhookUrl, allowed_updates: ['message', 'callback_query'] };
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
  handleCallbackQuery,
  runScheduledChecks,
  formatAnalyzeReply,
  buildStockKeyboard,
  pickFollowupQuestions,
  parseAlertArgs,
  extractQuerySymbols,
  isNaturalLanguageQuestion,
  helpMessage,
  registerBotMenu,
  setWebhook,
  BOT_COMMANDS,
};
