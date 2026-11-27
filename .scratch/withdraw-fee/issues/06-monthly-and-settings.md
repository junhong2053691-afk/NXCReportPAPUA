# 06 月报 BANK FEE 列 + 支付设置页手续费设置

- 阻塞：01
- 被它阻塞：无
- 规矩：`CONTEXT.md`「提现 / 转账手续费」中「在哪设」「月报」；细节：spec §3.5 月报、§3.6、§4 支付设置 / 月报

## 要做

1. `server/lib/monthlyReport.js`：加 `fee` 桶（`status='bank fee'` 的 `ABS(amount_out)`），不进 winLose / totalCount。
2. 前端 `monthly-report.js`：列定义与 `MR_EXPORT_HEADERS` 加 BANK FEE；若表挂了 `data-m`（`mobile-table-drawer`），列号跟着调，`mobile-table-drawer.test.js` 照常过。
3. `GET/PUT /api/banks/transfer-fee`（挂在 `routes/banks.js` status-options 那组旁）：GET 所有人可读；PUT `requireAdmin`，0 ≤ 值 ≤ 100、两位小数，写审计 `company.transfer_fee`（before / after）。公司只认 `req.companyId`。
4. 支付设置页加手续费输入框（admin），说明一句「每笔转账从我方户口多扣这个数；0 = 不记；改了只管以后」。
5. 若 02 当时在 `GET /pending-tx` 里带了 `transfer_fee`，改为（或同时）用这个接口，前端统一一个来源。
6. i18n、换 `?v=`。

## 验收

- 月报某月有 3 笔费 → BANK FEE 1.50；WIN/LOSE、TOTAL COUNT 不变；导出 CSV 有这一列。
- operator PUT → 403；admin PUT 0.8 → 之后审批记 0.80，旧费行仍 0.50；PUT 0 → 不再产生费行。
- PUT −1 / 101 / `abc` → 400。审计有一条。
