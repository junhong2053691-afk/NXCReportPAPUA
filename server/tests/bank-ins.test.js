// 进账登记（lib/bankIns.js，CONTEXT.md「进账登记」，2026-12-25）。守着的规矩：
// - 每笔进账登记成一条 unclaim：马上进余额；同公司同一个 REF 只能登记一次；
// - 已审批入账的 REF 再贴会跳过，金额 / 户口和那边不同要标出来；一行填错不连累别的行；
// - 封禁户能登记、归档户不行；别家公司的户口、登记互相看不见；
// - 编辑 / 手录 / 调钱弹窗 / 恢复都走同一份查重；
// - 登记池里能当场改（PUT /bank-ins/:id），只改还没认领的。
const test = require("node:test");
const assert = require("node:assert/strict");
const app = require("./helpers/bankInsApp").createApp("bank-ins");
const { onPendingChanged } = require("../lib/pendingEvents");
const { placeHold, clearHolds } = require("../lib/approvalHolds");

let bankA, bankB, bankBeta;
test.before(async () => {
  await app.start();
  bankA = app.addBank("BSP968", "1001356089");
  bankB = app.addBank("BSP111", "2002222222");
  bankBeta = app.addBank("BSP222", "3003333333", "beta");
});
test.after(() => app.stop());
test.beforeEach(() => {
  app.company = "alpha";
  app.role = "operator";
  clearHolds();
});

const REF = (n) => `26852711704${String(n).padStart(5, "0")}`;

test("批量登记：每笔一条 unclaim，马上进余额，REF 规范化，审计带每条流水", async () => {
  const woken = [];
  const off = onPendingChanged((cid, reasons) => woken.push([cid, ...reasons]));
  const r = await app.register(bankA, [{ slip_ref: ` ${REF(1).slice(0, 4)} ${REF(1).slice(4)} `, amount: "300" }, { slip_ref: REF(2), amount: "1,250.50" }], {
    entry_time: "2026-12-20 09:15",
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.results.map((x) => x.status), ["registered", "registered"]);
  assert.equal(r.body.unclaimed_count, 2);
  const [row] = app.byRef(REF(1));
  assert.equal(row.status, "unclaim");
  assert.equal(row.amount_in, 300);
  assert.equal(row.entry_time, "2026-12-20 09:15:00");
  assert.equal(row.bank_account_id, bankA);
  assert.equal(row.tx_id, "");
  assert.equal(app.balance(bankA), 1550.5);
  const audit = app.lastAudit("bank_in.registered");
  assert.equal(audit.actor_username, "ops");
  assert.equal(audit.metadata.count, 2);
  await new Promise((res) => setImmediate(res));
  off();
  assert.deepEqual(woken, [["alpha", "bank_in"]], "接单区要重画、自动配对要醒");
});

test("同一个 REF 只能登记一次：跳过不报错，金额或户口不同标 mismatch；同一批里重复也算", async () => {
  const before = app.balance(bankA);
  const r = await app.register(bankA, [
    { slip_ref: REF(1), amount: "300" },
    { slip_ref: REF(1), amount: "310" },
    { slip_ref: REF(3), amount: "50" },
    { slip_ref: REF(3), amount: "50" },
  ]);
  assert.deepEqual(r.body.results.map((x) => [x.status, x.mismatch]), [["duplicate", false], ["duplicate", true], ["registered", false], ["duplicate", false]]);
  const other = await app.register(bankB, [{ slip_ref: REF(1), amount: "300" }]);
  assert.equal(other.body.results[0].mismatch, true, "户口不同也要标出来");
  assert.match(other.body.results[0].message, /BSP968/);
  assert.equal(app.balance(bankA), before + 50);
  assert.equal(app.byRef(REF(1)).length, 1);
});

test("一行填错只跳过那一行", async () => {
  const r = await app.register(bankA, [
    { slip_ref: "12", amount: "10" },
    { slip_ref: REF(4), amount: "0" },
    { slip_ref: REF(4), amount: "10.555" },
    { slip_ref: REF(4), amount: "-5" },
    { slip_ref: REF(5), amount: "20" },
  ]);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.results.map((x) => x.status), ["invalid", "invalid", "invalid", "invalid", "registered"]);
  assert.ok(r.body.results.slice(0, 4).every((x) => x.message));
});

