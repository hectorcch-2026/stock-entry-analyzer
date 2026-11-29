'use strict';

/**
 * 版塊輪動選股流程 — **決策路徑已停用**
 * ==========================================
 *
 * ⚠ 本模組不再參與選股決策。`buildSectorFlow()` 現在是一個**斷路器**：
 *   任何呼叫都會得到明確的 `DECISION_PATH_DISABLED`，而不是一份清單。
 *
 * ── 為什麼停用（2026-11 重構裁決）────────────────────────
 *
 * 這個模組原本是三階段漏斗：優勢版塊 → 動態池 → 個股篩選。停用理由是
 * 它在每一步都把「資訊」換成了「損失」：
 *
 * 1. **資訊損失 82%**：500 檔 → 取前 2 版塊 → 約 92 檔。也就是说，
 *    有 408 檔股票從頭到尾沒有被看過一眼，而它們(例如)可能正是流動性最好、
 *    動能最強的那一批。把「不屬於這 2 個版塊」當成淘汰理由，是把相關性
 *    當成了因果性。
 *
 * 2. **相對強度用錯了工具**：版塊強弱是同儕百分位（11 個樣本之間比），
 *    個股評分是技術面絕對分。用「版塊名次」當第一排序鍵，等於讓 11 個
 *    樣本的排名去支配 500 檔股票的順序。n=11 的相對排名雜訊極大。
 *    正確做法是算「這檔股票在全母體裡的報酬百分位」（見 lib/relative-strength.js）。
 *
 * 3. **單點故障且會靜默失敗**：版塊歸屬靠爬取 11 檔 SPDR ETF 的成分股。
 *    爬取一失敗，全部股票「查無版塊」→ 流程空轉，而錯誤訊息說的是
 *    「這些股票不合格」。這就是為什麼那個 SECTOR_UNKNOWN 計數器曾被
 *    誤讀成策略結果長達數週。
 *
 * 4. **版塊資訊根本不需要爬**：`lib/pool-us-500.json` 本身就自帶 GICS
 *    `sector` 欄位（Industrials 83、IT 76、Financials 76…）。要避免
 *    「兩檔押同一個風險」，讀這個靜態欄位就夠了，零外部依賴、可 review。
 *
 * ── 版塊現在的角色 ─────────────────────────────────────
 * 從「前置篩選器」降級為「後置去重標籤」，實作在 `lib/gate.js` 的
 * `diversifyBySector()`。它不再決定誰能進池，只負責避免同一個風險押兩次。
 *
 * ── RRG 去哪裡了 ───────────────────────────────────────
 * RRG 計算本身仍是有效的「資訊」，只是不再是「決策」。它留在
 * `/api/rrg`、`/api/rrg/treemap`、`/api/sector-macro-ai` 三個展示端點，
 * 使用者可以看資金在哪裡流動，但那個觀察不會自動刪掉 408 檔股票。
 *
 * ── 檔案為何還留著 ─────────────────────────────────────
 * 底下的純函式（`classifySectors` / `pickFavored` / `buildDynamicPool`）
 * 仍是「給定 RRG 輸出，判定版塊角色」的可重用小工具，單元測試也釘住了
 * 那些判定規則。留著是為了讓未來若真的取得可靠的「版塊資金流」資料時
 * 能直接重用，而不是把規則知識一起刪掉。決策入口只有一個開關：
 * `DECISION_PATH_ENABLED`，它是 false，而且**沒有任何環境變數能打開它**——
 * 若要復活這條路徑，必須改程式碼並重跑一輪門檻校準，不能靠設定繞過。
 */

/*
 * 停用後只剩 pool 還在用（buildDynamicPool 需要代碼正規化）。
 *
 * 為什麼把 rrg / rrg-service / sector-holdings / sector-macro-ai 的 require
 * 一併移除，而不是「留著但不用」：
 *   一個被停用的路徑如果還在載入階段把這些模組拉進來，就仍然承擔它們的
 *   啟動成本與失敗面。sector-holdings 會建立快取目錄、讀持股檔；
 *   rrg-service 會初始化矩陣快取。停用的意思是「這件事不再發生」，
 *   不是「算完了再丟掉」。留著 require 等於宣稱「我還需要它」。
 *
 * 純函式（classifySectors 等）本身不再依賴任何外部模組，只需要陣列操作，
 * 所以它們仍可獨立使用與測試。
 */
