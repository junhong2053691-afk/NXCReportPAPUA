// 单据 REF（CONTEXT.md「单据 REF」，2026-11-23 PAPUA 用户定）。
// 充值审批进银行必须有单据、必须有 REF；REF 规范化后查重；REDEP 不要单据；提现 REF 选填、不查重。
const test = require("node:test");
const assert = require("node:assert/strict");

const { ensureAuditSchema } = require("../lib/auditLog");
const { approvePendingTx, listPendingTx } = require("../lib/bankApply");
const {
  normalizeSlipRef,
  slipRefProblem,
  savePendingSlipRef,
  findSlipRefConflict,
  claimForPending,
  withPendingSlipRefFlags,
  resolveLedgerSlipRef,
  restoreSlipRefConflict,
} = require("../lib/slipRef");
const { bankDatabase, addCompany, addAccount } = require("./bank-fixture");

const actor = { type: "user", userId: 1, username: "ops", name: "Ops", role: "operator" };
const SLIP = "https://cdn.example.com/slip/1.jpg";

function setup() {
  const db = bankDatabase();
  ensureAuditSchema(db);
  db.exec(`
    ALTER TABLE bank_ledger ADD COLUMN slip_ref TEXT NOT NULL DEFAULT '';
    ALTER TABLE bank_ledger_deleted ADD COLUMN slip_ref TEXT NOT NULL DEFAULT '';
    CREATE TABLE bank_tx_pending (
      id INTEGER PRIMARY KEY AUTOINCREMENT, company_id TEXT, tx_id TEXT, tx_type TEXT,
      amount REAL, username TEXT, name TEXT, tx_time TEXT, state TEXT,
      bank_account_id INTEGER DEFAULT 0, approve_mode TEXT DEFAULT '', c_status TEXT DEFAULT '',
      approved_entry_time TEXT DEFAULT '', approved_at TEXT, approved_by TEXT DEFAULT '',
      decided_at TEXT, decided_by TEXT DEFAULT '', created_at TEXT DEFAULT (datetime('now')),
      platform_status TEXT NOT NULL DEFAULT '', attachment_url TEXT NOT NULL DEFAULT '',
      slip_ref TEXT NOT NULL DEFAULT '', slip_ref_source TEXT NOT NULL DEFAULT '',
      UNIQUE(company_id, tx_id)
    );
    CREATE TABLE bank_balance_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT, bank_account_id INTEGER, tx_id TEXT UNIQUE,
      amount REAL DEFAULT 0, applied_at TEXT DEFAULT (datetime('now'))
    );
  `);
  addCompany(db, { id: "alpha", name: "Alpha" });
  addCompany(db, { id: "beta", name: "Beta" });
  const bank = addAccount(db, { bank_branch: "BSP968" });
  const betaBank = addAccount(db, { company_id: "beta", bank_branch: "BSP100" });
  return { db, bank, betaBank };
}

function pending(db, txId, { type = "DEPOSIT", slip = SLIP, ref = "", company = "alpha", amount = 300 } = {}) {
  db.prepare(
    `INSERT INTO bank_tx_pending (company_id, tx_id, tx_type, amount, username, name, tx_time, state, attachment_url, slip_ref)
     VALUES (?, ?, ?, ?, 'cust', 'Customer', '2026-11-23 10:00:00', 'pending', ?, ?)`
  ).run(company, txId, type, amount, slip, ref);
}

const approve = (db, txId, body, company = "alpha") =>
  approvePendingTx(db, company, txId, { mode: "bank", entry_time: "2026-11-23 10:00:00", ...body }, actor);
const errorOf = (fn) => {
  try { fn(); } catch (e) { return e; }
  return null;
};
const pendingRow = (db, txId) => db.prepare("SELECT * FROM bank_tx_pending WHERE tx_id = ?").get(txId);

