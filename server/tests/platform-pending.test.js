// 平台待审单直连（lib/platformPending.js）：快线拉 PENDING 单进接单区、审批前回写盘方 /transactions/update。
// 守着的规矩：
// - 盘方确认完成之前，本地一分钱不入账（预检不过、盘方拒绝、结果不明都不写账）；
// - 结果不明时按单号查一次平台状态再决定，查到已完成就照常入账；
// - 平台已驳回 / 取消的单自动跳过、不许审批；
// - 待审单只进接单区，不进 transactions 表（那张表喂报表）；
// - 开关关着时一切照旧，一个盘方请求都不发。
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const projectRoot = path.join(__dirname, "..", "..");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "platform-pending-"));
// 必须在 require 之前设：db/init 在模块加载时就定下库路径。
process.env.TRADER_DB = path.join(tmpDir, "trader.db");
process.env.TRADER_CONFIG = path.join(projectRoot, "config.example.json");
process.env.TRADER_STATE_DIR = tmpDir;

const express = require("express");
const { getDb } = require("../db/init");
const banksRouter = require("../routes/banks");
const { enqueuePendingTx } = require("../lib/bankApply");
const { syncPlatformPending } = require("../services/sync");
const { reconcileVanishedPending, resetPlatformPendingState } = require("../lib/platformPending");

const API_URL = "https://platform.example.test/api/v1/index.php";
let bankId = 0;
let server;
let base;

// ---- 假盘方：按 module 分发；记下每次请求的表单 ----
const realFetch = globalThis.fetch;
let platformCalls = [];
let platformHandler = null;
globalThis.fetch = async (url, opts) => {
  if (String(url).startsWith(API_URL)) {
    const form = opts.body;
    const call = Object.fromEntries([...form.entries()]);
    platformCalls.push(call);
    if (!platformHandler) throw new Error("unexpected platform call: " + call.module);
    return platformHandler(call);
  }
  return realFetch(url, opts);
};
const ok = (data = {}) => new Response(JSON.stringify({ status: "SUCCESS", data }), { status: 200 });
const fail = (message) => new Response(JSON.stringify({ status: "ERROR", data: { message } }), { status: 200 });
const statusReply = (txId, status) => ok({ transactions: [{ id: txId, status }], totalPage: 1 });

function db() {
  return getDb();
}
function setWriteback(on) {
  db().prepare("UPDATE companies SET platform_writeback = ? WHERE id = 'alpha'").run(on ? 1 : 0);
}
function addPending(txId, { type = "DEPOSIT", amount = 100, platform = "PENDING" } = {}) {
  db().prepare(
    `INSERT INTO bank_tx_pending (company_id, tx_id, tx_type, amount, username, name, tx_time, state, platform_status)
     VALUES ('alpha', ?, ?, ?, 'cust', 'Customer', '2026-11-18 10:00:00', 'pending', ?)`
  ).run(txId, type, amount, platform);
}
const pendingRow = (txId) => db().prepare("SELECT * FROM bank_tx_pending WHERE company_id = 'alpha' AND tx_id = ?").get(txId);
const ledgerCount = (txId) => db().prepare("SELECT COUNT(*) AS n FROM bank_ledger WHERE company_id = 'alpha' AND tx_id = ?").get(txId).n;

// 充值进银行必须有单据和 REF（slip-ref.test.js 守着）。这个文件测的是盘方回写，审批前给充值单
// 补一张单据、一个按单号生成的 REF，没有的才补。
function withSlip(txId) {
  db().prepare(
    `UPDATE bank_tx_pending
     SET attachment_url = CASE WHEN attachment_url = '' THEN 'https://cdn.example.com/slip.jpg' ELSE attachment_url END,
         slip_ref = CASE WHEN slip_ref = '' THEN ? ELSE slip_ref END
     WHERE company_id = 'alpha' AND tx_id = ? AND tx_type = 'DEPOSIT'`
  ).run(`REF${String(txId).toUpperCase().replace(/[^A-Z0-9]/g, "")}`, txId);
}
const approve = (txId, body) => {
  withSlip(txId);
  return realFetch(`${base}/api/banks/pending-tx/${txId}/approve`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, body: await r.json() }));
};

