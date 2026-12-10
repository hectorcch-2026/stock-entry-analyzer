/**
 * Demo 元件評分板（僅本機 Demo 分支，正式站不載入）
 *
 * ── 為什麼是「我先列清單，你只要點」──────────────────────
 * 開放式留言板的問題是：使用者不知道該評什麼，也不知道那個區域叫什麼，
 * 於是最後只留下「還不錯」這種無法行動的句子。
 *
 * 所以這裡改成：我先依「當前頁面實際掛載了哪些元件」列出清單，
 * 每一列都寫清楚「這是什麼、要看什麼」，使用者只要點 好／普／差。
 * 想補充再寫一句，不想寫也不會少一筆資料。
 *
 * ── 為什麼元件清單寫死在這裡而不是去掃 DOM ──────────────
 * 掃 DOM 只能得到「有一堆 div」，得不到語意（這個區塊叫什麼、
 * 使用者該用什麼標準判斷）。清單本身就是要交付的內容，
 * 寫死才可控；每一列都有 selector 與 hint，選不到的就不顯示。
 *
 * ── 為什麼獨立成檔 ────────────────────────────────────
 * app.js 是全站主檔，動它就要跑 Gate 2/3/4 全套。這個面板和交易邏輯
 * 無關，也不該帶上正式站 —— 獨立檔讓「不發布」變成整檔刪掉的動作。
 */
