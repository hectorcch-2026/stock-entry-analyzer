'use strict';

/**
 * 每日推介 → Telegram 推送
 * ==========================
 *
 * 把「今天推薦了哪幾檔、手上還握著什麼、現在怎麼樣」整理成訊息推出去。
 *
 * ── 四個必須想清楚的點 ────────────────────────────────────
 *
 * ① 一天只能推一次（否則會變成騷擾）
 *   `dailyRun()` 是「訪問觸發」的：每 30 分鐘、任何一個人開頁都可能跑一次。
 *   若推送綁在「任務跑完就推」，一天會推幾十次，使用者第一件事就是封鎖 bot。
 *   因此以**當天日期**（香港時區）為發送鎖：
 *     同一天只推一次，跨日自然會再推。
 *
 *   ⚠️ 這裡刻意**不用推介日期（pickDate）當鎖**。
 *      用 pickDate 當鎖的版本有個致命缺口：週末、假期、或當天篩不出標的時，
 *      dailyRun 不會產生新 pickDate，於是那一天完全靜默——
 *      而持倉中的股票當天漲跌也就永遠看不到。
 *      使用者要的是「每日推送」，不是「有推介才推送」。
 *      鎖與內容因此解耦：鎖看「今天推過了嗎」，內容看「今天有什麼可講」。
 *
 *   鎖要落地保存，否則重新部署後會把當天的又推一遍。
 *
 * ② 訊息長度上限 4096 字元
 *   Telegram 超過就整則失敗（400 MESSAGE_TOO_LONG），不是截斷。
 *   一天若有多檔，加上持倉段落很容易逼近上限，所以先量長度、超過就分批，
 *   而不是等它失敗。分批時**絕不把某一檔股票切成兩半**——
 *   看到半個止蝕價比看不到更危險。
 *
 * ③ 公司名一定要轉義
 *   AT&T、H&M、SK Hynix <holdings> 這類名字含 & 或 <，
 *   在 parse_mode=HTML 下會讓整則訊息發不出去（400 can't parse entities）。
 *   這是本專案已經踩過的坑（見 lib/telegram.js 的註解），這裡沿用同一套轉義。
 *
 * ④ 沒有新推介的日子也要推
 *   使用者選的是「每天推：新推介＋持倉表現」。
 *   因此訊息分成兩個段落：今日新推介、持倉表現。
 *   若當天沒有新推介，仍會推持倉段落——這才是「每日」的意義。
 *   較早推介、至今仍在等買區的記錄不會逐檔列出（會讓訊息爆長），
 *   但會在結尾用一行帶出筆數，避免它們安靜地消失、讓人以為資料掉了。
 *
 * ── 為什麼推送失敗不該讓任務失敗 ──────────────────────────
 *   帳本更新（抓價格、推進狀態）才是核心；通知只是「順便告訴你」。
 *   若 Telegram 掛了就把整個 dailyRun 標成失敗，會讓人以為帳本沒更新，
 *   反而去重跑、造成真正的重複計算。因此推送結果獨立回報，不拋錯。
 */

const fs = require('fs');
const path = require('path');
const { renderCandleChart } = require('./candle-chart');

const STATE_FILE = path.join(__dirname, '..', 'data', 'tracker', 'notify-state.json');

/** Telegram 單則訊息上限（官方 4096）。留一點餘裕，避免算術邊界剛好超標。 */
const MAX_LEN = 4000;

/* ================================================================
   脫敏（redaction）—— 寫進狀態檔之前，任何字串都要先過這一關
   ================================================================

   為什麼一定要有這一層，而不是「小心一點別寫進去」：
     `telegram.js` 的錯誤訊息會把 `e.message` 原樣帶出，而出網錯誤的
     message 常常長這樣：`request to https://api.telegram.org/bot123456:AAH…
     /sendMessage failed`。也就是說 **Bot Token 會出現在「錯誤訊息」裡**，
     而錯誤訊息正是我們要落盤保存的東西。狀態檔在持久磁碟上，
     寫進去就一直留著；這個 repo 又是公開的。

   三個模式各自對應實際會遇到的形狀：
     ① `bot<id>:<secret>` —— 出現在 URL 路徑裡，最常見
     ② 裸的 `<id>:<secret>` —— 若哪天有人把 token 拼進別的字串
     ③ 環境變數裡的實際值 —— 前面兩種抓不到時的最後一道
   最後再截斷長度：錯誤訊息不需要整篇保留，200 字足夠判斷，
   過長的內容只會讓狀態檔變成一本沒人讀的日誌。 */
const MAX_ERR_LEN = 200;
const BOT_PATH_RE = /bot\d{4,}:[A-Za-z0-9_-]{20,}/g;
const BARE_TOKEN_RE = /\b\d{8,12}:[A-Za-z0-9_-]{30,}\b/g;

/** 取得目前的 token 值（只為了把它從字串裡刪掉，不做其他用途）。 */
function knownSecrets() {
  const out = [];
  const env = process.env.TELEGRAM_BOT_TOKEN;
  if (env && String(env).length >= 8) out.push(String(env));
  return out;
}

/**
 * 把可能含敏感資訊的字串轉成可安全落盤的形式。
 * 純函式（除了讀環境變數），可直接單元測試。
 */
function redact(value) {
  let s = value == null ? '' : String(value);
  s = s.replace(BOT_PATH_RE, 'bot<redacted>').replace(BARE_TOKEN_RE, '<redacted-token>');
  for (const secret of knownSecrets()) {
    if (secret && s.indexOf(secret) !== -1) s = s.split(secret).join('<redacted-token>');
  }
  if (s.length > MAX_ERR_LEN) s = `${s.slice(0, MAX_ERR_LEN - 1)}…`;
  return s;
}

/**
 * 把觀測欄位翻成一句可執行的結論。
 *
 * 這是本次修復的「出口」：T0 卡關不是因為沒有資料，而是因為
 * 六個欄位擺在那裡，看的人仍得自己想「所以是 A 還是 B」。
 *
 * 判別順序刻意把「寫不進去」放第一位：
 *   如果狀態本身寫不進磁碟，那麼檔案裡的一切都不可信——
 *   包含「上次嘗試是 7 天前」這句話。先確認記錄本身可信，
 *   再去解讀記錄內容，否則會對著一份過期帳本認真推理。
 *
 * @param {object} st  狀態檔內容
 * @param {object} rt  runtime（含 lastAttempt / persist）
 * @returns {{code:string, verdict:string, evidence:object, nextStep:string}}
 */
