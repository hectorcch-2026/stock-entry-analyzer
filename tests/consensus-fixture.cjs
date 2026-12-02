#!/usr/bin/env node
'use strict';

/**
 * 匯總呈現的固定測試資料（e2e-consensus 與幾何檢測共用）。
 *
 * 抽成獨立模組的理由：幾何檢測需要同一份資料，
 * 若兩邊各抄一份，改了一邊另一邊就會開始驗一個不存在的畫面。
 * 選 .cjs 而不是 .json：內容含中文與註解標記，JSON 不接受註解，
 * 而把註解全刪掉會讓下一個人不知道為什麼選這組值。
 */

module.exports = {
  ok: true,
  symbol: 'TEST',
  question: '',
  mode: 'llm',
  answer: '## 結論\n短期偏空，建議觀望。營收衰退，獲利惡化，風險明顯。\n\n## 依據\n技術面跌破均線。',
  quote: { price: 100.5, changePct: -2.1, currency: 'HKD' },
  signals: {
    bias: 'bearish', biasLabel: '偏空', risk: 'elevated', confidence: 'medium',
    observations: [], conflicts: [],
    sources: { trend: { ok: true }, peak: { ok: true } },
    from: 'agent:kline_signals',
  },
  research: [
    {
      agent: 'bull', label: '多方論點', status: 'completed', ms: 3100,
      toolCalls: [{ name: 'quote', ok: true }], error: null,
      tier: 'quick', tools: ['quote', 'news'],
      stance: { side: 'bearish', score: -3, excerpt: '多方論點站不住，找不到有效的支撐。' },
      report: '## 結論\n多方論點站不住，找不到有效的支撐。\n\n## 風險\n若跌破前低則更弱。',
    },
    {
      agent: 'bear', label: '空方論點', status: 'completed', ms: 2900,
      toolCalls: [{ name: 'quote', ok: true }, { name: 'news', ok: true }], error: null,
      tier: 'quick', tools: ['quote', 'news'],
      stance: { side: 'bearish', score: -5, excerpt: '均線下彎、量能萎縮，空方掌握主導。' },
      report: '## 結論\n均線下彎、量能萎縮，空方掌握主導。\n\n## 依據\n跌破月線且未收復。',
    },
    {
      agent: 'technical', label: '技術面研究', status: 'completed', ms: 4200,
      toolCalls: [{ name: 'candles', ok: true }], error: null,
      tier: 'deep', tools: ['candles', 'indicators'],
      stance: { side: 'bearish', score: -4, excerpt: '跌破月線，MACD 死叉，走弱確立。' },
      report: '## 結論\n跌破月線，MACD 死叉，走弱確立。',
    },
    {
      agent: 'fundamental', label: '基本面研究', status: 'completed', ms: 5100,
      toolCalls: [{ name: 'financials', ok: true }], error: null,
      tier: 'deep', tools: ['financials'],
      stance: { side: 'bullish', score: 3, excerpt: '本益比低估，現金流健康，值得留意。' },
      report: '## 結論\n本益比低估，現金流健康，值得留意。',
    },
    {
      agent: 'news', label: '消息面研究', status: 'failed', ms: 800,
      toolCalls: [{ name: 'news', ok: false, error: 'timeout' }],
      error: { kind: 'timeout', message: '新聞來源逾時' },
      tier: 'quick', tools: ['news'],
      stance: { side: 'neutral', score: 0, excerpt: null },
      report: null,
    },
    {
      agent: 'risk', label: '風險管理', status: 'capped', ms: 6000,
      toolCalls: [{ name: 'quote', ok: true }], error: null,
      tier: 'quick', tools: ['quote'],
      stance: { side: 'neutral', score: 0, excerpt: '最大虧損情境為跳空跌破停損。' },
      report: '## 結論\n最大虧損情境為跳空跌破停損。\n\n（步數用盡）',
    },
  ],
  consensus: {
    ok: true,
    members: [
      { agent: 'bull', label: '多方論點', role: 'advocate', stanceFree: false, status: 'completed',
        partial: false, hasReport: true, side: 'bearish', score: -3, againstRole: true,
        priorSide: 'bullish', ms: 3100, tools: ['quote', 'news'], report: '…', error: null },
      { agent: 'bear', label: '空方論點', role: 'advocate', stanceFree: false, status: 'completed',
        partial: false, hasReport: true, side: 'bearish', score: -5, againstRole: false,
        priorSide: 'bearish', ms: 2900, tools: ['quote', 'news'], report: '…', error: null },
      { agent: 'technical', label: '技術面研究', role: 'evidence', stanceFree: false, status: 'completed',
        partial: false, hasReport: true, side: 'bearish', score: -4, againstRole: false,
        priorSide: null, ms: 4200, tools: ['candles', 'indicators'], report: '…', error: null },
      { agent: 'fundamental', label: '基本面研究', role: 'evidence', stanceFree: false, status: 'completed',
        partial: false, hasReport: true, side: 'bullish', score: 3, againstRole: false,
        priorSide: null, ms: 5100, tools: ['financials'], report: '…', error: null },
      { agent: 'news', label: '消息面研究', role: 'evidence', stanceFree: false, status: 'failed',
        partial: false, hasReport: false, side: 'neutral', score: 0, againstRole: false,
        priorSide: null, ms: 800, tools: ['news'], report: null, error: { message: '逾時' } },
      { agent: 'risk', label: '風險管理', role: 'evidence', stanceFree: true, status: 'capped',
        partial: true, hasReport: true, side: 'neutral', score: 0, againstRole: false,
        priorSide: null, ms: 6000, tools: ['quote'], report: '…', error: null },
    ],
    tally: {
      evidence: { bullish: 1, bearish: 1, neutral: 0, total: 2 },
      advocates: { bullish: 0, bearish: 2, neutral: 0, total: 2 },
      failed: 1,
      partial: 1,
    },
    lean: 'divided',
    leanText: '證據面分歧（偏多 1、偏空 1）',
    disagreements: [
      { a: 'technical', b: 'fundamental', aSide: 'bearish', bSide: 'bullish',
        aScore: -4, bScore: 3,
        note: '技術面研究（偏空） 與 基本面研究（偏多） 方向相反' },
    ],
    againstRole: [
      { agent: 'bull', label: '多方論點', priorSide: 'bullish', actualSide: 'bearish' },
    ],
    answer: {
      side: 'bearish', score: -3, relation: 'diverge',
      note: '彙整結論的方向與證據面相反。這是整份研究最該被追問的地方。',
    },
    vsRules: {
      ruleBias: 'bearish', ruleRisk: 'elevated', ruleConfidence: 'medium',
      relation: 'oppose',
      note: '研究員的方向與圖形訊號相反。兩者都是獨立判讀，這個落差本身比任一方單獨的結論更值得注意。',
    },
    howToRead: [
      '多方／空方是**被指派**的角色，它們的立場不構成投票。',
      '技術、基本面、消息面才是證據面；風險管理不給方向。',
      '證據面 2:1 的多數在三個樣本上沒有統計意義。',
    ],
  },
  stats: { subagentsStarted: 6, subagentsLimit: 6, dataCallsLimit: 4, elapsedMs: 41000 },
  note: 'AI 已彙整',
  llm: { model: 'test-model', hant: true },
};
