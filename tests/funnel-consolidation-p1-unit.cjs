#!/usr/bin/env node
'use strict';

/**
 * 四層漏斗整合 Phase 1（WB-20261209-01）離線契約測試
 * ================================================================
 *
 * 測三件事（對應 LATEST.md §3.1 三個量化驗收指標）：
 *   A 風控否決 → screener 不得產出正數 position.shares
 *   B VIX 即時 ^VIX 優先，FRED VIXCLS 僅 fallback（與 pulse 同源）
 *   C 港股 market=hk → 溫度計 ^HSI / meta HKD·147 聯動
 *
 * 全部離線：用假 datasource 控制上游回傳，不碰真實 FRED/Yahoo。
 */

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const ROOT = path.join(__dirname, '..');

const T = require(path.join(ROOT, 'lib', 'market-thermometer'));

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
    console.log(`      ${e.message.split('\n')[0]}`);
  }
}

const screenerSrc = fs.readFileSync(path.join(ROOT, 'lib', 'screener.js'), 'utf8');
const thermoSrc = fs.readFileSync(path.join(ROOT, 'lib', 'market-thermometer.js'), 'utf8');
const serverSrc = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8')
  + '\n' + fs.readFileSync(path.join(ROOT, 'routes', 'market.js'), 'utf8')
  + '\n' + fs.readFileSync(path.join(ROOT, 'routes', 'screen.js'), 'utf8');
const screenJsSrc = fs.readFileSync(path.join(ROOT, 'public', 'screen.js'), 'utf8');
const indexHtmlSrc = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const swSrc = fs.readFileSync(path.join(ROOT, 'public', 'sw.js'), 'utf8');

console.log('\n=== A 風控否決 → 不提供建議股數 ===\n');

