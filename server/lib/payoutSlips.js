"use strict";

// 提现付款回单（2026-12-07 用户要求，规矩见 CONTEXT.md「提现回单」）。
//
// PAPUA 的提现 / 充值都不再进 JK 后台（BO）。BO 传回单不是单独的接口：审批提现时随
// /transactions/update（status=COMPLETED）一起发 `slip[]` 文件（读 BO 前端 admin.js 得知，
// 前端限 5 张）；2026-12-07 用外部 API Key 真单试传成功（scripts/try-withdraw-slip-upload.js），
// 盘方单 details 多出 slip。盘方「已处理的单不能再改」，所以回单只能在审批那一下附上，审完补不了——
// 因此提现回写盘方时**必须**附 1～5 张（REDEP 没有真钱出去，不要）。
//
// 只推给 JK、本地不存图：这里只做解析与校验，审计只记张数。
//
// 接单区审批 / 按已付结单要带图时发 multipart/form-data：
//   payload  = 原来那份 JSON 请求体（字符串）
//   slip[]   = 1～5 张图
// 不带图时照旧发 JSON。全局 express.json 只认 JSON（上限 1mb），multipart 由这里自己读，不经它。

const MAX_PAYOUT_SLIPS = 5;
const MAX_SLIP_BYTES = 10 * 1024 * 1024;
// 整个请求的上限：5 张 × 10MB 再留点表单开销。
const MAX_MULTIPART_BYTES = MAX_PAYOUT_SLIPS * MAX_SLIP_BYTES + 1024 * 1024;
const SLIP_FIELD = "slip[]";

const EXT_OF = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/bmp": ".bmp",
};

function slipError(status, message, code) {
  return Object.assign(new Error(message), { status, code });
}

/**
 * 按文件头认位图，认不出返回 ""。不看文件名、不信浏览器报的类型：
 * SVG 能带脚本、PDF / 改了扩展名的文件都不放行（会员端会把它当图片打开）。
 */
function sniffImageType(buf) {
  if (!buf || buf.length < 12) return "";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  const head6 = buf.subarray(0, 6).toString("latin1");
  if (head6 === "GIF87a" || head6 === "GIF89a") return "image/gif";
  if (buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  if (buf[0] === 0x42 && buf[1] === 0x4d) return "image/bmp";
  return "";
}

/**
 * 校验并整理回单：[{ buf }] → [{ buf, type, name, size }]。文件名统一改成 slip1.jpg…，
 * 员工电脑上的原文件名（可能带客户名字）不发给盘方。有问题抛带 status / code 的错误。
 */
function normalizePayoutSlips(files) {
  const list = Array.isArray(files) ? files : [];
  if (list.length > MAX_PAYOUT_SLIPS) {
    throw slipError(400, `回单最多 ${MAX_PAYOUT_SLIPS} 张`, "PAYOUT_SLIP_TOO_MANY");
  }
  return list.map((f, i) => {
    const buf = Buffer.isBuffer(f.buf) ? f.buf : Buffer.from(f.buf || []);
    if (!buf.length) throw slipError(400, `第 ${i + 1} 张回单是空文件`, "PAYOUT_SLIP_INVALID");
    if (buf.length > MAX_SLIP_BYTES) throw slipError(400, `第 ${i + 1} 张回单超过 10MB`, "PAYOUT_SLIP_TOO_LARGE");
    const type = sniffImageType(buf);
    if (!type) throw slipError(400, `第 ${i + 1} 张回单不是图片（只收 JPG / PNG / WEBP / GIF / BMP）`, "PAYOUT_SLIP_INVALID");
    return { buf, type, name: `slip${i + 1}${EXT_OF[type]}`, size: buf.length };
  });
}

function isMultipart(req) {
  return /^multipart\/form-data/i.test(String(req.headers["content-type"] || ""));
}

/** 读完整个请求体，超过 maxBytes 就停（413）。 */
function readRawBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"] || 0);
    if (declared > maxBytes) {
      reject(slipError(413, "回单太大：每张最多 10MB、最多 5 张", "PAYOUT_SLIP_TOO_LARGE"));
      req.resume();
      return;
    }
    const chunks = [];
    let size = 0;
    let done = false;
    req.on("data", (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > maxBytes) {
        done = true;
        reject(slipError(413, "回单太大：每张最多 10MB、最多 5 张", "PAYOUT_SLIP_TOO_LARGE"));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!done) {
        done = true;
        resolve(Buffer.concat(chunks));
      }
    });
    req.on("error", (e) => {
      if (!done) {
        done = true;
        reject(e);
      }
    });
  });
}

