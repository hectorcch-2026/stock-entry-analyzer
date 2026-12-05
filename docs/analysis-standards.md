# 市場分析專業標準（Analysis Standards）

> **狀態**：`v1.0 定稿` · **G0 已結案**（D1–D4 依建議值核定，見 §5）· R1 主線實作中 · 停 **G1** 待放行
> **起草**：角色五 · 首席市場策略師（唯讀）；R1 條文（S5）由角色五定、角色零寫 SPEC、角色三／二實作
> **依據**：專案留言《📈 市場分析專業標準與「首席市場策略師」規範》
> **適用**：所有市場總覽、版塊、個股與 AI 建議的輸出（含規則層與 LLM 層）
> **版本紀錄**：`v0.1` 2026-12-05 草案（停 G0）→ `v1.0` 2026-12-05 D1–D4 核定、新增 S5 盈虧比口徑（R1 主線）

---

## 0. 這份文件解決什麼問題

目前的問題不是「沒有指標」，而是**指標彼此不對話**：

- 同一個環境，選股頁說「復甦 → 部位減半 0.5%」，個股頁說「順風 → 風險預算 1%」。兩邊都對，但使用者只會看到一個。
- 個股頁的評分**完全不知道**所屬版塊在 RRG 哪個象限。XLK 在 `Lagging`，科技股照樣可以拿「偏多，等回檔」而沒有任何逆風標註。
- AI 寫了一大段話，但沒有「跌破哪裡算錯」這一句。使用者讀完仍不知道什麼時候該認錯。

這份文件把上述三件事變成**可檢查的欄位與判定式**，而不是寫在文件裡的道德勸說。

**範圍**：只定義「分析輸出應該長什麼樣、怎麼判定合格」。不定義演算法實作細節（那是角色三）、不定義視覺樣式（角色二）。

**非目標（Non-Goals）**：

- ❌ 不新增資料源、不改篩選門檻、不動 `verify-blocks` 基準。
- ❌ 不引入新的 4 態／5 態詞彙體系；三態是**既有欄位的呈現層**，不是新模型。
- ❌ 不要求把 regime 變成硬門檻否決名單（維持 2026-11 已做的決定：只影響部位建議，不影響通過名單）。

---

## 1. 現況實測（2026-12-05 07:35 UTC+8，線上 `7ad05ba`）

抽樣方式：直接打線上端點，保存原始 JSON（`samples/*.json`），再逐欄位核對 `server.js` / `lib/*` 的實際結構。所有欄位名以下都是**線上真實回傳**，不是規格書推測。

| # | 對象 | 端點 | 取樣結果 |
| :-- | :-- | :-- | :-- |
| 1 | 大盤／宏觀／RRG | `/api/market-thermometer`、`/api/interpret?scope=macro&mode=llm`、`/api/rrg` | 4 因子溫度計、宏觀 6 項 findings、11 版塊象限 |
| 2 | 個股 A（大型科技，版塊落後） | `/api/analyze?symbol=AAPL` | 中性觀望、score 50.3 |
| 3 | 個股 B（版塊領先，高分） | `/api/analyze?symbol=BF-B` | 可分批佈局、score 87.7 |
| 4 | 個股 C（版塊落後，技術偏多） | `/api/analyze?symbol=VRSN` | 偏多等回檔、score 60 |
| 5 | AI 文字層 | `/api/stock-news-ai?symbol=AAPL`、`/api/sector-macro-ai` | LLM 摘要、板塊敘事 |

### 1.1 大盤層：已經有兩套體制模型，而且結論不同

| 模組 | 欄位 | 本次值 | 隱含行動 |
| :-- | :-- | :-- | :-- |
| `lib/regime.js`（SPY vs MA200） | `stats.marketRegime.key` | `recovery`（復甦） | `regimeAdvice.multiplier = 0.5` → **風險 0.5%** |
| `lib/market-thermometer.js`（4 因子投票） | `temperature` / `riskPct` | `hot`（順風） | `riskMultiplier = 1` → **風險 1.0%** |
| `lib/market-breadth.js` | `level` | `PRESSURE`（黃燈·壓力） | 建議「部位減半」 |

同一時刻、同一份資料，三張卡給出三種風險預算。這就是否決清單第 3 條「模組互相打架卻無說明」的**系統級版本**——不是 AI 寫錯，是產品沒有裁決規則。

