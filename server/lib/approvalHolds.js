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
// 只在本进程内存里：服务就是单进程（scheduler / 审批 / OCR 都在一个 Node 里），重启时没有在途的回写，
// 占位跟着清空正好。写账事务里的余额复查（docs/adr/0001）照旧，占位只是让它不再被别的审批撞上。

const holds = new Map(); // `${companyId}:${txId}` → { companyId, txId, ref, banks: Map<bankId, cents> }

const keyOf = (companyId, txId) => `${companyId}:${txId}`;

/** 别的审批占着这个户口多少钱（分）。exceptTxId = 自己，不算。 */
function heldCentsForBank(companyId, bankId, exceptTxId = "") {
  let total = 0;
  for (const h of holds.values()) {
    if (h.companyId !== String(companyId) || h.txId === String(exceptTxId)) continue;
    total += h.banks.get(Number(bankId)) || 0;
  }
  return total;
}

/** 占着这个 REF 的别的平台单号，没有返回 ""。 */
function refHeldBy(companyId, ref, exceptTxId = "") {
  if (!ref) return "";
  for (const h of holds.values()) {
    if (h.companyId === String(companyId) && h.ref === ref && h.txId !== String(exceptTxId)) return h.txId;
  }
  return "";
}

/**
 * 占位，返回释放函数（可重复调用）。hold = { ref, banks: [[bankId, cents], …] }。
 * 同一张单已经有人占着（两个人同时点审批）→ 409，和回写进行中的提示同一句。
 */
function placeHold(companyId, txId, hold = {}) {
  const key = keyOf(companyId, txId);
  if (holds.has(key)) {
    throw Object.assign(new Error("这张单正在提交到平台，请稍候再看"), { status: 409 });
  }
  const banks = new Map();
  for (const [bankId, c] of hold.banks || []) {
    if (Number(bankId) && c > 0) banks.set(Number(bankId), (banks.get(Number(bankId)) || 0) + c);
  }
  const entry = { companyId: String(companyId), txId: String(txId), ref: String(hold.ref || ""), banks };
  holds.set(key, entry);
  return () => {
    if (holds.get(key) === entry) holds.delete(key);
  };
}

function clearHolds() {
  holds.clear();
}

module.exports = { heldCentsForBank, refHeldBy, placeHold, clearHolds };
