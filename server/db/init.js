const fs = require("fs");
const path = require("path");
const bcrypt = require("bcryptjs");

const { dbPath } = require("../lib/paths");
const DB_PATH = dbPath();
const SCHEMA_PATH = path.join(__dirname, "schema.sql");

let db;

function openDatabase() {
  const major = parseInt(process.versions.node.split(".")[0], 10);
  if (major >= 22) {
    try {
      const { DatabaseSync } = require("node:sqlite");
      return new DatabaseSync(DB_PATH);
    } catch (_) {}
  }
  const Database = require("better-sqlite3");
  return new Database(DB_PATH);
}

function ensureColumn(database, table, column, type) {
  const cols = database.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(column)) {
    database.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
}

function ensurePromoColumns(database) {
  ensureColumn(database, "transactions", "promo_id", "TEXT");
  ensureColumn(database, "transactions", "promo_name", "TEXT");
}

function backfillDateColumns(database) {
  const { dateKeyFromIso } = require("../lib/dates");
  const txRows = database
    .prepare("SELECT id, created_at FROM transactions WHERE created_date IS NULL OR created_date = ''")
    .all();
  if (txRows.length) {
    const stmt = database.prepare("UPDATE transactions SET created_date = ? WHERE id = ?");
    for (const row of txRows) {
      const key = dateKeyFromIso(row.created_at);
      if (key) stmt.run(key, row.id);
    }
  }
  const custRows = database
    .prepare(
      "SELECT id, register_date, last_login FROM customers WHERE register_date_key IS NULL OR register_date_key = '' OR last_login_date IS NULL OR last_login_date = ''"
    )
    .all();
  if (custRows.length) {
    const stmt = database.prepare(
      "UPDATE customers SET register_date_key = ?, last_login_date = ? WHERE id = ?"
    );
    for (const row of custRows) {
      stmt.run(dateKeyFromIso(row.register_date), dateKeyFromIso(row.last_login), row.id);
    }
  }
}

// ⚠️ 这里曾有 repairAutoLedgerTimes：每次启动把所有审批流水（auto_generated = 1）的
// entry_time 按 transactions.created_at 改回平台时间。审批时入账日期 / 时间是员工可改的
// （pendingLedgerEntryTime），它把那些选择在每次重启时静默抹掉、不留审计——2026-11-13
// EzSpin68 一笔跨午夜单因此从 11-13 退回 11-12，当日 DEPOSIT 与 Excel 差 10。
// 别再加回任何「按平台时间重写流水时间」的启动迁移。测试 auto-ledger-time-restart.test.js。

function ensureIndex(database, name, sql) {
  const exists = database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(name);
  if (!exists) database.exec(sql);
}

function migrateTransactionTypes(database) {
  const row = database.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='transactions'").get();
  if (!row || !row.sql || !row.sql.includes("CHECK (type IN ('DEPOSIT', 'WITHDRAW'))")) return;

  database.exec(`
    CREATE TABLE transactions_new (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      customer_id TEXT,
      username TEXT,
      name TEXT,
      mobile TEXT,
      amount REAL,
      bank_name TEXT,
      bank_account_name TEXT,
      bank_account_number TEXT,
      bank_bsb TEXT,
      payid TEXT,
      method TEXT,
      status TEXT,
      attachment_url TEXT,
      created_at TEXT,
      created_date TEXT,
      processed_at TEXT,
      completed_at TEXT,
      operator TEXT,
      remark TEXT,
      synced_at TEXT
    );
    INSERT INTO transactions_new SELECT * FROM transactions;
    DROP TABLE transactions;
    ALTER TABLE transactions_new RENAME TO transactions;
  `);
  ensureIndex(database, "idx_tx_type", "CREATE INDEX idx_tx_type ON transactions(type)");
  ensureIndex(database, "idx_tx_status", "CREATE INDEX idx_tx_status ON transactions(status)");
  ensureIndex(database, "idx_tx_created", "CREATE INDEX idx_tx_created ON transactions(created_at)");
  ensureIndex(database, "idx_tx_created_date", "CREATE INDEX idx_tx_created_date ON transactions(created_date)");
  console.log("[db] expanded transaction types (BONUS/MANUAL/COMMISSION)");
}

function migrateUserRoles(database) {
  const table = database
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'")
    .get();
  const sql = String(table?.sql || "");
  if (sql.includes("'trader'") && !sql.includes("'operator'")) {
    database.exec(`
      CREATE TABLE users_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        name TEXT NOT NULL DEFAULT '',
        role TEXT NOT NULL DEFAULT 'operator' CHECK (role IN ('admin', 'operator')),
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT INTO users_new (id, username, password_hash, name, role, status, created_at, updated_at)
      SELECT id, username, password_hash, name,
        CASE WHEN role = 'admin' THEN 'admin' ELSE 'operator' END,
        status, created_at, updated_at
      FROM users;
      DROP TABLE users;
      ALTER TABLE users_new RENAME TO users;
    `);
    console.log("[db] migrated user roles: trader -> operator");
  }

  database.exec(`
    CREATE TABLE IF NOT EXISTS user_companies (
      user_id INTEGER NOT NULL,
      company_id TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, company_id)
    );
    CREATE INDEX IF NOT EXISTS idx_user_companies_company ON user_companies(company_id);
  `);
  // admin 的公司范围（2026-11-13）：'all' = 全部公司 admin，'limited' = 只看 user_companies 里那几家。
  // operator 忽略这一列（永远按 user_companies）。默认 'all'：现有 admin 上线后行为不变。
  // 刻意用显式列而不是「admin 没勾公司 = 全部」——那样把勾全取消就变成全放开。见 lib/userAccess.js。
  ensureColumn(database, "users", "company_scope", "TEXT NOT NULL DEFAULT 'all'");
}

