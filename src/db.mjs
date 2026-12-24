import { DatabaseSync } from 'node:sqlite';
import { directionSchema } from './flow-directions.mjs';
import { migrateBilling, migrateResetCredit } from './reseller-credit.mjs';
import { AUTO_RECHARGE_SCHEMA } from './auto-recharge.mjs';
import { PLAN_CHANGE_SCHEMA } from './plan-change.mjs';
import { TRANSFER_SETTLEMENTS_SCHEMA } from './transfer-settlements.mjs';
import { COMMISSION_SCHEMA } from './commissions.mjs';
import { RETAIL_SCHEMA } from './retail-invoices.mjs';
import { mkdirSync, chmodSync } from 'node:fs';
import { dirname } from 'node:path';
import { SERVICE_COMMERCE_SCHEMA } from './service-commerce.mjs';
import { SERVICE_POLICY_SCHEMA } from './service-policies.mjs';
import { UI_PREFERENCES_SCHEMA } from './ui-preferences.mjs';
import { REFERENCE_SUBSCRIBERS_SCHEMA } from './reference-subscribers.mjs';
import { REFERENCE_OPERATIONS_SCHEMA } from './reference-operations.mjs';
import { REFERENCE_AUTH_SCHEMA } from './reference-auth.mjs';
import { REFERENCE_ACCESS_SCHEMA } from './reference-access.mjs';
import { REFERENCE_SYSTEM_SCHEMA } from './reference-system.mjs';
import { REFERENCE_USER_CONTROLS_SCHEMA } from './reference-user-controls.mjs';
import { REFERENCE_DOCUMENTS_SCHEMA } from './reference-documents.mjs';
import { REFERENCE_REFILL_CANCEL_SCHEMA } from './reference-refill-cancel.mjs';
import { migrateGroupRefunds, REFERENCE_REFUNDS_SCHEMA } from './reference-refunds.mjs';
import { REFERENCE_PUNISHMENT_SCHEMA } from './reference-punishment.mjs';
import { REFERENCE_TELEMETRY_SCHEMA, REFERENCE_SPEED_HISTORY_SCHEMA } from './reference-telemetry.mjs';
import { REFERENCE_AUTH_LOG_SCHEMA } from './reference-auth-log.mjs';
import { migrateRecovery } from './accounting-recovery.mjs';
import { LB_ABUSE_SCHEMA } from './lb-abuse.mjs';

export const HOURLY_USAGE_SPLIT_SCHEMA = `
  CREATE TABLE IF NOT EXISTS hourly_usage_split(
    subscriber_id TEXT NOT NULL, hour_utc TEXT NOT NULL,
    free_time_bytes INTEGER NOT NULL CHECK(free_time_bytes>=0),
    network_bypass_bytes INTEGER NOT NULL CHECK(network_bypass_bytes>=0),
    PRIMARY KEY(subscriber_id,hour_utc),
    FOREIGN KEY(subscriber_id,hour_utc) REFERENCES reference_hourly_usage(subscriber_id,hour_utc) ON DELETE CASCADE
  );`;

