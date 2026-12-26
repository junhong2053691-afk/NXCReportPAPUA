// 接单区「对外公布的样子」（2026-12-26 高峰压测，CONTEXT.md「同一份数据只算一次」）。
//
// 积压一千多张时，识别、入队、自动审批每秒改库几十次。每次改动都重算指纹、每个页面来拉时又各自撞上一个新版本，
// 整份列表一秒要重拼十几遍。所以改成按「期」公布：最多每 gapFor 毫秒看一次指纹，变了才算新的一期；
// 同一期内所有页面拿同一份列表。
//
// 不会漏：页面手上的指纹来自某一期，列表一定是**那一期开始之后**拼的，所以至少和指纹一样新；
// 之后的改动会变成下一期，照样推。
// 员工自己动手（审批、驳回、登记、改流水……，任何非 GET）马上另起一期：审完立刻重拉，绝不能又看到刚审掉的那张。

const { memoRead } = require("./readCache");

const MIN_GAP_MS = 250;
const BUSY_GAP_MS = 700;
const BUSY_ROWS = 200;
// 指纹开头就是待审单数。积压越多列表越大，间隔放宽。
const gapFor = (sig) => (parseInt(sig, 10) > BUSY_ROWS ? BUSY_GAP_MS : MIN_GAP_MS);

const snapshots = new WeakMap(); // db → Map(companyId → { sig, at, epoch, dirty })

function stateOf(db, companyId) {
  let byCompany = snapshots.get(db);
  if (!byCompany) snapshots.set(db, (byCompany = new Map()));
  let s = byCompany.get(companyId);
  if (!s) byCompany.set(companyId, (s = { sig: null, at: 0, epoch: 0, dirty: true }));
  return s;
}

/** 当前这一期的指纹。force：推送那边自己已经按 gapFor 节流过，要现算的。 */
function publishedSignature(db, companyId, compute, { force = false, now = Date.now() } = {}) {
  const s = stateOf(db, companyId);
  if (force || s.dirty || s.sig == null || now - s.at >= gapFor(s.sig)) {
    const sig = memoRead(db, `sig:${companyId}`, compute);
    if (s.dirty || sig !== s.sig) s.epoch += 1;
    s.sig = sig;
    s.at = now;
    s.dirty = false;
  }
  return s.sig;
}

/** 列表缓存的 token：同一期共用一份。先把这一期定下来再取。 */
function listEpoch(db, companyId, compute) {
  publishedSignature(db, companyId, compute);
  return stateOf(db, companyId).epoch;
}

/** 员工改了东西：下一次读必须是新的。 */
function markStaffWrite(db, companyId) {
  if (companyId) stateOf(db, companyId).dirty = true;
}

module.exports = { publishedSignature, listEpoch, markStaffWrite, gapFor };