const { migrateMultiCompany } = require("./migrateMultiCompany");

function migrate(database) {
  migrateUserRoles(database);
  migrateTransactionTypes(database);
  ensureColumn(database, "transactions", "created_date", "TEXT");
  ensureColumn(database, "customers", "register_date_key", "TEXT");
  ensureColumn(database, "customers", "last_login_date", "TEXT");
  ensurePromoColumns(database);
  try {
    backfillDateColumns(database);
  } catch (e) {
    console.warn("[db] backfill skipped:", e.message);
  }
  ensureIndex(database, "idx_tx_created_date", "CREATE INDEX idx_tx_created_date ON transactions(created_date)");
  ensureIndex(
    database,
    "idx_customers_last_login_date",
    "CREATE INDEX idx_customers_last_login_date ON customers(last_login_date)"
  );
  ensureIndex(
    database,
    "idx_customers_register_date_key",
    "CREATE INDEX idx_customers_register_date_key ON customers(register_date_key)"
  );
  ensureIndex(database, "idx_tx_promo_name", "CREATE INDEX idx_tx_promo_name ON transactions(promo_name)");
  ensureIndex(database, "idx_tx_bonus_date", "CREATE INDEX idx_tx_bonus_date ON transactions(type, created_date)");
  try {
    migrateMultiCompany(database);
  } catch (e) {
    console.warn("[db] multi-company migration:", e.message);
  }
  // 每公司一个独立 Telegram Bot：token 与收件 chat 跟着公司走，在公司设置页由 admin 编辑。
  // 总控 Bot 的 token / 白名单在 config.json 的 telegram 块，不落库。
  try {
    ensureColumn(database, "companies", "telegram_bot_token", "TEXT NOT NULL DEFAULT ''");
    ensureColumn(database, "companies", "telegram_chat_ids", "TEXT NOT NULL DEFAULT ''");
  } catch (e) {
    console.warn("[db] companies telegram columns:", e.message);
  }
  // 盘方 Wallet External API 文档把 merchantId 列为必填（原版不传也能用）。存成文本：
  // 只是原样转发给盘方的数字 ID，空串 = 不发这个参数。
  try {
    ensureColumn(database, "companies", "merchant_id", "TEXT NOT NULL DEFAULT ''");
  } catch (e) {
    console.warn("[db] companies merchant_id column:", e.message);
  }
  // 平台待审单直连（lib/platformPending.js）：开了之后快线拉 PENDING 单进接单区，审批时先回写
  // 盘方 /transactions/update。默认关，关着时一切照旧（只拉 COMPLETED、审批不碰盘方）。
  try {
    ensureColumn(database, "companies", "platform_writeback", "INTEGER NOT NULL DEFAULT 0");
  } catch (e) {
    console.warn("[db] companies platform_writeback column:", e.message);
  }
  // 转账手续费（CONTEXT.md「提现 / 转账手续费」）：我方户口每转出一笔多扣这个数，0 = 不记。
  // 老公司迁移后就是 0.5（PNG 银行每笔 K0.50）。
  try {
    ensureColumn(database, "companies", "transfer_fee", "REAL NOT NULL DEFAULT 0.5");
  } catch (e) {
    console.warn("[db] companies transfer_fee column:", e.message);
  }
  // 进账自动配对审批（docs/adr/0002）：默认关；auto_claim_limit = 单笔金额上限，超过的照旧人工，0 = 不限。
  try {
    ensureColumn(database, "companies", "auto_claim", "INTEGER NOT NULL DEFAULT 0");
    ensureColumn(database, "companies", "auto_claim_limit", "REAL NOT NULL DEFAULT 0");
  } catch (e) {
    console.warn("[db] companies auto_claim columns:", e.message);
  }
  ensureIndex(database, "idx_customers_company_id", "CREATE INDEX idx_customers_company_id ON customers(company_id)");
  ensureIndex(
    database,
    "idx_customers_company_login",
    "CREATE INDEX idx_customers_company_login ON customers(company_id, last_login_date)"
  );
  ensureIndex(
    database,
    "idx_customers_company_dep",
    "CREATE INDEX idx_customers_company_dep ON customers(company_id, dep_total DESC)"
  );
  ensureIndex(
    database,
    "idx_tx_company_type_date",
    "CREATE INDEX idx_tx_company_type_date ON transactions(company_id, type, created_date)"
  );
  ensureIndex(
    database,
    "idx_tx_company_cust_type",
    "CREATE INDEX idx_tx_company_cust_type ON transactions(company_id, customer_id, type)"
  );
  // bank_ledger table
  try {
    database.exec(`CREATE TABLE IF NOT EXISTS bank_ledger (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bank_account_id INTEGER NOT NULL DEFAULT 0,
      company_id TEXT NOT NULL DEFAULT '',
      entry_time TEXT NOT NULL DEFAULT (datetime('now')),
      tx_id TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'deposit',
      amount_in REAL NOT NULL DEFAULT 0,
      amount_out REAL NOT NULL DEFAULT 0,
      help_amount REAL NOT NULL DEFAULT 0,
      trf_amount REAL NOT NULL DEFAULT 0,
      bank_acc TEXT NOT NULL DEFAULT '',
      username TEXT NOT NULL DEFAULT '',
      name TEXT NOT NULL DEFAULT '',
      c_status TEXT NOT NULL DEFAULT '',
      other_info TEXT NOT NULL DEFAULT '',
      remark TEXT NOT NULL DEFAULT '',
      auto_generated INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`);
    database.exec("CREATE INDEX IF NOT EXISTS idx_ledger_bank_id ON bank_ledger(bank_account_id)");
    database.exec("CREATE INDEX IF NOT EXISTS idx_ledger_company ON bank_ledger(company_id)");
    database.exec("CREATE INDEX IF NOT EXISTS idx_ledger_tx_id ON bank_ledger(tx_id)");
    database.exec("CREATE INDEX IF NOT EXISTS idx_ledger_time ON bank_ledger(entry_time)");
    database.exec(`CREATE TABLE IF NOT EXISTS bank_ledger_deleted (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      original_id INTEGER NOT NULL DEFAULT 0,
      bank_account_id INTEGER NOT NULL DEFAULT 0,
      company_id TEXT NOT NULL DEFAULT '',
      entry_time TEXT NOT NULL DEFAULT '',
      tx_id TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'deposit',
      amount_in REAL NOT NULL DEFAULT 0,
      amount_out REAL NOT NULL DEFAULT 0,
      help_amount REAL NOT NULL DEFAULT 0,
      trf_amount REAL NOT NULL DEFAULT 0,
      bank_acc TEXT NOT NULL DEFAULT '',
      username TEXT NOT NULL DEFAULT '',
      name TEXT NOT NULL DEFAULT '',
      c_status TEXT NOT NULL DEFAULT '',
      other_info TEXT NOT NULL DEFAULT '',
      remark TEXT NOT NULL DEFAULT '',
      auto_generated INTEGER NOT NULL DEFAULT 0,
      transfer_group_id TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT '',
      deleted_at TEXT NOT NULL DEFAULT (datetime('now')),
      deleted_by TEXT NOT NULL DEFAULT ''
    )`);
    database.exec("CREATE INDEX IF NOT EXISTS idx_ledger_deleted_company ON bank_ledger_deleted(company_id, deleted_at)");
    database.exec("CREATE INDEX IF NOT EXISTS idx_ledger_deleted_original ON bank_ledger_deleted(original_id)");
    database.exec(`
      UPDATE bank_ledger
      SET status = CASE
        WHEN amount_in > 0 THEN 'deposit'
        WHEN amount_out > 0 THEN 'withdraw'
        WHEN trf_amount > 0 THEN 'bank transfer'
        WHEN help_amount > 0 THEN 'bank trf'
        ELSE 'deposit'
      END
      WHERE TRIM(COALESCE(status, '')) = ''
    `);
  } catch (e) {
    console.warn("[db] bank_ledger migration:", e.message);
  }
  // bank_balance_log (created via schema.sql, ensure for older DBs)
  try {
    database.exec(`CREATE TABLE IF NOT EXISTS bank_balance_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bank_account_id INTEGER NOT NULL,
      tx_id TEXT NOT NULL,
      amount REAL NOT NULL DEFAULT 0,
      applied_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(tx_id)
    )`);
  } catch (e) {
    console.warn("[db] bank_balance_log migration:", e.message);
  }
  // bank_accounts table (created via schema.sql, this just ensures columns for older DBs)
  try {
    const baCols = database.prepare("PRAGMA table_info(bank_accounts)").all().map((c) => c.name);
    if (baCols.length) {
      for (const [col, def] of [
        ["note", "TEXT NOT NULL DEFAULT ''"],
        ["sort_order", "INTEGER NOT NULL DEFAULT 0"],
        ["bank_branch", "TEXT NOT NULL DEFAULT ''"],
        ["account_kind", "TEXT NOT NULL DEFAULT 'nominee'"],
        ["lifecycle_status", "TEXT NOT NULL DEFAULT 'active'"],
        ["reset_daily_balance", "INTEGER NOT NULL DEFAULT 0"],
        ["alert_threshold", "REAL NOT NULL DEFAULT 0"],
        ["alert_fired_at", "TEXT NOT NULL DEFAULT ''"],
        ["alert_fired_date", "TEXT NOT NULL DEFAULT ''"],
        // 上次报警时的余额，「超标期间创新高才再报」的比较基准。旧库补出来是 0，
        // 于是升级后正在超标且已报过的账户会立刻再报一条——那是对的（新规则下它本来
        // 就该报），而且只有一条。
        ["alert_fired_balance", "REAL NOT NULL DEFAULT 0"],
        // 实时收款银行（lib/bankLiveReceiving.js）。只经专用端点整组替换，不在 PUT 白名单。
        ["live_receiving", "INTEGER NOT NULL DEFAULT 0"],
      ]) {
        if (!baCols.includes(col)) database.exec(`ALTER TABLE bank_accounts ADD COLUMN ${col} ${def}`);
      }
      database.exec(`
        UPDATE bank_accounts
        SET bank_branch = TRIM(CASE WHEN branch != '' AND branch IS NOT NULL THEN bank || ' ' || branch ELSE bank END)
        WHERE (bank_branch = '' OR bank_branch IS NULL) AND bank != ''
      `);
      // PAPUA（2026-11-18）取消渠道类型：没有人头 / 幽灵 / PaymentGateway 之分，所有渠道
      // 一视同仁、全部计入总余额（bankLifecycle.isCountedInTotals 已不看这一列）。列保留不删，
      // 统一落成 nominee，免得老值被人误读。幂等。
      database.exec(`
        UPDATE bank_accounts SET account_kind = 'nominee'
        WHERE account_kind IS NULL OR account_kind <> 'nominee'
      `);
      // 生命周期状态归一化。lifecycle_status 已不在 PUT 白名单里（只能经 ban/unban/
      // archive/unarchive 改），这条是迁移侧的对位保险：手工改库或旧数据留下的枚举外
      // 值会被 lib/bankLifecycle 当成 archived（失败关闭），这里把它落到 banned，让它
      // 出现在「封禁中」待清理队列里而不是无声消失。
      // 归到 banned 而不是 active：宁可让人点一次解封，也不要让一个来历不明的账户
      // 直接开始收钱。幂等，现实中匹配 0 行。
      database.exec(`
        UPDATE bank_accounts SET lifecycle_status = 'banned', active = 0
        WHERE lifecycle_status NOT IN ('active', 'banned', 'archived')
      `);
    }
  } catch (e) {
    console.warn("[db] bank_accounts migration:", e.message);
  }
  try {
    ensureColumn(database, "bank_ledger", "transfer_group_id", "TEXT NOT NULL DEFAULT ''");
  } catch (e) {
    console.warn("[db] bank_ledger transfer_group_id:", e.message);
  }
  // 手续费行（status = 'bank fee'）指向它那笔转账的 ledger id，普通行为 0。删除 / 恢复 / 改户口
  // 靠它找到「这笔转账的手续费」（拆分一批有多笔自付，组号分不出哪笔费属于哪行）。
  try {
    ensureColumn(database, "bank_ledger", "fee_of_id", "INTEGER NOT NULL DEFAULT 0");
    ensureColumn(database, "bank_ledger_deleted", "fee_of_id", "INTEGER NOT NULL DEFAULT 0");
    ensureIndex(
      database,
      "idx_ledger_fee_of",
      "CREATE INDEX idx_ledger_fee_of ON bank_ledger(company_id, fee_of_id)"
    );
  } catch (e) {
    console.warn("[db] bank_ledger fee_of_id:", e.message);
  }
  // 单据 REF（lib/slipRef.js，CONTEXT.md「单据 REF」）：充值审批进银行时写入，规范化后查重。
  // 老流水留空、不回填。回收站同列，恢复时照原样带回去。
  try {
    ensureColumn(database, "bank_ledger", "slip_ref", "TEXT NOT NULL DEFAULT ''");
    ensureColumn(database, "bank_ledger_deleted", "slip_ref", "TEXT NOT NULL DEFAULT ''");
    ensureIndex(
      database,
      "idx_ledger_slip_ref",
      "CREATE INDEX idx_ledger_slip_ref ON bank_ledger(company_id, slip_ref)"
    );
  } catch (e) {
    console.warn("[db] bank_ledger slip_ref:", e.message);
  }
  // 进账登记（lib/bankIns.js，CONTEXT.md「进账登记」）：登记的 unclaim 被认领后就地转成 deposit，
  // claim_entry_time 记原来的到账时间；空 = 不是配对来的。删掉那条 deposit 时靠它变回 unclaim。
  // 未认领名单的索引只收 unclaim 行（部分索引）：普通的 (company_id, status) 索引会被 SQLite 挑去跑别的
  // 按公司查的 SQL，下面 idx_ledger_fee_of 就出过这种事。
  try {
    ensureColumn(database, "bank_ledger", "claim_entry_time", "TEXT NOT NULL DEFAULT ''");
    ensureColumn(database, "bank_ledger_deleted", "claim_entry_time", "TEXT NOT NULL DEFAULT ''");
    ensureIndex(
      database,
      "idx_ledger_unclaim",
      "CREATE INDEX idx_ledger_unclaim ON bank_ledger(company_id, entry_time) WHERE status = 'unclaim'"
    );
  } catch (e) {
    console.warn("[db] bank_ledger claim_entry_time:", e.message);
  }
  // 钱包进账（Wantok Wallet，CONTEXT.md「钱包进账」）：bank_in_kind = 'wallet'；认领后 payer_ref 记顾客单据上的长码。
  // 长码查重走部分索引：只收有值的行，不影响别的查询挑索引。
  try {
    for (const table of ["bank_ledger", "bank_ledger_deleted"]) {
      ensureColumn(database, table, "bank_in_kind", "TEXT NOT NULL DEFAULT ''");
      ensureColumn(database, table, "payer_ref", "TEXT NOT NULL DEFAULT ''");
    }
    ensureIndex(
      database,
      "idx_ledger_payer_ref",
      "CREATE INDEX idx_ledger_payer_ref ON bank_ledger(company_id, payer_ref) WHERE payer_ref <> ''"
    );
  } catch (e) {
    console.warn("[db] bank_ledger wallet columns:", e.message);
  }
  // 按「公司 + 平台单号」找流水（接单区每张提现的已付、拆分汇总、审批查重）。没有这条复合索引时 SQLite
  // 会挑 idx_ledger_fee_of(company_id, …) 只按公司前缀走，等于每张单都扫一遍本公司全部流水——
  // 2026-12-09 极限压测：积压 600 多张、流水才 4000 行，接单区列表就把事件循环卡到 0.8 秒，流水越积越慢。
  // （OCR 挑单那条 idx_bank_pending_state_type 在 bank_tx_pending 建表之后。）
  try {
    ensureIndex(database, "idx_ledger_company_tx", "CREATE INDEX idx_ledger_company_tx ON bank_ledger(company_id, tx_id)");
  } catch (e) {
    console.warn("[db] lookup indexes:", e.message);
  }
  try {
    // Migrate helper rows created by the old withdraw-split flow. The marker
    // keeps ordinary CASH IN rows and manual transfer mirrors unchanged.
    database.exec(`
      UPDATE bank_ledger
      SET status = 'withdraw'
      WHERE auto_generated = 1
        AND status = 'cash in'
        AND tx_id <> ''
        AND transfer_group_id <> ''
        AND other_info LIKE 'WITHDRAW % split %'
    `);
  } catch (e) {
    console.warn("[db] bank_ledger withdraw split status migration:", e.message);
  }
  try {
    database.exec(`CREATE TABLE IF NOT EXISTS bank_account_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id TEXT NOT NULL DEFAULT '',
      bank_account_id INTEGER NOT NULL,
      event TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      actor TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`);
    database.exec(
      "CREATE INDEX IF NOT EXISTS idx_bank_events_acc ON bank_account_events(bank_account_id, created_at)"
    );
  } catch (e) {
    console.warn("[db] bank_account_events:", e.message);
  }
  try {
    database.exec(`CREATE TABLE IF NOT EXISTS bank_c_status_options (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id TEXT NOT NULL DEFAULT '',
      name TEXT NOT NULL DEFAULT '',
      target_company_id TEXT NOT NULL DEFAULT '',
      reconcile_required INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER NOT NULL DEFAULT 0,
      UNIQUE(company_id, name)
    )`);
    ensureColumn(database, "bank_c_status_options", "reconcile_required", "INTEGER NOT NULL DEFAULT 0");
  } catch (e) {
    console.warn("[db] bank_c_status_options:", e.message);
  }
  try {
    database.exec(`CREATE TABLE IF NOT EXISTS bank_status_options (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id TEXT NOT NULL DEFAULT '',
      value TEXT NOT NULL DEFAULT '',
      label TEXT NOT NULL DEFAULT '',
      color TEXT NOT NULL DEFAULT '#64748b',
      sort_order INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1,
      UNIQUE(company_id, value)
    )`);
  } catch (e) {
    console.warn("[db] bank_status_options:", e.message);
  }
  try {
    database.exec(`CREATE TABLE IF NOT EXISTS bank_tx_pending (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id TEXT NOT NULL DEFAULT '',
      tx_id TEXT NOT NULL DEFAULT '',
      tx_type TEXT NOT NULL DEFAULT '',
      amount REAL NOT NULL DEFAULT 0,
      username TEXT NOT NULL DEFAULT '',
      name TEXT NOT NULL DEFAULT '',
      tx_time TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL DEFAULT 'pending',
      bank_account_id INTEGER NOT NULL DEFAULT 0,
      approve_mode TEXT NOT NULL DEFAULT '',
      c_status TEXT NOT NULL DEFAULT '',
      approved_entry_time TEXT NOT NULL DEFAULT '',
      approved_at TEXT,
      approved_by TEXT NOT NULL DEFAULT '',
      decided_at TEXT,
      decided_by TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(company_id, tx_id)
    )`);
    database.exec(
      "CREATE INDEX IF NOT EXISTS idx_bank_pending_state ON bank_tx_pending(company_id, state)"
    );
    // OCR 挑单（services/slipOcr.js 的 pickRows）不带 company_id，上面那条用不上，每来一张单就全表扫一次
    // ——这张表只增不减（2026-12-09 极限压测发现）。
    database.exec(
      "CREATE INDEX IF NOT EXISTS idx_bank_pending_state_type ON bank_tx_pending(state, tx_type, id)"
    );
    ensureColumn(database, "bank_tx_pending", "approved_entry_time", "TEXT NOT NULL DEFAULT ''");
    ensureColumn(database, "bank_tx_pending", "approved_at", "TEXT");
    ensureColumn(database, "bank_tx_pending", "approved_by", "TEXT NOT NULL DEFAULT ''");
    // 平台单在盘方那边的状态（PENDING / COMPLETED / REJECTED / CANCELLED）。空串 = 老数据：
    // 那时只拉 COMPLETED，等同已完成。见 lib/platformPending.js。
    ensureColumn(database, "bank_tx_pending", "platform_status", "TEXT NOT NULL DEFAULT ''");
    // 客户上传的付款单据（盘方 details.slip 等，sync.js 的 attachmentUrlFromTransaction）。
    // 接单区缩略图经 GET /api/banks/pending-tx/:txId/receipt 由服务端代取，浏览器不直连盘方 CDN。
    ensureColumn(database, "bank_tx_pending", "attachment_url", "TEXT NOT NULL DEFAULT ''");
    // 单据 REF 草稿（接单区员工填 / 以后 OCR 填），审批时写进 bank_ledger.slip_ref。
    // slip_ref_source：manual / ocr，OCR 不覆盖员工手填的。
    ensureColumn(database, "bank_tx_pending", "slip_ref", "TEXT NOT NULL DEFAULT ''");
    ensureColumn(database, "bank_tx_pending", "slip_ref_source", "TEXT NOT NULL DEFAULT ''");
    // 单据 OCR（services/slipOcr.js）：识别结果与重试状态。ocr_attachment_url = 识别的是哪张图
    // （客户换图就重新识别）；ocr_ref_conf = REF 那几个字的最低置信度，-1 = 没认出。
    for (const [col, def] of [
      ["ocr_status", "TEXT NOT NULL DEFAULT ''"],
      ["ocr_attachment_url", "TEXT NOT NULL DEFAULT ''"],
      ["ocr_attempts", "INTEGER NOT NULL DEFAULT 0"],
      ["ocr_error", "TEXT NOT NULL DEFAULT ''"],
      ["ocr_ref", "TEXT NOT NULL DEFAULT ''"],
      ["ocr_amount", "TEXT NOT NULL DEFAULT ''"],
      ["ocr_account", "TEXT NOT NULL DEFAULT ''"],
      ["ocr_ref_conf", "INTEGER NOT NULL DEFAULT -1"],
      ["ocr_at", "TEXT NOT NULL DEFAULT ''"],
    ]) {
      ensureColumn(database, "bank_tx_pending", col, def);
    }
    // 进账自动配对（services/autoClaim.js）：员工删过这张单的入账就不再自动审批（blocked = 1）；
    // 自动审批重试 3 次都失败的原因（有值 = 停手，交给人）。
    ensureColumn(database, "bank_tx_pending", "auto_claim_blocked", "INTEGER NOT NULL DEFAULT 0");
    ensureColumn(database, "bank_tx_pending", "auto_claim_error", "TEXT NOT NULL DEFAULT ''");
    // 正在回写盘方的审批占着什么（lib/approvalHolds.js）；有结果就清空，重启时还留着的就是没落定的。
    ensureColumn(database, "bank_tx_pending", "approval_hold", "TEXT NOT NULL DEFAULT ''");
    // 加列之前进队的单：transactions 里有同一张（已完成的）就借它的地址；待审单下一轮同步时补上。
    // 单独 try：补不上只是缺几张缩略图，不能连累同一个 try 里后面的迁移。
    try {
    database.exec(`
      UPDATE bank_tx_pending SET attachment_url = (
        SELECT TRIM(t.attachment_url) FROM transactions t
        WHERE t.company_id = bank_tx_pending.company_id AND t.id = bank_tx_pending.tx_id
      )
      WHERE attachment_url = '' AND EXISTS (
        SELECT 1 FROM transactions t
        WHERE t.company_id = bank_tx_pending.company_id AND t.id = bank_tx_pending.tx_id
          AND TRIM(COALESCE(t.attachment_url, '')) <> ''
      )
    `);
    } catch (e) {
      console.warn("[db] bank_tx_pending attachment backfill:", e.message);
    }
    const migratedHelpRows = database.prepare(`
      UPDATE bank_ledger
      SET trf_amount = amount_in,
          amount_in = 0,
          updated_at = datetime('now')
      WHERE auto_generated = 1
        AND status = 'cash in'
        AND amount_in > 0
        AND trf_amount = 0
        AND EXISTS (
          SELECT 1
          FROM bank_tx_pending p
          WHERE p.company_id = bank_ledger.company_id
            AND p.tx_id = bank_ledger.tx_id
            AND p.approve_mode = 'help'
        )
    `).run();
    if (Number(migratedHelpRows?.changes || 0) > 0) {
      console.log(`[db] moved ${migratedHelpRows.changes} helped withdraw rows to HELP TRF`);
    }
  } catch (e) {
    console.warn("[db] bank_tx_pending:", e.message);
  }
  // Telegram 出站队列 + bot 轮询游标（老库兜底，新库由 schema.sql 建）
  try {
    database.exec(`CREATE TABLE IF NOT EXISTS telegram_outbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id TEXT NOT NULL DEFAULT '',
      bot_key TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL DEFAULT 'alert',
      bank_account_id INTEGER NOT NULL DEFAULT 0,
      text TEXT NOT NULL DEFAULT '',
      parse_mode TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      sent_at TEXT
    )`);
    // 'HTML' = text 已转义且含 <pre>；'' = 纯文本。老库里已有的 pending 行默认 ''，
    // 于是照纯文本发出去，不会因为未转义的 `&` 被 Telegram 400 掉。
    ensureColumn(database, "telegram_outbox", "parse_mode", "TEXT NOT NULL DEFAULT ''");
    database.exec(
      "CREATE INDEX IF NOT EXISTS idx_tg_outbox_state ON telegram_outbox(state, id)"
    );
  } catch (e) {
    console.warn("[db] telegram_outbox:", e.message);
  }
  // 已发出的报警消息，复位时凭 message_id 撤回（老库兜底，新库由 schema.sql 建）
  try {
    database.exec(`CREATE TABLE IF NOT EXISTS telegram_sent_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      outbox_id INTEGER NOT NULL DEFAULT 0,
      company_id TEXT NOT NULL DEFAULT '',
      bank_account_id INTEGER NOT NULL DEFAULT 0,
      bot_key TEXT NOT NULL DEFAULT '',
      chat_id TEXT NOT NULL DEFAULT '',
      message_id INTEGER NOT NULL,
      sent_at TEXT NOT NULL DEFAULT (datetime('now')),
      retracted_at TEXT NOT NULL DEFAULT '',
      retract_method TEXT NOT NULL DEFAULT '',
      retract_error TEXT NOT NULL DEFAULT ''
    )`);
    database.exec(
      `CREATE INDEX IF NOT EXISTS idx_tg_sent_outstanding
       ON telegram_sent_messages(bank_account_id, retracted_at, outbox_id)`
    );
  } catch (e) {
    console.warn("[db] telegram_sent_messages:", e.message);
  }
  try {
    database.exec(`CREATE TABLE IF NOT EXISTS telegram_bot_state (
      bot_key TEXT PRIMARY KEY,
      update_offset INTEGER NOT NULL DEFAULT 0,
      token_fingerprint TEXT NOT NULL DEFAULT '',
      last_error TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`);
  } catch (e) {
    console.warn("[db] telegram_bot_state:", e.message);
  }
  // 全局设置 KV（老库兜底，新库由 schema.sql 建）
  try {
    database.exec(`CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_by TEXT NOT NULL DEFAULT ''
    )`);
  } catch (e) {
    console.warn("[db] app_settings:", e.message);
  }
  // Google Sheets 同步（老库兜底，新库由 schema.sql 建）。
  // 全局凭证与节奏走 app_settings 的 'sheets' 键，这里只有 per-company 的部分。
  try {
    database.exec(`CREATE TABLE IF NOT EXISTS sheets_settings (
      company_id TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 0,
      spreadsheet_id TEXT NOT NULL DEFAULT '',
      sa_client_email TEXT NOT NULL DEFAULT '',
      sa_private_key TEXT NOT NULL DEFAULT '',
      tx_enabled INTEGER NOT NULL DEFAULT 1,
      tx_start_month TEXT NOT NULL DEFAULT '',
      tx_columns_profile TEXT NOT NULL DEFAULT 'minimal',
      ledger_enabled INTEGER NOT NULL DEFAULT 1,
      daily_enabled INTEGER NOT NULL DEFAULT 1,
      monthly_enabled INTEGER NOT NULL DEFAULT 1,
      input_enabled INTEGER NOT NULL DEFAULT 1,
      input_buffer_rows INTEGER NOT NULL DEFAULT 200,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`);
    database.exec(`CREATE TABLE IF NOT EXISTS sheets_sync_state (
      company_id TEXT PRIMARY KEY,
      last_event_id INTEGER NOT NULL DEFAULT 0,
      dirty_tabs_json TEXT NOT NULL DEFAULT '[]',
      last_daily_hash TEXT NOT NULL DEFAULT '',
      last_ledger_hash TEXT NOT NULL DEFAULT '',
      last_monthly_hash TEXT NOT NULL DEFAULT '',
      last_options_hash TEXT NOT NULL DEFAULT '',
      ledger_row_count INTEGER NOT NULL DEFAULT 0,
      daily_row_count INTEGER NOT NULL DEFAULT 0,
      input_next_row INTEGER NOT NULL DEFAULT 0,
      last_count_check_at TEXT NOT NULL DEFAULT '',
      last_push_at TEXT,
      last_push_ok INTEGER,
      last_push_msg TEXT NOT NULL DEFAULT '',
      pushed_rows_total INTEGER NOT NULL DEFAULT 0,
      last_import_at TEXT,
      imported_rows_total INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`);
    database.exec(`CREATE TABLE IF NOT EXISTS sheets_row_map (
      company_id TEXT NOT NULL,
      tab_title TEXT NOT NULL,
      row_key TEXT NOT NULL,
      row_number INTEGER NOT NULL,
      content_hash TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (company_id, tab_title, row_key)
    )`);
    database.exec(`CREATE TABLE IF NOT EXISTS sheets_manual_entries (
      company_id TEXT NOT NULL,
      entry_id TEXT NOT NULL,
      row_number INTEGER NOT NULL DEFAULT 0,
      ledger_id INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL DEFAULT 'ok',
      message TEXT NOT NULL DEFAULT '',
      payload_json TEXT NOT NULL DEFAULT '{}',
      imported_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (company_id, entry_id)
    )`);
    ensureIndex(
      database,
      "idx_sheets_rowmap_pos",
      "CREATE INDEX idx_sheets_rowmap_pos ON sheets_row_map(company_id, tab_title, row_number)"
    );
    ensureIndex(
      database,
      "idx_sheets_manual_state",
      "CREATE INDEX idx_sheets_manual_state ON sheets_manual_entries(company_id, state, imported_at DESC)"
    );
  } catch (e) {
    console.warn("[db] sheets sync:", e.message);
  }
  // 数据库快照备份日志（老库兜底，新库由 schema.sql 建）
  try {
    database.exec(`CREATE TABLE IF NOT EXISTS db_backup_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL DEFAULT 'daily',
      file_path TEXT NOT NULL DEFAULT '',
      bytes INTEGER NOT NULL DEFAULT 0,
      started_at TEXT NOT NULL DEFAULT (datetime('now')),
      finished_at TEXT,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      ok INTEGER NOT NULL DEFAULT 0,
      message TEXT NOT NULL DEFAULT '',
      pruned INTEGER NOT NULL DEFAULT 0
    )`);
    ensureIndex(
      database,
      "idx_db_backup_log_time",
      "CREATE INDEX idx_db_backup_log_time ON db_backup_log(started_at DESC)"
    );
  } catch (e) {
    console.warn("[db] db_backup_log:", e.message);
  }
  try {
    const { ensureAuditSchema, backfillAuditHistory } = require("../lib/auditLog");
    ensureAuditSchema(database);
    const inserted = backfillAuditHistory(database);
    if (inserted > 0) console.log(`[db] audit history backfilled: ${inserted} event(s)`);
  } catch (e) {
    console.warn("[db] audit history:", e.message);
  }
}

