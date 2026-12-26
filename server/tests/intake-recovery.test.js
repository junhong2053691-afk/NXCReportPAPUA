// 接单线断线与恢复（lib/intakeHealth.js、scheduler.js、sync.js，2026-12-26）。守着的规矩：
// - 一个卡死的请求几秒就放弃，不在 apiCall 里反复重试；盘方真的变慢才放宽；
// - 断网每 1～3 秒试一次；Invalid Access 不许这么密（可能延长 IP 封禁）；
// - 10 秒没成功过就算断线，正卡着没报错也算；
// - 盘方每页只给 10 条也要拉得全；
// - 断线跨过午夜：恢复后第一轮快线从昨天拉起，新公司不翻老单。
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const projectRoot = path.join(__dirname, "..", "..");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "intake-recovery-"));
process.env.TRADER_DB = path.join(tmpDir, "trader.db");
process.env.TRADER_CONFIG = path.join(projectRoot, "config.example.json");
process.env.TRADER_STATE_DIR = tmpDir;

const { getDb } = require("../db/init");
const { runPendingIntake, syncTransactions } = require("../services/sync");
const { todayKey, shiftDateKey, localMidnightUtc } = require("../lib/dates");
const health = require("../lib/intakeHealth");
const { startScheduler, stopScheduler } = require("../scheduler");

