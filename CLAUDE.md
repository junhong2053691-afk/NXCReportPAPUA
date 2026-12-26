# CLAUDE.md — NXC Report (trader-dashboard)

> ## ⚠️ 这是 PAPUA 版（2026-11-18 从 NXC Report 拷出来，独立开发）
>
> - **路径** `C:\Users\junho\trader-dashboard - PAPUA`，**仓库** `NXCReportPAPUA`（`origin`）。
>   原版 NXC Report 是 `upstream`，**只拉不推**（push 地址故意写成无效值）；搬原版修复用
>   `git fetch upstream` + `git cherry-pick`。
> - **本地端口 `3001`**（原版占 3000，两边可以同时开）。`.claude/launch.json` 里的名字是 `nxc-papua`。
> - **库是全新的空库**，不含原版客户与流水；`config.json` 的 `platform` 凭证已清空。
> - **澳洲的东西已清掉（2026-11-18）**：`PRESETS` 为空（不再预置 / 补回 4 家澳洲公司），库里那 4 家空壳已删；
>   `C_STATUS_DEFAULTS`（`bankApply.js` / `bankReport.js`）为空，新公司不再预置 EZ68 / PK7 / RX66 / AuX6 / LH；
>   `platform.js` 对 aussiex6 读 `config.json` 凭证的兜底已删。公司一律在「公司 / API」页新建。
>   一家公司都没有时 `defaultCompanyId` 返回空串（接口回「请先选择公司」）。
> - **时区 / 币种 = `Pacific/Port_Moresby` / PGK**（巴布亚新几内亚）。实例 locale 存在 `app_settings`，
>   新库首次启动从 `config.json` 的 `timezone` + `currency` 播种（原版只播种时区）。
>   代码里的 `DEFAULT_TZ` / `DEFAULT_CURRENCY` 仍是 Sydney / AUD——只是读不到设置时的兜底，测试按它写，刻意没改。
>   `todaySydney()` / `formatSydneyDateTime` 等函数名是历史名字，实际跟随实例时区。
>   前端时区 / 币种符号由 `server/index.js` 发页面时注入 `<meta name="dash-timezone">` / `dash-currency-symbol`，
>   页面脚本用 `app.js` 的 `dashTimezone()` / `dashCurrencySymbol()`，**别再写死 `Australia/Sydney` 或 `"$"`**。
> - **银行按 PNG（2026-11-18）**：BSP / Westpac PNG / ANZ PNG / Kina Bank。PNG 没有 PayID——渠道表单、
>   银行资料、Copy info（改为五行）、申诉 CSV 都不再出现 PayID；`bank_accounts.payid` 列保留不删，接口仍接受。
>   BSB 保留（BSP 的分行号也叫 BSB）。充值渠道分类（`lib/depositChannels.js` 与 `transactions.js` 两处同一份名单）
>   认 BSP / WESTPAC / WBC / WPAC / ANZ / KINA，「Bank South Pacific」归到 BSP。账号位数不做校验（BSP 10 位，其他行不一）。
> - **渠道规格（2026-11-18 用户要求）**：**不再区分人头 / 幽灵 / PaymentGateway**——表单没有 TYPE 栏，
>   接口不接受 `account_kind`（POST 一律 `nominee`、PUT 不在白名单），启动迁移把老值归成 `nominee`；
>   `isCountedInTotals` 只看生命周期（运营中全部计入总余额，没有 PG 例外），`blockedExpense` 也不再排除 PG；
>   `KIND_LABELS` / `KIND_TAGS` / `kindOf` / `isPaymentGateway` 已删。Telegram `/balance` 只有「运营中」一组，
>   粒数只给总数（`※ 运营中 N 粒`、概要列 `N粒`），`/blocked` 行尾不再挂类型标。支付渠道页汇总只剩「运营中」户数。
>   **BankBranch 必填，格式 = 银行代号 + 分行号（如 `BSP968`）**：`lib/bankBranchFormat.js` 去空格 / 连字符、转大写，
>   正则 `^[A-Z]{2,10}[0-9]{1,6}$`，POST / PUT 校验；`bank-channels.js` 有同一条正则做即时提示（测试守着两边一致）。
>   **BSB 栏删掉**：表单、银行资料、Copy info（现四行）、申诉 CSV 都不再出现；`bsb` 列保留，接口仍接受。
>   测试 `bank-branch-format.test.js`。下文关于人头 / 幽灵 / PG 的描述是原版的，以这里为准。
> - **盘方 API 文档** https://bapidoc.k3o58k.com/（Wallet External API）。地址 = `https://<API 域名>/api/v1/index.php`，
>   凭证在 Wallet Backoffice → Manage API 生成并加 IP 白名单。文档把 **`merchantId` 列为必填**：存在
>   `companies.merchant_id`（2026-11-18 加，「公司 / API」页可填，只能是数字、可留空），留空就不发——原版不发也能用。
>   `services/platform.js`、测试连接、`scripts/check-api-access.js` 三处都是「填了才发」。测试 `merchant-id.test.js`。
> - **平台待审单直连（2026-11-18，`lib/platformPending.js`）**：公司开关 `companies.platform_writeback`（「公司 / API」页，
>   默认关；关着时一切照旧、一个盘方请求都不多发）。开了之后：
>   - 快线在 COMPLETED 之后再拉 `status=PENDING` 的单（`sync.js` 的 `syncPlatformPending`，昨天 00:00 到今天 23:59），
>     **只进 `bank_tx_pending`，绝不进 `transactions`**（那张表喂报表，待审单进去就把没到账的钱算成充值）。
>     外部 API 不传 status 时**只回 `COMPLETED`**——原版的接单区因此总比盘方慢一步。
>   - `bank_tx_pending.platform_status`：`PENDING` / `COMPLETED` / `REJECTED` / `CANCELLED`，空串 = 老数据（等同已完成）。
>     COMPLETED 那条路进来的单会把已在队里的升级成 COMPLETED，**绝不降级**；驳回 / 取消的不入队。
>     本地还标着待审、但不在这一轮 PENDING 列表里的，按单号补查（每轮 ≤10 张、同一张 60 秒一次，
>     下单早于拉取窗口的 10 分钟一次）；盘方驳回 / 取消且没付过钱的**系统自动跳过**（审计 `pending.skipped`、source system）。
>     **反过来**：平台待审时进队、在接单区被跳过 / 过期 / 删掉，后来却在盘方完成的单，只要 `bank_balance_log` 没有它
>     就**放回待处理**（`reopenPlatformCompletedPending`，审计 `pending.restored` source system）——否则盘方上了分、
>     本地永远漏记。完成时金额变了的、还没付过钱的待审单换成完成金额。
>   - 审批 / 按已付结单：顺序固定「`prepareApproval` / `prepareCloseShort` 只读预检 → `completeOnPlatform`
>     调 `/transactions/update` 标 COMPLETED → 本地写账」。**盘方确认前本地一分钱不入账**；
>     盘方回错或结果不明（超时）就按单号查真实状态再决定（已完成照常入账、驳回 / 取消 409、仍待审 502 可重试——
>     盘方「已处理的单不能再改」，重试不会重复上分）。**拆分调钱第一批就回写**，把盘方单锁住，免得付了一半
>     被客户取消 / 被驳回退款。回写进行中同一张单**不许驳回 / 删除**（409）。
>     盘方已驳回 / 取消的单任何时候都不许审批（按已付结单可以，钱已付出去一部分）。
>     直连**关掉后**，队里平台仍是 PENDING 的单审批 / 结单一律 409（要先去盘方后台审），绝不只记本地账。
>   - 回写用 `platform.js` 的 `apiCallOnce`（只打一次、不自动重试、结果分 denied / rejected / unknown），
>     **不能用 `apiCall`**：它对非 SUCCESS 退避重试 4 次。网络请求一律在 `runAtomic` 之外。
>   - **接单区只有「审批 / 驳回」（2026-11-23 用户要求，取代跳过 / 已跳过）**：「已跳过」页签与跳过按钮都去掉了
>     （`/skip` `/restore` `/skipped` 接口还在，页面不再调用）。驳回 = `POST /pending-tx/:txId/reject`，
>     **原因选填（2026-11-27 用户要求：页面只弹 `showConfirmDialog` 确认 / 取消，不填原因）**——带了就写进审计和盘方备注
>     （前 100 字），不带时备注只有「NXC Report 操作人」（`auditLog.optionalReason`）；顺序同审批「`prepareReject` 预检 → `rejectOnPlatform` 调 `/transactions/update`
>     status=REJECTED → `rejectPendingTx` 记本地 `state='rejected'`」，盘方确认前本地不动；盘方回错就按单号查
>     （已驳回 / 取消照样记本地、已完成 409、仍未处理 502）。直连关着、或盘方本就已驳回 / 取消的单只记本地；
>     **直连开着时盘方已完成的单不许驳回 / 跳过（2026-12-10 用户定）**：409 `PLATFORM_COMPLETED`（`platformCompletedCloseProblem`），
>     只能审批入账（充值没真钱进来记 REDEP）——以前只记本地，压测里盘方后台先审完、员工再点驳回就留下「会员上了分、账上没有」。
>     `GET /pending-tx` 每行带 `reject_blocked`，接单区据此不画驳回按钮（后台刷新跟着收 / 放，`syncPendingRejectButton`）。直连关着时照旧能驳回。
>     直连关着时驳回的单若之后在盘方被审成完成，`reopenPlatformCompletedPending` 照样放回待处理。付过钱的提现不能驳回。
>   - **`PROCESSING`**（文档没写，盘方后台有人点开单子时的状态）按「还没结果」处理（`PLATFORM_OPEN`）：
>     审批 / 驳回都先回写盘方，补查继续查，接单区挂「平台处理中」小标。测试 `platform-pending.test.js`。
> - **审批占位（2026-12-09 极限压测发现，`lib/approvalHolds.js`）**：审批是「预检 → await 盘方回写 → 写账」，
>   中间那次网络请求期间别的审批看不到它要用的东西。压测撞出两种真事故：同一个单据 REF 的两张充值同时审，
>   **两张都在盘方上分**、本地只记一张；同一户口两张提现同时审（各自够、合起来不够），两张都在盘方完成、第二张本地被余额闸拦下。
>   现在 `routes/banks.js` 的 approve 在 `prepareApproval` 之后**紧接着（中间不许有 await）**`placeHold`（REF + 户口要付的金额 + 手续费），
>   `finally` 释放；`prepareApproval` 查 REF 时看 `refHeldBy`，`assertCanPayFromBank(…, selfTxId)` 扣掉别人的 `heldCentsForBank`。
>   写账事务里的余额复查照旧（ADR 0001）。判断只看进程内存——服务是单进程，别拆成多进程跑审批。测试 `approval-holds.test.js`。
>   **占位在回写盘方之前落库**（`bank_tx_pending.approval_hold`，2026-12-26 压测强杀场景撞出来：盘方给 A 上了分、本地没入账就被杀，
>   重启后同 REF 的 B 又上一次分）。结果没落定（盘方已完成但本地写账失败、或查不到盘方结果）就不放；启动时 `restoreHolds` 必须在
>   同步 / 自动配对 / 监听端口之前。何时放开见 `CONTEXT.md`「审批途中停机」。改 `runApproval` 时 `persist` / `keep` / `settled` 三处都要留着。
>   **残留**：调钱弹窗转出（`submitTransfer`）本来就不查余额，也不看占位；回写那几百毫秒里有人从同一户口调钱出去，
>   第二张提现仍可能在写账时被余额闸拦下（盘方已完成）。要堵得先改 ADR 0001 / 调钱的规矩。
> - **极限压测 `scripts/stress/run.js`（2026-12-09）**：本机假盘方 + 临时库 + 子进程跑真的 `server/index.js`（`server-entry.js`
>   只放行验证码、把 `cdn.stress.test` 的单据图改到本机取），按每秒 3～5 单造单（再加突发），8 个模拟员工审批 / 驳回并故意撞车，
>   3 个模拟标签页开推送流 + 轮询，跑完逐张对账（漏单 / 双计 / 盘方本地不一致 / 余额 / 同 REF / 回单）。`--faults` 加盘方故障。
>   **不碰真盘方、不碰真库**。改接单 / 审批 / 回写 / OCR 后跑一次：`node scripts/stress/run.js --profile=peak`（约 6 分钟），退出码 0 才算过；
>   动了断线 / 重试再加跑 `--profile=peak --burst-seconds=0 --scenario=all`（约 17 分钟）。延迟与断开也算不及格，退出码 3 = 脚本自己卡了、要重跑。
>   **一次只跑一轮**，电脑上别同时跑别的重活（报告里的 `machine_noise` 会记）。每轮报告留在 `scripts/stress/reports/`。
>   子进程带 `--expose-gc`，每 30 秒完整 GC 一次，`STRESS_METRIC` 里的 `retained_mb` = GC 后还留着的堆，**看泄漏只看它**（`heap_mb` 是 V8 懒回收的样子）。
>   同一轮还修了两处随数据量变慢 / 涨内存的东西：
>   - **`bank_ledger(company_id, tx_id)` 复合索引**（`idx_ledger_company_tx`）：没有它 SQLite 给接单区每张提现算已付时挑
>     `idx_ledger_fee_of` 只按公司走，等于每张单扫一遍本公司全部流水（3300 张积压 × 4000 行流水：列表 535ms → 15ms）。
>     OCR 挑单另补 `idx_bank_pending_state_type(state, tx_type, id)`。新加「按公司 + 单号」查流水的 SQL 时先 `EXPLAIN QUERY PLAN`。
>   - **识别不用 `createScheduler`，自己排队，每个 worker 固定一个 jobId**（`services/slipOcr.js` 的 `buildOcrPool`）：
>     tesseract.js 5.1.1 的 `createWorker` 按 `${action}-${jobId}` 把每个任务的 resolve 存进 `resolves`、从不删，连着整份识别结果；
>     scheduler 每张给新 jobId → 一张约 80KB 永久留在堆里（压测 13 分钟 GC 后的堆 33→220MB）。固定 jobId 后条目被覆盖，
>     3000 张 GC 后的堆一直 8MB。
>   - **识别输出不要 `blocks`，词从 TSV 取**（`RECOGNIZE_OUTPUT` / `wordsFromTsv`）：blocks 由 worker 里的 `dump.js` 逐字建
>     `ChoiceIterator` 且从不 destroy，worker 线程自己的堆跟着识别量涨（我们的 `gc()` 管不到，表现是进程 RSS 1 万张涨到 800MB；
>     V8 堆设 96MB 上限时约 3000 张 worker OOM）。改 TSV 后 8000 张进程常驻约 70MB，还快三成。只有 `refConfidence` 用到词。
>     **别改回「每 N 张换一套 worker」**：试过，要 terminate 线程，有一轮压测刚换完进程就原生崩溃（`0xC0000409`，没有任何日志）。
>     **量 OCR 内存要加 `--max-old-space-size=96` 跑几千张**：只看主线程 GC 后的堆会漏掉 worker 线程里的泄漏。
>     升级 tesseract.js 大版本前照这个量一下新版漏不漏。测试 `slip-ocr-pool.test.js`。
>   - **快线没变化的行不写库（2026-12-10）**：快线每 6 秒把当天全部完成单送进 `upsertTransactions` + `enqueuePendingTx`，
>     以前每张都无条件写（3300 张一轮主线程卡约 0.8 秒、随单量线性涨）。现在两处都先读库里那一行，**只在写语句真会改东西时才写**
>     （`transactionUnchanged` / `enqueuePendingTx` 的 `current`）：3300 张 0.8s → 45ms，1 万张约 120ms。
>     **比的是库、不是内存缓存**——本地删掉的单（`reopenPendingForLedger` 删防重锁、测试重置删旧单）下一轮照样补回来。
>     `sync-unchanged-skip.test.js` 拿改之前的原版逐字拷贝在 600 种随机队列状态上对比结果；**改 `enqueuePendingTx` 的写语句时，
>     下面那几个「会不会变」的判断要跟着改成和写语句的 WHERE 一致**，并同步更新测试里的原版拷贝。
>   - **快线还是每轮拉全天（没改成只拉新单）**：盘方文档没写排序、没写 `sDate/eDate` 筛哪个时间、说每页「通常 10 条」且没有 pageSize 参数。
>     原版试过水位线增量，丢过充值（`quickTransactionWindow` 的注释）。要改先在真盘方跑 `scripts/probe-platform-paging.js` 拿到这三件事。
> - **提现必须附付款回单（2026-12-07 用户要求：PAPUA 提现 / 充值都不再进 JK 后台 BO，规矩见 `CONTEXT.md`「提现回单」）**：
>   BO 传回单是审批时随 `/transactions/update` 一起发 `slip[]`，外部 API Key 也收（真单试传过，`scripts/try-withdraw-slip-upload.js`）。
>   提现审批**要回写盘方时**（直连开、盘方待审 / 处理中）必须附 1～5 张图，否则 400 `PAYOUT_SLIP_REQUIRED`、不发盘方、不入账；REDEP 不要。
>   盘方「已处理的单不能再改」→ 审完补不了，拆分调钱只有第一批能带。带图时审批 / 结单发 multipart（`payload` + `slip[]`），
>   由 `lib/payoutSlips.js` 的 `readApprovalRequest` 自己解析（Node `Response#formData()`），**别为它放大全局 `express.json` 上限**；
>   `completeOnPlatform(…, { slips })` → `apiCallOnce` 的 `opts.files`。只收位图（按文件头认）、文件名改成 `slip1.jpg`…，
>   **图只转给 JK、本地不存**，审计 `pending.approved` 记 `metadata.payout_slips` 张数。前端选图只在提现行 REF 右边的缩略图条（操作格的「回单 0/5」按钮 2026-12-08 去掉），
>   要不要回单看 `GET /pending-tx` 的 `payout_slip_required`；`api()` 遇到 FormData 不写 Content-Type。测试 `payout-slips.test.js`。
>   **2026-12-08**：提现行 REF 右边放回单缩略图条（`renderPayoutSlipStrip`：单张删 / 追加 / 拖入 / 粘贴），每张新图发
>   `POST /pending-tx/:txId/payout-slip-ocr`（`slipOcr.recognizeSlipImage`，内存里识别、不存图）自动填回执 REF，
>   **只填空框或回单填过的值**，手改的不覆盖；回单金额不符只提醒。规矩见 `CONTEXT.md`「提现回单」。
> - **来单 / OCR 提速（2026-12-02 用户要求：PAPUA 每秒都有单）**：
>   - **接单线**：scheduler 每家公司第三条循环 `intake`（`config.json` 的 `pendingIntakeIntervalSeconds`，默认 2 秒），
>     `sync.js` 的 `runPendingIntake` 只拉盘方 PENDING 单入队，**不排进 `companyChains`**（快线拉全天 COMPLETED
>     随单量变慢、慢线导用户会堵快线，待审单以前排在它们后面）。快线不再调 `syncPlatformPending`。
>     「谁不见了」补查每 6 秒一次。断网退避只歇 5～60 秒（快线 / 慢线是 60～300）。直连关着时一个请求都不发。
>   - **OCR**：`services/slipOcr.js` 改成有活就连续做、空闲才每 1 秒看一次（原来每 5 秒一轮、一轮 2 张），
>     起 `slipOcrWorkers` 个 tesseract worker 并行（2026-12-10 起没填时 = CPU 核数 − 1、夹在 2～4，填了以填的为准、上限 = 核数；
>     压测每秒 15 单的突发里 2 个积压到 p90 30 秒、4 个 p90 3 秒）。
>     实测单张识别约 0.5 秒、取图约 0.15 秒，2 个 worker 约 4 张/秒。
>   - **页面**：交易页每 2 秒轮询 `GET /pending-counts?lite=1`（不算余额报警），按 `pending_sig` 指纹
>     （单数 + 每行盘方状态 / OCR / REF / 单据图 / 金额）决定重拉接单区。以前只比单数——一进一出、OCR 识别完
>     都要等 30 秒兜底才看得到。测试在 `slip-ocr.test.js`。
>   - **第二轮（2026-12-08，规矩见 `CONTEXT.md`「接单区推送」）**：接单线默认改 **1 秒**；补查另起一条、不在接单线里 await；
>     交易页开 `GET /api/banks/pending-stream` 长连接（`lib/pendingStream.js`），指纹一变服务端就推、页面马上拉一次——
>     **用 fetch 读流不用 EventSource**（要带 `X-Company-Id`），2 秒轮询保留作后备；**只推指纹不推数据**，连接最长 5 分钟。
>     变化来源 = `lib/pendingEvents.js` 的 `notifyPendingChanged`（入队 / 换图 / 盘方状态 / OCR 写回，合并后 `setImmediate` 发，
>     调用方在事务里也没事）+ 每秒指纹巡检。OCR 订阅同一通知、进队即做（`createOcrLoop` 的 `kick`）；
>     `fetchReceipt` 按地址内存缓存 10 分钟，OCR 和缩略图共用一次下载。测试 `intake-push.test.js`。
> - **接单区放大 + 客户单据（2026-11-23 用户要求）**：接单区挪到交易页工具栏下面、渠道列表与右栏**之前**；
>   最左是客户付款单据缩略图，点开 `#receipt-viewer` 看大图。（卡片排法 2026-12-02 已被下面「接单区分栏」取代。）
>   单据地址 = 盘方 `details.slip`（`sync.js` 的 `attachmentUrlFromTransaction`），存 `bank_tx_pending.attachment_url`，
>   `enqueuePendingTx` 每轮跟盘方对（后补 / 换图跟着换，没给图不清掉）。图由 `GET /api/banks/pending-tx/:txId/receipt`
>   **服务端代取**（`lib/pendingReceipt.js`：只放行位图、不认内网地址、≤10MB），前端 fetch + `companyHeaders()` 做成 `blob:`——
>   `<img src>` 带不了 `X-Company-Id`，CSP 也只放行 `img-src 'self' data: blob:`。**别放行 SVG**（blob: 继承本站源）。
>   找格子一律用类名（`.pend-actions` / `.pend-receipt-cell` / `.pend-user` / `.pend-amt-value`），别用 nth-child / `lastElementChild`。
>   测试 `pending-receipt.test.js`。
> - **接单区分栏（2026-12-02 用户要求，规矩见 `CONTEXT.md`「接单区分栏」）**：左 DEPOSIT、右 WITHDRAW 两栏
>   （`.pending-col[data-type]` 各一个 `tbody.pending-rows`），分不分栏看 `#pending-tx-panel` 的容器宽度（≥1300，container query；原定 1100，笔电上两栏太挤）。
>   类型下拉删了，搜索框 `#pending-search` 在标题行、两栏共用；`bank-ledger.js` 的 `pendingTxView` / `pendingTxShown`
>   按类型各一份，`syncPendingTx` 逐栏增量、单据缓存按两栏合起来释放。每行三格 td（单据 / `.pend-main` / `.pend-actions`），
>   `.pend-main` 里 `.pend-l1`（名字 · 单号 · 小标 · ＋备注 · 金额）/ `.pend-l2`（日期时间 · MODE · BANK · REF）；
>   **手机卡片靠 `display: contents` 把这两层拆平**，各小格按类名排 grid-area——改结构时两段 CSS 一起看。
>   REMARK 桌面收起（`tr.is-remark-open` 才显示）。原型三种排版在分支 `prototype/intake-split`。
> - **单据 REF（2026-11-23 用户要求，`lib/slipRef.js`，规矩见 `CONTEXT.md`「单据 REF」）**：充值审批进银行（MODE 本户）
>   必须有单据图（否则 409 `SLIP_REQUIRED`）、必须填 REF；REF 规范化（大写、去空格 / `-` / `/`，4～40 位字母数字）后
>   同公司 deposit 查重（409 `SLIP_REF_DUPLICATE`）。REDEP 不管。**提现单、调钱弹窗的 REF 选填、不查重**
>   （`slipRef.optionalSlipRef`）；实时交易页末尾只读 REF 列（`lib/transactionRefs.js`），点了去交易记录页
>   （`?date=&q=`）或接单区改。测试 `transactions-ref.test.js`。草稿存 `bank_tx_pending.slip_ref`
>   （`PUT /pending-tx/:txId/slip-ref`），入账写 `bank_ledger.slip_ref`；交易记录页 REF 列在 GRID_FIELDS **最后**
>   （手机卡片 CSS 按 nth-child 定位前 13 格）。`insertLedger` / `archiveDeletedLedger` 只在有 REF 时才写这一列，
>   老测试夹具没有它也能跑。测试 `slip-ref.test.js`、`slip-ref-routes.test.js`。
>   **OCR**：`services/slipOcr.js` 后台队列（本地 `tesseract.js`，单据不出服务器）把 REF 填成建议值
>   （`slip_ref_source='ocr'`，手填的 `manual` 绝不覆盖），金额 / 收款账号存 `bank_tx_pending.ocr_*` 供接单区比对；
>   抓字段规则在 `lib/slipOcr.js`（认 BSP 短信与 BSP 网银回执两种，后者 2026-12-08 加，13 位账号带 3 位分行号；只认 16 位 REF；**一张图里有几条短信只取最底下那条**，三个字段只从同一条里取、
认不出就空着，绝不借上一条的——2026-12-04 用户要求）。模型首次使用从 jsdelivr 下到 state 目录（`*.traineddata` 已 gitignore），
>   **生产机要能连外网一次**，或预先把 `eng.traineddata` 放进 state 目录。`config.json` 的 `"slipOcr": false` 可关。
>   原型与识别率实验在分支 `prototype/slip-ocr`。测试 `slip-ocr.test.js`。
>   **用上 OCR 结果（2026-11-27）**：读出的收款账号恰好对上一个运营中渠道就预选 BANK（优先于「只勾 1 户」，
>   `depositBankOptionsHtml(r)` + `ledger-bank-pick.js` 的 `bankForSlipAccount`）；金额 / 收款户不符时审批先弹确认
>   （复用原因弹窗，`reasonOptional`，填了进审计）；还没识别完挂「单据识别中…」（`GET /pending-tx` 带 `ocr_running`）。
>   下拉刷新按 `select.dataset.optionsHtml` 比，**别改回比 `innerHTML`**（浏览器把 `selected` 序列化成 `selected=""`，
>   永远不等，每轮白写）。规矩见 `CONTEXT.md`「单据 REF」，测试 `live-receiving.test.js`、`pending-bank-select.test.js`。
>   **REF 提示条（2026-11-27 真盘方演练修）**：被拦的原因钉在 `tr.dataset.refError`，后台刷新（`renderPendingRefNote(row, r)`
>   不传 error）沿用，改 REF / 存草稿成功才清——以前下一轮刷新就冲掉，行高一缩一涨像「鬼畜」；和「REF 已入账过」同一件事时只留一条；
>   `.pend-ref-note` 必须 `white-space: normal`（td 继承了 nowrap，长提示会压到日期 / 时间格上）；REF 已入账过的单点审批在前端直接拦，
>   排在「单据对不上」确认之前。测试 `pending-ref-note.test.js`。
> - **进账登记 + 自动配对审批（2026-12-25 用户要求，规矩见 `CONTEXT.md`「进账登记」、`docs/adr/0002`）**：银行 REF 库 = 账上的 `unclaim`，不另建表。
>   `lib/bankIns.js` 登记（`POST /bank-ins`）/ 认领（`convertUnclaimToDeposit`，**同一行** UPDATE 成 deposit）/ 撤回；`lib/slipRef.js` 的
>   `claimForPending` 判配对，`prepareApproval` 配到时**锁户口、跳过运营中限制、金额不同 409**。`bank_ledger.claim_entry_time` 有值 = 认领来的
>   （存原到账时间），`DELETE /ledger/:id` 遇到它走撤回而不是回收站。转换时必须清 `transfer_group_id`，否则被当成拆分批次。
>   人工与自动审批共用 `lib/approvalFlow.js`（预检 → 占位 → 回写 → 写账），**别在路由里另写一份**。
>   `services/autoClaim.js` 订阅 `onPendingChanged` + 30 秒兜底，公司开关 `companies.auto_claim` 默认关，`auto_claim_limit` = 0 是**不限金额**（2026-12-27 用户定）；
>   条件全在 `autoClaimMatch`，**放宽任何一条先改 ADR 0002**。删过流水的单置 `bank_tx_pending.auto_claim_blocked`，绝不再自动。
>   按待审单逐行跑的查询用 `lib/stmtCache.js` 的 `cachedStmt`（逐行重新 `prepare` 曾让 300 张积压的列表从 55ms 涨到 150ms），
>   自动配对先在 SQL 里筛掉没登记的单再逐张看，测试 `bank-ins.test.js` 数着编译次数。查 unclaim 的 SQL 用 `UNCLAIMED_SQL`（写法是为了走部分索引 `idx_ledger_unclaim`）；接单区指纹带同 REF 流水，登记后别人的页面才会刷新。
>   页面：`bank-ins.js`（交易页右栏常驻的登记池 `#bk-pool`）、`bank-ledger.js` 的 `syncClaimLock`（锁 BANK）、支付设置页开关。
>   **登记池取代今日报表（2026-12-27 用户要求）**：交易页不再画 REPORT（`renderReportPanel` / TOTAL WIN/LOSE 那套前端已删），登记弹窗与按钮也没了。
>   **后端 `/daily-report` 与 `loadDailyReport` 保留**——渠道余额、TOTAL BALANCE、对平报警都靠它。名单靠 `GET /pending-tx` 的 `unclaimed_sig` 判断要不要重拉，
>   这个指纹也在接单区指纹里，所以别人登记 / 认领后大家的池马上更新，待审单为 0 时也一样。
>   **登记池就地改（2026-12-27 用户要求）**：点未认领那一笔就地展开，`PUT /bank-ins/:id`（`bankIns.updateBankIn`）只改还没认领的（否则 409 `BANK_IN_GONE`），
>   前端只送真改过的栏。**别改用 `PUT /ledger/:id`**：它会改到刚被认领的 deposit、不收封禁户、改不了钱包标记。
>   后台刷新名单时正在改的那个节点（`editing.el`）绝不重画，只换它前后的行。
>   **名单指纹会变回旧值**（登记一笔又被认领 = 登记之前的指纹）：`syncList` 的 `askedSig` 只表示「正在拉」，拉完必须清掉，
>   否则登记的那台电脑一直挂着已认领的那笔、别的电脑正常。测试 `bank-ins-pool-refresh.test.js`（整份 `bank-ins.js` 跑在假 DOM 上）。
> - **钱包进账（2026-12-27 用户定，规矩见 `CONTEXT.md`「钱包进账」）**：Wantok Wallet 顾客单据与银行的 REF 完全不同，按金额 + 收款户口配，**人按审批，`autoClaim.js` 明确排除，别放开**。
>   `bank_ledger.bank_in_kind='wallet'`、`payer_ref` = 顾客单据的长码。规则都在 `lib/slipRef.js`（`walletClaimsFor` / `resolveWalletClaim` / `findPayerRefConflict`），
>   审批请求带 `claim_ledger_id`（0 = 都不是）。占位除长码外也占银行 REF（`approvalHolds.js` 的 `claimRef`，落库与重启恢复都带），
>   少了它两张钱包单同时审会在盘方上两次分。查钱包候选只在有长码单 / 钱包登记时才跑。测试 `wallet-claim.test.js`。
>   测试 `bank-ins.test.js`、`claim-approve.test.js`、`auto-claim.test.js`（共用 `tests/helpers/bankInsApp.js`）。
> - **高峰不延迟 + 断线自动接回（2026-12-26 用户定，规矩见 `CONTEXT.md`「接单区推送」里的两节，上线清单 `docs/papua-vps-checklist.md`）**：
>   及格线 = 每秒 5 单、突发每秒 20 单 × 60 秒、15 个员工，来单到页面稳态 p99 ≤ 3 秒 / 突发 ≤ 5 秒 / 最慢 ≤ 10 秒，0 次意外断开。
>   - **`lib/readCache.js`**：`GET /api/banks`、`/daily-report`、`/pending-tx`、`/pending-counts` 和指纹共用一份结果，靠 `total_changes()` +
>     `data_version` 判断库动没动过。**给这几个接口加不来自主库的东西（时间、内存状态），必须写进 key 或放在缓存外面**；返回值大家共用，不许改。
>     接单区列表另按「期」共用（`lib/intakeSnapshot.js`）：列表里新加的字段要么进 `pendingTxSignature`，要么进 `GET /pending-tx` 的 token，否则最多旧 5 秒。
>   - **随一天单量变慢的计算不许每个请求都跑**：渠道列表、今日报表走 `pacedRead`（重算 ≤ 主线程约一成），快线按 `TX_BATCH` 分批让出主线程。
>     新加「扫当天全部流水」的接口照这个挂，并拿一小时长跑（`--profile=peak --minutes=60`）看事件循环有没有越来越长。
>   - **`getDb()` 的 `prepare` 会复用语句**：不许用 `iterate` / `pluck` / `raw` / `setReadBigInts`（`read-cache.test.js` 拦）。
>   - **`lib/intakeHealth.js`** 管接单线的超时（4 秒）与重试（1～3 秒；Invalid Access 15 秒 / 1 分钟 / 5 分钟，**别改密**），10 秒没成功 = 断线，
>     随 `/pending-counts` 的 `intake` 给页面。接回时 `catchUpCompleted` 单独补一次已完成的单，不排快线的队。
>   - **接单线会补发请求**（`hedgeMs`，`platform.js` 的 `fetchText`）：平时很快、这次 1 秒没回就再发一个一样的，谁先回用谁。只用于只读的拉单，**回写（`apiCallOnce`）绝不许补发**。
>   - **列表的 REF 提示一次查完**（`slipRef.trackedLedgerByRef`）：条件必须和审批用的 `findSlipRefConflict` / `findUnclaimsByRef` 一致，改一边要改两边，`slip-ref.test.js` 用随机数据比着。
>   - **压测延迟不过先录剖面再改**：`--cpu-prof`（带 `--scenario` 时采最后一个场景恢复后的 40 秒，服务与脚本各一份；这一轮过了临时目录会被删）。
>     脚本一个进程扮演 18 个浏览器，积压 1400 张时曾经自己 95% 忙，量出来的是它的延迟——现在 ETag 相同的回包只解析一次、缩略图照真页面每栏只取前 50 张。
>   - **页面**：`connection-alert.js`（红条 + `alarm.js` 的 `connection` 节奏）、`pending-stream-client.js`（重连 + 45 秒看门狗）。
>     推送带着新指纹，页面直接重拉列表，不再先问计数。
>   - **快线跨午夜**：上次成功是昨天就从昨天拉起（`quickTransactionWindow`）。
>   - **本机 Node 24.15.0 在 Windows 上会随机原生崩溃**（`0xC0000409`，没有任何日志，nodejs/node#62991，24.16 起修了）：连接大量断开时更容易撞上。
>     前面「换 worker 那轮原生崩溃」多半也是它。看到这个退出码先查 `node --version`，别急着改代码。
> - **C STATUS 按选项自动收起（2026-11-23 用户要求：PAPUA 很少用）**：公司在 `bank_c_status_options` 里一个选项都没有
>   （且当天没有 C STATUS 报表行 / 对平告警 / 流水）就收起来，规则只有 `bank-common.js` 的 `BC.usesCStatus` 一份；
>   在支付设置里加一个选项就自动回来。只管显示，**后端口径、对平、月报、Telegram 都不动**。页面在 `body` 上切
>   `no-cstatus`，CSS 收起：调钱弹窗的 C STATUS 栏与说明、拆分调钱的协助方、交易记录页 C STATUS 列（只 `display:none`，
>   单元格留着，手机卡片按 nth-child 定位）；提现 MODE 的「调钱」与转出余额的「别家公司」由 JS 去掉（`<option>` CSS 藏不稳）。
>   **交易页右栏只留 REPORT**：C STATUS 面板桌面上也收进 `#cstatus-drawer`，由报表标题旁的按钮打开（原版只有 ≤700 这样）。
>   测试 `cstatus-visibility.test.js`。
> - 下文提到的生产机、`deploy/`、`DEPLOY.md`、`config.prod.json` 都是**原版 NXC Report 的**。
>   PAPUA 上线前另定服务器与路径，**别照着把 PAPUA 部署到原版那台机器**（`/opt/trader-dashboard`、
>   `/var/lib/trader-dashboard`、R2 桶名都会撞）。
> - 下文的历史记录（11 月的日期、「用户要求」等）都发生在原版，保留作为背景。

