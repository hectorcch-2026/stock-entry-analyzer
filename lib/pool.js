'use strict';

/**
 * 選股母體（symbol pool）
 *
 * 來源：lib/pool-us-500.json（由 scripts/build-pool.js 產生的可稽核快照）。
 *
 * 為什麼改成「快照檔 + 產生腳本」，而不是繼續從 lib/alias.js 推導：
 *   舊做法把母體當成別名表的副產物，好處是「搜尋得到就篩得到」，但代價是
 *   母體大小與組成完全不受控 —— 有人為了讓搜尋更好用而加一個中概股別名，
 *   選股母體就跟著長出一檔中概股，而且沒有人會發現。需求要求「恰好 500 檔、
 *   只含美股」，這種硬性規格不能靠副作用維持。
 *
 *   現在母體是一份進版控的 JSON，變動就是一次 diff；要重生用
 *   `node scripts/build-pool.js`，要驗證用 `node scripts/build-pool.js --check`。
 *
 * 為什麼保留 alias.js 作為退路（degraded 模式）：
 *   若部署時漏帶 JSON（例如 .gitignore 誤設、Docker COPY 漏檔），整個選股
 *   功能會變成「0 檔」而不是壞掉 —— 使用者只會看到空清單，不知道原因。
 *   這裡退回合名表推導的美股，並在 summary.degraded 標記，讓 API 與前端
 *   能明講「母體快照遺失，已退回舊來源」，而不是靜默給出錯誤答案。
 *
 * ══════════════════════════════════════════════════════════
 * 2026-11 規則變更：中概股**不再排除**
 * ══════════════════════════════════════════════════════════
 *
 * 新需求：「選股邏輯請調整為不排除中概股，並保留其納入篩選與顯示結果。」
 *
 * 因此原本放在 enforceUniverse() 裡的中概股閘門**已移除**。這不是
 * 「把門檻調鬆」，而是那條規則本身被撤銷了。留下的只有：
 *   · 港股（.HK）仍然被擋 —— 那是另一條規則（母體只含美股），
 *     與中概股無關，不可一起刪掉。
 *   · CHINA_ADR 名單保留，但語意從「閘門」變成「標籤」：命中者照常
 *     進母體、照常過 Gate、照常被評分、照常出現在結果表，只是帶
 *     `chinaAdr: true`，讓使用者知道它是中概股。
 *
 * ⚠ 一個必須先講清楚的事實（否則會被誤判成「規則沒生效」）：
 *   S&P 500 母體裡目前**一檔中概股都沒有**，因為指數要求美國註冊，
 *   而中概股幾乎都是開曼群島註冊的 ADR。實測 `chinaAdrCount: 0`。
 *   所以解除規則之後，畫面不會多出任何中概股。要讓它們真的出現，
 *   必須換母體來源，而不是改這裡的任何一行。
 *
 * ── 為什麼「子產業」放在這一層 ─────────────────────────────
 *   lib/pool-us-500.json 每一列自帶 GICS `subIndustry`（與 `sector` 同源、
 *   同一次抓取）。篩選器需要它做「同版塊去重」的第二層判斷，
 *   熱力圖需要它當可視單位。兩者都從這裡取，就不會有第二份對照表漂移。
 */

const fs = require('fs');
const path = require('path');

const SNAPSHOT_FILE = path.join(__dirname, 'pool-us-500.json');

/**
 * 港股核心標的池快照。
 *
 * ── 為什麼是另一份檔案，而不是把港股塞進 pool-us-500.json ──────
 *   那份檔案的名字、來源、targetSize=500 都是「標普 500」的契約，
 *   熱力圖、篩選器、子產業統計全都依賴它「只有美股」這個前提。
 *   把港股混進去會讓 sectorSummary、chinaAdrCount 這些統計
 *   變成兩種語意的混合體，而報表上沒有任何欄位能區分它們。
 *
 * ── 為什麼港股可以用「手工維護清單」而美股不行 ──────────────
 *   美股的 500 檔有官方指數成分股可以稽核。港股沒有等價的、
 *   可穩定抓取的單一來源（恆指 82 檔 + 國企指數 + 港股通，
 *   三份名單互有重疊且會調整）。與其接一個半可靠的爬蟲，
 *   不如維護一份「明確、可 diff、可人工複核」的清單。
 *   失效模式是「漏掉新納入的高流動性標的」，不會產生錯誤答案。
 *
 *   維護方式：每季檢視一次成交額排名，把掉出前 200 名的換掉。
 */
