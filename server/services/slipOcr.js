// 单据 OCR 后台队列（CONTEXT.md「单据 REF」）：待处理的充值单有单据图就在服务端本地识别一次，
// 把 REF 填成建议值（slip_ref_source = 'ocr'），金额 / 收款账号存着给接单区比对。
//
// - 识别用本地 tesseract.js（单据不出服务器）。英文模型首次使用时从 cdn.jsdelivr.net 下载，
//   缓存在 state 目录（lib/paths.stateDir）。
// - 网络请求（取图）和识别都不在事务里；写回是一条带条件的 UPDATE：识别期间单子被处理了 / 换了图就不写。
// - 员工手填过的 REF（slip_ref_source = 'manual'）绝不覆盖；OCR 结果照样存着，接单区拿来比对。
// - 同一张图只识别一次；失败最多试 MAX_ATTEMPTS 次，两次之间至少隔 RETRY_MS。
// - 这里只给建议值，入账永远要员工点审批（审批时那一步的 REF 闸见 lib/slipRef.js）。

const { fetchReceipt } = require("../lib/pendingReceipt");
const { parseSlipText, refConfidence } = require("../lib/slipOcr");
const { notifyPendingChanged, onPendingChanged } = require("../lib/pendingEvents");

const MAX_ATTEMPTS = 3;
const RETRY_MS = 60 * 1000;
// 2026-12-02 PAPUA 每秒都有单：原来每 5 秒一轮、一轮 2 张、单线程，单子平均要先干等 2.5 秒，
// 量一大还会越积越多。改成「有活就一直做、做完才歇 IDLE_MS」+ 多个识别 worker 并行。
// 实测单张识别约 0.5 秒、取图约 0.15 秒，2 个 worker 每秒能做 4 张左右。
const IDLE_MS = 1000;
const PER_TICK = 2;
const ENGINE_RETRY_MS = 5 * 60 * 1000;

// SQLite datetime('now') 的格式：'YYYY-MM-DD HH:MM:SS'（UTC）。
const sqlUtc = (ms) => new Date(ms).toISOString().replace("T", " ").slice(0, 19);

function pickRows(db, limit, nowMs) {
  return db
    .prepare(
      `SELECT id, company_id, tx_id, attachment_url, ocr_attachment_url, ocr_attempts, ocr_status
       FROM bank_tx_pending
       WHERE state = 'pending' AND tx_type = 'DEPOSIT' AND attachment_url <> ''
         AND (
           ocr_attachment_url <> attachment_url
           OR (ocr_status = 'failed' AND ocr_attempts < ? AND ocr_at <= ?)
         )
       ORDER BY id ASC
       LIMIT ?`
    )
    .all(MAX_ATTEMPTS, sqlUtc(nowMs - RETRY_MS), limit);
}

function writeResult(db, row, result, nowMs) {
  const { ref, amount, account } = parseSlipText(result?.text);
  const conf = refConfidence(result?.words, ref);
  // 只在单子还是同一张图、还在待处理时写回。REF 建议值：之前是空的或本来就是 OCR 填的才动；
  // 新图认不出 REF 时把旧图的 OCR 建议清掉（它属于旧图）。
  return db
    .prepare(
      `UPDATE bank_tx_pending SET
         ocr_status = 'done', ocr_attachment_url = attachment_url, ocr_attempts = 0, ocr_error = '',
         ocr_ref = ?, ocr_amount = ?, ocr_account = ?, ocr_ref_conf = ?, ocr_at = ?,
         slip_ref = CASE WHEN slip_ref_source = 'ocr' OR (slip_ref_source = '' AND slip_ref = '') THEN ? ELSE slip_ref END,
         slip_ref_source = CASE
           WHEN slip_ref_source = 'ocr' OR (slip_ref_source = '' AND slip_ref = '') THEN (CASE WHEN ? <> '' THEN 'ocr' ELSE '' END)
           ELSE slip_ref_source END
       WHERE id = ? AND state = 'pending' AND attachment_url = ?`
    )
    .run(ref, amount, account, conf, sqlUtc(nowMs), ref, ref, row.id, row.attachment_url).changes;
}

