/* ============================================================
 * lib/news-concepts.js 單元測試
 * ============================================================
 *
 * 全部用固定輸入，不連網路。報價是注入的，
 * 所以「概念大漲／不漲」的判定可以精確驗到門檻邊界。
 *
 * 執行：node tests/news-concepts-unit.cjs
 */

'use strict';

const nc = require('../lib/news-concepts.js');

let pass = 0;
let fail = 0;
const failures = [];

function ok(cond, name, detail) {
  if (cond) { pass += 1; return; }
  fail += 1;
  failures.push({ name, detail });
  console.log(`  ✗ ${name}${detail !== undefined ? ' — ' + detail : ''}`);
}

function eq(actual, expected, name) {
  ok(Object.is(actual, expected), name, `期望 ${JSON.stringify(expected)}，實際 ${JSON.stringify(actual)}`);
}

function near(actual, expected, tol, name) {
  const bad = !Number.isFinite(actual) || Math.abs(actual - expected) > tol;
  ok(!bad, name, `期望 ${expected}±${tol}，實際 ${actual}`);
}

function section(t) {
  console.log(`\n[${t}]`);
}

/* 便捷：造一批只有標題的新聞 */
function arts(...titles) {
  return titles.map((t) => ({ title: t, body: '' }));
}

/* 便捷：造報價表 */
function quotes(map) {
  const q = {};
  for (const [sym, pct] of Object.entries(map)) {
    q[sym] = pct === null
      ? { ok: false, error: '模擬失敗' }
      : { ok: true, price: 100, changePct: pct };
  }
  return q;
}

/* ============================================================
   [1] 概念庫結構完整性
   ============================================================ */
section('1 概念庫結構');

ok(nc.CONCEPTS.length >= 7, '概念庫至少 7 個概念', nc.CONCEPTS.length);

/* 每個概念都必須有 id/label/aliases/thesis/members，且成員不可重複 */
let structOk = true;
let structMsg = '';
for (const c of nc.CONCEPTS) {
  if (!c.id || !c.label || !c.thesis) { structOk = false; structMsg = `${c.id} 缺欄位`; break; }
  if (!Array.isArray(c.aliases) || c.aliases.length < 2) { structOk = false; structMsg = `${c.id} aliases 太少`; break; }
  if (!Array.isArray(c.members) || c.members.length < 3) { structOk = false; structMsg = `${c.id} 成員少於 3`; break; }
  const seen = new Set();
  for (const m of c.members) {
    if (!m.symbol || !m.name || !m.role || !m.logic) { structOk = false; structMsg = `${c.id}/${m.symbol} 缺欄位`; break; }
    if (seen.has(m.symbol)) { structOk = false; structMsg = `${c.id} 成員重複 ${m.symbol}`; break; }
    seen.add(m.symbol);
  }
  if (!structOk) break;
}
ok(structOk, '每個概念的欄位與成員都完整', structMsg);
ok(nc.THEMES && Object.keys(nc.THEMES).length >= 4, '主題表至少 4 類', Object.keys(nc.THEMES || {}).length);

/* 概念 id 唯一 */
const ids = nc.CONCEPTS.map((c) => c.id);
eq(new Set(ids).size, ids.length, '概念 id 唯一');

/* 每檔成員的 logic 要寫得夠長（能表達機制，而不是一句空話） */
const shortLogic = [];
for (const c of nc.CONCEPTS) {
  for (const m of c.members) {
    if (String(m.logic).length < 25) shortLogic.push(`${c.id}/${m.symbol}`);
  }
}
ok(!shortLogic.length, '所有成員的 logic 都是可檢驗的句子（≥25 字）', shortLogic.join(', '));

/* ============================================================
   [2] 概念比對：英文 / 中文 / 大小寫
   ============================================================ */
section('2 概念比對');

let m = nc.matchConcepts(arts('IonQ jumps as quantum encryption interest surges'));
eq(m.length, 1, '英文 quantum 命中量子概念');
eq(m[0].id, 'quantum', '命中的是 quantum');

m = nc.matchConcepts(arts('量子運算公司大漲'));
eq(m.length, 1, '中文「量子運算」命中');

