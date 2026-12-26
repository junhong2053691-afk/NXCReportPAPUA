// 审批一张平台单的完整顺序，人工审批（routes/banks.js）与进账自动配对（services/autoClaim.js）共用这一份：
//
//   本地预检（只读）→ 占位（要回写的先落库）→ 盘方标完成 → 本地写账 → 释放占位
//
// 盘方确认之前本地一分钱不入账；盘方确认之后本地写账失败（极少见：两次之间户口被封了），平台状态已记成
// COMPLETED，再审批一次就只写本地、不再回写。
// 预检和占位之间**不许有 await**：回写盘方那段时间，别的审批不能再用这个 REF、这笔钱（lib/approvalHolds.js）。

const { prepareApproval, approvePendingTx } = require("./bankApply");
const { placeHold } = require("./approvalHolds");
const { needsPlatformWriteback, platformApprovalProblem, completeOnPlatform } = require("./platformPending");
const { payoutSlipsRequired, assertPayoutSlips } = require("./payoutSlips");

const actorName = (actor) => String((actor && (actor.username || actor.name)) || "").trim();

/**
 * opts.slips：提现付款回单；opts.auto：系统自动审批（只影响审计怎么记）；
 * opts.guard(plan)：预检之后、占位之前再判一次（同步，抛错就停），自动配对用它确认条件还成立。
 * 出错抛带 status / code 的错误；成功返回 approvePendingTx 的结果，回写过盘方的带 platform_status / platform_via。
 */
async function runApproval(db, companyId, txId, rawBody, actor, { slips = [], auto = false, guard = null } = {}) {
  const body = { ...(rawBody || {}) };
  delete body.payout_slip_count; // 只由这里写，客户端带的不算
  const plan = prepareApproval(db, companyId, txId, body);
  if (guard) guard(plan);
  const releaseHold = placeHold(companyId, plan.pending.tx_id, plan.hold);
  try {
    const problem = platformApprovalProblem(db, companyId, plan.pending);
    if (problem) throw Object.assign(new Error(problem), { status: 409 });
    // 拆分调钱第一批就回写：我方开始付钱了，盘方单要锁住，免得中途被客户取消 / 被驳回退款
    // （那样钱付出去了、会员钱包里的钱也回来了）。之后的批次平台已是 COMPLETED，不再回写。
    const writeback = needsPlatformWriteback(db, companyId, plan.pending);
    // 提现回写盘方时必须附回单（REDEP 除外）：回单只能随这一次 update 发，审完补不了。
    assertPayoutSlips(payoutSlipsRequired(plan.pending, plan.mode, writeback), slips);
    const sendSlips = writeback && plan.mode !== "redeposit" ? slips : [];
    // 落库：盘方标完成之后、本地写账之前进程没了，重启后这个 REF / 这笔钱仍然占着（lib/approvalHolds.js）。
    if (writeback) releaseHold.persist(db);
    const platform = writeback
      ? await completeOnPlatform(db, companyId, plan.pending, auto ? "AUTO" : actorName(actor), { slips: sendSlips })
      : null;
    if (platform && sendSlips.length) body.payout_slip_count = sendSlips.length;
    let result;
    try {
      result = approvePendingTx(db, companyId, txId, body, actor, { auto });
      releaseHold.settled();
    } catch (e) {
      if (platform) {
        releaseHold.keep();
        e.message = `平台已标记完成，但本地入账失败：${e.message}。改好后重新审批即可（不会再回写平台）`;
      }
      throw e;
    }
    return platform ? { ...result, platform_status: platform.status, platform_via: platform.via } : result;
  } catch (e) {
    if (e.platformUnknown) releaseHold.keep();
    throw e;
  } finally {
    releaseHold();
  }
}

module.exports = { runApproval, actorName };
