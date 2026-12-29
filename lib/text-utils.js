'use strict';

/**
 * 共用文字切句工具（lib/article-fetch、lib/news-sides、lib/news-viewpoints 共用）
 * ============================================================================
 * 集中維護英文月份／縮寫保護規則（Jan.–Dec.、a.m./p.m.、U.S.、Inc. 等），
 * 避免各新聞分析模組各寫一份而遺漏縮寫保護。
 */

const MONTH_ABBR_RE = /\b(Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec|Mon|Tue|Wed|Thu|Fri|Sat|Sun)\./g;
const COMMON_ABBR_RE = /\b(a\.m|p\.m|U\.S|U\.K|Inc|Ltd|Co|Corp|Mr|Ms|Mrs|Dr|No|vs|etc|e\.g|i\.e|Jr|Sr|St)\./gi;

/**
 * 將中英混合文章切成句子陣列。
 *
 * @param {string} text
 * @param {object} [opts]
 * @param {number} [opts.minLen=25]               最小句長（低於此長度過濾）
 * @param {boolean} [opts.fallbackWhole=false]    全部過濾後是否退回原文（單元素陣列）
 * @param {boolean} [opts.strictEnglish=false]    英文句號是否要求後接大寫／數字／括號
 */
function splitSentences(text, opts) {
  const o = opts || {};
  const minLen = Number.isFinite(o.minLen) ? o.minLen : 25;
  const s = o.strictEnglish ? String(text || '').replace(/\s+/g, ' ').trim() : String(text || '');
  if (!s) return [];

  const guarded = s
    .replace(MONTH_ABBR_RE, '$1<DOT>')
    .replace(COMMON_ABBR_RE, '$1<DOT>');

  const splitter = o.strictEnglish
    ? /(?<=[。！？；])|(?<=[.!?])\s+(?=[A-Z0-9"'（(])|(?<=[.!?])$/
    : /(?<=[。！？])|(?<=[.!?])\s+/;

  const parts = guarded
    .split(splitter)
    .map((x) => x.replace(/<DOT>/g, '.').trim())
    .filter((x) => x.length >= minLen);

  return (parts.length || !o.fallbackWhole) ? parts : [s];
}

module.exports = { splitSentences };
