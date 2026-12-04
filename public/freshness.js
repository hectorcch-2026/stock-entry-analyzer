/* ===================================================
   資料新鮮度與降級狀態指示燈（freshness.js）
   規格：docs/specs/feat-freshness-indicator.md（G0 = Go）

   ── 為什麼要拆成「純函式 + DOM 層」────────────────────────────
   狀態機（evaluate）是這個功能唯一有判斷的地方，也是唯一會靜默出錯的
   地方：算錯的結果不是拋錯，而是一顆綠燈。綠燈沒有任何訊息。
   所以 evaluate 刻意不碰 DOM、不讀 Date.now()、不發請求——時間由外部
   注入，測試才能把「現在」固定住，逐格驗證六個測資（規格 §7.1）。
   DOM 層（render / place / bind）只負責把 evaluate 的結果貼到畫面上。

   ── 為什麼不新增後端端點 ─────────────────────────────────────
   規格 §4.1：只用既有的 /api/health 與 /api/tracker/status。
   ⚠ 絕不可改成 /api/tracker（不帶 preview）——那支會觸發 dailyRun，
     晶片每開一頁就等於跑一次選股。tests/freshness-contract.cjs 有守門。

   ── 為什麼晶片預設灰色 ───────────────────────────────────
   資料還沒到就先畫綠，等於在「還不知道」的時候說「沒問題」。
   這正是本功能要消滅的那種假安心。
   =================================================== */