/**
 * 把实例 locale（时区 + 币种）注入进程。
 *
 * ⚠️ 必须在 getDb() 内部、conn.exec(schema) 之后、**migrate(conn) 之前**调。因为
 * migrate 会跑 backfillDateColumns()（用 dateKeyFromIso），放到 migrate 之后它就会在
 * 默认 Sydney 下执行。
 * app_settings 表在 conn.exec(schema) 之后就存在了。
 *
 * index.js 里 scheduler / telegramBots / backup / cleanup 全在 getDb() 之后启动，
 * 所以这一处注入覆盖整个进程。
 */
function bootstrapLocale(database) {
  const { getLocaleSettings, saveLocaleSettings, LOCALE_KEY } = require("../lib/appSettings");
  const { setLocale } = require("../lib/locale");
  try {
    // 首次启动从 config.json 的 timezone 播种。那是 DB 还不存在时唯一能设时区的
    // 地方，也让 DEPLOY.md 里「config.json → timezone」那句话从此成立——它在这次
    // 改动之前是个全项目零读取的死配置。
    const existing = database.prepare("SELECT 1 FROM app_settings WHERE key = ?").get(LOCALE_KEY);
    if (!existing) {
      let cfg = {};
      try {
        cfg = require("../lib/readConfig").readConfig() || {};
      } catch (_) {}
      // PAPUA：币种也从 config.json 播种（原版只播种时区，币种靠后台再改）。
      const seed = {};
      const tz = String(cfg.timezone || "").trim();
      const currency = String(cfg.currency || "").trim();
      if (tz) seed.timezone = tz;
      if (currency) seed.currency = currency;
      if (Object.keys(seed).length) saveLocaleSettings(database, seed, "bootstrap");
    }
  } catch (e) {
    // 播种失败不该让进程起不来：下面的 getLocaleSettings 会退回默认值。
    console.warn("[db] locale seed:", e.message);
  }
  const applied = setLocale(getLocaleSettings(database));
  console.log(`[db] locale: ${applied.timezone} / ${applied.currency}`);
  return applied;
}

