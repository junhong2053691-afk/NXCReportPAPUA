# CONTEXT — 领域术语表

本文件只记**词的定义与口径**，代码结构见 `CLAUDE.md`。同一个词在不同页面口径不同时，两边都写在这里。

## 账号与公司范围

2026-11-13 用户定。文档里写「仅 admin 可见」的页面，受限 admin 也能进，只是只看得到自己范围内的公司。

| 术语 | 定义 |
|---|---|
| **operator** | 只能进银行三页（交易 / 支付渠道 / 交易记录），只看 `user_companies` 里授权的公司 |
| **全部公司 admin** | `users.company_scope = 'all'`（默认，现有 admin 都是）。看所有公司，能做所有事 |
| **受限 admin** | `company_scope = 'limited'`，只看 `user_companies` 里勾的公司，至少一家。后台各页照常能进，数据只到这几家 |
| **受限 admin 能做** | 改自己范围内公司的「公司 / API」设置（含公司 Telegram Bot）；管自己范围内的 operator（只看得到、只能改「授权公司全部在范围内」的 operator，给他勾的公司也只能在范围内）；总控 Telegram 设置 |
| **只给全部公司 admin** | 新建 / 删除公司、数据库备份、新建 admin、给别的 admin 设公司范围 |
| **范围规矩** | 谁都不能改自己的范围；受限 admin 不能改任何别的 admin；至少保留一个全部公司 admin |

## 月报（MONTHLY REPORT › REPORT）

数据源只有 `bank_ledger`（已审批流水，HELP TRF 计入，按 `entry_time` 悉尼墙上时间分日），
只看当前公司，仅 admin 可见。口径实现只有一份：`server/lib/monthlyReport.js`。

| 术语 | 定义 |
|---|---|
| **DEP / TOPUP** | 状态 `deposit` + `new` + `amopay` + `unclaim` 的入账金额（`amount_in + |trf_amount|`，与日报的 `inTotal` 同算法）。TOPUP 就是 DEP。**含 `unclaim`**（2026-11-14 起，见下文「UNCLAIM 计入 DEPOSIT」） |
| **WD** | 状态 `withdraw` 的出账金额（`|amount_out| + |help_amount|`），显示为正数 |
| **WIN/LOSE** | `DEP − WD`，站在公司角度：正 = WIN（公司赚），负 = LOSE。**不扣** WRONG / EXPENSES |
| **WIN RATE** | `WIN/LOSE ÷ DEP`；DEP = 0 时为「—」。合计行用合计相除，**不是**每日百分比的平均 |
| **UNCLAIM** | 状态 `unclaim` 的入账金额，单列当明细看。**已含在 DEP 里，别再相加** |
| **WRONG** | 状态 `wrong` 的出账金额（转账 / 操作失误亏损），正数显示 |
| **EXPENSES** | 状态 `expenses` 的出账金额（开销）**+ 当天的封禁户余额变动**（见下文「封禁户余额」），正数显示；从封禁户收回钱的日子可能是负数 |
| **EXCHANGE** | 状态 `exchange` 的入 + 出金额（换钱总额，**正数**），与日报 REPORT 的 EXCHANGE 同口径、逐分相等（2026-11-12 用户要求）。不看 C STATUS，**不进** WIN/LOSE 或任何别的列 |
| **DEP单 / WD单** | 上面 DEP 那组状态（含 `unclaim`）/ `withdraw` 中金额 > 0 的笔数 |
| **总单** | DEP单 + WD单 |
| **UNIQUE CUST** | 当天有 `deposit` / `new` / `amopay` 流水的不同 `username` 数（当天充值顾客数）。**不算 `unclaim`**（2026-11-14 用户定，DEP 加了 unclaim 但这里不跟）。按 `TRIM` 后原样比较，区分大小写，与日报一致 |
| **合计行** | 所有列都是每日相加（UNIQUE CUST 因此是人次，不是去重人数）；只有 WIN RATE 用合计相除 |

年视图：每月一行，各列为该月合计（同上口径），末行年合计。

## 与「支付渠道」日报的口径差（刻意不一致，别去「修平」）

`server/lib/bankReport.js` 的 `computeBankDailyReport` 对应运营的 Excel，口径不同：

