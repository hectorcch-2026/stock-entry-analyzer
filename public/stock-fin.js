/* ===================================================
   個股財報（個股模塊）

   為什麼從「宏觀」搬到「個股」：
     財報的資料粒度是「一家公司」，會隨股票代碼變動；宏觀頁的
     粒度是「全市場」（利率、通膨、FOMC），不隨個股變動。
     把個股財報放在宏觀頁會造成兩個問題：
       1. 使用者在宏觀頁輸入代碼後，整頁（含 FOMC、資料限制、
          AI 解讀）都被換成單一公司的內容，宏觀資料形同被覆蓋掉。
       2. 換一檔股票就要重打一次完整路由，而個股詳情頁本來就
          已經有代碼在手，沒有任何理由再輸入一次。
     因此改為：財報跟著個股走，在 #/detail/:symbol 的結果區塊內
     以一張獨立卡片呈現；宏觀頁回歸純全市場儀表板。

   語言限制：全檔 ES5（var / function），與全站既有前端一致。
   =================================================== */
(function (global) {
  'use strict';

  var SA = global.SA || {};
  var doc = global.document;

  function $(id) { return doc.getElementById(id); }
  function esc(s) { return (SA.esc || function (x) { return String(x == null ? '' : x); })(s); }
  function fmt(v, d) { return (SA.fmt || function (x) { return x; })(v, d); }

  /** 大額美元轉 B/M 顯示（與財報數字量級相符） */
  function fmtUsd(v) {
    if (v == null || !isFinite(v)) return '—';
    var a = Math.abs(v);
    if (a >= 1e9) return (v / 1e9).toFixed(2) + 'B';
    if (a >= 1e6) return (v / 1e6).toFixed(2) + 'M';
    return fmt(v, 0);
  }

  function fmtPct(v, d) {
    if (v == null || !isFinite(v)) return '—';
    return v.toFixed(d == null ? 2 : d) + '%';
  }

  var state = { symbol: null, loading: false, seq: 0 };

  /**
   * 載入並渲染某檔股票的財報。
   * @param {string} symbol
   * @param {object} [opts] { refresh }
   */
  function load(symbol, opts) {
    var o = opts || {};
    var card = $('stockFinCard');
    if (!card || !symbol) return;

    // 競態防護：快速切換股票時，舊請求可能晚回來蓋掉新內容
    var seq = ++state.seq;
    state.symbol = symbol;
    state.loading = true;

    showLoading(true);
    showEmpty(null);
    var body = $('stockFinBody');
    if (body) body.hidden = true;

    var q = '/api/macro/' + encodeURIComponent(symbol);
    if (o.refresh) q += '?refresh=1';

    SA.api(q).then(function (d) {
      if (seq !== state.seq) return;
      state.loading = false;
      showLoading(false);
      render(d);
    }).catch(function (err) {
      if (seq !== state.seq) return;
      state.loading = false;
      showLoading(false);
      var info = SA.describeError ? SA.describeError(err)
        : { title: '載入失敗', message: err.message };
      showEmpty({
        title: '財報載入失敗',
        msg: info.message + (info.hint ? ' ' + info.hint : ''),
      });
    });
  }

  function showLoading(on) {
    var el = $('stockFinLoading');
    if (el) el.hidden = !on;
  }

  function showEmpty(info) {
    var box = $('stockFinEmpty');
    if (!box) return;
    if (!info) { box.hidden = true; return; }
    box.hidden = false;
    box.className = 'stock-fin-empty';
    var t = $('stockFinEmptyTitle');
    var m = $('stockFinEmptyMsg');
    if (t) t.textContent = info.title || '無財報資料';
    if (m) m.textContent = info.msg || '';
  }

  function badge(text, cls) {
    var b = $('stockFinBadge');
    if (!b) return;
    b.textContent = text || '—';
    b.className = 'badge ' + (cls || 'badge-neutral');
  }

  function render(d) {
    var body = $('stockFinBody');
    if (!body || !d) return;

    var fund = d.fundamentals || {};
    var ok = !!fund.available;

    body.hidden = false;
    badge(ok ? (fund.entityName ? 'SEC EDGAR' : '已取得') : '無資料',
      ok ? 'badge-neutral' : 'badge-warn');

    // 標題：有公司名就用公司名，否則用代碼
    var title = $('stockFinTitle');
    if (title) {
      title.textContent = '個股財報'
        + (fund.entityName ? '　' + fund.entityName : '')
        + (d.symbol ? '（' + d.symbol + '）' : '');
    }

    var sub = $('stockFinSub');
    if (sub) {
      sub.textContent = ok
        ? '來源：SEC EDGAR XBRL（美股）　·　宏觀背景：FRED'
        : '此標的可能無 SEC 財報（例如港股），或該公司未申報 XBRL。';
    }

    renderSegmentsAndGap(d);
    renderTable(fund, d.macroBackdrop, d.consensus);
    renderMeta(fund, d);

    // 同步極簡摘要到「總覽決策」頁的整體判斷快覽卡（零捲動即可看全貌）
    var glSub = $('glFundSub');
    var glBizRow = $('glBizRow');
    var glBizVal = $('glBizVal');
    var glBizSub = $('glBizSub');
    if (glSub && (ok || (d.consensus && d.consensus.available))) {
      var m = fund.metrics || {};
      var cons = d.consensus && d.consensus.available ? d.consensus : null;
      var gap = d.expectationGap && d.expectationGap.available ? d.expectationGap : null;
      var seg = d.segments && d.segments.available ? d.segments : null;

      // 格 3：財務護城河（ROIC / FCF / 回購）
      var fBits = [];
      if (m.roic != null) fBits.push('ROIC ' + fmtPct(m.roic, 0));
      if (m.fcfMargin != null) fBits.push('FCF ' + fmtPct(m.fcfMargin, 0));
      if (m.shareChangeYoyPct != null && Math.abs(m.shareChangeYoyPct) >= 1) {
        fBits.push((m.shareChangeYoyPct < 0 ? '淨回購 ' : '股本 +') + fmt(Math.abs(m.shareChangeYoyPct), 1) + '%');
      }
      if (d.insiders && d.insiders.available && d.insiders.count90d > 0) {
        fBits.push('Form 4：' + d.insiders.count90d + '宗');
      }
      if (fBits.length) glSub.textContent = fBits.join(' · ');

      // 格 4：業務引擎與定價狀態（濃縮預期差＋分部＋三情景區間）
      if (glBizRow && glBizVal && glBizSub && (gap || seg || cons)) {
        var pi = gap && gap.pricedIn ? gap.pricedIn : null;
        var piIcon = !pi ? '' : (pi.status === 'priced_in' ? '🔴 ' : (pi.status === 'underpriced' ? '🟢 ' : (pi.status === 'contested' ? '🟡 ' : '⚪ ')));
        var topS = seg && seg.summary && seg.summary.topSegment ? seg.summary.topSegment : null;
        var headBits = [];
        if (pi && pi.label) headBits.push(piIcon + pi.label.replace(/（.*）/, ''));
        if (cons && cons.analystTargets && cons.analystTargets.upsidePct != null) {
          var u = cons.analystTargets.upsidePct;
          headBits.push('目標 ' + (u >= 0 ? '+' : '') + fmt(u, 1) + '%');
        }
        glBizVal.textContent = headBits.join(' · ') || '—';

        var subBits = [];
        if (topS) subBits.push(topS.name + ' ' + fmt(topS.sharePct, 0) + '%');
        if (cons && cons.surpriseSummary && cons.surpriseSummary.quarters > 0) {
          subBits.push(cons.surpriseSummary.beatCount + '/' + cons.surpriseSummary.quarters + ' 超預期');
        }
        if (cons && cons.valuation && cons.valuation.forwardPE != null) {
          subBits.push('P/E ' + fmt(cons.valuation.forwardPE, 1) + 'x');
        }
        glBizSub.textContent = subBits.join(' · ') || '點擊查看分部與三情景推演';
        glBizRow.hidden = false;
      }
    }

    // 不可用時給明確原因，不要留一張空表
    var finNote = doc.querySelector('.stock-fin-note');
    if (finNote) finNote.hidden = ok;
    if (!ok) {
      showEmpty({
        title: '無財報資料',
        msg: (fund.reason || '此標的無 SEC 財報')
          + (fund.hint ? '　' + fund.hint : ''),
      });
    } else {
      showEmpty(null);
    }
  }

  /** 渲染「是否已計入股價＋三情景敏感度」與「SEC 10-K 營收／業績分部構成」 */
  function renderSegmentsAndGap(d) {
    var body = $('stockFinBody');
    if (!body) return;
    var box = $('stockFinSegments');
    if (!box) {
      box = doc.createElement('div');
      box.id = 'stockFinSegments';
      box.className = 'sf-seg-wrap';
      body.insertBefore(box, body.firstChild);
    }

    var seg = d && d.segments;
    var gap = d && d.expectationGap && d.expectationGap.available ? d.expectationGap : null;
    var hasSeg = !!(seg && seg.available && ((seg.revenueBreakdown && seg.revenueBreakdown.length) || (seg.profitBreakdown && seg.profitBreakdown.length)));
    var pnl = seg && seg.pnlStructure ? seg.pnlStructure : null;

    if (!gap && !hasSeg && !pnl) {
      box.hidden = true;
      box.innerHTML = '';
      return;
    }

    var html = [];

    // 1) 是否已計入股價 ＋ 增速對照 ＋ 三情景敏感度
    if (gap) {
      var pi = gap.pricedIn || {};
      var badgeCls = pi.status === 'priced_in' ? 'sf-pill-red'
        : (pi.status === 'underpriced' ? 'sf-pill-green'
        : (pi.status === 'contested' ? 'sf-pill-warn' : 'sf-pill-neutral'));
      var gHtml = '<div class="sf-gap-card">'
        + '<div class="sf-gap-head">'
        + '<span class="sf-sec-title">🎯 預期差與定價檢驗</span>'
        + '<span class="sf-pill ' + badgeCls + '">' + esc(pi.label || '合理定價') + '</span>'
        + '</div>';
      if (gap.growthComparison && gap.growthComparison.stance !== 'unknown') {
        gHtml += '<div class="sf-gap-line"><b>增速對照：</b>' + esc(gap.growthComparison.label) + '</div>';
      }
      if (pi.rationale) {
        gHtml += '<div class="sf-gap-line">' + esc(pi.rationale) + '</div>';
      }
      if (gap.scenarios && gap.scenarios.rows && gap.scenarios.rows.length) {
        gHtml += '<div class="sf-scen-grid">';
        for (var i = 0; i < gap.scenarios.rows.length; i++) {
          var r = gap.scenarios.rows[i];
          var vsCls = r.vsPricePct >= 0 ? 'sf-up' : 'sf-dn';
          gHtml += '<div class="sf-scen-item">'
            + '<div class="sf-scen-lbl">' + esc(r.label) + '</div>'
            + '<div class="sf-scen-val">$' + esc(fmt(r.impliedPrice, 2))
            + ' <span class="' + vsCls + '">(' + (r.vsPricePct >= 0 ? '+' : '') + esc(fmt(r.vsPricePct, 1)) + '%)</span></div>'
            + '<div class="sf-scen-sub">推演 EPS：$' + esc(fmt(r.eps, 2)) + '</div>'
            + '</div>';
        }
        gHtml += '</div>';
        gHtml += '<div class="sf-note">' + esc(gap.scenarios.basisPeriod + '｜' + gap.scenarios.methodology) + '</div>';
      }
      gHtml += '</div>';
      html.push(gHtml);
    }

    // 2) 營收構成 ＋ 分部營業利潤構成（由左至右橫向樹型圖，支援三層子分部細分）
    if (hasSeg) {
      function buildTreeHtml(rootTitle, rootVal, rootSub, items, kind) {
        var list = (items || []).slice(0, 7);
        if (!list.length) return '';
        var isProf = kind === 'profit';
        var childrenHtml = list.map(function (it) {
          var pctVal = isProf ? it.profitSharePct : it.sharePct;
          var amtVal = isProf ? it.operatingIncome : it.revenue;
          var w = Math.max(3, Math.min(100, Number(pctVal) || 0));
          var metaBits = ['$' + esc(fmtUsd(amtVal))];
          if (isProf && it.opMarginPct != null) {
            metaBits.push('利潤率 ' + esc(fmt(it.opMarginPct, 1)) + '%');
          } else if (!isProf && it.yoyPct != null) {
            metaBits.push('<span class="' + (it.yoyPct >= 0 ? 'sf-up' : 'sf-dn') + '">'
              + (it.yoyPct >= 0 ? '+' : '') + esc(fmt(it.yoyPct, 1)) + '%</span>');
          }
          if (!isProf && it.growthContributionPct != null && Math.abs(it.growthContributionPct) >= 0.5) {
            metaBits.push('貢獻 ' + (it.growthContributionPct >= 0 ? '+' : '') + esc(fmt(it.growthContributionPct, 1)) + 'pp');
          }

          var subHtml = '';
          if (!isProf && it.subSegments && it.subSegments.length) {
            var subLis = it.subSegments.slice(0, 4).map(function (sub) {
              var sy = sub.yoyPct != null
                ? ' · <span class="' + (sub.yoyPct >= 0 ? 'sf-up' : 'sf-dn') + '">'
                  + (sub.yoyPct >= 0 ? '+' : '') + esc(fmt(sub.yoyPct, 1)) + '%</span>'
                : '';
              return '<li class="sf-tree-item"><div class="sf-tree-node sf-tree-leaf">'
                + '<div class="sf-tn-top"><span>' + esc(sub.name) + '</span></div>'
                + '<div class="sf-tn-meta">$' + esc(fmtUsd(sub.revenue)) + sy + '</div>'
                + '</div></li>';
            }).join('');
            subHtml = '<ul class="sf-tree-children sf-tree-sub">' + subLis + '</ul>';
          }

          return '<li class="sf-tree-item' + (subHtml ? ' has-sub' : '') + '">'
            + '<div class="sf-tree-node">'
            + '<div class="sf-tn-top"><span class="sf-tn-name">' + esc(it.name) + '</span>'
            + '<b class="sf-tn-pct">' + esc(fmt(pctVal, 1)) + '%</b></div>'
            + '<div class="sf-tn-meta">' + metaBits.join(' · ') + '</div>'
            + '<div class="sf-tn-bar"><i style="width:' + w + '%"></i></div>'
            + '</div>'
            + subHtml
            + '</li>';
        }).join('');

        return '<div class="sf-tree-scroll"><div class="sf-tree ' + (isProf ? 'sf-tree-profit' : 'sf-tree-rev') + '">'
          + '<div class="sf-tree-root">'
          + '<div class="sf-tn-root-lbl">' + esc(rootTitle) + '</div>'
          + '<div class="sf-tn-root-val">' + esc(rootVal) + '</div>'
          + (rootSub ? '<div class="sf-tn-root-sub">' + rootSub + '</div>' : '')
          + '</div>'
          + '<ul class="sf-tree-children">' + childrenHtml + '</ul>'
          + '</div></div>';
      }

      var segCols = [];
      if (seg.revenueBreakdown && seg.revenueBreakdown.length) {
        var revSub = seg.totalRevenueYoyPct != null
          ? '按年 <span class="' + (seg.totalRevenueYoyPct >= 0 ? 'sf-up' : 'sf-dn') + '">'
            + (seg.totalRevenueYoyPct >= 0 ? '+' : '') + esc(fmt(seg.totalRevenueYoyPct, 1)) + '%</span>'
          : esc(seg.period || '');
        segCols.push(
          '<div class="sf-seg-card"><div class="sf-sec-title">🧩 營收構成樹型圖（10-K · ' + esc(seg.period || '') + '）</div>'
          + buildTreeHtml('總營收', '$' + fmtUsd(seg.totalRevenue), revSub, seg.revenueBreakdown, 'rev')
          + '</div>'
        );
      }
      if (seg.profitBreakdown && seg.profitBreakdown.length) {
        var opTotal = seg.totalOperatingIncome != null ? '$' + fmtUsd(seg.totalOperatingIncome) : '分部合計';
        segCols.push(
          '<div class="sf-seg-card"><div class="sf-sec-title">💰 分部營業利潤樹型圖</div>'
          + buildTreeHtml('營業利潤', opTotal, esc(seg.period || ''), seg.profitBreakdown, 'profit')
          + '</div>'
        );
      }
      if (segCols.length) html.push('<div class="sf-tree-stack">' + segCols.join('') + '</div>');
    }

    // 3) 損益表成本與利潤結構摘要列（無分部表時亦可提供業績結構）
    if (pnl) {
      var pBits = [];
      if (pnl.grossMarginPct != null) pBits.push('毛利率 <b>' + fmt(pnl.grossMarginPct, 1) + '%</b>');
      if (pnl.rdPct != null) pBits.push('研發費用率 <b>' + fmt(pnl.rdPct, 1) + '%</b>');
      if (pnl.operatingMarginPct != null) pBits.push('營業利潤率 <b>' + fmt(pnl.operatingMarginPct, 1) + '%</b>');
      if (pnl.ebitdaMarginPct != null) pBits.push('EBITDA 率 <b>' + fmt(pnl.ebitdaMarginPct, 1) + '%</b>');
      if (pnl.netMarginPct != null) pBits.push('淨利率 <b>' + fmt(pnl.netMarginPct, 1) + '%</b>');
      if (pBits.length) {
        html.push('<div class="sf-pnl-strip"><span><b>損益利潤結構（' + esc(pnl.basis) + '）</b>：' + pBits.join(' ｜ ') + '</span></div>');
      }
    }

    box.innerHTML = html.join('');
    box.hidden = !html.length;
  }

  function renderTable(fund, backdrop, consensus) {
    var tbody = $('stockFinTableBody');
    if (!tbody) return;

    var hasFund = !!(fund && fund.available);
    var hasCons = !!(consensus && consensus.available);
    if (!hasFund && !hasCons) {
      tbody.innerHTML = '<tr><td colspan="5" class="mt-empty">'
        + esc((fund && fund.reason) || '無財報資料') + '</td></tr>';
      return;
    }

    var m = (fund && fund.metrics) || {};
    var rows = [];

    function row(label, def, value, unit, asOf, source) {
      rows.push({ label: label, def: def, value: value, unit: unit, asOf: asOf, source: source });
    }

    if (hasFund) {
    if (m.revenue) {
      row('營收（' + m.revenue.basis + '）',
        m.revenue.method || '來自 SEC XBRL 損益表',
        fmtUsd(m.revenue.value), 'USD', m.revenue.to, 'SEC EDGAR');
    }
    if (m.revenue && m.revenue.yoy != null) {
      row('營收年增率', '與去年同期比較（同基期口徑）',
        fmtPct(m.revenue.yoy), '%', m.revenue.to, 'SEC EDGAR');
    }
    if (m.netIncome) {
      row('淨利（' + m.netIncome.basis + '）', '扣除所有費用與稅後',
        fmtUsd(m.netIncome.value), 'USD', m.netIncome.to, 'SEC EDGAR');
    }
    if (m.ebit) {
      row('息稅前利潤 EBIT（' + m.ebit.basis + '）',
        '營業利潤' + (m.interestCoverage != null ? '｜利息覆蓋 ' + fmt(m.interestCoverage, 1) + 'x' : ''),
        fmtUsd(m.ebit.value), 'USD', m.ebit.to, 'SEC EDGAR');
    }
    if (m.ebitda) {
      row('息稅折舊攤銷前利潤 EBITDA',
        'EBIT + 折舊攤銷' + (m.ebitdaMargin != null ? '（利潤率 ' + fmtPct(m.ebitdaMargin, 1) + '）' : ''),
        fmtUsd(m.ebitda.value), 'USD', m.ebitda.to, 'SEC EDGAR');
    }
    if (m.operatingCashFlow) {
      row('營業現金流（' + m.operatingCashFlow.basis + '）', '本業實際流入現金',
        fmtUsd(m.operatingCashFlow.value), 'USD', m.operatingCashFlow.to, 'SEC EDGAR');
    }
    if (m.freeCashFlow) {
      var fcfDef = '營業現金流 − 資本支出'
        + (m.fcfMargin != null ? '（FCF 利潤率 ' + fmtPct(m.fcfMargin, 1) + '）' : '')
        + (m.fcfToNetIncome != null ? '｜FCF/淨利 ' + fmt(m.fcfToNetIncome, 2) + 'x' : '');
      row('自由現金流 FCF（' + m.freeCashFlow.basis + '）', fcfDef,
        fmtUsd(m.freeCashFlow.value), 'USD', m.freeCashFlow.to, 'SEC EDGAR');
    }
    if (m.grossMargin != null) {
      row('毛利率', '（營收 − 營業成本）/ 營收', fmt(m.grossMargin), '%', fund.asOf, 'SEC EDGAR');
    }
    if (m.operatingMargin != null) {
      row('營業利益率', '營業利益 / 營收', fmt(m.operatingMargin), '%', fund.asOf, 'SEC EDGAR');
    }
    if (m.netMargin != null) {
      row('淨利率', '淨利 / 營收', fmt(m.netMargin), '%', fund.asOf, 'SEC EDGAR');
    }
    if (m.epsDiluted) {
      row('稀釋 EPS', '計入潛在稀釋效果', fmt(m.epsDiluted.value), 'USD/share',
        m.epsDiluted.to, 'SEC EDGAR');
    }
    if (m.roe != null) {
      row('ROE', m.roeNote ? '淨利 / 股東權益（注意：權益偏小會使比率偏高）' : '淨利 / 股東權益',
        fmt(m.roe), '%', fund.balance && fund.balance.equity ? fund.balance.equity.asOf : fund.asOf,
        'SEC EDGAR');
    }
    if (m.roic != null) {
      row('投入資本回報率 ROIC', '稅後營業利潤 / 投入資本（不受回購與槓桿扭曲）',
        fmt(m.roic), '%', fund.asOf, 'SEC EDGAR');
    }
    if (m.debtRatio != null) {
      row('資產負債率', '總負債 / 總資產'
        + (m.currentRatio != null ? '｜流動比率 ' + fmt(m.currentRatio, 2) + 'x' : ''),
        fmt(m.debtRatio), '%', fund.asOf, 'SEC EDGAR');
    }
    if (fund.balance && fund.balance.cash) {
      row('現金及約當現金', '帳上可即時動用現金',
        fmtUsd(fund.balance.cash.value), 'USD', fund.balance.cash.asOf, 'SEC EDGAR');
    }
    if (m.totalDebt != null) {
      var debtDef = '長期負債 + 短期借款'
        + (m.cashToDebt != null ? '（現金/負債 ' + fmt(m.cashToDebt, 2) + 'x）' : '');
      row('有息總負債', debtDef, fmtUsd(m.totalDebt), 'USD', fund.asOf, 'SEC EDGAR');
    }
    if (m.netDebt != null) {
      var isNetCash = m.netDebt <= 0;
      row(isNetCash ? '淨現金' : '淨負債',
        (isNetCash ? '現金大於有息負債的安全墊' : '有息總負債 − 現金')
        + (m.netDebtToEbitda != null ? '｜淨負債/EBITDA ' + fmt(m.netDebtToEbitda, 2) + 'x' : ''),
        fmtUsd(Math.abs(m.netDebt)), 'USD', fund.asOf, 'SEC EDGAR');
    }
    if (m.operatingLeaseLiability != null) {
      row('經營租賃負債（準表外承諾）',
        'ASC 842 租賃負債' + (m.broadTotalDebt != null ? '｜廣義有息負債 ' + fmtUsd(m.broadTotalDebt) : ''),
        fmtUsd(m.operatingLeaseLiability), 'USD', fund.asOf, 'SEC EDGAR');
    }
    if (m.shareChangeYoyPct != null) {
      row('稀釋股本年變動', m.shareChangeYoyPct < 0 ? '負值代表淨回購增厚每股盈利' : '正值代表股本稀釋',
        (m.shareChangeYoyPct >= 0 ? '+' : '') + fmt(m.shareChangeYoyPct, 2), '%', fund.asOf, 'SEC EDGAR');
    }
    if (m.sbcToFcfPct != null || m.sbcToRevenuePct != null) {
      row('股權激勵（SBC）佔比',
        (m.sbcToRevenuePct != null ? '佔營收 ' + fmtPct(m.sbcToRevenuePct, 1) : '')
        + (m.sbcToFcfPct != null ? '｜佔 FCF ' + fmtPct(m.sbcToFcfPct, 1) : ''),
        m.sbc ? fmtUsd(m.sbc.value) : '—', 'USD', fund.asOf, 'SEC EDGAR');
    }
    if (m.rdToRevenuePct != null) {
      row('研發費用率（R&D）', '研發投入佔營業收入比重', fmt(m.rdToRevenuePct, 2), '%', fund.asOf, 'SEC EDGAR');
    }
    if (m.receivablesYoyPct != null || m.inventoryYoyPct != null) {
      var wcText = [];
      if (m.receivablesYoyPct != null) wcText.push('應收 ' + (m.receivablesYoyPct >= 0 ? '+' : '') + fmt(m.receivablesYoyPct, 1) + '%');
      if (m.inventoryYoyPct != null) wcText.push('存貨 ' + (m.inventoryYoyPct >= 0 ? '+' : '') + fmt(m.inventoryYoyPct, 1) + '%');
      row('營運資本年變動', '與營收增速對比以識別庫存／回款壓力', wcText.join(' / '), 'YoY', fund.asOf, 'SEC EDGAR');
    }
    if (m.peRatio != null) {
      row('本益比', m.peNote || '股價 / 近四季 EPS',
        fmt(m.peRatio), 'x', fund.asOf, 'SEC EDGAR + 即時報價');
    }
    } // end if (hasFund)

    // 市場一致預期、業績驚喜與定價隱含預期（Yahoo Consensus）
    if (hasCons) {
      var ss = consensus.surpriseSummary || {};
      var val = consensus.valuation || {};
      var tgt = consensus.analystTargets || {};
      var fw = consensus.forward || {};
      if (ss.quarters > 0) {
        var lastH = consensus.history && consensus.history.length ? consensus.history[consensus.history.length - 1] : null;
        var surpDef = '近 ' + ss.quarters + ' 季平均驚喜 ' + (ss.avgSurprisePct >= 0 ? '+' : '') + fmt(ss.avgSurprisePct, 1) + '%'
          + (lastH ? '（最近季實際 ' + fmt(lastH.epsActual) + ' vs 預期 ' + fmt(lastH.epsEstimate) + '）' : '');
        row('業績驚喜（實際 vs 預期）', surpDef, ss.beatCount + '/' + ss.quarters + ' 超預期', '季',
          lastH && lastH.quarter ? lastH.quarter : '—', 'Yahoo Consensus');
      }
      if (fw['0q']) {
        row('當季一致預測', '市場預期營收 ' + fmtUsd(fw['0q'].revAvg)
          + (fw['0q'].epsGrowthPct != null ? '｜預期增速 ' + (fw['0q'].epsGrowthPct >= 0 ? '+' : '') + fmt(fw['0q'].epsGrowthPct, 1) + '%' : ''),
          fmt(fw['0q'].epsAvg), 'USD/sh', fw['0q'].endDate || '0Q', 'Yahoo Consensus');
      }
      if (fw['0y']) {
        row('當財年一致預測', '市場預期年營收 ' + fmtUsd(fw['0y'].revAvg),
          fmt(fw['0y'].epsAvg), 'USD/sh', fw['0y'].endDate || '0Y', 'Yahoo Consensus');
      }
      if (val.forwardPE != null) {
        row('遠期市盈率（Forward P/E）',
          (val.pegRatio != null ? 'PEG ' + fmt(val.pegRatio, 2) + 'x' : '')
          + (val.evToEbitda != null ? (val.pegRatio != null ? '｜' : '') + 'EV/EBITDA ' + fmt(val.evToEbitda, 1) + 'x' : ''),
          fmt(val.forwardPE, 1), 'x', '市場定價', 'Yahoo Consensus');
      }
      if (tgt.mean != null) {
        var tgtDef = (tgt.count ? tgt.count + ' 位分析師' : '分析師共識')
          + (tgt.low != null && tgt.high != null ? '｜區間 ' + fmt(tgt.low, 1) + '–' + fmt(tgt.high, 1) : '')
          + (tgt.upsidePct != null ? '｜隱含空間 ' + (tgt.upsidePct >= 0 ? '+' : '') + fmt(tgt.upsidePct, 1) + '%' : '');
        row('華爾街一致目標價', tgtDef, fmt(tgt.mean, 2), 'USD', tgt.recommendationKey || '—', 'Yahoo Consensus');
      }
    }

    // 宏觀背景：只放與個股評價直接相關的三項，不做成第二份宏觀儀表板
    if (backdrop) {
      if (backdrop.fedTargetUpper) {
        row('政策利率上限（背景）', 'FOMC 目標區間上緣',
          fmt(backdrop.fedTargetUpper.value), '%', backdrop.fedTargetUpper.asOf, 'FRED');
      }
      if (backdrop.dgs10) {
        row('10 年期殖利率（背景）', '市場交易結果，非政策利率',
          fmt(backdrop.dgs10.value), '%', backdrop.dgs10.asOf, 'FRED');
      }
      if (backdrop.termSpread) {
        row('10Y-2Y 利差（背景）', '負值代表殖利率倒掛',
          fmt(backdrop.termSpread.value), '%', backdrop.termSpread.asOf, 'FRED');
      }
    }

    if (!rows.length) {
      tbody.innerHTML = '<tr><td colspan="5" class="mt-empty">此標的無可顯示的財務欄位</td></tr>';
      return;
    }

    tbody.innerHTML = rows.map(function (r) {
      return '<tr>'
        + '<td><div class="mt-name">' + esc(r.label) + '</div>'
        + '<div class="mt-def">' + esc(r.def) + '</div></td>'
        + '<td class="ta-r mt-val">' + esc(r.value) + '</td>'
        + '<td class="mt-unit">' + esc(r.unit) + '</td>'
        + '<td class="mt-date">' + esc(r.asOf || '—') + '</td>'
        + '<td class="mt-src">' + esc(r.source || '—') + '</td>'
        + '</tr>';
    }).join('');
  }

  /** 頁腳：來源、時間、缺口 + 近 90 天 Form 4 內部人申報 */
  function renderMeta(fund, d) {
    var box = $('stockFinMeta');
    if (!box) return;
    var bits = [];

    var asOf = fund && fund.asOf;
    if (asOf) bits.push('<span class="stock-fin-meta-item"><b>財報期間</b>' + esc(asOf) + '</span>');
    if (d && d.symbol) bits.push('<span class="stock-fin-meta-item"><b>代碼</b>' + esc(d.symbol) + '</span>');
    if (d && d.generatedAt) {
      bits.push('<span class="stock-fin-meta-item"><b>產生時間</b>' + esc(shortTime(d.generatedAt)) + '</span>');
    }
    if (fund && fund.gaps && fund.gaps.length) {
      bits.push('<span class="stock-fin-meta-item"><b>資料缺口</b>' + esc(fund.gaps.join('、')) + '</span>');
    }

    var ins = d && d.insiders;
    if (ins && ins.available) {
      var insHtml = '<span class="stock-fin-meta-item"><b>內部人 Form 4（近 '
        + esc(String(ins.windowDays || 90)) + ' 天）</b>'
        + (ins.count90d > 0
          ? esc(String(ins.count90d)) + ' 筆（最新 ' + esc(ins.latestDate || '—') + '）'
          : '無申報');
      if (ins.edgarUrl && /^https:\/\/www\.sec\.gov\//.test(ins.edgarUrl)) {
        insHtml += ' <a class="wt-link" href="' + esc(ins.edgarUrl)
          + '" target="_blank" rel="noopener noreferrer">查閱 SEC 原文 ↗</a>';
      }
      insHtml += '</span>';
      bits.push(insHtml);
    }

    if (fund && fund.metrics && fund.metrics.offBalanceNote) {
      bits.push('<span class="stock-fin-meta-item"><b>表外說明</b>' + esc(fund.metrics.offBalanceNote) + '</span>');
    }

    box.innerHTML = bits.join('');
    box.hidden = !bits.length;
  }

  function shortTime(iso) {
    if (!iso) return '—';
    var d = new Date(iso);
    if (!isFinite(d.getTime())) return '—';
    function p(n) { return (n < 10 ? '0' : '') + n; }
    return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  /** 進場：由 app.js 在個股分析成功後呼叫 */
  function onStock(symbol) {
    if (!symbol) {
      clear();
      return;
    }
    // 同一檔不重抓
    if (state.symbol && state.symbol.toUpperCase() === String(symbol).toUpperCase()
      && !state.loading && $('stockFinBody') && !$('stockFinBody').hidden) {
      return;
    }
    load(symbol);
  }

  function clear() {
    var card = $('stockFinCard');
    if (card) card.hidden = true;
    state.symbol = null;
    state.seq++;
  }

  function bind() {
    var card = $('stockFinCard');
    if (card) card.hidden = false;

    var btn = $('stockFinRefresh');
    if (btn && !btn.__bound) {
      btn.__bound = true;
      btn.addEventListener('click', function () {
        if (state.symbol) load(state.symbol, { refresh: true });
      });
    }
  }

  global.StockFin = {
    load: load,
    onStock: onStock,
    clear: clear,
    bind: bind,
    state: state,
    fmtUsd: fmtUsd,
  };
})(window);
