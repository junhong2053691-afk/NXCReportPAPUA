// 转账手续费的 HTTP 接线（ticket 05，CONTEXT.md「提现 / 转账手续费」）：手续费跟着转账走——
// 不能手录 / 单独改 / 单独删；改户口跟着挪；删转账一起删；恢复转账一起回来（id 变了也重新指向）；
// 手续费不能单独恢复。落账细节在 bank-fee.test.js。用真实 init 建库，所以公司默认手续费 0.5。
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const projectRoot = path.join(__dirname, "..", "..");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bank-fee-routes-"));
// 必须在 require 路由之前设：db/init 在模块加载时就定下库路径。
process.env.TRADER_DB = path.join(tmpDir, "trader.db");
process.env.TRADER_CONFIG = path.join(projectRoot, "config.example.json");
process.env.TRADER_STATE_DIR = tmpDir;

const express = require("express");
const { getDb } = require("../db/init");
const banksRouter = require("../routes/banks");

let bankA = 0;
let bankB = 0;

function seed() {
  const db = getDb();
  db.prepare("INSERT OR REPLACE INTO companies (id, name, enabled, sort_order) VALUES ('alpha', 'Alpha', 1, 1)").run();
  const add = (name) => Number(db.prepare(
    "INSERT INTO bank_accounts (company_id, bank_branch, account_name, lifecycle_status) VALUES ('alpha', ?, 'HOLDER', 'active')"
  ).run(name).lastInsertRowid);
  bankA = add("BSP968");
  bankB = add("KINA12");
  db.prepare(
    "INSERT INTO bank_ledger (bank_account_id, company_id, entry_time, status, amount_in) VALUES (?, 'alpha', '2026-11-20 10:00:00', 'cash in', 1000)"
  ).run(bankA);
}

// 默认 operator；请求头 x-test-role: admin 时扮 admin（只给手续费设置那条用）。
function startServer() {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    const role = req.get("x-test-role") === "admin" ? "admin" : "operator";
    req.session = { user: { id: 1, username: "ops", name: "Ops", role }, companyId: "alpha" };
    req.companyId = "alpha";
    next();
  });
  app.use("/api/banks", banksRouter);
  return new Promise((resolve) => {
    const server = app.listen(0, "127.0.0.1", () => resolve(server));
  });
}

let server;
let base;

