# 功能名稱：首頁市況歸因版新聞分析（標籤分主題 ＋ 事件時間軸）

- **狀態**：已確認
- **分支名稱**：`feat/home-news-topic-timeline`
- **提案來源**：專案擁有者直接拍板升級 `#/home` 首頁新聞與 AI 分析
- **撰寫角色**：角色零（Feature Architect）
- **擁有者確認**：2026-12-05（已拍板交由 WorkBuddy 依本規格實作）

---

## 0. 給 WorkBuddy 的執行總覽（Quick Brief）

請依照 `docs/maintenance-roles.md` 規範與本規格書，將首頁 `#/home` 的「新聞」分頁從原本的「平面新聞摘要」升級為**「市況歸因版（驅動主軸標籤切換 ＋ 盤勢演變事件時間軸）」**。

### 實作前必讀防呆清單（Repo Landmines — 踩到必破既有測試）
1. **嚴禁引入任何 npm 依賴、嚴禁在瀏覽器端解析 LLM Markdown 轉 HTML**：前後端一律走結構化 JSON，前端以 `SA.esc()` 轉義組裝安全 DOM。
2. **`public/home.js` 必須 100% 維持原生 ES5**：僅用 `var`、`function () {}`、字串拼接，禁止出現 `const`、`let`、箭頭函式 `=>`、樣板字串 `` ` ``。
3. **禁止誤用已鎖定的全域 Class 名稱**：
   - **不可用 `.sub-tab`**：已被 `scripts/verify-subtabs.mjs` 鎖定全站恰好 4 個。
   - **不可用 `.home-tab`**：已被 `tests/e2e-home.cjs`（第 85、95 行）鎖定 `#viewHome .home-tab` 恰好 3 個（新聞／市場／觀察清單）。
   - 本功能的市況主題切換鈕請統一使用 `.hn-topic-btn`，且**每顆動態或靜態 `<button>` 都必須帶 `type="button"`**（`tests/static-contracts-unit.cjs` 強制檢查）。
4. **必須保留 `tests/e2e-home.cjs` 既有選擇器契約**：
   - `#homeNewsBody` 內必須保留 `.hn-narrative` 與 `.hn-narr-body`（且敘事文字長度 `> 40` 字）。
   - 時間軸內的事件卡片必須同時帶有 `.hn-card`（例如 `<article class="hn-card hn-tl-card">`），確保 `document.querySelectorAll('#homeNewsBody .hn-card').length > 0` 在首次進站與從 `CHART` 態按 `Escape` 返回時皆成立。
5. **四視口葉節點零溢位規則（`tests/e2e-home.cjs` Section D）**：
   - 測試會檢查 `#viewHome` 所有葉節點 `el.scrollWidth > el.clientWidth + 1`（`overflowLeaf === 0`）與 `fontSize >= 9px`（全站規範 **字級一律 ≥ 12.5px**，禁止使用 `var(--text-1)`）。
   - **切勿在 `#viewHome` 葉節點使用 `white-space: nowrap; overflow: hidden; text-overflow: ellipsis`**：即使視覺截斷，`scrollWidth` 仍會大於 `clientWidth` 導致 `overflowLeaf` 測試失敗；請一律採 `flex-wrap: wrap` 與自然換行（`overflow-wrap: anywhere`）。
6. **禁止引用已停用的 `lib/sector-flow.js`**：該模組 `DECISION_PATH_ENABLED = false` 為斷路器；盤面快照請複用 `lib/cross-market.js` 的 `readDashboard`（與 `/api/pulse` 共用 10 分鐘快取）。
7. **修改前端後必須同步遞增 `public/sw.js` 的 `VERSION`**（由 `'v1.0.66'` 升為 `'v1.0.67'`）。

---

## 1. 目標與背景

目前首頁（`#/home`）的新聞標籤（`public/home.js` + `lib/news-digest.js`）僅渲染「單段 300–400 字摘要 ＋ 5 張平面新聞卡 ＋ 底部文字主題列」，存在兩個痛點：

1. **只摘要新聞、未解釋今日市況**：`lib/news-digest.js` 組 Prompt 時只餵入新聞標題，未餵入當日實際盤面表現（`ES` / `NQ` / `YM` / `SOX` / `VIX`），模型不知道今天大盤是漲是跌、哪個指數領漲或承壓，只能產出讀報紙式摘要。
2. **缺乏主軸分流與時間先後因果**：多條驅動主軸混在同一平面列表，且只顯示相對時間（「3 小時前」），看不出「盤前數據公布 ➔ 早盤開高走低 ➔ 午盤資金輪動」的發生順序與盤面連動。

