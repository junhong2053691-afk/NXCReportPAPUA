// 每个库连接一份「SQL → 编译好的语句」。只给**按待审单逐行跑**的几条查询用：
// 编译一条约 0.25ms、执行只要 0.03～0.09ms，积压 300 张时逐行重新 prepare 会把接单区列表拖慢一倍多（2026-12-25 压测）。
// SQL 必须是写死的几条（别把变量拼进去，否则缓存只增不减）。
const caches = new WeakMap();

function cachedStmt(db, sql) {
  let bySql = caches.get(db);
  if (!bySql) caches.set(db, (bySql = new Map()));
  let stmt = bySql.get(sql);
  if (!stmt) bySql.set(sql, (stmt = db.prepare(sql)));
  return stmt;
}

module.exports = { cachedStmt };