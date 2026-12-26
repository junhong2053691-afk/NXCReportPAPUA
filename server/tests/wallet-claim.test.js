// 钱包进账（Wantok Wallet，CONTEXT.md「钱包进账」，2026-12-27 用户定）。
// 同一笔钱，顾客单据上是 32 位长码、银行那边是另一个 REF，两边没有共同号码。守着的规矩：
// - 系统按「金额 + 收款账号」列出候选，由人选、由人按审批；有候选却没说是哪一笔 → 409；
// - 「都不是」要明确说；选的那笔被改 / 被认领了 → 409；盘方都不会先收到请求；
// - 认领 = 同一行转成 deposit：slip_ref 仍是银行的号，长码记进 payer_ref，同一张单据不能再用；
// - 两张钱包单抢同一笔登记：只有一张去盘方，另一张在回写之前拦下，服务重启后也一样。
const test = require("node:test");
const assert = require("node:assert/strict");
const app = require("./helpers/bankInsApp").createApp("wallet-claim");
const { resetPlatformPendingState } = require("../lib/platformPending");
const { clearHolds, restoreHolds, refHeldBy } = require("../lib/approvalHolds");
const { walletClaimsFor, unclaimedWalletRows, findSlipRefConflict } = require("../lib/slipRef");

const ACCOUNT = "0001356089";
let bankA, bankB;
let seq = 0;
const longRef = () => `63D0486B695041088CB2${String(++seq).padStart(12, "0")}`;
const bankRef = () => `294EWTA26344${String(++seq).padStart(4, "0")}`;
const slip = (ref, amount, account = ACCOUNT) => ({ ref, amount: amount.toFixed(2), account });
const registerWallet = async (ref, amount, bank = bankA) => {
  const r = await app.register(bank, [{ slip_ref: ref, amount: String(amount), wallet: true }]);
  assert.equal(r.body.results[0].status, "registered", JSON.stringify(r.body));
  return r.body.results[0];
};
const approve = (txId, body) => app.req("POST", `/pending-tx/${txId}/approve`, { mode: "bank", bank_account_id: bankA, ...body });
const listed = async (txId) => (await app.req("GET", "/pending-tx")).body.rows.find((x) => x.tx_id === txId);
const ledger = (id) => app.db().prepare("SELECT * FROM bank_ledger WHERE id = ?").get(id);

test.before(async () => {
  await app.start();
  bankA = app.addBank("BSP968", ACCOUNT);
  bankB = app.addBank("BSP111", "2002222222");
});
test.after(() => app.stop());
test.beforeEach(() => {
  app.db().prepare("UPDATE bank_tx_pending SET state = 'skipped' WHERE state = 'pending'").run();
  app.db().prepare("DELETE FROM bank_ledger WHERE status = 'unclaim'").run();
  app.calls = [];
  app.handler = () => app.ok({});
  resetPlatformPendingState();
  clearHolds();
});

test("一笔候选：列在单上；认领后同一行转成 deposit，银行 REF 不变、长码记进 payer_ref、余额不变", async () => {
  const long = longRef();
  const ref = bankRef();
  const { ledger_id: id } = await registerWallet(ref, 50);
  app.addDeposit("W-1", 50, { ocr: slip(long, 50) });
  const row = await listed("W-1");
  assert.equal(row.slip_claim, null);
  assert.deepEqual(row.wallet_claims.map((c) => [c.ledger_id, c.bank_account_id, c.ref, c.amount, c.shared_tx]), [[id, bankA, ref, 50, ""]]);
  const balance = app.balance(bankA);
  const unsaid = await approve("W-1", {});
  assert.deepEqual([unsaid.status, unsaid.body.code], [409, "CLAIM_PICK_REQUIRED"], "不说清楚就入账 = 同一笔钱记两次");
  assert.equal(app.calls.length, 0);
  const r = await approve("W-1", { claim_ledger_id: id });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const saved = ledger(id);
  assert.deepEqual([saved.status, saved.tx_id, saved.slip_ref, saved.payer_ref, saved.bank_in_kind], ["deposit", "W-1", ref, long, "wallet"]);
  assert.equal(app.balance(bankA), balance);
  assert.equal(app.db().prepare("SELECT COUNT(*) n FROM bank_ledger WHERE tx_id = 'W-1'").get().n, 1);
  assert.equal(app.lastAudit("pending.approved").source, "user");
  assert.equal((await app.register(bankA, [{ slip_ref: ref, amount: "50", wallet: true }])).body.results[0].status, "already_in");
});

