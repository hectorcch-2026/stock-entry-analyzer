# TradingAgents → stock-entry-analyzer：架構分析與移植報告

> 對象倉庫：<https://github.com/TauricResearch/TradingAgents>（v1.0.1）
> 本文回答四件事：**該倉庫是什麼**、**與本專案的差異**、**實際改了什麼**、**風險與驗證**。

---

## 一、先說一個必須澄清的事實

該倉庫的 README 指向 2024 年的論文 *TradingAgents: Multi-Agents LLM Financial Trading Framework*（arXiv:2412.20138），論文描述的是一條 **LangGraph 的多空辯論流水線**：分析師 → 研究員辯論 → 交易員 → 風控 → 基金經理。

**但倉庫裡實際的程式碼不是那個。**

實際的 v1.0.1 是一個 **TypeScript ESM 的終端研究型 agent**：CLI 進入、單一主 agent、可派遣子 agent、把結果寫成 Markdown 報告。它沒有 LangGraph，沒有固定的多空辯論輪次，也沒有論文中那個「風控 → 基金經理」的審批鏈。

這件事決定了移植策略。如果我照論文去實作一條固定流水線，我實作的是一個**倉庫裡不存在**的設計，然後要嘛自己發明細節，要嘛把它硬塞進本專案——兩者都會產生一份「看起來像 TradingAgents、實際上是我想像的 TradingAgents」的東西。

**所以我移植的是程式碼裡真正存在的東西：它的委派（delegation）模型。** 這也是它唯一真正值得移植的核心。

---

## 二、該倉庫的整體架構

### 2.1 目錄結構（實際讀到的）

```
src/
├── agents/          agent 定義與執行
│   ├── agent-file.ts     Markdown+frontmatter 解析（zod 驗證）
│   ├── catalog.ts        載入 defs/、解析工具白名單
│   ├── loop.ts           單一 agent 的執行迴圈
│   ├── prompts.ts        system prompt 組裝
│   └── skill-dir.ts      技能目錄
├── engine/          編排層
│   ├── delegation.ts     ★ 委派模型（本次移植的核心）
│   ├── engine.ts         主迴圈
│   ├── session.ts        會話狀態
│   ├── memory.ts         記憶
│   └── compaction.ts     上下文壓縮
├── tools/           工具定義與註冊
├── compute/         純計算工具（不連網）
├── contracts/       zod schema（工具參數、agent 檔）
├── headless/        CI／腳本模式
└── store/           報告落盤
```

### 2.2 多智能體協作流程

一句話：**一次工具呼叫 → 一個隔離的 agent run → 一份被記錄的報告 → 當作工具結果回傳。**

主 agent 看到的不是「我有 6 個同事」，而是一個叫 `run_agent` 的工具。它決定派誰、寫一段 brief，然後拿到一份文字報告——和它呼叫 `get_quote` 沒有本質差別。

這個設計有四個**硬性約束**，每一個都解決一個具體的失敗模式：

| 約束 | 實作 | 防的是什麼 |
|---|---|---|
| **① 白名單** | `z.enum(names)` | 模型發明一個不存在的研究員，然後「收到」一份它自己幻想出來的報告 |
| **② brief 必須自包含** | `brief: min(10).max(N)`，且子 agent 拿到**全新 context** | 子 agent 不知道上下文卻被當成知道，於是答非所問 |
| **③ 共用資料預算** | 所有 `kind==='data'` 的工具包在同一個 `Semaphore` 裡，**同一批實例**傳給子 agent | 「委派」把 1 次上游請求變成 N 次 → 觸發限流（本專案踩過 Yahoo 403） |
| **④ 單一出口** | `settle()` 把任何 throw 正規化成 outcome，降級成工具錯誤，且只發一次終止事件 | 子 agent 掛掉讓整個請求 500；或事件發兩次讓 UI 卡死 |

另外兩條**不成文但關鍵**的規則：

