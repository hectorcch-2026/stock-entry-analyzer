'use strict';

/**
 * 推介追蹤、追蹤事件、觀察清單與 Telegram 通知路由
 * /api/tracker/events, /api/tracker*, /api/watchlist, /api/watchlist/groups, /api/notify
 */

const yahoo = require('../lib/datasource');
const analyzer = require('../lib/analyzer');
const telegram = require('../lib/telegram');
const telegramBot = require('../lib/telegram-bot');
const candleChart = require('../lib/candle-chart');
const picksTracker = require('../lib/picks-tracker');
const quoteBatch = require('../lib/quote-batch');
const watchlistMod = require('../lib/watchlist');

module.exports = async function handleTrackerRoutes(req, res, pathname, q, ctx) {
  const {
    trackerStore, trackerJob, trackerNotifier, watchStore,
    sendJSON, sendError, readBody, normalizeSymbol, resolveSymbol, buildActionPlan,
    allowDestructive,
  } = ctx;
  const trackerTracker = picksTracker;

    /* ==========================================================
       Telegram 多人互動 Bot Webhook
       POST /api/telegram/webhook        接收 Telegram 推送事件
       POST /api/telegram/setup-webhook  註冊 Webhook URL 與指令選單
       ========================================================== */
    if (pathname === '/api/telegram/webhook' && req.method === 'POST') {
      const secret = process.env.TELEGRAM_WEBHOOK_SECRET || '';
      if (secret && String(req.headers['x-telegram-bot-api-secret-token'] || '') !== secret) {
        return sendError(res, 403, 'FORBIDDEN', 'Webhook secret 不符');
      }
      let update;
      try {
        update = JSON.parse((await readBody(req)) || '{}');
      } catch {
        return sendError(res, 400, 'BAD_JSON', '無效的 Telegram Update JSON');
      }
      // 立即回 200 避免 Telegram 等待逾時重送，背景非同步回覆使用者
      sendJSON(res, 200, { ok: true });
      telegramBot.handleUpdate(update, {
        trackerStore,
        watchStore,
        analyzer,
        resolveSymbol,
        buildActionPlan,
      }).catch((e) => console.warn('[telegram-bot] 處理失敗:', e.message));
      return;
    }

    if (pathname === '/api/telegram/setup-webhook' && req.method === 'POST') {
      const gate = allowDestructive(req, q);
      const token = process.env.PICKS_TOKEN || '';
      const hasToken = token && String(q.token || '') === token;
      if (!gate.ok && !hasToken) {
        return sendError(res, 403, 'FORBIDDEN', '需要本機連線或有效管理 token');
      }
      let body = {};
      try { body = JSON.parse((await readBody(req)) || '{}'); } catch {}
      const url = String(body.url || '').trim();
      if (!/^https:\/\//i.test(url)) {
        return sendError(res, 400, 'BAD_URL', '請提供 https:// 開頭的 Webhook URL',
          '例如 https://stock-entry-analyzer.onrender.com/api/telegram/webhook');
      }
      const [menuRes, hookRes] = await Promise.all([
        telegramBot.registerBotMenu().catch((e) => ({ ok: false, error: e.message })),
        telegramBot.setWebhook(url, process.env.TELEGRAM_WEBHOOK_SECRET || '').catch((e) => ({ ok: false, error: e.message })),
      ]);
      return sendJSON(res, 200, { ok: !!(hookRes && hookRes.ok), webhook: hookRes, menu: menuRes });
    }

    if (pathname === '/api/tracker/events') {
      const sym = String(q.symbol || '').trim().toUpperCase();
      if (!sym) {
        return sendError(res, 400, 'BAD_SYMBOL', '缺少 symbol 參數',
          '例如 /api/tracker/events?symbol=AAPL');
      }
      let recs = [];
      try {
        recs = trackerStore.list({ symbol: sym }) || [];
      } catch (e) {
        return sendError(res, 500, 'TRACKER_READ_FAILED', '讀取推介帳本失敗', e.message);
      }

      /*
       * 一檔可能被推介多次（不同日期）。每一次都產生一組事件，
       * 但**同一種類同日只留一個**交由前端的 normalizeEvents 去重，
       * 這裡不做——後端若先去掉，前端就無法還原「當天真的推了兩次」。
       */
      const events = [];
      for (const rec of recs) {
        if (rec.pickDate) {
          events.push({ type: 'pick', date: rec.pickDate, price: rec.refPrice });
        }
        if (rec.entry && rec.entry.date) {
          events.push({ type: 'entry', date: rec.entry.date, price: rec.entry.price });
        }
        if (rec.exit && rec.exit.date) {
          events.push({ type: 'exit', date: rec.exit.date, price: rec.exit.price });
        }
      }

      return sendJSON(res, 200, {
        ok: true,
        symbol: sym,
        /* 給圖例用的精簡摘要。刻意不帶 reasons / newsAi：
           那些是「為什麼推」的長文，屬於推介追蹤頁的內容，
           個股圖上只需要「哪一天、什麼價位」。 */
        records: recs.map((r) => ({
          id: r.id,
          pickDate: r.pickDate,
          refPrice: r.refPrice,
          score: r.score,
          status: r.status,
          buyLow: r.buyLow,
          buyHigh: r.buyHigh,
          stopPrice: r.stopPrice,
          targetPrice: r.targetPrice,
          entry: r.entry || null,
          exit: r.exit || null,
        })),
        events,
      });
    }

    if (pathname === '/api/tracker' || pathname === '/api/tracker/status'
        || pathname === '/api/tracker/chart.png') {
      const force = q.run === '1' || q.force === '1';
      const previewOnly = q.preview === '1';
      const token = process.env.PICKS_TOKEN || '';

      if (force && token && String(q.token || '') !== token) {
        return sendError(res, 403, 'FORBIDDEN', '強制更新需要有效的 token',
          '請在 query 帶上 token=…（伺服器端設定 PICKS_TOKEN）');
      }

      /* ---- 手動推送 Telegram ----
         為什麼要 token：這會真的發一則訊息到使用者的手機，屬於有副作用的操作。
         為什麼要 force：使用者按下「現在推一次」的意思就是「不管今天推過沒」，
         若沿用每日鎖就會被擋下、看起來像壞掉。

         「沒設 token 就開放」是錯的，而且真的出過事：
         本機沒設 PICKS_TOKEN，任何人（包括我自己的探測 curl）打一次
         ?notify=1，就會真的推一則訊息到手機。沒有密碼的門等於沒鎖門。
         所以改成 fail-closed：沒設 token 就一律拒絕，並明確告訴你怎麼開。 */
      if (q.notify === '1') {
        if (!token) {
          return sendError(res, 403, 'NOT_CONFIGURED', '未設定 PICKS_TOKEN，手動推送已停用',
            '這個端點會真的發訊息到手機，因此預設關閉。要啟用請在環境變數設定 PICKS_TOKEN，再帶 &token=…');
        }
        if (String(q.token || '') !== token) {
          return sendError(res, 403, 'FORBIDDEN', '手動推送需要有效的 token',
            '請在 query 帶上 token=…（伺服器端設定 PICKS_TOKEN）');
        }
        const result = await trackerNotifier.push({ force: true });
        return sendJSON(res, 200, { ok: true, notify: result });
      }

      /* ---- 單筆推介的 K 線圖（PNG）----
         需求要的是「在圖上標示推介／止蝕／止賺的日期與價位，方便比較」，
         而這張圖原本只在 Telegram 推送時產生——沒設 bot token 的人
         等於看不到。這裡讓網頁也能直接取同一張圖。

         為什麼是 PNG 而不是在瀏覽器用 canvas 重畫：
           同一份資料、同一個繪圖程式，網頁與手機看到的圖必然一致。
           若前端自己再畫一次，兩邊的座標邏輯遲早會分岔，
           而「圖上日期位置對不上」這種錯沒人會發現。

         只讀：不寫檔、不發訊息，所以不需要 token。 */
      if (pathname === '/api/tracker/chart.png') {
        const sym = String(q.symbol || '').trim().toUpperCase();
        if (!sym) {
          return sendError(res, 400, 'BAD_SYMBOL', '缺少 symbol 參數', '例如 /api/tracker/chart.png?symbol=AAPL');
        }
        const rec = trackerStore.list({ symbol: sym, limit: 1 })[0];
        if (!rec) {
          return sendError(res, 404, 'NOT_FOUND', `帳本裡沒有 ${sym} 的推介記錄`,
            '只有被推介過的股票才有這張圖；想單看走勢請用個股分析頁。');
        }
        const chart = await trackerNotifier.chartFor(rec);
        if (!chart || !chart.ok || !chart.png) {
          return sendError(res, 502, 'CHART_UNAVAILABLE',
            `無法取得 ${sym} 的 K 線圖`,
            (chart && chart.error) || '上游行情暫時不可用，請稍後重試。');
        }
        res.writeHead(200, {
          'Content-Type': 'image/png',
          // 圖會隨每日更新變動，但同一分鐘內重複請求不必重打上游
          'Cache-Control': 'public, max-age=60',
          'Content-Length': chart.png.length,
        });
        return res.end(chart.png);
      }

      // status 端點只回狀態，不跑任何東西
      if (pathname === '/api/tracker/status') {        const payload = {
          ok: true,
          job: trackerJob.status(),
          ledger: trackerStore.stats(),
          notifier: trackerNotifier.status(),
        };
        // 只組訊息、不送出：讓人可以先看看會推什麼，再決定要不要真的推。
        // 這條不需要 token，因為它沒有任何副作用（不寫檔、不發訊息）。
        if (q.notifyPreview === '1') {
          payload.notifier.preview = trackerNotifier.preview();
        }
        return sendJSON(res, 200, payload);
      }

      let jobResult = null;
      if (!previewOnly) {
        try {
          jobResult = await trackerJob.dailyRun({ force });
        } catch (e) {
          // 更新失敗不該讓「看歷史」也跟著失效：帳本已經有資料就照樣回傳
          jobResult = { ran: false, reason: `更新失敗：${e.message}` };
        }
      }

      const listOpts = {
        status: q.status ? String(q.status).split(',') : null,
        symbol: q.symbol || null,
        from: q.from || null,
        to: q.to || null,
        limit: q.limit ? Number(q.limit) : null,
      };
      const rows = trackerStore.list(listOpts);
      const sum = trackerStore.summary();

      /* 每筆推介標上「是否已在觀察清單」。
         為什麼在後端算：前端若逐筆查會變成 N 次請求，或得自己
         維護一份可能過期的鏡像。後端有唯一真相（watchStore），
         一次算完回傳最省事也最不會不一致。 */
      const watchSet = watchStore.symbolSet();
      const rowsWithWatch = rows.map((r) => ({
        ...r,
        watched: watchSet.has(String(r.symbol || '').toUpperCase()),
        /* 依現價算出的止賺／止蝕幅度。
           為什麼不存進帳本：這是每秒都在變的衍生值，寫進去等於
           用今天的價格改寫「當時設定的目標」。帳本必須只增不改。
           放在回應裡，每次開啟頁面都是最新的，歷史紀錄也不受污染。 */
        risk: trackerStore.riskFromNow(r),
      }));

      return sendJSON(res, 200, {
        ok: true,
        updated: jobResult,
        // 帳本
        summary: sum,
        count: rowsWithWatch.length,
        records: rowsWithWatch,
        // 前端下拉用：帳本裡出現過的推介日期（新到舊）
        dates: [...new Set(trackerStore.records.map((r) => r.pickDate))].sort().reverse(),
        statusLabel: trackerTracker.STATUS_LABEL,
        statusOrder: trackerTracker.STATUS_ORDER,
        recovered: trackerStore.recovered || null,
        schedule: {
          throttleMinutes: Math.round(trackerJob.status().throttleMinutes),
          dailyLimit: trackerJob.status().dailyLimit,
          minScore: trackerJob.status().minScore,
          capitalUsd: trackerStore.capitalUsd,
          note: '每次有人開啟本頁會檢查是否該更新；30 分鐘內重複開啟直接讀檔。已結案的記錄永不重算。',
        },
      });
    }

    /* ==========================================================
       觀察清單（Watchlist）
       ----------------------------------------------------------
       端點：
         GET    /api/watchlist               清單（含每檔的即時資訊？不，見下）
         POST   /api/watchlist               加入 { symbol, name?, market?, currency?, fromPick? }
         DELETE /api/watchlist?symbol=XXX    移出

       為什麼「加入」用 POST 而不是 GET：
         它會改變持久狀態。用 GET 會讓瀏覽器預抓、快取、或使用者
         在網址列按 Enter 重送，都是不該發生副作用的時機。

       為什麼 GET 不順便抓即時報價：
         觀察清單可能有數十檔，每檔一次上游請求會讓這個端點變慢且脆弱
         （任一檔逾時就整頁卡住）。清單本身只回「使用者存了什麼」，
         報價由前端各自決定要不要抓。
       ========================================================== */
    if (pathname === '/api/watchlist') {
      if (req.method === 'POST') {
        let body;
        try {
          body = JSON.parse((await readBody(req)) || '{}');
        } catch (e) {
          return sendError(res, 400, 'BAD_JSON', '請求內容不是合法的 JSON');
        }
        const r = watchStore.add(body, { fromPick: body.fromPick });
        if (!r.added && r.reason && r.reason.indexOf('已在觀察清單') === -1) {
          // 只有「真的失敗」才回 400；重複加入是正常結果
          return sendError(res, 400, 'BAD_SYMBOL', r.reason);
        }
        if (r.added) watchStore.save();
        return sendJSON(res, 200, {
          ok: true,
          added: r.added,
          reason: r.reason || null,
          item: r.item || null,
          count: watchStore.stats().count,
        });
      }

      if (req.method === 'DELETE') {
        const sym = q.symbol || '';
        const r = watchStore.remove(sym);
        if (!r.removed) {
          return sendError(res, 404, 'NOT_IN_WATCHLIST', r.reason || '不在觀察清單', '請確認代碼是否正確');
        }
        watchStore.save();
        return sendJSON(res, 200, {
          ok: true, removed: true, item: r.item, count: watchStore.stats().count,
        });
      }

      /*
       * PATCH /api/watchlist?symbol=XXX  { groupId: "g…" | null }
       *
       * 只改「這一檔屬於哪一組」，不動任何其他欄位。
       * 放在同一個 path 而不是 /watchlist/move，是因為它的主體
       * 就是「一筆 watchlist 項目」，與 DELETE 同一組資源。
       *
       * groupId = null 或空字串 → 移出組別（回到未分組）。
       * 這是必要的：使用者要能「取消分組」而不必刪掉股票。
       */
      if (req.method === 'PATCH') {
        const sym = q.symbol || '';
        if (!sym) return sendError(res, 400, 'EMPTY', '請提供股票代碼', '例如 /api/watchlist?symbol=AAPL');
        let body;
        try {
          body = JSON.parse((await readBody(req)) || '{}');
        } catch (e) {
          return sendError(res, 400, 'BAD_JSON', '請求內容不是合法的 JSON');
        }

        const hasMetaPatch = Object.prototype.hasOwnProperty.call(body, 'position')
          || Object.prototype.hasOwnProperty.call(body, 'alert')
          || Object.prototype.hasOwnProperty.call(body, 'note');

        if (hasMetaPatch) {
          const r = watchStore.updateItem(sym, body);
          if (!r.updated) {
            const isNoGroup = /找不到這個組別/.test(r.reason || '');
            return sendError(res, 404,
              isNoGroup ? 'NO_SUCH_GROUP' : 'NOT_IN_WATCHLIST',
              r.reason || '更新失敗', '請重新載入觀察清單後再試');
          }
          watchStore.save();
          return sendJSON(res, 200, {
            ok: true, updated: true, item: r.item,
            count: watchStore.stats().count,
            portfolio: watchStore.portfolioSummary(),
            groups: watchStore.groups(),
            grouped: watchStore.grouped(),
          });
        }

        const r = watchStore.moveToGroup(sym, body.groupId);
        if (!r.moved) {
          if (r.unchanged) {
            // 已經在那一組：回 200，前端不必特判（與重複加入同一個道理）
            return sendJSON(res, 200, {
              ok: true, moved: false, unchanged: true, item: r.item,
              groups: watchStore.groups(), grouped: watchStore.grouped(),
            });
          }
          const isNoGroup = /找不到這個組別/.test(r.reason || '');
          return sendError(res, isNoGroup ? 404 : 404,
            isNoGroup ? 'NO_SUCH_GROUP' : 'NOT_IN_WATCHLIST',
            r.reason || '移動失敗', '請重新載入觀察清單後再試');
        }
        watchStore.save();
        return sendJSON(res, 200, {
          ok: true, moved: true, item: r.item, from: r.from,
          count: watchStore.stats().count,
          portfolio: watchStore.portfolioSummary(),
          groups: watchStore.groups(),
          grouped: watchStore.grouped(),
        });
      }

      const items = watchStore.list();
      return sendJSON(res, 200, {
        ok: true,
        count: items.length,
        items,
        portfolio: watchStore.portfolioSummary(),
        // 組別清單（含空組），讓前端能畫出「還沒有股票的組」
        groups: watchStore.groups(),
        // 分好組的視圖（含未分組），前端可直接渲染
        grouped: watchStore.grouped(),
        stats: watchStore.stats(),
      });
    }

    /* ==========================================================
       觀察清單 · 到價提醒檢查 + 持倉即時報價
       POST /api/watchlist/check-alerts  { notify?: boolean, force?: boolean, preview?: boolean }
       ========================================================== */
    if (pathname === '/api/watchlist/check-alerts' && req.method === 'POST') {
      let body = {};
      try {
        const raw = await readBody(req);
        if (raw) body = JSON.parse(raw);
      } catch (e) {
        return sendError(res, 400, 'BAD_JSON', '請求內容不是合法的 JSON');
      }

      const items = watchStore.list();
      const syms = items
        .filter((it) => (it.alert && it.alert.enabled !== false) || (it.position && it.position.shares > 0))
        .map((it) => it.symbol);

      if (!syms.length) {
        return sendJSON(res, 200, {
          ok: true,
          checked: 0,
          quotes: {},
          triggered: [],
          notified: false,
          note: '目前沒有設定持倉或啟用到價提醒的標的',
        });
      }

      const quotesMap = {};
      try {
        const batch = await quoteBatch.getQuotes(syms);
        const rows = batch && Array.isArray(batch.quotes) ? batch.quotes : [];
        for (const qRow of rows) {
          if (qRow && qRow.symbol && Number.isFinite(qRow.price)) {
            quotesMap[String(qRow.symbol).toUpperCase()] = {
              price: qRow.price,
              changePct: Number.isFinite(qRow.changePct) ? qRow.changePct : null,
              currency: qRow.currency || '',
            };
          }
        }
      } catch (e) {
        return sendError(res, 502, 'QUOTE_FAILED', '無法取得觀察清單最新報價', e.message);
      }

      const ev = watchlistMod.evaluateAlerts(items, quotesMap, {
        ignoreCooldown: body.force === true,
      });

      let notified = false;
      let notifyNote = null;
      if (ev.triggered.length && body.notify === true) {
        if (telegram.isConfigured()) {
          const lines = ['🔔 觀察清單到價提醒'];
          for (const tr of ev.triggered) {
            lines.push(`• ${tr.symbol}｜${tr.label}：現價 ${tr.price.toFixed(2)}（門檻 ${tr.threshold.toFixed(2)}）`);
          }
          try {
            await telegram.sendMessage(lines.join('\n'));
            notified = true;
          } catch (e) {
            notifyNote = `Telegram 推送失敗：${e.message}`;
          }
        } else {
          notifyNote = '未設定 Telegram Bot，僅在網頁顯示觸發結果';
        }
      }

      if (ev.triggered.length && body.preview !== true) {
        watchStore.markAlertsTriggered(ev.triggered);
        watchStore.save();
      }

      return sendJSON(res, 200, {
        ok: true,
        checked: ev.checked,
        quotes: quotesMap,
        triggered: ev.triggered,
        notified,
        note: notifyNote || (ev.triggered.length
          ? `共觸發 ${ev.triggered.length} 條到價提醒`
          : `已檢查 ${ev.checked} 檔設定提醒的標的，目前未觸發`),
      });
    }

    /* ==========================================================
       觀察清單 · 匯入 JSON 備份
       POST /api/watchlist/import  { items: [...], groups?: [...] }
       ========================================================== */
    if (pathname === '/api/watchlist/import' && req.method === 'POST') {
      let body;
      try {
        body = JSON.parse((await readBody(req)) || '{}');
      } catch (e) {
        return sendError(res, 400, 'BAD_JSON', '備份檔不是合法的 JSON');
      }
      const listIn = Array.isArray(body.items) ? body.items : (Array.isArray(body) ? body : null);
      if (!listIn) return sendError(res, 400, 'BAD_FORMAT', '缺少 items 陣列');

      let added = 0;
      let updated = 0;
      for (const row of listIn.slice(0, 200)) {
        if (!row || !row.symbol) continue;
        const r = watchStore.add(row, { fromPick: row.fromPick });
        if (r.added) added++;
        if (row.position || row.alert || row.note) {
          const u = watchStore.updateItem(row.symbol, {
            position: row.position || null,
            alert: row.alert || null,
            note: row.note || null,
          });
          if (u.updated && !r.added) updated++;
        }
      }
      watchStore.save();
      return sendJSON(res, 200, {
        ok: true,
        added,
        updated,
        count: watchStore.stats().count,
        items: watchStore.list(),
        portfolio: watchStore.portfolioSummary(),
      });
    }

    /* ==========================================================
       觀察清單 · 組別
       ----------------------------------------------------------
         POST   /api/watchlist/groups            建立 { name }
         PATCH  /api/watchlist/groups            改名 { id, name }
         DELETE /api/watchlist/groups?id=XXX     刪除（項目降級為未分組）

       為什麼組別用 query/body 而不是 /groups/:id 路徑：
         本專案的端點全部是「path + query」的扁平風格
         （/api/tracker?symbol=、/api/watchlist?symbol=），
         沒有用過路徑參數。跟著既有風格走，前端的 SA.api()
         不必為這一組另外長出一套 URL 拼裝邏輯。
       ========================================================== */
    if (pathname === '/api/watchlist/groups') {
      if (req.method === 'POST') {
        let body;
        try {
          body = JSON.parse((await readBody(req)) || '{}');
        } catch (e) {
          return sendError(res, 400, 'BAD_JSON', '請求內容不是合法的 JSON');
        }
        const r = watchStore.createGroup(body.name);
        if (!r.created) return sendError(res, 400, 'BAD_GROUP', r.reason, '組別名稱請填 1–40 個字');
        watchStore.save();
        return sendJSON(res, 200, {
          ok: true, created: true, group: r.group, groups: watchStore.groups(),
        });
      }

      if (req.method === 'PATCH') {
        let body;
        try {
          body = JSON.parse((await readBody(req)) || '{}');
        } catch (e) {
          return sendError(res, 400, 'BAD_JSON', '請求內容不是合法的 JSON');
        }
        const r = watchStore.renameGroup(body.id, body.name);
        /* 「名稱沒變」不算錯誤：使用者可能只是打開編輯又按了確定。
           回 200 + unchanged，前端就不必特判。 */
        if (!r.renamed && !r.unchanged) {
          return sendError(res, 404, 'NO_SUCH_GROUP', r.reason, '請重新載入觀察清單後再試');
        }
        if (r.renamed) watchStore.save();
        return sendJSON(res, 200, {
          ok: true, renamed: !!r.renamed, unchanged: !!r.unchanged,
          group: r.group, groups: watchStore.groups(),
        });
      }

      if (req.method === 'DELETE') {
        const r = watchStore.removeGroup(q.id || '');
        if (!r.removed) {
          return sendError(res, 404, 'NO_SUCH_GROUP', r.reason, '請重新載入觀察清單後再試');
        }
        watchStore.save();
        /* movedToUngrouped 一定要回：前端要用它告訴使用者
           「N 檔已移至未分組」。沒有這個數字，使用者會以為
           刪組別把裡面的股票一起刪了——而那是不可逆的恐慌。 */
        return sendJSON(res, 200, {
          ok: true, removed: true, group: r.group,
          movedToUngrouped: r.movedToUngrouped,
          groups: watchStore.groups(),
          items: watchStore.list(),
        });
      }

      return sendError(res, 405, 'METHOD_NOT_ALLOWED', '組別端點只接受 POST / PATCH / DELETE');
    }



    if (pathname === '/api/notify' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      if (!body.symbol) return sendError(res, 400, 'EMPTY', '缺少 symbol 參數');

      // 前端會帶完整載荷（價格、訊號、新聞），但外部系統 / curl 常只給 symbol。
      // 缺價格時自動補一次分析，避免送出「現價：—」這種無資訊量的通知。
      if (body.price == null || !body.name) {
        try {
          const d = await analyzer.analyze(body.symbol);
          body.name = body.name || d.meta.name || body.symbol;
          body.price = body.price ?? d.meta.price;
          body.changePercent = body.changePercent ?? d.meta.changePercent;
          body.currency = body.currency || d.meta.currency;
          body.signals = body.signals || {
            buyZone: d.buyZone, score: d.score,
            verdictLabel: d.verdict?.label, probUp20: d.probabilities?.probUp20,
          };
          if (!Array.isArray(body.news)) {
            body.news = await yahoo.news(d.meta.symbol, 3, d.meta.name).catch(() => []);
          }
        } catch (e) {
          // 補資料失敗不阻擋通知：仍送出既有內容，並附上提示
          body.__enrichError = e.message;
        }
      }

      const result = await telegram.send(body);
      if (body.__enrichError) result.warning = `自動補齊行情失敗：${body.__enrichError}`;
      return sendJSON(res, result.ok ? 200 : 502, result);
    }


  return false;
};
