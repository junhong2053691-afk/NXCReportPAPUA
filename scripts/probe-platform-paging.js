#!/usr/bin/env node
/**
 * 查清盘方交易列表的三件事（只读、只打统计、不打任何行内容）——快线改「增量拉取」之前必须先知道：
 *
 *   1. **每页实际几条**：文档说「通常每页 10 条」、没有 pageSize 参数；check-api-access.js 实测 pageSize=1 被忽略。
 *      我们一直发 pageSize=200——要是也被忽略，快线 50 页上限 = 每种类型每天只拉得到 500 张，后面的全靠慢线补。
 *   2. **排序**：按 createdDateTime / processedDateTime / endDateTime / id 哪个、升序还是降序（文档没写）。
 *      「拉到见过的单就停」只有在新完成的单排在最前面时才不漏单。
 *   3. **sDate / eDate 筛的是哪个时间**（文档没写）：下单时间还是完成时间。要是按下单时间筛，
 *      「只拉最近 N 分钟」会漏掉「早上下单、刚刚才审完」的单——原版就是这样丢过充值（sync.js quickTransactionWindow 的注释）。
 *
 * 用法：
 *   node scripts/probe-platform-paging.js --company=<公司id>
 *   node scripts/probe-platform-paging.js --company=<id> --type=WITHDRAW --minutes=60
 *
 *   --type     DEPOSIT（默认）/ WITHDRAW
 *   --minutes  第 4、5 步的分界：「N 分钟前」（默认 30）。当天单少时调大，让两边都有单
 *
 * 设计约束（照 print-platform-pending.js / check-api-access.js）：
 *   - **不写任何东西**：库只读打开；不 require services/platform.js / db/init.js（会跑迁移）。
 *   - **最多 5 个请求、每个只发一次、不重试**（重试 ACCESS_DENIED 可能延长 IP 封禁），请求之间歇 300ms。
 *   - **只打统计**：条数、页数、时间范围、单调性结论。行里的姓名 / 手机 / 账号一个字都不打印；
 *     时间与单号不是个人信息，但单号也只用来判断顺序、不打印。凭证从不打印。
 *   - 拿到第一个错误就停（盘方拒绝时只打它的 message，被拒时它会回显看到的源 IP）。
 */

require("../server/lib/preferIpv4");
const { dbPath } = require("../server/lib/paths");
const { todayKey, setTimezone, getTimezone, formatWallClock } = require("../server/lib/dates");

const TX_MODULE = "/transactions/getAllTransactions";
const TIMEOUT_MS = 20000;
const ASK_PAGE_SIZE = 200;
const GAP_MS = 300;

// ---------------------------------------------------------------- 纯函数（有测试）

const WALL_RE = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})$/;

// 盘方时间 → 实例时区墙上时间 'YYYY-MM-DD HH:MM:SS'。不带时区的原样当墙上时间（和我们发的 sDate 同一口径）。
function toWall(value) {
  const s = String(value || "").trim();
  if (!s) return "";
  const m = WALL_RE.exec(s);
  if (m) return `${m[1]} ${m[2]}`;
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? formatWallClock(new Date(ms).toISOString()) : "";
}

// 时间串长什么样（只描述格式，不带值）。
function timeFormat(value) {
  const s = String(value || "").trim();
  if (!s) return "空";
  if (WALL_RE.test(s)) return "YYYY-MM-DD HH:MM:SS（不带时区）";
  if (/Z$/.test(s)) return "ISO（UTC，带 Z）";
  if (/[+-]\d{2}:?\d{2}$/.test(s)) return "ISO（带时区偏移）";
  return "其他格式（长度 " + s.length + "）";
}

// 一串值的顺序：降序 / 升序 / 不单调 / 全相同 / 数据不足。空值跳过。
function orderOf(values, compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0)) {
  const v = values.filter((x) => x !== "" && x !== null && x !== undefined);
  if (v.length < 3) return "数据不足";
  let up = 0;
  let down = 0;
  for (let i = 1; i < v.length; i++) {
    const c = compare(v[i - 1], v[i]);
    if (c < 0) up++;
    else if (c > 0) down++;
  }
  if (!up && !down) return "全相同";
  if (!up) return "降序";
  if (!down) return "升序";
  return `不单调（升 ${up} 次 / 降 ${down} 次）`;
}
const numericCompare = (a, b) => {
  const x = BigInt(String(a).replace(/\D/g, "") || "0");
  const y = BigInt(String(b).replace(/\D/g, "") || "0");
  return x < y ? -1 : x > y ? 1 : 0;
};

const TIME_FIELDS = ["createdDateTime", "processedDateTime", "endDateTime"];

