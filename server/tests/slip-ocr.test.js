// 单据 OCR（CONTEXT.md「单据 REF」→ OCR，2026-11-23）。识别引擎换成假的：这里守的是
// 「从 OCR 文本里抓什么」和「队列怎么挑单、怎么回填、不覆盖员工手填的」。
// 识别率本身在 prototype/slip-ocr 分支里量过（README.md）。
const test = require("node:test");
const assert = require("node:assert/strict");

const { parseSlipText, refConfidence, LOW_CONFIDENCE } = require("../lib/slipOcr");
const { processSlipOcrQueue } = require("../services/slipOcr");
const { listPendingTx } = require("../lib/bankApply");
const { bankDatabase, addCompany } = require("./bank-fixture");

// 两张真实样本的 OCR 原文（客户名换成假的）
const DARK = `You have made a 3rd Party Transfer
of PGK300.00 from XX424
CurrPC*" -» BSP 0001393052
Desc: test person Ref No:
2632702061927004
« oiGiceL

Can't reply to this short code. Learn more`;
const LIGHT = `You have made a 3rd Party Transfer of
PGK30.00 from XX248 CurrPGK1.01 to
BSP 0001225830 Desc: Food Ref No:
2632702061939002
#. Home
Cancel Send
T8213 14005016007080910`;

test("BSP 短信：抓 REF / 金额 / 收款账号", () => {
  assert.deepEqual(parseSlipText(DARK), { ref: "2632702061927004", amount: "300.00", account: "0001393052" });
  assert.deepEqual(parseSlipText(LIGHT), { ref: "2632702061939002", amount: "30.00", account: "0001225830" });
});

test("REF 后面紧跟的字母词不拼进来（原型里 oiGiceL 的 o 被当成 0）", () => {
  assert.equal(parseSlipText(DARK).ref, "2632702061927004");
});

test("REF 中间被空格 / 换行切开照样拼回；数字位置上的 O / l 当成 0 / 1", () => {
  assert.equal(parseSlipText("Ref No: 2632702061 939002").ref, "2632702061939002");
  assert.equal(parseSlipText("Ref No:\n26327O2061939OO2").ref, "2632702061939002");
  assert.equal(parseSlipText("Ref No: 2632702061939002 # Home").ref, "2632702061939002");
});

test("不是刚好 16 位就不给 REF（画质很差时宁可空着让员工手填）", () => {
  assert.equal(parseSlipText("Ref No: 26327020619270040").ref, "");
  assert.equal(parseSlipText("Ref No: 263270206192700").ref, "");
  assert.equal(parseSlipText("random text without ref").ref, "");
});

// Wantok Wallet 单据（2026-12-27 用户样本，tesseract 原文照抄：8cb2 被读成 8ch2）
const WALLET = `You have made a 3rd Party Transfer of
PGK50.00 from XX609 WalletPGK3.25

to BSP 0001356089 Desc: Steel Ref No:
63d0486b-6950-4108-8ch2-014ebf6bd42b
`;
const WALLET_REF = "63D0486B695041088CB2014EBF6BD42B";

test("钱包单据：REF 是 8-4-4-4-12 的长码，形近字纠回十六进制；金额、账号照常", () => {
  assert.deepEqual(parseSlipText(WALLET), { ref: WALLET_REF, amount: "50.00", account: "0001356089" });
  assert.equal(parseSlipText("Ref No: 63dO486b-695O-4l08-Bcb2-014ebf6bd42b Thank you").ref, WALLET_REF, "O→0、l→1、B→8，后面的字不拼进来");
  assert.equal(parseSlipText("Ref No: 63d0486b-6950-4108-\n8cb2-014ebf6bd42b").ref, WALLET_REF, "断行照样拼回");
  assert.equal(parseSlipText("Ref No: 63D0486B-6950-4108-8CB2-014EBF6BD42B").ref, WALLET_REF, "大写的 B 就是 B");
});

test("钱包长码不完整、多一位、认不成十六进制：留空，不给半截", () => {
  for (const bad of [
    "63d0486b-6950-4108-8cb2-014ebf6bd42",
    "63d0486b-6950-4108-8cb2-014ebf6bd42b7",
    "63d0486b-6950-8cb2-014ebf6bd42b",
    "63d0486b-6950-4108-8cb2",
    "63d0486b-6950-4108-8cb2-014ebfwbd42b",
  ]) assert.equal(parseSlipText("Ref No: " + bad).ref, "", bad);
});