test("已审批入账的 REF 再贴：already_in，不多记一条", async () => {
  app.db().prepare(
    `INSERT INTO bank_ledger (company_id, bank_account_id, entry_time, tx_id, status, amount_in, bank_acc, slip_ref, auto_generated)
     VALUES ('alpha', ?, '2026-12-21 10:00:00', 'P-1', 'deposit', 80, 'BSP968 (HOLDER)', ?, 1)`
  ).run(bankA, REF(6));
  const r = await app.register(bankA, [{ slip_ref: REF(6), amount: "80" }]);
  assert.equal(r.body.results[0].status, "already_in");
  assert.equal(r.body.results[0].mismatch, false);
  assert.match(r.body.results[0].message, /P-1/);
  const wrong = await app.register(bankA, [{ slip_ref: REF(6), amount: "90" }]);
  assert.equal(wrong.body.results[0].mismatch, true);
  assert.equal(app.byRef(REF(6)).length, 1);
});

test("户口：封禁的能登记，归档的 / 别家的 / 没选的 400；未来时间 400", async () => {
  const banned = app.addBank("BSP333", "4004444444");
  app.setLifecycle(banned, "banned");
  assert.equal((await app.register(banned, [{ slip_ref: REF(7), amount: "5" }])).body.results[0].status, "registered");
  app.setLifecycle(banned, "archived");
  assert.equal((await app.register(banned, [{ slip_ref: REF(8), amount: "5" }])).status, 400);
  assert.equal((await app.register(bankBeta, [{ slip_ref: REF(8), amount: "5" }])).status, 400, "别家公司的户口");
  assert.equal((await app.register(0, [{ slip_ref: REF(8), amount: "5" }])).status, 400);
  assert.equal((await app.register(bankA, [])).status, 400);
  assert.equal((await app.register(bankA, [{ slip_ref: REF(8), amount: "5" }], { entry_time: "2099-01-01 00:00" })).status, 400);
  assert.equal(app.byRef(REF(8)).length, 0);
});

test("公司隔离：同一个 REF 两家可以各登记一次，名单互相看不见", async () => {
  app.company = "beta";
  const r = await app.register(bankBeta, [{ slip_ref: REF(1), amount: "300" }]);
  assert.equal(r.body.results[0].status, "registered");
  const list = await app.req("GET", "/bank-ins/unclaimed");
  assert.deepEqual(list.body.rows.map((x) => x.slip_ref), [REF(1)]);
  assert.equal(list.body.count, 1);
});

test("未认领名单：旧的在前、带已等天数与合计；走部分索引", async () => {
  const list = await app.req("GET", "/bank-ins/unclaimed");
  assert.equal(list.status, 200);
  const times = list.body.rows.map((x) => x.entry_time);
  assert.deepEqual(times, [...times].sort());
  assert.ok(list.body.rows.every((x) => Number.isInteger(x.waiting_days) && x.waiting_days >= 0));
  assert.equal(list.body.count, list.body.rows.length);
  assert.equal(list.body.total, list.body.rows.reduce((s, x) => s + x.amount_in, 0));
  assert.equal((await app.req("GET", "/pending-tx")).body.unclaimed_sig, list.body.sig, "接单区带着名单的指纹：对不上就重拉名单");
  assert.ok(list.body.sig);
  const { listUnclaimed } = require("../lib/bankIns");
  const day = app.byRef(REF(1)).find((x) => x.company_id === "alpha").entry_time.slice(0, 10);
  assert.equal(listUnclaimed(app.db(), "alpha", day).rows[0].waiting_days, 0);
  assert.equal(listUnclaimed(app.db(), "alpha", "2026-12-23").rows[0].waiting_days, 3);
  const plan = app.db().prepare(
    "EXPLAIN QUERY PLAN SELECT COUNT(*) FROM bank_ledger WHERE " + require("../lib/bankIns").UNCLAIMED_SQL
  ).all("alpha").map((x) => x.detail).join(" ");
  assert.match(plan, /idx_ledger_unclaim/);
});