(async () => {
  await t('A1 原始碼：計算 position 前先判斷 actionVetoed', () => {
    assert.ok(/const vetoed\s*=\s*r\.actionVetoed\s*===\s*true;/.test(screenerSrc),
      'screener 應讀取 r.actionVetoed 做為部位抑制開關');
    assert.ok(/!vetoed\s*&&\s*entry\s*!=\s*null/.test(screenerSrc),
      'vetoed 為 true 時不得呼叫 positionSize');
  });

  await t('A2 原始碼：attachAction 在 position 計算之前（actionVetoed 已就緒）', () => {
    const iAttach = screenerSrc.indexOf('attachAction(row, analysis,');
    const iPos = screenerSrc.indexOf('const vetoed = r.actionVetoed');
    assert.ok(iAttach > 0 && iPos > 0, '找不到 attachAction 或 vetoed 判斷');
    assert.ok(iAttach < iPos, 'attachAction 必須先於 position 計算，否則 actionVetoed 尚未設定');
  });

  console.log('\n=== B VIX 即時優先 / FRED fallback ===\n');

  await t('B1 volResFromQuote 把即時報價轉成 evalVol 可吃結構', () => {
    const r = T.volResFromQuote({ price: 21.83, marketTime: 1700000000000 });
    assert.ok(r && r.ok === true && r.live === true, '應標記為即時來源');
    assert.strictEqual(r.points[0].value, 21.83);
    assert.ok(r.points[0].date, '應帶時間戳');
    const invalid = T.volResFromQuote({ price: 0 });
    assert.strictEqual(invalid, null, 'VIX=0 應視為無效');
    assert.strictEqual(T.volResFromQuote(null), null);
  });

  await t('B2 即時 ^VIX 有效時，讀即時值且 sources.vol 標 ^VIX 即時', async () => {
    const calls = [];
    const ds = {
      chart: (s) => { calls.push('chart:' + s); return Promise.resolve({ candles: [] }); },
      quote: (s) => { calls.push('quote:' + s); return Promise.resolve({ price: 21.83, marketTime: Date.now() }); },
    };
    const r = await T.read({ datasource: ds, market: 'us', timeoutMs: 1200, indexConfluence: false });
    assert.ok(calls.includes('quote:^VIX'), '應呼叫 datasource.quote(^VIX)');
    const vol = r.factors.find((f) => f.key === 'vol');
    assert.strictEqual(vol.value, 21.83, 'VIX 應採用即時值 21.83');
    assert.ok(/即時/.test(r.sources.vol), `sources.vol 應標即時，實得「${r.sources.vol}」`);
    assert.ok(!/fallback/.test(r.sources.vol), '即時值可用時不得標 fallback');
  });

  await t('B3 即時 ^VIX 不可用時，fallback 至 FRED 並標註', async () => {
    const ds = {
      chart: () => Promise.resolve({ candles: [] }),
      quote: () => Promise.reject(new Error('network down')),
    };
    const r = await T.read({ datasource: ds, market: 'us', timeoutMs: 1200, indexConfluence: false });
    assert.ok(/fallback/.test(r.sources.vol), `sources.vol 應標 FRED fallback，實得「${r.sources.vol}」`);
  });

  console.log('\n=== C 港股聯動 ===\n');

  await t('C1 market=hk → benchmark ^HSI 且回傳 market', async () => {
    const seen = [];
    const ds = {
      chart: (s) => { seen.push(s); return Promise.resolve({ candles: [] }); },
      quote: () => Promise.resolve({ price: 21.83, marketTime: Date.now() }),
    };
    const r = await T.read({ datasource: ds, market: 'hk', timeoutMs: 1200, indexConfluence: false });
    assert.strictEqual(r.market, 'hk');
    assert.strictEqual(r.benchmark, '^HSI');
    assert.ok(seen.includes('^HSI'), `chart 應抓 ^HSI，實得 ${seen.join(',')}`);
    assert.ok(/\^HSI/.test(r.sources.trend), 'sources.trend 應標示 ^HSI');
  });

  await t('C2 market=us（預設）→ benchmark SPY', async () => {
    const seen = [];
    const ds = {
      chart: (s) => { seen.push(s); return Promise.resolve({ candles: [] }); },
      quote: () => Promise.resolve({ price: 21.83, marketTime: Date.now() }),
    };
    const r = await T.read({ datasource: ds, timeoutMs: 1200, indexConfluence: false });
    assert.strictEqual(r.market, 'us');
    assert.strictEqual(r.benchmark, 'SPY');
    assert.ok(seen.includes('SPY'));
  });

  await t('C3 明確傳入 benchmark 時尊重呼叫端', async () => {
    const seen = [];
    const ds = {
      chart: (s) => { seen.push(s); return Promise.resolve({ candles: [] }); },
      quote: () => Promise.resolve({ price: 21.83, marketTime: Date.now() }),
    };
    await T.read({ datasource: ds, market: 'hk', benchmark: '^GSPC', timeoutMs: 1200, indexConfluence: false });
    assert.ok(seen.includes('^GSPC'), '應使用傳入的 benchmark');
  });

  await t('C4 server /api/screen/meta 回傳 activeMarket·currency·activePoolTotal', () => {
    assert.ok(/activeMarket:\s*market/.test(serverSrc), 'meta 應回傳 activeMarket');
    assert.ok(/currency:\s*market\s*===\s*'hk'\s*\?\s*'HKD'\s*:\s*'USD'/.test(serverSrc), 'meta 應回傳 HKD/USD');
    assert.ok(/activePoolTotal:\s*market\s*===\s*'hk'/.test(serverSrc), 'meta 應回傳 activePoolTotal');
    assert.ok(/q\.market\s*===\s*'hk'/.test(serverSrc), 'meta 應讀取 q.market');
  });

  await t('C5 server 溫度計快取依市場分鍵', () => {
    assert.ok(/thermometerCache\[market\]/.test(serverSrc), '應以 market 為鍵讀寫快取');
    assert.ok(/us:\s*\{\s*at:\s*0,\s*data:\s*null\s*\}/.test(serverSrc), '应有 us 快取槽');
    assert.ok(/hk:\s*\{\s*at:\s*0,\s*data:\s*null\s*\}/.test(serverSrc), '应有 hk 快取槽');
  });

  console.log('\n=== D 前端聯動與 PWA ===\n');

  await t('D1 港股選項文案不再誤導', () => {
    assert.ok(/港股（恆指成分與核心股）/.test(indexHtmlSrc), '港股選項文案應更新');
    assert.ok(!/母體不含，將回空/.test(indexHtmlSrc), '舊的誤導文案應消失');
  });

  await t('D2 前端 planCell 風控否決一律顯示「—」', () => {
    assert.ok(/var vetoed\s*=\s*r\.actionVetoed\s*===\s*true/.test(screenJsSrc), '前端應讀 actionVetoed');
    assert.ok(/var pos\s*=\s*vetoed\s*\?\s*null\s*:\s*r\.position/.test(screenJsSrc), '否決時應忽略舊快照的 position');
    assert.ok(/風控否決，不提供建議股數/.test(screenJsSrc), 'tooltip 應標註否決原因');
  });

  await t('D3 市場切換聯動 meta/溫度計且在 writeForm 後還原市場', () => {
    assert.ok(/screen\/meta\?market=/.test(screenJsSrc), '應帶 ?market 抓 meta');
    assert.ok(/market-thermometer\?market=/.test(screenJsSrc), '應帶 ?market 抓溫度計');
    assert.ok(/\$\('fMarket'\)\.value\s*=\s*activeMarket/.test(screenJsSrc), 'writeForm 後應還原市場，避免 hk 被洗回 us');
    assert.ok(/fMarket\.addEventListener\('change'/.test(screenJsSrc), '應監聽市場切換');
  });

  await t('D4 漏斗標題/幣別依市場聯動', () => {
    assert.ok(/activeMarket\s*===\s*'hk'/.test(screenJsSrc), '應依 activeMarket 分支');
    assert.ok(/流動性門檻\s*'\s*\+\s*currency/.test(screenJsSrc), '漏斗標題應帶幣別');
  });

  await t('D5 sw.js VERSION 已遞增且改動範圍有記錄', () => {
    /*
     * 斷言「下限」而不是「等於 v1.0.76」。
     *
     * 原本寫死等於：P2（WB-20261209-02）把版本升到 v1.0.77 之後，
     * 這條就紅了——但那是**正確的升版**，不是回歸。寫死版本等於
     * 讓「每次升版」都得回來改測試，久了大家只會反射性地改數字，
     * 反而失去檢查意義。
     *
     * 真正該守的是：① 版本不低於本單要求的 v1.0.76（改動仍在線上）；
     * ② 版本註記仍留著 P1 的紀錄（歷史不能被後來的人覆蓋掉）。
     */
    const m = swSrc.match(/const VERSION = '(v[\d.]+)'/);
    assert.ok(m, '找不到 VERSION 常數');
    const num = (v) => (v.match(/\d+/g) || []).map(Number);
    const cmp = (a, b) => {
      const x = num(a), y = num(b);
      for (let i = 0; i < Math.max(x.length, y.length); i++) {
        const d = (x[i] || 0) - (y[i] || 0);
        if (d) return d;
      }
      return 0;
    };
    assert.ok(cmp(m[1], 'v1.0.76') >= 0, `sw.js 版本應 >= v1.0.76，實際 ${m[1]}`);
    assert.ok(/WB-20261209-01/.test(swSrc), '版本註記應保留本單（P1）的紀錄');
  });

  console.log('\n' + '─'.repeat(58));
  console.log(`  ${pass} passed / ${fail} failed`);
  if (fail) {
    console.log('\n失敗項目：');
    for (const f of failures) console.log(`  · ${f.name}: ${f.msg}`);
    process.exit(1);
  }
})();
