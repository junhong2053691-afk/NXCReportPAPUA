const express = require("express");
const router = express.Router();
const { getDb } = require("../db/init");
const { computeBankDailyReport, balanceFromLedger, refreshBankBalance, bankBranchOf } = require("../lib/bankReport");
const { evaluateBalanceAlert, clearFired, overLimitAccounts } = require("../lib/bankAlerts");
const { attachLedgerOperators } = require("../lib/ledgerOperators");
const {
  LIFECYCLE,
  SQL_OPERATING,
  isArchived,
  statusOf,
  archiveBlockReason,
} = require("../lib/bankLifecycle");
const { BANK_BRANCH_ERROR, normalizeBankBranch, isValidBankBranch } = require("../lib/bankBranchFormat");
const {
  listCStatusOptions,
  upsertCStatusOption,
  upsertCStatusOptions,
  logAccountEvent,
  enqueuePendingTx,
  listPendingTx,
  listSkippedPendingTx,
  prepareCloseShort,
  closePendingShort,
  prepareReject,
  rejectPendingTx,
  splitPendingForRow,
  settleSplitPendingAfterRestore,
  skipPendingTx,
  restoreSkippedPendingTx,
  deleteSkippedPendingTx,
  submitTransfer,
  drainBannedAccount,
  ADJUSTMENT_STATUS,
  adjustBankBalance,
  assertNotSelfCStatus,
  pendingCounts,
  pendingTxSignature,
  bankAccLabel,
  nowSql,
  normalizeSqlDateTime,
  platformTxTypeForLedger,
  reopenPendingForLedger,
  restoreConflictForDeleted,
  ledgerRowsToDelete,
  feeFor,
  feeRowsFor,
  BANK_FEE_STATUS,
  deletedRowsToRestore,
  bankFeeRestoreBlock,
} = require("../lib/bankApply");
const {
  isValidStatusValue,
  listStatusOptions,
  upsertStatusOption,
  deleteStatusOption,
} = require("../lib/bankStatusOptions");
const { listCompaniesForUser, hasCompanyAccess } = require("../lib/userAccess");
const { setLiveReceiving } = require("../lib/bankLiveReceiving");
const { crossCompanyPending } = require("../lib/crossCompanyPending");
const { appealDeposits } = require("../lib/appealExport");
const { fetchReceipt } = require("../lib/pendingReceipt");
const { createPendingStreamHub } = require("../lib/pendingStream");
const { isSlipOcrRunning } = require("../services/slipOcr");
const {
  savePendingSlipRef,
  resolveLedgerSlipRef,
  restoreSlipRefConflict,
  conflictMessage,
  isUnclaimStatus,
  assertRefNotHeld,
} = require("../lib/slipRef");
const {
  registerBankIns,
  updateBankIn,
  bankInsUsed,
  listUnclaimed,
  countUnclaimed,
  unclaimedSignature,
  isClaimedDeposit,
  revertDepositToUnclaim,
} = require("../lib/bankIns");
const { autoClaimSettings, saveAutoClaimSettings } = require("../lib/autoClaimSettings");
const { notifyPendingChanged } = require("../lib/pendingEvents");
const { runApproval, actorName } = require("../lib/approvalFlow");
const { memoRead, sendSharedJson } = require("../lib/readCache");
const { intakeStatus } = require("../lib/intakeHealth");
const { publishedSignature, listEpoch, markStaffWrite } = require("../lib/intakeSnapshot");
const { todayKey } = require("../lib/dates");
const {
  needsPlatformWriteback,
  platformApprovalProblem,
  completeOnPlatform,
  rejectOnPlatform,
  isPlatformWritebackInflight,
  isWritebackEnabled,
  platformCompletedCloseProblem,
  PLATFORM_OPEN,
} = require("../lib/platformPending");
const { readApprovalRequest, readSingleSlip, payoutSlipsRequired, assertPayoutSlips } = require("../lib/payoutSlips");

const WRITEBACK_INFLIGHT_MSG = "这张单正在提交到平台，请等它完成再操作";
const { requireAdmin } = require("../middleware");
const {
  BANK_ACCOUNT_FIELDS,
  LEDGER_FIELDS,
  appendAuditEvent,
  actorFromRequest,
  diffFields,
  ledgerRefs,
  pickFields,
  requireReason,
  optionalReason,
} = require("../lib/auditLog");


// 员工动了手（任何非 GET）：接单区马上另起一期，他自己接着重拉的列表一定是新的。发回应之前标，
// 而不是进来就标——审批中间要等盘方，那段时间别人的轮询会把标记用掉。
router.use((req, res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD") {
    const json = res.json.bind(res);
    res.json = (body) => {
      markStaffWrite(getDb(), companyId(req));
      return json(body);
    };
  }
  next();
});

const signatureNow = (cid) => () => pendingTxSignature(getDb(), cid);

function enrichBankRow(db, r, stats) {
  const s = stats || { tx_count: 0, total_in: 0, total_out: 0 };
  const bank_branch = bankBranchOf(r);
  return {
    ...r,
    bank_branch,
    bank: bank_branch,
    branch: "",
    balance: balanceFromLedger(db, r.id),
    reset_daily_balance: r.reset_daily_balance ? 1 : 0,
    tx_count: s.tx_count,
    total_in: s.total_in,
    total_out: s.total_out,
    account_kind: r.account_kind || "nominee",
    lifecycle_status: r.lifecycle_status || "active",
    live_receiving: r.live_receiving ? 1 : 0,
  };
}

const KNOWN_BANKS = [
  "ANZ", "Commonwealth Bank", "Westpac", "NAB", "Macquarie Bank",
  "St.George", "BankSA", "Bank of Queensland", "Bendigo Bank",
  "ING", "HSBC", "Suncorp", "AMP Bank", "MyState Bank",
  "Defence Bank", "Greater Bank", "P&N Bank", "Bank Australia",
  "Judo Bank", "Up Bank", "Revolut", "Heritage Bank",
  "Newcastle Permanent", "Teachers Mutual Bank", "UniBank",
  "Firefighters Mutual Bank", "Police Bank", "Delphi Bank",
  "ME Bank", "Rabobank", "Citibank", "RACQ Bank",
];

// 只认 resolveCompany 算出来的值。不能回退到 session：撤销授权后 session 里还留着旧公司，
// 回退等于让被撤销的 operator 继续读写。挂载处的 requireCompany 保证这里非空。
function companyId(req) {
  return req.companyId || "";
}

function actor(req) {
  return req.session?.user?.username || req.session?.user?.name || "";
}

function isAdminRequest(req) {
  return req.session?.user?.role === "admin";
}

// 删除 / 恢复 adjustment 行的守门：只有 admin，且户口仍是运营中——封禁户的余额经 blockedExpense
// 进 EXPENSES，在那里增删校正就等于改报表（CONTEXT.md「余额校正」）。返回错误响应或 null。
function adjustmentRowsGuard(db, req, cid, rows) {
  const adj = rows.filter((row) => String(row.status || "").trim().toLowerCase() === ADJUSTMENT_STATUS);
  if (!adj.length) return null;
  if (!isAdminRequest(req)) return { status: 403, error: "只有管理员可以删除或恢复余额校正" };
  for (const row of adj) {
    const ok = db
      .prepare(`SELECT 1 FROM bank_accounts WHERE id = ? AND company_id = ? AND ${SQL_OPERATING}`)
      .get(Number(row.bank_account_id || 0), cid);
    if (!ok) return { status: 409, error: "该渠道已不在运营中，不能删除或恢复余额校正" };
  }
  return null;
}

// adjustment 流水只能经 POST /:id/adjust 写入（admin），通用流水接口一律不收、不改。
const ADJUSTMENT_ONLY_VIA_ADJUST = "余额校正只能在支付渠道页用「校正余额」录入";
// 转账手续费（CONTEXT.md「提现 / 转账手续费」）：只由系统跟着转账写，跟着转账删 / 恢复 / 挪户口。
const BANK_FEE_SYSTEM_ONLY = "手续费由系统跟着转账自动记，不能手动录入或改成手续费";
const BANK_FEE_FOLLOWS_TRANSFER = "手续费跟着它那笔转账走，不能单独修改或删除；要改请改 / 删那笔转账";
const isBankFeeRow = (row) => String(row?.status || "").trim().toLowerCase() === BANK_FEE_STATUS;

function requestReason(req, res) {
  try {
    return requireReason(req.body);
  } catch (error) {
    res.status(error.status || 400).json({ error: error.message });
    return null;
  }
}

// 生命周期状态机：active ──封禁──> banned ──归档(闸门)──> archived
//                        <──解封──        <──取消归档──
//
// 两条刻意的设计：
//  1. **不允许 active 直接归档**（archive 要求当前是 banned）。这样每个归档背后都有一条
//     带原因的 banned 事件，而且「封禁中」页签成为通往归档的唯一入口——待清理队列没法
//     被绕过。
//  2. **unarchive 回落到 banned 而不是 active**。取消归档只是把账户捞回可见的待清理
//     队列，要回到运营还得再显式解封一次。这与「解封不自动恢复实时收款」是同一种
//     谨慎：让钱重新流动永远需要一次明确的人为动作。
const LIFECYCLE_OPS = {
  ban: {
    status: LIFECYCLE.BANNED,
    active: 0,
    event: "banned",
    action: "bank_account.banned",
    label: "封禁",
  },
  unban: {
    status: LIFECYCLE.ACTIVE,
    event: "unbanned",
    action: "bank_account.unbanned",
    label: "解封",
  },
  archive: {
    status: LIFECYCLE.ARCHIVED,
    active: 0,
    event: "archived",
    action: "bank_account.archived",
    label: "归档",
    adminOnly: true,
    gate: archiveBlockReason,
  },
  unarchive: {
    status: LIFECYCLE.BANNED,
    event: "unarchived",
    action: "bank_account.unarchived",
    label: "取消归档",
    adminOnly: true,
    requiresStatus: LIFECYCLE.ARCHIVED,
    wrongStateError: "该渠道不在已归档状态",
  },
};

// 余额上限报警阈值。留空 / null 视为 0 = 不启用；非法值返回 null 让调用方报 400。
function normalizeAlertThreshold(value) {
  const raw = String(value ?? "").replace(/,/g, "").trim();
  if (!raw) return 0;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return null;
  return n;
}

router.get("/", (req, res, next) => {
  const cid = companyId(req);
  const db = getDb();
  sendSharedJson(req, res, db, `banks:${cid}`, () => ({ rows: bankRowsWithStats(db, cid) }), { paced: true }).catch(next);
});