test("指纹 SQL 查同 REF 流水走 idx_ledger_slip_ref；登记后指纹变", async () => {
  const { pendingTxSignature } = require("../lib/bankApply");
  app.addDeposit("SIG-1", 60, { slipRef: REF(20) });
  const before = pendingTxSignature(app.db(), "alpha");
  assert.ok(before);
  await app.register(bankA, [{ slip_ref: REF(20), amount: "60" }]);
  assert.notEqual(pendingTxSignature(app.db(), "alpha"), before);
  const plan = app.db().prepare(
    `EXPLAIN QUERY PLAN SELECT (SELECT group_concat(l.id) FROM bank_ledger l WHERE l.company_id = p.company_id AND l.slip_ref = p.slip_ref)
     FROM bank_tx_pending p WHERE company_id = 'alpha' AND state = 'pending'`
  ).all().map((x) => x.detail).join(" ");
  assert.match(plan, /idx_ledger_slip_ref/);
  const claimPlan = app.db().prepare(
    `EXPLAIN QUERY PLAN SELECT * FROM bank_ledger
     WHERE company_id = ? AND slip_ref = ? AND LOWER(TRIM(status)) = 'unclaim' AND +bank_account_id > 0 AND amount_in > 0 AND +tx_id = ''`
  ).all("alpha", "X").map((x) => x.detail).join(" ");
  assert.match(claimPlan, /idx_ledger_slip_ref/);
});

// 编译一条 SQL 比执行贵 5～10 倍：逐行重新 prepare 时，积压 300 张的列表从 55ms 涨到 150ms、
// 自动配对每来一张单又扫一遍（2026-12-25 压测，突发时拉单延迟 1.7 秒 → 11 秒）。
test("接单区列表和自动配对扫描：编译 SQL 的次数不随待审单数增长", async () => {
  const { listPendingTx } = require("../lib/bankApply");
  const { runAutoClaim } = require("../services/autoClaim");
  const db = app.db();
  db.prepare("UPDATE companies SET auto_claim = 1, auto_claim_limit = 1 WHERE id = 'alpha'").run(); // 上限 1：都不够格，只扫不审
  const rows = Array.from({ length: 40 }, (_, i) => ({ slip_ref: REF(500 + i), amount: "20" }));
  await app.register(bankA, rows);
  rows.forEach((r, i) => app.addDeposit(`MANY-${i}`, 20, { ocr: { ref: r.slip_ref, amount: "20.00", account: "1" } }));
  await runAutoClaim(db, "alpha");
  listPendingTx(db, "alpha");
  let prepared = 0;
  const real = db.prepare;
  db.prepare = function (...args) {
    prepared++;
    return real.apply(this, args);
  };
  try {
    assert.equal(listPendingTx(db, "alpha").filter((r) => r.slip_claim).length >= 40, true);
    assert.ok(prepared <= 5, `列表编译了 ${prepared} 次`);
    prepared = 0;
    assert.deepEqual(await runAutoClaim(db, "alpha"), []);
    assert.ok(prepared <= 5, `自动配对编译了 ${prepared} 次`);
  } finally {
    delete db.prepare;
    db.prepare("UPDATE companies SET auto_claim = 0, auto_claim_limit = 0 WHERE id = 'alpha'").run();
    db.prepare("UPDATE bank_tx_pending SET state = 'skipped' WHERE tx_id LIKE 'MANY-%'").run();
  }
});

