/* ============================================================
 * 新聞關鍵字 → 相關股票 → 概念分組
 * ============================================================
 *
 * ── 這個模組解決什麼問題 ──────────────────────────────────
 *
 * 既有鏈條（news-keywords → news-viewpoints → news-viewpoints.buildReport）
 * 只回答「這批新聞在講哪幾件事」，答不出下一個問題：
 *   「那幾件事，對應到哪些股票？」
 *
 * 使用者拿到的是一份「AI 佈局」「監管調查」的主題清單，
 * 但看得到主題、看不到標的，等於讀完摘要還要去別的地方查代碼。
 * 本模組補上這一段：關鍵字 → 股票代碼 → 概念分組 → 逐檔關聯。
 *
 * ── 三個必須先想清楚的設計決定 ────────────────────────────
 *
 * ① 為什麼概念庫要自帶成員，不能從選股母體推導
 *
 *   lib/pool.js 的母體是 S&P 500（500 檔）＋港股核心（147 檔）。
 *   實測：IONQ、RGTI、QBTS、QUBT 這些量子運算公司**一檔都不在
 *   S&P 500 裡**（`pool.get('IONQ')` 回 null）。
 *
 *   若把「概念成員」定義成「母體 ∩ 概念」，量子概念會永遠是空的——
 *   而使用者舉的例子正好就是量子概念。這不是參數調鬆能解決的，
 *   是母體本身不含那些公司。
 *
 *   所以：**概念成員在概念庫裡明列**，母體只當「補充公司名／產業」
 *   的查詢來源。母體有的話可以補上 sector/subIndustry 讓描述更完整，
 *   沒有也不影響關聯成立。
 *
 * ② 為什麼成員要標「關聯類型」而不是只列代碼
 *
 *   需求三要求「分析其中每隻上漲股票與該概念之間的具體關聯與邏輯」。
 *   如果只給一份代碼清單，分析就只能寫「這檔屬於量子概念」——
 *   那是同義反覆，不是關聯分析。
 *
 *   所以每個成員帶 `role`（它在概念裡扮演什麼角色）與 `logic`
 *   （它為什麼會受這個概念影響）。例如量子概念裡：
 *     IONQ 是「純量子硬體」——概念漲它必漲，彈性最大
 *     IBM  是「量子＋傳統並行」——概念漲它小漲，因為量子只佔營收一小塊
 *     ARQQ 是「量子安全軟體」——受益於「後量子加密」這條支線，與硬體不同步
 *   三者的 `logic` 不同，才是真正的關聯分析。
 *
 * ③ 為什麼概念比對要同時吃「中文標籤」與「英文別名」
 *
 *   新聞原文是英文（Yahoo / Google News），但匯報要繁體中文。
 *   使用者也可能用中文問「量子概念」。
 *   所以每個概念同時帶 `label`（中文）與 `aliases`（英文正則來源詞），
 *   兩邊都能命中。純做英文會讓中文查詢全部落空，
 *   純做中文則對英文新聞完全失效。
 *
 * ── 純函式，無 I/O ────────────────────────────────────────
 * 不抓網路、不讀檔案、不碰時鐘。報價由上層注入，
 * 這樣單元測試可以餵固定漲跌，不需要連 Yahoo。
 */

'use strict';

/* ============================================================
   概念庫
   ============================================================ */

/**
 * 每個概念：
 *   id       內部識別碼（穩定，前端拿它做 key）
 *   label    中文概念名（顯示用，也是中文比對依據）
 *   aliases  英文別名（正則來源詞，命中任一即算提到此概念）
 *   theme    主題大類（前端分組上色用）
 *   thesis   一句話說明這個概念在賭什麼（顯示在分組標題下）
 *   members  成員股票，每檔 { symbol, name, role, logic }
 *
 * ── 成員挑選原則 ──────────────────────────────────────────
 * 只收「有明確傳導邏輯」的公司，不收「因為漲過所以歸進來」的。
 * 每檔的 `logic` 必須寫成一句可檢驗的話：
 *   說得出「什麼事件 → 透過什麼機制 → 影響它的哪一塊營收」。
 * 寫不出這條鏈的就不收，寧可概念小一點。
 *
 * ── 維護方式 ──────────────────────────────────────────────
 * 直接在此新增。新增成員前先確認它能被 Yahoo 抓到報價
 * （代碼格式：美股裸代碼、港股四位數 + .HK）。
 */
