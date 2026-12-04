'use strict';

/**
 * 候選池的終端機輸出格式
 * ================================================================
 *
 * ⚠ 這個檔案只做「排版」，不做任何計算。
 * 所有數值都來自 lib/vcp-pool.js，這裡不重算、不判斷、不補值。
 *
 * ── 為什麼指標標題要加 "!" ──────────────────────────────────
 *
 * "!" 的用途是提醒讀者：**這個數字有前提，不是直觀可讀的**。
 * 具體來說，加了 "!" 的指標至少踩到下列其中一種情況：
 *
 *   · 它的方向與直覺相反（例如均線糾結度：越大反而 f60 越好）
 *   · 它需要特定的測量點（例如量能萎縮取的是突破**前一日**）
 *   · 它的分母有特別處理（例如 RVOL 分母不含當日）
 *   · 它的資訊可能已被其他條件吸納（例如 ATR 比在候選池內無排序力）
 *
 * 換句話說，"!" 的意思是「別直接照字面讀它」。
 * 每個 "!" 後面都跟著一段說明，說明這個前提是什麼。
 */

const HARD_ORDER = ['gapPct', 'rvol', 'clv', 'bbwPct'];

/** 把 0.025 印成 "> 2.50%" 這種帶方向的門檻文字 */
function thrText(c) {
  const sign = c.cmp === 'gt' ? '>' : '<';
  if (c.unit === '%') return `${sign} ${(c.threshold * 100).toFixed(2)}%`;
  if (c.unit === 'x') return `${sign} ${c.threshold.toFixed(2)}x`;
  return `${sign} ${c.threshold.toFixed(2)}`;
}

/** 把實際值印成帶單位的字串 */
function valText(c) {
  if (!Number.isFinite(c.value)) return 'n/a';
  if (c.unit === '%') return `${(c.value * 100).toFixed(2)}%`;
  if (c.unit === 'x') return `${c.value.toFixed(2)}x`;
  return c.value.toFixed(3);
}

/**
 * 印出完整報告。
 *
 * @param {object} pool buildPool() 的回傳值
 * @param {object} [opts]
 * @param {number} [opts.limit=20] 最多印幾檔
 * @param {boolean} [opts.showMeanings=true] 是否附指標意義說明
 */
