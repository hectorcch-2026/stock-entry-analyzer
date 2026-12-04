# 界面更改指引 — 五模組重構

> 對象：`https://stock-entry-analyzer.onrender.com/`（本地 `public/index.html`，2,337 行；7 個視圖、46 個 `/api` 路徑、75 個 `lib/*.js` 模組）
> 參考：MSN Money 三欄佈局（`msn.com/en-xl/money`）
> 版本：v1.0 · 2026-12-03
> **鐵律：現有分析模型一個都不能刪。** 本文件所有「移動」都是搬位置、換容器，不是刪功能。

---

## 0. 一句話總結

現在是「**8 個功能頁各自長滾動**」（K 線預測頁 1,063px、AI 選股 5,734px、宏觀 6,236px、版塊 3,716px，全靠垂直捲動）；
目標是「**四欄一體的工作台**」——左邊常駐觀察清單、中間是內容主舞台、上欄常駐市場脈動、右邊是延伸資訊，用**位置**取代**捲動**來組織資訊密度。

---

## 1. 兩站差異比對

### 1.1 版面骨架

| 維度 | 現站 | MSN | 差距 |
|---|---|---|---|
| 頂部 | 品牌 + 7 導覽 + 狀態燈（62px 單列） | 一級導覽 + **常駐滾動報價條** | 缺「上欄市場脈動」，市場資訊藏在 predict 頁的 `cf-grid` 裡 |
| 主體 | 單欄 `100px` 邊距，寬 1240 | **左 300 / 中 610 / 右 300 三欄** | 缺左右常駐欄，所有次要資訊都被塞進主欄造成長滾動 |
| 資訊組織 | 垂直堆疊，`scrollHeight` 1,596–6,769px | 卡片網格流（300–610px 模組） | 使用者要記「東西在第幾屏」 |
| 個股切換 | 須回首頁 `predict` 的搜尋框 | 左欄自選股一點即換 | 切換成本高，無法快速比對多檔 |
| K 線圖 | 只在 `predict` 頁、固定日/週 | 個股頁自帶 `1D/5D/1M/3M/YTD/1Y/3Y/5Y/Max` | 無小時線，無放大 |

### 1.2 功能缺口

| 需求 | 現站狀態 | 結論 |
|---|---|---|
| 小時線 | `/api/kline` 白名單只有 `['1d','1wk']` | **後端需擴充**（實測 `5d/1h`→33 根、`1mo/1h`→144 根，可行） |
| 可放大 K 線 | 有框選分析，無全螢幕/縮放 | 需新增 lightbox |
| 點觀察股→以 K 線取代新聞 | 無此互動 | 需新增「新聞區 ←→ K 線區」切換態 |
| 新聞置中並分析當日主要新聞 | 新聞在 `predict` 的子標籤內，非首頁 | 需抽成首頁主軸 |
| 左欄顯示單日走勢 | 觀察清單只有 `symbol/name/addedAt` | 需新增 sparkline + 漲跌欄位 |

### 1.3 現站必須保留的資產（不可刪）

- **46 個 `/api` 路徑**（其中 6 支是 `/api/diag*` 診斷用，40 支是功能端點）、**75 個 `lib/*.js` 模組**（含 `analyzer` / `forecast` / `credibility` / `advtools` / `committee` / `vcp` / `rrg` / `sector-flow` / `market-thermometer` / `index-confluence` / `news-keywords` / `news-sides` / `news-viewpoints` / `range-ai` / `peak-core` / `trough-core` 等）
- **7 個視圖內共 63 個區塊**（H2 43 張卡 + H3 20 個子區塊，清單見附錄 A）

---

## 2. 五模組總覽

```
┌──────────────────────────────────────────────────────────────────────┐
│  ① 主頁    ② 個股分析    ③ 股票篩選    ④ 推介追蹤    ⑤ 版塊輪動      │
├──────────────────────────────────────────────────────────────────────┤
│  ┌─ 上欄：市場脈動（常駐，所有模組共用）────────────────────────────┐  │
│  │  ES 7391 -0.20% │ NQ 27385 +0.4% │ YM 51057 │ SOX 9627 │ VIX 19.01│  │
│  └──────────────────────────────────────────────────────────────────┘  │
│  ┌─────────┬──────────────────────────────────┬─────────────────┐     │
│  │ 左 300  │        中 610（彈性）             │   右 300        │     │
│  │         │                                   │                 │     │
│  │ 觀察清單 │          主舞台                   │   延伸資訊      │     │
│  │ (常駐)  │   （依模組切換內容）              │  （依模組切換） │     │
│  └─────────┴──────────────────────────────────┴─────────────────┘     │
└──────────────────────────────────────────────────────────────────────┘
```

**Grid 定義**

```css
.workbench{
  display:grid;
  grid-template-columns: 300px minmax(0, 1fr) 300px;
  gap: 0 20px;
  max-width: 1440px; margin: 0 auto; padding: 0 24px;
}
/* 1180px 以下收成兩欄：右欄降到中欄下方 */
@media (max-width: 1180px){
  .workbench{ grid-template-columns: 280px minmax(0,1fr); }
  .rail-right{ grid-column: 1 / -1; }
}
/* 820px 以下單欄：左欄變成可折疊抽屜 */
@media (max-width: 820px){
  .workbench{ grid-template-columns: 1fr; }
  .rail-left{
    position: fixed; left:0; top:0; bottom:0; width: 300px; z-index: 60;
    transform: translateX(-100%); transition: transform .22s;
    box-shadow: 4px 0 24px -8px rgba(16,24,40,.2);
  }
  .rail-left.is-open{ transform: none; }
}
```

**模組切換**

沿用現有 hash 路由機制（`public/index.html` 已有 `#/predict` 等），改為：

| 模組 | hash | 對應現有視圖 |
|---|---|---|
| 主頁 | `#/home` | **新**（回收 `predict` 的新聞 + `cf-grid`） |
| 個股分析 | `#/stock/AAPL` | `#/predict` 的全部內容 |
| 股票篩選 | `#/screen` | `#/screen`（AI 選股） |
| 推介追蹤 | `#/tracker` | `#/tracker` + `#/watch` 合併 |
| 版塊輪動 | `#/rrg` | `#/rrg` + `#/macro` 合併 |

> `#/vcp` 不放導覽，但**不刪**——移到股票篩選頁的第三個標籤（見 §5）。

---

## 3. 模組一：主頁

### 3.1 佈局

```
┌─────────────┬────────────────────────────────┐
│ 左 300      │ 中 610（彈性）                  │
│             │                                │
│ 觀察清單     │  ┌─ 標籤列 ─────────────────┐  │
│ ┌─────────┐ │  │ 新聞 │ 市場 │ 觀察清單   │  │
│ │AAPL  ╱╲ │ │  └──────────────────────────┘  │
│ │350.95   │ │                                │
│ │+1.24%   │ │   ╔══════════════════════════╗ │
│ │╱sparkline│ │   ║   新聞主區（置中）        ║ │
│ ├─────────┤ │   ║                          ║ │
│ │MSFT  ╱╲ │ │   ║  今日主要新聞 3–5 則      ║ │
│ │476.54   │ │   ║  + 當日市場敘事分析       ║ │
│ │-0.31%   │ │   ║                          ║ │
│ ├─────────┤ │   ╚══════════════════════════╝ │
│ │NVDA ... │ │                                │
│ └─────────┘ │                                │
│ [+ 加入]    │                                │
└─────────────┴────────────────────────────────┘
```

> **右欄在此模組留空**（或放「今日擇要」的 4 個關鍵指標），讓新聞區視覺上真正居中——這是需求「新聞置中」的實作方式：**左右對稱留白，而非強制置中**。

### 3.2 標籤一：新聞（預設）

**內容結構**

| 區塊 | 來源 | 呈現 |
|---|---|---|
| ① 今日主要新聞 | `/api/news`（現有，回 7–30 則） | 3–5 則大卡：標題 18px / 來源 / 時間 / 一句摘要 |
| ② 當日敘事分析 | **新端點** `/api/news/digest`（詳見 §8） | 300–400 字，說明「今天這批新聞共同指向什麼」 |
| ③ 影響標的 | `news.items[].relatedTickers` | 膠囊列，點擊→切到該股個股分析 |
| ④ 多空傾向 | 沿用 `lib/news-sides.js` | 左右兩欄，紅漲綠跌配色 |

**「分析當日主要新聞」的實作**

現站 `stock-news-ai` 是**單股**粒度。首頁需要**全市場**粒度，建議新增 `GET /api/news/digest?market=us&limit=20`：

```json
{
  "ok": true,
  "asOf": "2026-12-03",
  "window": { "days": 1 },
  "topStories": [
    { "title": "...", "publisher": "...", "time": 1796286736000,
      "tickers": ["AAPL","MSFT"], "why": "與 AAPL 的 15% 營收成長直接相關" }
  ],
  "narrative": "今天 12 則主要新聞中，7 則圍繞 AI 資本支出…",
  "sectors": [{ "key": "XLK", "stance": "positive", "reason": "..." }],
  "caveats": ["僅 tier 2 來源，無官方財報交叉驗證"]
}
```

實作方式：**複用** `lib/news-keywords.js` + `lib/news-hub.js` + `lib/ai-analyst.js`，把 `stock-news-ai` 的 prompt 從「單股」放寬到「多股 + 版塊」。不新增模型，只是換輸入範圍。

### 3.3 標籤二：市場

沿用現有 `cf-grid`（4 大指數共振）與「今日擇要」，但**重新排版為上欄 + 中欄兩段**：

- **上欄**（常駐，全站可見）：ES / NQ / YM / SOX / VIX 五個報價膠囊，含漲跌與共振分數
- **中欄**：指數走勢圖（現有 `#priceChart`）+ 今日擇要全文 + 市場寬度（`market-breadth`）+ 環境溫度計（`market-thermometer`）

### 3.4 標籤三：觀察清單

現站 `#/watch` 只有 334px 高（`symbol/name/addedAt/note` 四個欄位）。需要擴充為**左欄常駐版**：

| 欄位 | 來源 | 說明 |
|---|---|---|
| 代碼 | `watchlist.items[].symbol` | 已有 |
| 名稱 | `.name` | 已有 |
| 現價 | **新** `/api/quote?symbols=` 批次 | 需新增 |
| 單日漲跌 | 同上 | `changePct` |
| 單日走勢 | 同上 | 20 點 `sparkline`（原生 SVG，30×16px） |
| 今日 vs 買區 | `/api/analyze` 的 `buyZone` | 可選，載入較慢 |

**批次報價端點**（新）

```
GET /api/quote?symbols=AAPL,MSFT,NVDA
→ { ok, asOf, quotes: [{ symbol, price, changePct, change, prevClose,
                          dayHigh, dayLow, spark: [..20 點..] }] }
```

實作：複用 `lib/yahoo.js` 的 `chart(symbol, '1d', '5m')`，一次多檔並行，結果快取 60 秒。

### 3.5 核心互動：點觀察股 → K 線取代新聞

這是本模組最關鍵的互動。

**狀態機**

```
┌────────────┐  點左欄任一列   ┌──────────────────┐
│  NEWS 態   │ ─────────────→ │   CHART 態        │
│ (新聞主區) │                │ (K 線取代新聞區)   │
│            │ ←───────────── │                  │
└────────────┘  點「返回新聞」 └──────────────────┘
       ↑                              │
       └──────────────────────────────┘
              按 Esc 或點空白
```

**CHART 態的結構**

```
┌────────────────────────────────────────────────────┐
│ ← 返回新聞     AAPL 350.95  +1.24%  [+ 放大]        │
├────────────────────────────────────────────────────┤
│  1H │ 1D │ 1W          ← 週期切換                   │
├────────────────────────────────────────────────────┤
│                                                    │
│         K 線圖（現有 index-kline.js）               │
│         含均線 / 布林 / 成交量                       │
│                                                    │
├────────────────────────────────────────────────────┤
│ 技術指標解讀（水平捲動膠囊列）                        │
│ RSI 52.2 中性 │ MACD -0.77 綠柱 │ ATR 2.17% │       │
│ 布林帶寬 4.98% │ 量能 0.88x │ 趨勢 +0.125%/日 │      │
└────────────────────────────────────────────────────┘
```

**「整合現有技術分析工具及解讀各項指標」的實作**

現站 `#/predict` 實測共 **18 張 H2 卡 + 12 個 H3 子區塊**。其中 2 張在子標籤之外（`welcome-card` 的「即時判斷進場時機」、查詢區的「推薦依據」），16 張分佈在 4 個子標籤內：

| 子標籤 | H2 卡 | H3 | 卡名 |
|---|---|---|---|
| （子標籤外） | 2 | 0 | 即時判斷進場時機／推薦依據 |
| 決策 | 4 | 1 | 建議買入區間／準確度與獲利機率／K 線區間預測／統計可信度與區間位置 + 「80% 區間相對現價的位置」 |
| 技術 | 9 | 1 | 價格走勢與技術位／區域選取分析／AI 多空委員會／關鍵技術位／各週期均線位置／近期高低點與斐波那契回撤／買入位判斷依據／歷史回測明細／進階技術分析 + 「區域分析」 |
| 基本面 | 1 | 0 | 個股財報 |
| 新聞 | 2 | 10 | 新聞與 AI 分析（含 10 個 H3）／價格異動與新聞通知 |
| **合計** | **18** | **12** | |

在 CHART 態下：

1. **圖上直接疊加**：沿用 `index-kline.js` 已有的圖層開關。經本次定案，個股圖層**固定為 10 個**（見 §3.8），首頁指數圖維持 5 個，兩者不可混用
2. **圖下指標解讀帶**：把 `analyze.snapshot` 的 **15 項**指標（`price` / `mas` / `rsi` / `macd` / `atr` / `atrPct` / `adrPct` / `stage2` / `distMa20Atr` / `ret63` / `vcp` / `convergence` / `boll` / `volume` / `trendSlope`）橫向排列，**點任一指標 → 展開該指標的 `rationale` 段落**
3. **不重複建模**：指標值與解讀文字全部來自現有 `/api/analyze` 的 `snapshot` + `rationale`，前端只做「指標 ↔ 解讀段落」的對應

> 關鍵：`rationale` 目前是 6 段（現價與技術位 / 均線結構 / 量價與異動 / 波動與風險 / 歷史數據模型 / 綜合結論）。要做「點指標→看解讀」，需在 `lib/interpret.js` 輸出中為每段加上 `keys: ['rsi','macd']` 標記，建立指標到段落的映射。**這是加標記，不是改模型。**

### 3.6 週期切換：小時 / 日 / 週

**後端改動（必要）**

`server.js` 第 1058 行：

```js
// 現況
const RANGES = ['3mo', '6mo', '1y', '2y', '5y'];
const INTERVALS = ['1d', '1wk'];

// 改為
const RANGES = ['5d', '1mo', '3mo', '6mo', '1y', '2y', '5y'];
const INTERVALS = ['1h', '1d', '1wk'];
```

**週期 → (range, interval) 映射**（前端固定組合，避免任意組合打爆上游）

| 週期 | range | interval | 實測根數 |
|---|---|---|---|
| `1H` | `5d` | `1h` | 33 |
| `1H`（長） | `1mo` | `1h` | 144 |
| `1D` | `1y` | `1d` | 251 |
| `1W` | `5y` | `1wk` | 260 |

**注意事項**

- `1h` 資料 Yahoo 只保留約 730 天，`range` 超過 `1mo` 會自動降級為日線 → 前端在 `range=3mo&interval=1h` 時要偵測並提示「小時線僅支援最近 1 個月」
- `cross-market.js` 的 `cacheKeyOf(range, interval)` 已是 `range|interval` 複合鍵，**無需改動快取邏輯**
- 港股 `1h` 實測可用，但盤中休息時段會缺根，需在圖上留白而非壓縮（沿用現有 gap 處理）
- 分鐘級參數**不可**外洩成任意字串（現有註解已說明這是防跳板設計），維持白名單

### 3.7 可放大 K 線

**實作**：點 K 線區右上「放大」→ 全螢幕 overlay

```
┌─────────────────────────────────────────────────────────┐
│  AAPL 350.95 +1.24%          1H 1D 1W      [✕ 關閉]     │
├─────────────────────────────────────────────────────────┤
│                                                         │
│              K 線（滿版，高度 = 88vh）                    │
│                                                         │
│              底部：成交量 + 指標副圖                       │
├─────────────────────────────────────────────────────────┤
│  圖層開關：見頂 支撐壓力 見底 布林 量能 籌碼                │
│            五均線 Fib八階 通道 缺口                        │
└─────────────────────────────────────────────────────────┘
```

- 用 `position:fixed; inset:0; z-index:80`，不改 DOM 樹（把現有 SVG 移進 overlay 再移回）
- `ResizeObserver` 監聽容器寬度，重算 `viewBox`——**現站已踩過「viewBox 與實際寬度脫鉤會放大字級」的坑，必須保持 viewBox 寬度 ≈ 渲染寬度**
- 支援 `Esc` 關閉、滾輪縮放時間軸（沿用現有框選手勢的 `svgX()` 換算）
- 放大後圖層開關沿用 §3.8 的 10 個，**不額外增減**

---

### 3.8 圖層定案：固定 10 個

本節取代先前「13 個圖層」的所有描述。

**定案清單**

| # | 圖層 | `overlays` key | 預設 | 資料來源 | 移除原因 |
|---|---|---|---|---|---|
| 1 | 見頂 | `peak` | 關 | `lib/peak-core.js` | — |
| 2 | 支撐壓力 | `levels` | **開** | `app.js` 內計算 | — |
| 3 | 見底 | `trough` | 關 | `lib/trough-core.js` | — |
| 4 | 布林 | `boll` | 關 | `snapshot.boll` | — |
| 5 | 量能 | `vol` | 關 | `snapshot.volume` | — |
| 6 | 籌碼分佈 | `vp` | **開** | `app.js` 內計算 | — |
| 7 | 五均線 | `cmma` | 關 | `lib/cm-tools.js` | — |
| 8 | Fib 八階 | `fib` | 關 | `lib/cm-tools.js` | — |
| 9 | 通道 | `chan` | 關 | `lib/cm-tools.js` | — |
| 10 | 缺口／內包 | `gaps` | 關 | `lib/cm-tools.js` | — |

**刪除的 3 個**

| 圖層 | `overlays` key | 刪除理由 | 是否影響分析模型 |
|---|---|---|---|
| 均線 | `ma` | 與「五均線」語義重疊：`ma` 是 MA5/10/20/60 四條短均線，`cmma` 是 EMA8/21 + SMA50/100/200 五條。同時存在就是 9 條線壓在 K 線上 | **不影響**。均線計算仍在 `lib/peak-core.js`（15 處）、`lib/trough-core.js`（15 處）、`lib/cm-tools.js`（18 處）內部執行——刪的是「畫不畫」，不是「算不算」 |
| 趨勢 | `trend` | 畫 EMA12/26+MA50 與轉折箭頭。轉折定位功能已由「見頂／見底」兩個信號圖層承接，箭頭本身是提示而非決策依據 | **部分影響**：`/api/trend-backtest` 的「歷史準確率」區塊（`#trendStats`）失去對應圖層。建議**保留該區塊**（它是有統計依據的參考資訊），僅不再隨圖層開關顯示 |
| FVG 缺口 | `fvg` | 與「缺口／內包」（`gaps`）重疊：`fvg` 畫 Fair Value Gap 填色帶，`gaps` 畫未回補缺口虛線框 + Inside Bar 三角。兩者標記同一類價格現象，同時開會互相干擾 | **不影響**。FVG 計算在 `lib/cm-tools.js` 的 `fourTools` 內，`gaps` 圖層仍會用到 |

**預設狀態的連帶調整**

原預設 `ma: true, trend: true, fvg: true` 三個都開，刪除後預設開啟數從 5 降為 **2**（`levels` + `vp`）：

```js
// 刪除前（13 個 key，5 個預設開啟）
overlays: { ma: true, levels: true, vp: true, fvg: true, boll: false, vol: false,
            trend: true, peak: false, trough: false, cmma: false, fib: false,
            chan: false, gaps: false }

// 刪除後（10 個 key，2 個預設開啟）
overlays: { peak: false, levels: true, trough: false, boll: false, vol: false,
            vp: true, cmma: false, fib: false, chan: false, gaps: false }
```

> `#chartLayersCount` 的靜態初值目前寫死「5 項開啟」，
> 必須同步改為「**2 項開啟**」，否則載入瞬間會說錯話（該值由
> `updateLayersCount()` 在 init 後覆寫，但靜態值仍要對）。

**MODES 預設組合必須重算**

`app.js` 的 `MODES` 三個組合都設定了 `ma`／`trend`／`fvg`，刪除後不重算會出現「切模式時把已刪的 key 寫回 `state.overlays`」的情形——不會報錯，但會讓 `updateLayersCount()` 數到不存在的圖層：

```js
// 刪除前
structure: { ma: false, trend: true,  levels: true, vp: true,  fvg: true,  boll: false, vol: false }
confirm:   { ma: false, trend: false, levels: true, vp: false, fvg: true,  boll: false, vol: true }
execute:   { ma: false, trend: false, levels: true, vp: false, fvg: true,  boll: false, vol: false }
tools:     { ma: false, trend: true,  levels: true, vp: false, fvg: false, boll: false, vol: true,
             cmma: true, fib: true, chan: true, gaps: true }

// 刪除後（只留 10 個 key 內的元素）
structure: { levels: true,  vp: true,  boll: false, vol: false }
confirm:   { levels: true,  vp: false, boll: false, vol: true  }
execute:   { levels: true,  vp: false, boll: false, vol: false }
tools:     { levels: true,  vp: false, boll: false, vol: true,
             cmma: true, fib: true, chan: true, gaps: true }
```

