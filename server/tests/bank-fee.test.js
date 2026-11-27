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
const {
  approvePendingTx, prepareApproval, ledgerRowsToDelete, feeFor, submitTransfer, drainBannedAccount,
} = require("../lib/bankApply");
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

// ---- ticket 02：余额不够付「金额 + 手续费」就拦死（docs/adr/0001）------------------------

function setBalance(db, bank, amount) {
  db.prepare("DELETE FROM bank_ledger WHERE bank_account_id = ?").run(bank);
  addLedger(db, bank, amount, DAY, { status: "cash in" });
  refreshBankBalance(db, bank);
}

test("余额 100.49 付 K100 → 409 INSUFFICIENT_BALANCE，预检就拦、一行流水都不写", () => {
  const { db, bank } = setup();
  setBalance(db, bank, 100.49);
  pendingTx(db, "w7", "WITHDRAW", 100);
  const body = { mode: "bank", bank_account_id: bank };

  assert.throws(() => prepareApproval(db, "alpha", "w7", body), (e) => {
    assert.strictEqual(e.status, 409);
    assert.strictEqual(e.code, "INSUFFICIENT_BALANCE");
    assert.match(e.message, /100\.49/);
    assert.match(e.message, /100\.50/);
    return true;
  });
  assert.throws(() => approvePendingTx(db, "alpha", "w7", body, actor), (e) => e.code === "INSUFFICIENT_BALANCE");
  assert.deepStrictEqual(ledgerFor(db), []);
  assert.strictEqual(db.prepare("SELECT state FROM bank_tx_pending WHERE tx_id = 'w7'").get().state, "pending");
});

test("余额刚好 100.50 → 能付，付完 0", () => {
  const { db, bank } = setup();
  setBalance(db, bank, 100.5);
  pendingTx(db, "w8", "WITHDRAW", 100);
  approvePendingTx(db, "alpha", "w8", { mode: "bank", bank_account_id: bank }, actor);
  assert.strictEqual(round2(accountRow(db, bank).balance), 0);
});

test("手续费设 0：余额 100 付 100 → 能付", () => {
  const { db, bank } = setup({ fee: 0 });
  setBalance(db, bank, 100);
  pendingTx(db, "w9", "WITHDRAW", 100);
  approvePendingTx(db, "alpha", "w9", { mode: "bank", bank_account_id: bank }, actor);
  assert.strictEqual(round2(accountRow(db, bank).balance), 0);
});

test("预检之后、写账之前余额被别的审批用掉 → 写账时再判一次，照样拦", () => {
  const { db, bank } = setup();
  setBalance(db, bank, 150);
  pendingTx(db, "w10", "WITHDRAW", 100);
  pendingTx(db, "w11", "WITHDRAW", 100);
  const body = { mode: "bank", bank_account_id: bank };
  prepareApproval(db, "alpha", "w10", body);
  prepareApproval(db, "alpha", "w11", body);
  approvePendingTx(db, "alpha", "w10", body, actor);
  assert.throws(() => approvePendingTx(db, "alpha", "w11", body, actor), (e) => e.code === "INSUFFICIENT_BALANCE");
  assert.strictEqual(round2(accountRow(db, bank).balance), 49.5);
});

test("充值不查余额（进账）；调钱 / REDEP 不动我方户口，也不查", () => {
  const { db, bank } = setup();
  setBalance(db, bank, 0);
  pendingTx(db, "d2", "DEPOSIT", 100);
  db.prepare("UPDATE bank_tx_pending SET attachment_url = 'https://example.test/slip.png' WHERE tx_id = 'd2'").run();
  approvePendingTx(db, "alpha", "d2", { mode: "bank", bank_account_id: bank, slip_ref: "2234567890123456" }, actor);
  setBalance(db, bank, 0);
  pendingTx(db, "w12", "WITHDRAW", 500);
  approvePendingTx(db, "alpha", "w12", { mode: "redeposit" }, actor);
  pendingTx(db, "w13", "WITHDRAW", 500);
  approvePendingTx(db, "alpha", "w13", { mode: "help", c_status: "OTHER" }, actor);
});

test("每日归零户按页面显示的当日余额判（昨天的钱不算今天的余额）", () => {
  const { db } = setup();
  const daily = addAccount(db, { bank_branch: "KINA12", reset_daily_balance: 1 });
  addLedger(db, daily, 1000, "2026-09-30", { status: "cash in" });
  addLedger(db, daily, 50, DAY, { status: "cash in" });
  refreshBankBalance(db, daily);
  pendingTx(db, "w14", "WITHDRAW", 100);
  assert.throws(
    () => prepareApproval(db, "alpha", "w14", { mode: "bank", bank_account_id: daily, entry_time: `${DAY} 10:00` }),
    (e) => e.code === "INSUFFICIENT_BALANCE"
  );
});

// ---- ticket 03：拆分调钱 ----------------------------------------------------------

