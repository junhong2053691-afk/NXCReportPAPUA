#!/usr/bin/env node
// 极限压测：PAPUA 每秒 3～5 单（2026-12-09 用户要求「没有任何容错率」）。
//
//   node scripts/stress/run.js                       默认：稳态 3 分钟（每秒 3～5 单）+ 突发 30 秒（每秒 12 单）、8 个员工
//   node scripts/stress/run.js --profile=peak        PAPUA 及格标准（2026-12-26 用户定）：每秒 5 单 + 突发每秒 20 单 × 60 秒、15 个员工
//   node scripts/stress/run.js --minutes=10 --faults 加盘方零星故障（列表 502 / 慢 / 坏 JSON，回写回包丢失）
//   node scripts/stress/run.js --scenario=all        断线场景（见 SCENARIOS），也可以只跑几个：--scenario=refuse30,hang,kill
//   其他参数：--rate=5 --burst=12 --burst-seconds=30 --operators=8 --tabs=3 --port=3101 --mock-port=3199 --keep
//             --page-cap=10（盘方每页最多给几条）--cores=2（只给被测进程这么多逻辑核，模拟小 VPS）--cpu-prof（采稳态 40 秒的 CPU profile；带 --scenario 时采最后一个场景恢复 10 秒后的 40 秒，被测进程和脚本自己各一份）
//
// 及格线（LIMITS）：来单 → 员工页面看得到，稳态 p99 ≤ 3 秒、突发 p99 ≤ 5 秒、任何一单 ≤ 10 秒；没有人为断线时 0 次断开 / 500；
// 断线后按 SCENARIOS 里的时限接回、断线期间的单全部补回。压测脚本自己卡了就判这一轮作废（退出码 3），不算服务的错。
//
// 全部在本机、全部是假数据，**不碰真盘方、不碰真库**：
//   - 子进程（server-entry.js）在临时目录的新库上跑真的 server/index.js；
//   - 本进程当假盘方（Wallet External API 的三个模块 + 单据图 CDN），按节奏造单，模拟客户取消 / 盘方后台直接审 /
//     PROCESSING / 晚传单据 / 一图两用（同 REF 骗分）；
//   - N 个模拟员工登录后照接单区的用法审批 / 驳回，故意制造并发撞车（同一张单两人同时点、审批撞驳回、
//     同 REF 两张单同时审、同一户口两张提现同时审）；
//   - 进账登记（2026-12-25）：约七成充值的钱会被「登记员」登记（有的先登记、有的来单后才登记，偶尔两人同时登记同一笔、
//     偶尔打错金额），自动配对审批开着、单笔上限 AUTO_CLAIM_LIMIT，和员工抢着审同一张单；
//   - 每个员工 = 一个打开的交易页（推送流 + 2 / 5 / 8 秒几条轮询 + 缩略图，和 bank-ledger.js / app.js 同一个节奏），
//     另有 M 个只看不动的标签页；每一页都各自记「这张单第一次看到」的时刻，延迟按「单 × 页」统计。
// 跑完逐张对账（盘方真相 vs 本地库），任何一条不变量破了就退出码 1。报告摘要留在 scripts/stress/reports/（不进 git）。

const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const { spawn, execFileSync } = require("child_process");
const { Worker } = require("worker_threads");
const { monitorEventLoopDelay } = require("perf_hooks");

const ROOT = path.join(__dirname, "..", "..");
process.report.reportOnFatalError = true; // 偶发的原生崩溃（0xC0000409）留一份报告
process.report.directory = os.tmpdir();
process.on("exit", (code) => console.log(`[stress] 脚本自己退出，代码 ${code}`)); // 没有这一行 = 被外部强制结束或原生崩溃
const argv = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const m = a.match(/^--([^=]+)(?:=(.*))?$/);
    return m ? [m[1], m[2] === undefined ? true : m[2]] : [a, true];
  })
);
const PEAK = argv.profile === "peak";
const OPT = {
  profile: PEAK ? "peak" : "base",
  minutes: Number(argv.minutes ?? 3),
  rate: argv.rate != null ? Number(argv.rate) : PEAK ? 5 : null, // null = 每秒 3～5 随机
  burst: Number(argv.burst ?? (PEAK ? 20 : 12)),
  burstSeconds: Number(argv["burst-seconds"] ?? (PEAK ? 60 : 30)),
  operators: Number(argv.operators ?? (PEAK ? 15 : 8)),
  tabs: Number(argv.tabs ?? 3),
  port: Number(argv.port ?? 3101),
  mockPort: Number(argv["mock-port"] ?? 3199),
  faults: Boolean(argv.faults),
  scenario: argv.scenario ? String(argv.scenario) : "",
  pageCap: Number(argv["page-cap"] ?? 0),
  cores: Number(argv.cores ?? 0),
  cpuProf: Boolean(argv["cpu-prof"]),
  keep: Boolean(argv.keep),
  drainSeconds: Number(argv["drain-seconds"] ?? 420),
  ocrWorkers: argv["ocr-workers"] != null ? Number(argv["ocr-workers"]) : null, // 不给就用 config.json 的 slipOcrWorkers
};
// 限核时 os.cpus() 仍报整机核数，识别 worker 数要按限的核数算（和 services/slipOcr.js 的 defaultOcrWorkers 同一条式子）。
if (OPT.cores && !OPT.ocrWorkers) OPT.ocrWorkers = Math.min(OPT.cores, Math.max(2, Math.min(4, OPT.cores - 1)));
const LIMITS = { steadyP99: 3000, burstP99: 5000, max: 10000, harnessLagP99: 150 };
// 断线场景：affects = 哪一段断；seconds = 断多久；recover = 恢复后几秒内必须重新接上（接上 = 断线期间的单开始进来）。
const SCENARIOS = {
  refuse30: { label: "盘方断网 30 秒（拒绝连接）", affects: "platform", mode: "refuse", seconds: 30, recover: 5 },
  refuse300: { label: "盘方断网 5 分钟", affects: "platform", mode: "refuse", seconds: 300, recover: 5 },
  hang: { label: "盘方卡死不回 30 秒", affects: "platform", mode: "hang", seconds: 30, recover: 10 },
  e502: { label: "盘方连续 502", affects: "platform", mode: "e502", seconds: 30, recover: 5 },
  badjson: { label: "盘方回坏 JSON", affects: "platform", mode: "badjson", seconds: 30, recover: 5 },
  ratelimit: { label: "盘方限流", affects: "platform", mode: "ratelimit", seconds: 30, recover: 5 },
  // 拒绝访问刻意歇得久（频繁重试可能延长 IP 封禁）：第一次歇 15 秒。
  denied: { label: "盘方短暂 Invalid Access", affects: "platform", mode: "denied", seconds: 3, recover: 16 },
  kill: { label: "审批途中服务被强杀，2 秒后拉起", affects: "server", mode: "kill", seconds: 0, recover: 5 },
  browsers: { label: "全部浏览器同时断线重连", affects: "browser", mode: "browsers", seconds: 0, recover: 5 },
};
const scenarioNames = OPT.scenario === "all" ? ["refuse30", "hang", "e502", "badjson", "ratelimit", "denied", "kill", "browsers", "kill", "refuse300"] : OPT.scenario.split(",").filter(Boolean);
for (const n of scenarioNames) if (!SCENARIOS[n]) throw new Error("没有这个场景：" + n);
const CID = "papua";
const BASE = `http://127.0.0.1:${OPT.port}`;
const MOCK_URL = `http://127.0.0.1:${OPT.mockPort}/api/v1/index.php`;
const CDN = "https://cdn.stress.test/";

// ---- 隔离环境 -----------------------------------------------------------------
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "nxc-stress-"));
process.env.TRADER_DB = path.join(TMP, "stress-trader.db");
process.env.TRADER_CONFIG = path.join(TMP, "config.json");
process.env.TRADER_STATE_DIR = TMP;
process.env.TRADER_BACKUP_DIR = path.join(TMP, "backups");
{
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, "config.json"), "utf8"));
  cfg.port = OPT.port;
  cfg.platform = { apiUrl: "", accessId: "", accessToken: "" };
  cfg.admin = { username: "admin", password: "stress-pass-123", name: "admin" };
  if (OPT.ocrWorkers) cfg.slipOcrWorkers = OPT.ocrWorkers;
  fs.writeFileSync(process.env.TRADER_CONFIG, JSON.stringify(cfg, null, 2));
  const model = path.join(ROOT, "eng.traineddata");
  if (fs.existsSync(model)) fs.copyFileSync(model, path.join(TMP, "eng.traineddata"));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (a, b) => a + Math.random() * (b - a);
const randInt = (a, b) => Math.floor(rand(a, b + 1));
const chance = (p) => Math.random() < p;
const money = (n) => Math.round(n * 100) / 100;
const cents = (n) => Math.round(Number(n || 0) * 100);
const medianOf = (arr, q) => [...arr].sort((a, b) => a - b)[Math.floor(arr.length * q)] ?? null;
function pct(arr, p) {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]);
}
const stat = (arr) => ({ n: arr.length, p50: pct(arr, 50), p90: pct(arr, 90), p99: pct(arr, 99), max: arr.length ? Math.round(arr.reduce((a, b) => Math.max(a, b))) : null }); // 长跑有几十万个数，不能展开成参数

// ---- 断线窗口 ------------------------------------------------------------------
const windows = []; // { name, affects, start, end, recoverMs }
let platformMode = ""; // refuse / hang / e502 / badjson / ratelimit / denied，空 = 正常
const inWindow = (t, affects, graceMs = 0) => windows.some((w) => (!affects || w.affects === affects) && t >= w.start - 200 && t <= (w.end ?? Infinity) + graceMs);
/** 这张单的延迟是不是被人为断线影响（单独判，不算进平时的 p99）。 */
const touchedByOutage = (o) => windows.some((w) => o.createdAt >= w.start - 3000 && o.createdAt <= (w.end ?? Infinity) + w.recoverMs + 3000);

// ---- 渠道（真实路径建：POST /api/banks、整组设实时收款、admin 校正余额）----------------
const ACCOUNTS = [
  { key: "live1", bank_branch: "BSP968", account_name: "STRESS LIVE 1", account_number: "0001393052", seed: 800, live: true },
  { key: "live2", bank_branch: "BSP968", account_name: "STRESS LIVE 2", account_number: "0001393053", seed: 800, live: true },
  { key: "live3", bank_branch: "BSP968", account_name: "STRESS LIVE 3", account_number: "0001393054", seed: 800, live: true },
  { key: "payout", bank_branch: "BSP101", account_name: "STRESS PAYOUT", account_number: "0001400001", seed: 900, live: false },
];
const TRANSFER_FEE = 1.5;
const AUTO_CLAIM_LIMIT = 600;

