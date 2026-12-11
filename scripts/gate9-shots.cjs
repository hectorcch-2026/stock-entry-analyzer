/* Gate 9：P0 三項功能的視覺證據截圖。
   1440 / 1180 / 820 / 390 四個視窗，各拍：
     · 主圖（含副圖 + 畫線 + 讀數列）
     · 手機/平板再加拍「畫線工具展開」
   輸出到 _bridge/gate9/。
   ⚠ 這個檔案只是取證工具，不進 SHELL_ASSETS、不影響站台。 */
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const SYMBOL = process.env.SYMBOL || 'AAPL';
const BASE = process.env.BASE || 'http://127.0.0.1:5177';
/* 輸出目錄可用 OUT_DIR 覆寫。
   為什麼要有這個開關：Gate 6 要求工作樹乾淨，而截圖是**取證產物**、
   不該進版控。預設仍寫在 repo 內的 `_bridge/gate9`（方便就地檢視），
   但正式跑 G9 時用 OUT_DIR 指到 repo 外，跑完 `git status` 才不會多一筆
   untracked —— 否則「跑完閘門」這個動作本身就會把閘門弄髒。 */
const OUT = process.env.OUT_DIR
  ? path.resolve(process.env.OUT_DIR)
  : path.join(process.cwd(), '_bridge', 'gate9');

const VIEWS = [
  { w: 1440, h: 900, name: '1440' },
  { w: 1180, h: 820, name: '1180' },
  { w: 820, h: 1180, name: '820' },
  { w: 390, h: 844, name: '390' },
];

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const br = await chromium.launch();

  for (const v of VIEWS) {
    const ctx = await br.newContext({ viewport: { width: v.w, height: v.h }, serviceWorkers: 'block' });
    const p = await ctx.newPage();
    const errs = [];
    p.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });
    p.on('pageerror', (e) => errs.push('pageerror: ' + e.message));

    await p.goto(BASE + '/#/detail/' + SYMBOL, { waitUntil: 'domcontentloaded', timeout: 90000 });
    await p.waitForSelector('#tab-tech', { timeout: 60000 });
    await p.click('#tab-tech');
    await p.waitForFunction(() => {
      const c = document.getElementById('priceChart');
      return c && c.__geom && c.__geom.n > 0;
    }, { timeout: 90000 });
    await p.waitForTimeout(1400);

    // 畫一條水平線（用 API 直接寫入，避免各視窗手勢差異）
    await p.evaluate(() => {
      const api = window.ChartDraw;
      const g = document.getElementById('priceChart').__geom;
      if (!api || !g) return;
      const bars = g.full || g.series || [];
      const b = bars[Math.floor(bars.length * 0.6)];
      const item = api.normalizeItem({
        id: 'gate9_' + Math.random().toString(36).slice(2, 8),
        tool: 'hline',
        points: [{ time: api.barTime(b), price: (g.lo + g.hi) / 2 }],
        color: '#dc2626',
      });
      if (item) {
        const key = api.DRAW_KEY_PREFIX + 'AAPL';
        try { localStorage.setItem(key, JSON.stringify([item])); } catch (e) {}
      }
    });
    await p.reload({ waitUntil: 'domcontentloaded' });
    await p.waitForSelector('#tab-tech', { timeout: 60000 });
    await p.click('#tab-tech');
    await p.waitForFunction(() => {
      const c = document.getElementById('priceChart');
      return c && c.__geom && c.__geom.n > 0;
    }, { timeout: 90000 });
    await p.waitForTimeout(1400);

    // 開一層副圖（MACD）
    const isMobile = v.w <= 820;
    /* 注意：這裡**不要**順手點開 #drawToggle。
       副圖按鈕（.sub-group）在手機上與畫線鈕是同一列的兄弟節點，
       它自己在收合狀態就點得到；先前為了「保險」先點開工具列，
       結果第一張截圖已經是全展開狀態，第二張「展開證據照」於是
       與第一張逐位元組相同 —— 證明不了任何事。
       讓 chart 那張保持**收合**（使用者預設看到的樣子），
       drawtools 那張才是展開，兩張才有鑑別力。 */
    const subBtn = await p.$('[data-sub-add="MACD"]');
    if (subBtn) { await subBtn.click(); await p.waitForTimeout(900); }

    // 捲到圖表
    await p.evaluate(() => {
      const w = document.querySelector('.chart-wrap') || document.getElementById('priceChart');
      if (w) w.scrollIntoView({ block: 'center' });
    });
    await p.waitForTimeout(600);

    const f1 = path.join(OUT, 'p0-' + v.name + '-chart.png');
    await p.screenshot({ path: f1 });
    console.log('  ✓ ' + path.relative(process.cwd(), f1));

    // 手機/平板：展開畫線工具再拍一張
    if (isMobile) {
      /* 這裡原本有個「證據假通過」：
         先前寫的是「若 #drawTools 是 none 就點開」——但此時工具列可能已被
         上方的 #drawToggle 點開（副圖按鈕那一行），於是這一段整個跳過，
         第二張截圖跟第一張**位元組完全相同**（實測 104523 bytes 兩張一致）。
         一張「展開狀態」的證據照，內容其實是收合狀態，比沒有截圖更糟。
         改成無條件先確認狀態、必要時才點，並在拍完後把實際 display 印出來，
         讓「這張照片證明什麼」可被稽核。 */
      let dg = await p.evaluate(() => {
        const el = document.getElementById('drawTools');
        return el ? getComputedStyle(el).display : null;
      });
      if (dg === 'none' || dg === null) {
        const tg = await p.$('#drawToggle');
        if (tg) { await tg.click(); await p.waitForTimeout(450); }
        dg = await p.evaluate(() => {
          const el = document.getElementById('drawTools');
          return el ? getComputedStyle(el).display : null;
        });
      }
      await p.waitForTimeout(300);
      const f2 = path.join(OUT, 'p0-' + v.name + '-drawtools.png');
      await p.screenshot({ path: f2 });
      const expanded = await p.evaluate(() => document.documentElement.getAttribute('data-draw-open'));
      console.log('  ✓ ' + path.relative(process.cwd(), f2)
        + '  （#drawTools display=' + dg + '，data-draw-open=' + expanded + '）');
    }

    // 量測摘要
    const m = await p.evaluate(() => {
      const R = (s) => { const e = document.querySelector(s); return e ? Math.round(e.getBoundingClientRect().width) : null; };
      const H = (s) => { const e = document.querySelector(s); return e ? Math.round(e.getBoundingClientRect().height) : null; };
      const row = document.querySelector('.ohlcv-row');
      return {
        head: R('.chart-head'), cv: R('#priceChart'), cvH: H('#priceChart'),
        tools: R('.chart-tools'), zb: R('#zoomBar'),
        ohlcvH: row ? Math.round(row.getBoundingClientRect().height) : null,
        subs: document.querySelectorAll('.sub-stack > .sub-layer').length,
        docOvf: document.documentElement.scrollWidth - window.innerWidth,
      };
    });
    console.log('    ' + v.name + 'px  頭=' + m.head + ' 圖=' + m.cv + '×' + m.cvH +
      ' tools=' + m.tools + ' zb=' + m.zb + ' 讀數列=' + m.ohlcvH + ' 副圖=' + m.subs +
      ' 頁面溢出=' + m.docOvf);
    if (errs.length) console.log('    !! console: ' + errs.slice(0, 3).join(' | '));

    await ctx.close();
  }
  await br.close();
  console.log('\n截圖完成 → ' + OUT);
})();
