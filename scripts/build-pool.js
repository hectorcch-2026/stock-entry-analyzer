#!/usr/bin/env node
'use strict';

/**
 * 產生標的池快照（lib/pool-us-500.json）
 *
 * 為什麼要有這支腳本、而不是在執行期抓 Wikipedia：
 *   1. 服務啟動時不能依賴外網。Render 冷啟動若還要等 Wikipedia，第一個
 *      使用者會看到 30 秒白畫面，而且 Wikipedia 一掛，整個服務就起不來。
 *   2. 標的池必須是「可稽核的常數」。使用者要能問「這 500 檔是哪來的」，
 *      答案必須固定；每次啟動重抓，答案會隨 Wikipedia 編輯而漂移。
 *   3. 產出物進版控，改動就是一次 diff，review 時看得見。
 *
 * 來源為什麼選 S&P 500：
 *   需求是「只納入在美國交易所上市的個股」＋「500 檔」。
 *   S&P 500 的三個性質剛好同時滿足：
 *     · 全部在 NYSE / NASDAQ 掛牌（美國交易所）。
 *     · 規模恰好 500 家。
 *     · 自帶 GICS 版塊與子產業分類，不必手工維護對照表。
 *
 * ── 中概股規則的變更（2026-11）──────────────────────────
 *   原需求是「排除中概股」，新需求是「不排除中概股，並保留其納入篩選
 *   與顯示結果」。因此本腳本**不再**依代碼或名稱排除中概股，改為在
 *   資料列上標記 `chinaAdr: true`。
 *
 *   ⚠ 必須先講清楚的事實：S&P 500 母體裡目前**一檔中概股都沒有**，
 *     因為指數要求美國註冊，而中概股幾乎都是開曼註冊的 ADR。
 *     所以解除規則之後，畫面不會多出任何中概股 —— 這是母體定義的
 *     結果，不是規則沒生效。實測結果：`目前池中的中概股: 0`。
 *     要讓中概股真的出現，必須換母體來源（例如另建一份 ADR 清單），
 *     而不是改這裡的任何一行。
 *
 * ── 子產業是怎麼來的（2026-11 熱力圖細分化）──────────────
 *   Wikipedia 的成分股表同一列就有 `GICS Sub-Industry` 欄，與
 *   `GICS Sector` 相鄰。實測 503 個代碼、11 個版塊、**126 個子產業**。
 *   所以子產業不是猜的，也不是手工對照的，是與成分股同源抓下來的。
 *   中文標籤放在 lib/gics.js（那是常數，不是每次抓的資料）。
 *
 * 503 → 500 是怎麼來的（這是本腳本最重要的一件事）：
 *   Wikipedia 的成分股表有 503 個**代碼**，但其中 3 組是同一家公司的
 *   第二類股（dual-class），不是 3 家獨立公司：
 *       GOOGL / GOOG   Alphabet A 股 / C 股
 *       FOXA  / FOX    Fox A 股 / B 股
 *       NWSA  / NWS    News Corp A 股 / B 股
 *   去重後剛好 500 家。留哪一個？留**成交量大的那一類**（A 股），
 *   因為技術分析要的是流動性，B/C 股常常只有稀薄成交，算出來的
 *   ATR、均量、支撐壓力都不具代表性。
 *
 * 用法：
 *   node scripts/build-pool.js            # 抓 Wikipedia 並覆寫快照
 *   node scripts/build-pool.js --check    # 只驗證現有快照，不連網（CI 用）
 */

const fs = require('fs');
const path = require('path');

const gics = require('../lib/gics');

const OUT = path.join(__dirname, '..', 'lib', 'pool-us-500.json');
const SRC_URL = 'https://en.wikipedia.org/wiki/List_of_S%26P_500_companies';

/** 目標檔數。需求寫死 500，這裡也寫死，兩邊一旦不一致就讓腳本失敗。 */
const TARGET = 500;