> `applyMode` 只覆寫 preset 裡出現的 key，所以 `peak`／`trough` 仍保留使用者選擇——這個設計不變。
> 但原本「四工具模式為什麼留著 trend」的那段註解（`app.js:5311`）已失去對象，必須一併刪除，否則註解會描述一個不存在的圖層。

**測試影響（必須同步修正，否則會紅）**

| 測試檔 | 測什麼 | 處理 |
|---|---|---|
| `tests/chart-overlays.mjs` | 點 `data-overlay="fvg"` 與 `data-overlay="vp"` | `fvg` 已刪 → 改測 `gaps`；`vp` 保留不動 |
| `tests/trend-signals.mjs` | 點 `data-overlay="trend"` | 圖層已刪 → 整個檔案改為驗證「見頂／見底信號仍可切換」，或標記為 `test:legacy` 不再進 `test:all` |

**UI 文案要一起改的三處**

1. `index.html:585` 的 `<span id="chartLayersCount">5 項開啟</span>` → `2 項開啟`
2. `index.html:578` 附近的註解「**不刪除任何一顆**——13 個圖層功能全部保留」→ 改為「10 個圖層」
3. `app.js:5339` 註解「13 顆圖層移進 `<details>`」→ 改為「10 顆」
4. `app.js:5296` 四工具模式那段「為什麼留著 trend」的五行說明 → 整段刪除

**驗收**

改完後 `#chartLayers` 內應有 **10 個** `<button data-overlay>`，且不存在 `ma`／`trend`／`fvg` 三個 key：

```bash
grep -oE 'data-overlay="[a-z]+"' public/index.html | wc -l   # 應為 10（不含框選工具鈕）
grep -cE 'data-overlay="(ma|trend|fvg)"' public/index.html   # 應為 0
```

**與附錄 E 的數字關係（必讀，否則會照著錯誤數字動手）**

本節是**決策**，不是既成事實。截至本文撰寫時，程式碼仍是改動前的 13 個圖層——`app.js` 的 `overlays` 有 13 個 key，`index.html` 有 13 顆圖層鈕，`ma`／`trend`／`fvg` 三顆都還在。

而附錄 E 新增了第 14 個圖層「進場型態」。兩者疊起來的實際演進是：

```
現在（程式碼實況）        13 個
  ↓ 執行本節 §3.8          −3（ma / trend / fvg）
                          10 個
  ↓ 執行附錄 E             +1（pattern）
                          11 個   ← 最終目標
```

所以：

| 文件位置 | 寫的數字 | 描述的是 | 是否要改 |
|---|---|---|---|
| §3.8 定案表 | 10 | **刪完 3 個之後、加 pattern 之前**的中間狀態 | 不用改，但要理解它不含 pattern |
| 附錄 E.0 | 第 14 個 | **加 pattern 當時的程式碼實況**（13 + 1） | 不用改，但它假設 §3.8 尚未執行 |

**執行順序會決定驗收數字**：

- 若**先做 §3.8 再套附錄 E**（建議）：最終 11 顆圖層鈕、`overlays` 11 個 key、`#chartLayersCount` 靜態初值「2 項開啟」
- 若**先套附錄 E 再做 §3.8**：中途會經歷 14 顆，最後同樣收斂到 11

⚠ **絕對不能把 `pattern` 一起刪掉**。若照「13 → 10」的字面去做，只挑 10 個留下，`pattern` 不在那 10 個名單裡，會被連帶刪除——而它正是附錄 E 的全部成果。刪除清單是**明確列舉**（`ma`／`trend`／`fvg` 三個），不是「保留前 10 個」。

⚠ **測試斷言是硬編碼的**。`e2e-range-analysis.cjs`、`e2e-range-ai-tool.cjs`、`e2e-pattern-layer.cjs` 三支都寫死了圖層數量。執行 §3.8 時三支都要同步改（見附錄 E.7 教訓三：正確做法是從 `state.overlays` 動態推導，而非寫死）。

---

## 4. 模組二：個股分析

`#/predict` 的全部內容**原封不動搬進來**，只改容器與左欄連動。

### 4.1 佈局

```
┌─────────────┬────────────────────────────────────────┐
│ 左 300      │ 中（彈性）                              │
│             │                                        │
│ 觀察清單     │  AAPL 350.95 +1.24%   [查詢其他標的]    │
│ （同主頁）   │  ─────────────────────────────────────  │
│             │  決策 │ 技術 │ 基本面 │ 新聞AI            │
│             │  ─────────────────────────────────────  │
│             │                                        │
│             │  ① 建議買入區間                         │
│             │  ② 準確度與獲利機率                     │
│             │  ③ K 線區間預測                         │
│             │  ④ 統計可信度與區間位置                 │
│             │  ...（共 16 卡 + 12 個 H3，全保留）      │
└─────────────┴────────────────────────────────────────┘
```

### 4.2 保留清單（一個都不能刪）

**決策標籤（4 卡 + 1 H3）**：建議買入區間、準確度與獲利機率、K 線區間預測、統計可信度與區間位置；子區塊「80% 區間相對現價的位置」

**技術標籤（9 卡 + 1 H3）**：價格走勢與技術位、區域選取分析、AI 多空委員會、關鍵技術位、各週期均線位置、近期高低點與斐波那契回撤、買入位判斷依據、歷史回測明細、進階技術分析；子區塊「區域分析」

**基本面標籤（1 卡）**：個股財報

**新聞 AI 標籤（2 卡 + 10 H3）**：新聞與 AI 分析（內含 10 個 H3：市場最在意／新聞摘要／關鍵字與主題／由關鍵字衍生的觀點／結構化匯報／看好與看跌／結合最新財務狀況的解讀／關鍵事件／對股價的潛在影響／新聞來源與內容摘要）、價格異動與新聞通知

**子標籤之外（2 卡）**：即時判斷進場時機（`welcome-card`）、推薦依據（查詢區）——這兩張屬於「這檔股票的身分與搜尋」，不該收進任何一個分析標籤

### 4.3 唯一改動

- 從「長滾動」改為「**4 個子標籤切換**」（現站已是子標籤，只是每個標籤內仍很長 → 加上**標籤內二級錨點列**，讓使用者知道這個標籤有幾張卡）
- 左欄與本模組連動：點左欄任一檔 → 直接換 `#/stock/{symbol}`，不回首頁

---

## 5. 模組三：股票篩選（對應 AI 選股）

`#/screen` 現有 5,734px 高、**3 個 H2 + 3 個 H3**（篩選條件〔含市場環境／環境溫度計／資格漏斗〕、篩選結果、每日清單怎麼產生）。重構為**三標籤**。

### 5.1 佈局

```
┌─────────────┬────────────────────────────────────────┐
│ 左 300      │ 中（彈性）                              │
│             │  篩選結果 │ VCP 候選 │ 篩選條件         │
│ 觀察清單     │  ─────────────────────────────────────  │
│             │  ┌─ 結果表 ────────────────────────┐   │
│ （同主頁）   │  │ 代碼 評分 距買區 ATR% 盈虧比 ... │   │
│             │  │ AAPL  72  0.3  2.17  1.85      │   │
│             │  │ ...（可排序，11 個 sortable）    │   │
│             │  └────────────────────────────────┘   │
└─────────────┴────────────────────────────────────────┘
```

### 5.2 三標籤內容

| 標籤 | 來源 | 說明 |
|---|---|---|
| **篩選結果** | `/api/screen` | 主表，沿用 11 個 sortable 欄位（`aiScore`/`score`/`distAtr`/`atrPct`/`rrRatio`/`changePct`/`price`/`avgVol`/`rvol`/`adtvUsd`/`troughScore`） |
| **VCP 候選** | `/api/vcp-pool` | **回收 `#/vcp` 整頁**：候選清單 + 被拒原因 + 4 條硬性門檻 + 3 條排序依據 |
| **篩選條件** | `/api/screen/meta` | 14 個可調參數（`minScore`/`maxDistAtr`/`minPrice`/`maxAtrPct`/`requirePred`/`requireTroughQuality` 等）+ 市場環境 + 資格漏斗 |

> 這一格是「不得刪減」的關鍵實現：`#/vcp` 從獨立頁降級為標籤，內容 100% 保留（6 張卡全在）。

### 5.3 互動

- 點表內任一列 → 右側滑出「快速預覽」抽屜（`/api/analyze` 的核心 5 項），或直接點代碼跳 `#/stock/{symbol}`
- 排序沿用現有 `sortBy`/`sortDir` 參數
- 篩選條件改動後，結果表即時重算（現有 `/api/screen` 已支援全部參數）

---

## 6. 模組四：推介追蹤 ＆ 模組五：版塊輪動

### 6.1 推介追蹤（`#/tracker` + `#/watch` 合併）

```
┌─────────────┬────────────────────────────────────────┐
│ 左 300      │ 中（彈性）                              │
│             │  推介記錄 │ 累計盈虧 │ 觀察清單 │ 算法說明 │
│ 觀察清單     │  ─────────────────────────────────────  │
│             │  標的  推介價 現價  報酬   狀態  持有   │
│             │  OKTA  206.28 210.34 +9.55% 持倉中 1天 │
│             │  2015.HK 48.22 44.88 -1.72% 持倉中 6天 │
└─────────────┴────────────────────────────────────────┘
```

| 標籤 | 原屬 | 保留內容 |
|---|---|---|
| 推介記錄 | `#/tracker` | H2「推介記錄」 |
| 累計盈虧 | `#/tracker` | H2「累計盈虧」＋ `summary` 全部 12 個欄位 |
| 觀察清單 | `#/watch` | H2「觀察清單」完整清單（334px → 移入標籤，左欄已有常駐版） |
| 算法說明 | `#/tracker` | H2「這些數字怎麼算的」：schedule / throttle / dailyLimit / minScore |

> `#/tracker` 實測共 **3 個 H2**：累計盈虧／推介記錄／這些數字怎麼算的。
> 上表把「累計盈虧」獨立成一個標籤，故 3 個 H2 分佈在 3 個標籤中，全數保留。

### 6.2 版塊輪動（`#/rrg` + `#/macro` 合併）

`#/rrg` 實測 **6 個 H2 + 5 個 H3**；
`#/macro` 實測 **7 個 H2**。合計 **13 個 H2 + 5 個 H3 = 18 個區塊**。

| 原視圖 | H2 | 內容 |
|---|---|---|
| `#/rrg` | 6 | 美股版塊輪動地圖／四象限輪動圖／版塊權重股／版塊熱力圖／版塊輪動 × 宏觀經濟／版塊狀態明細 |
| `#/rrg` | 5 H3 | 輪動判讀／版塊強弱排名／宏觀指標關聯／輪動與宏觀是否互相印證／接下來該看什麼 |
| `#/macro` | 7 | 宏觀經濟儀表板／宏觀指標／數據走勢／FOMC 會議時程／資料限制說明／資料字典／AI 解讀 |

**合併理由**：`sector-macro-ai` 端點本來就是把兩者交叉分析（「輪動與宏觀是否互相印證」），分兩頁反而割裂。

| 標籤 | 內容 |
|---|---|
| **四象限** | 四象限輪動圖（現有 RRG SVG） |
| **版塊強弱** | 版塊強弱排名 + 版塊權重股 + 熱力圖 |
| **宏觀** | 宏觀指標 + 數據走勢 + FOMC |
| **交叉判讀** | 輪動 × 宏觀（現有 `sector-macro-ai` 的 4 個 H3） |
| **資料字典** | `#/macro` 的資料字典 + 限制說明 |

---

## 7. 上欄：市場脈動（常駐）

全站共用，不屬於任何模組。

```
┌──────────────────────────────────────────────────────────────┐
│ ES 7391 -0.20% │ NQ 27385 +0.42% │ YM 51057 +0.63% │          │
│ SOX 9627 -1.10% │ VIX 19.01 ▼ │ 共振 7.3/11 · 黃燈壓力       │
└──────────────────────────────────────────────────────────────┘
```

- 來源：`/api/kline`（已有 5 檔）→ 抽成獨立 `GET /api/pulse`（快取 30 秒，避免全站每頁都打）
- 高度 40px，`position:sticky; top:62px`（貼在 topbar 下）
- 點任一膠囊 → 該指數的走勢圖（現有 `#priceChart` 的資產切換邏輯可直接複用）

---

## 8. 需新增的端點（2 個）

| 端點 | 用途 | 實作方式 | 複雜度 |
|---|---|---|---|
| `GET /api/quote?symbols=` | 左欄批次報價 + sparkline | 複用 `lib/yahoo.js` 的 `chart(sym,'1d','5m')`，多檔並行，快取 60s | 低 |
| `GET /api/news/digest` | 首頁當日新聞敘事 | 複用 `lib/news-keywords.js` + `news-hub.js` + `ai-analyst.js`，prompt 從單股放寬到多股 | 中 |

**同時擴充 1 個現有端點**

| 端點 | 改動 |
|---|---|
| `GET /api/kline` | `INTERVALS` 加 `'1h'`、`RANGES` 加 `'5d'`/`'1mo'`（server.js:1058） |

---

## 9. 資料呈現規則（沿用現站既有約定）

這些是現站已經建立的規則，重構時必須維持：

1. **缺資料要說「缺什麼」**，不是留白——留白會被誤讀成「值為零」
2. **紅漲綠跌**（`--up:#d92b2b`、`--down:#0f9d58`）
3. **數字等寬對齊**（`font-variant-numeric: tabular-nums`）
4. **圓角只用 3 檔**、字級 7 級階梯
5. **0 分 ≠ 無資料**：0 分要有視覺痕跡（細紅條），無資料顯示「缺」
6. **機率不用 `+` 號**：`+62.2%` 會被讀成漲幅，機率要用無號百分比
7. **`[hidden]` 要有 `:where([hidden]){display:none!important}` 兜底**

---

## 10. 實作順序（建議）

| 階段 | 內容 | 為何先做 |
|---|---|---|
| **P0** | ① `INTERVALS` 加 `1h` ② 抽 `.workbench` 三欄 grid ③ 左欄常駐觀察清單骨架 | 三欄骨架決定後續所有排版，越晚改成本越高 |
| **P1** | 主頁三標籤 + 新聞區 + CHART 態切換 | 這是本次需求的核心互動 |
| **P2** | 個股分析搬入新容器 + 左欄連動 + 週期切換 | 內容已在，主要是搬運與接線 |
| **P3** | 股票篩選三標籤（含 VCP 回收） | 純前端重組，不動後端 |
| **P4** | 推介追蹤 + 版塊輪動合併 | 同上 |
| **P5** | `/api/quote`、`/api/news/digest`、`/api/pulse` | 可先用現有端點頂著，之後再優化 |

---

## 11. 驗證清單（四尺寸）

每個階段完成後必驗：

- [ ] `overflowX === 0`（1440 / 1180 / 820 / 390）
- [ ] 無 JS 錯誤、無請求失敗
- [ ] 無文字溢出（葉節點 `scrollWidth <= clientWidth`）
- [ ] 無 <9px 小字
- [ ] 卡片左緣對齊（同一欄內單一值）
- [ ] 無 0 高度卡片
- [ ] 標的切換往返一致（AAPL → MSFT → AAPL 所有欄位還原）
- [ ] 各模組的卡片數與 §7 對照表一致（**不得少於原站**）
- [ ] K 線三週期皆能載入（1H / 1D / 1W）
- [ ] 放大 overlay 的 `viewBox` 寬度 ≈ 渲染寬度

---

## 12. 風險與對策

| 風險 | 對策 |
|---|---|
| 三欄在 1180px 擠壓中欄 | 1180 以下收成兩欄（右欄下移），820 以下左欄變抽屜 |
| `1h` 資料只有 730 天 | 前端偵測 `range` 與 `interval` 不符時提示，並自動降級 |
| 左欄批次報價拖慢首屏 | `/api/quote` 獨立非阻塞載入，先出骨架再填值 |
| VCP 從獨立頁變標籤，使用者找不到 | 導覽移除但**篩選頁標籤列**保留，並在 `#/vcp` 舊路由加 302 到 `#/screen?tab=vcp` |
| 合併 tracker + watch 造成語義混淆 | 用標籤明確分開「已推的（tracker）」與「想看的（watch）」 |
| 放大 overlay 破壞現有框選手勢 | 在 overlay 內重建事件監聽，關閉時移除；不與原圖共用 listener |

---

## 附錄 A：現站區塊清單對照表（驗收基準）

### A.0 基準數字的來源

以下數字全部由腳本從 `public/index.html` 實測得出，不是估算：

| 指標 | 實測值 | 說明 |
|---|---|---|
| `viewChart` | H2 18 + H3 12 = **30** | 含 1 個空佔位 H2「—」，未計入 |
| `viewScreen` | H2 3 + H3 3 = **6** | |
| `viewTracker` | H2 3 = **3** | |
| `viewWatch` | H2 1 = **1** | |
| `viewVcp` | H2 5 = **5** | |
| `viewMacro` | H2 7 = **7** | |
| `viewRrg` | H2 6 + H3 5 = **11** | |
| **合計** | **H2 43 + H3 20 = 63** | |

> **驗收方式（已腳本化）**：重構完成後執行 `node scripts/verify-blocks.js`，
> H2 數不得少於 **43**，H2+H3 總數不得少於 **63**。
> 少一個就代表刪了功能，必須說明理由或補回。
> 各視圖另有獨立基準（見腳本內 `VIEW_BASELINE`），避免「這頁少一張、那頁多一張」互相抵銷。
>
> 現況輸出（2026-12-03 校準）：
>
> ```
>   viewChart      18      12   18 / 12    OK
>   viewScreen      3       3   3 / 3      OK
>   viewTracker     3       0   3 / 0      OK
>   viewWatch       1       0   1 / 0      OK
>   viewVcp         5       0   5 / 0      OK
>   viewMacro       7       0   7 / 0      OK
>   viewRrg         6       5   6 / 5      OK
>   合計           43      20   43 / 20    OK
> ```

**另外 2 個不是 H2/H3 但同樣不能刪的區塊**：

| 區塊 | 位置 | 為何不能算進 H2/H3 |
|---|---|---|
| 指數互動 K 線圖 | `#homeKline`（`index.html:147`） | 空容器，整塊由 `index-kline.js` 注入，無 H 標題 |
| 頁腳資料資訊 | `.data-footer` | 無標題，但含「資料更新時間／來源／報價延遲」三個必要揭露 |

### A.1 逐項對照

| # | 原視圖 | 級別 | 區塊 | 新歸屬 |
|---|---|---|---|---|
| 1 | viewChart | H2 | 即時判斷進場時機 | 個股分析 › 決策 |
| 2 | viewChart | H2 | 推薦依據 | 個股分析 › 決策 |
| 3 | viewChart | H2 | 建議買入區間 | 個股分析 › 決策 |
| 4 | viewChart | H2 | 準確度與獲利機率 | 個股分析 › 決策 |
| 5 | viewChart | H2 | K 線區間預測 | 個股分析 › 決策 |
| 6 | viewChart | H2 | 統計可信度與區間位置 | 個股分析 › 決策 |
| 7 | viewChart | H3 | 80% 區間相對現價的位置 | 個股分析 › 決策 |
| 8 | viewChart | H2 | 價格走勢與技術位 | 個股分析 › 技術 |
| 9 | viewChart | H2 | 區域選取分析 | 個股分析 › 技術 |
| 10 | viewChart | H3 | 區域分析 | 個股分析 › 技術 |
| 11 | viewChart | H2 | AI 多空委員會 | 個股分析 › 技術 |
| 12 | viewChart | H2 | 關鍵技術位 | 個股分析 › 技術 |
| 13 | viewChart | H2 | 各週期均線位置 | 個股分析 › 技術 |
| 14 | viewChart | H2 | 近期高低點與斐波那契回撤 | 個股分析 › 技術 |
| 15 | viewChart | H2 | 買入位判斷依據 | 個股分析 › 技術 |
| 16 | viewChart | H2 | 歷史回測明細 | 個股分析 › 技術 |
| 17 | viewChart | H2 | 進階技術分析 | 個股分析 › 技術 |
| 18 | viewChart | H2 | 個股財報 | 個股分析 › 基本面 |
| 19 | viewChart | H2 | 新聞與 AI 分析 | 個股分析 › 新聞AI |
| 20 | viewChart | H3 | 市場最在意 | 個股分析 › 新聞AI |
| 21 | viewChart | H3 | 新聞摘要 | 個股分析 › 新聞AI |
| 22 | viewChart | H3 | 關鍵字與主題 | 個股分析 › 新聞AI |
| 23 | viewChart | H3 | 由關鍵字衍生的觀點 | 個股分析 › 新聞AI |
| 24 | viewChart | H3 | 結構化匯報 | 個股分析 › 新聞AI |
| 25 | viewChart | H3 | 看好與看跌 | 個股分析 › 新聞AI |
| 26 | viewChart | H3 | 結合最新財務狀況的解讀 | 個股分析 › 新聞AI |
| 27 | viewChart | H3 | 關鍵事件 | 個股分析 › 新聞AI |
| 28 | viewChart | H3 | 對股價的潛在影響 | 個股分析 › 新聞AI |
| 29 | viewChart | H3 | 新聞來源與內容摘要 | 個股分析 › 新聞AI |
| 30 | viewChart | H2 | 價格異動與新聞通知 | 個股分析 › 設定（收起） |
| 31 | viewScreen | H3 | 市場環境 | 股票篩選 › 篩選條件 |
| 32 | viewScreen | H3 | 環境溫度計 | 股票篩選 › 篩選條件 |
| 33 | viewScreen | H3 | 資格漏斗 | 股票篩選 › 篩選條件 |
| 34 | viewScreen | H2 | 篩選條件 | 股票篩選 › 篩選條件 |
| 35 | viewScreen | H2 | 篩選結果 | 股票篩選 › 篩選結果 |
| 36 | viewScreen | H2 | 每日清單怎麼產生 | 股票篩選 › 篩選條件 |
| 37 | viewVcp | H2 | VCP 跳空突破 — 候選池 | 股票篩選 › VCP 候選 |
| 38 | viewVcp | H2 | 候選清單 | 股票篩選 › VCP 候選 |
| 39 | viewVcp | H2 | 被拒原因 | 股票篩選 › VCP 候選 |
| 40 | viewVcp | H2 | 硬性門檻（4 條） | 股票篩選 › VCP 候選 |
| 41 | viewVcp | H2 | 排序依據（3 條） | 股票篩選 › VCP 候選 |
| 42 | viewTracker | H2 | 累計盈虧 | 推介追蹤 › 累計盈虧 |
| 43 | viewTracker | H2 | 推介記錄 | 推介追蹤 › 推介記錄 |
| 44 | viewTracker | H2 | 這些數字怎麼算的 | 推介追蹤 › 算法說明 |
| 45 | viewWatch | H2 | 觀察清單 | 推介追蹤 › 觀察清單 ＋ 左欄常駐 |
| 46 | viewRrg | H2 | 美股版塊輪動地圖 | 版塊輪動 › 四象限 |
| 47 | viewRrg | H2 | 四象限輪動圖 | 版塊輪動 › 四象限 |
| 48 | viewRrg | H2 | 版塊權重股 | 版塊輪動 › 版塊強弱 |
| 49 | viewRrg | H2 | 版塊熱力圖 | 版塊輪動 › 版塊強弱 |
| 50 | viewRrg | H2 | 版塊輪動 × 宏觀經濟 | 版塊輪動 › 交叉判讀 |
| 51 | viewRrg | H3 | 輪動判讀 | 版塊輪動 › 交叉判讀 |
| 52 | viewRrg | H3 | 版塊強弱排名 | 版塊輪動 › 版塊強弱 |
| 53 | viewRrg | H3 | 宏觀指標關聯 | 版塊輪動 › 交叉判讀 |
| 54 | viewRrg | H3 | 輪動與宏觀是否互相印證 | 版塊輪動 › 交叉判讀 |
| 55 | viewRrg | H3 | 接下來該看什麼 | 版塊輪動 › 交叉判讀 |
| 56 | viewRrg | H2 | 版塊狀態明細 | 版塊輪動 › 版塊強弱 |
| 57 | viewMacro | H2 | 宏觀經濟儀表板 | 版塊輪動 › 宏觀 |
| 58 | viewMacro | H2 | 宏觀指標 | 版塊輪動 › 宏觀 |
| 59 | viewMacro | H2 | 數據走勢 | 版塊輪動 › 宏觀 |
| 60 | viewMacro | H2 | FOMC 會議時程 | 版塊輪動 › 宏觀 |
| 61 | viewMacro | H2 | 資料限制說明 | 版塊輪動 › 資料字典 |
| 62 | viewMacro | H2 | 資料字典 | 版塊輪動 › 資料字典 |
| 63 | viewMacro | H2 | AI 解讀 | 版塊輪動 › 宏觀 |

