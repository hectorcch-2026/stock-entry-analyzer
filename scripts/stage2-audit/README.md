# Stage-2 六條件可排除性稽核

對應報告：`docs/Stage2六條件可排除性分析-2026-12-01.md`

依序執行（第一次需抓 200 檔 × 5 年日線，約 3–5 分鐘）：

```bash
node 01-logic.cjs     # 序關係窮舉，證明哪些條件邏輯冗餘（不需網路）
node 02-alpha.cjs 200 # 主回測：剝離市場 beta 的逐條 alpha（會建 bt-cache.json）
node 03-yearly.cjs    # 逐年穩健性
node 04-combos.cjs    # 組合測試：拔掉整條的實際效果
node 05-metrics.cjs   # 多指標交叉檢驗
```

`bt-cache.json` 是日線快取，可刪除後重抓。所有數字都印出樣本數，
樣本 < 50 的組別會標示「樣本不足」而不判讀。

核心結論：六條全過的 alpha 為 −0.48%（逐年僅 1/5 為正），
沒有任何條件組合能贏過「完全不篩」。建議從六條砍到兩條。
