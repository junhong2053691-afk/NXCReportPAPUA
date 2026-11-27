# Spec：转账手续费（BANK FEE）+ 半自动提现

- 日期：2026-11-27，PAPUA
- 规矩来源：`CONTEXT.md`「提现 / 转账手续费（BANK FEE）」与 `docs/adr/0001-withdraw-balance-hard-block.md`。
  本文只讲**怎么落到代码**；规矩有出入时以 CONTEXT.md 为准。
- 状态：待拆 ticket

## 1. 要解决什么

PNG 银行每笔转账收手续费（默认 K0.50），后台不记，账上余额会慢慢比网银多；提现付款不查余额，
可以付出负数。目标：

1. 我方户口每转出一笔，系统自动记一条 `bank fee` 流水，余额、报表都对。
2. 提现审批（本户 / 拆分自付）余额不够付「金额 + 手续费」就拦死；员工选银行时看得到余额和实际转出数。
3. 系统绝不发起银行转账。

**不在本 spec**：提现单上显示客人收款银行 / 账号 / 户名（等真盘方演练看到 PENDING 提现单原始数据再定）；
批量审批；网银批量付款文件。

## 2. 数据模型

| 改动 | 说明 |
|---|---|
| `companies.transfer_fee REAL NOT NULL DEFAULT 0.5` | `server/db/init.js` 加列（照 `merchant_id` / `platform_writeback` 的写法），老公司迁移后即 0.5。`0` = 不记 |
| `bank_ledger.fee_of_id INTEGER NOT NULL DEFAULT 0` | 手续费行指向它那笔转账的 ledger id；普通行为 0。`bank_ledger_deleted` 同加。**为什么不只靠 `transfer_group_id`**：拆分一批里有多行自付，各有一笔手续费，逐行恢复 / 改户口时要知道哪笔费属于哪行 |
| 状态值 `bank fee` | 进 `bankApply.js` 的 `OUT_STATUSES`、`bankReport.js` 的 `STATUS_LABELS` / `TOTAL_OUTFLOW_STATUSES`、前端 `bank-ledger.js` 的 `OUT_STATUSES`（否则 `splitHelpTrf` 当成 IN）、`bank-common.js` 的标签与配色。**不进** `bank_status_options` 种子、不进 `TRANSFER_OUT_STATUSES`，任何下拉都选不到 |

手续费行的形状：`status='bank fee'`、`amount_out = 公司当时的 transfer_fee`、其余金额 0、`bank_account_id` / `bank_acc` = 那笔转账的户口、
`transfer_group_id` = 那笔转账的组号、`auto_generated` = 那笔转账的值、`fee_of_id` = 那笔转账的 id、`entry_time` 同那笔转账、
`c_status` / `username` 空、**`tx_id` 空**（实现 01 时改：已付 / 防重锁 / 恢复冲突 / `otherLedgerForTx` 都按 tx_id 找行，费行挂单号会被当成同一张单的另一笔）。

## 3. 后端

### 3.1 一个写入口

`bankApply.js` 新增 `insertTransferFee(db, companyId, parentRow)`（内部调 `insertLedger`，所以 `refreshBankBalance` 自动跑）：
读 `companies.transfer_fee`，为 0 或 `parentRow.bank_account_id` 为 0 时什么都不写。**所有扣费点只调这一个函数**。
另给 `feeFor(db, companyId)` 读设置值，余额检查与前端展示共用。

### 3.2 扣费点

| 入口 | 位置 | 做法 |
|---|---|---|
| 审批「本户」 | `approvePendingTx` bank 分支（~972） | 写 withdraw 行后调 `insertTransferFee`。本户行**不加组号**（实现 01 时改：带组号的 auto withdraw 行会被 `splitPendingForRow` 当成拆分批次）；`ledgerRowsToDelete` 改成按 `fee_of_id` 带上手续费 |
| 拆分调钱自付行 | `help_split` 分支（~828） | 每个自付行各调一次；协助方行不调 |
| 两户互转 | `insertInternalTransferPair`（1310） | 给「从」户那条调一次。调钱弹窗与转出封禁户余额（转回本公司）共用此函数，自动覆盖 |
| 转出封禁户余额 → 别家 | `drainBannedAccount`（1453） | `cash out` 行后调一次。**转出金额 = 余额 − 手续费**（转回本公司那条路同样），余额 ≤ 手续费时拒绝 |
| 调钱弹窗其他出账 | `submitTransfer`（1331） | body 新增 `bank_fee: true/false`（默认 true）；出账、绑了户口、status ∉ {`bank trf`, `redeposit`} 且为 true 时调一次。`bank trf` 走互转那条，永远扣 |
| 审批「调钱」/ REDEP / 按已付结单 | — | 不扣 |

