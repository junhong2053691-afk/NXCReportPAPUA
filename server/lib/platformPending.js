"use strict";

// 平台待审单直连（PAPUA，2026-11-18）。盘方文档 https://bapidoc.k3o58k.com/
//
// 公司开了 companies.platform_writeback 之后：
//   1. 接单线（scheduler 每 1 秒，sync.js 的 runPendingIntake → syncPlatformPending，2026-12-02 起
//      不再挂在快线后面）拉 status=PENDING 的 DEPOSIT / WITHDRAW，客户一建单
//      就进接单区，不用等盘方后台有人审完（外部 API 不传 status 时只回 COMPLETED）；
//   2. 员工在接单区审批一张「平台待审」的单时，先调盘方 /transactions/update 标 COMPLETED，
//      盘方确认之后才写本地账（routes/banks.js）。
// 关着时一切照旧：只拉 COMPLETED、审批不碰盘方。
//
// 铁律：
// - **网络请求绝不在事务里发**。这里的 HTTP 都在 runAtomic 之外，写库的部分是同步的小事务。
// - **结果不明就先查，绝不盲目当成功或失败**。/transactions/update 超时、回包丢了，请求可能已经生效；
//   按单号查一次平台状态再决定。盘方「已处理的单不能再改」，所以重试不会重复加钱。
// - **盘方确认完成之前，本地一分钱不入账**。反过来的顺序会出现「本地记了钱、盘方没给会员上分」。

const { apiCallOnce } = require("../services/platform");
const { todayKey, shiftDateKey } = require("./dates");
const { notifyPendingChanged } = require("./pendingEvents");
const { cachedStmt } = require("./stmtCache");
const { PENDING_FIELDS, appendAuditEvent, pendingRefs, pickFields, runAtomic, systemActor } = require("./auditLog");

const PLATFORM_CLOSED = new Set(["REJECTED", "CANCELLED"]);
// 盘方上还没结果的单。PROCESSING 文档没写，实测是盘方后台有人点开这张单时的状态（2026-11-23：
// 待审 → PROCESSING → 驳回）。它和 PENDING 一样：审批 / 驳回都要先回写盘方，补查时也要继续查。
const PLATFORM_OPEN = new Set(["PENDING", "PROCESSING"]);
const CLOSED_LABEL = { REJECTED: "驳回", CANCELLED: "取消" };
const TX_MODULE = "/transactions/getAllTransactions";
const UPDATE_MODULE = "/transactions/update";
// 一轮快线最多补查几张「不再是待审」的单，挡住异常情况下一轮打几十个请求。
const MAX_STATUS_CHECKS_PER_TICK = 10;
// 同一张单两次补查之间至少隔这么久（查不到的单不会每 6 秒查一次）。
const STATUS_RECHECK_MS = 60 * 1000;
// 下单时间早于快线 PENDING 拉取窗口（昨天 00:00）的单：它们本来就不会出现在列表里，
// 「不见了」不代表状态变了，隔久一点再查，别让一堆陈年待审单每分钟拖慢快线。
const STALE_RECHECK_MS = 10 * 60 * 1000;

const lastStatusCheck = new Map(); // `${companyId}:${txId}` -> ms
const inflight = new Set(); // `${companyId}:${txId}`，正在回写盘方的单

function normalizePlatformStatus(value) {
  return String(value || "").trim().toUpperCase();
}

function httpError(message, status) {
  return Object.assign(new Error(message), { status });
}

function isWritebackEnabled(db, companyId) {
  const row = cachedStmt(db, "SELECT platform_writeback FROM companies WHERE id = ?").get(companyId);
  return Boolean(row && Number(row.platform_writeback));
}

/** 这张单审批时要不要先回写盘方：开关开着，且盘方那边它还是待审。 */
function needsPlatformWriteback(db, companyId, pending) {
  return PLATFORM_OPEN.has(normalizePlatformStatus(pending?.platform_status)) && isWritebackEnabled(db, companyId);
}

