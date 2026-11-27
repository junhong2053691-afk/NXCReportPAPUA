// 实时交易页 REF 列（lib/transactionRefs.js，CONTEXT.md「单据 REF」）。
// 只读：按平台单号从入账流水 / 接单区草稿补 REF，不串公司、不改 transactions。
const test = require("node:test");
const assert = require("node:assert/strict");
const Database = require("better-sqlite3");

const { attachTransactionRefs } = require("../lib/transactionRefs");

function setup() {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE bank_ledger (
      id INTEGER PRIMARY KEY AUTOINCREMENT, company_id TEXT, tx_id TEXT, entry_time TEXT,
      status TEXT, slip_ref TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE bank_tx_pending (
      id INTEGER PRIMARY KEY AUTOINCREMENT, company_id TEXT, tx_id TEXT, state TEXT,
      slip_ref TEXT NOT NULL DEFAULT ''
    );
  `);
  const ledger = db.prepare("INSERT INTO bank_ledger (company_id, tx_id, entry_time, status, slip_ref) VALUES (?, ?, ?, ?, ?)");
  ledger.run("alpha", "D1", "2026-11-22 23:50:00", "deposit", "2632702061927004");
  // 拆分调钱：同一单两条流水、同一个 REF，再加一条不同 REF 的批次。
  ledger.run("alpha", "W1", "2026-11-23 09:00:00", "withdraw", "RCPT1");
  ledger.run("alpha", "W1", "2026-11-23 09:00:00", "withdraw", "RCPT1");
  ledger.run("alpha", "W1", "2026-11-23 15:00:00", "withdraw", "RCPT2");
  ledger.run("alpha", "D9", "2026-11-23 10:00:00", "deposit", ""); // 老流水没 REF
  ledger.run("beta", "D2", "2026-11-23 10:00:00", "deposit", "BETAONLY");
  const pending = db.prepare("INSERT INTO bank_tx_pending (company_id, tx_id, state, slip_ref) VALUES (?, ?, ?, ?)");
  pending.run("alpha", "D3", "pending", "FT12345678");
  pending.run("alpha", "D4", "pending", "");
  pending.run("alpha", "D5", "rejected", "OLDREF");
  pending.run("beta", "D6", "pending", "BETADRAFT");
  return db;
}

const rows = (...ids) => ids.map((id) => ({ id, type: "DEPOSIT" }));

test("入账流水的 REF 与入账日期补上；拆分多行去重合并", () => {
  const db = setup();
  const out = Object.fromEntries(attachTransactionRefs(db, "alpha", rows("D1", "W1", "D9")).map((r) => [r.id, r]));
  assert.equal(out.D1.slip_ref, "2632702061927004");
  assert.equal(out.D1.slip_ref_date, "2026-11-22");
  assert.deepEqual(out.W1.slip_ref.split(", ").sort(), ["RCPT1", "RCPT2"]);
  assert.equal(out.W1.slip_ref_date, "2026-11-23");
  assert.equal(out.D9.slip_ref, "");
  assert.equal(out.D9.pending_open, false);
});

test("还在接单区：给草稿 REF；驳回的单不算在接单区", () => {
  const db = setup();
  const out = Object.fromEntries(attachTransactionRefs(db, "alpha", rows("D3", "D4", "D5")).map((r) => [r.id, r]));
  assert.equal(out.D3.pending_open, true);
  assert.equal(out.D3.pending_ref, "FT12345678");
  assert.equal(out.D4.pending_open, true);
  assert.equal(out.D4.pending_ref, "");
  assert.equal(out.D5.pending_open, false);
  assert.equal(out.D5.pending_ref, "");
});

test("不串公司：别家同单号的流水 / 草稿不会补到本公司", () => {
  const db = setup();
  const out = Object.fromEntries(attachTransactionRefs(db, "alpha", rows("D2", "D6")).map((r) => [r.id, r]));
  assert.equal(out.D2.slip_ref, "");
  assert.equal(out.D6.pending_open, false);
});

test("空列表、原字段保留", () => {
  const db = setup();
  assert.deepEqual(attachTransactionRefs(db, "alpha", []), []);
  const [row] = attachTransactionRefs(db, "alpha", [{ id: "D1", type: "DEPOSIT", amount: 300 }]);
  assert.equal(row.amount, 300);
});