const HK_SNAPSHOT_FILE = path.join(__dirname, 'pool-hk-core.json');

/**
 * 中概股名單（在美上市中國概念股）。
 *
 * ── 語意：標籤，不是閘門（2026-11 起）──────────────────
 * 這份名單**不再影響任何股票是否被納入母體**。命中者只是被標上
 * `chinaAdr: true`，照常篩選、照常顯示。詳見檔頭說明。
 *
 * ── 為什麼與 scripts/build-pool.js 裡的重複 ──────────────
 *   那一份是「產生快照時」用的，這一份是「執行期判別標籤」用的。
 *   兩者刻意不共用同一個常數 —— 共用會讓人以為只要改一處就同時生效，
 *   但快照是靜態檔，改名單不會改變已產生的快照。分開寫，並用
 *   tests/pool-rules.cjs 的 A8 釘住兩者相等，才不會有「改了名單卻沒生效」
 *   的誤會，也不會漂移。
 *
 * ── 為什麼是代碼名單而不是「判斷註冊地」──────────────────
 *   執行期拿不到可靠的註冊地（Yahoo quote 不提供），額外查 SEC 又要多一個
 *   上游請求。代碼名單是唯一能在篩選熱路徑上零成本執行的方式。
 *   它的失效模式是「漏掉新上市的中概股」，因此搭配名稱比對雙重判斷。
 */
const CHINA_ADR = new Set([
  'BABA', 'BIDU', 'BILI', 'BEKE', 'EDU', 'IQ', 'JD', 'LI', 'NIO', 'NTES',
  'PDD', 'TAL', 'TME', 'XPEV', 'WB', 'YY', 'MOMO', 'ZH', 'HUYA', 'DOYU',
  'TIGR', 'FUTU', 'KC', 'GOTU', 'RERE', 'YQ', 'BEST', 'CAN', 'CANG', 'DAO',
  'EH', 'FANH', 'GDS', 'HTHT', 'JFIN', 'JKS', 'LU', 'LX', 'MNSO', 'NOAH',
  'QFIN', 'RLX', 'SINA', 'SOHU', 'STG', 'TCOM', 'TUYA', 'VIPS', 'VNET',
  'WIMI', 'XNET', 'YJ', 'ZLAB', 'ZTO', 'ATAT', 'ATHM', 'BZ', 'DQ', 'FINV',
  'HCM', 'HSAI', 'LEGN', 'NIU', 'QD', 'RENN', 'SECO', 'UXIN', 'PPC',
]);

/**
 * 名稱含下列「整詞」者視為中概股 —— 同樣只做**標記**，不影響納入與否。
 *
 * 為什麼一定要詞邊界（這裡踩過坑）：
 *   用寬鬆的 /nio/ 去比對名稱，"Dom**inio**n Energy"、"U**nio**n Pacific"
 *   都會命中；用 /cn/ 去比對，"Old Dominion" 這類字也會被掃到。
 *   誤傷的代價是給正常美股貼上錯誤的中概股標籤，使用者看到「中概股」
 *   卻怎麼查都查不到中國背景，完全無從理解。詞邊界把規則限定在
 *   「這是一個獨立的詞」，才不會亂咬。
 */
const CHINA_NAME_RE = /\b(china|chinese|prc|beijing|shanghai|shenzhen|hong\s*kong)\b/i;

