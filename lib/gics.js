'use strict';

/**
 * GICS 版塊 → 子產業 的階層字典
 * ================================
 *
 * 需求（2026-11 版塊熱力圖細分化）：
 *   「每個版塊依主營收入業務拆分為子領域（例如藥品開發、手術技術、AI、晶片等），
 *     並以子領域作為熱力圖的可視單位。」
 *
 * ── 為什麼用 GICS 子產業，而不是自己編一套分類 ──────────────
 *   1. 母體（S&P 500）本身自帶 GICS 分類。Wikipedia 的成分股表就有
 *      `GICS Sub-Industry` 欄，與 `GICS Sector` 同一張表、同一列。
 *      自己編一套等於要為 500 檔各寫一次對照，那是一份必然會過期的
 *      手工維護表 —— 不是資料，是負債。
 *   2. GICS 是全球機構在用的標準，使用者查任何一檔股票都會看到同樣的
 *      分類名稱，對得上外面的世界。
 *   3. 子產業是「主營收入業務」最接近的公開近似。真正的營收拆分
 *      （例如 NVDA 的資料中心 vs 遊戲）需要 10-K 的 segment 揭露，
 *      而那在免費資料源拿不到、且格式各異。子產業是可自動化取得、
 *      可稽核、且與業務實質高度相關的最佳替代。
 *
 * ── 為什麼中文標籤要寫死在程式裡，而不是查表時才翻譯 ──────────
 *   翻譯是**語意決策**，不是資料轉換。「Health Care Equipment」要翻成
 *   「醫療保健設備」還是「手術技術」，取決於使用者想看什麼（這次需求
 *   舉的例子是「手術技術」）。這種判斷必須是一次性的、可 review 的，
 *   而不是每次執行都問一次模型（那會漂移，同一檔股票今天叫 A 明天叫 B）。
 *
 * ── 為什麼不放在 pool-us-500.json 裡 ──────────────────────────
 *   快照檔是「某一天抓到的成分股」，它會重新產生；中文標籤是常數，
 *   不會變。放進快照會讓每次重生都重抄 126 筆翻譯，diff 變得無法閱讀，
 *   而且任何一筆打錯字都會被下一次重生靜默蓋掉。翻譯留在程式裡，
 *   快照只存英文原名（單一真相），顯示時才做映射。
 */

/**
 * 11 個 GICS 版塊。
 *
 * key    SPDR 產業 ETF 代碼（沿用 lib/rrg.js 的既有鍵，供 sector-holdings /
 *        treemap 直接對接，不新增第二套識別碼）
 * gics   Wikipedia / GICS 官方英文名（快照裡存的就是這個）
 * label  中文全名
 * short  中文簡稱（熱力圖標題列用，越短越好）
 * color  沿用 lib/rrg.js 的配色（同一個版塊在整個站上必須同一個顏色，
 *        否則使用者在 RRG 看到藍色的科技、在熱力圖看到紅色的科技，
 *        會以為是兩個不同的東西）
 */
const SECTORS = [
  { key: 'XLK', gics: 'Information Technology', label: '資訊科技', short: '科技', color: '#2563eb' },
  { key: 'XLF', gics: 'Financials', label: '金融', short: '金融', color: '#0891b2' },
  { key: 'XLV', gics: 'Health Care', label: '醫療保健', short: '醫療', color: '#7c3aed' },
  { key: 'XLY', gics: 'Consumer Discretionary', label: '非必需消費', short: '非必需', color: '#db2777' },
  { key: 'XLP', gics: 'Consumer Staples', label: '必需消費', short: '必需', color: '#65a30d' },
  { key: 'XLE', gics: 'Energy', label: '能源', short: '能源', color: '#ea580c' },
  { key: 'XLI', gics: 'Industrials', label: '工業', short: '工業', color: '#0d9488' },
  { key: 'XLB', gics: 'Materials', label: '原物料', short: '原物料', color: '#a16207' },
  { key: 'XLRE', gics: 'Real Estate', label: '房地產', short: '房地產', color: '#c026d3' },
  { key: 'XLU', gics: 'Utilities', label: '公用事業', short: '公用', color: '#475569' },
  { key: 'XLC', gics: 'Communication Services', label: '通訊服務', short: '通訊', color: '#dc2626' },
];

