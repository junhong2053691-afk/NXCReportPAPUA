// 进账自动配对审批（services/autoClaim.js，docs/adr/0002）。上分不可撤回，所以这里守的主要是「什么时候不自动」：
// - 开关默认关、只有 admin 能改；单笔上限选填，0 = 不限（2026-12-27 用户定）；
// - 单据识别的 REF、金额、收款账号与登记三样都一致才自动，缺一样、超上限、员工手填的、同 REF 两张单都不自动；
// - 钱包单（Wantok Wallet）两边没有共同的 REF，永远不自动；
// - 先登记 / 先来单都行；盘方失败不入账、3 次后停手并留下原因；员工删过入账的单不再自动。
const test = require("node:test");
const assert = require("node:assert/strict");
const app = require("./helpers/bankInsApp").createApp("auto-claim");
const { runAutoClaim, resetAutoClaimForTests, RETRY_MS } = require("../services/autoClaim");
const { resetPlatformPendingState } = require("../lib/platformPending");
const { clearHolds } = require("../lib/approvalHolds");

const ACCOUNT = "1001356089";
let bankA;
let seq = 0;
const nextRef = () => `2700000000${String(++seq).padStart(6, "0")}`;
const slip = (ref, amount, account = ACCOUNT) => ({ ref, amount: amount.toFixed(2), account });
const register = (ref, amount, bank = bankA) => app.register(bank, [{ slip_ref: ref, amount: String(amount) }]);
const setAuto = (enabled, limit = 1000) =>
  app.db().prepare("UPDATE companies SET auto_claim = ?, auto_claim_limit = ? WHERE id = 'alpha'").run(enabled ? 1 : 0, limit);
const run = (opts) => runAutoClaim(app.db(), "alpha", opts);
const updates = () => app.calls.filter((c) => c.module === "/transactions/update");

test.before(async () => {
  await app.start();
  bankA = app.addBank("BSP968", ACCOUNT);
});
test.after(() => app.stop());
test.beforeEach(() => {
  // 每条测试从干净的接单区开始，别让上一条留下的单混进来。
  app.db().prepare("UPDATE bank_tx_pending SET state = 'skipped' WHERE state = 'pending'").run();
  app.calls = [];
  app.handler = () => app.ok({});
  app.role = "operator";
  setAuto(true);
  resetAutoClaimForTests();
  resetPlatformPendingState();
  clearHolds();
});

test("设置：默认关；operator 改不了；上限留空 = 不限；写审计", async () => {
  app.db().prepare("UPDATE companies SET auto_claim = 0, auto_claim_limit = 0 WHERE id = 'alpha'").run();
  assert.deepEqual((await app.req("GET", "/auto-claim")).body, { enabled: false, limit: 0 });
  assert.equal((await app.req("PUT", "/auto-claim", { enabled: true, limit: 500 })).status, 403);
  app.role = "admin";
  assert.equal((await app.req("PUT", "/auto-claim", { enabled: true, limit: "abc" })).status, 400);
  assert.deepEqual((await app.req("PUT", "/auto-claim", { enabled: true, limit: "1,500.50" })).body, { enabled: true, limit: 1500.5 });
  assert.match(app.lastAudit("company.auto_claim").summary, /关 → 开（上限 1500\.50）/);
  assert.deepEqual((await app.req("PUT", "/auto-claim", { enabled: true, limit: "" })).body, { enabled: true, limit: 0 });
  assert.match(app.lastAudit("company.auto_claim").summary, /→ 开（不限金额）/);
});

test("三样一致：先登记后来单、先来单后登记都自动；记在登记的户口，操作人是系统", async () => {
  const r1 = nextRef();
  await register(r1, 300);
  app.addDeposit("A-1", 300, { ocr: slip(r1, 300) });
  assert.deepEqual(await run(), ["A-1"]);
  const r2 = nextRef();
  app.addDeposit("A-2", 55.5, { ocr: slip(r2, 55.5) });
  assert.deepEqual(await run(), [], "库里还没有，不自动");
  await register(r2, 55.5);
  assert.deepEqual(await run(), ["A-2"]);
  assert.equal(updates().length, 2);
  const [row] = app.byRef(r1);
  assert.deepEqual([row.status, row.tx_id, row.bank_account_id], ["deposit", "A-1", bankA]);
  assert.equal(app.byRef(r1).length, 1);
  assert.equal(app.pending("A-1").state, "approved");
  const audit = app.lastAudit("pending.approved");
  assert.equal(audit.source, "system");
  assert.equal(audit.actor_type, "system");
  assert.equal(audit.metadata.automatic, true);
});