m = nc.matchConcepts(arts('量子概念今天很強'));
eq(m.length >= 1 && m[0].id, 'quantum', '中文「量子概念」命中');

m = nc.matchConcepts(arts('QUANTUM COMPUTING IS HOT'));
eq(m.length, 1, '全大寫也命中（不分大小寫）');

/* 沒有概念詞的新聞不該命中 */
m = nc.matchConcepts(arts('Company reports quarterly earnings'));
eq(m.length, 0, '與概念無關的新聞不命中');

/* 空白輸入 */
eq(nc.matchConcepts([]).length, 0, '空陣列回空結果');
eq(nc.matchConcepts(null).length, 0, 'null 回空結果，不拋錯');
eq(nc.matchConcepts(undefined).length, 0, 'undefined 回空結果，不拋錯');

/* GLP-1 的連字號放寬：glp1 也該命中 */
m = nc.matchConcepts(arts('New GLP1 drug shows promise'));
eq(m.length, 1, 'GLP1（無連字號）也命中毒減肥藥');
eq(m[0].id, 'glp1', '命中的是 glp1');

m = nc.matchConcepts(arts('GLP-1 market expands'));
eq(m.length, 1, 'GLP-1（有連字號）命中');

/* ============================================================
   [3] 概念比對的計數與可追溯性
   ============================================================ */
section('3 命中計數與 docIndexes');

const multi = arts(
  'IonQ and Rigetti rise on quantum news',   // #1
  'Quantum computing market grows',          // #2
  'Apple launches new iPhone'                // #3
);
m = nc.matchConcepts(multi);
eq(m.length, 1, '多則新聞命中一個概念');
eq(m[0].hits, 2, '命中 2 則（第 3 則無關）');
eq(JSON.stringify(m[0].docIndexes), '[1,2]', 'docIndexes 是 1-based 且正確');
ok(m[0].matchedTerms.length >= 1, '有回報命中的具體詞', JSON.stringify(m[0].matchedTerms));
ok(m[0].docIndexes.every((x) => x >= 1 && x <= 3), 'docIndexes 不越界');

/* minDocs：只命中 1 則時，minDocs=2 應被過濾 */
m = nc.matchConcepts(arts('quantum thing', 'unrelated a', 'unrelated b'), { minDocs: 2 });
eq(m.length, 0, 'minDocs=2 時單則命中被濾掉');

/* 排序：命中多的排前面 */
const two = arts(
  'quantum a', 'quantum b', 'quantum c',
  'nuclear power demand rises', 'nuclear smr'
);
const ranked = nc.matchConcepts(two);
ok(ranked.length >= 2, '同時命中多個概念');
eq(ranked[0].id, 'quantum', '命中 3 則的量子排在命中 2 則的核能前面');
ok(ranked[0].hits >= ranked[1].hits, '依命中數降序');

/* ============================================================
   [4] 成員查詢
   ============================================================ */
section('4 membersOf');

const mem = nc.membersOf('quantum');
ok(mem.length >= 6, '量子概念成員至少 6 檔', mem.length);
ok(mem.every((x) => x.conceptId === 'quantum'), '每個成員都帶 conceptId');
ok(mem.some((x) => x.symbol === 'IONQ'), '成員含 IONQ');
ok(mem.some((x) => x.symbol === 'IBM'), '成員含 IBM（低彈性對照）');
eq(nc.membersOf('nonexistent').length, 0, '不存在的概念回空陣列');

/* 回傳必須是副本，改它不能污染概念庫 */
const mem2 = nc.membersOf('quantum');
mem2[0].role = '被竄改';
ok(nc.membersOf('quantum')[0].role !== '被竄改', 'membersOf 回傳副本，不污染原資料');

/* ============================================================
   [5] 概念漲跌判定：門檻邊界
   ============================================================ */
section('5 概念大漲判定');

