'use strict';

/**
 * 深度洞察信號與劇本引擎（lib/insight-signals.js）
 * ============================================================
 * 把原始指標轉化為「跨維度背離、事前驗屍風險、空手／持倉雙劇本、
 * 主角新聞過濾與反空話 Prompt」，讓 AI 從「數字翻譯機」升級為分析師。
 */

const ETF_NOISE_RE = /\b(direxion|graniteshares|yieldmax|proshares|t-rex|defiance|2x\s+long|2x\s+short|defined\s+income|covered\s+call\s+etf|leveraged\s+etf)\b/i;
const CATALYST_RE = /\b(earnings|guidance|revenue|outlook|forecast|quarter|q[1-4]|upgrade|downgrade|price\s+target|fda|antitrust|lawsuit|sec|probe|merger|acqui|buyback|dividend|launch|chip|contract|tariff|layoff|ceo|cfo)\b|財報|指引|營收|升評|降評|目標價|併購|回購|股息|監管|訴訟|晶片|關稅/i;
const POS_HINT_RE = /\b(beats?|surges?|jumps?|rall(?:y|ies)|upgrades?|raises?|record|strong|bullish|outperforms?|growth|buybacks?|approves?)\b|超預期|大漲|調升|創高|強勁|回購/i;
const NEG_HINT_RE = /\b(miss(?:es)?|plunges?|drops?|falls?|downgrades?|cuts?|warns?|slumps?|lawsuits?|probes?|recalls?|tariffs?|weak|bearish|selloffs?)\b|不如預期|大跌|下調|警告|訴訟|調查|關稅/i;

const fmt = (v, d = 2) => (v == null || !Number.isFinite(Number(v)) ? '—' : Number(v).toFixed(d));

/**
 * 主角新聞過濾與催化劑分級：
 * 剔除槓桿 ETF 廣告與僅順帶提及的同行雜訊，保留真正以該公司為主角的新聞。
 */