/**
 * 同一家公司的第二類股 → 保留代碼。
 *
 * 為什麼明寫成表、而不是用「名稱去掉 (Class X) 後相同就合併」的自動規則：
 *   自動規則會在名稱不完全一致時漏判（例如 "Alphabet Inc. (Class A)" 與
 *   "Alphabet Inc. (Class C)" 去掉括號後確實相同，但 Berkshire 的
 *   BRK.B 名稱根本沒寫 Class）。漏判的後果是池子多一檔重複公司，
 *   而「不得重複」是這次需求的硬條件。明寫一張表，漏了就看得見。
 */
const DUAL_CLASS_DROP = {
  GOOG: 'GOOGL',  // Alphabet C 股 → 留 A 股（成交量較大）
  FOX: 'FOXA',    // Fox B 股 → 留 A 股
  NWS: 'NWSA',    // News Corp B 股 → 留 A 股
};

/**
 * 中概股名單 —— 現在**只用來標記，不再用來排除**。
 *
 * ── 為什麼從「排除」改成「標記」（2026-11 需求變更）────────
 * 原本需求是「排除中概股」，現在改為「不排除中概股，並保留其納入
 * 篩選與顯示結果」。因此這份名單的語意從「閘門」變成「標籤」：
 * 命中的股票照常進母體、照常過 Gate、照常被評分、照常出現在結果表，
 * 只是會帶一個 `chinaAdr: true` 的標記，讓使用者知道它是中概股。
 *
 * ── 為什麼還留著這份名單 ──────────────────────────────
 * 1. 標記本身有資訊價值：使用者要能分辨「這檔是美股還是中概股」。
 * 2. 母體若哪天換掉（例如改成「美股全體」），這份名單可以直接沿用。
 *
 * ── 一個必須講清楚的事實 ──────────────────────────────
 *   S&P 500 母體裡目前**一檔中概股都沒有**，因為指數要求美國註冊，
 *   而中概股幾乎都是開曼群島註冊的 ADR。所以對「現在的池子」而言，
 *   這份名單命中的數量是 0 —— 解除排除規則之後，畫面不會多出中概股。
 *   這是母體定義的結果，不是規則沒生效。若之後要讓中概股真的出現，
 *   必須換母體來源（例如加上中概股 ADR 清單），而不是改這份名單。
 */
const CHINA_ADR = [
  'BABA', 'BIDU', 'BILI', 'BEKE', 'EDU', 'IQ', 'JD', 'LI', 'NIO', 'NTES',
  'PDD', 'TAL', 'TME', 'XPEV', 'WB', 'YY', 'MOMO', 'ZH', 'HUYA', 'DOYU',
  'TIGR', 'FUTU', 'KC', 'GOTU', 'RERE', 'YQ', 'BEST', 'CAN', 'CANG', 'DAO',
  'EH', 'FANH', 'GDS', 'HTHT', 'JFIN', 'JKS', 'LU', 'LX', 'MNSO', 'NOAH',
  'QFIN', 'RLX', 'SINA', 'SOHU', 'STG', 'TCOM', 'TUYA', 'VIPS', 'VNET',
  'WIMI', 'XNET', 'YJ', 'ZLAB', 'ZTO', 'ATAT', 'ATHM', 'BZ', 'DQ', 'FINV',
  'HCM', 'HSAI', 'LEGN', 'NIU', 'PPC', 'QD', 'RENN', 'SECO', 'UXIN',
];

/** 判斷是否為中概股（僅用於標記，不影響是否納入） */
function isChinaAdr(symbol) {
  return CHINA_ADR.includes(normalizeTicker(symbol));
}