const API_URL = "https://platform.example.test/api/v1/index.php";
let handler = null;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  if (!String(url).startsWith(API_URL)) throw new Error("unexpected " + url);
  return handler(Object.fromEntries(opts.body.entries()), opts.signal);
};
const ok = (data) => new Response(JSON.stringify({ status: "SUCCESS", data }), { status: 200 });
const bad = (message) => new Response(JSON.stringify({ status: "ERROR", data: { message } }), { status: 200 });
const hang = (signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
const order = (id, status = "PENDING", at = new Date().toISOString()) => ({
  id, type: "DEPOSIT", cash: 50, status, createdDateTime: at, user: { id: "1", username: "u" }, details: "{}",
});
const queued = () => getDb().prepare("SELECT tx_id FROM bank_tx_pending WHERE company_id = 'alpha' ORDER BY tx_id").all().map((r) => r.tx_id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test.before(() => {
  getDb().prepare(
    `INSERT OR REPLACE INTO companies (id, name, api_url, access_id, access_token, merchant_id, enabled, sort_order, platform_writeback)
     VALUES ('alpha', 'Alpha', ?, '42', ?, '7', 1, 1, 1)`
  ).run(API_URL, "a".repeat(64));
});
test.beforeEach(() => {
  health.resetIntakeHealth();
  getDb().prepare("DELETE FROM bank_tx_pending").run();
});
test.after(() => {
  globalThis.fetch = realFetch;
  getDb().close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("请求卡死：到时限就放弃，只打一次；下一轮照样能拉到单", async () => {
  let calls = 0;
  handler = (_c, signal) => (++calls === 1 ? hang(signal) : ok({ transactions: [order("A-1")], totalPage: 1 }));
  const t0 = Date.now();
  await assert.rejects(runPendingIntake({ companyId: "alpha", api: { timeoutMs: 80, maxAttempts: 1 } }), /timeout after 80ms/);
  assert.ok(Date.now() - t0 < 1000);
  assert.equal(calls, 1);
  await runPendingIntake({ companyId: "alpha", api: { timeoutMs: 80, maxAttempts: 1 } });
  assert.deepEqual(queued(), ["A-1"]);
});

test("偶尔一个请求慢：补发一个，先回的算数；平时快、快速失败、盘方本来就慢都不补发", async () => {
  let calls = 0;
  const page = () => ok({ transactions: [order("HEDGE-1")], totalPage: 1 });
  const run = (api) => runPendingIntake({ companyId: "alpha", api: { timeoutMs: 3000, maxAttempts: 1, hedgeMs: 60, ...api } });
  handler = (_c, signal) => (++calls === 1 ? hang(signal) : page());
  const t0 = Date.now();
  await run();
  assert.ok(Date.now() - t0 < 1000);
  assert.equal(calls, 2);
  assert.deepEqual(queued(), ["HEDGE-1"]);
  handler = () => (calls++, page());
  calls = 0;
  await run();
  assert.equal(calls, 1);
  handler = () => (calls++, new Response("x", { status: 502 }));
  calls = 0;
  await assert.rejects(run(), /HTTP 502/);
  assert.equal(calls, 1);
  handler = (_c, signal) => (calls++, hang(signal));
  calls = 0;
  await assert.rejects(run({ timeoutMs: 200 }), /timeout after 200ms/);
  assert.equal(calls, 2, "两个都卡死也只到时限为止");

  assert.equal(health.intakeApiOptions("alpha").hedgeMs, 1000);
  health.intakeSucceeded("alpha", { tookMs: 1500 });
  assert.equal(health.intakeApiOptions("alpha").hedgeMs, 0, "盘方本来就慢");
  health.intakeSucceeded("alpha", { tookMs: 100 });
  health.intakeFailed("alpha", new Error("x network error: fetch failed"));
  assert.equal(health.intakeApiOptions("alpha").hedgeMs, 0, "刚失败过");
});

test("502 / 坏 JSON / 限流：接单线都马上回来，不在里面等着重试", async () => {
  for (const reply of [() => new Response("x", { status: 502 }), () => new Response("<html>"), () => bad("Too many requests")]) {
    let calls = 0;
    handler = () => (calls++, reply());
    const t0 = Date.now();
    await assert.rejects(runPendingIntake({ companyId: "alpha", api: health.intakeApiOptions("alpha") }));
    assert.equal(calls, 1);
    assert.ok(Date.now() - t0 < 400);
  }
});

test("重试节奏：断网 1、2、3、3 秒；拒绝访问 15 秒、1 分钟、5 分钟；换断法重新来；恢复清零", () => {
  const net = new Error("x network error: fetch failed");
  const denied = Object.assign(new Error("Invalid Access"), { code: "ACCESS_DENIED" });
  const delays = (err, n) => Array.from({ length: n }, () => health.intakeFailed("alpha", err));
  assert.deepEqual(delays(net, 4), [1000, 2000, 3000, 3000]);
  assert.deepEqual(delays(denied, 4), [15000, 60000, 300000, 300000]);
  assert.ok(health.intakeSucceeded("alpha") > 0, "返回这段断线从什么时候开始");
  assert.equal(health.intakeSucceeded("alpha"), 0);
  assert.deepEqual(delays(net, 1), [1000]);
});

test("盘方真的变慢：连着 3 次超时放宽到 10 秒，等它快回来才收紧", () => {
  const slow = new Error("x network error: timeout after 4000ms");
  assert.equal(health.intakeApiOptions("alpha").timeoutMs, 4000);
  for (let i = 0; i < 3; i++) health.intakeFailed("alpha", slow);
  assert.equal(health.intakeApiOptions("alpha").timeoutMs, 10000);
  health.intakeSucceeded("alpha", { tookMs: 6000 });
  assert.equal(health.intakeApiOptions("alpha").timeoutMs, 10000, "还是慢，别收紧");
  health.intakeSucceeded("alpha", { tookMs: 100 });
  assert.equal(health.intakeApiOptions("alpha").timeoutMs, 4000);
});

test("健康状态：10 秒没成功过就算断，正卡着没报错也算；没跑接单线的公司没有状态", () => {
  assert.equal(health.intakeStatus("alpha"), null);
  health.intakeStarted("alpha", 1000);
  assert.equal(health.intakeStatus("alpha", 10999).down, false);
  assert.deepEqual(health.intakeStatus("alpha", 13500), { down: true, down_seconds: 12, kind: "network" });
  health.intakeFailed("alpha", Object.assign(new Error("no"), { code: "ACCESS_DENIED" }), 13600);
  assert.equal(health.intakeStatus("alpha", 14000).kind, "denied");
  health.intakeSucceeded("alpha", { now: 15000 });
  assert.deepEqual(health.intakeStatus("alpha", 16000), { down: false, down_seconds: 0, kind: "" });
});

test("盘方每页只给 10 条、积压 400 张：每轮只看头尾几页，后台清点全拉到，新单在头在尾都马上进来", async () => {
  const all = Array.from({ length: 400 }, (_, i) => order("P-" + String(i).padStart(3, "0")));
  let active = 0;
  let peak = 0;
  handler = async (call) => {
    peak = Math.max(peak, ++active);
    await sleep(3);
    active--;
    const i = Number(call.pageIndex);
    calls++;
    return ok({ transactions: all.slice(i * 10, i * 10 + 10), totalPage: Math.ceil(all.length / 10) });
  };
  let calls = 0;
  const round = () => runPendingIntake({ companyId: "alpha", api: { timeoutMs: 1000, maxAttempts: 1 } });
  const res = await round();
  assert.equal(res.headOnly, true);
  const sweep = await res.sweeping;
  assert.equal(sweep.complete, true);
  assert.equal(sweep.seen, 400);
  assert.equal(queued().length, 400);
  assert.ok(peak <= 6, "并行 " + peak);
  // 之后每轮只要头尾两页；清点 5 秒内不重复。
  calls = 0;
  all.unshift(order("NEW-HEAD"));
  all.push(order("NEW-TAIL"));
  const next = await round();
  assert.equal(next.sweeping, null);
  assert.equal(next.added, 2);
  assert.ok(calls <= 4, "请求数 " + calls);
  assert.ok(queued().includes("NEW-HEAD") && queued().includes("NEW-TAIL"));
});

test("盘方每页只给 10 条、一轮之间来了 90 张新单：这一轮就全进来，不用等后台清点", async () => {
  const all = Array.from({ length: 200 }, (_, i) => order("B-" + i));
  handler = (call) => {
    const i = Number(call.pageIndex);
    return ok({ transactions: all.slice(i * 10, i * 10 + 10), totalPage: Math.ceil(all.length / 10) });
  };
  const round = () => runPendingIntake({ companyId: "alpha", api: { timeoutMs: 1000, maxAttempts: 1 } });
  await (await round()).sweeping;
  while (queued().length < 200) await round();
  all.unshift(...Array.from({ length: 90 }, (_, i) => order("NEW-" + i)));
  const res = await round();
  assert.equal(res.added, 90);
});

test("scheduler：断网几秒后恢复，接单线自己接回来并补上断线期间的单", async () => {
  let down = true;
  handler = (call) => {
    if (down) throw new TypeError("fetch failed");
    if (call.status === "PENDING") return ok({ transactions: [order("S-1"), order("S-2")], totalPage: 1 });
    return ok({ transactions: [], users: [], totalPage: 1 });
  };
  startScheduler({ pendingIntakeIntervalSeconds: 1 });
  try {
    await sleep(3500);
    assert.deepEqual(queued(), []);
    down = false;
    const t0 = Date.now();
    while (queued().length < 2 && Date.now() - t0 < 6000) await sleep(50);
    assert.deepEqual(queued(), ["S-1", "S-2"]);
    assert.ok(Date.now() - t0 < 5000, "恢复后 5 秒内接回，实际 " + (Date.now() - t0));
  } finally {
    stopScheduler();
    await sleep(200);
  }
});

test("盘方卡死期间下单又审完的单：接单线接回就补进来，不等还卡着的快线", async () => {
  let down = true;
  handler = (call, signal) => {
    if (down) return hang(signal);
    if (call.status === "PENDING") return ok({ transactions: [], totalPage: 1 });
    if (call.type === "DEPOSIT") return ok({ transactions: [order("H-1", "COMPLETED")], totalPage: 1 });
    return ok({ transactions: [], users: [], totalPage: 1 });
  };
  startScheduler({ pendingIntakeIntervalSeconds: 1 });
  try {
    await sleep(4500); // 第一个请求 4 秒超时；快线的还要再卡 20 秒
    down = false;
    const t0 = Date.now();
    while (!queued().length && Date.now() - t0 < 8000) await sleep(50);
    assert.deepEqual(queued(), ["H-1"]);
    assert.ok(Date.now() - t0 < 7000, "实际 " + (Date.now() - t0));
  } finally {
    stopScheduler();
    await sleep(200);
  }
});

test("断线跨过午夜：恢复后第一轮从昨天拉起；平时、新公司只拉今天", async () => {
  const today = todayKey();
  const yesterday = shiftDateKey(today, -1);
  const lateLastNight = new Date(Date.parse(localMidnightUtc(today).replace(" ", "T") + "Z") - 60 * 1000).toISOString();
  const starts = new Set();
  handler = (call) => {
    starts.add(call.sDate);
    return ok({ transactions: call.type === "DEPOSIT" && call.sDate.startsWith(yesterday) ? [order("M-1", "COMPLETED", lateLastNight)] : [], totalPage: 1 });
  };
  const run = async (lastFullDayTxSyncAt) => {
    starts.clear();
    await syncTransactions(getDb(), { quick: true, companyId: "alpha", txTypes: ["DEPOSIT"], delayMs: 0, state: { lastFullDayTxSyncAt } });
    return [...starts];
  };
  assert.deepEqual(await run(new Date().toISOString()), [today + " 00:00:00"]);
  assert.deepEqual(await run(null), [today + " 00:00:00"], "新公司不翻老单");
  assert.deepEqual(queued(), []);
  assert.deepEqual(await run(lateLastNight), [yesterday + " 00:00:00"]);
  assert.deepEqual(queued(), ["M-1"], "昨晚断线期间在盘方完成的单补进接单区");
  assert.deepEqual(await run("2026-01-01T00:00:00Z"), [yesterday + " 00:00:00"], "停了很久也最多补到昨天");
});
