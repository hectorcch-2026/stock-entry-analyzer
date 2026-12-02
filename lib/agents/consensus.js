'use strict';

/**
 * 多智能體結論匯總（Consensus）
 * ============================
 *
 * 把 N 份獨立研究報告收斂成一個**可檢查**的匯總結構，
 * 供前端呈現與後續判讀使用。
 *
 * ── 為什麼需要這一層（這是本輪改動的核心動機）──────────────
 *
 * 改動前，六個研究員確實在跑，但使用者完全看不到：
 *
 *   · delegation.js 的 record 只存「誰跑了、跑多久、成功沒」，
 *     報告本身只回給主 agent，不留在 runs 裡。
 *   · orchestrator.js 的 publicRun() 據此只回傳 agent/label/status/ms，
 *     前端拿到的 research 陣列就是這個形狀。
 *
 * 於是使用者看到一排「technical ✓ 3200ms / risk ✓ 4100ms」，
 * 然後一句 LLM 寫的結論。他沒有任何辦法判斷那句結論是
 * 「六個人都同意」還是「一個人講的、五個人被忽略」。
 * 這就是「K 線分析沒有多智能體功能」的真實含意——
 * 不是沒跑，是跑了但不可見、不可查。
 *
 * 這一層做的事：把各自的立場、依據、分歧點攤開，
 * 讓使用者能自己核對，而不是只能相信。
 *
 * ── 這支模組刻意不做的事 ─────────────────────────────────
 *
 *   · **不投票決定結論**。六個研究員不是六張等價的票：
 *     bull 天生看多、bear 天生看空（這是它們的職責），
 *     把它們各算一票，等於把「刻意偏頗的角色扮演」當成民意調查。
 *     見下方 STANCE_ROLE 的說明。
 *   · **不重新生成文字**。立場是從報告裡**讀出來**的，
 *     不是再叫一次 LLM 去判斷。多一次 LLM 呼叫就多一處可能漂移，
 *     而且使用者無法核對——他們看得到報告，看不到那第二次呼叫。
 *   · 不做交易建議。它只描述「這幾份研究之間的關係」。
 *
 * ── 純函式 ────────────────────────────────────────────────
 * 不讀檔、不發請求、不看時間。同樣的輸入永遠得到同樣的輸出，
 * 因此可以單元測試，也可以在離線環境重跑同一份歷史研究。
 */

/* ==================== 角色宣告 ==================== */

/**
 * 六個研究員的**角色定位**。這決定了兩件事：
 *   ① 它們的立場該怎麼被計入匯總（role）
 *   ② 前端要怎麼說明「這一位的意見該怎麼看」
 *
 * ── 為什麼 adv 與 evidence 要分開 ─────────────────────────
 *
 * `adv`（advocate）是**被指派立場的**：bull 的職責就是把看多講到最強，
 * bear 的職責就是把看空講到最強。這是刻意設計的對抗結構，
 * 目的是逼出雙方最強的論證，不是為了統計誰多誰少。
 *
 * 所以匯總時：
 *   · bull 說「看多」幾乎不提供資訊（那是它的工作）
 *   · bear 說「看空」同理
 *   · **但 bull 承認「最大漏洞在 X」是有資訊的**——那是對抗結構
 *     逼出來的誠實揭露，比 bear 自己講更有價值。
 *   · bear 說「空方論點薄弱」也是高價值資訊（空方找不到東西打）。
 *
 * `evidence`（evidence）是不帶立場的證據提供者：
 * technical / fundamental / news / risk 各自負責一塊事實。
 * 它們的立場是**推論出來的**，所以權重不同。
 *
 * 這個區分如果不寫進程式（只用一個 counts），匯總就會變成
 * 「3 票看多 2 票看空 → 偏多」，而那個數字沒有任何意義。
 */