本次升級目標：
- **今日盤面定調與總覽卡**：結合五大跨市場指標快照與新聞，先給「一句話盤面定調（Verdict）」＋「市況歸因總覽（Narrative）」。
- **驅動主軸標籤列（Topic Filter Pills）**：將當日事件歸納為 2–5 個「市況驅動主軸」（如 `利率與總經預期`、`AI 與科技權值`、`企業財報與指引`），支援切換 `全部主軸` 或單一主軸；選中單一主軸時顯示該主軸的**傾向標籤、歸因解讀與連動標的**。
- **盤勢演變事件時間軸（Event Timeline）**：每筆事件標示**交易時段（盤前／早盤／午盤／尾盤／盤後）＋ 市場時間戳（如 `12-05 ET 08:30`）＋ 來源等級（Tier 1–3）＋ 標題連結 ＋ 盤面反應解讀（Reaction）＋ 關聯個股膠囊**，並支援「盤勢演變（舊→新）」與「最新優先（新→舊）」切換。

## 2. 明確不做（Non-Goals）

- **不新增外部 API 或爬蟲**：盤面數據複用 `crossMarket.readDashboard`，新聞複用 `newsHub.fetchGoogleNews`。
- **不改動個股頁新聞分析（`public/news-ai.js`、`/api/stock-news-ai`）**。
- **不碰觸 `data/tracker/ledger.json`、選股閘門與回測模組**。
- **不新增獨立 JS/CSS 檔案**（直接擴充 `lib/news-digest.js`、`server.js`、`public/home.js`、`public/styles.css`，維持 `SHELL_ASSETS` 清單穩定並升 `VERSION`）。

---

## 3. 使用情境與驗收標準（DoD）

### 3.1 操作流程與畫面結構

`#homeNewsBody` 由上而下渲染四個區塊：

1. **區塊一：今日市況歸因總覽（`section.hn-narrative`）**
   - 頂列（`.hn-narr-head`）：標題 `<h3>今日市況歸因</h3>`、模式徽章（`AI 市況歸因` `.hn-badge-ai` 或 `規則式市況摘要` `.hn-badge`）、新聞則數 `.hn-count`、以及手動重新整理按鈕 `<button type="button" class="hn-refresh-btn">↻ 更新</button>`（帶 `?refresh=1` 重抓）。
   - **盤面定調句（`.hn-verdict`）**：醒目顯示 `d.verdict`（一句話點出今日指數強弱結構與核心驅動）。
   - **盤面快照錨點列（`.hn-pulse-strip`，當 `d.marketPulse && d.marketPulse.available` 為真時顯示）**：橫向膠囊列出 `ES` / `NQ` / `YM` / `SOX` / `VIX` 的收盤／現價與漲跌幅（沿用 `up` / `down` / `flat` 漲跌色），並附資料日期 `dataDate`，讓讀者一眼對照「AI 正在解釋哪一組盤面數字」。
   - **歸因總覽內文（`p.hn-narr-body`）**：顯示 `d.narrative`（250–400 字完整盤勢歸因）。

2. **區塊二：市況驅動主軸標籤列與主軸解讀卡（`section.hn-topics-sec`）**
   - **主軸標籤列（`div.hn-topic-bar[role="group"][aria-label="市況驅動主軸"]`）**：
     - 第一顆固定為 `<button type="button" class="hn-topic-btn is-active" data-topic="all" aria-pressed="true">全部主軸 <span class="hn-topic-cnt">N</span></button>`。
     - 後續依 `d.topics` 渲染每顆主軸按鈕：`#主軸名稱` ＋ 該主軸事件數 `storyCount`。
   - **主軸歸因解讀區（`div.hn-topic-detail`）**：
     - 當選中**特定主軸**（`activeTopic !== 'all'`）時：顯示單張重點解讀卡（`.hn-topic-focus`），內含主軸名稱、催化傾向徽章（`偏多` `.t-pos` / `偏空` `.t-neg` / `多空分歧` `.t-mix` / `中性` `.t-neu`——沿用藍／橘／紫／灰語義，不用紅綠以免與股價漲跌混淆）、子標籤 `#tag`、60–120 字主軸市況解讀 `summary`，以及該主軸關聯標的膠囊。
     - 當選中**「全部主軸」**（預設）時：以精簡網格／堆疊列出各主軸的「主軸速覽小卡（`.hn-topic-mini`）」（顯示主軸名、傾向徽章、一句話 `summary`），點擊任一張小卡等同點擊對應主軸標籤，方便快速掃描今日幾大驅動力。

