'use strict';

/**
 * Service Worker — 股票量化分析專業介面
 *
 * 快取策略（依資源性質區分，這是本檔案最重要的設計）：
 *
 *  1. App Shell（HTML / CSS / JS / 圖示）→ Precache + Stale-While-Revalidate
 *     目的：離線時介面仍可開啟，不至於白畫面。
 *
 *  2. 行情 API（/api/analyze、/api/search…）→ Network-First，絕不主動 Precache
 *     關鍵理由：這是金融資料。把舊價當現價顯示，比「打不開」更危險。
 *     做法：優先走網路；僅在網路失敗時才回退快取，
 *     並在回應加上 X-From-Cache 標頭與 X-Cache-Age 秒數，
 *     讓前端能明確標示「這是 N 分鐘前的資料」。
 *
 *  3. 導覽請求（含 ?symbol= 查詢）→ Network-First，離線回退到快取的 index.html
 */

// 版本號一變，下列三個快取名也跟著變，activate 時舊快取會被清掉。
// v1.0.1：styles.css 加入 :where([hidden]){display:none}，
//         修復離線橫條等 10 個元素 hidden 失效而常駐顯示的問題。
// v1.0.2：新增進階技術分析四模組（VRVP / AVWAP / FVG / GEX），
//         index.html、app.js、styles.css 三者皆變動，必須升版
//         否則舊用戶的 Stale-While-Revalidate 會先回舊檔案。
// v1.0.3：把 VRVP 的 POC/VAH/VAL 與 FVG 區間帶疊加到互動 K 線圖，
//         同樣動到 index.html / app.js / styles.css，需再升版。
// v1.0.4：圖表呈現規格書 v1.1 落地——L0 現價基準線、L1/L1-T/L2/L3
//         四層視覺層級與 5 條配額、Y 軸視口裁切＋邊緣箭頭、三模式切換、
//         行動端固定資訊列。index.html / app.js / styles.css 全改，必須升版。
// v1.0.5：新增 RRG 版塊輪動頁（index.html / common.js / styles.css /
//         新增 rrg-client.js 四者皆變動），必須升版否則舊用戶拿到舊殼。
// v1.0.6：RRG 新增版塊權重股面板（index.html / styles.css / rrg-client.js
//         皆變動，且新增 /api/rrg/holdings 端點），必須再升版。
// v1.0.7：RRG 新增版塊熱力圖 Treemap（新增 rrg-treemap.js，
//         index.html / styles.css / rrg-client.js 皆有變動，
//         並新增 /api/rrg/treemap 端點），必須再升版。
// v1.0.10：新增「新聞與 AI 分析」（個股頁）與「版塊輪動 × 宏觀經濟」
//          （RRG 頁）兩個區塊，新增 news-ai.js，且 index.html /
//          styles.css / app.js / rrg-client.js 皆有變動，
//          並新增 /api/stock-news-ai 與 /api/sector-macro-ai 兩支端點。
// v1.0.11：專案更名為「股票量化分析專業介面」（index.html / manifest
//          / sw.js 標題皆有變動），且「個股財報」由宏觀模塊移至個股模塊
//          （index.html / styles.css / common.js / macro.js / app.js 皆改，
//          新增 stock-fin.js），必須升版否則舊殼會蓋掉新頁。
// v1.0.12：個股新聞分析新增「關鍵字與主題」「由關鍵字衍生的觀點（含新聞依據）」
//          「結構化匯報」三塊（index.html / styles.css / news-ai.js 皆改），
//          且 /api/stock-news-ai 回應多了 keywords / viewpoints / report 三個欄位。
//          不升版的話，舊 Service Worker 會繼續供給沒有這三塊的舊 news-ai.js。
// v1.0.13：新增 macro-charts.js（走勢圖與利率期貨模組）並改動 index.html /
//          macro.js / styles.css。不升版的話舊 shell 會繼續供應沒有
//          <script src="/macro-charts.js"> 的 index.html，
//          結果就是區塊永遠停在「載入中…」——而且 console 不會有錯誤。
// v1.0.18：新增觀察清單頁（watchlist.js / #/watch 路由 / 新導覽項），
//          且推介表格多一欄「操作」。不升版的話舊 shell 會供應
//          沒有 watchlist.js 的 index.html，於是「觀察清單」導覽點了
//          只會看到空白區塊——所有腳本都載入了，就是少了那一支。
// v1.0.19：推介頁的「加入觀察」按鈕改為會隨觀察清單變動而同步
//          （監聽 watchlist:changed）。這修的是「在觀察清單移出後，
//          回推介頁按鈕仍寫著已加入」——只改 tracker.js / watchlist.js，
//          但舊 shell 會供應舊的兩支，於是看起來像修好了其實沒有。
// v1.0.20：新增版塊輪動流程（index.html / screen.js / styles.css）——
//          篩選頁多了「版塊輪動前置」勾選、優勢版塊表、漏斗與兩欄結果欄位。
//          不升版的話舊 shell 會供應沒有這些元素的 index.html 與舊 screen.js，
//          勾了「版塊輪動前置」也毫無反應，畫面看起來像功能沒做完。
//          同時本次修掉手機版 .tr-op 字級 12px（低於 12.5px 可讀性下限）。
// v1.0.21：三件事一起進來，前兩件必須同時升版否則會出現「半套」：
//          1. 熱力圖改以 GICS 子領域為可視單位（rrg-treemap.js / styles.css）
//             —— 多出層級切換列、子領域展開表格、標題帶點擊。
//          2. 推介表格的止賺／止蝕新增「距現價」幅度（tracker.js / styles.css）
//             —— 新的 .tr-dist 樣式若沒跟上，數字會擠在價格後面變成一團。
//          3. 選股不再排除中概股（screen.js 文案 / index.html）。
//          **這一版絕對不能不升**：舊 shell 供應的 rrg-treemap.js 不認得
//          response 裡的 view.units，會直接把整張圖畫成 11 個版塊格子 ——
//          使用者會說「熱力圖沒有變化」，而伺服器其實早就回傳子領域了。
//          這正是先前「線上沒有變化」那類問題的同一個成因。
// v1.0.22：選股結果表格的欄位對齊與數值格式（screen.js / styles.css）
//          · 修正表頭與內容錯開一欄（所屬版塊欄只切表頭、沒切內容）
//          · 數值改為固定小數位 + 單位獨立成右緣，數字成一直線
//          **必須升版**：舊 shell 供應的 screen.js 仍是錯位那一版。
//          使用者不會看到錯誤訊息，只會覺得「數字對不上標題」——
//          那是最難回報、也最容易被當成「原本就這樣」的一種問題。
// v1.0.23：選股表格的字級下限（styles.css）
//          · 表頭、公司名、單位、判定標籤、版塊標籤、排序箭頭
//            一律拉到 12.5px；移除死代碼 .st-cur
//          為什麼必須升版：這條 12.5px 下限原本只覆蓋 #viewTracker，
//          選股表格不在 .tab-panel 裡、也不是 tracker，兩邊都沒掃到，
//          所以 11–11.5px 一路留著沒被發現。舊 CSS 仍會供應小字。
// v1.0.24：ATR 退化與買區坍塌的防護（gate.js / screen.js / styles.css / server.js）
//          · Gate 新增 G8b（ATR 下限 0.3%）與 G8c（買區結構退化）
//          · 前端退化值顯示「異常」而非天文數字；退化列不再標成「已進買區」
//          · /api/picks 新增 staleness，前端顯示「此為 N 天前的快照」
//          必須升版：舊 shell 供應的 screen.js 會把 -21554244.18 原樣印出來。
//          styles.css 也改了（.num-degenerate / .num-degenerate-wrap）。
// v1.0.25：多智能體研究（新增 research.js / screen.js / styles.css / index.html）
//          · 選股結果列新增「研究」次要按鈕，開啟單檔研究覆蓋層
//          · public/research.js 為全新檔案，SHELL_ASSETS 已收錄
//          必須升版：舊 shell 供應的 index.html 沒有 <script src="/research.js">，
//          也沒有 .row-btn-2 樣式；使用者會看到一顆沒有樣式、點了沒反應的按鈕
//          （screen.js 有防護會提示重新整理，但正確做法是不讓舊殼被供應）。
// v1.0.26：VCP 跳空突破候選池（新增 vcp.js / index.html / styles.css / common.js）
//          · 新增獨立導航頁「VCP 突破」，public/vcp.js 為全新檔案
//          · 必須升版：舊 shell 供應的 index.html 沒有 <script src="/vcp.js">，
//            也沒有 #viewVcp 容器與 .vcp-* 樣式——使用者點導航會看到空白頁。
// v1.0.27：「研究」按鈕接入 K 線分析與推介追蹤兩個模塊
//          · 詳情頁返回列新增 #detailResearch（app.js / index.html / styles.css）
//          · 推介表格操作欄新增 [data-act="research"]（tracker.js / styles.css）
//          沒有新增檔案，research.js 自 v1.0.25 起已在 SHELL_ASSETS 內。
//          但**仍必須升版**：這兩個模塊的按鈕都寫在各自的舊 JS 裡
//          （app.js 的 syncDetailResearchBtn、tracker.js 的 ops）。
//          舊 shell 會供應沒有這兩顆按鈕的 app.js / tracker.js——
//          使用者點進去只會覺得「這頁還沒有這個功能」，
//          而且沒有任何錯誤訊息可以回報。
// v1.0.28：K 線圖新增「趨勢」圖層（EMA12／EMA26／MA50 + 多空轉折標記）
//          · 改 app.js（drawChart、新的指標副本、computeTrend、drawTrendMarkers）
//          · 改 index.html（.tab-group 新增 data-overlay="trend"）
//          沒有新增檔案。但**必須升版**：舊 shell 供應的 app.js 沒有這一層，
//          使用者會看到圖例沒有 EMA、切換鈕少一顆，而且沒有任何錯誤訊息。
// v1.0.29：趨勢信號回測統計上線（新增 lib/trend-core.js / server.js）
//          · 前端改為載入 /lib/trend-core.js（指標與信號的唯一定義），
//            app.js 不再自己算一遍——回測報告描述的就是畫出來的那些箭頭
//          · 新增 /api/trend-backtest 與圖表下方的「歷史準確率」區塊
//          必須升版：shell 清單多了一支必要資產（trend-core.js）。
//          舊 shell 沒有預快取它，離線時 trend-core 取不到，
//          app.js 的 computeTrend 會拿不到 TrendCore 而整層趨勢圖消失。
// v1.0.31：K 線信號與多智能體研究整合（新增 lib/signal-bundle.js）
//          · 新增 signal-bundle：把趨勢／見頂／綜合評分合成
//            「方向 + 風險 + 衝突清單」，前端與研究員共用同一份判定
//          · K 線頁新增「最近一次研究結論」摘要區塊（#researchDigest）
//          · 研究覆蓋層新增「K 線信號判讀」區塊（renderSignals）
//          必須升版：shell 清單多了一支必要資產（signal-bundle.js），
//          且 app.js／research.js／styles.css／index.html 全都改了。
//          舊 shell 會供應沒有摘要區塊的 app.js 與沒有信號區塊的 research.js，
//          使用者按完研究只會覺得「怎麼沒有反應」——而且沒有任何錯誤訊息。
// v1.0.32：見底（底部反轉）信號上線（新增 lib/trough-core.js）
//          · 新增 trough-core：peak-core 的鏡像，四種型態的階段性低點
//            （超賣恐慌／失敗破底／趨勢收復／結構修復）
//          · index.html 新增 <script src="/lib/trough-core.js">、見底圖層按鈕
//            與 #troughStats 統計區塊；app.js 新增 drawTroughMarkers、
//            computeTroughs、renderTroughStats、hoverTroughLines
//          · signal-bundle 納入見底觀察項，新增 peak-vs-trough /
//            peak-stale-vs-trough / trough-multi 三種衝突型態
//          必須升版：shell 清單多了一支必要資產（trough-core.js）。
//          舊 shell 沒有預快取它，離線時 trough-core 取不到；線上則會出現
//          「見底按鈕在、但點了什麼都不畫」——那比沒有按鈕更難解釋。
// v1.0.33：多智能體匯總上線（research.js / styles.css）
//          · lib/agents/consensus.js 新增 answer 對照：把主 agent 的彙整
//            結論也讀一次立場，與證據面比對（agree / diverge / independent）
//          · research.js 新增 renderConsensus：傾向、三分法計數（證據面／
//            對抗面／未完成）、逆著角色講、證據面分歧、結論對照、規則層對照
//          · research.js 的 renderRuns 改為可展開卡片：角色徽章、立場徽章、
//            摘要、完整報告 <details>
//          必須升版：research.js 與 styles.css 都改了，但**沒有新增檔案**
//          （consensus.js 不進瀏覽器——角色定義改由後端隨回應送出，
//          避免在 ES5 前端塞入一支 ES6 模組只為了三個字串）。
//          舊 shell 會供應沒有匯總區塊的 research.js：使用者按完研究，
//          看到的仍是「一排研究員名字 + 一句 LLM 結論」，
//          也就是這個版本要修掉的那個問題本身。
//   v1.0.36  週期切換（日線／週線）。
//          app.js 新增 setTimeframe 與 drawChart 的序列三層優先序，
//          index.html 新增 .tf-btn 按鈕組，styles.css 新增 .tf-btn 樣式。
//          三者必須**同時**到位：只拿到新 app.js（沒有按鈕）等於功能不存在，
//          只拿到新 index.html（沒有 setTimeframe）則是按鈕點了沒反應。
//          快取卻照舊供應舊組合，使用者會看到一組死按鈕。
//   v1.0.37  見底品質篩選（2026-12）。
//          · screen.js 新增 troughCell / troughBadge 等 7 支渲染函式，
//            以及 fTrough / fTroughMin 兩個表單開關的讀取與回填
//          · index.html 的選股表格新增「見底」欄（可排序），
//            篩選表單新增「只看見底結構」開關
//          · styles.css 新增 .troughbadge / .troughtag / .sf-trough-* 樣式
//          三者必須同時到位。舊組合的失效方式分兩種，都很難解釋：
//            · 新 screen.js + 舊 index.html → 沒有 #fTrough，
//              $('fTrough') 回 null，開關永遠讀成 false；
//              而 troughCell 會照樣渲染，使用者看到欄位卻無法開啟篩選。
//            · 新 index.html + 舊 screen.js → 表頭多一欄、列少一欄，
//              整張表從「見底」之後開始錯位。
//          所以必須整組換掉，不能只升其中一支。
//   v1.0.38  每日擇要（2026-12）。
//          · 新增 lib/digest.js + public/digest.js（#daily-digest 區塊）
//          · server.js 的 /api/picks 增加的 digest 欄位
//          必須升版：shell 清單多了一支必要資產（digest.js）。
//   v1.0.39  行動建議統合引擎（2026-12）。
//          · 新增 lib/action-synthesis.js（Node 專用，**不進瀏覽器**）
//          · server.js 的 /api/analyze 增加 actionPlan 欄位
//          · screener.js 的 flatten 增加 zoneRiskReward，
//            並新增 attachAction() 產生 actionCode / actionLabel 等
//          · index.html 新增 #actionSummaryCard（置頂決策卡），
//            選股表新增「行動建議」欄
//          · app.js 新增 renderActionSummary()，screen.js 新增 actionCell()
//          · styles.css 新增 .action-card / .aa-* 樣式
//
//          必須升版，而且理由比前幾版更硬：這一版是
//          **index.html + app.js + screen.js + styles.css 四支同時改**。
//          舊組合的失效方式都不會報錯：
//            · 新 index.html + 舊 app.js：卡片區塊存在但永遠 hidden
//              （沒有 renderActionSummary 去打開它）。使用者看不到任何東西，
//              也不知道少了什麼。
//            · 新 app.js + 舊 index.html：$('actionSummaryCard') 不存在，
//              renderActionSummary 第一行就 return——
//              **功能整個消失，零錯誤訊息**。
//            · 新 screen.js + 舊 index.html：表頭沒有「行動建議」欄，
//              但列多了一格 <td>，整張表從該欄之後全部錯位。
//              錯位比缺欄更難辨識：數字還在，只是對到錯的標題。
//
//          ⚠ lib/action-synthesis.js **刻意不進 SHELL_ASSETS**。
//          它需要 gate.positionSize() 才能算股數，而 gate.js 不在
//          /lib/ 靜態白名單（含評分權重）。把它送進瀏覽器只會得到
//          一個半殘的模組（sizing.applicable 永遠 false），
//          卻讓人以為「前端也會算行動建議」。所有合成都在伺服器完成。
//
//          ⚠ lib/index-confluence.js 同樣**刻意不進 SHELL_ASSETS**。
//          它 require('./datasource')，那會 fetch 上游行情。
//          送到瀏覽器只會得到一個「看似能算、實際打不到資料」的模組，
//          而使用者會看到五格全部空白且沒有錯誤訊息。
//          指數共振一律走 /api/index-confluence（伺服器算完再送）。
// v1.0.41：跨市場共振頁（ES / NQ / YM / SOX + VIX，四工具 × 10 分制）
//          · 新增導航頁「跨市場共振」#/confluence
//          · 新增 public/confluence.js（全新檔案，SHELL_ASSETS 已收錄）
//          · 新增 /api/confluence 與 /api/confluence/chart.png 兩端點
//          · 改 index.html（#viewConfluence 容器 + nav 項 + script）
//          · 改 common.js（ROUTES / parseHash / showView / handlers）
//          · 改 styles.css（.cm-* 一整套）
//          必須升版：舊 shell 供應的 index.html 沒有 #viewConfluence，
//          也沒有 <script src="/confluence.js"> 與 .cm-* 樣式 ——
//          使用者點導航會看到完全空白的一頁，而且 console 不會報錯
//          （confluence.js 的 onConfluence 找不到容器就靜默 return）。
//          ⚠ lib/cross-market.js **刻意不進 SHELL_ASSETS**：
//          它 require('./datasource')，那會 fetch 上游行情。
//          圖與數據一律走 /api/confluence*（伺服器算完再送）。
// v1.0.42：四工具全面套用到線上互動圖表 + 股指互動 K 線
//          · 新增 lib/cm-tools.js（五均線／八階 Fib／平行通道／缺口內包）
//            的**唯一**實作，並加入 LIB_STATIC_ALLOW 白名單
//          · lib/cross-market.js 改為委派 cm-tools（移除自身的重複實作）
//          · 新增 /api/confluence/ohlc（互動圖用的 OHLC + 四工具價位）
//          · 新增 public/confluence-chart.js（#/confluence 頁的互動 K 線）
//          · 個股 K 線頁新增四個圖層：cmma／fib／chan／gaps，並加
//            「四工具」模式按鈕（MODES.tools）
//          · 改 index.html（四個 tab + 四工具模式鈕 + 兩支 script）
//          · 改 app.js（四個圖層的繪製、圖例、hover、快取）
//          · 改 styles.css（.cmx-* 一整套）
//          必須升版：舊 shell 的 index.html 沒有四個 data-overlay 按鈕，
//          也沒有 <script src="/lib/cm-tools.js"> —— 使用者會看到
//          「四工具」模式按鈕存在但按下去毫無反應，且 console 乾淨
//          （overlays 的 key 存在，只是沒有繪製分支會讀它）。
//          ⚠ lib/cm-tools.js **必須**進 SHELL_ASSETS（它要給瀏覽器），
//          但 lib/cross-market.js 仍然**不可**進（它會 fetch 上游行情）。
// v1.0.43：互動圖補上觸控滑動（touchmove）
//          · public/confluence-chart.js 原本只監聽 touchstart ——
//            手機上點一下能看單一根，但「按住沿著 K 線滑」不會更新，
//            提示框釘在最初那一根不動，而且 console 完全乾淨。
//            這是實機才會發現的缺陷（桌機測試全程用 mousemove）。
//          · 新增 touchmove（單指才生效，兩指縮放不誤觸）與 touchend
//            （手指離開自動收掉提示框，避免擋住圖）
//          必須升版：v1.0.42 的 shell 快取裡是舊的 confluence-chart.js，
//          不升版的話已裝 v1.0.42 的使用者拿不到這個修正。
//          （stale-while-revalidate 會在背景更新，但要等「下一次」開頁
//           才生效；升版是立即生效。）
// v1.0.44：通道演算法改版（轉折點包絡線＋結構分段）
//          · lib/cm-tools.js 的 buildChannel 整段重寫：
//              pivot 偵測（左右各 3 根）→ 分段 → 錨定上下軌。
//            startIdx 之前三軌皆為 null（不懸空），
//            新增 kind / segment / enclosed / breachUp / breachDown 欄位。
//          · public/app.js 與 public/confluence-chart.js 的 drawChannel
//            重寫：只從 startIdx 起畫、加上虛線中軸與起點標籤。
//          · public/confluence-chart.js 修正預設視窗停在「最舊 120 根」
//            （160 根資料下畫面停在 4/16~10/6，最新是 12/3）。
//          必須升版：不升版已裝 v1.0.43 的使用者會繼續拿到舊的
//          cm-tools.js 與舊繪圖程式 —— 舊版畫的是「下軌 = 上軌平移」
//          的假支撐線，正是本次要修掉的東西。
// v1.0.45：取消「跨市場共振」頁，改為首頁的指數互動 K 線圖
//          ── 為什麼整個功能要下線 ────────────────────────────────
//          共振頁原本是「五格 10 分制評分卡 + 雙軌解讀 + 三層證據
//          裁決 + 四工具五子圖 PNG + 單檔互動 K 線」。實際使用後
//          只有最後那一項真的被反覆打開 —— 前面的評分與裁決是
//          「看完一次就記住的結論」，不是每天要來回操作的工具；
//          而 K 線是每天都要看的。把一個每天要用的圖表鎖在一個
//          「為了看它得先點導航、等四檔分數算完」的頁面裡，
//          是把它放在了錯的位置。
//          ── 這一版做了什麼 ──────────────────────────────────────
//          · 新增 public/index-kline.js：指數互動 K 線圖掛到首頁
//            #homeKline，支援 ES/NQ/YM/SOX + VIX 五檔切換、
//            滾輪縮放、拖曳平移、游標懸停看單根 OHLC、
//            觸控滑動（單指）。
//          · 工具列合併為**單一「圖表設定」面板**（齒輪）：
//            週期（日線／週線）、類型（K 線／折線）、
//            圖層（五均線／Fib／通道／缺口內包／量能）、
//            範圍（60／120／全部）。舊版是五顆圖層鈕 + 三顆範圍鈕
//            平鋪兩列，搬到首頁會變成整頁最吵的一塊。
//          · 新增週線（interval=1wk）與折線模式 —— 兩者都是原本
//            沒有的。週線要重新取數，折線只是繪製差異。
//          · 刪除 public/confluence.js 與 public/confluence-chart.js。
//          · 刪除 /api/confluence 與 /api/confluence/chart.png 端點，
//            連同 lib/cross-market.js 的 renderDashboard / describe /
//            buildSummary / buildVerdict（合計約 800 行）。
//            /api/confluence/ohlc 保留，它是新圖表的唯一資料來源。
//          · lib/cross-market.js 的 ohlcPayload 補上成交量（第 6 欄）。
//            原本只回 [t,o,h,l,c] 五個數字，而前端的「量能」圖層
//            讀的是 r[6] —— 那個索引永遠是 undefined，於是那顆按鈕
//            按下去毫無反應、不報錯。這個 bug 在舊版一直存在。
//          · lib/cross-market.js 的快取改為按 range|interval 分開存。
//            原本只有一個 cache 變數，加上週線切換後就變成真 bug：
//            先看日線再切週線會拿到日線的快取，週線按鈕看起來沒反應。
//          ⚠ 為什麼必須升版 ──────────────────────────────────────
//          舊 shell 的 index.html 含 <script src="/confluence.js"> 與
//          <script src="/confluence-chart.js">，而這兩個檔案已被刪除。
//          不升版的話，已裝 v1.0.44 的使用者每次開頁都會對
//          這兩個 URL 發出請求並拿到 404 —— 而 SW 的預快取失敗會讓
//          install 階段整個 reject，結果是**新的 Service Worker
//          永遠裝不起來**，使用者停在舊版直到手動清除。
//          同時舊 index.html 沒有 #homeKline，新圖表無處可掛。
//          ⚠ lib/cross-market.js 仍然**不可**進 SHELL_ASSETS：
//          它 require('./datasource')，那會 fetch 上游行情。
// v1.0.46：今日擇要摘要化（digest.js / styles.css）
//          ── 為什麼要動這一塊 ──────────────────────────────────
//          v1.0.45 把指數 K 線圖放進首頁，位置緊接在 #daily-digest
//          之後。但擇要本身高達 1120px（共振五格 220 + 燈號 137 +
//          漏斗 131 + 精選 296 + 重點 194），圖被推到 y≈1216 ——
//          桌面 1440×1000 的視口下，打開首頁**完全看不到那張圖**。
//          「開站第一眼看到大盤」這個目的等於沒有達成，而畫面上
//          不會有任何錯誤：圖是好的，只是不在視線內。
//          ── 這一版做了什麼 ──────────────────────────────────
//          · digest.js 新增 renderDigestSummary / sumMetric /
//            bindDetailToggle：把燈號 + 三個關鍵數字 + 操作建議
//            壓成一行（約 56px），其餘明細收進 #dgDetail。
//          · #dgDetail 用 hidden 屬性開關（不靠 class 切 display），
//            讓 el.hidden 與 computed display 永遠一致 ——
//            tests/hidden-visibility.mjs 驗的正是這件事。
//          · 折疊鈕帶 aria-expanded / aria-controls，螢幕閱讀器
//            才知道現在是開還是關。
//          ⚠ .cf-wrap 仍必須是 #daily-digest 的**第一個**子節點。
//          tests/verify-live-confluence.mjs 有斷言釘住它，且
//          paintConfluence() 的「置頂」語意也依賴這點。所以折疊的
//          是摘要行之後的內容，共振五格的位置不動。
//          ⚠ 折疊狀態刻意**不**跨重繪保存：按 ↻ 重新載入後回到
//          收起狀態。若保留展開，畫面會停在長版面，使用者還得手動
//          收起來才能再看到下方的指數圖。
// v1.0.47：手機端收緊四大共振五格（styles.css / digest.js）
//          ── 為什麼還要再動一次 ──────────────────────────────
//          v1.0.46 把擇要摘要化後，桌面 1440/1280 與平板 834 都能
//          在首屏看到指數圖了，但**手機 390px 還是不行**：
//          五格排成 3 列（2+2+1）佔 424px，佔整塊擇要的 62%，
//          圖仍在 y≈1005（螢幕只有 844px）。
//          ── 這一版做了什麼 ──────────────────────────────────
//          · ≤560px 時五格隱藏現價／徽章／缺口／等級文字，
//            只留「名稱 + 分數」——這五格的存在目的就是比較
//            「哪個市場有力氣」，那兩個欄位就足以完成比較。
//          · 卡片本身改 flex 橫排，名稱與分數同一行（62px → 30px）。
//          · 摘要行的操作建議在手機上截成單行 ellipsis，
//            完整文字掛 title，也仍在折疊區的燈號卡裡。
//          結果：手機擇要 681px → 412px，圖起點 1005 → 736，
//          首屏可見 108px 的圖。桌面與平板完全不受影響
//          （所有規則都在 @media (max-width:560px) 內）。
//          ⚠ 隱藏的是子元素，.cf-card 自身仍有高度，
//          所以 verify-live-confluence 在 360/320px 的
//          「五格全部渲染／有可見高度／不溢出」三項仍成立。
// v1.0.48：設計語言收斂（styles.css / index-kline.js）
//          ── 為什麼要做 ──────────────────────────────────────
//          對照 MSN Money 後發現，本站在「好看」上不是問題，
//          問題是**每一塊都想當主角**：圓角 15 種、字級 23 種，
//          區塊標題 13px/700 與內文 12.5px/400 只差 0.5px。
//          ── 這一版做了什麼 ──────────────────────────────────
//          · 圓角從 15 種收斂到 3 檔（--r-sm 6 / --r 10 / --r-lg 16）。
//            pill 的 999px 與圓形的 50% 不計入階梯，那是形狀不是尺度。
//            --radius / --radius-sm 保留為別名，364 處引用一次生效。
//          · 標題字級提升：.cf-title / .dg-sec-title 13px → 15px，
//            .hk-px 15px → 17px（首頁指數現價，與 .hk-title 同級）。
//            內文維持 12.5px 不動 —— 5 支測試用 regex 直接解析
//            styles.css 的字面 px 值，改成 var() 會讓它們抓不到值。
//          · 數字等寬右對齊：.hk-px / .hk-chg / .dg-metric b /
//            .cf-score-num / .dg-stage b / .cf-gap 補上 tabular-nums。
//          · **修復真實 bug**：index-kline.js 的 subLine() 回傳 HTML
//            片段，呼叫端卻用 sub.textContent 寫入，於是首頁指數圖的
//            副標把標籤原樣印出來（畫面上是一串 <span class="hk-px">）。
//            改為 innerHTML，並為所有動態字串加 esc() 轉義。
//          ⚠ 這版動到 index-kline.js，必須升版：舊 shell 供應的
//          那一支仍會把副標印成 HTML 原始碼。
//          擇要幾何在四個尺寸都複核過（desktop 373 / laptop 373 /
//          tablet 533 / mobile 390-413），圖仍全在首屏。
// v1.0.49：新增「區間走勢分析」（lib/range-analysis.js / lib/range-ai.js /
//          public/range-analysis.js / index.html / styles.css / server.js）
//          ── 這是什麼 ────────────────────────────────────────
//          使用者框一段日期，系統取該區間的 K 線，給出：
//          趨勢方向、關鍵支撐壓力、量能變化、型態與異常波動。
//          ── 為什麼分兩層而不是直接問 AI ──────────────────────
//          把 K 線丟給 LLM 說「分析這段」，它生出的高低點無法核對，
//          而且沒有任何機制會發現它算錯。所以：
//            range-analysis 先把數字算成可驗證的結論（確定性）
//            range-ai 只把結論換句話說（可失敗、可回退規則版）
//          模型亂講的數字會被 llm.auditNumbers 攔下並退回規則版。
//          ── 資料不足時的行為 ────────────────────────────────
//          不留白、不含糊：明確列出「區間內沒有交易日」「只有 2 根
//          少於 3 根」等原因，並說明為何不給結論。
//          ── 為什麼必須升版 ──────────────────────────────────
//          shell 多了 public/range-analysis.js（SHELL_ASSETS 已收錄），
//          且 index.html 新增 #rangeCard 區塊。舊 shell 供應的
//          index.html 沒有這張卡，使用者看不到新功能，
//          卻也沒有任何錯誤訊息可回報。
// v1.0.50：區間分析改為「框選」互動（public/range-analysis.js 重寫，
//          新增 lib/range-metrics.js；app.js / index.html / styles.css）
//          ── 為什麼改 ────────────────────────────────────────
//          舊版要使用者把「眼睛看到的那段形狀」翻譯成兩個日期。
//          圖上看到的區間與輸入的日期之間永遠有落差（假日、視窗
//          邊界、他其實只想框那 30 根）。改成在圖上直接拖曳框選，
//          「視覺範圍」就是「分析範圍」，中間沒有換算。
//          ── 手勢重新分配 ────────────────────────────────────
//          框選吃掉「拖曳」，所以：桌面拖曳＝框選、Alt＋拖曳＝平移；
//          手機單指＝框選、雙指仍縮放。滾輪縮放不變。
//          圖表下方的操作說明同步改寫——不改的話它在教使用者做錯事。
//          ── 13 顆圖層收進 <details> ─────────────────────────
//          那一列空間要讓給框選（拖曳起點壓在按鈕上會誤觸圖層切換）。
//          一顆都沒刪，只是預設收起；標題上的「N 項開啟」改由
//          updateLayersCount() 動態更新（靜態寫死會在切模式後說謊）。
//          ── AI 輸出固定三區塊 ───────────────────────────────
//          重點摘要 / 異常或趨勢說明 / 可行建議。第三段只能寫
//          「值得觀察的重點」與「需要留意的風險」，不可寫成買賣指令。
//          資料不足時三塊都出現但理由各不同（不是同一句話貼三次）。
//          ── ⚠ 這版修掉一個嚴重的座標 bug ────────────────────
//          初版前端畫 250 根卻固定向伺服器要 range=2y 的 501 根，
//          「框第 61–100 根」被解讀成一年前的同位置。面板有數字、
//          趨勢有方向，但分析的區間完全不是使用者框的那段，
//          且沒有任何視覺線索。改為送日期（交易日一對一）後修正。
//          ── 為什麼必須升版 ──────────────────────────────────
//          shell 換了 index.html（#raPanel 浮動面板）、styles.css
//          （整段 .ra-* 重寫）、app.js（手勢讓位），並新增
//          /lib/range-metrics.js 到預快取。舊 shell 供應的
//          range-analysis.js 會抓不到已移除的 #raFrom / #raTo，
//          整個模組靜默失效。 
// v1.0.51：AI 分析改為「互動圖層中的一個工具」
//          ── 為什麼要改 ──────────────────────────────────────
//          原本框選不屬於任何圖層：任何時候拖曳都成立，
//          也不因為關掉什麼而改變行為。但使用者真正在做的事是
//          「用我現在開的這幾個圖層去看某一段」——圖層是眼睛，
//          框選是範圍，兩者本來就該綁在一起。
//          ── 這一版做了什麼 ──────────────────────────────────
//          · index.html 的 .tab-group 末端新增 #raToolBtn（AI 分析）。
//            ⚠ 它**刻意不帶 data-overlay**：app.js 有一個
//            document.querySelectorAll('.tab') 迴圈會 toggle
//            state.overlays[dataset.overlay]，沒帶屬性的話那個 key
//            是 undefined，仍會寫入 state.overlays[undefined]=true，
//            於是 updateLayersCount() 多數一項、圖例多一格，零錯誤訊息。
//            所以 app.js 那個迴圈加了 hasOwnProperty 守衛，兩道防線。
//          · range-analysis.js 的 beginDrag 最前面檢查 state.toolOn，
//            未開啟時不建立選取，只提示一次（避免連續點擊洗版）。
//          · runAi() 改為 POST，body 帶 { layers, drawn }——
//            十個圖層的排列結果輕鬆超過 2 KB，查詢字串會被代理截斷。
//            GET 路徑完全保留，既有呼叫端一行都不必改。
//          · lib/range-ai.js 新增 layerFacts()，把圖層資訊
//            接進 prompt 與規則版敘述，並**把圖層價位加進
//            數字白名單**——漏了這一步，模型每次正確引用 Fib 價位
//            都會被判成幻覺而退回規則版（只在「有開圖層」時發生，
//            預設組合下測試全綠，最難查的那種）。
//          · SYSTEM_PROMPT 新增規則 7：必須優先引用已列出的圖層價位，
//            圖層沒列出的價位一律不可提。
//          ── ⚠ 為什麼必須升版 ──────────────────────────────────
//          index.html（新按鈕）、styles.css（.tab-tool / .ra-layer-*）、
//          app.js（守衛）、range-analysis.js（工具狀態）四支同時改。
//          舊組合的失效方式都不報錯：
//            · 新 index.html + 舊 range-analysis.js：按鈕存在、點了會亮，
//              但拖曳照舊直接框選——「必須先點工具」這個需求完全沒生效，
//              而畫面上看起來一切正常。
//            · 新 range-analysis.js + 舊 index.html：#raToolBtn 不存在，
//              paintToolBtn() 靜默 return，使用者永遠找不到啟動入口，
//              只會覺得「框選突然不能用了」。
/**
 * v1.0.52：新增「進場型態」圖層（VCP／高緊旗形／回踩吞沒／威科夫震倉）
 *
 * 改動清單：
 *   · 新增 lib/pattern-core.js（四種形態的判定核心，純 ES5 雙棲）
 *   · index.html 新增第 14 顆圖層鈕（data-overlay="pattern"）
 *     與 <script src="/lib/pattern-core.js">（排在 app.js 之前）
 *   · app.js 新增 computePatterns / drawPatternMarkers / hoverPatternLines
 *     與 patternCacheKey；state.overlays 多一個 pattern 鍵（預設 false）
 *   · 圖例多一段「◆ 型態」，只在真的有命中時才列
 *
 * ── 為什麼一定要升版 ────────────────────────────────────────
 * 舊 shell 的 SHELL_ASSETS 沒有 /lib/pattern-core.js。使用者的瀏覽器
 * 會繼續用 v1.0.51 的殼，於是：
 *
 *   · 舊 index.html + 新 app.js
 *     → 沒有 <script src="/lib/pattern-core.js">，window.PatternCore
 *       是 undefined。型態圖層按鈕根本不存在，使用者找不到入口。
 *
 *   · 新 index.html + 舊 shell（沒預快取 pattern-core.js）
 *     → 線上仍能從網路取到檔案（同源），所以看起來正常；
 *       但**離線**時 fetch 失敗，computePatterns 回傳
 *       「型態核心未載入」，圖上一個菱形都沒有。
 *       console 完全乾淨——這是最難查的一種。
 *
 * 兩種失效都不會報錯，只是功能安靜地不見。所以版本必須升，
 * 讓瀏覽器強制換殼。
 *
 * ── v1.0.53 ────────────────────────────────────────────────
 * 新聞匯報新增「相關個股與概念」段（關鍵字→代碼、概念分組、逐檔關聯）。
 *
 * 改了三個檔案：public/news-ai.js（新增 conceptsHtml／跨段編號）、
 * public/styles.css（.na-* 一整組樣式）、lib/news-viewpoints.js
 * （reportToText 多兩段，供「複製全文」）。**沒有新增前端檔案**，
 * 所以 SHELL_ASSETS 不用動——但仍必須升版：
 *   · 舊 news-ai.js 沒有 conceptsHtml，新資料到了也不會顯示，
 *     畫面會停在「四、資料來源」，看起來像後端沒回傳。
 *   · 舊 styles.css 沒有 .na-* 樣式，即使 JS 是新的，
 *     概念區塊會是無樣式的裸清單（能讀，但完全看不出層級）。
 *
 * ⚠ lib/news-concepts.js 是**伺服器端**模組（require 在 server.js），
 *   不經 HTTP 供給瀏覽器，所以不在 SHELL_ASSETS 也不在 LIB 白名單。
 *   這一點與 peak-core.js／pattern-core.js 不同：那兩者是雙棲
 *   （前端也要算），這裡只在前端「顯示後端算好的結果」。
 *
 * ── v1.0.54 ────────────────────────────────────────────────
 * 關鍵字對應股票改為「完整覆蓋」：沒有對應個股的關鍵字也列出並註明原因。
 *
 * 起因是一個實際的資料形狀：IONQ 那批新聞抽出的 7 個關鍵字裡，
 * 只有「AI 佈局」能映射到股票，另外 6 個（營收／業績指引／獲利／
 * 估值／新品與功能／需求與出貨）都是財務或產業面泛詞。舊版把它們
 * 靜默丟掉，畫面上只剩一行，看起來像功能壞了。
 *
 * 改了 public/news-ai.js（missKws 分流、覆蓋率說明）與
 * public/styles.css（.na-kwmap-none 淡化樣式）。
 * 一樣沒有新增前端檔案，但**必須升版**：舊 news-ai.js 只會畫出
 * 有命中的那幾筆，新資料多出來的 mapped:false 項目完全不會出現——
 * 也就是說，不升版的話這次修正對使用者等於沒發生。
 *
 * ── v1.0.58 ────────────────────────────────────────────────
 * 修「互動 K 線圖與標籤數據沒有更新」。
 *
 * ── 問題本身 ────────────────────────────────────────────────
 * 使用者回報：圖有畫、數字有值、console 乾淨，但資料是舊的，
 * 而且**從畫面上完全看不出來**。實際追查後找到三個獨立缺陷，
 * 每一個都單獨足以造成這個症狀：
 *
 *   ① 伺服器快取鍵沒有日期（lib/cross-market.js）
 *      鍵只有 `range|interval`，TTL 10 分鐘。跨交易日後仍在 TTL
 *      內時，隔天開頁會拿到前一日定稿的快照。
 *      → 修法：鍵改為 `YYYY-MM-DD|range|interval`，換日自然失效，
 *        不需要額外的清除排程（清掃排程本身也會有 race）。
 *
 *   ② ohlcPayload 把新鮮度欄位濾掉了（lib/cross-market.js）
 *      前端的 `state.data.cached ? ' · 快取' : ''` 讀的是 cached，
 *      但 ohlcPayload 逐欄挑選時漏掉 cached / cacheAgeMs，於是
 *      那個標記**永遠不會出現**。不是前端寫錯，是欄位在傳輸中
 *      被丟包——這種 bug 特別難查，因為兩邊各自看都合理。
 *      → 修法：payload 補上 cached / cacheAgeMs / dataDate / dataDay。
 *
 *   ③ 前端快取沒有期限（public/index-kline.js）
 *      state.dataByIv 只存內容、不存時間，load(false) 命中就直接畫。
 *      早上開過首頁、中午從別頁回來，畫的還是早上的圖。
 *      → 修法：新增 state.dataAtByIv 與 LOCAL_TTL_MS（2 分鐘）；
 *        並在 show() 與 visibilitychange 時，若快取過期就背景重抓
 *        （先重繪舊畫面避免閃白，再更新）。
 *
 * ── 另外補的「看得見」的部分（這才是治本）──────────────────
 * 上面三個都修好之後，若畫面依然不顯示「資料是哪一天的」，
 * 下次同樣的問題仍然無法被使用者察覺。所以：
 *   · 副標新增 freshnessBits()：印「資料至 M/D」與「N 分前快取」
 *     （原本的 ' · 快取' 只有兩個字，且永遠不會出現）
 *   · 資料日比伺服器當日舊時，標記轉暖色（休市／未更新的可辨識訊號）
 *   · 標題列新增「更新」鈕，可手動繞過兩層快取重抓 —— 原本唯一的
 *     重試入口只在「載入失敗」時出現，而這個情境是「看起來成功」
 *
 * ── 為什麼一定要升版 ────────────────────────────────────────
 * index-kline.js 與 styles.css 都在 SHELL_ASSETS 內。不升版的話
 * Stale-While-Revalidate 會先回舊的 index-kline.js（沒有更新鈕、
 * 沒有資料日），使用者會得到「修了但沒生效」的結論。
 *
 * ── v1.0.57 ────────────────────────────────────────────────
 * 消歧義：把兩個都叫「VCP」的策略拆成「跳空突破」與「VCP」。
 *
 * ── 為什麼要做這件事（問題本身）────────────────────────────
 * 專案裡有兩套完全不同的策略，過去在畫面上都印出「VCP」：
 *   · 「跳空突破」＝ 跳空 ≥2.5% + RVOL ≥1.8x + CLV ≥0.80
 *                   + BBW 分位 <15%（lib/vcp.js → lib/vcp-tag.js）
 *   · 「VCP」     ＝ ATR/箱體收縮 + 樞軸突破 + 量能枯竭
 *                   （v3.0，lib/pattern-core.js）
 * 兩者在 AI 選股同一列上會同時出現（代碼欄一個、型態欄一個），
 * 使用者看到兩個「VCP」，無法分辨哪個是哪個。
 *
 * 處置：保留 v3.0 的「VCP」（它才是 Minervini 的 VCP），把跳空策略
 * 改名為「跳空」。**只改顯示文字，不改欄位名與檔名**——vcpState /
 * vcpLabel / vcpBreakout 等已進 action-synthesis 與歷史帳本，
 * 改名會破壞既有資料相容性。
 *
 * 改動清單：
 *   · lib/vcp-tag.js：label 由「VCP 突破／接近／未判定」改為
 *     「跳空突破／接近／未判定」；模組標頭加消歧義說明
 *   · public/screen.js：vcpBadge 印「跳空」而非「VCP」、
 *     vcpTitle 明說「與型態欄的 VCP 不同」
 *   · public/index.html：導航「VCP 突破」→「跳空突破池」；
 *     候選池頁標題、篩選勾選框與型態區的說明文字一併消歧義
 *   · public/vcp.js：模組標頭與 setStatus 文案
 *   · public/styles.css：新增 .sf-pattern-distinct（附註式消歧義提示）
 *   · lib/vcp-pool-format.js / server.js：CLI 標題與參數說明
 *
 * ── 為什麼一定要升版 ────────────────────────────────────────
 * screen.js、index.html、styles.css、vcp.js 都在 SHELL_ASSETS 內。
 * 舊 shell（v1.0.56）會供應舊的 screen.js，於是徽章仍印「VCP」——
 * 使用者會看到「改了名卻沒變」，並據此回報「沒生效」。升版才會
 * 迫使舊快取失效、重新抓新殼。
 *
 * ── v1.0.56 ────────────────────────────────────────────────
 * 型態條件拆解 + 準命中層（near-miss），解「今天永遠 0 檔」的死路。
 *
 * ── 為什麼要做這個（實測結論）──────────────────────────────
 * 用 495 檔 × 2 年真實日線跑 v3.0，VCP 與高緊旗形**各 0 次命中**。
 * 這個結論用 pandas 獨立重寫同一套條件跑同一批資料交叉驗證過，
 * 兩邊都是 0 —— 不是實作錯誤，是規範本身的嚴格度（ENGULF／SPRING
 * 才是實務主力：前者 360 次、後者 241 次）。
 *
 * 但「0 命中」在使用體驗上是死路：畫面只說「今天 0 檔」，使用者
 * 無法分辨「市場真的沒有」與「程式壞了」。
 *
 * 改動清單：
 *   · lib/pattern-core.js：
 *     - 新增 evalVCP / evalHTF：把 AND 短路改成逐條記錄
 *       （key/label/pass/actual/threshold），detectVCP/detectHTF
 *       成為它的薄包裝，**判定結果完全不變**（96 條單元測試全過）
 *     - 新增 PATTERN_CONDITION_LABELS（條件中文標籤，單一來源）
 *     - 新增 buildCtx：ctx 欄位原本在兩處手寫，抽成一份
 *     - scanLatest 新增 nearMiss 輸出（差 ≤3 條的「準備中」名單）
 *   · lib/screener.js：新增 includeNear 篩選選項、row.patternNear 欄位
 *   · lib/analyzer.js：export applyAdjSafe / datasource（供工具與腳本用）
 *   · public/screen.js：patternCell 新增準命中分支、patternNearTitle /
 *     patternNearBadges；readForm／writeForm／toQuery／resetForm 加 includeNear
 *   · public/index.html：型態篩選區新增「顯示準備中的型態」勾選
 *   · public/styles.css：.patbadge-near（虛線框）、.patbadge-score、.pat-near-hint
 *
 * ── 為什麼一定要升版 ────────────────────────────────────────
 * SHELL_ASSETS 沒新增檔案，但 pattern-core.js（雙棲，在 shell 內）、
 * screen.js、styles.css、index.html 內容都變了。舊 shell 會供應：
 *
 *   · 舊 pattern-core.js：scanLatest 沒有 nearMiss，
 *     新 screen.js 的 patternCell 會拿到 undefined → 走入 fallback，
 *     型態欄全部顯示「—」，使用者看到的是「這功能沒作用」。
 *   · 舊 styles.css：.patbadge-near 沒有樣式，準命中徽章會是
 *     實線（與「完整命中」長得一模一樣）—— 那會讓「準備中」被誤讀成
 *     「已成立」，是這次最不能接受的一種失效。
 *
 * ── v1.0.55 ────────────────────────────────────────────────
 * 進場型態升級到規格 v3.0，並接進 AI 選股模組。
 *
 * 改動清單：
 *   · lib/pattern-core.js：四形態窗口改 30/10（原 40/15）、新增三道
 *     全域濾網（流動性／8% 風控／最小 260 根）、新增 cleanBars 與
 *     scanLatest。**這是雙棲檔案**（module.exports + window.PatternCore），
 *     所以改它等於改了預快取進 shell 的那一份。
 *   · lib/screener.js：新增 requirePattern / patternTypes 篩選、
 *     pattern / patternRisk 排序鍵、pattern* 欄位
 *   · lib/analyzer.js：新增 pattern 欄位（用 scanLatest 只掃最新一根）
 *   · public/screen.js：readForm／writeForm／toQuery／sortRows 四處
 *     ＋ patternCell / patternBadges 渲染
 *   · public/index.html：篩選區新增型態開關與四型態勾選、表格新增「型態」欄
 *   · public/styles.css：.patbadge 一組（顏色由 --pat-color 注入）、
 *     .sf-pattern-* 篩選區樣式
 *
 * ── 為什麼一定要升版 ────────────────────────────────────────
 * SHELL_ASSETS 沒有新增檔案（pattern-core.js 早在 v1.0.52 就在裡面），
 * 但內容變了。舊 shell 會繼續供應**改版前**的 pattern-core.js，於是：
 *
 *   · 舊 screen.js + 舊 pattern-core.js：清單算出來的型態用 v2 的
 *     窗口（40/15）與**沒有**三道全域濾網——同一檔股票在選股表上是
 *     「有型態」、在圖表圖層（新 app.js 走新 core）卻標不出來。
 *     兩處都說自己用了 v3.0，實際各算各的，這種不一致最難查。
 *
 *   · 舊 styles.css + 新 screen.js：.patbadge 沒有樣式，
 *     型態徽章會是無樣式的裸文字（能讀，但整欄看起來像壞掉）。
 *
 * 兩種失效都不拋錯、console 也乾淨，只是功能安靜地不一致。
 *
 * ── v1.0.59（小時線） ────────────────────────────────────────
 *   · public/index.html：週期那組新增「小時」按鈕（.tf-btn[data-tf="hour"]）
 *   · public/app.js：setTimeframe 支援 'hour'、loadHourly／fallbackToDay、
 *     drawChart 序列優先序加入小時線、renderRangeButtons（區間按鈕隨週期
 *     換一組）、X 軸與游標提示的時間格式（小時線帶時:分）
 *   · public/index-kline.js：設定面板新增「小時」、ivLabel／fmtTick／
 *     fmtFullTime（同一組時間格式問題）、小時線的取數區間
 *   · public/styles.css：.tf-btn 註解更新（三顆按鈕共用樣式）
 *   · lib/datasource.js：新增週期粒度守衛（**這條最關鍵**）
 *
 *   為什麼一定要升版（三支一起，缺一不可）：
 *     舊 shell 會繼續供應改版前的 app.js / index-kline.js：
 *       · 舊 app.js + 新 index.html → 畫面上有「小時」按鈕，
 *         但點下去 setTimeframe 會把 'hour' 吃掉變成 'day'，
 *         按鈕高亮、圖是日線、狀態列寫「日線」。三個地方互相矛盾。
 *       · 舊 index-kline.js + 新 index.html → 首頁那組沒有「小時」選項。
 *
 *   還有一個**只有這條守衛能擋**的失效（後端層）：
 *     騰訊行情收到 interval=1h 會靜默回日線（實測中位間隔 24.00 小時）。
 *     lib/datasource.js 的粒度守衛會在契約層攔下並換來源。
 *     若伺服器仍跑舊版 datasource，使用者按「小時」看到的是日 K，
 *     而副標寫「小時線」—— 圖與文字各自都正常，沒有線索可查。
 *     所以這一版的重點其實在後端，前端只是把入口打開。
 *
 * ── v1.0.60（三欄工作台骨架 P0） ────────────────────────────
 *   · public/index.html：新增 #pulseBar（上欄市場脈動）、.workbench 三欄骨架、
 *     #railLeft（常駐觀察清單）、#railRight（預留）、手機抽屜開關與遮罩；
 *     既有 7 個視圖原封不動搬進 .railCenter（所有 id 不變）
 *   · public/pulse.js（**新增**）：上欄報價條 + 左欄觀察清單 + 抽屜互動
 *   · public/styles.css：.workbench grid（300/1fr/300）、.pulse-bar、
 *     .rail、1180/820 兩段收合、.wrap 由 1240 提到 1440
 *   · public/common.js：新增 #/stock/:symbol 路由（#/detail/ 的目標別名）
 *   · public/index-kline.js：匯出 selectKey（供上欄膠囊切換標的）
 *   · server.js：新增 GET /api/pulse（複用 10 分鐘日線快取）
 *
 *   為什麼要升版（pulse.js 必須進預快取）：
 *     pulse.js 撐的是**全站外框**（上欄＋左欄），不是某一頁的功能。
 *     若 shell 沒更新，離線開任何一頁時上欄與左欄會一起靜默消失——
 *     使用者看到的是「沒有大盤報價、左邊空掉」，會以為網站壞了。
 *     同時 styles.css 也改了（三欄 grid 全在裡面），不升版會拿到
 *     舊 CSS → .workbench 沒有 grid，三欄退化成一欄垂直堆疊。
 *
 * ── v1.0.61（主頁模組 P1：規格 §3） ──────────────────────────
 *   · public/home.js（**新增**）：三個標籤（新聞／市場／觀察清單）
 *     ＋ NEWS↔CHART 狀態機 ＋ 15 項指標解讀帶（點指標展開 rationale）
 *   · public/index.html：新增 #viewHome（含 #homeNews / #homeChartWrap、
 *     #hcIndStrip、#hcIndDetail）、導覽列新增「主頁」、載入 home.js
 *   · public/common.js：新增 #/home 路由與 onHome handler、
 *     showView 處理 viewHome
 *   · public/styles.css：.hn-* / .hm-* / .hw-* / .hc-* 全套樣式
 *   · lib/analyzer.js：buildRationale 的六段各加 keys（指標→段落映射）
 *   · lib/kline.js：新增 WEEK_RANGES（w1y/w2y/w5y/w10y）與 isWeekInterval，
 *     rangesOf 改為三表分派
 *   · server.js：/api/kline 的 interval 白名單加入 1wk
 *
 *   為什麼必須升版：
 *     ① SHELL_ASSETS 多了一支必要資產（home.js）。舊 shell 沒有它，
 *        離線開 #/home 時 #viewHome 的靜態骨架照樣渲染，但內容永遠停在
 *        「正在載入…」——半殘狀態最難診斷。
 *     ② common.js 改了（新路由）。舊殼的 common.js 不認識 #/home，
 *        把「主頁」導到 predict，使用者點導航會停在原地。
 *     ③ styles.css 改了（主頁全部樣式在裡面）。舊 CSS 會讓三個標籤
 *        的分頁列沒有樣式、CHART 態的週期按鈕擠成一團。
 *     ④ lib/kline.js 後端改了，但**不需要**前端升版才能生效——
 *        列在這裡只為完整記錄本版改動範圍。
 *
 * ── v1.0.62（P2 錨點列 ＋ 六項缺陷修正） ──────────────────────
 *   · public/app.js：新增標籤內二級錨點列（buildAnchors /
 *     applyAnchorOffset / syncAnchorActive）；MODES 四個 preset 補齊
 *     全部 12 個非豁免圖層鍵並加入 assertModesComplete()；
 *     setupCanvas 加上 MAX_DPR=2 上限；hover 重繪改用 rAF 合併
 *   · public/index.html：#viewChart 內新增 #subAnchors；
 *     #interpLlmSpin 補上初始 hidden
 *   · public/styles.css：.sub-anchors / .sub-anchor 樣式；
 *     .tf-btn.active 與 .thermo-* 的 --text-1（未定義 token）改為 --text；
 *     .workbench 預設改兩欄、三欄規則收進 @media (min-width:1181px)；
 *     刪除無主的跨市場 .cm-* 樣式 602 行
 *   · public/pulse.js：右欄有無內容時同步 .is-rail-right-on
 *
 *   為什麼必須升版：
 *     ① styles.css 改了（尤其是 .workbench 欄數與 .tf-btn.active 的
 *        底色）。舊 CSS 配上新 app.js 會出現「選中的週期按鈕是白底
 *        白字」——按鈕看得到、文字看不到，使用者會以為功能壞了。
 *     ② app.js 多了錨點與 MODES 檢查，index.html 多了 #subAnchors。
 *        舊 app.js 不會建錨點列，新 HTML 只會留一個空的 nav。
 *     ③ pulse.js 與 .workbench 的欄數是成對的：舊 pulse.js 不會加
 *        .is-rail-right-on，右欄即使有資料也會被擠在兩欄版面裡。
 *
 * ── v1.0.63（P3 篩選頁三標籤：結果／候選／條件） ────────────────
 *   · public/index.html：#viewScreen 改成三標籤（篩選結果 / 跳空突破
 *     候選 / 篩選條件）。表單留在標籤列**之上**（它是控制面，不是內容）；
 *     漏斗與溫度計移入「篩選條件」；整個 #viewVcp 併入「跳空突破候選」
 *     並刪除原容器；導覽列移除「跳空突破池」。
 *   · public/common.js：新增 parseQuery（location.search 不含 hash 後的
 *     query，必須自己拆）；#/vcp 以 location.replace 302 導向
 *     #/screen?tab=vcp；dispatch 的 sig 加入 tab 以免切標籤被去重；
 *     showView 由 8 個容器減為 7 個。
 *   · public/screen.js：新增 setScreenTab / syncTabHash / bindScreenTabs
 *     與 SC_TABS；runScreen 會先切回結果標籤（否則在條件頁按「開始篩選」
 *     會看到什麼都沒發生）；renderFunnel 的提示句與漏斗互斥顯示。
 *   · public/vcp.js：不再自己註冊路由（會覆蓋 screen.js 的 onVcp 回退），
 *     改為暴露 SA._vcpEnter / SA._vcpLeave。
 *   · public/styles.css：新增 .sc-tab / .sc-panel / .sc-idle / .sc-cond-hint
 *     樣式（與 .sub-tab、.home-tab 各自獨立，選擇器鉤子不共用）。
 *
 *   為什麼必須升版：
 *     ① index.html 結構大改。舊殼的 HTML 沒有 .sc-tabs，也還帶著
 *        #viewVcp —— 配上新的 common.js（showView 只認 7 個容器），
 *        使用者會看到「跳空突破池」這個已經被移除的導覽項點不動。
 *     ② common.js 改了路由與 query 解析。舊殼不認 ?tab=，深連結
 *        分享出去只會落到結果頁，對方以為清單是空的。
 *     ③ screen.js 改了載入流程（setLoading 會隱藏 idle、runScreen 會
 *        切標籤）。舊 screen.js 在新 HTML 上執行，三個面板會同時顯示。
 *     ④ styles.css 改了。舊 CSS 沒有 .sc-tab，三個標籤會變成裸按鈕。
 *
 *     ⚠ 這一版**沒有**刪掉任何分析模型：VCP 的 6 張卡、漏斗、溫度計、
 *       市場環境全部還在，只是換了位置。verify-blocks 的 H2 基準已把
 *       viewScreen 由 3 提到 8，總數 63 → 64（多出來的那 1 個是 RRG）。
 *
 * ── v1.0.64（Stage 2 全站修繕 + SHELL_ASSETS 補齊 /committee.js） ──
 *   · SHELL_ASSETS 補入 /committee.js，確保全站 33 支前端資產 100% 預快取。
 *   · 同步更新 public/index.html、styles.css 與各前端模組（路由三欄/兩欄、
 *     Sticky 高度、圖表離屏緩衝與觸控、1H 區域分析、AI 委員會新聞脈絡、
 *     觀察清單快速新增與無障礙焦點修正），須升版以強制更新舊殼。
 *
 * ── v1.0.65（Gate 1/2 缺陷修復：Esc 冒泡、Sticky 輕量 DOM 防護、行動導航與無障礙標籤） ──
 *   · common.js：SA.trapFocus 處理 Escape 時呼叫 preventDefault/stopPropagation，
 *     measureStickyHeights / initStickyObserver 防護 getBoundingClientRect 與 style.setProperty。
 *   · home.js：#homeChartWrap keydown 檢查 defaultPrevented 避免重複觸發 backToNews。
 *   · styles.css：640px 以下恢復 .main-nav 換行排版，確保 390/360/320px 五項全可見。
 *   · index.html：#railWtAddInput 改以 aria-label 標註，移除造成寬度溢出的 .sr-only label。
 *
 * ── v1.0.66（篩選空結果清空 #screenBody 殘留列） ────────────
 *   · screen.js：renderResult 與 loadPicks 空結果分支清空 #screenBody
 *     並隱藏 #screenTableWrap，避免前一次篩選/清單的 tr.sc-row 節點殘留。
 *
 * ── v1.0.67（資料新鮮度晶片） ───────────────────────────────
 *   · 新增 public/freshness.js（全新檔案，**必須**進 SHELL_ASSETS）。
 *     漏收的後果與 digest.js 同型：離線開頁時 fetch 全部失敗，晶片會
 *     永遠停在灰色「檢查中」。而「一直檢查中」在畫面上看起來就像
 *     「正在載入」，沒有人會回報——所以它必須進預快取。
 *   · index.html 在 .topbar-meta 加入晶片、body 層級加入面板，
 *     styles.css 新增 .freshness-* 與四斷點，皆已改動，必須升版，
 *     否則舊壳（v1.0.66）會供應沒有晶片的 HTML 搭配新的 CSS。
 *
 * ── v1.0.68（盈虧比雙口徑：現價為主、買區分區標示） ──────────
 *   · index.html / app.js 改了「盈虧比」的顯示語意：主數字改用現價口徑，
 *     買區口徑退到 hint／title。畫面文案有變，必須升版，否則舊壳
 *     （v1.0.67）會供應「只有一個數字」的 HTML 搭配新的 app.js 邏輯。
 *   · 無新增檔案，SHELL_ASSETS 不需變動。
 *
 * ── v1.0.69（R2 視覺 P0 批次 B1–B4 ＋ 修復 v1.0.68 的 SW 語法錯誤） ──
 *   · **先修 P0**：v1.0.68 的版本記錄被追加在區塊註解的結束符之後，
 *     整支 sw.js 因此語法錯誤（Unexpected token '*'）。瀏覽器解析失敗
 *     就不會更新 Service Worker，舊壳 v1.0.67 一直留著——也就是說
 *     v1.0.68 的盈虧比修正對「有快取的使用者」根本沒生效。
 *     已把兩段記錄併回同一個註解區塊，並在本輪加入語法守門測試
 *     （tests/sw-syntax-guard.cjs），避免同樣的錯誤再靜默上線。
 *   · styles.css：手機（≤640px）#mainNav 改回單列橫向捲動，並以
 *     mask-image 邊緣淡出（狀態由 common.js 寫入 data-nav-fade）取代
 *     round 4 的換行排版；390px 頂欄由 145px 收斂到 98px。同時把
 *     .wrap 底部留白由 48px 提到 68px，避開左下「觀察清單」浮動鈕。
 *   · common.js：新增 syncNavFade / centerActiveNav，切換路由時把
 *     active 導航項捲進視野。畫面行為有變，必須升版。
 *   · home.js / index-kline.js / rrg-treemap.js / macro-charts.js 皆有
 *     改動（共振分數取值、軸標籤夾制、熱力圖深色階、季別標籤抽樣）。
 *   · index-kline.js 另補 ResizeObserver：首屏在版面套用路由樣式前就把
 *     圖畫在 1038px 寬上，之後容器縮到 718px，畫布被 CSS 壓扁且不會
 *     自己重畫（要使用者手動拉視窗才會好）。已改為容器寬度變化即重畫。
 *   · 無新增檔案，SHELL_ASSETS 不需變動。
 *   · **同一版另一個修復**：`lib/news-digest.js` 四處讀 `k.term`，但
 *     `extractKeywords` 給的是 `label`，於是 themes 變 `[null,null,null]`、
 *     keywords 只剩 coverage、LLM prompt 送進一串 null、規則敘事丟掉
 *     關鍵字句；前端 `t.label || t` 在 null 上取屬性直接拋錯，整個
 *     renderNews 中斷 —— 5 張新聞卡＋敘事＋主題一起消失。已修兩層
 *     （伺服器 kwLabel()、前端 toTextList()），並把 tests/news-digest.cjs
 *     正式接進 test:offline（它原本不在鏈裡，所以一路全綠）。
 * ── v1.0.70（首頁敘事三段式 ＋ 個股頁擇要收合） ──────────────
 *   · home.js：`renderNews` 的敘事區改成「首句判詞 ＋ 3 條主題要點 ＋
 *     <details> 全文」。全文只在展開時才佔版面，內容一字未刪；
 *     `caveats` 維持常駐可見（規格 §9 規則 1，折起來的警語等於沒有警語）。
 *   · digest.js：個股路由（`#/detail/:sym` 與別名 `#/stock/:sym`）把
 *     #daily-digest 收成單行橫條（共振分數／燈號／資料日／展開鈕）。
 *     `.cf-wrap` 仍是 #daily-digest 的 firstElementChild，收合只切換
 *     class，不動結構。
 *   · styles.css 同步新增 .hn-narr-* 與 .dg-cbar／.is-detail-compact
 *     規則。畫面與版位有實質變化，必須升版，否則舊壳（v1.0.69）
 *     會供應沒有橫條的 HTML 搭配新的 CSS。
 *   · 無新增檔案，SHELL_ASSETS 不需變動。
 * ── v1.0.71（規則層先出、AI 後補 ＋ 三處時間語義） ──────────────
 *   · news-ai.js：`#/rrg` 的宏觀 AI 改成兩段式載入。先打 `mode=rule`
 *     立刻出規則層內容（不等 LLM），再用 `mode=auto` 在背景升級；
 *     兩段各自以 seq 守門，先到的舊回應不會蓋掉後到的。徽章會依序
 *     顯示「AI 深度解讀生成中…」→「AI 未取得（維持規則層）」，且
 *     規則層文字保存於 data-rule-text，不會被二次寫入吃掉。
 *   · lib/sector-macro-ai.js：規則層每條 thesis 改成「理論句 ＋ 今天的
 *     實測數值句」（值／截至日／變化量／方向／近五年百分位）。只寫理論
 *     的話，那句話任何一天都成立，等於沒有回答「今天」。缺值時明說
 *     暫缺、不捏造數字；direction 為 flat 時數值句不得出現上行／下行。
 *   · 同一支的快取鍵補上 window（回溯長度）／period（K 線週期）／
 *     trail（尾跡）三個參數。舊鍵只有 timeframe 與 benchmark，切換
 *     這三項會命中上一組的排名——症狀極安靜，圖上點全變了、右邊
 *     排名卻沒動。
 *   · home.js：市場分頁的現價與漲跌改讀 classic.close 與 changePct，
 *     並以 `typeof x === 'number' && isFinite(x)` 守住三態：值、
 *     「—」（null）、0（真結論）。原本 `isFinite('7305')` 會把字串
 *     當數字放行，把缺值寫成一個看起來很合理的價格。
 *   · 三個時間語義標籤一次講清楚：`行情 · 資料至 M/D`（價格截止）、
 *     `新聞 · N 分鐘前`（新聞時效，ISO 留在 title）、
 *     `AI · 生成於 HH:MM`（分析產生時刻；沒有就不寫，不從
 *     `new Date()` 假造）。
 *   · 無新增檔案，SHELL_ASSETS 不需變動。
 */