/* 8 檔全部上漲，中位數明顯過門檻 */
const hotQ = quotes({
  IONQ: 3.23, RGTI: 4.44, QBTS: 6.59, QUBT: 4.13,
  ARQQ: 20.03, IBM: 2.48, MSFT: 0.23, GOOGL: -2.78,
});
let g = nc.analyzeConceptMoves(
  nc.matchConcepts(arts('quantum computing rally'))[0], hotQ
);
eq(g.isHot, true, '真實量子資料判定為發動');
near(g.stats.medianPct, 3.68, 0.02, '中位數 3.68%（8 檔之中間兩檔平均）');
near(g.stats.avgPct, 4.79, 0.02, '平均 4.79%');
eq(g.stats.upCount, 7, '7 檔上漲');
eq(g.stats.downCount, 1, '1 檔下跌');
eq(g.stats.leader, 'ARQQ', '領漲是 ARQQ');
near(g.stats.maxPct, 20.03, 0.01, '最大漲幅 20.03%');

/* 邊界：中位數剛好 3.0 應算發動（>= 而非 >） */
const exact3 = quotes({ IONQ: 3, RGTI: 3, QBTS: 3, QUBT: 3, ARQQ: 3, IBM: 3, MSFT: 3, GOOGL: 3 });
g = nc.analyzeConceptMoves(nc.matchConcepts(arts('quantum'))[0], exact3);
eq(g.isHot, true, '中位數剛好 3.0% 算發動（>= 門檻）');
near(g.stats.medianPct, 3, 0.001, '中位數 3.00%');

/* 邊界：2.99 不該算發動 */
const below3 = quotes({ IONQ: 2.99, RGTI: 2.99, QBTS: 2.99, QUBT: 2.99, ARQQ: 2.99, IBM: 2.99, MSFT: 2.99, GOOGL: 2.99 });
g = nc.analyzeConceptMoves(nc.matchConcepts(arts('quantum'))[0], below3);
eq(g.isHot, false, '中位數 2.99% 不發動');

/* 中位數的正確性：奇數檔 */
const odd = quotes({ IONQ: 1, RGTI: 2, QBTS: 9, QUBT: 1, ARQQ: 1, IBM: 1, MSFT: 1, GOOGL: 1 });
g = nc.analyzeConceptMoves(nc.matchConcepts(arts('quantum'))[0], odd);
/* 排序 1,1,1,1,1,1,2,9 → 8 檔偶數，中位數 (1+1)/2 = 1 */
near(g.stats.medianPct, 1, 0.001, '8 檔偶數取中間兩檔平均');

/* 只有一檔暴漲、其餘不動 → 中位數 0，不該算族群發動 */
const oneHot = quotes({
  IONQ: 0, RGTI: 0, QBTS: 0, QUBT: 0, ARQQ: 25, IBM: 0, MSFT: 0, GOOGL: 0,
});
g = nc.analyzeConceptMoves(nc.matchConcepts(arts('quantum'))[0], oneHot);
eq(g.isHot, false, '只有一檔暴漲不算整個概念發動（中位數 0）');
ok(g.verdict.includes('持平'), '判定說明寫「持平」', g.verdict);

/* 全部下跌 */
const allDown = quotes({ IONQ: -2, RGTI: -3, QBTS: -1, QUBT: -2, ARQQ: -4, IBM: -1, MSFT: -2, GOOGL: -3 });
g = nc.analyzeConceptMoves(nc.matchConcepts(arts('quantum'))[0], allDown);
eq(g.isHot, false, '全跌不發動');
ok(g.verdict.includes('走弱'), '判定說明寫「走弱」', g.verdict);

/* 樣本不足 */
const few = quotes({ IONQ: 5, RGTI: 5 });
g = nc.analyzeConceptMoves(nc.matchConcepts(arts('quantum'))[0], few);
eq(g.isHot, false, '只有 2 檔報價不判定為發動');
ok(g.verdict.includes('樣本不足'), '判定說明寫「樣本不足」', g.verdict);

/* 完全沒有報價 */
g = nc.analyzeConceptMoves(nc.matchConcepts(arts('quantum'))[0], {});
eq(g.isHot, false, '無報價不發動');
eq(g.stats.quotedCount, 0, '有效報價 0 檔');
eq(g.stats.missingCount, 8, '缺報價 8 檔');
ok(g.stats.missing.includes('IONQ'), '缺報價清單含 IONQ');

/* ============================================================
   [6] 逐檔關聯標籤
   ============================================================ */
section('6 逐檔關聯');

