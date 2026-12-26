// 进账登记（CONTEXT.md「进账登记」，2026-12-25 用户定）。
//
// 银行每进一笔钱，员工就把「户口 + REF + 金额」登记成一条 unclaim 流水。它就是「银行 REF 库」，不另建表：
//   - 登记（registerBankIns）：马上进余额与 DEPOSIT（unclaim 现有口径）；同公司同一个 REF 只能登记一次；
//   - 认领（convertUnclaimToDeposit）：充值单按 REF 配到它，审批时**同一行就地转成 deposit**——
//     钱从头到尾只有一行，不会记两次，也不用员工回头删 unclaim；
//   - 撤回（revertDepositToUnclaim）：删掉认领来的 deposit = 变回 unclaim，钱还在户口里，只是不知道是谁的。
// 配对的判断（金额、户口、重复登记）在 lib/slipRef.js 的 claimForPending / assertClaimMatches。
// 这里只读写库，不发网络请求；convert / revert 由调用方包在事务里。

const { refreshBankBalance } = require("./bankReport");
const { cachedStmt } = require("./stmtCache");
const { SQL_OPERATING } = require("./bankLifecycle");
const { formatWallClock, todayKey } = require("./dates");
const { cleanLedgerName } = require("./displayName");
const { notifyPendingChanged } = require("./pendingEvents");
const { LEDGER_FIELDS, appendAuditEvent, ledgerRefs, pickFields, runAtomic } = require("./auditLog");
const {
  normalizeSlipRef, bankInRefProblem, findSlipRefConflict, isUnclaimStatus, assertRefNotHeld,
  WALLET_KIND, isWalletSlipRef, walletClaimsFor,
} = require("./slipRef");

const BANK_IN_REGISTERED = "bank_in.registered";
const MAX_ROWS = 200;
const FUTURE_SLACK_MS = 5 * 60 * 1000; // 与审批入账时间同一个余量（bankApply.FUTURE_ENTRY_SLACK_MS）
const LIST_LIMIT = 500;

function httpError(status, message, extra = {}) {
  return Object.assign(new Error(message), { status, ...extra });
}

// 金额：正数、最多两位小数。返回分，不合格返回 0。
function amountCents(raw) {
  const text = String(raw ?? "").replace(/,/g, "").trim();
  if (!/^\d+(\.\d{1,2})?$/.test(text)) return 0;
  return Math.round(Number(text) * 100);
}

const money = (cents) => (cents / 100).toFixed(2);

/**
 * 批量登记进账。input = { bank_account_id, entry_time?, rows: [{ slip_ref, amount, wallet? }] }。
 * wallet = 钱包进账（Wantok Wallet）：REF 不限格式，来单按金额 + 收款账号配（lib/slipRef.js 的 walletClaimsFor）。
 * 逐行处理、互不连累，返回 { bank_acc, results: [{ index, slip_ref, amount, status, message, mismatch, ledger_id, pending_tx }] }：
 *   registered 已登记 / duplicate 已经登记过 / already_in 这个 REF 已审批入账 / invalid 没登记（message 说原因）。
 *   mismatch = 重复的那条和这次贴的金额或户口不同（两边总有一边打错了，页面标红）。
 *   pending_tx = 接单区里正等着这笔钱的单。
 * 封禁户口也能登记（突然被封时漏登的钱，之后客人来认领才配得上）；归档的不行。
 */