- **委派不巢狀。** `run_agent` 只加進主 agent 的 `tools()`，子 agent 的 registry 裡永遠沒有它。理由是預算推算要有上界（3 個各派 3 個就是 9 個）。
- **「沒有報告的 run 就是沒有報告，不管它的 status 寫什麼。」** 上游把 `completed`/`capped` 但正文為空的情況改判成 `failed`。這防的是「一份空報告被當成證據引用」。

### 2.3 資料來源與交易決策邏輯

這是我必須直說的部分：**該倉庫幾乎沒有交易決策邏輯。**

它不計算技術指標、不算部位大小、不算盈虧比、不判斷進出場。它做的事情是：給定一個問題，調度 LLM 去查資料、寫一份研究報告。所謂「決策」全部發生在模型腦中，沒有任何可驗證的規則層。

**這正好和本專案相反。** 本專案有 `analyzer`（均線／RSI／MACD／ATR／VCP／收斂）、`gate`（資格漏斗，G1–G8c）、`regime`（市場環境）、完整的買區與停損計算。這些是**可重現、可測試**的規則層。

所以「引入該倉庫的核心能力」不可能是指引入它的決策邏輯——它沒有。只能是引入它的**協作機制**，套在本專案既有的規則層之上。

---

## 三、與本專案的逐項比對

| 維度 | TradingAgents v1.0.1 | stock-entry-analyzer | 能否移植 |
|---|---|---|---|
| 語言／模組 | TypeScript ESM | CommonJS (Node) | ✗ 需改寫（本專案零依賴） |
| 驗證 | zod | 無（手寫守衛） | ✗ 不引入依賴，手寫 ~90 行 |
| Agent 定義格式 | Markdown + frontmatter | 無 | ✔ **完整移植**（格式是真正的使用者價值） |
| 委派模型 | 完整（白名單／隔離／預算／單一出口） | 無 | ✔ **完整移植** |
| 決策邏輯 | 無（全在 LLM） | 完整規則層（gate／analyzer／regime） | — 本專案本來就更強 |
| 資料來源 | 使用者自己的工具 | 行情／SEC／新聞／FRED 已有 | ✔ 包裝既有能力，不重寫 |
| 上下文壓縮 | 有（compaction） | 無 | ✗ 單檔研究用不到（見下） |
| 記憶／會話 | 有（memory／session） | 無 | ✗ 本專案無多輪對話 |
| 報告落盤 | 有（store） | 有（ledger） | — 已有等價機制 |
| LLM 呼叫 | 多輪 + tool calling | 單輪、無 tools | ✔ **新增 `callChat`，不動 `callLlm`** |
| 前端 | 終端機 | Web（ES5） | ✔ 新寫覆蓋層 |

### 為什麼不移植上下文壓縮與記憶

`compaction.ts` 的存在理由是**長會話**：終端裡可能連續問 50 個問題，context 會爆。本專案的研究端點是**單次、單檔、有步數上限（6 步）**的請求，一次請求的 context 天然有界（每次工具結果硬截斷 4000 字）。移植它會引入一套需要維護但永遠不會觸發的邏輯。

記憶同理：沒有跨請求的會話，就沒有東西可記。

**這兩個「不移植」是判斷，不是遺漏。** 理由寫在這裡，是為了讓下一個人知道：如果將來真的做了多輪研究對話，這兩塊就該補上，而現在不做是因為需求不存在，不是因為做不到。

---

## 四、實際改了什麼

### 4.1 新增檔案（7 個模組 + 6 個 agent 定義 + 4 支測試）

