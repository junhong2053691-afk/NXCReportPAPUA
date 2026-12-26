// 高频接口的共用缓存（lib/readCache.js，2026-12-26 高峰压测）。守着的规矩：
// - 库没动过就不重算；动过任何一行（本连接或别的连接）马上重算——绝不能让人看到旧账；
// - 同一份结果只压缩一次；不收 gzip 的照样拿到原文；ETag 没变回 304；
// - getDb() 的语句缓存：同一条 SQL 只编译一次，项目里不许用会留状态的语句用法。
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const projectRoot = path.join(__dirname, "..", "..");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "read-cache-"));
process.env.TRADER_DB = path.join(tmpDir, "trader.db");
process.env.TRADER_CONFIG = path.join(projectRoot, "config.example.json");
process.env.TRADER_STATE_DIR = tmpDir;

const express = require("express");
const { getDb } = require("../db/init");
const banksRouter = require("../routes/banks");
const { pacedRead, PACE_MAX_MS, memoRead, sendSharedJson, MAX_AGE_MS } = require("../lib/readCache");
const { enqueuePendingTx } = require("../lib/bankApply");
const { SqliteSessionStore } = require("../lib/sessionStore");

let server;
let base;
let failNext = false;
test.before(async () => {
  const d = getDb();
  d.prepare("INSERT OR REPLACE INTO companies (id, name, enabled, sort_order) VALUES ('alpha', 'Alpha', 1, 1)").run();
  d.prepare("INSERT OR REPLACE INTO companies (id, name, enabled, sort_order) VALUES ('beta', 'Beta', 1, 2)").run();
  const app = express();
  app.use((req, _res, next) => {
    req.session = { user: { id: 1, username: "ops", name: "Ops", role: "operator" } };
    req.companyId = req.get("X-Company-Id") || "alpha";
    next();
  });
  app.get("/big", (req, res, next) => {
    sendSharedJson(req, res, d, "big", () => {
      if (failNext) throw new Error("boom");
      return { rows: Array.from({ length: 500 }, (_, i) => ({ i, name: "PNG ünïcode 单" })) };
    }).catch(next);
  });
  app.use("/api/banks", banksRouter);
  app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
  server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => {
  server.closeAllConnections();
  server.close();
  getDb().close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
const get = (url, headers = {}) => fetch(base + url, { headers });

test("库没动过不重算；本连接写一行就重算；同一行写成一样的值也算动过", () => {
  const d = getDb();
  let runs = 0;
  const read = () => memoRead(d, "k1", () => ++runs);
  assert.equal(read(), 1);
  assert.equal(read(), 1);
  d.prepare("UPDATE companies SET name = name WHERE id = 'alpha'").run();
  assert.equal(read(), 2);
  assert.equal(read(), 2);
});

test("别的连接（运维脚本）改了库也马上重算", () => {
  const d = getDb();
  let runs = 0;
  const read = () => memoRead(d, "k2", () => ++runs);
  read();
  const other = new (require("better-sqlite3"))(process.env.TRADER_DB);
  other.prepare("UPDATE companies SET name = 'Alpha 2' WHERE id = 'alpha'").run();
  other.close();
  assert.equal(read(), 2);
});

test("compute 自己写了库：下一次重算；到了兜底时限也重算", () => {
  const d = getDb();
  let runs = 0;
  let t = 1000;
  const read = (write) =>
    memoRead(d, "k3", () => {
      if (write) d.prepare("UPDATE companies SET sort_order = sort_order WHERE id = 'beta'").run();
      return ++runs;
    }, { now: () => t });
  read(true);
  assert.equal(read(false), 2);
  assert.equal(read(false), 2);
  t += MAX_AGE_MS;
  assert.equal(read(false), 3);
});

test("接单区列表：入队一张马上看得到，公司之间不串", async () => {
  const list = async (cid) => (await (await get("/api/banks/pending-tx", { "X-Company-Id": cid })).json()).rows.map((r) => r.tx_id);
  assert.deepEqual(await list("alpha"), []);
  await new Promise((r) => setTimeout(r, 260)); // 过了这一期（lib/intakeSnapshot.js）
  enqueuePendingTx(getDb(), "alpha", [{ id: "C-1", type: "DEPOSIT", amount: 20, status: "PENDING", created_at: "2026-12-08T01:00:00+00:00" }]);
  assert.deepEqual(await list("alpha"), ["C-1"]);
  assert.deepEqual(await list("beta"), []);
  const counts = async (cid) => (await (await get("/api/banks/pending-counts?lite=1", { "X-Company-Id": cid })).json()).pending_tx;
  assert.equal(await counts("alpha"), 1);
  assert.equal(await counts("beta"), 0);
});

test("同一期共用一份列表：后台改动最多晚 250 毫秒；员工自己一动手马上是新的", async () => {
  const { publishedSignature, listEpoch, markStaffWrite } = require("../lib/intakeSnapshot");
  const d = getDb();
  let sig = "3:a";
  const compute = () => sig;
  const touch = () => d.prepare("UPDATE companies SET name = name WHERE id = 'beta'").run();
  const t0 = Date.now();
  touch();
  assert.equal(publishedSignature(d, "zeta", compute, { now: t0 }), "3:a");
  const e1 = listEpoch(d, "zeta", compute);
  sig = "4:b";
  touch();
  assert.equal(publishedSignature(d, "zeta", compute, { now: t0 + 100 }), "3:a", "这一期还没到点");
  assert.equal(publishedSignature(d, "zeta", compute, { now: t0 + 260 }), "4:b");
  const e2 = listEpoch(d, "zeta", compute);
  assert.ok(e2 > e1, "指纹变了就是新的一期，列表重拼");
  markStaffWrite(d, "zeta");
  assert.ok(listEpoch(d, "zeta", compute) > e2, "指纹没变也另起一期");

  // 走接口：驳回一张，紧接着重拉不能再看到它。
  enqueuePendingTx(d, "alpha", ["R-1", "R-2"].map((id) => ({ id, type: "DEPOSIT", amount: 20, status: "COMPLETED", created_at: "2026-12-08T01:00:00+00:00" })));
  await new Promise((r) => setTimeout(r, 260));
  const ids = async () => (await (await get("/api/banks/pending-tx")).json()).rows.map((r) => r.tx_id);
  assert.ok((await ids()).includes("R-1"));
  const r = await fetch(base + "/api/banks/pending-tx/R-1/reject", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(r.status, 200);
  assert.ok(!(await ids()).includes("R-1"));
  assert.ok((await ids()).includes("R-2"));
});

test("压缩、不压缩拿到的内容一样；ETag 没变回 304；算出错走统一错误处理而不是吊着", async () => {
  const zipped = await get("/big");
  assert.equal(zipped.headers.get("content-encoding"), "gzip");
  assert.match(zipped.headers.get("vary"), /Accept-Encoding/);
  const plain = await get("/big", { "accept-encoding": "identity" });
  assert.equal(plain.headers.get("content-encoding"), null);
  assert.deepEqual(await zipped.json(), await plain.json());
  // fetch 自己带 If-None-Match 时会加 Cache-Control: no-cache，Express 就不回 304；浏览器正常请求不会，所以用 http 发。
  const again = await new Promise((resolve, reject) => {
    require("node:http").get(base + "/big", { headers: { "if-none-match": zipped.headers.get("etag") } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    }).on("error", reject);
  });
  assert.equal(again, 304);
  getDb().prepare("UPDATE companies SET name = name").run();
  failNext = true;
  assert.equal((await get("/big")).status, 500);
  failNext = false;
  assert.equal((await get("/big")).status, 200, "出错的结果不缓存");
});

test("getDb() 同一条 SQL 只编译一次；项目里没有会留状态的语句用法", () => {
  const d = getDb();
  assert.equal(d.prepare("SELECT 41 AS n"), d.prepare("SELECT 41 AS n"));
  const bad = [];
  const walk = (dir) => {
    for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, f.name);
      if (f.isDirectory()) {
        if (f.name !== "tests") walk(p);
      } else if (f.name.endsWith(".js") && /\.(pluck|raw|iterate|expand|safeIntegers|setReadBigInts|setReturnArrays)\(/.test(fs.readFileSync(p, "utf8"))) bad.push(p);
    }
  };
  walk(path.join(projectRoot, "server"));
  assert.deepEqual(bad, [], "这些用法会改语句自己的状态，不能和别人共用同一条语句");
});

test("会话顺延一分钟只写一次库；改了内容照样立刻写；退出后重新算", () => {
  const store = new SqliteSessionStore(path.join(tmpDir, "s.db"));
  const done = (e) => assert.equal(e ?? null, null);
  const expires = () => store.db.prepare("SELECT expires AS e FROM sessions WHERE sid = 'a'").get()?.e;
  const at = (ms) => ({ cookie: { expires: new Date(ms).toISOString() }, user: { id: 1 } });
  const t0 = Date.now() + 3600e3;
  store.set("a", at(t0), done);
  store.touch("a", at(t0 + 1000), done);
  store.touch("a", at(t0 + 2000), done);
  assert.equal(expires(), t0 + 1000);
  store.set("a", at(t0 + 3000), done);
  assert.equal(expires(), t0 + 3000);
  store.destroy("a", done);
  assert.equal(expires(), undefined);
  store.close();
});

test("限速的读：离上次重算太近就等下一次，等的人共用一次，而且一定含等之前写的东西", async () => {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE t (n INTEGER); INSERT INTO t VALUES (0)");
  let runs = 0;
  const slow = () => {
    runs++;
    const until = performance.now() + 20;
    while (performance.now() < until);
    return db.prepare("SELECT MAX(n) AS n FROM t").get().n;
  };
  const read = () => pacedRead(db, "k", slow);
  assert.equal(await read(), 0);
  assert.equal(await read(), 0);
  assert.equal(runs, 1, "库没动过就不重算");
  const started = performance.now();
  const seen = [];
  for (let i = 1; i <= 10; i++) {
    db.prepare("INSERT INTO t VALUES (?)").run(i);
    seen.push(Promise.resolve(read()).then((v) => assert.ok(v >= i, "自己写的看得到")));
  }
  await Promise.all(seen);
  assert.equal(runs, 2, "十个人等的是同一次");
  assert.ok(performance.now() - started >= 100, "隔了一会才重算");
  assert.ok(performance.now() - started < PACE_MAX_MS + 500);
  await new Promise((r) => setTimeout(r, 250));
  db.prepare("INSERT INTO t VALUES (99)").run();
  assert.equal(await read(), 99);
  assert.equal(runs, 3, "隔够久了就马上算");
  db.close();
});