function writeFailure(db, row, err, nowMs) {
  const sameImage = row.ocr_attachment_url === row.attachment_url;
  const attempts = (sameImage ? Number(row.ocr_attempts || 0) : 0) + 1;
  db.prepare(
    `UPDATE bank_tx_pending SET ocr_status = 'failed', ocr_attachment_url = ?, ocr_attempts = ?, ocr_error = ?, ocr_at = ?
     WHERE id = ? AND state = 'pending' AND attachment_url = ?`
  ).run(row.attachment_url, attempts, String(err?.message || err).slice(0, 300), sqlUtc(nowMs), row.id, row.attachment_url);
}

/**
 * 处理一批。engine = { fetchImage(url) → Buffer, recognize(buffer) → { text, words } }，测试换成假的。
 * 返回这一轮动过的单数。
 */
async function processSlipOcrQueue(db, engine, { limit = PER_TICK, concurrency = 1, now = Date.now } = {}) {
  const rows = pickRows(db, limit, now());
  let handled = 0;
  let next = 0;
  // concurrency 条并行的「车道」从同一份 rows 里轮流取单；一张单只会被一条车道拿到。
  const lane = async () => {
    while (next < rows.length) {
      const row = rows[next++];
      try {
        const image = await engine.fetchImage(row.attachment_url);
        const result = await engine.recognize(image);
        if (writeResult(db, row, result, now())) handled += 1;
      } catch (err) {
        writeFailure(db, row, err, now());
        handled += 1;
      }
      // 接单区推送（lib/pendingEvents.js）：识别完马上让页面重拉，REF 建议 / 金额比对不用等轮询。
      notifyPendingChanged(row.company_id, "ocr");
    }
  };
  const lanes = Math.max(1, Math.min(Number(concurrency) || 1, rows.length));
  await Promise.all(Array.from({ length: lanes }, lane));
  return handled;
}

// ---- 真引擎 + 循环 ------------------------------------------------------------
let schedulerPromise = null; // Promise<识别 worker 池>，起一次、一直用
let engineDownUntil = 0;

// 识别 worker 数：config.json 的 slipOcrWorkers（上限 = CPU 核数、8）；没填时 = 核数 − 1（给主线程留一核），夹在 2～4。
// 每个 worker 忙时占一个核、约 50MB。2026-12-10 压测：每秒 15 单的突发里 2 个 worker 积压（那一分钟识别 p90 30 秒、最慢 78 秒），
// 4 个跟得上（p90 3 秒、最慢 10 秒）。2 核机器默认仍是 2，和以前一样。
function defaultOcrWorkers(cpus) {
  return Math.max(2, Math.min(4, cpus - 1));
}
function ocrWorkerCount() {
  const cpus = require("os").cpus().length || 1;
  let n = defaultOcrWorkers(cpus);
  try {
    const v = Number(require("./platform").loadCfg().slipOcrWorkers);
    if (Number.isFinite(v) && v >= 1) n = Math.floor(v);
  } catch {
    /* 读不到配置就用默认 */
  }
  return Math.max(1, Math.min(n, 8, cpus));
}

