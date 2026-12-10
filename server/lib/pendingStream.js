// 接单区推送流（GET /api/banks/pending-stream，2026-12-08 提速，规矩见 CONTEXT.md「接单区推送」）。
//
// 交易页原来每 2 秒问一次「接单区变了没」（/pending-counts?lite=1 的 pending_sig），新单平均要多等 1 秒；
// 标签页放到后台时 Chrome 还会把定时器压到最慢 1 分钟一次。现在页面开一条长连接（text/event-stream），
// 服务端一发现本公司的接单区指纹变了就推一行 `event: pending`，页面立刻照旧拉一次计数 + 指纹。
//
// - **只推指纹，不推单据数据**：数据仍走普通接口，每个请求照常经过 sessionGuard / resolveCompany 复核。
//   连接最长活 MAX_LIFETIME_MS，到点服务端主动断开、页面重连，停用 / 撤权的账号最多再收几分钟「去看一眼」。
// - 发现变化两条路：lib/pendingEvents.js 的通知（入队 / 换图 / 盘方状态 / OCR 写回，立刻）+ 每 SCAN_MS
//   一次的指纹巡检（别人审批 / 驳回 / 拆分付款这类没挂通知的改动）。巡检只在这家公司有人连着时才算。
// - 页面的 2 秒轮询保留作后备：推送断了 / 被代理挡了，接单区照样会动。

const { onPendingChanged } = require("./pendingEvents");

const SCAN_MS = 1000;
const HEARTBEAT_MS = 20 * 1000; // Cloudflare 等代理 100 秒没字节就断
const MAX_LIFETIME_MS = 5 * 60 * 1000;
const MAX_CLIENTS = 200;

function createPendingStreamHub({ signatureOf, scanMs = SCAN_MS, heartbeatMs = HEARTBEAT_MS, maxLifetimeMs = MAX_LIFETIME_MS, maxClients = MAX_CLIENTS } = {}) {
  const byCompany = new Map(); // companyId → Set(client)
  let clientCount = 0;
  let scanTimer = null;
  let unsubscribe = null;

  function send(client, sig) {
    if (client.sig === sig) return;
    client.sig = sig;
    client.res.write(`event: pending\ndata: ${JSON.stringify({ sig })}\n\n`);
  }

  function checkCompany(cid) {
    const set = byCompany.get(cid);
    if (!set || !set.size) return;
    let sig;
    try {
      sig = signatureOf(cid);
    } catch (err) {
      return; // 指纹算不出来：这一轮不推，页面还有轮询兜底
    }
    if (sig == null) return;
    for (const client of set) send(client, String(sig));
  }

  function start() {
    if (!unsubscribe) unsubscribe = onPendingChanged((cid) => checkCompany(cid));
    if (!scanTimer) {
      scanTimer = setInterval(() => {
        for (const cid of byCompany.keys()) checkCompany(cid);
      }, scanMs);
      scanTimer.unref?.();
    }
  }

  function stopIfIdle() {
    if (clientCount) return;
    if (scanTimer) clearInterval(scanTimer);
    scanTimer = null;
    if (unsubscribe) unsubscribe();
    unsubscribe = null;
  }

  /** 把这个请求变成本公司的推送流。companyId 必须已由 resolveCompany 复核过（req.companyId）。 */
  function attach(req, res, companyId) {
    const cid = String(companyId || "");
    if (!cid) return res.status(400).json({ error: "请先选择公司" });
    if (clientCount >= maxClients) return res.status(503).json({ error: "推送连接太多，页面会退回轮询" });
    res.status(200);
    res.set({
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders?.();
    req.socket?.setNoDelay?.(true);

    const client = { res, sig: null };
    let set = byCompany.get(cid);
    if (!set) byCompany.set(cid, (set = new Set()));
    set.add(client);
    clientCount += 1;
    start();

    // retry：页面自己管重连，这一行只是给原生 EventSource 的默认值。
    res.write(`retry: 2000\n\n`);
    checkCompany(cid); // 先推一次当前指纹，页面拿它对齐

    const heartbeat = setInterval(() => res.write(`: ping\n\n`), heartbeatMs);
    heartbeat.unref?.();
    const lifetime = setTimeout(() => res.end(), maxLifetimeMs);
    lifetime.unref?.();

    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      clearTimeout(lifetime);
      set.delete(client);
      if (!set.size) byCompany.delete(cid);
      clientCount -= 1;
      stopIfIdle();
    };
    req.on("close", cleanup);
    res.on("close", cleanup);
    res.on("error", cleanup);
  }

  return {
    attach,
    clientCount: () => clientCount,
    checkCompany,
  };
}

module.exports = { createPendingStreamHub, SCAN_MS, HEARTBEAT_MS, MAX_LIFETIME_MS };
