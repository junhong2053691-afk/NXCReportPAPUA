// 断线红条 + 推送流重连（2026-12-26 用户要求：断超过 10 秒出红条并响，恢复后自动消失、自动接回）。
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..", "..");
const { createConnectionWatch, connClock, CONN_TEXT } = require("../../public/js/connection-alert");
const { createPendingStreamClient, STREAM_STALE_MS, STREAM_RETRY_MAX_MS } = require("../../public/js/pending-stream-client");
const { createEscalatingAlarm, ALARM_PRESETS } = require("../../public/js/alarm");

function harness() {
  let t = 1_000_000;
  const plays = [];
  const store = {};
  const views = [];
  let recovered = 0;
  const now = () => t;
  const alarm = createEscalatingAlarm({
    preset: "connection",
    scope: "alpha",
    now,
    autoTick: false,
    autoUnlock: false,
    storage: { getItem: (k) => store[k] ?? null, setItem: (k, v) => (store[k] = v), removeItem: (k) => delete store[k] },
    createAudio: () => ({ play: () => void plays.push(t), pause() {} }),
  });
  const watch = createConnectionWatch({ now, alarm, render: (v) => views.push(v), onRecover: () => (recovered += 1) });
  return { watch, plays, view: () => views[views.length - 1], recovered: () => recovered, go: (ms) => ((t += ms), watch.tick()), now };
}
const UP = { down: false, down_seconds: 0, kind: "" };

test("连不上服务器：满 10 秒才出红条、响一声；恢复就消失并提示一次", () => {
  const h = harness();
  h.watch.ok(UP);
  h.watch.fail(h.now());
  h.go(2000);
  h.watch.fail(h.now());
  h.go(7000);
  assert.equal(h.view(), null, "9 秒：还不算断线");
  h.go(1000);
  assert.deepEqual(h.view(), { kind: "server", seconds: 10, loud: true });
  assert.equal(h.plays.length, 1);
  h.go(60 * 1000);
  assert.equal(h.plays.length, 1, "不循环响");
  h.go(9 * 60 * 1000);
  assert.equal(h.plays.length, 2, "10 分钟后再响");
  h.watch.ok(UP);
  assert.equal(h.view(), null);
  assert.equal(h.recovered(), 1);
  h.watch.ok(UP);
  assert.equal(h.recovered(), 1, "只提示一次");
});

test("等 8 秒才超时的请求从发出去那一刻算起", () => {
  const h = harness();
  const sent = h.now();
  h.go(8000);
  h.watch.fail(sent);
  h.go(2000);
  h.watch.fail(h.now());
  assert.equal(h.view()?.kind, "server");
});

test("只失败一次、或者后台标签页很久没轮询，都不算断线", () => {
  const h = harness();
  h.watch.ok(UP);
  h.go(5 * 60 * 1000);
  assert.equal(h.view(), null, "没失败过");
  h.watch.fail(h.now());
  h.go(60 * 1000);
  assert.equal(h.view(), null, "只失败一次");
  h.watch.ok(UP);
  h.watch.fail(h.now());
  h.go(3000);
  assert.equal(h.view(), null, "成功过就重新算");
  assert.equal(h.plays.length, 0);
});

test("盘方断线：照服务端说的显示，秒数自己往上走；拒绝访问用另一句话", () => {
  const h = harness();
  h.watch.ok({ down: true, down_seconds: 12, kind: "network" });
  assert.deepEqual(h.view(), { kind: "platform", seconds: 12, loud: true });
  h.go(3000);
  assert.equal(h.view().seconds, 15);
  h.watch.ok({ down: true, down_seconds: 16, kind: "denied" });
  assert.equal(h.view().kind, "denied");
  assert.equal(h.plays.length, 2, "换了断法是新问题");
  h.watch.ok(null); // 直连关了：没有接单线
  assert.equal(h.view(), null);
});

test("静音只停声音，红条一直在；换公司不留上一家的状态、也不误报「已重新连接」", () => {
  const h = harness();
  h.watch.ok({ down: true, down_seconds: 12, kind: "network" });
  h.watch.mute();
  assert.deepEqual(h.view(), { kind: "platform", seconds: 12, loud: false });
  h.go(19 * 60 * 1000);
  assert.equal(h.plays.length, 1);
  h.go(60 * 1000);
  assert.equal(h.plays.length, 2, "静音 20 分钟到了还没恢复，再响");
  h.watch.companyChanged();
  assert.equal(h.view(), null);
  assert.equal(h.recovered(), 0);
});

test("connection 节奏：立刻响、10 分钟一次、不循环；时钟格式", () => {
  assert.deepEqual(ALARM_PRESETS.connection, { firstDelayMs: 0, repeatMs: 600000, snoozeMs: 1200000, continuous: false });
  assert.equal(connClock(9), "0:09");
  assert.equal(connClock(75), "1:15");
  assert.equal(connClock(3675), "1:01:15");
});

