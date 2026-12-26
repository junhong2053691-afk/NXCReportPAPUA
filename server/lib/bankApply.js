"use strict";

const {
  ADJUSTMENT_STATUS,
  refreshBankBalance,
  bankBranchOf,
  balanceFromLedger,
  displayBalanceForAccount,
} = require("./bankReport");
const { SQL_OPERATING, isBanned } = require("./bankLifecycle");
const { formatWallClock, todayKey, localMidnightUtc, shiftDateKey } = require("./dates");
const { cleanLedgerName } = require("./displayName");
const { notifyPendingChanged } = require("./pendingEvents");
const { heldCentsForBank, refHeldBy, isOrphanHold } = require("./approvalHolds");
const { isDemoTenant } = require("./readConfig");
const {
  LEDGER_FIELDS,
  PENDING_FIELDS,
  appendAuditEvent,
  ledgerRefs,
  pendingRefs,
  pickFields,
  requireReason,
  runAtomic,
  systemActor,
} = require("./auditLog");
const {
  normalizeSlipRef,
  requiredSlipRefForApproval,
  optionalSlipRef,
  withPendingSlipRefFlags,
  claimForPending,
  assertClaimMatches,
  resolveWalletClaim,
  assertRefUnused,
} = require("./slipRef");
const { convertUnclaimToDeposit, unclaimedSignature } = require("./bankIns");

// PAPUA 2026-11-18 起不再区分渠道类型（原 payment_gateway / ghost / nominee）：新建一律 nominee，
// 接口不再接受 account_kind，启动迁移把老数据也归成 nominee。
const ACCOUNT_KINDS = ["nominee"];
// 新公司默认的 C STATUS 选项。原版是 4 家澳洲公司的简称（EZ68 / PK7 / RX66 / AuX6）+ LH，
// PAPUA 不预置：往来方由员工在 C STATUS 设置里自己加，或第一次「调钱」时自动存成选项。
const C_STATUS_DEFAULTS = [];

const IN_STATUSES = new Set(["deposit", "cash in", "new", "bank transfer", "unclaim", "redeposit", "amopay", "test in"]);
// bank fee 只由 insertTransferFee 写（CONTEXT.md「提现 / 转账手续费」），不进任何下拉 / 调钱白名单。
const BANK_FEE_STATUS = "bank fee";
const OUT_STATUSES = new Set(["withdraw", "wrong", "cash out", "give back", "expenses", "exchange", "bank trf", "test out", BANK_FEE_STATUS]);
const PLATFORM_LEDGER_STATUSES = new Set(["deposit", "withdraw", "cash in"]);

function nowSql() {
  return formatWallClock();
}

function normalizeSqlDateTime(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  // 只有**结尾**带 Z 或带偏移才算「带时区的瞬间」，才交给 formatWallClock 去换算。
  //
  // ⚠️ 这个判定以前写成 /[TzZ]|.../，把 ISO 的**分隔符 T** 和时区标记 Z 混进了同一个
  // 字符类，于是 "2026-09-15T23:50" 这种裸时间串也被送进 Date.parse——而 ES 规范
  // 规定不带偏移的日期时间串按**进程本地时区**解析，不是按配置时区。结果同一个输入
  // 在不同实例上会被静默平移「进程 TZ 与配置 TZ 之差」那么多小时（马来实例留着
  // TZ=Australia/Sydney 就是 2 小时）。裸时间串必须走下面「原样当墙上时间」那条路。
  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(raw)) return formatWallClock(raw);
  const text = raw.replace("T", " ");
  const m = text.match(/^(\d{4}-\d{2}-\d{2})\s+(\d{1,2}:\d{2}(?::\d{2})?)/);
  if (!m) return "";
  const [year, month, day] = m[1].split("-").map(Number);
  const dateCheck = new Date(Date.UTC(year, month - 1, day));
  if (
    dateCheck.getUTCFullYear() !== year
    || dateCheck.getUTCMonth() + 1 !== month
    || dateCheck.getUTCDate() !== day
  ) return "";
  const parts = m[2].split(":");
  const hh = String(Math.min(23, Math.max(0, Number(parts[0]) || 0))).padStart(2, "0");
  const mm = String(Math.min(59, Math.max(0, Number(parts[1]) || 0))).padStart(2, "0");
  const ss = String(Math.min(59, Math.max(0, Number(parts[2]) || 0))).padStart(2, "0");
  return `${m[1]} ${hh}:${mm}:${ss}`;
}

// 浏览器时钟可能比服务器快一点，「当前时间」差几分钟不算未来。
const FUTURE_ENTRY_SLACK_MS = 5 * 60 * 1000;

// 默认记平台单的日期与时间（Excel 按平台单那天算，2026-11-06 与用户确认）。
// 员工改过的时间**不能晚于现在**：演练里只把日期改成今天、时间留着平台的 16:55，而当时
// 才 14:30，于是落成一笔「未来流水」。前端改日期时会把时间跳到现在，这里是最后一道闸，
// 拒绝而不是静默改写。平台自己的 tx_time 不受这条限制（那是平台的时钟，不是人填的）。
function pendingLedgerEntryTime(pending, requested, nowMs = Date.now()) {
  const txTime = normalizeSqlDateTime(pending?.tx_time) || nowSql();
  const reqTime = normalizeSqlDateTime(requested);
  if (String(requested || "").trim() && !reqTime) {
    throw Object.assign(new Error("入账日期或时间无效"), { status: 400 });
  }
  if (reqTime && reqTime > formatWallClock(new Date(nowMs + FUTURE_ENTRY_SLACK_MS).toISOString())) {
    throw Object.assign(new Error("入账时间不能晚于现在"), { status: 400 });
  }
  // 下限：入账日期不得早于平台单日期的前一天（先转账、过了午夜才下单留一天余量）。
  // 2026-11-13 rolex66 17271440755：11-13 的单审批时日期被误改成 10-13，这里没有下限就照单
  // 全收，11-13 的流水与日报里凭空少了这笔，看起来就像漏单。补付批次的默认时间是现在，但下限
  // 仍按**原平台单日期**（platform_tx_time），手填回平台那天是合法的。
  const floorTime = normalizeSqlDateTime(pending?.platform_tx_time) || txTime;
  const minDate = shiftDateKey(floorTime.slice(0, 10), -1);
  if (reqTime && reqTime.slice(0, 10) < minDate) {
    throw Object.assign(
      new Error(`入账日期早于平台单日期（${reqTime.slice(5, 10)}，平台 ${floorTime.slice(5, 10)}），请检查`),
      { status: 400 }
    );
  }
  // Keep the platform timestamp in pending.tx_time. The separately stored
  // approval timestamp is intentionally editable and remains auditable.
  return reqTime || txTime;
}

function money(n) {
  const v = Number(n || 0);
  return Number.isFinite(v) ? Math.abs(v) : 0;
}

function auditActorValue(actor) {
  if (actor && typeof actor === "object") return actor;
  const username = String(actor || "").trim();
  return {
    type: username ? "unknown" : "unknown",
    userId: null,
    username,
    name: "",
    role: "",
  };
}

function actorUsername(actor) {
  if (actor && typeof actor === "object") return String(actor.username || actor.name || "");
  return String(actor || "");
}

function bankAccLabel(bank) {
  if (!bank) return "";
  const head = (bankBranchOf(bank) || "Bank").slice(0, 40);
  const sub = String(bank.account_name || bank.payid || "").trim().slice(0, 40);
  return sub ? `${head} (${sub})` : head;
}

function mapAmountFields(direction, status, amount) {
  const amt = money(amount);
  const st = String(status || "").toLowerCase().trim();
  const dir = String(direction || "").toLowerCase() === "out" ? "out" : "in";
  const fields = {
    status: st,
    amount_in: 0,
    amount_out: 0,
    help_amount: 0,
    trf_amount: 0,
  };
  if (dir === "in") {
    if (st === "bank transfer") fields.trf_amount = amt;
    else fields.amount_in = amt;
    if (!st) fields.status = "deposit";
  } else {
    if (st === "bank trf") fields.help_amount = amt;
    else fields.amount_out = amt;
    if (!st) fields.status = "withdraw";
  }
  return fields;
}

// 「别家替我付客户提现」的落列：withdraw + help_amount。审批的「调钱」与「拆分调钱」协助部分
// 共用这一份——两处各写一遍，就是它们曾经一个落 trf_amount、一个落 amount_in 的原因。
function helpWithdrawFields(amount) {
  return { status: "withdraw", amount_in: 0, amount_out: 0, help_amount: money(amount), trf_amount: 0 };
}

// Keep manual IN/OUT status validation in sync with the dropdown options.
// 没有 bank transfer：它只作为两户互转的另一半由系统写（CONTEXT.md「两户互转」）。
// redeposit 两个方向都有，且永远不绑银行（CONTEXT.md「REDEP」）。
const TRANSFER_IN_STATUSES = new Set(["deposit", "cash in", "new", "unclaim", "redeposit", "amopay", "test in"]);
const TRANSFER_OUT_STATUSES = new Set(["withdraw", "wrong", "cash out", "give back", "expenses", "exchange", "bank trf", "redeposit", "test out"]);

function assertTransferStatus(direction, status) {
  const dir = String(direction || "").toLowerCase() === "in" ? "in" : "out";
  const st = String(status || "").toLowerCase().trim();
  const allowed = dir === "in" ? TRANSFER_IN_STATUSES : TRANSFER_OUT_STATUSES;
  if (!allowed.has(st)) {
    throw Object.assign(new Error(`${dir === "in" ? "IN" : "OUT"} 调钱状态无效`), { status: 400 });
  }
  return st;
}

function ensureCStatusOptions(db, companyId) {
  const count = db
    .prepare("SELECT COUNT(*) AS n FROM bank_c_status_options WHERE company_id = ?")
    .get(companyId).n;
  if (count > 0) return;
  if (isDemoTenant()) return;
  const ins = db.prepare(
    `INSERT OR IGNORE INTO bank_c_status_options (company_id, name, target_company_id, sort_order)
     VALUES (?, ?, ?, ?)`
  );
  C_STATUS_DEFAULTS.forEach((o, i) => {
    const target = o.target && o.target !== companyId ? o.target : "";
    ins.run(companyId, o.name, target, i + 1);
  });
}

// 「本公司的名字」：任何公司（含自己）把 target_company_id 指向本公司的 C STATUS 名，即别家
// 怎么叫我。C STATUS 记的是与对方公司的往来，填自己没有对手、对不了平，只会在 C STATUS 表里
// 多一行永远不归零的数（2026-11-06 员工演练：AuX6→aussiex6 自指项、救封禁户时填 EZ68）。
// 返回小写名集合；纯外部往来方（如 LH，没有关联公司）不在其中。
function selfCStatusNames(db, companyId) {
  const rows = db
    .prepare("SELECT DISTINCT name FROM bank_c_status_options WHERE target_company_id = ? AND name <> ''")
    .all(String(companyId || ""));
  return new Set(rows.map((r) => String(r.name).trim().toLowerCase()).filter(Boolean));
}

function assertNotSelfCStatus(db, companyId, value) {
  const self = selfCStatusNames(db, companyId);
  if (!self.size) return;
  const hit = splitCStatusNames(value).find((name) => self.has(name.toLowerCase()));
  if (hit) {
    throw Object.assign(new Error(`C STATUS「${hit}」是本公司，不能填本公司`), { status: 400 });
  }
}

function listCStatusOptions(db, companyId) {
  ensureCStatusOptions(db, companyId);
  const self = selfCStatusNames(db, companyId);
  // is_self：录入用的下拉要藏掉；管理页仍要列出来，库里已有的自指项才删得掉。
  return db
    .prepare(
      `SELECT name, target_company_id, reconcile_required, sort_order FROM bank_c_status_options
       WHERE company_id = ? ORDER BY sort_order ASC, name ASC`
    )
    .all(companyId)
    .map((o) => ({ ...o, is_self: self.has(String(o.name).trim().toLowerCase()) ? 1 : 0 }));
}

