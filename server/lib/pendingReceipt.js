// 接单区的客户付款单据（bank_tx_pending.attachment_url，来自盘方 details.slip）。
//
// 浏览器不直连盘方 CDN：CSP 是 img-src 'self'，而且 <img src> 带不了 X-Company-Id 头
// （每个标签页各管各的公司）。所以前端用 fetch + companyHeaders() 打
// GET /api/banks/pending-tx/:txId/receipt，由这里在服务端代取，回来的字节做成 blob: 显示。
//
// 只放行位图：SVG 能带脚本，blob: 继承本站源，新标签页打开它就是本站上的 XSS。
// 地址来自盘方数据而不是用户输入，这里仍只认 http(s)、不带账号密码、不认本机 / 内网字面地址。

const ALLOWED_TYPES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/pjpeg",
  "image/png",
  "image/gif",
  "image/webp",
  "image/bmp",
  "image/avif",
]);
const MAX_BYTES = 10 * 1024 * 1024;
const TIMEOUT_MS = 15000;

function isPrivateHost(hostname) {
  const h = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (!h || h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local")) return true;
  if (h.includes(":")) return h === "::1" || h === "::" || /^f[cd]/.test(h) || h.startsWith("fe80") || h.startsWith("::ffff:");
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

/** 能拿去取的单据地址，或 ""。 */
function receiptUrlOf(raw) {
  const text = String(raw || "").trim();
  if (!text) return "";
  let u;
  try {
    u = new URL(text);
  } catch (_) {
    return "";
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return "";
  if (u.username || u.password) return "";
  if (isPrivateHost(u.hostname)) return "";
  return u.toString();
}

function receiptError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

// 内存缓存（2026-12-08 提速）：同一张单据 OCR 要取一次、接单区缩略图又要取一次，各花 0.1～0.2 秒去盘方 CDN。
// 成功取到的图按地址留 CACHE_TTL_MS，同一地址同时有两个人要就共用一次下载（inflight）。
// 盘方换图时地址会变（attachment_url 跟着换），所以按地址缓存不会拿到旧图。只缓存成功的，失败下次照样重取。
const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX_BYTES = 64 * 1024 * 1024;
const CACHE_MAX_ENTRIES = 200;
const cache = new Map(); // url → { contentType, body, at }（Map 按插入顺序，最旧的在前）
const inflight = new Map(); // url → Promise
let cacheBytes = 0;

function cacheGet(url, now) {
  const hit = cache.get(url);
  if (!hit) return null;
  cache.delete(url);
  if (now - hit.at > CACHE_TTL_MS) {
    cacheBytes -= hit.body.length;
    return null;
  }
  cache.set(url, hit); // 挪到最新
  return hit;
}

function cachePut(url, value, now) {
  const old = cache.get(url);
  if (old) {
    cache.delete(url);
    cacheBytes -= old.body.length;
  }
  if (value.body.length > CACHE_MAX_BYTES / 4) return;
  cache.set(url, { ...value, at: now });
  cacheBytes += value.body.length;
  for (const [key, v] of cache) {
    if (cacheBytes <= CACHE_MAX_BYTES && cache.size <= CACHE_MAX_ENTRIES) break;
    cache.delete(key);
    cacheBytes -= v.body.length;
  }
}

function clearReceiptCache() {
  cache.clear();
  inflight.clear();
  cacheBytes = 0;
}

/**
 * 取单据图片。成功返回 { contentType, body: Buffer }；失败抛带 status 的错误
 * （404 没有单据 / 415 不是图片 / 413 太大 / 502 盘方 CDN 取不到）。
 * 用默认 fetch 时走内存缓存；传了 opts.fetchImpl（测试）就每次真取。
 */
async function fetchReceipt(rawUrl, opts = {}) {
  const url = receiptUrlOf(rawUrl);
  if (!url) throw receiptError(404, "这张单没有单据");
  if (opts.fetchImpl) return fetchReceiptUncached(url, opts);
  const maxBytes = Number(opts.maxBytes || MAX_BYTES);
  const hit = cacheGet(url, Date.now());
  if (hit) {
    if (hit.body.length > maxBytes) throw receiptError(413, "单据图片太大，请到盘方后台查看");
    return { contentType: hit.contentType, body: hit.body };
  }
  let p = inflight.get(url);
  if (!p) {
    p = fetchReceiptUncached(url, { ...opts, maxBytes: MAX_BYTES })
      .then((value) => {
        cachePut(url, value, Date.now());
        return value;
      })
      .finally(() => inflight.delete(url));
    inflight.set(url, p);
  }
  const value = await p;
  if (value.body.length > maxBytes) throw receiptError(413, "单据图片太大，请到盘方后台查看");
  return { contentType: value.contentType, body: value.body };
}

async function fetchReceiptUncached(url, opts = {}) {
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const maxBytes = Number(opts.maxBytes || MAX_BYTES);
  let res;
  try {
    res = await fetchImpl(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(Number(opts.timeoutMs || TIMEOUT_MS)),
      headers: { Accept: "image/*" },
    });
  } catch (e) {
    throw receiptError(502, `取不到单据图片（${e && e.name === "TimeoutError" ? "超时" : e.message}）`);
  }
  if (!res.ok) throw receiptError(502, `取不到单据图片（HTTP ${res.status}）`);
  const contentType = String(res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (!ALLOWED_TYPES.has(contentType)) {
    throw receiptError(415, `单据不是图片（${contentType || "未知类型"}），请到盘方后台查看`);
  }
  const declared = Number(res.headers.get("content-length") || 0);
  if (declared > maxBytes) throw receiptError(413, "单据图片太大，请到盘方后台查看");
  const body = Buffer.from(await res.arrayBuffer());
  if (body.length > maxBytes) throw receiptError(413, "单据图片太大，请到盘方后台查看");
  return { contentType: contentType === "image/jpg" || contentType === "image/pjpeg" ? "image/jpeg" : contentType, body };
}

module.exports = { receiptUrlOf, fetchReceipt, clearReceiptCache, ALLOWED_TYPES, MAX_BYTES };
