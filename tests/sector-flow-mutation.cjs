#!/usr/bin/env node
'use strict';

/**
 * 變異測試：證明選股流程的斷言真的會失敗
 *
 * 為什麼需要這一支（而不是「單元測試綠了就算」）：
 *   這條流程的核心斷言都是「某種情況下應該淘汰／應該去重」。這類斷言
 *   有一個非常隱蔽的假通過方式：如果實作根本**沒有讀那個條件**，而預設
 *   行為剛好等於斷言期望的結果，測試就會永遠綠。
 *
 *   本次重構中最真實的例子：
 *     `isFinite(null) === true` —— 缺值的股票不會走「缺值」分支，
 *     而是走「數值太低」分支。結論（淘汰）碰巧一樣，所以任何只斷言
 *     「被淘汰」的測試都會綠。只有斷言**淘汰代碼**（noAdtv vs adtv）
 *     才抓得到。
 *
 *   另一個：`diversifySector: true` 被字串比對解析成 false。
 *     HTTP 路徑（'1'）完全正常，只有程式內部呼叫受影響，
 *     於是「去重有沒有生效」在端到端測試裡看不出來。
 *
 * 每個變異都會：備份 → 改壞 → 跑測試 → 還原 → 檢查結果。
 * 還原一律在 finally 裡做，避免中途崩潰留下壞掉的檔案。
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const sleepSab = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms) {
  Atomics.wait(sleepSab, 0, 0, ms);
}

/**
 * Windows 上短時間連續寫檔偶爾會遇到防毒／索引器短暫鎖檔，
 * 噴出 UNKNOWN / EPERM / EBUSY / EACCES。加上短退避重試，
 * 避免變異測試因為系統檔案鎖而假失敗或無法還原。
 */
function writeFileSafe(filePath, content, encoding = 'utf8') {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), encoding);
  let lastErr = null;
  for (let attempt = 0; attempt < 12; attempt++) {
    let fd = null;
    try {
      fd = fs.openSync(filePath, 'w');
      let written = 0;
      while (written < buf.length) {
        written += fs.writeSync(fd, buf, written, buf.length - written);
      }
      fs.closeSync(fd);
      fd = null;
      return;
    } catch (e) {
      lastErr = e;
      if (fd !== null) {
        try { fs.closeSync(fd); } catch {}
      }
      if (!e || !['UNKNOWN', 'EPERM', 'EBUSY', 'EACCES'].includes(e.code)) {
        throw e;
      }
      sleepSync(25 + attempt * 20);
    }
  }
  throw lastErr;
}

const ROOT = path.join(__dirname, '..');
const GATE = path.join(ROOT, 'lib', 'gate.js');
const SCREENER = path.join(ROOT, 'lib', 'screener.js');
const FLOW = path.join(ROOT, 'lib', 'sector-flow.js');
const SCHEDULER = path.join(ROOT, 'lib', 'scheduler.js');
const TRACKER_JOB = path.join(ROOT, 'lib', 'tracker-job.js');

const SUITES = [
  path.join(ROOT, 'tests', 'gate-unit.cjs'),
  path.join(ROOT, 'tests', 'sector-flow-unit.cjs'),
  path.join(ROOT, 'tests', 'sector-flow-integration.cjs'),
  /*
   * tracker-job-paths 必須在這裡，不能只在 test:all 裡。
   *
   * 它驗的是 tracker-job 的路徑覆寫。那種程式的典型錯誤是「把
   * resolveX() 改回常數」—— 編譯得過、跑起來也不報錯，只是所有
   * 呼叫端突然共用同一個真實目錄。不加進 SUITES 的話，那類變異
   * 永遠不會被這支變異測試捕捉到。
   */
  path.join(ROOT, 'tests', 'tracker-job-paths.cjs'),
  /*
   * fx-clock-gap 必須在這裡。
   *
   * 它驗的是 G4/G5 的幣別換算與 lastBarOpen 的收盤判定——兩者都是
   * 「改壞了不會報錯」的類型：
   *   · 匯率退化成 1:1 → 港股均額高估 7.8 倍，港股看起來特別好交易
   *   · 收盤判定退化成 UTC 同日 → 港股/A 股/歐股全被 G3 剔除
   * 把這支放進 SUITES，那兩類回歸才會被變異測試抓到。
   */
  path.join(ROOT, 'tests', 'fx-clock-gap-unit.cjs'),
];

