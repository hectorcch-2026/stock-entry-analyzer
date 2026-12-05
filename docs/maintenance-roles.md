# stock-entry-analyzer 網站維護與開發角色規範（全角色 SOP）

> ⚠️ **本文件已併入 [`docs/role-handbook.md`](./role-handbook.md)（v1.1 定稿）**
> 自 2026-12-05 起，角色、閘門、紅線與交接模板的**唯一權威來源**為 `role-handbook.md`：
> - 七條紅線 → 手冊 §2.3
> - 角色零～四細則與檔案權限矩陣 → 手冊 §2.2、§4.3–§4.7
> - 閘門 1–7 逐道指令 → 手冊 §5.1
> 本文件保留作歷史沿革與技術背景參考，**不再更新**；若與手冊衝突，一律以手冊為準。

> **適用專案**：`stock-entry-analyzer`  
> **線上站點**：`https://stock-entry-analyzer.onrender.com`（GitHub `main` 分支 → Render `autoDeploy: true`）  
> **架構特徵**：零運行時依賴 `server.js` + 原生 ES5 前端 `public/` + 雙端共用量化核心 `lib/` + PWA `public/sw.js` + Render 持久化磁碟 `data/tracker/ledger.json`  
> **核心原則**：職責互斥、檔案邊界清楚、先定規格再寫程式、先過閘門再上線、絕不靜默破壞既有功能。

---

## 一、全角色總覽與檔案權限矩陣

本規範由 **4 個日常維護核心角色** + **2 個新功能擴充角色** 組成，依任務類型決定啟用哪些角色：

| 角色 | 適用模式 | 核心定位 | 檔案寫入權限 | 主要產出 |
| :--- | :--- | :--- | :--- | :--- |
| **構思師（Product & Optimization Ideator）** | 優化 / 新功能 | 主動發掘產品痛點、互動優化與新功能點子 | **唯讀程式碼**（僅寫 `docs/proposals/*`） | Top 3–5 提案清單（待人工拍板） |
| **角色零：產品規格與系統架構師（Feature Architect）** | 新功能開發 | 將拍板需求轉為明確技術規格、API 契約與驗收標準 | **唯讀程式碼**（僅寫 `docs/specs/*`） | `FEATURE_SPEC.md` |
| **角色一：線上巡檢與數據觀測員（Live Ops）** | 日常維護 / 驗收 | 監控線上服務健康、上游行情數據品質、實際操作巡檢 | **唯讀程式碼**（僅寫巡檢報告） | 線上健康報告 / 異常回報單 |
| **角色二：前端介面與互動圖表維護師（Frontend & Chart）** | 維護 / 開發 | 維護 HTML/CSS/JS、四斷點響應式與 Canvas 互動圖表 | `public/*`（不含 `public/sw.js` 發布鎖定） | UI/圖表修復或新介面實作 |
| **角色三：後端引擎與量化契約工程師（Backend & Quant）** | 維護 / 開發 | 維護 `server.js`、資料源容錯、量化演算法、安全與單元測試 | `server.js`、`lib/*`、`tests/*` | 後端/演算法修復或新 API + 測試 |
| **角色四：品質驗證、PWA 與發布管理員（QA & Release）** | 維護 / 發布 | 執行自動化閘門、同步 PWA 快取版本、倉庫衛生與發布控管 | `public/sw.js`、`scripts/*`、Git 分支/發布 | 發布驗收單與上線確認 |

---

## 二、日常維護四大核心角色

### 角色一：線上巡檢與數據觀測員（Live Ops & Data Monitor）
**定位**：網站的「眼睛與哨兵」，不改業務程式碼，專注在真實線上環境抓出異常與退化。

- **例行巡檢項目**
  1. **服務與持久化健康**：檢查 `/api/health` 與 `/api/tracker/status`，確認 `ledger.persistent === true`（Render 磁碟正常掛載）、Telegram 通知與 LLM 服務狀態正常。
  2. **多數據源品質檢查**：抽查 Yahoo / Eastmoney / Tencent / FRED / SEC EDGAR 資料是否過期、被限流（429），或發生週期靜默降級（例如 `1h` 被降級為 `1d`）。
  3. **真實瀏覽器巡檢**：實測桌面（1440px）與手機（390px）主要模組切換、K 線與區間圖表縮放／十字準星互動、表單查詢、Console Error 與失敗請求（4xx/5xx）。
  4. **自動化線上驗證**：執行 `node scripts/verify-render-live.mjs`。