// ---- 被测服务的库：先在本进程建表 + 插公司，再起子进程 ----------------------------------
function seedCompany() {
  const { getDb } = require(path.join(ROOT, "server", "db", "init.js"));
  const db = getDb();
  db.prepare(
    `INSERT OR REPLACE INTO companies (id, name, api_url, access_id, access_token, merchant_id, enabled, sort_order, platform_writeback)
     VALUES (?, 'PAPUA STRESS', ?, '42', ?, '7', 1, 1, 1)`
  ).run(CID, MOCK_URL, "a".repeat(64));
  db.close();
}

// ---- 假盘方 -------------------------------------------------------------------
const orders = new Map(); // id → order
const openOrders = new Set(); // 盘方还没结果的单，按下单先后
const completedByType = { DEPOSIT: [], WITHDRAW: [] };
let completedDirty = false;
const OPEN = new Set(["PENDING", "PROCESSING"]);
let nextOrderId = 910000000;
const usedRefs = [];
const mockStats = { list: 0, listPending: 0, lookup: 0, update: 0, updateApplied: 0, users: 0, cdn: 0, faults: {}, outageHits: {} };
const fault = (k) => (mockStats.faults[k] = (mockStats.faults[k] || 0) + 1);

function newRef() {
  let s = "26";
  while (s.length < 16) s += String(randInt(0, 9));
  return s;
}
function makeOrder(type, extra = {}) {
  const id = String(nextOrderId++);
  const n = orders.size;
  const amount = type === "DEPOSIT" ? money(chance(0.7) ? randInt(1, 40) * 25 : rand(10, 2000)) : money(chance(0.7) ? randInt(1, 16) * 25 : rand(10, 600));
  const acct = ACCOUNTS[randInt(0, 2)];
  const o = {
    id,
    type,
    amount,
    status: "PENDING",
    createdAt: Date.now(),
    user: { id: String(5000 + (n % 400)), username: "stress" + (n % 400), name: "Stress User " + (n % 400) },
    ref: type === "DEPOSIT" ? newRef() : "",
    account: acct.account_number,
    slipUrl: "",
    slipVersion: 1,
    updateCalls: 0,
    updateApplied: 0,
    slipFiles: 0,
    closedBy: "",
    history: [],
    ...extra,
  };
  if (type === "DEPOSIT" && !o.noSlip && !o.lateSlip) o.slipUrl = `${CDN}${id}-v1.png`;
  orders.set(id, o);
  openOrders.add(o);
  if (o.ref) usedRefs.push(o.ref);
  return o;
}
function setStatus(o, st, by) {
  o.history.push([Date.now(), o.status, st, by]);
  o.status = st;
  if (!OPEN.has(st)) {
    o.closedBy = by;
    o.closedAt = Date.now();
    openOrders.delete(o);
    if (st === "COMPLETED") {
      completedByType[o.type].push(o);
      completedDirty = true;
    }
  }
}
function scheduleFates(o) {
  if (chance(0.03)) setTimeout(() => o.status === "PENDING" && setStatus(o, "CANCELLED", "customer"), rand(3000, 25000));
  else if (chance(0.03)) setTimeout(() => o.status === "PENDING" && setStatus(o, "COMPLETED", "bo"), rand(3000, 25000));
  if (chance(0.02)) {
    setTimeout(() => {
      if (o.status !== "PENDING") return;
      setStatus(o, "PROCESSING", "bo-open");
      setTimeout(() => o.status === "PROCESSING" && setStatus(o, "PENDING", "bo-close"), rand(3000, 9000));
    }, rand(2000, 10000));
  }
  if (o.lateSlip) {
    setTimeout(() => {
      o.slipUrl = `${CDN}${o.id}-v1.png`;
    }, rand(2000, 8000));
  }
  if (o.type === "DEPOSIT" && o.slipUrl && chance(0.01)) {
    // 客户换了一张图（第二版单据）：REF 不变，地址变。
    setTimeout(() => {
      if (o.status !== "PENDING") return;
      o.slipVersion = 2;
      o.slipUrl = `${CDN}${o.id}-v2.png`;
    }, rand(3000, 10000));
  }
}
function toApi(o) {
  const details = { bank: "BSP", method: "BANK TRANSFER" };
  if (o.slipUrl) details.slip = o.slipUrl;
  return {
    id: o.id,
    type: o.type,
    cash: o.amount,
    amount: o.amount,
    status: o.status,
    createdDateTime: new Date(o.createdAt).toISOString(),
    processedDateTime: o.closedAt ? new Date(o.closedAt).toISOString() : "",
    user: o.user,
    details: JSON.stringify(details),
  };
}
function completedRows(type) {
  if (completedDirty) {
    for (const list of Object.values(completedByType)) list.sort((a, b) => b.createdAt - a.createdAt);
    completedDirty = false;
  }
  return type ? completedByType[type] || [] : [...completedByType.DEPOSIT, ...completedByType.WITHDRAW].sort((a, b) => b.createdAt - a.createdAt);
}
// 已完成的单不会再变：序列化一次就留着（一天的完成单每 6 秒要整份发一遍）。
const apiJson = (o) => (OPEN.has(o.status) ? JSON.stringify(toApi(o)) : (o.json ??= JSON.stringify(toApi(o))));
const okBody = (data) => JSON.stringify({ status: "SUCCESS", data });
const errBody = (message) => JSON.stringify({ status: "ERROR", data: { message } });

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks);
}

// 电脑忙不忙：另一个线程每半秒做一份固定的小活，看它比最快那次慢几倍。别的程序抢 CPU 时，服务的延迟也会跟着虚高。
// 另记「别的程序占了几个核」= 全机忙的核数 − 压测脚本 − 被测服务。限核的那几轮，抢的正好是同几个核时上面那份看不出来。
const machineSlowdown = [];
const otherBusyCores = [];
const busyMs = () => os.cpus().reduce((n, c) => n + c.times.user + c.times.sys + c.times.irq + c.times.nice, 0);
function startNoiseGauge() {
  let prev = { t: Date.now(), busy: busyMs(), own: process.cpuUsage() };
  const cpuTimer = setInterval(() => {
    const now = { t: Date.now(), busy: busyMs(), own: process.cpuUsage() };
    const span = now.t - prev.t;
    const own = (now.own.user + now.own.system - prev.own.user - prev.own.system) / 1000;
    const served = (childMetrics.at(-1)?.cpu_pct || 0) / 100;
    otherBusyCores.push(Math.max(0, Math.round(((now.busy - prev.busy - own) / span - served) * 10) / 10));
    prev = now;
  }, 5000);
  const w = new Worker(
    `const { parentPort } = require("worker_threads");
     setInterval(() => { const t = process.hrtime.bigint(); let x = 0; for (let i = 0; i < 4e6; i++) x = (x * 31 + i) | 0; parentPort.postMessage([Number(process.hrtime.bigint() - t) / 1e6, x]); }, 500);`,
    { eval: true }
  );
  const ms = [];
  w.on("message", ([t]) => ms.push(t));
  return () => {
    clearInterval(cpuTimer);
    w.terminate();
    const fastest = [...ms].sort((a, b) => a - b)[Math.floor(ms.length * 0.1)]; // 取第 10 百分位：最快那一次常是 JIT 的偶然
    machineSlowdown.push(...ms.slice(3).map((t) => Math.round((t / fastest) * 10) / 10));
  };
}
let renderer = null;
let renderSeq = 0;
const renderWaiting = new Map();
const slipCache = new Map(); // key → Promise<Buffer>
function initRender() {
  renderer = new Worker(path.join(__dirname, "render-worker.js"));
  return new Promise((resolve, reject) => {
    renderer.on("error", reject);
    renderer.on("message", (m) => {
      if (m.ready) return resolve();
      renderWaiting.get(m.id)?.(Buffer.from(m.png));
      renderWaiting.delete(m.id);
    });
  });
}
function renderPng(job) {
  const id = ++renderSeq;
  return new Promise((resolve) => {
    renderWaiting.set(id, resolve);
    renderer.postMessage({ id, ...job });
  });
}
function slipPng(o, version) {
  const key = o.id + ":" + version;
  if (!slipCache.has(key)) {
    slipCache.set(
      key,
      renderPng({ head: ["BSP"], text: `You have made a 3rd Party Transfer of PGK${o.amount.toFixed(2)} from XX424 to BSP ${o.account} Desc: ${o.user.username} Ref No: ${o.ref}` })
    );
    if (slipCache.size > 400) slipCache.delete(slipCache.keys().next().value);
  }
  return slipCache.get(key);
}
let payoutSlip = null;