// 窗口 [from, to] 里，每个时间字段有几行落在窗口外（早于 from / 晚于 to）。
function windowSpill(rows, from, to) {
  const out = {};
  for (const f of TIME_FIELDS) {
    let before = 0;
    let after = 0;
    let empty = 0;
    for (const r of rows) {
      const w = toWall(r && r[f]);
      if (!w) empty++;
      else if (w < from) before++;
      else if (w > to) after++;
    }
    out[f] = { before, after, empty, inside: rows.length - before - after - empty };
  }
  return out;
}

// 由两次窗口结果下结论（只说证据支持什么，证据不够就说不够）。
function filterVerdict(early, late) {
  // early = [今天 00:00, 分界]；late = [分界, 现在]
  const createdOutside = early.createdDateTime.after + early.createdDateTime.before + late.createdDateTime.before + late.createdDateTime.after;
  const endOutside = early.endDateTime.after + early.endDateTime.before + late.endDateTime.before + late.endDateTime.after;
  const procOutside = early.processedDateTime.after + early.processedDateTime.before + late.processedDateTime.before + late.processedDateTime.after;
  if (createdOutside === 0 && (endOutside > 0 || procOutside > 0)) return "按下单时间（createdDateTime）筛：完成时间有落在窗口外的，下单时间全在窗口内";
  if (endOutside === 0 && createdOutside > 0) return "按完成时间（endDateTime）筛：下单时间有落在窗口外的，完成时间全在窗口内";
  if (procOutside === 0 && createdOutside > 0) return "按处理时间（processedDateTime）筛：下单时间有落在窗口外的，处理时间全在窗口内";
  if (createdOutside === 0 && endOutside === 0 && procOutside === 0) return "证据不够：两边的单下单 / 完成都在窗口内（单太少，或下单到完成都很快）。加大 --minutes 或换个忙的时段再跑";
  return "看不出来：三个时间字段都有落在窗口外的（可能按别的字段筛，或时区口径不同）";
}

// ---------------------------------------------------------------- 参数 / 库（只读）

function fail(msg, code = 4) {
  console.error("[probe-platform-paging] " + msg);
  process.exitCode = code;
  throw new Error("__exit__");
}

function parseArgs(argv) {
  const out = { company: "", type: "DEPOSIT", minutes: 30 };
  for (const arg of argv) {
    const m = /^--([a-z-]+)(?:=(.*))?$/.exec(arg);
    if (!m) fail("无法识别的参数：" + arg + "（用法见文件头注释）");
    const [, key, value = ""] = m;
    if (key === "company") out.company = value.trim();
    else if (key === "type") out.type = value.trim().toUpperCase();
    else if (key === "minutes") out.minutes = Number(value);
    else fail("无法识别的参数：" + arg);
  }
  if (!["DEPOSIT", "WITHDRAW"].includes(out.type)) fail("--type 只接受 DEPOSIT / WITHDRAW");
  if (!Number.isInteger(out.minutes) || out.minutes < 5 || out.minutes > 720) fail("--minutes 要是 5 到 720 的整数");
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

function loadCompany(id) {
  let db;
  try {
    db = openReadonly(dbPath());
  } catch (err) {
    fail("打不开数据库：" + dbPath() + "\n  " + (err && err.message));
  }
  try {
    try {
      const row = db.prepare("SELECT value FROM app_settings WHERE key = 'locale'").get();
      const tz = row ? JSON.parse(row.value || "{}").timezone : "";
      if (tz) setTimezone(tz);
    } catch (_) {
      /* 老库：默认时区 */
    }
    const rows = db.prepare("SELECT * FROM companies ORDER BY sort_order ASC, id ASC").all();
    if (!rows.length) fail("companies 表里没有任何公司");
    if (!id) {
      if (rows.length === 1) return rows[0];
      fail("有多家公司，请用 --company= 指定（库里有：" + rows.map((r) => r.id).join(", ") + "）");
    }
    const hit = rows.find((r) => r.id === id);
    if (!hit) fail("公司不存在：" + id);
    return hit;
  } finally {
    try { db.close(); } catch (_) { /* 只读 */ }
  }
}

// ---------------------------------------------------------------- 请求（每个一次、不重试）

let requests = 0;
async function fetchPage(company, { type, sDate, eDate, pageIndex }) {
  if (requests >= 5) fail("内部错误：超过 5 个请求");
  if (requests > 0) await new Promise((r) => setTimeout(r, GAP_MS));
  requests++;
  const apiUrl = String(company.api_url || "").trim();
  const accessId = String(company.access_id || "").trim();
  const accessToken = String(company.access_token || "").trim();
  if (!apiUrl || !accessId || !accessToken) fail("这家公司的 API 域名 / accessId / accessToken 不全");
  const form = new FormData();
  form.append("module", TX_MODULE);
  const merchantId = String(company.merchant_id || "").trim();
  if (merchantId) form.append("merchantId", merchantId);
  form.append("accessId", accessId);
  form.append("accessToken", accessToken);
  form.append("pageIndex", String(pageIndex));
  form.append("pageSize", String(ASK_PAGE_SIZE));
  form.append("type", type);
  form.append("status", "COMPLETED");
  form.append("sDate", sDate);
  form.append("eDate", eDate);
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
    fail("盘方返回的不是 JSON（" + text.length + " 字节）", 3);
  }
  if (json.status !== "SUCCESS") {
    const msg = (json.data && (json.data.message || json.data.msg)) || json.message || json.status || "API error";
    fail("盘方拒绝：" + String(msg), 2);
  }
  const data = json.data || {};
  const rows = data.transactions || data.list || data.records || [];
  return {
    rows: Array.isArray(rows) ? rows : [],
    totalPage: Number(data.totalPage ?? data.totalPages ?? 0) || 0,
    totalCount: data.totalCount ?? null,
  };
}