/* ============================================================
 * v1.0.72 · WB-20261206-02（車道 C · R3-B）
 * ------------------------------------------------------------
 *   · range-analysis.js：DEFAULT_TOOL_ON 改 false —— 左鍵拖曳回到
 *     「平移」。舊版把主手勢讓給框選，等於每次平移都要按 Alt。
 *     現在：左鍵＝平移、Shift＋左鍵＝臨時框選、開啟 AI 分析後
 *     左鍵＝框選（Alt＋左鍵仍可平移）。isToolOn() 早已存在，
 *     所以是改常數與 beginDrag 的准入條件，沒有動其餘狀態機。
 *   · app.js：拖曳平移改用 requestAnimationFrame 節流（mousemove
 *     在 144Hz 滑鼠下可達 150+ 次／秒，而 drawChart 是整張重繪）。
 *     節流期間記住最後座標，放手時補畫一幀，避免「放手後再跳一格」。
 *   · 兩張圖各加容器級全螢幕：主 K 線（#priceChart／.chart-card）與
 *     首頁指數圖（#cmxCanvas／.hk-wrap）。F 切換、Esc 分層退出
 *     （先關 #raPanel 再退全螢幕）。不用 Fullscreen API 的理由寫在
 *     app.js 的 fsApply()：離開時機不可靠會留下按舊尺寸畫的圖。
 *   · index.html：#raToolBtn 從收合的圖層 <details> 搬進 #zoomBar，
 *     與縮放鈕同列；仍不帶 data-overlay，#chartLayersCount 分母
 *     維持 5 個資料圖層。
 *   · 個股頁：#actionPx（行動卡標頭現價／漲跌，與 #qPrice 同源）、
 *     #qAsOf（行情資料日，按交易所時區取日期，不用 new Date()）。
 *   · macro.js：標頭「資料時間」正名為「生成於」，與表格各列的
 *     真實指標資料日分開。
 *   · app.js：十字線改在「真的位移 ≥2px」之後才清，按下去不清。
 *     觸控 tap 會合成一次 mousedown；既然左鍵按下＝平移，在按下時
 *     清 hoverIndex 就等於「點某根 K 線想看它，資訊立刻被抹掉」——
 *     手機上表現為「點了沒反應」。位移才清，語意也更準。
 *   · range-analysis.js：初始狀態列改寫成同時交代「尚未選取」與
 *     兩種手勢（預設工具關閉，舊文案「點選後才能框選」已不成立）。
 *   · 契約未變：<h2>/<h3> 仍為 43／20；無新增檔案，SHELL_ASSETS
 *     不需變動。
 * ============================================================ */

