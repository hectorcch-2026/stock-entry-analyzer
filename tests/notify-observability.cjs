/**
 * 推播可觀測性單元測試（T0 修復：r2gOSz）
 *
 * 為什麼要單獨一支測試，而不是只靠 e2e：
 *   這次要修的問題本質是「失敗時什麼都沒留下」。這種缺陷無法從畫面上
 *   觀察——因為它最愛在「壞掉」時表現得和「什麼都沒發生」一模一樣。
 *   唯一能守住它的方式，就是把「失敗必須留下哪些欄位」變成斷言。
 *
 * 不連網、不發訊息、不讀真實帳本：全部用注入的假件。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const notify = require('../lib/tracker-notify.js');

let pass = 0;
let fail = 0;

function ok(name, cond, detail) {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function eq(name, actual, expected) {
  ok(name, actual === expected, `實際 ${JSON.stringify(actual)}，預期 ${JSON.stringify(expected)}`);
}

function section(title) {
  console.log(`\n${title}`);
}

function tmpDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `notify-obs-${tag}-`));
}

/* 固定時間，讓 dateKey 與時間戳可預測 */
const NOW = Date.UTC(2026, 11, 5, 2, 30, 0); // 2026-12-05 10:30 HKT
const TODAY_KEY = '2026-12-05';

/* ---- 假件 ---- */

function makeTracker(over) {
  const base = {
    // 一筆「已結案的舊推介」：不屬於今日、也不是持倉，讓訊息能正常組出來
    records: [{ symbol: 'TEST', pickDate: '2026-11-01', settled: true, status: 'target_hit' }],
    summary: () => ({ total: 1, holding: 0 }),
    list: () => [],
  };
  return Object.assign(base, over || {});
}

function makeTelegram(result) {
  return {
    escapeHtml: (s) => String(s == null ? '' : s),
    isConfigured: () => true,
    sendText: async () => result,
    sendPhoto: async () => ({ ok: true, mode: 'telegram' }),
  };
}

/* 假 token：刻意長成「格式正確但一看就是測試值」的形狀。
   不用網路上流傳的範例 token——那些字串長得太像真的，
   任何 secret scanner 都會把它當外洩憑證報出來，
   而一個天天誤報的掃描最後一定被關掉。 */
const SECRET = '123456789:AAFakeTokenForTestsOnly_0000000000';