const CONCEPTS = [
  /* ══════════════════ 量子運算 ══════════════════ */
  {
    id: 'quantum',
    label: '量子概念',
    aliases: ['quantum', 'qubit', 'post-quantum', 'quantum computing', 'quantum encryption',
      '量子', '量子運算', '量子計算', '量子加密', '後量子'],
    theme: 'deep-tech',
    thesis: '賭的是量子硬體從實驗室走向商用，以及「Q-Day」逼近迫使企業提前汰換加密體系。',
    members: [
      { symbol: 'IONQ', name: 'IonQ', role: '純量子硬體', logic: '離子阱路線的純量子公司，營收 100% 來自量子系統與雲端接入，是概念最直接的曝險；概念發動時彈性最大，回檔時也最深。' },
      { symbol: 'RGTI', name: 'Rigetti Computing', role: '純量子硬體', logic: '超導量子路線，自建晶圓廠。與 IONQ 爭同一批政府與雲端訂單，屬於「同題材替代標的」——資金常在兩者之間輪動。' },
      { symbol: 'QBTS', name: 'D-Wave Quantum', role: '量子退火（特殊路線）', logic: '主攻量子退火而非通用量子閘，已有商業客戶在用。敘事不同於通用量子，但市場仍把它歸為同一族群，漲跌高度同步。' },
      { symbol: 'QUBT', name: 'Quantum Computing Inc.', role: '光子量子（小型）', logic: '薄膜鈮酸鋰光子量子路線，市值小、題材純度高，屬於族群裡的高 beta 衛星標的。' },
      { symbol: 'ARQQ', name: 'Arqit Quantum', role: '量子安全軟體', logic: '不造量子電腦，賣「後量子加密」軟體。受益的是「Q-Day 恐慌」這條支線，而非硬體進展——所以它常在硬體股熄火時獨立上漲。' },
      { symbol: 'IBM', name: 'IBM', role: '量子＋傳統並行', logic: '有規模最大的超導量子路線圖與企業客戶，但量子只佔總營收極小一塊。概念上漲時它只小漲，因為主體仍是軟體與顧問業務，屬於「低彈性但低風險」的曝險方式。' },
      { symbol: 'GOOGL', name: 'Alphabet', role: '量子＋傳統並行', logic: 'Willow 晶片證明錯誤糾正突破，但廣告業務才是主體。量子對它是「選擇權」而非「本業」，因此對概念消息的反應被稀釋。' },
      { symbol: 'MSFT', name: 'Microsoft', role: '量子雲端平台', logic: 'Azure Quantum 把量子算力做成雲服務，屬「賣鏟子」而非「挖金子」——不論哪條硬體路線勝出，它都收得到雲端費用。' },
    ],
  },

  /* ══════════════════ AI 算力 ══════════════════ */
  {
    id: 'ai-compute',
    label: 'AI 算力',
    aliases: ['artificial intelligence', 'ai chip', 'ai accelerator', 'gpu', 'data center', 'ai infrastructure',
      'ai 佈局', 'ai 算力', '算力', '人工智慧', '資料中心', '晶片', '加速器'],
    theme: 'deep-tech',
    thesis: '賭的是 AI 訓練與推論的算力需求持續超過供給，整條供應鏈（晶片→記憶體→伺服器→電力）都受惠。',
    members: [
      { symbol: 'NVDA', name: 'NVIDIA', role: '算力核心', logic: 'AI 加速器的定義者，資料中心營收直接等於「AI 資本支出」的代理變數。整條產業鏈的定價錨，它先動、其他跟動。' },
      { symbol: 'AMD', name: 'AMD', role: '算力第二供應', logic: 'MI 系列是 NVIDIA 之外的替代選項。受益於客戶「不想只有一個供應商」的採購策略，屬於概念裡的份額轉移受惠者。' },
      { symbol: 'AVGO', name: 'Broadcom', role: '客製化晶片（ASIC）', logic: '替大型雲端客戶做自研 AI 晶片與網通晶片。超大規模業者越想擺脫 NVIDIA，它的 ASIC 訂單越多——與 NVDA 是互補而非純競爭。' },
      { symbol: 'MU', name: 'Micron', role: 'HBM 記憶體', logic: '高頻寬記憶體是 AI 晶片的必要配套，每顆 GPU 都要綁數顆 HBM。算力出貨量增，它的單位需求就跟著增。' },
      { symbol: 'TSM', name: '台積電', role: '先進製程代工', logic: '所有高階 AI 晶片的實際製造者。屬於「不論誰設計、都得給它做」的中性受惠者，因此波動通常小於設計公司。' },
      { symbol: 'ARM', name: 'Arm Holdings', role: 'IP 授權', logic: 'CPU 架構 IP 授權商，AI 伺服器的主控 CPU 與邊緣裝置都用它的架構。收權利金，屬於低資本支出的受惠者。' },
      { symbol: 'SMCI', name: 'Super Micro', role: 'AI 伺服器整機', logic: '把 GPU 組裝成可出貨的伺服器機櫃。AI 資本支出落地時它最先反映訂單，但毛利率薄，對需求變化最敏感。' },
      { symbol: 'VRT', name: 'Vertiv', role: '資料中心散熱與供電', logic: 'AI 機櫃功率密度暴增，液冷與配電成為瓶頸環節。屬於「算力越多、越需要它」的配套受惠者。' },
      { symbol: 'MRVL', name: 'Marvell', role: '客製化晶片與網通', logic: '與 AVGO 類似的 ASIC 與資料中心網通供應商，受益於叢集規模擴大帶來的互連需求。' },
      { symbol: 'ANET', name: 'Arista Networks', role: '資料中心網通', logic: 'AI 叢集的東西向流量需要高速交換器。叢集越大、節點越多，交換器需求越高。' },
    ],
  },

  /* ══════════════════ 電力與核能 ══════════════════ */
  {
    id: 'power-nuclear',
    label: '電力與核能',
    aliases: ['nuclear', 'smr', 'small modular reactor', 'power demand', 'electricity demand', 'grid', 'uranium',
      '核能', '核電', '小型模組反應爐', '電力需求', '用電', '電網', '鈾'],
    theme: 'energy',
    thesis: '賭的是資料中心用電暴增，讓「穩定、低碳、24 小時發電」重新有了溢價，核能從棄子變成選項。',
    members: [
      { symbol: 'VST', name: 'Vistra', role: '核電營運商', logic: '擁有核電機組的獨立發電商，可與資料中心簽長期直供合約（PPA）。電價與容量費率上升直接進它的毛利。' },
      { symbol: 'CEG', name: 'Constellation Energy', role: '核電營運商', logic: '美國最大核電機隊，與微軟簽過三哩島重啟供電協議——是「科技巨頭直接買核電」這件事的原始案例。' },
      { symbol: 'NRG', name: 'NRG Energy', role: '綜合發電與零售', logic: '發電＋售電一體，受益於電價上行，但機組組合含天然氣，對核能題材的純度低於 VST／CEG。' },
      { symbol: 'TLN', name: 'Talen Energy', role: '核電＋資料中心直供', logic: '把核電機組直接賣給鄰近資料中心的商業模式先驅，屬於「電力就近變現」這條支線。' },
      { symbol: 'OKLO', name: 'Oklo', role: '小型模組反應爐（SMR）', logic: '尚無營收的 SMR 開發商，純粹押注監管許可與首座機組落地。屬於概念的「遠期選擇權」，波動極大。' },
      { symbol: 'SMR', name: 'NuScale Power', role: '小型模組反應爐（SMR）', logic: '首家獲 NRC 設計認證的 SMR 公司，但商業化進度反覆。與 OKLO 同屬遠期押注，常同步漲跌。' },
      { symbol: 'CCJ', name: 'Cameco', role: '鈾礦', logic: '鈾燃料的上游。核電機組重啟與新建都會推升鈾需求，屬於「賣原料」的間接受惠者，反應比電廠慢一拍。' },
      { symbol: 'LEU', name: 'Centrus Energy', role: '濃縮鈾服務', logic: '西方少數具備濃縮能力的公司。俄羅斯鈾禁令後，它的戰略地位上升，受益於「供應鏈去俄化」而非單純電價。' },
      { symbol: 'GEV', name: 'GE Vernova', role: '發電設備', logic: '燃氣與核能設備供應商。不論最終是核電還是燃氣補上缺口，它都賣設備，屬於中性受惠者。' },
    ],
  },

  /* ══════════════════ 減肥藥 ══════════════════ */
  {
    id: 'glp1',
    label: '減肥藥（GLP-1）',
    aliases: ['glp-1', 'glp1', 'weight loss', 'obesity', 'ozempic', 'wegovy', 'semaglutide', 'tirzepatide',
      '減肥藥', '減重', '肥胖', '瘦瘦針'],
    theme: 'health',
    thesis: '賭的是 GLP-1 類藥物從糖尿病用藥擴張成「慢性體重管理」的全民市場，並外溢到心血管、腎病等適應症。',
    members: [
      { symbol: 'LLY', name: 'Eli Lilly', role: '雙寡頭之一', logic: 'Tirzepatide（Mounjaro／Zepbound）療效數據領先，產能擴建是主要瓶頸。概念的核心定價者。' },
      { symbol: 'NVO', name: 'Novo Nordisk', role: '雙寡頭之一', logic: 'Semaglutide（Ozempic／Wegovy）的原開發者，先行者優勢但面臨 LLY 療效追趕。兩者常此消彼長。' },
      { symbol: 'UNH', name: 'UnitedHealth', role: '支付方（需求端閘門）', logic: '保險公司決定是否納入給付。它對減肥藥的態度（放寬或收緊）直接決定市場規模，屬於「不是賣藥卻左右賣藥」的角色。' },
    ],
  },

  /* ══════════════════ 資安 ══════════════════ */
  {
    id: 'cybersecurity',
    label: '資安',
    aliases: ['cybersecurity', 'cyberattack', 'ransomware', 'data breach', 'zero trust', 'security software',
      '資安', '網路安全', '勒索軟體', '資料外洩', '零信任'],
    theme: 'software',
    thesis: '賭的是攻擊面隨雲端與 AI 擴張而擴大，企業資安預算屬於「不景氣也不能砍」的刚性支出。',
    members: [
      { symbol: 'CRWD', name: 'CrowdStrike', role: '端點防護', logic: '雲原生端點偵測與回應。重大攻擊事件後，企業續約與加購意願上升，屬於「壞消息就是好消息」的典型。' },
      { symbol: 'PANW', name: 'Palo Alto Networks', role: '平台整合', logic: '防火牆起家，主打把多個資安工具整合成單一平台。受益於企業「減少供應商數量」的採購趨勢。' },
      { symbol: 'ZS', name: 'Zscaler', role: '零信任網路', logic: '把流量導到雲端檢查取代傳統 VPN。混合辦公與零信任架構的直接受惠者。' },
      { symbol: 'FTNT', name: 'Fortinet', role: '硬體防火牆', logic: '以自研 ASIC 壓低防火牆成本。屬於資安裡的「性價比」路線，對企業 IT 支出放緩較敏感。' },
      { symbol: 'S', name: 'SentinelOne', role: 'AI 端點偵測', logic: '以 AI 行為分析做端點防護，與 CRWD 直接競爭。規模較小，彈性較大。' },
    ],
  },

  /* ══════════════════ 國防與航太 ══════════════════ */
  {
    id: 'defense',
    label: '國防與航太',
    aliases: ['defense', 'defence', 'military', 'pentagon', 'nato', 'aerospace', 'missile', 'drone',
      '國防', '軍工', '航太', '軍事', '飛彈', '無人機'],
    theme: 'industrial',
    thesis: '賭的是地緣衝突常態化讓國防預算變成跨黨派共識，且採購重心從傳統平台轉向無人機與彈藥。',
    members: [
      { symbol: 'LMT', name: 'Lockheed Martin', role: '傳統主承包商', logic: 'F-35 與飛彈系統的主承包商。預算增加的直接受益者，但屬於長週期合約，反應較慢。' },
      { symbol: 'RTX', name: 'RTX', role: '飛彈與防空', logic: '愛國者與各式飛彈的製造商。彈藥消耗（援助、庫存回補）直接轉成訂單，比平台型承包商反應快。' },
      { symbol: 'NOC', name: 'Northrop Grumman', role: '戰略系統', logic: '轟炸機與核三位一體的現代化項目。屬於「長週期、高門檻」的受益者。' },
      { symbol: 'GD', name: 'General Dynamics', role: '陸軍平台與彈藥', logic: '戰車與潛艦，加上彈藥產能。彈藥是消耗品，補充速度快於平台，現金流較穩。' },
      { symbol: 'AXON', name: 'Axon Enterprise', role: '執法科技', logic: '警用電擊槍與隨身攝影機。受益於公共安全預算而非國防預算，與軍工族群相關但驅動力不同。' },
    ],
  },

  /* ══════════════════ 電動車與自動駕駛 ══════════════════ */
  {
    id: 'ev-autonomy',
    label: '電動車與自駕',
    aliases: ['electric vehicle', 'ev', 'autonomous driving', 'self-driving', 'robotaxi', 'battery',
      '電動車', '自駕', '自動駕駛', '無人車', '電池'],
    theme: 'industrial',
    thesis: '賭的是電動化滲透率持續上升，且自動駕駛從輔助駕駛走向無人營運（robotaxi）後打開新的商業模式。',
    members: [
      { symbol: 'TSLA', name: 'Tesla', role: '整車＋自駕', logic: '同時是電動車廠與自駕軟體公司，兩條敘事互相拉扯：交車量看電動車，估值看 robotaxi 與 FSD。' },
      { symbol: 'GM', name: 'General Motors', role: '傳統車廠轉型', logic: '傳統車廠中較積極推電動化與自駕（Cruise），但燃油車仍是現金流主體，屬於「轉型折價」標的。' },
      { symbol: 'F', name: 'Ford', role: '傳統車廠轉型', logic: '以皮卡與商用車的電動化為主。電動車業務目前虧損，屬於被電動化拖累而非受惠的類型。' },
    ],
  },
];

