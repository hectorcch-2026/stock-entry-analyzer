'use strict';

/* ================================================================
   區間走勢的 AI 解讀層
   ================================================================

   ── 職責邊界 ────────────────────────────────────────────────
   lib/range-analysis.js   算數字（確定性，可單元測試）
   lib/range-ai.js         把數字講成人話（LLM，可失敗）
   server.js               串起來、快取、回錯誤

   ── 為什麼要分兩層 ──────────────────────────────────────────
   如果讓 LLM 直接吃 K 線陣列，它會自己找高低點，而那些點
   無法核對。分層後，模型手上只有「已算好的結論」，
   超出範圍的數字一律被 llm.auditNumbers 攔下。

   ── 失敗時的行為 ────────────────────────────────────────────
   LLM 不可用（沒設 key、超時、HTTP 錯、輸出被判定幻覺）
   一律回退到「規則型敘述」——由 range-analysis 的結論直接
   組句，資訊量略低但**每一句都可核對**。
   絕不因為 AI 掛掉就顯示空白，也絕不顯示未經查核的內容。
   ================================================================ */

const llm = require('./llm');
const rangeAnalysis = require('./range-analysis');

/* 系統提示與使用者提示分開：
 * 系統提示定義「你是什麼、不可以做什麼」，各次呼叫相同，
 * 供應商可以快取；使用者提示才是這次的資料。 */
const SYSTEM_PROMPT = [
  '你是金融走勢的敘述者，不是分析師。你的唯一工作是把已計算完成的事實',
  '改寫成條理清晰的繁體中文說明。',
  '',
  '嚴格規則：',
  '1. 只能使用我提供的數字。不可新增、推算、四捨五入到不同的值，或猜測任何未提供的數值。',
  '2. 不可預測未來價格，不可給出買賣建議，不可使用「應該會」「即將」「勢必」等預測語氣。',
  '3. 若某段事實標明無法判斷，就照實說「這段無法判斷」並說明原因，不要補空話。',
  '4. 若整體資料不足，只說明原因，不要描述走勢。',
  '5. 輸出必須是下列四個段落，每段 1–3 句，段落標題照抄：',
  '   【時間範圍】【價格趨勢】【關鍵價位】【成交量與型態】',
  '6. 不要加開場白、不要加結語、不要加免責聲明（免責聲明由介面顯示）。',
].join('\n');

/**
 * 補審「純整數」——auditNumbers 抓不到的那一半。
 *
 * ── 為什麼需要這個 ──────────────────────────────────────────
 * lib/llm.js 的 auditNumbers 用 /\d+\.\d+/g 掃描，只認有小數點的
 * 數字。「觸及 7 次」「共 999 根 K 線」這種整數幻覺會整批放行。
 * 而本卡的關鍵事實裡，觸及次數、K 線根數、異常量次數全是整數，
 * 正是模型最容易隨手改寫的地方。
 *
 * ── 為什麼容忍「差 1」────────────────────────────────────────
 * 模型常把「觸及 2 次」寫成「2 個價位」這類語境差異，也可能
 * 在列舉時寫出「這兩處」。差 1 的誤差風險遠低於誤殺正確輸出
 * 造成的資訊損失，因此只抓「差距 ≥ 2 且不在白名單」的整數。
 *
 * @param {string} text  模型輸出
 * @param {Set<string>} known  白名單（來自 facts，含整數字串）
 * @returns {string[]} 可疑整數字串
 */
function auditIntegers(text, known) {
  /* 先把日期整段拿掉：2026-09-04 裡的 2026、09、04 不該被當成
     獨立數值檢查，它們的真偽由「日期是否在 facts 裡」決定。 */
  const stripped = String(text || '').replace(/\d{4}-\d{2}-\d{2}/g, ' ');
  /* 只掃「前後都不是數字或小數點」的整數段，避免把 342.99 的
     整數部分 342 拆出來誤判。 */
  const ints = stripped.match(/(?<![\d.])\d+(?![\d.])/g) || [];

  const out = [];
  for (const s of ints) {
    const v = Math.abs(parseInt(s, 10));
    /* 個位數幾乎都是「四段」「兩處」「3 次」這類修辭或小計數，
       誤殺成本高於漏抓成本；0 與 1 同理。 */
    if (v <= 1) continue;
    if (known.has(String(v))) continue;
    /* 差 1 容忍：白名單裡任一整數與它相差 ≤1 就放行。 */
    let near = false;
    for (const k of known) {
      const kv = parseInt(k, 10);
      if (!isNaN(kv) && Math.abs(kv - v) <= 1) { near = true; break; }
    }
    if (near) continue;
    out.push(s);
  }
  return out;
}

/**
 * 由分析結果組出「規則型」敘述（LLM 不可用時的退路）。
 *
 * 這些句子全部由數字直接填模板，沒有任何推論成分。
 * 資訊量比 LLM 版本少，但可核對性 100%。
 */