const gHot = nc.buildConceptGroups(arts('quantum rally'), hotQ).concepts[0];
const bySym = {};
for (const s of gHot.stocks) bySym[s.symbol] = s;

eq(bySym.ARQQ.link.kind, 'leader', 'ARQQ 是領漲');
eq(bySym.ARQQ.link.tag, '領漲', 'ARQQ 標籤為領漲');
ok(bySym.ARQQ.link.text.startsWith('漲'), '領漲敘述以「漲」開頭', bySym.ARQQ.link.text);

eq(bySym.RGTI.link.kind, 'inline', 'RGTI 跟漲');
eq(bySym.GOOGL.link.kind, 'counter', 'GOOGL 逆勢下跌');

/* 關鍵：下跌的股票絕不能說「漲」或「補漲」 */
ok(!bySym.GOOGL.link.text.includes('補漲'), 'GOOGL 不被標成「補漲」', bySym.GOOGL.link.text);
ok(bySym.GOOGL.link.text.startsWith('跌'), 'GOOGL 敘述以「跌」開頭', bySym.GOOGL.link.text);
ok(bySym.GOOGL.link.text.includes('逆勢'), 'GOOGL 說明含「逆勢」', bySym.GOOGL.link.text);

/* 領漲唯一性：8 檔裡只能有一個 leader */
const leaderCount = gHot.stocks.filter((s) => s.link.kind === 'leader').length;
eq(leaderCount, 1, '一個族群只有一個領漲');

/* 次強的標「強於族群」而不是也標領漲。
   ────────────────────────────────────────────────────────
   注意：真實量子資料裡 QBTS +6.59% 對中位數 3.68%，
   只高出 2.91 個百分點，**未達 3 的門檻**，所以它是「跟漲」而非
   「強於族群」——這是正確的，門檻本來就該有鑑別度。
   要驗「強於族群」得自己造一個明確超過門檻的資料。 */
const med = gHot.stats.medianPct;
const qbtsDiff = bySym.QBTS.changePct - med;
ok(qbtsDiff < 3, '對照：QBTS 只比中位數高不到 3 個百分點', qbtsDiff.toFixed(2));
eq(bySym.QBTS.link.kind, 'inline', 'QBTS 差 2.91 個百分點 → 仍屬跟漲（未達強於族群門檻）');

/* 造一個明確的次強：中位數過 3% 門檻（概念發動），
   有一檔 +8（差約 4.5 個百分點，非最高），另一檔 +30（領漲）。
   ⚠ 中位數必須 ≥3 才進得了「概念發動」分支，
   否則整批都會被標成「個股行情」——
   初版這裡把中位數設成 1.0，四項斷言全紅，看起來像程式錯，
   其實是測試資料沒讓概念發動。 */
const withStrong = quotes({
  IONQ: 3.4, RGTI: 3.5, QBTS: 3.6, QUBT: 3.4,
  ARQQ: 30.0,                              /* 領漲 */
  IBM: 8.0,                                /* 次強 */
  MSFT: 3.5, GOOGL: 3.4,
});
const gStrong = nc.buildConceptGroups(arts('quantum rally'), withStrong).concepts[0];
eq(gStrong.isHot, true, '次強測試資料的概念確實發動（中位數 ≥3%）');
const strongRow = gStrong.stocks.find((s) => s.symbol === 'IBM');
eq(strongRow.link.kind, 'strong', '次強（+8% vs 中位數 3.5%）標為「強於族群」');
eq(strongRow.link.tag, '強於族群', '標籤文字為「強於族群」');
eq(gStrong.stocks.find((s) => s.symbol === 'ARQQ').link.kind, 'leader', '同時最高者仍是領漲');
eq(gStrong.stocks.filter((s) => s.link.kind === 'leader').length, 1, '加入次強後領漲仍只有一個');

/* 概念沒發動時，上漲者標「個股行情」而非「跟漲」 */
const flatQuotes = quotes({ IONQ: 0.5, RGTI: 0.3, QBTS: 0.2, QUBT: 0.1, ARQQ: 0.4, IBM: 0.2, MSFT: 0.1, GOOGL: -0.1 });
const gFlat = nc.buildConceptGroups(arts('quantum'), flatQuotes).concepts[0];
const flatUp = gFlat.stocks.filter((s) => s.changePct > 0);
ok(flatUp.every((s) => s.link.kind === 'own'), '概念未發動時，上漲者標為「個股行情」');
ok(flatUp.every((s) => s.link.tag === '個股行情'), '標籤文字為「個股行情」');