const CONCEPT_BY_ID = CONCEPTS.reduce((acc, c) => { acc[c.id] = c; return acc; }, {});

/** 主題大類的中文標籤與配色（前端分組用）。 */
const THEMES = {
  'deep-tech': { label: '前沿科技', color: '#7c3aed' },
  energy: { label: '能源電力', color: '#ea580c' },
  health: { label: '醫療健康', color: '#0891b2' },
  software: { label: '軟體服務', color: '#2563eb' },
  industrial: { label: '工業製造', color: '#4d7c0f' },
};

/** 概念當日「大漲」的判定門檻。 */
const DEFAULTS = {
  /* 概念成員漲幅中位數 ≥ 此值 → 視為概念發動。
     用中位數而非平均：族群裡常有一兩檔暴漲（ARQQ +20%），
     平均會被單一極值拉高，讓「只有一檔漲」誤判成「整個概念漲」。 */
  hotMedianPct: 3.0,
  /* 至少要幾檔有效報價才判定。少於此數時中位數不具代表性。 */
  minSamples: 3,
  /* 概念至少要有幾檔成員才算「概念大漲」（避免 2 檔的概念很容易過門檻）。 */
  minMembers: 3,
  /* 單一概念最多列幾檔（避免畫面過長） */
  maxStocksPerConcept: 8,
  /* 最多回傳幾個概念 */
  maxConcepts: 4,
};