| 指标 | 日报 | 月报 |
|---|---|---|
| DEPOSIT 金额 | `deposit + new + unclaim` | `deposit + new + amopay + unclaim` |
| DEP COUNT | `deposit + amopay + unclaim` | `deposit + new + amopay + unclaim`（与金额同一组） |
| UNIQUE CUST | 当天任何带 username 的流水（含提现）去重 | 只数 `deposit` / `new` / `amopay`（不算 unclaim） |
| TRANSACTION / 总单 | TRANSACTION = `deposit` / `amopay` / `withdraw` **以外**的所有流水笔数（带不带 username 都算；2026-11-10 按 Excel 确认；**不含 `adjustment`**，见「余额校正」）。**unclaim 照旧算在里面**（2026-11-14 用户定，虽然它进了 DEP COUNT） | 总单 = DEP单 + WD单（正好相反：只数充值提现） |
| WIN/LOSE | `TOTAL WIN/LOSE` = DEPOSIT + WITHDRAW（`totals.win_loss`，WITHDRAW 是负数），显示在 REPORT 最底下 | `DEP − WD`，DEP 含 amopay |

同一天两个页面的 DEPOSIT 数字不一样是**对的**。要统一须先和运营对齐 Excel。

### UNCLAIM 计入 DEPOSIT（2026-11-14 用户定）

以前两边的 DEPOSIT 都不含 `unclaim`，现在都含（金额与笔数），历史日期按新口径重算。

| 规则 | 说明 |
|---|---|
| **为什么不会重复** | unclaim = 钱到了还不知道是谁的。顾客来认领时员工**删掉那笔 unclaim**、再按顾客审批一笔 deposit（入账日期选回原来那天），同一笔钱任何时候账上只有一行 |
| **UNCLAIM 格 / 列照留** | 日报右栏 UNCLAIM、月报 UNCLAIM 列与导出列原样不动，当「DEPOSIT 里有多少还没认领」的明细看。**别再和 DEPOSIT 相加** |
| **跨天认领** | 审批护栏（入账日期不得早于平台单日期前一天）挡住选回原日期时，就记允许的日期，**不放宽护栏**。代价是 unclaim 那天的 DEPOSIT 事后变少、认领那天变多，可以接受 |
| **不变的** | 余额（unclaim 照旧绑银行、动余额）、日报 TRANSACTION（仍算 unclaim）、两边 UNIQUE CUST、Telegram `/today`（读平台数据，不读流水） |

日报 REPORT 的 **EXPENSES 同样含封禁户余额变动**（负数显示，与月报逐分相等），但**笔数只数 `expenses` 流水**——
卡住的钱不是一笔流水。数字下面另起一行「其中封禁 X」，接口字段是 `totals.blocked_expense` / reportPairs 的 `leftBlocked`。

日报 REPORT 里另外三条看着像 bug、其实是 Excel 口径（2026-11-06 与运营确认，`daily-report-status.test.js` 守着）：
**GIVE BACK** 单独一行、负数；**EXCHANGE** 显示正数（换钱总额），与其他出账类不同号；
**REDEP** 只记笔数，手工录的 REDEPOSIT 入账金额只进余额、不进任何汇总行。

## 封禁户余额（计入 EXPENSES）

2026-11-09 用户定：**封禁里的银行数额一律视作 expenses**。只改报表口径，**不写任何流水**。
实现只有一份：`server/lib/blockedExpense.js`，日报与月报共用，测试 `blocked-expense.test.js`。

| 术语 / 规则 | 定义 |
|---|---|
| **卡住的钱 stuck(X)** | X 日结束时处于封禁 / 归档的户，各自累计余额（`entry_time <= X 23:59:59`）之和 |
| **封禁 EXPENSES(D)** | `stuck(D) − stuck(D−1)`：封禁当天 +余额；之后「转出余额」那天 −转出数；解封当天 −全部；归档 / 取消归档不变 |
| **封禁日** | 按 `bank_account_events`（banned / unbanned / archived / unarchived）回放；`created_at` 是 UTC，换成实例时区的日期 |
| **老户** | 没有任何生命周期事件、但现在是封禁 / 归档的户：视作一直封禁，每天的流水净额落在当天。事件回放终态与当前状态不符时，在最后一个事件日补一次转换 |
| **PG** | 不算。PG 的钱本来就不是自有资金 |
| **每日归零** | 忽略，用累计余额（与归档闸门、`/blocked` 同问题：「这户里还卡着多少」） |
| **封禁户上记的 expenses 流水** | 已经在流水 EXPENSES 里，卡住的钱随之减少，不重复计 |

- 已封禁的老户**补记在各自的封禁日**，所以过去某些日子的 EXPENSES 会因此改变；改封禁户的旧流水也会改动旧日子。
- 恒等式 `全部 BALANCE + 累计封禁 EXPENSES = 全部的钱` **只对今天、且非每日归零户成立**：`total_balance` 用的是当前生命周期和当日口径。

## 往来账（MONTHLY REPORT › COMPANY EXPENSES）

名字叫 EXPENSES，但**和状态 `expenses` 无关**：记的是本公司与各 C STATUS 往来方之间「欠来欠去」的账。
不做对平、不读对方公司的数据（对平归「支付渠道」页的巡检）。只看当前公司，仅 admin 可见。
口径实现只有一份：`server/lib/companyExpenses.js`。

