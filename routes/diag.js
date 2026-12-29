'use strict';

/**
 * 上游連線與來源診斷路由（預設停用，須設 ENABLE_DIAG=1 才啟用）
 * /api/diag, /api/diag/source, /api/diag/kline, /api/diag/url, /api/diag/hdr, /api/diag/probe
 */

const datasource = require('../lib/datasource');
const kline = require('../lib/kline');

module.exports = async function handleDiagRoutes(req, res, pathname, q, ctx) {
  if (pathname !== '/api/diag' && !pathname.startsWith('/api/diag/')) return false;

  const { sendJSON, sendError } = ctx;
  if (String(process.env.ENABLE_DIAG || '') !== '1') {
    return sendError(
      res, 403, 'DIAG_DISABLED',
      '診斷端點在預設環境已停用',
      '僅供除錯使用；如需啟用請於環境變數設定 ENABLE_DIAG=1'
    );
  }

    if (pathname === '/api/diag') {
      const targets = [
        ['yahoo', 'https://query1.finance.yahoo.com/v8/finance/chart/AAPL?range=5d&interval=1d'],
        ['yahoo2', 'https://query2.finance.yahoo.com/v8/finance/chart/AAPL?range=5d&interval=1d'],
        ['eastmoney', 'https://push2.eastmoney.com/api/qt/stock/get?secid=105.AAPL&fields=f43,f57'],
        ['em-his', 'https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=105.AAPL&fields1=f1&fields2=f51,f53&klt=101&lmt=2&end=20500101'],
        ['sina', 'https://hq.sinajs.cn/list=gb_aapl'],
        ['tencent', 'https://qt.gtimg.cn/q=usAAPL'],
        ['tc-kline-web', 'https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=usAAPL.OQ,day,,,5,qfq'],
        ['tc-kline', 'https://ifzq.gtimg.cn/appstock/app/fqkline/get?param=usAAPL.OQ,day,,,5,qfq'],
        ['tc-kline-px', 'https://proxy.finance.qq.com/ifzqgtimg/appstock/app/fqkline/get?param=usAAPL.OQ,day,,,5,qfq'],
        ['tc-search', 'https://smartbox.gtimg.cn/s3/?v=2&q=AAPL&t=all'],
        ['stooq', 'https://stooq.com/q/d/l/?s=aapl.us&i=d'],
        ['telegram', 'https://api.telegram.org/'],
        ['cloudflare', 'https://1.1.1.1/cdn-cgi/trace'],
        ['example', 'https://example.com/'],
      ];
      const out = {};
      await Promise.all(targets.map(async ([name, url]) => {
        const t0 = Date.now();
        try {
          const r = await fetch(url, {
            headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://finance.yahoo.com/' },
            signal: AbortSignal.timeout(8000),
          });
          const body = await r.text().catch(() => '');
          out[name] = { ok: r.ok, status: r.status, ms: Date.now() - t0, len: body.length, head: body.slice(0, 60).replace(/\s+/g, ' ') };
        } catch (e) {
          out[name] = { ok: false, error: (e.cause?.code || e.name || e.message || '').toString().slice(0, 60), ms: Date.now() - t0 };
        }
      }));
      return sendJSON(res, 200, { ok: true, env: { node: process.version, dataSource: process.env.DATA_SOURCE || 'auto' }, targets: out });
    }

    // 來源內部路徑診斷：針對指定代碼追蹤各來源的解析與取資料過程
    if (pathname === '/api/diag/source') {
      const sym = (q.symbol || 'AAPL').trim();
      const trace = {};
      try {
        const tc = require('../lib/tencent');
        const t0 = Date.now();
        const resolved = await tc.resolveCode(sym);
        trace.tencentResolve = {
          ms: Date.now() - t0,
          qq: resolved.qq,
          suffix: resolved.suffix,
          price: resolved.quote?.price ?? null,
          fullCode: resolved.quote?.fullCode ?? null,
          name: resolved.quote?.name ?? null,
        };
      } catch (e) { trace.tencentResolve = { error: (e.message || String(e)).slice(0, 120) }; }
      try {
        const tc = require('../lib/tencent');
        const t0 = Date.now();
        const ch = await tc.chart(sym, '2y', '1d');
        trace.tencentChart = { ms: Date.now() - t0, candles: ch.candles.length, last: ch.candles.slice(-1)[0]?.c ?? null, symbol: ch.meta.symbol };
      } catch (e) { trace.tencentChart = { error: (e.message || String(e)).slice(0, 120), code: e.code }; }
      try {
        const tc = require('../lib/tencent');
        const t0 = Date.now();
        const qt = await tc.quote(sym);
        trace.tencentQuote = { ms: Date.now() - t0, symbol: qt.symbol, price: qt.price, currency: qt.currency };
      } catch (e) { trace.tencentQuote = { error: (e.message || String(e)).slice(0, 120), code: e.code }; }
      try {
        const em = require('../lib/eastmoney');
        const t0 = Date.now();
        const ch = await em.chart(sym, '2y', '1d');
        trace.eastmoneyChart = { ms: Date.now() - t0, candles: ch.candles.length };
      } catch (e) { trace.eastmoneyChart = { error: (e.message || String(e)).slice(0, 120), code: e.code }; }
      try {
        const yh = require('../lib/yahoo');
        const t0 = Date.now();
        const ch = await yh.chart(sym, '2y', '1d');
        trace.yahooChart = { ms: Date.now() - t0, candles: ch.candles.length };
      } catch (e) { trace.yahooChart = { error: (e.message || String(e)).slice(0, 120), code: e.code, status: e.status }; }
      /*
       * ── chartWithAdj 逐 range 診斷 ──────────────────────────────
       *
       * 為什麼需要這一格：
       *   trace.yahooChart 只測 `chart()` 的 2y，但 RRG 用的是
       *   `chartWithAdj()` 的 **10y**（見 lib/rrg.js TIMEFRAMES）。
       *   兩者是不同的程式路徑（後者多帶 events=div,split 並讀 adjclose），
       *   而且 range 不同——只測 2y 會得到「Yahoo 正常」的結論，
       *   卻無法解釋 RRG 為何 NO_BENCHMARK。
       *
       * 實測對照：線上 /api/rrg 回 503 NO_BENCHMARK 且僅耗 1 秒，
       * 而 /api/rrg/treemap（用 chartWithAdj 2y）正常。
       * 這暗示差異在 range 而非函式。逐 range 列出結果即可判定。
       */
      trace.chartWithAdj = {};
      // `yh` 原本宣告在 try 區塊內，區塊外取用不到（會 ReferenceError）。
      // 這裡獨立 require 一次；模組快取讓它幾乎零成本。
      const yhAdj = require('../lib/yahoo');
      for (const rg of ['1y', '2y', '5y', '10y']) {
        const t0 = Date.now();
        try {
          const r = await yhAdj.chartWithAdj(sym, rg, '1d');
          trace.chartWithAdj[rg] = {
            ms: Date.now() - t0,
            candles: r.candles.length,
            adjLen: Array.isArray(r.adjClose) ? r.adjClose.length : null,
            source: r.source || null,
          };
        } catch (e) {
          trace.chartWithAdj[rg] = {
            ms: Date.now() - t0,
            error: (e.message || String(e)).slice(0, 140),
            code: e.code || null,
            status: e.status || null,
          };
        }
      }
      return sendJSON(res, 200, { ok: true, symbol: sym, trace });
    }

    // K 線主機 / 標頭矩陣診斷：釐清部署環境對 K 線子網域的放行條件
    if (pathname === '/api/diag/kline') {
      const code = (q.code || 'usAAPL.OQ').trim();
      const hosts = [
        'https://web.ifzq.gtimg.cn',
        'https://ifzq.gtimg.cn',
        'https://proxy.finance.qq.com/ifzqgtimg',
      ];
      const referers = [
        ['gu', 'https://gu.qq.com/'],
        ['yahoo', 'https://finance.yahoo.com/'],
        ['none', null],
      ];
      const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
      const out = {};
      await Promise.all(hosts.flatMap((h) => referers.map(async ([rname, ref]) => {
        const label = h.replace('https://', '') + '|' + rname;
        const t0 = Date.now();
        const headers = { 'User-Agent': ua };
        if (ref) headers.Referer = ref;
        const url = `${h}/appstock/app/fqkline/get?param=${encodeURIComponent(`${code},day,,,5,qfq`)}`;
        try {
          const r = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });
          const buf = Buffer.from(await r.arrayBuffer());
          const txt = new TextDecoder('gbk').decode(buf);
          let rows = null, keys = null, parseErr = null;
          try {
            const j = JSON.parse(txt);
            keys = Object.keys(j?.data || {});
            const d = j?.data?.[code];
            rows = (d?.day || d?.qfqday || []).length;
          } catch (e) { parseErr = e.message.slice(0, 60); }
          out[label] = { ok: r.ok, status: r.status, ms: Date.now() - t0, len: buf.length, keys, rows, parseErr, head: txt.slice(0, 90).replace(/\s+/g, ' ') };
        } catch (e) {
          out[label] = { ok: false, error: (e.cause?.code || e.name || e.message || '').toString().slice(0, 60), ms: Date.now() - t0 };
        }
      })));
      return sendJSON(res, 200, { ok: true, code, results: out });
    }

    // URL 編碼變體診斷：釐清出口代理是否對 %2C（逗號）等編碼敏感
    if (pathname === '/api/diag/url') {
      const host = (q.host || 'https://ifzq.gtimg.cn').trim();
      const codes = (q.codes || 'usAAPL.OQ,hk00700,usAAPL').split(',').map((s) => s.trim()).filter(Boolean);
      const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
      const out = [];
      for (const code of codes) {
        const raw = `${code},day,,,5,qfq`;
        const variants = [
          ['raw', raw],
          ['enc', encodeURIComponent(raw)],
          ['encCodeOnly', encodeURIComponent(code) + ',day,,,5,qfq'],
        ];
        for (const [label, param] of variants) {
          const url = `${host}/appstock/app/fqkline/get?param=${param}`;
          const t0 = Date.now();
          try {
            const r = await fetch(url, { headers: { 'User-Agent': ua, Referer: 'https://gu.qq.com/' }, signal: AbortSignal.timeout(8000) });
            const buf = Buffer.from(await r.arrayBuffer());
            const txt = new TextDecoder('gbk').decode(buf);
            let rows = null;
            try { const j = JSON.parse(txt); const d = j?.data?.[code]; rows = (d?.day || d?.qfqday || []).length; } catch { /* 非 JSON */ }
            out.push({ code, label, status: r.status, ms: Date.now() - t0, len: buf.length, rows, head: txt.slice(0, 55).replace(/\s+/g, ' ') });
          } catch (e) {
            out.push({ code, label, error: (e.cause?.code || e.name || e.message || '').toString().slice(0, 50), ms: Date.now() - t0 });
          }
        }
      }
      return sendJSON(res, 200, { ok: true, host, results: out });
    }

    // 標頭矩陣診斷：比對 UA / Referer 對出口代理放行的影響
    if (pathname === '/api/diag/hdr') {
      const code = (q.code || 'usAAPL.OQ').trim();
      const host = (q.host || 'https://ifzq.gtimg.cn').trim();
      const url = `${host}/appstock/app/fqkline/get?param=${code},day,,,5,qfq`;
      const variants = [
        ['ua-short-yahoo', { 'User-Agent': 'Mozilla/5.0', Referer: 'https://finance.yahoo.com/' }],
        ['ua-short-gu', { 'User-Agent': 'Mozilla/5.0', Referer: 'https://gu.qq.com/' }],
        ['ua-short-none', { 'User-Agent': 'Mozilla/5.0' }],
        ['ua-chrome-yahoo', { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36', Referer: 'https://finance.yahoo.com/' }],
        ['ua-chrome-gu', { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36', Referer: 'https://gu.qq.com/' }],
        ['ua-curltc', { 'User-Agent': 'curl/8.0' }],
        ['no-headers', {}],
      ];
      const out = {};
      for (const [label, headers] of variants) {
        const t0 = Date.now();
        try {
          const r = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });
          const buf = Buffer.from(await r.arrayBuffer());
          const txt = new TextDecoder('gbk').decode(buf);
          let rows = null;
          try { const j = JSON.parse(txt); const d = j?.data?.[code]; rows = (d?.day || d?.qfqday || []).length; } catch { /* 非 JSON */ }
          out[label] = { status: r.status, ms: Date.now() - t0, len: buf.length, rows, head: txt.slice(0, 50).replace(/\s+/g, ' ') };
        } catch (e) {
          out[label] = { error: (e.cause?.code || e.name || e.message || '').toString().slice(0, 50), ms: Date.now() - t0 };
        }
      }
      return sendJSON(res, 200, { ok: true, code, host, results: out });
    }

    // 端點形狀探測：在多個候選 URL 中找出部署環境可用的 K 線端點
    if (pathname === '/api/diag/probe') {
      const code = (q.code || 'usAAPL.OQ').trim();
      const cands = [
        ['qt-kline', `https://qt.gtimg.cn/q=${code}`],
        ['ifzq-fqkline', `https://ifzq.gtimg.cn/appstock/app/fqkline/get?param=${code},day,,,20,qfq`],
        ['ifzq-kline', `https://ifzq.gtimg.cn/appstock/app/kline/kline?param=${code},day,,,20`],
        ['ifzq-newfq', `https://ifzq.gtimg.cn/appstock/app/newfqkline/get?param=${code},day,,,20,qfq`],
        ['web-fqkline', `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${code},day,,,20,qfq`],
        ['web-kline', `https://web.ifzq.gtimg.cn/appstock/app/kline/kline?param=${code},day,,,20`],
        ['web-newfq', `https://web.ifzq.gtimg.cn/appstock/app/newfqkline/get?param=${code},day,,,20,qfq`],
        ['px-fqkline', `https://proxy.finance.qq.com/ifzqgtimg/appstock/app/fqkline/get?param=${code},day,,,20,qfq`],
        ['px-newfq', `https://proxy.finance.qq.com/ifzqgtimg/appstock/app/newfqkline/get?param=${code},day,,,20,qfq`],
        ['px-min', `https://proxy.finance.qq.com/ifzqgtimg/appstock/app/minute/query?code=${code}`],
        ['ifzq-min', `https://ifzq.gtimg.cn/appstock/app/minute/query?code=${code}`],
        ['qt-kline2', `https://qt.gtimg.cn/q=${code},day`],
        ['sinajs', `https://hq.sinajs.cn/list=gb_aapl`],
        ['em-push2', `https://push2.eastmoney.com/api/qt/stock/get?secid=105.AAPL&fields=f43,f57`],
      ];
      const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
      const out = {};
      await Promise.all(cands.map(async ([label, url]) => {
        const t0 = Date.now();
        try {
          const r = await fetch(url, { headers: { 'User-Agent': ua, Referer: 'https://gu.qq.com/' }, signal: AbortSignal.timeout(8000) });
          const buf = Buffer.from(await r.arrayBuffer());
          // 嘗試以 UTF-8 與 GBK 解碼，看哪個能得到 JSON
          const utf8 = buf.toString('utf8');
          let gbk = ''; try { gbk = new TextDecoder('gbk').decode(buf); } catch { /* 忽略 */ }
          const pick = utf8.trim().startsWith('{') ? utf8 : gbk;
          let rows = null;
          try { const j = JSON.parse(pick); const d = j?.data?.[code]; const k = d ? (d.day || d.qfqday || d.data) : null; rows = Array.isArray(k) ? k.length : null; } catch { /* 非 JSON */ }
          out[label] = { status: r.status, ms: Date.now() - t0, len: buf.length, rows, head: pick.slice(0, 60).replace(/\s+/g, ' ') };
        } catch (e) {
          out[label] = { error: (e.cause?.code || e.name || e.message || '').toString().slice(0, 46), ms: Date.now() - t0 };
        }
      }));
      return sendJSON(res, 200, { ok: true, code, results: out });
    }


  return false;
};