const STANCE_ROLE = {
  bull: {
    role: 'advocate',
    side: 'bull',
    /* 它被指派看多，所以「看多」本身不構成獨立證據 */
    priorSide: 'bullish',
    label: '多方論點',
  },
  bear: {
    role: 'advocate',
    side: 'bear',
    priorSide: 'bearish',
    label: '空方論點',
  },
  technical: {
    role: 'evidence',
    side: null,
    priorSide: null,
    label: '技術面研究',
  },
  fundamental: {
    role: 'evidence',
    side: null,
    priorSide: null,
    label: '基本面研究',
  },
  news: {
    role: 'evidence',
    side: null,
    priorSide: null,
    label: '消息面研究',
  },
  risk: {
    role: 'evidence',
    side: null,
    priorSide: null,
    /*
     * risk 特別標記：它的職責不是給方向，而是給「什麼情況下會虧」。
     * 所以它永遠不該被算進「看多／看空」計數——
     * 一份好的風險報告通常是中性偏謹慎，那是它的功能，不是立場。
     */
    stanceFree: true,
    label: '風險管理',
  },
};

/* ==================== 立場判讀 ==================== */

/**
 * 從報告文字讀出立場。
 *
 * ── 為什麼用關鍵詞而不是再叫 LLM ──────────────────────────
 * 見檔頭：「不重新生成文字」。這裡用規則判讀，缺點是粗糙，
 * 好處是**可核對**：使用者看到「判定為偏多」，可以直接
 * 在報告裡搜尋那些關鍵詞，確認系統沒有亂講。
 * 若用 LLM 判讀，使用者無從核對，只能相信——那正是本專案
 * 一路在避免的模式。
 *
 * ── 為什麼要「加權計分」而不是「找到第一個關鍵詞就停」──────
 * 報告裡通常同時有正面與負面詞（因為紀律要求它們必須提到反面）。
 * 只看第一個會變成「看段落順序」，那是隨機的。
 * 所以正負各累加，最後比大小，並保留差值作為強度。
 *
 * 詞表刻意簡短：寧可判不出來（回 neutral）也不要誤判。
 * 判不出來時 confidence 是 low，前端會顯示「未表態」——
 * 那比一個錯的立場誠實。
 */
const BULL_WORDS = [
  '看多', '偏多', '利多', '支撐', '突破', '轉強', '走強', '強勢',
  '站上', '收復', '加速', '成長', '優於', '上修', '買進', '進場',
  '值得', '機會', '正向', '健康', '改善', '擴張', '低估',
];

const BEAR_WORDS = [
  '看空', '偏空', '利空', '壓力', '跌破', '轉弱', '走弱', '弱勢',
  '失守', '衰退', '下滑', '惡化', '下修', '賣出', '出場', '減碼',
  '風險', '漏洞', '隱憂', '脆弱', '高估', '收縮', '虧損',
];

/**
 * 否定詞：緊接在關鍵詞前出現，就把該詞的權重反轉。
 *
 * 這是最容易寫錯的一段。若不做否定處理，
 * 「不建議買進」會被算成看多（因為有「買進」），
 * 「空方論點薄弱」會被算成看空（因為有「空方」+「薄弱」）。
 * 而這兩種句子在報告裡非常常見——bull 與 bear 的紀律都要求
 * 它們誠實承認弱點。
 *
 * ── 視窗長度與標點邊界（這兩個細節都很重要）───────────────
 *
 * 第一版用「前 3 個字」判斷，結果踩到一個很典型的坑：
 *
 *   原文：營收衰退，獲利惡化，現金流跟不上，風險明顯。
 *   問題：「風險」前面 3 個字是「跟不上，」→ 含「不」→ 判成 ¬風險
 *   後果：整句被算成 −1（衰退 −1、惡化 −1、¬風險 +1），
 *         低於門檻 2 而回 neutral——一份明確看空的報告被判成沒意見。
 *
 * 所以現在做兩件事：
 *   ① 視窗縮到 2 字（「不建議」的「不」到「建議」是 1 字，
 *      「沒明顯」是 1 字，2 字已足夠涵蓋中文的否定結構）
 *   ② **遇到標點就停止**——「跟不上，風險」中間有逗號，
 *      那是一個新的子句，前面的否定不該跨過去修飾後面的詞。
 */
const NEGATIONS = ['不', '沒', '未', '無', '非', '缺', '難'];

/** 子句邊界：否定詞不得跨越這些字元去修飾後面的關鍵詞 */
const CLAUSE_BREAK = /[，、。；：！？,.;:!?\n（）()「」『』]/;

