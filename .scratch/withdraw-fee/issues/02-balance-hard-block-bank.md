# 02 本户审批余额不够拦死 + 选银行时看得到余额

- 阻塞：01
- 被它阻塞：03
- 规矩：`CONTEXT.md`「半自动提现」、`docs/adr/0001-withdraw-balance-hard-block.md`；细节：spec §3.3、§4 前两行

## 要做

1. `prepareApproval`（`bankApply.js` ~675）本户分支：`displayBalanceForAccount(户口, 入账日) < amount + feeFor()` → 409 `INSUFFICIENT_BALANCE`（消息带户口名、当前余额、需要多少）。**在回写盘方之前**判，余额不够就一个盘方请求都不发。
2. 写账那一步（`approvePendingTx` 事务内）再判一次，防并发审批。
3. 接单区提现行 BANK 下拉（`pendingBankOptionsHtml` → `bankSelectOptionsHtml`，`bank-ledger.js` ~1543 / `ledger-bank-pick.js`）：每个选项带当前余额，按余额降序；仍**不预选**。充值行的 `depositBankOptionsHtml` 不动。下拉刷新比对的是 `select.dataset.optionsHtml`，别改回比 `innerHTML`。
4. 提现行显示「实际转出 K100.50（含手续费 K0.50）」，币种用 `dashCurrencySymbol()`；选中户口不够付时行内提示、禁用审批按钮。手续费值从后端拿（`GET /pending-tx` 带上，或新 `GET /api/banks/transfer-fee`——若 06 未做，先在 `GET /pending-tx` 响应里带 `transfer_fee`）。
5. i18n：「实际转出 …（含手续费 …）」加 `I18N_PHRASES` 规则（反向规则锚定数字）。换 `?v=`。

## 验收

- 余额 100.49 审批 K100 → 409，**`globalThis.fetch` 桩零调用**，零流水。
- 余额 100.50 → 通过。
- `transfer_fee = 0` 时余额 100 付 100 → 通过。
- 直连开着时，余额不够不调 `/transactions/update`（`platform-pending.test.js` 风格的断言）。
- 浏览器：接单区提现行下拉显示余额且按余额排序、实际转出数正确、不够付时按钮禁用。
