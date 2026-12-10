#!/usr/bin/env node
// 极限压测：PAPUA 每秒 3～5 单（2026-12-09 用户要求「没有任何容错率」）。
//
//   node scripts/stress/run.js                       默认：稳态 3 分钟（每秒 3～5 单）+ 突发 30 秒（每秒 12 单）
//   node scripts/stress/run.js --minutes=10 --faults 加盘方故障注入（列表 502 / 慢 / 坏 JSON，回写回包丢失）
//   其他参数：--burst=12 --burst-seconds=30 --operators=8 --tabs=3 --port=3101 --mock-port=3199 --keep
//
// 全部在本机、全部是假数据，**不碰真盘方、不碰真库**：
//   - 子进程（server-entry.js）在临时目录的新库上跑真的 server/index.js；
//   - 本进程当假盘方（Wallet External API 的三个模块 + 单据图 CDN），按节奏造单，模拟客户取消 / 盘方后台直接审 /
//     PROCESSING / 晚传单据 / 一图两用（同 REF 骗分）；
//   - N 个模拟员工登录后照接单区的用法审批 / 驳回，故意制造并发撞车（同一张单两人同时点、审批撞驳回、
//     同 REF 两张单同时审、同一户口两张提现同时审）；
//   - M 个模拟浏览器标签页开推送流 + 2 秒 / 8 秒轮询 + 拉缩略图，量「来单 → 页面看得到」的真实延迟。
// 跑完逐张对账（盘方真相 vs 本地库），任何一条不变量破了就退出码 1。

const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const { spawn } = require("child_process");

const ROOT = path.join(__dirname, "..", "..");
const argv = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const m = a.match(/^--([^=]+)(?:=(.*))?$/);
    return m ? [m[1], m[2] === undefined ? true : m[2]] : [a, true];
  })
);
const OPT = {
  minutes: Number(argv.minutes ?? 3),
  burst: Number(argv.burst ?? 12),
  burstSeconds: Number(argv["burst-seconds"] ?? 30),
  operators: Number(argv.operators ?? 8),
  tabs: Number(argv.tabs ?? 3),
  port: Number(argv.port ?? 3101),
  mockPort: Number(argv["mock-port"] ?? 3199),
  faults: Boolean(argv.faults),
  keep: Boolean(argv.keep),
  drainSeconds: Number(argv["drain-seconds"] ?? 240),
  ocrWorkers: argv["ocr-workers"] != null ? Number(argv["ocr-workers"]) : null, // 不给就用 config.json 的 slipOcrWorkers
};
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
function pct(arr, p) {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]);
}
const stat = (arr) => ({ n: arr.length, p50: pct(arr, 50), p90: pct(arr, 90), p99: pct(arr, 99), max: arr.length ? Math.round(Math.max(...arr)) : null });

// ---- 渠道（真实路径建：POST /api/banks、整组设实时收款、admin 校正余额）----------------
const ACCOUNTS = [
  { key: "live1", bank_branch: "BSP968", account_name: "STRESS LIVE 1", account_number: "0001393052", seed: 800, live: true },
  { key: "live2", bank_branch: "BSP968", account_name: "STRESS LIVE 2", account_number: "0001393053", seed: 800, live: true },
  { key: "live3", bank_branch: "BSP968", account_name: "STRESS LIVE 3", account_number: "0001393054", seed: 800, live: true },
  { key: "payout", bank_branch: "BSP101", account_name: "STRESS PAYOUT", account_number: "0001400001", seed: 900, live: false },
];
const TRANSFER_FEE = 1.5;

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
const OPEN = new Set(["PENDING", "PROCESSING"]);
let nextOrderId = 910000000;
const usedRefs = [];
const mockStats = { list: 0, listPending: 0, lookup: 0, update: 0, updateApplied: 0, users: 0, cdn: 0, faults: {} };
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
  if (o.ref) usedRefs.push(o.ref);
  return o;
}
function setStatus(o, st, by) {
  o.history.push([Date.now(), o.status, st, by]);
  o.status = st;
  if (!OPEN.has(st)) {
    o.closedBy = by;
    o.closedAt = Date.now();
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
const okBody = (data) => JSON.stringify({ status: "SUCCESS", data });
const errBody = (message) => JSON.stringify({ status: "ERROR", data: { message } });

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks);
}