補充事實：`marketRegime.applied = false`、`regimeAdvice.applied = 'position-sizing-only'`。體制**本來就沒有**否決名單的權力（2026-11 的決定），這點本文件沿用，不推翻。

### 1.2 版塊層：RRG 象限沒有進入評分鏈

`/api/rrg` 回傳 11 個版塊，含 `quadrant` / `quadrantLabel` / `ratio` / `momentum` / `asOf`（本次 `2026-W49`）：

```
XLK lagging  92.79 / 95.38      ← 唯一落後
XLV leading 109.4  / 103.2
XLP leading 110.2  / 107.2      （其餘 9 個 leading）
```

但 `grep -rn "rrg" lib/screener.js lib/gate.js` 無命中：**篩選與評分不看象限**。`stats.sectorResonance` 只是「哪個版塊上榜檔數最多」（醫療保健 9 檔），與 RRG 無關。`stats.scoreWeights = {rs:30, liquidity:20, volume:20, trend:25, entry:5}`，五個維度裡沒有版塊位置。

### 1.3 個股層：三層共振在這一層斷鏈

`/api/analyze` 回傳 20+ 個區塊（`verdict`、`levels`、`buyZone`、`actionPlan`、`probabilities`、`predCredibility`、`indexConfluence`…），**但沒有 `sector` 欄位**（`[k for k in d if 'sector' in k]` → `[]`）。

也就是說：個股頁有大盤（`indexConfluence`）、有價位、有部位，**唯獨缺版塊那一層**。而 `/api/stock-news-ai` 反而有 `sector.quadrant`，`ai.sectorContext` 也寫了「資訊科技（XLK）位於『落後』象限」——同一個產品，一個端點知道版塊、另一個不知道。

實證案例 **VRSN**：版塊 XLK `lagging`，個股 `verdict = 偏多，等回檔`、`score 60`，**全頁無任何逆風標註**。這正是規範裡「逆風反彈／版塊未共振」必須被標出來、但目前不會被標出來的那一類。

### 1.4 個股層：四要素缺三項，且盈虧比用的不是現價

以 AAPL 為例，`actionPlan` 已有相當完整的骨架：

| 四要素 | 現有欄位 | 狀態 |
| :-- | :-- | :-- |
| Thesis（為什麼是現在） | `actionPlan.oneLineSummary`（「評分 50.3，條件未齊備…」） | ⚠ 是「狀態描述」，不是論點 |
| Key Levels | `actionPlan.levels{entryLower, entryUpper, stop, target, riskReward, stopDistancePct, upsidePct}` | ✅ 有，且看起來來自真實 K 線 |
| Invalidation | `stop`（價位）＋ `caveats`（品質提醒） | ❌ 沒有「跌破即判斷失效」的陳述 |
| Bear Case | `primaryConflict`（見頂 vs 見底衝突，BF-B 有） | ⚠ 只覆蓋「訊號衝突」，不覆蓋「看錯的原因」 |

**VRSN 的盈虧比是個具體陷阱**：

- 顯示 `riskReward = 1.78`，但這是用**建議買區**算的（entry 310.65–316.97、stop 301.46、target 344.54）。
- 現價 337.42，比買區上緣高 6.5%（`caveats` 有寫）。若今天真的進場：`(344.54−337.42) / (337.42−301.46) = 0.20`。
- 也就是說：**同一張卡片上，`riskReward 1.78` 與「現價已高於買區 +6.5%」同時成立**。使用者很可能只讀到 1.78。

### 1.5 AI 文字層：可讀、不可檢

`/api/stock-news-ai` 的 `ai` 區塊有 `summary / sentiment / score / confidence / keyEvents[4] / drivers[4] / priceImpact{direction,magnitude,reasoning,alreadyPricedIn} / sectorContext / caveats[4]`。

- ✅ `keyEvents`、`drivers`（含 `weight`、`direction`）、`priceImpact`、`caveats` 都是結構化欄位，可直接餵檢查器。
- ❌ 沒有 `thesis` 一句話、沒有 `invalidation`、沒有 `bearCase`。
- ⚠ `ai.summary` 是 300+ 字長段落（「這批 8 則新聞橫跨 7 天…」），內容其實不錯，但**無法被程式判定是否含失效條件**。

