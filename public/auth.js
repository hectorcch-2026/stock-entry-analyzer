/* ===================================================
   白名單制登入、個人化定制與管理員成員管理（public/auth.js）
   純 ES5（var / function），零外部依賴。
   =================================================== */
(function (global) {
  'use strict';

  var doc = global.document;
  var SA = global.SA || {};
  function $(id) { return doc.getElementById(id); }
  function esc(s) { return (SA.esc || function (x) { return String(x == null ? '' : x); })(s); }

  var state = {
    user: null,
    isLocal: false,
    via: 'none',
    adminUsers: [],
    editingUser: null
  };

  function apiJson(url, opts) {
    var o = opts || {};
    var fetchOpts = {
      method: o.method || 'GET',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' }
    };
    if (o.body !== undefined) fetchOpts.body = JSON.stringify(o.body);
    return global.fetch(url, fetchOpts).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok || data.ok === false) {
          var msg = (data && data.error && data.error.message) || ('HTTP ' + res.status);
          var err = new Error(msg);
          err.status = res.status;
          throw err;
        }
        return data;
      });
    });
  }

  /** 將登入使用者的個人化設定自動套用到全站介面 */
  function applyUserProfile(user) {
    if (!user) return;
    var p = user.profile || {};
    var mods = p.modules || {};

    // 1) 同步個人資金與單筆風險預算到倉位試算
    try {
      global.localStorage.setItem('sa_account_sizing', JSON.stringify({
        equity: Number(p.equity) || 100000,
        riskPct: Number(p.riskPct) || 1
      }));
    } catch (e) {}

    // 2) 套用介面模式（compact / pro）
    try {
      doc.documentElement.setAttribute('data-ui-mode', p.uiMode === 'pro' ? 'pro' : 'compact');
    } catch (e) {}

    // 3) 依管理員配置隱藏／顯示導覽模組
    var navMap = {
      screen: ['#/screen', 'screen'],
      macro: ['#/macro', 'macro'],
      rrg: ['#/rrg', 'rrg']
    };
    var links = doc.querySelectorAll('.nav-links a, .topbar-nav a, [data-route]');
    for (var i = 0; i < links.length; i++) {
      var el = links[i];
      var href = el.getAttribute('href') || '';
      var dr = el.getAttribute('data-route') || '';
      for (var k in navMap) {
        if (!navMap.hasOwnProperty(k)) continue;
        if (href === navMap[k][0] || dr === navMap[k][1]) {
          el.hidden = (mods[k] === false);
        }
      }
    }
    var railBtn = $('railToggle');
    var railLeft = $('railLeft');
    if (railBtn) railBtn.hidden = (mods.watchlist === false);
    if (railLeft && mods.watchlist === false) railLeft.hidden = true;

    // 4) 自動選中個人偏好的三池策略
    if (p.defaultPool) {
      var poolBtn = doc.querySelector('.tp-pool-btn[data-pool="' + p.defaultPool + '"]');
      if (poolBtn) poolBtn.click();
    }

    // 5) 更新頂欄使用者膠囊與管理員入口
    var pill = $('authUserBtn');
    var pillTxt = $('authUserLabel');
    var adminBtn = $('authAdminBtn');
    if (pill && pillTxt) {
      pillTxt.textContent = (user.displayName || user.username) + (user.role === 'admin' ? ' · 管理' : '');
      pill.hidden = false;
    }
    if (adminBtn) {
      adminBtn.hidden = (user.role !== 'admin');
    }
  }

  function showLoginOverlay(on) {
    var ov = $('authOverlay');
    if (!ov) return;
    ov.hidden = !on;
    var localBtn = $('authLocalAdminBtn');
    if (localBtn) localBtn.hidden = !state.isLocal;
    if (on) {
      var uIn = $('authUserInput');
      if (uIn) { try { uIn.focus(); } catch (e) {} }
    }
  }

  function setLoginErr(msg) {
    var el = $('authLoginErr');
    if (!el) return;
    el.textContent = msg || '';
    el.hidden = !msg;
  }

  function openModal(id) {
    var el = $(id);
    if (el) el.hidden = false;
  }
  function closeModal(id) {
    var el = $(id);
    if (el) el.hidden = true;
  }

  /* ==================== 個人設定彈窗 ==================== */
  function openProfileModal() {
    if (!state.user) return;
    var u = state.user;
    var p = u.profile || {};
    var setVal = function (id, v) { var el = $(id); if (el) el.value = v == null ? '' : String(v); };
    setVal('profDisplayName', u.displayName || u.username);
    setVal('profEquity', p.equity || 100000);
    setVal('profRiskPct', p.riskPct || 1);
    setVal('profDefaultPool', p.defaultPool || 'trend');
    setVal('profDefaultMarket', p.defaultMarket || 'us');
    setVal('profUiMode', p.uiMode || 'compact');
    setVal('profTgChatId', p.telegramChatId || '');
    setVal('profCurPass', '');
    setVal('profNewPass', '');
    var msg = $('profMsg');
    if (msg) { msg.textContent = ''; msg.hidden = true; }
    var head = $('profUserMeta');
    if (head) head.textContent = '帳號：' + u.username + '（' + (u.role === 'admin' ? '管理員' : '白名單成員') + '）';
    openModal('authProfileModal');
  }

  function saveOwnProfile() {
    var msg = $('profMsg');
    var body = {
      displayName: ($('profDisplayName') || {}).value,
      profile: {
        equity: Number(($('profEquity') || {}).value),
        riskPct: Number(($('profRiskPct') || {}).value),
        defaultPool: ($('profDefaultPool') || {}).value,
        defaultMarket: ($('profDefaultMarket') || {}).value,
        uiMode: ($('profUiMode') || {}).value,
        telegramChatId: ($('profTgChatId') || {}).value
      }
    };
    var curP = ($('profCurPass') || {}).value;
    var newP = ($('profNewPass') || {}).value;
    if (newP) {
      body.currentPassword = curP;
      body.newPassword = newP;
    }
    apiJson('/api/auth/profile', { method: 'PATCH', body: body }).then(function (d) {
      state.user = d.user;
      applyUserProfile(d.user);
      if (msg) { msg.textContent = '✓ 個人設定已儲存並立即套用'; msg.className = 'auth-msg is-ok'; msg.hidden = false; }
    }).catch(function (e) {
      if (msg) { msg.textContent = '⚠️ ' + e.message; msg.className = 'auth-msg is-err'; msg.hidden = false; }
    });
  }

  /* ==================== 管理員名單管理彈窗 ==================== */
  function loadAdminUsers() {
    apiJson('/api/admin/users').then(function (d) {
      state.adminUsers = d.users || [];
      renderAdminTable();
    }).catch(function (e) {
      var m = $('admMsg');
      if (m) { m.textContent = '⚠️ ' + e.message; m.className = 'auth-msg is-err'; m.hidden = false; }
    });
  }

  function fillAdminForm(u) {
    state.editingUser = u ? u.username : null;
    var p = (u && u.profile) || {};
    var mods = p.modules || {};
    var setVal = function (id, v) { var el = $(id); if (el) el.value = v == null ? '' : String(v); };
    var setChk = function (id, v) { var el = $(id); if (el) el.checked = (v !== false); };
    setVal('admUsername', u ? u.username : '');
    var uEl = $('admUsername');
    if (uEl) uEl.readOnly = !!u;
    setVal('admDisplayName', u ? (u.displayName || u.username) : '');
    setVal('admPassword', '');
    setVal('admRole', u ? u.role : 'member');
    setChk('admEnabled', u ? u.enabled : true);
    setVal('admEquity', p.equity || 100000);
    setVal('admRiskPct', p.riskPct || 1);
    setVal('admDefaultPool', p.defaultPool || 'trend');
    setVal('admUiMode', p.uiMode || 'compact');
    setChk('admModScreen', mods.screen);
    setChk('admModMacro', mods.macro);
    setChk('admModRrg', mods.rrg);
    setChk('admModWatch', mods.watchlist);
    var t = $('admFormTitle');
    if (t) t.textContent = u ? ('編輯成員：' + u.username + '（密碼留空代表不變更）') : '新增白名單成員';
  }

  function renderAdminTable() {
    var tbody = $('admUsersBody');
    if (!tbody) return;
    tbody.innerHTML = state.adminUsers.map(function (u) {
      var p = u.profile || {};
      var mods = p.modules || {};
      var modList = [];
      if (mods.screen !== false) modList.push('選股');
      if (mods.macro !== false) modList.push('宏觀');
      if (mods.rrg !== false) modList.push('輪動');
      if (mods.watchlist !== false) modList.push('自選');
      return '<tr>'
        + '<td><b>' + esc(u.username) + '</b><div class="tp-sub">' + esc(u.displayName || '') + '</div></td>'
        + '<td>' + (u.role === 'admin' ? '管理員' : '成員') + ' · ' + (u.enabled ? '啟用' : '停用') + '</td>'
        + '<td><div class="tp-sub">$' + esc(String(p.equity || 100000)) + ' / ' + esc(String(p.riskPct || 1)) + '% · ' + esc(p.uiMode || 'compact') + '</div>'
        + '<div class="tp-sub">模組：' + esc(modList.join('、') || '僅個股') + '</div></td>'
        + '<td><button type="button" class="btn btn-sm adm-edit-btn" data-u="' + esc(u.username) + '">編輯</button> '
        + (u.username !== 'admin' ? '<button type="button" class="btn btn-sm btn-ghost adm-del-btn" data-u="' + esc(u.username) + '">移除</button>' : '')
        + '</td></tr>';
    }).join('');

    var eBtns = tbody.querySelectorAll('.adm-edit-btn');
    for (var i = 0; i < eBtns.length; i++) {
      (function (b) {
        b.addEventListener('click', function () {
          var target = b.getAttribute('data-u');
          for (var j = 0; j < state.adminUsers.length; j++) {
            if (state.adminUsers[j].username === target) { fillAdminForm(state.adminUsers[j]); break; }
          }
        });
      })(eBtns[i]);
    }
    var dBtns = tbody.querySelectorAll('.adm-del-btn');
    for (var k = 0; k < dBtns.length; k++) {
      (function (b) {
        b.addEventListener('click', function () {
          var target = b.getAttribute('data-u');
          if (!global.confirm('確定要從白名單移除「' + target + '」？')) return;
          apiJson('/api/admin/users/' + encodeURIComponent(target), { method: 'DELETE' }).then(function (d) {
            state.adminUsers = d.users || [];
            renderAdminTable();
          }).catch(function (e) {
            var m = $('admMsg');
            if (m) { m.textContent = '⚠️ ' + e.message; m.className = 'auth-msg is-err'; m.hidden = false; }
          });
        });
      })(dBtns[k]);
    }
  }

  function saveAdminUser() {
    var msg = $('admMsg');
    var getChk = function (id) { var el = $(id); return el ? !!el.checked : true; };
    var body = {
      username: ($('admUsername') || {}).value,
      displayName: ($('admDisplayName') || {}).value,
      password: ($('admPassword') || {}).value,
      role: ($('admRole') || {}).value,
      enabled: getChk('admEnabled'),
      profile: {
        equity: Number(($('admEquity') || {}).value),
        riskPct: Number(($('admRiskPct') || {}).value),
        defaultPool: ($('admDefaultPool') || {}).value,
        uiMode: ($('admUiMode') || {}).value,
        modules: {
          detail: true,
          screen: getChk('admModScreen'),
          macro: getChk('admModMacro'),
          rrg: getChk('admModRrg'),
          watchlist: getChk('admModWatch')
        }
      }
    };
    apiJson('/api/admin/users', { method: 'POST', body: body }).then(function (d) {
      state.adminUsers = d.users || [];
      renderAdminTable();
      fillAdminForm(null);
      if (msg) { msg.textContent = '✓ 已更新白名單成員設定'; msg.className = 'auth-msg is-ok'; msg.hidden = false; }
    }).catch(function (e) {
      if (msg) { msg.textContent = '⚠️ ' + e.message; msg.className = 'auth-msg is-err'; msg.hidden = false; }
    });
  }

  /* ==================== 事件綁定與初始化 ==================== */
  function bindEvents() {
    var form = $('authLoginForm');
    if (form && !form.__bound) {
      form.__bound = true;
      form.addEventListener('submit', function (ev) {
        ev.preventDefault();
        setLoginErr('');
        var u = ($('authUserInput') || {}).value || '';
        var p = ($('authPassInput') || {}).value || '';
        var btn = $('authLoginSubmit');
        if (btn) btn.disabled = true;
        apiJson('/api/auth/login', { method: 'POST', body: { username: u, password: p } }).then(function (d) {
          if (btn) btn.disabled = false;
          state.user = d.user;
          showLoginOverlay(false);
          applyUserProfile(d.user);
          global.location.reload();
        }).catch(function (e) {
          if (btn) btn.disabled = false;
          setLoginErr(e.message || '登入失敗');
        });
      });
    }

    var localBtn = $('authLocalAdminBtn');
    if (localBtn && !localBtn.__bound) {
      localBtn.__bound = true;
      localBtn.addEventListener('click', function () {
        apiJson('/api/auth/local-admin', { method: 'POST' }).then(function () {
          global.location.reload();
        });
      });
    }

    var pill = $('authUserBtn');
    if (pill && !pill.__bound) {
      pill.__bound = true;
      pill.addEventListener('click', openProfileModal);
    }

    var adminBtn = $('authAdminBtn');
    if (adminBtn && !adminBtn.__bound) {
      adminBtn.__bound = true;
      adminBtn.addEventListener('click', function () {
        fillAdminForm(null);
        loadAdminUsers();
        openModal('authAdminModal');
      });
    }

    var closeBtns = doc.querySelectorAll('[data-close-auth-modal]');
    for (var i = 0; i < closeBtns.length; i++) {
      (function (b) {
        b.addEventListener('click', function () {
          closeModal(b.getAttribute('data-close-auth-modal'));
        });
      })(closeBtns[i]);
    }

    var saveProfBtn = $('profSaveBtn');
    if (saveProfBtn) saveProfBtn.addEventListener('click', saveOwnProfile);

    var logoutBtn = $('profLogoutBtn');
    if (logoutBtn) {
      logoutBtn.addEventListener('click', function () {
        apiJson('/api/auth/logout', { method: 'POST' }).then(function () {
          closeModal('authProfileModal');
          state.user = null;
          showLoginOverlay(true);
        });
      });
    }

    var admSaveBtn = $('admSaveBtn');
    if (admSaveBtn) admSaveBtn.addEventListener('click', saveAdminUser);
    var admResetBtn = $('admResetBtn');
    if (admResetBtn) admResetBtn.addEventListener('click', function () { fillAdminForm(null); });

    var tgTestBtn = $('profTgTestBtn');
    if (tgTestBtn) {
      tgTestBtn.addEventListener('click', function () {
        var msg = $('profMsg');
        var cid = ($('profTgChatId') || {}).value || '';
        tgTestBtn.disabled = true;
        apiJson('/api/auth/tg-test', { method: 'POST', body: { telegramChatId: cid } }).then(function () {
          tgTestBtn.disabled = false;
          if (msg) { msg.textContent = '✓ 已發送測試訊息到你的 Telegram，請記得按「儲存個人設定」保存 ID'; msg.className = 'auth-msg is-ok'; msg.hidden = false; }
        }).catch(function (e) {
          tgTestBtn.disabled = false;
          if (msg) { msg.textContent = '⚠️ ' + e.message; msg.className = 'auth-msg is-err'; msg.hidden = false; }
        });
      });
    }

    var tgDigestBtn = $('profTgDigestBtn');
    if (tgDigestBtn) {
      tgDigestBtn.addEventListener('click', function () {
        var msg = $('profMsg');
        tgDigestBtn.disabled = true;
        if (msg) { msg.textContent = '正在依你的策略池與風控參數掃描並推送至 Telegram…'; msg.className = 'auth-msg'; msg.hidden = false; }
        apiJson('/api/auth/tg-digest', { method: 'POST' }).then(function (d) {
          tgDigestBtn.disabled = false;
          if (msg) { msg.textContent = '✓ 已推送 ' + (d.count || 0) + ' 檔個人專屬精選至你的 Telegram'; msg.className = 'auth-msg is-ok'; msg.hidden = false; }
        }).catch(function (e) {
          tgDigestBtn.disabled = false;
          if (msg) { msg.textContent = '⚠️ ' + e.message; msg.className = 'auth-msg is-err'; msg.hidden = false; }
        });
      });
    }

    var admBcBtn = $('admBroadcastBtn');
    if (admBcBtn) {
      admBcBtn.addEventListener('click', function () {
        var m = $('admMsg');
        admBcBtn.disabled = true;
        if (m) { m.textContent = '正在按每位已綁定成員的策略池批次推送…'; m.className = 'auth-msg'; m.hidden = false; }
        apiJson('/api/admin/tg-broadcast-digests', { method: 'POST' }).then(function (d) {
          admBcBtn.disabled = false;
          if (m) { m.textContent = '✓ 分人推送完成：成功 ' + (d.sent || 0) + ' 人／失敗 ' + (d.failed || 0) + ' 人'; m.className = 'auth-msg is-ok'; m.hidden = false; }
        }).catch(function (e) {
          admBcBtn.disabled = false;
          if (m) { m.textContent = '⚠️ ' + e.message; m.className = 'auth-msg is-err'; m.hidden = false; }
        });
      });
    }
  }

  function boot() {
    bindEvents();
    apiJson('/api/auth/me').then(function (d) {
      state.isLocal = !!d.isLocal;
      state.via = d.via || 'none';
      if (d.authenticated && d.user) {
        state.user = d.user;
        showLoginOverlay(false);
        applyUserProfile(d.user);
      } else {
        showLoginOverlay(true);
      }
    }).catch(function () {
      // 離線或靜態測試環境不鎖死畫面
    });
  }

  global.SA_AUTH = { state: state, boot: boot, applyUserProfile: applyUserProfile };

  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', boot);
  else boot();
})(window);
