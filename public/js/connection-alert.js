// 交易页的断线红条 + 声音（2026-12-26 用户要求：断超过 10 秒出红条并响，恢复后自动消失）。
//
// 两种断法，文案不同，因为该找的人不同：
//   server   —— 这台电脑连不上我们的服务器（网络 / 服务器停了）：整个接单区都不动了。
//   platform —— 服务器连不上盘方（/pending-counts 的 intake，lib/intakeHealth.js）：已有的单看得到，新单进不来。
//               kind = denied 时是盘方拒绝访问（出口 IP / 凭证），等没用，要管理员去查。
// 只看轮询的结果：bank-ledger.js 每次拉 /pending-counts?lite=1 都报一次 ok / fail，这里不另起请求。
// **没有失败过就不算断线**：标签页在后台时浏览器会把轮询压到一分钟一次，「很久没成功」不等于断了。
//
// 声音走 alarm.js 的 connection 节奏（响一次、10 分钟再响、点「静音」停 20 分钟），红条在恢复前一直在。
// 纯逻辑 createConnectionWatch 不碰 DOM，测试 server/tests/connection-alert.test.js。

const CONN_DOWN_AFTER_MS = 10 * 1000;
const CONN_MIN_FAILS = 2;
const CONN_ALARM_PREFIX = "bank-connection-alarm";
const CONN_ALARM_SOUND = "/sounds/connection-lost.wav";

const CONN_TEXT = {
  server: { title: "连不上服务器，接单区已停止更新", hint: "正在自动重连，请检查这台电脑的网络" },
  platform: { title: "盘方断线，新单暂时进不来", hint: "正在自动重连，恢复后会补回断线期间的单" },
  denied: { title: "盘方拒绝访问，新单暂时进不来", hint: "请管理员检查服务器出口 IP 白名单和 API 凭证" },
};

/**
 * deps: now()、alarm（alarm.js 的实例）、render(view)、onRecover()。
 * view = null（没断线）或 { kind, seconds, loud }。
 */
function createConnectionWatch(deps) {
  const now = deps.now || function () { return Date.now(); };
  let fails = 0;
  let failingSince = 0;
  let intake = null; // { downSeconds, kind, at }
  let shown = "";

  function current() {
    const t = now();
    if (fails >= CONN_MIN_FAILS && t - failingSince >= CONN_DOWN_AFTER_MS) {
      return { kind: "server", seconds: Math.floor((t - failingSince) / 1000) };
    }
    if (intake) {
      return { kind: intake.kind, seconds: intake.downSeconds + Math.floor((t - intake.at) / 1000) };
    }
    return null;
  }

  function evaluate() {
    const view = current();
    const kind = view ? view.kind : "";
    if (shown && !kind) deps.onRecover();
    shown = kind;
    deps.alarm.update(kind);
    deps.render(view && { kind: view.kind, seconds: view.seconds, loud: deps.alarm.stage() === "loud" });
  }

  return {
    ok: function (status) {
      fails = 0;
      failingSince = 0;
      intake = status && status.down
        ? { downSeconds: Number(status.down_seconds) || 0, kind: status.kind === "denied" ? "denied" : "platform", at: now() }
        : null;
      evaluate();
    },
    // startedAt = 这个请求什么时候发出去的：等了 8 秒才超时的，从发出去那一刻算起。
    fail: function (startedAt) {
      if (!fails) failingSince = startedAt || now();
      fails += 1;
      evaluate();
    },
    mute: function () {
      deps.alarm.acknowledge();
      evaluate();
    },
    // 换公司：盘方那一头是另一家的状态，等下一次轮询再说；服务器那一头不受影响。
    companyChanged: function () {
      intake = null;
      deps.alarm.stop();
      shown = "";
      evaluate();
    },
    tick: evaluate,
  };
}

function connClock(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  const mm = Math.floor(s / 60);
  return (mm >= 60 ? Math.floor(mm / 60) + ":" + String(mm % 60).padStart(2, "0") : String(mm)) + ":" + String(s % 60).padStart(2, "0");
}

// ── 浏览器：DOM 与启动 ──────────────────────────────────────────────

function startConnectionAlert() {
  const root = document.getElementById("connection-alert");
  if (!root || typeof window.createEscalatingAlarm !== "function") return;
  const title = root.querySelector(".connection-alert-title");
  const hint = root.querySelector(".connection-alert-hint");
  const clock = root.querySelector(".connection-alert-clock");
  const mute = root.querySelector(".connection-alert-mute");
  let kind = "";
  const watch = createConnectionWatch({
    alarm: window.createEscalatingAlarm({
      preset: "connection",
      soundSrc: CONN_ALARM_SOUND,
      keyPrefix: CONN_ALARM_PREFIX,
      scope: function () { return (typeof activeCompanyId !== "undefined" && activeCompanyId) || "__current__"; },
    }),
    render: function (view) {
      root.hidden = !view;
      if (!view) {
        kind = "";
        return;
      }
      if (view.kind !== kind) {
        // 只在换了断法时改文案：role="alert" 会把每次改动都念一遍。
        kind = view.kind;
        title.textContent = CONN_TEXT[kind].title;
        hint.textContent = CONN_TEXT[kind].hint;
      }
      clock.textContent = connClock(view.seconds);
      mute.hidden = !view.loud;
    },
    onRecover: function () {
      if (typeof showToast === "function") showToast("已重新连接，断线期间的单正在补回", { tone: "success" });
    },
  });
  mute.addEventListener("click", watch.mute);
  window.addEventListener("company-changed", watch.companyChanged);
  setInterval(watch.tick, 1000);
  window.ConnectionAlert = watch;
}

if (typeof window !== "undefined" && typeof document !== "undefined") {
  document.addEventListener("DOMContentLoaded", startConnectionAlert);
}
if (typeof module !== "undefined" && module.exports) {
  module.exports = { createConnectionWatch, connClock, CONN_TEXT, CONN_DOWN_AFTER_MS };
}
