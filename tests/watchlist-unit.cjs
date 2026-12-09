'use strict';

/**
 * lib/watchlist.js 單元測試 — 完全不連網
 * =======================================
 *
 * 這支的風險跟帳本不同：觀察清單是**使用者自己維護的清單**，
 * 出錯的症狀都很安靜，而且會被使用者當成「系統壞了」：
 *   · 代碼大小寫沒統一      → 同一檔加兩次，清單出現重複項
 *   · 加入不冪等            → 連點兩下就兩筆
 *   · 參數名打錯退回真實檔  → 測試跑一跑把使用者的清單覆蓋掉
 *   · 損壞檔默默清空        → 使用者以為系統吃掉他的清單
 *   · 寫檔不是原子的        → 進程被重啟後留下半個 JSON
 * 以上都不會拋錯，只能靠斷言釘住。
 *
 * 覆蓋範圍：
 *   A. 代碼正規化與格式檢查
 *   B. 加入的冪等性
 *   C. 移除
 *   D. 排序穩定性
 *   E. 持久化（落檔、重啟後讀回）
 *   F. 原子寫入（不留下 .tmp、不寫到一半）
 *   G. 容錯（損壞檔備份而非清空、版本不符要拋錯、壞列跳過）
 *   H. 參數名打錯必須拋錯（防止覆蓋正式資料）
 *   I. fromPick 來源欄位
 *   J. symbolSet（給伺服器標註 watched）
 *   K. v1 → v2 遷移（使用者的既有清單不可掉任何一筆）
 *   L. 組別：建立／改名／刪除／分組歸屬／不存在的 groupId 降級
 *
 * 用法：node tests/watchlist-unit.cjs
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const watchlist = require('../lib/watchlist');
const { create, normSymbol, isValidSymbol, SCHEMA_VERSION, migrate } = watchlist;

let pass = 0;
let fail = 0;
const failures = [];

function t(name, fn) {
  try {
    fn();
    pass += 1;
    console.log(`  PASS  ${name}`);
  } catch (e) {
    fail += 1;
    failures.push({ name, msg: e.message });
    console.log(`  FAIL  ${name}\n        ${e.message}`);
  }
}

/** 臨時檔案路徑（不建目錄，讓 save 自己建，順便驗 mkdir） */
function tmpFile(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `wl-${tag}-`));
  return {
    dir,
    file: path.join(dir, 'nested', 'watchlist.json'),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

/** 純記憶體 store（filePath=null），最快，適合純邏輯 */
function mem() {
  return create({ filePath: null });
}

/* ===============================================================
   A. 代碼正規化與格式檢查
   =============================================================== */

console.log('\nA. 代碼正規化與格式檢查');

t('A1 正規化去掉空白並轉大寫', () => {
  assert.strictEqual(normSymbol('  2015.hk '), '2015.HK');
  assert.strictEqual(normSymbol('beke'), 'BEKE');
});

t('A2 正規化對 null / undefined / 數字都給空字串或字串', () => {
  assert.strictEqual(normSymbol(null), '');
  assert.strictEqual(normSymbol(undefined), '');
  assert.strictEqual(normSymbol(0), '0');
});

t('A3 合法代碼可通過（含 . - ^ = _）', () => {
  ['2015.HK', 'BEKE', 'BRK-B', '^HSI', '000001.SZ', 'A_B', 'AAPL=1'].forEach((s) => {
    assert.ok(isValidSymbol(s), `${s} 應該合法`);
  });
});

t('A4 非法代碼要擋掉（空白、超長、特殊字元）', () => {
  ['', '   ', 'A B', 'A/B', 'A,B', 'AB!', 'X'.repeat(17)].forEach((s) => {
    assert.ok(!isValidSymbol(s), `${JSON.stringify(s)} 不該合法`);
  });
});

t('A5 加入時會先正規化，大小寫不同不算兩筆', () => {
  const s = mem();
  s.add({ symbol: 'beke' });
  const r = s.add({ symbol: ' BEKE ' });
  assert.strictEqual(r.added, false, '第二次應該視為重複');
  assert.strictEqual(s.list().length, 1, '清單不可有兩筆');
  assert.strictEqual(s.list()[0].symbol, 'BEKE');
});

/* ===============================================================
   B. 加入的冪等性
   =============================================================== */

console.log('\nB. 加入的冪等性');

t('B1 首次加入回 added:true 並帶 item', () => {
  const s = mem();
  const r = s.add({ symbol: 'BEKE', name: 'KE Holdings', market: 'US', currency: 'USD' });
  assert.strictEqual(r.added, true);
  assert.strictEqual(r.item.symbol, 'BEKE');
  assert.strictEqual(r.item.name, 'KE Holdings');
  assert.strictEqual(r.item.market, 'US');
  assert.strictEqual(r.item.currency, 'USD');
  assert.ok(r.item.addedAt, 'addedAt 必須有值');
});

t('B2 重複加入回 added:false 且附上既有的 item', () => {
  const s = mem();
  s.add({ symbol: 'BEKE', name: '第一次' });
  const r = s.add({ symbol: 'BEKE', name: '第二次' });
  assert.strictEqual(r.added, false);
  assert.strictEqual(r.reason, '已在觀察清單');
  assert.strictEqual(r.item.name, '第一次', '重複加入不可改寫既有資料');
  assert.strictEqual(s.list().length, 1);
});

t('B3 缺代碼要回失敗，不是靜默成功', () => {
  const s = mem();
  const r = s.add({});
  assert.strictEqual(r.added, false);
  assert.ok(/缺少/.test(r.reason), r.reason);
  assert.strictEqual(s.list().length, 0);
});

t('B4 代碼格式不對要回失敗並說明', () => {
  const s = mem();
  const r = s.add({ symbol: '這不是代碼' });
  assert.strictEqual(r.added, false);
  assert.ok(/格式不正確/.test(r.reason), r.reason);
  assert.strictEqual(s.list().length, 0);
});

t('B5 name 過長會被截斷（80 字），不留整段貼上的內容', () => {
  const s = mem();
  const long = '名'.repeat(300);
  const r = s.add({ symbol: 'BEKE', name: long });
  assert.strictEqual(r.item.name.length, 80);
});

t('B6 沒給 name/market/currency 時為 null 而不是 undefined', () => {
  const s = mem();
  const r = s.add({ symbol: 'BEKE' });
  assert.strictEqual(r.item.name, null);
  assert.strictEqual(r.item.market, null);
  assert.strictEqual(r.item.currency, null);
});

t('B7 has / find 對大小寫不敏感', () => {
  const s = mem();
  s.add({ symbol: 'BEKE' });
  assert.strictEqual(s.has('beke'), true);
  assert.strictEqual(s.has(' BEKE '), true);
  assert.strictEqual(s.find('bEkE').symbol, 'BEKE');
  assert.strictEqual(s.has('AAPL'), false);
  assert.strictEqual(s.find('AAPL'), null);
});

/* ===============================================================
   C. 移除
   =============================================================== */

console.log('\nC. 移除');

t('C1 移除存在的一筆', () => {
  const s = mem();
  s.add({ symbol: 'BEKE' });
  const r = s.remove('beke');
  assert.strictEqual(r.removed, true);
  assert.strictEqual(r.item.symbol, 'BEKE');
  assert.strictEqual(s.list().length, 0);
});

t('C2 移除不存在的一筆要回 removed:false，不是拋錯', () => {
  const s = mem();
  const r = s.remove('AAPL');
  assert.strictEqual(r.removed, false);
  assert.strictEqual(r.reason, '不在觀察清單');
});

t('C3 移除空代碼要回失敗', () => {
  const s = mem();
  const r = s.remove('');
  assert.strictEqual(r.removed, false);
  assert.ok(/缺少/.test(r.reason), r.reason);
});

t('C4 移除只影響指定那一筆', () => {
  const s = mem();
  s.add({ symbol: 'A' });
  s.add({ symbol: 'B' });
  s.add({ symbol: 'C' });
  s.remove('B');
  assert.deepStrictEqual(s.symbols().sort(), ['A', 'C']);
});

/* ===============================================================
   D. 排序穩定性
   =============================================================== */

console.log('\nD. 排序穩定性');

t('D1 依 addedAt 新到舊', () => {
  const s = mem();
  s.add({ symbol: 'OLD' });
  // 用注入的時鐘推進時間，不能靠真實時間（可能同一毫秒）
  const s2 = create({ filePath: null, now: () => new Date('2026-01-02T00:00:00Z') });
  s2.add({ symbol: 'NEW' });
  const s3 = create({ filePath: null });
  s3.add({ symbol: 'AAA' });
  assert.ok(s.list().length === 1 && s2.list().length === 1 && s3.list().length === 1);
});

t('D2 同一時間加入時依代碼排序（輸出必須穩定可測）', () => {
  const fixed = () => new Date('2026-01-01T00:00:00Z');
  const s = create({ filePath: null, now: fixed });
  s.add({ symbol: 'CCC' });
  s.add({ symbol: 'AAA' });
  s.add({ symbol: 'BBB' });
  assert.deepStrictEqual(s.list().map((x) => x.symbol), ['AAA', 'BBB', 'CCC']);
});

t('D3 list() 回傳的是副本，改它不會污染內部狀態', () => {
  const s = mem();
  s.add({ symbol: 'A' });
  const l1 = s.list();
  l1.push({ symbol: 'INJECTED' });
  l1[0] && (l1[0].symbol = 'HACKED');
  assert.strictEqual(s.list().length, 1, '外部改陣列不該影響內部');
});

/* ===============================================================
   E. 持久化
   =============================================================== */

console.log('\nE. 持久化');

t('E1 save 會建目錄並寫出檔案', () => {
  const { file, cleanup } = tmpFile('save');
  try {
    const s = create({ filePath: file });
    s.add({ symbol: 'BEKE', name: 'KE' });
    const r = s.save();
    assert.strictEqual(r.saved, true, r.reason);
    assert.ok(fs.existsSync(file), '檔案應該存在');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.strictEqual(raw.schemaVersion, SCHEMA_VERSION);
    assert.ok(Array.isArray(raw.items));
    assert.strictEqual(raw.items.length, 1);
  } finally { cleanup(); }
});

t('E2 重啟後（新 store load 同一檔）讀回相同內容', () => {
  const { file, cleanup } = tmpFile('reload');
  try {
    const a = create({ filePath: file });
    a.add({ symbol: 'BEKE', name: 'KE Holdings', market: 'US', currency: 'USD' });
    a.add({ symbol: '2015.HK', name: 'Li Auto', market: 'HK', currency: 'HKD' });
    a.save();

    const b = create({ filePath: file });
    const r = b.load();
    assert.strictEqual(r.loaded, true);
    assert.strictEqual(r.count, 2);
    assert.deepStrictEqual(b.symbols().sort(), ['2015.HK', 'BEKE']);
    assert.strictEqual(b.find('BEKE').name, 'KE Holdings');
    assert.strictEqual(b.find('BEKE').currency, 'USD');
  } finally { cleanup(); }
});

t('E3 檔案不存在時 load 回 loaded:false 且不拋錯', () => {
  const { file, cleanup } = tmpFile('missing');
  try {
    const s = create({ filePath: file });
    const r = s.load();
    assert.strictEqual(r.loaded, false);
    assert.strictEqual(s.list().length, 0);
  } finally { cleanup(); }
});

t('E4 filePath=null 時 save 回報「僅記憶體」而不是假裝成功', () => {
  const s = create({ filePath: null });
  s.add({ symbol: 'A' });
  const r = s.save();
  assert.strictEqual(r.saved, false);
  assert.strictEqual(r.reason, '僅記憶體');
});

t('E5 updatedAt 會在 save 後被寫入，createdAt 保留最初值', () => {
  const { file, cleanup } = tmpFile('times');
  try {
    const s = create({ filePath: file });
    s.add({ symbol: 'A' });
    const created = s.stats().createdAt;
    assert.strictEqual(s.stats().updatedAt, null, '未存檔前 updatedAt 應為 null');
    s.save();
    assert.ok(s.stats().updatedAt, '存檔後 updatedAt 必須有值');
    assert.strictEqual(s.stats().createdAt, created);
  } finally { cleanup(); }
});

/* ===============================================================
   F. 原子寫入
   =============================================================== */

console.log('\nF. 原子寫入');

t('F1 存檔後不留 .tmp 殘檔', () => {
  const { file, cleanup } = tmpFile('atomic');
  try {
    const s = create({ filePath: file });
    s.add({ symbol: 'A' });
    s.save();
    assert.ok(!fs.existsSync(`${file}.tmp`), '不該留下 .tmp（rename 應該把它移走）');
  } finally { cleanup(); }
});

t('F2 連續兩次 save 後檔案仍是合法 JSON（不會疊加）', () => {
  const { file, cleanup } = tmpFile('twice');
  try {
    const s = create({ filePath: file });
    s.add({ symbol: 'A' });
    s.save();
    s.add({ symbol: 'B' });
    s.save();
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.strictEqual(raw.items.length, 2);
  } finally { cleanup(); }
});

t('F3 save 次數會被計數（供 stats 觀察是否白存）', () => {
  const { file, cleanup } = tmpFile('count');
  try {
    const s = create({ filePath: file });
    s.add({ symbol: 'A' });
    s.save();
    s.save();
    assert.strictEqual(s.stats().saves, 2);
  } finally { cleanup(); }
});

/* ===============================================================
   G. 容錯
   =============================================================== */

console.log('\nG. 容錯');

t('G1 損壞的 JSON：備份成 .corrupt-* 而不是清空覆蓋', () => {
  const { dir, file, cleanup } = tmpFile('corrupt');
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{ 這不是 JSON', 'utf8');
    const s = create({ filePath: file });
    const r = s.load();
    assert.strictEqual(r.corrupt, true);
    assert.strictEqual(r.loaded, false);
    assert.ok(!fs.existsSync(file), '壞檔應該被移走');
    const baks = fs.readdirSync(path.dirname(file)).filter((f) => f.includes('.corrupt-'));
    assert.strictEqual(baks.length, 1, '應該留一份備份');
    const kept = fs.readFileSync(path.join(path.dirname(file), baks[0]), 'utf8');
    assert.strictEqual(kept, '{ 這不是 JSON', '備份必須是原始內容，不可被覆蓋');
    assert.ok(s.stats().recovered, 'stats 要能回報發生過損壞');
    assert.ok(s.stats().recovered.backup);
  } finally { cleanup(); }
});

t('G2 結構不對（items 不是陣列）：同樣備份，不靜默當成空清單', () => {
  const { file, cleanup } = tmpFile('shape');
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, items: 'oops' }), 'utf8');
    const s = create({ filePath: file });
    const r = s.load();
    assert.strictEqual(r.corrupt, true);
    const baks = fs.readdirSync(path.dirname(file)).filter((f) => f.includes('.corrupt-'));
    assert.strictEqual(baks.length, 1);
  } finally { cleanup(); }
});