/* ============================================================
   概念比對
   ============================================================ */

/**
 * 把 aliases 編成正則（帶快取，避免每次呼叫都重建）。
 *
 * ── 詞邊界：英文一定要有，中文一定不能有 ──────────────────
 *
 * 初版完全沒有詞邊界，實測踩到一個嚴重的誤判：
 *   別名 'ev'（電動車）沒有邊界 → 命中 "rel**ev**ant"、
 *   "how**ev**er"、"**ev**ery" —— 幾乎任何英文句子都會命中電動車概念。
 *   測試用「nothing relevant here」直接抓到這個錯。
 *
 * 但詞邊界不能無腦套到中文：
 *   中文沒有空格分隔，\b 在「量子運算」這種連續漢字之間不會成立，
 *   加了反而讓中文完全失效。
 *
 * 所以分開處理：純 ASCII 的別名加 \b，含中文的別名直接字面比對。
 */
const reCache = new Map();

/** 判斷別名是否為純 ASCII（英文／數字／符號） */
function isAscii(s) {
  return /^[\x00-\x7F]+$/.test(s);
}

function aliasRegex(concept) {
  if (reCache.has(concept.id)) return reCache.get(concept.id);
  const parts = [];

  for (const a of concept.aliases || []) {
    const raw = String(a).trim();
    if (!raw) continue;
    const esc = raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!esc) continue;

    /* 把連字號／空白放寬：glp-1 也接受 glp1；post-quantum 也接受 post quantum */
    const loose = esc.replace(/[-\s]+/g, '[-\\s]?');

    if (isAscii(raw)) {
      /* 英文：左右加詞邊界。
         左邊界用 (?:^|[^A-Za-z0-9]) 而非 \b，
         因為 \b 在 "p/e" 這種以符號開頭的詞上不可靠。 */
      parts.push('(?:^|[^A-Za-z0-9])' + loose + '(?![A-Za-z0-9])');
    } else {
      /* 中文：直接字面比對，不加邊界 */
      parts.push(loose);
    }
  }

  /* 中文標籤本身也要能命中。
     ────────────────────────────────────────────────────────
     初版只把 aliases（英文）編進正則，實測「量子概念」這個中文
     關鍵字完全比對不到——因為 aliases 裡只有 quantum。
     但 news-keywords 產出的關鍵字是**中文標籤**，
     而概念庫的 label 也是中文，兩者本來就該直接對得上。 */
  const zhLabel = String(concept.label || '').trim();
  if (zhLabel) {
    /* 去掉括號補充說明：「減肥藥（GLP-1）」→ 比對「減肥藥」與「GLP-1」 */
    const base = zhLabel.replace(/[（(][^）)]*[）)]/g, '').trim();
    if (base && base.length >= 2) {
      parts.push(base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    }
  }

  if (!parts.length) { reCache.set(concept.id, null); return null; }
  const re = new RegExp('(?:' + parts.join('|') + ')', 'i');
  reCache.set(concept.id, re);
  return re;
}

/**
 * 從一批新聞中找出命中的概念。
 *
 * @param {Array}  articles  [{ title, body }]
 * @param {object} opts      { maxConcepts, minDocs }
 * @returns {Array} [{ id, label, theme, thesis, hits, docIndexes, ... }]
 *
 * 為什麼要回傳 docIndexes：與 news-keywords 的 docIndexes 同義，
 * 讓使用者能從「概念」回查到「哪幾則新聞提到它」。沒有這個，
 * 概念分組就只是一個沒有出處的清單。
 */