> 产品名 2026-11 起改为 **NXC Report**（原「操盘手后台」）。目录、`package.json`、`deploy/*.service`、
> 日志前缀 `[trader-dashboard]` 等内部标识刻意保留旧名。图标资源在 `public/brand/` 与
> `public/favicon.ico`，设计原图存档在 `design-system/brand/`。

本文件供 AI 助手（Claude / Cursor）快速理解项目上下文与开发约束。

## 项目概述

多公司操盘后台：从外部平台 API 同步充值/提现/客户数据，提供实时看板、报表、客户分群，以及支付渠道与账单流水管理。

- **路径**: `C:\Users\junho\trader-dashboard`
- **默认端口**: `3000`
- **时区**: `Australia/Sydney`（`config.json` → `timezone`）
- **数据库**: SQLite `server/db/trader.db`（`better-sqlite3`）
- **默认管理员**: `config.json` → `admin`（勿提交真实 token 到 git）

## 技术栈

| 层 | 技术 |
|---|---|
| 后端 | Node.js ≥20、Express、express-session |
| 数据库 | SQLite + `server/db/init.js` 迁移 |
| 前端 | 原生 HTML/CSS/JS（无框架），页面 HTML 在 `server/index.js` 的 `pageLayout` 内联生成 |
| 同步 | `server/services/sync.js` + `server/services/platform.js` |
| 调度 | `server/scheduler.js`（每公司独立 fast/slow 循环） |