| 檔案 | 行數 | 職責 | 為什麼是獨立檔案 |
|---|---|---|---|
| `lib/agents/agent-file.js` | 262 | Markdown+frontmatter 嚴格 parser | 取代 zod。未知鍵／重複鍵一律報錯並指出檔名與行號 |
| `lib/agents/tools.js` | 185 | `defineTool`／參數驗證／schema 生成 | `kind: 'data'\|'core'` 是預算限制器的開關 |
| `lib/agents/research-tools.js` | 410 | 7 個工具，包裝既有能力 | **零新資料抓取邏輯** |
| `lib/agents/loop.js` | 300 | 單 agent 執行迴圈（4 種出口） | 與委派分離，才能單獨測試 |
| `lib/agents/catalog.js` | 118 | 載入 `defs/*.md` | 壞檔必須讓整批失敗，不能靜默跳過 |
| `lib/agents/delegation.js` | 296 | 委派模型（Semaphore／白名單／不巢狀） | 移植的核心 |
| `lib/agents/orchestrator.js` | 340 | 主 agent 編排 + 3 條降級路徑 | 對外只有 `research()` |
| `lib/agents/defs/{technical,fundamental,news,risk,bull,bear}.md` | 29–36 | 6 位研究員的人格與紀律 | **使用者可直接編輯，不需改程式** |
| `public/research.js` | 590 | 研究覆蓋層（ES5） | 見 4.3 |
| `tests/agent-file-unit.cjs` | 255 | 28 項 | 完全離線 |
| `tests/agent-delegation-unit.cjs` | 338 | 14 項 | 完全離線 |
| `tests/agent-orchestrator-unit.cjs` | 360 | 17 項 | 假 LLM，不連網 |
| `tests/research-ui-unit.cjs` | 410 | 29 項 | 純字串／純函式 |
| `tests/e2e-research.cjs` | 240 | 26 項 | 真實瀏覽器（不進 offline） |

### 4.2 修改檔案

| 檔案 | 變更 | 目的 | 影響 |
|---|---|---|---|
| `lib/llm.js` | **+113 行，-0 行**（`callChat` 新函式） | 提供多輪 + tool calling | `callLlm` 一位元組未動 → 6 個既有模組行為不變 |
| `server.js` | +81 行（`GET /api/research`） | 單檔研究端點 | 只新增路由，未改任何既有路由 |
| `public/screen.js` | +47 行（`研究` 按鈕 + `goResearch`） | 從篩選結果點進去 | `.row-btn`［詳情］結構未動 |
| `public/styles.css` | +443 行（`.rs-*` + `.row-btn-2`） | 覆蓋層樣式 | 純新增選擇器 |
| `public/index.html` | +1 行（`<script src="/research.js">`） | 載入模組 | 既有 script 順序未動 |
| `public/sw.js` | +1 資產／版本 → `v1.0.25` | 離線可用 + 避免舊殼 | **必須升版**（見風險 R1） |
| `package.json` | 2 行加測試鏈 | 新測試進回歸 | `test:offline`／`test:all` |

### 4.3 一個關鍵的架構決定：覆蓋層，不是新路由

原本想加 `#/research/:symbol` 一條路由。**放棄了**，原因是本專案已有兩支測試把路由釘死：

- `tests/rrg-unit.cjs` M7 斷言 `<main>` 內**恰好 4 個**檢視容器的開／收共 8 個標記，且不得嵌套。
- `tests/rename-and-move.cjs` E3 要求每個 `data-route` 導航都必須對應到 `showView()` 真的處理過的容器。

加第 5 條路由就必須改這兩支測試的約束條件。**在「引入新能力」的任務裡修改既有測試的驗收條件，是最不該做的事**——它會讓「測試通過」失去意義。

覆蓋層（overlay）是獨立的 `position:fixed` 層，不參與 `showView()`，因此**完全不影響任何既有路由契約**。而且它更符合功能本質：研究是「從某一行點進去、看完關掉」的一次性動作，不是需要書籤與上一頁的頁面。

### 4.4 環境變數

**沒有新增任何環境變數。**

研究功能沿用既有的 LLM 設定（`LLM_BASE_URL`／`LLM_API_KEY`／`LLM_MODEL`，或 `data/llm.json`）。理由：再開一組 `RESEARCH_LLM_*` 只會讓使用者多一個「為什麼我的 key 設了卻沒生效」的來源。

行為由**查詢參數**控制，不落設定檔：