function matchConcepts(articles, opts) {
  const o = opts || {};
  const list = Array.isArray(articles) ? articles : [];
  const minDocs = Number.isFinite(o.minDocs) ? o.minDocs : 1;
  const maxConcepts = Number.isFinite(o.maxConcepts) ? o.maxConcepts : DEFAULTS.maxConcepts;

  if (!list.length) return [];

  const hits = [];

  for (const c of CONCEPTS) {
    const re = aliasRegex(c);
    if (!re) continue;

    let count = 0;
    const docIndexes = [];
    /* 命中的具體詞（顯示「因為提到 X」） */
    const matchedTerms = new Set();

    for (let i = 0; i < list.length; i++) {
      const text = `${list[i].title || ''} ${list[i].body || ''}`;
      const m = text.match(re);
      if (!m) continue;
      count += 1;
      docIndexes.push(i + 1);
      /* 取命中的詞時要扣掉左邊界前綴（可能是前一個字母或空白）。
         用捕獲組會更乾淨，但 re 是多個別名串起來的，
         分組編號不固定；改用「以別名再比對一次」把前綴洗掉。 */
      let term = String(m[0]);
      const trimmed = term.replace(/^[^A-Za-z0-9\u4e00-\u9fa5]+/, '').trim();
      if (trimmed) term = trimmed;
      matchedTerms.add(term);
    }

    if (count < minDocs) continue;

    /* 分數：覆蓋率為主。命中多則新聞的概念比只被提一次的重要。 */
    const coverage = count / list.length;

    hits.push({
      id: c.id,
      label: c.label,
      theme: c.theme,
      themeLabel: (THEMES[c.theme] || {}).label || c.theme,
      themeColor: (THEMES[c.theme] || {}).color || '#64748b',
      thesis: c.thesis,
      hits: count,
      coverage: +coverage.toFixed(3),
      score: +(coverage).toFixed(3),
      matchedTerms: [...matchedTerms].map((t) => t.trim()).filter(Boolean),
      docIndexes,
      memberCount: (c.members || []).length,
    });
  }

  hits.sort((a, b) => b.score - a.score || b.hits - a.hits);
  return hits.slice(0, maxConcepts);
}

/**
 * 由概念 id 取成員清單（不帶報價）。
 * 上層拿到後自己去抓報價，再交給 `analyzeConceptMoves` 算漲跌。
 */
function membersOf(conceptId) {
  const c = CONCEPT_BY_ID[conceptId];
  if (!c) return [];
  return (c.members || []).map((m) => ({ ...m, conceptId: conceptId, conceptLabel: c.label }));
}

/**
 * 把「關鍵字」對應到股票。
 *
 * 這是需求一的核心：每個關鍵字 → 相關股票。
 *
 * ── 兩種對應來源，必須分清楚 ──────────────────────────────
 *
 * ① 概念映射：關鍵字本身是某個概念的別名（如 "quantum"）
 *    → 該概念的所有成員都算相關。關聯強度標 'concept'。
 *
 * ② 名稱直接命中：關鍵字是某檔公司的名字／代碼（如 "Rigetti"）
 *    → 只那一檔。關聯強度標 'direct'，因為它是被點名的。
 *
 * 為什麼要區分：被點名（direct）與同概念（concept）的關聯強度
 * 差很多。使用者看到「Rigetti 因新聞上漲」與「QBTS 因同族群上漲」
 * 是兩件不同的事，不該混為一談。
 *
 * @param {Array}  keywords  news-keywords 的輸出（[{label, cat, ...}]）
 * @param {Array}  articles  原始新聞（用於找公司名）
 * @returns {Array} [{ label, symbols:[{symbol,name,via,conceptId}], ... }]
 */
function mapKeywordsToStocks(keywords, articles) {
  const kws = Array.isArray(keywords) ? keywords : [];
  const list = Array.isArray(articles) ? articles : [];
  const out = [];

  /* 先把所有概念的成員建成「名稱／代碼 → 成員」的反查表，
     用於關鍵字直接命中公司名。 */
  const byName = buildMemberNameIndex();

  for (const k of kws) {
    const label = String(k.label || '').trim();
    if (!label) continue;

    const found = [];
    const seen = new Set();

    /* ① 概念映射：label 是否為某概念的別名 */
    for (const c of CONCEPTS) {
      const re = aliasRegex(c);
      if (!re || !re.test(label)) continue;
      for (const m of c.members || []) {
        if (seen.has(m.symbol)) continue;
        seen.add(m.symbol);
        found.push({
          symbol: m.symbol, name: m.name, role: m.role,
          via: 'concept', conceptId: c.id, conceptLabel: c.label,
        });
      }
    }

    /* ② 名稱／代碼直接命中 */
    const probe = label.toLowerCase();
    const direct = byName.get(probe);
    if (direct) {
      for (const m of direct) {
        if (seen.has(m.symbol)) continue;
        seen.add(m.symbol);
        found.push({
          symbol: m.symbol, name: m.name, role: m.role,
          via: 'direct', conceptId: m.conceptId, conceptLabel: m.conceptLabel,
        });
      }
    }

    /* ③ 關鍵字不是已知概念，但新聞裡出現了母體公司名
          → 這是「新聞點名但我們沒有概念歸屬」的情況。
          只在標籤本身很可能是實體名時才查，避免把
          「業績指引」這種泛詞誤認成公司。 */
    if (!found.length) {
      const looksEntity = /^[A-Z0-9.]{1,6}$/.test(label)
        || /[A-Z]/.test(label.slice(1))
        || /[\u4e00-\u9fa5]{2,}/.test(label);
      if (looksEntity) {
        const hit = byName.get(probe);
        if (hit) {
          for (const m of hit) {
            if (seen.has(m.symbol)) continue;
            seen.add(m.symbol);
            found.push({
              symbol: m.symbol, name: m.name, role: m.role,
              via: 'direct', conceptId: m.conceptId, conceptLabel: m.conceptLabel,
            });
          }
        }
      }
    }

    if (!found.length) continue;

    out.push({
      label,
      cat: k.cat || 'other',
      catLabel: k.catLabel || '',
      weight: k.weight || 0,
      /* 概念來源（去重） */
      concepts: [...new Set(found.map((f) => f.conceptLabel))],
      symbols: found,
      /* 直接命中的排前面：被點名的關聯強度高於同概念 */
      directCount: found.filter((f) => f.via === 'direct').length,
    });
  }

  /* 排序：先按關聯強度（有直接命中的優先），再按關鍵字權重 */
  out.sort((a, b) => {
    if (!!b.directCount !== !!a.directCount) return b.directCount ? 1 : -1;
    return (b.weight || 0) - (a.weight || 0);
  });

  return out;
}

/**
 * 建立「公司名 / 代碼 → 成員」反查表。
 * 快取一次，因為概念庫是靜態的。
 */
let nameIndex = null;