| 术语 | 定义 |
|---|---|
| **往来方** | 流水的 `c_status`（`TRIM` 后原样）。不按 status 过滤，`c_status` 为空的流水不进来 |
| **IN / OUT / NET** | 与「支付渠道」日报的 C STATUS 表**逐格同口径**：IN = `amount_in + |help_amount|`，OUT = `|amount_out| + |trf_amount|`，NET = IN − OUT（HELP TRF 与余额方向对调，见 `CLAUDE.md`） |
| **正负号** | NET **正 = 我方欠对方**，负 = 对方欠我方 |
| **列** | **C STATUS 是什么就是什么**，与「支付渠道」C STATUS 表同一份名单：选项按 `sort_order`，再补上流水里出现过但不在选项里的名字。不做任何隐藏，整列为 0 也照样显示（列位固定，粘到 Sheet 对得齐）；不想要的列去 C STATUS 设置里删。新往来方第一次被「调钱」用到时会自动存成选项，从此出现 |
| **合计行** | 每日 NET 相加；只给本期合计，**不给累计**（上线切换清过账本，切换前的欠款不在库里） |

月视图每天一行（当月所有日子），年视图每月一行，末行 TOTAL。导出表头用往来方原名。

## 推荐人月报（MONTHLY REPORT › TOP REFERRAL）

对照的是平台自己的 **Top Referrer Report**，所以数据源是平台同步的 `customers` + `transactions`，
**不是** `bank_ledger`（与 REPORT / COMPANY EXPENSES 不同源，数字不必对得上）。只看当前公司，仅 admin 可见。
周期是月 / 年（年 = 全年合计），日界按 `register_date_key` / `created_date` 日期键。
口径实现只有一份：`server/lib/topReferral.js`。

| 术语 | 定义 |
|---|---|
| **推荐人** | 下线客户的 `customers.referrer`（`TRIM` 后原样，区分大小写）。它存的是**名字**，不是 username；推荐人本人的手机号、上级推荐人刻意不显示（同名客户多，对不准） |
| **自然流量** | `referrer` 为空的客户。不参与排名，固定在列表底部单独一行 |
| **NEW MEMBER** | 本期注册的下线人数。**含** test 账号 |
| **FIRST DEPOSIT 人数 / 金额** | 首笔充值落在本期的下线；金额是**首笔那一单**。首笔看库里全部历史（按 `created_at`），不只看本期 |
| **FIRST DAY DEPOSIT 笔数 / 金额** | 上面这些人首充**当天**的全部充值 |
| **SAME DAY DEPOSIT 人数 / 金额** | 注册当天就首充、且那天在本期内的下线；金额是他们那一天的全部充值 |
| **REGULAR DEPOSIT 笔数 / 金额** | 本期充值中除首充当天以外的部分 |
| **TOTAL DEPOSIT 笔数 / 金额** | 本期全部充值 = FIRST DAY + REGULAR |
| **TOTAL WITHDRAW 笔数 / 金额** | 本期全部提现，**照平台显示为负数**（REPORT 页的 WD 是正数，别统一） |
| **TOTAL NET** | TOTAL DEPOSIT + TOTAL WITHDRAW |
| **test 账号** | username 或姓名含 `test`（不分大小写）的充值提现全部排除，判据与全站 WIN/LOSE（`winLoss.testUsernameSql`）同一份 |
| **交易归属** | 与全站 WIN/LOSE 同口径（`winLoss.customerJoin`）：先认 `customer_id`，为空时按手机号回退到客户 |
| **有动静** | 本期注册，或本期有充值 / 提现。没动静的推荐人不进排行，但搜索框里照样能选到（抽屉显示全 0） |

排行默认按 NEW MEMBER 从高到低，可切 首充人数 / TOTAL DEPOSIT / TOTAL NET；并列时依次比 NEW MEMBER、
首充人数、TOTAL DEPOSIT，最后按名字。TOTAL 行 = 全部推荐人 + 自然流量。平台的 MOBILE、AVG DAILY MEMBER
两列不做（后者算法反推不出来）。

**已知局限（首充）**：首充只能看库里有的交易。EZSPIN68 / POKIES7BET / ROLEX66 的客户最早 2023 年注册，
交易却 2026-05/06 才开始同步，所以同步开始前就充过值的老客户回来再充，会被算成本期首充（平台的 `dep_count`
大多是 0，没法校正）。AUSSIEX6 的客户与交易同期开始，不受影响。「推荐人榜」有同样的问题。

### 与「推荐人榜」（洞察 › 推荐人榜）的关系

推荐人定义相同（`customers.referrer`），其余都不同：推荐人榜是任意日期区间（≤ 90 天）、首充按日期而非首笔
那一单、净额走 `referrerNetTotals`。两页暂时并存，TOP REFERRAL 用顺手后再决定是否删推荐人榜。