test("拆分：每个自付行各记一笔手续费（同批组号、fee_of_id 各指各的），协助方不扣", () => {
  const { db, bank } = setup();
  pendingTx(db, "s1", "WITHDRAW", 300);
  const { ledgers, transfer_group_id: group, closed } = approvePendingTx(db, "alpha", "s1", {
    mode: "help_split",
    self_rows: [{ bank_account_id: bank, amount: 100 }, { bank_account_id: bank, amount: 150 }],
    splits: [{ c_status: "OTHER", amount: 50 }],
  }, actor);
  assert.strictEqual(closed, true, "已付只算 withdraw：100 + 150 + 50 = 300，手续费不算");
  const fees = ledgers.filter((r) => r.status === "bank fee");
  const selfs = ledgers.filter((r) => r.status === "withdraw" && r.bank_account_id === bank);
  assert.strictEqual(fees.length, 2);
  assert.deepStrictEqual(fees.map((f) => f.fee_of_id).sort(), selfs.map((s) => s.id).sort());
  assert.ok(fees.every((f) => f.transfer_group_id === group && f.bank_account_id === bank));
  assert.strictEqual(round2(accountRow(db, bank).balance), 1000 - 250 - 1);

  // 删一批 = 整组删，手续费一起走
  const ids = ledgerRowsToDelete(db, "alpha", selfs[0]).map((r) => r.id).sort();
  assert.deepStrictEqual(ids, ledgers.map((r) => r.id).sort());
});

test("拆分：同户口两行合并判余额（50 + 50 + 2 × 0.5 = 101）", () => {
  const { db, bank } = setup();
  const body = { mode: "help_split", self_rows: [{ bank_account_id: bank, amount: 50 }, { bank_account_id: bank, amount: 50 }] };
  setBalance(db, bank, 100.99);
  pendingTx(db, "s2", "WITHDRAW", 100);
  assert.throws(() => prepareApproval(db, "alpha", "s2", body), (e) => e.code === "INSUFFICIENT_BALANCE" && /101\.00/.test(e.message));
  assert.throws(() => approvePendingTx(db, "alpha", "s2", body, actor), (e) => e.code === "INSUFFICIENT_BALANCE");
  assert.deepStrictEqual(ledgerFor(db), []);

  setBalance(db, bank, 101);
  approvePendingTx(db, "alpha", "s2", body, actor);
  assert.strictEqual(round2(accountRow(db, bank).balance), 0);
});

test("拆分：只有协助方行不看我方余额", () => {
  const { db, bank } = setup();
  setBalance(db, bank, 0);
  pendingTx(db, "s3", "WITHDRAW", 100);
  approvePendingTx(db, "alpha", "s3", { mode: "help_split", splits: [{ c_status: "OTHER", amount: 100 }] }, actor);
  assert.ok(!ledgerFor(db).some((r) => r.status === "bank fee"));
});

// ---- ticket 04：两户互转 / 封禁户转出 / 调钱弹窗 ---------------------------------------

test("两户互转 100：手续费记在「从」户，「到」户收足 100；三行一起删", () => {
  const { db, bank } = setup();
  const to = addAccount(db, { bank_branch: "KINA12" });
  const { ledger, inbound, fee } = submitTransfer(db, "alpha", {
    direction: "out", status: "bank trf", amount: "100", bank_account_id: bank, to_bank_account_id: to,
  }, actor);
  assert.strictEqual(fee.status, "bank fee");
  assert.strictEqual(fee.bank_account_id, bank);
  assert.strictEqual(fee.fee_of_id, ledger.id);
  assert.strictEqual(fee.transfer_group_id, ledger.transfer_group_id);
  assert.strictEqual(round2(accountRow(db, bank).balance), 899.5);
  assert.strictEqual(round2(accountRow(db, to).balance), 100);

  const want = [ledger.id, inbound.id, fee.id].sort();
  assert.deepStrictEqual(ledgerRowsToDelete(db, "alpha", inbound).map((r) => r.id).sort(), want);
  assert.deepStrictEqual(ledgerRowsToDelete(db, "alpha", fee).map((r) => r.id).sort(), want);
});

test("调钱弹窗其他出账：默认扣；bank_fee:false 不扣；没绑户口 / 进账 / REDEP 不扣", () => {
  const { db, bank } = setup();
  const send = (extra) => submitTransfer(db, "alpha", { direction: "out", status: "cash out", amount: "10", bank_account_id: bank, ...extra }, actor);
  assert.ok(send({}).fee, "默认算银行转账");
  assert.strictEqual(send({ bank_fee: false }).fee, null);
  assert.strictEqual(send({ bank_account_id: null }).fee, null);
  assert.strictEqual(send({ status: "redeposit" }).fee, null);
  assert.strictEqual(submitTransfer(db, "alpha", { direction: "in", status: "cash in", amount: "10", bank_account_id: bank }, actor).fee, null);

  const { ledger, fee } = send({});
  assert.deepStrictEqual(ledgerRowsToDelete(db, "alpha", ledger).map((r) => r.id).sort(), [ledger.id, fee.id].sort());
});

