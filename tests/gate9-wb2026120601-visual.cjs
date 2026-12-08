#!/usr/bin/env node
'use strict';

/**
 * Gate 9（WB-20261206-01）— 390×844 實機視覺量測
 * =================================================
 * 執行：`node tests/gate9-wb2026120601-visual.cjs`
 * 產出：`C:\Users\user\WorkBuddy\_bridge\WB-20261206-01-evidence\gate9.json`
 *
 * 只量「這一單改動的四件事」，不重跑既有 e2e：
 *
 *   D1 上欄脈動  → `#pulseMeta` 含「行情 · 資料至 M/D」
 *   D2 新聞卡    → `.hn-time` 前綴「新聞 · 」，ISO 留在 title
 *   D3 敘事標頭  → `.hn-narr-time` 為「AI/規則 · 生成於 HH:MM」或「生成時間未提供」
 *   C  市場分頁  → `#homeMarketBody .hm-conf-px` 不再全部是「—」
 *   A  兩段式    → `#/rrg` 先出規則層（徽章帶「生成中」），背景升級後換字
 *
 * 每項都連「實際抓到的字串」一起寫進 JSON，可人工複核，
 * 而不是只印一個 PASS。
 */

const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const BASE = process.env.BASE || 'http://127.0.0.1:5177';
const VIEW = { width: 390, height: 844 };
const OUT_DIR = 'C:\\Users\\user\\WorkBuddy\\_bridge\\WB-20261206-01-evidence';

const ev = {
  order: 'WB-20261206-01',
  base: BASE,
  viewport: VIEW,
  ranAt: new Date().toISOString(),
  checks: {},
};

function rec(key, val) {
  ev.checks[key] = val;
  console.log(`  ${val.ok ? 'PASS' : 'FAIL'}  ${key}`);
  if (val.text != null) console.log(`        抓到：${String(val.text).slice(0, 200)}`);
  if (!val.ok && val.note) console.log(`        原因：${val.note}`);
}

/* 用 textContent 而不是 innerText：`#pulseMeta` 在資料到之前是 hidden，
   innerText 對 display:none 會回空字串，會把「有內容」誤判成「沒內容」。 */
const txt = (sel) => `(() => { const e = document.querySelector('${sel}'); return e ? e.textContent.replace(/\\s+/g,' ').trim() : null; })()`;

