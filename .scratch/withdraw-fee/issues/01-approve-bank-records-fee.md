# 01 本户审批记手续费（tracer bullet）

- 阻塞：无
- 被它阻塞：02、04、05、06（03 经 02 间接）
- 规矩：`CONTEXT.md`「提现 / 转账手续费（BANK FEE）」；实现细节：`.scratch/withdraw-fee/spec.md` §2、§3.1、§3.2 第一行、§3.4 第一条、§3.5

## 要做

把手续费从数据库一路打通到日报，只覆盖**审批提现「本户」**这一个入口。

1. `server/db/init.js`：`companies.transfer_fee REAL NOT NULL DEFAULT 0.5`；`bank_ledger.fee_of_id INTEGER NOT NULL DEFAULT 0`，`bank_ledger_deleted` 同加（`schema.sql` 同步）。
2. 状态 `bank fee`：进 `bankApply.js` `OUT_STATUSES`、`bankReport.js` `STATUS_LABELS` / `TOTAL_OUTFLOW_STATUSES`、前端 `bank-ledger.js` `OUT_STATUSES`、`bank-common.js` 标签与配色。**不进** `bank_status_options` 种子和 `TRANSFER_OUT_STATUSES`。
3. `bankApply.js`：`feeFor(db, companyId)` 与 `insertTransferFee(db, companyId, parentRow)`（经 `insertLedger`；设置为 0 或父行没绑户口就不写）。费行形状见 spec §2。
4. `approvePendingTx` 本户分支（~972）：给 withdraw 行写一个 `trf_...` 组号，写完调 `insertTransferFee`。
5. 删除：`ledgerRowsToDelete` 审批组整组删已能带上费行，确认；单子照旧打回待处理。
6. 日报 `computeBankDailyReport`：REPORT 加 `bank fee` 行（负数 + 笔数）；TRANSACTION 计数排除；渠道 `tx_count` 不数费行；`day_out` / `day_net` / `total_outflow` 照算。前端 REPORT 显示这一行（配色按出账）。
7. 老测试夹具：公司 `transfer_fee` 设 0，老断言一个不改。
8. 改了的 js / css 换 `server/index.js` 里的 `?v=`；新文案进 i18n 字典。

## 验收

- 新测试 `server/tests/bank-fee.test.js`：本户审批 K100 → 两行流水（withdraw 100 + bank fee 0.5，同组、`fee_of_id` 对）、户口余额 −100.50、单子 approved（已付 = 100）。
- `transfer_fee = 0` → 只有一行。
- 删除那笔审批 → 两行一起进最近删除、余额回来、单子回待处理。
- 日报：BANK FEE 行 −0.50 / 1 笔；TRANSACTION、W/D COUNT、TOTAL WIN/LOSE 不变；渠道 OUTFLOW 含 0.50、COUNT 不变。
- `npm test` 全绿。
