// 接单区 REF 提示条（bank-ledger.js 的 refNoteParts / renderPendingRefNote）。
//
// 2026-11-27 真盘方演练截图：客户拿旧单据下单，审批被服务端以「REF 已用在平台单 …」拦下后，
//   1. 报错和「REF 已入账过 …」两条红字说同一件事；
//   2. td 继承了 white-space: nowrap，长提示冲出单据格，压在日期 / 时间 / MODE 上；
//   3. 下一轮后台刷新把报错冲掉，行高一缩一涨——员工说的「鬼畜」之一；
//   4. 审批先弹「单据对不上」确认，按了「仍然审批」才被服务端拒。
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const SRC = fs.readFileSync(path.join(__dirname, "../../public/js/bank-ledger.js"), "utf8");
const CSS = fs.readFileSync(path.join(__dirname, "../../public/css/style.css"), "utf8");
const grab = (name) => {
  const start = SRC.indexOf(`function ${name}(`);
  assert.ok(start > 0, `${name} 不见了`);
  return SRC.slice(start, SRC.indexOf("\n  }\n", start) + 4);
};

function loadRefNoteParts({ banks = [], ocrRunning = true } = {}) {
  const { sameSlipAccount } = require("../../public/js/ledger-bank-pick.js");
  const esc = (s) => String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  return new Function(
    "window", "esc", "bankRows", "slipOcrRunning", "OCR_LOW_CONFIDENCE", "centsOf", "digitsOf",
    `${grab("slipOcrPending")}\n${grab("slipMismatches")}\n${grab("refNoteParts")}; return refNoteParts;`
  )(
    { sameSlipAccount },
    esc,
    banks,
    ocrRunning,
    85,
    (v) => Math.round(Number(v || 0) * 100),
    (v) => String(v || "").replace(/\D/g, "")
  );
}
const row = (ref, bankId = "") => ({
  querySelector: (sel) => {
    if (sel === ".pend-ref-input") return { value: ref };
    if (sel === "select.pend-bank-deposit") return bankId ? { value: String(bankId) } : null;
    return null;
  },
});
const texts = (html) => [...html.matchAll(/data-tone="(\w+)">([\s\S]*?)<\/span>(?=<span class="pend-ref-chip"|$)/g)]
  .map((m) => `${m[1]}:${m[2].replace(/<[^>]+>/g, "").trim()}`);

test("服务端报错和「REF 已入账过」是同一件事时只留一条", () => {
  const parts = loadRefNoteParts();
  const flags = { tx_type: "DEPOSIT", slip_ref: "2632702061939002", slip_ref_used_tx: "172040856342" };
  const err = "REF 2632702061939002 已用在平台单 172040856342（流水 #5），同一张单据不能入账两次";
  const out = texts(parts(row("2632702061939002"), flags, err).html);
  assert.deepEqual(out, ["bad:REF 已入账过 172040856342"]);
});

test("别的报错（格式不对、平台回错）照样显示在最前面", () => {
  const parts = loadRefNoteParts();
  const flags = { tx_type: "DEPOSIT", slip_ref: "", slip_ref_used_tx: "" };
  const out = texts(parts(row("x"), flags, "REF 只能是 4～40 位字母数字").html);
  assert.deepEqual(out, ["bad:REF 只能是 4～40 位字母数字"]);
  assert.equal(parts(row("x"), flags, "REF 只能是 4～40 位字母数字").tone, "bad");
});

test("收款户与单据一致 / 不符、识别中：按选中的户和 OCR 结果出标", () => {
  const banks = [{ id: 1, account_number: "0001225830" }, { id: 2, account_number: "1111111111" }];
  const parts = loadRefNoteParts({ banks });
  const flags = { tx_type: "DEPOSIT", amount: 10, ocr_amount: "10.00", ocr_account: "1225830", attachment_url: "u", ocr_attachment_url: "u", ocr_status: "done" };
  assert.ok(texts(parts(row("R", 1), flags).html).includes("info:收款户与单据一致"));
  // 对不上是「请人看一眼」，琥珀（warn）；红色（bad）只给拦住审批的错误。
  assert.ok(texts(parts(row("R", 2), flags).html).some((t) => t.startsWith("warn:收款户不符")));
  const fresh = { tx_type: "DEPOSIT", attachment_url: "new", ocr_attachment_url: "", ocr_status: "" };
  assert.deepEqual(texts(parts(row(""), fresh).html), ["info:单据识别中…"]);
  assert.deepEqual(texts(loadRefNoteParts({ ocrRunning: false })(row(""), fresh).html), [], "队列不在跑不挂");
});