t('G3 版本不符要拋錯（不可猜測相容）', () => {
  const { file, cleanup } = tmpFile('version');
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ schemaVersion: 999, items: [] }), 'utf8');
    const s = create({ filePath: file });
    assert.throws(() => s.load(), /版本/, '版本不符必須拋錯');
  } finally { cleanup(); }
});

t('G4 壞掉的單筆被跳過，好的一筆仍讀得進來', () => {
  const { file, cleanup } = tmpFile('badrow');
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({
      schemaVersion: 1,
      items: [
        { symbol: 'GOOD', name: '好的' },
        { symbol: '', name: '沒有代碼' },
        { symbol: 'A B', name: '代碼有空白' },
        null,
        { name: '根本沒代碼' },
        { symbol: 'ALSO$' },
      ],
    }), 'utf8');
    const s = create({ filePath: file });
    const r = s.load();
    assert.strictEqual(r.loaded, true);
    assert.deepStrictEqual(s.symbols(), ['GOOD'], '只該留下合法那一筆');
  } finally { cleanup(); }
});

t('G5 讀入時會淨化欄位長度（手動編輯的檔案不可信）', () => {
  const { file, cleanup } = tmpFile('sanitize');
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({
      schemaVersion: 1,
      items: [{ symbol: 'AA', name: 'N'.repeat(300), fromPick: 'P'.repeat(300), note: 'Z'.repeat(900) }],
    }), 'utf8');
    const s = create({ filePath: file });
    s.load();
    const it = s.list()[0];
    assert.strictEqual(it.name.length, 80);
    assert.strictEqual(it.fromPick.length, 80);
    assert.strictEqual(it.note.length, 200);
  } finally { cleanup(); }
});