/**
 * 判斷 `at` 位置之前的關鍵詞是否被否定。
 *
 * ── 為什麼不能只是「往前看 N 個字」──────────────────────────
 *
 * 中文的否定可以隔著情態詞去修飾後面的動詞：
 *
 *   不建議買進     「不」在「買進」前 3 字，中間隔著「建議」
 *   不值得進場     「不」在「進場」前 3 字，中間隔著「值得」
 *   沒有明顯風險   「沒」在「風險」前 3 字，中間隔著「有明顯」
 *
 * 單純縮短視窗會漏掉這些；單純放大視窗又會跨子句誤抓
 * （「跟不上，風險明顯」的「不」不該修飾「風險」）。
 *
 * 所以用兩段式：
 *   ① 直接在前 2 字內找否定詞（處理「不建議」「沒明顯」的緊鄰情形）
 *   ② 若前 2 字是**情態／繫詞**（建議、應該、值得、有、是、會…），
 *      就再往前找否定詞——這正是「不建議買進」的結構
 *
 * 兩種都受**子句邊界**約束：一旦碰到標點就停，不跨子句。
 */
function isNegated(body, at) {
  /* ---- ① 緊鄰否定 ---- */
  for (let k = 1; k <= 2; k++) {
    const pos = at - k;
    if (pos < 0) break;
    const ch = body[pos];
    if (CLAUSE_BREAK.test(ch)) break;   /* 跨子句，不算否定 */
    if (NEGATIONS.includes(ch)) return true;
  }

  /* ---- ② 隔著情態詞的否定（不建議買進 / 不值得進場 / 沒有明顯風險）---- */
  /*
   * 先切出「本子句」：從上一個標點到 at 為止。
   * 只在這個範圍內找否定詞，避免跨子句誤判。
   */
  let start = at - 1;
  while (start >= 0 && !CLAUSE_BREAK.test(body[start]) && at - start <= 8) start--;
  const clause = body.slice(start + 1, at);

  if (!clause) return false;

  /*
   * 只有當情態詞**緊接在關鍵詞之前**（clause 以它結尾）時，
   * 才把否定往上找。否則「不看好這檔股票，建議買進」會被
   * 判成否定——那其實是「否定看多」＋「肯定買進」的矛盾句，
   * 兩者都該算，不能只用一個否定蓋掉後面那個。
   */
  const MODALS = ['建議', '應該', '值得', '適合', '考慮', '有', '是', '會', '能', '可'];
  const hasModalSuffix = MODALS.some((m) => clause.endsWith(m));
  if (!hasModalSuffix) return false;

  /* 情態詞之前的 4 字內找否定詞 */
  const head = clause.slice(0, Math.max(0, clause.length - 2));
  for (let k = head.length - 1; k >= 0 && head.length - k <= 4; k--) {
    if (NEGATIONS.includes(head[k])) return true;
  }
  for (const n of ['缺乏', '不足', '難以']) {
    if (head.includes(n)) return true;
  }
  return false;
}

/**
 * **短語級**立場標記。
 *
 * ── 為什麼詞頻不夠，一定要這一層 ──────────────────────────
 *
 * 有幾種句子是詞頻法結構性判不出來的，而它們恰好是最重要的：
 *
 *   「空方論點薄弱」      → 空方自己認輸 = 偏多
 *   「多方理由站不住腳」  → 多方自己認輸 = 偏空
 *   「不建議買進」        → 否定一個多方動作 = 偏空
 *
 * 第一句裡「空方」在 BEAR_WORDS、「薄弱」接近 BEAR_WORDS，
 * 詞頻法會判成偏空——方向完全相反。
 *
 * 這是詞頻法的本質限制，不是參數調不好。與其把權重調到
 * 勉強湊出答案（那會讓其他句子一起壞掉），不如明列這幾種
 * 「整體語意與字面詞性相反」的句式。
 *
 * ── 為什麼清單這麼短 ───────────────────────────────────
 * 每一條都要能對應到 defs/*.md 裡明文要求的寫法
 * （bull/bear 的紀律都要求「承認自己論點的漏洞」）。
 * 不在紀律要求內的表達方式就不列——寧可判不出來。
 */
