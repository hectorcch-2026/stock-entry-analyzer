# 功能名稱：資料新鮮度與降級狀態指示燈（Freshness & Degradation Indicator）

- **狀態**：**已核准・開工中**（G0 = Go，2026-12-05 06:29 HKT 簽核；T2 → T3 → T4 執行中，完成後停在 G1）
- **分支名稱**：`feat/freshness-indicator`
- **提案來源**：`第一輪試跑 Pilot Run` 構思提案 #1（任務板 `rphSzK`），擁有者於 2026-12-05 拍板 **Go**
- **撰寫角色**：角色零（Feature Architect）
- **撰寫日期**：2026-12-05
- **對帳基準**：線上 `main` @ `6f2fe70`（`/api/health.commit`，2026-12-05 06:16 HKT 實測）
- **前置排查**：`reports/2026-12-05-T0-排程與推播排查.md`（§1.1 與 §3.2 的推播實況取自該報告）
- **擁有者確認（G0）**：2026-12-05 / 浩　☑ Go　☐ No-Go　（簽核項 G0-1～G0-7 見 §9 的「結論」欄）

---

## 1. 目標與背景

### 1.1 問題

網站目前**從不告訴使用者「這份資料是什麼時候的」**。2026-12-05 巡檢的真實證據（皆為線上 `https://stock-entry-analyzer.onrender.com` 實測）：

| 訊號 | 線上實測值 | 使用者看得到嗎 |
| :--- | :--- | :--- |
| 帳本最後更新 | `ledger.updatedAt = 2026-12-04T21:46:18Z` | ❌ |
| 今日排程是否已跑 | `job.lastRunKey = 2026-12-04`、`job.pendingPickDates = []` | ❌ |
| 推播心跳 | `notifier.sentToday = false`、`notifier.lastSent.date = 2026-11-28`（**7 天前**） | ❌ |
| 服務版本 / 出網狀態 | `commit = 6f2fe70`、`telegram = true`、`llm.configured = true` | ❌（只有 `#statusDot` 的「就緒」） |
| 排程是否會自動跑 | `schedule.inProcessCron = true`（`/api/picks?preview=1`） | ❌ |
| 上游取數失敗 | 選股 500 檔中 `取數失敗 2 檔` | ⚠️ 只在統計文字的一行 |

**為什麼現況不可接受**：資料真的變舊、推播真的壞掉的那天，畫面看起來跟正常一模一樣，所有人照樣拿舊名單做決定。這與本專案第七條紅線「無證據不結案」是同一類問題——**沒有證據，是因為沒有地方看得見證據**。

**本輪已證實這不是假想情境**：T0 排查確認推送已連續 7 天失敗，且排程每 30 分鐘都在嘗試（`inProcessCron = true`、`lastRunAt` 為取證前 30 分鐘）——**系統裡卻沒有任何一個欄位能指出原因**。詳見 `reports/2026-12-05-T0-排程與推播排查.md`。

### 1.2 目標

在頁首常駐一枚狀態晶片，一眼回答「資料新不新、排程跑沒跑、推播活不活」，點開可看細節。

### 1.3 設計原則

1. **不得造成假安心**：資料還沒到時顯示灰色「檢查中」，**禁止預設綠色**。
2. **不新增後端負擔**：只讀既有兩支端點，不新增 API、不新增外部數據源、不用定時輪詢。
3. **不破壞既有護欄**：`verify-blocks.js` 必須維持 **43 / 63**。
4. **降級必須可診斷**：任一列取不到值時顯示「無法取得」與原因，不得留空。
5. **不得與 `#statusDot` 混淆**：`#statusDot` 的語意是「連線／載入狀態」（由 `common.js` 控制，class 為 `.dot.ok/.busy/.err`），晶片是「資料新鮮度」。兩者相鄰但不同義，**不得共用同一個 DOM 節點或 class**；色彩沿用既有語意（`.dot.ok` 用 `--down`、`.dot.err` 用 `--up`、`.dot.busy` 用 `#f59e0b`），不新增色票。