## 目录结构

```
trader-dashboard/
├── config.json              # 全局配置 + 默认公司 API（可被 companies 表覆盖）
├── server/
│   ├── index.js             # Express 入口、路由注册、页面 HTML
│   ├── middleware.js        # requireLogin / resolveCompany / requireAdmin
│   ├── scheduler.js         # 后台同步调度
│   ├── db/
│   │   ├── init.js          # DB 连接、迁移、索引
│   │   └── schema.sql       # 表结构参考（新库初始化）
│   ├── routes/
│   │   ├── auth.js
│   │   ├── data.js          # 看板/客户/交易等数据 API
│   │   ├── companies.js
│   │   ├── banks.js         # 支付渠道 + 账单流水
│   │   └── admin.js
│   ├── services/
│   │   ├── sync.js          # 核心同步逻辑（勿随意改分页/去重）
│   │   ├── platform.js      # 外部 API 调用、ACCESS_DENIED 处理
│   │   └── stats.js
│   └── lib/                 # 业务工具（分群、报表、完整性检查等）
├── public/
│   ├── css/style.css
│   └── js/
│       ├── app.js           # 全局 api()、公司切换、进度条
│       └── *.js             # 各页面脚本
└── sync-state-*.json        # 每公司同步状态（运行时生成）
```

