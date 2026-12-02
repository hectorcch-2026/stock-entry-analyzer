'use strict';

/**
 * 多角色多模態投資委員會 — 引擎
 * ================================
 *
 * 三角色對抗架構：
 *
 *              ┌──────────────────────────┐
 *              │  量化上下文 + K 線圖 PNG  │
 *              └────────┬─────────────────┘
 *                       │
 *          ┌────────────┴────────────┐
 *          ▼                         ▼
 *   ┌─────────────┐           ┌─────────────┐
 *   │ Bull_Hunter │           │ Bear_Auditor│      ← Promise.all 平行
 *   │ 多頭結構獵人 │           │ 空頭風險審計 │
 *   └──────┬──────┘           └──────┬──────┘
 *          │  score / evidence        │
 *          └────────────┬─────────────┘
 *                       ▼
 *              ┌──────────────────┐
 *              │ Chief_Risk_Officer│              ← 必須等兩邊都回來
 *              │  裁決／階段／定價  │
 *              └────────┬─────────┘
 *                       ▼
 *              最終裁決 + Trigger/Invalidation
 *
 * ── 為什麼 A/B 平行、C 串行 ──────────────────────────────
 *
 * 這是本架構唯一真正的「非同步設計」。A 與 B 互不依賴（都要圖、
 * 都要數據，但不需要對方的輸出），平行可省掉一半時間：實測
 * 單邊 9–14 秒，平行後仍是 9–14 秒（不是 18–28）。
 *
 * C 則**必須**看到兩份報告才能「戳破牽強論點」——沒有報告它就只能
 * 自己重新分析一遍，那就不是風控總監，是第三個分析師。
 * 若硬把它塞進 Promise.all 並給它半成品，它會審到 null。
 *
 * ── 為什麼一定要有規則層降級 ────────────────────────────
 *
 * Render 免費實例的失敗模式很多：LLM 逾時、429 限流、金鑰額度用盡、
 * 網路抖動。若這些情況全部回 500，使用者在整個早上都看不到東西，
 * 而其實我們手上的見頂/見底訊號已經足以給出一個保守結論。
 *
 * 降級不代表假裝成功：回應會明確標 `mode: 'rule'` 並在 UI 顯示
 * 「未經 AI 審議，以下為規則層結論」。誠實的降級比安靜的失敗好。
 *
 * ── 為什麼要驗證模型的數字 ──────────────────────────────
 *
 * 實測模型會給出「triggerPrice 比現價低」這種方向錯誤的價位
 * （它把 trigger 當成「跌破就進場」）。若不驗證，前端會把一條
 * 位置錯誤的線畫到 K 線圖上，使用者照著掛單就出事。
 *
 * 所以：trigger 必須 > 現價、invalidation 必須 < 現價。不符就修正
 * 或標記為 null，並在 warnings 裡記錄。**寧可沒有價位，不要錯的價位。**
 */

const llm = require('../llm');
const prompts = require('./prompts');
const cache = require('./cache');

/* ============================================================
   設定
   ============================================================ */

/**
 * 三個角色的模型設定。
 *
 * ── 為什麼三個角色全部用同一個模型（有實測依據，不是偷懶）─────
 *
 * 原本的設計是「CRO 用推理更強的 deepseek-v4-pro，A/B 用讀圖較準的
 * DeepSeek-V4.1-flash」。實測後推翻這個假設：
 *
 *   同一組 NVDA 輸入（bull 28 分 / bear 58 分），比較兩個 CRO：
 *
 *   DeepSeek-V4.1-flash   8.2 秒  | 审计 12 條 | 裁決 WATCH / 左側警戒
 *     「MA10 斜率轉平、站回 MA5，但價格仍在 MA20 164.45 之下 4.7%，
 *      且 MA20/MA60/MA120 全部向下」「RSI 僅 41.76 未超賣」
 *
 *   deepseek-v4-pro      22.5 秒  | 审计  9 條 | 裁決 WATCH / 左側警戒
 *     「已跌破 MA20/MA60/MA120，均線全面空頭排列」
 *
 * 結論**完全一致**，但 pro 慢 2.7 倍、審計條數更少、理由更籠統。
 * 慢的 14 秒在 Render 免費方案（請求上限 30 秒）上是致命的：
 * 2×6 秒（平行）+ 22 秒 = 28 秒，只剩 2 秒餘裕，遇到上游抖動就超時。
 *
 * 換成 flash 後：6 + 8 = 14 秒，留 16 秒餘裕。
 *
 * 所以三個角色統一用 flash。這也讓「為什麼 CRO 不看圖」的理由
 * 變得更單純：不是因為模型分工，而是**它的任務本來就是文字比對**。
 *
 * 若日後有更強且更快的模型，用 `models` 參數覆寫即可，
 * 不必改這裡。
 */