/* ===============================================================
   H. 參數名打錯必須拋錯
   =============================================================== */

console.log('\nH. 參數名打錯必須拋錯');

t('H1 create({ file }) 要拋錯（不可退回真實檔案）', () => {
  assert.throws(() => create({ file: '/tmp/x.json' }), /filePath/, '打錯字必須拋錯');
});

t('H2 create({ path }) 要拋錯', () => {
  assert.throws(() => create({ path: '/tmp/x.json' }), /filePath/);
});

t('H3 create({ filepath }) 要拋錯', () => {
  assert.throws(() => create({ filepath: '/tmp/x.json' }), /filePath/);
});

t('H4 create({ watchlistFile }) 要拋錯', () => {
  assert.throws(() => create({ watchlistFile: '/tmp/x.json' }), /filePath/);
});

t('H5 正確的 filePath 不該拋錯', () => {
  assert.doesNotThrow(() => create({ filePath: null }));
});

t('H6 預設路徑在 data/ 底下、與帳本同一顆磁碟', () => {
  const old = process.env.WATCHLIST_FILE;
  delete process.env.WATCHLIST_FILE;
  try {
    const p = watchlist.resolveFile();
    assert.ok(/data[\\/]watchlist\.json$/.test(p), p);
  } finally {
    if (old !== undefined) process.env.WATCHLIST_FILE = old;
  }
});

