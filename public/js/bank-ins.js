// 进账登记池（交易页右栏，常驻；CONTEXT.md「进账登记」，2026-12-27 取代弹窗与今日报表）。
//
// 银行每进一笔钱就登记一笔：户口选一次，连续贴 REF、打金额，Enter 跳下一格，最后一格 Enter 加一行。
// 登记 = 记一条 unclaim；顾客的单来了服务端按 REF 配对。下半是未认领名单，点一条去交易记录改 / 删。
// 标了「钱包」的（Wantok Wallet）REF 不限格式，按金额 + 收款账号配，永远由人审批。
// 别人登记 / 系统认领之后名单要跟着变：接单区每次刷新都带名单的指纹（syncList），变了才重拉。
// 查重、金额与时间校验都在服务端（lib/bankIns.js），这里只把每行的结果标回那一行。
(function () {
  "use strict";

  if (!document.getElementById("bk-pool")) return; // 交易记录页也载入这一份脚本，那边没有登记池
  const BC = window.BankCommon;
  const LC = window.BankLifecycle;
  const { esc, fmt, tabLabel } = BC;
  const $ = (id) => document.getElementById(id);
  const MAX_ROWS = 200; // 与 lib/bankIns.js 的 MAX_ROWS 一致

  let host = { banks: () => [], nowTime: () => "", onSaved: () => {} }; // bank-ledger.js 接上（attach）
  let unclaimed = [];
  let submitting = false;
  let timeTouched = false;
  let lastBankId = "";
  let bankTouched = false;
  let listRequest = 0;
  let listSig = null; // 手上这份名单的指纹
  let askedSig = null; // 为哪个指纹拉过了
  let listDay = "";
  let companyEpoch = 0;

  const normalize = (v) => String(v || "").toUpperCase().replace(/[\s\-/]+/g, "");

  // 户口：运营中在前；封禁的放最后也能选（突然被封时漏登的钱，不登记就永远配不上）。归档的不列。
  function bankOptionsHtml(selected) {
    const all = host.banks();
    const active = all.filter((b) => LC.isOperating(b));
    const banned = all.filter((b) => LC.isBanned(b));
    return window.bankSelectOptionsHtml([...active, ...banned], (b) =>
      LC.isBanned(b) ? `${tabLabel(b)} · ${BC.tr("封禁中")}` : tabLabel(b), selected);
  }
  function defaultBankId() {
    if (lastBankId) return lastBankId;
    const live = host.banks().filter((b) => LC.isOperating(b) && Number(b.live_receiving));
    return live.length === 1 ? String(live[0].id) : ""; // 与充值单 BANK 预选同一条规矩
  }

  // 渠道列表到了 / 变了（bank-ledger.js 每次载入渠道都会叫）：补进下拉。员工选过的、或已经在录了的不换户口。
  function banksLoaded() {
    const sel = $("bank-in-bank");
    const keep = sel.value && (bankTouched || filledRows().length);
    const value = keep ? sel.value : defaultBankId() || sel.value;
    const html = bankOptionsHtml();
    if (sel.dataset.optionsHtml !== html) {
      sel.innerHTML = html;
      sel.dataset.optionsHtml = html;
    }
    if (sel.value !== value) sel.value = value;
  }
  // 没手动改过时间，格子里就一直走着「现在」（真正记的时间由服务端定）。
  function showNow() {
    $("bank-in-date").max = todaySydney();
    if (timeTouched) return;
    $("bank-in-date").value = todaySydney();
    $("bank-in-time").value = host.nowTime();
  }

  // ---- 录入行 ----------------------------------------------------------------
  const rowsBox = $("bank-in-rows");
  const entryRows = () => [...rowsBox.querySelectorAll(".bank-in-row")];
  function addRow(values = {}, after = null) {
    if (entryRows().length >= MAX_ROWS) return null;
    const row = document.createElement("div");
    row.className = "bank-in-row";
    row.innerHTML = `<input class="bank-in-ref mono" type="text" autocomplete="off" spellcheck="false" maxlength="60" aria-label="REF" placeholder="REF" value="${esc(values.ref || "")}">
      <input class="bank-in-amount" type="text" inputmode="decimal" autocomplete="off" aria-label="金额" placeholder="0.00" value="${esc(values.amount || "")}">
      <button type="button" class="bank-in-wallet" aria-pressed="false" title="钱包进账（Wantok Wallet）：REF 不限格式">钱包</button>
      <button type="button" class="icon-btn bank-in-del" title="删除这一行" aria-label="删除这一行"><i data-lucide="x"></i></button>
      <p class="bank-in-note" role="status" aria-live="polite"></p>`;
    if (after) after.after(row);
    else rowsBox.appendChild(row);
    renderIcons(row);
    noteRefLength(row);
    return row;
  }
  function setNote(row, tone, html) {
    const note = row.querySelector(".bank-in-note");
    note.dataset.tone = tone || "";
    note.innerHTML = html || "";
  }
  const isWallet = (row) => row.querySelector(".bank-in-wallet").getAttribute("aria-pressed") === "true";
  function setWallet(row, on) {
    row.querySelector(".bank-in-wallet").setAttribute("aria-pressed", on ? "true" : "false");
  }
  // 单据上的 REF 都是 16 位数字：不是就提醒一声，不拦（别家银行转进来的可能不一样）。
  // 像「294EWTA26344Byqd」的是 Wantok Wallet：自动标上「钱包」，员工自己按过就听员工的。钱包不限格式，不提醒。
  function noteRefLength(row) {
    const ref = normalize(row.querySelector(".bank-in-ref").value);
    if (!row.dataset.walletTouched) setWallet(row, /^\d{3}EWTA/.test(ref));
    setNote(row, "warn", ref && !isWallet(row) && !/^\d{16}$/.test(ref) ? `<span>不是 16 位数字，请核对。现在位数</span> <b translate="no">${ref.length}</b>` : "");
  }
  const rowValues = (row) => ({
    slip_ref: row.querySelector(".bank-in-ref").value.trim(),
    amount: row.querySelector(".bank-in-amount").value.trim(),
    wallet: isWallet(row),
  });
  const filledRows = () => entryRows().filter((row) => {
    const v = rowValues(row);
    return v.slip_ref || v.amount;
  });
  function syncTotals() {
    const filled = filledRows();
    const cents = filled.reduce((sum, row) => sum + Math.round(Number(rowValues(row).amount.replace(/,/g, "")) * 100 || 0), 0);
    $("bank-in-sum").textContent = `${filled.length} · ${dashCurrencySymbol()}${fmt(cents / 100)}`;
    $("bank-in-submit").disabled = submitting || !filled.length;
  }
  function resetRows() {
    rowsBox.innerHTML = "";
    addRow();
    syncTotals();
  }
  // 一次贴好几行（从表格复制）：一行一笔，「REF<Tab>金额」或只有 REF。
  function onPaste(e) {
    const input = e.target.closest(".bank-in-ref");
    if (!input) return;
    const lines = String(e.clipboardData?.getData("text") || "").split(/\r?\n/).filter((l) => l.trim());
    if (lines.length < 2 && !lines[0]?.includes("\t")) return;
    e.preventDefault();
    let row = input.closest(".bank-in-row");
    lines.forEach((line, i) => {
      const [ref, amount = ""] = line.split("\t").map((s) => s.trim());
      if (i === 0) {
        row.querySelector(".bank-in-ref").value = ref;
        if (amount) row.querySelector(".bank-in-amount").value = amount;
        noteRefLength(row);
      } else if (row) {
        row = addRow({ ref, amount }, row);
      }
    });
    const next = entryRows().find((r) => rowValues(r).slip_ref && !rowValues(r).amount);
    next?.querySelector(".bank-in-amount").focus();
    syncTotals();
  }
  function onEnter(e) {
    if (e.key !== "Enter" || e.isComposing) return;
    const input = e.target.closest("input");
    const row = input?.closest(".bank-in-row");
    if (!row) return;
    e.preventDefault();
    if (input.classList.contains("bank-in-ref")) {
      row.querySelector(".bank-in-amount").select();
      return;
    }
    const next = row.nextElementSibling || addRow();
    next?.querySelector(".bank-in-ref").focus();
  }

  // ---- 提交 ------------------------------------------------------------------
  function submit() {
    if (submitting) return;
    const err = $("bank-in-err");
    err.textContent = "";
    const bankId = $("bank-in-bank").value;
    if (!bankId) {
      err.textContent = "请选择进账的户口";
      $("bank-in-bank").focus();
      return;
    }
    const rows = filledRows();
    if (!rows.length) return;
    const date = $("bank-in-date").value;
    const time = $("bank-in-time").value;
    if (timeTouched && (!date || !time)) {
      err.textContent = "请填写到账日期和时间";
      return;
    }
    submitting = true;
    const epoch = companyEpoch;
    syncTotals();
    api("/api/banks/bank-ins", {
      method: "POST",
      body: JSON.stringify({
        bank_account_id: Number(bankId),
        // 没动过时间就不带，让服务端记「现在」。
        ...(timeTouched ? { entry_time: `${date} ${time}` } : {}),
        rows: rows.map(rowValues),
      }),
    }).then((result) => {
      if (epoch !== companyEpoch) return; // 等回包时换了公司：表单已经清空给下一家用了
      lastBankId = bankId;
      let registered = 0;
      let waiting = 0;
      for (const r of result.results || []) {
        const row = rows[r.index];
        if (r.status === "registered") {
          registered += 1;
          if (r.pending_tx) waiting += 1;
          row.remove();
        } else {
          // 没登记的留在原处，说明原因；和那边金额 / 户口对不上的标红。
          setNote(row, r.status === "invalid" || r.mismatch ? "bad" : "warn", `<span>${esc(r.message)}</span>`);
        }
      }
      const left = entryRows();
      if (!left.length) {
        addRow();
        timeTouched = false; // 面板一直开着：改过的时间只管这一批，下一批回到「现在」，免得记错日子
        showNow();
      }
      (entryRows()[0].querySelector(".bank-in-ref")).focus();
      if (registered) {
        showToast(waiting ? "已登记，接单区里有单正在等这笔钱" : "已登记", { tone: "success" });
        loadList();
        host.onSaved();
      }
      if (left.length) err.textContent = "有几笔没登记，原因写在那一行下面";
    }).catch((e) => {
      if (epoch === companyEpoch) err.textContent = e.message || "登记失败";
    }).finally(() => {
      submitting = false;
      syncTotals();
    });
  }

  // ---- 未认领名单 --------------------------------------------------------------
  function loadList() {
    const request = ++listRequest;
    return api("/api/banks/bank-ins/unclaimed", { bg: true }).then((d) => {
      if (request !== listRequest) return;
      unclaimed = d.rows || [];
      listSig = d.sig || "";
      listDay = todaySydney();
      $("bank-in-list-sum").textContent = `${d.count} · ${dashCurrencySymbol()}${fmt(d.total)}`;
      renderList();
    }).catch((e) => {
      if (request !== listRequest) return;
      askedSig = null; // 接单区下次刷新再试
      if (!unclaimed.length) $("bank-in-list").innerHTML = `<p class="bank-in-empty">${esc(e.message || "加载失败")}</p>`;
    });
  }
  // 接单区每次刷新都叫：名单的指纹变了（谁登记 / 改 / 删 / 认领了一笔）或过了一天（已等天数）才重拉。
  function syncList(sig = "") {
    const sameDay = !listDay || listDay === todaySydney();
    if (sameDay && (sig === listSig || sig === askedSig)) return;
    askedSig = sig;
    loadList();
    loadAuto();
  }
  function loadAuto() {
    const epoch = companyEpoch;
    api("/api/banks/auto-claim", { bg: true }).then((d) => {
      if (epoch !== companyEpoch) return;
      const box = $("bank-in-auto");
      box.hidden = false;
      box.dataset.on = d.enabled ? "1" : "";
      $("bank-in-auto-state").textContent = d.enabled ? "开" : "关";
    }).catch(() => {});
  }
  function renderList() {
    const q = normalize($("bank-in-search").value);
    const amount = q.replace(/,/g, "");
    const rows = q
      ? unclaimed.filter((r) => String(r.slip_ref || "").includes(q) || Number(r.amount_in).toFixed(2).startsWith(amount) || normalize(r.bank_acc).includes(q))
      : unclaimed;
    $("bank-in-list").innerHTML = rows.map((r) => {
      const day = String(r.entry_time || "").slice(0, 10);
      const href = `/bank-transactions.html?date=${encodeURIComponent(day)}${r.slip_ref ? `&q=${encodeURIComponent(r.slip_ref)}` : ""}`;
      return `<a class="bank-in-item" href="${esc(href)}" title="去交易记录改 / 删">
        <span class="bank-in-item-ref mono" translate="no">${esc(r.slip_ref || "—")}</span>
        <strong class="bank-in-item-amount" translate="no">${fmt(r.amount_in)}</strong>
        <span class="bank-in-item-meta">${r.bank_in_kind === "wallet" ? '<span class="bank-in-tag">钱包</span> ' : ""}<span translate="no">${esc(r.bank_acc || "—")} · ${esc(String(r.entry_time || "").slice(5, 16))}</span>${
          r.waiting_days ? ` <span class="bank-in-wait"><span>已等天数</span> <b translate="no">${r.waiting_days}</b></span>` : ""}</span>
      </a>`;
    }).join("") || `<p class="bank-in-empty">${unclaimed.length ? "没有找到" : "没有未认领的进账"}</p>`;
  }

  $("bank-in-bank").addEventListener("change", () => { bankTouched = true; });
  $("bank-in-submit").addEventListener("click", submit);
  $("bank-in-add").addEventListener("click", () => {
    addRow()?.querySelector(".bank-in-ref").focus();
    syncTotals();
  });
  $("bank-in-search").addEventListener("input", renderList);
  for (const id of ["bank-in-date", "bank-in-time"]) $(id).addEventListener("input", () => { timeTouched = true; });
  rowsBox.addEventListener("keydown", onEnter);
  rowsBox.addEventListener("paste", onPaste);
  rowsBox.addEventListener("input", (e) => {
    const row = e.target.closest(".bank-in-row");
    if (row) noteRefLength(row);
    syncTotals();
  });
  rowsBox.addEventListener("click", (e) => {
    const wallet = e.target.closest(".bank-in-wallet");
    if (wallet) {
      const row = wallet.closest(".bank-in-row");
      row.dataset.walletTouched = "1";
      setWallet(row, !isWallet(row));
      noteRefLength(row);
      return;
    }
    const del = e.target.closest(".bank-in-del");
    if (!del) return;
    del.closest(".bank-in-row").remove();
    if (!entryRows().length) addRow();
    syncTotals();
  });
  // 换公司：填了一半的是上一家的钱，绝不能登记到这一家。
  window.addEventListener("company-changed", () => {
    companyEpoch += 1;
    lastBankId = "";
    bankTouched = false;
    timeTouched = false;
    unclaimed = [];
    listRequest += 1;
    listSig = askedSig = null;
    listDay = "";
    $("bank-in-bank").innerHTML = "";
    delete $("bank-in-bank").dataset.optionsHtml;
    $("bank-in-err").textContent = "";
    $("bank-in-search").value = "";
    $("bank-in-list-sum").textContent = "";
    $("bank-in-list").innerHTML = "";
    $("bank-in-auto").hidden = true;
    resetRows();
    showNow();
  });

  resetRows();
  setInterval(showNow, 20 * 1000);
  window.BankIns = {
    attach: (h) => {
      host = { ...host, ...h };
      showNow();
      banksLoaded();
    },
    banksLoaded,
    syncList,
  };
})();