function diagnoseNotify(st, rt) {
  const s = st || {};
  const mem = rt && rt.lastAttempt ? rt.lastAttempt : null;
  const persist = rt && rt.persist ? rt.persist : null;
  const att = s.lastAttempt || mem || null;
  const ev = {
    lastAttemptAt: att ? att.at : null,
    httpStatus: att ? att.httpStatus : null,
    errorCode: att ? att.errorCode : null,
    persistOk: persist ? persist.ok : null,
    persistError: persist ? persist.error : null,
    failStreak: Number(s.failStreak) || 0,
  };

  // ① 進程內確實試過，但檔案裡沒有這次紀錄（或根本沒寫成）
  if (persist && persist.ok === false) {
    return {
      code: 'write_failed',
      verdict: '推播有嘗試，但狀態寫不進磁碟——紀錄本身已失效。',
      evidence: ev,
      nextStep: '檢查持久磁碟掛載與寫入權限（data/tracker 是否可寫、磁碟是否已滿）。此症狀會讓「已推」判斷也失效，可能導致重複推播。',
    };
  }
  if (mem && (!s.lastAttempt || s.lastAttempt.at !== mem.at)) {
    return {
      code: 'write_failed',
      verdict: '本次進程試過推播，但狀態檔沒有對應紀錄。',
      evidence: ev,
      nextStep: '同上：先確認 data/tracker/notify-state.json 能否寫入，再看發送結果。',
    };
  }

  // ② 有嘗試，且失敗：依 HTTP 碼給出不同處置
  if (att && att.ok === false) {
    if (att.kind === 'assemble_failed') {
      return {
        code: 'send_failed_assemble',
        verdict: '訊息組裝就失敗，還沒送到 Telegram。',
        evidence: ev,
        nextStep: '檢查帳本欄位是否缺漏（symbol／價位／日期），錯誤摘要見 lastError.summary。',
      };
    }
    if (att.httpStatus === null || att.httpStatus === undefined) {
      return {
        code: 'send_failed_network',
        verdict: '請求沒有送出（連不到 api.telegram.org），不是憑證問題。',
        evidence: ev,
        nextStep: '確認主機出站網路是否封鎖 api.telegram.org；networkError=egress_blocked 即為此因。',
      };
    }
    if (att.httpStatus === 401 || att.errorCode === 401) {
      return {
        code: 'token_invalid',
        verdict: 'Telegram 拒絕了 Bot Token（401 Unauthorized）。',
        evidence: ev,
        nextStep: '重新產生 Bot Token 並更新 TELEGRAM_BOT_TOKEN；舊 token 可能已被撤銷。',
      };
    }
    if (att.httpStatus === 403 || att.errorCode === 403) {
      return {
        code: 'blocked_by_user',
        verdict: 'Bot 被使用者封鎖，或已不在該聊天室（403 Forbidden）。',
        evidence: ev,
        nextStep: '請在 Telegram 重新啟動該 bot（/start）或確認 chat_id 對應的群組仍在。',
      };
    }
    if (att.httpStatus === 429 || att.errorCode === 429) {
      return {
        code: 'rate_limited',
        verdict: 'Telegram 限流（429），發送太頻繁。',
        evidence: ev,
        nextStep: `依 retryAfter=${att.retryAfter == null ? '未提供' : att.retryAfter} 秒後再試，並確認沒有多個實例同時推播。`,
      };
    }
    return {
      code: 'send_failed_http',
      verdict: `Telegram 回 HTTP ${att.httpStatus}，訊息未送達。`,
      evidence: ev,
      nextStep: '對照 lastError.summary 的原文；若是 parse entities 錯誤，屬訊息轉義問題而非憑證。',
    };
  }

  // ③ 有嘗試且成功
  if (att && att.ok === true) {
    return {
      code: 'ok',
      verdict: '最近一次推播成功。',
      evidence: ev,
      nextStep: '無需處置。若使用者仍稱沒收到，改查 chat_id 是否為正確的會話。',
    };
  }

  // ④ 只有「已推」紀錄、沒有任何「嘗試」紀錄
  /* 這是升級後的常態：舊版只在成功時寫 `sent`，從不寫 attempt。
     若把這種狀態說成「可能從未執行」，會與 `lastSent` 明明有日期互相矛盾，
     看的人會以為欄位壞了。所以單獨標成 legacy_state 並說清楚。 */
  if (!att && s.sent && Object.keys(s.sent).length) {
    const dates = Object.keys(s.sent).sort();
    return {
      code: 'legacy_state',
      verdict: `狀態檔來自升級前：只有「已推」紀錄（最後一次 ${dates[dates.length - 1]}），沒有嘗試紀錄。`,
      evidence: { ...ev, lastSentDate: dates[dates.length - 1] },
      nextStep: '等下一次排程（每 30 分鐘）寫入 lastAttempt 後，即可自動判別病因。',
    };
  }

  // ⑤ 從來沒有「嘗試」紀錄，只有跳過
  if (s.lastSkip) {
    return {
      code: 'skipped_only',
      verdict: `每次都跳過，原因：${s.lastSkip.reason}`,
      evidence: { ...ev, lastSkipAt: s.lastSkip.at, lastSkipReason: s.lastSkip.reason },
      nextStep: '若原因是「已推送過」屬正常；若是「帳本無記錄」或「功能關閉」，才是要修的地方。',
    };
  }

  return {
    code: 'unknown',
    verdict: '尚無任何推播嘗試紀錄（可能從未執行，或本次部署後還沒跑到）。',
    evidence: ev,
    nextStep: '等待下一次排程（每 30 分鐘）後再看。',
  };
}
/**
 * 從 sendText 的回傳組出一筆「這次到底發生了什麼」。
 * 抽成純函式是為了讓測試不必真的發訊息，也能驗所有分支。
 */