/* 無報價的成員要有明確標記 */
const someFail = quotes({ IONQ: 5, RGTI: 5, QBTS: 5, QUBT: null, ARQQ: 5, IBM: 5, MSFT: 5, GOOGL: 5 });
const gSomeFail = nc.buildConceptGroups(arts('quantum'), someFail).concepts[0];
const qubt = gSomeFail.stocks.find((s) => s.symbol === 'QUBT');
ok(!qubt || qubt.link.kind === 'na', 'QUBT 無報價時標為 na');
ok(gSomeFail.stats.missing.includes('QUBT'), '缺報價清單含 QUBT');

/* describeStockLink 對 null 不拋錯 */
const safe = nc.describeStockLink(null, { medianPct: 0 }, true);
eq(safe.kind, 'na', 'describeStockLink(null) 回 na 不拋錯');

/* ============================================================
   [7] 關鍵字 → 股票映射（需求一）
   ============================================================ */
section('7 關鍵字映射');

const kws = [
  { label: '量子概念', weight: 88, cat: 'other', catLabel: '其他' },
  { label: 'AI 佈局', weight: 75, cat: 'product', catLabel: '產品／技術' },
  { label: 'Rigetti', weight: 60, cat: 'other', catLabel: '其他' },
  { label: '業績指引', weight: 70, cat: 'financial', catLabel: '財務' },
];
const mapped = nc.mapKeywordsToStocks(kws, []);

ok(mapped.length >= 3, '至少 3 個關鍵字映射到股票', mapped.length);

const byLabel = {};
for (const x of mapped) byLabel[x.label] = x;

ok(!!byLabel['量子概念'], '「量子概念」有映射');
ok(byLabel['量子概念'].symbols.length >= 6, '量子概念對應至少 6 檔');
ok(byLabel['量子概念'].symbols.every((s) => s.via === 'concept'), '量子概念的成員都是 via=concept');

ok(!!byLabel['AI 佈局'], '「AI 佈局」中文別名命中');
eq(byLabel['AI 佈局'].concepts[0], 'AI 算力', 'AI 佈局歸到 AI 算力');

/* 被點名的公司：via=direct，且只有那一檔 */
ok(!!byLabel.Rigetti, '「Rigetti」映射到股票');
eq(byLabel.Rigetti.symbols.length, 1, 'Rigetti 只對應一檔');
eq(byLabel.Rigetti.symbols[0].symbol, 'RGTI', 'Rigetti → RGTI');
eq(byLabel.Rigetti.symbols[0].via, 'direct', 'Rigetti 是 via=direct（被點名）');
eq(byLabel.Rigetti.directCount, 1, 'directCount 為 1');

/* 泛用財務詞不該映射到任何股票 */
ok(!byLabel['業績指引'], '「業績指引」這種泛詞被排除');

/* 排序：有 direct 命中的排最前 */
eq(mapped[0].label, 'Rigetti', '直接命名的關鍵字排最前');

/* 空輸入 */
eq(nc.mapKeywordsToStocks([], []).length, 0, '空關鍵字回空');
eq(nc.mapKeywordsToStocks(null, null).length, 0, 'null 回空不拋錯');

/* ------------------------------------------------------------
   7b 完整覆蓋版 mapKeywordsToStocksFull

   為什麼用完另一個函式而不是改上面那個：
     上面的契約是「映射不到的關鍵字不輸出」，這對一個叫
     mapKeywordsToStocks 的函式是正確語意。但需求一要的是
     「每個關鍵字」的結果——「這個詞不指向任何公司」也是結果。
     兩個需求並存，所以兩個函式並存，不互相破壞。
   ------------------------------------------------------------ */
section('7b 關鍵字完整覆蓋');