function buildMemberNameIndex() {
  if (nameIndex) return nameIndex;
  const idx = new Map();

  const add = (key, rec) => {
    const k = String(key || '').trim().toLowerCase();
    if (!k || k.length < 2) return;
    if (!idx.has(k)) idx.set(k, []);
    idx.get(k).push(rec);
  };

  for (const c of CONCEPTS) {
    for (const m of c.members || []) {
      const rec = {
        symbol: m.symbol, name: m.name, role: m.role,
        conceptId: c.id, conceptLabel: c.label,
      };
      add(m.symbol, rec);
      add(m.name, rec);
      /* 名稱去掉後綴（Inc.、Corp.、Holding 等）也建一筆，
         否則 "Rigetti Computing, Inc." 只認得全名。 */
      const short = String(m.name || '')
        .replace(/\b(Inc|Corp|Corporation|Ltd|Limited|Holdings?|Group|Company|Co|PLC|S\.A\.)\b\.?/gi, '')
        .replace(/[,\s]+$/, '')
        .trim();
      if (short && short !== m.name) add(short, rec);
      /* 名稱第一個詞（"Rigetti"、"IonQ"）——新聞常只用簡稱 */
      const first = String(m.name || '').split(/[\s,]+/)[0];
      if (first && first.length >= 3) add(first, rec);
    }
  }

  nameIndex = idx;
  return idx;
}

/* ============================================================
   概念漲跌分析
   ============================================================ */

/**
 * 給定一個概念與其成員的當日報價，算出「概念是否大漲」與逐檔關聯。
 *
 * @param {object} concept  matchConcepts 的單一結果
 * @param {object} quotes   { SYMBOL: { price, changePct, ok, error } }
 * @param {object} opts     { hotMedianPct, minSamples, minMembers }
 * @returns {object} 概念分析結果
 *
 * ── 為什麼用中位數而不是平均 ──────────────────────────────
 * 族群裡常有一兩檔暴漲（實測量子概念 ARQQ +20%，其餘 +2~6%）。
 * 平均值會被這一檔直接拉過門檻，讓「只有一檔在漲」誤判成
 * 「整個概念發動」。中位數對極值不敏感，才是「族群普遍性」的度量。
 *
 * 但中位數也有一個盲點：如果 8 檔裡 7 檔不動、1 檔暴漲，
 * 中位數是 0，會說「沒發動」——這其實是對的，
 * 因為那確實不是族群行情，而是個股事件。
 */
function analyzeConceptMoves(concept, quotes, opts) {
  const o = opts || {};
  const hotMedianPct = Number.isFinite(o.hotMedianPct) ? o.hotMedianPct : DEFAULTS.hotMedianPct;
  const minSamples = Number.isFinite(o.minSamples) ? o.minSamples : DEFAULTS.minSamples;
  const minMembers = Number.isFinite(o.minMembers) ? o.minMembers : DEFAULTS.minMembers;
  const maxStocks = Number.isFinite(o.maxStocksPerConcept)
    ? o.maxStocksPerConcept : DEFAULTS.maxStocksPerConcept;

  const q = quotes || {};
  const members = membersOf(concept.id);

  /* 逐檔整理：只保留有有效報價的 */
  const rows = [];
  for (const m of members) {
    const hit = q[m.symbol];
    const ok = hit && hit.ok && Number.isFinite(hit.changePct);
    rows.push({
      symbol: m.symbol,
      name: m.name,
      role: m.role,
      logic: m.logic,
      price: ok ? hit.price : null,
      changePct: ok ? +hit.changePct.toFixed(2) : null,
      ok: !!ok,
      error: ok ? null : ((hit && hit.error) || '無報價'),
    });
  }

  const valid = rows.filter((r) => r.ok);
  const pcts = valid.map((r) => r.changePct).sort((a, b) => a - b);

  /* 中位數 */
  let median = null;
  if (pcts.length) {
    const mid = Math.floor(pcts.length / 2);
    median = pcts.length % 2 ? pcts[mid] : (pcts[mid - 1] + pcts[mid]) / 2;
  }

  /* 平均（附帶提供，讓使用者看到極值影響） */
  const avg = pcts.length
    ? pcts.reduce((s, x) => s + x, 0) / pcts.length
    : null;

  const upCount = valid.filter((r) => r.changePct > 0).length;
  const downCount = valid.filter((r) => r.changePct < 0).length;

  /* 判定是否「概念大漲」：成員數夠、樣本夠、中位數過門檻 */
  const enoughMembers = members.length >= minMembers;
  const enoughSamples = valid.length >= minSamples;
  const isHot = enoughMembers && enoughSamples && median !== null && median >= hotMedianPct;

  /* 上漲的成員，按漲幅排序（這是需求三要逐檔分析的部分） */
  const gainers = valid
    .filter((r) => r.changePct > 0)
    .sort((a, b) => b.changePct - a.changePct);

  /* 顯示用的成員：優先列上漲的，不足再補跌幅最小的。
     畫面有限，讀者最想知道「誰在漲、為什麼」。 */
  let shown = gainers.slice(0, maxStocks);
  if (shown.length < maxStocks) {
    const rest = valid
      .filter((r) => r.changePct <= 0)
      .sort((a, b) => b.changePct - a.changePct);
    shown = shown.concat(rest.slice(0, maxStocks - shown.length));
  }

  /* 未能取得報價的，也要讓使用者知道（不是「不存在」，是「抓不到」） */
  const missing = rows.filter((r) => !r.ok).map((r) => r.symbol);

  return {
    conceptId: concept.id,
    label: concept.label,
    themeLabel: concept.themeLabel,
    themeColor: concept.themeColor,
    thesis: concept.thesis,
    /* 概念出現於哪幾則新聞 */
    newsIndexes: concept.docIndexes || [],
    matchedTerms: concept.matchedTerms || [],
    /* 漲跌統計 */
    stats: {
      memberCount: members.length,
      quotedCount: valid.length,
      missingCount: missing.length,
      missing,
      medianPct: median === null ? null : +median.toFixed(2),
      avgPct: avg === null ? null : +avg.toFixed(2),
      upCount,
      downCount,
      /* 族群內最大漲幅（用來描述「領漲股」） */
      maxPct: gainers.length ? gainers[0].changePct : null,
      leader: gainers.length ? gainers[0].symbol : null,
    },
    isHot,
    /* 為什麼判定為熱門／不熱門（一句話，前端直接顯示） */
    verdict: buildVerdict({
      label: concept.label, isHot, median, avg, upCount, downCount,
      valid: valid.length, members: members.length,
      enoughSamples, enoughMembers, hotMedianPct,
    }),
    gainers: gainers.length,
    stocks: shown,
    /* 全部成員的原始漲跌（未截斷），供上層做其他統計 */
    allRows: rows,
  };
}