## 启动与运维

```powershell
cd C:\Users\junho\trader-dashboard
npm install
npm start                    # 或 node server/index.js
```

### Cloudflare 临时公网（Quick Tunnel）

```powershell
# 先确保 localhost:3000 在跑
$env:TUNNEL_EDGE_IP_VERSION="4"
& "C:\Program Files (x86)\cloudflared\cloudflared.exe" tunnel --url http://localhost:3000 --edge-ip-version 4
```

- Quick Tunnel URL **每次重启会变**，关掉进程即失效
- VPN（如 Surfshark）易导致隧道不稳定；`DNS local resolver` 报错通常可忽略，看 connectivity pre-check 是否 PASS
- 固定域名需 `cloudflared tunnel login` + 命名隧道，脚本参考 `C:\Users\junho\marketing-bot\setup-cloudflare-tunnel.ps1`

### Windows 注意

- PowerShell **不要用** `&&` 链接命令，用 `;`
- `node --check file.js` 做语法检查
- 部分 JS/CSS 曾被存成 UTF-16；`server/index.js` 启动时会 `ensurePublicUtf8` 自动修复
- ⚠️ 重启服务**不要用** CLAUDE.md 旧写法 `Get-Process node | Stop-Process` —— 那会连带杀掉
  正在跑的编辑器 / Claude Code 会话。按端口精确定位：
  `Get-NetTCPConnection -LocalPort 3000 -State Listen | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force }`

### 运维脚本

| 脚本 | 用途 |
|---|---|
| `scripts/check-api-access.js` | 改完盘方 IP 白名单后逐公司自检，**退出码 0 才允许启动服务** |
| `scripts/print-platform-pending.js` | 真盘方演练第 ① 步：只读打印盘方 PENDING 单（默认 WITHDRAW）的字段清单与样本，**全部打码、没有不打码开关**，只发一次请求。`--company= --type= --status= --days= --rows=` |
| `scripts/probe-platform-paging.js` | 只读查盘方交易列表**每页实际几条、按什么排序、`sDate/eDate` 筛下单还是完成时间**（快线改增量前必跑）。最多 5 个请求、不重试、只打统计不打行内容。`--company= --type= --minutes=` |
| `scripts/vacuumSnapshot.js` | `VACUUM INTO` 打一致快照。库是 WAL，**别直接拷 `.db`**（会丢未 checkpoint 的 WAL） |
| `scripts/skipAllPending.js` | 批量清空 `bank_tx_pending` 积压。默认 dry-run，`--yes` 才写 |
| `scripts/preview-telegram.js` | 把 `/balance` `/blocked` `/today` 各分支渲一遍并打印每行显示宽度，肉眼查排版。只读内存库 |
| `scripts/reset-ledger-for-cutover.js` | 上线切换一次性：清 `bank_ledger`+回收站、待审批标 `expired`（**不删**，否则同步会重新入队）、余额归零。保留 `bank_balance_log`。默认 dry-run，`--yes` 才写；先停服、先 `vacuumSnapshot` |
| `scripts/set-password.js` | 直接改库里的账号密码，密码只从 stdin 读。**搬库后改 `config.json` 不生效**，这是唯一入口 |
| `scripts/fix-pending-entry-date.js` | 更正「审批时入账日期早于平台单日期前一天」的单（护栏 2026-11-14 才上）：只换日期、保留时分秒，pending 与流水一起改、写 `ledger.updated` 审计。默认 dry-run，`--yes` 才写，`--tx=` 只改一单；先 `vacuumSnapshot` |

`skipAllPending.js` 有三条不可回避的前提，详见其文件头注释：**skip 掉的钱永远不进账本**；
**过了本地午夜就转成 `expired` 且无法恢复**（`expireSkippedPendingTx` 按跳过日 `decided_at`
判定，不是平台单日期——按 `tx_time` 判会让往日的单一跳过就几秒内定型，演练里 4 家都这样丢过单）；
**跑之前必须先 `vacuumSnapshot`**，那是唯一退路。
它复用 `skipPendingTx` 逐笔调用以保留审计，**绝不在外层包 `runAtomic`**（会嵌套回滚，见下文）。

备份落在 `server/db/backup-<时间戳>/`，已被 `.gitignore` 挡住 —— 那里面是含 23 万客户
姓名手机号的完整库，**任何情况下都不能进 git**。

## 核心架构

### 多公司

- `companies` 表存各公司 API 凭证；侧边栏 `#company-select` 切换
- `resolveCompany` 中间件设置 **`req.companyId`**（不是 `req.session.activeCompanyId`）
- `customers` / `transactions` / `bank_*` 均按 `company_id` 隔离
- 路由写公司相关逻辑时**必须用 `req.companyId`**
- **每个标签页各管各的公司（2026-11-13）**：本标签页的公司存 `sessionStorage["dash-company"]`，`app.js` 的 `api()`
  每个请求带 **`X-Company-Id`** 头；`resolveCompany` 有头就每次按库复核（operator `hasCompanyAccess`、admin 公司存在），
  **不通过 403 `COMPANY_NOT_ALLOWED`、绝不静默回退到别家**（回退 = 这个标签页的审批写进别的公司），通过也**不写回 session**。
  session 里的 `companyId` 只是「新标签页默认值」= 最后一次手动切过的公司（`POST /api/companies/active`）；
  `loadCompanies` 刻意**不再**每次加载都 POST 它。`fetch` 直调（下载文件）用 `companyHeaders()`，
  **别再用 `location.href = "/api/..."` 下载**——整页跳转带不了头，会拿到默认公司的数据（客户导出曾经这样）。
  测试 `company-per-tab.test.js`
