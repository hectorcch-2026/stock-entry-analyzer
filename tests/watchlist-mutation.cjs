'use strict';

/**
 * lib/watchlist.js 變異測試
 * =========================
 *
 * 為什麼需要這一支：「單元測試全綠」不代表測試有用。
 * 一個永遠會通過的斷言，跟沒有斷言是一樣的——它只給你假的信心。
 * 這裡的作法是把原始碼逐條改成**錯誤版本**，確認測試會變紅；
 * 若某個變異仍然全綠，表示對應的測試根本沒在驗那件事。
 *
 * 每個變異都對應一個真實會發生的錯誤，不是憑空捏造：
 *   1. 代碼不正規化      → 大小寫不同就變兩筆（使用者會看到重複）
 *   2. 不冪等            → 連點兩下就多一筆
 *   3. 損壞檔默默清空    → 使用者的清單被吃掉，且沒有備份
 *   4. 非原子寫入        → 進程被重啟後留下半個 JSON
 *   5. 參數名不打錯也放行 → 測試跑到正式資料上
 *   6. 壞列不跳過        → 一筆壞資料讓整份清單讀不進來
 *   7. fromPick 不存     → 「這檔是從哪筆推介加進來的」永遠是空的
 *   8. 移除不判斷存在    → 移不掉也不講，按鈕看起來沒反應
 *   9. 排序不穩定        → 每次重載順序都變，使用者找不到東西
 *  10. symbolSet 不更新  → 推介頁的「已加入」永遠是錯的
 *
 * 用法：node tests/watchlist-mutation.cjs
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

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

const SRC = path.join(__dirname, '..', 'lib', 'watchlist.js');
const TEST = path.join(__dirname, 'watchlist-unit.cjs');

let pass = 0;
let fail = 0;
const failures = [];

function ok(name, cond, detail) {
  if (cond) { pass += 1; console.log(`  PASS  ${name}${detail ? '  ' + detail : ''}`); }
  else { fail += 1; failures.push(name); console.log(`  FAIL  ${name}${detail ? '  ' + detail : ''}`); }
}

/** 跑一次單元測試，回傳 { code, out } */
function runUnit(tmpDir) {
  const env = { ...process.env };
  try {
    const out = execFileSync(process.execPath, [TEST], {
      cwd: path.join(__dirname, '..'),
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { code: 0, out };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: `${e.stdout || ''}${e.stderr || ''}` };
  }
}

const original = fs.readFileSync(SRC, 'utf8');

/** 套用一個變異，跑測試，還原。回傳測試輸出 */
function mutate(label, from, to) {
  const idx = original.indexOf(from);
  if (idx === -1) {
    ok(`${label}｜變異可套用`, false, '找不到目標字串');
    return null;
  }
  const mutated = original.slice(0, idx) + to + original.slice(idx + from.length);
  assert.notStrictEqual(mutated, original, '變異必須真的改變內容');
  writeFileSafe(SRC, mutated, 'utf8');
  try {
    const r = runUnit();
    return r;
  } finally {
    writeFileSafe(SRC, original, 'utf8');
  }
}

console.log('\n觀察清單變異測試：把正確程式改成錯誤版本，確認測試會變紅\n');

/* ---- 先確認基準是綠的，否則後面的「變紅」沒有意義 ---- */
const baseline = runUnit();
ok('基準：原始程式測試全綠', baseline.code === 0,
  baseline.code === 0 ? '' : '基準就不是綠的，後續變異結果不可信');

/* ---- 1. 代碼不正規化 ---- */
{
  const r = mutate('代碼不正規化',
    '  return String(sym == null ? \'\' : sym).trim().toUpperCase();',
    '  return String(sym == null ? \'\' : sym);');
  if (r) ok('1 代碼不正規化 → 測試該變紅', r.code !== 0, r.code !== 0 ? '已變紅' : '仍全綠，測試沒在驗正規化');
}

/* ---- 2. 加入不冪等 ---- */
{
  const r = mutate('加入不冪等',
    '    if (existing) return { added: false, reason: \'已在觀察清單\', item: existing };',
    '    if (false) return { added: false, reason: \'已在觀察清單\', item: existing };');
  if (r) ok('2 加入不冪等 → 測試該變紅', r.code !== 0, r.code !== 0 ? '已變紅' : '仍全綠，測試沒在驗冪等');
}

/* ---- 3. 損壞檔默默清空（不備份） ---- */
{
  const r = mutate('損壞檔不備份',
    '      const bak = `${filePath}.corrupt-${Date.now()}`;\n      try { fs.renameSync(filePath, bak); } catch { /* 備份失敗不阻擋啟動 */ }\n      recovered = { reason: e.message, backup: bak };\n      return { loaded: false, corrupt: true };',
    '      try { fs.unlinkSync(filePath); } catch { /* 直接刪掉 */ }\n      return { loaded: false, corrupt: true };');
  if (r) ok('3 損壞檔直接刪除 → 測試該變紅', r.code !== 0, r.code !== 0 ? '已變紅' : '仍全綠，測試沒在驗備份');
}

/* ---- 4. 非原子寫入（直接寫目標檔） ---- */
{
  const r = mutate('非原子寫入',
    '      const tmp = `${filePath}.tmp`;\n      fs.writeFileSync(tmp, JSON.stringify(state, null, 1), \'utf8\');',
    '      const tmp = `${filePath}.tmp`;\n      fs.writeFileSync(filePath, JSON.stringify(state, null, 1), \'utf8\');');
  if (r) ok('4 不寫 tmp → 測試該變紅（會留下 .tmp 或壞檔）', r.code !== 0, r.code !== 0 ? '已變紅' : '仍全綠，測試沒在驗原子性');
}

/* ---- 5. 參數名打錯也放行 ---- */
{
  const r = mutate('不打錯也放行',
    '    if (Object.prototype.hasOwnProperty.call(opts, k)) {',
    '    if (false) {');
  if (r) ok('5 移除參數名守衛 → 測試該變紅', r.code !== 0, r.code !== 0 ? '已變紅' : '仍全綠，測試沒在驗守衛');
}

/* ---- 6. 壞列不跳過 ---- */
{
  const r = mutate('壞列不跳過',
    '      .filter((x) => x && isValidSymbol(normSymbol(x.symbol)))',
    '      .filter(() => true)');
  if (r) ok('6 壞列不跳過 → 測試該變紅', r.code !== 0, r.code !== 0 ? '已變紅' : '仍全綠，測試沒在驗壞列');
}

/* ---- 7. fromPick 不存 ---- */
{
  const r = mutate('fromPick 不存',
    '      fromPick: o.fromPick ? String(o.fromPick).slice(0, 80) : null,',
    '      fromPick: null,');
  if (r) ok('7 丟棄 fromPick → 測試該變紅', r.code !== 0, r.code !== 0 ? '已變紅' : '仍全綠，測試沒在驗來源');
}

/* ---- 8. 移除不判斷存在 ---- */
{
  const r = mutate('移除不判斷存在',
    '    if (idx === -1) return { removed: false, reason: \'不在觀察清單\' };',
    '    if (idx === -1) return { removed: true };');
  if (r) ok('8 移除不存在的也回成功 → 測試該變紅', r.code !== 0, r.code !== 0 ? '已變紅' : '仍全綠，測試沒在驗移除');
}

/* ---- 9. 排序不穩定 ---- */
{
  const r = mutate('排序不穩定',
    '      return a.symbol.localeCompare(b.symbol);',
    '      return 0;');
  if (r) ok('9 同時間加入不依代碼排序 → 測試該變紅', r.code !== 0, r.code !== 0 ? '已變紅' : '仍全綠，測試沒在驗穩定排序');
}

/* ---- 10. symbolSet 不更新 ---- */
{
  const r = mutate('symbolSet 失效',
    '    return new Set(state.items.map((x) => x.symbol));',
    '    return new Set();');
  if (r) ok('10 symbolSet 永遠空 → 測試該變紅', r.code !== 0, r.code !== 0 ? '已變紅' : '仍全綠，測試沒在驗 symbolSet');
}

/* ---- 11. 組別 id 會撞（中文名剝光非英數後同一個 ms） ----
   這是實際發生過的缺陷，不是假設：'AI 晶片' 與 'AI 代工'
   都剩 'AI'，同毫秒建立即同 id。後果是重載少一組、
   或同一檔同時出現在兩組。

   ⚠ 變異點要挑對。這支函式有**三層冗餘**保證唯一：遞增序號、
     isTaken 檢查、以及 200 次都撞之後的 Math.random 保底。
     只拆掉其中一層，其餘兩層照樣接住 → 測試仍全綠，但那是
     「假變異」（拆掉的不是唯一性來源），不是測試沒用。
     試過三種單點拆法全都存活，正好證明冗餘是真的。
     所以這裡直接換成**歷史上的樸素版本**（單靠名字＋毫秒），
     那才是真正會撞號、也真正發生過的那個實作。 */
{
  const r = mutate('組別 id 退回樸素實作',
    '  for (let i = 0; i < 200; i += 1) {\n    groupSeq += 1;\n    const cand = `g${base}${groupSeq.toString(36)}${Date.now().toString(36).slice(-3)}`;\n    if (!taken(cand)) return cand;\n  }\n  // 理論上到不了這裡；真到了也不能回一個可能重複的 id\n  return `g${base}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;',
    '  void taken;\n  return `g${base}${Date.now().toString(36).slice(-3)}`;');
  if (r) ok('11 退回樸素 id 產生器 → 中文名撞號，測試該變紅', r.code !== 0,
    r.code !== 0 ? '已變紅' : '仍全綠，測試沒在驗 id 唯一性');
}

/* ---- 12. 刪除組別時把股票一起刪掉 ----
   使用者按的是「刪除組別」，不是「刪除裡面 20 檔」。
   這是整個功能最危險的一步，必須有斷言釘住。 */
{
  const r = mutate('刪組別連股票一起刪',
    '      if (it.groupId === g.id) { it.groupId = null; affected += 1; }',
    '      if (it.groupId === g.id) { affected += 1; }');
  if (r) {
    /* 把「降級為 null」改成「不動 groupId」：項目會變成懸空指標，
       股票還在但從所有組別區塊消失。L21 驗數量不變，
       L26 驗懸空指標要降級 —— 兩者之一必須抓到。 */
    ok('12a 刪組別不解除歸屬 → 測試該變紅', r.code !== 0,
      r.code !== 0 ? '已變紅' : '仍全綠，測試沒在驗刪組語意');
  }
}

/* ---- 13. 刪除組別時把股票一起刪掉 ----
   使用者按的是「刪除組別」，不是「刪除裡面 20 檔」。
   這是整個功能最危險的一步，必須有斷言釘住。

   ⚠ 變異點必須在「清 groupId 的迴圈」**之前**：若插在 filter groups
     那一行（迴圈之後），此時 items 的 groupId 已全部被設成 null，
     `filter(x => x.groupId !== g.id)` 過濾不到任何東西 —— 那是 no-op，
     不是「刪掉股票」。先前寫在那裡得到「仍全綠」，是被假變異誤導。
     真正會弄丟資料的寫法是把降級迴圈換成刪除。 */
{
  const r = mutate('刪組別時把股票一起刪掉',
    '    for (const it of state.items) {\n      if (it.groupId === g.id) { it.groupId = null; affected += 1; }\n    }',
    '    for (const it of state.items) {\n      if (it.groupId === g.id) { affected += 1; }\n    }\n    const doomed = state.items.filter((x) => x.groupId === g.id).map((x) => x.symbol);\n    state.items = state.items.filter((x) => x.groupId !== g.id);\n    void doomed;');
  if (r) ok('13 刪組別時把 items 一起刪掉 → 測試該變紅', r.code !== 0,
    r.code !== 0 ? '已變紅' : '仍全綠，測試沒在驗股票必須存活');
}

/* ---- 14. 讀檔時懸空 groupId 不降級 ----
   留著懸空指標，該項目在每個組別裡都對不到 → 從畫面消失，
   但檔案裡還在。比刪掉更難查。 */
{
  const r = mutate('懸空 groupId 不降級',
    '          groupId: gid && validIds[gid] ? gid : null,',
    '          groupId: gid,');
  if (r) ok('14 懸空 groupId 原樣保留 → 測試該變紅', r.code !== 0,
    r.code !== 0 ? '已變紅' : '仍全綠，測試沒在驗降級');
}

/* ---- 15. 遷移時把 v1 的資料丟掉 ----
   「升級把使用者清單吃掉」是最嚴重的一種缺陷。 */
{
  const r = mutate('遷移丟掉 items',
    '  const items = Array.isArray(raw && raw.items) ? raw.items : [];',
    '  const items = [];');
  if (r) ok('15 遷移不帶 items → 測試該變紅', r.code !== 0,
    r.code !== 0 ? '已變紅' : '仍全綠，測試沒在驗遷移保值');
}

/* ---- 16. 改名沒有真的改 ---- */
{
  const r = mutate('改名沒生效',
    '    g.name = nm;\n    return { renamed: true, group: Object.assign({}, g), before };',
    '    return { renamed: true, group: Object.assign({}, g), before };');
  if (r) ok('16 改名只回成功卻沒寫入 → 測試該變紅', r.code !== 0,
    r.code !== 0 ? '已變紅' : '仍全綠，測試沒在驗改名持久化');
}

/* ---- 17. 改名成空白也放行 ---- */
{
  const r = mutate('改名可改空白',
    '    const nm = String(name == null ? \'\' : name).trim().slice(0, 40);\n    if (!nm) return { renamed: false, reason: \'組別名稱不能空白\' };',
    '    const nm = String(name == null ? \'\' : name).trim().slice(0, 40);\n    if (!nm) return { renamed: true, group: Object.assign({}, g) };');
  if (r) ok('17 改成空白名也回成功 → 測試該變紅', r.code !== 0,
    r.code !== 0 ? '已變紅' : '仍全綠，測試沒在驗空名守衛');
}

/* ---- 18. sanitizeGroups 不去重複 id ----
   不去重的話，兩組同 id 會讓 grouped() 把同一批項目渲染兩次，
   使用者會以為「分組跑到另一組去了」。 */
{
  const r = mutate('組別 id 不去重',
    '      if (!id || seen[id]) continue;',
    '      if (!id) continue;');
  if (r) ok('18 重複 id 的組別不去重 → 測試該變紅', r.code !== 0,
    r.code !== 0 ? '已變紅' : '仍全綠，測試沒在驗組別去重');
}

/* ---- 19. moveToGroup 不看組別是否存在 ---- */
{
  const r = mutate('移到不存在的組別也放行',
    '    if (gid && !findGroup(gid)) {\n      return { moved: false, reason: \'找不到這個組別\' };\n    }',
    '    if (false) {\n      return { moved: false, reason: \'找不到這個組別\' };\n    }');
  if (r) ok('19 移到不存在的組別照樣寫入 → 測試該變紅', r.code !== 0,
    r.code !== 0 ? '已變紅' : '仍全綠，測試沒在驗組別存在性');
}

/* ---- 20. grouped() 不給未分組 ----
   未分組若被漏掉，那些股票在介面上就完全看不到（沒有任何區塊收容）。 */
{
  const r = mutate('grouped 漏掉未分組',
    '      ungrouped: all.filter((it) => !it.groupId),',
    '      ungrouped: [],');
  if (r) ok('20 grouped() 不付未分組 → 測試該變紅', r.code !== 0,
    r.code !== 0 ? '已變紅' : '仍全綠，測試沒在驗未分組');
}

/* ---- 還原後必須回到全綠（確認還原成功，不是留下壞檔） ---- */
const after = runUnit();
ok('結束後原始碼已還原且測試全綠', after.code === 0, after.code === 0 ? '' : '還原失敗');

console.log(`\n========== 變異測試：${pass} 通過 / ${fail} 失敗 ==========`);
if (fail) {
  console.log('\n失敗明細：');
  failures.forEach((f) => console.log(` - ${f}`));
}
process.exit(fail === 0 ? 0 : 1);
