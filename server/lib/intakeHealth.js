// 接单线（scheduler 的 intake）的健康状态与重试节奏（2026-12-26 用户要求「不允许延迟、不允许断开」，
// CONTEXT.md「接单线断线」）。只在进程内存里；重启就从头记。
//
// - 单次请求只等 FAST_TIMEOUT_MS，不在 apiCall 里反复重试：一个卡死的请求以前最多堵住来单 100 秒。
//   盘方真的变慢（连着超时）才放宽到 SLOW_TIMEOUT_MS，否则会一直拉不到。
// - 上一轮很快、这一轮 HEDGE_AFTER_MS 还没回：补发一个，谁先回用谁（platform.js 的 fetchText）。盘方偶尔一个请求慢几秒时，
//   新单不跟着等。盘方本来就慢、或刚失败过就不补发，免得雪上加霜。
// - 断网 / 5xx / 坏回包 / 限流：歇 1、2、3 秒，之后每 3 秒试一次——盘方一恢复几秒内就接回。
// - Invalid Access：15 秒 → 60 秒 → 之后每 5 分钟。频繁重试可能延长 IP 封禁（services/platform.js 的 isAccessDenied），别改密。
// - 超过 DOWN_AFTER_MS 没有成功过一次 = 断线，/pending-counts 带给页面出红条。只看「多久没成功」，
//   所以请求正卡着、还没报错时也算。

const FAST_TIMEOUT_MS = 4000;
const SLOW_TIMEOUT_MS = 10000;
const SLOW_AFTER_TIMEOUTS = 3;
const HEDGE_AFTER_MS = 1000;
const NETWORK_DELAYS_MS = [1000, 2000, 3000];
const DENIED_DELAYS_MS = [15 * 1000, 60 * 1000, 5 * 60 * 1000];
const DOWN_AFTER_MS = 10 * 1000;
const LOG_EVERY_MS = 60 * 1000;

const lanes = new Map(); // companyId → 状态

function lane(companyId, now) {
  let s = lanes.get(companyId);
  if (!s) lanes.set(companyId, (s = { lastOkAt: now, failures: 0, timeouts: 0, slow: false, tookMs: 0, kind: "", loggedAt: 0 }));
  return s;
}

/** 接单线开始跑这家公司：从现在起算「多久没成功」。 */
function intakeStarted(companyId, now = Date.now()) {
  lane(companyId, now);
}

/** 这一轮每个请求等多久。 */
function intakeApiOptions(companyId, now = Date.now()) {
  const s = lane(companyId, now);
  const hedge = !s.slow && !s.failures && s.tookMs < HEDGE_AFTER_MS;
  return { timeoutMs: s.slow ? SLOW_TIMEOUT_MS : FAST_TIMEOUT_MS, maxAttempts: 1, hedgeMs: hedge ? HEDGE_AFTER_MS : 0 };
}

/** 成功一轮。返回刚结束的这段断线是从什么时候开始的（毫秒）；本来就好好的返回 0。 */
function intakeSucceeded(companyId, { tookMs = 0, now = Date.now() } = {}) {
  const s = lane(companyId, now);
  const brokenSince = s.failures > 0 ? s.lastOkAt : 0;
  if (brokenSince) console.log(`[intake] ${companyId} 接回来了（断了 ${Math.round((now - s.lastOkAt) / 1000)} 秒，失败 ${s.failures} 次）`);
  s.lastOkAt = now;
  s.failures = 0;
  s.timeouts = 0;
  s.tookMs = tookMs;
  s.kind = "";
  s.loggedAt = 0;
  // 放宽过的，等盘方真的快回来了才收紧，免得 5 秒一回的盘方在 4 秒和 10 秒之间来回掉。
  if (tookMs < FAST_TIMEOUT_MS / 2) s.slow = false;
  return brokenSince;
}

/** 失败一轮。返回隔多久再试。 */
function intakeFailed(companyId, err, now = Date.now()) {
  const s = lane(companyId, now);
  const kind = err?.code === "ACCESS_DENIED" ? "denied" : "network";
  if (kind !== s.kind) s.failures = 0; // 换了种断法，节奏从头来
  s.kind = kind;
  s.failures += 1;
  if (/timeout after/.test(String(err?.message || ""))) {
    s.timeouts += 1;
    if (s.timeouts >= SLOW_AFTER_TIMEOUTS) s.slow = true;
  }
  const steps = kind === "denied" ? DENIED_DELAYS_MS : NETWORK_DELAYS_MS;
  const delay = steps[Math.min(s.failures, steps.length) - 1];
  if (now - s.loggedAt >= LOG_EVERY_MS) {
    s.loggedAt = now;
    console.warn(`[intake] ${companyId} 拉不到待审单（第 ${s.failures} 次）：${err?.message || err}，${delay / 1000} 秒后再试`);
  }
  return delay;
}

/** 给页面的状态。接单线没跑（直连关着 / 没启动）= null，页面什么都不显示。 */
function intakeStatus(companyId, now = Date.now()) {
  const s = lanes.get(companyId);
  if (!s) return null;
  const silentMs = now - s.lastOkAt;
  const down = silentMs >= DOWN_AFTER_MS;
  return { down, down_seconds: down ? Math.floor(silentMs / 1000) : 0, kind: down ? s.kind || "network" : "" };
}

function resetIntakeHealth(companyId) {
  if (companyId === undefined) lanes.clear();
  else lanes.delete(companyId);
}

module.exports = {
  intakeStarted,
  intakeApiOptions,
  intakeSucceeded,
  intakeFailed,
  intakeStatus,
  resetIntakeHealth,
  FAST_TIMEOUT_MS,
  SLOW_TIMEOUT_MS,
  DOWN_AFTER_MS,
};
