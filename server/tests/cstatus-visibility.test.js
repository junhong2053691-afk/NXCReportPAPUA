// PAPUA（2026-11-23 用户要求）：公司没设 C STATUS 选项就把 C STATUS 从界面上收起来，
// 加一个选项就自动回来；交易页右栏只留 REPORT，C STATUS 桌面上也走抽屉。规则在 bank-common.js 的 usesCStatus。
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const read = (...parts) => fs.readFileSync(path.join(__dirname, "../..", ...parts), "utf8");

function loadUsesCStatus() {
  const common = read("public", "js", "bank-common.js");
  const m = common.match(/function usesCStatus\([^)]*\) \{[\s\S]*?\n  \}/);
  assert.ok(m, "usesCStatus 不在 bank-common.js 预期位置");
  return new Function(`${m[0]}\nreturn usesCStatus;`)();
}

test("usesCStatus：有选项就用；没选项但当天还有 C STATUS 数据也照样显示", () => {
  const usesCStatus = loadUsesCStatus();
  assert.equal(usesCStatus([], null, []), false, "无选项无数据 → 收起");
  assert.equal(usesCStatus(undefined, undefined, undefined), false);
  assert.equal(usesCStatus([], { companyRows: [], reconcileAlerts: [] }, [{ c_status: "  " }]), false, "空白 C STATUS 不算数据");
  assert.equal(usesCStatus([{ name: "EZ68" }], null, []), true, "有选项 → 显示");
  assert.equal(usesCStatus([], { companyRows: [{ name: "EZ68", total: 10 }] }, []), true, "报表有 C STATUS 行");
  assert.equal(usesCStatus([], { reconcileAlerts: [{ name: "EZ68" }] }, []), true, "有对平告警");
  assert.equal(usesCStatus([], null, [{ c_status: "EZ68" }]), true, "流水里有 C STATUS");
});

test("页面接入：body.no-cstatus 收起各入口，抽屉按钮桌面也出现", () => {
  const ledger = read("public", "js", "bank-ledger.js");
  const channels = read("public", "js", "bank-channels.js");
  const css = read("public", "css", "style.css");
  const html = read("server", "index.js");

  assert.match(ledger, /BC\.usesCStatus\(cStatusOptions, dailyReport, ledgerRows\)/);
  assert.match(ledger, /document\.body\.classList\.toggle\("no-cstatus", !inUse\)/);
  // 提现 MODE 的「调钱」只在用 C STATUS 时出现；拆分调钱保留（本户自付可拆多户）。
  assert.match(ledger, /cStatusInUse\(\) \? '<option value="help">调钱<\/option>' : ""/);
  assert.match(channels, /BC\.usesCStatus\(cStatusOptions\)/);
  assert.match(channels, /#drain-mode option\[value="company"\]/);

  // C STATUS 只在抽屉里（2026-12-27 今日报表拿掉后页面上没有第二份），按钮不再只在 ≤700 出现。
  assert.doesNotMatch(html, /id="sheet-cstatus-rows"/);
  assert.match(html, /id="cstatus-drawer-rows"/);
  assert.doesNotMatch(css, /^\.cstatus-drawer-btn \{ display: none; \}/m);
  assert.match(css, /body\.no-cstatus \.cstatus-drawer-btn \{ display: none; \}/);
  for (const sel of ["#trf-cstatus-group", "#trf-cstatus-note", ".pend-split-helper-label", ".pend-split-add", ".sheet-table .col-cstatus"]) {
    assert.ok(css.includes(`body.no-cstatus ${sel}`), `缺少 ${sel} 的收起规则`);
  }
  assert.match(html, /id="trf-cstatus-note"/);
  assert.match(html, /id="cstatus-drawer-btn"/);
});