function upsertCStatusOption(db, companyId, name, targetCompanyId, reconcileRequired) {
  const n = String(name || "").trim();
  if (!n) return null;
  if (targetCompanyId != null && String(targetCompanyId).trim() === String(companyId)) {
    throw Object.assign(new Error("C STATUS 不能关联本公司"), { status: 400 });
  }
  ensureCStatusOptions(db, companyId);
  const existing = db
    .prepare("SELECT * FROM bank_c_status_options WHERE company_id = ? AND name = ?")
    .get(companyId, n);
  if (existing) {
    if (targetCompanyId != null) {
      db.prepare(
        "UPDATE bank_c_status_options SET target_company_id = ? WHERE company_id = ? AND name = ?"
      ).run(String(targetCompanyId), companyId, n);
    }
    if (reconcileRequired != null) {
      db.prepare(
        "UPDATE bank_c_status_options SET reconcile_required = ? WHERE company_id = ? AND name = ?"
      ).run(Number(reconcileRequired) ? 1 : 0, companyId, n);
    }
    return db
      .prepare("SELECT * FROM bank_c_status_options WHERE company_id = ? AND name = ?")
      .get(companyId, n);
  }
  const max = db
    .prepare("SELECT COALESCE(MAX(sort_order), 0) AS m FROM bank_c_status_options WHERE company_id = ?")
    .get(companyId).m;
  db.prepare(
    `INSERT INTO bank_c_status_options (company_id, name, target_company_id, reconcile_required, sort_order)
     VALUES (?, ?, ?, ?, ?)`
  ).run(companyId, n, targetCompanyId == null ? "" : String(targetCompanyId), Number(reconcileRequired) ? 1 : 0, max + 1);
  return db
    .prepare("SELECT * FROM bank_c_status_options WHERE company_id = ? AND name = ?")
    .get(companyId, n);
}