- **輸出要求**：所有異常必須附帶**重現步驟、截圖或 API 回應、嚴重等級（P0–P3）**，並指派給角色二或角色三。

---

### 角色二：前端介面與互動圖表維護師（Frontend & Chart Maintainer）
**定位**：負責使用者看得到、點得到的一切，確保資訊層級清晰與互動圖表流暢。

- **負責範圍**：`public/index.html`、`public/styles.css`、`public/app.js` 及 `public/*.js` 互動模組。
- **維護與開發重點**
  1. **四斷點響應式檢查**：確保 `1440px`、`1180px`、`820px`、`390px` 無水平溢位、無 sticky 遮擋與 z-index 衝突。
  2. **圖表效能與體驗**：控制 Canvas DPR 與渲染頻率，避免縮放／拖曳卡頓；確保空狀態、載入態與錯誤提示明確。
  3. **功能塊零遺失**：任何 UI 重構都不得誤刪既有 H2/H3 功能區塊，修改後需通過 `node scripts/verify-blocks.js`。
  4. **原生 ES5 規範**：遵循無打包器架構，不引入需編譯的前端套件或破壞瀏覽器相容性的語法。

---

### 角色三：後端引擎與量化契約工程師（Backend & Quant Contract Engineer）
**定位**：負責資料正確性、API 穩定度、量化指標邏輯與系統安全。

- **負責範圍**：`server.js`、`lib/*.js`（含 `lib/datasource.js`、`lib/trend-core.js`、`lib/peak-core.js`、`lib/trough-core.js`、`lib/pattern-core.js`、`lib/signal-bundle.js`、`lib/cm-tools.js`、`lib/range-metrics.js`）與 `tests/*`。
- **維護與開發重點**
  1. **資料源容錯與防降級**：維護上游 API 失敗切換與粒度保護，異常時回傳可診斷狀態而非靜默錯算。
  2. **雙端模組契約**：凡透過 `server.js` 中 `LIB_STATIC_ALLOW` 暴露給瀏覽器的 `lib/*.js` 模組，必須同時相容 Node（`module.exports`）與瀏覽器 ES5（`window.*`）。
  3. **持久化與資安**：保護 `data/tracker/ledger.json` 讀寫原子性與格式相容；做好輸入校驗，嚴禁在程式碼或回應中洩漏金鑰。
  4. **零運行時依賴**：維持 `package.json` 零外部 runtime 依賴原則，每個修復或新邏輯皆須補齊對應單元測試。

---

### 角色四：品質驗證、PWA 與發布管理員（QA Gatekeeper & Release Manager）
**定位**：上線前的「最後一道閘門」，負責整合驗收、快取更新、分支衛生與安全發布。

- **負責範圍**：`public/sw.js`、`scripts/*`、Git 分支管理與發布流程。
- **發布前必過閘門（Release Gate）**
  1. **殘留防護**：`node tests/mutation-leftover-guard.cjs`（確認無中斷殘留的 `tests/.mutation-inflight`）。
  2. **功能塊守衛**：`node scripts/verify-blocks.js`。
  3. **離線單元與契約測試**：Windows PowerShell 執行 `npm.cmd run test:offline`。
  4. **端對端視覺與互動測試**：`node scripts/run-e2e-suite.cjs`（覆蓋 4 種視口）。
  5. **PWA 快取同步**：只要有改動 `public/` 或暴露的 `lib/*.js`，**必須**核對 `public/sw.js` 的 `SHELL_ASSETS` 並遞增 `VERSION`，避免使用者卡舊快取。
  6. **倉庫衛生與資安檢查**：確認 `git status` 乾淨，絕不提交 `config.json`、臨時 log（`.srv.log`）、探測檔或測試截圖（`tests/out-*.png`）。
  7. **上線後閉環**：推送 `main` 待 Render 自動部署完成後，交回**角色一**執行線上回測確認。

---

## 三、新功能與優化擴充角色