---

## 2. 明確不做（Non-Goals）

- 這次**不包含**：推播失敗原因（`notify.error`）的持久化與展示——目前該欄位只存在於當次 `/api/tracker` 回應中，`/api/tracker/status` 沒有；要做的話屬角色三的後端變更，另開規格（T0 報告 §4.1 已論證其必要性，見 §9 Q6）。
- 這次**不包含**：新增 `/api/freshness` 之類的聚合端點（前端兩支既有端點並行取即可）。
- 這次**不包含**：納入美股／港股假日表的「交易日」精算。本規格以**自然日差**近似，並在文案上避免承諾「第 N 個交易日」。
- 這次**不改動**：`server.js`、`lib/*`、`data/tracker/ledger.json`、`scripts/verify-blocks.js` 的基準數字、`docs/ui-redesign-five-modules.md`、`render.yaml`。
- 這次**不做**：Web Push / 站內通知中心 / 歷史趨勢圖。晶片只回答「現在」。

---

## 3. 使用情境與驗收標準（DoD）

### 3.1 操作流程

1. 使用者開啟任一頁 → 頁首 `.topbar-meta` 出現狀態晶片（**先以灰色「檢查中」著色，不閃綠色**）。
2. 前端並行請求 `/api/health` 與 `/api/tracker/status`（各 8 秒 timeout）→ 依 §4.3 規則算出狀態 → 晶片變色並顯示「資料 MM-DD」。
3. 使用者點晶片 → 展開面板，四列：資料截止／排程／推播／服務；再點一次、按 `Esc`、或點面板外即收起。
4. 使用者按面板底「重新檢查」→ 60 秒內僅允許一次，第二次按鈕變灰並提示剩餘秒數。
5. 使用者切到別的 App 再切回來（`visibilitychange`）且距上次檢查 ≥ 10 分鐘 → 自動重取一次。

### 3.2 狀態機（三段 + 未知）

| 狀態 | 判定條件（全部以 HK 時間計） | 顏色 | 晶片文字 |
| :--- | :--- | :--- | :--- |
| **未知 Unknown** | 首屏尚未取得任何回應 | 灰 | `檢查中` |
| **正常 Healthy** | `health.ok === true` **且** `ledger.updatedAt` 距今 ≤ 24h **且** `pendingPickDates.length === 0` **且** `lastSent` 距今 ≤ 72h | 綠 | `資料 MM-DD · 正常` |
| **延遲 Stale** | 未達「降級」，但滿足任一：`updatedAt` 距今 24–72h；或 `pendingPickDates.length > 0`；或 `lastSent` 距今 > 72h（含從未發送）；或 `telegram`／`llm.configured` 有一項為 false | 黃 | `資料 MM-DD · 延遲` |
| **降級 Degraded** | 任一：`/api/health` HTTP ≠ 200 或 `health.ok !== true`；或 `updatedAt` 距今 > 72h；或兩支端點皆失敗 | 紅 | `無法確認 · 降級` |

**規則細節**

- 只要**一支**端點失敗、另一支成功 → 仍可判定但不得為綠色；失敗那一列顯示「無法取得」，整體降一級（綠→黃、黃→紅）。
- 兩支都失敗 → 紅，晶片文字 `無法確認 · 降級`，面板四列全部「無法取得（連線失敗）」。
- 沒有任何時間戳可比對時（`updatedAt` 不存在）→ 黃，不得綠。
- **`lastRunKey` 不可當成「今天跑過」**：它是「**推介日**」＝最近已收盤交易日（週末會回退到週五，見 `lib/scheduler.js:51–69`）。面板文案固定寫「名單日 12-04」，禁止寫成「今日 06:00 已執行」。
- **今天的線上實況代入本規則**：`updatedAt` = 12-05 05:46（≈0.3 天，合格）、`pendingPickDates = []`（合格）、但 `lastSent = 11-28`（7 天 > 72h）→ **應顯示黃「延遲」**。也就是說，這枚晶片一上線就會把本輪巡檢發現的推播靜默問題直接顯示出來。這是驗收時的重點對帳案例。

