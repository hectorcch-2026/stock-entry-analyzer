'use strict';

/**
 * 市場狀態（regime）判定
 * ================================================================
 *
 * ── 這個模組要回答什麼問題 ──────────────────────────────────
 *
 * 「現在是不是適合做多的環境？」
 *
 * 為什麼需要這個問題：目前的 Gate 只看**個股自己**的均線結構
 * （G9 Stage 2）。但在大盤跌破 200 日均線的環境裡，個股符合 Stage 2
 * 的數量會劇烈減少，而「還符合」的那幾檔往往是逆勢抗跌的少數——
 * 它們的相對強度很高，於是在五因子評分裡拿到接近滿分的 RS，
 * 看起來像「最好的機會」，實際上是在逆風中挑最強的個股。
 *
 * 這不是策略錯誤，是**缺少一層環境判斷**。同一個進場規則在
 * 多頭與空頭環境下的期望值不同，而使用者看到的清單長得一樣。
 *
 * ── 為什麼用指數本身，而不是用「通過率」反推 ────────────────
 *
 * 一個很自然的想法是：用「本輪通過 Gate 的比例」當市場狀態指標。
 * 但那是**循環論證**——我們想用 regime 來解釋通過率，就不能用
 * 通過率來定義 regime。而且通過率同時受門檻設定影響，門檻一調，
 * 「市場狀態」也跟著變，這個指標就沒有意義了。
 *
 * 所以這裡只用 SPY 自己的價格與均線，與任何篩選門檻完全無關。
 *
 * ── 為什麼不用 SPY 的 RSI 或 MACD ──────────────────────────
 * 那些是短中期動能指標，翻轉頻繁。regime 要的是「環境」而不是
 * 「訊號」，所以用 200 日均線（長期機構成本區）與其斜率。
 * 這與 Minervini 對個股的判定邏輯一致，只是套用在指數上。
 */

const ind = require('./indicators');

/** 判定用到的均線期間。200 日是長期趨勢的業界共識 */
const MA_LONG = 200;
const MA_MID = 50;
/** 長均線斜率回看的交易日數（約一個月），避免日間雜訊翻轉方向 */
const SLOPE_BARS = 20;

/**
 * 四種狀態。
 *
 * 為什麼要四種而不是「多頭／空頭」兩種：
 *   兩種狀態無法區分「剛跌破」與「跌很久了」，而兩者的操作含意
 *   完全不同——前者是「可能只是回檔」，後者是「趨勢已變」。
 *   四種狀態能表達「轉折」這個資訊，那正是使用者最需要知道的。
 */
const REGIMES = {
  bull: {
    key: 'bull',
    label: '多頭',
    tone: 'good',
    hint: '指數在長期均線之上且均線上揚，個股突破的成功率較高',
  },
  caution: {
    key: 'caution',
    label: '轉弱',
    tone: 'warn',
    hint: '指數仍在長期均線之上，但均線已走平或下彎——突破容易失敗',
  },
  recovery: {
    key: 'recovery',
    label: '復甦',
    tone: 'warn',
    hint: '指數跌破長期均線但已回升，趨勢尚未確認，宜小倉試單',
  },
  bear: {
    key: 'bear',
    label: '空頭',
    tone: 'bad',
    hint: '指數在長期均線之下且均線下彎，逆勢選股風險高',
  },
  unknown: {
    key: 'unknown',
    label: '無法判定',
    tone: 'muted',
    hint: '缺少指數資料，本次不做環境判斷',
  },
};

/**
 * 依價格與均線關係判定狀態。
 *
 * 純函式：只吃數字，不碰網路，方便測試與重用。
 *
 * ── 為什麼這裡全部用 Number.isFinite，而不是全域 isFinite ──────
 *
 * 這是本模組自己的測試（C1／C3）抓到的：第一版寫 `!isFinite(ma200)`，
 * 但 **`isFinite(null) === true`**（null 先被轉成 0）。於是
 * `ma200 = null` 時守衛放行，接著在 `ma200.toFixed(2)` 拋 TypeError。
 *
 * 這與 screener.flatten() 的 baseRate20 事故是**同一個語言陷阱**。
 * 我在同一天修完那個 bug，卻在這裡又犯一次——這說明「記得要用正確的
 * 函式」是不夠的，必須讓錯誤的那個在語意上就不可能通過。
 *
 * 全域 isFinite 的語意是「能否轉成有限數字」（所以 null、''、[] 都算），
 * Number.isFinite 才是「它本身就是有限數字」。後者是這裡唯一正確的。
 *
 * @param {{price:number, ma50:number|null, ma200:number|null, ma200Slope:number|null}} p
 * @returns {{key,label,tone,hint,detail}}
 */
