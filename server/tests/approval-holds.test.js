// 审批占位（lib/approvalHolds.js，2026-12-09 极限压测 scripts/stress/run.js 发现）。守着的规矩：
// - 同一个单据 REF 的两张充值单同时审批（回写盘方开着）：只有一张能去盘方标完成，另一张在回写**之前**
//   409 SLIP_REF_DUPLICATE——以前两张都在盘方上分、本地第二张才撞 REF，会员被加了两次钱；
// - 同一个户口两张提现同时审批，各自够付、加起来不够：只有一张去盘方，另一张回写之前 409 INSUFFICIENT_BALANCE
//   ——以前两张都在盘方完成（客户已收钱），第二张本地被余额闸拦下，出账漏记；
// - 盘方失败后占位释放，REF / 余额照样能给下一次审批用；
// - 写账事务里的余额复查（docs/adr/0001）照旧在。
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const projectRoot = path.join(__dirname, "..", "..");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "approval-holds-"));
process.env.TRADER_DB = path.join(tmpDir, "trader.db");
process.env.TRADER_CONFIG = path.join(projectRoot, "config.example.json");
process.env.TRADER_STATE_DIR = tmpDir;

const express = require("express");
const { getDb } = require("../db/init");
const banksRouter = require("../routes/banks");
const { resetPlatformPendingState } = require("../lib/platformPending");
const { placeHold, heldCentsForBank, refHeldBy, clearHolds } = require("../lib/approvalHolds");

const API_URL = "https://platform.example.test/api/v1/index.php";
let server;
let base;
let bankId = 0;

const realFetch = globalThis.fetch;
let platformCalls = [];
let platformHandler = null;
globalThis.fetch = async (url, opts) => {
  if (String(url).startsWith(API_URL)) {
    const call = Object.fromEntries([...opts.body.entries()].filter(([k]) => k !== "slip[]"));
    platformCalls.push(call);
    if (!platformHandler) throw new Error("unexpected platform call: " + call.module);
    return platformHandler(call);
  }
  return realFetch(url, opts);
};
const ok = (data = {}) => new Response(JSON.stringify({ status: "SUCCESS", data }), { status: 200 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 2)]);

const db = () => getDb();
function addPending(txId, { type = "DEPOSIT", amount = 100 } = {}) {
  db().prepare(
    `INSERT INTO bank_tx_pending (company_id, tx_id, tx_type, amount, username, name, tx_time, state, platform_status, attachment_url)
     VALUES ('alpha', ?, ?, ?, 'cust', 'Customer', '2026-12-09 10:00:00', 'pending', 'PENDING', ?)`
  ).run(txId, type, amount, type === "DEPOSIT" ? `https://cdn.example.test/${txId}.png` : "");
}
const pendingRow = (txId) => db().prepare("SELECT * FROM bank_tx_pending WHERE company_id = 'alpha' AND tx_id = ?").get(txId);
const ledgerCount = (txId) => db().prepare("SELECT COUNT(*) AS n FROM bank_ledger WHERE company_id = 'alpha' AND tx_id = ?").get(txId).n;
const parse = async (res) => ({ status: res.status, body: await res.json() });
function approveJson(txId, body) {
  return realFetch(`${base}/api/banks/pending-tx/${txId}/approve`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }).then(parse);
}
function approveWithdraw(txId) {
  const form = new FormData();
  form.append("payload", JSON.stringify({ mode: "bank", bank_account_id: bankId }));
  form.append("slip[]", new Blob([PNG], { type: "image/png" }), "slip.png");
  return realFetch(`${base}/api/banks/pending-tx/${txId}/approve`, { method: "POST", body: form }).then(parse);
}
// 盘方卡住，直到 release()：让两个审批的「等盘方」重叠。
function gatedPlatform(respond = () => ok({})) {
  let release;
  const gate = new Promise((r) => (release = r));
  platformHandler = async (call) => {
    await gate;
    return respond(call);
  };
  return release;
}
async function waitFor(pred, ms = 2000) {
  const until = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > until) throw new Error("timed out");
    await sleep(5);
  }
}