/**
 * 代碼正規化。
 *
 * 這裡有個必須先擋掉的陷阱：把 `.` 一律換成 `-` 是為了讓 Wikipedia 的
 * `BRK.B` 變成 Yahoo 慣用的 `BRK-B`，但同一個替換會把港股的 `0700.HK`
 * 變成 `0700-HK` —— 那就不是港股了，會被當成美股送去上游，結果是
 * 「查無此代碼」而不是「格式錯誤」，非常難追。
 *
 * 因此順序是：先認出 .HK 並原樣保留，其餘才做點換線。
 */
function normalizeTicker(t) {
  const s = String(t == null ? '' : t).trim().toUpperCase();
  if (!s) return '';
  if (/\.HK$/.test(s)) return s;      // 港股：點是格式的一部分，不可動
  return s.replace(/\./g, '-');
}

/** 港股判斷：維持專案既有慣例（.HK 結尾） */
function isHK(sym) {
  return /\.HK$/i.test(String(sym || ''));
}

/** 從快照檔載入。任何異常都回 null，由呼叫端決定退路。 */
function loadSnapshot() {
  try {
    const raw = fs.readFileSync(SNAPSHOT_FILE, 'utf8');
    const obj = JSON.parse(raw);
    if (!obj || !Array.isArray(obj.symbols) || !obj.symbols.length) return null;
    return obj;
  } catch (_) {
    return null;
  }
}

/**
 * 載入港股核心池。
 *
 * 與 loadSnapshot() 的差異：失敗時**直接回空**，不設退路。
 * 理由：港股沒有等價的「別名表退路」——alias.js 只含美股。
 * 與其偷偷用一份不相關的清單充數，不如明確回空，
 * 讓上層的 notes 能寫出「港股母體檔遺失」，而不是給出一份
 * 看似正常、實際上牛頭不對馬嘴的清單。
 */
let hkCached = null;
function loadHKPool() {
  if (hkCached) return hkCached;
  let snap = null;
  try {
    snap = JSON.parse(fs.readFileSync(HK_SNAPSHOT_FILE, 'utf8'));
  } catch (_) {
    snap = null;
  }
  if (!snap || !Array.isArray(snap.symbols) || !snap.symbols.length) {
    hkCached = { rows: [], meta: {
      source: 'lib/pool-hk-core.json',
      degraded: true,
      degradedReason: '港股核心池快照遺失或內容無效',
      generatedAt: null, targetSize: null,
      excludedHK: [], excludedHKCount: 0,
      chinaAdrCount: 0, subIndustryCount: 0,
    } };
    return hkCached;
  }

  const seen = new Set();
  const rows = [];
  for (const x of snap.symbols) {
    const s = normalizeTicker(x.symbol);
    if (!s || !isHK(s) || seen.has(s)) continue;
    seen.add(s);
    rows.push({
      symbol: s, market: 'hk',
      name: x.name || null,
      sector: x.sector || null,
      subIndustry: x.subIndustry || null,
      chinaAdr: false,
      // 港股對美股而言不是「中概股 ADR」，這個欄位語意不適用；
      // 給 false 而不是 null，讓前端不必為港股多寫一個分支。
      chinaBy: null,
    });
  }

  hkCached = {
    rows,
    meta: {
      source: 'lib/pool-hk-core.json',
      degraded: false,
      generatedAt: snap.generatedAt || null,
      targetSize: snap.targetSize || null,
      excludedHK: [],
      excludedHKCount: 0,
      chinaAdrCount: 0,
      subIndustryCount: new Set(rows.map((r) => r.subIndustry).filter(Boolean)).size,
    },
  };
  return hkCached;
}

/** 退路：用別名表推導「美股」清單（仍會經過中概股閘門） */
function fallbackFromAlias() {
  const alias = require('./alias');
  const codes = new Set();
  for (const table of [alias.ZH, alias.EN]) {
    if (!table) continue;
    Object.keys(table).forEach((k) => {
      const v = table[k];
      if (typeof v === 'string' && v) codes.add(normalizeTicker(v));
    });
  }
  return [...codes].filter((s) => !isHK(s)).sort();
}

let cached = null;