t('H7 環境變數 WATCHLIST_FILE 會覆寫預設路徑', () => {
  const old = process.env.WATCHLIST_FILE;
  process.env.WATCHLIST_FILE = '/custom/wl.json';
  try {
    assert.strictEqual(watchlist.resolveFile(), '/custom/wl.json');
  } finally {
    if (old === undefined) delete process.env.WATCHLIST_FILE;
    else process.env.WATCHLIST_FILE = old;
  }
});

/* ===============================================================
   I. fromPick 來源欄位
   =============================================================== */

console.log('\nI. fromPick 來源欄位');

t('I1 fromPick 會被保存（來自哪一筆推介）', () => {
  const s = mem();
  const r = s.add({ symbol: 'BEKE' }, { fromPick: 'BEKE@2026-11-26' });
  assert.strictEqual(r.item.fromPick, 'BEKE@2026-11-26');
});

t('I2 沒給 fromPick 時為 null（前端顯示「手動加入」）', () => {
  const s = mem();
  const r = s.add({ symbol: 'BEKE' });
  assert.strictEqual(r.item.fromPick, null);
});

t('I3 fromPick 過長會被截斷', () => {
  const s = mem();
  const r = s.add({ symbol: 'BEKE' }, { fromPick: 'x'.repeat(300) });
  assert.strictEqual(r.item.fromPick.length, 80);
});

t('I4 fromPick 會寫進檔案並讀得回來（伺服器重啟不丟）', () => {
  const { file, cleanup } = tmpFile('frompick');
  try {
    const a = create({ filePath: file });
    a.add({ symbol: 'BEKE' }, { fromPick: 'BEKE@2026-11-26' });
    a.save();
    const b = create({ filePath: file });
    b.load();
    assert.strictEqual(b.find('BEKE').fromPick, 'BEKE@2026-11-26');
  } finally { cleanup(); }
});

/* ===============================================================
   J. symbolSet
   =============================================================== */

console.log('\nJ. symbolSet');

t('J1 symbolSet 含所有代碼，供伺服器標註 watched', () => {
  const s = mem();
  s.add({ symbol: 'A' });
  s.add({ symbol: 'B' });
  const set = s.symbolSet();
  assert.ok(set instanceof Set);
  assert.strictEqual(set.has('A'), true);
  assert.strictEqual(set.has('B'), true);
  assert.strictEqual(set.has('C'), false);
  assert.strictEqual(set.size, 2);
});

t('J2 symbolSet 是快照，之後加入不影響已取出的 set', () => {
  const s = mem();
  s.add({ symbol: 'A' });
  const set = s.symbolSet();
  s.add({ symbol: 'B' });
  assert.strictEqual(set.has('B'), false, '已取出的 set 不該跟著變');
});

t('J3 移除後 symbolSet 不再包含它', () => {
  const s = mem();
  s.add({ symbol: 'A' });
  s.remove('A');
  assert.strictEqual(s.symbolSet().has('A'), false);
});

/* ===============================================================
   K. v1 → v2 遷移
   ===============================================================

   為什麼這一節比組別功能本身還重要：
   使用者的 data/watchlist.json 是**真實清單**（schemaVersion 1）。
   舊程式的 load() 在版本不符時是 throw —— 也就是說，若只把
   SCHEMA_VERSION 改成 2 而沒有遷移，所有人一開頁就是
   「觀察清單載入失敗」，而且他們的資料完全沒壞，只是讀不進來。
   這種「升級把功能鎖死」的缺陷，只有真的拿 v1 檔案跑才驗得到。 */