function classify(p) {
  const { price, ma200, ma200Slope, ma50 } = p || {};
  const num = (v) => (Number.isFinite(v) ? v : null);
  const px = num(price);
  const long = num(ma200);
  const slope = num(ma200Slope);
  const mid = num(ma50);

  if (px == null || long == null) {
    return { ...REGIMES.unknown, detail: '缺少指數價格或 200 日均線' };
  }

  const aboveLong = px >= long;
  const rising = slope == null ? null : slope > 0;

  let key;
  if (aboveLong && rising === true) key = 'bull';
  else if (aboveLong && rising !== true) key = 'caution';
  else if (!aboveLong && rising === true) key = 'recovery';
  else key = 'bear';

  const distPct = ((px - long) / long) * 100;
  const detail = `指數 ${px.toFixed(2)}，200 日均線 ${long.toFixed(2)}`
    + `（${distPct >= 0 ? '高於' : '低於'} ${Math.abs(distPct).toFixed(1)}%）`
    + (slope != null
      ? `，均線斜率 ${slope >= 0 ? '+' : ''}${(slope * 100).toFixed(2)}%／${SLOPE_BARS} 日`
      : '，無法計算均線斜率（資料不足）')
    + (mid != null ? `，50 日均線 ${mid.toFixed(2)}` : '');

  return { ...REGIMES[key], detail, distPct: +distPct.toFixed(2) };
}

/**
 * 從指數的 K 線算出 regime。
 *
 * @param {Array<{c:number}>} candles 指數日線（至少 200 根）
 * @returns {object} 同 classify()，另附資料根數
 */