### 3.3 四視口預期表現

| 視口 | 晶片 | 展開面板 | 需特別注意 |
| :--- | :--- | :--- | :--- |
| **1440px**（桌面） | 圓點 + `資料 MM-DD · 正常` + ▾ | 絕對定位卡片，寬 340px，貼齊晶片右緣，距 topbar 下緣 8px | 不得遮住 `.main-nav` 任何導覽項（現有 7 項 + 1 隱藏詳情項，`index.html:58–67`）；`z-index` 高於 `#pulseBar`（sticky，`index.html:94`） |
| **1180px**（窄桌機） | 圓點 + `MM-DD`（省略「資料」「正常」字樣，狀態詞由 `aria-label` 提供） | 同上，寬 320px，右緣對齊 `.topbar-inner` 內緣，不得溢出視口 | 導覽已 7 項，晶片**不得**把 nav 擠成兩行；不足時只縮晶片，不縮 nav |
| **820px**（平板） | 僅圓點（觸控區 44×44px），文字隱藏 | 面板改為 `position: fixed`，top 貼 topbar 下緣、左右各 16px、最大高 70vh，內部可滾動 | 面板開啟時鎖背景滾動（`overflow: hidden` 加在 `body`） |
| **390px**（手機） | 僅圓點（44×44px），放在 `.topbar-meta` 既有 `#statusDot` 左側（`index.html:69–72`） | 底部抽屜（bottom sheet）：從底部升起，圓角上緣、最大高 80vh、`safe-area-inset-bottom` 留白 | **無水平溢位**（`document.documentElement.scrollWidth <= 390`）；單手可關閉（點遮罩或下滑把手） |

> 斷點對帳：`styles.css` 現有 `@media (max-width: 1180px)`、`(max-width: 820px)`、`(max-width: 640px)`、`(max-width: 560px)`、`(min-width: 1181px)`。**390px 落在 640/560 兩層內**，不新增 390px 專屬斷點，只在既有層內加 `.freshness-*` 規則。

### 3.4 DoD 勾選清單

- [ ] 1440 / 1180 / 820 / 390 四視口顯示與操作正常，手機端 `overflowX = 0`
- [ ] 狀態機六個測資（§7.1）全部通過
- [ ] 任一 / 兩支端點失敗時有明確錯誤態（「無法取得」），**不得**顯示綠色或空白
- [ ] 首屏預設為灰色「檢查中」，不得先閃綠色
- [ ] 晶片與面板**不含任何 `<h2>` / `<h3>`**（見 §6 硬約束）
- [ ] `node scripts/verify-blocks.js` → **43 / 63**（`viewRrg = 6`）不變
- [ ] `npm.cmd run test:offline` 全綠（含新增 `tests/freshness-unit.cjs`）
- [ ] `node scripts/run-e2e-suite.cjs` 全綠（4 視口）
- [ ] 專案無新增 runtime 依賴、前端維持原生 ES5
- [ ] 線上實測：晶片對今日資料顯示黃「延遲」（因 `lastSent` 已 7 天），與 §3.2 推導一致
- [ ] 納入角色一巡檢清單：每次巡檢截圖晶片狀態

---

## 4. API / 資料契約

### 4.1 Endpoint（沿用既有兩支，**不新增**）

```text
GET /api/health
GET /api/tracker/status
```

| 名稱 | 類型 | 必填 | 說明 |
| :--- | :--- | :--- | :--- |
| （無參數） | — | — | 兩支皆為唯讀端點，不觸發任何計算，不需 token |