### 3.3 余额拦死

`prepareApproval`（675）在只读预检里加：
- 本户：`displayBalanceForAccount(该户, 入账日) ≥ amount + fee`，否则 409 `INSUFFICIENT_BALANCE`（带户口、余额、需要多少）。
- 拆分：按户口合并本批自付行，`Σ金额 + 行数 × fee ≤ 余额`，否则整批 409。
- 写账前在同一个事务里再判一次（预检与写账之间可能有别的审批）。
- 预检在直连回写盘方**之前**（`prepareApproval → completeOnPlatform → 写账` 的顺序不变），余额不够就不去碰盘方。
- 封禁户转出原有的余额检查改成含手续费。

### 3.4 删除 / 恢复 / 编辑

- `ledgerRowsToDelete`（1204）：审批组已整组删，费行在组里自然带上。互转分支的 `INTERNAL_PAIR_SQL` 要把 `fee_of_id` 指向这对的费行一起带上。
  非组行（调钱弹窗单条出账）：额外带上 `fee_of_id = row.id` 的行。
- `deletedRowsToRestore`（1228）：恢复任何一行时，一起恢复 `fee_of_id` 指向它的已删费行；恢复费行本身 → 拒绝（只能随转账恢复）。
  注意恢复后 id 会变吗？若恢复是重新插入，`fee_of_id` 要改成新 id——实现前先看 restore 路由（`routes/banks.js` ~1183）。
- `PUT /ledger/:id`（`routes/banks.js` ~1050）：改了 `bank_account_id` → 同步改它的费行户口与 `bank_acc`，两户都 `refreshBankBalance`；
  改金额不动费行；直接改 / 删费行 → 400。
- `POST /api/banks/ledger`：拒收 `status='bank fee'`（同 `adjustment` 的写法）。

### 3.5 报表

- `computeBankDailyReport`（`bankReport.js` 237）：`bank fee` 加 REPORT 行 `bank fee`（金额负数、笔数）；
  在 TRANSACTION 计数（311）处排除；不进 WIN/LOSE（现状就不进，确认即可）；进 `day_out` / `day_net` / `total_outflow`。
  渠道 COUNT（`bank.tx_count`）**不数费行**（见 §7 待定 1）。
- 月报 `monthlyReport.js`：加 `fee` 桶（`status='bank fee'` 的 `ABS(amount_out)`），前端 `monthly-report.js` 列与导出表头加 BANK FEE。
- C STATUS 表、往来账：费行 `c_status` 永远空，天然不进。

### 3.6 设置

支付设置页（`routes/banks.js` 277–347 那组 admin 路由旁）新增 `GET/PUT /api/banks/transfer-fee`：admin 才能改，
0 ≤ 值 ≤ 100、两位小数，写审计 `company.transfer_fee`。`GET` 所有人可读（前端要展示）。

## 4. 前端