/**
 * 產生「概念是否發動」的判定說明。
 * 這段話要能解釋「為什麼說它漲／沒漲」，不是只給結論。
 */
function buildVerdict(x) {
  const parts = [];
  if (!x.enoughMembers) {
    return `成員僅 ${x.members} 檔，樣本不足以判定族群走勢。`;
  }
  if (!x.enoughSamples) {
    return `僅取得 ${x.valid} 檔報價，樣本不足以判定族群走勢。`;
  }
  if (x.isHot) {
    parts.push(`${x.label}當日發動：${x.valid} 檔成員中 ${x.upCount} 檔上漲，漲幅中位數 ${x.median.toFixed(2)}%`);
    if (x.avg !== null && Math.abs(x.avg - x.median) >= 1.5) {
      parts.push(`平均 ${x.avg.toFixed(2)}% 與中位數差距較大，代表漲勢集中在少數個股`);
    }
    return parts.join('；') + '。';
  }
  /* 未達門檻 */
  const gap = (x.hotMedianPct - x.median).toFixed(2);
  if (x.median > 0) {
    parts.push(`${x.label}偏強但未達發動門檻：漲幅中位數 ${x.median.toFixed(2)}%，距門檻 ${x.hotMedianPct}% 還差 ${gap} 個百分點`);
  } else if (x.median === 0) {
    const flat = x.valid - x.upCount - (x.downCount || 0);
    parts.push(`${x.label}當日持平（中位數 0%）：${x.upCount} 檔漲、${x.downCount || 0} 檔跌${flat > 0 ? `、${flat} 檔平盤` : ''}`);
  } else {
    parts.push(`${x.label}當日走弱：漲幅中位數 ${x.median.toFixed(2)}%，${x.upCount} 檔上漲、${x.downCount || 0} 檔下跌`);
  }
  return parts.join('；') + '。';
}

/* ============================================================
   逐檔關聯敘述
   ============================================================ */

/**
 * 把一檔成員的 role / logic / 當日漲跌，組成一句「它與概念的關聯」。
 *
 * ── 為什麼不直接用 logic ──────────────────────────────────
 * logic 是靜態的（這檔公司在概念裡扮演什麼角色），
 * 但需求要的是「該股與概念的具體關聯與邏輯」在**當日**的版本：
 * 它今天漲是因為概念，還是因為自己？
 *
 * 所以要把「靜態角色」與「當日漲幅相對族群中位數的位置」結合：
 *   漲幅 ≈ 中位數 → 跟漲，屬於族群行情
 *   漲幅 >> 中位數 → 領漲，可能有個股催化劑
 *   漲幅 << 中位數但為正 → 補漲落後／彈性較低
 * 這個對照才是「關聯分析」，而不是把角色描述重念一遍。
 *
 * @param {object} row      成員列（含 changePct）
 * @param {object} stats    analyzeConceptMoves 的 stats
 * @param {boolean} isHot   概念是否發動
 */
function describeStockLink(row, stats, isHot) {
  if (!row || !row.ok || !Number.isFinite(row.changePct)) {
    return {
      kind: 'na',
      tag: '無報價',
      text: `${row && row.symbol ? row.symbol : '該股'}當日報價未取得，無法判斷它與族群的相對位置。`,
    };
  }

  const med = stats && Number.isFinite(stats.medianPct) ? stats.medianPct : 0;
  const leader = stats && stats.leader ? stats.leader : null;
  const diff = row.changePct - med;
  /* 只有族群中最高的那檔才叫「領漲」。
     初版用「高於中位數 3 個百分點就標領漲」，實測 8 檔裡有 2 檔
     同時被標成領漲（ARQQ +20% 與 QBTS +6.6%）——
     一個族群只能有一個領頭，否則「領漲」就失去鑑別度，
     讀者會以為是好幾檔齊頭並進。 */
  const isLeader = leader && row.symbol === leader && diff >= 3;

  let kind = 'inline';
  let tag = '跟漲';
  let text = '';

  /* 先處理「下跌」這個分支，再處理上漲的強弱。
     ────────────────────────────────────────────────────────
     初版把「漲幅低於中位數」一律標成「落後補漲」，實測就出現
     「GOOGL −2.78%：漲 −2.78%」這種自相矛盾的句子——
     下跌的股票不能說「漲」，也不能說「補漲」（那意味著它還在上漲）。
     這是顯而易見但只有真的跑過資料才會暴露的錯。 */
  if (row.changePct <= 0) {
    if (isHot) {
      kind = 'counter';
      tag = '逆勢下跌';
      text = `跌 ${Math.abs(row.changePct).toFixed(2)}%，在族群普漲（中位數 ${med.toFixed(2)}%）時逆勢走弱——說明它的股價主要由自身因素驅動，概念題材對它沒有拉動力。`;
    } else {
      kind = 'weak';
      tag = '同步走弱';
      text = `跌 ${Math.abs(row.changePct).toFixed(2)}%，與族群方向一致，非個股異常。`;
    }
    return { kind, tag, text };
  }

  if (!isHot) {
    /* 概念沒發動，就不該說「跟漲」——那只描述族群，不描述個股 */
    kind = 'own';
    tag = '個股行情';
    text = `概念整體未發動（中位數 ${med.toFixed(2)}%），這檔上漲 ${row.changePct.toFixed(2)}% 屬個股因素，不宜歸因於概念題材。`;
  } else if (isLeader) {
    kind = 'leader';
    tag = '領漲';
    text = `漲 ${row.changePct.toFixed(2)}%，高於族群中位數 ${diff.toFixed(2)} 個百分點，是這波漲幅最大的成員——通常有個股催化劑疊加族群行情。`;
  } else if (diff >= 3) {
    /* 次強的：確實明顯強於族群，但不是領頭 */
    kind = 'strong';
    tag = '強於族群';
    text = `漲 ${row.changePct.toFixed(2)}%，高於族群中位數 ${diff.toFixed(2)} 個百分點，漲勢明顯強於同族群，但非領頭。`;
  } else if (diff <= -2) {
    kind = 'laggard';
    tag = '漲勢落後';
    text = `漲 ${row.changePct.toFixed(2)}%，低於族群中位數 ${Math.abs(diff).toFixed(2)} 個百分點，屬於彈性較低或反應較慢的成員。`;
  } else {
    kind = 'inline';
    tag = '跟漲';
    text = `漲 ${row.changePct.toFixed(2)}%，與族群中位數 ${med.toFixed(2)}% 接近，屬概念行情帶動。`;
  }

  return { kind, tag, text };
}

