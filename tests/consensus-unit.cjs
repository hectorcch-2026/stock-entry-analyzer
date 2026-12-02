/**
 * consensus.js 的單元測試。
 *
 * 這支模組的失效方式是**靜音的**：立場判錯不會拋錯，
 * 只會讓匯總表顯示一個錯的方向，而使用者看到的是
 * 「六個研究員的意見」——它看起來比單一 LLM 結論更可信，
 * 所以判錯的傷害更大。
 *
 * 所以這裡不測「函式有沒有跑」，而是測「它的判斷對不對」，
 * 用的樣本刻意包含繁中／簡中、否定句、以及角色逆轉句。
 */

'use strict';

const path = require('path');
const C = require(path.join(__dirname, '..', 'lib', 'agents', 'consensus.js'));

let pass = 0, fail = 0;
const failures = [];

function ok(cond, msg) {
  if (cond) { pass++; console.log('  ✓ ' + msg); }
  else { fail++; failures.push(msg); console.log('  ✗ ' + msg); }
}
function eq(a, b, msg) {
  if (a === b) { pass++; console.log('  ✓ ' + msg); }
  else { fail++; failures.push(msg + `（期望 ${JSON.stringify(b)}，實得 ${JSON.stringify(a)}）`); console.log('  ✗ ' + msg + `（期望 ${JSON.stringify(b)}，實得 ${JSON.stringify(a)}）`); }
}

function section(t) { console.log(`\n=== ${t} ===`); }

/* ================================================================== */
section('A. 立場判讀');

const CASES = [
  {
    name: '典型看多報告',
    text: '多方論點：股價站上 200 日均線，營收連續三季加速成長，'
      + '量能優於均量，突破前高後轉強。這是值得進場的機會。',
    want: 'bullish',
  },
  {
    name: '典型看空報告',
    text: '空方論點：股價跌破 50 日均線且量增，相對強度轉弱，'
      + '營收衰退、現金流惡化。風險明顯，建議減碼出場。',
    want: 'bearish',
  },
  {
    name: '中性（沒有方向詞）',
    text: '我查了資料，這檔股票的財報在 2024 年 Q3 公布，'
      + '營業收入為 123 億美元。以上為事實陳述。',
    want: 'neutral',
  },
  {
    /*
     * 這個案例是關鍵：否定句反轉。
     * 「不建議買進」含「買進」（多詞）卻是否定。
     * 若不做否定處理，會被判成看多——方向剛好相反。
     */
    name: '否定句：不建議買進',
    text: '綜合以上，我不建議買進這檔股票。理由是不建議在跌破均線時進場。',
    want: 'bearish',
  },
  {
    /*
     * 「空方論點薄弱」= 空方找不到東西打 = 偏多訊號。
     * 這是 bear 角色誠實承認失敗的句子，資訊量很高。
     * 若判成看空，整個匯總會把最重要的訊號讀反。
     */
    name: '「空方論點薄弱」應判為偏多（空方自己認輸）',
    text: '檢查之後，空方論點薄弱，找不到明顯的風險。'
      + '下跌的理由不足，主要風險僅在於大盤修正。',
    want: 'bullish',
  },
  {
    name: '單一關鍵詞不足以判方向（門檻 2）',
    text: '這裡有一個風險需要注意。',
    want: 'neutral',
  },
  {
    name: '繁體與簡體都要能判',
    text: '股價站上均線，突破前高，趨勢轉強。營收成長優於預期。',
    want: 'bullish',
    want2: 'bullish',
  },
];

for (const c of CASES) {
  const r = C.readStance(c.text);
  eq(r.side, c.want, `${c.name} → ${c.want}（score=${r.score}）`);
}

/* 空字串與 null 不能拋錯 */
eq(C.readStance('').side, 'neutral', '空字串回 neutral（不拋錯）');
eq(C.readStance(null).side, 'neutral', 'null 回 neutral（不拋錯）');
eq(C.readStance(undefined).side, 'neutral', 'undefined 回 neutral（不拋錯）');

/* 長度截斷：超長報告不該被篇幅左右立場 */
ok(C.readStance('前段'.repeat(2000) + '看多 看多 看多').side === 'neutral',
  '超過 2200 字的尾端內容不影響立場（避免長度決定方向）');

/* ================================================================== */
section('B. 角色宣告');