function migrateNasRetirement(db) {
  const expected=['id','name','ip','coa_port','secret','exporter_ip','created_at','rate_profile'];
  // Rebuilding a table must not silently discard an operator's custom index or
  // trigger. This migration understands exactly the native schema20 NAS table.
  function preflight() {
    const columns=db.prepare('PRAGMA table_xinfo(nas)').all(),objects=db.prepare("SELECT type,name,sql FROM sqlite_master WHERE tbl_name='nas' ORDER BY name").all(),indexes=db.prepare('PRAGMA index_list(nas)').all();
    const canonical="CREATE TABLE nas(id TEXT PRIMARY KEY,name TEXT NOT NULL,ip TEXT NOT NULL UNIQUE,coa_port INTEGER NOT NULL,secret TEXT NOT NULL,exporter_ip TEXT NOT NULL UNIQUE,created_at TEXT NOT NULL, rate_profile TEXT NOT NULL DEFAULT 'filter-id')";
    const metadata=expected.map((name,cid)=>[cid,name,name==='coa_port'?'INTEGER':'TEXT',name==='id'?0:1,name==='rate_profile'?"'filter-id'":null,name==='id'?1:0,0]);
    if(objects.find(row=>row.type==='table')?.sql?.replace(/\s+/g,' ').trim()!==canonical||db.prepare('PRAGMA foreign_key_list(nas)').all().length||
     JSON.stringify(columns.map(row=>[row.cid,row.name,row.type,row.notnull,row.dflt_value,row.pk,row.hidden]))!==JSON.stringify(metadata)||
     objects.some(row=>row.type!=='table'&&(row.type!=='index'||row.sql!==null))||indexes.length!==3||
     ![['id','pk'],['ip','u'],['exporter_ip','u']].every(([column,origin])=>indexes.some(row=>row.unique===1&&row.origin===origin&&row.partial===0&&JSON.stringify(db.prepare('SELECT name FROM pragma_index_info(?) ORDER BY seqno').all(row.name).map(item=>item.name))===JSON.stringify([column])))||
     db.prepare("SELECT 1 FROM sqlite_master WHERE name IN ('nas_schema21','nas_active_ip','nas_active_exporter_ip')").get())throw new Error('NAS schema contains unsupported custom definitions; review them before migration');
  }
  if(db.isTransaction)throw new Error('NAS migration requires its own database transaction');
  db.exec('PRAGMA foreign_keys=OFF');
  try {
    if(db.prepare('PRAGMA foreign_keys').get().foreign_keys!==0)throw new Error('NAS migration could not control foreign key enforcement');
    db.exec('BEGIN IMMEDIATE');
    preflight();
    db.exec(`
      CREATE TABLE nas_schema21(id TEXT PRIMARY KEY,name TEXT NOT NULL,ip TEXT NOT NULL,coa_port INTEGER NOT NULL,secret TEXT NOT NULL,exporter_ip TEXT NOT NULL,created_at TEXT NOT NULL,rate_profile TEXT NOT NULL DEFAULT 'filter-id',deleted_at TEXT);
      INSERT INTO nas_schema21(id,name,ip,coa_port,secret,exporter_ip,created_at,rate_profile) SELECT id,name,ip,coa_port,secret,exporter_ip,created_at,rate_profile FROM nas;`);
    const projection=expected.join(',');
    if(db.prepare(`SELECT COUNT(*) n FROM (SELECT ${projection} FROM nas EXCEPT SELECT ${projection} FROM nas_schema21)`).get().n||
       db.prepare(`SELECT COUNT(*) n FROM (SELECT ${projection} FROM nas_schema21 EXCEPT SELECT ${projection} FROM nas)`).get().n||
       db.prepare('SELECT COUNT(*) n FROM nas').get().n!==db.prepare('SELECT COUNT(*) n FROM nas_schema21').get().n)throw new Error('NAS migration did not preserve the original records');
    db.exec(`DROP TABLE nas; ALTER TABLE nas_schema21 RENAME TO nas;
      CREATE UNIQUE INDEX nas_active_ip ON nas(ip) WHERE deleted_at IS NULL;
      CREATE UNIQUE INDEX nas_active_exporter_ip ON nas(exporter_ip) WHERE deleted_at IS NULL;`);
    if(db.prepare('PRAGMA foreign_key_check').all().length)throw new Error('NAS migration failed its foreign key check');
    db.exec('PRAGMA user_version=21; COMMIT');
  } catch(error) { if(db.isTransaction)db.exec('ROLLBACK');throw error; }
  finally { db.exec('PRAGMA foreign_keys=ON'); }
  if(db.prepare('PRAGMA foreign_keys').get().foreign_keys!==1)throw new Error('Database foreign key enforcement could not be restored');
}