**歸屬統計**

| 新模組 | 承接區塊數 |
|---|---|
| 主頁（全新，不承接任何既有區塊） | 0 |
| 個股分析 | 30 |
| 股票篩選 | 12 |
| 推介追蹤 | 4 |
| 版塊輪動 | 17 |
| **合計** | **63** |

> **主頁承接 0 個既有區塊是刻意的。** 主頁的新聞區重用 `/api/news` 的**資料**，
> 但不是把 `viewChart` 的新聞卡搬過去——個股新聞（單股）與首頁新聞（全市場）
> 是兩種不同粒度的內容。首頁若搬入單股新聞卡，會出現「首頁卻在講某一檔」的錯位。

### A.2 易被誤刪的三個隱形資產

| 資產 | 位置 | 為什麼容易在重構中消失 |
|---|---|---|
| `#homeKline` 指數 K 線 | `index.html:147` | 只是個空 `<section>`，看起來像殘留容器，實際由 `index-kline.js` 整塊注入 |
| 10 個個股圖層開關 | `app.js:212` 的 `state.overlays` | 開關按鈕是 JS 動態產生的，HTML 裡搜不到，容易誤判為「沒有這個功能」（原 13 個，已刪 `ma`／`trend`／`fvg`，見 §3.8） |
| 5 個首頁圖層開關 | `index-kline.js:190` 的 `OV_LABEL` | 同上，且與個股的 10 個是**兩套獨立系統**，不可合併 |

> 10 個（個股）：`peak / levels / trough / boll / vol / vp / cmma / fib / chan / gaps`
> 5 個（首頁）：`ma / fib / chan / gaps / vol`
>
> 兩者重疊 4 個（`fib` / `chan` / `gaps` / `vol`）。合併會導致首頁憑空長出 6 個按鈕
> （見頂／見底／籌碼分佈等，在指數層級沒有對應資料），必須維持兩套。
>
> ⚠ 首頁的 `ma` 是**五均線**（`OV_LABEL` 標籤寫「五均線」），與個股已刪的 `ma`
> （四條短均線 MA5/10/20/60）不是同一個東西。個股側對應「五均線」的 key 是 `cmma`。

---

## 附錄 B：新增檔案建議

| 檔案 | 職責 |
|---|---|
| `public/home.js` | 主頁三標籤 + CHART 態狀態機 |
| `public/workbench.js` | 三欄骨架、模組路由、左欄常駐邏輯 |
| `public/pulse.js` | 上欄市場脈動 |
| `public/quote-rail.js` | 左欄觀察清單（報價 + sparkline） |
| `public/kline-lightbox.js` | K 線放大 overlay |
| `lib/quote-batch.js` | `/api/quote` 後端 |
| `lib/news-digest.js` | `/api/news/digest` 後端 |

> 全部為**新增**，不改動現有 `app.js` / `index-kline.js` / `tracker.js` / `rrg-client.js` 等檔案的既有函式；僅在必要處加入掛載點。

---

## 附錄 C：互動圖表工具評比

> **本附錄的回饋對象是 §3.5–3.7（CHART 態、週期切換、可放大 K 線）。**
> 主文件假設 K 線沿用現有 `index-kline.js` 自繪 canvas。本附錄回答一個前置問題：
> **是否該換成成熟圖表庫？** 結論是分部位的——不是全換，也不是全不換。

### C.1 評比依據（先講方法，再講結論）

**評比對象**

| 代號 | 工具 | 版本（評比時） | 定位 |
|---|---|---|---|
| A | 現有自繪 canvas | 本專案 `app.js` / `index-kline.js` | 無依賴、完全自控 |
| B | TradingView Lightweight Charts | 5.2.1 | 金融專用、Apache-2.0 |
| C | uPlot | 1.6.x | 時序專用、極輕量 |
| D | Apache ECharts | 6.1.0 | 通用型、功能最全 |
| E | Chart.js | 4.5.1 | 通用型、入門最快 |
| F | D3.js | 7.9.x | 底層繪圖原語、非成品圖表 |
| G | TradingView Advanced Charts | 授權交付版 | 專業交易圖表、專有授權 |

**六個評分維度**（每項 1–5 分，5 分最好）

| 維度 | 為什麼納入 |
|---|---|
| 金融圖表契合度 | K 線／OHLC／成交量／多副圖是否原生支援，而非硬湊 |
| 體積 | 本專案是 PWA，`sw.js` 有 `SHELL_ASSETS` 預快取，體積直接影響離線首屏 |
| 授權相容性 | 本專案為 **MIT**，授權衝突是硬性排除條件，不是扣分項 |
| 自訂圖層能力 | 本專案有 10 個個股圖層 + 5 個首頁圖層，需任意形狀繪製（原 13 個，2026-12-03 定案刪除 `ma`／`trend`／`fvg`，見 §3.8） |
| 互動手勢完備度 | 框選、滾輪縮放、Alt 拖曳平移、雙指縮放（現站已實作） |
| 遷移成本 | 改寫 342 + 145 處 `ctx.` 呼叫的實際代價 |

**資料來源**

| 數據 | 來源 | 量測日期 |
|---|---|---|
| Lightweight Charts 5 體積 60.7 KB gzip | ORTEX Charts 效能文件（第三方對各家實測，統一用 esbuild + gzip） | 2026-09-05 |
| Lightweight Charts 官方宣稱 35 KB | TradingView 官方 v5.0.1 發佈說明 | 2025 |
| ECharts 6.1 全量 373.6 KB gzip | mrkeyoor.com 獨立量測（esbuild 打包完整 import） | 2026-08-22 |
| uPlot 47.9 KB、15 萬點 34ms | uPlot 官方 bench `results.json`（Chrome 113 / Ryzen 7 5850U） | 2023-03-11 |
| Chart.js 4 約 68 KB gzip | 多方選型指南交叉比對（2026-06 實測） | 2026-06 |
| D3 7.9 全量 92.7 KB gzip | mrkeyoor.com 獨立量測 | 2026-08-22 |
| 授權條款 | TradingView 免費協議 PDF、Highcharts EULA、各庫 LICENSE | 2026-12 查閱 |
| 本專案現況 | `package.json`、`public/*.js` 實測 grep | 2026-12-03 |

> **量測方法不一致的處理**：同一工具常有「官方宣稱」與「第三方實測」兩個數字
> （Lightweight Charts 官方 35 KB vs 第三方實測 60.7 KB）。差異來自
> 官方算的是 base bundle、第三方算的是 standalone production 單檔。
> 本表一律採**第三方實測值**，因為那才是實際要下載的位元組數。

### C.2 對比總表

| 工具 | 金融契合 | 體積 | 授權 | 自訂圖層 | 手勢 | 遷移成本 | 綜合 |
|---|---|---|---|---|---|---|---|
| **A 現有自繪** | 5（就是為此而生） | 5（0 KB） | 5（自有） | 5（無限制） | 5（已實作） | 5（不用動） | **30** |
| **B Lightweight Charts** | 5 | 3（60.7 KB） | 5（Apache-2.0） | 3（需寫 primitive） | 4 | 2（重寫 10 圖層） | **22** |
| **C uPlot** | 4（有 OHLC） | 5（47.9 KB） | 5（MIT） | 2（無原生形狀層） | 3（縮放佳、無平移） | 2 | **21** |
| **D ECharts** | 3（K 線非主力） | 1（373.6 KB） | 5（Apache-2.0） | 4（custom series） | 5（觸控最佳） | 1（全部重來） | **19** |
| **E Chart.js** | 2（需 financial 外掛） | 4（68 KB） | 5（MIT） | 2 | 2 | 1 | **16** |
| **F D3.js** | 1（要自己畫 K 線） | 4（92.7 KB 全量） | 5（ISC） | 5（無限但全手寫） | 5（d3-zoom/drag） | 1 | **21** |
| **G TradingView Advanced** | 5（專業級） | 1（≈4.8 MB / 154 檔） | **1（與 MIT 衝突）** | 4 | 5 | 1 | **17** |

**綜合分只是索引，不是結論。** 真正決定的是下面兩張表。

### C.3 各自的適用場景、功能、優缺點與限制

#### A · 現有自繪 canvas

- **適用場景**：需要完全自訂的圖層語意（本專案 10 個圖層中，見頂／見底／籌碼分佈／缺口內包等 5 個在通用庫裡沒有對應概念；原先 13 個圖層時是 7 個，刪掉 `ma`／`trend`／`fvg` 後降為 5 個）
- **主要功能**：K 線、成交量、均線、Fib 八階、通道、缺口、框選區間、滾輪縮放、雙指縮放、DPR 自適應
- **優點**：零位元組、零授權風險、圖層可任意加、除錯所見即所得
- **缺點**：**要自己維護**。這次重構要加「小時線」只是改白名單，但若要加「跨圖游標同步」「多圖佈局」就得自己寫
- **使用限制**：342 處 `ctx.` 呼叫集中在 `app.js`（6,659 行），單檔已接近維護上限

#### B · Lightweight Charts（最接近的替代品）

- **適用場景**：需要專業金融圖表但不想付授權費；願意寫 primitive 換取穩定底座
- **主要功能**：K 線／OHLC／面積／柱狀、多 pane（v5 新增）、內建十字游標、時間軸拖曳縮放、`attachPrimitive` 可畫任意形狀
- **優點**：Apache-2.0 可商用、TradingView 同源渲染品質、15 萬點級資料流暢、活躍維護（17.4k stars）
- **缺點**：10 個自訂圖層**全部要改寫成 primitive**（`ISeriesPrimitive` 的 `paneViews` → renderer 模式），這是主要成本
- **使用限制**：
  - v5 起**不再支援 CommonJS**，需 ES2020 環境（本專案已是現代瀏覽器，無礙）
  - 系列建立 API 在 v5 有 breaking change，鎖版本前需確認遷移指南
  - 體積 60.7 KB 要進 `SHELL_ASSETS`，`sw.js` 需升版

#### C · uPlot

- **適用場景**：**百萬點級時序**、即時串流；不在乎外觀，只在乎流暢
- **主要功能**：折線／面積／OHLC／柱狀、多 Y 軸、多圖游標同步、外掛式縮放
- **優點**：47.9 KB、15 萬點 34ms、記憶體 3 MB（同負載下 Chart.js 10 MB、ECharts 3 MB 但滑鼠 1943ms vs uPlot 218ms）
- **缺點**：**刻意不做**動畫、不做標籤避讓、不做內建拖曳平移、不做堆疊
- **使用限制**：官方明列「非功能」清單，其中「無碰撞避免」意味著自訂軸標籤可能重疊；對本專案「價位標籤密集」的場景是硬傷

#### D · ECharts

- **適用場景**：通用儀表板、地圖、熱力圖、關係圖；**不是** K 線首選
- **主要功能**：40+ 圖表類型、內建 dataZoom、最佳觸控支援（雙指縮放免設定）、SVG/Canvas 雙渲染器
- **優點**：功能最全、中文文件最完整、按需註冊可將體積從 373.6 KB 壓到 150–200 KB
- **缺點**：全量 373.6 KB 是 Chart.js 的 5.5 倍；K 線只是其中一種 type，10 個自訂圖層要靠 `custom series` 硬做
- **使用限制**：v6.0 → v6.1 有 breaking change（tooltip callback 索引、軸包含行為），升版需逐頁截圖比對

#### E · Chart.js

- **適用場景**：一般業務圖表（柱狀／折線／圓餅）；K 線需外掛 `chartjs-chart-financial`
- **主要功能**：8 種基礎圖表、tree-shaking（v4 可按需註冊）、外掛生態
- **優點**：68 KB、5 分鐘上手、MIT
- **缺點**：**沒有原生金融圖表**、無內建縮放平移（需 `chartjs-plugin-zoom`）、canvas 無無障礙語意（需手動補 `role="img"` + `aria-label`——本專案 `#priceChart` 已這樣做）
- **使用限制**：不適合當 K 線主圖，只適合 CHART 態裡的「成交量副圖」

#### F · D3.js

- **適用場景**：圖形本身需要非標準幾何或版面（本專案暫無此需求）
- **主要功能**：scale／shape／selection／transition／zoom／drag／force 等原語，**不提供成品圖表**
- **優點**：自由度最高、ISC 授權、可與 canvas 混用
- **缺點**：連 K 線的 OHLC 座標映射都要自己寫；官方無 TypeScript 型別
- **使用限制**：本質是「繪圖工具箱」不是「圖表庫」。**若選 D3，等於保留現在的自繪工作量再多一層抽象**——對本專案是純增成本

#### G · TradingView Advanced Charts

- **適用場景**：公開的專業交易平台，需要 100+ 指標與 110+ 繪圖工具
- **主要功能**：17 種圖表類型、圖表內下單、多圖佈局、Renko/Kagi/PnF
- **優點**：功能天花板最高、40,000+ 公司在用
- **缺點**：**≈4.8 MB / 154 個檔案**，體積是 Lightweight Charts 的 80 倍
- **使用限制（關鍵，直接排除）**：
  1. 免費協議要求「實作環境必須公開、不得在付費牆後」
  2. 協議 2.5(a) 明訂「**不得放在公開程式碼儲存庫**」
  3. 協議 2.5(b) 要求「使用該庫的專案**不得開源**，或以任何方式暴露庫程式碼」
  4. 本專案 `package.json` 為 **MIT** 且已上 GitHub → **直接違反 2.5(a)(b)**

> 這一條不是「缺點」，是「不相容」。要走這條路必須先改授權模型並私有化儲存庫，
> 那是產品決策，不是介面決策。

### C.4 針對本專案的分部位結論

主文件 §3.5 的 CHART 態其實有**兩種圖**，需求不同，不該用同一套技術：

| 部位 | 建議 | 理由 |
|---|---|---|
| **主 K 線圖**（10 圖層、框選、手勢） | **維持自繪**（A） | 10 個圖層中 5 個在通用庫無對應；換庫等於把 342 處 `ctx.` 重寫成 primitive，而換來的只是「底座更穩」——目前沒有穩定性問題 |
| **左欄 sparkline**（觀察清單 300px） | **uPlot 或極簡自繪** | 只要一條折線 + 20 點。uPlot 47.9 KB 換 20 點走勢**不划算**（§7 已定「複用 `chart(sym,'1d','5m')` 取 20 點」），建議自繪 30 行程式 |
| **上欄市場脈動**（5 檔報價） | **純文字，不用圖** | 需求只要漲跌數字，畫圖反而增加視覺噪音 |
| **版塊熱力圖**（`rrg-treemap.js`） | **維持自繪**（已 1,395 行且運作正常） | treemap 版面演算法已寫好，換庫無收益 |
| **成交量副圖** | 可考慮 Chart.js | 若未來要多副圖聯動，Chart.js 的 dataset 更新比自繪省事 |

**一句話**：本專案不該換圖表庫，理由是「自繪的成本已經付過了，換庫是重新付一次，而且換來的能力用不到」。

### C.5 什麼情況下這個結論會翻轉

| 觸發條件 | 屆時建議 |
|---|---|
| 需要「跨圖游標同步」（滑鼠在日線圖上，週線圖跟著走） | 換 Lightweight Charts（v5 多 pane + 內建同步） |
| K 線圖要支援「160 種以上指標」 | 才考慮 Advanced Charts，且須先解決授權 |
| 單檔 `app.js` 超過 10,000 行且改動頻繁 | 拆模組，仍不必換庫 |
| 需要原生行動裝置手勢且現有實作不穩 | 先補自繪手勢，仍不必換庫（現站已有 5 處 touch/pointer/wheel 處理） |
| 需要 3D 或科學圖表 | ECharts（與 K 線並存，不替換） |

### C.6 若最終決定引入函式庫，必須同步處理的三件事

1. **`sw.js` 升版**：任何新資產進 `SHELL_ASSETS` 都必須升 `VERSION`，否則舊殼供應的 `index.html` 不會載入新 `<script>`——這在 `sw.js` 註解裡已記錄過 5 次同類事故
2. **`package.json` 加 `dependencies`**：目前是**零執行時依賴**（只有 devDependencies 的 playwright / sharp）。引入任何圖表庫都會打破這個性質，需在 README 說明理由
3. **授權標註**：Apache-2.0 需保留 `NOTICE`／版權聲明；MIT 需保留 LICENSE 全文

---


## 附錄 D　區域選取 AI 分析：工具化的最小幅度修改

> 本章對應實作版本 **v1.0.51**。內容包含行為規格、逐檔修改清單、可直接套用的程式碼片段、
> 驗收方式與已知取捨。所有敘述都以「能對照到檔案與行號」為前提，不寫無法查證的概述。

### D.0 這次改動的一句話

> 框選不再「隨時可用」，而是「先開工具才能用」；而開啟工具後的分析，
> 會一併讀取**你開了哪些圖層**與**這些圖層畫出了什麼**。

### D.1 為什麼要改成工具（問題陳述）

改動前，`public/range-analysis.js` 的 `pointerdown` 直接進 `beginDrag`，
沒有任何前置條件：

```js
/* 改動前（range-analysis.js:1031，v1.0.50） */
cv.addEventListener('pointerdown', function (ev) {
  if (ev.button != null && ev.button !== 0) return;
  if (ev.altKey) return;
  if (beginDrag(ev.clientX, ev.clientY, ev)) {   // ← 直接開始拖曳
    try { cv.setPointerCapture(ev.pointerId); } catch (e) {}
  }
});
```

這造成三個具體問題：

| # | 問題 | 後果 |
|---|---|---|
| 1 | 框選不屬於任何圖層，無法用「開關」控制 | 使用者想在圖上單純平移或觀察時，任何拖曳都彈面板 |
| 2 | `runAi()` 送出時**完全不帶圖層資訊** | AI 只看 K 線數字，使用者剛打開的 Fib／通道對結論毫無影響 |
| 3 | 圖層工具列上沒有任何 AI 入口 | 使用者必須先框選才知道有 AI 功能；面板出現前無從發現 |

第 2 點是這次改動真正的技術缺口。改動前的請求長這樣：

```js
/* 改動前（range-analysis.js:784，v1.0.50） */
var url = '/api/range-analysis?symbol=' + encodeURIComponent(state.symbol)
  + '&from=' + state.sel.from + '&to=' + state.sel.to
  + '&range=' + encodeURIComponent(state.sel.range || '1y')
  + '&ai=1';
/* 沒有 layers、沒有 drawn、沒有圖層相關參數 */
```

### D.2 行為規格（改動後）

#### D.2.1 五條規則

| # | 規則 | 實作位置 |
|---|---|---|
| R1 | 「AI 分析」是顯示圖層列裡的一顆按鈕，與 10 個資料圖層同組 | `index.html` `#raToolBtn` |
| R2 | 工具未開啟時，在圖上拖曳**不建立選取**，只提示一次 | `beginDrag()` 首行 |
| R3 | 工具關閉時，連帶清除既有選取、遮罩與面板 | `setTool(false)` |
| R4 | 按鈕可按、可按 A 鍵、`aria-pressed` 同步 | `bindPanel()` + `paintToolBtn()` |
| R5 | 分析請求帶上 `{layers, drawn}`，回應帶 `layerContext` | `runAi()` / `server.js` |

#### D.2.2 為什麼預設是「開啟」而不是「關閉」