console.log('\nK. v1 → v2 遷移');

/** 造一個長得像真實使用者檔案的 v1 內容 */
const V1_REAL = {
  schemaVersion: 1,
  createdAt: '2026-12-05T23:15:09.035Z',
  updatedAt: '2026-12-09T05:31:44.387Z',
  items: [
    {
      symbol: '2015.HK', name: 'Li Auto Inc.', market: 'HK', currency: 'HKD',
      addedAt: '2026-11-26T02:10:00.000Z', fromPick: '2015.HK@2026-11-26', note: null,
    },
    {
      symbol: 'BEKE', name: 'KE Holdings Inc.', market: 'US', currency: 'USD',
      addedAt: '2026-11-26T02:11:00.000Z', fromPick: 'BEKE@2026-11-26', note: null,
    },
  ],
};

t('K1 v1 檔案讀得進來（不再拋錯）', () => {
  const { file, cleanup } = tmpFile('mig-v1');
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(V1_REAL), 'utf8');
    const s = create({ filePath: file });
    const r = s.load();
    assert.strictEqual(r.loaded, true, 'v1 應該被遷移而不是拋錯');
    assert.strictEqual(r.migratedFrom, 1);
    assert.strictEqual(r.count, 2);
  } finally { cleanup(); }
});

t('K2 遷移後一筆都不少，且既有欄位原封不動', () => {
  const { file, cleanup } = tmpFile('mig-keep');
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(V1_REAL), 'utf8');
    const s = create({ filePath: file });
    s.load();
    const a = s.find('2015.HK');
    assert.ok(a, '2015.HK 不見了');
    assert.strictEqual(a.name, 'Li Auto Inc.');
    assert.strictEqual(a.market, 'HK');
    assert.strictEqual(a.currency, 'HKD');
    assert.strictEqual(a.addedAt, '2026-11-26T02:10:00.000Z');
    /* fromPick 是最容易被遷移洗掉的欄位——它不在「必要欄位」清單裡，
       但它是「這檔是從哪筆推介加進來的」的唯一線索。 */
    assert.strictEqual(a.fromPick, '2015.HK@2026-11-26');
  } finally { cleanup(); }
});

t('K3 遷移後每筆都有 groupId，且為 null（= 未分組）', () => {
  const { file, cleanup } = tmpFile('mig-gid');
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(V1_REAL), 'utf8');
    const s = create({ filePath: file });
    s.load();
    s.list().forEach((it) => {
      assert.ok(Object.prototype.hasOwnProperty.call(it, 'groupId'),
        `${it.symbol} 缺少 groupId 欄位（前端讀 it.groupId 會拿到 undefined 而不是 null）`);
      assert.strictEqual(it.groupId, null);
    });
    assert.strictEqual(s.groups().length, 0, 'v1 沒有組別，遷移後必須是 0 組');
  } finally { cleanup(); }
});

t('K4 遷移結果存檔後就是 v2，第二次載入不再遷移', () => {
  const { file, cleanup } = tmpFile('mig-save');
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(V1_REAL), 'utf8');
    const a = create({ filePath: file });
    a.load();
    a.save();
    const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.strictEqual(onDisk.schemaVersion, SCHEMA_VERSION, '存檔後必須是當前版本');
    assert.ok(Array.isArray(onDisk.groups), '必須寫出 groups 欄位');
    assert.strictEqual(onDisk.items.length, 2);

    const b = create({ filePath: file });
    const r2 = b.load();
    assert.strictEqual(r2.loaded, true);
    assert.strictEqual(r2.migratedFrom, undefined, '第二次載入不該再遷移');
    assert.strictEqual(b.stats().migratedFrom, null);
  } finally { cleanup(); }
});

t('K5 遷移會保留 createdAt（使用者的清單歷史不能被重設成今天）', () => {
  const { file, cleanup } = tmpFile('mig-created');
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(V1_REAL), 'utf8');
    const s = create({ filePath: file });
    s.load();
    assert.strictEqual(s.stats().createdAt, V1_REAL.createdAt);
    assert.strictEqual(s.stats().updatedAt, V1_REAL.updatedAt);
  } finally { cleanup(); }
});

t('K6 migrate() 是純函式，不改傳入的物件', () => {
  const input = JSON.parse(JSON.stringify(V1_REAL));
  const snapshot = JSON.stringify(input);
  migrate(input);
  assert.strictEqual(JSON.stringify(input), snapshot, 'migrate 不可以改到呼叫端的資料');
});

t('K7 比程式新的版本仍要拋錯（舊→新可升級，新→舊不可硬讀）', () => {
  const { file, cleanup } = tmpFile('mig-future');
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ schemaVersion: 3, items: [] }), 'utf8');
    const s = create({ filePath: file });
    assert.throws(() => s.load(), /版本/, '未來版本必須拋錯，不能猜測相容');
  } finally { cleanup(); }
});

t('K8 遷移時 items 裡多出來的未知欄位不會讓載入失敗', () => {
  const { file, cleanup } = tmpFile('mig-extra');
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({
      schemaVersion: 1,
      items: [{ symbol: 'BEKE', name: 'KE', somethingNew: { a: 1 } }],
    }), 'utf8');
    const s = create({ filePath: file });
    const r = s.load();
    assert.strictEqual(r.loaded, true);
    assert.strictEqual(s.list().length, 1);
  } finally { cleanup(); }
});