let mockServer = null;
const heldSockets = new Set(); // 卡死模式里吊着不回的连接
function startMock() {
  const server = http.createServer(async (req, res) => {
    try {
      if (req.method === "GET" && req.url.startsWith("/cdn/")) {
        mockStats.cdn++;
        await sleep(rand(40, 120));
        const m = req.url.match(/^\/cdn\/(\d+)-v(\d)\.png$/);
        const o = m && orders.get(m[1]);
        if (OPT.faults && chance(0.01)) {
          fault("cdn500");
          res.writeHead(500).end("oops");
          return;
        }
        if (!o || !o.slipUrl) return res.writeHead(404).end();
        const png = await slipPng(o, Number(m[2]));
        res.writeHead(200, { "content-type": "image/png", "content-length": png.length }).end(png);
        return;
      }
      const buf = await readBody(req);
      const mode = platformMode;
      if (mode) mockStats.outageHits[mode] = (mockStats.outageHits[mode] || 0) + 1;
      if (mode === "e502") return res.writeHead(502).end("bad gateway");
      if (mode === "badjson") return res.writeHead(200).end("<html>maintenance</html>");
      if (mode === "ratelimit") return res.end(errBody("Too many requests"));
      if (mode === "denied") return res.end(errBody("Invalid Access!"));
      if (mode === "hang" && chance(0.5)) return void heldSockets.add(req.socket); // 请求没生效，也永远不回
      const form = await new Response(buf, { headers: { "content-type": req.headers["content-type"] || "" } }).formData();
      const call = {};
      const files = [];
      for (const [k, v] of form) {
        if (typeof v === "string") call[k] = v;
        else files.push(v);
      }
      if (call.accessId !== "42" || call.accessToken !== "a".repeat(64) || call.merchantId !== "7") {
        return res.end(errBody("Invalid Access!"));
      }
      await sleep(rand(60, 150));
      // 卡死的另一半：请求已经生效，回包永远不来（盘方改了、NXC 不知道）。
      const send = (body) => (mode === "hang" ? void heldSockets.add(req.socket) : reply(body));
      const reply = (body) => res.writeHead(200, { "content-type": "application/json" }).end(body);
      if (call.module === "/users/getAllUsers") {
        mockStats.users++;
        return send(okBody({ users: [], totalPage: 1 }));
      }
      if (call.module === "/transactions/getAllTransactions") {
        if (call.transactionId) {
          mockStats.lookup++;
          const o = orders.get(call.transactionId);
          return send(okBody({ transactions: o ? [toApi(o)] : [], totalPage: 1 }));
        }
        mockStats.list++;
        if (OPT.faults && chance(0.01)) {
          fault("list502");
          return res.writeHead(502).end("bad gateway");
        }
        if (OPT.faults && chance(0.005)) {
          fault("listBadJson");
          return send("<html>maintenance</html>");
        }
        if (OPT.faults && chance(0.01)) {
          fault("listSlow");
          await sleep(2500);
        }
        // sDate / eDate 是实例时区（Pacific/Port_Moresby，UTC+10，无夏令时）的墙上时间。
        const wall = (s) => (s ? Date.parse(String(s).replace(" ", "T") + "+10:00") : NaN);
        const from = wall(call.sDate);
        const to = wall(call.eDate);
        const inDay = (o) => (!Number.isFinite(from) || o.createdAt >= from) && (!Number.isFinite(to) || o.createdAt <= to + 999);
        const pendingList = String(call.status || "").toUpperCase() === "PENDING";
        let rows;
        if (pendingList) {
          mockStats.listPending++;
          rows = [...openOrders].filter((o) => o.status === "PENDING" && inDay(o)).reverse(); // 新的在前：翻页期间来新单会把旧单往后挤
        } else {
          // 不带 status：外部 API 只回 COMPLETED（文档行为）。
          rows = completedRows(String(call.type || "").toUpperCase()).filter(inDay);
        }
        const size = Math.max(1, Math.min(Number(call.pageSize || 200), OPT.pageCap || Infinity));
        const page = Math.max(0, Number(call.pageIndex || 0));
        const totalPage = Math.max(1, Math.ceil(rows.length / size));
        const sent = rows.slice(page * size, page * size + size);
        if (mode !== "hang") for (const o of sent) o.served = true;
        if (pendingList && mode !== "hang") for (const w of windows) if (w.end && !w.reconnectedAt && Date.now() >= w.end) w.reconnectedAt = Date.now();
        return send(`{"status":"SUCCESS","data":{"transactions":[${sent.map(apiJson).join(",")}],"totalPage":${totalPage}}}`);
      }
      if (call.module === "/transactions/update") {
        mockStats.update++;
        const o = orders.get(String(call.id || ""));
        if (!o) return send(errBody("Transaction not found"));
        o.updateCalls++;
        if (OPT.faults && chance(0.01)) {
          fault("updateBusy");
          return send(errBody("System busy, please try again"));
        }
        if (!OPEN.has(o.status)) return send(errBody("Transaction already processed"));
        const st = String(call.status || "").toUpperCase();
        if (st !== "COMPLETED" && st !== "REJECTED") return send(errBody("Invalid status"));
        setStatus(o, st, "nxc");
        o.updateApplied++;
        o.slipFiles = files.length;
        mockStats.updateApplied++;
        if (killOnNextUpdate && st === "COMPLETED") {
          // 最坏的时刻：盘方已经标完成，回包还没到 NXC，进程就没了。
          const go = killOnNextUpdate;
          killOnNextUpdate = null;
          go();
          req.socket.destroy();
          return;
        }
        if (OPT.faults && chance(0.03)) {
          fault("updateLostResponse"); // 盘方已经改了，回包丢了：NXC 必须按单号查真实状态
          req.socket.destroy();
          return;
        }
        return send(okBody({ id: o.id, status: st }));
      }
      return send(errBody("Unknown module " + call.module));
    } catch (e) {
      console.error("[mock] handler error", e);
      res.writeHead(500).end();
    }
  });
  mockServer = server;
  return new Promise((resolve) => server.listen(OPT.mockPort, "127.0.0.1", () => resolve(server)));
}
let killOnNextUpdate = null;
async function setPlatformMode(mode) {
  if (mode === "refuse") {
    const closed = new Promise((r) => mockServer.close(r));
    mockServer.closeAllConnections();
    await closed;
  } else if (platformMode === "refuse") {
    await new Promise((r) => mockServer.listen(OPT.mockPort, "127.0.0.1", r));
  }
  platformMode = mode === "refuse" ? "refuse" : mode;
  if (!mode) {
    // 恢复之后，之前吊着的连接照旧不回（真实的「半死」连接就是这样），30 秒后才断。
    const held = [...heldSockets];
    heldSockets.clear();
    setTimeout(() => held.forEach((s) => s.destroy()), 30000);
  }
}

