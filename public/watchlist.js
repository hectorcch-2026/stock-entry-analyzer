/* ===================================================
   觀察清單 — 前端邏輯
   依賴：common.js（window.SA）。獨立一支，理由與 tracker.js 相同：
   它有自己的資料來源（/api/watchlist）與自己的失敗模式，
   不該為了共用錯誤處理而讓任一邊變差。

   為什麼「加入／移出」都在前端做樂觀更新：
     使用者在推介頁按「加入觀察」時，等一次往返才變色會讓人以為沒按到。
     因此先改畫面、再送請求；請求失敗才回滾並提示。
     但**不做**瀏覽器端快取：清單的真相在伺服器，重新載入一定重讀。
   =================================================== */
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var esc = SA.esc;

  var state = {
    loaded: false,
    loading: false,
    items: [],
    groups: [],
    // 目前畫面上「哪些代碼已在觀察清單」——推介頁的按鈕狀態靠它
    set: {},
    busy: {},
    // 正在行內改名的組別 id（null = 沒有在編輯）
    editingGroup: null,
  };

  function rebuildSet() {
    state.set = {};
    state.items.forEach(function (it) { state.set[it.symbol] = true; });
  }

  /* 通知其他視圖（目前是推介頁的按鈕）清單變了。
     一定要帶 detail：監聽方若只知道「有東西變了」，就得整份重抓或
     重新掃一遍 set，反而更容易不同步。帶上代碼與動作，
     監聽方可以只改那一顆按鈕，畫面不會整表閃一下。 */
  function announce(action, symbol) {
    document.dispatchEvent(new CustomEvent('watchlist:changed', {
      detail: { action: action, symbol: symbol || null, items: state.items.slice() },
    }));
  }

  function showError(msg, hint) {
    var box = $('wtError');
    if (!box) return;
    box.hidden = false;
    $('wtErrorMessage').textContent = msg || '無法取得觀察清單';
    $('wtErrorHint').textContent = hint || '請稍後重試。';
  }

  function hideError() {
    var box = $('wtError');
    if (box) box.hidden = true;
  }

  /* ==================== 載入 ==================== */
  function load(silent) {
    if (state.loading) return Promise.resolve();
    state.loading = true;
    hideError();

    var loading = $('wtLoading');
    if (!silent && !state.items.length && loading) loading.hidden = false;

    return SA.api('/api/watchlist')
      .then(function (res) {
        state.items = res.items || [];
        /* groups 是 v2 才有的欄位。舊伺服器（或離線快取）不會回它，
           此時給空陣列——畫面就退回「全部未分組」，
           與 v1 的行為完全一致，不會因為少一個欄位就整頁空白。 */
        state.groups = Array.isArray(res.groups) ? res.groups : [];
        state.loaded = true;
        rebuildSet();
        render();
        renderGroups();
        if (loading) loading.hidden = true;
        // 清單更新後，推介頁上「已加入」的按鈕狀態也要跟著對
        announce('reload', null);
      })
      .catch(function (err) {
        if (loading) loading.hidden = true;
        showError((err && err.message) || null, (err && err.hint) || null);
      })
      .then(function () { state.loading = false; });
  }

  /* ==================== 渲染 ==================== */

  /** 一個組別的 select 選項清單（含「未分組」） */
  function groupOptionsHtml(curId) {
    var out = ['<option value=""' + (curId ? '' : ' selected') + '>未分組</option>'];
    state.groups.forEach(function (g) {
      out.push('<option value="' + esc(g.id) + '"'
        + (g.id === curId ? ' selected' : '') + '>' + esc(g.name) + '</option>');
    });
    return out.join('');
  }

  /** 單一股票列的 HTML */
  function rowHtml(it) {
    var added = it.addedAt ? String(it.addedAt).slice(0, 10) : '—';
    // 來源：從哪一筆推介加進來的。沒有就顯示「手動加入」，不要留空白
    var src = it.fromPick
      ? '<span class="wt-src-pick">' + esc(it.fromPick) + '</span>'
      : '<span class="wt-src-manual">手動加入</span>';

    /* 組別欄只在「使用者建立過組別」時才出現下拉選單。
       沒有任何組別時，這一欄是一個「—」——因為那時下拉只有
       「未分組」一個選項，按了也不能幹嘛，只會讓人以為壞了。 */
    var gid = it.groupId || '';
    var groupCell;
    if (state.groups.length) {
      groupCell = '<select class="wt-group-select' + (gid ? '' : ' is-ungrouped')
        + '" data-act="group" data-symbol="' + esc(it.symbol) + '"'
        + ' aria-label="' + esc(it.symbol) + ' 所屬組別">'
        + groupOptionsHtml(gid) + '</select>';
    } else {
      groupCell = '<span class="wt-src-manual">—</span>';
    }

    return '<tr class="tr-row" data-symbol="' + esc(it.symbol) + '">'
      + '<td class="tr-sym">'
      + '<a class="tr-sym-code wt-link" href="#/detail/' + encodeURIComponent(it.symbol) + '">'
      + esc(it.symbol) + '</a>'
      + '<span class="tr-sym-name">' + esc(it.name || '') + '</span>'
      + '</td>'
      + '<td class="tr-group">' + groupCell + '</td>'
      + '<td class="tr-date">' + esc(added) + '</td>'
      + '<td class="tr-src">' + src + '</td>'
      + '<td class="tr-ops">'
      + '<a class="tr-op tr-op-detail" href="#/detail/' + encodeURIComponent(it.symbol) + '">個股分析</a>'
      + '<button type="button" class="tr-op tr-op-remove" data-act="remove" data-symbol="'
      + esc(it.symbol) + '">移出觀察</button>'
      + '</td>'
      + '</tr>';
  }

  function render() {
    var wrap = $('wtTableWrap');
    var empty = $('wtEmpty');
    var body = $('wtBody');
    if (!body) return;

    $('wtCount').textContent = state.items.length ? state.items.length + ' 檔' : '—';

    if (!state.items.length) {
      if (wrap) wrap.hidden = true;
      if (empty) empty.hidden = false;
      body.innerHTML = '';
      return;
    }
    if (empty) empty.hidden = true;
    if (wrap) wrap.hidden = false;

    var html = [];

    /*
     * 有組別時 → 依組分段顯示；沒有組別時 → 維持原本的扁平列表。
     *
     * 為什麼不一律分段：
     *   使用者沒建過組別時，全部股票都落在「未分組」，
     *   那會在表格上方多出一條「未分組 (5)」的橫列——
     *   一個純粹的雜訊，而且會讓人以為「我是不是該去分組」。
     *   v1 的使用者升級後應該看到完全一樣的畫面。
     */
    if (state.groups.length) {
      state.groups.forEach(function (g) {
        var rows = state.items.filter(function (it) { return it.groupId === g.id; });
        html.push('<tr class="wt-sec-row"><td colspan="5">' + esc(g.name)
          + '<span class="wt-sec-n">' + rows.length + ' 檔</span></td></tr>');
        if (!rows.length) {
          html.push('<tr class="wt-sec-empty"><td colspan="5" class="wt-src-manual">'
            + '這一組還沒有股票</td></tr>');
        } else {
          rows.forEach(function (it) { html.push(rowHtml(it)); });
        }
      });
      var loose = state.items.filter(function (it) { return !it.groupId; });
      /* 未分組區塊：只有在真的有未分組的股票時才顯示。
         空的時候也畫一條「未分組 (0)」只是佔位，沒有資訊。 */
      if (loose.length) {
        html.push('<tr class="wt-sec-row"><td colspan="5">未分組'
          + '<span class="wt-sec-n">' + loose.length + ' 檔</span></td></tr>');
        loose.forEach(function (it) { html.push(rowHtml(it)); });
      }
    } else {
      state.items.forEach(function (it) { html.push(rowHtml(it)); });
    }

    body.innerHTML = html.join('');
  }

  /* ==================== 組別管理 ==================== */
  function setGroupMsg(text, kind) {
    var el = $('wtGroupMsg');
    if (!el) return;
    if (!text) {
      el.hidden = true;
      el.textContent = '';
      el.classList.remove('is-err', 'is-ok');
      return;
    }
    el.hidden = false;
    el.textContent = text;
    el.classList.toggle('is-err', kind === 'err');
    el.classList.toggle('is-ok', kind !== 'err');
  }

  function renderGroups() {
    var list = $('wtGroupList');
    var emptyEl = $('wtGroupEmpty');
    if (!list) return;

    if (emptyEl) emptyEl.hidden = state.groups.length > 0;

    var html = [];
    state.groups.forEach(function (g) {
      var n = state.items.filter(function (it) { return it.groupId === g.id; }).length;
      var editing = state.editingGroup === g.id;

      html.push('<li class="wt-group-row" data-gid="' + esc(g.id) + '">');
      if (editing) {
        /* 行內改名。輸入框預填目前名稱並選取全部，
           讓「打錯一個字要重來」不用先按 Ctrl+A。 */
        html.push('<input class="wt-group-edit" type="text" maxlength="40"'
          + ' data-act="group-edit-input" data-gid="' + esc(g.id) + '"'
          + ' value="' + esc(g.name) + '" aria-label="組別名稱">');
        html.push('<span class="wt-group-ops">'
          + '<button type="button" class="tr-op" data-act="group-save" data-gid="' + esc(g.id) + '">儲存</button>'
          + '<button type="button" class="tr-op" data-act="group-cancel" data-gid="' + esc(g.id) + '">取消</button>'
          + '</span>');
      } else {
        html.push('<span class="wt-group-name" title="' + esc(g.name) + '">' + esc(g.name) + '</span>');
        html.push('<span class="wt-group-n" title="' + n + ' 檔">' + n + '</span>');
        html.push('<span class="wt-group-ops">'
          + '<button type="button" class="tr-op" data-act="group-rename" data-gid="' + esc(g.id) + '">改名</button>'
          + '<button type="button" class="tr-op tr-op-remove" data-act="group-del" data-gid="' + esc(g.id) + '">刪除</button>'
          + '</span>');
      }
      html.push('</li>');
    });
    list.innerHTML = html.join('');

    // 進入編輯狀態後自動對焦並全選（只做一次，避免每次重繪都搶焦點）
    if (state.editingGroup) {
      var inp = list.querySelector('[data-act="group-edit-input"]');
      if (inp && document.activeElement !== inp) {
        inp.focus();
        if (inp.select) inp.select();
      }
    }
  }

  /* ==================== 確認對話框 ==================== */
  /*
   * 為什麼要自己寫一個而不是 window.confirm：
   *   見 index.html 那段註解的完整理由（無法斷言、按鈕文字不可控、
   *   PWA standalone 會被抑制）。這裡只補一件實作上的事：
   *   **同一個時間只能有一個確認框**。使用者連點兩下刪除時，
   *   若開了兩個，第二個的 callback 會蓋掉第一個，
   *   於是「取消」會變成「確定」——那正是最不該發生的錯。
   */
  var confirmCb = null;
  var confirmReturn = null;

  function closeConfirm(ok) {
    var box = $('wtConfirm');
    if (box) box.hidden = true;
    var cb = confirmCb;
    confirmCb = null;
    /* 焦點還回去：關掉對話框後焦點若停在 body，
       鍵盤使用者要重新 Tab 一輪才找得回原本那一列。 */
    var ret = confirmReturn;
    confirmReturn = null;
    if (ret && ret.focus && document.body.contains(ret)) ret.focus();
    if (cb) cb(!!ok);
  }

  /**
   * @param {object} o { title, body, extra, okText, danger, returnFocus }
   * @returns {Promise<boolean>}
   */
  function askConfirm(o) {
    var box = $('wtConfirm');
    if (!box) return Promise.resolve(false);
    // 已經開著 → 先把前一個當「取消」收掉，保證只有一個在等答案
    if (confirmCb) closeConfirm(false);

    $('wtConfirmTitle').textContent = o.title || '確認';
    $('wtConfirmBody').innerHTML = o.body || '';
    var extra = $('wtConfirmExtra');
    if (o.extra) { extra.hidden = false; extra.innerHTML = o.extra; }
    else { extra.hidden = true; extra.innerHTML = ''; }

    var okBtn = $('wtConfirmOk');
    okBtn.textContent = o.okText || '確定';
    okBtn.classList.toggle('wt-confirm-danger', o.danger !== false);
    confirmReturn = o.returnFocus || document.activeElement;

    box.hidden = false;
    // 預設焦點放在「取消」：破壞性操作不該讓 Enter 直接生效
    var cancel = $('wtConfirmCancel');
    if (cancel) cancel.focus();

    return new Promise(function (resolve) {
      confirmCb = resolve;
    });
  }

  /* ==================== 移出 ==================== */
  function remove(symbol, btn) {
    if (!symbol || state.busy[symbol]) return;
    var it = null;
    for (var i = 0; i < state.items.length; i += 1) {
      if (state.items[i].symbol === symbol) { it = state.items[i]; break; }
    }
    var gName = null;
    if (it && it.groupId) {
      var g = state.groups.filter(function (x) { return x.id === it.groupId; })[0];
      if (g) gName = g.name;
    }

    askConfirm({
      title: '移出觀察清單？',
      body: '即將把 <strong>' + esc(symbol) + '</strong>（' + esc((it && it.name) || '') + '）'
        + '從觀察清單移除。',
      /* 這句是這個對話框存在的理由：
         使用者常把「觀察清單」與「推介帳本」混為一談，
         以為移出觀察會把推介記錄一起刪掉，於是根本不敢按。 */
      extra: (gName ? '這一檔在組別「' + esc(gName) + '」裡。<br>' : '')
        + '移出只影響這份清單，<strong>不會刪除推介記錄，也不會影響損益統計</strong>。',
      okText: '確定移出',
      danger: true,
      returnFocus: btn,
    }).then(function (ok) {
      if (!ok) return;
      doRemove(symbol, btn);
    });
  }

  function doRemove(symbol, btn) {
    state.busy[symbol] = true;
    if (btn) { btn.disabled = true; btn.textContent = '移除中…'; }

    SA.api('/api/watchlist?symbol=' + encodeURIComponent(symbol), { method: 'DELETE' })
      .then(function () {
        var idx = -1;
        for (var i = 0; i < state.items.length; i += 1) {
          if (state.items[i].symbol === symbol) { idx = i; break; }
        }
        if (idx >= 0) state.items.splice(idx, 1);
        rebuildSet();
        render();
        renderGroups();
        announce('remove', symbol);
      })
      .catch(function (err) {
        showError((err && err.message) || '移出失敗', (err && err.hint) || null);
        if (btn) { btn.disabled = false; btn.textContent = '移出觀察'; }
      })
      .then(function () { state.busy[symbol] = false; });
  }

  /* ==================== 組別操作 ==================== */
  function createGroup(name) {
    var nm = String(name || '').trim();
    if (!nm) {
      setGroupMsg('請輸入組別名稱', 'err');
      return Promise.resolve({ ok: false });
    }
    var btn = $('wtGroupBtn');
    if (btn) btn.disabled = true;

    return SA.api('/api/watchlist/groups', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: nm }),
    }).then(function (res) {
      state.groups = (res && res.groups) || state.groups;
      var inp = $('wtGroupInput');
      if (inp) inp.value = '';
      setGroupMsg('已建立組別「' + nm + '」', 'ok');
      render();
      renderGroups();
      return { ok: true, group: res && res.group };
    }).catch(function (err) {
      setGroupMsg((err && err.message) || '建立組別失敗', 'err');
      return { ok: false, error: err };
    }).then(function (out) {
      if (btn) btn.disabled = false;
      return out;
    });
  }

  function saveGroupRename(gid, name) {
    var nm = String(name || '').trim();
    if (!nm) { setGroupMsg('組別名稱不能空白', 'err'); return Promise.resolve({ ok: false }); }

    return SA.api('/api/watchlist/groups', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: gid, name: nm }),
    }).then(function (res) {
      state.groups = (res && res.groups) || state.groups;
      state.editingGroup = null;
      setGroupMsg(res && res.unchanged ? '名稱沒有改變' : '已更名為「' + nm + '」', 'ok');
      /* 兩處都要重繪：左邊的組別列，以及表格裡那條分段標題
         （分組顯示時，組名也出現在表格中）。只重繪一處會出現
         「上面改名了、下面還是舊名」的矛盾畫面。 */
      render();
      renderGroups();
      return { ok: true };
    }).catch(function (err) {
      setGroupMsg((err && err.message) || '更名失敗', 'err');
      return { ok: false, error: err };
    });
  }

  function deleteGroup(gid) {
    var g = state.groups.filter(function (x) { return x.id === gid; })[0];
    if (!g) return;
    var n = state.items.filter(function (it) { return it.groupId === gid; }).length;

    askConfirm({
      title: '刪除組別「' + esc(g.name) + '」？',
      body: '組別本身會被刪除。',
      /* 這一句必須存在，而且要講數字。
         沒有它，使用者看到「刪除組別」會直接聯想到「連裡面的股票一起刪」，
         於是永遠不敢整理清單。 */
      extra: n
        ? '裡面的 <strong>' + n + ' 檔股票不會被刪除</strong>，會移到「未分組」，繼續留在觀察清單裡。'
        : '這一組目前沒有股票。',
      okText: '刪除組別',
      danger: true,
    }).then(function (ok) {
      if (!ok) return;
      SA.api('/api/watchlist/groups?id=' + encodeURIComponent(gid), { method: 'DELETE' })
        .then(function (res) {
          state.groups = (res && res.groups) || state.groups.filter(function (x) { return x.id !== gid; });
          if (res && Array.isArray(res.items)) state.items = res.items;
          else {
            // 伺服器沒回 items 時自己套用同樣的語意（組別消失 → 項目回到未分組）
            state.items.forEach(function (it) { if (it.groupId === gid) it.groupId = null; });
          }
          var moved = (res && res.movedToUngrouped) || 0;
          setGroupMsg(moved
            ? '已刪除組別「' + g.name + '」，' + moved + ' 檔已移至未分組'
            : '已刪除組別「' + g.name + '」', 'ok');
          rebuildSet();
          render();
          renderGroups();
        })
        .catch(function (err) {
          showError((err && err.message) || '刪除組別失敗', (err && err.hint) || null);
        });
    });
  }

  /** 把一檔股票移到某組（gid 為空字串 = 未分組） */
  function moveToGroup(symbol, gid, sel) {
    if (!symbol || state.busy['move:' + symbol]) return Promise.resolve({ ok: false });
    state.busy['move:' + symbol] = true;
    if (sel) sel.disabled = true;

    return SA.api('/api/watchlist?symbol=' + encodeURIComponent(symbol), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ groupId: gid || null }),
    }).then(function (res) {
      var item = res && res.item;
      /* 以伺服器回傳為準就地更新本地那一筆。
         不重抓整份清單：那會讓整張表閃一下，
         而且使用者的捲動位置會跑掉。 */
      for (var i = 0; i < state.items.length; i += 1) {
        if (state.items[i].symbol === symbol) {
          state.items[i].groupId = (item && 'groupId' in item) ? item.groupId : (gid || null);
          break;
        }
      }
      if (res && Array.isArray(res.groups)) state.groups = res.groups;
      render();
      renderGroups();
      return { ok: true };
    }).catch(function (err) {
      showError((err && err.message) || '移動失敗', (err && err.hint) || null);
      /* 失敗要把下拉選回原值，否則畫面會停在一個沒有存進去的選擇上，
         使用者下次重載才發現「怎麼又變回去了」。 */
      render();
      return { ok: false, error: err };
    }).then(function (out) {
      state.busy['move:' + symbol] = false;
      return out;
    });
  }

  /* ==================== 加入（供推介頁呼叫） ==================== */
  /**
   * @param {object} rec 推介記錄（需 symbol；會一併帶 name/market/currency）
   * @returns {Promise<{ok:boolean, added:boolean}>}
   */
  function add(rec) {
    if (!rec || !rec.symbol) return Promise.resolve({ ok: false, added: false });
    var sym = String(rec.symbol).toUpperCase();
    // 與送出的內容用同一個推導：否則本地先補的那筆會顯示「手動加入」，
    // 重新載入後才變成推介 id——使用者會以為紀錄被改過。
    var fromPick = rec.id || (sym + '@' + (rec.pickDate || ''));

    return SA.api('/api/watchlist', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        symbol: sym,
        name: rec.name || null,
        market: rec.market || null,
        currency: rec.currency || null,
        fromPick: fromPick,
      }),
    }).then(function (res) {
      // 伺服器回什麼就以什麼為準：重複加入會回 added:false，
      // 那也是成功（清單裡已經有它了），按鈕應該顯示「已加入」。
      if (!state.set[sym]) {
        state.set[sym] = true;
        state.items.push({
          symbol: sym,
          name: rec.name || null,
          fromPick: (res && res.item && res.item.fromPick) || fromPick,
          addedAt: new Date().toISOString(),
          // 伺服器可能因為 body.groupId 而放進某一組；沒有就是未分組
          groupId: (res && res.item && res.item.groupId) || null,
        });
        if (state.loaded) render();
      }
      announce('add', sym);
      return { ok: true, added: !!(res && res.added) };
    });
  }

  function has(symbol) {
    return !!state.set[String(symbol || '').toUpperCase()];
  }

  /* ==================== 手動直接加入 ==================== */
  function setAddMsg(msgEl, text, kind) {
    if (!msgEl) return;
    if (!text) {
      msgEl.hidden = true;
      msgEl.textContent = '';
      msgEl.className = msgEl.className.replace(/\bis-(?:ok|err)\b/g, '').trim();
      return;
    }
    msgEl.hidden = false;
    msgEl.textContent = text;
    msgEl.classList.toggle('is-err', kind === 'err');
    msgEl.classList.toggle('is-ok', kind !== 'err');
  }

  function addManual(symbolRaw, formOpts) {
    var sym = String(symbolRaw || '').trim().toUpperCase();
    var msgEl = formOpts && formOpts.msgEl;
    var inputEl = formOpts && formOpts.inputEl;
    var btnEl = formOpts && formOpts.btnEl;

    if (!sym) {
      setAddMsg(msgEl, '請輸入美股或港股代碼（如 AAPL、0700.HK）', 'err');
      if (inputEl && inputEl.focus) inputEl.focus();
      return Promise.resolve({ ok: false });
    }
    if (state.busy['add:' + sym]) {
      return Promise.resolve({ ok: false, duplicate: true });
    }
    if (state.set[sym]) {
      setAddMsg(msgEl, sym + ' 已在觀察清單中', 'ok');
      if (inputEl) inputEl.value = '';
      return Promise.resolve({ ok: true, added: false });
    }

    state.busy['add:' + sym] = true;
    if (btnEl) btnEl.disabled = true;
    setAddMsg(msgEl, '加入中…', 'ok');

    return SA.api('/api/watchlist', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ symbol: sym, fromPick: null }),
    }).then(function (res) {
      var item = res && res.item;
      var savedSym = (item && item.symbol) ? String(item.symbol).toUpperCase() : sym;
      if (!state.set[savedSym]) {
        state.set[savedSym] = true;
        state.items.push(item || {
          symbol: savedSym,
          name: null,
          fromPick: null,
          addedAt: new Date().toISOString(),
        });
        if (state.loaded || $('wtBody')) render();
      }
      announce('add', savedSym);
      if (inputEl) inputEl.value = '';
      if (res && res.added === false) {
        setAddMsg(msgEl, savedSym + ' 已在觀察清單中', 'ok');
      } else {
        setAddMsg(msgEl, '已加入 ' + savedSym, 'ok');
      }
      return { ok: true, added: !(res && res.added === false), symbol: savedSym };
    }).catch(function (err) {
      setAddMsg(msgEl, (err && err.message) || '加入失敗，請確認代碼', 'err');
      return { ok: false, error: err };
    }).then(function (out) {
      state.busy['add:' + sym] = false;
      if (btnEl) btnEl.disabled = false;
      return out;
    });
  }

  function bindAddForm(formId, inputId, btnId, msgId) {
    var form = $(formId);
    var input = $(inputId);
    if (!form || !input || (form.dataset && form.dataset.bound === '1')) return;
    if (form.dataset) form.dataset.bound = '1';

    var btn = $(btnId);
    var msg = $(msgId);
    var submitting = false;

    form.addEventListener('submit', function (e) {
      e.preventDefault();
      if (submitting) return;
      submitting = true;
      addManual(input.value, { inputEl: input, btnEl: btn, msgEl: msg })
        .then(function () { submitting = false; }, function () { submitting = false; });
    });
  }

  function bindQuickAddForms() {
    bindAddForm('wtAddForm', 'wtAddInput', 'wtAddBtn', 'wtAddMsg');
    bindAddForm('railWtAddForm', 'railWtAddInput', 'railWtAddBtn', 'railWtAddMsg');
  }

  /* ==================== 事件 ==================== */
  function bindEvents() {
    var body = $('wtBody');
    if (body && !body.dataset.bound) {
      body.dataset.bound = '1';
      body.addEventListener('click', function (e) {
        var btn = e.target.closest ? e.target.closest('[data-act="remove"]') : null;
        if (!btn) return;
        e.preventDefault();
        remove(btn.getAttribute('data-symbol'), btn);
      });
      /* 組別下拉：change 而不是 click。
         select 的 click 在選單展開時就觸發，那時值還沒變；
         用 change 才拿得到使用者真正選的那一項。 */
      body.addEventListener('change', function (e) {
        var sel = e.target.closest ? e.target.closest('[data-act="group"]') : null;
        if (!sel) return;
        moveToGroup(sel.getAttribute('data-symbol'), sel.value, sel);
      });
    }

    /* 新增組別 */
    var gform = $('wtGroupForm');
    if (gform && !gform.dataset.bound) {
      gform.dataset.bound = '1';
      gform.addEventListener('submit', function (e) {
        e.preventDefault();
        createGroup($('wtGroupInput') ? $('wtGroupInput').value : '');
      });
    }

    /* 組別列的改名／刪除／儲存／取消（事件委派，重繪後不必重新綁定） */
    var glist = $('wtGroupList');
    if (glist && !glist.dataset.bound) {
      glist.dataset.bound = '1';
      glist.addEventListener('click', function (e) {
        var btn = e.target.closest ? e.target.closest('[data-act]') : null;
        if (!btn) return;
        var act = btn.getAttribute('data-act');
        var gid = btn.getAttribute('data-gid');
        if (act === 'group-rename') {
          state.editingGroup = gid;
          setGroupMsg('');
          renderGroups();
        } else if (act === 'group-cancel') {
          state.editingGroup = null;
          setGroupMsg('');
          renderGroups();
        } else if (act === 'group-save') {
          var inp = glist.querySelector('[data-act="group-edit-input"]');
          if (inp) saveGroupRename(gid, inp.value);
        } else if (act === 'group-del') {
          deleteGroup(gid);
        }
      });
      /* 改名輸入框：Enter 存檔、Esc 取消。
         沒有這兩個鍵，使用者很自然會按 Enter，然後發現什麼都沒發生。 */
      glist.addEventListener('keydown', function (e) {
        var inp = e.target.closest ? e.target.closest('[data-act="group-edit-input"]') : null;
        if (!inp) return;
        if (e.key === 'Enter') {
          e.preventDefault();
          saveGroupRename(inp.getAttribute('data-gid'), inp.value);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          state.editingGroup = null;
          renderGroups();
        }
      });
    }

    /* 確認對話框：兩顆按鈕 + Esc 取消 */
    var okBtn = $('wtConfirmOk');
    var cancelBtn = $('wtConfirmCancel');
    if (okBtn && !okBtn.dataset.bound) {
      okBtn.dataset.bound = '1';
      okBtn.addEventListener('click', function () { closeConfirm(true); });
    }
    if (cancelBtn && !cancelBtn.dataset.bound) {
      cancelBtn.dataset.bound = '1';
      cancelBtn.addEventListener('click', function () { closeConfirm(false); });
    }
    /* 點遮罩空白處＝取消。這是對話框的通用期待；
       不做會讓使用者覺得「卡住了，只能按按鈕」。 */
    var box = $('wtConfirm');
    if (box && !box.dataset.bound) {
      box.dataset.bound = '1';
      box.addEventListener('click', function (e) {
        if (e.target === box) closeConfirm(false);
      });
    }

    bindQuickAddForms();
  }

  /* Esc 關閉確認框。掛在 document 上（只掛一次），
     因為對話框可能在任何時候是開著的。 */
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape') return;
    var box = $('wtConfirm');
    if (box && !box.hidden) { e.preventDefault(); closeConfirm(false); }
  });

  function init() {
    bindEvents();
    // 每次都重讀：清單可能在別的裝置／分頁被改過，
    // 用本地鏡像會讓使用者看到已經刪掉的股票。
    load(state.loaded);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bindQuickAddForms);
  } else {
    bindQuickAddForms();
  }

  SA.onRoute({
    onWatch: function () {
      init();
      SA.setStatus('觀察清單', 'ok');
    },
  });

  /* 對外：讓 tracker.js 能加入觀察，並查詢某檔是否已在清單 */
  SA.watchlist = {
    add: add,
    addManual: addManual,
    has: has,
    reload: function () { return load(true); },
    /* ⚠ 這個回傳形狀是四個模組的契約，不可改：
       pulse.js（左欄常駐）、cockpit.js（工作台卡片）、
       home.js（首頁清單）、tracker.js（加入狀態）都直接讀
       items() 並假設每筆有 symbol / name / fromPick / addedAt。
       分組只**新增** groupId 欄位，不動任何既有欄位。 */
    items: function () { return state.items.slice(); },
    // 組別相關（只有本頁用到，對外開放是為了讓日後模組能重用）
    groups: function () { return state.groups.slice(); },
    createGroup: createGroup,
    renameGroup: saveGroupRename,
    deleteGroup: deleteGroup,
    moveToGroup: moveToGroup,
    confirm: askConfirm,
  };
})();