/** 盘方上已经驳回 / 取消的单：任何时候都不许按「到账 / 已付」审批。 */
function platformClosedProblem(pending) {
  const st = normalizePlatformStatus(pending?.platform_status);
  if (!PLATFORM_CLOSED.has(st)) return "";
  return `平台上这张单已被${CLOSED_LABEL[st]}，不能审批；请点「驳回」关掉它`;
}

/**
 * 审批 / 结单前的平台侧拦截，返回问题描述或空串：
 * - 盘方已驳回 / 取消（见 platformClosedProblem）；
 * - 盘方还是待审、但这家公司已经把直连关了：只记本地账会让盘方那边一直待审（充值的会员拿不到分、
 *   提现可能被驳回退款），所以拦下，让人先去盘方后台处理，等它变成已完成再来审批。
 * opts.allowClosed：按已付结单时传 true——钱已经付出去一部分，盘方驳回了本地账也必须能关掉。
 */
function platformApprovalProblem(db, companyId, pending, opts = {}) {
  if (!opts.allowClosed) {
    const closed = platformClosedProblem(pending);
    if (closed) return closed;
  }
  if (PLATFORM_OPEN.has(normalizePlatformStatus(pending?.platform_status)) && !isWritebackEnabled(db, companyId)) {
    return "这张单在平台上还是待审，而这家公司的「平台待审单直连」已关闭：请先在盘方后台审批，等它变成已完成再在这里审批";
  }
  return "";
}

/** 这张单是不是正在回写盘方（审批 / 驳回 / 删除要等它结束，否则盘方上了分、本地却被关掉）。 */
function isPlatformWritebackInflight(companyId, txId) {
  return inflight.has(`${companyId}:${txId}`);
}

/**
 * 按单号查平台状态用的日期窗口。盘方不传 userId 时窗口不能超过 31 天，不传日期就只查当天——
 * 所以从平台单日期前一天查到今天，最远 30 天。
 */
function statusQueryWindow(txTime, nowKey = todayKey()) {
  const txDay = String(txTime || "").slice(0, 10);
  let start = /^\d{4}-\d{2}-\d{2}$/.test(txDay) ? shiftDateKey(txDay, -1) : shiftDateKey(nowKey, -1);
  const floor = shiftDateKey(nowKey, -30);
  if (start < floor) start = floor;
  if (start > nowKey) start = nowKey;
  return { sDate: `${start} 00:00:00`, eDate: `${nowKey} 23:59:59` };
}

/**
 * 查一张单在平台上的当前状态。返回 { ok: true, status }（查不到时 status = ""），
 * 或 { ok: false, kind, message }（请求本身失败）。
 */
async function fetchPlatformTxStatus(companyId, txId, txTime) {
  const { sDate, eDate } = statusQueryWindow(txTime);
  const r = await apiCallOnce(
    TX_MODULE,
    { transactionId: txId, status: "ANY", sDate, eDate },
    companyId,
    { timeoutMs: 15000 }
  );
  if (!r.ok) return { ok: false, kind: r.kind, message: r.message };
  const rows = (r.data && (r.data.transactions || r.data.list || r.data.records)) || [];
  const hit = rows.find((t) => String(t.id || t.transactionId || t.txId || "") === String(txId));
  return { ok: true, status: hit ? normalizePlatformStatus(hit.status) : "" };
}

/**
 * 记下平台状态。盘方已驳回 / 取消、本地还在待处理且没付过钱的单，系统自动跳过：进「已跳过」，
 * 当天可恢复，过了午夜照常过期（和员工手动跳过同一条路）。付过钱的单不动——那要人来结单。
 */