// ---- 被测进程 -----------------------------------------------------------------
const serverLog = fs.createWriteStream(path.join(TMP, "server.log"));
const childMetrics = [];
const childIssues = new Map();
let childExited = null; // 计划外退出才记
let child = null;
let plannedKill = false;
function noteChildLine(line) {
  serverLog.write(line + "\n");
  if (line.startsWith("STRESS_METRIC ")) {
    try {
      childMetrics.push(JSON.parse(line.slice(14)));
    } catch {}
    return;
  }
  if (/STRESS_FATAL|error|Error|failed|TRUNCATED|warn|ROLLBACK|SQLITE|busy|locked|exception/i.test(line) && !/^\[sync\].*page \d+ \/ \d+/.test(line)) {
    const key = line.replace(/\d{6,}/g, "#").replace(/\d+(\.\d+)?/g, "N").slice(0, 200);
    childIssues.set(key, (childIssues.get(key) || 0) + 1);
  }
}
const CPU_PROF = OPT.cpuProf ? path.join(TMP, "server.cpuprofile") : "";
function startChild() {
  child = spawn(process.execPath, ["--expose-gc", "--report-on-fatalerror", "--report-uncaught-exception", `--report-directory=${TMP}`, path.join(__dirname, "server-entry.js")], {
    cwd: ROOT,
    env: { ...process.env, NODE_ENV: "development", STRESS_MOCK_PORT: String(OPT.mockPort), STRESS_CPU_PROF: CPU_PROF },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  // 正式机上只有它一个服务：比别的程序优先一点，免得被这台电脑上不相干的活拖慢。
  try {
    os.setPriority(child.pid, os.constants.priority.PRIORITY_ABOVE_NORMAL);
    os.setPriority(os.constants.priority.PRIORITY_ABOVE_NORMAL);
  } catch {}
  if (OPT.cores) {
    const mask = 2 ** OPT.cores - 1;
    if (process.platform === "win32") execFileSync("powershell.exe", ["-NoProfile", "-Command", `(Get-Process -Id ${child.pid}).ProcessorAffinity = ${mask}`]);
    else execFileSync("taskset", ["-apc", `0-${OPT.cores - 1}`, String(child.pid)]);
  }
  for (const stream of [child.stdout, child.stderr]) {
    let buf = "";
    stream.on("data", (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        noteChildLine(buf.slice(0, i).replace(/\r$/, ""));
        buf = buf.slice(i + 1);
      }
    });
  }
  child.on("exit", (code, sig) => {
    if (plannedKill || stopping) return;
    childExited = { code, sig, at: Date.now() };
    if (!stopping) console.error(`[stress] 被测进程中途退出：code ${code} signal ${sig}`);
  });
  return child;
}
async function waitUp() {
  for (let i = 0; i < 120; i++) {
    if (childExited) throw new Error("被测进程启动就退出了，看 " + path.join(TMP, "server.log"));
    try {
      const r = await fetch(BASE + "/login.html");
      if (r.status < 500) return;
    } catch {}
    await sleep(250);
  }
  throw new Error("被测进程 30 秒没起来");
}

// ---- HTTP 客户端（每个模拟员工 / 标签页一个 session）------------------------------
const httpStats = new Map(); // "METHOD path" → { n, codes:{}, ms:[] }
const unexpectedErrors = []; // 没有人为断线时的断开 / 500 / 503
function track(key, status, ms, cause = "") {
  const bad = status === "NETERR" || status === "STREAM_ERR" || status === 500 || status === 503;
  // 服务被强杀前后 20 秒内发出的请求断开是预期的；收尾时脚本自己掐断的不算。
  if (bad && !stopping && !inWindow(Date.now(), "server", 20000) && !inWindow(Date.now() - ms, "server", 20000)) {
    unexpectedErrors.push({ at: new Date().toISOString().slice(11, 23), key, status, ms, cause });
  }
  let s = httpStats.get(key);
  if (!s) httpStats.set(key, (s = { n: 0, codes: {}, ms: [] }));
  s.n++;
  s.codes[status] = (s.codes[status] || 0) + 1;
  s.ms.push(ms);
}
async function login() {
  const r = await fetch(BASE + "/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "stress-pass-123", captchaId: "stress", captchaAngle: 0 }),
  });
  if (!r.ok) throw new Error("登录失败 " + r.status + " " + (await r.text()));
  const cookie = (r.headers.getSetCookie?.() || [r.headers.get("set-cookie")]).map((c) => String(c).split(";")[0]).join("; ");
  return cookie;
}
// 同一时刻最多 n 个，其余排队。
function limiter(n) {
  let active = 0;
  const waiting = [];
  return async (fn) => {
    if (active >= n) await new Promise((r) => waiting.push(r));
    else active++;
    try {
      return await fn();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}
// 浏览器走 HTTP/1.1 时一个网站最多 6 条连接，推送流长期占一条，剩 5 条；缩略图页面自己限 4 张（bank-ledger.js 的 RECEIPT_PARALLEL）。
function client(cookie) {
  const browser = limiter(5);
  const thumbs = limiter(4);
  const send = request(cookie);
  return (method, url, ...rest) => {
    const go = () => browser(() => send(method, url, ...rest));
    return url.endsWith("/receipt") ? thumbs(go) : go();
  };
}
// 18 个页面在真实里是 18 台电脑，各解析各的；这里挤在一个进程，积压 1400 张时光重复解析同一份 1.2MB 列表就占满脚本
// （2026-12-26 剖面：脚本 95% 忙、服务还闲着三成），量出来的是脚本的延迟。所以 ETag 相同的回包只解析一次、大家共用（只读）；
// 下载与解压照旧每页各做一遍，服务那边的负担一点没少。
const parsedByEtag = new Map();
async function readJson(r) {
  const etag = r.headers.get("etag");
  const hit = etag && parsedByEtag.get(etag);
  if (hit) {
    await r.arrayBuffer();
    return hit;
  }
  const text = await r.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return { raw: text.slice(0, 200) };
  }
  if (etag && text.length > 20000) {
    parsedByEtag.set(etag, data);
    if (parsedByEtag.size > 8) parsedByEtag.delete(parsedByEtag.keys().next().value);
  }
  return data;
}
function request(cookie) {
  const headers = { cookie, "x-company-id": CID };
  return async function call(method, url, body, opts = {}) {
    const t0 = Date.now();
    const init = { method, headers: { ...headers }, signal: AbortSignal.timeout(opts.timeoutMs || 90000) };
    if (body instanceof FormData) init.body = body;
    else if (body !== undefined) {
      init.headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    let status = 0;
    let data = null;
    let cause = "";
    try {
      const r = await fetch(BASE + url, init);
      status = r.status;
      data = await readJson(r);
    } catch (e) {
      status = "NETERR";
      data = { error: e.message };
      cause = [e.name, e.cause?.code, e.cause?.message].filter(Boolean).join(" ");
    }
    track(method + " " + url.replace(/\/\d+/g, "/:id").replace(/\?.*$/, ""), status, Date.now() - t0, cause);
    return { status, data };
  };
}

// ---- 观测：库里第一次出现 / OCR 完成 / 页面第一次看到 -------------------------------------
const seenInDb = new Map(); // tx_id → ms
const ocrDoneAt = new Map();
const visibleAt = new Map(); // 第一个看到的页面
const visibleAll = []; // [下单时刻, 延迟]：每一页各记一次
const recoveredVisible = new Map(); // 断线窗口 → 受影响的单里最晚看到的时刻
const backlog = [];
let monitorDb = null;
let lastPendingId = 0;
let monitorTicks = 0;
function monitorTick() {
  if (!monitorDb) {
    const Database = require("better-sqlite3");
    monitorDb = new Database(process.env.TRADER_DB, { readonly: true, fileMustExist: true });
    monitorDb.pragma("busy_timeout = 2000");
  }
  const now = Date.now();
  for (const r of monitorDb.prepare("SELECT id, tx_id FROM bank_tx_pending WHERE company_id = ? AND id > ? ORDER BY id").all(CID, lastPendingId)) {
    lastPendingId = r.id;
    if (!seenInDb.has(r.tx_id)) seenInDb.set(r.tx_id, now);
  }
  if (++monitorTicks % 5) return; // 识别完成每 0.5 秒看一次就够
  for (const r of monitorDb
    .prepare("SELECT tx_id FROM bank_tx_pending WHERE company_id = ? AND tx_type = 'DEPOSIT' AND ocr_status IN ('done','failed') AND state = 'pending'")
    .all(CID)) {
    if (!ocrDoneAt.has(r.tx_id)) ocrDoneAt.set(r.tx_id, now);
  }
}

// ---- 模拟浏览器标签页：推送流 + 轮询 + 缩略图 ------------------------------------------
let stopping = false;
// 一个打开的交易页。节奏照 public/js/bank-ledger.js + app.js：
//   推送流 → 马上 lite 计数；2 秒 lite 计数，指纹变了才拉列表；5 秒 渠道 + 日报 + lite 计数；
//   8 秒 完整计数（app.js 角标）+ 两条 sync-status；同步时间变了再刷一次渠道 + 日报。
const pages = [];
const { PENDING_PAGE_SIZE } = require(path.join(ROOT, "public", "js", "pending-filter.js"));
function openPage(call, cookie) {
  const page = { rows: [], loadedAt: 0, intake: null, dropStream: () => {}, refresh: null };
  pages.push(page);
  const seen = new Set();
  const receiptsFetched = new Set();
  let lastSig = null;
  let poolSig = null;
  let lastSyncAt = "";
  page.loadList = async () => {
    const list = await call("GET", "/api/banks/pending-tx");
    if (list.status !== 200) {
      lastSig = null; // 和页面一样：拉失败就让下一轮再拉
      return;
    }
    const now = Date.now();
    page.rows = list.data.rows || [];
    page.loadedAt = now;
    // 右栏「进账登记」：未认领名单的指纹变了就重拉名单（bank-ins.js 的 syncList）。
    if ((list.data.unclaimed_sig ?? "") !== poolSig) {
      poolSig = list.data.unclaimed_sig ?? "";
      call("GET", "/api/banks/bank-ins/unclaimed");
      call("GET", "/api/banks/auto-claim");
    }
    const drawn = { DEPOSIT: 0, WITHDRAW: 0 }; // 真页面每栏先画 PENDING_PAGE_SIZE 行，缩略图只取画出来的
    for (const r of page.rows) {
      if (!seen.has(r.tx_id)) {
        seen.add(r.tx_id);
        if (!visibleAt.has(r.tx_id)) visibleAt.set(r.tx_id, now);
        const o = orders.get(r.tx_id);
        if (o) {
          if (!touchedByOutage(o)) visibleAll.push([o.createdAt, now - o.createdAt]);
          else for (const w of windows) if (o.createdAt >= w.start && o.createdAt <= (w.end ?? Infinity)) recoveredVisible.set(w, Math.max(recoveredVisible.get(w) || 0, now));
        }
      }
      if (++drawn[r.tx_type] > PENDING_PAGE_SIZE) continue;
      if (r.attachment_url && !receiptsFetched.has(r.tx_id + r.attachment_url)) {
        receiptsFetched.add(r.tx_id + r.attachment_url);
        call("GET", `/api/banks/pending-tx/${r.tx_id}/receipt`);
      }
    }
  };
  const lite = async () => {
    const c = await call("GET", "/api/banks/pending-counts?lite=1");
    if (c.status !== 200) return;
    page.intake = c.data.intake || null;
    noteIntakeHealth(c.data.intake);
    const sig = c.data.pending_sig ?? JSON.stringify(c.data);
    if (sig === lastSig && Date.now() - page.loadedAt < 30000) return;
    lastSig = sig;
    await page.loadList();
  };
  let running = false;
  let waitingSig = "";
  page.refresh = async (sig) => {
    if (sig && sig === lastSig) return;
    if (running) {
      waitingSig = sig;
      return;
    }
    running = true;
    lastSig = sig;
    await page.loadList();
    running = false;
    const next = waitingSig;
    waitingSig = "";
    if (next && !stopping) page.refresh(next);
  };
  const workspace = async () => {
    await call("GET", "/api/banks");
    await Promise.all([call("GET", "/api/banks/daily-report?date=" + todayPng()), lite()]);
  };
  page.reloadAll = workspace;
  const every = (ms, fn) => {
    let busy = false;
    const t = setInterval(async () => {
      if (stopping) return clearInterval(t);
      if (busy) return;
      busy = true;
      try {
        await fn();
      } finally {
        busy = false;
      }
    }, ms);
  };
  setTimeout(() => {
    lite();
    every(2000, lite);
    every(5000, workspace);
    every(8000, () => call("GET", "/api/banks/pending-counts"));
    every(8000, () => call("GET", "/api/data/sync-status"));
    every(8000, async () => {
      const s = await call("GET", "/api/data/sync-status");
      const at = s.data?.at || "";
      if (lastSyncAt && at && at !== lastSyncAt) await workspace();
      if (at) lastSyncAt = at;
    });
  }, rand(0, 2000));
  // 推送流（和 bank-ledger.js 一样用 fetch 读流，带 X-Company-Id）。
  (async () => {
    while (!stopping) {
      let dropped = false;
      const ctl = new AbortController();
      const stopTimer = setInterval(() => stopping && ctl.abort(), 500);
      page.dropStream = () => {
        dropped = true;
        ctl.abort();
      };
      try {
        const r = await fetch(BASE + "/api/banks/pending-stream", { headers: { cookie, "x-company-id": CID }, signal: ctl.signal });
        track("GET /api/banks/pending-stream", r.status, 0);
        const reader = r.body.getReader();
        const dec = new TextDecoder();
        let buf = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let cutAt;
          while ((cutAt = buf.indexOf("\n\n")) >= 0) {
            const block = buf.slice(0, cutAt);
            buf = buf.slice(cutAt + 2);
            if (/^event: pending$/m.test(block)) page.refresh(JSON.parse(/^data: (.*)$/m.exec(block)[1]).sig);
          }
        }
      } catch (e) {
        if (!stopping && !dropped) track("GET /api/banks/pending-stream", "STREAM_ERR", 0, [e.name, e.cause?.code, e.cause?.message].filter(Boolean).join(" "));
      }
      clearInterval(stopTimer);
      if (!stopping) await sleep(1000);
    }
  })();
  return page;
}
const todayPng = () => new Date(Date.now() + 10 * 3600 * 1000).toISOString().slice(0, 10);
// 接单线健康状态（/pending-counts 的 intake）：断线多久后页面才知道、恢复后多久解除。
function noteIntakeHealth(intake) {
  const now = Date.now();
  for (const w of windows) {
    if (w.affects !== "platform") continue;
    if (intake && intake.down && now >= w.start && !w.alarmAt) w.alarmAt = now;
    if (w.end && now > w.end && intake && !intake.down && !w.clearAt) w.clearAt = now;
  }
  if (intake?.down && !inWindow(now, "platform", 20000) && !inWindow(now, "server", 20000)) falseAlarms.push(new Date(now).toISOString().slice(11, 23));
}
const falseAlarms = [];

// ---- 模拟员工 -----------------------------------------------------------------
const decisions = []; // { tx, action, status, code, error, ms, op, race }
const critical = [];
const claimed = new Set();
const handled = new Set();
const firstSeenByOps = new Map();
let bankIds = {}; // key → id
let balances = {}; // id → balance（员工看到的，2 秒刷新一次，可能是旧的）

function classify(res) {
  const err = String(res.data?.error || "");
  if (res.status === 500 || res.status === "NETERR") return inWindow(Date.now(), "server", 20000) ? null : "error";
  if (/平台已标记完成，但本地|平台已驳回，但本地/.test(err)) return "split-brain";
  return null;
}
function record(op, tx, action, res, ms, race = "") {
  const d = { op, tx: tx.tx_id, type: tx.tx_type, action, status: res.status, code: res.data?.code || "", error: String(res.data?.error || "").slice(0, 160), ms, race };
  decisions.push(d);
  const bad = classify(res);
  if (bad) critical.push({ kind: bad, ...d });
  return d;
}
function depositBody(row) {
  const o = orders.get(row.tx_id);
  // 配到进账登记的单，页面把 BANK 锁在登记的户口上。
  if (row.slip_claim && row.slip_ref === o.ref) return { mode: "bank", bank_account_id: row.slip_claim.bank_account_id, slip_ref: o.ref };
  const acct = ACCOUNTS.find((a) => a.account_number === (row.ocr_account || o.account)) || ACCOUNTS[0];
  const ref = row.ocr_ref && row.ocr_ref === o.ref ? row.ocr_ref : o.ref; // 认错了员工照单据手改
  return { mode: "bank", bank_account_id: bankIds[acct.key], slip_ref: ref };
}
function pickPayBank(amount) {
  const need = amount + TRANSFER_FEE;
  const ids = Object.values(bankIds).filter((id) => (balances[id] ?? 0) >= need);
  if (!ids.length) return 0;
  ids.sort((a, b) => balances[b] - balances[a]);
  return ids[0];
}
function withdrawRequest(row, body) {
  const writeback = String(row.platform_status || "").toUpperCase() !== "COMPLETED";
  if (!writeback) return body;
  const fd = new FormData();
  fd.append("payload", JSON.stringify(body));
  fd.append("slip[]", new Blob([payoutSlip], { type: "image/png" }), "payout.png");
  return fd;
}
async function approve(op, call, row, body, race) {
  const t0 = Date.now();
  const payload = row.tx_type === "WITHDRAW" ? withdrawRequest(row, body) : body;
  const res = await call("POST", `/api/banks/pending-tx/${row.tx_id}/approve`, payload);
  return record(op, row, "approve:" + (body.mode || "bank"), res, Date.now() - t0, race);
}
async function reject(op, call, row, race) {
  const t0 = Date.now();
  const res = await call("POST", `/api/banks/pending-tx/${row.tx_id}/reject`, {});
  return record(op, row, "reject", res, Date.now() - t0, race);
}
const settled = (d) => d.status === 200 || (d.status === 404 && /Pending not found|找不到/.test(d.error));

async function decide(op, call, ops, row, rows) {
  const o = orders.get(row.tx_id);
  if (!o) return true;
  const age = Date.now() - firstSeenByOps.get(row.tx_id);
  const partner = ops[(ops.indexOf(call) + 1) % ops.length];
  // 盘方后台已经审成完成的单（会员已上分 / 已出款）：直连开着时不许驳回（2026-12-10 用户定，409 PLATFORM_COMPLETED）。
  // 员工偶尔照样点一下驳回，必须被拦；然后入账（没单据的充值记 REDEP）。
  const platformDone = String(row.platform_status || "").toUpperCase() === "COMPLETED";
  if (platformDone && !o.completedRejectProbed && chance(0.3)) {
    o.completedRejectProbed = true;
    const d = await reject(op, call, row, "completed-reject");
    if (d.status === 200) critical.push({ kind: "platform-completed-rejected", tx: row.tx_id });
    if (settled(d)) return true;
  }
  if (platformDone && row.tx_type === "DEPOSIT" && !row.attachment_url) {
    if (age < 12000) return false;
    return settled(await approve(op, call, row, { mode: "redeposit" }));
  }
  const mayReject = () => !platformDone && chance(0.03);

  if (row.tx_type === "DEPOSIT") {
    if (o.dupOf && !o.raceProbed) {
      // 一图两用：两张单同一个 REF。两个员工同时审批这两张——最多只能有一张入账、盘方也最多只能完成一张。
      const twin = rows.find((r) => r.tx_id === o.dupOf);
      if (twin && twin.attachment_url && row.attachment_url) {
        o.raceProbed = true;
        orders.get(o.dupOf).raceProbed = true;
        claimed.add(twin.tx_id);
        const [a, b] = await Promise.all([
          approve(op, call, row, depositBody(row), "dup-ref"),
          approve(op + 1, partner, twin, depositBody(twin), "dup-ref"),
        ]);
        claimed.delete(twin.tx_id);
        if (a.status === 200 && b.status === 200) critical.push({ kind: "dup-ref-both-approved", tx: row.tx_id, twin: twin.tx_id });
        return false; // 输的那张下一轮会被驳回（REF 重复）
      }
    }
    if (!row.attachment_url) {
      if (age < 12000) return false;
      return settled(await reject(op, call, row));
    }
    const ocrPending = !row.ocr_status || row.ocr_attachment_url !== row.attachment_url;
    if (ocrPending && age < 20000) return false;
    if (age < rand(800, 2000)) return false;
    if (mayReject()) return settled(await reject(op, call, row));
    const claim = row.slip_ref === o.ref ? row.slip_claim : null;
    if (claim?.problem === "amount") {
      // 登记打错金额：先确认审批真的被拦，再去交易记录改对。
      const wrong = await approve(op, call, row, depositBody(row), "claim-wrong-amount");
      if (wrong.status === 200 && !fixedLedgers.has(claim.ledger_id)) critical.push({ kind: "claim-wrong-amount-approved", tx: row.tx_id });
      if (settled(wrong)) return true;
      fixedLedgers.add(claim.ledger_id);
      const fix = await call("PUT", `/api/banks/ledger/${claim.ledger_id}`, { amount_in: o.amount });
      if (fix.status === 200) bankInStats.fixed++;
      return false;
    }
    const body = depositBody(row);
    if (chance(0.03)) {
      // 同一张单两个人同时点审批（或一个人双击）。
      const [a, b] = await Promise.all([approve(op, call, row, body, "double"), approve(op + 1, partner, row, body, "double")]);
      const wins = [a, b].filter((d) => d.status === 200).length;
      if (wins > 1) critical.push({ kind: "double-approve-both-200", tx: row.tx_id });
      return wins === 1 || settled(a) || settled(b);
    }
    if (!platformDone && chance(0.015)) {
      const [a, b] = await Promise.all([approve(op, call, row, body, "approve-vs-reject"), reject(op + 1, partner, row, "approve-vs-reject")]);
      if (a.status === 200 && b.status === 200) critical.push({ kind: "approve-and-reject-both-200", tx: row.tx_id });
      return settled(a) || settled(b);
    }
    const d = await approve(op, call, row, body);
    if (d.status === 409 && d.code === "SLIP_REF_DUPLICATE") {
      return settled(platformDone ? await approve(op, call, row, { mode: "redeposit" }) : await reject(op, call, row));
    }
    return settled(d);
  }

  // WITHDRAW
  if (age < rand(800, 2000)) return false;
  if (mayReject()) return settled(await reject(op, call, row));
  if (!o.balanceProbed && chance(0.15)) {
    // 同一个户口两张提现同时审：两张各自够付、加起来不够付。最多只能有一张在盘方完成。
    const payId = bankIds.payout;
    const bal = balances[payId] ?? 0;
    const twin = rows.find(
      (r) => r.tx_type === "WITHDRAW" && r.tx_id !== row.tx_id && !claimed.has(r.tx_id) && Number(r.paid_amount || 0) === 0 && !orders.get(r.tx_id)?.balanceProbed
    );
    const fits = (r) => cents(r.amount) + cents(TRANSFER_FEE) <= cents(bal);
    if (twin && fits(row) && fits(twin) && cents(row.amount) + cents(twin.amount) + 2 * cents(TRANSFER_FEE) > cents(bal)) {
      o.balanceProbed = true;
      orders.get(twin.tx_id).balanceProbed = true;
      claimed.add(twin.tx_id);
      const [a, b] = await Promise.all([
        approve(op, call, row, { mode: "bank", bank_account_id: payId }, "balance-race"),
        approve(op + 1, partner, twin, { mode: "bank", bank_account_id: payId }, "balance-race"),
      ]);
      claimed.delete(twin.tx_id);
      return settled(a);
    }
  }
  const amount = Number(row.amount) - Number(row.paid_amount || 0);
  const bankId = pickPayBank(amount);
  if (!bankId) {
    if (age < 8000) return false;
    // 哪个户都不够付：找别家调钱。
    return settled(await approve(op, call, row, { mode: "help", c_status: "HELPCO" }));
  }
  const d = await approve(op, call, row, { mode: "bank", bank_account_id: bankId });
  if (d.status === 200) balances[bankId] = (balances[bankId] ?? 0) - amount - TRANSFER_FEE;
  return settled(d);
}

// ---- 登记员：对着银行把进账登记成 unclaim ------------------------------------------
const bankInStats = { queued: 0, registered: 0, duplicate: 0, already_in: 0, invalid: 0, fixed: 0, wrong_amount: 0, double: 0 };
const clerkQueue = [];
const fixedLedgers = new Set(); // 已经有人去改对金额的登记：手上还是旧列表的员工这时审批通过是对的
function scheduleBankIn(o) {
  if (o.type !== "DEPOSIT" || o.noSlip || !chance(0.7)) return;
  bankInStats.queued++;
  const item = { ref: o.ref, amount: o.amount, account: o.account };
  if (chance(0.03)) {
    item.amount = money(o.amount + 10);
    bankInStats.wrong_amount++;
  }
  if (chance(0.05)) item.double = true;
  setTimeout(() => clerkQueue.push(item), chance(0.5) ? 0 : rand(1000, 12000));
}
async function runClerk(call, partner) {
  while (!stopping) {
    await sleep(400);
    if (!clerkQueue.length) continue;
    // 弹窗一次一个户口：挑队头那个户口，把它的几笔一起登记。
    const account = clerkQueue[0].account;
    const batch = [];
    for (let i = 0; i < clerkQueue.length && batch.length < 20; ) {
      if (clerkQueue[i].account === account) batch.push(...clerkQueue.splice(i, 1));
      else i++;
    }
    const key = ACCOUNTS.find((a) => a.account_number === account).key;
    const body = (rows) => ({ bank_account_id: bankIds[key], rows: rows.map((b) => ({ slip_ref: b.ref, amount: String(b.amount) })) });
    const doubled = batch.filter((b) => b.double);
    const [a, b] = await Promise.all([
      call("POST", "/api/banks/bank-ins", body(batch)),
      doubled.length ? partner("POST", "/api/banks/bank-ins", body(doubled)) : null,
    ]);
    bankInStats.double += doubled.length;
    for (const res of [a, b]) {
      if (!res) continue;
      if (res.status === "NETERR" && inWindow(Date.now(), "server", 20000)) {
        // 服务正好被强杀：真人会再提交一次。上一次其实已经记进去的，重提会回 duplicate。
        if (res === a) clerkQueue.push(...batch.map((b) => ({ ...b, double: false })));
        continue;
      }
      if (res.status !== 200) {
        critical.push({ kind: "bank-in-failed", status: res.status, error: res.data?.error });
        continue;
      }
      for (const r of res.data.results) bankInStats[r.status]++;
    }
    // REF 正在某张单的审批里提交：等它完再登记一次。
    for (const r of a.data?.results || []) if (r.status === "invalid") clerkQueue.push(batch[r.index]);
  }
}

async function runOperator(idx, call, ops, page) {
  while (!stopping) {
    await sleep(rand(300, 700));
    const rows = page.rows;
    const now = Date.now();
    for (const r of rows) if (!firstSeenByOps.has(r.tx_id)) firstSeenByOps.set(r.tx_id, now);
    // 员工从最老的单开始，各挑各的（不同员工随机错开）。
    const free = rows.filter((r) => !claimed.has(r.tx_id) && !handled.has(r.tx_id));
    const start = Math.min(free.length - 1, randInt(0, 3));
    const row = free[Math.max(0, start)];
    if (!row) continue;
    claimed.add(row.tx_id);
    try {
      const done = await decide(idx * 100, call, ops, row, rows);
      if (done) {
        handled.add(row.tx_id);
        page.reloadAll().then(() => page.loadList()); // 审批完页面会整份刷新一次
      }
    } catch (e) {
      critical.push({ kind: "harness-exception", tx: row.tx_id, error: e.stack });
    } finally {
      claimed.delete(row.tx_id);
    }
    await sleep(rand(400, 1200)); // 人看下一张要时间
  }
}

// ---- 造单节奏 -----------------------------------------------------------------
const phaseLog = [];
async function generate(seconds, perSecond) {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    const n = typeof perSecond === "function" ? perSecond() : perSecond;
    const offsets = Array.from({ length: n }, () => rand(0, 1000)).sort((a, b) => a - b);
    const t0 = Date.now();
    for (const off of offsets) {
      const wait = t0 + off - Date.now();
      if (wait > 0) await sleep(wait);
      const type = chance(0.72) ? "DEPOSIT" : "WITHDRAW";
      const extra = {};
      if (type === "DEPOSIT") {
        if (chance(0.03)) extra.noSlip = true;
        else if (chance(0.08)) extra.lateSlip = true;
      }
      const o = makeOrder(type, extra);
      scheduleFates(o);
      if (type === "DEPOSIT" && !extra.noSlip && chance(0.012)) {
        // 一图两用：同一张单据（同 REF、同金额）几乎同时又下一张单。
        const twin = makeOrder("DEPOSIT", { ref: o.ref, amount: o.amount, account: o.account, dupOf: o.id, lateSlip: Boolean(extra.lateSlip) });
        o.dupOf = twin.id;
        scheduleFates(twin);
      }
      scheduleBankIn(o);
    }
    const rest = t0 + 1000 - Date.now();
    if (rest > 0) await sleep(rest);
  }
}