const PHRASES = [
  /* 空方認輸 → 偏多。bear.md：「若空方站不住腳，就誠實說空方論點薄弱」 */
  { re: /空方(?:論點|理由|方)?[^。；\n]{0,6}(?:薄弱|站不住|不足|找不到)/, side: 'bullish', why: '空方自認論點薄弱' },
  { re: /找不到[^。；\n]{0,6}(?:空方|看空|利空|風險)/, side: 'bullish', why: '空方找不到切入點' },

  /* 多方認輸 → 偏空。bull.md：「要主動指出多方論點最大的漏洞」 */
  { re: /多方(?:論點|理由)?[^。；\n]{0,6}(?:站不住|薄弱|不成立|漏洞)/, side: 'bearish', why: '多方自認論點站不住' },
  { re: /不建議(?:買進|進場|持有|加碼|追價)/, side: 'bearish', why: '明確否定買進動作' },
  /*
   * 「不建議在跌破均線時進場」這類**否定 + 條件子句 + 動作**的結構。
   *
   * 中間那句（「在跌破均線時」）是條件狀語，不影響否定的作用範圍，
   * 但它把「不建議」與「進場」隔開了，緊鄰規則抓不到。
   * 上限 10 字是為了不跨到下一句話去——超過 10 字通常已經是
   * 另一個子句，那時否定不該再算在後面那個動作上。
   */
  { re: /不建議[^。；\n]{0,10}(?:買進|進場|加碼|追價|持有)/, side: 'bearish', why: '否定進場建議（含條件子句）' },
  { re: /(?:不宜|不該|不要)[^。；\n]{0,10}(?:買進|進場|加碼|追價)/, side: 'bearish', why: '否定進場動作（含條件子句）' },
  { re: /(?:不宜|不該|不要)(?:買進|進場|加碼|追價)/, side: 'bearish', why: '明確否定進場動作' },
  { re: /(?:建議|應該)(?:減碼|出場|停損|避開)/, side: 'bearish', why: '明確建議出場' },
];

/**
 * 判讀單份報告的立場。
 *
 * @returns {{side:'bullish'|'bearish'|'neutral', score:number, hits:string[]}}
 *   score > 0 偏多、< 0 偏空；|score| 只是相對強度，不是機率。
 */
function readStance(text) {
  if (!text || typeof text !== 'string') {
    return { side: 'neutral', score: 0, hits: [] };
  }

  /* 只看前 2200 字：報告的結論通常在前段，尾端常是免責與重述。
     不切的話，長報告會因為篇幅而累積更多詞頻，立場被長度決定。 */
  const body = text.slice(0, 2200);

  let score = 0;
  const hits = [];

  /*
   * ── 先跑短語：命中即定案 ────────────────────────────────
   *
   * 短語的語意優先於字面詞頻，所以一旦命中就不再數詞。
   * 若兩邊都命中（同一份報告裡既認輸又建議出場），
   * 取先出現的那一個——報告的結論通常寫在前面。
   */
  let phraseHit = null;
  let phraseAt = Infinity;
  for (const p of PHRASES) {
    const m = body.match(p.re);
    if (!m) continue;
    const at = m.index;
    if (at < phraseAt) { phraseAt = at; phraseHit = { ...p, text: m[0] }; }
  }
  if (phraseHit) {
    return {
      side: phraseHit.side,
      /* 給 ±3 以確保跨過門檻；強度只需表達「這是明確表態」 */
      score: phraseHit.side === 'bullish' ? 3 : -3,
      hits: ['「' + phraseHit.text + '」(' + phraseHit.why + ')'],
    };
  }

  const scan = (words, dir) => {
    for (const w of words) {
      let from = 0;
      for (;;) {
        const at = body.indexOf(w, from);
        if (at < 0) break;
        from = at + w.length;
        /* 檢查是否被否定（含子句邊界處理，見 isNegated） */
        const negated = isNegated(body, at);
        const eff = negated ? -dir : dir;
        score += eff;
        hits.push((negated ? '¬' : '') + w);
      }
    }
  };

  scan(BULL_WORDS, 1);
  scan(BEAR_WORDS, -1);

  /*
   * 門檻 2 而不是 1：單一個關鍵詞太容易是雜訊
   * （「風險」幾乎每份報告都有，「支撐」可能只是講技術位）。
   * 差一個詞就判方向，會讓 neutral 幾乎不存在。
   */
  let side = 'neutral';
  if (score >= 2) side = 'bullish';
  else if (score <= -2) side = 'bearish';

  return { side, score, hits };
}

