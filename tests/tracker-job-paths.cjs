'use strict';

/**
 * lib/tracker-job.js 路徑隔離單元測試（零依賴，純 node assert）
 * =============================================================
 *
 * ── 這支在防什麼 ─────────────────────────────────────────────
 *
 * tracker-job 會讀寫三個位置：
 *   ledger.json          帳本（唯一不可重算的檔案）
 *   picks/YYYY-MM-DD.json 每日篩選結果（回填來源）
 *   job-state.json        30 分鐘節流狀態
 *
 * 只有帳本長期可以用 TRACKER_LEDGER_FILE 覆寫。另外兩個原本寫死在
 * 專案目錄裡，於是在 e2e 裡釀成一種**時好時壞**的失敗：
 *
 *   e2e 把帳本指到暫存檔，造了兩筆記錄，斷言畫面「恰好 2 列」。
 *   但前端呼叫 /api/tracker 不帶 preview=1，dailyRun 就去讀真實的
 *   data/picks/，把十幾天的歷史清單回填進那份暫存帳本 —— 畫面變成
 *   12 列，斷言失敗。
 *
 *   更糟的是它取決於**上一次跑的時間**：節流狀態檔是共用的，若前一次
 *   執行還在 30 分鐘內，dailyRun 直接跳過，測試就「剛好」通過。
 *   一個結果取決於別人跑過沒有的測試，比沒有測試更危險 ——
 *   它會給出錯誤的安心感。
 *
 * 修法是讓那兩個路徑也能覆寫，語意與帳本一致：指到哪裡就只讀寫哪裡。
 * 這支測試釘死那兩個覆寫真的生效，而且預設值沒有被改壞。
 *
 * 執行：node tests/tracker-job-paths.cjs
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const trackerJob = require('../lib/tracker-job');

let pass = 0;
let fail = 0;
const failures = [];

const queue = [];
function ok(name, fn) {
  queue.push({ name, fn });
}
async function runAll() {
  for (const t of queue) {
    try {
      await t.fn();
      pass += 1;
      console.log(`  ✓ ${t.name}`);
    } catch (e) {
      fail += 1;
      failures.push({ name: t.name, error: e });
      console.log(`  ✗ ${t.name}`);
    }
  }
}

const tmpRoots = [];
function tmpDir(tag) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `job-paths-${tag}-`));
  tmpRoots.push(d);
  return d;
}

/**
 * 暫時設定環境變數，結束後還原。
 * 為什麼要還原：這支測試在同一個進程裡跑好幾個案例，
 * 若某一個忘了清掉，後面每一個都會被它污染 —— 那正是我們在修的病。
 */