需求原文是「使用者必須先點選該工具，才能進一步選擇分析區域」。這句話在工具關閉後**完全成立**。
但如果預設關閉，所有既有使用者第一次拖曳會毫無反應——而「沒有任何事發生」與「功能壞了」在
使用者體驗上無法區分。

因此實作為 `DEFAULT_TOOL_ON = true`：

```js
/* public/range-analysis.js */
var DEFAULT_TOOL_ON = true;
```

要切換成嚴格模式（載入即關閉，必須先點按鈕），改這一行即可，**其餘邏輯完全不必動**——
所有檢查讀的都是 `state.toolOn`，不是這個常數。

#### D.2.3 狀態機

```
              ┌──────────────── 載入 ────────────────┐
              │  toolOn = DEFAULT_TOOL_ON (true)     │
              └──────────────┬───────────────────────┘
                             │
        點按鈕 / 按 A        │        點按鈕 / 按 A
      ┌──────────────────────┴──────────────────────┐
      ▼                                             ▼
 ┌─────────┐   拖曳 → beginDrag() 通過         ┌──────────┐
 │ 開啟    │ ──────────────────────────────▶  │ 已選取   │
 │toolOn=T │                                  │ sel≠null │
 └─────────┘ ◀──────────────────────────────  └──────────┘
      │        關閉工具 → clearSelection()          │
      │                                             │
      │ 拖曳 → warnToolOff()（只提示一次）           │ 按「用白話說明」
      ▼                                             ▼
   不建立選取                              POST /api/range-analysis
                                          body: {layers, drawn}
```

### D.3 逐檔修改清單

| 檔案 | 改動性質 | 行數變化 | 說明 |
|---|---|---|---|
| `public/index.html` | 新增按鈕 + 文案 | +12 / -1 | `#raToolBtn`、操作說明、狀態列初值 |
| `public/range-analysis.js` | 核心邏輯 | +420 / -30 | 工具狀態、`layerContext()`、POST、鍵盤 |
| `public/app.js` | 防護 | +24 / -4 | `.tab` 迴圈與 `applyMode` 的守衛 |
| `public/styles.css` | 樣式 | +78 | `.tab-tool`、`.ra-layer-*` |
| `server.js` | 端點擴充 | +62 / -6 | 接受 POST、解析 body、回 `layerContext` |
| `lib/range-ai.js` | prompt + 白名單 | +95 / -8 | `layerFacts()`、規則版敘述、數字白名單 |
| `public/sw.js` | 升版 | +40 / -1 | `v1.0.50` → `v1.0.51` + 理由註解 |
| `tests/e2e-range-ai-tool.cjs` | **新增** | 322 行 | 12 節共 50 項斷言 |

**未修改**：`lib/range-analysis.js`（確定性計算，這次不動任何數字）、`lib/range-metrics.js`（雙棲模組）、
`public/index-kline.js`（首頁指數圖，另一套 5 圖層系統）。

### D.4 可直接套用的修改內容

#### D.4.1 `public/index.html` — 新增工具按鈕

在 `#chartLayers` 的 `.tab-group` **末端**加入。注意它**刻意不帶 `data-overlay`**：

```html
<!-- ── AI 分析：互動圖層中的「工具」，不是普通圖層 ──────────
     ⚠ 這一顆**刻意不帶 data-overlay**。
     app.js 有一個 document.querySelectorAll('.tab') 迴圈，
     它把每顆 .tab 的 dataset.overlay 當 key 去 toggle
     state.overlays[key]。若這顆也叫 data-overlay="ai"，
     那個迴圈會寫入 state.overlays.ai = true ——
     'ai' 不是圖層，updateLayersCount() 會多數一項、
     圖例多一格，而且**完全不會報錯**（物件多一個 key 是合法的）。
     沒有 dataset.overlay 時，那個迴圈的 key 是 undefined，
     state.overlays[undefined] 仍會被寫入一個 true，
     所以 range-analysis.js 裡的點擊處理用 stopPropagation
     斷開事件流，兩道防線都要有。 -->
<button class="tab tab-tool" id="raToolBtn" type="button"
        aria-pressed="false"
        title="AI 分析：點選後才能在圖上拖曳框選一段進行分析（快捷鍵 A）">
  <span class="tab-tool-i" aria-hidden="true">◎</span>AI 分析
</button>
```

#### D.4.2 `public/app.js` — 兩處守衛（**最容易漏、後果最隱蔽**）

`state.overlays` 是一個普通物件，寫入 `overlays[undefined] = true` 是合法操作。
少了這道守衛，`updateLayersCount()` 會數到一個不存在的圖層，
摺疊標題寫「6 項開啟」而畫面上只有 5 條線——沒有例外、沒有 console 訊息。

```js
/* app.js:6242 附近 */
Array.prototype.forEach.call(document.querySelectorAll('.tab'), function (b) {
  b.addEventListener('click', function () {
    var key = b.dataset.overlay;
    /* 只處理「資料圖層」。`#raToolBtn` 也帶 .tab 但不帶 data-overlay，
       它 toggle 的是「能不能框選」，不是「畫不畫某條線」。
       沒有這道守衛：state.overlays[undefined] = true 會成功，
       updateLayersCount() 數到一個不存在的圖層。 */
    if (!key || !Object.prototype.hasOwnProperty.call(state.overlays, key)) return;
    state.overlays[key] = !state.overlays[key];
    b.classList.toggle('active', state.overlays[key]);
    clearModeActive();
    updateLayersCount();
    drawChart();
  });
});
```

```js
/* app.js:5356 附近（applyMode 內） */
Array.prototype.forEach.call(document.querySelectorAll('.tab'), function (b) {
  var key = b.dataset.overlay;
  if (!key || !Object.prototype.hasOwnProperty.call(state.overlays, key)) return;
  b.classList.toggle('active', !!state.overlays[key]);
});
```

> **為什麼 `applyMode` 也要改**：切換模式會重建所有 `.tab` 的 active class。
> 若不排除 `#raToolBtn`，使用者剛打開的 AI 工具會在切模式時被悄悄關掉——
> 那是一次沒有任何理由的越權改動。

#### D.4.3 `public/range-analysis.js` — 常數與狀態

```js
/* 載入時 AI 工具是否開啟。改成 false 即為嚴格模式（必須先點按鈕）。 */
var DEFAULT_TOOL_ON = true;

var LAYER_LABEL = {
  peak: '見頂', levels: '支撐壓力', trough: '見底', boll: '布林', vol: '量能',
  vp: '籌碼分佈', cmma: '五均線', fib: 'Fib 八階', chan: '通道', gaps: '缺口／內包',
};

/* 圖層的「讀圖意義」——送進 prompt 前先翻成人話。
   AI 拿到 "cmma: true" 只能猜；拿到「檢視 EMA8/21/50/100/200 的多空排列」
   才知道該往哪個方向解讀。 */
var LAYER_MEANING = {
  peak: '找階段性高點（過熱噴出／失敗突破／結構破壞／趨勢破線四型）',
  levels: '找支撐壓力與買入區間帶，判斷現價在區間中的位置',
  trough: '找階段性低點（超賣恐慌／失敗破底／趨勢收復／結構修復四型）',
  boll: '看 20 日布林通道（2 倍標準差）的開口與位置',
  vol: '看成交量柱與量價配合',
  vp: '看成交量分佈（POC／VAH／VAL 三個籌碼密集價位）',
  cmma: '看 EMA8／EMA21／SMA50／SMA100／SMA200 五條均線的多空排列',
  fib: '看八階斐波那契回撤（0／0.236／0.382／0.5／0.618／0.786／0.886／1）',
  chan: '看平行通道的上軌／中軸／下軌與突破',
  gaps: '看未回補缺口與 Inside Bar',
};

var LAYER_ORDER = ['peak', 'levels', 'trough', 'boll', 'vol', 'vp',
  'cmma', 'fib', 'chan', 'gaps'];

/* state 新增四個欄位 */
var state = {
  /* …原有欄位不動… */
  toolOn: DEFAULT_TOOL_ON,   /* 工具是否已選（未選時拖曳不建立選取） */
  lastLayers: null,          /* 這次分析送出的圖層快照 */
  aiHintShown: false,        /* 是否已提示過「請先開啟工具」，只提示一次 */
};
```

#### D.4.4 `public/range-analysis.js` — 需求①：未選工具不得框選

```js
/* 工具沒開時按下圖表：不建立拖曳，只說明一次原因。
   為什麼「只提示一次」：使用者可能在工具關閉的狀態下連續點幾下
   （想確認是不是壞了）。每點一次就重寫狀態列，訊息會閃個不停，
   反而更像故障。第一次講清楚，之後就安靜。 */
function warnToolOff() {
  if (state.aiHintShown) return;
  state.aiHintShown = true;
  setStatus('請先在「顯示圖層」列點選「AI 分析」工具，再於圖上拖曳框選。', 'warn');
  var b = $('raToolBtn');
  if (b) {
    b.classList.add('is-nudge');
    later(function () { b.classList.remove('is-nudge'); }, 1600);
  }
}

function beginDrag(clientX, clientY, ev) {
  /* 需求①：AI 分析是圖層中的一個工具，未選取工具不得框選。
     這個判斷放在最前面，而且要在 geom() 之前 ——
     工具沒開時的合法結果是「什麼都不做」，不該先做幾何檢查
     再回 false（那會在資料未就緒時誤報「請稍候」）。 */
  if (!state.toolOn) {
    warnToolOff();
    return false;
  }

  var gm = geom();
  if (!gm) return false;
  /* …以下與原本完全相同… */
}
```

#### D.4.5 `public/range-analysis.js` — 需求②：收集圖層與排圖結果

```js
/* 兩支函式，對應需求②的兩層：
     activeLayers()  使用者勾了哪些圖層（意圖）
     layerContext()  這些圖層在圖上實際產出了什麼（結果）
   只送意圖，AI 會說「你開了布林」然後沒有下文；
   只送結果，AI 不知道那個價位是被哪個圖層畫出來的。 */

function activeLayers() {
  var ov = (SA.state && SA.state.overlays) || null;
  if (!ov) return [];
  var out = [];
  LAYER_ORDER.forEach(function (k) {
    if (ov[k]) out.push({ key: k, label: LAYER_LABEL[k] || k, meaning: LAYER_MEANING[k] || '' });
  });
  return out;
}

function layerContext() {
  var gm = geom();
  if (!gm) return null;
  var g = gm.g;
  var on = {};
  activeLayers().forEach(function (l) { on[l.key] = true; });

  var ctx = { layers: activeLayers(), drawn: {} };
  var d = ctx.drawn;

  /* 選取範圍。**必須有 fallback** —— 這個函式會被 renderAiReady 與
     對外 API 呼叫，而那兩處都不能保證 state.sel 還在：
     換標的、按 Esc、關閉工具都會把它清成 null。
     沒有這一段的後果是 TypeError（讀 null.i0），而且發生在
     渲染路徑上 —— 整個面板會停在「正在解讀…」不動。 */
  var lo = 0;
  var hi = Math.max(0, (g.n || 1) - 1);
  if (state.sel && state.sel.i0 != null && state.sel.i1 != null) {
    lo = state.sel.i0 - (g.viewStart || 0);
    hi = state.sel.i1 - (g.viewStart || 0);
    if (lo > hi) { var tmp = lo; lo = hi; hi = tmp; }
    lo = Math.max(0, lo);
    hi = Math.min((g.n || 1) - 1, hi);
  }
  var inSel = function (i) { return i >= lo && i <= hi; };

  /* ── 見頂／見底：讀 g.peaks / g.troughs（本幀實際畫出的標記） ──
     stage 的值是大寫（OVERHEAT/FAILED/STRUCT/TREND），
     且見頂與見底有同名 code 但 label 不同，兩張表必須分開。 */
  if (on.peak) {
    var pks = (g.peaks || []).filter(function (p) { return inSel(p.peakIdx); });
    d.peaks = pks.length
      ? pks.map(function (p) {
          return (p.stageLabel || peakLabel(p.stage)) + '（' + (p.peakDate || p.date) + '）';
        }).join('、')
      : '選取區間內沒有觸發見頂信號';
  }
  if (on.trough) {
    var trs = (g.troughs || []).filter(function (p) { return inSel(p.troughIdx); });
    d.troughs = trs.length
      ? trs.map(function (p) {
          return (p.stageLabel || troughLabel(p.stage)) + '（' + (p.troughDate || p.date) + '）';
        }).join('、')
      : '選取區間內沒有觸發見底信號';
  }

  /* ── 支撐壓力：讀 g.tiers，不重算 ──
     g.tiers 受 B2 配額限制（總數上限 5 條，L1 三條保留）。
     重算會列出畫面上被降級省略的線，於是「AI 說的壓力」在圖上找不到。 */
  if (on.levels) {
    var tiers = (g.tiers || []);
    d.levels = tiers.length
      ? tiers.map(function (l) { return (l.label || l.tier) + ' ' + px(l.v); }).join('、')
      : '本幀沒有畫出支撐壓力線（可能超出配額或資料不足）';
  }

  /* ── 籌碼分佈：POC/VAH/VAL 沒有掛進 __geom ──
     不去猜、也不從 DOM 圖例反推 —— 反推會把「讀不到」變成
     「讀到錯的數字」，比缺一項更糟。只回報這一層有開。 */
  if (on.vp) d.vp = '已開啟（POC／VAH／VAL 籌碼密集價位）';

  /* ── 四工具：全在 g.cm ── */
  var cm = g.cm;
  if (cm) {
    if (on.cmma && cm.ma) { /* 五均線數值 + 多空排列判定 */ }
    if (on.fib && cm.fib && cm.fib.levels) { /* 八階數值 + 錨定日 */ }
    if (on.chan && cm.channel) { /* 上軌/中軸/下軌 + kind + enclosed */ }
    if (on.gaps) { /* 未回補缺口 + Inside Bar 數量 */ }
  }

  if (on.boll) d.boll = '已開啟（20 日均線 ±2 倍標準差）';
  if (on.vol) d.vol = '已開啟（下方成交量柱）';

  return ctx;
}
```

完整實作見檔案 `range-analysis.js` 第 240–420 行。

#### D.4.6 `public/range-analysis.js` — 需求③：可按的啟動流程 + POST

```js
function runAi() {
  if (state.aiRunning || !state.sel) return;

  /* 在按下按鈕的當下重新收集，不是沿用它框選時的快照 ——
     使用者很可能框完之後又去切了圖層（「我框了這段，再把布林打開看看」）。
     沿用舊快照會讓他改了圖層卻看不到變化。 */
  var ctx = layerContext();
  state.lastLayers = ctx;
  /* …渲染 loading… */

  var url = '/api/range-analysis?symbol=' + encodeURIComponent(state.symbol)
    + '&from=' + state.sel.from + '&to=' + state.sel.to
    + '&range=' + encodeURIComponent(state.sel.range || '1y')
    + '&ai=1';

  /* 圖層資訊用 POST body 送而不是塞進 query string：
     十個圖層的排列結果加起來可能超過 2 KB，
     而查詢字串在部分代理上會被截斷 —— 截斷後伺服器收到的是一段
     不完整的 JSON，解析失敗就成了「AI 說明暫時無法取得」，
     使用者完全無法得知真正原因是他的圖層開太多。
     /api/range-analysis 同時接受 GET（舊行為）與 POST（帶圖層）。 */
  fetch(url, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ layers: (ctx && ctx.layers) || [], drawn: (ctx && ctx.drawn) || {} }),
  })
    .then(function (r) { return r.json(); })
    /* …以下與原本相同（三段渲染 / 錯誤處理）… */
}
```

#### D.4.7 `public/range-analysis.js` — 開關與鍵盤

```js
function paintToolBtn() {
  var b = $('raToolBtn');
  if (!b) return;
  var on = !!state.toolOn;
  b.classList.toggle('active', on);
  b.setAttribute('aria-pressed', on ? 'true' : 'false');
  /* title 每次重寫，但**必須保留快捷鍵說明**。
     這是實際踩到的：第一版沒提快捷鍵，而 HTML 靜態 title 有 ——
     init() 一跑，靜態那份就被蓋掉，使用者再也看不到「A 切換」的線索。 */
  b.title = (on
    ? 'AI 分析：已啟用，可在圖上拖曳框選一段進行分析（再點一次關閉）'
    : 'AI 分析：停用中。點選後才能在圖上拖曳框選')
    + '　·　快捷鍵 A 切換';
}

function setTool(on) {
  var next = !!on;
  if (next === state.toolOn) { paintToolBtn(); return; }
  state.toolOn = next;

  if (!next) {
    /* 關閉時把進行中的拖曳與既有選取一起收掉。
       不收的話畫面上會留著一塊「已選取」底色與一個面板，
       但工具已經關了 —— 那個殘留物沒有任何操作能解釋它。 */
    state.drag = null;
    var cv = $('priceChart');
    if (cv) cv.classList.remove('is-selecting');
    var mq = $('raMarquee');
    if (mq) { mq.hidden = true; mq.classList.remove('is-committed'); }
    showDragHint('', 0, 0);
    clearSelection();
    setStatus('AI 分析工具已停用　·　點選「AI 分析」後才能在圖上框選', null);
  } else {
    state.aiHintShown = false;
    setStatus('AI 分析已啟用　·　在圖上按住拖曳即可框選一段，放開後自動分析', null);
  }

  paintToolBtn();
  /* 游標要跟著換：工具關閉時不該再顯示 col-resize，
     那等於告訴使用者「這裡可以拖」，而他拖了不會有事發生。 */
  var cv2 = $('priceChart');
  if (cv2) cv2.classList.toggle('is-tool-off', !state.toolOn);
}
```

鍵盤：**擴充既有的 `keydown` 監聽，不另開一個**。兩個 `keydown` 會讓 Esc 的行為分散兩處。

```js
document.addEventListener('keydown', function (ev) {
  /* 在輸入框裡打字時不要攔，否則搜尋框打 a 會切工具 */
  var t = ev.target;
  if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
  if (ev.metaKey || ev.ctrlKey || ev.altKey) return;

  if (ev.key === 'Escape') {
    if (!state.open) return;
    closePanel();
    clearSelection();
    return;
  }
  if (ev.key === 'a' || ev.key === 'A') {
    /* 只在圖表所在的分頁有意義。用 #priceChart 是否可見判斷，
       不必知道路由名稱（路由是 common.js 的事）。 */
    var cv = $('priceChart');
    if (!cv || !cv.offsetParent) return;
    ev.preventDefault();
    setTool(!state.toolOn);
    return;
  }
  if (ev.key === 'r' || ev.key === 'R') {
    var cv2 = $('priceChart');
    if (!cv2 || !cv2.offsetParent) return;
    if (!state.toolOn) return;   /* 工具沒開時 R 沒有對象 */
    ev.preventDefault();
    startReselect();
  }
});
```

#### D.4.8 `server.js` — 接受 POST 與回傳 layerContext

```js
if (pathname === '/api/range-analysis' && (req.method === 'GET' || req.method === 'POST')) {
  const rawSymbol = (q.symbol || '').trim();
  if (!rawSymbol) return sendError(res, 400, 'EMPTY', '請提供股票代碼', '例如 AAPL、0700.HK');

  /* POST body：只取圖層資訊。
     解析失敗**不中斷請求** —— 圖層是加分項，不是必要條件。
     若因為一段壞 JSON 就讓整個分析回 400，使用者會失去
     他本來就拿得到的計量參數，代價遠大於少了一層解讀。 */
  let layerCtx = null;
  if (req.method === 'POST') {
    try {
      const bodyRaw = await readBody(req, 5e5);
      const j = JSON.parse(bodyRaw || '{}');
      if (j && (Array.isArray(j.layers) || j.drawn)) {
        layerCtx = { layers: Array.isArray(j.layers) ? j.layers : [], drawn: j.drawn || {} };
      }
    } catch (e) {
      layerCtx = null;
    }
  }

  /* …中間所有驗證與計算完全不變… */

  const wantAi = String(q.ai || '') === '1';
  let narrative = null;
  if (wantAi) {
    narrative = await rangeAi.narrate(result, { layerContext: layerCtx });
  } else {
    narrative = rangeAi.buildRuleNarrative(result, { layerContext: layerCtx });
    narrative.note = '未啟用 AI（ai=1 可取得白話敘述）';
  }

  /* 回給前端的圖層摘要：只回「有沒有產出」與「幾個有產出」，
     不回整包 drawn —— 前端本來就有那份資料。
     但 note 必須回：那是「某層算不出來」的唯一線索。 */
  const layerSummary = (function () {
    if (!layerCtx) return null;
    const ls = Array.isArray(layerCtx.layers) ? layerCtx.layers : [];
    const dr = layerCtx.drawn || {};
    const drawnKeys = Object.keys(dr).filter((k) => typeof dr[k] === 'string' && dr[k].length > 0);
    const emptyLayers = ls.filter((l) => l && l.key && !dr[l.key]).map((l) => l.label || l.key);
    return {
      layers: ls,
      drawnCount: drawnKeys.length,
      note: emptyLayers.length
        ? `以下圖層在這一幀沒有產出可引用的價位：${emptyLayers.join('、')}`
        : null,
    };
  })();

  return sendJSON(res, 200, {
    ...result, ok: true, httpOk: true,
    analyzeOk: result.ok === true,
    narrative,
    layerContext: layerSummary,
  });
}
```

> **關鍵設計**：圖層資訊**只影響 AI 那一段怎麼講，不影響任何數字計算**。
> 若讓前端送來的圖層影響 `range-analysis` 的計算，同一個區間就會因為
> 「開了什麼圖層」而得出不同的支撐壓力，那些數字就再也不能核對了。

#### D.4.9 `lib/range-ai.js` — prompt 與**數字白名單**（最容易被漏的一步）