/**
 * 從快照的 exclusions.dualClass 建「被排除那一類 → 被保留那一類」的別名表。
 *
 * 為什麼需要它：母體為了「一間公司只算一檔」而丟掉第二類股
 * （GOOG / FOX / NWS），但**同一間公司的子產業是一樣的**。
 * 熱力圖的持股來源是 ETF 官方檔，它會同時列出 GOOGL 與 GOOG；
 * 若 get() 只認得被保留的那一類，GOOG 就會被標成「查無子產業」，
 * 熱力圖上出現一個沒有分類的孤兒格 —— 而它其實就是 Alphabet。
 *
 * 只在「查得到被保留那一類」時才建立別名，避免快照內容不一致時
 * 把代碼指向一個不存在的目標。
 */
function buildDualAlias(snap) {
  const alias = new Map();
  const ex = snap && snap.exclusions && snap.exclusions.dualClass;
  if (!Array.isArray(ex)) return alias;

  const present = new Set((snap.symbols || []).map((x) => normalizeTicker(x.symbol)));
  for (const d of ex) {
    if (!d || !d.symbol || !d.kept) continue;
    const from = normalizeTicker(d.symbol);
    const to = normalizeTicker(d.kept);
    if (!from || !to || from === to) continue;
    if (!present.has(to)) continue;   // 目標不在快照裡：別名會指向空氣
    alias.set(from, to);
  }
  return alias;
}

/**
 * 取得完整母體。
 *
 * ⚠ 現在**不再**回傳「已套用中概股排除」的結果 —— 排除規則已撤銷。
 * 仍然會經過 enforceUniverse()，但它現在只負責「擋港股 + 去重」。
 *
 * @returns {{symbols:string[], meta:object}}
 */
function load() {
  if (cached) return cached;

  const snap = loadSnapshot();
  if (snap) {
    const rows = snap.symbols
      .map((x) => ({
        symbol: normalizeTicker(x.symbol),
        name: x.name || null,
        sector: x.sector || null,
        // 子產業：熱力圖的可視單位，也是篩選器去重的第二層依據
        subIndustry: x.subIndustry || null,
        /* 中概股標記。優先用快照裡的值（那是產生當下的判定），
           快照缺欄位時（舊版快照）退回執行期名單，避免欄位不存在就
           靜默變成 false —— 那會讓標籤整個消失，而且沒有錯誤訊息。 */
        chinaAdr: x.chinaAdr === true
          || CHINA_ADR.has(normalizeTicker(x.symbol))
          || CHINA_NAME_RE.test(x.name || ''),
        chinaBy: x.chinaBy || null,
      }))
      .filter((x) => x.symbol);

    const enforced = enforceUniverse(rows.map((r) => r.symbol));
    const bySym = new Map(rows.map((r) => [r.symbol, r]));
    const keptRows = enforced.kept.map(
      (s) => bySym.get(s) || { symbol: s, name: null, sector: null, subIndustry: null, chinaAdr: false }
    );
    cached = {
      rows: keptRows,
      /* 同一公司第二類股 → 保留那一類的代碼。
         快照的 exclusions.dualClass 已經記了 GOOG→GOOGL、FOX→FOXA、NWS→NWSA，
         但原本只被當成「排除了什麼」的稽核紀錄，查詢時不跟著走。
         後果是外部來源（例如 ETF 持股檔）餵進 GOOG 時，get('GOOG') 回 null，
         於是「查無子產業」——而 GOOG 明明就是 Alphabet，跟 GOOGL 同一個子產業。
         這裡把它變成可查的別名表，讓 get() 能沿著它找到被保留的那一類。 */
      dualAlias: buildDualAlias(snap),
      meta: {
        source: 'lib/pool-us-500.json',
        degraded: false,
        generatedAt: snap.generatedAt || null,
        targetSize: snap.targetSize || null,
        /* 保留為「被擋掉的港股」，欄位名仍叫 excludedHK 以免舊呼叫端壞掉。
           中概股不再有「被擋掉」的清單，改成下面兩個計數。 */
        excludedHK: enforced.removedHK,
        excludedHKCount: enforced.removedHK.length,
        chinaAdrCount: keptRows.filter((r) => r.chinaAdr).length,
        subIndustryCount: new Set(keptRows.map((r) => r.subIndustry).filter(Boolean)).size,
      },
    };
    return cached;
  }

  const fb = fallbackFromAlias();
  const enforced = enforceUniverse(fb);
  cached = {
    rows: enforced.kept.map((s) => ({
      symbol: s, name: null, sector: null, subIndustry: null,
      chinaAdr: CHINA_ADR.has(s), chinaBy: CHINA_ADR.has(s) ? 'ticker' : null,
    })),
    /* 退路模式沒有快照，也就沒有 dualClass 紀錄可以建別名。
       給空 Map 而不是 undefined，讓 get() 不必分兩種情況判斷。 */
    dualAlias: new Map(),
    meta: {
      source: 'lib/alias.js（退路）',
      degraded: true,
      degradedReason: '找不到 lib/pool-us-500.json 或內容無效，已退回別名表推導的美股清單',
      generatedAt: null,
      targetSize: null,
      excludedHK: enforced.removedHK,
      excludedHKCount: enforced.removedHK.length,
      chinaAdrCount: enforced.kept.filter((s) => CHINA_ADR.has(s)).length,
      /* 退路模式下沒有子產業資料。這個 0 不是「剛好沒有」，而是
         「這份來源根本不提供」——前端看到 0 應該說明子產業不可用，
         而不是畫一張空圖。 */
      subIndustryCount: 0,
    },
  };
  return cached;
}