const pool = require('./pool');

/**
 * 決策路徑總開關。
 *
 * 為什麼是程式碼常數而不是環境變數：
 *   環境變數的語意是「部署時的小調整」。但打開這條路徑不是小調整——
 *   它會讓 408 檔股票從此不被檢查，而且輸出格式會換成另一套排序主鍵。
 *   那種改動必須伴隨一次門檻校準（跑一輪看漏斗），不能靠改一個字串
 *   在凌晨三點悄悄生效。所以刻意設成 `const`：想打開就得改檔案，
 *   改檔案就會進 code review，review 就會問「你重跑過漏斗了嗎」。
 */
const DECISION_PATH_ENABLED = false;

/** 停用時回傳的固定代碼。前端與測試都靠它辨識「不是市場沒機會，是這條路關了」。 */
const DISABLED_CODE = 'DECISION_PATH_DISABLED';

/** 預設取前幾個優勢版塊。2 = 約 159 檔，可在 90 秒預算內跑完。 */
const DEFAULT_TOP_N = 2;

/** 上限。再多就會超出單輪時間預算，且版塊優勢會稀釋到沒有意義。 */
const MAX_TOP_N = 6;

/**
 * 優勢版塊的象限門檻。
 *
 * 為什麼要「先篩象限、再按分數排序」，而不是直接取前 N 名：
 *   ratio 的 100 是**固定線**（勝過基準），但 strengthScore 是**相對排名**。
 *   實測會出現 11 個版塊中有 8 個 ratio > 100 的情況——那時純按名次
 *   取前 2，可能剛好選到正在轉弱的版塊（leading 但 cross 指向 weakening）。
 *   先要求「位於領先或改善象限」，才不會選到逆風中的版塊。
 */
const FAVORED_QUADRANTS = ['leading', 'improving'];

/** 判定結果的三種分類。觀察類不是「次等」，而是「下一輪的名單」。 */
const VERDICT = {
  FAVORED: 'favored',   // 進池
  WATCH: 'watch',       // 不進池，但值得盯著
  AVOID: 'avoid',       // 迴避
};

function normTopN(raw) {
  const n = Number(raw);
  if (!isFinite(n) || n <= 0) return DEFAULT_TOP_N;
  return Math.max(1, Math.min(MAX_TOP_N, Math.floor(n)));
}

/**
 * 階段一：判定每個版塊的角色（優勢／觀察／迴避）。
 *
 * @param {Array} ranked  sectorMacroAi.rankSectors() 的輸出（已按分數排序）
 * @returns {Array} 補上 verdict / verdictReason 的陣列
 */
function classifySectors(ranked) {
  const list = Array.isArray(ranked) ? ranked : [];
  return list.map((s) => {
    const quad = String(s.quadrant || '');
    const next = s.cross && s.cross.next ? String(s.cross.next) : null;
    const conf = s.cross && s.cross.confidence ? String(s.cross.confidence) : 'none';
    const inFavoredQuad = FAVORED_QUADRANTS.includes(quad);

    let verdict = VERDICT.AVOID;
    let reason = '';

    if (inFavoredQuad) {
      /*
       * 降級條件：位於優勢象限，但即將轉弱且信心高。
       *
       * 為什麼要降級：leading 的定義是「ratio≥100 且 momentum≥100」，
       * 但 momentum 只要還在 100 以上就算 leading——即使它正在快速下滑。
       * 這種「山頂上的領先」是最容易套牢的位置，因此降為觀察。
       */
      if (next === 'weakening' && conf === 'high') {
        verdict = VERDICT.WATCH;
        reason = `位於「${s.quadrantLabel}」但接近轉入「弱化」（信心高），暫不優先加碼`;
      } else {
        verdict = VERDICT.FAVORED;
        reason = quad === 'leading'
          ? '領先象限：相對強度與動能同時高於基準'
          : '改善象限：相對強度仍低於基準，但動能已轉強（佈局期）';
      }
    } else if (quad === 'weakening') {
      // 已轉弱但還沒跌向落後 → 觀察；若下一步就是落後 → 迴避
      if (next === 'lagging') {
        verdict = VERDICT.AVOID;
        reason = '弱化且下一步指向落後，趨勢明確轉差';
      } else {
        verdict = VERDICT.WATCH;
        reason = '位於弱化象限但尚未跌向落後，觀察是否止穩';
      }
    } else if (quad === 'lagging') {
      // 落後版塊唯一值得看的情況：正在強力轉向改善
      if (next === 'improving' && conf === 'high') {
        verdict = VERDICT.WATCH;
        reason = '落後象限但正接近轉入「改善」（信心高），可提前留意';
      } else {
        verdict = VERDICT.AVOID;
        reason = '落後象限：相對強度與動能同時低於基準';
      }
    } else {
      verdict = VERDICT.AVOID;
      reason = '資料不足，無法判定象限';
    }

    return { ...s, verdict, verdictReason: reason };
  });
}