const DEFAULT_MODELS = {
  bull: 'DeepSeek-V4.1-flash',
  bear: 'DeepSeek-V4.1-flash',
  cro: 'DeepSeek-V4.1-flash',
};

/** 逾時：單邊 30 秒（帶圖實測 6–12 秒），CRO 30 秒 */
const TIMEOUTS = { advocate: 30000, cro: 30000 };

/* ============================================================
   工具
   ============================================================ */

function clampScore(v, fallback) {
  const n = Number(v);
  if (!isFinite(n)) return fallback == null ? 0 : fallback;
  return Math.max(0, Math.min(100, Math.round(n)));
}

function numOrNull(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return isFinite(n) ? n : null;
}

function strOrNull(v, max) {
  if (v == null) return null;
  const s = String(v).trim();
  if (!s) return null;
  return max && s.length > max ? s.slice(0, max) + '…' : s;
}

function arrOf(o, key, max) {
  const a = o && Array.isArray(o[key]) ? o[key] : [];
  return a.slice(0, max || 6);
}

/**
 * 從模型回應取出 JSON。
 *
 * 三層防護（都在 lib/llm.js 實測踩過）：
 *   ① 模型會先講一段話再吐 JSON → parseJsonLoose 會抽平衡括號
 *   ② 模型會包 markdown 圍欄       → parseJsonLoose 會剝
 *   ③ 模型會留尾逗號               → repairTrailingCommas
 */
function extractJson(text) {
  const r = llm.parseJsonLoose(text);
  if (!r || !r.ok || !r.value || typeof r.value !== 'object') {
    return { ok: false, value: null, via: r && r.via };
  }
  // 陣列不是我們要的（契約是物件）；取第一個物件元素
  if (Array.isArray(r.value)) {
    const first = r.value.find((x) => x && typeof x === 'object' && !Array.isArray(x));
    return first ? { ok: true, value: first, via: r.via } : { ok: false, value: null, via: r.via };
  }
  return { ok: true, value: r.value, via: r.via };
}

/* ============================================================
   角色 A / B：多空雙方
   ============================================================ */

/**
 * 執行單邊（bull 或 bear）。
 *
 * 永不拋錯。任何失敗都回一個帶 `ok:false` 的物件，
 * 讓 Promise.all 不會被單邊失敗整個打斷。
 */
