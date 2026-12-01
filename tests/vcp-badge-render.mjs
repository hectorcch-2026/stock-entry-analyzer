#!/usr/bin/env node
'use strict';

/**
 * VCP 徽章的渲染驗證（Playwright）
 *
 * ── 為什麼需要這支 ────────────────────────────────────────
 *
 * 單元測試抓得到「class 名稱不一致」這種字串層面的錯，但抓不到
 * 「.vcpbadge 的 align-self 在 .st-sym 的 column flex 裡沒作用」
 * 這種版面錯。而這次改動的核心要求就是「一眼區分」——徽章若被
 * 拉滿整欄、或跟代碼黏成一行，需求等於沒達成。
 *
 * ── 做法：走真實渲染路徑，不偽造 DOM ────────────────────────
 *
 * 載入真實的 index.html + common.js + screen.js，只**攔截網路**：
 *   · /api/screen/meta  → 給一份空的 meta
 *   · /api/screen       → 給三列假資料（hit / near / miss）
 *
 * 這樣 renderResult() 會真的被執行，輸出的是使用者實際會看到的 DOM。
 * 不用改生產程式加測試鉤子，也不需要真的連上游行情。
 *
 * ── 為什麼不直接注入 HTML ──────────────────────────────────
 *
 * 自己組一段 HTML 貼進頁面，等於在測「我以為的渲染邏輯」，
 * 而不是測 screen.js 真正的輸出。表格結構或 class 一旦改了，
 * 這種測試照樣綠——它只是驗了自己寫的那段字串。
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const OUT = path.join(__dirname, 'out-vcp-badge.png');

let pass = 0;
let fail = 0;
const failures = [];

async function t(name, fn) {
  try {
    await fn();
    pass++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail++;
    failures.push({ name, msg: e.message });
    console.log(`  ✗ ${name}`);
    console.log(`      ${e.message}`);
  }
}

/* ---- 假資料：三種狀態各一列 ---- */
const ROWS = [
  {
    symbol: 'NVDA', name: 'NVIDIA Corp', market: 'us', currency: 'USD',
    price: 182.4, changePct: 5.31, distAtr: 6.2, score: 88, aiScore: 91,
    atrPct: 3.1, rrRatio: 2.4, avgVol: 210000000, rvol: 2.1,
    adtvUsd: 38000000000, ret63: 0.21, rsPct: 96,
    vcpState: 'hit', vcpHit: true, vcpNear: false, vcpScore: 88.6,
    vcpLabel: 'VCP 突破', vcpConditionsMet: 4,
    vcpBreakdown: [
      { key: 'gapPct', value: 0.041, threshold: 0.025, state: 'pass', score: 46, display: '4.10%' },
      { key: 'rvol', value: 2.9, threshold: 1.8, state: 'pass', score: 92, display: '2.90x' },
      { key: 'clv', value: 0.93, threshold: 0.8, state: 'pass', score: 65, display: '0.930' },
      { key: 'bbwPct', value: 0.04, threshold: 0.15, state: 'pass', score: 73, display: '4%' },
    ],
    _vcpExempt: 'distAtr',
  },
  {
    symbol: 'AMD', name: 'Advanced Micro Devices', market: 'us', currency: 'USD',
    price: 168.9, changePct: 1.42, distAtr: 0.8, score: 79, aiScore: 82,
    atrPct: 3.5, rrRatio: 1.9, avgVol: 55000000, rvol: 1.4,
    adtvUsd: 9300000000, ret63: 0.08, rsPct: 71,
    vcpState: 'near', vcpHit: false, vcpNear: true, vcpScore: 61.2,
    vcpLabel: 'VCP 接近', vcpConditionsMet: 3,
    vcpBreakdown: [
      { key: 'gapPct', value: 0.018, threshold: 0.025, state: 'fail', score: 0, display: '1.80%' },
      { key: 'rvol', value: 2.2, threshold: 1.8, state: 'pass', score: 33, display: '2.20x' },
      { key: 'clv', value: 0.88, threshold: 0.8, state: 'pass', score: 40, display: '0.880' },
      { key: 'bbwPct', value: 0.07, threshold: 0.15, state: 'pass', score: 53, display: '7%' },
    ],
  },
  {
    symbol: 'INTC', name: 'Intel Corp', market: 'us', currency: 'USD',
    price: 34.2, changePct: -0.8, distAtr: 2.1, score: 61, aiScore: 64,
    atrPct: 2.8, rrRatio: 1.2, avgVol: 62000000, rvol: 0.9,
    adtvUsd: 2100000000, ret63: -0.03, rsPct: 28,
    vcpState: 'miss', vcpHit: false, vcpNear: false, vcpScore: 12.5,
    vcpLabel: '', vcpConditionsMet: 1, vcpBreakdown: [],
  },
];