// ---- 识别 worker 池（2026-12-09 / 12-10 极限压测）--------------------------------------
// tesseract.js 5.1.1 的 createWorker 把每个任务的 resolve / reject 按 `${action}-${jobId}` 存进 resolves / rejects、从不删除，
// 每个 resolve 都连着那次的完整识别结果；createScheduler 每个任务都给一个新 jobId，于是识别一张主线程的堆就永久多约 80KB
// （压测 13 分钟 GC 后的堆 33→220MB）。所以不用 createScheduler，自己排队：**每个 worker 固定一个 jobId**
// （一个 worker 同时只跑一张），条目每次被覆盖，不再累积。
// 别改回「定期换一套 worker」：那一版要 terminate 线程，压测里有一轮刚换完引擎进程就原生崩溃（0xC0000409，没有任何报错）。
// **不要 blocks，词从 TSV 里取**（2026-12-10）：blocks 由 worker 里的 dump.js 逐字建 ChoiceIterator 且从不 destroy
// （源码里 `TessModule.destroy(i)` 是注释掉的），Emscripten 给每个对象留着 JS 包装，worker 线程自己的堆跟着识别量一直涨——
// 给 V8 堆设 96MB 上限时约 3000 张 worker 就 OOM；关了 blocks、改要 TSV（一次 C++ 调用出整张表）后 8000 张进程常驻 70MB 上下，还快三成。
// 只有 refConfidence 用到词（文字 + 置信度），TSV 第 5 级的行正好就是。
const RECOGNIZE_OUTPUT = { text: true, blocks: false, hocr: false, tsv: true };

// TSV 列：level page block par line word left top width height conf text；level 5 = 词。conf 和 blocks 里的词一样是 0～100。
function wordsFromTsv(tsv) {
  const words = [];
  for (const line of String(tsv || "").split("\n")) {
    const cols = line.split("\t");
    if (cols[0] !== "5" || cols.length < 12) continue;
    const text = cols.slice(11).join("\t").trim();
    if (text) words.push({ text, confidence: Number(cols[10]) });
  }
  return words;
}
let workerBuilderOverride = null; // 测试换成假的（useOcrWorkerBuilderForTests）

async function buildTesseractWorker() {
  const { createWorker } = require("tesseract.js");
  const { stateDir } = require("../lib/paths");
  return createWorker("eng", 1, { cachePath: stateDir() });
}

async function buildOcrPool(size) {
  const build = workerBuilderOverride || buildTesseractWorker;
  const slots = [];
  try {
    // 逐个起：第一个负责下载模型，后面的直接读缓存。
    for (let i = 0; i < size; i++) slots.push({ worker: await build(i), jobId: `slip-${i}` });
  } catch (err) {
    for (const s of slots) Promise.resolve(s.worker.terminate?.()).catch(() => {});
    throw err;
  }
  const idle = [...slots];
  const waiting = [];
  const release = (slot) => {
    const next = waiting.shift();
    if (next) next(slot);
    else idle.push(slot);
  };
  return {
    size,
    async recognize(image) {
      const slot = idle.pop() || (await new Promise((resolve) => waiting.push(resolve)));
      try {
        return await slot.worker.recognize(image, {}, RECOGNIZE_OUTPUT, slot.jobId);
      } finally {
        release(slot);
      }
    },
  };
}

function ensureOcrPool(workers = ocrWorkerCount()) {
  if (!schedulerPromise) {
    schedulerPromise = buildOcrPool(workers).catch((err) => {
      schedulerPromise = null;
      throw err;
    });
  }
  return schedulerPromise;
}

async function recognizeOnPool(image) {
  return (await ensureOcrPool()).recognize(image);
}

const realEngine = {
  fetchImage: async (url) => (await fetchReceipt(url)).body,
  recognize: async (image) => {
    const { data } = await recognizeOnPool(image);
    return { text: data.text, words: wordsFromTsv(data.tsv) };
  },
};

let started = false;

/**
 * 循环的调度部分（与引擎无关，测试直接用）：runOnce() → 这一轮动过的单数。
 * 动过就马上再跑；没活就歇 idleMs。kick() = 有新单 / 换图了：歇着就立刻醒，正在跑就跑完马上再来一轮。
 */
