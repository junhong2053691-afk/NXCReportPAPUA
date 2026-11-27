# 05 恢复 / 编辑跟着转账走，费行不能单独动

- 阻塞：01
- 被它阻塞：无（04 做完后再补互转 / 弹窗出账的恢复用例）
- 规矩：`CONTEXT.md`「提现 / 转账手续费」中「跟着转账走」；细节：spec §3.4

## 要做

1. **先读** restore 路由（`routes/banks.js` ~1183）与 `deletedRowsToRestore`（`bankApply.js` 1228）：恢复是原 id 回插还是新 id？新 id 的话，恢复父行后要把费行的 `fee_of_id` 改成新 id。
2. 恢复任何一行时一起恢复 `fee_of_id` 指向它的已删费行；直接恢复费行 → 拒绝（提示随转账恢复）。审批组照旧逐行恢复、平台单冲突闸门不变。
3. `PUT /ledger/:id`（~1050）：改 `bank_account_id` → 费行户口与 `bank_acc` 同步改，新旧两户 `refreshBankBalance`；改金额不动费行；`PUT` / `DELETE` 费行本身 → 400。
4. `POST /api/banks/ledger`：拒收 `status='bank fee'`（照 `adjustment` 的拒收写法）。
5. 交易记录页：费行 STATUS 显示 BANK FEE，任何人不可编辑、不可单独删（照 ADJ 行的前端处理，`bank-common.js` `statusLabel`）。表尾 TOTAL 照算（它是真出账，和 ADJ 不同）。
6. 换 `?v=`。

## 验收

- 删本户审批后从最近删除恢复 withdraw 行 → 费行一起回来、余额对、单子照原规则关单。
- 恢复费行本身 → 拒绝。
- 把一笔本户提现从 A 户改到 B 户 → 费行到 B 户；A、B 余额各差对。
- 改提现金额 → 费行仍 0.50。
- `POST /ledger` status `bank fee` → 400；`PUT` / `DELETE` 费行 → 400。
- 04 做完后：互转、单条 cash out 恢复也带费行。