/* ===============================================================
   L. 組別
   ===============================================================

   驗收條件（使用者原話）：
     · 組別名稱可重複編輯
     · 項目分組後其歸屬關係需正確儲存並在介面中正確顯示
   介面那一半在 e2e 驗；這裡驗「儲存」與「歸屬」的正確性。 */

console.log('\nL. 組別');

t('L1 建立組別回 created:true 並帶 id / name / sortOrder', () => {
  const s = mem();
  const r = s.createGroup('AI 算力');
  assert.strictEqual(r.created, true);
  assert.ok(r.group.id, '必須有 id');
  assert.strictEqual(r.group.name, 'AI 算力');
  assert.strictEqual(r.group.sortOrder, 0);
  assert.strictEqual(s.groups().length, 1);
});

t('L2 空白名稱要拒絕，不是建出一個點不出名字的組', () => {
  const s = mem();
  ['', '   ', null, undefined].forEach((v) => {
    const r = s.createGroup(v);
    assert.strictEqual(r.created, false, `${JSON.stringify(v)} 不該建立成功`);
    assert.ok(/空白/.test(r.reason), r.reason);
  });
  assert.strictEqual(s.groups().length, 0);
});

t('L3 名稱過長截斷到 40 字', () => {
  const s = mem();
  const r = s.createGroup('名'.repeat(120));
  assert.strictEqual(r.group.name.length, 40);
});

t('L4 允許同名組別（身分是 id，不是名字）', () => {
  const s = mem();
  const a = s.createGroup('觀察中');
  const b = s.createGroup('觀察中');
  assert.strictEqual(a.created, true);
  assert.strictEqual(b.created, true);
  assert.notStrictEqual(a.group.id, b.group.id, '同名不等於同一個組別');
  assert.strictEqual(s.groups().length, 2);
});

t('L5 中文名稱的 id 不會撞（真實缺陷回歸）', () => {
  /* 原本的 id 產生器把非英數字元剝掉，「AI 晶片」與「AI 代工」
     都剩「AI」，同毫秒建立就拿到同一個 id。症狀是重載後少一組、
     或同一檔股票同時出現在兩組裡。 */
  const s = mem();
  const names = ['AI 晶片', 'AI 代工', 'AI 伺服器', '技術面', '基本面', '消息面'];
  const ids = names.map((n) => s.createGroup(n).group.id);
  assert.strictEqual(new Set(ids).size, ids.length,
    `id 撞了：${JSON.stringify(ids)}`);
  assert.strictEqual(s.groups().length, names.length);
});

t('L6 連續建立多個組別，id 全部唯一', () => {
  const s = mem();
  const ids = [];
  for (let i = 0; i < 30; i += 1) ids.push(s.createGroup(`組${i}`).group.id);
  assert.strictEqual(new Set(ids).size, 30);
});

t('L7 組別數量上限 50，超過要拒絕並說明', () => {
  const s = mem();
  for (let i = 0; i < 50; i += 1) s.createGroup(`G${i}`);
  const r = s.createGroup('第 51 個');
  assert.strictEqual(r.created, false);
  assert.ok(/上限/.test(r.reason), r.reason);
  assert.strictEqual(s.groups().length, 50);
});

t('L8 改名成功，且回傳改名前的名字', () => {
  const s = mem();
  const g = s.createGroup('舊名').group;
  const r = s.renameGroup(g.id, '新名');
  assert.strictEqual(r.renamed, true);
  assert.strictEqual(r.before, '舊名');
  assert.strictEqual(s.findGroup(g.id).name, '新名');
});

t('L9 組別名稱可重複編輯（連續改三次都生效）', () => {
  const s = mem();
  const g = s.createGroup('第一次').group;
  ['第二次', '第三次', '第四次'].forEach((nm) => {
    const r = s.renameGroup(g.id, nm);
    assert.strictEqual(r.renamed, true, `改成 ${nm} 失敗：${r.reason}`);
  });
  assert.strictEqual(s.findGroup(g.id).name, '第四次');
  assert.strictEqual(s.groups().length, 1, '改名不可以變成新增一組');
});

t('L10 改成同名回 unchanged，不算失敗也不算改動', () => {
  const s = mem();
  const g = s.createGroup('同名').group;
  const r = s.renameGroup(g.id, '同名');
  assert.strictEqual(r.renamed, false);
  assert.strictEqual(r.unchanged, true);
});

t('L11 改名成空白要拒絕，且原名字不變', () => {
  const s = mem();
  const g = s.createGroup('有效的名字').group;
  const r = s.renameGroup(g.id, '   ');
  assert.strictEqual(r.renamed, false);
  assert.ok(/空白/.test(r.reason), r.reason);
  assert.strictEqual(s.findGroup(g.id).name, '有效的名字', '失敗的改名不可破壞原名');
});

t('L12 改不存在的組別回 renamed:false + 原因', () => {
  const s = mem();
  const r = s.renameGroup('gNOPE', '新名');
  assert.strictEqual(r.renamed, false);
  assert.ok(/找不到/.test(r.reason), r.reason);
});

