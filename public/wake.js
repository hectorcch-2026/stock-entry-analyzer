/**
 * 冷啟動喚醒 + 狀態燈
 * ================================================================
 *
 * ── 它要解決什麼問題 ─────────────────────────────────────────
 *
 * Render 免費實例休眠後，第一個請求要等 20–30 秒。這段時間裡
 * 瀏覽器只是在「等」，使用者看到的是沒有任何回饋的空白或轉圈。
 *
 * 兩個具體的傷害：
 *   1. 使用者不知道「在等」還是「壞了」，於是重新整理 —— 那會
 *      讓正在甦醒的請求被取消，再送一個新的，等更久。
 *   2. 使用者不知道要等多久，因此沒有心理準備去切去做別的事。
 *
 * 這個模組做三件事：
 *   · 開頁立刻打一個輕量 /api/health，主動把實例叫醒
 *   · 2 秒沒回應就把狀態燈轉成琥珀色，並顯示「約需 20–30 秒」
 *   · 醒來後轉回綠燈，並記住「這台機器剛剛在睡覺」的事實，
 *     讓上層可以決定要不要跳過一次多餘的重試
 *
 * ── 為什麼用 /api/health 而不是 /api/analyze ────────────────
 *
 * health 不碰任何上游資料源，回應只有幾百位元組，而且它會經過
 * 完整的「請求 → 路由 → 回應」路徑。也就是說：**health 醒得了，
 * analyze 就醒得了。** 用 analyze 去喚醒會讓那個請求順便做
 * 三次上游抓取，在冷啟動時特別容易逾時，反而變成失敗。
 *
 * ── 為什麼是 2 秒 ──────────────────────────────────────────
 *
 * 正常（已甦醒）的 health 回應在本地約 5–20ms，跨網路到 Render
 * 約 80–300ms。2 秒是一個很寬鬆的邊界：超過它幾乎一定是
 * 冷啟動，而不是「有點慢」。用 1 秒會誤報，用 5 秒則使用者
 * 已經開始懷疑網站壞了。
 */