function buildRuleNarrative(result) {
  if (!result || !result.ok) {
    const why = (result && result.blockers && result.blockers.length)
      ? result.blockers.join('；')
      : '資料不足';
    return {
      sections: [{
        title: '時間範圍',
        body: `無法分析：${why}。為避免臆測，此區間不提供走勢說明。`,
      }],
      mode: 'rule',
    };
  }

  const t = result.trend;
  const l = result.levels;
  const v = result.volume;
  const p = result.patterns;
  const sections = [];

  sections.push({
    title: '時間範圍',
    body: `實際涵蓋 ${result.range.actualFrom} 至 ${result.range.actualTo}，`
      + `共 ${result.range.bars} 根 K 線。`,
  });

  sections.push({
    title: '價格趨勢',
    body: `區間由 ${t.firstClose} 走到 ${t.lastClose}，變動 ${t.changePct}%，`
      + `斜率 ${t.slopePerDay}%/日，判定為「${t.directionLabel}」。`
      + `最高 ${t.high}（${t.highDate}）、最低 ${t.low}（${t.lowDate}），`
      + `振幅 ${t.rangePct}%${t.atrPct != null ? `，ATR 約佔現價 ${t.atrPct}%` : ''}。`
      + (result.flatNotice ? '此區間未達趨勢門檻，屬盤整格局。' : ''),
  });

  const lv = [];
  if (l.supports.length) {
    lv.push('支撐 ' + l.supports.map((s) => `${s.price}（觸及 ${s.touches} 次）`).join('、'));
  } else {
    lv.push('區間內未形成明顯支撐');
  }
  if (l.resistances.length) {
    lv.push('壓力 ' + l.resistances.map((s) => `${s.price}（觸及 ${s.touches} 次）`).join('、'));
  } else {
    lv.push('區間內未形成明顯壓力');
  }
  sections.push({ title: '關鍵價位', body: lv.join('；') + '。' });

  const vp = [];
  if (v.status === rangeAnalysis.STATUS.OK) {
    vp.push(`量價關係為「${v.relation}」（前後半段均量比 ${v.changeRatio}）`);
    vp.push(v.spikeCount ? `出現 ${v.spikeCount} 次異常量` : '沒有達到中位量 2 倍的異常量');
  } else {
    vp.push(v.reason || '無法分析量能');
  }
  if (p.status !== rangeAnalysis.STATUS.NONE) {
    vp.push(p.outlierCount ? `單日異常波動 ${p.outlierCount} 次` : '沒有單日異常波動');
    vp.push(`近乎停滯的 K 線佔 ${p.stagnantPct}%`);
  }
  sections.push({ title: '成交量與型態', body: vp.join('；') + '。' });

  return { sections, mode: 'rule' };
}

/**
 * 用 LLM 改寫成段落式說明。
 *
 * 失敗一律回退 buildRuleNarrative，並在 note 說明原因，
 * 讓使用者知道「這次為什麼是規則版」。
 */
