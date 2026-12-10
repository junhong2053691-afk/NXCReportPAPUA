// 接单 / OCR 提速（2026-12-08，CONTEXT.md「接单区推送」）。守着的规矩：
// - 入队 / 换图 / 盘方状态变 → lib/pendingEvents.js 通知；同一家公司同一个 tick 合并成一次、绝不同步回调（调用方常在事务里）；
// - 推送流 GET /api/banks/pending-stream 只推指纹、不推单据数据；只推给本公司；到点主动断开（页面重连、重新过鉴权）；
// - 单据图按地址缓存：OCR 和缩略图共用一次下载，同时要的共用一个请求，失败不缓存；
// - OCR 循环被叫醒就马上跑，正在跑时被叫醒就跑完马上再来一轮；
// - 接单线不等「谁不见了」的补查：补查另起一条，慢了也不拖住下一张新单。
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const projectRoot = path.join(__dirname, "..", "..");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "intake-push-"));
process.env.TRADER_DB = path.join(tmpDir, "trader.db");
process.env.TRADER_CONFIG = path.join(projectRoot, "config.example.json");
process.env.TRADER_STATE_DIR = tmpDir;

const express = require("express");
const { getDb } = require("../db/init");
const banksRouter = require("../routes/banks");
const { enqueuePendingTx } = require("../lib/bankApply");
const { notifyPendingChanged, onPendingChanged } = require("../lib/pendingEvents");
const { createPendingStreamHub } = require("../lib/pendingStream");
const { fetchReceipt, clearReceiptCache } = require("../lib/pendingReceipt");
const { createOcrLoop } = require("../services/slipOcr");
const { runPendingIntake } = require("../services/sync");
const { resetPlatformPendingState } = require("../lib/platformPending");

const API_URL = "https://platform.example.test/api/v1/index.php";
const CDN = "https://static.cdn.example.test/media/";
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

const realFetch = globalThis.fetch;
let cdnCalls = [];
let cdnGate = null;
let platformHandler = null;
globalThis.fetch = async (url, opts) => {
  const u = String(url);
  if (u.startsWith(CDN)) {
    cdnCalls.push(u);
    if (cdnGate) await cdnGate;
    if (u.slice(CDN.length).startsWith("ok")) return new Response(PNG, { status: 200, headers: { "content-type": "image/png" } });
    return new Response("nope", { status: 404 });
  }
  if (u.startsWith(API_URL)) {
    const call = Object.fromEntries([...opts.body.entries()]);
    if (!platformHandler) throw new Error("unexpected platform call: " + call.module);
    return platformHandler(call);
  }
  return realFetch(url, opts);
};
const ok = (data = {}) => new Response(JSON.stringify({ status: "SUCCESS", data }), { status: 200 });
const tick = () => new Promise((r) => setImmediate(r));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let server;
let base;
let activeCompany = "alpha";