```js
/**
 * 把圖層資訊整理成「一段可以放進 prompt 的事實」。
 * 三件事：只保留白名單圖層 / 逐層組句（含「沒有產出」的層）/ 空結果回 null
 */
function layerFacts(layerCtx) {
  if (!layerCtx || !Array.isArray(layerCtx.layers) || !layerCtx.layers.length) return null;
  const drawn = layerCtx.drawn || {};
  const lines = [];
  let produced = 0;

  for (const l of layerCtx.layers) {
    if (!l || !l.key) continue;
    const label = String(l.label || l.key).slice(0, 12);
    const meaning = l.meaning ? String(l.meaning).slice(0, 60) : '';
    const got = drawn[l.key];

    if (typeof got === 'string' && got.trim()) {
      produced += 1;
      lines.push(`· ${label}：${got.trim().slice(0, 240)}`);
    } else {
      /* 沒產出時也要寫。這是本函式最重要的一行 ——
         若這裡靜默跳過，模型會以為使用者沒開那一層，
         而使用者明明看到按鈕是亮的，於是「AI 沒看圖層」的印象成立，
         但實際上只是那一層在該區間沒有訊號。 */
      lines.push(`· ${label}：這一幀沒有產出可引用的價位或標記`
        + (meaning ? `（該層用途：${meaning}）` : ''));
    }
  }

  if (!lines.length) return null;
  return { lines, hasAny: produced > 0, produced };
}
```

`SYSTEM_PROMPT` 新增第 7 條：

```
7. 若提供了「使用者已開啟的圖層」與「這些圖層畫出來的價位」，
   必須優先引用它們來說明走勢（例如「現價位於 Fib 0.618 與 0.786 之間」）。
   圖層沒列出的價位一律不可提到，即使你認為那種價位應該存在。
   某個圖層標明「沒有產出」時，就照實說該層在這個區間沒有訊號，不要跳過不提。
```

**最關鍵的一步：圖層價位必須進白名單。**

```js
/* ---- 防幻覺：白名單比對 ---- */
for (const k of ['bars', 'outOfRange']) addNum(result.range[k]);

/* ── 圖層價位也要進白名單（v1.0.51） ──────────────────────
 * 這是本次改動**最容易被漏掉、後果也最明顯**的一步。
 *
 * 圖層資訊裡有一堆新數字：Fib 的八個價位、通道的三軌、
 * 缺口的上下緣、五均線的五個值。模型被要求引用它們
 * （SYSTEM_PROMPT 規則 7），若這些數字不在白名單裡，
 * 每一次正確引用都會被判成幻覺 → 一律退回規則型敘述
 * → 使用者永遠看不到 AI 版本，而且原因顯示為
 * 「LLM 輸出含未提供的數字」，看起來像模型在亂講，
 * 實際上是稽核名單沒更新。
 *
 * 這個 bug 的難查之處：它只在「使用者有開圖層」時發生。
 * 預設圖層組合下測試全綠，一開 Fib 就退版。 */
if (lf) {
  for (const line of lf.lines) {
    const nums = String(line).match(/-?\d+(?:\.\d+)?/g) || [];
    nums.forEach((s) => addNum(parseFloat(s)));
  }
}
```

規則版敘述（無 LLM 時）也要有圖層段落。`buildRuleNarrative(result, opts)` 的第二段尾端：

```js
const lf = layerFacts(o.layerContext);
if (lf) {
  const seg = ['圖上已開啟 ' + layerCtxCount(o.layerContext) + ' 個圖層'];
  seg.push(lf.hasAny
    ? '，其中可引用的排列結果為：' + lf.lines.join('；')
    : '，但這些圖層在本區間都沒有產出可引用的價位或標記');
  an.push(seg.join(''));
}
```

> **為什麼規則版也要有**：若只有 LLM 版會提圖層，那麼「沒設 API Key」的使用者
> 永遠看不到圖層相關的句子，而圖層是他自己剛剛才打開的。那會讓人以為
> 圖層功能只對 AI 模式有效。

#### D.4.10 `public/styles.css` — 樣式

```css
/* ── AI 分析工具鈕 ────────────────────────────────────────
   它與圖層鈕放在同一列，但改變的是「能不能框選」而不是「畫不畫線」。
   視覺上必須讓人一眼看出差別，否則使用者會以為它也是一個圖層，
   點下去期待圖上多一條線，結果圖完全沒變 —— 那看起來像壞掉。
   做法：左側一道分隔線 + 虛線外框。不用顏色區分，
   因為 active 態已經用顏色表達「開/關」，再加第二種顏色語意會混淆。 */
.tab-tool {
  margin-left: auto;
  border: 1px dashed var(--border-strong, #cfd6df);
  display: inline-flex; align-items: center; gap: 5px;
  position: relative;
}
.tab-tool::before {
  content: ''; position: absolute; left: -6px; top: 20%; bottom: 20%;
  border-left: 1px solid var(--border);
}
.tab-tool-i { font-size: 10px; opacity: .7; line-height: 1; }
.tab-tool.active { border-style: solid; border-color: var(--brand-soft-2, #d6e2fd); }
.tab-tool:not(.active) { color: var(--text-3); }
.tab-tool:not(.active) .tab-tool-i { opacity: .45; }

/* 「請先點我」的閃爍提示。1.6 秒後由 JS 移除 class。
   用 outline 而不是 border：border 會改變盒模型尺寸，
   在這顆按鈕上會讓整列圖層鈕横向跳動 1px。 */
.tab-tool.is-nudge { animation: tab-tool-nudge 0.8s ease-in-out 2; }
@keyframes tab-tool-nudge {
  0%, 100% { outline: 2px solid transparent; outline-offset: 1px; }
  50% { outline: 2px solid var(--brand, #1d4ed8); outline-offset: 1px; }
}
@media (prefers-reduced-motion: reduce) {
  .tab-tool.is-nudge { animation: none; outline: 2px solid var(--brand, #1d4ed8); }
}

/* 工具關閉時圖表游標：不能顯示 col-resize。
   is-selecting 優先於 is-tool-off（拖曳中一定是工具已開）。 */
#priceChart.is-tool-off { cursor: default; }

/* 面板內的「解讀依據」 */
.ra-layer-line { margin: 6px 0 0; font-size: 11.5px; line-height: 1.5; color: var(--text-3, #5f6b7d); }
.ra-layer-line.is-warn { color: #8a5a00; }
.ra-layer-box {
  display: flex; align-items: flex-start; gap: 6px; flex-wrap: wrap;
  margin: 8px 0 4px; padding: 6px 8px;
  background: var(--surface-2, #fafbfc);
  border: 1px solid var(--border, #e6e9ee);
  border-radius: var(--r-sm, 6px);
}
.ra-layer-k { flex: none; font-size: 11px; font-weight: 600; color: var(--text-3, #5f6b7d); line-height: 18px; }
.ra-layer-chips { display: flex; flex-wrap: wrap; gap: 4px; }
.ra-layer-chip {
  font-size: 11px; line-height: 16px; padding: 1px 6px;
  border-radius: 999px; background: #fff;
  border: 1px solid var(--border, #e6e9ee); color: var(--text-2, #46536b);
}
```

#### D.4.11 `public/sw.js` — 必須升版

```js
const VERSION = 'v1.0.51';   /* ← 從 v1.0.50 升上來 */
```

這一步**不可省略**。`sw.js` 的 `SHELL_ASSETS` 是「預快取殼」，任何資產變更未升 `VERSION`，
舊殼會供給舊 `index.html` 與舊 `range-analysis.js`，不會載入新程式，**而且沒有任何錯誤訊息**。
該檔註解已記錄 5 次同類事故。

### D.5 驗證

#### D.5.1 新增的測試

`tests/e2e-range-ai-tool.cjs`（322 行 / 12 節 / 50 項斷言）：

```bash
node tests/e2e-range-ai-tool.cjs
```

| 節 | 驗什麼 |
|---|---|
| [1] | 按鈕存在、位於 `#chartLayers` 內、**不帶 `data-overlay`**、文字與提示 |
| [2] | 工具鈕不污染圖層計數（`overlays` 沒有 `undefined` / `ai` key） |
| [3] | 點按鈕切換、`aria-pressed` 同步、`is-tool-off` 類別 |
| [4] | **工具關閉時拖曳不建立選取**（需求①的核心）、提示只出現一次 |
| [5] | 重新開啟後框選恢復、根數正確 |
| [6] | 快捷鍵 A 切換 |
| [7] | 圖層收集含意圖與結果、每層有中文標籤 |
| [8] | **AI 請求為 POST 且 body 帶 `layers` 與 `drawn`**（需求②的核心） |
| [9] | 面板出現「解讀依據」與圖層 chips、三區塊結構未破壞 |
| [10] | 關閉工具連帶清除選取、面板、遮罩 |
| [11] | 13 個資料圖層一顆都沒少、操作說明已更新 |
| [12] | 無 console / page 錯誤 |

#### D.5.2 既有測試不迴歸

```bash
node tests/range-metrics-unit.cjs      # 79 通過 / 0 失敗
node tests/e2e-range-analysis.cjs      # 90 通過 / 0 失敗
```

`e2e-range-analysis.cjs` 的 90 項全部通過，代表框選、面板定位、手勢、Esc、窄螢幕抽屜、
資料不足三區塊、換標的清除、分析期間不凍結等**既有 16 處事件全部保留**。

#### D.5.3 手動驗收清單

| # | 操作 | 預期 |
|---|---|---|
| 1 | 載入個股頁 → 技術分頁 | 「顯示圖層」列末端有 `◎AI 分析`，亮起 |
| 2 | 點它一下 | 變灰、圖表游標變箭頭、狀態列說「已停用」 |
| 3 | 在圖上拖曳 | **沒有任何選取**，狀態列提示先開工具，按鈕閃一下 |
| 4 | 再點一下 → 拖曳 | 正常框選、面板彈出、數字立刻出現 |
| 5 | 打開 Fib 八階 + 通道 → 按「用白話說明」 | 面板出現「解讀依據」列，含「Fib 八階」「通道」 |
| 6 | 看 AI 第二段 | 必須引用具體價位（如「Fib 0.618 的 198.2」） |
| 7 | 只打開見頂（該區間無訊號）→ 分析 | 「解讀依據」列出見頂，並註明該層沒有產出 |
| 8 | 按 A | 工具切換；按 R 重選 |
| 9 | 按 Esc | 面板關閉 + 選取清除 |

### D.6 已知取捨與未做的事

| # | 項目 | 決定 | 理由 |
|---|---|---|---|
| 1 | 預設開啟而非關閉 | `DEFAULT_TOOL_ON = true` | 預設關閉會讓既有使用者第一次拖曳毫無反應，與「壞了」無法區分。改一行可切嚴格模式 |
| 2 | 籌碼分佈只回報「有開」 | 不讀 POC/VAH/VAL 具體值 | 那些值畫在 canvas 上但沒掛進 `__geom`。從 DOM 圖例反推會把「讀不到」變成「讀到錯的數字」 |
| 3 | 布林只回報「有開」 | 不回上下軌數值 | 同上：繪製時算的是區域變數。硬猜一組上下軌比誠實說「只回報有開」更危險 |
| 4 | 圖層資訊不影響數字計算 | 只影響 AI 敘述 | 若影響計算，同一區間會因「開了什麼圖層」得出不同支撐壓力，那些數字就再也不能核對 |
| 5 | 壞 JSON body 不中斷請求 | 靜默退回無圖層 | 圖層是加分項。為一段壞 JSON 回 400，使用者會失去本來就拿得到的計量參數 |
| 6 | `fraud` 偵測未加 | 不在本次範圍 | 需求三點已完整覆蓋。可另案處理 |
| 7 | 首頁指數圖（5 圖層）未同步 | 不動 | 那是 `index-kline.js` 的另一套系統，`ma` 標籤是「五均線」，與個股 `cmma` 對應。混用會出錯 |

### D.7 三個必須記住的教訓

1. **`state.overlays[undefined] = true` 不會報錯。**
   `app.js` 的 `querySelectorAll('.tab')` 迴圈只要有新成員混進 `.tab` 系列就會踩到。
   防線必須有兩道：HTML 不帶 `data-overlay`（意圖），`app.js` 加 `hasOwnProperty` 守衛（保險）。

2. **新增數字給模型引用時，白名單必須同步。**
   圖層價位（Fib 八階、通道三軌）若沒進 `known` Set，每一次正確引用都會被判成幻覺。
   症狀是「AI 永遠退回規則版」，而原因顯示「LLM 輸出含未提供的數字」——
   看起來像模型亂講，實際上是稽核名單沒更新。**只在「有開圖層」時發生，預設組合下測試全綠。**

3. **靜態 HTML 屬性會被 JS 覆寫而遺失。**
   `paintToolBtn()` 重寫 `title` 時，把 HTML 裡寫的「快捷鍵 A」蓋掉了。
   凡是由 JS 生成的屬性，內容必須完整包含靜態版的資訊，不能依賴 HTML 的初始值補足。

---


---

## 附錄 E　進場型態圖層：四種供給枯竭型訊號

### E.0 一句話

在互動 K 線圖新增第 14 個圖層「進場型態」，把 VCP 突破、高緊旗形、回踩吞沒、威科夫震倉四種形態的判定規則逐條實作成 `lib/pattern-core.js`，並以 ◆ 菱形標記畫在觸發日。

> **「第 14 個」是相對程式碼實況（13 + 1）而言。**
> §3.8 另有一個「13 → 10，刪 `ma`／`trend`／`fvg`」的定案，目前**只在文件裡、程式碼未執行**。
> 兩者都做完之後，圖層總數是 **11**（10 + pattern），不是 10，也不是 14。
> 執行 §3.8 時務必只刪那三個明確列舉的 key——若誤刪 `pattern`，本附錄的全部成果會無聲消失。
> 詳見 §3.8 末尾的「與附錄 E 的數字關係」。

---

### E.1 為什麼要新增這一層，而不是併進見頂／見底

這是整個改動最關鍵的設計決定，也是唯一可能被質疑的地方。

**既有兩層回答的是「轉折」，新層回答的是「進場」。**

| | 見頂（peak） | 見底（trough） | 進場型態（pattern） |
|---|---|---|---|
| 問題 | 這裡該減碼嗎 | 這裡止跌了嗎 | 現在能進場嗎 |
| 時間軸 | 事後確認 | 事後確認 | **當下成立** |
| 標記位置 | 高點上方 2% | 低點下方 2% | **K 線實體上** |
| 觸發延遲 | 5~25 根（趨勢破線） | 5~20 根 | **0 根** |
| 操作意圖 | 減少部位 | 等待／觀察 | **建立部位** |

合併會造成兩個具體問題：

1. **意圖衝突**。想找進場點的人被迫連減碼訊號一起看，而兩者的視覺語言（▼ vs ◆）在同一張圖上會互相干擾。
2. **語意污染**。見頂／見底的 `stage` 是「型態類別」，進場型態的 `type` 是「形態名稱」，兩者欄位名不同卻長得很像，合併後 tooltip 會出現「見頂的失敗突破」與「進場的 VCP 突破」擺在一起的荒謬畫面。

所以分成三個獨立 key，各自可開可關。

---

### E.2 四種形態的判定規則（照規格逐條轉譯）

全部照《量化技術形態識別與篩選規範》實作，**沒有自行調整任何門檻**。每一條後面標了規格章節。

#### 全域趨勢濾網（規格 §0）

```
Close[0] > SMA(Close,50)[0]
SMA(Close,50)[0] > SMA(Close,200)[0]
SMA(Close,200)[0] > SMA(Close,200)[-20]
```

**只對 VCP 與回踩吞沒生效。** 高緊旗形與威科夫震倉不看濾網——這不是偷懶：

- 高緊旗形本身就是「40 天漲 90%」的極端強勢，再要求它站在 SMA50 之上是多餘的；
- 威科夫震倉發生在**長期箱體底部**，那時價格通常還在均線之下。套濾網會把所有有效的震倉訊號全部濾掉——這是「濾網讓好訊號消失」的典型案例，而症狀是「這個圖層好像沒什麼用」，不是報錯。

#### 形態 A：VCP 突破（規格 §1）

| # | 條件 | 實作 |
|---|---|---|
| 前置 | 過去 60 日內曾創 252 日新高 | 單調佇列預算前綴和，O(n) |
| ① | `ATR(14)/Close <= 0.035` 且 10 日幅度 `<= 0.12` | `atr()` Wilder 平滑 |
| ② | 過去 5 日至少 3 日 `Vol < 0.6 × SMA50(Vol)` | 逐日比對 |
| ③ | `Close[0] > Max(High[-10:-1])` | `hiLo(full, i-10, i-1)` |
| ④ | `Vol[0] >= 1.8 × SMA50(Vol)` | 量比 |
| 排除 | 上影線 `(High-Close)/(High-Low) > 0.40` | 直接剔除 |

**前置條件為什麼要用單調佇列**：樸素寫法是對 60 個候選日各掃 252 天，共 15,000 次取值；1250 根序列就是 1,600 萬次。實測讓單次 `drawChart` 增加 100ms 以上，而 `drawChart` 是 hover 每幀都可能呼叫的函式——圖會明顯卡頓。改成先標記「每天是否創新高」再做前綴和，預算一次 O(n)，查詢 O(1)。**1250 根實測 9.1ms**。

#### 形態 B：高緊旗形（規格 §2）

| # | 條件 |
|---|---|
| ① | 過去 40 日 `(Max(High)-Min(Low))/Min(Low) >= 0.90` |
| ② | 近 15 日 `Min(Low) >= 0.75 × Max(High,40)` |
| ③ | 近 10 日均量 `< 0.5 ×` 旗桿期均量 |
| ④ | `Close[0] > Max(High[-15:-1])` 且 `Vol >= 1.5 × SMA20(Vol)` |

**這裡有一個必須講清楚的實作決定：所有窗口都以 `i-1` 收尾，不含突破日。**

若把突破日算進旗桿窗口，「旗桿最高點」會變成突破日自己的高點，於是「回撤不超過 25%」變成拿突破價當基準——那條條件就幾乎永遠成立，形同沒有檢查。這是典型的「窗口多算一根」錯誤。

測試實測：正確實作下 `pivotPrice = 19.9`（旗面最高）、回撤 7.9%；若含突破日則 `pivotPrice = 21.2`、回撤 12.3%。兩者都過門檻，但意義完全不同。

**第二個決定：旗桿期均量要扣掉旗面那 15 日。**

規格寫的是「小於前期急升階段的平均成交量」。若直接用 40 日全窗，那 40 天裡有一大段是旗面本身（低量），會把基準拉低，於是「旗面不算特別縮」也能過關。所以取 `[i-40+1, i-15]` 這 25 根作為旗桿期。

#### 形態 C：回踩看漲吞沒（規格 §3）

| # | 條件 |
|---|---|
| ① | `Close[-1] < Open[-1]`（前一日陰線）且 `Close[-1] < Close[-4]` |
| ② | `Min(Low[0],Low[-1]) <= 1.015 × EMA20[0]` 且 `Close[0] >= 0.98 × EMA20[0]` |
| ③ | `Close[0] > Open[0]` 且 `Open[0] <= Close[-1]` 且 `Close[0] >= Open[-1]` |
| ④ | `Vol[0] > Vol[-1]` 且 `Vol[0] >= 1.2 × SMA20(Vol)` |

條件③用 `>=` 而非 `>`：`Close[0]` **等於** `Open[-1]` 算完全包覆。寫成 `>` 會把「剛好收在前日開盤價」這種教科書級的完美吞沒漏掉——而那正是最常被拿來當範例的型態。

#### 形態 D：威科夫震倉（規格 §4）

| # | 條件 |
|---|---|
| ① | `t=-60..-2` 的 10% 分位數低點 = `Support_Level` |
| ② | `Low[0] < 0.99 × Support_Level`（跌破至少 1%） |
| ③ | `Close[0] > Support_Level` 且 `(Close-Low)/(High-Low) >= 0.65` |
| ④ | `Vol[0] >= 1.5 × SMA50(Vol)` |

分位數樣本少於 20 根時直接不判定——用 5 根算 10% 分位數沒有統計意義，那個「支撐」只是隨機取到的一個低點。

---

### E.3 逐檔修改清單

| 檔案 | 變化 | 說明 |
|---|---|---|
| `lib/pattern-core.js` | **新增 851 行** | 四種形態判定 + 趨勢濾網 + 數學工具 |
| `lib/pattern-core.js` 掛載 | `window.PatternCore` + `module.exports` | 雙棲，純 ES5 |
| `server.js` | **+18 行** | `LIB_STATIC_ALLOW` 白名單加入 `/lib/pattern-core.js` |
| `index.html` | **+12 行** | 第 14 顆圖層鈕 + `<script>`（排在 app.js 前） |
| `index.html` | 註解 13→14 | 兩處計數說明 |
| `public/app.js` | **+約 330 行** | `state.patterns`、`computePatterns`、`patternCacheKey`、`drawPatternMarkers`、`hoverPatternLines`、`hexToRgba`、圖例 |
| `public/app.js` | `overlays` +1 key | `pattern: false` |
| `public/range-analysis.js` | **+40 行** | 圖層表三處 + `layerContext` 的 pattern 段 |
| `public/sw.js` | 版本 +1、`SHELL_ASSETS` +1 | `v1.0.51` → `v1.0.52` |
| `tests/pattern-core-unit.cjs` | **新增（59 斷言）** | 含規格 §6.1 的 A1/A2/B1/C1 四用例 |
| `tests/e2e-pattern-layer.cjs` | **新增（43 斷言）** | 接線驗證 |

---

### E.4 可直接套用的核心程式碼

#### E.4.1 `lib/pattern-core.js` — 型態定義表

