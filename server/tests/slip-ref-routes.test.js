// 单据 REF 走真实路由与真实迁移（CONTEXT.md「单据 REF」）：接单区存草稿、审批写进流水、
// 交易记录页改 REF、删除再恢复。规则本身在 slip-ref.test.js，这里守的是路由把它们接对了。
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const projectRoot = path.join(__dirname, "..", "..");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "slip-ref-routes-"));
// 必须在 require 之前设：db/init 在模块加载时就定下库路径。
process.env.TRADER_DB = path.join(tmpDir, "trader.db");
process.env.TRADER_CONFIG = path.join(projectRoot, "config.example.json");
process.env.TRADER_STATE_DIR = tmpDir;

const express = require("express");
const { getDb } = require("../db/init");
const banksRouter = require("../routes/banks");

let bankId = 0;
let server;
let base;

const db = () => getDb();
function addDeposit(txId, { slip = "https://cdn.example.com/slip.jpg" } = {}) {
  db().prepare(
    `INSERT INTO bank_tx_pending (company_id, tx_id, tx_type, amount, username, name, tx_time, state, platform_status, attachment_url)
     VALUES ('alpha', ?, 'DEPOSIT', 300, 'cust', 'Customer', '2026-11-23 10:00:00', 'pending', 'COMPLETED', ?)`
  ).run(txId, slip);
}
const call = (method, url, body) =>
  fetch(`${base}/api/banks${url}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, body: await r.json() }));
const approve = (txId, body = {}) =>
  call("POST", `/pending-tx/${txId}/approve`, { mode: "bank", bank_account_id: bankId, entry_time: "2026-11-23 10:00:00", ...body });
const ledgerOf = (txId) => db().prepare("SELECT * FROM bank_ledger WHERE company_id = 'alpha' AND tx_id = ?").get(txId);

test.before(async () => {
  db().prepare(
    "INSERT OR REPLACE INTO companies (id, name, api_url, access_id, access_token, enabled, sort_order) VALUES ('alpha', 'Alpha', '', '', '', 1, 1)"
  ).run();
  bankId = Number(db().prepare(
    "INSERT INTO bank_accounts (company_id, bank_branch, account_name, lifecycle_status) VALUES ('alpha', 'BSP968', 'HOLDER', 'active')"
  ).run().lastInsertRowid);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.session = { user: { id: 1, username: "ops", name: "Ops", role: "operator" }, companyId: "alpha" };
    req.companyId = "alpha";
    next();
  });
  app.use("/api/banks", banksRouter);
  server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => {
  server?.close();
  getDb().close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("迁移建好了三张表的 slip_ref 列", () => {
  const cols = (t) => db().prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
  assert.ok(cols("bank_ledger").includes("slip_ref"));
  assert.ok(cols("bank_ledger_deleted").includes("slip_ref"));
  assert.ok(cols("bank_tx_pending").includes("slip_ref"));
  assert.ok(cols("bank_tx_pending").includes("slip_ref_source"));
});

test("接单区存 REF → 列表带上；审批不带 REF 时用存下的那个", async () => {
  addDeposit("R-1");
  let r = await call("PUT", "/pending-tx/R-1/slip-ref", { slip_ref: "2632 7020 6192 7004" });
  assert.equal(r.status, 200);
  assert.equal(r.body.row.slip_ref, "2632702061927004");
  r = await call("GET", "/pending-tx");
  assert.equal(r.body.rows.find((x) => x.tx_id === "R-1").slip_ref, "2632702061927004");
  r = await approve("R-1");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(ledgerOf("R-1").slip_ref, "2632702061927004");
});

test("没单据的充值单审批进银行 → 409 SLIP_REQUIRED", async () => {
  addDeposit("R-2", { slip: "" });
  const r = await approve("R-2", { slip_ref: "1111222233334444" });
  assert.equal(r.status, 409);
  assert.equal(r.body.code, "SLIP_REQUIRED");
  assert.equal(ledgerOf("R-2"), undefined);
});

test("重复 REF 审批 → 409；交易记录页改成别人的 REF 也 409；改成新的写审计", async () => {
  addDeposit("R-3");
  let r = await approve("R-3", { slip_ref: "2632702061927004" });
  assert.equal(r.status, 409);
  assert.equal(r.body.code, "SLIP_REF_DUPLICATE");
  r = await approve("R-3", { slip_ref: "5555666677778888" });
  assert.equal(r.status, 200);
  const row = ledgerOf("R-3");
  r = await call("PUT", `/ledger/${row.id}`, { slip_ref: "2632702061927004" });
  assert.equal(r.status, 409);
  r = await call("PUT", `/ledger/${row.id}`, { slip_ref: "" });
  assert.equal(r.status, 400, "有 REF 的 deposit 不能清空");
  r = await call("PUT", `/ledger/${row.id}`, { slip_ref: "9999-0000-1111-2222", remark: "fix" });
  assert.equal(r.status, 200);
  assert.equal(ledgerOf("R-3").slip_ref, "9999000011112222");
  const audit = db().prepare(
    "SELECT * FROM audit_events WHERE action = 'ledger.updated' ORDER BY id DESC LIMIT 1"
  ).get();
  assert.match(audit.metadata_json || audit.metadata || "", /slip_ref/);
});

test("删除带 REF 的流水再恢复：REF 跟着回来；中间同一张单据又入账了就拒绝恢复", async () => {
  addDeposit("R-4");
  await approve("R-4", { slip_ref: "7777000077770000" });
  const row = ledgerOf("R-4");
  let r = await call("DELETE", `/ledger/${row.id}`, { reason: "误审" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const archived = db().prepare("SELECT * FROM bank_ledger_deleted WHERE original_id = ?").get(row.id);
  assert.equal(archived.slip_ref, "7777000077770000");

  r = await call("POST", `/ledger/deleted/${archived.id}/restore`, { reason: "恢复" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(ledgerOf("R-4").slip_ref, "7777000077770000");

  // 再删一次，这次同一张单据被另一张单入账了
  r = await call("DELETE", `/ledger/${ledgerOf("R-4").id}`, { reason: "误审" });
  assert.equal(r.status, 200);
  addDeposit("R-5");
  r = await approve("R-5", { slip_ref: "7777000077770000" });
  assert.equal(r.status, 200, "删掉的流水不算重复");
  const again = db().prepare("SELECT * FROM bank_ledger_deleted WHERE original_id = ? ORDER BY id DESC").get(row.id);
  r = await call("POST", `/ledger/deleted/${again.id}/restore`, { reason: "恢复" });
  assert.equal(r.status, 409);
  assert.equal(r.body.code, "SLIP_REF_DUPLICATE");
});

test("提现单：接单区存 REF 草稿、审批时带上写进流水；不填也能审批", async () => {
  const addWithdraw = (txId) => db().prepare(
    `INSERT INTO bank_tx_pending (company_id, tx_id, tx_type, amount, username, name, tx_time, state, platform_status)
     VALUES ('alpha', ?, 'WITHDRAW', 50, 'cust', 'Customer', '2026-11-23 10:00:00', 'pending', 'COMPLETED')`
  ).run(txId);
  // 先给户口一点余额，免得提现把它扣成负数触发别的校验。
  db().prepare(
    "INSERT INTO bank_ledger (bank_account_id, company_id, entry_time, status, amount_in) VALUES (?, 'alpha', '2026-11-23 09:00:00', 'cash in', 500)"
  ).run(bankId);
  addWithdraw("W-1");
  let r = await call("PUT", "/pending-tx/W-1/slip-ref", { slip_ref: "bsp 0099-1234" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.row.slip_ref, "BSP00991234");
  r = await approve("W-1");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(ledgerOf("W-1").slip_ref, "BSP00991234");

  addWithdraw("W-2");
  r = await approve("W-2");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(ledgerOf("W-2").slip_ref, "");
});

test("调钱弹窗与手录流水接口：REF 选填写进流水", async () => {
  let r = await call("POST", "/ledger/transfer", {
    direction: "out", status: "cash out", amount: 20, bank_account_id: bankId,
    entry_time: "2026-11-23 11:00:00", slip_ref: "trf-777",
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(db().prepare("SELECT slip_ref FROM bank_ledger WHERE id = ?").get(r.body.ledger.id).slip_ref, "TRF777");

  r = await call("POST", "/ledger", {
    bank_account_id: bankId, entry_time: "2026-11-23 12:00:00", status: "cash in", amount_in: 5, slip_ref: "man-001",
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.row.slip_ref, "MAN001");

  r = await call("POST", "/ledger", {
    bank_account_id: bankId, entry_time: "2026-11-23 12:00:00", status: "cash in", amount_in: 5, slip_ref: "1#2",
  });
  assert.equal(r.status, 400);
});
