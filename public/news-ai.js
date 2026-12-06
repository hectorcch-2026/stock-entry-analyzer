/* ===================================================
   新聞與 AI 分析（個股頁）+ 版塊輪動 × 宏觀經濟（RRG 頁）

   為什麼獨立成一支而不是併進 app.js：
     app.js 已 2900 行且被 19 個測試鎖住 DOM 契約，任何插入都可能
     破壞既有回歸。本檔只依賴 common.js 的 SA.*（格式化 / api / esc），
     不碰 app.js 內部函式，呈現失敗時也只影響自己的卡片。

   語言限制：全檔 ES5（var / function），與全站既有前端一致。
   =================================================== */
(function (global) {
  'use strict';

  var SA = global.SA || {};
  var doc = global.document;

  function $(id) { return doc.getElementById(id); }
  function esc(s) { return (SA.esc || function (x) { return String(x == null ? '' : x); })(s); }
  function fmt(v, d) { return (SA.fmt || function (x) { return x; })(v, d); }

  /* ---------------- 情緒 / 象限 / 流向 的呈現對照 ---------------- */

  /* 情緒顏色：刻意**不**用紅漲綠跌。
     紅綠在此代表「新聞正面／負面」，與股價漲跌是不同語義；
     若沿用漲跌色，使用者會把「新聞利空」誤讀成「股價下跌」。
     改用藍（正面）／橘（負面）／灰（中性），並一律附文字標籤。 */
  var SENTI = {
    positive: { cn: '偏多', cls: 's-pos' },
    negative: { cn: '偏空', cls: 's-neg' },
    neutral: { cn: '中性', cls: 's-neu' },
    mixed: { cn: '多空分歧', cls: 's-mix' },
  };

  var QUAD = {
    leading: { cn: '領先', cls: 'q-leading' },
    weakening: { cn: '弱化', cls: 'q-weakening' },
    lagging: { cn: '落後', cls: 'q-lagging' },
    improving: { cn: '改善', cls: 'q-improving' },
  };

  var FLOW = {
    inflow: { cn: '資金流入', arrow: '▲', cls: 'f-in' },
    outflow: { cn: '資金流出', arrow: '▼', cls: 'f-out' },
    neutral: { cn: '流向中性', arrow: '–', cls: 'f-neu' },
  };

  var IMPACT_DIR = { up: '偏向上行', down: '偏向下行', neutral: '中性' };
  var IMPACT_MAG = { large: '幅度較大', moderate: '幅度中等', small: '幅度有限' };
  var PRICED = {
    yes: '已反映於價格',
    partially: '部分已反映',
    no: '尚未反映',
    unknown: '是否已反映未知',
  };

  function qcn(q) { return (QUAD[q] || {}).cn || q || '—'; }
  function qcls(q) { return (QUAD[q] || {}).cls || ''; }
  function scn(s) { return (SENTI[s] || {}).cn || s || '—'; }
  function scls(s) { return (SENTI[s] || {}).cls || 's-neu'; }

  /** 相對時間：把 ISO 時間轉成「3 小時前」這種可讀字串 */
  function ago(iso) {
    if (!iso) return '';
    var t = new Date(iso).getTime();
    if (!isFinite(t)) return '';
    var mins = Math.round((Date.now() - t) / 60000);
    if (mins < 1) return '剛剛';
    if (mins < 60) return mins + ' 分鐘前';
    var hrs = Math.round(mins / 60);
    if (hrs < 24) return hrs + ' 小時前';
    var days = Math.round(hrs / 24);
    if (days < 30) return days + ' 天前';
    return Math.round(days / 30) + ' 個月前';
  }

  /** 把 ISO 時間轉成「11-26 08:00」這種短格式（含時區偏移，避免誤讀） */
  function shortTime(iso) {
    if (!iso) return '—';
    var d = new Date(iso);
    if (!isFinite(d.getTime())) return '—';
    function p(n) { return (n < 10 ? '0' : '') + n; }
    return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  function shortDate(s) {
    if (!s) return '—';
    var m = String(s).match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m) return m[1] + '-' + m[2] + '-' + m[3];
    return String(s);
  }

  /* ===================================================
     一、個股：新聞與 AI 分析
     =================================================== */

  var newsState = { symbol: null, mode: 'auto', loading: false, seq: 0, sides: null };

  /** 只允許 http:// 或 https:// 連結，防止 javascript: / data: 等協議注入 */
  function safeHref(url) {
    if (typeof url !== 'string') return null;
    var trimmed = url.replace(/^\s+|\s+$/g, '');
    if (!trimmed) return null;
    return /^https?:\/\//i.test(trimmed) ? trimmed : null;
  }

  function extractSideTexts(list) {
    var out = [];
    if (!Array.isArray(list)) return out;
    for (var i = 0; i < list.length; i++) {
      var item = list[i];
      var txt = typeof item === 'string'
        ? item
        : (item && (item.point || item.title || item.text) ? String(item.point || item.title || item.text) : '');
      txt = txt.replace(/\s+/g, ' ').trim();
      if (txt) out.push(txt);
    }
    return out;
  }

  function lastSides() {
    if (!newsState.sides) return null;
    var s = newsState.sides;
    return {
      symbol: s.symbol || null,
      bull: s.bull.slice(),
      bear: s.bear.slice(),
      sentiment: s.sentiment || null,
      focus: s.focus || null,
    };
  }

  /**
   * 載入並渲染新聞 AI 區塊。
   * @param {string} symbol
   * @param {object} [opts] { mode, refresh, name }
   */
  function loadNewsAi(symbol, opts) {
    var o = opts || {};
    var card = $('newsAiCard');
    if (!card || !symbol) return;

    var prevSym = newsState.symbol ? String(newsState.symbol).toUpperCase() : null;
    var nextSym = String(symbol).toUpperCase();
    if (prevSym !== nextSym) {
      newsState.sides = null;
      if (global.__saNewsSides && global.__saNewsSides.symbol
          && String(global.__saNewsSides.symbol).toUpperCase() !== nextSym) {
        global.__saNewsSides = null;
      }
    }
    newsState.symbol = symbol;
    if (o.mode) newsState.mode = o.mode;

    // 競態防護：切換股票時，舊請求可能比新請求晚回來而蓋掉新內容。
    // 用序號比對，只採用最後一次請求的結果。
    var seq = ++newsState.seq;
    newsState.loading = true;

    showLoading('newsAi', true);
    showEmpty('newsAi', null);

    var q = '/api/stock-news-ai?symbol=' + encodeURIComponent(symbol)
      + '&mode=' + encodeURIComponent(newsState.mode);
    if (o.name) q += '&name=' + encodeURIComponent(o.name);
    if (o.refresh) q += '&refresh=1';

    SA.api(q).then(function (d) {
      if (seq !== newsState.seq) return; // 已被更新的請求取代
      newsState.loading = false;
      showLoading('newsAi', false);
      renderNewsAi(d);
    }).catch(function (err) {
      if (seq !== newsState.seq) return;
      newsState.loading = false;
      showLoading('newsAi', false);
      var e = SA.describeError ? SA.describeError(err) : { title: '載入失敗', message: err.message };
      showEmpty('newsAi', {
        title: e.title,
        msg: e.message + (e.hint ? ' ' + e.hint : ''),
      });
    });
  }

  function renderNewsAi(d) {
    var body = $('newsAiBody');
    if (!body || !d) return;

    var ai = d.ai || {};
    var news = d.news || {};
    var prov = d.provenance || {};

    // 標題右側徽章：模式 + 則數
    var badge = $('newsAiBadge');
    if (badge) {
      var modeCn = ai.mode === 'llm' ? 'AI 模型分析' : '規則層分析';
      badge.textContent = modeCn + ' · ' + (news.count || 0) + ' 則';
      badge.className = 'news-ai-badge' + (ai.mode === 'llm' ? ' is-llm' : ' is-rule');
      badge.title = ai.mode === 'llm'
        ? '由 ' + (prov.aiModel || 'LLM') + ' 產出摘要與研判'
        : '未啟用模型或模型失敗，改以規則層（關鍵詞＋技術面）產生';
    }

    body.hidden = false;

    /* --- 情緒量表 --- */
    var score = typeof ai.score === 'number' ? ai.score : null;
    var gauge = $('newsAiGauge');
    if (gauge) gauge.innerHTML = gaugeSvg(score);

    var scoreEl = $('newsAiScore');
    if (scoreEl) {
      scoreEl.textContent = score == null ? '—' : (score > 0 ? '+' : '') + score.toFixed(2);
      scoreEl.className = scls(ai.sentiment);
    }
    var sentiEl = $('newsAiSentiment');
    if (sentiEl) {
      sentiEl.textContent = scn(ai.sentiment) + (ai.confidence ? '（信心 ' + confCn(ai.confidence) + '）' : '');
    }

    /* --- 摘要 --- */
    var sum = $('newsAiSummary');
    if (sum) sum.textContent = ai.summary || '—';

    /* --- ① 市場焦點 ---
       focus 來自後端 sides（LLM 或規則層），若缺席就退回 ai.summary，
       絕不留白：這一句是整張卡最上方的結論，空白等於沒有重點。 */
    var sides = d.sides || null;
    var focusEl = $('newsAiFocus');
    var focusText = (sides && sides.focus) || ai.summary || '—';
    if (focusEl) {
      focusEl.textContent = focusText;
    }

    var renderedSym = d.symbol || newsState.symbol
      || (SA.state && SA.state.data && SA.state.data.meta && SA.state.data.meta.symbol)
      || null;
    newsState.sides = {
      symbol: renderedSym ? String(renderedSym).toUpperCase() : null,
      bull: extractSideTexts(sides && sides.bull),
      bear: extractSideTexts(sides && sides.bear),
      sentiment: (sides && sides.sentiment) || ai.sentiment || null,
      focus: (sides && sides.focus) || ai.summary || null,
    };
    global.__saNewsSides = lastSides();

    /* --- ② 關鍵字與主題（需求 1） --- */
    renderKeywords(d.keywords);

    /* --- ③ 由關鍵字衍生的觀點與依據（需求 2） --- */
    renderViewpoints(d.viewpoints);

    /* --- ④ 結構化匯報（需求 3） --- */
    renderReport(d.report);

    /* --- ② 看好／看跌 雙欄 --- */
    if (sides) {
      renderSidesColumn($('newsAiBullList'), $('newsAiBullCount'), sides.bull, 'bull');
      renderSidesColumn($('newsAiBearList'), $('newsAiBearCount'), sides.bear, 'bear');

      var sidesHint = $('newsAiSidesHint');
      if (sidesHint) {
        var howCn = sides.mode === 'llm'
          ? '由 AI 逐則閱讀正文後分類'
          : '由片語方向詞典與正文關鍵句抽取';
        sidesHint.textContent = howCn
          + (sides.financialFacts && sides.financialFacts.available ? '，並對照最新財報' : '');
      }
    }

    /* --- ③ 結合財務狀況的解讀 --- */
    var finRead = $('newsAiFinRead');
    if (finRead) {
      var readText = (sides && sides.financial && sides.financial.read) || '';
      finRead.textContent = readText || '目前沒有可用的財報資料，僅就新聞內容判讀。';
    }

    // 財務事實小卡：只放後端給的數字，前端不自行換算（避免與財報卡不一致）
    var finFacts = $('newsAiFinFacts');
    if (finFacts) {
      var ff = sides && sides.financialFacts;
      if (ff && ff.available && ff.facts && ff.facts.length) {
        var heal = {};
        for (var hi = 0; hi < (ff.health || []).length; hi++) {
          heal[ff.health[hi].item] = ff.health[hi].level;
        }
        var chips = '';
        for (var fi = 0; fi < ff.facts.length; fi++) {
          var f = ff.facts[fi];
          var shown = formatFinValue(f);
          var lv = heal[f.label];
          var lvShort = lv ? String(lv).split('（')[0] : '';
          var cls = 'fin-chip'
            + (lvShort === '高' ? ' lv-high' : lvShort === '低' ? ' lv-low' : '');
          chips += '<span class="' + cls + '" title="'
            + esc((ff.period ? '期間 ' + ff.period + '　' : '')
              + (ff.asOf ? '截止 ' + ff.asOf : '')) + '">'
            + esc(f.label) + ' <b>' + esc(shown) + '</b>'
            + (lvShort ? '·' + esc(lvShort) : '')
            + '</span>';
        }
        finFacts.innerHTML = chips;
      } else {
        finFacts.innerHTML = '';
      }
    }

    var finHint = $('newsAiFinHint');
    if (finHint) {
      var ffh = sides && sides.financialFacts;
      finHint.textContent = ffh && ffh.available
        ? (ffh.period ? ffh.period + '　' : '') + (ffh.asOf || '')
        : '未取得財報資料';
    }

    /* --- 標籤：信心 / 模式 / 版塊 --- */
    var tags = $('newsAiTags');
    if (tags) {
      var tagHtml = '';
      if (d.sector) {
        tagHtml += '<span class="news-ai-tag ' + qcls(d.sector.quadrant) + '">'
          + esc(d.sector.label) + ' · ' + qcn(d.sector.quadrant) + '</span>';
      }
      if (ai.confidence) {
        tagHtml += '<span class="news-ai-tag">信心 ' + esc(confCn(ai.confidence)) + '</span>';
      }
      var t = news.tiers || {};
      if (t.tier1) {
        tagHtml += '<span class="news-ai-tag is-t1">一線媒體 ' + t.tier1 + ' 則</span>';
      }
      tagHtml += '<span class="news-ai-tag">時間窗 ' + (news.window && news.window.days ? news.window.days + ' 天' : '—') + '</span>';
      tags.innerHTML = tagHtml;
    }

    /* --- 關鍵事件 --- */
    var evBox = $('newsAiEvents');
    if (evBox) {
      var evs = ai.keyEvents || [];
      if (!evs.length) {
        evBox.innerHTML = '<li class="news-ai-ev-empty">本次新聞未萃取到明顯的關鍵事件。</li>';
      } else {
        var html = '';
        for (var i = 0; i < evs.length; i++) {
          var ev = evs[i] || {};
          var dir = ev.impact === 'positive' ? 'up' : (ev.impact === 'negative' ? 'down' : 'neutral');
          html += '<li class="news-ai-ev">'
            + '<span class="news-ai-ev-dir ' + dir + '" aria-label="' + esc(IMPACT_DIR[dir]) + '">'
            + (dir === 'up' ? '▲' : dir === 'down' ? '▼' : '–') + '</span>'
            + '<span class="news-ai-ev-text">' + esc(ev.event) + '</span>'
            + '<span class="news-ai-ev-hz">' + esc(hzCn(ev.horizon)) + '</span>'
            + '</li>';
        }
        evBox.innerHTML = html;
      }
    }

    /* --- 對股價的潛在影響 --- */
    var pi = ai.priceImpact;
    var dirEl = $('newsAiImpactDir');
    var magEl = $('newsAiImpactMag');
    var pricedEl = $('newsAiImpactPriced');
    var textEl = $('newsAiImpactText');
    if (pi) {
      if (dirEl) {
        dirEl.textContent = IMPACT_DIR[pi.direction] || pi.direction;
        dirEl.className = 'news-ai-impact-dir ' + (pi.direction === 'up' ? 'up' : pi.direction === 'down' ? 'down' : 'neutral');
      }
      if (magEl) magEl.textContent = IMPACT_MAG[pi.magnitude] || pi.magnitude || '—';
      if (pricedEl) pricedEl.textContent = PRICED[pi.alreadyPricedIn] || '';
      if (textEl) textEl.textContent = pi.reasoning || '—';
    } else {
      if (dirEl) { dirEl.textContent = '未提供'; dirEl.className = 'news-ai-impact-dir neutral'; }
      if (magEl) magEl.textContent = '—';
      if (pricedEl) pricedEl.textContent = '';
      if (textEl) {
        textEl.textContent = '本次未能產生可靠的股價影響研判'
          + (ai.adjusted && ai.adjusted.length ? '（' + ai.adjusted.join('；') + '）' : '') + '。';
      }
    }

    // 版塊脈絡一句
    var secLine = d.sector
      ? '<span class="news-ai-sec">版塊：' + esc(d.sector.label) + '（' + esc(d.sector.key) + '）'
        + '，目前「' + qcn(d.sector.quadrant) + '」象限，'
        + 'RS-Ratio ' + fmt(d.sector.ratio, 2) + '、動能 ' + fmt(d.sector.momentum, 2)
        + '，在版塊內為第 ' + d.sector.rankInSector + ' 大持股（權重 ' + fmt(d.sector.weight, 2) + '%）。</span>'
      : '<span class="news-ai-sec muted">未取得版塊歸屬，未納入版塊相對強弱。</span>';

    /* --- 驅動因子 --- */
    var drvBox = $('newsAiDrivers');
    if (drvBox) {
      var drvs = ai.drivers || [];
      var dh = '<div class="news-ai-drv-title">研判依據與權重</div>';
      if (!drvs.length) {
        dh += '<div class="news-ai-drv-empty">無可用因子。</div>';
      } else {
        for (var j = 0; j < drvs.length; j++) {
          var dv = drvs[j] || {};
          var w = Math.max(0, Math.min(1, Number(dv.weight) || 0));
          var ddir = dv.direction === 'positive' ? 'up' : dv.direction === 'negative' ? 'down' : 'neutral';
          dh += '<div class="news-ai-drv">'
            + '<span class="news-ai-drv-name">' + esc(dv.factor) + '</span>'
            + '<span class="news-ai-drv-bar"><i style="width:' + (w * 100).toFixed(0) + '%" class="' + ddir + '"></i></span>'
            + '<span class="news-ai-drv-w">' + (w * 100).toFixed(0) + '%</span>'
            + '</div>';
        }
      }
      dh += secLine;
      drvBox.innerHTML = dh;
    }

    /* --- 新聞清單 --- */
    var list = $('newsAiList');
    var listHint = $('newsAiListHint');
    if (list) {
      var items = news.items || [];
      if (!items.length) {
        list.innerHTML = '<li class="news-ai-list-empty">'
          + '查無相關新聞。這不代表公司沒有動態，可能是期間內無媒體報導，或報導未包含可辨識的公司名稱。'
          + '</li>';
      } else {
        var lh = '';
        for (var k = 0; k < items.length; k++) {
          lh += newsItemHtml(items[k]);
        }
        list.innerHTML = lh;
      }
    }
    if (listHint) {
      var tot = news.totalBeforeLimit || news.count || 0;
      listHint.textContent = '共 ' + (news.count || 0) + ' 則'
        + (tot > (news.count || 0) ? '（原始 ' + tot + ' 則，已按相關性與權威性篩選）' : '')
        + '，時間範圍 ' + shortTime(news.window && news.window.from) + ' ~ ' + shortTime(news.window && news.window.to);
    }

    /* --- 來源與時間標註（需求明確要求） --- */
    var pv = $('newsAiProv');
    if (pv) {
      var parts = [];
      parts.push('<span class="news-ai-prov-item"><b>新聞時間範圍</b>'
        + shortTime(news.window && news.window.from) + ' ~ ' + shortTime(news.window && news.window.to)
        + '（近 ' + ((news.window && news.window.days) || '—') + ' 天）</span>');

      if (d.price && d.price.asOf) {
        parts.push('<span class="news-ai-prov-item"><b>價格資料</b>至 ' + shortTime(d.price.asOf) + '</span>');
      }

      var srcs = prov.sources || [];
      if (srcs.length) {
        var sArr = [];
        for (var s = 0; s < srcs.length; s++) {
          var sc = srcs[s];
          sArr.push(esc(sc.name) + (sc.ok === false ? '（失敗）' : ' ' + sc.count + ' 則'));
        }
        parts.push('<span class="news-ai-prov-item"><b>新聞來源</b>' + sArr.join('、') + '</span>');
      }

      var pubs = (prov.publishers || []).slice(0, 6);
      if (pubs.length) {
        var pArr = [];
        for (var p = 0; p < pubs.length; p++) {
          var pb = pubs[p];
          pArr.push('<span class="tier-badge t' + pb.tier + '">T' + pb.tier + '</span>'
            + esc(pb.name) + '×' + pb.count);
        }
        parts.push('<span class="news-ai-prov-item"><b>媒體分佈</b>' + pArr.join('、') + '</span>');
      }

      parts.push('<span class="news-ai-prov-item"><b>分析方法</b>'
        + (ai.mode === 'llm'
          ? esc(prov.aiModel || 'LLM') + '（' + esc(prov.aiVia || '—') + '）'
          : '規則層（關鍵詞情緒＋技術面）') + '</span>');

      parts.push('<span class="news-ai-prov-item"><b>產生時間</b>' + shortTime(prov.generatedAt || d.generatedAt) + '</span>');

      pv.innerHTML = parts.join('');
    }

    /* --- 提示 --- */
    var note = $('newsAiNote');
    if (note) {
      var notes = [];
      if (ai.note) notes.push(esc(ai.note));
      var cav = ai.caveats || [];
      for (var c = 0; c < cav.length; c++) notes.push(esc(cav[c]));
      if (prov.hantOk === false) {
        notes.push('模型輸出含有非繁體字元，已盡量修正，仍可能有殘留。');
      }
      if (d.priceContextAvailable === false) {
        notes.push('未取得價格資料，本次研判僅基於新聞，未納入技術面。');
      }
      var dg = prov.degraded || [];
      for (var g = 0; g < dg.length; g++) {
        notes.push('來源「' + esc(dg[g].source) + '」異常：' + esc(dg[g].message));
      }
      note.innerHTML = notes.length
        ? '<b>限制與提示</b>' + notes.map(function (x) { return '· ' + x; }).join('<br>')
        : '';
      note.hidden = !notes.length;
    }
  }

  /* ===================================================
     需求 1–3：關鍵字 / 觀點＋依據 / 結構化匯報
     ===================================================
     這三塊刻意寫成獨立函式，且都有「資料缺席就整塊隱藏」的行為。
     理由：後端若因任何原因沒給（舊版快取、上游失敗），
     畫面不該出現三個空殼標題——那比不顯示更讓人困惑。
     =================================================== */

  /* 類別顏色：與看好／看跌的紅綠區隔（那是股價語義，這裡是新聞主題）。
     沿用全站既有的 brand / warn / up / down 變數會混淆，
     所以用四種中性偏冷的色階，只做「分組辨識」用。 */
  var CAT_COLOR = {
    financial: 'c-fin',
    policy: 'c-pol',
    product: 'c-pro',
    market: 'c-mkt',
    risk: 'c-risk',
    other: 'c-oth',
  };

  function catCls(cat) { return CAT_COLOR[cat] || CAT_COLOR.other; }

  /** ② 關鍵字與主題 */
  function renderKeywords(kw) {
    var block = $('newsAiKwBlock');
    var chips = $('newsAiKwChips');
    var lineEl = $('newsAiKwLine');
    var rows = $('newsAiTopicRows');
    if (!block) return;

    var items = (kw && kw.items) || [];
    var topics = (kw && kw.topics) || [];

    /* 沒有關鍵字就整塊收起來。留著一個「—」的空區塊會讓使用者
       以為功能壞了，實際上是這批新聞本來就沒有共同主題。 */
    if (!items.length) {
      block.hidden = true;
      return;
    }
    block.hidden = false;

    if (lineEl) lineEl.textContent = (kw && kw.line) || '—';

    if (chips) {
      var ch = '';
      for (var i = 0; i < items.length; i++) {
        var k = items[i];
        /* 權重條用寬度表示，並在 title 裡帶出「出現在哪幾則」，
           這樣不佔版面也能追溯。 */
        var idxs = k.docIndexes || [];
        var tip = esc(k.label) + '：出現在第 ' + idxs.join('、') + ' 則新聞（強度 '
          + k.weight + '/100）';
        ch += '<span class="news-ai-kw ' + catCls(k.cat) + '" title="' + tip + '"'
          + ' data-kw="' + esc(k.label) + '">'
          + '<b class="news-ai-kw-label">' + esc(k.label) + '</b>'
          + '<span class="news-ai-kw-bar" aria-hidden="true">'
          + '<i style="width:' + Math.max(4, Math.min(100, k.weight)) + '%"></i>'
          + '</span>'
          + '<span class="news-ai-kw-cat">' + esc(k.catLabel) + '</span>'
          + '</span>';
      }
      chips.innerHTML = ch;
    }

    if (rows) {
      var rh = '';
      for (var t = 0; t < topics.length; t++) {
        var tp = topics[t];
        if (!tp.keywords || !tp.keywords.length) continue;
        rh += '<div class="news-ai-topic-row">'
          + '<span class="news-ai-topic-name ' + catCls(tp.cat) + '">' + esc(tp.catLabel) + '</span>'
          + '<span class="news-ai-topic-bar" aria-hidden="true">'
          + '<i style="width:' + Math.max(4, Math.min(100, tp.weight || 0)) + '%"></i></span>'
          + '<span class="news-ai-topic-kws">' + esc(tp.keywords.join('、')) + '</span>'
          + '</div>';
      }
      rows.innerHTML = rh;
    }
  }

  /** ③ 由關鍵字衍生的觀點與新聞依據 */
  function renderViewpoints(vp) {
    var block = $('newsAiVpBlock');
    var list = $('newsAiVpList');
    var hint = $('newsAiVpHint');
    if (!block || !list) return;

    var views = (vp && vp.views) || [];
    if (!views.length) {
      block.hidden = true;
      return;
    }
    block.hidden = false;

    if (hint) {
      hint.textContent = '由 ' + views.length + ' 個關鍵字衍生，共引用 '
        + countEvidence(views) + ' 條新聞原句';
    }

    var h = '';
    for (var i = 0; i < views.length; i++) {
      var v = views[i];

      /* 方向只影響左側色條與標籤，不用紅綠（那是股價語義）。
         dir 為 watch 時不給色條，避免把「還沒有定論」畫成傾向。 */
      var dirCls = v.dir === 'upside' ? 'vp-up' : v.dir === 'risk' ? 'vp-risk' : 'vp-watch';

      h += '<div class="news-ai-vp ' + dirCls + '">';

      /* 標頭：關鍵字 → 方向 → 證據數 */
      h += '<div class="news-ai-vp-head">'
        + '<span class="news-ai-vp-kw ' + catCls(v.cat) + '">' + esc(v.keyword) + '</span>'
        + '<span class="news-ai-vp-dir">' + esc(v.dirLabel) + '</span>'
        + '<span class="news-ai-vp-meta">'
        + v.evidenceCount + ' 條依據';
      /* 分歧提示：有反向證據時必須說出來，否則觀點看起來像單邊背書 */
      if (v.dissentCount > 0) {
        h += '<span class="news-ai-vp-dissent" title="有 '
          + v.dissentCount + ' 條證據的方向與整體結論相反">含反向 '
          + v.dissentCount + ' 條</span>';
      }
      h += '</span></div>';

      /* 觀點 */
      h += '<p class="news-ai-vp-claim">' + esc(v.claim) + '</p>';

      /* 為什麼重要（機制）：這是把「新聞」接到「投資判斷」的橋 */
      if (v.mechanism) {
        h += '<p class="news-ai-vp-mech"><span class="news-ai-vp-tag">為什麼重要</span>'
          + esc(v.mechanism) + '</p>';
      }

      /* 證據：每一條都連回原文，並標示是引用正文還是標題 */
      var ev = v.evidence || [];
      if (ev.length) {
        h += '<div class="news-ai-vp-ev-title">支撐依據</div><ul class="news-ai-vp-ev">';
        for (var j = 0; j < ev.length; j++) {
          var e = ev[j];
          var polCls = e.polarity === 'pos' ? 'ev-pos' : e.polarity === 'neg' ? 'ev-neg' : 'ev-flat';
          var src = e.publisher ? esc(e.publisher) : '來源';
          var eLink = safeHref(e.link);
          var head = eLink
            ? '<a href="' + esc(eLink) + '" target="_blank" rel="noopener noreferrer">#' + e.newsIndex + '</a>'
            : '#' + e.newsIndex;
          h += '<li class="news-ai-vp-ev-item ' + polCls + '">'
            + '<span class="news-ai-vp-ev-idx">' + head + '</span>'
            + '<blockquote class="news-ai-vp-quote">' + esc(e.quote) + '</blockquote>'
            + '<span class="news-ai-vp-ev-src">' + src
            + (e.ageText ? ' · ' + esc(e.ageText) : '')
            + (e.quoteFromTitle ? ' · 引自標題' : '') + '</span>'
            + '</li>';
        }
        h += '</ul>';
      }

      /* 須留意：每條觀點都配一個反面，避免變成單邊推薦 */
      if (v.caveat) {
        h += '<p class="news-ai-vp-caveat"><span class="news-ai-vp-tag">須留意</span>'
          + esc(v.caveat) + '</p>';
      }

      h += '</div>';
    }
    list.innerHTML = h;
  }

  function countEvidence(views) {
    var n = 0;
    for (var i = 0; i < views.length; i++) n += (views[i].evidence || []).length;
    return n;
  }

  /** ④ 結構化匯報（可整份複製） */
  function renderReport(rep) {
    var block = $('newsAiReportBlock');
    var box = $('newsAiReport');
    if (!block || !box) return;

    /* 只有標題與摘要、其他全空 → 視為沒有匯報，整塊隱藏。
       判準用 viewpoints/sources/concepts，因為那三塊是這份匯報的主體。
       為什麼要把 concepts 也算進來：實測有些個股的新聞全部是
       產業消息，LLM 找不到可支撐的觀點（viewpoints 為空）、
       也沒有引用來源，但概念分組與相關個股卻有內容。
       若只認 viewpoints/sources，那段內容會被整塊 hidden 吃掉，
       使用者完全看不到——明明算出來了卻不顯示，比算錯更難察覺。 */
    var hasVp = rep && rep.viewpoints && (rep.viewpoints.items || []).length;
    var hasSrc = rep && (rep.sources || []).length;
    var hasCc = rep && rep.concepts
      && ((rep.concepts.concepts || []).length || (rep.concepts.keywordStocks || []).length);
    if (!hasVp && !hasSrc && !hasCc) {
      block.hidden = true;
      return;
    }
    block.hidden = false;

    var h = '';

    /* 一、新聞摘要 */
    if (rep.summary && rep.summary.line) {
      h += '<div class="news-ai-rep-sec">'
        + '<h4 class="news-ai-rep-h"><span class="news-ai-rep-num">一</span>新聞摘要</h4>'
        + '<p class="news-ai-rep-p">' + esc(rep.summary.line) + '</p>'
        + '</div>';
    }

    /* 二、關鍵字 */
    var kws = (rep.keywords && rep.keywords.items) || [];
    if (kws.length) {
      h += '<div class="news-ai-rep-sec">'
        + '<h4 class="news-ai-rep-h"><span class="news-ai-rep-num">二</span>關鍵字</h4>'
        + '<ul class="news-ai-rep-kws">';
      for (var i = 0; i < kws.length; i++) {
        var k = kws[i];
        h += '<li><b class="' + catCls(k.cat) + '">' + esc(k.label) + '</b>'
          + '<span class="news-ai-rep-kw-meta">' + esc(k.catLabel) + ' · 強度 ' + k.weight
          + ' · 來源 ' + (k.newsIndexes || []).map(function (x) { return '#' + x; }).join('、')
          + '</span></li>';
      }
      h += '</ul></div>';
    }

    /* 三、相關觀點（含依據，這是匯報的核心） */
    var vps = (rep.viewpoints && rep.viewpoints.items) || [];
    if (vps.length) {
      h += '<div class="news-ai-rep-sec">'
        + '<h4 class="news-ai-rep-h"><span class="news-ai-rep-num">三</span>相關觀點</h4>';
      for (var v = 0; v < vps.length; v++) {
        var it = vps[v];
        h += '<div class="news-ai-rep-vp">'
          + '<p class="news-ai-rep-vp-claim">'
          + '<span class="news-ai-rep-vp-kw">' + esc(it.keyword) + '</span>'
          + '<span class="news-ai-rep-vp-dir">' + esc(it.dirLabel) + '</span>'
          + esc(it.claim) + '</p>';
        if (it.mechanism) {
          h += '<p class="news-ai-rep-vp-mech">為什麼重要：' + esc(it.mechanism) + '</p>';
        }
        var evs = it.evidence || [];
        for (var e = 0; e < evs.length; e++) {
          h += '<p class="news-ai-rep-vp-ev">'
            + '<span class="news-ai-rep-vp-idx">依據 #' + evs[e].newsIndex + '</span>'
            + '（' + esc(evs[e].publisher || '來源') + '）'
            + esc(evs[e].quote) + '</p>';
        }
        if (it.caveat) {
          h += '<p class="news-ai-rep-vp-caveat">須留意：' + esc(it.caveat) + '</p>';
        }
        h += '</div>';
      }
      h += '</div>';
    }

    /* 四、資料來源 */
    var srcs = rep.sources || [];
    if (srcs.length) {
      h += '<div class="news-ai-rep-sec">'
        + '<h4 class="news-ai-rep-h"><span class="news-ai-rep-num">四</span>資料來源</h4>'
        + '<ol class="news-ai-rep-src">';
      for (var s = 0; s < srcs.length; s++) {
        var sc = srcs[s];
        var scHref = safeHref(sc.link);
        var link = scHref
          ? '<a href="' + esc(scHref) + '" target="_blank" rel="noopener noreferrer">' + esc(sc.title) + '</a>'
          : esc(sc.title);
        h += '<li>' + link
          + '<span class="news-ai-rep-src-meta">' + esc(sc.publisher || '')
          + (sc.ageText ? ' · ' + esc(sc.ageText) : '')
          + (sc.citedBy && sc.citedBy.length ? ' · 支撐「' + esc(sc.citedBy.join('、')) + '」' : '')
          + '</span></li>';
      }
      h += '</ol></div>';
    }

    /* 五、限制說明（先算好內容，編號在下面依實際顯示的段數決定） */
    var cavs = rep.caveats || [];

    /* 五、相關個股與概念 — 需求：關鍵字→股票、概念分組、逐檔關聯
       ────────────────────────────────────────────────────────
       這一段排在「資料來源」之後、「限制說明」之前：
         · 放在來源之後，是因為它引用的是「上面那些新聞講到的東西」，
           先有出處再談標的，讀起來才是推論而不是爆料。
         · 放在限制之前，是因為限制說明是整份報告的收尾（免責），
           任何內容都不該排在免責聲明後面。
       ──────────────────────────────────────────────────────── */
    h += conceptsHtml(rep.concepts, conceptSectionNo(rep));

    /* 限制說明（編號依前面實際出現的段落數決定，
       否則概念段有內容時會出現兩個「五」） */
    if (cavs.length) {
      var secNo = numeral(countReportSections(rep));
      h += '<div class="news-ai-rep-sec">'
        + '<h4 class="news-ai-rep-h"><span class="news-ai-rep-num">' + secNo + '</span>限制說明</h4>'
        + '<ul class="news-ai-rep-cav">';
      for (var c = 0; c < cavs.length; c++) {
        h += '<li>' + esc(cavs[c]) + '</li>';
      }
      h += '</ul></div>';
    }

    box.innerHTML = h;

    /* 複製全文：用後端已算好的純文字（report.text），
       不在前端重新拼接——兩邊各拼一次遲早會不一致。 */
    var btn = $('newsAiCopyReport');
    if (btn) {
      btn.setAttribute('data-report-text', (rep && rep.text) || '');
      if (!btn.getAttribute('data-bound')) {
        btn.setAttribute('data-bound', '1');
        btn.addEventListener('click', function () {
          var text = btn.getAttribute('data-report-text') || '';
          var done = function (ok) {
            btn.textContent = ok ? '已複製' : '複製失敗';
            setTimeout(function () { btn.textContent = '複製全文'; }, 1800);
          };
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(function () { done(true); },
              function () { done(false); });
          } else {
            /* 舊瀏覽器／非安全來源的退路 */
            try {
              var ta = doc.createElement('textarea');
              ta.value = text;
              ta.style.position = 'fixed';
              ta.style.opacity = '0';
              doc.body.appendChild(ta);
              ta.select();
              var ok = doc.execCommand('copy');
              doc.body.removeChild(ta);
              done(ok);
            } catch (e) { done(false); }
          }
        });
      }
    }
  }

  /* ============================================================
     相關個股與概念
     ============================================================
     資料來自後端 report.concepts（由 lib/news-concepts.js 產生）。
     本段只負責呈現，不做任何判斷——漲跌、門檻、關聯強弱
     全部在後端算好，避免前後端各有一套門檻而說法不一致。
     ============================================================ */

  var REP_NUMERALS = ['一', '二', '三', '四', '五', '六', '七', '八', '九'];

  function numeral(n) {
    return REP_NUMERALS[n - 1] || String(n);
  }

  /**
   * 數「這份報告實際會顯示幾個段落」，用來決定「限制說明」的編號。
   *
   * 順序：摘要 → 關鍵字 → 觀點 → 來源 → 個股概念 → 限制
   * 概念段有內容時，限制說明就該是「六」而不是「五」。
   * 初版把「五」寫死，加入概念段後畫面上會出現兩個「五」——
   * 這種錯在截圖裡特別刺眼，但不會有任何錯誤訊息。
   */
  function countReportSections(rep) {
    var r = rep || {};
    var n = 0;
    if (r.summary && r.summary.line) n += 1;
    if (r.keywords && (r.keywords.items || []).length) n += 1;
    if (r.viewpoints && (r.viewpoints.items || []).length) n += 1;
    if ((r.sources || []).length) n += 1;
    var c = r.concepts;
    if (c && ((c.keywordStocks || []).length || (c.concepts || []).length
      || c.note)) n += 1;
    return n + 1;   /* 限制說明本身 */
  }

  /** 漲跌顏色：沿用專案既有語義（紅漲綠跌），與 K 線圖一致。 */
  function pctClass(p) {
    if (p === null || p === undefined) return 'flat';
    if (p > 0) return 'up';
    if (p < 0) return 'down';
    return 'flat';
  }

  function pctText(p) {
    if (p === null || p === undefined) return '—';
    return (p > 0 ? '+' : '') + p.toFixed(2) + '%';
  }

  /**
   * 組出「相關個股與概念」整段。
   *
   * @param {object} c       report.concepts
   * @param {number} secNo   這一段的序號（由呼叫端算好，不在此推導）
   *
   * 為什麼序號要由外部傳入：
   *   這一版初稿讓函式自己去讀一個「當前報告」的全域變數來推序號，
   *   結果那個變數根本不存在（undefined），序號全部變成 NaN 之前
   *   先變成「undefined」。序號本來就是呼叫端才知道的事
   *   ——它知道前面排了哪幾段——就讓呼叫端給，函式保持純粹。
   */
  function conceptsHtml(c, secNo) {
    if (!c) return '';
    var num = numeral(secNo || 5);
    var groups = c.concepts || [];
    var kws = c.keywordStocks || [];
    if (!groups.length && !kws.length) {
      if (!c.note) return '';
      return '<div class="news-ai-rep-sec">'
        + '<h4 class="news-ai-rep-h"><span class="news-ai-rep-num">' + num + '</span>相關個股</h4>'
        + '<p class="news-ai-rep-p na-muted">' + esc(c.note) + '</p>'
        + '</div>';
    }

    var h = '<div class="news-ai-rep-sec">'
      + '<h4 class="news-ai-rep-h"><span class="news-ai-rep-num">' + num + '</span>相關個股與概念</h4>';

    /* ---- 一、關鍵字 → 股票代碼（需求一的直接呈現） ---- */
    if (kws.length) {
      var kcov = c.keywordCoverage;
      h += '<div class="na-sub-h">關鍵字對應股票';
      if (kcov && Number.isFinite(kcov.total) && kcov.total > 0) {
        h += '<span class="na-sub-note">' + kcov.mapped + '／' + kcov.total
          + ' 個關鍵字可對應到個股</span>';
      }
      h += '</div>';

      /* 先列有對應的，再列沒對應的 —— 沒對應的不是錯誤，
         是「這個關鍵字本身不指向公司」，混在一起會讓人以為資料缺失。 */
      var hitKws = [];
      var missKws = [];
      for (var mi = 0; mi < kws.length; mi++) {
        var kk = kws[mi];
        if (kk.mapped === false || !(kk.symbols || []).length) missKws.push(kk);
        else hitKws.push(kk);
      }

      h += '<ul class="na-kwmap">';
      for (var i = 0; i < hitKws.length; i++) {
        var k = hitKws[i];
        var syms = k.symbols || [];
        h += '<li><b class="na-kwmap-k">' + esc(k.label) + '</b>'
          + '<span class="na-kwmap-arrow">→</span>'
          + '<span class="na-kwmap-syms">';
        /* 被新聞直接點名的排前面（後端已排序），並用品色標記，
           讓「新聞提到它」與「它只是同概念」一眼可分 */
        for (var j = 0; j < syms.length && j < 14; j++) {
          var s = syms[j];
          h += '<span class="na-tick' + (s.via === 'direct' ? ' na-tick-direct' : '') + '"'
            + ' title="' + esc((s.name || '') + (s.role ? '｜' + s.role : '')
              + (s.via === 'direct' ? '｜新聞直接點名' : '｜同概念成員')) + '">'
            + esc(s.symbol) + '</span>';
        }
        if (syms.length > 14) {
          h += '<span class="na-tick na-tick-more">+' + (syms.length - 14) + '</span>';
        }
        h += '</span>';
        /* 只從概念推得的，標一下來源，避免被誤讀成「新聞提到這些公司」 */
        if (k.concepts && k.concepts.length && (k.directCount || 0) === 0) {
          h += '<span class="na-kwmap-via">經「' + esc(k.concepts.join('、')) + '」推得</span>';
        }
        h += '</li>';
      }

      /* 無對應的關鍵字：淡化顯示，附上原因 */
      for (var ni = 0; ni < missKws.length; ni++) {
        var nk = missKws[ni];
        h += '<li class="na-kwmap-none">'
          + '<b class="na-kwmap-k">' + esc(nk.label) + '</b>'
          + '<span class="na-kwmap-arrow">→</span>'
          + '<span class="na-kwmap-syms na-muted">無對應個股'
          + (nk.reason ? '（' + esc(nk.reason) + '）' : '')
          + '</span></li>';
      }
      h += '</ul>';
    }

    /* ---- 二、概念分組與逐檔關聯（需求三） ---- */
    if (groups.length) {
      h += '<div class="na-sub-h">概念分組'
        + '<span class="na-sub-note">依當日漲幅中位數判定是否發動</span></div>';

      for (var g = 0; g < groups.length; g++) {
        var G = groups[g];
        var st = G.stats || {};
        h += '<div class="na-concept' + (G.isHot ? ' na-concept-hot' : '') + '"'
          + ' style="--nc:' + esc(G.themeColor || '#64748b') + '">';

        /* 標題列：概念名 + 熱度徽章 + 統計 */
        h += '<div class="na-concept-head">'
          + '<span class="na-concept-name">' + esc(G.label) + '</span>';
        if (G.isHot) {
          h += '<span class="na-badge-hot">當日發動</span>';
        }
        h += '<span class="na-concept-theme">' + esc(G.themeLabel || '') + '</span>'
          + '<span class="na-concept-stat">'
          + '中位數 <b class="' + pctClass(st.medianPct) + '">' + pctText(st.medianPct) + '</b>'
          + ' · ' + (st.upCount || 0) + '/' + (st.quotedCount || 0) + ' 檔上漲'
          + '</span></div>';

        /* 概念論點：這個概念在賭什麼（讓讀者知道為什麼要看它） */
        if (G.thesis) {
          h += '<p class="na-concept-thesis">' + esc(G.thesis) + '</p>';
        }

        /* 判定說明：解釋「為什麼說它發動／沒發動」 */
        if (G.verdict) {
          h += '<p class="na-verdict">' + esc(G.verdict) + '</p>';
        }

        /* 逐檔：代碼、漲跌、標籤、角色、關聯說明 */
        var rows = G.stocks || [];
        if (rows.length) {
          h += '<ul class="na-stocks">';
          for (var r2 = 0; r2 < rows.length; r2++) {
            var R = rows[r2];
            var lk = R.link || {};
            h += '<li class="na-stock">'
              + '<div class="na-stock-row">'
              + '<span class="na-stock-sym">' + esc(R.symbol) + '</span>'
              + '<span class="na-stock-name">' + esc(R.name || '') + '</span>'
              + '<span class="na-stock-pct ' + pctClass(R.changePct) + '">'
              + pctText(R.changePct) + '</span>'
              + '<span class="na-stock-tag na-tag-' + esc(lk.kind || 'na') + '">'
              + esc(lk.tag || '') + '</span>'
              + '</div>'
              + '<div class="na-stock-role">' + esc(R.role || '') + '</div>'
              /* 關聯說明：這是「具體關聯與邏輯」，不是靜態角色描述 */
              + (lk.text ? '<div class="na-stock-link">' + esc(lk.text) + '</div>' : '')
              + (R.logic ? '<div class="na-stock-logic">' + esc(R.logic) + '</div>' : '')
              + '</li>';
          }
          h += '</ul>';
        }

        /* 未取得報價的成員：明講是抓不到，不是不存在 */
        if (st.missingCount > 0) {
          h += '<p class="na-missing">未取得報價：'
            + esc((st.missing || []).join('、'))
            + '（這些股票仍屬此概念，只是本次未能取得當日行情）</p>';
        }

        /* 來源新聞編號：讓概念可回查 */
        if (G.newsIndexes && G.newsIndexes.length) {
          h += '<p class="na-concept-src">出自 '
            + G.newsIndexes.map(function (x) { return '#' + x; }).join('、')
            + (G.matchedTerms && G.matchedTerms.length
              ? '｜命中詞：' + esc(G.matchedTerms.join('、')) : '')
            + '</p>';
        }

        h += '</div>';
      }
    }

    h += '</div>';
    return h;
  }

  /**
   * 概念段的序號 = 前面已顯示的段數 + 1。
   * 這段邏輯放在呼叫端（renderReport），因為只有它知道前面排了哪幾段。
   */
  function conceptSectionNo(rep) {
    var r = rep || {};
    var before = 0;
    if (r.summary && r.summary.line) before += 1;
    if (r.keywords && (r.keywords.items || []).length) before += 1;
    if (r.viewpoints && (r.viewpoints.items || []).length) before += 1;
    if ((r.sources || []).length) before += 1;
    return before + 1;
  }

  function newsItemHtml(it) {    /* 欄位名必須與 lib/news-hub.js 的實際輸出對齊（實測 keys）：
         tier / tierShort / tierLabel、time（毫秒）、ageText、
         excerpt、linkKind、alsoReportedBy
       早期的寫法是按契約文件的想像欄位（publisherTier / publishedAt /
       description）取值，結果整份清單的 T 級徽章全部退化成 T3、
       時間與摘要也全部空白 —— 契約文件是設計意圖，程式碼才是事實。 */
    var t = typeof it.tier === 'number' ? it.tier : 3;
    var title = it.title || '(無標題)';
    var url = safeHref(it.link || it.url || '');
    var meta = [];
    if (it.publisher) {
      meta.push('<span class="tier-badge t' + t + '" title="'
        + esc(it.tierLabel || ('來源分級 Tier ' + t)) + '">' + esc(it.tierShort || ('T' + t)) + '</span>'
        + '<span class="news-ai-item-pub">' + esc(it.publisher) + '</span>');
    }
    // 時間：優先用後端算好的 ageText，沒有才自己算
    var when = it.ageText || (it.time ? ago(new Date(it.time).toISOString()) : '');
    if (when) {
      var iso = it.time ? new Date(it.time).toISOString() : '';
      meta.push('<span class="news-ai-item-time"' + (iso ? ' title="' + esc(iso) + '"' : '') + '>'
        + esc(when) + '</span>');
    }
    // Google 轉址要標記，否則使用者以為連結壞了
    if (it.linkKind === 'google-redirect') {
      meta.push('<span class="news-ai-item-kind" title="此連結經 Google News 轉址，非原始媒體網址">轉址</span>');
    }
    var also = '';
    if (it.alsoReportedBy && it.alsoReportedBy.length) {
      also = '<span class="news-ai-item-also">另由 ' + esc(it.alsoReportedBy.join('、')) + ' 報導</span>';
    }
    var titleHtml = url
      ? '<a href="' + esc(url) + '" target="_blank" rel="noopener noreferrer">' + esc(title) + '</a>'
      : esc(title);

    /* 摘要來源優先序（這是「AI 自動打開各條新聞」的呈現端）：
         ① bodySummary —— 後端真的抓了正文後提煉的摘要
         ② excerpt     —— RSS 原始摘要（常常只是標題＋媒體名重複）
       若有正文但沒摘要，至少標出「已讀 N 字」讓使用者知道系統確實讀過，
       而不是把「沒抓到」和「沒內容」混為一談。 */
    var descText = it.bodySummary || it.excerpt || '';
    var descCls = 'news-ai-item-desc' + (it.bodySummary ? ' is-body' : '');
    var desc = descText
      ? '<p class="' + descCls + '">' + esc(descText) + '</p>'
      : '';

    // 閱讀狀態：明確區分「已讀正文」「付費牆」「抓不到」
    var bodyTag = '';
    if (it.paywalled) {
      bodyTag = '<span class="news-ai-item-bodytag is-paywall">付費牆，僅能以摘要呈現</span>';
    } else if (it.bodySummary) {
      bodyTag = '<span class="news-ai-item-bodytag is-ok">已讀正文 '
        + (it.bodyChars || 0) + ' 字</span>';
    } else if (it.bodyChars > 0) {
      bodyTag = '<span class="news-ai-item-bodytag">正文偏短，摘要有限</span>';
    }

    return '<li class="news-ai-item">'
      + '<div class="news-ai-item-meta">' + meta.join('') + '</div>'
      + '<div class="news-ai-item-title">' + titleHtml + '</div>'
      + desc + bodyTag + also
      + '</li>';
  }

  /* ---------------- 看好／看跌 雙欄 ---------------- */

  /**
   * 財務數字的中文顯示。
   *
   * 為什麼要自己格式化成「億」：後端營收是 478834000000（美元），
   * 直接印出來使用者讀不出量級。但**不可改變數值本身**，
   * 四捨五入的規則要固定，否則每個地方印出來的同一數字會不一樣。
   */
  function formatFinValue(f) {
    if (!f || f.value == null) return '—';
    var v = f.value;
    var unit = f.unit || '';
    if (unit === 'USD') {
      if (Math.abs(v) >= 1e9) return (v / 1e8).toFixed(2) + ' 億';
      if (Math.abs(v) >= 1e6) return (v / 1e6).toFixed(1) + ' 百萬';
      return String(v);
    }
    if (unit === '%') return v + '%';
    return String(v) + unit;
  }

  /**
   * 單一要點的 HTML。
   *
   * 三層資訊的視覺層級必須分明，否則整欄會變成一團文字無法掃讀：
   *   要點本文（大字、深色）→ 財務連結（小字、左側細線）→ 來源（最小、灰）
   */
  function sideItemHtml(it, idx) {
    var point = it.point || it.title || '';
    var fin = it.fundamentalLink;
    var srcBits = [];
    if (it.publisher) srcBits.push(esc(it.publisher));
    if (it.ageText) srcBits.push(esc(it.ageText));
    var srcLink = '';
    if (it.title) {
      var label = it.title.length > 46 ? it.title.slice(0, 46) + '…' : it.title;
      var itHref = safeHref(it.link);
      srcLink = itHref
        ? '<a href="' + esc(itHref) + '" target="_blank" rel="noopener noreferrer" title="'
          + esc(it.title) + '">' + esc(label) + '</a>'
        : esc(label);
    }

    var srcHtml = (srcLink || srcBits.length)
      ? '<p class="sides-src">'
        + (srcBits.length ? '<span class="sides-src-meta">' + srcBits.join(' · ') + '</span>' : '')
        + (srcLink ? (srcBits.length ? ' · ' : '') + srcLink : '')
        + '</p>'
      : '';

    return '<li class="sides-item">'
      + '<span class="sides-idx" aria-hidden="true">' + (idx + 1) + '</span>'
      + '<div class="sides-body">'
      + '<p class="sides-point">' + esc(point) + '</p>'
      + (fin ? '<p class="sides-link">' + esc(fin) + '</p>' : '')
      + srcHtml
      + '</div></li>';
  }

  /**
   * 渲染一欄。
   *
   * 空狀態要說清楚「為什麼沒有」，不能只留一片空白：
   * 使用者分不清是「真的沒有看空消息」還是「功能壞了」。
   */
  function renderSidesColumn(listEl, countEl, items, side) {
    if (!listEl) return;
    var arr = items || [];
    if (countEl) countEl.textContent = String(arr.length);

    if (!arr.length) {
      listEl.innerHTML = '<li class="sides-empty">'
        + (side === 'bull'
          ? '本批新聞沒有明確的正面要點。'
          : '本批新聞沒有明確的負面要點。')
        + '<br>系統不強行二分，請對照下方關鍵事件與技術面。</li>';
      return;
    }

    var h = '';
    for (var i = 0; i < arr.length; i++) h += sideItemHtml(arr[i], i);
    listEl.innerHTML = h;
  }

  /** 情緒量表：半圓刻度盤 + 指針 */
  function gaugeSvg(score) {
    var W = 168, H = 96;
    var cx = W / 2, cy = 84, r = 62;

    function polar(v, rad) {
      // -1 → 180°, 0 → 90°, +1 → 0°
      var ang = Math.PI * (1 - (v + 1) / 2);
      return { x: cx + Math.cos(ang) * rad, y: cy - Math.sin(ang) * rad };
    }
    function arc(from, to, rad) {
      var a = polar(from, rad), b = polar(to, rad);
      var large = Math.abs(to - from) > 1 ? 1 : 0;
      // 由左往右掃：sweep-flag 1
      return 'M' + a.x.toFixed(2) + ' ' + a.y.toFixed(2)
        + ' A' + rad + ' ' + rad + ' 0 ' + large + ' 1 ' + b.x.toFixed(2) + ' ' + b.y.toFixed(2);
    }

    var svg = '<svg viewBox="0 0 ' + W + ' ' + H + '" class="nag-svg" aria-hidden="true">';
    // 三段底色：負 / 中性 / 正
    svg += '<path d="' + arc(-1, -0.15, r) + '" stroke="#e8b4b4" stroke-width="11" fill="none" stroke-linecap="round"/>';
    svg += '<path d="' + arc(-0.15, 0.15, r) + '" stroke="#d8dee8" stroke-width="11" fill="none"/>';
    svg += '<path d="' + arc(0.15, 1, r) + '" stroke="#b4c6e8" stroke-width="11" fill="none" stroke-linecap="round"/>';

    if (score != null && isFinite(score)) {
      var v = Math.max(-1, Math.min(1, score));
      var tip = polar(v, r - 2);
      var base = polar(v, 26);
      svg += '<line x1="' + base.x.toFixed(2) + '" y1="' + base.y.toFixed(2) + '"'
        + ' x2="' + tip.x.toFixed(2) + '" y2="' + tip.y.toFixed(2) + '"'
        + ' stroke="' + (v > 0.15 ? '#1d4ed8' : v < -0.15 ? '#c2410c' : '#475467') + '"'
        + ' stroke-width="3" stroke-linecap="round"/>';
      svg += '<circle cx="' + cx + '" cy="' + cy + '" r="5" fill="#475467"/>';
    } else {
      // 沒有分數就不畫指針 —— 空白的半圓會被誤讀成「中性 0 分」，
      // 所以必須留下明確的文字出口，說明是「沒有」而不是「是零」。
      svg += '<text x="' + cx + '" y="' + (cy - 14) + '" text-anchor="middle"'
        + ' font-size="12" fill="#667085">無情緒評分</text>';
      svg += '<text x="' + cx + '" y="' + (cy + 2) + '" text-anchor="middle"'
        + ' font-size="10" fill="#98a2b3">新聞量不足</text>';
    }
    svg += '</svg>';
    return svg;
  }

  function confCn(c) {
    return ({ high: '高', medium: '中', low: '低' })[c] || c || '—';
  }
  function hzCn(h) {
    return ({ short: '短期', medium: '中期', long: '長期' })[h] || h || '';
  }

  /* ===================================================
     二、RRG：版塊輪動 × 宏觀經濟
     =================================================== */

  var macroState = { loading: false, seq: 0, params: null };

  /**
   * 標頭上的「階段」提示。
   *
   * ── 為什麼要另外寫一個函式而不是改 renderMacroAi ──────────
   * renderMacroAi 每次都用 `badge.textContent = ...` 整批覆寫。
   * 兩段式載入的情況下，我們需要「規則層已畫好、AI 還在路上」這個
   * 中間態，而它只是把規則層的徽章**加一句話**，不該在 render 裡
   * 留下一個只有 loading 時才用的分支（那會讓 render 多一個狀態）。
   *
   * data-rule-text 記住規則層原文：phase 切換時才有東西可以還原，
   * 否則連續兩次 pending 會把提示字串接成兩層。
   */
  function setMacroPhase(phase) {
    var badge = $('macroAiBadge');
    if (!badge) return;
    if (phase === 'pending') {
      var base = badge.getAttribute('data-rule-text');
      if (base == null) {
        base = badge.textContent || '';
        badge.setAttribute('data-rule-text', base);
      }
      badge.textContent = base + ' · AI 深度解讀生成中…';
      badge.classList.add('is-pending');
      return;
    }
    if (phase === 'fallback') {
      var base2 = badge.getAttribute('data-rule-text');
      badge.textContent = (base2 == null ? badge.textContent : base2) + ' · AI 未取得（維持規則層）';
      badge.classList.remove('is-pending');
      badge.removeAttribute('data-rule-text');
      return;
    }
    /* phase === 'done'：交給 renderMacroAi 重寫，這裡只清暫存屬性 */
    badge.classList.remove('is-pending');
    badge.removeAttribute('data-rule-text');
  }

  /**
   * RRG × 宏觀 AI 分析。
   *
   * ── 為什麼是兩段式（rule 先、auto 後）───────────────────
   * mode=auto 會等 LLM（數十秒）。在 Render 免費實例上，這段等待
   * 期間整張卡是空的——使用者看不到排名、看不到宏觀關聯，只看到
   * 轉圈，於是「AI 分析」變成一個他不會等的功能。
   *
   * 但排名、關聯卡、一致性判定**全部是純函式算出來的**（只有敘述
   * 走 LLM）。所以第一段先要 mode=rule：伺服器不用等模型，1 秒內
   * 就有完整結構；第二段在背景要 mode=auto，回來後原地升級敘述。
   * 使用者先看到「事實」，之後才看到「AI 的解讀」。
   *
   * ── 為什麼背景失敗不清畫面 ──────────────────────────────
   * 規則層已經是一份可用的分析（而且每個數字都是實測值）。
   * 因為 LLM 逾時就把整張卡洗成錯誤頁，等於用「修辭失敗」抹掉
   * 「事實」。所以只把徽章改成「AI 未取得（維持規則層）」。
   */
  function loadMacroAi(opts) {
    var o = opts || {};
    var card = $('macroAiCard');
    if (!card) return;

    var seq = ++macroState.seq;
    macroState.loading = true;
    showLoading('macroAi', true);
    showEmpty('macroAi', null);

    // 參數沿用 RRG 控制列，確保「圖上看到什麼，AI 就講什麼」
    var p = readRrgParams();
    macroState.params = p;

    var base = '/api/sector-macro-ai?timeframe=' + encodeURIComponent(p.timeframe)
      + '&window=' + encodeURIComponent(p.window)
      + '&benchmark=' + encodeURIComponent(p.benchmark)
      + '&trail=' + encodeURIComponent(p.trail)
      + '&period=' + encodeURIComponent(p.period);

    /* ---------- 第一段：規則層（秒開） ---------- */
    SA.api(base + '&mode=rule').then(function (dRule) {
      if (seq !== macroState.seq) return;
      macroState.loading = false;
      showLoading('macroAi', false);
      renderMacroAi(dRule);

      /* 規則層已是 LLM 結果（伺服器端快取命中 llm）就不必再等第二段 */
      if (dRule && dRule.ai && dRule.ai.mode === 'llm') {
        setMacroPhase('done');
        return null;
      }

      setMacroPhase('pending');

      /* ---------- 第二段：背景升級為 LLM 敘述 ---------- */
      return SA.api(base + '&mode=auto' + (o.refresh ? '&refresh=1' : ''))
        .then(function (dAuto) {
          if (seq !== macroState.seq) return;
          setMacroPhase('done');
          /* auto 也可能回規則層（例如後端沒有 LLM 金鑰）：
             那就沿用它的結果，畫面內容一致、徽章也不謊稱 AI。 */
          renderMacroAi(dAuto || dRule);
        })
        .catch(function () {
          if (seq !== macroState.seq) return;
          /* 保留畫面上的規則層結果，只把階段講清楚 */
          setMacroPhase('fallback');
        });
    }).catch(function (err) {
      if (seq !== macroState.seq) return;
      macroState.loading = false;
      showLoading('macroAi', false);
      var e = SA.describeError ? SA.describeError(err) : { title: '載入失敗', message: err.message };
      showEmpty('macroAi', { title: e.title, msg: e.message + (e.hint ? ' ' + e.hint : '') });
    });
  }

  /** 讀取 RRG 控制列的當前值（若不存在則用後端預設） */
  function readRrgParams() {
    function val(id, dflt) {
      var el = $(id);
      return el && el.value ? el.value : dflt;
    }
    return {
      timeframe: val('rrgTimeframe', 'weekly'),
      window: val('rrgWindow', '1y'),
      benchmark: val('rrgBenchmark', 'SPY'),
      trail: val('rrgTrail', '5'),
      period: val('rrgPeriod', '14'),
    };
  }

  function renderMacroAi(d) {
    var body = $('macroAiBody');
    if (!body || !d) return;
    var ai = d.ai || {};
    var prov = d.provenance || {};
    var ranking = d.ranking || [];

    var badge = $('macroAiBadge');
    if (badge) {
      var n = (d.macroLinks || []).filter(function (l) { return l.available; }).length;
      var tot = (d.macroLinks || []).length;
      badge.textContent = (ai.mode === 'llm' ? 'AI 關聯解讀' : '規則層解讀')
        + ' · 宏觀 ' + n + '/' + tot;
      badge.className = 'macro-ai-badge' + (ai.mode === 'llm' ? ' is-llm' : ' is-rule');
    }

    body.hidden = false;

    /* --- 敘述 --- */
    var nar = $('macroAiNarrative');
    if (nar) nar.textContent = ai.rotationNarrative || '—';

    /* --- 排名條 --- */
    var rankBox = $('macroAiRank');
    var legend = $('macroAiRankLegend');
    if (legend) {
      var qs = ['leading', 'weakening', 'lagging', 'improving'];
      var lh = '';
      for (var i = 0; i < qs.length; i++) {
        lh += '<span class="macro-ai-lg ' + qcls(qs[i]) + '"><i></i>' + qcn(qs[i]) + '</span>';
      }
      lh += '<span class="macro-ai-lg-sep">｜</span>'
        + '<span class="macro-ai-lg f-in">▲ 流入</span>'
        + '<span class="macro-ai-lg f-out">▼ 流出</span>'
        + '<span class="macro-ai-lg f-neu">– 中性</span>';
      legend.innerHTML = lh;
    }

    if (rankBox) {
      if (!ranking.length) {
        rankBox.innerHTML = '<div class="macro-ai-rank-empty">無版塊資料。</div>';
      } else {
        var above = 0;
        for (var a = 0; a < ranking.length; a++) if (ranking[a].aboveBenchmark) above++;

        var rh = '';
        for (var r = 0; r < ranking.length; r++) {
          var x = ranking[r] || {};
          var fl = FLOW[x.flow] || FLOW.neutral;
          var w = Math.max(0, Math.min(100, Number(x.strengthScore) || 0));
          rh += '<div class="macro-ai-rank-row' + (x.rankNote ? ' has-note' : '') + '">'
            + '<span class="macro-ai-rank-no">' + x.rank + '</span>'
            + '<span class="macro-ai-rank-name">' + esc(x.label) + '</span>'
            + '<span class="macro-ai-rank-bar">'
            + '<i class="' + qcls(x.quadrant) + '" style="width:' + w.toFixed(1) + '%"></i>'
            + '</span>'
            + '<span class="macro-ai-rank-score">' + fmt(x.strengthScore, 1) + '</span>'
            + '<span class="macro-ai-rank-quad ' + qcls(x.quadrant) + '">' + qcn(x.quadrant) + '</span>'
            + '<span class="macro-ai-rank-flow ' + fl.cls + '" title="' + esc(x.flowBasis || '') + '">'
            + fl.arrow + ' ' + fl.cn + '</span>'
            + '</div>';
          if (x.rankNote) {
            rh += '<p class="macro-ai-rank-note">' + esc(x.rankNote) + '</p>';
          }
        }
        // 一句話解釋同儕分布：這是「第 9 名卻是領先象限」之所以合理的原因
        rh += '<p class="macro-ai-rank-foot">11 個版塊中有 <b>' + above + '</b> 個相對強度高於基準線 100。'
          + '強弱分數是<b>同期版塊間的相對位置</b>（第 1 名 100 分、末位 0 分），'
          + '與象限的「勝過基準」是兩把不同的尺，兩者不同調時會在上方標註原因。</p>';
        rankBox.innerHTML = rh;
      }
    }

    /* --- 宏觀關聯卡 --- */
    var linkBox = $('macroAiLinks');
    if (linkBox) {
      var links = d.macroLinks || [];
      if (!links.length) {
        linkBox.innerHTML = '<div class="macro-ai-link-empty">無宏觀指標資料。</div>';
      } else {
        var lhtml = '';
        for (var m = 0; m < links.length; m++) {
          lhtml += macroLinkHtml(links[m]);
        }
        linkBox.innerHTML = lhtml;
      }
    }

    /* --- 一致性 --- */
    var consBox = $('macroAiConsistency');
    if (consBox) {
      var c = ai.consistency || {};
      var vd = c.verdict || 'unclear';
      var vcn = ({ consistent: '互相印證', divergent: '出現背離', unclear: '難以判定' })[vd] || vd;
      var vcls = ({ consistent: 'v-ok', divergent: 'v-div', unclear: 'v-un' })[vd] || 'v-un';
      consBox.className = 'macro-ai-consistency ' + vcls;
      consBox.innerHTML = '<div class="macro-ai-cons-head">'
        + '<span class="macro-ai-cons-verdict">' + vcn + '</span>'
        + '<span class="macro-ai-cons-basis">' + (c.basis === 'llm' ? 'AI 判定' : '規則層判定') + '</span>'
        + '</div>'
        + '<p class="macro-ai-cons-note">' + esc(c.note || '—') + '</p>'
        + '<p class="macro-ai-cons-hint">'
        + '背離通常比印證更有訊息量：代表市場正被其他因素主導，或該指標的傳導有時間差。'
        + '</p>';
    }

    /* --- 觀察重點 --- */
    var wpBox = $('macroAiWatch');
    var wpBlock = $('macroAiWatchBlock');
    if (wpBox && wpBlock) {
      var wps = ai.watchpoints || [];
      if (!wps.length) {
        wpBlock.hidden = true;
      } else {
        wpBlock.hidden = false;
        var wh = '';
        for (var w2 = 0; w2 < wps.length; w2++) wh += '<li>' + esc(wps[w2]) + '</li>';
        wpBox.innerHTML = wh;
      }
    }

    /* --- 來源與時間 --- */
    var pv = $('macroAiProv');
    if (pv) {
      var mw = prov.macroWindow || {};
      var bits = [];
      bits.push('<span class="macro-ai-prov-item"><b>輪動資料</b>'
        + esc(d.timeframeLabel || d.timeframe || '—') + '、'
        + esc(d.windowLabel || '—') + '、基準 ' + esc(d.benchmarkLabel || d.benchmark || '—')
        + '，截至 ' + esc(d.rotationAsOf || '—') + '</span>');
      bits.push('<span class="macro-ai-prov-item"><b>宏觀數據</b>'
        + (mw.from ? shortDate(mw.from) + ' ~ ' + shortDate(mw.to) : '—')
        + '（' + (mw.available || 0) + '/' + (mw.total || 0) + ' 項可用）</span>');
      var srcs = prov.sources || [];
      if (srcs.length) {
        var sa = [];
        for (var s2 = 0; s2 < srcs.length; s2++) sa.push(esc(srcs[s2].name));
        bits.push('<span class="macro-ai-prov-item"><b>資料來源</b>' + sa.join('、') + '</span>');
      }
      bits.push('<span class="macro-ai-prov-item"><b>分析方法</b>'
        + (ai.mode === 'llm' ? esc(prov.aiModel || 'LLM') : '規則層') + '</span>');
      bits.push('<span class="macro-ai-prov-item"><b>產生時間</b>' + shortTime(prov.generatedAt || d.generatedAt) + '</span>');
      pv.innerHTML = bits.join('');
    }

    /* --- 提示 --- */
    var note = $('macroAiNote');
    if (note) {
      var notes = [];
      if (ai.note) notes.push(esc(ai.note));
      var cav = ai.caveats || [];
      for (var c2 = 0; c2 < cav.length; c2++) notes.push(esc(cav[c2]));
      if (prov.hantOk === false) notes.push('模型輸出含有非繁體字元，已盡量修正，仍可能有殘留。');
      var dg = prov.degraded || [];
      for (var g2 = 0; g2 < dg.length; g2++) {
        notes.push('來源「' + esc(dg[g2].source) + '」異常：' + esc(dg[g2].message));
      }
      note.innerHTML = notes.length
        ? '<b>限制與提示</b>' + notes.map(function (x) { return '· ' + x; }).join('<br>')
        : '';
      note.hidden = !notes.length;
    }
  }

  function macroLinkHtml(l) {
    if (!l) return '';
    if (!l.available) {
      return '<div class="macro-ai-link is-na">'
        + '<div class="macro-ai-link-head"><span class="macro-ai-link-name">' + esc(l.label || l.short) + '</span>'
        + '<span class="macro-ai-link-na">資料不可用</span></div>'
        + '<p class="macro-ai-link-reason">' + esc(l.reason || '未取得此序列') + '</p>'
        + '</div>';
    }

    var vd = l.verdict === 'divergent' ? 'v-div' : 'v-ok';
    var dirArrow = l.direction === 'up' ? '▲' : l.direction === 'down' ? '▼' : '–';
    var dirCls = l.direction === 'up' ? 'up' : l.direction === 'down' ? 'down' : 'neutral';

    var chips = '';
    if ((l.supports || []).length) {
      chips += '<div class="macro-ai-chips"><span class="chip-label">理論受益</span>';
      for (var i = 0; i < l.supports.length; i++) {
        var sp = l.supports[i];
        chips += '<span class="macro-ai-chip is-sup">' + esc(sp.label) + ' #' + sp.rank + '</span>';
      }
      chips += '</div>';
    }
    if ((l.pressures || []).length) {
      chips += '<div class="macro-ai-chips"><span class="chip-label">理論受壓</span>';
      for (var j = 0; j < l.pressures.length; j++) {
        var pr = l.pressures[j];
        chips += '<span class="macro-ai-chip is-pre">' + esc(pr.label) + ' #' + pr.rank + '</span>';
      }
      chips += '</div>';
    }

    return '<div class="macro-ai-link ' + vd + '">'
      + '<div class="macro-ai-link-head">'
      + '<span class="macro-ai-link-name">' + esc(l.label) + '</span>'
      + '<span class="macro-ai-link-val">' + fmt(l.value, 2) + esc(l.unit || '') + '</span>'
      + '<span class="macro-ai-link-dir ' + dirCls + '">' + dirArrow + ' ' + esc(l.directionCn || '') + '</span>'
      + (l.percentile != null ? '<span class="macro-ai-link-pct">歷史百分位 ' + fmt(l.percentile, 1) + '</span>' : '')
      + '<span class="macro-ai-link-verdict ' + vd + '">'
      + (l.verdict === 'divergent' ? '背離' : '印證') + '</span>'
      + '</div>'
      + '<p class="macro-ai-link-thesis">' + esc(l.thesis || '—') + '</p>'
      + chips
      + (l.verdictNote ? '<p class="macro-ai-link-note">' + esc(l.verdictNote) + '</p>' : '')
      + '<div class="macro-ai-link-src">' + esc(l.source || 'FRED')
      + (l.asOf ? ' · 資料至 ' + esc(l.asOf) : '')
      + ' · ' + (l.basis === 'llm' ? 'AI 撰述' : '規則層')
      + (l.confidence ? ' · 信心 ' + esc(confCn(l.confidence)) : '')
      + '</div>'
      + '</div>';
  }

  /** 由 RRG 主載入失敗時呼叫，避免宏觀卡片停在「載入中」 */
  function failMacroAi(desc) {
    var d = desc || { title: '載入失敗', message: '版塊輪動資料取得失敗。' };
    showLoading('macroAi', false);
    showEmpty('macroAi', {
      title: d.title || '載入失敗',
      msg: (d.message || '') + (d.hint ? ' ' + d.hint : ''),
    });
  }

  /* ===================================================
     共用：載入中／空狀態
     =================================================== */

  function showLoading(prefix, on) {
    var el = $(prefix + 'Loading');
    var body = $(prefix + 'Body');
    if (el) el.hidden = !on;
    if (on && body) body.hidden = true;
  }

  function showEmpty(prefix, info) {
    var box = $(prefix + 'Empty');
    if (!box) return;
    if (!info) { box.hidden = true; return; }
    var t = $(prefix + 'EmptyTitle');
    var m = $(prefix + 'EmptyMsg');
    var body = $(prefix + 'Body');
    if (t) t.textContent = info.title || '尚無資料';
    if (m) m.textContent = info.msg || '—';
    box.hidden = false;
    if (body) body.hidden = true;
  }

  /* ===================================================
     事件接線
     =================================================== */

  function bind() {
    var retry = $('newsAiRetry');
    if (retry) {
      retry.addEventListener('click', function () {
        if (newsState.symbol) loadNewsAi(newsState.symbol, { refresh: true });
      });
    }

    var mRetry = $('macroAiRetry');
    if (mRetry) mRetry.addEventListener('click', function () { loadMacroAi({ refresh: true }); });

    var mRefresh = $('macroAiRefresh');
    if (mRefresh) mRefresh.addEventListener('click', function () { loadMacroAi({ refresh: true }); });
  }

  if (doc.readyState === 'loading') {
    doc.addEventListener('DOMContentLoaded', bind);
  } else {
    bind();
  }

  global.NewsAi = {
    loadNewsAi: loadNewsAi,
    loadMacroAi: loadMacroAi,
    failMacroAi: failMacroAi,
    renderNewsAi: renderNewsAi,
    renderMacroAi: renderMacroAi,
    gaugeSvg: gaugeSvg,
    lastSides: lastSides,
    safeHref: safeHref,
    state: function () { return { news: newsState, macro: macroState }; },
  };

})(window);