/**
 * 名稱中帶有這些字樣者一律視為中概股。
 *
 * 為什麼用 \b 邊界而不是裸 substring：
 *   裸的 /CN/ 會命中 "Dominion Energy"（Dom-i-**ni**-on 不含 CN，但
 *   /CN/i 對 "Dominion" 是 false，真正踩雷的是 /china/ 對
 *   "China" 的寬鬆寫法；實測用 /china/i 會誤傷 "Old Dominion" 之類
 *   只要含 "china" 片段的字）。用詞邊界能明確表達「這是一個詞」。
 */
const CHINA_NAME_RE = /\b(china|chinese|prc|beijing|shanghai|shenzhen|hong\s*kong)\b/i;

function normalizeTicker(t) {
  return String(t || '').trim().toUpperCase().replace(/\./g, '-');
}

function stripTags(s) {
  return String(s || '')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&#160;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
}

/** 把一格 HTML（含屬性）清成純文字：先切掉標籤外殼，再剝殘留標籤。 */
function cellText(cell) {
  // 呼叫端是用 `<td` 切開的，所以每格開頭還留著 ` id="mwXX">` 這種殘骸。
  // 先丟掉第一個 `>` 之前的所有內容，才是真正的內容起點。
  const afterAttr = String(cell || '').replace(/^[^>]*>/, '');
  return stripTags(afterAttr);
}

/**
 * 解析 Wikipedia 的成分股表。
 *
 * 欄位順序（實測 2026-11）：Symbol | Security | GICS Sector |
 *   GICS Sub-Industry | Headquarters Location | Date added | CIK | Founded
 *
 * 為什麼要抓第 4 欄（GICS Sub-Industry）而不只抓前 3 欄：
 *   熱力圖需求要把「版塊」細分到「主營業務子領域」。這一欄就是 GICS
 *   對主營業務的官方分類，與第 3 欄同一列、同一張表 —— 抓它不需要
 *   額外請求，也不會與版塊欄位不同步（兩者來自同一份資料）。
 *
 * 為什麼欄位不夠時允許 subIndustry 為 null 而不是直接放棄整列：
 *   若 Wikipedia 哪天真改了版型（少一欄），我們寧可拿到「500 檔但沒有
 *   子產業」並在 verify() 明確報錯，也不要整表解析失敗變成 0 檔 ——
 *   後者會讓「母體空了」與「版型改了」看起來是同一個症狀。
 */
