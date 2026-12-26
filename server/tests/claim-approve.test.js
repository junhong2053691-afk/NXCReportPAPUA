// 审批充值单时按 REF 认领登记过的进账（lib/slipRef.js 的 claimForPending、lib/bankIns.js 的 convert / revert）。守着的规矩：
// - 认领 = 同一行 unclaim 就地转成 deposit：账上始终只有一行，余额不变；入账日期 = 顾客下单那天；
// - 户口锁死为登记的那个（换了实时收款户、原户封禁 / 归档都照样记在原户）；
// - 金额不同、选了别的户口、同 REF 登记两条 → 409，盘方一个请求都不发；
// - 没配到的单完全照旧；
// - 删掉认领来的 deposit = 变回 unclaim（恢复到账时间），单回接单区、不再自动审批；
// - 回写盘方期间那条登记不许改、不许删。
const test = require("node:test");
const assert = require("node:assert/strict");
const app = require("./helpers/bankInsApp").createApp("claim-approve");
const { resetPlatformPendingState } = require("../lib/platformPending");
const { clearHolds, refHeldBy } = require("../lib/approvalHolds");

let bankA, bankB;
let seq = 0;
const nextRef = () => `2633201000${String(++seq).padStart(6, "0")}`;
const approve = (txId, body) => app.req("POST", `/pending-tx/${txId}/approve`, { mode: "bank", ...body });
const register = async (bank, ref, amount, time = "2026-12-20 09:00:00") => {
  const r = await app.register(bank, [{ slip_ref: ref, amount: String(amount) }], { entry_time: time });
  assert.equal(r.body.results[0].status, "registered", JSON.stringify(r.body));
  return r.body.results[0].ledger_id;
};

test.before(async () => {
  await app.start();
  bankA = app.addBank("BSP968", "1001356089");
  bankB = app.addBank("BSP111", "2002222222");
});
test.after(() => app.stop());
test.beforeEach(() => {
  app.calls = [];
  app.handler = () => app.ok({});
  app.role = "operator";
  resetPlatformPendingState();
  clearHolds();
});

