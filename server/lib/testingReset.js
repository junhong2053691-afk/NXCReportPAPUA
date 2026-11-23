// 测试前清场（一次性，2026-11-12）。只被 scripts/reset-for-testing.js 调用。
//
// 口径（用户确认）：
//   删：全部渠道 bank_accounts + bank_account_events、全部流水 bank_ledger + 回收站
//   删：tx_time 早于 before 的平台单（bank_tx_pending 直接删行，不是标 expired）
//   退回：tx_time >= before 且不是 pending 的单 → pending（照 bankApply.reopenPendingForLedger，
//         先删它们的 bank_balance_log，否则重审时同步侧防重锁还挂着）
//   留：before 之前的 bank_balance_log（手动全量 / 回填同步时旧的已审单不会重新入队）、
//       客户、交易、公司、账号、STATUS / C STATUS 选项、Telegram 设置、审计
//
// 报警：渠道删之前，凡是报警中或聊天里还挂着 ⚠️ 的户都走 clearFired 排撤回任务
// （撤回只按 telegram_sent_messages.bank_account_id 查，不需要渠道行还在）。不发 HTTP。
//
// 整个过程一个事务：auditLog 的 runAtomic（带嵌套保护），里面调用的函数都不再开事务。

const { runAtomic, appendAuditEvent } = require("./auditLog");
const { clearFired } = require("./bankAlerts");

function tableExists(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

function assertDateKey(before) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(before || ""))) {
    throw new Error("before 必须是 YYYY-MM-DD：" + before);
  }
}

function countBy(db, sql, params = []) {
  const out = new Map();
  for (const row of db.prepare(sql).all(...params)) out.set(String(row.company_id || ""), Number(row.n || 0));
  return out;
}

// 报警中，或聊天里还有没撤回的报警消息 —— 两种都要排撤回。
function accountsToRetract(db) {
  const hasSent = tableExists(db, "telegram_sent_messages");
  return db
    .prepare(
      `SELECT * FROM bank_accounts a
       WHERE a.alert_fired_at != ''` +
        (hasSent
          ? ` OR EXISTS (SELECT 1 FROM telegram_sent_messages m
                         WHERE m.bank_account_id = a.id AND m.retracted_at = '')`
          : "") +
        " ORDER BY a.id"
    )
    .all();
}

const OLD_PENDING_WHERE = "substr(tx_time, 1, 10) < ?";
const REOPEN_WHERE = "substr(tx_time, 1, 10) >= ? AND state != 'pending'";

/** 只读：按公司列出将受影响的行数。 */
function planTestingReset(db, before) {
  assertDateKey(before);
  const maps = {
    ledger: countBy(db, "SELECT company_id, COUNT(*) AS n FROM bank_ledger GROUP BY company_id"),
    ledgerDeleted: tableExists(db, "bank_ledger_deleted")
      ? countBy(db, "SELECT company_id, COUNT(*) AS n FROM bank_ledger_deleted GROUP BY company_id")
      : new Map(),
    accounts: countBy(db, "SELECT company_id, COUNT(*) AS n FROM bank_accounts GROUP BY company_id"),
    accountEvents: tableExists(db, "bank_account_events")
      ? countBy(db, "SELECT company_id, COUNT(*) AS n FROM bank_account_events GROUP BY company_id")
      : new Map(),
    pendingDeleted: countBy(
      db,
      `SELECT company_id, COUNT(*) AS n FROM bank_tx_pending WHERE ${OLD_PENDING_WHERE} GROUP BY company_id`,
      [before]
    ),
    pendingReopened: countBy(
      db,
      `SELECT company_id, COUNT(*) AS n FROM bank_tx_pending WHERE ${REOPEN_WHERE} GROUP BY company_id`,
      [before]
    ),
    pendingKept: countBy(
      db,
      `SELECT company_id, COUNT(*) AS n FROM bank_tx_pending
       WHERE substr(tx_time, 1, 10) >= ? AND state = 'pending' GROUP BY company_id`,
      [before]
    ),
  };
  const retract = new Map();
  for (const a of accountsToRetract(db)) {
    const k = String(a.company_id || "");
    retract.set(k, (retract.get(k) || 0) + 1);
  }
  maps.alertsRetracted = retract;

  const companies = new Set();
  for (const m of Object.values(maps)) for (const k of m.keys()) companies.add(k);
  return [...companies].sort().map((companyId) => {
    const row = { companyId };
    for (const [key, m] of Object.entries(maps)) row[key] = m.get(companyId) || 0;
    return row;
  });
}