- **admin 也能限定公司（2026-11-13）**：`users.company_scope` = `'all'`（全部公司 admin，默认）/ `'limited'`（受限 admin，
  按 `user_companies`，和 operator 同一条路）。授权判断**只认 `lib/userAccess.js`**（`isFullAdmin` / `isCompanyRestricted` /
  `hasCompanyAccess` …），scope **每次查库、不进 session**，库里查不到的 admin 按受限处理（失败要关门）。
  别再写「`isOperator` 才查公司、admin 直接放行」——受限 admin 就漏了。只给全部公司 admin 的端点用 `requireFullAdmin`
  （新建 / 删除公司、备份、建 admin、设别的 admin 范围）；按 `:id` 改公司的端点必须再查 `hasCompanyAccess`。
  测试里伪造 admin session 时，那个 admin 必须真在库里（见 `company-per-tab.test.js` 的 seed）。
  规矩见 `CONTEXT.md`「账号与公司范围」，测试 `admin-company-scope.test.js`

### 同步（最高优先级：数据准确）

- **Fast lane**（约 6s）：今日 DEPOSIT/WITHDRAW + stats
- **Slow lane**（约 60s）：用户全量/尾部页、完整性校验、修剪
- 每家公司**独立并行**循环，一家公司失败不阻塞其他家
- `platform.js` 检测 `Invalid Access!` → `ACCESS_DENIED`，fail-fast，不污染数据
- `syncIntegrity.js` 做 API vs DB 对账
- 新 DEPOSIT/WITHDRAW 只进**待审批队列** `bank_tx_pending`（`bankApply.js` 的 `enqueuePendingTx`），
  用 `bank_balance_log` 按 `tx_id` 查重。**同步本身不碰余额**——必须有人在后台点「审批」，
  `approvePendingTx` 才会写 `bank_ledger` 并刷新余额
- ⚠️ `sync.js` 的 `applyDepositsToBank`（自动入账）是**死代码，无任何调用**，别照它推断行为
- **审批流水的 `entry_time` 是员工在接单区选的，任何启动迁移 / 同步都不许按平台时间重写它**。
  2026-11-13 删掉了每次启动都这么干的 `repairAutoLedgerTimes`（它让跨午夜单在重启后退回前一天、
  不留审计）。测试 `auto-ledger-time-restart.test.js`

**修改同步逻辑前必须考虑**：分页完整性、去重、公司隔离、重启后 fast-recovery。

### 安全边界（上线前审计留下的约束）

- **CSP 是 `script-src 'self'`**（`lib/securityHeaders.js`）。内联 `<script>`、`on*` 属性、CDN 脚本
  都会被浏览器静默拦下。新脚本放 `public/js/`，第三方库锁版本放 `public/vendor/`。
- **`sessionGuard`（`middleware.js`）每个请求按库复核账号**，所以停用、删除、改密立即生效；
  session 里只存 `password_hash` 的派生标签。写登录逻辑要走 `establishSession`。
- **`/api/banks` 的公司只认 `req.companyId`，不能回退 session**，否则被撤销授权的 operator 还能读写。
- **流水 `status` 校验格式而不是名单**（`isValidStatusValue`），状态可由公司自定义，但它会变成
  前端 CSS 类名。`statusClass` 再过滤一次，挡住库里已有的值。
- **改 `api_url` 必须同时给新 token**（`lib/apiUrlPolicy.js`）。库里的 token 只存不显示，
  但会被发往这个地址：放开它就等于能把 token 发到任意服务器。
- **`NODE_ENV=production` 下，默认密码或弱 `sessionSecret` 拒绝启动**（`lib/startupGuards.js`）。
- **登录旋转验证码（`lib/captcha.js`）的角度只存在服务端**：图用 `@resvg/resvg-wasm` 栅格化成 PNG 再发，
  别改成直接发 SVG 或在前端旋转初始角度——答案会出现在 DOM 里。题目一次性（对错都作废），
  校验在 `limiter.attempt` 之前，过不了验证的请求不占账号的失败额度。
- **`pruneStaleCustomers` 有熔断**：待删超过 `max(50, 5%)` 一个都不删，日志打 `PRUNE BLOCKED`。

### 前端约定

- **改了 `public/js/*.js` / `style.css` 必须同时换 `server/index.js` 里那个文件的 `?v=` 版本号**。线上在 Cloudflare 后面，
  地址不变就会继续拿到旧文件——2026-11-09「只勾 1 户就预选」第一次上线就是漏了这一步，员工那边完全没变化
- **尺寸只用 token**（`DESIGN.md`，2026-11-09 UI 精修）：字号 `--text-*` 8 档（11/12/13/14/16/20/24/32），控件高度
  `--control-h`（36，标准）/ `--control-h-sm`（32，表格行内），≤768 两档自动变 44；≤700 时 `--text-2xs` 变 12。新写死的 px 就是新的「大小不一」
- **改完布局必须跑 `scripts/ui-layout-probe.js`（2026-12-08 用户要求「不要再有这种东西出现」）**：在改到的页面上，
  分别以 1440 / 1100 / 800 / 375 宽度运行（DevTools 贴进去，或用 `javascript_tool`），必须回 `total: 0`。
  只量整页溢出抓不到问题：`.table-wrap` 的 `overflow-x: auto` 会把卡片里被裁掉的列吞掉（支付设置 STATUS 卡就是这样漏掉的）。
  探针还查容器内横滚、文字被裁 / 省略号、按钮 / 表头 / 徽章折行。刻意要横滚的容器标上
  `data-scroll-min="N"`（容器宽度 < N 才允许）、`data-scroll-x="tablet"`（≤1100 允许）或 `"ok"`（始终允许）；
  **不许为了让探针通过而乱加这些属性**。金额列绝不准出省略号（交易记录表靠固定列宽 + 容器查询 `@container`，别改回按视口的断点）
- **没有顶栏**：同步状态 / 中 EN / 主题由 `pageLayout` 放进 `.page-shell` 的第一个子元素 `.page-actions`，CSS 网格把它排到
  **紧随其后的页头**（`.page-toolbar` / `.page-header`）右侧。新页面 body 的第一个元素应当是页头、H1 与侧栏页名一字不差——
  不是页头时开关会单独占一行（操作历史曾因外层包了一层 div，整页被挤进左列）；
  标题下只留讲「数字怎么算」的口径说明
- **侧栏开合没有悬浮按钮、没有汉堡**（2026-11-10）：桌面收起时点侧栏顶上的 logo（`#sidebar-expand-btn`）展开，展开时用同一行右边的
  「<」（`#sidebar-collapse-btn`）收起；平板 701–768 左上角浮的也是 logo（`#mobile-menu-btn`），抽屉里那颗「<」就是关闭。
  logo 只在桌面收起时可点，展开时 `tabIndex=-1`。测试 `server/tests/sidebar-toggle.test.js`
- 全局 `api(url, opts)` 在 `public/js/app.js`，**只接受 2 个参数** `(url, opts)`；后台轮询用 `{ bg: true }`
- **电脑版 C STATUS 是只读输入框 + 完整下拉**（`cstatus-sheet.js` 的 `cstatusDropdownRows`，2026-11-13 用户要「像选 BANK 那样」）：
  调钱 / 待处理 / 拆分协助方 / 转出余额的 `input[data-cstatus-pick]` 在桌面上 `readOnly`、摘掉 datalist，点开 `#cstatus-dropdown`；
  **用户明确不要搜索框、不能新增**（新名字先去设置里加）。手机仍是底部抽屉（带搜索、可「+ 使用」）；流水表格那格（`data-f`）
  仍是 `bank-ledger.js` 自己的浮层。当前值不在选项里（老数据 / 多家）时下拉保留它一项，别删
- Modal 显示用 `classList.add("show")`，不是 `open`
- 页面 HTML 大量在 `server/index.js` 字符串拼接（Unicode `\uXXXX`），改 UI 时注意编码
- 暗色模式：`data-theme="dark"` on `:root`
- 声音报警一律走 `public/js/alarm.js`，不要自己 `new Audio()`（见下）
- **手机宽表 = 卡片 + 底部抽屉**（`public/js/mobile-table-drawer.js`，≤700）：报表页 13 张表的 `<table>` 上写
  `data-m="lead:1 title:2 metric:6,14 meta:3 native:tr[data-month]"`（列号按表头列算，从 1 起）。脚本只给 td 加
  `data-m` 等属性、跟着重渲染补，页面脚本不用改。新加的宽报表照这个挂；**行本身有点击动作的表必须写 `native`**，
  否则手机上点行会弹通用抽屉而不是原动作。测试 `server/tests/mobile-table-drawer.test.js` 数着 `data-m` 的张数。
  抽屉里现拼的表（顾客详情「最近交易」、TOP REFERRAL 推荐人抽屉的下线表）在 JS 字符串里写 `data-m` 也生效，
  脚本靠 body 上的 observer 发现新插入的表；底部抽屉的层级在这两个抽屉之上

### 声音报警 (`public/js/alarm.js`)

全站唯一的报警状态机，由 `server/index.js` 在 `app.js` **之前**注入。四个用户：
`app.js` 的平台待审批、`cross-company-alerts.js` 的别家来单、`bank-ledger.js` 的 C STATUS 未对平、
`balance-alerts.js` 的余额超上限。

**各用各的节奏（2026-11-10 用户要求）**：调用方传 `preset`，节奏只在 `alarm.js` 顶部 `ALARM_PRESETS` 一份。

| preset | 用户 | 节奏 |
|---|---|---|
| `pending` | 当前公司来单 + 别家来单（**共用 key，必须同一个 preset**） | 来单立刻响一遍 → 每 10 分钟再响 → ack 后静默 20 分钟 |
| `reconcile` | C STATUS 未对平 | 立刻响且**一直响（`continuous`，`audio.loop`）**，按 OK 停 20 分钟，到期仍不平接着响 |
| `balance` | 余额超上限 | 立刻响 + 弹通知卡 → 每 10 分钟再响 → 关通知静默 20 分钟 |

不传 preset 是旧默认（静默 5 分钟 → 响一遍 → 每 10 分钟 → ack 静默 20 分钟），只剩测试在用。
**只有 `reconcile` 准许 loop**，那是用户明确要的；别的报警别加 `continuous`——旧实现「一出问题就响到你点掉为止」
正是这个模块要替掉的东西。continuous 的声音跟着阶段走：刷新 / 重建实例时仍是 loud 就接着放，
别的标签页 ack 了下一次 tick 就停。

- **状态必须持久化到 localStorage**（`{ sig, firstSeenAt, quietUntil, firedAt, acked }`，每 scope 一个键）。
  旧实现把 ack 存在内存里，于是**刷新页面就重新开响**——那是「吵」的主要来源，别改回去。