> ⚠️ `/api/tracker`（不帶 `preview=1`）會觸發 `dailyRun`，**禁止**在晶片中使用；只用 `/api/tracker/status`。

### 4.2 使用到的欄位（2026-12-05 06:16 HKT 線上實測）

`/api/health`（HTTP 200）

```json
{
  "ok": true,
  "service": "stock-entry-analyzer",
  "commit": "6f2fe70",
  "branch": "main",
  "startedAt": 1796421220888,
  "uptimeSec": 1366,
  "telegram": true,
  "llm": { "configured": true, "source": "env", "model": "DeepSeek-V4.1-flash" }
}
```

`/api/tracker/status`（HTTP 200）

```json
{
  "ok": true,
  "job": {
    "lastRunAt": 1796420778790,
    "lastRunKey": "2026-12-04",
    "lastDurationMs": 524,
    "pendingPickDates": [],
    "availablePickDates": ["2026-12-04", "2026-12-03", "..."]
  },
  "ledger": {
    "records": 14, "open": 12, "settled": 2,
    "processedPickDates": 7,
    "persistent": true,
    "updatedAt": "2026-12-04T21:46:18.790Z"
  },
  "notifier": {
    "enabled": true, "configured": true,
    "today": "2026-12-05",
    "sentToday": false,
    "lastSent": { "date": "2026-11-28", "at": "2026-11-27T18:04:02.781Z",
                  "messages": 1, "charts": 1 }
  }
}
```

**欄位用途對照**

| 顯示列 | 來源欄位 | 說明 |
| :--- | :--- | :--- |
| 資料截止 | `ledger.updatedAt` | 帳本最後寫入時間（ISO 8601，UTC）；顯示轉 HK |
| 排程 | `job.lastRunKey`、`job.lastRunAt`、`job.pendingPickDates` | `lastRunKey` 是**推介日 key（最近已收盤交易日）**，不是日曆日——文案必須寫「名單日」而非「今天跑過」 |
| 推播 | `notifier.sentToday`、`notifier.lastSent.date`、`notifier.enabled`、`notifier.configured` | 只顯示「幾天前」，不推測失敗原因 |
| 服務 | `health.commit`（取前 7 碼）、`health.uptimeSec`、`health.telegram`、`health.llm.configured` | `commit` 用來對帳「線上是不是最新版」 |

### 4.3 上游失敗時的降級行為

| 情境 | 行為 | 前端顯示 |
| :--- | :--- | :--- |
| 端點 HTTP 5xx / 502（Render 部署中） | 該支視為失敗，`Promise.allSettled` 不讓另一支陪葬 | 對應列「無法取得（HTTP 502）」 |
| 請求超時（> 8s） | `AbortController` 中止 | 對應列「無法取得（逾時）」 |
| 網路斷線 / 離線 | fetch reject | 對應列「無法取得（離線）」 |
| JSON 解析失敗 / 欄位缺漏 | 缺的欄位視為 `null`，**不**用 0 或今天補 | 「—」＋該列灰字「欄位缺失」 |
| `ledger.persistent !== true` | 視為降級（Render 磁碟沒掛上，資料隨時會消失） | 紅，服務列標「持久化異常」 |
| 快取（sessionStorage）命中但超過 10 分鐘 | 先以快取著色，5 秒內背景刷新；刷新失敗保留舊值並在各列標「上次檢查 HH:MM」 | 晶片右上角加一個小「·」表示非即時 |

> **紅線**：任何失敗都必須可診斷（顯示原因字串），不得靜默留白或錯算成「正常」。

---

## 5. 檔案分工（支撐紅線 1 單寫入者原則）