## 两户互转（BANK TRF / BANK TRANSFER）

2026-11-12 需求访谈定下：**`bank trf` / `bank transfer` 只表示本公司自己两个户口之间挪钱**，永远不记 C STATUS。
跨公司的钱一律用别的状态（出 `cash out`、入 `cash in` 等）。

| 术语 / 规则 | 定义 |
|---|---|
| **两户互转** | 同一家公司的「从」户把钱转到「到」户。一笔互转 = 两条流水：「从」户 `bank trf` 出、「到」户 `bank transfer` 入，金额相同，C STATUS 空，同一个 `transfer_group_id`。总余额不变，不进 C STATUS 表和对平 |
| **从 / 到** | 两个都必须是本公司运营中的户，且不是同一户。系统**不替员工挑户**：「从」沿用当前选中的户，「到」由员工自己选 |
| **录入口** | 调钱弹窗：填负数金额、STATUS 选 `bank trf`。调钱入账（正数）**不再提供** `bank transfer`——它只作为互转的另一半自动产生。支付渠道页「转出封禁户余额 → 本公司户口」是同一种互转 |
| **调钱默认 STATUS** | 负数 `cash out`，正数 `cash in`（2026-11-12 前是 `bank trf` / `bank transfer`） |
| **转出封禁户余额 → 别家公司** | 记 `cash out` + C STATUS（2026-11-12 前记 `bank trf`） |
| **改一条** | 删除时两条一起删，从「最近删除」恢复任一条时两条一起恢复（11-12 审查后补上，之前只删一条）；改金额 / 户口只改那一条，不联动——要改就删了重录 |
| **老数据** | 规矩只管新录入。11-12 之前带 C STATUS 的 `bank trf` / `bank transfer` 原样保留，交易记录页照常可编辑 |

## 审批入账时间（接单区的日期 / 时间）

| 规则 | 说明 |
|---|---|
| **默认** | 平台单的日期与时间（Excel 按平台单那天算，2026-11-06 定） |
| **上限** | 不能晚于现在（留 5 分钟浏览器时钟误差）。服务端 400，不静默改写 |
| **下限** | **不能早于平台单日期前一天**（2026-11-14 用户定：硬拦）。前一天是留给「先转账、过了午夜才下单」的。起因：rolex66 17271440755 是 11-13 的单，审批时日期被误选成 10-13，11-13 的流水和日报里都没有它，被当成漏单 |
| **晚于平台日期** | 允许（隔天才审批记在审批那天）。日期 ≠ 平台日期时接单区日期框变橙色，越过下限变红、审批按钮直接拦 |
| **补付批次** | 默认现在；下限仍按原平台单日期 |
| **服务端为准** | `bankApply.pendingLedgerEntryTime` 是唯一的闸，前端只是早点提示。护栏上线前已落库的错日期用 `scripts/fix-pending-entry-date.js` 更正（只换日期、保留时分秒、写审计） |

## 拆分调钱（审批 withdraw 平台单选「拆分」）

一张 withdraw 平台单由若干「自付行」（本公司户口付）+ 若干「协助方」（别家公司替我付）凑满金额，
可以**分几批**付（2026-11-13 用户定）。
实现 `bankApply.approvePendingTx` 的 `help_split` 与 `closePendingShort`，测试 `help-withdraw-approve.test.js`、`split-partial.test.js`。