test.before(async () => {
  const d = getDb();
  d.prepare(
    `INSERT OR REPLACE INTO companies (id, name, api_url, access_id, access_token, merchant_id, enabled, sort_order, platform_writeback)
     VALUES ('alpha', 'Alpha', ?, '42', ?, '7', 1, 1, 1)`
  ).run(API_URL, "a".repeat(64));
  d.prepare("INSERT OR REPLACE INTO companies (id, name, enabled, sort_order) VALUES ('beta', 'Beta', 1, 2)").run();
  const app = express();
  app.use((req, _res, next) => {
    req.session = { user: { id: 1, username: "ops", name: "Ops", role: "operator" }, companyId: activeCompany };
    req.companyId = activeCompany;
    next();
  });
  app.use("/api/banks", banksRouter);
  server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => {
  globalThis.fetch = realFetch;
  server?.closeAllConnections?.();
  server?.close();
  getDb().close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// 读推送流：把收到的 SSE 块逐个交给 onBlock；返回 { stop, done }。
function openStream(url) {
  const ctl = new AbortController();
  const blocks = [];
  let waiters = [];
  const done = realFetch(url, { signal: ctl.signal }).then(async (res) => {
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { value, done: end } = await reader.read();
      if (end) break;
      buf += dec.decode(value, { stream: true });
      let cut;
      while ((cut = buf.indexOf("\n\n")) >= 0) {
        blocks.push(buf.slice(0, cut));
        buf = buf.slice(cut + 2);
        waiters.forEach((w) => w());
        waiters = [];
      }
    }
    return res;
  }).catch((e) => (e.name === "AbortError" ? null : Promise.reject(e)));
  const events = () => blocks.filter((b) => /^event: pending$/m.test(b)).map((b) => JSON.parse(b.match(/^data: (.*)$/m)[1]));
  async function waitFor(pred, ms = 2000) {
    const until = Date.now() + ms;
    while (!pred(events())) {
      if (Date.now() > until) throw new Error("timed out; got " + JSON.stringify(events()));
      await new Promise((r) => {
        waiters.push(r);
        setTimeout(r, 50);
      });
    }
    return events();
  }
  return { stop: () => ctl.abort(), done, events, waitFor };
}

test("通知：同一家公司同一个 tick 合并成一次，而且不同步回调", async () => {
  const got = [];
  const off = onPendingChanged((cid, reasons) => got.push([cid, reasons.sort()]));
  notifyPendingChanged("alpha", "enqueued");
  notifyPendingChanged("alpha", "ocr");
  notifyPendingChanged("beta", "status");
  assert.equal(got.length, 0, "绝不在调用方（可能在事务里）同步回调");
  await tick();
  off();
  assert.deepEqual(got, [["alpha", ["enqueued", "ocr"]], ["beta", ["status"]]]);
});

test("入队：新单、换图才通知；没变化不通知", async () => {
  const got = [];
  const off = onPendingChanged((cid, reasons) => got.push(reasons));
  const tx = (extra) => ({ id: "N-1", type: "DEPOSIT", amount: 10, status: "PENDING", created_at: "2026-12-08T01:00:00+00:00", ...extra });
  enqueuePendingTx(getDb(), "alpha", [tx({ attachment_url: `${CDN}ok-n1.png` })]);
  await tick();
  assert.deepEqual(got.splice(0), [["enqueued"]]);
  enqueuePendingTx(getDb(), "alpha", [tx({ attachment_url: `${CDN}ok-n1.png` })]);
  await tick();
  assert.deepEqual(got.splice(0), [], "同一张单再来一次、什么都没变，不通知");
  enqueuePendingTx(getDb(), "alpha", [tx({ attachment_url: `${CDN}ok-n1b.png` })]);
  await tick();
  assert.deepEqual(got.splice(0), [["updated"]], "客户换了单据图");
  off();
});

test("推送流：连上先推一次指纹；本公司来新单马上再推；只推指纹不推数据", async () => {
  activeCompany = "alpha";
  const s = openStream(`${base}/api/banks/pending-stream`);
  const first = await s.waitFor((ev) => ev.length >= 1);
  assert.equal(Object.keys(first[0]).join(","), "sig", "只带指纹");
  enqueuePendingTx(getDb(), "alpha", [{ id: "N-2", type: "DEPOSIT", amount: 20, status: "PENDING", created_at: "2026-12-08T01:00:00+00:00" }]);
  const t0 = Date.now();
  const ev = await s.waitFor((e) => e.length >= 2);
  assert.ok(Date.now() - t0 < 900, "靠通知立刻推，不用等 1 秒巡检");
  assert.notEqual(ev[1].sig, ev[0].sig);
  assert.match(ev[1].sig, /^\d+:/);
  s.stop();
  await s.done;
});

test("推送流：别家的单不推给我；指纹没变不重复推", async () => {
  const hub = createPendingStreamHub({ signatureOf: (cid) => sigs[cid], scanMs: 20 });
  const sigs = { alpha: "a1", beta: "b1" };
  const app = express();
  app.get("/s/:cid", (req, res) => hub.attach(req, res, req.params.cid));
  const srv = await new Promise((r) => {
    const x = app.listen(0, "127.0.0.1", () => r(x));
  });
  const url = (cid) => `http://127.0.0.1:${srv.address().port}/s/${cid}`;
  const a = openStream(url("alpha"));
  await a.waitFor((e) => e.length === 1);
  sigs.beta = "b2";
  notifyPendingChanged("beta", "enqueued");
  await sleep(80);
  assert.deepEqual(a.events(), [{ sig: "a1" }], "beta 的变化不推给 alpha，alpha 自己没变也不重复推");
  sigs.alpha = "a2"; // 没有通知：靠巡检发现（例如别人在另一个标签页审批了）
  await a.waitFor((e) => e.length === 2);
  assert.deepEqual(a.events()[1], { sig: "a2" });
  a.stop();
  await a.done;
  await sleep(20);
  assert.equal(hub.clientCount(), 0, "断开就清掉");
  srv.closeAllConnections?.();
  srv.close();
});

test("推送流：到点服务端主动断开（页面重连时重新过鉴权）", async () => {
  const hub = createPendingStreamHub({ signatureOf: () => "x", maxLifetimeMs: 60, heartbeatMs: 20 });
  const app = express();
  app.get("/s", (req, res) => hub.attach(req, res, "alpha"));
  const srv = await new Promise((r) => {
    const x = app.listen(0, "127.0.0.1", () => r(x));
  });
  const s = openStream(`http://127.0.0.1:${srv.address().port}/s`);
  const res = await s.done; // 自己结束，不是被我们 abort
  assert.equal(res.headers.get("content-type"), "text/event-stream; charset=utf-8");
  assert.match(res.headers.get("cache-control"), /no-transform/);
  assert.equal(hub.clientCount(), 0);
  srv.close();
});

test("单据图缓存：OCR 和缩略图共用一次下载；同时要的共用一个请求；失败不缓存", async () => {
  clearReceiptCache();
  cdnCalls = [];
  let release;
  cdnGate = new Promise((r) => (release = r));
  const both = Promise.all([fetchReceipt(`${CDN}ok-c1.png`), fetchReceipt(`${CDN}ok-c1.png`)]);
  await tick();
  release();
  cdnGate = null;
  const [a, b] = await both;
  assert.deepEqual(a.body, PNG);
  assert.deepEqual(b.body, PNG);
  assert.equal(cdnCalls.length, 1, "同时两个人要，只下载一次");
  await fetchReceipt(`${CDN}ok-c1.png`);
  assert.equal(cdnCalls.length, 1, "再要一次走缓存");
  await assert.rejects(fetchReceipt(`${CDN}ok-c1.png`, { maxBytes: 4 }), (e) => e.status === 413, "缓存里的图也照样按大小拦");

  await assert.rejects(fetchReceipt(`${CDN}missing.png`), (e) => e.status === 502);
  await assert.rejects(fetchReceipt(`${CDN}missing.png`), (e) => e.status === 502);
  assert.equal(cdnCalls.length, 3, "失败不缓存，下次照样重取");
});

test("OCR 循环：被叫醒就马上跑；跑的时候被叫醒，跑完马上再来一轮", async () => {
  let runs = 0;
  let gate = null;
  const loop = createOcrLoop(async () => {
    runs += 1;
    if (gate) await gate;
    return 0;
  }, { idleMs: 60 * 1000 });
  loop.start();
  await sleep(10);
  assert.equal(runs, 1, "启动先跑一轮");
  loop.kick();
  await sleep(10);
  assert.equal(runs, 2, "空闲时叫醒马上跑，不等 idleMs");
  let release;
  gate = new Promise((r) => (release = r));
  loop.kick();
  await sleep(10);
  assert.equal(runs, 3);
  loop.kick(); // 正在跑
  gate = null;
  release();
  await sleep(10);
  assert.equal(runs, 4, "跑的时候来了新单，跑完马上补一轮");
  await sleep(30);
  assert.equal(runs, 4, "之后歇着等 idleMs");
  loop.stop();
});

test("接单线不等补查：补查卡住时 runPendingIntake 照样马上返回，下一轮照样拉新单", async () => {
  resetPlatformPendingState();
  const d = getDb();
  d.prepare(
    `INSERT INTO bank_tx_pending (company_id, tx_id, tx_type, amount, username, name, tx_time, state, platform_status)
     VALUES ('alpha', 'GONE-1', 'DEPOSIT', 5, 'u', 'U', '2026-12-08 09:00:00', 'pending', 'PENDING')`
  ).run();
  let releaseLookup;
  const lookupGate = new Promise((r) => (releaseLookup = r));
  let listCalls = 0;
  let lookups = 0;
  platformHandler = async (call) => {
    if (call.transactionId) {
      lookups += 1;
      await lookupGate;
      return ok({ transactions: [{ id: call.transactionId, status: "PENDING" }], totalPage: 1 });
    }
    listCalls += 1;
    return ok({ transactions: [], totalPage: 1 });
  };
  const first = await runPendingIntake({ companyId: "alpha" });
  assert.ok(first.reconciling, "这一轮排了补查");
  await sleep(10);
  assert.equal(lookups, 1, "补查已经在跑（卡在盘方）");
  const second = await runPendingIntake({ companyId: "alpha" });
  assert.equal(listCalls, 2, "补查还没完，下一轮照样去拉 PENDING 列表");
  assert.equal(second.reconciling, undefined, "同一家公司同时只跑一条补查");
  releaseLookup();
  const out = await first.reconciling;
  assert.ok(out.checked >= 1, "补查跑完（前面测试留下的待审单也会一起查）");
  assert.equal(out.checked, lookups, "补查一张一张来，不并发打盘方");
  platformHandler = null;
});