/** today 这一侧被退回的单按 state 分布，dry-run 打印用。 */
function reopenStateBreakdown(db, before) {
  assertDateKey(before);
  return db
    .prepare(
      `SELECT state, COUNT(*) AS n FROM bank_tx_pending WHERE ${REOPEN_WHERE} GROUP BY state ORDER BY state`
    )
    .all(before);
}

function applyTestingReset(db, before, actor, reason) {
  assertDateKey(before);
  return runAtomic(db, () => {
    const plan = planTestingReset(db, before);

    // 1. 渠道还在时先排撤回（clearFired 要 account 行渲染「✅ 已处理 · <渠道>」）
    const retractRows = accountsToRetract(db);
    for (const account of retractRows) clearFired(db, account);

    // 2. 流水与回收站
    db.prepare("DELETE FROM bank_ledger").run();
    if (tableExists(db, "bank_ledger_deleted")) db.prepare("DELETE FROM bank_ledger_deleted").run();

    // 3. 今天已处理的单退回待审批：先删防重锁，再改状态
    db.prepare(
      `DELETE FROM bank_balance_log
       WHERE tx_id IN (SELECT tx_id FROM bank_tx_pending WHERE ${REOPEN_WHERE})`
    ).run(before);
    db.prepare(
      `UPDATE bank_tx_pending
       SET state = 'pending', bank_account_id = 0, approve_mode = '', c_status = '',
           approved_entry_time = '', approved_at = NULL, approved_by = '',
           decided_at = NULL, decided_by = ''
       WHERE ${REOPEN_WHERE}`
    ).run(before);

    // 4. 旧单直接删行
    db.prepare(`DELETE FROM bank_tx_pending WHERE ${OLD_PENDING_WHERE}`).run(before);

    // 5. 渠道
    if (tableExists(db, "bank_account_events")) db.prepare("DELETE FROM bank_account_events").run();
    db.prepare("DELETE FROM bank_accounts").run();

    // 6. 审计
    const knownCompanies = new Set(db.prepare("SELECT id FROM companies").all().map((r) => String(r.id)));
    for (const row of plan) {
      if (!knownCompanies.has(row.companyId)) continue;
      appendAuditEvent(db, {
        companyId: row.companyId,
        action: "bank.testing_reset",
        source: "user",
        actor,
        summary:
          `测试前清场：删渠道 ${row.accounts} 个、流水 ${row.ledger} 行、回收站 ${row.ledgerDeleted} 行，` +
          `删 ${before} 之前的平台单 ${row.pendingDeleted} 笔，退回待审批 ${row.pendingReopened} 笔`,
        reason: String(reason || ""),
        before: row,
        metadata: { script: "scripts/reset-for-testing.js", before },
      });
    }

    return { plan, alertsRetracted: retractRows.length };
  });
}

/** 执行后复查：返回仍不符合预期的项目，空数组 = 通过。 */
function verifyTestingReset(db, before) {
  assertDateKey(before);
  const problems = [];
  const n = (sql, ...p) => Number(db.prepare(sql).get(...p).n || 0);
  const ledger = n("SELECT COUNT(*) AS n FROM bank_ledger");
  if (ledger) problems.push("bank_ledger 还剩 " + ledger + " 行");
  if (tableExists(db, "bank_ledger_deleted")) {
    const trash = n("SELECT COUNT(*) AS n FROM bank_ledger_deleted");
    if (trash) problems.push("bank_ledger_deleted 还剩 " + trash + " 行");
  }
  const accounts = n("SELECT COUNT(*) AS n FROM bank_accounts");
  if (accounts) problems.push("bank_accounts 还剩 " + accounts + " 个");
  const old = n(`SELECT COUNT(*) AS n FROM bank_tx_pending WHERE ${OLD_PENDING_WHERE}`, before);
  if (old) problems.push(before + " 之前的平台单还剩 " + old + " 笔");
  const notPending = n(`SELECT COUNT(*) AS n FROM bank_tx_pending WHERE ${REOPEN_WHERE}`, before);
  if (notPending) problems.push("今天还有 " + notPending + " 笔不是 pending");
  return problems;
}

module.exports = { planTestingReset, reopenStateBreakdown, applyTestingReset, verifyTestingReset };