| 术语 / 规则 | 定义 |
|---|---|
| **一批** | 一次提交。自付行与协助方行随意组合，至少 1 行；合计 ≤ 还差，**不能多付**。一批一个 `transfer_group_id` |
| **自付行** | 一条流水：`withdraw` + `amount_out`、绑本公司一个运营中户口、带 BANK ACC。**一批最多 10 个不同户口**，同一户口可以填多行（分两笔付就两行） |
| **一个协助方** | 一条流水：`withdraw` + `help_amount`、不绑银行、带 C STATUS（C STATUS 表记 IN）。一批最多 50 行 |
| **同一家可以填多行** | 2026-11-13 用户提出后放开：同一家分几笔替我付（两个户口各转一笔）就填几行，各自一条流水，C STATUS 表按名字相加。之前的「C STATUS 不能重复」从初版就在、没有业务依据，**别再加回去** |
| **余额不拦** | 后台余额不够也能提交（后台余额常比银行 App 慢一步）。弹窗每个自付行显示「余额 · 付后」，同户口逐行累减，付后 < 0 标红 |
| **已付 / 还差** | 已付 = 账上这张单（同 `tx_id`）所有 `withdraw` 流水的 `amount_out + help_amount`，**每次现算、不另存**，删了恢复了自然就对。还差 = 平台单金额 − 已付 |
| **付了一部分** | 单子留在接单区（`state` 仍是 `pending`），显示「已付 · 还差」。照常算待审批：角标、报警、跨公司提醒都在，金额显示还差；报警 signature 不变，不重新开响 |
| **只剩拆分** | 已付 > 0 的单只能继续「拆分」或「按已付结单」，别的审批方式（会付全额）与「跳过」都拒绝 |
| **付满关单** | 已付 = 平台单金额时 `state = approved`、`approve_mode = help_split`，`bank_account_id` 记账上第一个自付户口 |
| **按已付结单** | 已付 > 0 才能按；所有员工可按，**原因必填**（进操作历史）。关单、不补任何流水，`approve_mode = split_closed` |
| **入账时间** | 第一批默认平台单时间（照「入账时间」规则），**第 2 批起默认提交时间**；都可手改 |
| **删一批** | 整批删（审批组规则），钱回到户口。单子已关的重新打开，还差 = 平台单金额 − 账上剩下的（不记「当初少付多少」）。删光了就和普通审批单一样退回全额待处理 |
| **恢复** | 恢复后已付超过平台单金额就拒绝（那是重复入账）；恢复后付满则关单，没付满则留在待处理 |
| **W/D COUNT** | 照旧按流水行数算：拆给 10 个户口就是 10 |

## REDEP（redeposit）

2026-11-12 用户定。REDEP = 客户拿赢的钱直接重新充值，没有真钱进出我方户口。

| 术语 / 规则 | 定义 |
|---|---|
| **不绑银行** | 任何入口写出的 REDEP 流水都是 `bank_account_id = 0`、BANK ACC 空，**不动任何户口余额**：审批选 REDEP、手录、交易记录编辑、调钱弹窗，一律如此 |
| **调钱弹窗** | 调入（正数）、调出（负数）都能选 REDEP；选了之后 BANK 框藏起来，员工先选过的户口也被忽略。金额照方向落 IN / OUT，C STATUS 照常可填 |
| **报表** | 只记 REDEP 笔数，金额不进任何汇总行（日报规则，见上文「与支付渠道日报的口径差」） |
| **老数据** | 11-12 之前调钱弹窗写的调入 REDEP 绑过银行、动过余额，原样保留。在交易记录里改这种行会被清掉银行（编辑路径一直如此），余额随之变化 |

## 余额校正（ADJUSTMENT）

2026-11-13 用户定。后台余额与银行 App 实际余额对不上时，admin 把它拉平。很少用。
实现 `bankApply.adjustBankBalance` + `POST /api/banks/:id/adjust`，测试 `bank-adjustment.test.js` / `bank-adjustment-route.test.js`。

| 术语 / 规则 | 定义 |
|---|---|
| **一笔校正** | 一条 `status = adjustment` 的流水，绑本公司一个户口，带 BANK ACC 与 REMARK。差额为正落 IN、为负落 OUT。C STATUS、USERNAME 永远为空 |
| **谁** | 只有 admin。入口在支付渠道页运营中渠道行的「校正余额」；operator 看不到按钮，服务端 `requireAdmin` |
| **填什么** | 填**实际余额**，系统按页面显示的余额（`displayBalanceForAccount`，每日归零户是当日净额）算差额。差额 0 拒绝。REMARK 必填 |
| **哪些户** | 只限运营中。封禁户的余额会经「封禁户余额」进 EXPENSES，在那里加减校正就等于改报表 |
| **余额** | **进**所有余额：页面 BALANCE、TOTAL BALANCE、Telegram `/balance` 与超上限报警、归档闸门 |
| **报表** | **不进**任何汇总与笔数：日报 REPORT 各行、TRANSACTION、DEP / W/D COUNT、UNIQUE CUST、渠道 COUNT、TOTAL WIN/LOSE、月报、C STATUS 表、往来账 |
| **交易记录页** | 照常显示一行，STATUS 显示 **ADJ**（`bank-common.js` 的 `statusLabel`；状态值仍是 `adjustment`），**任何人都不能编辑**，也不进表尾 TOTAL。只有 admin 能删除 / 从最近删除恢复，且户口仍须是运营中 |
| **唯一入口** | 通用流水接口（`POST/PUT /api/banks/ledger`）不收 `adjustment`，也不改已有的 adjustment 行 |

## 跨公司来单提醒

operator 停在 A 公司时，B 公司进了**平台待审批单**（`bank_tx_pending.state = 'pending'`），右上角滑下一条通知。
2026-11-09 需求访谈定下，实现在 `public/js/cross-company-alerts.js` + `server/lib/crossCompanyPending.js`，
测试 `cross-company-alerts.test.js` / `cross-company-pending.test.js` 每条断言对应下面一行。

