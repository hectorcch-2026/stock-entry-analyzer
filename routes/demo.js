'use strict';

/**
 * 本機 Demo 評分板資料層與路由（/api/demo-feedback）
 */

const fs = require('fs');
const path = require('path');
const ROOT_DIR = path.join(__dirname, '..');

const DEMO_FEEDBACK_FILE = path.join(ROOT_DIR, 'data', 'demo-feedback.json');
const DEMO_FEEDBACK_MAX = 500;

const demoFeedback = (() => {
  let items = null;
  let seq = 0;
  /*
   * ── 為什麼要記住「上次寫檔成不成功」（v1.0.94 · 環境容錯）──────
   * 工單 §3-4 要求：正式環境（Render 唯讀或無本機檔案系統）不能拋
   * 未處理錯誤、也不能讓 console 有 error。
   *
   * 現況是 persist() 把錯誤吞掉只寫 console.error —— 看起來「不會壞」，
   * 但真正發生時危險的是**另一半**：items 已經 push 進記憶體，
   * 於是 API 回 `ok:true, added:1`，使用者看到「已存下 1 筆」，
   * 下一次冷啟動（Render 免費實例閒置就回收）全部消失。
   * 那不是容錯，那是**靜默的資料遺失**。
   *
   * 所以改成：寫檔失敗要記得，回應時如實帶上，前端才能說
   * 「這次只存在記憶體，重啟後會消失」。
   */
  let lastWriteError = null;

  function load() {
    if (items) return items;
    try {
      const raw = fs.readFileSync(DEMO_FEEDBACK_FILE, 'utf8');
      const arr = JSON.parse(raw);
      items = Array.isArray(arr) ? arr : [];
    } catch {
      items = [];
    }
    // seq 取現有最大值，重啟後不會撞號
    for (const it of items) if (it && it.id > seq) seq = it.id;
    return items;
  }

  function persist() {
    try {
      fs.mkdirSync(path.dirname(DEMO_FEEDBACK_FILE), { recursive: true });
      const tmp = DEMO_FEEDBACK_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(items, null, 2), 'utf8');
      fs.renameSync(tmp, DEMO_FEEDBACK_FILE);
      lastWriteError = null;
      return true;
    } catch (e) {
      lastWriteError = e.message || String(e);
      /* 仍然印出來：這是維運線索，不是使用者介面。
         差別在於現在「有印」也「有回報」，而不是只有前者。 */
      console.error('[demo-feedback] 寫檔失敗：', e.message);
      return false;
    }
  }

  function clip(v, n) {
    return typeof v === 'string' ? v.slice(0, n) : '';
  }

  const RATINGS = new Set(['good', 'ok', 'bad']);

  /**
   * 正規化單筆留言。
   *
   * 兩種模式（可同時）：
   *   ① 評分模式：comp = 元件 id、rating = good|ok|bad。文字可留空。
   *   ② 自由模式：只有 text。
   *
   * 為什麼要分兩種：使用者最常說的是「這個東西不好」，而「這個東西」
   * 需要我先準備好清單他才能點。純文字則用來補「為什麼不好」。
   * 只有兩者都沒有時才算空。
   */
  function normalize(body) {
    const text = clip(body.text, 2000).trim();
    const comp = clip(body.comp, 60).trim();
    const rawRating = clip(body.rating, 10).trim();
    const rating = RATINGS.has(rawRating) ? rawRating : null;

    if (!text && !rating) return null;

    return {
      id: ++seq,
      at: new Date().toISOString(),
      text,
      comp: comp || null,
      compLabel: clip(body.compLabel, 80) || null,
      rating,
      page: clip(body.page, 300),
      viewport: clip(body.viewport, 40),
      coords: (body.coords && typeof body.coords === 'object')
        ? { x: Number(body.coords.x) || 0, y: Number(body.coords.y) || 0 }
        : null,
      version: clip(body.version, 20),
    };
  }

  return {
    list() {
      return load().slice().reverse();   // 新的在前
    },
    add(body) {
      load();
      const item = normalize(body);
      if (!item) {
        return { ok: false, code: 'EMPTY', message: '請選一個評分，或寫下內容' };
      }
      items.push(item);
      if (items.length > DEMO_FEEDBACK_MAX) items = items.slice(-DEMO_FEEDBACK_MAX);
      const saved = persist();
      return { ok: true, item, saved, writeError: saved ? null : lastWriteError };
    },
    /** 批次：一次送出多個元件的評分，只寫一次檔 */
    addMany(list) {
      load();
      const out = [];
      (Array.isArray(list) ? list : []).forEach((b) => {
        const item = normalize(b || {});
        if (item) { items.push(item); out.push(item); }
      });
      if (!out.length) {
        return { ok: false, code: 'EMPTY', message: '沒有可送出的內容' };
      }
      if (items.length > DEMO_FEEDBACK_MAX) items = items.slice(-DEMO_FEEDBACK_MAX);
      const saved = persist();
      return { ok: true, items: out, saved, writeError: saved ? null : lastWriteError };
    },
    clear() {
      load();
      items = [];
      seq = 0;          // 清空後從 #1 重來，Demo 重新開始才不會看到 #7 這種沒頭沒尾的號
      const saved = persist();
      return { saved, writeError: saved ? null : lastWriteError };
    },
    /** 給 GET /api/demo-feedback 用：讓前端知道這台機器到底能不能落盤 */
    storageState() {
      return { persistent: lastWriteError === null, writeError: lastWriteError };
    },
  };
})();