| 角色 | 檔案 | 變更內容 |
| :--- | :--- | :--- |
| 角色二（前端） | `public/index.html` | 在 `.topbar-meta` 內、`#statusDot` **之前**插入 `#freshnessChip` 空殼（一個 `<button>` + 一個面板 `<div role="dialog">`）；**不得**改動 `#statusDot` / `#statusText`（既有語意為「連線／載入狀態」，由 `common.js:117` 的 `showOfflineBar` 體系控制），也不得改動任何 `#viewXxx` 容器 |
| 角色二（前端） | `public/freshness.js`（**新檔**） | ES5 IIFE，掛 `window.Freshness`；輸出純函式 `evaluate(snapshot, now)` 供單元測試注入時間（無 DOM 依賴） |
| 角色二（前端） | `public/styles.css` | `.freshness-*` 樣式與四斷點；顏色**只能**用 `:root` 既有變數：`--down`（綠・正常）、`--warn`（琥珀・延遲）、`--up`（紅・降級）、`--text-3`（灰・未知）、`--warn-soft`（面板底色）。**不得寫死新色票**（本 repo 沒有 `--ok` / `--danger` 這兩個變數） |
| 角色三（後端） | — | **無變更**（本規格不新增 API、不改 `server.js`） |
| 角色四（發布） | `public/sw.js` | `SHELL_ASSETS` 增加 `/freshness.js`；`VERSION` `v1.0.66` → `v1.0.67`（見 §6） |
| 角色四（發布） | `scripts/verify-blocks.js` | **不改**：不新增 H2/H3，基準維持 43 / 63 |
| 角色三（測試） | `tests/freshness-unit.cjs`（**新檔**） | §7.1 六個狀態測資 + 四視口無關的純函式邊界（缺欄位、null、時區） |
| 角色四（測試） | `tests/e2e-freshness.cjs`（**新檔**） | 四視口：晶片可見、點開面板、`Esc` 關閉、390px 無水平溢位、Console 無錯誤 |

> 並行開發時，`public/index.html` 與 `public/styles.css` 同一時間僅能有一個角色修改；Backlog 中的其他前端提案**不得**與本功能並行改同一個檔案。

---

## 6. 護欄同步項目

- [ ] **新增 H2/H3 功能塊？→ 否（硬約束）**
  - 晶片與面板一律使用 `<div>` / `<span>` / `<p>` / `<button>`；**連「只有 `—` 的佔位 `<h2>`」都不行**。
  - 技術註記（給審核者對帳用）：`verify-blocks.js` 只掃 `<div id="viewXxx">` 容器內部的標題，晶片位於 `header.topbar`（視圖之外），因此**即使加了 `<h2>` 也不會改變 43/63**。
    2026-12-05 06:24 複驗：以暫存副本在 `.topbar-meta` 注入 `<h2>測試晶片</h2><h3>測試子標題</h3>`，執行 `node scripts/verify-blocks.js <temp>/probe-index.html` → **總區塊 63（基準 63）通過**。原 repo 未受影響（`node scripts/verify-blocks.js` → 43 / 63，`viewRrg 6/5 OK`）。
    既然如此為何仍禁止？兩個理由：① 標題層級是語意，`<h2>` 代表「頁面區塊」，狀態晶片不是區塊，用 `<h2>` 會讓螢幕閱讀器的目錄多一條假段落；② 若日後有人把晶片搬進 `#daily-digest` 或任何 `#viewXxx`，加過 `<h2>` 就會立刻觸發基準漂移。禁止是為了不留下這個坑。
  - 面板的視覺標題用 `<p class="fp-title">`＋`aria-labelledby` 指向它，不用 `<h2>`。
- [ ] **新增靜態資產？→ 是**：`public/freshness.js`
  - `public/sw.js` 的 `SHELL_ASSETS` 必須加入 `/freshness.js`（否則離線時晶片永遠「檢查中」）。
  - `VERSION` **必須遞增**：`v1.0.66` → `v1.0.67`（紅線 4：前端改動必升版）。