/* ============================================================
 * v1.0.73 · WB-20261206-02 上線後缺陷修復（車道 C）
 * ------------------------------------------------------------
 *   · styles.css：修「第一次縮放時圖表頭從 96px 跳到 198px」。
 *     縮放列的狀態文字（#zoomLabel／#zoomRange）初始是「—」，
 *     第一次縮放才填入範圍，於是 #zoomBar 由 349px 漲到約 600px，
 *     .chart-tools 放不下就換行，下方內容整段下移 102px。
 *     這不是本版才有（v1.0.71 同一手勢是 94 → 149，+55），
 *     但本版把 AI 分析鈕與全螢幕鈕搬進 #zoomBar，列寬剛好越過
 *     換行門檻，於是 +55 被放大成 +102。
 *     修法（≥821px）：狀態文字改成絕對定位的底部橫帶。
 *       #zoomBar 是 shrink-to-fit 的 flex 項目 —— 偽元素換行只能
 *       固定列高，固定不了內在寬度（Chrome 會把多行加總），
 *       實測仍會斷列；只有「不參與內在尺寸計算」的絕對定位
 *       能讓寬高同時與文字內容無關。
 *     .chart-tools 的高度因此恆定，圖表頭 115px 不變。
 *     手機版（≤820px）完全不動：那裡本來就靠換行處理。
 *   · 新增 tests/e2e-zoombar-layout.cjs：把「列高與文字內容無關」
 *     變成離線可跑的契約（用 fixtures 餵資料，不吃外部行情）。
 *     並加進 scripts/run-e2e-suite.cjs。
 *   · 之所以要升版：styles.css 改了但檔名沒變，不換 VERSION
 *     舊 Service Worker 會繼續供舊 CSS，使用者看不到修正。
 * ============================================================ */

