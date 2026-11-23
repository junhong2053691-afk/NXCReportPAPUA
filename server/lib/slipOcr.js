// 从单据 OCR 文本里抓 REF / 金额 / 收款账号（CONTEXT.md「单据 REF」）。纯函数，不碰库、不碰引擎。
//
// 只认 BSP 手机银行短信 / USSD 的固定句式：
//   You have made a 3rd Party Transfer of PGK300.00 from XX424 … to BSP 0001393052 Desc: … Ref No: 2632702061927004
// 规矩来自 prototype/slip-ocr 的实验（README.md）：
//   - REF 只认刚好 16 位数字，否则给空——画质很差时 tesseract 会读出「像真的」错号码，宁可让员工手填；
//   - 按词抓：Ref No 后面连续的「全是数字或形近字母」的词才拼进来，夹着别的字母的词（« oiGiceL）就停；
//   - 数字位置上 O/o→0、I/l/|→1、S→5、B→8、Z→2；
//   - REF 那几个词的置信度低于 LOW_CONFIDENCE 标「请核对」（认错的那次 59，认对的 80～93）。

const BSP_REF_DIGITS = 16;
const LOW_CONFIDENCE = 85;

const DIGIT_LIKE = /^[0-9OoIl|SBZ]+$/;
const fixDigits = (s) =>
  String(s)
    .replace(/[Oo]/g, "0")
    .replace(/[Il|]/g, "1")
    .replace(/S/g, "5")
    .replace(/B/g, "8")
    .replace(/Z/g, "2");

function parseRef(flat) {
  const m = flat.match(/Ref\s*N[o0]\s*[:;.]?\s*(.*)$/i);
  if (!m) return "";
  let digits = "";
  for (const token of m[1].split(" ")) {
    if (!token) continue;
    if (!DIGIT_LIKE.test(token) || !/[0-9]/.test(token)) break;
    digits += fixDigits(token);
    if (digits.length >= BSP_REF_DIGITS) break;
  }
  return /^[0-9]{16}$/.test(digits) ? digits : "";
}

function parseAmount(flat) {
  // 转账金额是「of PGK300.00」；CurrPGK 后面是余额，不要。
  const m = flat.match(/\bof\s+PGK\s*([0-9OoIlSB,]+\.[0-9OoIlSB]{2})\b/i);
  if (!m) return "";
  const value = fixDigits(m[1]).replace(/,/g, "");
  return /^[0-9]+\.[0-9]{2}$/.test(value) ? value : "";
}

function parseAccount(flat) {
  // 「to BSP 0001393052」；「to」被遮住 / 认错时退一步认「BSP <8～14 位>」。
  const m = flat.match(/\bto\s+BSP\s+([0-9OoIlSB]{6,14})\b/i) || flat.match(/\bBSP\s+([0-9OoIlSB]{8,14})\b/i);
  if (!m) return "";
  const value = fixDigits(m[1]);
  return /^[0-9]+$/.test(value) ? value : "";
}

/** OCR 原文 → { ref, amount, account }；认不出的给空串。 */
function parseSlipText(text) {
  const flat = String(text || "").replace(/\s+/g, " ").trim();
  return { ref: parseRef(flat), amount: parseAmount(flat), account: parseAccount(flat) };
}

/** 组成 REF 的那几个词里最低的置信度（0～100）；没有 REF 或找不到词返回 -1。 */
function refConfidence(words, ref) {
  if (!ref || !Array.isArray(words)) return -1;
  let min = Infinity;
  for (const w of words) {
    const text = String(w?.text || "");
    if (!DIGIT_LIKE.test(text) || !/[0-9]/.test(text)) continue;
    const fixed = fixDigits(text);
    if (fixed.length >= 4 && ref.includes(fixed)) min = Math.min(min, Number(w.confidence));
  }
  return Number.isFinite(min) ? Math.round(min) : -1;
}

module.exports = { parseSlipText, refConfidence, LOW_CONFIDENCE, BSP_REF_DIGITS };
