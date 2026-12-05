# FEATURE SPEC — R1：盈虧比口徑修正（現價為主・買區分區標示）

> **立案**：2026-12-05 · 總籌官 R1 主線（P1）· 專案擁有者已批示開工
> **依據條文**：`docs/analysis-standards.md` v1.0 §2 S5（角色五定）
> **分支**：`feat/r1-risk-reward-basis`（基於 `origin/main` `10ed458`）
> **狀態**：實作完成，停 **G1** 待放行（未 push、未合併）
> **撰寫**：角色零（架構）｜**實作**：角色三（lib）＋角色二（public）；同分支序列提交

---

## 1. 目標與背景

現行 `/api/analyze` 的 `buyZone.riskReward` 是 `(target − upper) / (upper − stopLoss)`——以**買區上緣**為進場價。但卡片是與**現價**一起顯示的，使用者讀成「現在進場值不值」。

實測落差（2026-12-05，線上 `7ad05ba`）：

| 標的 | 買區口徑 | 現價口徑 | 現價 vs 買區上緣 |
| :-- | :-- | :-- | :-- |
| VRSN | 1.78 | 0.20 | +6.5%（追高） |
| AAPL | — | — | 同樣高於買區（結構性，見 §6） |

**目標**：一次輸出兩個口徑，顯示層以現價為主、買區為輔並明確標示；算不出來時顯示「不適用＋原因」，不得回退到漂亮數字。

---

## 2. Non-Goals（本輪明確不做）

- ❌ **不改否決門檻**：`AS_DEFAULTS.rrMin = 1.2` 仍套在買區口徑。切換與否屬行為變更，列 **R1-b** 等 G1 拍板。
- ❌ 不改 `verdict` / `actionCode` / 通過名單（口徑變了但結論不變，避免一次改兩件事）。
- ❌ 不改 `screener` 的 `zoneRiskReward`（沿用 legacy 語意，避免選股表一起翻頁）。
- ❌ 不動 `verify-blocks.js` 基線（H2=43 / H3=20 / 63）。
- ❌ 不新增資料源、不改 API 路徑。

---

## 3. API 契約（向後相容，只增不改）

### 3.1 `buyZone`（`lib/analyzer.js`）

| 欄位 | 型別 | 說明 |
| :-- | :-- | :-- |
| `riskReward` | number | **不變**，買區口徑（legacy） |
| `riskRewardAtZone` | number | 買區口徑，明確命名（= `riskReward`） |
| `riskRewardAtPrice` | number \| null | 現價口徑；`rrStatus ≠ ok` 時為 `null` |
| `rrStatus` | enum | `ok` / `above_target` / `below_stop` / `stop_too_close` / `unavailable` |
| `entryZoneState` | enum | `above` / `inside` / `below`（現價相對買區） |

### 3.2 `actionPlan.levels`（`lib/action-synthesis.js`）

原樣搬運上述四個欄位（前端不必再挖 `d.buyZone`），其餘欄位不動。

### 3.3 邊界規則（`rrBasis()` 純函式，已匯出供測試）

| 條件 | `rrStatus` | `riskRewardAtPrice` |
| :-- | :-- | :-- |
| `price <= 0` 或 `target <= 0` 或 `stop <= 0` | `unavailable` | `null` |
| `price >= target` | `above_target` | `null` |
| `price <= stop` | `below_stop` | `null` |
| `price − stop < 0.5% × price` | `stop_too_close` | `null` |
| 其他 | `ok` | `(target − price) / (price − stop)`，2 位小數 |

> 為何 0.5% 下限：現價貼著停損時，分母趨零會生出 `30:1` 這種漂亮但無意義的數字。那不是機會，是隔天跳空就停損。

---

## 4. 顯示規則（角色二）

