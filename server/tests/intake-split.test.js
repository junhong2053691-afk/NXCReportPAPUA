// 接单区左 DEPOSIT / 右 WITHDRAW 两栏（2026-12-02，CONTEXT.md「接单区分栏」）。
//
// 页面结构（两栏、搜索在标题行）由 pending-filter.test.js 守着；这里守脚本与样式里容易被顺手改坏的几条。
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const SRC = fs.readFileSync(path.join(__dirname, "../../public/js/bank-ledger.js"), "utf8");
const CSS = fs.readFileSync(path.join(__dirname, "../../public/css/style.css"), "utf8");

function fnBody(name) {
  const start = SRC.indexOf(`function ${name}(`);
  assert.ok(start > 0, `${name} 不见了`);
  const next = SRC.indexOf("\n  function ", start + 1);
  return SRC.slice(start, next > 0 ? next : undefined);
}

test("两栏各自一份视图与分页，按类型分栏只有 pendingColumnOf 一份规则", () => {
  assert.match(SRC, /const PENDING_TYPES = \["DEPOSIT", "WITHDRAW"\];/);
  assert.match(SRC, /let pendingTxView = \{ DEPOSIT: \[\], WITHDRAW: \[\] \};/);
  assert.match(SRC, /let pendingTxShown = \{ DEPOSIT: 0, WITHDRAW: 0 \};/);
  assert.match(fnBody("pendingRowsOfType"), /pendingColumnOf\(r\) === type/);
  // 别的类型（理论上没有）归到 DEPOSIT，免得一张单哪里都不显示。
  assert.match(fnBody("pendingColumnOf"), /=== "WITHDRAW" \? "WITHDRAW" : "DEPOSIT"/);
});

test("单据缓存按两栏合起来释放：逐栏释放会把另一栏还在画的图放掉", () => {
  const sync = fnBody("syncPendingTx");
  assert.match(sync, /for \(const type of PENDING_TYPES\) syncPendingColumn\(type, live\);/);
  assert.match(sync, /releaseReceipts\(new Set\(\[\.\.\.document\.querySelectorAll\("#pending-tx-panel tr\[data-txid\]"\)\]/);
  assert.doesNotMatch(fnBody("syncPendingColumn"), /releaseReceipts\(/);
});

test("增量刷新照旧：员工动过的行不重画，被别人处理掉的只标灰", () => {
  const col = fnBody("syncPendingColumn");
  assert.match(col, /row\.dataset\.dirty === "1"\) \{\s*markPendingRowGone\(row\);/);
});

test("换公司：两栏清空，栏头笔数一起归零", () => {
  const reset = fnBody("resetIntake");
  assert.match(reset, /for \(const type of PENDING_TYPES\)/);
  assert.match(reset, /updatePendingMore\(type\);/);
});

test("REMARK 平时收着；填了字按钮藏起来（收不起来）", () => {
  const bind = fnBody("bindPendingTxRow");
  assert.match(bind, /tr\.classList\.toggle\("is-remark-open", open\)/);
  assert.match(bind, /remarkToggle\.hidden = Boolean\(remarkInput\.value\.trim\(\)\)/);
  assert.match(CSS, /#bk-intake \.pend-remark-cell \{ display: none; \}/);
  assert.match(CSS, /tr\.is-remark-open \.pend-remark-cell \{ display: block; \}/);
});

// 线定 1300（原 1100）：1366 笔电收起侧栏接单区约 1200，分两栏每栏 595px、卡片挤成 3～4 行，上下叠反而每张两行。
test("分栏看接单区自己的宽度（container query ≥1300），不看窗口", () => {
  assert.match(CSS, /#pending-tx-panel \{ container: pending-intake \/ inline-size; \}/);
  assert.match(CSS, /@container pending-intake \(min-width: 1300px\) \{\s*#bk-intake \.pending-cols \{ grid-template-columns: minmax\(0, 1fr\) minmax\(0, 1fr\); \}/);
});

test("手机卡片：两层行容器用 display: contents 拆平，选择器压得过 tr:hover td", () => {
  // 两个 id：全局 `#bk-intake .bank-table tbody tr:hover td { display: block }` 是 (1,2,3)，一个 id 的规则点一下卡片就散。
  assert.match(CSS, /#bk-intake #pending-tx-panel \.pending-rows :is\(\.pend-main, \.pend-l1, \.pend-l2\) \{ display: contents; \}/);
});

test("桌面卡片解开全局 td { max-width: 260px }，否则主体那格挤成 260 宽", () => {
  const rule = CSS.match(/#bk-intake #pending-tx-panel \.pending-rows tr:hover > td \{[^}]*\}/)[0];
  assert.match(rule, /max-width: none/);
});