| 地方 | 改动 |
|---|---|
| 接单区提现行 BANK 下拉（`pendingBankOptionsHtml`，`bank-ledger.js` ~1543） | 每个选项带余额，按余额降序；仍不预选。**只改提现**，充值的 `depositBankOptionsHtml` 不动（它有 live receiving / OCR 预选） |
| 接单区提现行 | 显示「实际转出 K100.50（含手续费 K0.50）」；选中户口余额不够时行内提示并禁用审批（服务端仍是唯一的闸）。金额与币种用 `dashCurrencySymbol()` |
| 拆分弹窗「余额 · 付后」（`split-allocation.js`） | 付后扣手续费；任一户口付后 < 0 → 变成**错误**（不再只是标红），提交按钮禁用 |
| 调钱弹窗 | 出账且非 `bank trf` / `redeposit` 时显示勾「这笔是银行转账（扣手续费 K0.50）」，默认勾上，提交带 `bank_fee` |
| 转出封禁户余额弹窗 | 显示「实际转出 = 余额 − 手续费」 |
| 交易记录页 | 费行照常显示，STATUS 显示 BANK FEE，不可编辑 / 不可单独删（同 ADJ 的处理） |
| 日报 REPORT / 月报 | 加 BANK FEE 行 / 列（含 `mobile-table-drawer` 的 `data-m` 列号若受影响要改） |
| 支付设置页 | 手续费输入框（admin） |
| i18n | 新文案进字典；`I18N_PHRASES` 加「实际转出 …（含手续费 …）」规则 |
| 静态资源 | 改了的 js / css 换 `server/index.js` 里的 `?v=` |

## 5. 建议的 tracer-bullet 顺序（给 to-tickets）

1. **本户审批记手续费**：`transfer_fee` 列 + `fee_of_id` 列 + `bank fee` 状态 + `insertTransferFee` + 本户分支 + 整组删除带上费行 + 日报 BANK FEE 行 / TRANSACTION 排除。端到端：审批一张提现，余额少 100.50，REPORT 出现 BANK FEE。
2. **余额拦死（本户）**：预检 + 事务内复判 + 接单区下拉余额排序 / 实际转出 / 行内提示。
3. **拆分调钱**：自付行各扣一次 + 合并余额拦死 + 弹窗付后含费、变错误。
4. **互转 / 封禁户转出 / 调钱弹窗勾选**。
5. **恢复与编辑联动**：逐行恢复带费行、改户口挪费行、费行不可单独动、通用接口拒收。
6. **月报列 + 支付设置页手续费设置**（设 0 = 关）。

1 阻塞其余全部；2 阻塞 3；4、5、6 只依赖 1。

## 6. 测试

新文件 `server/tests/bank-fee.test.js`（照 `bank-adjustment.test.js` / `help-withdraw-approve.test.js` 的夹具）至少覆盖：
- 本户审批 → 两行、余额 −100.50、`fee_of_id` 正确、已付 = 100（单子 approved）。
- `transfer_fee = 0` → 不产生费行，余额检查只看金额。
- 余额 100.49 付 100 → 409 `INSUFFICIENT_BALANCE`，**一个盘方请求都不发**（换 `globalThis.fetch` 断言），一行流水都不写。
- 拆分：同户口两行合并判；协助方行不扣；付满关单不受费行影响。
- 互转扣在「从」户；封禁户 300 → 转出 299.50 + 费 0.50，余额 0、能归档；EXPENSES + BANK FEE 合计 = +299.50。
- 调钱弹窗 `bank_fee:false` 不扣；`bank trf` 无视勾选。
- 删除本户审批 → 费行一起进最近删除、单子打回待处理；恢复 → 费行一起回来。
- 改户口 → 费行跟着挪、两户余额都对。
- 日报：BANK FEE 行金额 / 笔数；TRANSACTION、W/D COUNT、WIN/LOSE 不变；渠道 OUTFLOW 含费。月报 BANK FEE 列。
- `POST /ledger` 拒收 `bank fee`；`PUT` / `DELETE` 费行 400。

既有测试要跑全：`help-withdraw-approve`、`split-partial`、`bank-internal-transfer`、`transfer-modal`、`bank-c-status`、
`company-expenses`、`platform-pending`、`live-receiving`、`i18n` / `i18n-coverage`。夹具里公司默认 `transfer_fee=0.5`
会让老断言的余额差 0.5——**老测试夹具把 `transfer_fee` 设 0**，新行为只在 `bank-fee.test.js` 里测，别为了过测试改老断言。

## 7. 待定（实现前问用户，或按推荐）

1. **渠道 COUNT 数不数费行**：推荐不数（COUNT 是这户当天的交易笔数，一笔提现不该算成 2）。
2. **费行入账时间**：推荐与转账同一刻（同一秒排序时费行在后）。
3. **老数据**：不补记，CONTEXT.md 已定。上线当天之前的流水没有手续费，网银与后台的差额由 admin 用「余额校正」拉平一次。