function buildAttempt(o) {
  const at = o.at || new Date().toISOString();
  const ok = Boolean(o.ok);
  return {
    at,
    kind: o.kind || (ok ? 'sent' : 'send_failed'),
    ok,
    dateKey: o.dateKey || null,
    mode: o.mode || null,
    messages: Number(o.messages) || 0,
    chars: Number(o.chars) || 0,
    durationMs: Number.isFinite(o.durationMs) ? Math.round(o.durationMs) : null,
    /* 這四個數字是「為什麼失敗」的全部答案：
       httpStatus=null → 連請求都沒送出（出網被擋／DNS／逾時）
       httpStatus=401 → token 失效
       httpStatus=403 → bot 被使用者封鎖或踢出群
       httpStatus=429 → 限流，retryAfter 秒後再試 */
    httpStatus: Number.isFinite(o.httpStatus) ? o.httpStatus : null,
    errorCode: Number.isFinite(o.errorCode) ? o.errorCode : null,
    retryAfter: Number.isFinite(o.retryAfter) ? o.retryAfter : null,
    networkError: o.networkError ? redact(o.networkError) : null,
    summary: redact(o.summary),
  };
}

const STATUS_EMOJI = {
  pending: '⏳',
  holding: '📌',
  target_hit: '🎯',
  stop_hit: '🛑',
};

function pad2(n) {
  return String(n).padStart(2, '0');
}

/**
 * 香港時區的 YYYY-MM-DD。
 *
 * 為什麼不直接 new Date().toISOString().slice(0,10)：
 *   那是 UTC 日期。香港是 UTC+8，凌晨 0:00–8:00 之間 UTC 還停在前一天，
 *   於是「今天」會算成昨天——發送鎖就會在每天早上的那幾個小時失效，
 *   同一份內容推兩次。使用者是港股/美股投資者，作息就在這個危險區間內。
 */
function hkDateKey(now) {
  const d = now ? new Date(now) : new Date();
  if (!isFinite(d.getTime())) return null;
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Hong_Kong',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(d);
    const get = (t) => (parts.find((p) => p.type === t) || {}).value;
    const y = get('year');
    const m = get('month');
    const day = get('day');
    if (!y || !m || !day) return null;
    return `${y}-${m}-${day}`;
  } catch (_) {
    // Intl 異常時的退路：手動 +8 小時。比整則推送掛掉好。
    const t = new Date(d.getTime() + 8 * 3600 * 1000);
    return `${t.getUTCFullYear()}-${pad2(t.getUTCMonth() + 1)}-${pad2(t.getUTCDate())}`;
  }
}

/** 星期（中文單字），讓訊息一眼看出是週幾，週末沒有新推介時不會誤以為壞了 */
function weekdayZh(now) {
  const d = now ? new Date(now) : new Date();
  try {
    const w = new Intl.DateTimeFormat('zh-TW', {
      timeZone: 'Asia/Hong_Kong',
      weekday: 'short',
    }).format(d);
    return w.replace(/^週/, '');
  } catch (_) {
    return '';
  }
}

/** 港幣與美元都要顯示符號，否則「45.64」看不出是哪個幣別 */
function curSign(currency) {
  if (currency === 'HKD') return 'HK$';
  if (currency === 'USD') return 'US$';
  return `${currency || ''} `;
}

/** 價格：低價股用 3 位小數，其餘 2 位（0.85 與 0.9 要分得出來） */
function fmtPrice(v) {
  const n = Number(v);
  if (!isFinite(n) || n <= 0) return '—';
  return Math.abs(n) < 1 ? n.toFixed(3) : n.toFixed(2);
}

/**
 * 千分位。金額到四位數以上時，`1145.71` 與 `1,145.71` 的辨識速度差很多，
 * 而這則訊息是「掃一眼」的，不是逐字讀的。
 */
function group(n) {
  const s = Math.abs(n).toFixed(2);
  const [int, dec] = s.split('.');
  return `${int.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${dec}`;
}

function fmtUsd(v, sign) {
  const n = Number(v);
  if (!isFinite(n)) return '—';
  const s = n < 0 ? '-' : (sign && n > 0 ? '+' : '');
  return `${s}US$${group(n)}`;
}

function fmtPct(v, sign) {
  const n = Number(v);
  if (!isFinite(n)) return '—';
  const s = n < 0 ? '' : (sign ? '+' : '');
  return `${s}${n.toFixed(2)}%`;
}

function loadState(file) {
  try {
    if (!fs.existsSync(file)) return {};
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch (_) {
    // 狀態檔壞掉時視為「沒推過」比「推過了」安全嗎？
    // 這裡選「沒推過」：寧可多推一次，也不要整天靜默無聲。
    return {};
  }
}

/**
 * 落盤並「回報失敗原因」。
 *
 * 原本這裡只回 true / false，而唯一的呼叫端又把回傳值丟掉——
 * 於是「寫不進磁碟」與「寫進去了」在系統裡看起來一模一樣。
 * T0 排查時無法區分「送不出去」與「送了但記不住」，根因就是這個。
 * 現在把 e.message 一併帶出去（已脫敏），失敗才有跡可循。
 */
function saveStateDetailed(file, state) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 1), 'utf8');
    fs.renameSync(tmp, file);
    return { ok: true, error: null };
  } catch (e) {
    return { ok: false, error: e && e.message ? redact(e.message) : 'write failed' };
  }
}

/** 相容包裝：只關心成功與否的呼叫端仍可用。 */
function saveState(file, state) {
  return saveStateDetailed(file, state).ok;
}

/**
 * 持有天數的白話描述。
 *
 * 為什麼不直接印「持有 0 天」：
 *   0 天讀起來像「欄位沒抓到」，尤其當其他檔都寫 3 天、5 天時。
 *   「今日買入」是同一件事的肯定說法，不會被誤讀成資料缺漏。
 */
function fmtHolding(days) {
  const n = Number(days);
  if (!isFinite(n) || n < 0) return null;
  if (n === 0) return '今日買入';
  return `持有 ${n} 天`;
}

/**
 * 組出單一檔股票的段落（HTML）。
 *
 * @param {object} r   帳本記錄
 * @param {function} esc HTML 轉義
 * @param {object} [opts] { showEntry: 是否顯示實際買入價 }
 */
