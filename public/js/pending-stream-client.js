// 接单区推送流的浏览器这一头（服务端 lib/pendingStream.js，CONTEXT.md「接单区推送」）。
// 2026-12-26 从 bank-ledger.js 拆出来：断线重连的规矩要能单独测（server/tests/connection-alert.test.js）。
//
// 用 fetch 读流而不是 EventSource：EventSource 带不了 X-Company-Id 头（每个标签页各管各的公司）。
// 推送只是加速，页面的 2 秒轮询照跑兜底；标签页在后台时定时器会被浏览器压慢，推送不受影响。
//
// 断线：
// - 服务端每 5 分钟主动断一次、网络断了：1 秒后重连，失败翻倍，**最多隔 5 秒**（以前 30 秒）。
// - 连接「假活着」（换 Wi-Fi、电脑睡醒、代理半路没了）时 fetch 不会报错，只是永远没字节：
//   服务端每 20 秒发一次心跳，STALE_MS 没收到任何字节就当它死了，掐掉重连。
// - 网络恢复 / 切回标签页：poke() 马上重连，不等退避。

const STREAM_STALE_MS = 45 * 1000;
const STREAM_RETRY_MIN_MS = 1000;
const STREAM_RETRY_MAX_MS = 5000;

function createPendingStreamClient(options) {
  const opts = options || {};
  const now = opts.now || function () { return Date.now(); };
  const later = opts.setTimeout || function (fn, ms) { return setTimeout(fn, ms); };
  const cancel = opts.clearTimeout || function (t) { clearTimeout(t); };
  const jitter = opts.jitter || function () { return Math.random() * 500; }; // 服务重启后别让所有页面同一刻一起连回来
  let current = null; // { ctl, lastByteAt }
  let retryMs = STREAM_RETRY_MIN_MS;
  let retryTimer = null;

  function open() {
    if (retryTimer) cancel(retryTimer);
    retryTimer = null;
    if (current) current.ctl.abort();
    const mine = { ctl: new AbortController(), lastByteAt: now() };
    current = mine;
    Promise.resolve()
      .then(function () {
        return opts.fetch(opts.url, {
          headers: opts.headers(),
          credentials: "same-origin",
          cache: "no-store",
          signal: mine.ctl.signal,
        });
      })
      .then(async function (res) {
        if (!res.ok || !res.body || !res.body.getReader) throw new Error("HTTP " + res.status);
        retryMs = STREAM_RETRY_MIN_MS;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = "";
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          mine.lastByteAt = now();
          buf += decoder.decode(chunk.value, { stream: true }).replace(/\r\n/g, "\n");
          let cut;
          while ((cut = buf.indexOf("\n\n")) >= 0) {
            const block = buf.slice(0, cut);
            buf = buf.slice(cut + 2);
            if (/^event: pending$/m.test(block)) opts.onSignal(readSig(block));
          }
        }
      })
      .catch(function () {})
      .then(function () {
        if (current !== mine || mine.ctl.signal.aborted) return; // 换公司 / 看门狗已经另开了一条
        const wait = retryMs + jitter();
        retryMs = Math.min(retryMs * 2, STREAM_RETRY_MAX_MS);
        current = null;
        retryTimer = later(open, wait);
      });
  }

  function readSig(block) {
    const m = /^data: (.*)$/m.exec(block);
    try {
      return m ? String(JSON.parse(m[1]).sig || "") : "";
    } catch (_) {
      return "";
    }
  }

  // 每几秒叫一次。返回 true = 刚把一条假活着的连接换掉。
  function watch() {
    if (!current || now() - current.lastByteAt < STREAM_STALE_MS) return false;
    retryMs = STREAM_RETRY_MIN_MS;
    open();
    return true;
  }

  // 网络恢复 / 切回标签页：正歇着就马上连；连着但超过一个心跳没动静的也换一条。
  function poke() {
    if (current && now() - current.lastByteAt < STREAM_STALE_MS / 2) return;
    retryMs = STREAM_RETRY_MIN_MS;
    open();
  }

  return { open: open, watch: watch, poke: poke };
}

if (typeof window !== "undefined") window.createPendingStreamClient = createPendingStreamClient;
if (typeof module !== "undefined" && module.exports) {
  module.exports = { createPendingStreamClient, STREAM_STALE_MS, STREAM_RETRY_MAX_MS };
}