test.before(async () => {
  const d = db();
  d.prepare(
    `INSERT OR REPLACE INTO companies (id, name, api_url, access_id, access_token, merchant_id, enabled, sort_order, platform_writeback)
     VALUES ('alpha', 'Alpha', ?, '42', ?, '7', 1, 1, 1)`
  ).run(API_URL, "a".repeat(64));
  bankId = Number(d.prepare(
    "INSERT INTO bank_accounts (company_id, bank_branch, account_name, lifecycle_status) VALUES ('alpha', 'BSP', 'HOLDER', 'active')"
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

test.beforeEach(() => {
  platformCalls = [];
  platformHandler = null;
  resetPlatformPendingState();
  setWriteback(true);
});

test.after(() => {
  globalThis.fetch = realFetch;
  server?.close();
  getDb().close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("入队：COMPLETED / PENDING 照状态记；后来完成的单升级为 COMPLETED；驳回的不入队；已完成的不降级", () => {
  const d = db();
  enqueuePendingTx(d, "alpha", [
    { id: "Q-1", type: "DEPOSIT", amount: 10, status: "PENDING", created_at: "2026-11-18T01:00:00+00:00" },
    { id: "Q-2", type: "DEPOSIT", amount: 10, status: "COMPLETED", created_at: "2026-11-18T01:00:00+00:00" },
    { id: "Q-3", type: "WITHDRAW", amount: 10, status: "REJECTED", created_at: "2026-11-18T01:00:00+00:00" },
    { id: "Q-4", type: "DEPOSIT", amount: 10, created_at: "2026-11-18T01:00:00+00:00" },
  ]);
  assert.equal(pendingRow("Q-1").platform_status, "PENDING");
  assert.equal(pendingRow("Q-2").platform_status, "COMPLETED");
  assert.equal(pendingRow("Q-3"), undefined, "盘方驳回的单不该进接单区");
  assert.equal(pendingRow("Q-4").platform_status, "COMPLETED", "老调用没有 status，等同 COMPLETED");

  enqueuePendingTx(d, "alpha", [{ id: "Q-1", type: "DEPOSIT", amount: 10, status: "COMPLETED" }]);
  assert.equal(pendingRow("Q-1").platform_status, "COMPLETED");
  enqueuePendingTx(d, "alpha", [{ id: "Q-2", type: "DEPOSIT", amount: 10, status: "PENDING" }]);
  assert.equal(pendingRow("Q-2").platform_status, "COMPLETED", "绝不把已完成降回待审");
});

test("审批平台待审单：先回写盘方 COMPLETED（带 merchantId），成功后才入账", async () => {
  addPending("P-OK");
  platformHandler = (call) => {
    assert.equal(call.module, "/transactions/update");
    return ok({});
  };
  const r = await approve("P-OK", { mode: "bank", bank_account_id: bankId });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.platform_status, "COMPLETED");
  assert.equal(platformCalls.length, 1);
  assert.equal(platformCalls[0].id, "P-OK");
  assert.equal(platformCalls[0].status, "COMPLETED");
  assert.equal(platformCalls[0].merchantId, "7");
  assert.equal(pendingRow("P-OK").state, "approved");
  assert.equal(pendingRow("P-OK").platform_status, "COMPLETED");
  assert.equal(ledgerCount("P-OK"), 1);
});

test("预检不过（没选户口）：直接 400，一个盘方请求都不发", async () => {
  addPending("P-BADINPUT");
  const r = await approve("P-BADINPUT", { mode: "bank" });
  assert.equal(r.status, 400);
  assert.equal(platformCalls.length, 0);
  assert.equal(pendingRow("P-BADINPUT").platform_status, "PENDING");
});

test("盘方回「已处理」：按单号查到已完成，照常入账", async () => {
  addPending("P-DONE");
  platformHandler = (call) =>
    call.module === "/transactions/update" ? fail("Transaction already processed") : statusReply("P-DONE", "COMPLETED");
  const r = await approve("P-DONE", { mode: "bank", bank_account_id: bankId });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.platform_via, "verified");
  assert.deepEqual(platformCalls.map((c) => c.module), ["/transactions/update", "/transactions/getAllTransactions"]);
  assert.equal(platformCalls[1].transactionId, "P-DONE");
  assert.equal(platformCalls[1].status, "ANY");
  assert.equal(ledgerCount("P-DONE"), 1);
});

test("结果不明且平台仍是待审：502，本地不入账，单子还在待处理", async () => {
  addPending("P-TIMEOUT");
  platformHandler = (call) => {
    if (call.module === "/transactions/update") throw new Error("socket hang up");
    return statusReply("P-TIMEOUT", "PENDING");
  };
  const r = await approve("P-TIMEOUT", { mode: "bank", bank_account_id: bankId });
  assert.equal(r.status, 502);
  assert.match(r.body.error, /本地没有入账/);
  assert.equal(pendingRow("P-TIMEOUT").state, "pending");
  assert.equal(ledgerCount("P-TIMEOUT"), 0);
});

test("凭证 / 白名单被拒：502，不再去查状态，不入账", async () => {
  addPending("P-DENIED");
  platformHandler = () => fail("Invalid Access!");
  const r = await approve("P-DENIED", { mode: "bank", bank_account_id: bankId });
  assert.equal(r.status, 502);
  assert.equal(platformCalls.length, 1);
  assert.equal(ledgerCount("P-DENIED"), 0);
});

test("平台上已驳回：409，自动跳过，之后也不许审批", async () => {
  addPending("P-REJ");
  platformHandler = (call) =>
    call.module === "/transactions/update" ? fail("Transaction already processed") : statusReply("P-REJ", "REJECTED");
  let r = await approve("P-REJ", { mode: "bank", bank_account_id: bankId });
  assert.equal(r.status, 409);
  assert.equal(pendingRow("P-REJ").state, "skipped");
  assert.equal(pendingRow("P-REJ").platform_status, "REJECTED");
  assert.equal(ledgerCount("P-REJ"), 0);

  // 员工从「已跳过」恢复回来也审不了
  db().prepare("UPDATE bank_tx_pending SET state = 'pending' WHERE tx_id = 'P-REJ'").run();
  platformCalls = [];
  r = await approve("P-REJ", { mode: "bank", bank_account_id: bankId });
  assert.equal(r.status, 409);
  assert.equal(platformCalls.length, 0);
});

test("已完成的单（COMPLETED 路径进来的）审批不碰盘方；直连关掉后，平台仍待审的单拦下、不只记本地账", async () => {
  addPending("P-LEGACY", { platform: "COMPLETED" });
  let r = await approve("P-LEGACY", { mode: "bank", bank_account_id: bankId });
  assert.equal(r.status, 200);
  assert.equal(platformCalls.length, 0);

  setWriteback(false);
  addPending("P-OFF");
  r = await approve("P-OFF", { mode: "bank", bank_account_id: bankId });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /盘方后台/);
  assert.equal(platformCalls.length, 0);
  assert.equal(ledgerCount("P-OFF"), 0);
});

test("在接单区跳过 / 过期 / 删掉、后来在盘方完成的待审单：放回待处理，不漏记", () => {
  const d = db();
  for (const [id, state] of [["R-SKIP", "skipped"], ["R-EXP", "expired"], ["R-DEL", "deleted"]]) {
    addPending(id);
    d.prepare("UPDATE bank_tx_pending SET state = ?, decided_at = datetime('now'), decided_by = 'ops' WHERE tx_id = ?").run(state, id);
  }
  enqueuePendingTx(d, "alpha", ["R-SKIP", "R-EXP", "R-DEL"].map((id) => ({ id, type: "DEPOSIT", amount: 100, status: "COMPLETED" })));
  for (const id of ["R-SKIP", "R-EXP", "R-DEL"]) {
    assert.equal(pendingRow(id).state, "pending", id);
    assert.equal(pendingRow(id).platform_status, "COMPLETED", id);
  }
  // 开关关着时进队的（本来就是已完成）单，被员工跳过就是员工的决定，不翻出来
  addPending("R-OLD", { platform: "COMPLETED" });
  d.prepare("UPDATE bank_tx_pending SET state = 'skipped' WHERE tx_id = 'R-OLD'").run();
  enqueuePendingTx(d, "alpha", [{ id: "R-OLD", type: "DEPOSIT", amount: 100, status: "COMPLETED" }]);
  assert.equal(pendingRow("R-OLD").state, "skipped");
});

test("盘方完成时金额变了：还没付过钱的待审单换成完成时的金额", () => {
  addPending("A-1", { amount: 100 });
  enqueuePendingTx(db(), "alpha", [{ id: "A-1", type: "DEPOSIT", amount: 95, status: "COMPLETED" }]);
  assert.equal(pendingRow("A-1").amount, 95);
});

test("回写进行中：同一张单不能被跳过 / 删除", async () => {
  addPending("I-1");
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  platformHandler = async () => {
    await gate;
    return ok({});
  };
  const pendingApprove = approve("I-1", { mode: "bank", bank_account_id: bankId });
  await new Promise((resolve) => setTimeout(resolve, 50)); // 等审批请求进到回写那一步
  const skip = await realFetch(`${base}/api/banks/pending-tx/I-1/skip`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ reason: "没收到钱" }),
  });
  assert.equal(skip.status, 409);
  release();
  const r = await pendingApprove;
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(pendingRow("I-1").state, "approved");
});

