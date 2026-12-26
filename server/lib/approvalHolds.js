// 审批占位（2026-12-09 极限压测发现，scripts/stress/run.js）。
//
// 审批的顺序是「本地预检 → await 盘方标完成 → 本地写账」（routes/banks.js）。预检和写账之间隔着一次网络请求
// （平常 0.1 秒，带回单上传最长 60 秒），这段时间里别的审批的预检看不到「这张单马上要用掉的东西」：
//   - 同一个单据 REF 的两张充值单同时审：两张预检都过 → 盘方两张都上分 → 本地第二张写账才撞 REF 重复。
//     会员被加了两次钱，本地只记一笔（压测第一次短跑就撞上）。
//   - 同一个户口两张提现同时审，各自够付、加起来不够：两张都在盘方完成 → 第二张写账时余额闸拦下。
//     客户已经收到钱（回单都附了），本地却没记这笔出账。
// 所以预检一过就在内存里占位（REF、户口要付出去的金额 + 手续费），写账完成或失败后释放；别的审批预检时
// 把别人的占位算进去，撞上就在回写盘方**之前**拦下。预检和占位之间没有 await，JS 单线程，插不进别的请求。
//
// 判断只看本进程内存：服务就是单进程（scheduler / 审批 / OCR 都在一个 Node 里）。写账事务里的余额复查
// （docs/adr/0001）照旧，占位只是让它不再被别的审批撞上。
//
// **结果没落定的占位不能放**（2026-12-26 压测强杀场景撞出来的）：盘方刚给 A 上了分、回包还没到，服务就被杀了。
// 重启后内存空了，流水里也还没有 A 的 REF，用同一张单据的 B 照样能审——盘方上两次分。所以：
//   - 回写盘方之前把占位写进 bank_tx_pending.approval_hold（persist），有结果才清掉；重启时 restoreHolds 读回来；
//   - 盘方已完成但本地没写成账、或查不到盘方结果：占位留着（keep），叫「悬着的占位」；
//   - 悬着的占位什么时候放：那张单自己再审批成功；它离开待处理（驳回 / 跳过 / 删掉）；或者过了 ORPHAN_SETTLE_MS
//     盘方仍说它是待审（那次回写确实没生效，releaseIfStillOpen）。
// 不改「什么算重复」：占的还是同一个 REF、同一笔钱，只是进程没了它还在。

// claimRef：钱包单认领的那笔登记的银行 REF（和单据上的长码不同）。两张钱包单抢同一笔登记时靠它拦在回写之前。
const holds = new Map(); // `${companyId}:${txId}` → { companyId, txId, ref, claimRef, banks: Map<bankId, cents>, at, orphan, db }
// 回写最长等 60 秒（带回单），再宽一点：这之后盘方还说待审，那次请求就不会再生效了。
const ORPHAN_SETTLE_MS = 90 * 1000;

const keyOf = (companyId, txId) => `${companyId}:${txId}`;

function save(entry) {
  entry.db
    .prepare("UPDATE bank_tx_pending SET approval_hold = ? WHERE company_id = ? AND tx_id = ?")
    .run(JSON.stringify({ ref: entry.ref, claim_ref: entry.claimRef, banks: [...entry.banks], at: entry.at }), entry.companyId, entry.txId);
}

function clearSaved(entry) {
  if (!entry.db) return;
  entry.db
    .prepare("UPDATE bank_tx_pending SET approval_hold = '' WHERE company_id = ? AND tx_id = ? AND approval_hold <> ''")
    .run(entry.companyId, entry.txId);
}

/** 还算数的、别的单的占位。悬着的那些先看单子还在不在待处理，不在就放掉。 */
function liveHolds(companyId, exceptTxId) {
  const live = [];
  for (const [key, h] of holds) {
    if (h.companyId !== String(companyId) || h.txId === String(exceptTxId)) continue;
    if (h.orphan) {
      const row = h.db.prepare("SELECT state FROM bank_tx_pending WHERE company_id = ? AND tx_id = ?").get(h.companyId, h.txId);
      if (!row || row.state !== "pending") {
        holds.delete(key);
        clearSaved(h);
        continue;
      }
    }
    live.push(h);
  }
  return live;
}

/** 别的审批占着这个户口多少钱（分）。exceptTxId = 自己，不算。 */
function heldCentsForBank(companyId, bankId, exceptTxId = "") {
  let total = 0;
  for (const h of liveHolds(companyId, exceptTxId)) total += h.banks.get(Number(bankId)) || 0;
  return total;
}