- [ ] **新增暴露給瀏覽器的模組？→ 否**：`freshness.js` 是 `public/` 下的靜態資產，不走 `server.js` 的 `LIB_STATIC_ALLOW`。
- [ ] **新增外部數據源？→ 否**：只用自家兩支端點。
- [ ] **影響 `data/tracker/ledger.json`？→ 否**：純讀，無寫入、無格式變更。
- [ ] **是否新增 runtime 依賴？→ 否**：無 npm 套件、無打包器，維持原生 ES5。

---

## 7. 測試要求（紅線 6）

### 7.1 狀態機測資（`tests/freshness-unit.cjs`，注入 `now = 2026-12-05T06:00:00+08:00`）

| # | health | updatedAt 距今 | pendingPickDates | lastSent 距今 | 期望狀態 | 備註 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 1 | ok | 0.3 天 | `[]` | 0.3 天 | `healthy`（綠） | 全綠基準 |
| 2 | ok | 0.3 天 | `["2026-12-04"]` | 0.3 天 | `stale`（黃） | 名單未併入帳本 |
| 3 | ok | 0.3 天 | `[]` | **7 天** | `stale`（黃） | **今日線上實況**（`lastSent=11-28`） |
| 4 | ok | **4 天** | `[]` | 0.3 天 | `degraded`（紅） | 資料過期 |
| 5 | `ok:false` / HTTP 500 | — | — | — | `degraded`（紅） | 服務掛 |
| 6 | 一支失敗（另一支正常） | 0.3 天 | `[]` | 0.3 天 | 不得為 `healthy` | 降一級 |

### 7.2 驗收指令（角色四閘門）

**開工前基線（2026-12-05 06:24 實測）**：`node scripts/verify-blocks.js` → `viewRrg 6/5 OK`、合計 `43 / 20`、總區塊 `63`、**通過**。T4 以此為比對基準；`test:offline` 與 `run-e2e-suite` 今日未執行（耗時長），T4 必須實跑。

```text
node tests/mutation-leftover-guard.cjs     → PASS
node scripts/verify-blocks.js              → 43 / 63（viewRrg = 6）
npm.cmd run test:offline                   → 全綠（含 freshness-unit）
node scripts/run-e2e-suite.cjs             → 全綠（4 視口）
```

### 7.3 人工驗收（角色一，部署後）

- 1440 / 1180 / 820 / 390 各截一張晶片圖與一張展開圖。
- 對帳 §3.2 的「今日實況」案例：晶片應為**黃「延遲」**且面板推播列顯示「2026-11-28（7 天前）」。

---

## 8. 回滾策略

- **觸發條件**：上線後出現 P0/P1（頁面白屏、`verify-blocks` 由 43 掉下、Console 紅字、晶片顯示與實際不符且引導錯誤決策）。
- **回滾方式**：`git revert <merge-commit>`（單一 commit 即可完整回滾；`freshness.js` 為獨立檔案，`index.html` 只增不改）。
- **版本處理**：回滾後 `public/sw.js` 的 `VERSION` **需要再 +1**（`v1.0.68`），否則已快取 `v1.0.67` 的使用者仍會載到含晶片的 shell。
- **影響面控制**：不回滾任何既有 H2/H3 區塊（本功能未新增，故回滾後仍為 43/63）。
- **`ledger.json` 保護**：本功能只讀不寫，回滾無資料風險；無需備份、無需遷移。
- **可選開關**：若希望「先上線但預設隱藏」，可用 `?freshness=0` 或 `localStorage.freshnessOff = '1'` 短路渲染；**預設應為開啟**（否則等於沒做）。

---

## 9. 待決問題（G0 已全部裁決，2026-12-05）

