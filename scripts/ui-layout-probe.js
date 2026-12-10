/*
 * UI 布局探针（浏览器里跑，不是 Node 脚本）。
 *
 * 2026-12-08 审查只量了「整页横向溢出」，支付设置 STATUS 表在卡片里横滚、按钮折成两行都没抓到——
 * .table-wrap 自带横滚，溢出被它吃掉了，整页看着是好的。这个探针把四类问题都查出来：
 *
 *   page    整页横向溢出（documentElement.scrollWidth > 视口）
 *   scroll  容器内横向滚动（overflow-x auto/scroll 且内容比框宽）——卡片里的表横滚就是这类
 *   clip    文字被截断（overflow hidden / ellipsis 且内容比框宽）
 *   wrap    按钮 / 徽标 / 表头文字折成多行
 *
 * 用法：在浏览器（DevTools Console 或 Claude 的 javascript_tool）里执行整个文件内容，返回结果对象。
 * 改了布局后在 1440 / 1100 / 800 / 375 四档宽度各跑一次，结果必须是 { total: 0 }。
 * 窄到一定程度才允许横滚的（交易记录 15 列流水表：金额不能截，容器 <1310 只能滚），在滚动容器上写
 * data-scroll-min="<列宽合计>"，容器比它窄时探针放行、比它宽还在滚就照报。
 * 平板档（视口 ≤1100）：8 列以上的报表横滚自动放行；一排横滑的页签 / 日期条写 data-scroll-x="tablet"。
 * 任何宽度都该横滚的（极少），写 data-scroll-x="ok" 并在旁边注释原因。别为了让探针过关而加这些属性。
 */
(() => {
  const issues = [];
  const vw = document.documentElement.clientWidth;

  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    const cs = getComputedStyle(el);
    if (cs.visibility === "hidden" || cs.display === "none") return false;
    if (el.closest('[hidden], [aria-hidden="true"]')) return false;
    // 关着的弹窗 / 抽屉：祖先 display:none 时 rect 已是 0；这里再挡一下透明不可点的
    for (let p = el; p && p !== document.body; p = p.parentElement) {
      const pcs = getComputedStyle(p);
      if (pcs.opacity === "0" && pcs.pointerEvents === "none") return false;
    }
    return true;
  };

  const label = (el) => {
    let s = el.tagName.toLowerCase();
    if (el.id) return `${s}#${el.id}`;
    const cls = [...el.classList].slice(0, 3).join(".");
    if (cls) s += `.${cls}`;
    const host = el.closest("[id]");
    return host && host !== el ? `#${host.id} ${s}` : s;
  };

  const text = (el) => (el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 40);

  // 1. 整页
  const docW = document.documentElement.scrollWidth;
  if (docW > vw + 1) issues.push({ kind: "page", where: "document", over: docW - vw });

  for (const el of document.body.querySelectorAll("*")) {
    if (el.closest('[data-scroll-x="ok"]')) continue;
    if (!visible(el)) continue;
    const cs = getComputedStyle(el);
    const over = el.scrollWidth - el.clientWidth;

    // 2. 容器内横滚
    if ((cs.overflowX === "auto" || cs.overflowX === "scroll") && over > 2 && el.clientWidth > 0) {
      if (el.clientWidth < Number(el.dataset.scrollMin || 0)) continue;
      // ≤1100 是平板档（DESIGN.md 三档断点之一）：8 列以上的报表在自己的框里横滚、第一列钉住，是定好的做法；
      // 一排横滑的页签 / 日期条要在元素上写 data-scroll-x="tablet" 才放行。桌面档一律照报。
      if (vw <= 1100) {
        if (el.dataset.scrollX === "tablet") continue;
        const tbl = el.querySelector(":scope > table");
        const cols = tbl ? Math.max(0, ...[...(tbl.tHead?.rows || [])].map((r) => [...r.cells].reduce((n, c) => n + c.colSpan, 0))) : 0;
        if (cols >= 8) continue;
      }
      issues.push({ kind: "scroll", where: label(el), box: el.clientWidth, content: el.scrollWidth, over });
      continue;
    }

    // 3. 文字截断（只看直接带文字的元素，免得一层层祖先重复报）
    const clips = cs.overflowX === "hidden" || cs.overflowX === "clip" || cs.textOverflow === "ellipsis";
    const ownText = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
    // clientWidth ≤ 2 是故意藏起来的（侧栏收起时的菜单字、sr-only），不算截断
    // 带省略号的超 1px 就会显示「…」（12 位单号曾这样少半个字），只 hidden 的给 1px 取整余量
    const minOver = cs.textOverflow === "ellipsis" ? 0 : 1;
    if (clips && ownText && over > minOver && el.clientWidth > 2 && !/^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName)) {
      issues.push({ kind: "clip", where: label(el), text: text(el), over });
    }

    // 4. 不该折行的短文字折行了：按钮、徽标、表头
    if (el.matches("button, .btn, a.btn, th, .badge, .ledger-status, [class*='-badge'], [class*='-chip']")) {
      const t = text(el);
      if (!t || el.querySelector("br")) continue;
      // 只量文字节点本身：图标在上、文字在下的按钮（手机底栏）不算折行；
      // 同一行里不同字体的文字框顶部会差一两像素（「中」「EN」），按 0.6 个字号分行
      const gap = parseFloat(cs.fontSize) * 0.6;
      const tops = [];
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        if (!n.textContent.trim()) continue;
        const range = document.createRange();
        range.selectNodeContents(n);
        for (const r of range.getClientRects()) if (r.width > 0) tops.push(r.top);
      }
      tops.sort((a, b) => a - b);
      const lines = tops.reduce((n, top, i) => (i && top - tops[i - 1] > gap ? n + 1 : n), tops.length ? 1 : 0);
      if (lines > 1) issues.push({ kind: "wrap", where: label(el), text: t, lines });
    }
  }

  return { page: location.pathname, width: vw, theme: document.documentElement.dataset.theme || "light", total: issues.length, issues: issues.slice(0, 30) };
})();