3. **區塊三：盤勢演變事件時間軸（`section.hn-timeline-sec`）**
   - 標題列（`.hn-tl-head`）：左側 `<h3 class="hn-h3">盤勢演變時間軸</h3>`（若篩選特定主軸則顯示對應主軸名與筆數），右側提供排序切換鈕 `<button type="button" class="hn-sort-btn" data-order="asc|desc">`：
     - `'asc'`（預設）：`時間序：盤勢演變 ↑`（由舊到新，呈現盤前 ➔ 早盤 ➔ 午盤 ➔ 尾盤的因果推進；無時間戳者排末）。
     - `'desc'`：`時間序：最新優先 ↓`（由新到舊）。
   - 時間軸清單（`<ol class="hn-timeline">`）：每個 `<li>` 為一筆時間軸節點（`.hn-tl-item`），左緣帶垂直軸線與圓點（Tier 1 權威來源圓點加粗強調），內部卡片為 `<article class="hn-card hn-tl-card">`：
     - **時間與標籤頂列（`.hn-tl-meta`）**：時段徽章 `.hn-tl-sess`（如 `盤前`、`早盤`、`午盤`、`尾盤`、`盤後`）、市場時間戳 `.hn-tl-time`（如 `12-05 ET 08:30`，`title` 帶相對時間 `ageText`）、來源與等級 `.hn-pub`（如 `Reuters · Tier 1`）、以及在「全部主軸」模式下顯示所屬主軸標籤按鈕 `.hn-tl-topic-tag`（點擊可篩選該主軸）。
     - **事件標題（`h4.hn-title`）**：若 `link` 通過 `^https?:\/\/` 校驗則包 `<a class="hn-link" target="_blank" rel="noopener noreferrer">`，否則純文字顯示。
     - **盤面反應解讀（`p.hn-tl-react`）**：以醒目小標 `盤面連動：` 顯示 `ev.reaction`（說明該事件對期貨、殖利率、版塊或個股的連動影響）；若 `ev.excerpt` 有補充資訊且不與標題重複，可作為次要摘要或折疊呈現。
     - **關聯標的膠囊（`.hn-ticks`）**：點擊連往 `#/stock/<SYM>`。

4. **區塊四：整體影響標的與資料限制（保留既有 `tickerPills(d.tickers)` 與 `caveatList(d.caveats)`）**
   - `caveats` 維持不折疊、暖色底明確揭露（符合規格 §9 規則 1）。

### 3.2 四視口預期表現

| 視口 | 預期表現 | 需特別注意 |
| :--- | :--- | :--- |
| 1440px（桌面） | 主軸速覽小卡雙欄並排（`grid-template-columns: repeat(2, minmax(0, 1fr))`），時間軸左軸＋右卡舒展 | 與左右常駐欄共存不擠壓 |
| 1180px（窄桌機） | 主軸標籤列與脈動膠囊自動換行，無橫向捲軸 | 數字等寬 `tabular-nums` |
| 834px / 820px（平板） | 主軸速覽小卡改單欄或自適應，時間軸頂列自動 `flex-wrap` | 按鈕點擊高度 ≥ 32px |
| 390px（手機） | 主軸速覽小卡單欄、時間軸左邊距收緊為 14px 保留最大閱讀寬度，字級全面 ≥ 12.5px | `overflowX === 0`、`overflowLeaf === 0`、`tiny (<9px) === 0` |

### 3.3 DoD 勾選清單