function bankRowsWithStats(db, cid) {
  const rows = db
    .prepare("SELECT * FROM bank_accounts WHERE company_id = ? ORDER BY sort_order ASC, id ASC")
    .all(cid);
  const stats = db.prepare(`
    SELECT bank_account_id,
      COUNT(*) AS tx_count,
      COALESCE(SUM(amount_in), 0) AS total_in,
      COALESCE(SUM(amount_out), 0) AS total_out
    FROM bank_ledger WHERE company_id = ? GROUP BY bank_account_id
  `).all(cid);
  const statsMap = {};
  for (const s of stats) statsMap[s.bank_account_id] = s;
  // 最近一次封禁的时间（UTC，datetime('now') 写的），支付渠道页「封禁中」按月查看用。
  // 解封后再封以最后一次为准；迁移前就已封禁、没留下事件的户为空串。
  const bannedAt = {};
  for (const e of db.prepare(`
    SELECT bank_account_id, MAX(created_at) AS at FROM bank_account_events
    WHERE company_id = ? AND event = 'banned' GROUP BY bank_account_id
  `).all(cid)) bannedAt[e.bank_account_id] = e.at || "";
  return rows.map((r) => ({ ...enrichBankRow(db, r, statsMap[r.id]), banned_at: bannedAt[r.id] || "" }));
}

router.get("/summary", (req, res) => {
  const cid = companyId(req);
  const db = getDb();
  const rows = db.prepare(`
    SELECT status,
      COUNT(*) AS cnt,
      COALESCE(SUM(amount_in), 0) AS total_in,
      COALESCE(SUM(amount_out), 0) AS total_out,
      COALESCE(SUM(help_amount), 0) AS total_help,
      COALESCE(SUM(trf_amount), 0) AS total_trf
    FROM bank_ledger WHERE company_id = ? GROUP BY status
  `).all(cid);
  res.json({ rows });
});

router.get("/suggestions", (req, res) => {
  const cid = companyId(req);
  const field = String(req.query.field || "bank_branch");
  const q = String(req.query.q || "").trim().toLowerCase();
  const db = getDb();

  if (field === "c_status") {
    const options = listCStatusOptions(db, cid).map((o) => o.name);
    const suggestions = q ? options.filter((s) => s.toLowerCase().includes(q)) : options;
    return res.json({ suggestions: suggestions.slice(0, 12) });
  }

  const dbRows = db
    .prepare("SELECT DISTINCT bank_branch, bank, branch FROM bank_accounts WHERE company_id = ? ORDER BY bank_branch, bank")
    .all(cid)
    .map((r) => bankBranchOf(r))
    .filter(Boolean);
  const all = [...new Set([...dbRows, ...KNOWN_BANKS])];
  const suggestions = q ? all.filter((s) => s.toLowerCase().startsWith(q)) : all.slice(0, 10);
  res.json({ suggestions: suggestions.slice(0, 12) });
});

router.get("/c-status-options", (req, res) => {
  const cid = companyId(req);
  const db = getDb();
  const options = listCStatusOptions(db, cid);
  const companies = listCompaniesForUser(db, req.session.user);
  res.json({ options, companies });
});