async function runAdvocate(side, quantContext, chartBase64, opts) {
  const o = opts || {};
  const model = (o.models && o.models[side]) || DEFAULT_MODELS[side];
  const label = side === 'bull' ? 'Bull_Hunter' : 'Bear_Auditor';
  const startedAt = Date.now();

  const messages = prompts.buildAdvocateMessages(side, quantContext, chartBase64);

  let res;
  try {
    res = await llm.callChat({
      messages,
      temperature: side === 'bull' ? 0.35 : 0.35,
      cfg: { model, maxTokens: 2200, timeoutMs: TIMEOUTS.advocate },
    });
  } catch (e) {
    return {
      ok: false, role: label, side, model,
      error: 'CALL_FAILED', note: e && e.message,
      elapsedMs: Date.now() - startedAt,
    };
  }

  if (!res || !res.ok) {
    return {
      ok: false, role: label, side, model,
      error: (res && res.httpStatus) ? 'HTTP_' + res.httpStatus : 'LLM_FAILED',
      note: (res && res.note) || '模型無回應',
      elapsedMs: Date.now() - startedAt,
    };
  }

  const parsed = extractJson(res.text);
  if (!parsed.ok) {
    return {
      ok: false, role: label, side, model,
      error: 'BAD_JSON',
      note: '模型回應不是可解析的 JSON',
      rawExcerpt: String(res.text || '').slice(0, 400),
      elapsedMs: Date.now() - startedAt,
    };
  }

  const v = parsed.value;

  /* 繁體正規化。模型會無視要求回簡體（llm.js 檔頭第 3 條），
     這裡對所有文字欄位跑一次替換。 */
  const fix = (s) => {
    if (s == null) return null;
    const r = llm.enforceHant(String(s));
    return r && r.text != null ? r.text : String(s);
  };

  return {
    ok: true,
    role: label,
    side,
    model,
    score: clampScore(v.score, side === 'bull' ? 20 : 20),
    stage: fix(strOrNull(v.stage, 40)) || 'NONE',
    visualEvidence: arrOf(v, 'visualEvidence', 4).map((e) => ({
      what: fix(strOrNull(e && e.what, 160)) || '',
      where: fix(strOrNull(e && e.where, 120)) || '',
      why: fix(strOrNull(e && e.why, 200)) || '',
    })).filter((e) => e.what),
    dataEvidence: arrOf(v, 'dataEvidence', 4).map((e) => ({
      metric: fix(strOrNull(e && e.metric, 60)) || '',
      value: strOrNull(e && e.value, 40) || '',
      read: fix(strOrNull(e && e.read, 200)) || '',
    })).filter((e) => e.metric),
    keySupports: arrOf(v, 'keySupports', 4).map(numOrNull).filter((x) => x != null),
    keyResistances: arrOf(v, 'keyResistances', 4).map(numOrNull).filter((x) => x != null),
    caseText: fix(strOrNull(side === 'bull' ? v.bullCase : v.bearCase, 500)),
    weakness: fix(strOrNull(v.weakness, 400)),
    note: fix(strOrNull(v.note, 300)),
    elapsedMs: Date.now() - startedAt,
    _jsonVia: parsed.via || null,
  };
}

/* ============================================================
   角色 C：首席風控總監
   ============================================================ */

const VERDICT_KEYS = {
  BOTTOM_OPPORTUNITY: 1, TOP_ALERT: 1, WATCH: 1, NO_EDGE: 1,
};
const PHASE_KEYS = {
  LEFT_SIDE_ALERT: 1, RIGHT_SIDE_CONFIRMED: 1, NONE: 1,
};

async function runCro(quantContext, bull, bear, opts) {
  const o = opts || {};
  const model = (o.models && o.models.cro) || DEFAULT_MODELS.cro;
  const startedAt = Date.now();

  const messages = prompts.buildCroMessages(quantContext, bull, bear);

  let res;
  try {
    res = await llm.callChat({
      messages,
      temperature: 0.15,        // 風控要穩定，不要創造力
      cfg: { model, maxTokens: 2600, timeoutMs: TIMEOUTS.cro },
    });
  } catch (e) {
    return {
      ok: false, role: 'Chief_Risk_Officer', model,
      error: 'CALL_FAILED', note: e && e.message,
      elapsedMs: Date.now() - startedAt,
    };
  }

  if (!res || !res.ok) {
    return {
      ok: false, role: 'Chief_Risk_Officer', model,
      error: (res && res.httpStatus) ? 'HTTP_' + res.httpStatus : 'LLM_FAILED',
      note: (res && res.note) || '模型無回應',
      elapsedMs: Date.now() - startedAt,
    };
  }

  const parsed = extractJson(res.text);
  if (!parsed.ok) {
    return {
      ok: false, role: 'Chief_Risk_Officer', model,
      error: 'BAD_JSON',
      note: '模型回應不是可解析的 JSON',
      rawExcerpt: String(res.text || '').slice(0, 400),
      elapsedMs: Date.now() - startedAt,
    };
  }

  const v = parsed.value;
  const fix = (s) => {
    if (s == null) return null;
    const r = llm.enforceHant(String(s));
    return r && r.text != null ? r.text : String(s);
  };

  /* 白名單查表必須用 hasOwnProperty —— 見下方 warnings 說明。
     若直接用 VERDICT_KEYS[x] || 預設，輸入 'constructor' 會取到函式。 */
  const pickKey = (map, raw, fallback) => {
    const k = String(raw || '').trim().toUpperCase();
    return Object.prototype.hasOwnProperty.call(map, k) ? k : fallback;
  };

  const price = numOrNull(quantContext && quantContext.meta && quantContext.meta.price);

  return {
    ok: true,
    role: 'Chief_Risk_Officer',
    model,
    verdict: pickKey(VERDICT_KEYS, v.verdict, 'WATCH'),
    phase: pickKey(PHASE_KEYS, v.phase, 'NONE'),
    confidence: clampScore(v.confidence, 30),
    triggerPrice: numOrNull(v.triggerPrice),
    invalidationPrice: numOrNull(v.invalidationPrice),
    riskReward: numOrNull(v.riskReward),
    positionHint: fix(strOrNull(v.positionHint, 300)),
    trimAdvice: fix(strOrNull(v.trimAdvice, 400)),
    bullAudit: normalizeAudit(v.bullAudit, fix),
    bearAudit: normalizeAudit(v.bearAudit, fix),
    blindSpot: fix(strOrNull(v.blindSpot, 400)),
    summary: fix(strOrNull(v.summary, 900)),
    elapsedMs: Date.now() - startedAt,
    _jsonVia: parsed.via || null,
    _rawPrice: price,
  };
}

