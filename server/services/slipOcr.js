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

const MAX_ATTEMPTS = 3;
const RETRY_MS = 60 * 1000;
const TICK_MS = 5 * 1000;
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
async function processSlipOcrQueue(db, engine, { limit = PER_TICK, now = Date.now } = {}) {
  const rows = pickRows(db, limit, now());
  let handled = 0;
  for (const row of rows) {
    try {
      const image = await engine.fetchImage(row.attachment_url);
      const result = await engine.recognize(image);
      if (writeResult(db, row, result, now())) handled += 1;
    } catch (err) {
      writeFailure(db, row, err, now());
      handled += 1;
    }
  }
  return handled;
}

// ---- 真引擎 + 定时器 ----------------------------------------------------------
let workerPromise = null;
let engineDownUntil = 0;

function tesseractWorker() {
  if (!workerPromise) {
    const { createWorker } = require("tesseract.js");
    const { stateDir } = require("../lib/paths");
    workerPromise = createWorker("eng", 1, { cachePath: stateDir() }).catch((err) => {
      workerPromise = null;
      throw err;
    });
  }
  return workerPromise;
}

const realEngine = {
  fetchImage: async (url) => (await fetchReceipt(url)).body,
  recognize: async (image) => {
    const worker = await tesseractWorker();
    const { data } = await worker.recognize(image);
    return { text: data.text, words: (data.words || []).map((w) => ({ text: w.text, confidence: w.confidence })) };
  },
};

let timer = null;
let running = false;

function startSlipOcr(getDb, { intervalMs = TICK_MS } = {}) {
  if (timer) return;
  timer = setInterval(async () => {
    if (running || Date.now() < engineDownUntil) return;
    running = true;
    try {
      // 有活才起引擎：没有待识别的单据时不下载模型、不占内存。
      if (!pickRows(getDb(), 1, Date.now()).length) return;
      await tesseractWorker();
      await processSlipOcrQueue(getDb(), realEngine);
    } catch (err) {
      // 引擎起不来（例如第一次下载模型时没网）：5 分钟后再试，不把单子记成失败。
      engineDownUntil = Date.now() + ENGINE_RETRY_MS;
      console.warn("[slip-ocr] 识别引擎不可用，5 分钟后重试：", err?.message || err);
    } finally {
      running = false;
    }
  }, intervalMs);
  timer.unref?.();
  console.log(`[slip-ocr] 单据识别队列已启动（每 ${Math.round(intervalMs / 1000)}s 一轮）`);
}

// 接单区要知道「识别中」那个小标该不该挂：队列没启动（config 关了）或引擎正在 5 分钟冷却期都算不在跑。
function isSlipOcrRunning(now = Date.now()) {
  return Boolean(timer) && now >= engineDownUntil;
}

module.exports = { processSlipOcrQueue, startSlipOcr, isSlipOcrRunning, realEngine, MAX_ATTEMPTS, RETRY_MS };