test("认领：同一行转成 deposit，余额不变，日期是下单那天，审计记着认领了哪条", async () => {
  const ref = nextRef();
  const id = await register(bankA, ref, 300);
  const balance = app.balance(bankA);
  app.addDeposit("C-1", 300, { time: "2026-12-23 10:00:00" });
  const r = await approve("C-1", { bank_account_id: bankA, slip_ref: ref, remark: "" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.claimed_ledger_id, id);
  const rows = app.byRef(ref);
  assert.equal(rows.length, 1, "只有一行");
  const [row] = rows;
  assert.equal(row.id, id);
  assert.deepEqual(
    [row.status, row.tx_id, row.username, row.name, row.amount_in, row.entry_time, row.claim_entry_time, row.auto_generated, row.transfer_group_id],
    ["deposit", "C-1", "user_C-1", "Mary Kila", 300, "2026-12-23 10:00:00", "2026-12-20 09:00:00", 1, ""]
  );
  assert.equal(app.balance(bankA), balance, "余额不变");
  assert.equal(app.pending("C-1").state, "approved");
  assert.equal(app.pending("C-1").bank_account_id, bankA);
  assert.equal(app.calls.filter((c) => c.module === "/transactions/update").length, 1);
  const audit = app.lastAudit("pending.approved");
  assert.equal(audit.source, "user");
  assert.equal(audit.metadata.claimed_ledger_id, id);
  assert.equal(audit.metadata.unclaim_before.status, "unclaim");
  assert.equal(app.db().prepare("SELECT COUNT(*) n FROM bank_balance_log WHERE tx_id = 'C-1'").get().n, 1);
});

test("换了 Bank B、A 被封禁：照样上分，记在 A；A 归档了也一样", async () => {
  for (const [tx, state] of [["C-BAN", "banned"], ["C-ARC", "archived"]]) {
    const old = app.addBank("BSP700", "7007007007");
    const ref = nextRef();
    await register(old, ref, 120);
    app.setLifecycle(old, state);
    app.addDeposit(tx, 120, { slipRef: ref });
    const listed = (await app.req("GET", "/pending-tx")).body.rows.find((x) => x.tx_id === tx);
    assert.equal(listed.slip_claim.bank_account_id, old);
    assert.equal(listed.slip_claim.problem, "");
    const r = await approve(tx, { bank_account_id: old });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(app.byRef(ref)[0].bank_account_id, old);
    assert.equal(app.balance(old), 120);
  }
});

test("没配到登记的单选封禁户照旧 400：放行只给配到的", async () => {
  const banned = app.addBank("BSP701", "7017017017");
  app.setLifecycle(banned, "banned");
  app.addDeposit("C-NO", 50);
  const r = await approve("C-NO", { bank_account_id: banned, slip_ref: nextRef() });
  assert.equal(r.status, 400);
  assert.equal(app.calls.length, 0);
});

test("没配到登记的单：照旧新增一条 deposit", async () => {
  const ref = nextRef();
  app.addDeposit("C-OLD", 45, { slipRef: ref });
  const list = (await app.req("GET", "/pending-tx")).body;
  assert.equal(list.rows.find((x) => x.tx_id === "C-OLD").slip_claim, null);
  assert.equal(list.bank_ins_used, true);
  const before = app.balance(bankB);
  assert.equal((await approve("C-OLD", { bank_account_id: bankB })).status, 200);
  assert.equal(app.balance(bankB), before + 45);
  assert.equal(app.byRef(ref)[0].claim_entry_time, "");
});

test("金额不同 409、选别的户口 409、同 REF 两条登记 409：盘方零请求；登记改对后可以审", async () => {
  const ref = nextRef();
  const id = await register(bankA, ref, 100);
  app.addDeposit("C-AMT", 300, { slipRef: ref });
  const amt = await approve("C-AMT", { bank_account_id: bankA });
  assert.equal(amt.status, 409);
  assert.equal(amt.body.code, "CLAIM_AMOUNT_MISMATCH");
  assert.match(amt.body.error, /100\.00.*300\.00/);
  assert.equal((await app.req("PUT", `/ledger/${id}`, { amount_in: 300 })).status, 200);
  const bank = await approve("C-AMT", { bank_account_id: bankB });
  assert.equal(bank.status, 409);
  assert.equal(bank.body.code, "CLAIM_BANK_MISMATCH");
  // 老数据里同 REF 两条（以前不查重）。
  const dup = app.db().prepare(
    "INSERT INTO bank_ledger (company_id, bank_account_id, entry_time, status, amount_in, slip_ref) VALUES ('alpha', ?, '2026-12-20 09:00:00', 'unclaim', 300, ?)"
  ).run(bankB, ref).lastInsertRowid;
  assert.equal((await approve("C-AMT", { bank_account_id: bankA })).body.code, "CLAIM_DUPLICATE");
  assert.equal(app.calls.length, 0, "以上都在回写盘方之前拦下");
  assert.equal((await app.req("DELETE", `/ledger/${dup}`, { reason: "多余" })).status, 200);
  assert.equal((await approve("C-AMT", { bank_account_id: bankA })).status, 200);
});

test("认领过的 REF：第二张单 409 重复", async () => {
  const ref = nextRef();
  await register(bankA, ref, 60);
  app.addDeposit("C-D1", 60, { slipRef: ref });
  app.addDeposit("C-D2", 60, { slipRef: ref });
  assert.equal((await approve("C-D1", { bank_account_id: bankA })).status, 200);
  const second = await approve("C-D2", { bank_account_id: bankA });
  assert.equal(second.status, 409);
  assert.equal(second.body.code, "SLIP_REF_DUPLICATE");
  assert.equal(app.byRef(ref).length, 1);
});

test("调钱弹窗记的 unclaim 也认得，组号清掉（不会被当成拆分批次）", async () => {
  const ref = nextRef();
  const t = await app.req("POST", "/ledger/transfer", {
    direction: "in", status: "unclaim", amount: 75, bank_account_id: bankA, slip_ref: ref, name: "UNKNOWN", remark: "柜台进账", entry_time: "2026-12-19 08:00:00",
  });
  assert.ok(t.body.ledger.transfer_group_id);
  app.addDeposit("C-TRF", 75, { slipRef: ref });
  assert.equal((await approve("C-TRF", { bank_account_id: bankA })).status, 200);
  const [row] = app.byRef(ref);
  assert.equal(row.transfer_group_id, "");
  assert.equal(row.remark, "柜台进账", "没填备注就留原来的");
});

test("REDEP 不认领：登记还在", async () => {
  const ref = nextRef();
  await register(bankA, ref, 33);
  app.addDeposit("C-RE", 33, { slipRef: ref });
  assert.equal((await app.req("POST", "/pending-tx/C-RE/approve", { mode: "redeposit" })).status, 200);
  assert.equal(app.byRef(ref)[0].status, "unclaim");
});

test("删掉认领来的 deposit：变回 unclaim、恢复到账时间，单回接单区、不再自动审批；可以再认领", async () => {
  const ref = nextRef();
  const id = await register(bankA, ref, 210, "2026-12-18 07:30:00");
  app.addDeposit("C-UNDO", 210, { slipRef: ref });
  await approve("C-UNDO", { bank_account_id: bankA });
  const balance = app.balance(bankA);
  const r = await app.req("DELETE", `/ledger/${id}`, { reason: "认错人" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.reverted_to_unclaim, true);
  assert.equal(r.body.reopened, true);
  const [row] = app.byRef(ref);
  assert.deepEqual(
    [row.id, row.status, row.tx_id, row.username, row.name, row.entry_time, row.claim_entry_time, row.auto_generated],
    [id, "unclaim", "", "", "", "2026-12-18 07:30:00", "", 0]
  );
  assert.equal(app.balance(bankA), balance, "钱还在户口里");
  assert.equal(app.pending("C-UNDO").state, "pending");
  assert.equal(app.pending("C-UNDO").auto_claim_blocked, 1);
  assert.equal(app.db().prepare("SELECT COUNT(*) n FROM bank_ledger_deleted WHERE original_id = ?").get(id).n, 0, "不进回收站");
  assert.equal(app.lastAudit("ledger.claim_reverted").reason, "认错人");
  assert.equal((await approve("C-UNDO", { bank_account_id: bankA })).status, 200, "再认领一次");
  assert.equal(app.byRef(ref).length, 1);
});

test("平台单入账的 deposit 不能直接改成 UNCLAIM", async () => {
  const ref = nextRef();
  app.addDeposit("C-EDIT", 15, { slipRef: ref });
  await approve("C-EDIT", { bank_account_id: bankB });
  const r = await app.req("PUT", `/ledger/${app.byRef(ref)[0].id}`, { status: "unclaim" });
  assert.equal(r.status, 400);
  assert.equal(app.byRef(ref)[0].status, "deposit");
});

test("回写盘方期间：那条登记改 / 删都 409；同 REF 另一张单 409；完成后账正确", async () => {
  const ref = nextRef();
  const id = await register(bankA, ref, 90);
  app.addDeposit("C-RACE", 90, { slipRef: ref });
  app.addDeposit("C-RACE2", 90, { slipRef: ref });
  let release;
  const gate = new Promise((r) => (release = r));
  app.handler = async () => {
    await gate;
    return app.ok({});
  };
  const first = approve("C-RACE", { bank_account_id: bankA });
  while (!app.calls.length) await new Promise((r) => setTimeout(r, 5));
  assert.equal((await app.req("PUT", `/ledger/${id}`, { amount_in: 1 })).body.code, "SLIP_REF_BUSY");
  assert.equal((await app.req("DELETE", `/ledger/${id}`, { reason: "x" })).body.code, "SLIP_REF_BUSY");
  assert.equal((await approve("C-RACE2", { bank_account_id: bankA })).status, 409);
  release();
  assert.equal((await first).status, 200);
  assert.equal(app.calls.length, 1);
  assert.equal(app.byRef(ref).length, 1);
  assert.equal(app.byRef(ref)[0].tx_id, "C-RACE");
});

test("盘方失败：502、登记原样、占位释放，重试能过", async () => {
  const ref = nextRef();
  await register(bankA, ref, 88);
  app.addDeposit("C-FAIL", 88, { slipRef: ref });
  app.handler = (call) =>
    call.module === "/transactions/update"
      ? new Response(JSON.stringify({ status: "ERROR", data: { message: "System busy" } }), { status: 200 })
      : app.ok({ transactions: [{ id: call.transactionId, status: "PENDING" }], totalPage: 1 });
  assert.equal((await approve("C-FAIL", { bank_account_id: bankA })).status, 502);
  assert.equal(app.byRef(ref)[0].status, "unclaim");
  assert.equal(refHeldBy("alpha", ref), "");
  app.handler = () => app.ok({});
  assert.equal((await approve("C-FAIL", { bank_account_id: bankA })).status, 200);
});
