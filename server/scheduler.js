const { runSync, runPendingIntake, catchUpCompleted } = require("./services/sync");
const { getDb } = require("./db/init");
const { listEnabledCompanies } = require("./lib/companies");
const { intakeStarted, intakeApiOptions, intakeSucceeded, intakeFailed, resetIntakeHealth } = require("./lib/intakeHealth");

// Per-company independent loops. Each company has its own fast lane (near real-time
// today data + stats) and slow lane (full user import + reconcile/prune). Companies
// run fully in parallel, so one slow/failing company can NEVER block the others.
// Fast and slow lanes for the same company are serialized inside runSync's per-company
// chain, so they never corrupt shared sync state.

const timers = new Set();
const started = new Set();
let stopped = false;

// 返回 wake()：正歇着就马上跑下一轮（正在跑的不打断）。
function scheduleLoop(fn, intervalMs, delayMsFn = null) {
  let timer = null;
  const run = async () => {
    timers.delete(timer);
    timer = null;
    if (stopped) return;
    try {
      await fn();
    } catch (e) {
      console.error("[scheduler] loop error:", e.message);
    } finally {
      if (!stopped) {
        const delay = typeof delayMsFn === "function" ? delayMsFn() : intervalMs;
        timer = setTimeout(run, Math.max(intervalMs, Number(delay || intervalMs)));
        timers.add(timer);
      }
    }
  };
  run();
  return () => {
    if (!timer || stopped) return;
    clearTimeout(timer);
    timers.delete(timer);
    run();
  };
}

function isTransientNetworkError(e) {
  const msg = String((e && e.message) || e || "").toLowerCase();
  return msg.includes("network error") || msg.includes("fetch failed") || msg.includes("timeout");
}

function startScheduler(cfg) {
  stopped = false;
  const fastSec = Math.max(4, Number(cfg.syncIntervalSeconds || 6));
  const slowSec = Math.max(20, Number(cfg.slowSyncIntervalSeconds || 45));
  // 接单线默认 1 秒（2026-12-08 提速，原 2 秒）：盘方 PENDING 列表实测 60～150ms 一次。
  const intakeSec = Math.max(1, Number(cfg.pendingIntakeIntervalSeconds || 1));
  const accessDeniedBackoffSec = Math.max(60, Number(cfg.accessDeniedBackoffSeconds || 300));
  const accessDeniedBackoffMaxSec = Math.max(accessDeniedBackoffSec, Number(cfg.accessDeniedBackoffMaxSeconds || 1800));
  const networkBackoffSec = Math.max(fastSec, Number(cfg.networkBackoffSeconds || 60));
  const networkBackoffMaxSec = Math.max(networkBackoffSec, Number(cfg.networkBackoffMaxSeconds || 300));
  const backoff = new Map();
  console.log(
    "[scheduler] per-company parallel loops — fast",
    fastSec + "s",
    "/ slow",
    slowSec + "s",
    "/ intake",
    intakeSec + "s"
  );

  const beginCompany = (companyId) => {
    if (started.has(companyId)) return;
    started.add(companyId);
    console.log("[scheduler] start loops for", companyId);
    const keyOf = (lane) => companyId + ":" + lane;
    const nextDelay = (lane, intervalMs) => {
      const state = backoff.get(keyOf(lane));
      if (!state || !state.until) return intervalMs;
      return Math.max(intervalMs, state.until - Date.now());
    };
    let wakeFast = () => {};
    // 接单线：节奏全在 lib/intakeHealth.js。接回来时补拉断线期间已在盘方审完的单，并把还在断网退避里的快线叫醒。
    let intakeDelay = 0;
    const runIntake = async () => {
      const t0 = Date.now();
      try {
        const res = await runPendingIntake({ companyId, api: intakeApiOptions(companyId) });
        intakeDelay = 0;
        if (!res) return resetIntakeHealth(companyId); // 直连关着：没有接单线，页面不该报断线
        const brokenSince = intakeSucceeded(companyId, { tookMs: Date.now() - t0 });
        if (brokenSince) {
          catchUpCompleted({ companyId, sinceMs: brokenSince, api: { timeoutMs: 10000 } }).catch((e) =>
            console.warn("[intake]", companyId, "补拉已完成的单失败，等快线补：", e.message)
          );
          const fast = backoff.get(keyOf("fast"));
          if (fast && !fast.denied) {
            backoff.delete(keyOf("fast"));
            wakeFast();
          }
        }
      } catch (e) {
        intakeDelay = intakeFailed(companyId, e);
      }
    };
    const runLane = async (lane) => {
      const key = keyOf(lane);
      const state = backoff.get(key);
      if (state && state.until > Date.now()) return;
      try {
        await runSync({ quick: true, lane, companyId });
        if (state) {
          backoff.delete(key);
          console.log("[scheduler]", companyId, lane, "backoff cleared");
        }
      } catch (e) {
        const denied = e.code === "ACCESS_DENIED";
        const transient = !denied && isTransientNetworkError(e);
        if (!denied && !transient) {
          console.error("[scheduler:" + lane + "]", companyId, e.message);
          return;
        }
        const base = denied ? accessDeniedBackoffSec : networkBackoffSec;
        const max = denied ? accessDeniedBackoffMaxSec : networkBackoffMaxSec;
        const prev = backoff.get(key) || { failures: 0, loggedAt: 0 };
        const failures = prev.failures + 1;
        const delaySec = Math.min(max, base * Math.pow(2, Math.min(failures - 1, 4)));
        const until = Date.now() + delaySec * 1000;
        backoff.set(key, { failures, until, denied, loggedAt: Date.now() });
        console.warn(
          "[scheduler]",
          companyId,
          lane,
          denied ? "ACCESS_DENIED" : "network error",
          "- pause",
          delaySec + "s"
        );
      }
    };
    // Access-denied errors are already logged once (with recovery tracking) inside runSync,
    // so we stay silent here to avoid flooding the console every tick during an outage.
    // Fast lane: today tx + tail users + integrity + stats.
    wakeFast = scheduleLoop(() => runLane("fast"), fastSec * 1000, () => nextDelay("fast", fastSec * 1000));
    // 接单线：只拉盘方 PENDING 单进接单区（直连关着时不发请求），不和快线 / 慢线排队。
    intakeStarted(companyId);
    scheduleLoop(runIntake, intakeSec * 1000, () => intakeDelay || intakeSec * 1000);
    // Slow lane: rotating full user import + reconcile/prune. Staggered start.
    const slowDelay = setTimeout(() => {
      scheduleLoop(() => runLane("slow"), slowSec * 1000, () => nextDelay("slow", slowSec * 1000));
    }, 4000);
    timers.add(slowDelay);
  };

  // Discover companies now and periodically (picks up newly added companies live).
  const discover = () => {
    try {
      const companies = listEnabledCompanies(getDb());
      if (!companies.length) {
        console.log("[scheduler] no enabled companies with API credentials");
        return;
      }
      for (const co of companies) beginCompany(co.id);
    } catch (e) {
      console.error("[scheduler] discover error:", e.message);
    }
  };

  discover();
  const disc = setInterval(discover, 60 * 1000);
  timers.add(disc);
}

function stopScheduler() {
  stopped = true;
  for (const t of timers) {
    clearTimeout(t);
    clearInterval(t);
  }
  timers.clear();
  started.clear();
}

module.exports = { startScheduler, stopScheduler };