/* ============================================================
   對外主函式
   ============================================================ */

/**
 * 一次做完「概念命中 → 成員 → 漲跌 → 逐檔關聯」。
 *
 * 上層只需要提供 quotes（已抓好的報價），
 * 這樣報價策略（並行數、逾時、快取）留在 server，模組保持純粹。
 *
 * @param {Array}  articles 新聞
 * @param {object} quotes   { SYMBOL: { ok, price, changePct } }
 * @param {object} opts
 * @returns {object} { concepts: [...], hot: [...], stats: {...} }
 */
function buildConceptGroups(articles, quotes, opts) {
  const o = opts || {};

  const matched = matchConcepts(articles, {
    maxConcepts: Number.isFinite(o.maxConcepts) ? o.maxConcepts : DEFAULTS.maxConcepts,
    minDocs: Number.isFinite(o.minDocs) ? o.minDocs : 1,
  });

  const groups = matched.map((c) => {
    const a = analyzeConceptMoves(c, quotes, o);
    /* 逐檔加上關聯敘述 */
    a.stocks = a.stocks.map((s) => ({
      ...s,
      link: describeStockLink(s, a.stats, a.isHot),
    }));
    return a;
  });

  const hot = groups.filter((g) => g.isHot);

  return {
    concepts: groups,
    hot,
    stats: {
      conceptCount: groups.length,
      hotCount: hot.length,
      /* 所有概念的成員去重後總數（讓使用者知道關聯到幾檔） */
      symbolCount: new Set(
        groups.flatMap((g) => (g.allRows || []).filter((r) => r.ok).map((r) => r.symbol))
      ).size,
      quotedSymbols: [...new Set(
        groups.flatMap((g) => (g.allRows || []).filter((r) => r.ok).map((r) => r.symbol))
      )],
    },
  };
}

/**
 * 收集一組概念所需的全部報價代碼（去重）。
 * server 拿到這份清單後再決定怎麼並行抓。
 */
function collectSymbols(articles, opts) {
  const matched = matchConcepts(articles, {
    maxConcepts: Number.isFinite(opts && opts.maxConcepts)
      ? opts.maxConcepts : DEFAULTS.maxConcepts,
    minDocs: Number.isFinite(opts && opts.minDocs) ? opts.minDocs : 1,
  });
  const set = new Set();
  for (const c of matched) {
    for (const m of membersOf(c.id)) set.add(m.symbol);
  }
  return { symbols: [...set], concepts: matched };
}

/**
 * 完整覆蓋版的關鍵字 → 股票映射。
 *
 * 為什麼需要另一個函式，而不是改 mapKeywordsToStocks：
 *   mapKeywordsToStocks 的契約是「回傳有對應股票的關鍵字」，
 *   沒有對應的直接丟掉。那個契約是對的——它的名字叫「映射」，
 *   映射不到的東西本來就不在輸出裡。
 *
 *   但需求一說的是「識別**每個**關鍵字所對應的相關股票」。
 *   「這個關鍵字沒有對應股票」本身就是一種識別結果：
 *   「營收」「獲利」「估值」是財務面泛詞，不指向特定公司，
 *   這是有意義的資訊，不該靜默消失。使用者看到七個關鍵字
 *   只出來一行，會以為功能壞了，而不是理解成「另外六個不指向個股」。
 *
 *   所以這裡回傳完整清單，每一筆都帶 mapped 布林值與 reason 說明。
 *   既有函式的行為完全不動，避免破壞已驗證的 116 項斷言。
 *
 * @param {Array} keywords  report.keywords.items
 * @param {Array} articles  新聞原文（保留給未來用母體新聞點名補強）
 * @returns {{items:Array, mappedCount:number, totalCount:number, coverage:number}}
 */
function mapKeywordsToStocksFull(keywords, articles) {
  const kws = Array.isArray(keywords) ? keywords : [];
  const mapped = mapKeywordsToStocks(kws, articles);
  const byLabel = new Map();
  for (const m of mapped) byLabel.set(m.label, m);

  const items = [];
  for (const k of kws) {
    const label = String((k && k.label) || '').trim();
    if (!label) continue;
    const hit = byLabel.get(label);
    if (hit) {
      items.push({ ...hit, mapped: true, reason: null });
      continue;
    }
    /* 沒有對應股票 —— 說明原因，而不是讓它消失 */
    const isFin = (k.cat === 'financial');
    items.push({
      label,
      cat: k.cat || 'other',
      catLabel: k.catLabel || '',
      weight: k.weight || 0,
      concepts: [],
      symbols: [],
      directCount: 0,
      mapped: false,
      reason: isFin
        ? '財務面泛詞，不指向特定公司'
        : '未命中概念庫成員，也未在新聞中被點名為個股',
    });
  }

  const mappedCount = items.filter((x) => x.mapped).length;
  const totalCount = items.length;
  return {
    items,
    mappedCount,
    totalCount,
    coverage: totalCount ? mappedCount / totalCount : 0,
  };
}

module.exports = {
  CONCEPTS,
  CONCEPT_BY_ID,
  THEMES,
  DEFAULTS,
  matchConcepts,
  membersOf,
  mapKeywordsToStocks,
  mapKeywordsToStocksFull,
  analyzeConceptMoves,
  describeStockLink,
  buildConceptGroups,
  collectSymbols,
  buildMemberNameIndex,
  buildVerdict,
};
