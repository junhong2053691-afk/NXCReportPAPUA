// 单据 REF（CONTEXT.md「单据 REF」，2026-11-23 PAPUA 用户定）。
//
// 充值单据（BSP 短信截图）上的 Ref No。接单区员工填进 bank_tx_pending.slip_ref（草稿），
// 审批进银行时规范化、查重后写进 bank_ledger.slip_ref。规则只在这一份：
//   - 规范化：转大写，去掉空格、连字符、斜杠；之后只许字母数字、4～40 位；
//   - 充值审批进银行（MODE = 本户）必须有单据图、必须有 REF；REDEP 不要；
//   - 提现、调钱弹窗的 REF 选填、不查重（optionalSlipRef）；
//   - 查重：同公司账上的 deposit 流水（不是同一张平台单）用过 → 409。删掉的流水在回收站，不算。
//   - 进账登记（CONTEXT.md「进账登记」，lib/bankIns.js）：账上的 unclaim 流水就是「银行 REF 库」。审批时撞上
//     unclaim = 配对（claimForPending），不是重复；登记 / 手录 / 编辑 / 恢复时 deposit 与 unclaim 都算用过。
//   - 钱包单（Wantok Wallet，CONTEXT.md「钱包进账」）：顾客单据上是 32 位长码，银行那边是另一个 REF，两边没有共同号码。
//     登记时标成 wallet，来单按「金额 + 收款账号」找候选（walletClaimsFor），**由人按审批**，绝不自动。
// 这里只读写库，不发网络请求；调用方可在 runAtomic 里外调用。

const { refHeldBy } = require("./approvalHolds");
const { cachedStmt } = require("./stmtCache");
const { sameSlipAccount } = require("../../public/js/ledger-bank-pick");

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