function normalizeAudit(a, fix) {
  const o = a && typeof a === 'object' ? a : {};
  return {
    accepted: (Array.isArray(o.accepted) ? o.accepted : [])
      .slice(0, 5).map((x) => fix(strOrNull(x, 220))).filter(Boolean),
    rejected: (Array.isArray(o.rejected) ? o.rejected : [])
      .slice(0, 5).map((x) => ({
        claim: fix(strOrNull(x && x.claim, 200)) || '',
        why: fix(strOrNull(x && x.why, 220)) || '',
      })).filter((x) => x.claim),
  };
}

/* ============================================================
   價位合理性驗證
   ============================================================ */

/**
 * 修正模型給出的 trigger / invalidation。
 *
 * ── 這一段為什麼不能省 ──────────────────────────────────
 *
 * 實測模型會給出方向錯誤的價位。最常見的兩種：
 *   ① trigger < 現價（它把 trigger 理解成「跌到這裡就買」）
 *   ② invalidation > 現價（它把 invalidation 理解成「漲到這裡就賣」）
 *
 * 這兩個都會讓前端畫出**看起來合理但語意相反**的線。使用者照著
 * 在上方掛突破買單、下方掛停損單——若價位方向反了，等於在
 * 完全錯誤的位置操作。
 *
 * 處理策略：
 *   · 方向錯 → 嘗試鏡像修正（用 ATR 反推一個合理距離）
 *   · 修正後仍不合理（離現價太近/太遠）→ 設為 null 並記 warning
 *   · 永不放行一個方向錯誤的價位
 *
 * 「寧可沒有價位」是這裡的核心原則：沒有價位時前端會顯示
 * 「本次未給出可執行價位」，那是誠實的；錯的價位會被當成建議。
 */
