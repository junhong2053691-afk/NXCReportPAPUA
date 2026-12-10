// 提现付款回单（lib/payoutSlips.js，CONTEXT.md「提现回单」）。守着的规矩：
// - 提现审批要回写盘方时**必须**附 1～5 张回单，没带就 400、一个盘方请求都不发、本地不入账；
// - 回单随那一次 /transactions/update 以 slip[] 发出（和 JK 后台 BO 一样），文件名统一 slip1.jpg…；
// - 只收位图（按文件头认，SVG / 改了扩展名的都拒），最多 5 张、每张 ≤ 10MB；
// - REDEP、充值、盘方已完成（不回写）的单不要回单；
// - 接单区列表告诉页面哪张要回单（payout_slip_required）；
// - 审计 pending.approved 记张数，图本身不存。
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const projectRoot = path.join(__dirname, "..", "..");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "payout-slips-"));
process.env.TRADER_DB = path.join(tmpDir, "trader.db");
process.env.TRADER_CONFIG = path.join(projectRoot, "config.example.json");
process.env.TRADER_STATE_DIR = tmpDir;

const express = require("express");
const { getDb } = require("../db/init");
const banksRouter = require("../routes/banks");
const { resetPlatformPendingState } = require("../lib/platformPending");
const { sniffImageType, normalizePayoutSlips, payoutSlipsRequired } = require("../lib/payoutSlips");

const API_URL = "https://platform.example.test/api/v1/index.php";
let bankId = 0;
let server;
let base;

// ---- 假盘方：记下每次请求的全部字段（slip[] 有多个，不能用 fromEntries） ----
const realFetch = globalThis.fetch;
let platformCalls = [];
let platformHandler = null;
globalThis.fetch = async (url, opts) => {
  if (String(url).startsWith(API_URL)) {
    const entries = [...opts.body.entries()];
    const call = Object.fromEntries(entries.filter(([k]) => k !== "slip[]"));
    call.slips = entries.filter(([k]) => k === "slip[]").map(([, v]) => v);
    platformCalls.push(call);
    if (!platformHandler) throw new Error("unexpected platform call: " + call.module);
    return platformHandler(call);
  }
  return realFetch(url, opts);
};
const ok = (data = {}) => new Response(JSON.stringify({ status: "SUCCESS", data }), { status: 200 });

const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32, 1)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 2)]);
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