- **`scope` 用函数传**（`() => activeCompanyId` / `reconcileScope`），公司与日期各自独立计时。
- **自带 15s tick**，不依赖调用方的渲染频率：`renderReconcileAlertV2` 只挂在 1 分钟一轮
  （2026-11-10 前是 5 分钟）的 `loadDailyReport` 上，靠它驱动升级会差出一截。
- **signature 决定「是不是同一个问题」**。待审批故意**不把笔数写进 signature**：清掉 2 笔还剩 1 笔
  不该重置静默期，而 0→1 该重置。未对平则用 `reconcileSignature()`（含差额），差额一变就是新问题。
- `onStageChange` 回调会重入调用方的渲染函数（`bank-ledger.js` 有 `reconcileRendering` 守门），
  加新用户时注意别写成无限递归。
- **第三个用户：跨公司来单提醒**（`public/js/cross-company-alerts.js`，在 `app.js` 之后注入）。
  operator 停在 A 时给每家别家建一个报警，**与 `app.js` 当前公司报警共用 key `bank-pending-alarm:<公司>`**，
  切公司就是交接，静默期不重置。交出去的那家只 `dispose`，**绝不 `update("")`**（会 `clearState` 清掉共用 key）。
  数据源 `GET /api/banks/pending-tx/all-companies`（`lib/crossCompanyPending.js`）是 `/api/banks` 里**唯一跨公司读**
  的端点：公司范围每次按 `user_companies` 复核，admin / 只授权一家返回 `enabled=false`，不带客户真名。
  产品规则（一笔一条、5 条上限、已看过按 id 记）见 `CONTEXT.md`「跨公司来单提醒」。
- **第四个用户：余额超上限**（`public/js/balance-alerts.js`，在 `app.js` 之后注入）。全站、只管当前公司，
  不另起轮询：`app.js` 每轮 `/api/banks/pending-counts` 之后派发 `bank-pending-counts` 事件，响应里的
  `over_limit` 来自 `bankAlerts.overLimitAccounts`（纯读，与 Telegram 报警同口径）。signature 用每户的
  `alertedBalance`（= 已报警时的 `alert_fired_balance`），所以「余额涨过上次报警值就重响、同一桶钱来回动不响」
  直接跟着 Telegram 的状态走，前端不另记高点。**有户退出（钱转走）不算新问题**（`balNextSignature` 沿用上一轮
  sig），否则处理掉一户反而把剩下的又吵一遍；新户超标才换 sig。通知卡只有一张合并卡，只在 loud 阶段显示，关掉 = ack。
  声音 `/sounds/transfer-pending.mp3`，三类报警各一个音。测试 `balance-alerts.test.js`、`over-limit-accounts.test.js`。
- 测试 `server/tests/alarm.test.js`：注入假 `now` 与假播放器，**「静默期内一次都不播」和
  「重建实例不重响」两条断言守着默认节奏与持久化**（pending 预设另有一条「重建实例不重响」），
  别为了让新行为通过就删。continuous 的几条（ack 才停、刷新接着响、别的标签页 ack 后停）守着 reconcile。

### 中英切换 (`public/js/i18n.js`)

字典 + 翻译引擎独立成 `i18n.js`，由 `server/index.js` 的替换循环注入 `<head>`（样式表之前），
并在 `</body>` 前插一句 `window.dashI18nApply()` 做一次全量翻译——**在两个 CDN 脚本之前**，
所以首屏绘制出来就是目标语言。`app.js` 的 `setupLanguage()` 只负责绑按钮和起 observer。

**引擎的三条铁律：**

1. **永远从中文原文翻译**。每个文本节点的源文和「我们写出去的值」存在 `WeakMap` 里；
   当前值 ≠ 写出去的值，说明页面脚本重渲染过，当前值就是新原文。
   由此 zh→en→zh 无漂移、重复执行是 no-op、**不需要 `disconnect()` observer**
   （自己的写入靠 `out` 比对识破，页面脚本的变动一条不漏）。
2. **没有子串替换**。查不到的字符串**原样返回**——这是租户数据的护栏。
   历史上的 `i18nReplaceParts` 会把 `Public Bank Amy` 在中文模式下改成 `Public 银行 Amy`。
3. **数据一律 `translate="no"`**。`bank_ledger` 的 remark/name/c_status、
   `bank_status_options.label`、`bank_c_status_options.name`、客户姓名手机、审计 summary/reason
   全部标记；`walk()` 遇到就整棵子树剪掉。标准 HTML 属性，**顺带挡住浏览器自带的自动翻译**。

**改动前必看：**

- `I18N_ATTRS` **永远不要加 `value`**——`readRow`/`parseStatus` 会把显示文本反解析成
  `bank_ledger.status` 再进 `refreshBankBalance`。`i18n.test.js` 有断言守着。
- 文案插了变量（`共 ${n} 笔`）时整个文本节点不是字典 key，要加 `I18N_PHRASES` 规则。
  **反向（en→zh）规则必须锚定数字或中文**，`/^Total (.+)$/` 这种会命中真实数据。
- 枚举映射表（`TYPE_LABELS`/`SEGMENT_LABELS` 等）走字典，不改成 `dashT()` 调用——
  字典由引擎自动重译，`dashT()` 是渲染时快照，切换语言后会留在旧语言。
- Intl 产出的文字（`toLocaleDateString` 的星期）引擎翻不了，需要监听 `language-changed`
  重渲染（见 `home.js` 的 `lastWeekRows`）。`todaySydney()` / `sydneyDateKey()` 的 `en-CA`
  是 ISO 日期键**不是语言**，改了所有日期筛选都会坏。
- 语言偏好只存 `localStorage["dash-lang"]` + 内存缓存，不跟账号走、不入库。

测试：`server/tests/i18n.test.js`（护栏）、`i18n-coverage.test.js`（漏翻棘轮，
`KNOWN_FRAGMENTS` 只许降不许升）。

## 主要页面

| 路由 | 脚本 | 说明 |
|---|---|---|
| `/` | `home.js` | 首页看板 |
| `/transactions.html` | `transactions.js` | 实时交易 |
| `/customers.html` | `customers.js` | 客户列表 + 分群 |
| `/bank-ledger.html` | `bank-ledger.js` | 交易（原「当日流水」）：运营中渠道列表（勾实时收款、余额/上限进度条，点行去交易记录）+ 列表底部 TOTAL BALANCE + 右侧进账登记池（PAPUA 2026-12-27 起取代今日报表，C STATUS 收在抽屉里）+ 接单区（平台单审批 / 已跳过）+ 调钱 |
| `/bank-channels.html` | `bank-channels.js` | 支付渠道：全部渠道汇总 + 运营中 / 封禁中 / 已归档 + 渠道编辑 / 转出余额 |
| `/bank-transactions.html` | `bank-ledger.js`（`data-view="records"`） | 交易记录：流水表（渠道 / STATUS / 搜索筛选、编辑、最近删除、OPERATOR 列） |
| `/company-settings.html` | `company-settings.js` | 公司/API + 各公司 Telegram Bot（admin） |
| `/telegram-settings.html` | `telegram-settings.js` | 总控 Bot、总开关、运行参数、推送状态（admin） |

> 2026-11 拆页：原 `/bank-accounts.html`（`bank-accounts.js`）拆成侧边栏「流水记录」分组下的当日流水与支付渠道，旧地址 302 到当日流水（`#channels` 再转去支付渠道）。两页共用的格式化、STATUS 词表与余额口径在 `bank-common.js`。operator 只能进这两页（11-10 起加上交易记录共三页；`server/index.js` 的 `OPERATOR_PAGES` 与 `app.js` 的 `loadUser` 是同一份名单）。接单区常驻当日流水页：后台刷新只做增量，员工动过的行（`data-dirty`）绝不重画，被别人处理掉的只标灰；刷新时切页签必须带 `{ silent: true }`，否则会把平台待审批报警顺手 ack 掉。

> 2026-11-09 当日流水重排（11-10 已被下一段部分取代：点行不再筛流水）：顶上是**运营中银行列表**（`renderBankList`），下面才是 4 个 KPI；「当前公司 / 流水日期 / 同步状态」那一行删了。**银行列表、接单区与今日报表都不折叠**
> （银行列表当天加过整块收起又去掉了，启动时清掉旧的 `localStorage["bk-banklist-collapsed"]`）；支付渠道页每行详情**默认收起**，点行尾 ▸ 才展开、才拉（`bkdExpanded`，换公司清空），展开过的靠 `bkdDetailCache` 按签名复用，别改回每次重画都重拉。

> 2026-11-10 再拆：「当日流水」改名**交易**（地址、`data-page="bank-ledger"`、脚本名都不变），流水表搬到新页**交易记录**
> `/bank-transactions.html`（侧栏在支付渠道下面，进 `OPERATOR_PAGES`）。两页共用 `bank-ledger.js` 与同一份 `BANK_LEDGER_SCRIPTS`，
> 按 `.bkv2[data-view]` 分流（`IS_RECORDS`）：交易页 KPI 永远全部渠道、不读 `?bank=`，点渠道行 / 对平告警点名字都**跳去交易记录**
> （`?bank=` / `?q=`）；交易记录页不跑接单区轮询（`refreshPendingBadge` 直接返回，角标与报警声靠 app.js）。
> 交易页的渠道列表一行四格：实时收款勾 | 标签 + BANK BRANCH / NAME | **余额 / 上限**（上限 = `alert_threshold`，余额用
> `bankDisplayBalance` 与报警同口径，`BC.limitLevel` 分 <70 / 70–90 / ≥90 三档色，阈值 0 显示「未设上限」）| BALANCE / COUNT / OUTFLOW。
> 银行资料与 Copy info 只留在支付渠道页。**OPERATOR 列**的名字来自审计表（`lib/ledgerOperators.js`，`GET /ledger` 批量补
> `created_by` / `created_by_system` / `updated_by`）：引用该 ledger id 的最早事件是录入 / 审批人，最新 `ledger.updated` 是最后修改人，
> 审计上线前的老流水显示「—」。`bank_ledger` 刻意不加操作人列。测试 `ledger-operators.test.js`、`bank-split-pages.test.js`。
> 同日按运营 Excel 对了一遍今日报表：REPORT 最底下加 **TOTAL WIN/LOSE**（= DEPOSIT + WITHDRAW，用后端现成的 `totals.win_loss`）；
> **TRANSACTION 改成「deposit / amopay / withdraw 以外的流水笔数」**（以前是带 USERNAME 的笔数，永远 ≥ DEP COUNT，和 Excel 对不上）。
> 顶上原来的四个 KPI 卡片（全部 BALANCE / 入账 IN / 出账 OUT / HELP TRF）**删掉**：IN / OUT / HELP TRF 只是当天流水三列的合计，
> 和交易记录页表格的 TOTAL 行重复，还常被拿去和累计余额相减。总余额照 Excel 挪到渠道列表底部一行 **TOTAL BALANCE**
> （`totalBalance()` → 后端 `total_balance`，口径不变）；交易页因此不再调 `loadSheet`（开头 `if (!IS_RECORDS) return`）。
> 口径表见 `CONTEXT.md`。Excel 左边的勾（它的 TOTAL BALANCE 只合计勾上的户）**用户明确说不跟**，后台的勾仍是实时收款、总余额仍算全部运营中非 PG 户。

