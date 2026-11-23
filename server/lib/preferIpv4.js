// 连盘方优先走 IPv4（2026-11-20，PAPUA 本机首次连真盘方时踩到）。
//
// 盘方域名 A + AAAA 齐备，Node 默认解析顺序是 verbatim（照系统给的顺序），双栈机器上
// fetch（undici）会挑 IPv6 出口；而盘方 IP 白名单填的是 IPv4，于是回
// `Invalid Access IP [<IPv6 地址>]`。DEPLOY.md「IPv6 是个隐蔽坑」那段原来只建议
// 加启动参数 `--dns-result-order=ipv4first`——忘了加就时通时不通，所以写进代码。
//
// 进程级设置：服务入口与 scripts/check-api-access.js 都在最开头 require 一次。
const dns = require("dns");

if (typeof dns.setDefaultResultOrder === "function") {
  dns.setDefaultResultOrder("ipv4first");
}

module.exports = {};
