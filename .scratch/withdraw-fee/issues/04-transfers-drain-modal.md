# 04 两户互转 / 转出封禁户余额 / 调钱弹窗的手续费

- 阻塞：01
- 被它阻塞：无
- 规矩：`CONTEXT.md`「提现 / 转账手续费」中「自动扣」「调钱弹窗的其他出账」「转出封禁户余额」；细节：spec §3.2 后三行、§4 调钱弹窗 / 封禁户弹窗

## 要做

1. `insertInternalTransferPair`（`bankApply.js` 1310）：给「从」户那条 `bank trf` 调 `insertTransferFee`。调钱弹窗 `bank trf` 与封禁户转回本公司都走它。
2. `drainBannedAccount`（1453）：实际转出金额 = 余额 − 手续费（转本公司、转别家两条路都是），余额 ≤ 手续费时拒绝；转别家的 `cash out` 行后调一次费。原有余额检查改成含费。
3. `submitTransfer`（1331）：body 新增 `bank_fee`（缺省 true）；出账、绑了户口、status ∉ {`bank trf`, `redeposit`} 且 true 时扣。
4. 前端调钱弹窗：出账且非 `bank trf` / `redeposit` 时显示勾「这笔是银行转账（扣手续费 K0.50）」，默认勾上，提交带 `bank_fee`。封禁户转出弹窗显示「实际转出 = 余额 − 手续费」。
5. 删除：互转那对 `INTERNAL_PAIR_SQL` 分支要把费行一起删（费行 status 不是 bank trf / bank transfer，按 `fee_of_id` 带上）；调钱弹窗单条出账（非组行）删除时带上 `fee_of_id = row.id` 的行。
6. i18n、换 `?v=`。

## 验收

- 互转 100：「从」户 −100.50、「到」户 +100，总余额 −0.50；C STATUS 表不变。
- 封禁户余额 300 转回本公司 → 转出 299.50 + 费 0.50，封禁户余额 0、能归档；当天 EXPENSES + BANK FEE 合计 = +299.50。
- 封禁户余额 0.40 → 拒绝。
- 调钱弹窗 `cash out` 默认扣、`bank_fee:false` 不扣、没绑户口不扣、`redeposit` 不扣。
- 删除互转 → 三行一起删；删除单条 cash out → 连费一起删。
- `bank-internal-transfer.test.js`、`transfer-modal.test.js` 全绿。
