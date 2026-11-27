// 拆分调钱弹窗「一批」的前端校验（public/js/split-allocation.js），规则与后端 help_split 同口径，
// 见 CONTEXT.md「拆分调钱」。后端另有 split-partial.test.js 守着真正的落账。
const test = require("node:test");
const assert = require("node:assert/strict");
const { computeSplitAllocation } = require("../../public/js/split-allocation");

const run = (o) => computeSplitAllocation({ remaining: 1000, balances: { 1: 1000, 2: 100 }, ...o });

test("全部自家户口付满：valid，不是分批，提交 self_rows", () => {
  // 户口 2 默认只有 100：余额不够会被拦（docs/adr/0001），这条测的是付满，给够余额。
  const s = run({
    balances: { 1: 1000, 2: 1000 },
    selfRows: [{ bank_account_id: "1", amount: "600" }, { bank_account_id: "2", amount: "400" }],
  });
  assert.equal(s.valid, true);
  assert.equal(s.partial, false);
  assert.equal(s.error, "");
  assert.deepEqual(s.body, { self_rows: [{ bank_account_id: 1, amount: 600 }, { bank_account_id: 2, amount: 400 }], splits: [] });
});

test("少于还差就是分批付：valid + 提示付完还差多少", () => {
  const s = run({ selfRows: [{ bank_account_id: "1", amount: "100" }, { bank_account_id: "2", amount: "100" }] });
  assert.equal(s.valid, true);
  assert.equal(s.partial, true);
  assert.equal(s.info, "付完这批还差 800.00");
});

test("超过还差：不能提交", () => {
  const s = run({ selfRows: [{ bank_account_id: "1", amount: "1000.01" }] });
  assert.equal(s.valid, false);
  assert.equal(s.error, "超出 0.01");
});

test("空白行忽略；一行都没有不能提交", () => {
  const s = run({ selfRows: [{ bank_account_id: "", amount: "" }], helperRows: [{ c_status: "", amount: "" }] });
  assert.equal(s.valid, false);
  assert.equal(s.error, "请至少填写 1 个自付户口或协助方");
  assert.equal(s.selfView[0].blank, true);
});

test("半填的行挡住提交：有户口没金额、有金额没户口、协助方缺 C STATUS", () => {
  assert.equal(run({ selfRows: [{ bank_account_id: "1", amount: "" }] }).error, "请填写每个自付户口和金额");
  assert.equal(run({ selfRows: [{ bank_account_id: "", amount: "50" }] }).error, "请填写每个自付户口和金额");
  assert.equal(run({ helperRows: [{ c_status: "", amount: "50" }] }).error, "请填写每个协助方和金额");
});

test("一批最多 10 个不同户口；同一户口多行只算一个", () => {
  const eleven = Array.from({ length: 11 }, (_, i) => ({ bank_account_id: String(i + 1), amount: "10" }));
  assert.equal(run({ selfRows: eleven }).error, "一次最多 10 个不同的自付户口");
  const sameTwice = [...eleven.slice(0, 10), { bank_account_id: "1", amount: "10" }];
  assert.equal(run({ selfRows: sameTwice }).valid, true);
});

// PAPUA 2026-11-27 推翻了原版「余额不拦」（docs/adr/0001）：付后 < 0 是错误，不能提交。
test("余额 · 付后：同户口逐行累减，付后 < 0 标红且不能提交（余额不够拦死）", () => {
  const s = run({
    selfRows: [
      { bank_account_id: "2", amount: "60" },
      { bank_account_id: "2", amount: "60" },
      { bank_account_id: "1", amount: "100" },
    ],
  });
  assert.deepEqual(s.selfView.map((v) => [v.balance, v.after, v.negative]), [
    [100, 40, false],
    [100, -20, true],
    [1000, 900, false],
  ]);
  assert.equal(s.valid, false);
  assert.match(s.error, /余额不够/);
});

test("付后扣手续费：每个自付行各扣一次，同户口两行就是两次", () => {
  const two = (balance2) => computeSplitAllocation({
    remaining: 1000,
    fee: 0.5,
    balances: { 1: 1000, 2: balance2 },
    selfRows: [{ bank_account_id: "2", amount: "50" }, { bank_account_id: "2", amount: "50" }],
  });
  assert.deepEqual(two(101).selfView.map((v) => v.after), [50.5, 0]);
  assert.equal(two(101).valid, true);
  assert.equal(two(100.99).valid, false, "需要 50 + 50 + 2 × 0.5 = 101");
  const helperOnly = computeSplitAllocation({ remaining: 100, fee: 0.5, helperRows: [{ c_status: "X", amount: "100" }] });
  assert.equal(helperOnly.valid, true, "协助方行不扣手续费、不看余额");
});

// 2026-11-13 上线后员工截图：协助方填 -201.33 / -100（习惯把付出去的钱写成负数）被判成「没填金额」。
// 以前的 parseNum 与后端 money() 都取绝对值，这里必须同口径，否则又是一道前端独有的拦截。
test("金额写成负数照样认（取绝对值，与 parseNum / 后端 money() 同口径）", () => {
  const s = computeSplitAllocation({
    remaining: 301.33,
    helperRows: [{ c_status: "AuX6", amount: "-201.33" }, { c_status: "EZ68", amount: "-100" }],
  });
  assert.equal(s.error, "");
  assert.equal(s.valid, true);
  assert.equal(s.partial, false);
  assert.deepEqual(s.body.splits, [{ c_status: "AuX6", amount: 201.33 }, { c_status: "EZ68", amount: 100 }]);
  assert.equal(run({ selfRows: [{ bank_account_id: "1", amount: "-100" }] }).body.self_rows[0].amount, 100);
  assert.equal(run({ selfRows: [{ bank_account_id: "1", amount: "0" }] }).error, "请填写每个自付户口和金额", "0 仍然不算填了");
});

test("自付与协助方混着填；金额带千分位逗号也认", () => {
  const s = run({
    selfRows: [{ bank_account_id: "1", amount: "700" }],
    helperRows: [{ c_status: "RX66", amount: "300" }],
  });
  assert.deepEqual(s.body.splits, [{ c_status: "RX66", amount: 300 }]);
  assert.equal(s.partial, false);
  assert.equal(computeSplitAllocation({ remaining: 1500, selfRows: [{ bank_account_id: "1", amount: "1,500" }] }).valid, true);
});