/**
 * 跑所有相關測試。
 *
 * 為什麼單元與整合都要跑：有些變異只在「整條流程真的串起來」時才露破綻。
 * 例如「帳本讀 rows 而不是 picks」，單元測試裡根本沒有 tracker，
 * 跑一萬次都不會紅。
 */
function runTest() {
  const outs = [];
  let ok = true;
  for (const file of SUITES) {
    const r = spawnSync(process.execPath, [file], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 240000,
      maxBuffer: 20 * 1024 * 1024,
    });
    if (r.status !== 0) ok = false;
    outs.push(String(r.stdout || '') + String(r.stderr || ''));
  }
  return { ok, out: outs.join('\n') };
}

function counts(out) {
  // 兩支測試各有一行「N 通過 / M 失敗」，必須累加，否則只看到其中一支
  const all = [...String(out || '').matchAll(/(\d+)\s*通過\s*\/\s*(\d+)\s*失敗/g)];
  if (!all.length) return null;
  return all.reduce(
    (acc, m) => ({ pass: acc.pass + Number(m[1]), fail: acc.fail + Number(m[2]) }),
    { pass: 0, fail: 0 }
  );
}

const mutations = [];

/** 把 

 統一成 
，讓變異目標不受檔案行尾風格影響 */
const lf = (s) => String(s).replace(/\r\n/g, '\n');

/**
 * 檔案層級的變異：整段字串替換（必須恰好命中，否則視為目標漂移）
 *
 * ── 為什麼要先把行尾正規化 ──────────────────────────────
 * 專案裡有些檔案是 CRLF（Windows 上編輯過的），有些是 LF。
 * 變異目標若用 `\n` 寫死，對 CRLF 的檔案永遠匹配不到，
 * 於是那一條變異會「套用失敗」而不是「未被捕捉」—— 兩者的
 * 意義差很多：前者是測試工具壞了，後者是斷言無效。
 * 混淆這兩者會讓人去改斷言（其實沒問題），而放過真正該修的
 * 工具問題。
 *
 * 寫回時保留原始檔案的行尾風格，否則還原後整份檔案會顯示成
 * 「全部改過」，讓 diff 變得無法閱讀。
 */
function fileMutation(label, file, from, to) {
  mutations.push({
    label,
    apply() {
      const orig = fs.readFileSync(file, 'utf8');
      const crlf = orig.includes('\r\n');
      // 目標與替換都先正規化成 LF，再在 LF 化的原文上替換
      const norm = crlf ? lf(orig) : orig;
      const f = lf(from);
      const t = lf(to);
      if (!norm.includes(f)) throw new Error(`找不到替換目標：${f.slice(0, 70)}`);
      const next = norm.replace(f, t);
      // 還原成原本的行尾風格
      const out = crlf ? next.replace(/\n/g, '\r\n') : next;
      writeFileSafe(file, out, 'utf8');
      return () => writeFileSafe(file, orig, 'utf8');
    },
  });
}

/* ============================================================
   1. Gate 的 fail-closed 與歸因
   ============================================================ */

/* 流動性缺值改為放行（回到舊版的 fail-open）
 *
 * 2026-12 修正後的目標字串：
 *   G5 的 `if (adtv == null)` 已改寫成 `else if (adtv == null)`，
 *   因為前面多了 noFx 分支（匯率取不到時的獨立歸因）。
 *   變異目標必須跟著改，否則這條保護會靜默失效——
 *   而它正是「最不該放行的一批」的唯一防線。
 */
fileMutation(
  '缺均額時放行（fail-open 回歸）',
  GATE,
  "  } else if (adtv == null) {",
  "  } else if (false) {"
);

/* 缺值的股票被記成「數值太低」而不是「缺值」 */
fileMutation(
  '流動性缺值歸因錯誤（noAdtv → adtv）',
  GATE,
  "    if (price != null) fail('noAdtv', '無法計算 20 日均額（缺均量）');",
  "    if (price != null) fail('adtv', '無法計算 20 日均額（缺均量）');"
);

