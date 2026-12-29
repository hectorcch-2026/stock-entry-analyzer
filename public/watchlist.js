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
    // 組合摘要與即時報價（按「刷新報價／檢查到價提醒」後填入）
    portfolio: null,
    quotes: {},
    triggeredMap: {},
    editingMetaSymbol: null,
    activeGroupFilter: '__all__',
    compareSet: {},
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
        state.portfolio = res.portfolio || null;
        state.loaded = true;
        rebuildSet();
        renderGroupPills();
        renderPortfolioBar();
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

  function fmtNum(v, d) {
    if (v == null || !isFinite(v)) return '—';
    return SA.fmt ? SA.fmt(v, d) : Number(v).toFixed(d == null ? 2 : d);
  }

  function renderGroupPills() {
    var box = $('wtGroupPills');
    if (!box) return;
    if (!state.groups.length) {
      box.innerHTML = '';
      box.hidden = true;
      state.activeGroupFilter = '__all__';
      return;
    }
    box.hidden = false;
    var cur = state.activeGroupFilter || '__all__';
    var pills = ['<button type="button" class="wt-pill' + (cur === '__all__' ? ' is-active' : '') + '" data-gfilter="__all__">全部 (' + state.items.length + ')</button>'];
    state.groups.forEach(function (g) {
      var n = state.items.filter(function (it) { return it.groupId === g.id; }).length;
      pills.push('<button type="button" class="wt-pill' + (cur === g.id ? ' is-active' : '') + '" data-gfilter="' + esc(g.id) + '">' + esc(g.name) + ' (' + n + ')</button>');
    });
    var looseN = state.items.filter(function (it) { return !it.groupId; }).length;
    if (looseN) {
      pills.push('<button type="button" class="wt-pill' + (cur === '__none__' ? ' is-active' : '') + '" data-gfilter="__none__">未分組 (' + looseN + ')</button>');
    }
    box.innerHTML = pills.join('');
  }

  function updateCompareBtn() {
    var btn = $('wtCompareBtn');
    if (!btn) return;
    var syms = Object.keys(state.compareSet).filter(function (k) { return state.compareSet[k]; });
    btn.textContent = '⚖️ 對比已選 (' + syms.length + ')';
    btn.disabled = syms.length < 2 || syms.length > 4;
  }

  function renderPortfolioBar() {
    var el = $('wtPortfolioSummary');
    if (!el) return;
    var holdN = 0;
    var costSum = 0;
    var mktSum = 0;
    var pricedHold = 0;
    var alertN = 0;

    state.items.forEach(function (it) {
      if (it.position && it.position.shares > 0) {
        holdN++;
        if (it.position.avgCost > 0) costSum += it.position.shares * it.position.avgCost;
        var q = state.quotes[it.symbol];
        if (q && isFinite(q.price)) {
          mktSum += it.position.shares * q.price;
          pricedHold++;
        }
      }
      if (it.alert && it.alert.enabled !== false) alertN++;
    });

    if (!holdN && !alertN) {
      el.textContent = '尚未設定個人持倉與到價提醒（點各列「持倉/提醒」建立）';
      return;
    }
    var parts = [];
    if (holdN) {
      var s = '持倉 ' + holdN + ' 檔';
      if (costSum > 0) s += ' · 總成本 ' + fmtNum(costSum, 0);
      if (pricedHold > 0 && costSum > 0) {
        var pnl = mktSum - costSum;
        var pnlPct = (pnl / costSum) * 100;
        s += ' · 浮盈 ' + (pnl >= 0 ? '+' : '') + fmtNum(pnl, 0)
          + '（' + (pnlPct >= 0 ? '+' : '') + fmtNum(pnlPct, 1) + '%）';
      }
      parts.push(s);
    }
    if (alertN) parts.push('啟用到價提醒 ' + alertN + ' 檔');
    el.textContent = parts.join('　｜　');
  }

  function metaTagsHtml(it) {
    var tags = [];
    var pos = it.position;
    var q = state.quotes[it.symbol];
    if (pos && pos.shares > 0) {
      var pText = '持倉 ' + fmtNum(pos.shares, pos.shares % 1 === 0 ? 0 : 2) + ' 股'
        + (pos.avgCost > 0 ? (' @ ' + fmtNum(pos.avgCost, 2)) : '');
      if (q && isFinite(q.price) && pos.avgCost > 0) {
        var pct = ((q.price - pos.avgCost) / pos.avgCost) * 100;
        pText += '（現 ' + fmtNum(q.price, 2) + ' / '
          + (pct >= 0 ? '+' : '') + fmtNum(pct, 1) + '%）';
        tags.push('<span class="wt-tag ' + (pct >= 0 ? 'is-pos' : 'is-neg') + '">' + esc(pText) + '</span>');
      } else {
        tags.push('<span class="wt-tag is-pos">' + esc(pText) + '</span>');
      }
    }
    var al = it.alert;
    if (al) {
      var aBits = [];
      if (al.buyBelow != null) aBits.push('低吸≤' + fmtNum(al.buyBelow, 2));
      if (al.stopBelow != null) aBits.push('停損≤' + fmtNum(al.stopBelow, 2));
      if (al.takeAbove != null) aBits.push('停利≥' + fmtNum(al.takeAbove, 2));
      if (aBits.length) {
        var fired = !!state.triggeredMap[it.symbol];
        var cls = fired ? 'is-fired' : (al.enabled === false ? 'is-mute' : 'is-alert');
        tags.push('<span class="wt-tag ' + cls + '">'
          + (fired ? '🔔 已觸發：' : (al.enabled === false ? '🔕 暫停：' : '🔔 '))
          + esc(aBits.join(' · ')) + '</span>');
      }
    }
    if (it.note) {
      tags.push('<span class="wt-tag is-note" title="' + esc(it.note) + '">📝 ' + esc(it.note) + '</span>');
    }
    return tags.length ? '<div class="wt-meta-tags">' + tags.join('') + '</div>' : '';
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

    var checked = state.compareSet[it.symbol] ? ' checked' : '';
    return '<tr class="tr-row" data-symbol="' + esc(it.symbol) + '">'
      + '<td class="tr-sym">'
      + '<input type="checkbox" class="wt-cmp-chk" data-act="cmp" data-symbol="' + esc(it.symbol) + '" aria-label="勾選對比 ' + esc(it.symbol) + '"' + checked + '> '
      + '<a class="tr-sym-code wt-link" href="#/detail/' + encodeURIComponent(it.symbol) + '">'
      + esc(it.symbol) + '</a>'
      + '<span class="tr-sym-name">' + esc(it.name || '') + '</span>'
      + metaTagsHtml(it)
      + '</td>'
      + '<td class="tr-group">' + groupCell + '</td>'
      + '<td class="tr-date">' + esc(added) + '</td>'
      + '<td class="tr-src">' + src + '</td>'
      + '<td class="tr-ops">'
      + '<a class="tr-op tr-op-detail" href="#/detail/' + encodeURIComponent(it.symbol) + '">個股分析</a>'
      + '<button type="button" class="tr-op" data-act="edit-meta" data-symbol="'
      + esc(it.symbol) + '">持倉/提醒</button>'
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
    var filteredItems = state.items.filter(function (it) {
      if (state.activeGroupFilter === '__all__') return true;
      if (state.activeGroupFilter === '__none__') return !it.groupId;
      return it.groupId === state.activeGroupFilter;
    });

    if (state.groups.length && state.activeGroupFilter === '__all__') {
      state.groups.forEach(function (g) {
        var rows = filteredItems.filter(function (it) { return it.groupId === g.id; });
        html.push('<tr class="wt-sec-row"><td colspan="5">' + esc(g.name)
          + '<span class="wt-sec-n">' + rows.length + ' 檔</span></td></tr>');
        if (!rows.length) {
          html.push('<tr class="wt-sec-empty"><td colspan="5" class="wt-src-manual">'
            + '這一組還沒有股票</td></tr>');
        } else {
          rows.forEach(function (it) { html.push(rowHtml(it)); });
        }
      });
      var loose = filteredItems.filter(function (it) { return !it.groupId; });
      if (loose.length) {
        html.push('<tr class="wt-sec-row"><td colspan="5">未分組'
          + '<span class="wt-sec-n">' + loose.length + ' 檔</span></td></tr>');
        loose.forEach(function (it) { html.push(rowHtml(it)); });
      }
    } else {
      filteredItems.forEach(function (it) { html.push(rowHtml(it)); });
    }

    body.innerHTML = html.join('');
    updateCompareBtn();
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

  /* ==================== 持倉與到價提醒對話框 ==================== */
  function openMetaModal(sym) {
    var modal = $('wtMetaModal');
    if (!modal) return;
    var it = null;
    for (var i = 0; i < state.items.length; i++) {
      if (state.items[i].symbol === sym) { it = state.items[i]; break; }
    }
    if (!it) return;
    state.editingMetaSymbol = sym;
    var title = $('wtMetaTitle');
    if (title) title.textContent = sym + (it.name ? ' · ' + it.name : '') + ' — 持倉與到價提醒';
    var pos = it.position || {};
    var al = it.alert || {};
    $('wtMetaShares').value = pos.shares != null ? String(pos.shares) : '';
    $('wtMetaAvgCost').value = pos.avgCost != null ? String(pos.avgCost) : '';
    $('wtMetaStop').value = pos.stopLoss != null ? String(pos.stopLoss) : '';
    $('wtMetaTarget').value = pos.targetPrice != null ? String(pos.targetPrice) : '';
    $('wtMetaBuyBelow').value = al.buyBelow != null ? String(al.buyBelow) : '';
    $('wtMetaStopBelow').value = al.stopBelow != null ? String(al.stopBelow) : '';
    $('wtMetaTakeAbove').value = al.takeAbove != null ? String(al.takeAbove) : '';
    $('wtMetaEnabled').checked = al.enabled !== false;
    $('wtMetaNote').value = it.note || '';
    modal.hidden = false;
    $('wtMetaShares').focus();
  }

  function closeMetaModal() {
    var modal = $('wtMetaModal');
    if (modal) modal.hidden = true;
    state.editingMetaSymbol = null;
  }

  function parseOptPos(id) {
    var el = $(id);
    if (!el) return null;
    var v = String(el.value || '').trim();
    if (!v) return null;
    var n = Number(v);
    return isFinite(n) && n > 0 ? n : null;
  }

  function saveMetaModal(clearAll) {
    var sym = state.editingMetaSymbol;
    if (!sym) return;
    var payload;
    if (clearAll) {
      payload = { position: null, alert: null, note: null };
    } else {
      var pos = {
        shares: parseOptPos('wtMetaShares'),
        avgCost: parseOptPos('wtMetaAvgCost'),
        stopLoss: parseOptPos('wtMetaStop'),
        targetPrice: parseOptPos('wtMetaTarget'),
      };
      var hasPos = pos.shares != null || pos.avgCost != null || pos.stopLoss != null || pos.targetPrice != null;
      var al = {
        buyBelow: parseOptPos('wtMetaBuyBelow'),
        stopBelow: parseOptPos('wtMetaStopBelow'),
        takeAbove: parseOptPos('wtMetaTakeAbove'),
        enabled: !!($('wtMetaEnabled') && $('wtMetaEnabled').checked),
      };
      var hasAl = al.buyBelow != null || al.stopBelow != null || al.takeAbove != null;
      var noteStr = ($('wtMetaNote') && $('wtMetaNote').value || '').trim();
      payload = {
        position: hasPos ? pos : null,
        alert: hasAl ? al : null,
        note: noteStr || null,
      };
    }

    SA.api('/api/watchlist?symbol=' + encodeURIComponent(sym), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).then(function (res) {
      if (res && res.item) {
        for (var i = 0; i < state.items.length; i++) {
          if (state.items[i].symbol === sym) { state.items[i] = res.item; break; }
        }
      }
      if (res && res.portfolio) state.portfolio = res.portfolio;
      closeMetaModal();
      renderPortfolioBar();
      render();
      setAlertMsg(sym + ' 持倉與提醒已更新', 'ok');
    }).catch(function (err) {
      setAlertMsg((err && err.message) || '儲存失敗', 'err');
    });
  }

  function setAlertMsg(text, kind) {
    var el = $('wtAlertMsg');
    if (!el) return;
    if (!text) { el.hidden = true; el.textContent = ''; return; }
    el.hidden = false;
    el.textContent = text;
    el.classList.toggle('is-err', kind === 'err');
    el.classList.toggle('is-ok', kind !== 'err');
  }

  function checkAlerts() {
    var btn = $('wtCheckAlertsBtn');
    if (btn) btn.disabled = true;
    setAlertMsg('正在抓取最新報價並檢查到價提醒…', 'ok');
    SA.api('/api/watchlist/check-alerts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ notify: true, force: true }),
    }).then(function (res) {
      state.quotes = (res && res.quotes) || {};
      state.triggeredMap = {};
      var list = (res && res.triggered) || [];
      for (var i = 0; i < list.length; i++) {
        state.triggeredMap[list[i].symbol] = list[i];
      }
      renderPortfolioBar();
      render();
      var summary = (res && res.note) || '檢查完成';
      if (list.length) {
        var detail = list.map(function (x) {
          return x.symbol + ' ' + x.label + '（現價 ' + fmtNum(x.price, 2) + '）';
        }).join('；');
        summary += '：' + detail;
      }
      setAlertMsg(summary, list.length ? 'err' : 'ok');
    }).catch(function (err) {
      setAlertMsg((err && err.message) || '報價檢查失敗', 'err');
    }).then(function () {
      if (btn) btn.disabled = false;
    });
  }

  /* ==================== 匯出 / 匯入 / 多股對比 ==================== */
  function downloadFile(filename, content, mime) {
    var blob = new Blob([content], { type: mime });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  function exportCsv() {
    var header = ['Symbol', 'Name', 'Shares', 'AvgCost', 'StopLoss', 'TargetPrice', 'BuyBelow', 'StopBelow', 'TakeAbove', 'Note', 'AddedAt'];
    var lines = [header.join(',')];
    function csvCell(v) {
      var s = v == null ? '' : String(v);
      return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    }
    state.items.forEach(function (it) {
      var p = it.position || {};
      var a = it.alert || {};
      lines.push([
        it.symbol, it.name || '', p.shares, p.avgCost, p.stopLoss, p.targetPrice,
        a.buyBelow, a.stopBelow, a.takeAbove, it.note || '', it.addedAt || ''
      ].map(csvCell).join(','));
    });
    downloadFile('watchlist-' + new Date().toISOString().slice(0, 10) + '.csv', '\uFEFF' + lines.join('\r\n'), 'text/csv;charset=utf-8');
    setAlertMsg('已匯出 CSV（' + state.items.length + ' 檔）', 'ok');
  }

  function exportJson() {
    var payload = {
      exportedAt: new Date().toISOString(),
      groups: state.groups,
      items: state.items,
    };
    downloadFile('watchlist-backup-' + new Date().toISOString().slice(0, 10) + '.json', JSON.stringify(payload, null, 2), 'application/json');
    setAlertMsg('已下載 JSON 備份（' + state.items.length + ' 檔）', 'ok');
  }

  function importJsonFile(file) {
    if (!file) return;
    var reader = new FileReader();
    reader.onload = function () {
      try {
        var parsed = JSON.parse(String(reader.result || '{}'));
        SA.api('/api/watchlist/import', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(parsed),
        }).then(function (res) {
          setAlertMsg('匯入完成：新增 ' + (res.added || 0) + ' 檔、更新 ' + (res.updated || 0) + ' 檔', 'ok');
          load(true);
        }).catch(function (err) {
          setAlertMsg((err && err.message) || '匯入失敗', 'err');
        });
      } catch (e) {
        setAlertMsg('備份檔格式錯誤，請選擇合法 JSON', 'err');
      }
    };
    reader.readAsText(file);
  }

  function openCompareModal() {
    var syms = Object.keys(state.compareSet).filter(function (k) { return state.compareSet[k]; }).slice(0, 4);
    if (syms.length < 2) return;
    var modal = $('wtCompareModal');
    var body = $('wtCompareBody');
    if (!modal || !body) return;
    body.innerHTML = '<p class="wt-src-manual">正在載入 ' + esc(syms.join(' / ')) + ' 的分析與財報數據…</p>';
    modal.hidden = false;

    Promise.all(syms.map(function (s) {
      return Promise.all([
        SA.api('/api/analyze?symbol=' + encodeURIComponent(s)).catch(function () { return null; }),
        SA.api('/api/macro/' + encodeURIComponent(s)).catch(function () { return null; }),
      ]).then(function (pair) { return { symbol: s, an: pair[0], mac: pair[1] }; });
    })).then(function (rows) {
      var cols = rows.map(function (r) {
        var an = r.an || {};
        var m = an.meta || {};
        var ap = an.actionPlan || {};
        var lv = ap.levels || {};
        var ea = an.earnings || {};
        var fm = (r.mac && r.mac.fundamentals && r.mac.fundamentals.metrics) || {};
        return {
          sym: r.symbol,
          price: m.price != null ? fmtNum(m.price, 2) : '—',
          chg: m.changePercent != null ? ((m.changePercent >= 0 ? '+' : '') + fmtNum(m.changePercent, 2) + '%') : '—',
          action: ap.actionShort || '—',
          score: typeof an.score === 'number' ? fmtNum(an.score, 0) : '—',
          zone: lv.entryLower != null && lv.entryUpper != null ? (fmtNum(lv.entryLower, 1) + '–' + fmtNum(lv.entryUpper, 1)) : '—',
          rr: lv.riskRewardAtPrice != null ? fmtNum(lv.riskRewardAtPrice, 2) + ':1' : (lv.riskReward != null ? fmtNum(lv.riskReward, 2) + ':1' : '—'),
          earn: ea.available && ea.nextDate ? (ea.nextDate + (ea.tradingDaysUntil != null ? ' (' + ea.tradingDaysUntil + 'd)' : '')) : '—',
          fcf: fm.fcfMargin != null ? fmtNum(fm.fcfMargin, 1) + '%' : '—',
          roe: fm.roe != null ? fmtNum(fm.roe, 1) + '%' : '—',
          netDebt: fm.netDebt != null ? ((fm.netDebt <= 0 ? '淨現金 ' : '淨負債 ') + (Math.abs(fm.netDebt) / 1e9).toFixed(1) + 'B') : '—',
        };
      });
      var metrics = [
        ['現價', 'price'], ['漲跌', 'chg'], ['行動建議', 'action'], ['技術評分', 'score'],
        ['建議買區', 'zone'], ['盈虧比', 'rr'], ['下次財報', 'earn'],
        ['FCF 利潤率', 'fcf'], ['ROE', 'roe'], ['現金/負債', 'netDebt'],
      ];
      var ths = '<th>指標</th>' + cols.map(function (c) {
        return '<th><a class="wt-link" href="#/detail/' + encodeURIComponent(c.sym) + '">' + esc(c.sym) + '</a></th>';
      }).join('');
      var trs = metrics.map(function (pair) {
        return '<tr><td><b>' + esc(pair[0]) + '</b></td>' + cols.map(function (c) {
          return '<td>' + esc(c[pair[1]]) + '</td>';
        }).join('') + '</tr>';
      }).join('');
      body.innerHTML = '<div class="table-wrap"><table class="tr-table wt-compare-table"><thead><tr>' + ths + '</tr></thead><tbody>' + trs + '</tbody></table></div>';
    });
  }

  function closeCompareModal() {
    var modal = $('wtCompareModal');
    if (modal) modal.hidden = true;
  }

  /* ==================== 事件 ==================== */
  function bindEvents() {
    var body = $('wtBody');
    if (body && !body.dataset.bound) {
      body.dataset.bound = '1';
      body.addEventListener('click', function (e) {
        var editBtn = e.target.closest ? e.target.closest('[data-act="edit-meta"]') : null;
        if (editBtn) {
          e.preventDefault();
          openMetaModal(editBtn.getAttribute('data-symbol'));
          return;
        }
        var btn = e.target.closest ? e.target.closest('[data-act="remove"]') : null;
        if (!btn) return;
        e.preventDefault();
        remove(btn.getAttribute('data-symbol'), btn);
      });
      /* 組別下拉：change 而不是 click。
         select 的 click 在選單展開時就觸發，那時值還沒變；
         用 change 才拿得到使用者真正選的那一項。 */
      body.addEventListener('change', function (e) {
        var cmp = e.target.closest ? e.target.closest('[data-act="cmp"]') : null;
        if (cmp) {
          state.compareSet[cmp.getAttribute('data-symbol')] = !!cmp.checked;
          updateCompareBtn();
          return;
        }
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

    var checkBtn = $('wtCheckAlertsBtn');
    if (checkBtn && !checkBtn.dataset.bound) {
      checkBtn.dataset.bound = '1';
      checkBtn.addEventListener('click', checkAlerts);
    }

    var pills = $('wtGroupPills');
    if (pills && !pills.dataset.bound) {
      pills.dataset.bound = '1';
      pills.addEventListener('click', function (e) {
        var btn = e.target.closest ? e.target.closest('[data-gfilter]') : null;
        if (!btn) return;
        state.activeGroupFilter = btn.getAttribute('data-gfilter') || '__all__';
        renderGroupPills();
        render();
      });
    }

    var cmpBtn = $('wtCompareBtn');
    if (cmpBtn && !cmpBtn.dataset.bound) {
      cmpBtn.dataset.bound = '1';
      cmpBtn.addEventListener('click', openCompareModal);
    }
    var cmpClose = $('wtCompareClose');
    if (cmpClose && !cmpClose.dataset.bound) {
      cmpClose.dataset.bound = '1';
      cmpClose.addEventListener('click', closeCompareModal);
    }
    var cmpModal = $('wtCompareModal');
    if (cmpModal && !cmpModal.dataset.bound) {
      cmpModal.dataset.bound = '1';
      cmpModal.addEventListener('click', function (e) {
        if (e.target === cmpModal) closeCompareModal();
      });
    }

    var csvBtn = $('wtExportCsvBtn');
    if (csvBtn && !csvBtn.dataset.bound) {
      csvBtn.dataset.bound = '1';
      csvBtn.addEventListener('click', exportCsv);
    }
    var jsonBtn = $('wtExportJsonBtn');
    if (jsonBtn && !jsonBtn.dataset.bound) {
      jsonBtn.dataset.bound = '1';
      jsonBtn.addEventListener('click', exportJson);
    }
    var impBtn = $('wtImportBtn');
    var impFile = $('wtImportFile');
    if (impBtn && impFile && !impBtn.dataset.bound) {
      impBtn.dataset.bound = '1';
      impBtn.addEventListener('click', function () { impFile.value = ''; impFile.click(); });
      impFile.addEventListener('change', function () {
        if (impFile.files && impFile.files[0]) importJsonFile(impFile.files[0]);
      });
    }

    var metaForm = $('wtMetaForm');
    if (metaForm && !metaForm.dataset.bound) {
      metaForm.dataset.bound = '1';
      metaForm.addEventListener('submit', function (e) {
        e.preventDefault();
        saveMetaModal(false);
      });
    }
    var metaCancel = $('wtMetaCancel');
    if (metaCancel && !metaCancel.dataset.bound) {
      metaCancel.dataset.bound = '1';
      metaCancel.addEventListener('click', closeMetaModal);
    }
    var metaClear = $('wtMetaClear');
    if (metaClear && !metaClear.dataset.bound) {
      metaClear.dataset.bound = '1';
      metaClear.addEventListener('click', function () { saveMetaModal(true); });
    }
    var metaModal = $('wtMetaModal');
    if (metaModal && !metaModal.dataset.bound) {
      metaModal.dataset.bound = '1';
      metaModal.addEventListener('click', function (e) {
        if (e.target === metaModal) closeMetaModal();
      });
    }

    bindQuickAddForms();
  }

  /* Esc 關閉確認框／持倉提醒框。掛在 document 上（只掛一次），
     因為對話框可能在任何時候是開著的。 */
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape') return;
    var metaModal = $('wtMetaModal');
    if (metaModal && !metaModal.hidden) { e.preventDefault(); closeMetaModal(); return; }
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
