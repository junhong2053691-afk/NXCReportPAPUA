#!/usr/bin/env node
/**
 * 测试前清场（一次性，2026-11-12）
 *
 * 逻辑在 server/lib/testingReset.js，这里只做参数、打印和闸门。
 *
 *   删：全部渠道（bank_accounts + bank_account_events）、全部流水 + 回收站
 *   删：tx_time 早于 --before 的平台单（bank_tx_pending 直接删行）
 *   退回：--before 当天及以后已审批 / 已跳过 / 已过期的单 → 待审批（删掉对应 bank_balance_log）
 *   报警：报警中或聊天里还挂着 ⚠️ 的渠道排撤回任务，服务启动后由 bot 撤回
 *   留：--before 之前的 bank_balance_log、客户、交易、公司、账号、STATUS / C STATUS 选项、
 *       Telegram 设置、审计
 *
 * ⚠️ 已知风险：旧的未审批 / 已跳过 / 已过期单删行后不在 bank_balance_log 里。平时 fast lane
 *    只拉当天，它们不会回来；但有人在后台手动点全量 / 回填同步（默认拉 30 天）时，会重新
 *    出现在待审批里。
 *
 * ⚠️ 不可逆。跑之前必须：
 *   1. 停服务（systemctl stop trader-dashboard）。同步开着时 fast lane 每 6 秒还在往队列插单。
 *   2. 先打快照，那是唯一退路：node scripts/vacuumSnapshot.js <库路径> <快照路径>
 *
 * 用法：
 *   node scripts/reset-for-testing.js --before=2026-11-12            # dry-run（默认），只报数
 *   node scripts/reset-for-testing.js --before=2026-11-12 --yes      # 真正执行
 *   可选 --actor=admin --reason="..."
 *
 *   VPS：sudo -u trader TRADER_DB=/var/lib/trader-dashboard/trader.db \
 *          TRADER_CONFIG=/etc/trader-dashboard/config.json \
 *          node /opt/trader-dashboard/scripts/reset-for-testing.js --before=2026-11-12
 *
 * 退出码：0 正常（含 dry-run） / 2 执行后复查不通过 / 4 没跑起来（参数错、DB 打不开）
 */

const { getDb } = require("../server/db/init");
const { legacyActor } = require("../server/lib/auditLog");
const {
  planTestingReset,
  reopenStateBreakdown,
  applyTestingReset,
  verifyTestingReset,
} = require("../server/lib/testingReset");

const DEFAULT_REASON = "测试前清场：渠道重建，只留今天的平台单";

function fail(msg) {
  console.error("[reset-for-testing] " + msg);
  process.exit(4);
}

function parseArgs(argv) {
  const out = { apply: false, actor: "", reason: DEFAULT_REASON, before: "" };
  for (const arg of argv) {
    const m = /^--([a-z-]+)(?:=([\s\S]*))?$/.exec(arg);
    if (!m) fail("无法识别的参数：" + arg + "（用法见文件头注释）");
    const [, key, value] = m;
    if (key === "yes") out.apply = true;
    else if (key === "before") out.before = String(value || "").trim();
    else if (key === "actor") out.actor = String(value || "").trim();
    else if (key === "reason") {
      const v = String(value || "").trim();
      if (!v) fail("--reason 不能为空");
      out.reason = v;
    } else if (key === "help") {
      console.log(require("fs").readFileSync(__filename, "utf8").split("*/")[0]);
      process.exit(0);
    } else fail("无法识别的参数：" + arg);
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(out.before)) fail("必须给 --before=YYYY-MM-DD（保留这一天及以后的平台单）");
  return out;
}

function defaultActorUsername() {
  try {
    const { configPath } = require("../server/lib/paths");
    const cfg = JSON.parse(require("fs").readFileSync(configPath(), "utf8"));
    return String((cfg.admin && cfg.admin.username) || "").trim();
  } catch (_) {
    return "";
  }
}

const COLS = [
  ["companyId", "公司", 14],
  ["accounts", "渠道", 6],
  ["accountEvents", "渠道事件", 9],
  ["ledger", "流水", 7],
  ["ledgerDeleted", "回收站", 7],
  ["pendingDeleted", "删旧单", 8],
  ["pendingReopened", "退回待审", 9],
  ["pendingKept", "今天待审", 9],
  ["alertsRetracted", "撤报警", 7],
];

function printPlan(rows) {
  const cell = (v, w, i) => (i === 0 ? String(v || "(空)").padEnd(w) : String(v).padStart(w));
  console.log(COLS.map(([, label, w], i) => cell(label, w, i)).join(""));
  console.log("-".repeat(80));
  const sum = { companyId: "合计" };
  for (const r of rows) {
    console.log(COLS.map(([k, , w], i) => cell(r[k], w, i)).join(""));
    for (const [k] of COLS.slice(1)) sum[k] = (sum[k] || 0) + Number(r[k] || 0);
  }
  console.log("-".repeat(80));
  console.log(COLS.map(([k, , w], i) => cell(sum[k] || 0, w, i)).join(""));
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  let db;
  try {
    db = getDb();
  } catch (err) {
    fail("打不开数据库：" + (err && err.message ? err.message : String(err)));
  }
  const actor = legacyActor(db, opts.actor || defaultActorUsername());

  const bar = "=".repeat(80);
  console.log("");
  console.log("测试前清场" + (opts.apply ? "（真实执行）" : "（DRY-RUN，不写库）"));
  console.log("  数据库   : " + require("../server/db/init").DB_PATH);
  console.log("  保留日期 : " + opts.before + " 及以后的平台单");
  console.log("  操作人   : " + (actor.username || "（未知）") + "  type=" + actor.type);
  console.log("  审计原因 : " + opts.reason);
  console.log(bar);
  printPlan(planTestingReset(db, opts.before));
  const reopen = reopenStateBreakdown(db, opts.before);
  console.log("退回待审批的单按原状态：" + (reopen.length ? reopen.map((s) => s.state + "=" + s.n).join("  ") : "无"));
  console.log(bar);

  if (!opts.apply) {
    console.log("DRY-RUN 结束，一行都没有写。确认数字无误、服务已停、快照已打之后，加 --yes 执行。");
    return 0;
  }

  const t0 = Date.now();
  const result = applyTestingReset(db, opts.before, actor, opts.reason);
  console.log("执行完成，耗时 " + ((Date.now() - t0) / 1000).toFixed(1) + "s");
  console.log("  报警撤回：" + result.alertsRetracted + " 个渠道排了撤回任务（服务启动后由 bot 撤回）");

  const problems = verifyTestingReset(db, opts.before);
  console.log("");
  console.log("复查：" + (problems.length ? "不通过 —— " + problems.join("；") + "（用快照回滚后排查）" : "渠道 / 流水 / 回收站已清空，旧单已删，今天的单全部待审批 ✓"));
  const states = db.prepare("SELECT state, COUNT(*) AS n FROM bank_tx_pending GROUP BY state ORDER BY state").all();
  console.log("bank_tx_pending 状态分布：" + (states.map((s) => s.state + "=" + s.n).join("  ") || "空"));
  console.log(bar);
  return problems.length ? 2 : 0;
}

try {
  process.exitCode = main();
} catch (err) {
  console.error("[reset-for-testing] 未预期的错误：" + (err && err.stack ? err.stack : String(err)));
  process.exitCode = 4;
}