/**
 * 母體閘門：把任何來源的代碼清單過濾成「合法母體」。
 *
 * ══════════════════════════════════════════════════════════
 * 現在只剩兩件事：擋港股、去重。
 * ══════════════════════════════════════════════════════════
 *
 * ── 中概股為什麼不在這裡了 ──────────────────────────────
 *   需求已改為「不排除中概股」。這條規則被**撤銷**，不是被調鬆，
 *   所以不是把條件改寬，而是把那段判斷整段移除。
 *
 *   留著一段「判斷是不是中概股，但兩邊都放行」的程式碼是最糟的選擇：
 *   它看起來像規則、讀起來像規則、卻什麼都不做。下一個人會以為
 *   「這裡有在管」，於是當他想恢復排除時，會去改一個根本沒有效果的分支。
 *
 * ── 港股為什麼必須留在這裡 ──────────────────────────────
 *   那是**另一條**規則（「只納入在美國交易所上市的個股」），與中概股
 *   無關。刪中概股規則時若順手把整個閘門清掉，港股就會流進篩選，
 *   每一檔白打 3 個上游請求，而且排除原因會顯示成「市場不符」——
 *   使用者會以為把 market 改成 all 就能看到，事實上是母體根本沒有港股。
 *
 * @param {string[]} symbols
 * @returns {{kept:string[], removedHK:string[]}}
 */
function enforceUniverse(symbols) {
  const list = Array.isArray(symbols) ? symbols : [];
  const seen = new Set();
  const kept = [];
  const removedHK = [];

  for (const raw of list) {
    const s = normalizeTicker(raw);
    if (!s) continue;
    if (isHK(s)) { removedHK.push(s); continue; }
    if (seen.has(s)) continue;   // 去重：不是「排除」，不回報也不計數
    seen.add(s);
    kept.push(s);
  }
  return { kept, removedHK };
}

/** 母體全部代碼 */
function all() {
  return load().rows.map((r) => r.symbol);
}

/**
 * 依市場過濾。
 *
 *   'all' / 'us' → 全池（美股）
 *   'hk'         → 港股核心池（lib/pool-hk-core.json，147 檔）
 *
 * ── 2026-12 變更：market=hk 不再回空陣列 ──────────────────
 *   原本回空是「母體只有美股」的如實反映。需求補上港股核心池後，
 *   這個分支必須真的回港股，否則前端切到「港股」只會看到一片空白，
 *   而使用者無從分辨「今天沒有符合條件的港股」與「功能壞了」。
 *
 *   'all' **仍然只回美股**，不聯集港股。理由：'all' 在既有
 *   呼叫端（排程漏斗、熱力圖、VCP 掃描）語意就是「美股全池」，
 *   突然讓它多出 147 檔港股會使掃描時間膨脹 30%，而且那些路徑
 *   的統計欄位（sectorSummary、chinaAdrCount）全部是美股定義的。
 *   要港股請明確帶 market=hk。
 */