test("候选只看钱包登记、同金额、同收款账号；单据没读到账号就只按金额", async () => {
  const mine = (await registerWallet(bankRef(), 60)).ledger_id;
  const other = (await registerWallet(bankRef(), 60, bankB)).ledger_id;
  await registerWallet(bankRef(), 61);
  await app.register(bankA, [{ slip_ref: "2634401071171000", amount: "60" }]); // 普通进账不算
  app.addDeposit("W-ACC", 60, { ocr: slip(longRef(), 60) });
  app.addDeposit("W-NOACC", 60, { ocr: slip(longRef(), 60, "") });
  app.addDeposit("W-BSP", 60, { ocr: slip("2634401071179999", 60) });
  assert.deepEqual((await listed("W-ACC")).wallet_claims.map((c) => c.ledger_id), [mine]);
  assert.deepEqual((await listed("W-NOACC")).wallet_claims.map((c) => c.ledger_id).sort(), [mine, other].sort());
  assert.deepEqual((await listed("W-BSP")).wallet_claims, [], "BSP 单不列钱包候选");
});

test("多笔候选：选哪笔认哪笔；两张单都对得上同一笔时互相提醒", async () => {
  const a = (await registerWallet(bankRef(), 70)).ledger_id;
  const b = (await registerWallet(bankRef(), 70)).ledger_id;
  app.addDeposit("W-M1", 70, { ocr: slip(longRef(), 70) });
  app.addDeposit("W-M2", 70, { ocr: slip(longRef(), 70) });
  const row = await listed("W-M1");
  assert.deepEqual(row.wallet_claims.map((c) => [c.ledger_id, c.shared_tx]), [[a, "W-M2"], [b, "W-M2"]]);
  assert.equal((await approve("W-M1", { claim_ledger_id: b })).status, 200);
  assert.deepEqual([ledger(a).status, ledger(b).status], ["unclaim", "deposit"]);
  assert.deepEqual((await listed("W-M2")).wallet_claims.map((c) => [c.ledger_id, c.shared_tx]), [[a, ""]]);
});

test("都不是：明确传 0 才另记一条，登记原样留着", async () => {
  const id = (await registerWallet(bankRef(), 80)).ledger_id;
  const long = longRef();
  app.addDeposit("W-NONE", 80, { ocr: slip(long, 80) });
  const before = app.balance(bankA);
  assert.equal((await approve("W-NONE", { claim_ledger_id: 0 })).status, 200);
  assert.equal(ledger(id).status, "unclaim");
  assert.equal(app.byRef(long)[0].status, "deposit");
  assert.equal(app.balance(bankA), before + 80);
});

test("选的那笔金额改了 / 已被认领 / 是别家的 / 户口不对：409，盘方零请求", async () => {
  const id = (await registerWallet(bankRef(), 90)).ledger_id;
  app.addDeposit("W-BAD", 90, { ocr: slip(longRef(), 90) });
  assert.equal((await approve("W-BAD", { claim_ledger_id: id, bank_account_id: bankB })).body.code, "CLAIM_BANK_MISMATCH");
  assert.equal((await approve("W-BAD", { claim_ledger_id: 999999 })).body.code, "CLAIM_STALE");
  assert.equal((await approve("W-BAD", { claim_ledger_id: "x" })).status, 409);
  assert.equal((await app.req("PUT", `/ledger/${id}`, { amount_in: 91 })).status, 200);
  assert.equal((await approve("W-BAD", { claim_ledger_id: id })).body.code, "CLAIM_STALE");
  app.db().prepare("UPDATE bank_ledger SET company_id = 'beta', amount_in = 90 WHERE id = ?").run(id);
  assert.equal((await approve("W-BAD", { claim_ledger_id: id })).body.code, "CLAIM_STALE");
  // 普通 BSP 单不能借这个参数去认领别的登记。
  app.addDeposit("W-PLAIN", 90, { ocr: slip("2634401071175555", 90) });
  assert.equal((await approve("W-PLAIN", { claim_ledger_id: id })).status, 409);
  assert.equal(app.calls.length, 0);
});

test("同一张钱包单据再拿来充：409，列表也标「已入账过」", async () => {
  const long = longRef();
  const id = (await registerWallet(bankRef(), 40)).ledger_id;
  app.addDeposit("W-D1", 40, { ocr: slip(long, 40) });
  assert.equal((await approve("W-D1", { claim_ledger_id: id })).status, 200);
  const second = (await registerWallet(bankRef(), 40)).ledger_id;
  app.addDeposit("W-D2", 40, { ocr: slip(long, 40) });
  const row = await listed("W-D2");
  assert.equal(row.slip_ref_used_tx, "W-D1");
  assert.deepEqual(row.wallet_claims, []);
  app.calls = [];
  const r = await approve("W-D2", { claim_ledger_id: second });
  assert.deepEqual([r.status, r.body.code], [409, "SLIP_REF_DUPLICATE"]);
  assert.equal(app.calls.length, 0);
});