const SECTOR_BY_GICS = new Map(SECTORS.map((s) => [s.gics, s]));
const SECTOR_BY_KEY = new Map(SECTORS.map((s) => [s.key, s]));

/**
 * GICS 子產業 → 中文標籤（共 126 個，對應 S&P 500 實際出現的全部子產業）。
 *
 * 為什麼是 126 而不是 GICS 完整的 163 個：
 *   這裡只列「S&P 500 母體裡真的會出現」的子產業。列出用不到的 37 個
 *   只會讓這張表看起來更完整，實際上多了一批永遠不會被顯示、
 *   也永遠不會被測試到的死條目。
 *
 * 維護方式：`node scripts/build-pool.js` 會在寫檔前檢查「快照裡每個子產業
 * 都有中文標籤」，缺一個就讓建置失敗。所以新增成分股導致出現新子產業時，
 * 不會靜默顯示英文，而是直接擋下來，逼人補翻譯。
 */
const SUB_INDUSTRY_ZH = {
  /* ---- Communication Services（9）---- */
  'Advertising': '廣告',
  'Broadcasting': '廣播電視',
  'Cable & Satellite': '有線與衛星',
  'Integrated Telecommunication Services': '綜合電信服務',
  'Interactive Home Entertainment': '互動家庭娛樂',
  'Interactive Media & Services': '互動媒體與服務',
  'Movies & Entertainment': '影視娛樂',
  'Publishing': '出版',
  'Wireless Telecommunication Services': '無線電信服務',

  /* ---- Consumer Discretionary（19）---- */
  'Apparel Retail': '服飾零售',
  'Apparel, Accessories & Luxury Goods': '服飾配件與精品',
  'Automobile Manufacturers': '汽車製造',
  'Automotive Parts & Equipment': '汽車零件與設備',
  'Automotive Retail': '汽車零售',
  'Broadline Retail': '綜合零售',
  'Casinos & Gaming': '賭場與博彩',
  'Computer & Electronics Retail': '電腦與電子零售',
  'Consumer Electronics': '消費電子',
  'Distributors': '經銷商',
  'Footwear': '鞋類',
  'Home Improvement Retail': '家居裝修零售',
  'Homebuilding': '住宅建造',
  'Homefurnishing Retail': '家居用品零售',
  'Hotels, Resorts & Cruise Lines': '酒店度假與郵輪',
  'Leisure Products': '休閒產品',
  'Other Specialty Retail': '其他專門零售',
  'Restaurants': '餐飲',
  'Specialized Consumer Services': '專門消費服務',

  /* ---- Consumer Staples（10）---- */
  'Agricultural Products & Services': '農產品與服務',
  'Consumer Staples Merchandise Retail': '必需消費品零售',
  'Distillers & Vintners': '釀酒',
  'Food Distributors': '食品經銷',
  'Food Retail': '食品零售',
  'Household Products': '家庭用品',
  'Packaged Foods & Meats': '包裝食品與肉品',
  'Personal Care Products': '個人護理產品',
  'Soft Drinks & Non-alcoholic Beverages': '軟飲與非酒精飲料',
  'Tobacco': '菸草',

  /* ---- Energy（5）---- */
  'Integrated Oil & Gas': '綜合石油與天然氣',
  'Oil & Gas Equipment & Services': '油氣設備與服務',
  'Oil & Gas Exploration & Production': '油氣探勘與生產',
  'Oil & Gas Refining & Marketing': '油氣煉製與銷售',
  'Oil & Gas Storage & Transportation': '油氣儲運',

  /* ---- Financials（13）---- */
  'Asset Management & Custody Banks': '資產管理與託管',
  'Consumer Finance': '消費金融',
  'Diversified Banks': '多元化銀行',
  'Financial Exchanges & Data': '金融交易所與數據',
  'Insurance Brokers': '保險經紀',
  'Investment Banking & Brokerage': '投資銀行與證券',
  'Life & Health Insurance': '人壽與健康保險',
  'Multi-Sector Holdings': '多元控股',
  'Multi-line Insurance': '綜合保險',
  'Property & Casualty Insurance': '產物與意外保險',
  'Regional Banks': '區域銀行',
  'Reinsurance': '再保險',
  'Transaction & Payment Processing Services': '交易與支付服務',

  /* ---- Health Care（10）---- */
  'Biotechnology': '生物科技',
  'Health Care Distributors': '醫療經銷',
  'Health Care Equipment': '醫療手術設備',
  'Health Care Facilities': '醫療設施',
  'Health Care Services': '醫療服務',
  'Health Care Supplies': '醫療耗材',
  'Health Care Technology': '醫療科技',
  'Life Sciences Tools & Services': '生命科學工具與服務',
  'Managed Health Care': '管理式醫療',
  'Pharmaceuticals': '藥品開發',

  /* ---- Industrials（20）---- */
  'Aerospace & Defense': '航太與國防',
  'Agricultural & Farm Machinery': '農業機械',
  'Air Freight & Logistics': '航空貨運與物流',
  'Building Products': '建築產品',
  'Cargo Ground Transportation': '陸運貨運',
  'Construction & Engineering': '營造與工程',
  'Construction Machinery & Heavy Transportation Equipment': '工程機械與重運設備',
  'Data Processing & Outsourced Services': '資料處理與外包',
  'Diversified Support Services': '多元化支援服務',
  'Electrical Components & Equipment': '電氣元件與設備',
  'Environmental & Facilities Services': '環保與設施服務',
  'Heavy Electrical Equipment': '重型電氣設備',
  'Human Resource & Employment Services': '人力資源與就業',
  'Industrial Conglomerates': '工業集團',
  'Industrial Machinery & Supplies & Components': '工業機械與零件',
  'Passenger Airlines': '客運航空',
  'Passenger Ground Transportation': '陸運客運',
  'Rail Transportation': '鐵路運輸',
  'Research & Consulting Services': '研究與顧問服務',
  'Trading Companies & Distributors': '貿易與經銷',

  /* ---- Information Technology（12）---- */
  'Application Software': '應用軟體',
  'Communications Equipment': '通訊設備',
  'Electronic Components': '電子元件',
  'Electronic Equipment & Instruments': '電子設備與儀器',
  'Electronic Manufacturing Services': '電子製造服務',
  'IT Consulting & Other Services': 'IT 顧問與服務',
  'Internet Services & Infrastructure': '網路服務與基礎設施',
  'Semiconductor Materials & Equipment': '半導體材料與設備',
  'Semiconductors': '半導體晶片',
  'Systems Software': '系統軟體',
  'Technology Distributors': '科技經銷',
  'Technology Hardware, Storage & Peripherals': '科技硬體與儲存周邊',

  /* ---- Materials（10）---- */
  'Commodity Chemicals': '大宗化學品',
  'Construction Materials': '建材',
  'Copper': '銅',
  'Fertilizers & Agricultural Chemicals': '肥料與農用化學品',
  'Gold': '黃金',
  'Industrial Gases': '工業氣體',
  'Metal, Glass & Plastic Containers': '金屬玻璃塑膠容器',
  'Paper & Plastic Packaging Products & Materials': '紙塑包裝',
  'Specialty Chemicals': '特用化學品',
  'Steel': '鋼鐵',

  /* ---- Real Estate（13）---- */
  'Data Center REITs': '資料中心 REITs',
  'Health Care REITs': '醫療保健 REITs',
  'Hotel & Resort REITs': '酒店度假 REITs',
  'Industrial REITs': '工業 REITs',
  'Multi-Family Residential REITs': '多戶住宅 REITs',
  'Office REITs': '辦公 REITs',
  'Other Specialized REITs': '其他專門 REITs',
  'Real Estate Services': '房地產服務',
  'Retail REITs': '零售 REITs',
  'Self-Storage REITs': '自助倉儲 REITs',
  'Single-Family Residential REITs': '單戶住宅 REITs',
  'Telecom Tower REITs': '電信塔 REITs',
  'Timber REITs': '林木 REITs',

  /* ---- Utilities（5）---- */
  'Electric Utilities': '電力公用事業',
  'Gas Utilities': '燃氣公用事業',
  'Independent Power Producers & Energy Traders': '獨立發電與能源交易',
  'Multi-Utilities': '綜合公用事業',
  'Water Utilities': '自來水公用事業',
};