function byMarket(market) {
  const m = String(market || 'all').toLowerCase();
  if (m === 'hk') return loadHKPool().rows.map((r) => r.symbol);
  return all();
}

/** 港股核心池的完整資料列（帶名稱與版塊） */
function hkRows() {
  return loadHKPool().rows.slice();
}

/** 港股核心池摘要（給前端顯示「池子有多大、什麼時候更新的」） */
function hkSummary() {
  const l = loadHKPool();
  return {
    market: 'hk',
    ...l.meta,
    count: l.rows.length,
    sectors: [...new Set(l.rows.map((r) => r.sector).filter(Boolean))].length,
  };
}

/** 帶名稱與版塊的完整資料列（前端要顯示名稱時用） */
function rows() {
  return load().rows.slice();
}

/**
 * 依代碼取單檔中介資料（名稱、版塊、子產業、中概股標記）。
 *
 * ── 為什麼會沿著 dualClass 別名去找 ──────────────────────
 *   `GOOG` 不是母體成員（母體只留 GOOGL 那一類），但它和 GOOGL 是同一間
 *   公司、同一個 GICS 子產業。若這裡直接回 null，熱力圖從 ETF 持股檔
 *   讀到 GOOG 時就只能標成「查無子產業」。
 *
 *   命中別名時仍回傳**查詢用的那個代碼**（symbol: 'GOOG'），只把分類欄位
 *   換成目標那一類的。理由：呼叫端要的是「這個代碼屬於哪個版塊／子產業」，
 *   它並不是在問「這代碼是不是母體成員」。若把 symbol 改成 GOOGL，
 *   呼叫端拿到的 key 會跟它的輸入對不上，反而更難用。
 *
 *   想確認「是否為母體成員」請用 `all().includes(...)` 或 `has()`。
 */
function get(symbol) {
  const s = normalizeTicker(symbol);
  if (!s) return null;
  const l = load();
  const hit = l.rows.find((r) => r.symbol === s);
  if (hit) return hit;

  /* 港股走另一份快照。這裡刻意排在雙類股別名之前：
     別名表只會指向美股，而 .HK 代碼在美股母體裡必然查無，
     先問港股池可以省掉一次無意義的 find。 */
  if (isHK(s)) {
    const hk = loadHKPool().rows.find((r) => r.symbol === s);
    return hk || null;
  }

  const alias = l.dualAlias && l.dualAlias.get(s);
  if (!alias) return null;
  const target = l.rows.find((r) => r.symbol === alias);
  if (!target) return null;
  return { ...target, symbol: s, aliasOf: target.symbol };
}

/** 是否為母體成員（與 get() 的別名解析區隔開） */
function has(symbol) {
  const s = normalizeTicker(symbol);
  if (!s) return false;
  if (isHK(s)) return loadHKPool().rows.some((r) => r.symbol === s);
  return load().rows.some((r) => r.symbol === s);
}

/** 中概股名單（供 API 公開「哪些被視為中概股」，僅供標記與說明用） */
function chinaAdrList() {
  return [...CHINA_ADR].sort();
}

/**
 * 判斷某一檔是否為中概股 —— **不依賴它是否在母體裡**。
 *
 * 為什麼需要這個獨立函式，而不是直接用 `get(symbol).chinaAdr`：
 *   母體是 S&P 500，裡面本來就沒有中概股。若標記只從母體查，
 *   那麼「使用者自己輸入 BABA 查詢」或「呼叫端自訂 symbols」時，
 *   中概股一律被標成 false —— 標籤形同失效，而且沒有任何錯誤訊息。
 *
 *   實測就是這樣抓到這個 bug 的：D3（stats 回報中概股數）紅了，
 *   顯示 0 檔，但 BABA / NIO 明明都在結果列裡。
 *   這正是「查不到就當 false」這種預設值的典型症狀。
 *
 * @param {string} symbol
 * @param {string} [name] 有名稱時一併做名稱比對（代碼名單會漏新上市的）
 */
