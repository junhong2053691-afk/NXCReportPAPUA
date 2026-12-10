#!/usr/bin/env node
/**
 * 一次性试传：用外部 API 审批一张提现单，同时附上我方付款回单（2026-12-07）。
 *
 * 要回答的问题：JK 后台（BO）传提现回单，是在审批时随 /transactions/update 一起发 `slip[]` 文件
 * （读 BO 前端 admin.js v=10322 的 views/transactions/update 得知：提现选 COMPLETED 才出现
 * `<input type="file" multiple name="slip[]">`，前端限 5 张）。BO 用的是登录状态；外部 API 用
 * accessId / accessToken 调同一个 module 时，盘方收不收 `slip[]`？文档没写，只能拿真单试一次。
 *
 * ⚠️ 加了 --yes 之后，这张单会在盘方被**真的审批成 COMPLETED**（会员那边显示已出款），**不能撤回**，
 *    盘方「已处理的单不能再改」。所以只拿一张**钱已经付出去、本来就要审批**的提现单来试。
 *    本脚本**不写本地账**：试完照常在接单区点审批入账（直连开着时，审批会发现盘方已完成，核实后直接入账）。
 *
 * 用法：
 *   node scripts/try-withdraw-slip-upload.js --company=<公司id> --tx=<盘方单号> --slip=<图片路径> [--slip=<第2张> …]
 *       只演练：查盘方这张单的当前状态、检查图片，打印将要发什么。不改任何东西。
 *   node scripts/try-withdraw-slip-upload.js --company=<id> --tx=<单号> --slip=a.jpg --slip=b.png --yes
 *       真的发：/transactions/update status=COMPLETED + slip[]，然后再查一次状态，看 details 里有没有回单。
 *
 *   --slip     1 到 5 张，只收位图（jpg / png / gif / webp / bmp，按文件头识别，不看扩展名），每张 ≤ 10MB
 *   --remarks  盘方备注（≤ 100 字），默认「NXC Report 回单试传」
 *   --yes      真的发送
 *
 * 设计约束（照 scripts/print-platform-pending.js）：
 *   1. 本地库只读打开，不 require services/platform.js / db/init.js（它们会跑迁移）。
 *   2. 写请求**只发一次、绝不重试**：回包丢了也可能已经生效，重发只会撞「已处理」。
 *      结果不明时会再查一次状态告诉你。
 *   3. 只打印状态、类型、金额、单号与字段名；名字 / 账号 / 网址一律打码，凭证从不打印。
 */

require("../server/lib/preferIpv4"); // 与服务同口径：连盘方优先 IPv4
const fs = require("fs");
const path = require("path");
const { dbPath } = require("../server/lib/paths");
const { todayKey, shiftDateKey, setTimezone, getTimezone } = require("../server/lib/dates");
const { maskText } = require("./print-platform-pending");

const TX_MODULE = "/transactions/getAllTransactions";
const UPDATE_MODULE = "/transactions/update";
const MAX_SLIPS = 5; // BO 前端「Maximum 5 files.」
const MAX_BYTES = 10 * 1024 * 1024;
const READ_TIMEOUT_MS = 20000;
const WRITE_TIMEOUT_MS = 60000; // 带图上传，给长一点
const OPEN_STATUSES = new Set(["PENDING", "PROCESSING"]);

// ---------------------------------------------------------------- 图片检查（纯函数）

/** 按文件头认位图，认不出返回 ""。SVG / PDF / 改了扩展名的文件都认不出。 */
function sniffImageType(buf) {
  if (!buf || buf.length < 12) return "";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  const head6 = buf.slice(0, 6).toString("latin1");
  if (head6 === "GIF87a" || head6 === "GIF89a") return "image/gif";
  if (buf.slice(0, 4).toString("latin1") === "RIFF" && buf.slice(8, 12).toString("latin1") === "WEBP") return "image/webp";
  if (buf[0] === 0x42 && buf[1] === 0x4d) return "image/bmp";
  return "";
}

const EXT_OF = { "image/jpeg": ".jpg", "image/png": ".png", "image/gif": ".gif", "image/webp": ".webp", "image/bmp": ".bmp" };