(async () => {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: VIEW, deviceScaleFactor: 2 });
  const page = await ctx.newPage();

  const consoleErrors = [];
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', (e) => consoleErrors.push('pageerror: ' + e.message));

  /* ---------------- 首頁：三種時間語意 + 現價 ---------------- */
  await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
  /* 首頁是 SWR：先給快取、再背景更新。留時間讓新聞與共振都落定。 */
  await page.waitForTimeout(10000);

  const pulseText = await page.evaluate(txt('#pulseMeta'));
  /* D20261208-01 之後，這裡的文案多了範圍詞：
     現貨口徑可用時是「行情 · 現貨至 12/7（期指 12/8）」，
     兩條備援都拿不到現貨日期時才退回舊的「行情 · 資料至 12/8」。
     兩種都算通過，但**日期本身必須在**（這條原本就是在防「畫面沒有資料日」）。 */
  const pulseOk = !!pulseText && /行情 · (現貨至|資料至) \d{1,2}\/\d{1,2}/.test(pulseText);
  rec('D1 行情 · 現貨至／資料至 M/D', {
    ok: pulseOk,
    text: pulseText,
    note: pulseOk ? '格式符合（含範圍詞）' : (pulseText ? '格式不符（可能缺資料日或範圍詞）' : '#pulseMeta 找不到或為空'),
  });

  const story = await page.evaluate(() => {
    const t = document.querySelector('.hn-time');
    return t ? { text: t.textContent.trim(), title: t.getAttribute('title') || '' } : null;
  });
  const storyOk = !!story && /^新聞 · /.test(story.text) && /^\d{4}-\d{2}-\d{2}T/.test(story.title);
  rec('D2 新聞 · 相對時間（ISO 在 title）', {
    ok: storyOk,
    text: story ? `${story.text}   [title=${story.title}]` : null,
    note: storyOk ? '前綴與 ISO 皆符合' : (story ? 'title 不是可解析的 ISO' : '找不到 .hn-time'),
  });

  const narrText = await page.evaluate(txt('.hn-narr-time'));
  const nowHm = new Date().toTimeString().slice(0, 5);
  const narrOk = !!narrText && /(AI|規則) · (生成於 \d{2}:\d{2}|生成時間未提供)/.test(narrText);

  /* 這一條不能靠「顯示時間 vs 現在時間」猜。
     真正的問題是「有沒有拿 new Date() 假造」——所以直接跟伺服器
     給的 d.generatedAt 對帳：顯示的 HH:MM 必須等於 generatedAt 的
     本地 HH:MM；generatedAt 缺失時才准顯示「生成時間未提供」。 */
  let genCheck = { ok: false, note: '取不到 /api/news/digest 的 generatedAt' };
  try {
    const res = await page.request.get(BASE + '/api/news/digest');
    const dj = await res.json();
    const gen = dj && dj.generatedAt;
    if (!gen) {
      genCheck = {
        ok: /生成時間未提供/.test(narrText || ''),
        note: `generatedAt 缺失 → 畫面須寫「生成時間未提供」；實得「${narrText}」`,
      };
    } else {
      const t = new Date(gen);
      const hm = isNaN(t.getTime())
        ? null
        : String(t.getHours()).padStart(2, '0') + ':' + String(t.getMinutes()).padStart(2, '0');
      const shown = (narrText || '').match(/(\d{2}:\d{2})/);
      genCheck = {
        ok: !!hm && !!shown && shown[1] === hm,
        note: `伺服器 generatedAt=${gen} → 本地 ${hm}；畫面顯示 ${shown ? shown[1] : '（無）'}`,
      };
    }
  } catch (e) {
    genCheck.note = '對帳失敗：' + e.message;
  }

  rec('D3 AI · 生成於 HH:MM', {
    ok: narrOk && genCheck.ok,
    text: narrText,
    note: (narrOk ? '格式符合；' : '格式不符；') + genCheck.note + `（抓取當下 ${nowHm}）`,
  });

  /* C：共振表的現價／漲跌。
     市場分頁是**惰性載入**（home.js:143 第一次切過去才打 API），
     所以必須真的點 #tab-home-market，不能只等 DOM。 */
  await page.click('#tab-home-market');
  let marketRows = 0;
  try {
    await page.waitForFunction(
      () => document.querySelectorAll('#homeMarketBody .hm-conf-row').length > 0,
      { timeout: 30000 });
    marketRows = await page.evaluate(() => document.querySelectorAll('#homeMarketBody .hm-conf-row').length);
  } catch (_) { /* 下面如實記錄 */ }

  const conf = await page.evaluate(() => {
    const rows = Array.from(document.querySelectorAll('#homeMarketBody .hm-conf-row'));
    return {
      rowCount: rows.length,
      px: rows.map((r) => { const e = r.querySelector('.hm-conf-px'); return e ? e.textContent.trim() : ''; }),
      chg: rows.map((r) => { const e = r.querySelector('.hm-conf-chg'); return e ? e.textContent.trim() : ''; }),
      sample: rows.slice(0, 3).map((r) => r.textContent.replace(/\s+/g, ' ').trim()),
    };
  });
  const pxNum = conf.px.filter((x) => /^\d/.test(x)).length;
  const chgNum = conf.chg.filter((x) => /^[+\-−▲▼]?\d/.test(x)).length;
  rec('C 現價／漲跌不再恆為「—」', {
    ok: conf.rowCount > 0 && pxNum > 0 && chgNum > 0,
    text: `現價 ${conf.px.join(' | ')} ／ 漲跌 ${conf.chg.join(' | ')}`,
    note: conf.rowCount === 0
      ? `#homeMarketBody 在 30s 內沒有 .hm-conf-row（等到 ${marketRows} 列）`
      : `數值格：現價 ${pxNum}/${conf.rowCount}、漲跌 ${chgNum}/${conf.rowCount}`,
    sampleRows: conf.sample,
  });

  /* ---------------- #/rrg：兩段式 ---------------- */
  const t0 = Date.now();
  await page.goto(BASE + '/#/rrg', { waitUntil: 'domcontentloaded' });

  let ruleMs = null;
  try {
    await page.waitForFunction(() => {
      const b = document.getElementById('macroAiBadge');
      return b && /(規則|AI)/.test(b.textContent || '');
    }, { timeout: 25000 });
    ruleMs = Date.now() - t0;
  } catch (_) { /* 下面記 FAIL */ }

  const atRule = await page.evaluate(() => {
    const b = document.getElementById('macroAiBadge');
    return b ? { text: b.textContent.replace(/\s+/g, ' ').trim(), cls: b.className } : null;
  });

  let upgraded = false;
  try {
    await page.waitForFunction(() => {
      const b = document.getElementById('macroAiBadge');
      return b && !/生成中/.test(b.textContent || '') && !/is-pending/.test(b.className || '');
    }, { timeout: 60000 });
    upgraded = true;
  } catch (_) { /* 停在 pending 也算一種結果，下面如實記錄 */ }

  const after = await page.evaluate(() => {
    const b = document.getElementById('macroAiBadge');
    return b ? { text: b.textContent.replace(/\s+/g, ' ').trim(), cls: b.className } : null;
  });

  const links = await page.evaluate(() => {
    const items = Array.from(document.querySelectorAll('.macro-ai-link'));
    return items.slice(0, 3).map((c) => c.textContent.replace(/\s+/g, ' ').trim());
  });

  rec('A1 規則層先出（不等 LLM）', {
    ok: ruleMs != null && ruleMs < 25000,
    text: atRule ? atRule.text : null,
    cls: atRule ? atRule.cls : null,
    note: ruleMs != null ? `${ruleMs} ms` : '25s 內徽章未出現',
  });

  /* 背景升級「不洗白」：不管升級成功或失敗，巨集卡片都必須還有內容。
     失敗只准改徽章文字（AI 未取得（維持規則層）），不准清空卡片。 */
  rec('A2 背景升級後仍有內容（不洗白）', {
    ok: links.length > 0 && links.some((t) => /\d/.test(t)),
    text: links[0] || '(無 .macro-ai-link)',
    count: links.length,
    upgraded: upgraded,
    badgeAfter: after ? after.text : null,
    note: upgraded ? '已完成背景升級' : '60s 未見升級（LLM 不可用時屬預期，規則層應保留）',
  });

  ev.macroLinkSamples = links;
  ev.consoleErrors = consoleErrors;

  const ovX = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  ev.overflowX = ovX;
  console.log(`  ${ovX === 0 ? 'PASS' : 'FAIL'}  ovX = ${ovX}`);

  await browser.close();

  if (!fs.existsSync(OUT_DIR)) fs.mkdirSync(OUT_DIR, { recursive: true });
  const out = path.join(OUT_DIR, 'gate9.json');
  fs.writeFileSync(out, JSON.stringify(ev, null, 2), 'utf8');
  console.log('\n證據寫入：' + out);

  const total = Object.keys(ev.checks).length;
  const fails = Object.values(ev.checks).filter((c) => !c.ok).length;
  console.log(`結果：${total - fails} 通過 / ${fails} 失敗（ovX=${ovX}, console errors=${consoleErrors.length}）`);
  if (fails || ovX !== 0) process.exit(1);
})().catch((e) => {
  console.error('量測腳本異常：', e);
  process.exit(2);
});