/* ==================== 分歧偵測 ==================== */

/**
 * 找出報告之間**實質相反**的陳述。
 *
 * ── 這與「一個看多一個看空」不同 ──────────────────────────
 * bull 看多、bear 看空是**設計好的對抗**，不是分歧。
 * 真正值得示警的分歧是：兩個證據提供者對同一件事給了相反答案。
 * 例如 technical 說「量能配合」，fundamental 說「現金流跟不上」——
 * 這兩句並不矛盾（一個講價、一個講帳），但放在一起會讓讀者
 * 以為某一方錯了。
 *
 * 所以這裡只做一件很窄的事：找出「同一個 agent 群組內，
 * 立場相反的配對」，並且**只在兩者都是 evidence 角色時**才列為
 * 需要解釋的分歧。advocate 之間的不一致本來就存在，不必報。
 */
function findDisagreements(stances) {
  const out = [];
  const ev = stances.filter((s) => s.role === 'evidence' && !s.stanceFree && s.side !== 'neutral');

  for (let i = 0; i < ev.length; i++) {
    for (let j = i + 1; j < ev.length; j++) {
      const a = ev[i], b = ev[j];
      if (a.side === b.side) continue;
      if (Math.abs(a.score - b.score) < 2) continue; /* 兩邊都很弱，不算真分歧 */
      out.push({
        a: a.agent, b: b.agent,
        aSide: a.side, bSide: b.side,
        aScore: a.score, bScore: b.score,
        note: `${a.label}（${a.side === 'bullish' ? '偏多' : '偏空'}）`
          + ` 與 ${b.label}（${b.side === 'bullish' ? '偏多' : '偏空'}）方向相反`,
      });
    }
  }
  return out;
}

/* ==================== 匯總 ==================== */

/**
 * 建立匯總結構。
 *
 * @param {Array} runs delegation.js 的 runs（每筆需有 agent/label/status/report）
 * @param {object} [opts]
 * @param {object} [opts.signals]  signal-bundle 的結果（規則層判定，用來對照）
 * @returns {object}
 */