test("拆分调钱：第一批就回写盘方锁住单子，后面的批次不再回写", async () => {
  addPending("SP-1", { type: "WITHDRAW", amount: 100 });
  platformHandler = () => ok({});
  // 第一批要回写盘方，提现必须附付款回单（payout-slips.test.js 守着细节）。
  const form = new FormData();
  form.append("payload", JSON.stringify({ mode: "help_split", self_rows: [{ bank_account_id: bankId, amount: 40 }] }));
  form.append("slip[]", new Blob([Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(16)])], { type: "image/jpeg" }), "a.jpg");
  let r = await realFetch(`${base}/api/banks/pending-tx/SP-1/approve`, { method: "POST", body: form })
    .then(async (res) => ({ status: res.status, body: await res.json() }));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.closed, false);
  assert.equal(platformCalls.length, 1);
  assert.equal(pendingRow("SP-1").platform_status, "COMPLETED");
  r = await approve("SP-1", { mode: "help_split", self_rows: [{ bank_account_id: bankId, amount: 60 }] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.closed, true);
  assert.equal(platformCalls.length, 1, "第二批不再回写");
});

test("快线拉待审单：只进接单区不进 transactions；关着时一个请求都不发", async () => {
  const d = db();
  platformHandler = (call) => {
    assert.equal(call.module, "/transactions/getAllTransactions");
    // 前面几条测试留下的「平台待审」单不在这次列表里，会被按单号补查：回查不到，保持原样。
    if (call.transactionId) return ok({ transactions: [] });
    assert.equal(call.status, "PENDING");
    return ok({
      transactions: [
        { id: "S-1", type: "DEPOSIT", cash: "50.00", status: "PENDING", createdDateTime: "2026-11-18T02:00:00+00:00", user: { id: "u1", username: "amy" } },
        { id: "S-2", type: "BONUS", cash: "5.00", status: "PENDING", createdDateTime: "2026-11-18T02:00:00+00:00", user: {} },
      ],
      totalPage: 1,
    });
  };
  const result = await syncPlatformPending(d, "alpha");
  assert.equal(result.added, 1);
  assert.equal(pendingRow("S-1").platform_status, "PENDING");
  assert.equal(pendingRow("S-2"), undefined, "BONUS 不进接单区");
  assert.equal(d.prepare("SELECT COUNT(*) AS n FROM transactions WHERE company_id = 'alpha' AND id = 'S-1'").get().n, 0);

  setWriteback(false);
  platformCalls = [];
  assert.equal(await syncPlatformPending(d, "alpha"), null);
  assert.equal(platformCalls.length, 0);
});