// ---- 断线场景 -----------------------------------------------------------------
function profileFor(delayMs, seconds = 40) {
  const own = new (require("inspector").Session)();
  own.connect();
  setTimeout(() => {
    child.send("prof-start");
    own.post("Profiler.enable", () => own.post("Profiler.start"));
  }, delayMs);
  setTimeout(() => {
    child.send("prof-stop");
    own.post("Profiler.stop", (err, r) => err || fs.writeFileSync(path.join(TMP, "harness.cpuprofile"), JSON.stringify(r.profile)));
    console.log(`[stress] CPU 剖面在 ${TMP}`);
  }, delayMs + seconds * 1000);
}
async function runScenarios() {
  for (const [i, name] of scenarioNames.entries()) {
    const sc = SCENARIOS[name];
    console.log(`[stress] ▶ 场景 ${name}：${sc.label}`);
    const w = { name, label: sc.label, affects: sc.affects, start: Date.now(), end: null, recoverMs: sc.recover * 1000 };
    if (sc.affects === "platform") {
      windows.push(w);
      await setPlatformMode(sc.mode);
      await sleep(sc.seconds * 1000);
      await setPlatformMode("");
      w.end = Date.now();
    } else if (sc.mode === "kill") {
      // 等下一次「盘方已标完成」的那一刻动手；30 秒没等到就直接杀。
      await Promise.race([new Promise((r) => (killOnNextUpdate = r)), sleep(30000)]);
      killOnNextUpdate = null;
      w.start = Date.now();
      windows.push(w);
      plannedKill = true;
      const gone = new Promise((r) => child.once("exit", r));
      child.kill("SIGKILL");
      await gone;
      await sleep(2000); // systemd 拉起的间隔
      startChild();
      plannedKill = false;
      await waitUp();
      w.end = Date.now();
    } else {
      windows.push(w);
      for (const p of pages) p.dropStream();
      w.end = Date.now();
    }
    if (CPU_PROF && i === scenarioNames.length - 1) profileFor(10000);
    // 断得越久积压越多，留够时间让员工消化，下一个场景才不互相影响。
    await sleep(Math.max(40000, sc.seconds * 600));
  }
}
function judgeWindows() {
  const fails = [];
  const rows = windows.map((w) => {
    const affected = [...orders.values()].filter((o) => o.createdAt >= w.start && o.createdAt <= w.end);
    const lastVisible = recoveredVisible.get(w);
    const r = {
      name: w.name,
      seconds: Math.round((w.end - w.start) / 1000),
      orders_during: affected.length,
      reconnect_ms: w.affects === "platform" && w.reconnectedAt ? w.reconnectedAt - w.end : null,
      last_order_visible_ms: lastVisible ? lastVisible - w.end : null,
      alarm_after_ms: w.alarmAt ? w.alarmAt - w.start : null,
      clear_after_ms: w.clearAt ? w.clearAt - w.end : null,
    };
    const fail = (rule) => fails.push({ rule: `${w.name}：${rule}`, ...r });
    if (w.affects === "platform") {
      if (r.reconnect_ms == null || r.reconnect_ms > w.recoverMs) fail(`恢复后没有在 ${w.recoverMs / 1000} 秒内接回`);
      if (r.seconds >= 14 && (r.alarm_after_ms == null || r.alarm_after_ms > 14000)) fail("断线超过 10 秒页面没收到提示");
      if (w.alarmAt && (r.clear_after_ms == null || r.clear_after_ms > w.recoverMs + 4000)) fail("恢复后提示没有及时解除");
    }
    if (r.last_order_visible_ms != null && r.last_order_visible_ms > w.recoverMs + LIMITS.burstP99) fail("断线期间的单恢复后太久才看得到");
    return r;
  });
  return { rows, fails };
}