module.exports = async function handleDemoRoutes(req, res, pathname, q, ctx) {
  const { sendJSON, sendError, readBody, isLocalRequest, allowDestructive } = ctx;

    if (pathname === '/api/demo-feedback') {
      if (req.method === 'GET') {
        return sendJSON(res, 200, {
          ok: true,
          items: demoFeedback.list(),
          /* 唯讀環境（Render 等）要讓前端知道它不能落盤，
             否則使用者會以為留言存下來了，重整就消失。 */
          storage: demoFeedback.storageState(),
        });
      }
      if (req.method === 'POST') {
        let body;
        try {
          body = JSON.parse((await readBody(req)) || '{}');
        } catch {
          return sendError(res, 400, 'BAD_JSON', '請求內容不是合法的 JSON');
        }
        // 批次模式：{ items: [...] }；單筆模式：{ text, comp, rating, ... }
        if (Array.isArray(body.items)) {
          /* 批次筆數上限：前端一次最多送出畫面上看得到的元件（十來個），
             給 500 已經寬鬆到不會誤傷，卻能擋住「一次灌十萬筆」。
             沒有這道閘門時，addMany 會把整個陣列跑完才檢查
             DEMO_FEEDBACK_MAX —— 記憶體與 CPU 都在檢查之前就吃掉了。 */
          if (body.items.length > DEMO_FEEDBACK_MAX) {
            return sendError(res, 400, 'TOO_MANY',
              `一次最多 ${DEMO_FEEDBACK_MAX} 筆（收到 ${body.items.length} 筆）`,
              '請分批送出');
          }
          const r = demoFeedback.addMany(body.items);
          if (!r.ok) return sendError(res, 400, r.code, r.message);
          return sendJSON(res, 200, {
            ok: true, added: r.items.length, count: demoFeedback.list().length,
            storage: demoFeedback.storageState(),
          });
        }
        const r = demoFeedback.add(body);
        if (!r.ok) return sendError(res, 400, r.code, r.message);
        return sendJSON(res, 200, {
          ok: true, item: r.item, count: demoFeedback.list().length,
          storage: demoFeedback.storageState(),
        });
      }
      if (req.method === 'DELETE') {
        /* 破壞性操作：清空是不可逆的（雖然 demo 資料不值錢，但端點
           本身會原樣上線）。只允許本機或帶有效管理 token。 */
        const gate = allowDestructive(req, q);
        if (!gate.ok) return sendError(res, 403, gate.code, gate.message, gate.hint);
        demoFeedback.clear();
        return sendJSON(res, 200, {
          ok: true, cleared: true, via: gate.via,
          storage: demoFeedback.storageState(),
        });
      }
      return sendError(res, 405, 'METHOD_NOT_ALLOWED', '只接受 GET / POST / DELETE');
    }

    // 資料來源連線診斷：部署環境若封鎖對外網路，可由此確認
    /*
     * ══════════════════════════════════════════════════════════
     *  GET /api/market-thermometer
     * ══════════════════════════════════════════════════════════
     *
     * 三個因子：SPY 相對 200MA、高收益債利差、VIX。
     * 逆風因子 >= 2 個時，單筆風險預算由 1% 降至 0.5%。
     *
     * ── 為什麼要在此層加記憶體快取 ──────────────────────
     *   這個端點會在「開頁」時被呼叫。Render 免費實例冷啟動時，
     *   若同時有三個使用者開頁，就是 3 × 3 = 9 個上游請求
     *   （SPY + FRED × 2），而 FRED 對短時間重複請求會限流。
     *   快取 10 分鐘：三個因子的資料頻率都是日線，
     *   10 分鐘不會讓結論失真，卻能把上游請求量壓到 1/9。
     */

  return false;
};