function applyPlatformStatus(db, companyId, txId, status) {
  const st = normalizePlatformStatus(status);
  if (!st) return null;
  if (st === "COMPLETED") {
    // 之前在接单区被跳过 / 过期 / 删掉、后来在盘方完成的单放回待处理（bankApply 里有详细理由）。
    // 延迟 require：bankApply 体量大，这里只在这一步用到它。
    const reopened = require("./bankApply").reopenPlatformCompletedPending(db, companyId, txId);
    if (reopened) {
      notifyPendingChanged(companyId, "status");
      return reopened;
    }
  }
  const row = db.prepare("SELECT * FROM bank_tx_pending WHERE company_id = ? AND tx_id = ?").get(companyId, txId);
  if (!row) return null;
  const autoSkip = PLATFORM_CLOSED.has(st) && row.state === "pending" && paidCents(db, companyId, row) === 0;
  if (row.platform_status === st && !autoSkip) return row;
  notifyPendingChanged(companyId, "status"); // 接单区推送（lib/pendingEvents.js）；回滚了也只是让页面白看一眼
  return runAtomic(db, () => {
    if (autoSkip) {
      db.prepare(
        `UPDATE bank_tx_pending SET platform_status = ?, state = 'skipped', decided_at = datetime('now'), decided_by = ?
         WHERE id = ? AND state = 'pending'`
      ).run(st, "平台同步", row.id);
      const saved = db.prepare("SELECT * FROM bank_tx_pending WHERE id = ?").get(row.id);
      appendAuditEvent(db, {
        companyId,
        action: "pending.skipped",
        source: "system",
        actor: systemActor("平台待审单同步"),
        summary: `平台单 ${row.tx_id} 在平台上已被${CLOSED_LABEL[st]}，自动跳过`,
        reason: `平台状态 ${st}`,
        before: pickFields(row, PENDING_FIELDS),
        after: pickFields(saved, PENDING_FIELDS),
        metadata: { automatic: true, platform_status: st },
        refs: pendingRefs(saved),
        dedupeKey: `system:platform_closed:${row.id}:${st}`,
      });
      return saved;
    }
    db.prepare("UPDATE bank_tx_pending SET platform_status = ? WHERE id = ?").run(st, row.id);
    return db.prepare("SELECT * FROM bank_tx_pending WHERE id = ?").get(row.id);
  });
}

function paidCents(db, companyId, row) {
  if (String(row.tx_type || "").toUpperCase() !== "WITHDRAW") return 0;
  const r = db
    .prepare(
      `SELECT COALESCE(SUM(amount_out + help_amount), 0) AS paid FROM bank_ledger
       WHERE company_id = ? AND tx_id = ? AND LOWER(TRIM(status)) = 'withdraw'`
    )
    .get(companyId, row.tx_id);
  return Math.round(Number(r?.paid || 0) * 100);
}

/**
 * 把一张平台待审单在盘方标成 COMPLETED。成功（或核实已完成）返回 { status: "COMPLETED", via }；
 * 否则抛带 status 的错误，本地什么都不写。调用方在盘方确认之后才写本地账。
 * opts.slips：提现付款回单（lib/payoutSlips.js 整理过的 [{ buf, type, name }]），和 BO 一样
 * 随这一次 update 以 `slip[]` 发出——盘方「已处理的单不能再改」，事后补不了。
 */
