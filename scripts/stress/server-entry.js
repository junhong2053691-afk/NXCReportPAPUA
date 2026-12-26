// 极限压测的被测进程（只由 scripts/stress/run.js spawn，别直接跑）。
//
// 在隔离的临时库上跑**真的** server/index.js：接单线 / 快线 / 慢线 / OCR / 推送流 / 审批路由全是生产代码。
// 只动三处，都在本进程内存里：
//   1. 登录验证码一律放行（压测机器人要登录；判答案的代码不在测试范围内）；
//   2. 单据图地址 https://cdn.stress.test/... 改去本机假盘方取（pendingReceipt 刻意不认内网地址，
//      压测时不能为它开口子，所以在 fetch 这一层换地址）；
//   3. 每 2 秒往 stdout 打一行 STRESS_METRIC（事件循环延迟、内存），给 run.js 统计。
//   4. STRESS_CPU_PROF=<文件>：收到 IPC 消息 prof-start / prof-stop 时采一段主线程 CPU profile（Windows 上 kill 不会留下 --cpu-prof 的文件）。
// 环境变量 TRADER_DB / TRADER_CONFIG / TRADER_STATE_DIR / TRADER_BACKUP_DIR 由 run.js 指向临时目录。

const path = require("path");
const { monitorEventLoopDelay } = require("perf_hooks");

const root = path.join(__dirname, "..", "..");
const mockPort = Number(process.env.STRESS_MOCK_PORT || 0);
if (!process.env.TRADER_DB || !process.env.TRADER_DB.includes("stress")) {
  console.error("[stress] 拒绝启动：TRADER_DB 没指向压测临时库");
  process.exit(2);
}

const captcha = require(path.join(root, "server", "lib", "captcha.js"));
const createStore = captcha.createCaptchaStore;
captcha.createCaptchaStore = (...args) => {
  const store = createStore(...args);
  store.consume = () => true;
  return store;
};

const CDN = "https://cdn.stress.test/";
const realFetch = globalThis.fetch;
globalThis.fetch = (url, opts) => {
  const u = typeof url === "string" ? url : url instanceof URL ? url.href : url?.url || String(url);
  if (u.startsWith(CDN)) return realFetch(`http://127.0.0.1:${mockPort}/cdn/${u.slice(CDN.length)}`, opts);
  return realFetch(url, opts);
};

process.on("disconnect", () => process.exit(0)); // 压测脚本没了，别留下没人管的服务占着端口

const lag = monitorEventLoopDelay({ resolution: 10 });
lag.enable();
// 有 --expose-gc 时每 30 秒做一次完整 GC，记下 GC 后还留着的堆：分清「真泄漏」和「V8 懒得回收」。
let retainedMb = null;
if (typeof global.gc === "function") {
  setInterval(() => {
    global.gc();
    retainedMb = Math.round(process.memoryUsage().heapUsed / 1048576);
  }, 30000).unref();
}
let lastCpu = process.cpuUsage();
let lastCpuAt = Date.now();
setInterval(() => {
  const mem = process.memoryUsage();
  const cpu = process.cpuUsage(lastCpu);
  const cpuPct = Math.round((cpu.user + cpu.system) / 10 / Math.max(1, Date.now() - lastCpuAt));
  lastCpu = process.cpuUsage();
  lastCpuAt = Date.now();
  const ms = (ns) => Math.round(ns / 1e5) / 10;
  console.log(
    "STRESS_METRIC " +
      JSON.stringify({
        t: Date.now(),
        lag_p50: ms(lag.percentile(50)),
        lag_p99: ms(lag.percentile(99)),
        lag_max: ms(lag.max),
        rss_mb: Math.round(mem.rss / 1048576),
        heap_mb: Math.round(mem.heapUsed / 1048576),
        ext_mb: Math.round(mem.external / 1048576),
        ab_mb: Math.round(mem.arrayBuffers / 1048576),
        retained_mb: retainedMb,
        cpu_pct: cpuPct, // 100 = 占满一个核（含 OCR worker 线程）
      })
  );
  lag.reset();
}, 2000).unref();

if (process.env.STRESS_CPU_PROF) {
  const inspector = new (require("inspector").Session)();
  inspector.connect();
  process.on("message", (msg) => {
    if (msg === "prof-start") inspector.post("Profiler.enable", () => inspector.post("Profiler.start"));
    if (msg === "prof-stop")
      inspector.post("Profiler.stop", (err, r) => {
        if (!err) require("fs").writeFileSync(process.env.STRESS_CPU_PROF, JSON.stringify(r.profile));
      });
  });
}

process.on("unhandledRejection", (e) => console.error("STRESS_FATAL unhandledRejection", e?.stack || e));
process.on("uncaughtException", (e) => {
  console.error("STRESS_FATAL uncaughtException", e?.stack || e);
  process.exit(1);
});

require(path.join(root, "server", "index.js"));