function isChinaAdr(symbol, name) {
  const s = normalizeTicker(symbol);
  if (!s) return false;
  if (CHINA_ADR.has(s)) return true;
  if (name && CHINA_NAME_RE.test(String(name))) return true;
  // 港股不可能是「在美上市中概股」，避免名稱比對誤傷（例如 China Mobile 0700.HK）
  return false;
}

/**
 * 子產業聚合：版塊 → 子產業 → 成員。
 *
 * 這是熱力圖與篩選器共用的階層查詢入口。
 *
 * 為什麼要在 pool 這一層做聚合，而不是讓熱力圖自己從持股表分組：
 *   熱力圖的持股來自 11 檔 ETF 的官方持股檔，每個版塊只有前 N 檔；
 *   而子產業分類只有 pool 有（持股檔不帶 GICS 子產業）。
 *   若讓熱力圖用持股去猜，會有一堆股票「查無子產業」而被丟進
 *   「其他」——那會讓整張圖的語意變成「有分類的 + 一大坨其他」。
 *   在這裡用 pool 的完整 500 檔建索引，查不到就是真的查不到。
 *
 * @param {object} [o] { sector: 只看某個 GICS 英文版塊名 }
 * @returns {Array<{sector:string, sectorKey:string|null, sectorLabel:string|null,
 *   key:string, labelEn:string, label:string, symbols:string[]}>}
 */
function subIndustryGroups(o = {}) {
  const gics = require('./gics');
  const want = o.sector ? String(o.sector).trim() : null;
  const map = new Map();   // `${sector}\u0000${subIndustry}` → group

  for (const r of load().rows) {
    if (!r.subIndustry) continue;
    if (want && r.sector !== want) continue;
    const k = `${r.sector || ''}\u0000${r.subIndustry}`;
    let g = map.get(k);
    if (!g) {
      const sec = gics.sectorByGics(r.sector);
      g = {
        sector: r.sector || null,
        sectorKey: sec ? sec.key : null,
        sectorLabel: sec ? sec.label : (r.sector || null),
        sectorColor: sec ? sec.color : null,
        key: gics.subKey(r.subIndustry),
        labelEn: r.subIndustry,
        label: gics.subIndustryZh(r.subIndustry),
        symbols: [],
      };
      map.set(k, g);
    }
    g.symbols.push(r.symbol);
  }

  /* 排序：先版塊（用 gics.SECTORS 的既定順序，不是字母序 ——
     字母序會讓 Utilities 排在 Financials 前面，與使用者的心智模型不符），
     再子產業成員數降冪。輸出必須穩定，否則熱力圖每次重繪顏色跳來跳去。 */
  const sectorOrder = new Map(gics.SECTORS.map((s, i) => [s.gics, i]));
  return [...map.values()].sort((a, b) => {
    const sa = sectorOrder.has(a.sector) ? sectorOrder.get(a.sector) : 99;
    const sb = sectorOrder.has(b.sector) ? sectorOrder.get(b.sector) : 99;
    if (sa !== sb) return sa - sb;
    if (b.symbols.length !== a.symbols.length) return b.symbols.length - a.symbols.length;
    return String(a.labelEn).localeCompare(String(b.labelEn));
  });
}