test("登记池：一张待审单都没有，登记 / 改 / 删一笔，接单区指纹也会变（别人页面上的名单跟着刷新）", async () => {
  const { pendingTxSignature } = require("../lib/bankApply");
  const { unclaimedSignature } = require("../lib/bankIns");
  const db = app.db();
  db.prepare("UPDATE bank_tx_pending SET state = 'skipped' WHERE state = 'pending'").run();
  const seen = [pendingTxSignature(db, "alpha")];
  assert.match(seen[0], /^0:/, "开头仍是待审单数");
  const step = async (fn) => {
    await fn();
    const sig = pendingTxSignature(db, "alpha");
    assert.ok(!seen.includes(sig), "指纹没变");
    seen.push(sig);
  };
  let id;
  await step(async () => { id = (await app.register(bankA, [{ slip_ref: REF(900), amount: "5" }])).body.results[0].ledger_id; });
  await step(() => app.req("PUT", `/ledger/${id}`, { amount_in: 6 }));
  await step(() => app.req("PUT", `/ledger/${id}`, { bank_account_id: bankB }));
  await app.req("DELETE", `/ledger/${id}`, { reason: "测试" });
  assert.ok(!seen.slice(1).includes(pendingTxSignature(db, "alpha")));
  assert.notEqual(unclaimedSignature(db, "alpha"), "");
});

test("钱包进账：REF 不限格式，普通进账照旧要 4～40 位字母数字；改登记的 REF 也按种类校验", async () => {
  const r = await app.register(bankA, [
    { slip_ref: "294EWTA26344Byqd", amount: "50", wallet: true },
    { slip_ref: "a#1", amount: "51", wallet: true },
    { slip_ref: "a#1", amount: "51" },
    { slip_ref: "x".repeat(61), amount: "51", wallet: true },
    { slip_ref: " ", amount: "51", wallet: true },
  ]);
  assert.deepEqual(r.body.results.map((x) => x.status), ["registered", "registered", "invalid", "invalid", "invalid"]);
  const [row] = app.byRef("294EWTA26344BYQD");
  assert.equal(row.bank_in_kind, "wallet");
  const listed = (await app.req("GET", "/bank-ins/unclaimed")).body.rows.find((x) => x.id === row.id);
  assert.equal(listed.bank_in_kind, "wallet");
  assert.equal((await app.req("PUT", `/ledger/${row.id}`, { slip_ref: "b#2" })).status, 200);
  const plain = app.byRef(REF(1)).find((x) => x.company_id === "alpha");
  assert.equal((await app.req("PUT", `/ledger/${plain.id}`, { slip_ref: "b#3" })).status, 400);
  // 删掉再恢复，仍是钱包进账。
  assert.equal((await app.req("DELETE", `/ledger/${row.id}`, { reason: "打错" })).status, 200);
  const deleted = (await app.req("GET", "/ledger/deleted")).body.rows.find((x) => x.original_id === row.id);
  assert.equal((await app.req("POST", `/ledger/deleted/${deleted.id}/restore`, { reason: "还是要" })).status, 200);
  assert.equal(app.byRef("B#2")[0].bank_in_kind, "wallet");
});

test("登记后马上告诉员工哪张单在等", async () => {
  app.addDeposit("WAIT-1", 70, { slipRef: REF(21) });
  const r = await app.register(bankA, [{ slip_ref: REF(21), amount: "70" }]);
  assert.equal(r.body.results[0].pending_tx, "WAIT-1");
});