```js
var PATTERN_TYPES = {
  VCP: {
    code: 'VCP', label: 'VCP 突破', short: 'VCP',
    ref: 'Minervini · 波動率收縮',
    color: '#c2410c',
  },
  HTF: {
    code: 'HTF', label: '高緊旗形', short: 'HTF',
    ref: 'O\u2019Neil / Bulkowski',
    color: '#a21caf',
  },
  ENGULF: {
    code: 'ENGULF', label: '回踩吞沒', short: '吞沒',
    ref: 'Nison · 蠟燭圖反轉',
    color: '#b45309',
  },
  SPRING: {
    code: 'SPRING', label: '威科夫震倉', short: '震倉',
    ref: 'Wyckoff · 吸籌末端',
    color: '#0e7490',
  },
};

var PATTERN_ORDER = ['VCP', 'HTF', 'ENGULF', 'SPRING'];
```

**為什麼 code 用大寫英文而非中文**：理由與 `peak-core` 的 `stage` 相同——中文是顯示字串，會隨文案調整；code 是資料契約，測試與 AI 都靠它。

**顏色怎麼選的**：四個色都刻意避開「紅漲綠跌」的語義色（`--up:#d92b2b`、`--down:#0f9d58`）。型態標記如果用了純紅，會被誤讀成「這根是陽線」——而它其實是「這裡有進場訊號，可能出現在陰線那天（例如威科夫震倉的長下影線）」。

#### E.4.2 `lib/pattern-core.js` — 趨勢濾網的邊界處理

```js
/**
 * SMA200 的斜率參考點。
 *
 * ⚠ 這裡不能直接寫 `s[i - lookback]`。
 *
 * SMA200 在索引 199 才有第一個有效值。若 i=209、lookback=20，
 * `s[189]` 是 **null**（只有 190 個值，不足 200）——於是
 * 「SMA200 是否上升」永遠無法判定，i=200~218 這 19 根的信號
 * 會被無聲吃掉。
 *
 * 解法：把參考點往**後**夾到第一個有效值（C.trendMaSlow - 1）。
 * 方向很重要——往前找只會一路撞到 null 然後放棄，往後找才是
 * 「用目前能取到的最早有效值」。
 */
var prevIdx = i - C.trendSlopeLookback;
var firstValid = C.trendMaSlow - 1;
if (prevIdx < firstValid) prevIdx = firstValid;
var ma200prev = s[prevIdx];
```

**這個 bug 是實際踩到的**：初版寫成 `while (prevIdx > 0 && s[prevIdx] == null) prevIdx -= 1;`——往**前**找。結果 `s[189]` 往前全是 null，一路退到 0，然後放棄。測試裡「穩定上升趨勢應該通過」直接失敗。

方向反了這件事很隱蔽：程式不報錯、只是所有早期信號被歸類為「不符合趨勢濾網」。而新股上市第 200~219 天正好是型態開始密集出現的時候。

#### E.4.3 `public/app.js` — 快取鍵

```js
function patternCacheKey(full, symbol) {
  var a = full[0] || {}, b = full[full.length - 1] || {};
  var d = (typeof window !== 'undefined' && window.PatternCore)
    ? window.PatternCore.PATTERN_DEFAULTS : {};
  return [
    'pattern', symbol || '', state.tf || 'day', full.length, a.t, b.t,
    d.vcpAtrPctMax, d.vcpRangePctMax, d.vcpDryUpCount, d.vcpVolExpansion,
    d.htfPoleGain, d.htfRetraceMax, d.htfBreakVol,
    d.pullbackEmaTouch, d.pullbackVolExpansion,
    d.springSupportPct, d.springBreakPct, d.springClosePosMin, d.springVolExpansion,
    d.cooldownBars, d.maxMarks,
  ].join('|');
}
```

**鍵裡必須有 `state.tf`**。日線與週線是不同的序列，共用快取會讓切到週線時看到日線的標記——而且那個標記在週線圖上看起來「剛好也像個型態」，不容易發現。

**所有門檻參數都進鍵**。少了任何一個，調參後圖上不會變，而症狀是「改了程式碼但沒效果」，只有「同標的、同區間」才重現。

#### E.4.4 `public/app.js` — 繪製函式（菱形）

```js
function drawPatternMarkers(ctx, marks, opts) {
  if (!marks || !marks.length) return;

  var xOf = opts.xOf, yOf = opts.yOf;
  var padL = opts.padL, plotW = opts.plotW, padT = opts.padT, plotH = opts.plotH;
  var viewStart = opts.viewStart, viewCount = opts.viewCount;

  ctx.save();
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';

  var lastLabelRight = -Infinity;
  var drawn = [];

  for (var i = 0; i < marks.length; i++) {
    var mk = marks[i];
    var vi = mk.idx - viewStart;
    if (vi < 0 || vi >= viewCount) continue;

    var x = xOf(vi);
    var y = yOf(mk.price);
    if (!isFinite(y) || y < padT - 2 || y > padT + plotH + 2) continue;

    var col = mk.color || '#64748b';

    /* --- 菱形（旋轉 45° 的方框） --- */
    var r = 7;
    ctx.beginPath();
    ctx.moveTo(x, y - r);
    ctx.lineTo(x + r, y);
    ctx.lineTo(x, y + r);
    ctx.lineTo(x - r, y);
    ctx.closePath();

    ctx.fillStyle = hexToRgba(col, 0.18);
    ctx.fill();
    ctx.strokeStyle = col;
    ctx.lineWidth = 1.6;
    ctx.stroke();

    /* --- 文字膠囊：只放簡稱，完整名稱留給 tooltip --- */
    var text = mk.short || mk.type;
    ctx.font = '600 10px ui-sans-serif, system-ui, -apple-system, sans-serif';
    var tw = ctx.measureText(text).width;
    var pillW = tw + 10;
    var pillLeft = x - pillW / 2;
    var pillRight = x + pillW / 2;
    var py = y - r - 10;

    var fitsLeft = pillLeft > padL && pillRight < padL + plotW;
    var fitsTop = py - 7.5 > padT;
    var noOverlap = pillLeft >= lastLabelRight + 6;
    var labeled = fitsLeft && fitsTop && noOverlap;

    if (labeled) {
      ctx.fillStyle = 'rgba(255,255,255,.94)';
      roundRect(ctx, pillLeft, py - 7.5, pillW, 15, 4);
      ctx.fill();
      ctx.strokeStyle = col;
      ctx.lineWidth = 1;
      ctx.stroke();

      ctx.fillStyle = col;
      ctx.textAlign = 'center';
      ctx.fillText(text, x, py);

      lastLabelRight = pillRight;
    }

    drawn.push({
      type: mk.type, idx: mk.idx, date: mk.date,
      price: mk.price, stopLoss: mk.stopLoss, volRatio: mk.volRatio,
      x: Math.round(x), y: Math.round(y), labeled: !!labeled,
    });
  }

  ctx.restore();

  if (state.chartGeom) state.chartGeom.patterns = drawn;
}
```

**為什麼是菱形而非三角形**：三角形在這個圖上已經被見頂（▼）、見底（▲）、趨勢（▲▼）三個圖層佔滿了。再用形狀會撞語意。

**為什麼畫在 K 線實體上（`yOf(mk.price)`）而非價格外側**：型態指的是「這一天的 K 線本身符合條件」，不是「這個價位有支撐」。畫在收盤價上，使用者對照 tooltip 時位置一致——而收盤正是型態判定實際使用的價位。

#### E.4.5 `public/app.js` — 顏色轉 rgba

```js
function hexToRgba(hex, alpha) {
  var h = String(hex || '').trim();
  if (!/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(h)) return hex;
  if (h.length === 4) {
    h = '#' + h[1] + h[1] + h[2] + h[2] + h[3] + h[3];
  }
  var r = parseInt(h.slice(1, 3), 16);
  var g = parseInt(h.slice(3, 5), 16);
  var b = parseInt(h.slice(5, 7), 16);
  return 'rgba(' + r + ',' + g + ',' + b + ',' + alpha + ')';
}
```

**為什麼不直接寫死 rgba**：那會讓「改主色」變成要改兩處（描邊與填充），而兩處一旦不同步，菱形看起來就像壞掉的漸層。

**遇到不認識的格式回傳原字串**：寧可失去透明效果，也不要讓整段繪製因為解析失敗而丟例外。

#### E.4.6 `public/app.js` — hover tooltip

```js
function hoverPatternLines(bar) {
  if (!bar || !state.overlays.pattern) return '';
  var pt = state.patterns;
  if (!pt || !pt.ok || !pt.marks || !pt.marks.length) return '';

  var key = isoDate(bar.t);
  var hits = [];
  for (var i = 0; i < pt.marks.length; i++) {
    if (pt.marks[i].date === key) hits.push(pt.marks[i]);
  }
  if (!hits.length) return '';

  var out = '';
  hits.forEach(function (h) {
    out += '<br><span style="color:' + h.color + ';font-weight:600">◆ '
      + h.label + '</span>';
    out += '<br><span style="opacity:.75">依據：</span>'
      + '<span style="font-size:11px">' + h.reason + '</span>';
    if (h.stopLoss != null && isFinite(h.stopLoss)) {
      out += '<br><span style="opacity:.75">止損參考：</span>' + fmtPrice(h.stopLoss);
      if (h.riskPct != null && isFinite(h.riskPct)) {
        out += '<span style="opacity:.55">（' + h.riskPct.toFixed(1) + '%）</span>';
      }
    }
    if (h.ref) {
      out += '<br><span style="opacity:.5;font-size:10px">' + h.ref + '</span>';
    }
  });
  out += '<br><span style="opacity:.55;font-size:10px">未經回測，僅為規則觸發</span>';
  return out;
}
```

**用迴圈收集而非找到第一個就 break**：實測會發生「VCP 突破當天同時符合回踩吞沒」（放量陽線包覆前一天陰線，而那天的低點剛好碰到 EMA20）。這不是 bug，是兩個獨立規則同時成立——那天的訊號強度其實更高。

**「未經回測，僅為規則觸發」這一行不能省**。專案裡見頂／見底的 tooltip 都有這一行，理由相同：型態的歷史勝率差異極大（高緊旗形平均漲幅最高但樣本極少），寫死一個數字會變成沒人驗證過的宣傳。

#### E.4.7 `public/app.js` — 圖例（只在有命中時列）

```js
if (state.overlays.pattern && state.patterns && state.patterns.ok
    && state.patterns.marks && state.patterns.marks.length) {
  var ptCore = (typeof window !== 'undefined') ? window.PatternCore : null;
  var ptOrder = (ptCore && ptCore.PATTERN_ORDER) ? ptCore.PATTERN_ORDER : ['VCP', 'HTF', 'ENGULF', 'SPRING'];
  var ptTypes = (ptCore && ptCore.PATTERN_TYPES) ? ptCore.PATTERN_TYPES : {};
  var hitTypes = {};
  state.patterns.marks.forEach(function (m) { hitTypes[m.type] = true; });
  ptOrder.forEach(function (code) {
    if (!hitTypes[code]) return;
    var def = ptTypes[code] || {};
    items.push('<span style="color:' + (def.color || '#64748b') + '"><b>◆</b>'
      + (def.label || code) + '</span>');
  });
}
```

**`if (!hitTypes[code]) return;` 這一行是關鍵**。圖例說「VCP 突破」但圖上沒有菱形，比不列更糟——使用者會以為圖壞了。

**只列有命中的型態**，不是四種全列。這與見頂圖例不同（見頂四種全列），理由是見頂的四種是「可靠度階梯」，全列有意義；型態的四種是「互斥的形態」，列了沒中的只是噪音。

#### E.4.8 `server.js` — 白名單

```js
  '/lib/pattern-core.js',
]);
```

**這一行沒加，功能就完全不會動。** `server.js` 的 `LIB_STATIC_ALLOW` 是明確白名單（不是 `/lib/` 前綴放行，因為 `lib/` 底下有 `screener.js`、`yahoo.js`、`llm.js` 等含密鑰與評分權重的檔案）。

**實際踩到的症狀**：`GET /lib/pattern-core.js` 回 `404`，`window.PatternCore` 是 `undefined`，`computePatterns()` 回傳「型態核心未載入」。圖層鈕存在、點了會亮、按鈕高亮正確、圖層計數 +1——**但一個菱形都不畫，console 完全乾淨**。

這是最典型的「功能安靜地不見」。E2E 測試的第 `[1]` 節就是專門擋這個。

#### E.4.9 `public/range-analysis.js` — 圖層表三處

```js
var LAYER_LABEL = {
  /* …既有 10 項… */
  pattern: '進場型態',
};

var LAYER_MEANING = {
  /* …既有 10 項… */
  pattern: '找進場型態（VCP 突破／高緊旗形／回踩吞沒／威科夫震倉），'
    + '重點是突破價位、量比與止損參考',
};

var LAYER_ORDER = ['peak', 'levels', 'trough', 'boll', 'vol', 'vp',
  'cmma', 'fib', 'chan', 'gaps', 'pattern'];
```

#### E.4.10 `public/range-analysis.js` — 排圖結果收集

```js
if (on.pattern) {
  var pt = (SA.state && SA.state.patterns) || null;
  var marks = (pt && pt.ok && pt.marks) ? pt.marks : [];
  var vtStart = g.viewStart || 0;
  var inRange = marks.filter(function (m) {
    return m.idx >= lo + vtStart && m.idx <= hi + vtStart;
  });
  if (!pt) {
    d.pattern = '圖層已開啟，但型態尚未計算完成';
  } else if (!pt.ok) {
    d.pattern = '型態計算未完成（' + (pt.note || '原因不明') + '）';
  } else if (!inRange.length) {
    d.pattern = '選取區間內沒有符合條件的進場型態';
  } else {
    d.pattern = inRange.map(function (m) {
      var seg = m.label + '（' + (m.date || '') + '）收盤 ' + px(m.price);
      if (m.pivotPrice != null) seg += '、樞軸 ' + px(m.pivotPrice);
      if (m.volRatio != null) seg += '、量比 ' + m.volRatio.toFixed(2) + '×';
      if (m.stopLoss != null) seg += '、止損參考 ' + px(m.stopLoss);
      return seg;
    }).join('；');
  }
}
```

**為什麼讀 `SA.state.patterns` 而不重新計算**：`drawChart` 已經算過並存快取。再算一次不只是多花 10ms——若序列在兩次呼叫之間更新（例如剛換標的），送給 AI 的型態會與畫面不一致。**AI 引用圖上不存在的價位，比不引用更糟。**

**只取落在選取區間內的型態**：使用者框了一段，問的是那一段。把區間外的型態塞給 AI 會讓它講出圖上根本沒有的東西。

#### E.4.11 `public/index.html` — 按鈕與 script

```html
<button class="tab" data-overlay="pattern"
        title="進場型態：VCP 突破／高緊旗形／回踩吞沒／威科夫震倉（四種供給枯竭型進場訊號）">進場型態</button>
```

```html
<script src="/lib/pattern-core.js"></script>
```

**必須在 `app.js` 之前**：`drawChart` 會讀 `window.PatternCore.scanPatterns()`。順序錯了，型態圖層永遠顯示「型態核心未載入」，而 console 乾淨（有 `typeof` 守衛）。

#### E.4.12 `public/sw.js` — 版本與預快取

```js
  '/lib/pattern-core.js',
  '/lib/signal-bundle.js',
```

```js
const VERSION = 'v1.0.52';
```

**兩個都要改，缺一不可。** 只加 `SHELL_ASSETS` 不升版，舊殼仍供應舊資產清單；只升版不加清單，新殼缺這個檔案。

---

### E.5 驗證

#### E.5.1 新增測試

**`tests/pattern-core-unit.cjs` — 59 通過 / 0 失敗**

照規格 §6.1 的四個用例逐項斷言：

| 節 | 內容 | 斷言數 |
|---|---|---|
| [1] | 基礎數學（SMA／EMA／ATR／分位數） | 11 |
| [2] | **規格 §6.1 測試集 A**：回踩吞沒（A1 命中、A2 不命中、A2 邊界） | 9 |
| [3] | **規格 §6.1 測試集 B**：威科夫震倉（B1 命中 + 反例） | 8 |
| [4] | **規格 §6.1 測試集 C**：一字板除零保護 | 4 |
| [5] | 形態 A VCP（命中 + 上影線反例） | 7 |
| [6] | 形態 B 高緊旗形（命中 + 5 項數值核對） | 6 |
| [7] | 掃描整合（資料不足／欄位完整／排序／上限／冷卻／濾網） | 12 |
| [8] | 效能（1250 根 < 60ms） | 2 |

規格給的數字直接引用，不重算期望值。例如 B1：
```
Low[0] (49.20) < 0.99 × 50.00 (49.50)  ✓
Close[0] (50.80) > 50.00               ✓
(50.8-49.2)/(51.2-49.2) = 0.80 >= 0.65 ✓
3,200,000 / 2,000,000 = 1.6 >= 1.5     ✓
```
斷言直接比對這四個數字，不是只驗「有沒有回傳值」。

**`tests/e2e-pattern-layer.cjs` — 43 通過 / 0 失敗**

| 節 | 內容 |
|---|---|
| [1] | 資產可取得（HTTP 200、>10KB）、`window.PatternCore` 存在、script 順序在 app.js 前 |
| [2] | 按鈕存在、文字正確、title 說明四種、預設關閉、14 個資料圖層 |
| [3] | `state.overlays` 有 pattern key、預設 false、剛好 14 個 key |
| [4] | 點擊後 overlay=true、按鈕高亮、快取計算成功、geom 與快取一致 |
| [5] | 圖例（有命中才列 ◆）、圖層計數同步 |
| [6] | 關閉後 geom 清空（不沿用上一幀） |
| [7] | 既有 13 個圖層 key 沒少、三個快取鍵互不污染 |
| [8] | 區域分析圖層表含 pattern、中文標籤、讀圖意義含止損 |
| [9] | sw.js 版本 v1.0.52、`SHELL_ASSETS` 收錄 |
| [10] | 無 JS 錯誤 |

**測試刻意用 MU 而非 AAPL**：MU 在 2 年日線上有 4 個型態標記，能同時驗到「有命中」與「無命中」兩條繪製路徑。只驗 AAPL（2 個）也夠，但 MU 的型態分佈更廣，對標籤反疊字的壓力更大。

#### E.5.2 既有測試不迴歸

| 測試 | 結果 | 說明 |
|---|---|---|
| `tests/pattern-core-unit.cjs` | **59 / 0** | 新增 |
| `tests/e2e-pattern-layer.cjs` | **43 / 0** | 新增 |
| `tests/e2e-range-analysis.cjs` | **90 / 0** | 圖層數斷言 13 → 14 |
| `tests/e2e-range-ai-tool.cjs` | **51 / 0** | 圖層數斷言 13 → 14 |
| `tests/range-metrics-unit.cjs` | **79 / 0** | 未受影響 |
| `tests/cm-tools.cjs` | **61 / 0** | 未受影響 |

**合計 383 通過 / 0 失敗。**

`tests/chart-overlays.mjs` 為 **11/13**，但這是**既有失敗**——用 `git stash` 拿掉本次全部改動後重跑，結果同樣是 11/13（VAH/VAL 座標與 FVG 覆蓋兩項）。與本次改動無關。

#### E.5.3 真實資料驗證

20 檔美股 × 2 年日線（500 根）掃描：

```
TSLA   → ENGULF@2025-10-23
AMD    → SPRING@2026-02-06
META   → SPRING@2025-10-06
MSFT   → SPRING@2026-01-23, SPRING@2026-06-26
AAPL   → ENGULF@2025-12-19, SPRING@2026-01-30
COST   → SPRING@2026-09-25
MU     → ENGULF@2025-11-14, SPRING@2026-03-31, ENGULF@2026-10-01, SPRING@2026-11-23
PLTR   → SPRING@2026-11-03
SMCI   → SPRING@2026-02-03
ARM    → SPRING@2026-02-05
CRM    → SPRING@2026-02-24
NVDA / AVGO / GOOGL / AMZN / NFLX / INTC / QCOM / TXN / ADBE → (無)
```

11/20 命中，頻率合理。分佈上 SPRING 最多、ENGULF 次之，VCP 與 HTF 為零——**這是規格門檻本意，不是 bug**。

VCP 漏斗實測（12 檔、3480 個候選日）：

```
趨勢濾網淘汰 2363（68%）
ATR 收斂淘汰   652（19%）
10 日幅度淘汰   58
量能枯竭淘汰    398
樞軸突破淘汰      7
放量確認淘汰      2
上影線剔除        2
→ 全部通過        0
```

最後只剩 2 次能走到「上影線」這一關，兩次都被剔除。**VCP 在真實資料上本來就極罕見**——Minervini 的書裡也說一年看不到幾次。這是正確行為：如果一個篩選器在 20 檔裡抓出 30 個 VCP，那它的門檻一定寫鬆了。

---

### E.6 已知取捨與未做的事

| # | 取捨 | 理由 |
|---|---|---|
| 1 | **不做「即將突破」的預警** | 規格的條件全部寫「今天收盤已突破」。改成「快要突破」需要另一套門檻，而預警的誤報率遠高於確認。做不好會變成「每天都有型態」。 |
| 2 | **不做勝率統計** | 型態的歷史統計差異極大（高緊旗形平均漲幅最高但樣本極少）。寫死數字會變成沒人驗證過的宣傳。要做的話應該走回測腳本（`scripts/peak-backtest/` 那種），而不是寫在前端。 |
| 3 | **週線只換序列，不換門檻** | 規格寫的是日線。切到週線時，`ATR(14)` 變成 14 週、252 日新高變成 252 週新高——那些數字在週線上沒有意義。目前的行為是「照算」，會偏離規格本意。**這是已知的未做事項**，正確做法是週線用另一組參數表。 |
| 4 | **只留最近 8 個標記** | `maxMarks: 8`。超過時取最近的 8 個。理由：圖面會被標記淹沒，而「三個月前的型態」對今天進場的參考價值低於上週的。 |
| 5 | **同型態冷卻期 20 根** | 突破型態在「突破後回測再突破」時會連續觸發。實測一個月內可能出現 4 次 VCP 突破標記——那不是四個機會，是同一段行情被切碎。 |
| 6 | **VCP 前置條件用前綴和而非即時計算** | 樸素寫法讓單次 `drawChart` 增加 100ms+。代價是多一份 `Int32Array`（1250 根 = 5KB），完全值得。 |
| 7 | **`d.pattern` 在某些情況只說「沒有」** | 例如「選取區間內沒有符合條件的進場型態」。**沒說的是「為什麼沒有」**——那需要逐條判定失敗原因，成本高於效益。真要做的話應該做成「點開圖層時顯示漏斗」，而不是塞進 AI 的 prompt。 |