const WALLET_KIND = "wallet";
const isWalletRow = (row) => String(row?.bank_in_kind || "") === WALLET_KIND;
/** 顾客钱包单据上的长码（8-4-4-4-12，规范化后 32 位十六进制）。BSP 的 REF 是 16 位数字，不会撞上。 */
const isWalletSlipRef = (ref) => /^[0-9A-F]{32}$/.test(String(ref || ""));
// 钱包进账的银行 REF 不限格式（2026-12-27 用户要求），只挡空的和贴错一大段的。
const WALLET_REF_MAX = 60;
function bankInRefProblem(ref, kind) {
  if (kind !== WALLET_KIND) return slipRefProblem(ref);
  if (!ref) return "请填写 REF";
  return ref.length > WALLET_REF_MAX ? `REF 最多 ${WALLET_REF_MAX} 位` : "";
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

const isUnclaimStatus = (status) => String(status || "").trim().toLowerCase() === "unclaim";
// 要查重的两种流水：deposit（已认领）与 unclaim（已登记、没认领）。
const isTrackedStatus = (status) => isUnclaimStatus(status) || String(status || "").trim().toLowerCase() === "deposit";

const toCents = (n) => Math.round(Number(n || 0) * 100);

/**
 * 「银行 REF 库」里这个 REF 的登记：账上还没认领的 unclaim，绑了户口、有进账金额、没挂平台单。
 * 正常只有一条；老数据可能有两条同 REF，调用方要当成问题，不能随便挑一条。
 */
function findUnclaimsByRef(db, companyId, ref) {
  const value = normalizeSlipRef(ref);
  if (!value) return [];
  // 两个 + 是让 SQLite 只走 idx_ledger_slip_ref：没挂平台单的流水 tx_id 全是空串，走那条索引等于全扫。
  return cachedStmt(
    db,
    `SELECT * FROM bank_ledger
     WHERE company_id = ? AND slip_ref = ? AND LOWER(TRIM(status)) = 'unclaim'
       AND +bank_account_id > 0 AND amount_in > 0 AND +tx_id = ''
     ORDER BY id ASC`
  ).all(companyId, value);
}

/**
 * 这张充值单的 REF 配到了哪笔登记。没配到返回 null；配到返回
 * { ledger, problem }，problem = "" 可以审 / "duplicate" 同 REF 登记了两条 / "amount" 金额不同。
 */
function claimForPending(db, companyId, pending, ref) {
  if (String(pending?.tx_type || "").toUpperCase() !== "DEPOSIT") return null;
  return judgeClaim(findUnclaimsByRef(db, companyId, ref), pending);
}
function judgeClaim(rows, pending) {
  if (!rows.length) return null;
  const ledger = rows[0];
  let problem = "";
  if (rows.length > 1) problem = "duplicate";
  else if (toCents(ledger.amount_in) !== toCents(pending.amount)) problem = "amount";
  return { ledger, problem };
}

/** 还没认领的钱包进账（旧的在前），带户口账号。走只收 unclaim 行的部分索引（写法同 bankIns.UNCLAIMED_SQL）。 */
function unclaimedWalletRows(db, companyId) {
  return cachedStmt(
    db,
    `SELECT l.*, b.account_number FROM bank_ledger l LEFT JOIN bank_accounts b ON b.id = l.bank_account_id
     WHERE l.company_id = ? AND l.status = 'unclaim' AND l.entry_time >= '' AND +l.tx_id = '' AND l.bank_in_kind = 'wallet'
       AND +l.bank_account_id > 0 AND l.amount_in > 0 AND l.slip_ref <> ''
     ORDER BY l.entry_time ASC, l.id ASC`
  ).all(companyId);
}

/**
 * 这张钱包单可能是哪几笔登记：金额相同，收款账号一致（单据没读到账号、或户口没填账号时不比账号）。
 * walletRows 由调用方给（unclaimedWalletRows），列表和单张审批用的是同一份判断。
 */
function walletClaimsFor(walletRows, pending, ref) {
  if (String(pending?.tx_type || "").toUpperCase() !== "DEPOSIT" || !isWalletSlipRef(ref)) return [];
  const cents = toCents(pending.amount);
  const account = String(pending.ocr_account || "");
  return walletRows.filter(
    (l) => toCents(l.amount_in) === cents
      && (!account || !/\d/.test(String(l.account_number || "")) || sameSlipAccount(l.account_number, account))
  );
}

/**
 * 审批钱包单时认领哪一笔。chosen = 请求带的 claim_ledger_id：> 0 是那一笔，0 = 员工说「都不是」，没带 = 没选。
 * 有候选却没说清楚 → 409：直接入账会让同一笔钱既是 unclaim 又是 deposit。返回登记的流水或 null。
 */
function resolveWalletClaim(db, companyId, pending, ref, bankId, chosen) {
  const given = !(chosen === undefined || chosen === null || chosen === "");
  const id = given ? Number(chosen) : 0;
  if (given && id === 0) return null;
  const found = isWalletSlipRef(ref) ? walletClaimsFor(unclaimedWalletRows(db, companyId), pending, ref) : [];
  if (!given) {
    if (!found.length) return null;
    throw httpError(409, "登记里有金额相同的钱包进账，请先选是哪一笔（都不是就选「都不是」）", { code: "CLAIM_PICK_REQUIRED" });
  }
  const ledger = found.find((l) => l.id === id);
  if (!ledger) {
    throw httpError(409, "选的那笔钱包进账登记已被认领或改动，请刷新再选", { code: "CLAIM_STALE", claim_ledger_id: id });
  }
  if (Number(bankId) !== Number(ledger.bank_account_id)) {
    throw httpError(409, `这笔钱登记在 ${ledger.bank_acc || "另一个户口"}，只能入账到那个户口`, {
      code: "CLAIM_BANK_MISMATCH", claim_ledger_id: ledger.id,
    });
  }
  return ledger;
}

/** 配到了但不能审（两条登记 / 金额不同 / 选了别的户口）→ 409；都对就什么都不做。 */
function assertClaimMatches(claim, pending, ref, bankId) {
  const { ledger, problem } = claim;
  if (problem === "duplicate") {
    throw httpError(409, `REF ${ref} 登记了两条进账，请先到交易记录删掉多余的一条`, { code: "CLAIM_DUPLICATE" });
  }
  if (problem === "amount") {
    throw httpError(
      409,
      `银行实收 ${Number(ledger.amount_in).toFixed(2)}，这张单是 ${Number(pending.amount).toFixed(2)}，金额不同不能审批。登记打错的，先改对登记（流水 #${ledger.id}）再审`,
      { code: "CLAIM_AMOUNT_MISMATCH", claim_ledger_id: ledger.id }
    );
  }
  if (Number(bankId) !== Number(ledger.bank_account_id)) {
    throw httpError(
      409,
      `这笔钱登记在 ${ledger.bank_acc || "另一个户口"}，只能入账到那个户口`,
      { code: "CLAIM_BANK_MISMATCH", claim_ledger_id: ledger.id }
    );
  }
}

/** 这个 REF 正在某张单的审批里提交到平台：这段时间登记、改、删它都会让账和盘方对不上，一律 409。 */
function assertRefNotHeld(companyId, ref) {
  const value = normalizeSlipRef(ref);
  const holder = refHeldBy(companyId, value);
  if (holder) {
    throw httpError(409, `REF ${value} 正在平台单 ${holder} 的审批里提交，请等它完成再操作`, { code: "SLIP_REF_BUSY" });
  }
}

/** 新记一条 unclaim / deposit 之前：REF 没在审批途中、账上没用过（登记、手录、调钱弹窗共用）。 */
function assertRefUnused(db, companyId, ref) {
  if (!ref) return;
  assertRefNotHeld(companyId, ref);
  assertNoConflict(db, companyId, ref, { withUnclaim: true });
}

function hasSlip(pending) {
  return Boolean(String(pending?.attachment_url || "").trim());
}

/** 账上认领钱包进账时用过这个长码的 deposit（长码记在 payer_ref，不在 slip_ref）。 */
function findPayerRefConflict(db, companyId, ref, excludeTxId, excludeLedgerId) {
  if (!isWalletSlipRef(ref)) return null;
  return (
    cachedStmt(
      db,
      `SELECT id, tx_id, entry_time, status, bank_account_id, bank_acc, amount_in FROM bank_ledger
       WHERE company_id = ? AND payer_ref = ? AND payer_ref <> '' AND LOWER(TRIM(status)) = 'deposit'
         AND (? = '' OR tx_id <> ?) AND id <> ?
       ORDER BY id ASC LIMIT 1`
    ).get(companyId, ref, excludeTxId, excludeTxId, Number(excludeLedgerId || 0)) || null
  );
}

/**
 * 账上同公司、用过这个 REF 的 deposit 流水（含认领钱包进账时用掉的长码）。excludeTxId：同一张平台单（拆成几行时互不算重复）；
 * excludeLedgerId：正在改的那一行自己；withUnclaim：登记过的 unclaim 也算用过（审批那条路不传）。
 */
function findSlipRefConflict(db, companyId, ref, { excludeTxId = "", excludeLedgerId = 0, withUnclaim = false } = {}) {
  const value = normalizeSlipRef(ref);
  if (!value) return null;
  const tx = String(excludeTxId || "").trim();
  return (
    cachedStmt(
      db,
      `SELECT id, tx_id, entry_time, status, bank_account_id, bank_acc, amount_in FROM bank_ledger
       WHERE company_id = ? AND slip_ref = ? AND LOWER(TRIM(status)) IN ('deposit'${withUnclaim ? ", 'unclaim'" : ""})
         AND (? = '' OR tx_id <> ?) AND id <> ?
       ORDER BY id ASC LIMIT 1`
    ).get(companyId, value, tx, tx, Number(excludeLedgerId || 0)) || findPayerRefConflict(db, companyId, value, tx, excludeLedgerId)
  );
}

function conflictMessage(ref, row) {
  if (isUnclaimStatus(row.status)) return `REF ${ref} 已经登记过进账（流水 #${row.id}），同一笔钱不能记两次`;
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
 * 一次把这些 REF 在账上的流水全查出来：REF → { deposits, unclaims }，各按 id 从小到大。
 * 条件必须和 findSlipRefConflict（不含 unclaim）/ findUnclaimsByRef 一致，slip-ref.test.js 用随机数据比着。
 * 逐张查时积压 1400 张要 0.1 秒，而员工每动一下列表就重拼一次（2026-12-26 断网 5 分钟场景）。
 */
function trackedLedgerByRef(db, companyId, refs) {
  const byRef = new Map();
  if (!refs.size) return byRef;
  for (const l of cachedStmt(
    db,
    `SELECT id, tx_id, slip_ref, entry_time, bank_account_id, bank_acc, amount_in,
            LOWER(TRIM(status)) = 'unclaim' AS is_unclaim,
            bank_account_id > 0 AND amount_in > 0 AND tx_id = '' AS claimable
     FROM bank_ledger
     WHERE company_id = ? AND slip_ref IN (SELECT value FROM json_each(?)) AND LOWER(TRIM(status)) IN ('deposit', 'unclaim')
     ORDER BY id ASC`
  ).all(companyId, JSON.stringify([...refs]))) {
    let hit = byRef.get(l.slip_ref);
    if (!hit) byRef.set(l.slip_ref, (hit = { deposits: [], unclaims: [] }));
    if (!l.is_unclaim) hit.deposits.push(l);
    else if (l.claimable) hit.unclaims.push(l);
  }
  // 认领钱包进账时用掉的长码（排在后面，和 findSlipRefConflict 先后一致）。
  const walletRefs = [...refs].filter(isWalletSlipRef);
  if (walletRefs.length) {
    for (const l of cachedStmt(
      db,
      `SELECT id, tx_id, payer_ref FROM bank_ledger
       WHERE company_id = ? AND payer_ref IN (SELECT value FROM json_each(?)) AND payer_ref <> '' AND LOWER(TRIM(status)) = 'deposit'
       ORDER BY id ASC`
    ).all(companyId, JSON.stringify(walletRefs))) {
      if (!byRef.has(l.payer_ref)) byRef.set(l.payer_ref, { deposits: [], unclaims: [] });
      byRef.get(l.payer_ref).deposits.push(l);
    }
  }
  return byRef;
}

/**
 * 接单区提示：slip_ref_dup_tx = 另一张待审充值单用了同一个 REF；
 * slip_ref_used_tx = 账上已入账的 deposit 用过（审批时会被拦）；
 * slip_claim = 配到的进账登记（户口、金额、problem），没配到为 null；
 * wallet_claims = 钱包单可能是哪几笔登记（shared_tx = 另一张也对得上它的待审单），不是钱包单为空数组。
 */
function withPendingSlipRefFlags(db, companyId, rows) {
  // rows 都是调用方刚查出来的，直接写在上面，不复制（同 bankApply.withPaidAmounts）。
  const blank = (row) => Object.assign(row, { slip_ref: String(row.slip_ref || ""), slip_ref_dup_tx: "", slip_ref_used_tx: "", slip_claim: null, wallet_claims: [] });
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
  const isDeposit = (row) => String(row.tx_type || "").toUpperCase() === "DEPOSIT";
  const ledgerByRef = trackedLedgerByRef(
    db,
    companyId,
    new Set(rows.filter(isDeposit).map((row) => normalizeSlipRef(row.slip_ref)).filter(Boolean))
  );
  // 钱包单：没有一张就不查。同一笔登记对得上几张单时，各自提醒一声（谁先审谁拿走）。
  const walletRows = rows.some((row) => isWalletSlipRef(row.slip_ref)) ? unclaimedWalletRows(db, companyId) : [];
  const waitingFor = new Map(); // ledger id → 对得上它的待审单号
  if (walletRows.length) {
    const walletPending = cachedStmt(
      db,
      `SELECT tx_id, slip_ref, tx_type, amount, ocr_account FROM bank_tx_pending
       WHERE company_id = ? AND state = 'pending' AND tx_type = 'DEPOSIT' AND LENGTH(slip_ref) = 32`
    ).all(companyId);
    for (const p of walletPending) {
      for (const l of walletClaimsFor(walletRows, p, p.slip_ref)) {
        if (!waitingFor.has(l.id)) waitingFor.set(l.id, []);
        waitingFor.get(l.id).push(String(p.tx_id));
      }
    }
  }
  return rows.map((row) => {
    const ref = String(row.slip_ref || "");
    let wallet = [];
    let dup = "";
    let used = "";
    let claim = null;
    if (ref && isDeposit(row)) {
      dup = (pendingByRef.get(ref) || []).find((tx) => tx !== String(row.tx_id)) || "";
      const ledger = ledgerByRef.get(normalizeSlipRef(ref));
      const self = String(row.tx_id || "").trim();
      const hit = ledger?.deposits.find((l) => !self || (l.tx_id != null && l.tx_id !== self));
      used = hit ? String(hit.tx_id || `#${hit.id}`) : "";
      const found = used || !ledger ? null : judgeClaim(ledger.unclaims, row);
      if (found) {
        claim = {
          ledger_id: found.ledger.id,
          bank_account_id: found.ledger.bank_account_id,
          bank_acc: found.ledger.bank_acc,
          amount: found.ledger.amount_in,
          entry_time: found.ledger.entry_time,
          problem: found.problem,
        };
      }
      if (!used && !claim && walletRows.length) {
        wallet = walletClaimsFor(walletRows, row, ref).map((l) => ({
          ledger_id: l.id,
          bank_account_id: l.bank_account_id,
          bank_acc: l.bank_acc,
          amount: l.amount_in,
          entry_time: l.entry_time,
          ref: l.slip_ref,
          shared_tx: (waitingFor.get(l.id) || []).find((tx) => tx !== self) || "",
        }));
      }
    }
    return Object.assign(row, { slip_ref: ref, slip_ref_dup_tx: dup, slip_ref_used_tx: used, slip_claim: claim, wallet_claims: wallet });
  });
}

/**
 * 交易记录页改一行流水时 REF 怎么落。返回 undefined = 不动这一栏；否则是要写入的规范化值。
 * 有 REF 的 deposit 不能清空；改成 deposit / unclaim 或换了 REF 时查重（两种流水都看）。
 */
function resolveLedgerSlipRef(db, companyId, existing, { status, raw }) {
  const before = String(existing?.slip_ref || "");
  const isTracked = isTrackedStatus(status);
  const wasTracked = isTrackedStatus(existing?.status);
  const assertUnused = (ref) => {
    assertRefNotHeld(companyId, ref);
    assertNoConflict(db, companyId, ref, { excludeTxId: existing?.tx_id, excludeLedgerId: existing?.id, withUnclaim: true });
  };
  if (raw === undefined) {
    // 只改了 STATUS：带着 REF 变成 deposit / unclaim，照样要查重。
    if (before && isTracked && !wasTracked) assertUnused(before);
    return undefined;
  }
  const next = normalizeSlipRef(raw);
  const isDeposit = isTracked && !isUnclaimStatus(status);
  if (!next) {
    if (before && isDeposit) throw httpError(400, "充值流水的 REF 不能清空");
    return before ? "" : undefined;
  }
  const problem = bankInRefProblem(next, isWalletRow(existing) ? WALLET_KIND : "");
  if (problem) throw httpError(400, problem, { code: "SLIP_REF_INVALID" });
  if (isTracked && (next !== before || !wasTracked)) assertUnused(next);
  return next === before ? undefined : next;
}

/** 从最近删除恢复一条 deposit / unclaim 时，它的 REF 是不是已被别的流水用掉。 */
function restoreSlipRefConflict(db, deleted) {
  const ref = normalizeSlipRef(deleted?.slip_ref);
  if (!ref || !isTrackedStatus(deleted?.status)) return null;
  return findSlipRefConflict(db, deleted.company_id, ref, { excludeTxId: deleted.tx_id, withUnclaim: true });
}

module.exports = {
  normalizeSlipRef,
  slipRefProblem,
  WALLET_KIND,
  isWalletSlipRef,
  bankInRefProblem,
  unclaimedWalletRows,
  walletClaimsFor,
  resolveWalletClaim,
  optionalSlipRef,
  findSlipRefConflict,
  isUnclaimStatus,
  findUnclaimsByRef,
  claimForPending,
  assertClaimMatches,
  assertRefNotHeld,
  assertRefUnused,
  conflictMessage,
  requiredSlipRefForApproval,
  savePendingSlipRef,
  withPendingSlipRefFlags,
  resolveLedgerSlipRef,
  restoreSlipRefConflict,
};