test("页面接好了：红条在交易页、脚本在 bank-ledger.js 之前、声音文件在、文案都在字典里", () => {
  const index = fs.readFileSync(path.join(root, "server", "index.js"), "utf8");
  assert.match(index, /id="connection-alert" hidden role="alert"/);
  const scripts = index.match(/const BANK_LEDGER_SCRIPTS = (\[.*\]);/)[1];
  assert.ok(scripts.indexOf("pending-stream-client.js") < scripts.indexOf("bank-ledger.js"));
  assert.ok(scripts.indexOf("connection-alert.js") < scripts.indexOf("bank-ledger.js"));
  assert.ok(fs.statSync(path.join(root, "public", "sounds", "connection-lost.wav")).size > 1000);
  const dict = fs.readFileSync(path.join(root, "public", "js", "i18n.js"), "utf8");
  for (const { title, hint } of Object.values(CONN_TEXT)) {
    assert.ok(dict.includes(`"${title}"`), title);
    assert.ok(dict.includes(`"${hint}"`), hint);
  }
  const page = fs.readFileSync(path.join(root, "public", "js", "bank-ledger.js"), "utf8");
  assert.match(page, /pending-counts\?lite=1", \{ bg: true, signal: AbortSignal\.timeout/, "轮询必须有超时");
});

// ---- 推送流客户端 ----
function streamHarness() {
  let t = 0;
  const timers = [];
  const conns = [];
  const signals = [];
  const client = createPendingStreamClient({
    url: "/s",
    now: () => t,
    jitter: () => 0,
    setTimeout: (fn, ms) => {
      const timer = { fn, at: t + ms };
      timers.push(timer);
      return timer;
    },
    clearTimeout: (timer) => void timers.splice(timers.indexOf(timer), 1),
    headers: () => ({}),
    onSignal: (sig) => signals.push(sig),
    fetch: async (_url, { signal }) => {
      const conn = { signal };
      conns.push(conn);
      if (conn.refuse || streamHarness.refuse) throw new TypeError("fetch failed");
      const body = new ReadableStream({
        start(c) {
          conn.push = (s) => c.enqueue(new TextEncoder().encode(s));
          conn.end = () => c.close();
          signal.addEventListener("abort", () => c.error(new DOMException("aborted", "AbortError")));
        },
      });
      return new Response(body, { status: 200 });
    },
  });
  const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  };
  const go = async (ms) => {
    t += ms;
    for (const timer of timers.filter((x) => x.at <= t)) {
      timers.splice(timers.indexOf(timer), 1);
      timer.fn();
    }
    await settle();
  };
  return { client, conns, signals, timers, go, settle };
}

test("推送流：收到新指纹就交给页面；服务端断开 1 秒后重连", async () => {
  const h = streamHarness();
  h.client.open();
  await h.settle();
  h.conns[0].push('retry: 2000\n\nevent: pending\ndata: {"sig":"3:ab"}\n\n: ping\n\n');
  await h.settle();
  assert.deepEqual(h.signals, ["3:ab"]);
  h.conns[0].end();
  await h.settle();
  assert.equal(h.conns.length, 1);
  await h.go(1000);
  assert.equal(h.conns.length, 2);
});

test("推送流「假活着」：45 秒一个字节都没有就掐掉重连；有心跳就不动", async () => {
  const h = streamHarness();
  h.client.open();
  await h.settle();
  await h.go(20000);
  h.conns[0].push(": ping\n\n");
  await h.settle();
  await h.go(STREAM_STALE_MS - 1);
  assert.equal(h.client.watch(), false);
  await h.go(1);
  assert.equal(h.client.watch(), true);
  await h.settle();
  assert.equal(h.conns.length, 2);
  assert.ok(h.conns[0].signal.aborted);
  assert.equal(h.timers.length, 0, "旧连接被掐掉不能再排一次重连");
});

test("推送流一直连不上：最多隔 5 秒再试；网络恢复马上连", async () => {
  const h = streamHarness();
  streamHarness.refuse = true;
  try {
    h.client.open();
    await h.settle();
    for (let i = 0; i < 6; i++) await h.go(STREAM_RETRY_MAX_MS);
    assert.equal(h.conns.length, 7, "每 5 秒至少试一次");
  } finally {
    streamHarness.refuse = false;
  }
  h.client.poke();
  await h.settle();
  assert.equal(h.conns.length, 8);
  assert.equal(h.timers.length, 0);
  h.client.poke();
  await h.settle();
  assert.equal(h.conns.length, 8, "连得好好的，切标签页不用重连");
});
