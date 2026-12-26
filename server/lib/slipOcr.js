// 从单据 OCR 文本里抓 REF / 金额 / 收款账号（CONTEXT.md「单据 REF」）。纯函数，不碰库、不碰引擎。
//
// 认两种 BSP 的样子：
//   ① 手机银行短信 / USSD 的固定句式：
//      You have made a 3rd Party Transfer of PGK300.00 from XX424 … to BSP 0001393052 Desc: … Ref No: 2632702061927004
//   ② 网银回执（Internal Fund Transfer 之类，一行一栏，2026-12-08 加）：
//      Reference Number : 2633201000273003 / Transfer From : 9680001392879 / Account Number : 9680001356089 / Amount : PGK30.00
//      收款账号取「Account Number」（「Transfer From」是付款方，不要）；网银账号 13 位 = 3 位分行号 + 10 位户口号，
//      和短信里的 10 位对不对得上由 ledger-bank-pick.js 的 sameSlipAccount 管。
// 规矩来自 prototype/slip-ocr 的实验（README.md）：
//   - REF 只认刚好 16 位数字，否则给空——画质很差时 tesseract 会读出「像真的」错号码，宁可让员工手填；
//   - 按词抓：Ref No 后面连续的「全是数字或形近字母」的词才拼进来，夹着别的字母的词（« oiGiceL）就停；
//   - 数字位置上 O/o→0、I/l/|→1、S→5、B→8、Z→2；
//   - REF 那几个词的置信度低于 LOW_CONFIDENCE 标「请核对」（认错的那次 59，认对的 80～93）；
//   - 一张图里有几条短信只认最后一条（2026-12-02 用户要求，见 parseSlipText）。
// 钱包单（Wantok Wallet，2026-12-27）：同一句短信，但 Ref No 是 8-4-4-4-12 的长码
//   （« from XX609 WalletPGK3.25 to BSP 0001356089 … Ref No: 63d0486b-6950-4108-8cb2-014ebf6bd42b »）。
//   长码只会有 0-9 和 a-f，认成别的字母的按形近字纠回来（实测 b 会读成 h）；格式不完整就留空。
//   它和银行那边的 REF 完全不同，怎么配对见 lib/slipRef.js 的 walletClaimsFor。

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

// 长码的形近字。大写 B 只在整串是小写时才当成 8（单据上印的是小写）。
const HEX_LOOKALIKE = { h: "b", o: "0", i: "1", l: "1", "|": "1", s: "5", z: "2", q: "9", G: "6", g: "9" };
function fixHex(s) {
  const lower = /[a-f]/.test(s);
  return [...String(s)]
    .map((c) => (lower && c === "B" ? "8" : HEX_LOOKALIKE[c] || HEX_LOOKALIKE[c.toLowerCase()] || c))
    .join("");
}
const WALLET_REF_RE = (() => {
  // 换行可能断在长码中间：每个字后面容一个空格；最后一组后面不能还连着字母数字。
  const group = (n) => `((?:[0-9A-Za-z|]\\s?){${n}})`;
  const dash = "[-\u2010-\u2015]\\s?";
  return new RegExp(`^\\s*${[8, 4, 4, 4, 12].map(group).join(dash)}(?![0-9A-Za-z])`);
})();
/** 返回规范化后的 32 位长码（大写、无连字符），认不出给空串。 */
function parseWalletRef(tail) {
  const m = String(tail).match(WALLET_REF_RE);
  if (!m) return "";
  const hex = fixHex(m.slice(1).join("").replace(/\s/g, "")).toUpperCase();
  return /^[0-9A-F]{32}$/.test(hex) ? hex : "";
}

function parseRef(flat) {
  // 「Ref No:」（短信）/「Reference Number :」（网银回执）。
  const m = flat.match(/\bRef(?:erence)?\s*(?:Number|N[o0])\s*[:;.]?\s*(.*)$/i);
  if (!m) return "";
  let digits = "";
  for (const token of m[1].split(" ")) {
    if (!token) continue;
    if (!DIGIT_LIKE.test(token) || !/[0-9]/.test(token)) break;
    digits += fixDigits(token);
    if (digits.length >= BSP_REF_DIGITS) break;
  }
  return /^[0-9]{16}$/.test(digits) ? digits : parseWalletRef(m[1]);
}