test("不再是待审的单按单号补查：盘方取消 → 自动跳过；60 秒内同一张不重复查", async () => {
  addPending("V-1");
  platformHandler = () => statusReply("V-1", "CANCELLED");
  const t0 = Date.now();
  let out = await reconcileVanishedPending(db(), "alpha", [], t0);
  assert.deepEqual(out.changed, [{ tx_id: "V-1", status: "CANCELLED" }]);
  assert.equal(pendingRow("V-1").state, "skipped");

  addPending("V-2");
  platformHandler = () => statusReply("V-2", "PENDING");
  out = await reconcileVanishedPending(db(), "alpha", ["V-2"], t0);
  assert.equal(out.checked, 0, "这一轮还在待审列表里的单不查");

  platformHandler = () => ok({ transactions: [] });
  out = await reconcileVanishedPending(db(), "alpha", [], t0);
  assert.equal(out.checked, 1);
  out = await reconcileVanishedPending(db(), "alpha", [], t0 + 30 * 1000);
  assert.equal(out.checked, 0, "60 秒内不重复查同一张");
});

// ---- 驳回（PAPUA 接单区只有审批 / 驳回，2026-11-23）----
// 放在文件最后：留在待处理里的单会被上面的补查测试数进去。
const reject = (txId, body = { reason: "没收到钱" }) =>
  realFetch(`${base}/api/banks/pending-tx/${txId}/reject`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, body: await r.json() }));