| 术语 / 规则 | 定义 |
|---|---|
| **别家** | 该 operator 在 `user_companies` 里授权的公司，**不含当前公司**。每次轮询按库复核，撤权下一轮就消失 |
| **谁会收到** | 只有授权 ≥ 2 家的 operator。**admin 不弹**（产品决定，不是遗漏）；只授权一家的 operator 没有别家 |
| **一条通知** | 一笔单。标题 = 公司名，正文 = `充值 500.00 · user123`（类型、金额、会员 username）。**不放客户真名** |
| **显示上限** | 最新的 5 条；其余折成「还有 N 笔（Rolex66 3 · EzSpin68 2）」。点折叠条切去笔数最多的那家 |
| **手机（≤700）** | 显示上限是 0：全部折进**一条汇总条**「别家待审批 N / 公司 a 3 · 公司 b 2」，贴底栏上方（接单浮层打开时贴屏幕底）。点它、关掉它的规则就是折叠条的规则。只改显示，下面的已看过 / ack / 收起全部不变（2026-11-09 手机适配决定） |
| **点通知** | 切到那家公司，整页进 `/bank-ledger.html#pending`（接单区自动打开） |
| **收起** | 不自动消失。只有：点它 / 关掉它；那笔不再是 pending（别人审批或跳过了）；关掉折叠条（折进去的全收） |
| **已看过** | 每家公司**一组 tx 的 `bank_tx_pending.id`**（不是一个水位线：关掉 50 号不能吞掉还开着的 45 号），存 localStorage `cross-company-seen`，多标签页共享。只在两种情况记：点或关掉通知；**停在某家时，它当前全部 pending 自动记上**——所以切回别家后不会把刚处理剩下的再弹一遍 |
| **刷新 / 刚登录** | 没关掉、仍是 pending 的照样弹（第一次没有记录 = 积着的全弹） |
| **报警** | 每家别家一个 escalating alarm，规则同 `alarm.js` 的 `pending` 预设（2026-11-10 起：来单立刻响一遍 → 每 10 分钟一遍）、同一个 `platform-pending.mp3`。与当前公司报警**共用 key** `bank-pending-alarm:<公司>`，所以切公司不重置静默期 |
| **知道了（ack）** | 点开或关掉某家**任意一条**通知 = ack 那家（静默 20 分钟），别家照常计时 |

### 与「平台待审批报警」（当前公司）的关系

同一批单只有一条时间线：当前公司由 `app.js` 的 `platformPendingAlarm` 管，其余由本功能管，切公司时交接。
后台报警交出去时只 `dispose`，**绝不 `update("")`**——那会 `clearState` 把共用的 key 清掉。

## 来单资料（接单区的单据与顾客信息）

2026-11-20 PAPUA 需求访谈定下，**尚未实现**。前提是平台待审单直连（`platform_writeback`，见 CLAUDE.md 开头）：
员工在接单区看单据、核对付款人、审批，盘方跟着完成。交付顺序见下文「真盘方演练」：
**接真盘方只读看原始数据 → 测试单审批一张验证回写 → 来单资料 → 盘方指定收款户预选**，
驳回回写盘方另起一轮访谈。下表的字段名以第一步看到的真实数据为准。

| 术语 / 规则 | 定义 |
|---|---|
| **来单资料** | 盘方单子上本来就有、进接单区时一起存进 `bank_tx_pending` 的四样：**转账截图**、**盘方指定收款户**、**付款方式**、**手机号**。进队时写入，不在审批时再查盘方——PENDING 单永远不进 `transactions`，事后无处可查。老单这几栏为空，什么都不显示 |
| **盘方指定收款户** | 充值单上的银行户口 = **客人说钱转进了我方哪一户**，不是客人的付款户。依据：原版库 3.9 万笔充值只有 417 个不同账号，户名与客户注册名零吻合。盘方**不给付款人户名 / 账号** |
| **核对付款人** | 只能靠**转账截图**（原版约 95% 的充值单带图）。员工拿截图对银行到账 |
| **显示** | 每张单原行下面常驻一行：`收款户 · 付款方式 · 📎截图 · 手机号`。📎 在新标签页开原图——截图在盘方图床，CSP 是 `img-src 'self' data:`，**不为它放宽 CSP**；员工嫌跳页再议页内大图 |
| **手机号** | **不打码**，与顾客抽屉一致（抽屉本来就显示全号、能复制）。盘方自己打了码就照原样显示 |
| **顾客抽屉** | 接单区的 `username` 可点，打开现有顾客详情抽屉（`customer-detail.js`）。新客户刚注册就充值、慢线还没同步进 `customers` 时显示「顾客资料同步中」，先给单子上的名字和手机号 |
| **提现单** | 只显示银行名、手机号、顾客抽屉。原版 6421 笔提现只有 1 笔带账号，盘方很可能不给客人收款账号——**不按猜的字段名去读**，等「真盘方演练」第一步看到 PENDING 提现单原始数据再定 |
| **BANK 预选** | 盘方指定收款户的账号能对上本公司一个**运营中**渠道：BANK 下拉预选它、标「盘方指定」；对不上（封禁 / 不存在）挂 ⚠、不预选。**优先于**「实时收款只勾 1 户时预选」。仍只是预选，**绝不自动审批** |

