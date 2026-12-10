// 快线「没变化的行不写库」（2026-12-10 极限压测：当天单量一多，快线每轮把全部完成单再写一遍，主线程卡顿随单量线性涨）。
// 守着的规矩：跳过只是省掉「本来就不会改任何东西」的写语句，结果必须和以前逐条照跑一模一样——
// - enqueuePendingTx：和改之前的原版逐字拷贝（下面 legacyEnqueue）在几百种随机队列状态上对比，表与审计都要一样；
// - upsertTransactions：一个字段没变就不写、不记审计；任何一个字段变了照写、照记；
// - 本地删掉的行（队里的单、transactions 里的单）下一轮照样补回来（比的是库，不是内存缓存）。
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const projectRoot = path.join(__dirname, "..", "..");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sync-unchanged-skip-"));
process.env.TRADER_DB = path.join(tmpDir, "trader.db");
process.env.TRADER_CONFIG = path.join(projectRoot, "config.example.json");
process.env.TRADER_STATE_DIR = tmpDir;

const { getDb } = require("../db/init");
const { enqueuePendingTx, reopenPlatformCompletedPending, paidAmountForTx, normalizeSqlDateTime, nowSql } = require("../lib/bankApply");
const { cleanLedgerName } = require("../lib/displayName");
const { upsertTransactions } = require("../services/sync");

const db = () => getDb();
for (const id of ["old", "new", "tx"]) db().prepare("INSERT OR IGNORE INTO companies (id, name) VALUES (?, ?)").run(id, id);

// ---- 改之前的 enqueuePendingTx，逐字拷贝（只把模块内的小工具换成导出的同义函数）----
const cents = (n) => Math.round(Number(n || 0) * 100);
const money = (n) => (Number.isFinite(Number(n || 0)) ? Math.abs(Number(n || 0)) : 0);
const paidCentsForTx = (d, cid, txId) => Math.round(paidAmountForTx(d, cid, txId) * 100);
function legacyEnqueue(d, companyId, mappedTxs) {
  if (!mappedTxs?.length) return 0;
  const ins = d.prepare(
    `INSERT OR IGNORE INTO bank_tx_pending
      (company_id, tx_id, tx_type, amount, username, name, tx_time, state, platform_status, attachment_url)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`
  );
  const refreshAttachment = d.prepare(
    `UPDATE bank_tx_pending SET attachment_url = ? WHERE company_id = ? AND tx_id = ? AND attachment_url <> ?`
  );
  const markCompleted = d.prepare(
    `UPDATE bank_tx_pending SET platform_status = 'COMPLETED' WHERE company_id = ? AND tx_id = ? AND platform_status <> 'COMPLETED'`
  );
  const earlyPending = d.prepare(
    `SELECT amount FROM bank_tx_pending
     WHERE company_id = ? AND tx_id = ? AND state = 'pending' AND platform_status IN ('PENDING', 'PROCESSING')`
  );
  const refreshAmount = d.prepare("UPDATE bank_tx_pending SET amount = ? WHERE company_id = ? AND tx_id = ?");
  let n = 0;
  for (const t of mappedTxs) {
    if (!t?.id) continue;
    const typ = String(t.type || "").toUpperCase();
    if (typ !== "DEPOSIT" && typ !== "WITHDRAW") continue;
    const platformStatus = String(t.status || "").trim().toUpperCase() || "COMPLETED";
    if (platformStatus !== "COMPLETED" && platformStatus !== "PENDING") continue;
    if (platformStatus === "COMPLETED") {
      reopenPlatformCompletedPending(d, companyId, t.id);
      const early = earlyPending.get(companyId, t.id);
      if (early && cents(early.amount) !== cents(t.amount) && paidCentsForTx(d, companyId, t.id) === 0) {
        refreshAmount.run(money(t.amount), companyId, t.id);
      }
      markCompleted.run(companyId, t.id);
    }
    const attachment = String(t.attachment_url || "").trim();
    if (attachment) refreshAttachment.run(attachment, companyId, t.id, attachment);
    const logged = d.prepare("SELECT 1 FROM bank_balance_log WHERE tx_id = ?").get(t.id);
    if (logged) continue;
    const txTime = normalizeSqlDateTime(t.created_at) || nowSql();
    const info = ins.run(companyId, t.id, typ, money(t.amount), t.username || "", cleanLedgerName(t.name), txTime, platformStatus, attachment);
    if (info.changes) n += 1;
  }
  return n;
}