function build(runs, opts) {
  const o = opts || {};
  const list = Array.isArray(runs) ? runs : [];

  /* ---- ① 逐份判讀 ---- */
  const members = [];
  for (const r of list) {
    const meta = STANCE_ROLE[r.agent] || {
      role: 'evidence', side: null, priorSide: null, label: r.label || r.agent,
    };
    const st = readStance(r.report);

    /*
     * advocate 的 priorSide 有特殊處理：
     * 若 bull 讀出來是「偏空」，那是有意義的（它找不到多方理由），
     * 所以不強制覆寫。但要在 effectiveSide 標記「這是逆著角色講的」，
     * 前端據此可以說「多方研究員承認多方論點站不住」——
     * 那是整個對抗結構最有價值的產出。
     */
    const againstRole = !!(meta.priorSide
      && st.side !== 'neutral'
      && st.side !== meta.priorSide);

    members.push({
      agent: r.agent,
      label: meta.label || r.label || r.agent,
      role: meta.role,
      stanceFree: !!meta.stanceFree,
      status: r.status,
      /* 報告不完整（步數用盡）時標記，匯總不該把它當完整意見 */
      partial: r.status === 'capped',
      /* 有報告才算「有表態的能力」；失敗的研究不該計入分母 */
      hasReport: !!r.report,
      side: st.side,
      score: st.score,
      /* 逆著角色講 = 高資訊量事件，單獨標記 */
      againstRole,
      priorSide: meta.priorSide || null,
      ms: r.ms || 0,
      tools: r.tools || [],
      /* 報告全文。前端要能展開核對，所以一定要帶 */
      report: r.report || null,
      error: r.error || null,
    });
  }

  /* ---- ② 計數（刻意分成三個互不混淆的數字） ---- */
  const ok = members.filter((m) => m.hasReport);

  /*
   * 「證據方」的計數才是可用的方向參考。
   * advocate 的計數只做展示，不參與任何判定——理由見 STANCE_ROLE。
   */
  const evidence = ok.filter((m) => m.role === 'evidence' && !m.stanceFree);
  const advocates = ok.filter((m) => m.role === 'advocate');

  const count = (arr, side) => arr.filter((m) => m.side === side).length;

  const tally = {
    evidence: {
      bullish: count(evidence, 'bullish'),
      bearish: count(evidence, 'bearish'),
      neutral: count(evidence, 'neutral'),
      total: evidence.length,
    },
    advocates: {
      bullish: count(advocates, 'bullish'),
      bearish: count(advocates, 'bearish'),
      neutral: count(advocates, 'neutral'),
      total: advocates.length,
    },
    failed: members.filter((m) => !m.hasReport).length,
    partial: members.filter((m) => m.partial).length,
  };

  /* ---- ③ 匯總傾向 ---- */
  /*
   * ── 這個傾向怎麼算，以及它為什麼不是「投票」 ──────────────
   *
   * 只看 evidence 成員（technical / fundamental / news），
   * risk 排除（它不給方向），advocates 排除（它們被指派立場）。
   *
   * 若 evidence 內部一致（全多或全空），給明確的 lean。
   * 若分歧，lean 給 'divided' 而不是「多數決」——
   * 2:1 的多數在三個樣本上沒有任何統計意義，
   * 把它寫成「偏多」會讓使用者以為有共識。
   *
   * 若 evidence 全部 neutral（判不出來），lean 給 'undetermined'，
   * 而不是硬給一個方向。
   */
  let lean = 'undetermined';
  let leanText = '證據面研究中立或無法判讀';

  if (tally.evidence.total === 0) {
    lean = 'no-evidence';
    leanText = '沒有可用的證據面研究（技術／基本面／消息）';
  } else if (tally.evidence.bullish === tally.evidence.total && tally.evidence.total >= 2) {
    lean = 'bullish';
    leanText = `證據面 ${tally.evidence.total} 份研究一致偏多`;
  } else if (tally.evidence.bearish === tally.evidence.total && tally.evidence.total >= 2) {
    lean = 'bearish';
    leanText = `證據面 ${tally.evidence.total} 份研究一致偏空`;
  } else if (tally.evidence.bullish > 0 && tally.evidence.bearish > 0) {
    lean = 'divided';
    leanText = `證據面分歧（偏多 ${tally.evidence.bullish}、偏空 ${tally.evidence.bearish}）`;
  } else if (tally.evidence.bullish > 0) {
    lean = 'bullish-weak';
    leanText = `僅部分證據面研究偏多（${tally.evidence.bullish}/${tally.evidence.total}）`;
  } else if (tally.evidence.bearish > 0) {
    lean = 'bearish-weak';
    leanText = `僅部分證據面研究偏空（${tally.evidence.bearish}/${tally.evidence.total}）`;
  }

  /* ---- ④ 高資訊量事件：逆著角色講 ---- */
  const against = members.filter((m) => m.againstRole);

  /* ---- ⑤ 分歧 ---- */
  const disagreements = findDisagreements(members);

  /* ---- ⑥ 與規則層判定的對照 ---- */
  /*
   * signals 是 signal-bundle 的結果（見頂／見底／趨勢的規則判定）。
   * 它是**另一條獨立的證據線**，不參與上面的計數。
   *
   * 為什麼要並列而不是融合：
   * 若研究員一致偏多但規則層偏空（見頂成立），那個落差本身就是
   * 最有價值的資訊——它代表「人工判讀與圖形訊號不一致」。
   * 融合成一個結論會把這個落差抹掉。所以只對照，不調和。
   */
  let vsRules = null;
  if (o.signals && o.signals.bias) {
    const rb = o.signals.bias;
    let relation = 'independent';
    if (lean === 'bullish' || lean === 'bullish-weak') {
      relation = rb === 'bullish' ? 'agree' : (rb === 'bearish' ? 'oppose' : 'independent');
    } else if (lean === 'bearish' || lean === 'bearish-weak') {
      relation = rb === 'bearish' ? 'agree' : (rb === 'bullish' ? 'oppose' : 'independent');
    } else if (lean === 'divided') {
      relation = 'conflicted';
    }
    vsRules = {
      ruleBias: rb,
      ruleRisk: o.signals.risk || null,
      ruleConfidence: o.signals.confidence || null,
      relation,
      note: relation === 'oppose'
        ? '研究員的方向與圖形訊號相反。兩者都是獨立判讀，'
          + '這個落差本身比任一方單獨的結論更值得注意。'
        : (relation === 'agree' ? '研究員的方向與圖形訊號一致。'
          : '研究員的方向與圖形訊號無明確對應關係。'),
    };
  }

  /* ---- ⑦ 主 agent 結論與匯總的對照 ---- */
  /*
   * ── 為什麼連「彙整後的答案」也要讀一次立場 ─────────────────
   *
   * 使用者在畫面上會看到兩段文字：上面是主 agent 寫的結論，
   * 下面是六份研究員報告。若這兩者方向不一致，那是整個流程
   * 最該被指出的一件事——它代表「彙整」這一步改變了判讀，
   * 而使用者原本無從得知那是合理權衡還是模型漂移。
   *
   * 這一段只做**對照**，不改寫任何一方的結論，也不判斷誰對。
   * 它的用途是給出一個可追問的問句：「為什麼彙整後變成這樣？」
   *
   * 注意：rule 模式沒有 answer（LLM 未參與），此時 answer 為 null，
   * 而不是「未表態」——這兩件事必須分開，否則前端會顯示一個
   * 根本不存在的 LLM 立場。
   */
  let answer = null;
  const answerText = typeof o.answerText === 'string' ? o.answerText.trim() : '';
  if (answerText) {
    const ast = readStance(answerText);
    const evidenceLean = (lean === 'bullish' || lean === 'bullish-weak') ? 'bullish'
      : ((lean === 'bearish' || lean === 'bearish-weak') ? 'bearish' : null);

    let relation = 'independent';
    if (ast.side !== 'neutral' && evidenceLean) {
      relation = ast.side === evidenceLean ? 'agree' : 'diverge';
    }

    answer = {
      side: ast.side,
      score: ast.score,
      relation,
      note: relation === 'diverge'
        ? '彙整結論的方向與證據面相反。這是整份研究最該被追問的地方：'
          + '要嘛彙整時把證據面以外的因素納入了判斷，要嘛其中一邊讀錯了。'
        : (relation === 'agree' ? '彙整結論的方向與證據面一致。'
          : '彙整結論與證據面之間沒有可對照的方向'
            + '（其中一方未表態，或證據面本身分歧）。'),
    };
  }

  return {
    ok: true,
    /* 成員明細（含報告全文）：前端「分工」那一段就是渲染這個 */
    members,
    tally,
    lean,
    leanText,
    disagreements,
    /* 彙整結論與證據面的對照（rule 模式為 null） */
    answer,
    /* 逆著角色講的那幾位：對抗結構的產出 */
    againstRole: against.map((m) => ({
      agent: m.agent, label: m.label,
      priorSide: m.priorSide, actualSide: m.side,
    })),
    vsRules,
    /*
     * 這一段是給前端「怎麼讀這張表」用的，不是給 LLM。
     * 措辭刻意不客氣：它要擋住「3 票對 2 票所以偏多」這種誤讀。
     */
    howToRead: [
      '多方／空方是**被指派**的角色，它們的立場不構成投票。',
      '技術、基本面、消息面才是證據面；風險管理不給方向。',
      '證據面 2:1 的多數在三個樣本上沒有統計意義，'
        + '所以分歧時標為「分歧」而不是「偏多」。',
      '最值得看的是「逆著角色講」那一段：'
        + '多方研究員承認多方站不住腳，比空方說看空有價值得多。',
    ],
  };
}

/* ==================== 匯出 ==================== */

const CONSENSUS = {
  STANCE_ROLE,
  BULL_WORDS,
  BEAR_WORDS,
  NEGATIONS,
  PHRASES,
  readStance,
  findDisagreements,
  build,
};

if (typeof module !== 'undefined' && module.exports) module.exports = CONSENSUS;
if (typeof window !== 'undefined') window.Consensus = CONSENSUS;