---

### E.7 三個必須記住的教訓

#### 教訓一：白名單少一行，功能就完全消失且不報錯

`server.js` 的 `LIB_STATIC_ALLOW` 是明確白名單。**新模組沒加進去 = 404 = `window.PatternCore` 是 `undefined`**，而 `computePatterns()` 回傳的是「型態核心未載入」——一個看起來像「前端版本太舊」的訊息。

實際症狀的完整清單（全部安靜）：

- 圖層鈕存在、可點、會高亮 ✓
- 圖層計數 +1 ✓
- 圖例空白（因為 `marks.length` 是 0）✓
- console 完全乾淨 ✓
- **一個菱形都不畫** ✗

要擋這件事，測試必須直接 `fetch('/lib/pattern-core.js')` 驗 HTTP 200，不能只驗「`window.PatternCore` 存不存在」——後者在某些載入順序下會是 `true` 而檔案其實取不到。

#### 教訓二：形態的「窗口邊界」比門檻更容易寫錯

高緊旗形的旗桿窗口如果含突破日，`pole.hi` 會被突破當天的高點墊高，於是「回撤不超過 25%」永遠成立。

```
正確：pivotPrice = 19.9（旗面最高）、回撤 7.9%
錯誤：pivotPrice = 21.2（突破日高點）、回撤 12.3%
```

**兩者都過門檻。** 測試若只驗「有沒有命中」，這個 bug 永遠不會被發現——必須驗**具體數值**（`pivotPrice === 19.9`）。

同理，旗桿期均量要扣掉旗面那 15 日。若用 40 日全窗，基準被旗面的低量拉低，「縮量」條件形同虛設。

**這類錯誤的共同特徵：不會報錯、不會少命中、只是命中的東西不是它該命的。** 唯一能擋住的方法是逐條數值斷言。

#### 教訓三：`state.overlays` 多一個 key，會牽動四個地方

新增 `pattern` 這一個 key，實際要改的有：

1. `app.js` 的 `state.overlays`（否則點擊迴圈 key 對不上，點了沒反應）
2. `app.js` 的 `renderLegend`（否則圖例沒有型態說明）
3. `range-analysis.js` 的 `LAYER_LABEL` / `LAYER_MEANING` / `LAYER_ORDER`（否則 AI 拿不到、也不會引用）
4. **三支測試的圖層數量斷言**（`e2e-range-analysis.cjs`、`e2e-range-ai-tool.cjs`、新的 `e2e-pattern-layer.cjs`）

第 4 點最容易漏，因為它不在「功能」的清單裡。而症狀是「跑測試才發現」，不是「使用時發現」。

**更根本的問題：`state.overlays` 的 key 數量被寫死在三個測試裡。** 這次是 13→14，下次是 14→15。正確做法是從 `state.overlays` 動態推導期望值，或至少把常數集中在一處。這次沒做是因為改動最小化優先——但這是技術債，記錄在此。

---

### E.8 後續演進：v3.0 規範升級與「兩個 VCP」消歧義

本附錄寫於「第一版四型態上線」時。之後又發生兩件會影響閱讀本附錄的事，記在這裡以免日後照著舊文改錯。

#### E.8.1 `lib/pattern-core.js` 已升級為 v3.0 規範

E.2 的判定規則表是**第一版**（依當時使用者提供的規格）。實際程式碼後來對齊 `v3_0.py` / `v3_0.md`，與本附錄的文字有以下實質差異：

| 項目 | 第一版（E.2 的描述） | v3.0 現況（程式碼實況） |
|---|---|---|
| VCP 的波動門檻 | 只比 ATR 比值 | **同時**要求 `ATR(14)/Close ≤ 3.5%` **與** 10 日箱體 `(Max(High,-10,-1)-Min(Low,-10,-1))/Close ≤ 12%` |
| VCP 的參考點 | 概念上是「突破當根」 | 全部條件**錨定在 `[-1]`**（突破前一根）。`Window(X,-a,-b)` 是**閉區間**，這點寫錯會整體偏移一根 |
| VCP 量能 | 只看放量 | 放量 **＋** 枯竭（`Window(Volume,-5,-1)` 至少 3 根低於 `0.60×SMA50`），兩者都要 |
| 全域濾網 | 無 | **三道**：股價 ≥ \$5 且 20 日均額 ≥ \$10M、止損空間 ≤ 8%、資料 ≥ 260 根 |
| 高緊旗形窗口 | 40 日 | 旗桿 `Window(-40,-11)`（30 根）＋ 旗面 `Window(-10,-1)`（10 根），且要求旗桿低點**嚴格早於**高點 |

**實測結論（重要）**：用 495 檔 × 2 年真實日線跑 v3.0，**VCP 與高緊旗形各 0 次命中**。這個結果用 pandas 獨立重寫同一套條件、跑同一批資料交叉驗證過，兩邊都是 0 —— 不是實作錯誤，是規範本身的嚴格度。實務主力是回踩吞沒（約 360 次）與威科夫震倉（約 241 次）。

#### E.8.2 「0 命中」的解法：條件拆解 + 準命中層

「今天 0 檔」在使用體驗上是死路——使用者無法分辨「市場真的沒有」與「程式壞了」。因此新增：

- `evalVCP` / `evalHTF`：把 AND 短路改成逐條記錄（`key/label/pass/actual/threshold`），`detectVCP`/`detectHTF` 成為薄包裝，**判定結果完全不變**
- `scanLatest` 新增 `nearMiss`（差 ≤ 3 條的「準備中」名單）
- 前端以**虛線徽章 + 分數（如 5/8）**呈現，且一定標「差 N 條」

⚠ **虛線與實線絕不能長得一樣**。實線＝今天成立，虛線＝還在成形。若混用，使用者會把「準備中」讀成「已成立」——這是這個功能唯一的致命誤讀方式。

#### E.8.3 ⚠ 專案裡有兩個「VCP」，不是同一個東西

這是**最容易搞錯、且已經實際造成混淆**的一件事。兩套策略過去在畫面上都印「VCP」：

| | 「跳空突破」（舊稱 VCP） | 「VCP」（v3.0 型態層） |
|---|---|---|
| 判定 | 跳空 ≥2.5% ＋ RVOL ≥1.8x ＋ CLV ≥0.80 ＋ BBW 分位 <15% | ATR/箱體收縮 ＋ 樞軸突破 ＋ 量能枯竭 |
| 模組 | `lib/vcp.js` → `lib/vcp-tag.js` | `lib/pattern-core.js` |
| 欄位 | `vcpState` / `vcpScore` / `vcpBreakout` | `pattern.marks` / `pattern.nearMiss` |
| 顯示位置 | AI 選股「代碼／名稱」欄徽章 | AI 選股「型態」欄徽章 |

兩者在同一列會**同時出現**（代碼欄一個、型態欄一個），使用者看到兩個「VCP」無法分辨。

**2026-12 處置**：保留 v3.0 的「VCP」（它才是 Minervini 的 VCP），把跳空策略改名為「**跳空**」。

⚠ **只改顯示文字，不動欄位名與檔名**。`vcpState` / `vcpLabel` / `vcpBreakout` 已進 `action-synthesis` 的訊號合成與歷史帳本，改名會破壞既有資料相容性。看到程式碼裡還叫 `vcp*` 是**正常的**，那是刻意的。

---

## 附錄 E.9　首頁互動 K 線圖的資料新鮮度（v1.0.58）

### E.9.0 一句話

使用者回報「互動 K 線圖和標籤數據沒有更新」。追查後是**三個互相獨立、但症狀完全一樣**的缺陷疊在一起；三者都修好之後，還補上「讓新鮮度在畫面上看得見」——因為原本的畫面即使資料是舊的，看起來也跟新的一模一樣。

### E.9.1 三個缺陷（每一個都單獨足以造成症狀）

| # | 位置 | 缺陷 | 為什麼難察覺 |
|---|---|---|---|
| ① | `lib/cross-market.js` `cacheKeyOf()` | 快取鍵只有 `range\|interval`，TTL 10 分鐘，**沒有日期**。跨交易日後仍在 TTL 內時，隔天開頁拿到前一日定稿的快照。 | 回應是 HTTP 200、`ok:true`、K 線有值。只有「最後一根的日期」能分辨，而畫面上沒印。 |
| ② | `lib/cross-market.js` `ohlcPayload()` | 逐欄挑選時漏掉 `cached` / `cacheAgeMs`。前端 `state.data.cached ? ' · 快取' : ''` 那段**永遠不會成立**。 | 前後端各自看都合理：前端有寫、後端也有算。欄位是在傳輸途中被丟包的。 |
| ③ | `public/index-kline.js` `state.dataByIv` | 只存內容、不存時間，`load(false)` 命中就直接畫，**無到期**。 | 早上開過首頁、中午從別頁回來，畫的還是早上的圖。畫面、console 全乾淨。 |

### E.9.2 修法

| # | 修法 | 關鍵理由 |
|---|---|---|
| ① | 鍵改為 `` `${dayKeyNow()}\|${range}\|${interval}` `` | 換日自然失效，不需要額外的清除排程——清掃排程本身會有 race，而且在長時間閒置的服務上不一定會跑到。 |
| ② | payload 補 `cached` / `cacheAgeMs` / `dataDate` / `dataDay` | 前端要顯示什麼，後端就必須送什麼。**契約要涵蓋顯示需求**，不能假設前端會自己補。 |
| ③ | 新增 `state.dataAtByIv` + `LOCAL_TTL_MS = 2 分鐘`；`show()` 與 `visibilitychange` 在快取過期時背景重抓 | TTL 只是省流量的最佳化，不是正確性保證。真正保證新鮮度的是 ① 的日期鍵與 ② 的可見化。 |

`dataDate` 取「五檔中**最新**的一天」（`latestDataDate()`），不是逐檔各自標：五檔收盤時間不同（VIX／SOX 常比期指早一天），逐檔標會讓副標在切標的時跳動。

### E.9.3 為什麼「看得見」才是治本

前三個修好之後，**下次同樣的問題仍然無法被使用者察覺**——除非畫面說出來。所以副標新增 `freshnessBits()`：

- `資料至 12/04` —— 資料日的絕對座標（`dataDate`）
- `3 分前快取` —— 命中快取時顯示年齡（`cacheAgeMs`），原先只有「快取」兩字且永遠不出現
- 資料日 < 伺服器當日時，標記轉暖色 —— 休市／未更新的可辨識訊號

⚠ 用暖色（`--warn`）而不是紅色：本專案紅色代表**上漲**，拿來當警告會與紅漲綠跌慣例打架。

標題列另加「更新」鈕（`#hkRefresh`），強制繞過兩層快取。原本唯一的重試入口只在「載入失敗」時出現，而這個 bug 的處境正好相反：**看起來成功**。

### E.9.4 一個自己抓出來的 bug

第一版把「更新」鈕的忙碌收尾寫成 `setInterval` 輪詢 `state.loading`，按鈕會多卡最多 100ms 才解鎖。`tests/e2e-kline-freshness.cjs` 的 C 段立刻紅了。

根因是**輪詢在猜「什麼時候做完了」，而這裡其實確切知道**。改成 `load()` 回傳 `Promise`，按鈕掛在 `then` 上精準收尾。順帶決定 `load()` 失敗時**不 rethrow**：錯誤畫面已由 `render` 畫出，rethrow 只會讓其餘五個呼叫點產生 unhandled rejection——那是 console 噪音，不是使用者可見的訊號。

### E.9.5 驗證

| 測試 | 內容 |
|---|---|
| `tests/cross-market.cjs` 第 9b 段 | 5 條：鍵含日期、payload 帶 `cached`/`cacheAgeMs`、帶 `dataDate`、`latestDataDate` 取最大值、日期可比較 |
| `tests/e2e-kline-freshness.cjs`（新增） | 12 條：副標真的印出「資料至 M/D」、`.hk-fresh` 存在、按下更新後 `generatedAt` 變動、按鈕解鎖、第二次請求標示為快取 |
| `tests/e2e-timeframe.cjs` | 29 條全過（切週期／換標的／跨度） |
| `tests/verify-live-cm-tools.cjs` | 155 條全過（含逐像素稽核與切換週期不互相污染） |

`public/sw.js` 升版 `v1.0.57` → **`v1.0.58`**：`index-kline.js` 與 `styles.css` 都在 `SHELL_ASSETS` 內，不升版會讓 Stale-While-Revalidate 先回舊檔（沒有更新鈕、沒有資料日），使用者會得到「修了但沒生效」的結論。

---

## 附錄 E.10　小時層級（v1.0.59）

### E.10.0 一句話

兩張互動 K 線圖（首頁跨市指數圖、個股詳情圖）都新增「小時」按鈕；小時層級**最多 250 根**，資料不足 250 根時原樣完整呈現。這不只是前端加一顆按鈕——真正的風險在**上游會無聲地拿日線回你的小時線請求**，所以後端補了一道「粒度護欄」。

### E.10.1 兩張圖、兩份程式碼，必須同步

本專案有**兩套互不相干**的 K 線實作，改一套不會影響另一套：

| | 首頁跨市指數圖 | 個股詳情圖 |
|---|---|---|
| 前端 | `public/index-kline.js` | `public/app.js` |
| 後端聚合 | `lib/cross-market.js` | `lib/kline.js` |
| 端點 | `/api/confluence/ohlc?range=&interval=` | `/api/kline?symbol=&interval=&range=` |
| 按鈕容器 | `#hkIv [data-iv]` | `.tf-btn[data-tf]` |
| 週期狀態 | `state.dataIv` | `state.tf` |

⚠ **端點的 `interval` 合法值原本是白名單**。`/api/confluence/ohlc` 收 `['1d','1wk']`、`/api/kline` 收 `['1d']`——直接傳 `1h` 會被靜默降級回 `1d`。兩處都必須放寬，否則前端按下去只會看到日線（與附錄 E.9 同一種「看起來成功」的故障）。

### E.10.2 護欄：上游的「無聲降級」

這是本附錄最重要的一段。

實測三家上游對 `1h` 的反應：

| 上游 | 對 `1h` 的反應 | 判別特徵 |
|---|---|---|
| Yahoo | **真小時線** | `adjClose: null`、中位間隔剛好 1.00h |
| 騰訊 | **靜默回傳日線** | HTTP 200、資料完整、但中位間隔 24.00h |
| 東財 | 不支援 | 直接失敗（可正常 failover） |

騰訊那列是地雷：它**不會失敗**，所以 `isFailoverWorthy()` 抓不到、`firstSuccess()` 會把它當成成功回傳。使用者按下「小時」得到一條日線，畫面上沒有任何異常。

**修法**：在 `lib/datasource.js` 新增粒度檢查，`chart()` 與 `chartWithAdj()` 取到資料後一律驗證中位間隔：

```js
const INTERVAL_MS = { '1m':60e3, '5m':300e3, '15m':900e3, '30m':1800e3, '1h':3600e3 };
const GAP_TOLERANCE = 3;   // 容忍午餐休市 / 半日市 / 缺根
```

- 取**中位**間隔而非平均：週末跳空、盤中缺根不會把中位數帶歪。
- 超過 `nominal × 3` 即判失敗，並把錯誤標記 `e.failover = true` + `e.granularity`，讓既有的換來源迴圈接手。
- 只有 `INTERVAL_MS` 表內的粒度才檢查——**日線及以上不檢查**（`1d` 的「一根一天」本來就允許週末長間隔）。

驗證（`DATA_SOURCE=tencent` 硬指定）：過去會拿到 24h 間隔的假小時線，現在被拒並自動換到 Yahoo：

```
tencent 無法提供 1h 粒度（要求 1h，但回傳的中位間隔為 24.00 小時）
→ 自動 failover → src=yahoo bars=438 medGapH=1.00
```

⚠ **`chart()` 被改寫成顯式 provider 迴圈**（原本是 `firstSuccess()` 一行委派）。原因：護欄必須在「每一個 provider 成功之後」就跑一次，而 `firstSuccess` 沒有插入點。這層重寫不影響其他呼叫端——`market-thermometer` / `mcap` / `picks-tracker` / `rates-forecast` / `tracker-notify` / `vcp-store` 全部傳 `'1d'`，直接被護欄跳過。

### E.10.3 為什麼兩張圖的上限都是 250，但日線／週線不動

| 圖 | 常數 | 日／週線 | 小時線 |
|---|---|---|---|
| 首頁 | `HOUR_PLOT_BARS` | `PLOT_BARS = 160`（**不可改**） | `250` |
| 個股 | `HOUR_MAX_BARS` | `DEFAULT_BARS = 250` | `250`（同值但語意獨立） |

首頁的 `160` 是被**測試釘死**的：`cross-market.cjs` 與 `verify-live-cm-tools.cjs` 都斷言 `assets[k].bars === 160`。小時線另立 `HOUR_PLOT_BARS = 250`，用 `analyzeAsset(k, candles, { interval })` 傳入——**指標仍算在完整序列上，再取尾段對齊**（沿用既有 `tailOf` 機制），這樣 250 根不會讓指標尾端失真。

### E.10.4 小時層級要有自己的區間表

不能沿用日線的 3m/6m/1y/2y/5y——Yahoo 的 `1h` 在 `2y` 以上直接回 **HTTP 422**。所以另立：

```js
const HOUR_RANGES = {
  'h5d':  { yahoo: '5d',  label: '5 天',   approxBars: 40  },
  'h1mo': { yahoo: '1mo', label: '1 個月', approxBars: 200 },
  'h3mo': { yahoo: '3mo', label: '3 個月', approxBars: 480 },
};
const HOUR_DEFAULT_RANGE = 'h1mo';   // 最接近 250 根
```

`normalizeRange()` 與 `rangesOf(interval)` 依 `interval` 選表；`getSeries()` 的 `effBars = Math.min(bars, HOUR_MAX_BARS)` 再夾一次——`approxBars` 只是「大概」，實測 `h3mo` 會抓到 438 根，**必須**夾到 250（這是規格約束，不是估算）。

實測根數（AAPL / ES=F / 0700.HK）：`5d → 33/99/32`、`1mo → 144/474/155`、`3mo → 438/1439/442`。

### E.10.5 前端：三個容易踩的坑

1. **`setTimeframe` 的裸三元運算子吃掉 `'hour'`**。原碼 `tf === 'week' ? 'week' : 'day'` 會把所有非週線值壓成 `'day'`。改成 `(tf === 'week' || tf === 'hour') ? tf : 'day'`。
2. **切換區間後按鈕事件消失**。第一版 `renderRangeButtons()` 用 `innerHTML` 重寫整個區間鈕群，連帶摧毀每顆鈕的 `addEventListener`——按 `h5d` 毫無反應，畫面頂著「5 天」的高亮卻仍是 144 根的舊資料。**這是 E2E 測試自己抓出來的**。改成在容器 `#rangeGroup` 上做**事件委派**（`ev.target.closest('.range-btn')`）。同時把斷言從 `h5d.n <= hour.n` 收緊為 `<`，因為該故障模式產生的是「剛好相等」的根數。
3. **小時資料抓不到要能退回日線**。`loadHourly()` 只有 `< 2` 根才算失敗，失敗時呼叫 `fallbackToDay(why)`——**同時**重設按鈕、`state.tf`、`state.kline` 三者，避免出現「按鈕顯示小時、資料卻是日線」的錯位。

座標軸與提示框：`axisTimeLabel()` / `fmtTick()` 在小時層級加上 `HH:MM`，`fullTimeLabel()` / `fmtFullTime()` 在提示框印完整時間。日線維持 `M/D`，操作體驗與其他層級一致（縮放、平移、游標提示全部沿用同一套）。

### E.10.6 驗證

| 測試 | 內容 |
|---|---|
| `tests/granularity-guard.cjs`（新增） | 18 條，**離線決定性**（合成序列）：`1h` + 日線序列（24h 間隔）→ 拒絕；`1h` + 小時線 → 通過；週末跳空經中位數容忍；`1d`/`1wk` 不檢查；<2 根／null／未知粒度一律通過 |
| `tests/e2e-hourly.cjs`（新增） | 64 條，涵蓋兩張圖 A–L 段：核心判準 `medianGapH(ts)`（1h vs 24h）、250 根上限、`h5d.n < hour.n` 嚴格不等式、縮放／平移／viewCount 不變量、提示框含 `\d{1,2}:\d{2}`、日／週線回歸 |
| `tests/e2e-timeframe.cjs` | 週期鈕數量斷言 `2 → 3`（正確的設計性變更） |
| `tests/verify-live-cm-tools.cjs` | 157 條全過；原本拿 `interval=1h`（現已合法）當「非法值」範例的那條，改用真正非法的輸入（路徑穿越 `../evil`、`5m` 不支援、`1h&range=1y` → range 回退 `1mo`） |

實測上限：`/api/kline?interval=1h&range=h3mo` → **250 根**（非 438）；`/api/confluence/ohlc?symbol=ES&interval=1h&range=1mo` → **250 根**，且 `tools.ma.ema8.length === 250`、`channel.upper.length === 250`。
不足 250 根：AAPL `h5d` → 33 根、VIX `1h` → 68 根，皆完整呈現且粒度正確。
日／週線回歸：`assets[k].bars === 160` 不變、`/api/kline` 日線仍 250 根。

`public/sw.js` 升版 `v1.0.58` → **`v1.0.59`**。⚠ 這次改到**三個前端檔**（`app.js`、`index-kline.js`、`styles.css`）且都在 `SHELL_ASSETS` 內，**三者必須鎖步升版**——只升一個會出現「按鈕在、邏輯不在」或反之的半套狀態。

