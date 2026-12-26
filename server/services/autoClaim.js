// 进账自动配对审批（CONTEXT.md「进账登记」、docs/adr/0002-auto-approve-matched-bank-in.md）。
//
// 公司开了开关之后，一张充值单同时满足下面全部条件才由系统审批，缺一样都留给人：
//   - 单据识别（OCR）读出的 REF、金额、收款账号，与员工登记的进账**三样都一致**，金额也等于单子金额；
//   - 识别的就是现在这张单据图（客户换图要重新识别），REF 没被员工手改过；
//   - REF 恰好配到一条登记，没有别的待审单用同一个 REF；
//   - 公司设了单笔上限的，金额 ≤ 上限（0 = 不限）；没有员工删过它的入账（auto_claim_blocked）；
//   - 登记的不是钱包进账（bank_in_kind = 'wallet'）：钱包单两边没有共同的 REF，永远由人按。
// 上分不可撤回，所以宁可不自动。审批走 lib/approvalFlow.js，和人工审批同一份顺序。
//
// 盘方失败重试 3 次（间隔 60 秒）就停手，原因写进 auto_claim_error，接单区标「自动审批失败」。

const { onPendingChanged, notifyPendingChanged } = require("../lib/pendingEvents");
const { normalizeSlipRef, claimForPending, WALLET_KIND } = require("../lib/slipRef");
const { autoClaimSettings } = require("../lib/autoClaimSettings");
const { isWritebackEnabled, PLATFORM_OPEN, PLATFORM_CLOSED } = require("../lib/platformPending");
const { runApproval } = require("../lib/approvalFlow");
const { systemActor } = require("../lib/auditLog");
const { cachedStmt } = require("../lib/stmtCache");
const { sameSlipAccount } = require("../../public/js/ledger-bank-pick");

const IDLE_MS = 30 * 1000;
const RETRY_MS = 60 * 1000;
const MAX_ATTEMPTS = 3;
const ACTOR = () => systemActor("进账自动配对");

const attempts = new Map(); // `${companyId}:${txId}` → { n, nextAt }；重启清零，停手的记在库里

const toCents = (n) => Math.round(Number(n || 0) * 100);
// OCR 的金额是文本（"300.00"）；认不出来就是空串 → 0，永远对不上。
function ocrCents(text) {
  const t = String(text || "").replace(/,/g, "").trim();
  return /^\d+(\.\d{1,2})?$/.test(t) ? toCents(t) : 0;
}

/** 这张单能不能自动审批：能就返回登记的那条流水，不能返回 null。只读。 */
function autoClaimMatch(db, companyId, pending, settings, writeback) {
  if (!settings.enabled) return null;
  if (pending.state !== "pending" || String(pending.tx_type || "").toUpperCase() !== "DEPOSIT") return null;
  if (Number(pending.auto_claim_blocked) || pending.auto_claim_error) return null;
  if (pending.slip_ref_source !== "ocr" || pending.ocr_status !== "done") return null;
  if (!pending.attachment_url || pending.ocr_attachment_url !== pending.attachment_url) return null;
  const ref = normalizeSlipRef(pending.slip_ref);
  if (!ref || normalizeSlipRef(pending.ocr_ref) !== ref) return null;
  const platform = String(pending.platform_status || "").trim().toUpperCase();
  if (PLATFORM_CLOSED.has(platform)) return null;
  if (PLATFORM_OPEN.has(platform) && !writeback) return null;
  const cents = toCents(pending.amount);
  if (!cents || ocrCents(pending.ocr_amount) !== cents) return null;
  if (settings.limit > 0 && cents > toCents(settings.limit)) return null;
  const claim = claimForPending(db, companyId, pending, ref);
  if (!claim || claim.problem || claim.ledger.bank_in_kind === WALLET_KIND) return null;
  const bank = cachedStmt(db, "SELECT account_number FROM bank_accounts WHERE id = ? AND company_id = ?")
    .get(claim.ledger.bank_account_id, companyId);
  if (!bank || !sameSlipAccount(bank.account_number, pending.ocr_account)) return null;
  // 同一张单据被交了两次：哪张是真的要人看。
  const twin = cachedStmt(
    db,
    `SELECT 1 FROM bank_tx_pending
     WHERE company_id = ? AND state = 'pending' AND tx_type = 'DEPOSIT' AND id <> ? AND (slip_ref = ? OR ocr_ref = ?) LIMIT 1`
  ).get(companyId, pending.id, ref, ref);
  return twin ? null : claim.ledger;
}