/* ============================================================
 * v1.0.74 · 縮放列在首次載入就同步（車道 C）
 * ------------------------------------------------------------
 *   · app.js：drawChart 畫完一幀後補一次 updateZoomUi()。
 *     之前只在「使用者動了」的處理器裡呼叫，所以首次載入後
 *     沒有任何一次同步：#zoomLabel 停在「—」、日期區間空白，
 *     而「－」「←」「→」「重置」在全幅狀態下仍是可點的樣子 ——
 *     按下去沒反應，使用者只能自己猜是不是壞了。
 *     放在 geom 剛設好、畫面還沒開始畫的位置：那裡是唯一同時
 *     滿足「full 已就緒」與「不影響繪製」的點。
 *   · tests/e2e-zoombar-layout.cjs 增 E 段：把「載入即同步」
 *     與四顆鈕的停用狀態變成契約（共 22 條斷言，全離線）。
 *   · 升版理由同上：app.js 檔名沒變。
 *
 * v1.0.75（WB-20261206-06 · 圖表優先看盤工作台）
 *   · 新增 public/cockpit.js（桌機主圖常駐／分屏／左工具欄／右欄三態）。
 *   · 為什麼本單要自己升版，而不是照派工單「留待合併統一升版」：
 *     tests/static-contracts-unit.cjs 有硬契約 —— index.html 每一個
 *     <script src> 都必須出現在 SHELL_ASSETS 裡，而 cockpit.js 一定
 *     要進 SHELL_ASSETS（否則離線時整個工作台不存在，線上也會因
 *     舊 shell 快取而載不到）。既然這一行非改不可，VERSION 就跟著升：
 *     不改版號＝已安裝的使用者永遠拿到舊 shell＋舊 styles.css。
 *
 * v1.0.76（WB-20261209-01 · 四層漏斗口徑統一 Phase 1）
 *   · index.html 港股選項文案改「恆指成分與核心股」；screen.js 新增
 *     風控否決抑制股數、市場切換聯動 meta／溫度計、漏斗幣別標示。
 *   · lib/market-thermometer.js 新增即時 ^VIX 優先與 market 參數，
 *     此檔經 LIB_STATIC_ALLOW  exposes 至瀏覽器，屬共用 lib 改動。
 *   · 必須升版：檔名沒變，不升版則已安裝使用者永遠拿到舊 screen.js，
 *     會繼續看到「母體不含，將回空」及列表／詳情股數矛盾的舊畫面。
 *
 * v1.0.77（WB-20261209-02 · 四層漏斗整合 Phase 2：4 主入口與共用層重構）
 *   · common.js：空 hash 預設路由改 #/home（原 #/predict）；#/stock/:sym
 *     以 location.replace 正規化為 #/detail/:sym；setActiveNav 改為群組
 *     映射（NAV_GROUP），子頁沿用母入口高亮。
 *   · index.html：頂欄導覽由 7+1 項收斂為 4 項、移除 nav-detail；「觀察
 *     清單」改為頂欄「★ 自選」抽屜入口；#railLeft 補 ✕ 關閉鈕；宏觀／
 *     版塊與選股／推介追蹤各補一組子頁膠囊。
 *   · digest.js：顯示條件反轉——#daily-digest 僅於 #/home 顯示，其餘路由
 *     hidden（原本是「主頁隱藏、其餘全顯示」）。
 *   · styles.css：#offlineBar 與 .wake-banner 由 sticky 改文件流，不再覆蓋
 *     .topbar 導覽列；移除左下角 .rail-toggle 懸浮鈕並把省下的底部留白
 *     還給內容；新增 .topbar-rail-btn / .rail-close / .seg-nav。
 *   · 站內連結（home.js / pulse.js / vcp.js / cockpit.js）一律輸出 #/detail/。
 *   · 必須升版：styles.css 與 common.js 改了導覽結構與預設路由，不升版
 *     使用者會繼續拿到「7 顆導覽 + 預設 K 線頁 + 每頁都有大盤摘要」的舊殼。
 * v1.0.78（WB-20261209-S02 · Phase 2 收尾：查詢區回歸修正與 #/predict 路由補漏）
 *   · index.html：查詢區由 #viewChart 內搬到 viewHome 之前，改為全站共用的
 *     單一 DOM（#searchCard）。原因：預設落地頁改成 #/home 後，搜尋框跟著
 *     #viewChart 一起隱藏，使用者一進站找不到任何輸入框——這是真回歸。
 *   · common.js：補上 `head === 'predict'` 分支。#/predict 原本落到 default
 *     變成 home，導致導覽列「看盤工作台」點了沒反應、#viewChart 永遠 hidden。
 *     showView() 一併控制 #searchCard 只在 home／chart 露出。
 *   · app.js：analyze() 在格式驗證通過後確保位於 chart 類路由（新增
 *     ensureChartRoute），否則首頁送出的結果無處可顯示。
 *   · 必須升版：index.html 的 DOM 結構與 common.js 的路由表都改了，不升版
 *     已安裝使用者會繼續拿到「首頁沒有搜尋框、#/predict 空白」的舊殼。
 * v1.0.79（WB-20261209-S02 · Phase 2 收尾：390px 頂欄高度回歸修正）
 *   · index.html：「★ 自選」按鈕的文字包進 .rail-btn-txt，星號包進
 *     .rail-btn-ico，為窄螢幕只留圖示做準備（aria-label 已在，語意不變）。
 *   · styles.css：新增 @media (max-width:480px)，把 .topbar-rail-btn 由
 *     63px 收斂為 30px 圖示、文字 visually-hidden。
 *     為什麼必須修：390px 上品牌 182px ＋ 這顆 63px ＋ 間距超過視窗寬，
 *     .topbar-meta 被擠到第二列，頂欄由 103px 長到 147px，衝破 B4 的
 *     115px 目標，狀態點與新鮮度晶片也被推離右上角。修後實測回到 103px。
 *   · 必須升版：styles.css 與 index.html 都改了；不升版已安裝使用者會
 *     繼續拿到「手機頂欄多一列、右上角看不到連線狀態」的舊殼。
 * v1.0.80（D20261208-01/02 · 新聞按需載入 ＋ 行情日期範圍詞）
 *   · app.js：analyze 完成後只登記 pendingNewsSymbol，不再無條件打
 *     /api/stock-news-ai；真正發送時機是「當前子分頁就是 news」或
 *     「首次切到 news」。換股時重置 newsLoadedSymbol，避免下一檔被
 *     上一檔的狀態擋掉。
 *     為什麼必須修：每分析一檔就抓一次新聞，使用者在決策／技術頁
 *     根本沒看新聞，那筆請求與 AI 摘要費用全是白花的。
 *   · pulse.js / index-kline.js：行情日期改印範圍詞（「現貨至 12/7
 *     （期指 12/8）」），兩端 fallback 依 #51 分開實作（pulse 讀
 *     data.items 排期指、kline 讀 data.assets）。
 *     為什麼必須修：/api/pulse 既沒有 dataDateSpot、items 也沒有逐檔
 *     日期，原本的 fallback 在這條路由拿不到東西，範圍詞從未出現過。
 *     兩個現貨線索都沒有時，才向 /api/index-confluence 問一次（每頁
 *     最多一次、模組內快取、取到後冪等重繪）。
 *   · 必須升版：app.js／pulse.js／index-kline.js 三個都在 SHELL_ASSETS，
 *     不升版已安裝使用者會繼續拿到「分析即抓新聞、日期只寫資料至 M/D
 *     沒有範圍詞」的舊殼。
 * v1.0.80（WB-20261209-S03 · Phase 3：選股頁瘦身 ＋ 推介標記上互動圖）
 *   · index.html：漏斗標題補「各路徑可重疊」標籤與下方「不可相加」說明；
 *     結果卡新增載入遮罩 #screenMask；圖層列新增「推介標記」
 *     （data-overlay="picks"，預設關閉）。
 *   · styles.css：新增 .screen-mask 遮罩（含 prefers-reduced-motion 降級）、
 *     .sf-block-tag / .sf-foot-note、.screen-table 首欄 sticky。
 *   · screen.js：setLoading 由「抽掉表格」改為「蓋遮罩」，載入時不再讓
 *     11 欄的表格瞬間塌掉。
 *   · app.js：新增 drawPickMarkers / mapEventsToIndex / loadPickEvents，
 *     把推介（P）／進場（B）／出場（X）標在主圖時間軸上；換標的會清空
 *     快取並丟棄遲到的回應。
 *   · server.js：新增 GET /api/tracker/events?symbol=，只回單檔的關鍵
 *     日期與價位（無記錄回 ok:true + 空陣列，不是 404）。
 *   · 必須升版：index.html / styles.css / app.js / screen.js 全部改了。
 *     不升版的話，已安裝使用者會繼續拿到「結果卡沒有遮罩、圖層列沒有
 *     推介標記」的舊殼，而 app.js 新程式碼又已在快取裡——兩者版本不對
 *     稱時，按了「推介標記」不會有任何反應，且 console 不會報錯。
 * v1.0.81（WB-20261209-S03 · Phase 3 Q4：精簡條件條 ＋ 進階 ▾ 抽屜）
 *   · index.html：篩選表單拆兩層——.sf-quick 精簡條（市場／預設策略／
 *     技術評分／距買區／筆數上限／進階 ▾）與 #sfAdv 進階抽屜（股價下限、
 *     波動上限、四個篩選開關），抽屜預設 hidden。
 *   · styles.css：新增 .sf-quick / .sf-adv / .sf-adv-toggle / .sf-adv-ico /
 *     .sf-adv-n（含 prefers-reduced-motion 降級）。
 *   · screen.js：新增 STRATEGY_PRESETS / applyStrategy / syncStrategyFromForm
 *     / advDirty / syncAdvBadge / setAdvOpen / bindQuickBar；resetForm 與
 *     applyMeta 收尾都會重推策略下拉與徽章。
 *   · 必須升版：index.html 與 screen.js 是**成對**改的。舊殼的 HTML 沒有
 *     #fStrategy / #sfAdvToggle，而新 screen.js 的 bindQuickBar 對不存在
 *     的元素是靜默跳過；反過來，新 HTML 配舊 screen.js 時，進階抽屜會有
 *     hidden 但沒有展開鈕可點——使用者會看到「股價下限、波動上限」永久
 *     消失，而且沒有任何訊息說它們去哪了。這正是最不會有人回報的故障。
 *
 *     ⚠ 這一版沒有把任何欄位「藏起來不給用」：五個被六支既有 e2e 直接
 *       fill/click 的目標（#fMarket / #fMinScore / #fMaxDistAtr / #fLimit /
 *       #screenBtn）全部留在抽屜外，所以那六支測試一行都不必改。
 *       理由見 tests/quick-bar-unit.cjs 的 A5 段說明。
 *
 * v1.0.82（WB-20261209-S03 · 看盤工作台模組整合修正）
 *   · app.js（loadRecBasis）：改成只問自己那一檔。
 *     原本 `?preview=1&limit=200` 抓整本帳本再在前端線性掃一筆，
 *     而這個函式一次開頁會被呼叫 2～4 次（analyze 送出前先查一次，
 *     applyAnalyzeData 又被快取命中與網路成功各呼叫一次），
 *     實測同一檔一次進站就打了 4 次、每次 200 筆。
 *     改用後端既有的 `?symbol=…&limit=1`（server.js 的 listOpts 與
 *     picks-tracker 的 list 都是精確比對後才裁 limit），
 *     並補上「這檔查過了」(recBasisCache) 與「這檔正在查」
 *     (recBasisInflight) 兩層狀態，實測降為 1 次。
 *   · app.js（analyze）：補上請求序號 analyzeSeq。
 *     原本沒有任何守衛，遲到的回應會無條件覆蓋新資料。實測連續切
 *     5 檔（MSFT→NVDA→TSLA→META→AAPL）後 state.data.meta.symbol
 *     停在 META，而網址已是 #/detail/AAPL——標題、K 線、買入區間
 *     全部是中途那一檔的，且沒有任何錯誤訊息。
 *   · app.js（onDetail）：重複查詢的判斷來源從 state.data 改成
 *     activeSymbol。這是上一個症狀真正的根因：state.data 要請求回來
 *     才更新，快速切換時它一直是初始那一檔，於是「已經在看 AAPL 了」
 *     被誤判成立，最後一檔的請求根本沒發出去。原本以為是競態，
 *     但它其實是「請求沒發生」——比競態更難查，因為沒有任何痕跡。
 *   · app.js（validateInput）：多回一個 symbol 欄位（已正規化的代碼）。
 *     loadRecBasis 的快取鍵必須與 applyAnalyzeData 用的 meta.symbol
 *     一致，否則「0700」與「0700.HK」會被當成兩檔各查一次。
 *   · 必須升版：app.js 改了，而它是預快取資產。若不升版，既有使用者
 *     會繼續跑舊的 app.js（連 4 次帳本請求與 META 殘留都還在），
 *     但伺服器已經是新版——這種「前端舊、後端新」的錯配最難回報，
 *     因為使用者看到的症狀與我們修的東西完全對不上。
 *
 *     ⚠ 這一版**沒有**改任何 API 形狀：只把既有參數用得更精確
 *       （limit=200 → symbol=…&limit=1）。後端 /api/tracker 一直都
 *       支援 symbol 參數，不需要同步部署。
 *
 * v1.0.83（WB-20261209-S03 · 觀察名單：分組 ＋ 刪除確認）
 *   · 新增「組別」：items[].groupId ＋ 獨立的 groups[]。
 *   · 新增刪除確認對話框（.wt-confirm，role="dialog"）。
 *   · index.html / styles.css / watchlist.js 三者都改了 → 必須升版。
 *
 *   ── 為什麼要動資料格式，以及為什麼不能只改版本號 ──────────────
 *   觀察清單原本是扁平的 { items: [...] }（schemaVersion 1），而
 *   load() 在版本不符時是**拋錯**——那是對的（硬讀會寫壞資料），
 *   但升級不能走那條路：data/watchlist.json 裡是使用者的**真實清單**，
 *   直接拋錯等於整個觀察清單頁開不起來，而使用者只會看到
 *   「載入失敗」，資料其實一筆都沒壞。
 *   所以 v2 加了 MIGRATABLE_FROM = [1]：v1 → v2 自動遷移
 *   （items 原樣保留、每筆補 groupId: null、groups 補空陣列），
 *   而「比程式新的版本」（降版部署）仍然拋錯。
 *   **舊→新可升級、新→舊拒絕執行**，這兩個方向不能一起放寬：
 *   用舊程式寫回新格式，會把使用者的分組結構整批洗掉。
 *
 *   ── 這一版修掉的一個真實缺陷（值得記下來） ────────────────
 *   組別 id 原本是「名字剝掉非英數字 ＋ 毫秒後綴」。但組別名稱幾乎
 *   都是中文：「AI 晶片」與「AI 代工」剝完**都剩 `AI`**，同一毫秒
 *   建立就拿到同一個 id。症狀有兩層，都不報錯：
 *     ① 寫檔後重載，sanitizeGroups 依 id 去重 → 第二個組別直接消失；
 *     ② 在消失之前，grouped() 用 id 過濾，同一檔會同時出現在兩組裡。
 *   兩者正好命中「歸屬關係需正確儲存並正確顯示」這條驗收條件。
 *   現在改成「遞增序號（唯一性主要來源）＋ 名字雜湊（可追溯性）＋
 *   isTaken 檢查（防手改檔案）」三層，並用變異測試釘住：
 *   把實作退回樸素版本，單元測試的 L4/L5/L24 三項立刻變紅。
 *
 *   ── 兩條不可退讓的資料完整性規則（寫在程式裡也寫在測試裡） ──
 *   ① **刪除組別不可以刪掉裡面的股票**。使用者按的是「刪除組別」，
 *      不是「刪除裡面 20 檔」。removeGroup 把 groupId 降級為 null 並
 *      回傳 movedToUngrouped，介面才能明確說「N 檔已移至未分組」——
 *      沒有這句話，使用者永遠不敢整理自己的清單。
 *   ② **懸空的 groupId 要降級，不能留著**。指向不存在的組別時，
 *      該檔在每個組別裡都對不到 → 從畫面上消失，但檔案裡還在。
 *      那比刪掉更難查。sanitizeItems 一律把它降為 null（未分組）。
 *
 *   ⚠ 四模組契約不變：SA.watchlist.items() 的形狀**只增不改**。
 *     pulse.js（左欄常駐）、cockpit.js（工作台卡片）、home.js（首頁
 *     清單）、tracker.js（加入狀態）都直接讀 items[].symbol / name /
 *     fromPick / addedAt。分組只是多一個 groupId 欄位，不重塑 items。
 *     若為了分組去改 items 的形狀，四個模組會同時壞掉，而且症狀各異
 *     ——左欄空白、首頁清單消失、推介頁按鈕狀態錯亂。
 * v1.0.84（Q4 · 篩選頁三頁籤重構：候選結果／環境與漏斗／推介追蹤）
 *   · 標籤列換成規格 Q4 的三個：`候選結果` / `環境與漏斗` / `推介追蹤`。
 *   · 跳空突破候選不再是標籤，降級為「候選結果」底部的摺疊區
 *     （#scVcpFold > #panel-sc-vcp），展開才掃描。
 *   · 推介追蹤從獨立容器 #viewTracker 收成第三個標籤
 *     （#panel-sc-tracker > #trackerRoot）。
 *   · 兩組「同區其他頁」子頁膠囊（.seg-nav）一併移除：標籤列已涵蓋全部。
 *   · 舊路由 #/vcp 與 #/tracker 都轉址到 #/screen?tab=…，一個都沒斷。
 *   · index.html / styles.css / screen.js / common.js / tracker.js 皆變動
 *     → 必須升版，否則既有使用者會繼續跑舊殼（舊殼只有三個舊標籤，
 *       點不到推介追蹤，也找不到候選池）。
 *
 *   ── 為什麼候選池是「摺疊」而不是「刪除」 ──────────────────
 *   它與候選結果不是同一份資料：結果表是 /api/screen 的一次篩選
 *   （毫秒級），候選池是 500 檔 × 5 年日線的獨立掃描（1–2 分鐘）。
 *   兩者不能互換，刪掉就是刪功能。但把它留在標籤列上，等於讓
 *   「只想看今日名單」的人每次都要面對一個 1–2 分鐘的入口。
 *   摺疊是唯一同時滿足「不刪功能」與「3 個標籤」的解法。
 *
 *   ── 為什麼摺疊區預設收起，而不是展開但延後載入 ────────────
 *   展開的摺疊區在視覺上仍佔一大塊高度，而且使用者會預期「展開的
 *   東西就是已經載入的東西」。收起時它只佔 52px（一行 summary），
 *   展開才觸發 SA._vcpEnter()——語意與行為一致，不必解釋。
 *
 *   ── 舊連結的兩種落點（都驗過，見 tests/e2e-screen-tabs.cjs） ──
 *   #/vcp     → #/screen?tab=vcp     → 候選結果 ＋ 自動展開候選池
 *   #/tracker → #/screen?tab=tracker → 推介追蹤標籤
 *   前者刻意不直接轉到 #/screen：使用者點的是「我要看跳空突破候選」，
 *   只把他丟到候選結果、要他自己在頁尾找摺疊區，舊連結等於半失效。
 *
 *   ── 這一版動到的驗收契約（不是「改測試讓它變綠」） ──────────
 *   · e2e-screen-tabs：標籤鍵 results,cond,tracker、標籤文字、
 *     #/vcp 的落點改成 results + foldOpen、新增 #/tracker 轉址段。
 *   · e2e-vcp：activeTab 由 'vcp' 改 'results'，並加驗摺疊區已展開。
 *   · e2e-tracker：容器 #viewTracker → #panel-sc-tracker，
 *     子頁膠囊斷言改成「標籤選中」斷言。
 *   · e2e-macro：tracker 入口計數由 a[href="#/tracker"] 改成
 *     [data-sctab="tracker"]（站內已不再產生舊連結）。
 *   · verify-blocks：viewScreen 8/3 → 11/3，移除 viewTracker 那行。
 *     總數 43 不變——原本記在 viewTracker 的 3 個 H2 只是換一行記，
 *     任何一張卡被刪，總數一樣會掉。
 *
 * ============================================================ */
