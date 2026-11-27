# 转账手续费 + 半自动提现：ticket 索引

spec：`../spec.md`；规矩：`CONTEXT.md`「提现 / 转账手续费（BANK FEE）」、`docs/adr/0001-withdraw-balance-hard-block.md`。

| # | ticket | 阻塞 | 状态 |
|---|---|---|---|
| 01 | [本户审批记手续费（tracer bullet）](01-approve-bank-records-fee.md) | — | 完成 67c7f4b |
| 02 | [本户余额拦死 + 选银行看余额](02-balance-hard-block-bank.md) | 01 | 完成 8b598be（下拉**不按余额排序**，2026-11-28 用户定：固定顺序 + 显示余额 + ⚠） |
| 03 | [拆分调钱扣费 + 合并拦死](03-split-fee-and-block.md) | 02 | 完成（见 git log） |
| 04 | [互转 / 封禁户转出 / 调钱弹窗](04-transfers-drain-modal.md) | 01 | 完成（见 git log）。`GET /api/banks/transfer-fee` 提前在这里加了 |
| 05 | [恢复 / 编辑联动，费行不能单独动](05-restore-edit-guard.md) | 01 | 完成（见 git log）。改户口时入账时间也跟着同步；带手续费的转账不能改成不绑户口 |
| 06 | [月报 BANK FEE + 支付设置](06-monthly-and-settings.md) | 01 | 完成（见 git log） |

做法：先 01；之后 02→03 一条线，04 / 05 / 06 任意顺序。每张 ticket 单独一次 `/implement`（或「按 ticket 0X 实现」），之间清空上下文。
做完一张把状态改成「完成」并写上 commit。

**不在这批**：提现单显示客人收款银行 / 账号 / 户名——等真盘方演练（测试会员下一张提现单、只读脚本看 PENDING 原始数据）后另开。