/* G6 移除後，原本的「缺量時重複記 avgVol」變異已無意義（avgVol 不再是門檻）。
 *
 * 改用同一語意的新防線：**匯率缺值必須 fail-closed，不能退化成 1:1**。
 * 這是 G4/G5 接入 fx.js 時最危險的回歸方向——把 null 當成 1，
 * 港幣標的會高估 7.8 倍，而且完全不會報錯。
 *
 * 變異點必須打在 `rateFor()` 的 `if (r == null) return null;`。
 * 一開始打在 `else if (fxRate === null) adtv = adtvLocal;` 是無效的：
 * 那行之後接著 `if (fxMissing && adtvLocal != null) { fail('noFx', ...) }`，
 * 該分支先命中、`adtv` 完全不被讀取，改成 null 或 adtvLocal 行為相同
 * ——這是等價變異（equivalent mutant），任何斷言都抓不到，
 * 報成「未被捕捉」會讓人去改本來就正確的斷言。
 */
fileMutation(
  '匯率缺值當成 1:1（非美元標的均額與價格高估數倍）',
  GATE,
  "  const r = fxRates[cur];\n  if (r == null) return null;",
  "  const r = fxRates[cur];\n  if (r == null) return 1;"
);

/* G1 用 isFinite(null) 的舊寫法 → 缺值歸因成「根數不足」 */
fileMutation(
  'K 線缺值歸因錯誤（noBars → bars）',
  GATE,
  "  const bars = num(row.bars);\n  if (bars == null) {\n    fail('noBars', '缺少 K 線根數');",
  "  const bars = row.bars;\n  if (!isFinite(bars)) {\n    fail('bars', '缺少 K 線根數');"
);

/* 價格門檻失效
 *
 * 2026-12 修正後的目標字串：G4 已改寫成先換算成美元再比門檻，
 * 所以 `price < g.minPrice` 變成 `priceUsd < g.minPrice`。
 * 變異改為「不換算就比」——這正是修正前的真實 bug，
 * 比單純讓條件失效更能測出這個修正有沒有被回退。
 */
fileMutation(
  '價格下限用原幣比美元（修正前的真實 bug）',
  GATE,
  "    if (priceUsd < g.minPrice) {",
  "    if (price < g.minPrice) {"
);

/* 未完成 K 線放行（指標無法重現） */
fileMutation(
  '未收盤 K 線不再排除',
  GATE,
  "  if (g.dropOpenBar && row.lastBarOpen === true) {",
  "  if (false) {"
);

/* Stage 2 閘門整體失效 */
fileMutation(
  'Stage 2 趨勢結構不再是閘門',
  GATE,
  "  if (g.requireStage2) {",
  "  if (false) {"
);

/* Stage 2 只剩一條：其餘六條失效
 *
 * 2026-12 修正：G9 的六條檢查重構成 chk(ok, label, key) 之後，
 * 原本的 "if (!t.aboveMa150) {...}" 字串已不存在，這條變異因此
 * 「找不到替換目標」——而變異工具把這視為**該變異未被捕捉**，
 * 於是在報告裡看起來像「有斷言失效」，實際上是變異沒套上去。
 *
 * 這個區分很重要：變異「套不上」與變異「套上了但沒被抓到」是兩件事，
 * 前者是工具與原始碼脫節（測試本身可能還好好的），後者才是斷言無效。
 * 為了讓這個訊號不再模糊，改成對 chk 的呼叫做變異：把 aboveMa150
 * 那一行的布林參數恆定為 true，等同「這一條不再檢查」。
 */
fileMutation(
  'Stage 2 只檢查 200 日均線（其餘條件失效）',
  GATE,
  "      chk(t.aboveMa150, '價格未站上 150 日均線', 'aboveMa150');",
  "      chk(true, '價格未站上 150 日均線', 'aboveMa150');"
);

/* ============================================================
   2. 五因子評分
   ============================================================ */

/* RS 權重歸零（分數只剩技術面） */
fileMutation(
  'RS 相對強度權重歸零',
  GATE,
  "    push('rs', '相對強度', Math.max(0, Math.min(1, rsPct / 100)), WEIGHTS.rs,",
  "    push('rs', '相對強度', 0, WEIGHTS.rs,"
);

