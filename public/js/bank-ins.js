// 进账登记池（交易页右栏，常驻；CONTEXT.md「进账登记」，2026-12-27 取代弹窗与今日报表）。
//
// 银行每进一笔钱就登记一笔：户口选一次，连续贴 REF、打金额，Enter 跳下一格，最后一格 Enter 加一行。
// 登记 = 记一条 unclaim；顾客的单来了服务端按 REF 配对。下半是未认领名单，
// 点一笔就地展开修改（2026-12-27 用户要求：打错了不用跑去交易记录），刚登记的那一批置顶并标出来。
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
  const LIST_TIMEOUT_MS = 8000; // 浏览器自己不会超时：网络卡住一次，名单就再也不更新

  let host = { banks: () => [], nowTime: () => "", onSaved: () => {} }; // bank-ledger.js 接上（attach）
  let unclaimed = [];
  let submitting = false;
  let timeTouched = false;
  let lastBankId = "";
  let bankTouched = false;
  let listRequest = 0;
  let listSig = null; // 手上这份名单的指纹
  let askedSig = null; // 正在为哪个指纹拉；拉完就清
  let listDay = "";
  let companyEpoch = 0;
  let editing = null; // 正在改的那一笔：{ row, el, gone, saving }
  let justIds = new Set(); // 刚登记的那一批：名单里置顶、标出来
  let scrollToNew = false; // 名单回来后滚回顶上让员工看到（只滚一次）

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
      const ids = [];
      for (const r of result.results || []) {
        const row = rows[r.index];
        if (r.status === "registered") {
          registered += 1;
          ids.push(r.ledger_id);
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
        justIds = new Set(ids);
        scrollToNew = true;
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
    return api("/api/banks/bank-ins/unclaimed", { bg: true, signal: AbortSignal.timeout(LIST_TIMEOUT_MS) }).then((d) => {
      if (request !== listRequest) return;
      // 一定要清：登记一笔又被认领，指纹会变回登记之前的值，留着旧的就当成「拉过了」，那一笔一直挂在自己这台上。
      askedSig = null;
      unclaimed = d.rows || [];
      listSig = d.sig || "";
      listDay = todaySydney();
      $("bank-in-list-sum").textContent = `${d.count} · ${dashCurrencySymbol()}${fmt(d.total)}`;
      // 改到一半被审批 / 自动配对 / 别人删掉了：说清楚，不让再存。名单只回最早 500 笔，没列全时不下结论。
      if (editing && d.count <= unclaimed.length && !unclaimed.some((r) => r.id === editing.row.id)) markGone();
      renderList();
      // 放在这里：后台刷新可能抢先重拉，哪一次先回来都要滚。正在改别的一笔时不动。
      if (scrollToNew && !editing) $("bank-in-list").scrollTop = 0;
      scrollToNew = false;
    }).catch((e) => {
      if (request !== listRequest) return;
      askedSig = null; // 接单区下次刷新再试
      if (!unclaimed.length) $("bank-in-list").innerHTML = `<p class="bank-in-empty">${esc((e.name !== "TimeoutError" && e.message) || "加载失败")}</p>`;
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
  function itemHtml(r) {
    return `<div class="bank-in-item${justIds.has(r.id) ? " is-new" : ""}" data-id="${r.id}" title="点一下修改">
        <span class="bank-in-item-ref mono" translate="no">${esc(r.slip_ref || "—")}</span>
        <strong class="bank-in-item-amount" translate="no">${fmt(r.amount_in)}</strong>
        <span class="bank-in-item-meta">${r.bank_in_kind === "wallet" ? '<span class="bank-in-tag">钱包</span> ' : ""}<span translate="no">${esc(r.bank_acc || "—")} · ${esc(String(r.entry_time || "").slice(5, 16))}</span>${
          r.waiting_days ? ` <span class="bank-in-wait"><span>已等天数</span> <b translate="no">${r.waiting_days}</b></span>` : ""}</span>
        <button type="button" class="bank-in-item-edit">编辑</button>
      </div>`;
  }
  function renderList() {
    const q = normalize($("bank-in-search").value);
    const amount = q.replace(/,/g, "");
    let rows = q
      ? unclaimed.filter((r) => String(r.slip_ref || "").includes(q) || Number(r.amount_in).toFixed(2).startsWith(amount) || normalize(r.bank_acc).includes(q))
      : unclaimed;
    // 名单旧的在前；刚登记的那一批提到最上面，打错了马上看得到、点得到。
    rows = [...rows.filter((r) => justIds.has(r.id)), ...rows.filter((r) => !justIds.has(r.id))];
    const box = $("bank-in-list");
    const html = (list) => list.map(itemHtml).join("");
    if (!editing) {
      box.innerHTML = html(rows) || `<p class="bank-in-empty">${unclaimed.length ? "没有找到" : "没有未认领的进账"}</p>`;
    } else {
      // 正在改的那一笔绝不重画（别人每登记一笔名单都会重拉）：只换它前后的行，打到一半的字和光标都留着。
      const at = rows.findIndex((r) => r.id === editing.row.id);
      for (const el of [...box.children]) if (el !== editing.el) el.remove();
      editing.el.insertAdjacentHTML("beforebegin", html(rows.slice(0, Math.max(at, 0))));
      editing.el.insertAdjacentHTML("afterend", html(rows.slice(at + 1)));
    }
  }

  // ---- 就地修改 ----------------------------------------------------------------
  const editField = (name) => editing.el.querySelector(`.bank-in-edit-${name}`);
  const amountText = (r) => Number(r.amount_in || 0).toFixed(2);
  const bankValue = (r) => (Number(r.bank_account_id) ? String(r.bank_account_id) : "");
  function openEdit(id) {
    const row = unclaimed.find((r) => r.id === id);
    if (!row) return;
    if (editing) {
      if (editing.saving) return;
      if (!editing.gone && Object.keys(editChanges()).length) {
        editError("先保存或取消这一笔");
        editing.el.scrollIntoView({ block: "nearest" });
        return;
      }
      closeEdit();
    }
    const [day, time] = String(row.entry_time || "").split(" ");
    const href = `/bank-transactions.html?date=${encodeURIComponent(day || "")}${row.slip_ref ? `&q=${encodeURIComponent(row.slip_ref)}` : ""}`;
    const el = document.createElement("div");
    el.className = "bank-in-edit";
    el.setAttribute("role", "group");
    el.setAttribute("aria-label", "修改这笔登记");
    el.innerHTML = `<div class="bank-in-row">
        <input class="bank-in-ref mono" type="text" autocomplete="off" spellcheck="false" maxlength="60" aria-label="REF" placeholder="REF" value="${esc(row.slip_ref || "")}">
        <input class="bank-in-amount" type="text" inputmode="decimal" autocomplete="off" aria-label="金额" placeholder="0.00" value="${amountText(row)}">
        <button type="button" class="bank-in-wallet" aria-pressed="false" title="钱包进账（Wantok Wallet）：REF 不限格式">钱包</button>
        <p class="bank-in-note" role="status" aria-live="polite"></p>
      </div>
      <div class="bank-in-edit-where">
        <select class="bank-in-edit-bank" aria-label="进账户口">${bankOptionsHtml(bankValue(row))}</select>
        <input class="bank-in-edit-date" type="date" aria-label="到账日期" max="${todaySydney()}" value="${esc(day || "")}">
        <input class="bank-in-edit-time" type="time" step="60" aria-label="时间" value="${esc(String(time || "").slice(0, 5))}">
      </div>
      <p class="form-error bank-in-edit-err" role="alert" aria-live="polite"></p>
      <div class="bank-in-edit-foot"><a class="bank-in-edit-more" href="${esc(href)}">去交易记录删除</a><button type="button" class="btn btn-outline btn-sm bank-in-edit-cancel">取消</button><button type="button" class="btn btn-success btn-sm bank-in-edit-save">保存</button></div>`;
    editing = { row, el, gone: false, saving: false };
    const bankSel = editField("bank");
    if (bankSel.value !== bankValue(row)) {
      // 记在已归档的户口上：下拉里没有它，补一项，免得看起来像没选。
      bankSel.add(new Option(row.bank_acc || "—", bankValue(row), true, true), 1);
      bankSel.options[1].setAttribute("translate", "no");
    }
    const line = el.querySelector(".bank-in-row");
    const wallet = row.bank_in_kind === "wallet";
    setWallet(line, wallet);
    if (wallet || /^\d{3}EWTA/.test(row.slip_ref || "")) line.dataset.walletTouched = "1"; // 登记时定过的，别自动改回去
    noteRefLength(line);
    const item = $("bank-in-list").querySelector(`.bank-in-item[data-id="${id}"]`);
    if (item) item.replaceWith(el);
    else $("bank-in-list").prepend(el);
    el.scrollIntoView({ block: "nearest" });
    el.querySelector(".bank-in-ref").focus();
  }
  // 只送真的改过的栏：没动的不带，别人刚改的不会被这里的旧值盖回去。
  function editChanges() {
    const { row, el } = editing;
    const v = rowValues(el.querySelector(".bank-in-row"));
    const out = {};
    if (normalize(v.slip_ref) !== String(row.slip_ref || "")) out.slip_ref = v.slip_ref;
    if (v.amount.replace(/,/g, "") !== amountText(row) && Number(v.amount.replace(/,/g, "") || NaN) !== Number(row.amount_in)) out.amount = v.amount;
    if (v.wallet !== (row.bank_in_kind === "wallet")) out.wallet = v.wallet;
    if (editField("bank").value !== bankValue(row)) out.bank_account_id = Number(editField("bank").value);
    const at = `${editField("date").value} ${editField("time").value}`;
    if (at !== String(row.entry_time || "").slice(0, 16)) out.entry_time = at;
    return out;
  }
  function editError(message) {
    editField("err").textContent = message || "";
  }
  function markGone() {
    editing.gone = true;
    editError("这笔已被认领或删除，不能在这里改了");
    editField("save").disabled = true;
  }
  function closeEdit() {
    if (!editing) return;
    editing.el.remove();
    editing = null;
    renderList();
  }
  function saveEdit() {
    if (!editing || editing.saving || editing.gone) return;
    const current = editing;
    const body = editChanges();
    if (!Object.keys(body).length) {
      closeEdit();
      return;
    }
    const epoch = companyEpoch;
    current.saving = true;
    editError("");
    editField("save").disabled = true;
    api(`/api/banks/bank-ins/${current.row.id}`, { method: "PUT", body: JSON.stringify(body) }).then((result) => {
      if (epoch !== companyEpoch) return;
      showToast(result.pending_tx ? "已修改，接单区里有单正在等这笔钱" : "已修改", { tone: "success" });
      Object.assign(current.row, result.row); // 名单回来之前先显示新的
      const listed = unclaimed.find((r) => r.id === current.row.id);
      if (listed) Object.assign(listed, result.row);
      closeEdit();
      loadList();
      host.onSaved();
    }).catch((e) => {
      if (epoch !== companyEpoch || editing !== current) return;
      current.saving = false;
      editField("save").disabled = current.gone;
      editError(e.message || "保存失败");
      loadList(); // 被认领 / 删除了的话，名单回来就知道
    });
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
  const listBox = $("bank-in-list");
  listBox.addEventListener("click", (e) => {
    const item = e.target.closest(".bank-in-item");
    if (item) {
      openEdit(Number(item.dataset.id));
      return;
    }
    if (!editing || !editing.el.contains(e.target)) return;
    if (e.target.closest(".bank-in-edit-save")) saveEdit();
    else if (e.target.closest(".bank-in-edit-cancel")) {
      if (!editing.saving) closeEdit();
    } else if (e.target.closest(".bank-in-wallet")) {
      const line = editing.el.querySelector(".bank-in-row");
      line.dataset.walletTouched = "1";
      setWallet(line, !isWallet(line));
      noteRefLength(line);
    }
  });
  listBox.addEventListener("input", (e) => {
    if (editing && e.target.closest(".bank-in-ref")) noteRefLength(editing.el.querySelector(".bank-in-row"));
  });
  // Enter 保存、Esc 取消。
  listBox.addEventListener("keydown", (e) => {
    if (!editing || e.isComposing || !editing.el.contains(e.target)) return;
    if (e.key === "Escape") {
      e.preventDefault();
      if (!editing.saving) closeEdit();
    } else if (e.key === "Enter" && e.target.matches("input")) {
      e.preventDefault();
      saveEdit();
    }
  });
  // 换公司：填了一半的是上一家的钱，绝不能登记到这一家。
  window.addEventListener("company-changed", () => {
    companyEpoch += 1;
    lastBankId = "";
    bankTouched = false;
    timeTouched = false;
    unclaimed = [];
    editing = null;
    justIds = new Set();
    scrollToNew = false;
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