| 參數 | 範圍 | 預設 | 作用 |
|---|---|---|---|
| `symbol` | `^[A-Z0-9.\-^]{1,24}$` | 必填 | 標的 |
| `mode` | `auto\|llm\|rule` | `auto` | `rule`＝不呼叫 LLM |
| `agents` | 1–4 | 3 | 研究員上限 |
| `dataCalls` | 1–8 | 4 | **上游請求上限（防限流）** |
| `budgetMs` | 20000–240000 | 120000 | 牆鐘上限 |
| `refresh` | `1` | — | 清 agent 與資料快取 |

`agents`／`dataCalls` **必須**限縮：不限的話一個 `curl` 就能讓伺服器替它打上百次上游——那正是先前觸發 Yahoo 403 的規模。

---

## 五、相容性風險

### R1（高）舊 Service Worker 會供應沒有 `research.js` 的頁面

**機制**：SW 的 `SHELL_CACHE` 以 `VERSION` 命名。若只加檔案不升版，舊使用者拿到的是**舊 `index.html`**——裡面沒有 `<script src="/research.js">`。於是按鈕有（CSR 的 `screen.js` 可能是新的），功能沒有。

**已做的**：`VERSION` 升到 `v1.0.25`；`screen.js` 的 `goResearch` 有防護，`SA.research` 不存在時提示「請重新整理（Ctrl/Cmd + Shift + R）」。**不讓它靜默失敗**——「點了沒反應」會被當成隨機故障。

**驗證**：`research-ui-unit` A4、A5 兩項斷言。

### R2（高）子 agent 繞過注入的 LLM → 測試偷偷打真 API

**這是移植過程中真實發生的 bug。** `runAgent` 直接用 module 層的 `llm`，忽略 `spec.llm`。主 agent 走注入的假物件，子 agent 走真的 API。

代價是雙重的：**跑一次「離線」測試就會花錢**，而且真正要驗證的編排邏輯有一半沒被假物件覆蓋——測試是綠的，但驗證的東西是假的。

**已修**：`spec.llm` 從 orchestrator → delegation → runAgent 一路貫下來。
**驗證**：`agent-orchestrator-unit` B9（斷言假 LLM 收到 `child` 呼叫）。已實測：把 `spec.llm || llm` 改回 `llm`，B8+B9 同時變紅。

### R3（中）模型省略必填參數 → 整個研究角度靜默失效

**同樣是真實發生的。** `news` 工具宣告 `symbol` 必填。子 agent 的 context 只有 brief，模型「知道」自己在研究 AAPL，卻在呼叫時省略了 `symbol`。工具回「缺少 symbol」——整個消息面角度消失，而報告看起來仍然完整，只是少了一個面向。

**已修**：標的寫進子 agent 的 system prompt（`buildSystem` 的 `subject` 槽），而不是在 7 個工具裡各補一次預設值（那是把同一個猜測抄 7 遍）。
**驗證**：B8。

### R4（中）工具簽名／回傳形狀寫錯 → 看起來像「沒資料」

`news` 工具上**連續踩了三個**都不會崩潰的坑：

1. `getNews(symbol, opts)` → 實際是 `getNews({symbol, limit})`
2. 清單在 `res.news` → 不是 `res.items`
3. （即 R3）

三者的症狀完全相同（「缺少 symbol」或「沒有抓到新聞」），所以必須**分開斷言**，否則修好一個仍看到同一個訊息，會誤以為沒修好。

**驗證**：`A4`（直接打真實 `newsHub`，斷言 `count > 0` 且每則有 `tier`）。已實測：把簽名改回去，A4 變紅。

### R5（中）上游限流

這是本專案踩過的坑（Yahoo 403）。多 agent 天生會放大請求數。

**已做的三層防護**：① 端點**只接受單檔**，成本天然有界；② `dataCalls` 夾在 1–8；③ 所有 `data` 工具共用**一個** `Semaphore`，**同一批實例**傳給子 agent。

**驗證**：`agent-delegation-unit` B 段斷言峰值併發 ≤ 上限**且** ≥ 上限（上限沒生效或形同虛設都會被抓）。

