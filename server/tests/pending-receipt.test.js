// 接单区客户单据（lib/pendingReceipt.js + bankApply.enqueuePendingTx + GET /api/banks/pending-tx/:txId/receipt）。
// 守着的规矩：
// - 盘方的单据地址（details.slip）跟着单进接单区；客户后补 / 换图时已在队里的单跟着更新，盘方没给图不清掉旧的；
// - 图由服务端代取（浏览器不直连盘方 CDN），只按本公司 + 单号查，别家的单号 404；
// - 只放行位图：SVG / HTML 一律 415（blob: 继承本站源，SVG 能带脚本）；
// - 地址只认 http(s)、不认本机 / 内网字面地址。
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const projectRoot = path.join(__dirname, "..", "..");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pending-receipt-"));
process.env.TRADER_DB = path.join(tmpDir, "trader.db");
process.env.TRADER_CONFIG = path.join(projectRoot, "config.example.json");
process.env.TRADER_STATE_DIR = tmpDir;

const express = require("express");
const { getDb } = require("../db/init");
const banksRouter = require("../routes/banks");
const { enqueuePendingTx } = require("../lib/bankApply");
const { receiptUrlOf, fetchReceipt } = require("../lib/pendingReceipt");
const { CONTENT_SECURITY_POLICY } = require("../lib/securityHeaders");

const CDN = "https://static.cdn.example.test/media/";
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

const realFetch = globalThis.fetch;
let cdnCalls = [];
globalThis.fetch = async (url, opts) => {
  if (String(url).startsWith(CDN)) {
    cdnCalls.push(String(url));
    const name = String(url).slice(CDN.length);
    if (name.startsWith("ok")) return new Response(PNG, { status: 200, headers: { "content-type": "image/png" } });
    if (name.startsWith("svg")) return new Response("<svg onload=alert(1)>", { status: 200, headers: { "content-type": "image/svg+xml" } });
    if (name.startsWith("html")) return new Response("<script>", { status: 200, headers: { "content-type": "text/html" } });
    return new Response("nope", { status: 404 });
  }
  return realFetch(url, opts);
};

let server;
let base;
const pendingRow = (cid, txId) => getDb().prepare("SELECT * FROM bank_tx_pending WHERE company_id = ? AND tx_id = ?").get(cid, txId);
const getReceipt = (txId) => realFetch(`${base}/api/banks/pending-tx/${txId}/receipt`);

test.before(async () => {
  const d = getDb();
  for (const id of ["alpha", "beta"]) {
    d.prepare("INSERT OR REPLACE INTO companies (id, name, enabled, sort_order) VALUES (?, ?, 1, 1)").run(id, id);
  }
  const app = express();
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
  cdnCalls = [];
});