// ---- 对账 ---------------------------------------------------------------------
function verify() {
  const Database = require("better-sqlite3");
  const db = new Database(process.env.TRADER_DB, { readonly: true });
  const local = new Map(db.prepare("SELECT * FROM bank_tx_pending WHERE company_id = ?").all(CID).map((r) => [r.tx_id, r]));
  const ledger = db.prepare("SELECT * FROM bank_ledger WHERE company_id = ?").all(CID);
  const logRows = db.prepare("SELECT * FROM bank_balance_log").all();
  const accounts = db.prepare("SELECT * FROM bank_accounts WHERE company_id = ?").all(CID);
  const autoApproved = db
    .prepare("SELECT COUNT(*) n FROM audit_events WHERE company_id = ? AND action = 'pending.approved' AND source = 'system'")
    .get(CID).n;
  const dupPending = db.prepare("SELECT tx_id, COUNT(*) n FROM bank_tx_pending WHERE company_id = ? GROUP BY tx_id HAVING n > 1").all(CID);
  db.close();

  const fails = [];
  const fail = (rule, detail) => fails.push({ rule, ...detail });
  const ledgerByTx = new Map();
  for (const l of ledger) {
    if (!l.tx_id) continue;
    if (!ledgerByTx.has(l.tx_id)) ledgerByTx.set(l.tx_id, []);
    ledgerByTx.get(l.tx_id).push(l);
  }
  const logByTx = new Map();
  for (const r of logRows) logByTx.set(r.tx_id, (logByTx.get(r.tx_id) || 0) + 1);

  if (dupPending.length) fail("接单区同一张单出现多行", { rows: dupPending.slice(0, 5) });

  for (const o of orders.values()) {
    const row = local.get(o.id);
    const money_rows = (ledgerByTx.get(o.id) || []).filter((l) => ["deposit", "withdraw"].includes(String(l.status).toLowerCase()));
    if (!row) {
      // 只有「还没被拉到就已经关掉」的单（取消 / 驳回）可以不在本地；完成了的单快线也要拉进来。
      // 按「列表接口有没有把它发出去过」判断，不按秒数猜：机器慢时几秒才拉一轮，客户早就自己取消了。
      const quickClose = !o.served && o.closedAt && o.status !== "COMPLETED";
      if (!quickClose) fail("盘方的单本地没有（漏单）", { tx: o.id, status: o.status, by: o.closedBy });
      continue;
    }
    if (row.state === "approved" && o.status !== "COMPLETED") fail("本地已入账但盘方没完成（钱对不上）", { tx: o.id, platform: o.status, local: row.state });
    if (o.status === "COMPLETED" && o.closedBy === "nxc" && row.state !== "approved") {
      fail("盘方被 NXC 标完成、本地却没入账（会员上分了、账上没有）", { tx: o.id, local: row.state, local_platform: row.platform_status });
    }
    if (o.status === "COMPLETED" && row.state !== "approved" && row.state !== "pending") {
      fail("盘方已完成的单本地被关掉了（漏记）", { tx: o.id, local: row.state });
    }
    if (o.status === "COMPLETED" && o.closedBy === "bo" && row.state === "pending") {
      fail("盘方后台审掉的单排空后仍在接单区", { tx: o.id });
    }
    if ((o.status === "REJECTED" || o.status === "CANCELLED") && row.state === "approved") fail("盘方驳回 / 取消的单本地入账了", { tx: o.id, status: o.status });
    // skipped：驳回已经在盘方生效、但回包和随后的查询都丢了，员工那边报「可重试」，之后补查到盘方已驳回、系统自动关单。两边一致、没有钱。
    if (o.status === "REJECTED" && o.closedBy === "nxc" && !["rejected", "skipped"].includes(row.state)) fail("NXC 驳回了、本地还开着", { tx: o.id, local: row.state });
    if (OPEN.has(o.status) && row.state !== "pending") fail("排空后盘方仍待审、本地却关了", { tx: o.id, status: o.status, local: row.state });
    if (OPEN.has(o.status)) fail("排空后盘方仍有待审单（员工没处理完 / 卡住）", { tx: o.id, status: o.status, local: row.state, platform_local: row.platform_status });
    if (row.state === "approved") {
      if (row.approve_mode === "bank" && money_rows.length !== 1) fail("一张单入账笔数不是 1（双计 / 漏计）", { tx: o.id, n: money_rows.length });
      if (row.approve_mode === "bank" && money_rows.length === 1) {
        const l = money_rows[0];
        const amt = o.type === "DEPOSIT" ? l.amount_in : l.amount_out;
        if (cents(amt) !== cents(o.amount)) fail("入账金额和盘方不一致", { tx: o.id, ledger: amt, platform: o.amount });
      }
      if ((logByTx.get(o.id) || 0) !== 1) fail("bank_balance_log 防重锁不是 1 行", { tx: o.id, n: logByTx.get(o.id) || 0 });
    } else if (money_rows.length) {
      fail("没审批的单却有流水", { tx: o.id, state: row.state, n: money_rows.length });
    }
    if (o.updateApplied > 1) fail("盘方同一张单被改了两次", { tx: o.id, n: o.updateApplied });
    if (o.type === "WITHDRAW" && o.closedBy === "nxc" && o.status === "COMPLETED" && o.slipFiles < 1) {
      fail("提现回写盘方没附回单", { tx: o.id });
    }
  }
  // 同 REF 只能进账一次：按真正动钱的 deposit 流水数（REDEP 不进银行、流水不带 REF；待审行上的 REF 只是草稿）。
  const refCount = new Map();
  for (const l of ledger) {
    if (["deposit", "unclaim"].includes(String(l.status).toLowerCase()) && l.slip_ref) refCount.set(l.slip_ref, (refCount.get(l.slip_ref) || 0) + 1);
  }
  for (const [ref, n] of refCount) if (n > 1) fail("同一个单据 REF 入账 / 登记了不止一次", { ref, n });
  for (const l of ledger) {
    const o = l.claim_entry_time ? orders.get(l.tx_id) : null;
    if (o && cents(l.amount_in) !== cents(o.amount)) fail("认领的进账和单子金额不同", { tx: o.id, ledger: l.amount_in, order: o.amount });
  }
  if (!autoApproved) fail("自动配对审批一张都没审（功能没跑起来，这轮压测没测到它）", {});
  // 一图两用：盘方最多完成一张
  for (const o of orders.values()) {
    if (o.dupOf && o.id < o.dupOf) {
      const t = orders.get(o.dupOf);
      if (o.status === "COMPLETED" && t.status === "COMPLETED" && o.closedBy === "nxc" && t.closedBy === "nxc") {
        fail("同一张单据在盘方给两张单都上了分", { a: o.id, b: t.id, ref: o.ref });
      }
    }
  }
  // 余额：种子 + 入账 − 出账 − 手续费 = 库里的余额列 = 流水重算
  for (const acct of ACCOUNTS) {
    const id = bankIds[acct.key];
    const row = accounts.find((a) => a.id === id);
    let expected = cents(acct.seed);
    for (const r of local.values()) {
      if (r.state !== "approved" || r.approve_mode !== "bank" || r.bank_account_id !== id) continue;
      const o = orders.get(r.tx_id);
      expected += r.tx_type === "DEPOSIT" ? cents(o.amount) : -cents(o.amount) - cents(TRANSFER_FEE);
    }
    // 登记了还没人认领的钱也在户口里。
    for (const l of ledger) if (l.bank_account_id === id && l.status === "unclaim") expected += cents(l.amount_in);
    const fromLedger = ledger
      .filter((l) => l.bank_account_id === id)
      .reduce((s, l) => s + cents(l.amount_in) - cents(l.amount_out) + cents(l.trf_amount) - cents(l.help_amount), 0);
    if (cents(row.balance) !== expected || fromLedger !== expected) {
      fail("户口余额和盘方真相对不上", { account: acct.key, balance_col: row.balance, ledger_sum: fromLedger / 100, expected: expected / 100 });
    }
    if (row.balance < 0) fail("户口余额变负", { account: acct.key, balance: row.balance });
  }
  const claimedCount = ledger.filter((l) => l.claim_entry_time).length;
  return { fails, localCount: local.size, bankIns: { ...bankInStats, claimed: claimedCount, auto_approved: autoApproved } };
}