## 单据 REF（充值单据上的 Ref No）

2026-11-23 PAPUA 需求访谈定下。PAPUA 规定每笔充值都要记客户付款单据上的 REF。
盘方文档（Wallet External API）里**没有** REF 字段，只能从单据图里读。
样本（2 张）全是 **BSP 手机银行短信 / USSD 截图**，格式固定：
`You have made a 3rd Party Transfer of PGK300.00 from XX424 … to BSP 0001393052 Desc: … Ref No: 2632702061927004`，
REF = `Ref No:` 后面那串 16 位数字。（下表的必填 / 查重只管充值；提现、调钱弹窗的 REF 选填、不查重，见表末几行。）实现 `server/lib/slipRef.js`，测试 `slip-ref.test.js`。

| 术语 / 规则 | 定义 |
|---|---|
| **REF** | `bank_tx_pending.slip_ref`（接单区员工填的 / 以后 OCR 填的草稿）→ 审批时写进 `bank_ledger.slip_ref` |
| **规范化** | 转大写，去掉空格、`-`、`/`。规范化后只许字母数字、4～40 位。入库存规范化后的值 |
| **必须有单据** | 充值单审批进银行（MODE = 本户）时**必须有单据图、必须填 REF**。没图的单接单区挂「缺单据」、审批按钮灰掉，服务端 409 `SLIP_REQUIRED`；同步拿到图后自动解锁 |
| **REDEP 不要单据** | 没有真钱进来，选 REDEP 照常审批、不要 REF。盘方「没带单据的充值」本来就被当成 REDEP（`lib/depositKind.js` 的 `isRedeposit`） |
| **查重** | 同一家公司里，REF 已出现在账上的 deposit 流水中（不是同一张平台单）→ 硬拦 409，说出是哪一单。驳回 / 删除的单不算（删掉的流水在回收站，不在 `bank_ledger`） |
| **REF 永不重复（2026-11-27 用户确认）** | 银行的 REF **任何一天都不会重复**，所以查重查全部历史、不按天切。同一个 REF 第二次出现 = 客户拿旧单据来充（真盘方演练：11-27 的单用了 11-23 已入账的单据），拦下是对的，**别为了「放过隔天的同号」改成按天查重** |
| **待审单之间** | 两张待审充值单 REF 相同：接单区先挂「与 #xxx 同 REF」提示，不拦；谁先审批谁过，后一张审批时被查重拦下 |
| **改 REF** | 交易记录页编辑流水时可改，写审计（`ledger.updated`），改后同样查重；有 REF 的 deposit 流水**不能把 REF 清空**。从最近删除恢复一条 REF 已被别的单用掉的流水 → 409 |
| **老流水** | 上线前的流水 REF 留空、不回填，显示「—」，查重跳过空值 |
| **提现**（2026-11-23 用户定） | 接单区提现单也有 REF 框（我方付款回执），**选填、不查重**，可先存草稿（`PUT /pending-tx/:txId/slip-ref` 放开 WITHDRAW）。审批时本户 / 调钱 / 拆分调钱每批的流水都带上；REDEP 不记；按已付结单不写流水，所以不加。规则函数 `slipRef.optionalSlipRef` |
| **调钱弹窗** | `#transfer-modal` 有「REF（选填）」栏，选填、不查重；两户互转两条流水都带。`POST /ledger` 也接 `slip_ref`（deposit 查重，其余选填） |
| **实时交易页** | `/transactions.html` 末尾一列 REF，**只读**（`lib/transactionRefs.js` 按单号从入账流水 / 接单区草稿补，不另存第三份）：已入账 → 点了去交易记录页（带 `?date=` 入账日期 + `?q=` 单号）改；还在接单区 → 显示草稿 + 「草稿」标，点了去接单区 |
| **OCR（2026-11-23 已接入）** | 本地 `tesseract.js`（单据不出服务器），按 BSP 短信格式取 `Ref No` / `PGK 金额` / `to BSP 账号`，只填建议值、标「自动识别」，员工核对后才随审批入账；员工手改过的不覆盖。读出的金额 / 收款账号与待审单不符时挂红标、不拦审批。REF 里疑似编着日期（`26327` = 2026 年第 327 天），样本多了再确认 |
| **OCR 原型结论** | 2026-11-23，分支 `prototype/slip-ocr`（`prototypes/slip-ocr/README.md`）：2 张真实样本原图 REF / 金额 / 账号全对、约 0.5 秒一张，**不做预处理**（反色 / 放大只更慢）。画质压得很差时会错读成「像真的」号码（`2632…`→`2637…`、300→100）。所以正式实现：只认**刚好 16 位**的 REF，否则不给建议值；逐字置信度偏低标「请核对」；金额 / 收款账号比对照原计划。上线前补约 20 张真实截图（含转发压缩的、其他银行的）再跑一遍 |
| **接单区提示** | 一条一个小标：**自动识别**（蓝，值仍是 OCR 填的）· **识别不清，请对照单据核对**（橙，REF 那几个词置信度 < 85）· **与单据识别不同**（橙，员工填的 ≠ OCR 读的）· **没认出 REF / 自动识别失败，请手填**（橙）· **金额不符**（红，单据 PGK ≠ 单子金额）· **收款户不符**（红，单据 `BSP` 账号 ≠ BANK 下拉所选户口的账号）。都只提示、不拦审批；拦审批的只有 REF 闸本身 |
| **收款户预选（2026-11-27）** | OCR 读出的收款账号（只比数字、去前导 0、≥ 5 位）**恰好对上一个运营中渠道**的 `account_number` 时，BANK 下拉预选它，**优先于**「实时收款只勾 1 户」；那个户不在实时名单里就直接给完整列表并选中它。对不上 / 对上多个（资料重复）照旧规则。员工动过的行不改。REF 下面挂蓝标 **收款户与单据一致**。仍只是预选，**绝不自动审批**。规则函数 `ledger-bank-pick.js` 的 `bankForSlipAccount` / `sameSlipAccount`。与上文「来单资料 · BANK 预选」（盘方指定收款户）不冲突：那个以后接上时，两者对不上要再定 |
| **审批前确认（2026-11-27）** | 充值进银行时「金额不符」或「收款户不符」，点审批先弹确认（「单据与这张单对不上」，列出单据值 ≠ 这一行的值），按「仍然审批」才提交；**不硬拦**（OCR 会读错）。原因选填，填了就进 `pending.approved` 审计的 reason |
| **识别中（2026-11-27）** | 单据还没识别完（`ocr_attachment_url` ≠ 当前图，或失败了还会重试）且 REF 框空着：挂蓝标 **单据识别中…**，免得员工抢先手打（手填的 OCR 不再覆盖）。队列没启动或引擎在 5 分钟冷却期时不挂（`GET /pending-tx` 的 `ocr_running`） |
| **识别队列** | `services/slipOcr.js`，服务启动即跑（`config.json` 写 `"slipOcr": false` 可关）：每 5 秒挑最多 2 张「待处理、充值、有单据、这张图还没识别过」的单；同一张图只识别一次，客户换图重识别；取图 / 识别失败最多 3 次、间隔 ≥ 60 秒；员工手填的（`slip_ref_source = manual`）绝不覆盖。模型 `eng.traineddata`（约 5 MB）首次使用时从 cdn.jsdelivr.net 下载到 state 目录，下不到就 5 分钟后再试 |