`/api/interpret?scope=macro` 反而是全站最誠實的輸出：每個 finding 都有 `evidence[]`（`seriesId`、`asOf`、`percentile`）、`confidence`、`caveat`。但 `llm.text` 只是一段 400 字散文，且巨觀層沒有「現在該進攻、觀望還是防守」的行動結論 → 命中否決清單第 2 條「只堆數據沒有結論」。

### 1.6 可直接複用的既有能力（不要重造）

| 能力 | 位置 | 複用方式 |
| :-- | :-- | :-- |
| 四態體制判定＋斜率 | `lib/regime.js`（`REGIMES`、`classify`、`fromCandles`） | 三態映射的輸入 A |
| 4 因子溫度計＋衝突清單 | `lib/market-thermometer.js`（`temperature`、`conflicts`） | 三態映射的輸入 B |
| 寬度燈號 | `lib/market-breadth.js`（`UPTREND/PRESSURE/CORRECTION`） | 輸入 C |
| 部位倍率建議 | `lib/gate.js → regimeAdvice()`（1 / 0.5 / 0.5 / 0 / 1） | 直接沿用，不重寫 |
| RRG 四象限 | `lib/rrg.js`、`points[].quadrant` | 版塊層唯一權威 |
| 真實價位 | `actionPlan.levels`、`buyZone.anchorWhy` | 四要素的 Key Levels 來源 |
| 訊號衝突裁決 | `actionPlan.primaryConflict`（`id/severity/resolution/why`） | Bear Case 的既有素材 |

---

## 2. 標準一：四大標準的可機檢定義

每條都給「判定式 / 證據欄位 / 退回話術」三欄。**沒有證據欄位的條目，一律不可寫進閘門 8**——否則就變成人工自由心證。

### S1 — 體制定調必須先行（Market Regime First）

| 項目 | 內容 |
| :-- | :-- |
| 判定式 | 任一市場總覽／AI 每日解讀／個股建議卡的回應，必須含 `regimeState`，值 ∈ `{risk_on, choppy, risk_off}`，且不得為 `null`／`unknown`；另需 `regimeBasis[]` 至少 2 條（欄位 + 值 + 門檻） |
| 證據欄位 | `marketRegime.key`、`thermometer.temperature`、`thermometer.factors[vol].value`、`marketBreadth.level` |
| 硬規則 | `regimeState = risk_off` 且個股 `verdict.tone = positive` 時，必須同時存在 `riskNote`（非空文字）且 `sizing.riskPct ≤ 0.5` |
| 退回話術 | 「本頁未給出市場體制，或給了偏多建議卻未附風險提示，請補 `regimeState` 與依據」 |
| 現況 | ❌ 全站無 `regimeState` 欄位；無 `Risk-On/Choppy/Risk-Off` 字樣（grep 0 命中） |

### S2 — Top-Down 三層共振（大盤 → 版塊 → 個股）

| 項目 | 內容 |
| :-- | :-- |
| 判定式 | 個股輸出必須含 `sector{key, quadrant, asOf}` 與 `resonance{state ∈ aligned/conflict/unknown, why}`；當 `quadrant ∈ {weakening, lagging}` 且 `verdict.tone = positive` → `resonance.state` 必須為 `conflict`，且 `resonance.tag` 必須含「逆風反彈」或「版塊未共振」 |
| 證據欄位 | `rrg.points[].quadrant`（`asOf` 需在 7 日內）、`stock-news-ai.sector`、`indexConfluence.avgConfluenceScore` |
| 退回話術 | 「所屬版塊為 `<quadrant>` 卻給偏多，未標註逆風共振」 |
| 現況 | ❌ `/api/analyze` 無 `sector`；✅ `/api/stock-news-ai` 有 `sector.quadrant`（可直接複用） |

### S3 — 機構級四要素（Thesis / Key Levels / Invalidation / Bear Case）

| 項目 | 內容 |
| :-- | :-- |
| 判定式 | AI 建議必須含四個結構欄位：<br>`thesis`（≤120 字、含時間要素「現在」）<br>`keyLevels{entry, stop, target, resistance?, source, asOf}`<br>`invalidation{type: price|signal, level, text}`<br>`bearCase{text, trigger?}`<br>另需 `riskRewardAtPrice = (target − price) / (price − stop)`，不得用買區中值替代 |
| 證據欄位 | `actionPlan.levels`、`buyZone.anchorWhy`、`primaryConflict`、`pred.asOf` |
| 退回話術 | 「缺失效條件」／「關鍵價位無 `source`+`asOf`」／「盈虧比以買區計算而非現價」 |
| 現況 | ⚠ `levels` 齊、`thesis`/`invalidation`/`bearCase` 缺；`riskReward` 以買區計（VRSN 1.78 vs 現價 0.20） |

