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
  '2. 不可預測未來價格，不可給出明確買賣指令，不可使用「應該會」「即將」「勢必」等預測語氣。',
  '   第三段「可行建議」只能是「值得觀察的重點」與「需要留意的風險」，',
  '   不可寫成「建議買進／賣出／加碼／減碼」。',
  '3. 若某段事實標明無法判斷，就照實說「這段無法判斷」並說明原因，不要補空話。',
  '4. 若整體資料不足，只說明原因，不要描述走勢。',
  '5. 輸出必須是下列三個段落，順序固定，段落標題照抄：',
  '   【重點摘要】【異常或趨勢說明】【可行建議】',
  '6. 不要加開場白、不要加結語、不要加免責聲明（免責聲明由介面顯示）。',
  '7. 若提供了「使用者已開啟的圖層」與「這些圖層畫出來的價位」，',
  '   必須優先引用它們來說明走勢（例如「現價位於 Fib 0.618 與 0.786 之間」）。',
  '   圖層沒列出的價位一律不可提到，即使你認為那種價位應該存在。',
  '   某個圖層標明「沒有產出」時，就照實說該層在這個區間沒有訊號，不要跳過不提。',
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
 * 把前端送來的圖層資訊整理成「一段可以放進 prompt 的事實」。
 *
 * ── 為什麼這一層不能省 ──────────────────────────────────────
 * 前端的 drawn 是 { key: '中文描述' }，可讀性高但不適合直接餵給模型：
 * 它沒有順序保證，也沒有「這一層沒產出」的統一寫法。
 * 這裡做三件事：
 *   1. 只保留白名單內的圖層（避免前端多送一個 key 就多一段幻覺來源）
 *   2. 逐層組句，包含「沒有產出」的層（缺一層不能靜默消失）
 *   3. 空結果時回 null，呼叫端據此決定要不要送這一段
 *
 * @param {object} layerCtx { layers:[{key,label,meaning}], drawn:{key:string} }
 * @returns {{lines:string[], hasAny:boolean}|null}
 */
function layerFacts(layerCtx) {
  if (!layerCtx || !Array.isArray(layerCtx.layers) || !layerCtx.layers.length) return null;
  const drawn = layerCtx.drawn || {};
  const lines = [];
  let produced = 0;

  for (const l of layerCtx.layers) {
    if (!l || !l.key) continue;
    /* label 用前端給的（它與畫面上的按鈕文字一致），
       但長度上限 12 字，避免前端送一長串把 prompt 撐爆。 */
    const label = String(l.label || l.key).slice(0, 12);
    const meaning = l.meaning ? String(l.meaning).slice(0, 60) : '';
    const got = drawn[l.key];

    if (typeof got === 'string' && got.trim()) {
      produced += 1;
      lines.push(`· ${label}：${got.trim().slice(0, 240)}`);
    } else {
      /* 沒產出時也要寫。這是本函式最重要的一行 ——
       * 若這裡靜默跳過，模型會以為使用者沒開那一層，
       * 而使用者明明看到按鈕是亮的，於是「AI 沒看圖層」的印象成立，
       * 但實際上只是那一層在該區間沒有訊號。 */
      lines.push(`· ${label}：這一幀沒有產出可引用的價位或標記`
        + (meaning ? `（該層用途：${meaning}）` : ''));
    }
  }

  if (!lines.length) return null;
  return { lines, hasAny: produced > 0, produced };
}

/** 圖層數量（規則版敘述要寫「已開啟 N 個圖層」）。 */
function layerCtxCount(layerCtx) {
  if (!layerCtx || !Array.isArray(layerCtx.layers)) return 0;
  return layerCtx.layers.filter((l) => l && l.key).length;
}

/**
 * 由分析結果組出「規則型」敘述（LLM 不可用時的退路）。
 *
 * 這些句子全部由數字直接填模板，沒有任何推論成分。
 * 資訊量比 LLM 版本少，但可核對性 100%。
 *
 * opts.layerContext：前端的圖層資訊。規則版也要用到它 ——
 * 若只有 LLM 版會提圖層，那麼「沒設 API Key」的使用者永遠看不到
 * 圖層相關的句子，而圖層是他自己剛剛才打開的。那會讓人以為
 * 圖層功能只對 AI 模式有效。
 */