/* ---------------- 查詢 API ---------------- */

/** 英文版塊名 → 版塊定義；未知回 null（呼叫端必須能處理，不可假設一定命中） */
function sectorByGics(gicsName) {
  return SECTOR_BY_GICS.get(String(gicsName || '').trim()) || null;
}

/** ETF 代碼（XLK…）→ 版塊定義 */
function sectorByKey(key) {
  return SECTOR_BY_KEY.get(String(key || '').trim().toUpperCase()) || null;
}

/**
 * 子產業中文標籤。
 *
 * 查不到時**原樣回傳英文**，而不是回 '未知'：
 *   英文至少還是可讀的分類名，使用者能自己理解；'未知' 把資訊完全抹掉，
 *   而且會讓「翻譯漏了一個」看起來像「分類失敗」。
 * 但建置腳本 `build-pool.js --check` 會把「有英文沒中文」視為錯誤，
 * 所以顯示英文只是執行期的降級，不是常態。
 */
function subIndustryZh(en) {
  const k = String(en || '').trim();
  if (!k) return null;
  return SUB_INDUSTRY_ZH[k] || k;
}

/** 子產業是否有中文翻譯（建置腳本用來驗證） */
function hasZh(en) {
  return Object.prototype.hasOwnProperty.call(SUB_INDUSTRY_ZH, String(en || '').trim());
}