### S4 — 數據誠實與戰績校準（Calibration）

| 項目 | 內容 |
| :-- | :-- |
| 判定式 | 每筆輸出必須含 `confidence`、`confidenceCap`、`dataQuality{asOf, stale}`、`degraded[]`。若 `stale = true` 或 `degraded.length > 0` → `confidence` 不得高於 `medium`，且必須輸出 `disclaimer`。校準：`ledger` 每筆紀錄需含 `regimeAtEntry`，月度報表按三態分組 |
| 證據欄位 | `probabilities.confidence`、`predCredibility.score`、`provenance.degraded`、`provenance.priceAsOf`、`ledger.json` |
| 退回話術 | 「資料已過期／降級，信心度未下調」 |
| 現況 | ⚠ 有 `confidence`（AAPL `probabilities.confidence = high`、`predCredibility.score = 100`）但**與新鮮度無綁定**；`ledger` 紀錄無 `regime` 欄位（`grep regime lib/picks-tracker.js` 0 命中）→ 目前**無法分體制復盤** |

### S5 — 盈虧比口徑（現價為主・買區分區標示）｜**R1 主線**

| 項目 | 內容 |
| :-- | :-- |
| 判定式 | 必須同時輸出兩個口徑：`riskRewardAtPrice = (target − price) / (price − stop)`（主）與 `riskRewardAtZone = (target − upper) / (upper − stop)`（輔）；另需 `rrStatus ∈ {ok, above_target, below_stop, stop_too_close, unavailable}` 與 `entryZoneState ∈ {above, inside, below}` |
| 證據欄位 | `buyZone.riskRewardAtPrice`、`buyZone.riskRewardAtZone`、`buyZone.rrStatus`、`actionPlan.levels.{riskReward,riskRewardAtPrice,riskRewardAtZone,rrStatus,entryZoneState}`、`snapshot.price` |
| 硬規則 | ① 顯示層主數字一律用 `riskRewardAtPrice`，`riskRewardAtZone` 必須帶「買區」字樣，不得無標籤並列<br>② `rrStatus ≠ ok` 時不得顯示任何盈虧比數字，必須顯示「不適用」＋原因<br>③ `price − stop < 0.5% × price` 強制 `stop_too_close`：分母趨零會生出 30:1 這種漂亮但無意義的數字<br>④ `rrMin = 1.2` 的否決門檻**本輪仍套在買區口徑**，是否切換到現價口徑列 R1-b，等 G1 拍板 |
| 退回話術 | 「盈虧比以買區計算而非現價」／「現價高於買區卻未標示分區」／「分母過小仍給出盈虧比」 |
| 現況 | ⚠ 雙口徑已實作（分支 `feat/r1-risk-reward-basis`），顯示層改以現價為主；否決門檻未切換（R1-b 待 G1） |

**為什麼兩個口徑不能只留一個**：買區口徑回答「回到我的價位後划不划算」，現價口徑回答「我現在進場划不划算」。卡片是跟現價一起顯示的，使用者讀成後者。VRSN 實測兩者差近一個量級（1.78 vs 0.20）。

**實作時發現的不變式（重要）**：`buildBuyZone` 的上緣定義是 `min(anchor × 1.004, price × 0.999)`，**恆低於現價**。也就是說「現價高於買區上緣」不是偶發情境，而是**每次分析都成立**——買區口徑的盈虧比因此**系統性偏高**，不是個案誤差。這條不變式寫成單測（`tests/risk-reward-basis-unit.cjs` 第 10 條），若哪天允許買區高於現價，本條與相關文案必須重算。

**R1-b 待拍板的影響**：若把否決門檻從買區口徑切到現價口徑，`rrMin = 1.2` 的通過率會明顯下降（VRSN 類「版塊落後 + 追高」會被否決）。這是**行為變更**，不在 R1-a 範圍，需 G1 一併決定。

---

## 3. 標準二：Market Regime 三態門檻

### 3.1 為什麼是三態，而程式裡是四態