// ---- 随机场景：本地队里的样子 × 盘方送来的样子 ----
let seed = 20261210;
const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const pick = (arr) => arr[Math.floor(rand() * arr.length)];
const STATES = [null, "pending", "approved", "skipped", "expired", "deleted", "rejected"];
const PLATFORM = ["", "PENDING", "PROCESSING", "COMPLETED", "REJECTED", "CANCELLED", null];
const ATTACH = [null, "", "https://cdn.example.test/a.png", "https://cdn.example.test/b.png"];
const INCOMING_STATUS = ["COMPLETED", "COMPLETED", "COMPLETED", "PENDING", "REJECTED", ""];

function seedScenario(cid, prefix, s) {
  const txId = prefix + s.n;
  if (s.state) {
    db().prepare(
      `INSERT INTO bank_tx_pending (company_id, tx_id, tx_type, amount, username, name, tx_time, state, platform_status, attachment_url)
       VALUES (?, ?, ?, ?, 'cust', 'Customer', '2026-12-10 10:00:00', ?, ?, ?)`
    ).run(cid, txId, s.type, s.localAmount, s.state, s.platform, s.localAttach);
  }
  if (s.logged) db().prepare("INSERT INTO bank_balance_log (bank_account_id, tx_id, amount) VALUES (1, ?, ?)").run(txId, s.localAmount);
  if (s.paid) {
    db().prepare(
      `INSERT INTO bank_ledger (bank_account_id, company_id, entry_time, tx_id, status, amount_in, amount_out)
       VALUES (1, ?, '2026-12-10 10:01:00', ?, 'withdraw', 0, 10)`
    ).run(cid, txId);
  }
  return {
    id: txId, type: s.type, amount: s.incomingAmount, status: s.incomingStatus, attachment_url: s.incomingAttach,
    username: "cust", name: "Customer", created_at: "2026-12-10T10:00:00+10:00",
  };
}
const snapshot = (cid, prefix) =>
  db()
    .prepare(
      `SELECT tx_id, tx_type, amount, state, platform_status, attachment_url, decided_by, bank_account_id, approve_mode
       FROM bank_tx_pending WHERE company_id = ? ORDER BY tx_id`
    )
    .all(cid)
    .map((r) => ({ ...r, tx_id: r.tx_id.slice(prefix.length) }));
const auditCounts = (cid) =>
  db().prepare("SELECT action, COUNT(*) AS n FROM audit_events WHERE company_id = ? GROUP BY action ORDER BY action").all(cid);

test("enqueuePendingTx 和改之前的逐条照跑结果完全一样（几百种随机状态，连跑两轮）", () => {
  const scenarios = [];
  for (let n = 0; n < 600; n++) {
    scenarios.push({
      n,
      type: pick(["DEPOSIT", "WITHDRAW", "BONUS"]),
      state: pick(STATES),
      platform: pick(PLATFORM) ?? "",
      localAttach: pick(ATTACH) ?? "",
      localAmount: pick([100, 100, 95]),
      logged: rand() < 0.25,
      paid: rand() < 0.15,
      incomingStatus: pick(INCOMING_STATUS),
      incomingAttach: pick(ATTACH),
      incomingAmount: pick([100, 100, 120]),
    });
  }
  const oldRows = scenarios.map((s) => seedScenario("old", "O-", s));
  const newRows = scenarios.map((s) => seedScenario("new", "N-", s));
  for (let round = 1; round <= 2; round++) {
    const a = legacyEnqueue(db(), "old", oldRows);
    const b = enqueuePendingTx(db(), "new", newRows);
    assert.equal(b, a, `第 ${round} 轮新入队张数`);
    assert.deepEqual(snapshot("new", "N-"), snapshot("old", "O-"), `第 ${round} 轮队列不一样`);
    assert.deepEqual(auditCounts("new"), auditCounts("old"), `第 ${round} 轮审计不一样`);
  }
  // 场景真的覆盖到了会写东西的分支（不然上面的「一样」没意义）
  const actions = auditCounts("new").map((r) => r.action);
  assert.ok(actions.includes("pending.restored"), "覆盖到放回待处理");
  const changed = snapshot("new", "N-").filter((r) => r.platform_status === "COMPLETED").length;
  assert.ok(changed > 50, "覆盖到标完成");
});