/* 流動性缺值給中間分（假裝「它還不錯」）
 *
 * 2026-12 修正：這裡多了一層「匯率取不到」的分支，訊息因此變成三元式。
 * 變異目標改為 push 的第三個參數（分數本身），用比較寬鬆但等價的方式定位：
 * 把「缺值給 0 分」改成「缺值給 1 分」。
 * 若只認舊的一行字串，這條保護會因為文案改變而靜默失效。
 */
fileMutation(
  '流動性缺值給滿分（缺資料假裝很好）',
  GATE,
  "    push('liquidity', '流動性', 0, WEIGHTS.liquidity,",
  "    push('liquidity', '流動性', 1, WEIGHTS.liquidity,"
);

/* RVOL 極端量不再扣分（事件日被當成最佳標的） */
fileMutation(
  '極端量不再衰減（事件日拿到滿分）',
  GATE,
  "  } else if (rvol > 5) {",
  "  } else if (false) {"
);

/*
 * 進場位置改回對稱（跌破均線與站上均線同分）。
 *
 * ── 為什麼這條變異要重寫 ──────────────────────────────────
 * 舊版變異是「拿掉 Math.abs()」，因為舊實作真的用
 * `Math.abs(distMa20Atr)` 做對稱評分。
 *
 * 2026-11 起 entry 因子改成非對稱：跌破均線直接壓到 ≤0.3，
 * 站上則依距離分段。所以「拿掉絕對值」這個變異已經沒有目標，
 * 但它想抓的那個錯誤**仍然可能發生**——只是形式變成
 * 「把負值那一段的分支刪掉，讓它掉進站上的計分公式」。
 *
 * 那會讓一檔跌破均線 2 ATR 的股票拿到 0.75 分（幾乎滿分），
 * 也就是把「趨勢已壞」當成「最好的回檔買點」。
 * 這是最危險的一種反向評分，所以變異必須針對新的分支點。
 */
fileMutation(
  '跌破均線不再扣分（趨勢已壞卻拿高分）',
  GATE,
  '    if (d < 0) {',
  '    if (false) {'
);

/* ============================================================
   3. 版塊去重
   ============================================================ */

/* 去重完全失效 */
fileMutation(
  '版塊去重不再排除同版塊（風險押兩次）',
  GATE,
  "    if (usedSectors.has(sec)) {",
  "    if (false) {"
);

/* 去重過度觸發：任何非第一檔都跳過 */
fileMutation(
  '去重過度觸發（永遠只回 1 檔）',
  GATE,
  "    if (usedSectors.has(sec)) {",
  "    if (picked.length > 0 || usedSectors.has(sec)) {"
);

/* conflict 永遠 false（使用者看不到去重發生過） */
fileMutation(
  'conflict 永遠 false（去重生效卻不報告）',
  GATE,
  "        conflict = true;\n        skipped.push(",
  "        skipped.push("
);

/* 名稱清單只算已用版塊，不算被跳過的 */
fileMutation(
  '去重說明不再列出被跳過的股票',
  GATE,
  "    note = `已按版塊去重：${skipped.map((s) => `${s.symbol}（同屬 ${s.sector}）`).join('、')} 順延，`",
  "    note = `已按版塊去重：順延，`"
);

/* 沒有版塊的列被丟掉（覆蓋率不足時靜默減少名單） */
fileMutation(
  '無版塊的列被丟棄而不是保留',
  GATE,
  "    if (!sec) {\n      if (picked.length < n) picked.push(row);\n      continue;\n    }",
  "    if (!sec) {\n      continue;\n    }"
);

/* ============================================================
   4. rows / picks 兩份名單的契約
   ============================================================ */

/* rows 被誤設為去重後的 picks（使用者在畫面只看得到 topN 檔） */
fileMutation(
  'rows 被誤設為 picks（排行榜被截成 topN）',
  SCREENER,
  "    rows: limited,",
  "    rows: div.picked,"
);

/* picks 未經去重（等於 rows 的前 topN 檔） */
fileMutation(
  'picks 未去重（直接取前 topN）',
  SCREENER,
  "    picks: div.picked,",
  "    picks: limited.slice(0, topN),"
);