- [ ] 桌面 1440 / 窄桌機 1180 / 平板 834 / 手機 390 顯示與操作正常，零水平溢位、零葉節點溢位
- [ ] 點擊主軸標籤可即時過濾時間軸與切換主軸解讀卡；點擊排序鈕可切換「舊→新／新→舊」；從 `CHART` 態返回後保留選中主軸與排序狀態
- [ ] 無 LLM 金鑰或 LLM 失敗時，自動退回規則層主軸分組與時間軸，`caveats` 明確揭露
- [ ] `node tests/mutation-leftover-guard.cjs` PASS
- [ ] `node scripts/verify-blocks.js` PASS（H2/H3 基準不減）
- [ ] `node tests/news-digest.cjs` 與 `npm.cmd run test:offline` 全綠
- [ ] `node scripts/run-e2e-suite.cjs tests/e2e-home.cjs` 與 `node scripts/run-e2e-suite.cjs tests/e2e-anchors.cjs` 全綠

---

## 4. API 與後端演算法契約

### 4.1 `server.js` 端點調整（`GET /api/news/digest`）

於 `server.js` 的 `/api/news/digest` 分支中：
1. 先以 `try / catch` 非阻塞呼叫 `crossMarket.readDashboard({ datasource, refresh: false, range: '1y', interval: '1d' })`（命中既有 10 分鐘記憶體快取，失敗時設 `marketSnapshot = null`，**絕不阻塞或拋錯**）。
2. 將輕量化後的盤面快照傳入 `newsDigest.getDigest({ market: q.market || 'us', limit, force: q.refresh === '1', marketSnapshot })`（保持 `lib/news-digest.js` 不直接 `require('./datasource')`，讓離線單測純淨可測）。

### 4.2 `lib/news-digest.js` 核心函式設計

1. **`summarizeMarketPulse(marketSnapshot)`（純函式，匯出供單測）**
   - 輸入 `crossMarket.readDashboard` 回傳物件（或已正規化的 `{ items, dataDate }` 測試樁）。
   - 提取 `['ES', 'NQ', 'YM', 'SOX', 'VIX']` 的 `price`、`change`、`changePct`（倒數第二根 `candles[len - 2].c` 為基準，邏輯與 `server.js` `/api/pulse` 一致）。
   - 依四大股指（`ES`、`NQ`、`YM`、`SOX`）有效漲跌幅計算確定性的 `regimeHint`：
     - 全部 `> +0.3%`：`'四大指數齊揚，盤面風險偏好擴張'`
     - 全部 `< -0.3%`：`'四大指數齊跌，盤面避險情緒升溫'`
     - 最高與最低差距 `>= 0.6%` 或漲跌互見：`'指數強弱分歧（領先：<MAX> ／ 承壓：<MIN>），資金進行高低切換'`
     - 其餘：`'主要指數窄幅震盪，盤面等待進一步催化'`
     - 若 `VIX` 有效，附加 `｜VIX <price> (<changePct>%)`。
   - 若無可用指標，回傳 `{ available: false, dataDate: null, regimeHint: '', items: [] }`。

2. **`classifyMarketSession(ts, market)`（純函式，匯出供單測）**
   - 將毫秒時間戳 `ts` 依市場時區（`market === 'hk'` 用 `'Asia/Hong_Kong'`，預設 `'us'` 用 `'America/New_York'`，透過 `Intl.DateTimeFormat` 轉換）轉為：
     - `timeLabel`：例如 `'12-05 ET 08:30'`（港股為 `'12-05 HKT 10:15'`）；若 `!ts` 則回 `'時間未標示'`。
     - `sessionLabel`：
       - 美股（ET）：週末 `'休市期間'`；`04:00–09:29` `'盤前'`；`09:30–11:29` `'早盤'`；`11:30–14:59` `'午盤'`；`15:00–16:00` `'尾盤'`；`16:01–20:00` `'盤後'`；其餘 `'隔夜'`。
       - 港股（HKT）：週末 `'休市期間'`；`<09:30` `'盤前'`；`09:30–11:59` `'早盤'`；`12:00–12:59` `'午休'`；`13:00–15:29` `'午盤'`；`15:30–16:08` `'尾盤'`；`>16:08` `'盤後'`。

