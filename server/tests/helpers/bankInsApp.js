// 进账登记三个测试（bank-ins / claim-approve / auto-claim）共用的小夹具：临时库 + 真的 banks 路由 + 假盘方。
// 必须在 require 任何 server 模块之前调用 setupEnv（TRADER_DB 在 db/init 加载时就读了）。
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const projectRoot = path.join(__dirname, "..", "..", "..");
const API_URL = "https://platform.example.test/api/v1/index.php";

function createApp(name) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
  process.env.TRADER_DB = path.join(tmpDir, "trader.db");
  process.env.TRADER_CONFIG = path.join(projectRoot, "config.example.json");
  process.env.TRADER_STATE_DIR = tmpDir;

  const express = require("express");
  const { getDb } = require("../../db/init");
  const banksRouter = require("../../routes/banks");

  const realFetch = globalThis.fetch;
  const app = {
    calls: [],
    handler: null, // 盘方怎么回；null = 不该打盘方
    role: "operator",
    company: "alpha",
    db: getDb,
    ok: (data = {}) => new Response(JSON.stringify({ status: "SUCCESS", data }), { status: 200 }),
  };
  globalThis.fetch = async (url, opts) => {
    if (!String(url).startsWith(API_URL)) return realFetch(url, opts);
    const call = Object.fromEntries([...opts.body.entries()]);
    app.calls.push(call);
    if (!app.handler) throw new Error("unexpected platform call: " + call.module);
    return app.handler(call);
  };

  let server;
  let base;
  app.start = async () => {
    const d = getDb();
    const company = d.prepare(
      `INSERT OR REPLACE INTO companies (id, name, api_url, access_id, access_token, merchant_id, enabled, sort_order, platform_writeback)
       VALUES (?, ?, ?, '42', ?, '7', 1, 1, 1)`
    );
    company.run("alpha", "Alpha", API_URL, "a".repeat(64));
    company.run("beta", "Beta", API_URL, "b".repeat(64));
    const web = express();
    web.use(express.json());
    web.use((req, _res, next) => {
      req.session = { user: { id: 1, username: "ops", name: "Ops", role: app.role }, companyId: app.company };
      req.companyId = app.company;
      next();
    });
    web.use("/api/banks", banksRouter);
    server = await new Promise((resolve) => {
      const s = web.listen(0, "127.0.0.1", () => resolve(s));
    });
    base = `http://127.0.0.1:${server.address().port}/api/banks`;
  };
  app.stop = () => {
    globalThis.fetch = realFetch;
    server?.closeAllConnections?.();
    server?.close();
    getDb().close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  };
  app.req = async (method, url, body) => {
    const res = await realFetch(base + url, {
      method,
      headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: await res.json() };
  };

  app.addBank = (branch, accountNumber, company = "alpha") =>
    Number(
      getDb()
        .prepare(
          `INSERT INTO bank_accounts (company_id, bank_branch, account_name, account_number, lifecycle_status, balance)
           VALUES (?, ?, 'HOLDER', ?, 'active', 0)`
        )
        .run(company, branch, accountNumber).lastInsertRowid
    );
  app.setLifecycle = (id, status) => getDb().prepare("UPDATE bank_accounts SET lifecycle_status = ? WHERE id = ?").run(status, id);
  // 一张充值待审单；ocr = { ref, amount, account } 时当作已识别完、REF 由 OCR 填好。
  app.addDeposit = (txId, amount, { time = "2026-12-23 10:00:00", platform = "PENDING", ocr = null, slipRef = "", source = "" } = {}) => {
    const url = `https://cdn.example.test/${txId}.png`;
    getDb()
      .prepare(
        `INSERT INTO bank_tx_pending
           (company_id, tx_id, tx_type, amount, username, name, tx_time, state, platform_status, attachment_url,
            slip_ref, slip_ref_source, ocr_status, ocr_attachment_url, ocr_ref, ocr_amount, ocr_account)
         VALUES (?, ?, 'DEPOSIT', ?, ?, 'Mary Kila', ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        app.company, txId, amount, `user_${txId}`, time, platform, url,
        ocr ? ocr.ref : slipRef, ocr ? "ocr" : source || (slipRef ? "manual" : ""),
        ocr ? "done" : "", ocr ? url : "", ocr?.ref || "", ocr?.amount || "", ocr?.account || ""
      );
  };
  app.pending = (txId) => getDb().prepare("SELECT * FROM bank_tx_pending WHERE company_id = ? AND tx_id = ?").get(app.company, txId);
  app.byRef = (ref) => getDb().prepare("SELECT * FROM bank_ledger WHERE slip_ref = ? ORDER BY id").all(ref);
  app.balance = (id) => getDb().prepare("SELECT balance FROM bank_accounts WHERE id = ?").get(id).balance;
  app.lastAudit = (action) => {
    const row = getDb().prepare("SELECT * FROM audit_events WHERE action = ? ORDER BY id DESC LIMIT 1").get(action);
    return row && { ...row, metadata: JSON.parse(row.metadata_json || "null") };
  };
  app.register = (bankId, rows, extra = {}) => app.req("POST", "/bank-ins", { bank_account_id: bankId, rows, ...extra });
  return app;
}

module.exports = { createApp, API_URL };