test("规范化：转大写、去空格 / 连字符 / 斜杠；格式 = 4～40 位字母数字", () => {
  assert.equal(normalizeSlipRef(" ft-2611/23 abc "), "FT261123ABC");
  assert.equal(normalizeSlipRef("2632702061927004"), "2632702061927004");
  assert.equal(normalizeSlipRef(null), "");
  assert.equal(slipRefProblem("2632702061927004"), "");
  assert.match(slipRefProblem("12"), /4/);
  assert.match(slipRefProblem("ABC#1234"), /字母/);
  assert.match(slipRefProblem("1".repeat(41)), /40/);
});

test("充值进银行：没单据图 → 409 SLIP_REQUIRED，一条流水都不写", () => {
  const { db, bank } = setup();
  pending(db, "D1", { slip: "" });
  const e = errorOf(() => approve(db, "D1", { bank_account_id: bank, slip_ref: "2632702061927004" }));
  assert.equal(e?.status, 409);
  assert.equal(e?.code, "SLIP_REQUIRED");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM bank_ledger").get().n, 0);
  assert.equal(pendingRow(db, "D1").state, "pending");
});

test("充值进银行：有单据但没 REF / REF 格式错 → 400", () => {
  const { db, bank } = setup();
  pending(db, "D1");
  assert.equal(errorOf(() => approve(db, "D1", { bank_account_id: bank }))?.status, 400);
  assert.equal(errorOf(() => approve(db, "D1", { bank_account_id: bank, slip_ref: "12" }))?.status, 400);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM bank_ledger").get().n, 0);
});

test("充值进银行：REF 规范化后写进流水与待审单", () => {
  const { db, bank } = setup();
  pending(db, "D1");
  const { ledger } = approve(db, "D1", { bank_account_id: bank, slip_ref: " 2632-7020 6192 7004 " });
  assert.equal(ledger.slip_ref, "2632702061927004");
  assert.equal(pendingRow(db, "D1").slip_ref, "2632702061927004");
  assert.equal(pendingRow(db, "D1").state, "approved");
});

test("请求没带 REF 时用接单区存下的那个", () => {
  const { db, bank } = setup();
  pending(db, "D1", { ref: "2632702061927004" });
  const { ledger } = approve(db, "D1", { bank_account_id: bank });
  assert.equal(ledger.slip_ref, "2632702061927004");
});

test("查重：同公司已入账的 deposit 用过这个 REF → 409，并说出是哪一单", () => {
  const { db, bank } = setup();
  pending(db, "D1");
  pending(db, "D2");
  approve(db, "D1", { bank_account_id: bank, slip_ref: "2632702061927004" });
  const e = errorOf(() => approve(db, "D2", { bank_account_id: bank, slip_ref: "2632-7020-6192-7004" }));
  assert.equal(e?.status, 409);
  assert.match(e.message, /D1/);
  assert.equal(pendingRow(db, "D2").state, "pending");
});

test("查重只在本公司：别家用过同一个 REF 不拦", () => {
  const { db, bank, betaBank } = setup();
  pending(db, "B1", { company: "beta" });
  approve(db, "B1", { bank_account_id: betaBank, slip_ref: "2632702061927004" }, "beta");
  pending(db, "D1");
  const { ledger } = approve(db, "D1", { bank_account_id: bank, slip_ref: "2632702061927004" });
  assert.equal(ledger.slip_ref, "2632702061927004");
});

test("REDEP 不要单据、不要 REF", () => {
  const { db } = setup();
  pending(db, "D1", { slip: "" });
  const { ledger } = approve(db, "D1", { mode: "redeposit" });
  assert.equal(ledger.status, "redeposit");
  assert.equal(ledger.slip_ref, "");
});

// 提现本户付款余额不够会被拦（docs/adr/0001），这几条测的是 REF，先给户口存够钱。
function fund(db, bank, amount = 10000) {
  db.prepare(
    `INSERT INTO bank_ledger (bank_account_id, company_id, entry_time, status, amount_in)
     VALUES (?, 'alpha', '2026-11-22 10:00:00', 'cash in', ?)`
  ).run(bank, amount);
}