/** 读并检查回单图片，返回 [{ file, name, type, size, buf }]；有问题抛 Error（文案给人看）。 */
function loadSlips(files) {
  if (!files.length) throw new Error("至少要一张回单：--slip=<图片路径>");
  if (files.length > MAX_SLIPS) throw new Error(`回单最多 ${MAX_SLIPS} 张（JK 后台同样限 ${MAX_SLIPS} 张），你给了 ${files.length} 张`);
  return files.map((file, i) => {
    const abs = path.resolve(file);
    let stat;
    try {
      stat = fs.statSync(abs);
    } catch {
      throw new Error(`第 ${i + 1} 张找不到：${abs}`);
    }
    if (!stat.isFile()) throw new Error(`第 ${i + 1} 张不是文件：${abs}`);
    if (stat.size === 0) throw new Error(`第 ${i + 1} 张是空文件：${abs}`);
    if (stat.size > MAX_BYTES) throw new Error(`第 ${i + 1} 张超过 10MB（${(stat.size / 1048576).toFixed(1)}MB）：${abs}`);
    const buf = fs.readFileSync(abs);
    const type = sniffImageType(buf);
    if (!type) throw new Error(`第 ${i + 1} 张不是 jpg / png / gif / webp / bmp 图片（按文件头判断）：${abs}`);
    return { file: abs, name: `slip${i + 1}${EXT_OF[type]}`, type, size: stat.size, buf };
  });
}

// ---------------------------------------------------------------- 参数与数据库（只读）

function fail(msg, code = 4) {
  console.error("[try-withdraw-slip-upload] " + msg);
  process.exitCode = code;
  throw new Error("__exit__");
}