// ---------------------------------------------------------------- 主流程

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const company = loadCompany(opts.company);
  const today = todayKey();
  const dayFrom = today + " 00:00:00";
  const now = formatWallClock(new Date().toISOString());
  const split = formatWallClock(new Date(Date.now() - opts.minutes * 60000).toISOString());
  const line = "=".repeat(78);
  console.log(line);
  console.log(`盘方交易列表分页 / 排序 / 日期口径探针（只读，只打统计）  公司 ${company.id}  类型 ${opts.type}  时区 ${getTimezone()}`);
  console.log(line);

  // 1～3：今天的前三页
  const pages = [];
  for (let p = 0; p < 3; p++) {
    const res = await fetchPage(company, { type: opts.type, sDate: dayFrom, eDate: today + " 23:59:59", pageIndex: p });
    pages.push(res);
    if (p === 0) {
      console.log(`今天（${dayFrom} ~ 23:59:59）: totalPage ${res.totalPage || "—"} · totalCount ${res.totalCount ?? "—"}`);
      console.log(`  第 1 页实际 ${res.rows.length} 条（我们要的是每页 ${ASK_PAGE_SIZE}）` + (res.totalPage > 1 && res.rows.length < ASK_PAGE_SIZE ? "  ← pageSize 被忽略了" : ""));
    }
    if (!res.totalPage || p + 1 >= res.totalPage) break;
  }
  const rows = pages.flatMap((p) => p.rows);
  console.log(`  拉了 ${pages.length} 页、共 ${rows.length} 条。每页条数：${pages.map((p) => p.rows.length).join(" / ")}`);
  if (rows.length) {
    console.log("  时间格式：" + TIME_FIELDS.map((f) => `${f} ${timeFormat(rows.find((r) => r && r[f])?.[f])}`).join("；"));
    console.log("排序（跨页连起来看）：");
    for (const f of TIME_FIELDS) console.log(`  ${f.padEnd(18)} ${orderOf(rows.map((r) => toWall(r && r[f])))}`);
    console.log(`  ${"id".padEnd(18)} ${orderOf(rows.map((r) => String((r && (r.id ?? r.transactionId)) ?? "")), numericCompare)}`);
  } else {
    console.log("  今天还没有完成单——排序看不了，换个有单的时段再跑。");
  }

  // 4～5：分界前 / 分界后两个窗口
  console.log(`日期筛选口径（分界 = ${opts.minutes} 分钟前 ${split}）：`);
  const early = await fetchPage(company, { type: opts.type, sDate: dayFrom, eDate: split, pageIndex: 0 });
  const late = await fetchPage(company, { type: opts.type, sDate: split, eDate: now, pageIndex: 0 });
  const eSpill = windowSpill(early.rows, dayFrom, split);
  const lSpill = windowSpill(late.rows, split, now);
  const show = (label, n, spill) => {
    console.log(`  ${label}：${n} 条`);
    for (const f of TIME_FIELDS) {
      const s = spill[f];
      console.log(`    ${f.padEnd(18)} 窗口内 ${s.inside} · 早于窗口 ${s.before} · 晚于窗口 ${s.after} · 空 ${s.empty}`);
    }
  };
  show(`[今天 00:00, 分界]`, early.rows.length, eSpill);
  show(`[分界, 现在]`, late.rows.length, lSpill);
  console.log("结论：" + filterVerdict(eSpill, lSpill));
  console.log(line);
  console.log(`共发 ${requests} 个请求。把上面整段贴回来即可（没有任何客人资料）。`);
}

if (require.main === module) {
  main().catch((err) => {
    if (err && err.message === "__exit__") return;
    console.error("[probe-platform-paging] 未预期的错误：" + (err && err.stack ? err.stack : String(err)));
    process.exitCode = 4;
  });
}

module.exports = { toWall, timeFormat, orderOf, numericCompare, windowSpill, filterVerdict };