`lib/regime.js` 刻意用四態（`bull/caution/recovery/bear`）表達「轉折」，這是它的價值，不應改掉。三態是**給使用者的決策語言**（進攻／震盪／防守），四態是**給模型的狀態語言**。兩者用一張映射表接起來，不新增第五套模型。

### 3.2 輸入（全部是現有欄位）

| 代號 | 欄位路徑 | 語意 | 本次值 |
| :-- | :-- | :-- | :-- |
| A | `stats.marketRegime.key` | 慢訊號：指數 vs MA200＋斜率 | `recovery` |
| B | `thermometer.temperature` | 快訊號：4 因子逆風計數 | `hot` |
| C | `thermometer.factors[vol].value`（FRED `VIXCLS`） | 波動 | `18.46` |
| D | `thermometer.factors[credit].value`（FRED `BAMLH0A0HYM2`） | 信用 | `3.48` |
| E | `stats.marketBreadth.level` | 寬度 | `PRESSURE` |

### 3.3 映射表（門檻沿用程式既有常數，不另立）

| 維度 | Risk-On | Choppy | Risk-Off |
| :-- | :-- | :-- | :-- |
| A 趨勢（慢） | `bull` | `caution` | `recovery`、`bear` |
| B 環境（快） | `hot` | `warm` | `cool`、`cold` |
| C VIX | `< 20`（`calm 15` / `normal 20`） | `20 – 25` | `≥ 25`（`≥ 30` 為恐慌） |
| D 高收益債利差 | `< 4.5`（`tight 3.5`） | `4.5 – 5.5` | `≥ 5.5`（`≥ 7` 為壓力） |
| E 寬度 | `UPTREND` | `PRESSURE` | `CORRECTION` |

來源：`market-thermometer.js` 的 `thresholds`、`market-breadth.js` 的 `level`。**不新增門檻數字**——新增就要回測，回測不在本輪範圍。

### 3.4 裁決演算法：防禦優先（Most Conservative Wins）

```
inputs: A,B,C,D,E  （缺值視為 unknown，不參與但需記錄）

votes = [map(A), map(B), map(C), map(D), map(E)]   // 各自 ∈ {risk_on, choppy, risk_off, unknown}

if any(votes) == risk_off   → regimeState = risk_off
elif any(votes) == choppy   → regimeState = choppy
elif all(votes) in {risk_on} → regimeState = risk_on
else                        → regimeState = choppy   // 全部 unknown 時，不假裝順風

regimeBasis = 觸發最保守結論的那幾條（必須可回溯到欄位與值）
regimeSubState = recovery ? 'trial' : null           // 允許「Risk-Off・可小倉試單」
```

**為什麼取最保守而不是多數票**：四個維度的失效代價不對稱——誤判 Risk-On 的損失是真金白銀，誤判 Risk-Off 的損失是少賺。多數票會讓「3 個順風 + 1 個破線」變成順風，而那個破線往往是最早的訊號（溫度計自己的 `conflicts` 就在講這件事）。

**`unknown` 的處理**：`regimeAdvice` 目前對 `unknown` 給 1.0 倍（「缺資料是我們的問題」），這在部位建議上成立；但在 `regimeState` 上**不可**把 unknown 讀成 risk_on，否則就變成「查不到資料 → 顯示順風」。本文件規定 unknown 一律降級為 `choppy` 並在文案寫明「部分因子缺資料」。

### 3.5 套用到今天的實測（2026-12-05）

| 維度 | 值 | 判定 |
| :-- | :-- | :-- |
| A | `recovery` | **risk_off** |
| B | `hot` | risk_on |
| C | `18.46` | risk_on |
| D | `3.48` | risk_on |
| E | `PRESSURE` | choppy |

→ `regimeState = risk_off`（`subState = trial`），`regimeBasis = [A(recovery), E(PRESSURE)]`。

**這和現在畫面上寫的「順風 / 風險預算 1%」直接衝突。** 這不是 bug 修復，是**定義變更**——所以停下來等 G0 拍板（見 §5 D1）。若你認為 `recovery` 應該算 Choppy，整份映射只需改一格，其餘不動。

### 3.6 輸出契約（`regime` 區塊，建議欄位名）