const SCREEN_RES = {
  ok: true,
  rows: ROWS,
  stats: {
    checked: 497, passed: 3, failed: 0, elapsedMs: 9470, returned: 3,
    universe: 500, truncated: false, excludeReasons: [],
  },
};

/**
 * 樁伺服器：靜態檔走真實 public/，/api/* 由這裡直接應答。
 *
 * 為什麼不用 Playwright 的 route 攔截：
 *   攔截需要猜對 pattern，而 fetch 帶 query string 時 pattern 一旦
 *   沒命中，請求會**落到真實網路**——測試於是以為「後端回 404」，
 *   實際上是攔截失敗。這類失敗的錯誤訊息完全不指向真正的原因，
 *   排查成本遠高於直接把 API 做進伺服器。
 *
 * 這樣做還有一個好處：renderResult() 拿到的是真實的 HTTP 回應，
 * 走的是完整的 SA.api → res.json() → 渲染路徑。
 */
function startServer() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const parsed = new URL(req.url, 'http://127.0.0.1');
      const url = parsed.pathname;

      const json = (status, body) => {
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(body));
      };

      /* ---- API 樁 ---- */
      if (url === '/api/screen/meta') return json(200, { ok: true, defaults: {}, markets: [], sectors: [] });
      if (url === '/api/screen') return json(200, SCREEN_RES);
      if (url.startsWith('/api/')) return json(200, { ok: true });
      if (url === '/api/health') return json(200, { ok: true, service: 'test' });

      /* ---- 靜態檔 ---- */
      const file = path.join(ROOT, 'public', url === '/' ? 'index.html' : url.replace(/^\//, ''));
      if (fs.existsSync(file) && fs.statSync(file).isFile()) {
        const ext = path.extname(file);
        const type = ext === '.css' ? 'text/css'
          : ext === '.js' ? 'text/javascript'
            : ext === '.html' ? 'text/html' : 'application/octet-stream';
        res.writeHead(200, { 'Content-Type': type + '; charset=utf-8' });
        res.end(fs.readFileSync(file));
        return;
      }
      res.writeHead(404); res.end('not found');
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

(async () => {
  const srv = await startServer();
  const port = srv.address().port;
  const base = `http://127.0.0.1:${port}`;

  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });

  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

  await page.goto(base + '/#/screen', { waitUntil: 'networkidle' });

  /*
   * 觸發一次真實篩選。
   *
   * 為什麼不能直接 dispatchEvent('submit')：screen.js 的 submit handler
   * 會先跑 validateForm()，而表單初始是空的（值要按「恢復預設」才填）。
   * 空表單會被判成「條件有誤」並在 renderResult 之前就返回——
   * 畫面完全沒有表格，測試看起來像「渲染壞了」，其實是根本沒送出。
   *
   * 所以順序是：先按恢復預設填值 → 勾上 VCP → 再 requestSubmit()。
   */
  await page.evaluate(() => {
    const r = document.getElementById('screenReset');
    if (r) r.click();
  });
  await page.waitForTimeout(200);
  await page.check('#fVcp').catch(() => {});

  await page.evaluate(() => {
    const f = document.getElementById('screenForm');
    if (!f) return;
    if (typeof f.requestSubmit === 'function') f.requestSubmit();
    else f.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });

  await page.waitForSelector('#screenBody .vcpbadge', { timeout: 10000 }).catch(() => {});

  console.log('\n=== A. 渲染存在性 ===\n');

  await t('A1 三列都渲染出來', async () => {
    const n = await page.$$eval('#screenBody tr.sc-row', (e) => e.length);
    if (n !== 3) throw new Error(`應渲染 3 列，實際 ${n}`);
  });

  await t('A2 徽章只出現在 hit / near 兩列（miss 不顯示）', async () => {
    const badges = await page.$$eval('#screenBody .vcpbadge', (e) => e.length);
    if (badges !== 2) throw new Error(`應出現 2 個徽章，實際 ${badges}`);
  });

  await t('A3 hit 徽章有分數、near 徽章沒有分數', async () => {
    const hitScore = await page.$eval('#screenBody .vcpbadge.is-hit .vcpbadge-score', (e) => e.textContent.trim());
    if (!hitScore || hitScore === '—') throw new Error(`hit 分數異常：${hitScore}`);
    const nearHas = await page.$eval('#screenBody .vcpbadge.is-near', (e) => !!e.querySelector('.vcpbadge-score'));
    if (nearHas) throw new Error('near 徽章不該有分數');
  });

  await t('A4 hit 那一列帶 is-vcp-hit（左側色條的掛鉤）', async () => {
    const n = await page.$$eval('#screenBody tr.is-vcp-hit', (e) => e.length);
    if (n !== 1) throw new Error(`應只有 1 列，實際 ${n}`);
  });

  console.log('\n=== B. 樣式真的生效 ===\n');

  await t('B1 hit 徽章有實際底色與邊框（class 與 CSS 對上了）', async () => {
    const s = await page.$eval('#screenBody .vcpbadge.is-hit', (e) => {
      const c = getComputedStyle(e);
      return { bg: c.backgroundColor, bw: c.borderTopWidth, display: c.display };
    });
    if (s.bg === 'rgba(0, 0, 0, 0)' || s.bg === 'transparent') {
      throw new Error(`hit 徽章沒有底色（${s.bg}）—— class 名稱與 CSS 很可能不一致`);
    }
    if (parseFloat(s.bw) <= 0) throw new Error('hit 徽章沒有邊框');
    /*
     * display 必須是 flex 家族（inline-flex 或 flex）。
     *
     * ⚠ 這裡**不可以**要求嚴格等於 inline-flex：
     * 徽章是 .st-sym（display:flex）的子項，而 CSS 規範規定
     * flex 容器的子項會被「塊級化」——inline-flex 在計算值上
     * 就是 flex。這不是樣式沒生效，是正確的行為。
     *
     * 反過來說，若計算值落到 block 或 inline，就是 flex 樣式真的沒套上。
     */
    if (s.display !== 'inline-flex' && s.display !== 'flex') {
      throw new Error(`display 應為 flex 家族，實際 ${s.display}`);
    }
  });

  await t('B2 hit 徽章是琥珀色系，不是紅也不是綠', async () => {
    /*
     * 紅漲綠跌在本專案已綁定「價格方向」。徽章若用紅或綠，
     * 會被讀成「這檔在漲／跌」——而它說的是型態。
     */
    const bg = await page.$eval('#screenBody .vcpbadge.is-hit', (e) => getComputedStyle(e).backgroundColor);
    const m = bg.match(/(\d+),\s*(\d+),\s*(\d+)/);
    if (!m) throw new Error(`無法解析底色：${bg}`);
    const [r, g, b] = [+m[1], +m[2], +m[3]];
    if (Math.abs(r - g) < 8 && Math.abs(g - b) < 8) throw new Error(`底色是灰階（${bg}），應為琥珀`);
    if (r > 200 && g < 90 && b < 90) throw new Error(`底色偏紅（${bg}），會被讀成上漲`);
    if (g > r && g > b) throw new Error(`底色偏綠（${bg}），會被讀成下跌`);
  });

  await t('B3 near 徽章是虛線框（明確次一級）', async () => {
    const st = await page.$eval('#screenBody .vcpbadge.is-near', (e) => getComputedStyle(e).borderTopStyle);
    if (st !== 'dashed') throw new Error(`near 邊框應為 dashed，實際 ${st}`);
  });

  await t('B4 命中列第一格有左側色條', async () => {
    const sh = await page.$eval('#screenBody tr.is-vcp-hit td:first-child', (e) => getComputedStyle(e).boxShadow);
    if (!sh || sh === 'none') throw new Error('命中列沒有左側色條');
  });

  console.log('\n=== C. 版面（一眼區分的前提）===\n');

  await t('C1 徽章靠左、不被拉滿整欄（align-self 生效）', async () => {
    const m = await page.$eval('#screenBody .vcpbadge.is-hit', (e) => {
      const cell = e.closest('td');
      return { badgeW: e.getBoundingClientRect().width, cellW: cell.getBoundingClientRect().width };
    });
    if (m.badgeW >= m.cellW * 0.9) {
      throw new Error(`徽章寬 ${m.badgeW.toFixed(1)} 接近整欄 ${m.cellW.toFixed(1)}，align-self 未生效`);
    }
  });

  await t('C2 徽章不與代碼重疊', async () => {
    const overlap = await page.$eval('#screenBody .vcpbadge.is-hit', (e) => {
      const b = e.getBoundingClientRect();
      const code = e.parentElement.querySelector('.st-code');
      if (!code) return null;
      const c = code.getBoundingClientRect();
      return !(b.bottom <= c.top + 0.5 || b.top >= c.bottom - 0.5
        || b.right <= c.left + 0.5 || b.left >= c.right - 0.5);
    });
    if (overlap === null) throw new Error('找不到 .st-code');
    if (overlap) throw new Error('徽章與代碼重疊');
  });

  await t('C3 分數與 VCP 字樣之間有分隔線（不被讀成 VCP88）', async () => {
    const bl = await page.$eval('#screenBody .vcpbadge.is-hit .vcpbadge-score', (e) => getComputedStyle(e).borderLeftWidth);
    if (parseFloat(bl) <= 0) throw new Error('沒有分隔線');
  });

  await t('C4 垂直堆疊順序為：代碼 → 徽章 → 名稱（不互相壓住）', async () => {
    /*
     * .st-sym 是 column flex，三者依序堆疊。若徽章被絕對定位或
     * 順序錯亂，會壓住代碼或公司名——這是幾何量測才抓得到的錯，
     * 字串層面的測試看不出來。
     */
    const m = await page.$eval('#screenBody .vcpbadge.is-hit', (e) => {
      const cell = e.parentElement;
      const code = cell.querySelector('.st-code');
      const name = cell.querySelector('.st-name');
      const g = (x) => x.getBoundingClientRect();
      return {
        codeBottom: g(code).bottom,
        badgeTop: g(e).top,
        badgeBottom: g(e).bottom,
        nameTop: name ? g(name).top : null,
      };
    });
    if (m.badgeTop < m.codeBottom - 1) {
      throw new Error(`徽章頂 ${m.badgeTop.toFixed(1)} 高於代碼底 ${m.codeBottom.toFixed(1)}，兩者重疊`);
    }
    if (m.nameTop != null && m.nameTop < m.badgeBottom - 1) {
      throw new Error(`公司名頂 ${m.nameTop.toFixed(1)} 高於徽章底 ${m.badgeBottom.toFixed(1)}，兩者重疊`);
    }
  });

  await t('C5 徽章高度合理（未被拉成整列高）', async () => {
    const m = await page.$eval('#screenBody .vcpbadge.is-hit', (e) => {
      const badge = e.getBoundingClientRect();
      const row = e.closest('tr').getBoundingClientRect();
      return { bh: badge.height, rh: row.height };
    });
    if (m.bh > m.rh * 0.5) {
      throw new Error(`徽章高 ${m.bh.toFixed(1)} 佔列高 ${m.rh.toFixed(1)} 的一半以上，可能被拉伸`);
    }
  });

  console.log('\n=== D. 懸停說明 ===\n');

  await t('D1 懸停說明含四條明細與分數口徑澄清', async () => {
    const title = await page.$eval('#screenBody .vcpbadge.is-hit', (e) => e.getAttribute('title') || '');
    if (!title) throw new Error('沒有 title');
    for (const k of ['跳空', '相對量', '收盤位置', '布林']) {
      if (!title.includes(k)) throw new Error(`缺「${k}」`);
    }
    if (!title.includes('不是預測報酬')) throw new Error('未澄清分數口徑');
  });

  await t('D2 豁免列有交代（不讓人以為它通過了所有條件）', async () => {
    const title = await page.$eval('#screenBody .vcpbadge.is-hit', (e) => e.getAttribute('title') || '');
    if (!title.includes('距買區') && !title.includes('未套用')) {
      throw new Error('豁免列沒有說明它沒套用距買區上限');
    }
  });

  await t('D3 懸停說明不含買進 / 進場等字樣', async () => {
    const title = await page.$eval('#screenBody .vcpbadge.is-hit', (e) => e.getAttribute('title') || '');
    for (const bad of ['買進', '建議買', '可買']) {
      if (title.includes(bad)) throw new Error(`出現「${bad}」`);
    }
  });

  console.log('\n=== E. 表單開關 ===\n');

  await t('E1 開關存在且可勾選', async () => {
    const n = await page.$$eval('#fVcp', (e) => e.length);
    if (n !== 1) throw new Error('找不到 #fVcp');
    await page.check('#fVcp');
    const on = await page.$eval('#fVcp', (e) => e.checked);
    if (!on) throw new Error('無法勾選');
  });

  await t('E2 開關區的示意徽章有樣式', async () => {
    const bg = await page.$eval('.sf-vcp-note .vcpbadge.is-inline', (e) => getComputedStyle(e).backgroundColor);
    if (bg === 'rgba(0, 0, 0, 0)') throw new Error('示意徽章沒有底色');
  });

  await t('E3 警示文字用 warn 色且加重', async () => {
    const s = await page.$eval('.sf-vcp-warn', (e) => {
      const c = getComputedStyle(e);
      return { color: c.color, fw: c.fontWeight };
    });
    if (!s.color) throw new Error('沒有顏色');
    if (+s.fw < 600) throw new Error('應該加重');
  });

  console.log('\n=== F. 無 JS 錯誤 ===\n');

  await t('F1 頁面沒有 JS 錯誤', async () => {
    // 忽略與本測試無關的資源 404
    const real = errors.filter((e) => !/Failed to load resource/i.test(e));
    if (real.length) throw new Error('JS 錯誤：\n      ' + real.join('\n      '));
  });

  await page.screenshot({ path: OUT, fullPage: true });
  console.log(`\n  截圖：${path.relative(ROOT, OUT)}`);

  await browser.close();
  srv.close();

  console.log(`\n=== 結果：${pass} 通過 / ${fail} 失敗 ===\n`);
  if (fail) {
    for (const f of failures) console.log(`  ✗ ${f.name}\n      ${f.msg}`);
    process.exit(1);
  }
})();
