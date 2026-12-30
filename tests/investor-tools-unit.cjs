#!/usr/bin/env node
'use strict';

/**
 * 實戰投資人工具 — 離線單元測試（零網路依賴）
 * ============================================================
 * 覆蓋：
 *   1. lib/earnings-calendar.js（交易日計算、風險分級、Yahoo/SEC 解析與備援）
 *   2. lib/action-synthesis.js（財報前 5 交易日一票否決 + 推測/6-15 天警示）
 *   3. lib/sec.js & lib/interpret.js（FCF / 淨負債 / 獲利含金量 + Form 4 內部人解析）
 *   4. lib/watchlist.js（個人持倉紀錄、到價提醒、24h 冷卻去重與組合摘要）
 */

const assert = require('assert');
const ec = require('../lib/earnings-calendar');
const AS = require('../lib/action-synthesis');
const sec = require('../lib/sec');
const interpret = require('../lib/interpret');
const watchlist = require('../lib/watchlist');
const gate = require('../lib/gate');

let pass = 0;
let fail = 0;

function t(name, fn) {
  try {
    fn();
    pass++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail++;
    console.log(`  ✗ ${name}\n      ${e.message}`);
  }
}

async function tAsync(name, fn) {
  try {
    await fn();
    pass++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail++;
    console.log(`  ✗ ${name}\n      ${e.message}`);
  }
}