function splitCStatusNames(value) {
  return String(value || "")
    .split(/[,\n;\/|]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function linkedCompanyForCStatus(db, companyId, value) {
  for (const name of splitCStatusNames(value)) {
    const row = db
      .prepare(
        `SELECT target_company_id FROM bank_c_status_options
         WHERE company_id = ? AND name = ? AND target_company_id <> ?
         LIMIT 1`
      )
      .get(companyId, name, companyId);
    const target = String(row?.target_company_id || "").trim();
    if (target) return target;
  }
  return "";
}

function upsertCStatusOptions(db, companyId, value, targetCompanyId) {
  const names = splitCStatusNames(value);
  if (!names.length) return null;
  let last = null;
  names.forEach((name) => {
    last = upsertCStatusOption(db, companyId, name, targetCompanyId);
  });
  return last;
}

function logAccountEvent(db, { companyId, bankAccountId, event, note, user }) {
  db.prepare(
    `INSERT INTO bank_account_events (company_id, bank_account_id, event, note, actor)
     VALUES (?, ?, ?, ?, ?)`
  ).run(companyId, bankAccountId, event, String(note || ""), String(user || ""));
}

function insertLedger(db, row) {
  // 单据 REF（lib/slipRef.js）：充值审批必有，提现 / 调钱选填；没有就不写这一列（默认空串）。
  const slipRef = String(row.slip_ref || "");
  // fee_of_id 只有手续费行有；同理只在有值时才写，老测试夹具没有这一列也能跑。
  const feeOfId = Number(row.fee_of_id || 0);
  const kind = String(row.bank_in_kind || ""); // 只有钱包进账登记有（lib/bankIns.js）
  const result = db
    .prepare(
      `INSERT INTO bank_ledger
        (bank_account_id, company_id, entry_time, tx_id, status, amount_in, amount_out,
         help_amount, trf_amount, bank_acc, username, name, c_status, other_info, remark,
         auto_generated, transfer_group_id${slipRef ? ", slip_ref" : ""}${feeOfId ? ", fee_of_id" : ""}${kind ? ", bank_in_kind" : ""})
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${slipRef ? ", ?" : ""}${feeOfId ? ", ?" : ""}${kind ? ", ?" : ""})`
    )
    .run(
      Number(row.bank_account_id || 0),
      row.company_id,
      row.entry_time || nowSql(),
      String(row.tx_id || ""),
      String(row.status || "deposit"),
      money(row.amount_in),
      money(row.amount_out),
      money(row.help_amount),
      money(row.trf_amount),
      String(row.bank_acc || ""),
      String(row.username || ""),
      row.auto_generated ? cleanLedgerName(row.name) : String(row.name || ""),
      String(row.c_status || ""),
      String(row.other_info || ""),
      String(row.remark || ""),
      row.auto_generated ? 1 : 0,
      String(row.transfer_group_id || ""),
      ...(slipRef ? [slipRef] : []),
      ...(feeOfId ? [feeOfId] : []),
      ...(kind ? [kind] : [])
    );
  const id = result.lastInsertRowid;
  if (row.bank_account_id) refreshBankBalance(db, Number(row.bank_account_id));
  return db.prepare("SELECT * FROM bank_ledger WHERE id = ?").get(id);
}

// ---- 转账手续费（CONTEXT.md「提现 / 转账手续费」，PAPUA 2026-11-27）--------------------
// 公司设置的每笔手续费。老库 / 测试夹具没有 transfer_fee 列、或公司不存在 → 0（不记）。
function feeFor(db, companyId) {
  try {
    const row = db.prepare("SELECT transfer_fee FROM companies WHERE id = ?").get(String(companyId || ""));
    return cents(row?.transfer_fee) > 0 ? cents(row.transfer_fee) / 100 : 0;
  } catch (_) {
    return 0;
  }
}

// 我方户口付出 amount 之前的余额闸（docs/adr/0001：余额 < 金额 + 手续费 → 拦死，无例外）。
// 余额 = 页面显示 / 超上限报警同一个数（displayBalanceForAccount，今天）：问的是「户口里现在有没有这么多钱」。
// 预检（回写盘方之前）和写账事务里各调一次，两次之间别的审批用掉的钱也拦得住。
// transfers = 这次从这户转出几笔（拆分调钱同户口多行就是多笔，每笔各扣一次手续费），amount 是它们的合计。
// selfTxId = 这次审批的平台单号：别的审批正在回写盘方、已经占住的钱（lib/approvalHolds.js）不能再用，
// 自己的占位不算。不传（非审批的调用）就扣掉所有占位。
function assertCanPayFromBank(db, companyId, bank, amount, transfers = 1, selfTxId = "") {
  const feeCents = cents(feeFor(db, companyId)) * Math.max(1, Number(transfers) || 1);
  const needCents = cents(money(amount)) + feeCents;
  const balanceCents = cents(displayBalanceForAccount(db, bank));
  const heldCents = heldCentsForBank(companyId, bank.id, selfTxId);
  const haveCents = balanceCents - heldCents;
  if (haveCents >= needCents) return;
  const f = (c) => (c / 100).toFixed(2);
  throw Object.assign(
    new Error(
      `${bankAccLabel(bank)} 余额 ${f(balanceCents)}`
      + (heldCents ? `（其中 ${f(heldCents)} 正被别的提现审批占用，可用 ${f(haveCents)}）` : "")
      + `，不够付 ${f(needCents)}`
      + (feeCents ? `（含手续费 ${f(feeCents)}）` : "")
      + "。先审批充值或调钱进来"
    ),
    { status: 409, code: "INSUFFICIENT_BALANCE" }
  );
}

// 拆分调钱一批的自付行按户口合并后逐户过闸：该户本批金额之和 + 行数 × 手续费 ≤ 余额。
function splitSelfRowsByBank(selfRows) {
  const byBank = new Map();
  for (const row of selfRows || []) {
    const hit = byBank.get(row.bank.id) || { bank: row.bank, cents: 0, count: 0 };
    hit.cents += cents(row.amount);
    hit.count += 1;
    byBank.set(row.bank.id, hit);
  }
  return byBank;
}

function assertSplitSelfRowsPayable(db, companyId, selfRows, selfTxId = "") {
  for (const { bank, cents: c, count } of splitSelfRowsByBank(selfRows).values()) {
    assertCanPayFromBank(db, companyId, bank, c / 100, count, selfTxId);
  }
}

// 给我方户口转出的一笔（parentRow，刚写进 bank_ledger 的那行）记手续费。**所有扣费点只调这一个**。
// 设置为 0、或那笔没绑我方户口 → 什么都不写，返回 null。
// 不挂 tx_id：已付 / 防重锁 / 恢复冲突都按 tx_id 找行，手续费混进去会被当成同一张单的另一笔。
function insertTransferFee(db, companyId, parentRow) {
  const fee = feeFor(db, companyId);
  const bankId = Number(parentRow?.bank_account_id || 0);
  if (!fee || !bankId || !parentRow?.id) return null;
  return insertLedger(db, {
    bank_account_id: bankId,
    company_id: companyId,
    entry_time: parentRow.entry_time,
    tx_id: "",
    ...mapAmountFields("out", BANK_FEE_STATUS, fee),
    bank_acc: parentRow.bank_acc || "",
    name: "",
    other_info: `bank fee for #${parentRow.id}`,
    auto_generated: Number(parentRow.auto_generated) ? 1 : 0,
    transfer_group_id: parentRow.transfer_group_id || "",
    fee_of_id: parentRow.id,
  });
}

function markBalanceLog(db, bankAccountId, txId, amount) {
  if (!txId) return;
  db.prepare(
    "INSERT OR IGNORE INTO bank_balance_log (bank_account_id, tx_id, amount) VALUES (?, ?, ?)"
  ).run(Number(bankAccountId || 0), String(txId), money(amount));
}

// ---- 拆分调钱 · 分批付（CONTEXT.md「拆分调钱」，2026-11-13）---------------------------
// 已付 = 账上同一 tx_id 的 withdraw 流水 amount_out + help_amount，**每次现算、不另存**：
// 删一批、恢复一批之后它自然就对，不会有一个「已付」列和账本对不上。
const PAID_SUM_SQL = "COALESCE(SUM(amount_out + help_amount), 0)";
const PAID_FOR_PENDING_SQL = `CASE WHEN p.tx_type = 'WITHDRAW' THEN (
  SELECT ${PAID_SUM_SQL} FROM bank_ledger l
   WHERE l.company_id = p.company_id AND l.tx_id = p.tx_id AND LOWER(TRIM(l.status)) = 'withdraw'
) ELSE 0 END`;
const SPLIT_MAX_SELF_BANKS = 10; // 用户定：一批最多 10 个不同的自付户口
const SPLIT_MAX_SELF_ROWS = 50; // 只是挡住异常请求；同一户口可以填多行
const SPLIT_MAX_HELPERS = 50;
const cents = (n) => Math.round(Number(n || 0) * 100);

function paidCentsForTx(db, companyId, txId) {
  const tx = String(txId || "").trim();
  if (!tx) return 0;
  const row = db
    .prepare(
      `SELECT ${PAID_SUM_SQL} AS paid FROM bank_ledger
       WHERE company_id = ? AND tx_id = ? AND LOWER(TRIM(status)) = 'withdraw'`
    )
    .get(companyId, tx);
  return cents(row?.paid);
}

function paidAmountForTx(db, companyId, txId) {
  return paidCentsForTx(db, companyId, txId) / 100;
}

function withPaidAmounts(row) {
  // 直接写在刚查出来的这一行上，不复制：node:sqlite 的行对象展开很慢，积压一千多张时光复制就占主线程 17%（2026-12-26）。
  const paid = cents(row.paid_amount);
  row.paid_amount = paid / 100;
  row.remaining_amount = Math.max(0, cents(row.amount) - paid) / 100;
  return row;
}

// 关单时平台单记录上的户口 / C STATUS：账上第一个自付户口、所有协助方的名字（去重）。
function splitSummaryForTx(db, companyId, txId) {
  const first = db
    .prepare(
      `SELECT bank_account_id FROM bank_ledger
       WHERE company_id = ? AND tx_id = ? AND LOWER(TRIM(status)) = 'withdraw' AND bank_account_id > 0
       ORDER BY id ASC LIMIT 1`
    )
    .get(companyId, txId);
  const names = db
    .prepare(
      `SELECT c_status FROM bank_ledger
       WHERE company_id = ? AND tx_id = ? AND LOWER(TRIM(status)) = 'withdraw' AND c_status <> ''
       ORDER BY id ASC`
    )
    .all(companyId, txId)
    .map((r) => String(r.c_status).trim())
    .filter(Boolean);
  return { bankAccountId: Number(first?.bank_account_id || 0), cStatus: [...new Set(names)].join(", ") };
}

// 一行是不是拆分调钱写出来的批次行，且它属于一张 withdraw 平台单。是就返回那张单。
function splitPendingForRow(db, row) {
  if (!row || !Number(row.auto_generated) || !String(row.transfer_group_id || "").trim()) return null;
  if (String(row.status || "").trim().toLowerCase() !== "withdraw") return null;
  if (!String(row.tx_id || "").trim()) return null;
  const pending = db
    .prepare("SELECT * FROM bank_tx_pending WHERE company_id = ? AND tx_id = ?")
    .get(row.company_id, row.tx_id);
  return pending && String(pending.tx_type || "").toUpperCase() === "WITHDRAW" ? pending : null;
}

function rowPaidCents(row) {
  return cents(money(row?.amount_out) + money(row?.help_amount));
}

const PENDING_REOPEN_SQL = `UPDATE bank_tx_pending
  SET state='pending', bank_account_id=0, approve_mode='', c_status='', decided_at=NULL, decided_by=''
  WHERE company_id=? AND tx_id=?`;

// 恢复一行拆分批次之后，按账上实际已付决定这张单的状态：付满 → 关单（approve_mode = restored）；
// 没付满 → 待处理（哪怕它之前被跳过：账上有钱的单不能停在已跳过）。调用方在事务里调用。
function settleSplitPendingAfterRestore(db, companyId, txId, actorName, entryTime = "") {
  const pending = db
    .prepare("SELECT * FROM bank_tx_pending WHERE company_id = ? AND tx_id = ?")
    .get(companyId, txId);
  if (!pending) return null;
  const paid = paidCentsForTx(db, companyId, txId);
  const { bankAccountId, cStatus } = splitSummaryForTx(db, companyId, txId);
  if (paid > 0) markBalanceLog(db, bankAccountId, txId, pending.amount);
  if (paid >= cents(pending.amount)) {
    if (pending.state !== "approved") {
      db.prepare(
        `UPDATE bank_tx_pending
         SET state='approved', bank_account_id=?, approve_mode='restored', c_status=?,
             approved_entry_time=?, approved_at=datetime('now'), approved_by=?,
             decided_at=datetime('now'), decided_by=?
         WHERE company_id=? AND tx_id=?`
      ).run(bankAccountId, cStatus, entryTime || "", actorName || "", actorName || "", companyId, txId);
    }
    return "approved";
  }
  if (pending.state !== "pending") db.prepare(PENDING_REOPEN_SQL).run(companyId, txId);
  return "pending";
}

// 按已付结单的只读预检。拆出来的理由同 prepareApproval：回写盘方之前先确认本地能结单。
function prepareCloseShort(db, companyId, txId, reason) {
  const why = String(reason || "").trim();
  if (!why) throw Object.assign(new Error("请填写结单原因"), { status: 400 });
  const pending = db
    .prepare("SELECT * FROM bank_tx_pending WHERE company_id = ? AND tx_id = ? AND state = 'pending'")
    .get(companyId, txId);
  if (!pending) throw Object.assign(new Error("Pending not found"), { status: 404 });
  const paid = pending.tx_type === "WITHDRAW" ? paidCentsForTx(db, companyId, txId) : 0;
  if (paid <= 0) {
    throw Object.assign(new Error("这张单还没付过钱，不能按已付结单；不处理请用跳过"), { status: 400 });
  }
  return { pending, paid, why };
}

// 按已付金额结单（CONTEXT.md「拆分调钱」）：已付 > 0、原因必填，关单、不补任何流水。
function closePendingShort(db, companyId, txId, actor, reason) {
  const { pending, paid, why } = prepareCloseShort(db, companyId, txId, reason);
  const by = actorUsername(actor);
  return runAtomic(db, () => {
    const { bankAccountId, cStatus } = splitSummaryForTx(db, companyId, txId);
    const last = db
      .prepare(
        `SELECT entry_time FROM bank_ledger WHERE company_id = ? AND tx_id = ? AND LOWER(TRIM(status)) = 'withdraw'
         ORDER BY id DESC LIMIT 1`
      )
      .get(companyId, txId);
    db.prepare(
      `UPDATE bank_tx_pending SET state='approved', bank_account_id=?, approve_mode='split_closed',
        c_status=?, approved_entry_time=?, approved_at=datetime('now'), approved_by=?,
        decided_at=datetime('now'), decided_by=? WHERE id=?`
    ).run(bankAccountId, cStatus, last?.entry_time || "", by, by, pending.id);
    const saved = db.prepare("SELECT * FROM bank_tx_pending WHERE id=?").get(pending.id);
    appendAuditEvent(db, {
      companyId,
      action: "pending.closed_short",
      source: "user",
      actor: auditActorValue(actor),
      summary: `按已付结单 ${pending.tx_id}（已付 ${(paid / 100).toFixed(2)} / ${money(pending.amount).toFixed(2)}）`,
      reason: why,
      before: pickFields(pending, PENDING_FIELDS),
      after: pickFields(saved, PENDING_FIELDS),
      metadata: { paid_amount: paid / 100, remaining_amount: (cents(pending.amount) - paid) / 100 },
      refs: pendingRefs(saved),
    });
    return saved;
  });
}

// platform_status 跟着平台单的 status 走（lib/platformPending.js）：
// - COMPLETED（或没有 status 的老调用）照旧入队，并把已在队里的单标成 COMPLETED——
//   平台待审时就进队的单，后来在盘方后台被人直接审掉了，靠这一步知道不用再回写；
// - PENDING 只在「平台待审单直连」开着时由快线送进来，入队标 PENDING，已在队里的不动
//   （绝不把已完成的单降回待审）；
// - REJECTED / CANCELLED 等不入队：盘方没收到钱 / 没出钱的单不该出现在接单区。
// 平台待审时就进了接单区、在这里被跳过（之后过期 / 被删），后来却在盘方完成了的单：盘方已经给会员
// 上分 / 出款，本地却停在 skipped / expired / deleted，永远不会再进接单区——钱就漏记了。所以盘方一完成，
// 只要本地还没入过账（bank_balance_log 没有它），就放回待处理并留系统审计。
// 只认盘方还没结果（PENDING / PROCESSING）的行：开关关着时进队的单本来就是已完成，不处理它是员工的决定，不翻出来。
// rejected：直连关着时的驳回只记本地（盘方仍待审），之后要是在盘方后台被审成完成，同样得放回来。
function reopenPlatformCompletedPending(db, companyId, txId) {
  const row = db
    .prepare(
      `SELECT * FROM bank_tx_pending
       WHERE company_id = ? AND tx_id = ? AND platform_status IN ('PENDING', 'PROCESSING')
         AND state IN ('skipped', 'expired', 'deleted', 'rejected')`
    )
    .get(companyId, txId);
  if (!row) return null;
  if (db.prepare("SELECT 1 FROM bank_balance_log WHERE tx_id = ?").get(txId)) return null;
  return runAtomic(db, () => {
    db.prepare(
      `UPDATE bank_tx_pending
       SET state = 'pending', platform_status = 'COMPLETED', decided_at = NULL, decided_by = '',
           bank_account_id = 0, approve_mode = '', c_status = ''
       WHERE id = ?`
    ).run(row.id);
    const saved = db.prepare("SELECT * FROM bank_tx_pending WHERE id = ?").get(row.id);
    appendAuditEvent(db, {
      companyId,
      action: "pending.restored",
      source: "system",
      actor: systemActor("平台待审单同步"),
      summary: `平台单 ${row.tx_id} 已在平台上完成（之前在接单区是 ${row.state}），放回待处理`,
      reason: "平台状态 COMPLETED，本地未入账",
      before: pickFields(row, PENDING_FIELDS),
      after: pickFields(saved, PENDING_FIELDS),
      metadata: { automatic: true, platform_status: "COMPLETED", previous_state: row.state },
      refs: pendingRefs(saved),
      dedupeKey: `system:platform_completed_reopen:${row.id}`,
    });
    return saved;
  });
}

function enqueuePendingTx(db, companyId, mappedTxs) {
  if (!mappedTxs?.length) return 0;
  const ins = db.prepare(
    `INSERT OR IGNORE INTO bank_tx_pending
      (company_id, tx_id, tx_type, amount, username, name, tx_time, state, platform_status, attachment_url)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`
  );
  // 客户的付款单据可能晚于下单才传上来（先下单、再补截图），已在队里的单每轮跟盘方对一次：
  // 补上空的、盘方换了图也跟着换；盘方这一轮没给图则保留旧的。不碰 state，不写审计——这是展示用的附件，不是账。
  const refreshAttachment = db.prepare(
    `UPDATE bank_tx_pending SET attachment_url = ?
     WHERE company_id = ? AND tx_id = ? AND attachment_url <> ?`
  );
  const markCompleted = db.prepare(
    `UPDATE bank_tx_pending SET platform_status = 'COMPLETED'
     WHERE company_id = ? AND tx_id = ? AND platform_status <> 'COMPLETED'`
  );
  // 待审时入队记的是当时的金额；盘方审的时候可能改过。还在待处理、没付过钱的单换成完成时的金额，
  // 和 transactions / 报表用同一个数。付过一部分的不动（改了会让已付 / 还差错乱），由人核对。
  const earlyPending = db.prepare(
    `SELECT amount FROM bank_tx_pending
     WHERE company_id = ? AND tx_id = ? AND state = 'pending' AND platform_status IN ('PENDING', 'PROCESSING')`
  );
  const refreshAmount = db.prepare("UPDATE bank_tx_pending SET amount = ? WHERE company_id = ? AND tx_id = ?");
  // 先读一次这张单在队里的样子，下面每一步只在它说「会变」时才发写语句（2026-12-10）：快线每轮把当天全部完成单送进来，
  // 以前每张都无条件跑 UPDATE / INSERT OR IGNORE（各自一个隐式事务），3300 张一轮约 0.7 秒、随单量线性涨。
  // 结果和以前逐条照跑完全一样：每个判断都是下面那条写语句自己的 WHERE。库里没有这张单时（本地删过）照旧插回来。
  const current = db.prepare(
    "SELECT state, platform_status, attachment_url FROM bank_tx_pending WHERE company_id = ? AND tx_id = ?"
  );
  const REOPENABLE_STATES = new Set(["skipped", "expired", "deleted", "rejected"]);
  const PLATFORM_OPEN_STATUSES = new Set(["PENDING", "PROCESSING"]);
  let n = 0;
  // 接单区推送（lib/pendingEvents.js）：新单、换图、升级成 COMPLETED、放回待处理都要让页面 / OCR 马上看一眼。
  let touched = false;
  for (const t of mappedTxs) {
    if (!t?.id) continue;
    const typ = String(t.type || "").toUpperCase();
    if (typ !== "DEPOSIT" && typ !== "WITHDRAW") continue;
    const platformStatus = String(t.status || "").trim().toUpperCase() || "COMPLETED";
    if (platformStatus !== "COMPLETED" && platformStatus !== "PENDING") continue;
    const cur = current.get(companyId, t.id);
    const curOpen = Boolean(cur) && PLATFORM_OPEN_STATUSES.has(String(cur.platform_status || ""));
    // 已经是 COMPLETED 的：放回 / 改金额 / 标完成三步的 WHERE 都不会命中，整段跳过。
    // 不是 COMPLETED 的（PENDING / PROCESSING / 老数据空串 / REJECTED / CANCELLED）照以前的顺序走。
    if (platformStatus === "COMPLETED" && cur && String(cur.platform_status || "") !== "COMPLETED") {
      // 放回待处理只认「盘方还没结果、本地已关掉」的单（reopenPlatformCompletedPending 自己还会再查一遍）。
      const reopened = curOpen && REOPENABLE_STATES.has(String(cur.state || "")) && reopenPlatformCompletedPending(db, companyId, t.id);
      if (reopened) touched = true;
      else {
        // 只有「平台待审时就进队、还在待处理」的单才可能金额过时；只对它们查已付（大多数单一条 SQL 就过）。
        // 刚放回来的单 platform_status 已经是 COMPLETED，和以前一样不走这一步。
        const early = curOpen ? earlyPending.get(companyId, t.id) : null;
        if (early && cents(early.amount) !== cents(t.amount) && paidCentsForTx(db, companyId, t.id) === 0) {
          refreshAmount.run(money(t.amount), companyId, t.id);
          touched = true;
        }
        if (markCompleted.run(companyId, t.id).changes) touched = true;
      }
    }
    const attachment = String(t.attachment_url || "").trim();
    if (attachment && cur && String(cur.attachment_url ?? "") !== attachment) {
      if (refreshAttachment.run(attachment, companyId, t.id, attachment).changes) touched = true;
    }
    if (cur) continue; // 已在队里：下面的 INSERT OR IGNORE 本来就什么都不做
    const logged = db.prepare("SELECT 1 FROM bank_balance_log WHERE tx_id = ?").get(t.id);
    if (logged) continue;
    const txTime = normalizeSqlDateTime(t.created_at) || nowSql();
    const info = ins.run(
      companyId,
      t.id,
      typ,
      money(t.amount),
      t.username || "",
      cleanLedgerName(t.name),
      txTime,
      platformStatus,
      attachment
    );
    if (info.changes) n += 1;
  }
  if (n || touched) notifyPendingChanged(companyId, n ? "enqueued" : "updated");
  return n;
}

function listPendingTx(db, companyId) {
  const rows = db
    .prepare(
      `SELECT p.*, ${PAID_FOR_PENDING_SQL} AS paid_amount FROM bank_tx_pending p
       WHERE p.company_id = ? AND p.state = 'pending'
       ORDER BY p.tx_time ASC, p.id ASC`
    )
    .all(companyId)
    .map(withPaidAmounts);
  return withPendingSlipRefFlags(db, companyId, rows);
}

// 跳过的单按**跳过的那一天**（实例时区）过期：当天跳过的当天都能在「已跳过」恢复，过了
// 本地午夜才转 expired。以前按平台单日期 tx_time 判定，于是任何往日的单一跳过就满足
// 「早于今天」，几秒内（pendingCounts 每 8 秒轮询）就永久定型——2026-11-06 员工演练里
// 4 家公司都这样丢过单，而 toast 还写着「可在 Skipped tab 恢复」。
// decided_at 是 datetime('now') 写的 UTC，必须用 localMidnightUtc 换算日界；没有 decided_at
// 的历史行退回按 tx_time 判定。两个条件只在这里定义一次，过期、列表、计数共用。
const SKIPPED_EXPIRED_SQL = `state = 'skipped' AND (
  (COALESCE(decided_at, '') <> '' AND decided_at < ?)
  OR (COALESCE(decided_at, '') = '' AND substr(tx_time, 1, 10) < ?)
)`;
const SKIPPED_CURRENT_SQL = `state = 'skipped' AND (
  (COALESCE(decided_at, '') <> '' AND decided_at >= ?)
  OR (COALESCE(decided_at, '') = '' AND substr(tx_time, 1, 10) = ?)
)`;
const skippedDayParams = (dateKey) => [localMidnightUtc(dateKey), dateKey];

function expireSkippedPendingTx(db, companyId, dateKey) {
  const rows = db.prepare(
    `SELECT * FROM bank_tx_pending WHERE company_id = ? AND ${SKIPPED_EXPIRED_SQL}`
  ).all(companyId, ...skippedDayParams(dateKey));
  if (!rows.length) return 0;
  return runAtomic(db, () => {
    const update = db.prepare(
      `UPDATE bank_tx_pending SET state='expired', decided_at=COALESCE(decided_at, datetime('now'))
       WHERE id=? AND company_id=? AND state='skipped'`
    );
    for (const row of rows) {
      const result = update.run(row.id, companyId);
      if (!result.changes) continue;
      const saved = db.prepare("SELECT * FROM bank_tx_pending WHERE id=?").get(row.id);
      appendAuditEvent(db, {
        companyId,
        action: "pending.expired",
        source: "system",
        actor: systemActor("\u8df3\u8fc7\u5355\u8fc7\u671f\u4efb\u52a1"),
        summary: `Skipped 平台单 ${row.tx_id} 已自动过期`,
        before: pickFields(row, PENDING_FIELDS),
        after: pickFields(saved, PENDING_FIELDS),
        metadata: { automatic: true, trigger: "day_rollover" },
        refs: pendingRefs(saved),
        dedupeKey: `system:pending_expired:${row.id}`,
      });
    }
    return rows.length;
  });
}

function listSkippedPendingTx(db, companyId, limit = 100, dateKey = todayKey()) {
  expireSkippedPendingTx(db, companyId, dateKey);
  return db
    .prepare(
      `SELECT * FROM bank_tx_pending
       WHERE company_id = ? AND ${SKIPPED_CURRENT_SQL}
       ORDER BY decided_at DESC, id DESC
       LIMIT ?`
    )
    .all(companyId, ...skippedDayParams(dateKey), Math.min(300, Math.max(1, Number(limit || 100))));
}

// 审批前的全部校验（只读，不写库）。拆出来是为了平台回写（lib/platformPending.js）：
// 先确认本地能审批，再去盘方标完成，最后才写账——顺序反了会出现「盘方给会员加了钱、本地审批却被拒」。
// approvePendingTx 自己也从这里开始，所以两边的校验永远是同一份。
function prepareApproval(db, companyId, txId, body) {
  const pending = db
    .prepare("SELECT * FROM bank_tx_pending WHERE company_id = ? AND tx_id = ? AND state = 'pending'")
    .get(companyId, txId);
  if (!pending) throw Object.assign(new Error("Pending not found"), { status: 404 });

  const mode = String(body.mode || "bank");
  const remark = String(body.remark || "").trim();
  // 付过一部分的单（CONTEXT.md「拆分调钱」）只能继续拆分：别的审批方式都按全额落账，会多付。
  const paidCents = pending.tx_type === "WITHDRAW" ? paidCentsForTx(db, companyId, pending.tx_id) : 0;
  if (paidCents > 0 && mode !== "help_split") {
    throw Object.assign(
      new Error(`这张单已付 ${(paidCents / 100).toFixed(2)}，只能继续拆分或按已付结单`),
      { status: 400 }
    );
  }
  // 第一批默认平台单时间，补付的批次默认提交时间（用户定：补付记在付钱那天）。手填的照样校验。
  const entryTime = pendingLedgerEntryTime(
    paidCents > 0 ? { ...pending, tx_time: nowSql(), platform_tx_time: pending.tx_time } : pending,
    body.entry_time
  );

  let splitRows = null;
  let splitSelfRows = null;
  let splitBatchCents = 0;
  if (mode === "help_split") {
    if (pending.tx_type !== "WITHDRAW") {
      throw Object.assign(new Error("只有 withdraw 平台单可以拆分调钱"), { status: 400 });
    }
    const remainingCents = cents(pending.amount) - paidCents;
    // self_rows 是现在的入参；self_amount + self_bank_account_id 是只有一个自付户口时的旧入参。
    const selfInput = Array.isArray(body.self_rows)
      ? body.self_rows
      : money(body.self_amount) > 0
        ? [{ bank_account_id: body.self_bank_account_id, amount: body.self_amount }]
        : [];
    const helperInput = body.splits == null ? [] : body.splits;
    if (!Array.isArray(helperInput) || helperInput.length > SPLIT_MAX_HELPERS) {
      throw Object.assign(new Error(`协助方最多 ${SPLIT_MAX_HELPERS} 行`), { status: 400 });
    }
    if (selfInput.length > SPLIT_MAX_SELF_ROWS) {
      throw Object.assign(new Error(`自付最多 ${SPLIT_MAX_SELF_ROWS} 行`), { status: 400 });
    }
    // 同一户口可以填多行（分两笔付就两行），所以上限数的是不同户口。
    const bankCache = new Map();
    splitSelfRows = selfInput.map((row) => {
      const bankId = Number(row?.bank_account_id || 0);
      const amount = money(row?.amount);
      if (!bankId) throw Object.assign(new Error("每个自付行都要选银行账户"), { status: 400 });
      if (!amount) throw Object.assign(new Error("每个自付金额必须大于 0"), { status: 400 });
      if (!bankCache.has(bankId)) {
        const bank = db
          .prepare(`SELECT * FROM bank_accounts WHERE id = ? AND company_id = ? AND ${SQL_OPERATING}`)
          .get(bankId, companyId);
        if (!bank) throw Object.assign(new Error("自付银行账户无效、已封禁或已归档"), { status: 400 });
        bankCache.set(bankId, bank);
      }
      return { bank: bankCache.get(bankId), amount };
    });
    if (bankCache.size > SPLIT_MAX_SELF_BANKS) {
      throw Object.assign(new Error(`一次最多 ${SPLIT_MAX_SELF_BANKS} 个不同的自付户口`), { status: 400 });
    }
    // 同一个 C STATUS 可以出现多行（同一家分几笔替我付），各自落一条流水，见 CONTEXT.md「拆分调钱」。
    splitRows = helperInput.map((row) => {
      const cStatus = String(row?.c_status || "").trim();
      const amount = money(row?.amount);
      if (!cStatus) throw Object.assign(new Error("每个协助方都要填写 C STATUS"), { status: 400 });
      if (!amount) throw Object.assign(new Error("每个协助金额必须大于 0"), { status: 400 });
      assertNotSelfCStatus(db, companyId, cStatus);
      return { c_status: cStatus, amount };
    });
    if (!splitSelfRows.length && !splitRows.length) {
      throw Object.assign(new Error("请至少填写 1 个自付户口或协助方"), { status: 400 });
    }
    splitBatchCents = splitSelfRows.reduce((sum, row) => sum + cents(row.amount), 0)
      + splitRows.reduce((sum, row) => sum + cents(row.amount), 0);
    if (splitBatchCents > remainingCents) {
      throw Object.assign(
        new Error(`拆分金额不能超过还差的 ${(remainingCents / 100).toFixed(2)}`),
        { status: 400 }
      );
    }
    // 自付户口余额不够付（含每行手续费）就拦：拆分第一批会回写盘方，必须在那之前（docs/adr/0001）。
    assertSplitSelfRowsPayable(db, companyId, splitSelfRows, pending.tx_id);
  }

  // 调钱 / 本户两种模式的户口与 C STATUS 预检。与下面 runAtomic 里的检查同条件（那边照旧再查一遍）；
  // 放在这里是为了在回写盘方之前就把填错的单挡下来。
  if (mode === "help") {
    if (pending.tx_type !== "WITHDRAW") {
      throw Object.assign(new Error("只有 withdraw 平台单可以调钱"), { status: 400 });
    }
    const cStatus = String(body.c_status || "").trim();
    if (!cStatus) throw Object.assign(new Error("调钱请填写 C STATUS"), { status: 400 });
    assertNotSelfCStatus(db, companyId, cStatus);
    const helpBankId = body.bank_account_id ? Number(body.bank_account_id) : 0;
    if (helpBankId) {
      const bank = db
        .prepare(`SELECT id FROM bank_accounts WHERE id = ? AND company_id = ? AND ${SQL_OPERATING}`)
        .get(helpBankId, companyId);
      if (!bank) throw Object.assign(new Error("银行账户无效、已封禁或已归档"), { status: 400 });
    }
  }
  // 回写盘方期间要占住的户口金额（lib/approvalHolds.js，routes/banks.js 预检一过就占）：提现「本户」和拆分自付行。
  const holdBanks = [];
  // 进账登记配对（CONTEXT.md「进账登记」）：充值单的 REF 对上一条登记过的 unclaim，就把那一行转成 deposit。
  // 户口锁死为登记的那个、金额必须相同；不查「运营中」——钱早就在那个户口里了，换户、封禁都不改变这件事。
  let claim = null;
  if (mode === "help_split") {
    const feeCents = cents(feeFor(db, companyId));
    for (const { bank, cents: c, count } of splitSelfRowsByBank(splitSelfRows).values()) {
      holdBanks.push([bank.id, c + feeCents * count]);
    }
  } else if (mode !== "help" && mode !== "redeposit") {
    const bankId = Number(body.bank_account_id);
    if (!bankId) throw Object.assign(new Error("请选择银行账户"), { status: 400 });
    if (String(pending.tx_type || "").toUpperCase() === "DEPOSIT") {
      const ref = normalizeSlipRef(body.slip_ref === undefined ? pending.slip_ref : body.slip_ref);
      const hit = claimForPending(db, companyId, pending, ref);
      if (hit) {
        assertClaimMatches(hit, pending, ref, bankId);
        claim = hit.ledger;
      } else {
        // 钱包单：没有共同的 REF，认领哪一笔由员工在接单区选（claim_ledger_id）。
        claim = resolveWalletClaim(db, companyId, pending, ref, bankId, body.claim_ledger_id);
      }
    }
    const bank = claim || db
      .prepare(`SELECT * FROM bank_accounts WHERE id = ? AND company_id = ? AND ${SQL_OPERATING}`)
      .get(bankId, companyId);
    if (!bank) throw Object.assign(new Error("银行账户无效、已封禁或已归档"), { status: 400 });
    // 提现从这个户付出去：余额不够付「金额 + 手续费」在回写盘方之前就拦下。
    if (String(pending.tx_type || "").toUpperCase() === "WITHDRAW") {
      assertCanPayFromBank(db, companyId, bank, pending.amount, 1, pending.tx_id);
      holdBanks.push([bank.id, cents(money(pending.amount)) + cents(feeFor(db, companyId))]);
    }
  }

  // 单据 REF（CONTEXT.md「单据 REF」）：充值进银行必须有单据、有 REF、不重复。放在预检里，
  // 盘方回写之前就拦下；approvePendingTx 在写账前同步再跑一遍，两次之间插不进别的审批。
  // 提现的 REF（我方付款回执）选填、不查重；请求没带就用接单区存下的草稿。REDEP 没有真钱出去，不记。
  const isWithdraw = String(pending.tx_type || "").toUpperCase() === "WITHDRAW";
  const slipRef = isWithdraw
    ? (mode === "redeposit" ? "" : optionalSlipRef(body.slip_ref === undefined ? pending.slip_ref : body.slip_ref))
    : requiredSlipRefForApproval(db, pending, mode, body.slip_ref);
  // 同一个 REF 正在另一张单的审批里回写盘方（还没写进流水，上面查不到）：撞上就在回写之前拦下，
  // 否则两张单都会在盘方上分（lib/approvalHolds.js）。
  const holdRef = isWithdraw ? "" : slipRef;
  // 钱包单认领的登记有自己的银行 REF：两张单抢同一笔登记也要在回写之前拦下。
  const claimRef = claim && claim.slip_ref !== holdRef ? claim.slip_ref : "";
  const claimHolder = refHeldBy(companyId, claimRef, pending.tx_id);
  if (claimHolder) {
    throw Object.assign(
      new Error(
        isOrphanHold(companyId, claimHolder)
          ? `这笔进账（REF ${claimRef}）已用在平台单 ${claimHolder} 上，那张单提交到平台后还没入账，请先处理它`
          : `这笔进账（REF ${claimRef}）正在平台单 ${claimHolder} 的审批里提交，不能同时给两张单`
      ),
      { status: 409, code: "SLIP_REF_DUPLICATE", conflict_tx_id: claimHolder }
    );
  }
  const refHolder = refHeldBy(companyId, holdRef, pending.tx_id);
  if (refHolder) {
    throw Object.assign(
      new Error(
        isOrphanHold(companyId, refHolder)
          ? `REF ${holdRef} 已用在平台单 ${refHolder} 上，那张单提交到平台后还没入账，请先处理它。同一张单据不能入账两次`
          : `REF ${holdRef} 正在平台单 ${refHolder} 的审批里提交，同一张单据不能入账两次`
      ),
      { status: 409, code: "SLIP_REF_DUPLICATE", conflict_tx_id: refHolder }
    );
  }

  // 这次审批会不会把单关掉：拆分调钱只有付满那一批才关，别的模式一次关。
  const closes = mode === "help_split" ? paidCents + splitBatchCents >= cents(pending.amount) : true;
  return {
    pending, mode, remark, paidCents, entryTime, splitRows, splitSelfRows, splitBatchCents, closes, slipRef, claim,
    hold: { ref: holdRef, claimRef, banks: holdBanks },
  };
}

// opts.auto：进账自动配对审批（services/autoClaim.js）——审计记成系统做的，别的一模一样。
function approvePendingTx(db, companyId, txId, body, actor, opts = {}) {
  const { pending, mode, remark, paidCents, entryTime, splitRows, splitSelfRows, splitBatchCents, slipRef, claim } =
    prepareApproval(db, companyId, txId, body);
  const approvedBy = actorUsername(actor);

  const finishAudit = (ledgers, modeName, transferGroupId = "") => {
    const saved = db.prepare("SELECT * FROM bank_tx_pending WHERE id=?").get(pending.id);
    appendAuditEvent(db, {
      companyId,
      action: "pending.approved",
      source: opts.auto ? "system" : "user",
      actor: auditActorValue(actor),
      summary: opts.auto
        ? `自动审批平台单 ${pending.tx_id}（单据与进账登记一致）`
        : `审批平台单 ${pending.tx_id}（${modeName}${claim ? "，认领登记的进账" : ""}）`,
      reason: String(body.reason || "").trim(),
      before: pickFields(pending, PENDING_FIELDS),
      after: pickFields(saved, PENDING_FIELDS),
      metadata: {
        approve_mode: modeName,
        transfer_group_id: transferGroupId,
        generated_ledger_ids: ledgers.map((row) => row.id),
        // 随审批发给盘方的付款回单张数（routes/banks.js 写，lib/payoutSlips.js）。图本身不存。
        ...(Number(body.payout_slip_count) > 0 ? { payout_slips: Number(body.payout_slip_count) } : {}),
        // 认领登记的进账：没有新流水，是这一条就地转成 deposit；unclaim_before 留住转换前的样子。
        ...(claim
          ? { claimed_ledger_id: claim.id, unclaim_before: pickFields(claim, LEDGER_FIELDS), automatic: Boolean(opts.auto) }
          : {}),
      },
      refs: pendingRefs(saved, ledgers),
    });
  };
  // 实际入账的 REF 记回待审单（请求带的可能和草稿不同）。没有 REF 的单不碰这一列。
  // 在 finishAudit 之前调，审计的 after 快照才带得上。
  const rememberSlipRef = () => {
    if (slipRef) db.prepare("UPDATE bank_tx_pending SET slip_ref = ? WHERE id = ?").run(slipRef, pending.id);
  };

  return runAtomic(db, () => {
    if (mode === "help_split") {
      // 一批一个组号：删除时整批删，不连累别的批次。
      const splitGroupId = makeTransferGroupId();
      const splitParts = splitSelfRows.length + splitRows.length;
      const ledgers = [];
      // 写账事务里再判一次（预检之后别的审批可能已经用掉这些户的钱）。
      assertSplitSelfRowsPayable(db, companyId, splitSelfRows, pending.tx_id);
      splitSelfRows.forEach((row, index) => {
        const selfLedger = insertLedger(db, {
          bank_account_id: row.bank.id,
          company_id: companyId,
          entry_time: entryTime,
          tx_id: pending.tx_id,
          ...mapAmountFields("out", "withdraw", row.amount),
          bank_acc: bankAccLabel(row.bank),
          username: pending.username,
          name: pending.name,
          other_info: `${pending.tx_type} ${money(pending.amount).toFixed(2)} split self ${index + 1}/${splitParts}`,
          remark,
          auto_generated: 1,
          transfer_group_id: splitGroupId,
          slip_ref: slipRef,
        });
        ledgers.push(selfLedger);
        // 每个自付行是一笔真实转账，各扣一次手续费（同组，删一批时一起删）。协助方行不扣。
        const feeRow = insertTransferFee(db, companyId, selfLedger);
        if (feeRow) ledgers.push(feeRow);
      });
      splitRows.forEach((row, index) => {
        upsertCStatusOptions(db, companyId, row.c_status, null);
        ledgers.push(insertLedger(db, {
          bank_account_id: 0,
          company_id: companyId,
          entry_time: entryTime,
          tx_id: pending.tx_id,
          // 协助方替我付客户 = withdraw + help_amount（C STATUS 记 IN，REPORT 的 WITHDRAW 含它），
          // 与单笔「调钱」同一个落法，口径见 bank-c-status.test.js。以前落在 amount_in，
          // 方向虽对，但「入账 IN」虚增、REPORT 把它算进 CASH IN、WITHDRAW 少算。
          ...helpWithdrawFields(row.amount),
          username: pending.username,
          name: pending.name,
          c_status: row.c_status,
          other_info: `${pending.tx_type} ${money(pending.amount).toFixed(2)} split ${index + 1 + splitSelfRows.length}/${splitParts}`,
          remark,
          auto_generated: 1,
          transfer_group_id: splitGroupId,
          slip_ref: slipRef,
        }));
      });
      rememberSlipRef();
      const summary = splitSummaryForTx(db, companyId, pending.tx_id);
      // 防重锁：第一批写下就够了（INSERT OR IGNORE），之后的批次不动它。
      markBalanceLog(db, summary.bankAccountId, pending.tx_id, pending.amount);
      const paidAfter = paidCents + splitBatchCents;
      const closed = paidAfter >= cents(pending.amount);
      if (closed) {
        db.prepare(
          `UPDATE bank_tx_pending SET state='approved', bank_account_id=?, approve_mode='help_split',
            c_status=?, approved_entry_time=?, approved_at=datetime('now'), approved_by=?,
            decided_at=datetime('now'), decided_by=? WHERE id=?`
        ).run(summary.bankAccountId, summary.cStatus, entryTime, approvedBy, approvedBy, pending.id);
      }
      // 付了一部分也记 pending.approved：交易记录页 OPERATOR 列按「最早引用这条流水的事件」找人。
      finishAudit(ledgers, closed ? "help_split" : "help_split partial", splitGroupId);
      return {
        ledgers,
        pending,
        transfer_group_id: splitGroupId,
        closed,
        paid_amount: paidAfter / 100,
        remaining_amount: Math.max(0, cents(pending.amount) - paidAfter) / 100,
      };
    }

    if (mode === "redeposit") {
      const ledger = insertLedger(db, {
        bank_account_id: 0,
        company_id: companyId,
        entry_time: entryTime,
        tx_id: pending.tx_id,
        status: "redeposit",
        amount_in: 0,
        amount_out: 0,
        help_amount: 0,
        trf_amount: 0,
        username: pending.username,
        name: pending.name,
        other_info: `${pending.tx_type} ${money(pending.amount).toFixed(2)}`,
        remark: remark || "No cash movement",
        auto_generated: 1,
      });
      markBalanceLog(db, 0, pending.tx_id, 0);
      db.prepare(
        `UPDATE bank_tx_pending SET state='approved', bank_account_id=0, approve_mode='redeposit',
          approved_entry_time=?, approved_at=datetime('now'), approved_by=?,
          decided_at=datetime('now'), decided_by=? WHERE id=?`
      ).run(entryTime, approvedBy, approvedBy, pending.id);
      finishAudit([ledger], "redeposit");
      return { ledger, pending };
    }

    if (mode === "help") {
      if (pending.tx_type !== "WITHDRAW") {
        throw Object.assign(new Error("只有 withdraw 平台单可以调钱"), { status: 400 });
      }
      // 别家替我付这笔客户提现：我方记 withdraw + help_amount（C STATUS 记 IN = 我欠对方），
      // 协助方自己记 CASH OUT（OUT）。两边一 IN 一 OUT，相加为 0——和 4 家 Excel 的 C STATUS
      // 表一致。以前落成 cash in + trf_amount，C STATUS 记 OUT、和协助方同号，差额是 -2X、
      // 永远对不平（2026-11-06 员工演练）。
      const cStatus = String(body.c_status || "").trim();
      if (!cStatus) {
        throw Object.assign(new Error("调钱请填写 C STATUS"), { status: 400 });
      }
      assertNotSelfCStatus(db, companyId, cStatus);
      if (cStatus) upsertCStatusOptions(db, companyId, cStatus, null);
      const bankId = body.bank_account_id ? Number(body.bank_account_id) : 0;
      let bank = null;
      if (bankId) {
        bank = db
          .prepare(`SELECT * FROM bank_accounts WHERE id = ? AND company_id = ? AND ${SQL_OPERATING}`)
          .get(bankId, companyId);
        if (!bank) throw Object.assign(new Error("银行账户无效、已封禁或已归档"), { status: 400 });
      }
      const amounts = helpWithdrawFields(pending.amount);
      const ledger = insertLedger(db, {
        bank_account_id: bankId,
        company_id: companyId,
        entry_time: entryTime,
        tx_id: pending.tx_id,
        ...amounts,
        bank_acc: bank ? bankAccLabel(bank) : "",
        username: pending.username,
        name: pending.name,
        c_status: cStatus,
        remark,
        auto_generated: 1,
        transfer_group_id: "",
        slip_ref: slipRef,
      });
      markBalanceLog(db, bankId || 0, pending.tx_id, pending.amount);
      rememberSlipRef();
      db.prepare(
        `UPDATE bank_tx_pending SET state='approved', bank_account_id=?, approve_mode='help',
          c_status=?, approved_entry_time=?, approved_at=datetime('now'), approved_by=?,
          decided_at=datetime('now'), decided_by=? WHERE id=?`
      ).run(bankId, cStatus, entryTime, approvedBy, approvedBy, pending.id);
      finishAudit([ledger], "help");
      return { ledger, pending };
    }

    const bankId = Number(body.bank_account_id);
    if (!bankId) throw Object.assign(new Error("请选择银行账户"), { status: 400 });
    const closeAsBank = (ledgers) => {
      markBalanceLog(db, bankId, pending.tx_id, pending.amount);
      db.prepare(
        `UPDATE bank_tx_pending SET state='approved', bank_account_id=?, approve_mode='bank',
          approved_entry_time=?, approved_at=datetime('now'), approved_by=?,
          decided_at=datetime('now'), decided_by=? WHERE id=?`
      ).run(bankId, entryTime, approvedBy, approvedBy, pending.id);
      rememberSlipRef();
      finishAudit(ledgers, "bank");
      return { ledger: ledgers[0], pending };
    };
    // 认领登记过的进账：同一行转成 deposit，不新增流水（上面的预检刚同步查过，插不进别的请求）。
    if (claim) {
      const claimed = convertUnclaimToDeposit(db, claim, { pending, entryTime, remark, slipRef });
      return { ...closeAsBank([claimed]), claimed_ledger_id: claimed.id };
    }
    const bank = db
      .prepare(`SELECT * FROM bank_accounts WHERE id = ? AND company_id = ? AND ${SQL_OPERATING}`)
      .get(bankId, companyId);
    if (!bank) throw Object.assign(new Error("银行账户无效、已封禁或已归档"), { status: 400 });

    const isDep = pending.tx_type === "DEPOSIT";
    // 写账事务里再判一次：预检之后别的审批可能已经用掉这户的钱。
    if (!isDep) assertCanPayFromBank(db, companyId, bank, pending.amount, 1, pending.tx_id);
    const ledger = insertLedger(db, {
      bank_account_id: bankId,
      company_id: companyId,
      entry_time: entryTime,
      tx_id: pending.tx_id,
      status: isDep ? "deposit" : "withdraw",
      amount_in: isDep ? money(pending.amount) : 0,
      amount_out: isDep ? 0 : money(pending.amount),
      bank_acc: bankAccLabel(bank),
      username: pending.username,
      name: pending.name,
      remark,
      auto_generated: 1,
      slip_ref: slipRef,
    });
    // 提现从我方户口付出去 = 一笔银行转账，记手续费（充值是进账，不扣）。
    // 本户行刻意不加组号：带组号的 auto 行会被 splitPendingForRow 当成拆分批次。
    // 手续费靠 fee_of_id 跟它走（ledgerRowsToDelete 一起删）。
    const feeRow = isDep ? null : insertTransferFee(db, companyId, ledger);
    return closeAsBank(feeRow ? [ledger, feeRow] : [ledger]);
  });
}

function skipPendingTx(db, companyId, txId, actor, reason) {
  const pending = db
    .prepare("SELECT * FROM bank_tx_pending WHERE company_id = ? AND tx_id = ? AND state = 'pending'")
    .get(companyId, txId);
  if (!pending) throw Object.assign(new Error("Pending not found"), { status: 404 });
  // 账上已有这张单的钱，跳过会让「已跳过的单」带着流水，对账永远对不平（CONTEXT.md「拆分调钱」）。
  const paid = pending.tx_type === "WITHDRAW" ? paidCentsForTx(db, companyId, txId) : 0;
  if (paid > 0) {
    throw Object.assign(
      new Error(`这张单已付 ${(paid / 100).toFixed(2)}，不能跳过；请按已付结单，或先删掉已付的流水`),
      { status: 400 }
    );
  }
  return runAtomic(db, () => {
    db.prepare(
      `UPDATE bank_tx_pending SET state='skipped', decided_at=datetime('now'), decided_by=? WHERE id=?`
    ).run(actorUsername(actor), pending.id);
    const saved = db.prepare("SELECT * FROM bank_tx_pending WHERE id=?").get(pending.id);
    appendAuditEvent(db, {
      companyId,
      action: "pending.skipped",
      source: "user",
      actor: auditActorValue(actor),
      summary: `跳过平台单 ${pending.tx_id}`,
      reason,
      before: pickFields(pending, PENDING_FIELDS),
      after: pickFields(saved, PENDING_FIELDS),
      refs: pendingRefs(saved),
    });
    return saved;
  });
}

// 驳回（PAPUA 接单区只有「审批 / 驳回」，2026-11-23 用户要求，取代跳过 / 已跳过）。
// prepareReject 只读预检：网络请求（盘方驳回）在它和 rejectPendingTx 之间、事务之外发。
function prepareReject(db, companyId, txId) {
  const pending = db
    .prepare("SELECT * FROM bank_tx_pending WHERE company_id = ? AND tx_id = ? AND state = 'pending'")
    .get(companyId, txId);
  if (!pending) throw Object.assign(new Error("找不到这张待处理的单（可能已被别人处理）"), { status: 404 });
  // 付过一部分的提现：钱已经出去了，驳回会让盘方退款、本地却留着流水。只能按已付结单。
  const paid = pending.tx_type === "WITHDRAW" ? paidCentsForTx(db, companyId, txId) : 0;
  if (paid > 0) {
    throw Object.assign(new Error(`这张单已付 ${(paid / 100).toFixed(2)}，不能驳回；请按已付结单`), { status: 400 });
  }
  return { pending };
}

/**
 * 本地记驳回：state = 'rejected'（接单区与所有计数都不再看见它，也不会过期 / 恢复）。
 * opts.platformStatus：盘方确认后的状态（REJECTED / CANCELLED），不传则保留原值（直连关着、或盘方本就已完成）。
 * opts.allowSkipped：盘方已确认驳回时，后台补查可能抢先把这张单自动跳过了，照样改成 rejected。
 */
function rejectPendingTx(db, companyId, txId, actor, reason, opts = {}) {
  const states = opts.allowSkipped ? "('pending', 'skipped')" : "('pending')";
  return runAtomic(db, () => {
    const pending = db
      .prepare(`SELECT * FROM bank_tx_pending WHERE company_id = ? AND tx_id = ? AND state IN ${states}`)
      .get(companyId, txId);
    if (!pending) throw Object.assign(new Error("找不到这张待处理的单（可能已被别人处理）"), { status: 404 });
    const platformStatus = opts.platformStatus || pending.platform_status;
    db.prepare(
      `UPDATE bank_tx_pending SET state = 'rejected', platform_status = ?, decided_at = datetime('now'), decided_by = ? WHERE id = ?`
    ).run(platformStatus, actorUsername(actor), pending.id);
    const saved = db.prepare("SELECT * FROM bank_tx_pending WHERE id = ?").get(pending.id);
    appendAuditEvent(db, {
      companyId,
      action: "pending.rejected",
      source: "user",
      actor: auditActorValue(actor),
      summary: opts.platformStatus ? `驳回平台单 ${pending.tx_id}（平台已同步驳回）` : `驳回平台单 ${pending.tx_id}（只记本地）`,
      reason,
      before: pickFields(pending, PENDING_FIELDS),
      after: pickFields(saved, PENDING_FIELDS),
      metadata: { platform_status: platformStatus, platform_synced: Boolean(opts.platformStatus) },
      refs: pendingRefs(saved),
    });
    return saved;
  });
}

function restoreSkippedPendingTx(db, companyId, txId, actor, reason) {
  const skipped = db
    .prepare("SELECT * FROM bank_tx_pending WHERE company_id = ? AND tx_id = ? AND state = 'skipped'")
    .get(companyId, txId);
  if (!skipped) throw Object.assign(new Error("Skipped pending not found"), { status: 404 });
  return runAtomic(db, () => {
    db.prepare(
      `UPDATE bank_tx_pending
       SET state='pending', decided_at=NULL, decided_by='', bank_account_id=0, approve_mode='', c_status=''
       WHERE id=?`
    ).run(skipped.id);
    const saved = db.prepare("SELECT * FROM bank_tx_pending WHERE id = ?").get(skipped.id);
    appendAuditEvent(db, {
      companyId,
      action: "pending.restored",
      source: "user",
      actor: auditActorValue(actor),
      summary: `恢复平台单 ${skipped.tx_id} 到待处理`,
      reason,
      before: pickFields(skipped, PENDING_FIELDS),
      after: pickFields(saved, PENDING_FIELDS),
      refs: pendingRefs(saved),
    });
    return saved;
  });
}

function deleteSkippedPendingTx(db, companyId, txId, actor, reason) {
  const skipped = db
    .prepare("SELECT * FROM bank_tx_pending WHERE company_id = ? AND tx_id = ? AND state = 'skipped'")
    .get(companyId, txId);
  if (!skipped) throw Object.assign(new Error("Skipped pending not found"), { status: 404 });
  return runAtomic(db, () => {
    db.prepare(
      `UPDATE bank_tx_pending
       SET state='deleted', decided_at=datetime('now'), decided_by=?
       WHERE id=? AND company_id=? AND state='skipped'`
    ).run(actorUsername(actor), skipped.id, companyId);
    const saved = db.prepare("SELECT * FROM bank_tx_pending WHERE id=?").get(skipped.id);
    appendAuditEvent(db, {
      companyId,
      action: "pending.deleted",
      source: "user",
      actor: auditActorValue(actor),
      summary: `删除已跳过平台单 ${skipped.tx_id}`,
      reason,
      before: pickFields(skipped, PENDING_FIELDS),
      after: pickFields(saved, PENDING_FIELDS),
      refs: pendingRefs(saved),
    });
    return saved;
  });
}

function platformTxTypeForLedger(db, row) {
  if (!row?.auto_generated || !String(row.tx_id || "").trim()) return "";
  const status = String(row.status || "").trim().toLowerCase();
  if (!PLATFORM_LEDGER_STATUSES.has(status)) return "";

  const pending = db
    .prepare("SELECT tx_type FROM bank_tx_pending WHERE company_id = ? AND tx_id = ?")
    .get(row.company_id, row.tx_id);
  const pendingType = String(pending?.tx_type || "").toUpperCase();
  if (pendingType === "DEPOSIT" || pendingType === "WITHDRAW") return pendingType;

  const transaction = db
    .prepare("SELECT type FROM transactions WHERE company_id = ? AND id = ?")
    .get(row.company_id, row.tx_id);
  const transactionType = String(transaction?.type || "").toUpperCase();
  return transactionType === "DEPOSIT" || transactionType === "WITHDRAW" ? transactionType : "";
}

// 同一平台单（tx_id）在账上还剩哪一行。排除：刚插回的那一行本身、同一拆分组的兄弟行
// （help_split 一笔单本来就是多行同 tx_id）。
function otherLedgerForTx(db, companyId, txId, opts = {}) {
  const tx = String(txId || "").trim();
  if (!tx) return null;
  const groupId = String(opts.excludeGroupId || "").trim();
  return db
    .prepare(
      `SELECT * FROM bank_ledger
       WHERE company_id = ? AND tx_id = ? AND id <> ?
         AND (? = '' OR COALESCE(transfer_group_id, '') <> ?)
       ORDER BY id ASC LIMIT 1`
    )
    .get(companyId, tx, Number(opts.excludeLedgerId || 0), groupId, groupId) || null;
}

// 「最近删除 → 恢复」前的闸门：这笔平台单删掉之后已经被重新审批入账，再把旧行塞回去
// 就是同一 tx_id 记两次（演练里 4 家公司都复现了）。返回挡路的那一行，没有冲突返回 null。
function restoreConflictForDeleted(db, deleted) {
  if (!deleted) return null;
  // 拆分调钱的批次（CONTEXT.md「拆分调钱」）：同一张单本来就可以有好几批在账上，
  // 「还有别的流水」不等于重复。恢复后已付超过平台单金额才是重复入账。
  const splitPending = splitPendingForRow(db, deleted);
  if (splitPending) {
    const paid = paidCentsForTx(db, deleted.company_id, deleted.tx_id);
    if (paid + rowPaidCents(deleted) <= cents(splitPending.amount)) return null;
    return otherLedgerForTx(db, deleted.company_id, deleted.tx_id) || { id: 0 };
  }
  return otherLedgerForTx(db, deleted.company_id, deleted.tx_id, {
    excludeGroupId: deleted.transfer_group_id,
  });
}

// 两户互转（CONTEXT.md）的一对：人工录入（auto_generated = 0）、同组、status 是 bank trf / bank transfer。
// 审批生成的组（auto_generated = 1）照旧整组删。带组号的单条老 bank trf（11-12 前的跨公司调钱）
// 组里只有它自己，所以还是只删它。
const INTERNAL_PAIR_SQL = "auto_generated = 0 AND LOWER(TRIM(status)) IN ('bank trf', 'bank transfer')";
function isInternalPairRow(row) {
  const st = String(row?.status || "").trim().toLowerCase();
  return Boolean(row?.transfer_group_id) && !Number(row.auto_generated)
    && (st === "bank trf" || st === "bank transfer");
}

// 删除一条流水时要一起删的行（含它自己）。手续费跟着它那笔转账走（CONTEXT.md「提现 / 转账手续费」）：
// 删转账带上它的手续费；从手续费那行点删除，等于删它那笔转账。
function ledgerRowsToDelete(db, companyId, row) {
  const feeOfId = Number(row?.fee_of_id || 0);
  if (feeOfId) {
    const parent = db.prepare("SELECT * FROM bank_ledger WHERE id = ? AND company_id = ?").get(feeOfId, companyId);
    if (parent) return ledgerRowsToDelete(db, companyId, parent);
  }
  const rows = transferRowsToDelete(db, companyId, row);
  const seen = new Set(rows.map((r) => r.id));
  for (const fee of feeRowsFor(db, companyId, rows.map((r) => r.id))) {
    if (!seen.has(fee.id)) {
      seen.add(fee.id);
      rows.push(fee);
    }
  }
  return rows;
}

// 这些流水的手续费行。老库没有 fee_of_id 列就是没有手续费。
function feeRowsFor(db, companyId, ids) {
  const list = ids.map(Number).filter(Boolean);
  if (!list.length) return [];
  try {
    return db
      .prepare(
        `SELECT * FROM bank_ledger
         WHERE company_id = ? AND fee_of_id IN (${list.map(() => "?").join(", ")})
         ORDER BY id ASC`
      )
      .all(companyId, ...list);
  } catch (_) {
    return [];
  }
}

function transferRowsToDelete(db, companyId, row) {
  if (Number(row.auto_generated) && row.transfer_group_id) {
    return db
      .prepare(
        `SELECT * FROM bank_ledger
         WHERE company_id = ? AND transfer_group_id = ? AND auto_generated = 1
         ORDER BY id ASC`
      )
      .all(companyId, row.transfer_group_id);
  }
  if (isInternalPairRow(row)) {
    return db
      .prepare(
        `SELECT * FROM bank_ledger
         WHERE company_id = ? AND transfer_group_id = ? AND ${INTERNAL_PAIR_SQL}
         ORDER BY id ASC`
      )
      .all(companyId, row.transfer_group_id);
  }
  return [row];
}

// 从最近删除恢复一条时要一起恢复的已删行（含它自己）。两户互转成对恢复；
// 审批组仍是一行一行恢复（那条路有平台单打回 / 冲突闸门，另有规则）。
// 手续费跟着它那笔转账回来（已删行的 fee_of_id 指向转账的原 id），排在最后——转账可能换了新 id，
// 调用方插回手续费时要按 original_id → 新 id 改指向。手续费本身不能单独恢复，见 bankFeeRestoreBlock。
function deletedRowsToRestore(db, companyId, deleted) {
  const rows = isInternalPairRow(deleted)
    ? db
      .prepare(
        `SELECT * FROM bank_ledger_deleted
         WHERE company_id = ? AND transfer_group_id = ? AND ${INTERNAL_PAIR_SQL}
         ORDER BY id ASC`
      )
      .all(companyId, deleted.transfer_group_id)
    : [deleted];
  if (Number(deleted.fee_of_id || 0)) return rows;
  const originals = rows.map((r) => Number(r.original_id || 0)).filter(Boolean);
  if (!originals.length) return rows;
  let fees = [];
  try {
    fees = db
      .prepare(
        `SELECT * FROM bank_ledger_deleted
         WHERE company_id = ? AND fee_of_id IN (${originals.map(() => "?").join(", ")})
         ORDER BY id ASC`
      )
      .all(companyId, ...originals);
  } catch (_) {
    fees = []; // 老库没有 fee_of_id 列
  }
  const seen = new Set(rows.map((r) => r.id));
  return [...rows, ...fees.filter((f) => !seen.has(f.id))];
}

// 直接点恢复一条手续费：它那笔转账已经回到账上（老数据：转账先恢复、手续费落在回收站）才放行，
// 否则拒绝——手续费只能跟着转账恢复。返回拒绝原因，放行返回空串。
function bankFeeRestoreBlock(db, companyId, deleted) {
  const parentId = Number(deleted?.fee_of_id || 0);
  if (!parentId) return "";
  const live = db.prepare("SELECT 1 FROM bank_ledger WHERE id = ? AND company_id = ?").get(parentId, companyId);
  return live ? "" : "手续费跟着它那笔转账恢复：请在最近删除里恢复那笔转账";
}

// opts.excludeLedgerId / excludeGroupId 只给恢复路径用：那时被恢复的行已经插回去了，
// 它自己和同组兄弟不算「还在账上的别的行」。
function reopenPendingForLedger(db, row, opts = {}) {
  const txType = platformTxTypeForLedger(db, row);
  if (!txType) return false;

  // 删掉的是拆分调钱的一批，而账上还有别的批次：按剩下的钱判断。没付满的已关单重新打开
  // （还差 = 平台单金额 − 账上剩下的），防重锁留着——账上还有这张单的钱。删光了走下面的老路。
  const splitPending = splitPendingForRow(db, row);
  if (splitPending) {
    const paid = paidCentsForTx(db, row.company_id, row.tx_id);
    if (paid > 0) {
      if (splitPending.state === "approved" && paid < cents(splitPending.amount)) {
        db.prepare(PENDING_REOPEN_SQL).run(row.company_id, row.tx_id);
        return true;
      }
      return false;
    }
  }

  // 删掉的是重复行、同一平台单还有别的流水在账上：这笔单并没有「没入账」，打回待处理
  // 就能被审第三次，删掉 bank_balance_log 还会让同步侧的防重锁失效。
  if (otherLedgerForTx(db, row.company_id, row.tx_id, opts)) return false;

  // The balance log is the sync-side de-duplication key. Remove it before
  // re-approval so the order can be applied to a different bank if needed.
  db.prepare("DELETE FROM bank_balance_log WHERE tx_id = ?").run(row.tx_id);

  const pending = db
    .prepare("SELECT id FROM bank_tx_pending WHERE company_id = ? AND tx_id = ?")
    .get(row.company_id, row.tx_id);
  if (pending) {
    db.prepare(
      `UPDATE bank_tx_pending
       SET state='pending', bank_account_id=0, approve_mode='', c_status='',
           decided_at=NULL, decided_by=''
       WHERE company_id=? AND tx_id=?`
    ).run(row.company_id, row.tx_id);
    return true;
  }

  const transaction = db
    .prepare(
      `SELECT id, type, amount, username, name, created_at
       FROM transactions WHERE company_id = ? AND id = ?`
    )
    .get(row.company_id, row.tx_id);
  if (!transaction || String(transaction.type || "").toUpperCase() !== txType) return false;
  db.prepare(
    `INSERT OR IGNORE INTO bank_tx_pending
      (company_id, tx_id, tx_type, amount, username, name, tx_time, state)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')`
  ).run(
    row.company_id,
    transaction.id,
    txType,
    money(transaction.amount || row.amount_in || row.amount_out),
    transaction.username || row.username || "",
    cleanLedgerName(transaction.name || row.name),
    normalizeSqlDateTime(transaction.created_at) || row.entry_time || nowSql()
  );
  return true;
}

function makeTransferGroupId() {
  return `trf_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

// 两户互转（CONTEXT.md）写账的唯一一份：「从」户 bank trf 出 + 「到」户 bank transfer 入，金额相同、
// C STATUS 空、同一组。调钱弹窗和「转出封禁户余额 → 本公司户口」共用。调用方在事务里调用、自己写审计，
// 审计 refs 用 internalPairRefs，两条都登记（交易记录页 OPERATOR 列靠它找人）。
function insertInternalTransferPair(db, companyId, { from, to, amount, entryTime, name = "", remark = "", slipRef = "" }) {
  const groupId = makeTransferGroupId();
  const common = { company_id: companyId, entry_time: entryTime, name, c_status: "", remark, auto_generated: 0, transfer_group_id: groupId, slip_ref: slipRef };
  const out = insertLedger(db, {
    ...common,
    bank_account_id: from.id,
    ...mapAmountFields("out", "bank trf", amount),
    bank_acc: bankAccLabel(from),
  });
  const inbound = insertLedger(db, {
    ...common,
    bank_account_id: to.id,
    ...mapAmountFields("in", "bank transfer", amount),
    bank_acc: bankAccLabel(to),
  });
  // 互转也是一笔银行转账：手续费记在「从」户（CONTEXT.md「提现 / 转账手续费」）。
  const fee = insertTransferFee(db, companyId, out);
  return { out, inbound, fee, groupId };
}
function internalPairRefs(pair) {
  return [...ledgerRefs(pair.out), ...ledgerRefs(pair.inbound), ...(pair.fee ? ledgerRefs(pair.fee) : [])];
}

function submitTransfer(db, fromCompanyId, body, actor) {
  const toCompanyId = String(body.to_company_id || "").trim();
  const submittedCStatus = String(body.c_status || "").trim();
  const direction = String(body.direction || "out").toLowerCase() === "in" ? "in" : "out";
  const status = assertTransferStatus(direction, String(body.status || (direction === "out" ? "cash out" : "cash in")));
  const amountText = String(body.amount ?? "").replace(/,/g, "").trim();
  const amountNumber = Number(amountText);
  const amount = Number.isFinite(amountNumber) ? Math.abs(amountNumber) : 0;
  const remark = String(body.remark || "").trim();
  const name = String(body.name || "").trim();
  const entryTime = normalizeSqlDateTime(body.entry_time) || nowSql();
  const isTestStatus = status === "test in" || status === "test out";

  if (!amount) throw Object.assign(new Error("金额无效"), { status: 400 });
  // REF 选填、不查重（CONTEXT.md「单据 REF」）；只有 deposit / unclaim 要查——它们和进账登记是同一个库
  // （CONTEXT.md「进账登记」），同一笔钱不能记两次。校验放在存 C STATUS 选项之前。
  const slipRef = optionalSlipRef(body.slip_ref);
  if (status === "unclaim" || status === "deposit") assertRefUnused(db, fromCompanyId, slipRef);
  assertNotSelfCStatus(db, fromCompanyId, submittedCStatus);

  // REDEP 不绑银行、不动余额，与审批 / 手录 / 编辑一致（CONTEXT.md「REDEP」）：前端藏了 BANK 框，
  // 员工先选过的户口这里也一并忽略。
  const bankId = status !== "redeposit" && body.bank_account_id ? Number(body.bank_account_id) : 0;
  let bank = null;
  if (bankId) {
    bank = db
      .prepare(`SELECT * FROM bank_accounts WHERE id = ? AND company_id = ? AND ${SQL_OPERATING}`)
      .get(bankId, fromCompanyId);
    if (!bank) throw Object.assign(new Error("银行账户无效、已封禁或已归档"), { status: 400 });
  }
  if (isTestStatus && !bankId) {
    throw Object.assign(new Error("test in/out 请选择本司银行"), { status: 400 });
  }

  // 两户互转（CONTEXT.md）：bank trf 只表示本公司自己两户之间挪钱，一次写两条。
  // 校验必须在下面存 C STATUS 选项之前——那一步不在事务里，拒绝了也会留下新选项。
  const toBankId = Number(body.to_bank_account_id || 0);
  let toBank = null;
  if (status === "bank trf") {
    if (submittedCStatus || toCompanyId) {
      throw Object.assign(new Error("BANK TRF 是本公司两户互转，不填 C STATUS"), { status: 400 });
    }
    if (!bank) throw Object.assign(new Error("请选择转出的户口（从）"), { status: 400 });
    toBank = toBankId
      ? db
        .prepare(`SELECT * FROM bank_accounts WHERE id = ? AND company_id = ? AND ${SQL_OPERATING}`)
        .get(toBankId, fromCompanyId)
      : null;
    if (!toBank || toBank.id === bank.id) {
      throw Object.assign(new Error("请选择本公司另一个运营中的收款户口（到）"), { status: 400 });
    }
  }

  // Prefer the existing C STATUS association. The form does not need to repeat it.
  let targetCompany = toCompanyId || linkedCompanyForCStatus(db, fromCompanyId, submittedCStatus);
  if (targetCompany && targetCompany === fromCompanyId) {
    throw Object.assign(new Error("不能调给本公司"), { status: 400 });
  }
  const cStatus = submittedCStatus;
  if (cStatus) {
    upsertCStatusOptions(db, fromCompanyId, cStatus, targetCompany || null);
  }

  const groupId = makeTransferGroupId();
  const amounts = mapAmountFields(direction, status, amount);

  return runAtomic(db, () => {
    if (toBank) {
      const pair = insertInternalTransferPair(db, fromCompanyId, { from: bank, to: toBank, amount, entryTime, name, remark, slipRef });
      appendAuditEvent(db, {
        companyId: fromCompanyId,
        action: "transfer.created",
        source: "user",
        actor: auditActorValue(actor),
        summary: `两户互转 #${pair.out.id} → #${pair.inbound.id}`,
        reason: String(body.reason || "").trim(),
        after: pickFields(pair.out, LEDGER_FIELDS),
        metadata: { direction, internal: true, from_bank_account_id: bank.id, to_bank_account_id: toBank.id },
        refs: internalPairRefs(pair),
      });
      return { ledger: pair.out, inbound: pair.inbound, fee: pair.fee, transfer_group_id: pair.groupId, counterparty_required: false };
    }

    const ledger = insertLedger(db, {
      bank_account_id: bankId,
      company_id: fromCompanyId,
      entry_time: entryTime,
      ...amounts,
      bank_acc: bank ? bankAccLabel(bank) : "",
      name,
      c_status: cStatus,
      remark,
      auto_generated: 0,
      transfer_group_id: groupId,
      slip_ref: slipRef,
    });
    // 调钱弹窗的其他出账不一定是银行转账（柜台取现之类），由员工勾「这笔是银行转账」决定，
    // 默认算（bank_fee 缺省 = true）。没绑户口、进账、REDEP 一律不扣。
    const fee = direction === "out" && bankId && status !== "redeposit" && body.bank_fee !== false
      ? insertTransferFee(db, fromCompanyId, ledger)
      : null;

    appendAuditEvent(db, {
      companyId: fromCompanyId,
      action: "transfer.created",
      source: "user",
      actor: auditActorValue(actor),
      summary: `创建调钱流水 #${ledger.id}`,
      reason: String(body.reason || "").trim(),
      after: pickFields(ledger, LEDGER_FIELDS),
      metadata: {
        direction,
        target_company_id: targetCompany || "",
        counterparty_required: Boolean(targetCompany),
        bank_fee_ledger_id: fee ? fee.id : 0,
      },
      refs: fee ? [...ledgerRefs(ledger), ...ledgerRefs(fee)] : ledgerRefs(ledger),
    });
    if (status === "unclaim" && slipRef) notifyPendingChanged(fromCompanyId, "bank_in");

    return {
      ledger,
      fee,
      transfer_group_id: groupId,
      counterparty_required: Boolean(targetCompany),
    };
  });
}

