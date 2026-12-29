'use strict';

/**
 * 觀察清單 — 使用者自己挑的「先盯著、還沒買」的股票
 * ==================================================
 *
 * 與推介帳本的差別（為什麼要分成兩個檔案，而不是在帳本裡加一個 flag）：
 *   · 帳本記錄的是**系統的決策**：什麼時候推薦、什麼價位、後來賺賠多少。
 *     它有本金、有損益、有結算狀態，一筆都不能亂動。
 *   · 觀察清單記錄的是**使用者的意向**：我想盯著這檔。
 *     它沒有價格、沒有損益，隨時可加可刪，也不需要歷史。
 *   把兩者混在同一份檔案，會讓「使用者亂點幾下」變成「帳本有異動」，
 *   而帳本是以後要拿來算勝率與報酬的——它必須只被可信的流程改寫。
 *
 * 為什麼獨立成 data/watchlist.json：
 *   同一個 data/ 目錄已在 Render 掛了持久磁碟，跟著帳本一起活過重新部署。
 *   路徑刻意與帳本同層，這樣「持久化」的保證是同一套，不必再證明一次。
 *
 * 併發：本服務是多使用者存取同一個進程，Node 單執行緒下
 *   同步的 read-modify-write 不會交錯；但仍用「先寫 tmp 再 rename」
 *   的原子寫入，避免進程在寫到一半被 Render 重啟而留下半個 JSON。
 */

const fs = require('fs');
const path = require('path');

const SCHEMA_VERSION = 2;

/**
 * 舊版本的資料檔要能讀進來 —— 這是這一版最重要的一條約束。
 *
 * v1 只有 { items: [...] }，每筆是扁平的股票記錄。v2 多了「組別」：
 *   · groups: [{ id, name, sortOrder, createdAt }]
 *   · items[].groupId: 所屬組別 id，null = 未分組
 *
 * 為什麼不能直接升版本號就丟錯：
 *   原本的程式碼在版本不符時是 `throw`（見 load()），那是**刻意的**
 *   ——讀不懂的格式硬讀會寫壞資料。但升級不能走那條路：使用者
 *   data/watchlist.json 裡是**真實的觀察清單**，直接拋錯等於整個功能
 *   開不起來，而使用者只會看到「觀察清單載入失敗」。
 *
 * 所以 v1 → v2 走自動遷移：items 原樣保留、groupId 全部補 null
 * （= 未分組），groups 補空陣列。使用者的清單一筆都不會少，
 * 只是多了一個「可選的分組能力」。
 *
 * 反過來，**未來**若出現比程式新的版本（例如降版部署），仍然要拋錯。
 * 「舊→新自動升級」與「新→舊拒絕執行」是兩件事，不能一起放寬。
 */
const MIGRATABLE_FROM = [1];

/**
 * 遷移：把任意支援的舊版原始物件升到當前結構。
 * 純函式（不改參數），方便單測直接餵各種畸形輸入。
 *
 * @param {object} raw 檔案讀進來的原始 JSON
 * @returns {{state: object, from: number, migrated: boolean}}
 */
function migrate(raw) {
  const from = raw && raw.schemaVersion != null ? Number(raw.schemaVersion) : SCHEMA_VERSION;
  const items = Array.isArray(raw && raw.items) ? raw.items : [];

  /* v1 → v2：items 原樣帶過，只是每筆補上 groupId: null。
     刻意不動 symbol / addedAt 等既有欄位——淨化交給 load() 的
     逐筆 map，這裡只負責「結構形狀」，兩個階段職責分開才好測。 */
  const upgraded = items.map((x) => {
    if (!x || typeof x !== 'object') return x;
    const out = Object.assign({}, x);
    if (!Object.prototype.hasOwnProperty.call(out, 'groupId')) out.groupId = null;
    return out;
  });

  return {
    state: {
      schemaVersion: SCHEMA_VERSION,
      createdAt: raw && raw.createdAt ? raw.createdAt : new Date().toISOString(),
      updatedAt: (raw && raw.updatedAt) || null,
      // 組別清單。v1 沒有這個欄位 → 給空陣列（= 全部未分組）
      groups: Array.isArray(raw && raw.groups) ? raw.groups : [],
      items: upgraded,
    },
    from,
    migrated: from !== SCHEMA_VERSION,
  };
}