(async () => {
  /* ================================================================
     一、脫敏
     ================================================================ */
  section('1. 脫敏：Bot Token 不得落入狀態檔');

  eq('URL 內的 bot<token> 被替換',
    notify.redact(`request to https://api.telegram.org/bot${SECRET}/sendMessage failed`),
    'request to https://api.telegram.org/bot<redacted>/sendMessage failed');

  ok('裸的 <id>:<secret> 也被替換',
    !notify.redact(`invalid token ${SECRET} for chat`).includes(SECRET),
    notify.redact(`invalid token ${SECRET} for chat`));

  process.env.TELEGRAM_BOT_TOKEN = SECRET;
  ok('環境變數中的實際 token 即使換了寫法也會被替換',
    !notify.redact(`whatever ${SECRET} here`).includes(SECRET));
  delete process.env.TELEGRAM_BOT_TOKEN;

  eq('null 轉為空字串', notify.redact(null), '');
  eq('undefined 轉為空字串', notify.redact(undefined), '');
  eq('超長訊息截斷為 200 字', notify.redact('x'.repeat(500)).length, 200);
  ok('截斷後保留省略號', notify.redact('x'.repeat(500)).endsWith('…'));
  ok('正常短句不被改動', notify.redact('Unauthorized') === 'Unauthorized');

  /* ================================================================
     二、buildAttempt 的欄位語義
     ================================================================ */
  section('2. buildAttempt：把「為什麼失敗」的數字留下來');

  const aOk = notify.buildAttempt({ at: '2026-12-05T02:30:00.000Z', ok: true, dateKey: TODAY_KEY, messages: 1, chars: 120, durationMs: 345.7 });
  eq('成功時 kind=sent', aOk.kind, 'sent');
  eq('成功時 ok=true', aOk.ok, true);
  eq('durationMs 四捨五入', aOk.durationMs, 346);
  eq('沒有 httpStatus 時為 null（不是 0）', aOk.httpStatus, null);

  const aFail = notify.buildAttempt({ ok: false, kind: 'send_failed', httpStatus: 401, errorCode: 401, summary: `bad ${SECRET}` });
  eq('失敗時保留 httpStatus', aFail.httpStatus, 401);
  eq('失敗時保留 errorCode', aFail.errorCode, 401);
  ok('summary 已脫敏', !aFail.summary.includes(SECRET), aFail.summary);

  const aNet = notify.buildAttempt({ ok: false, kind: 'send_failed', httpStatus: null, networkError: 'egress_blocked', summary: 'fetch failed' });
  eq('出網失敗：httpStatus 為 null', aNet.httpStatus, null);
  eq('出網失敗：networkError 有值', aNet.networkError, 'egress_blocked');

  /* ================================================================
     三、diagnoseNotify：A / B 兩分支的判別
     ================================================================ */
  section('3. diagnoseNotify：直接回答「病因是 A 還是 B」');

  /* ③-1 分支 B：寫不進磁碟 */
  const dB = notify.diagnoseNotify(
    { lastAttempt: { at: '2026-11-28T00:00:00.000Z', ok: false, httpStatus: 401 } },
    { lastAttempt: { at: '2026-12-05T02:30:00.000Z', ok: false, httpStatus: 401 }, persist: { ok: false, error: 'EACCES' } }
  );
  eq('B（寫入失敗）→ write_failed', dB.code, 'write_failed');
  ok('B 的處置指向磁碟/權限', /磁碟|權限/.test(dB.nextStep), dB.nextStep);

  const dB2 = notify.diagnoseNotify(
    { lastAttempt: { at: '2026-11-28T00:00:00.000Z', ok: false } },
    { lastAttempt: { at: '2026-12-05T02:30:00.000Z', ok: false }, persist: { ok: true } }
  );
  eq('B（記憶體有、檔案沒有）→ write_failed', dB2.code, 'write_failed');

  /* ③-2 分支 A 的細分 */
  const cases = [
    [{ ok: false, kind: 'send_failed', httpStatus: null, networkError: 'egress_blocked' }, 'send_failed_network'],
    [{ ok: false, kind: 'send_failed', httpStatus: 401, errorCode: 401 }, 'token_invalid'],
    [{ ok: false, kind: 'send_failed', httpStatus: 403, errorCode: 403 }, 'blocked_by_user'],
    [{ ok: false, kind: 'send_failed', httpStatus: 429, errorCode: 429, retryAfter: 30 }, 'rate_limited'],
    [{ ok: false, kind: 'send_failed', httpStatus: 500, errorCode: 500 }, 'send_failed_http'],
    [{ ok: false, kind: 'assemble_failed' }, 'send_failed_assemble'],
  ];
  for (const [att, expect] of cases) {
    const d = notify.diagnoseNotify({ lastAttempt: Object.assign({ at: '2026-12-05T02:30:00.000Z' }, att) }, null);
    eq(`${att.kind} / HTTP ${att.httpStatus} → ${expect}`, d.code, expect);
  }

  const d429 = notify.diagnoseNotify({ lastAttempt: { at: 't', ok: false, httpStatus: 429, errorCode: 429, retryAfter: 30 } }, null);
  ok('429 的處置帶出 retryAfter 秒數', d429.nextStep.includes('30'), d429.nextStep);

  /* ③-3 正常 / 只有跳過 / 未知 */
  eq('最近一次成功 → ok',
    notify.diagnoseNotify({ lastAttempt: { at: 't', ok: true } }, null).code, 'ok');

  const dLegacy = notify.diagnoseNotify(
    { sent: { '2026-11-28': { at: '2026-11-28T10:04:00.000Z', messages: 1 } } }, null);
  eq('只有舊版 sent 紀錄 → legacy_state', dLegacy.code, 'legacy_state');
  ok('legacy_state 說出最後一次成功日期', dLegacy.verdict.includes('2026-11-28'), dLegacy.verdict);

  const dSkip = notify.diagnoseNotify(
    { lastSkip: { at: '2026-12-05T02:30:00.000Z', reason: '帳本尚無任何推介記錄' } }, null);
  eq('只有跳過紀錄 → skipped_only', dSkip.code, 'skipped_only');
  ok('跳過原因被帶出', dSkip.verdict.includes('帳本尚無任何推介記錄'), dSkip.verdict);

  eq('什麼都沒有 → unknown', notify.diagnoseNotify({}, null).code, 'unknown');

  /* ================================================================
     四、saveStateDetailed：失敗要帶原因
     ================================================================ */
  section('4. saveStateDetailed：寫入失敗必須說出原因');

  const d1 = tmpDir('save');
  const p1 = path.join(d1, 'sub', 'state.json');
  const r1 = notify.saveStateDetailed(p1, { hello: 'world' });
  eq('正常路徑寫入成功', r1.ok, true);
  eq('寫入後可讀回', JSON.parse(fs.readFileSync(p1, 'utf8')).hello, 'world');

  /* 用「把父路徑佔成檔案」的方式製造必然失敗，不依賴作業系統權限模型 */
  const blocker = path.join(d1, 'blocker');
  fs.writeFileSync(blocker, 'x', 'utf8');
  const r2 = notify.saveStateDetailed(path.join(blocker, 'state.json'), { a: 1 });
  eq('路徑不可用時 ok=false', r2.ok, false);
  ok('失敗時帶出 error 字串', typeof r2.error === 'string' && r2.error.length > 0, String(r2.error));

  /* ================================================================
     五、整合：push 的四個出口都要留下痕跡
     ================================================================ */
  section('5. push 整合：成功 / 發送失敗 / 跳過 / 組訊息失敗');

  /* ⑤-1 成功 */
  {
    const dir = tmpDir('push-ok');
    const file = path.join(dir, 'notify-state.json');
    const n = notify.createNotifier(
      { tracker: makeTracker(), telegram: makeTelegram({ ok: true, mode: 'telegram' }) },
      { stateFile: file, nowFn: () => NOW }
    );
    const res = await n.push({ charts: false });
    eq('成功時 res.ok=true', res.ok, true);
    eq('成功時 persistence.ok=true', res.persistence.ok, true);

    const st = JSON.parse(fs.readFileSync(file, 'utf8'));
    eq('狀態檔寫入 lastAttempt.kind=sent', st.lastAttempt.kind, 'sent');
    eq('狀態檔標記 lastAttempt.ok=true', st.lastAttempt.ok, true);
    eq('狀態檔記錄發送日', Boolean(st.sent && st.sent[TODAY_KEY]), true);
    eq('成功後 failStreak 歸零', st.failStreak, 0);

    const status = n.status();
    eq('status().sentToday=true', status.sentToday, true);
    eq('status().diagnosis.code=ok', status.diagnosis.code, 'ok');
  }

  /* ⑤-2 發送失敗（401）—— 這是原本完全不留痕的那條路 */
  {
    const dir = tmpDir('push-401');
    const file = path.join(dir, 'notify-state.json');
    const n = notify.createNotifier(
      {
        tracker: makeTracker(),
        telegram: makeTelegram({ ok: false, mode: 'telegram', error: 'Unauthorized', httpStatus: 401, errorCode: 401 }),
      },
      { stateFile: file, nowFn: () => NOW }
    );
    const res = await n.push({ charts: false });
    eq('失敗時 res.ok=false', res.ok, false);

    const st = JSON.parse(fs.readFileSync(file, 'utf8'));
    eq('失敗也寫入 lastAttempt', st.lastAttempt.ok, false);
    eq('失敗也寫入 lastAttempt.httpStatus', st.lastAttempt.httpStatus, 401);
    eq('寫入 lastError.summary', st.lastError.summary, 'Unauthorized');
    eq('寫入 lastError.errorCode', st.lastError.errorCode, 401);
    eq('failStreak 累計為 1', st.failStreak, 1);
    eq('失敗時不得標記已推', Boolean(st.sent && st.sent[TODAY_KEY]), false);

    const status = n.status();
    eq('status().diagnosis.code=token_invalid', status.diagnosis.code, 'token_invalid');
    eq('status().sentToday 仍為 false', status.sentToday, false);

    /* 連續失敗要累計 */
    await n.push({ charts: false });
    const st2 = JSON.parse(fs.readFileSync(file, 'utf8'));
    eq('第二次失敗 failStreak=2', st2.failStreak, 2);
  }

  /* ⑤-3 跳過：lastAttempt 不得被「剛剛跳過」污染 */
  {
    const dir = tmpDir('push-skip');
    const file = path.join(dir, 'notify-state.json');
    fs.writeFileSync(file, JSON.stringify({
      sent: { [TODAY_KEY]: { at: '2026-12-05T01:00:00.000Z', messages: 1, charts: 0 } },
      lastAttempt: { at: '2026-12-05T01:00:00.000Z', ok: true, kind: 'sent' },
    }), 'utf8');

    const n = notify.createNotifier(
      { tracker: makeTracker(), telegram: makeTelegram({ ok: true, mode: 'telegram' }) },
      { stateFile: file, nowFn: () => NOW }
    );
    const res = await n.push({ charts: false });
    eq('已推送過 → skipped=true', res.skipped, true);

    const st = JSON.parse(fs.readFileSync(file, 'utf8'));
    eq('跳過寫入 lastSkip.reason', st.lastSkip.reason, `${TODAY_KEY} 已推送過`);
    eq('跳過不動 lastAttempt.at', st.lastAttempt.at, '2026-12-05T01:00:00.000Z');
  }

  /* ⑤-4 組訊息失敗：不得拋出（JSDoc 明寫「永不拋錯」） */
  {
    const dir = tmpDir('push-assemble');
    const file = path.join(dir, 'notify-state.json');
    const n = notify.createNotifier(
      {
        tracker: makeTracker({ summary: () => { throw new Error('ledger 欄位壞掉'); } }),
        telegram: makeTelegram({ ok: true, mode: 'telegram' }),
      },
      { stateFile: file, nowFn: () => NOW }
    );

    let threw = null;
    let res = null;
    try {
      res = await n.push({ charts: false });
    } catch (e) {
      threw = e;
    }
    ok('組訊息失敗時不拋錯', threw === null, threw && threw.message);
    if (res) {
      eq('組訊息失敗時 kind=assemble_failed', res.kind, 'assemble_failed');
      const st = JSON.parse(fs.readFileSync(file, 'utf8'));
      eq('狀態檔記錄 assemble_failed', st.lastAttempt.kind, 'assemble_failed');
    }
  }

  /* ⑤-5 寫不進磁碟：記憶體仍要看得到（分支 B 的唯一證據） */
  {
    const dir = tmpDir('push-nowrite');
    const blocker = path.join(dir, 'blocker');
    fs.writeFileSync(blocker, 'x', 'utf8');
    const file = path.join(blocker, 'notify-state.json'); // 必然寫不進去

    const n = notify.createNotifier(
      { tracker: makeTracker(), telegram: makeTelegram({ ok: false, error: 'Unauthorized', httpStatus: 401, errorCode: 401 }) },
      { stateFile: file, nowFn: () => NOW }
    );
    const res = await n.push({ charts: false });

    eq('寫入失敗時 persistence.ok=false', res.persistence.ok, false);
    ok('寫入失敗時帶出原因', typeof res.persistence.error === 'string', String(res.persistence.error));

    const status = n.status();
    eq('status().diagnosis.code=write_failed', status.diagnosis.code, 'write_failed');
    ok('記憶體仍保留本次嘗試（否則 B 完全隱形）',
      status.lastAttempt && status.lastAttempt.at != null, JSON.stringify(status.lastAttempt));
  }

  /* ⑤-6 脫敏貫穿到落盤檔案 */
  {
    const dir = tmpDir('push-secret');
    const file = path.join(dir, 'notify-state.json');
    const n = notify.createNotifier(
      {
        tracker: makeTracker(),
        telegram: makeTelegram({
          ok: false,
          error: `request to https://api.telegram.org/bot${SECRET}/sendMessage failed`,
          httpStatus: 400,
          errorCode: 400,
        }),
      },
      { stateFile: file, nowFn: () => NOW }
    );
    await n.push({ charts: false });
    const raw = fs.readFileSync(file, 'utf8');
    ok('落盤檔案不含 Bot Token', !raw.includes(SECRET), raw.slice(0, 300));
    ok('落盤檔案含脫敏標記', raw.includes('bot<redacted>'));
  }

  /* ================================================================
     六、render.yaml 的 cron 宣告（防配置漂移）
     ================================================================ */
  section('6. render.yaml：ENABLE_INPROCESS_CRON 已宣告');

  const yamlPath = path.join(__dirname, '..', 'render.yaml');
  const yamlText = fs.readFileSync(yamlPath, 'utf8');
  ok('render.yaml 含 ENABLE_INPROCESS_CRON', yamlText.includes('ENABLE_INPROCESS_CRON'));
  ok('其值為 "1"（server.js 以 === \'1\' 判斷）',
    /ENABLE_INPROCESS_CRON\s*\n\s*value:\s*"1"/.test(yamlText));
  ok('未誤設 sync:false（否則仍需手動填寫）',
    !/ENABLE_INPROCESS_CRON\s*\n\s*sync:\s*false/.test(yamlText));

  /* ---- 結果 ---- */
  console.log(`\n${'='.repeat(50)}`);
  console.log(`結果：${pass} 通過 / ${fail} 失敗`);
  if (fail) process.exitCode = 1;
})().catch((e) => {
  console.error('測試本身拋錯：', e);
  process.exitCode = 1;
});
