// 登记池的未认领名单要跟着认领走（public/js/bank-ins.js 的 syncList，2026-12-27 员工报「有些电脑那笔一直挂着」）。
// 真的 banks 路由 + 整份页面脚本跑在一个很小的假 DOM 上，几台「电脑」看同一家公司。守着的规矩：
// - 单进来被认领后，每台电脑的名单都少掉那一笔，**自己登记的那台也一样**；
// - 名单的请求卡住 / 失败，下一次刷新要能再拉，不能从此不动；
// - 指纹没变就不重拉，正在拉的不重复拉。
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const app = require("./helpers/bankInsApp").createApp("bank-ins-pool");

const SOURCE = fs.readFileSync(path.join(__dirname, "..", "..", "public", "js", "bank-ins.js"), "utf8");

function fakeElement() {
  const listeners = {};
  const parts = new Map();
  const attrs = {};
  const el = {
    value: "", textContent: "", hidden: false, disabled: false, dataset: {}, scrollTop: 0, children: [], parent: null,
    addEventListener: (type, fn) => { (listeners[type] ||= []).push(fn); },
    fire: (type, event = {}) => (listeners[type] || []).forEach((fn) => fn({ target: el, preventDefault() {}, ...event })),
    setAttribute: (k, v) => { attrs[k] = v; },
    getAttribute: (k) => attrs[k] ?? null,
    querySelector: (sel) => parts.get(sel) || parts.set(sel, fakeElement()).get(sel),
    querySelectorAll: () => [...el.children],
    appendChild: (child) => { child.parent = el; el.children.push(child); },
    remove: () => { if (el.parent) el.parent.children = el.parent.children.filter((c) => c !== el); },
    focus() {}, select() {},
  };
  let html = "";
  Object.defineProperty(el, "innerHTML", { get: () => html, set: (v) => { html = v; el.children = []; } });
  return el;
}

/** 一台电脑：开着交易页的登记池。api 可以换掉，用来模拟网络卡住。 */
function openComputer(bankId) {
  const els = new Map();
  const $ = (id) => els.get(id) || els.set(id, fakeElement()).get(id);
  const pc = { loads: 0, intercept: null };
  const inflight = new Set();
  const api = (url, opts = {}) => {
    const p = (async () => {
      if (url.endsWith("/unclaimed")) {
        pc.loads += 1;
        if (pc.intercept) return pc.intercept(opts);
      }
      const r = await app.req(opts.method || "GET", url.replace("/api/banks", ""), opts.body && JSON.parse(opts.body));
      if (r.status !== 200) throw new Error(r.body.error);
      return r.body;
    })();
    inflight.add(p);
    p.catch(() => {}).finally(() => inflight.delete(p));
    return p;
  };
  const window = {
    BankCommon: { esc: String, fmt: (v) => Number(v).toFixed(2), tabLabel: (b) => b.bank_branch, tr: (s) => s },
    BankLifecycle: { isOperating: () => true, isBanned: () => false },
    bankSelectOptionsHtml: () => "",
    addEventListener() {},
  };
  vm.runInNewContext(SOURCE, {
    window, api, AbortSignal, console,
    document: { getElementById: $, createElement: fakeElement },
    setInterval() {},
    renderIcons() {}, showToast() {},
    dashCurrencySymbol: () => "K",
    todaySydney: () => "2026-12-27",
  });
  pc.settle = async () => {
    do {
      await Promise.allSettled([...inflight]);
      await new Promise((r) => setImmediate(r));
    } while (inflight.size);
  };
  // 接单区刷新一次（bank-ledger.js 的 loadPendingPanels）：把名单的指纹交给登记池。
  pc.refresh = async () => {
    window.BankIns.syncList((await app.req("GET", "/pending-tx")).body.unclaimed_sig);
    await pc.settle();
  };
  pc.sync = (sig) => window.BankIns.syncList(sig);
  pc.register = async (ref, amount) => {
    $("bank-in-bank").value = String(bankId);
    const [row] = $("bank-in-rows").children;
    row.querySelector(".bank-in-ref").value = ref;
    row.querySelector(".bank-in-amount").value = String(amount);
    $("bank-in-submit").fire("click");
    await pc.settle();
  };
  pc.list = () => [...$("bank-in-list").innerHTML.matchAll(/bank-in-item-ref mono" translate="no">([^<]*)</g)].map((m) => m[1]);
  return pc;
}

let bank;
let seq = 0;
const nextRef = () => `2633201000${String(++seq).padStart(6, "0")}`;
const claim = async (txId, ref, amount) => {
  app.addDeposit(txId, amount, { slipRef: ref });
  const r = await app.req("POST", `/pending-tx/${txId}/approve`, { mode: "bank", bank_account_id: bank, slip_ref: ref, remark: "" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
};

test.before(async () => {
  await app.start();
  app.handler = () => app.ok({});
  bank = app.addBank("BSP968", "1001356089");
});
test.after(() => app.stop());

for (const [label, waiting] of [["名单本来是空的", 0], ["名单里本来还有一笔", 1]]) {
  test(`单进来认领后，登记的那台和旁边那台都移开那一笔（${label}）`, async () => {
    const old = nextRef();
    if (waiting) await app.register(bank, [{ slip_ref: old, amount: "77" }]);
    const mine = openComputer(bank);
    const other = openComputer(bank);
    await mine.refresh();
    await other.refresh();

    const ref = nextRef();
    await mine.register(ref, 300);
    await mine.refresh();
    await other.refresh();
    assert.ok(mine.list().includes(ref) && other.list().includes(ref), "两台都看得到刚登记的");

    await claim(`P-${ref}`, ref, 300);
    await mine.refresh();
    await other.refresh();
    const left = waiting ? [old] : [];
    assert.deepEqual(other.list(), left, "旁边那台");
    assert.deepEqual(mine.list(), left, "登记的那台");
  });
}

test("名单的请求卡住：到点放弃，下一次刷新照样拉回来", async () => {
  const pc = openComputer(bank);
  await pc.refresh();
  const ref = nextRef();
  await app.register(bank, [{ slip_ref: ref, amount: "50" }]);
  let signal = null;
  // 网络半路没了：fetch 不会自己报错，只有带了超时信号才停得下来。
  pc.intercept = (opts) => {
    signal = opts.signal;
    return Promise.reject(Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }));
  };
  await pc.refresh();
  assert.ok(signal instanceof AbortSignal, "名单请求要带超时，否则卡住一次就再也不更新");
  pc.intercept = null;
  await pc.refresh();
  assert.ok(pc.list().includes(ref));
});

test("指纹没变不重拉；同一个指纹正在拉也不重复拉", async () => {
  const pc = openComputer(bank);
  await pc.refresh();
  const loads = pc.loads;
  await pc.refresh();
  assert.equal(pc.loads, loads, "没变");
  pc.sync("changed");
  pc.sync("changed");
  assert.equal(pc.loads, loads + 1, "正在拉");
  await pc.settle();
});