⚠ **`test:all` 的排序有個陷阱**：`scripts/run-e2e-suite.cjs` 只要有任一 e2e 失敗就 exit 1，而 `&&` 鏈會在該處斷掉，**後面所有步驟都不會跑**。本次把 `granularity-guard.cjs` 放在 e2e 跑手**之前**（第 52 步，緊接 `e2e-rec-basis`），就是為了讓這支離線測試無論如何都會被執行。`e2e-hourly.cjs` 則註冊進 `run-e2e-suite.cjs` 的 `DEFAULT_E2E`（緊接 `e2e-timeframe`，兩者同用 5301，該跑手的 `PORTS` 已含它）。

⚠ 附錄 E.9 的 4 個既有 E2E 失敗（`chart-overlays` 的 FVG 帶、`e2e-flow` 硬寫 5177 埠、`e2e-news-ai` 字級 <12.5px、`e2e-tracker` 交易筆數）**與本次改動無關**，全部指向既有的環境／已知問題，未動。它們也是 `npm run test:all` 最終 exit 1 的唯一原因。

---

## 附錄 F　新聞「關鍵字 → 股票 → 概念」關聯層

### F.0 一句話

新聞解讀原本只回答「這批新聞在講哪幾件事」，現在多回答一句「那幾件事對應到哪些股票、這些股票當天是族群行情還是個股行情」。新增 `lib/news-concepts.js`，在匯報第五段之後渲染「相關個股與概念」。

### F.1 三項需求分別落在哪裡

| 需求 | 實作位置 | 產出欄位 |
|---|---|---|
| ① 提取關鍵字並識別對應股票 | `news-concepts.mapKeywordsToStocksFull()` | `report.concepts.keywordStocks[]` + `keywordCoverage` |
| ② 在新聞總結下方顯示股票代碼 | `news-ai.js` 的 `conceptsHtml()`，`.na-kwmap` | 畫面上一列「關鍵字 → 代碼徽章」 |
| ③ 依概念分組，大漲時逐檔分析關聯 | `news-concepts.analyzeConceptMoves()` + `describeStockLink()` | `report.concepts.concepts[]` |

需求②的「新聞總結下方」落在匯報第五段（見 F.4 的段落順序理由）。

⚠ 需求①原本用 `mapKeywordsToStocks()`，只輸出「有對應股票」的關鍵字，導致七個關鍵字只顯示一行（F.11）。現已改為完整覆蓋版：每個關鍵字都列出，沒對應的附上原因。

### F.2 為什麼概念庫要自帶成員，不能從選股母體推導

這是整個功能最關鍵的一個發現，也是最容易做錯的地方。

`lib/pool.js` 的母體是 **S&P 500（500 檔）＋港股核心（147 檔）**。實測：

```js
pool.get('IONQ')   // → null
pool.get('RGTI')   // → null
pool.get('QBTS')   // → null
```

**量子運算公司一檔都不在 S&P 500 裡**——因為指數要求美國註冊且具備獲利條件，而這批公司多數尚未獲利。若把「概念成員」定義成「母體 ∩ 概念」，量子概念會永遠是空的，而使用者舉的例子正好就是量子概念。

所以定案：**概念成員在概念庫裡明列**（每檔含 `symbol / name / role / logic`），母體只當「補充公司名與產業」的查詢來源。母體有就補 `sector`，沒有也不影響關聯成立。

> 這個決定還有一個副作用值得記住：母體是「選股範圍」，概念庫是「產業知識」，兩者是不同的東西。把它們綁在一起，就會出現「換母體導致概念消失」的荒謬情況。

### F.3 概念庫的 7 個概念與 45 檔成員

| 概念 | id | 成員數 | 代表成員 | 成員是否在母體 |
|---|---|---|---|---|
| 量子概念 | `quantum` | 8 | IONQ、RGTI、QBTS、ARQQ、IBM | **多數不在** |
| AI 算力 | `ai-compute` | 10 | NVDA、AMD、AVGO、MU、TSM | 全在 |
| 電力與核能 | `power-nuclear` | 9 | VST、CEG、OKLO、CCJ | 部分在 |
| 減肥藥（GLP-1） | `glp1` | 3 | LLY、NVO、UNH | 全在 |
| 資安 | `cybersecurity` | 5 | CRWD、PANW、ZS、FTNT | 全在 |
| 國防與航太 | `defense` | 5 | LMT、RTX、NOC、GD、AXON | 全在 |
| 電動車與自駕 | `ev-autonomy` | 3 | TSLA、GM、F | 全在 |

每檔成員都帶兩個欄位，這是「關聯分析」的全部素材：

- **`role`** — 它在概念裡扮演什麼角色（純量子硬體／量子＋傳統並行／量子安全軟體）
- **`logic`** — 它為什麼會受這個概念影響，寫成一句可檢驗的話（什麼事件 → 透過什麼機制 → 影響哪塊營收）

`logic` 有最低長度要求（測試斷言 ≥25 字），因為「這檔屬於量子概念」是同義反覆，不是關聯分析。

### F.4 「概念當日大漲」怎麼判定，為什麼用中位數

**判定式**：成員漲幅**中位數** ≥ `3.0%`，且有效報價 ≥ 3 檔、成員總數 ≥ 3 檔。

為什麼不用平均：

```
實測量子概念（2026-12-03）：
  ARQQ +20.03%  ← 單一極值
  QBTS  +6.59%
  RGTI  +4.44%
  QUBT  +4.13%
  IONQ  +3.23%
  IBM   +2.48%
  MSFT  +0.23%
  GOOGL -2.78%
  ─────────────
  中位數 3.68%   平均 4.79%
```

平均被 ARQQ 一檔拉高 1.1 個百分點。若用平均，一個「只有一檔暴漲、其餘不動」的族群也會被判定為發動——那不是族群行情，是個股事件。

中位數也有它的盲點，但那個盲點是**正確的**：如果 8 檔裡 7 檔不動、1 檔 +25%，中位數是 0，系統會說「沒發動」。這是對的，因為那確實不是概念發動。

### F.5 逐檔關聯的五種標籤

需求③要求「分析其中每隻上漲股票與該概念之間的具體關聯與邏輯」。做法是把**靜態角色**與**當日相對位置**結合：

| 標籤 | 條件 | 意義 |
|---|---|---|
| **領漲** | 族群漲幅最高 且 高出中位數 ≥3 個百分點 | 有自身催化劑疊加族群行情 |
| **強於族群** | 高出中位數 ≥3 個百分點，但非最高 | 明顯強於同儕，但非領頭 |
| **跟漲** | 與中位數差距在 ±2 個百分點內 | 純粹是概念行情帶動 |
| **漲勢落後** | 上漲但低於中位數 >2 個百分點 | 彈性低或反應慢 |
| **逆勢下跌** | 族群普漲時它下跌 | 股價由自身因素主導，題材無拉動力 |

外加兩種邊界情形：概念未發動時，上漲者標 **「個股行情」**（不能說跟漲，那只描述族群）；無報價標 **「無報價」**。

**領漲必須唯一。** 初版用「高出中位數 3 個百分點就標領漲」，實測 8 檔裡有 2 檔同時被標領漲（ARQQ +20% 與 QBTS +6.6%），失去鑑別度，讀者會以為好幾檔齊頭並進。

### F.6 逐檔修改清單

| 檔案 | 行數變化 | 改動 |
|---|---|---|
| `lib/news-concepts.js` | **新建 877 行** | 概念庫、比對、漲跌判定、關聯敘述 |
| `server.js` | +204 | require、概念抓取（限流並行）、掛進 `report.concepts`、**重算 `reportText`** |
| `lib/news-viewpoints.js` | +41 | `reportToText` 新增五、六段（供「複製全文」） |
| `public/news-ai.js` | +236 | `conceptsHtml()`、`conceptSectionNo()`、`numeral()`、段落編號動態化 |
| `public/styles.css` | +229 | `.na-*` 一整組（卡片、徽章、標籤、漲跌色） |
| `public/sw.js` | +22 | `v1.0.52` → `v1.0.53` |
| `tests/news-concepts-unit.cjs` | **新建 446 行** | 116 項斷言 |
| `tests/e2e-news-concepts.cjs` | **新建 384 行** | 70 項斷言 |

### F.7 三個必須記住的陷阱

行號省略，請按函式名搜尋。

**① `quote()` 的 `previousClose` 不是昨日收盤**

`lib/yahoo.js` 的 `quote()` 回傳 `previousClose`，取自 `meta.chartPreviousClose`——而那是 **5 日前的收盤**（因為它內部呼叫 `chart(symbol,'5d','1d')`）。

```
IONQ 實測：
  quote().price            = 34.64
  quote().previousClose    = 23.54   ← 11/27 的收盤，不是 12/02
  用 quote 算漲跌           = +47.1%  ← 錯的
  用最後兩根 K 線算          = +3.23%  ← 正確
```

差一個數量級。若直接拿 `quote()` 算，整份概念分析會把「小漲」全部報成「暴漲」，而且**沒有任何錯誤訊息**。所以 `server.js` 自己取 `candles[n-2].c` 與 `candles[n-1].c`。

**② 英文別名一定要詞邊界，中文一定不能有**

初版 `aliasRegex` 完全沒有詞邊界，實測 `'ev'`（電動車）這一條別名命中：

```
"rel**ev**ant"  "how**ev**er"  "**ev**ery"
```

也就是幾乎任何英文句子都會命中電動車概念。測試用 `"nothing relevant here"` 抓到這個錯。

但詞邊界不能套到中文：中文沒有空格分隔，`\b` 在「量子運算」這種連續漢字之間不會成立，加了反而讓中文全部失效。

正解是分開處理：純 ASCII 別名加 `(?:^|[^A-Za-z0-9])` 與 `(?![A-Za-z0-9])`，含中文的別名直接字面比對。

**③ 純文字版本要在 concepts 算完之後重算**

`reportToText(report)` 讀 `report.concepts`，但 `concepts` 是在報價抓完後才算出來的——比 `report` 的建立晚。若只把 `concepts` 掛在回傳物件上而不重算 `text`：

- 畫面有概念段（前端讀 `report.concepts`）
- 「複製全文」沒有（貼的是舊的 `report.text` 快照）

症狀是「螢幕上有、貼出去沒有」，使用者會以為複製按鈕壞了。

### F.8 驗證

| 測試 | 結果 |
|---|---|
| `tests/news-concepts-unit.cjs` | **137 / 0** |
| `tests/e2e-news-concepts.cjs` | **77 / 0** |
| `tests/pattern-core-unit.cjs` | 59 / 0 |
| `tests/e2e-pattern-layer.cjs` | 43 / 0 |
| `tests/e2e-range-analysis.cjs` | 90 / 0 |
| `tests/e2e-range-ai-tool.cjs` | 51 / 0 |
| `tests/range-metrics-unit.cjs` | 79 / 0 |
| `tests/cm-tools.cjs` | 61 / 0 |
| **合計** | **597 / 0** |

（初版為 569 / 0。F.11 的完整覆蓋修正讓前兩支各增加 21 與 7 項。）

**真實資料驗證（IONQ，2026-12-03 的新聞與行情）**：

```
【量子概念】 ★當日發動   前沿科技
  量子概念當日發動：8 檔成員中 7 檔上漲，漲幅中位數 3.68%。
  中位數 3.68% / 平均 4.79% / 漲7跌1 / 領漲 ARQQ
    ARQQ    +20.03%  [領漲]      量子安全軟體
    QBTS     +6.59%  [跟漲]      量子退火（特殊路線）
    RGTI     +4.44%  [跟漲]      純量子硬體
    QUBT     +4.13%  [跟漲]      光子量子（小型）
    IONQ     +3.23%  [跟漲]      純量子硬體
    IBM      +2.48%  [跟漲]      量子＋傳統並行
    MSFT     +0.23%  [漲勢落後]  量子雲端平台
    GOOGL    -2.78%  [逆勢下跌]  量子＋傳統並行

【資安】    軟體服務
  資安偏強但未達發動門檻：漲幅中位數 1.76%，距門檻 3% 還差 1.24 個百分點。
    ZS       +2.73%  [個股行情]  零信任網路
    CRWD     +2.70%  [個股行情]  端點防護
    PANW     +1.76%  [個股行情]  平台整合
```

**像素級驗證**（`getComputedStyle` 取樣）：

```
段號            ["一","二","三","四","五","六"]  ← 無重複
卡片            【量子概念】1140×871 hot=true badge="當日發動"
                【資安】    1140×585 hot=false
左色條          width:3px  rgb(124,58,237)  ← 量子概念的 #7c3aed
                position:absolute  top/left/bottom:0
漲跌色          +20.03% → rgb(217,43,43)  = --up   #d92b2b（紅漲）
標籤底色        領漲 → rgb(253,236,236) = --up-soft
                個股行情 → rgb(245,243,255) 紫底
```

### F.9 已知取捨

| # | 取捨 | 代價 | 為什麼這樣選 |
|---|---|---|---|
| 1 | 概念庫是手工維護的 7 個概念 | 沒收錄的概念不會被分組 | 每個成員的 `role`／`logic` 都要寫得可檢驗，自動生成做不到；寧可少而準 |
| 2 | 報價只抓概念成員，非全市場 | 無法發現「概念外的關聯股」 | 抓全市場 500 檔 × 每檔一次 chart，成本不可接受 |
| 3 | 概念成員不要求落在母體內 | 可能出現母體外的代碼 | 母體是 S&P 500，量子股不在裡面（見 F.2） |
| 4 | 「大漲」門檻固定 3% | 不同概念波動度不同，統一門檻未必公平 | 概念庫只有 7 個，可手動調整；若擴到 50 個再考慮分概念設門檻 |
| 5 | 只抓當日漲跌，不做多日趨勢 | 看不到「概念連續三天走強」 | 需求問的是「當日大漲」，多日趨勢屬另一個功能 |
| 6 | 併行上限 6 | 概念成員多時較慢 | 實測 8 檔約 160ms；全開會觸發 Yahoo 429，且影響同進程其他請求 |

### F.10 三條教訓

1. **「母體」與「知識庫」是兩種東西。** 把概念成員綁定選股母體，會讓最典型的例子（量子股）直接消失。母體管「能不能被篩到」，概念庫管「了不了解這個產業」。

2. **短英文別名是最危險的資料。** `ev`、`ai`、`pe` 這類兩字母詞若無詞邊界，會在任意單字內部命中。中文則相反——加邊界就完全失效。同一份正則規則不能同時服務兩種語言。

3. **測試寫死版本號會讓自己變成噪音。** `e2e-pattern-layer.cjs` 原本斷言 `version === 'v1.0.52'`，一升到 .53 就紅，但型態圖層完全沒事。改成「不低於引入版」才是它真正該驗的事。同理，`state.overlays` 的數量被寫死在三支測試裡也是同一類債——這次又踩了一次。

### F.11 補正：關鍵字「完整覆蓋」

#### F.11.1 怎麼發現的

不是靠測試，是靠**看真實輸出**。拿 IONQ 的實際資料跑端點，第六段只有一行：

```
六、關鍵字對應股票
  · AI 佈局 → NVDA、AMD、AVGO、MU、TSM、ARM、SMCI、VRT、MRVL、ANET
```

但上面「二、關鍵字」明明列了七個：

```
營收、業績指引、獲利、估值、AI 佈局、新品與功能、需求與出貨
```

七個進去、一個出來，**沒有任何錯誤訊息**。測試也全綠——因為測試驗的是「有映射的關鍵字結構正確」，從來沒驗「沒映射的去哪了」。

#### F.11.2 問題的本質

需求一的原文是「自動提取新聞中的關鍵字，並識別**每個**關鍵字所對應的相關股票」。

「識別每個關鍵字」包含兩種結果：
- 這個關鍵字對應 A、B、C 三檔
- 這個關鍵字**不對應任何個股**，因為它是「營收」這種財務泛詞

第二種是**識別結果**，不是失敗。舊實作在 `mapKeywordsToStocks` 裡：

```js
if (!found.length) continue;   /* 沒對應股票 → 直接丟掉 */
```

使用者看到一行，無法分辨是「本來就只有一個有對應」還是「功能壞了、六個沒算出來」。這是**可觀測性問題**，不是正確性問題——但對使用者體驗的傷害一樣大。

#### F.11.3 為什麼新增函式，而不是改舊的

`mapKeywordsToStocks` 的契約是「回傳有對應股票的關鍵字」。對一個叫這個名字的函式，丟掉映射不到的項目是**正確語意**。而且單元測試第 348 行明確斷言：

```js
ok(!byLabel['業績指引'], '「業績指引」這種泛詞被排除');
```

改了會破壞已驗證的 116 項斷言，而且新舊兩種需求會擠在同一個回傳型別裡。

所以新增 `mapKeywordsToStocksFull()`，**舊函式一行不動**：

```js
function mapKeywordsToStocksFull(keywords, articles) {
  const mapped = mapKeywordsToStocks(kws, articles);   /* 複用，不重寫 */
  const byLabel = new Map();
  for (const m of mapped) byLabel.set(m.label, m);

  const items = [];
  for (const k of kws) {
    const hit = byLabel.get(k.label);
    if (hit) { items.push({ ...hit, mapped: true, reason: null }); continue; }
    items.push({
      label, cat, catLabel, weight,
      concepts: [], symbols: [], directCount: 0,
      mapped: false,
      reason: isFin ? '財務面泛詞，不指向特定公司'
                    : '未命中概念庫成員，也未在新聞中被點名為個股',
    });
  }
  /* 保持輸入順序：要對得上「二、關鍵字」的清單，重排會兩邊對不齊 */
  return { items, mappedCount, totalCount, coverage };
}
```

三個設計決定：

| 決定 | 理由 |
|---|---|
| 保持輸入順序 | 舊函式按關聯強度排序是為了「最相關的排前面」；完整覆蓋版要與關鍵字列表**逐項對齊**，重排會讓讀者對不上 |
| `symbols: []` 而非 `undefined` | 前端 `k.symbols \|\| []` 剛好會救到，但其他呼叫端可能直接 `.length` 而炸 |
| `reason` 分兩種措辭 | 財務泛詞是「本來就不指向公司」，非財務泛詞是「我們查了但沒查到」。這兩件事對讀者的意義不同 |

#### F.11.4 順帶修掉的第二個問題

`keywordStocks` 原本算在 `if (probe.symbols.length)` 裡面：

```js
const probe = newsConcepts.collectSymbols(newsItems, { maxConcepts: 4 });
if (probe.symbols.length) {
  ...
  const keywordStocks = newsConcepts.mapKeywordsToStocks(...);   /* ← 在裡面 */
}
```

但關鍵字映射比對的是**關鍵字標籤本身**（是不是某概念別名、是不是某成員公司名），跟「這批新聞命中哪些概念」是兩件獨立的事。

後果：新聞完全沒命中概念庫時，連「新聞直接點名 Rigetti」這種最強的關聯都會被丟掉。已移出條件，並把 `keywordStocks` 用 `...concepts` 展開保留，避免概念層的 catch 把它一起清掉。

#### F.11.5 呈現

前端把關鍵字分兩流：`hitKws`（有對應）正常顯示代碼徽章，`missKws`（無對應）淡化但**仍然列出**，附上原因。標題右側加覆蓋率：

```
關鍵字對應股票                    1／7 個關鍵字可對應到個股
  AI 佈局  → [NVDA] [AMD] [AVGO] …   經「AI 算力」推得
  營收     → 無對應個股（財務面泛詞，不指向特定公司）
  業績指引 → 無對應個股（財務面泛詞，不指向特定公司）
  …
```

純文字版同步：

```
六、關鍵字對應股票
  7 個關鍵字中 1 個可對應到具體個股（14%）。其餘為財務或產業面的通用描述，本身不指向特定公司。
  · 營收 → （無對應個股：財務面泛詞，不指向特定公司）
  · AI 佈局 → NVDA、AMD、AVGO、MU、TSM、ARM、SMCI、VRT、MRVL、ANET（經「AI 算力」概念推得，非新聞點名）
  …
```

#### F.11.6 一個測試設計的教訓

E2E 原本這條斷言紅了：

```js
const k0 = c.keywordStocks[0];
ok(k0.symbols.length > 0, '關鍵字映射有 symbols');
```

它假設「陣列第一筆必有 symbols」。新語意下第一筆是「營收」，`symbols` 是空的。

**這是斷言過時，不是程式錯。** 正確改法是挑出已映射的來驗結構，並且補上對新語意的斷言（`mapped` 旗標、未映射項必有 `reason`、`coverage.total === 陣列長度`）。

判斷「程式錯」還是「測試錯」的依據：**程式的新行為是不是需求要的**。這裡需求明寫「每個關鍵字」，所以程式對、斷言錯。若反過來為了讓測試綠而把無映射項再丟掉，就是把需求妥協給測試。

#### F.11.7 改了什麼

| 檔案 | 變動 |
|---|---|
| `lib/news-concepts.js` | 新增 `mapKeywordsToStocksFull()`（+78 行），匯出多加一項；舊函式未動 |
| `server.js` | `keywordStocks` 改用完整版並移出 `probe.symbols.length` 條件；新增 `keywordCoverage` |
| `lib/news-viewpoints.js` | 第六段改印完整清單 + 覆蓋率 + 來源標註 |
| `public/news-ai.js` | `conceptsHtml` 分 `hitKws`／`missKws` 兩流；標題加覆蓋率 |
| `public/styles.css` | `.na-kwmap-none` 淡化樣式（+6 行） |
| `public/sw.js` | v1.0.53 → **v1.0.54**，註解說明必須升版的理由 |
| `tests/news-concepts-unit.cjs` | 新增 `[7b]` 專節，116 → **137** |
| `tests/e2e-news-concepts.cjs` | 修正過時斷言 + 補覆蓋率驗證，70 → **77**；版本斷言改為「不低於 v1.0.53」 |