async function main() {
  console.log('\n一、財報日曆與交易日倒數（lib/earnings-calendar.js）');

  t('E1 countTradingDays 正確排除週末', () => {
    // 2026-10-23 (Fri) -> 2026-10-26 (Mon) = 1 trading day
    assert.strictEqual(ec.countTradingDays('2026-10-23', '2026-10-26'), 1);
    // 2026-10-19 (Mon) -> 2026-10-26 (Mon) = 5 trading days
    assert.strictEqual(ec.countTradingDays('2026-10-19', '2026-10-26'), 5);
    assert.strictEqual(ec.countTradingDays('2026-10-26', '2026-10-26'), 0);
    assert.strictEqual(ec.countTradingDays('2026-10-26', '2026-10-23'), -1);
  });

  t('E2 classifyEarnings 風險分級（imminent / soon / safe / past）', () => {
    const now = Date.UTC(2026, 9, 19); // 2026-10-19 Mon
    const rImm = ec.classifyEarnings('2026-10-22', now, { source: 'yahoo' });
    assert.strictEqual(rImm.available, true);
    assert.strictEqual(rImm.tradingDaysUntil, 3);
    assert.strictEqual(rImm.risk, 'imminent');

    const rSoon = ec.classifyEarnings('2026-11-02', now, { source: 'yahoo' });
    assert.strictEqual(rSoon.tradingDaysUntil, 10);
    assert.strictEqual(rSoon.risk, 'soon');

    const rSafe = ec.classifyEarnings('2026-11-20', now, { source: 'yahoo' });
    assert.strictEqual(rSafe.risk, 'safe');

    const rPast = ec.classifyEarnings('2026-10-15', now, { source: 'yahoo' });
    assert.strictEqual(rPast.risk, 'past');
  });

  t('E3 parseYahooCalendar 解析財報日區間與除息日', () => {
    const now = Date.UTC(2026, 9, 19);
    const parsed = ec.parseYahooCalendar({
      calendarEvents: {
        earnings: {
          earningsDate: [{ fmt: '2026-10-29' }, { fmt: '2026-11-02' }],
        },
        exDividendDate: { fmt: '2026-11-08' },
      },
    }, now);
    assert.strictEqual(parsed.available, true);
    assert.strictEqual(parsed.nextDate, '2026-10-29');
    assert.strictEqual(parsed.windowEnd, '2026-11-02');
    assert.strictEqual(parsed.exDividendDate, '2026-11-08');
    assert.strictEqual(parsed.estimated, false);
    assert.strictEqual(parsed.source, 'yahoo');
  });

  t('E4 estimateFromSecFilings 以最近 10-Q/10-K 週期推算並標記 estimated', () => {
    const now = Date.UTC(2026, 9, 19); // 2026-10-19
    const est = ec.estimateFromSecFilings([
      { form: '8-K', filedAt: '2026-10-01' },
      { form: '10-Q', filedAt: '2026-07-25' }, // +91d = 2026-10-24
    ], now);
    assert.strictEqual(est.available, true);
    assert.strictEqual(est.estimated, true);
    assert.strictEqual(est.source, 'sec-cadence');
    assert.strictEqual(est.nextDate, '2026-10-24');
  });

  await tAsync('E5 getUpcoming 在 Yahoo 無資料時自動降級到 SEC 備援', async () => {
    ec._clearCache();
    const now = Date.UTC(2026, 9, 19);
    const res = await ec.getUpcoming('TESTCO', {
      force: true,
      nowMs: now,
      yahooClient: { quoteSummary: async () => null },
      secClient: {
        resolveCik: async () => ({ ok: true, cik: '0000320193' }),
        getRecentFilings: async () => ({ ok: true, filings: [{ form: '10-Q', filedAt: '2026-08-01' }] }),
      },
    });
    assert.strictEqual(res.available, true);
    assert.strictEqual(res.estimated, true);
    assert.strictEqual(res.source, 'sec-cadence');
  });

  console.log('\n二、行動建議財報一票否決（lib/action-synthesis.js）');

  const base = {
    analysis: {
      meta: { symbol: 'AAPL', price: 100 },
      snapshot: { price: 100, distMa20Atr: 0.8 },
      score: 82,
      buyZone: { lower: 97, upper: 99, stopLoss: 94, target: 112, riskReward: 2.4 },
    },
    bundle: { risk: 'none', bias: 'bullish', conflicts: [] },
    thermometer: { riskMultiplier: 1, riskPct: 1 },
  };

  t('A1 財報前 3 個交易日（官方日期）觸發 WAIT_EARNINGS 否決且不提供股數', () => {
    const r = AS.synthesize(Object.assign({}, base, {
      earnings: { available: true, nextDate: '2026-10-22', tradingDaysUntil: 3, risk: 'imminent', estimated: false },
    }), { positionSize: gate.positionSize });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.vetoed, true);
    assert.strictEqual(r.actionCode, 'WAIT_EARNINGS');
    assert.strictEqual(r.primaryVeto.id, 'earnings-imminent');
    assert.strictEqual(r.sizing.applicable, false);
    assert.strictEqual(r.sizing.shares, 0);
  });

  t('A2 SEC 推算財報日（estimated:true）不強制否決，只加入 caveat 提醒', () => {
    const r = AS.synthesize(Object.assign({}, base, {
      earnings: { available: true, nextDate: '2026-10-22', tradingDaysUntil: 3, risk: 'imminent', estimated: true },
    }), { positionSize: gate.positionSize });
    assert.strictEqual(r.vetoed, false);
    assert.strictEqual(r.actionCode, 'BULL_PULLBACK');
    assert.ok(r.caveats.some((c) => c.includes('SEC 週期推算')), '應提醒使用者核對官方公告日');
  });

  t('A3 財報前 10 個交易日不否決但列入 caveat 提醒', () => {
    const r = AS.synthesize(Object.assign({}, base, {
      earnings: { available: true, nextDate: '2026-11-02', tradingDaysUntil: 10, risk: 'soon', estimated: false },
    }), { positionSize: gate.positionSize });
    assert.strictEqual(r.vetoed, false);
    assert.ok(r.caveats.some((c) => c.includes('10 個交易日')));
  });

  console.log('\n三、SEC Form 4 內部人與 FCF／淨負債解讀（lib/sec.js & lib/interpret.js）');

  t('S1 parseForm4Filings 僅篩選近 90 天 Form 4 與 4/A 並組 SEC 連結', () => {
    const now = Date.UTC(2026, 9, 20); // 2026-10-20
    const parsed = sec.parseForm4Filings({
      filings: {
        recent: {
          form: ['4', '10-Q', '4/A', '4'],
          filingDate: ['2026-10-10', '2026-10-05', '2026-09-01', '2026-05-01'],
          reportDate: ['2026-10-08', '2026-09-30', '2026-08-30', '2026-04-29'],
          accessionNumber: ['0000320193-26-000101', '0000320193-26-000100', '0000320193-26-000090', '0000320193-26-000010'],
          primaryDocument: ['xslF345X05/doc1.xml', 'aapl.htm', 'xslF345X05/doc2.xml', 'xslF345X05/old.xml'],
        },
      },
    }, '0000320193', { nowMs: now });
    assert.strictEqual(parsed.available, true);
    assert.strictEqual(parsed.count90d, 2);
    assert.strictEqual(parsed.latestDate, '2026-10-10');
    assert.ok(parsed.filings[0].url.startsWith('https://www.sec.gov/Archives/edgar/data/320193/'));
  });

  t('S2 interpretFundamentals 納入自由現金流與淨現金解讀', () => {
    const res = interpret.interpretFundamentals({
      available: true,
      symbol: 'AAPL',
      entityName: 'Apple Inc.',
      asOf: '2026-09-26',
      metrics: {
        revenue: { value: 400e9, basis: 'FY', to: '2026-09-26', yoy: 6.5 },
        netIncome: { value: 100e9, basis: 'FY', to: '2026-09-26' },
        freeCashFlow: { value: 110e9, basis: 'FY', to: '2026-09-26' },
        fcfMargin: 27.5,
        fcfToNetIncome: 1.1,
        totalDebt: 95e9,
        netDebt: -15e9,
        cashToDebt: 1.16,
      },
      balance: {
        cash: { value: 110e9, asOf: '2026-09-26' },
      },
    });
    assert.ok(res.findings.some((f) => f.id === 'cashflow' && f.stance === 'positive'));
    assert.ok(res.findings.some((f) => f.id === 'liquidity' && f.headline.includes('淨現金')));
  });

  console.log('\n四、個人持倉帳本與到價提醒（lib/watchlist.js）');

  t('W1 updateItem 寫入持倉與到價提醒並正確彙總 portfolioSummary', () => {
    const store = watchlist.create({ filePath: null });
    store.add({ symbol: 'NVDA', name: 'NVIDIA' });
    store.add({ symbol: 'AAPL', name: 'Apple' });
    const u = store.updateItem('NVDA', {
      position: { shares: 40, avgCost: 120, stopLoss: 108, targetPrice: 160 },
      alert: { buyBelow: 115, stopBelow: 108, takeAbove: 160, enabled: true },
      note: 'AI 算力核心部位',
    });
    assert.strictEqual(u.updated, true);
    assert.strictEqual(u.item.position.shares, 40);
    assert.strictEqual(u.item.alert.buyBelow, 115);
    assert.strictEqual(u.item.note, 'AI 算力核心部位');

    const sum = store.portfolioSummary();
    assert.strictEqual(sum.holdingCount, 1);
    assert.strictEqual(sum.totalCost, 4800);
    assert.strictEqual(sum.alertCount, 1);
  });

  t('W2 evaluateAlerts 準確觸發門檻並支援 24h 冷卻去重', () => {
    const store = watchlist.create({ filePath: null });
    store.add({ symbol: 'NVDA', name: 'NVIDIA' });
    store.updateItem('NVDA', {
      alert: { buyBelow: 115, stopBelow: 108, takeAbove: 160, enabled: true },
    });
    const t0 = Date.UTC(2026, 9, 20, 14, 0, 0);
    const ev1 = watchlist.evaluateAlerts(store.list(), { NVDA: { price: 112 } }, { nowMs: t0 });
    assert.strictEqual(ev1.checked, 1);
    assert.strictEqual(ev1.triggered.length, 1);
    assert.strictEqual(ev1.triggered[0].kind, 'buyBelow');

    // 標記觸發後 2 小時內不再重複觸發
    store.markAlertsTriggered(ev1.triggered, new Date(t0).toISOString());
    const ev2 = watchlist.evaluateAlerts(store.list(), { NVDA: { price: 112 } }, { nowMs: t0 + 2 * 3600 * 1000 });
    assert.strictEqual(ev2.triggered.length, 0);

    // 超過 24 小時後再次觸發
    const ev3 = watchlist.evaluateAlerts(store.list(), { NVDA: { price: 112 } }, { nowMs: t0 + 25 * 3600 * 1000 });
    assert.strictEqual(ev3.triggered.length, 1);
  });

  console.log('\n五、Telegram 多人訂閱與互動 Bot（lib/telegram.js & lib/telegram-bot.js）');

  const tg = require('../lib/telegram');
  const tgBot = require('../lib/telegram-bot');
  const os = require('os');
  const fs = require('fs');
  const path = require('path');

  t('T1 parseChatIds 支援逗號／空白分隔並自動去重', () => {
    assert.deepStrictEqual(tg.parseChatIds('111, 222;111\n333'), ['111', '222', '333']);
  });

  await tAsync('T2 /start 自動訂閱多位使用者，/stop 正確取消，私訊代碼可查股', async () => {
    const tmpFile = path.join(os.tmpdir(), `tg-sub-test-${Date.now()}.json`);
    const prevEnv = process.env.TELEGRAM_SUBSCRIBERS_FILE;
    process.env.TELEGRAM_SUBSCRIBERS_FILE = tmpFile;
    try {
      const replies = [];
      const mockSend = async (txt) => { replies.push(txt); };
      await tgBot.handleUpdate({ message: { chat: { id: 1001, type: 'private' }, from: { first_name: 'Alice' }, text: '/start' } }, { sendReply: mockSend });
      await tgBot.handleUpdate({ message: { chat: { id: 2002, type: 'private' }, from: { first_name: 'Bob' }, text: '/start' } }, { sendReply: mockSend });
      assert.strictEqual(tg.listSubscribers().length, 2);
      assert.ok(replies[0].includes('已訂閱'));

      // 私訊直接查股
      const rCheck = await tgBot.handleUpdate(
        { message: { chat: { id: 1001, type: 'private' }, text: 'AAPL' } },
        {
          sendReply: mockSend,
          resolveSymbol: async () => ({ symbol: 'AAPL' }),
          analyzer: { analyze: async () => ({ meta: { symbol: 'AAPL', name: 'Apple', price: 200, changePercent: 1.5, currency: 'USD' }, score: 80 }) },
          buildActionPlan: () => ({ ok: true, actionLabel: '🟢 多頭回測', oneLineSummary: '趨勢向上', levels: { entryLower: 195, entryUpper: 199, stop: 190, target: 220, riskRewardAtPrice: 2.0 } }),
        }
      );
      assert.strictEqual(rCheck.command, 'check');
      assert.ok(replies[replies.length - 1].includes('Apple'));

      // 群組一般聊天不打擾
      const rGrp = await tgBot.handleUpdate({ message: { chat: { id: -100999, type: 'supergroup' }, text: '大家好' } }, { sendReply: mockSend });
      assert.strictEqual(rGrp.handled, false);

      // 取消訂閱
      await tgBot.handleUpdate({ message: { chat: { id: 1001, type: 'private' }, text: '/stop' } }, { sendReply: mockSend });
      assert.strictEqual(tg.listSubscribers().length, 1);
    } finally {
      if (prevEnv === undefined) delete process.env.TELEGRAM_SUBSCRIBERS_FILE;
      else process.env.TELEGRAM_SUBSCRIBERS_FILE = prevEnv;
      try { fs.unlinkSync(tmpFile); } catch {}
    }
  });

  await tAsync('T3 每人獨立持倉與到價提醒、按鈕回調、自然語言問股與財報預警去重', async () => {
    const tmpUsers = path.join(os.tmpdir(), `tg-users-test-${Date.now()}.json`);
    const prevUsers = process.env.TELEGRAM_USERS_FILE;
    process.env.TELEGRAM_USERS_FILE = tmpUsers;
    try {
      const replies = [];
      const mockSend = async (txt) => { replies.push(txt); };

      // 解析指令與自然語言股票擷取
      assert.deepStrictEqual(tgBot.parseAlertArgs('AAPL <=210'), { symbol: 'AAPL', alert: { buyBelow: 210, enabled: true } });
      assert.deepStrictEqual(tgBot.parseAlertArgs('NVDA >=150'), { symbol: 'NVDA', alert: { takeAbove: 150, enabled: true } });
      assert.deepStrictEqual(tgBot.extractQuerySymbols('幫我比較 NVDA 和 AMD 還有 0700 誰盈虧比好？'), ['0700.HK', 'NVDA', 'AMD']);
      assert.strictEqual(tgBot.isNaturalLanguageQuestion('比較 NVDA 和 AMD 誰比較好？'), true);

      // User 1001 設個人持倉與提醒，User 2002 互不干擾
      await tgBot.handleUpdate({ message: { chat: { id: 1001, type: 'private' }, text: '/buy AAPL 10 200' } }, { sendReply: mockSend });
      await tgBot.handleUpdate({ message: { chat: { id: 1001, type: 'private' }, text: '/alert AAPL <=210' } }, { sendReply: mockSend });
      await tgBot.handleUpdate({ message: { chat: { id: 2002, type: 'private' }, text: '/alert NVDA >=140' } }, { sendReply: mockSend });

      await tgBot.handleUpdate({ message: { chat: { id: 1001, type: 'private' }, text: '/my' } }, { sendReply: mockSend, quotesMap: { AAPL: 220 } });
      assert.ok(replies[replies.length - 1].includes('AAPL') && replies[replies.length - 1].includes('+10.0%'));
      assert.ok(!replies[replies.length - 1].includes('NVDA'), '個人清單應依 chatId 隔離');

      // Inline button callback: 一鍵套用提醒 & 財報查詢
      await tgBot.handleUpdate(
        { callback_query: { id: 'cb1', data: 'act:alert:TSLA:240:225:290', message: { chat: { id: 1001 } } } },
        { sendReply: mockSend, skipAnswer: true }
      );
      assert.ok(replies[replies.length - 1].includes('TSLA') && replies[replies.length - 1].includes('240'));

      // 動態隨機延伸問題按鈕（依財報／風控情境挑選）
      const kb = tgBot.buildStockKeyboard({
        meta: { symbol: 'AAPL' },
        actionPlan: { vetoed: true, levels: { entryUpper: 200, stop: 190, target: 230 } },
        earnings: { available: true, tradingDaysUntil: 4 },
      });
      assert.ok(kb.inline_keyboard.length >= 4, '應包含 2 列功能鈕＋2 列動態問題鈕');
      assert.ok(kb.inline_keyboard[2][0].callback_data.startsWith('act:q:AAPL:'));

      // 盤中排程：只推給觸發的該使用者，且財報預警同一次財報只推一次
      const pushed = [];
      const r1 = await tgBot.runScheduledChecks({
        getQuotes: async () => ({ quotes: [{ symbol: 'AAPL', price: 205 }, { symbol: 'NVDA', price: 130 }, { symbol: 'TSLA', price: 260 }] }),
        getEarnings: async (s) => (s === 'AAPL' ? { available: true, estimated: false, nextDate: '2027-01-28', tradingDaysUntil: 3 } : { available: false }),
        sendText: async (cid, txt) => { pushed.push({ cid, txt }); },
      });
      assert.strictEqual(r1.alertUsers, 1);
      assert.strictEqual(r1.earningsUsers, 1);
      assert.ok(pushed.every((p) => p.cid === '1001'), '只應私訊給 1001，不打擾 2002');

      // 第二次跑同條件：冷卻與財報去重生效 → 0 則重複推送
      const r2 = await tgBot.runScheduledChecks({
        getQuotes: async () => ({ quotes: [{ symbol: 'AAPL', price: 205 }, { symbol: 'NVDA', price: 130 }, { symbol: 'TSLA', price: 260 }] }),
        getEarnings: async (s) => (s === 'AAPL' ? { available: true, estimated: false, nextDate: '2027-01-28', tradingDaysUntil: 3 } : { available: false }),
        sendText: async () => {},
      });
      assert.strictEqual(r2.alertUsers, 0);
      assert.strictEqual(r2.earningsUsers, 0);
    } finally {
      if (prevUsers === undefined) delete process.env.TELEGRAM_USERS_FILE;
      else process.env.TELEGRAM_USERS_FILE = prevUsers;
      try { fs.unlinkSync(tmpUsers); } catch {}
    }
  });

  console.log('\n六、機構級財務與預期差分析（lib/consensus.js & lib/insight-signals.js）');

  const consensus = require('../lib/consensus');
  const insightSignals = require('../lib/insight-signals');

  t('C1 parseConsensus 正確解析 4 季驚喜、前瞻一致預期、估值與目標價離散度', () => {
    const c = consensus.parseConsensus({
      earningsHistory: {
        history: [
          { quarter: { fmt: '2026-03-31' }, epsActual: { raw: 1.65 }, epsEstimate: { raw: 1.60 }, surprisePercent: { raw: 0.03125 } },
          { quarter: { fmt: '2026-06-30' }, epsActual: { raw: 1.80 }, epsEstimate: { raw: 1.70 }, surprisePercent: { raw: 0.0588 } },
          { quarter: { fmt: '2026-09-30' }, epsActual: { raw: 2.10 }, epsEstimate: { raw: 2.00 }, surprisePercent: { raw: 0.05 } },
          { quarter: { fmt: '2026-12-31' }, epsActual: { raw: 2.50 }, epsEstimate: { raw: 2.40 }, surprisePercent: { raw: 0.0417 } },
        ],
      },
      earningsTrend: {
        trend: [
          { period: '0q', endDate: '2027-03-31', earningsEstimate: { avg: { raw: 2.25 } }, revenueEstimate: { avg: { raw: 110e9 }, growth: { raw: 0.085 } }, growth: { raw: 0.12 } },
          { period: '0y', endDate: '2027-09-30', earningsEstimate: { avg: { raw: 8.80 } }, revenueEstimate: { avg: { raw: 430e9 }, growth: { raw: 0.072 } }, growth: { raw: 0.105 } },
        ],
      },
      financialData: {
        currentPrice: { raw: 200 },
        targetMeanPrice: { raw: 240 },
        targetHighPrice: { raw: 300 },
        targetLowPrice: { raw: 180 },
        numberOfAnalystOpinions: { raw: 36 },
        recommendationKey: 'buy',
        ebitda: { raw: 140e9 },
      },
      defaultKeyStatistics: {
        forwardPE: { raw: 28.5 },
        pegRatio: { raw: 2.85 },
        enterpriseToEbitda: { raw: 22.4 },
      },
    }, 200);

    assert.strictEqual(c.available, true);
    assert.strictEqual(c.surpriseSummary.quarters, 4);
    assert.strictEqual(c.surpriseSummary.beatCount, 4);
    assert.ok(c.surpriseSummary.avgSurprisePct > 4);
    assert.strictEqual(c.forward['0q'].epsAvg, 2.25);
    assert.strictEqual(c.forward['0q'].revGrowthPct, 8.5);
    assert.strictEqual(c.valuation.forwardPE, 28.5);
    assert.strictEqual(c.valuation.pegRatio, 2.85);
    assert.strictEqual(c.valuation.evToEbitda, 22.4);
    assert.strictEqual(c.analystTargets.upsidePct, 20);
    assert.strictEqual(c.analystTargets.dispersionPct, 50);
  });

  t('C2 filterSubjectNews 剔除槓桿 ETF 雜訊並區分主角催化劑與間接新聞', () => {
    const nf = insightSignals.filterSubjectNews([
      { title: 'Direxion Daily AAPL Bull 2X Shares ETF launches weekly income' },
      { title: 'Apple beats Q3 earnings and raises revenue guidance' },
      { title: 'Tech sector rallies as Treasury yields pull back' },
    ], { symbol: 'AAPL', name: 'Apple Inc.' });

    assert.strictEqual(nf.filteredOut, 1);
    assert.strictEqual(nf.direct.length, 1);
    assert.strictEqual(nf.direct[0].kind, 'catalyst');
    assert.strictEqual(nf.direct[0].tone, 'positive');
    assert.strictEqual(nf.indirect.length, 1);
  });

  t('C3 detectDivergences 與 formatRuleInsight 捕捉 ROIC/SBC/營運資本/預期差並採正式研報措辭', () => {
    const ctx = {
      analysis: {
        meta: { symbol: 'ACME', name: 'Acme Corp', price: 120, changePercent: -0.5 },
        snapshot: { price: 120, rsi: 58, distMa20Atr: 0.4 },
        score: 74,
      },
      actionPlan: {
        actionLabel: '多頭回調觀察',
        levels: { entryLower: 114, entryUpper: 118, stop: 109, target: 138, riskRewardAtPrice: 1.64 },
      },
      fundamentals: {
        available: true,
        metrics: {
          revenue: { value: 50e9, yoy: 8.0 },
          roic: 22.5,
          sbcToFcfPct: 36.0,
          shareChangeYoyPct: 3.4,
          receivablesYoyPct: 26.0,
          fcfMargin: 18.0,
          fcfToNetIncome: 1.05,
        },
      },
      consensus: {
        available: true,
        surpriseSummary: { quarters: 4, beatCount: 4, missCount: 0, avgSurprisePct: 5.2 },
        valuation: { forwardPE: 31.2, pegRatio: 3.1, evToEbitda: 24.0 },
        analystTargets: { mean: 122, high: 165, low: 95, count: 28, upsidePct: 1.67, dispersionPct: 57.4 },
      },
    };
    const divs = insightSignals.detectDivergences(ctx);
    const ids = divs.map((d) => d.id);
    assert.ok(ids.includes('ROIC_MOAT'));
    assert.ok(ids.includes('HIGH_SBC_DILUTION'));
    assert.ok(ids.includes('WORKING_CAPITAL_WARN'));
    assert.ok(ids.includes('CONSISTENT_BEAT'));
    assert.ok(ids.includes('VALUATION_PRICED_IN'));
    assert.ok(ids.includes('ANALYST_DISPERSION_HIGH'));

    const playbooks = insightSignals.buildPlaybooks(ctx);
    const report = insightSignals.formatRuleInsight({
      symbol: 'ACME',
      facts: { score: 74, vetoed: false, stop: 109 },
      anomalies: divs,
      playbooks,
    });
    assert.ok(report.includes('綜合研判') && report.includes('未持倉策略') && report.includes('已持倉策略'));
    assert.ok(!report.includes('開獎') && !report.includes('別戀戰'), '不應出現口語化措辭');
  });

  t('C4 sec-segments 解析 10-K 分部營收／利潤表、去除巢狀子分部並計算增長貢獻度', () => {
    const secSeg = require('../lib/sec-segments');
    const html = [
      '<table>',
      '<tr><th>Segment Revenue (Details) - USD ($) $ in Millions</th><th>12 Months Ended</th></tr>',
      '<tr><th></th><th>Jan. 25, 2026</th><th>Jan. 26, 2025</th></tr>',
      '<tr><td>Revenue</td><td>$ 200,000</td><td>$ 120,000</td></tr>',
      '<tr><td>Data Center</td><td></td><td></td></tr>',
      '<tr><td>Revenue</td><td>180,000</td><td>100,000</td></tr>',
      '<tr><td>Operating income</td><td>120,000</td><td>65,000</td></tr>',
      '<tr><td>Compute</td><td></td><td></td></tr>',
      '<tr><td>Revenue</td><td>150,000</td><td>85,000</td></tr>',
      '<tr><td>Networking</td><td></td><td></td></tr>',
      '<tr><td>Revenue</td><td>30,000</td><td>15,000</td></tr>',
      '<tr><td>Gaming</td><td></td><td></td></tr>',
      '<tr><td>Revenue</td><td>20,000</td><td>20,000</td></tr>',
      '<tr><td>Operating income</td><td>8,000</td><td>7,000</td></tr>',
      '<tr><td>X</td><td>- Definition</td></tr>',
      '</table>',
    ].join('');
    const parsed = secSeg.parseSegmentTable(html);
    assert.strictEqual(parsed.segments.length, 2, '應自動折疊 Compute+Networking 至 Data Center 子分部');
    assert.strictEqual(parsed.segments[0].name, 'Data Center');
    assert.strictEqual(parsed.segments[0].sharePct, 90);
    assert.strictEqual(parsed.segments[0].yoyPct, 80);
    assert.strictEqual(parsed.segments[0].growthContributionPct, 66.7);
    assert.strictEqual(parsed.segments[0].opMarginPct, 66.7);
    assert.strictEqual(parsed.segments[0].subSegments.length, 2);
  });

  t('C5 assessPricingAndExpectations 整合分部增速、計價狀態與三情景推演', () => {
    const gap = consensus.assessPricingAndExpectations({
      segments: { available: true, totalRevenueYoyPct: 12.0, summary: { topSegment: { name: 'Cloud', sharePct: 68, yoyPct: 26 } } },
      consensus: {
        available: true,
        forward: { '0y': { epsAvg: 10.0, revGrowthPct: 18.0, epsGrowthPct: 20.0 } },
        valuation: { forwardPE: 32.0, pegRatio: 2.9, price: 320 },
        analystTargets: { mean: 325, high: 380, low: 260, upsidePct: 1.56, dispersionPct: 36.9 },
        surpriseSummary: { quarters: 4, beatCount: 4, missCount: 0, avgSurprisePct: 5.0 },
      },
    });
    assert.strictEqual(gap.available, true);
    assert.strictEqual(gap.growthComparison.stance, 'reaccelerating');
    assert.strictEqual(gap.pricedIn.status, 'priced_in');
    assert.strictEqual(gap.scenarios.rows.length, 3);
    assert.ok(gap.scenarios.rows[0].impliedPrice > gap.scenarios.rows[1].impliedPrice);
    assert.ok(gap.scenarios.rows[1].impliedPrice > gap.scenarios.rows[2].impliedPrice);

    const divs = insightSignals.detectDivergences({
      segments: { available: true, summary: { topSegment: { name: 'Cloud', sharePct: 68, yoyPct: 26 }, fastestDriver: { name: 'Cloud', sharePct: 68, yoyPct: 26, growthContributionPct: 14.5 } } },
      expectationGap: gap,
    });
    const ids = divs.map((d) => d.id);
    assert.ok(ids.includes('SEGMENT_CONCENTRATION_HIGH'));
    assert.ok(ids.includes('CORE_ENGINE_GROWTH'));
    assert.ok(ids.includes('CONSENSUS_REACCELERATION_BET'));
  });

  console.log('\n七、三池選股、機構量價足跡與真假空間評定（lib/smart-money.js & lib/three-pool-screener.js）');

  const smartMoney = require('../lib/smart-money');
  const threePool = require('../lib/three-pool-screener');

  t('M1 analyzeSmartMoney 正確區分「縮量守底確認（機構承接）」與「放量派發」', () => {
    // 構造 25 根日線：前 20 根在 100 附近，第 22 根恐慌急跌放量長下影 (CLV=0.82)，隨後 3 根縮量守住低點
    const bars = [];
    for (let i = 0; i < 20; i++) {
      bars.push({ date: `2026-10-${String(i + 1).padStart(2, '0')}`, open: 100, high: 102, low: 98, close: 100, volume: 1000 });
    }
    bars.push({ date: '2026-10-21', open: 98, high: 99, low: 90, close: 91, volume: 1400 });
    // 恐慌出清日：量比 > 2.5x，低點 85，收 91.5 → CLV = 6.5 / 8 = 0.81
    bars.push({ date: '2026-10-22', open: 90, high: 93, low: 85, close: 91.5, volume: 2800 });
    // 隨後 3 日縮量守底（量 < 0.7x，收盤守在 88–90 > 85）
    bars.push({ date: '2026-10-23', open: 91, high: 92, low: 88, close: 89.5, volume: 700 });
    bars.push({ date: '2026-10-24', open: 89.5, high: 91, low: 87.5, close: 89.0, volume: 650 });
    bars.push({ date: '2026-10-25', open: 89, high: 91.5, low: 88.5, close: 90.5, volume: 620 });

    const r = smartMoney.analyzeSmartMoney(bars);
    assert.strictEqual(r.available, true);
    assert.strictEqual(r.stoppingVolume.found, true);
    assert.strictEqual(r.wyckoffTest.passed, true);
    assert.strictEqual(r.signal, 'wyckoff_confirmed');
    assert.strictEqual(r.isOversoldCandidate, true);
    assert.ok(r.institutionalScore >= 85);

    // 構造放量派發：最後一日放量 2.6x 且收在當日最低 (CLV=0.05)
    const distBars = bars.slice(0, 21).concat([
      { date: '2026-10-22', open: 95, high: 96, low: 86, close: 86.5, volume: 2800 },
    ]);
    const rDist = smartMoney.analyzeSmartMoney(distBars);
    assert.strictEqual(rDist.signal, 'distribution');
    assert.strictEqual(rDist.isOversoldCandidate, false);
  });

  t('M2 assessUpsideQuality 正確區分真空間與假空間警示', () => {
    const good = smartMoney.assessUpsideQuality({
      price: 100,
      techTarget: 122,
      riskReward: 2.5,
      consensus: {
        available: true,
        analystTargets: { mean: 128, upsidePct: 28, dispersionPct: 25 },
        surpriseSummary: { quarters: 4, beatCount: 4, missCount: 0 },
      },
      expectationGap: { available: true, pricedIn: { status: 'underpriced' } },
      earnings: { available: true, estimated: false, tradingDaysUntil: 20 },
      smartMoney: { available: true, signal: 'wyckoff_confirmed', label: '🟢 縮量守底確認', isOversoldCandidate: false },
      sectorQuadrant: 'leading',
    });
    assert.strictEqual(good.qualityCode, 'high_conviction');
    assert.ok(good.effectiveUpsidePct >= 20);

    const trap = smartMoney.assessUpsideQuality({
      price: 100,
      techTarget: 130,
      riskReward: 2.0,
      consensus: {
        available: true,
        analystTargets: { mean: 145, upsidePct: 45, dispersionPct: 62 },
        surpriseSummary: { quarters: 4, beatCount: 1, missCount: 3 },
      },
      smartMoney: { available: true, signal: 'distribution', label: '⚠️ 放量派發', dropAttribution: 'alpha_drop' },
    });
    assert.strictEqual(trap.qualityCode, 'fake_upside');
    assert.ok(trap.fakeReasons.length >= 2);
  });

  t('M3 preFilterCandidates 依三大策略池正確分流候選股', () => {
    const mockQuotes = [
      // 順勢股：高於 200MA 且貼近 50MA
      { symbol: 'MSFT', regularMarketPrice: 420, fiftyDayAverage: 410, twoHundredDayAverage: 390, averageDailyVolume3Month: 2e7, forwardPE: 32, marketCap: 3e12, fiftyTwoWeekHighChangePercent: -0.04 },
      // 急跌股：低於 50MA 15%，大市值高流動性
      { symbol: 'NVDA', regularMarketPrice: 120, fiftyDayAverage: 142, twoHundredDayAverage: 128, averageDailyVolume3Month: 5e7, forwardPE: 24, marketCap: 2.9e12, fiftyTwoWeekHighChangePercent: -0.22 },
      // 估值股：低遠期 P/E 14x，高於 200MA
      { symbol: 'JPM', regularMarketPrice: 210, fiftyDayAverage: 205, twoHundredDayAverage: 195, averageDailyVolume3Month: 1e7, forwardPE: 14, marketCap: 6e11, fiftyTwoWeekHighChangePercent: -0.10 },
    ];
    const tList = threePool.preFilterCandidates(mockQuotes, { strategyPool: 'trend', strongSectorOnly: false });
    const oList = threePool.preFilterCandidates(mockQuotes, { strategyPool: 'oversold', strongSectorOnly: false });
    const vList = threePool.preFilterCandidates(mockQuotes, { strategyPool: 'value', strongSectorOnly: false });
    assert.ok(tList.some((x) => x.symbol === 'MSFT'));
    assert.ok(oList.some((x) => x.symbol === 'NVDA') && !oList.some((x) => x.symbol === 'MSFT'));
    assert.ok(vList.some((x) => x.symbol === 'JPM'));
  });

  console.log('\n八、白名單制登入、本機免登入與個人定制（lib/auth.js）');

  const authMod = require('../lib/auth');

  t('U1 白名單帳號驗證、scrypt 雜湊與簽章 Session 檢驗', () => {
    const store = authMod.createAuthStore({
      filePath: null,
      seedEnv: 'admin:SuperPass1:admin:管理員;alice:AlicePass2:member:Alice',
      secret: 'unit-test-secret',
    });
    assert.strictEqual(store.listUsers().length, 2);

    const bad = store.authenticate('alice', 'wrong', '1.2.3.4');
    assert.strictEqual(bad.ok, false);

    const ok = store.authenticate('alice', 'AlicePass2', '1.2.3.4');
    assert.strictEqual(ok.ok, true);
    assert.strictEqual(ok.user.role, 'member');

    const verified = store.verifySession(ok.token);
    assert.strictEqual(verified.username, 'alice');
    assert.strictEqual(store.verifySession(ok.token + 'tampered'), null);
  });

  t('U2 本機自動以管理員免登入，遠端未登入攔截，且一般成員不可越權改模組', () => {
    const store = authMod.createAuthStore({
      filePath: null,
      seedEnv: 'admin:SuperPass1:admin;bob:BobPass123:member',
      secret: 'unit-test-secret-2',
    });
    // 本機無 cookie → 自動管理員
    const localAuto = store.resolveRequestUser({ headers: {} }, true);
    assert.strictEqual(localAuto.authenticated, true);
    assert.strictEqual(localAuto.user.role, 'admin');
    assert.strictEqual(localAuto.via, 'local-auto');

    // 遠端無 cookie → 未登入
    const remoteAnon = store.resolveRequestUser({ headers: {} }, false);
    assert.strictEqual(remoteAnon.authenticated, false);

    // 管理員限制 bob 關閉宏觀模組，bob 自行更新個人設定時不可越權打開宏觀
    store.upsertUser({ username: 'bob', profile: { equity: 50000, modules: { macro: false, screen: true } } });
    const upd = store.updateOwnProfile('bob', { profile: { equity: 80000, modules: { macro: true } } });
    assert.strictEqual(upd.ok, true);
    assert.strictEqual(upd.user.profile.equity, 80000);
    assert.strictEqual(upd.user.profile.modules.macro, false, '一般成員不可自行開啟管理員關閉的模組');

    // 防止刪除最後一位管理員
    const delLast = store.deleteUser('admin');
    assert.strictEqual(delLast.ok, false);
    assert.strictEqual(delLast.code, 'LAST_ADMIN');
  });

  await tAsync('U3 分人 Telegram 推送：網頁自選到價提醒只推給本人，專屬精選依個人風控算股數', async () => {
    const dispatcher = require('../lib/user-tg-dispatcher');
    const store = authMod.createAuthStore({
      filePath: null,
      seedEnv: 'alice:AlicePass1:member:Alice;bob:BobPass123:member:Bob',
      secret: 'unit-test-secret-3',
    });
    store.upsertUser({ username: 'alice', profile: { equity: 50000, riskPct: 1, defaultPool: 'oversold', telegramChatId: '111111' } });
    store.upsertUser({ username: 'bob', profile: { equity: 200000, riskPct: 2, defaultPool: 'trend', telegramChatId: '222222' } });

    const aliceWl = watchlist.create({ filePath: null });
    aliceWl.add({ symbol: 'AAPL', name: 'Apple' });
    aliceWl.updateItem('AAPL', {
      position: { shares: 20, avgCost: 190 },
      alert: { buyBelow: 205, enabled: true },
    });
    const bobWl = watchlist.create({ filePath: null });
    bobWl.add({ symbol: 'NVDA', name: 'NVIDIA' });
    bobWl.updateItem('NVDA', { alert: { takeAbove: 200, enabled: true } });

    const sent = [];
    const res = await dispatcher.checkWebUserAlerts({
      authStore: store,
      getWatchStoreForUser: (u) => (u.username === 'alice' ? aliceWl : bobWl),
      getQuotes: async () => ({ quotes: [{ symbol: 'AAPL', price: 200 }, { symbol: 'NVDA', price: 150 }] }),
      sendToChat: async (cid, html) => { sent.push({ cid, html }); return { ok: true }; },
    });
    assert.strictEqual(res.notifiedUsers, 1);
    assert.strictEqual(sent.length, 1);
    assert.strictEqual(sent[0].cid, '111111', '只應推送給觸發的 Alice，不可打擾 Bob');
    assert.ok(sent[0].html.includes('AAPL') && sent[0].html.includes('Alice'));

    // 專屬精選依不同帳戶規模換算不同股數（Alice $50k*1%=$500 / $10止蝕 = 50股；Bob $200k*2%=$4000 / $10 = 400股）
    const mockScreen = {
      poolMeta: { label: '🛡️ 急跌錯殺機構承接池' },
      rows: [{ symbol: 'NVDA', price: 120, zoneLower: 115, zoneUpper: 120, zoneStop: 110, upsideQuality: { qualityLabel: '🛡️ 錯殺承接', effectiveUpsidePct: 25 }, smartMoney: { label: '🟢 縮量守底確認' } }],
    };
    const msgAlice = dispatcher.formatPersonalizedDigest(store.listUsers().find((x) => x.username === 'alice'), mockScreen);
    const msgBob = dispatcher.formatPersonalizedDigest(store.listUsers().find((x) => x.username === 'bob'), mockScreen);
    assert.ok(msgAlice.includes('50 股'), 'Alice 應算出 50 股');
    assert.ok(msgBob.includes('400 股'), 'Bob 應算出 400 股');

    // TG /id 指令回傳個人 chatId
    const idReplies = [];
    await tgBot.handleUpdate({ message: { chat: { id: 888999, type: 'private' }, text: '/id' } }, { sendReply: async (txt) => idReplies.push(txt) });
    assert.ok(idReplies[0].includes('888999'));
  });

  console.log(`\n結果：${pass} 通過 / ${fail} 失敗`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