```json
{
  "regimeState": "risk_off",
  "regimeLabel": "防守",
  "regimeSubState": "trial",
  "regimeBasis": [
    { "field": "marketRegime.key", "value": "recovery", "threshold": "price < ma200", "vote": "risk_off" },
    { "field": "marketBreadth.level", "value": "PRESSURE", "threshold": "!= UPTREND", "vote": "choppy" }
  ],
  "riskPct": 0.5,
  "asOf": "2026-12-05T07:35:00+08:00",
  "degraded": [],
  "note": "指數跌破 200 日均線（-0.9%），依防禦優先原則定調為防守；僅允許小倉試單"
}
```

向後相容：既有 `actionPlan.regime{temperature, label, multiplier}` 與 `stats.marketRegime{key, label, hint}` **保留不動**，新欄位並存。前端可先只顯示 `regimeState`，舊欄位繼續供既有元件使用。

---

## 4. 缺口清單（現有 AI 輸出 vs 四大標準）

依「影響決策正確性的程度 × 修復成本」排序，直接作為角色三下一輪的工單順序。

| 優先 | 缺口 | 證據 | 對應標準 | 建議責任 |
| :-- | :-- | :-- | :-- | :-- |
| **P0-1** | 個股評分與建議**完全不含版塊象限**，三層共振斷鏈 | `/api/analyze` 無 `sector`；VRSN(XLK `lagging`) 仍給「偏多」 | S2 | 角色三（`screener`/`action-synthesis` 接 RRG） |
| **P0-2** | 無 `invalidation` / `thesis` / `bearCase` 結構欄位，AI 輸出**不可機檢** | `ai` 區塊只有長段落；`actionPlan` 無失效條件欄位 | S3 | 角色三（schema）＋ Prompt |
| **P0-3** | 兩套體制模型並存且結論不一致（0.5% vs 1.0%） | `regimeAdvice.multiplier 0.5` vs `actionPlan.regime.multiplier 1` | S1 | 角色五定規則（§3）＋角色三實作 |
| **P1-1** ✅ | `riskReward` 以買區計算，非現價 | VRSN 顯示 1.78，現價算 0.20 | S5 | **R1 主線（進行中）**：角色三雙口徑 → 角色二顯示主次 |
| **P1-2** | 無 `confidenceCap`，信心度與資料新鮮度未綁定 | `probabilities.confidence = high`，無 stale 判斷 | S4 | 角色三 |
| **P1-3** | 首頁無體制定調條（只有溫度計卡片） | `renderRegime` 僅存在於 `screen.js` / `digest.js` | S1 | 角色二 |
| **P2-1** | `ledger` 無 `regimeAtEntry`，**無法分體制復盤** | `grep regime lib/picks-tracker.js` 0 命中 | S4 | 角色三（新紀錄先寫，舊紀錄留空） |
| **P2-2** | 宏觀 AI 只有散文，沒有行動結論 | `llm.text` 400 字，無「進攻／觀望／防守」 | S3 | 角色三（Prompt 加結論欄位） |

### 4.1 閘門 8 的觸發條件（2026-12-05 補充原則）

閘門 8 **採條件觸發**，不是每個 PR 都跑：

- **強制執行**：改動涉及 ①分析演算法 ②評分權重 ③選股條件 ④AI Prompt ⑤分析卡片（四要素／regime／共振顯示）。
- **可豁免**：純工程／維運修復（`render.yaml`、CSS、`sw.js`、部署腳本、純效能重構），於交接單註明 `Gate 8: N/A` 即可。
- 判斷原則：**「這次改動會不會改變使用者看到的結論？」** 會 → 跑；不會 → 豁免並註明理由。
- 誤判處理：先標 N/A 上線、事後被角色五抽查發現結論有變 → 當成 P0 流程缺陷回報，不追究個人。

---

## 5. G0 拍板結論（2026-12-05 已核定）

| # | 決策 | 核定結果 | 生效範圍 |
| :-- | :-- | :-- | :-- |
| **D1** | `recovery`（跌破 MA200 但均線仍上揚）算哪一態？ | **(a) Risk-Off・試單級**（`regimeSubState = trial`） | §3.3 映射表 A 列、§3.4 的 `regimeSubState` |
| **D2** | 三態的權威來源 | **(a) 防禦優先合成**，溫度計與 regime 兩個原始值保留為證據 | §3.4 演算法 |
| **D3** | `unknown` 時的顯示 | **(a) 降級 Choppy ＋ 明寫缺哪個因子** | §3.4 註、S1 文案 |
| **D4** | 四要素缺項行為 | **(a) 拒答該段並顯示「未提供」**，不以模板補空話 | S3、角色二卡片 |