| `rrStatus` | 主數字 | hint | 色調 |
| :-- | :-- | :-- | :-- |
| `ok` | `x.xx : 1`（現價口徑） | `現價計｜買區 y.yy` | `< 1.2` → warn，其餘 good |
| `above_target` | `不適用` | `現價已達目標價｜買區 y.yy` | warn |
| `below_stop` | `不適用` | `現價已跌破停損｜買區 y.yy` | warn |
| `stop_too_close` | `不適用` | `停損距離過近｜買區 y.yy` | warn |
| 舊版後端（無新欄位） | `z.zz : 1`（買區） | `買區口徑` | 沿用原門檻 |

**買區卡（`#zoneRR`）**：主文字 `x.xx : 1（現價）`，`title` 放買區口徑；`不適用` 時寫原因。分區資訊不得只靠顏色傳達。

---

## 5. 檔案分工

| 角色 | 檔案 | 改動 |
| :-- | :-- | :-- |
| 角色三 | `lib/analyzer.js` | 新增 `rrBasis()`、`buildBuyZone` 輸出四欄、匯出 `buildBuyZone` / `rrBasis` |
| 角色三 | `lib/action-synthesis.js` | `levels` 搬運四個欄位（含 `price: price` 保留） |
| 角色二 | `public/app.js` | 數字格三分支、`rrStatusText()`、`#zoneRR` 文案 |
| 角色四 | `public/sw.js` | `VERSION` `v1.0.67 → v1.0.68`（文案語意變，必升版） |
| 角色四 | `package.json` | `test:all` 加入新單測 |
| 角色三 | `tests/risk-reward-basis-unit.cjs` | 新增 10 條（含不變式） |

---

## 6. 實作期間發現的不變式（必須記錄）

`buildBuyZone` 的上緣是 `Math.min(anchor × 1.004, price × 0.999)`，**恆小於現價**。因此 `entryZoneState` 在實際資料中幾乎永遠是 `above`——「現價高於買區」不是偶發，而是**每次分析的預設狀態**。

三個直接後果：

1. 買區口徑的盈虧比**系統性偏高**，不是個案誤差；VRSN 不是特例。
2. `inside` 只在單元測試裡出現（純函式正確性），端到端不會遇到——所以測試第 10 條把它鎖成不變式，改動時會亮紅燈。
3. 未來若要讓買區真的能包含現價，屬**定義變更**，必須回頭改 S5 與所有相關文案。

---

## 7. DoD

- [x] 契約四欄位在 `/api/analyze` 與 `actionPlan.levels` 皆存在
- [x] `riskReward`（legacy）數值與語意不變（`eval` 對照舊公式）
- [x] 五種 `rrStatus` 各有單測；`stop_too_close` 不得輸出數字
- [x] 前端三分支 + 舊後端回退，文案不含「無限大 / NaN / undefined」
- [x] `node --check` 三個改動檔通過
- [x] 相關既有測試全綠：`action-synthesis-unit`、`analyzer-snapshot-contract`、`flatten-null-guard-unit`、`gate-unit`、`risk-control-unit`、`plan-cell-render`、`static-contracts-unit`
- [ ] **Playwright E2E 未在本機執行**（本機無 `node_modules`）→ 交角色四於具依賴環境跑 `e2e-action-card` / `e2e-rec-basis`
- [ ] `sw.js` 升版已做，但**未發布**（等 G1）

---

## 8. 回滾

單一分支、單一 commit 語意；`git revert` 即回到 `riskReward` 單口徑。前端有舊後端回退分支，故**後端先回滾不會白屏**（會退回「買區口徑」標示）。

## 9. 閘門判定

| 閘門 | 判定 | 理由 |
| :-- | :-- | :-- |
| Gate 8 | **必跑（非 N/A）** | 會改變使用者看到的數字與文案，符合「會不會改變結論」的判斷原則 |
| 角色六 Design QA | 待跑 | 新增「現價計｜買區」hint 與「不適用」文案，需四視口截圖 |
| 紅線 4（升版） | 已做 | `v1.0.68` |
| 紅線 6（測試） | 已做 | 10 條單測 |
| 紅線 2（無規格不開工） | 已守 | 本文件先於程式碼 |