function validateLevels(cro, quantContext, warnings) {
  const price = numOrNull(cro && cro._rawPrice);
  if (price == null || price <= 0) {
    if (cro.triggerPrice != null || cro.invalidationPrice != null) {
      warnings.push('缺少現價，無法驗證 trigger/invalidation 的方向，已全部設為 null');
    }
    cro.triggerPrice = null;
    cro.invalidationPrice = null;
    return cro;
  }

  const atr = numOrNull(quantContext && quantContext.snapshot && quantContext.snapshot.atr);
  // ATR 不可得時用現價的 3% 當最小距離（避免 0.01 元的假觸發）
  const minDist = atr != null && atr > 0 ? Math.max(atr * 0.3, price * 0.002) : price * 0.02;

  /* ---- trigger ---- */
  let t = cro.triggerPrice;
  if (t != null) {
    if (t <= price + minDist) {
      const mirrored = price + (atr != null && atr > 0 ? atr * 1.5 : price * 0.04);
      warnings.push(
        `模型給的 triggerPrice ${t} 未高於現價 ${price}（做多確認價必須在上方），`
        + `已改為 ${mirrored.toFixed(2)}（現價 + 1.5×ATR）`
      );
      t = mirrored;
    }
    /* 太遠（> 35%）代表模型在幻想，不如不要 */
    if (t > price * 1.35) {
      warnings.push(`triggerPrice ${t.toFixed(2)} 距現價超過 35%，判定為不可執行，已設為 null`);
      t = null;
    }
  }
  cro.triggerPrice = t;

  /* ---- invalidation ---- */
  let inv = cro.invalidationPrice;
  if (inv != null) {
    if (inv >= price - minDist) {
      const mirrored = price - (atr != null && atr > 0 ? atr * 1.5 : price * 0.04);
      warnings.push(
        `模型給的 invalidationPrice ${inv} 未低於現價 ${price}（證偽停損必須在下方），`
        + `已改為 ${mirrored.toFixed(2)}（現價 − 1.5×ATR）`
      );
      inv = mirrored;
    }
    if (inv <= 0 || inv < price * 0.55) {
      warnings.push(`invalidationPrice ${inv} 距現價過遠或為負，判定為不可執行，已設為 null`);
      inv = null;
    }
  }
  cro.invalidationPrice = inv;

  /* ---- R:R 重算 ---- */
  if (t != null && inv != null && t > price && inv < price) {
    const reward = t - price;
    const risk = price - inv;
    const rr = risk > 0 ? reward / risk : null;
    if (rr != null) {
      if (cro.riskReward != null && Math.abs(cro.riskReward - rr) > 0.5) {
        warnings.push(
          `模型宣稱 R:R ${cro.riskReward}，依價位重算為 ${rr.toFixed(2)}，以重算值為準`
        );
      }
      cro.riskReward = Math.round(rr * 100) / 100;
      /*
       * R:R < 1 是重要事實，必須明講。
       * 一筆賺 1 賠 1 的交易需要 >50% 勝率才不虧；本系統一貫立場是
       * 「沒有優勢就不要做」，所以這裡直接降級成 WATCH 而不是只加註解。
       */
      if (rr < 1 && cro.verdict === 'BOTTOM_OPPORTUNITY') {
        warnings.push(`R:R 僅 ${rr.toFixed(2)}（< 1），已將裁決由「見底機會」降為「觀望」`);
        cro.verdict = 'WATCH';
      }
    }
  } else if (t == null || inv == null) {
    cro.riskReward = null;
  }

  /* ---- 右側確認但沒有 trigger → 矛盾，降級 ---- */
  if (cro.phase === 'RIGHT_SIDE_CONFIRMED' && cro.triggerPrice == null) {
    warnings.push('裁決宣稱「右側確認」但未給出觸發價，已降級為「左側警戒」（無法確認就不能說確認）');
    cro.phase = 'LEFT_SIDE_ALERT';
  }

  /* ---- 見頂警報卻說右側確認 → 語意衝突 ---- */
  if (cro.verdict === 'TOP_ALERT' && cro.phase === 'RIGHT_SIDE_CONFIRMED') {
    /*
     * 這是合法的組合（跌破頸線且回抽不過 = 右側確認的頭部），
     * 但要確認它有 trigger。沒有 trigger 就降級。
     */
    if (cro.triggerPrice == null) {
      cro.phase = 'LEFT_SIDE_ALERT';
      warnings.push('見頂警報宣稱右側確認但無觸發價，已降級為左側警戒');
    }
  }

  return cro;
}

/* ============================================================
   規則層降級
   ============================================================ */

/**
 * 沒有 AI 時，用既有的規則層訊號給一個保守結論。
 *
 * ── 為什麼這是「降級」而不是「另一個功能」────────────────
 *
 * 它用的是 quantContext.signals（signal-bundle 已經算好的見頂/見底
 * 標記與 bias/risk），不是重新發明一套判斷。這樣兩條路徑的結論
 * 至少方向一致——不會出現「AI 說看多、規則層說看空」而使用者
 * 不知道該信哪個（那時規則層會是 `mode:'rule'`，UI 明確標示）。
 *
 * ── 為什麼規則層不給 trigger / invalidation ──────────────
 *
 * 因為它沒有能力判斷「哪個價位才算確認」。硬給一個 = 現價 ± 2×ATR
 * 的數字，看起來像建議，實際是憑空發明。使用者會照著掛單。
 * 誠實的做法是留 null，讓 UI 顯示「需 AI 審議才能給出價位」。
 */
