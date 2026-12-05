# docs/specs — 新功能技術規格區（FEATURE_SPEC）

> 依據 `docs/maintenance-roles.md` **三、擴充角色 A（角色零）：產品規格與系統架構師（Feature Architect & PM）**

## 誰寫這裡

**角色零**。對程式碼**唯讀**，唯一可寫入的位置就是本目錄。

## 檔案命名

`<feature-name>.md`（kebab-case，與分支對應）。

```text
docs/specs/waitlist-batch-export.md   ←→   feat/waitlist-batch-export
```

## 規格狀態

| 狀態 | 含義 | 可否開工 |
| :--- | :--- | :--- |
| `Draft` | 角色零撰寫中 | 否 |
| `待確認` | 已提交專案擁有者 | 否 |
| `已確認` | 擁有者核可，契約鎖定 | **是** |
| `實作中` | 角色二／三分工進行 | - |
| `已上線` | 通過閘門並部署完成 | - |
| `已回滾` | 上線異常已依回滾策略撤回 | - |

## 開工前必須鎖定的五件事

1. **使用情境與驗收標準（DoD）**：操作流程、四種視口（1440 / 1180 / 820 / 390）預期表現、明確的非目標（Non-Goals）。
2. **API / 資料契約**：端點路徑、參數、回傳 JSON 結構、上游失敗時的降級顯示。
3. **檔案分工清單**：角色二（`public/*`）與角色三（`server.js`、`lib/*`）的編輯範圍，支撐紅線 1 單寫入者原則。
4. **護欄同步項目**：
   - 新增 H2/H3 功能塊 → 同步 `scripts/verify-blocks.js` 基準
   - 新增靜態資產 → 同步 `public/sw.js` 的 `SHELL_ASSETS`（並遞增 `VERSION`）
   - 新增暴露給瀏覽器的模組 → 同步 `server.js` 的 `LIB_STATIC_ALLOW`
5. **回滾策略**：上線異常時如何撤回，且不影響既有功能與 `data/tracker/ledger.json`。

## 紅線

- **紅線 2**：沒有 `FEATURE_SPEC.md`（狀態 = `已確認`）禁止直接寫程式碼。
- **紅線 6**：新功能交付時，角色三須補單元測試、角色四須補對應 E2E，否則不予合併。
- **紅線 4**：改動 `public/` 或暴露的 `lib/*.js` 未更新 `sw.js` 的 `VERSION`，一律退回。

## 檔案索引

| 檔名 | 功能名稱 | 分支 | 狀態 | 更新日 |
| :--- | :--- | :--- | :--- | :--- |
| [home-news-topic-timeline.md](./home-news-topic-timeline.md) | 首頁市況歸因版新聞分析（標籤分主題 ＋ 事件時間軸） | `feat/home-news-topic-timeline` | `已確認` | 2026-12-05 |

## 相關文件

- 角色規範：`docs/maintenance-roles.md`
- 提案來源：`docs/proposals/`
- 現況技術規格（As-Is）：`docs/專案現況技術規格書_As-Is_2026-12-02.md`