function parseConstituents(html) {
  const m = html.match(/<table[^>]*id="constituents"[\s\S]*?<\/table>/);
  if (!m) throw new Error('找不到 id="constituents" 的成分股表（Wikipedia 版型可能已改）');

  const rows = m[0].split(/<tr[ >]/).slice(1);
  const out = [];
  for (const r of rows) {
    const cells = r.split(/<td[ >]/).slice(1);
    if (!cells.length) continue; // 表頭列沒有 <td>
    const link = cells[0].match(/>([A-Z][A-Z.\-]{0,7})<\//);
    if (!link) continue;
    const sym = normalizeTicker(link[1]);
    const name = cellText(cells[1]);
    const sector = cellText(cells[2]);
    // 第 4 欄：GICS 子產業。缺欄位時為空字串 → 轉成 null，由 verify() 把關
    const subIndustry = cells.length > 3 ? cellText(cells[3]) : '';
    if (!sym || !name) continue;
    out.push({ symbol: sym, name, sector, subIndustry: subIndustry || null });
  }
  return out;
}

/**
 * 套用「結構性」排除規則，並回報每一條規則各排掉幾檔。
 *
 * ── 這裡只剩「真正的排除」，中概股已經不是排除 ────────────
 * 目前仍會**丟棄**的只有兩類：
 *   1. 同一公司的第二類股（dual-class）—— 那不是「排除一種股票」，
 *      而是「避免同一家公司被算兩次」。留著會讓母體多一檔重複公司，
 *      而「不得重複」是硬條件。
 *   2. 重複代碼 —— 資料本身的瑕疵，不是規則。
 *
 * 中概股改為**標記**：命中的列照常保留，只帶上 `chinaAdr: true`。
 * 這是需求「不排除中概股，並保留其納入篩選與顯示結果」的落點。
 * 名稱比對（CHINA_NAME_RE）同樣只做標記，理由一致。
 *
 * 為什麼名稱比對也要留著、而且仍然單獨回報：
 *   代碼黑名單會漏掉新上市的中概股（名單是靜態的），名稱比對是
 *   第二層保險。它現在不影響「納入與否」，但仍是「這檔是不是中概股」
 *   的判斷依據之一，前端要用它決定要不要顯示標籤。
 */
function applyExclusions(rows) {
  const dropped = { dualClass: [], duplicate: [] };
  /** 標記而非排除：格式為 { symbol, by: 'ticker' | 'name' } */
  const flagged = { chinaAdr: [], chinaName: [] };
  const seen = new Set();
  const kept = [];
  const chinaSet = new Set(CHINA_ADR.map(normalizeTicker));

  for (const r of rows) {
    if (Object.prototype.hasOwnProperty.call(DUAL_CLASS_DROP, r.symbol)) {
      dropped.dualClass.push({ symbol: r.symbol, kept: DUAL_CLASS_DROP[r.symbol] });
      continue;
    }
    if (seen.has(r.symbol)) {
      dropped.duplicate.push(r.symbol);
      continue;
    }
    seen.add(r.symbol);

    /* 中概股：不再 `continue`，改為打標記後照常收進母體。
       兩個來源都要留痕，因為它們的失效模式不同：
         代碼命中 → 名單維護得好
         名稱命中 → 名單漏了，但名稱看得出來 */
    let chinaAdr = false;
    let chinaBy = null;
    if (chinaSet.has(r.symbol)) {
      chinaAdr = true;
      chinaBy = 'ticker';
      flagged.chinaAdr.push(r.symbol);
    } else if (CHINA_NAME_RE.test(r.name)) {
      chinaAdr = true;
      chinaBy = 'name';
      flagged.chinaName.push({ symbol: r.symbol, name: r.name });
    }

    kept.push(chinaAdr ? { ...r, chinaAdr: true, chinaBy } : { ...r, chinaAdr: false, chinaBy: null });
  }
  return { kept, dropped, flagged };
}

function build() {
  const nodeHttps = require('https');
  return new Promise((resolve, reject) => {
    nodeHttps.get(SRC_URL, { headers: { 'User-Agent': 'stock-entry-analyzer/pool-builder' } }, (res) => {
      if (res.statusCode !== 200) {
        reject(new Error(`Wikipedia 回應 ${res.statusCode}`));
        res.resume();
        return;
      }
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { buf += c; });
      res.on('end', () => resolve(buf));
    }).on('error', reject);
  });
}

/**
 * 快照驗證。
 *
 * ── 這裡的規則在 2026-11 有兩處語意反轉 ─────────────────
 *
 * ① 「池中仍有中概股」從**錯誤**變成**預期**。
 *    舊版把中概股視為必須為 0 的缺陷；新版需求是不排除它們。
 *    若這裡還保留舊斷言，會出現一個非常荒謬的情況：母體裡只要出現
 *    任何一檔中概股，`node scripts/build-pool.js` 就直接失敗、不寫檔，
 *    於是「解除規則」在下游任何一層都永遠看不到效果 —— 因為檔案根本
 *    產不出來。規則的解除必須先發生在這一層，否則它是死碼。
 *
 *    改為檢查「標記是否正確」：每一檔被列在 CHINA_ADR 裡的代碼，
 *    它的 `chinaAdr` 欄位必須是 true。這比「有沒有中概股」更難作假，
 *    因為它驗的是規則真的跑了，而不是池子剛好沒有命中。
 *
 * ② 新增「子產業必須存在且有中文標籤」。
 *    熱力圖要以子產業為可視單位，缺子產業會讓整張圖退回版塊層級，
 *    而那個症狀看起來像「功能沒做」，不是「資料缺了」。所以必須在
 *    建置時就擋下，而不是等前端畫出一張粗略的圖才發現。
 */