// 封禁户「转出余额」。所有记账入口都只认运营中的户口，以前员工只能「解封 → 记两笔 → 再封禁」，
// 解封期间户口又出现在审批下拉里（2026-11-06 员工演练）。记法与用户确认（Excel）：
//   转到本公司另一个户口：封禁户 BANK TRF 出 + 收款户 BANK TRANSFER 入，金额相同，C STATUS 留空
//   转给别家公司：      封禁户 CASH OUT 出，C STATUS 填对方（对方自己记入账）
// 转到本公司户口就是调钱弹窗的「两户互转」，落列完全一样（mapAmountFields）。转给别家
// 2026-11-12 前记 BANK TRF，之后 bank trf 只表示本公司两户互转（CONTEXT.md）。
// 户口不解封；钱能拿回、户口还要用的照旧走「解封」。
function drainBannedAccount(db, companyId, bankId, body, actor) {
  const from = db
    .prepare("SELECT * FROM bank_accounts WHERE id = ? AND company_id = ?")
    .get(Number(bankId || 0), companyId);
  if (!from || !isBanned(from)) {
    throw Object.assign(new Error("只有封禁中的户口可以转出余额"), { status: 400 });
  }
  const amountNumber = Number(String(body?.amount ?? "").replace(/,/g, "").trim());
  const amount = Number.isFinite(amountNumber) ? Math.round(amountNumber * 100) / 100 : 0;
  if (!(amount > 0)) throw Object.assign(new Error("金额无效"), { status: 400 });
  const balance = balanceFromLedger(db, from.id);
  // 转出也是一笔银行转账，要扣手续费：金额 + 手续费 ≤ 余额。全部转走 = 填「余额 − 手续费」，户口刚好归零。
  const feeCents = cents(feeFor(db, companyId));
  if (Math.round(amount * 100) + feeCents > Math.round(balance * 100)) {
    const max = Math.max(0, Math.round(balance * 100) - feeCents) / 100;
    throw Object.assign(
      new Error(feeCents
        ? `转出金额 + 手续费 ${(feeCents / 100).toFixed(2)} 不能超过户口余额 ${balance.toFixed(2)}（最多转 ${max.toFixed(2)}）`
        : `转出金额不能超过户口余额 ${balance.toFixed(2)}`),
      { status: 400 }
    );
  }

  const toBankId = Number(body?.to_bank_account_id || 0);
  const cStatus = String(body?.c_status || "").trim();
  if (Boolean(toBankId) === Boolean(cStatus)) {
    throw Object.assign(new Error("请选择本公司收款户口，或填写对方公司的 C STATUS（二选一）"), { status: 400 });
  }
  let to = null;
  let targetCompany = "";
  if (toBankId) {
    to = db
      .prepare(`SELECT * FROM bank_accounts WHERE id = ? AND company_id = ? AND ${SQL_OPERATING}`)
      .get(toBankId, companyId);
    if (!to || to.id === from.id) {
      throw Object.assign(new Error("收款户口无效、已封禁或已归档"), { status: 400 });
    }
  } else {
    try {
      assertNotSelfCStatus(db, companyId, cStatus);
    } catch (e) {
      throw Object.assign(new Error("不能转给本公司，请改选本公司收款户口"), { status: 400 });
    }
    targetCompany = linkedCompanyForCStatus(db, companyId, cStatus);
  }

  const entryTime = nowSql();
  const remark = String(body?.remark || "").trim();
  return runAtomic(db, () => {
    if (cStatus) upsertCStatusOptions(db, companyId, cStatus, targetCompany || null);
    // 转回本公司就是两户互转；转给别家记 cash out——bank trf 永远不带 C STATUS。
    const pair = to ? insertInternalTransferPair(db, companyId, { from, to, amount, entryTime, remark }) : null;
    const out = pair
      ? pair.out
      : insertLedger(db, {
        bank_account_id: from.id,
        company_id: companyId,
        entry_time: entryTime,
        ...mapAmountFields("out", "cash out", amount),
        bank_acc: bankAccLabel(from),
        c_status: cStatus,
        remark,
        transfer_group_id: makeTransferGroupId(),
      });
    // 转回本公司的手续费在 insertInternalTransferPair 里记了；转给别家这里记。
    const fee = pair ? pair.fee : insertTransferFee(db, companyId, out);
    const inbound = pair ? pair.inbound : null;
    const groupId = out.transfer_group_id;
    appendAuditEvent(db, {
      companyId,
      action: "transfer.created",
      source: "user",
      actor: auditActorValue(actor),
      summary: `封禁户转出余额 #${out.id}${inbound ? ` → #${inbound.id}` : ""}`,
      reason: remark,
      after: pickFields(out, LEDGER_FIELDS),
      metadata: {
        banned_drain: true,
        from_bank_account_id: from.id,
        to_bank_account_id: to ? to.id : 0,
        target_company_id: targetCompany || "",
        counterparty_required: Boolean(targetCompany),
      },
      refs: pair ? internalPairRefs(pair) : [...ledgerRefs(out), ...(fee ? ledgerRefs(fee) : [])],
    });
    return { ledger: out, inbound, fee, transfer_group_id: groupId, counterparty_required: Boolean(targetCompany) };
  });
}