/* 組別 id 的遞增序號。
   為什麼需要它：時間戳的毫秒解析度擋不住「同一次操作裡建兩個組別」，
   而 id 一旦撞在一起，症狀不是報錯，是資料安靜地錯掉（見下）。 */
let groupSeq = 0;

/** 字串 → 36 進位短雜湊（djb2）。給「名字裡沒有 ASCII 英數」的情況用。 */
function hash36(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i += 1) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

/**
 * 組別 id：不需要 UUID 的強度，只要在同一份清單內**絕不重複**且穩定。
 *
 * ⚠ 這裡修過一次真實缺陷，值得留下原因：
 *   原本是 `'g' + seed.replace(/[^a-zA-Z0-9]/g,'').slice(0,24) + 毫秒後綴`。
 *   但組別名稱幾乎都是中文——`「AI 晶片」`與`「AI 代工」`剝掉非英數後
 *   **都是 `AI`**，而同一毫秒內建立時後綴也一樣，於是兩個不同名字的
 *   組別拿到**同一個 id**。後果有兩層，都不報錯：
 *     ① 寫檔後重載，`sanitizeGroups` 依 id 去重 → 第二個組別直接消失；
 *     ② 在消失之前，`grouped()` 用 id 過濾，同一檔股票會同時出現在
 *        兩個組別的區塊裡（看起來像「分組跑掉了」）。
 *   兩者都正好命中「歸屬關係需正確儲存並正確顯示」這條驗收條件。
 *
 * 所以改成三重保險：
 *   ① 名字剝完不足 3 個字元時，改用整串名稱的雜湊（中文也有指紋）——
 *      **這一條只為可追溯性**（id 看得出來自哪個名字，查 log 時認得出來），
 *      不是唯一性的來源。移除它不會產生撞號，變異測試已確認這點；
 *   ② 模組級遞增序號，同毫秒連建多個也必然不同 —— 這是唯一性的主要來源；
 *   ③ 呼叫端傳入 isTaken，撞到既有 id 就換一個（防手改檔案留下的巧合）。
 *
 * @param {string|number} seed
 * @param {function} [isTaken] 回傳 true 表示這個 id 已被佔用
 */
