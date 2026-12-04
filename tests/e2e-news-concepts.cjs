/* ============================================================
 * 新聞「相關個股與概念」端對端驗證
 * ============================================================
 *
 * ── 這支在防什麼 ────────────────────────────────────────────
 *
 * 單元測試（tests/news-concepts-unit.cjs）證明「概念算得對」。
 * 但功能能不能被看見，卡的是另一組接線，而那一組**全部不會報錯**：
 *
 *   · server.js 忘了把 concepts 掛進 report
 *     → 前端拿不到資料，區塊整段不顯示，console 乾淨。
 *   · news-viewpoints 的 reportToText 沒改
 *     → 畫面上有概念，但按「複製全文」貼出來是舊的五段。
 *   · public/news-ai.js 的 renderReport 沒呼叫 conceptsHtml
 *     → 後端有回，前端不畫。
 *   · renderReport 的隱藏條件仍只認 viewpoints/sources
 *     → 純產業新聞（LLM 找不到觀點）時，整塊被 hidden 吃掉，
 *       明明算好了卻看不到——這是最難察覺的一種。
 *   · styles.css 沒加 .na-* 樣式
 *     → 有內容但沒有層級，成一坨裸清單。
 *   · sw.js 沒升版
 *     → 使用者拿到舊 news-ai.js，新資料一片空白。
 *
 * 執行：node tests/e2e-news-concepts.cjs
 * 前置：伺服器已在 PORT（預設 5199）執行
 */

'use strict';

const { chromium } = require('playwright');

const PORT = process.env.PORT || 5199;
const BASE = 'http://127.0.0.1:' + PORT;

let pass = 0;
let fail = 0;
const failures = [];

function ok(cond, name, detail) {
  if (cond) { pass += 1; return true; }
  fail += 1;
  failures.push({ name, detail });
  console.log(`  ✗ ${name}${detail !== undefined ? ' — ' + detail : ''}`);
  return false;
}