function createOcrLoop(runOnce, { idleMs = IDLE_MS } = {}) {
  let timer = null;
  let running = false;
  let again = false;
  let stopped = false;
  const schedule = (delay) => {
    if (stopped) return;
    timer = setTimeout(tick, delay);
    timer.unref?.();
  };
  async function tick() {
    timer = null;
    running = true;
    again = false;
    let handled = 0;
    try {
      handled = await runOnce();
    } catch (err) {
      console.warn("[slip-ocr] 这一轮出错：", err?.message || err);
    }
    running = false;
    schedule(handled > 0 || again ? 0 : idleMs);
  }
  return {
    start: () => schedule(0),
    kick() {
      if (stopped) return;
      if (running) {
        again = true;
        return;
      }
      if (timer) clearTimeout(timer);
      schedule(0);
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}

function startSlipOcr(getDb, { idleMs = IDLE_MS } = {}) {
  if (started) return;
  started = true;
  const workers = ocrWorkerCount();
  const loop = createOcrLoop(async () => {
    if (Date.now() < engineDownUntil) return 0;
    try {
      // 有活才起引擎：没有待识别的单据时不下载模型、不占内存。
      if (!pickRows(getDb(), 1, Date.now()).length) return 0;
      await ensureOcrPool(workers);
      // 这一批做了事就马上看下一批（积压时不歇）；什么都没动才歇 idleMs。
      return await processSlipOcrQueue(getDb(), realEngine, { limit: workers * 2, concurrency: workers });
    } catch (err) {
      // 引擎起不来（例如第一次下载模型时没网）：5 分钟后再试，不把单子记成失败。
      engineDownUntil = Date.now() + ENGINE_RETRY_MS;
      console.warn("[slip-ocr] 识别引擎不可用，5 分钟后重试：", err?.message || err);
      return 0;
    }
  }, { idleMs });
  // 2026-12-08 提速：新单进队 / 换图（lib/pendingEvents.js）就马上识别，不等空闲轮询；OCR 自己的写回不用叫醒自己。
  onPendingChanged((_cid, reasons) => {
    if (reasons.some((r) => r !== "ocr")) loop.kick();
  });
  loop.start();
  console.log(`[slip-ocr] 单据识别队列已启动（${workers} 个识别 worker，新单进队即识别，空闲时每 ${idleMs}ms 兜底看一次）`);
}

// 接单区要知道「识别中」那个小标该不该挂：队列没启动（config 关了）或引擎正在 5 分钟冷却期都算不在跑。
function isSlipOcrRunning(now = Date.now()) {
  return started && now >= engineDownUntil;
}

// ---- 提现回单识别（2026-12-08 用户要求，CONTEXT.md「提现回单」）--------------------------------
// 员工在接单区给提现选了付款回单，页面逐张发过来识别、把 REF 填进回执 REF 框（选填，员工可改）。
// 图只在这次请求的内存里，识别完就丢——「只推给 JK、本地不存」不变。和充值单据同一个 tesseract 调度器、
// 同一套抓字段规则（BSP 短信：Ref No / PGK 金额 / to BSP 账号，多条短信只取最底下那条）。
let engineOverride = null;
function useSlipOcrEngineForTests(engine) {
  engineOverride = engine || null;
}

async function recognizeSlipImage(buf) {
  const engine = engineOverride || (isSlipOcrRunning() ? realEngine : null);
  if (!engine) {
    throw Object.assign(new Error("单据识别没开（或引擎暂时不可用），请手填 REF"), { status: 503, code: "SLIP_OCR_OFF" });
  }
  const result = await engine.recognize(buf);
  const { ref, amount, account } = parseSlipText(result?.text);
  return { ref, amount, account, ref_conf: refConfidence(result?.words, ref) };
}

function useOcrWorkerBuilderForTests(builder) {
  workerBuilderOverride = builder || null;
  schedulerPromise = null;
}

module.exports = {
  processSlipOcrQueue,
  recognizeOnPool,
  useOcrWorkerBuilderForTests,
  RECOGNIZE_OUTPUT,
  wordsFromTsv,
  startSlipOcr,
  createOcrLoop,
  isSlipOcrRunning,
  recognizeSlipImage,
  useSlipOcrEngineForTests,
  realEngine,
  MAX_ATTEMPTS,
  RETRY_MS,
};