export function openDatabase(path, { timezone = 'UTC' } = {}) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path,{allowExtension:false,enableDoubleQuotedStringLiterals:false});
  db.exec('PRAGMA trusted_schema=OFF');
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;');
  const version = db.prepare('PRAGMA user_version').get().user_version;
  if (version > 26) { db.close(); throw new Error('Database schema is newer than this application'); }
  if (version === 0) db.exec(`BEGIN IMMEDIATE;
    CREATE TABLE resellers(id TEXT PRIMARY KEY,name TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'active',created_at TEXT NOT NULL);
    CREATE TABLE operators(id TEXT PRIMARY KEY,role TEXT NOT NULL CHECK(role IN ('admin','reseller')),reseller_id TEXT REFERENCES resellers(id),email TEXT NOT NULL UNIQUE COLLATE NOCASE,name TEXT NOT NULL,password_hash TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'active',created_at TEXT NOT NULL);
    CREATE TABLE login_sessions(token_hash TEXT PRIMARY KEY,operator_id TEXT NOT NULL REFERENCES operators(id),expires_at TEXT NOT NULL);
    CREATE INDEX login_sessions_expiry ON login_sessions(expires_at);
    CREATE TABLE plans(id TEXT PRIMARY KEY,name TEXT NOT NULL,price_cents INTEGER NOT NULL,currency TEXT NOT NULL,cycle_days INTEGER NOT NULL,daily_quota_bytes INTEGER NOT NULL,down_kbps INTEGER NOT NULL,up_kbps INTEGER NOT NULL,fup_down_kbps INTEGER NOT NULL,fup_up_kbps INTEGER NOT NULL,created_at TEXT NOT NULL);
    CREATE TABLE subscribers(id TEXT PRIMARY KEY,name TEXT NOT NULL,username TEXT NOT NULL UNIQUE,secret TEXT NOT NULL,plan_id TEXT NOT NULL REFERENCES plans(id),reseller_id TEXT REFERENCES resellers(id),email TEXT,status TEXT NOT NULL DEFAULT 'active',valid_until TEXT,created_at TEXT NOT NULL);
    CREATE INDEX subscribers_reseller ON subscribers(reseller_id);
    CREATE TABLE invoices(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL UNIQUE,subscriber_id TEXT NOT NULL REFERENCES subscribers(id),plan_id TEXT NOT NULL REFERENCES plans(id),plan_name TEXT NOT NULL,amount_cents INTEGER NOT NULL,currency TEXT NOT NULL,cycle_days INTEGER NOT NULL,status TEXT NOT NULL DEFAULT 'pending',created_at TEXT NOT NULL,paid_at TEXT);
    CREATE UNIQUE INDEX one_pending_invoice ON invoices(subscriber_id) WHERE status='pending';
    CREATE TABLE payments(id TEXT PRIMARY KEY,invoice_id TEXT NOT NULL UNIQUE REFERENCES invoices(id),amount_cents INTEGER NOT NULL,reference TEXT NOT NULL UNIQUE,operator_id TEXT NOT NULL REFERENCES operators(id),created_at TEXT NOT NULL);
    CREATE TABLE bypasses(id TEXT PRIMARY KEY,name TEXT NOT NULL,cidr TEXT NOT NULL UNIQUE,created_at TEXT NOT NULL);
    CREATE TABLE nas(id TEXT PRIMARY KEY,name TEXT NOT NULL,ip TEXT NOT NULL UNIQUE,coa_port INTEGER NOT NULL,secret TEXT NOT NULL,exporter_ip TEXT NOT NULL UNIQUE,created_at TEXT NOT NULL);
    CREATE TABLE sessions(id TEXT PRIMARY KEY,nas_id TEXT NOT NULL REFERENCES nas(id),acct_session_id TEXT NOT NULL,subscriber_id TEXT NOT NULL REFERENCES subscribers(id),framed_ip TEXT,started_at TEXT NOT NULL,ended_at TEXT,last_seen TEXT NOT NULL,last_event TEXT NOT NULL,session_time INTEGER NOT NULL DEFAULT 0,input_bytes INTEGER NOT NULL DEFAULT 0,output_bytes INTEGER NOT NULL DEFAULT 0,applied_policy TEXT,UNIQUE(nas_id,acct_session_id));
    CREATE INDEX sessions_ip_time ON sessions(nas_id,framed_ip,started_at,ended_at);
    CREATE INDEX sessions_subscriber ON sessions(subscriber_id,ended_at);
    CREATE TABLE daily_usage(subscriber_id TEXT NOT NULL REFERENCES subscribers(id),day TEXT NOT NULL,chargeable_bytes INTEGER NOT NULL DEFAULT 0,bypass_bytes INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(subscriber_id,day));
    CREATE TABLE flow_batches(exporter_ip TEXT NOT NULL,batch_id TEXT NOT NULL,received_at TEXT NOT NULL,PRIMARY KEY(exporter_ip,batch_id));
    CREATE TABLE collector_stats(id INTEGER PRIMARY KEY CHECK(id=1),last_seen TEXT,accepted_batches INTEGER NOT NULL DEFAULT 0,rejected_batches INTEGER NOT NULL DEFAULT 0,rejected_records INTEGER NOT NULL DEFAULT 0,unmapped_records INTEGER NOT NULL DEFAULT 0,ambiguous_records INTEGER NOT NULL DEFAULT 0);
    INSERT INTO collector_stats(id) VALUES(1);
    CREATE TABLE coa_actions(id TEXT PRIMARY KEY,session_id TEXT NOT NULL UNIQUE REFERENCES sessions(id),policy TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,next_attempt TEXT NOT NULL,last_error TEXT,created_at TEXT NOT NULL);
    CREATE TABLE audit(id TEXT PRIMARY KEY,operator_id TEXT,reseller_id TEXT,action TEXT NOT NULL,detail TEXT NOT NULL,created_at TEXT NOT NULL);
    CREATE INDEX audit_created ON audit(created_at);
    PRAGMA user_version=1; COMMIT;`);
  if (version <= 1) db.exec(`BEGIN IMMEDIATE;
    ALTER TABLE subscribers ADD COLUMN static_ip TEXT;
    ALTER TABLE subscribers ADD COLUMN framed_pool TEXT;
    CREATE UNIQUE INDEX subscribers_static_ip ON subscribers(static_ip) WHERE static_ip IS NOT NULL;
    ALTER TABLE sessions ADD COLUMN force_disconnect INTEGER NOT NULL DEFAULT 0;
    PRAGMA user_version=2; COMMIT;`);
  if (version <= 2) db.exec(`BEGIN IMMEDIATE;
    ALTER TABLE nas ADD COLUMN rate_profile TEXT NOT NULL DEFAULT 'filter-id';
    ALTER TABLE plans ADD COLUMN international_kbps INTEGER;
    ALTER TABLE plans ADD COLUMN fup_international_kbps INTEGER;
    PRAGMA user_version=3; COMMIT;`);
  if (version <= 3) db.exec(`BEGIN IMMEDIATE;
    ALTER TABLE plans ADD COLUMN service_settings_json TEXT;
    ALTER TABLE plans ADD COLUMN source_host TEXT;
    ALTER TABLE plans ADD COLUMN source_id INTEGER;
    ALTER TABLE plans ADD COLUMN source_hash TEXT;
    CREATE UNIQUE INDEX plans_source_identity ON plans(source_host,source_id) WHERE source_host IS NOT NULL AND source_id IS NOT NULL;
    ALTER TABLE invoices ADD COLUMN billing_terms_json TEXT;
    CREATE TABLE catalogue_imports(source_host TEXT PRIMARY KEY,source_hash TEXT NOT NULL,revision TEXT,settings_json TEXT NOT NULL,imported_at TEXT NOT NULL,excluded_pending_drafts INTEGER NOT NULL DEFAULT 0);
    PRAGMA user_version=4; COMMIT;`);
  if (version <= 4) db.exec(`BEGIN IMMEDIATE;
    ALTER TABLE plans ADD COLUMN edit_revision INTEGER NOT NULL DEFAULT 0 CHECK(edit_revision>=0);
    ALTER TABLE plans ADD COLUMN local_override INTEGER NOT NULL DEFAULT 0 CHECK(local_override IN (0,1));
    UPDATE plans SET local_override=1,edit_revision=1
    WHERE service_settings_json IS NOT NULL AND json_valid(service_settings_json) AND (
      json_type(service_settings_json,'$.local_edits') IS NOT NULL OR
      json_type(service_settings_json,'$.billing.invoice_price_cents') IS NOT NULL OR
      json_type(service_settings_json,'$.billing.invoice_currency') IS NOT NULL OR
      (json_extract(service_settings_json,'$.source_snapshot.name') IS NOT NULL AND name<>json_extract(service_settings_json,'$.source_snapshot.name')) OR
      (json_extract(service_settings_json,'$.billing.currency') IS NOT NULL AND currency<>json_extract(service_settings_json,'$.billing.currency')) OR
      (json_extract(service_settings_json,'$.billing.source_prices.default_price') IS NOT NULL AND price_cents<>round(CAST(json_extract(service_settings_json,'$.billing.source_prices.default_price') AS REAL)*100))
    );
    PRAGMA user_version=5; COMMIT;`);
  if (version <= 5) {
    const hasCommerce = db.prepare('PRAGMA table_info(invoices)').all().some(column => column.name === 'kind');
    db.exec(`BEGIN IMMEDIATE; ${hasCommerce ? '' : SERVICE_COMMERCE_SCHEMA} ${SERVICE_POLICY_SCHEMA} PRAGMA user_version=6; COMMIT;`);
  }
  if (version <= 6) db.exec(`BEGIN IMMEDIATE;
    CREATE TABLE billing_settings(id INTEGER PRIMARY KEY CHECK(id=1),currency TEXT NOT NULL CHECK(length(currency)=3),quota_bytes_per_mb INTEGER NOT NULL CHECK(quota_bytes_per_mb IN (1000000,1048576)),revision INTEGER NOT NULL DEFAULT 0 CHECK(revision>=0),updated_at TEXT NOT NULL);
    INSERT INTO billing_settings VALUES(1,'USD',1000000,0,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
    PRAGMA user_version=7; COMMIT;`);
  if (version <= 7) {
    const zone = value => {
      try { return typeof value === 'string' && value && !/^[+-]/.test(value) ? new Intl.DateTimeFormat('en', { timeZone:value }).resolvedOptions().timeZone : null; }
      catch { return null; }
    };
    const inherited = db.prepare("SELECT DISTINCT json_extract(service_settings_json,'$.quota.timezone') timezone FROM plans WHERE service_settings_json IS NOT NULL AND json_valid(service_settings_json) AND json_extract(service_settings_json,'$.quota.timezone') IS NOT NULL").all();
    const inheritedZones = new Set(inherited.map(row => zone(row.timezone)));
    const seeded = inheritedZones.size === 1 && !inheritedZones.has(null) ? [...inheritedZones][0] : zone(timezone);
    if (!seeded) { db.close(); throw new Error('A valid configured timezone is required for daily reset migration'); }
    db.exec("BEGIN IMMEDIATE; ALTER TABLE billing_settings ADD COLUMN daily_reset_timezone TEXT NOT NULL DEFAULT ''; ");
    try { db.prepare('UPDATE billing_settings SET daily_reset_timezone=? WHERE id=1').run(seeded); db.exec('PRAGMA user_version=8; COMMIT;'); }
    catch (error) { db.exec('ROLLBACK'); db.close(); throw error; }
  }
  if (version <= 8) db.exec(`BEGIN IMMEDIATE; ${UI_PREFERENCES_SCHEMA} PRAGMA user_version=9; COMMIT;`);
  if (version <= 9) db.exec(`BEGIN IMMEDIATE; ${REFERENCE_SUBSCRIBERS_SCHEMA} ${REFERENCE_OPERATIONS_SCHEMA} PRAGMA user_version=10; COMMIT;`);
  if (version <= 10) db.exec(`BEGIN IMMEDIATE; ${REFERENCE_AUTH_SCHEMA} PRAGMA user_version=11; COMMIT;`);
  if (version <= 11) db.exec(`BEGIN IMMEDIATE; ${REFERENCE_ACCESS_SCHEMA} PRAGMA user_version=12; COMMIT;`);
  if (version <= 12) db.exec(`BEGIN IMMEDIATE; ${REFERENCE_SYSTEM_SCHEMA} PRAGMA user_version=13; COMMIT;`);
  if (version <= 13) db.exec(`BEGIN IMMEDIATE; ${REFERENCE_USER_CONTROLS_SCHEMA} PRAGMA user_version=14; COMMIT;`);
  if (version <= 14) db.exec(`BEGIN IMMEDIATE; ${REFERENCE_DOCUMENTS_SCHEMA} PRAGMA user_version=15; COMMIT;`);
  if (version <= 15) db.exec(`BEGIN IMMEDIATE; ${REFERENCE_REFILL_CANCEL_SCHEMA} PRAGMA user_version=16; COMMIT;`);
  if (version <= 16) db.exec(`BEGIN IMMEDIATE; ${REFERENCE_REFUNDS_SCHEMA} PRAGMA user_version=17; COMMIT;`);
  if (version <= 17) db.exec(`BEGIN IMMEDIATE; ${REFERENCE_PUNISHMENT_SCHEMA} PRAGMA user_version=18; COMMIT;`);
  if (version <= 18) db.exec(`BEGIN IMMEDIATE; ${REFERENCE_TELEMETRY_SCHEMA} PRAGMA user_version=19; COMMIT;`);
  if (version <= 19) db.exec(`BEGIN IMMEDIATE; ${REFERENCE_AUTH_LOG_SCHEMA} PRAGMA user_version=20; COMMIT;`);
  if (version <= 20) { try { migrateNasRetirement(db); } catch(error) { db.close();throw error; } }
  if (version <= 21) {
    try {
      db.exec(`BEGIN IMMEDIATE;
        ${directionSchema('daily_usage')}
        ${directionSchema('policy_monthly_usage')}
        ${directionSchema('reference_hourly_usage')}
        ALTER TABLE service_counter_usage ADD COLUMN peak_quota_bytes INTEGER CHECK(peak_quota_bytes BETWEEN 0 AND chargeable_bytes);
        PRAGMA user_version=22; COMMIT;`);
    } catch (error) { db.close(); throw error; }
  }
  if (version <= 22) {
    try { migrateBilling(db,RETAIL_SCHEMA,REFERENCE_SUBSCRIBERS_SCHEMA,REFERENCE_REFUNDS_SCHEMA); } catch(error) { db.close();throw error; }
  }
  if(version<=23){
    try {
      transaction(db,()=>{
        db.exec(AUTO_RECHARGE_SCHEMA + PLAN_CHANGE_SCHEMA + TRANSFER_SETTLEMENTS_SCHEMA + COMMISSION_SCHEMA);
        if(db.prepare('PRAGMA foreign_key_check').get())throw new Error('Invalid billing references');
        db.exec('PRAGMA user_version=24');
      });
    }catch(error){db.close();throw error;}
  }
  // Older dispatchers must not open a database with protected sessions.
  if(version<=24){
    try {
      transaction(db,()=>{
        migrateRecovery(db);
        db.exec('PRAGMA user_version=25');
      });
    }catch(error){db.close();throw error;}
  }
  if(version<=25){
    try {
      db.exec(`BEGIN IMMEDIATE; ${REFERENCE_SPEED_HISTORY_SCHEMA} PRAGMA user_version=26; COMMIT;`);
    } catch(error) { if(db.isTransaction)db.exec('ROLLBACK');db.close();throw error; }
  }
  migrateGroupRefunds(db);
  migrateResetCredit(db);
  db.exec(`CREATE TABLE IF NOT EXISTS service_payment_periods(
    invoice_id TEXT PRIMARY KEY REFERENCES invoices(id),previous_expiry TEXT,
    starts_at TEXT NOT NULL,ends_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS refund_expiry_changes(
    receipt_id TEXT PRIMARY KEY REFERENCES reference_refunds(id),
    invoice_id TEXT NOT NULL REFERENCES invoices(id),before_expiry TEXT NOT NULL,
    after_expiry TEXT,days_removed REAL NOT NULL,refunded_cents INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS refund_expiry_invoice ON refund_expiry_changes(invoice_id,refunded_cents);`);
  // Earlier buckets only identify the combined exemption. Keep those totals
  // authoritative and record the reason only for newly observed bytes.
  db.exec(`CREATE TABLE IF NOT EXISTS daily_usage_split(
    subscriber_id TEXT NOT NULL, day TEXT NOT NULL,
    free_time_bytes INTEGER NOT NULL CHECK(free_time_bytes>=0),
    network_bypass_bytes INTEGER NOT NULL CHECK(network_bypass_bytes>=0),
    PRIMARY KEY(subscriber_id,day),
    FOREIGN KEY(subscriber_id,day) REFERENCES daily_usage(subscriber_id,day) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS monthly_usage_split(
    subscriber_id TEXT NOT NULL, month TEXT NOT NULL,
    free_time_bytes INTEGER CHECK(free_time_bytes>=0),
    network_bypass_bytes INTEGER CHECK(network_bypass_bytes>=0),
    PRIMARY KEY(subscriber_id,month),
    FOREIGN KEY(subscriber_id,month) REFERENCES policy_monthly_usage(subscriber_id,month) ON DELETE CASCADE
  );
  ${HOURLY_USAGE_SPLIT_SCHEMA}
  CREATE TABLE IF NOT EXISTS company_categories(
    id TEXT PRIMARY KEY, category_key TEXT NOT NULL UNIQUE, name TEXT NOT NULL COLLATE NOCASE UNIQUE,
    archived INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 1);
  INSERT OR IGNORE INTO company_categories(id,category_key,name) VALUES
    ('00000000-0000-4000-8000-000000000001','Bandwidth','Bandwidth'),
    ('00000000-0000-4000-8000-000000000002','Company bills','Company bills'),
    ('00000000-0000-4000-8000-000000000003','Rent','Rent'),
    ('00000000-0000-4000-8000-000000000004','Salaries','Salaries'),
    ('00000000-0000-4000-8000-000000000005','Other expenses','Other expenses');
  CREATE TABLE IF NOT EXISTS company_directory(
    id TEXT PRIMARY KEY,kind TEXT NOT NULL CHECK(kind IN ('supplier','bandwidth')),
    name TEXT NOT NULL COLLATE NOCASE,notes TEXT NOT NULL,revision INTEGER NOT NULL DEFAULT 1,
    UNIQUE(kind,name));
  CREATE TABLE IF NOT EXISTS company_bandwidth_rates(
    id TEXT PRIMARY KEY,supplier TEXT NOT NULL REFERENCES company_directory(id),
    bandwidth TEXT NOT NULL REFERENCES company_directory(id),currency TEXT NOT NULL,
    price_units INTEGER NOT NULL CHECK(price_units>0),revision INTEGER NOT NULL DEFAULT 1,
    UNIQUE(supplier,bandwidth,currency));
  CREATE TABLE IF NOT EXISTS company_bills(
    id TEXT PRIMARY KEY, category TEXT NOT NULL, payee TEXT NOT NULL, description TEXT NOT NULL,
    cents INTEGER NOT NULL CHECK(cents>0), currency TEXT NOT NULL, due TEXT NOT NULL,
    monthly INTEGER NOT NULL, stop_month TEXT, created_by TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS company_bill_wallets(
    bill TEXT NOT NULL REFERENCES company_bills(id),period TEXT NOT NULL,
    onward INTEGER NOT NULL CHECK(onward IN (0,1)),
    wallet TEXT CHECK(wallet IN ('bandwidth','company','ceo')),
    PRIMARY KEY(bill,period,onward));
  CREATE TABLE IF NOT EXISTS company_bill_edits(
    bill TEXT NOT NULL REFERENCES company_bills(id),period TEXT NOT NULL, revision INTEGER NOT NULL,
    category TEXT NOT NULL,payee TEXT NOT NULL,description TEXT NOT NULL,cents INTEGER NOT NULL CHECK(cents>0),
    due TEXT NOT NULL,edited_by TEXT NOT NULL,edited_at TEXT NOT NULL,PRIMARY KEY(bill,period,revision));
  CREATE TABLE IF NOT EXISTS company_share_rules(
    revision INTEGER PRIMARY KEY, request_id TEXT UNIQUE NOT NULL, started TEXT NOT NULL,
    bandwidth INTEGER NOT NULL CHECK(bandwidth BETWEEN 0 AND 10000),
    company INTEGER NOT NULL CHECK(company BETWEEN 0 AND 10000),
    ceo INTEGER NOT NULL CHECK(ceo BETWEEN 0 AND 10000),
    operator TEXT NOT NULL, CHECK(bandwidth+company+ceo=10000));
  CREATE TABLE IF NOT EXISTS company_debt_details(
    source TEXT PRIMARY KEY,category TEXT NOT NULL,description TEXT NOT NULL,due TEXT,method TEXT NOT NULL,revision INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS company_share_entries(
    source TEXT NOT NULL, wallet TEXT NOT NULL CHECK(wallet IN ('bandwidth','company','ceo')),
    currency TEXT NOT NULL, cents INTEGER NOT NULL, day TEXT NOT NULL, recorded TEXT NOT NULL,
    label TEXT NOT NULL, detail TEXT NOT NULL, revision INTEGER NOT NULL REFERENCES company_share_rules(revision),
    PRIMARY KEY(source,wallet));
  CREATE TRIGGER IF NOT EXISTS company_share_no_update BEFORE UPDATE ON company_share_entries
    BEGIN SELECT RAISE(ABORT,'Posted share entries are immutable'); END;
  CREATE TRIGGER IF NOT EXISTS company_share_no_delete BEFORE DELETE ON company_share_entries
    BEGIN SELECT RAISE(ABORT,'Posted share entries are immutable'); END;
  CREATE INDEX IF NOT EXISTS company_share_day ON company_share_entries(day,wallet);
  CREATE TABLE IF NOT EXISTS company_receipts(
    bill TEXT NOT NULL REFERENCES company_bills(id), period TEXT NOT NULL,
    paid_on TEXT NOT NULL, recorded_by TEXT NOT NULL, PRIMARY KEY(bill,period));
  ${LB_ABUSE_SCHEMA}`);
  if(!db.prepare('PRAGMA table_info(company_directory)').all().some(c=>c.name==='archived')){
    db.exec('BEGIN IMMEDIATE');
    try{
      if(!db.prepare('PRAGMA table_info(company_directory)').all().some(c=>c.name==='archived'))
        db.exec('ALTER TABLE company_directory ADD COLUMN archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0,1))');
      db.exec('COMMIT');
    }catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error;}
  }
  if(!db.prepare('PRAGMA table_info(company_bandwidth_rates)').all().some(c=>c.name==='archived')){
    db.exec('BEGIN IMMEDIATE');
    try{
      if(!db.prepare('PRAGMA table_info(company_bandwidth_rates)').all().some(c=>c.name==='archived'))
        db.exec('ALTER TABLE company_bandwidth_rates ADD COLUMN archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0,1))');
      db.exec('COMMIT');
    }catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error;}
  }
  if(!db.prepare('PRAGMA table_info(company_bill_edits)').all().some(c=>c.name==='recurring')){
    db.exec('BEGIN IMMEDIATE');
    try{
      if(!db.prepare('PRAGMA table_info(company_bill_edits)').all().some(c=>c.name==='recurring'))
        db.exec('ALTER TABLE company_bill_edits ADD COLUMN recurring INTEGER NOT NULL DEFAULT 0 CHECK(recurring IN (0,1))');
      db.exec('COMMIT');
    }catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error;}
  }
  // Expiry and delivery queries must stay bounded as the 72h flow history
  // and the midnight policy queue grow. Both indexes are additive.
  db.exec(`CREATE INDEX IF NOT EXISTS flow_batches_received ON flow_batches(received_at);
           CREATE INDEX IF NOT EXISTS coa_actions_due ON coa_actions(next_attempt,created_at,id);`);
  // An address can become eligible through a new assignment or a later
  // accounting timestamp. Track moves across the UTC hour boundaries used
  // by flow-ingest. Same-hour refreshes need no extra revision write.
  db.exec(`CREATE TABLE IF NOT EXISTS flow_address_revisions(
    nas_id TEXT PRIMARY KEY, revision INTEGER NOT NULL
  );
  CREATE TRIGGER IF NOT EXISTS flow_address_insert AFTER INSERT ON sessions
  WHEN NEW.framed_ip IS NOT NULL BEGIN
    INSERT INTO flow_address_revisions(nas_id,revision) VALUES(NEW.nas_id,1)
    ON CONFLICT(nas_id) DO UPDATE SET revision=revision+1;
  END;
  CREATE TRIGGER IF NOT EXISTS flow_address_move AFTER UPDATE OF nas_id,framed_ip ON sessions
  WHEN NEW.framed_ip IS NOT NULL AND (NEW.nas_id IS NOT OLD.nas_id OR NEW.framed_ip IS NOT OLD.framed_ip) BEGIN
    INSERT INTO flow_address_revisions(nas_id,revision) VALUES(NEW.nas_id,1)
    ON CONFLICT(nas_id) DO UPDATE SET revision=revision+1;
  END;
  CREATE TRIGGER IF NOT EXISTS flow_address_time AFTER UPDATE OF last_seen,ended_at ON sessions
  WHEN NEW.framed_ip IS NOT NULL AND NEW.nas_id IS OLD.nas_id AND NEW.framed_ip IS OLD.framed_ip
    AND substr(coalesce(NEW.ended_at,NEW.last_seen),1,13)>substr(coalesce(OLD.ended_at,OLD.last_seen),1,13)
  BEGIN
    INSERT INTO flow_address_revisions(nas_id,revision) VALUES(NEW.nas_id,1)
    ON CONFLICT(nas_id) DO UPDATE SET revision=revision+1;
  END;`);
  db.exec(`CREATE TABLE IF NOT EXISTS subreseller_markups(
    reseller_id TEXT PRIMARY KEY REFERENCES resellers(id) ON DELETE CASCADE,
    parent_id TEXT NOT NULL REFERENCES resellers(id) ON DELETE CASCADE,
    basis_points INTEGER NOT NULL CHECK(basis_points BETWEEN 0 AND 1000000000));
    CREATE TABLE IF NOT EXISTS subreseller_service_markups(
      reseller_id TEXT NOT NULL REFERENCES subreseller_markups(reseller_id) ON DELETE CASCADE,
      plan_id TEXT NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
      basis_points INTEGER NOT NULL CHECK(basis_points BETWEEN 0 AND 1000000000),
      PRIMARY KEY(reseller_id,plan_id));
    CREATE TRIGGER IF NOT EXISTS clear_subreseller_markup AFTER UPDATE OF parent_reseller_id,deleted_at ON reference_reseller_profiles
    WHEN NEW.parent_reseller_id IS NOT OLD.parent_reseller_id OR NEW.deleted_at IS NOT NULL
    BEGIN DELETE FROM subreseller_markups WHERE reseller_id=NEW.reseller_id; END;`);
  db.exec(`CREATE TABLE IF NOT EXISTS recharge_schedule(
    subscriber_id TEXT PRIMARY KEY REFERENCES auto_recharge(subscriber_id) ON DELETE CASCADE,
    dates TEXT NOT NULL, waiting INTEGER NOT NULL DEFAULT 0 CHECK(waiting IN (0,1)),
    agreement TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS recharge_waiting ON recharge_schedule(subscriber_id) WHERE waiting=1;
    CREATE TRIGGER IF NOT EXISTS wake_scheduled_renewals AFTER INSERT ON reference_wallet_entries
    WHEN NEW.amount_cents>0
    BEGIN
      UPDATE recharge_schedule SET waiting=0 WHERE waiting=1 AND subscriber_id IN
      (SELECT r.subscriber_id FROM auto_recharge r JOIN reference_wallet_accounts w
       ON w.owner_kind='reseller' AND w.owner_id=r.reseller_id AND w.currency=r.currency
       WHERE w.id=NEW.account_id AND r.enabled=1);
    END;`);
  db.exec('CREATE INDEX IF NOT EXISTS subscriber_ppp_login ON subscribers(username COLLATE NOCASE)');
  if (path !== ':memory:') { try { chmodSync(path, 0o600); } catch {} }
  return db;
}

const transactions=new WeakMap();
export function transaction(db, work) {
  const state=transactions.get(db)||{depth:0,sequence:0};transactions.set(db,state);
  const nested=state.depth>0||db.isTransaction===true,name=`nexus_${++state.sequence}`;
  db.exec(nested?`SAVEPOINT ${name}`:'BEGIN IMMEDIATE');state.depth++;
  try {
    const result=work();
    if(result&&typeof result.then==='function')throw new TypeError('Database transactions must be synchronous');
    db.exec(nested?`RELEASE SAVEPOINT ${name}`:'COMMIT');return result;
  } catch(error) {
    if(nested){db.exec(`ROLLBACK TO SAVEPOINT ${name}`);db.exec(`RELEASE SAVEPOINT ${name}`);}else db.exec('ROLLBACK');
    throw error;
  } finally{state.depth--;}
}