/**
 * v1.0.85（WB-20261210-02 · 測試版破版與狀態 Bug 修復：可重現的七項）
 *   · 主圖「現價」pill 被畫布右緣切掉（`現價 132.8` 少一位）：padR 只按
 *     刻度字算寬，pill 走 10px mono 比刻度更寬 → padR 把 pill 寬度也納入下限。
 *   · 左欄收窄時「◎AI 分析」放不進 44px（scrollWidth 48 > clientWidth 42），
 *     置中後兩側各被切 3px → 收窄態只留圖示，完整名稱留在 title。
 *   · 中性狀態（「中性觀望 / 繼續追蹤」）標題沿用色條的 --accent，
 *     白底對比僅 1.35:1 → 標題改用 --text-2（≈5.9:1），色條不變。
 *   · 港股代碼打到一半（`2015.` / `2015.H`）被判「格式無法辨識」，
 *     中間還可能短暫標成美股 → 改成「識別為港股，完整代碼 2015.HK」。
 *   · 換標的後 `#subAnchors` 殘留上一檔的卡片標題 → 資料落地即重建錨點。
 *   · `/api/index-confluence` 被 digest / home / pulse 各打一次（首頁 3 個請求，
 *     還可能拿到不同快照讓同一屏出現兩個結論）→ 新增 SA.apiCached 去重＋
 *     15 秒 TTL，三支改走同一份。
 *   · `#macroChartsBadge` 沒有人寫入，永遠顯示「—」→ 改為「N 張 · 快照日」，
 *     取數失敗顯示「暫無資料」。
 *   · 「資料限制說明」的 `**粗體**` 原樣印出 → 先 esc 再轉 <strong>。
 *   · `#/screen` 15 欄表在 1440 溢出 580px 卻無「可橫捲」線索 → 右緣漸層
 *     （local/scroll 兩層，捲到底自動消失）＋常駐捲軸；首欄 sticky 不動。
 *
 *   ── 這一版**沒有**動到的三項（屬 demo/feedback 分支 v1.0.91 的標題列）──
 *   · 股票名標題被擠成直排、標的膠囊重複累積、元件評分浮鈕遮擋：
 *     main 6dc55a2 沒有「股票名標題列」與「期間升跌幅膠囊」這兩段程式，
 *     症狀在此樹不存在；修法已寫進交回的報告，等 demo 併回 main 再套。
 *
 *   ── 契約不動 ────────────────────────────────────────────
 *   · 未增刪任何 `<h2>/<h3>`（verify-blocks 維持 43/20 = 63）。
 *   · SA.watchlist / 四模組 items 形狀不變；本版只加一支唯讀 SA.apiCached。
 *
 * v1.0.81（D20261209 · Demo 回饋四項修正）
 *   · app.js：主圖圖層預設由 5 層降為 2 層（ma 均線 ＋ levels 支撐壓力），
 *     vp 籌碼／fvg 缺口／trend 轉折改為按需開啟。
 *     為什麼必須修：預設全開是第一眼最擠的狀態，而圖層面板預設收合，
 *     要「精練」得先找到面板才關得掉 —— 使用者回饋原話是「圖層太亂」。
 *   · pulse.js：上欄膠囊改由前端 DISPLAY_ORDER 排序（ES→NQ→YM→SOX→VIX）。
 *     不動 lib/cross-market.js 的 ORDER —— 那是評分迭代與共振平均的
 *     計算順序，為版面去改會把顯示偏好滲進計算語意。
 *   · cockpit.js：點右欄股指改導向 #/predict。原本導向 #/home，而
 *     #homeKline 住在 #viewChart 內，showView 會把它連父容器一起隱藏，
 *     於是「點了有導航、圖卻不出現」，且 console 完全乾淨。
 *   · index.html：分頁副標「指數與寬度」→「指數共振與環境」（該分頁
 *     本來就只有共振與溫度計，沒有寬度）；圖層計數靜態初值 5 → 2。
 *   · 必須升版：app.js／pulse.js／cockpit.js／index.html 四個都在
 *     SHELL_ASSETS（cockpit.js 自 v1.0.64 起）。不升版的話，已安裝的
 *     使用者會繼續拿到「5 層全開、VIX 排第一、點股指沒反應」的舊殼 ——
 *     這正是「改了卻看不到變化」的原因：ASSET_CACHE 是 cache-first，
 *     有快取就直接回，背景更新那一份要等下一次載入才生效。
 * ============================================================ */
/* ──────────────────────────────────────────────────────────────
 * v1.0.82（D20261209 · 修正「升版後仍要重整兩次」）
 *
 * v1.0.81 把四項修正推上去了，但使用者回報「我見不到有變化」。
 * 追下去發現不是快取沒清，是**啟用時機**：舊 SW 還在控制頁面時，新版
 * 安裝完會停在 waiting，等所有 client 關閉才接手。使用者的那一次 F5
 * 拿到的仍是「舊 SW 從舊 ASSET_CACHE 回的舊殼」，於是畫面上什麼都沒變。
 *
 * 修法在 app.js 的 registerServiceWorker()：
 *   · 偵測 state==='installed' 且有既存 controller → 立即 skipWaiting
 *   · 監聽 controllerchange → 重載一次（用旗標防迴圈）
 *   · 首次安裝（無 controller）不重載，避免無謂閃爍
 *   · 每次啟動呼叫 reg.update()，長期開著的分頁也能收到更新
 *
 * ⚠ 這次升版是必要的：app.js 本身就在 SHELL_ASSETS 裡。若不升，
 *   使用者永遠拿不到「會自動接管」的那一份 app.js —— 修法被自己
 *   要修的快取擋住，這種情況只能靠升版破局。
 * ============================================================ */