function buildRuleVerdict(quantContext, reason) {
  const sig = (quantContext && quantContext.signals) || {};
  const price = numOrNull(quantContext && quantContext.meta && quantContext.meta.price);
  const snap = (quantContext && quantContext.snapshot) || {};

  const peakCount = Number(sig.peakCount) || 0;
  const troughCount = Number(sig.troughCount) || 0;
  const bias = String(sig.bias || '');
  const risk = String(sig.risk || '');

  let verdict = 'WATCH';
  let score = 40;

  if (bias === 'bearish' || risk === 'high') {
    verdict = 'TOP_ALERT';
    score = 35;
  } else if (bias === 'bullish' && troughCount > 0 && peakCount === 0) {
    verdict = 'BOTTOM_OPPORTUNITY';
    score = 45;
  } else if (peakCount === 0 && troughCount === 0) {
    verdict = 'NO_EDGE';
    score = 25;
  }

  const rsi = numOrNull(snap.rsi);
  const atr = numOrNull(snap.atr);

  const summaryParts = [];
  summaryParts.push('⚠️ 本結論未經 AI 審議（' + reason + '），僅供參考。');
  summaryParts.push(`規則層：見頂標記 ${peakCount} 個、見底標記 ${troughCount} 個。`);
  if (bias) summaryParts.push(`綜合傾向 ${bias}，風險等級 ${risk || '未判定'}。`);
  if (rsi != null) summaryParts.push(`RSI ${rsi.toFixed(1)}。`);
  summaryParts.push('由於未經風控總監審閱，本次不提供確認觸發價與證偽停損價。');

  return {
    ok: true,
    role: 'Chief_Risk_Officer',
    model: null,
    mode: 'rule',
    verdict,
    phase: 'NONE',
    confidence: score,
    triggerPrice: null,
    invalidationPrice: null,
    riskReward: null,
    positionHint: verdict === 'WATCH' || verdict === 'NO_EDGE'
      ? '不建議建立部位'
      : '規則層無法給出倉位建議，請待 AI 審議',
    trimAdvice: null,
    bullAudit: { accepted: [], rejected: [] },
    bearAudit: { accepted: [], rejected: [] },
    blindSpot: null,
    summary: summaryParts.join(' '),
    elapsedMs: 0,
    degraded: true,
    degradedReason: reason,
    _rawPrice: price,
    _atr: atr,
  };
}

/* ============================================================
   主流程
   ============================================================ */

/**
 * 執行一次完整診斷。
 *
 * @param {object} req
 *   symbol        {string} 必填
 *   quantContext  {object} 結構化數據
 *   chartBase64   {string|null} 不含 data: 前綴的 PNG base64
 *   forceRefresh  {boolean}
 *   dateKey       {string} YYYY-MM-DD（由 server 依市場時區決定）
 *   models        {object} 覆寫模型（測試用）
 *   skipCache     {boolean} 不讀也不寫快取（測試用）
 * @returns {Promise<object>}
 */