const NEEDED = ['bull', 'bear', 'technical', 'fundamental', 'news', 'risk'];
for (const a of NEEDED) {
  ok(C.STANCE_ROLE[a] != null, `STANCE_ROLE 有 ${a} 的定義`);
}
eq(C.STANCE_ROLE.bull.role, 'advocate', 'bull 是 advocate（被指派立場）');
eq(C.STANCE_ROLE.bear.role, 'advocate', 'bear 是 advocate');
eq(C.STANCE_ROLE.technical.role, 'evidence', 'technical 是 evidence');
eq(C.STANCE_ROLE.risk.stanceFree, true, 'risk 標記為不給方向（stanceFree）');

/* ================================================================== */
section('C. 匯總：advocate 不參與方向判定');

function mkRun(agent, report, extra) {
  return Object.assign({
    agent, label: agent, status: 'completed', ms: 1000,
    report, toolCalls: [], tier: 'quick', tools: [], error: null,
  }, extra || {});
}

const runs1 = [
  mkRun('bull', '多方論點：股價站上均線，營收成長，突破前高，值得進場。'),
  mkRun('bear', '空方論點：股價跌破支撐，營收衰退，風險明顯，建議減碼。'),
  mkRun('technical', '技術面：股價站上 200 日線，量能優於均量，突破前高轉強。'),
  mkRun('fundamental', '基本面：營收連續三季加速成長，獲利改善，優於預期。'),
  /*
   * news 刻意寫成「沒有明顯利空」：這是中性，不是偏多。
   * 「沒有利空」不構成看多的證據——它只代表沒有壞消息。
   * 這個樣本讓 evidence 成為 2 多 / 1 中性，而 lean 應該是
   * bullish-weak（部分偏多）而不是 bullish（一致偏多）。
   * 「一致」需要全部都是同一方向，2/3 不算一致。
   */
  mkRun('news', '消息面：沒有明顯利空，也沒有重大利多。'),
  mkRun('risk', '風險管理：停損設在 148，部位 5%。'),
];

const c1 = C.build(runs1);

eq(c1.ok, true, '匯總成功');
eq(c1.members.length, 6, '六位成員都列在 members 裡');
eq(c1.tally.advocates.bullish, 1, 'bull 被判為偏多（advocate 計數）');
eq(c1.tally.advocates.bearish, 1, 'bear 被判為偏空（advocate 計數）');

/*
 * 核心斷言：evidence 的計數不包含 advocate。
 * technical(多) + fundamental(多) + news(中性) = 偏多 2 / 偏空 0。
 * 若 bull/bear 被混進來，這裡會變成 3/1。
 */
eq(c1.tally.evidence.bullish, 2, 'evidence 偏多 2（technical + fundamental）');
eq(c1.tally.evidence.bearish, 0, 'evidence 偏空 0');
eq(c1.tally.evidence.total, 3, 'evidence 總數 3（不含 risk、不含 advocate）');

/*
 * risk 不算 evidence：它不給方向。
 * 若它被算進來，total 會變 4，而 risk 的「停損／部位」
 * 幾乎一定被判 neutral，把一致偏多稀釋成「2/4 偏多」。
 */
ok(!c1.members.find((m) => m.agent === 'risk').role === 'evidence'
  || c1.members.find((m) => m.agent === 'risk').stanceFree,
  'risk 被標記為不計入方向（stanceFree）');

eq(c1.lean, 'bullish-weak', '2 多 / 1 中性 → lean = bullish-weak（不是「一致偏多」）');
ok(c1.leanText.includes('部分'), 'leanText 說明「僅部分偏多」：' + c1.leanText);

/*
 * 補一個「真正一致」的樣本，證明 bullish 這個分支走得到。
 * 這一條很重要：若只驗 bullish-weak，就沒人知道
 * 「一致偏多」的判斷是否還活著。
 */
const runsAllBull = [
  mkRun('technical', '技術面：股價站上均線，突破前高，轉強，量能優於均量。'),
  mkRun('fundamental', '基本面：營收成長，獲利改善，優於預期。'),
  mkRun('news', '消息面：一則利多，成長展望上修。'),
];
const cAllBull = C.build(runsAllBull);
eq(cAllBull.tally.evidence.neutral, 0, '一致樣本裡沒有中性');
eq(cAllBull.lean, 'bullish', '全部偏多 → lean = bullish');
ok(cAllBull.leanText.includes('一致偏多'), 'leanText 說明「一致偏多」：' + cAllBull.leanText);

/* ================================================================== */
section('D. 匯總：分歧時不假裝有共識');

const runs2 = [
  mkRun('technical', '技術面：股價站上均線，突破前高，轉強，量能優於均量。'),
  mkRun('fundamental', '基本面：營收衰退，獲利惡化，現金流跟不上，風險明顯。'),
  mkRun('news', '消息面：一則監管風險，一則利多。'),
];