test("撤回认领：变回钱包登记、长码清掉，单回接单区可以再审", async () => {
  const long = longRef();
  const id = (await registerWallet(bankRef(), 45)).ledger_id;
  app.addDeposit("W-UNDO", 45, { ocr: slip(long, 45) });
  await approve("W-UNDO", { claim_ledger_id: id });
  assert.equal((await app.req("DELETE", `/ledger/${id}`, { reason: "认错人" })).body.reverted_to_unclaim, true);
  assert.deepEqual([ledger(id).status, ledger(id).payer_ref, ledger(id).bank_in_kind], ["unclaim", "", "wallet"]);
  assert.deepEqual((await listed("W-UNDO")).wallet_claims.map((c) => c.ledger_id), [id]);
  assert.equal((await approve("W-UNDO", { claim_ledger_id: id })).status, 200);
});

test("两张钱包单同时抢同一笔登记：盘方只上一次分；途中那条登记不许改删", async () => {
  const id = (await registerWallet(bankRef(), 55)).ledger_id;
  app.addDeposit("W-R1", 55, { ocr: slip(longRef(), 55) });
  app.addDeposit("W-R2", 55, { ocr: slip(longRef(), 55) });
  let release;
  const gate = new Promise((r) => (release = r));
  app.handler = async () => {
    await gate;
    return app.ok({});
  };
  const first = approve("W-R1", { claim_ledger_id: id });
  while (!app.calls.length) await new Promise((r) => setTimeout(r, 5));
  const second = await approve("W-R2", { claim_ledger_id: id });
  assert.equal(second.status, 409);
  assert.match(second.body.error, /W-R1/);
  assert.equal((await app.req("DELETE", `/ledger/${id}`, { reason: "x" })).body.code, "SLIP_REF_BUSY");
  release();
  assert.equal((await first).status, 200);
  assert.equal(app.calls.length, 1);
  assert.equal(ledger(id).tx_id, "W-R1");
});

test("审批途中服务没了：重启后那笔登记仍然占着，别的钱包单审不了；补入账后只有一行", async () => {
  const ref = bankRef();
  const id = (await registerWallet(ref, 65)).ledger_id;
  app.addDeposit("W-K1", 65, { ocr: slip(longRef(), 65) });
  app.addDeposit("W-K2", 65, { ocr: slip(longRef(), 65) });
  // 盘方收到了、我们没等到回包：占位已经落库。
  app.handler = () => new Promise(() => {});
  approve("W-K1", { claim_ledger_id: id }).catch(() => {});
  while (!app.calls.length) await new Promise((r) => setTimeout(r, 5));
  const saved = app.pending("W-K1").approval_hold;
  assert.equal(JSON.parse(saved).claim_ref, ref);
  clearHolds();
  assert.equal(restoreHolds(app.db()), 1);
  assert.equal(refHeldBy("alpha", ref), "W-K1");
  app.calls = [];
  app.handler = () => app.ok({});
  assert.equal((await approve("W-K2", { claim_ledger_id: id })).status, 409);
  assert.equal(app.calls.length, 0);
});

test("登记钱包进账后马上告诉员工哪张单在等", async () => {
  app.addDeposit("W-WAIT", 35, { ocr: slip(longRef(), 35) });
  assert.equal((await registerWallet(bankRef(), 35)).pending_tx, "W-WAIT");
  assert.equal((await registerWallet(bankRef(), 36)).pending_tx, "");
});

test("列表给的候选和审批认的一模一样；查长码走部分索引", async () => {
  const amounts = [10, 20, 10.004];
  for (let i = 0; i < 24; i++) await registerWallet(bankRef(), [10, 20][i % 2], i % 3 ? bankA : bankB);
  for (let i = 0; i < 12; i++) {
    app.addDeposit(`W-L${i}`, amounts[i % 3], { ocr: slip(longRef(), 10, i % 4 ? ACCOUNT : "") });
  }
  const db = app.db();
  const rows = (await app.req("GET", "/pending-tx")).body.rows.filter((r) => r.tx_id.startsWith("W-L"));
  assert.equal(rows.length, 12);
  for (const row of rows) {
    const pending = app.pending(row.tx_id);
    assert.deepEqual(
      row.wallet_claims.map((c) => c.ledger_id),
      walletClaimsFor(unclaimedWalletRows(db, "alpha"), pending, pending.slip_ref).map((l) => l.id)
    );
    assert.ok(row.wallet_claims.length);
    assert.equal(findSlipRefConflict(db, "alpha", pending.slip_ref), null);
  }
  const detail = (sql, ...args) => db.prepare("EXPLAIN QUERY PLAN " + sql).all(...args).map((x) => x.detail).join(" ");
  assert.match(detail("SELECT id FROM bank_ledger WHERE company_id = ? AND payer_ref = ? AND payer_ref <> ''", "alpha", "X"), /idx_ledger_payer_ref/);
  assert.match(
    detail("SELECT l.id FROM bank_ledger l WHERE l.company_id = ? AND l.status = 'unclaim' AND l.entry_time >= '' AND +l.tx_id = '' AND l.bank_in_kind = 'wallet'", "alpha"),
    /idx_ledger_unclaim/
  );
});