function filterSubjectNews(items, subject = {}) {
  const sym = String(subject.symbol || '').trim().toUpperCase();
  const baseSym = sym.replace(/\.HK$/i, '').replace(/^0+/, '');
  const names = [subject.name, subject.shortName]
    .filter(Boolean)
    .map((s) => String(s).replace(/,?\s*(inc\.?|corp\.?|corporation|ltd\.?|plc|holdings?|group|co\.?)$/i, '').trim())
    .filter((s) => s.length >= 2);

  const direct = [];
  const indirect = [];
  let filteredOut = 0;

  for (const it of items || []) {
    const title = String((it && it.title) || '').trim();
    if (!title) continue;
    if (ETF_NOISE_RE.test(title)) {
      filteredOut++;
      continue;
    }

    const titleUpper = title.toUpperCase();
    const symHit = (sym && new RegExp(`\\b${sym.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(titleUpper))
      || (baseSym && baseSym.length >= 2 && new RegExp(`\\b${baseSym.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(titleUpper));
    const nameHit = names.some((n) => title.toLowerCase().includes(n.toLowerCase()));

    const kind = CATALYST_RE.test(title) ? 'catalyst' : 'noise';
    const tone = POS_HINT_RE.test(title) ? 'positive' : (NEG_HINT_RE.test(title) ? 'negative' : 'neutral');
    const enriched = Object.assign({}, it, { kind, tone, isDirect: !!(symHit || nameHit) });

    if (enriched.isDirect) direct.push(enriched);
    else indirect.push(enriched);
  }

  // 催化劑排前，短線雜訊排後
  const sortByKind = (a, b) => (a.kind === b.kind ? 0 : (a.kind === 'catalyst' ? -1 : 1));
  direct.sort(sortByKind);
  indirect.sort(sortByKind);

  const chosen = direct.length >= 2 ? direct : [...direct, ...indirect];
  return {
    direct,
    indirect,
    chosen,
    filteredOut,
    catalystCount: chosen.filter((x) => x.kind === 'catalyst').length,
    noiseCount: chosen.filter((x) => x.kind === 'noise').length,
  };
}

/**
 * 跨維度異常與背離偵測（程式端先抓出最值得深挖的矛盾點）。
 */
function detectDivergences(ctx = {}) {
  const an = ctx.analysis || {};
  const ap = ctx.actionPlan || {};
  const lv = ap.levels || {};
  const snap = an.snapshot || {};
  const m = an.meta || {};
  const prob = an.probabilities || {};
  const ea = ctx.earnings || an.earnings || {};
  const fm = (ctx.fundamentals && ctx.fundamentals.available && ctx.fundamentals.metrics) || {};
  const ins = ctx.insiders || {};
  const cons = ctx.consensus && ctx.consensus.available ? ctx.consensus : null;
  const seg = ctx.segments && ctx.segments.available ? ctx.segments : null;
  const gap = ctx.expectationGap && ctx.expectationGap.available ? ctx.expectationGap : null;
  const sector = ctx.sector || null;
  const nf = ctx.newsFiltered || null;

  const out = [];
  const price = m.price ?? snap.price ?? null;
  const score = typeof an.score === 'number' ? an.score : null;
  const rsi = snap.rsi ?? null;
  const distMa20 = snap.distMa20Atr ?? null;

  // 1. 歷史基率 vs 財報事件衝突
  if (ea.available && ea.tradingDaysUntil != null && ea.tradingDaysUntil >= 0 && ea.tradingDaysUntil <= 15) {
    const win20 = prob.up20 != null ? `${fmt(prob.up20, 0)}%` : null;
    out.push({
      id: 'EARNINGS_VS_BASERATE',
      severity: ea.tradingDaysUntil <= 5 ? 'high' : 'medium',
      title: ea.tradingDaysUntil <= 5 ? '財報隔夜跳空風險覆蓋技術基率' : '財報視窗逼近，常態勝率須打折',
      detail: `距下次財報（${ea.nextDate}）僅剩 ${ea.tradingDaysUntil} 個交易日`
        + (win20 ? `；歷史常態 20 日勝率雖為 ${win20}，但財報跳空會直接擊穿常規停損，不可照常態滿倉` : '，需防範跳空擊穿停損'),
    });
  }

  // 2. 現價偏離買區造成盈虧比不對稱
  if (price != null && lv.entryUpper != null && lv.entryUpper > 0) {
    const gapPct = ((price - lv.entryUpper) / lv.entryUpper) * 100;
    const rrNow = lv.riskRewardAtPrice != null ? lv.riskRewardAtPrice : lv.riskReward;
    if (gapPct > 2) {
      out.push({
        id: 'CHASE_ASYMMETRY',
        severity: gapPct > 5 || (rrNow != null && rrNow < 1.2) ? 'high' : 'medium',
        title: '現價偏離買區，追價賠率不對等',
        detail: `現價 ${fmt(price)} 已高於建議買區上緣 ${fmt(lv.entryUpper)}（+${fmt(gapPct, 1)}%）`
          + (rrNow != null ? `，以現價計盈虧比僅 ${fmt(rrNow, 2)}:1` : ''),
      });
    }
  }

  // 3. 個股 vs 版塊強弱背離
  if (sector && sector.quadrant) {
    const secStrong = sector.quadrant === 'leading' || sector.quadrant === 'improving';
    const secWeak = sector.quadrant === 'lagging' || sector.quadrant === 'weakening';
    if (secStrong && ((score != null && score < 55) || (distMa20 != null && distMa20 < -0.6))) {
      out.push({
        id: 'SECTOR_LAG_DIVERGENCE',
        severity: 'high',
        title: '版塊走強但個股掉隊（負向背離）',
        detail: `所屬版塊 ${sector.label || sector.key} 處於「${sector.quadrantLabel || sector.quadrant}」強勢區，但個股評分僅 ${fmt(score, 0)}、距 MA20 ${fmt(distMa20, 1)} ATR，反映個股自身遭遇資金流出而非大盤拖累`,
      });
    } else if (secWeak && score != null && score >= 70) {
      out.push({
        id: 'ALPHA_OUTPERFORM',
        severity: 'medium',
        title: '逆版塊走強的獨立 Alpha',
        detail: `所屬版塊 ${sector.label || sector.key} 處於「${sector.quadrantLabel || sector.quadrant}」，但個股維持 ${fmt(score, 0)} 分強勢結構，具資金抱團特徵`,
      });
    }
  }

  // 4. 獲利含金量（FCF vs 淨利）與債務結構
  if (fm.fcfToNetIncome != null) {
    if (fm.fcfToNetIncome < 0.7) {
      out.push({
        id: 'LOW_CASH_CONVERSION',
        severity: 'high',
        title: '獲利含金量偏低（現金流背離淨利）',
        detail: `FCF／淨利僅 ${fmt(fm.fcfToNetIncome, 2)}x（FCF 利潤率 ${fmt(fm.fcfMargin, 1)}%），代表帳面獲利有較大比例未轉成自由現金（高資本支出或應收帳款拉長）`,
      });
    } else if (fm.fcfToNetIncome >= 0.95 && fm.fcfMargin != null && fm.fcfMargin >= 15) {
      out.push({
        id: 'HIGH_CASH_MOAT',
        severity: 'low',
        title: '高現金含金量護城河',
        detail: `FCF 利潤率達 ${fmt(fm.fcfMargin, 1)}%、FCF／淨利 ${fmt(fm.fcfToNetIncome, 2)}x，現金流支撐度極高`,
      });
    }
  }
  if (fm.netDebt != null && fm.cashToDebt != null && fm.netDebt > 0 && fm.cashToDebt < 0.4) {
    out.push({
      id: 'DEBT_COVERAGE_TIGHT',
      severity: 'medium',
      title: '現金覆蓋有息負債偏緊',
      detail: `淨負債 ${(fm.netDebt / 1e9).toFixed(1)}B USD、現金／有息負債僅 ${fmt(fm.cashToDebt, 2)}x，高利率環境下財務彈性受限`,
    });
  }

  // 5. 短線過熱乖離
  if (rsi != null && rsi >= 70 && distMa20 != null && distMa20 >= 1.5) {
    out.push({
      id: 'SHORT_TERM_OVEREXTENDED',
      severity: 'medium',
      title: '短線動能過熱乖離',
      detail: `RSI(14) 達 ${fmt(rsi, 0)} 且高於 MA20 達 +${fmt(distMa20, 1)} ATR，短線追高易遭遇獲利回吐震盪`,
    });
  }

  // 6. 新聞 vs 股價反應測試（利多不漲 / 利空不跌）
  if (nf && nf.direct && nf.direct.length && m.changePercent != null) {
    const posN = nf.direct.filter((x) => x.tone === 'positive').length;
    const negN = nf.direct.filter((x) => x.tone === 'negative').length;
    if (posN > negN && m.changePercent <= -1.0) {
      out.push({
        id: 'SELL_THE_NEWS',
        severity: 'high',
        title: '利多不漲（疑似趁利多出貨）',
        detail: `直接新聞偏多（正面 ${posN} 則），但股價反跌 ${fmt(m.changePercent, 2)}%，顯示利多可能已提前定價`,
      });
    } else if (negN > posN && m.changePercent >= 1.0) {
      out.push({
        id: 'BAD_NEWS_ABSORBED',
        severity: 'medium',
        title: '利空不跌（低檔承接訊號）',
        detail: `直接新聞偏空（負面 ${negN} 則），但股價反漲 +${fmt(m.changePercent, 2)}%，反映籌碼對利空已鈍化`,
      });
    }
  }

  // 7. 內部人申報密集提示
  if (ins && ins.available && ins.count90d >= 12) {
    out.push({
      id: 'ACTIVE_FORM4',
      severity: 'low',
      title: '近 90 天內部人 Form 4 申報密集',
      detail: `近 90 天共有 ${ins.count90d} 筆 Form 4（最新 ${ins.latestDate || '—'}），建倉前建議確認是否為高管集中減持或例行股權歸屬`,
    });
  }

  // 8. 機構級財務品質：ROIC、槓桿償債、SBC／回購、營運資本排雷
  if (fm.roic != null && fm.roic >= 15) {
    out.push({
      id: 'ROIC_MOAT',
      severity: 'low',
      title: '高投入資本回報（ROIC）',
      detail: `投入資本回報率（ROIC）達 ${fmt(fm.roic, 1)}%，反映企業資本配置效率與競爭壁壘穩固`,
    });
  }
  if (fm.shareChangeYoyPct != null && fm.shareChangeYoyPct <= -1.5) {
    out.push({
      id: 'NET_BUYBACK',
      severity: 'low',
      title: '持續淨回購增厚每股盈利',
      detail: `稀釋後總股本按年減少 ${fmt(Math.abs(fm.shareChangeYoyPct), 1)}%，回購有助持續提升每股內在價值`,
    });
  } else if ((fm.sbcToFcfPct != null && fm.sbcToFcfPct >= 30) || (fm.shareChangeYoyPct != null && fm.shareChangeYoyPct >= 3)) {
    out.push({
      id: 'HIGH_SBC_DILUTION',
      severity: 'medium',
      title: '股權激勵（SBC）或股本稀釋偏高',
      detail: (fm.sbcToFcfPct != null ? `股權激勵佔自由現金流達 ${fmt(fm.sbcToFcfPct, 1)}%` : '')
        + (fm.shareChangeYoyPct != null && fm.shareChangeYoyPct > 0 ? `（稀釋股本按年增加 +${fmt(fm.shareChangeYoyPct, 1)}%）` : '')
        + '，實際股東回報受稀釋效應侵蝕',
    });
  }
  if ((fm.netDebtToEbitda != null && fm.netDebtToEbitda > 3) || (fm.interestCoverage != null && fm.interestCoverage < 3)) {
    out.push({
      id: 'LEVERAGE_HIGH',
      severity: 'high',
      title: '財務槓桿或利息負擔偏重',
      detail: [
        fm.netDebtToEbitda != null ? `淨負債／EBITDA 達 ${fmt(fm.netDebtToEbitda, 1)} 倍` : null,
        fm.interestCoverage != null ? `利息覆蓋倍數僅 ${fmt(fm.interestCoverage, 1)} 倍` : null,
      ].filter(Boolean).join('、') + '，高利率環境下償債與再融資壓力較高',
    });
  }
  const revYoy = fm.revenue && fm.revenue.yoy != null ? fm.revenue.yoy : null;
  if (revYoy != null && ((fm.receivablesYoyPct != null && fm.receivablesYoyPct > revYoy + 12)
      || (fm.inventoryYoyPct != null && fm.inventoryYoyPct > revYoy + 12))) {
    const wcBits = [];
    if (fm.receivablesYoyPct != null && fm.receivablesYoyPct > revYoy + 12) wcBits.push(`應收帳款按年增 +${fmt(fm.receivablesYoyPct, 1)}%`);
    if (fm.inventoryYoyPct != null && fm.inventoryYoyPct > revYoy + 12) wcBits.push(`存貨按年增 +${fmt(fm.inventoryYoyPct, 1)}%`);
    out.push({
      id: 'WORKING_CAPITAL_WARN',
      severity: 'medium',
      title: '營運資本增速顯著快於營收',
      detail: `${wcBits.join('、')}，顯著高於同期營收增速（${revYoy >= 0 ? '+' : ''}${fmt(revYoy, 1)}%），宜留意回款效率或庫存積壓風險`,
    });
  }

  // 9. 市場一致預期與定價預期差（Expectation Gap）
  if (cons) {
    const ss = cons.surpriseSummary || {};
    const val = cons.valuation || {};
    const tgt = cons.analystTargets || {};
    if (ss.quarters >= 3 && ss.beatCount >= 3) {
      out.push({
        id: 'CONSISTENT_BEAT',
        severity: 'low',
        title: '業績慣性超預期',
        detail: `過去 ${ss.quarters} 個季度有 ${ss.beatCount} 季實際 EPS 高於市場一致預期（平均超預期 ${ss.avgSurprisePct >= 0 ? '+' : ''}${fmt(ss.avgSurprisePct, 1)}%）`,
      });
    } else if (ss.quarters >= 2 && ss.missCount >= 2) {
      out.push({
        id: 'EARNINGS_MISS_RISK',
        severity: 'high',
        title: '業績屢次低於市場預期',
        detail: `過去 ${ss.quarters} 個季度有 ${ss.missCount} 季實際 EPS 不及市場一致預期，市場對管理層指引信任度受壓`,
      });
    }
    if ((val.pegRatio != null && val.pegRatio >= 2.5)
        || (tgt.upsidePct != null && tgt.upsidePct < 3 && val.forwardPE != null && val.forwardPE >= 25)) {
      const vBits = [];
      if (val.forwardPE != null) vBits.push(`遠期市盈率 ${fmt(val.forwardPE, 1)} 倍`);
      if (val.pegRatio != null) vBits.push(`PEG ${fmt(val.pegRatio, 2)} 倍`);
      if (tgt.mean != null && tgt.upsidePct != null) vBits.push(`分析師一致目標價 ${fmt(tgt.mean)}（隱含空間 ${tgt.upsidePct >= 0 ? '+' : ''}${fmt(tgt.upsidePct, 1)}%）`);
      out.push({
        id: 'VALUATION_PRICED_IN',
        severity: 'high',
        title: '市場定價已高度反映樂觀預期',
        detail: `${vBits.join('、')}，估值容錯率偏低，若後續業績僅符合預期亦可能引發估值回調`,
      });
    }
    if (tgt.dispersionPct != null && tgt.dispersionPct >= 45) {
      out.push({
        id: 'ANALYST_DISPERSION_HIGH',
        severity: 'medium',
        title: '華爾街分析師預期分歧顯著',
        detail: `目標價區間介乎 ${fmt(tgt.low)} 至 ${fmt(tgt.high)}（離散度 ${fmt(tgt.dispersionPct, 0)}%），業績公布前後雙向波動傾向放大`,
      });
    }
  }

  // 10. 營收與業績構成（業務集中度、核心引擎與預期增速對照）
  if (seg && seg.summary) {
    const topS = seg.summary.topSegment;
    const fastS = seg.summary.fastestDriver;
    if (topS && topS.sharePct != null && topS.sharePct >= 60) {
      out.push({
        id: 'SEGMENT_CONCENTRATION_HIGH',
        severity: 'medium',
        title: '單一業務營收集中度偏高',
        detail: `核心分部「${topS.name}」佔總營收達 ${fmt(topS.sharePct, 1)}%`
          + (topS.yoyPct != null ? `（按年 ${topS.yoyPct >= 0 ? '+' : ''}${fmt(topS.yoyPct, 1)}%）` : '')
          + '，業績與估值高度綁定該單一業務景氣週期',
      });
    }
    if (fastS && fastS.sharePct >= 15 && fastS.yoyPct != null && fastS.yoyPct >= 20) {
      out.push({
        id: 'CORE_ENGINE_GROWTH',
        severity: 'low',
        title: '核心增長引擎動能強勁',
        detail: `「${fastS.name}」佔營收 ${fmt(fastS.sharePct, 1)}%、按年增長 +${fmt(fastS.yoyPct, 1)}%`
          + (fastS.growthContributionPct != null ? `（貢獻整體營收增長 +${fmt(fastS.growthContributionPct, 1)} 個百分點）` : ''),
      });
    }
  }
  if (gap && gap.growthComparison) {
    const gc = gap.growthComparison;
    if (gc.stance === 'reaccelerating') {
      out.push({
        id: 'CONSENSUS_REACCELERATION_BET',
        severity: 'high',
        title: '市場一致預期已押注業績加速',
        detail: gc.label + '；若核心業務增速未如期提速，估值下修壓力較大',
      });
    } else if (gc.stance === 'decelerating' && gap.pricedIn && gap.pricedIn.status !== 'priced_in') {
      out.push({
        id: 'CONSENSUS_DECELERATION_BUFFER',
        severity: 'low',
        title: '市場已提前計入增速放緩，預期門檻較低',
        detail: gc.label + '；倘若核心分部維持韌性，具備超預期催化條件',
      });
    }
  }

  const rank = { high: 3, medium: 2, low: 1 };
  out.sort((a, b) => (rank[b.severity] || 0) - (rank[a.severity] || 0));
  return out;
}

/**
 * 產出「空手者 vs 已持股者」具體 If-Then 條件劇本。
 */
function buildPlaybooks(ctx = {}) {
  const an = ctx.analysis || {};
  const ap = ctx.actionPlan || {};
  const lv = ap.levels || {};
  const m = an.meta || {};
  const ea = ctx.earnings || an.earnings || {};
  const pos = ctx.userPosition || null;
  const price = m.price ?? lv.price ?? null;

  const entryStr = (lv.entryLower != null && lv.entryUpper != null)
    ? `${fmt(lv.entryLower)}–${fmt(lv.entryUpper)}` : '關鍵支撐區';
  const stopStr = lv.stop != null ? fmt(lv.stop) : '前低支撐';
  const targetStr = lv.target != null ? fmt(lv.target) : '前高壓力';

  // 未持倉策略（專業投研書面繁體中文）
  let flat;
  if (ap.vetoed && ap.primaryVeto) {
    flat = `暫緩新建倉（${ap.primaryVeto.why}）；待相關風險因素消化、股價回落至 ${entryStr} 區間企穩後再行評估。`;
  } else if (price != null && lv.entryUpper != null && price > lv.entryUpper * 1.015) {
    flat = `暫不宜追高；建議候股價回調至 ${entryStr} 區間並企穩後分批建倉，若收市跌穿 ${stopStr} 則應嚴格止蝕。`;
  } else {
    flat = `現價貼近建議買入區間（${entryStr}），可按個人風險預算分批部署，止蝕位設於 ${stopStr}，初步目標參考 ${targetStr}。`;
  }

  // 已持倉策略（若有個人持倉成本則直接結合計算）
  let holding;
  const earnTight = ea.available && ea.tradingDaysUntil != null && ea.tradingDaysUntil >= 0 && ea.tradingDaysUntil <= 5;
  if (pos && pos.shares > 0 && pos.avgCost > 0 && price != null) {
    const pnlPct = ((price - pos.avgCost) / pos.avgCost) * 100;
    const pnlTag = `${pnlPct >= 0 ? '+' : ''}${fmt(pnlPct, 1)}%`;
    if (earnTight) {
      holding = `現時持倉 ${pos.shares} 股（均價 ${fmt(pos.avgCost)}，帳面回報 ${pnlTag}）；距離業績公布僅餘 ${ea.tradingDaysUntil} 個交易日，建議適度減持鎖定部分利潤以控制隔夜跳空風險，防守位參考 ${stopStr}。`;
    } else if (pnlPct >= 10) {
      holding = `現時持倉 ${pos.shares} 股（帳面回報 ${pnlTag}）；整體趨勢仍屬穩健，可繼續持有並將移動止賺位上移至成本上方或 ${stopStr}，逼近 ${targetStr} 阻力區可分批獲利。`;
    } else if (pnlPct <= -5) {
      holding = `現時持倉 ${pos.shares} 股（帳面回報 ${pnlTag}）；下跌趨勢中不宜盲目加倉攤平，應嚴守 ${stopStr} 防線，收市跌穿即執行止蝕紀律。`;
    } else {
      holding = `現時持倉 ${pos.shares} 股（均價 ${fmt(pos.avgCost)}，帳面回報 ${pnlTag}）；可先以 ${stopStr} 作為防守位續持觀察，待有效突破 ${targetStr} 後再評估倉位調整。`;
    }
  } else if (earnTight) {
    holding = `距離業績公布僅餘 ${ea.tradingDaysUntil} 個交易日，建議適度減持部分倉位以控制隔夜波動風險，防守位參考 ${stopStr}。`;
  } else if (price != null && lv.entryUpper != null && price > lv.entryUpper * 1.03) {
    holding = `上升結構尚未破壞，可繼續持有並將止蝕位上移至 ${stopStr} 以鎖定利潤；若股價逼近 ${targetStr} 阻力位，可考慮分批減持三分之一。`;
  } else {
    holding = `以 ${stopStr} 作為技術結構防守位續持觀察；倘若收市明確跌穿，代表原有上升假設失效，宜果斷減倉或離場。`;
  }

  return { flat, holding };
}

/**
 * 機構研究報告風格 Prompt（專業、客觀、克制、零口語與零官腔）。
 */
function buildInsightPrompt({ symbol, facts, anomalies, playbooks, newsFiltered, userPosition }) {
  const payload = {
    symbol,
    facts,
    signals: (anomalies || []).slice(0, 4),
    baselinePlaybooks: playbooks,
    directNews: ((newsFiltered && newsFiltered.direct) || []).slice(0, 4).map((n) => ({
      title: n.title, kind: n.kind, tone: n.tone,
    })),
    userPosition: userPosition || null,
  };

  return [
    '你是一位資深機構股票研究分析師。請根據以下真實量化指標、財務數據、異常訊號與新聞，撰寫一份精簡、專業、客觀的繁體中文研究簡評（不超過 280 字，純文字、不使用 Markdown 符號）。',
    '',
    '固定結構（每段 1–2 句，採用正式書面財經中文，避免口語或地方俚語）：',
    '📌 綜合研判：（精準總結基本面質素、現價估值／位置與當前操作定位）',
    '👍 核心優勢：（聚焦最具說服力的基本面或技術面支撐證據）',
    '⚠️ 主要風險：（點出最關鍵的潛在風險或事前驗屍假設——若未來 3 個月虧損，最可能源自何處）',
    '💡 操作策略：（分別列明「未持倉者」與「已持倉者」的條件式價位部署）',
    '👀 重點關注：（未來 1–2 週最值得追蹤的關鍵價位或催化劑事件）',
    '',
    '嚴格規則：',
    '1. 所有數字必須嚴格出自下方 JSON，嚴禁推算或虛構任何價位與比率。',
    '2. 保持機構研報的專業與簡練，禁止空洞套話（如「需審慎評估」「留意市場波動」「結合自身風險承受能力」）。',
    '3. 不使用口語（如「開獎」「睡得著覺」「紙上富貴」「拉回接」），改用正式財經用語（如「業績公布」「回調」「止蝕」「盈利質素」「性價比」）。',
    '',
    JSON.stringify(payload),
  ].join('\n');
}

const POSITIVE_IDS = new Set([
  'HIGH_CASH_MOAT', 'ALPHA_OUTPERFORM', 'BAD_NEWS_ABSORBED',
  'ROIC_MOAT', 'NET_BUYBACK', 'CONSISTENT_BEAT',
  'CORE_ENGINE_GROWTH', 'CONSENSUS_DECELERATION_BUFFER',
]);

function humanizeSignal(a) {
  if (!a) return '';
  if (a.id === 'HIGH_CASH_MOAT') {
    return a.detail
      .replace('FCF 利潤率達', '自由現金流率達')
      .replace('FCF／淨利', '自由現金流與淨利比率為')
      .replace('，現金流支撐度極高', '，盈利質素與現金轉換能力穩健');
  }
  if (a.id === 'CHASE_ASYMMETRY') {
    return a.detail
      .replace('現價', '現價')
      .replace('已高於建議買區上緣', '已高於建議買入區間上沿')
      .replace('（+', '（偏離 +')
      .replace('以現價計盈虧比僅', '按現價計算風險回報比僅約');
  }
  if (a.id === 'ACTIVE_FORM4') {
    return a.detail
      .replace('近 90 天共有', '近 90 日錄得')
      .replace('筆 Form 4', '宗內部人士 Form 4 申報')
      .replace('建倉前建議確認是否為高管集中減持或例行股權歸屬', '建倉前宜核實當中是否涉及管理層集中減持');
  }
  if (a.id === 'EARNINGS_VS_BASERATE') {
    return a.detail.replace('距下次財報', '距離下一次業績公布');
  }
  return a.detail || a.title;
}

/**
 * 規則引擎模式：正式專業財經書面語解讀。
 */
function formatRuleInsight({ symbol, facts = {}, anomalies = [], playbooks = {}, newsFiltered } = {}) {
  const positives = (anomalies || []).filter((a) => POSITIVE_IDS.has(a.id));
  const risks = (anomalies || []).filter((a) => !POSITIVE_IDS.has(a.id));

  let overview;
  if (facts.vetoed) {
    overview = `當前觸發風控警示（${facts.action || '建議觀望'}），短期風險回報欠佳，宜待風險因素明朗後再作部署。`;
  } else if (risks.some((r) => r.id === 'CHASE_ASYMMETRY')) {
    overview = positives.length
      ? '基本面質素優良，惟現價已高於建議買入區間上沿，短期追價性價比偏低，建議候回調再行部署。'
      : '現價偏離建議買入區間，短期追高風險較大，建議維持觀望並等待回調機會。';
  } else if (positives.length) {
    overview = '基本面現金流穩健，現價處於合理買入區間附近，暫無明顯追高壓力，可列為重點關注標的。';
  } else {
    overview = `目前走勢呈中性整固格局（技術評分 ${fmt(facts.score, 0)} 分），尚未出現明確突破或高勝率進場訊號，建議先行觀察。`;
  }

  const goodText = positives.length
    ? positives.slice(0, 2).map(humanizeSignal).join('；') + '。'
    : `技術評分維持於 ${fmt(facts.score, 0)} 分，價格走勢尚屬平穩，未見明顯結構性轉弱。`;

  const riskText = risks.length
    ? risks.slice(0, 2).map(humanizeSignal).join('；') + '。'
    : '現階段未見重大財務或技術面背離，主要風險來自大市情緒波動及關鍵支撐位失守。';

  const watchBits = [];
  if (facts.earnings && facts.earnings.date) {
    watchBits.push(`${facts.earnings.date} 業績公布後的市場反應與指引`);
  }
  if (facts.stop != null) watchBits.push(`${fmt(facts.stop)} 防守位能否企穩`);
  if (newsFiltered && newsFiltered.catalystCount > 0) {
    watchBits.push('近期重要消息能否帶動成交量與價格表態');
  }

  return [
    `📌 <b>綜合研判</b>：${overview}`,
    `👍 <b>核心優勢</b>：${goodText}`,
    `⚠️ <b>主要風險</b>：${riskText}`,
    `💡 <b>未持倉策略</b>：${playbooks.flat}`,
    `💼 <b>已持倉策略</b>：${playbooks.holding}`,
    `👀 <b>重點關注</b>：${watchBits.slice(0, 2).join('，以及') || '成交量變化與主要均線支撐'}。`,
  ].join('\n');
}

module.exports = {
  filterSubjectNews,
  detectDivergences,
  buildPlaybooks,
  buildInsightPrompt,
  formatRuleInsight,
};
