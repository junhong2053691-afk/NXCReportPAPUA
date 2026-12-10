// scripts/probe-platform-paging.js 的判断逻辑（盘方交易列表的排序 / 日期筛选口径）。脚本本身对真盘方只读。
const test = require("node:test");
const assert = require("node:assert/strict");
const { toWall, timeFormat, orderOf, numericCompare, windowSpill, filterVerdict } = require("../../scripts/probe-platform-paging");

test("顺序判断：降序 / 升序 / 不单调 / 全相同 / 数据不足；空值跳过；单号按数字比", () => {
  assert.equal(orderOf(["2026-12-10 10:03:00", "2026-12-10 10:02:00", "", "2026-12-10 10:01:00"]), "降序");
  assert.equal(orderOf(["a", "b", "c"]), "升序");
  assert.match(orderOf(["a", "c", "b", "d"]), /^不单调/);
  assert.equal(orderOf(["x", "x", "x"]), "全相同");
  assert.equal(orderOf(["x", ""]), "数据不足");
  assert.equal(orderOf(["9", "10", "11"], numericCompare), "升序", "9 < 10，不按字符串比");
});

test("时间格式与换算：不带时区的原样；带 Z 的换成实例时区墙上时间", () => {
  assert.equal(toWall("2026-12-10 10:00:00"), "2026-12-10 10:00:00");
  assert.equal(toWall("2026-12-10T10:00:00"), "2026-12-10 10:00:00");
  assert.match(toWall("2026-12-10T00:00:00Z"), /^2026-12-10 \d{2}:00:00$/);
  assert.equal(toWall(""), "");
  assert.equal(timeFormat("2026-12-10 10:00:00"), "YYYY-MM-DD HH:MM:SS（不带时区）");
  assert.equal(timeFormat("2026-12-10T00:00:00Z"), "ISO（UTC，带 Z）");
  assert.equal(timeFormat(null), "空");
});

const row = (created, end) => ({ createdDateTime: created, processedDateTime: end, endDateTime: end });

test("日期口径：完成时间溢出窗口而下单时间都在 → 按下单时间筛", () => {
  const early = windowSpill([row("2026-12-10 09:00:00", "2026-12-10 11:50:00"), row("2026-12-10 09:10:00", "2026-12-10 09:20:00")], "2026-12-10 00:00:00", "2026-12-10 11:30:00");
  const late = windowSpill([row("2026-12-10 11:40:00", "2026-12-10 11:41:00")], "2026-12-10 11:30:00", "2026-12-10 12:00:00");
  assert.equal(early.endDateTime.after, 1);
  assert.match(filterVerdict(early, late), /^按下单时间/);
});

test("日期口径：下单时间早于窗口而完成时间都在 → 按完成时间筛；都在窗口内 → 证据不够", () => {
  const early = windowSpill([row("2026-12-10 09:00:00", "2026-12-10 09:05:00")], "2026-12-10 00:00:00", "2026-12-10 11:30:00");
  const late = windowSpill([row("2026-12-10 08:00:00", "2026-12-10 11:50:00")], "2026-12-10 11:30:00", "2026-12-10 12:00:00");
  assert.match(filterVerdict(early, late), /^按完成时间/);
  const quiet = windowSpill([row("2026-12-10 09:00:00", "2026-12-10 09:01:00")], "2026-12-10 00:00:00", "2026-12-10 11:30:00");
  assert.match(filterVerdict(quiet, windowSpill([], "a", "b")), /^证据不够/);
});
