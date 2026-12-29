/* ==========================================================================
 * 正式網頁「📐 自由排版模式」外掛 v4（經 Playwright 實測驗證版）
 *
 * 修正重點：
 * 1) 徹底分離「浮動框線定位」與「工具列重建」，滑鼠移動絕不重繪按鈕，點擊 100% 靈敏。
 * 2) 零變形：開啟排版模式時 0px 跑版，完全與正式網頁一致。
 * 3) 支援全站所有真實模塊（含首頁敘事/新聞/擇要、宏觀卡片與圖表、AI 選股、看盤工作台、側欄）。
 * 4) 每個模塊皆支援：
 *    - 寬度（1–12 欄快捷鍵 / 寬- 寬+ / 右下角 ↘ 拖拉；側欄支援 px 寬度）
 *    - 高度（右下角 ↘ 拖拉，或點「自動高」還原）
 *    - 字體大小（A- / A+，70%–160% 即時縮放）
 *    - 順序（↑ / ↓）與顯示 / 隱藏
 * ========================================================================== */
(function () {
  'use strict';

  // 開發期自由排版工具：僅於網址帶 ?layout=1 時啟用，平時看盤不干擾畫面
  if (typeof location !== 'undefined' && !/[?&]layout=1(?:&|$)/.test(location.search || '')) {
    return;
  }

  const STORAGE_KEY = 'sa_live_layout_v4';
  const MOD_SELECTOR = [
    '#pulseBar',
    '#railLeft',
    '#searchCard',
    'section.hn-narrative',
    'section.hn-stories',
    'section.hn-caveats',
    '#daily-digest',
    '#homeMarketBody',
    '#homeWatchBody',
    '#homeKline',
    '#ckChartNotes',
    '#welcome',
    '#actionSummaryCard',
    '.quote-card',
    'section.card',
    'article.card',
    'section.adv-section'
  ].join(', ');

  let editMode = false;
  let drawerOpen = false;
  let selectedEl = null;
  let hoveredEl = null;
  let isResizing = false;
  let state = loadState(); // { globalFont: 100, routes: { [routeKey]: { order:[], mods:{} } } }

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.routes) return parsed;
      }
    } catch (e) {}
    return { globalFont: 100, routes: {} };
  }

  function saveState() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch (e) {}
  }

  function getRouteKey() {
    return (location.hash || '#/home').replace(/^#\/?/, '').split('?')[0] || 'home';
  }

  function ensureRoute(key) {
    if (!state.routes[key]) state.routes[key] = { order: [], mods: {} };
    return state.routes[key];
  }

  // ── 1. 樣式 ──
  function injectStyles() {
    const style = document.createElement('style');
    style.id = 'le-styles';
    style.textContent = `
      .le-toggle-btn {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        padding: 5px 10px;
        border-radius: 999px;
        border: 1px solid #93c5fd;
        background: #eff6ff;
        color: #1d4ed8;
        font-size: 12px;
        font-weight: 700;
        cursor: pointer;
        white-space: nowrap;
        transition: all .15s;
      }
      .le-toggle-btn:hover { background: #dbeafe; }
      .le-toggle-btn.is-on {
        background: #1d4ed8;
        color: #fff;
        border-color: #1d4ed8;
        box-shadow: 0 0 0 3px rgba(37,99,235,.22);
      }

      /* 只有當容器內有模塊調整欄寬時才套用 12 欄網格，非模塊子元素維持全寬 */
      .le-grid-active {
        display: grid !important;
        grid-template-columns: repeat(12, minmax(0, 1fr)) !important;
        gap: 12px !important;
        align-items: start !important;
      }
      .le-grid-active > * {
        grid-column: 1 / -1;
        min-width: 0;
      }
      .le-grid-active > [data-le-id] {
        grid-column: span var(--le-span, 12) / span var(--le-span, 12) !important;
        width: 100% !important;
        max-width: 100% !important;
        margin: 0 !important;
        box-sizing: border-box !important;
      }
      .le-hidden-mod { display: none !important; }

      body.le-editing [data-le-id] { cursor: pointer; }

      /* 浮動框線（純視覺，pointer-events: none） */
      .le-outline-hover {
        position: fixed;
        pointer-events: none;
        border: 2px dashed rgba(37, 99, 235, 0.72);
        background: rgba(37, 99, 235, 0.04);
        border-radius: 8px;
        z-index: 9990;
        display: none;
        box-sizing: border-box;
      }
      .le-outline-sel {
        position: fixed;
        pointer-events: none;
        border: 2px solid #2563eb;
        border-radius: 8px;
        z-index: 9992;
        display: none;
        box-sizing: border-box;
        box-shadow: 0 0 0 4px rgba(37, 99, 235, 0.16);
      }

      /* 浮動模塊控制條 */
      .le-float-toolbar {
        position: fixed;
        z-index: 9996;
        background: #0f172a;
        color: #fff;
        padding: 5px 8px;
        border-radius: 8px;
        display: none;
        align-items: center;
        gap: 4px;
        box-shadow: 0 8px 24px rgba(15,23,42,.38);
        font-size: 11.5px;
        font-weight: 600;
        flex-wrap: wrap;
        max-width: calc(100vw - 20px);
      }
      .le-ft-name {
        color: #93c5fd;
        margin-right: 4px;
        max-width: 150px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .le-ft-badge {
        background: rgba(255,255,255,.15);
        padding: 1px 6px;
        border-radius: 4px;
        font-size: 10.5px;
        color: #e2e8f0;
        margin-right: 4px;
      }
      .le-mbtn {
        border: none;
        background: rgba(255,255,255,.14);
        color: #fff;
        font-size: 11px;
        font-weight: 600;
        padding: 3px 7px;
        border-radius: 5px;
        cursor: pointer;
        white-space: nowrap;
      }
      .le-mbtn:hover { background: #3b82f6; }
      .le-mbtn.active { background: #2563eb; }
      .le-mbtn.danger:hover { background: #dc2626; }

      /* 浮動右下角縮放把手 */
      .le-float-resize {
        position: fixed;
        width: 26px;
        height: 26px;
        z-index: 9999;
        cursor: nwse-resize;
        display: none;
        background: #2563eb;
        color: #fff;
        border-radius: 6px;
        box-shadow: 0 2px 10px rgba(37,99,235,.5);
        align-items: center;
        justify-content: center;
        font-size: 13px;
        user-select: none;
      }
      .le-float-resize:hover { background: #1d4ed8; }

      /* 底部浮動主工具列 */
      .le-bar {
        position: fixed;
        bottom: 14px;
        left: 50%;
        transform: translateX(-50%);
        background: rgba(15, 23, 42, 0.95);
        color: #fff;
        padding: 8px 14px;
        border-radius: 12px;
        display: flex;
        align-items: center;
        gap: 8px;
        z-index: 9998;
        box-shadow: 0 12px 32px rgba(15,23,42,.38);
        backdrop-filter: blur(8px);
        font-size: 12.5px;
        flex-wrap: wrap;
        max-width: calc(100vw - 24px);
      }
      .le-bar[hidden] { display: none !important; }
      .le-bar-title { font-weight: 700; color: #93c5fd; }
      .le-bar-sep { width: 1px; height: 18px; background: rgba(255,255,255,.2); }
      .le-bar-btn {
        border: 1px solid rgba(255,255,255,.22);
        background: rgba(255,255,255,.1);
        color: #fff;
        font-size: 12px;
        font-weight: 600;
        padding: 5px 9px;
        border-radius: 7px;
        cursor: pointer;
        white-space: nowrap;
      }
      .le-bar-btn:hover { background: rgba(255,255,255,.22); }
      .le-bar-btn.primary { background: #2563eb; border-color: #3b82f6; }
      .le-bar-btn.primary:hover { background: #1d4ed8; }
      .le-bar-btn.danger { color: #fca5a5; border-color: rgba(252,165,165,.35); }

      /* 模塊管理抽屜 */
      .le-drawer {
        position: fixed;
        top: 64px;
        right: 12px;
        bottom: 74px;
        width: 295px;
        background: #fff;
        border: 1px solid #cbd5e1;
        border-radius: 12px;
        box-shadow: 0 16px 40px rgba(15,23,42,.22);
        z-index: 9997;
        display: flex;
        flex-direction: column;
        overflow: hidden;
        color: #0f172a;
      }
      .le-drawer[hidden] { display: none !important; }
      .le-drawer-head {
        padding: 12px 14px;
        background: #f8fafc;
        border-bottom: 1px solid #e2e8f0;
        display: flex;
        align-items: center;
        justify-content: space-between;
        font-weight: 700;
        font-size: 13.5px;
      }
      .le-drawer-body {
        flex: 1;
        overflow-y: auto;
        padding: 10px;
        display: flex;
        flex-direction: column;
        gap: 6px;
      }
      .le-ditem {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 7px 9px;
        border: 1px solid #e2e8f0;
        border-radius: 8px;
        font-size: 12px;
        cursor: pointer;
      }
      .le-ditem:hover { border-color: #93c5fd; background: #eff6ff; }
      .le-ditem.is-hidden { opacity: .55; background: #f8fafc; }

      /* 匯出 Modal */
      .le-modal-bg {
        position: fixed;
        inset: 0;
        background: rgba(15,23,42,.5);
        z-index: 10000;
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 16px;
      }
      .le-modal-bg[hidden] { display: none !important; }
      .le-modal {
        background: #fff;
        color: #0f172a;
        border-radius: 12px;
        width: 100%;
        max-width: 640px;
        padding: 16px 18px;
        box-shadow: 0 20px 50px rgba(15,23,42,.3);
        display: flex;
        flex-direction: column;
        gap: 10px;
      }
      .le-modal textarea {
        width: 100%;
        height: 300px;
        font-family: ui-monospace, Consolas, monospace;
        font-size: 12px;
        padding: 10px;
        border: 1px solid #cbd5e1;
        border-radius: 8px;
        background: #f8fafc;
      }
      .le-modal-foot { display: flex; justify-content: flex-end; gap: 8px; }
      .le-toast {
        position: fixed;
        top: 68px;
        left: 50%;
        transform: translateX(-50%);
        background: #0f172a;
        color: #fff;
        padding: 7px 14px;
        border-radius: 8px;
        font-size: 12.5px;
        font-weight: 600;
        z-index: 10001;
        opacity: 0;
        pointer-events: none;
        transition: opacity .2s;
      }
      .le-toast.show { opacity: 1; }
    `;
    document.head.appendChild(style);
  }

  function toast(msg) {
    let el = document.getElementById('leToast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'leToast';
      el.className = 'le-toast';
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.classList.remove('show'), 1800);
  }

  // ── 2. 掃描並標記真實模塊 ──
  function getModuleLabel(el, fallbackIdx) {
    const aria = el.getAttribute('aria-label');
    if (aria) return aria;
    const h = el.querySelector('h2, h3, .rail-title, .card-head, .hn-sec-title');
    if (h && h.textContent.trim()) return h.textContent.trim().slice(0, 22);
    if (el.id) return el.id;
    const cls = (el.className || '').toString().split(' ')[0];
    return cls || ('模塊 #' + (fallbackIdx + 1));
  }

  function tagModules() {
    const all = Array.from(document.querySelectorAll(MOD_SELECTOR));
    const visible = all.filter(el => {
      if (el.closest('.le-drawer, .le-modal, .le-bar, .le-float-toolbar')) return false;
      // 允許宏觀圖表子卡 (.mc-card) 獨立選取，其餘排除被父模塊包住的巢狀元素
      const parentMod = el.parentElement ? el.parentElement.closest(MOD_SELECTOR) : null;
      if (parentMod && !el.classList.contains('mc-card')) return false;
      let p = el.parentElement;
      while (p && p !== document.body) {
        if (p.hidden) return false;
        p = p.parentElement;
      }
      const r = el.getBoundingClientRect();
      return (r.width > 40 && r.height > 20) || el.classList.contains('le-hidden-mod');
    });

    const usedIds = new Set();
    visible.forEach((el, idx) => {
      if (!el.dataset.leId) {
        const base = el.id || el.getAttribute('aria-label') || ((el.className || '').toString().split(' ')[0]) || ('mod_' + idx);
        let id = base.replace(/\s+/g, '_');
        let n = 2;
        while (usedIds.has(id)) id = base.replace(/\s+/g, '_') + '_' + (n++);
        el.dataset.leId = id;
      }
      usedIds.add(el.dataset.leId);
    });
    return visible;
  }

  // ── 3. 套用排版樣式（未調整的模塊保持 100% 原貌） ──
  function applyRailWidth(wPx) {
    const wb = document.getElementById('workbench');
    const rail = document.getElementById('railLeft');
    if (wb && rail) {
      wb.style.setProperty('grid-template-columns', `${wPx}px minmax(0, 1fr)`, 'important');
      rail.style.setProperty('width', wPx + 'px', 'important');
    }
  }

  function applyLayout() {
    const gf = state.globalFont || 100;
    document.documentElement.style.fontSize = gf === 100 ? '' : (gf / 100 * 16) + 'px';
    const gfLabel = document.getElementById('leGlobalFontLabel');
    if (gfLabel) gfLabel.textContent = `全局字體 ${gf}%`;

    const mods = tagModules();
    const routeKey = getRouteKey();
    const route = state.routes[routeKey];

    // 順序
    if (route && Array.isArray(route.order) && route.order.length) {
      route.order.forEach(id => {
        const el = mods.find(m => m.dataset.leId === id);
        if (el && el.parentElement) el.parentElement.appendChild(el);
      });
    }

    // 找出需要啟用 12 欄網格的父容器
    const gridParents = new Set();
    mods.forEach(el => {
      const id = el.dataset.leId;
      const cfg = route && route.mods && route.mods[id];
      if (cfg && cfg.span && cfg.span < 12 && el.id !== 'railLeft' && el.id !== 'pulseBar' && el.parentElement) {
        gridParents.add(el.parentElement);
      }
    });

    document.querySelectorAll('.le-grid-active').forEach(p => {
      if (!gridParents.has(p)) p.classList.remove('le-grid-active');
    });
    gridParents.forEach(p => p.classList.add('le-grid-active'));

    // 套用個別模塊設定
    mods.forEach(el => {
      const id = el.dataset.leId;
      const cfg = route && route.mods && route.mods[id];
      if (!cfg) {
        el.style.removeProperty('--le-span');
        el.style.width = '';
        el.style.height = '';
        el.style.overflow = '';
        el.style.zoom = '';
        el.classList.remove('le-hidden-mod');
        return;
      }

      if (el.id === 'railLeft') {
        if (cfg.widthPx) applyRailWidth(cfg.widthPx);
      } else if (el.id === 'pulseBar') {
        el.style.width = cfg.span && cfg.span < 12 ? (cfg.span / 12 * 100) + '%' : '';
      } else {
        if (cfg.span) el.style.setProperty('--le-span', cfg.span);
        else el.style.removeProperty('--le-span');
      }

      if (cfg.heightPx) {
        el.style.height = cfg.heightPx + 'px';
        el.style.overflow = 'auto';
      } else {
        el.style.height = '';
        el.style.overflow = '';
      }

      const fp = cfg.fontPct || 100;
      el.style.zoom = fp === 100 ? '' : (fp / 100);
      el.classList.toggle('le-hidden-mod', !!cfg.hidden);
    });

    const barTitle = document.getElementById('leRouteLabel');
    if (barTitle) barTitle.textContent = `📐 排版模式（#/${routeKey}）`;

    if (selectedEl) rebuildToolbar(selectedEl);
    positionOverlays();
  }

  function findModuleFromTarget(target) {
    if (!target || !target.closest) return null;
    let el = target.closest('[data-le-id]');
    if (el) return el;
    el = target.closest(MOD_SELECTOR);
    if (!el || el.closest('.le-drawer, .le-modal, .le-bar, .le-float-toolbar')) return null;
    const parentMod = el.parentElement ? el.parentElement.closest(MOD_SELECTOR) : null;
    if (parentMod && !el.classList.contains('mc-card')) el = parentMod;
    if (!el.dataset.leId) {
      const base = el.id || el.getAttribute('aria-label') || ((el.className || '').toString().split(' ')[0]) || 'mod';
      let id = base.replace(/\s+/g, '_');
      let n = 2;
      while (document.querySelector(`[data-le-id="${CSS.escape(id)}"]`)) id = base.replace(/\s+/g, '_') + '_' + (n++);
      el.dataset.leId = id;
    }
    return el;
  }

  function applySingleMod(el, cfg) {
    if (!el) return;
    if (!cfg) {
      el.style.removeProperty('--le-span');
      el.style.width = '';
      el.style.height = '';
      el.style.overflow = '';
      el.style.zoom = '';
      el.classList.remove('le-hidden-mod');
      return;
    }
    if (el.id === 'railLeft') {
      if (cfg.widthPx) applyRailWidth(cfg.widthPx);
    } else if (el.id === 'pulseBar') {
      el.style.width = cfg.span && cfg.span < 12 ? (cfg.span / 12 * 100) + '%' : '';
    } else {
      if (cfg.span) {
        if (cfg.span < 12 && el.parentElement) el.parentElement.classList.add('le-grid-active');
        el.style.setProperty('--le-span', cfg.span);
      } else {
        el.style.removeProperty('--le-span');
      }
    }
    if (cfg.heightPx) {
      el.style.height = cfg.heightPx + 'px';
      el.style.overflow = 'auto';
    } else {
      el.style.height = '';
      el.style.overflow = '';
    }
    const fp = cfg.fontPct || 100;
    el.style.zoom = fp === 100 ? '' : (fp / 100);
    el.classList.toggle('le-hidden-mod', !!cfg.hidden);
  }

  function setModProp(el, patch) {
    if (!el.dataset.leId) findModuleFromTarget(el);
    const id = el.dataset.leId;
    const route = ensureRoute(getRouteKey());
    route.mods[id] = { ...(route.mods[id] || {}), ...patch };
    saveState();
    applySingleMod(el, route.mods[id]);
    applyLayout();
  }

  function moveModule(el, dir) {
    const parent = el.parentElement;
    if (!parent) return;
    const siblings = Array.from(parent.children).filter(c => c.dataset && c.dataset.leId);
    const idx = siblings.indexOf(el);
    const target = siblings[idx + dir];
    if (!target) {
      toast(dir < 0 ? '已經在最前面' : '已經在最後面');
      return;
    }
    if (dir < 0) parent.insertBefore(el, target);
    else parent.insertBefore(el, target.nextSibling);
    const route = ensureRoute(getRouteKey());
    route.order = Array.from(parent.children).map(c => c.dataset && c.dataset.leId).filter(Boolean);
    saveState();
    positionOverlays();
    toast('已調整順序');
  }

  // ── 4. 分離「定位」與「重建工具列」：絕不在 mousemove 重建 DOM！ ──
  function positionOverlays() {
    const hoverBox = document.getElementById('leHoverBox');
    const selBox = document.getElementById('leSelBox');
    const toolbar = document.getElementById('leFloatToolbar');
    const resizeBtn = document.getElementById('leFloatResize');
    if (!hoverBox || !selBox || !toolbar || !resizeBtn) return;

    if (!editMode) {
      hoverBox.style.display = 'none';
      selBox.style.display = 'none';
      toolbar.style.display = 'none';
      resizeBtn.style.display = 'none';
      return;
    }

    if (hoveredEl && hoveredEl !== selectedEl && document.body.contains(hoveredEl)) {
      const r = hoveredEl.getBoundingClientRect();
      hoverBox.style.display = 'block';
      hoverBox.style.left = r.left + 'px';
      hoverBox.style.top = r.top + 'px';
      hoverBox.style.width = r.width + 'px';
      hoverBox.style.height = r.height + 'px';
    } else {
      hoverBox.style.display = 'none';
    }

    if (selectedEl && document.body.contains(selectedEl) && !selectedEl.classList.contains('le-hidden-mod')) {
      const r = selectedEl.getBoundingClientRect();
      selBox.style.display = 'block';
      selBox.style.left = r.left + 'px';
      selBox.style.top = r.top + 'px';
      selBox.style.width = r.width + 'px';
      selBox.style.height = r.height + 'px';

      resizeBtn.style.display = 'flex';
      resizeBtn.style.left = Math.max(4, Math.min(window.innerWidth - 30, r.right - 24)) + 'px';
      resizeBtn.style.top = Math.max(70, Math.min(window.innerHeight - 90, r.bottom - 24)) + 'px';

      toolbar.style.display = 'flex';
      const tbH = toolbar.offsetHeight || 34;
      const tbW = toolbar.offsetWidth || 320;
      const tbTop = r.top > tbH + 10 ? r.top - tbH - 6 : Math.max(8, r.top + 6);
      const tbLeft = Math.max(8, Math.min(window.innerWidth - tbW - 8, r.left));
      toolbar.style.top = tbTop + 'px';
      toolbar.style.left = tbLeft + 'px';
    } else {
      selBox.style.display = 'none';
      toolbar.style.display = 'none';
      resizeBtn.style.display = 'none';
    }
  }

  function rebuildToolbar(el) {
    const tb = document.getElementById('leFloatToolbar');
    if (!tb || !el) return;
    const id = el.dataset.leId;
    const isRail = (el.id === 'railLeft');
    const route = ensureRoute(getRouteKey());
    const cfg = route.mods[id] || {};
    const span = cfg.span || 12;
    const fp = cfg.fontPct || 100;
    const label = getModuleLabel(el, 0);
    const sizeBadge = isRail
      ? `${cfg.widthPx || Math.round(el.getBoundingClientRect().width)}px · 字${fp}%`
      : `${span}/12欄${cfg.heightPx ? ' · 高' + cfg.heightPx + 'px' : ''} · 字${fp}%`;

    tb.innerHTML = `
      <span class="le-ft-name" title="${label}">${label}</span>
      <span class="le-ft-badge">${sizeBadge}</span>
      ${isRail ? `
        <button type="button" class="le-mbtn" data-rw="-30">寬-</button>
        <button type="button" class="le-mbtn" data-rw="30">寬+</button>
      ` : `
        <button type="button" class="le-mbtn" data-wdelta="-1">寬-</button>
        <button type="button" class="le-mbtn" data-wdelta="1">寬+</button>
        <button type="button" class="le-mbtn ${span===4?'active':''}" data-span="4">1/3</button>
        <button type="button" class="le-mbtn ${span===6?'active':''}" data-span="6">1/2</button>
        <button type="button" class="le-mbtn ${span===8?'active':''}" data-span="8">2/3</button>
        <button type="button" class="le-mbtn ${span===12?'active':''}" data-span="12">全寬</button>
      `}
      <button type="button" class="le-mbtn" data-fdelta="-10">A-</button>
      <button type="button" class="le-mbtn" data-fdelta="10">A+</button>
      ${cfg.heightPx ? `<button type="button" class="le-mbtn" data-autoh>自動高</button>` : ''}
      ${!isRail ? `
        <button type="button" class="le-mbtn" data-move="-1" title="往前移">↑</button>
        <button type="button" class="le-mbtn" data-move="1" title="往後移">↓</button>
      ` : ''}
      <button type="button" class="le-mbtn danger" data-hide>隱藏</button>
    `;

    tb.querySelectorAll('[data-rw]').forEach(b => b.onclick = () => {
      const cur = cfg.widthPx || Math.round(el.getBoundingClientRect().width);
      setModProp(el, { widthPx: Math.max(180, Math.min(560, cur + Number(b.dataset.rw))) });
    });
    tb.querySelectorAll('[data-wdelta]').forEach(b => b.onclick = () => {
      setModProp(el, { span: Math.max(2, Math.min(12, span + Number(b.dataset.wdelta))) });
    });
    tb.querySelectorAll('[data-span]').forEach(b => b.onclick = () => {
      setModProp(el, { span: Number(b.dataset.span) });
    });
    tb.querySelectorAll('[data-fdelta]').forEach(b => b.onclick = () => {
      setModProp(el, { fontPct: Math.max(70, Math.min(160, fp + Number(b.dataset.fdelta))) });
    });
    const autoH = tb.querySelector('[data-autoh]');
    if (autoH) autoH.onclick = () => setModProp(el, { heightPx: null });
    tb.querySelectorAll('[data-move]').forEach(b => b.onclick = () => moveModule(el, Number(b.dataset.move)));
    tb.querySelector('[data-hide]').onclick = () => {
      setModProp(el, { hidden: true });
      selectedEl = null;
      positionOverlays();
      if (drawerOpen) renderDrawer();
      toast(`已隱藏「${label}」`);
    };
  }

  function selectModule(el) {
    selectedEl = el;
    if (el) rebuildToolbar(el);
    positionOverlays();
  }

  // ── 5. 右下角拖拉縮放 ──
  function initResizeDrag(resizeBtn) {
    resizeBtn.addEventListener('mousedown', e => {
      if (!selectedEl) return;
      e.preventDefault();
      e.stopPropagation();
      isResizing = true;

      const el = selectedEl;
      const isRail = (el.id === 'railLeft');
      const startX = e.clientX;
      const startY = e.clientY;
      const rect = el.getBoundingClientRect();
      const parentWidth = (el.parentElement ? el.parentElement.getBoundingClientRect().width : window.innerWidth) || 1200;
      const colW = parentWidth / 12;
      let pending = null;

      function onMove(ev) {
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;
        const newW = rect.width + dx;
        const newH = Math.max(90, Math.round(rect.height + dy));

        if (isRail) {
          const wPx = Math.max(180, Math.min(560, Math.round(newW)));
          applyRailWidth(wPx);
          pending = { widthPx: wPx };
        } else {
          const span = Math.max(2, Math.min(12, Math.round(newW / colW)));
          if (el.id === 'pulseBar') {
            el.style.width = span < 12 ? (span / 12 * 100) + '%' : '';
          } else {
            if (span < 12 && el.parentElement) el.parentElement.classList.add('le-grid-active');
            el.style.setProperty('--le-span', span);
          }
          el.style.height = newH + 'px';
          el.style.overflow = 'auto';
          pending = { span, heightPx: newH };
        }
        positionOverlays();
      }

      function onUp() {
        isResizing = false;
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        if (pending) setModProp(el, pending);
      }

      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    });
  }

  // ── 6. 模塊管理抽屜 ──
  function renderDrawer() {
    const body = document.getElementById('leDrawerBody');
    if (!body) return;
    const mods = tagModules();
    const route = ensureRoute(getRouteKey());

    body.innerHTML = mods.map((el, idx) => {
      const id = el.dataset.leId;
      const label = getModuleLabel(el, idx);
      const cfg = route.mods[id] || {};
      return `
        <div class="le-ditem ${cfg.hidden ? 'is-hidden' : ''}" data-select-id="${id}">
          <div>
            <div style="font-weight:700;">${label}</div>
            <div style="font-size:11px;color:#64748b;">${el.id === 'railLeft' ? (cfg.widthPx || '預設') + 'px' : (cfg.span || 12) + '/12欄'} · 字${cfg.fontPct || 100}%</div>
          </div>
          <button type="button" class="le-bar-btn" style="background:${cfg.hidden ? '#e2e8f0' : '#2563eb'};color:${cfg.hidden ? '#0f172a' : '#fff'};border:none;" data-toggle-mod="${id}">
            ${cfg.hidden ? '顯示' : '顯示中'}
          </button>
        </div>
      `;
    }).join('');

    body.querySelectorAll('[data-select-id]').forEach(row => {
      row.onclick = e => {
        if (e.target.closest('[data-toggle-mod]')) return;
        const el = mods.find(m => m.dataset.leId === row.dataset.selectId);
        if (el && !el.classList.contains('le-hidden-mod')) {
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
          setTimeout(() => selectModule(el), 220);
        }
      };
    });

    body.querySelectorAll('[data-toggle-mod]').forEach(btn => {
      btn.onclick = e => {
        e.stopPropagation();
        const el = mods.find(m => m.dataset.leId === btn.dataset.toggleMod);
        if (!el) return;
        const cur = (route.mods[el.dataset.leId] || {}).hidden;
        setModProp(el, { hidden: !cur });
        renderDrawer();
      };
    });
  }

  // ── 7. 掛載 UI 與全域事件 ──
  function mountUI() {
    injectStyles();

    const meta = document.querySelector('.topbar-meta');
    if (meta && !document.getElementById('leToggleBtn')) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.id = 'leToggleBtn';
      btn.className = 'le-toggle-btn';
      btn.textContent = '📐 排版模式';
      btn.onclick = () => toggleEditMode();
      meta.insertBefore(btn, meta.firstChild);
    }

    const hoverBox = document.createElement('div');
    hoverBox.id = 'leHoverBox';
    hoverBox.className = 'le-outline-hover';
    document.body.appendChild(hoverBox);

    const selBox = document.createElement('div');
    selBox.id = 'leSelBox';
    selBox.className = 'le-outline-sel';
    document.body.appendChild(selBox);

    const floatToolbar = document.createElement('div');
    floatToolbar.id = 'leFloatToolbar';
    floatToolbar.className = 'le-float-toolbar';
    document.body.appendChild(floatToolbar);

    const floatResize = document.createElement('div');
    floatResize.id = 'leFloatResize';
    floatResize.className = 'le-float-resize';
    floatResize.textContent = '↘';
    floatResize.title = '按住拖拉調整寬度與高度';
    document.body.appendChild(floatResize);
    initResizeDrag(floatResize);

    const bar = document.createElement('div');
    bar.id = 'leBar';
    bar.className = 'le-bar';
    bar.hidden = true;
    bar.innerHTML = `
      <span class="le-bar-title" id="leRouteLabel">📐 排版模式</span>
      <span style="font-size:11.5px;color:#94a3b8;">點選任意模塊即可調寬高與字體</span>
      <span class="le-bar-sep"></span>
      <span id="leGlobalFontLabel" style="font-size:11.5px;color:#cbd5e1;">全局字體 100%</span>
      <button type="button" class="le-bar-btn" id="leGfMinus">A-</button>
      <button type="button" class="le-bar-btn" id="leGfPlus">A+</button>
      <span class="le-bar-sep"></span>
      <button type="button" class="le-bar-btn" id="leBtnDrawer">🧩 模塊管理</button>
      <button type="button" class="le-bar-btn danger" id="leBtnReset">↺ 恢復本頁</button>
      <button type="button" class="le-bar-btn primary" id="leBtnExport">📤 匯出 JSON</button>
      <button type="button" class="le-bar-btn" id="leBtnDone">✓ 完成預覽</button>
    `;
    document.body.appendChild(bar);

    const drawer = document.createElement('aside');
    drawer.id = 'leDrawer';
    drawer.className = 'le-drawer';
    drawer.hidden = true;
    drawer.innerHTML = `
      <div class="le-drawer-head">
        <span>🧩 本頁模塊清單</span>
        <button type="button" id="leDrawerClose" style="border:none;background:none;cursor:pointer;font-size:15px;">✕</button>
      </div>
      <div class="le-drawer-body" id="leDrawerBody"></div>
    `;
    document.body.appendChild(drawer);

    const modal = document.createElement('div');
    modal.id = 'leModalBg';
    modal.className = 'le-modal-bg';
    modal.hidden = true;
    modal.innerHTML = `
      <div class="le-modal">
        <div style="display:flex;justify-content:space-between;align-items:center;">
          <strong>📤 匯出正式網頁排版與字體設定（JSON）</strong>
          <button type="button" id="leModalClose" style="border:none;background:none;cursor:pointer;font-size:16px;">✕</button>
        </div>
        <p style="font-size:12px;color:#64748b;">複製下方 JSON 貼給我，我就會按照你在正式網頁上調好的寬度、高度、字體與順序去固化版面。</p>
        <textarea id="leExportText" readonly></textarea>
        <div class="le-modal-foot">
          <button type="button" class="le-bar-btn" style="color:#0f172a;border-color:#cbd5e1;" id="leBtnDl">💾 下載 .json</button>
          <button type="button" class="le-bar-btn primary" id="leBtnCopy">📋 一鍵複製</button>
        </div>
      </div>
    `;
    document.body.appendChild(modal);

    // Hover（只更新虛線框，絕不重建工具列）
    document.addEventListener('mousemove', e => {
      if (!editMode || isResizing) return;
      if (e.target.closest('.le-bar, .le-drawer, .le-modal-bg, .le-float-toolbar, .le-float-resize, .topbar')) {
        if (hoveredEl) { hoveredEl = null; positionOverlays(); }
        return;
      }
      const mod = findModuleFromTarget(e.target);
      if (mod !== hoveredEl) {
        hoveredEl = mod;
        positionOverlays();
      }
    });

    // Click 選取模塊
    document.addEventListener('click', e => {
      if (!editMode) return;
      if (e.target.closest('.topbar, [role="tab"], .le-bar, .le-drawer, .le-modal-bg, .le-float-toolbar, .le-float-resize')) {
        if (e.target.closest('[role="tab"], .nav-item')) {
          selectedEl = null;
          setTimeout(() => { applyLayout(); if (drawerOpen) renderDrawer(); }, 180);
        }
        return;
      }
      const mod = findModuleFromTarget(e.target);
      if (mod) {
        e.preventDefault();
        e.stopPropagation();
        selectModule(mod);
      }
    }, true);

    window.addEventListener('scroll', positionOverlays, true);
    window.addEventListener('resize', positionOverlays);

    // 主工具列事件
    document.getElementById('leGfMinus').onclick = () => {
      state.globalFont = Math.max(75, (state.globalFont || 100) - 5);
      saveState();
      applyLayout();
    };
    document.getElementById('leGfPlus').onclick = () => {
      state.globalFont = Math.min(140, (state.globalFont || 100) + 5);
      saveState();
      applyLayout();
    };
    document.getElementById('leBtnDrawer').onclick = () => {
      drawerOpen = !drawerOpen;
      drawer.hidden = !drawerOpen;
      if (drawerOpen) renderDrawer();
    };
    document.getElementById('leDrawerClose').onclick = () => { drawerOpen = false; drawer.hidden = true; };
    document.getElementById('leBtnReset').onclick = () => {
      delete state.routes[getRouteKey()];
      const wb = document.getElementById('workbench');
      const rail = document.getElementById('railLeft');
      if (wb) wb.style.removeProperty('grid-template-columns');
      if (rail) rail.style.removeProperty('width');
      selectedEl = null;
      saveState();
      applyLayout();
      if (drawerOpen) renderDrawer();
      toast('已恢復本頁預設排版');
    };
    document.getElementById('leBtnExport').onclick = () => {
      const payload = {
        version: 4,
        source: 'live-site-layout-editor',
        exportedAt: new Date().toISOString(),
        gridColumns: 12,
        globalFontPct: state.globalFont || 100,
        routes: state.routes
      };
      document.getElementById('leExportText').value = JSON.stringify(payload, null, 2);
      modal.hidden = false;
    };
    document.getElementById('leBtnDone').onclick = () => toggleEditMode(false);
    document.getElementById('leModalClose').onclick = () => { modal.hidden = true; };
    modal.onclick = e => { if (e.target === modal) modal.hidden = true; };
    document.getElementById('leBtnCopy').onclick = () => {
      navigator.clipboard.writeText(document.getElementById('leExportText').value).then(() => toast('已複製排版 JSON！'));
    };
    document.getElementById('leBtnDl').onclick = () => {
      const blob = new Blob([document.getElementById('leExportText').value], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'live-layout-spec.json';
      a.click();
      toast('已下載 live-layout-spec.json');
    };
  }

  function toggleEditMode(force) {
    editMode = typeof force === 'boolean' ? force : !editMode;
    document.body.classList.toggle('le-editing', editMode);
    const btn = document.getElementById('leToggleBtn');
    if (btn) btn.classList.toggle('is-on', editMode);
    document.getElementById('leBar').hidden = !editMode;
    if (!editMode) {
      selectedEl = null;
      hoveredEl = null;
      drawerOpen = false;
      document.getElementById('leDrawer').hidden = true;
    }
    applyLayout();
    toast(editMode ? '已開啟排版模式：點選任意模塊即可調寬高與字體' : '已切換為預覽模式');
  }

  window.addEventListener('hashchange', () => {
    selectedEl = null;
    setTimeout(() => { applyLayout(); if (drawerOpen) renderDrawer(); }, 200);
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => { mountUI(); setTimeout(applyLayout, 250); });
  } else {
    mountUI();
    setTimeout(applyLayout, 250);
  }
})();
