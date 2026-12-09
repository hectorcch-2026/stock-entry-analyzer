# 功能名稱：四層漏斗整合與口徑統一重構（Funnel Consolidation）

- **狀態**：已確認（Phase 1 派工中）
- **分支名稱**：`feat/funnel-consolidation-p1`（Phase 1）／`feat/funnel-consolidation-p2`（Phase 2）／`feat/funnel-consolidation-p3`（Phase 3）／`feat/funnel-consolidation-p4`（Phase 4）
- **提案來源**：專案擁有者 `/grill-me` 產品整合對齊定案（`2026-12-09`）
- **撰寫角色**：Antigravity（Chief Architect）
- **擁有者確認**：`2026-12-09 / @owner`（Q1–Q6=A/A/B/A/A/A；Phase 4 Q7–Q10=A/A/A/A）

---

## 1. 目標與背景

2026-12-09 線上實測 `https://stock-entry-analyzer.onrender.com/#/screen` 發現產品「功能豐富但彼此割裂、口徑打架」，主要痛點包括：

1. **資料口徑分裂（嚴重傷及信任）**：
   - `OKTA` 在 `#/screen` 列表顯示 `19 股`（`lib/screener.js:2346` 無條件算 `r.position`，未連動 `row.actionVetoed === true`），點進 `#/detail/OKTA` 卻顯示「風控否決／建議股數：不提供」。
   - 同頁頂部「市場脈動（`/api/pulse`）」使用 `lib/cross-market.js` 即時 `^VIX`（`21.83`），而「環境溫度計（`/api/market-thermometer`）」使用滯後的 FRED `VIXCLS`（`23.26`），造成同頁兩個不同 VIX。
   - 港股選股選項文案標註「`港股（母體不含，將回空）`」（`public/index.html:1721`），實際打 `/api/screen?market=hk` 卻掃描 147 檔港股，但 `poolBadge`、資格漏斗與環境溫度計仍停留在美股 `500 檔`／`SPY`／`USD`。
2. **導覽與動線斷裂**：頂部塞滿 7+1 個分頁且預設入口為 `#/predict`，與「市場 → 指數/版塊 → 個股 → AI 建議」四層漏斗不對齊；桌機進入個股頁會擠爆導覽列，手機版（`390×844`）導覽列截斷、左下角懸浮觀察清單遮擋表單。
3. **選股頁資訊過載**：1440px 桌機版表格仍須水平捲動且首欄未固定；篩選結果頁尾出現「低於 52…最高 85.1 分」矛盾註解；資格漏斗未標註非互斥多重計數。

---

## 2. 十項定案設計（Locked Decisions）