const kwsAll = [
  { label: '量子概念', weight: 88, cat: 'other', catLabel: '其他' },
  { label: 'Rigetti', weight: 60, cat: 'other', catLabel: '其他' },
  { label: '營收', weight: 100, cat: 'financial', catLabel: '財務' },
  { label: '估值', weight: 33, cat: 'financial', catLabel: '財務' },
  { label: '新品與功能', weight: 33, cat: 'product', catLabel: '產品／技術' },
  { label: '產能瓶頸', weight: 20, cat: 'industry', catLabel: '產業面' },
];
const fullMap = nc.mapKeywordsToStocksFull(kwsAll, []);

eq(fullMap.items.length, kwsAll.length, '完整覆蓋：不丟任何關鍵字');
eq(fullMap.totalCount, kwsAll.length, 'totalCount = 輸入數');
eq(fullMap.mappedCount, 2, 'mappedCount = 實際命中數（量子概念、Rigetti）');
ok(Math.abs(fullMap.coverage - 2 / 6) < 1e-9, 'coverage = 2/6', fullMap.coverage);

/* 每一筆都要有 mapped 布林值 —— 前端靠它分流 */
ok(fullMap.items.every((x) => typeof x.mapped === 'boolean'),
  '每一筆都有 mapped 布林值');

/* 命中的保留完整結構（與舊函式一致） */
const fq = fullMap.items.find((x) => x.label === '量子概念');
ok(!!fq && fq.mapped === true, '「量子概念」mapped=true');
ok(fq && fq.symbols.length >= 6, '命中項仍帶完整 symbols');
ok(fq && fq.reason === null, '命中項 reason 為 null');

const fr = fullMap.items.find((x) => x.label === 'Rigetti');
ok(fr && fr.mapped === true && fr.directCount === 1, '「Rigetti」是 direct 命中');

/* 未命中的要有 reason，且 symbols 必須是空陣列（不是 undefined，
   否則前端 k.symbols || [] 剛好救到，但其他呼叫端可能會炸） */
const missFin = fullMap.items.find((x) => x.label === '營收');
ok(missFin && missFin.mapped === false, '「營收」mapped=false');
ok(missFin && Array.isArray(missFin.symbols) && missFin.symbols.length === 0,
  '未命中項 symbols 是空陣列');
ok(missFin && /財務/.test(missFin.reason), '財務泛詞的 reason 說明財務面', missFin && missFin.reason);

const missInd = fullMap.items.find((x) => x.label === '產能瓶頸');
ok(missInd && /未命中|點名/.test(missInd.reason), '非財務泛詞的 reason 說明未命中',
  missInd && missInd.reason);

/* 順序：保持輸入順序（不解構），因為這是「逐一列出每個關鍵字」的語意。
   舊函式按關聯強度排序是為了「最相關的排前面」，
   但完整覆蓋版要對得上關鍵字列表，重排會讓兩邊對不齊。 */
eq(fullMap.items.map((x) => x.label).join(','),
  kwsAll.map((x) => x.label).join(','), '完整覆蓋版保持輸入順序');

/* 邊界 */
const emptyFull = nc.mapKeywordsToStocksFull([], []);
eq(emptyFull.items.length, 0, '空輸入：items 為空');
eq(emptyFull.totalCount, 0, '空輸入：totalCount = 0');
eq(emptyFull.coverage, 0, '空輸入：coverage = 0 不是 NaN');
const nullFull = nc.mapKeywordsToStocksFull(null, null);
eq(nullFull.items.length, 0, 'null 輸入不拋錯');
eq(nullFull.coverage, 0, 'null 輸入 coverage = 0');

/* 空白標籤要被跳過，不能變成空字串的一筆 */
const blankFull = nc.mapKeywordsToStocksFull(
  [{ label: '  ', weight: 10 }, { label: '', weight: 5 }, { label: '量子', weight: 1 }], []);
eq(blankFull.items.length, 1, '空白標籤被跳過');
eq(blankFull.items[0].label, '量子', '只留有效標籤');

/* ============================================================
   [8] 整合：buildConceptGroups
   ============================================================ */
section('8 整合輸出');