function buildStockBlock(r, esc, opts) {
  const o = opts || {};
  const lines = [];
  const emoji = STATUS_EMOJI[r.status] || '•';
  const cur = curSign(r.currency);

  lines.push(`${emoji} <b>${esc(r.name || r.symbol)}</b>（${esc(r.symbol)}）`);

  // 建議買入是區間：這是使用者最需要的「掛單價」
  const zone = r.buyLow === r.buyHigh
    ? `${cur}${fmtPrice(r.buyLow)}`
    : `${cur}${fmtPrice(r.buyLow)} ~ ${fmtPrice(r.buyHigh)}`;
  lines.push(`　建議買入：${zone}`);
  lines.push(`　止賺 <b>${cur}${fmtPrice(r.targetPrice)}</b>　止蝕 <b>${cur}${fmtPrice(r.stopPrice)}</b>`);

  if (r.pnl) {
    const parts = [];
    // 已在場上的，先講「你當初買多少」，否則只看到現價無法判斷賺賠怎麼來的
    if (o.showEntry && r.entry && r.entry.price > 0) {
      parts.push(`買入 ${cur}${fmtPrice(r.entry.price)}`);
    }
    parts.push(`現價 ${cur}${fmtPrice(r.pnl.markPrice)}`);
    parts.push(`損益 <b>${fmtUsd(r.pnl.amountUsd, true)}</b>（${fmtPct(r.pnl.returnPct, true)}）`);
    const held = fmtHolding(r.pnl.holdingDays);
    if (held) parts.push(held);
    lines.push(`　${parts.join('　')}`);
  } else if (r.status === 'pending') {
    lines.push('　尚未觸及買區，等待中');
  }

  return lines.join('\n');
}

/**
 * 把 units 切成不超過 MAX_LEN 的訊息。
 *
 * units: [{ text, header }]
 *   以「單一股票」為最小單位，header 視為與其後第一檔綁在一起，
 *   避免出現「【持倉表現】」孤零零留在上一則結尾、下一則從股票開始。
 *
 * @returns {Array<string>} 一則或多則
 */
function chunk(headLines, footLines, units) {
  const head = headLines.join('\n');
  const foot = footLines.join('\n');

  const msgs = [];
  let body = [];
  let len = head.length + foot.length + 2;

  const flush = () => {
    msgs.push([head, ...body].join('\n'));
    body = ['（續）'];
    // 「（續）」3 字 + 換行；foot 只在最後一則出現，但這裡保守計入
    len = 4 + foot.length;
  };

  for (let i = 0; i < units.length; i += 1) {
    const u = units[i];
    let need = u.text.length + 1;

    // header 要連同下一檔一起判斷，否則會斷在 header 之後
    if (u.header && i + 1 < units.length) {
      need += units[i + 1].text.length + 1;
    }

    if (len + need > MAX_LEN && body.length > 0) flush();

    body.push(u.text);
    // header 已把下一檔算進 need，這裡只加自己的長度，避免重複計
    len += u.text.length + 1;
  }

  msgs.push([head, ...body, foot].join('\n'));
  return msgs;
}

/**
 * 等待買入的股票：一行一檔，重點是「我的掛單價」。
 *
 * 為什麼用精簡格式而不是 buildStockBlock：
 *   等待買入的股票可能很多（現在就有 9 檔）。若每檔都用完整區塊
 *   （三行 + 空白），訊息會膨脹到需要分成三四則，
 *   而「還沒進場」的股票其實只需要兩個資訊：代碼、買區。
 *   止賺止蝕等真的成交後再詳細講就好。
 *
 * 為什麼不顯示「距買區還差幾 %」：
 *   帳本裡的 refPrice 是**推介當時**的價格，不是現價。
 *   拿它算距離會給出一個看起來精確、實際上過時的數字——
 *   比不顯示更糟。要顯示距離就得即時抓價，那會讓推送變慢且容易失敗。
 */
function buildPendingLine(r, esc) {
  const cur = curSign(r.currency);
  const zone = r.buyLow === r.buyHigh
    ? `${cur}${fmtPrice(r.buyLow)}`
    : `${cur}${fmtPrice(r.buyLow)} ~ ${fmtPrice(r.buyHigh)}`;
  const name = r.name ? ` ${esc(r.name)}` : '';
  return `⏳ <b>${esc(r.symbol)}</b>${name}\n　買入 ${zone}`;
}

/**
 * 組出完整訊息。
 *
 * @param {object} o
 *   todayRows        當日新推介（pickDate === todayKey）
 *   positionRows     持倉中且非今日新推介的記錄
 *   pendingRows      等待買入的記錄（含今日與較早的）
 *   maxPending       等待買入最多列幾檔（其餘只給筆數）
 *   summary          lib/picks-tracker 的 summary()
 *   todayKey         YYYY-MM-DD（香港）
 *   now              時間（測試用）
 * @returns {Array<string>} 一則或多則
 */