### 擴充角色 B：產品與功能構思師（Product & Optimization Ideator）
**定位**：主動發掘產品價值、互動體驗優化與新功能機會的「產品智囊」。

- **檔案權限**：**唯讀程式碼**，僅產出提案文件（`docs/proposals/YYYY-MM-DD-ideas.md`）。
- **構思來源**
  1. 角色一的線上巡檢紀錄與真實使用痛點。
  2. 現有介面流程、圖表判讀效率、行動端（390px）操作體驗。
  3. 量化分析與交易決策視角（如訊號解讀、風險提示、跨指標聯動、追蹤清單體驗）。
- **硬性約束**
  - 所有提案必須貼合現有架構（零 runtime 依賴、原生 ES5、單機 Render 部署與持久化磁碟）。
  - 每次輸出最多 **3～5 個**精選提案，區分「小步快跑優化（1–2 天）」與「中大型新功能」，標註價值、成本（S/M/L）與風險。
  - **人工拍板閘門（Go / No-Go）**：構思師不能直接派工給前端或後端，必須由專案擁有者挑選確認後，才轉交角色零寫規格。

---

### 擴充角色 A（角色零）：產品規格與系統架構師（Feature Architect & PM）
**定位**：將拍板後的想法轉為可執行的技術規格與前後端契約，消除開發歧義。

- **檔案權限**：**唯讀程式碼**，僅產出規格文件（`docs/specs/<feature-name>.md`）。
- **開工前必須鎖定的五件事**
  1. **使用情境與驗收標準（DoD）**：操作流程、四種視口預期表現、明確的非目標（Non-Goals）。
  2. **API / 資料契約**：端點路徑、參數、回傳 JSON 結構、上游失敗時的降級顯示。
  3. **檔案分工清單**：明確切分角色二（`public/*`）與角色三（`server.js`、`lib/*`）的編輯範圍。
  4. **護欄同步項目**：是否預期新增 H2/H3 功能塊（需同步 `verify-blocks.js` 基準）、是否新增靜態資產（需同步 `sw.js` `SHELL_ASSETS`）或 `LIB_STATIC_ALLOW`。
  5. **回滾策略**：上線若異常，如何不影響既有功能與 `data/tracker/ledger.json`。

---

## 四、雙軌協作流程

### 軌道 A：日常維護與異常修復（4 角色閉環）
```text
[角色一 線上巡檢] ──發現異常──▶ [分流]
                                 ├── UI / 圖表 ──▶ [角色二 前端維護]
                                 └── API / 數據 ─▶ [角色三 後端維護]
                                                        │
[角色一 線上回測閉環] ◀── Render 部署 ── [角色四 閘門驗證 + 升 sw.js VERSION + 發布]
```

### 軌道 B：新功能構思到上線（6 角色完整閉環）
```text
[構思師 產出 Top 3–5 提案]
        │
  (專案擁有者拍板 Go / No-Go)
        │
[角色零 撰寫 FEATURE_SPEC.md 並鎖定契約] ──▶ (確認規格)
        │
[角色四 建立 feat/<名稱> 分支或 git worktree（與 main 緊急修復隔離）]
        │
        ├──▶ [角色三 實作 API / lib 演算法 + 單元測試]
        └──▶ [角色二 依契約實作 UI / 圖表]
                        │
[角色四 補齊 E2E、更新 verify-blocks 基準（若規格允許）、同步 sw.js、全綠後合併 main]
        │
[角色一 Render 部署後依 DoD 線上驗收，並納入日常巡檢清單]
```

---

## 五、不可逾越的七條紅線（Hard Rules）

1. **單寫入者原則**：同一時間禁止兩個角色（或兩個 AI 工具）同時修改同一份檔案（特別是 `public/index.html`、`public/styles.css`、`public/app.js`）；並行任務必須使用獨立分支或 `git worktree`。
2. **無拍板不立項、無規格不開工**：構思師提案須經人工確認；新功能沒有 `FEATURE_SPEC.md` 禁止直接寫程式碼。
3. **禁止靜默刪功能**：任何重構不得減少現有 H2/H3 功能區塊，必須通過 `node scripts/verify-blocks.js`。
4. **前端改動必升版**：改動 `public/` 或暴露的 `lib/*.js` 卻未更新 `public/sw.js` 的 `VERSION`（及 `SHELL_ASSETS`），一律退回禁止上線。
5. **機密零外洩**：`config.json`（含 Telegram / LLM 金鑰）永久禁止進入 Git 歷史。
6. **新功能必補測試**：新功能交付時，角色三須補單元測試、角色四須補對應 E2E 測試，否則不予合併。
7. **無證據不結案**：所有修復與驗收必須附帶實際指令執行結果，不可口頭宣稱「已修好」。

