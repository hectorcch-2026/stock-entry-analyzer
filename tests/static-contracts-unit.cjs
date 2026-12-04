#!/usr/bin/env node
'use strict';

/**
 * Stage 2 靜態與離線單元契約測試
 * ============================================
 * 驗證項目（SPEC.md M5）：
 *   1. SW 預快取完整性：index.html 全部 <script src> / <link href> 皆收錄於 sw.js SHELL_ASSETS
 *   2. CSS Token 閉環：:root 定義 --accent/--accent-2/--surface-3/--brand-soft-2/--muted，且零 var(--text-1)
 *   3. HTML 靜態契約：
 *      - 零缺 type= 的 <button>
 *      - #panel-sc-vcp 與 vcp.js 零字面「! 」前綴
 *      - #raPanel 與 #raDragHint 位於 </main> 之後、</body> 之前（直屬 <body>）
 *      - #scIdle 不含過時文案「上方的條件」
 *   4. research.js 與 news-ai.js VM 單元契約：
 *      - _makeDigest 對 completed/capped 回報 failed: 0
 *      - _renderText('## A & B') 不產生雙重轉義 &amp;amp;
 *      - NewsAi.safeHref 阻擋 javascript: / data:，放行 https:// / http://
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
const css = fs.readFileSync(path.join(ROOT, 'public/styles.css'), 'utf8');
const swJs = fs.readFileSync(path.join(ROOT, 'public/sw.js'), 'utf8');
const vcpJs = fs.readFileSync(path.join(ROOT, 'public/vcp.js'), 'utf8');
const researchJs = fs.readFileSync(path.join(ROOT, 'public/research.js'), 'utf8');
const newsAiJs = fs.readFileSync(path.join(ROOT, 'public/news-ai.js'), 'utf8');

let pass = 0;
let fail = 0;
const failures = [];

function check(name, cond, detail) {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`);
  } else {
    fail += 1;
    failures.push(`${name}${detail ? ' — ' + detail : ''}`);
    console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`);
  }
}

console.log('\n=== 1. Service Worker SHELL_ASSETS 完整性 ===');
{
  const mShell = swJs.match(/const SHELL_ASSETS\s*=\s*\[([\s\S]*?)\];/);
  const shellList = [];
  if (mShell) {
    const reStr = /'([^']+)'/g;
    let m;
    while ((m = reStr.exec(mShell[1])) !== null) shellList.push(m[1]);
  }
  const shellSet = new Set(shellList);

  const htmlAssets = [];
  const reScript = /<script[^>]+src=["'](\/[^"']+)["']/gi;
  const reLink = /<link[^>]+href=["'](\/[^"']+)["']/gi;
  let m;
  while ((m = reScript.exec(html)) !== null) htmlAssets.push(m[1]);
  while ((m = reLink.exec(html)) !== null) htmlAssets.push(m[1]);

  const missing = [...new Set(htmlAssets)].filter((a) => !shellSet.has(a));
  check('index.html 所有靜態腳本與連結皆已收錄於 sw.js SHELL_ASSETS',
    htmlAssets.length >= 25 && missing.length === 0,
    missing.length ? `缺少：${missing.join(', ')}` : `共 ${htmlAssets.length} 項全收錄`);
  check('SHELL_ASSETS 包含 /committee.js', shellSet.has('/committee.js'));
}

console.log('\n=== 2. CSS Token 閉環 ===');
{
  const cssNoComment = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const rootMatch = cssNoComment.match(/:root\s*\{([\s\S]*?)\}/);
  const rootBlock = rootMatch ? rootMatch[1] : '';

  for (const tok of ['--accent', '--accent-2', '--surface-3', '--brand-soft-2', '--muted']) {
    const reTok = new RegExp(`${tok}\\s*:`);
    check(`:root 定義了 ${tok}`, reTok.test(rootBlock));
  }
  const text1Uses = (cssNoComment.match(/var\(\s*--text-1\s*\)/g) || []).length;
  check('styles.css 無任何 var(--text-1) 引用', text1Uses === 0, `實得 ${text1Uses} 處`);
}

console.log('\n=== 3. HTML 靜態契約 ===');
{
  const htmlNoComment = html.replace(/<!--[\s\S]*?-->/g, '');
  const buttons = htmlNoComment.match(/<button\b[^>]*>/gi) || [];
  const missingType = buttons.filter((tag) => !/\btype\s*=\s*["']?(?:button|submit|reset)["']?/i.test(tag));
  check('index.html 零缺少 type= 的 <button>',
    buttons.length > 0 && missingType.length === 0,
    missingType.length ? `缺少 ${missingType.length} 顆：${missingType.slice(0, 3).join(' | ')}` : `共 ${buttons.length} 顆皆有 type`);

  const vcpStart = htmlNoComment.indexOf('id="panel-sc-vcp"');
  const condStart = htmlNoComment.indexOf('id="panel-sc-cond"');
  const vcpSlice = (vcpStart > -1 && condStart > vcpStart)
    ? htmlNoComment.slice(vcpStart, condStart)
    : '';
  const vcpHtmlBang = (vcpSlice.match(/>!\s+[^<]+</g) || []);
  check('#panel-sc-vcp HTML 無字面「! 」前綴',
    vcpSlice.length > 100 && vcpHtmlBang.length === 0,
    vcpHtmlBang.length ? vcpHtmlBang.join(', ') : '乾淨');

  const vcpJsBang = (vcpJs.match(/(?:label|title)\s*:\s*['"]!\s+/g) || []);
  check('vcp.js HARD_DOCS / RANK_DOCS 無字面「! 」前綴',
    vcpJsBang.length === 0,
    vcpJsBang.length ? vcpJsBang.join(', ') : '乾淨');

  const mainEnd = htmlNoComment.indexOf('</main>');
  const bodyEnd = htmlNoComment.lastIndexOf('</body>');
  const raPanelIdx = htmlNoComment.indexOf('id="raPanel"');
  const raHintIdx = htmlNoComment.indexOf('id="raDragHint"');
  check('#raPanel 位於 </main> 之後、</body> 之前（直屬 <body>）',
    mainEnd > -1 && bodyEnd > mainEnd && raPanelIdx > mainEnd && raPanelIdx < bodyEnd,
    `mainEnd=${mainEnd} raPanel=${raPanelIdx} bodyEnd=${bodyEnd}`);
  check('#raDragHint 位於 </main> 之後、</body> 之前（直屬 <body>）',
    mainEnd > -1 && bodyEnd > mainEnd && raHintIdx > mainEnd && raHintIdx < bodyEnd,
    `mainEnd=${mainEnd} raDragHint=${raHintIdx} bodyEnd=${bodyEnd}`);

  const scIdleMatch = htmlNoComment.match(/<[^>]*id="scIdle"[^>]*>[\s\S]*?<\/div>/i);
  const scIdleHtml = scIdleMatch ? scIdleMatch[0] : '';
  check('#scIdle 存在且不再出現過時文案「上方的條件」',
    scIdleHtml.length > 0 && !scIdleHtml.includes('上方的條件'));
}

console.log('\n=== 4. research.js & news-ai.js VM 單元契約 ===');
{
  function makeStubEnv() {
    const noop = () => {};
    const stubDoc = {
      readyState: 'complete',
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: noop,
      createElement: () => ({
        style: {},
        classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
        setAttribute: noop,
        appendChild: noop,
        addEventListener: noop,
      }),
    };
    const sandbox = {
      console,
      encodeURIComponent,
      decodeURIComponent,
      Date,
      Math,
      JSON,
      Array,
      Object,
      String,
      Number,
      Boolean,
      RegExp,
      Set,
      Map,
      Promise,
      setTimeout,
      clearTimeout,
      document: stubDoc,
      SA: {
        esc: (s) => String(s == null ? '' : s)
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/'/g, '&#39;'),
        fmt: (v, d) => (typeof v === 'number' ? v.toFixed(d == null ? 2 : d) : String(v)),
        api: () => Promise.resolve({}),
        onRoute: noop,
      },
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    return sandbox;
  }

  const rsEnv = makeStubEnv();
  vm.runInNewContext(researchJs, rsEnv, { filename: 'public/research.js' });
  const R = rsEnv.SA && rsEnv.SA.research;
  check('research.js 暴露 SA.research._makeDigest 與 _renderText',
    Boolean(R && typeof R._makeDigest === 'function' && typeof R._renderText === 'function'));

  const dOk = R._makeDigest('AAPL', {
    answer: '## 結論\n暫時觀望。\n\n## 依據\n均線糾結。',
    research: [
      { agent: 'technical', status: 'completed', report: 'ok' },
      { agent: 'fundamental', status: 'capped', report: 'partial' },
    ],
  });
  check('_makeDigest 對 completed / capped 回報 failed === 0',
    dOk && dOk.failed === 0 && dOk.agents === 2,
    JSON.stringify(dOk && { agents: dOk.agents, failed: dOk.failed }));

  const dFail = R._makeDigest('AAPL', {
    answer: '## 結論\n部分完成。',
    research: [
      { agent: 'technical', status: 'completed', report: 'ok' },
      { agent: 'news', status: 'failed', report: '' },
    ],
  });
  check('_makeDigest 對真實 failed 仍正確計數 failed === 1',
    dFail && dFail.failed === 1 && dFail.agents === 2,
    JSON.stringify(dFail && { agents: dFail.agents, failed: dFail.failed }));

  const hHtml = R._renderText('## A & B');
  check("_renderText('## A & B') 不產生雙重轉義 &amp;amp;",
    hHtml.includes('A &amp; B') && !hHtml.includes('&amp;amp;'),
    hHtml.trim());

  const naEnv = makeStubEnv();
  vm.runInNewContext(newsAiJs, naEnv, { filename: 'public/news-ai.js' });
  const NA = naEnv.NewsAi;
  check('news-ai.js 暴露 NewsAi.safeHref', Boolean(NA && typeof NA.safeHref === 'function'));
  check("NewsAi.safeHref 阻擋 'javascript:alert(1)'", NA.safeHref('javascript:alert(1)') === null);
  check("NewsAi.safeHref 阻擋 'data:text/html,x'", NA.safeHref('data:text/html,x') === null);
  check("NewsAi.safeHref 放行 'https://example.com/q?a=1'",
    NA.safeHref('https://example.com/q?a=1') === 'https://example.com/q?a=1');
}

console.log('\n' + '='.repeat(52));
console.log(`  通過 ${pass}　失敗 ${fail}　共 ${pass + fail}`);
console.log('='.repeat(52));
if (fail) {
  console.log('\n失敗項目：');
  failures.forEach((f) => console.log('  - ' + f));
}
process.exit(fail ? 1 : 0);