## 真盘方演练（本机连真盘方）

2026-11-20 定下。**不做假盘方**（访谈里一度定了 `scripts/fake-platform.js`，同日改成直接连真盘方）：
真数据的字段形状正是要验证的东西，假盘方只会回我们猜的形状。自动化测试仍照 `platform-pending.test.js` 换 `globalThis.fetch`。

| 术语 / 规则 | 定义 |
|---|---|
| **环境** | 有盘方测试商户 / staging 就用它；没有就用正式商户里**专门的测试会员**、金额 1–10。审批 = 盘方 `/transactions/update` COMPLETED = **真的给会员钱包上分**，演练完到盘方后台扣回。**绝不拿真客人的单演练** |
| **测试单** | 测试会员在**玩家前台手动下单**（充值附截图、提现照常申请），字段与真客人一致。不用 `/transactions/insert` 造单（另一条入口，形状可能不同）；以后要频繁造单再议 |
| **凭证与白名单** | 用户自己做：Wallet Backoffice → Manage API 生成凭证、把**本机出口 IP** 加白名单（VPN 会换 IP）；在「公司 / API」页新建公司、填 API 域名 / 凭证 / Merchant ID、开直连。凭证只进库，**不进任何文件、不贴进对话**。连通性用 `scripts/check-api-access.js` 自检 |
| **顺序** | ① 只读脚本打印盘方 PENDING 原始数据（手机号 / 账号打码），定下来单资料与提现单的真实字段名；② 在测试单上审批一张，验证回写与入账；③ 来单资料；④ BANK 预选 |