function buildRuleNarrative(result, opts) {
  const o = opts || {};
  if (!result || !result.ok) {
    const why = (result && result.blockers && result.blockers.length)
      ? result.blockers.join('；')
      : '資料不足';

    /* 資料不足時三個區塊**都要出現**，各自說明自己的狀態。
     * 只回一句「無法分析」會讓使用者以為面板壞了；
     * 三塊都給，才知道「是資料不夠」而不是「功能不能用」。
     * 三塊的理由刻意不同 —— 同一句話複製三次等於沒說。 */
    return {
      sections: [
        {
          title: '重點摘要',
          body: `無法產生摘要：${why}。`,
          state: 'blocked',
        },
        {
          title: '異常或趨勢說明',
          body: '選取範圍內的 K 線不足，無法判斷趨勢方向或異常波動。為避免臆測，這裡不提供推測性描述。',
          state: 'blocked',
        },
        {
          title: '可行建議',
          body: '資料不足時不提供觀察重點。請改選較長的區間（建議至少 10 根 K 線）後重新分析。',
          state: 'blocked',
        },
      ],
      mode: 'rule',
    };
  }

  const t = result.trend;
  const l = result.levels;
  const v = result.volume;
  const p = result.patterns;
  const m = result.metrics || null;
  const sections = [];

  /* ── 第一段：重點摘要 ──────────────────────────────────────
   * 一屏內要能回答「這段到底發生什麼」。所以只放：
   * 範圍、漲跌、方向判定、兩個極值。細節留給第二段。 */
  const scope = `${result.range.actualFrom} 至 ${result.range.actualTo}`
    + `（${result.range.bars} 根 K 線）`;
  let sum = `區間 ${scope}，由 ${t.firstClose} 走到 ${t.lastClose}，`
    + `變動 ${t.changePct}%，判定為「${t.directionLabel}」。`
    + `最高 ${t.high}（${t.highDate}）、最低 ${t.low}（${t.lowDate}），振幅 ${t.rangePct}%。`;
  if (result.flatNotice) {
    sum += '此區間未達趨勢門檻，屬盤整格局。';
  }
  sections.push({ title: '重點摘要', body: sum, state: 'ok' });

  /* ── 第二段：異常或趨勢說明 ────────────────────────────────
   * 這裡放「為什麼」與「哪裡不尋常」：斜率、量價、異常量、停滯比例。
   * 某一段算不出來就單獨說它算不出來，不要讓整段消失。 */
  const an = [];
  an.push(`線性回歸斜率 ${t.slopePerDay}%/日`
    + (t.atrPct != null ? `，平均真實波幅約佔現價 ${t.atrPct}%` : ''));
  if (v.status === rangeAnalysis.STATUS.OK) {
    an.push(`量價關係為「${v.relation}」（前後半段均量比 ${v.changeRatio}）`);
    an.push(v.spikeCount ? `出現 ${v.spikeCount} 次異常量` : '沒有達到中位量 2 倍的異常量');
  } else {
    an.push(v.reason || '量能無法分析');
  }
  if (p.status !== rangeAnalysis.STATUS.NONE) {
    an.push(p.outlierCount ? `單日異常波動 ${p.outlierCount} 次` : '沒有單日異常波動');
    an.push(`近乎停滯的 K 線佔 ${p.stagnantPct}%`);
  }
  if (l.supports.length || l.resistances.length) {
    const parts = [];
    if (l.supports.length) {
      parts.push('支撐 ' + l.supports.map((s) => `${s.price}（觸及 ${s.touches} 次）`).join('、'));
    }
    if (l.resistances.length) {
      parts.push('壓力 ' + l.resistances.map((s) => `${s.price}（觸及 ${s.touches} 次）`).join('、'));
    }
    an.push(parts.join('；'));
  } else {
    an.push('區間內未形成明顯的支撐或壓力叢集');
  }
  if (p.reason) an.push(p.reason);

  /* ── 圖層排列結果 ──────────────────────────────────────────
   * 這一段是 v1.0.51 加的。放在「異常或趨勢說明」而不是另開一段，
   * 因為需求明定三區塊結構（見 SYSTEM_PROMPT 規則 5）。
   *
   * 措辭刻意是「圖上已開啟的圖層顯示…」而不是「因此可以推論…」——
   * 前者是可核對的陳述（使用者抬眼就能對照圖面），
   * 後者是推論，而推論不屬於這一層的職責。 */
  const lf = layerFacts(o.layerContext);
  if (lf) {
    const seg = ['圖上已開啟 ' + layerCtxCount(o.layerContext) + ' 個圖層'];
    seg.push(lf.hasAny
      ? '，其中可引用的排列結果為：' + lf.lines.join('；')
      : '，但這些圖層在本區間都沒有產出可引用的價位或標記');
    an.push(seg.join(''));
  }

  sections.push({ title: '異常或趨勢說明', body: an.join('；') + '。', state: 'ok' });

  /* ── 第三段：可行建議 ─────────────────────────────────────
   * 這是全篇最需要克制的一段。模型很容易在這裡寫成投顧報告，
   * 所以規則版把它限定成「觀察重點」與「留意風險」兩種句式，
   * 且每一句都必須掛在一個已算出的數字上。 */
  const sug = [];
  if (v.status === rangeAnalysis.STATUS.OK && v.relation) {
    if (v.relation.indexOf('增') >= 0) {
      sug.push('量能同步放大，價格變動的方向較有成交量支撐，可留意量能是否延續');
    } else if (v.relation.indexOf('縮') >= 0) {
      sug.push('量能縮減，價格變動的成交量支撐較弱，留意是否有量價背離');
    }
  }
  if (l.resistances.length) {
    sug.push(`上方壓力 ${l.resistances[0].price} 是這段區間的天花板，突破與否可作為後續觀察點`);
  }
  if (l.supports.length) {
    sug.push(`下方支撐 ${l.supports[0].price} 若失守，代表這段區間的低點結構被破壞`);
  }
  if (isFinite(t.atrPct) && t.atrPct != null) {
    sug.push(`以平均真實波幅 ${t.atrPct}% 估算，單日正常震動大約在這個幅度內`);
  }
  if (m && m.thin) {
    sug.push(`樣本僅 ${m.bars} 根，波動率與量比的統計意義有限，判讀時宜保守`);
  }
  if (!sug.length) {
    sug.push('這段區間沒有足以支撐觀察重點的特徵，建議改選較長的區間再看');
  }
  sections.push({ title: '可行建議', body: sug.join('；') + '。', state: 'ok' });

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

  /* 圖層資訊先整理好。失敗（格式不對）就當作沒提供，
     不讓一段壞資料把整個 AI 說明拖垮。 */
  const lf = layerFacts(cfg.layerContext);

  /* 資料不可用時不必呼叫 LLM —— 浪費一次 API 且模型仍可能
     多說兩句不該說的話。直接回規則版。 */
  if (!result || !result.ok) {
    return { ...buildRuleNarrative(result, cfg), note: '資料不足，未呼叫模型' };
  }

  const facts = rangeAnalysis.toPromptFacts(result);

  const fileCfg = llm.loadLlmConfig() || {};
  const apiKey = cfg.apiKey || fileCfg.apiKey;
  if (!apiKey) {
    return { ...buildRuleNarrative(result, cfg), note: '未設定 LLM API Key，使用規則型敘述' };
  }

  const maxTokens = cfg.maxTokens || fileCfg.maxTokens || 1600;
  const timeoutMs = cfg.timeoutMs || fileCfg.timeoutMs || 45000;
  const disableThinking = cfg.disableThinking != null
    ? Boolean(cfg.disableThinking) : fileCfg.disableThinking;

  /* ── 組 user prompt ────────────────────────────────────────
   *
   * 圖層段落放在 facts 之後、instruction 之前。
   * 順序是刻意的：模型對「最後一段」與「最前一段」的注意力最強，
   * instruction 是必須遵守的規則，放最後；facts 是可引用的素材，放前面。
   * 圖層夾在中間，因為它是「素材的補充」而不是規則。 */
  const promptParts = [
    '以下是一段圖表框選區域的已計算結果。請依規則改寫成三個固定段落。',
    '',
    JSON.stringify({ facts: facts.facts }, null, 2),
  ];

  if (lf) {
    promptParts.push('');
    promptParts.push('【使用者目前已開啟的技術圖層，以及這些圖層在圖上畫出的價位】');
    /* 明講「已開啟」與「有無產出」是兩件事 ——
       模型很容易把「這一層沒有訊號」讀成「使用者沒開這一層」，
       然後寫出「你未開啟通道圖層」這種與事實相反的句子。 */
    promptParts.push('（注意：某層列出「沒有產出」代表使用者確實開了它，'
      + '只是該區間內沒有訊號；不可寫成「未開啟該圖層」。）');
    promptParts.push(lf.lines.join('\n'));
  }

  promptParts.push('');
  promptParts.push(facts.instruction);

  const userPrompt = promptParts.join('\n');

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
      return { ...buildRuleNarrative(result, cfg), note: `LLM 回應 HTTP ${res.status}，改用規則型敘述` };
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
        ...buildRuleNarrative(result, cfg),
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

    /* ── 圖層價位也要進白名單（v1.0.51） ──────────────────────
     *
     * 這是本次改動**最容易被漏掉、後果也最明顯**的一步。
     *
     * 圖層資訊裡有一堆新數字：Fib 的八個價位、通道的三軌、
     * 缺口的上下緣、五均線的五個值。模型被要求引用它們
     * （SYSTEM_PROMPT 規則 7），若這些數字不在白名單裡，
     * 每一次正確引用都會被判成幻覺 → 一律退回規則型敘述
     * → 使用者永遠看不到 AI 版本，而且原因顯示為
     * 「LLM 輸出含未提供的數字」，看起來像模型在亂講，
     * 實際上是稽核名單沒更新。
     *
     * 這個 bug 的難查之處：它只在「使用者有開圖層」時發生。
     * 預設圖層組合下測試全綠，一開 Fib 就退版。 */
    if (lf) {
      for (const line of lf.lines) {
        const nums = String(line).match(/-?\d+(?:\.\d+)?/g) || [];
        nums.forEach((s) => addNum(parseFloat(s)));
      }
    }

    /* llm.auditNumbers 是本站既有的幻覺稽核：找出文本中
       「不在白名單且差距過大」的數字。maxSuspect=0 表示
       任何一個可疑數字都不放行（寧可退回規則版）。 */
    const audit = llm.auditNumbers(text, known, 0);
    if (audit && audit.suspect && audit.suspect.length) {
      return {
        ...buildRuleNarrative(result, cfg),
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
        ...buildRuleNarrative(result, cfg),
        note: `LLM 輸出含未提供的整數（${strayInts.slice(0, 3).join('、')}），已改用規則型敘述`,
        audit: strayInts,
      };
    }

    const sections = parseSections(text);
    if (!sections.length) {
      return { ...buildRuleNarrative(result, cfg), note: 'LLM 輸出格式不符（找不到段落標題），改用規則型敘述' };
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
    return { ...buildRuleNarrative(result, cfg), note: msg };
  }
}