(function () {
  'use strict';

  if (document.getElementById('dfRoot')) return;

  /* ==================== 元件清單 ==================== */
  /*
   * 每一列：
   *   comp : 寫進資料的穩定 id（不要改，改了舊資料就對不上）
   *   sel  : 用來判斷「這頁有沒有這個元件」以及高亮定位
   *   label: 使用者看得懂的名字
   *   hint : 請他用什麼角度判斷 —— 這是整份清單的價值所在
   *   group: 分組標題
   *   routes: 只在哪些路由出現（省略 = 全部頁面都算）
   */
  var REGISTRY = [
    /* ---- 全站 ---- */
    { comp: 'pulseBar', sel: '#pulseBar', label: '頂部市場脈動條', group: '全站',
      hint: '一眼看得出現在市場偏多還是偏空嗎？資訊夠不夠、會不會太擠？' },
    { comp: 'topbar', sel: '.topbar', label: '頂部導覽列', group: '全站',
      hint: '找功能順不順？專有名詞看得懂嗎？' },
    { comp: 'railLeft', sel: '#railLeft', label: '左側觀察清單', group: '全站',
      hint: '常用嗎？放在左邊順手嗎？項目多的時候會不會找不到？' },

    /* ---- 個股頁：工作台 ---- */
    { comp: 'ckChart', sel: '#cockpitChart', label: '主圖區（K 線）', group: '個股頁 · 工作台', routes: ['detail'],
      hint: '圖夠大嗎？開盤就看到想看的東西嗎？' },
    { comp: 'ckTools', sel: '#ckToolsToggle', label: '左側工具欄', group: '個股頁 · 工作台', routes: ['detail'],
      hint: '圖上疊哪些線、用哪種週期，好找嗎？收窄後還好用嗎？' },
    { comp: 'ckRail', sel: '#ckRailBody', label: '右側資訊欄', group: '個股頁 · 工作台', routes: ['detail'],
      hint: '300px 寬夠不夠放數字？哪一項你最常看、卻要往下找？' },
    { comp: 'ckNotes', sel: '#ckNotesBody', label: '圖例與訊號統計', group: '個股頁 · 工作台', routes: ['detail'],
      hint: '看得懂那些色塊代表什麼嗎？統計數字對你有用嗎？' },
    { comp: 'ckWt', sel: '#ckWtSlot', label: '右欄觀察清單', group: '個股頁 · 工作台', routes: ['detail'],
      hint: '和左側那份重複嗎？你希望哪一份留著？' },

    /* ---- 個股頁：圖表工具 ---- */
    { comp: 'zoomBar', sel: '#zoomBar', label: '縮放與 AI 分析工具列', group: '個股頁 · 圖表', routes: ['detail'],
      hint: '按鈕認得出作用嗎？常用的是不是要再往前擺？' },
    { comp: 'chartLegend', sel: '#chartLegend', label: '圖例', group: '個股頁 · 圖表', routes: ['detail'],
      hint: '線的顏色對得起來嗎？' },
    { comp: 'priceChart', sel: '#priceChart', label: 'K 線畫布（手機版主圖）', group: '個股頁 · 圖表', routes: ['detail'],
      hint: '手指縮放、拖曳順嗎？字會不會太小？', mobileOnly: true },
    { comp: 'subTabs', sel: '.sub-tabs', label: '子分頁（技術／基本面／新聞）', group: '個股頁 · 分頁', routes: ['detail'],
      hint: '三個分頁的順序符合你的閱讀習慣嗎？名稱一看就懂嗎？' },

    /* ---- 選股 ---- */
    { comp: 'screenForm', sel: '#screenForm', label: '篩選條件表單', group: 'AI 選股', routes: ['screen'],
      hint: '條件名稱看得懂嗎？預設值合理嗎？調完知道會影響什麼嗎？' },
    { comp: 'screenBtn', sel: '#screenBtn', label: '開始篩選按鈕', group: 'AI 選股', routes: ['screen'],
      hint: '位置顯眼嗎？按下去等多久、等的時候知道在跑嗎？' },
    { comp: 'screenResult', sel: '#screenResult', label: '篩選結果', group: 'AI 選股', routes: ['screen'],
      hint: '結果的欄位是你決定買不買時真正會看的嗎？' },
    { comp: 'thermo', sel: '#thermoWrap', label: '市場溫度計', group: 'AI 選股', routes: ['screen'],
      hint: '「現在該不該進場」這件事，它回答得了嗎？' },

    /* ---- 宏觀 ---- */
    { comp: 'macroTable', sel: '#macroTableBody', label: '宏觀指標表', group: '宏觀', routes: ['macro'],
      hint: '指標太多了嗎？哪些其實你不看？' },
    { comp: 'macroCharts', sel: '#macroCharts', label: '數據走勢圖', group: '宏觀', routes: ['macro'],
      hint: '看得出趨勢嗎？期間切換夠不夠用？' },
    { comp: 'macroAi', sel: '#macroAiCard', label: '版塊輪動與宏觀關聯分析', group: '宏觀', routes: ['macro'],
      hint: '結論你敢照著做嗎？理由說服得了你嗎？' },
  ];

  var RATING_META = {
    good: { t: '好', cls: 'good' },
    ok:   { t: '普通', cls: 'ok' },
    bad:  { t: '不好', cls: 'bad' },
  };

  /* ==================== 樣式 ==================== */
  var css = ''
    /*
     * ── 為什麼浮鈕不是貼著右下角（v1.0.94 修 · 擋住「＋ 加入」）──
     * 原本 `right:20px; bottom:20px`。實測 1440px 的個股頁：
     *
     *   #dfFab            x 1332–1420, y 836–880
     *   右欄「＋ 加入」    x 1320–1393, y 833–868   ← 幾乎整顆被壓住
     *
     * 那不是「有點接近」，是**重疊 88×35 裡的一大塊**：使用者想加自選股
     * 時，點到的是評分板；而評分板又會浮出一層面板蓋住右欄。
     * 1181px 同樣中招（實測 x 1066–1139 被 1073–1161 壓住）。
     *
     * 修法：往上、往內各讓一步 —— bottom 由 20 抬到 **76px**，
     * right 由 20 收到 **12px**。抬高的 56px 讓它落在觀察清單的
     * 「＋ 加入」列**之下**（該列底部約 868，浮鈕頂端 836→880 需再上移），
     * 右移的 8px 讓它貼齊卡片內緣、不再與內容欄重疊。
     *
     * ⚠ 為什麼是固定 76 而不是 `calc(...)`：
     *   這裡沒有可靠的「右欄 footer 高度」可引用（那條列會隨清單
     *   長度與分組增減）。76 是實測 1181/1280/1440/1528 四個寬度都
     *   不再重疊的最小值；寫死在這裡，並由 e2e 斷言守住。
     */
    + '#dfRoot{position:fixed;right:12px;bottom:76px;z-index:940;font-family:system-ui,-apple-system,"Segoe UI","Microsoft JhengHei",sans-serif}'
    + '#dfFab{display:flex;align-items:center;gap:8px;height:44px;padding:0 16px;border:0;border-radius:22px;'
    + 'cursor:pointer;background:#111827;color:#fff;font-size:14px;font-weight:600;'
    + 'box-shadow:0 6px 20px rgba(0,0,0,.28);transition:transform .12s,box-shadow .12s}'
    + '#dfFab:hover{transform:translateY(-1px);box-shadow:0 10px 26px rgba(0,0,0,.34)}'
    + '#dfFab .n{display:inline-flex;align-items:center;justify-content:center;min-width:20px;height:20px;'
    + 'padding:0 6px;border-radius:10px;background:#f59e0b;font-size:12px;font-weight:700;color:#111827}'
    + '#dfFab .n[hidden]{display:none}'
    + '#dfPanel{position:absolute;right:0;bottom:56px;width:430px;max-height:min(80vh,680px);display:none;'
    + 'flex-direction:column;background:#fff;color:#111827;border-radius:14px;'
    + 'box-shadow:0 18px 48px rgba(0,0,0,.30);overflow:hidden}'
    + '#dfPanel.open{display:flex}'
    + '#dfPanel header{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;'
    + 'padding:12px 14px;border-bottom:1px solid #e5e7eb;background:#fafafa;flex:0 0 auto}'
    + '#dfPanel header h3{margin:0;font-size:14px;font-weight:700}'
    + '#dfPanel header .meta{font-size:11px;color:#6b7280;font-weight:400;margin-top:3px;line-height:1.5}'
    + '#dfClose{border:0;background:transparent;font-size:20px;line-height:1;cursor:pointer;'
    + 'color:#6b7280;padding:2px 6px;border-radius:6px;flex:0 0 auto}'
    + '#dfClose:hover{background:#eef2f7;color:#111827}'
    + '#dfBody{flex:1 1 auto;overflow:auto;padding:6px 12px 2px}'
    + '#dfBody .grp{font-size:11px;font-weight:700;color:#6b7280;letter-spacing:.04em;'
    + 'margin:12px 2px 6px;text-transform:uppercase}'
    + '#dfBody .grp:first-child{margin-top:4px}'
    + '.df-c{border:1px solid #eef0f3;border-radius:10px;padding:9px 10px;margin-bottom:7px;background:#fff;'
    + 'transition:border-color .12s,background .12s}'
    + '.df-c:hover{border-color:#d7dbe0}'
    + '.df-c.rated{border-color:#c7d2fe;background:#f8faff}'
    + '.df-c .row1{display:flex;align-items:center;gap:8px}'
    + '.df-c .nm{font-size:13px;font-weight:600;color:#111827;flex:1 1 auto;min-width:0}'
    + '.df-c .btns{display:flex;gap:5px;flex:0 0 auto}'
    + '.df-c .btns button{height:26px;padding:0 9px;border:1px solid #d7dbe0;border-radius:13px;'
    + 'background:#fff;font-size:12px;color:#374151;cursor:pointer;white-space:nowrap;font-family:inherit}'
    + '.df-c .btns button:hover{border-color:#9ca3af}'
    + '.df-c .btns button.on.good{background:#059669;border-color:#059669;color:#fff}'
    + '.df-c .btns button.on.ok{background:#6b7280;border-color:#6b7280;color:#fff}'
    + '.df-c .btns button.on.bad{background:#dc2626;border-color:#dc2626;color:#fff}'
    + '.df-c .hint{font-size:11.5px;color:#6b7280;line-height:1.55;margin-top:5px}'
    /*
     * 「補充意見」欄位**一律顯示**。
     *
     * 原本這裡是 display:none，要等使用者按了好／普通／不好
     * （.df-c.rated）才顯示。那個設計的目的可以理解——先評分、
     * 想補充再寫——但它造成兩個實際問題：
     *
     *   ① 使用者打開面板只看到三顆按鈕，看不到任何可以打字的地方，
     *      於是合理地認為「補充意見被刪掉了」。功能還在，只是被
     *      CSS 藏著，而畫面上沒有任何線索指出它存在。
     *   ② 只想留言、不想打分的人被擋在門外。可是資料層本來就接受
     *      「有文字沒評分」（submit() 的 `if (!m.rating && !text) return;`
     *      與 ratedCount() 都已經這樣算），是 UI 比資料層更嚴格。
     *
     * 所以改成預設就看得到，但用較淡的樣式（虛線邊）讓它不與
     * 三顆評分鈕搶視覺。評分後再加強邊框（.df-c.rated）。
     */
    + '.df-c textarea{display:block;width:100%;box-sizing:border-box;margin-top:7px;min-height:38px;'
    + 'border:1px dashed #d7dbe0;border-radius:7px;padding:6px 8px;font-size:12.5px;line-height:1.5;'
    + 'font-family:inherit;resize:vertical;color:#111827;background:#fcfcfd}'
    + '.df-c.rated textarea{border-style:solid;background:#fff}'
    + '.df-c textarea:focus{outline:2px solid #bfdbfe;border-color:#3b82f6;background:#fff}'
    /* 已送出的紀錄。用唯讀區塊而不是把文字塞回輸入框：
       塞回輸入框的話，使用者再按一次「送出」就會重複送出同一段話。 */
    + '.df-sent{margin-top:6px;padding:6px 8px;border-radius:7px;background:#f1f5f9;'
    + 'border-left:3px solid #94a3b8;font-size:12px;line-height:1.55;color:#475569;white-space:pre-wrap;'
    + 'word-break:break-word}'
    + '.df-sent .lb{font-size:10.5px;font-weight:700;color:#64748b;letter-spacing:.04em;'
    + 'margin-right:4px;text-transform:uppercase}'
    + '.df-sent .rt{font-size:10.5px;font-weight:700;margin-left:4px}'
    + '.df-sent .rt.good{color:#059669}.df-sent .rt.ok{color:#6b7280}.df-sent .rt.bad{color:#dc2626}'
    + '.df-c textarea:focus{outline:2px solid #bfdbfe;border-color:#3b82f6}'
    + '.df-empty{color:#9ca3af;font-size:12.5px;text-align:center;padding:30px 10px;line-height:1.8}'
    + '#dfFoot{flex:0 0 auto;border-top:1px solid #e5e7eb;padding:10px 12px 12px;background:#fafafa}'
    + '#dfGeneral{width:100%;box-sizing:border-box;min-height:52px;max-height:120px;resize:vertical;'
    + 'border:1px solid #d7dbe0;border-radius:8px;padding:7px 9px;font-size:12.5px;line-height:1.55;'
    + 'font-family:inherit;color:#111827;background:#fff}'
    + '#dfGeneral:focus{outline:2px solid #bfdbfe;border-color:#3b82f6}'
    + '#dfRow{display:flex;gap:8px;align-items:center;margin-top:8px}'
    + '#dfSend{flex:1 1 auto;height:34px;border:0;border-radius:8px;background:#2563eb;color:#fff;'
    + 'font-size:13px;font-weight:600;cursor:pointer;font-family:inherit}'
    + '#dfSend:hover{background:#1d4ed8}'
    + '#dfSend:disabled{background:#93b4f6;cursor:default}'
    + '#dfClear{height:34px;padding:0 10px;border:1px solid #d7dbe0;border-radius:8px;background:#fff;'
    + 'font-size:12px;cursor:pointer;color:#6b7280;font-family:inherit}'
    + '#dfClear:hover{color:#dc2626;border-color:#fca5a5}'
    + '#dfStat{font-size:11px;color:#6b7280;margin-top:6px;line-height:1.5}'
    + '#dfToast{position:absolute;right:0;bottom:56px;background:#111827;color:#fff;font-size:12.5px;'
    + 'padding:9px 14px;border-radius:10px;box-shadow:0 8px 24px rgba(0,0,0,.3);display:none}'
    + '#dfToast.on{display:block}'
    + '@media (max-width:820px){'
    /*
     * ── 手機版：降級成「只有一個小圖示」，不寫字 ──────────────────
     * 工單 §3-4 要求「≤820px 隱藏或收合至不遮擋圖表縮放／全螢幕列」。
     *
     * 為什麼選「收合成圖示」而不是整個隱藏：
     *   這是本機 Demo 的評分入口，整塊藏掉等於手機版完全無法回饋，
     *   而回饋清單裡有幾項（#zoomBar、#priceChart 的手機版）**只在
     *   手機版才存在**，藏掉就永遠收不到那幾項的意見。
     *   收合成 36×36 圓形圖示既留住入口，佔位也只有原本 88×44 的 1/3。
     *
     * 為什麼 bottom 用 96px 而不是 12px：
     *   手機版底部是固定的圖表工具列（縮放／全螢幕）。貼在 12px 會直接
     *   壓在那一列上 —— 那正是工單要避免的遮擋。
     *   96px 讓它落在工具列**之上**，仍是大拇指可及的右下角。
     */
    + '  #dfRoot{right:10px;bottom:96px;left:auto}'
    + '  #dfFab{width:36px;height:36px;min-width:36px;padding:0;border-radius:18px;'
    + 'justify-content:center;gap:0;box-shadow:0 4px 14px rgba(0,0,0,.24)}'
    + '  #dfFab .df-lab{display:none}'
    + '  #dfFab .n{position:absolute;top:-4px;right:-4px;min-width:16px;height:16px;'
    + 'font-size:10px;padding:0 4px;border-radius:8px;border:1.5px solid #fff}'
    + '  #dfFab{position:relative}'
    + '  #dfPanel{position:fixed;left:12px;right:12px;bottom:64px;width:auto;max-height:74vh}'
    /*
     * 讓位狀態：與縮放列／圖表工具列重疊時收起來。
     * 用 opacity + transform 而不是 display:none —— 保留 transition，
     * 使用者才看得出「它只是讓開」而不是「壞掉消失了」。
     * pointer-events:none 是關鍵：淡出過程中若還能點，等於沒讓位。
     */
    + '  #dfRoot.df-yield{opacity:0;transform:translateY(8px);pointer-events:none}'
    + '  #dfRoot{transition:opacity .16s ease,transform .16s ease}'
    + '}';
  var st = document.createElement('style');
  st.id = 'dfStyle';
  st.textContent = css;
  document.head.appendChild(st);

  /* ==================== DOM ==================== */
  var root = document.createElement('div');
  root.id = 'dfRoot';
  root.innerHTML = ''
    + '<button id="dfFab" type="button" aria-expanded="false">'
    +   '<span class="df-lab">元件評分</span><span class="n" id="dfCount" hidden>0</span>'
    + '</button>'
    + '<div id="dfPanel" role="dialog" aria-label="Demo 元件評分">'
    +   '<header>'
    +     '<div>'
    +       '<h3>元件評分</h3>'
    +       '<div class="meta">點「好／普通／不好」就好，想補一句再寫。<br>'
    +         '每個元件下方都有「想補充？」欄位；只想留言、不想評分也可以。<br>'
    +         '只列這頁實際看得到的元件。</div>'
    +     '</div>'
    +     '<button id="dfClose" type="button" aria-label="關閉">×</button>'
    +   '</header>'
    +   '<div id="dfBody"></div>'
    +   '<div id="dfFoot">'
    +     '<textarea id="dfGeneral" placeholder="還有別的想法？（這頁或整體都可以，可留空。只想留言不想評分也可以）"></textarea>'
    +     '<div id="dfRow">'
    +       '<button id="dfSend" type="button">送出</button>'
    +       '<button id="dfClear" type="button">重設</button>'
    +     '</div>'
    +     '<div id="dfStat"></div>'
    +   '</div>'
    + '</div>'
    + '<div id="dfToast"></div>';
  document.body.appendChild(root);

  var fab = root.querySelector('#dfFab');
  var panel = root.querySelector('#dfPanel');
  var bodyEl = root.querySelector('#dfBody');
  var genEl = root.querySelector('#dfGeneral');
  var sendEl = root.querySelector('#dfSend');
  var clearEl = root.querySelector('#dfClear');
  var statEl = root.querySelector('#dfStat');
  var countEl = root.querySelector('#dfCount');
  var toastEl = root.querySelector('#dfToast');

  /* 本輪評分：comp -> { rating, text } */
  var marks = {};

  /**
   * 這頁「已經送出過」的紀錄：comp -> [{ rating, text }]。
   *
   * ── 為什麼需要這一份（這是「補充意見好像被刪掉了」的真正原因）──
   *
   * 原本送出成功後做的事是：`marks = {}` 然後 render()。
   * 於是使用者剛打完的那段話從面板上**完全消失** ——
   * 資料確實存進 data/demo-feedback.json 了（loadExisting 還把
   * 總筆數從 21 改成 22），但畫面上一個字都看不到。
   *
   * 使用者不會去讀那個檔案。他看到的是「我寫的東西不見了」，
   * 最合理的推論就是「這個功能被刪掉了」。而 loadExisting() 只更新
   * 底部那行「已累積 N 筆」，正好坐實了這個推論：數字變了，文字沒了。
   *
   * 所以送出後要保留「我剛寫了什麼」，以唯讀區塊顯示在元件卡片下方。
   * 唯讀而不是回填輸入框，避免重複送出。
   */
  var sent = {};

  /* ==================== 工具 ==================== */
  function pageTag() {
    var h = location.hash.replace(/^#/, '');
    return h || '/';
  }
  function routeKey() {
    var p = pageTag();
    if (/^\/detail\//i.test(p)) return 'detail';
    if (/^\/screen/i.test(p)) return 'screen';
    if (/^\/macro/i.test(p)) return 'macro';
    return 'home';
  }
  function isMobile() { return window.innerWidth <= 820; }
  function esc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function viewportTag() { return window.innerWidth + '×' + window.innerHeight; }

  function toast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.add('on');
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { toastEl.classList.remove('on'); }, 2200);
  }

  /**
   * 這頁掛載了哪些元件。
   *
   * 判斷標準刻意用「存在且未被整頁隱藏」，而不是「此刻有沒有渲染出尺寸」。
   * 原因：這個 App 很多區塊是**收合/分頁**狀態 —— 例如 #/screen 的
   * #screenForm 包在 .sc-panel 裡，預設 display:none，要使用者點開才出現。
   * 若用 getBoundingClientRect 判斷，這些元件會被誤判成「不存在」，
   * 於是選股頁的清單只剩頂部兩條，正好漏掉最該評的那些。
   *
   * 所以只看兩件事：
   *   ① selector 找得到（這頁真的有這個元件）
   *   ② 它沒有一個祖先被 display:none 掉到「整個路由層級」
   * 收合面板是使用者自己能展開的，元件本身仍是這頁的一部分。
   */
  function isInPage(el) {
    if (!el) return false;
    // 往上找：只要碰到 body，就算這頁的一員
    var n = el;
    while (n && n !== document.body) {
      var cs = getComputedStyle(n);
      if (cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
      if (cs.display === 'none') {
        /*
         * 收合面板（.sc-panel 這類）不算「不在這頁」——
         * 它有 id、有內容，只是預設收起來。
         * 反之，整個 tab-panel 被隱藏（非當前分頁）也算這頁的元件，
         * 因為使用者切過去就會看到，而他確實需要評它。
         */
        return true;
      }
      n = n.parentElement;
    }
    return true;
  }

  function currentComponents() {
    var rk = routeKey();
    var mob = isMobile();
    return REGISTRY.filter(function (c) {
      if (c.routes && c.routes.indexOf(rk) === -1) return false;
      if (c.mobileOnly && !mob) return false;
      if (c.desktopOnly && mob) return false;
      return isInPage(document.querySelector(c.sel));
    });
  }

  function ratedCount() {
    return Object.keys(marks).filter(function (k) {
      var m = marks[k];
      return m && (m.rating || (m.text && m.text.trim()));
    }).length;
  }

  function syncBadge() {
    var n = ratedCount();

    if (n > 0) { countEl.textContent = n; countEl.hidden = false; }
    else countEl.hidden = true;
    statEl.textContent = n
      ? '已標記 ' + n + ' 個元件，按「送出」才會存檔'
      : '尚未標記任何元件';
  }

  /* ==================== 渲染 ==================== */
  function render() {
    var list = currentComponents();
    if (!list.length) {
      bodyEl.innerHTML = '<div class="df-empty">這頁目前沒有可評分的元件。<br>'
        + '（可能在載入中，稍等再開，或用下面的欄位寫整體意見）</div>';
      syncBadge();
      return;
    }

    var groups = {};
    var order = [];
    list.forEach(function (c) {
      if (!groups[c.group]) { groups[c.group] = []; order.push(c.group); }
      groups[c.group].push(c);
    });

    var html = '';
    order.forEach(function (g) {
      html += '<div class="grp">' + esc(g) + '</div>';
      groups[g].forEach(function (c) {
        var m = marks[c.comp] || {};
        var has = !!m.rating;
        /* 這頁已送出過的紀錄（見 sent 的註解）。
           只顯示最新一筆：這是「確認我剛寫的話還在」的介面，
           不是留言歷史。歷史在 data/demo-feedback.json 裡。 */
        var prev = (sent[c.comp] && sent[c.comp].length)
          ? sent[c.comp][sent[c.comp].length - 1] : null;
        var prevHtml = '';
        if (prev) {
          var rtm = prev.rating && RATING_META[prev.rating] ? RATING_META[prev.rating] : null;
          prevHtml = '<div class="df-sent">'
            + '<span class="lb">已送出</span>'
            + esc(prev.text || '（只評分，未留言）')
            + (rtm ? '<span class="rt ' + rtm.cls + '">' + rtm.t + '</span>' : '')
            + '</div>';
        }
        html += '<div class="df-c' + (has ? ' rated' : '') + '" data-comp="' + esc(c.comp) + '">'
          + '<div class="row1">'
          + '<span class="nm">' + esc(c.label) + '</span>'
          + '<span class="btns">'
          + ['good', 'ok', 'bad'].map(function (k) {
              var on = m.rating === k ? ' on ' + RATING_META[k].cls : '';
              return '<button type="button" data-r="' + k + '" class="' + on.trim() + '">'
                + RATING_META[k].t + '</button>';
            }).join('')
          + '</span>'
          + '</div>'
          + (c.hint ? '<div class="hint">' + esc(c.hint) + '</div>' : '')
          + '<textarea data-note="1" placeholder="想補充？（可留空）">' + esc(m.text || '') + '</textarea>'
          + prevHtml
          + '</div>';
      });
    });
    bodyEl.innerHTML = html;

    /* 綁事件（用委派，重建 DOM 不必重綁） */
    bodyEl.querySelectorAll('.df-c').forEach(function (card) {
      var comp = card.getAttribute('data-comp');
      card.querySelectorAll('.btns button').forEach(function (b) {
        b.addEventListener('click', function () {
          var r = b.getAttribute('data-r');
          var m = marks[comp] || { rating: null, text: '' };
          // 再點同一個 = 取消
          m.rating = (m.rating === r) ? null : r;
          marks[comp] = m;
          card.querySelectorAll('.btns button').forEach(function (x) {
            var xr = x.getAttribute('data-r');
            x.className = (m.rating === xr) ? ('on ' + RATING_META[xr].cls) : '';
          });
          card.classList.toggle('rated', !!m.rating);
          syncBadge();
          if (m.rating) {
            var ta = card.querySelector('textarea');
            if (ta && m.rating === 'bad' && !ta.value) setTimeout(function () { ta.focus(); }, 30);
          }
        });
      });
      var ta = card.querySelector('textarea');
      if (ta) {
        ta.addEventListener('input', function () {
          var m = marks[comp] || { rating: null, text: '' };
          m.text = ta.value;
          marks[comp] = m;
          syncBadge();
        });
      }
    });

    /* 高亮：滑過某一列時，把頁面上對應的區塊描一圈，讓使用者確認「就是這個」 */
    bodyEl.querySelectorAll('.df-c').forEach(function (card) {
      card.addEventListener('mouseenter', function () {
        var c = REGISTRY.filter(function (x) { return x.comp === card.getAttribute('data-comp'); })[0];
        if (!c) return;
        var el = document.querySelector(c.sel);
        if (!el) return;
        el.style.outline = '2px solid #6366f1';
        el.style.outlineOffset = '2px';
        card._hl = el;
      });
      card.addEventListener('mouseleave', function () {
        if (card._hl) { card._hl.style.outline = ''; card._hl.style.outlineOffset = ''; card._hl = null; }
      });
    });

    syncBadge();
  }

  /* ==================== 送出 ==================== */
  function submit() {
    var rk = routeKey();
    var pg = pageTag();
    var vp = viewportTag();
    var items = [];

    Object.keys(marks).forEach(function (comp) {
      var m = marks[comp];
      if (!m) return;
      var text = (m.text || '').trim();
      if (!m.rating && !text) return;
      var def = REGISTRY.filter(function (x) { return x.comp === comp; })[0] || {};
      items.push({
        comp: comp,
        compLabel: def.label || comp,
        rating: m.rating || null,
        text: text,
        page: pg,
        viewport: vp,
      });
    });

    var general = genEl.value.trim();
    if (general) {
      items.push({ comp: 'general', compLabel: '整體意見', rating: null, text: general, page: pg, viewport: vp });
    }

    if (!items.length) {
      toast('先點一個「好／普通／不好」，或寫點東西');
      return;
    }

    sendEl.disabled = true;
    sendEl.textContent = '送出中…';
    fetch('/api/demo-feedback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: items }),
    })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        if (!j || !j.ok) throw new Error((j && j.error && j.error.message) || '送出失敗');
        /* 先記下「剛送出什麼」，再清空輸入區。
           順序不能相反：清空之後就沒有東西可以記了，而記下來的內容
           正是使用者回頭確認「我寫的話還在」的唯一依據。
           注意這裡記的是**送出成功**的那批 items（伺服器已接受），
           不是 marks —— 若中途有項目被伺服器拒絕，畫面不該說它已送出。 */
        items.forEach(function (it) {
          var key = it.comp;
          if (!sent[key]) sent[key] = [];
          sent[key].push({ rating: it.rating, text: it.text });
          if (sent[key].length > 5) sent[key] = sent[key].slice(-5);
        });
        marks = {};
        genEl.value = '';
        render();
        /*
         * ── 唯讀環境要說實話（v1.0.94 · 工單 §3-4 環境容錯）────────
         * 伺服器會帶回 storage.persistent。Render 這類唯讀部署沒有可寫的
         * 檔案系統，資料只在記憶體裡 —— 實例一閒置被回收就全部消失。
         *
         * 若照舊一律說「已存下」，使用者會以為意見交到了，
         * 但我們其實一筆都沒留住。那不是容錯，是騙人。
         * 所以分兩種講法，且**不拋錯、不紅字、console 乾淨**：
         *   persistent=true  → 「已存下 N 筆，謝謝」
         *   persistent=false → 「已記錄 N 筆（此環境無法存檔，重啟後會消失）」
         */
        var st = (j && j.storage) || null;
        if (st && st.persistent === false) {
          toast('已記錄 ' + j.added + ' 筆（此環境無法存檔，重啟後會消失）');
        } else {
          toast('已存下 ' + j.added + ' 筆，謝謝');
        }
        loadExisting();
      })
      .catch(function (e) { toast('送出失敗：' + e.message); })
      .finally(function () {
        sendEl.disabled = false;
        sendEl.textContent = '送出';
        syncBadge();
      });
  }

  /* 已存筆數（顯示在底部，讓使用者知道我確實收到了） */
  function loadExisting() {
    fetch('/api/demo-feedback', { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        var n = (j && j.items) ? j.items.length : 0;
        if (n > 0) statEl.textContent = '本次 Demo 已累積 ' + n + ' 筆回饋（含你剛送出的）';
      })
      .catch(function () {});
  }

  /* ==================== 開關 ==================== */
  function open() {
    panel.classList.add('open');
    fab.setAttribute('aria-expanded', 'true');
    render();
    loadExisting();
  }
  function close() {
    panel.classList.remove('open');
    fab.setAttribute('aria-expanded', 'false');
  }

  fab.addEventListener('click', function () {
    if (panel.classList.contains('open')) close(); else open();
  });
  root.querySelector('#dfClose').addEventListener('click', close);
  sendEl.addEventListener('click', submit);
  clearEl.addEventListener('click', function () {
    marks = {};
    genEl.value = '';
    render();
    toast('已重設，尚未送出的標記都清掉了');
  });
  genEl.addEventListener('keydown', function (e) {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); submit(); }
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && panel.classList.contains('open')) close();
  });

  /* ==================== 手機版安全區（§3-4 防遮擋）====================
   *
   * 為什麼固定 bottom 不夠：`bottom:96px` 對「捲到圖表剛好停在那裡」
   * 是安全的，但實測 390×844 時 `#zoomBar` 落在 y 704–827 ——
   * 浮鈕（y 712–748）直接壓在縮放列上，而那正是工單要求不能擋的地方。
   *
   * 為什麼不用 `bottom: calc(...)`：縮放列在同一個 document 裡會跟著
   * 捲動移動，它的位置不是常數。唯一可靠的做法是**量測**：
   * 浮鈕所在的矩形與「受保護元素」的矩形有沒有相交，相交就收起來。
   *
   * 收起的語意是「暫時讓位」，不是永久隱藏：
   * 使用者一捲動、或視窗一改變，就重新量一次；一旦不再重疊就立刻回來。
   * 這樣「手機版仍可回饋」與「不遮擋縮放列」兩個要求同時成立。
   *
   * ⚠ 只保護「真的位於視窗內」的元素 —— 捲到頁尾時縮放列在視窗外，
   *   那時浮鈕回來是正確的，不是漏判。
   * ⚠ 桌機不跑這段（由 CSS 的 fixed 定位解決）；這裡只處理 ≤820px。
   */
  var PROTECTED = ['#zoomBar', '#zoomGroup', '.zoom-group', '.chart-tools', '#fsBtn', '#zoomRange'];
  var MQ_MOBILE = window.matchMedia ? window.matchMedia('(max-width: 820px)') : null;

  function overlaps(a, b) {
    return !(a.right < b.left || a.left > b.right || a.bottom < b.top || a.top > b.bottom);
  }

  function syncFabSafeArea() {
    if (!MQ_MOBILE) return;
    if (!MQ_MOBILE.matches) {
      root.classList.remove('df-yield');
      return;
    }
    /* 面板開著時不讓位：使用者正在寫意見，把面板收掉比遮擋更糟。 */
    if (panel.classList.contains('open')) {
      root.classList.remove('df-yield');
      return;
    }
    var fr = fab.getBoundingClientRect();
    if (!fr.width) return;
    var hit = false;
    for (var i = 0; i < PROTECTED.length && !hit; i += 1) {
      var nodes = document.querySelectorAll(PROTECTED[i]);
      for (var j = 0; j < nodes.length; j += 1) {
        var r = nodes[j].getBoundingClientRect();
        if (r.width < 4 || r.height < 4) continue;
        /* 只算「在視窗內」的：捲出畫面外的元素不構成遮擋 */
        if (r.bottom <= 0 || r.top >= window.innerHeight) continue;
        if (overlaps(fr, r)) { hit = true; break; }
      }
    }
    root.classList.toggle('df-yield', hit);
  }

  var safeTimer = null;
  function queueSafeArea() {
    if (safeTimer) return;
    safeTimer = setTimeout(function () {
      safeTimer = null;
      syncFabSafeArea();
    }, 120);
  }
  window.addEventListener('scroll', queueSafeArea, { passive: true });
  window.addEventListener('resize', queueSafeArea);
  if (MQ_MOBILE && MQ_MOBILE.addEventListener) MQ_MOBILE.addEventListener('change', queueSafeArea);
  queueSafeArea();

  /* 換頁 / 改變視窗大小 → 元件清單可能不同，重畫 */
  var rerender = function () {
    if (panel.classList.contains('open')) render();
  };
  window.addEventListener('hashchange', rerender);
  var rt = null;
  window.addEventListener('resize', function () {
    clearTimeout(rt);
    rt = setTimeout(rerender, 300);
  });

  loadExisting();
})();