/**
 * 從已分類的版塊中挑出優勢版塊（依 strengthScore 排序後取前 N）。
 *
 * 注意：這裡**不再重排**——rankSectors 已排好。取前 N 是為了控制成本，
 * 不是因為第 3 名以後沒有優勢。
 */
function pickFavored(classified, topN) {
  const n = normTopN(topN);
  const favored = (classified || []).filter((s) => s.verdict === VERDICT.FAVORED);
  return { favored: favored.slice(0, n), eligibleCount: favored.length, topN: n };
}

/**
 * 階段二：依優勢版塊建立動態標的池。
 *
 * 剔除原因必須分三類，不可合併——因為三者的除錯方向完全相反：
 *   OUT_OF_UNIVERSE     非美股／中概股   → 規則性排除（母體已純化，通常 0）
 *   SECTOR_UNKNOWN      查不到版塊歸屬   → **資料管線異常**（修正 50 上限後應為 0）
 *   SECTOR_NOT_FAVORED  版塊未入選       → 策略性排除（正常結果）
 *
 * 若把 SECTOR_UNKNOWN 併進 SECTOR_NOT_FAVORED，資料管線壞掉時
 * 使用者只會看到一個大數字，完全無從發現異常。
 *
 * @param {object} opts { universe, sectorIndex, favoredSectors }
 */
function buildDynamicPool(opts) {
  const universe = Array.isArray(opts.universe) ? opts.universe : [];
  const index = opts.sectorIndex;       // Map<symbol, [{sector, weight, rank}]>
  const favored = Array.isArray(opts.favoredSectors) ? opts.favoredSectors : [];
  const favoredKeys = new Set(favored.map((s) => String(s.key).toUpperCase()));

  const members = [];
  const excludedUnknown = [];
  const excludedNotFavored = [];
  const bySector = new Map();
  /*
   * 去重必須在正規化之後做，因為 `BRK.B` 與 `BRK-B` 是同一檔，
   * 但字串不同。若只看原始字串，同一檔會進池兩次，
   * 階段三就會對它打兩倍的 upstream 請求、並在結果裡出現兩列。
   */
  const seen = new Set();

  for (const raw of universe) {
    const sym = pool.normalizeTicker(raw);
    if (!sym) continue;
    if (seen.has(sym)) continue;
    seen.add(sym);

    const list = index && index.get ? index.get(sym) : null;
    if (!list || !list.length) {
      excludedUnknown.push(sym);
      continue;
    }

    // 主場版塊：權重最高者（index 已依權重排序）
    const home = list[0];
    const sectorKey = String(home.sector || '').toUpperCase();

    if (!favoredKeys.has(sectorKey)) {
      excludedNotFavored.push({ symbol: sym, sector: sectorKey });
      continue;
    }

    if (!bySector.has(sectorKey)) bySector.set(sectorKey, []);
    bySector.get(sectorKey).push(sym);
    members.push({
      symbol: sym,
      sector: sectorKey,
      weight: home.weight,
      rankInSector: home.rank,
      // 次要歸屬：一檔可能同時在兩個 ETF（實測目前 0 筆，屬防禦性保留）
      otherSectors: list.slice(1).map((x) => x.sector),
    });
  }

  // 版塊內的權重排序（權重大的通常市值大、流動性好）
  members.sort((a, b) => (b.weight || 0) - (a.weight || 0));

  return {
    members,
    symbols: members.map((m) => m.symbol),
    bySector: Object.fromEntries([...bySector.entries()].map(([k, v]) => [k, v.length])),
    excluded: {
      sectorUnknown: {
        count: excludedUnknown.length,
        symbols: excludedUnknown,
        note: excludedUnknown.length
          ? '查不到版塊歸屬——這代表持股檔異常或上限截斷，不是「這些股票不合格」'
          : '全部母體成員皆已成功歸屬版塊',
      },
      sectorNotFavored: {
        count: excludedNotFavored.length,
        sample: excludedNotFavored.slice(0, 30),
      },
    },
    funnel: {
      universe: universe.length,
      withSector: universe.length - excludedUnknown.length,
      unknownSector: excludedUnknown.length,
      notFavored: excludedNotFavored.length,
      dynamicPool: members.length,
    },
  };
}

