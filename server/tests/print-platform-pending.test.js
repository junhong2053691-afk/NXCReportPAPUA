// scripts/print-platform-pending.js 的打码（真盘方演练第 ① 步）：输出要能直接截图发群里，
// 所以姓名 / 手机 / 账号 / 单据网址一律打码，只留结构、键名、长度；状态 / 类型 / 时间 / 金额 / 单号原样。
const test = require("node:test");
const assert = require("node:assert/strict");

const { maskText, maskValue, maskDeep, fieldInventory } = require("../../scripts/print-platform-pending");

test("maskText：数字串只留长度与末 2 位，字母词只留首字，网址只留域名", () => {
  assert.equal(maskText("0412345678"), "‹10位…78›");
  assert.equal(maskText("John Smith"), "J*** S****");
  assert.equal(maskText("BSP 0001393052"), "B** ‹10位…52›");
  assert.equal(maskText("https://cdn.example.com/slip/abc123.jpg?x=1"), "https://cdn.example.com/…（43 字）");
  assert.equal(maskText("张三"), "张*");
  assert.equal(maskText("12"), "**");
});

test("maskValue：白名单键原样，其余字符串打码；数字 / 布尔原样", () => {
  assert.equal(maskValue("status", "PENDING"), "PENDING");
  assert.equal(maskValue("type", "WITHDRAW"), "WITHDRAW");
  assert.equal(maskValue("createdAt", "2026-11-28 10:00:00"), "2026-11-28 10:00:00");
  assert.equal(maskValue("amount", "100.50"), "100.50");
  assert.equal(maskValue("transaction_id", "17271440755"), "17271440755");
  assert.equal(maskValue("amount", 100), 100);
  assert.equal(maskValue("amount", 250000), 250000, "金额键上的大数照样原样");
  assert.equal(maskValue("mobile", 412345678), "‹9位…78›", "手机号存成数字也打码");
  assert.equal(maskValue("pageIndex", 3), 3);
  assert.equal(maskValue("mobile", "0412345678"), "‹10位…78›");
  assert.equal(maskValue("bankAccountNumber", "0001393052"), "‹10位…52›");
  assert.equal(maskValue("status", null), null);
  // 白名单键的值不像预期格式时照样打码（例如 amount 里塞了文字）
  assert.equal(maskValue("amount", "acc 0001393052"), "a** ‹10位…52›");
  assert.equal(maskValue("createdAt", "John"), "J***");
});

test("maskDeep：结构、键名、数组长度不变，嵌套里的个人信息也打码", () => {
  const row = {
    transactionId: "T1",
    status: "PENDING",
    amount: 100,
    user: { username: "demo88", name: "Demo Customer", mobile: "0412345678" },
    details: { bank: { name: "BSP", account: "0001393052", holder: "Demo Customer" }, slip: "https://x.test/a.png" },
    tags: ["vip", "new"],
  };
  const out = maskDeep(row);
  assert.deepEqual(Object.keys(out), Object.keys(row));
  assert.equal(out.transactionId, "T1");
  assert.equal(out.status, "PENDING");
  assert.equal(out.user.name, "D*** C*******");
  assert.equal(out.user.mobile, "‹10位…78›");
  assert.equal(out.details.bank.account, "‹10位…52›");
  assert.equal(out.details.slip, "https://x.test/…（20 字）");
  assert.equal(out.tags.length, 2);
  assert.ok(!JSON.stringify(out).includes("0412345678"));
  assert.ok(!JSON.stringify(out).includes("Customer"));
});

test("fieldInventory：每个路径的出现 / 有值行数、类型、打码样本、纯数字串长度", () => {
  const inv = fieldInventory([
    { status: "PENDING", details: { account: "0001393052", note: "" } },
    { status: "PENDING", details: { account: "", note: "hi" }, extra: [1, 2] },
  ]);
  const f = (p) => inv.find((x) => x.path === p);
  assert.deepEqual([f("status").rows, f("status").filled, f("status").sample], [2, 2, "PENDING"]);
  assert.deepEqual([f("details.account").rows, f("details.account").filled], [2, 1]);
  assert.equal(f("details.account").sample, "‹10位…52›");
  assert.deepEqual(f("details.account").digitLengths, [10]);
  assert.equal(f("extra[]").rows, 1);
  assert.equal(f("extra[]").types, "number");
});
