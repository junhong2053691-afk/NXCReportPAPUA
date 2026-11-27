// 转账手续费（BANK FEE，CONTEXT.md「提现 / 转账手续费」，PAPUA 2026-11-27）。
// ticket 01：审批提现「本户」时，我方户口多出一笔手续费，单独记一条 `bank fee` 流水：
//   - 提现流水照记平台单金额（客人收足），手续费另一条，fee_of_id 指向那笔提现；
//   - 「已付」只加 withdraw，手续费不算付给客人的钱；
//   - 删除那笔提现时手续费一起删；
//   - 日报 REPORT 单独一行 BANK FEE，不进 TRANSACTION / W/D COUNT / WIN/LOSE，渠道 COUNT 不数它，
//     但余额、渠道 OUTFLOW 照算（钱确实从户口出去了）。
// 老测试夹具（bank-fixture）没有 companies.transfer_fee 列 → 视同 0、不记手续费，老断言不受影响。
const test = require("node:test");
const assert = require("node:assert");

const { ensureAuditSchema } = require("../lib/auditLog");
const { computeBankDailyReport, refreshBankBalance } = require("../lib/bankReport");
const { approvePendingTx, ledgerRowsToDelete, feeFor } = require("../lib/bankApply");
const { bankDatabase, addCompany, addAccount, addLedger, accountRow } = require("./bank-fixture");

const DAY = "2026-10-01";
const actor = { type: "user", userId: 1, username: "ops", name: "Ops", role: "operator" };
const round2 = (n) => Math.round(n * 100) / 100;

function setup({ fee = 0.5 } = {}) {
  const db = bankDatabase();
  ensureAuditSchema(db);
  db.exec(`
    ALTER TABLE companies ADD COLUMN transfer_fee REAL NOT NULL DEFAULT 0.5;
    ALTER TABLE bank_ledger ADD COLUMN fee_of_id INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE bank_ledger ADD COLUMN slip_ref TEXT NOT NULL DEFAULT '';
    ALTER TABLE bank_ledger_deleted ADD COLUMN fee_of_id INTEGER NOT NULL DEFAULT 0;
    CREATE TABLE bank_tx_pending (
      id INTEGER PRIMARY KEY AUTOINCREMENT, company_id TEXT, tx_id TEXT, tx_type TEXT,
      amount REAL, username TEXT, name TEXT, tx_time TEXT, state TEXT,
      bank_account_id INTEGER DEFAULT 0, approve_mode TEXT DEFAULT '', c_status TEXT DEFAULT '',
      approved_entry_time TEXT DEFAULT '', approved_at TEXT, approved_by TEXT DEFAULT '',
      decided_at TEXT, decided_by TEXT DEFAULT '', created_at TEXT DEFAULT (datetime('now')),
      attachment_url TEXT DEFAULT '', slip_ref TEXT DEFAULT '',
      UNIQUE(company_id, tx_id)
    );
    CREATE TABLE bank_balance_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT, bank_account_id INTEGER, tx_id TEXT UNIQUE,
      amount REAL DEFAULT 0, applied_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE transactions (id TEXT, company_id TEXT, type TEXT, amount REAL, username TEXT, name TEXT, created_at TEXT);
  `);
  addCompany(db, { id: "alpha", name: "Alpha" });
  db.prepare("UPDATE companies SET transfer_fee = ? WHERE id = 'alpha'").run(fee);
  const bank = addAccount(db, { bank_branch: "BSP968" });
  addLedger(db, bank, 1000, DAY, { status: "cash in" });
  refreshBankBalance(db, bank);
  return { db, bank };
}

function pendingTx(db, txId, type, amount) {
  db.prepare(
    `INSERT INTO bank_tx_pending (company_id, tx_id, tx_type, amount, username, name, tx_time, state)
     VALUES ('alpha', ?, ?, ?, 'cust', 'Customer', ?, 'pending')`
  ).run(txId, type, amount, `${DAY} 10:00:00`);
}

const ledgerFor = (db) => db.prepare("SELECT * FROM bank_ledger WHERE status <> 'cash in' ORDER BY id").all();
const report = (db) => computeBankDailyReport(db, "alpha", { date: DAY });
const rowOf = (r, key) => r.reportRows.find((x) => x.key === key);
const pairOf = (r, label) => r.reportPairs.find((p) => p.leftLabel === label);

test("feeFor：读公司设置；老库没有这一列 → 0", () => {
  const { db } = setup({ fee: 0.75 });
  assert.strictEqual(feeFor(db, "alpha"), 0.75);
  assert.strictEqual(feeFor(db, "nobody"), 0);

  const legacy = bankDatabase();
  addCompany(legacy, { id: "alpha" });
  assert.strictEqual(feeFor(legacy, "alpha"), 0, "没有 transfer_fee 列的老夹具视同不记手续费");
});