/**
 * 完整三階段流程 — **已停用，現在是斷路器**。
 *
 * 為什麼保留函式名與簽名而不直接刪掉：
 *   1. 呼叫端（server.js、舊測試、未來的自己）會在 require 階段就拿到
 *      一個可呼叫的函式，錯誤發生在執行期而非載入期，訊息才能帶上
 *      「該改用什麼」。若直接刪除函式，症狀會變成 `sectorFlow.buildSectorFlow
 *      is not a function` —— 那句話只說「東西不見了」，不會說「去哪」。
 *   2. 回傳一個**結構完整**的失敗物件（含 code / message / hint /
 *      migration），讓任何呼叫端都能用既有的失敗分支顯示可讀訊息，
 *      不必新增特例。
 *
 * ⚠ 這裡刻意**不計算任何東西**：不碰 datasource、不碰 sectorHoldings、
 *   不碰 pool。停用的意思是不再花上游請求與磁碟 I/O 去證明一件
 *   已經被判定為錯誤的事。
 *
 * @param {object} deps 保留簽名，不使用
 * @param {object} opts 保留簽名，不使用
 * @returns {Promise<object>} 永遠是 ok:false 的結構化失敗
 */
async function buildSectorFlow(deps, opts = {}) {
  void deps;
  void opts;

  if (DECISION_PATH_ENABLED) {
    // 到這裡代表有人把常數改成 true 但沒有把下面的實作補回來。
    // 明確拋出而不是回一個看起來正常的空結果——空結果會被誤讀成
    // 「今天沒有優勢版塊」，那是市場訊息；這是程式狀態，兩者不可混淆。
    throw new Error('DECISION_PATH_ENABLED=true 但決策路徑實作已移除，請見 lib/gate.js');
  }

  return {
    ok: false,
    disabled: true,
    stage: 'disabled',
    code: DISABLED_CODE,
    message: '版塊輪動決策路徑已停用，選股不再依版塊前置篩選',
    hint: '請改用一般篩選（不勾「版塊輪動前置」）。版塊資訊已改為後置去重標籤，'
      + '仍會出現在結果的「所屬版塊」欄，但不再決定誰能進池。',
    /*
     * migration 是給前端與運維看的「去哪裡找替代品」。
     * 停用一個功能最怕的是使用者找不到它去哪裡了：他只會看到
     * 「不能用了」，然後開始懷疑整站壞掉。
     */
    migration: {
      screening: 'GET /api/screen（不帶 sectorFlow 參數），由 Gate + 五因子評分排序',
      sectorView: 'GET /api/rrg、GET /api/rrg/treemap、GET /api/sector-macro-ai（純展示，不影響選股）',
      dedup: '結果中的 sectorDiversify 欄位（同 GICS 版塊最多 1 檔）',
    },
  };
}

module.exports = {
  /*
   * 決策路徑的狀態必須匯出，不能只是模組內部常數。
   * 理由：前端要據此決定「還要不要顯示版塊前置的勾選框」，
   * server 要據此決定「收到 sectorFlow=1 時回 410 還是照跑」，
   * 測試要據此斷言「這條路真的關了」。三者若各自寫死 false，
   * 就等於有三份真相，改一次要改三個地方。
   */
  DECISION_PATH_ENABLED,
  DISABLED_CODE,
  VERDICT,
  DEFAULT_TOP_N,
  MAX_TOP_N,
  FAVORED_QUADRANTS,
  normTopN,
  classifySectors,
  pickFavored,
  buildDynamicPool,
  buildSectorFlow,
};