| 決策編號 | 項目 | 定案 | 具體規範 |
| :-- | :-- | :-- | :-- |
| **Q1** | 預設首頁 | **A（市場總覽）** | 預設路由改為 `#/home`（「市場總覽」），進站先看大盤一句判詞＋指數共振＋版塊熱點＋今日精選。 |
| **Q2** | 頂部導覽 | **A（4 主入口）** | 收斂 7+1 頁為 4 個主入口：`市場總覽`（`#/home`）／`宏觀與版塊`（合併宏觀與 RRG）／`AI 選股`（合併選股與推介追蹤）／`看盤工作台`（合併 K 線預測與個股詳情，統一 `#/detail/<SYM>` 淘汰 `#/stock/<SYM>`）。 |
| **Q3** | 市場範圍 | **B（雙市場完整支援）** | 保留美股與港股切換；切換為 `hk` 時，`poolBadge`（147 檔）、資格漏斗（HKD 門檻與港股提示）、環境溫度計（`^HSI`）須同步聯動，並修正錯誤提示文案。 |
| **Q4** | AI 選股瘦身 | **A（條件條＋3 分頁）** | 頂部改為「精簡條件條（市場＋預設策略：每日精選／跳空突破 VCP／自訂）＋進階條件 ▾ 抽屜」；頁內只留 3 分頁：`候選結果`（固定「代碼/名稱」首欄＋載入遮罩）／`環境與漏斗`（標註非互斥多重計數）／`推介追蹤`。修正頁尾低於門檻與最高分矛盾文案。 |
| **Q5** | 口徑統一 | **A（單一真實來源）** | 選股器（`/api/screen`、`lib/screener.js`）與每日清單（`/api/picks`）必須與 `/api/analyze` 共用風控否決與部位計算契約：`actionVetoed === true` 時不輸出建議股數（`position = null` 或 `shares = null`）；`/api/market-thermometer` 優先共用 `crossMarket`／即時 `^VIX` 報價，FRED `VIXCLS` 僅作 fallback。 |
| **Q6** | 全站共用與手機版 | **A（各歸其位）** | 市場脈動保留全站頂部（手機版可橫滑）；`#daily-digest`（四大股指共振＋今日擇要）僅於 `#/home` 顯示；移除手機左下懸浮「觀察清單」鈕與獨立導覽頁，改由頂部右側「★ 自選」開啟抽屜（含 `×` 關閉鈕）；版本更新橫幅不遮擋 `<nav>`。 |
| **Q7** | 決策真實性優先 | **A（防追高口徑）** | 優先補強「盈虧比否決口徑」與防追高機制（依角色七 59 檔實測，買區口徑觸發 0 次否決、現價 R:R 中位數僅 0.88）。 |
| **Q8** | 現價 R:R 不足處置 | **A（分層降級掛單）** | 當現價 R:R 未達標但買區 R:R ≥ 1.5 且無高風險見頂訊號時，不徹底判死，降級為「⏳ 等回檔掛單（禁追高）」，僅提供掛單於買區的股數與停損；若見頂高風險或連買區 R:R 都不達標才徹底否決不給股數。 |
| **Q9** | 現價進場門檻 | **A（維持 `1.2`）** | `rrMin` 維持 `1.2`：現價口徑 `riskRewardAtPrice ≥ 1.2` 且無高風險否決 → 🟢 可現價進場；`< 1.2` → 觸發 Q8 分層降級。 |
| **Q10** | 選股表狀態呈現 | **A（分層排序＋預設隱否決）** | `AI 選股` 候選結果預設顯示「🟢 可現價進場（排最前）＋ ⏳ 等回檔掛單」，依「可現價進場優先 → 總分高到低」排序；預設隱藏「🚫 風控否決」列，並提供「顯示已否決標的」勾選框按需檢視。 |

---

## 3. 分階段落地路線圖（4 Phases）

為遵守 `docs/role-handbook.md` 單寫入者紀律並控制單次變更風險，拆成 4 個階段依序執行：

- **Phase 1（`WB-20261209-01`｜本次派工）**：後端口徑統一＋雙市場 API／基本聯動
  - 風控否決與部位抑制統一（`lib/screener.js` + `public/screen.js`）。
  - VIX 報價共用即時源＋溫度計 `?market=us|hk` 支援（`lib/market-thermometer.js` + `server.js`）。
  - `/api/screen/meta?market=us|hk` 與港股切換文案／UI 聯動（`server.js` + `public/screen.js` + `public/index.html`）。
- **Phase 2（後續派工）**：4 主入口導覽與全站共用層重構
  - 預設路由改 `#/home`、7+1 頁合併為 4 主入口、統一 `#/detail/<SYM>`、移除左下懸浮鈕改「★ 自選」抽屜、手機版脈動橫滑、更新橫幅不蓋導覽列、`#daily-digest` 僅留首頁。
- **Phase 3（後續派工）**：AI 選股頁 UI 大瘦身與表格修繕
  - 頂部精簡條件條＋進階抽屜、3 分頁結構（`候選結果`/`環境與漏斗`/`推介追蹤`）、固定首欄 `sticky`、篩選載入遮罩、頁尾統計文案與漏斗多重計數標示。
- **Phase 4（後續派工）**：防追高分層決策引擎（`action-synthesis.js`＋選股表連動）
  - `action-synthesis.js` 把關口徑改以現價 `riskRewardAtPrice ≥ 1.2` 為主，實作三層結論（🟢 可現價進場／⏳ 等回檔掛單／🚫 風控否決）；更新 `/api/screen` 與 `#/screen` 預設排序（可現價進場優先）、預設隱藏否決列並提供「顯示已否決標的」切換，並以同批樣本前後對照驗證。

---

## 4. 明確不做（Non-Goals — Phase 1 邊界）

- Phase 1 **不包含**：修改 7+1 導覽列結構、修改預設路由（`#/predict` → `#/home`）、重構 `#/screen` 分頁結構、合併 `macro`/`rrg`、移動 `#daily-digest` 或移除手機左下懸浮鈕（以上屬 Phase 2 / Phase 3）。
- Phase 1 **不改動**：`action-synthesis.js` 核心風控公式與 `gate.js` 量化分數權重。

---

## 5. Phase 1 API / 資料契約