/* ──────────────────────────────────────────────────────────────
 * v1.0.83（D20261209 · 回饋 #4 首頁順序 ＋ #3 指數代碼）
 *
 * ① #daily-digest 從「主視圖之上」搬進 #homeNews 內、所有 panel 之後。
 *    原本在 #viewHome 之前（y=146），把新聞推到 y=687 —— 第一屏幾乎
 *    只剩「四大股指共振」，而使用者最想先知道的「今天發生什麼事」
 *    要滑下去才看得到。搬完：新聞 y=386 → 擇要 y=1337。
 *    CHART 態（點左欄看 K 線）會把 #homeNews 整塊 hidden，擇要跟著收，
 *    不會殘留在圖下方多佔 353px。
 *
 * ② /api/analyze 放寬 symbol 校驗，接受 ^ 前綴的指數代碼。
 *    舊版 normalizeSymbol 的字符集都不含 ^，^VIX／^GSPC／^IXIC 全被判
 *    INVALID_FORMAT，首頁四大股指「點進去看圖」因此無路可走。
 *    前端 app.js 的 validateInput 也同步放寬（IDX_RE）—— 只改後端的話
 *    使用者打完 ^VIX 就被前端判紅，連送出都按不下去。
 *
 *    附帶修一個更危險的陷阱：裸輸入 VIX（無 ^）會被 yahoo.search 模糊
 *    匹配到 UVXY（ProShares 2 倍做多 VIX 期貨 ETF），那是每日重設的
 *    槓桿產品、長期必然衰減，與 ^VIX 現貨指數完全不同。因為它不報錯，
 *    使用者看到一張有價格有指標的圖，不會知道自己看錯了東西。
 *    現在加了 IDX_ALIAS 白名單：輸入是知名指數裸名 且 匹配結果是 ETF
 *    時，改指到正確的 ^ 代碼，並在 fuzzyMatchNote 說明清楚。
 *
 * ⚠ 必須升版：app.js 與 index.html 都在 SHELL_ASSETS。
 * ============================================================ */
/* ──────────────────────────────────────────────────────────────
 * v1.0.84（D20261209 · 主圖合一，回饋 #1 / #3 / #14）
 *
 * 首頁四大股指點了「沒有反應」的真正原因，不是事件沒綁，是**綁錯地方**。
 * 舊版點指數列走 `SA.navigate('#/predict')` ＋ `homeKline.selectKey(key)`，
 * 實測結果（Playwright 量測 #/predict）：
 *     #cockpitChart  y=136 高 355   ← 個股主圖還在（空的或上一檔）
 *     #homeKline     y=773 高 541   ← 指數圖被推到下面去畫
 * 也就是說頁面同時掛著兩張獨立的 K 線圖，使用者點完之後視線所在的
 * 第一張圖完全沒變，結論自然是「點了沒反應」。
 *
 * 現在改成走既有的 `#/detail/<指數代碼>` 路由，直接在原主圖位置換內容：
 *     hash        #/detail/^GSPC
 *     homeKlineH  0        ← 不再疊第二張圖
 *     ckChartH    355      ← 主圖高度不變，內容換掉
 *     chartPixels 9415     ← 確實畫出東西
 *
 * 前置條件是 v1.0.83 那一步：/api/analyze 放行 ^ 前綴，現貨指數的
 * 回傳與個股同構（meta / series.daily / levels / pred / verdict 都在），
 * 所以可以直接餵給 drawChart()。先前判定「payload 不足以餵主圖」是錯的。
 *
 * 另一併把 cockpit.js 的 INDICES 從期貨（ES=F／NQ=F／YM=F）換成現貨
 * （^GSPC／^NDX／^DJI）。原因很實在：期貨代碼能餵 /api/quote 卻餵不了
 * /api/analyze，兩條資料源不可能合一；換成現貨之後同一個 symbol 兩邊
 * 都能用。列名也跟著把「期貨」拿掉，不冒充。
 *
 * 麵包屑新增「指數詳情」分支（app.js: detailCrumbText）：
 * 從「標普 500」那一列點進去，若麵包屑還寫「^GSPC　個股詳情」，
 * 就是畫面上的字在否認畫面做的事。
 *
 * ⚠ 必須升版：cockpit.js 與 app.js 都在 SHELL_ASSETS。
 *   少了這一步，使用者點下去拿到的仍是舊 cockpit.js —— 而舊版正是
 *   那個「點了沒反應」的版本，於是「修好了」與「沒修」在瀏覽器裡
 *   長得一模一樣。
 * ============================================================ */
/* ──────────────────────────────────────────────────────────────
 * v1.0.85（D20261209 · 回饋 #18 期間升跌幅 ＋ #16 標題改股票名）
 *
 * ① #18「股票升跌應該添加一週、一個月、三個月、一年的升跌幅」
 *    標題區新增 #chgPeriods：1週／1月／3月／1年 四組漲跌百分比。
 *
 *    算法在 app.js 的 renderPeriodChanges()，用**交易日根數**
 *    （5/21/63/252）而不是日曆天。理由：series.daily 一根一交易日，
 *    用日曆天回推會撞到週末與長假，同一檔股票在不同日子算出不同的
 *    「一個月漲幅」，而使用者以為那是同一個指標。
 *
 *    樣本不足以覆蓋某個期間時明說「樣本不足（需 N 個交易日）」
 *    而不拿「有資料的最長區間」冒充一年 —— 新股上市未滿一年時，
 *    寧可那一格空白，也不要給一個看起來正常的錯數字。
 *
 * ② #16「價格與技術位標題應該改為股票名稱」
 *    h2 從寫死的功能名改為由 renderChartTitle() 填股票名，
 *    功能名降級成旁邊的小字，代碼也放小字（可複製、可核對，
 *    但不與名稱搶）。名稱與代碼相同時只顯示一次，避免
 *    「^SOX  ^SOX」這種明顯壞掉的樣子。
 *
 * ⚠ 必須升版：index.html / styles.css / app.js 三者都在 SHELL_ASSETS。
 *   只升前面任一個而漏掉 app.js 的話，會出現「標題有 span 但沒人填」
 *   ——畫面停在靜態的「價格走勢與技術位」，看起來像沒改。
 * ============================================================ */
/* ──────────────────────────────────────────────────────────────
 * v1.0.86（D20261209 · 回饋 #21 消息層）
 *
 * 「還應該有消息層，將重要的新聞消息提示出來」
 *
 * K 線圖新增「消息」圖層：把新聞的日期標在對應那一根 K 線的上方。
 * 紅點＝重要（tier 1），灰藍點＝一般（tier 2）。畫在最高價之上、
 * 用一條細引線連回去 —— 疊在實體上會遮住開高低收。
 *
 * ── 三個「為什麼」────────────────────────────────────────────
 *
 * ① 為什麼新聞對到「之前最近」那一根，而不是之後
 *    新聞多半在盤後發布。它影響的是隔天的走勢，但事件本身發生在
 *    當天收盤後。標在當天（它真的發生的那天）比標在隔天誠實。
 *    對不到任何一根（早於顯示區間）就寧可不畫 —— 畫錯位置比不畫
 *    更糟，使用者會以為那則新聞造成了那天的大跌。
 *
 * ② 為什麼要另外打一支 API 而不是塞進 /api/analyze
 *    analyze 是技術分析的答覆，塞新聞會讓它變胖；而且兩者快取週期
 *    不同（分析 5 分鐘、新聞 10 分鐘）。但請求本身被大幅收窄：
 *    bodies=0（不抓正文）、mode=rule（不叫 LLM）、days=30&limit=30。
 *    實測 AAPL：10 則／約 4 秒 → 29 則／0.23 秒。圖層只讀時間與
 *    標題，那 4 秒裡有 3.7 秒是在抓我們一個字都不會用的東西。
 *
 * ③ 為什麼基礎層快取命中的那條路徑也要畫
 *    新聞是非同步回來的，回來時 state.data 沒變、快取 key 也沒變，
 *    drawChart() 會走早退分支。若只在重建基礎層時畫，開圖層後第一次
 *    看起來正常，但重新整理、或切回同一檔（命中快取）時消息點會
 *    整批消失，而圖層按鈕還是亮的。這是本輪唯一一個「看起來好了卻
 *    其實有洞」的地方，所以在早退分支裡也補了 drawNewsLayer()。
 *
 * 設定上的兩個決定：
 *   • 預設關閉 —— 不開啟就不發請求。
 *   • 加入 MODE_EXEMPT —— 切模式不得動它。消息層回答「這檔最近發生
 *     什麼事」，與操作週期無關；若讓模式控制，切模式會反覆重打 API，
 *     而且會在最需要警覺的時候把上週的重大新聞清掉。
 *
 * ⚠ 必須升版：app.js 與 index.html 都在 SHELL_ASSETS。
 *   漏掉這一步，使用者拿到的仍是舊 app.js —— 按鈕在、函式不在，
 *   點下去毫無反應，而且 console 乾淨得像沒事一樣。
 * ============================================================ */
/* ──────────────────────────────────────────────────────────────
 * v1.0.86 附帶：兩個「放在錯地方」的修正
 *
 * ① 搜尋欄搬到圖表標題列（回饋 #19 的正確落點）
 *    使用者原話：「在**圖表標題處**放搜尋欄，需要可以提示股票那種」。
 *    前一版搬進左側工具欄的「查詢」槽，但工具欄預設收窄（56px）、
 *    槽位在收窄時 display:none —— 搜尋框在 1181px 以上寬高都是 0，
 *    #symbolInput 也被一起搬走，等於把「換一檔」的唯一入口封死。
 *    e2e-merged-chart 卡在「找不到 #symbolInput」就是這件事。
 *    現在放在 .chart-title-row 最前面：1528px 一行放得下（用了 948/1041），
 *    更窄時 flex-wrap 自然換行，不擠壞任何既有元素。
 *
 * ② 手機版圖例還原成獨立區塊（回饋 #12 的回歸）
 *    #12 把圖例疊進畫布左下角，桌面正確；但 390px 時
 *    圖例 320×71 落在畫布 y 2059–2431 之內，正好蓋住最後幾根 K 線。
 *    媒體查詢把它還原成 b4ac694 之前的「畫布下方一整塊」。
 *
 * ③ 「補充意見」恢復可見（使用者明確要求）
 *    兩個原因讓它看起來被刪掉了：
 *      · 輸入框原本 display:none，要先按好／普通／不好才出現 →
 *        開啟面板只看到三顆鈕，合理推論「功能不見了」
 *      · 送出後 marks 清空並重繪 → 剛寫的字從畫面消失，
 *        只剩底部筆數 +1，更加坐實「寫了也沒存」
 *    現在：欄位一律可見（虛線邊、不搶視覺）、只留言不評分也能送出、
 *    送出後以「已送出」唯讀區塊保留內容（不回填輸入框，避免重複送出）。
 *    demo-feedback.js 由伺服器注入、不在 SHELL_ASSETS，
 *    但它改了之後行為才會正確，所以與本次一起升版以保持一致。
 *
 * ============================================================
 * v1.0.86 → v1.0.87（回饋 #17 / #27 / #31 / #32）
 * ============================================================
 *   · #17/#27/#15「子分頁放到標題那里去，不要擋著我看」
 *       → 沒有搬 DOM（搬進卡片會讓 #panel-decision 失去控制器，
 *         且違反 verify-subtabs 的「分頁列在報價卡下方」斷言），
 *         改為把分頁列壓成單行：68 → 39px。
 *   · #27「上層已經鎖死了，顯示出來效果很差」
 *       → #subAnchors 從第二條 sticky 列改為 static（跟著內容捲走）。
 *         它只是目錄，看一次就夠，不需要一路釘著。
 *         連帶修好一個被這個改動揭露的既有缺陷：錨點高亮從來沒亮過
 *         （見 app.js syncAnchorActive 的說明，IntersectionObserver
 *         的窄帶會整段跳過卡片）。
 *   · #31「可不可以做一個可以收縮的按鍵」
 *       → 脈動條加上收合鍵，狀態存 localStorage。
 *   · #32「電腦版的整體比例可收縮，字體細一些」
 *       → 桌面 body 15→14px、行高 1.55→1.5、控制項各收 2~5px。
 *
 *   固定帶（topbar + 脈動 + 分頁列）實測：
 *     276px → 202px（−27%），脈動收合後 132px（−52%）
 *
 *   styles.css / app.js / index.html / pulse.js 都在 SHELL_ASSETS，
 *   cache-first，不升版這些改動一律不會生效。
 * ============================================================ */

/* ============================================================
 * v1.0.88 → v1.0.89（回饋：縮放／大小時間選擇／左右拖拉）
 * ============================================================
 *   使用者三項需求，實測後只有一項真的缺：
 *
 *   ── ① 「能縮放」→ 已經可以，不必改 ──────────────────────────
 *     1528×742 實測：按兩次 ＋ 之後
 *       zoomLabel  第 1–250 根 → 第 58–194 根
 *       geom       viewCount 250 → 137
 *     滾輪、＋－、左鍵拖曳平移、雙指縮放、重設全部都在。
 *
 *   ── ② 「有大小時間可選」→ 日／週／小時已存在 ────────────────
 *     #rangeGroup 有 3m/6m/1y/2y/5y，.tf-group 有 日線/週線/小時。
 *     實測切「小時」→ 按鈕 active、載入 145 根。
 *     真正缺的是「指定某一天」—— 那屬於下鑽，不在本版。
 *
 *   ── ③ 「能左右拖拉」→ 確實缺，本版補上（#chartNav）──────────
 *     原本只有 ←／→ 按鈕與滾輪，沒有任何地方告訴你
 *     「現在看的這段在整段歷史的哪個位置」。
 *     新增 public/chart-nav.js + #chartNav 迷你導覽條：
 *
 *       · 全歷史收盤折線壓成一條 34px 縮圖
 *       · 帶狀區 = 目前可見範圍，帶外壓暗
 *       · 拖左／右把手 → 縮放（viewCount 變）
 *       · 拖帶狀中間   → 平移（viewStart 變）
 *       · 點空白處     → 把該處置中
 *
 *     手把視覺 6px、命中區 14px —— 6px 的目標對滑鼠太苛刻，
 *     這種「差幾 px 抓不到」的手感問題使用者不會回報，只會放棄。
 *
 *   ── 單向資料流（避免拖曳抖動）────────────────────────────────
 *     app.js → updateZoomUi() → SA.chartNav.update()   只推資料
 *     SA.chartNav → onChange(start,count) → state.view  只回報意圖
 *     兩邊都不直接改對方的繪製狀態。若雙向互寫，拖曳時
 *     viewStart 會被兩邊輪流覆蓋，畫面會抖。
 *
 *   ── 手機（≤820px）完全不顯示 ────────────────────────────────
 *     CSS display:none（不是 visibility:hidden，後者仍佔 34px 高度）。
 *     JS 也守衛：canvas 寬度為 0 就跳過繪製，不在隱藏容器上空轉。
 *
 *   新增檔案 /chart-nav.js 已進 SHELL_ASSETS（cache-first，不升版不生效）。
 * ============================================================
 * v1.0.87 → v1.0.88（回饋 #33「整個版面能不能做到和參考站一樣」）
 * ============================================================
 *   參考站（aastocks 互動圖表）自動化取不到 —— 四種方式都只拿到
 *   4,160 字元的空骨架、0 個 canvas/svg，頁面停在「請輸入股票代號」。
 *   所以這一版不是「複製那個版面」，而是先把**實測到的兩個壞掉的
 *   地方**修好，再讓主圖真正成為版面主角。
 *
 *   ── 缺陷① 錯誤訊息跑到 492px 之外（真的是壞的）──────────────
 *     cockpit 只把 #searchForm 搬進圖表標題列，#searchHint 是它的
 *     兄弟節點，被留在下艙。app.js 的驗證靠 id 寫入，所以紅字照樣
 *     寫得進去、不報錯，只是寫在離輸入框 492px 的地方，還被裁掉。
 *     修法：提示行跟著表單搬進 .search-field，用絕對定位當浮層。
 *     ⚠ 選擇器刻意不掛類別 —— app.js:8032 每次都整條重寫 className，
 *       掛了也會被抹掉（實測會讓圖表頭 30 → 94px）。
 *
 *   ── 缺陷② 下艙的固定內容吃掉全部空間 ─────────────────────────
 *     1528×742（使用者實測的視窗尺寸，見 feedback.viewport）：
 *       下艙 161px ＝ 圖例卡 89px + 查詢卡 63px + 真內容 −23px
 *     #ckChartNotes 89px 裡只有一行 18px 的圖例，其餘 6 個子節點
 *     全是 display:none；#searchCard 更是完全空的（表單與提示都被
 *     搬走，chips 在 detail 模式本就隱藏），卻仍付 34px 的卡片成本。
 *     修法：圖例卡收成 57px、detail 模式收掉空查詢卡。
 *     結果：真內容可見高度 −23px → 82px，等於多掃出 105px。
 *
 *   ── 版面比例（1440×900）────────────────────────────────────
 *       split 預設 60 → 68（含舊值遷移，見 cockpit.js）
 *       畫布 307 → 365px、主圖區 429 → 487px
 *       標題列 58 → 30px（期間升跌幅不再折行）
 *
 *   styles.css / cockpit.js 都在 SHELL_ASSETS，cache-first，
 *   不升版這些改動一律不會生效。
 * ============================================================ */