test("驳回平台待审单：先在盘方驳回（原因写进备注），盘方确认后本地记 rejected，不入账", async () => {
  addPending("RJ-OK");
  platformHandler = () => ok({});
  const r = await reject("RJ-OK", { reason: "客户转错账" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.platform_synced, true);
  assert.equal(platformCalls.length, 1);
  assert.equal(platformCalls[0].module, "/transactions/update");
  assert.equal(platformCalls[0].id, "RJ-OK");
  assert.equal(platformCalls[0].status, "REJECTED");
  assert.match(platformCalls[0].remarks, /客户转错账/);
  assert.ok(platformCalls[0].remarks.length <= 100);
  assert.equal(pendingRow("RJ-OK").state, "rejected");
  assert.equal(pendingRow("RJ-OK").platform_status, "REJECTED");
  assert.equal(ledgerCount("RJ-OK"), 0);
  const audit = db().prepare("SELECT action, reason FROM audit_events WHERE action = 'pending.rejected' ORDER BY id DESC").get();
  assert.equal(audit.reason, "客户转错账");
});

test("驳回原因选填（2026-11-27）：不带原因照样驳回，盘方备注只写「NXC Report 操作人」、不留空冒号", async () => {
  addPending("RJ-NOREASON");
  platformHandler = () => ok({});
  const r = await reject("RJ-NOREASON", {});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(platformCalls.length, 1);
  assert.equal(platformCalls[0].status, "REJECTED");
  assert.match(platformCalls[0].remarks, /^NXC Report/);
  assert.doesNotMatch(platformCalls[0].remarks, /:\s*$/);
  assert.equal(pendingRow("RJ-NOREASON").state, "rejected");
  const audit = db().prepare("SELECT reason FROM audit_events WHERE action = 'pending.rejected' ORDER BY id DESC").get();
  assert.equal(audit.reason, "");
});

test("驳回原因超过 500 字：400，一个盘方请求都不发", async () => {
  addPending("RJ-LONG");
  const r = await reject("RJ-LONG", { reason: "x".repeat(501) });
  assert.equal(r.status, 400);
  assert.equal(platformCalls.length, 0);
  assert.equal(pendingRow("RJ-LONG").state, "pending");
  db().prepare("UPDATE bank_tx_pending SET state = 'expired' WHERE tx_id = 'RJ-LONG'").run();
});

test("驳回时盘方已完成：409，本地不动（该审批入账）", async () => {
  addPending("RJ-DONE");
  platformHandler = (call) =>
    call.module === "/transactions/update" ? fail("Transaction already processed") : statusReply("RJ-DONE", "COMPLETED");
  const r = await reject("RJ-DONE");
  assert.equal(r.status, 409);
  assert.match(r.body.error, /已经完成/);
  assert.equal(pendingRow("RJ-DONE").state, "pending");
  db().prepare("UPDATE bank_tx_pending SET state = 'expired' WHERE tx_id = 'RJ-DONE'").run();
});

test("驳回时盘方回错、查到已驳回 / 已取消：照样记本地 rejected", async () => {
  addPending("RJ-GONE");
  platformHandler = (call) =>
    call.module === "/transactions/update" ? fail("Transaction already processed") : statusReply("RJ-GONE", "CANCELLED");
  const r = await reject("RJ-GONE");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(pendingRow("RJ-GONE").state, "rejected");
  assert.equal(pendingRow("RJ-GONE").platform_status, "CANCELLED");
});

test("驳回结果不明且盘方仍待审：502，本地不动，可以重试", async () => {
  addPending("RJ-TIMEOUT");
  platformHandler = (call) => {
    if (call.module === "/transactions/update") throw new Error("socket hang up");
    return statusReply("RJ-TIMEOUT", "PROCESSING");
  };
  const r = await reject("RJ-TIMEOUT");
  assert.equal(r.status, 502);
  assert.match(r.body.error, /本地没有改动/);
  assert.equal(pendingRow("RJ-TIMEOUT").state, "pending");
  db().prepare("UPDATE bank_tx_pending SET state = 'expired' WHERE tx_id = 'RJ-TIMEOUT'").run();
});

test("直连关着时驳回只记本地；之后盘方审成完成，同步把它放回待处理", async () => {
  setWriteback(false);
  addPending("RJ-LOCAL");
  const r = await reject("RJ-LOCAL");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.platform_synced, false);
  assert.equal(platformCalls.length, 0);
  assert.equal(pendingRow("RJ-LOCAL").state, "rejected");
  assert.equal(pendingRow("RJ-LOCAL").platform_status, "PENDING");
  enqueuePendingTx(db(), "alpha", [{ id: "RJ-LOCAL", type: "DEPOSIT", amount: 100, status: "COMPLETED" }]);
  assert.equal(pendingRow("RJ-LOCAL").state, "pending", "盘方上了分，本地不能漏记");
  db().prepare("UPDATE bank_tx_pending SET state = 'expired' WHERE tx_id = 'RJ-LOCAL'").run();
});