(function () {
  'use strict';

  var SLOW_MS = 2000;        // 超過這個時間就顯示「正在喚醒」
  var POLL_MS = 2500;        // 喚醒期間的重試間隔
  var MAX_WAIT_MS = 60000;   // 最多等 60 秒，之後放棄並提示
  /**
   * 喚醒期間單次探測的逾時。
   *
   * ⚠ 這裡原本是 8 秒，那是錯的。
   *
   * Render 冷啟動時的行為是「把請求接住、排隊、等實例起來才回應」，
   * 不是「回一個錯誤」。所以 8 秒的逾時會在伺服器**還沒醒**時就
   * 主動 abort —— 而 abort 之後我們再發一個，新請求同樣排在後面，
   * 8 秒後再 abort。結果是永遠叫不醒，60 秒一到判定失敗，
   * 而那台機器其實再過十幾秒就起來了。
   *
   * 使用者需求寫的是「約需 20–30 秒」。任何短於 30 秒的單次逾時
   * 在原理上都不可能成功，所以這裡給 45 秒：覆蓋 30 秒的典型值，
   * 又留了 15 秒的餘裕給比較慢的時刻。
   */
  var WAKE_PROBE_MS = 45000;
  /** 進度文字的更新頻率（只動 DOM，與網路請求無關） */
  var PROGRESS_MS = 1000;

  var state = {
    status: 'idle',      // idle | checking | waking | ready | failed
    startedAt: null,
    wokeAt: null,
    attempts: 0,
    /** 這次開頁是否經歷過冷啟動（上層可用來調整行為） */
    wasCold: false,
    lastError: null,
  };

  var listeners = [];

  function emit() {
    for (var i = 0; i < listeners.length; i++) {
      try { listeners[i](state); } catch (e) { /* 單一訂閱者出錯不該拖垮其他 */ }
    }
  }

  function set(patch) {
    for (var k in patch) {
      if (Object.prototype.hasOwnProperty.call(patch, k)) state[k] = patch[k];
    }
    emit();
  }

  /** 更新頂部狀態燈（若頁面上有那兩個元素） */
  function paintStatus(text, kind) {
    var t = document.getElementById('statusText');
    var d = document.getElementById('statusDot');
    if (t) t.textContent = text;
    if (d) d.className = 'dot' + (kind ? ' ' + kind : '');
  }

  /**
   * 顯示／更新一條喚醒提示。
   *
   * 為什麼獨立於 offlineBar：那是「離線」語意，而這裡是
   * 「伺服器在睡覺」。把兩件事塞進同一個橫幅，會讓使用者
   * 以為自己的網路斷了，然後去重開路由器。
   */
  function paintBanner(show, text) {
    var el = document.getElementById('wakeBanner');
    if (!el) return;
    if (show) {
      el.hidden = false;
      var tx = document.getElementById('wakeText');
      if (tx && text) tx.textContent = text;
    } else {
      el.hidden = true;
    }
  }

  /**
   * 發一次健康檢查。
   *
   * ⚠ 這裡刻意不用 app.js 的 api()：那支會處理快取標頭、
   *   離線橫幅、錯誤碼映射。喚醒探測需要的是「它到底有沒有回」，
   *   而且失敗時**不該**觸發離線橫幅（伺服器在睡覺不是離線）。
   *   自己包一個最小實作比讓 api() 增加一個 skip 旗標乾淨。
   */
  function ping(timeoutMs) {
    var ctrl = (typeof AbortController === 'function') ? new AbortController() : null;
    var timer = null;
    if (ctrl) {
      timer = setTimeout(function () {
        try { ctrl.abort(); } catch (e) { /* 忽略 */ }
      }, timeoutMs);
    }
    return fetch('/api/health', {
      method: 'GET',
      cache: 'no-store',
      signal: ctrl ? ctrl.signal : undefined,
    }).then(function (res) {
      if (timer) clearTimeout(timer);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json().catch(function () { return {}; });
    }).catch(function (err) {
      if (timer) clearTimeout(timer);
      throw err;
    });
  }

  /**
   * 開始喚醒流程。
   *
   * ── 架構：一個長命的探測，而不是反覆重試 ────────────────────
   *
   * 這裡的關鍵決定是「**不要**在等待期間重新發請求」。
   *
   * 原本的寫法是每 2.5 秒發一次、每次 8 秒逾時。那個設計在某些
   * 伺服器（回 503、回連線拒絕）上是合理的，但對 Render 的冷啟動
   * 完全錯誤：Render 會把請求**接住並排隊**，實例起來後才回應。
   * 我們卻在 8 秒時主動 abort，於是永遠收不到那個「終於醒了」的
   * 回應；然後再發一個，再 abort。不但叫不醒，還讓伺服器多背
   * 十幾個重複的排隊請求。
   *
   * 現在的做法：
   *   · t=0 發一個請求，逾時 45 秒（覆蓋 20–30 秒的典型冷啟動）
   *   · t=2s 只切換 UI（狀態燈轉琥珀、顯示提示條），不碰請求
   *   · 每秒更新一次「已等待 N 秒」，讓使用者知道還在動
   *   · 45 秒真的失敗了才重發一次（此時多半是網路問題而非冷啟動）
   *
   * @param {{onChange?:function}} [opts]
   */
  function wake(opts) {
    if (opts && typeof opts.onChange === 'function') listeners.push(opts.onChange);
    if (state.status === 'checking' || state.status === 'waking') return;

    state.startedAt = Date.now();
    state.attempts = 0;
    state.lastError = null;
    set({ status: 'checking' });

    /*
     * UI 的 2 秒門檻與請求的 45 秒逾時是**兩件事**，用兩個計時器。
     *
     * 為什麼要分開：我們想在 2 秒時就告訴使用者「在睡了」，
     * 但絕不能在 2 秒時放棄請求——那正是舊版最致命的錯誤。
     */
    var slowTimer = setTimeout(function () {
      if (state.status !== 'checking') return;
      enterWaking();
    }, SLOW_MS);

    attempt(slowTimer);
  }

  /** 進入「喚醒中」的視覺狀態，並啟動進度更新 */
  function enterWaking() {
    if (state.status === 'waking') return;
    set({ status: 'waking', wasCold: true });
    paintStatus('伺服器喚醒中', 'warn');
    paintBanner(true, '🟡 伺服器正在從休眠中喚醒（約需 20–30 秒），請稍候…');
    startProgress();
  }

  var progressTimer = null;

  /** 每秒把「已等待 N 秒」寫進提示條 */
  function startProgress() {
    stopProgress();
    progressTimer = setInterval(function () {
      if (state.status !== 'waking') { stopProgress(); return; }
      var secs = Math.round((Date.now() - state.startedAt) / 1000);
      paintBanner(true, '🟡 伺服器正在從休眠中喚醒（已等待 ' + secs
        + ' 秒，約需 20–30 秒），請稍候…');
    }, PROGRESS_MS);
  }

  function stopProgress() {
    if (progressTimer) { clearInterval(progressTimer); progressTimer = null; }
  }

  /**
   * 發一次探測。不重複 abort、不在這裡做 UI 決策。
   *
   * @param {*} slowTimer 2 秒的 UI 計時器；請求回來就清掉它
   */
  function attempt(slowTimer) {
    state.attempts += 1;

    ping(WAKE_PROBE_MS).then(function (body) {
      if (slowTimer) clearTimeout(slowTimer);
      if (state.status === 'ready') return;
      onReady(body);
    }).catch(function (err) {
      if (slowTimer) clearTimeout(slowTimer);

      var elapsed = Date.now() - state.startedAt;
      set({ lastError: err && err.message ? err.message : '未知' });

      /*
       * 失敗了。兩種情況要分開：
       *   · 還沒超過總預算 → 這可能是「這次特別慢」，再試一次
       *   · 超過總預算   → 判定失敗，讓使用者知道要重新整理
       *
       * 值得注意：45 秒逾時後 elapsed 通常已經接近 45 秒，
       * 距離 60 秒的預算只剩約 15 秒。第二次探測會用剩餘時間，
       * 而不是再給滿 45 秒——否則實際等待會變成 90 秒。
       */
      if (state.status === 'checking') enterWaking();

      if (elapsed >= MAX_WAIT_MS) {
        stopProgress();
        set({ status: 'failed' });
        paintStatus('連線失敗', 'err');
        paintBanner(true, '🔴 伺服器喚醒逾時（已等待 ' + Math.round(elapsed / 1000)
          + ' 秒）。可能是服務異常，請稍後重新整理。');
        return;
      }

      var remain = MAX_WAIT_MS - elapsed;
      setTimeout(function () {
        if (state.status === 'waking' || state.status === 'checking') {
          ping(Math.max(5000, remain)).then(function (body) {
            if (state.status === 'ready') return;
            onReady(body);
          }).catch(function (err2) {
            stopProgress();
            set({ status: 'failed', lastError: err2 && err2.message ? err2.message : '未知' });
            paintStatus('連線失敗', 'err');
            paintBanner(true, '🔴 伺服器喚醒逾時。可能是服務異常，請稍後重新整理。');
          });
        }
      }, Math.min(POLL_MS, remain));
    });
  }

  function onReady(body) {
    stopProgress();
    var elapsed = state.startedAt ? Date.now() - state.startedAt : 0;
    set({ status: 'ready', wokeAt: Date.now(), lastError: null });
    paintStatus('就緒', 'ok');
    paintBanner(false);
    /* 若真的等了超過 2 秒，在 console 留一筆，
       方便判斷「這次開頁是不是踩到冷啟動」而不必去翻伺服器日誌。 */
    if (elapsed > SLOW_MS) {
      console.info('[wake] 冷啟動完成，耗時 ' + Math.round(elapsed / 1000) + ' 秒',
        body && body.uptimeSec != null ? '（伺服器 uptime ' + body.uptimeSec + 's）' : '');
    }
  }

  /**
   * 等伺服器就緒。上層可以用它來延後「真正需要資料」的請求：
   *
   *   SA.wake.wait().then(function(){ analyze(); })
   *
   * 若已經 ready 就立刻 resolve，不會多等。
   */
  function wait() {
    return new Promise(function (resolve, reject) {
      if (state.status === 'ready') { resolve(state); return; }
      if (state.status === 'failed') { reject(new Error(state.lastError || '喚醒失敗')); return; }
      var off = function (s) {
        if (s.status === 'ready') { remove(); resolve(s); }
        else if (s.status === 'failed') { remove(); reject(new Error(s.lastError || '喚醒失敗')); }
      };
      var remove = function () {
        var i = listeners.indexOf(off);
        if (i >= 0) listeners.splice(i, 1);
      };
      listeners.push(off);
    });
  }

  /* ── 對外介面 ──────────────────────────────────────────── */
  window.SA = window.SA || {};
  window.SA.wake = {
    start: wake,
    wait: wait,
    state: state,
    /** 讓其他模組可以訂閱狀態變化（例如顯示「喚醒後自動重試」） */
    onChange: function (fn) {
      if (typeof fn === 'function') listeners.push(fn);
    },
    SLOW_MS: SLOW_MS,
  };
})();