async function completeOnPlatform(db, companyId, pending, actorName, opts = {}) {
  const key = `${companyId}:${pending.tx_id}`;
  if (inflight.has(key)) throw httpError("这张单正在提交到平台，请稍候再看", 409);
  inflight.add(key);
  try {
    const remarks = `NXC Report${actorName ? " " + actorName : ""}`.slice(0, 100);
    const files = (opts.slips || []).map((s) => ({ field: "slip[]", buf: s.buf, type: s.type, name: s.name }));
    const r = await apiCallOnce(
      UPDATE_MODULE,
      { id: pending.tx_id, status: "COMPLETED", remarks },
      companyId,
      // 带图上传给长一点；仍只打一次。
      { timeoutMs: files.length ? 60000 : 20000, files }
    );
    if (r.ok) {
      applyPlatformStatus(db, companyId, pending.tx_id, "COMPLETED");
      return { status: "COMPLETED", via: "update" };
    }
    if (r.kind === "denied") {
      throw httpError(
        `平台拒绝了审批请求（${r.message}）。本地没有入账。请检查凭证、IP 白名单，以及 API Key 有没有勾 /transactions/update`,
        502
      );
    }
    // 盘方回了错误（比如「已处理」）或结果不明：按单号查一次真实状态再决定。
    const q = await fetchPlatformTxStatus(companyId, pending.tx_id, pending.tx_time);
    if (q.ok && q.status === "COMPLETED") {
      applyPlatformStatus(db, companyId, pending.tx_id, "COMPLETED");
      return { status: "COMPLETED", via: "verified" };
    }
    if (q.ok && PLATFORM_CLOSED.has(q.status)) {
      applyPlatformStatus(db, companyId, pending.tx_id, q.status);
      throw httpError(`平台上这张单已被${CLOSED_LABEL[q.status]}，不能审批。本地没有入账`, 409);
    }
    const why = r.kind === "unknown" ? `平台没有回应（${r.message}）` : `平台拒绝：${r.message}`;
    if (q.ok && PLATFORM_OPEN.has(q.status)) {
      throw httpError(`${why}。平台上这张单还没处理，本地没有入账，可以重试`, 502);
    }
    // platformUnknown：可能已经在盘方完成了，占位先别放（lib/approvalHolds.js）。
    throw Object.assign(
      httpError(`${why}，也查不到这张单在平台上的最新状态。本地没有入账；稍后重试即可，盘方不会重复处理同一张单`, 502),
      { platformUnknown: true }
    );
  } finally {
    inflight.delete(key);
  }
}

/**
 * 把一张平台待审单在盘方驳回（接单区「驳回」，2026-11-23 用户要求：PAPUA 只有审批 / 驳回两个动作，
 * 按哪个盘方就跟着哪个）。成功（或核实已驳回 / 已取消）返回 { status, via }；否则抛带 status 的错误，
 * 本地什么都不写。**这里不写库**：本地状态由调用方的 rejectPendingTx 一次写成 rejected，
 * 交给 applyPlatformStatus 会先被自动跳过成 skipped。
 */
async function rejectOnPlatform(companyId, pending, actorName, reason) {
  const key = `${companyId}:${pending.tx_id}`;
  if (inflight.has(key)) throw httpError("这张单正在提交到平台，请稍候再看", 409);
  inflight.add(key);
  try {
    const note = String(reason || "").trim();
    const remarks = `NXC Report${actorName ? " " + actorName : ""}${note ? ": " + note : ""}`.slice(0, 100);
    const r = await apiCallOnce(
      UPDATE_MODULE,
      { id: pending.tx_id, status: "REJECTED", remarks },
      companyId,
      { timeoutMs: 20000 }
    );
    if (r.ok) return { status: "REJECTED", via: "update" };
    if (r.kind === "denied") {
      throw httpError(
        `平台拒绝了驳回请求（${r.message}）。本地没有改动。请检查凭证、IP 白名单，以及 API Key 有没有勾 /transactions/update`,
        502
      );
    }
    const q = await fetchPlatformTxStatus(companyId, pending.tx_id, pending.tx_time);
    if (q.ok && PLATFORM_CLOSED.has(q.status)) return { status: q.status, via: "verified" };
    if (q.ok && q.status === "COMPLETED") {
      throw httpError("平台上这张单已经完成（会员已上分 / 已出款），不能驳回；请审批入账", 409);
    }
    const why = r.kind === "unknown" ? `平台没有回应（${r.message}）` : `平台拒绝：${r.message}`;
    if (q.ok && PLATFORM_OPEN.has(q.status)) {
      throw httpError(`${why}。平台上这张单还没处理，本地没有改动，可以重试`, 502);
    }
    throw httpError(`${why}，也查不到这张单在平台上的最新状态。本地没有改动；稍后重试即可`, 502);
  } finally {
    inflight.delete(key);
  }
}

