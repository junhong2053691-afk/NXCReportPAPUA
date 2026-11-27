#!/usr/bin/env node
/**
 * 打印盘方 PENDING 单的原始数据形状（只读、全部打码）——「真盘方演练」第 ① 步（CONTEXT.md）。
 *
 * 要回答的问题：盘方的待审单（尤其 **WITHDRAW 提现单**）到底带哪些字段——有没有客人的收款银行、
 * 账号、户名？字段叫什么、嵌在哪一层？看清了再决定接单区提现单显示什么（CONTEXT.md「来单资料」
 * 的提现单一行、「半自动提现」的顺序）。**不按猜的字段名去读**，所以这里把整棵 JSON 原样走一遍。
 *
 * 用法（先让测试会员在玩家前台下一张提现单）：
 *   node scripts/print-platform-pending.js --company=<公司id>
 *   node scripts/print-platform-pending.js --company=<id> --type=DEPOSIT     # 看充值单
 *   node scripts/print-platform-pending.js --company=<id> --type=all --days=3 --rows=5
 *   node scripts/print-platform-pending.js --company=<id> --status=COMPLETED # 对照已完成单的形状
 *
 *   --type    WITHDRAW（默认）/ DEPOSIT / all
 *   --status  PENDING（默认）/ COMPLETED / PROCESSING / REJECTED / CANCELLED
 *   --days    往回拉几天，含今天（默认 2 = 昨天 00:00 到今天 23:59，同快线的待审窗口；盘方上限 31）
 *   --rows    打印几行打码样本（默认 3；字段清单永远按全部拉到的行统计）
 *
 * 设计约束（照 scripts/check-api-access.js，改之前先读那边的文件头）：
 *   1. **不写任何东西**：库用只读方式打开；不 require services/platform.js / db/init.js
 *      （它们会跑迁移，是写操作）；不碰 state 目录、不落文件。
 *   2. **只发一次请求、不重试**（重试 ACCESS_DENIED 可能延长 IP 封禁）。
 *   3. **打码是铁律，没有「不打码」开关**。行里是真客人 / 测试会员的姓名、手机号、账号，输出要能直接
 *      截图发群里。所以除了白名单里的状态 / 类型 / 币种 / 时间 / 金额 / 单号，**所有字符串一律打码**：
 *      每个词只留首字、数字串只留长度和末 2 位、网址只留域名。字段名、层级、类型、长度都保留——
 *      要看的正是这些。凭证（accessToken）从不打印。
 */

require("../server/lib/preferIpv4"); // 与服务同口径：连盘方优先 IPv4
const { dbPath } = require("../server/lib/paths");
const { todayKey, shiftDateKey, setTimezone, getTimezone } = require("../server/lib/dates");

const TX_MODULE = "/transactions/getAllTransactions";
const TIMEOUT_MS = 20000;
const PAGE_SIZE = 50;

// ---------------------------------------------------------------- 打码（纯函数，有测试）

// 这些键的值不是个人信息，原样显示（键名不分大小写、去掉 _ 比较）。
const SAFE_KEY_RE = /^(status|type|transactiontype|txtype|currency|method|paymentmethod|channel|mode|category|source|state|result|success|code|message)$/;
const TIME_KEY_RE = /(date|time|at)$/;
const AMOUNT_KEY_RE = /(amount|amt|balance|fee|total|value|bonus|credit|debit|turnover|rate)$/;
const ID_KEY_RE = /^(id|transactionid|txid|txnid|orderid|refid|referenceid)$/;

function normKey(key) {
  return String(key || "").toLowerCase().replace(/[_\-\s]/g, "");
}

