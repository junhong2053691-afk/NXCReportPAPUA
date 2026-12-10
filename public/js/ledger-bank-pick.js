// 流水表保存时 BANK ACC 怎么定——纯函数，DOM 读取留在 bank-accounts.js 的 rowBankId。
//
// 返回：
//   { mode: "keep" }        编辑已有行且 BANK ACC 没动：请求里不带 bank_account_id，服务端原样保留
//   { mode: "set", id }     绑到 id（0 = 解绑）
//   { mode: "invalid" }     打了认不出的户口名：让员工从下拉选，绝不静默兜底
//
// ⚠️ 已有行**永远不能**走「当前筛选户口 / 第一个运营户口」兜底。2026-11-06 员工演练：编辑一行
// 不绑户口的开销、只改 OTHER，保存后被绑到第一个户口、余额被扣；封禁户的历史行也一样——
// 封禁户不在 usableBanks() 里，标签匹配不上，于是被改绑到某个运营户口。那个兜底只属于新增行。
function resolveRowBank(input) {
  const o = input || {};
  const text = String(o.text || "").trim();
  if (o.cleared) return { mode: "set", id: 0 };

  if (o.isExisting) {
    // 「没动」必须排在任何标签匹配之前：封禁户的行显示成「1. TEST BANK (…)」，序号前缀
    // 曾被匹配成运营列表第 1 个户口，验证修复时就这样把 #1875 改绑走了。
    if (text === String(o.origText || "").trim()) return { mode: "keep" };
    if (o.matchedId) return { mode: "set", id: Number(o.matchedId) };
    if (!text) return { mode: "set", id: 0 };
    const label = String(o.datasetLabel || "");
    if (o.datasetBankId && label && label.toUpperCase() === text.toUpperCase()) {
      return { mode: "set", id: Number(o.datasetBankId) };
    }
    return { mode: "invalid" };
  }

  if (o.matchedId) return { mode: "set", id: Number(o.matchedId) };
  const label = String(o.datasetLabel || "");
  if (o.datasetBankId && (!text || label.toUpperCase() === text.toUpperCase())) {
    return { mode: "set", id: Number(o.datasetBankId) };
  }
  if (!text && o.activeBankId) return { mode: "set", id: Number(o.activeBankId) };
  return { mode: "set", id: o.firstUsableId != null ? Number(o.firstUsableId) : null };
}

// 把员工在 BANK ACC 格里的文本解析成户口 id。options 按下拉顺序：[{ id, label, aliases }]。
// 只打序号（"3" / "3."）→ 按下拉位置选，这是键盘快速录入；序号后面还有字，就必须整段等于
// 那个位置的标签，否则按标签 / 别名找。以前是「看到序号就取那个位置」，于是封禁户的
// 「1. TEST BANK (…)」被解析成运营列表第 1 个户口，户名自带编号的「2. ING john」被解析成
// 下拉第 2 个户口——两者都会把流水静默绑到别的户口上。
function matchBankByLabel(text, options) {
  const t = String(text || "").trim();
  const list = Array.isArray(options) ? options : [];
  if (!t) return null;
  const upper = t.toUpperCase();
  const num = t.match(/^(\d+)(?:\.\s*|\s+|$)(.*)$/);
  if (num) {
    const opt = list[Number(num[1]) - 1];
    const rest = String(num[2] || "").trim();
    if (opt && (!rest || String(opt.label || "").toUpperCase() === upper)) return opt.id;
  }
  const hit = list.find(
    (opt) =>
      String(opt.label || "").toUpperCase() === upper
      || (opt.aliases || []).some((a) => String(a || "").trim() && String(a).trim().toUpperCase() === upper)
  );
  return hit ? hit.id : null;
}

// 审批平台单的银行下拉（本户 / 拆分自付）。**固定按户口列表顺序、不加位置序号、不预选**。
// 2026-11-06 员工演练：旧实现把上一笔用过的户口顶到第一位、每审一笔重排，误点一次那个错的
// 户口下一笔就排第一，连环误点；位置序号又叠在户名自带的编号前（「1. 7. Ubank MAT」）。
// 用户确认固定顺序。位置序号只属于流水表 BANK ACC 格（那里靠它键盘录入），<select> 用不上。
function bankSelectOptionsHtml(banks, labelOf, selected) {
  const escAttr = (s) => String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const sel = selected == null || selected === "" ? "" : String(selected);
  return '<option value="">—</option>' + (Array.isArray(banks) ? banks : []).map((b) =>
    `<option value="${escAttr(b.id)}" translate="no"${sel && sel === String(b.id) ? " selected" : ""}>${escAttr(labelOf(b))}</option>`
  ).join("");
}

