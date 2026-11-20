const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { bankDatabase: database, addAccount } = require("./bank-fixture");
const {
  LIFECYCLE,
  statusOf,
  isOperating,
  isBanned,
  isArchived,
  isUsableForEntry,
  isCountedInTotals,
  isAlertEligible,
  isVisibleInTelegram,
  SQL_OPERATING,
} = require("../lib/bankLifecycle");
const lifecycle = require("../lib/bankLifecycle");

test("PAPUA 2026-11-18 取消渠道类型：不再导出人头 / 幽灵 / PG 的显示表", () => {
  for (const name of ["KIND_LABELS", "KIND_TAGS", "kindOf", "kindLabel", "kindTag"]) {
    assert.equal(lifecycle[name], undefined, `${name} 应已删除`);
  }
});

// 六个输入 × 全部谓词的真值表。核心是最后两行：空值归 active（schema 默认），
// 枚举外的脏值归 archived（失败关闭）——绝不能被当成可用账户。
test("statusOf 归一化：空值→active，枚举外→archived（失败关闭）", () => {
  assert.equal(statusOf({ lifecycle_status: "active" }), LIFECYCLE.ACTIVE);
  assert.equal(statusOf({ lifecycle_status: "banned" }), LIFECYCLE.BANNED);
  assert.equal(statusOf({ lifecycle_status: "archived" }), LIFECYCLE.ARCHIVED);
  assert.equal(statusOf({ lifecycle_status: "" }), LIFECYCLE.ACTIVE, "空串按 schema 默认");
  assert.equal(statusOf({}), LIFECYCLE.ACTIVE, "字段缺失按 schema 默认");
  assert.equal(statusOf({ lifecycle_status: "  " }), LIFECYCLE.ACTIVE, "纯空白按 schema 默认");

  assert.equal(statusOf({ lifecycle_status: "garbage" }), LIFECYCLE.ARCHIVED, "脏值必须失败关闭");
  assert.equal(statusOf({ lifecycle_status: "Active" }), LIFECYCLE.ARCHIVED, "大小写不同即脏值");
  assert.equal(statusOf(null), LIFECYCLE.ARCHIVED, "空账户不是可用账户");
});

test("脏值不得被任何谓词当成可用账户", () => {
  const dirty = { lifecycle_status: "garbage", account_kind: "nominee" };
  assert.equal(isOperating(dirty), false);
  assert.equal(isUsableForEntry(dirty), false, "脏值不能收钱");
  assert.equal(isCountedInTotals(dirty), false, "脏值不能进合计");
  assert.equal(isAlertEligible(dirty), false);
  assert.equal(isBanned(dirty), false);
  assert.equal(isArchived(dirty), true);
});

test("三态在各谓词上的行为", () => {
  const active = { lifecycle_status: "active", account_kind: "nominee" };
  const banned = { lifecycle_status: "banned", account_kind: "nominee" };
  const archived = { lifecycle_status: "archived", account_kind: "nominee" };

  assert.deepEqual(
    [active, banned, archived].map(isOperating),
    [true, false, false]
  );
  assert.deepEqual(
    [active, banned, archived].map(isUsableForEntry),
    [true, false, false],
    "封禁与归档都不能作为落账目标"
  );
  assert.deepEqual(
    [active, banned, archived].map(isAlertEligible),
    [true, false, false],
    "封禁与归档都不参与阈值报警"
  );
  assert.deepEqual(
    [active, banned, archived].map(isVisibleInTelegram),
    [true, true, false],
    "封禁仍出现在 /balance（钱在哪必须完整），归档不出现"
  );
});

test("isCountedInTotals：只看生命周期，残留的老类型值（含 PG）一律计入（PAPUA 2026-11-18）", () => {
  assert.equal(isCountedInTotals({ lifecycle_status: "active", account_kind: "nominee" }), true);
  assert.equal(isCountedInTotals({ lifecycle_status: "active", account_kind: "ghost" }), true);
  assert.equal(
    isCountedInTotals({ lifecycle_status: "active", account_kind: "payment_gateway" }),
    true,
    "取消渠道类型后 PG 不再是例外"
  );
  assert.equal(isCountedInTotals({ lifecycle_status: "banned", account_kind: "nominee" }), false);
  assert.equal(isCountedInTotals({ lifecycle_status: "archived", account_kind: "nominee" }), false);
});