/* ============================================================
 * v1.0.89 → v1.0.90（回饋 #12 圖例回歸）
 * ============================================================
 *   #12「圖例應該放到價格走勢和技術位互動圖表中」在 v1.0.80 修過，
 *   但 v1.0.75 建立看盤工作台的 cockpit.js 把它又搬回了下艙 ——
 *   noteIds 清單裡混進了 'chartLegend'：
 *
 *     var noteIds = ['chartLegend', 'trendStats', 'peakStats',
 *                    'troughStats', 'researchDigest', 'chartInfoBar'];
 *
 *   統計類節點（趨勢／波段高低／研究摘要／資訊條）搬到下艙是對的，
 *   它們是「看完圖再讀」的補充。圖例不是 —— 圖例是解碼器，
 *   必須在看圖的當下就在視線裡。混在一起搬，就變成要往下捲才看得到
 *   顏色代表什麼。
 *
 *   ── 為什麼當時沒人發現 ────────────────────────────────────
 *     節點還在、文字還在、console 完全乾淨，只是位置錯了。
 *     而 styles.css 裡那條 `.chart-wrap .chart-legend{position:absolute}`
 *     因為節點已被搬走，成了永不生效的死規則，也沒有任何警告。
 *     index.html 的註解甚至還寫著「圖例移進畫布容器（回饋 #12）」，
 *     文件說做了、程式沒做 —— 這是本專案最貴的一類債。
 *
 *   ── 修法與兩難 ────────────────────────────────────────────
 *     最直覺的修法是 position:absolute 疊回畫布左下角。那確實
 *     「在圖表裡」（#12），但 723×18px 的圖例疊在 1041×219px 的
 *     畫布上，正是 #15／#17「這個圖層會擋住我視線」抱怨的事。
 *     兩條回饋直接衝突。
 *
 *     解法：在 .chart-wrap 內、畫布**下方**，與導覽條**同一列**：
 *       · 在圖表卡片內        → 滿足 #12
 *       · 不覆蓋畫布          → 滿足 #15／#17
 *       · 與 #chartNav 同列   → 只付 max(34,18)=34px，不是 34+18
 *
 *   ── 量到的代價（第一次修錯了）──────────────────────────────
 *     把圖例搬到畫布下方時畫布掉了 219 → 200px。原因是下艙的
 *     .ck-notes 仍保住 161px 的固定高度，多的 15px 只能由畫布付。
 *     改成同列後回到 218px（差 1px 是 34px 帶狀的取整）。
 *
 *     四個桌面視窗實測（畫布／圖例／導覽條／重疊／錯誤數）：
 *       1528×742  218  635×36  396  false false  0
 *       1440×900  325  583×36  363  false false  0
 *       1366×768  219  539×36  336  false false  0
 *       1181×742  178  429×36  269  false false  0
 *     手機 390×844：圖例 336×65 在畫布下方，主圖 372px 不變。
 *
 *   ── 新增契約測試 tests/e2e-legend-position.cjs ──────────────
 *     44 條幾何斷言（① 在 .chart-wrap 內且不在 #cockpitDock
 *     ② 與畫布／導覽條不重疊 ③ scrollHeight ≤ clientHeight 未被裁切）。
 *     反向驗證：把 'chartLegend' 放回 noteIds → 12 條轉紅，
 *     訊息為「仍在下艙 #cockpitDock」＋「0×0」。
 *
 *   ── 但我自己製造了兩個新 bug，都在第一輪測試之外 ─────────────
 *
 *     ① 821–1180px 圖例壓在導覽條上（漏測區間）
 *        cockpit 在 min-width:1181px 才啟動。我只改了
 *        body.is-cockpit 下的樣式，於是 821–1180px 仍是
 *        「桌面版 + 舊的 position:absolute; bottom:4px」。
 *        舊規則在只有畫布的容器裡貼的是畫布左下角；
 *        我把 34px 導覽條放進同一容器後，它貼的就是導覽條。
 *          1180px  legend y1305–1326  nav y1296–1330
 *          1100px  legend y1380–1421  nav y1391–1425
 *          1000px  y1369–1411 / 1381–1415
 *           900px  y1501–1542 / 1512–1546
 *           821px  y1501–1542 / 1512–1546
 *        五個寬度全中，console 乾淨、既有斷言全綠 ——
 *        導覽條只是被蓋住，仍「存在、有尺寸、有畫出像素」。
 *
 *        為什麼漏掉：我測了 1181／1366／1440／1528（工作台開）
 *        和 390／820（手機），剛好空出中間這段。
 *        「只在某個寬度區間壞掉」的 bug，看頭尾兩種狀態看不出來。
 *        修法：把「靜態圖例 + 與導覽條同列」從 body.is-cockpit
 *        專屬提升為 @media (min-width:821px) 通用。
 *
 *     ② 圖例上的均線開關整個按不動（#28 回歸）
 *        我把舊絕對定位規則的 pointer-events:none 一起抄了過來。
 *        但 app.js 的 bindLegendMa() 用事件委派，監聽器掛在
 *        #chartLegend 本身 —— 父層 none 就讓點擊穿透到 .chart-foot。
 *        圖例看起來仍是可按鈕（cursor:pointer 在、灰階樣式在），
 *        按下去毫無反應，console 一句話都不說。
 *        實測 1440px 八個項目全 MISS、top=DIV.chart-foot。
 *        改回 auto 後 1440／1180／1000 的 MA5 都真的
 *        `is-off` → 已啟用。
 *
 *     兩者都補進契約測試（91 條）：
 *       中間帶 1180／1100／1000／900／821 各 7 條
 *       可操作性 1528／1180／1000 各 4 條（含「點下去狀態真的變了」）
 *     反向驗證：拿掉 @media 區塊 → 18 條轉紅，命中對象顯示
 *     CANVAS. / DIV.chart-wrap，證明點擊真的打到畫布去了。
 *
 *   cockpit.js / index.html / styles.css 都在 SHELL_ASSETS，
 *   cache-first，不升版這些改動一律不會生效。
 * ============================================================ */

/* ============================================================
 * v1.0.90 → v1.0.91（回饋 #9「標題沒有對齊內容」）
 * ============================================================
 *   原文：#9，comp=screenResult，page=/screen?tab=vcp，1528×742。
 *
 *   ── 先修正一個我自己的誤判 ────────────────────────────────
 *     我原本以為 #9 是「選股表格 1618px 在 1528px 視窗水平溢出」。
 *     實測後發現那是另一件事，而且**不是 bug**：
 *       .screen-table 1613px，被關在 .table-wrap（1038px，
 *       overflow-x:auto）裡，docW == winW == 1528。
 *     也就是頁面本身沒有溢出，表格是在自己的容器裡橫向滾動。
 *     （那 575px 的滾動區確實讓右側「行動建議／技術面／按鈕」
 *      在視野外，但那是 15 欄表格的取捨，不是 #9 說的。）
 *
 *   ── 真正的 #9：欄頭比下面的數字往左偏 3px ──────────────────
 *     .screen-table th 內含 <span class="sort-ind">，原本寫
 *     `margin-left: 3px`。未被排序的欄位裡那個 span 是**空的**，
 *     但空的行內元素配上 margin-left 仍然佔 3px 橫向空間：
 *
 *       被排序欄   箭頭 10.8px 有 ▼   → 欄頭右緣 = 資料右緣  Δ 0
 *       未排序欄   箭頭 0px + margin 3 → 欄頭右緣比資料多 3px
 *
 *     實測（修正前，1528×742）：
 *       綜合評分 ▼  sorted=Y  siW=10.8  ΔR=0
 *       現價        sorted=n  siW=  0   ΔR=3
 *       漲跌／技術評分／距買區／波動／盈虧比／見底／型態  全部 ΔR=3
 *     10 個數值欄裡 8 個偏 3px，只有當前列是準的。
 *
 *   ── 而且它會動 ────────────────────────────────────────────
 *     點欄頭改排序後：綜合評分 0→3px、現價 3→0px。
 *     偏移**跟著排序搬家**。使用者每點一次排序，就有兩欄在原地跳。
 *     3px 太小、console 太安靜，很容易被歸因成「我是不是看錯了」。
 *
 *   ── 修法 ──────────────────────────────────────────────────
 *     .sort-ind { display:inline-block; width:1em; text-align:center }
 *     箭頭有無都佔同樣寬度 → 欄頭右緣恆等於資料右緣，切換不位移。
 *     1em ≈ 12.5px 比原本 10.8px 略寬，但那是**看不見的空白**，
 *     換來的是「排序時不抖」。
 *
 *   ── 新增 tests/e2e-screen-align.cjs（38 條）────────────────
 *     量「文字墨水」而不是元素盒：th 與 td 的 padding 相同
 *     （都是 9px），盒子邊界天生就齊 —— 量盒子的斷言永遠是綠的。
 *     只有 Range.getClientRects() 抓得到文字真正的右緣。
 *
 *     反向驗證：把 margin-left:3px 改回去 → 9 條轉紅，訊息列出
 *     8 個欄位各 Δ3px，以及「綜合評分 0→3px、現價 ▼ 3→0px」。
 *
 *     ⚠ 負向驗證時抓到我自己寫的假通過：第一版用 innerText 當欄位
 *       key，而被排序的欄 innerText 多了「▼」，切換後對不上就
 *       靜默跳過 —— 於是「切換排序不位移」那條在 bug 存在時仍是綠的。
 *       改用 data-sort 當 key，並加一條「每一欄都有被比對到」的斷言。
 *
 *   styles.css 在 SHELL_ASSETS，cache-first，
 *   不升版這個改動一律不會生效。
 * ============================================================ */

/* ============================================================
 * v1.0.92 —— 分鐘級盤中（5 分 / 15 分 / 30 分）
 * ============================================================
 *
 * ── 需求 ────────────────────────────────────────────────────
 *   使用者要求補上比小時線更細的盤中粒度。後端與前端都做了，
 *   但兩邊的「可用區間」不是同一組 —— 這是刻意的。
 *
 * ── 上游硬限制（實測 AAPL，2026-12-10）──────────────────────
 *     interval   1d      5d      1mo      3mo
 *     ─────────────────────────────────────────
 *     1m         391    1951    422 ✗    422 ✗
 *     5m          79     391    1604     422 ✗
 *     15m         27     131     536     422 ✗
 *     30m         14      66     269     422 ✗
 *     60m          8      36     145     445
 *
 *   所以 1m 只給 1天/5天，其餘給 1天/5天/1個月。這張表變成
 *   lib/kline.js 的 INTRADAY_SUPPORTED 逐字照抄 —— 不是估算。
 *
 * ── 為什麼後端要有白名單，而不是「不認得就退回日線」────────
 *   退回日線會回一份**看起來很正常**的日 K，但回傳的 interval
 *   欄位會誠實地寫 '1d'。前端若只信「我請求了 5m」，就會把日 K
 *   當成 5 分 K 畫出來，而 X 軸、提示框、狀態列全部照 state.tf
 *   顯示 —— 四處一致地錯。現在後端對 1m+i1mo、5m+i3mo 這類組合
 *   直接回 BAD_RANGE，對 7m 這種不存在的週期回 BAD_INTERVAL，
 *   前端才有辦法退回「日線 + 說明原因」而不是畫錯的圖。
 *
 * ── 復權狀態必須露出來（使用者的明確選擇）──────────────────
 *   日線走 yahoo-adjclose（已復權），盤中走 adj:'none'（未復權）——
 *   因為 Yahoo 對 interval=1h **根本不回 adjclose 陣列**。
 *   兩種價位畫在同一個地方，使用者一定會拿盤中價去對照日線的
 *   均線／支撐壓力；除息日之前未復權價系統性偏高，於是
 *   「價格碰到壓力」這類判讀整段偏移，而畫面完全正常。
 *   所以狀態列一律附「· 未調整價」。
 *
 * ── 前端接線時修掉的三個錯配 ───────────────────────────────
 *   ① drawChart 原本是 `tf==='hour'` + `kl.interval!=='1h'` 兩個
 *      硬寫判斷。加上 5m 之後「不是 1h」等於「是日線」，切回
 *      日線時會抓著剛才那份 5 分 K 來畫。改成比對 tfToInterval(tf)。
 *   ② range-analysis 的 isBlockedTf 原本列舉 'hour'||'week'，
 *      新的分鐘級全漏 → 在 5 分 K 上選區域會算出以「日」為單位的
 *      波動率。改成「不是 day 就擋」。
 *   ③ loadHourly 的「已有同週期資料」快取只比 rangeKey，不比
 *      interval → 5m 的 i5d 與 15m 的 i5d 被當成同一份，
 *      按「15 分」畫出 5 分線。改成 interval + range 都比。
 *
 * ── 按鈕為什麼只在 ≥1181px 出現 ────────────────────────────
 *   實測六顆按鈕讓 .tf-group 從 144px 變 290px：
 *     1181px  仍一列，圖表頭 138px 不變
 *     1180px  換行，圖表頭 162 → 201px（+39px）
 *      900px  圖表頭 266 → 305px（+39px）
 *   垂直預算是 e2e-layout-budget 的硬契約，39px 就是少一整排 K 線。
 *   1181px 正好是 cockpit 啟動門檻 —— 以下保留日/週/小時。
 *
 * ── 新增 tests/e2e-intraday.cjs ────────────────────────────
 *   量「相鄰兩根的時間間隔」而不是根數（根數會隨上游歷史浮動，
 *   間隔才是使用者真正在看的性質）。同時驗：按鈕可見性隨寬度、
 *   狀態列含「未調整價」、5m→15m 切換真的有換資料。
 *
 * app.js / styles.css / index.html 都在 SHELL_ASSETS（cache-first），
 * 不升版一律不會生效。
 * ============================================================ */

/* ============================================================
 * v1.0.93 —— 自訂工具組（回饋 #28 / #35）
 * ============================================================
 *
 * ── 需求原文 ────────────────────────────────────────────────
 *   #28「可不可以將四種模式改為自定義的模型, 將自己定好的工具自由組合?」
 *   #35「將工具欄的四個模式改為可以由使用者自定義的模式,
 *         可以自行將圖層組合並保存模式」
 *
 *   關鍵在「**改為**」而不是「再多給我幾個」——所以出廠的四個模式
 *   必須可以被移出清單，否則就還是「你的四個 + 我的」。
 *
 * ── 做法 ────────────────────────────────────────────────────
 *   MODES 保留為**出廠預設**（不可消滅，作為「恢復出廠模式」的依據），
 *   實際渲染與套用一律走 cgList()：出廠未隱藏者 + 使用者自訂，
 *   依 order 排序。自訂模式與出廠模式**共用同一條套用路徑**
 *   （applyMode），所以不會出現「只有自己存過的模式才會漏套某個圖層」
 *   這種無法重現的 bug。
 *
 * ── 三個容易做成錯的細節 ────────────────────────────────────
 *   ① 模式按鈕改用**事件委派**（掛在不會被重建的 #modeGroup 上）。
 *      cgRender 用 innerHTML 整組重建，逐顆 addEventListener 的話
 *      新按鈕沒有監聽器 —— 而且要點一次才會發現。本專案已經在
 *      renderRangeButtons 上踩過同一個坑（切小時線後區間按鈕全失效）。
 *   ② 編輯時**複製** preset 而不是引用 MODES.structure。
 *      引用就會「勾一下就地改掉出廠預設」，關掉不儲存也不會還原。
 *   ③ localStorage 的壞資料**整組丟棄**退回出廠值。半殘的 preset
 *      會讓某個模式切換時只套一半圖層 —— 正是 MODES 註解裡記載的
 *      老 bug，只是這次發生在使用者自己存的模式上，更難重現。
 *
 * ── 為什麼存 localStorage 而不是後端 ────────────────────────
 *   純顯示偏好，且每位使用者的圖層組合只對本人有意義。
 *   為它加一張表、一支 API、一次 migration 不划算。
 *   與 SUB_TAB_KEY 同一套 try/catch 處理（隱私模式拿不到就退回預設）。
 *
 * ── 新增 tests/e2e-chart-groups.cjs（實際跑出 55 條）──────────
 *   驗的不是「按鈕存在」，而是四件會靜默失敗的事：
 *     ① 存了之後重新載入還在不在（localStorage 沒寫成功）
 *     ② 切到自訂模式後 state.overlays 與勾選是否**逐鍵**一致
 *        （只比「幾個開啟」會漏掉「開了對的數量、錯的圖層」）
 *     ③ 出廠模式被移出清單後，重新載入不會自己跑回來
 *     ④ 「恢復出廠模式」只找回出廠的，不刪掉自訂的
 *
 * app.js / styles.css / index.html 都在 SHELL_ASSETS（cache-first），
 * 不升版一律不會生效。
 * ============================================================ */

/* ============================================================
 * v1.0.94 —— 收斂：demo/feedback 併入 main（WB-20261210-03）
 * ============================================================
 *
 * ── 這一版在做什麼 ──────────────────────────────────────────
 *   main（v1.0.85）與 demo/feedback（v1.0.93）從 82cf36b 分岔後
 *   各自走了 8 個與 13 個 commit。兩條線都在改同一批檔案，於是
 *   線上同時存在「有自訂工具組但沒有篩選頁三頁籤」與「有三頁籤
 *   但沒有自訂工具組」兩種版本——而使用者看到的 bug 清單是
 *   兩邊混合的。這一版把兩條線合成單一基線 v1.0.94。
 *
 * ── 為什麼 VERSION 是 f(x) 而不是「取大值」─────────────────
 *   兩條線的版本號**語意不同**，不是同一條序列上的先後：
 *     main 的 v1.0.84 / v1.0.85 = Q4 篩選頁三頁籤、合圖
 *     demo 的 v1.0.84 / v1.0.85 = 合圖、期間升跌幅
 *   同一個號碼指兩件不同的事。所以合併後不能沿用任何一邊，
 *   必須給一個新號，否則「線上跑哪一版」永遠答不清楚。
 *
 * ── 合併時真正修掉的三個「不會報錯」的錯 ────────────────────
 *   ① renderChartTitle / renderPeriodChanges **定義了但沒人呼叫**。
 *      cherry-pick 解 conflict 時把呼叫端整段吃掉，於是標題永遠
 *      停在「價格走勢與技術位」、#chgPeriods 永遠 hidden（寬度 0）。
 *      console 乾淨、圖也畫得出來 —— 只有「這功能好像沒做」。
 *   ② #ckQuote 每掛載一次 cockpit 就多一個節點（1→2→3→4 個同 id）。
 *      $('ckQuote') 只會拿到第一個，於是報價寫進那個已經不在畫面上的
 *      節點，看起來像「報價不出現」。修法是建立前先清掉 .ck-quote。
 *   ③ 主圖標題直排。真正的兇手不是缺 white-space，是 #searchForm
 *      被搬進 .chart-title-row 且 flex:0 0 268px 之後，h2 成了唯一
 *      可壓縮的子項，被壓到 130px 而折成兩行（實測 70px 高）。
 *      §3-1 把 h2 與搜尋框的 flex 預算重新分配，1440/1280/1181
 *      三個寬度都回到單行 23px。
 *
 *   這三個的共同點：**都不會 throw**。所以這一版的測試重點不是
 *   「有沒有例外」，而是量出來的高度、節點數與可見性。
 *
 * ── 線上安全（原本會原樣上線的洞）──────────────────────────
 *   DELETE /api/demo-feedback 原本沒有任何保護，知道網址就能清空
 *   整份留言板。現在只允許本機連線（socket 是 loopback **且**沒有
 *   任何代理標頭）或帶有效管理 token，否則 403。批次 POST 另有
 *   500 筆上限，避免「先吃完整個陣列才檢查總量」。
 *
 * ── 唯讀環境的誠實降級 ──────────────────────────────────────
 *   Render 之類的唯讀檔案系統上，persist() 失敗但 items 已經進記憶體，
 *   原本會回 ok:true 讓使用者以為存好了，冷啟動就消失。現在回應帶
 *   storage.persistent，前端據此說「此環境無法存檔，重啟後會消失」。
 *
 * app.js / styles.css / cockpit.js / server.js 全在改動範圍內，
 * SHELL_ASSETS 未新增檔案（本單只收斂既有資產）。
 * 不升版的話，舊 shell 會繼續供應沒有呼叫 renderChartTitle 的 app.js
 * —— 而那正是這一版要修的其中一個 bug，等於白做。
 * ============================================================ */