function fromCandles(candles) {
  const list = Array.isArray(candles) ? candles : [];
  /*
   * 收盤價的正規化：這裡也**不能用全域 isFinite 當過濾器**。
   *
   * 第一版寫 `.filter((v) => isFinite(v))`。因為 isFinite('') === true、
   * isFinite(null) === true，那些「看起來有值其實沒有」的 K 線會被
   * **計入根數**。於是 closes.length 可能是 240，但真正有效的只有 200——
   * 剛好跨過 220 根的門檻，於是拿一堆 null 去算均線。
   *
   * 這個 bug 不會拋錯（後面的 classify 會把它擋成 unknown），
   * 所以它比會炸的那一種更難發現：回報的根數是假的，而根數正是
   * 使用者判斷「這個結論可不可信」的唯一依據。
   *
   * 空字串另外處理：Number('') === 0 會把「沒有值」變成一個
   * 看似合理的價格 0。所以字串必須 trim 後非空才轉。
   */
  const toClose = (c) => {
    const v = c && typeof c === 'object' ? c.c : c;
    if (Number.isFinite(v)) return v;
    if (typeof v === 'string' && v.trim() !== '') {
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    }
    return null;
  };
  const closes = list.map(toClose).filter((v) => v !== null);

  /*
   * ── 為什麼「濾掉 null」還不夠，必須檢查缺口位置 ──────────────
   *
   * 我一開始以為「把 null 濾掉就安全了」。實測（E2）證明不是：
   * 在 260 根裡插 30 個 null，濾掉後仍剩 230 根 ≥ 220，
   * 於是照樣計算——而且算出來的 ma200 **是錯的**（379.75 → 367）。
   *
   * 原因是 sma() 只認位置不認日期。濾掉 null 後，陣列被**壓縮**了：
   * 第 200~229 天被擠掉，第 230 天的價格滑到第 200 天的格子上。
   * 於是「最近 200 日平均」實際上是「最近 230 日裡沒壞的那 200 根」，
   * 它橫跨的日曆區間比 200 日更長、也更舊。
   *
   * 更糟的是偏差方向固定：缺口在中段或尾段時，被排除的多是較新的
   * 價格，剩下的平均偏向較早（通常較低）的價格 → 均線偏低 →
   * 價格「看起來」站上均線 → 誤判成多頭。**缺資料反而讓結論更樂觀。**
   *
   * 所以規則是：只有缺口出現在**尾端**（最近 N 根）才允許壓縮，
   * 因為那時我們算的是「截至最近一筆有效資料」的均線，語意一致。
   * 缺口若出現在均線窗口**之內**，正確做法是回 unknown 並說明，
   * 而不是縫一個看起來連續、實際上不連續的序列去算。
   */
  const raw = list.map(toClose);
  const lastValid = raw.length - 1 - [...raw].reverse().findIndex((v) => v !== null);
  if (lastValid < 0) {
    return { ...REGIMES.unknown, bars: 0, detail: '指數 K 線全部無效，無法計算均線' };
  }
  const head = raw.slice(0, lastValid + 1);

  /*
   * 直接檢查「最近 MA_LONG 根裡有沒有洞」。
   *
   * 這裡刻意用 head 的位置而不是 closes 的數量——兩者是不同的座標系
   * （前者含 null，後者已濾掉）。混用會讓這個檢查看起來通過、
   * 實際上檢查錯區間，而那種 bug 不會有任何症狀。
   *
   * head 尾端已確保不是 null（lastValid），所以窗口右界是 head.length。
   */
  const windowStart = Math.max(0, head.length - MA_LONG);
  const holesInWindow = head.slice(windowStart).filter((v) => v === null).length;

  if (holesInWindow > 0) {
    return {
      ...REGIMES.unknown,
      bars: closes.length,
      detail: `指數 K 線在最近 ${MA_LONG} 根內有 ${holesInWindow} 個無效值，`
        + '為避免算出跨越缺口的失真均線，本次不做環境判斷',
    };
  }

  if (closes.length < MA_LONG + SLOPE_BARS) {
    /*
     * 資料不足時回 unknown，不猜。
     *
     * 為什麼不退回用較短的均線（例如 120 日）代替：
     *   那會讓「regime」的定義隨資料長度改變。使用者看到的「多頭」
     *   可能是用 120 日算的，另一個人的「多頭」是 200 日——同一個詞
     *   代表不同的東西，比沒有結論更糟。
     */
    return {
      ...REGIMES.unknown,
      bars: closes.length,
      detail: `指數 K 線僅 ${closes.length} 根，不足以計算 ${MA_LONG} 日均線`,
    };
  }

  const price = closes[closes.length - 1];
  const ma200Series = ind.sma(closes, MA_LONG);
  const ma50Series = ind.sma(closes, MA_MID);
  const ma200 = ma200Series[ma200Series.length - 1];
  const ma50 = ma50Series[ma50Series.length - 1];
  const ma200Prev = ma200Series[ma200Series.length - 1 - SLOPE_BARS];

  const slope = Number.isFinite(ma200) && Number.isFinite(ma200Prev) && ma200Prev !== 0
    ? (ma200 - ma200Prev) / ma200Prev
    : null;

  /*
   * 上面那一行是全模組最危險的地方，值得單獨說明。
   *
   * 若 ma200 或 ma200Prev 是 null，`isFinite(null)` 為 true，守衛放行；
   * 接著減法把 null 轉成 0，得到的是**兩種不同的錯答案**：
   *
   *   ma200 有效、ma200Prev 為 null → (359.25 - null) / null → **Infinity**
   *   ma200 為 null、ma200Prev 有效 → (null - 359.25) / 359.25 → **-1**
   *
   * 兩者都不會拋錯。-1 會被讀成「均線 20 日跌了 100%」→ 判空頭；
   * Infinity 更糟：`Infinity.toFixed(4)` 是字串 "Infinity"，
   * 加號轉回數字後 JSON.stringify 會把它序列化成 **null**——
   * 使用者看到的是一個空欄位，而不是一個錯誤。
   *
   * **錯得看不出來**比拋錯糟得多，因為它會被拿去做決定。
   * 用 Number.isFinite 之後，缺值就是 null，classify 會明白說
   * 「無法計算均線斜率」。
   *
   * ── 為什麼這兩行守衛在目前設定下「走不到」，卻不能刪 ──────
   * 上面的 220 根門檻已經保證 ma200 與 ma200Prev 都非 null
   * （見 E5：219 根時 ma200Prev 在 sma 的索引 198，是 null）。
   * 所以現在把 Number.isFinite 改回 isFinite，測試不會有任何反應。
   *
   * 但那是**兩道防線重疊**，不是其中一道多餘。門檻一旦被調小
   * （例如有人覺得 220 根要求太嚴），這道守衛就會立刻接手；
   * 若它已被改成 isFinite，屆時不會有測試變紅，只會開始回傳
   * Infinity 與 -1。留著它的成本是零。
   */
  return {
    ...classify({ price, ma50, ma200, ma200Slope: slope }),
    bars: closes.length,
    price: +price.toFixed(2),
    ma50: Number.isFinite(ma50) ? +ma50.toFixed(2) : null,
    ma200: Number.isFinite(ma200) ? +ma200.toFixed(2) : null,
    ma200Slope: Number.isFinite(slope) ? +slope.toFixed(4) : null,
  };
}

module.exports = {
  REGIMES,
  MA_LONG,
  MA_MID,
  SLOPE_BARS,
  classify,
  fromCandles,
};