/**
 * 快线拉完 PENDING 之后：本地还标着「平台待审」、但这一轮已经不在平台待审列表里的单，
 * 按单号补查真实状态（被盘方后台审掉 / 驳回 / 客户取消）。每轮最多查 MAX_STATUS_CHECKS_PER_TICK 张，
 * 同一张单至少隔 STATUS_RECHECK_MS 才再查。只在这一轮 PENDING 列表拉完整时调用。
 */
async function reconcileVanishedPending(db, companyId, seenPendingIds, nowMs = Date.now()) {
  const seen = new Set([...seenPendingIds].map(String));
  const windowStart = shiftDateKey(todayKey(), -1); // 与 sync.js 的 PENDING 拉取窗口同一个起点
  const rows = db
    .prepare(
      `SELECT * FROM bank_tx_pending
       WHERE company_id = ? AND platform_status IN ('PENDING', 'PROCESSING') AND state IN ('pending', 'skipped', 'rejected')
       ORDER BY id ASC`
    )
    .all(companyId)
    .filter((row) => !seen.has(String(row.tx_id)));
  let checked = 0;
  const changed = [];
  for (const row of rows) {
    if (checked >= MAX_STATUS_CHECKS_PER_TICK) break;
    const key = `${companyId}:${row.tx_id}`;
    const stale = String(row.tx_time || "").slice(0, 10) < windowStart;
    if (nowMs - (lastStatusCheck.get(key) || 0) < (stale ? STALE_RECHECK_MS : STATUS_RECHECK_MS)) continue;
    lastStatusCheck.set(key, nowMs);
    checked += 1;
    const q = await fetchPlatformTxStatus(companyId, row.tx_id, row.tx_time);
    if (!q.ok) {
      if (q.kind === "denied") break; // 凭证 / 白名单坏了，这一轮别再打
      continue;
    }
    if (!q.status || q.status === normalizePlatformStatus(row.platform_status)) continue;
    applyPlatformStatus(db, companyId, row.tx_id, q.status);
    changed.push({ tx_id: row.tx_id, status: q.status });
  }
  return { checked, changed };
}

/**
 * 直连开着时，盘方已完成（会员已上分 / 已出款）的单不许在接单区驳回 / 跳过（2026-12-10 用户定）：
 * 只记本地会留下「盘方有、账上没有」——极限压测里盘方后台先审完、员工再点驳回就是这样漏的。
 * 回写路径早就这么拦（rejectOnPlatform 查到 COMPLETED 回 409），这里把「本地已经知道盘方完成」的那条路也拦上。
 * 直连关着时队里的单本来全是已完成，不处理是员工的决定，照旧放行。返回要拦的原因，或 null。
 */
function platformCompletedCloseProblem(db, companyId, pending) {
  if (!isWritebackEnabled(db, companyId)) return null;
  if (normalizePlatformStatus(pending?.platform_status) !== "COMPLETED") return null;
  const isDep = String(pending?.tx_type || "").toUpperCase() === "DEPOSIT";
  return isDep
    ? "平台上这张单已经完成（会员已上分），不能驳回；请审批入账（没有真钱进来就选 REDEP）"
    : "平台上这张单已经完成（已出款），不能驳回；请审批入账";
}

function resetPlatformPendingState() {
  lastStatusCheck.clear();
  inflight.clear();
}

module.exports = {
  PLATFORM_CLOSED,
  PLATFORM_OPEN,
  platformCompletedCloseProblem,
  rejectOnPlatform,
  normalizePlatformStatus,
  isWritebackEnabled,
  needsPlatformWriteback,
  platformClosedProblem,
  platformApprovalProblem,
  isPlatformWritebackInflight,
  statusQueryWindow,
  fetchPlatformTxStatus,
  applyPlatformStatus,
  completeOnPlatform,
  reconcileVanishedPending,
  resetPlatformPendingState,
};