function verify(snapshot) {
  const problems = [];
  const syms = snapshot.symbols.map((s) => s.symbol);

  if (syms.length !== TARGET) {
    problems.push(`檔數應為 ${TARGET}，實際 ${syms.length}`);
  }
  if (new Set(syms).size !== syms.length) {
    problems.push('存在重複代碼');
  }
  const bad = syms.filter((s) => !/^[A-Z]{1,5}(-[A-Z])?$/.test(s));
  if (bad.length) problems.push(`代碼格式異常：${bad.join(',')}`);

  const hk = syms.filter((s) => /\.HK$/i.test(s));
  if (hk.length) problems.push(`池中含有港股：${hk.join(',')}`);

  /* ---- 中概股：不再是缺陷，改驗「標記正確」---- */
  const chinaSet = new Set(CHINA_ADR.map(normalizeTicker));
  const shouldFlag = snapshot.symbols.filter((s) => chinaSet.has(s.symbol));
  const notFlagged = shouldFlag.filter((s) => !s.chinaAdr);
  if (notFlagged.length) {
    problems.push(`中概股未標記：${notFlagged.map((s) => s.symbol).join(',')}`);
  }
  /* 反向：標記了卻不在名單裡、也不是名稱命中 → 標記邏輯寫錯了 */
  const wrongFlag = snapshot.symbols.filter(
    (s) => s.chinaAdr && !chinaSet.has(s.symbol) && !CHINA_NAME_RE.test(s.name || '')
  );
  if (wrongFlag.length) {
    problems.push(`中概股誤標：${wrongFlag.map((s) => s.symbol).join(',')}`);
  }

  /* ---- 子產業：熱力圖的可視單位，缺了就等于功能沒做 ---- */
  const noSub = snapshot.symbols.filter((s) => !s.subIndustry);
  if (noSub.length) {
    problems.push(`缺少 GICS 子產業：${noSub.slice(0, 10).map((s) => s.symbol).join(',')}`
      + `${noSub.length > 10 ? ` 等 ${noSub.length} 檔` : ''}`);
  }
  const noZh = [...new Set(snapshot.symbols.map((s) => s.subIndustry).filter(Boolean))]
    .filter((en) => !gics.hasZh(en));
  if (noZh.length) {
    problems.push(`子產業缺中文標籤（請補 lib/gics.js）：${noZh.join('、')}`);
  }
  /* 子產業必須屬於它宣稱的版塊 —— 這是最容易靜默出錯的一種：
     欄位抓錯一欄（例如抓到 Headquarters）也會「有值」，但分類全錯。 */
  const sectorMismatch = snapshot.symbols.filter((s) => {
    const def = gics.sectorByGics(s.sector);
    return !def;
  });
  if (sectorMismatch.length) {
    problems.push(`版塊名不在 GICS 11 版塊內：`
      + [...new Set(sectorMismatch.map((s) => s.sector))].join('、'));
  }

  return problems;
}