### 5.1 `GET /api/market-thermometer?market=us|hk&refresh=1`

| 參數 | 類型 | 必填 | 範圍 / 說明 |
| :--- | :--- | :--- | :--- |
| `market` | string | 否 | `us`（預設，基準 `SPY`）或 `hk`（基準 `^HSI`） |
| `refresh` | string | 否 | `1` 時略過記憶體快取（快取鍵須依 `market` 隔離） |

**VIX 取數與降級契約**：
1. 優先讀取共享即時行情源（`crossMarket` 最新 `^VIX` 快照或 `datasource.quote(['^VIX'])`），標註 `sources.vol` 為即時來源與時間戳，使 `/api/market-thermometer` 與 `/api/pulse` 的 VIX 水位一致。
2. 僅當即時 `^VIX` 無法取得或無效時，才降級回退 `FRED VIXCLS`，並在 `sources.vol` 明確標註 `FRED VIXCLS (fallback)`。
3. 港股（`market=hk`）趨勢因子以 `^HSI` 日線相對於 200MA 評估；美國信用利差／VIX 作為全球流動性環境參考，並在 `benchmark` 與 `sources.trend` 清楚標記 `^HSI`。

### 5.2 `GET /api/screen/meta?market=us|hk`

- 回傳保留既有欄位（`ok`, `defaults`, `sortable`, `pool`），新增 `activeMarket`（`'us' | 'hk'`）、`currency`（`'USD' | 'HKD'`）與 `activePoolTotal`（美股讀 `pool.total`、港股讀 `pool.hongKong.total`），使前端切換市場時不必自行硬編碼。

### 5.3 選股風控與部位契約（`lib/screener.js`）

- 在 `attachAction()` 之後計算 `r.position` 時：若 `r.actionVetoed === true`，**不得**輸出正數建議股數（`r.position = null` 或明確附帶 `vetoed: true` 並使 `shares = null`），與 `/api/analyze` 個股詳情頁「風控否決即不提供建議股數」保持 100% 一致。

---

## 6. 檔案分工（Phase 1）

| 角色 | 檔案 | 變更內容 |
| :--- | :--- | :--- |
| 角色三（後端） | `lib/screener.js` | `r.actionVetoed === true` 時不計算或抑制建議股數，對齊 `analyze` 契約 |
| 角色三（後端） | `lib/market-thermometer.js` | 支援 `market`（`us`→`SPY`, `hk`→`^HSI`），VIX 優先共用即時 `^VIX`、FRED 作 fallback |
| 角色三（後端） | `server.js` | `/api/market-thermometer` 依 `market` 分鍵快取；`/api/screen/meta` 支援 `?market=` 回傳 `activeMarket`/`currency`/`activePoolTotal` |
| 角色三（測試） | `tests/*` | 補齊：風控否決不給股數、VIX 即時源優先與 fallback、`market=hk` 溫度計與 meta 單測 |
| 角色二（前端） | `public/index.html` | 修正 `#scMarket` `<option value="hk">` 誤導文案 |
| 角色二（前端） | `public/screen.js` | 切換市場時聯動重抓 `/api/market-thermometer?market=...` 與 `/api/screen/meta?market=...`，更新 `poolBadge`／漏斗標籤與幣別；`actionVetoed === true` 時不顯示股數 |
| 角色四（發布） | `public/sw.js` | 遞增 `VERSION` 並執行 Gate 1–9 |

---

## 7. 驗收標準（DoD）

- [ ] `node tests/mutation-leftover-guard.cjs` PASS
- [ ] `node scripts/verify-blocks.js` PASS（H2/H3 基準維持）
- [ ] `npm.cmd run test:offline` 全綠
- [ ] `node scripts/run-e2e-suite.cjs` 4 視口（1440 / 1180 / 820 / 390）全綠，`ovX = 0`、Console Error = 0
- [ ] 實測驗證：同一被否決標的在 `#/screen` 與 `#/detail/<SYM>` 皆不顯示建議股數；`#/screen` 溫度計與 `#pulseMeta` VIX 一致；切換港股後標的池（147 檔）、漏斗幣別（HKD）與溫度計（`^HSI`）同步切換

---

## 8. 回滾策略

- **觸發條件**：API 500、VIX 或港股溫度計誤判導致畫面異常、E2E 失敗。
- **回滾方式**：`git revert <merge-commit>`；Phase 1 不動前端導覽與 `ledger.json` 格式，回滾安全無狀態殘留。