test("提现：不要单据，REF 选填（不填照样审批）", () => {
  const { db, bank } = setup();
  fund(db, bank);
  pending(db, "W1", { type: "WITHDRAW", slip: "" });
  const { ledger } = approve(db, "W1", { bank_account_id: bank });
  assert.equal(ledger.status, "withdraw");
  assert.equal(ledger.slip_ref, "");
});

test("提现：填了 REF 规范化后写进流水与待审单；没带就用草稿；格式错 400", () => {
  const { db, bank } = setup();
  fund(db, bank);
  pending(db, "W1", { type: "WITHDRAW", slip: "" });
  const { ledger } = approve(db, "W1", { bank_account_id: bank, slip_ref: " ft-2611 23ab " });
  assert.equal(ledger.slip_ref, "FT261123AB");
  assert.equal(pendingRow(db, "W1").slip_ref, "FT261123AB");

  pending(db, "W2", { type: "WITHDRAW", slip: "", ref: "BSP99887766" });
  assert.equal(approve(db, "W2", { bank_account_id: bank }).ledger.slip_ref, "BSP99887766");

  pending(db, "W3", { type: "WITHDRAW", slip: "" });
  assert.equal(errorOf(() => approve(db, "W3", { bank_account_id: bank, slip_ref: "1#2" }))?.status, 400);
  assert.equal(pendingRow(db, "W3").state, "pending");
});

test("提现 REF 不查重：和已入账的 deposit / 别的提现同 REF 都照样过", () => {
  const { db, bank } = setup();
  fund(db, bank);
  pending(db, "D1");
  approve(db, "D1", { bank_account_id: bank, slip_ref: "2632702061927004" });
  pending(db, "W1", { type: "WITHDRAW", slip: "" });
  pending(db, "W2", { type: "WITHDRAW", slip: "" });
  assert.equal(approve(db, "W1", { bank_account_id: bank, slip_ref: "2632702061927004" }).ledger.slip_ref, "2632702061927004");
  assert.equal(approve(db, "W2", { bank_account_id: bank, slip_ref: "2632702061927004" }).ledger.slip_ref, "2632702061927004");
});

test("提现拆分调钱：这一批的自付行都带 REF", () => {
  const { db, bank } = setup();
  fund(db, bank);
  pending(db, "W1", { type: "WITHDRAW", slip: "", amount: 300 });
  const result = approve(db, "W1", {
    mode: "help_split",
    self_rows: [{ bank_account_id: bank, amount: 100 }, { bank_account_id: bank, amount: 200 }],
    slip_ref: "RCPT0001",
  });
  assert.equal(result.ledgers.length, 2);
  for (const row of result.ledgers) assert.equal(row.slip_ref, "RCPT0001");
  assert.equal(pendingRow(db, "W1").slip_ref, "RCPT0001");
});

test("提现调钱（别家替我付）：流水带 REF", () => {
  const { db } = setup();
  pending(db, "W1", { type: "WITHDRAW", slip: "" });
  const { ledger } = approve(db, "W1", { mode: "help", c_status: "RX66", slip_ref: "HELP-0001" });
  assert.equal(ledger.status, "withdraw");
  assert.equal(ledger.slip_ref, "HELP0001");
});

test("提现选 REDEP：不记 REF（草稿格式不对也不拦）", () => {
  const { db } = setup();
  pending(db, "W1", { type: "WITHDRAW", slip: "", ref: "x" });
  const { ledger } = approve(db, "W1", { mode: "redeposit" });
  assert.equal(ledger.status, "redeposit");
  assert.equal(ledger.slip_ref, "");
});