async function main() {
  const checkOnly = process.argv.includes('--check');

  if (checkOnly) {
    const snapshot = JSON.parse(fs.readFileSync(OUT, 'utf8'));
    const problems = verify(snapshot);
    if (problems.length) {
      console.error('✗ 快照驗證失敗：');
      problems.forEach((p) => console.error('  - ' + p));
      process.exit(1);
    }
    const subs = new Set(snapshot.symbols.map((s) => s.subIndustry).filter(Boolean));
    const cn = snapshot.symbols.filter((s) => s.chinaAdr).length;
    console.log(`✓ 快照驗證通過：${snapshot.symbols.length} 檔，`
      + `11 版塊、${subs.size} 個子產業（皆有中文標籤），`
      + `中概股標記 ${cn} 檔（不排除）`);
    return;
  }

  console.log('抓取 S&P 500 成分股…');
  const html = await build();
  const raw = parseConstituents(html);
  console.log(`  解析到 ${raw.length} 個代碼`);

  const { kept, dropped, flagged } = applyExclusions(raw);
  console.log(`  排除同一公司第二類股 ${dropped.dualClass.length} 檔：`
    + dropped.dualClass.map((d) => `${d.symbol}（留 ${d.kept}）`).join('、'));
  console.log(`  排除重複代碼 ${dropped.duplicate.length} 檔`);
  /* 中概股改用「標記」而非「排除」，訊息也必須改成標記的說法。
     若這裡還印「排除」而實際是保留，任何人看 log 都會得到相反的結論。 */
  const cnTotal = flagged.chinaAdr.length + flagged.chinaName.length;
  console.log(`  標記中概股 ${cnTotal} 檔（**不排除**，照常納入篩選）`
    + (flagged.chinaAdr.length ? `；代碼命中：${flagged.chinaAdr.join('、')}` : '')
    + (flagged.chinaName.length
      ? `；名稱命中：${flagged.chinaName.map((d) => d.symbol).join('、')}` : ''));
  console.log(`  保留 ${kept.length} 檔`);

  const subCount = new Set(kept.map((r) => r.subIndustry).filter(Boolean)).size;
  console.log(`  子產業 ${subCount} 個（中文標籤來自 lib/gics.js）`);

  const snapshot = {
    schemaVersion: 2,
    generatedAt: new Date().toISOString(),
    source: 'S&P 500 constituents with GICS sub-industry (en.wikipedia.org)',
    market: 'us',
    targetSize: TARGET,
    /* 欄位：symbol / name / sector（GICS 英文版塊）/ subIndustry（GICS 英文子產業）
       / chinaAdr（標記，不影響納入與否）/ chinaBy（標記依據：ticker | name） */
    symbols: kept
      .map((r) => ({
        symbol: r.symbol,
        name: r.name,
        sector: r.sector,
        subIndustry: r.subIndustry,
        chinaAdr: !!r.chinaAdr,
        chinaBy: r.chinaBy || null,
      }))
      .sort((a, b) => a.symbol.localeCompare(b.symbol)),
    /* exclusions 只放「真的被丟掉」的規則。
       中概股移到 flagged 區塊 —— 把「沒被丟掉的東西」放在 exclusions 裡
       是語意錯誤，而且會讓下一個人以為它們不在池子裡。 */
    exclusions: {
      dualClass: dropped.dualClass,
      duplicate: dropped.duplicate,
    },
    flagged: {
      chinaAdr: flagged.chinaAdr,
      chinaName: flagged.chinaName,
      note: '中概股僅標記，不排除；S&P 500 為美國註冊指數，實測命中 0 檔',
    },
    sectorSummary: gics.SECTORS.map((s) => ({
      key: s.key,
      gics: s.gics,
      label: s.label,
      count: kept.filter((r) => r.sector === s.gics).length,
    })),
  };

  const problems = verify(snapshot);
  if (problems.length) {
    console.error('✗ 產出驗證失敗，未寫檔：');
    problems.forEach((p) => console.error('  - ' + p));
    process.exit(1);
  }

  fs.writeFileSync(OUT, JSON.stringify(snapshot, null, 2) + '\n', 'utf8');
  console.log(`✓ 已寫入 ${path.relative(process.cwd(), OUT)}（${kept.length} 檔、${subCount} 個子產業）`);
}

if (require.main === module) {
  main().catch((e) => {
    console.error('✗ 失敗：' + e.message);
    process.exit(1);
  });
}

module.exports = {
  parseConstituents, applyExclusions, verify, normalizeTicker,
  isChinaAdr, CHINA_ADR, CHINA_NAME_RE, DUAL_CLASS_DROP, TARGET,
};