function section(t) { console.log(`\n[${t}]`); }

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });

  const jsErrors = [];
  page.on('pageerror', (e) => jsErrors.push('pageerror: ' + e.message));
  page.on('console', (m) => {
    if (m.type() === 'error') jsErrors.push('console.error: ' + m.text());
  });

  /* ============================================================
     [1] API 層：report.concepts 的形狀
     ============================================================ */
  section('1 API 回傳結構');

  /* 直接用 node 的 fetch 打端點（比在瀏覽器內打更直接，且能驗完整 JSON） */
  let api = null;
  let apiErr = null;
  try {
    const res = await fetch(`${BASE}/api/stock-news-ai?symbol=IONQ&days=7&limit=10&mode=rule`,
      { signal: AbortSignal.timeout(180000) });
    ok(res.status === 200, '端點回應 200', res.status);
    api = await res.json();
  } catch (e) {
    apiErr = e;
  }
  ok(!apiErr, '端點可連線', apiErr && apiErr.message);

  if (api) {
    /* 既有五段不能被這次改動弄丟 */
    ok(!!api.report, 'report 存在');
    ok(!!api.report.summary && !!api.report.summary.line, '一、新聞摘要仍在');
    ok(!!api.report.keywords && Array.isArray(api.report.keywords.items), '二、關鍵字仍在');
    ok(!!api.report.viewpoints, '三、相關觀點仍在');
    ok(Array.isArray(api.report.sources), '四、資料來源仍在');
    ok(Array.isArray(api.report.caveats), '限制說明仍在');
    ok(typeof api.report.text === 'string' && api.report.text.length > 50, 'report.text 純文字存在');

    const c = api.report.concepts;
    ok(!!c, 'report.concepts 存在');
    if (c) {
      ok(typeof c.available === 'boolean', 'concepts.available 是布林');
      ok(Array.isArray(c.concepts), 'concepts.concepts 是陣列');
      ok(Array.isArray(c.hot), 'concepts.hot 是陣列');
      ok(Array.isArray(c.keywordStocks), 'concepts.keywordStocks 是陣列');
      ok(!!c.stats && typeof c.stats.conceptCount === 'number', 'concepts.stats 有 conceptCount');

      /* IONQ 的新聞在這段期間是量子題材，應該命中概念 */
      ok(c.concepts.length >= 1, 'IONQ 新聞命中至少 1 個概念', c.concepts.length);

      const q = c.concepts.find((x) => x.conceptId === 'quantum');
      ok(!!q, '命中的概念裡有 quantum');

      if (q) {
        ok(Array.isArray(q.stocks) && q.stocks.length > 0, '量子概念有成員股票', q.stocks.length);
        ok(!!q.stats && typeof q.stats.medianPct === 'number', '有中位數漲幅', q.stats.medianPct);
        ok(typeof q.isHot === 'boolean', '有 isHot 判定');
        ok(typeof q.verdict === 'string' && q.verdict.length > 8, '有判定說明', q.verdict);
        ok(!!q.thesis && q.thesis.length > 10, '有概念論點 thesis');

        /* 每檔成員必須有：代碼、名稱、角色、漲跌、關聯敘述 */
        const every = q.stocks.every((s) =>
          s.symbol && s.name && s.role && typeof s.link === 'object' && typeof s.link.text === 'string');
        ok(every, '每檔成員都有 symbol/name/role/link.text');

        /* 關聯敘述不能是空字串 */
        const allText = q.stocks.every((s) => s.link.text.length > 6);
        ok(allText, '每檔的關聯敘述都有實際內容');

        /* 標籤只能是預期的幾種 */
        const allowed = new Set(['領漲', '強於族群', '跟漲', '漲勢落後', '逆勢下跌', '個股行情', '同步走弱', '無報價']);
        const badTag = q.stocks.find((s) => !allowed.has(s.link.tag));
        ok(!badTag, '所有標籤都在預期集合內', badTag && badTag.link.tag);

        /* 下跌的成員不能出現「漲」開頭的敘述 */
        const downStocks = q.stocks.filter((s) => s.changePct !== null && s.changePct < 0);
        const badDown = downStocks.find((s) => s.link.text.startsWith('漲'));
        ok(!badDown, '下跌成員的敘述不以「漲」開頭', badDown && badDown.symbol);

        /* 領漲最多一個 */
        const leaders = q.stocks.filter((s) => s.link.kind === 'leader');
        ok(leaders.length <= 1, '領漲成員不超過 1 個', leaders.length);

        /* stats 內部一致性 */
        const st = q.stats;
        ok(st.quotedCount + st.missingCount === st.memberCount,
          '報價數 + 缺報價數 = 成員總數',
          `${st.quotedCount}+${st.missingCount} vs ${st.memberCount}`);
        ok(st.upCount + st.downCount <= st.quotedCount,
          '漲數 + 跌數 不超過有效報價數');
      }

      /* keywordStocks：需求一的直接產物
         ------------------------------------------------------------
         注意：清單現在是「完整覆蓋」——每個關鍵字都有一筆，
         沒有對應個股的也保留（mapped:false + reason）。
         所以不能假設第一筆就有 symbols，要挑出已映射的來驗結構。
         舊版斷言寫死 `keywordStocks[0].symbols.length > 0`，
         在完整覆蓋版上必然失敗——那不是程式錯，是斷言過時。 */
      if (c.keywordStocks.length) {
        const hit0 = c.keywordStocks.find((k) => (k.symbols || []).length > 0);
        ok(!!hit0, '至少一個關鍵字映射到股票', c.keywordStocks.length + ' 筆中 0 筆命中');
        if (hit0) {
          ok(!!hit0.label, '關鍵字映射有 label', hit0.label);
          ok(Array.isArray(hit0.symbols) && hit0.symbols.length > 0, '命中項有 symbols');
          ok(hit0.symbols.every((s) => s.symbol && s.via), '每個 symbol 有代碼與 via');
          ok(hit0.symbols.every((s) => ['direct', 'concept'].includes(s.via)),
            'via 只可能是 direct 或 concept');
        }

        /* 完整覆蓋：每一筆都要有 mapped 旗標；未映射的要帶 reason */
        ok(c.keywordStocks.every((k) => typeof k.mapped === 'boolean'),
          '每一筆關鍵字都有 mapped 旗標');
        const miss = c.keywordStocks.filter((k) => !k.mapped);
        ok(miss.every((k) => !!k.reason), '未映射的關鍵字都有 reason');
        ok(miss.every((k) => !(k.symbols || []).length),
          '未映射的關鍵字 symbols 為空');

        /* 覆蓋率統計要與實際筆數一致 */
        const cov = c.keywordCoverage;
        ok(!!cov, '有 keywordCoverage 統計');
        if (cov) {
          ok(cov.total === c.keywordStocks.length,
            'coverage.total = 關鍵字筆數', cov.total + ' vs ' + c.keywordStocks.length);
          ok(cov.mapped === c.keywordStocks.filter((k) => k.mapped).length,
            'coverage.mapped 與實際命中數一致');
        }
      }
    }

    /* report.text 要含新段（否則「複製全文」是舊版） */
    if (c && c.concepts.length) {
      ok(api.report.text.includes('相關個股與概念'), '複製全文含「相關個股與概念」段');
      ok(api.report.text.includes('關鍵字對應股票'), '複製全文含「關鍵字對應股票」段');
      /* 概念名要有出現 */
      const firstLabel = c.concepts[0].label;
      ok(api.report.text.includes(firstLabel), '複製全文含概念名稱', firstLabel);
    }
  }

  /* ============================================================
     [2] 前端：真實渲染
     ============================================================ */
  section('2 前端渲染');

  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });

  /* 走真實 UI：填代碼 → 送出 → 切到技術/新聞分頁 */
  const rendered = await page.evaluate(async () => {
    const inp = document.querySelector('#symbolInput');
    const form = inp && inp.closest('form');
    if (!inp || !form) return { err: '找不到搜尋框' };
    inp.value = 'IONQ';
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    return { ok: true };
  });
  ok(rendered.ok, '可從搜尋框載入 IONQ', rendered.err);

  /* 等標的載入 */
  await page.waitForTimeout(6000);

  /* 直接呼叫模組載入新聞（避免依賴分頁點擊的時序） */
  const loadRes = await page.evaluate(async () => {
    if (!window.NewsAi || !window.NewsAi.loadNewsAi) return { err: 'NewsAi 未載入' };
    window.NewsAi.loadNewsAi('IONQ', { mode: 'rule' });
    return { ok: true };
  });
  ok(loadRes.ok, '可觸發新聞解讀載入', loadRes.err);

  /* 等概念區塊出現（最多 180 秒，與端點同級） */
  let appeared = false;
  for (let i = 0; i < 90; i++) {
    appeared = await page.evaluate(() => {
      const s = document.querySelector('.news-ai-rep-sec .na-concept, .na-concept');
      return !!s;
    });
    if (appeared) break;
    await page.waitForTimeout(2000);
  }
  ok(appeared, '概念區塊已渲染到畫面');

  if (appeared) {
    const dom = await page.evaluate(() => {
      const box = document.querySelector('#newsAiReport');
      const secs = [...document.querySelectorAll('#newsAiReport .news-ai-rep-sec')].map((s) => {
        const h = s.querySelector('.news-ai-rep-h');
        return {
          num: h ? (h.querySelector('.news-ai-rep-num') || {}).textContent : null,
          title: h ? h.textContent.replace(/^[一二三四五六七八九]/, '').trim() : null,
        };
      });
      const cards = [...document.querySelectorAll('.na-concept')].map((c) => ({
        name: (c.querySelector('.na-concept-name') || {}).textContent || '',
        hot: c.classList.contains('na-concept-hot'),
        badge: !!(c.querySelector('.na-badge-hot')),
        stocks: c.querySelectorAll('.na-stock').length,
        hasVerdict: !!c.querySelector('.na-verdict'),
        hasThesis: !!c.querySelector('.na-concept-thesis'),
      }));
      const ticks = document.querySelectorAll('.na-tick').length;
      const directTicks = document.querySelectorAll('.na-tick-direct').length;
      const kwmap = document.querySelectorAll('.na-kwmap li').length;
      return {
        sectionCount: secs.length,
        sections: secs,
        cards,
        ticks,
        directTicks,
        kwmap,
        blockHidden: (document.querySelector('#newsAiReportBlock') || {}).hidden,
      };
    });

    ok(dom.sectionCount >= 4, '匯報至少有 4 段', dom.sectionCount);
    ok(dom.cards.length >= 1, '概念卡片至少 1 張', dom.cards.length);
    ok(dom.blockHidden === false, '匯報區塊沒有被隱藏');

    /* 關鍵：段號不能重複，也不能有 undefined/NaN */
    const nums = dom.sections.map((s) => s.num).filter(Boolean);
    const uniqueNums = new Set(nums);
    ok(uniqueNums.size === nums.length, '段落編號不重複（沒有兩個「五」）', nums.join(','));
    ok(!nums.some((n) => n === 'undefined' || n === 'NaN'), '段落編號沒有 undefined/NaN', nums.join(','));
    ok(nums.includes('五'), '有第五段（相關個股與概念）', nums.join(','));

    /* 概念卡片有內容 */
    const c0 = dom.cards[0];
    ok(c0.name.length > 0, '第一張卡片有概念名', c0.name);
    ok(c0.stocks > 0, '第一張卡片有成員股票', c0.stocks);
    ok(c0.hasVerdict, '第一張卡片有判定說明');
    ok(c0.hasThesis, '第一張卡片有概念論點');

    /* 關鍵字 → 代碼 的呈現 */
    ok(dom.kwmap > 0, '關鍵字對應股票清單已渲染', dom.kwmap);
    ok(dom.ticks > 0, '有股票代碼徽章', dom.ticks);

    /* 樣式真的有套上（否則是一坨裸清單） */
    const styled = await page.evaluate(() => {
      const card = document.querySelector('.na-concept');
      const tick = document.querySelector('.na-tick');
      const cs = card ? getComputedStyle(card) : null;
      const ts = tick ? getComputedStyle(tick) : null;
      return {
        cardBorder: cs ? cs.borderLeftWidth : null,
        cardPad: cs ? cs.paddingLeft : null,
        tickRadius: ts ? ts.borderTopLeftRadius : null,
        tickBg: ts ? ts.backgroundColor : null,
      };
    });
    ok(styled.cardBorder && styled.cardBorder !== '0px', '概念卡片有邊框樣式', styled.cardBorder);
    ok(styled.tickRadius && styled.tickRadius !== '0px', '代碼徽章有圓角樣式', styled.tickRadius);

    /* 漲跌顏色：中文市場慣例 紅漲綠跌 */
    const colors = await page.evaluate(() => {
      const ups = [...document.querySelectorAll('.na-stock-pct.up')];
      const downs = [...document.querySelectorAll('.na-stock-pct.down')];
      const get = (el) => getComputedStyle(el).color;
      return {
        up: ups.length ? get(ups[0]) : null,
        down: downs.length ? get(downs[0]) : null,
        upCount: ups.length,
        downCount: downs.length,
      };
    });
    if (colors.up) {
      /* --up: #d92b2b → rgb(217, 43, 43) */
      ok(colors.up === 'rgb(217, 43, 43)', '上漲用紅色（--up）', colors.up);
    }
    if (colors.down) {
      /* --down: #0f9d58 → rgb(15, 157, 88) */
      ok(colors.down === 'rgb(15, 157, 88)', '下跌用綠色（--down）', colors.down);
    }
    ok(colors.upCount > 0 || colors.downCount > 0, '至少有一種漲跌顏色被套用',
      `up=${colors.upCount} down=${colors.downCount}`);
  }

  /* ============================================================
     [3] 既有五段沒有被破壞
     ============================================================ */
  section('3 既有段落不迴歸');

  if (appeared) {
    const existing = await page.evaluate(() => {
      const t = (sel) => {
        const el = document.querySelector(sel);
        return el ? el.textContent.trim().length : 0;
      };
      return {
        summary: t('#newsAiReport .news-ai-rep-p'),
        kwCount: document.querySelectorAll('#newsAiReport .news-ai-rep-kws li').length,
        srcCount: document.querySelectorAll('#newsAiReport .news-ai-rep-src li').length,
        copyBtn: !!document.querySelector('#newsAiCopyReport'),
        copyTextLen: (document.querySelector('#newsAiCopyReport') || {})
          .getAttribute ? (document.querySelector('#newsAiCopyReport').getAttribute('data-report-text') || '').length : 0,
      };
    });
    ok(existing.summary > 10, '新聞摘要仍有內容', existing.summary);
    ok(existing.copyBtn, '複製全文按鈕仍在');
    ok(existing.copyTextLen > 100, '複製全文的文字仍完整', existing.copyTextLen);
  }

  /* ============================================================
     [4] Service Worker 版本與快取
     ============================================================ */
  section('4 Service Worker');

  const sw = await page.evaluate(async () => {
    const r = await fetch('/sw.js');
    const t = await r.text();
    const m = t.match(/const VERSION = '([^']+)'/);
    return {
      status: r.status,
      version: m ? m[1] : null,
      hasNewsAi: t.includes("'/news-ai.js'"),
      hasStyles: t.includes("'/styles.css'"),
    };
  });
  ok(sw.status === 200, 'sw.js 可取得', sw.status);
  ok(!!sw.version, 'sw.js 有版本號', sw.version);
  /* 斷言寫成「不低於 v1.0.53」，而不是「不等於 v1.0.52」。
     後者雖然現在也會過，但語意是「只要不是那個特定版本就行」，
     改天有人降版到 .51 也會通過——那時這個功能其實已經壞了。
     v1.0.53 是概念段的引入版，是這裡真正該守住的下限。
     同理，後續升到 .54（關鍵字完整覆蓋）依然滿足這個條件。 */
  const verNum = (v) => {
    const mm = String(v || '').match(/v(\d+)\.(\d+)\.(\d+)/);
    return mm ? [Number(mm[1]), Number(mm[2]), Number(mm[3])] : null;
  };
  const atLeast = (a, b) => {
    const x = verNum(a), y = verNum(b);
    if (!x || !y) return false;
    for (let i = 0; i < 3; i++) {
      if (x[i] > y[i]) return true;
      if (x[i] < y[i]) return false;
    }
    return true;
  };
  ok(atLeast(sw.version, 'v1.0.53'),
    'sw.js 版本不低於 v1.0.53（概念段引入版）', String(sw.version));
  ok(sw.hasNewsAi, 'SHELL_ASSETS 含 news-ai.js');
  ok(sw.hasStyles, 'SHELL_ASSETS 含 styles.css');

  /* ============================================================
     [5] 前端資源完整性
     ============================================================ */
  section('5 前端資源');

  const assets = await page.evaluate(async () => {
    const check = async (u) => {
      const r = await fetch(u);
      const t = r.ok ? await r.text() : '';
      return { url: u, status: r.status, len: t.length, hasNa: t.includes('na-concept') };
    };
    return {
      js: await check('/news-ai.js'),
      css: await check('/styles.css'),
    };
  });
  ok(assets.js.status === 200, 'news-ai.js 可取得', assets.js.status);
  ok(assets.js.len > 10000, 'news-ai.js 內容完整', assets.js.len);
  ok(assets.js.hasNa, 'news-ai.js 含概念渲染程式碼');
  ok(assets.css.status === 200, 'styles.css 可取得', assets.css.status);
  ok(assets.css.hasNa, 'styles.css 含 .na-concept 樣式');

  /* ============================================================
     [6] 無 JS 錯誤
     ============================================================ */
  section('6 無 JS 錯誤');
  ok(jsErrors.length === 0, '無 console / page 錯誤', jsErrors.slice(0, 3).join(' | '));

  await browser.close();

  console.log('\n' + '─'.repeat(58));
  console.log(`新聞概念關聯驗證：${pass} 通過 / ${fail} 失敗`);
  if (fail) {
    console.log('\n失敗項目：');
    for (const f of failures) console.log(`  · ${f.name}${f.detail ? ' — ' + f.detail : ''}`);
    process.exitCode = 1;
  }
})().catch((e) => {
  console.error('測試執行失敗：', e);
  process.exitCode = 1;
});