let fontBuf = null;
let Resvg = null;
const slipCache = new Map();
async function initRender() {
  const resvg = require("@resvg/resvg-wasm");
  await resvg.initWasm(fs.readFileSync(require.resolve("@resvg/resvg-wasm/index_bg.wasm")));
  Resvg = resvg.Resvg;
  for (const f of ["C:/Windows/Fonts/arial.ttf", "C:/Windows/Fonts/segoeui.ttf", "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"]) {
    if (fs.existsSync(f)) {
      fontBuf = fs.readFileSync(f);
      break;
    }
  }
  if (!fontBuf) throw new Error("找不到可用字体，渲染不了单据图");
}
function wrap(text, width) {
  const out = [];
  let line = "";
  for (const w of text.split(" ")) {
    if ((line + " " + w).trim().length > width) {
      out.push(line.trim());
      line = w;
    } else line += " " + w;
  }
  if (line.trim()) out.push(line.trim());
  return out;
}
function renderPng(lines) {
  const W = 760;
  const H = 60 + lines.length * 46;
  const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><rect width="100%" height="100%" fill="#ffffff"/>${lines
    .map((l, i) => `<text x="24" y="${50 + i * 46}" font-family="Arial" font-size="30" fill="#111">${esc(l)}</text>`)
    .join("")}</svg>`;
  const r = new Resvg(svg, { font: { fontBuffers: [fontBuf], loadSystemFonts: false, defaultFontFamily: "Arial" } });
  const png = Buffer.from(r.render().asPng());
  r.free();
  return png;
}
function slipPng(o) {
  const key = o.id + ":" + o.slipVersion;
  if (!slipCache.has(key)) {
    const text = `You have made a 3rd Party Transfer of PGK${o.amount.toFixed(2)} from XX424 to BSP ${o.account} Desc: ${o.user.username} Ref No: ${o.ref}`;
    slipCache.set(key, renderPng(["BSP", ...wrap(text, 40)]));
  }
  return slipCache.get(key);
}
let payoutSlip = null;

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
        const png = slipPng({ ...o, slipVersion: Number(m[2]) });
        res.writeHead(200, { "content-type": "image/png", "content-length": png.length }).end(png);
        return;
      }
      const buf = await readBody(req);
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
      const send = (body) => res.writeHead(200, { "content-type": "application/json" }).end(body);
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
        const inWindow = (o) => (!Number.isFinite(from) || o.createdAt >= from) && (!Number.isFinite(to) || o.createdAt <= to + 999);
        let rows;
        if (String(call.status || "").toUpperCase() === "PENDING") {
          mockStats.listPending++;
          rows = [...orders.values()].filter((o) => o.status === "PENDING" && inWindow(o));
        } else {
          // 不带 status：外部 API 只回 COMPLETED（文档行为）。
          const type = String(call.type || "").toUpperCase();
          rows = [...orders.values()].filter((o) => o.status === "COMPLETED" && (!type || o.type === type) && inWindow(o));
        }
        rows.sort((a, b) => b.createdAt - a.createdAt); // 新的在前：翻页期间来新单会把旧单往后挤
        const size = Math.max(1, Number(call.pageSize || 200));
        const page = Math.max(0, Number(call.pageIndex || 0));
        const totalPage = Math.max(1, Math.ceil(rows.length / size));
        return send(okBody({ transactions: rows.slice(page * size, page * size + size).map(toApi), totalPage }));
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
  return new Promise((resolve) => server.listen(OPT.mockPort, "127.0.0.1", () => resolve(server)));
}

// ---- 被测进程 -----------------------------------------------------------------
const serverLog = fs.createWriteStream(path.join(TMP, "server.log"));
const childMetrics = [];
const childIssues = new Map();
let childExited = null;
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
function startChild() {
  const child = spawn(process.execPath, ["--expose-gc", path.join(__dirname, "server-entry.js")], {
    cwd: ROOT,
    env: { ...process.env, NODE_ENV: "development", STRESS_MOCK_PORT: String(OPT.mockPort) },
    stdio: ["ignore", "pipe", "pipe"],
  });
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
  child.on("exit", (code, sig) => (childExited = { code, sig, at: Date.now() }));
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
function track(key, status, ms) {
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
function client(cookie) {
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
    try {
      const r = await fetch(BASE + url, init);
      status = r.status;
      const text = await r.text();
      try {
        data = JSON.parse(text);
      } catch {
        data = { raw: text.slice(0, 200) };
      }
    } catch (e) {
      status = "NETERR";
      data = { error: e.message };
    }
    track(method + " " + url.replace(/\/\d{6,}/g, "/:id").replace(/\?.*$/, ""), status, Date.now() - t0);
    return { status, data };
  };
}

// ---- 观测：库里第一次出现 / OCR 完成 / 页面第一次看到 -------------------------------------
const seenInDb = new Map(); // tx_id → ms
const ocrDoneAt = new Map();
const visibleAt = new Map();
const backlog = [];
let monitorDb = null;
let lastPendingId = 0;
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
  for (const r of monitorDb
    .prepare("SELECT tx_id FROM bank_tx_pending WHERE company_id = ? AND tx_type = 'DEPOSIT' AND ocr_status IN ('done','failed') AND state = 'pending'")
    .all(CID)) {
    if (!ocrDoneAt.has(r.tx_id)) ocrDoneAt.set(r.tx_id, now);
  }
}

// ---- 模拟浏览器标签页：推送流 + 轮询 + 缩略图 ------------------------------------------
let stopping = false;
async function runTab(idx, call, cookie) {
  let lastSig = "";
  const receiptsFetched = new Set();
  const refresh = async () => {
    const c = await call("GET", "/api/banks/pending-counts?lite=1");
    const sig = c.data?.pending_sig ?? JSON.stringify(c.data);
    if (sig === lastSig) return;
    lastSig = sig;
    const list = await call("GET", "/api/banks/pending-tx");
    const now = Date.now();
    for (const r of list.data?.rows || []) {
      if (!visibleAt.has(r.tx_id)) visibleAt.set(r.tx_id, now);
      if (r.attachment_url && !receiptsFetched.has(r.tx_id + r.attachment_url)) {
        receiptsFetched.add(r.tx_id + r.attachment_url);
        call("GET", `/api/banks/pending-tx/${r.tx_id}/receipt`);
      }
    }
  };
  let busy = false;
  const kick = async () => {
    if (busy) return;
    busy = true;
    try {
      await refresh();
    } finally {
      busy = false;
    }
  };
  // 推送流（和 bank-ledger.js 一样用 fetch 读流，带 X-Company-Id）。
  (async () => {
    while (!stopping) {
      try {
        const ctl = new AbortController();
        const stopTimer = setInterval(() => stopping && ctl.abort(), 500);
        const r = await fetch(BASE + "/api/banks/pending-stream", { headers: { cookie, "x-company-id": CID }, signal: ctl.signal });
        track("GET /api/banks/pending-stream", r.status, 0);
        const reader = r.body.getReader();
        const dec = new TextDecoder();
        let buf = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let cut;
          while ((cut = buf.indexOf("\n\n")) >= 0) {
            const block = buf.slice(0, cut);
            buf = buf.slice(cut + 2);
            if (/^event: pending$/m.test(block)) kick();
          }
        }
        clearInterval(stopTimer);
      } catch (e) {
        if (!stopping) track("GET /api/banks/pending-stream", "STREAM_ERR", 0);
      }
      if (!stopping) await sleep(1000);
    }
  })();
  let tick = 0;
  while (!stopping) {
    await sleep(2000);
    tick++;
    kick();
    if (tick % 4 === idx % 4) call("GET", "/api/banks/pending-counts");
  }
}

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
  if (res.status === 500 || res.status === "NETERR") return "error";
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

async function runOperator(idx, call, ops) {
  while (!stopping) {
    await sleep(rand(300, 700));
    const list = await call("GET", "/api/banks/pending-tx");
    const rows = list.data?.rows || [];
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
      if (done) handled.add(row.tx_id);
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
    }
    const rest = t0 + 1000 - Date.now();
    if (rest > 0) await sleep(rest);
  }
}

// ---- 对账 ---------------------------------------------------------------------
function verify() {
  const Database = require("better-sqlite3");
  const db = new Database(process.env.TRADER_DB, { readonly: true });
  const local = new Map(db.prepare("SELECT * FROM bank_tx_pending WHERE company_id = ?").all(CID).map((r) => [r.tx_id, r]));
  const ledger = db.prepare("SELECT * FROM bank_ledger WHERE company_id = ?").all(CID);
  const logRows = db.prepare("SELECT * FROM bank_balance_log").all();
  const accounts = db.prepare("SELECT * FROM bank_accounts WHERE company_id = ?").all(CID);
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
      const quickClose = o.closedAt && o.closedAt - o.createdAt < 2500 && o.status !== "COMPLETED";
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
    if (o.status === "REJECTED" && o.closedBy === "nxc" && row.state !== "rejected") fail("NXC 驳回了、本地没记驳回", { tx: o.id, local: row.state });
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
    if (String(l.status).toLowerCase() === "deposit" && l.slip_ref) refCount.set(l.slip_ref, (refCount.get(l.slip_ref) || 0) + 1);
  }
  for (const [ref, n] of refCount) if (n > 1) fail("同一个单据 REF 入账了不止一次", { ref, n });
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
    const fromLedger = ledger
      .filter((l) => l.bank_account_id === id)
      .reduce((s, l) => s + cents(l.amount_in) - cents(l.amount_out) + cents(l.trf_amount) - cents(l.help_amount), 0);
    if (cents(row.balance) !== expected || fromLedger !== expected) {
      fail("户口余额和盘方真相对不上", { account: acct.key, balance_col: row.balance, ledger_sum: fromLedger / 100, expected: expected / 100 });
    }
    if (row.balance < 0) fail("户口余额变负", { account: acct.key, balance: row.balance });
  }
  return { fails, localCount: local.size };
}

// ---- 主流程 -------------------------------------------------------------------
async function main() {
  console.log(`[stress] 临时目录 ${TMP}`);
  console.log(`[stress] 参数 ${JSON.stringify(OPT)}`);
  await initRender();
  payoutSlip = renderPng(["BSP Internet Banking", "Internal Fund Transfer", "Reference Number : 2633201000273003", "Amount : PGK100.00"]);
  seedCompany();
  const mock = await startMock();
  const child = startChild();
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
    tabCookies.forEach((c, i) => runTab(i, client(c), c));
    const opLoops = ops.map((call, i) => runOperator(i + 1, call, ops));

    const progress = setInterval(() => {
      const m = childMetrics[childMetrics.length - 1] || {};
      const open = [...orders.values()].filter((o) => OPEN.has(o.status)).length;
      console.log(
        `[stress] ${new Date().toISOString().slice(11, 19)} 已造 ${orders.size} 单 · 盘方待审 ${open} · 已决定 ${decisions.length} · 严重 ${critical.length} · 事件循环 p99 ${m.lag_p99}ms max ${m.lag_max}ms · RSS ${m.rss_mb}MB`
      );
    }, 10000);

    const t0 = Date.now();
    phaseLog.push(["steady", Date.now()]);
    await generate(OPT.minutes * 60, () => randInt(3, 5));
    phaseLog.push(["burst", Date.now()]);
    console.log(`[stress] 突发：每秒 ${OPT.burst} 单 × ${OPT.burstSeconds} 秒`);
    await generate(OPT.burstSeconds, OPT.burst);
    phaseLog.push(["drain", Date.now()]);
    console.log("[stress] 停止造单，等员工把队列清空…");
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
    const lat = (map) => created.filter((o) => map.has(o.id)).map((o) => map.get(o.id) - o.createdAt);
    const ocrLat = created.filter((o) => ocrDoneAt.has(o.id) && seenInDb.has(o.id)).map((o) => ocrDoneAt.get(o.id) - seenInDb.get(o.id));
    const burstStart = phaseLog.find((p) => p[0] === "burst")[1];
    const latIn = (map, from, to) => created.filter((o) => map.has(o.id) && o.createdAt >= from && o.createdAt < to).map((o) => map.get(o.id) - o.createdAt);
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
        intake_to_db_steady: stat(latIn(seenInDb, steadyStart, burstStart)),
        intake_to_db_burst: stat(latIn(seenInDb, burstStart, drainStart)),
        visible_in_page_steady: stat(latIn(visibleAt, steadyStart, burstStart)),
        visible_in_page_burst: stat(latIn(visibleAt, burstStart, drainStart)),
        ocr_after_intake: stat(ocrLat),
        approve_http_ok: stat(approveMs),
        reject_http_ok: stat(rejectMs),
      },
      ocr: { recognized: ocrRows.length, ref_ok: ocrRefOk, amount_ok: ocrAmtOk, account_ok: ocrAcctOk },
      backlog_max_platform_open: Math.max(...backlog.map((b) => b.platform_open)),
      server: {
        event_loop_p99_ms: stat(lagP99),
        event_loop_max_ms: stat(lagMax),
        rss_max_mb: Math.max(...childMetrics.map((m) => m.rss_mb)),
        rss_first_mb: childMetrics[0]?.rss_mb,
        rss_last_mb: childMetrics[childMetrics.length - 1]?.rss_mb,
        exited: childExited,
        log_issues: [...childIssues.entries()].sort((a, b) => b[1] - a[1]).slice(0, 25),
      },
      mock: mockStats,
      decisions: byAction,
      non_200_samples: errSamples,
      http: Object.fromEntries([...httpStats.entries()].map(([k, s]) => [k, { n: s.n, codes: s.codes, ms: stat(s.ms.filter((x) => x > 0)) }])),
      critical,
      invariant_failures: v.fails,
    };
    fs.writeFileSync(path.join(TMP, "report.json"), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
    const failed = critical.length || v.fails.length || childExited;
    console.log(
      failed
        ? `\n[stress] ❌ 不通过：严重 ${critical.length} 条、不变量失败 ${v.fails.length} 条${childExited ? "、被测进程退出了" : ""}。报告 ${path.join(TMP, "report.json")}`
        : `\n[stress] ✅ 通过。报告 ${path.join(TMP, "report.json")}`
    );
    exitCode = failed ? 1 : 0;
  } catch (e) {
    console.error("[stress] 压测本身出错：", e.stack || e);
    exitCode = 2;
  } finally {
    stopping = true;
    child.kill();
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