function parseArgs(argv) {
  const out = { company: "", tx: "", slips: [], remarks: "NXC Report 回单试传", yes: false };
  for (const arg of argv) {
    const m = /^--([a-z-]+)(?:=(.*))?$/s.exec(arg);
    if (!m) fail("无法识别的参数：" + arg + "（用法见文件头注释）");
    const [, key, value = ""] = m;
    if (key === "company") out.company = value.trim();
    else if (key === "tx") out.tx = value.trim();
    else if (key === "slip") out.slips.push(value.trim());
    else if (key === "remarks") out.remarks = value.trim();
    else if (key === "yes") out.yes = true;
    else if (key === "help") {
      console.log(fs.readFileSync(__filename, "utf8").split("*/")[0]);
      throw new Error("__exit__");
    } else fail("无法识别的参数：" + arg);
  }
  if (!/^\d{1,20}$/.test(out.tx)) fail("--tx 要填盘方单号（纯数字）");
  if ([...out.remarks].length > 100) fail("--remarks 最多 100 字（盘方上限）");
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

function localPending(db, companyId, txId) {
  try {
    return db.prepare("SELECT * FROM bank_tx_pending WHERE company_id = ? AND tx_id = ?").get(companyId, txId) || null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- 请求

function credentials(company) {
  const apiUrl = String(company.api_url || "").trim();
  const accessId = String(company.access_id || "").trim();
  const accessToken = String(company.access_token || "").trim();
  if (!apiUrl || !accessId || !accessToken) fail("这家公司的 API 域名 / accessId / accessToken 不全，先在「公司 / API」页填好");
  return { apiUrl, accessId, accessToken, merchantId: String(company.merchant_id || "").trim() };
}

function baseForm(cred, module) {
  const form = new FormData();
  form.append("module", module);
  if (cred.merchantId) form.append("merchantId", cred.merchantId); // 与 services/platform.js 一致：填了才发
  form.append("accessId", cred.accessId);
  form.append("accessToken", cred.accessToken);
  return form;
}

/** 发一次，返回 { ok, kind, message, data }，不抛（与 platform.js 的 apiCallOnce 同口径）。 */
async function postOnce(cred, form, timeoutMs) {
  let text;
  try {
    const res = await fetch(cred.apiUrl, {
      method: "POST",
      body: form,
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
      headers: { connection: "close" },
    });
    text = await res.text();
    if (res.status >= 500) return { ok: false, kind: "unknown", message: "HTTP " + res.status };
  } catch (e) {
    const timedOut = e && (e.name === "TimeoutError" || e.name === "AbortError");
    return { ok: false, kind: "unknown", message: timedOut ? `超时（${timeoutMs}ms）` : "网络错误：" + (e.message || e) };
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, kind: "unknown", message: `回包不是 JSON（${text.length} 字节）` }; // 不打 body
  }
  if (json.status === "SUCCESS") return { ok: true, data: json.data || json };
  const msg = (json.data && (json.data.message || json.data.msg)) || json.message || json.msg || json.status || "API error";
  return { ok: false, kind: "rejected", message: String(msg) };
}

/** 按单号查盘方这张单（status=ANY，与 platformPending.fetchPlatformTxStatus 同一种查法）。 */
async function fetchTx(cred, txId, txTime) {
  const today = todayKey();
  const txDay = String(txTime || "").slice(0, 10);
  let start = /^\d{4}-\d{2}-\d{2}$/.test(txDay) ? shiftDateKey(txDay, -1) : shiftDateKey(today, -30);
  const floor = shiftDateKey(today, -30);
  if (start < floor) start = floor;
  const form = baseForm(cred, TX_MODULE);
  form.append("transactionId", txId);
  form.append("status", "ANY");
  form.append("sDate", `${start} 00:00:00`);
  form.append("eDate", `${today} 23:59:59`);
  const r = await postOnce(cred, form, READ_TIMEOUT_MS);
  if (!r.ok) return r;
  const rows = (r.data && (r.data.transactions || r.data.list || r.data.records)) || [];
  const hit = rows.find((t) => String(t.id || t.transactionId || t.txId || "") === String(txId)) || null;
  return { ok: true, tx: hit };
}

function parseDetails(tx) {
  const raw = tx && tx.details;
  if (!raw) return {};
  if (typeof raw === "object") return raw;
  try {
    return JSON.parse(raw) || {};
  } catch {
    return {};
  }
}

/** details 里像回单的字段：只报键名、张数、网址域名。 */
function slipSummary(tx) {
  const details = parseDetails(tx);
  const keys = Object.keys(details);
  const slipKeys = keys.filter((k) => /slip|receipt|attach|image|proof/i.test(k));
  const parts = slipKeys.map((k) => {
    const v = details[k];
    const list = Array.isArray(v) ? v : v ? [v] : [];
    return `${k}: ${list.length} 个（${list.map((u) => maskText(String(u))).join("；") || "空"}）`;
  });
  return { keys, slipKeys, text: parts.join("\n           ") };
}

function describeTx(tx) {
  if (!tx) return "盘方查不到这张单";
  const user = tx.user || {};
  return [
    `单号 ${tx.id}`,
    `类型 ${String(tx.type || "?").toUpperCase()}`,
    `状态 ${String(tx.status || "?").toUpperCase()}`,
    `金额 ${tx.amount ?? parseDetails(tx).amount ?? "?"}`,
    `会员 ${maskText(user.username || user.name || tx.username || "?")}`,
    `下单 ${tx.createdDateTime || tx.createdAt || tx.datetime || "?"}`,
  ].join(" · ");
}

// ---------------------------------------------------------------- 主流程

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  let slips;
  try {
    slips = loadSlips(opts.slips);
  } catch (err) {
    fail(err.message);
  }

  const file = dbPath();
  let db;
  try {
    db = openReadonly(file);
  } catch (err) {
    fail("打不开数据库：" + file + "\n  " + (err && err.message ? err.message : String(err)));
  }
  let company;
  let local;
  try {
    applyInstanceTimezone(db);
    company = pickCompany(db, opts.company);
    local = localPending(db, company.id, opts.tx);
  } finally {
    try { db.close(); } catch (_) { /* 只读句柄 */ }
  }
  const cred = credentials(company);

  const line = "=".repeat(78);
  console.log("");
  console.log(line);
  console.log(`提现回单试传${opts.yes ? "（真的发送）" : "（只演练，不改任何东西）"}`);
  console.log(`  公司   : ${company.id}（时区 ${getTimezone()}）`);
  console.log(`  本地   : ${local ? `接单区有这张单 · ${local.tx_type} · 本地状态 ${local.state} · 平台状态 ${local.platform_status || "—"}` : "接单区没有这张单（不影响试传）"}`);
  console.log(`  回单   : ${slips.length} 张`);
  slips.forEach((s, i) => console.log(`           ${i + 1}. ${path.basename(s.file)} → 以 ${s.name} 发送 · ${s.type} · ${(s.size / 1024).toFixed(0)}KB`));
  console.log(line);

  // ① 先查盘方当前状态：必须是提现、还没处理。
  const before = await fetchTx(cred, opts.tx, local && local.tx_time);
  if (!before.ok) fail(`查盘方状态失败（${before.message}）。什么都没发。`, before.kind === "unknown" ? 3 : 2);
  console.log("发送前 : " + describeTx(before.tx));
  if (!before.tx) fail("盘方查不到这张单（单号写错、或下单超过 30 天）。什么都没发。");
  const type = String(before.tx.type || "").toUpperCase();
  const status = String(before.tx.status || "").toUpperCase();
  if (type !== "WITHDRAW") fail(`这张单是 ${type}，不是提现。什么都没发。`);
  if (!OPEN_STATUSES.has(status)) fail(`这张单在盘方已经是 ${status}，不能再审批（盘方「已处理的单不能再改」）。换一张待审的提现单。`);
  const pre = slipSummary(before.tx);
  console.log("         details 键：" + (pre.keys.join(", ") || "—"));

  const fields = ["module", ...(cred.merchantId ? ["merchantId"] : []), "accessId", "accessToken(不打印)", "id", "status=COMPLETED", "remarks", ...slips.map(() => "slip[]")];
  console.log("");
  console.log(`将发送 : POST <API 域名>/api/v1/index.php  module=${UPDATE_MODULE}`);
  console.log("         字段：" + fields.join(", "));
  console.log(`         备注：${opts.remarks}`);

  if (!opts.yes) {
    console.log("");
    console.log("只演练，没有发送。确认这张单的钱已经付出去、要在盘方审批掉，再加 --yes 重跑。");
    return;
  }

  // ② 真的发：一次、不重试。
  const form = baseForm(cred, UPDATE_MODULE);
  form.append("id", opts.tx);
  form.append("status", "COMPLETED");
  if (opts.remarks) form.append("remarks", opts.remarks);
  for (const s of slips) form.append("slip[]", new Blob([s.buf], { type: s.type }), s.name);
  console.log("");
  console.log("发送中…");
  const r = await postOnce(cred, form, WRITE_TIMEOUT_MS);
  console.log(r.ok ? "盘方回 : SUCCESS" : `盘方回 : ${r.kind === "unknown" ? "结果不明" : "拒绝"} —— ${r.message}`);

  // ③ 再查一次：状态变了没、details 里有没有回单。
  const after = await fetchTx(cred, opts.tx, local && local.tx_time);
  if (!after.ok) {
    console.log(`发送后 : 查状态失败（${after.message}）。请去 JK 后台看这张单是否已完成、回单在不在。`);
    process.exitCode = 3;
    return;
  }
  console.log("发送后 : " + describeTx(after.tx));
  const post = slipSummary(after.tx);
  console.log("         details 键：" + (post.keys.join(", ") || "—"));
  console.log("         像回单的字段：" + (post.text || "没有"));
  console.log("");
  const done = after.tx && String(after.tx.status || "").toUpperCase() === "COMPLETED";
  if (done && post.slipKeys.length) {
    console.log("结论   : 单已完成，details 里出现了回单字段。请去 JK 后台 + 会员端确认图片能打开。");
  } else if (done) {
    console.log("结论   : 单已完成，但 details 里没看到回单字段——盘方可能没收 slip[]，或存在别处。请去 JK 后台看这张单有没有 ATTACHMENT。");
  } else {
    console.log("结论   : 盘方上这张单还没完成。把上面「盘方回」那行发给我。");
  }
  console.log("提醒   : 本脚本没有写本地账。请回接单区照常审批这张单入账。");
}

if (require.main === module) {
  // 不用 process.exit()：Windows 上强杀事件循环会让 undici 的 socket 触发 libuv 断言（见 check-api-access.js）。
  main().catch((err) => {
    if (err && err.message === "__exit__") return;
    console.error("[try-withdraw-slip-upload] 未预期的错误：" + (err && err.stack ? err.stack : String(err)));
    process.exitCode = 4;
  });
}

module.exports = { sniffImageType, loadSlips, slipSummary, MAX_SLIPS };