### R6（低）前端 ES5 純度

全站前端是 ES5。新檔案若用了箭頭函式／`let`／樣板字串，在舊 WebView 會**整檔語法錯誤**（不是局部失效）。

**驗證**：`research-ui-unit` D1 逐行掃描（排除註解）。

### R7（低）XSS：研究報告是不可信的模型輸出

`renderText` 會把報告轉成 HTML。轉義順序一旦顛倒（先換 `**` 再 `esc`），模型輸出裡的 `<img onerror=…>` 就會帶著真標籤出去。

**已做的**：只支援標題與粗體，**不做連結／表格／程式碼區塊**——支援越多越接近「自己寫一個 markdown parser」，而那個 parser 的每個邊界都是一個注入面。
**驗證**：E2／E3／E9／E10。已實測：把 `esc(text)` 改成 `text`（經典錯誤順序），四項同時變紅。

### R8（低）`isFinite(null) === true`

本專案最危險的守衛 bug。所有新程式碼一律用 `const num = (v) => (Number.isFinite(v) ? v : null)`。

---

## 六、驗證方式

### 執行

```bash
npm run test:agents        # 4 支新測試（88 項，完全離線）
npm run test:offline       # 完整回歸（含既有 18 個區塊）
node tests/e2e-research.cjs # 真實瀏覽器（需先起伺服器 + 可用 LLM）
```

### 三層驗證的理由

| 層 | 證明什麼 | 速度 |
|---|---|---|
| **單元（88 項）** | 接線、轉義、預算、降級**邏輯**正確 | 秒級 |
| **真實 API** | 資料層真的通（`news`／`statements`／`quote`） | 30 秒 |
| **瀏覽器（26 項）** | 版面、字級、手機、焦點**真的畫得出來** | 1 分鐘 |

三層不可互相取代。單元測試證明「邏輯對」，但證明不了「`news` 這個工具真的抓得到新聞」——那是 R4 那一整類 bug 的來源。瀏覽器測試證明「畫得出來」，但證明不了「轉義正確」——畫面上一段被執行掉的 `<script>` 是看不見的。

### 已實測的關鍵數字

```
agent-file-unit          28 / 0
agent-delegation-unit    14 / 0
agent-orchestrator-unit  17 / 0
research-ui-unit         29 / 0
e2e-research             26 / 0   （真實瀏覽器，0 個 JS 錯誤）
npm run test:offline     EXITCODE=0
```

真實端到端（`mode=auto&agents=3&dataCalls=4`，AAPL）：29.7 秒、2384 字報告、3 位研究員**全部 completed**、**所有工具呼叫成功**、`total_tokens: 16542`。

### 變異驗證（證明測試會失敗）

一個永遠不會失敗的測試比沒有測試更糟——它訓練人忽略紅色。以下每一項都實測「刻意弄壞 → 測試變紅 → 還原 → 變綠」：

| 變異 | 變紅的測試 |
|---|---|
| 拿掉 reduced-motion 的 `.rs-spinner` 區塊 | C4 |
| `renderText` 的段落不轉義 | E2、E3 |
| `esc` 與粗體替換順序顛倒 | E2、E3、E9、E10 |
| `spec.llm || llm` → `llm` | B8、B9 |
| `getNews({symbol})` → `getNews(symbol, …)` | A4 |

### 線上部署驗證（只用唯讀端點）

部署後以**不會觸發任何工作或通知**的端點確認，共四項：

```bash
B=https://stock-entry-analyzer.onrender.com

curl -s "$B/api/health"                    # 200  271 B
curl -s -o /dev/null -w '%{http_code}\n' "$B/research.js"    # 200  22891 B
curl -s "$B/" | grep -c 'research\.js'    # 1
curl -s "$B/sw.js" | grep -oE "VERSION = '[^']+'"           # v1.0.25
curl -s "$B/api/research?symbol=AAPL&mode=rule&agents=1&dataCalls=1"
```