| # | 問題 | 影響 | 決策者 | 結論（G0） |
| :--- | :--- | :--- | :--- | :--- |
| 1 | 推播心跳門檻 72h 是否合適？線上現況已 7 天 → 晶片會一直顯示「延遲」 | 若門檻太鬆，真正的壞掉不會被看見；太緊則天天黃燈、使用者麻木 | 專案擁有者 | **裁決：72h**（G0-2）。實作取 `HEARTBEAT_H = 72`；推播修好後若想收緊回 24h，改一個常數即可，不需改結構 |
| 2 | 「交易日」要不要引入美股／港股假日表？ | 自然日近似在長假（如聖誕連假）會誤報「降級」 | 專案擁有者 | **裁決：不引入**（G0-4）。維持自然日差，文案一律寫「N 天前」不寫「N 個交易日」；長假前由角色一手動觀察一次 |
| 3 | 是否要把 `notifier` 的 `lastError` 持久化到 `notify-state.json` 並在晶片顯示？ | 這是本輪「推播 7 天沒發」的根因所在；不做就只能看到「幾天前」 | 專案擁有者 | **裁決：不納入本分支**（G0-5）。連同 T0 推播修復與 `render.yaml` 補宣告 `ENABLE_INPROCESS_CRON=1`，另開 P1 Backlog，本分支零後端改動 |
| 4 | 晶片是否也要顯示「取數失敗率」（選股 500 檔中 2 檔失敗）？ | 目前該數字只在選股頁統計文字裡；要上晶片需新增欄位 | 專案擁有者 | **裁決：不顯示**（G0-6）。`/api/tracker/status` 沒有此欄位，硬做要多一次篩選請求，違反設計原則 2 |
| 5 | `topbar` 在 820 / 390 只有圓點時，是否會與 `#statusDot` 混淆？ | 兩顆圓點相鄰，語意不同（連線狀態 vs 資料新鮮度） | 角色二（實作時給出視覺區隔方案） | **實作方案**：晶片圓點 9px＋2px `--surface` 描邊（`box-shadow: 0 0 0 2px var(--surface)`），`#statusDot` 維持 7px 實心無描邊；晶片可點、有 `aria-label`，`#statusDot` 不可點。兩者**不共用 class** |
| 6 | T0 已證實推播連續 7 天失敗，但本規格只能顯示「7 天前」、說不出原因（`notify-state.json` 無 `lastAttemptAt` / `lastError`） | 晶片上線後使用者仍只知道「壞了」、「不知為何壞」，得回頭翻報告 | 專案擁有者 | **裁決：本次只顯示天數**（併入 G0-5）。`lastError` 持久化列入同一個 P1 Backlog，不進本分支 |
| 7 | `ENABLE_INPROCESS_CRON=1` 只存在於 Render Dashboard，未寫進 `render.yaml` | 服務若用 Blueprint 重建，「每日推送」會靜默退化為「有人開頁才推」 | 專案擁有者／角色四 | **裁決：另開 P1 Backlog**（G0-5）。屬基礎設施宣告，與本功能無關，強行同分支會讓回滾粒度變粗 |

> **G0-7（推播現象）尚待擁有者回填**：`完全沒收到` → T0 走分支 A（送不出去）；`有收到且重複多次` → 分支 B（狀態寫不回）。此題只影響 P1 的 T0 修復方向，**不阻塞本分支**。


---

## 附錄 A：與本輪修復的關係

本規格**不修改** `scripts/verify-blocks.js`（該檔已於 `6f2fe70` 修好切分邊界，`viewRrg` 由 7 回到 6、合計回到 43/63）。本功能只需在驗收時重跑它證明未破壞基準即可。

## 附錄 B：驗收對帳範例（今日線上資料）

```text
updatedAt           2026-12-04T21:46:18Z  → 距今 ≈ 8.5 小時  → 合格（≤24h）
pendingPickDates    []                    → 合格（無待併入名單）
lastSent.date       2026-11-28            → 距今 7 天        → 超標（>72h）
health.ok           true                  → 合格
inProcessCron       true                  → 排程每 30 分鐘在跑（排除「沒觸發」）
⇒ 狀態判定：stale（黃「延遲」），推播列顯示「2026-11-28（7 天前）」
```

---