// 钱包单（CONTEXT.md「钱包进账」）：候选由服务端给，页面只管预选、锁户口、要不要人选。
function walletRow({ ref = "R1", mode = "bank" } = {}) {
  const sel = { value: "", _html: "", set innerHTML(h) { this._html = h; this.value = ""; }, get innerHTML() { return this._html; } };
  const box = { dataset: {}, hidden: true, querySelector: () => sel };
  const els = { ".pend-ref-input": { value: ref }, ".pend-mode": { value: mode }, ".pend-wallet": box, ".pend-wallet-pick": sel };
  return { sel, box, els, classList: { contains: () => false }, querySelector: (s) => els[s] || null };
}
function loadWallet() {
  return new Function("esc", "normRef", "updateDepositSlipGate",
    `${grab("claimOf")}\n${grab("refIsCurrent")}\n${grab("walletClaimsOf")}\n${grab("syncWalletPick")}; return { claimOf, walletClaimsOf, syncWalletPick };`
  )(String, (v) => String(v || "").toUpperCase().replace(/[\s\-/]+/g, ""), () => {});
}
const claimRow = (id, bank = 1) => ({ ledger_id: id, bank_account_id: bank, bank_acc: "BSP" + bank, ref: "294EWTA" + id, entry_time: "2026-12-27 10:00:00" });

test("钱包单：一笔预选并锁它的户口；几笔不预选；REF 改过没存 / REDEP 都不算", () => {
  const w = loadWallet();
  const tr = walletRow();
  const flags = { slip_ref: "R1", slip_claim: null, wallet_claims: [claimRow(5, 9)] };
  w.syncWalletPick(tr, flags);
  assert.deepEqual([tr.box.hidden, tr.sel.value], [false, "5"]);
  assert.equal(w.claimOf(tr, flags).bank_account_id, 9);
  tr.els[".pend-ref-input"].value = "R2";
  assert.equal(w.claimOf(tr, flags), null);
  w.syncWalletPick(tr, flags);
  assert.equal(tr.box.hidden, true);
  tr.els[".pend-ref-input"].value = "r-1";
  tr.els[".pend-mode"].value = "redeposit";
  assert.deepEqual(w.walletClaimsOf(tr, flags), []);
  const many = walletRow();
  w.syncWalletPick(many, { ...flags, wallet_claims: [claimRow(5), claimRow(6)] });
  assert.equal(many.sel.value, "");
  assert.equal(w.claimOf(many, { ...flags, wallet_claims: [claimRow(5), claimRow(6)] }), null);
});

test("钱包单：员工选过的后台刷新不改；选的没了、说了「都不是」又来新登记，都要重新选", () => {
  const w = loadWallet();
  const tr = walletRow();
  const flags = (...ids) => ({ slip_ref: "R1", slip_claim: null, wallet_claims: ids.map((id) => claimRow(id)) });
  const pick = (v) => { tr.sel.value = v; tr.box.dataset.picked = "1"; };
  w.syncWalletPick(tr, flags(5, 6));
  pick("6");
  w.syncWalletPick(tr, flags(5, 6, 7));
  assert.equal(tr.sel.value, "6");
  w.syncWalletPick(tr, flags(5, 7));
  assert.equal(tr.sel.value, "", "选的那笔被别人认领了");
  pick("0");
  w.syncWalletPick(tr, flags(5));
  assert.equal(tr.sel.value, "0");
  w.syncWalletPick(tr, flags(5, 8));
  assert.equal(tr.sel.value, "", "又登记了一笔：可能就是它");
});

test("报错钉在行上：后台刷新不传 error 时沿用，改 REF / 存成功才清", () => {
  const fn = grab("renderPendingRefNote");
  assert.match(fn, /if \(error === undefined\) error = tr\.dataset\.refError \|\| "";/);
  assert.match(fn, /else if \(error\) tr\.dataset\.refError = error;/);
  assert.match(fn, /else delete tr\.dataset\.refError;/);
  // 后台刷新（syncPendingTx）只传 flags，不传 error
  assert.match(SRC, /renderPendingRefNote\(row, r\);/);
  // 改 REF 清掉；存草稿成功清掉
  assert.match(SRC, /renderPendingRefNote\(tr, pendingRowData\(tr\), ""\);/);
  assert.match(SRC, /renderPendingRefNote\(tr, cached \|\| row, ""\);/);
  assert.match(SRC, /delete receiptViewerRow\.dataset\.refError;/);
});

test("提示条要换行：td 继承了 nowrap，.pend-ref-note 必须改回 normal", () => {
  // 认行首那条独立规则：手机卡片那段还有一条只排 grid-area 的 `… .pending-rows .pend-ref-note {}`。
  const rule = CSS.match(/^\.pend-ref-note \{[^}]*\}/m)[0];
  assert.match(rule, /white-space: normal/);
  assert.match(rule, /min-width: 0/);
});

test("REF 已入账过：审批在前端直接拦，排在「单据对不上」确认之前", () => {
  const block = SRC.slice(SRC.indexOf('const approveBtn = e.target.closest(".pend-approve");'), SRC.indexOf("function submitPendingApproval("));
  const usedAt = block.indexOf("flags?.slip_ref_used_tx && typed === String(flags.slip_ref");
  const confirmAt = block.indexOf("if (mismatch.amount || mismatch.account)");
  assert.ok(usedAt > 0, "要有已入账 REF 的前端拦截");
  assert.ok(confirmAt > usedAt, "拦截要在二次确认之前");
  assert.match(block.slice(usedAt, confirmAt), /return;/);
});