test.before(async () => {
  seed();
  server = await startServer();
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => {
  server?.close();
  getDb().close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const call = async (method, url, body, role = "") => {
  const res = await fetch(base + url, {
    method,
    headers: { "content-type": "application/json", ...(role ? { "x-test-role": role } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};
const db = () => getDb();
const row = (id) => db().prepare("SELECT * FROM bank_ledger WHERE id = ?").get(id);
const feeOf = (id) => db().prepare("SELECT * FROM bank_ledger WHERE fee_of_id = ?").get(id);
const balance = (id) => Math.round(db().prepare("SELECT balance FROM bank_accounts WHERE id = ?").get(id).balance * 100) / 100;
const deletedOf = (originalId) => db().prepare("SELECT * FROM bank_ledger_deleted WHERE original_id = ?").get(originalId);

let withdrawId = 0;

test("审批本户提现：带手续费；GET /transfer-fee 回 0.5", async () => {
  db().prepare(
    `INSERT INTO bank_tx_pending (company_id, tx_id, tx_type, amount, username, name, tx_time, state)
     VALUES ('alpha', 'W-FEE-1', 'WITHDRAW', 100, 'cust', 'Customer', '2026-11-27 10:00:00', 'pending')`
  ).run();
  const res = await call("POST", "/api/banks/pending-tx/W-FEE-1/approve", { mode: "bank", bank_account_id: bankA });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  withdrawId = res.body.ledger.id;
  assert.equal(feeOf(withdrawId).amount_out, 0.5);
  assert.equal(balance(bankA), 899.5);
  assert.deepEqual((await call("GET", "/api/banks/transfer-fee")).body, { transfer_fee: 0.5 });
});

test("不能手录 bank fee，也不能把别的流水改成 bank fee", async () => {
  const post = await call("POST", "/api/banks/ledger", {
    bank_account_id: bankA, status: "bank fee", amount_out: 1, entry_time: "2026-11-27 11:00:00",
  });
  assert.equal(post.status, 400);
  const put = await call("PUT", `/api/banks/ledger/${withdrawId}`, { status: "bank fee" });
  assert.equal(put.status, 400);
});

test("手续费行不能单独改、单独删", async () => {
  const fee = feeOf(withdrawId);
  assert.equal((await call("PUT", `/api/banks/ledger/${fee.id}`, { remark: "x" })).status, 400);
  assert.equal((await call("DELETE", `/api/banks/ledger/${fee.id}`, { reason: "test" })).status, 400);
  assert.ok(row(fee.id), "还在");
});

test("改户口：手续费跟着挪到新户口；改金额手续费不变；不能解绑", async () => {
  const moved = await call("PUT", `/api/banks/ledger/${withdrawId}`, { bank_account_id: bankB, bank_acc: "KINA12" });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  const fee = feeOf(withdrawId);
  assert.equal(fee.bank_account_id, bankB);
  assert.equal(fee.bank_acc, "KINA12");
  assert.equal(balance(bankA), 1000);
  assert.equal(balance(bankB), -100.5);

  await call("PUT", `/api/banks/ledger/${withdrawId}`, { amount_out: 120 });
  assert.equal(feeOf(withdrawId).amount_out, 0.5);
  await call("PUT", `/api/banks/ledger/${withdrawId}`, { amount_out: 100, bank_account_id: bankA, bank_acc: "BSP968" });
  assert.equal(balance(bankA), 899.5);

  assert.equal((await call("PUT", `/api/banks/ledger/${withdrawId}`, { bank_account_id: 0 })).status, 400);
  assert.equal((await call("PUT", `/api/banks/ledger/${withdrawId}`, { status: "redeposit" })).status, 400);
});

test("删提现：手续费一起进最近删除、单子打回；单独恢复手续费拒绝；恢复提现手续费一起回来", async () => {
  const feeId = feeOf(withdrawId).id;
  const del = await call("DELETE", `/api/banks/ledger/${withdrawId}`, { reason: "误审" });
  assert.equal(del.status, 200, JSON.stringify(del.body));
  assert.equal(del.body.deletedIds.length, 2);
  assert.equal(balance(bankA), 1000);
  assert.equal(db().prepare("SELECT state FROM bank_tx_pending WHERE tx_id = 'W-FEE-1'").get().state, "pending");

  const feeArchive = deletedOf(feeId);
  assert.equal(feeArchive.fee_of_id, withdrawId);
  const lone = await call("POST", `/api/banks/ledger/deleted/${feeArchive.id}/restore`, { reason: "test" });
  assert.equal(lone.status, 400);

  const restored = await call("POST", `/api/banks/ledger/deleted/${deletedOf(withdrawId).id}/restore`, { reason: "恢复" });
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  const newId = restored.body.row.id;
  assert.equal(feeOf(newId)?.amount_out, 0.5, "手续费跟着回来并指向恢复后的提现");
  assert.equal(balance(bankA), 899.5);
  assert.equal(deletedOf(feeId), undefined);
});

test("恢复时提现原 id 被占：换新 id，手续费照样重新指向", async () => {
  const current = db().prepare("SELECT id FROM bank_ledger WHERE tx_id = 'W-FEE-1'").get().id;
  await call("DELETE", `/api/banks/ledger/${current}`, { reason: "再删一次" });
  // 占住原 id，逼恢复换新 id
  db().prepare(
    "INSERT INTO bank_ledger (id, bank_account_id, company_id, entry_time, status, amount_in) VALUES (?, ?, 'alpha', '2026-11-27 12:00:00', 'cash in', 0)"
  ).run(current, bankB);
  const restored = await call("POST", `/api/banks/ledger/deleted/${deletedOf(current).id}/restore`, { reason: "恢复" });
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  const newId = restored.body.row.id;
  assert.notEqual(newId, current);
  assert.equal(feeOf(newId)?.bank_account_id, bankA);
  assert.equal(feeOf(current), undefined, "不能指向占位的那一行");
});

test("手续费设置：operator 403；admin 改 0.8 之后记 0.80、旧的不重算；0 = 不记；非法值 400；写审计", async () => {
  assert.equal((await call("PUT", "/api/banks/transfer-fee", { transfer_fee: "0.8" })).status, 403);
  for (const bad of ["-1", "101", "abc", "0.123", ""]) {
    assert.equal((await call("PUT", "/api/banks/transfer-fee", { transfer_fee: bad }, "admin")).status, 400, bad);
  }
  const ok = await call("PUT", "/api/banks/transfer-fee", { transfer_fee: "0.8" }, "admin");
  assert.deepEqual(ok.body, { transfer_fee: 0.8 });
  const audit = db().prepare("SELECT * FROM audit_events WHERE action = 'company.transfer_fee' ORDER BY id DESC").get();
  assert.ok(audit && /0\.50 → 0\.80/.test(audit.summary));

  const before = db().prepare("SELECT COUNT(*) AS n FROM bank_ledger WHERE status = 'bank fee' AND amount_out = 0.5").get().n;
  const cashOut = await call("POST", "/api/banks/ledger/transfer", {
    direction: "out", status: "cash out", amount: "5", bank_account_id: bankA, entry_time: "2026-11-27 14:00:00",
  });
  assert.equal(feeOf(cashOut.body.ledger.id).amount_out, 0.8);
  assert.equal(db().prepare("SELECT COUNT(*) AS n FROM bank_ledger WHERE status = 'bank fee' AND amount_out = 0.5").get().n, before);

  await call("PUT", "/api/banks/transfer-fee", { transfer_fee: "0" }, "admin");
  const free = await call("POST", "/api/banks/ledger/transfer", {
    direction: "out", status: "cash out", amount: "5", bank_account_id: bankA, entry_time: "2026-11-27 14:01:00",
  });
  assert.equal(feeOf(free.body.ledger.id), undefined);
  await call("PUT", "/api/banks/transfer-fee", { transfer_fee: "0.5" }, "admin");
});

test("两户互转：删一条三行一起删；恢复一条三行一起回来", async () => {
  const trf = await call("POST", "/api/banks/ledger/transfer", {
    direction: "out", status: "bank trf", amount: "50", bank_account_id: bankA, to_bank_account_id: bankB,
    entry_time: "2026-11-27 13:00:00",
  });
  assert.equal(trf.status, 200, JSON.stringify(trf.body));
  const { ledger, inbound } = trf.body;
  const del = await call("DELETE", `/api/banks/ledger/${inbound.id}`, { reason: "错了" });
  assert.equal(del.body.deletedIds.length, 3);
  const restored = await call("POST", `/api/banks/ledger/deleted/${deletedOf(inbound.id).id}/restore`, { reason: "恢复" });
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  const out = db().prepare("SELECT * FROM bank_ledger WHERE transfer_group_id = ? AND status = 'bank trf'").get(ledger.transfer_group_id);
  assert.equal(feeOf(out.id)?.amount_out, 0.5);
});
