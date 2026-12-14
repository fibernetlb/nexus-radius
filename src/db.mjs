import { DatabaseSync } from 'node:sqlite';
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
import { REFERENCE_REFUNDS_SCHEMA } from './reference-refunds.mjs';
import { REFERENCE_PUNISHMENT_SCHEMA } from './reference-punishment.mjs';
import { REFERENCE_TELEMETRY_SCHEMA } from './reference-telemetry.mjs';
import { REFERENCE_AUTH_LOG_SCHEMA } from './reference-auth-log.mjs';

export function openDatabase(path, { timezone = 'UTC' } = {}) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;');
  const version = db.prepare('PRAGMA user_version').get().user_version;
  if (version > 20) { db.close(); throw new Error('Database schema is newer than this application'); }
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