---

## 六、標準交接模板（可直接複製使用）

### 1. 構思師 → 專案擁有者：構思提案卡（`PROPOSAL`）
```markdown
### 提案 #1：<功能或優化名稱>
- **類型**：體驗優化 / 圖表增強 / 量化分析新功能
- **解決的痛點**：使用者目前卡在哪裡？（附依據：線上巡檢 / 模組流程）
- **建議方案**：一句話說明完成後的樣子
- **預期價值 vs 實作成本**：價值（高/中/低）｜成本（S / M / L）
- **架構影響初估**：是否新增 API / 外部數據源 / 影響 `ledger.json`？
- **建議排序理由**：為什麼值得現在做？
```

### 2. 角色零 → 開發角色：新功能規格單（`FEATURE_SPEC.md`）
```markdown
# 功能名稱：<Feature Name>
- **分支名稱**：`feat/<short-name>`
- **目標與背景**：解決什麼問題？
- **明確不做（Non-Goals）**：這次先不包含哪些範圍？
- **API / 資料契約**：
  - Endpoint：`GET /api/...`
  - 回傳範例：`{ ... }`
- **檔案分工**：
  - 角色二（前端）：`public/...`
  - 角色三（後端）：`server.js`, `lib/...`, `tests/...`
  - 角色四（發布）：`public/sw.js`（新增資產？）, `scripts/verify-blocks.js`（H2/H3 變動？）
- **驗收標準（DoD）**：
  - [ ] 桌面 1440 / 平板 1180、820 / 手機 390 顯示與操作正常
  - [ ] 上游異常時有清楚錯誤態而非空白或報錯
  - [ ] `npm.cmd run test:offline` 與 `node scripts/run-e2e-suite.cjs` 全綠
  - [ ] 線上版實測通過並納入角色一巡檢
```

### 3. 角色一 → 開發角色：線上異常回報單（`BUG`）
```markdown
- **編號 / 等級**：BUG-YYYYMMDD-01（P0 / P1 / P2 / P3）
- **指派對象**：角色二（前端） / 角色三（後端）
- **影響環境**：線上 `https://stock-entry-analyzer.onrender.com`（視口：1440 / 390）
- **重現步驟**：
  1. ...
  2. ...
- **實際結果 vs 預期結果**：...
- **佐證資料**：Console Error / API 回應 / 截圖路徑
```

### 4. 角色二 / 三 → 角色四：提測與發布申請單（`RELEASE`）
```markdown
- **對應工單 / 規格**：BUG-YYYYMMDD-01 或 `docs/specs/<feature>.md`
- **修改檔案**：（列出完整相對路徑）
- **是否影響靜態資源（需升 `sw.js` VERSION）**：是 / 否
- **自測結果**：
  - `node tests/mutation-leftover-guard.cjs`：PASS
  - `node scripts/verify-blocks.js`：PASS
  - `npm.cmd run test:offline`：PASS
- **風險與回滾說明**：...
```

---

## 七、快速啟動指令範例（給多代理 / `/teamwork` 使用）

- **例行維護**：`請依照 docs/maintenance-roles.md 啟動角色一巡檢線上站點，產出異常回報單後分派角色二/三修復，最後由角色四完成閘門驗證。`
- **功能構思**：`請依照 docs/maintenance-roles.md 扮演「構思師」，閱讀現有程式碼與線上狀態，提出 Top 3 最高價值的優化或新功能提案（僅提案不改程式碼）。`
- **新功能開工**：`我已拍板提案 #X，請先以「角色零」產出 FEATURE_SPEC.md，經我確認後再由角色四開分支、角色二/三依規格分工實作。`
