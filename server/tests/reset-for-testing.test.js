const test = require("node:test");
const assert = require("node:assert/strict");

const {
  bankDatabase,
  addCompany,
  addAccount,
  addLedger,
  addDeletedLedger,
  addAccountEvent,
  addSentMessage,
  outbox,
} = require("./bank-fixture");
const {
  planTestingReset,
  applyTestingReset,
  verifyTestingReset,
} = require("../lib/testingReset");
const { systemActor } = require("../lib/auditLog");

const BEFORE = "2026-11-12";

function resetDb() {
  const db = bankDatabase();
  db.exec(`
    CREATE TABLE bank_tx_pending (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id TEXT NOT NULL DEFAULT '',
      tx_id TEXT NOT NULL DEFAULT '',
      tx_type TEXT NOT NULL DEFAULT '',
      amount REAL NOT NULL DEFAULT 0,
      username TEXT NOT NULL DEFAULT '',
      name TEXT NOT NULL DEFAULT '',
      tx_time TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL DEFAULT 'pending',
      bank_account_id INTEGER NOT NULL DEFAULT 0,
      approve_mode TEXT NOT NULL DEFAULT '',
      c_status TEXT NOT NULL DEFAULT '',
      approved_entry_time TEXT NOT NULL DEFAULT '',
      approved_at TEXT,
      approved_by TEXT NOT NULL DEFAULT '',
      decided_at TEXT,
      decided_by TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(company_id, tx_id)
    );
    CREATE TABLE bank_balance_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bank_account_id INTEGER NOT NULL,
      tx_id TEXT NOT NULL,
      amount REAL NOT NULL DEFAULT 0,
      applied_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(tx_id)
    );
  `);
  return db;
}