function makeGroupId(seed, isTaken) {
  const raw = String(seed == null ? '' : seed);
  let base = raw.replace(/[^a-zA-Z0-9]/g, '');
  // 中文名剝光後 base 會是空字串（或只有「AI」這種殘骸）→ 用雜湊補足指紋
  if (base.length < 3) base = `h${hash36(raw)}`;
  base = base.slice(0, 20);
  const taken = typeof isTaken === 'function' ? isTaken : () => false;
  for (let i = 0; i < 200; i += 1) {
    groupSeq += 1;
    const cand = `g${base}${groupSeq.toString(36)}${Date.now().toString(36).slice(-3)}`;
    if (!taken(cand)) return cand;
  }
  // 理論上到不了這裡；真到了也不能回一個可能重複的 id
  return `g${base}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}


/** 預設路徑與帳本同層（data/tracker 的上一層），一起活在同一顆持久磁碟上 */
function resolveFile() {
  const fromEnv = String(process.env.WATCHLIST_FILE || '').trim();
  if (fromEnv) return fromEnv;
  return path.join(__dirname, '..', 'data', 'watchlist.json');
}

/** 代碼正規化：大小寫與空白不一致會導致「同一檔被加兩次」 */
function normSymbol(sym) {
  return String(sym == null ? '' : sym).trim().toUpperCase();
}

/**
 * 代碼格式檢查。
 * 不做到「完全符合交易所規則」——那需要維護一整套代碼表，且會擋掉
 * 未來新增的市場。只擋明顯不是代碼的東西（空白、超長、特殊字元），
 * 避免使用者把一整段文字貼進來後變成永遠對不上的記錄。
 *
 * 為什麼允許開頭的 `^`：那是 Yahoo 對指數的寫法（^HSI 恒生、^GSPC 標普）。
 * 第一版把 ^ 只放在「後續字元」裡，結果恆指加不進觀察清單——
 * 而指數正是使用者最想盯著看的東西之一。
 */
function isValidSymbol(sym) {
  if (!sym) return false;
  if (sym.length > 16) return false;
  return /^\^?[A-Z0-9][A-Z0-9.\-^=_]*$/.test(sym);
}

function posNum(v) {
  const n = num(v);
  return n !== null && n > 0 ? n : null;
}

/** 持倉紀錄淨化（可選）：至少有股數或成本價才保留 */
function sanitizePosition(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const shares = posNum(raw.shares);
  const avgCost = posNum(raw.avgCost);
  const stopLoss = posNum(raw.stopLoss);
  const targetPrice = posNum(raw.targetPrice);
  if (shares === null && avgCost === null && stopLoss === null && targetPrice === null) return null;
  return { shares, avgCost, stopLoss, targetPrice };
}

/** 到價提醒設定淨化（可選）：至少設一條價位門檻才保留 */
function sanitizeAlert(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const buyBelow = posNum(raw.buyBelow);
  const stopBelow = posNum(raw.stopBelow);
  const takeAbove = posNum(raw.takeAbove);
  if (buyBelow === null && stopBelow === null && takeAbove === null) return null;
  const lt = raw.lastTriggeredAt && typeof raw.lastTriggeredAt === 'object'
    ? {
      buyBelow: raw.lastTriggeredAt.buyBelow ? String(raw.lastTriggeredAt.buyBelow) : null,
      stopBelow: raw.lastTriggeredAt.stopBelow ? String(raw.lastTriggeredAt.stopBelow) : null,
      takeAbove: raw.lastTriggeredAt.takeAbove ? String(raw.lastTriggeredAt.takeAbove) : null,
    }
    : { buyBelow: null, stopBelow: null, takeAbove: null };
  return {
    buyBelow,
    stopBelow,
    takeAbove,
    enabled: raw.enabled !== false,
    lastTriggeredAt: lt,
  };
}

const ALERT_RULES = [
  { key: 'buyBelow', op: 'lte', label: '觸及低吸目標價' },
  { key: 'stopBelow', op: 'lte', label: '跌破停損警戒價' },
  { key: 'takeAbove', op: 'gte', label: '觸及停利目標價' },
];

/**
 * 純函式：比對觀察清單到價提醒與最新報價（內建 24 小時冷卻去重）。
 * @param {Array} items watchlist items
 * @param {Object} quotesMap { [SYMBOL]: { price: number, currency?: string } | number }
 * @param {Object} [opts] { nowMs, cooldownMs, ignoreCooldown }
 */
function evaluateAlerts(items, quotesMap, opts = {}) {
  const nowMs = opts.nowMs || Date.now();
  const cooldownMs = Number.isFinite(opts.cooldownMs) ? opts.cooldownMs : 24 * 3600 * 1000;
  const ignoreCooldown = opts.ignoreCooldown === true;
  const triggered = [];
  let checked = 0;

  for (const it of items || []) {
    if (!it || !it.alert || it.alert.enabled === false) continue;
    const sym = normSymbol(it.symbol);
    const q = quotesMap && quotesMap[sym];
    const price = typeof q === 'number' ? num(q) : num(q && q.price);
    if (price === null || price <= 0) continue;
    checked++;

    const lt = (it.alert.lastTriggeredAt && typeof it.alert.lastTriggeredAt === 'object')
      ? it.alert.lastTriggeredAt : {};

    for (const rule of ALERT_RULES) {
      const th = posNum(it.alert[rule.key]);
      if (th === null) continue;
      const hit = rule.op === 'lte' ? price <= th : price >= th;
      if (!hit) continue;

      if (!ignoreCooldown && lt[rule.key]) {
        const lastMs = Date.parse(lt[rule.key]);
        if (Number.isFinite(lastMs) && (nowMs - lastMs) < cooldownMs) continue;
      }
      triggered.push({
        symbol: sym,
        name: it.name || sym,
        kind: rule.key,
        label: rule.label,
        price,
        threshold: th,
        currency: (q && q.currency) || it.currency || '',
      });
    }
  }
  return { checked, triggered };
}

function num(v) {
  const n = typeof v === 'number' ? v : parseFloat(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * @param {object} [opts]
 * @param {string} [opts.filePath] 檔案路徑；null = 只在記憶體（測試用）
 * @param {function} [opts.now]    時鐘注入
 */
function create(opts = {}) {
  /* ---- 參數名打錯要立刻爆 ----
     與 picks-tracker 同一個理由：`create({ file: tmp })` 會被忽略並退回
     真實檔案，於是測試跑一跑就把使用者的觀察清單覆蓋掉。
     這種「打錯字 → 指向正式資料」的路徑不會拋錯，最難查。 */
  const typoKeys = ['file', 'path', 'watchlist', 'watchlistFile', 'filepath'];
  for (const k of typoKeys) {
    if (Object.prototype.hasOwnProperty.call(opts, k)) {
      throw new Error(
        `create() 的路徑參數是 opts.filePath，不是 opts.${k}。`
        + `（收到 ${k}=${JSON.stringify(opts[k])}）`
        + ' 若默默忽略，會退回預設檔案並可能覆蓋使用者的觀察清單。'
      );
    }
  }

  const filePath = opts.filePath === undefined ? resolveFile() : opts.filePath;
  const nowFn = typeof opts.now === 'function' ? opts.now : () => new Date();

  const state = {
    schemaVersion: SCHEMA_VERSION,
    createdAt: new Date().toISOString(),
    updatedAt: null,
    /* 組別清單。空陣列 = 全部未分組，也就是 v1 的行為。
       刻意用「組別存在 items 之外」而不是「item 上存組名」：
       組名是可以重複編輯的，若存在每一筆 item 上，改一次名要改 N 筆，
       而且中途失敗就會出現「同一組有兩個名字」。 */
    groups: [],
    items: [],
  };

  /** 最近一次載入遇到的問題（損壞檔案），供上層回報而非靜默 */
  let recovered = null;
  let saveCount = 0;
  /** 載入時從哪一版遷移上來的（null = 本來就是當前版本），供 stats 揭露 */
  let migratedFrom = null;

  /**
   * 組別淨化。
   *
   * 三個必須擋的情況，都不會拋錯，只會安靜地讓介面壞掉：
   *   ① id 重複 → 兩組的項目會被渲染成同一組
   *   ② name 空白 → 介面上是一個點不出名字的標題，使用者不知道那是什麼
   *   ③ 壞列讓整份讀不進來 → 使用者以為清單被吃掉
   * 所以逐筆過濾，壞的丟掉，好的留著。
   */
  function sanitizeGroups(raw) {
    if (!Array.isArray(raw)) return [];
    const seen = Object.create(null);
    const out = [];
    for (const g of raw) {
      if (!g || typeof g !== 'object') continue;
      const id = String(g.id || '').trim();
      if (!id || seen[id]) continue;
      const name = String(g.name || '').trim().slice(0, 40);
      if (!name) continue;
      seen[id] = true;
      out.push({
        id,
        name,
        sortOrder: Number.isFinite(Number(g.sortOrder)) ? Number(g.sortOrder) : out.length,
        createdAt: g.createdAt ? String(g.createdAt) : null,
      });
    }
    // 排序要穩定：否則每次重載組別順序都變，使用者會找不到
    out.sort((a, b) => (a.sortOrder - b.sortOrder) || a.name.localeCompare(b.name));
    return out;
  }

  /**
   * 項目淨化。
   *
   * groupId 的處理是這一版最容易出錯的地方：
   *   若 item.groupId 指向一個**不存在的組別**（使用者手改檔案、或組別被
   *   刪掉但項目沒跟著更新），不能就這樣留著——那個項目會在所有組別裡
   *   都找不到，於是**從畫面上消失**。資料還在檔案裡，但使用者看不到，
   *   這比直接刪掉更糟。
   *   所以指向不存在的組別時一律降級為 null（未分組），至少看得見。
   */
  function sanitizeItems(raw, groups) {
    const gs = groups || state.groups;
    const validIds = Object.create(null);
    for (const g of gs) validIds[g.id] = true;
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((x) => x && isValidSymbol(normSymbol(x.symbol)))
      .map((x) => {
        const gid = x.groupId ? String(x.groupId) : null;
        return {
          symbol: normSymbol(x.symbol),
          name: String(x.name || '').trim().slice(0, 80) || null,
          market: x.market ? String(x.market).slice(0, 8) : null,
          currency: x.currency ? String(x.currency).slice(0, 8) : null,
          addedAt: x.addedAt ? String(x.addedAt) : null,
          // 來源：從哪一筆推介加進來的（可能為 null，例如日後手動輸入）
          fromPick: x.fromPick ? String(x.fromPick).slice(0, 80) : null,
          note: x.note ? String(x.note).slice(0, 200) : null,
          // 指向不存在的組別 → 回到未分組（寧可看得見，也不要憑空消失）
          groupId: gid && validIds[gid] ? gid : null,
          // 個人持倉與到價提醒（皆為可選，維持 v2 相容）
          position: sanitizePosition(x.position),
          alert: sanitizeAlert(x.alert),
        };
      });
  }

  function load() {
    if (!filePath || !fs.existsSync(filePath)) return { loaded: false };
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (e) {
      // 損壞不清空：觀察清單雖然是使用者的意向、比帳本好重建，
      // 但「默默清空」會讓使用者以為系統吃掉了他的清單。
      const bak = `${filePath}.corrupt-${Date.now()}`;
      try { fs.renameSync(filePath, bak); } catch { /* 備份失敗不阻擋啟動 */ }
      recovered = { reason: e.message, backup: bak };
      return { loaded: false, corrupt: true };
    }
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.items)) {
      const bak = `${filePath}.corrupt-${Date.now()}`;
      try { fs.renameSync(filePath, bak); } catch { /* 同上 */ }
      recovered = { reason: '檔案結構不是預期的 { items: [...] }', backup: bak };
      return { loaded: false, corrupt: true };
    }
    if (raw.schemaVersion != null && raw.schemaVersion !== SCHEMA_VERSION) {
      /* 舊版 → 自動遷移；新版 → 拒絕執行。
         兩者的分界是「這支程式讀不讀得懂」。
         讀得懂（v1 的形狀我們完全知道）就升級並在下次 save 時落成新格式；
         讀不懂（比程式新，例如降版部署）就必須拋錯——
         硬讀會被 save() 寫回去，把使用者在新版留下的分組結構洗掉。 */
      const from = Number(raw.schemaVersion);
      if (MIGRATABLE_FROM.indexOf(from) === -1) {
        throw new Error(
          `觀察清單版本 ${raw.schemaVersion} 比程式預期的 ${SCHEMA_VERSION} 新或無法辨識（${filePath}）。`
          + ' 這通常是降版部署造成的：請確認執行的是最新版本，'
          + ' 不要用舊程式寫回新格式的檔案，否則分組結構會被洗掉。'
        );
      }
      const m = migrate(raw);
      state.createdAt = m.state.createdAt;
      state.updatedAt = m.state.updatedAt;
      state.groups = sanitizeGroups(m.state.groups);
      state.items = sanitizeItems(m.state.items);
      migratedFrom = from;
      return { loaded: true, count: state.items.length, migratedFrom: from };
    }
    state.createdAt = raw.createdAt || state.createdAt;
    state.updatedAt = raw.updatedAt || null;
    state.groups = sanitizeGroups(raw.groups);
    // 逐筆淨化：檔案是可以被手動編輯的，壞掉的單筆不該讓整份清單讀不進來
    state.items = sanitizeItems(raw.items);
    return { loaded: true, count: state.items.length };
  }

  function save() {
    if (!filePath) { saveCount += 1; return { saved: false, reason: '僅記憶體' }; }
    state.updatedAt = new Date(nowFn()).toISOString();
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const tmp = `${filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state, null, 1), 'utf8');
      // rename 在同一檔案系統上是原子操作：要嘛是舊檔、要嘛是新檔，
      // 不會出現「寫到一半」的半個 JSON
      fs.renameSync(tmp, filePath);
      saveCount += 1;
      return { saved: true };
    } catch (e) {
      return { saved: false, reason: e.message };
    }
  }

  function has(symbol) {
    const s = normSymbol(symbol);
    return state.items.some((x) => x.symbol === s);
  }

  function find(symbol) {
    const s = normSymbol(symbol);
    return state.items.find((x) => x.symbol === s) || null;
  }

  /**
   * 加入觀察清單。
   * 冪等：已在清單中就回 added:false，不新增、不報錯。
   * 為什麼不報錯：前端按鈕可能被連點兩下、或使用者重複整理頁面；
   * 這種情況回「已存在」是正確結果，不是失敗。
   *
   * @returns {{added:boolean, reason?:string, item?:object}}
   */
  function add(input, o = {}) {
    const symbol = normSymbol(input && input.symbol);
    if (!symbol) return { added: false, reason: '缺少股票代碼' };
    if (!isValidSymbol(symbol)) return { added: false, reason: `代碼格式不正確：${symbol}` };

    const existing = find(symbol);
    if (existing) return { added: false, reason: '已在觀察清單', item: existing };

    const item = {
      symbol,
      name: input.name ? String(input.name).trim().slice(0, 80) : null,
      market: input.market ? String(input.market).slice(0, 8) : null,
      currency: input.currency ? String(input.currency).slice(0, 8) : null,
      addedAt: new Date(nowFn()).toISOString(),
      fromPick: o.fromPick ? String(o.fromPick).slice(0, 80) : null,
      note: null,
      groupId: (o.groupId && state.groups.some((g) => g.id === o.groupId)) ? o.groupId : null,
      position: sanitizePosition(input.position),
      alert: sanitizeAlert(input.alert),
    };
    state.items.push(item);
    return { added: true, item };
  }

  /**
   * 移出觀察清單。
   * @returns {{removed:boolean, reason?:string, item?:object}}
   */
  function remove(symbol) {
    const s = normSymbol(symbol);
    if (!s) return { removed: false, reason: '缺少股票代碼' };
    const idx = state.items.findIndex((x) => x.symbol === s);
    if (idx === -1) return { removed: false, reason: '不在觀察清單' };
    const [item] = state.items.splice(idx, 1);
    return { removed: true, item };
  }

  /** 清單（依加入時間新到舊；同時間則依代碼，確保輸出穩定可測） */
  function list() {
    return state.items.slice().sort((a, b) => {
      const ta = a.addedAt || '';
      const tb = b.addedAt || '';
      if (ta !== tb) return tb.localeCompare(ta);
      return a.symbol.localeCompare(b.symbol);
    });
  }

  /* ==================== 組別 ====================
     設計要點：組別是「清單的屬性」，不是「項目的屬性」。
     item 只存 groupId（指標），名字只存在 groups 裡。
     這樣「重新命名」永遠是改一筆，不會出現「同一組兩個名字」。
     ============================================== */

  /** 組別清單（已排序）。回傳副本，避免呼叫端改到內部狀態。 */
  function groups() {
    return state.groups.map((g) => Object.assign({}, g));
  }

  function findGroup(id) {
    const gid = String(id == null ? '' : id).trim();
    if (!gid) return null;
    return state.groups.find((g) => g.id === gid) || null;
  }

  /**
   * 建立組別。
   *
   * 名稱重複的策略：**允許**。
   * 為什麼不擋：使用者可能想開兩個「觀察中」分別放不同市場，
   * 或只是一時手快。擋下來會迫使他先想一個不撞的名字，
   * 那是把系統的潔癖轉嫁給使用者。組別的身分是 id，不是名字。
   * 真正需要擋的是「名稱空白」——那在介面上是一個點不出名字的標題。
   *
   * @returns {{created:boolean, reason?:string, group?:object}}
   */
  function createGroup(name) {
    const nm = String(name == null ? '' : name).trim().slice(0, 40);
    if (!nm) return { created: false, reason: '組別名稱不能空白' };
    if (state.groups.length >= 50) {
      return { created: false, reason: '組別數量已達上限（50）' };
    }
    const group = {
      // 第二個參數讓 makeGroupId 自己避開已存在的 id（見該函式註解）
      id: makeGroupId(nm, (cand) => state.groups.some((g) => g.id === cand)),
      name: nm,
      sortOrder: state.groups.length,
      createdAt: new Date(nowFn()).toISOString(),
    };
    state.groups.push(group);
    return { created: true, group };
  }

  /**
   * 重新命名組別（可重複編輯）。
   *
   * @returns {{renamed:boolean, reason?:string, group?:object, before?:string}}
   */
  function renameGroup(id, name) {
    const g = findGroup(id);
    if (!g) return { renamed: false, reason: '找不到這個組別' };
    const nm = String(name == null ? '' : name).trim().slice(0, 40);
    if (!nm) return { renamed: false, reason: '組別名稱不能空白' };
    const before = g.name;
    if (before === nm) return { renamed: false, unchanged: true, reason: '名稱沒有改變', group: Object.assign({}, g) };
    g.name = nm;
    return { renamed: true, group: Object.assign({}, g), before };
  }

  /**
   * 刪除組別。
   *
   * ⚠ 這一條是整個功能最危險的地方：**組別裡的股票不能被一起刪掉**。
   *   使用者按的是「刪除組別」，不是「刪除裡面 20 檔股票」。
   *   所以組別移除後，原本屬於它的項目一律降級為未分組（groupId = null），
   *   繼續留在清單上。
   *
   * 回傳 movedToUngrouped 讓上層可以明確告訴使用者
   * 「N 檔已移至未分組」——沒有這句，使用者會以為股票跟著被刪了。
   *
   * @returns {{removed:boolean, reason?:string, group?:object, movedToUngrouped:number}}
   */
  function removeGroup(id) {
    const g = findGroup(id);
    if (!g) return { removed: false, reason: '找不到這個組別', movedToUngrouped: 0 };
    let affected = 0;
    for (const it of state.items) {
      if (it.groupId === g.id) { it.groupId = null; affected += 1; }
    }
    state.groups = state.groups.filter((x) => x.id !== g.id);
    // 刪掉後把 sortOrder 重排成連續整數：不重排的話，
    // 反覆新增／刪除會讓數值越長越大，最後排序失去語意
    state.groups.forEach((x, i) => { x.sortOrder = i; });
    return { removed: true, group: Object.assign({}, g), movedToUngrouped: affected };
  }

  /**
   * 把一檔股票移到指定組別。groupId = null 表示移出組別（回到未分組）。
   *
   * @returns {{moved:boolean, reason?:string, item?:object, from?:string|null}}
   */
  function moveToGroup(symbol, groupId) {
    const it = find(symbol);
    if (!it) return { moved: false, reason: '不在觀察清單' };
    const gid = groupId == null || groupId === '' ? null : String(groupId).trim();
    if (gid && !findGroup(gid)) {
      return { moved: false, reason: '找不到這個組別' };
    }
    const from = it.groupId == null ? null : it.groupId;
    if (from === gid) {
      return { moved: false, unchanged: true, reason: '已在該組別', item: it, from };
    }
    it.groupId = gid;
    return { moved: true, item: it, from };
  }

  /**
   * 依組別分好並附上「未分組」。
   *
   * 為什麼在後端算：前端若自己分，就得同時處理「組別存在但空的」、
   * 「項目指向不存在的組別」這些情況，而後端已經有 sanitizeItems
   * 保證指標有效。分成兩份邏輯遲早會漂移。
   *
   * 回傳結構刻意**不改變** items 的形狀：每個 group 裡的 items 仍是
   * 原本的項目物件。這樣前端轉換成本最低，而 pulse.js / cockpit.js
   * 等模組用的 SA.watchlist.items() 完全不受影響。
   *
   * @returns {{groups: Array, ungrouped: Array}}
   */
  function grouped() {
    const all = list();
    const out = state.groups.map((g) => ({
      id: g.id,
      name: g.name,
      sortOrder: g.sortOrder,
      items: all.filter((it) => it.groupId === g.id),
    }));
    return {
      groups: out,
      // 未分組一律放在最後。即使它是空的也要有一份，
      // 前端才能畫出「拖到這裡 = 取消分組」的落點。
      ungrouped: all.filter((it) => !it.groupId),
    };
  }

  /**
   * 更新單一項目的備註、個人持倉或到價提醒（不影響分組與加入時間）。
   * @returns {{updated:boolean, reason?:string, item?:object}}
   */
  function updateItem(symbol, patch = {}) {
    const it = find(symbol);
    if (!it) return { updated: false, reason: '不在觀察清單' };

    if (Object.prototype.hasOwnProperty.call(patch, 'note')) {
      it.note = patch.note ? String(patch.note).trim().slice(0, 200) : null;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'position')) {
      it.position = patch.position === null ? null : sanitizePosition(patch.position);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'alert')) {
      if (patch.alert === null) {
        it.alert = null;
      } else {
        const merged = Object.assign({}, patch.alert);
        if (!merged.lastTriggeredAt && it.alert && it.alert.lastTriggeredAt) {
          merged.lastTriggeredAt = it.alert.lastTriggeredAt;
        }
        it.alert = sanitizeAlert(merged);
      }
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'groupId')) {
      const m = moveToGroup(symbol, patch.groupId);
      if (!m.moved && !m.unchanged) return { updated: false, reason: m.reason };
    }
    return { updated: true, item: it };
  }

  /** 記錄觸發時間（供冷卻去重使用） */
  function markAlertsTriggered(events, nowIso) {
    const stamp = nowIso || new Date(nowFn()).toISOString();
    let count = 0;
    for (const ev of events || []) {
      const it = find(ev.symbol);
      if (!it || !it.alert) continue;
      if (!it.alert.lastTriggeredAt || typeof it.alert.lastTriggeredAt !== 'object') {
        it.alert.lastTriggeredAt = { buyBelow: null, stopBelow: null, takeAbove: null };
      }
      it.alert.lastTriggeredAt[ev.kind] = stamp;
      count++;
    }
    return count;
  }

  /** 組合摘要（持倉檔數、投入成本、啟用提醒數） */
  function portfolioSummary() {
    let holdingCount = 0;
    let totalCost = 0;
    let alertCount = 0;
    for (const it of state.items) {
      if (it.position && it.position.shares > 0) {
        holdingCount++;
        if (it.position.avgCost > 0) totalCost += it.position.shares * it.position.avgCost;
      }
      if (it.alert && it.alert.enabled !== false) alertCount++;
    }
    return {
      holdingCount,
      totalCost: Math.round(totalCost * 100) / 100,
      alertCount,
    };
  }

  function symbols() {
    return state.items.map((x) => x.symbol);
  }

  function stats() {
    return {
      count: state.items.length,
      groups: state.groups.length,
      file: filePath,
      saves: saveCount,
      createdAt: state.createdAt,
      updatedAt: state.updatedAt,
      recovered,
      migratedFrom,
    };
  }

  /** 給上層在回應裡附帶「哪些股票已在觀察清單」，避免前端逐筆查詢 */
  function symbolSet() {
    return new Set(state.items.map((x) => x.symbol));
  }

  return {
    load, save, add, remove, has, find, list, symbols, stats, symbolSet,
    // 持倉與到價提醒
    updateItem, markAlertsTriggered, portfolioSummary,
    // 組別
    groups, findGroup, createGroup, renameGroup, removeGroup, moveToGroup, grouped,
    get state() { return state; },
    get filePath() { return filePath; },
  };
}

module.exports = {
  create, resolveFile, normSymbol, isValidSymbol, SCHEMA_VERSION, migrate, MIGRATABLE_FROM,
  sanitizePosition, sanitizeAlert, evaluateAlerts,
};