// 这条是能抓到 `lifecycle_status != 'banned'` 那类反向白名单的断言。改造前的写法会让
// archived 和脏值一起被选出来当成可用账户。
test("SQL_OPERATING 是正向白名单：只选出 active，archived 与脏值都排除", () => {
  const db = database();
  const ids = {
    active: addAccount(db, { lifecycle_status: "active", account_name: "A" }),
    banned: addAccount(db, { lifecycle_status: "banned", account_name: "B" }),
    archived: addAccount(db, { lifecycle_status: "archived", account_name: "C" }),
    dirty: addAccount(db, { lifecycle_status: "garbage", account_name: "D" }),
  };

  const rows = db
    .prepare(`SELECT id FROM bank_accounts WHERE company_id = ? AND ${SQL_OPERATING}`)
    .all("alpha");

  assert.deepEqual(rows.map((r) => r.id), [ids.active]);

  // 反向白名单会放行 archived 和脏值——这正是改造前的行为，记录下来当反例。
  const loose = db
    .prepare("SELECT id FROM bank_accounts WHERE company_id = ? AND lifecycle_status != 'banned'")
    .all("alpha");
  assert.equal(loose.length, 3, "反向白名单会放行 archived 与脏值（故不可用）");
  assert.ok(loose.some((r) => r.id === ids.archived));
  assert.ok(loose.some((r) => r.id === ids.dirty));
});

// public/js/app.js 里有一份 window.BankLifecycle 镜像。两边漂移的后果很具体：前端把
// 归档账户当成可用，于是它重新出现在录入下拉和余额汇总里。
//
// 这里不止断言「字面量都在」——那种静态检查挡不住 `>=` 写成 `>` 这类错误。下面把镜像
// 真正 eval 出来，逐个输入与后端谓词对答案。app.js 是无构建的浏览器脚本，整体 eval 会
// 去碰 document，所以只截 window.BankLifecycle = Object.freeze({...}) 那一段。
function loadFrontendMirror() {
  const appJs = fs.readFileSync(path.join(__dirname, "..", "..", "public", "js", "app.js"), "utf8");
  const start = appJs.indexOf("window.BankLifecycle = Object.freeze({");
  assert.ok(start >= 0, "app.js 必须定义 window.BankLifecycle");
  const end = appJs.indexOf("\n});", start);
  assert.ok(end > start, "BankLifecycle 定义没有正常结束");
  const snippet = appJs.slice(start, end + 4);
  const window = {};
  // eslint-disable-next-line no-new-func
  new Function("window", snippet)(window);
  return window.BankLifecycle;
}

test("前端镜像的行为与后端谓词逐项一致", () => {
  const mirror = loadFrontendMirror();
  assert.ok(Object.isFrozen(mirror), "镜像应当冻结，避免页面脚本改掉判定");
  assert.deepEqual(mirror.LIFECYCLE, { ...LIFECYCLE }, "状态字面量必须两边一致");

  const inputs = [];
  for (const status of ["active", "banned", "archived", "", "   ", "garbage", "Active"]) {
    for (const kind of ["nominee", "ghost", "payment_gateway"]) {
      inputs.push({ lifecycle_status: status, account_kind: kind });
    }
  }
  inputs.push({ account_kind: "nominee" }); // 字段缺失
  inputs.push(null);

  for (const input of inputs) {
    const where = JSON.stringify(input);
    assert.equal(mirror.statusOf(input), statusOf(input), `statusOf 不一致：${where}`);
    assert.equal(mirror.isOperating(input), isOperating(input), `isOperating 不一致：${where}`);
    assert.equal(mirror.isBanned(input), isBanned(input), `isBanned 不一致：${where}`);
    assert.equal(mirror.isArchived(input), isArchived(input), `isArchived 不一致：${where}`);
    if (input) {
      assert.equal(
        mirror.isCountedInTotals(input),
        isCountedInTotals(input),
        `isCountedInTotals 不一致（前端汇总会与页面 KPI 对不上）：${where}`
      );
    }
  }
});