/**
 * 读接单区审批 / 结单的请求：JSON 照旧用 req.body；multipart 解析出 payload 与 slip[]。
 * 返回 { body, slips }，slips 已经过 normalizePayoutSlips。不用第三方上传库：Node 自带的
 * Response#formData() 就能解析 multipart。
 */
async function readApprovalRequest(req) {
  if (!isMultipart(req)) return { body: req.body || {}, slips: [] };
  const raw = await readRawBody(req, MAX_MULTIPART_BYTES);
  let form;
  try {
    form = await new Response(raw, { headers: { "content-type": req.headers["content-type"] } }).formData();
  } catch {
    throw slipError(400, "上传格式不对，请重新选回单再试", "PAYOUT_SLIP_INVALID");
  }
  let body = {};
  const payload = form.get("payload");
  if (payload != null) {
    try {
      body = JSON.parse(String(payload)) || {};
    } catch {
      throw slipError(400, "请求内容格式不对", "PAYOUT_SLIP_INVALID");
    }
  }
  const files = form.getAll(SLIP_FIELD).filter((f) => f && typeof f.arrayBuffer === "function");
  if (files.length > MAX_PAYOUT_SLIPS) {
    throw slipError(400, `回单最多 ${MAX_PAYOUT_SLIPS} 张`, "PAYOUT_SLIP_TOO_MANY");
  }
  const slips = normalizePayoutSlips(
    await Promise.all(files.map(async (f) => ({ buf: Buffer.from(await f.arrayBuffer()) })))
  );
  return { body, slips };
}

/**
 * 读「回单识别 REF」的请求（POST /pending-tx/:txId/payout-slip-ocr，2026-12-08）：multipart，一张 `slip`。
 * 返回经过 normalizePayoutSlips 的那一张 { buf, type, name, size }。图只在内存里识别，不落盘。
 */
async function readSingleSlip(req) {
  if (!isMultipart(req)) throw slipError(400, "请上传一张回单图片", "PAYOUT_SLIP_INVALID");
  const raw = await readRawBody(req, MAX_SLIP_BYTES + 256 * 1024);
  let form;
  try {
    form = await new Response(raw, { headers: { "content-type": req.headers["content-type"] } }).formData();
  } catch {
    throw slipError(400, "上传格式不对，请重新选回单再试", "PAYOUT_SLIP_INVALID");
  }
  const files = form.getAll("slip").filter((f) => f && typeof f.arrayBuffer === "function");
  if (files.length !== 1) throw slipError(400, "一次识别一张回单", "PAYOUT_SLIP_INVALID");
  const [slip] = normalizePayoutSlips([{ buf: Buffer.from(await files[0].arrayBuffer()) }]);
  return slip;
}

/**
 * 这次审批要不要回单：提现、这一下要回写盘方（needsWriteback）、不是 REDEP。
 * mode 用审批请求体里的模式（bank / help / help_split / redeposit）；结单传 "close_short"。
 */
function payoutSlipsRequired(pending, mode, needsWriteback) {
  if (!needsWriteback) return false;
  if (String(pending?.tx_type || "").toUpperCase() !== "WITHDRAW") return false;
  return String(mode || "") !== "redeposit";
}

/** 要回单却没带：抛 400 PAYOUT_SLIP_REQUIRED。 */
function assertPayoutSlips(required, slips) {
  if (required && !(slips && slips.length)) {
    throw slipError(
      400,
      `请先附上付款回单（1～${MAX_PAYOUT_SLIPS} 张）：回单会随审批发给 JK，审批后就补不了`,
      "PAYOUT_SLIP_REQUIRED"
    );
  }
}

module.exports = {
  MAX_PAYOUT_SLIPS,
  MAX_SLIP_BYTES,
  SLIP_FIELD,
  sniffImageType,
  normalizePayoutSlips,
  readApprovalRequest,
  readSingleSlip,
  payoutSlipsRequired,
  assertPayoutSlips,
  isMultipart,
};
