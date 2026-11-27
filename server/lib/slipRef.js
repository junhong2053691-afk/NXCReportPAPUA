// 单据 REF（CONTEXT.md「单据 REF」，2026-11-23 PAPUA 用户定）。
//
// 充值单据（BSP 短信截图）上的 Ref No。接单区员工填进 bank_tx_pending.slip_ref（草稿），
// 审批进银行时规范化、查重后写进 bank_ledger.slip_ref。规则只在这一份：
//   - 规范化：转大写，去掉空格、连字符、斜杠；之后只许字母数字、4～40 位；
//   - 充值审批进银行（MODE = 本户）必须有单据图、必须有 REF；REDEP 不要；
//   - 提现、调钱弹窗的 REF 选填、不查重（optionalSlipRef）；
//   - 查重：同公司账上的 deposit 流水（不是同一张平台单）用过 → 409。删掉的流水在回收站，不算。
// 这里只读写库，不发网络请求；调用方可在 runAtomic 里外调用。

const SLIP_REF_RE = /^[A-Z0-9]{4,40}$/;

function httpError(status, message, extra = {}) {
  return Object.assign(new Error(message), { status, ...extra });
}

function normalizeSlipRef(raw) {
  return String(raw == null ? "" : raw).toUpperCase().replace(/[\s\-/]+/g, "");
}

/** 规范化之后的 REF 有什么问题；没问题返回空串。 */
function slipRefProblem(ref) {
  const value = String(ref || "");
  if (value.length < 4) return "REF 至少 4 位";
  if (value.length > 40) return "REF 最多 40 位";
  if (!SLIP_REF_RE.test(value)) return "REF 只能是字母和数字";
  return "";
}

/**
 * 选填 REF（提现、调钱弹窗等，2026-11-23 用户定：选填、不查重）。
 * 返回规范化值；没填返回空串；格式不对 400。
 */
function optionalSlipRef(raw) {
  const ref = normalizeSlipRef(raw);
  if (!ref) return "";
  const problem = slipRefProblem(ref);
  if (problem) throw httpError(400, problem, { code: "SLIP_REF_INVALID" });
  return ref;
}

function hasSlip(pending) {
  return Boolean(String(pending?.attachment_url || "").trim());
}

/**
 * 账上同公司、用过这个 REF 的 deposit 流水。excludeTxId：同一张平台单（拆成几行时互不算重复）；
 * excludeLedgerId：正在改的那一行自己。
 */
function findSlipRefConflict(db, companyId, ref, { excludeTxId = "", excludeLedgerId = 0 } = {}) {
  const value = normalizeSlipRef(ref);
  if (!value) return null;
  const tx = String(excludeTxId || "").trim();
  return (
    db
      .prepare(
        `SELECT id, tx_id, entry_time FROM bank_ledger
         WHERE company_id = ? AND slip_ref = ? AND LOWER(TRIM(status)) = 'deposit'
           AND (? = '' OR tx_id <> ?) AND id <> ?
         ORDER BY id ASC LIMIT 1`
      )
      .get(companyId, value, tx, tx, Number(excludeLedgerId || 0)) || null
  );
}

function conflictMessage(ref, row) {
  const where = row.tx_id ? `平台单 ${row.tx_id}（流水 #${row.id}）` : `流水 #${row.id}`;
  return `REF ${ref} 已用在${where}，同一张单据不能入账两次`;
}

function assertNoConflict(db, companyId, ref, opts) {
  const hit = findSlipRefConflict(db, companyId, ref, opts);
  if (hit) {
    throw httpError(409, conflictMessage(ref, hit), {
      code: "SLIP_REF_DUPLICATE",
      conflict_ledger_id: hit.id,
      conflict_tx_id: hit.tx_id,
    });
  }
}

/**
 * 审批前的 REF 闸（bankApply.prepareApproval 调用，只读）。
 * 返回要写进流水的规范化 REF；这张单不需要 REF 时返回空串。
 * rawRef === undefined 表示请求没带，用接单区存下的草稿。
 */
function requiredSlipRefForApproval(db, pending, mode, rawRef) {
  if (String(pending?.tx_type || "").toUpperCase() !== "DEPOSIT" || mode !== "bank") return "";
  if (!hasSlip(pending)) {
    throw httpError(
      409,
      "这张充值单没有客户单据，不能入账到银行。没有真钱进来请选 REDEP；否则等客户补单据或驳回",
      { code: "SLIP_REQUIRED" }
    );
  }
  const ref = normalizeSlipRef(rawRef === undefined ? pending.slip_ref : rawRef);
  if (!ref) throw httpError(400, "请填写单据上的 REF", { code: "SLIP_REF_REQUIRED" });
  const problem = slipRefProblem(ref);
  if (problem) throw httpError(400, problem, { code: "SLIP_REF_INVALID" });
  assertNoConflict(db, pending.company_id, ref, { excludeTxId: pending.tx_id });
  return ref;
}