/**
 * 母體摘要，供 API 回應與前端顯示。
 *
 * ── 這個區塊在 2026-11 被反轉 ──────────────────────────
 * 舊版回報 `excluded.chinaAdr.count`（「排除了幾檔中概股」）。
 * 需求改為「不排除中概股」之後，同一個資訊需求（使用者要能分辨
 * 「規則跑了但沒命中」與「規則根本沒生效」）必須換一種表達：
 *
 *   現在回報 `chinaAdr: { count, included: true, ... }`
 *   —— count 是「池中**有**幾檔中概股」，而不是「被排掉幾檔」。
 *
 * 為什麼不直接留著舊欄位、只是把數字換成 0：
 *   那會讓前端繼續顯示「已排除中概股 0 檔」。使用者看到這句話的結論是
 *   「母體剛好沒有中概股」，而事實是「我們根本不再排除它們」——
 *   兩者的語意完全相反。寧可讓前端因為欄位改名而報錯、被迫來改文案，
 *   也不要讓一句錯的話安安靜靜地留在畫面上。
 *
 * ── 新增 subIndustry 統計 ─────────────────────────────
 *   熱力圖以子產業為可視單位，所以「有幾個子產業」是這個功能的健康指標。
 *   若它突然變成 1 或 0，代表快照壞了或退回退路模式，而不是剛好分類很粗。
 */
function summary() {
  const l = load();
  const list = l.rows.map((r) => r.symbol);
  const hk = list.filter(isHK);
  const chinaRows = l.rows.filter((r) => r.chinaAdr);
  const subSet = new Set(l.rows.map((r) => r.subIndustry).filter(Boolean));
  return {
    total: list.length,
    hk: hk.length,
    us: list.length - hk.length,
    source: l.meta.source,
    universe: 'us',
    targetSize: l.meta.targetSize,
    generatedAt: l.meta.generatedAt,
    degraded: !!l.meta.degraded,
    degradedReason: l.meta.degradedReason || null,
    /* 中概股：**納入**，不是排除。included:true 明講這件事，
       讓前端不必靠猜也知道要顯示什麼文案。 */
    chinaAdr: {
      included: true,
      count: chinaRows.length,
      symbols: chinaRows.slice(0, 60).map((r) => r.symbol),
      rule: '中概股不再排除：照常納入篩選、評分與顯示，僅加註標記',
      note: chinaRows.length
        ? `池中含中概股 ${chinaRows.length} 檔，已納入篩選`
        : '母體為美國註冊的 S&P 500，不含中概股（不是被排除，是母體本身沒有）',
    },
    /* 只保留「真的被擋掉」的那一條規則（港股） */
    excluded: {
      nonUs: {
        count: l.meta.excludedHKCount,
        symbols: l.meta.excludedHK.slice(0, 60),
        rule: '母體僅納入在美國交易所上市的個股',
      },
    },
    /* 子產業：熱力圖的可視單位 */
    subIndustry: {
      count: subSet.size,
      label: 'GICS 子產業',
      available: subSet.size > 0,
      note: subSet.size > 0
        ? `母體涵蓋 ${subSet.size} 個 GICS 子產業，熱力圖以此為可視單位`
        : '此來源不含子產業分類，熱力圖只能顯示到版塊層級',
    },
    adjustedNote: `母體 ${list.length} 檔（不含中概股排除規則；港股 0 檔；`
      + `${subSet.size} 個子產業）`,

    /* ── 港股核心池：與美股母體並列，不是它的子集 ──────────────
     *
     * 這個區塊刻意放在 summary() 裡而不是另開一個端點，因為前端
     * 的「市場」切換器需要同時知道兩邊各有多大，才能正確地畫出
     * 「美股 500 檔／港股 147 檔」這種標籤。分開兩個請求會讓那個
     * 標籤有機會顯示一半（一個到了、一個沒到）。
     *
     * ⚠ 上面的 total / hk / us 仍然是**美股母體的統計**，
     *   不會因為這裡多了港股而改變。hongKong 是獨立維度。
     */
    hongKong: hkSummary(),
  };
}

/** 測試用：清掉快取（改檔案後重讀） */
function _resetCache() {
  cached = null;
  hkCached = null;
}

module.exports = {
  all,
  rows,
  get,
  has,
  byMarket,
  hkRows,
  hkSummary,
  summary,
  enforceUniverse,
  subIndustryGroups,
  isChinaAdr,
  chinaAdrList,
  normalizeTicker,
  isHK,
  CHINA_ADR,
  CHINA_NAME_RE,
  SNAPSHOT_FILE,
  HK_SNAPSHOT_FILE,
  _resetCache,
};