function registerBankIns(db, companyId, input, actor) {
  const { insertLedger, bankAccLabel, normalizeSqlDateTime, nowSql } = require("./bankApply");
  const body = input || {};
  const bank = db
    .prepare(`SELECT * FROM bank_accounts WHERE id = ? AND company_id = ? AND (${SQL_OPERATING} OR lifecycle_status = 'banned')`)
    .get(Number(body.bank_account_id || 0), companyId);
  if (!bank) throw httpError(400, "请选择进账的户口（已归档的不行）");
  const requested = String(body.entry_time || "").trim();
  const entryTime = requested ? normalizeSqlDateTime(requested) : nowSql();
  if (!entryTime) throw httpError(400, "到账日期或时间无效");
  if (entryTime > formatWallClock(new Date(Date.now() + FUTURE_SLACK_MS).toISOString())) {
    throw httpError(400, "到账时间不能晚于现在");
  }
  const rows = Array.isArray(body.rows) ? body.rows : [];
  if (!rows.length) throw httpError(400, "请至少填一笔进账");
  if (rows.length > MAX_ROWS) throw httpError(400, `一次最多登记 ${MAX_ROWS} 笔`);

  const label = bankAccLabel(bank);
  const waiting = db.prepare(
    `SELECT tx_id FROM bank_tx_pending
     WHERE company_id = ? AND state = 'pending' AND tx_type = 'DEPOSIT' AND slip_ref = ? ORDER BY id ASC LIMIT 1`
  );
  // 正在等这笔钱的钱包单：按金额 + 账号找，不看 REF。
  const waitingWallet = (ledger) =>
    db.prepare(
      `SELECT tx_id, tx_type, amount, slip_ref, ocr_account FROM bank_tx_pending
       WHERE company_id = ? AND state = 'pending' AND tx_type = 'DEPOSIT' AND LENGTH(slip_ref) = 32 ORDER BY id ASC`
    ).all(companyId).find((p) => isWalletSlipRef(p.slip_ref)
      && walletClaimsFor([{ ...ledger, account_number: bank.account_number }], p, p.slip_ref).length);
  const results = runAtomic(db, () => {
    const saved = [];
    const out = rows.map((raw, index) => {
      const ref = normalizeSlipRef(raw?.slip_ref);
      const cents = amountCents(raw?.amount);
      const row = { index, slip_ref: ref, amount: cents / 100, status: "invalid", message: "", mismatch: false, ledger_id: 0, pending_tx: "" };
      const kind = raw?.wallet === true || raw?.wallet === 1 ? WALLET_KIND : "";
      const problem = bankInRefProblem(ref, kind) || (cents ? "" : "金额要大于 0，最多两位小数");
      if (problem) return { ...row, message: problem };
      try {
        assertRefNotHeld(companyId, ref);
      } catch (e) {
        return { ...row, message: e.message };
      }
      const hit = findSlipRefConflict(db, companyId, ref, { withUnclaim: true });
      if (hit) {
        const registered = isUnclaimStatus(hit.status);
        const mismatch = Math.round(Number(hit.amount_in || 0) * 100) !== cents || Number(hit.bank_account_id) !== bank.id;
        const where = `${hit.bank_acc || "没绑户口"} · ${Number(hit.amount_in || 0).toFixed(2)}`;
        return {
          ...row,
          status: registered ? "duplicate" : "already_in",
          mismatch,
          ledger_id: hit.id,
          message: (registered ? "已经登记过" : `已入账${hit.tx_id ? `（平台单 ${hit.tx_id}）` : ""}`)
            + (mismatch ? `，但那边是 ${where}，请核对` : "，跳过"),
        };
      }
      const ledger = insertLedger(db, {
        bank_account_id: bank.id,
        company_id: companyId,
        entry_time: entryTime,
        status: "unclaim",
        amount_in: cents / 100,
        bank_acc: label,
        slip_ref: ref,
        bank_in_kind: kind,
      });
      saved.push(ledger);
      const waits = kind ? waitingWallet(ledger) : waiting.get(companyId, ref);
      return { ...row, status: "registered", ledger_id: ledger.id, pending_tx: String(waits?.tx_id || "") };
    });
    if (saved.length) {
      const total = saved.reduce((sum, r) => sum + Math.round(Number(r.amount_in) * 100), 0);
      appendAuditEvent(db, {
        companyId,
        action: BANK_IN_REGISTERED,
        source: "user",
        actor,
        summary: `登记进账 ${saved.length} 笔 · ${label} · ${money(total)}`,
        after: saved.map((r) => pickFields(r, LEDGER_FIELDS)),
        metadata: { bank_account_id: bank.id, count: saved.length, total: total / 100 },
        refs: saved.flatMap((r) => ledgerRefs(r)),
      });
    }
    return out;
  });
  // 接单区要重画「已到账」，自动配对也靠它醒（services/autoClaim.js）。
  if (results.some((r) => r.status === "registered")) notifyPendingChanged(companyId, "bank_in");
  return { bank_acc: label, results };
}

/** 这家公司用过进账登记没有：没用过的公司，接单区不挂「库里没有这笔」（否则每张单都挂，等于没挂）。 */
function bankInsUsed(db, companyId) {
  try {
    return Boolean(
      db.prepare("SELECT 1 FROM audit_events WHERE company_id = ? AND action = ? LIMIT 1").get(companyId, BANK_IN_REGISTERED)
    );
  } catch (_) {
    return false; // 审计表第一次写审计时才建
  }
}

// 要让 SQLite 走只收 unclaim 行的部分索引 idx_ledger_unclaim（bank-ins.test.js 守着）：status 写成字面量；
// entry_time >= '' 恒真，只为多匹配一列；tx_id 前的 + 是不让它挑 idx_ledger_company_tx（手录流水 tx_id 全空，等于全扫）。
const UNCLAIMED_SQL = "company_id = ? AND status = 'unclaim' AND entry_time >= '' AND +tx_id = ''";

const dayNumber = (key) => Date.parse(`${String(key).slice(0, 10)}T00:00:00Z`) / 86400000;