3. **規則層市況主軸分組 `buildRuleTopics(stories, marketPulse, market)`（純函式，匯出供單測）**
   - 內建五大市況驅動桶 `DRIVER_BUCKETS`（正規式匹配 `title + excerpt`）：
     1. `macro-rates`：**利率與總經預期**（tags: `['總經數據', '利率路徑']`，匹配 `fed|fomc|powell|interest rate|rate cut|rate hike|yield|treasury|inflation|cpi|pce|payroll|jobs|unemployment|gdp|recession|央行|利率|降息|通膨|殖利率|非農`）
     2. `ai-semis`：**AI 與科技權值動能**（tags: `['AI算力', '科技權值']`，匹配 `\bai\b|artificial intelligence|chip|semiconductor|nvidia|tsmc|data center|capex|cloud|hyperscaler|gpu|software|晶片|半導體|算力|雲端`）
     3. `earnings-guidance`：**企業財報與業績指引**（tags: `['財報表現', '業績指引']`，匹配 `earnings|revenue|guidance|outlook|forecast|profit|margin|eps|beat|miss|quarter|sales|retail|財報|營收|獲利|指引`）
     4. `policy-geopolitics`：**政策監管與關稅地緣**（tags: `['政策監管', '關稅地緣']`，匹配 `tariff|trade war|export control|sanction|regulat|antitrust|probe|lawsuit|white house|congress|oil|crude|opec|geopolit|關稅|監管|制裁|油價`）
     5. `rotation-sentiment`：**資金輪動與市場情緒**（tags: `['資金輪動', '市場情緒']`，匹配 `rally|selloff|rotation|defensive|financial|bank|healthcare|energy|small cap|dow|s&p|nasdaq|vix|volatility|record high|rebound|pullback|buyback|merger|deal|輪動|避險|回購|併購`）
   - 每則新聞（取前 12 則）分配至最佳命中的主軸桶；未命中任何桶者歸入 `other-drivers`（`其他盤面催化`，tags: `['個股動態']`）。為了畫面聚焦，最多保留前 4 個主軸桶，超出的合併至最後一桶。
   - 依標題正負向詞彙統計該主軸的 `tone`（`positive` 偏多 / `negative` 偏空 / `mixed` 多空分歧 / `neutral` 中性）與 `toneLabel`。
   - 規則層自動合成該主軸的 `summary`（結合命中新聞數、關聯標的與 `marketPulse` 對應指數表現，例如 `ai-semis` 對照 `SOX`/`NQ`、`macro-rates` 對照 `ES`/`VIX`）與每筆事件的 `reaction`（如 `盤前 Tier 1 訊息｜牽動標的 NVDA、AMD`），絕不虛構未提供的數字。

4. **LLM 市況歸因 Prompt 與容錯校驗**
   - `cache` 鍵仍為 `${market}|${limit}`（10 分鐘 TTL）。
   - `llm.callLlm` 的 `maxTokens` 設為 `2800`（防止推理型模型 `reasoning_tokens` 耗盡輸出空間）。
   - Prompt 輸入包含：`市場`、`今日盤面快照`（若有 `marketPulse.available` 則附上五檔指標漲跌與 `regimeHint`，否則註明「無即時指數快照，僅依新聞歸因」）、以及編號 `1..N` 的新聞清單（含 `id`、`session`、`timeLabel`、`title`、`publisher`、`tier`、`tickers`）。
   - 要求 LLM 只輸出 JSON：
     ```json
     {
       "verdict": "30–60 字今日盤面定調（點出指數結構與核心資金動線）",
       "narrative": "250–400 字今日市況歸因總覽（解釋為何今日盤面如此表現）",
       "topics": [
         {
           "id": "t1",
           "label": "主軸名稱（6–12 字）",
           "tags": ["標籤1", "標籤2"],
           "tone": "positive|negative|mixed|neutral",
           "summary": "60–120 字主軸市況解讀",
           "storyIds": [1, 2],
           "reactions": { "1": "20–45 字盤面連動解讀" }
         }
       ]
     }
     ```
   - **嚴格校驗與向下相容（極重要）**：
     - 若 LLM 回傳有效 `narrative`，即採用 `aiMode = 'llm'`。
     - 若 LLM 同時回傳有效 `topics` 陣列，將 `storyIds` 對映回真實 `stories`（忽略越界或重複 ID，標題／時間／連結一律取自原始 `stories`，不信任 LLM 重寫的標題或連結）；若有前排重要新聞未被任何 `storyIds` 涵蓋，自動補入對應規則桶或「其他盤面催化」，避免漏失一線新聞。
     - **向下相容既有單測**：若 `res.json` 只有 `{ narrative, themes }` 而沒有 `topics`（如 `tests/news-digest.cjs` 既有 stub），保留 `aiMode = 'llm'`、`narrative` 與 `themes`，並以 `buildRuleTopics` 產出 `topics`、`timeline` 與預設 `verdict`，確保既有單測零修改也能全過！