function addPending(db, txId, state, txTime, extra = {}) {
  db.prepare(
    `INSERT INTO bank_tx_pending
      (company_id, tx_id, tx_type, amount, tx_time, state, bank_account_id, approve_mode, c_status,
       approved_entry_time, approved_at, approved_by, decided_at, decided_by)
     VALUES (?, ?, 'DEPOSIT', 100, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    extra.company_id || "alpha",
    txId,
    txTime,
    state,
    extra.bank_account_id || 0,
    extra.approve_mode || "",
    extra.c_status || "",
    extra.approved_entry_time || "",
    extra.approved_at || null,
    extra.approved_by || "",
    extra.decided_at || null,
    extra.decided_by || ""
  );
}

function logBalance(db, accountId, txId) {
  db.prepare("INSERT INTO bank_balance_log (bank_account_id, tx_id, amount) VALUES (?, ?, 100)").run(accountId, txId);
}

function seed() {
  const db = resetDb();
  addCompany(db, { id: "alpha" });
  addCompany(db, { id: "beta", name: "Beta" });
  const a1 = addAccount(db, { company_id: "alpha", alert_threshold: 200 });
  const a2 = addAccount(db, { company_id: "alpha", bank_branch: "WBC Melb" });
  const b1 = addAccount(db, { company_id: "beta", bank_branch: "NAB Perth" });
  addLedger(db, a1, 500, "2026-11-06", { tx_id: "OLD-approved" });
  addLedger(db, a1, 100, "2026-11-12", { tx_id: "TODAY-approved" });
  addLedger(db, b1, 80, "2026-11-12");
  addDeletedLedger(db, a2, 40, "2026-11-01");
  addAccountEvent(db, a2, "banned", "2026-11-05 10:00:00");
  // a1 报警中，聊天里挂着一条；a2 已复位但还有一条没撤回的旧消息
  db.prepare(
    "UPDATE bank_accounts SET alert_fired_at = '2026-11-12 10:00:00', alert_fired_date = '2026-11-12', alert_fired_balance = 600 WHERE id = ?"
  ).run(a1);
  addSentMessage(db, { bank_account_id: a1, message_id: 42 });
  addSentMessage(db, { bank_account_id: a2, message_id: 43 });

  addPending(db, "OLD-approved", "approved", "2026-11-06 10:00:00", { bank_account_id: a1, approved_by: "op1" });
  logBalance(db, a1, "OLD-approved");
  addPending(db, "OLD-pending", "pending", "2026-11-11 23:59:59");
  addPending(db, "OLD-expired", "expired", "2026-10-03 10:00:00", { company_id: "beta" });
  addPending(db, "TODAY-approved", "approved", "2026-11-12 09:00:00", {
    bank_account_id: a1,
    approve_mode: "deposit",
    c_status: "X",
    approved_entry_time: "2026-11-12 09:01:00",
    approved_at: "2026-11-11 22:01:00",
    approved_by: "op1",
    decided_at: "2026-11-11 22:01:00",
    decided_by: "op1",
  });
  logBalance(db, a1, "TODAY-approved");
  addPending(db, "TODAY-skipped", "skipped", "2026-11-12 00:00:00", { decided_by: "op2", decided_at: "2026-11-11 13:00:00" });
  addPending(db, "TODAY-pending", "pending", "2026-11-12 11:00:00", { company_id: "beta" });
  return { db, a1, a2, b1 };
}

function snapshot(db) {
  const tables = [
    "bank_ledger",
    "bank_ledger_deleted",
    "bank_tx_pending",
    "bank_balance_log",
    "bank_accounts",
    "bank_account_events",
    "telegram_outbox",
  ];
  return Object.fromEntries(tables.map((t) => [t, db.prepare(`SELECT * FROM ${t} ORDER BY id`).all()]));
}

const count = (db, table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;

test("plan 按公司报数，且不写任何东西", () => {
  const { db } = seed();
  const before = snapshot(db);
  const plan = planTestingReset(db, BEFORE);
  assert.deepEqual(snapshot(db), before);
  const alpha = plan.find((r) => r.companyId === "alpha");
  const beta = plan.find((r) => r.companyId === "beta");
  assert.equal(alpha.accounts, 2);
  assert.equal(alpha.ledger, 2);
  assert.equal(alpha.ledgerDeleted, 1);
  assert.equal(alpha.accountEvents, 1);
  assert.equal(alpha.pendingDeleted, 2);
  assert.equal(alpha.pendingReopened, 2);
  assert.equal(alpha.alertsRetracted, 2);
  assert.equal(beta.pendingDeleted, 1);
  assert.equal(beta.pendingKept, 1);
  assert.equal(beta.ledger, 1);
});

test("渠道、渠道事件、流水、回收站全部清空", () => {
  const { db } = seed();
  applyTestingReset(db, BEFORE, systemActor("test"), "test");
  for (const t of ["bank_accounts", "bank_account_events", "bank_ledger", "bank_ledger_deleted"]) {
    assert.equal(count(db, t), 0, t);
  }
});

test("--before 之前的平台单直接删行（11-11 23:59:59 也算旧单）", () => {
  const { db } = seed();
  applyTestingReset(db, BEFORE, systemActor("test"), "test");
  const ids = db.prepare("SELECT tx_id FROM bank_tx_pending ORDER BY tx_id").all().map((r) => r.tx_id);
  assert.deepEqual(ids, ["TODAY-approved", "TODAY-pending", "TODAY-skipped"]);
});

test("今天已处理的单退回待审批，审批字段清干净，防重锁随之删除", () => {
  const { db } = seed();
  applyTestingReset(db, BEFORE, systemActor("test"), "test");
  const row = db.prepare("SELECT * FROM bank_tx_pending WHERE tx_id = 'TODAY-approved'").get();
  assert.equal(row.state, "pending");
  assert.equal(row.bank_account_id, 0);
  assert.equal(row.approve_mode, "");
  assert.equal(row.c_status, "");
  assert.equal(row.approved_entry_time, "");
  assert.equal(row.approved_at, null);
  assert.equal(row.approved_by, "");
  assert.equal(row.decided_at, null);
  assert.equal(row.decided_by, "");
  assert.equal(db.prepare("SELECT state FROM bank_tx_pending WHERE tx_id = 'TODAY-skipped'").get().state, "pending");
  const logged = db.prepare("SELECT tx_id FROM bank_balance_log ORDER BY tx_id").all().map((r) => r.tx_id);
  // 今天那笔的锁删掉才能重审；旧的已审单锁保留，手动全量同步时不会重新入队
  assert.deepEqual(logged, ["OLD-approved"]);
});

test("报警中与挂着旧消息的渠道都排了撤回任务，全程不发 HTTP", () => {
  const { db, a1, a2 } = seed();
  const realFetch = globalThis.fetch;
  globalThis.fetch = () => {
    throw new Error("清场路径不许发 HTTP");
  };
  try {
    const result = applyTestingReset(db, BEFORE, systemActor("test"), "test");
    assert.equal(result.alertsRetracted, 2);
  } finally {
    globalThis.fetch = realFetch;
  }
  const retracts = outbox(db).filter((r) => r.kind === "retract").map((r) => r.bank_account_id).sort();
  assert.deepEqual(retracts, [a1, a2].sort());
});

test("每家公司写一条审计事件；复查通过；重复执行是 no-op", () => {
  const { db } = seed();
  applyTestingReset(db, BEFORE, systemActor("test"), "测试前清场");
  const events = db
    .prepare("SELECT company_id, reason FROM audit_events WHERE action = 'bank.testing_reset' ORDER BY company_id")
    .all();
  assert.deepEqual(events.map((e) => e.company_id), ["alpha", "beta"]);
  assert.equal(events[0].reason, "测试前清场");
  assert.deepEqual(verifyTestingReset(db, BEFORE), []);

  const before = snapshot(db);
  applyTestingReset(db, BEFORE, systemActor("test"), "again");
  const after = snapshot(db);
  assert.deepEqual(after.bank_tx_pending, before.bank_tx_pending);
  assert.deepEqual(after.bank_balance_log, before.bank_balance_log);
  assert.deepEqual(after.telegram_outbox, before.telegram_outbox);
});

test("before 格式不对直接抛错，不写库", () => {
  const { db } = seed();
  const before = snapshot(db);
  assert.throws(() => applyTestingReset(db, "2026-11-1", systemActor("test"), "x"));
  assert.throws(() => planTestingReset(db, ""));
  assert.deepEqual(snapshot(db), before);
});