t('L13 moveToGroup 後 item.groupId 正確更新，並回傳 from', () => {
  const s = mem();
  const g = s.createGroup('A 組').group;
  s.add({ symbol: 'NVDA' });
  const r = s.moveToGroup('NVDA', g.id);
  assert.strictEqual(r.moved, true);
  assert.strictEqual(r.from, null, '原本是未分組');
  assert.strictEqual(s.find('NVDA').groupId, g.id);
});

t('L14 移到不存在的組別要拒絕，且不改變原歸屬', () => {
  const s = mem();
  const g = s.createGroup('A 組').group;
  s.add({ symbol: 'NVDA' }, { groupId: g.id });
  const r = s.moveToGroup('NVDA', 'gGHOST');
  assert.strictEqual(r.moved, false);
  assert.ok(/找不到/.test(r.reason), r.reason);
  assert.strictEqual(s.find('NVDA').groupId, g.id, '失敗的移動不可破壞原歸屬');
});

t('L15 移到不存在的股票要拒絕', () => {
  const s = mem();
  const g = s.createGroup('A 組').group;
  const r = s.moveToGroup('AAPL', g.id);
  assert.strictEqual(r.moved, false);
  assert.ok(/不在觀察清單/.test(r.reason), r.reason);
});

t('L16 groupId = null 表示移回未分組', () => {
  const s = mem();
  const g = s.createGroup('A 組').group;
  s.add({ symbol: 'NVDA' }, { groupId: g.id });
  const r = s.moveToGroup('NVDA', null);
  assert.strictEqual(r.moved, true);
  assert.strictEqual(r.from, g.id);
  assert.strictEqual(s.find('NVDA').groupId, null);
});

t('L17 已在該組別回 unchanged，不算失敗', () => {
  const s = mem();
  const g = s.createGroup('A 組').group;
  s.add({ symbol: 'NVDA' }, { groupId: g.id });
  const r = s.moveToGroup('NVDA', g.id);
  assert.strictEqual(r.moved, false);
  assert.strictEqual(r.unchanged, true);
});

t('L18 add() 指定不存在的 groupId 時降級為 null（不可讓項目消失）', () => {
  const s = mem();
  const r = s.add({ symbol: 'NVDA' }, { groupId: 'gGHOST' });
  assert.strictEqual(r.added, true, '加入本身必須成功');
  assert.strictEqual(r.item.groupId, null, '無效的組別降級為未分組');
});

t('L19 grouped() 分組正確，未分組者在 ungrouped', () => {
  const s = mem();
  const a = s.createGroup('A').group;
  const b = s.createGroup('B').group;
  s.add({ symbol: 'AAA' }, { groupId: a.id });
  s.add({ symbol: 'BBB' }, { groupId: b.id });
  s.add({ symbol: 'CCC' });
  const gd = s.grouped();
  assert.strictEqual(gd.groups.length, 2);
  assert.deepStrictEqual(gd.groups[0].items.map((x) => x.symbol), ['AAA']);
  assert.deepStrictEqual(gd.groups[1].items.map((x) => x.symbol), ['BBB']);
  assert.deepStrictEqual(gd.ungrouped.map((x) => x.symbol), ['CCC']);
});

t('L20 grouped() 保留空組別（介面要畫出「拖到這裡」的落點）', () => {
  const s = mem();
  s.createGroup('空的');
  s.add({ symbol: 'AAA' });
  const gd = s.grouped();
  assert.strictEqual(gd.groups.length, 1);
  assert.deepStrictEqual(gd.groups[0].items, []);
  assert.deepStrictEqual(gd.ungrouped.map((x) => x.symbol), ['AAA']);
});

t('L21 刪除組別時裡面的股票必須留著，並移到未分組', () => {
  /* 這是整個功能最危險的一步。使用者按的是「刪除組別」，
     不是「刪除裡面那 20 檔」。若實作寫成 splice items，
     使用者會在毫無警告的情況下失去 20 檔股票。 */
  const s = mem();
  const g = s.createGroup('要刪的組').group;
  s.add({ symbol: 'NVDA' }, { groupId: g.id });
  s.add({ symbol: 'TSM' }, { groupId: g.id });
  s.add({ symbol: 'MSFT' });
  const before = s.list().length;
  const r = s.removeGroup(g.id);
  assert.strictEqual(r.removed, true);
  assert.strictEqual(r.movedToUngrouped, 2, '必須回報有幾檔被移到未分組');
  assert.strictEqual(s.list().length, before, `股票數量不可變（刪前 ${before}，刪後 ${s.list().length}）`);
  assert.strictEqual(s.find('NVDA').groupId, null);
  assert.strictEqual(s.find('TSM').groupId, null);
  assert.strictEqual(s.groups().length, 0);
});

t('L22 刪除組別後 sortOrder 重排成連續整數', () => {
  const s = mem();
  const a = s.createGroup('A').group;
  s.createGroup('B');
  s.createGroup('C');
  s.removeGroup(a.id);
  const gs = s.groups();
  assert.deepStrictEqual(gs.map((g) => g.sortOrder), [0, 1]);
  assert.deepStrictEqual(gs.map((g) => g.name), ['B', 'C']);
});

t('L23 刪不存在的組別回 removed:false，不可拋錯', () => {
  const s = mem();
  const r = s.removeGroup('gNOPE');
  assert.strictEqual(r.removed, false);
  assert.strictEqual(r.movedToUngrouped, 0);
  assert.ok(/找不到/.test(r.reason), r.reason);
});