> **实时收款银行**（`bank_accounts.live_receiving`，`lib/bankLiveReceiving.js`）：在交易页**渠道列表每行最左的勾**，最多 3 个「现在正在收款的户」
> （2026-11-09 起取代「使用中」：不用的户直接封禁，只要求运营中），
> 充值单的 BANK 下拉只列它们，**恰好勾 1 户时预选它、勾 2～3 户不预选**（2026-11-09 用户要求），末尾「其他渠道…」展开完整列表；一个没勾就是完整列表（不预选）；提现不受影响。
> 只能经 `PUT /api/banks/live-receiving` 整组替换（注册在 `PUT /:id` 之前），**不进 PUT 白名单**——逐户开关时两人同时勾
> 会各自通过「≤ 3」变成 4 个。封禁 / 归档在同一条 UPDATE 里清零，解封不恢复。改动写审计
> `bank_account.live_receiving`。它只决定下拉列谁，**绝不自动审批**。测试 `server/tests/live-receiving.test.js`。

## 支付渠道 & 账单流水 (`/api/banks`)

### 表

- `bank_accounts` — 银行账户。`active` 是遗留列（原「使用中」，2026-11-09 取消），无任何读者、不在 PUT 白名单，
  封禁 / 归档时照写 0；「在用」看生命周期（运营中），「正在收款」看 `live_receiving`
- `bank_ledger` — 账单流水
- `bank_balance_log` — 已处理充值 tx_id（防双计）

### API

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/banks` | 账户列表 + 流水统计 |
| GET | `/api/banks/summary` | 右侧汇总面板 |
| GET | `/api/banks/ledger` | 流水分页（JOIN 查询用 `l.company_id` 避免歧义） |
| POST/PUT/DELETE | `/api/banks/ledger/:id` | 流水 CRUD，会联动账户余额 |
| GET | `/api/banks/suggestions` | 银行名自动补全 |

### 前端快捷录入（`bank-ledger.js`）

> ⚠️ 下表已过时：页面上没有这些按钮了，`startAdding` 没有任何调用方。新流水目前只来自
> 审批和调钱，表格里只能编辑已有行。`POST /api/banks/ledger` 接口本身还在，照样要守校验。

| 按钮 | mode | 字段 |
|---|---|---|
| + 入账 | `in` | TIME, BANK(可选), STATUS(入账列表), C STATUS, IN 金额, REMARK |
| + 出账 | `out` | 同上，OUT 金额 |
| + HELP TRF | `ht` | 方向, TIME, BANK(可选), C STATUS, TRANS ID, USERNAME, NAME, HELP/TRF 金额, REMARK |
| + 其他 | `null` | 完整表单 + 方向切换 |

**STATUS 分组：**

- 入账: deposit, cash in, new, unclaim, redeposit（调钱入账没有 bank transfer，它只作为两户互转的另一半自动产生）
- 出账: withdraw, wrong, cash out, give back, expenses, exchange, bank trf, redeposit（只在调钱弹窗）
- **redeposit 任何入口都不绑银行、不动余额**（`submitTransfer` 忽略 BANK，见 `CONTEXT.md`「REDEP」）
- **adjustment（余额校正）只动余额、不进任何报表**，只能由 admin 经 `POST /api/banks/:id/adjust` 写入，
  通用流水接口拒收、拒改（见 `CONTEXT.md`「余额校正」）。日报靠 `bankReport.ADJUSTMENT_STATUS` 跳过它，
  新加按「其余所有 status」计数的汇总时记得也跳过

**HELP TRF 保存逻辑：**

- 入账 → `trf_amount`，status = `bank transfer`
- 出账 → `help_amount`，status = `bank trf`
- ~~跨公司代操作：BANK ACC 可留空，C STATUS 填对方公司~~ 2026-11-12 起 `bank trf` / `bank transfer`
  **只表示本公司两户互转、永远不带 C STATUS**，见下文「两户互转」与 `CONTEXT.md`
- 落哪个字段由 **status** 决定（`bank-ledger.js` 的 `splitHelpTrf` + `OUT_STATUSES`），
  不看金额正负。所以 status = `withdraw` 时 HELP TRF 列的钱一定进 `help_amount`

### 两户互转（bank trf / bank transfer）

规矩见 `CONTEXT.md`「两户互转」（2026-11-12）。代码上要知道的：

- **写账只有一份**：`bankApply.insertInternalTransferPair`（「从」bank trf 出 + 「到」bank transfer 入，同组、
  C STATUS 空），调钱弹窗的 `submitTransfer` 与 `drainBannedAccount`（转回本公司户口）共用。审计 refs 用
  `internalPairRefs`，两条都登记，否则交易记录页 OPERATOR 列「到」那条显示「—」。
- **校验在 `upsertCStatusOptions` 之前**：那一步不在事务里，拒绝的请求也会留下新选项。
- **删除 / 恢复成对**：`ledgerRowsToDelete` / `deletedRowsToRestore` 决定一起删、一起恢复的行；
  审批组（`auto_generated = 1`）仍整组删、逐行恢复。带组号的单条老 bank trf 只删它自己。
- 调钱入账不再有 `bank transfer`（`TRANSFER_IN_STATUSES`、前端 `IN_HELP_STATUSES`）；默认 STATUS 是
  `cash out` / `cash in`；转出封禁户余额给别家记 `cash out`。`POST /api/banks/ledger` 没拦，页面上没有入口。
- 测试 `bank-internal-transfer.test.js`（服务端）、`transfer-modal.test.js`（弹窗提交数据）。

### C STATUS 表的方向（与银行余额相反，别改平）

C STATUS 表记的是**我方相对这家对方公司的净收支**，不是资金流向 —— 这是它和余额
（`NET_EXPR`）唯一的分歧点，也是最容易被"顺手改一致"的地方：

| 列 | 走谁的账户 | C STATUS 记 |
|---|---|---|
| IN / OUT | 我方 | 按实际方向 |
| HELP TRF → `help_amount`（对方替我付）| 对方 | **IN**（我欠对方） |
| HELP TRF → `trf_amount`（对方替我收）| 对方 | **OUT**（对方欠我） |

即 `bankReport.js` 的 `cStatusTotalsForCompany`（SQL）和 `companyMap`（逐行累加）两处，
help/trf 与 `NET_EXPR` 是**对调**的。**BANK ACC 填不填只决定余额，不改变这里的方向。**
两处必须同口径：一个喂页面 `companyRows`，一个喂跨公司对平；只改一处会让
`reconcileAlerts` 凭空冒出差额。月报的往来账页（`lib/companyExpenses.js`，COMPANY EXPENSES）
是第三份同口径的 SQL，`company-expenses.test.js` 断言它逐格等于 `companyRows`——翻转口径时三处一起改。对平判据 `current.total + counterparty.total === 0`
在双方同步翻转后不受影响。

REPORT 的 STATUS 汇总（WITHDRAW / CASH OUT / DEPOSIT …）**照常计入 HELP TRF**，
金额和笔数都算 —— Excel 的 WITHDRAW 合计含那几笔，漏掉就永远对不上。

测试 `server/tests/bank-c-status.test.js` 守着以上每一条。

## Telegram 余额报警与查询

每公司一个独立 Bot（token 在 `companies` 表，「公司 / API」页可改）+ 一个总控 Bot（token、
白名单与全局开关在 `app_settings` 表，「Telegram 设置」页可改）。命令：`/balance [公司|all]`、
`/blocked [公司|all]`、`/today [公司|all]`、`/myid`、`/help`。**全部配置都在后台改、即时生效、
不读 `config.json`、不用重启。**

**`/balance` 只给在跑着的账户**（运营中 + PaymentGateway 两组），底部一行粒数总结
（`人头 N 粒 · 幽灵 N 粒 · PG N 粒`，概要模式则是每家一列 `3人/1幽`）。封禁账户整组归
**`/blocked`** —— 它和每周一那份待清理汇总共用同一套采集与版式（两组划分、封禁天数、
行尾的 `人`/`幽`/`PG` 类型标）。三条命令的参数规矩完全一样（`telegramBots.js` 的
`renderForArg`）：不带参数按公司数决定概要/明细，`all` 全展开，其余当公司名解析且**只在
本 bot 的公司里找**。

| 文件 | 职责 |
|---|---|
| `server/lib/appSettings.js` | 全局设置访问器（`app_settings` KV 表），校验与默认值只有这一份 |
| `server/lib/bankAlerts.js` | 阈值判定状态机 + 复位时排撤回任务，写 `telegram_outbox`。**纯 DB，绝不发 HTTP** |
| `server/lib/telegramFormat.js` | 排版工具（显示宽度、截断补白、转义、`<pre>` 表格）。纯函数零依赖 |
| `server/lib/telegramRender.js` | `/balance` `/today` 的消息渲染，总控与公司 Bot 共用 |
| `server/lib/bankCleanupReport.js` | 封禁渠道「待清理」的采集与版式；**每周一自动汇总与 `/blocked` 两个入口共用** |
| `server/lib/bankLifecycle.js` | 生命周期三态 + `account_kind` 的「怎么读给人看」（`kindOf` / `KIND_TAGS`） |
| `server/services/telegram.js` | Bot API 客户端（原生 fetch + 退避 + 429 retry_after + 4096 分条） |
| `server/services/telegramBots.js` | 出站发送与撤回、long polling、命令分发、热更新 |
| `server/routes/admin.js` | `/api/admin/telegram*` 四个端点（挂这里因为 `router.use(requireAdmin)` 已全局生效，且在 `resolveCompany` 之前，天然无公司上下文） |

**总开关（`enabled`）关掉时，`processOutbox` 必须直接 return，绝不能走 `deliver()` 把行标成
`skipped`** —— 边沿触发状态 `alert_fired_at` 已经置位，消息被丢掉之后余额继续超标也不会再报，
那个账户就被永久静音了。留在 `pending`，重新打开时补发（超过 24 小时的标 `expired`）。
**撤回任务（`kind='retract'`）同样留在 `pending`，并且刻意不参与那个 24 小时过期**——理由见
下面「复位时的撤回」。

**改这块前必须知道的四件事：**

1. **报警判定挂在 `refreshBankBalance()` 内部**（`lib/bankReport.js`）——它是全项目唯一的余额
   写入路径，所以 5 个调用点一行都不用改。修数据脚本传 `{ alert: false }` 跳过。
2. **绝不在事务内发网络请求**。`refreshBankBalance` 运行在 `runAtomic` 事务里，报警只往
   `telegram_outbox` 表写一行（回滚时一起回滚），发送由事务外的 flush 循环做。也因此这里
   **不能调 `runAtomic`**：`banks.js` / `bankApply.js` 那两份拷贝没有嵌套保护，嵌套调用的
   `ROLLBACK` 会把外层写入一起回滚（只有 `auditLog.js` 那份有保护）。
   **撤回受同一条约束**：复位时只排一行 `kind='retract'`，`deleteMessage` / `editMessageText`
   由事务外的 flush 循环发。`bank-alerts.test.js` 里「整条复位路径一个 HTTP 请求都不发」那条
   断言（把 `globalThis.fetch` 换成会抛的桩）就是守这个的。
3. **报警余额必须用 `displayBalanceForAccount()`**，不能用 `bank_accounts.balance` 那一列。
   前者跟随账户的 `reset_daily_balance` 并带 `entry_time` 上界，与页面日报一致；后者是无上界的
   累计值，存在未来日期流水或每日归零账户时两者不等。`bank-alerts.test.js` 有断言守着这条。
4. **`/balance` 与 `/blocked` 的余额口径刻意不同，别去「修平」**。`/balance` 用
   `displayBalanceForAccount`（当日口径，与页面 KPI 一致）；`/blocked` 走 `collectCleanupQueue`
   的 `balanceFromLedger`（无上界累计，与归档闸门一致）。同一个每日归零的封禁户在两条命令里
   数字不一样是**对的**：那里问「今天在跑的钱有多少」，这里问「这户里还有没有钱，任何时候」。

### 触发规则

**跨越阈值报一次 → 超标期间每当余额比上次报警时更高就再报一次 → 跌回阈值下自动复位，
并把这一轮发出的报警全部从聊天里撤回。**

状态存 `bank_accounts` 的三列：`alert_fired_at`、`alert_fired_date`（专治每日归零账户跨午夜
漏报）、`alert_fired_balance`（上次报警时的余额，就是「再涨一次」的比较基准）。不变量是
**`alert_fired_at = '' ⇒ 另外两列也为空`**，所以复位一律走 `clearFired` 那一份，调用方自己抄
一遍 UPDATE 早晚会漏掉新加的列。三列**都不在 PUT 白名单、也不在审计字段里**，否则可以伪造
已报警状态、或伪造一个极高的 `alert_fired_balance` 把账户永久静音。

比较基准刻意是「上次报警时的余额」而不是「上一笔流水前的余额」：阈值 200、在 400 时报过
之后，转走 50 变 350、再进 20 变 370 都不再响，直到涨过 400——同一桶钱来回动不是新信息。
判定必须写成 `fired && cents(balance) <= cents(account.alert_fired_balance)`，**前半截那个
`fired` 不能省**：每日归零账户跨日时 `isFired` 已经是 false，靠它昨天那个高点才不会把今天
第一笔吞掉（那一列此刻还是昨天的残值）。`bank-alerts.test.js` 有专门一条守着。

也刻意**不做合并间隔 / 最短间隔**：真实数据上近 7 天 29 个设了阈值的账户也只从 3 条变 8 条，
节流唯一的作用是制造「该响的那条被压掉」。

### 复位时的撤回

钱转走之后那条 ⚠️ 已经不成立了，留在聊天里只会误导人。所以复位时把这一轮发出的报警撤掉。

- **只排队不发包。** `clearFired` 运行在调用方的事务里，只往 `telegram_outbox` 插一行
  `kind='retract'`（随外层事务回滚）。真正的 `deleteMessage` / `editMessageText` 由事务外的
  `telegramBots.deliverRetract` 做。四个复位入口（阈值停用 / 阈值变更 / 账户封禁归档 /
  跌回阈值下）共用 `clearFired` 这一个口子，各自抄一遍早晚漏一处。
- **撤哪些**：`telegram_sent_messages` 里该账户 `retracted_at = ''` **且
  `outbox_id < 该 retract 行自己的 id`** 的全部。自增 id 天然就是「这一轮」的水位线，所以
  不需要任何显式轮次字段；**没有这条水位线**，撤回任务失败重试期间余额又超标发的新警会被
  旧任务一起删掉。
- **删不掉就改。** Telegram 只允许机器人删**不足 48 小时**的消息（这条限制对删自己发的消息
  同样适用）；`editMessageText` 没有时间限制，所以超时的退路是把原消息就地改成一行
  `✅ 已处理 · <渠道>`，不是放弃。两者都不成立时（`gone` / `unavailable`）按「目的已达成」
  收尾，**绝不无限重试**。找不到 bot（token 被清空）则按失败重试，**绝不标成已撤回**——标
  错了就再也没人会来撤它。
- **`expireStalePending` 刻意跳过 `kind='retract'`。** 24 小时那条线是为了「关几天再打开别被
  几百条过期报警轰炸」，而撤回不产生任何通知，迟到的撤回依然是对的动作。过期掉只会让一条
  已经不成立的 ⚠️ 永远留在聊天里。
- `telegram_sent_messages` 必须是独立表，不能是 outbox 上的一列：一行 outbox 发到多个
  (bot, chat)、每条还可能被 `chunkMessage` 切成多条，而 `deliver` 刻意不逐 chat 记录投递进度
  （重试会给已成功的 chat 再发一遍）。真实消息数比收件人数多，只能按真正记下的 message_id
  逐条撤。落库失败只 `console.warn`，**绝不能因此把已发成功的消息判成失败**——那会重发。

### 消息排版（`lib/telegramFormat.js`）

Telegram 正文是**比例字体**，纯文本靠空格对齐在手机上一定歪。所以所有出站文案走 HTML
`parse_mode`，需要成列的部分放进等宽 `<pre>` 块。四条铁律：

1. **每个消息块必须自带成对闭合的 `<pre>`，且不超过 `MAX_BLOCK_CHARS`（3000）。**
   `chunkMessage` 在单块装不下时按行切，切在 `<pre>` 中间 Telegram 直接返回 400，整条消息
   发不出去。`telegramRender.splitSection` 负责这个保证（续块标 `（续）`）。
   `telegram-render.test.js` 里「`<pre>` 成对」和「150 个账户拆块」两条断言守着它。
2. **补白按显示宽度算，不是 `String.length`** —— 中文一个字两格。只有 `displayWidth()` 这一份
   宽度表，`escapeHtml` 之后再补白会把 `&amp;` 当 5 格宽，所以**转义只在 `pre()` / `escapeHtml()`
   这两个出口做**，渲染过程一路用原文。
3. **`<pre>` 里的 emoji 只准放行尾**（`renderTable` 的 `flag`）。emoji 的等宽宽度各平台不一致，
   放中间会把后面的列顶歪。页眉的 💰 📊 ⚠️ 都在 `<pre>` 外面。
   ⚠️ **`flag` 不占 `renderTable` 的宽度预算，但照样占手机屏幕。** `/balance` 的 ⚠️ 只偶尔出现
   还能忍；`/blocked` 每行都挂类型标，所以它把 `maxWidth` 让出 3 格（`ENTRY_TABLE_WIDTH`），
   含标之后才落回 `TABLE_MAX_WIDTH`。每行都有 flag 的表都得这么让。
4. **`telegram_outbox.parse_mode` 跟着行走**，不是发送时统一决定。升级前积压在 `pending` 的老行
   是未转义纯文本，一律按 HTML 发会让含 `&` 的银行名 400。另外 `sendMessage` 还有一层兜底：
   Telegram 报 `can't parse entities` 时立刻 `stripHtml` 无 parse_mode 重发一次（这类 400 是
   确定性的，`tgApi` 里单独识别，不走 4 次退避）。**报警掉一条就等于那个账户被永久静音，
   不能只靠「我们转义对了」这个假设。**
   撤回时的 `editMessageText` 则**刻意不带 parse_mode**：那一行（`✅ 已处理 · <渠道>`）没有
   要对齐的东西，纯文本就不必操心渠道名里的 `&`，也不会掉进上面那条降级路径。
   `deleteMessage` / `editMessageText` 的确定性 400（消息已被人手删、超 48 小时、正文没变化）
   同样在 `tgApi` 里单独识别成 `TELEGRAM_BAD_REQUEST`，由 `retractFailureKind` 分类。

