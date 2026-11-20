// PAPUA 支付渠道规格（2026-11-18）：
//   - 不再区分人头 / 幽灵 / PaymentGateway：新建一律 nominee，接口不接受 account_kind；
//   - BankBranch 必填，格式 = 银行代号 + 分行号（BSP968），去空格 / 连字符、转大写后存；
//   - 前端 bank-channels.js 那份即时校验的正则与 lib/bankBranchFormat.js 同一条。
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const projectRoot = path.join(__dirname, "..", "..");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bank-branch-format-"));
// 必须在 require 路由之前设：db/init 在模块加载时就定下库路径。
process.env.TRADER_DB = path.join(tmpDir, "trader.db");
process.env.TRADER_CONFIG = path.join(projectRoot, "config.example.json");
process.env.TRADER_STATE_DIR = tmpDir;

const express = require("express");
const { getDb } = require("../db/init");
const banksRouter = require("../routes/banks");
const { BANK_BRANCH_RE, normalizeBankBranch, isValidBankBranch } = require("../lib/bankBranchFormat");

function startServer() {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.session = { user: { id: 1, username: "admin", name: "admin", role: "admin" }, companyId: "alpha" };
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
  getDb().prepare("INSERT OR REPLACE INTO companies (id, name, enabled, sort_order) VALUES ('alpha', 'Alpha', 1, 1)").run();
  server = await startServer();
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => {
  server?.close();
  getDb().close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const call = (method, url, body) => fetch(base + url, {
  method,
  headers: { "content-type": "application/json" },
  body: body ? JSON.stringify(body) : undefined,
});
const row = (id) => getDb().prepare("SELECT * FROM bank_accounts WHERE id = ?").get(id);

test("归一化与格式：BSP968 这种「字母 + 数字」才行", () => {
  assert.equal(normalizeBankBranch(" bsp 968 "), "BSP968");
  assert.equal(normalizeBankBranch("Kina-012"), "KINA012");
  for (const ok of ["BSP968", "ANZ1", "WPAC12", "KINA012"]) assert.ok(isValidBankBranch(ok), ok);
  for (const bad of ["", "BSP", "968", "B968", "BSP968A", "BSP 968", "bsp968", "BSP-968", "BSP1234567"]) {
    assert.ok(!isValidBankBranch(bad), bad);
  }
});

test("前端即时校验与服务端是同一条正则", () => {
  const channels = fs.readFileSync(path.join(projectRoot, "public", "js", "bank-channels.js"), "utf8");
  assert.ok(channels.includes(`${BANK_BRANCH_RE.source}/.test(bank_branch)`), "bank-channels.js 的正则要和 lib/bankBranchFormat.js 一致");
});

test("POST：BankBranch 必填且按格式；存归一化后的值；account_kind 一律 nominee", async () => {
  for (const bad of [{}, { account_name: "AMY", account_number: "1001" }, { bank_branch: "Bank South Pacific" }, { bank_branch: "BSP" }]) {
    const res = await call("POST", "/api/banks", bad);
    assert.equal(res.status, 400, JSON.stringify(bad));
    assert.match((await res.json()).error, /BSP968/);
  }
  const res = await call("POST", "/api/banks", { bank_branch: " bsp-968 ", account_name: "AMY", account_kind: "payment_gateway" });
  assert.equal(res.status, 200);
  const saved = row((await res.json()).row.id);
  assert.equal(saved.bank_branch, "BSP968");
  assert.equal(saved.bank, "BSP968");
  assert.equal(saved.account_kind, "nominee", "接口不再接受类型");
});

test("PUT：改 BankBranch 同样校验 + 归一化；account_kind 不在白名单；不带 bank_branch 的 PUT 不受影响", async () => {
  const created = await (await call("POST", "/api/banks", { bank_branch: "ANZ12" })).json();
  const id = created.row.id;

  const bad = await call("PUT", `/api/banks/${id}`, { bank_branch: "ANZ" });
  assert.equal(bad.status, 400);
  assert.equal(row(id).bank_branch, "ANZ12");

  const ok = await call("PUT", `/api/banks/${id}`, { bank_branch: "kina 7", account_kind: "ghost" });
  assert.equal(ok.status, 200);
  assert.equal(row(id).bank_branch, "KINA7");
  assert.equal(row(id).account_kind, "nominee");

  const note = await call("PUT", `/api/banks/${id}`, { note: "主收款" });
  assert.equal(note.status, 200);
  assert.equal(row(id).note, "主收款");
});

test("启动迁移把残留的老类型归成 nominee", () => {
  const db = getDb();
  const id = Number(db.prepare(
    "INSERT INTO bank_accounts (company_id, bank_branch, account_kind) VALUES ('alpha', 'BSP1', 'payment_gateway')"
  ).run().lastInsertRowid);
  const init = fs.readFileSync(path.join(projectRoot, "server", "db", "init.js"), "utf8");
  const sql = /UPDATE bank_accounts SET account_kind = 'nominee'\s+WHERE account_kind IS NULL OR account_kind <> 'nominee'/.exec(init);
  assert.ok(sql, "init.js 里要有归一化迁移");
  db.exec(sql[0]);
  assert.equal(row(id).account_kind, "nominee");
});