// 一段文字打码：数字串 → ‹N位…末2位›；字母词只留首字；网址只留域名。
function maskText(value) {
  const s = String(value);
  if (!s) return "";
  const url = /^https?:\/\/([^/?#]+)/i.exec(s);
  if (url) return `${s.slice(0, s.indexOf("//") + 2)}${url[1]}/…（${s.length} 字）`;
  return s
    .replace(/\d+/g, (d) => (d.length <= 2 ? "*".repeat(d.length) : `‹${d.length}位…${d.slice(-2)}›`))
    .replace(/[^\s\d‹›…位*@.\-_/:,()+]+/gu, (w) => {
      const chars = [...w];
      return chars[0] + "*".repeat(Math.max(0, chars.length - 1));
    });
}

// 按键名决定一个标量怎么显示。
function maskValue(key, value) {
  if (value === null || value === undefined) return value;
  if (typeof value === "boolean") return value;
  const k = normKey(key);
  // 数字原样，除非它像手机号 / 账号（≥ 5 位整数、又不在金额 / 单号 / 时间这些键上）——盘方可能把手机号存成数字。
  if (typeof value === "number") {
    const plain = AMOUNT_KEY_RE.test(k) || ID_KEY_RE.test(k) || TIME_KEY_RE.test(k) || SAFE_KEY_RE.test(k);
    return !plain && Number.isInteger(value) && Math.abs(value) >= 10000 ? maskText(String(value)) : value;
  }
  const s = String(value);
  if (SAFE_KEY_RE.test(k)) return s;
  if (TIME_KEY_RE.test(k) && /^\d{4}-\d{2}-\d{2}/.test(s)) return s;
  if (AMOUNT_KEY_RE.test(k) && /^-?\d+(\.\d+)?$/.test(s.trim())) return s;
  if (ID_KEY_RE.test(k) && /^[A-Za-z0-9_-]{1,40}$/.test(s)) return s;
  return maskText(s);
}

// 整棵 JSON 打码（结构、键名、数组长度不变）。
function maskDeep(value, key = "") {
  if (Array.isArray(value)) return value.map((v) => maskDeep(v, key));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = maskDeep(v, k);
    return out;
  }
  return maskValue(key, value);
}

function typeOf(v) {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
}

// 字段清单：每个路径（a.b.c / a[]）出现在几行、有值几行、什么类型、一个打码样本、数字串长度。
function fieldInventory(rows) {
  const stats = new Map();
  const visit = (value, path, rowIndex, key) => {
    const t = typeOf(value);
    if (t === "object") {
      for (const [k, v] of Object.entries(value)) visit(v, path ? `${path}.${k}` : k, rowIndex, k);
      return;
    }
    if (t === "array") {
      value.forEach((v) => visit(v, `${path}[]`, rowIndex, key));
      if (!value.length) record(path + "[]", rowIndex, "array(空)", null, key);
      return;
    }
    record(path, rowIndex, t, value, key);
  };
  const record = (path, rowIndex, t, value, key) => {
    if (!stats.has(path)) stats.set(path, { path, rows: new Set(), filled: new Set(), types: new Set(), sample: undefined, digits: new Set() });
    const s = stats.get(path);
    s.rows.add(rowIndex);
    s.types.add(t);
    const filled = value !== null && value !== undefined && String(value).trim() !== "";
    if (filled) {
      s.filled.add(rowIndex);
      if (s.sample === undefined) s.sample = maskValue(key, value);
      const digits = String(value).replace(/\D/g, "");
      if (typeof value === "string" && digits.length >= 5 && /^[\d\s-]+$/.test(String(value).trim())) s.digits.add(digits.length);
    }
  };
  rows.forEach((row, i) => visit(row, "", i, ""));
  return [...stats.values()].map((s) => ({
    path: s.path,
    rows: s.rows.size,
    filled: s.filled.size,
    types: [...s.types].join("|"),
    sample: s.sample,
    digitLengths: [...s.digits].sort((a, b) => a - b),
  }));
}

// 键名像不像收款 / 银行资料（只是给人看的提示，不拿来做任何判断）。
const PAYOUT_HINT_RE = /(bank|account|acc|acct|holder|beneficiary|payee|receiver|recipient|payout|bsb|branch|swift|iban|wallet|card)/i;

// ---------------------------------------------------------------- 参数与数据库（只读）

function fail(msg, code = 4) {
  console.error("[print-platform-pending] " + msg);
  process.exitCode = code;
  throw new Error("__exit__");
}

function parseArgs(argv) {
  const out = { company: "", type: "WITHDRAW", status: "PENDING", days: 2, rows: 3 };
  for (const arg of argv) {
    const m = /^--([a-z-]+)(?:=(.*))?$/.exec(arg);
    if (!m) fail("无法识别的参数：" + arg + "（用法见文件头注释）");
    const [, key, value = ""] = m;
    if (key === "company") out.company = value.trim();
    else if (key === "type") out.type = value.trim().toUpperCase();
    else if (key === "status") out.status = value.trim().toUpperCase();
    else if (key === "days") out.days = Number(value);
    else if (key === "rows") out.rows = Number(value);
    else if (key === "help") {
      console.log(require("fs").readFileSync(__filename, "utf8").split("*/")[0]);
      throw new Error("__exit__");
    } else fail("无法识别的参数：" + arg);
  }
  if (!["WITHDRAW", "DEPOSIT", "ALL"].includes(out.type)) fail("--type 只接受 WITHDRAW / DEPOSIT / all");
  if (!["PENDING", "COMPLETED", "PROCESSING", "REJECTED", "CANCELLED"].includes(out.status)) {
    fail("--status 只接受 PENDING / COMPLETED / PROCESSING / REJECTED / CANCELLED");
  }
  if (!Number.isInteger(out.days) || out.days < 1 || out.days > 31) fail("--days 要是 1 到 31 的整数（盘方窗口上限 31 天）");
  if (!Number.isInteger(out.rows) || out.rows < 0 || out.rows > 50) fail("--rows 要是 0 到 50 的整数");
  return out;
}

function openReadonly(file) {
  try {
    const Database = require("better-sqlite3");
    return new Database(file, { readonly: true, fileMustExist: true });
  } catch (err) {
    if (err && err.code !== "MODULE_NOT_FOUND") throw err;
  }
  const { DatabaseSync } = require("node:sqlite");
  return new DatabaseSync(file, { readOnly: true });
}

// 实例时区存在 app_settings.locale（lib/locale.js）；读不到就沿用默认。日期窗口按它算。
function applyInstanceTimezone(db) {
  try {
    const row = db.prepare("SELECT value FROM app_settings WHERE key = 'locale'").get();
    const tz = row ? JSON.parse(row.value || "{}").timezone : "";
    if (tz) setTimezone(tz);
  } catch (_) {
    /* 老库没有 app_settings：用默认时区 */
  }
}

function pickCompany(db, id) {
  const rows = db.prepare("SELECT * FROM companies ORDER BY sort_order ASC, id ASC").all();
  if (!rows.length) fail("companies 表里没有任何公司");
  if (!id) {
    if (rows.length === 1) return rows[0];
    fail("有多家公司，请用 --company= 指定（库里有：" + rows.map((r) => r.id).join(", ") + "）");
  }
  const hit = rows.find((r) => r.id === id);
  if (!hit) fail("公司不存在：" + id + "（库里有：" + rows.map((r) => r.id).join(", ") + "）");
  return hit;
}

// ---------------------------------------------------------------- 请求（一次、不重试）

async function fetchOnce(company, opts) {
  const apiUrl = String(company.api_url || "").trim();
  const accessId = String(company.access_id || "").trim();
  const accessToken = String(company.access_token || "").trim();
  if (!apiUrl || !accessId || !accessToken) fail("这家公司的 API 域名 / accessId / accessToken 不全，先在「公司 / API」页填好");

  const today = todayKey();
  const form = new FormData();
  form.append("module", TX_MODULE);
  const merchantId = String(company.merchant_id || "").trim(); // 与 services/platform.js 一致：填了才发
  if (merchantId) form.append("merchantId", merchantId);
  form.append("accessId", accessId);
  form.append("accessToken", accessToken);
  form.append("pageIndex", "0");
  form.append("pageSize", String(PAGE_SIZE));
  form.append("status", opts.status);
  if (opts.type !== "ALL") form.append("type", opts.type);
  form.append("sDate", shiftDateKey(today, -(opts.days - 1)) + " 00:00:00");
  form.append("eDate", today + " 23:59:59");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let text;
  try {
    const res = await fetch(apiUrl, { method: "POST", body: form, signal: controller.signal, headers: { connection: "close" } });
    text = await res.text();
    if (res.status >= 500) fail("盘方 HTTP " + res.status, 3);
  } catch (err) {
    if (err && err.message === "__exit__") throw err;
    fail(err && err.name === "AbortError" ? `请求超时（${TIMEOUT_MS}ms）` : "网络错误：" + (err && err.message), 3);
  } finally {
    clearTimeout(timer);
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    fail("盘方返回的不是 JSON（" + text.length + " 字节），检查 API 域名", 3); // 不打 body
  }
  if (json.status !== "SUCCESS") {
    // 只取盘方的 message 字段，不打整个 body。被拒时它会回显盘方看到的源 IP。
    const msg = (json.data && (json.data.message || json.data.msg)) || json.message || json.msg || json.status || "API error";
    fail("盘方拒绝：" + String(msg), 2);
  }
  const data = json.data || {};
  const rows = data.transactions || data.list || data.records || [];
  return {
    rows: Array.isArray(rows) ? rows : [],
    dataKeys: Object.keys(data),
    totalPage: data.totalPage ?? data.totalPages ?? null,
    window: { from: shiftDateKey(today, -(opts.days - 1)), to: today },
  };
}

// ---------------------------------------------------------------- 输出

function render(company, opts, result) {
  const { rows } = result;
  const line = "=".repeat(78);
  console.log("");
  console.log(line);
  console.log("盘方 " + opts.status + " 单原始形状（只读，已打码）");
  console.log("  公司   : " + company.id + (company.name ? "（" + maskText(company.name) + "）" : ""));
  console.log("  条件   : status=" + opts.status + "  type=" + (opts.type === "ALL" ? "全部" : opts.type)
    + "  " + result.window.from + " 00:00 ~ " + result.window.to + " 23:59（" + getTimezone() + "）");
  console.log("  拉到   : " + rows.length + " 行（只拉第 1 页、每页 " + PAGE_SIZE + "）"
    + (result.totalPage ? "  盘方总页数 " + result.totalPage : ""));
  console.log("  data 键: " + (result.dataKeys.join(", ") || "—"));
  console.log(line);
  if (!rows.length) {
    console.log("没有符合条件的单。先让测试会员在玩家前台下一张" + (opts.type === "DEPOSIT" ? "充值" : "提现") + "单，或加大 --days。");
    return;
  }

  const byType = {};
  for (const r of rows) {
    const t = String((r && (r.type || r.transactionType || r.txType)) || "?").toUpperCase();
    byType[t] = (byType[t] || 0) + 1;
  }
  console.log("按类型 : " + Object.entries(byType).map(([t, n]) => t + " " + n).join(" / "));
  console.log("");

  const inventory = fieldInventory(rows);
  console.log("字段清单（路径 · 出现行数 / 有值行数 · 类型 · 打码样本）");
  console.log("-".repeat(78));
  for (const f of inventory) {
    const hint = PAYOUT_HINT_RE.test(f.path) ? "  ← 像收款资料" : "";
    const digits = f.digitLengths.length ? `  [数字串 ${f.digitLengths.join("/")} 位]` : "";
    const sample = f.sample === undefined ? "（全空）" : JSON.stringify(f.sample);
    console.log(`${f.path}  ·  ${f.rows}/${f.filled}  ·  ${f.types}  ·  ${sample}${digits}${hint}`);
  }
  console.log("-".repeat(78));
  const payout = inventory.filter((f) => PAYOUT_HINT_RE.test(f.path) && f.filled > 0);
  console.log(payout.length
    ? "像收款资料、且有值的字段：" + payout.map((f) => f.path).join(", ")
    : "没有任何「像收款资料」的字段有值（键名里没有 bank / account / holder / beneficiary / payee …）。");

  const n = Math.min(opts.rows, rows.length);
  if (n) {
    console.log("");
    console.log(`打码样本（前 ${n} 行，结构与键名原样）`);
    console.log("-".repeat(78));
    rows.slice(0, n).forEach((r, i) => {
      console.log(`#${i + 1}`);
      console.log(JSON.stringify(maskDeep(r), null, 2));
    });
  }
  console.log("");
  console.log("提示：截图前再扫一眼；打码只认键名白名单，盘方若在别的键里塞了个人信息，这里也已经打码。");
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const file = dbPath();
  let db;
  try {
    db = openReadonly(file);
  } catch (err) {
    fail("打不开数据库：" + file + "\n  " + (err && err.message ? err.message : String(err)));
  }
  let company;
  try {
    applyInstanceTimezone(db);
    company = pickCompany(db, opts.company);
  } finally {
    try { db.close(); } catch (_) { /* 只读句柄 */ }
  }
  const result = await fetchOnce(company, opts);
  render(company, opts, result);
}

if (require.main === module) {
  // 不用 process.exit()：Windows 上强杀事件循环会让 undici 的 socket 触发 libuv 断言、冲掉退出码
  // （check-api-access.js 末尾有详细说明）。
  main().catch((err) => {
    if (err && err.message === "__exit__") return;
    console.error("[print-platform-pending] 未预期的错误：" + (err && err.stack ? err.stack : String(err)));
    process.exitCode = 4;
  });
}

module.exports = { maskText, maskValue, maskDeep, fieldInventory, PAYOUT_HINT_RE };