/**
 * 子產業的穩定鍵。
 *
 * 為什麼不直接用英文名當 key：
 *   英文名含空格、逗號、&、斜線（"Apparel, Accessories & Luxury Goods"），
 *   放進 HTML 的 data-* 屬性、URL 查詢字串、CSS 選擇器都要轉義，
 *   少轉一處就是一個 bug。用 slug 就沒有這個問題。
 * 衝突處理：slug 相同時附加遞增序號 —— 寧可鍵難看，也不要兩個不同
 *   子產業共用一個鍵（那會讓熱力圖把兩組合併成一組，而且靜默無錯）。
 */
function slugify(en) {
  return String(en || '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}

let slugCache = null;

/** 全部子產業的 { key, labelEn, label } 清單（依 labelEn 排序，輸出穩定） */
function subIndustries() {
  if (slugCache) return slugCache;
  const used = new Map();
  const out = [];
  for (const en of Object.keys(SUB_INDUSTRY_ZH).sort()) {
    let key = slugify(en);
    if (!key) key = 'sub';
    const seen = used.get(key) || 0;
    used.set(key, seen + 1);
    if (seen > 0) key = `${key}-${seen + 1}`;
    out.push({ key, labelEn: en, label: SUB_INDUSTRY_ZH[en] });
  }
  slugCache = out;
  return out;
}

/** 英文子產業名 → slug */
function subKey(en) {
  const k = String(en || '').trim();
  if (!k) return null;
  const hit = subIndustries().find((s) => s.labelEn === k);
  return hit ? hit.key : slugify(k) || null;
}

/** 建置／測試用：字典本身的自我檢查 */
function audit() {
  const problems = [];
  const zh = Object.keys(SUB_INDUSTRY_ZH);
  if (zh.length !== 126) problems.push(`中文標籤應為 126 筆，實際 ${zh.length}`);
  const keys = new Set();
  for (const s of subIndustries()) {
    if (keys.has(s.key)) problems.push(`slug 重複：${s.key}`);
    keys.add(s.key);
    if (!s.label || s.label === s.labelEn) problems.push(`缺中文翻譯：${s.labelEn}`);
  }
  if (SECTORS.length !== 11) problems.push(`版塊應為 11 個，實際 ${SECTORS.length}`);
  return problems;
}

module.exports = {
  SECTORS,
  SUB_INDUSTRY_ZH,
  sectorByGics,
  sectorByKey,
  subIndustryZh,
  subIndustries,
  subKey,
  hasZh,
  slugify,
  audit,
};