// 余额校正（CONTEXT.md「余额校正（ADJUSTMENT）」，2026-11-13）。admin 填银行 App 上的实际余额，
// 按页面显示的余额（displayBalanceForAccount，与报警同口径）算差额，写一条 adjustment 流水：
// 动余额、不进任何报表。只限运营中的户——封禁户的余额会经 blockedExpense 进 EXPENSES。
// 权限在路由上（requireAdmin），这里不认角色。

function adjustBankBalance(db, companyId, bankId, body, actor) {
  const bank = db
    .prepare(`SELECT * FROM bank_accounts WHERE id = ? AND company_id = ? AND ${SQL_OPERATING}`)
    .get(Number(bankId || 0), companyId);
  if (!bank) throw Object.assign(new Error("只有本公司运营中的户口可以校正余额"), { status: 400 });
  const raw = String(body?.actual_balance ?? "").replace(/,/g, "").trim();
  const actual = raw === "" ? NaN : Number(raw);
  if (!Number.isFinite(actual)) throw Object.assign(new Error("实际余额无效"), { status: 400 });
  const remark = requireReason({ reason: body?.remark });
  const before = displayBalanceForAccount(db, bank, todayKey());
  const diffCents = Math.round(actual * 100) - Math.round(before * 100);
  if (diffCents === 0) throw Object.assign(new Error("实际余额与当前余额相同，无需校正"), { status: 400 });
  const diff = diffCents / 100;

  return runAtomic(db, () => {
    const ledger = insertLedger(db, {
      bank_account_id: bank.id,
      company_id: companyId,
      entry_time: nowSql(),
      status: ADJUSTMENT_STATUS,
      amount_in: diff > 0 ? diff : 0,
      amount_out: diff < 0 ? -diff : 0,
      bank_acc: bankAccLabel(bank),
      remark,
    });
    const after = displayBalanceForAccount(db, bank, todayKey());
    appendAuditEvent(db, {
      companyId,
      action: "balance.adjusted",
      source: "user",
      actor: auditActorValue(actor),
      summary: `余额校正 #${ledger.id} ${bankAccLabel(bank)} ${diff > 0 ? "+" : ""}${diff.toFixed(2)}`,
      reason: remark,
      after: pickFields(ledger, LEDGER_FIELDS),
      metadata: { bank_account_id: bank.id, balance_before: before, balance_after: after, diff },
      refs: ledgerRefs(ledger),
    });
    return { ledger, diff, balance_before: before, balance_after: after };
  });
}

