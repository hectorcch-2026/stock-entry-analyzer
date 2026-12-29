/* ===================================================
   指數名稱對照（原看盤工作台分屏模組已退場）
   ---------------------------------------------------
   取消頂部 60% 鎖定分屏與雙重捲軸，讓互動 K 線圖回歸
   自然單頁流；此處僅保留指數中文名對照供 app.js 標題使用。
   全檔純 ES5（var / function）。
   =================================================== */
(function () {
  'use strict';

  var SA = (window.SA = window.SA || {});

  var INDEX_NAMES = {
    '^GSPC': '標普 500',
    '^NDX': '納斯達克 100',
    '^IXIC': '納斯達克綜合',
    '^DJI': '道瓊工業',
    '^SOX': '費城半導體',
    '^VIX': 'VIX 恐慌指數',
    '^HSI': '恒生指數',
    '^TWII': '台灣加權',
    '^KS11': '韓國綜合',
    '^N225': '日經 225',
  };

  SA.cockpit = {
    indexName: function (sym) {
      var k = String(sym || '').trim().toUpperCase();
      return INDEX_NAMES[k] || null;
    },
    isActive: function () { return false; },
    sync: function () {},
    mount: function () {},
    unmount: function () {},
  };
})();