/* 統計數字與實際名單脫節 */
fileMutation(
  'stats.returned 回報去重後長度（與 rows 不符）',
  SCREENER,
  "      returned: limited.length,",
  "      returned: div.picked.length,"
);

/* ============================================================
   5. 漏斗與版塊標籤
   ============================================================ */

/* 漏斗不再統計淘汰原因 */
fileMutation(
  '漏斗 byCode 永遠空（無法看出卡在哪一關）',
  SCREENER,
  "      for (const c of (e.codes || [])) byCode[c] = (byCode[c] || 0) + 1;",
  "      void e;"
);

/* 漏斗把「通過 Gate」與「總分及格」混成一個數字 */
fileMutation(
  'passedGate 誤用 survived（資格與評分混為一談）',
  SCREENER,
  "      passedGate: rows.length,",
  "      passedGate: sorted.length,"
);

/* 存活率改用通過評分的檔數（校準方向被誤導） */
fileMutation(
  '存活率用 survived 當分子（校準方向被誤導）',
  SCREENER,
  "      survivalRate: total ? +((rows.length / total) * 100).toFixed(1) : null,",
  "      survivalRate: total ? +((sorted.length / total) * 100).toFixed(1) : null,"
);

/* 版塊標籤注入失效（去重靜默失效） */
fileMutation(
  '版塊標籤注入失效（去重無從發生）',
  SCREENER,
  "      r.sectorSource = 'pool';",
  "      r.sectorSource = 'pool'; r.sector = null;"
);

/* sectorUntagged 不再計數（覆蓋率破洞被掩蓋） */
fileMutation(
  'sectorUntagged 永遠 0（覆蓋率破洞被掩蓋）',
  SCREENER,
  "      sectorUntagged += 1;",
  "      void 0;"
);

/* ============================================================
   6. 布林參數解析（本次修掉的實際 bug）
   ============================================================ */

/* 回到字串比對（程式內部傳 true 會變成 false） */
fileMutation(
  '布林參數回到字串比對（內部呼叫 true 被當成 false）',
  SCREENER,
  "    if (typeof v === 'boolean') return v;",
  "    if (typeof v === 'boolean') return v === 'true';"
);

/* 無法辨識的字串被當成 false 而不是「不覆寫」
 *
 * 目標字串取「return null;」加上後面緊接的「};」與呼叫端的判空，
 * 不用行內註解定位——註解會被改寫，程式碼不會，
 * 用註解當錨點會讓變異在下次整理註解時突然「找不到目標」。
 */
fileMutation(
  '無法辨識的布林字串被當成 false',
  SCREENER,
  "    return null;\n  };",
  "    return false;\n  };"
);

/* ============================================================
   7. scheduler 漏斗日誌
   ============================================================ */

/* 漏斗不寫進 payload（隔天無從診斷） */
fileMutation(
  'buildFunnelLog 回 null（漏斗日誌消失）',
  SCHEDULER,
  "  const f = stats && stats.funnel;\n  if (!f) return null;",
  "  const f = stats && stats.funnel;\n  if (f) return null;"
);

/* 日誌行漏掉淘汰原因（無法 grep） */
fileMutation(
  '日誌行漏掉淘汰原因（無法 grep 統計）',
  SCHEDULER,
  "    + `${top ? `｜主因 ${top}` : ''}`",
  "    + ''"
);

/* 失敗時回空字串（排程沒觸發與跑過失敗無法分辨） */
fileMutation(
  '篩選失敗時日誌無內容（無法分辨未觸發 vs 失敗）',
  SCHEDULER,
  "    return `[scheduler] ${key} 漏斗：無資料（${payload.ok ? 'screen 未回傳 stats' : 'screen 失敗'}）`",
  "    return '';"
);

/* ============================================================
   8. 帳本讀 picks（去重必須在帳本生效）
   ============================================================ */

/* 帳本改回只讀 rows（去重只在畫面生效） */
fileMutation(
  '帳本只讀 rows（去重不在帳本生效）',
  TRACKER_JOB,
  "        const candidates = (picks && picks.length) ? picks : rows;",
  "        const candidates = rows;"
);