test("别的入口同一份查重：调钱弹窗记 unclaim、手录、编辑换 REF、恢复都拦重复", async () => {
  const transfer = await app.req("POST", "/ledger/transfer", { direction: "in", status: "unclaim", amount: 9, bank_account_id: bankA, slip_ref: REF(1) });
  assert.equal(transfer.status, 409, JSON.stringify(transfer.body));
  assert.equal(transfer.body.code, "SLIP_REF_DUPLICATE");
  const okTransfer = await app.req("POST", "/ledger/transfer", { direction: "in", status: "unclaim", amount: 9, bank_account_id: bankA, slip_ref: REF(30) });
  assert.equal(okTransfer.status, 200, "调钱弹窗照样能记 unclaim");
  assert.equal((await app.req("POST", "/ledger", { status: "unclaim", amount_in: 9, bank_account_id: bankA, slip_ref: REF(1) })).status, 409);
  const id = okTransfer.body.ledger.id;
  assert.equal((await app.req("PUT", `/ledger/${id}`, { slip_ref: REF(1) })).status, 409);
  assert.equal((await app.req("PUT", `/ledger/${id}`, { amount_in: 11 })).status, 200, "登记打错金额可以改");

  // 删掉 → 同 REF 重新登记 → 恢复旧的就是记两次。
  assert.equal((await app.req("DELETE", `/ledger/${id}`, { reason: "打错" })).status, 200);
  await app.register(bankB, [{ slip_ref: REF(30), amount: "11" }]);
  const deleted = (await app.req("GET", "/ledger/deleted")).body.rows.find((x) => x.original_id === id);
  const restore = await app.req("POST", `/ledger/deleted/${deleted.id}/restore`, { reason: "试试" });
  assert.equal(restore.status, 409, JSON.stringify(restore.body));
  assert.equal(app.byRef(REF(30)).length, 1);
});

test("REF 正在某张单的审批里提交到平台时：登记那一行跳过并说明，不写库", async () => {
  const release = placeHold("alpha", "BUSY-1", { ref: REF(40) });
  const r = await app.register(bankA, [{ slip_ref: REF(40), amount: "5" }]);
  assert.equal(r.body.results[0].status, "invalid");
  assert.match(r.body.results[0].message, /BUSY-1/);
  assert.equal(app.byRef(REF(40)).length, 0);
  release();
  assert.equal((await app.register(bankA, [{ slip_ref: REF(40), amount: "5" }])).body.results[0].status, "registered");
});

const edit = (id, body) => app.req("PUT", `/bank-ins/${id}`, body);
const ledgerRow = (id) => app.db().prepare("SELECT * FROM bank_ledger WHERE id = ?").get(id);
const registerOne = async (bankId, row, extra) => (await app.register(bankId, [row], extra)).body.results[0].ledger_id;

test("登记池里当场改：REF / 金额 / 户口 / 时间 / 钱包都能改，两户余额跟着走，没带的栏不动，写审计", async () => {
  const id = await registerOne(bankA, { slip_ref: REF(700), amount: "100" }, { entry_time: "2026-12-20 08:00" });
  const [a, b] = [app.balance(bankA), app.balance(bankB)];
  const woken = [];
  const off = onPendingChanged((cid, reasons) => woken.push([cid, ...reasons]));
  const r = await edit(id, { slip_ref: ` ${REF(701)} `, amount: "1,000.50" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.row.slip_ref, r.body.row.amount_in, r.body.row.entry_time, r.body.row.bank_account_id], [REF(701), 1000.5, "2026-12-20 08:00:00", bankA]);
  assert.equal(app.balance(bankA), a + 900.5);
  await new Promise((res) => setImmediate(res));
  off();
  assert.deepEqual(woken, [["alpha", "bank_in"]], "接单区要重画、自动配对要醒");
  const audit = app.lastAudit("ledger.updated");
  assert.equal(audit.actor_username, "ops");
  assert.deepEqual(audit.metadata.changed_fields.sort(), ["amount_in", "slip_ref"]);

  assert.equal((await edit(id, { bank_account_id: bankB, entry_time: "2026-12-21 09:30" })).status, 200);
  assert.equal(ledgerRow(id).entry_time, "2026-12-21 09:30:00");
  assert.match(ledgerRow(id).bank_acc, /BSP111/);
  assert.equal(app.balance(bankA), a - 100);
  assert.equal(app.balance(bankB), b + 1000.5);

  assert.equal((await edit(id, { wallet: true, slip_ref: "a#77" })).status, 200);
  assert.equal(ledgerRow(id).bank_in_kind, "wallet");
  assert.equal((await edit(id, { wallet: false })).status, 400, "取消钱包后 REF 要合普通格式");
  assert.equal((await edit(id, { wallet: false, slip_ref: REF(701) })).status, 200);
  const at = ledgerRow(id);
  assert.equal((await edit(id, { amount: "1000.5" })).status, 200);
  assert.deepEqual(ledgerRow(id), at, "没真的改就不写");
});