test("队里的单被删掉：同一张盘方单下一轮照样补回来", () => {
  const row = { id: "DEL-1", type: "DEPOSIT", amount: 50, status: "COMPLETED", username: "u", name: "N", created_at: "2026-12-10T10:00:00+10:00" };
  assert.equal(enqueuePendingTx(db(), "tx", [row]), 1);
  assert.equal(enqueuePendingTx(db(), "tx", [row]), 0, "已在队里");
  db().prepare("DELETE FROM bank_tx_pending WHERE company_id = 'tx' AND tx_id = 'DEL-1'").run();
  assert.equal(enqueuePendingTx(db(), "tx", [row]), 1, "删掉后补回");
});

function txRow(overrides = {}) {
  return {
    company_id: "tx", id: "T-1", type: "DEPOSIT", customer_id: "c1", username: "u1", name: "Name", mobile: "", amount: 100,
    bank_name: "BSP", bank_account_name: "", bank_account_number: "0001", bank_bsb: "", payid: "", method: "bank",
    status: "COMPLETED", attachment_url: "https://cdn.example.test/a.png", created_at: "2026-12-10T10:00:00+10:00",
    created_date: "2026-12-10", processed_at: "", completed_at: "", operator: "", remark: "", promo_id: "", promo_name: "",
    synced_at: new Date().toISOString(), ...overrides,
  };
}
const txAudit = () =>
  db()
    .prepare("SELECT action, COUNT(*) AS n FROM audit_events WHERE company_id = 'tx' AND action LIKE 'platform_transaction.%' GROUP BY action")
    .all()
    .map((r) => ({ action: r.action, n: r.n }));
const txGet = () => db().prepare("SELECT * FROM transactions WHERE company_id = 'tx' AND id = 'T-1'").get();

test("upsertTransactions：没变就不写不记；任何字段变了照写照记；空图 / 空活动不冲掉旧值；删了补回", () => {
  upsertTransactions(db(), [txRow()]);
  const firstSynced = txGet().synced_at;
  assert.deepEqual(txAudit(), [{ action: "platform_transaction.synced", n: 1 }]);

  upsertTransactions(db(), [txRow({ synced_at: "2099-01-01T00:00:00Z" })]);
  assert.equal(txGet().synced_at, firstSynced, "一个字段都没变：不写");
  // 新值空着、按规则会保留旧值的字段：也算没变
  upsertTransactions(db(), [txRow({ attachment_url: "", promo_id: "", synced_at: "2099-01-01T00:00:00Z" })]);
  assert.equal(txGet().synced_at, firstSynced);
  assert.equal(txGet().attachment_url, "https://cdn.example.test/a.png");
  assert.equal(txAudit().find((r) => r.action === "platform_transaction.changed"), undefined);

  // 每次只改一个字段，其余沿用库里现在的值
  const CHANGES = { status: "REJECTED", amount: 120, remark: "x", attachment_url: "https://cdn.example.test/b.png", completed_at: "2026-12-10T11:00:00+10:00", promo_id: "P9" };
  for (const [field, value] of Object.entries(CHANGES)) {
    const now = txGet();
    const keep = Object.fromEntries(Object.keys(CHANGES).map((k) => [k, now[k]]));
    upsertTransactions(db(), [txRow({ ...keep, [field]: value })]);
    assert.equal(String(txGet()[field]), String(value), `${field} 变了要写进去`);
  }
  assert.equal(txAudit().find((r) => r.action === "platform_transaction.changed").n, 6, "每次变化一条审计");

  db().prepare("DELETE FROM transactions WHERE company_id = 'tx' AND id = 'T-1'").run();
  upsertTransactions(db(), [txRow()]);
  assert.ok(txGet(), "本地删掉的下一轮补回来");
});