function applyDbPragmas(conn) {
  const pragmas = [
    "PRAGMA journal_mode = WAL",
    "PRAGMA busy_timeout = 10000",
    "PRAGMA synchronous = NORMAL",
    "PRAGMA temp_store = MEMORY",
    "PRAGMA cache_size = -64000",
  ];
  for (const p of pragmas) {
    try {
      conn.exec(p);
    } catch (_) {}
  }
}

// 同一条 SQL 只编译一次（2026-12-26 高峰压测：每个请求现编译 SQL 占了主线程 14%）。
// 全项目的语句都是用完就完的 get / all / run，没有 iterate / pluck / raw 这类会留状态的用法，所以可以放心共用；
// **以后要用那几种，别从 getDb() 拿语句**（stmt-cache.test.js 守着）。
// 迁移跑完才套上：启动时还在改表结构。拼出来的 SQL（IN (?,?,…)）很多种，按最近使用只留 STATEMENTS_KEPT 条。
const STATEMENTS_KEPT = 500;
function cacheStatements(conn) {
  const prepare = conn.prepare.bind(conn);
  const kept = new Map();
  conn.prepare = (sql) => {
    let stmt = kept.get(sql);
    if (stmt) kept.delete(sql);
    else stmt = prepare(sql);
    kept.set(sql, stmt); // 挪到最后 = 最近用过
    if (kept.size > STATEMENTS_KEPT) kept.delete(kept.keys().next().value);
    return stmt;
  };
}

function getDb() {
  if (!db) {
    fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
    const conn = openDatabase();
    applyDbPragmas(conn);
    conn.exec(fs.readFileSync(SCHEMA_PATH, "utf8").replace(/^\uFEFF/, ""));
    bootstrapLocale(conn);
    migrate(conn);
    ensurePromoColumns(conn);
    cacheStatements(conn);
    db = conn;
  }
  return db;
}

function seedAdmin(cfg) {
  const database = getDb();
  if (database.prepare("SELECT COUNT(*) AS n FROM users").get().n > 0) return;
  const { username, password, name } = cfg.admin;
  const hash = bcrypt.hashSync(password, 10);
  database
    .prepare(
      "INSERT INTO users (username, password_hash, name, role, status) VALUES (?, ?, ?, 'admin', 'active')"
    )
    .run(username, hash, name || "\u7ba1\u7406\u5458");
  console.log("[db] admin account created:", username);
}

module.exports = { getDb, seedAdmin, DB_PATH, ensurePromoColumns };