function render(pool, opts = {}) {
  const W = 86;
  const line = '='.repeat(W);
  const thin = '-'.repeat(W);
  const limit = Number.isInteger(opts.limit) ? opts.limit : 20;
  const showMeanings = opts.showMeanings !== false;
  const L = [];

  L.push('');
  L.push(line);
  L.push('  跳空突破 — 候選池（GAP-UP BREAKOUT CANDIDATE POOL）');
  L.push('  ⚠ 這是候選清單，不是買進訊號');
  L.push(line);
  L.push('');
  L.push(`  資料日期：${pool.asOf || 'n/a'}    產生時間：${pool.generatedAt}`);
  L.push(`  評估標的：${pool.stats.universe} 檔 → 通過硬門檻 ${pool.stats.qualified} 檔`);
  L.push('');
  L.push(`  ${pool.disclaimer}`);
  L.push('');

  /* ============ 第一層：硬性門檻 ============ */
  L.push(thin);
  L.push('  【第一層】硬性門檻（4 條，全部成立才進候選池）');
  L.push(thin);
  L.push('');
  L.push('  這些是「資格」，不是分數。任一條不成立就不進清單，沒有補償機制。');
  L.push('  全部皆為當日可觀測（只用突破日及之前的資料）。');
  L.push('');

  const f0 = pool.candidates[0] || pool.rejected[0];
  /*
   * ⚠ 這裡刻意不從樣本紀錄取門檻，而是從 HARD_FILTERS 定義本身取。
   *
   * 初版寫成「從第一筆候選／被拒紀錄讀 hardFilters」，結果候選為 0 時
   * 整段說明空白——而「今天沒有標的」正是最需要讀者看懂門檻是什麼的時候。
   * 說明文字屬於**規格**，不該依賴當天剛好有資料。
   */
  const { HARD_FILTERS } = require('./vcp-pool');
  for (const hf of HARD_FILTERS) {
    const c = {
      label: hf.label,
      threshold: pool.thresholds && Number.isFinite(pool.thresholds[hf.param])
        ? pool.thresholds[hf.param] : hf.threshold,
      cmp: hf.cmp,
      unit: hf.unit,
      meaning: hf.meaning,
      note: hf.note,
    };
    const blocked = pool.stats.rejectedByFilter[hf.key] || 0;
    L.push(`  ! ${c.label.padEnd(14)} ${thrText(c).padEnd(14)} 擋下 ${blocked} 檔`);
    if (showMeanings) {
      wrap(c.meaning, W - 8, '      ').forEach((s) => L.push(s));
      if (c.note) {
        wrap(`※ ${c.note}`, W - 8, '      ').forEach((s) => L.push(s));
      }
    }
    L.push('');
  }

  /* ============ 第二層：排序 ============ */
  L.push(thin);
  L.push('  【第二層】排序依據（3 條，只在候選池內部決定先後）');
  L.push(thin);
  L.push('');
  L.push('  ⚠ 這些不淘汰任何人。分數低只是排在後面，仍然是一筆候選。');
  L.push('  ⚠ 分數高低不代表勝率高低——它只代表「在這一批候選裡相對較好」。');
  L.push('');

  const rf = pool.rankDetailSample || null;
  /*
   * 同樣的理由：排序說明來自 RANK_FEATURES 定義，不依賴當天有無候選。
   */
  const { RANK_FEATURES } = require('./vcp-pool');
  for (const rfDef of RANK_FEATURES) {
    const w = `${(rfDef.weight * 100).toFixed(0)}%`;
    const dir = rfDef.direction === 'desc' ? '數值越大→分數越高' : '數值越小→分數越高';
    const tag = rfDef.weight === 0 ? '（不計分）' : '';
    L.push(`  ! ${rfDef.label.padEnd(12)} 權重 ${w.padStart(4)}${tag}   ${dir}`);
    if (showMeanings) {
      wrap(rfDef.meaning, W - 8, '      ').forEach((s) => L.push(s));
      if (rfDef.evidence) {
        wrap(`實測：r=${rfDef.evidence.r}（n=${rfDef.evidence.n}, t=${rfDef.evidence.t}）。${rfDef.evidence.note}`,
          W - 8, '      ').forEach((s) => L.push(s));
      }
    }
    L.push('');
  }

  /* ============ 候選清單 ============ */
  L.push(thin);
  L.push(`  【候選清單】共 ${pool.candidates.length} 檔（依排序分數由高到低）`);
  L.push(thin);
  L.push('');

  if (!pool.candidates.length) {
    L.push('  今天沒有符合條件的標的。');
    L.push('');
  } else {
    /*
     * 表頭：4 條硬門檻的實際數值 + 排序分數。
     * 用 "!" 標在欄名上，與上面的說明對應。
     */
    L.push('  排名  代號    收盤      !跳空      !RVOL     !CLV      !BBW分位   !排序分');
    L.push('  ' + '-'.repeat(W - 4));
    pool.candidates.slice(0, limit).forEach((c, idx) => {
      const g = (k) => {
        const x = c.hardFilters.find((y) => y.key === k);
        return x ? valText(x) : 'n/a';
      };
      L.push('  ' + String(idx + 1).padStart(4)
        + '  ' + String(c.symbol).padEnd(7)
        + String(Number.isFinite(c.close) ? c.close.toFixed(2) : 'n/a').padStart(8)
        + g('gapPct').padStart(10)
        + g('rvol').padStart(10)
        + g('clv').padStart(9)
        + g('bbwPct').padStart(11)
        + String(c.rankScore == null ? 'n/a' : c.rankScore.toFixed(1)).padStart(10));
    });
    if (pool.candidates.length > limit) {
      L.push('');
      L.push(`  （另有 ${pool.candidates.length - limit} 檔未列出，用 --limit 調整）`);
    }
    L.push('');
    L.push('  ! 排序分 0–100：池內百分位的加權平均。80 分 = 贏過池內 80% 的候選。');
    L.push('    僅用於決定「先看哪幾檔」，不代表期望報酬或勝率。');
    if (pool.candidates.length < 2) {
      /*
       * 只有 1 檔時百分位退化成 0，看起來像「墊底」。
       * 這裡明講「無法排序」，避免使用者把缺資訊讀成壞結果。
       */
      L.push('    ⚠ 池內只有 1 檔，無法做池內比較，故排序分顯示 n/a。');
      L.push('      這不代表它不好，只代表沒有其他標的可以相比。');
    }
    L.push('');

    /* 排序分數的組成明細（只印前幾檔，供檢視） */
    if (pool.candidates.length >= 2) {
      const first = pool.candidates[0];
      L.push('  排序分明細（第 1 名）：');
      for (const d of first.rankDetail) {
        const v = Number.isFinite(d.value)
          ? (d.key === 'maSqueeze' || d.key === 'atrRatio' ? (d.value * 100).toFixed(2) + '%' : d.value.toFixed(3))
          : 'n/a';
        const s = d.score == null ? 'n/a' : (d.score * 100).toFixed(0);
        const contrib = d.weight > 0 && d.score != null
          ? `  貢獻 ${(d.score * d.weight * 100).toFixed(1)} 分`
          : '  不計分（權重 0）';
        L.push(`    ${d.label.padEnd(12)} 值 ${v.padStart(9)}   池內分數 ${String(s).padStart(3)}${contrib}`);
      }
      if (first.rankMissing && first.rankMissing.length) {
        L.push(`    ⚠ 缺值項目（已從分母排除，未壓低總分）：${first.rankMissing.join(', ')}`);
      }
      L.push('');
    }
  }

  /* ============ 被拒統計 ============ */
  L.push(thin);
  L.push('  【被拒統計】');
  L.push(thin);
  L.push('');
  L.push('  一檔可同時缺多條，故加總大於被拒總數，這是正常的。');
  L.push('');
  for (const key of HARD_ORDER) {
    const n = pool.stats.rejectedByFilter[key] || 0;
    const total = pool.stats.rejected || 1;
    const bar = '#'.repeat(Math.round((n / total) * 30));
    L.push(`    ${key.padEnd(10)} ${String(n).padStart(4)} 檔  ${bar}`);
  }
  L.push('');

  /* ============ 備註 ============ */
  L.push(thin);
  L.push('  【"!" 標記的意義】');
  L.push(thin);
  L.push('');
  wrap('標題含 "!" 的指標，代表它的數字有需要先知道的前提，不能直接照字面讀：'
    + '方向可能與直覺相反、測量點可能不在當天、分母可能有特別處理、'
    + '或它的資訊已被其他條件吸納。每一項的具體說明都附在上方對應位置。',
  W - 6, '  ').forEach((s) => L.push(s));
  L.push('');

  return L.join('\n');
}

/** 簡單文字換行（中英混排按字數估，夠用即可） */
function wrap(text, width, indent) {
  const out = [];
  let cur = '';
  for (const ch of String(text)) {
    cur += ch;
    // 粗略估計：中文佔 2 寬
    const w = [...cur].reduce((a, c) => a + (/[\u4e00-\u9fff]/.test(c) ? 2 : 1), 0);
    if (w >= width) {
      out.push(indent + cur);
      cur = '';
    }
  }
  if (cur) out.push(indent + cur);
  return out;
}

module.exports = { render, thrText, valText, wrap };