| 檢查 | 結果 |
|---|---|
| `/api/health` | 200，`llm.configured: true`、`telegram: true` |
| `/research.js` | 200，`text/javascript`，22.9 KB |
| `/` 的 `<script src>` 清單 | `research.js` 出現 **1 次**，且是**最後一個**（排在 `stock-fin.js` 之後） |
| `sw.js` 的 `VERSION` | 已是 `v1.0.25` → R1 的換版確實生效 |
| `/api/research?mode=rule` | 200，**8 ms**，`llmUsage: null`，`subagentsStarted: 0` |

最後一項是關鍵：`ruleLayer.quote` 回傳完整資料（AAPL 355.83、score 63.9、`verdict: 偏多，等回檔`、`riskReward: 1.74`），而 `research` 是**空陣列**、`answer` 是**空字串**。

這正是設計要的行為——**規則層有資料就給資料，模型沒跑就不假造一段報告**。如果 `mode=rule` 也回一份看起來合理的文字，那就代表某處偷偷呼叫了 LLM，而使用者無從分辨。

> 依專案既有約定，部署驗證**絕不使用** `?notify=1` 或 `?run=1`——那會真的發 Telegram 訊息或觸發排程，把「確認部署」變成「製造副作用」。

---

## 七、介面與使用

### 端點

```
GET /api/research?symbol=AAPL&mode=auto&agents=3&dataCalls=4
```

**一律 200**，即使 `mode` 是 `rule`。「LLM 不可用」不是錯誤狀態——規則層資料本身是有效回應，只是內容較少。用 5xx 表示會讓前端把可用資料當失敗丟掉。

唯一非 200 的情況是 `AgentFileError`（400/500 + `AGENT_CONFIG`，訊息含**檔名與行號**）——那是設定寫壞了，使用者需要知道去改檔案，而不是「稍後再試」。

### 編輯研究員

新增或修改研究員**不需要碰程式**：

```markdown
---
name: technical
label: 技術面研究
description: 負責均線結構、量價關係、關鍵價位與型態。（≥10 字，模型靠它決定何時找你）
tier: deep          # deep | quick（影響時間預算）
tools: [quote, price_history, market_regime]
steps: 6            # 1–40
---
你是技術面研究員。你只回答「價格結構現在處於什麼狀態」……
```

`AGENTS_DIR` 環境變數可整體替換內建定義（**整批替換，不合併**）。

**未知鍵、重複鍵、語法錯誤一律報錯並指出檔名與行號，絕不猜。** 理由：一個被靜默忽略的 `tool:` 錯字，會產生一個**沒有任何工具、卻照樣寫出一份看起來正常的報告**的研究員——那份報告完全來自模型記憶。

---

## 八、明確的邊界

以下是我**刻意沒做**的，理由一併列出，避免下一個人以為是遺漏：

| 沒做 | 理由 |
|---|---|
| 多空辯論流水線 | 該倉庫的程式碼裡沒有（只有論文中提到）。硬做就是發明設計 |
| 上下文壓縮（compaction） | 單次請求天然有界（每次工具結果硬截斷 4000 字） |
| 記憶／會話 | 沒有跨請求的會話，沒有東西可記 |
| 批次研究整份名單 | 會回到 R5 的限流規模。一次一檔是設計，不是限制 |
| 連結／表格／程式碼區塊渲染 | 每個都增加 markdown parser 的注入面，而收益只是裝飾 |
| 新增環境變數 | 沿用既有 LLM 設定，少一個「設了卻沒生效」的來源 |
| 改既有測試的驗收條件 | 引入新能力時放寬既有測試，會讓「通過」失去意義 |

最後一條值得再說一次。這次移植過程中，我三次遇到「要不要改測試」的岔路（新增路由、加欄位、加按鈕），三次都選擇**改自己的設計**而不是改測試。那三處的代價分別是：多寫一個覆蓋層、多用一個 `<td>`、多一個 class。**這個代價遠低於讓既有測試的意義變薄。**