test.before(async () => {
  const d = db();
  d.prepare(
    `INSERT OR REPLACE INTO companies (id, name, api_url, access_id, access_token, merchant_id, enabled, sort_order, platform_writeback)
     VALUES ('alpha', 'Alpha', ?, '42', ?, '7', 1, 1, 1)`
  ).run(API_URL, "a".repeat(64));
  bankId = Number(
    d.prepare("INSERT INTO bank_accounts (company_id, bank_branch, account_name, lifecycle_status, balance) VALUES ('alpha', 'BSP968', 'HOLDER', 'active', 0)").run()
      .lastInsertRowid
  );
  d.prepare(
    `INSERT INTO bank_ledger (company_id, bank_account_id, entry_time, status, amount_in) VALUES ('alpha', ?, '2026-12-09 09:00:00', 'cash in', 500)`
  ).run(bankId);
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

test.beforeEach(() => {
  platformCalls = [];
  platformHandler = null;
  resetPlatformPendingState();
  clearHolds();
});

test.after(() => {
  globalThis.fetch = realFetch;
  server?.closeAllConnections?.();
  server?.close();
  getDb().close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("占位：同一张单不能占两次；释放可重复调用；别人的占位才算", () => {
  const release = placeHold("alpha", "T1", { ref: "1234567890123456", banks: [[7, 1000]] });
  assert.throws(() => placeHold("alpha", "T1", {}), (e) => e.status === 409);
  assert.equal(heldCentsForBank("alpha", 7), 1000);
  assert.equal(heldCentsForBank("alpha", 7, "T1"), 0, "自己的不算");
  assert.equal(heldCentsForBank("beta", 7), 0, "别家公司的不算");
  assert.equal(refHeldBy("alpha", "1234567890123456"), "T1");
  assert.equal(refHeldBy("alpha", "1234567890123456", "T1"), "");
  release();
  release();
  assert.equal(heldCentsForBank("alpha", 7), 0);
  assert.equal(refHeldBy("alpha", "1234567890123456"), "");
});

test("同 REF 两张充值同时审批：只有一张去盘方，另一张回写之前 409，盘方不会两张都上分", async () => {
  addPending("D-A", { amount: 50 });
  addPending("D-B", { amount: 50 });
  const release = gatedPlatform();
  const body = { mode: "bank", bank_account_id: bankId, slip_ref: "2685271170436563" };
  const first = approveJson("D-A", body);
  await waitFor(() => platformCalls.length === 1);
  const second = await approveJson("D-B", body);
  assert.equal(second.status, 409, JSON.stringify(second.body));
  assert.equal(second.body.code, "SLIP_REF_DUPLICATE");
  assert.match(second.body.error, /正在平台单 D-A 的审批里提交/);
  release();
  const a = await first;
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.equal(platformCalls.length, 1, "盘方只被标完成一次");
  assert.equal(pendingRow("D-B").state, "pending");
  assert.equal(pendingRow("D-B").platform_status, "PENDING", "输的那张盘方上没动");
  assert.equal(ledgerCount("D-B"), 0);

  // 赢的那张入账后，再审输的那张照旧撞流水里的 REF（原来的闸）。
  const again = await approveJson("D-B", body);
  assert.equal(again.status, 409);
  assert.equal(again.body.code, "SLIP_REF_DUPLICATE");
  assert.equal(platformCalls.length, 1);
});

test("同户口两张提现同时审批（各自够付、加起来不够）：只有一张去盘方，另一张回写之前 409 INSUFFICIENT_BALANCE", async () => {
  // 户口余额 500 + 上一条测试入账的 50 = 550。
  addPending("W-A", { type: "WITHDRAW", amount: 300 });
  addPending("W-B", { type: "WITHDRAW", amount: 300 });
  const release = gatedPlatform();
  const first = approveWithdraw("W-A");
  await waitFor(() => platformCalls.length === 1);
  const second = await approveWithdraw("W-B");
  assert.equal(second.status, 409, JSON.stringify(second.body));
  assert.equal(second.body.code, "INSUFFICIENT_BALANCE");
  assert.match(second.body.error, /正被别的提现审批占用/);
  release();
  const a = await first;
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.equal(platformCalls.length, 1);
  assert.equal(pendingRow("W-B").platform_status, "PENDING");
  assert.equal(ledgerCount("W-A"), 1);
  assert.equal(ledgerCount("W-B"), 0);
});

// 2026-12-10 用户定：直连开着时，盘方已完成（会员已上分 / 已出款）的单不许驳回 / 跳过——只记本地会留下「盘方有、账上没有」。
// 直连关着时照旧能驳回（队里的单本来全是已完成，不处理是员工的决定）。
const post = (url, body = {}) =>
  realFetch(`${base}${url}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then(parse);
const markCompleted = (txId) =>
  db().prepare("UPDATE bank_tx_pending SET platform_status = 'COMPLETED' WHERE company_id = 'alpha' AND tx_id = ?").run(txId);

test("直连开着、盘方已完成的单：驳回 / 跳过都 409，盘方一个请求都不发，单还在接单区", async () => {
  addPending("C-DEP", { amount: 30 });
  addPending("C-WD", { type: "WITHDRAW", amount: 30 });
  addPending("C-OPEN", { amount: 30 });
  markCompleted("C-DEP");
  markCompleted("C-WD");
  for (const tx of ["C-DEP", "C-WD"]) {
    const r = await post(`/api/banks/pending-tx/${tx}/reject`);
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.code, "PLATFORM_COMPLETED");
    assert.match(r.body.error, /不能驳回；请审批入账/);
    const s = await post(`/api/banks/pending-tx/${tx}/skip`, { reason: "试试跳过" });
    assert.equal(s.status, 409, JSON.stringify(s.body));
    assert.equal(pendingRow(tx).state, "pending");
  }
  assert.match((await post("/api/banks/pending-tx/C-DEP/reject")).body.error, /REDEP/, "充值提示没钱进来走 REDEP");
  assert.equal(platformCalls.length, 0);

  const list = await realFetch(`${base}/api/banks/pending-tx`).then(parse);
  const flag = (tx) => list.body.rows.find((r) => r.tx_id === tx).reject_blocked;
  assert.equal(flag("C-DEP"), true, "页面据此不画驳回按钮");
  assert.equal(flag("C-WD"), true);
  assert.equal(flag("C-OPEN"), false, "盘方还没结果的照样能驳回");

  // 盘方已完成的单照样能审批入账（不再回写盘方）。
  const ok200 = await approveJson("C-DEP", { mode: "redeposit" });
  assert.equal(ok200.status, 200, JSON.stringify(ok200.body));
  assert.equal(platformCalls.length, 0);
});

test("直连关着：盘方已完成的单照旧能驳回（只记本地）", async () => {
  db().prepare("UPDATE companies SET platform_writeback = 0 WHERE id = 'alpha'").run();
  try {
    const list = await realFetch(`${base}/api/banks/pending-tx`).then(parse);
    assert.equal(list.body.rows.find((r) => r.tx_id === "C-WD").reject_blocked, false);
    const r = await post("/api/banks/pending-tx/C-WD/reject");
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(pendingRow("C-WD").state, "rejected");
    assert.equal(platformCalls.length, 0);
  } finally {
    db().prepare("UPDATE companies SET platform_writeback = 1 WHERE id = 'alpha'").run();
  }
});

test("盘方失败后占位释放：同一个 REF 下一次照样能审批", async () => {
  addPending("D-C", { amount: 20 });
  addPending("D-D", { amount: 20 });
  // 盘方明确拒绝 + 按单号查还是待审 → 502，本地不动。
  platformHandler = (call) =>
    call.module === "/transactions/update"
      ? new Response(JSON.stringify({ status: "ERROR", data: { message: "System busy" } }), { status: 200 })
      : ok({ transactions: [{ id: call.transactionId, status: "PENDING" }], totalPage: 1 });
  const body = { mode: "bank", bank_account_id: bankId, slip_ref: "2633201000273003" };
  const failed = await approveJson("D-C", body);
  assert.equal(failed.status, 502, JSON.stringify(failed.body));
  assert.equal(refHeldBy("alpha", "2633201000273003"), "", "失败后占位已释放");
  platformHandler = () => ok({});
  const r = await approveJson("D-D", body);
  assert.equal(r.status, 200, JSON.stringify(r.body));
});