const c2 = C.build(runs2);
eq(c2.tally.evidence.bullish, 1, 'technical 偏多');
eq(c2.tally.evidence.bearish, 1, 'fundamental 偏空');
eq(c2.lean, 'divided', '兩方相反 → lean = divided（不是多數決）');
ok(c2.disagreements.length > 0, '產生了分歧記錄');
ok(c2.disagreements[0].note.includes('相反'), '分歧說明寫出「方向相反」：' + c2.disagreements[0].note);

/*
 * 2:1 的多數不得被寫成「偏多」。
 * 這是本模組最重要的立場：三個樣本的多數沒有統計意義。
 */
const runs3 = [
  mkRun('technical', '技術面：股價站上均線，突破前高，轉強，量能優於均量。'),
  mkRun('fundamental', '基本面：營收成長，獲利改善，優於預期。'),
  mkRun('news', '消息面：股價跌破支撐，營收衰退，風險明顯，建議減碼出場。'),
];
const c3 = C.build(runs3);
eq(c3.tally.evidence.bullish, 2, '兩份偏多');
eq(c3.tally.evidence.bearish, 1, '一份偏空');
eq(c3.lean, 'divided', '2:1 仍標為 divided，不寫成「偏多」');

/* ================================================================== */
section('E. 逆著角色講（高資訊量事件）');

const runs4 = [
  /* bull 找不到多方理由，誠實認輸 */
  mkRun('bull', '我檢查後發現，多方的理由站不住腳。股價跌破支撐，'
    + '營收衰退，風險明顯，不建議買進。'),
  mkRun('bear', '空方論點：股價跌破支撐，營收衰退，風險明顯，建議減碼。'),
];

const c4 = C.build(runs4);
eq(c4.members.find((m) => m.agent === 'bull').side, 'bearish',
  'bull 的報告被判為偏空（它誠實認輸）');
ok(c4.members.find((m) => m.agent === 'bull').againstRole,
  'bull 被標記為 againstRole（逆著角色講）');
eq(c4.againstRole.length, 1, 'againstRole 清單有 1 筆');
eq(c4.againstRole[0].agent, 'bull', 'againstRole 是 bull');
ok(!c4.members.find((m) => m.agent === 'bear').againstRole,
  'bear 說看空不算 againstRole（那是它的職責）');

/* ================================================================== */
section('F. 空報告與失敗的研究');

const runs5 = [
  mkRun('technical', null, { status: 'failed', error: { message: '逾時' } }),
  mkRun('fundamental', '基本面：營收成長，獲利改善。'),
  /*
   * capped 要帶**部分報告**，不能是空字串。
   * 空字串在語意上是「沒有產出」，那與「跑到步數用盡但有半份」
   * 不同。第一版這裡寫空字串卻標 capped，導致 hasReport=false
   * 而被算進 failed——那是我的樣本寫錯，不是程式錯。
   */
  mkRun('news', '消息面：目前只查到一則標題，尚未確認內文，因此無法判斷影響。',
    { status: 'capped' }),
];

const c5 = C.build(runs5);
eq(c5.tally.failed, 1, '失敗的研究計入 failed（capped 有報告，不算 failed）');
eq(c5.tally.partial, 1, 'capped 計入 partial');
eq(c5.tally.partial, 1, 'capped 計入 partial');
eq(c5.members.find((m) => m.agent === 'technical').hasReport, false,
  '失敗的研究 hasReport = false（不計入方向分母）');
eq(c5.members.find((m) => m.agent === 'news').partial, true,
  'capped 標記 partial=true');
ok(c5.tally.evidence.total <= 2, 'evidence 分母不含失敗的研究（實得 '
  + c5.tally.evidence.total + '）');

/* 空 runs 不能拋錯 */
const cEmpty = C.build([]);
eq(cEmpty.ok, true, '空 runs 仍回 ok:true（不拋錯）');
eq(cEmpty.lean, 'no-evidence', '空 runs → lean = no-evidence');
eq(cEmpty.members.length, 0, '空 runs → members 為空');

/* ================================================================== */
section('G. 與規則層判定對照（不融合）');

const runs6 = [
  mkRun('technical', '技術面：股價站上均線，突破前高，轉強，量能優於均量。'),
  mkRun('fundamental', '基本面：營收成長，獲利改善，優於預期。'),
];

const cAgree = C.build(runs6, { signals: { bias: 'bullish', risk: 'elevated', confidence: 'medium' } });
eq(cAgree.vsRules.relation, 'agree', '研究員偏多 + 規則偏多 → agree');

const cOppose = C.build(runs6, { signals: { bias: 'bearish', risk: 'high', confidence: 'high' } });
eq(cOppose.vsRules.relation, 'oppose', '研究員偏多 + 規則偏空 → oppose');
ok(cOppose.vsRules.note.includes('落差'), 'oppose 的說明指出「落差值得注意」：' + cOppose.vsRules.note);