/** 未认领名单：账上所有还没认领的 unclaim（含调钱弹窗记的），旧的在前。count / total 是全部，rows 最多 500 条。 */
function listUnclaimed(db, companyId, now = todayKey()) {
  const where = UNCLAIMED_SQL;
  const sum = db
    .prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(amount_in), 0) AS total FROM bank_ledger WHERE ${where}`)
    .get(companyId);
  const today = dayNumber(now);
  const rows = db
    .prepare(
      `SELECT id, bank_account_id, bank_acc, entry_time, amount_in, slip_ref, bank_in_kind, name, remark FROM bank_ledger
       WHERE ${where} ORDER BY entry_time ASC, id ASC LIMIT ${LIST_LIMIT}`
    )
    .all(companyId)
    .map((r) => ({ ...r, waiting_days: Math.max(0, today - dayNumber(r.entry_time)) || 0 }));
  return { rows, count: sum.n, total: Math.round(sum.total * 100) / 100 };
}

function countUnclaimed(db, companyId) {
  return db
    .prepare(`SELECT COUNT(*) AS n FROM bank_ledger WHERE ${UNCLAIMED_SQL}`)
    .get(companyId).n;
}

/** 未认领名单的指纹：谁登记 / 改 / 删 / 认领了一笔都会变，各人页面上的名单据此重拉（bankApply.pendingTxSignature 也带着它）。 */
function unclaimedSignature(db, companyId) {
  const r = cachedStmt(
    db,
    `SELECT COUNT(*) AS n, COALESCE(SUM(id), 0) AS ids, COALESCE(SUM(amount_in), 0) AS total,
            COALESCE(SUM(bank_account_id), 0) AS banks, COALESCE(MAX(updated_at), '') AS at
     FROM bank_ledger WHERE ${UNCLAIMED_SQL}`
  ).get(companyId);
  return r.n ? [r.n, r.ids, Math.round(r.total * 100), r.banks, r.at].join("/") : "";
}

/**
 * 认领：把登记的 unclaim 就地转成这张充值单的 deposit（同一行、同一户口、同一金额）。
 * 清掉 transfer_group_id：带组号的 auto 行会被当成拆分批次（bankApply.splitPendingForRow）。
 * slipRef 是单据上的 REF：和登记的不同（钱包单）就记进 payer_ref，slip_ref 仍是银行那边的号。
 */
function convertUnclaimToDeposit(db, ledger, { pending, entryTime, remark, slipRef = "" }) {
  const result = db
    .prepare(
      `UPDATE bank_ledger
       SET status = 'deposit', tx_id = ?, username = ?, name = ?, entry_time = ?, remark = ?,
           auto_generated = 1, transfer_group_id = '', claim_entry_time = ?, payer_ref = ?, updated_at = datetime('now')
       WHERE id = ? AND company_id = ? AND LOWER(TRIM(status)) = 'unclaim' AND tx_id = ''`
    )
    .run(
      pending.tx_id,
      String(pending.username || ""),
      cleanLedgerName(pending.name),
      entryTime,
      remark || ledger.remark || "",
      ledger.entry_time || entryTime,
      slipRef && slipRef !== ledger.slip_ref ? slipRef : "",
      ledger.id,
      ledger.company_id
    );
  if (!result.changes) throw httpError(409, "这笔进账登记刚被改动，请刷新再审");
  refreshBankBalance(db, ledger.bank_account_id);
  return db.prepare("SELECT * FROM bank_ledger WHERE id = ?").get(ledger.id);
}

/** 这条流水删除时应当变回 unclaim，而不是进回收站：认领来的 deposit（钱还在户口里）。 */
function isClaimedDeposit(row) {
  return Boolean(String(row?.claim_entry_time || "").trim()) && String(row?.status || "").trim().toLowerCase() === "deposit";
}

/** 撤回认领：变回登记时的 unclaim，恢复原到账时间。平台单打回接单区由调用方做。 */
function revertDepositToUnclaim(db, row) {
  db.prepare(
    `UPDATE bank_ledger
     SET status = 'unclaim', tx_id = '', username = '', name = '', entry_time = claim_entry_time,
         claim_entry_time = '', payer_ref = '', auto_generated = 0, updated_at = datetime('now')
     WHERE id = ? AND company_id = ?`
  ).run(row.id, row.company_id);
  refreshBankBalance(db, row.bank_account_id);
  return db.prepare("SELECT * FROM bank_ledger WHERE id = ?").get(row.id);
}

module.exports = {
  UNCLAIMED_SQL,
  registerBankIns,
  bankInsUsed,
  listUnclaimed,
  countUnclaimed,
  unclaimedSignature,
  convertUnclaimToDeposit,
  isClaimedDeposit,
  revertDepositToUnclaim,
};
