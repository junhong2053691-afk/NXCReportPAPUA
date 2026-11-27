// 实时交易页（/transactions.html）的 REF 列（CONTEXT.md「单据 REF」，2026-11-23 用户定）。
//
// REF 只存在两处：接单区草稿 bank_tx_pending.slip_ref、入账后的 bank_ledger.slip_ref（有查重、有审计）。
// 这一页只读、不另存第三份：按平台单号（transactions.id = bank_tx_pending.tx_id = bank_ledger.tx_id）
// 把这一页的行补上 REF，修改去交易记录页 / 接单区。纯读库，不改 transactions（同步每轮 upsert 那张表）。

const CHUNK = 400; // SQLite 默认最多 999 个参数，留余量

function chunks(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/**
 * 给 rows（transactions 表的行）补：
 *   slip_ref       入账流水上的 REF（一单拆成几行时去重后用「, 」连起来）；
 *   slip_ref_date  最早那条有 REF 的流水的入账日期（YYYY-MM-DD），交易记录页按它定位；
 *   pending_open   这张单还在接单区待处理；
 *   pending_ref    接单区的 REF 草稿（只在 pending_open 时给）。
 */
function attachTransactionRefs(db, companyId, rows) {
  const ids = [...new Set((rows || []).map((r) => String(r.id || "")).filter(Boolean))];
  const ledger = new Map();
  const pending = new Map();
  for (const part of chunks(ids, CHUNK)) {
    const marks = part.map(() => "?").join(",");
    for (const r of db
      .prepare(
        `SELECT tx_id, GROUP_CONCAT(DISTINCT slip_ref) AS refs, SUBSTR(MIN(entry_time), 1, 10) AS entry_date
         FROM bank_ledger
         WHERE company_id = ? AND tx_id IN (${marks}) AND COALESCE(slip_ref, '') <> ''
         GROUP BY tx_id`
      )
      .all(companyId, ...part)) {
      ledger.set(String(r.tx_id), r);
    }
    for (const r of db
      .prepare(
        `SELECT tx_id, slip_ref FROM bank_tx_pending
         WHERE company_id = ? AND state = 'pending' AND tx_id IN (${marks})`
      )
      .all(companyId, ...part)) {
      pending.set(String(r.tx_id), r);
    }
  }
  return (rows || []).map((row) => {
    const id = String(row.id || "");
    const hit = ledger.get(id);
    const open = pending.get(id);
    return {
      ...row,
      slip_ref: hit ? String(hit.refs || "").split(",").filter(Boolean).join(", ") : "",
      slip_ref_date: hit ? String(hit.entry_date || "") : "",
      pending_open: Boolean(open),
      pending_ref: open ? String(open.slip_ref || "") : "",
    };
  });
}

module.exports = { attachTransactionRefs };