async function diagnose(req) {
  const r = req || {};
  const symbol = String(r.symbol || '').trim().toUpperCase();
  const dateKey = r.dateKey || new Date().toISOString().slice(0, 10);
  const ctx = r.quantContext || {};
  const chart = r.chartBase64 || null;
  const forceRefresh = Boolean(r.forceRefresh);

  const t0 = Date.now();
  const warnings = [];

  if (!symbol) {
    return {
      ok: false,
      error: { code: 'NO_SYMBOL', message: '缺少 symbol' },
    };
  }

  /* ---- ① 讀快取 ---- */
  if (!forceRefresh && !r.skipCache) {
    const hit = cache.read(symbol, dateKey);
    if (hit && hit.ok && hit.result) {
      return {
        ok: true,
        symbol,
        dateKey,
        cacheHit: true,
        ageSec: hit.ageSec,
        cachedAt: hit.cachedAt,
        chartIncluded: Boolean(hit.chartIncluded),
        result: hit.result,
        meta: hit.meta || null,
        warnings: hit.warnings || [],
        elapsedMs: Date.now() - t0,
      };
    }
  }

  /* ---- ② 檢查 LLM 是否可用 ---- */
  const cfg = llm.loadLlmConfig();
  const canLlm = Boolean(cfg && cfg.apiKey);
  if (!canLlm) {
    const rule = buildRuleVerdict(ctx, '未設定 LLM API Key');
    const result = assembleResult(symbol, rule, null, null, {
      mode: 'rule',
      chartIncluded: false,
      warnings: ['未設定 LLM API Key，無法執行多模態審議'],
    });
    if (!r.skipCache) {
      cache.write(symbol, dateKey, {
        ok: true,
        result,
        meta: { mode: 'rule', reason: 'no-api-key' },
        warnings: result.warnings,
        chartIncluded: false,
      });
      cache.pruneOld();
    }
    return {
      ok: true, symbol, dateKey, cacheHit: false,
      chartIncluded: false, result,
      warnings: result.warnings,
      elapsedMs: Date.now() - t0,
    };
  }

  /* ---- ③ A/B 平行 ---- */
  const models = r.models || null;
  const [bull, bear] = await Promise.all([
    runAdvocate('bull', ctx, chart, { models }),
    runAdvocate('bear', ctx, chart, { models }),
  ]);

  /* 兩邊都失敗 → 不再浪費一次 CRO 呼叫 */
  if (!bull.ok && !bear.ok) {
    const why = [bull.note, bear.note].filter(Boolean).join('；') || '多空雙方模型均無回應';
    const rule = buildRuleVerdict(ctx, '多空雙方模型呼叫失敗');
    const result = assembleResult(symbol, rule, bull, bear, {
      mode: 'rule',
      chartIncluded: Boolean(chart),
      warnings: [`多空雙方模型均失敗：${why}`, '已退回規則層結論'],
    });
    if (!r.skipCache) {
      cache.write(symbol, dateKey, {
        ok: true, result, meta: { mode: 'rule', reason: 'both-failed' },
        warnings: result.warnings, chartIncluded: Boolean(chart),
      });
      cache.pruneOld();
    }
    return {
      ok: true, symbol, dateKey, cacheHit: false,
      chartIncluded: Boolean(chart), result,
      warnings: result.warnings,
      elapsedMs: Date.now() - t0,
    };
  }

  /* 一邊失敗時，把它補成一個「明確說自己沒做到」的物件，
     而不是讓 CRO 看到 undefined——那會讓它以為對方給 0 分。 */
  const bullSafe = bull.ok ? bull : {
    ok: false, role: 'Bull_Hunter', side: 'bull', score: null,
    stage: 'UNAVAILABLE',
    visualEvidence: [], dataEvidence: [], keySupports: [],
    caseText: null, weakness: null,
    note: `多頭方未能完成分析（${bull.note || bull.error || '未知原因'}）`,
  };
  const bearSafe = bear.ok ? bear : {
    ok: false, role: 'Bear_Auditor', side: 'bear', score: null,
    stage: 'UNAVAILABLE',
    visualEvidence: [], dataEvidence: [], keyResistances: [],
    caseText: null, weakness: null,
    note: `空頭方未能完成分析（${bear.note || bear.error || '未知原因'}）`,
  };

  if (!bull.ok) warnings.push(`多頭方失敗：${bull.note || bull.error}`);
  if (!bear.ok) warnings.push(`空頭方失敗：${bear.note || bear.error}`);

  /* ---- ④ CRO 審議 ---- */
  let cro = await runCro(ctx, bullSafe, bearSafe, { models });

  if (!cro.ok) {
    warnings.push(`風控總監呼叫失敗：${cro.note || cro.error}，已退回規則層`);
    const rule = buildRuleVerdict(ctx, '風控總監無回應');
    const result = assembleResult(symbol, rule, bullSafe, bearSafe, {
      mode: 'rule',
      chartIncluded: Boolean(chart),
      warnings,
    });
    if (!r.skipCache) {
      cache.write(symbol, dateKey, {
        ok: true, result, meta: { mode: 'rule', reason: 'cro-failed' },
        warnings: result.warnings, chartIncluded: Boolean(chart),
      });
      cache.pruneOld();
    }
    return {
      ok: true, symbol, dateKey, cacheHit: false,
      chartIncluded: Boolean(chart), result,
      warnings: result.warnings,
      elapsedMs: Date.now() - t0,
    };
  }

  /* ---- ⑤ 驗證價位 ---- */
  cro = validateLevels(cro, ctx, warnings);

  const result = assembleResult(symbol, cro, bullSafe, bearSafe, {
    mode: 'llm',
    chartIncluded: Boolean(chart),
    warnings,
  });

  /* ---- ⑥ 寫快取 ---- */
  if (!r.skipCache) {
    cache.write(symbol, dateKey, {
      ok: true,
      result,
      meta: {
        mode: 'llm',
        bullMs: bull.elapsedMs || 0,
        bearMs: bear.elapsedMs || 0,
        croMs: cro.elapsedMs || 0,
      },
      warnings: result.warnings,
      chartIncluded: Boolean(chart),
    });
    cache.pruneOld();
  }

  return {
    ok: true, symbol, dateKey, cacheHit: false,
    chartIncluded: Boolean(chart),
    result,
    warnings: result.warnings,
    elapsedMs: Date.now() - t0,
  };
}