// 单据 OCR 读出的收款账号（「to BSP 0001393052」/ 网银「Account Number : 9680001356089」）和渠道的 account_number 是不是同一个户口。
// 只比数字、去掉前导 0（单据上补零、渠道资料里可能没补）；少于 SLIP_ACCOUNT_MIN_DIGITS 位不认——
// OCR 读出半截号码时宁可不认，也别碰巧对上一个短号。
const SLIP_ACCOUNT_MIN_DIGITS = 5;
function slipAccountKey(v) {
  const key = String(v == null ? "" : v).replace(/\D/g, "").replace(/^0+/, "");
  return key.length >= SLIP_ACCOUNT_MIN_DIGITS ? key : "";
}
// BSP 网银回执上的账号是 13 位 = 3 位分行号 + 10 位户口号（9680001356089），短信 / 渠道资料常只写 10 位
// （0001356089）：一边恰好 13 位、另一边不到 10 位时，拿 13 位的后 10 位和另一边补零到 10 位再比一次。
const BSP_BRANCH_DIGITS = 3;
const BSP_ACCOUNT_DIGITS = 10;
function withoutBspBranch(long, short) {
  const l = String(long == null ? "" : long).replace(/\D/g, "");
  const s = String(short == null ? "" : short).replace(/\D/g, "");
  if (l.length !== BSP_BRANCH_DIGITS + BSP_ACCOUNT_DIGITS || !s || s.length > BSP_ACCOUNT_DIGITS) return false;
  return Boolean(slipAccountKey(s)) && l.slice(BSP_BRANCH_DIGITS) === s.padStart(BSP_ACCOUNT_DIGITS, "0");
}
function sameSlipAccount(a, b) {
  const x = slipAccountKey(a);
  if (!x) return false;
  return x === slipAccountKey(b) || withoutBspBranch(a, b) || withoutBspBranch(b, a);
}
// 充值单按单据收款账号预选 BANK（CONTEXT.md「单据 REF」→ 收款户预选）：banks 只传运营中的户。
// 恰好一个户对得上才返回它；对不上或对上多个（资料重复）都返回 null，交给员工自己选。
function bankForSlipAccount(banks, account) {
  if (!slipAccountKey(account)) return null;
  const hits = (Array.isArray(banks) ? banks : []).filter((b) => sameSlipAccount(b?.account_number, account));
  return hits.length === 1 ? hits[0] : null;
}

// 提现从某户付出去要多少、够不够（CONTEXT.md「半自动提现」）。与服务端 bankApply.assertCanPayFromBank
// 同一个判法（按分算，余额 ≥ 金额 + 手续费才够）；这里只是早点提示，服务端才是闸。
function withdrawPayPlan(amount, fee, balance) {
  const c = (n) => Math.round(Math.abs(Number(n) || 0) * 100);
  const feeCents = c(fee);
  const totalCents = c(amount) + feeCents;
  const balanceCents = Math.round((Number(balance) || 0) * 100);
  return { total: totalCents / 100, fee: feeCents / 100, enough: balanceCents >= totalCents };
}

// 提现单 BANK 下拉的选项文字：户名 · 当前余额，不够付的挂 ⚠（2026-11-28 用户定：**顺序照旧固定**，
// 不按余额重排——原版演练里重排导致连环误点）。money 是格式化函数。
function withdrawBankLabel(label, balance, plan, money) {
  return `${label} · ${money(balance)}${plan && !plan.enough ? " ⚠" : ""}`;
}

if (typeof window !== "undefined") {
  window.resolveRowBank = resolveRowBank;
  window.matchBankByLabel = matchBankByLabel;
  window.bankSelectOptionsHtml = bankSelectOptionsHtml;
  window.sameSlipAccount = sameSlipAccount;
  window.bankForSlipAccount = bankForSlipAccount;
  window.withdrawPayPlan = withdrawPayPlan;
  window.withdrawBankLabel = withdrawBankLabel;
}
if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    resolveRowBank, matchBankByLabel, bankSelectOptionsHtml, sameSlipAccount, bankForSlipAccount,
    withdrawPayPlan, withdrawBankLabel,
  };
}