// ---- 主流程 -------------------------------------------------------------------
async function main() {
  console.log(`[stress] 临时目录 ${TMP}`);
  console.log(`[stress] 参数 ${JSON.stringify(OPT)}`);
  await initRender();
  payoutSlip = await renderPng({ lines: ["BSP Internet Banking", "Internal Fund Transfer", "Reference Number : 2633201000273003", "Amount : PGK100.00"] });
  const harnessLag = monitorEventLoopDelay({ resolution: 10 });
  harnessLag.enable();
  const stopNoiseGauge = startNoiseGauge();
  seedCompany();
  const mock = await startMock();
  startChild();
  let exitCode = 0;
  try {
    await waitUp();
    const cookies = [];
    for (let i = 0; i < OPT.operators + OPT.tabs + 1; i++) cookies.push(await login());
    const admin = client(cookies[0]);

    // 渠道 + 实时收款 + 种子余额 + 手续费
    let r = await admin("PUT", "/api/banks/transfer-fee", { transfer_fee: TRANSFER_FEE });
    if (r.status !== 200) throw new Error("设手续费失败 " + JSON.stringify(r.data));
    for (const a of ACCOUNTS) {
      r = await admin("POST", "/api/banks", { bank_branch: a.bank_branch, account_name: a.account_name, account_number: a.account_number });
      if (r.status !== 200) throw new Error("建渠道失败 " + JSON.stringify(r.data));
      bankIds[a.key] = r.data.id || r.data.row?.id || r.data.account?.id;
      if (!bankIds[a.key]) throw new Error("建渠道没回 id：" + JSON.stringify(r.data));
      r = await admin("POST", `/api/banks/${bankIds[a.key]}/adjust`, { actual_balance: a.seed, remark: "压测种子余额" });
      if (r.status !== 200) throw new Error("种子余额失败 " + JSON.stringify(r.data));
    }
    r = await admin("PUT", "/api/banks/live-receiving", { bank_ids: ACCOUNTS.filter((a) => a.live).map((a) => bankIds[a.key]) });
    if (r.status !== 200) throw new Error("设实时收款失败 " + JSON.stringify(r.data));

    r = await admin("PUT", "/api/banks/auto-claim", { enabled: true, limit: AUTO_CLAIM_LIMIT });
    if (r.status !== 200) throw new Error("开自动配对审批失败 " + JSON.stringify(r.data));

    const ops = cookies.slice(1, 1 + OPT.operators).map(client);
    const tabCookies = cookies.slice(1 + OPT.operators);
    const refreshBalances = async () => {
      while (!stopping) {
        const b = await admin("GET", "/api/banks");
        for (const row of b.data?.rows || []) balances[row.id] = Number(row.balance || 0);
        await sleep(2000);
      }
    };
    refreshBalances();
    const monitor = setInterval(() => {
      try {
        monitorTick();
      } catch (e) {
        console.warn("[stress] monitor:", e.message);
      }
    }, 100);
    const backlogTimer = setInterval(() => {
      const pend = [...orders.values()].filter((o) => OPEN.has(o.status)).length;
      backlog.push({ t: Date.now(), platform_open: pend, created: orders.size });
    }, 1000);
    tabCookies.forEach((c) => openPage(client(c), c));
    const opLoops = ops.map((call, i) => runOperator(i + 1, call, ops, openPage(call, cookies[1 + i])));
    harnessLag.reset();
    const harnessLags = [];
    const harnessTimer = setInterval(() => {
      harnessLags.push(Math.round(harnessLag.percentile(99) / 1e6));
      harnessLag.reset();
    }, 2000);
    opLoops.push(runClerk(admin, ops[0]));

    let criticalShown = 0;
    const progress = setInterval(() => {
      for (; criticalShown < Math.min(critical.length, 20); criticalShown++) console.error("[stress] 严重：" + JSON.stringify(critical[criticalShown]).slice(0, 400));
      const m = childMetrics[childMetrics.length - 1] || {};
      const open = [...orders.values()].filter((o) => OPEN.has(o.status)).length;
      console.log(
        `[stress] ${new Date().toISOString().slice(11, 19)} 已造 ${orders.size} 单 · 盘方待审 ${open} · 已决定 ${decisions.length} · 严重 ${critical.length} · 事件循环 p99 ${m.lag_p99}ms max ${m.lag_max}ms · CPU ${m.cpu_pct}% · RSS ${m.rss_mb}MB · 脚本自己 p99 ${harnessLags[harnessLags.length - 1]}ms · 意外断开 ${unexpectedErrors.length}`
      );
    }, 10000);

    const t0 = Date.now();
    phaseLog.push(["steady", Date.now()]);
    if (CPU_PROF && !scenarioNames.length) profileFor(30000);
    const steadyRate = OPT.rate ? OPT.rate : () => randInt(3, 5);
    if (scenarioNames.length) {
      let done = false;
      const running = sleep(30000).then(runScenarios).finally(() => (done = true));
      while (!done) await generate(1, steadyRate);
      await running;
    } else await generate(OPT.minutes * 60, steadyRate);
    phaseLog.push(["burst", Date.now()]);
    console.log(`[stress] 突发：每秒 ${OPT.burst} 单 × ${OPT.burstSeconds} 秒`);
    await generate(OPT.burstSeconds, OPT.burst);
    phaseLog.push(["drain", Date.now()]);
    console.log("[stress] 停止造单，等员工把队列清空…");
    clearInterval(harnessTimer);
    stopNoiseGauge();
    const drainEnd = Date.now() + OPT.drainSeconds * 1000;
    while (Date.now() < drainEnd) {
      const open = [...orders.values()].filter((o) => OPEN.has(o.status)).length;
      if (!open) break;
      await sleep(1000);
    }
    await sleep(8000); // 让接单线 / 快线 / 补查把最后的状态同步完
    stopping = true;
    clearInterval(progress);
    await Promise.race([Promise.all(opLoops), sleep(15000)]);
    clearInterval(monitor);
    clearInterval(backlogTimer);
    monitorTick();
    const runSeconds = (Date.now() - t0) / 1000;

    // ---- 统计 ----
    const created = [...orders.values()];
    const ocrLat = created.filter((o) => ocrDoneAt.has(o.id) && seenInDb.has(o.id)).map((o) => ocrDoneAt.get(o.id) - seenInDb.get(o.id));
    const burstStart = phaseLog.find((p) => p[0] === "burst")[1];
    const latIn = (map, from, to) => created.filter((o) => map.has(o.id) && o.createdAt >= from && o.createdAt < to && !touchedByOutage(o)).map((o) => map.get(o.id) - o.createdAt);
    const pageLat = (from, to) => visibleAll.filter(([t]) => t >= from && t < to).map(([, ms]) => ms);
    const steadyStart = phaseLog[0][1];
    const drainStart = phaseLog.find((p) => p[0] === "drain")[1];

    const Database = require("better-sqlite3");
    const db = new Database(process.env.TRADER_DB, { readonly: true });
    const ocrRows = db.prepare("SELECT tx_id, ocr_status, ocr_ref, ocr_amount, ocr_account FROM bank_tx_pending WHERE company_id = ? AND tx_type = 'DEPOSIT' AND ocr_status <> ''").all(CID);
    db.close();
    let ocrRefOk = 0;
    let ocrAmtOk = 0;
    let ocrAcctOk = 0;
    for (const r of ocrRows) {
      const o = orders.get(r.tx_id);
      if (!o) continue;
      if (r.ocr_ref === o.ref) ocrRefOk++;
      if (r.ocr_amount && cents(r.ocr_amount) === cents(o.amount)) ocrAmtOk++;
      if (r.ocr_account === o.account) ocrAcctOk++;
    }

    const byAction = {};
    for (const d of decisions) {
      const k = `${d.action}${d.race ? "[" + d.race + "]" : ""} → ${d.status}${d.code ? " " + d.code : ""}`;
      byAction[k] = (byAction[k] || 0) + 1;
    }
    const errSamples = {};
    for (const d of decisions) {
      if (d.status === 200) continue;
      const k = `${d.action} ${d.status} ${d.error.replace(/\d+(\.\d+)?/g, "N").slice(0, 90)}`;
      errSamples[k] = (errSamples[k] || 0) + 1;
    }
    const approveMs = decisions.filter((d) => d.action.startsWith("approve") && d.status === 200).map((d) => d.ms);
    const rejectMs = decisions.filter((d) => d.action === "reject" && d.status === 200).map((d) => d.ms);
    const v = verify();
    const drainStartAt = phaseLog.find((p) => p[0] === "drain")[1];
    const burstStartAt = phaseLog.find((p) => p[0] === "burst")[1];
    const pageSteady = stat(pageLat(phaseLog[0][1], burstStartAt));
    const pageBurst = stat(pageLat(burstStartAt, drainStartAt));
    // 稳态切成四段：长跑时看延迟会不会随单量变差。
    const quarters = [0, 1, 2, 3].map((i) => {
      const span = (burstStartAt - phaseLog[0][1]) / 4;
      return stat(pageLat(phaseLog[0][1] + span * i, phaseLog[0][1] + span * (i + 1)));
    });
    const outages = judgeWindows();
    const gate = [];
    const need = (ok, rule, detail) => ok || gate.push({ rule, ...detail });
    need(pageSteady.n > 0 && pageSteady.p99 <= LIMITS.steadyP99, "稳态来单 p99 超过 3 秒", pageSteady);
    quarters.forEach((q, i) => need(!q.n || q.p99 <= LIMITS.steadyP99, `稳态第 ${i + 1} 段 p99 超过 3 秒`, q));
    if (OPT.burstSeconds > 0) need(pageBurst.n > 0 && pageBurst.p99 <= LIMITS.burstP99, "突发来单 p99 超过 5 秒", pageBurst);
    need(Math.max(pageSteady.max || 0, pageBurst.max || 0) <= LIMITS.max, "有单超过 10 秒才看得到", { max: Math.max(pageSteady.max || 0, pageBurst.max || 0) });
    need(!unexpectedErrors.length, "没有人为断线时出现断开 / 500", { n: unexpectedErrors.length, samples: unexpectedErrors.slice(0, 8) });
    need(!falseAlarms.length, "没断线却报了断线", { n: falseAlarms.length, samples: falseAlarms.slice(0, 5) });
    gate.push(...outages.fails);
    // 内存：GC 后还留着的堆，后四分之一对比第二个四分之一（长跑 ≥ 20 分钟才判）。
    const kept = childMetrics.map((m) => m.retained_mb).filter((x) => x != null);
    const avg = (a) => Math.round(a.reduce((x, y) => x + y, 0) / Math.max(1, a.length));
    const memory = { early_mb: avg(kept.slice(kept.length >> 2, kept.length >> 1)), late_mb: avg(kept.slice(-(kept.length >> 2) || undefined)) };
    if (OPT.minutes >= 20) need(memory.late_mb <= memory.early_mb + 40, "GC 后的内存一直在涨", memory);
    const harness = stat(harnessLags);
    const noise = [...machineSlowdown].sort((a, b) => a - b);
    const machine = { slowdown_p50: noise[noise.length >> 1], slowdown_p90: noise[Math.floor(noise.length * 0.9)], slowdown_max: noise[noise.length - 1], other_busy_cores: { p50: medianOf(otherBusyCores, 0.5), p90: medianOf(otherBusyCores, 0.9) } };
    const harnessBusy = harnessLags.filter((x) => x > LIMITS.harnessLagP99).length > harnessLags.length * 0.1;
    const lagP99 = childMetrics.map((m) => m.lag_p99);
    const lagMax = childMetrics.map((m) => m.lag_max);
    const report = {
      options: OPT,
      tmp: TMP,
      run_seconds: Math.round(runSeconds),
      orders: {
        created: created.length,
        deposits: created.filter((o) => o.type === "DEPOSIT").length,
        withdraws: created.filter((o) => o.type === "WITHDRAW").length,
        final_status: created.reduce((m, o) => ((m[o.status + "/" + (o.closedBy || "-")] = (m[o.status + "/" + (o.closedBy || "-")] || 0) + 1), m), {}),
        dup_ref_pairs: created.filter((o) => o.dupOf && o.id < o.dupOf).length,
      },
      latency_ms: {
        page_steady: pageSteady,
        page_burst: pageBurst,
        page_steady_quarters: quarters,
        intake_to_db_steady: stat(latIn(seenInDb, steadyStart, burstStart)),
        intake_to_db_burst: stat(latIn(seenInDb, burstStart, drainStart)),
        ocr_after_intake: stat(ocrLat),
        approve_http_ok: stat(approveMs),
        reject_http_ok: stat(rejectMs),
      },
      ocr: { recognized: ocrRows.length, ref_ok: ocrRefOk, amount_ok: ocrAmtOk, account_ok: ocrAcctOk },
      backlog_max_platform_open: Math.max(...backlog.map((b) => b.platform_open)),
      outages: outages.rows,
      harness_event_loop_p99_ms: harness,
      machine_noise: machine,
      server: {
        cpu_pct: stat(childMetrics.map((m) => m.cpu_pct)),
        retained: memory,
        event_loop_p99_ms: stat(lagP99),
        event_loop_max_ms: stat(lagMax),
        rss_max_mb: Math.max(...childMetrics.map((m) => m.rss_mb)),
        rss_first_mb: childMetrics[0]?.rss_mb,
        rss_last_mb: childMetrics[childMetrics.length - 1]?.rss_mb,
        exited: childExited,
        log_issues: [...childIssues.entries()].sort((a, b) => b[1] - a[1]).slice(0, 25),
      },
      mock: mockStats,
      bank_ins: v.bankIns,
      decisions: byAction,
      non_200_samples: errSamples,
      http: Object.fromEntries([...httpStats.entries()].map(([k, s]) => [k, { n: s.n, codes: s.codes, ms: stat(s.ms.filter((x) => x > 0)) }])),
      critical,
      invariant_failures: v.fails,
      gate_failures: gate,
      unexpected_errors: unexpectedErrors.slice(0, 40),
    };
    fs.writeFileSync(path.join(TMP, "report.json"), JSON.stringify(report, null, 2));
    const reportDir = path.join(__dirname, "reports");
    fs.mkdirSync(reportDir, { recursive: true });
    const saved = path.join(reportDir, `${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}-${OPT.profile}${OPT.faults ? "-faults" : ""}${OPT.scenario ? "-scenario" : ""}${OPT.cores ? "-cores" + OPT.cores : ""}${OPT.pageCap ? "-cap" + OPT.pageCap : ""}.json`);
    fs.writeFileSync(saved, JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
    const failed = critical.length || v.fails.length || childExited || gate.length;
    for (const g of gate) console.log("[stress] 不及格：" + JSON.stringify(g).slice(0, 500));
    console.log(`[stress] 报告存到 ${saved}`);
    console.log(`[stress] 页面延迟 稳态 ${JSON.stringify(pageSteady)} 突发 ${JSON.stringify(pageBurst)}`);
    console.log(`[stress] 电脑干扰（1 = 没人抢 CPU）${JSON.stringify(machine)}`);
    // 脚本卡顿只会让延迟偏大，所以过了就是过了；没过而且只差在延迟上，才判作废重跑。
    const onlyLatency = gate.length && gate.every((g) => /p99|超过 10 秒/.test(g.rule)) && !critical.length && !v.fails.length && !childExited;
    const voided = failed && onlyLatency && harnessBusy;
    if (voided) console.log(`[stress] ⚠️ 压测脚本自己卡了（p99 ${harness.p99}ms），延迟数字不可信，这一轮作废`);
    console.log(
      failed
        ? `\n[stress] ❌ 不通过：严重 ${critical.length} 条、不变量失败 ${v.fails.length} 条、及格线 ${gate.length} 条不过${childExited ? "、被测进程退出了" : ""}。报告 ${path.join(TMP, "report.json")}`
        : `\n[stress] ✅ 通过。报告 ${path.join(TMP, "report.json")}`
    );
    exitCode = voided ? 3 : failed ? 1 : 0;
  } catch (e) {
    console.error("[stress] 压测本身出错：", e.stack || e);
    exitCode = 2;
  } finally {
    stopping = true;
    child?.kill();
    renderer?.terminate();
    mock.closeAllConnections?.();
    mock.close();
    serverLog.end();
    if (!OPT.keep && exitCode === 0) {
      await sleep(1000);
      try {
        fs.rmSync(TMP, { recursive: true, force: true });
      } catch {}
    }
    setTimeout(() => process.exit(exitCode), 500);
  }
}

main();