test("封禁户转出：余额 300 → 最多转 299.50，转完归零；转 300 拒绝；余额 ≤ 手续费拒绝", () => {
  const { db, bank } = setup();
  const banned = addAccount(db, { bank_branch: "ANZ55", lifecycle_status: "banned", active: 0 });
  addLedger(db, banned, 300, "2026-09-30", { status: "cash in" });
  refreshBankBalance(db, banned);

  assert.throws(() => drainBannedAccount(db, "alpha", banned, { amount: 300, to_bank_account_id: bank }, actor),
    (e) => e.status === 400 && /299\.50/.test(e.message));
  const { ledger, inbound, fee } = drainBannedAccount(db, "alpha", banned, { amount: 299.5, to_bank_account_id: bank }, actor);
  assert.strictEqual(round2(ledger.help_amount), 299.5);
  assert.strictEqual(round2(inbound.trf_amount), 299.5);
  assert.strictEqual(fee.bank_account_id, banned);
  assert.strictEqual(round2(accountRow(db, banned).balance), 0, "转完刚好归零，不卡归档");

  const tiny = addAccount(db, { bank_branch: "ANZ56", lifecycle_status: "banned", active: 0 });
  addLedger(db, tiny, 0.4, "2026-09-30", { status: "cash in" });
  assert.throws(() => drainBannedAccount(db, "alpha", tiny, { amount: 0.1, c_status: "OTHER" }, actor), (e) => e.status === 400);
});

test("封禁户转给别家：cash out + 手续费，都记在封禁户", () => {
  const { db } = setup();
  const banned = addAccount(db, { bank_branch: "ANZ57", lifecycle_status: "banned", active: 0 });
  addLedger(db, banned, 100, "2026-09-30", { status: "cash in" });
  const { ledger, fee } = drainBannedAccount(db, "alpha", banned, { amount: 99.5, c_status: "OTHER" }, actor);
  assert.strictEqual(ledger.status, "cash out");
  assert.strictEqual(fee.fee_of_id, ledger.id);
  assert.strictEqual(round2(accountRow(db, banned).balance), 0);
});

// ---- ticket 06：月报 BANK FEE ----------------------------------------------------------

test("月报：BANK FEE 列 = 当月手续费合计（正数）；不进 WIN/LOSE、总单；年视图月行 = 当月合计", () => {
  const { computeMonthlyReport, computeYearlyReport } = require("../lib/monthlyReport");
  const { db, bank } = setup();
  ["w20", "w21", "w22"].forEach((tx) => {
    pendingTx(db, tx, "WITHDRAW", 10);
    approvePendingTx(db, "alpha", tx, { mode: "bank", bank_account_id: bank }, actor);
  });
  const month = computeMonthlyReport(db, "alpha", { month: "2026-10", today: "2026-10-31" });
  const day = month.days.find((d) => d.date === DAY);
  assert.strictEqual(day.bankFee, 1.5);
  assert.strictEqual(month.total.bankFee, 1.5);
  assert.strictEqual(day.wd, 30);
  assert.strictEqual(day.winLose, -30, "WIN/LOSE 不扣手续费");
  assert.strictEqual(day.totalCount, 3, "总单 = DEP单 + WD单，手续费不算");
  const year = computeYearlyReport(db, "alpha", { year: "2026", today: "2026-12-31" });
  assert.strictEqual(year.months[9].bankFee, 1.5);
});

test("前端 withdrawPayPlan 与服务端同一判法：余额 ≥ 金额 + 手续费才够", () => {
  const { withdrawPayPlan, withdrawBankLabel } = require("../../public/js/ledger-bank-pick");
  assert.deepStrictEqual(withdrawPayPlan(100, 0.5, 100.5), { total: 100.5, fee: 0.5, enough: true });
  assert.strictEqual(withdrawPayPlan(100, 0.5, 100.49).enough, false);
  assert.strictEqual(withdrawPayPlan(100, 0, 100).enough, true);
  assert.strictEqual(withdrawPayPlan(0.1, 0.2, 0.3).enough, true, "按分算，不吃浮点误差");
  const money = (n) => Number(n).toFixed(2);
  assert.strictEqual(withdrawBankLabel("BSP968", 50, withdrawPayPlan(100, 0.5, 50), money), "BSP968 · 50.00 ⚠");
  assert.strictEqual(withdrawBankLabel("BSP968", 500, withdrawPayPlan(100, 0.5, 500), money), "BSP968 · 500.00");
});

test("日报：没有手续费时 BANK FEE 那一行照样在，值为 0（列位固定）", () => {
  const { db } = setup();
  const r = report(db);
  assert.strictEqual(rowOf(r, "bank fee").amount, 0);
  assert.strictEqual(pairOf(r, "BANK FEE").leftValue, 0);
});