/* ============================================================
 * v1.0.95 —— 看盤工作台圖表升級 P0（WB-20261210-01）
 * ============================================================
 *
 * ── 這一版在做什麼 ──────────────────────────────────────────
 *   依 docs/specs/feat-cockpit-chart-pro.md 的 Phase 1 / P0 實作三項：
 *     ① 可堆疊副圖（chart-sub.js）：VOL/TURN/MACD/RSI/KDJ/OBV/BIAS，
 *        桌面最多 3 層、手機 2 層，X 軸與十字線跟主圖及 chart-nav 同步。
 *     ② 手動畫線（chart-draw.js）：游標／水平線／兩點趨勢／平行線／
 *        矩形／文字（≤40 字），5 色、可選取刪除、可清整檔。
 *     ③ 主圖頂端 24px 的 OHLCV 讀數列。
 *
 * ── 為什麼一定要升版（不是「慣例」而是功能會直接消失）──────────
 *   app.js / styles.css / index.html 都在這版的改動範圍內，而這三個
 *   檔案在 SHELL_ASSETS 裡是 cache-first：不換 VERSION 就永遠從
 *   Cache Storage 拿舊的。結果會是「新的 chart-sub.js、
 *   chart-draw.js 都在快取裡，但沒有人去載入它們」——
 *   使用者按下「+ MACD」完全沒反應，主控台卻乾乾淨淨。
 *   本單新增的兩支檔案本身也是新的 URL，看起來好像「新檔自然會
 *   抓到」，但**抓得到不等於有人呼叫**；呼叫端在 app.js 裡。
 *
 * ── 三個「不會 throw」的坑（這版花最多時間的地方）─────────────
 *   ① drawChart() 有**兩條**出口。除了完整重繪，還有一條
 *      baseCache 命中就 return 的早退分支。副圖、畫線、讀數列都不在
 *      那張快取的底圖裡，所以三者在**兩條**出口上都要補畫。
 *      漏了早退分支的症狀極具誤導性：hover 一次，畫好的線就消失，
 *      因為 hover 走的正是那條分支。程式沒報錯、線也「畫過」。
 *   ② 游標離開圖表時 hoverIndex 被清空 → 走早退分支 → 若不在那裡
 *      重算讀數列，它會永遠停在「最後一次 hover 的那根」，而圖上
 *      已經沒有十字線了。「數字還在、對應的游標卻不見了」比空白更難發現。
 *   ③ 讀數列的「最新一根」必須取 geom.full 的末項，不是 geom.series。
 *      series 是**當前視窗**的切片，拉到歷史區間時它的末項不是最新
 *      成交日。寫成 series 的話，一捲動讀數列就悄悄停在錯的日期。
 *
 * ── 硬約束：hover 不得逐格重寫圖例 ──────────────────────────
 *   #chartLegend 每一格都是 DOM 節點，每 frame 重寫會讓
 *   MutationObserver 型的測試（與真實的版面抖動）都爆掉。
 *   做法是 ohlcvLast 記錄上一組 (idx, sym)，同值直接 return；
 *   真的寫入時也逐欄比對 textContent 才賦值。
 *   實測：20 次同根 hover 連續觸發下，讀數列 98 次變動、圖例 0 次。
 *
 * ── 相容性（含 G4 階段才發現並修掉的三個回歸）──────────────
 *   ① `.chart-tools` 的 `min-width` 是 `auto`（＝內容最小寬度），
 *      12 顆畫線鈕讓它拒絕縮小，把五個兄弟節點一起撐到 352px。
 *      390px 下 `#zoomBar` 352 > 圖寬 336；320/360 更讓**整頁**
 *      documentElement.scrollWidth 379 > 320。修法：`min-width:0`
 *      ＋讓 `.draw-group` 的 `overflow-x:auto` 真的接管。
 *   ② 手機／平板的畫線工具改為**預設收合**（規格 §5.1 原文），
 *      否則圖表頭 373 → 417（+44），手機可視高度被吃掉一半。
 *      收合鈕與副圖晶片同列，關鍵是 `.sub-group` 的 flex-basis
 *      要設 0（`auto` 會以內容寬度為底，收不下來就換行）。
 *      修後各寬度與基準差 ≤2px：320 Δ+2、390 Δ+2、640 Δ+2、820 Δ+0。
 *   ③ OHLCV 讀數列與 `.sub-add` / `.draw-btn.wide` 在手機上的字級
 *      低於 12.5px 下限（e2e-news-ai K2／K5）。全部提到 12.5px；
 *      讀數列仍為 24px、可見 4 項、無溢出。
 *   手機不是「完全未動」——是修到與基準一致且符合規格。
 *
 *   chart-nav.js 是 v1.0.89 的既有模組，本版只呼叫不重寫。
 * ============================================================ */

/* ── v1.0.96（WB-20261211-01）看盤工作台上下兩區各自獨立 ──────────
 *
 * 根因：上區 `#cockpitChart` 的高度是 `flex: 0 0 68%`，而 68% 相對
 * #railCenter，railCenter 又被 `.wrap` 的 100vh 殼鎖住 ——
 * 「上區變高」在數學上必然等於「下艙變矮」。
 * 1440×900 實測：下艙只剩 224px，而「技術」分頁內容 4,923px，
 * 可視率 4.5%。下艙有捲軸、看起來有東西，實際等於看不到。
 *
 *   ① 打破 100vh 殼：.wrap / .workbench / .rail-center 改為內容撐高，
 *      超出視窗就整頁捲動（手機 ≤820px 沒有 .is-cockpit，完全不受影響）。
 *   ② 上區改為固定 px：cockpit.js 新增 applyZone()，依視窗高 57%
 *      取 320–760px，再把 split 比例疊上去。拖曳改為絕對 px 對應，
 *      游標與分隔線不再脫節。
 *   ③ 下區自持高度：`flex: 0 0 auto` + 420px（上限 70vh），
 *      內容更長自己捲，不再被上區比例牽動。
 *   ④ 側欄 sticky：整頁可捲之後，右邊股指列不會跟著捲走。
 *   ⑤ 分頁列 39px → 41px（工單要求 ≥40px；僅 cockpit 下調整）。
 *
 * ⚠ 工單原稱「.sub-tabs 高度為 0」。以真實 fixture 實測為 39px
 *   （手機 58px），四個分頁皆可正常切換、無遮擋 —— h=0 是
 *   以空樁量測造成的假象，本版不假修一個不存在的缺陷。
 * ============================================================ */
const VERSION = 'v1.0.96';
const SHELL_CACHE = `shell-${VERSION}`;
const ASSET_CACHE = `assets-${VERSION}`;
const DATA_CACHE = `data-${VERSION}`;

/** 僅在「網路失敗」時才使用的行情快取上限 */
const DATA_TTL_MS = 30 * 60 * 1000; // 超過 30 分鐘的行情快取直接丟棄，不顯示

/** App Shell 預快取清單 */
const SHELL_ASSETS = [
  '/',
  '/index.html',
  '/styles.css',
  '/app.js',
  '/lib/trend-core.js',
  '/lib/peak-core.js',
  '/lib/trough-core.js',
  /**
   * ⚠ /lib/pattern-core.js **必須**進 SHELL_ASSETS。
   *
   * 它要給瀏覽器（app.js 的 drawChart 讀 window.PatternCore）。
   * 漏收的後果不是「型態圖層壞掉」而是「型態圖層永遠說核心未載入」——
   * 因為離線時取不到檔案、線上時舊 shell 也可能供應不到，
   * 而 app.js 有 typeof 守衛，console 完全乾淨。
   * 那會讓人以為是「這檔股票沒有型態」，實際上是資產沒進快取清單。
   */
  '/lib/pattern-core.js',
  '/lib/signal-bundle.js',
  '/common.js',
  /* Phase 3：冷啟動緩衝。
     這兩支必須進預快取，否則離線開頁時 fetch 失敗 → SA.swr 與
     SA.wake 都是 undefined，整套 stale-while-revalidate 靜默失效
     （app.js 有守衛，所以不會報錯，只會「功能悄悄不見」）。 */
  '/swr.js',
  /* 全歷史迷你導覽條（v1.0.89）。
     必須預快取。漏收的後果與 pattern-core 同型：離線時取不到檔案，
     app.js 的 typeof 守衛讓它靜默跳過，導覽條整條不見 ——
     console 完全乾淨，看起來像「這檔股票沒有導覽條」而不是「資產沒進快取」。 */
  '/chart-nav.js',
  '/wake.js',
  /* 資料新鮮度晶片（v1.0.67）。
     必須預快取的理由與 digest.js 同型，但後果更隱蔽：
     離線時 fetch 一定失敗，晶片會停在灰色「檢查中」而且**不會報錯**
     （freshness.js 把失敗轉成降級狀態，那是設計上的正確行為）。
     於是使用者看到的是一個「正在載入」的灰點，而不是「無法確認」的
     紅點——差別在於前者看起來會自己好，後者不會。 */
  '/freshness.js',
  '/screen.js',
  /* 今日擇要。與 screen.js 同理：不在預快取裡的話，離線開頁時
     SA.digest 是 undefined，區塊會整塊不見（不會報錯）——
     而它正好是使用者最需要看的那一塊（大盤燈號）。 */
  '/digest.js',
  '/vcp.js',
  '/tracker.js',
  '/watchlist.js',
  /* 上欄市場脈動 + 左欄常駐觀察清單。
     必須預快取：這兩塊是**全站常駐**的骨架（每一頁都在），
     漏收的後果是離線開任何一頁時上欄與左欄一起消失——
     而它們不是「某一頁的功能」，是介面外框，缺了會讓人以為網站壞了。 */
  '/pulse.js',
  /* 看盤工作台：搬移主圖與右欄三態。缺它的後果是「離線時整頁退回舊版面」
     ——不是壞掉，而是回到沒有工作台的樣子，最容易誤判成「快取沒更新」。 */
  '/cockpit.js',
  /* 主頁（#/home）。
     必須預快取：它是規格 §2 的模組一，也是導覽列的第一項。
     漏收的後果特別糟 —— #viewHome 的**骨架是靜態 HTML**，
     所以分頁列照樣畫得出來，只有內容永遠停在「正在載入…」。
     使用者會看到一個「有標籤、有版面、但什麼都不出來」的頁面，
     而且 console 完全乾淨（SA.onRoute 沒人註冊，路由靜默不做事）。
     這種半殘狀態比整頁空白更難診斷。 */
  '/home.js',
  '/macro.js',
  '/macro-charts.js',
  /* 首頁的指數互動 K 線圖。
     必須預快取，且原因比一般的「離線看不到」嚴重：
     它在 index.html 是**空容器**（#homeKline），內容全由這支注入。
     離線時若這支 JS 取不到，容器永遠是空的、而且 console 乾淨 ——
     使用者會以為「這網站根本沒有大盤圖」而不是「載入失敗」。
     ⚠ 載入順序：必須在 common.js 之後（用 SA.api / SA.onRoute），
     且必須在 app.js 之前 —— app.js 的 onPredict / onDetail 會呼叫
     SA.homeKline.show() / hide()，若本檔還沒執行，那兩個方法不存在，
     圖表就永遠不會出現。index.html 的 script 順序已按此排列。 */
  '/index-kline.js',
  /* 區域選取分析（v1.0.50）。
     它在 index.html 只剩一句提示與浮動面板骨架，實際的框選、
     計量計算與面板渲染全由這支負責。
     離線時取不到它 → 在圖上拖曳完全沒有反應，也不會報錯，
     使用者只會覺得「這頁沒有框選功能」。
     ⚠ 載入順序：必須在 app.js 之前 —— app.js 的 applyAnalyzeData
     會呼叫 SA.rangeAnalysis.setSymbol()，本檔未載入時那個通知會落空。 */
  '/range-analysis.js',
  /* 副圖技術指標（WB-20261210-01 · P0）。
     必須預快取，且漏收的後果特別隱蔽：
     app.js 的副圖堆疊有 typeof 守衛，取不到 window.ChartSub 時
     不會報錯，只是「每一層副圖都開不起來」——
     使用者看到的是「+ MACD 按了沒反應」，而不是「資產載入失敗」。
     這正是本專案最不想再遇到的那類靜默失敗。 */
  '/chart-sub.js',
  /* 手動畫線與標註（WB-20261210-01 · P0）。
     與 chart-sub.js 同一類風險：app.js 用 typeof 守衛取
     window.ChartDraw，載不到時**不會報錯**，只是所有畫線
     「按了沒反應、也存不進 localStorage」。
     使用者會以為是功能沒做，而不是資產沒載到 —— 必須預快取。 */
  '/chart-draw.js',
  /* 計量參數（雙棲模組，v1.0.50）。
     與 trend-core / peak-core 同級：前端要用它才能在框選放開的
     瞬間算出數字（不等網路），伺服器用同一份算給 AI 引用。
     若不預快取，離線時 window.RangeMetrics 是 undefined，
     框選後面板會顯示「資料不足」——但其實只是這支沒載入，
     錯誤訊息會完全誤導方向。 */
  '/lib/range-metrics.js',
  /* 四工具核心（五均線／Fib／通道／缺口內包）。
     它由 /lib/ 白名單供應，與 trend-core 同級 —— 離線時個股 K 線頁
     的四個圖層要靠它，取不到就只剩空白圖層（不報錯）。 */
  '/lib/cm-tools.js',
  '/rrg-client.js',
  '/rrg-treemap.js',
  '/news-ai.js',
  '/stock-fin.js',
  '/research.js',
  '/committee.js',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-512.png',
  '/icons/apple-touch-icon.png',
  '/icons/favicon-32.png',
  '/icons/icon.svg',
];

/* ==================== 安裝：預快取 App Shell ==================== */
self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      // 逐一加入，個別失敗不影響整體（避免一個圖示 404 就讓 SW 安裝失敗）
      await Promise.all(
        SHELL_ASSETS.map(async (url) => {
          try {
            const res = await fetch(new Request(url, { cache: 'reload' }));
            if (res.ok) await cache.put(url, res);
          } catch {
            /* 忽略單一資源失敗 */
          }
        })
      );
      await self.skipWaiting();
    })()
  );
});

/* ==================== 啟用：清除舊版快取 ==================== */
self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      const keep = new Set([SHELL_CACHE, ASSET_CACHE, DATA_CACHE]);
      await Promise.all(keys.filter((k) => !keep.has(k)).map((k) => caches.delete(k)));
      // 啟用立即接管，避免使用者需重整兩次才拿到新版
      await self.clients.claim();
    })()
  );
});

/* ==================== 訊息：手動控制 ==================== */
self.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type === 'SKIP_WAITING') self.skipWaiting();
  if (data.type === 'CLEAR_DATA_CACHE') {
    event.waitUntil(caches.delete(DATA_CACHE).then(() => {
      if (event.source) event.source.postMessage({ type: 'DATA_CACHE_CLEARED' });
    }));
  }
});

/* ==================== 工具函式 ==================== */

/** 判斷是否為行情 / 資料類 API */
function isDataAPI(url) {
  return url.pathname.startsWith('/api/');
}

/** 判斷是否為導覽請求 */
function isNavigation(req) {
  return req.mode === 'navigate' || (req.method === 'GET' && req.headers.get('accept')?.includes('text/html'));
}

/** 建立「離線且無快取」的標準化錯誤回應 */
function offlineResponse(message) {
  return new Response(
    JSON.stringify({
      ok: false,
      error: {
        code: 'OFFLINE',
        message: message || '目前處於離線狀態，且沒有可用的快取資料。',
        hint: '請恢復網路連線後重試。介面本身仍可瀏覽，但即時行情需要連線。',
      },
    }),
    { status: 503, headers: { 'Content-Type': 'application/json; charset=utf-8' } }
  );
}

/**
 * 行情 API：Network-First
 * 網路失敗時才回退快取，並標示資料新鮮度。
 */
async function handleDataRequest(req) {
  const cache = await caches.open(DATA_CACHE);
  try {
    const res = await fetch(req);
    // 只快取成功的 GET 回應（POST 如 /api/notify 不快取）
    if (req.method === 'GET' && res.ok) {
      const copy = res.clone();
      const headers = new Headers(copy.headers);
      headers.set('X-Cached-At', String(Date.now()));
      const body = await copy.blob();
      await cache.put(req, new Response(body, { status: copy.status, statusText: copy.statusText, headers }));
    }
    return res;
  } catch (err) {
    // 網路失敗 → 嘗試用快取
    const cached = await cache.match(req);
    if (cached) {
      const cachedAt = Number(cached.headers.get('X-Cached-At') || 0);
      const age = Date.now() - cachedAt;
      // 過期行情直接丟棄，避免顯示嚴重過時的價格
      if (!cachedAt || age > DATA_TTL_MS) {
        await cache.delete(req);
        return offlineResponse('快取的行情資料已過期（超過 30 分鐘），為避免誤判進場時機，已停止顯示。');
      }
      const headers = new Headers(cached.headers);
      headers.set('X-From-Cache', 'true');
      headers.set('X-Cache-Age', String(Math.round(age / 1000)));
      const body = await cached.blob();
      return new Response(body, { status: 200, statusText: 'OK (from cache)', headers });
    }
    return offlineResponse();
  }
}

/**
 * 靜態資源：Stale-While-Revalidate
 * 先回快取（快），同時背景更新（新）。
 */
async function handleAssetRequest(req) {
  const cache = await caches.open(ASSET_CACHE);
  const cached = await cache.match(req);

  const network = fetch(req)
    .then((res) => {
      if (res && res.ok) cache.put(req, res.clone());
      return res;
    })
    .catch(() => null);

  if (cached) {
    // 有快取就先回，背景繼續更新
    network.catch(() => {});
    return cached;
  }
  const res = await network;
  if (res) return res;

  // 靜態資源找不到時回退 shell 快取
  const shell = await caches.open(SHELL_CACHE);
  return (await shell.match(req)) || new Response('', { status: 504 });
}

/** 導覽請求：Network-First，離線回退 index.html */
async function handleNavigation(req) {
  try {
    const res = await fetch(req);
    const shell = await caches.open(SHELL_CACHE);
    shell.put('/index.html', res.clone());
    return res;
  } catch {
    const shell = await caches.open(SHELL_CACHE);
    const cached = (await shell.match('/index.html')) || (await shell.match('/'));
    if (cached) {
      const headers = new Headers(cached.headers);
      headers.set('X-Offline', 'true');
      const body = await cached.blob();
      return new Response(body, { status: 200, statusText: 'OK (offline shell)', headers });
    }
    return new Response(
      '<!doctype html><meta charset="utf-8"><title>離線</title><body style="font-family:system-ui;padding:2rem;max-width:32rem;margin:auto"><h1 style="font-size:1.25rem">目前離線</h1><p>無法載入應用程式介面，且裝置上沒有可用的快取。請恢復網路連線後重試。</p></body>',
      { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
    );
  }
}

/* ==================== 請求攔截 ==================== */
self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);

  // 只處理同源請求（行情 API 同源；避免干擾外部資源）
  if (url.origin !== self.location.origin) return;

  // 非 GET：直接走網路（如 POST /api/notify）
  if (req.method !== 'GET') return;

  // 健康檢查與設定：永遠走網路，不快取
  if (url.pathname === '/api/health' || url.pathname === '/api/config') return;

  if (isDataAPI(url)) {
    event.respondWith(handleDataRequest(req));
    return;
  }

  if (isNavigation(req)) {
    event.respondWith(handleNavigation(req));
    return;
  }

  event.respondWith(handleAssetRequest(req));
});

/* ==================== 推播（預留：供未來伺服器端價格異動通知） ==================== */
self.addEventListener('push', (event) => {
  let payload = {};
  try { payload = event.data ? event.data.json() : {}; } catch { payload = {}; }
  const title = payload.title || '股票量化分析 · 價格異動';
  const options = {
    body: payload.body || '',
    icon: '/icons/icon-192.png',
    badge: '/icons/favicon-32.png',
    tag: payload.tag || 'price-alert',
    data: { url: payload.url || '/' },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = event.notification.data?.url || '/';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const c of list) {
        if ('focus' in c) { c.navigate(target); return c.focus(); }
      }
      return self.clients.openWindow(target);
    })
  );
});