test("钱包长码的置信度取组成它的那个词", () => {
  const words = [{ text: "0001356089", confidence: 40 }, { text: "63d0486b-6950-4108-8ch2-014ebf6bd42b", confidence: 82.6 }];
  assert.equal(refConfidence(words, WALLET_REF), 83);
});

test("金额取 of PGK 那个，不取 CurrPGK 余额；千分位去掉", () => {
  assert.equal(parseSlipText("Transfer of PGK1,250.00 from XX1 CurrPGK9.99 to BSP 0001").amount, "1250.00");
  assert.equal(parseSlipText("CurrPGK9.99").amount, "");
});

// BSP 网银回执（2026-12-08 用户样本，tesseract 原文照抄）
const IBANK = `Internal Fund Transfer
NELSON PHILIP 28 Nov 2026 12:12:47 AM
Reference Number : 2633201000273003
Transfer From : 9680001392879
Transfer To : B2
Account Type : Internal
Account Number : 9680001356089
Account Name : B2
Amount : PGK30.00
Transfer When : 27 Nov 2026
Note : B2
This is a computer generated receipt, no signature is required.`;

test("BSP 网银回执：Reference Number / Amount / Account Number（不取 Transfer From）", () => {
  assert.deepEqual(parseSlipText(IBANK), { ref: "2633201000273003", amount: "30.00", account: "9680001356089" });
  // 截图上方切掉了标题和抬头照样认
  const cropped = IBANK.slice(IBANK.indexOf("Reference Number"));
  assert.deepEqual(parseSlipText(cropped), { ref: "2633201000273003", amount: "30.00", account: "9680001356089" });
  // 同样只认刚好 16 位、形近字母照样纠
  assert.equal(parseSlipText(IBANK.replace("2633201000273003", "26332O1000273OO3")).ref, "2633201000273003");
  assert.equal(parseSlipText(IBANK.replace("2633201000273003", "263320100027300")).ref, "");
  // 收款账号那栏认坏了：账号空着，绝不拿付款方 Transfer From 来凑
  assert.equal(parseSlipText(IBANK.replace("Account Number", "Acc0unt Nurnber")).account, "");
});

// 客户截了一整屏短信列表：最上面一条只露出 REF 尾巴，最底下才是这一笔（2026-12-02 用户样本）
const SMS_LIST = `BSP
2633101067839003
You have made a 3rd Party Transfer
of PGK35.00 from XX751
CurrPGK153.63 to BSP 0001635986
Desc: Food Ref No:
2633101071039001
Yesterday • 11:45 pm
You have made a 3rd Party Transfer
of PGK40.00 from XX751
CurrPGK173.13 to BSP 0001635986
Desc: Meat Ref No:
2633101085504002
Unread
You have made a 3rd Party Transfer
of PGK40.00 from XX751
CurrPGK132.63 to BSP 0001635986
Desc: Vage Ref No:
2633201000587001
• Vodafone PNG
Sender can't accept replies. Contact them
directly. Learn more`;

test("一张图里几条短信：取最底下（最新）那一条", () => {
  assert.deepEqual(parseSlipText(SMS_LIST), { ref: "2633201000587001", amount: "40.00", account: "0001635986" });
});

test("最后一条哪个锚点被认错，照样切得开、也不拿上一条的字段来凑", () => {
  // 「You have made」「3rd Party」都认坏了，靠 of PGK 切
  const garbled = SMS_LIST.replace(/You have made a 3rd Party Transfer\nof PGK40\.00 from XX751\nCurrPGK132/, "Y0u hav€ rnade a 3rd Partv Transfer\nof PGK40.00 from XX751\nCurrPGK132");
  assert.equal(parseSlipText(garbled).ref, "2633201000587001");
  // 最后一条金额认不出：金额空着，不借上一条的 40.00 / 35.00
  const noAmount = SMS_LIST.replace("of PGK40.00 from XX751\nCurrPGK132.63", "0f PCK4O.O0 from XX751\nCurrPGK132.63");
  assert.deepEqual(parseSlipText(noAmount), { ref: "2633201000587001", amount: "", account: "0001635986" });
  // 最后一条 REF 被截掉：REF 空着让员工手填，不拿上一条的
  const cutRef = SMS_LIST.slice(0, SMS_LIST.lastIndexOf("2633201000587001"));
  assert.equal(parseSlipText(cutRef).ref, "");
});

