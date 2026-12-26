// 高频只读接口的结果缓存（2026-12-26 高峰压测，CONTEXT.md「接单区推送」）。
//
// 15 个员工各开一个交易页，来一张单就是 18 份一模一样的「列表 + 计数 + 日报」各算一遍，服务主线程 98% 时间花在这里，
// 新单要排队十几秒才轮到推给页面。同一家公司、数据库没变过，结果必然一样——算一次，大家共用。
//
// 新鲜度靠数据库自己的版本号，**不靠谁记得来清缓存**：
//   - total_changes()：本连接改过的行数，任何一条 INSERT / UPDATE / DELETE 都会变大；
//   - PRAGMA data_version：别的连接（运维脚本等）提交过改动就变。
// 两个都没变 = 库没动过。只要动过一行就重算，所以不会读到旧账。
// 不来自主库的东西（日期、OCR 开没开、接单线健康状态）必须写进 key；另有 MAX_AGE_MS 兜底。
// 只在进程内存里：服务是单进程，和 approvalHolds 同一个前提。

const crypto = require("crypto");
const zlib = require("zlib");
const { promisify } = require("util");
const { cachedStmt } = require("./stmtCache");

const gzip = promisify(zlib.gzip);
const MAX_AGE_MS = 5000;
const MAX_ENTRIES = 200;
const GZIP_MIN_BYTES = 2048;

const caches = new WeakMap(); // db → Map(key → { version, at, value })

function dbVersion(db) {
  const changes = cachedStmt(db, "SELECT total_changes() AS n").get().n;
  const external = cachedStmt(db, "PRAGMA data_version").get().data_version;
  return `${changes}/${external}`;
}

/** 数据库没变过就给上次的结果，变过就重算。compute 必须是同步的，返回值大家共用，**不许改它**。 */
// token：不看数据库版本、改看它变没变——只给接单区列表用「第几期」（lib/intakeSnapshot.js）。
// 别把期号拼进 key：每一期都会多留一份几百 KB 的旧列表。
function memoRead(db, key, compute, { now = Date.now, token = null } = {}) {
  let cache = caches.get(db);
  if (!cache) caches.set(db, (cache = new Map()));
  // 版本在 compute 之前取：compute 自己写了库（例如把过期的跳过单标成 expired），下一次就会重算。
  const version = token == null ? dbVersion(db) : token;
  const t = now();
  const hit = cache.get(key);
  if (hit && hit.version === version && t - hit.at < MAX_AGE_MS) return hit.value;
  const value = compute();
  cache.delete(key);
  cache.set(key, { version, at: t, value });
  if (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value);
  return value;
}

// 单量越大越慢的结果（今日报表、渠道列表）另外限速：重算占主线程的时间不超过约一成。
// 2026-12-26 长跑：一天两万多条流水时报表算一次 0.2 秒，18 个页面每 5 秒各拉一次、每审一张又拉一次，
// 光它就占掉主线程八成。离上次重算太近就等一等，等的人共用下一次——**那一次一定在请求到了之后才算**，
// 所以员工审完一张马上拉，看到的必然含自己那张；只是单量很大时晚不到 PACE_MAX_MS。
const PACE_FACTOR = 9;
const PACE_MAX_MS = 1500;

function pacedRead(db, key, compute, { now = Date.now } = {}) {
  let cache = caches.get(db);
  if (!cache) caches.set(db, (cache = new Map()));
  const run = () => {
    const version = dbVersion(db);
    const hit = cache.get(key);
    if (hit && hit.version === version && now() - hit.at < MAX_AGE_MS) return hit.value;
    const started = performance.now();
    const value = compute();
    cache.delete(key);
    cache.set(key, { version, at: now(), value, cost: performance.now() - started, next: null });
    if (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value);
    return value;
  };
  const hit = cache.get(key);
  if (!hit || hit.version === dbVersion(db)) return run();
  const wait = hit.at + Math.min(PACE_MAX_MS, hit.cost * PACE_FACTOR) - now();
  if (wait <= 0) return run();
  if (!hit.next) hit.next = new Promise((resolve) => setTimeout(resolve, wait)).then(run);
  return hit.next;
}

/**
 * res.json 的共用版：同一份结果只序列化、只算 ETag、只压缩一次。
 * 积压几百张时列表有几百 KB，压缩后约十分之一——十几个员工同时拉，VPS 的带宽才扛得住。
 */
async function sendSharedJson(req, res, db, key, compute, opts) {
  const read = opts?.paced ? pacedRead : memoRead;
  const entry = await read(db, `json:${key}`, () => {
    const body = Buffer.from(JSON.stringify(compute()));
    return { body, etag: `W/"${body.length.toString(16)}-${crypto.createHash("sha1").update(body).digest("base64url")}"`, gz: null };
  }, opts);
  res.set("Content-Type", "application/json; charset=utf-8");
  res.set("ETag", entry.etag);
  res.vary("Accept-Encoding");
  if (entry.body.length < GZIP_MIN_BYTES || !/\bgzip\b/.test(String(req.headers["accept-encoding"] || ""))) {
    return res.send(entry.body);
  }
  if (!entry.gz) entry.gz = gzip(entry.body, { level: 1 });
  const packed = await entry.gz;
  if (res.destroyed) return undefined;
  res.set("Content-Encoding", "gzip");
  return res.send(packed);
}

module.exports = { memoRead, pacedRead, sendSharedJson, dbVersion, MAX_AGE_MS, PACE_MAX_MS };