test("本户审批提现 K100 → withdraw 100 + bank fee 0.50，户口少 100.50，单子关掉", () => {
  const { db, bank } = setup();
  pendingTx(db, "w1", "WITHDRAW", 100);
  const { ledger } = approvePendingTx(db, "alpha", "w1", { mode: "bank", bank_account_id: bank }, actor);

  const rows = ledgerFor(db);
  assert.strictEqual(rows.length, 2);
  const [wd, fee] = rows;
  assert.strictEqual(wd.id, ledger.id);
  assert.strictEqual(wd.status, "withdraw");
  assert.strictEqual(round2(wd.amount_out), 100, "提现流水照记平台单金额，客人收足");
  assert.strictEqual(fee.status, "bank fee");
  assert.strictEqual(round2(fee.amount_out), 0.5);
  assert.strictEqual(fee.amount_in + fee.help_amount + fee.trf_amount, 0);
  assert.strictEqual(fee.bank_account_id, bank);
  assert.strictEqual(fee.bank_acc, wd.bank_acc);
  assert.strictEqual(fee.fee_of_id, wd.id);
  assert.strictEqual(fee.entry_time, wd.entry_time);
  assert.strictEqual(fee.tx_id, "", "手续费不挂平台单号：已付 / 防重 / 恢复冲突都按 tx_id 找行");
  assert.strictEqual(fee.c_status, "");
  assert.strictEqual(wd.transfer_group_id, "", "本户行不加组号，免得被当成拆分批次");

  assert.strictEqual(round2(accountRow(db, bank).balance), 899.5);
  const pending = db.prepare("SELECT * FROM bank_tx_pending WHERE tx_id = 'w1'").get();
  assert.strictEqual(pending.state, "approved");
  assert.strictEqual(pending.approve_mode, "bank");
});

test("手续费设 0 → 只有提现一条", () => {
  const { db, bank } = setup({ fee: 0 });
  pendingTx(db, "w2", "WITHDRAW", 100);
  approvePendingTx(db, "alpha", "w2", { mode: "bank", bank_account_id: bank }, actor);
  assert.deepStrictEqual(ledgerFor(db).map((r) => r.status), ["withdraw"]);
  assert.strictEqual(round2(accountRow(db, bank).balance), 900);
});

test("本户审批充值不记手续费（进账不扣）", () => {
  const { db, bank } = setup();
  pendingTx(db, "d1", "DEPOSIT", 100);
  db.prepare("UPDATE bank_tx_pending SET attachment_url = 'https://example.test/slip.png' WHERE tx_id = 'd1'").run();
  approvePendingTx(db, "alpha", "d1", { mode: "bank", bank_account_id: bank, slip_ref: "1234567890123456" }, actor);
  assert.deepStrictEqual(ledgerFor(db).map((r) => r.status), ["deposit"]);
});

test("REDEP / 调钱不记手续费", () => {
  const { db, bank } = setup();
  pendingTx(db, "w3", "WITHDRAW", 50);
  approvePendingTx(db, "alpha", "w3", { mode: "redeposit" }, actor);
  pendingTx(db, "w4", "WITHDRAW", 60);
  approvePendingTx(db, "alpha", "w4", { mode: "help", c_status: "OTHER" }, actor);
  assert.ok(!ledgerFor(db).some((r) => r.status === "bank fee"));
  assert.strictEqual(round2(accountRow(db, bank).balance), 1000);
});

test("删除那笔提现 → 手续费一起删；删手续费本身也带上那笔提现", () => {
  const { db, bank } = setup();
  pendingTx(db, "w5", "WITHDRAW", 100);
  approvePendingTx(db, "alpha", "w5", { mode: "bank", bank_account_id: bank }, actor);
  const [wd, fee] = ledgerFor(db);

  assert.deepStrictEqual(ledgerRowsToDelete(db, "alpha", wd).map((r) => r.id).sort(), [wd.id, fee.id].sort());
  assert.deepStrictEqual(ledgerRowsToDelete(db, "alpha", fee).map((r) => r.id).sort(), [wd.id, fee.id].sort());
});

test("日报：BANK FEE 单独一行；TRANSACTION / W/D COUNT / WIN/LOSE / 渠道 COUNT 不受影响；余额与 OUTFLOW 含手续费", () => {
  const { db, bank } = setup();
  const before = report(db);
  pendingTx(db, "w6", "WITHDRAW", 100);
  approvePendingTx(db, "alpha", "w6", { mode: "bank", bank_account_id: bank }, actor);
  const r = report(db);

  assert.strictEqual(round2(rowOf(r, "bank fee").amount), -0.5);
  assert.strictEqual(rowOf(r, "bank fee").count, 1);
  assert.strictEqual(round2(pairOf(r, "BANK FEE").leftValue), -0.5);

  assert.strictEqual(rowOf(r, "transaction").amount, rowOf(before, "transaction").amount, "手续费不进 TRANSACTION");
  assert.strictEqual(rowOf(r, "wd_count").amount, 1);
  assert.strictEqual(round2(rowOf(r, "withdraw").amount), -100);
  assert.strictEqual(round2(r.totals.win_loss), -100, "WIN/LOSE 不扣手续费");

  const b = r.bankRows.find((x) => x.id === bank);
  const b0 = before.bankRows.find((x) => x.id === bank);
  assert.strictEqual(b.tx_count, b0.tx_count + 1, "一笔提现在渠道 COUNT 里只算 1");
  assert.strictEqual(round2(b.balance), 899.5);
  assert.strictEqual(round2(b.total_outflow), -100.5, "渠道 OUTFLOW 含手续费");
});

test("日报：没有手续费时 BANK FEE 那一行照样在，值为 0（列位固定）", () => {
  const { db } = setup();
  const r = report(db);
  assert.strictEqual(rowOf(r, "bank fee").amount, 0);
  assert.strictEqual(pairOf(r, "BANK FEE").leftValue, 0);
});