/* 移除 rows 的 fallback（歷史檔案全部變成空清單） */
fileMutation(
  '移除 rows fallback（歷史檔案無法回溯）',
  TRACKER_JOB,
  "        const candidates = (picks && picks.length) ? picks : rows;",
  "        const candidates = (picks && picks.length) ? picks : null;"
);

/* picks 為空陣列時不退回 rows（該日從帳本消失） */
fileMutation(
  '空 picks 不退回 rows（該日從帳本消失）',
  TRACKER_JOB,
  "        const candidates = (picks && picks.length) ? picks : rows;",
  "        const candidates = picks || rows;"
);

/* 處理過的日期不記錄 —— 兩個呼叫點都要失效才測得出來。
   只關掉其中一個，另一條路徑仍會寫入 processedPickDates，
   pendingDates() 看起來正常，於是「漏記」被掩蓋。 */
/*
 * ── 為什麼這裡只留一個變異 ────────────────────────────────
 *
 * markProcessed 有兩個呼叫點：① 空清單路徑、② addPicks 之後。
 * 我原本兩個都做變異，但 ① 單獨失效時**沒有任何可觀察的行為改變**：
 *
 *   空清單路徑不寫 processedPickDates → 下輪 pendingDates() 仍會列出
 *   該日期 → 再次讀到同一份空清單 → 走空清單分支 → inserted 0。
 *   結果與「標記已處理」完全相同（都是 0 筆）。唯一的差別是每輪
 *   多讀一次 JSON 檔，而那不是任何斷言該管的行為。
 *
 * 也就是說 ① 的 markProcessed 是一項**成本優化**（省掉重複讀檔），
 * 而不是正確性保證。變異測試的價值在於證明「斷言抓得到真正的錯」；
 * 對一個不改變結果的分支窮追不捨，只會讓這一支愈來愈慢，
 * 而不會提高任何信心。
 *
 * ② 才是正確性所在：沒有它，非空的清單會每輪重複 addPicks，
 * 而 addPicks 的同日去重只看 id —— 記錄被 update() 結案之後
 * 就擋不住了。那個變異已被捕捉。
 */fileMutation(
  '不記錄 processedPickDates（addPicks 路徑）',
  TRACKER_JOB,
  "        tracker.markProcessed(key);\n        added.push(...out.inserted);",
  "        added.push(...out.inserted);"
);

/* ============================================================
   9. tracker-job 的路徑覆寫（測試隔離的前提）
   ============================================================ */

/*
 * 這兩個變異重現的是「修復前的樣子」：把 resolveX() 換回寫死的常數。
 *
 * 為什麼值得兩條變異而不是一條：
 *   兩者造成的症狀完全不同。picksDir 失守會讓帳本被歷史資料回填
 *   （畫面多出十幾列）；stateFile 失守則是節流狀態共用（測試結果
 *   取決於上一次跑的時間）。它們是兩個獨立的破口，修好一個不代表
 *   另一個也在。
 *
 * 而且要分別捕捉才看得出「其中一個被改回去」——合併成一條的話，
 * 只有兩者同時壞掉才會紅。
 */
fileMutation(
  'picksDir 改回寫死常數（測試會被真實歷史回填）',
  TRACKER_JOB,
  '  const picksDir = opts.picksDir || resolvePicksDir();',
  '  const picksDir = opts.picksDir || PICKS_DIR;'
);

fileMutation(
  'stateFile 改回寫死常數（節流狀態跨測試共用）',
  TRACKER_JOB,
  '  const stateFile = opts.stateFile === undefined ? resolveStateFile() : opts.stateFile;',
  '  const stateFile = opts.stateFile === undefined ? STATE_FILE : opts.stateFile;'
);

/* ============================================================
   10. 決策路徑的斷路器
   ============================================================ */
/* 開關被改成 true（會走進已移除的實作） */
fileMutation(
  '決策路徑開關被打開（走進已移除的實作）',
  FLOW,
  'const DECISION_PATH_ENABLED = false;',
  'const DECISION_PATH_ENABLED = true;'
);

/* 斷路器改回「回空清單假裝成功」 */
fileMutation(
  '斷路器回 ok:true 空清單（使用者以為今天沒標的）',
  FLOW,
  "    ok: false,\n    disabled: true,\n    stage: 'disabled',",
  "    ok: true,\n    disabled: true,\n    stage: 'disabled',"
);