const db = () => getDb();
function addPending(txId, { type = "WITHDRAW", amount = 100, platform = "PENDING" } = {}) {
  db().prepare(
    `INSERT INTO bank_tx_pending (company_id, tx_id, tx_type, amount, username, name, tx_time, state, platform_status)
     VALUES ('alpha', ?, ?, ?, 'cust', 'Customer', '2026-11-18 10:00:00', 'pending', ?)`
  ).run(txId, type, amount, platform);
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
function approveWithSlips(txId, body, files) {
  const form = new FormData();
  form.append("payload", JSON.stringify(body));
  files.forEach((buf, i) => form.append("slip[]", new Blob([buf], { type: "image/jpeg" }), `客户名字-${i}.jpg`));
  return realFetch(`${base}/api/banks/pending-tx/${txId}/approve`, { method: "POST", body: form }).then(parse);
}
const bankBody = () => ({ mode: "bank", bank_account_id: bankId });

test.before(async () => {
  const d = db();
  d.prepare(
    `INSERT OR REPLACE INTO companies (id, name, api_url, access_id, access_token, merchant_id, enabled, sort_order, platform_writeback)
     VALUES ('alpha', 'Alpha', ?, '42', ?, '7', 1, 1, 1)`
  ).run(API_URL, "a".repeat(64));
  bankId = Number(d.prepare(
    "INSERT INTO bank_accounts (company_id, bank_branch, account_name, lifecycle_status, balance) VALUES ('alpha', 'BSP', 'HOLDER', 'active', 0)"
  ).run().lastInsertRowid);
  // 余额够付：提现本户审批会查余额（assertCanPayFromBank）。
  d.prepare(
    `INSERT INTO bank_ledger (company_id, bank_account_id, entry_time, status, amount_in)
     VALUES ('alpha', ?, '2026-11-17 09:00:00', 'cash in', 100000)`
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
  db().prepare("UPDATE companies SET platform_writeback = 1 WHERE id = 'alpha'").run();
});

test.after(() => {
  globalThis.fetch = realFetch;
  server?.close();
  getDb().close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("文件头识别：JPG / PNG 认得，SVG 与空文件认不出", () => {
  assert.equal(sniffImageType(JPG), "image/jpeg");
  assert.equal(sniffImageType(PNG), "image/png");
  assert.equal(sniffImageType(SVG), "");
  assert.equal(sniffImageType(Buffer.alloc(0)), "");
  const out = normalizePayoutSlips([{ buf: JPG }, { buf: PNG }]);
  assert.deepEqual(out.map((s) => s.name), ["slip1.jpg", "slip2.png"]);
  assert.throws(() => normalizePayoutSlips(Array(6).fill({ buf: JPG })), /最多 5 张/);
  assert.throws(() => normalizePayoutSlips([{ buf: SVG }]), (e) => e.code === "PAYOUT_SLIP_INVALID");
});

test("谁要回单：回写盘方的提现（本户 / 调钱 / 拆分 / 结单）要；REDEP、充值、不回写的不要", () => {
  const wd = { tx_type: "WITHDRAW" };
  for (const mode of ["bank", "help", "help_split", "close_short", ""]) assert.equal(payoutSlipsRequired(wd, mode, true), true, mode);
  assert.equal(payoutSlipsRequired(wd, "redeposit", true), false);
  assert.equal(payoutSlipsRequired(wd, "bank", false), false);
  assert.equal(payoutSlipsRequired({ tx_type: "DEPOSIT" }, "bank", true), false);
});

test("提现回写盘方没带回单：400 PAYOUT_SLIP_REQUIRED，一个盘方请求都不发，不入账", async () => {
  addPending("W-NOSLIP");
  const r = await approveJson("W-NOSLIP", bankBody());
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.equal(r.body.code, "PAYOUT_SLIP_REQUIRED");
  assert.equal(platformCalls.length, 0);
  assert.equal(pendingRow("W-NOSLIP").state, "pending");
  assert.equal(ledgerCount("W-NOSLIP"), 0);
});

test("带 2 张回单：随 /transactions/update 以 slip[] 发出、文件名改成 slip1…，入账，审计记张数", async () => {
  addPending("W-OK");
  platformHandler = () => ok({});
  const r = await approveWithSlips("W-OK", bankBody(), [JPG, PNG]);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(platformCalls.length, 1);
  const call = platformCalls[0];
  assert.equal(call.module, "/transactions/update");
  assert.equal(call.status, "COMPLETED");
  assert.equal(call.id, "W-OK");
  assert.equal(call.slips.length, 2);
  assert.deepEqual(call.slips.map((f) => f.name), ["slip1.jpg", "slip2.png"], "员工电脑上的原文件名不发给盘方");
  assert.deepEqual(call.slips.map((f) => f.type), ["image/jpeg", "image/png"]);
  assert.equal(Buffer.from(await call.slips[0].arrayBuffer()).equals(JPG), true);
  assert.equal(pendingRow("W-OK").state, "approved");
  assert.equal(ledgerCount("W-OK"), 1);
  const audit = db()
    .prepare("SELECT metadata_json FROM audit_events WHERE company_id = 'alpha' AND action = 'pending.approved' ORDER BY id DESC LIMIT 1")
    .get();
  assert.equal(JSON.parse(audit.metadata_json).payout_slips, 2);
});

test("6 张 / SVG：400，不发盘方、不入账", async () => {
  addPending("W-SIX");
  let r = await approveWithSlips("W-SIX", bankBody(), Array(6).fill(JPG));
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "PAYOUT_SLIP_TOO_MANY");
  r = await approveWithSlips("W-SIX", bankBody(), [SVG]);
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "PAYOUT_SLIP_INVALID");
  assert.equal(platformCalls.length, 0);
  assert.equal(ledgerCount("W-SIX"), 0);
});

test("客户端伪造 payout_slip_count 不进审计", async () => {
  addPending("W-FAKE", { platform: "COMPLETED" });
  const r = await approveJson("W-FAKE", { ...bankBody(), payout_slip_count: 5 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const audit = db()
    .prepare("SELECT metadata_json FROM audit_events WHERE company_id = 'alpha' AND action = 'pending.approved' ORDER BY id DESC LIMIT 1")
    .get();
  assert.equal(JSON.parse(audit.metadata_json).payout_slips, undefined);
});

test("不要回单的：REDEP、盘方已完成的提现、充值，照旧 JSON 审批", async () => {
  platformHandler = () => ok({});
  addPending("W-REDEP");
  let r = await approveJson("W-REDEP", { mode: "redeposit" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(platformCalls.length, 1, "REDEP 照样回写盘方，只是不要回单");
  assert.equal(platformCalls[0].slips.length, 0);

  platformCalls = [];
  addPending("W-DONE", { platform: "COMPLETED" });
  r = await approveJson("W-DONE", bankBody());
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(platformCalls.length, 0, "盘方已完成的不回写，也就不要回单");
});

test("接单区列表：回写开着、平台待审 / 处理中的提现标 payout_slip_required；其余不标；关掉直连都不标", async () => {
  addPending("L-WD");
  addPending("L-WD-PROC", { platform: "PROCESSING" });
  addPending("L-WD-DONE", { platform: "COMPLETED" });
  addPending("L-DEP", { type: "DEPOSIT" });
  const list = async () => {
    const r = await realFetch(`${base}/api/banks/pending-tx`).then(parse);
    return Object.fromEntries(r.body.rows.map((row) => [row.tx_id, row.payout_slip_required]));
  };
  let flags = await list();
  assert.equal(flags["L-WD"], true);
  assert.equal(flags["L-WD-PROC"], true);
  assert.equal(flags["L-WD-DONE"], false);
  assert.equal(flags["L-DEP"], false);
  db().prepare("UPDATE companies SET platform_writeback = 0 WHERE id = 'alpha'").run();
  flags = await list();
  assert.equal(flags["L-WD"], false);
});


// ---- 回单识别 REF（POST /pending-tx/:txId/payout-slip-ocr，2026-12-08）----
const slipOcr = require("../services/slipOcr");
function ocrSlip(txId, buf, { field = "slip", type = "image/png" } = {}) {
  const form = new FormData();
  if (buf) form.append(field, new Blob([buf], { type }), "回单.png");
  return realFetch(`${base}/api/banks/pending-tx/${txId}/payout-slip-ocr`, { method: "POST", body: form }).then(parse);
}

test("回单识别：认出 REF / 金额 / 账号回给页面；只认本公司待处理的提现单、只收位图；OCR 没开 503", async () => {
  addPending("O-WD", { amount: 4559 });
  addPending("O-DEP", { type: "DEPOSIT" });
  const seen = [];
  slipOcr.useSlipOcrEngineForTests({
    recognize: async (buf) => {
      seen.push(buf.length);
      return {
        text: "You have made a 3rd Party Transfer of PGK4559.00 from XX424 to BSP 0001393052 Desc: wd Ref No: 2632702061927004",
        words: [{ text: "2632702061927004", confidence: 96 }],
      };
    },
  });
  try {
    let r = await ocrSlip("O-WD", PNG);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.ref, "2632702061927004");
    assert.equal(Number(r.body.amount), 4559);
    assert.ok(r.body.account, "收款账号也回给页面");
    assert.deepEqual(seen, [PNG.length], "整张图交给识别引擎");
    assert.equal(platformCalls.length, 0, "识别不碰盘方");

    r = await ocrSlip("O-DEP", PNG);
    assert.equal(r.status, 400, "充值单不走这条（充值单据有后台队列）");
    r = await ocrSlip("NO-SUCH", PNG);
    assert.equal(r.status, 404);
    r = await ocrSlip("O-WD", SVG, { type: "image/svg+xml" });
    assert.equal(r.status, 400, "SVG 不收");
    r = await ocrSlip("O-WD", null);
    assert.equal(r.status, 400, "没带图");
    assert.equal(seen.length, 1, "被拒的请求不跑识别");
  } finally {
    slipOcr.useSlipOcrEngineForTests(null);
  }
  const off = await ocrSlip("O-WD", PNG);
  assert.equal(off.status, 503, "OCR 队列没启动时直说，页面就不挂「识别中」");
  assert.equal(off.body.code, "SLIP_OCR_OFF");
});