// 以下 STATUS / C STATUS 的写操作全部要求 admin。
// 对应页面 /bank-settings.html 本来就由 requireAdminPage 保护，但 API 之前
// 只挂了 requireLogin（server/index.js 的 /api/banks），operator 可以直接 curl，
// 篡改全公司的 STATUS 配置（影响对账与所有流水显示），也是 XSS 提权的入口。
router.post("/c-status-options", requireAdmin, (req, res) => {
  const cid = companyId(req);
  const name = String(req.body.name || "").trim();
  // 未传字段 = 不改（upsertCStatusOption 用 null 表示「保持原值」）。写成 "" 会让
  // 只改 reconcile_required 的请求顺手把关联公司清空，那条 C STATUS 就脱离对平了。
  const target = req.body.target_company_id != null ? String(req.body.target_company_id).trim() : null;
  const reconcileRequired = req.body.reconcile_required == null ? null : Number(req.body.reconcile_required) ? 1 : 0;
  if (!name) return res.status(400).json({ error: "name required" });
  // 关联公司只能选自己看得到的（受限 admin，2026-11-13）：否则指向范围外的公司，就能从对平告警里读到别家的 C STATUS 合计。
  // 已经存在的指向不动；空字符串 = 取消关联，不用校验。
  if (target && !hasCompanyAccess(getDb(), req.session.user, target.toLowerCase())) {
    return res.status(403).json({ error: "只能关联你有权限的公司" });
  }
  try {
    const row = upsertCStatusOption(getDb(), cid, name, target, reconcileRequired);
    res.json({ row });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

router.delete("/c-status-options/:name", requireAdmin, (req, res) => {
  const cid = companyId(req);
  const name = decodeURIComponent(req.params.name || "").trim();
  getDb()
    .prepare("DELETE FROM bank_c_status_options WHERE company_id = ? AND name = ?")
    .run(cid, name);
  res.json({ ok: true });
});

router.get("/status-options", (req, res) => {
  const cid = companyId(req);
  res.json({ options: listStatusOptions(getDb(), cid) });
});

router.post("/status-options", requireAdmin, (req, res) => {
  const cid = companyId(req);
  try {
    res.json({ row: upsertStatusOption(getDb(), cid, req.body || {}) });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

router.put("/status-options/:value", requireAdmin, (req, res) => {
  const cid = companyId(req);
  try {
    res.json({
      row: upsertStatusOption(getDb(), cid, {
        ...(req.body || {}),
        value: decodeURIComponent(req.params.value || ""),
      }),
    });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

router.delete("/status-options/:value", requireAdmin, (req, res) => {
  const cid = companyId(req);
  deleteStatusOption(getDb(), cid, decodeURIComponent(req.params.value || ""));
  res.json({ ok: true });
});

// 转账手续费（CONTEXT.md「提现 / 转账手续费」）：所有人可读（封禁户转出、调钱弹窗要显示）。
// 必须注册在 /:id 之前。
router.get("/transfer-fee", (req, res) => {
  res.json({ transfer_fee: feeFor(getDb(), companyId(req)) });
});

// 只有 admin 能改（支付设置页）。0 ≤ 值 ≤ 100、最多两位小数；0 = 这家不记手续费。
// 只管以后的转账：已入账的手续费行不重算。写审计 company.transfer_fee。
router.put("/transfer-fee", requireAdmin, (req, res) => {
  const cid = companyId(req);
  const raw = String((req.body || {}).transfer_fee ?? "").replace(/,/g, "").trim();
  const value = Number(raw);
  if (!raw || !Number.isFinite(value) || value < 0 || value > 100 || Math.round(value * 100) !== value * 100) {
    return res.status(400).json({ error: "手续费要是 0 到 100 之间的数，最多两位小数" });
  }
  const db = getDb();
  const company = db.prepare("SELECT id FROM companies WHERE id = ?").get(cid);
  if (!company) return res.status(404).json({ error: "公司不存在" });
  const before = feeFor(db, cid);
  runAtomic(db, () => {
    db.prepare("UPDATE companies SET transfer_fee = ? WHERE id = ?").run(value, cid);
    if (Math.round(before * 100) !== Math.round(value * 100)) {
      appendAuditEvent(db, {
        companyId: cid,
        action: "company.transfer_fee",
        source: "user",
        actor: actorFromRequest(req),
        summary: `转账手续费 ${before.toFixed(2)} → ${value.toFixed(2)}`,
        before: { transfer_fee: before },
        after: { transfer_fee: value },
        refs: [],
      });
    }
  });
  res.json({ transfer_fee: feeFor(db, cid) });
});

// 进账自动配对审批的开关与单笔上限（docs/adr/0002）：默认关，只有 admin 能改，写审计 company.auto_claim。
router.get("/auto-claim", (req, res) => {
  res.json(autoClaimSettings(getDb(), companyId(req)));
});
router.put("/auto-claim", requireAdmin, (req, res) => {
  try {
    res.json(saveAutoClaimSettings(getDb(), companyId(req), req.body || {}, actorFromRequest(req)));
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// 进账登记（lib/bankIns.js，CONTEXT.md「进账登记」）：员工对着银行把每笔进账记成 unclaim，来单时按 REF 配对。
router.post("/bank-ins", (req, res) => {
  try {
    const cid = companyId(req);
    const result = registerBankIns(getDb(), cid, req.body || {}, actorFromRequest(req));
    res.json({ ...result, unclaimed_count: countUnclaimed(getDb(), cid) });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message, code: e.code });
  }
});
// 登记打错了，在登记池里当场改。只改还没认领的（已认领 409），规矩与登记时同一份。
router.put("/bank-ins/:id", (req, res) => {
  try {
    res.json(updateBankIn(getDb(), companyId(req), req.params.id, req.body || {}, actorFromRequest(req)));
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message, code: e.code });
  }
});
// 右栏的登记池每个页面都开着：名单变了大家一起来拉，共用一份（lib/readCache.js）。
router.get("/bank-ins/unclaimed", (req, res, next) => {
  const cid = companyId(req);
  const db = getDb();
  const day = todayKey(); // 「已等天数」跟着日期走，进 key
  sendSharedJson(req, res, db, `unclaimed:${cid}:${day}`, () => ({ ...listUnclaimed(db, cid, day), sig: unclaimedSignature(db, cid) })).catch(next);
});

router.get("/daily-report", async (req, res) => {
  const cid = companyId(req);
  const db = getDb();
  try {
    // 日期先收成合法值再进缓存 key（请求里乱写的 date 都等于今天）。
    const raw = String(req.query.date || "").trim();
    const date = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : todayKey();
    await sendSharedJson(req, res, db, `daily:${cid}:${date}`, () => computeBankDailyReport(db, cid, { date }), { paced: true });
  } catch (e) {
    console.error("[banks] daily-report:", e);
    res.status(500).json({ error: e.message });
  }
});

// app.js 每 8 秒轮询一次。over_limit 喂网页余额报警（balance-alerts.js），只看当前公司，
// 和接单区同一份轮询，不另起一个。
router.get("/pending-counts", (req, res) => {
  const db = getDb();
  const cid = companyId(req);
  const counts = memoRead(db, `counts:${cid}:${todayKey()}`, () => pendingCounts(db, cid, { signature: () => null }));
  const pendingSig = publishedSignature(db, cid, signatureNow(cid));
  // ?lite=1：交易页接单区每 2 秒的快轮询只要计数和指纹，不算余额报警（app.js 每 8 秒那一轮照算）。
  // intake：接单线断没断（lib/intakeHealth.js），页面据此出红条（public/js/connection-alert.js）。它不在库里，不能进缓存。
  const intake = isWritebackEnabled(db, cid) ? intakeStatus(cid) : null;
  if (req.query.lite === "1") return res.json({ ...counts, pending_sig: pendingSig, intake });
  let overLimit = [];
  try {
    overLimit = memoRead(db, `over:${cid}:${todayKey()}`, () => overLimitAccounts(db, cid));
  } catch (e) {
    // 余额报警算不出来不能连累待审批角标和来单报警。
    console.warn("[banks] over-limit:", e.message);
  }
  res.json({ ...counts, pending_sig: pendingSig, intake, over_limit: overLimit });
});

// 接单区推送流（lib/pendingStream.js）：交易页开一条长连接，本公司接单区指纹一变就推一行，
// 页面收到再照旧拉 /pending-counts?lite=1。只推指纹、不推数据。
const pendingStreamHub = createPendingStreamHub({ signatureOf: (cid) => publishedSignature(getDb(), cid, signatureNow(cid), { force: true }) });
router.get("/pending-stream", (req, res) => {
  pendingStreamHub.attach(req, res, companyId(req));
});

// 跨公司来单提醒（public/js/cross-company-alerts.js）。这是 /api/banks 里唯一跨公司读的端点：
// 它不看 req.companyId 以外的任何 session 字段，公司范围由 crossCompanyPending 按库复核
// （user_companies），admin / 只授权一家的 operator 拿到 enabled=false。
router.get("/pending-tx/all-companies", (req, res) => {
  res.json(crossCompanyPending(getDb(), req.session?.user, companyId(req)));
});

router.get("/pending-tx", (req, res, next) => {
  const cid = companyId(req);
  const db = getDb();
  const ocr = isSlipOcrRunning(); // 不在库里，进 key
  // 列表里有两样东西不在接单区指纹里：直连开关、手续费（公司设置）。改了也要马上换新。
  const epoch = [listEpoch(db, cid, signatureNow(cid)), isWritebackEnabled(db, cid), feeFor(db, cid)].join("|");
  sendSharedJson(req, res, db, `pending:${cid}:${ocr}`, () => pendingTxPayload(db, cid, ocr), { token: epoch }).catch(next);
});

function pendingTxPayload(db, cid, ocrRunning) {
  // payout_slip_required：这张提现审批时要回写盘方，必须附付款回单（lib/payoutSlips.js；REDEP 例外由页面按模式处理）。
  const writeback = isWritebackEnabled(db, cid);
  const rows = listPendingTx(db, cid);
  for (const r of rows) {
    r.payout_slip_required =
      writeback && PLATFORM_OPEN.has(String(r.platform_status || "").toUpperCase()) && payoutSlipsRequired(r, "", true);
    // 直连开着、盘方已完成的单不能驳回（platformCompletedCloseProblem）：页面据此不画驳回按钮。
    r.reject_blocked = writeback && String(r.platform_status || "").toUpperCase() === "COMPLETED";
  }
  // ocr_running：接单区据此决定挂不挂「单据识别中…」（services/slipOcr.js）。
  // transfer_fee：提现行显示「实际转出 = 金额 + 手续费」、余额够不够（CONTEXT.md「半自动提现」）。
  return { rows, count: rows.length, ocr_running: ocrRunning, transfer_fee: feeFor(db, cid), bank_ins_used: bankInsUsed(db, cid), unclaimed_sig: unclaimedSignature(db, cid) };
}

// 客户付款单据（lib/pendingReceipt.js）：服务端代取盘方 CDN 上的图。按本公司 + 单号查，
// 别家的单号查不到（404），所以 operator 只能看自己被授权公司的单据。
router.get("/pending-tx/:txId/receipt", async (req, res) => {
  const cid = companyId(req);
  const row = getDb()
    .prepare("SELECT attachment_url FROM bank_tx_pending WHERE company_id = ? AND tx_id = ?")
    .get(cid, String(req.params.txId || ""));
  if (!row) return res.status(404).json({ error: "找不到这张单" });
  try {
    const { contentType, body } = await fetchReceipt(row.attachment_url);
    res.set("Content-Type", contentType);
    res.set("Cache-Control", "private, max-age=3600");
    res.send(body);
  } catch (e) {
    res.status(e.status || 502).json({ error: e.message || "取不到单据图片" });
  }
});

// 接单区存单据 REF 草稿（lib/slipRef.js）。员工填完就存，换标签页 / 刷新不丢，
// 两张待审单同 REF 的提示也靠它。不写审计：审批时 pending.approved 的审计带着最终的 REF。
// 提现回单识别 REF（services/slipOcr.js 的 recognizeSlipImage，2026-12-08）：接单区选了付款回单就逐张发来，
// 回 { ref, amount, account, ref_conf } 给页面填回执 REF / 比金额。图只在内存里识别、不存；只认本公司待处理的提现单。
router.post("/pending-tx/:txId/payout-slip-ocr", async (req, res) => {
  try {
    const row = getDb()
      .prepare("SELECT tx_type, state FROM bank_tx_pending WHERE company_id = ? AND tx_id = ?")
      .get(companyId(req), String(req.params.txId || ""));
    if (!row || row.state !== "pending") {
      req.resume();
      return res.status(404).json({ error: "找不到这张待处理的单" });
    }
    if (String(row.tx_type || "").toUpperCase() !== "WITHDRAW") {
      req.resume();
      return res.status(400).json({ error: "只有提现单的付款回单要识别", code: "PAYOUT_SLIP_INVALID" });
    }
    const slip = await readSingleSlip(req);
    res.json(await require("../services/slipOcr").recognizeSlipImage(slip.buf));
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message || "回单识别失败", code: e.code });
  }
});

router.put("/pending-tx/:txId/slip-ref", (req, res) => {
  try {
    const row = savePendingSlipRef(getDb(), companyId(req), req.params.txId, (req.body || {}).slip_ref);
    res.json({ row });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message, code: e.code });
  }
});

router.get("/pending-tx/skipped", (req, res) => {
  const cid = companyId(req);
  const rows = listSkippedPendingTx(getDb(), cid, req.query.limit);
  res.json({ rows, count: rows.length });
});

// 平台待审单直连：顺序「本地预检 → 占位 → 盘方标完成 → 本地写账」全在 lib/approvalFlow.js，与自动配对审批共用。
router.post("/pending-tx/:txId/approve", async (req, res) => {
  try {
    // 提现要带付款回单时是 multipart（payload + slip[]），否则照旧 JSON（lib/payoutSlips.js）。
    const { body, slips } = await readApprovalRequest(req);
    res.json(await runApproval(getDb(), companyId(req), req.params.txId, body, actorFromRequest(req), { slips }));
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message, ...(e.code ? { code: e.code } : {}) });
  }
});

// 按已付金额结单（CONTEXT.md「拆分调钱」）：付了一部分、剩下的不付了。原因必填。
// 平台上还是待审的单，结单前同样先回写 COMPLETED（客户已经收到钱了）；平台已驳回 / 取消的照样能结单
// ——钱已经付出去一部分，本地账必须能关掉。
router.post("/pending-tx/:txId/close-short", async (req, res) => {
  try {
    const db = getDb();
    const cid = companyId(req);
    const actor = actorFromRequest(req);
    const { body, slips } = await readApprovalRequest(req);
    const reason = requireReason(body);
    const { pending } = prepareCloseShort(db, cid, req.params.txId, reason);
    const problem = platformApprovalProblem(db, cid, pending, { allowClosed: true });
    if (problem) return res.status(409).json({ error: problem });
    const writeback = needsPlatformWriteback(db, cid, pending);
    assertPayoutSlips(payoutSlipsRequired(pending, "close_short", writeback), slips);
    const platform = writeback
      ? await completeOnPlatform(db, cid, pending, actorName(actor), { slips })
      : null;
    let row;
    try {
      row = closePendingShort(db, cid, req.params.txId, actor, reason);
    } catch (e) {
      if (platform) e.message = `平台已标记完成，但本地结单失败：${e.message}。改好后重试即可（不会再回写平台）`;
      throw e;
    }
    res.json(platform ? { row, platform_status: platform.status, platform_via: platform.via } : { row });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// 驳回（PAPUA，2026-11-23 用户要求：接单区只有审批 / 驳回，按哪个盘方就跟着哪个）。
// 顺序与审批一样「本地预检 → 盘方驳回 → 本地记账」：盘方确认之前本地不动。
// 盘方上还没结果、但直连关着的单只记本地（盘方之后若审成完成，同步会把它放回待处理）；
// 盘方已驳回 / 取消的单不再打盘方，直接记本地。盘方已完成的单：直连开着时 409（2026-12-10 用户定，
// platformCompletedCloseProblem），直连关着时照旧只记本地。
router.post("/pending-tx/:txId/reject", async (req, res) => {
  try {
    const db = getDb();
    const cid = companyId(req);
    if (isPlatformWritebackInflight(cid, req.params.txId)) {
      return res.status(409).json({ error: WRITEBACK_INFLIGHT_MSG });
    }
    const actor = actorFromRequest(req);
    // 原因选填（2026-11-27 用户要求：驳回只弹确认 / 取消，不填原因）；带了就照旧写进审计与盘方备注。
    const reason = optionalReason(req.body);
    const { pending } = prepareReject(db, cid, req.params.txId);
    const closed = platformCompletedCloseProblem(db, cid, pending);
    if (closed) return res.status(409).json({ error: closed, code: "PLATFORM_COMPLETED" });
    const platform = needsPlatformWriteback(db, cid, pending)
      ? await rejectOnPlatform(cid, pending, actorName(actor), reason)
      : null;
    let row;
    try {
      row = rejectPendingTx(db, cid, req.params.txId, actor, reason, {
        platformStatus: platform?.status || "",
        allowSkipped: Boolean(platform),
      });
    } catch (e) {
      if (platform) e.message = `平台已驳回，但本地记录失败：${e.message}`;
      throw e;
    }
    res.json({ row, platform_status: row.platform_status, platform_synced: Boolean(platform) });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

router.post("/pending-tx/:txId/skip", (req, res) => {
  try {
    if (isPlatformWritebackInflight(companyId(req), req.params.txId)) {
      return res.status(409).json({ error: WRITEBACK_INFLIGHT_MSG });
    }
    const reason = requireReason(req.body);
    // 跳过和驳回同一条规矩：直连开着时盘方已完成的单不许只在本地关掉（页面已不调这个接口，接口还在）。
    const target = getDb()
      .prepare("SELECT * FROM bank_tx_pending WHERE company_id = ? AND tx_id = ? AND state = 'pending'")
      .get(companyId(req), String(req.params.txId || ""));
    const closed = target && platformCompletedCloseProblem(getDb(), companyId(req), target);
    if (closed) return res.status(409).json({ error: closed, code: "PLATFORM_COMPLETED" });
    const row = skipPendingTx(getDb(), companyId(req), req.params.txId, actorFromRequest(req), reason);
    res.json({ row });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

router.post("/pending-tx/:txId/restore", (req, res) => {
  try {
    const reason = requireReason(req.body);
    const row = restoreSkippedPendingTx(getDb(), companyId(req), req.params.txId, actorFromRequest(req), reason);
    res.json({ row });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

router.delete("/pending-tx/:txId/skipped", (req, res) => {
  try {
    if (isPlatformWritebackInflight(companyId(req), req.params.txId)) {
      return res.status(409).json({ error: WRITEBACK_INFLIGHT_MSG });
    }
    const reason = requireReason(req.body);
    const row = deleteSkippedPendingTx(getDb(), companyId(req), req.params.txId, actorFromRequest(req), reason);
    res.json({ row });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// Cross-company transfers are recorded independently by each company.
// A linked C STATUS only tells the operator which counterparty should record
// the matching row; no automatic mirror row is created.
router.post("/ledger/transfer", (req, res) => {
  try {
    const result = submitTransfer(getDb(), companyId(req), req.body || {}, actorFromRequest(req));
    res.json(result);
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message, code: e.code });
  }
});

// 封禁户「转出余额」：不解封，直接把钱转到本公司运营中的户口，或转给别家（C STATUS）。
router.post("/:id/drain", (req, res) => {
  try {
    const result = drainBannedAccount(getDb(), companyId(req), Number(req.params.id), req.body || {}, actorFromRequest(req));
    res.json(result);
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// 余额校正（CONTEXT.md「余额校正（ADJUSTMENT）」）：admin 填实际余额，写一条只动余额、不进报表的流水。
router.post("/:id/adjust", requireAdmin, (req, res) => {
  try {
    const result = adjustBankBalance(getDb(), companyId(req), Number(req.params.id), req.body || {}, actorFromRequest(req));
    res.json(result);
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

router.post("/", (req, res) => {
  const cid = companyId(req);
  const {
    bank_branch: bankBranchBody = "",
    account_name = "", bsb = "", account_number = "", payid = "", note = "",
    reset_daily_balance = 0,
    alert_threshold = 0,
  } = req.body;
  // PAPUA（2026-11-18）：BankBranch 必填，格式 = 银行代号 + 分行号（BSP968），见 lib/bankBranchFormat.js。
  // 页面上已没有 PAYID / BSB 栏，接口仍接受这两个字段（老数据兼容）。account_kind 不再接受，一律 nominee。
  const bank_branch = normalizeBankBranch(bankBranchBody || req.body.bank || "");
  const name = String(account_name || "").trim();
  if (!isValidBankBranch(bank_branch)) {
    return res.status(400).json({ error: BANK_BRANCH_ERROR });
  }
  const alertThreshold = normalizeAlertThreshold(alert_threshold);
  if (alertThreshold == null) {
    return res.status(400).json({ error: "余额上限报警必须是不小于 0 的数字" });
  }
  const db = getDb();
  const maxOrder = db
    .prepare("SELECT COALESCE(MAX(sort_order), 0) AS m FROM bank_accounts WHERE company_id = ?")
    .get(cid).m;
  const kind = "nominee";
  const row = runAtomic(db, () => {
    const result = db
      .prepare(
        `INSERT INTO bank_accounts
          (company_id, bank, branch, bank_branch, account_name, bsb, account_number, payid,
           balance, active, reset_daily_balance, account_kind, lifecycle_status, note, sort_order,
           alert_threshold, updated_at)
         VALUES (?, ?, '', ?, ?, ?, ?, ?, 0, 1, ?, ?, 'active', ?, ?, ?, datetime('now'))`
      )
      .run(
        cid, bank_branch, bank_branch, name, String(bsb || "").trim(), String(account_number).trim(),
        String(payid).trim(), reset_daily_balance ? 1 : 0, kind, String(note || "").trim(), maxOrder + 1,
        alertThreshold
      );
    const saved = db.prepare("SELECT * FROM bank_accounts WHERE id = ?").get(result.lastInsertRowid);
    logAccountEvent(db, {
      companyId: cid,
      bankAccountId: saved.id,
      event: "created",
      note: "",
      user: actor(req),
    });
    appendAuditEvent(db, {
      companyId: cid,
      action: "bank_account.created",
      source: "user",
      actor: actorFromRequest(req),
      summary: `新增银行账户 #${saved.id}`,
      after: pickFields(saved, BANK_ACCOUNT_FIELDS),
      refs: [{ type: "bank_account", id: saved.id }],
    });
    return saved;
  });
  res.json({ row: enrichBankRow(db, row) });
});

// 实时收款银行：整组替换（规则见 lib/bankLiveReceiving.js）。必须注册在 PUT /:id 之前，
// 否则 "live-receiving" 会被当成 :id。operator 与 admin 都能改——这是当班员工的日常操作。
router.put("/live-receiving", (req, res) => {
  const cid = companyId(req);
  const db = getDb();
  const name = (id) => {
    const r = db.prepare("SELECT * FROM bank_accounts WHERE id = ? AND company_id = ?").get(id, cid);
    return r ? bankBranchOf(r) || r.account_name || `#${id}` : `#${id}`;
  };
  let result;
  try {
    result = runAtomic(db, () => {
      const changed = setLiveReceiving(db, cid, req.body?.bank_ids);
      if (changed.before.join(",") !== changed.after.join(",")) {
        appendAuditEvent(db, {
          companyId: cid,
          action: "bank_account.live_receiving",
          source: "user",
          actor: actorFromRequest(req),
          summary: `实时收款银行：${changed.after.map(name).join("、") || "（无）"}`,
          before: { live_receiving: changed.before.map(name) },
          after: { live_receiving: changed.after.map(name) },
          metadata: { before_ids: changed.before, after_ids: changed.after },
          refs: [...new Set([...changed.before, ...changed.after])].map((id) => ({ type: "bank_account", id })),
        });
      }
      return changed;
    });
  } catch (e) {
    return res.status(e.status || 500).json({ error: e.status ? e.message : "保存失败" });
  }
  res.json({ bank_ids: result.after });
});

router.put("/:id", (req, res) => {
  const cid = companyId(req);
  const id = Number(req.params.id);
  const db = getDb();
  const existing = db.prepare("SELECT * FROM bank_accounts WHERE id = ? AND company_id = ?").get(id, cid);
  if (!existing) return res.status(404).json({ error: "Not found" });

  // alert_fired_at / alert_fired_date 是系统状态，绝不能进白名单——否则可以直接伪造
  // 「已报警」把某个账户永久静音。
  //
  // lifecycle_status 同理不在白名单里：它只能经下面的 ban / unban / archive / unarchive
  // 四个分支改动。放进白名单的话，一条 PUT {"lifecycle_status":"archived"} 就能绕过
  // 归档闸门（把还有余额的账户藏起来）、绕过 active = 0 的不变量，也不会留下
  // bank_account_events。
  //
  // active（原「使用中」）2026-11-09 起取消，由实时收款取代、不用的户直接封禁，所以也不在
  // 白名单里：没有任何读者，留着唯一的作用是让一个旧标签页发 {active:0} 顺手清掉实时收款。
  //
  // account_kind 2026-11-18 起不在白名单（PAPUA 取消渠道类型，一律 nominee），旧标签页发来也忽略。
  const allowed = [
    "bank_branch", "account_name", "bsb", "account_number", "payid", "balance",
    "reset_daily_balance", "note", "sort_order",
    "alert_threshold",
  ];
  if (req.body.bank_branch !== undefined) {
    const normalized = normalizeBankBranch(req.body.bank_branch);
    if (!isValidBankBranch(normalized)) return res.status(400).json({ error: BANK_BRANCH_ERROR });
    req.body.bank_branch = normalized;
  }
  const sets = [];
  const vals = [];
  for (const key of allowed) {
    if (req.body[key] !== undefined) {
      let v = req.body[key];
      if (key === "reset_daily_balance") v = v ? 1 : 0;
      if (key === "alert_threshold") {
        v = normalizeAlertThreshold(v);
        if (v == null) return res.status(400).json({ error: "余额上限报警必须是不小于 0 的数字" });
      }
      sets.push(`${key} = ?`);
      vals.push(v);
    }
  }
  // 阈值变了就清空已报警标记，并在同一事务里重新判定：管理员刚说「到 X 就告诉我」，
  // 而余额已经到了，沉默到下一笔流水才报是错的。
  const thresholdChanged =
    req.body.alert_threshold !== undefined &&
    Math.round(Number(existing.alert_threshold || 0) * 100) !==
      Math.round(normalizeAlertThreshold(req.body.alert_threshold) * 100);
  // 复位本身交给 bankAlerts.clearFired（见下面的 runAtomic）：要清哪几列只有那一份，
  // 在这里再抄一遍 sets.push 早晚会漏掉新加的列——alert_fired_balance 就是这么来的。
  if (req.body.bank_branch !== undefined) {
    sets.push("bank = ?");
    vals.push(String(req.body.bank_branch).trim());
    sets.push("branch = ?");
    vals.push("");
  }

  // 生命周期变更。四个分支各自声明写什么状态、记什么事件、审计里叫什么，避免像
  // 以前那样把 status / active / event / action / summary 摊在五处三元表达式里。
  const lifecycleOp = LIFECYCLE_OPS[
    ["ban", "unban", "archive", "unarchive"].find((k) => req.body[k] === true) || ""
  ];
  const opCount = ["ban", "unban", "archive", "unarchive"].filter((k) => req.body[k] === true).length;
  if (opCount > 1) {
    return res.status(400).json({ error: "状态操作互斥，一次只能执行一个" });
  }
  if (lifecycleOp) {
    // 归档让账户从所有视图里消失，性质接近 status-options 那类全公司配置的写操作，
    // 所以要 admin。封禁 / 解封仍然允许 operator 做（那是日常运营动作）。
    if (lifecycleOp.adminOnly && req.session?.user?.role !== "admin") {
      return res.status(403).json({ error: "需要管理员权限" });
    }
    // 闸门必须在 runAtomic 之前：这个 handler 没有 try/catch，在事务里抛会变成未捕获
    // 的 500。better-sqlite3 是同步单线程，「先读后写」之间不会有别的请求插进来。
    if (lifecycleOp.gate) {
      const blocked = lifecycleOp.gate(db, existing);
      if (blocked) return res.status(409).json({ error: blocked });
    }
    if (lifecycleOp.requiresStatus && statusOf(existing) !== lifecycleOp.requiresStatus) {
      return res.status(400).json({ error: lifecycleOp.wrongStateError });
    }
    sets.push("lifecycle_status = ?");
    vals.push(lifecycleOp.status);
    // 不变量：banned | archived ⇒ active = 0。active 是遗留列（原「使用中」），已无读者；
    // 照写是为了让库里的旧不变量保持成立（sync.js 那段死代码只看 active）。
    if (lifecycleOp.active != null) {
      sets.push("active = ?");
      vals.push(lifecycleOp.active);
    }
  }
  // 封禁 / 归档的户不能再挂在实时收款里，同一条 UPDATE 清掉（lib/bankLiveReceiving.js）。
  // 解封不恢复——要再用得重新勾。
  if (lifecycleOp && lifecycleOp.status !== LIFECYCLE.ACTIVE) {
    sets.push("live_receiving = 0");
  }

  if (!sets.length) return res.status(400).json({ error: "No fields to update" });
  sets.push("updated_at = datetime('now')");
  vals.push(id, cid);
  const row = runAtomic(db, () => {
    db.prepare(`UPDATE bank_accounts SET ${sets.join(", ")} WHERE id = ? AND company_id = ?`).run(...vals);
    if (thresholdChanged) {
      clearFired(db, existing);
      evaluateBalanceAlert(db, id);
    }
    const saved = db.prepare("SELECT * FROM bank_accounts WHERE id = ?").get(id);
    const event = lifecycleOp ? lifecycleOp.event : "updated";
    const action = lifecycleOp ? lifecycleOp.action : "bank_account.updated";
    const note = String(req.body.ban_note || req.body.archive_note || "").trim();
    logAccountEvent(db, {
      companyId: cid,
      bankAccountId: id,
      event,
      note,
      user: actor(req),
    });
    const changes = diffFields(existing, saved, BANK_ACCOUNT_FIELDS.filter((field) => field !== "updated_at"));
    if (changes.changed.length || event !== "updated") {
      appendAuditEvent(db, {
        companyId: cid,
        action,
        source: "user",
        actor: actorFromRequest(req),
        summary: `${lifecycleOp ? lifecycleOp.label : "更新"}银行账户 #${id}`,
        reason: note,
        before: changes.before,
        after: changes.after,
        metadata: { changed_fields: changes.changed },
        refs: [{ type: "bank_account", id }],
      });
    }
    return saved;
  });

  res.json({ row: enrichBankRow(db, row) });
});

const LEDGER_STATUSES_IN = [
  "deposit", "cash in", "new", "bank transfer", "unclaim", "redeposit", "amopay", "test in",
];
const LEDGER_STATUSES_OUT = [
  "withdraw", "wrong", "cash out", "give back", "expenses", "exchange", "bank trf", "test out",
];
const LEDGER_STATUSES = [...LEDGER_STATUSES_IN, ...LEDGER_STATUSES_OUT];

function normalizeLedgerStatus(status, amounts = {}) {
  const st = String(status || "").trim().toLowerCase();
  if (st) return st;
  if (Number(amounts.amount_in || 0) > 0) return "deposit";
  if (Number(amounts.amount_out || 0) > 0) return "withdraw";
  if (Number(amounts.trf_amount || 0) > 0) return "bank transfer";
  if (Number(amounts.help_amount || 0) > 0) return "bank trf";
  return "deposit";
}

function normalizeLedgerAmount(value) {
  const raw = String(value ?? "").replace(/,/g, "").trim();
  if (!raw) return 0;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.abs(n) : null;
}

function readLedgerAmounts(body, keys) {
  const values = {};
  for (const key of keys) {
    if (body[key] === undefined) continue;
    const value = normalizeLedgerAmount(body[key]);
    if (value == null) return null;
    values[key] = value;
  }
  return values;
}

function runAtomic(db, fn) {
  if (typeof db.transaction === "function") return db.transaction(fn)();
  db.exec("BEGIN");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (e) {
    try {
      db.exec("ROLLBACK");
    } catch (_) {}
    throw e;
  }
}

function archiveDeletedLedger(db, row, user) {
  // 单据 REF 只有一部分 deposit 有；没有就不写这一列（默认空串）。fee_of_id 同理（只有手续费行有）。
  const slipRef = String(row.slip_ref || "");
  const feeOfId = Number(row.fee_of_id || 0);
  const claimTime = String(row.claim_entry_time || "");
  const kind = String(row.bank_in_kind || "");
  const payerRef = String(row.payer_ref || "");
  const result = db.prepare(`
    INSERT INTO bank_ledger_deleted
      (original_id, bank_account_id, company_id, entry_time, tx_id, status,
       amount_in, amount_out, help_amount, trf_amount, bank_acc, username, name,
       c_status, other_info, remark, auto_generated, transfer_group_id,
       created_at, updated_at, deleted_by${slipRef ? ", slip_ref" : ""}${feeOfId ? ", fee_of_id" : ""}${claimTime ? ", claim_entry_time" : ""}${kind ? ", bank_in_kind" : ""}${payerRef ? ", payer_ref" : ""})
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${slipRef ? ", ?" : ""}${feeOfId ? ", ?" : ""}${claimTime ? ", ?" : ""}${kind ? ", ?" : ""}${payerRef ? ", ?" : ""})
  `).run(
    row.id,
    row.bank_account_id,
    row.company_id,
    row.entry_time,
    row.tx_id,
    row.status,
    row.amount_in,
    row.amount_out,
    row.help_amount,
    row.trf_amount,
    row.bank_acc,
    row.username,
    row.name,
    row.c_status,
    row.other_info,
    row.remark,
    row.auto_generated,
    row.transfer_group_id || "",
    row.created_at || "",
    row.updated_at || "",
    user || "",
    ...(slipRef ? [slipRef] : []),
    ...(feeOfId ? [feeOfId] : []),
    ...(claimTime ? [claimTime] : []),
    ...(kind ? [kind] : []),
    ...(payerRef ? [payerRef] : [])
  );
  return result.lastInsertRowid;
}

router.get("/ledger", (req, res) => {
  const cid = companyId(req);
  const db = getDb();
  const bankId = req.query.bankId ? Number(req.query.bankId) : null;
  const limit = Math.min(500, Math.max(1, Number(req.query.limit || 200)));
  const offset = Math.max(0, Number(req.query.offset || 0));
  const dateFrom = req.query.dateFrom || "";
  const dateTo = req.query.dateTo || "";

  let joinWhere = "l.company_id = ?";
  let countWhere = "company_id = ?";
  const params = [cid];
  if (bankId) {
    joinWhere += " AND l.bank_account_id = ?";
    countWhere += " AND bank_account_id = ?";
    params.push(bankId);
  }
  if (dateFrom) {
    joinWhere += " AND l.entry_time >= ?";
    countWhere += " AND entry_time >= ?";
    params.push(dateFrom + " 00:00:00");
  }
  if (dateTo) {
    joinWhere += " AND l.entry_time <= ?";
    countWhere += " AND entry_time <= ?";
    params.push(dateTo + " 23:59:59");
  }

  const rows = db
    .prepare(
      `SELECT l.*, b.bank_branch, b.bank, b.branch, b.account_name, b.account_number, b.bsb
       FROM bank_ledger l LEFT JOIN bank_accounts b ON l.bank_account_id = b.id
       WHERE ${joinWhere}
       ORDER BY l.entry_time ASC, l.id ASC
       LIMIT ? OFFSET ?`
    )
    .all(...params, limit, offset);
  const total = db.prepare(`SELECT COUNT(*) AS n FROM bank_ledger WHERE ${countWhere}`).get(...params).n;
  attachLedgerOperators(db, cid, rows);
  res.json({ rows, total, statuses: listStatusOptions(db, cid).filter((s) => s.active).map((s) => s.value) });
});

router.get("/ledger/deleted", (req, res) => {
  const cid = companyId(req);
  const db = getDb();
  const limit = Math.min(200, Math.max(1, Number(req.query.limit || 50)));
  const rows = db.prepare(`
    SELECT d.*, b.bank_branch, b.bank, b.branch, b.account_name, b.account_number, b.bsb
    FROM bank_ledger_deleted d
    LEFT JOIN bank_accounts b ON d.bank_account_id = b.id
    WHERE d.company_id = ?
    ORDER BY d.deleted_at DESC, d.id DESC
    LIMIT ?
  `).all(cid, limit);
  res.json({ rows, total: rows.length });
});

router.post("/ledger", (req, res) => {
  const cid = companyId(req);
  const db = getDb();
  const {
    bank_account_id = 0, entry_time = "", tx_id = "", status = "deposit",
    amount_in = 0, amount_out = 0, help_amount = 0, trf_amount = 0,
    bank_acc = "", username = "", name = "", c_status = "",
    other_info = "", remark = "", slip_ref,
  } = req.body;
  const amounts = readLedgerAmounts({ amount_in, amount_out, help_amount, trf_amount }, ["amount_in", "amount_out", "help_amount", "trf_amount"]);
  if (!amounts) return res.status(400).json({ error: "金额必须是有效数字" });
  const ledgerStatus = normalizeLedgerStatus(status, amounts);
  if (!isValidStatusValue(ledgerStatus)) return res.status(400).json({ error: "STATUS 格式无效" });
  if (ledgerStatus === ADJUSTMENT_STATUS) return res.status(400).json({ error: ADJUSTMENT_ONLY_VIA_ADJUST });
  if (ledgerStatus === BANK_FEE_STATUS) return res.status(400).json({ error: BANK_FEE_SYSTEM_ONLY });
  // REF：和编辑同一套规矩（deposit 查重，其余选填）。以前这里直接丢掉 slip_ref。
  let slipRef = "";
  try {
    slipRef = resolveLedgerSlipRef(db, cid, { id: 0, tx_id: String(tx_id).trim(), slip_ref: "", status: "" }, {
      status: ledgerStatus,
      raw: slip_ref,
    }) || "";
  } catch (e) {
    return res.status(e.status || 400).json({ error: e.message, code: e.code });
  }
  const finalBankAccountId = ledgerStatus === "redeposit" ? 0 : Number(bank_account_id);
  const finalBankAcc = ledgerStatus === "redeposit" ? "" : String(bank_acc).trim();

  if (finalBankAccountId) {
    const ba = db
      .prepare(`SELECT id FROM bank_accounts WHERE id = ? AND company_id = ? AND ${SQL_OPERATING}`)
      .get(finalBankAccountId, cid);
    if (!ba) return res.status(400).json({ error: "银行账户不属于当前公司，或已封禁 / 已归档" });
  }

  // entry_time 必须规范化成实例时区的墙上时间。所有日界都是在这一列上做字符串前缀
  // 比较，放任客户端写进带 Z 或带偏移的串会同时打穿日报、余额、流水筛选和待审批
  // 计数，而且没有任何报错。调钱路径（bankApply.submitTransfer）本来就这么做，这里
  // 是补缺口不是立新规。给了但无效一律 400 拒绝，不静默强转——照 bankApply 的
  // pendingLedgerEntryTime 已立下的先例。
  const normalizedEntryTime = normalizeSqlDateTime(entry_time);
  if (String(entry_time || "").trim() && !normalizedEntryTime) {
    return res.status(400).json({ error: "入账日期或时间无效" });
  }
  try {
    assertNotSelfCStatus(db, cid, c_status);
  } catch (e) {
    return res.status(e.status || 400).json({ error: e.message });
  }

  const row = runAtomic(db, () => {
    if (c_status) upsertCStatusOptions(db, cid, String(c_status).trim(), null);
    const result = db.prepare(`
      INSERT INTO bank_ledger
        (bank_account_id, company_id, entry_time, tx_id, status, amount_in, amount_out, help_amount, trf_amount, bank_acc, username, name, c_status, other_info, remark, auto_generated${slipRef ? ", slip_ref" : ""})
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0${slipRef ? ", ?" : ""})
    `).run(
      finalBankAccountId, cid,
      normalizedEntryTime || nowSql(),
      String(tx_id).trim(), ledgerStatus, amounts.amount_in, amounts.amount_out,
      amounts.help_amount, amounts.trf_amount,
      finalBankAcc, String(username).trim(), String(name).trim(),
      String(c_status).trim(), String(other_info).trim(), String(remark).trim(),
      ...(slipRef ? [slipRef] : [])
    );
    const saved = db.prepare("SELECT * FROM bank_ledger WHERE id = ?").get(result.lastInsertRowid);
    if (finalBankAccountId) refreshBankBalance(db, finalBankAccountId);
    appendAuditEvent(db, {
      companyId: cid,
      action: "ledger.created",
      source: "user",
      actor: actorFromRequest(req),
      summary: `新增账单流水 #${saved.id}`,
      after: pickFields(saved, LEDGER_FIELDS),
      refs: ledgerRefs(saved),
    });
    return saved;
  });
  notifyIfBankIn(cid, row);
  res.json({ row });
});

// 登记的进账（unclaim + REF）变了：接单区的「已到账」要重画，自动配对也要重看。
function notifyIfBankIn(cid, ...rows) {
  if (rows.some((row) => row && row.slip_ref && isUnclaimStatus(row.status))) notifyPendingChanged(cid, "bank_in");
}

// 这条登记正被一张单认领（盘方回写进行中）：改 / 删都要等它完成。返回错误响应或 null。
function claimInFlight(cid, row) {
  if (!row?.slip_ref || !isUnclaimStatus(row.status)) return null;
  try {
    assertRefNotHeld(cid, row.slip_ref);
    return null;
  } catch (e) {
    return { status: e.status, error: e.message, code: e.code };
  }
}

router.put("/ledger/:id", (req, res) => {
  const cid = companyId(req);
  const id = Number(req.params.id);
  const db = getDb();
  const existing = db.prepare("SELECT * FROM bank_ledger WHERE id = ? AND company_id = ?").get(id, cid);
  if (!existing) return res.status(404).json({ error: "Not found" });
  if (String(existing.status || "").trim().toLowerCase() === ADJUSTMENT_STATUS) {
    return res.status(400).json({ error: "余额校正不能修改；要改请删除后重新校正" });
  }
  if (isBankFeeRow(existing)) return res.status(400).json({ error: BANK_FEE_FOLLOWS_TRANSFER });
  const busy = claimInFlight(cid, existing);
  if (busy) return res.status(busy.status).json({ error: busy.error, code: busy.code });
  // 只在 C STATUS 被改动时校验：库里已有的自指旧行照样能改 OTHER / REMARK。
  if (req.body.c_status !== undefined
    && String(req.body.c_status || "").trim() !== String(existing.c_status || "").trim()) {
    try {
      assertNotSelfCStatus(db, cid, req.body.c_status);
    } catch (e) {
      return res.status(e.status || 400).json({ error: e.message });
    }
  }
  const amountKeys = ["amount_in", "amount_out", "help_amount", "trf_amount"];
  const parsedAmounts = readLedgerAmounts(req.body, amountKeys);
  if (!parsedAmounts) return res.status(400).json({ error: "金额必须是有效数字" });
  Object.assign(req.body, parsedAmounts);
  const nextStatus = req.body.status !== undefined
    ? normalizeLedgerStatus(req.body.status, {
        amount_in: req.body.amount_in ?? existing.amount_in,
        amount_out: req.body.amount_out ?? existing.amount_out,
        help_amount: req.body.help_amount ?? existing.help_amount,
        trf_amount: req.body.trf_amount ?? existing.trf_amount,
      })
    : String(existing.status || "");
  if (req.body.status !== undefined && !isValidStatusValue(nextStatus)) {
    return res.status(400).json({ error: "STATUS 格式无效" });
  }
  if (nextStatus === ADJUSTMENT_STATUS) return res.status(400).json({ error: ADJUSTMENT_ONLY_VIA_ADJUST });
  if (nextStatus === BANK_FEE_STATUS) return res.status(400).json({ error: BANK_FEE_SYSTEM_ONLY });
  // 平台单的 deposit 改成 unclaim 会留下「单已审批、钱却没人认领」：要退回未认领就删掉它（认领来的会自动变回）。
  if (isUnclaimStatus(nextStatus) && !isUnclaimStatus(existing.status) && String(existing.tx_id || "").trim()) {
    return res.status(400).json({ error: "这条流水是平台单入账的，不能直接改成 UNCLAIM；请删除它，单会回到接单区" });
  }
  // 带手续费的转账不能改成不绑户口（REDEP 或解绑）：手续费总要记在某个户口上。要改就删了重录。
  const feeRows = feeRowsFor(db, cid, [existing.id]);
  if (feeRows.length && (nextStatus === "redeposit"
    || (req.body.bank_account_id !== undefined && !Number(req.body.bank_account_id)))) {
    return res.status(400).json({ error: "这笔转账带手续费，不能改成不绑户口；要改请删除后重录" });
  }
  if (nextStatus === "redeposit") {
    req.body.status = "redeposit";
    req.body.bank_account_id = 0;
    req.body.bank_acc = "";
  } else if (req.body.bank_account_id) {
    const ba = db
      .prepare(`SELECT id FROM bank_accounts WHERE id = ? AND company_id = ? AND ${SQL_OPERATING}`)
      .get(Number(req.body.bank_account_id), cid);
    if (!ba) return res.status(400).json({ error: "银行账户不属于当前公司，或已封禁 / 已归档" });
  } else if (req.body.bank_account_id === undefined && existing.bank_account_id) {
    // 前端在「BANK ACC 没动」时不发 bank_account_id（原样保留绑定，封禁户的历史行也能改 OTHER /
    // REMARK）。但归档户的金额不能动：那会让余额在所有视图之外复活，归档闸门挡的正是这个。
    const current = db
      .prepare("SELECT * FROM bank_accounts WHERE id = ? AND company_id = ?")
      .get(existing.bank_account_id, cid);
    const amountChanged = amountKeys.some(
      // OUT 列历史上正负号都存过，按绝对值比，免得只改 OTHER 也被判成改了金额
      (k) => req.body[k] !== undefined
        && Math.round(Math.abs(Number(req.body[k] || 0)) * 100) !== Math.round(Math.abs(Number(existing[k] || 0)) * 100)
    );
    if (current && isArchived(current) && amountChanged) {
      return res.status(409).json({ error: "该渠道已归档，不能修改这行的金额；请先取消归档" });
    }
  }

  // 同 POST /ledger：entry_time 必须是实例时区的墙上时间格式，给了但无效一律 400
  // 拒绝而不是静默强转。显式传空串也算无效——这一列 NOT NULL，清空它没有意义。
  let normalizedEntryTime = "";
  if (req.body.entry_time !== undefined) {
    normalizedEntryTime = normalizeSqlDateTime(req.body.entry_time);
    if (!normalizedEntryTime) return res.status(400).json({ error: "入账日期或时间无效" });
  }

  // 单据 REF（lib/slipRef.js）：规范化、查重；有 REF 的 deposit 不能清空。没动就不写这一栏。
  let slipRef;
  try {
    slipRef = resolveLedgerSlipRef(db, cid, existing, {
      status: req.body.status !== undefined ? nextStatus : existing.status,
      raw: req.body.slip_ref,
    });
  } catch (e) {
    return res.status(e.status || 400).json({ error: e.message, code: e.code });
  }
  delete req.body.slip_ref;
  if (slipRef !== undefined) req.body.slip_ref = slipRef;

  const allowed = [
    "entry_time", "tx_id", "status", "amount_in", "amount_out", "help_amount", "trf_amount",
    "bank_acc", "username", "name", "c_status", "other_info", "remark", "bank_account_id", "slip_ref",
  ];
  const sets = [];
  const vals = [];
  for (const key of allowed) {
    if (req.body[key] !== undefined) {
      sets.push(`${key} = ?`);
      if (key === "entry_time") {
        vals.push(normalizedEntryTime);
      } else if (key === "status") {
        vals.push(normalizeLedgerStatus(req.body.status, {
          amount_in: req.body.amount_in ?? existing.amount_in,
          amount_out: req.body.amount_out ?? existing.amount_out,
          help_amount: req.body.help_amount ?? existing.help_amount,
          trf_amount: req.body.trf_amount ?? existing.trf_amount,
        }));
      } else {
        vals.push(req.body[key]);
      }
    }
  }
  if (!sets.length) return res.status(400).json({ error: "No fields" });
  sets.push("updated_at = datetime('now')");
  vals.push(id, cid);
  const row = runAtomic(db, () => {
    if (req.body.c_status) upsertCStatusOptions(db, cid, String(req.body.c_status).trim(), null);
    db.prepare(`UPDATE bank_ledger SET ${sets.join(", ")} WHERE id = ? AND company_id = ?`).run(...vals);
    const saved = db.prepare("SELECT * FROM bank_ledger WHERE id = ?").get(id);
    // 手续费跟着转账走：户口、BANK ACC、入账时间同步（金额不动，一直是记账时的手续费）。
    if (feeRows.length) {
      db.prepare(
        `UPDATE bank_ledger SET bank_account_id = ?, bank_acc = ?, entry_time = ?, updated_at = datetime('now')
         WHERE company_id = ? AND fee_of_id = ?`
      ).run(saved.bank_account_id, saved.bank_acc || "", saved.entry_time, cid, id);
    }
    refreshBankBalance(db, existing.bank_account_id);
    if (saved.bank_account_id && saved.bank_account_id !== existing.bank_account_id) {
      refreshBankBalance(db, saved.bank_account_id);
    }
    const changes = diffFields(existing, saved, LEDGER_FIELDS.filter((field) => field !== "updated_at"));
    if (changes.changed.length) {
      appendAuditEvent(db, {
        companyId: cid,
        action: "ledger.updated",
        source: "user",
        actor: actorFromRequest(req),
        summary: `修改账单流水 #${id}`, 
        before: changes.before,
        after: changes.after,
        metadata: { changed_fields: changes.changed },
        refs: ledgerRefs(saved),
      });
    }
    return saved;
  });
  notifyIfBankIn(cid, existing, row);
  res.json({ row });
});

router.post("/ledger/deleted/:deletedId/restore", (req, res) => {
  const cid = companyId(req);
  const reason = requestReason(req, res);
  if (reason == null) return;
  const deletedId = Number(req.params.deletedId);
  const db = getDb();
  const deleted = db.prepare("SELECT * FROM bank_ledger_deleted WHERE id = ? AND company_id = ?").get(deletedId, cid);
  if (!deleted) return res.status(404).json({ error: "Deleted ledger not found" });
  const feeBlock = bankFeeRestoreBlock(db, cid, deleted);
  if (feeBlock) return res.status(400).json({ error: feeBlock });
  // 两户互转成对恢复，只恢复一条两户余额就对不上；手续费跟着转账回来（bankApply.deletedRowsToRestore，有测试）。
  const restoreRows = deletedRowsToRestore(db, cid, deleted);
  const adjRestoreBlock = adjustmentRowsGuard(db, req, cid, restoreRows);
  if (adjRestoreBlock) return res.status(adjRestoreBlock.status).json({ error: adjRestoreBlock.error });

  // 恢复流水会刷新目标账户余额。对已归档的账户做这件事，会让它在所有视图之外悄悄带上
  // 余额——归档闸门（bankLifecycle.archiveBlockReason）挡住的正是这条路，这里是另一半。
  for (const row of restoreRows) {
    if (!row.bank_account_id) continue;
    const target = db
      .prepare("SELECT * FROM bank_accounts WHERE id = ? AND company_id = ?")
      .get(row.bank_account_id, cid);
    if (target && isArchived(target)) {
      return res.status(409).json({ error: "该渠道已归档，请先取消归档再恢复流水" });
    }
  }

  // 误审 → 删除 → 重审之后，旧行还躺在回收站里。不拦的话恢复它就是同一平台单记两次。
  // 闸门在 runAtomic 之前，理由同上面的归档闸门（better-sqlite3 同步执行，读写之间插不进别的请求）。
  const conflict = restoreConflictForDeleted(db, deleted);
  if (conflict) {
    return res.status(409).json({
      error: `平台单 ${deleted.tx_id} 已重新入账（流水 #${conflict.id}），恢复会重复入账`,
      conflict_ledger_id: conflict.id,
    });
  }
  // 单据 REF 已被别的单用掉（删了之后同一张单据又入账了一次）：恢复就是同一张单据记两次。
  for (const row of restoreRows) {
    const refConflict = restoreSlipRefConflict(db, row);
    if (refConflict) {
      return res.status(409).json({
        error: `${conflictMessage(row.slip_ref, refConflict)}，不能恢复`,
        code: "SLIP_REF_DUPLICATE",
        conflict_ledger_id: refConflict.id,
      });
    }
  }

  let restoredId = 0;
  let restoredPlatformOrder = false;
  runAtomic(db, () => {
    // 转账原 id → 恢复后的 id（原 id 被占了就是新 id），手续费靠它重新指向。
    const restoredIds = new Map();
    // 把一条已删行塞回 bank_ledger（原 id 还空着就用原 id），并从最近删除里拿掉。
    const insertBack = (deleted) => {
      const exists = db.prepare("SELECT 1 FROM bank_ledger WHERE id = ?").get(deleted.original_id);
      const columns = exists
        ? `(bank_account_id, company_id, entry_time, tx_id, status, amount_in, amount_out,
            help_amount, trf_amount, bank_acc, username, name, c_status, other_info, remark,
            auto_generated, transfer_group_id, created_at, updated_at)`
        : `(id, bank_account_id, company_id, entry_time, tx_id, status, amount_in, amount_out,
            help_amount, trf_amount, bank_acc, username, name, c_status, other_info, remark,
            auto_generated, transfer_group_id, created_at, updated_at)`;
      const values = exists
        ? `?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?`
        : `?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?`;
      const params = exists
        ? [
            deleted.bank_account_id, deleted.company_id, deleted.entry_time, deleted.tx_id, deleted.status,
            deleted.amount_in, deleted.amount_out, deleted.help_amount, deleted.trf_amount,
            deleted.bank_acc, deleted.username, deleted.name, deleted.c_status, deleted.other_info,
            deleted.remark, deleted.auto_generated, deleted.transfer_group_id || "",
            deleted.created_at || "", deleted.updated_at || "",
          ]
        : [
            deleted.original_id, deleted.bank_account_id, deleted.company_id, deleted.entry_time, deleted.tx_id,
            deleted.status, deleted.amount_in, deleted.amount_out, deleted.help_amount, deleted.trf_amount,
            deleted.bank_acc, deleted.username, deleted.name, deleted.c_status, deleted.other_info,
            deleted.remark, deleted.auto_generated, deleted.transfer_group_id || "",
            deleted.created_at || "", deleted.updated_at || "",
          ];
      const result = db.prepare(`INSERT INTO bank_ledger ${columns} VALUES (${values})`).run(...params);
      const newId = exists ? result.lastInsertRowid : deleted.original_id;
      if (deleted.slip_ref) {
        db.prepare("UPDATE bank_ledger SET slip_ref = ? WHERE id = ?").run(deleted.slip_ref, newId);
      }
      if (deleted.claim_entry_time) {
        db.prepare("UPDATE bank_ledger SET claim_entry_time = ? WHERE id = ?").run(deleted.claim_entry_time, newId);
      }
      if (deleted.bank_in_kind || deleted.payer_ref) {
        db.prepare("UPDATE bank_ledger SET bank_in_kind = ?, payer_ref = ? WHERE id = ?").run(deleted.bank_in_kind || "", deleted.payer_ref || "", newId);
      }
      if (Number(deleted.fee_of_id || 0)) {
        const parentId = restoredIds.get(Number(deleted.fee_of_id)) || Number(deleted.fee_of_id);
        db.prepare("UPDATE bank_ledger SET fee_of_id = ? WHERE id = ?").run(parentId, newId);
      }
      db.prepare("DELETE FROM bank_ledger_deleted WHERE id = ? AND company_id = ?").run(deleted.id, cid);
      if (deleted.original_id) restoredIds.set(Number(deleted.original_id), Number(newId));
      return newId;
    };
    const auditRestored = (deleted, id, metadata) => {
      const restored = db.prepare("SELECT * FROM bank_ledger WHERE id = ?").get(id);
      refreshBankBalance(db, deleted.bank_account_id);
      appendAuditEvent(db, {
        companyId: cid,
        action: "ledger.restored",
        source: "user",
        actor: actorFromRequest(req),
        summary: `恢复账单流水 #${id}`,
        reason,
        before: pickFields({ ...deleted, id: deleted.original_id }, LEDGER_FIELDS),
        after: pickFields(restored, LEDGER_FIELDS),
        metadata: { deleted_archive_id: deleted.id, ...metadata },
        refs: ledgerRefs(restored),
      });
    };

    // 两户互转的另一条（没有平台单，不走下面的打回逻辑）。手续费排在后面，等转账都插回再插。
    const isFeeOf = (row) => Number(row.fee_of_id || 0) && row.id !== deleted.id;
    for (const sibling of restoreRows) {
      if (sibling.id === deleted.id || isFeeOf(sibling)) continue;
      auditRestored(sibling, insertBack(sibling), { restored_with_archive_id: deleted.id });
    }

    restoredId = insertBack(deleted);
    for (const fee of restoreRows) {
      if (isFeeOf(fee)) auditRestored(fee, insertBack(fee), { restored_with_archive_id: deleted.id, bank_fee: true });
    }

    // 拆分调钱的批次：一张单本来就可以有几批在账上，按恢复后的已付决定关单还是留在待处理
    // （CONTEXT.md「拆分调钱」），不走下面「没有别的流水才打回」的老路。
    if (splitPendingForRow(db, deleted)) {
      const settled = settleSplitPendingAfterRestore(db, cid, deleted.tx_id, actor(req), deleted.entry_time);
      restoredPlatformOrder = settled === "approved";
      auditRestored(deleted, restoredId, { restored_platform_order: restoredPlatformOrder, split_pending_state: settled });
      return;
    }

    const txType = platformTxTypeForLedger(db, deleted);
    const hasDeletedSibling = deleted.transfer_group_id
      ? db
          .prepare(
            `SELECT 1 FROM bank_ledger_deleted
             WHERE company_id = ? AND transfer_group_id = ? LIMIT 1`
          )
          .get(cid, deleted.transfer_group_id)
      : null;
    const reopenOpts = { excludeLedgerId: restoredId, excludeGroupId: deleted.transfer_group_id };
    if (txType && !hasDeletedSibling && reopenPendingForLedger(db, deleted, reopenOpts)) {
      const bank = deleted.transfer_group_id
        ? db
            .prepare(
              `SELECT bank_account_id FROM bank_ledger
               WHERE company_id = ? AND transfer_group_id = ? AND bank_account_id > 0
               ORDER BY id ASC LIMIT 1`
            )
            .get(cid, deleted.transfer_group_id)
        : null;
      const bankId = Number(bank?.bank_account_id || deleted.bank_account_id || 0);
      const pending = db
        .prepare("SELECT amount FROM bank_tx_pending WHERE company_id = ? AND tx_id = ?")
        .get(cid, deleted.tx_id);
      db.prepare(
        `UPDATE bank_tx_pending
         SET state='approved', bank_account_id=?, approve_mode='restored', c_status=?,
             approved_entry_time=?, approved_at=datetime('now'), approved_by=?,
             decided_at=datetime('now'), decided_by=?
         WHERE company_id=? AND tx_id=?`
      ).run(
        bankId,
        deleted.c_status || "",
        deleted.entry_time || "",
        actor(req),
        actor(req),
        cid,
        deleted.tx_id
      );
      db.prepare(
        `INSERT OR REPLACE INTO bank_balance_log (bank_account_id, tx_id, amount)
         VALUES (?, ?, ?)`
      ).run(bankId, deleted.tx_id, Number(pending?.amount || deleted.amount_in || deleted.amount_out || 0));
      restoredPlatformOrder = true;
    }
    auditRestored(deleted, restoredId, { restored_platform_order: restoredPlatformOrder });
  });

  const row = db.prepare("SELECT * FROM bank_ledger WHERE id = ?").get(restoredId);
  notifyIfBankIn(cid, row);
  res.json({ ok: true, row, restored_platform_order: restoredPlatformOrder });
});

// 员工删过它的入账 = 有人看过、不认：这张单不再自动审批（services/autoClaim.js），要审由人点。
function blockAutoClaim(db, cid, txId) {
  db.prepare("UPDATE bank_tx_pending SET auto_claim_blocked = 1 WHERE company_id = ? AND tx_id = ?").run(cid, String(txId || ""));
}

router.delete("/ledger/:id", (req, res) => {
  const cid = companyId(req);
  const reason = requestReason(req, res);
  if (reason == null) return;
  const id = Number(req.params.id);
  const db = getDb();
  const existing = db.prepare("SELECT * FROM bank_ledger WHERE id = ? AND company_id = ?").get(id, cid);
  if (!existing) return res.status(404).json({ error: "Not found" });
  // 手续费不能单独删：它那笔转账还在账上就 400（删那笔转账会连它一起删）。转账已经不在的孤儿手续费可以删。
  if (isBankFeeRow(existing) && Number(existing.fee_of_id || 0)
    && db.prepare("SELECT 1 FROM bank_ledger WHERE id = ? AND company_id = ?").get(Number(existing.fee_of_id), cid)) {
    return res.status(400).json({ error: BANK_FEE_FOLLOWS_TRANSFER });
  }
  const busy = claimInFlight(cid, existing);
  if (busy) return res.status(busy.status).json({ error: busy.error, code: busy.code });
  // 认领登记过的进账转来的 deposit：钱还在户口里，删它 = 撤回认领，变回 unclaim、单回接单区（lib/bankIns.js）。
  if (isClaimedDeposit(existing)) {
    const undone = runAtomic(db, () => {
      const row = revertDepositToUnclaim(db, existing);
      const reopened = reopenPendingForLedger(db, existing);
      if (reopened) blockAutoClaim(db, cid, existing.tx_id);
      appendAuditEvent(db, {
        companyId: cid,
        action: "ledger.claim_reverted",
        source: "user",
        actor: actorFromRequest(req),
        summary: `撤回认领 #${existing.id}，变回 UNCLAIM${existing.tx_id ? `（平台单 ${existing.tx_id}）` : ""}`,
        reason,
        before: pickFields(existing, LEDGER_FIELDS),
        after: pickFields(row, LEDGER_FIELDS),
        metadata: { reopened_pending: reopened },
        refs: ledgerRefs(existing),
      });
      return { row, reopened };
    });
    notifyPendingChanged(cid, "bank_in");
    return res.json({ ok: true, reverted_to_unclaim: true, row: undone.row, deletedIds: [], reopened: undone.reopened });
  }
  // 审批组整组删、两户互转两条一起删，规则在 bankApply.ledgerRowsToDelete（有测试）。
  const rowsToDelete = ledgerRowsToDelete(db, cid, existing);
  const adjDeleteBlock = adjustmentRowsGuard(db, req, cid, rowsToDelete);
  if (adjDeleteBlock) return res.status(adjDeleteBlock.status).json({ error: adjDeleteBlock.error });
  // 从手续费那行点删除 = 删它那笔转账；打回平台单要按那笔转账判断（手续费不挂平台单号）。
  const primary = Number(existing.fee_of_id || 0)
    ? rowsToDelete.find((row) => row.id === Number(existing.fee_of_id)) || existing
    : existing;
  const result = runAtomic(db, () => {
    const archivedIds = rowsToDelete.map((row) => archiveDeletedLedger(db, row, actor(req)));
    const deleteStmt = db.prepare("DELETE FROM bank_ledger WHERE id = ? AND company_id = ?");
    rowsToDelete.forEach((row) => deleteStmt.run(row.id, cid));
    const reopened = reopenPendingForLedger(db, primary);
    if (reopened) blockAutoClaim(db, cid, primary.tx_id);
    for (const row of rowsToDelete) refreshBankBalance(db, row.bank_account_id);
    appendAuditEvent(db, {
      companyId: cid,
      action: "ledger.deleted",
      source: "user",
      actor: actorFromRequest(req),
      summary: rowsToDelete.length > 1
        ? (primary.transfer_group_id
          ? `删除流水组 ${primary.transfer_group_id}（${rowsToDelete.length} 条）`
          : `删除账单流水 #${primary.id}（含手续费，${rowsToDelete.length} 条）`)
        : `删除账单流水 #${existing.id}`,
      reason,
      before: rowsToDelete.map((row) => pickFields(row, LEDGER_FIELDS)),
      after: null,
      metadata: { archived_ids: archivedIds, reopened_pending: reopened },
      refs: rowsToDelete.flatMap((row) => ledgerRefs(row)),
    });
    return { archivedIds, reopened };
  });
  notifyIfBankIn(cid, ...rowsToDelete);
  res.json({ ok: true, deletedId: result.archivedIds[0], deletedIds: result.archivedIds, reopened: result.reopened });
});

// 银行申诉导出：这个户口全部客户入账（规则见 lib/appealExport.js）。
router.get("/:id/appeal-deposits", (req, res) => {
  const rows = appealDeposits(getDb(), companyId(req), Number(req.params.id));
  if (!rows) return res.status(404).json({ error: "Not found" });
  res.json({ rows });
});

router.get("/:id/recent-transactions", (req, res) => {
  const cid = companyId(req);
  const id = Number(req.params.id);
  const db = getDb();
  const existing = db.prepare("SELECT id FROM bank_accounts WHERE id = ? AND company_id = ?").get(id, cid);
  if (!existing) return res.status(404).json({ error: "Not found" });
  const recentIn = db.prepare(`
    SELECT entry_time, tx_id, status, amount_in, trf_amount, username, name, c_status, remark
    FROM bank_ledger WHERE bank_account_id = ? AND (amount_in > 0 OR trf_amount > 0)
    ORDER BY entry_time DESC, id DESC LIMIT 10
  `).all(id);
  const recentOut = db.prepare(`
    SELECT entry_time, tx_id, status, amount_out, help_amount, username, name, c_status, remark
    FROM bank_ledger WHERE bank_account_id = ? AND (amount_out > 0 OR help_amount > 0)
    ORDER BY entry_time DESC, id DESC LIMIT 10
  `).all(id);
  res.json({ recentIn, recentOut });
});

router.get("/:id/events", (req, res) => {
  const cid = companyId(req);
  const id = Number(req.params.id);
  const db = getDb();
  const existing = db.prepare("SELECT id FROM bank_accounts WHERE id = ? AND company_id = ?").get(id, cid);
  if (!existing) return res.status(404).json({ error: "Not found" });
  const rows = db
    .prepare(
      "SELECT * FROM bank_account_events WHERE company_id = ? AND bank_account_id = ? ORDER BY created_at DESC, id DESC"
    )
    .all(cid, id);
  res.json({ rows });
});

// 物理删除账户。前端不提供入口——UI 上的退役路径是 封禁 → 归档，历史流水全部留着。
// 这个路由只是 admin 的逃生口（删掉建错了、一笔流水都没走过的账户）。
//
// 为什么必须挡住「有流水的账户」：bank_ledger 等几张表**没有外键约束**，删掉账户之后
// 那些流水行就成了孤儿——computeBankDailyReport 的 bankMap.get() 会漏掉它们的明细，
// 但 totals.total_in / total_out 仍然把它们加进去，于是明细与总额永久对不上；而
// balanceFromLedger(那个已消失的 id) 还能把钱算出来，只是再没有任何视图会显示。
router.delete("/:id", requireAdmin, (req, res) => {
  const cid = companyId(req);
  const reason = requestReason(req, res);
  if (reason == null) return;
  const id = Number(req.params.id);
  const db = getDb();
  const existing = db.prepare("SELECT * FROM bank_accounts WHERE id = ? AND company_id = ?").get(id, cid);
  if (!existing) return res.status(404).json({ error: "Not found" });

  const used =
    Number(
      db.prepare("SELECT COUNT(*) AS n FROM bank_ledger WHERE company_id = ? AND bank_account_id = ?")
        .get(cid, id)?.n || 0
    ) +
    Number(
      db.prepare("SELECT COUNT(*) AS n FROM bank_ledger_deleted WHERE company_id = ? AND bank_account_id = ?")
        .get(cid, id)?.n || 0
    ) +
    // bank_balance_log 没有 company_id 这一列（schema.sql:129-136），只能按账户 id 查。
    Number(
      db.prepare("SELECT COUNT(*) AS n FROM bank_balance_log WHERE bank_account_id = ?").get(id)?.n || 0
    );
  if (used > 0) {
    return res.status(409).json({
      error: `该渠道已有 ${used} 条流水记录，不能删除；请改用封禁 → 归档`,
    });
  }

  runAtomic(db, () => {
    db.prepare("DELETE FROM bank_accounts WHERE id = ? AND company_id = ?").run(id, cid);
    appendAuditEvent(db, {
      companyId: cid,
      action: "bank_account.deleted",
      source: "user",
      actor: actorFromRequest(req),
      summary: `删除银行账户 #${id}`,
      reason,
      before: pickFields(existing, BANK_ACCOUNT_FIELDS),
      after: null,
      refs: [{ type: "bank_account", id }],
    });
  });
  res.json({ ok: true });
});

module.exports = router;
module.exports.enqueuePendingTx = enqueuePendingTx;
module.exports.bankAccLabel = bankAccLabel;