function withEnv(kv, fn) {
  const saved = {};
  for (const k of Object.keys(kv)) {
    saved[k] = process.env[k];
    if (kv[k] === undefined) delete process.env[k];
    else process.env[k] = kv[k];
  }
  try {
    return fn();
  } finally {
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

/** 最小可用的 tracker 樁：createJob 只要求它存在，且提供 addPicks 等 */
function trackerStub() {
  return {
    records: [],
    /*
     * pendingDates() 讀的是 tracker.state.processedPickDates（不是
     * 直接在 tracker 上）。用錯層級會得到 undefined，然後在 new Set()
     * 之前就拋 TypeError —— 而錯誤訊息指向 tracker-job.js 的行號，
     * 看起來像產品有 bug，其實是樁少了一層。
     */
    state: { processedPickDates: [] },
    addPicks() { return { added: [], updated: [], skipped: [] }; },
    markProcessed() {},
  };
}

(async () => {
  /* ============ A 環境變數覆寫真的生效 ============ */

  await ok('A1 TRACKER_PICKS_DIR 決定回填來源（不再讀真實 data/picks）', () => {
    const dir = tmpDir('picks');
    withEnv({ TRACKER_PICKS_DIR: dir, TRACKER_STATE_FILE: path.join(dir, 's.json') }, () => {
      const j = trackerJob.createJob({ tracker: trackerStub() });
      const st = j.status();
      /*
       * 空目錄 → 沒有任何可回填的日期。
       *
       * 這正是修復前不可能成立的條件：那時 picksDir 恆為專案的
       * data/picks/，裡面有真實歷史檔案，availablePickDates 一定非空。
       * 所以「等於 0」本身就是「覆寫生效」的證據。
       */
      assert.deepStrictEqual(st.availablePickDates, [],
        `覆寫未生效，實際读到 ${JSON.stringify(st.availablePickDates).slice(0, 80)}`);
    });
  });

  await ok('A2 放進去的檔案會被列為可回填日期（覆寫真的有被使用）', () => {
    const dir = tmpDir('picks2');
    fs.writeFileSync(path.join(dir, '2026-01-05.json'), '{"rows":[]}', 'utf8');
    withEnv({ TRACKER_PICKS_DIR: dir, TRACKER_STATE_FILE: path.join(dir, 's.json') }, () => {
      const j = trackerJob.createJob({ tracker: trackerStub() });
      assert.deepStrictEqual(j.status().availablePickDates, ['2026-01-05']);
    });
  });

  await ok('A3 TRACKER_STATE_FILE 決定節流狀態的位置（不碰真實 job-state）', () => {
    const dir = tmpDir('state');
    const stateFile = path.join(dir, 'job-state.json');
    fs.writeFileSync(stateFile, JSON.stringify({
      lastRunAt: 1795880000000, lastRunKey: '2026-01-05', lastDurationMs: 42,
    }), 'utf8');
    withEnv({ TRACKER_PICKS_DIR: dir, TRACKER_STATE_FILE: stateFile }, () => {
      const j = trackerJob.createJob({ tracker: trackerStub() });
      const st = j.status();
      assert.strictEqual(st.lastRunAt, 1795880000000);
      assert.strictEqual(st.lastRunKey, '2026-01-05');
      assert.strictEqual(st.lastDurationMs, 42);
    });
  });

  await ok('A4 兩個環境變數都指向不存在的路徑時，不會拋錯（fail-soft）', () => {
    const dir = tmpDir('missing');
    withEnv({
      TRACKER_PICKS_DIR: path.join(dir, 'nope', 'picks'),
      TRACKER_STATE_FILE: path.join(dir, 'nope', 'state.json'),
    }, () => {
      const j = trackerJob.createJob({ tracker: trackerStub() });
      const st = j.status();
      /*
       * 讀不到就當作「沒有」——不該讓一個還沒建立的目錄把服務搞死。
       * 這與帳本不同：帳本是資料，讀不到必須大聲說；這裡只是快取與
       * 節流狀態，讀不到等同「第一次跑」，重建就好。
       */
      assert.deepStrictEqual(st.availablePickDates, []);
      assert.strictEqual(st.lastRunAt, null);
    });
  });

  /* ============ B 預設值沒有被改壞 ============ */

  await ok('B1 沒設環境變數時，預設仍指向專案的 data/picks', () => {
    withEnv({ TRACKER_PICKS_DIR: undefined, TRACKER_STATE_FILE: undefined }, () => {
      /*
       * 斷言模組匯出的常數本身就指向 data/picks。
       * 這裡不驗「有沒有檔案」，因為 CI 上那個目錄可能是空的 ——
       * 要驗的是路徑，不是內容。
       */
      assert.strictEqual(path.basename(trackerJob.PICKS_DIR), 'picks');
      assert.ok(/data[\\/]picks$/.test(trackerJob.PICKS_DIR), trackerJob.PICKS_DIR);
    });
  });

  await ok('B2 opts 明確傳入時，優先於環境變數（呼叫端仍可完全控制）', () => {
    const dir = tmpDir('opts');
    const optsPicks = path.join(dir, 'opts-picks');
    fs.mkdirSync(optsPicks, { recursive: true });
    fs.writeFileSync(path.join(optsPicks, '2026-02-09.json'), '{"rows":[]}', 'utf8');
    fs.writeFileSync(path.join(dir, '2026-03-01.json'), '{"rows":[]}', 'utf8');
    withEnv({ TRACKER_PICKS_DIR: dir }, () => {
      const j = trackerJob.createJob({ tracker: trackerStub() }, { picksDir: optsPicks });
      /*
       * 若 opts 沒有優先權，這裡會看到 2026-03-01（環境變數那份）。
       * 有優先權才會看到 opts 那份的 2026-02-09。
       */
      assert.deepStrictEqual(j.status().availablePickDates, ['2026-02-09']);
    });
  });

  await ok('B3 環境變數為空字串時視同未設定（不會變成根目錄）', () => {
    withEnv({ TRACKER_PICKS_DIR: '   ', TRACKER_STATE_FILE: '' }, () => {
      /*
       * 空字串必須被當成「沒設」。若不 trim，path.resolve('') 會回
       * 當前工作目錄，於是 picksDir 變成整個專案根 —— 那裡當然沒有
       * YYYY-MM-DD.json，看起來像「沒有歷史資料」，但其實是路徑演化
       * 成一個完全不同的地方。這種錯誤不會報錯，只會靜默改語意。
       */
      const j = trackerJob.createJob({ tracker: trackerStub() });
      assert.strictEqual(path.basename(trackerJob.PICKS_DIR), 'picks');
      assert.ok(!String(j.status().availablePickDates || []).includes(undefined));
    });
  });

  await runAll();
  for (const d of tmpRoots) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) { /* 清不掉就算了 */ }
  }
  /*
   * 輸出格式刻意與其他測試一致（`N 通過 / M 失敗`）。
   *
   * sector-flow-mutation.cjs 的 counts() 用同一個正則從輸出裡撈數字，
   * 格式不同就會回 null —— 於是變異明明被捕捉到（退出碼非 0），
   * 報表卻顯示「82 通過 / 0 失敗」，看起來像斷言沒生效。
   * 工具的數字互相矛盾時，人會開始懷疑斷言，而問題其實在格式。
   */
  console.log(`\n=== 結果：${pass} 通過 / ${fail} 失敗 ===\n`);
  if (fail) {
    failures.forEach((f) => {
      console.log(`FAILED: ${f.name}`);
      console.log(f.error && f.error.stack ? f.error.stack.split('\n').slice(0, 4).join('\n') : f.error);
      console.log('');
    });
    process.exit(1);
  }
})();