test("接单区：两张待审充值单同 REF 互相提示；已入账用过的也提示", () => {
  const { db, bank } = setup();
  pending(db, "D0");
  approve(db, "D0", { bank_account_id: bank, slip_ref: "1111222233334444" });
  pending(db, "D1", { ref: "2632702061927004" });
  pending(db, "D2", { ref: "2632702061927004" });
  pending(db, "D3", { ref: "1111222233334444" });
  pending(db, "D4", { ref: "" });
  const rows = Object.fromEntries(listPendingTx(db, "alpha").map((r) => [r.tx_id, r]));
  assert.equal(rows.D1.slip_ref_dup_tx, "D2");
  assert.equal(rows.D2.slip_ref_dup_tx, "D1");
  assert.equal(rows.D3.slip_ref_used_tx, "D0");
  assert.equal(rows.D4.slip_ref_dup_tx, "");
  assert.equal(rows.D4.slip_ref_used_tx, "");
});

test("接单区存 REF：规范化、可清空、格式错 400、只认待处理的充值 / 提现单", () => {
  const { db } = setup();
  pending(db, "D1");
  pending(db, "W1", { type: "WITHDRAW" });
  pending(db, "B1", { type: "BONUS" });
  assert.equal(savePendingSlipRef(db, "alpha", "D1", "ft-1234 5678").slip_ref, "FT12345678");
  assert.equal(pendingRow(db, "D1").slip_ref_source, "manual");
  assert.equal(savePendingSlipRef(db, "alpha", "D1", "").slip_ref, "");
  assert.equal(errorOf(() => savePendingSlipRef(db, "alpha", "D1", "1#2"))?.status, 400);
  // 提现：选填草稿，不算同 REF 提示（和 D 单同号也不挂）。
  savePendingSlipRef(db, "alpha", "D1", "12345678");
  const w = savePendingSlipRef(db, "alpha", "W1", "1234-5678");
  assert.equal(w.slip_ref, "12345678");
  assert.equal(w.slip_ref_dup_tx, "");
  assert.equal(errorOf(() => savePendingSlipRef(db, "alpha", "W1", "1#2"))?.status, 400);
  assert.equal(errorOf(() => savePendingSlipRef(db, "alpha", "B1", "12345678"))?.status, 400);
  assert.equal(errorOf(() => savePendingSlipRef(db, "beta", "D1", "12345678"))?.status, 404);
});

test("交易记录页改 REF：规范化、查重、deposit 有 REF 不能清空、没动返回 undefined", () => {
  const { db, bank } = setup();
  pending(db, "D1");
  pending(db, "D2");
  const a = approve(db, "D1", { bank_account_id: bank, slip_ref: "1111222233334444" }).ledger;
  const b = approve(db, "D2", { bank_account_id: bank, slip_ref: "5555666677778888" }).ledger;
  assert.equal(resolveLedgerSlipRef(db, "alpha", b, { status: "deposit", raw: "5555-6666-7777-8888" }), undefined);
  assert.equal(resolveLedgerSlipRef(db, "alpha", b, { status: "deposit", raw: "9999 0000 1111 2222" }), "9999000011112222");
  assert.equal(errorOf(() => resolveLedgerSlipRef(db, "alpha", b, { status: "deposit", raw: a.slip_ref }))?.status, 409);
  assert.equal(errorOf(() => resolveLedgerSlipRef(db, "alpha", b, { status: "deposit", raw: "" }))?.status, 400);
  assert.equal(errorOf(() => resolveLedgerSlipRef(db, "alpha", b, { status: "deposit", raw: "1#" }))?.status, 400);
  // 老流水（没有 REF）改别的栏位时照样能存，REF 留空
  const old = { ...b, id: 999, tx_id: "", slip_ref: "" };
  assert.equal(resolveLedgerSlipRef(db, "alpha", old, { status: "deposit", raw: "" }), undefined);
  // 非 deposit 行可以带 REF，不查重
  const wd = { ...b, id: 998, tx_id: "W9", status: "withdraw", slip_ref: "" };
  assert.equal(resolveLedgerSlipRef(db, "alpha", wd, { status: "withdraw", raw: a.slip_ref }), a.slip_ref);
});

