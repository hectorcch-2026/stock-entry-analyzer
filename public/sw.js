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
const VERSION = 'v1.0.50';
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
  '/lib/signal-bundle.js',
  '/common.js',
  /* Phase 3：冷啟動緩衝。
     這兩支必須進預快取，否則離線開頁時 fetch 失敗 → SA.swr 與
     SA.wake 都是 undefined，整套 stale-while-revalidate 靜默失效
     （app.js 有守衛，所以不會報錯，只會「功能悄悄不見」）。 */
  '/swr.js',
  '/wake.js',
  '/screen.js',
  /* 今日擇要。與 screen.js 同理：不在預快取裡的話，離線開頁時
     SA.digest 是 undefined，區塊會整塊不見（不會報錯）——
     而它正好是使用者最需要看的那一塊（大盤燈號）。 */
  '/digest.js',
  '/vcp.js',
  '/tracker.js',
  '/watchlist.js',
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
