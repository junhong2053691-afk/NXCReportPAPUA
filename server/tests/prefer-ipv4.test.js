// 盘方白名单只认 IPv4：服务入口与自检脚本都必须把解析顺序改成 ipv4first。
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const dns = require("dns");

test("require preferIpv4 后解析顺序是 ipv4first", () => {
  require("../lib/preferIpv4");
  assert.equal(dns.getDefaultResultOrder(), "ipv4first");
});

for (const rel of ["server/index.js", "scripts/check-api-access.js"]) {
  test(`${rel} 在最开头 require preferIpv4`, () => {
    const src = fs.readFileSync(path.join(__dirname, "..", "..", rel), "utf8");
    const firstRequire = src.match(/require\(["'][^"']+["']\)/);
    assert.ok(firstRequire, "找不到 require");
    assert.match(firstRequire[0], /preferIpv4/, "第一条 require 必须是 preferIpv4，否则之前加载的模块可能已发出请求");
  });
}