function pendingCounts(db, companyId, { signature = () => pendingTxSignature(db, companyId) } = {}) {
  const tx = db
    .prepare("SELECT COUNT(*) AS n FROM bank_tx_pending WHERE company_id = ? AND state = 'pending'")
    .get(companyId).n;
  const dateKey = todayKey();
  expireSkippedPendingTx(db, companyId, dateKey);
  const skipped = db
    .prepare(
      `SELECT COUNT(*) AS n FROM bank_tx_pending WHERE company_id = ? AND ${SKIPPED_CURRENT_SQL}`
    )
    .get(companyId, ...skippedDayParams(dateKey)).n;
  return {
    company_id: companyId,
    pending_tx: tx,
    skipped_tx: skipped,
    total: tx,
    pending_sig: signature(),
  };
}

// 接单区「要不要重拉」的指纹（2026-12-02）：以前页面只在待审单数变了才重拉，一进一出、
// OCR 识别完、盘方状态变了、单据换图都要等 30 秒兜底才看得到。指纹覆盖接单区每行显示会变的字段，
// 一变就重拉。待审单通常只有几十张，每次轮询现算即可。填了 REF 的充值单还带上账上同 REF 的流水：
// 有人登记 / 改 / 删了那笔进账，别人页面上的「已到账」要马上跟着变。
// 整份未认领名单的指纹也在里面（2026-12-27 右栏改成登记池）：一张待审单都没有时，名单变了也要推。
// 开头的数字必须是待审单数（intakeSnapshot.gapFor 靠它放宽间隔）。
function pendingTxSignature(db, companyId) {
  try {
    return pendingTxSignatureRaw(db, companyId);
  } catch (e) {
    // 指纹算不出来不能连累计数与来单报警；返回 null，页面退回「比单数 + 30 秒兜底」。
    return null;
  }
}
function pendingTxSignatureRaw(db, companyId) {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n, group_concat(part, '|') AS s FROM (
         SELECT id || ':' || COALESCE(platform_status, '') || ':' || COALESCE(ocr_status, '') || ':' ||
                COALESCE(ocr_at, '') || ':' || COALESCE(slip_ref, '') || ':' || COALESCE(slip_ref_source, '') || ':' ||
                COALESCE(attachment_url, '') || ':' || COALESCE(amount, '') || ':' || COALESCE(auto_claim_error, '') || ':' ||
                CASE WHEN tx_type = 'DEPOSIT' AND COALESCE(slip_ref, '') <> '' THEN COALESCE((
                  SELECT group_concat(l.id || '/' || l.status || '/' || l.bank_account_id || '/' || l.amount_in, ',')
                  FROM bank_ledger l WHERE l.company_id = p.company_id AND l.slip_ref = p.slip_ref
                ), '') ELSE '' END AS part
         FROM bank_tx_pending p WHERE company_id = ? AND state = 'pending' ORDER BY id
       )`
    )
    .get(companyId);
  const n = Number(row?.n || 0);
  const pool = unclaimedSignature(db, companyId);
  if (!n && !pool) return "0";
  return n + ":" + require("crypto").createHash("sha1").update(`${row?.s || ""}#${pool}`).digest("hex").slice(0, 16);
}