test.after(() => {
  globalThis.fetch = realFetch;
  server?.close();
  getDb().close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("入队带单据地址；后补 / 换图跟着更新；盘方没给图不清掉旧的", () => {
  const d = getDb();
  const tx = (extra) => ({ id: "R-1", type: "DEPOSIT", amount: 10, status: "PENDING", created_at: "2026-11-23T06:56:05+00:00", ...extra });
  enqueuePendingTx(d, "alpha", [tx({ attachment_url: "" })]);
  assert.equal(pendingRow("alpha", "R-1").attachment_url, "", "客户还没传单据");
  enqueuePendingTx(d, "alpha", [tx({ attachment_url: ` ${CDN}ok-1.jpg ` })]);
  assert.equal(pendingRow("alpha", "R-1").attachment_url, `${CDN}ok-1.jpg`, "后补的单据要补上");
  enqueuePendingTx(d, "alpha", [tx({ attachment_url: `${CDN}ok-2.jpg` })]);
  assert.equal(pendingRow("alpha", "R-1").attachment_url, `${CDN}ok-2.jpg`, "盘方换了图跟着换");
  enqueuePendingTx(d, "alpha", [tx({ attachment_url: "", status: "COMPLETED" })]);
  assert.equal(pendingRow("alpha", "R-1").attachment_url, `${CDN}ok-2.jpg`, "没给图不清掉旧的");
  assert.equal(pendingRow("alpha", "R-1").state, "pending", "更新单据不碰状态");
});

test("代取单据：位图原样回；没有单据 / 别家的单 404；SVG、HTML 415；CDN 取不到 502", async () => {
  const d = getDb();
  const ins = d.prepare(
    `INSERT INTO bank_tx_pending (company_id, tx_id, tx_type, amount, tx_time, state, platform_status, attachment_url)
     VALUES (?, ?, 'DEPOSIT', 10, '2026-11-23 16:56:05', 'pending', 'PENDING', ?)`
  );
  ins.run("alpha", "G-OK", `${CDN}ok-a.png`);
  ins.run("alpha", "G-NONE", "");
  ins.run("alpha", "G-SVG", `${CDN}svg-a.svg`);
  ins.run("alpha", "G-HTML", `${CDN}html-a`);
  ins.run("alpha", "G-404", `${CDN}missing.jpg`);
  ins.run("beta", "G-BETA", `${CDN}ok-beta.png`);

  const okRes = await getReceipt("G-OK");
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers.get("content-type"), "image/png");
  assert.match(okRes.headers.get("cache-control") || "", /private/);
  assert.deepEqual(Buffer.from(await okRes.arrayBuffer()), PNG);

  assert.equal((await getReceipt("G-NONE")).status, 404);
  assert.equal((await getReceipt("G-BETA")).status, 404, "别家的单号不能拿到别家的单据");
  assert.equal((await getReceipt("NO-SUCH")).status, 404);
  assert.equal((await getReceipt("G-SVG")).status, 415, "SVG 能带脚本，不能当单据回");
  assert.equal((await getReceipt("G-HTML")).status, 415);
  assert.equal((await getReceipt("G-404")).status, 502);
  assert.ok(!cdnCalls.some((u) => u.includes("beta")), "别家的单据连 CDN 都不该去取");
});

test("单据地址：只认 http(s)，不认账号密码、本机 / 内网字面地址", () => {
  assert.equal(receiptUrlOf(`${CDN}a.jpg`), `${CDN}a.jpg`);
  assert.equal(receiptUrlOf(""), "");
  assert.equal(receiptUrlOf("not a url"), "");
  assert.equal(receiptUrlOf("file:///etc/passwd"), "");
  assert.equal(receiptUrlOf("javascript:alert(1)"), "");
  assert.equal(receiptUrlOf("https://user:pw@cdn.example.test/a.jpg"), "");
  for (const host of ["localhost", "127.0.0.1", "10.0.0.5", "192.168.1.2", "172.16.0.1", "169.254.169.254", "[::1]"]) {
    assert.equal(receiptUrlOf(`http://${host}/a.jpg`), "", host);
  }
  assert.equal(receiptUrlOf("https://fcbank.example.test/a.jpg"), "https://fcbank.example.test/a.jpg", "fc 开头的域名不是 IPv6 内网");
});

test("单据太大 413（按声明长度和实际长度各拦一次）", async () => {
  const big = (declared) => async () =>
    new Response(Buffer.alloc(32), { status: 200, headers: { "content-type": "image/jpeg", ...(declared ? { "content-length": String(declared) } : {}) } });
  await assert.rejects(fetchReceipt(`${CDN}x.jpg`, { fetchImpl: big(10 ** 9), maxBytes: 16 }), (e) => e.status === 413);
  await assert.rejects(fetchReceipt(`${CDN}x.jpg`, { fetchImpl: big(0), maxBytes: 16 }), (e) => e.status === 413);
  const r = await fetchReceipt(`${CDN}x.jpg`, { fetchImpl: big(0), maxBytes: 64 });
  assert.equal(r.contentType, "image/jpeg");
});

test("CSP 放行 blob: 图片（缩略图是 fetch 回来的 blob），脚本仍只认 'self'", () => {
  assert.match(CONTENT_SECURITY_POLICY, /img-src 'self' data: blob:/);
  assert.match(CONTENT_SECURITY_POLICY, /script-src 'self'(;|$)/);
});