/** 接单区存 REF 草稿（不进账、不写审计；审批时 pending.approved 的审计会带上它）。 */
function savePendingSlipRef(db, companyId, txId, raw, source = "manual") {
  const row = db
    .prepare("SELECT * FROM bank_tx_pending WHERE company_id = ? AND tx_id = ?")
    .get(companyId, String(txId || ""));
  if (!row) throw httpError(404, "找不到这张单");
  if (row.state !== "pending") throw httpError(409, "这张单已经处理过了");
  // 充值与提现都能存草稿（提现选填、不查重；查重提示只给充值算，见 withPendingSlipRefFlags）。
  const type = String(row.tx_type || "").toUpperCase();
  if (type !== "DEPOSIT" && type !== "WITHDRAW") throw httpError(400, "只有充值 / 提现单能填 REF");
  const ref = optionalSlipRef(raw);
  db.prepare("UPDATE bank_tx_pending SET slip_ref = ?, slip_ref_source = ? WHERE id = ?").run(
    ref,
    ref ? source : "",
    row.id
  );
  const [saved] = withPendingSlipRefFlags(db, companyId, [
    db.prepare("SELECT * FROM bank_tx_pending WHERE id = ?").get(row.id),
  ]);
  return saved;
}

/**
 * 接单区提示：slip_ref_dup_tx = 另一张待审充值单用了同一个 REF；
 * slip_ref_used_tx = 账上已入账的 deposit 用过（审批时会被拦）。
 */
function withPendingSlipRefFlags(db, companyId, rows) {
  const blank = (row) => ({ ...row, slip_ref: String(row.slip_ref || ""), slip_ref_dup_tx: "", slip_ref_used_tx: "" });
  // 没有一张填了 REF 就不必查（大多数轮询是这样）。
  if (!rows.some((row) => String(row.slip_ref || ""))) return rows.map(blank);
  const pendingByRef = new Map();
  for (const r of db
    .prepare(
      `SELECT tx_id, slip_ref FROM bank_tx_pending
       WHERE company_id = ? AND state = 'pending' AND tx_type = 'DEPOSIT' AND COALESCE(slip_ref, '') <> ''
       ORDER BY tx_time ASC, id ASC`
    )
    .all(companyId)) {
    if (!pendingByRef.has(r.slip_ref)) pendingByRef.set(r.slip_ref, []);
    pendingByRef.get(r.slip_ref).push(String(r.tx_id));
  }
  return rows.map((row) => {
    const ref = String(row.slip_ref || "");
    let dup = "";
    let used = "";
    if (ref && String(row.tx_type || "").toUpperCase() === "DEPOSIT") {
      dup = (pendingByRef.get(ref) || []).find((tx) => tx !== String(row.tx_id)) || "";
      const hit = findSlipRefConflict(db, companyId, ref, { excludeTxId: row.tx_id });
      used = hit ? String(hit.tx_id || `#${hit.id}`) : "";
    }
    return { ...row, slip_ref: ref, slip_ref_dup_tx: dup, slip_ref_used_tx: used };
  });
}

/**
 * 交易记录页改一行流水时 REF 怎么落。返回 undefined = 不动这一栏；否则是要写入的规范化值。
 * 有 REF 的 deposit 不能清空；改成 deposit 或换了 REF 时查重。
 */
function resolveLedgerSlipRef(db, companyId, existing, { status, raw }) {
  if (raw === undefined) return undefined;
  const before = String(existing?.slip_ref || "");
  const next = normalizeSlipRef(raw);
  const isDeposit = String(status || "").trim().toLowerCase() === "deposit";
  const wasDeposit = String(existing?.status || "").trim().toLowerCase() === "deposit";
  if (!next) {
    if (before && isDeposit) throw httpError(400, "充值流水的 REF 不能清空");
    return before ? "" : undefined;
  }
  const problem = slipRefProblem(next);
  if (problem) throw httpError(400, problem, { code: "SLIP_REF_INVALID" });
  if (isDeposit && (next !== before || !wasDeposit)) {
    assertNoConflict(db, companyId, next, { excludeTxId: existing?.tx_id, excludeLedgerId: existing?.id });
  }
  return next === before ? undefined : next;
}

/** 从最近删除恢复一条 deposit 时，它的 REF 是不是已被别的单用掉。 */
function restoreSlipRefConflict(db, deleted) {
  const ref = normalizeSlipRef(deleted?.slip_ref);
  if (!ref || String(deleted?.status || "").trim().toLowerCase() !== "deposit") return null;
  return findSlipRefConflict(db, deleted.company_id, ref, { excludeTxId: deleted.tx_id });
}

module.exports = {
  normalizeSlipRef,
  slipRefProblem,
  optionalSlipRef,
  findSlipRefConflict,
  conflictMessage,
  requiredSlipRefForApproval,
  savePendingSlipRef,
  withPendingSlipRefFlags,
  resolveLedgerSlipRef,
  restoreSlipRefConflict,
};