test("付过一部分的提现不能驳回（只能按已付结单）", async () => {
  addPending("RJ-PAID", { type: "WITHDRAW", amount: 100, platform: "COMPLETED" });
  const first = await approve("RJ-PAID", { mode: "help_split", self_rows: [{ bank_account_id: bankId, amount: 40 }] });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const r = await reject("RJ-PAID");
  assert.equal(r.status, 400);
  assert.match(r.body.error, /按已付结单/);
  assert.equal(pendingRow("RJ-PAID").state, "pending");
});

test("盘方 PROCESSING（后台有人点开）等同待审：审批照样先回写盘方", async () => {
  addPending("PR-1", { platform: "PROCESSING" });
  platformHandler = () => ok({});
  const r = await approve("PR-1", { mode: "bank", bank_account_id: bankId });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(platformCalls.length, 1);
  assert.equal(platformCalls[0].status, "COMPLETED");
  assert.equal(pendingRow("PR-1").state, "approved");
});

test("PROCESSING 的单继续补查：之后盘方驳回 → 自动关掉", async () => {
  addPending("PR-2", { platform: "PROCESSING" });
  platformHandler = (call) => statusReply(call.transactionId, call.transactionId === "PR-2" ? "REJECTED" : "PENDING");
  const out = await reconcileVanishedPending(db(), "alpha", [], Date.now() + 10 * 60 * 1000);
  assert.ok(out.changed.some((c) => c.tx_id === "PR-2" && c.status === "REJECTED"), JSON.stringify(out));
  assert.notEqual(pendingRow("PR-2").state, "pending");
});