test("原户口已封禁：照样自动，记在原户口", async () => {
  const old = app.addBank("BSP700", "7007007007");
  const ref = nextRef();
  await register(ref, 40, old);
  app.setLifecycle(old, "banned");
  app.addDeposit("A-BAN", 40, { ocr: slip(ref, 40, "7007007007") });
  assert.deepEqual(await run(), ["A-BAN"]);
  assert.equal(app.byRef(ref)[0].bank_account_id, old);
});

test("缺一样都不自动：盘方零请求、单留在接单区", async () => {
  const cases = [
    ["单据金额读错", 100, (r) => slip(r, 90)],
    ["单据金额没读到", 100, (r) => ({ ...slip(r, 100), amount: "" })],
    ["收款账号对不上", 100, (r) => slip(r, 100, "9999999999")],
    ["收款账号没读到", 100, (r) => slip(r, 100, "")],
    ["登记金额不同", 80, (r) => slip(r, 100)],
  ];
  for (const [i, [why, registered, ocr]] of cases.entries()) {
    const ref = nextRef();
    await register(ref, registered);
    app.addDeposit(`N-${i}`, 100, { ocr: ocr(ref) });
    assert.deepEqual(await run(), [], why);
    assert.equal(app.pending(`N-${i}`).state, "pending", why);
  }
  assert.equal(app.calls.length, 0);
});

test("员工手填的 REF、客户换了图还没重新识别、盘方已驳回：不自动", async () => {
  const manual = nextRef();
  await register(manual, 20);
  app.addDeposit("M-1", 20, { ocr: slip(manual, 20) });
  app.db().prepare("UPDATE bank_tx_pending SET slip_ref_source = 'manual' WHERE tx_id = 'M-1'").run();
  const swapped = nextRef();
  await register(swapped, 20);
  app.addDeposit("M-2", 20, { ocr: slip(swapped, 20) });
  app.db().prepare("UPDATE bank_tx_pending SET attachment_url = attachment_url || '?new' WHERE tx_id = 'M-2'").run();
  const closed = nextRef();
  await register(closed, 20);
  app.addDeposit("M-3", 20, { ocr: slip(closed, 20), platform: "REJECTED" });
  assert.deepEqual(await run(), []);
  assert.equal(app.calls.length, 0);
});

test("超上限不自动，刚好等于上限可以；开关关掉不自动；上限 0 = 不限", async () => {
  setAuto(true, 100);
  const over = nextRef();
  await register(over, 100.01);
  app.addDeposit("L-1", 100.01, { ocr: slip(over, 100.01) });
  const equal = nextRef();
  await register(equal, 100);
  app.addDeposit("L-2", 100, { ocr: slip(equal, 100) });
  assert.deepEqual(await run(), ["L-2"]);
  setAuto(false, 5000);
  assert.deepEqual(await run(), []);
  setAuto(true, 0);
  assert.deepEqual(await run(), ["L-1"]);
});

test("钱包单永远不自动：对得上金额和账号也留给人；登记标了钱包、REF 碰巧相同也一样", async () => {
  setAuto(true, 0);
  const long = "63D0486B695041088CB2014EBF6BD42B";
  await app.register(bankA, [{ slip_ref: "294EWTA26344Byqd", amount: "50", wallet: true }]);
  app.addDeposit("WAL-1", 50, { ocr: slip(long, 50) });
  assert.deepEqual(await run(), []);
  await app.register(bankA, [{ slip_ref: long, amount: "50", wallet: true }]);
  assert.deepEqual(await run(), []);
  assert.equal(app.calls.length, 0);
  assert.equal(app.pending("WAL-1").state, "pending");
});