test("从最近删除恢复：REF 已被别的单用掉 → 冲突", () => {
  const { db, bank } = setup();
  pending(db, "D1");
  pending(db, "D2");
  approve(db, "D2", { bank_account_id: bank, slip_ref: "1111222233334444" });
  const deleted = { company_id: "alpha", tx_id: "D1", status: "deposit", slip_ref: "1111222233334444" };
  assert.equal(restoreSlipRefConflict(db, deleted)?.tx_id, "D2");
  assert.equal(restoreSlipRefConflict(db, { ...deleted, slip_ref: "" }), null);
  assert.equal(restoreSlipRefConflict(db, { ...deleted, tx_id: "D2" }), null);
});

// 列表一次查完全部 REF，审批仍逐张查：两边必须给出同一个答案，否则页面说能审、点了却被拦。
test("接单区列表批量查 REF 的结果，和审批用的逐张查询一模一样（随机数据）", () => {
  let seed = 7;
  const pick = (list) => list[Math.floor(((seed = (seed * 48271) % 2147483647) / 2147483647) * list.length)];
  const seen = { used: 0, clean: 0, duplicate: 0, amount: 0, none: 0 };
  for (let round = 0; round < 60; round++) {
    const { db, bank, betaBank } = setup();
    const refs = ["", "1111", "2222", "3333", "4444", "55-55", "ab 66"];
    const stored = ["", "1111", "2222", "3333", "4444", "5555", "AB66", "9999"];
    for (let i = 0; i < 14; i++) {
      pending(db, "T" + i, { type: pick(["DEPOSIT", "DEPOSIT", "DEPOSIT", "WITHDRAW"]), ref: pick(refs), amount: pick([100, 200]), company: pick(["alpha", "alpha", "alpha", "beta"]) });
    }
    const add = db.prepare("INSERT INTO bank_ledger (company_id, bank_account_id, bank_acc, entry_time, status, amount_in, tx_id, slip_ref) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
    for (let i = 0; i < 20; i++) {
      const company = pick(["alpha", "alpha", "alpha", "beta"]);
      add.run(company, pick([0, 1, 1, 1]) ? (company === "beta" ? betaBank : bank) : 0, "ACC", "2026-11-23 1" + (i % 10) + ":00:00", pick(round % 2 ? ["unclaim", "unclaim", " Unclaim", "withdraw"] : ["deposit", " Deposit ", "unclaim", "withdraw"]), pick([0, 100, 200, 200.004]), pick(["", "", "", "T1", "T2", "T3"]), pick(stored));
    }
    const rows = db.prepare("SELECT * FROM bank_tx_pending WHERE company_id = 'alpha' ORDER BY id").all();
    for (const row of withPendingSlipRefFlags(db, "alpha", rows)) {
      const deposit = row.tx_type === "DEPOSIT" && row.slip_ref;
      const hit = deposit ? findSlipRefConflict(db, "alpha", row.slip_ref, { excludeTxId: row.tx_id }) : null;
      assert.equal(row.slip_ref_used_tx, hit ? String(hit.tx_id || "#" + hit.id) : "");
      const found = deposit && !hit ? claimForPending(db, "alpha", row, row.slip_ref) : null;
      const want = found && {
        ledger_id: found.ledger.id, bank_account_id: found.ledger.bank_account_id, bank_acc: found.ledger.bank_acc,
        amount: found.ledger.amount_in, entry_time: found.ledger.entry_time, problem: found.problem,
      };
      assert.deepEqual(row.slip_claim, want);
      seen[hit ? "used" : !found ? "none" : found.problem || "clean"]++;
    }
  }
  for (const [kind, n] of Object.entries(seen)) assert.ok(n > 5, kind + " 没测到几次：" + n);
});