function buildDigest(o, esc) {
  const todayRows = Array.isArray(o.todayRows) ? o.todayRows : [];
  const positionRows = Array.isArray(o.positionRows) ? o.positionRows : [];
  const summary = o.summary || {};
  const dateKey = o.todayKey || '';
  const maxPending = Number.isFinite(o.maxPending) ? o.maxPending : 12;

  // 等待買入：排除已經在「今日新推介」裡重複列出的
  const todaySyms = new Set(todayRows.map((r) => r.symbol));
  const pendingAll = (Array.isArray(o.pendingRows) ? o.pendingRows : [])
    .filter((r) => !todaySyms.has(r.symbol));
  // 分數高的排前面：那些是最接近值得掛單的
  const pendingRows = pendingAll
    .slice()
    .sort((a, b) => (Number(b.score) || 0) - (Number(a.score) || 0));
  const pendingShown = pendingRows.slice(0, maxPending);
  const pendingHidden = pendingRows.length - pendingShown.length;

  const headLines = [];
  headLines.push('📈 <b>每日推介追蹤</b>');
  const wd = weekdayZh(o.now);
  headLines.push(`${esc(dateKey)}${wd ? `（${wd}）` : ''}`);
  headLines.push('');

  const units = [];

  // ── 段落一：今日新推介 ──
  if (todayRows.length) {
    units.push({
      text: `🆕 <b>今日新推介</b>（${todayRows.length} 檔）`,
      header: true,
    });
    for (const r of todayRows) {
      units.push({ text: buildStockBlock(r, esc, { showEntry: true }), header: false });
    }
  } else {
    // 措辭要依「有沒有持倉」而變：
    // 若照樣寫「以下為持倉狀況」卻沒有任何持倉，訊息就自相矛盾
    // （說有東西在下面，下面卻空的），比不寫更糟。
    const hasBelow = positionRows.length || pendingShown.length;
    const tail = hasBelow
      ? '　今日暫無新推介（未產生新名單，以下為目前狀況）'
      : '　今日暫無新推介';
    units.push({
      text: `🆕 <b>今日新推介</b>\n${tail}`,
      header: false,
    });
  }

  // ── 段落二：持倉表現 ──
  // 前面補一個空行：兩個段落若緊貼，會讀成「今日暫無新推介」下面直接接
  // 一個沒有標題的區塊，看不出換段了。
  if (positionRows.length) {
    const openPnl = positionRows
      .map((r) => (r.pnl ? Number(r.pnl.amountUsd) : 0))
      .filter((v) => isFinite(v))
      .reduce((a, b) => a + b, 0);
    units.push({
      text: `\n📊 <b>持倉表現</b>（${positionRows.length} 檔・合計 <b>${fmtUsd(openPnl, true)}</b>）`,
      header: true,
    });
    for (const r of positionRows) {
      units.push({ text: buildStockBlock(r, esc, { showEntry: true }), header: false });
    }
  }

  // ── 段落三：等待買入 ──
  if (pendingShown.length) {
    const more = pendingHidden > 0 ? `，另有 ${pendingHidden} 檔未列出` : '';
    units.push({
      text: `\n⏳ <b>等待買入</b>（${pendingRows.length} 檔${more}）`,
      header: true,
    });
    for (const r of pendingShown) {
      units.push({ text: buildPendingLine(r, esc), header: false });
    }
  }

  const footLines = [];
  const total = Number(summary.totalPnlUsd);
  const counts = summary.counts || {};
  if (isFinite(total)) {
    footLines.push('');
    footLines.push('━━━━━━━━━━━━');
    footLines.push('<b>累計表現</b>（每筆本金 US$10,000）');
    const bits = [`總損益 <b>${fmtUsd(total, true)}</b>`];
    if (counts.holding) bits.push(`持倉 ${counts.holding}`);
    if (counts.pending) bits.push(`待買入 ${counts.pending}`);
    if (counts.closed) bits.push(`已結案 ${counts.closed}`);
    footLines.push(bits.join('　'));

    const winRate = summary.winRate != null
      ? `${Number(summary.winRate).toFixed(1)}%`
      : '—（尚無結案）';
    const avgHold = summary.avgHoldingDays != null
      ? `${Number(summary.avgHoldingDays).toFixed(1)} 天`
      : '—';
    footLines.push(`勝率 ${winRate}　平均持有 ${avgHold}`);
  }

  // 今天既沒有新推介、也沒有任何持倉、也沒有等待買入（例如全部已止賺/止蝕）：
  // 訊息只剩頁尾的統計數字，讀起來像「壞掉了」。
  // 明講「手上沒有未結案的部位」才是完整的句子。
  if (!todayRows.length && !positionRows.length && !pendingShown.length) {
    footLines.push('');
    footLines.push('目前沒有未結案的推介，空手等待下一次機會。');
  }

  footLines.push('');
  footLines.push(
    `<i>${esc(new Date(o.now || Date.now()).toLocaleString('zh-TW', { timeZone: 'Asia/Hong_Kong' }))}</i>`,
  );

  return chunk(headLines, footLines, units);
}

/**
 * @param {object} deps
 *   tracker    lib/picks-tracker 實例
 *   telegram   lib/telegram（有 sendText / escapeHtml）
 * @param {object} [opts]
 *   stateFile  發送鎖的落地位置
 *   nowFn      時間來源（測試注入）
 */
