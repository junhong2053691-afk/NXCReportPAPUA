// 接单区「有变化」的进程内通知（2026-12-08 提速，规矩见 CONTEXT.md「接单区推送」）。
//
// 谁会叫 notifyPendingChanged：入队 / 单据换图 / 盘方状态变（bankApply.enqueuePendingTx、
// platformPending.applyPlatformStatus）、OCR 写回（services/slipOcr.js）。谁在听：
// - 交易页的推送流（routes/banks.js 的 GET /pending-stream）：页面收到就立刻拉一次计数 + 指纹；
// - OCR 队列（services/slipOcr.js）：有新单 / 换图就马上开始识别，不等空闲轮询。
//
// 只是「去看一眼」的提示，**不带任何单据数据**：漏一次也只是退回页面 2 秒轮询 / 服务端 1 秒指纹巡检。
// 叫的地方常在事务里，所以这里绝不同步回调：同一家公司在同一个 tick 内的多次通知合并成一次，
// 放到 setImmediate 里发（那时事务早已提交；回滚了也只是让页面白看一眼）。

const listeners = new Set();
const queued = new Map(); // companyId → Set(reason)

function notifyPendingChanged(companyId, reason = "") {
  const cid = String(companyId || "");
  if (!cid || !listeners.size) return;
  let reasons = queued.get(cid);
  if (!reasons) {
    reasons = new Set();
    queued.set(cid, reasons);
    setImmediate(() => {
      queued.delete(cid);
      const list = [...reasons];
      for (const fn of [...listeners]) {
        try {
          fn(cid, list);
        } catch (err) {
          console.warn("[pending-events] listener failed:", err?.message || err);
        }
      }
    });
  }
  if (reason) reasons.add(reason);
}

/** 订阅；返回取消订阅的函数。回调 (companyId, reasons[])。 */
function onPendingChanged(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

module.exports = { notifyPendingChanged, onPendingChanged };