test("登记池里改：REF 重复 / 格式错 / 金额错 / 未来时间 / 归档户 / 别家户口都拦下，一栏错整笔不动", async () => {
  await registerOne(bankA, { slip_ref: REF(710), amount: "10" });
  const id = await registerOne(bankA, { slip_ref: REF(711), amount: "10" });
  const before = ledgerRow(id);
  const archived = app.addBank("BSP444", "5005555555");
  app.setLifecycle(archived, "archived");
  for (const [body, status] of [
    [{ slip_ref: REF(710), amount: "11" }, 409],
    [{ slip_ref: "", amount: "11" }, 400],
    [{ slip_ref: "1#2" }, 400],
    [{ amount: "0" }, 400],
    [{ amount: "1.234" }, 400],
    [{ entry_time: "2099-01-01 00:00" }, 400],
    [{ entry_time: " " }, 400],
    [{ bank_account_id: archived }, 400],
    [{ bank_account_id: bankBeta }, 400],
    [{ bank_account_id: 0 }, 400],
  ]) {
    assert.equal((await edit(id, body)).status, status, JSON.stringify(body));
  }
  assert.deepEqual(ledgerRow(id), before);
  app.company = "beta";
  assert.equal((await edit(id, { amount: "11" })).status, 409, "别家公司改不到");
  app.company = "alpha";
  assert.deepEqual(ledgerRow(id), before);

  // 封禁户登记得了，也改得过去；归档之后金额不能再动，REF 还能改。
  const banned = app.addBank("BSP555", "6006666666");
  app.setLifecycle(banned, "banned");
  assert.equal((await edit(id, { bank_account_id: banned })).status, 200);
  app.setLifecycle(banned, "archived");
  assert.equal((await edit(id, { amount: "11" })).status, 409);
  assert.equal((await edit(id, { bank_account_id: bankA })).status, 409);
  assert.equal((await edit(id, { slip_ref: REF(712) })).status, 200);
});

test("登记池里改：只认还没认领的。已转成 deposit / 已删除 409，审批途中 409，绝不改到入账的流水", async () => {
  const id = await registerOne(bankA, { slip_ref: REF(720), amount: "10" });
  const release = placeHold("alpha", "BUSY-2", { ref: REF(720) });
  const busy = await edit(id, { amount: "11" });
  assert.equal(busy.status, 409);
  assert.match(busy.body.error, /BUSY-2/);
  release();
  app.db().prepare("UPDATE bank_ledger SET status = 'deposit', tx_id = 'C-720' WHERE id = ?").run(id);
  const before = ledgerRow(id);
  const gone = await edit(id, { amount: "11" });
  assert.equal(gone.status, 409);
  assert.equal(gone.body.code, "BANK_IN_GONE");
  assert.deepEqual(ledgerRow(id), before);
  assert.equal((await edit(999999, { amount: "11" })).status, 409);
});

test("登记池里改对 REF 后告诉员工哪张单在等", async () => {
  app.addDeposit("WAIT-2", 70, { slipRef: REF(730) });
  const id = await registerOne(bankA, { slip_ref: REF(731), amount: "70" });
  assert.equal((await edit(id, { slip_ref: REF(730) })).body.pending_tx, "WAIT-2");
});