test("REF 逐字置信度：取组成 REF 的那几个词里最低的", () => {
  const words = [
    { text: "Ref", confidence: 95 },
    { text: "No:", confidence: 93 },
    { text: "2632702061", confidence: 88 },
    { text: "939002", confidence: 59 },
    { text: "Home", confidence: 40 },
  ];
  assert.equal(refConfidence(words, "2632702061939002"), 59);
  assert.equal(refConfidence(words, ""), -1);
  assert.ok(LOW_CONFIDENCE > 59 && LOW_CONFIDENCE <= 90);
});

// ---- 队列 ----
function setup() {
  const db = bankDatabase();
  db.exec(`
    ALTER TABLE bank_ledger ADD COLUMN slip_ref TEXT NOT NULL DEFAULT '';
    CREATE TABLE bank_tx_pending (
      id INTEGER PRIMARY KEY AUTOINCREMENT, company_id TEXT, tx_id TEXT, tx_type TEXT,
      amount REAL, username TEXT, name TEXT, tx_time TEXT, state TEXT,
      bank_account_id INTEGER DEFAULT 0, approve_mode TEXT DEFAULT '', c_status TEXT DEFAULT '',
      approved_entry_time TEXT DEFAULT '', approved_at TEXT, approved_by TEXT DEFAULT '',
      decided_at TEXT, decided_by TEXT DEFAULT '', created_at TEXT DEFAULT (datetime('now')),
      platform_status TEXT NOT NULL DEFAULT '', attachment_url TEXT NOT NULL DEFAULT '',
      slip_ref TEXT NOT NULL DEFAULT '', slip_ref_source TEXT NOT NULL DEFAULT '',
      ocr_status TEXT NOT NULL DEFAULT '', ocr_attachment_url TEXT NOT NULL DEFAULT '',
      ocr_attempts INTEGER NOT NULL DEFAULT 0, ocr_error TEXT NOT NULL DEFAULT '',
      ocr_ref TEXT NOT NULL DEFAULT '', ocr_amount TEXT NOT NULL DEFAULT '', ocr_account TEXT NOT NULL DEFAULT '',
      ocr_ref_conf INTEGER NOT NULL DEFAULT -1, ocr_at TEXT NOT NULL DEFAULT '',
      auto_claim_error TEXT NOT NULL DEFAULT '',
      UNIQUE(company_id, tx_id)
    );
    CREATE TABLE bank_balance_log (id INTEGER PRIMARY KEY, bank_account_id INTEGER, tx_id TEXT UNIQUE, amount REAL);
  `);
  addCompany(db, { id: "alpha", name: "Alpha" });
  return db;
}
function pending(db, txId, { type = "DEPOSIT", slip = "https://cdn.example.com/a.jpg", ref = "", source = "", state = "pending" } = {}) {
  db.prepare(
    `INSERT INTO bank_tx_pending (company_id, tx_id, tx_type, amount, username, name, tx_time, state, attachment_url, slip_ref, slip_ref_source)
     VALUES ('alpha', ?, ?, 300, 'u', 'U', '2026-11-23 10:00:00', ?, ?, ?, ?)`
  ).run(txId, type, state, slip, ref, source);
}
const row = (db, txId) => db.prepare("SELECT * FROM bank_tx_pending WHERE tx_id = ?").get(txId);
const fakeEngine = (text = DARK, words = [{ text: "2632702061927004", confidence: 91 }]) => {
  const calls = [];
  return {
    calls,
    fetchImage: async (url) => {
      calls.push(url);
      return Buffer.from("img");
    },
    recognize: async () => ({ text, words }),
  };
};

test("队列：待处理、有单据的充值单识别后回填 REF（来源 ocr），提现 / 没单据 / 已处理的不碰", async () => {
  const db = setup();
  pending(db, "D1");
  pending(db, "W1", { type: "WITHDRAW" });
  pending(db, "D2", { slip: "" });
  pending(db, "D3", { state: "approved" });
  const engine = fakeEngine();
  const n = await processSlipOcrQueue(db, engine, { limit: 10 });
  assert.equal(n, 1);
  assert.equal(engine.calls.length, 1);
  const r = row(db, "D1");
  assert.equal(r.ocr_status, "done");
  assert.equal(r.ocr_ref, "2632702061927004");
  assert.equal(r.ocr_amount, "300.00");
  assert.equal(r.ocr_account, "0001393052");
  assert.equal(r.ocr_ref_conf, 91);
  assert.equal(r.slip_ref, "2632702061927004");
  assert.equal(r.slip_ref_source, "ocr");
  assert.equal(row(db, "W1").ocr_status, "");
  // 同一张图不重复识别
  assert.equal(await processSlipOcrQueue(db, engine, { limit: 10 }), 0);
});