信息量上的取舍：总控 Bot 查全部公司时 `/balance` `/today` `/blocked` **默认只给概要**（每家
一行小计 + 仅点名超标账户），明细要 `/balance <公司>` 或 `/balance all`。4 家公司全展开是上百行，
没人读——这正是重排之前的样子。公司 Bot 只有一家，永远给明细。`resolveCompanyArg` 只在
`bot.companies` 里解析参数，**不能靠传参数越权查别家**。

`/blocked` 查不到封禁渠道时**必须回一句 `✅ 无封禁渠道`**，不能静默——那和每周一主动推送
里「无待清理就不发」是两回事：主动推送的 ✅ 是纯噪音，而对一条显式命令留空就是歧义，用户
分不清是真没有还是坏了。`/balance` 末尾的 `封禁渠道详情：/blocked` 只在真有封禁户时才出现，
且刻意不带笔数与金额——数字留给 `/blocked`，否则 `/balance` 又开始回答封禁的问题了。

排版预览：`node scripts/preview-telegram.js` 把三条命令的各种分支渲一遍，每行前面打印
`displayWidth`，用来肉眼确认 `<pre>` 里的行没超 `TABLE_MAX_WIDTH`。只读内存库，不碰真库。

## 开发原则（给 AI）

1. **数据准确 > 功能炫技** — 同步、余额、流水不能双计或漏计
2. **最小改动** — 只改需求相关文件，保持现有命名与风格
3. **公司隔离** — 所有 DB 查询带 `company_id`
4. **不提交密钥** — `config.json` 含 API token，勿写入 git/文档明文
5. **改 `index.js` HTML** — 长字符串用 Node 脚本替换，避免 PowerShell 转义问题
6. **改完重启** — 按端口停进程（见「Windows 注意」）后重新 `node server/index.js`

## 常见问题

| 现象 | 原因 / 处理 |
|---|---|
| 账单流水空白 | JOIN 查询 `company_id` 未加表别名 `l.` |
| 保存银行/流水无反应 | 路由用了错误的 companyId 字段 |
| Modal 点不开 | JS 用了 `open` 而非 `show` |
| 同步全部异常 | API `Invalid Access!`；检查公司 token / VPN |
| Telegram 不推送 | 看 `telegram_outbox` 表：`skipped` = 没配收件 chat；`failed` = 看 `last_error` |
| Bot 不响应命令 | chat 不在白名单会**静默丢弃**；先发 `/myid` 拿 id 填进公司设置页 |
| Bot 日志报 409 | 同一个 token 被另一个进程（如 demo 实例）抢 getUpdates |
| 报警撤不回 | 看 `telegram_sent_messages.retract_method`：`edit` = 超 48 小时退到了编辑（正常）；`gone` = 消息已被人手删；`unavailable` = 删不掉也改不动；空 + 对应 outbox 行 `failed` = 找不到 bot / token 被清空 |
| 新设置页 operator 也能进 | 忘了加进 `server/index.js` 的 `ADMIN_ONLY_PAGES` |
| 重启后今日数据为 0 | 等 fast-recovery 或手动触发同步 |
| cloudflared 断开 | node + cloudflared 进程都停了，需分别重启 |
| EADDRINUSE :3000 | `netstat -ano \| findstr :3000` 杀占用 PID |

## 相关项目

- `C:\Users\junho\marketing-bot` — 独立的营销爬虫/定时任务项目，与本后台**不是同一应用**，但含 `setup-cloudflare-tunnel.ps1` 可复用。