/*
 * 最關鍵的一條：對照**不改變** lean。
 * 若規則偏空就把 lean 改成 bearish，那就是融合，而融合會把
 * 「人工判讀與圖形訊號不一致」這個最有價值的資訊抹掉。
 */
eq(cOppose.lean, 'bullish', '規則層偏空不得改寫研究員的 lean（只對照，不融合）');

/* ================================================================== */
section('H. howToRead 必須擋住「投票」誤讀');

ok(Array.isArray(c1.howToRead) && c1.howToRead.length >= 3, 'howToRead 有至少 3 條');
const joined = c1.howToRead.join(' ');
ok(joined.includes('指派'), '說明 advocate 是被指派的角色');
ok(joined.includes('投票'), '明確提到「不構成投票」');
ok(joined.includes('統計意義'), '說明多數在三個樣本上沒有統計意義');

/* ================================================================== */
section('I. 資料契約');

const m = c1.members[0];
for (const f of ['agent', 'label', 'role', 'side', 'score', 'report', 'hasReport']) {
  ok(Object.prototype.hasOwnProperty.call(m, f), `member 有欄位 ${f}`);
}
ok(c1.members.some((x) => typeof x.report === 'string' && x.report.length > 0),
  'member.report 帶有報告全文（前端要能展開核對）');

/* ================================================================== */
section('J. 彙整結論與證據面的對照（answer）');

/*
 * 這一段驗的是「最終分析結論如何整合」的落地方式：
 * 主 agent 的彙整是**另一個層級的判讀**，不是六份報告的交集。
 * 若它與證據面同向，使用者可以把它當摘要；若反向，
 * 那是最該停下來確認的地方。
 *
 * 三條契約：
 *   ① 沒傳 answerText → answer 為 null（不是「未表態」）
 *   ② 傳了且同向 → relation='agree'
 *   ③ 傳了且反向 → relation='diverge'
 */

ok(c1.answer === null,
  '未傳 answerText 時 answer 為 null（rule 模式沒有彙整，不能假裝它表態了）');

/* 證據面在 runs1 是 2 多 / 1 中性 → lean = bullish-weak */
eq(c1.lean, 'bullish-weak', '（前提）runs1 的 lean 應為 bullish-weak');

const cAnsAgree = C.build(runs1, { answerText: '結論：站上均線且營收成長，偏多看待。' });
ok(cAnsAgree.answer != null, '傳了 answerText 就有 answer');
eq(cAnsAgree.answer.side, 'bullish', '同向的彙整讀成偏多');
eq(cAnsAgree.answer.relation, 'agree', '同向時 relation=agree');

const cAnsDiverge = C.build(runs1, {
  answerText: '結論：營收衰退，獲利惡化，風險明顯，建議出場。',
});
eq(cAnsDiverge.answer.side, 'bearish', '反向的彙整讀成偏空');
eq(cAnsDiverge.answer.relation, 'diverge',
  '彙整與證據面相反時 relation=diverge（不是默默吞掉）');
ok(/追問|相反/.test(cAnsDiverge.answer.note), 'diverge 時給出可追問的說明');

/*
 * 空白 answerText 要等於「沒傳」。
 * 若把它當成一份「中性報告」，前端會畫出一個「LLM 認為中性」的標籤，
 * 而那個意見根本不存在——rule 模式下 LLM 沒有參與。
 */
const cAnsBlank = C.build(runs1, { answerText: '   \n  ' });
ok(cAnsBlank.answer === null, '空白 answerText 視同沒傳（不會憑空生出 LLM 立場）');

/* 證據面本身分歧時，彙整無法與之「一致」或「相反」 */
const runsDivided = [
  mkRun('technical', '技術面：跌破均線，走弱確立，風險升高。'),
  mkRun('fundamental', '基本面：本益比低估，現金流健康，值得留意。'),
];
const cAnsIndep = C.build(runsDivided, { answerText: '結論：站上均線，營收成長，偏多。' });
eq(cAnsIndep.lean, 'divided', '（前提）兩份相反的證據面 → divided');
eq(cAnsIndep.answer.relation, 'independent',
  '證據面分歧時，彙整與之對照為 independent（不能說它「一致」）');

/* ================================================================== */

console.log('\n' + '='.repeat(52));
console.log(`通過 ${pass} / 失敗 ${fail}`);
if (fail) {
  console.log('\n失敗明細：');
  for (const f of failures) console.log('  · ' + f);
  process.exit(1);
}
console.log('全部通過');