/* 三個固定區塊的標題。順序即顯示順序，改這裡就等於改介面。
 *
 * 為什麼要正規化：模型常把「異常或趨勢說明」寫成
 * 「異常/趨勢說明」「趨勢與異常」。若嚴格比對，這些近乎正確的輸出
 * 會被判成格式不符而退回規則版，使用者就永遠看不到 AI 版本。
 */
const SECTION_TITLES = ['重點摘要', '異常或趨勢說明', '可行建議'];

const SECTION_ALIAS = [
  /摘要|重點|概況/,
  /異常|趨勢|型態/,
  /建議|觀察|留意/,
];

/**
 * 把模型輸出切成固定三個區塊。
 *
 * 與舊版的差別：舊版「有幾個標題就回幾段」，模型少寫一段面板就少一段。
 * 新版對齊 SECTION_TITLES，缺的段落回 state:'missing'，
 * 由介面顯示「這段未提供」——讓使用者知道是模型沒寫，不是系統壞了。
 *
 * @returns {Array<{title,body,state}>} 恆為 3 段；完全解析不出標題時回空陣列
 */
function parseSections(text) {
  const lines = String(text).split(/\r?\n/);
  const raw = [];
  let cur = null;
  for (const line0 of lines) {
    const line = line0.trim();
    if (!line) continue;
    const m = line.match(/^【([^】]{1,20})】\s*(.*)$/);
    if (m) {
      if (cur) raw.push(cur);
      cur = { title: m[1], body: m[2] || '' };
    } else if (cur) {
      cur.body = cur.body ? cur.body + ' ' + line : line;
    }
    /* 第一段標題出現前的文字直接丟棄：
       那是模型的開場白（「好的，以下是分析」之類），沒有資訊量。 */
  }
  if (cur) raw.push(cur);

  const found = raw.filter((s) => s.body && s.body.trim());
  if (!found.length) return [];

  const slots = SECTION_TITLES.map((title) => ({ title, body: '', state: 'missing' }));
  for (const s of found) {
    for (let i = 0; i < SECTION_ALIAS.length; i += 1) {
      if (SECTION_ALIAS[i].test(s.title)) {
        /* 同一個槽位被寫兩次時保留較長的那個：
           模型的第二段常是對第一段的補充，丟掉可惜。 */
        if (!slots[i].body || s.body.length > slots[i].body.length) {
          slots[i].body = s.body;
          slots[i].state = 'ok';
        }
        break;
      }
    }
  }
  return slots;
}

module.exports = {
  SYSTEM_PROMPT,
  buildRuleNarrative,
  narrate,
  parseSections,
  auditIntegers,
  layerFacts,
};