---

## 5. 檔案分工清單（支撐紅線 1 單寫入者原則）

| 角色 | 檔案 | 變更內容 |
| :--- | :--- | :--- |
| **角色三（後端與單測）** | `lib/news-digest.js` | 實作 `summarizeMarketPulse`、`classifyMarketSession`、`buildRuleTopics`、升級版市況歸因 `buildDigestPrompt` 與雙模式同構輸出（`verdict`, `marketPulse`, `topics`, `timeline`） |
| **角色三（後端與單測）** | `server.js` | `/api/news/digest` 非阻塞注入 `crossMarket.readDashboard` 快照至 `newsDigest.getDigest`；錯誤回應補齊空陣列 `topics: [], timeline: []` |
| **角色三（後端與單測）** | `tests/news-digest.cjs` | 保留既有斷言並新增：`classifyMarketSession` 時段判定、`summarizeMarketPulse` 分歧定調、規則層與 LLM 層 `topics`／`timeline` 同構驗證、無 `topics` 舊式 LLM 回應相容驗證 |
| **角色二（前端介面）** | `public/home.js` | ES5 擴充 `state`（`activeTopic: 'all'`, `tlOrder: 'asc'`）；重構 `renderNews` 支援盤面定調與脈動快照、`.hn-topic-btn` 主軸切換、單主軸解讀卡／全部主軸速覽卡、`.hn-timeline` 事件時間軸與排序切換、以及 `↻ 更新` 按鈕 |
| **角色二（前端介面）** | `public/styles.css` | 新增 `.hn-verdict`、`.hn-pulse-*`、`.hn-topic-*`、`.hn-tl-*`、`.hn-sort-btn`、`.hn-refresh-btn` 及 820px / 560px 響應式樣式（字級 ≥ 12.5px、零 `nowrap` 葉節點溢位） |
| **角色四（QA 與發布）** | `tests/e2e-home.cjs` | 新增主軸標籤點擊過濾、時間軸排序切換（舊→新／新→舊）、返回新聞狀態保留之 E2E 斷言 |
| **角色四（QA 與發布）** | `public/sw.js` | `VERSION` 由 `'v1.0.66'` 升為 `'v1.0.67'`，補上版本變更說明註解 |

---

## 6. 護欄同步項目

- [x] 新增靜態 H2/H3 功能塊？→ **否**（`#homeNewsBody` 為動態注入，不改變 `public/index.html` 靜態 H2/H3 數量；仍須執行 `node scripts/verify-blocks.js` 確認 PASS）
- [x] 修改靜態資產？→ **是**（修改 `public/home.js`、`public/styles.css` → 必須升 `public/sw.js` `VERSION` 至 `v1.0.67`）
- [x] 新增暴露給瀏覽器的 `/lib/*.js` 模組？→ **否**
- [x] 新增外部數據源？→ **否**
- [x] 影響 `data/tracker/ledger.json`？→ **否**

---

## 7. 測試與發布驗收指令（Windows PowerShell 5.1）

> 注意：Windows PowerShell 5.1 不支援 `&&`，請分開或以 `; if ($LASTEXITCODE -ne 0) { exit 1 }` 執行：

```powershell
# 1. 殘留防護與靜態區塊守衛
node tests/mutation-leftover-guard.cjs
node scripts/verify-blocks.js

# 2. 新聞市況歸因單元測試 + 全套離線單元與靜態契約測試
node tests/news-digest.cjs
npm.cmd run test:offline

# 3. 主頁四視口 E2E 驗證（自動起停本地測試埠）
node scripts/run-e2e-suite.cjs tests/e2e-home.cjs
node scripts/run-e2e-suite.cjs tests/e2e-anchors.cjs
node scripts/run-e2e-suite.cjs tests/hidden-visibility.mjs
```

---

## 8. 回滾策略

- **觸發條件**：上線後 `/api/news/digest` 回傳非預期錯誤、或 `#/home` 在任一視口出現白屏／水平溢位。
- **回滾方式**：直接 `git revert` 合併提交並推進（或退回上一版 `sw.js` 遞增新號釋出乾淨殼）。因 API 完全保留舊欄位（`topStories`、`narrative`、`themes`）且未動 `ledger.json`，回滾無狀態殘留風險。