/** 占着这个 REF 的别的平台单号，没有返回 ""。 */
function refHeldBy(companyId, ref, exceptTxId = "") {
  if (!ref) return "";
  const hit = liveHolds(companyId, exceptTxId).find((h) => h.ref === ref || h.claimRef === ref);
  return hit ? hit.txId : "";
}

/** 这张单的占位是不是悬着的（结果没落定、没人正在提交）：提示文案要说清楚该怎么办。 */
function isOrphanHold(companyId, txId) {
  return Boolean(holds.get(keyOf(companyId, txId))?.orphan);
}

/**
 * 占位，返回释放函数（可重复调用）。hold = { ref, claimRef, banks: [[bankId, cents], …] }。
 * 同一张单已经有人占着（两个人同时点审批）→ 409，和回写进行中的提示同一句；它自己悬着的占位由这次接手。
 * release.persist(db)：回写盘方之前调，占位落库；release.keep()：结果没落定，release() 时留成悬着的；
 * release.settled()：这张单已经写成账，之前悬着的也一起清。
 */
function placeHold(companyId, txId, hold = {}) {
  const key = keyOf(companyId, txId);
  const prev = holds.get(key) || null;
  if (prev && !prev.orphan) {
    throw Object.assign(new Error("这张单正在提交到平台，请稍候再看"), { status: 409 });
  }
  const banks = new Map();
  for (const [bankId, c] of hold.banks || []) {
    if (Number(bankId) && c > 0) banks.set(Number(bankId), (banks.get(Number(bankId)) || 0) + c);
  }
  const entry = {
    companyId: String(companyId), txId: String(txId), ref: String(hold.ref || ""),
    claimRef: String(hold.claimRef || ""), banks,
    at: Date.now(), orphan: false, db: null,
  };
  holds.set(key, entry);
  let unresolved = prev; // 释放之后还要留着的那一份：上一次没落定的，或者这一次的
  const release = () => {
    if (holds.get(key) !== entry) return;
    if (unresolved === entry) {
      entry.orphan = true;
    } else if (unresolved) {
      // 上一次回写的结果还是没落定，这次又没审成：退回上一次的占位。
      holds.set(key, unresolved);
      if (entry.db) save(unresolved);
    } else {
      holds.delete(key);
      clearSaved(entry);
    }
  };
  release.persist = (db) => {
    if (!entry.ref && !banks.size) return; // REDEP、调钱没有要占的东西
    entry.db = db;
    save(entry);
  };
  release.keep = () => {
    if (entry.db) unresolved = entry;
  };
  release.settled = () => {
    if (prev && !entry.db) entry.db = prev.db;
    unresolved = null;
  };
  return release;
}

/** 启动时（同步、自动配对、接受请求之前）把上次没落定的占位读回来。返回读回几条。 */
function restoreHolds(db) {
  let n = 0;
  const rows = db
    .prepare("SELECT company_id, tx_id, approval_hold FROM bank_tx_pending WHERE state = 'pending' AND approval_hold <> ''")
    .all();
  for (const row of rows) {
    const key = keyOf(row.company_id, row.tx_id);
    if (holds.has(key)) continue;
    let saved;
    try {
      saved = JSON.parse(row.approval_hold);
    } catch (_) {
      console.warn("[approval] 占位读不出来，跳过：", row.tx_id);
      continue;
    }
    holds.set(key, {
      companyId: String(row.company_id), txId: String(row.tx_id), ref: String(saved.ref || ""),
      claimRef: String(saved.claim_ref || ""),
      banks: new Map(saved.banks || []), at: Number(saved.at) || 0, orphan: true, db,
    });
    n += 1;
  }
  return n;
}

/** 盘方的待审名单（askedAt 时发出的请求）里还有它：悬着的占位过了 ORPHAN_SETTLE_MS 就能放。 */
function releaseIfStillOpen(companyId, txIds, askedAt) {
  if (!holds.size) return;
  for (const txId of txIds) {
    const key = keyOf(companyId, txId);
    const h = holds.get(key);
    if (!h?.orphan || askedAt - h.at < ORPHAN_SETTLE_MS) continue;
    holds.delete(key);
    clearSaved(h);
  }
}

function clearHolds() {
  holds.clear();
}

module.exports = {
  ORPHAN_SETTLE_MS, heldCentsForBank, refHeldBy, isOrphanHold, placeHold, restoreHolds, releaseIfStillOpen, clearHolds,
};
