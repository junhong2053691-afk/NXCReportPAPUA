// 进账自动配对审批的公司设置（docs/adr/0002-auto-approve-matched-bank-in.md）：开关默认关，另有选填的单笔金额上限。
// 上限留空 / 0 = 不限（2026-12-27 用户定）。
// 权限在路由上（PUT 用 requireAdmin），这里不认角色。

const { appendAuditEvent, runAtomic } = require("./auditLog");
const { cachedStmt } = require("./stmtCache");

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

/** { enabled, limit }；公司不存在 = 关。 */
function autoClaimSettings(db, companyId) {
  const row = cachedStmt(db, "SELECT auto_claim, auto_claim_limit FROM companies WHERE id = ?").get(companyId);
  return { enabled: Boolean(Number(row?.auto_claim || 0)), limit: Number(row?.auto_claim_limit || 0) };
}

function saveAutoClaimSettings(db, companyId, input, actor) {
  if (!db.prepare("SELECT 1 FROM companies WHERE id = ?").get(companyId)) throw httpError(404, "公司不存在");
  const enabled = input.enabled === true || input.enabled === 1 || input.enabled === "1";
  const text = String(input.limit ?? "").replace(/,/g, "").trim() || "0";
  if (!/^\d+(\.\d{1,2})?$/.test(text)) throw httpError(400, "单笔上限要是不小于 0 的数，最多两位小数；留空 = 不限");
  const limit = Number(text);
  const before = autoClaimSettings(db, companyId);
  if (before.enabled === enabled && before.limit === limit) return before;
  const show = (s) => (s.enabled ? (s.limit > 0 ? `开（上限 ${s.limit.toFixed(2)}）` : "开（不限金额）") : "关");
  runAtomic(db, () => {
    db.prepare("UPDATE companies SET auto_claim = ?, auto_claim_limit = ? WHERE id = ?").run(enabled ? 1 : 0, limit, companyId);
    appendAuditEvent(db, {
      companyId,
      action: "company.auto_claim",
      source: "user",
      actor,
      summary: `进账自动审批 ${show(before)} → ${show({ enabled, limit })}`,
      before,
      after: { enabled, limit },
      refs: [],
    });
  });
  return autoClaimSettings(db, companyId);
}

module.exports = { autoClaimSettings, saveAutoClaimSettings };
