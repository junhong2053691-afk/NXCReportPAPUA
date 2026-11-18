// 公司的 Merchant ID（盘方 Wallet External API 文档把 merchantId 列为必填，原版不传也能用）。
// 规矩：可留空；填了就必须是数字；同步、测试连接、自检脚本都在填了时才发 merchantId。
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const projectRoot = path.join(__dirname, "..", "..");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "merchant-id-"));
// 必须在 require 之前设：db/init 在模块加载时就定下库路径。
process.env.TRADER_DB = path.join(tmpDir, "trader.db");
process.env.TRADER_CONFIG = path.join(projectRoot, "config.example.json");
process.env.TRADER_STATE_DIR = tmpDir;

const express = require("express");
const { getDb } = require("../db/init");
const { upsertCompany, getCompany, getCompanyCredentials, rowToPublic } = require("../lib/companies");
const { apiCall } = require("../services/platform");
const companiesRouter = require("../routes/companies");

const API_URL = "https://platform.example.test/api/v1/index.php";
const TOKEN = "a".repeat(64);

function seed() {
  const db = getDb();
  db.prepare("DELETE FROM companies").run();
  db.prepare(
    "INSERT OR REPLACE INTO users (id, username, password_hash, name, role, status, company_scope) VALUES (1, 'admin', 'x', 'admin', 'admin', 'active', 'all')"
  ).run();
  upsertCompany(db, { id: "alpha", name: "Alpha", api_url: API_URL, access_id: "42", access_token: TOKEN, merchant_id: "123" });
}

let server;
let base;

test.before(async () => {
  seed();
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.session = { user: { id: 1, username: "admin", role: "admin" }, companyId: "alpha" };
    next();
  });
  app.use("/api/companies", companiesRouter);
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

function send(method, url, body) {
  return fetch(base + url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body || {}),
  }).then(async (r) => ({ status: r.status, body: await r.json() }));
}

/** 把 globalThis.fetch 换成记录表单的桩，跑完恢复。 */
async function captureForm(fn) {
  const real = globalThis.fetch;
  const forms = [];
  globalThis.fetch = async (_url, opts) => {
    forms.push(opts.body);
    return new Response(JSON.stringify({ status: "SUCCESS", data: { transactions: [] } }), { status: 200 });
  };
  try {
    await fn();
  } finally {
    globalThis.fetch = real;
  }
  return forms;
}

test("存取：rowToPublic 明文回填、凭证带 merchantId；没传保持原值，传空串清空", () => {
  const db = getDb();
  assert.equal(rowToPublic(getCompany(db, "alpha")).merchant_id, "123");
  assert.equal(getCompanyCredentials(db, "alpha").merchantId, "123");

  upsertCompany(db, { id: "alpha", name: "Alpha", api_url: API_URL, access_id: "42" });
  assert.equal(getCompany(db, "alpha").merchant_id, "123", "没传 merchant_id 不该被清掉");

  upsertCompany(db, { id: "alpha", name: "Alpha", api_url: API_URL, access_id: "42", merchant_id: "" });
  assert.equal(getCompany(db, "alpha").merchant_id, "");
  assert.equal(getCompanyCredentials(db, "alpha").merchantId, "", "清空后凭证照样完整，只是不带 merchantId");

  upsertCompany(db, { id: "alpha", name: "Alpha", api_url: API_URL, access_id: "42", merchant_id: "123" });
});

test("同步请求：填了 merchantId 就发，清空后不发", async () => {
  const db = getDb();
  let forms = await captureForm(() => apiCall("/transactions/getAllTransactions", { companyId: "alpha" }));
  assert.equal(forms.length, 1);
  assert.equal(forms[0].get("merchantId"), "123");
  assert.equal(forms[0].get("accessId"), "42");

  upsertCompany(db, { id: "alpha", name: "Alpha", api_url: API_URL, access_id: "42", merchant_id: "" });
  forms = await captureForm(() => apiCall("/transactions/getAllTransactions", { companyId: "alpha" }));
  assert.equal(forms[0].has("merchantId"), false, "空 merchantId 不能发成空串");

  upsertCompany(db, { id: "alpha", name: "Alpha", api_url: API_URL, access_id: "42", merchant_id: "123" });
});

test("PUT：非数字拒收且不落库；数字照存；不带 merchant_id 保持原值", async () => {
  const db = getDb();
  let r = await send("PUT", "/api/companies/alpha", { name: "Alpha", merchant_id: "12a" });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /Merchant ID/);
  assert.equal(getCompany(db, "alpha").merchant_id, "123");

  r = await send("PUT", "/api/companies/alpha", { name: "Alpha", merchant_id: " 456 " });
  assert.equal(r.status, 200);
  assert.equal(r.body.company.merchant_id, "456");

  r = await send("PUT", "/api/companies/alpha", { name: "Alpha Renamed" });
  assert.equal(r.status, 200);
  assert.equal(getCompany(db, "alpha").merchant_id, "456");
});

test("新建公司可带 merchant_id；测试连接遇到非数字直接拒，不发请求", async () => {
  let r = await send("POST", "/api/companies", { id: "beta", name: "Beta", merchant_id: "789" });
  assert.equal(r.status, 201);
  assert.equal(r.body.company.merchant_id, "789");

  r = await send("POST", "/api/companies", { id: "gamma", name: "Gamma", merchant_id: "x" });
  assert.equal(r.status, 400);
  assert.equal(getCompany(getDb(), "gamma"), null);

  r = await send("POST", "/api/companies/test-connection", {
    api_url: API_URL, access_id: "42", access_token: TOKEN, merchant_id: "x1",
  });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /Merchant ID/);
});
