"use strict";

// 支付渠道 BankBranch 的录入格式（PAPUA，2026-11-18）：银行代号 + 分行号，例如 BSP968。
//
// 前端 public/js/bank-channels.js 有一份同样的正则做即时提示，真正的闸门在这里
// （POST / PUT /api/banks）。改格式两处一起改，bank-branch-format.test.js 守着。
//
// 归一化：去掉空格与连字符、转大写——员工手打「bsp 968」「BSP-968」都存成 BSP968，
// 同一家分行不会因为写法不同在列表 / 搜索 / 自动补全里变成两个名字。

const BANK_BRANCH_RE = /^[A-Z]{2,10}[0-9]{1,6}$/;
const BANK_BRANCH_ERROR = "BankBranch 格式：银行代号 + 分行号，例如 BSP968";

function normalizeBankBranch(raw) {
  return String(raw ?? "").replace(/[\s-]+/g, "").toUpperCase();
}

function isValidBankBranch(value) {
  return BANK_BRANCH_RE.test(String(value ?? ""));
}

module.exports = { BANK_BRANCH_RE, BANK_BRANCH_ERROR, normalizeBankBranch, isValidBankBranch };