/** 跑一家公司：从旧到新逐张审批（一张一张来，不并发打盘方）。返回审批成功的单号。 */
async function runAutoClaim(db, companyId, { now = Date.now } = {}) {
  const settings = autoClaimSettings(db, companyId);
  if (!settings.enabled) return [];
  // 每来一张单、每识别完一张都会跑到这里：没登记过的单（多数）在 SQL 里就筛掉，其余条件仍以 autoClaimMatch 为准。
  const rows = cachedStmt(
    db,
    `SELECT p.id FROM bank_tx_pending p
     WHERE p.company_id = ? AND p.state = 'pending' AND p.tx_type = 'DEPOSIT' AND p.slip_ref_source = 'ocr'
       AND p.ocr_status = 'done' AND p.auto_claim_blocked = 0 AND p.auto_claim_error = ''
       AND EXISTS (SELECT 1 FROM bank_ledger l
                   WHERE l.company_id = p.company_id AND l.slip_ref = p.slip_ref AND LOWER(TRIM(l.status)) = 'unclaim' AND +l.tx_id = '')
     ORDER BY p.tx_time ASC, p.id ASC`
  ).all(companyId);
  const done = [];
  let gaveUp = false;
  for (const { id } of rows) {
    // 等上一张回写盘方的时候开关、登记、单子都可能变了：每张都重新读。
    const pending = cachedStmt(db, "SELECT * FROM bank_tx_pending WHERE id = ?").get(id);
    const ledger = pending
      && autoClaimMatch(db, companyId, pending, autoClaimSettings(db, companyId), isWritebackEnabled(db, companyId));
    if (!ledger) continue;
    const key = `${companyId}:${pending.tx_id}`;
    const tried = attempts.get(key);
    if (tried && now() < tried.nextAt) continue;
    try {
      await runApproval(
        db,
        companyId,
        pending.tx_id,
        { mode: "bank", bank_account_id: ledger.bank_account_id, slip_ref: pending.slip_ref },
        ACTOR(),
        {
          auto: true,
          guard: (plan) => {
            if (plan.claim?.id !== ledger.id) throw Object.assign(new Error("登记变了"), { status: 409, code: "AUTO_CLAIM_STALE" });
          },
        }
      );
      attempts.delete(key);
      done.push(pending.tx_id);
    } catch (e) {
      const row = db.prepare("SELECT state, platform_status FROM bank_tx_pending WHERE id = ?").get(id);
      // 员工抢先审掉了 / 正在审、盘方已驳回：不是失败，不计次数。
      const moved = row?.state !== "pending" || PLATFORM_CLOSED.has(String(row?.platform_status || "").toUpperCase());
      if (moved || e.status === 404) {
        attempts.delete(key);
        continue;
      }
      const n = (tried?.n || 0) + 1;
      console.warn(`[auto-claim] ${companyId} ${pending.tx_id} 第 ${n} 次失败：${e.message}`);
      if (n >= MAX_ATTEMPTS) {
        attempts.delete(key);
        db.prepare("UPDATE bank_tx_pending SET auto_claim_error = ? WHERE id = ? AND state = 'pending'").run(
          String(e.message || "未知错误").slice(0, 200),
          id
        );
        gaveUp = true;
      } else {
        attempts.set(key, { n, nextAt: now() + RETRY_MS });
      }
    }
  }
  if (done.length || gaveUp) notifyPendingChanged(companyId, "auto_claim"); // 页面马上收掉审好的单 / 挂上失败提示
  return done;
}

let started = false;

/** 新单 / OCR 写回 / 登记进账后马上看一次，另有 30 秒兜底（重试也靠它）。每家公司串行，公司之间互不等。 */
function startAutoClaim(getDb, { idleMs = IDLE_MS } = {}) {
  if (started) return;
  started = true;
  const running = new Map(); // companyId → 跑的时候又被叫醒了没有
  const kick = async (companyId) => {
    if (running.has(companyId)) {
      running.set(companyId, true);
      return;
    }
    do {
      running.set(companyId, false);
      try {
        await runAutoClaim(getDb(), companyId);
      } catch (e) {
        console.warn(`[auto-claim] ${companyId} 这一轮出错：`, e?.message || e);
      }
    } while (running.get(companyId));
    running.delete(companyId);
  };
  const sweep = () => {
    try {
      for (const { id } of getDb().prepare("SELECT id FROM companies WHERE enabled = 1 AND auto_claim = 1").all()) kick(id);
    } catch (e) {
      console.warn("[auto-claim] 兜底检查出错：", e?.message || e);
    }
  };
  // 自己发的通知不叫醒自己。
  onPendingChanged((companyId, reasons) => {
    if (reasons.some((r) => r !== "auto_claim")) kick(companyId);
  });
  sweep();
  setInterval(sweep, idleMs).unref?.();
  console.log("[auto-claim] 进账自动配对已启动（只处理开了开关的公司）");
}

function resetAutoClaimForTests() {
  attempts.clear();
}

module.exports = { runAutoClaim, autoClaimMatch, startAutoClaim, resetAutoClaimForTests, MAX_ATTEMPTS, RETRY_MS };