function createNotifier(deps, opts = {}) {
  const tracker = deps.tracker;
  const telegram = deps.telegram;
  if (!tracker) throw new Error('createNotifier 需要 tracker');
  if (!telegram) throw new Error('createNotifier 需要 telegram');

  const stateFile = opts.stateFile === undefined ? STATE_FILE : opts.stateFile;
  const nowFn = opts.nowFn || (() => Date.now());
  const esc = telegram.escapeHtml || ((s) => String(s == null ? '' : s));

  /* ---- K 線圖設定 ----
     maxCharts 預設 5：持倉 + 今日新推介的數量上限。
       為什麼要上限：圖是一張一則訊息，十張圖就是十則通知。
       在 Telegram 上一次跳十則，使用者只會覺得被騷擾，
       反而不會去看最重要的那兩檔。
     chartBars 60：約三個月的交易日。
       太短看不出趨勢，太長則單根 K 線只剩 1px 失去意義。
     chartRange 6mo：抓 6 個月再取最近 60 根，
       留緩衝是為了避開假日與停牌造成的根數不足。 */
  const maxCharts = opts.maxCharts === undefined ? 5 : Number(opts.maxCharts);
  const chartBars = opts.chartBars || 60;
  const chartRange = opts.chartRange || '6mo';

  // 等待買入最多逐檔列幾檔（其餘只給筆數）
  const maxPending = opts.maxPending === undefined ? 12 : Number(opts.maxPending);

  function isEnabled() {
    const v = String(process.env.TRACKER_TELEGRAM || '1').toLowerCase();
    if (v === '0' || v === 'false' || v === 'off') return false;
    return true;
  }

  function state() {
    return loadState(stateFile);
  }

  /** 該「發送日」是否已推過（key 是發送日，不是推介日） */
  function alreadySent(dateKey) {
    if (!dateKey) return false;
    return Boolean(state().sent && state().sent[dateKey]);
  }

  /* ================================================================
     觀測層：這次嘗試、這次跳過、上次落盤結果
     ================================================================

     為什麼除了寫檔，還要留一份「進程內記憶」：
       若病因是「送了但狀態寫不回」（T0 的分支 B），那麼任何寫進檔案的
       東西都會跟著消失——包含 lastAttempt。屆時檔案外觀與「從來沒嘗試
       過」完全一樣，問題依舊隱形。
       留下記憶體副本後，`/api/tracker/status` 就能同時說：
         「我剛剛真的試過（runtime.lastAttempt 有值）」
         「但寫不進磁碟（persistence.ok = false）」
       這兩句合起來就是分支 B 的鐵證，不需要再猜。 */
  const runtime = { lastAttempt: null, persist: null };

  function stamp() {
    return new Date(nowFn()).toISOString();
  }

  /** 讀 → 改 → 寫一次，並把「這次寫入成不成功、失敗原因」記進 runtime。 */
  function persistState(mutate) {
    const st = state();
    mutate(st);
    const r = saveStateDetailed(stateFile, st);
    runtime.persist = { ok: r.ok, at: stamp(), file: stateFile, error: r.ok ? null : r.error };
    return runtime.persist;
  }

  /**
   * 記一次「真的嘗試發送」。
   * @param {object} attempt buildAttempt() 的產物
   * @param {function} [extra] 額外要一起寫入的變更（例如標記已推）
   */
  function recordAttempt(attempt, extra) {
    runtime.lastAttempt = attempt;
    return persistState((st) => {
      st.lastAttempt = attempt;
      if (attempt.ok) {
        st.failStreak = 0;
        /* 成功時不刪 lastError，只標記「什麼時候好的」。
           刪掉的話，「這次壞了多久」這個答案也一起消失了——
           而下次要判斷「是不是又在同一處壞掉」正是靠這個長度。 */
        if (st.lastError) {
          st.lastError.resolvedAt = attempt.at;
          st.lastError.failStreakAtResolve = Number(st.failStreak) || Number(st.lastError.failStreak) || null;
        }
      } else {
        st.failStreak = (Number(st.failStreak) || 0) + 1;
        st.lastError = {
          at: attempt.at,
          kind: attempt.kind,
          httpStatus: attempt.httpStatus,
          errorCode: attempt.errorCode,
          retryAfter: attempt.retryAfter,
          networkError: attempt.networkError,
          summary: attempt.summary,
          failStreak: st.failStreak,
        };
      }
      if (typeof extra === 'function') extra(st);
    });
  }

  /**
   * 記一次「有跑但沒發」。
   *
   * 為什麼要獨立於 lastAttempt：排程每 30 分鐘跑一次，大多數時候
   * 都是「今天已經推過」而正常跳過。若把跳過也寫進 lastAttempt，
   * 畫面上的「上次嘗試」會一直是剛剛，反而掩蓋真正的故障。
   */
  function recordSkip(reason, dateKey) {
    return persistState((st) => {
      st.lastSkip = { at: stamp(), reason: redact(reason), dateKey: dateKey || null };
    });
  }

  /**
   * 把帳本拆成「今日新推介 / 持倉 / 等待買入」三組，並組出訊息。
   * 純函式（不送、不寫檔），供 push 與 preview 共用。
   */
  function assemble(dateKeyArg) {
    const all = tracker.records || [];
    const dateKey = dateKeyArg || hkDateKey(nowFn());

    const todayRows = all
      .filter((r) => r.pickDate === dateKey)
      .sort((a, b) => (Number(b.score) || 0) - (Number(a.score) || 0));

    // 持倉：未結案、狀態為 holding、且不是今日才建立的名單。
    // 排除今日是為了避免與「今日新推介」重複列同一檔。
    const positionRows = all
      .filter((r) => !r.settled && r.status === 'holding' && r.pickDate !== dateKey)
      .sort((a, b) => {
        const pa = a.pnl ? Number(a.pnl.amountUsd) : 0;
        const pb = b.pnl ? Number(b.pnl.amountUsd) : 0;
        return pb - pa;   // 賺最多的排前面
      });

    // 等待買入：所有還沒成交的（含今日新推介裡仍是 pending 的）。
    // buildDigest 內部會排除已經在「今日新推介」段落出現過的，避免重複。
    const pendingRows = all.filter((r) => !r.settled && r.status === 'pending');

    const msgs = buildDigest({
      todayRows,
      positionRows,
      pendingRows,
      maxPending,
      summary: typeof tracker.summary === 'function' ? tracker.summary() : {},
      todayKey: dateKey,
      now: nowFn(),
    }, esc);

    return { dateKey, msgs, todayRows, positionRows, pendingRows };
  }

  /**
   * 決定要為哪些股票畫 K 線圖。
   *
   * 只畫「持倉」與「今日新推介」（使用者選定的範圍）：
   *   · 等待買入的可能十幾檔，全畫會變成連續十幾張圖，變成騷擾；
   *   · 持倉與新推介才是真的需要「看技術面決定要不要動作」的對象。
   *
   * 去重：同一檔可能既是今日新推介又是持倉（今天剛成交），
   * 只畫一次，否則會連發兩張一樣的圖。
   */
  function chartTargets(built) {
    const seen = new Set();
    const out = [];
    const add = (r, tag) => {
      if (!r || !r.symbol || seen.has(r.symbol)) return;
      seen.add(r.symbol);
      out.push({ record: r, tag });
    };
    // 持倉優先（真的要盯的）
    for (const r of built.positionRows) add(r, '持倉');
    for (const r of built.todayRows) {
      // 持倉的股票已經畫過，這裡標籤用「新推介」
      add(r, r.status === 'holding' ? '持倉' : '新推介');
    }
    return out.slice(0, Math.max(0, maxCharts));
  }

  /**
   * 為單一股票產生 K 線 PNG。
   *
   * 失敗一律回 null 並記錄原因——畫圖失敗不該讓整則推送失敗，
   * 文字訊息本身仍然有價值。
   */
  async function chartFor(record) {
    if (!deps.datasource || typeof deps.datasource.chart !== 'function') {
      return { ok: false, error: '未注入 datasource' };
    }
    try {
      const r = await deps.datasource.chart(record.symbol, chartRange, '1d');
      const candles = (r && r.candles) || [];
      if (!candles.length) return { ok: false, error: '查無行情資料' };

      const png = renderCandleChart({
        symbol: record.symbol,
        candles,
        bars: chartBars,
        pick: {
          buyLow: record.buyLow,
          buyHigh: record.buyHigh,
          targetPrice: record.targetPrice,
          stopPrice: record.stopPrice,
          costPrice: record.entry ? record.entry.price : null,
        },
        /* 事件標記：把「什麼時候推介、什麼時候進場、什麼時候出場」
           畫在時間軸上。使用者要能一眼看出「推薦之後實際走了多久、
           在哪一天觸發」，光有水平價位線看不出時間。
           日期為空的事件會被 normalizeEvents 自動略過。 */
        events: [
          { type: 'pick', date: record.pickDate },
          record.entry && record.entry.date
            ? { type: 'entry', date: record.entry.date, price: record.entry.price }
            : null,
          record.exit && record.exit.date
            ? { type: 'exit', date: record.exit.date, price: record.exit.price }
            : null,
        ].filter(Boolean),
      });

      // 圖說只放關鍵價位，避免與文字訊息重複太多
      const cur = curSign(record.currency);
      const zone = record.buyLow === record.buyHigh
        ? `${cur}${fmtPrice(record.buyLow)}`
        : `${cur}${fmtPrice(record.buyLow)} ~ ${fmtPrice(record.buyHigh)}`;
      const capLines = [
        `<b>${esc(record.name || record.symbol)}</b>（${esc(record.symbol)}）`,
        `買區 ${zone}　止賺 ${cur}${fmtPrice(record.targetPrice)}　止蝕 ${cur}${fmtPrice(record.stopPrice)}`,
      ];
      /* 圖例：圖上只有 P／B／X 三個字母，不解釋沒人看得懂。
         只在真的有該事件時才列，避免出現「X（出場）」卻其實還沒出場。
         caption 上限 1024 字，這一行約 30 字，遠低於上限。 */
      const legend = [];
      legend.push(`P 推介 ${record.pickDate || '—'}`);
      if (record.entry && record.entry.date) legend.push(`B 進場 ${record.entry.date}`);
      if (record.exit && record.exit.date) {
        legend.push(`X ${record.status === 'target_hit' ? '止賺' : '止蝕'} ${record.exit.date}`);
      }
      if (legend.length > 1) capLines.push(`<i>${esc(legend.join('　'))}</i>`);
      return { ok: true, png, caption: capLines.join('\n'), bars: candles.length };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  /**
   * 推送今日摘要（文字 + 選配 K 線圖）。
   *
   * @param {object} o { force?, charts? }
   *   charts  是否附 K 線圖；預設「有注入 datasource 就發」
   * @returns {Promise<object>} 結果，永不拋錯
   */
  async function push({ force = false, charts } = {}) {
    const startedAt = nowFn();

    /* 三個「還沒開始送」的出口也要留痕。
       否則畫面會顯示「上次嘗試 = 7 天前」，而真相可能是「每天都在跑、
       只是每天都跳過」——這兩件事的修法完全不同：前者要修發送、
       後者要修判斷條件。跳過寫進 lastSkip，不寫進 lastAttempt，
       才不會用「剛剛跳過」掩蓋「很久沒真的送出」。 */
    if (!isEnabled()) {
      const reason = 'TRACKER_TELEGRAM 已關閉';
      recordSkip(reason);
      return { ok: false, skipped: true, reason, persistence: runtime.persist };
    }

    const all = tracker.records || [];
    if (!all.length) {
      const reason = '帳本尚無任何推介記錄';
      recordSkip(reason);
      return { ok: false, skipped: true, reason, persistence: runtime.persist };
    }

    // 需要 summary 才能組訊息；若 tracker 沒這個方法就當作壞掉，明確回報
    if (typeof tracker.summary !== 'function') {
      const reason = 'tracker 缺少 summary()，無法組訊息';
      recordSkip(reason);
      return { ok: false, skipped: true, reason, persistence: runtime.persist };
    }

    /* 組訊息本身也會失敗（帳本欄位壞掉、模板例外）。
       原本這裡沒有防護，而 JSDoc 明寫「永不拋錯」——兩者矛盾：
       assemble() 一拋，整個 push 就跟著拋，於是「壞在組訊息」
       這件事在狀態檔裡完全沒有痕跡。現在收斂成一次可記錄的失敗。 */
    let built;
    try {
      built = assemble();
    } catch (e) {
      const attempt = buildAttempt({
        at: new Date(startedAt).toISOString(),
        kind: 'assemble_failed',
        ok: false,
        durationMs: nowFn() - startedAt,
        summary: e && e.message ? e.message : String(e),
      });
      const persistence = recordAttempt(attempt);
      return {
        ok: false,
        skipped: false,
        kind: 'assemble_failed',
        error: attempt.summary,
        attempt,
        persistence,
      };
    }
    const { dateKey, msgs, todayRows, positionRows } = built;

    // ① 今天推過了嗎
    if (!force && alreadySent(dateKey)) {
      const reason = `${dateKey} 已推送過`;
      recordSkip(reason, dateKey);
      return { ok: true, skipped: true, reason, dateKey, persistence: runtime.persist };
    }

    const results = [];
    for (const text of msgs) {
      // 逐則送；任何一則失敗都記錄下來，但不讓整個流程爆掉
      // eslint-disable-next-line no-await-in-loop
      const r = await telegram.sendText(text);
      results.push({
        ok: r.ok,
        mode: r.mode,
        error: r.error || null,
        chars: text.length,
        /* 把「數字」留下來：能不能自動判斷要重試、要換 chat、
           還是要重新綁 bot，靠的是這三個值而不是那句英文。 */
        httpStatus: Number.isFinite(r.httpStatus) ? r.httpStatus : null,
        errorCode: Number.isFinite(r.errorCode) ? r.errorCode : null,
        retryAfter: Number.isFinite(r.retryAfter) ? r.retryAfter : null,
        networkError: r.networkError || null,
      });
      if (!r.ok) break;   // 第一則就失敗就沒必要繼續發續則
    }

    const textOk = results.length > 0 && results.every((r) => r.ok);

    /* ---- ② K 線圖 ----
       順序刻意放在文字之後：
         · 文字是主體（價位、損益），圖是輔助；
         · 若文字就失敗（例如憑證錯），再發圖只是多十次失敗請求。
       圖失敗**不影響**整體 ok——文字已經送達，資訊價值仍在。
       但會在結果裡明確列出哪些股票畫圖失敗，不靜默吞掉。 */
    const sendCharts = charts === undefined
      ? Boolean(deps.datasource && typeof telegram.sendPhoto === 'function')
      : Boolean(charts);

    const chartResults = [];
    if (textOk && sendCharts) {
      const targets = chartTargets(built);
      for (const t of targets) {
        // eslint-disable-next-line no-await-in-loop
        const c = await chartFor(t.record);
        if (!c.ok) {
          chartResults.push({ symbol: t.record.symbol, ok: false, error: c.error });
          continue;   // 單檔失敗就跳過，不中斷其他檔
        }
        // eslint-disable-next-line no-await-in-loop
        const sent = await telegram.sendPhoto(c.png, c.caption);
        chartResults.push({
          symbol: t.record.symbol,
          ok: sent.ok,
          bytes: c.png.length,
          bars: c.bars,
          error: sent.ok ? null : (sent.error || null),
        });
      }
    }

    // 文字全成功就算成功；圖的失敗另外回報，不讓它把整天標成失敗，
    // 否則隔天會因為「昨天沒推成功」而重推文字，使用者會收到重複訊息。
    const allOk = textOk;

    /* ---- ③ 記帳：無論成敗都寫 ----
       這一段是本次修復的核心。原本只有成功才寫檔，於是
       「每天跑、每天失敗」在狀態檔裡等於「什麼都沒發生」。
       現在失敗也寫，而且連 Telegram 的 httpStatus / errorCode 一起寫。 */
    const failed = results.find((r) => !r.ok) || {};
    const attempt = buildAttempt({
      at: new Date(startedAt).toISOString(),
      kind: allOk ? 'sent' : (results.length ? 'send_failed' : 'no_messages'),
      ok: allOk,
      dateKey,
      mode: results[0] ? results[0].mode : null,
      messages: results.length,
      chars: results.reduce((n, r) => n + (r.chars || 0), 0),
      durationMs: nowFn() - startedAt,
      httpStatus: failed.httpStatus,
      errorCode: failed.errorCode,
      retryAfter: failed.retryAfter,
      networkError: failed.networkError,
      summary: allOk ? `已送出 ${results.length} 則` : (failed.error || '沒有任何訊息可送'),
    });

    const persistence = recordAttempt(attempt, (st) => {
      // 只有成功才標記已推，否則下次還會重試（避免「以為推了其實沒推」）
      if (!allOk) return;
      st.sent = st.sent || {};
      st.sent[dateKey] = {
        at: attempt.at,
        messages: results.length,
        charts: chartResults.filter((c) => c.ok).length,
      };
      // 只保留最近 60 天，避免狀態檔無限長大
      const keys = Object.keys(st.sent).sort();
      if (keys.length > 60) {
        const drop = keys.slice(0, keys.length - 60);
        for (const k of drop) delete st.sent[k];
      }
    });

    return {
      ok: allOk,
      skipped: false,
      dateKey,
      newPicks: todayRows.map((r) => r.symbol),
      positions: positionRows.map((r) => r.symbol),
      messages: results,
      charts: chartResults,
      chartsOk: chartResults.filter((c) => c.ok).length,
      mode: results[0] ? results[0].mode : null,
      error: allOk ? null : (failed.error || null),
      attempt,
      /* 把「這次有沒有真的記住」回給呼叫端。
         以前這個資訊被丟掉，於是 `push` 說成功、帳卻沒寫，
         而呼叫端完全無法察覺。 */
      persistence,
    };
  }

  /** 只組訊息、不送出。供 /api/tracker/status?notifyPreview=1 人工檢查用。 */
  function preview(dateKeyArg) {
    const built = assemble(dateKeyArg);
    const targets = chartTargets(built);
    return {
      dateKey: built.dateKey,
      chars: built.msgs.map((m) => m.length),
      newPicks: built.todayRows.map((r) => r.symbol),
      positions: built.positionRows.map((r) => r.symbol),
      pending: built.pendingRows.map((r) => r.symbol),
      // 哪些股票會畫 K 線圖（讓使用者事先知道會收到幾張圖）
      chartTargets: targets.map((t) => ({ symbol: t.record.symbol, tag: t.tag })),
      messages: built.msgs,
    };
  }

  function status() {
    const st = state();
    const dates = Object.keys(st.sent || {}).sort().reverse();
    const today = hkDateKey(nowFn());
    return {
      enabled: isEnabled(),
      configured: telegram.isConfigured ? telegram.isConfigured() : false,
      stateFile,
      today,
      sentToday: Boolean(st.sent && st.sent[today]),
      sentDates: dates.slice(0, 10),
      lastSent: dates[0] ? { date: dates[0], ...(st.sent[dates[0]] || {}) } : null,
      charts: {
        enabled: Boolean(deps.datasource && typeof telegram.sendPhoto === 'function'),
        maxCharts,
        bars: chartBars,
      },

      /* ---- 觀測欄位（本次新增）----
         全部只讀：/api/tracker/status 不會因為這些欄位而多跑任何東西。 */
      lastAttempt: st.lastAttempt || runtime.lastAttempt || null,
      lastError: st.lastError || null,
      lastSkip: st.lastSkip || null,
      failStreak: Number(st.failStreak) || 0,
      /* persistence 是「這次寫檔成不成功」。
         它為 false 且 lastAttempt 停在舊值，就是分支 B 的鐵證。 */
      persistence: runtime.persist,
      /* diagnosis 把上面這些欄位翻成一句結論。
         為什麼要在後端算而不是留給人看：這正是 T0 卡住的地方——
         六個欄位擺在那裡，看的人仍得自己想「所以是 A 還是 B」。
         現在直接給代碼與下一步。 */
      diagnosis: diagnoseNotify(st, runtime),
    };
  }

  return { push, status, preview, alreadySent, assemble, chartFor, chartTargets };
}

module.exports = {
  createNotifier,
  buildDigest,
  buildStockBlock,
  buildPendingLine,
  hkDateKey,
  fmtHolding,
  STATUS_EMOJI,
  MAX_LEN,
  STATE_FILE,
  /* 觀測層的純函式也匯出，讓單元測試能直接驗「脫敏」與「判別」，
     不必偽造整個帳本或真的打 Telegram。 */
  redact,
  buildAttempt,
  diagnoseNotify,
  saveStateDetailed,
};