**核定效力**：本文件自 `v1.0` 起**作為驗收依據**（角色四閘門 8、角色六 Design QA 均可引用）。若日後要改任一決策，只需改對應一格，並在本節追加一行變更記錄——不重寫全文。

**本輪一併新增**：S5 盈虧比口徑（R1 主線，見 §2）。它不依賴 D1–D4，可獨立實作。

---

## 6. 驗收方式（給角色四的閘門 8 規格草稿）

| 檢查 | 方式 | 通過條件 |
| :-- | :-- | :-- |
| S1 體制存在 | 打 `/api/analyze`、`/api/market-thermometer`，檢查 `regimeState` | 存在且 ∈ 三態 |
| S1 硬規則 | 篩 `regimeState = risk_off` 且 `verdict.tone = positive` 的樣本 | 100% 帶 `riskNote` 且 `riskPct ≤ 0.5` |
| S2 共振 | 對 `quadrant ∈ {lagging, weakening}` 的版塊取 3 檔 | `resonance.state = conflict` 且 tag 非空 |
| S3 四要素 | 抽 10 筆 AI 建議 | 四欄位齊全率 100%；`riskRewardAtPrice` 與手算誤差 < 0.01 |
| S3 價位來源 | 檢查 `keyLevels.source` / `asOf` | 100% 非空且 `asOf` 與 `pred.asOf` 同源 |
| **S5 雙口徑存在** | 打 `/api/analyze`，檢查 `buyZone.{riskRewardAtPrice,riskRewardAtZone,rrStatus,entryZoneState}` 與 `actionPlan.levels` 同名欄位 | 100% 存在；`riskRewardAtZone === riskReward` |
| **S5 現價口徑正確** | 抽 10 檔，用 `snapshot.price` / `target` / `stopLoss` 手算 | 與 `riskRewardAtPrice` 誤差 < 0.02 |
| **S5 邊界不給假數字** | 篩 `rrStatus ≠ ok` 的樣本，看畫面 | 顯示「不適用」＋原因，且**不得**同時顯示買區數字當主數字 |
| **S5 門檻口徑一致（R1-b 前）** | 檢查否決理由文字 | 若宣稱「盈虧比不足」必須說明是哪個口徑，不得混淆 |
| S4 降級 | 注入 `degraded=['news']` fixture | `confidence` 自動降至 `medium` 以下且有 disclaimer |
| 閘門豁免 | 檢查交接單 | 純維運 PR 有 `Gate 8: N/A` 與理由 |

---

## 7. 附錄：抽樣證據

原始檔（本次工作區，不進 repo）：

| 檔案 | 端點 | 大小 |
| :-- | :-- | :-- |
| `samples/thermometer.json` | `/api/market-thermometer` | 2.0 KB |
| `samples/rrg.json` | `/api/rrg` | 165 KB |
| `samples/interpret-macro.json` | `/api/interpret?scope=macro&mode=llm` | 5.8 KB |
| `samples/analyze-AAPL.json` | `/api/analyze?symbol=AAPL` | 66.9 KB |
| `samples/analyze-BF-B.json` | `/api/analyze?symbol=BF-B` | 60.2 KB |
| `samples/analyze-VRSN.json` | `/api/analyze?symbol=VRSN` | 63.0 KB |
| `samples/newsai-AAPL.json` | `/api/stock-news-ai?symbol=AAPL` | 48.7 KB |
| `samples/sectormacro.json` | `/api/sector-macro-ai?mode=auto` | 29.0 KB |
| `samples/screen.json` | `/api/screen` | 219 KB |

重現指令：

```bash
curl -s "https://stock-entry-analyzer.onrender.com/api/market-thermometer"
curl -s "https://stock-entry-analyzer.onrender.com/api/analyze?symbol=VRSN"
curl -s "https://stock-entry-analyzer.onrender.com/api/stock-news-ai?symbol=AAPL&mode=auto"
```

---

**G1 交接**：S5（盈虧比口徑）已在 `feat/r1-risk-reward-basis` 實作完成，含 10 條單測；停在 G1 待專案擁有者放行，未 push、未合併。放行後才動 R1-b（否決門檻切換）與 §4 其餘 P0 工單。R2（K 線手勢／全屏／圖表體檢）依排程等 R1 合併後接手。