async function narrate(result, opts) {
  const cfg = opts || {};

  /* 資料不可用時不必呼叫 LLM —— 浪費一次 API 且模型仍可能
     多說兩句不該說的話。直接回規則版。 */
  if (!result || !result.ok) {
    return { ...buildRuleNarrative(result), note: '資料不足，未呼叫模型' };
  }

  const facts = rangeAnalysis.toPromptFacts(result);

  const fileCfg = llm.loadLlmConfig() || {};
  const apiKey = cfg.apiKey || fileCfg.apiKey;
  if (!apiKey) {
    return { ...buildRuleNarrative(result), note: '未設定 LLM API Key，使用規則型敘述' };
  }

  const maxTokens = cfg.maxTokens || fileCfg.maxTokens || 1600;
  const timeoutMs = cfg.timeoutMs || fileCfg.timeoutMs || 45000;
  const disableThinking = cfg.disableThinking != null
    ? Boolean(cfg.disableThinking) : fileCfg.disableThinking;

  const userPrompt = [
    '以下是一段區間走勢的已計算結果。請依規則改寫。',
    '',
    JSON.stringify({ facts: facts.facts, notes: facts.instruction }, null, 2),
  ].join('\n');

  try {
    const base = (cfg.baseUrl || fileCfg.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
    const body = {
      model: cfg.model || fileCfg.model || 'gpt-4o-mini',
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: userPrompt },
      ],
      temperature: 0.2,
      max_tokens: maxTokens,
    };
    if (disableThinking) body.enable_thinking = false;

    const res = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
      return { ...buildRuleNarrative(result), note: `LLM 回應 HTTP ${res.status}，改用規則型敘述` };
    }

    const j = await res.json();
    const choice = j && j.choices && j.choices[0];
    const msg = (choice && choice.message) || {};
    /* 只取 content。reasoning_content 是模型的思考草稿，
       裡面常有未經查核的數字，絕不可顯示。 */
    const text = String(msg.content || '').trim();

    if (!text) {
      const cut = choice && choice.finish_reason === 'length';
      return {
        ...buildRuleNarrative(result),
        note: cut
          ? `LLM 的 ${maxTokens} token 預算被推理用盡，改用規則型敘述`
          : 'LLM 回應為空，改用規則型敘述',
      };
    }

    /* ---- 防幻覺：白名單比對 ---- */
    const known = new Set();
    const addNum = (v) => {
      if (typeof v !== 'number' || !isFinite(v)) return;
      const a = Math.abs(v);
      known.add(a.toFixed(1));
      known.add(a.toFixed(2));
      known.add(a.toFixed(3));
      known.add(String(Math.round(a)));
    };
    /* 把所有送出去的 facts 內的數字都當白名單來源。
       不可只認「主要數字」——模型會合法引用距離百分比、
       觸及次數這類細節，漏掉會把正確輸出誤判成幻覺。 */
    for (const sec of facts.facts) {
      for (const line of sec.lines || []) {
        const nums = String(line).match(/-?\d+(?:\.\d+)?/g) || [];
        nums.forEach((s) => addNum(parseFloat(s)));
      }
    }
    for (const k of ['bars', 'outOfRange']) addNum(result.range[k]);

    /* llm.auditNumbers 是本站既有的幻覺稽核：找出文本中
       「不在白名單且差距過大」的數字。maxSuspect=0 表示
       任何一個可疑數字都不放行（寧可退回規則版）。 */
    const audit = llm.auditNumbers(text, known, 0);
    if (audit && audit.suspect && audit.suspect.length) {
      return {
        ...buildRuleNarrative(result),
        note: `LLM 輸出含未提供的數字（${audit.suspect.slice(0, 3).join('、')}），已改用規則型敘述`,
        audit: audit.suspect,
      };
    }

    /* ---- 整數補審 ----
     * auditNumbers 的正則是 /\d+\.\d+/g，只抓「有小數點」的數字。
     * 純整數完全不在檢查範圍：「觸及 7 次」「共 999 根」這種
     * 憑空生出來的整數會直接放行。對這張卡片是真漏洞，
     * 因為觸及次數、K 線根數都是整數，正是最容易講錯的地方。
     *
     * 為什麼不在 lib/llm.js 裡修：ai-analyst 與 sector-macro-ai 共用
     * 同一個 auditNumbers，放寬掃描範圍會讓那兩條路徑開始大量誤判
     * （它們的文本含大量未列入白名單的整數，如年份、天數），
     * 波及既有 631 項測試。所以在這裡補一層，只作用於本模組。 */
    const strayInts = auditIntegers(text, known);
    if (strayInts.length) {
      return {
        ...buildRuleNarrative(result),
        note: `LLM 輸出含未提供的整數（${strayInts.slice(0, 3).join('、')}），已改用規則型敘述`,
        audit: strayInts,
      };
    }

    const sections = parseSections(text);
    if (!sections.length) {
      return { ...buildRuleNarrative(result), note: 'LLM 輸出格式不符（找不到段落標題），改用規則型敘述' };
    }

    return {
      sections,
      mode: 'llm',
      model: llm.describeConfig().model,
      note: null,
    };
  } catch (e) {
    const msg = e && e.name === 'TimeoutError'
      ? `LLM 逾時（${timeoutMs}ms），改用規則型敘述`
      : `LLM 呼叫失敗（${e && e.message}），改用規則型敘述`;
    return { ...buildRuleNarrative(result), note: msg };
  }
}

/**
 * 把模型輸出切成 { title, body } 陣列。
 *
 * 期望格式是四行「【標題】內容」。
 * 但模型不一定照格式走，所以這裡對兩種情況都寬容：
 *   【標題】在同一行後面接內容
 *   【標題】單獨一行，內容在下幾行
 * 找不到任何標題就回空陣列，由呼叫端退回規則版
 * （寧可退回，也不要把一坨文字硬塞成一段）。
 */
function parseSections(text) {
  const lines = String(text).split(/\r?\n/);
  const out = [];
  let cur = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const m = line.match(/^【([^】]{1,20})】\s*(.*)$/);
    if (m) {
      if (cur) out.push(cur);
      cur = { title: m[1], body: m[2] || '' };
    } else if (cur) {
      cur.body = cur.body ? cur.body + ' ' + line : line;
    }
    /* 第一段標題出現前的文字直接丟棄：
       那是模型的開場白（「好的，以下是分析」之類），沒有資訊量。 */
  }
  if (cur) out.push(cur);
  return out.filter((s) => s.body && s.body.trim());
}

module.exports = {
  SYSTEM_PROMPT,
  buildRuleNarrative,
  narrate,
  parseSections,
  auditIntegers,
};