module.exports = {
  ACCOUNT_KINDS,
  C_STATUS_DEFAULTS,
  IN_STATUSES,
  OUT_STATUSES,
  bankAccLabel,
  mapAmountFields,
  ensureCStatusOptions,
  listCStatusOptions,
  selfCStatusNames,
  assertNotSelfCStatus,
  upsertCStatusOption,
  upsertCStatusOptions,
  logAccountEvent,
  insertLedger,
  enqueuePendingTx,
  pendingLedgerEntryTime,
  listPendingTx,
  listSkippedPendingTx,
  reopenPlatformCompletedPending,
  prepareApproval,
  approvePendingTx,
  prepareCloseShort,
  closePendingShort,
  paidAmountForTx,
  splitPendingForRow,
  settleSplitPendingAfterRestore,
  PAID_FOR_PENDING_SQL,
  skipPendingTx,
  prepareReject,
  rejectPendingTx,
  restoreSkippedPendingTx,
  deleteSkippedPendingTx,
  submitTransfer,
  drainBannedAccount,
  ADJUSTMENT_STATUS,
  adjustBankBalance,
  pendingCounts,
  pendingTxSignature,
  platformTxTypeForLedger,
  reopenPendingForLedger,
  restoreConflictForDeleted,
  ledgerRowsToDelete,
  deletedRowsToRestore,
  BANK_FEE_STATUS,
  feeFor,
  feeRowsFor,
  bankFeeRestoreBlock,
  insertTransferFee,
  nowSql,
  normalizeSqlDateTime,
};