test("两张待审单同一个 REF：都不自动", async () => {
  const ref = nextRef();
  await register(ref, 70);
  app.addDeposit("T-1", 70, { ocr: slip(ref, 70) });
  app.addDeposit("T-2", 70, { ocr: slip(ref, 70) });
  assert.deepEqual(await run(), []);
  // 另一张员工改过 REF，但单据上识别的还是这个 REF：同一张单据，照样不自动。
  app.db().prepare("UPDATE bank_tx_pending SET slip_ref = 'OTHER1', slip_ref_source = 'manual' WHERE tx_id = 'T-2'").run();
  assert.deepEqual(await run(), []);
  assert.equal(app.calls.length, 0);
});

test("员工删过入账的单不再自动", async () => {
  const ref = nextRef();
  await register(ref, 65);
  app.addDeposit("U-1", 65, { ocr: slip(ref, 65) });
  assert.deepEqual(await run(), ["U-1"]);
  assert.equal((await app.req("DELETE", `/ledger/${app.byRef(ref)[0].id}`, { reason: "认错" })).status, 200);
  assert.equal(app.pending("U-1").state, "pending");
  assert.deepEqual(await run(), []);
  assert.equal(app.byRef(ref)[0].status, "unclaim");
});

test("盘方失败：不入账，隔 60 秒重试，3 次后停手并留下原因；人工照样能审", async () => {
  const ref = nextRef();
  await register(ref, 45);
  app.addDeposit("F-1", 45, { ocr: slip(ref, 45) });
  app.handler = (call) =>
    call.module === "/transactions/update"
      ? new Response(JSON.stringify({ status: "ERROR", data: { message: "System busy" } }), { status: 200 })
      : app.ok({ transactions: [{ id: call.transactionId, status: "PENDING" }], totalPage: 1 });
  let t = 1_000_000;
  const now = () => t;
  await run({ now });
  await run({ now });
  assert.equal(updates().length, 1, "没到 60 秒不重试");
  assert.equal(app.pending("F-1").auto_claim_error, "");
  t += RETRY_MS;
  await run({ now });
  t += RETRY_MS;
  await run({ now });
  assert.equal(updates().length, 3);
  assert.match(app.pending("F-1").auto_claim_error, /System busy/);
  t += RETRY_MS * 10;
  await run({ now });
  assert.equal(updates().length, 3, "停手");
  assert.equal(app.byRef(ref)[0].status, "unclaim");
  const row = (await app.req("GET", "/pending-tx")).body.rows.find((x) => x.tx_id === "F-1");
  assert.match(row.auto_claim_error, /System busy/, "接单区要能显示");
  app.handler = () => app.ok({});
  assert.equal((await app.req("POST", "/pending-tx/F-1/approve", { mode: "bank", bank_account_id: bankA })).status, 200);
});

test("员工和系统同时审同一张：盘方只上一次分，账上一行", async () => {
  const ref = nextRef();
  await register(ref, 95);
  app.addDeposit("R-1", 95, { ocr: slip(ref, 95) });
  app.handler = async () => {
    await new Promise((r) => setTimeout(r, 40));
    return app.ok({});
  };
  const [auto, manual] = await Promise.all([run(), app.req("POST", "/pending-tx/R-1/approve", { mode: "bank", bank_account_id: bankA })]);
  assert.equal(updates().length, 1);
  assert.equal(auto.length + (manual.status === 200 ? 1 : 0), 1, "只有一边成功");
  assert.equal(app.byRef(ref).length, 1);
  assert.equal(app.pending("R-1").auto_claim_error, "");
});

test("直连关着：盘方还待审的不自动；已完成的只记本地", async () => {
  app.db().prepare("UPDATE companies SET platform_writeback = 0 WHERE id = 'alpha'").run();
  try {
    const open = nextRef();
    await register(open, 25);
    app.addDeposit("W-1", 25, { ocr: slip(open, 25) });
    const done = nextRef();
    await register(done, 25);
    app.addDeposit("W-2", 25, { ocr: slip(done, 25), platform: "COMPLETED" });
    assert.deepEqual(await run(), ["W-2"]);
    assert.equal(app.calls.length, 0);
  } finally {
    app.db().prepare("UPDATE companies SET platform_writeback = 1 WHERE id = 'alpha'").run();
  }
});