test("员工手填过的 REF 不覆盖；OCR 结果照样存着供比对", async () => {
  const db = setup();
  pending(db, "D1", { ref: "1111222233334444", source: "manual" });
  await processSlipOcrQueue(db, fakeEngine(), { limit: 10 });
  const r = row(db, "D1");
  assert.equal(r.slip_ref, "1111222233334444");
  assert.equal(r.slip_ref_source, "manual");
  assert.equal(r.ocr_ref, "2632702061927004");
});

test("客户换了单据：重新识别；新图认不出 REF 时清掉旧图的自动建议", async () => {
  const db = setup();
  pending(db, "D1");
  await processSlipOcrQueue(db, fakeEngine(), { limit: 10 });
  db.prepare("UPDATE bank_tx_pending SET attachment_url = 'https://cdn.example.com/b.jpg' WHERE tx_id = 'D1'").run();
  const engine = fakeEngine("blurry nothing", []);
  assert.equal(await processSlipOcrQueue(db, engine, { limit: 10 }), 1);
  const r = row(db, "D1");
  assert.equal(r.ocr_attachment_url, "https://cdn.example.com/b.jpg");
  assert.equal(r.ocr_ref, "");
  assert.equal(r.slip_ref, "");
  assert.equal(r.slip_ref_source, "");
});

test("取图 / 识别失败：记失败、最多试 3 次、两次之间隔够时间", async () => {
  const db = setup();
  pending(db, "D1");
  const broken = { fetchImage: async () => { throw new Error("HTTP 502"); }, recognize: async () => ({}) };
  let now = Date.parse("2026-11-23T00:00:00Z");
  const opts = { limit: 10, now: () => now };
  await processSlipOcrQueue(db, broken, opts);
  assert.equal(row(db, "D1").ocr_status, "failed");
  assert.equal(row(db, "D1").ocr_attempts, 1);
  assert.match(row(db, "D1").ocr_error, /502/);
  assert.equal(await processSlipOcrQueue(db, broken, opts), 0, "刚失败，还没到重试时间");
  now += 61_000;
  await processSlipOcrQueue(db, broken, opts);
  now += 61_000;
  await processSlipOcrQueue(db, broken, opts);
  assert.equal(row(db, "D1").ocr_attempts, 3);
  now += 61_000;
  assert.equal(await processSlipOcrQueue(db, broken, opts), 0, "试满 3 次就不再试");
});

test("识别期间单子被审批了 / 换了图：结果不写回", async () => {
  const db = setup();
  pending(db, "D1");
  const engine = {
    fetchImage: async () => {
      db.prepare("UPDATE bank_tx_pending SET attachment_url = 'https://cdn.example.com/new.jpg' WHERE tx_id = 'D1'").run();
      return Buffer.from("x");
    },
    recognize: async () => ({ text: DARK, words: [] }),
  };
  await processSlipOcrQueue(db, engine, { limit: 10 });
  assert.equal(row(db, "D1").slip_ref, "");
  assert.equal(row(db, "D1").ocr_status, "");
});

test("接单区列表带上 OCR 结果", async () => {
  const db = setup();
  pending(db, "D1");
  await processSlipOcrQueue(db, fakeEngine(), { limit: 10 });
  const [r] = listPendingTx(db, "alpha");
  assert.equal(r.ocr_amount, "300.00");
  assert.equal(r.ocr_account, "0001393052");
  assert.equal(r.slip_ref_source, "ocr");
  // 「识别中」要比对的那张图的地址也得带出来（p.*）
  assert.equal(r.ocr_attachment_url, r.attachment_url);
});