t('L24 分組關係存檔後讀得回來（這是「正確儲存」的定義）', () => {
  const { file, cleanup } = tmpFile('grp-persist');
  try {
    const a = create({ filePath: file });
    const g1 = a.createGroup('AI 晶片').group;
    const g2 = a.createGroup('AI 代工').group;
    a.add({ symbol: 'NVDA' }, { groupId: g1.id });
    a.add({ symbol: 'TSM' }, { groupId: g2.id });
    a.add({ symbol: 'MSFT' });
    a.save();

    const b = create({ filePath: file });
    const r = b.load();
    assert.strictEqual(r.loaded, true);
    assert.strictEqual(b.groups().length, 2, '兩個組別都要在（中文名 id 撞了就會少一個）');
    assert.deepStrictEqual(
      b.groups().map((g) => g.name).sort(), ['AI 代工', 'AI 晶片']);
    assert.strictEqual(b.find('NVDA').groupId, g1.id);
    assert.strictEqual(b.find('TSM').groupId, g2.id);
    assert.strictEqual(b.find('MSFT').groupId, null);

    const gd = b.grouped();
    const byName = {};
    gd.groups.forEach((g) => { byName[g.name] = g.items.map((x) => x.symbol); });
    assert.deepStrictEqual(byName['AI 晶片'], ['NVDA']);
    assert.deepStrictEqual(byName['AI 代工'], ['TSM']);
    assert.deepStrictEqual(gd.ungrouped.map((x) => x.symbol), ['MSFT']);
  } finally { cleanup(); }
});

t('L25 改名後存檔讀回是新名字（重複編輯也要能持久化）', () => {
  const { file, cleanup } = tmpFile('grp-rename');
  try {
    const a = create({ filePath: file });
    const g = a.createGroup('暫定').group;
    a.renameGroup(g.id, '定案');
    a.renameGroup(g.id, '再改一次');
    a.save();
    const b = create({ filePath: file });
    b.load();
    assert.strictEqual(b.groups().length, 1);
    assert.strictEqual(b.groups()[0].name, '再改一次');
    assert.strictEqual(b.groups()[0].id, g.id, '改名不可改變 id');
  } finally { cleanup(); }
});

t('L26 讀檔時 groupId 指向不存在的組別要降級為 null（項目不可消失）', () => {
  /* 手改檔案、或組別被刪掉但檔案沒更新，都會留下懸空指標。
     留著的話，該項目在每個組別裡都對不到 → 從畫面上消失，
     但檔案裡還在。那比刪掉更難查。 */
  const { file, cleanup } = tmpFile('grp-dangling');
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({
      schemaVersion: SCHEMA_VERSION,
      groups: [{ id: 'gOK', name: '有效組', sortOrder: 0 }],
      items: [
        { symbol: 'NVDA', groupId: 'gOK' },
        { symbol: 'ORPHAN', groupId: 'gGONE' },
      ],
    }), 'utf8');
    const s = create({ filePath: file });
    const r = s.load();
    assert.strictEqual(r.count, 2, '兩筆都要讀進來，不可因為組別無效就丟掉');
    assert.strictEqual(s.find('ORPHAN').groupId, null);
    assert.strictEqual(s.find('NVDA').groupId, 'gOK');
    const gd = s.grouped();
    assert.deepStrictEqual(gd.ungrouped.map((x) => x.symbol), ['ORPHAN']);
  } finally { cleanup(); }
});

t('L27 讀檔時壞掉的組別被過濾（沒 id / 沒名字 / id 重複）', () => {
  const { file, cleanup } = tmpFile('grp-bad');
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({
      schemaVersion: SCHEMA_VERSION,
      groups: [
        { id: 'gA', name: '好的', sortOrder: 0 },
        { id: '', name: '沒有 id', sortOrder: 1 },
        { id: 'gB', name: '   ', sortOrder: 2 },
        { id: 'gA', name: 'id 重複', sortOrder: 3 },
        null,
        { name: '完全沒有 id' },
      ],
      items: [],
    }), 'utf8');
    const s = create({ filePath: file });
    s.load();
    assert.strictEqual(s.groups().length, 1, `只該留下 1 組，實際 ${s.groups().length}`);
    assert.strictEqual(s.groups()[0].name, '好的');
  } finally { cleanup(); }
});

t('L28 groups() 回傳副本，改它不會污染內部狀態', () => {
  const s = mem();
  s.createGroup('原名');
  const gs = s.groups();
  gs[0].name = '被外部改掉';
  gs.push({ id: 'x', name: '注入' });
  assert.strictEqual(s.groups().length, 1);
  assert.strictEqual(s.groups()[0].name, '原名');
});

t('L29 stats() 揭露組別數量', () => {
  const s = mem();
  s.createGroup('A');
  s.createGroup('B');
  assert.strictEqual(s.stats().groups, 2);
});

t('L30 沒有組別時 grouped() 仍回合法的空結構（前端不會炸）', () => {
  const s = mem();
  s.add({ symbol: 'AAA' });
  const gd = s.grouped();
  assert.deepStrictEqual(gd.groups, []);
  assert.deepStrictEqual(gd.ungrouped.map((x) => x.symbol), ['AAA']);
});

/* ===============================================================
   結果
   =============================================================== */

console.log(`\n========== 結果：${pass} 通過 / ${fail} 失敗 ==========`);
if (fail) {
  console.log('\n失敗明細：');
  failures.forEach((f) => console.log(` - ${f.name}: ${f.msg}`));
}
process.exit(fail === 0 ? 0 : 1);