function parseAmount(flat) {
  // 转账金额是「of PGK300.00」（短信）/「Amount : PGK30.00」（网银回执）；CurrPGK 后面是余额，不要。
  const m = flat.match(/\bof\s+PGK\s*([0-9OoIlSB,]+\.[0-9OoIlSB]{2})\b/i)
    || flat.match(/\bAmount\s*[:;.]?\s*PGK\s*([0-9OoIlSB,]+\.[0-9OoIlSB]{2})\b/i);
  if (!m) return "";
  const value = fixDigits(m[1]).replace(/,/g, "");
  return /^[0-9]+\.[0-9]{2}$/.test(value) ? value : "";
}

function parseAccount(flat) {
  // 「to BSP 0001393052」（短信）/「Account Number : 9680001356089」（网银回执）；
  // 「to」被遮住 / 认错时退一步认「BSP <8～14 位>」。
  const m = flat.match(/\bto\s+BSP\s+([0-9OoIlSB]{6,14})\b/i)
    || flat.match(/\bAccount\s*(?:Number|N[o0])\s*[:;.]?\s*([0-9OoIlSB]{6,16})\b/i)
    || flat.match(/\bBSP\s+([0-9OoIlSB]{8,14})\b/i);
  if (!m) return "";
  const value = fixDigits(m[1]);
  return /^[0-9]+$/.test(value) ? value : "";
}

// 一条短信的开头。客户常截一整屏短信列表（上面几条旧的、最底下才是这一笔），
// 三个锚点任一处都切一刀，哪个被认错了另外两个还能切开；切碎的小段里什么都抓不到，会被跳过。
// 网银回执一张一笔，「Reference Number」是第一栏，从它切开正好是一整张。
const MESSAGE_START = /You\s+have\s+made|3rd\s+Party|\bof\s+PGK|\bReference\s+Number/gi;

function parseSegment(flat) {
  return { ref: parseRef(flat), amount: parseAmount(flat), account: parseAccount(flat) };
}

/**
 * OCR 原文 → { ref, amount, account }；认不出的给空串。
 * 一张图里有好几条转账短信时取**最后一条**（短信 App 最新的在最底下，tesseract 自上而下读）。
 * 三个字段只从同一条里取，绝不拿上一条的 REF 去配这一条的金额——这条哪个字段没认出来就空着让员工手填。
 */
function parseSlipText(text) {
  const flat = String(text || "").replace(/\s+/g, " ").trim();
  const cuts = [0];
  for (const m of flat.matchAll(MESSAGE_START)) if (m.index > 0) cuts.push(m.index);
  for (let i = cuts.length - 1; i >= 0; i--) {
    const parsed = parseSegment(flat.slice(cuts[i], cuts[i + 1]));
    if (parsed.ref || parsed.amount || parsed.account) return parsed;
  }
  return { ref: "", amount: "", account: "" };
}

/** 组成 REF 的那几个词里最低的置信度（0～100）；没有 REF 或找不到词返回 -1。 */
function refConfidence(words, ref) {
  if (!ref || !Array.isArray(words)) return -1;
  let min = Infinity;
  for (const w of words) {
    const text = String(w?.text || "");
    if (ref.length > BSP_REF_DIGITS) {
      const hex = fixHex(text.replace(/[-\u2010-\u2015]/g, "")).toUpperCase();
      if (hex.length >= 8 && ref.includes(hex)) min = Math.min(min, Number(w.confidence));
      continue;
    }
    if (!DIGIT_LIKE.test(text) || !/[0-9]/.test(text)) continue;
    const fixed = fixDigits(text);
    if (fixed.length >= 4 && ref.includes(fixed)) min = Math.min(min, Number(w.confidence));
  }
  return Number.isFinite(min) ? Math.round(min) : -1;
}

module.exports = { parseSlipText, refConfidence, LOW_CONFIDENCE, BSP_REF_DIGITS };