test("并行识别（2026-12-02 每秒来单）：多条车道同时跑，每张单只识别一次、全部回填", async () => {
  const db = setup();
  for (let i = 1; i <= 5; i++) pending(db, "D" + i, { slip: `https://cdn.example.com/${i}.jpg` });
  let inFlight = 0;
  let peak = 0;
  const seen = [];
  const engine = {
    fetchImage: async (url) => {
      seen.push(url);
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight -= 1;
      return Buffer.from("img");
    },
    recognize: async () => ({ text: DARK, words: [] }),
  };
  assert.equal(await processSlipOcrQueue(db, engine, { limit: 10, concurrency: 3 }), 5);
  assert.equal(peak, 3, "同时最多 concurrency 张");
  assert.equal(new Set(seen).size, 5, "没有一张被两条车道重复拿");
  assert.equal(seen.length, 5);
  for (let i = 1; i <= 5; i++) assert.equal(row(db, "D" + i).ocr_status, "done");
});

test("接单区指纹 pending_sig：OCR 识别完 / 来新单都会变，没变化时不变", async () => {
  const { pendingCounts } = require("../lib/bankApply");
  const db = setup();
  assert.equal(pendingCounts(db, "alpha").pending_sig, "0");
  pending(db, "D1");
  const a = pendingCounts(db, "alpha").pending_sig;
  assert.equal(pendingCounts(db, "alpha").pending_sig, a, "什么都没变，指纹不变");
  await processSlipOcrQueue(db, fakeEngine(), { limit: 10 });
  const b = pendingCounts(db, "alpha").pending_sig;
  assert.notEqual(b, a, "OCR 识别完，单数没变指纹也要变");
  pending(db, "D2");
  assert.notEqual(pendingCounts(db, "alpha").pending_sig, b);
});

test("接单区每 2 秒按指纹刷新（以前只比单数，OCR 结果要等 30 秒兜底）", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const page = fs.readFileSync(path.join(__dirname, "../../public/js/bank-ledger.js"), "utf8");
  assert.match(page, /const INTAKE_POLL_MS = 2000;/);
  assert.match(page, /setInterval\(refreshPendingBadge, INTAKE_POLL_MS\)/);
  assert.match(page, /pending-counts\?lite=1/);
  assert.match(page, /maybeRefreshIntake\(Number\(d\.pending_tx \|\| 0\), d\.pending_sig\)/);
});

test("「识别中」开关：队列没启动时 ocr_running 为 false，GET /pending-tx 带着它", () => {
  const { isSlipOcrRunning } = require("../services/slipOcr");
  assert.equal(isSlipOcrRunning(), false, "测试里没启动队列");
  const fs = require("node:fs");
  const path = require("node:path");
  const routes = fs.readFileSync(path.join(__dirname, "../routes/banks.js"), "utf8");
  // 结果是大家共用的缓存（lib/readCache.js）：识别开没开不在库里，必须进缓存 key。
  assert.match(routes, /const ocr = isSlipOcrRunning\(\);[\s\S]{0,320}`pending:\$\{cid\}:\$\{ocr\}`, \(\) => pendingTxPayload\(db, cid, ocr\)/);
  assert.match(routes, /return \{ rows, count: rows\.length, ocr_running: ocrRunning,/);
  const page = fs.readFileSync(path.join(__dirname, "../../public/js/bank-ledger.js"), "utf8");
  assert.match(page, /slipOcrRunning = Boolean\(tx\.ocr_running\)/);
  assert.match(page, /if \(!slipOcrRunning \|\| !flags \|\| flags\.tx_type !== "DEPOSIT"\) return false;/, "队列不在跑就不挂「识别中」");
});

test("审批前二次确认：充值本户、单据金额 / 收款户对不上时先弹确认，原因选填、随审批进审计", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const page = fs.readFileSync(path.join(__dirname, "../../public/js/bank-ledger.js"), "utf8");
  const start = page.indexOf("const mismatch = tr.dataset.txType === \"DEPOSIT\"");
  assert.ok(start > 0, "审批点击里要有对不上的判断");
  const block = page.slice(start, page.indexOf("function submitPendingApproval(", start));
  assert.match(block, /mode === "bank" \? slipMismatches\(tr, pendingRowData\(tr\)\)/, "只管充值进银行");
  assert.match(block, /if \(mismatch\.amount \|\| mismatch\.account\)/);
  assert.match(block, /reasonOptional: true/);
  assert.match(block, /if \(reason === null\) return;/, "取消就不审批");
  assert.match(block, /if \(reason\) body\.reason = reason;/);
  // 服务端把 body.reason 写进 pending.approved 审计
  const apply = fs.readFileSync(path.join(__dirname, "../lib/bankApply.js"), "utf8");
  assert.match(apply, /action: "pending\.approved",[\s\S]{0,400}reason: String\(body\.reason \|\| ""\)\.trim\(\)/);
});