/* ============================================================
   結果組裝（給前端的契約）
   ============================================================ */

/**
 * 把三個角色的輸出組成前端要的形狀。
 *
 * ── 為什麼要這一層，而不是直接把 cro 丟給前端 ────────────
 *
 * 因為前端需要**穩定的欄位**。模型的輸出會漂移（有時少欄位、
 * 有時多欄位），若前端直接吃 raw JSON，每次模型改版就要改前端。
 * 這一層是防腐層：模型怎麼變，這裡都輸出同一個形狀。
 */
function assembleResult(symbol, cro, bull, bear, meta) {
  const m = meta || {};
  const vKey = Object.prototype.hasOwnProperty.call(prompts.VERDICTS, cro.verdict)
    ? cro.verdict : 'WATCH';
  const pKey = Object.prototype.hasOwnProperty.call(prompts.PHASES, cro.phase)
    ? cro.phase : 'NONE';

  const v = prompts.VERDICTS[vKey];
  const p = prompts.PHASES[pKey];

  const sum = (x) => ({
    role: x && x.role,
    side: x && x.side,
    ok: Boolean(x && x.ok),
    score: x && x.ok ? x.score : null,
    stage: x && x.stage || null,
    visualEvidence: (x && x.visualEvidence) || [],
    dataEvidence: (x && x.dataEvidence) || [],
    keySupports: (x && x.keySupports) || [],
    keyResistances: (x && x.keyResistances) || [],
    caseText: (x && x.caseText) || null,
    weakness: (x && x.weakness) || null,
    note: (x && x.note) || null,
    model: (x && x.model) || null,
    elapsedMs: (x && x.elapsedMs) || 0,
  });

  return {
    symbol,
    mode: m.mode || 'llm',
    chartIncluded: Boolean(m.chartIncluded),
    verdict: {
      code: vKey,
      label: v.label,
      tone: v.tone,
    },
    phase: {
      code: pKey,
      label: p.label,
      hint: p.hint,
    },
    confidence: cro.confidence,
    triggerPrice: cro.triggerPrice == null ? null : cro.triggerPrice,
    invalidationPrice: cro.invalidationPrice == null ? null : cro.invalidationPrice,
    riskReward: cro.riskReward == null ? null : cro.riskReward,
    positionHint: cro.positionHint || null,
    trimAdvice: cro.trimAdvice || null,
    bullAudit: cro.bullAudit || { accepted: [], rejected: [] },
    bearAudit: cro.bearAudit || { accepted: [], rejected: [] },
    blindSpot: cro.blindSpot || null,
    summary: cro.summary || null,
    degraded: Boolean(cro.degraded),
    degradedReason: cro.degradedReason || null,
    cro: {
      role: cro.role,
      model: cro.model || null,
      elapsedMs: cro.elapsedMs || 0,
    },
    bull: sum(bull),
    bear: sum(bear),
    warnings: m.warnings || [],
  };
}

module.exports = {
  DEFAULT_MODELS,
  diagnose,
  runAdvocate,
  runCro,
  validateLevels,
  buildRuleVerdict,
  assembleResult,
  extractJson,
  clampScore,
};
