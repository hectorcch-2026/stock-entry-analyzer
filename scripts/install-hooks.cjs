#!/usr/bin/env node
'use strict';

/**
 * 安裝 git hooks（版本控管，可重複執行）。
 *
 * 為什麼需要這一支，而不是手動往 .git/hooks 丟檔案：
 *   .git/hooks 本身不被版控，所以「每個人都有 pre-commit」這件事
 *   只能靠一支可執行的安裝腳本，不能靠一次性的手動操作。
 *
 * 為什麼 pre-commit 只跑 leftover-guard，而不跑整套 test:offline：
 *   變異測試（*-mutation.cjs）會改寫 lib/ 下的原始碼再還原。
 *   若它在中途被中斷（Ctrl-C、逾時、斷線），原始碼就停在「被改壞」
 *   的狀態上，而工作區看起來一切正常——git status 甚至可能是乾淨的，
 *   因為改壞的位置可能剛好是已提交的內容再被改一次。
 *
 *   實際發生過一次：lib/gate.js:351 的 G3 未收盤守衛變成 `if (false)`，
 *   G3 被靜默關掉。gate-unit 的 C2 抓得到，但沒有人跑它。
 *
 *   所以攔截點必須在 commit 之前，而且必須夠快（leftover-guard 是
 *   純掃描，毫秒級）。整套 test:offline 太慢，掛上去會被 --no-verify 繞過，
 *   那樣等於沒有。
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const HOOK_PATH = path.join(ROOT, '.git', 'hooks', 'pre-commit');

const HOOK = `#!/bin/sh
# 由 scripts/install-hooks.cjs 產生，請勿手動編輯。
#
# 目的：擋下「上一個變異測試被中斷、原始碼停在壞掉狀態」這種情況。
# 只跑掃描型檢查（毫秒級），不跑整套測試——慢的 hook 會被 --no-verify 繞過。

node tests/mutation-leftover-guard.cjs || {
  echo ""
  echo "  偵測到殘留的變異狀態，commit 已中止。"
  echo ""
  echo "  若是變異測試被中斷："
  echo "    git diff lib/ public/    # 確認哪些地方被改壞"
  echo "    git checkout -- lib/ public/   # 或逐項還原"
  echo "    rm -f tests/.mutation-inflight"
  echo ""
  exit 1
}
`;

function main() {
  const gitDir = path.join(ROOT, '.git');

  if (!fs.existsSync(gitDir)) {
    console.error(`找不到 .git（${gitDir}），這裡不是 git 倉庫根目錄。`);
    process.exit(1);
  }

  const guard = path.join(ROOT, 'tests', 'mutation-leftover-guard.cjs');
  if (!fs.existsSync(guard)) {
    console.error(`找不到 ${guard}，不安裝指向不存在檔案的 hook。`);
    process.exit(1);
  }

  fs.mkdirSync(path.dirname(HOOK_PATH), { recursive: true });

  /*
   * 若已存在「不是我們產生的」pre-commit，先備份再覆蓋。
   * 直接覆蓋會讓別人手寫的檢查默默消失，那比沒有 hook 更危險。
   */
  if (fs.existsSync(HOOK_PATH)) {
    const cur = fs.readFileSync(HOOK_PATH, 'utf8');
    if (cur === HOOK) {
      console.log('pre-commit 已是最新，無需變更。');
      return;
    }
    if (!cur.includes('scripts/install-hooks.cjs')) {
      const bak = `${HOOK_PATH}.bak-${Date.now()}`;
      fs.copyFileSync(HOOK_PATH, bak);
      console.log(`既有 pre-commit 已備份到 ${path.relative(ROOT, bak)}`);
    }
  }

  fs.writeFileSync(HOOK_PATH, HOOK, { mode: 0o755 });
  try {
    fs.chmodSync(HOOK_PATH, 0o755);
  } catch {
    /* Windows 上 chmod 可能無效，git 仍會用 sh 執行 */
  }

  console.log('已安裝 .git/hooks/pre-commit（只跑 mutation-leftover-guard）');
  console.log('驗證：git commit 時若原始碼有恆假分支或殘留標記，會被擋下並列出修復指令。');
}

main();
