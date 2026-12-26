(function () {
  "use strict";

  // 一份脚本、两种视图（2026-11-10 拆页，按 .bkv2 的 data-view 分流）：
  //   workspace = 交易页（/bank-ledger.html）：运营中渠道列表（逐行勾实时收款，点行去交易记录）+
  //               右侧进账登记池（bank-ins.js）+ 未对平报警 + 接单区（平台单审批 / 驳回）+ 调钱。没有流水表。
  //   records   = 交易记录页（/bank-transactions.html）：流水表（渠道 / STATUS / 搜索筛选、编辑、
  //               最近删除、OPERATOR 列）。不跑接单区，待审批角标与报警声由 app.js 负责。
  // 页面里缺的节点各函数都 ?. 容错，真正分流的只有 VIEW 判断的那几处。
  // 渠道编辑 / 封禁 / 归档在 bank-channels.js，两页共用的格式化与口径在 bank-common.js。
  //
  // 渠道生命周期判定的唯一入口（镜像见 app.js 的 window.BankLifecycle，真源在
  // server/lib/bankLifecycle.js）。不要在本文件里再写 lifecycle_status 的字面量比较——
  // 改造前那些 `!== "banned"` 的反向白名单会把「已归档」当成可用账户。
  const LC = window.BankLifecycle;
  const BC = window.BankCommon;
  const {
    tr, esc, plainDisplayText, ledgerNameText, fmt, fmtMetric, parseNum,
    parseStatus, statusLabel, statusClass, statusStyleAttr,
    bankBranchOf, tabLabel, bankPickerLabel,
  } = BC;

  let bankRows = [];
  let ledgerRows = [];
  let cStatusOptions = [];
  let companyOptions = [];
  const ALL_BANKS = "all";
  let activeBankId = ALL_BANKS;
  const RECORDS_URL = "/bank-transactions.html";
  const VIEW = document.querySelector(".bkv2")?.dataset.view === "records" ? "records" : "workspace";
  const IS_RECORDS = VIEW === "records";
  // 手机上流水卡片默认只显示摘要，点开的那几张记在这里（同上，整块重渲染不能丢）。
  const openLedgerCards = new Set();
  const MOBILE_MQ = window.matchMedia ? window.matchMedia("(max-width: 700px)") : { matches: false };
  let sheetDate = "";
  let dailyReport = null;
  let saveLock = false;
  let transferSubmitting = false;
  let gridPickerInput = null;
  let gridPickerIndex = 0;
  let enterSaveCount = 0;
  let enterSaveRow = null;
  let enterSaveTimer = null;
  let lastPendingTotal = null;
  let editingRowId = null;
  let adding = false;
  let gridPointerFocus = false;
  let trfDirection = "";
  const RECONCILE_ALARM_SOUND = "/sounds/dragon-studio-alert-444816.mp3";
  let reconcileAlarm = null;
  let reconcileRendering = false;

  let bankLoadRequest = 0;
  let ledgerLoadRequest = 0;
  let reportLoadRequest = 0;
  let sharedRefreshInFlight = false;
  // 后台 5 秒轮询：数据没变就不重绘（规则见 render-gate.js）。
  const renderGate = window.createRenderGate();
  // loadBanks / loadSheet / loadDailyReport 常被 .then(fn) 串起来，会收到上一步的返回值，
  // 所以只认严格的 { background: true }。
  const isBackground = (opts) => Boolean(opts) && opts.background === true;
  function gateRender(key, opts, data) {
    if (isBackground(opts)) return renderGate.changed(key, data);
    renderGate.remember(key, data);
    return true;
  }

  // ref = 单据 REF（server/lib/slipRef.js）。放在最后：手机卡片的 CSS 按 nth-child 定位前 13 格，
  // 加在中间会把它们全部错开。
  const GRID_FIELDS = [
    "time", "tx_id", "status", "in", "out", "help_trf",
    "bank_acc", "username", "name", "c_status", "other", "remark", "ref",
  ];
  const PROBLEM_OPTIONS = ["进错钱", "金额不对", "重复入账", "客户认领", "需要检查", "其他问题"];

  const OUT_STATUSES = new Set(["withdraw", "wrong", "cash out", "give back", "expenses", "exchange", "bank trf", "test out", "bank fee"]);
  // Manual IN/OUT must expose the complete directional status sets. Keep the
  // order aligned with the status settings so the dropdown is predictable.
  // 调钱入账没有 bank transfer：它只作为两户互转的另一半由系统写（CONTEXT.md「两户互转」）。
  const IN_HELP_STATUSES = ["deposit", "cash in", "new", "unclaim", "redeposit", "amopay", "test in"];
  // redeposit 两个方向都有，且不绑银行（CONTEXT.md「REDEP」）。
  const OUT_HELP_STATUSES = ["withdraw", "wrong", "cash out", "give back", "expenses", "exchange", "bank trf", "redeposit", "test out"];
  const PICKER_CLOSE = "__close__";
  const PICKER_CLOSE_LABEL = "— 关闭 —";
  const PICKER_BLANK = "__blank__";
  const PICKER_BLANK_LABEL = "— 空白 —";
  const PICKER_ADD = "__add__";

  function fmtSigned(n) {
    const v = Number(n || 0);
    if (!v) return "0.00";
    return fmt(v);
  }
  function fmtOut(n) {
    const v = Number(n || 0);
    if (!v) return "";
    return `-${fmt(Math.abs(v))}`; // 和 IN 列一样带千分位，parseOut 会去掉逗号
  }
  function parseOut(v) {
    if (v === "" || v == null) return 0;
    const n = parseFloat(String(v).replace(/,/g, ""));
    return Number.isFinite(n) ? Math.abs(n) : 0;
  }
  function inferRowStatus(r) {
    const st = String(r?.status || "").trim();
    if (st) return st;
    if (Number(r?.amount_in || 0) > 0) return "deposit";
    if (Number(r?.amount_out || 0) > 0) return "withdraw";
    if (Number(r?.trf_amount || 0) > 0) return "bank transfer";
    if (Number(r?.help_amount || 0) > 0) return "bank trf";
    return "";
  }
  function helpTrfAmount(r) {
    return Number(r.help_amount || 0) + Number(r.trf_amount || 0);
  }
  function splitHelpTrf(status, amount) {
    if (!amount) return { help_amount: 0, trf_amount: 0 };
    return OUT_STATUSES.has(status)
      ? { help_amount: amount, trf_amount: 0 }
      : { help_amount: 0, trf_amount: amount };
  }
  function isRedepositStatus(status) {
    return parseStatus(status) === "redeposit";
  }
  // 能出现在录入下拉、编号里的账户。封禁与归档都不在内（规则在 bank-common.js）。
  function usableBanks() {
    return BC.usableBanks(bankRows);
  }
  // 匹配规则在 ledger-bank-pick.js（有测试）：序号后面还有字就必须整段对得上。
  function bankByPickerLabel(text) {
    const list = usableBanks();
    const id = window.matchBankByLabel(text, list.map((b, i) => ({
      id: b.id,
      label: bankPickerLabel(b, i),
      aliases: [tabLabel(b), bankBranchOf(b), b.account_name],
    })));
    return id == null ? null : list.find((b) => b.id === id) || null;
  }
  /** 实例时区（dashTimezone，见 app.js）的墙上时间 HH:MM，24 小时制（h23）。 */
  function nowTime() {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: dashTimezone(),
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date());
    let hh = Number(parts.find((p) => p.type === "hour")?.value);
    let mm = Number(parts.find((p) => p.type === "minute")?.value);
    if (!Number.isFinite(hh)) hh = 0;
    if (!Number.isFinite(mm)) mm = 0;
    if (hh === 24) hh = 0; // some engines emit 24:xx at midnight
    return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
  }
  /** Normalize user/time-input to 24h HH:MM (or HH:MM:SS). */
  function normalizeTime24(timeStr) {
    const raw = String(timeStr || "").trim();
    if (!raw) return nowTime();
    const m = raw.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?/);
    if (!m) return nowTime();
    let hh = Number(m[1]);
    let mm = Number(m[2]);
    let ss = m[3] != null ? Number(m[3]) : null;
    if (!Number.isFinite(hh) || !Number.isFinite(mm)) return nowTime();
    if (hh === 24) hh = 0;
    hh = Math.min(23, Math.max(0, hh));
    mm = Math.min(59, Math.max(0, mm));
    if (ss != null && Number.isFinite(ss)) {
      ss = Math.min(59, Math.max(0, ss));
      return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}`;
    }
    return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
  }
  function defaultBankForNewRow() {
    const list = usableBanks();
    if (activeBankId !== ALL_BANKS && activeBankId) {
      return list.find((b) => b.id === activeBankId) || list[0] || null;
    }
    return list[0] || null;
  }
  function defaultBankLabel() {
    const b = defaultBankForNewRow();
    if (!b) return "";
    const list = usableBanks();
    const idx = list.findIndex((x) => x.id === b.id);
    return bankPickerLabel(b, idx >= 0 ? idx : 0);
  }
  function bankAccDisplay(r) {
    if (!r) return "";
    const list = usableBanks();
    const b = bankRows.find((x) => x.id === r.bank_account_id);
    if (b) {
      const idx = list.findIndex((x) => x.id === b.id);
      return bankPickerLabel(b, idx >= 0 ? idx : 0);
    }
    if (r.bank_acc) {
      const matched = bankByPickerLabel(r.bank_acc);
      if (matched) {
        const idx = list.findIndex((x) => x.id === matched.id);
        return bankPickerLabel(matched, idx >= 0 ? idx : 0);
      }
      return r.bank_acc;
    }
    return bankBranchOf(r) || "";
  }
  function bankPickerOptions() {
    return usableBanks().map((b, i) => bankPickerLabel(b, i));
  }
  function matchBankId(text) {
    return bankByPickerLabel(text)?.id ?? null;
  }
  function setBankAccInput(inp, bank) {
    if (!inp || !bank) return;
    const list = usableBanks();
    const idx = list.findIndex((b) => b.id === bank.id);
    inp.value = bankPickerLabel(bank, idx >= 0 ? idx : 0);
    inp.dataset.bankId = String(bank.id);
  }
  // 只负责从 DOM 取值，判定规则在 ledger-bank-pick.js（有测试）。返回 { mode, id }。
  function rowBankId(tr, bankAccText, isExisting) {
    const inp = tr.querySelector('input[data-f="bank_acc"]');
    const datasetBankId = inp?.dataset.bankId ? Number(inp.dataset.bankId) : 0;
    let datasetLabel = "";
    if (datasetBankId) {
      const list = usableBanks();
      const idx = list.findIndex((b) => b.id === datasetBankId);
      if (idx >= 0) datasetLabel = bankPickerLabel(list[idx], idx);
    }
    return window.resolveRowBank({
      isExisting: Boolean(isExisting),
      cleared: inp?.dataset.bankCleared === "1",
      text: bankAccText,
      origText: inp?.dataset.origText ?? "",
      matchedId: matchBankId(bankAccText),
      datasetBankId,
      datasetLabel,
      activeBankId: activeBankId !== ALL_BANKS ? activeBankId : null,
      firstUsableId: usableBanks()[0]?.id ?? null,
    });
  }
  function cStatusNames() {
    return BC.cStatusNames(cStatusOptions);
  }
  function entryDateTime(timeStr) {
    const t = normalizeTime24(timeStr);
    const part = t.length === 5 ? `${t}:00` : t;
    return `${sheetDate} ${part}`;
  }
  function timeFromSql(value, fallback) {
    const text = String(value || "").replace("T", " ");
    const m = text.match(/\s(\d{1,2}:\d{2})(?::\d{2})?/);
    return m ? normalizeTime24(m[1]) : fallback;
  }

  function dateFromSql(value, fallback) {
    const text = String(value || "").trim();
    const m = text.match(/^(\d{4}-\d{2}-\d{2})/);
    return m ? m[1] : fallback;
  }

  function compactDateLabel(value) {
    const m = String(value || "").match(/^\d{4}-(\d{2})-(\d{2})$/);
    if (!m) return "—";
    const months = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
    return `${m[2]} ${months[Number(m[1]) - 1] || ""}`.trim();
  }

  function shiftDateKey(dateKey, delta) {
    const m = String(dateKey || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return "";
    return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + delta)).toISOString().slice(0, 10);
  }
  // 入账日期最早只能是平台单日期前一天，与服务端 pendingLedgerEntryTime 同一条线（那边才是闸，
  // 这里只是早点告诉员工）。2026-11-13 rolex66 17271440755 就是 11-13 的单被误选成 10-13。
  // 补付批次（data-paid > 0）默认今天，但下限照样按原平台单日期，与服务端一致。
  function pendingDateBounds(tr) {
    const platform = dateFromSql(tr.dataset.txTime, "");
    return { platform, min: platform ? shiftDateKey(platform, -1) : "", max: todaySydney() };
  }
  function pendingDateProblem(tr, date) {
    const { platform, min } = pendingDateBounds(tr);
    if (min && date && date < min) {
      // 与服务端同一句话；中英文由 i18n.js 的 I18N_PHRASES 规则互译。
      return `入账日期早于平台单日期（${date.slice(5)}，平台 ${platform.slice(5)}），请检查`;
    }
    return "";
  }

  function pendingEntryDateTime(dateValue, timeStr) {
    const date = dateFromSql(dateValue, sheetDate || todaySydney());
    const t = normalizeTime24(timeStr);
    const part = t.length === 5 ? `${t}:00` : t;
    return `${date} ${part}`;
  }

  function rowValues(r, isNew) {
    return {
      time: r ? String(r.entry_time || "").slice(11, 16) : nowTime(),
      date: r ? String(r.entry_time || "").slice(0, 10) : "",
      tx_id: r?.tx_id || "",
      status: r ? statusLabel(inferRowStatus(r)) : "",
      in: r && Number(r.amount_in) ? fmt(r.amount_in) : "",
      out: r ? fmtOut(r.amount_out) : "",
      help_trf: r && helpTrfAmount(r) ? fmt(helpTrfAmount(r)) : "",
      bank_acc: isNew ? defaultBankLabel() : bankAccDisplay(r),
      username: r?.username || "",
      name: ledgerNameText(r?.name || ""),
      c_status: r?.c_status || "",
      other: r?.other_info || "",
      remark: r?.remark || "",
      ref: r?.slip_ref || "",
    };
  }
  function readRow(tr) {
    const g = (f) => tr.querySelector(`input[data-f="${f}"]`)?.value.trim() ?? "";
    const status = parseStatus(g("status"));
    const helpTrf = parseNum(g("help_trf"));
    const { help_amount, trf_amount } = splitHelpTrf(status, helpTrf);
    return {
      entry_time: entryDateTime(g("time")),
      tx_id: g("tx_id"),
      status,
      amount_in: parseNum(g("in")),
      amount_out: parseOut(g("out")),
      help_amount,
      trf_amount,
      bank_acc: g("bank_acc"),
      username: g("username"),
      name: g("name"),
      c_status: g("c_status"),
      other_info: g("other"),
      remark: g("remark"),
      slip_ref: g("ref"),
    };
  }
  function rowHasData(body, isExisting) {
    // An existing row may intentionally be cleared to remove its cash movement.
    // Keep the guard for new rows so an accidental blank row is not inserted.
    if (isExisting) return true;
    return !!(body.amount_in || body.amount_out || body.help_amount || body.trf_amount
      || body.tx_id || body.username || body.name || body.other_info || body.remark);
  }
  function gridCellHtml(f, val, bankId) {
    const num = f === "in" || f === "out" || f === "help_trf";
    const pick = f === "status" || f === "c_status" || f === "bank_acc" || f === "other";
    const stCls = f === "status" && val ? statusClass(parseStatus(val)) : "";
    const cls = ["sheet-cell", `field-${f.replace(/_/g, "-")}`, num ? "sheet-num" : "", f === "time" ? "sheet-time" : "", f === "tx_id" || f === "ref" ? "mono" : "", pick ? "sheet-pick" : "", stCls].filter(Boolean).join(" ");
    let attrs = ` data-f="${f}" class="${cls}" value="${esc(String(val ?? ""))}" autocomplete="off" spellcheck="false"`;
    if (f === "status") attrs += ` style="${statusStyleAttr(val)}"`;
    if (f === "bank_acc" && bankId) attrs += ` data-bank-id="${bankId}"`;
    // 编辑时 BANK ACC 没动就原样保留（见 ledger-bank-pick.js），靠这个初值判断「动没动」。
    if (f === "bank_acc") attrs += ` data-orig-text="${esc(String(val ?? ""))}"`;
    // 手机上由 cstatus-sheet.js 摘掉键盘，点开走底部抽屉（见 openFieldPicker）。
    if (f === "c_status") attrs += " data-cstatus-pick";
    if (num) attrs += ' inputmode="decimal"';
    if (f === "time") attrs += ' type="time" step="60"';
    // The <input value> is never translated (value is not in I18N_ATTRS, and
    // readRow/parseStatus read it back to write bank_ledger), but mark the cell
    // so that stays true by construction rather than by accident.
    return `<td class="${pick ? "cell-pick" : ""}" translate="no"><input${attrs}></td>`;
  }

  function resetEnterSave() {
    enterSaveCount = 0;
    enterSaveRow = null;
    if (enterSaveTimer) {
      clearTimeout(enterSaveTimer);
      enterSaveTimer = null;
    }
  }
  function tryDoubleEnterSave(tr, colIdx) {
    if (enterSaveRow === tr) enterSaveCount += 1;
    else {
      enterSaveRow = tr;
      enterSaveCount = 1;
    }
    if (enterSaveTimer) clearTimeout(enterSaveTimer);
    enterSaveTimer = setTimeout(resetEnterSave, 900);
    if (enterSaveCount >= 2) {
      resetEnterSave();
      hideGridPicker();
      commitRow(tr).then(() => focusNewRow(0));
      return true;
    }
    return false;
  }
  function getPickerItems() {
    const p = document.getElementById("grid-picker");
    return p ? [...p.querySelectorAll(".ac-item")] : [];
  }
  function highlightPickerItem(idx) {
    const items = getPickerItems();
    if (!items.length) return;
    gridPickerIndex = Math.max(0, Math.min(idx, items.length - 1));
    items.forEach((li, i) => li.classList.toggle("active", i === gridPickerIndex));
    items[gridPickerIndex].scrollIntoView({ block: "nearest" });
  }
  function movePickerSelection(delta) {
    highlightPickerItem(gridPickerIndex + delta);
  }
  function confirmGridPicker() {
    const items = getPickerItems();
    const inp = gridPickerInput;
    if (!items.length || !inp) {
      hideGridPicker();
      return;
    }
    const val = items[gridPickerIndex].dataset.v;
    const f = inp.getAttribute("data-f");
    if (val === PICKER_CLOSE) {
      hideGridPicker();
      inp.focus();
      return;
    }
    if (val === PICKER_BLANK) {
      inp.value = "";
      if (f === "bank_acc") {
        delete inp.dataset.bankId;
        inp.dataset.bankCleared = "1";
      }
      hideGridPicker();
      inp.focus();
      return;
    }
    if (val === PICKER_ADD) {
      const name = String(inp.value || "").trim();
      hideGridPicker();
      if (name && inp.getAttribute("data-f") === "c_status") {
        api("/api/banks/c-status-options", { method: "POST", body: JSON.stringify({ name }) })
          .then(() => loadCStatus().then(() => { inp.value = name; }))
          .catch(() => { inp.value = name; });
      } else if (name) {
        inp.value = name;
      }
      if (f === "bank_acc" && name) delete inp.dataset.bankCleared;
      inp.focus();
      return;
    }
    inp.value = val;
    if (f === "bank_acc") {
      delete inp.dataset.bankCleared;
      const bank = bankByPickerLabel(val);
      if (bank) inp.dataset.bankId = String(bank.id);
      else delete inp.dataset.bankId;
    }
    if (f === "status") {
      inp.className = inp.className.replace(/status-[\w-]+/g, "").trim();
      inp.classList.add(statusClass(parseStatus(val)));
      inp.setAttribute("style", statusStyleAttr(val));
    }
    hideGridPicker();
    inp.focus();
    inp.select();
  }
  function hideGridPicker() {
    const p = document.getElementById("grid-picker");
    if (p) p.style.display = "none";
    gridPickerInput = null;
    gridPickerIndex = 0;
  }
  function isGridPickerOpen() {
    const p = document.getElementById("grid-picker");
    return !!(p && p.style.display === "block");
  }
  function buildPickerRows(options, allowAdd, field) {
    const first = field === "bank_acc" || field === "c_status" || field === "other"
      ? { v: PICKER_BLANK, label: PICKER_BLANK_LABEL }
      : { v: PICKER_CLOSE, label: PICKER_CLOSE_LABEL };
    const rows = [first, ...options.map((o) => ({ v: o, label: o }))];
    if (allowAdd) rows.push({ v: PICKER_ADD, label: "+ 添加当前输入" });
    return rows;
  }
  // 浮层是 fixed + 视口坐标，输入框一动它就得跟着重算。手机上点输入框会弹键盘、页面跟着滚，
  // 不重算的话浮层会停在原处压住别的字段。
  function placeGridPicker(picker, inp) {
    const rect = inp.getBoundingClientRect();
    const w = Math.max(rect.width, 180);
    picker.style.left = `${Math.max(4, rect.left)}px`;
    picker.style.width = `${Math.min(w, 320)}px`;
    picker.style.minWidth = "0";
    picker.style.maxWidth = "320px";
    const maxH = 240;
    const spaceBelow = window.innerHeight - rect.bottom;
    const spaceAbove = rect.top;
    if (spaceBelow < 160 && spaceAbove > spaceBelow) {
      picker.style.top = `${Math.max(4, rect.top - Math.min(maxH, spaceAbove) - 2)}px`;
    } else {
      picker.style.top = `${rect.bottom + 2}px`;
    }
  }
  function followGridPicker() {
    if (!isGridPickerOpen() || !gridPickerInput) return;
    const rect = gridPickerInput.getBoundingClientRect();
    // 输入框整个滚出视口（或已被重渲染掉）就收起，别让浮层悬在不相干的内容上。
    if (!gridPickerInput.isConnected || rect.bottom < 0 || rect.top > window.innerHeight) {
      hideGridPicker();
      return;
    }
    placeGridPicker(document.getElementById("grid-picker"), gridPickerInput);
  }
  function showGridPicker(inp, options, allowAdd) {
    let picker = document.getElementById("grid-picker");
    if (!picker) {
      picker = document.createElement("ul");
      picker.id = "grid-picker";
      picker.className = "ac-dropdown grid-picker";
      document.body.appendChild(picker);
    }
    const field = inp.getAttribute("data-f");
    const rows = buildPickerRows(options, allowAdd, field);
    placeGridPicker(picker, inp);
    picker.innerHTML = rows.map((o) =>
      `<li class="ac-item" data-v="${esc(o.v)}">${esc(o.label)}</li>`
    ).join("");
    gridPickerInput = inp;
    picker.style.display = "block";
    const cur = String(inp.value || "").trim().toUpperCase();
    let startIdx = cur
      ? rows.findIndex((o) => o.v !== PICKER_CLOSE && o.v !== PICKER_BLANK && o.v !== PICKER_ADD && String(o.label).trim().toUpperCase() === cur)
      : rows.findIndex((o) => o.v === PICKER_BLANK);
    highlightPickerItem(startIdx < 0 ? 0 : startIdx);
    picker.onmousedown = (e) => {
      const li = e.target.closest(".ac-item");
      if (!li) return;
      e.preventDefault();
      gridPickerIndex = getPickerItems().indexOf(li);
      confirmGridPicker();
    };
  }
  function isPickField(inp) {
    const f = inp?.getAttribute?.("data-f");
    return f === "status" || f === "c_status" || f === "bank_acc" || f === "other";
  }
  function insertCurrentTime(tr, inp) {
    const timeInp = tr?.querySelector('input[data-f="time"]');
    if (!timeInp) return;
    timeInp.value = nowTime();
    if (inp !== timeInp) {
      timeInp.focus();
      timeInp.select();
    }
  }
  function openFieldPicker(inp) {
    const f = inp.getAttribute("data-f");
    if (f === "status") showGridPicker(inp, BC.statusList().map((s) => s.label));
    else if (f === "c_status" && window.isCstatusSheetMobile?.()) {
      // 手机：底部抽屉代替贴框浮层（浮层会被键盘顶走）。新名字照桌面那样先登记成选项。
      hideGridPicker();
      window.openCstatusSheet(inp, cStatusNames(), { allowBlank: true, allowAdd: true }, (value, kind) => {
        if (kind !== "add" || !value) return;
        api("/api/banks/c-status-options", { method: "POST", body: JSON.stringify({ name: value }) })
          .then(() => loadCStatus())
          .catch(() => {});
      });
    }
    else if (f === "c_status") showGridPicker(inp, cStatusNames(), true);
    else if (f === "bank_acc") showGridPicker(inp, bankPickerOptions());
    else if (f === "other") showGridPicker(inp, PROBLEM_OPTIONS, true);
  }
  function roCellHtml(f, val, date) {
    const num = f === "in" || f === "out" || f === "help_trf";
    // TIME 格后面跟日期「16:57 13 NOV」（2026-11-14 用户要求）。日期只在只读行显示，编辑框仍只认 HH:MM。
    if (f === "time" && date) {
      const dateLabel = compactDateLabel(date);
      const full = `${val ?? ""} ${date}`;
      return `<td class="ro-cell field-time sheet-time" translate="no" title="${esc(full)}">${esc(String(val ?? ""))} <small class="sheet-time-date">${esc(dateLabel)}</small></td>`;
    }
    const parsedStatus = f === "status" ? parseStatus(val) : "";
    const stCls = f === "status" ? statusClass(parsedStatus) : "";
    const cls = ["ro-cell", `field-${f.replace(/_/g, "-")}`, num ? "sheet-num" : "", f === "time" ? "sheet-time" : "", f === "tx_id" || f === "ref" ? "mono" : "", stCls].filter(Boolean).join(" ");
    const text = f === "status" ? statusLabel(parsedStatus) : (f === "name" ? plainDisplayText(val) : String(val ?? ""));
    const style = f === "status" ? ` style="${statusStyleAttr(parsedStatus)}"` : "";
    // translate="no": every GRID_FIELD is data (remark, other_info, name,
    // username, c_status, bank_acc, tx_id, amounts) or a tenant-defined STATUS
    // label from bank_status_options. It also covers the title attribute, which
    // is in I18N_ATTRS and would otherwise run the cell text through the engine.
    return `<td class="${cls}" translate="no" title="${esc(text)}"${style}>${esc(text)}</td>`;
  }
  // OPERATOR 列（交易记录页）：录入 / 审批人，被别人改过时下面小字写最后修改人。名字来自审计表
  // （server/lib/ledgerOperators.js），审计上线前的老流水两项都空，显示「—」。只读、没有 data-f，
  // readRow / focusGridCell 都按 input[data-f] 取值，碰不到这一格。
  function operatorCellHtml(r) {
    if (!r) return '<td class="col-operator ro-cell"></td>';
    const creator = Number(r.created_by_system) ? "" : String(r.created_by || "").trim();
    const editor = String(r.updated_by || "").trim();
    const main = Number(r.created_by_system)
      ? "<span>系统</span>"
      : creator ? `<span translate="no">${esc(creator)}</span>` : '<span class="sheet-op-none">—</span>';
    const edited = editor && editor !== creator
      ? `<small class="sheet-op-edit"><span>改</span> · <span translate="no">${esc(editor)}</span></small>`
      : "";
    return `<td class="col-operator ro-cell">${main}${edited}</td>`;
  }
  // 余额校正行（CONTEXT.md「余额校正（ADJUSTMENT）」）：任何人都不能编辑，只有 admin 能删
  // （删除按钮靠 CSS .admin-only 显隐，服务端再拦）；也不进表尾 TOTAL。
  function isAdjustmentRow(r) {
    return String(r?.status || "").trim().toLowerCase() === "adjustment";
  }
  // 转账手续费行（CONTEXT.md「提现 / 转账手续费」）：系统跟着转账写，跟着转账删 / 恢复 / 挪户口，
  // 任何人都不能单独编辑或删除（服务端再拦）。和 ADJ 不同，它照常进表尾 TOTAL（钱真的出去了）。
  function isBankFeeRow(r) {
    return String(r?.status || "").trim().toLowerCase() === "bank fee";
  }
  function buildGridRow(r, no, isNew) {
    const id = r?.id;
    if (!isNew && (isAdjustmentRow(r) || isBankFeeRow(r))) {
      const v = rowValues(r, false);
      const adj = isAdjustmentRow(r);
      const expandedAttr = MOBILE_MQ.matches ? ` aria-expanded="${openLedgerCards.has(id) ? "true" : "false"}"` : "";
      const delBtn = adj
        ? `<button type="button" class="sheet-del admin-only" data-id="${id}" title="删除余额校正" aria-label="删除余额校正">${renderIcon("trash-2", { size: 15 })}<span class="icon-fallback">删</span></button>`
        : "";
      return `<tr class="sheet-grid-row sheet-row-ro ${adj ? "sheet-row-adjustment" : "sheet-row-bank-fee"}${openLedgerCards.has(id) ? " m-open" : ""}" data-id="${id}"${expandedAttr}${adj ? "" : ' title="手续费跟着它那笔转账走，不能单独修改或删除"'}>
        <td class="col-no">${no}</td>
        ${GRID_FIELDS.map((f) => roCellHtml(f, v[f], f === "time" ? v.date : "")).join("")}
        ${operatorCellHtml(r)}
        <td class="col-act"><a class="sheet-history admin-audit-link" href="/audit-history.html?ledger_id=${id}" title="查看操作历史" aria-label="查看流水操作历史">${renderIcon("history", { size: 15 })}<span class="icon-fallback">史</span></a>${delBtn}</td>
      </tr>`;
    }
    if (!isNew && editingRowId !== id) {
      const v = rowValues(r, false);
      // aria-expanded 只在手机卡片模式下有意义，且必须在这里渲染：每 5 秒整块重渲染会冲掉点击时设的值。
      const expandedAttr = MOBILE_MQ.matches ? ` aria-expanded="${openLedgerCards.has(id) ? "true" : "false"}"` : "";
      return `<tr class="sheet-grid-row sheet-row-ro${openLedgerCards.has(id) ? " m-open" : ""}" data-id="${id}"${expandedAttr}>
        <td class="col-no">${no}</td>
        ${GRID_FIELDS.map((f) => roCellHtml(f, v[f], f === "time" ? v.date : "")).join("")}
        ${operatorCellHtml(r)}
        <td class="col-act"><a class="sheet-history admin-audit-link" href="/audit-history.html?ledger_id=${id}" title="\u67e5\u770b\u64cd\u4f5c\u5386\u53f2" aria-label="\u67e5\u770b\u6d41\u6c34\u64cd\u4f5c\u5386\u53f2">${renderIcon("history", { size: 15 })}<span class="icon-fallback">\u53f2</span></a><button type="button" class="sheet-edit" data-id="${id}" title="\u7f16\u8f91\u6d41\u6c34" aria-label="\u7f16\u8f91\u6d41\u6c34">${renderIcon("pencil", { size: 15 })}<span class="icon-fallback">\u7f16</span></button><button type="button" class="sheet-del" data-id="${id}" title="\u5220\u9664\u6d41\u6c34" aria-label="\u5220\u9664\u6d41\u6c34">${renderIcon("trash-2", { size: 15 })}<span class="icon-fallback">\u5220</span></button></td>
      </tr>`;
    }
    const v = rowValues(r, isNew);
    const bankId = isNew ? defaultBankForNewRow()?.id : r?.bank_account_id;
    return `<tr class="sheet-grid-row${isNew ? " grid-row-new" : " grid-row-editing"}"${id ? ` data-id="${id}"` : ""}>
      <td class="col-no">${isNew ? "+" : no}</td>
      ${GRID_FIELDS.map((f) => gridCellHtml(f, v[f], f === "bank_acc" ? bankId : null)).join("")}
      ${operatorCellHtml(isNew ? null : r)}
      <td class="col-act"><button type="button" class="sheet-save" title="\u4fdd\u5b58\u6d41\u6c34" aria-label="\u4fdd\u5b58\u6d41\u6c34">${renderIcon("check", { size: 16 })}<span class="icon-fallback">\u5b58</span></button><button type="button" class="sheet-cancel" title="\u53d6\u6d88\u7f16\u8f91" aria-label="\u53d6\u6d88\u7f16\u8f91">${renderIcon("x", { size: 16 })}<span class="icon-fallback">\u6d88</span></button></td>
    </tr>`;
  }
  function startEditRow(id) {
    if (isAdjustmentRow(ledgerRows.find((r) => Number(r.id) === Number(id)))) return;
    adding = false;
    editingRowId = id;
    hideGridPicker();
    resetEnterSave();
    renderGrid();
    const tr = document.querySelector("#sheet-grid .grid-row-editing");
    if (tr) focusGridCell(tr, 0);
  }
  function cancelEditRow() {
    editingRowId = null;
    hideGridPicker();
    resetEnterSave();
    renderGrid();
  }
  function startAdding() {
    editingRowId = null;
    adding = true;
    hideGridPicker();
    resetEnterSave();
    renderGrid();
    focusNewRow(0);
  }
  function stopAdding() {
    adding = false;
    hideGridPicker();
    resetEnterSave();
    renderGrid();
  }
  function isGridBusy() {
    // The state flags are authoritative. Checking the DOM here keeps a stale
    // editing row alive after a successful save, because renderGrid has not
    // replaced the old row yet.
    return adding || editingRowId != null;
  }
  function focusGridCell(tr, colIdx) {
    if (enterSaveRow && enterSaveRow !== tr) resetEnterSave();
    hideGridPicker();
    const inputs = tr?.querySelectorAll("input[data-f]");
    const el = inputs?.[colIdx];
    if (el) { el.focus(); el.select(); }
  }
  function focusNewRow(colIdx) {
    const tr = document.querySelector("#sheet-grid .grid-row-new");
    if (tr) focusGridCell(tr, colIdx ?? 0);
  }
  function resetNewRow(tr) {
    const v = rowValues(null, true);
    const bank = defaultBankForNewRow();
    GRID_FIELDS.forEach((f) => {
      const el = tr.querySelector(`input[data-f="${f}"]`);
      if (!el) return;
      if (f === "bank_acc" && bank) setBankAccInput(el, bank);
      else el.value = v[f];
    });
  }
  function commitRow(tr) {
    if (saveLock || !tr) return Promise.resolve();
    const id = tr.dataset.id ? Number(tr.dataset.id) : null;
    const isExisting = Boolean(id);
    if (!usableBanks().length && !isRedepositStatus(tr.querySelector('input[data-f="status"]')?.value)) {
      showToast("请先添加支付渠道", { tone: "warning" });
      return Promise.resolve();
    }
    const body = readRow(tr);
    if (isRedepositStatus(body.status)) {
      body.bank_account_id = 0;
    } else {
      const pick = rowBankId(tr, body.bank_acc, isExisting);
      if (pick.mode === "invalid") {
        showToast("BANK ACC 无法识别，请从下拉选择，或选「— 空白 —」解绑", { tone: "warning" });
        return Promise.resolve();
      }
      if (pick.mode === "keep") {
        // 没动 BANK ACC：两个字段都不发，服务端原样保留绑定（含封禁户的历史行）。
        delete body.bank_acc;
      } else {
        body.bank_account_id = pick.id;
      }
    }
    const keepBank = !("bank_acc" in body);
    if (isRedepositStatus(body.status)) body.bank_acc = "";
    if (!keepBank && !isRedepositStatus(body.status) && !body.bank_account_id && isExisting) body.bank_acc = "";
    if (!isRedepositStatus(body.status) && !body.bank_account_id && !isExisting) {
      showToast("请选择 BANK ACC", { tone: "warning" });
      return Promise.resolve();
    }
    if (!rowHasData(body, Boolean(id))) {
      showToast("请填写金额或备注后再保存", { tone: "warning" });
      return Promise.resolve();
    }
    saveLock = true;
    const saveButton = tr.querySelector(".sheet-save");
    if (saveButton) {
      saveButton.disabled = true;
      saveButton.setAttribute("aria-busy", "true");
    }
    const url = id ? `/api/banks/ledger/${id}` : "/api/banks/ledger";
    const method = id ? "PUT" : "POST";
    return api(url, { method, body: JSON.stringify(body) })
      .then(() => {
        showToast(id ? "已更新" : "已保存", { tone: "success" });
        if (id) {
          editingRowId = null;
          hideGridPicker();
          resetEnterSave();
          renderGrid();
        } else {
          // Leaving the saved values in the entry row invites a second Enter that
          // books the same money twice, and the balance would still reconcile.
          resetNewRow(tr);
          stopAdding();
        }
        return loadBanks().then(loadSheet).then(loadDailyReport);
      })
      .catch((err) => { showToast(`保存失败：${err?.message || "请求失败"}`, { tone: "error" }); })
      .finally(() => {
        saveLock = false;
        if (saveButton) {
          saveButton.disabled = false;
          saveButton.removeAttribute("aria-busy");
        }
      });
  }

  function handleGridKeydown(e) {
    const inp = e.target;
    if (!inp.matches("#sheet-grid input[data-f]")) return;
    const tr = inp.closest("tr");
    const rows = [...document.querySelectorAll("#sheet-grid .sheet-grid-row")];
    const rowIdx = rows.indexOf(tr);
    const fields = [...tr.querySelectorAll("input[data-f]")];
    const colIdx = fields.indexOf(inp);

    if (e.ctrlKey && !e.altKey && !e.metaKey && (e.key === ";" || e.code === "Semicolon")) {
      e.preventDefault();
      insertCurrentTime(tr, inp);
      return;
    }
    const field = inp.getAttribute("data-f");
    if (!isGridPickerOpen() && field === "bank_acc" && /^[1-9]$/.test(e.key)) {
      const n = Number(e.key);
      const list = usableBanks();
      if (n <= list.length) {
        e.preventDefault();
        setBankAccInput(inp, list[n - 1]);
        return;
      }
    }
    if (e.key === "Tab") {
      e.preventDefault();
      if (e.shiftKey) {
        if (colIdx > 0) focusGridCell(tr, colIdx - 1);
        else if (rowIdx > 0) focusGridCell(rows[rowIdx - 1], GRID_FIELDS.length - 1);
      } else if (colIdx < GRID_FIELDS.length - 1) {
        focusGridCell(tr, colIdx + 1);
      } else {
        commitRow(tr).then(() => focusNewRow(0));
      }
      return;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (isGridPickerOpen()) {
        confirmGridPicker();
        return;
      }
      const f = inp.getAttribute("data-f");
      if (f === "status" || f === "c_status" || f === "bank_acc" || f === "other") {
        resetEnterSave();
        openFieldPicker(inp);
        return;
      }
      tryDoubleEnterSave(tr, colIdx);
      return;
    }
    if (isGridPickerOpen()) {
      if (e.key === "ArrowDown") { e.preventDefault(); movePickerSelection(1); return; }
      if (e.key === "ArrowUp") { e.preventDefault(); movePickerSelection(-1); return; }
      if (e.key === "Escape") { e.preventDefault(); hideGridPicker(); inp.focus(); return; }
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (rowIdx < rows.length - 1) focusGridCell(rows[rowIdx + 1], colIdx);
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      if (rowIdx > 0) focusGridCell(rows[rowIdx - 1], colIdx);
      return;
    }
    if (e.key === "ArrowLeft") {
      const start = inp.selectionStart ?? 0;
      const end = inp.selectionEnd ?? 0;
      if (start !== end || start > 0) return;
      e.preventDefault();
      if (colIdx > 0) focusGridCell(tr, colIdx - 1);
      else if (rowIdx > 0) focusGridCell(rows[rowIdx - 1], GRID_FIELDS.length - 1);
      return;
    }
    if (e.key === "ArrowRight") {
      const val = String(inp.value || "");
      const start = inp.selectionStart ?? 0;
      const end = inp.selectionEnd ?? 0;
      if (start !== end || start < val.length) return;
      e.preventDefault();
      if (colIdx < GRID_FIELDS.length - 1) focusGridCell(tr, colIdx + 1);
      else if (rowIdx < rows.length - 1) focusGridCell(rows[rowIdx + 1], 0);
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      if (tr.classList.contains("grid-row-new")) {
        if (rowHasData(readRow(tr))) {
          resetNewRow(tr);
          focusGridCell(tr, colIdx);
        } else {
          stopAdding();
        }
      } else if (tr.classList.contains("grid-row-editing")) {
        cancelEditRow();
      }
    }
  }

  function loadBanks(opts) {
    const request = ++bankLoadRequest;
    return api("/api/banks", { bg: true }).then((d) => {
      if (request !== bankLoadRequest) return;
      bankRows = d.rows || [];
      window.BankIns?.banksLoaded();
      // 筛选只认运营中的渠道（下拉里也只有它们）；?bank= 指向的户被封禁 / 归档了就回到 ALL。
      if (activeBankId !== ALL_BANKS && activeBankId && !usableBanks().find((b) => b.id === activeBankId)) {
        activeBankId = bankRows.length ? ALL_BANKS : null;
        syncBankParam();
      } else if (!bankRows.length) {
        activeBankId = null;
      } else if (activeBankId == null) {
        activeBankId = ALL_BANKS;
      }
      if (!gateRender("banks", opts, { rows: bankRows, active: activeBankId })) return;
      renderBankFilter();
      renderBankList();
      refreshDepositBankSelects();
    });
  }
  // 工具栏的「渠道」下拉：ALL + 运营中渠道，顺序与编号同支付渠道页。和下面的银行列表是同一个
  // 筛选（selectBankFilter），手机上它是吸顶的那个入口；选中值同步到地址栏 ?bank=。
  function renderBankFilter() {
    updateGridTitle();
    const sel = document.getElementById("sheet-bank-filter");
    if (!sel) return;
    const list = usableBanks();
    // 「全部渠道」走字典翻译；渠道名是租户数据，逐个 translate="no"。
    sel.innerHTML = `<option value="${ALL_BANKS}">全部渠道</option>`
      + list.map((b, i) => `<option value="${b.id}" translate="no">${esc(bankPickerLabel(b, i))}</option>`).join("");
    sel.value = activeBankId && activeBankId !== ALL_BANKS ? String(activeBankId) : ALL_BANKS;
    sel.disabled = !list.length;
  }
  function syncBankParam() {
    try {
      const url = new URL(location.href);
      if (activeBankId && activeBankId !== ALL_BANKS) url.searchParams.set("bank", String(activeBankId));
      else url.searchParams.delete("bank");
      history.replaceState(null, "", url.pathname + url.search + url.hash);
    } catch (_) {}
  }
  function setActiveBank(value) {
    activeBankId = !value || value === ALL_BANKS ? ALL_BANKS : Number(value);
    syncBankParam();
    renderBankFilter();
    renderBankList();
    return loadSheet();
  }
  // 下拉与银行列表共用：换筛选前先收掉正在编辑 / 新增的行，否则它们会被换到别的渠道底下。
  function selectBankFilter(value) {
    editingRowId = null;
    adding = false;
    hideGridPicker();
    resetEnterSave();
    return setActiveBank(value);
  }
  function bankFromUrl() {
    try {
      const id = Number(new URLSearchParams(location.search).get("bank"));
      return Number.isInteger(id) && id > 0 ? id : ALL_BANKS;
    } catch (_) {
      return ALL_BANKS;
    }
  }
  function loadSheet(opts) {
    // 交易页 2026-11-10 起既没有流水表也没有 IN / OUT / HELP TRF 卡片，不用拉当天流水。
    if (!IS_RECORDS) return Promise.resolve();
    const request = ++ledgerLoadRequest;
    if (!bankRows.length) {
      if (isGridBusy()) return Promise.resolve();
      ledgerRows = [];
      renderSheet();
      return Promise.resolve();
    }
    const dateSnapshot = sheetDate;
    const bankSnapshot = activeBankId;
    const pageSize = 500;
    const fetchPage = (offset) => {
      const q = new URLSearchParams({
        dateFrom: dateSnapshot,
        dateTo: dateSnapshot,
        limit: pageSize,
        offset,
      });
      if (bankSnapshot !== ALL_BANKS && bankSnapshot) q.set("bankId", bankSnapshot);
      return api(`/api/banks/ledger?${q}`, { bg: true });
    };
    return fetchPage(0).then((first) => {
      const total = Number(first.total || 0);
      const offsets = [];
      for (let offset = pageSize; offset < total; offset += pageSize) offsets.push(offset);
      return Promise.all(offsets.map(fetchPage)).then((pages) => [first, ...pages]);
    }).then((pages) => {
      if (request !== ledgerLoadRequest || dateSnapshot !== sheetDate || bankSnapshot !== activeBankId || isGridBusy()) return;
      ledgerRows = pages.flatMap((page) => page.rows || []);
      if (!gateRender("sheet", opts, { date: dateSnapshot, bank: bankSnapshot, rows: ledgerRows })) return;
      renderSheet();
    }).catch(() => {});
  }
  function loadDailyReport(opts) {
    const request = ++reportLoadRequest;
    const dateSnapshot = sheetDate;
    return api(`/api/banks/daily-report?date=${encodeURIComponent(dateSnapshot)}`, { bg: true })
      .then((d) => {
        if (request !== reportLoadRequest || dateSnapshot !== sheetDate) return;
        dailyReport = d;
        if (!gateRender("report", opts, { date: dateSnapshot, report: d })) return;
        renderDailyPanels();
      })
      .catch(() => {});
  }
  function loadCStatus() {
    return api("/api/banks/c-status-options", { bg: true }).then((d) => {
      cStatusOptions = d.options || [];
      companyOptions = d.companies || [];
      cStatusOptionsLoaded = true;
      populateCstatusOptions();
      fillCompanySelects();
      applyCStatusVisibility();
    }).catch(() => {});
  }
  // 公司没设 C STATUS 选项就把它从界面上收起来（规则在 BC.usesCStatus）。显示靠 body.no-cstatus 的 CSS，
  // 不删单元格——交易记录页手机卡片按 nth-child 定位，删列会错位。选项没拉到之前一律当「在用」，免得闪一下又出来。
  let cStatusOptionsLoaded = false;
  function cStatusInUse() {
    return !cStatusOptionsLoaded || BC.usesCStatus(cStatusOptions, dailyReport, ledgerRows);
  }
  function applyCStatusVisibility() {
    const inUse = cStatusInUse();
    // 挂在 body 上：调钱弹窗、C STATUS 抽屉都在 .bkv2 外面。
    document.body.classList.toggle("no-cstatus", !inUse);
    // 交易记录页表尾 TOTAL 后面那格横跨剩下的列；C STATUS 列藏掉时少跨一格。
    const tailCell = document.querySelector(".sheet-total-row > td:last-child");
    if (tailCell) tailCell.colSpan = inUse ? 9 : 8;
    // <option> 用 CSS 藏不稳（Safari 不认），直接切 hidden / disabled；已选中的不动，免得员工正在填的单被换掉。
    document.querySelectorAll('.pend-mode option[value="help"]').forEach((opt) => {
      const off = !inUse && !opt.selected;
      opt.hidden = off;
      opt.disabled = off;
    });
  }
  function loadStatusOptions() {
    return BC.loadStatusOptions().then(() => {
      populateStatusFilter();
      if (!isGridBusy()) renderSheet();
    }).catch(() => {});
  }
  function refreshPendingBadge() {
    // 交易记录页没有接单区；角标与报警声 app.js 的 startBankPendingWatcher 在每一页都管着。
    if (IS_RECORDS) return Promise.resolve();
    // 8 秒没回就放弃这一次：浏览器自己不会超时，卡死一次就再也不更新了。成败都报给断线红条（connection-alert.js）。
    const startedAt = Date.now();
    return api("/api/banks/pending-counts?lite=1", { bg: true, signal: AbortSignal.timeout(INTAKE_POLL_TIMEOUT_MS) }).then((d) => {
      window.ConnectionAlert?.ok(d.intake);
      notePendingTotal(Number(d.total || 0), Number(d.pending_tx || 0));
      maybeRefreshIntake(Number(d.pending_tx || 0), d.pending_sig);
    }).catch((e) => {
      if (!e?.cancelled) window.ConnectionAlert?.fail(startedAt);
    });
  }
  // 角标、来单报警声、「有 N 笔待审批」。
  function notePendingTotal(total, platformCount) {
    if (typeof window.updateBankPendingBadge === "function") {
      window.updateBankPendingBadge(total);
    }
    if (typeof window.updatePlatformPendingSound === "function") {
      window.updatePlatformPendingSound(platformCount);
    }
    if (lastPendingTotal != null && total > lastPendingTotal) {
      showToast(`有 ${total} 笔待审批`, { tone: "warning" });
    }
    lastPendingTotal = total;
  }

  // ---- 接单区推送（服务端 lib/pendingStream.js，2026-12-08 提速）------------------------
  // 开一条 GET /api/banks/pending-stream 长连接：服务端一发现本公司接单区指纹变了就推一行（带新指纹），这里
  // **直接重拉列表**，不再先问一次计数（2026-12-26：少一个来回，VPS 上就是少一次网络延迟，请求也少三成）。
  // 连接、重连、看门狗在 pending-stream-client.js。推送只是加速，2 秒轮询照跑兜底。
  let pendingStream = null;
  let pushRefreshRunning = false;
  let pushSigWaiting = "";

  function refreshPendingFromPush(sig) {
    if (sig && sig === intakeSig) return; // 页面已经是这个样子了
    if (pushRefreshRunning) {
      pushSigWaiting = sig;
      return;
    }
    pushRefreshRunning = true;
    intakeSig = sig || null;
    loadPendingPanels({ signal: AbortSignal.timeout(INTAKE_POLL_TIMEOUT_MS) })
      .then(() => { if (intakeCounts) notePendingTotal(intakeCounts[0], intakeCounts[0]); })
      .catch(() => { intakeSig = null; }) // 没拉成：下一轮轮询再拉
      .finally(() => {
        pushRefreshRunning = false;
        const next = pushSigWaiting;
        pushSigWaiting = "";
        if (next) refreshPendingFromPush(next);
      });
  }

  function startPendingStream() {
    if (IS_RECORDS || typeof window.createPendingStreamClient !== "function" || typeof window.TextDecoder !== "function") return;
    if (!pendingStream) {
      pendingStream = window.createPendingStreamClient({
        url: "/api/banks/pending-stream",
        fetch: (url, init) => fetch(url, init),
        headers: () => companyHeaders({ Accept: "text/event-stream" }),
        onSignal: refreshPendingFromPush,
      });
      setInterval(() => pendingStream.watch(), 5000);
      // 网络恢复 / 切回标签页：马上接回并看一眼，不等轮询。
      const back = () => {
        pendingStream.poke();
        refreshPendingBadge();
      };
      window.addEventListener("online", back);
      document.addEventListener("visibilitychange", () => { if (!document.hidden) back(); });
    }
    pendingStream.open();
  }

  let reasonModalResolve = null;
  let reasonModalLastFocus = null;
  let reasonModalOptional = false;

  function closeReasonModal(value) {
    const modal = document.getElementById("reason-modal");
    if (!modal?.classList.contains("show")) return;
    modal.classList.remove("show");
    const resolve = reasonModalResolve;
    reasonModalResolve = null;
    // 取消 = null；原因选填（reasonOptional）时确认不填 = ""，调用方要用 === null 判断取消。
    if (resolve) resolve(value == null ? null : value);
    if (reasonModalLastFocus && document.contains(reasonModalLastFocus)) reasonModalLastFocus.focus();
    reasonModalLastFocus = null;
  }

  function bindReasonModal() {
    const modal = document.getElementById("reason-modal");
    if (!modal || modal.dataset.bound === "1") return;
    modal.dataset.bound = "1";
    const input = document.getElementById("reason-modal-input");
    const error = document.getElementById("reason-modal-error");
    const count = document.getElementById("reason-modal-count");
    document.getElementById("reason-modal-cancel")?.addEventListener("click", () => closeReasonModal(null));
    document.getElementById("reason-modal-confirm")?.addEventListener("click", () => {
      const value = String(input?.value || "").trim();
      if (!value && !reasonModalOptional) {
        if (error) error.textContent = "\u8bf7\u586b\u5199\u64cd\u4f5c\u539f\u56e0";
        input?.focus();
        return;
      }
      closeReasonModal(value);
    });
    input?.addEventListener("input", () => {
      if (count) count.textContent = `${input.value.length} / 500`;
      if (error) error.textContent = "";
    });
  }

  function requestOperationReason(options) {
    bindReasonModal();
    const modal = document.getElementById("reason-modal");
    const input = document.getElementById("reason-modal-input");
    if (!modal || !input) return Promise.resolve(null);
    if (reasonModalResolve) reasonModalResolve(null);
    reasonModalLastFocus = document.activeElement;
    document.getElementById("reason-modal-title").textContent = options?.title || "\u586b\u5199\u64cd\u4f5c\u539f\u56e0";
    document.getElementById("reason-modal-description").textContent = options?.description || "\u6b64\u64cd\u4f5c\u4f1a\u5199\u5165\u6c38\u4e45\u5ba1\u8ba1\u8bb0\u5f55\u3002";
    document.getElementById("reason-modal-target").textContent = options?.target || "";
    // 明细（时间、金额、TRANS ID、户口）是租户数据，放在 translate="no" 的那一行。
    const detail = document.getElementById("reason-modal-detail");
    if (detail) {
      detail.textContent = options?.detail || "";
      detail.hidden = !options?.detail;
    }
    document.getElementById("reason-modal-confirm").textContent = options?.confirmLabel || "\u786e\u8ba4";
    // \u539f\u56e0\u9009\u586b\uff1a\u53bb\u6389\u5fc5\u586b\u661f\u53f7\uff0c\u786e\u8ba4\u65f6\u5141\u8bb8\u7559\u7a7a\uff08\u7ed3\u679c\u662f ""\uff09\u3002
    reasonModalOptional = Boolean(options?.reasonOptional);
    document.querySelector('label[for="reason-modal-input"] span')?.toggleAttribute("hidden", reasonModalOptional);
    input.placeholder = reasonModalOptional ? "\u9009\u586b\uff1a\u5199\u4e0b\u4e3a\u4ec0\u4e48\u4ecd\u7136\u6267\u884c" : "\u8bf7\u8bf4\u660e\u4e3a\u4ec0\u4e48\u6267\u884c\u6b64\u64cd\u4f5c";
    document.getElementById("reason-modal-error").textContent = "";
    document.getElementById("reason-modal-count").textContent = "0 / 500";
    input.value = "";
    modal.classList.add("show");
    window.requestAnimationFrame(() => input.focus());
    return new Promise((resolve) => {
      reasonModalResolve = resolve;
    });
  }

  // ---- 接单区 ---------------------------------------------------------------
  // 原来的「待处理」弹窗，2026-11 摊开到页面上（KPI 下面、今日报表上面），单子来了就看得见，
  // 不用再点按钮。2026-11-09 起电脑上**永远展开、不能折叠**（用户要求）。手机上不占页面：
  // 底栏「待处理」把同一个节点以全屏浮层打开（MOBILE_MQ），只有一份实现。
  //
  // 刷新由 refreshPendingBadge（每 INTAKE_POLL_MS）驱动：服务端的接单区指纹 pending_sig
  // （单数 + 每行会变的字段：盘方状态、OCR 结果、REF、单据图、金额）一变就拉一次。
  // 2026-12-02 前只比单数、8 秒一轮——一进一出、OCR 识别完都要等 30 秒兜底才看得到。
  // INTAKE_FALLBACK_MS 只兜指纹管不到的（例如别人拆分调钱付了一部分）。
  const INTAKE_POLL_MS = 2000;
  const INTAKE_POLL_TIMEOUT_MS = 8000;
  const INTAKE_FALLBACK_MS = 30000;
  let intakeCounts = null; // 上次画进接单区的 [平台单数]
  let intakeSig = null; // 上次拉接单区时服务端给的指纹
  let intakeLoadedAt = 0;

  function intakeZone() {
    return document.getElementById("bk-intake");
  }
  function openIntake(tab) {
    const zone = intakeZone();
    if (!zone) return Promise.resolve();
    if (MOBILE_MQ.matches) {
      zone.classList.add("is-sheet-open");
      document.body.classList.add("bk-intake-locked");
      window.requestAnimationFrame(() => document.getElementById("bk-intake-close")?.focus());
    } else {
      zone.scrollIntoView({ behavior: "smooth", block: "start" });
    }
    return loadPendingPanels().then(() => {
      if (tab) switchPendingTab(tab);
    });
  }
  function closeIntakeSheet() {
    const zone = intakeZone();
    if (!zone?.classList.contains("is-sheet-open")) return;
    zone.classList.remove("is-sheet-open");
    document.body.classList.remove("bk-intake-locked");
  }
  function updateIntakeEmpty(tx, skipped) {
    const zone = intakeZone();
    if (!zone) return;
    const empty = tx + skipped === 0;
    zone.classList.toggle("is-empty", empty);
    const note = document.getElementById("bk-intake-empty");
    if (note) note.hidden = !empty;
  }
  function maybeRefreshIntake(tx, sig) {
    const changed = !intakeCounts || intakeCounts[0] !== tx || (sig != null && sig !== intakeSig);
    if (changed || Date.now() - intakeLoadedAt > INTAKE_FALLBACK_MS) {
      // 先记下指纹：拉取期间下一轮轮询看到同一个指纹就不再重复拉。
      if (sig != null) intakeSig = sig;
      loadPendingPanels({ background: true }).catch(() => {
        intakeSig = null;
      });
    }
  }

  function renderFooterTotals() {
    let tin = 0, tout = 0, thelp = 0;
    for (const r of ledgerRows) {
      if (isAdjustmentRow(r)) continue;
      tin += Number(r.amount_in || 0);
      tout += Number(r.amount_out || 0);
      thelp += helpTrfAmount(r);
    }
    const set = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = fmt(v); };
    set("total-in", tin);
    set("total-out", tout ? -tout : 0);
    set("total-help-trf", thelp);
  }
  function renderGrid() {
    const tbody = document.getElementById("sheet-grid");
    if (!tbody) return;
    const q = (document.getElementById("sheet-search")?.value || "").trim().toLowerCase();
    const sf = document.getElementById("sheet-status-filter")?.value || "";
    const filtered = ledgerRows.filter((r) => {
      const rowStatus = inferRowStatus(r);
      if (sf && rowStatus !== sf) return false;
      if (!q) return true;
      const hay = [statusLabel(rowStatus), r.tx_id, r.username, r.name, r.bank_acc, r.c_status, r.other_info, r.remark, r.slip_ref].join(" ").toLowerCase();
      // REF 存的是规范化后的值（去掉空格 / 连字符），照抄单据上带空格的号码也要搜得到。
      const qRef = q.replace(/[\s\-/]+/g, "");
      return hay.includes(q) || (qRef.length >= 4 && String(r.slip_ref || "").toLowerCase().includes(qRef));
    });
    // 最新一条在最上面（2026-11-13 用户要求）；序号跟着时间走，最新那条最大，新单进来老单序号不变。
    // 后端仍按 entry_time 升序分页（loadSheet 并发拉页再拼，升序才稳定），只在这里倒过来画。
    const n = filtered.length;
    const rowsHtml = filtered.slice().reverse().map((r, i) => buildGridRow(r, n - i, false)).join("");
    const emptyHtml = !rowsHtml && !adding
      ? `<tr><td colspan="16" class="sheet-empty">${q || sf ? "\u6ca1\u6709\u5339\u914d\u7b5b\u9009\u6761\u4ef6\u7684\u6d41\u6c34" : "\u5f53\u5929\u6682\u65e0\u6d41\u6c34"}</td></tr>`
      : "";
    tbody.innerHTML = rowsHtml + emptyHtml + (adding ? buildGridRow(null, "+", true) : "");
    renderIcons(tbody);
  }
  function renderSheet() {
    renderFooterTotals();
    renderGrid();
    applyCStatusVisibility();
  }
  // 与后端 bankReport 的 total_balance 同源（规则在 bank-common.js）。
  function totalBalance() {
    return BC.totalBalance(bankRows, dailyReport);
  }
  function updateGridTitle() {
    const el = document.getElementById("bk-grid-title");
    if (!el) return;
    if (activeBankId === ALL_BANKS || !activeBankId) {
      el.textContent = tr("流水 · 全部渠道");
    } else {
      const b = bankRows.find((x) => x.id === activeBankId);
      el.textContent = b ? `${tr("流水")} · ${tabLabel(b)}` : tr("流水");
    }
  }
  function renderDailyPanels() {
    renderBankList(); // 余额 / COUNT / OUTFLOW / TOTAL BALANCE 来自所选日期的日报
    renderReconcileAlertV2();
    renderCstatusPanel();
    applyCStatusVisibility();
    refreshWithdrawBankSelects(); // 日报重拉 = 余额可能变了，提现下拉的余额与够不够跟着换
  }
  function reconcileScope() {
    const company = document.getElementById("company-select")?.value || "default";
    return `${company}:${sheetDate || ""}`;
  }
  function reconcileAmountKey(value) {
    const amount = Number(value || 0);
    return Number.isFinite(amount) ? Math.round(amount * 100) : 0;
  }
  function reconcileSignature(alerts) {
    return alerts.map((r) => {
      const source = String(r.source_company_id || "").trim();
      const target = String(r.target_company_id || "").trim();
      const name = String(r.name || "").trim();
      if (!source && !target && !name) return "";
      return `${source}:${target}:${name}:${reconcileAmountKey(r.difference)}`;
    }).filter(Boolean).sort().join("|");
  }
  // The previous implementation wrote one key per signature, so every distinct
  // difference left a key behind forever. Sweep them once.
  function purgeLegacyReconcileKeys() {
    try {
      Object.keys(localStorage)
        .filter((k) => k.indexOf("bank-reconcile-ok:") === 0)
        .forEach((k) => localStorage.removeItem(k));
    } catch (_) {}
  }
  function getReconcileAlarm() {
    if (reconcileAlarm) return reconcileAlarm;
    if (typeof window.createEscalatingAlarm !== "function") return null;
    purgeLegacyReconcileKeys();
    reconcileAlarm = window.createEscalatingAlarm({
      // 只要不平就一直响，按 OK 停 20 分钟（2026-11-10 用户要求，alarm.js 的 reconcile 预设）。
      preset: "reconcile",
      soundSrc: RECONCILE_ALARM_SOUND,
      keyPrefix: "bank-reconcile-alarm",
      scope: reconcileScope,
      // renderDailyPanels only runs on the 1 minute loadDailyReport loop, too
      // coarse to drive escalation, so the alarm ticks itself and asks for a redraw.
      onStageChange: () => renderReconcileAlertV2(),
    });
    return reconcileAlarm;
  }
  function acknowledgeReconcileAlarm() {
    const alarm = getReconcileAlarm();
    if (!alarm) return;
    alarm.acknowledge();
    renderReconcileAlertV2();
  }
  function renderReconcileAlertV2() {
    const box = document.getElementById("reconcile-alert");
    if (!box) return;
    // update() can fire onStageChange, which lands back here; render once.
    if (reconcileRendering) return;
    reconcileRendering = true;
    try {
      renderReconcileAlertBody(box);
    } finally {
      reconcileRendering = false;
    }
  }
  function renderReconcileAlertBody(box) {
    const alerts = dailyReport?.reconcileAlerts || [];
    const alarm = getReconcileAlarm();
    if (!alerts.length) {
      if (alarm) alarm.update("");
      box.hidden = true;
      box.innerHTML = "";
      box.classList.remove("reconcile-alarming");
      return;
    }
    if (alarm) alarm.update(reconcileSignature(alerts));
    const loud = !!alarm && alarm.stage() === "loud";
    box.hidden = false;
    box.classList.toggle("reconcile-alarming", loud);
    // 只拿本方的 C STATUS 名去搜：r.name 是两边叫法拼起来的「EZ68 / PK7」，本方流水里搜不到。
    // 本方没映射这家时没有可看的流水，不出按钮；同一家映射了多个名字时每个名字一个按钮。
    const focusButtons = (r) => {
      const names = Array.isArray(r.local_names) ? r.local_names : [];
      return names.map((n) =>
        `<button type="button" class="btn btn-outline btn-xs reconcile-focus" data-cstatus="${esc(n)}">${names.length > 1 ? `查看流水 <span translate="no">${esc(n)}</span>` : "查看流水"}</button>`
      ).join("");
    };
    const items = alerts.map((r) =>
      `<span class="reconcile-alert-item"><strong>${esc(r.display_name || r.name)}</strong><span>差额 ${fmtSigned(r.difference)}</span><span>IN ${fmtSigned(r.in || 0)}</span><span>OUT ${fmtSigned(r.out || 0)}</span>${focusButtons(r)}</span>`
    ).join("");
    let noteText = "";
    if (loud) noteText = alarm.blocked() ? "点击页面后声音可用" : "";
    else if (alarm && alarm.acked()) noteText = "已暂停，20分钟后复查";
    const note = noteText ? `<span class="reconcile-alert-note">${noteText}</span>` : "";
    box.innerHTML = `<span class="reconcile-alert-title">检查账目</span><span class="reconcile-alert-text">C STATUS 未对平：</span>${items}${note}<button type="button" class="btn btn-outline btn-xs reconcile-ok">OK</button>`;
  }

  function focusLedgerByCstatus(name) {
    if (!name) return;
    const query = document.getElementById("sheet-search");
    // 交易页没有流水表：带着名字去交易记录页，那边读 ?q= 填进搜索框。
    if (!query) {
      location.href = `${RECORDS_URL}?q=${encodeURIComponent(name)}`;
      return;
    }
    activeBankId = ALL_BANKS;
    const statusFilter = document.getElementById("sheet-status-filter");
    if (statusFilter) statusFilter.value = "";
    query.value = name;
    syncBankParam();
    renderBankFilter();
    loadSheet().then(() => {
      renderGrid();
      query.focus();
      query.select();
    });
  }

  // C STATUS 只在抽屉里（#cstatus-drawer，桌面、手机都是），由登记池标题旁的按钮打开。
  function renderCstatusPanel() {
    const targets = ["cstatus-drawer-rows"]
      .map((id) => document.getElementById(id))
      .filter(Boolean);
    if (!targets.length) return;
    const rows = dailyReport?.companyRows || [];
    const alertSet = new Set((dailyReport?.reconcileAlerts || []).map((r) => r.name));
    const badge = document.getElementById("cstatus-drawer-badge");
    if (badge) {
      badge.textContent = alertSet.size ? String(alertSet.size) : "";
      badge.hidden = !alertSet.size;
    }
    if (!rows.length) {
      targets.forEach((tbody) => { tbody.innerHTML = '<tr><td colspan="4" class="sheet-empty">No C STATUS today</td></tr>'; });
      return;
    }
    const html = rows.map((r) => `
      <tr class="${alertSet.has(r.name) ? "cstatus-unbalanced" : ""}">
        <td class="cstatus-name" translate="no">${alertSet.has(r.name) ? `<button type="button" class="cstatus-focus" data-cstatus="${esc(r.name)}">${esc(r.name)}</button>` : esc(r.name)}</td>
        <td class="num-col in-cell ${r.in ? "has-amount" : ""}" translate="no"${r.in ? ` title="${esc(fmtSigned(r.in))}"` : ""}>${r.in ? fmtSigned(r.in) : ""}</td>
        <td class="num-col out-cell ${r.out ? "has-amount" : ""}" translate="no"${r.out ? ` title="${esc(fmtSigned(r.out))}"` : ""}>${r.out ? fmtSigned(r.out) : ""}</td>
        <td class="num-col total-cell ${r.total ? "has-amount" : ""}" translate="no" title="${esc(fmtSigned(r.total))}">${fmtSigned(r.total)}</td>
      </tr>`).join("");
    targets.forEach((tbody) => { tbody.innerHTML = html; });
  }

  function populateStatusFilter() {
    const sel = document.getElementById("sheet-status-filter");
    const dl = document.getElementById("status-datalist");
    // STATUS labels come from bank_status_options, which each company edits on
    // the payment-settings page, so they are tenant data even when they read
    // like UI copy. parseStatus/statusLabel also round-trip them back into
    // bank_ledger.status, so they must never be translated.
    if (sel) {
      sel.setAttribute("translate", "no");
      // 重建选项时保留员工选好的筛选，否则选了 cash out 一刷新又回 ALL。值已不在列表里才回 ALL。
      const cur = sel.value;
      const list = BC.statusList();
      sel.innerHTML = '<option value="">ALL</option>' +
        list.map((s) => `<option value="${esc(s.value)}">${esc(s.label)}</option>`).join("");
      sel.value = cur && list.some((s) => s.value === cur) ? cur : "";
    }
    if (dl) {
      dl.setAttribute("translate", "no");
      dl.innerHTML = BC.statusList().map((s) => `<option value="${esc(s.label)}">`).join("");
    }
  }
  function populateCstatusOptions() {
    const dl = document.getElementById("cstatus-datalist");
    if (!dl) return;
    dl.setAttribute("translate", "no"); // bank_c_status_options.name is tenant data
    dl.innerHTML = cStatusNames().map((o) => `<option value="${esc(o)}">`).join("");
  }
  function fillCompanySelects() {
    const opts = '<option value="">—</option>' + companyOptions.map((c) =>
      `<option value="${esc(c.id)}" translate="no">${esc(c.name || c.id)}</option>`
    ).join("");
    const el = document.getElementById("cs-new-company");
    if (!el) return;
    const cur = el.value;
    el.innerHTML = opts;
    el.value = cur;
  }
  function fillBankSelect(selId, includeEmpty) {
    const sel = document.getElementById(selId);
    if (!sel) return;
    const list = usableBanks();
    sel.innerHTML = (includeEmpty ? '<option value="">— 不绑银行 —</option>' : "")
      + list.map((b, i) => `<option value="${b.id}" translate="no">${esc(bankPickerLabel(b, i))}</option>`).join("");
  }



  function deletedHelpTrfAmount(r) {
    return Number(r.help_amount || 0) + Number(r.trf_amount || 0);
  }
  // 确认框里「动的是哪一笔 / 哪个户口」那一行（规则与测试见 operation-target.js）。
  function ledgerTargetFor(r) {
    if (!r) return "";
    const bank = bankRows.find((b) => Number(b.id) === Number(r.bank_account_id));
    return window.ledgerTargetDetail(r, {
      statusLabel: statusLabel(inferRowStatus(r)),
      name: ledgerNameText(r.name),
      bankLabel: bank ? bankBranchOf(bank) : (bankBranchOf(r) || r.bank_acc || ""),
    });
  }
  let deletedLedgerById = new Map();
  function renderDeletedLedgerRows(rows) {
    deletedLedgerById = new Map(rows.map((r) => [Number(r.id), r]));
    const tbody = document.getElementById("deleted-ledger-rows");
    if (!tbody) return;
    if (!rows.length) {
      tbody.innerHTML = '<tr><td colspan="10" class="sheet-empty">暂无最近删除流水</td></tr>';
      return;
    }
    tbody.innerHTML = rows.map((r) => {
      const bankName = bankBranchOf(r) || r.bank_acc || "";
      const userName = [r.username, ledgerNameText(r.name)].filter(Boolean).join(" · ");
      return `<tr data-id="${r.id}">
        <td class="mono">${esc(window.sqlUtcToSydney(r.deleted_at))}</td>
        <td class="mono">${esc(String(r.entry_time || "").slice(0, 16))}</td>
        <td translate="no"><span class="status-chip ${statusClass(r.status)}">${esc(statusLabel(r.status))}</span></td>
        <td class="mono">${esc(r.tx_id || "")}</td>
        <td class="num-col">${Number(r.amount_in || 0) ? fmt(r.amount_in) : ""}</td>
        <td class="num-col out-cell">${Number(r.amount_out || 0) ? "-" + fmt(Math.abs(r.amount_out)) : ""}</td>
        <td class="num-col">${deletedHelpTrfAmount(r) ? fmt(deletedHelpTrfAmount(r)) : ""}</td>
        <td translate="no">${esc(bankName)}</td>
        <td translate="no">${esc(userName)}</td>
        <td><button type="button" class="btn btn-success btn-xs deleted-restore${isAdjustmentRow(r) ? " admin-only" : ""}" data-id="${r.id}">恢复</button></td>
      </tr>`;
    }).join("");
  }
  function loadDeletedLedgerRows() {
    const tbody = document.getElementById("deleted-ledger-rows");
    if (tbody) tbody.innerHTML = '<tr><td colspan="10" class="sheet-empty">加载中...</td></tr>';
    return api("/api/banks/ledger/deleted?limit=80", { bg: true })
      .then((d) => renderDeletedLedgerRows(d.rows || []))
      .catch((e) => {
        if (tbody) tbody.innerHTML = `<tr><td colspan="10" class="sheet-empty">加载失败：${esc(e.message || "请重试")}</td></tr>`;
      });
  }
  function openDeletedLedgerModal() {
    document.getElementById("deleted-ledger-modal")?.classList.add("show");
    loadDeletedLedgerRows();
  }
  function restoreDeletedLedger(id) {
    if (!id) return;
    requestOperationReason({
      title: "恢复流水",
      description: "恢复后会重算银行余额，并写入永久审计记录。",
      target: `已删除流水 #${id}`,
      detail: ledgerTargetFor(deletedLedgerById.get(Number(id))),
      confirmLabel: "确认恢复",
    }).then((reason) => {
      if (!reason) return null;
      return api(`/api/banks/ledger/deleted/${id}/restore`, {
        method: "POST",
        body: JSON.stringify({ reason }),
      }).then(() => {
        showToast("已恢复流水", { tone: "success" });
        return loadBanks().then(loadSheet).then(loadDailyReport).then(loadDeletedLedgerRows);
      }).catch((error) => showToast(error.message || "恢复失败", { tone: "error" }));
    });
  }


  // opts.silent\uff1a\u540e\u53f0\u5237\u65b0\u65f6\u53ea\u662f\u628a\u9875\u7b7e\u72b6\u6001\u753b\u56de\u53bb\uff0c\u4e0d\u7b97\u300c\u4eba\u770b\u8fc7\u4e86\u300d\uff0c\u4e0d\u80fd\u987a\u624b\u628a\u5e73\u53f0\u5f85\u5ba1\u6279
  // \u62a5\u8b66 ack \u6389\uff08\u63a5\u5355\u533a\u5e38\u9a7b\u9875\u9762\uff0c\u6bcf\u8f6e\u5237\u65b0\u90fd ack \u7684\u8bdd\u62a5\u8b66\u6c38\u8fdc\u4e0d\u4f1a\u54cd\uff09\u3002
  function switchPendingTab(tab, opts) {
    document.querySelectorAll(".pending-tab").forEach((b) => {
      const active = b.dataset.tab === tab;
      b.classList.toggle("active", active);
      b.setAttribute("role", "tab");
      b.setAttribute("aria-selected", active ? "true" : "false");
      b.tabIndex = active ? 0 : -1;
    });
    const txPanel = document.getElementById("pending-tx-panel");
    if (txPanel) {
      txPanel.hidden = tab !== "tx";
      txPanel.style.display = tab === "tx" ? "" : "none";
    }
    if (!opts?.silent && tab === "tx" && typeof window.acknowledgePlatformPendingSound === "function") {
      window.acknowledgePlatformPendingSound();
    }
  }
  function setPendingTabCounts(txCount) {
    updateIntakeEmpty(txCount, 0);
    document.querySelectorAll(".pending-tab").forEach((b) => {
      const n = txCount;
      const base = "平台订单";
      // 笔数单独一个节点：整串「平台订单 (3)」不是字典 key，英文模式下会原样漏出中文。
      b.innerHTML = `<span>${base}</span>${n > 0 ? ` <span class="pending-tab-count" translate="no">(${n})</span>` : ""}`;
    });
  }
  // 审批行的两个银行下拉：固定顺序、不加位置序号、不按「上次用过」重排（规则与测试见 ledger-bank-pick.js）。
  function bankOptionsHtml(selected) {
    return window.bankSelectOptionsHtml(usableBanks(), tabLabel, selected);
  }
  function pendingBankOptionsHtml() {
    return window.bankSelectOptionsHtml(usableBanks(), tabLabel);
  }

  // ---- 半自动提现（CONTEXT.md「半自动提现」）-----------------------------------------
  // 提现单 BANK 下拉：员工自己选（不预选），顺序照旧固定（2026-11-28 用户定：不按余额重排，
  // 原版演练里重排导致连环误点），每个户口带当前余额，不够付「金额 + 手续费」的挂 ⚠。
  // 余额 = 渠道列表 BALANCE 同一个数（bankDisplayBalance）。服务端 assertCanPayFromBank 才是闸。
  function withdrawBankOptionsHtml(amount, selected) {
    return window.bankSelectOptionsHtml(usableBanks(), (b) => {
      const balance = BC.bankDisplayBalance(b, dailyReport);
      return window.withdrawBankLabel(tabLabel(b), balance, window.withdrawPayPlan(amount, transferFee, balance), fmt);
    }, selected);
  }
  // 「实际转出 K100.50（含手续费 K0.50）」+ 选中户不够付时的提示与禁用审批。只管「本户」模式。
  function updateWithdrawPayGate(tr) {
    if (!tr || tr.dataset.txType !== "WITHDRAW") return;
    const note = tr.querySelector(".pend-pay-note");
    if (!note) return;
    const onBank = (tr.querySelector(".pend-mode")?.value || "bank") === "bank";
    note.hidden = !onBank;
    if (!onBank) return;
    const sel = tr.querySelector("select.pend-bank-withdraw");
    const bank = usableBanks().find((b) => String(b.id) === String(sel?.value || ""));
    const balance = bank ? BC.bankDisplayBalance(bank, dailyReport) : 0;
    const plan = window.withdrawPayPlan(parseNum(tr.dataset.pendingAmount || 0), transferFee, balance);
    const short = Boolean(bank) && !plan.enough;
    const sym = dashCurrencySymbol();
    const html = `<span>实际转出</span> <b translate="no">${esc(sym + fmt(plan.total))}</b>`
      + (plan.fee ? ` <span class="pend-pay-fee">（<span>含手续费</span> <span translate="no">${esc(sym + fmt(plan.fee))}</span>）</span>` : "")
      + (short ? `<div class="pend-pay-short"><span>余额不够</span> <span translate="no">${esc(tabLabel(bank))} ${esc(fmt(balance))}</span> · <span>先审批充值或调钱进来</span></div>` : "");
    if (note.dataset.html !== html) {
      note.innerHTML = html;
      note.dataset.html = html;
    }
    note.classList.toggle("is-short", short);
    const approve = tr.querySelector(".pend-approve");
    if (approve && !tr.classList.contains("pend-row-gone")) {
      approve.disabled = short;
      approve.title = short ? "余额不够付这笔提现（含手续费）" : "";
    }
  }
  // 余额 / 手续费变了：就地换提现下拉的选项文字，选中的户保留；正拿在手里（聚焦）的不碰。
  // 只换余额文字、不改选择，所以员工动过的行也换（和充值下拉不同：那边会改预选）。
  function refreshWithdrawBankSelect(tr) {
    const sel = tr?.querySelector("select.pend-bank-withdraw");
    if (!sel || tr.classList.contains("pend-row-gone")) return;
    if (sel !== document.activeElement) {
      const value = sel.value;
      const html = withdrawBankOptionsHtml(parseNum(tr.dataset.pendingAmount || 0), value);
      // 和充值下拉一样按 dataset 比，别比 innerHTML（selected 会被序列化成 selected=""）。
      if (sel.dataset.optionsHtml !== html) {
        sel.innerHTML = html;
        sel.value = value;
        sel.dataset.optionsHtml = html;
      }
    }
    updateWithdrawPayGate(tr);
  }
  function refreshWithdrawBankSelects() {
    document.querySelectorAll("#pending-tx-panel tr[data-tx-type='WITHDRAW']").forEach(refreshWithdrawBankSelect);
  }

  // ---- 实时收款银行（server/lib/bankLiveReceiving.js）---------------------------
  // 页面顶上的银行列表里逐行勾，最多 3 个「现在正在收款的户」（2026-11-09 起取代「使用中」）。充值单的 BANK 下拉只列它们，末尾留
  // 「其他渠道…」：客户转进了非实时的户（比如还在用旧户）时，选它就展开完整列表——不留退路
  // 会在真实对账时把人卡死。一个都没勾就是原来的完整列表。提现单不受影响。
  // 预选：**恰好勾 1 户时预选它**（2026-11-09 用户要求：只有一个可选还得每笔点一下太麻烦）；
  // 勾 2～3 户照旧不预选，免得员工不看到账就点审批、记错户。
  const OTHER_BANKS = "__other__";
  const LIVE_MAX = 3;
  let liveSaving = false;
  function liveBanks() {
    return usableBanks().filter((b) => Number(b.live_receiving));
  }
  // 单据收款户预选（2026-11-27）：OCR 读出的收款账号恰好对上一个运营中渠道，就预选它，
  // **优先于**「实时收款只勾 1 户」；那个户不在实时名单里（客户转进了旧户）就直接给完整列表并选中它。
  // 仍只是预选，绝不自动审批。r 是这张平台单（带 ocr_account）。
  function slipBankOf(r) {
    return r && r.ocr_account ? window.bankForSlipAccount(usableBanks(), r.ocr_account) : null;
  }
  // 配到进账登记的单（服务端 slip_claim，CONTEXT.md「进账登记」）：钱已经在那个户口里了，BANK 只列它并锁住——
  // 原户口封禁了也一样（所以不能从 usableBanks 里找）。REF 框改过、还没存的不算配到。
  const normRef = (v) => String(v || "").toUpperCase().replace(/[\s\-/]+/g, "");
  function claimOf(tr, flags) {
    if (!refIsCurrent(tr, flags)) return null;
    if (flags.slip_claim) return flags.slip_claim;
    const picked = tr.querySelector(".pend-wallet-pick")?.value;
    const wallet = walletClaimsOf(tr, flags).find((c) => String(c.ledger_id) === picked);
    return wallet ? { ...wallet, problem: "" } : null;
  }
  // 列表带的配对是按存下的 REF 算的：REF 框改过还没存、或选了 REDEP，就都不算数。
  function refIsCurrent(tr, flags) {
    if (!flags || tr.querySelector(".pend-mode")?.value === "redeposit") return false;
    return normRef(tr.querySelector(".pend-ref-input")?.value) === String(flags.slip_ref || "");
  }
  // 钱包单（CONTEXT.md「钱包进账」）：单据上的长码和银行的 REF 不同，服务端按金额 + 收款账号给候选，由人确认是哪一笔。
  function walletClaimsOf(tr, flags) {
    return flags?.wallet_claims?.length && refIsCurrent(tr, flags) ? flags.wallet_claims : [];
  }
  // 只有一笔就预选；几笔就让人选。员工选过的留着；选的那笔没了、或说了「都不是」之后又登记了新的，就要重新选。
  function syncWalletPick(tr, flags) {
    const box = tr.querySelector(".pend-wallet");
    if (!box || tr.classList.contains("pend-row-gone")) return;
    const claims = walletClaimsOf(tr, flags);
    const key = claims.map((c) => [c.ledger_id, c.ref, c.bank_account_id, c.entry_time].join("/")).join(",");
    if ((box.dataset.claims || "") === key) return;
    const sel = box.querySelector(".pend-wallet-pick");
    const before = String(box.dataset.ids || "").split(",");
    const ids = claims.map((c) => String(c.ledger_id));
    const chosen = box.dataset.picked === "1" ? sel.value : "";
    let value = "";
    if (box.dataset.picked !== "1") value = ids.length === 1 ? ids[0] : "";
    else if (chosen === "0" ? ids.every((id) => before.includes(id)) : ids.includes(chosen)) value = chosen;
    box.dataset.claims = key;
    box.dataset.ids = ids.join(",");
    if (!claims.length) delete box.dataset.picked;
    box.hidden = !claims.length;
    sel.innerHTML = '<option value="">选是哪一笔</option>' + claims.map((c) =>
      `<option value="${esc(c.ledger_id)}" translate="no">${esc(c.ref)} · ${esc(c.bank_acc)} · ${esc(String(c.entry_time || "").slice(5, 16))}</option>`
    ).join("") + '<option value="0">都不是这笔</option>';
    sel.value = value;
    updateDepositSlipGate(tr);
  }
  function syncClaimLock(tr, flags) {
    const sel = tr.querySelector("select.pend-bank-deposit");
    if (!sel || tr.classList.contains("pend-row-gone")) return;
    const claim = claimOf(tr, flags);
    const key = claim ? `${claim.ledger_id}:${claim.bank_account_id}:${claim.problem}` : "";
    if ((sel.dataset.claim || "") === key) return;
    const lock = Boolean(claim) && claim.problem !== "duplicate";
    sel.dataset.claim = key;
    if (lock) {
      const bank = bankRows.find((b) => b.id === claim.bank_account_id);
      sel.innerHTML = window.bankSelectOptionsHtml(
        [{ id: claim.bank_account_id }], () => (bank ? tabLabel(bank) : claim.bank_acc), claim.bank_account_id
      );
    } else {
      sel.innerHTML = depositBankOptionsHtml(flags);
      delete sel.dataset.expanded;
    }
    delete sel.dataset.optionsHtml;
    sel.disabled = lock;
    sel.title = lock ? "这笔钱登记在这个户口，不能改选" : "";
    updateDepositSlipGate(tr);
  }
  function depositBankOptionsHtml(r) {
    const live = liveBanks();
    const slipBank = slipBankOf(r);
    if (slipBank && !live.some((b) => b.id === slipBank.id)) {
      return window.bankSelectOptionsHtml(usableBanks(), tabLabel, slipBank.id);
    }
    if (!live.length) return pendingBankOptionsHtml();
    const preset = slipBank ? slipBank.id : live.length === 1 ? live[0].id : undefined;
    return window.bankSelectOptionsHtml(live, tabLabel, preset)
      + `<option value="${OTHER_BANKS}">其他渠道…</option>`;
  }
  // 实时名单变了 / OCR 读出了收款账号：没动过的充值行就地换下拉；员工动过的行（data-dirty）与已展开完整列表的
  // 不碰——正在选的东西不能在手里被换掉。
  // 正拿在手里（聚焦、下拉可能开着）的那个也不碰；选项没变就不写，免得下拉被无谓关掉。
  function refreshDepositBankSelect(tr) {
    if (!tr || tr.dataset.dirty === "1") return;
    const sel = tr.querySelector("select.pend-bank-deposit:not([data-expanded])");
    if (!sel || sel === document.activeElement || sel.disabled) return; // disabled = 锁在登记的户口上
    const html = depositBankOptionsHtml(pendingRowData(tr));
    // 不拿 innerHTML 比：浏览器把 selected 序列化成 selected=""，永远不相等，每轮都会白写一次。
    if (sel.dataset.optionsHtml === html) return;
    sel.innerHTML = html;
    sel.dataset.optionsHtml = html;
  }
  function refreshDepositBankSelects() {
    document.querySelectorAll("#pending-tx-panel tr[data-txid]").forEach((tr) => {
      refreshDepositBankSelect(tr);
      if (tr.querySelector(".pend-ref-input")) renderPendingRefNote(tr);
    });
  }
  function saveLiveReceiving(ids) {
    if (liveSaving) return Promise.resolve();
    liveSaving = true;
    renderBankList();
    return api("/api/banks/live-receiving", { method: "PUT", body: JSON.stringify({ bank_ids: ids }) })
      .then(() => loadBanks())
      .catch((e) => showToast(e.message || "保存失败", { tone: "error" }))
      .finally(() => {
        liveSaving = false;
        renderBankList();
        refreshDepositBankSelects();
      });
  }
  // ---- 运营中渠道列表（交易页左上，右边是进账登记池）---------------------------------
  // 只列运营中的户。2026-11-10 收紧成一行四格：
  //   [实时收款勾] [实时收款 / 人头·幽灵·PG / ⚠️ 标签 + BANK BRANCH / NAME] [余额 / 上限 + 进度条] [BALANCE | COUNT | OUTFLOW]
  // 每行最左的勾是实时收款名单的唯一入口；银行资料与 Copy info 只留在支付渠道页。
  // 点行 = 去交易记录页并筛到这个渠道（流水表已搬过去）。编辑 / 封禁 / 归档 / 排序仍在支付渠道页。
  //
  // 列表**一直展开、不能折叠**（2026-11-09 用户要求）。接单区、登记池同样不折叠。
  function limitHtml(b) {
    const balance = BC.bankDisplayBalance(b, dailyReport);
    const threshold = Number(b.alert_threshold || 0);
    const level = BC.limitLevel(balance, threshold);
    const balHtml = `<strong translate="no">${fmt(balance)}</strong>`;
    if (!level) {
      return `<div class="bk-limit bk-limit-none"><div class="bk-limit-nums">${balHtml}<span class="bk-limit-sep">/</span><span class="bk-limit-cap">未设上限</span></div></div>`;
    }
    const pct = Math.max(0, Math.min(100, (balance / threshold) * 100));
    return `<div class="bk-limit is-${level}"><div class="bk-limit-nums">${balHtml}<span class="bk-limit-sep">/</span><span class="bk-limit-cap" translate="no">${fmtMetric(threshold)}</span></div>`
      + `<div class="bk-limit-bar" role="meter" aria-label="${esc(tr("余额 / 上限"))}" aria-valuemin="0" aria-valuemax="${threshold}" aria-valuenow="${Math.max(0, balance)}"><span style="width:${pct.toFixed(1)}%"></span></div></div>`;
  }
  function bankListRowHtml(b) {
    const stats = (dailyReport?.bankRows || []).find((r) => r.id === b.id);
    const excluded = BC.isBalanceExcluded(b);
    const live = Number(b.live_receiving) === 1;
    const full = liveBanks().length >= LIVE_MAX;
    const disabled = liveSaving || (full && !live);
    const bankLabel = bankBranchOf(b) || "未命名渠道";
    const accountName = String(b.account_name || "").trim();
    // PAPUA 2026-11-18 取消渠道类型（人头 / 幽灵 / PG），这里不再挂类型标。
    const tags = (live ? '<span class="bk-flag bk-flag-live">实时收款</span>' : "")
      + (BC.alertThresholdReached(b, dailyReport) ? '<span class="bk-flag bk-flag-alert" title="余额已达报警阈值">⚠️</span>' : "");
    const liveTitle = disabled && !live && !liveSaving ? tr("最多选 3 个") : tr("实时收款");
    const metric = (label, value, cls) => `<div class="bk-mini${cls ? ` ${cls}` : ""}"><span>${label}</span><strong translate="no">${value}</strong></div>`;
    return `<article class="bk-bank-row${live ? " is-live" : ""}" data-id="${b.id}" role="listitem" tabindex="0" title="${esc(tr("点击查看这个渠道的交易记录"))}">
<label class="bk-col-live${disabled ? " is-disabled" : ""}" title="${esc(liveTitle)}"><input type="checkbox" class="bk-live-chk" data-id="${b.id}" aria-label="${esc(liveTitle)}"${live ? " checked" : ""}${disabled ? " disabled" : ""}></label>
<div class="bk-col-channel"><div class="bk-channel-tags">${tags}</div><div class="bk-channel-text"><strong translate="no">${esc(bankLabel)}</strong>${accountName ? `<span translate="no">${esc(accountName)}</span>` : ""}</div></div>
<div class="bk-col-limit">${limitHtml(b)}</div>
<div class="bk-col-metrics${excluded ? " is-excluded" : ""}"${excluded ? ` title="${esc(tr("不计入总余额"))}"` : ""}>${metric("BALANCE", fmt(BC.bankDisplayBalance(b, dailyReport)), excluded ? "bk-balance-excluded" : "")}${metric("COUNT", fmtMetric(Number(stats?.tx_count ?? 0)))}${metric("OUTFLOW", fmt(Math.abs(Number(stats?.total_outflow ?? 0))), "bk-mini-out")}</div>
</article>`;
  }
  function renderBankList() {
    const box = document.getElementById("bk-banklist");
    if (!box) return;
    const list = usableBanks();
    const live = liveBanks();
    const head = `<div class="bk-banklist-head"><span class="bk-banklist-title"><strong>运营中</strong><b translate="no">${list.length}</b><span>个渠道</span></span>`
      + `<span class="bk-banklist-live"><span>实时收款</span> <b translate="no">${live.length} / ${LIVE_MAX}</b></span>`
      + `<a class="bk-banklist-all" href="${RECORDS_URL}">交易记录 →</a></div>`;
    const body = list.length
      ? `<div class="bk-channel-list" role="list"><div class="bk-channel-list-head" aria-hidden="true"><span>收款</span><span>BANK BRANCH / NAME</span><span>余额 / 上限</span><span>BALANCE / COUNT / OUTFLOW</span></div>`
        + list.map((b) => bankListRowHtml(b)).join("")
        + "</div>"
        // TOTAL BALANCE：照 Excel 放在渠道列表最底下（2026-11-10 取代顶上的四个 KPI 卡片）。
        // 口径同后端 total_balance：只合计运营中、非 PG 的户，与 BALANCE 列同一天同一口径。
        + `<div class="bk-banklist-total" title="${esc(tr("只合计运营中、非 PG 渠道"))}"><span>TOTAL BALANCE</span><strong translate="no">${fmt(totalBalance())}</strong></div>`
      : '<div class="bk-banklist-empty">暂无运营渠道</div>';
    box.innerHTML = head + `<div class="bk-banklist-body" id="bk-banklist-body">${body}</div>`;
  }
  function openBankRecords(id) {
    location.href = `${RECORDS_URL}?bank=${encodeURIComponent(id)}`;
  }
  function bindBankList() {
    const box = document.getElementById("bk-banklist");
    if (!box || box.dataset.bound === "1") return;
    box.dataset.bound = "1";
    box.addEventListener("change", (e) => {
      const chk = e.target.closest(".bk-live-chk");
      if (!chk) return;
      const id = Number(chk.dataset.id);
      const ids = liveBanks().map((b) => b.id).filter((x) => x !== id);
      if (chk.checked) ids.push(id);
      saveLiveReceiving(ids);
    });
    box.addEventListener("click", (e) => {
      if (e.target.closest("input, label, button, a")) return;
      const row = e.target.closest(".bk-bank-row[data-id]");
      if (row) openBankRecords(Number(row.dataset.id));
    });
    box.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      const row = e.target.closest?.(".bk-bank-row[data-id]");
      if (!row || e.target !== row) return;
      e.preventDefault();
      openBankRecords(Number(row.dataset.id));
    });
  }
  // 待处理平台单：先画一批，「显示更多」往后追加，不重画已有的行（员工填了一半的不丢）。
  // 搜索与类型筛选规则见 pending-filter.js（有测试）。2026-11-06 员工演练：400+ 行一次全画、
  // 没有搜索和分页。
  // 2026-12-02 起左右两栏（CONTEXT.md「接单区分栏」）：左 DEPOSIT、右 WITHDRAW，每栏各自一份视图、
  // 各自「显示更多」。别的类型（理论上没有）归到 DEPOSIT 栏，免得一张单哪里都不显示。
  const PENDING_TYPES = ["DEPOSIT", "WITHDRAW"];
  let pendingTxAll = [];
  let pendingTxView = { DEPOSIT: [], WITHDRAW: [] };
  let pendingTxShown = { DEPOSIT: 0, WITHDRAW: 0 };
  function pendingColumnOf(r) {
    return String(r?.tx_type || "").toUpperCase() === "WITHDRAW" ? "WITHDRAW" : "DEPOSIT";
  }
  function pendingRowsBody(type) {
    return document.querySelector(`#pending-tx-panel .pending-rows[data-type="${type}"]`);
  }
  function pendingRowsOfType(type) {
    return pendingTxAll.filter((r) => pendingColumnOf(r) === type);
  }
  function pendingViewFor(type) {
    const q = document.getElementById("pending-search")?.value || "";
    return window.filterPendingRows(pendingRowsOfType(type), { q });
  }
  // 每笔转账手续费（公司设置，GET /pending-tx 带回来）。提现行「实际转出 = 金额 + 手续费」与余额够不够都用它。
  let transferFee = 0;
  // 拆分调钱 · 分批付（CONTEXT.md「拆分调钱」）：付过一部分的单只剩「拆分」，金额格下面显示已付 / 还差，
  // 入账时间默认现在（补付记在付钱那天），「跳过」换成「按已付结单」。
  function pendingPaidOf(r) {
    return r.tx_type === "WITHDRAW" ? Number(r.paid_amount || 0) : 0;
  }
  function pendingRemainingOf(r) {
    return r.remaining_amount != null ? Number(r.remaining_amount) : Number(r.amount || 0);
  }
  // 平台待审单直连（server/lib/platformPending.js）：平台上还没审 / 已驳回 / 已取消的单在类型下面挂一个小标。
  // 已完成（含老数据的空串）不挂——那是原来的样子。
  const PLATFORM_BADGES = {
    // 文案刻意中性：直连关着时这里审批会被拦下（要先去盘方后台审），开着时会先同步到平台。
    PENDING: { text: "平台待审", tone: "warn", title: "盘方后台还没审这张单" },
    PROCESSING: { text: "平台处理中", tone: "warn", title: "盘方后台有人点开了这张单，还没有结果" },
    REJECTED: { text: "平台已驳回", tone: "bad", title: "盘方已驳回这张单，不能审批" },
    CANCELLED: { text: "平台已取消", tone: "bad", title: "这张单在盘方已取消，不能审批" },
  };
  function platformBadgeHtml(status) {
    const b = PLATFORM_BADGES[String(status || "").toUpperCase()];
    return `<span class="pend-platform${b ? ` pend-platform-${b.tone}` : ""}"${b ? ` title="${esc(b.title)}"` : " hidden"}>${b ? esc(b.text) : ""}</span>`;
  }
  // 客户付款单据（server/lib/pendingReceipt.js）：<img src> 带不了 X-Company-Id 头，CSP 也不放行盘方 CDN，
  // 所以用 fetch + companyHeaders() 打服务端代取接口，拿回来做成 blob: 显示。按单号缓存，
  // 后台增量刷新、重画同一张单都不重取；单子离开接单区时释放。
  const receiptCache = new Map(); // tx_id -> { src: string, promise: Promise<string> }
  function receiptThumbHtml(r) {
    const has = Boolean(String(r.attachment_url || "").trim());
    if (!has && r.tx_type === "DEPOSIT") {
      // 充值必须有单据（CONTEXT.md「单据 REF」）：没图只能 REDEP 或驳回，同步拿到图后自动解锁。
      return '<div class="pend-receipt is-none is-missing" title="充值必须有单据：没有真钱进来请选 REDEP，否则等客户补单据或驳回"><span>缺单据</span></div>';
    }
    if (!has) return '<div class="pend-receipt is-none" title="客户还没有上传单据"><span>无单据</span></div>';
    return `<button type="button" class="pend-receipt is-loading" title="查看单据大图" aria-label="查看客户付款单据"><img alt="" hidden><span>加载中…</span></button>`;
  }
  // 单据 REF（server/lib/slipRef.js）：只有充值单有。填完（change）就存草稿，审批时随请求一起发。
  // 单据 OCR（server/services/slipOcr.js）在后台把 REF 填成建议值（slip_ref_source = ocr），
  // 读出的金额 / 收款账号拿来和这张单比。提示一条一个小标，最严重的决定输入框要不要标红。
  const OCR_LOW_CONFIDENCE = 85; // 与 server/lib/slipOcr.js 的 LOW_CONFIDENCE 一致
  const centsOf = (v) => Math.round(Number(v || 0) * 100);
  const digitsOf = (v) => String(v || "").replace(/\D/g, "");
  function pendingRowData(tr) {
    return pendingTxAll.find((r) => String(r.tx_id) === tr.dataset.txid) || null;
  }
  // 服务端识别队列在不在跑（GET /pending-tx 的 ocr_running）：关掉了 / 引擎起不来时不挂「识别中」，
  // 否则那个小标会永远挂着。
  let slipOcrRunning = false;
  // 这张充值单的当前单据还没识别完（还在队里，或失败了还会重试）。
  function slipOcrPending(flags) {
    if (!slipOcrRunning || !flags || flags.tx_type !== "DEPOSIT") return false;
    const url = String(flags.attachment_url || "").trim();
    if (!url) return false;
    if (String(flags.ocr_attachment_url || "") !== url) return true;
    return flags.ocr_status === "failed" && Number(flags.ocr_attempts) < 3;
  }
  // 单据 OCR 读出的金额 / 收款账号 和这一行对不对得上。审批前的二次确认与 REF 下面的小标共用这一份。
  //   amount         单据金额 ≠ 平台单金额
  //   account        单据收款账号 ≠ BANK 下拉所选户口的账号（户口没登记账号时不判）
  //   accountMatched 两者对得上
  function slipMismatches(tr, flags) {
    const out = { amount: false, account: false, accountMatched: false };
    if (!flags) return out;
    if (flags.ocr_amount && centsOf(flags.ocr_amount) !== centsOf(flags.amount)) out.amount = true;
    const bankSel = tr?.querySelector("select.pend-bank-deposit");
    const bank = bankSel ? bankRows.find((b) => String(b.id) === bankSel.value) : null;
    if (flags.ocr_account && bank && digitsOf(bank.account_number)) {
      if (window.sameSlipAccount(bank.account_number, flags.ocr_account)) out.accountMatched = true;
      else out.account = true;
    }
    return out;
  }
  function refNoteParts(tr, flags, error) {
    const chips = [];
    const chip = (tone, html) => chips.push({ tone, html });
    const value = tr?.querySelector(".pend-ref-input")?.value.trim() ?? "";
    // 服务端拦下的原因和「REF 已入账过」说的是同一件事时只留一条（真盘方演练：两条红字叠在一起）。
    const usedTx = flags?.slip_ref_used_tx ? String(flags.slip_ref_used_tx) : "";
    if (error && !(usedTx && error.includes(usedTx))) chip("bad", `<span>${esc(error)}</span>`);
    if (usedTx) chip("bad", `<span>REF 已入账过</span> <b translate="no">${esc(usedTx)}</b>`);
    if (flags?.slip_ref_dup_tx) chip("warn", `<span>同 REF 待审单</span> <b translate="no">${esc(flags.slip_ref_dup_tx)}</b>`);
    // 进账登记（CONTEXT.md「进账登记」）：配到了说钱在哪个户口；没配到只提醒，照样可以人工审批。
    if (flags?.tx_type === "DEPOSIT" && flags.slip_ref && !usedTx && value.toUpperCase().replace(/[\s\-/]+/g, "") === flags.slip_ref) {
      const claim = flags.slip_claim;
      if (claim?.problem === "duplicate") chip("bad", "<span>这个 REF 登记了两条进账，请先到交易记录删掉多余的一条</span>");
      else if (claim?.problem === "amount") {
        chip("bad", `<span>银行实收</span> <b translate="no">${esc(Number(claim.amount).toFixed(2))} ≠ ${esc(Number(flags.amount).toFixed(2))}</b> <span>登记错了请先改登记</span>`);
      } else if (claim) chip("info", `<span>已到账</span> <b translate="no">${esc(claim.bank_acc)}</b>`);
      else if (flags.wallet_claims?.length) {
        const picked = tr.querySelector(".pend-wallet-pick")?.value;
        const wallet = flags.wallet_claims.find((c) => String(c.ledger_id) === picked);
        if (wallet) {
          chip("info", `<span>钱包进账，已到账</span> <b translate="no">${esc(wallet.bank_acc)}</b>`);
          if (wallet.shared_tx) chip("warn", `<span>另一张单也对得上这笔，请核对</span> <b translate="no">${esc(wallet.shared_tx)}</b>`);
        } else if (picked === "0") chip("warn", "<span>没有选登记的进账，审批会另记一笔</span>");
        else chip("warn", "<span>有登记的钱包进账对得上，请选是哪一笔</span>");
      } else if (flags.bank_ins_used) chip("warn", "<span>库里没有这笔，可能未到账</span>");
    }
    if (flags?.auto_claim_error) chip("warn", `<span>自动审批失败，请人工处理</span> <span>${esc(flags.auto_claim_error)}</span>`);
    if (flags) {
      if (flags.slip_ref_source === "ocr" && flags.slip_ref && value === flags.slip_ref) {
        chip("info", "<span>自动识别</span>");
        const conf = Number(flags.ocr_ref_conf);
        if (conf >= 0 && conf < OCR_LOW_CONFIDENCE) chip("warn", "<span>识别不清，请对照单据核对</span>");
      } else if (flags.ocr_ref && value && value.toUpperCase().replace(/[\s\-/]+/g, "") !== flags.ocr_ref) {
        // 员工手填的和单据上认出来的不一样：可能抄错，也可能 OCR 错，提醒对一眼。
        chip("warn", `<span>与单据识别不同</span> <b translate="no">${esc(flags.ocr_ref)}</b>`);
      } else if (flags.ocr_status === "done" && !flags.ocr_ref && !value) {
        chip("warn", "<span>没认出 REF，请对照单据手填</span>");
      } else if (flags.ocr_status === "failed" && Number(flags.ocr_attempts) >= 3 && !value) {
        chip("warn", "<span>自动识别失败，请手填</span>");
      } else if (!value && slipOcrPending(flags)) {
        // 单据刚进来、还在识别队列里：提示等几秒，免得员工手打一遍（手填的 OCR 就不再覆盖）。
        chip("info", "<span>单据识别中…</span>");
      }
      // 对不上只是「请人看一眼」（审批时会再确认），用琥珀；红色留给拦住审批的错误（DESIGN.md「钱有方向」）。
      if (slipMismatches(tr, flags).amount) {
        chip("warn",`<span>金额不符 · 单据</span> <b translate="no">PGK${esc(flags.ocr_amount)}</b>`);
      }
      const mismatch = slipMismatches(tr, flags);
      if (mismatch.account) {
        chip("warn", `<span>收款户不符 · 单据</span> <b translate="no">BSP ${esc(flags.ocr_account)}</b>`);
      } else if (mismatch.accountMatched) {
        chip("info", "<span>收款户与单据一致</span>");
      }
    }
    const tone = chips.some((c) => c.tone === "bad") ? "bad" : chips.some((c) => c.tone === "warn") ? "warn" : chips.length ? "info" : "";
    const html = chips.map((c) => `<span class="pend-ref-chip" data-tone="${c.tone}">${c.html}</span>`).join("");
    return { html, tone };
  }
  function pendingRefHtml(r) {
    // 充值：单据 REF，进银行必填、查重。提现：我方付款回执 REF，选填、不查重（CONTEXT.md「单据 REF」）。
    if (r.tx_type !== "DEPOSIT" && r.tx_type !== "WITHDRAW") return "";
    const hint = r.tx_type === "DEPOSIT" ? "单据 REF" : "回执 REF（选填）";
    // 提示由 bindPendingTxRow 画（要看 BANK 下拉选了哪个户口）。
    // 输入框不挂 translate="no"：引擎只译 placeholder / title / aria-label、绝不碰 value（I18N_ATTRS），
    // 挂了反而让「单据 REF」「回执 REF（选填）」在 EN 下留中文。
    return `<label class="pend-ref"><span class="pend-ref-label">REF</span><input class="pend-ref-input mono" type="text" value="${esc(r.slip_ref || "")}" autocomplete="off" spellcheck="false" maxlength="60" placeholder="${hint}" aria-label="${hint}"></label><span class="pend-ref-note" role="status" aria-live="polite"></span>`
      + (r.tx_type === "DEPOSIT" ? '<label class="pend-wallet" hidden><span class="pend-ref-label">钱包进账</span><select class="pend-wallet-pick"></select></label>' : "");
  }
  // error 不传就用这一行钉住的那条（tr.dataset.refError）：审批 / 存草稿被拦的原因要一直挂着，
  // 不能被下一轮后台刷新冲掉——冲掉时行高一缩一涨，就是演练里看到的「单子在跳」。改了 REF 才清。
  function renderPendingRefNote(tr, flags = pendingRowData(tr), error) {
    if (error === undefined) error = tr.dataset.refError || "";
    else if (error) tr.dataset.refError = error;
    else delete tr.dataset.refError;
    const notes = [tr.querySelector(".pend-ref-note")];
    if (receiptViewerRow === tr) notes.push(document.querySelector(".receipt-viewer-ref-note"));
    syncWalletPick(tr, flags);
    syncClaimLock(tr, flags); // 先锁户口，提示里的「收款户与单据一致」要看锁完之后的户
    const { html, tone } = refNoteParts(tr, flags, error);
    for (const note of notes) {
      if (!note) continue;
      note.innerHTML = html;
      note.dataset.tone = tone;
    }
    const input = tr.querySelector(".pend-ref-input");
    input?.classList.toggle("is-invalid", Boolean(error) || Boolean(flags?.slip_ref_used_tx));
  }
  function savePendingRef(tr) {
    const input = tr.querySelector(".pend-ref-input");
    if (!input) return Promise.resolve();
    const raw = input.value;
    if (raw === (tr.dataset.savedRef ?? "")) return Promise.resolve();
    tr.dataset.savedRef = raw;
    return api(`/api/banks/pending-tx/${encodeURIComponent(tr.dataset.txid)}/slip-ref`, {
      method: "PUT",
      body: JSON.stringify({ slip_ref: raw }),
    }).then((res) => {
      const row = res?.row || {};
      tr.dataset.savedRef = row.slip_ref || "";
      // 服务端规范化过（转大写、去空格 / 连字符）：员工还在改时别抢他的光标。
      if (document.activeElement !== input && input.value === raw) input.value = row.slip_ref || "";
      // 列表里那一份跟着换（来源变成 manual、同 REF 提示重算），后台刷新前提示也是新的。
      const cached = pendingRowData(tr);
      if (cached) Object.assign(cached, row);
      syncReceiptViewerRef(tr);
      renderPendingRefNote(tr, cached || row, ""); // 存成功：之前钉住的报错作废
    }).catch((err) => {
      delete tr.dataset.savedRef;
      renderPendingRefNote(tr, pendingRowData(tr), err.message || "REF 保存失败");
    });
  }
  // 充值单 MODE = 本户（进银行）时必须有单据；没图就锁审批。REDEP 不要单据。
  function updateDepositSlipGate(tr) {
    if (!tr.querySelector(".pend-ref-input")) return;
    const mode = tr.querySelector(".pend-mode")?.value || "bank";
    if (tr.dataset.txType === "WITHDRAW") {
      // 提现没有单据闸；REF 选填，只有 REDEP（没有真钱出去）不记。
      tr.querySelector(".pend-ref")?.toggleAttribute("hidden", mode === "redeposit");
      return;
    }
    const noSlip = mode === "bank" && !String(tr.dataset.receipt || "").trim();
    // 登记的进账金额不同 / 登记了两条：服务端一定 409，直接锁住（原因写在 REF 下面）。
    const claimProblem = mode === "bank" ? claimOf(tr, pendingRowData(tr))?.problem || "" : "";
    // 钱包单对得上登记却没说是哪一笔：服务端一样 409。
    const needsPick = mode === "bank" && walletClaimsOf(tr, pendingRowData(tr)).length > 0 && !tr.querySelector(".pend-wallet-pick")?.value;
    const blocked = noSlip || Boolean(claimProblem) || needsPick;
    const approve = tr.querySelector(".pend-approve");
    if (approve && !tr.classList.contains("pend-row-gone")) {
      approve.disabled = blocked;
      approve.title = noSlip
        ? "充值必须有单据：没有真钱进来请选 REDEP，否则等客户补单据或驳回"
        : claimProblem ? "银行进账登记和这张单对不上，请先改对登记"
          : needsPick ? "请先选是哪一笔钱包进账" : "";
    }
    tr.querySelector(".pend-ref")?.toggleAttribute("hidden", mode !== "bank");
  }
  // 缩略图同时最多取 RECEIPT_PARALLEL 张（2026-12-26 高峰压测）：积压几百张时一口气全发出去，会把浏览器到服务器的
  // 连接占满，来单列表和审批反而排在图片后面。点开大图的那张插队到最前。
  const RECEIPT_PARALLEL = 4;
  const receiptWaiting = [];
  let receiptActive = 0;
  function receiptSlot(key) {
    return new Promise((resolve) => {
      receiptWaiting.push({ key, resolve });
      pumpReceipts();
    });
  }
  function pumpReceipts() {
    while (receiptActive < RECEIPT_PARALLEL && receiptWaiting.length) {
      receiptActive += 1;
      receiptWaiting.shift().resolve();
    }
  }
  function receiptFirst(txId) {
    const i = receiptWaiting.findIndex((w) => w.key === String(txId));
    if (i > 0) receiptWaiting.unshift(...receiptWaiting.splice(i, 1));
  }
  function receiptSrc(txId) {
    const key = String(txId);
    const hit = receiptCache.get(key);
    if (hit) return hit.promise;
    const entry = { src: "", promise: null };
    entry.promise = receiptSlot(key)
      .then(() => fetch(`/api/banks/pending-tx/${encodeURIComponent(key)}/receipt`, { headers: companyHeaders() }))
      .then(async (res) => {
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          throw new Error(data.error || `HTTP ${res.status}`);
        }
        entry.src = URL.createObjectURL(await res.blob());
        return entry.src;
      })
      .finally(() => {
        receiptActive -= 1;
        pumpReceipts();
      })
      .catch((e) => {
        receiptCache.delete(key); // 失败不缓存，点「重试」再取
        throw e;
      });
    receiptCache.set(key, entry);
    return entry.promise;
  }
  function loadReceiptThumb(tr) {
    const btn = tr.querySelector(".pend-receipt:not(.is-none)");
    if (!btn) return;
    const img = btn.querySelector("img");
    const label = btn.querySelector("span");
    btn.classList.add("is-loading");
    btn.classList.remove("is-error");
    if (label) label.textContent = "加载中…";
    receiptSrc(tr.dataset.txid).then((src) => {
      if (!btn.isConnected) return;
      img.src = src;
      img.hidden = false;
      btn.classList.remove("is-loading");
      if (label) label.textContent = "";
    }).catch((e) => {
      if (!btn.isConnected) return;
      btn.classList.remove("is-loading");
      btn.classList.add("is-error");
      btn.title = e.message || "单据加载失败"; // 服务端的原因（超时 / 不是图片 …），格子里写「加载失败 · 重试」
      if (label) label.textContent = "加载失败 · 重试";
    });
  }
  function releaseReceipts(liveIds) {
    for (const [key, entry] of receiptCache) {
      if (liveIds.has(key)) continue;
      if (entry.src) URL.revokeObjectURL(entry.src);
      receiptCache.delete(key);
    }
  }
  // 大图下面的 REF 框和这一行的 REF 框是同一个值：在大图这边打字写回行里（行标脏、照常存草稿）。
  let receiptViewerRow = null;
  function syncReceiptViewerRef(tr) {
    if (receiptViewerRow !== tr) return;
    const viewerInput = document.getElementById("receipt-viewer-ref-input");
    const rowInput = tr.querySelector(".pend-ref-input");
    if (viewerInput && rowInput && document.activeElement !== viewerInput) viewerInput.value = rowInput.value;
  }
  function openReceiptViewer(tr) {
    const overlay = document.getElementById("receipt-viewer");
    if (!overlay) return;
    const img = overlay.querySelector(".receipt-viewer-img");
    const meta = overlay.querySelector(".receipt-viewer-meta");
    const open = overlay.querySelector(".receipt-viewer-open");
    const user = tr.querySelector(".pend-user")?.textContent.trim() || "";
    const amt = tr.querySelector(".pend-amt-value")?.textContent.trim() || "";
    if (meta) meta.textContent = [tr.dataset.txid, user, amt].filter(Boolean).join(" · ");
    overlay.classList.remove("is-zoomed");
    img.removeAttribute("src");
    open.removeAttribute("href");
    receiptViewerRow = tr;
    const refBox = overlay.querySelector(".receipt-viewer-ref");
    const rowRef = tr.querySelector(".pend-ref-input");
    const refEditable = Boolean(rowRef) && !rowRef.disabled && !tr.querySelector(".pend-ref")?.hidden;
    if (refBox) refBox.hidden = !refEditable;
    const viewerNote = overlay.querySelector(".receipt-viewer-ref-note");
    if (viewerNote) {
      const rowNote = tr.querySelector(".pend-ref-note");
      viewerNote.innerHTML = rowNote ? rowNote.innerHTML : "";
      viewerNote.dataset.tone = rowNote?.dataset.tone || "";
    }
    overlay.classList.add("show");
    if (refEditable) {
      const viewerInput = document.getElementById("receipt-viewer-ref-input");
      viewerInput.value = rowRef.value;
      viewerInput.focus();
    } else {
      overlay.querySelector(".receipt-viewer-close")?.focus();
    }
    receiptSrc(tr.dataset.txid).then((src) => {
      img.src = src;
      open.href = src;
    }).catch((e) => {
      if (meta) meta.textContent = `${tr.dataset.txid} · ${e.message || "单据加载失败"}`;
    });
  }
  function setupReceiptViewer() {
    const overlay = document.getElementById("receipt-viewer");
    if (!overlay || overlay.dataset.bound) return;
    overlay.dataset.bound = "1";
    const viewerRef = document.getElementById("receipt-viewer-ref-input");
    const close = () => {
      // 关大图时把没提交的 REF 存掉（等同在行里填完离开输入框）。
      if (receiptViewerRow?.isConnected) savePendingRef(receiptViewerRow);
      receiptViewerRow = null;
      overlay.classList.remove("show");
    };
    viewerRef?.addEventListener("input", () => {
      const rowInput = receiptViewerRow?.querySelector(".pend-ref-input");
      if (!rowInput) return;
      rowInput.value = viewerRef.value;
      receiptViewerRow.dataset.dirty = "1";
      delete receiptViewerRow.dataset.refError; // 改了 REF，之前被拦的原因作废
    });
    viewerRef?.addEventListener("change", () => {
      if (receiptViewerRow?.isConnected) savePendingRef(receiptViewerRow);
    });
    viewerRef?.addEventListener("keydown", (e) => {
      if (e.key === "Enter") close();
    });
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay || e.target.closest(".receipt-viewer-close")) close();
      else if (e.target.closest(".receipt-viewer-img")) overlay.classList.toggle("is-zoomed");
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && overlay.classList.contains("show")) close();
    });
    document.getElementById("pending-tx-panel")?.addEventListener("click", (e) => {
      const btn = e.target.closest(".pend-receipt:not(.is-none)");
      if (!btn) return;
      const tr = btn.closest("tr[data-txid]");
      if (!tr) return;
      if (btn.classList.contains("is-error")) loadReceiptThumb(tr);
      else if (btn.classList.contains("is-loading")) receiptFirst(tr.dataset.txid); // 还在排队：点了就先取这一张
      else openReceiptViewer(tr);
    });
  }
  // ---- 提现付款回单（server/lib/payoutSlips.js，CONTEXT.md「提现回单」）--------------------------
  // PAPUA 提现不再进 JK 后台：回单随审批那一次回写发给 JK（slip[]），审完补不了，所以要回写盘方的提现
  // （行上 data-slip-required，服务端列表给的 payout_slip_required）**必须**附 1～5 张；REDEP 不要。
  // 图只放在这一行的内存里（WeakMap），不进 localStorage、不上我们自己的服务器存档。服务端才是闸。
  const PAYOUT_SLIP_MAX = 5;
  const PAYOUT_SLIP_MAX_BYTES = 10 * 1024 * 1024;
  const PAYOUT_SLIP_ACCEPT = "image/jpeg,image/png,image/webp,image/gif,image/bmp";
  const payoutSlipFiles = new WeakMap();
  // 文案里的「5」写死、不插变量：插了变量整句就不是字典 key，i18n 翻不了（i18n-coverage 会拦）。
  const PAYOUT_SLIP_HINT = "附上付款回单（1～5 张），审批时一起发给 JK";
  function payoutSlipsNeeded(tr) {
    return Boolean(tr && tr.dataset.slipRequired === "1" && (tr.querySelector(".pend-mode")?.value || "bank") !== "redeposit");
  }
  function payoutSlipsOf(tr) {
    return payoutSlipFiles.get(tr) || [];
  }
  // 选图入口只剩下面的缩略图条（2026-12-08 用户要求：操作格里「回单 0/5」按钮去掉）。
  function syncPayoutSlipPick(tr) {
    renderPayoutSlipStrip(tr);
  }

  // ---- 回单缩略图条 + 识别 REF（2026-12-08 用户要求）--------------------------------------------
  // 提现行第二行 REF 右边那块空位：选好的回单一张张排开（点开看大图、× 单张删、＋ 再加，最多 5 张），
  // 也能把图拖进来或 Ctrl+V 粘贴。每张新图发到 POST /pending-tx/:txId/payout-slip-ocr 识别一次（服务端只在
  // 内存里认、不存图），认出的 REF 填进「回执 REF」——只在框是空的、或框里本来就是回单认出来的值时才填，
  // 员工手改过的绝不覆盖。回单上读出的金额和这张单对不上时挂红字提醒，不拦审批。
  const payoutSlipInfo = new WeakMap(); // File → { url, ocr: Promise, result, failed }
  function payoutSlipInfoOf(file) {
    let info = payoutSlipInfo.get(file);
    if (!info) {
      info = { url: URL.createObjectURL(file), ocr: null, result: null, failed: false };
      payoutSlipInfo.set(file, info);
    }
    return info;
  }
  function payoutSlipStripHtml() {
    return `<div class="pend-slip-strip" hidden>`
      + `<input type="file" class="pend-slip-input" accept="${PAYOUT_SLIP_ACCEPT}" multiple hidden>`
      + `<div class="pend-slip-thumbs"></div>`
      + `<button type="button" class="pend-slip-add"><span class="pend-slip-add-plus" aria-hidden="true">+</span> <span class="pend-slip-add-text">添加付款回单</span></button>`
      + `<span class="pend-slip-status" role="status" aria-live="polite"></span></div>`;
  }
  function renderPayoutSlipStrip(tr) {
    const strip = tr?.querySelector(".pend-slip-strip");
    if (!strip) return;
    const needed = payoutSlipsNeeded(tr);
    const files = payoutSlipsOf(tr);
    strip.hidden = !needed;
    strip.classList.toggle("is-empty", !files.length);
    if (files.length) strip.classList.remove("is-missing");
    strip.querySelector(".pend-slip-thumbs").innerHTML = files.map((f, i) => {
      const info = payoutSlipInfoOf(f);
      const state = info.failed ? " is-failed" : info.result ? "" : " is-reading";
      return `<span class="pend-slip-thumb${state}"><a href="${esc(info.url)}" target="_blank" rel="noopener" title="${esc(f.name)}"><img src="${esc(info.url)}" alt="" translate="no"></a>`
        + `<button type="button" class="pend-slip-del" data-i="${i}" aria-label="删除这张回单" title="删除这张回单">×</button></span>`;
    }).join("");
    const add = strip.querySelector(".pend-slip-add");
    add.hidden = files.length >= PAYOUT_SLIP_MAX;
    const addText = strip.querySelector(".pend-slip-add-text");
    if (addText) addText.textContent = files.length ? "回单" : "添加付款回单";
    add.title = files.length ? PAYOUT_SLIP_HINT : "点这里选图，也可以把图拖进来或 Ctrl+V 粘贴";
    renderPayoutSlipStatus(tr);
  }
  function renderPayoutSlipStatus(tr) {
    const status = tr.querySelector(".pend-slip-status");
    if (!status) return;
    const infos = payoutSlipsOf(tr).map(payoutSlipInfoOf);
    const parts = [];
    const ref = tr.querySelector(".pend-ref-input")?.value.trim() || "";
    const hit = infos.find((i) => i.result?.ref)?.result;
    if (infos.some((i) => i.ocr && !i.result && !i.failed)) parts.push(`<span data-tone="info">回单识别中…</span>`);
    else if (hit && ref && ref === tr.dataset.refFromSlip) parts.push(`<span data-tone="info">已从回单填入 REF</span>`);
    else if (hit && ref && ref.toUpperCase().replace(/[\s\-/]+/g, "") !== hit.ref) {
      parts.push(`<span data-tone="warn"><span>与回单识别不同</span> <b translate="no">${esc(hit.ref)}</b></span>`);
    } else if (!hit && infos.some((i) => i.result) && !ref) parts.push(`<span data-tone="warn">回单上没认出 REF，请手填</span>`);
    // 金额：只在本户、没付过钱时比（拆分 / 已付一部分时一张回单本来就只是其中一批）。
    const mode = tr.querySelector(".pend-mode")?.value || "bank";
    const want = Math.round(Number(tr.dataset.pendingAmount || 0) * 100);
    const off = mode === "bank" && Number(tr.dataset.paid || 0) === 0
      ? infos.map((i) => i.result?.amount).find((a) => a && Math.round(Number(a) * 100) !== want)
      : "";
    if (off) parts.push(`<span data-tone="warn"><span>金额不符 · 回单</span> <b translate="no">PGK${esc(off)}</b></span>`);
    status.innerHTML = parts.join(" ");
  }
  function ocrPayoutSlip(tr, file) {
    const info = payoutSlipInfoOf(file);
    if (info.ocr) return info.ocr;
    const form = new FormData();
    form.append("slip", file, file.name);
    info.ocr = fetch(`/api/banks/pending-tx/${encodeURIComponent(tr.dataset.txid)}/payout-slip-ocr`, {
      method: "POST",
      headers: companyHeaders(),
      body: form,
    })
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
        info.result = { ref: String(data.ref || ""), amount: String(data.amount || "") };
      })
      .catch(() => {
        info.failed = true; // 识别不了（没开 OCR / 引擎冷却 / 网络）：不打扰，REF 照旧手填
      })
      .finally(() => {
        if (payoutSlipsOf(tr).includes(file)) renderPayoutSlipStrip(tr);
      });
    return info.ocr;
  }
  // 按回单顺序取第一张认出 REF 的，填进回执 REF（框空着、或本来就是回单填的才动），填了照常存草稿。
  function applyRefFromPayoutSlips(tr) {
    const input = tr.querySelector(".pend-ref-input");
    if (!input || !tr.isConnected) return;
    const current = input.value.trim();
    const fromSlip = tr.dataset.refFromSlip || "";
    if (current && current !== fromSlip) return renderPayoutSlipStatus(tr);
    const hit = payoutSlipsOf(tr).map((f) => payoutSlipInfoOf(f).result).find((r) => r && r.ref);
    const next = hit ? hit.ref : fromSlip && current === fromSlip ? "" : current;
    if (next !== current) {
      input.value = next;
      if (next) tr.dataset.refFromSlip = next;
      else delete tr.dataset.refFromSlip;
      tr.dataset.dirty = "1";
      syncReceiptViewerRef(tr);
      savePendingRef(tr);
    }
    renderPayoutSlipStatus(tr);
  }
  function refreshPayoutSlipOcr(tr) {
    const files = payoutSlipsOf(tr);
    Promise.all(files.map((f) => ocrPayoutSlip(tr, f))).then(() => {
      // 识别期间员工又删 / 加了图：以最新那组为准（新加的那组会自己再跑一遍）。
      if (payoutSlipsOf(tr) === files) applyRefFromPayoutSlips(tr);
    });
    renderPayoutSlipStrip(tr);
  }
  // 加图：追加到现有的后面（最多 5 张）；不是图 / 超过 10MB 的那几张不收，其余照收。
  function addPayoutSlips(tr, list) {
    const incoming = [...(list || [])];
    if (!incoming.length || !payoutSlipsNeeded(tr)) return;
    const current = payoutSlipsOf(tr);
    const ok = [];
    let problem = "";
    for (const f of incoming) {
      if (!/^image\/(jpeg|png|webp|gif|bmp)$/i.test(f.type || "")) problem = "回单只能是 JPG / PNG / WEBP / GIF / BMP 图片";
      else if (f.size > PAYOUT_SLIP_MAX_BYTES) problem = "每张回单最多 10MB";
      else if (current.length + ok.length >= PAYOUT_SLIP_MAX) problem = "回单最多 5 张";
      else ok.push(f);
    }
    if (problem) showToast(problem, { tone: "error" });
    if (!ok.length) return;
    payoutSlipFiles.set(tr, current.concat(ok)); // 换成新数组：refreshPayoutSlipOcr 靠它认「是不是最新那组」
    tr.dataset.dirty = "1"; // 选了图的行后台刷新绝不重画（图会丢）
    syncPayoutSlipPick(tr);
    refreshPayoutSlipOcr(tr);
  }
  function removePayoutSlip(tr, index) {
    const files = payoutSlipsOf(tr).slice();
    const [gone] = files.splice(index, 1);
    if (!gone) return;
    URL.revokeObjectURL(payoutSlipInfoOf(gone).url);
    payoutSlipInfo.delete(gone);
    payoutSlipFiles.set(tr, files);
    tr.dataset.dirty = "1";
    syncPayoutSlipPick(tr);
    refreshPayoutSlipOcr(tr); // 删掉的正好是填 REF 的那张：换成下一张认出的，或清空
  }
  function bindPayoutSlipStrip(tr, slipInput) {
    const strip = tr.querySelector(".pend-slip-strip");
    if (!strip) return;
    strip.querySelector(".pend-slip-add")?.addEventListener("click", () => slipInput?.click());
    strip.addEventListener("click", (e) => {
      const del = e.target.closest(".pend-slip-del");
      if (del) removePayoutSlip(tr, Number(del.dataset.i));
    });
    strip.addEventListener("dragover", (e) => {
      if (!payoutSlipsNeeded(tr)) return;
      e.preventDefault();
      strip.classList.add("is-drag");
    });
    strip.addEventListener("dragleave", () => strip.classList.remove("is-drag"));
    strip.addEventListener("drop", (e) => {
      e.preventDefault();
      strip.classList.remove("is-drag");
      addPayoutSlips(tr, e.dataTransfer?.files);
    });
    // 在这一行里 Ctrl+V 粘贴截图：剪贴板里有图才接管，纯文字照常粘进输入框。
    tr.addEventListener("paste", (e) => {
      const files = [...(e.clipboardData?.files || [])].filter((f) => /^image\//i.test(f.type || ""));
      if (!files.length || !payoutSlipsNeeded(tr)) return;
      e.preventDefault();
      addPayoutSlips(tr, files);
    });
    // 员工手改了 REF：状态跟着变（不再说「已从回单填入」）。
    tr.querySelector(".pend-ref-input")?.addEventListener("input", () => renderPayoutSlipStatus(tr));
  }
  // 缩略图条「＋」选图：追加到现有的后面。
  function onPayoutSlipChange(tr, input) {
    const files = [...(input.files || [])];
    input.value = ""; // 同一张再选一次也要触发 change
    addPayoutSlips(tr, files);
  }
  // 审批 / 结单的请求体：要带回单时发 multipart（payload + slip[]），否则照旧 JSON。
  function pendingRequestBody(tr, body) {
    const files = payoutSlipsNeeded(tr) ? payoutSlipsOf(tr) : [];
    if (!files.length) return JSON.stringify(body);
    const form = new FormData();
    form.append("payload", JSON.stringify(body));
    files.forEach((f) => form.append("slip[]", f, f.name));
    return form;
  }
  // 要回单却没选：提示、闪一下缩略图条，焦点放到「添加付款回单」上。返回 true = 拦下了。
  function blockMissingPayoutSlips(tr) {
    if (!payoutSlipsNeeded(tr) || payoutSlipsOf(tr).length) return false;
    showToast("请先附上付款回单（1～5 张），审批后就补不了", { tone: "error" });
    const strip = tr.querySelector(".pend-slip-strip");
    if (strip) {
      strip.classList.remove("is-missing");
      void strip.offsetWidth; // 连点两次也重新闪
      strip.classList.add("is-missing");
    }
    tr.querySelector(".pend-slip-add")?.focus();
    return true;
  }
  function pendingTxRowHtml(r, defaultPendTime) {
    const isWd = r.tx_type === "WITHDRAW";
    const paid = pendingPaidOf(r);
    const partial = paid > 0;
    const remaining = pendingRemainingOf(r);
    const pendTime = partial ? defaultPendTime : timeFromSql(r.tx_time, defaultPendTime);
    const pendDate = partial ? todaySydney() : dateFromSql(r.tx_time, sheetDate || todaySydney());
    const pendMinDate = shiftDateKey(dateFromSql(r.tx_time, ""), -1);
    const pendName = ledgerNameText(r.name);
    const modeOptions = partial
      ? '<option value="split">拆分调钱</option>'
      : `<option value="bank">本户</option>${cStatusInUse() ? '<option value="help">调钱</option>' : ""}<option value="split">拆分调钱</option><option value="redeposit">REDEP</option>`;
    return `<tr data-txid="${esc(r.tx_id)}" data-tx-type="${esc(String(r.tx_type || "").toUpperCase())}" data-tx-time="${esc(r.tx_time || "")}" data-pending-amount="${esc(remaining)}" data-paid="${esc(paid)}" data-platform="${esc(String(r.platform_status || "").toUpperCase())}" data-receipt="${esc(String(r.attachment_url || "").trim())}" data-saved-ref="${esc(r.slip_ref || "")}" data-slip-required="${r.payout_slip_required ? "1" : ""}" data-reject-blocked="${r.reject_blocked ? "1" : ""}">
      <td class="pend-receipt-cell">${receiptThumbHtml(r)}</td>
      <td class="pend-main">
        <div class="pend-l1">
          <span class="pend-type"><span class="pend-type-label" translate="no">${esc(r.tx_type)}</span>${platformBadgeHtml(r.platform_status)}</span>
          <span class="pend-user" translate="no">${esc(r.username)} / ${esc(pendName)}</span>
          <span class="pend-txid mono" translate="no">${esc(r.tx_id)}</span>
          <button type="button" class="pend-remark-toggle" aria-expanded="false">备注</button>
          <span class="pend-amt"><span class="pend-amt-value">${fmt(r.amount)}</span>${partial ? `<span class="pend-paid-note"><span>已付</span> <b translate="no">${fmt(paid)}</b> · <span>还差</span> <b translate="no">${fmt(remaining)}</b></span>` : ""}</span>
        </div>
        <div class="pend-l2">
          <div class="pend-datetime"><label class="pend-date" title="调整入账日期（平台日期 ${esc(dateFromSql(r.tx_time, pendDate))}）"><span class="pend-date-label" aria-hidden="true">${esc(compactDateLabel(pendDate))}</span><input class="pend-date-input" type="date" value="${esc(pendDate)}"${pendMinDate ? ` min="${esc(pendMinDate)}"` : ""} max="${esc(todaySydney())}" aria-label="入账日期，平台原始日期 ${esc(dateFromSql(r.tx_time, pendDate))}"></label><input class="pend-time" type="time" step="60" value="${esc(pendTime)}" title="${esc(r.tx_time || "")}" aria-label="入账时间"></div>
          <div class="pend-mode-cell">${isWd
         ? `<select class="pend-mode">${modeOptions}</select>
           <div class="pend-help-summary" hidden role="status" aria-label="调钱方向和状态"><strong>IN</strong><span translate="no">${esc(statusLabel("withdraw") || "WITHDRAW")}</span></div>`
        : `<select class="pend-mode"><option value="bank">本户</option><option value="redeposit">REDEP</option></select>`}</div>
          <div class="pend-bank-cell">${isWd
         ? `<select class="pend-bank pend-bank-withdraw">${withdrawBankOptionsHtml(remaining)}</select>
           <input class="pend-cstatus" list="cstatus-datalist" data-cstatus-pick aria-label="调钱 C STATUS" placeholder="C STATUS / multiple ok" hidden>`
        : `<select class="pend-bank pend-bank-deposit">${depositBankOptionsHtml(r)}</select>`}</div>
          ${pendingRefHtml(r)}
          ${isWd ? payoutSlipStripHtml() : ""}
        </div>
        ${isWd
         ? `<div class="pend-pay-note" role="status" aria-live="polite"></div>
           <div class="pend-split-panel" hidden>
             <div class="pend-split-summary"><span>已分配 <b class="pend-split-total">0.00</b> / ${esc(fmt(remaining))}</span><span class="pend-split-remaining">剩余 ${esc(fmt(remaining))}</span></div>
             <div class="pend-split-self-label">本户自付</div>
             <div class="pend-split-columns pend-split-self-columns"><span>BANK</span><span>AMT</span><span></span></div>
             <div class="pend-split-self-rows"></div>
             <button type="button" class="btn btn-outline btn-xs pend-split-self-add">+ 加一个户口</button>
             <div class="pend-split-helper-label">协助方</div>
             <div class="pend-split-columns pend-split-helper-columns" hidden><span>C STATUS</span><span>AMT</span><span></span></div>
             <div class="pend-split-rows"></div>
             <button type="button" class="btn btn-outline btn-xs pend-split-add">+ 添加协助方</button>
             <p class="pend-split-error" role="alert" aria-live="polite"></p>
           </div>`
        : ""}
        <div class="pend-remark-cell"><input class="pend-remark" placeholder="REMARK" aria-label="REMARK"></div>
      </td>
      <td class="pend-actions">
        <button type="button" class="btn btn-success btn-xs pend-approve">审批</button>
        ${partial
          ? '<button type="button" class="btn btn-outline btn-xs pend-close-short">按已付结单</button>'
          : r.reject_blocked ? "" : PEND_REJECT_BTN}
      </td>
    </tr>`;
  }
  function bindPendingTxRow(tr) {
    tr.dataset.bound = "1";
    loadReceiptThumb(tr);
    // 员工动过这一行（日期、时间、模式、BANK、REMARK、拆分……）就标脏：后台刷新绝不重画它。
    const markDirty = () => { tr.dataset.dirty = "1"; };
    tr.addEventListener("input", markDirty);
    tr.addEventListener("change", markDirty);
    // REMARK 平时收着（CONTEXT.md「接单区分栏」），点「＋备注」才露出输入框；手机卡片上一直显示（CSS 管）。
    // 填了字的收不起来——收起来就看不到这张单会带着备注入账；所以有字时按钮直接藏起来，清空了再出现。
    const remarkToggle = tr.querySelector(".pend-remark-toggle");
    const remarkInput = tr.querySelector(".pend-remark");
    remarkToggle?.addEventListener("click", () => {
      const open = !tr.classList.contains("is-remark-open");
      tr.classList.toggle("is-remark-open", open);
      remarkToggle.setAttribute("aria-expanded", open ? "true" : "false");
      if (open) remarkInput?.focus();
    });
    remarkInput?.addEventListener("input", () => {
      if (remarkToggle) remarkToggle.hidden = Boolean(remarkInput.value.trim());
    });
    const refInput = tr.querySelector(".pend-ref-input");
    refInput?.addEventListener("change", () => savePendingRef(tr));
    refInput?.addEventListener("input", () => {
      syncReceiptViewerRef(tr);
      // 改了 OCR 填的值，「自动识别」就不再挂着；改了 REF，之前被拦的原因也作废。
      renderPendingRefNote(tr, pendingRowData(tr), "");
    });
    // 换了收款户口：重新比 OCR 读出的收款账号。
    tr.querySelector("select.pend-bank-deposit")?.addEventListener("change", () => renderPendingRefNote(tr));
    // 钱包单选了是哪一笔：锁到那笔的户口，之前被拦的原因作废。
    tr.querySelector(".pend-wallet-pick")?.addEventListener("change", () => {
      tr.querySelector(".pend-wallet").dataset.picked = "1";
      renderPendingRefNote(tr, pendingRowData(tr), "");
      updateDepositSlipGate(tr);
    });
    // 提现换了付款户口：重算「实际转出」与余额够不够。
    tr.querySelector("select.pend-bank-withdraw")?.addEventListener("change", () => updateWithdrawPayGate(tr));
    // 付款回单：缩略图条里藏着 file input，「＋」按钮点它开选图。
    const slipInput = tr.querySelector(".pend-slip-input");
    slipInput?.addEventListener("change", () => onPayoutSlipChange(tr, slipInput));
    bindPayoutSlipStrip(tr, slipInput);
    // 充值单选「其他渠道…」：这一行的下拉展开成完整列表（只这一行），让人重新选。
    const depositBank = tr.querySelector("select.pend-bank-deposit");
    depositBank?.addEventListener("change", () => {
      if (depositBank.value !== OTHER_BANKS) return;
      depositBank.innerHTML = pendingBankOptionsHtml();
      depositBank.dataset.expanded = "1";
      depositBank.focus();
      try { depositBank.showPicker?.(); } catch (_) {}
    });
    const mode = tr.querySelector(".pend-mode");
    const dateInput = tr.querySelector(".pend-date-input");
    const syncPendingDateLabel = () => {
      const date = dateInput?.value || dateFromSql(tr.dataset.txTime, sheetDate || todaySydney());
      const label = tr.querySelector(".pend-date-label");
      if (label) label.textContent = compactDateLabel(date);
      const control = tr.querySelector(".pend-date");
      if (control) {
        const problem = pendingDateProblem(tr, date);
        const { platform } = pendingDateBounds(tr);
        control.classList.toggle("is-invalid", Boolean(problem));
        control.classList.toggle("is-shifted", !problem && Boolean(platform) && date !== platform);
        control.title = problem || `调整入账日期（平台日期 ${dateFromSql(tr.dataset.txTime, date)}）`;
      }
    };
    dateInput?.addEventListener("input", syncPendingDateLabel);
    dateInput?.addEventListener("change", syncPendingDateLabel);
    // 改成今天时时间跳到现在：留着平台单的时间（如 16:55）会落成一笔未来流水，服务端会拒（员工演练发现）。
    dateInput?.addEventListener("change", () => {
      const timeInput = tr.querySelector(".pend-time");
      if (timeInput && dateInput.value === todaySydney()) timeInput.value = nowTime();
    });
    const syncHelp = () => {
      const help = mode && mode.value === "help";
      const split = mode && mode.value === "split";
      const redeposit = mode && mode.value === "redeposit";
      tr.querySelector(".pend-help-summary")?.toggleAttribute("hidden", !help);
      tr.querySelector(".pend-cstatus")?.toggleAttribute("hidden", !help);
      const bank = tr.querySelector(".pend-bank");
      if (bank) bank.hidden = help || split || redeposit;
      const splitPanel = tr.querySelector(".pend-split-panel");
      if (splitPanel) splitPanel.hidden = !split;
      if (split) {
        // 默认 1 个自付行、0 个协助方（用户定）：只用自家户口也是合法拆分，空的协助方行只会挡路。
        const selfRows = tr.querySelector(".pend-split-self-rows");
        const helperRows = tr.querySelector(".pend-split-rows");
        if (selfRows && !selfRows.children.length && !helperRows?.children.length) {
          addPendingSelfRow(tr);
        }
        updatePendingSplitState(tr);
        // 拆分只有提现有：REF 框跟着模式显示（从 REDEP 切过来时要重新露出来）。
        tr.querySelector(".pend-ref")?.toggleAttribute("hidden", false);
      } else {
        const approve = tr.querySelector(".pend-approve");
        if (approve) approve.disabled = false;
        // 切到 REDEP（没有真钱进来）就不认领，切回来再配：钱包进账那栏与户口锁跟着模式走。
        if (tr.querySelector(".pend-wallet")) renderPendingRefNote(tr);
        updateDepositSlipGate(tr);
      }
      // 本户模式才有「实际转出」；切到调钱 / 拆分 / REDEP 时收起（拆分的按钮由拆分面板管）。
      updateWithdrawPayGate(tr);
      // REDEP 不要回单，切过去就收起「回单」按钮（选好的图留着，切回来还在）。
      syncPayoutSlipPick(tr);
    };
    mode?.addEventListener("change", syncHelp);
    tr.querySelector(".pend-split-add")?.addEventListener("click", () => {
      addPendingSplitRow(tr);
      updatePendingSplitState(tr);
    });
    tr.querySelector(".pend-split-self-add")?.addEventListener("click", () => {
      addPendingSelfRow(tr)?.querySelector("select")?.focus();
      updatePendingSplitState(tr);
    });
    const selfRowsBox = tr.querySelector(".pend-split-self-rows");
    selfRowsBox?.addEventListener("input", () => updatePendingSplitState(tr));
    selfRowsBox?.addEventListener("change", () => updatePendingSplitState(tr));
    selfRowsBox?.addEventListener("click", (event) => {
      if (!event.target.closest(".pend-split-remove")) return;
      event.target.closest(".pend-split-self-row")?.remove();
      updatePendingSplitState(tr);
    });
    tr.querySelector(".pend-split-rows")?.addEventListener("input", () => updatePendingSplitState(tr));
    tr.querySelector(".pend-split-rows")?.addEventListener("click", (event) => {
      if (!event.target.closest(".pend-split-remove")) return;
      event.target.closest(".pend-split-row")?.remove();
      updatePendingSplitState(tr);
    });
    syncHelp();
    if (refInput) renderPendingRefNote(tr);
  }
  // 栏头笔数 = 这一类待审单的总数（不跟搜索走）；底下「已画 / 符合搜索」与「显示更多」各栏各管各的。
  function updatePendingMore(type) {
    const col = document.querySelector(`#pending-tx-panel .pending-col[data-type="${type}"]`);
    if (!col) return;
    const view = pendingTxView[type];
    const shown = pendingTxShown[type];
    const head = col.querySelector(".pending-col-count");
    if (head) head.textContent = String(pendingRowsOfType(type).length);
    const count = col.querySelector(".pending-more-count");
    if (count) count.textContent = view.length ? `${shown} / ${view.length}` : "";
    col.querySelector(".pending-more-btn")?.toggleAttribute("hidden", shown >= view.length);
  }
  function appendPendingTxRows(type, count) {
    const txBody = pendingRowsBody(type);
    if (!txBody) return;
    const next = pendingTxView[type].slice(pendingTxShown[type], pendingTxShown[type] + count);
    if (next.length) {
      const defaultPendTime = nowTime();
      txBody.insertAdjacentHTML("beforeend", next.map((r) => pendingTxRowHtml(r, defaultPendTime)).join(""));
      txBody.querySelectorAll("tr[data-txid]:not([data-bound])").forEach(bindPendingTxRow);
      pendingTxShown[type] += next.length;
    }
    updatePendingMore(type);
  }
  function renderPendingTx() {
    for (const type of PENDING_TYPES) {
      const txBody = pendingRowsBody(type);
      if (!txBody) continue;
      pendingTxView[type] = pendingViewFor(type);
      pendingTxShown[type] = 0;
      txBody.innerHTML = pendingTxView[type].length ? "" : pendingEmptyRowHtml(type);
      appendPendingTxRows(type, window.PENDING_PAGE_SIZE || 50);
    }
  }
  // 一栏没单时两栏照旧并排、位置不动，空的那栏只写一行（CONTEXT.md「接单区分栏」）。
  function pendingEmptyRowHtml(type) {
    return `<tr class="pending-empty-row"><td colspan="3" class="sheet-empty">${pendingRowsOfType(type).length ? "没有匹配的平台单" : "暂无待审批平台单"}</td></tr>`;
  }
  // 别人审批 / 跳过掉了一行员工正在填的单：不拿掉（填的东西还在，人能看清发生了什么），
  // 标灰、锁住，留一个「移除」。
  function markPendingRowGone(tr) {
    if (tr.classList.contains("pend-row-gone")) return;
    tr.classList.add("pend-row-gone");
    tr.querySelectorAll("input, select, button, textarea").forEach((el) => { el.disabled = true; });
    tr.querySelector(".pend-actions")?.insertAdjacentHTML("beforeend",
      '<span class="pend-gone-note">已被他人处理</span><button type="button" class="btn btn-outline btn-xs pend-dismiss">移除</button>');
  }
  // 后台刷新只做增量，与 renderPendingTx（搜索 / 类型筛选变了时的整块重画）分开：
  // 新单按服务端顺序（tx_time 升序）插到该在的位置，已被处理的单拿掉；员工动过的行
  // （data-dirty）绝不重画，被别人处理掉的只标灰。已经画出来的行一律原样保留。
  // 两栏各自增量；单据缓存按两栏合起来还在画的单释放（只看一栏会把另一栏的图放掉）。
  // 直连开着、盘方已完成的单不能驳回（服务端 reject_blocked，lib/platformPending.js 的 platformCompletedCloseProblem）。
  const PEND_REJECT_BTN = '<button type="button" class="btn btn-outline btn-xs pend-reject">驳回</button>';
  function syncPendingRejectButton(row) {
    const cell = row.querySelector(".pend-actions");
    if (!cell || cell.querySelector(".pend-close-short")) return;
    const btn = cell.querySelector(".pend-reject");
    if (row.dataset.rejectBlocked === "1") btn?.remove();
    else if (!btn) cell.insertAdjacentHTML("beforeend", PEND_REJECT_BTN);
  }
  function syncPendingTx() {
    const live = new Set(pendingTxAll.map((r) => String(r.tx_id)));
    for (const type of PENDING_TYPES) syncPendingColumn(type, live);
    releaseReceipts(new Set([...document.querySelectorAll("#pending-tx-panel tr[data-txid]")].map((row) => row.dataset.txid)));
  }
  function syncPendingColumn(type, live) {
    const txBody = pendingRowsBody(type);
    if (!txBody) return;
    pendingTxView[type] = pendingViewFor(type);
    const rendered = new Map();
    txBody.querySelectorAll("tr[data-txid]").forEach((row) => {
      const id = row.dataset.txid;
      if (live.has(id)) {
        if (!row.classList.contains("pend-row-gone")) rendered.set(id, row);
      } else if (row.dataset.dirty === "1") {
        markPendingRowGone(row);
      } else {
        row.remove();
      }
    });
    const limit = Math.max(pendingTxShown[type], window.PENDING_PAGE_SIZE || 50);
    const defaultPendTime = nowTime();
    let anchor = null;
    let shown = 0;
    for (const r of pendingTxView[type]) {
      if (shown >= limit) break;
      let row = rendered.get(String(r.tx_id));
      // 别人补付了一批（已付变了）：没动过的行按新的还差重画；动过的行不碰，多付由服务端拦。
      if (row && row.dataset.dirty !== "1" && Math.round(Number(row.dataset.paid || 0) * 100) !== Math.round(pendingPaidOf(r) * 100)) {
        row.remove();
        row = null;
      }
      if (!row) {
        const holder = document.createElement("tbody");
        holder.innerHTML = pendingTxRowHtml(r, defaultPendTime);
        row = holder.firstElementChild;
        if (anchor) anchor.after(row);
        else txBody.prepend(row);
        bindPendingTxRow(row);
      } else {
        // 平台状态变了（盘方后台审掉 / 驳回 / 取消）：只换那个小标，员工填了一半的东西一个不碰。
        const platformStatus = String(r.platform_status || "").toUpperCase();
        if ((row.dataset.platform || "") !== platformStatus) {
          row.dataset.platform = platformStatus;
          const badge = row.querySelector(".pend-platform");
          if (badge) badge.outerHTML = platformBadgeHtml(platformStatus);
        }
        // 盘方后台审成完成了（直连开着）：驳回按钮收掉；反过来（直连关掉了）再放回来。拆分付过一部分的行是「按已付结单」，不动。
        const rejectBlocked = r.reject_blocked ? "1" : "";
        if ((row.dataset.rejectBlocked || "") !== rejectBlocked) {
          row.dataset.rejectBlocked = rejectBlocked;
          syncPendingRejectButton(row);
        }
        // 要不要回单跟着服务端走（盘方后台审掉了、直连开关变了）：只切按钮，选好的图不动。
        const slipRequired = r.payout_slip_required ? "1" : "";
        if ((row.dataset.slipRequired || "") !== slipRequired) {
          row.dataset.slipRequired = slipRequired;
          syncPayoutSlipPick(row);
        }
        // 客户后补 / 换了单据：只换单据那一格（员工填了一半的不碰）。
        const receipt = String(r.attachment_url || "").trim();
        if ((row.dataset.receipt || "") !== receipt) {
          row.dataset.receipt = receipt;
          const old = receiptCache.get(String(r.tx_id));
          if (old?.src) URL.revokeObjectURL(old.src);
          receiptCache.delete(String(r.tx_id));
          // 只换缩略图，REF 框里员工填了一半的不碰。
          const thumb = row.querySelector(".pend-receipt-cell .pend-receipt");
          if (thumb) thumb.outerHTML = receiptThumbHtml(r);
          loadReceiptThumb(row);
          updateDepositSlipGate(row);
        }
        // OCR 读出了收款账号：没动过的充值行跟着预选（规则见 depositBankOptionsHtml）。要在画提示之前，
        // 「收款户不符 / 与单据一致」看的是换完之后选中的户。
        refreshDepositBankSelect(row);
        refreshWithdrawBankSelect(row);
        // 单据 REF：OCR 后台填了建议值 / 别的标签页改过，员工没动过 REF 框（值还是上次存下的）就跟着换——
        // 行里别的格动过（data-dirty）不算，那和 REF 无关。提示每轮按服务端重画。
        const refInput = row.querySelector(".pend-ref-input");
        if (refInput) {
          const serverRef = String(r.slip_ref || "");
          const untouched = refInput.value === (row.dataset.savedRef ?? "");
          if (untouched && document.activeElement !== refInput && refInput.value !== serverRef) {
            refInput.value = serverRef;
            row.dataset.savedRef = serverRef;
            syncReceiptViewerRef(row);
          }
          renderPendingRefNote(row, r);
        }
      }
      anchor = row;
      shown += 1;
    }
    pendingTxShown[type] = shown;
    const emptyRow = txBody.querySelector("tr.pending-empty-row");
    if (txBody.querySelector("tr[data-txid]")) emptyRow?.remove();
    else if (emptyRow) emptyRow.outerHTML = pendingEmptyRowHtml(type);
    else txBody.insertAdjacentHTML("beforeend", pendingEmptyRowHtml(type));
    updatePendingMore(type);
  }
  let pendingLoadRequest = 0;
  // PAPUA 接单区只有平台订单一页（2026-11-23 去掉「已跳过」：动作只剩审批 / 驳回）。
  function loadPendingPanels(opts) {
    const request = ++pendingLoadRequest;
    return api("/api/banks/pending-tx", { bg: true, ...(opts?.signal ? { signal: opts.signal } : {}) }).then((tx) => {
      if (request !== pendingLoadRequest) return;
      const txRows = tx.rows || [];
      txRows.forEach((r) => { r.bank_ins_used = Boolean(tx.bank_ins_used); });
      window.BankIns?.syncList(tx.unclaimed_sig);
      slipOcrRunning = Boolean(tx.ocr_running);
      intakeCounts = [txRows.length];
      intakeLoadedAt = Date.now();
      setPendingTabCounts(txRows.length);
      switchPendingTab("tx", { silent: true });
      pendingTxAll = txRows;
      transferFee = Number(tx.transfer_fee || 0);
      syncPendingTx();
    });
  }
  function addPendingSplitRow(tr, values = {}) {
    const container = tr?.querySelector(".pend-split-rows");
    if (!container) return null;
    const row = document.createElement("div");
    row.className = "pend-split-row";
    row.innerHTML = `<input class="pend-split-cstatus" list="cstatus-datalist" data-cstatus-pick value="${esc(values.c_status || "")}" aria-label="协助方 C STATUS" placeholder="协助方公司">
      <input class="pend-split-amount" inputmode="decimal" value="${esc(values.amount || "")}" aria-label="协助金额" placeholder="金额">
      <button type="button" class="btn btn-outline btn-xs pend-split-remove" title="删除协助方" aria-label="删除协助方">${renderIcon("x", { size: 14 })}</button>`;
    container.appendChild(row);
    renderIcons(row);
    return row;
  }

  // 自付行：本公司一个户口 + 金额，行尾显示「余额 · 付后」（CONTEXT.md「拆分调钱」）。
  function addPendingSelfRow(tr, values = {}) {
    const container = tr?.querySelector(".pend-split-self-rows");
    if (!container) return null;
    const row = document.createElement("div");
    row.className = "pend-split-self-row";
    row.innerHTML = `<select class="pend-split-self-bank" aria-label="本户自付银行账户">${bankOptionsHtml(values.bank_account_id)}</select>
      <input class="pend-split-self-amount" inputmode="decimal" value="${esc(values.amount || "")}" aria-label="本户自付金额" placeholder="0.00">
      <button type="button" class="btn btn-outline btn-xs pend-split-remove" title="删除这一行" aria-label="删除这一行">${renderIcon("x", { size: 14 })}</button>
      <div class="pend-split-bal"></div>`;
    container.appendChild(row);
    renderIcons(row); // 删除钮的 × 是 lucide 占位，插进来之后要渲染，否则是个空框
    return row;
  }

  function pendingSelfRows(tr) {
    return [...(tr?.querySelectorAll(".pend-split-self-row") || [])].map((row) => ({
      bank_account_id: row.querySelector(".pend-split-self-bank")?.value || "",
      amount: row.querySelector(".pend-split-self-amount")?.value.trim() || "",
    }));
  }

  function pendingSplitRows(tr) {
    return [...(tr?.querySelectorAll(".pend-split-row") || [])].map((row) => ({
      c_status: row.querySelector(".pend-split-cstatus")?.value.trim() || "",
      amount: row.querySelector(".pend-split-amount")?.value.trim() || "",
    }));
  }

  // 「余额」与交易页渠道列表 BALANCE 同一个数（bankDisplayBalance，与报警同口径）。
  function pendingSplitBalances() {
    const out = {};
    for (const b of usableBanks()) out[String(b.id)] = BC.bankDisplayBalance(b, dailyReport);
    return out;
  }

  function pendingSplitAllocation(tr) {
    return window.computeSplitAllocation({
      remaining: parseNum(tr?.dataset.pendingAmount || 0),
      selfRows: pendingSelfRows(tr),
      helperRows: pendingSplitRows(tr),
      balances: pendingSplitBalances(),
      fee: transferFee,
      fmt,
    });
  }

  function updatePendingSplitState(tr) {
    const state = pendingSplitAllocation(tr);
    const totalEl = tr?.querySelector(".pend-split-total");
    const remainingEl = tr?.querySelector(".pend-split-remaining");
    const errorEl = tr?.querySelector(".pend-split-error");
    if (totalEl) totalEl.textContent = fmt(state.totalCents / 100);
    if (remainingEl) {
      remainingEl.textContent = state.remainingCents >= 0
        ? `剩余 ${fmt(state.remainingCents / 100)}`
        : `超出 ${fmt(Math.abs(state.remainingCents) / 100)}`;
    }
    [...(tr?.querySelectorAll(".pend-split-self-row") || [])].forEach((row, i) => {
      const view = state.selfView[i] || {};
      const bal = row.querySelector(".pend-split-bal");
      row.classList.toggle("is-negative", !!view.negative);
      if (!bal) return;
      bal.innerHTML = view.balance == null
        ? ""
        : `<span>余额</span> <b translate="no">${esc(fmt(view.balance))}</b> · <span>付后</span> <b translate="no">${esc(fmt(view.after))}</b>`;
    });
    tr?.querySelector(".pend-split-helper-columns")?.toggleAttribute("hidden", !tr.querySelector(".pend-split-row"));
    if (errorEl) {
      errorEl.textContent = state.error || state.info;
      errorEl.classList.toggle("is-info", !state.error && !!state.info);
    }
    const approve = tr?.querySelector(".pend-approve");
    const splitMode = tr?.querySelector(".pend-mode")?.value === "split";
    if (approve && splitMode) {
      approve.disabled = !state.valid;
      approve.textContent = state.partial ? "先付这批" : "审批";
      approve.title = !state.valid
        ? (state.error || "请完成拆分")
        : (state.partial ? "先付这一批，单子留在接单区" : "按拆分金额审批");
    } else if (approve) {
      approve.textContent = "审批";
    }
    return state.valid;
  }

  // 2026-11-12 前默认 bank transfer / bank trf；之后那一对只表示两户互转，要员工自己选。
  const TRANSFER_DEFAULT_STATUS = { in: "cash in", out: "cash out" };
  const INTERNAL_TRANSFER_STATUS = "bank trf";

  // 调钱弹窗的提交数据。bank trf = 两户互转：BANK 框是「从」、另带「到」，C STATUS 一律清空
  // （框藏起来了，但员工可能先填过）。测试 transfer-modal.test.js 把这个函数抠出去跑。
  // REDEP 不绑银行：BANK 框藏起来，先选过的户口也不发。
  function buildTransferBody(parsed, form) {
    const internal = form.status === "bank trf";
    const redeposit = form.status === "redeposit";
    const body = {
      direction: parsed.direction,
      status: form.status,
      c_status: internal ? "" : String(form.cStatus || "").trim(),
      amount: parsed.magnitudeText,
      bank_account_id: redeposit ? null : (Number(form.bankId || 0) || null),
      entry_time: form.entryTime,
      name: String(form.name || "").trim(),
      remark: String(form.remark || "").trim(),
      // REF 选填、不查重；规范化（大写、去空格 / 连字符）在服务端 lib/slipRef.js。
      slip_ref: String(form.slipRef || "").trim(),
    };
    if (internal) body.to_bank_account_id = Number(form.toBankId || 0) || null;
    // 其他出账要不要扣手续费由「这笔是银行转账」那个勾决定（默认勾上）；bank trf 一律扣、REDEP 不绑银行，都不带。
    if (!internal && !redeposit && parsed.direction === "out") body.bank_fee = form.bankFee !== false;
    return body;
  }

  function parseTransferAmount(value) {
    const text = String(value ?? "").replace(/,/g, "").trim();
    if (!text) return { state: "empty", text };
    if (text === "+" || text === "-") return { state: "partial", text };
    if (!/^[+-]?(?:(?:\d+(?:\.\d*)?)|(?:\.\d+))$/.test(text)) {
      return { state: "invalid", text };
    }
    const amount = Number(text);
    if (!Number.isFinite(amount)) return { state: "invalid", text };
    if (amount === 0) return { state: "zero", text, amount };
    return {
      state: "valid",
      text,
      amount,
      direction: amount < 0 ? "out" : "in",
      magnitudeText: text.replace(/^[+-]/, ""),
    };
  }

  function setTransferStatusOptions(direction, preferredStatus) {
    const st = document.getElementById("trf-status");
    if (!st || !direction) return "";
    const list = direction === "in" ? IN_HELP_STATUSES : OUT_HELP_STATUSES;
    const current = String(st.value || "").trim();
    st.innerHTML = list.map((s) => `<option value="${esc(s)}">${esc(statusLabel(s) || s)}</option>`).join("");
    const wanted = String(preferredStatus || "").trim();
    const selected = list.includes(wanted)
      ? wanted
      : (list.includes(current) ? current : TRANSFER_DEFAULT_STATUS[direction]);
    st.value = selected;
    st.disabled = false;
    return selected;
  }

  function resetTransferStatus() {
    const st = document.getElementById("trf-status");
    if (!st) return;
    st.innerHTML = '<option value="">请先输入金额</option>';
    st.value = "";
    st.disabled = true;
  }

  function renderTransferPreview(parsed) {
    const preview = document.getElementById("trf-dir-preview");
    const state = document.getElementById("trf-dir-state");
    const detail = document.getElementById("trf-dir-detail");
    const title = document.getElementById("trf-title");
    if (!preview || !state || !detail) return;

    if (parsed?.state === "valid") {
      const directionLabel = parsed.direction === "in" ? "调入 IN" : "调出 OUT";
      const signedMagnitude = `${parsed.direction === "in" ? "+" : "-"}${parsed.magnitudeText}`;
      const status = document.getElementById("trf-status")?.value || TRANSFER_DEFAULT_STATUS[parsed.direction];
      preview.dataset.direction = parsed.direction;
      state.textContent = directionLabel;
      detail.textContent = `金额 ${signedMagnitude} · STATUS ${statusLabel(status) || status}`;
      if (title) title.textContent = directionLabel;
      return;
    }

    preview.dataset.direction = "empty";
    state.textContent = "输入金额";
    detail.textContent = parsed?.state === "invalid"
      ? "格式示例：100 或 -100"
      : "正数 = IN · 负数 = OUT";
    if (title) title.textContent = "HELP TRF";
  }

  // 「到」只列本公司运营中的户、不含「从」那户；编号沿用完整列表的，和渠道列表对得上。
  // 不预选（2026-11-12 需求访谈：免得员工没看清就转进错的户）。
  function fillTransferToBank() {
    const sel = document.getElementById("trf-to-bank");
    if (!sel) return;
    const fromId = String(document.getElementById("trf-bank")?.value || "");
    const keep = sel.value;
    const options = usableBanks()
      .map((b, i) => ({ id: String(b.id), label: bankPickerLabel(b, i) }))
      .filter((o) => o.id !== fromId);
    sel.innerHTML = '<option value="">— 请选择 —</option>'
      + options.map((o) => `<option value="${o.id}" translate="no">${esc(o.label)}</option>`).join("");
    sel.value = options.some((o) => o.id === keep) ? keep : "";
  }

  // STATUS 选 bank trf = 两户互转：BANK 框变「从」，出现「到」，C STATUS 藏起来。
  // 选 redeposit：BANK 框整组藏起来（REDEP 不绑银行、不动余额）。
  function syncTransferInternalMode() {
    const status = document.getElementById("trf-status")?.value;
    const bankGroup = document.getElementById("trf-bank-group");
    if (bankGroup) bankGroup.hidden = status === "redeposit";
    const internal = status === INTERNAL_TRANSFER_STATUS;
    const label = document.getElementById("trf-bank-label");
    if (label) label.textContent = internal ? "从（转出户口）" : "关联 BANK";
    const toGroup = document.getElementById("trf-to-group");
    if (toGroup) toGroup.hidden = !internal;
    const csGroup = document.getElementById("trf-cstatus-group");
    if (csGroup) csGroup.hidden = internal;
    if (internal) fillTransferToBank();
    syncTransferFeeCheck();
  }
  // 「这笔是银行转账（扣手续费）」：只在出账、绑了户口、不是 bank trf（一律扣）/ REDEP（不绑银行）、手续费 > 0 时出现。
  function syncTransferFeeCheck() {
    const group = document.getElementById("trf-fee-group");
    if (!group) return;
    const status = document.getElementById("trf-status")?.value || "";
    const bankId = document.getElementById("trf-bank")?.value || "";
    const show = trfDirection === "out" && Boolean(bankId) && transferFee > 0
      && status !== INTERNAL_TRANSFER_STATUS && status !== "redeposit";
    group.hidden = !show;
    const amount = document.getElementById("trf-fee-amount");
    if (amount) amount.textContent = transferFee > 0 ? dashCurrencySymbol() + fmt(transferFee) : "";
  }

  function syncTransferFormForAmount() {
    const parsed = parseTransferAmount(document.getElementById("trf-amount")?.value);
    if (parsed.state === "valid") {
      const status = document.getElementById("trf-status")?.value || "";
      trfDirection = parsed.direction;
      setTransferStatusOptions(parsed.direction, status);
    } else {
      trfDirection = "";
      resetTransferStatus();
    }
    renderTransferPreview(parsed);
    syncTransferInternalMode();
    return parsed;
  }

  function openTransferModal() {
    trfDirection = "";
    fillBankSelect("trf-bank", true);
    fillCompanySelects();
    resetTransferStatus();
    const setVal = (id, v) => {
      const el = document.getElementById(id);
      if (el) el.value = v;
    };
    setVal("trf-time", nowTime());
    setVal("trf-amount", "");
    setVal("trf-name", "");
    setVal("trf-remark", "");
    setVal("trf-ref", "");
    setVal("trf-cstatus", "");
    const feeCheck = document.getElementById("trf-bank-fee");
    if (feeCheck) feeCheck.checked = true;
    // 交易记录页不跑接单区，手续费单独拉一次。
    api("/api/banks/transfer-fee", { bg: true })
      .then((d) => { transferFee = Number(d?.transfer_fee || 0); syncTransferFeeCheck(); })
      .catch(() => {});
    const toSel = document.getElementById("trf-to-bank");
    if (toSel) toSel.innerHTML = "";
    const err = document.getElementById("trf-err");
    if (err) err.textContent = "";
    syncTransferFormForAmount();
    // Prefer active bank card when opening transfer form
    const bankSel = document.getElementById("trf-bank");
    if (bankSel && activeBankId !== ALL_BANKS && activeBankId) {
      bankSel.value = String(activeBankId);
    }
    document.getElementById("transfer-modal")?.classList.add("show");
  }


  function openCstatusModal() {
    renderCstatusManage();
    fillCompanySelects();
    const nameInput = document.getElementById("cs-new-name");
    const companySelect = document.getElementById("cs-new-company");
    if (nameInput) nameInput.value = "";
    if (companySelect) companySelect.value = "";
    document.getElementById("cstatus-modal").classList.add("show");
  }
  function renderCstatusManage() {
    const tbody = document.getElementById("cs-rows");
    tbody.innerHTML = cStatusOptions.map((o) => `
      <tr data-name="${esc(o.name)}">
        <td translate="no">${esc(o.name)}</td>
        <td translate="no">${esc(o.target_company_id || "")}</td>
        <td><input type="checkbox" class="cs-reconcile" aria-label="需要对平"${o.target_company_id ? "" : " disabled"}${Number(o.reconcile_required) ? " checked" : ""}></td>
        <td><button type="button" class="btn btn-outline btn-xs cs-del" data-name="${esc(o.name)}">删</button></td>
      </tr>`).join("") || '<tr><td colspan="4">—</td></tr>';
  }

  function reloadAll() {
    return loadStatusOptions()
      .then(loadCStatus)
      .then(loadBanks)
      .then(() => Promise.all([loadSheet(), loadDailyReport(), refreshPendingBadge()]));
  }

  function refreshSharedWorkspace() {
    if (document.hidden || isGridBusy() || sharedRefreshInFlight) return Promise.resolve();
    sharedRefreshInFlight = true;
    // 后台轮询：数据和上次画的一样就不重绘，否则按钮在员工点下去之前就被换掉（员工演练 4/4）。
    return loadBanks({ background: true })
      .then(() => Promise.all([loadSheet({ background: true }), loadDailyReport({ background: true }), refreshPendingBadge()]))
      .catch(() => {})
      .finally(() => { sharedRefreshInFlight = false; });
  }

  const MOBILE_TAB_ACTIONS = ["pending", "ledger", "transfer", "channels"];
  function runMobileTab(action) {
    // 交易记录页没有接单区和调钱表单：回交易页执行（那边读 hash）。
    if (IS_RECORDS && (action === "pending" || action === "transfer")) {
      location.href = `/bank-ledger.html#${action}`;
      return;
    }
    if (!IS_RECORDS && action === "ledger") {
      location.href = RECORDS_URL;
      return;
    }
    if (action === "pending") openIntake("tx");
    else if (action === "transfer") openTransferModal();
    // 渠道已经是独立的一页（老书签 /bank-accounts.html#channels 也会走到这里）。
    else if (action === "channels") location.href = "/bank-channels.html";
    else if (action === "ledger") {
      closeIntakeSheet();
      document.querySelector(".bkv2 .bk-grid-head")?.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }
  function runMobileTabFromHash() {
    const action = String(location.hash || "").slice(1);
    if (!MOBILE_TAB_ACTIONS.includes(action)) return;
    // 先清掉 hash：否则刷新页面会再弹一次，关掉弹窗后地址栏也还挂着它。
    try { history.replaceState(null, "", location.pathname + location.search); } catch (_) {}
    runMobileTab(action);
  }
  // 换公司：接单区里上一家公司的行（包括填了一半的）全部作废，不能被当成「已被他人处理」留着。
  function resetIntake() {
    intakeCounts = null;
    pendingTxAll = [];
    for (const type of PENDING_TYPES) {
      pendingTxShown[type] = 0;
      pendingTxView[type] = [];
      const txBody = pendingRowsBody(type);
      if (txBody) txBody.innerHTML = "";
      updatePendingMore(type); // 栏头笔数别挂着上一家公司的
    }
  }

  document.addEventListener("DOMContentLoaded", () => {
    // 老书签 /bank-accounts.html#channels 经 302 落到这里，hash 原样带着。
    if (location.hash === "#channels") {
      location.replace("/bank-channels.html");
      return;
    }
    sheetDate = todaySydney();
    // 交易记录页认 ?date=（实时交易页 REF 列带过来的入账日期），格式不对就仍是今天。
    if (IS_RECORDS) {
      try {
        const d = new URLSearchParams(location.search).get("date") || "";
        if (/^\d{4}-\d{2}-\d{2}$/.test(d)) sheetDate = d;
      } catch (_) {}
    }
    const dateEl = document.getElementById("sheet-date");
    if (dateEl) dateEl.value = sheetDate;
    // 交易页的 KPI 永远是全部渠道；只有交易记录页认 ?bank=（支付渠道页 / 交易页点渠道行带过来）
    // 和 ?q=（对平告警、C STATUS 面板点名字带过来）。
    activeBankId = IS_RECORDS ? bankFromUrl() : ALL_BANKS;
    if (IS_RECORDS) {
      try {
        const q = new URLSearchParams(location.search).get("q");
        const search = document.getElementById("sheet-search");
        if (q && search) search.value = q;
      } catch (_) {}
    }

    // 接单区、顶部右栏与银行列表以前能折叠、状态存在 localStorage；现在永远展开（2026-11-09 用户要求），清掉旧值。
    try {
      localStorage.removeItem("bk-intake-collapsed");
      localStorage.removeItem("sheet-upper-collapsed");
      localStorage.removeItem("bk-banklist-collapsed");
    } catch (_) {}
    document.getElementById("bk-intake-close")?.addEventListener("click", closeIntakeSheet);
    bindBankList();
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && intakeZone()?.classList.contains("is-sheet-open")) closeIntakeSheet();
    });
    // 人点进接单区 = 看到了，平台待审批的报警进入静默（跟以前打开弹窗时一样）。
    intakeZone()?.addEventListener("pointerdown", () => {
      if (typeof window.acknowledgePlatformPendingSound === "function") window.acknowledgePlatformPendingSound();
    });
    // 宽屏 ↔ 手机来回切（转屏、拉窗口）时，浮层状态不能留在宽屏布局上。
    MOBILE_MQ.addEventListener?.("change", () => { if (!MOBILE_MQ.matches) closeIntakeSheet(); });
    document.getElementById("sheet-bank-filter")?.addEventListener("change", (e) => {
      selectBankFilter(e.target.value);
    });

    populateStatusFilter();

    // 手机底部标签栏：在本页直接执行；从别的页点过来带着 #pending 之类的 hash，
    // 等首轮数据（渠道列表）到齐再执行——调钱表单的 BANK 下拉要靠它填。
    window.bankMobileTab = runMobileTab;
    reloadAll().then(runMobileTabFromHash, runMobileTabFromHash);

    // 同步每轮 fast lane（约 6 秒）都会改 sync-status 的 at，这里若走 reloadAll 就是每 8 秒整页重载：
    // STATUS 筛选被打回 ALL、整表重画、滚动跳（2026-11-12 员工对账反馈）。同步不碰流水与渠道，
    // 走带渲染闸门的后台刷新就够了；reloadAll 只留给首次加载和换公司。
    if (typeof startSyncWatcher === "function") {
      startSyncWatcher(() => refreshSharedWorkspace());
    }
    if (typeof bindCompanySwitch === "function") {
      bindCompanySwitch(() => {
        resetIntake();
        startPendingStream(); // 换公司：推送流按新公司重开（公司在请求头里）
        return reloadAll();
      });
    }
    window.addEventListener("language-changed", () => {
      renderBankFilter();
      renderBankList();
      renderGrid();
    });
    setInterval(refreshSharedWorkspace, 5000);
    window.addEventListener("focus", refreshSharedWorkspace);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) refreshSharedWorkspace();
    });
    setInterval(refreshPendingBadge, INTAKE_POLL_MS);
    startPendingStream();
    // Patrol linked C STATUS reconciliation every minute (2026-11-10: was five).
    setInterval(loadDailyReport, 60 * 1000);
    document.getElementById("reconcile-alert")?.addEventListener("click", (e) => {
      const focus = e.target.closest(".reconcile-focus");
      if (focus) {
        focusLedgerByCstatus(focus.dataset.cstatus || "");
        return;
      }
      if (e.target.closest(".reconcile-ok")) acknowledgeReconcileAlarm();
    });
    // 手机上调钱 / 转出 / 待处理调钱 / 拆分协助方的 C STATUS 输入框：点开底部抽屉选（cstatus-sheet.js）。
    window.bindCstatusSheet?.(cStatusNames);
    // 手机 C STATUS 底部抽屉：开关走通用弹窗（app.js 管 × / Esc / 焦点）。点未对平的名字先关抽屉再筛流水。
    document.getElementById("cstatus-drawer-btn")?.addEventListener("click", () => {
      document.getElementById("cstatus-drawer")?.classList.add("show");
    });
    document.getElementById("cstatus-drawer-rows")?.addEventListener("click", (e) => {
      const focus = e.target.closest(".cstatus-focus");
      if (!focus) return;
      document.getElementById("cstatus-drawer")?.classList.remove("show");
      focusLedgerByCstatus(focus.dataset.cstatus || "");
    });

    document.getElementById("sheet-date")?.addEventListener("change", (e) => {
      sheetDate = e.target.value || todaySydney();
      editingRowId = null;
      adding = false;
      hideGridPicker();
      resetEnterSave();
      loadSheet();
      loadDailyReport();
    });
    document.getElementById("sheet-search")?.addEventListener("input", renderGrid);
    document.getElementById("sheet-status-filter")?.addEventListener("change", renderGrid);


    const grid = document.getElementById("sheet-grid");
    grid?.addEventListener("keydown", handleGridKeydown, true);
    grid?.addEventListener("pointerdown", (e) => {
      if (!e.target.matches("input[data-f]")) return;
      gridPointerFocus = true;
      setTimeout(() => { gridPointerFocus = false; }, 0);
    }, true);
    grid?.addEventListener("focusin", (e) => {
      if (!e.target.matches("input[data-f]")) return;
      if (!isPickField(e.target) || e.target !== gridPickerInput) hideGridPicker();
      if (!gridPointerFocus && e.target.getAttribute("data-f") !== "time") {
        setTimeout(() => e.target.select(), 0);
      }
      if (e.target.getAttribute("data-f") === "status") {
        setTimeout(() => {
          if (document.activeElement === e.target) openFieldPicker(e.target);
        }, 0);
      }
    });
    grid?.addEventListener("input", (e) => {
      if (e.target.matches('input[data-f="bank_acc"]') && e.target.value.trim()) {
        delete e.target.dataset.bankCleared;
      }
    });
    grid?.addEventListener("change", (e) => {
      if (e.target.matches('input[data-f="time"]')) e.target.value = normalizeTime24(e.target.value);
    });
    grid?.addEventListener("click", (e) => {
      const inp = e.target.closest("input[data-f]");
      if (inp && isPickField(inp)) openFieldPicker(inp);
      if (inp?.getAttribute("data-f") === "time" && typeof inp.showPicker === "function") {
        try { inp.showPicker(); } catch (_) {}
      }
      const editBtn = e.target.closest(".sheet-edit");
      if (editBtn) {
        startEditRow(Number(editBtn.dataset.id));
        return;
      }
      const saveBtn = e.target.closest(".sheet-save");
      if (saveBtn) {
        const tr = saveBtn.closest("tr");
        const isNew = tr?.classList.contains("grid-row-new");
        commitRow(tr).then(() => { if (isNew) focusNewRow(0); });
        return;
      }
      const cancelBtn = e.target.closest(".sheet-cancel");
      if (cancelBtn) {
        if (cancelBtn.closest("tr")?.classList.contains("grid-row-new")) stopAdding();
        else cancelEditRow();
        return;
      }
      const del = e.target.closest(".sheet-del");
      if (del) {
        const id = Number(del.dataset.id);
        if (!id) return;
        const row = ledgerRows.find((r) => Number(r.id) === id);
        requestOperationReason({
          title: "删除流水",
          description: row?.claim_entry_time
            ? "这笔钱是认领登记来的：删除后变回 UNCLAIM（钱还在户口里），平台单回到接单区。"
            : "流水会进入最近删除；如关联平台单，可能同时恢复为待处理。",
          target: `账单流水 #${id}`,
          detail: ledgerTargetFor(row),
          confirmLabel: "确认删除",
        }).then((reason) => {
          if (!reason) return null;
          return api(`/api/banks/ledger/${id}`, {
            method: "DELETE",
            body: JSON.stringify({ reason }),
          }).then((result) => {
            showToast(result?.reverted_to_unclaim
              ? "已变回 UNCLAIM，平台订单已恢复到待接单"
              : result?.reopened ? "已删除，平台订单已恢复到待接单" : "已删除，可在最近删除恢复", { tone: "success" });
            return loadBanks().then(loadSheet).then(loadDailyReport).then(refreshPendingBadge).then(loadPendingPanels);
          }).catch((error) => showToast(error.message || "删除失败", { tone: "error" }));
        });
        return;
      }
      // 手机：点只读卡片的空白处展开 / 收起（按钮、链接、输入框上面已各自处理）。
      if (MOBILE_MQ.matches && !e.target.closest("button, a, input")) {
        const card = e.target.closest("tr.sheet-row-ro[data-id]");
        if (card) {
          const id = Number(card.dataset.id);
          if (openLedgerCards.has(id)) openLedgerCards.delete(id);
          else openLedgerCards.add(id);
          card.classList.toggle("m-open", openLedgerCards.has(id));
          card.setAttribute("aria-expanded", openLedgerCards.has(id) ? "true" : "false");
        }
      }
    });

    document.getElementById("sheet-deleted-btn")?.addEventListener("click", openDeletedLedgerModal);
    document.getElementById("deleted-ledger-close")?.addEventListener("click", () => {
      document.getElementById("deleted-ledger-modal")?.classList.remove("show");
    });
    document.getElementById("deleted-ledger-modal")?.addEventListener("click", (e) => {
      const restore = e.target.closest(".deleted-restore");
      if (restore) restoreDeletedLedger(Number(restore.dataset.id));
    });

    const moreMenu = document.querySelector(".bk-more-menu");
    const moreSummary = moreMenu?.querySelector("summary");
    const morePopover = moreMenu?.querySelector(".bk-more-popover");
    const moreHome = morePopover?.parentElement;
    const restoreMorePopover = () => {
      if (!morePopover) return;
      if (moreHome && morePopover.parentNode !== moreHome) moreHome.appendChild(morePopover);
      morePopover.style.width = "";
      morePopover.style.left = "";
      morePopover.style.top = "";
    };
    const positionMorePopover = () => {
      if (!moreMenu?.open || !moreSummary || !morePopover) return;
      const anchor = moreSummary.getBoundingClientRect();
      const padding = 12;
      const width = Math.min(220, Math.max(150, window.innerWidth - padding * 2));
      morePopover.style.width = `${width}px`;
      const box = morePopover.getBoundingClientRect();
      let left = Math.min(anchor.right - box.width, window.innerWidth - box.width - padding);
      let top = anchor.bottom + 6;
      left = Math.max(padding, left);
      if (top + box.height > window.innerHeight - padding && anchor.top - box.height - 6 >= padding) {
        top = anchor.top - box.height - 6;
      }
      morePopover.style.left = `${left}px`;
      morePopover.style.top = `${Math.max(padding, top)}px`;
    };
    moreMenu?.addEventListener("toggle", () => {
      if (!moreMenu.open) {
        restoreMorePopover();
        return;
      }
      if (morePopover && morePopover.parentNode !== document.body) document.body.appendChild(morePopover);
      window.requestAnimationFrame(positionMorePopover);
    });
    morePopover?.addEventListener("click", (e) => {
      if (!e.target.closest(".bk-more-item")) return;
      if (moreMenu) moreMenu.open = false;
      restoreMorePopover();
    });
    document.addEventListener("pointerdown", (e) => {
      if (!moreMenu?.open) return;
      if (moreSummary?.contains(e.target) || morePopover?.contains(e.target)) return;
      moreMenu.open = false;
      restoreMorePopover();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || !moreMenu?.open) return;
      e.preventDefault();
      moreMenu.open = false;
      restoreMorePopover();
      moreSummary?.focus();
    });
    window.addEventListener("resize", positionMorePopover);
    window.addEventListener("scroll", positionMorePopover, true);
    window.addEventListener("resize", followGridPicker);
    window.addEventListener("scroll", followGridPicker, true);
    window.visualViewport?.addEventListener("resize", followGridPicker);
    document.getElementById("trf-amount")?.addEventListener("input", () => {
      syncTransferFormForAmount();
    });
    document.getElementById("trf-status")?.addEventListener("change", () => {
      const parsed = parseTransferAmount(document.getElementById("trf-amount")?.value);
      if (parsed.state === "valid") renderTransferPreview(parsed);
      syncTransferInternalMode();
    });
    document.getElementById("trf-bank")?.addEventListener("change", syncTransferInternalMode);
    document.querySelectorAll(".pending-tab").forEach((btn) => {
      btn.addEventListener("click", () => switchPendingTab(btn.dataset.tab));
    });
    document.getElementById("pending-search")?.addEventListener("input", renderPendingTx);
    document.querySelectorAll("#pending-tx-panel .pending-more-btn").forEach((btn) => {
      btn.addEventListener("click", () => appendPendingTxRows(btn.dataset.type, window.PENDING_PAGE_SIZE || 50));
    });
    setupReceiptViewer();
    document.getElementById("pending-tx-panel")?.addEventListener("click", (e) => {
      const tr = e.target.closest("tr[data-txid]");
      if (!tr) return;
      const txId = tr.dataset.txid;
      if (e.target.closest(".pend-dismiss")) {
        tr.remove();
        syncPendingTx();
        return;
      }
      // 驳回（PAPUA 接单区只有审批 / 驳回，2026-11-23）：盘方还没处理的单先在盘方驳回，再记本地。
      // 驳回不能撤回，所以没有「已跳过」那种恢复。2026-11-27 用户要求只弹确认 / 取消、不填原因
      // （盘方备注只写「NXC Report 操作人」）；服务端仍接受 reason，以后要加回来不用改接口。
      const rejectBtn = e.target.closest(".pend-reject");
      if (rejectBtn) {
        if (rejectBtn.disabled) return;
        // 全站确认框（app.js 的 showConfirmDialog）：一句话 + 取消 / 确认，手机上不铺满屏，默认焦点在「取消」。
        window.showConfirmDialog({
          title: "驳回平台单",
          message: "驳回后盘方这张单同步驳回，这笔钱不会入账，驳回后不能撤回。",
          target: `平台交易 ${txId}`,
          confirmLabel: "确认驳回",
          tone: "danger",
        }).then((ok) => {
          if (!ok) return null;
          rejectBtn.disabled = true;
          return api(`/api/banks/pending-tx/${encodeURIComponent(txId)}/reject`, {
            method: "POST",
            body: JSON.stringify({}),
          }).then((result) => {
            // 先拿掉这一行：它是员工自己动过的（脏行），不拿掉会被刷新当成「已被他人处理」。
            tr.remove();
            showToast(result && result.platform_synced ? "已驳回，平台已同步驳回" : "已驳回", { tone: "success" });
            loadPendingPanels();
            refreshPendingBadge();
          });
        }).catch((err) => {
          rejectBtn.disabled = false;
          showToast(err.message || "驳回失败", { tone: "error" });
        });
        return;
      }
      if (e.target.closest(".pend-close-short")) {
        // 结单若要回写盘方（平台还是待审），同样必须附回单。
        if (blockMissingPayoutSlips(tr)) return;
        requestOperationReason({
          title: "按已付结单",
          description: "结单后剩下的钱不再付，也不补任何流水。已付多少以这一行显示的为准。",
          target: `平台交易 ${txId}`,
          confirmLabel: "确认结单",
        }).then((reason) => {
          if (!reason) return null;
          return api(`/api/banks/pending-tx/${encodeURIComponent(txId)}/close-short`, {
            method: "POST",
            body: pendingRequestBody(tr, { reason }),
          }).then(() => {
            tr.remove();
            showToast("已按已付金额结单", { tone: "success" });
            loadPendingPanels();
            refreshPendingBadge();
          });
        }).catch((err) => showToast(err.message || "结单失败", { tone: "error" }));
        return;
      }
      const approveBtn = e.target.closest(".pend-approve");
      if (!approveBtn || approveBtn.disabled) return;
      const modeEl = tr.querySelector(".pend-mode");
      const mode = modeEl ? modeEl.value : "bank";
      if (mode === "split" && !updatePendingSplitState(tr)) return;
      const dateProblem = pendingDateProblem(tr, tr.querySelector(".pend-date-input")?.value || "");
      if (dateProblem) {
        showToast(dateProblem, { tone: "error" });
        tr.querySelector(".pend-date-input")?.focus();
        return;
      }
      // 提现要回写盘方：必须先附付款回单（服务端同样拦，这里早点提示）。
      if (blockMissingPayoutSlips(tr)) return;
      const body = {
        mode: mode === "split" ? "help_split" : mode,
        bank_account_id: mode === "help" || mode === "split" || mode === "redeposit" ? null : (Number(tr.querySelector(".pend-bank")?.value || 0) || null),
        remark: tr.querySelector(".pend-remark")?.value || "",
        entry_time: pendingEntryDateTime(
          tr.querySelector(".pend-date-input")?.value || dateFromSql(tr.dataset.txTime, sheetDate || todaySydney()),
          tr.querySelector(".pend-time")?.value || nowTime()
        ),
      };
      if (mode === "help") {
        // A helped withdraw is inbound for this company. Keep these values
        // fixed so the compact summary and the server always agree.
        body.direction = "in";
        body.status = "cash in";
        body.c_status = tr.querySelector(".pend-cstatus")?.value || "";
      }
      if (mode === "split") {
        // 空白行已经被忽略；自付走 self_rows（可多户），协助方走 splits。
        Object.assign(body, pendingSplitAllocation(tr).body);
      }
      // 充值进银行必须有 REF（服务端才是闸，这里只是早点提示）。
      const refInput = tr.querySelector(".pend-ref-input");
      if (refInput && tr.dataset.txType === "WITHDRAW") {
        // 提现的回执 REF 选填、不查重；REDEP 没有真钱出去，不带。
        if (mode !== "redeposit") body.slip_ref = refInput.value;
      } else if (refInput && mode === "bank") {
        if (!refInput.value.trim()) {
          showToast("请填写单据上的 REF", { tone: "error" });
          refInput.focus();
          return;
        }
        // 这个 REF 已经入账过（服务端列表带的 slip_ref_used_tx，按存下的草稿算）：服务端一定 409，
        // 直接在这里拦，别先弹「单据对不上」确认、按了「仍然审批」才被拒（真盘方演练踩到）。
        const flags = pendingRowData(tr);
        const typed = refInput.value.toUpperCase().replace(/[\s\-/]+/g, "");
        if (flags?.slip_ref_used_tx && typed === String(flags.slip_ref || "")) {
          // 入账过的单号已在 REF 下面的红标里（「REF 已入账过 xxx」），提示语不插变量，免得漏翻。
          showToast("这张单据的 REF 已经入账过，同一张单据不能入账两次", { tone: "error" });
          refInput.focus();
          return;
        }
        body.slip_ref = refInput.value;
        // 钱包单：说清楚认领哪一笔（0 = 都不是）；没选时审批按钮是锁着的。
        if (walletClaimsOf(tr, flags).length) body.claim_ledger_id = Number(tr.querySelector(".pend-wallet-pick").value);
      }
      // 充值进银行时单据 OCR 读出的金额 / 收款账号对不上：先确认再审批（2026-11-27）。不硬拦——OCR 也会读错；
      // 员工写的原因（选填）随审批进操作历史（pending.approved 的 reason）。
      const mismatch = tr.dataset.txType === "DEPOSIT" && mode === "bank" ? slipMismatches(tr, pendingRowData(tr)) : {};
      if (mismatch.amount || mismatch.account) {
        const flags = pendingRowData(tr) || {};
        const lines = [];
        // 明细行在 translate="no" 里，只放「单据值 ≠ 这一行的值」，用表头同款的 AMT / BANK 当标签。
        if (mismatch.amount) lines.push(`AMT  PGK${flags.ocr_amount} ≠ ${fmt(flags.amount)}`);
        if (mismatch.account) {
          const bank = bankRows.find((b) => String(b.id) === tr.querySelector("select.pend-bank-deposit")?.value);
          lines.push(`BANK  BSP ${flags.ocr_account} ≠ ${bank ? tabLabel(bank) : "—"}`);
        }
        approveBtn.disabled = true; // 弹窗开着时别再点出第二个
        requestOperationReason({
          title: "单据与这张单对不上",
          description: "自动识别的单据内容和这张单不一致。请先对照单据大图确认；确认无误再审批。",
          target: `平台交易 ${txId}`,
          detail: lines.join("\n"),
          confirmLabel: "仍然审批",
          reasonOptional: true,
        }).then((reason) => {
          approveBtn.disabled = false;
          if (reason === null) return;
          if (reason) body.reason = reason;
          submitPendingApproval(tr, txId, mode, body, approveBtn, refInput);
        });
        return;
      }
      submitPendingApproval(tr, txId, mode, body, approveBtn, refInput);
    });
    function submitPendingApproval(tr, txId, mode, body, approveBtn, refInput) {
      // 接单区常驻页面，连点两下的机会比弹窗多：请求在途时锁住这一行的审批按钮。
      approveBtn.disabled = true;
      api(`/api/banks/pending-tx/${encodeURIComponent(txId)}/approve`, {
        method: "POST",
        body: pendingRequestBody(tr, body),
      }).then((result) => {
        tr.remove(); // 同上：先拿掉，别被刷新标成「已被他人处理」
        if (result && result.closed === false) {
          showToast(`已付 ${fmt(result.paid_amount)}，还差 ${fmt(result.remaining_amount)}`, { tone: "success" });
        } else if (result && result.platform_status === "COMPLETED") {
          showToast("已审批，平台已同步完成", { tone: "success" });
        }
        return reloadAll().then(() => loadPendingPanels());
      }).catch((err) => {
        approveBtn.disabled = false;
        if (mode === "split") updatePendingSplitState(tr);
        else {
          updateDepositSlipGate(tr);
          updateWithdrawPayGate(tr);
        }
        // REF / 单据被拦（重复、格式、缺单据）：原因也挂在 REF 框下面，toast 一闪就没了。
        if (refInput && /REF|单据|登记/.test(err.message || "")) renderPendingRefNote(tr, pendingRowData(tr), err.message);
        if (/登记/.test(err.message || "")) loadPendingPanels(); // 配对的登记变了：马上拿最新的候选
        showToast(err.message || "审批失败", { tone: "error" });
      });
    }
    // 进账登记池（bank-ins.js）：登记完余额、接单区一起刷新。
    window.BankIns?.attach({
      banks: () => bankRows,
      nowTime,
      onSaved: () => { reloadAll().then(() => loadPendingPanels()).catch(() => {}); },
    });
    document.getElementById("sheet-transfer-btn")?.addEventListener("click", () => openTransferModal());
    document.getElementById("trf-cancel")?.addEventListener("click", () => {
      document.getElementById("transfer-modal").classList.remove("show");
    });
    document.getElementById("trf-submit")?.addEventListener("click", () => {
      const g = (id) => document.getElementById(id);
      if (transferSubmitting) return;
      const amountInput = g("trf-amount");
      const parsed = parseTransferAmount(amountInput?.value);
      const err = g("trf-err");
      if (parsed.state !== "valid") {
        if (err) {
          err.textContent = parsed.state === "invalid"
            ? "金额格式无效，请输入 100 或 -100"
            : (parsed.state === "zero" ? "金额不能为 0" : "请输入金额，例如 100 或 -100");
        }
        amountInput?.focus();
        return;
      }
      syncTransferFormForAmount();
      const body = buildTransferBody(parsed, {
        status: g("trf-status")?.value || "",
        cStatus: g("trf-cstatus")?.value || "",
        bankId: g("trf-bank")?.value || "",
        toBankId: g("trf-to-bank")?.value || "",
        entryTime: entryDateTime(g("trf-time")?.value || nowTime()),
        name: g("trf-name")?.value || "",
        remark: g("trf-remark")?.value || "",
        slipRef: g("trf-ref")?.value || "",
        bankFee: g("trf-fee-group")?.hidden ? true : Boolean(g("trf-bank-fee")?.checked),
      });
      if ("to_bank_account_id" in body && (!body.bank_account_id || !body.to_bank_account_id)) {
        if (err) err.textContent = body.bank_account_id ? "请选择收款户口（到）" : "请选择转出户口（从）";
        (body.bank_account_id ? g("trf-to-bank") : g("trf-bank"))?.focus();
        return;
      }
      transferSubmitting = true;
      const submit = g("trf-submit");
      const cancel = g("trf-cancel");
      const transferModal = g("transfer-modal");
      if (submit) {
        submit.disabled = true;
        submit.setAttribute("aria-busy", "true");
      }
      if (cancel) cancel.disabled = true;
      if (transferModal) transferModal.dataset.modalBusy = "true";
      if (err) err.textContent = "";
      api("/api/banks/ledger/transfer", { method: "POST", body: JSON.stringify(body) })
        .then((result) => {
          g("transfer-modal")?.classList.remove("show");
          reloadAll();
          showToast(result?.counterparty_required ? "本方调钱已保存，请对方公司另外录入" : "调钱已保存", { tone: "success" });
        })
        .catch((e) => {
          if (err) err.textContent = e.message || "失败";
          else showToast(e.message || "保存失败", { tone: "error" });
        })
        .finally(() => {
          transferSubmitting = false;
          if (submit) {
            submit.disabled = false;
            submit.removeAttribute("aria-busy");
          }
          if (cancel) cancel.disabled = false;
          if (transferModal) delete transferModal.dataset.modalBusy;
        });
    });

    document.getElementById("cstatus-manage-btn")?.addEventListener("click", openCstatusModal);
    document.getElementById("cs-close")?.addEventListener("click", () => {
      document.getElementById("cstatus-modal").classList.remove("show");
    });
    document.getElementById("cs-add-btn")?.addEventListener("click", () => {
      const name = document.getElementById("cs-new-name").value.trim();
      const target = document.getElementById("cs-new-company").value;
      if (!name) return;
      api("/api/banks/c-status-options", {
        method: "POST",
        body: JSON.stringify({
          name,
          target_company_id: target,
        }),
      }).then(() => {
        document.getElementById("cs-new-name").value = "";
        return loadCStatus().then(renderCstatusManage).then(loadDailyReport);
      });
    });
    document.getElementById("cs-rows")?.addEventListener("click", (e) => {
      const btn = e.target.closest(".cs-del");
      if (!btn) return;
      api(`/api/banks/c-status-options/${encodeURIComponent(btn.dataset.name)}`, { method: "DELETE" })
        .then(() => loadCStatus().then(renderCstatusManage).then(loadDailyReport));
    });
    // 只传 name + flag：banks.js 把未传的 target_company_id 当作「保持原值」。
    document.getElementById("cs-rows")?.addEventListener("change", (e) => {
      const box = e.target.closest(".cs-reconcile");
      if (!box) return;
      const name = box.closest("tr")?.dataset.name;
      if (!name) return;
      api("/api/banks/c-status-options", {
        method: "POST",
        body: JSON.stringify({ name, reconcile_required: box.checked ? 1 : 0 }),
      })
        .then(() => loadCStatus().then(renderCstatusManage).then(loadDailyReport))
        .catch((err) => {
          box.checked = !box.checked;
          showToast(err.message || "保存失败", { tone: "error" });
        });
    });
  });
})();
