const { testNameExclude } = require("./winLoss");

// PAPUA（巴布亚新几内亚）的四家银行：BSP、Westpac PNG、ANZ PNG、Kina Bank。
// 原版这里是澳洲的 PayID / CBA / Westpac / ANZ / NAB / AMP。PNG 没有 PayID，平台单上的 payid 不再参与分类。
// 渠道码 = 银行名第一个词大写；全称（Bank South Pacific）先归到简称。认不出的原样显示。
// 与 public/js/transactions.js 的 channelDisplay 同一份名单，改一处要改两处。
const CHANNEL_LABELS = {
  BSP: "BSP",
  WESTPAC: "Westpac",
  WBC: "Westpac",
  WPAC: "Westpac",
  ANZ: "ANZ",
  KINA: "Kina Bank",
};

function channelCode(row) {
  const bank = String(row.bank_name || "").trim();
  if (!bank) return "OTHER";
  const upper = bank.toUpperCase();
  if (upper.startsWith("BANK SOUTH PACIFIC")) return "BSP";
  const code = bank.split(/[\s(-]/)[0].toUpperCase();
  return code || "OTHER";
}

function channelLabel(code) {
  return CHANNEL_LABELS[code] || code;
}

function methodLabel(method) {
  const m = String(method || "").trim();
  if (!m) return "-";
  if (/online/i.test(m) && /manual/i.test(m)) return "\u5728\u7ebf";
  if (/online/i.test(m)) return "\u5728\u7ebf";
  if (/manual/i.test(m)) return "\u4eba\u5de5";
  return m;
}

function rowChannelDisplay(row) {
  const code = channelCode(row);
  return { code, label: channelLabel(code) };
}

function computeDepositChannels(db, date, companyId) {
  const rows = db
    .prepare(
      `SELECT bank_name, payid, method, amount
       FROM transactions
       WHERE company_id = ? AND type = 'DEPOSIT' AND created_date = ?
         AND ${testNameExclude("")}`
    )
    .all(companyId, date);

  const map = {};
  for (const row of rows) {
    const { code, label } = rowChannelDisplay(row);
    if (!map[code]) map[code] = { code, label, count: 0, total: 0 };
    map[code].count += 1;
    map[code].total += Number(row.amount || 0);
  }

  return Object.values(map)
    .map((r) => ({ ...r, total: Math.round(r.total * 100) / 100 }))
    .sort((a, b) => b.total - a.total || b.count - a.count);
}

module.exports = {
  CHANNEL_LABELS,
  channelCode,
  channelLabel,
  methodLabel,
  rowChannelDisplay,
  computeDepositChannels,
};