(function (global) {
  'use strict';

  /* ── 閾值（G0 裁決：資料 24h / 72h、推播心跳 72h、不引入交易日曆）──
     集中成常數，日後要把心跳收緊回 24h 只需改這裡，不動結構。 */
  var STALE_H = 24;              // updatedAt 超過 24h → 延遲
  var DEGRADE_H = 72;            // updatedAt 超過 72h → 降級
  var HEARTBEAT_H = 72;          // 推播心跳門檻（G0-2）
  var TIMEOUT_MS = 8000;         // 單支端點上限（規格 §4.3）
  var RECHECK_COOLDOWN_MS = 60000;      // 重新檢查冷卻（規格 §3.1-4）
  var VISIBILITY_RECHECK_MS = 600000;   // 切回前景後的重取門檻（10 分鐘）
  var CACHE_KEY = 'freshness.snap.v1';
  var CACHE_TTL_MS = 600000;     // 快取 10 分鐘，過期先著色再背景刷新

  var F = {};

  /* ================================================================
     一、純函式層（無 DOM、無副作用、時間由外部注入）
     ================================================================ */

  /**
   * 距今幾小時。傳入 null / 空字串 / 壞字串一律回 null（**不是 0**）。
   *
   * 為什麼不 return 0：0 代表「剛剛更新」，會被判成綠燈。
   * 欄位缺漏時必須是「不知道」，而不是「很新」。
   */
  function hoursSince(now, iso) {
    if (!iso) return null;
    var t = new Date(iso).getTime();
    if (!isFinite(t)) return null;
    return (now - t) / 3600000;
  }

  /** 把小時數講成人話：8.5 小時前 / 3 天前 */
  function humanAge(h) {
    if (h === null) return '時間不明';
    if (h < 0) return '時間異常（未來）';
    if (h < 1) return Math.max(1, Math.round(h * 60)) + ' 分鐘前';
    if (h < 24) return (Math.round(h * 10) / 10) + ' 小時前';
    return Math.floor(h / 24) + ' 天前';
  }

  /** 毫秒 → 香港時間 MM-DD HH:MM（伺服器給 UTC，畫面一律在地時間） */
  function hkStamp(iso) {
    if (!iso) return '—';
    var d = new Date(iso);
    if (!isFinite(d.getTime())) return '—';
    var t = d.getTime() + 8 * 3600000;
    var h = new Date(t);
    return pad(h.getUTCMonth() + 1) + '-' + pad(h.getUTCDate()) +
      ' ' + pad(h.getUTCHours()) + ':' + pad(h.getUTCMinutes());
  }

  function pad(n) { return n < 10 ? '0' + n : String(n); }

  /** 端點狀態 → 失敗原因的短標籤（規格 §4.3 要求「可診斷，不得留白」） */
  function failLabel(ep) {
    if (!ep) return '無法取得（無回應）';
    var e = ep.error;
    if (e && e.kind === 'timeout') return '無法取得（逾時 ' + (TIMEOUT_MS / 1000) + 's）';
    if (e && e.kind === 'offline') return '無法取得（離線）';
    if (e && e.kind === 'http') return '無法取得（HTTP ' + e.status + '）';
    if (e && e.kind === 'parse') return '無法取得（回應格式錯誤）';
    return '無法取得（' + ((e && e.message) || '未知原因') + '）';
  }

  /**
   * 狀態機。規格 §3.2，六個測資在 tests/freshness-unit.cjs。
   *
   * @param {Object} snap { health: {state,data,error}, tracker: {state,data,error} }
   *                       state: 'pending' | 'ok' | 'fail'
   * @param {number} now  毫秒時間戳（測試注入固定值）
   * @returns {Object} { level, word, chipText, shortText, ariaLabel, rows, reasons }
   */
  F.evaluate = function (snap, now) {
    now = typeof now === 'number' ? now : Date.now();
    snap = snap || {};
    var health = snap.health || { state: 'pending' };
    var tracker = snap.tracker || { state: 'pending' };

    var hFail = health.state === 'fail';
    var tFail = tracker.state === 'fail';
    var hPending = health.state === 'pending';
    var tPending = tracker.state === 'pending';

    var hData = (health.state === 'ok' && health.data) ? health.data : null;
    var tData = (tracker.state === 'ok' && tracker.data) ? tracker.data : null;

    /* ── 未知：還沒有人回來。這裡必須排在所有判斷之前，
          否則「pending 被當成失敗」會讓首屏閃一下紅色。 ── */
    if (hPending || tPending) {
      return finish('unknown', '檢查中', null, [
        row('資料截止', '—', '檢查中', false),
        row('排程', '—', '檢查中', false),
        row('推播', '—', '檢查中', false),
        row('服務', '—', '檢查中', false)
      ], ['PENDING'], now);
    }

    var reasons = [];
    var level = null;

    /* ── 降級：先驗「服務是否可信」，再驗資料新不新 ──
         順序很重要：服務掛掉時再去算資料年齡，會算出一個看似合理的
         天數，然後顯示黃燈——但我們其實連資料都拿不到。 */
    if (hFail && tFail) {
      level = 'degraded';
      reasons.push('BOTH_ENDPOINTS_FAILED');
    } else if (hFail) {
      level = 'degraded';
      reasons.push('HEALTH_FAILED');
    } else if (!hData || hData.ok !== true) {
      level = 'degraded';
      reasons.push('HEALTH_NOT_OK');
    }

    var ledger = tData ? tData.ledger : null;
    var job = tData ? tData.job : null;
    var notif = tData ? tData.notifier : null;

    var updatedH = ledger ? hoursSince(now, ledger.updatedAt) : null;
    /* 心跳年齡優先用 lastSent.at（精確時間戳），退回 lastSent.date（只有日期，
       會被當成當天 00:00 HKT）。優先用 date 的話，「3 天前晚上發的」會被算成
       3.25 天、剛好跨過 72h 門檻 → 明明還在門檻內卻亮黃燈。
       這種誤差不會有人回報，只會讓人漸漸不信任黃燈。 */
    var sentH = null;
    if (notif && notif.lastSent) {
      sentH = hoursSince(now, notif.lastSent.at ||
        (notif.lastSent.date ? String(notif.lastSent.date) + 'T00:00:00+08:00' : null));
    }

    if (!level) {
      /* 磁碟沒掛上 → 資料隨時會消失，這是降級不是延遲 */
      if (ledger && ledger.persistent !== true) {
        level = 'degraded';
        reasons.push('LEDGER_NOT_PERSISTENT');
      } else if (updatedH !== null && updatedH > DEGRADE_H) {
        level = 'degraded';
        reasons.push('DATA_OLDER_THAN_' + DEGRADE_H + 'H');
      }
    }

    /* ── 綠燈需要「每一項都合格」，任何一項不確定就不能綠 ──
         刻意寫成「預設 false，逐項確認才轉 true」的反向寫法：
         若寫成「找到問題才轉紅」，日後新增欄位時很容易漏判而變成假綠。 */
    if (!level) {
      var healthy = true;

      if (updatedH === null) { healthy = false; reasons.push('NO_UPDATED_AT'); }
      else if (updatedH > STALE_H) { healthy = false; reasons.push('DATA_OLDER_THAN_' + STALE_H + 'H'); }

      if (!job || !isArray(job.pendingPickDates)) { healthy = false; reasons.push('NO_PENDING_FIELD'); }
      else if (job.pendingPickDates.length > 0) { healthy = false; reasons.push('PENDING_PICKS'); }

      if (!notif) { healthy = false; reasons.push('NO_NOTIFIER'); }
      else if (!notif.lastSent || sentH === null) { healthy = false; reasons.push('NEVER_SENT'); }
      else if (sentH > HEARTBEAT_H) { healthy = false; reasons.push('HEARTBEAT_OLDER_THAN_' + HEARTBEAT_H + 'H'); }

      /* 上游旗標關掉：資料可能還在，但「推得出去、算得出來」已經不成立 */
      if (hData && (hData.telegram === false || (hData.llm && hData.llm.configured === false))) {
        healthy = false;
        reasons.push('UPSTREAM_FLAG_OFF');
      }

      /* 一支失敗、另一支成功 → 仍可判定但不得為綠（規格 §3.2 規則細節） */
      if (hFail || tFail) { healthy = false; reasons.push('PARTIAL_ENDPOINT_FAILURE'); }

      level = healthy ? 'healthy' : 'stale';
    }

    /* ── 四列內容 ── */
    var rows = [];

    /* 1. 資料截止：ledger.updatedAt */
    if (tFail) {
      rows.push(row('資料截止', failLabel(tracker), '端點 /api/tracker/status', true));
    } else if (updatedH === null) {
      rows.push(row('資料截止', '—', '帳本尚無更新時間', true));
    } else {
      rows.push(row(
        '資料截止',
        hkStamp(ledger.updatedAt),
        humanAge(updatedH) + (updatedH > STALE_H ? '（超過 ' + STALE_H + 'h）' : ''),
        updatedH > STALE_H
      ));
    }

    /* 2. 排程：lastRunKey 是「名單日」＝最近已收盤交易日，不是「今天跑過」。
          週末它會停在週五，寫成「今日 06:00 已執行」會直接誤導人。 */
    if (tFail) {
      rows.push(row('排程', failLabel(tracker), '端點 /api/tracker/status', true));
    } else if (!job) {
      rows.push(row('排程', '—', '欄位缺失', true));
    } else {
      var pending = isArray(job.pendingPickDates) ? job.pendingPickDates.length : 0;
      var runAge = job.lastRunAt ? (now - job.lastRunAt) / 3600000 : null;
      /* ⚠ 這裡原本寫 (job.lastRunKey || '—').slice(5)：lastRunKey 為 null
         （新環境還沒跑過 job）時會變成 `'—'.slice(5)` = 空字串，畫面顯示
         「名單日 」（後面什麼都沒有）。這種殘缺字串比顯示「—」更糟，
         因為它看起來像前端壞了，而不是「還沒有名單」。 */
      var key = job.lastRunKey ? String(job.lastRunKey) : '';
      var keyText = key.length >= 10 ? key.slice(5) : (key || '—');
      rows.push(row(
        '排程',
        '名單日 ' + keyText,
        (runAge === null ? '執行時間不明' : humanAge(runAge) + '執行') +
        ' · ' + (pending > 0 ? pending + ' 份名單待併入' : '無待併入'),
        pending > 0 || runAge === null
      ));
    }

    /* 3. 推播：只講「幾天前」，不推測失敗原因（原因要後端持久化，屬 P1） */
    if (tFail) {
      rows.push(row('推播', failLabel(tracker), '端點 /api/tracker/status', true));
    } else if (!notif) {
      rows.push(row('推播', '—', '欄位缺失', true));
    } else if (!notif.lastSent || sentH === null) {
      rows.push(row('推播', '從未發送', notif.enabled ? '已啟用但無發送紀錄' : '未啟用', true));
    } else {
      rows.push(row(
        '推播',
        (notif.sentToday ? '今天已發' : humanAge(sentH)),
        String(notif.lastSent.date) + (sentH > HEARTBEAT_H ? '（超過 ' + (HEARTBEAT_H / 24) + ' 天）' : ''),
        sentH > HEARTBEAT_H
      ));
    }

    /* 4. 服務：commit 用來對帳「線上是不是最新版」 */
    if (hFail) {
      rows.push(row('服務', failLabel(health), '端點 /api/health', true));
    } else if (!hData) {
      rows.push(row('服務', '—', '欄位缺失', true));
    } else {
      var up = typeof hData.uptimeSec === 'number' ? hData.uptimeSec : null;
      rows.push(row(
        '服務',
        String(hData.commit || '—').slice(0, 7) + (up === null ? '' : ' · 上線 ' + humanAge(up / 3600)),
        'Telegram ' + (hData.telegram ? '已設定' : '未設定') +
        ' · LLM ' + (hData.llm && hData.llm.configured ? '已設定' : '未設定'),
        !hData.telegram || !(hData.llm && hData.llm.configured)
      ));
    }

    return finish(level, null, ledger, rows, reasons, now);
  };

  function isArray(v) { return Object.prototype.toString.call(v) === '[object Array]'; }

  function row(k, v, note, bad) {
    return { k: k, v: v, note: note, bad: !!bad };
  }

  /** 依 level 補上文字，回傳完整結果 */
  function finish(level, word, ledger, rows, reasons, now) {
    var dateText = '—';
    if (ledger && ledger.updatedAt) dateText = hkStamp(ledger.updatedAt).slice(0, 5);

    var w = word;
    if (!w) {
      w = level === 'healthy' ? '正常' : level === 'stale' ? '延遲' : level === 'degraded' ? '降級' : '檢查中';
    }

    /* 沒有 updatedAt 時（空帳本／端點只回部分欄位）不要拼成「資料 — · 延遲」：
       那個「—」在晶片上像個壞掉的佔位符，不像一句話。直接講「時間不明」，
       與面板第一列的「帳本尚無更新時間」對得起來。 */
    var noDate = dateText === '—';
    var chipText;
    if (level === 'unknown') chipText = '檢查中';
    else if (level === 'degraded') chipText = '無法確認 · 降級';
    else if (noDate) chipText = '資料時間不明 · ' + w;
    else chipText = '資料 ' + dateText + ' · ' + w;

    return {
      level: level,
      word: w,
      dateText: dateText,
      chipText: chipText,
      /* 窄桌機（1180）只留日期；手機只留圓點。
         沒有日期時給「不明」而不是「—」，理由同上。 */
      shortText: level === 'unknown' ? '—' : (noDate ? '不明' : dateText),
      ariaLabel: '資料新鮮度：' + chipText.replace(' · ', '，'),
      rows: rows,
      reasons: reasons,
      checkedAt: now
    };
  }

  F.humanAge = humanAge;
  F.hkStamp = hkStamp;
  F.thresholds = { STALE_H: STALE_H, DEGRADE_H: DEGRADE_H, HEARTBEAT_H: HEARTBEAT_H };

  /* ================================================================
     二、取數層（兩支端點並行，任一支失敗不拖垮另一支）
     ================================================================ */

  function fetchOne(path) {
    /* AbortController：規格 §4.3 要求 8 秒上限。
       不設上限的話，Render 冷啟動時晶片會停在「檢查中」很久，
       而「一直檢查中」跟「壞掉」對使用者是同一件事。 */
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctrl) ctrl.abort(); }, TIMEOUT_MS);
    var opt = ctrl ? { signal: ctrl.signal, headers: { 'Accept': 'application/json' } } : {};

    return fetch(path, opt).then(function (res) {
      return res.text().then(function (txt) {
        clearTimeout(timer);
        var body = null;
        try { body = JSON.parse(txt); } catch (e) { body = null; }
        if (!res.ok) {
          return { state: 'fail', status: res.status, data: null, error: { kind: 'http', status: res.status } };
        }
        if (body === null) {
          return { state: 'fail', status: res.status, data: null, error: { kind: 'parse', message: 'JSON 解析失敗' } };
        }
        return { state: 'ok', status: res.status, data: body, error: null };
      });
    }).catch(function (err) {
      clearTimeout(timer);
      var aborted = err && (err.name === 'AbortError' || err.name === 'TimeoutError');
      if (aborted) return { state: 'fail', status: 0, data: null, error: { kind: 'timeout' } };
      var offline = (typeof navigator !== 'undefined' && navigator.onLine === false);
      return {
        state: 'fail', status: 0, data: null,
        error: { kind: offline ? 'offline' : 'network', message: (err && err.message) || '網路錯誤' }
      };
    });
  }

  /* ================================================================
     三、DOM 層
     ================================================================ */

  var el = {};
  var snap = { health: { state: 'pending' }, tracker: { state: 'pending' } };
  var result = null;
  var lastCheckAt = 0;
  var cooldownTimer = null;
  var inflight = false;

  function q(id) { return document.getElementById(id); }

  function setText(node, txt) {
    /* 紅線 2：動態資料一律 textContent，不拼 innerHTML。
       即使現在的資料都來自自家端點，這條規則沒有例外——
       例外一旦存在，下一個人就會把它用在有例外的地方。 */
    if (node) node.textContent = txt == null ? '' : String(txt);
  }

  function render(res) {
    result = res;
    lastCheckAt = res.checkedAt;

    if (el.chip) {
      el.chip.setAttribute('data-level', res.level);
      el.chip.setAttribute('aria-label', res.ariaLabel);
    }
    setText(el.text, res.chipText);
    setText(el.short, res.shortText);
    setText(el.summary, summaryOf(res));

    var ids = [
      ['fpDataV', 'fpDataN'],
      ['fpSchedV', 'fpSchedN'],
      ['fpSendV', 'fpSendN'],
      ['fpSvcV', 'fpSvcN']
    ];
    for (var i = 0; i < ids.length; i += 1) {
      var r = res.rows[i] || row('—', '—', '—', false);
      var vNode = q(ids[i][0]);
      var nNode = q(ids[i][1]);
      setText(vNode, r.v);
      setText(nNode, r.note);
      if (vNode) vNode.setAttribute('data-bad', r.bad ? '1' : '0');
      if (vNode && vNode.parentNode) {
        vNode.parentNode.setAttribute('data-bad', r.bad ? '1' : '0');
      }
    }

    setText(el.stamp, '上次檢查 ' + hhmm(res.checkedAt) + (res.stale ? ' · 非即時' : ''));
    if (el.chip) el.chip.setAttribute('data-stale', res.stale ? '1' : '0');
  }

  function summaryOf(res) {
    if (res.level === 'unknown') return '正在向伺服器確認資料狀態…';
    if (res.level === 'healthy') return '資料在 ' + STALE_H + ' 小時內更新，名單已併入帳本，推播心跳正常。';
    if (res.level === 'degraded') return '無法確認資料狀態，請勿在未核對的情況下使用畫面上的數字。';
    /* 延遲：把第一條不合格的理由講出來，而不是只說「有點舊」 */
    var why = {
      'NO_UPDATED_AT': '帳本沒有更新時間',
      'PENDING_PICKS': '有選股名單尚未併入帳本',
      'NEVER_SENT': '推播從未發送',
      'UPSTREAM_FLAG_OFF': '上游服務未設定完成',
      'PARTIAL_ENDPOINT_FAILURE': '部分端點無法取得'
    };
    for (var i = 0; i < res.reasons.length; i += 1) {
      var key = res.reasons[i];
      if (why[key]) return why[key] + '，資料可能不是最新。';
      if (key.indexOf('HEARTBEAT_OLDER') === 0) return '推播已超過 ' + (HEARTBEAT_H / 24) + ' 天沒有發送。';
      if (key.indexOf('DATA_OLDER_THAN_24') === 0) return '資料已超過 ' + STALE_H + ' 小時未更新。';
    }
    return '部分指標未達正常標準，資料可能不是最新。';
  }

  function hhmm(ms) {
    var d = new Date(ms);
    return pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  /* ── 面板定位 ──
     為什麼用 JS 算而不是純 CSS：
     面板必須是 body 層級的 position:fixed。不能放進 .topbar 內——
     .topbar 有 backdrop-filter，它會讓自身成為 fixed 子元素的包含區塊，
     於是 bottom:0 指的是「topbar 的底部」而不是視窗底部，手機抽屜會
     變成貼在頁首下方的一條。這個坑在 820px 以下才會顯現，桌面預覽
     完全看不出來，所以直接從結構上避開。 */
  function place() {
    if (!el.panel || el.panel.hidden) return;
    var vw = window.innerWidth || document.documentElement.clientWidth;
    var vh = window.innerHeight || document.documentElement.clientHeight;

    el.panel.style.top = '';
    el.panel.style.left = '';
    el.panel.style.right = '';
    el.panel.style.width = '';
    el.panel.style.maxHeight = '';

    if (vw <= 640) {
      /* 底部抽屜：高度交給 CSS，這裡只限制上限 */
      el.panel.style.maxHeight = Math.round(vh * 0.8) + 'px';
      return;
    }

    if (vw <= 820) {
      var tb = document.querySelector('.topbar');
      var top = tb ? Math.round(tb.getBoundingClientRect().bottom) : 56;
      el.panel.style.top = top + 'px';
      el.panel.style.left = '16px';
      el.panel.style.right = '16px';
      el.panel.style.maxHeight = Math.round(vh * 0.7) + 'px';
      return;
    }

    /* 桌機／窄桌機：貼齊晶片右緣、距 topbar 下緣 8px */
    var rect = el.chip ? el.chip.getBoundingClientRect() : null;
    var w = vw <= 1180 ? 320 : 340;
    var right = rect ? Math.max(8, vw - rect.right) : 16;
    var t = rect ? Math.round(rect.bottom + 8) : 56;
    /* 不得溢出視窗左緣（寬 320 的卡片貼右緣時，1180 以下仍可能擠到導覽） */
    if (vw - right - w < 8) right = Math.max(8, vw - w - 8);
    el.panel.style.top = t + 'px';
    el.panel.style.right = Math.round(right) + 'px';
    el.panel.style.width = w + 'px';
    el.panel.style.maxHeight = Math.round(vh - t - 16) + 'px';
  }

  function openPanel() {
    if (!el.panel) return;
    el.panel.hidden = false;
    if (el.backdrop) el.backdrop.hidden = window.innerWidth > 640;
    place();
    if (el.chip) el.chip.setAttribute('aria-expanded', 'true');
    /* 820 以下鎖背景滾動：抽屜／卡片覆蓋大半畫面時，
       底層跟著滾會讓人以為自己捲的是面板內容。 */
    if (window.innerWidth <= 820 && document.body) {
      document.body.classList.add('freshness-lock');
    }
  }

  function closePanel() {
    if (!el.panel) return;
    el.panel.hidden = true;
    if (el.backdrop) el.backdrop.hidden = true;
    if (el.chip) {
      el.chip.setAttribute('aria-expanded', 'false');
      try { el.chip.focus({ preventScroll: true }); } catch (e) { /* 舊瀏覽器忽略 */ }
    }
    if (document.body) document.body.classList.remove('freshness-lock');
  }

  function togglePanel() {
    if (el.panel.hidden) openPanel(); else closePanel();
  }

  /* ── 重新檢查：60 秒冷卻（規格 §3.1-4）──
     為什麼要冷卻：Render 免費方案的冷啟動很貴，連點十次等於叫醒十次。
     按鈕變灰並倒數，比「按了沒反應」清楚。 */
  function startCooldown() {
    var left = Math.ceil(RECHECK_COOLDOWN_MS / 1000);
    if (!el.recheck) return;
    el.recheck.disabled = true;
    setText(el.recheck, '重新檢查（' + left + 's）');
    if (cooldownTimer) clearInterval(cooldownTimer);
    cooldownTimer = setInterval(function () {
      left -= 1;
      if (left <= 0) {
        clearInterval(cooldownTimer);
        cooldownTimer = null;
        if (el.recheck) { el.recheck.disabled = false; setText(el.recheck, '重新檢查'); }
        return;
      }
      setText(el.recheck, '重新檢查（' + left + 's）');
    }, 1000);
  }

  function cached() {
    try {
      var raw = global.sessionStorage && global.sessionStorage.getItem(CACHE_KEY);
      if (!raw) return null;
      var o = JSON.parse(raw);
      if (!o || !o.at) return null;
      return o;
    } catch (e) { return null; }
  }

  function saveCache(s) {
    try {
      if (global.sessionStorage) {
        global.sessionStorage.setItem(CACHE_KEY, JSON.stringify({ at: Date.now(), snap: s }));
      }
    } catch (e) { /* 無痕模式／配額滿：快取是加分項，不影響主流程 */ }
  }

  /**
   * 取數並渲染。
   * @param {Object} opt { force: 忽略冷卻, optimistic: 先著色快取 }
   */
  F.load = function (opt) {
    opt = opt || {};
    if (inflight) return Promise.resolve(result);
    inflight = true;
    if (el.chip) el.chip.setAttribute('data-loading', '1');

    /* 先著色快取（規格 §4.3）：畫面先有東西，5 秒內再刷新。
       快取過期時在 chip 標 data-stale，右上角加小點表示非即時。 */
    if (opt.optimistic) {
      var c = cached();
      if (c && c.snap) {
        var res0 = F.evaluate(c.snap, c.at);
        res0.stale = (Date.now() - c.at) > CACHE_TTL_MS;
        render(res0);
      }
    }

    return Promise.all([
      fetchOne('/api/health'),
      fetchOne('/api/tracker/status')
    ]).then(function (both) {
      snap = { health: both[0], tracker: both[1] };
      var res = F.evaluate(snap, Date.now());
      res.stale = false;
      render(res);
      saveCache(snap);
      /* 兩支都失敗時把狀態記進 console 一次，方便現場排查。
         只記一次、只記失敗——成功時不需要任何噪音。 */
      if (res.level === 'degraded' && global.console && console.warn) {
        console.warn('[freshness] 健康狀態降級：', res.reasons.join(', '));
      }
      return res;
    }).catch(function (err) {
      /* 走到這裡代表「連 evaluate 都拋錯」，屬程式缺陷。
         仍然要給使用者一個明確的紅燈，不能停在「檢查中」，
         否則畫面上會永遠顯示正在檢查——比壞掉更難發現。 */
      var res = F.evaluate({ health: { state: 'fail', error: { kind: 'network', message: String(err) } }, tracker: { state: 'fail', error: { kind: 'network', message: String(err) } } }, Date.now());
      render(res);
      return res;
    }).then(function (res) {
      inflight = false;
      if (el.chip) el.chip.removeAttribute('data-loading');
      return res;
    });
  };

  /** 目前快照與結果（給測試與除錯用，不影響渲染） */
  F.snapshot = function () { return { snap: snap, result: result, lastCheckAt: lastCheckAt }; };

  function bind() {
    if (!el.chip) return;

    el.chip.addEventListener('click', function (e) {
      e.preventDefault();
      togglePanel();
    });

    if (el.recheck) {
      el.recheck.addEventListener('click', function (e) {
        e.preventDefault();
        if (el.recheck.disabled) return;
        startCooldown();
        F.load({ force: true });
      });
    }

    if (el.close) {
      el.close.addEventListener('click', function (e) { e.preventDefault(); closePanel(); });
    }
    if (el.backdrop) {
      el.backdrop.addEventListener('click', closePanel);
    }

    /* Esc 關閉（規格 §3.1-3） */
    document.addEventListener('keydown', function (e) {
      if ((e.key === 'Escape' || e.keyCode === 27) && el.panel && !el.panel.hidden) closePanel();
    });

    /* 點面板外即收起。用 aria 判斷是否已展開，避免每次點擊都查 DOM。 */
    document.addEventListener('click', function (e) {
      if (!el.panel || el.panel.hidden) return;
      var t = e.target;
      if (el.panel.contains(t) || el.chip.contains(t)) return;
      closePanel();
    });

    /* 切回前景且距上次檢查 ≥10 分鐘 → 自動重取（規格 §3.1-5）。
       為什麼不輪詢：這支晶片每頁都會載入，輪詢等於全站持續打 API。
       使用者真正會在意新鮮度的時刻是「回到這個頁面」，那時再問就夠了。 */
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState !== 'visible') return;
      if (Date.now() - lastCheckAt < VISIBILITY_RECHECK_MS) return;
      F.load({ force: true });
    });

    var onResize = null;
    window.addEventListener('resize', function () {
      if (onResize) clearTimeout(onResize);
      onResize = setTimeout(place, 120);
    });
  }

  function init() {
    el.chip = q('freshnessChip');
    if (!el.chip) return;                 // 沒這個區塊（其他頁面）就靜默退出
    el.text = q('freshnessText');
    el.short = q('freshnessShort');
    el.summary = q('fpSummary');
    el.panel = q('freshnessPanel');
    el.backdrop = q('freshnessBackdrop');
    el.recheck = q('fpRecheck');
    el.close = q('fpClose');
    el.stamp = q('fpStamp');

    bind();

    var c = cached();
    if (c && c.snap && (Date.now() - c.at) <= CACHE_TTL_MS) {
      var res = F.evaluate(c.snap, c.at);
      res.stale = false;
      render(res);
    }
    F.load({ optimistic: true });
  }

  F.init = init;
  F.close = closePanel;

  global.Freshness = F;

  /* 在瀏覽器才自動啟動；在 Node（單元測試）只掛上純函式，
     讓 tests/freshness-unit.cjs 能用 vm 載入同一份原始碼驗狀態機——
     測試與正式碼共用同一個 evaluate，不是兩份實作互相對答案。 */
  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', init);
    } else {
      init();
    }
  }
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this));