const full = nc.buildConceptGroups(
  arts('IonQ and Rigetti jump on quantum encryption', 'Quantum stocks rally'),
  hotQ
);
eq(full.stats.conceptCount, 1, '整合：1 個概念');
eq(full.stats.hotCount, 1, '整合：1 個發動');
ok(Array.isArray(full.hot), 'hot 是陣列');
eq(full.hot[0].conceptId, 'quantum', 'hot 裡是量子概念');
ok(full.stats.symbolCount >= 7, 'symbolCount 統計有效報價檔數', full.stats.symbolCount);
ok(full.stats.quotedSymbols.includes('IONQ'), 'quotedSymbols 含 IONQ');

/* 每個概念都要有 stocks 與 stats */
const c0 = full.concepts[0];
ok(Array.isArray(c0.stocks) && c0.stocks.length > 0, '概念有 stocks');
ok(typeof c0.stats.medianPct === 'number', 'stats.medianPct 是數字');
ok(Array.isArray(c0.allRows) && c0.allRows.length === 8, 'allRows 保留全部 8 檔（未截斷）');
ok(c0.stocks.length <= 8, 'stocks 受 maxStocksPerConcept 限制');

/* maxStocksPerConcept 生效（AI 算力有 10 檔） */
const aiQ = quotes({
  NVDA: 1, AMD: 1, AVGO: 1, MU: 1, TSM: 1,
  ARM: 1, SMCI: 1, VRT: 1, MRVL: 1, ANET: 1,
});
const aiG = nc.buildConceptGroups(arts('ai chip demand'), aiQ, { maxStocksPerConcept: 4 });
eq(aiG.concepts[0].stocks.length, 4, 'maxStocksPerConcept=4 生效');
eq(aiG.concepts[0].allRows.length, 10, 'allRows 仍是 10 檔');

/* 沒有任何概念命中時，回空結構而非崩潰 */
const empty = nc.buildConceptGroups(arts('nothing relevant here'), {});
eq(empty.stats.conceptCount, 0, '無命中時 conceptCount=0');
eq(empty.concepts.length, 0, '無命中時 concepts 空');
eq(empty.hot.length, 0, '無命中時 hot 空');

/* collectSymbols 去重 */
const cs = nc.collectSymbols(arts('quantum computing rally'));
ok(cs.symbols.length >= 6, 'collectSymbols 回至少 6 檔');
eq(new Set(cs.symbols).size, cs.symbols.length, 'collectSymbols 無重複');
ok(cs.concepts.length >= 1, 'collectSymbols 同時回概念');

const csEmpty = nc.collectSymbols(arts('unrelated topic'));
eq(csEmpty.symbols.length, 0, '無命中時 collectSymbols 回空');

/* ============================================================
   [9] 反查表：公司名 → 成員
   ============================================================ */
section('9 名稱反查');

const idx = nc.buildMemberNameIndex();
ok(idx.size > 0, '反查表非空', idx.size);
ok(idx.has('rigetti computing'), '全名可查（小寫）');
ok(idx.has('rigetti'), '簡稱可查');
ok(idx.has('rgtl') === false, '不存在的代碼查不到');
ok(idx.has('ionq'), '代碼可查');
/* 反查表是快取，多次呼叫回同一物件 */
ok(nc.buildMemberNameIndex() === idx, '反查表有快取');

/* 名稱去後綴：IonQ, Inc. → ionq 已可查，另驗 "D-Wave Quantum Inc." */
ok(idx.has('d-wave quantum'), '名稱去後綴後可查（D-Wave Quantum Inc.）');

/* ============================================================
   [10] 效能
   ============================================================ */
section('10 效能');

const t0 = Date.now();
const many = [];
for (let i = 0; i < 60; i++) {
  many.push({ title: `quantum computing news ${i} about IonQ and Rigetti`, body: 'x'.repeat(400) });
}
for (let k = 0; k < 30; k++) {
  nc.buildConceptGroups(many, hotQ);
}
const ms = Date.now() - t0;
ok(ms < 400, '30 次 × 60 則分析在 400ms 內', `${ms}ms`);

/* ============================================================
   結果
   ============================================================ */
console.log('\n' + '─'.repeat(58));
console.log(`概念庫與關聯分析單元測試：${pass} 通過 / ${fail} 失敗`);
if (fail) {
  console.log('\n失敗項目：');
  for (const f of failures) console.log(`  · ${f.name}${f.detail ? ' — ' + f.detail : ''}`);
  process.exitCode = 1;
}