## 10. 實作偏離記錄（G0 後，T2–T4 執行期間）

> 規格凍結後只允許「因事實而修正」。每一條偏離都必須寫出**為什麼原本的
> 寫法不成立**，而不是「實作比較方便」。

| # | 規格原寫法 | 實作改為 | 為什麼 |
| :-- | :--- | :--- | :--- |
| D1 | §5 要求晶片與面板都插入 `.topbar-meta` 內 | 晶片留在 `.topbar-meta`；**面板與遮罩移到 `</header>` 之後（body 層級）** | `.topbar` 有 `backdrop-filter: saturate(1.6) blur(10px)`。依 CSS 規範，非 `none` 的 `backdrop-filter` 會讓該元素成為 `position: fixed` 後代的**包含區塊**。面板若留在 topbar 內，820px 以下的 `bottom: 0` 指的是「topbar 底部」而非「視窗底部」，手機抽屜會變成頁首下方一條細縫。桌面預覽完全看不出來（E2E 已用 `Math.abs(panel.bottom - innerHeight) <= 2` 鎖住）。代價是面板座標改由 JS 依晶片矩形計算（`place()`），換來 1180 以下不溢出視口的可控性 |
| D2 | §7.1 只列 `tests/freshness-unit.cjs`（角色三） | 拆成 `tests/freshness-contract.cjs`（T2，鎖端點欄位與「status 無副作用」）與 `tests/freshness-unit.cjs`（狀態機） | T2 在 T3 之前執行，而狀態機的 `evaluate()` 屬 T3 產出的 `public/freshness.js`。若合成一支，T2 當下必然紅。拆分後 T2 可獨立驗證後端契約，T3 完成後單元測試自動接上，兩者都進 `test:offline` 鏈 |
| D3 | §4.2 範例中 `health.commit`、`job.lastRunKey`、`ledger.updatedAt` 皆有值 | 契約測試改為「欄位存在 且（`null` 或合法格式）」 | 本機 `node server.js` 的 `commit` 為 `null`、空帳本的 `updatedAt` 為 `null`、未跑過 job 的 `lastRunKey` 為 `null`。這些是合法狀態，不是契約破壞。晶片對它們的處置是「不得綠」（§3.2），已有單元測試覆蓋。若契約硬要求非空，本機永遠紅，而永遠紅的測試最後一定會被跳過 |
| D4 | §3.2 晶片文字固定為 `資料 MM-DD · 狀態` | `updatedAt` 為 `null` 時顯示 `資料時間不明 · 延遲`（1180 以下縮為「不明」） | 直接套模板會拼出 `資料 — · 延遲`，那個「—」在晶片上像壞掉的佔位符，不像一句話；且與面板第一列的「帳本尚無更新時間」說法不一致 |
| D5 | §3.2 未規定心跳年齡取哪個欄位 | 優先 `lastSent.at`（精確時間戳），退回 `lastSent.date`（當日 00:00 HKT） | 只用 `date` 時，「3 天前晚上 18:04 發的」會被算成 3.25 天、剛好跨過 72h → 明明還在門檻內卻亮黃燈。這種誤差不會有人回報，只會讓人漸漸不信任黃燈 |
| D6 | §5 只列 `public/freshness.js` 與 `tests/*` 新檔 | 另動 `package.json`（`test:offline` / `test:all` 鏈、新增 `test:freshness`、`test:e2e-freshness`）與 `scripts/run-e2e-suite.cjs`（DEFAULT_E2E 清單） | 不掛進鏈就等於沒有閘門：這兩支測試存在但永遠不會被執行。此為閘門登記，非功能變更 |

**未偏離、且已驗證的硬約束**：`verify-blocks.js` 仍為 `43 / 63`（`viewRrg 6/5`）；晶片與面板無任何 `<h2>/<h3>`；`#statusDot` 未被改動；`server.js` / `lib/*` / `render.yaml` / `config.json` 零改動。