/* 移除遷移說明（舊呼叫端無從修改） */
fileMutation(
  '移除遷移對照（舊呼叫端無從修改）',
  FLOW,
  '    migration: {',
  '    migration: null, _unused: {'
);

console.log('\n=== 變異測試：選股流程（Gate + 五因子 + 去重）===\n');

/*
 * ── 進行中標記（跨行程的還原保證）───────────────────────────
 *
 * 這裡的 `finally { restore() }` 曾經失效過一次，而且是無聲的。
 *
 * 實際經過：整包測試在 600 秒上限下被 SIGTERM 砍斷，當時
 * `lib/gate.js` 的 `if (d < 0) {` 正被改成 `if (false) {`。
 * finally 沒有機會執行，於是工作區留著改壞的檔案。
 * 我接著在背景重跑整包 —— 那一輪**把壞檔讀成「原始檔」**，
 * 還原時忠實地寫回了壞版本，錯誤就這樣被固化。
 *
 * 症狀只有 gate-unit 的 H5 一條紅線：跌破均線的股票拿 15.5 分，
 * 高於貼近均線的 14.5 分。若當時把它當成「斷言寫錯」去改斷言，
 * 這個 bug 就會以「跌破均線不扣分」的形式活進正式環境 ——
 * 它不拋錯，只會讓選股結果靜默變差。
 *
 * 所以：動手前寫標記，正常收尾才刪。標記還在就代表上一輪沒收乾淨，
 * 直接拒絕執行，不要在不可信的基准上做變異。
 */
const fsM = require('fs');
const pathM = require('path');
const MARK = pathM.join(__dirname, '.mutation-inflight');
if (fsM.existsSync(MARK)) {
  console.log('✗ 發現殘留的進行中標記 tests/.mutation-inflight');
  console.log('  上一輪變異測試沒有正常結束，原始碼可能停在改壞的狀態。');
  console.log('  請先確認：git diff lib/ public/');
  process.exit(1);
}
fsM.writeFileSync(MARK, `sector-flow-mutation started ${new Date().toISOString()}\n`, 'utf8');
const clearMark = () => { try { fsM.unlinkSync(MARK); } catch {} };
process.on('exit', clearMark);
process.on('SIGINT', () => { clearMark(); process.exit(130); });
process.on('SIGTERM', () => { clearMark(); process.exit(143); });

const baseline = runTest();
const baseCounts = counts(baseline.out);
if (!baseline.ok) {
  console.log('✗ 基準測試未通過，無法進行變異測試');
  console.log(baseline.out.split('\n').slice(-25).join('\n'));
  process.exit(1);
}
console.log(`基準：${baseCounts.pass} 通過 / ${baseCounts.fail} 失敗\n`);

let caught = 0;
const missed = [];

for (const m of mutations) {
  let restore = null;
  try {
    restore = m.apply();
    const res = runTest();
    if (res.ok) {
      missed.push(m.label);
      console.log(`  ✗ 未捕捉：${m.label}`);
    } else {
      caught++;
      const c = counts(res.out);
      const detail = c ? `（${c.pass} 通過 / ${c.fail} 失敗）` : '';
      console.log(`  ✓ 已捕捉：${m.label} ${detail}`);
    }
  } catch (e) {
    missed.push(`${m.label}（套用變異時出錯：${e.message}）`);
    console.log(`  ! 套用失敗：${m.label} — ${e.message}`);
  } finally {
    if (restore) restore();
  }
}

// 還原後必須回到全綠，否則代表還原不完整
const after = runTest();
const afterCounts = counts(after.out);
console.log(`\n還原後：${afterCounts ? afterCounts.pass : '?'} 通過 / ${afterCounts ? afterCounts.fail : '?'} 失敗`);
if (!after.ok) {
  console.log('✗ 還原後測試未通過 —— 變異未完全還原，請檢查工作區');
  process.exit(1);
}

console.log(`\n=== 變異測試結果：捕捉 ${caught} / ${mutations.length} ===\n`);
if (missed.length) {
  console.log('未被捕捉的變異（代表對應斷言無效）：');
  missed.forEach((x) => console.log('  - ' + x));
  process.exit(1);
}
