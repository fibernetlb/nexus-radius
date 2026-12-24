import {DatabaseSync} from 'node:sqlite';
import { openDatabase, transaction } from './db.mjs';
import { addDirections, directionColumns } from './flow-directions.mjs';
import { createFlowIngest } from './flow-ingest.mjs';
import { resellerPassword, hashPassword, verifyPassword, secretBox, randomId, tokenHash, normalizeOperatorLogin } from './security.mjs';
import { normalizeIp, canonicalCidr, matchesCidr } from './ip.mjs';
import { expiredPoolCIDR } from './expired-pool.mjs';
import { abuseBatch, capAbusePolicy } from './abuse-policy.mjs';
import { validateRateProfile, buildRatePolicy, policyFields as basePolicyFields, rateAttributes } from './rate-profile.mjs';
import { normalizeCatalogue, editImportedService, selectImportedStage } from './imported-service.mjs';
import { snapshotBillingTerms, extendServiceTerm, serviceInvoiceAmount, staleServiceCycle } from './billing-term.mjs';
import { createServiceCommerce } from './service-commerce.mjs';
import { createServicePolicies, decodeServicePolicy as policyFields, networkServicePolicyChanged } from './service-policies.mjs';
import { createUiPreferences } from './ui-preferences.mjs';
import { createReferenceSubscribers } from './reference-subscribers.mjs';
import { createReferenceOperations } from './reference-operations.mjs';
import { createReferenceInsights } from './reference-insights.mjs';
import { createBillingHistory } from './billing-history.mjs';
import {createPresenceReader} from './verified-presence.mjs';
import { createAccountingRecovery, actionAllowed, guardJoin, managedSession, localAdmission } from './accounting-recovery.mjs';
import { createReferenceAuth } from './reference-auth.mjs';
import { createReferenceAccess, READONLY_SERVICE_READ_PERMISSIONS } from './reference-access.mjs';
import {createResellerViews} from './reseller-view.mjs';
import { createReferenceSystem } from './reference-system.mjs';
import { createReferenceUserControls } from './reference-user-controls.mjs';
import { createReferenceDocuments } from './reference-documents.mjs';
import { createReferencePolicyObserver } from './reference-policy-observer.mjs';
import { createReferenceDiagnostics } from './reference-diagnostics.mjs';
import { createReferenceRefillCancel } from './reference-refill-cancel.mjs';
import { createReferenceRefunds } from './reference-refunds.mjs';
import { createReferencePunishment } from './reference-punishment.mjs';
import { createReferenceReports, paymentSource } from './reference-reports.mjs';
import { createReferenceTelemetry,summarizeAccountingIntervals } from './reference-telemetry.mjs';
import { createReferenceAuthLog } from './reference-auth-log.mjs';
import { createReferencePurchases } from './reference-purchases.mjs';
import { createAutoRecharge } from './auto-recharge.mjs';
import { createPlanChanges } from './plan-change.mjs';
import { createCommissions } from './commissions.mjs';
import { createReferenceNases } from './reference-nases.mjs';
import { createRadiusEvents } from './radius-events.mjs';
import { createReferenceRadiusLogs } from './reference-radius-logs.mjs';
import { validRadiusUsername,decodeRadiusUsernameHex,normalizeRadiusMac } from './radius-identity.mjs';
import {dirname,resolve} from 'node:path';
import {createReferenceLiveTraffic} from './reference-live-traffic.mjs';
import {companyExpenses} from './company-expenses.mjs';
import {createLbAbuse} from './lb-abuse.mjs';

const iso = (value = Date.now()) => new Date(value).toISOString();
const fail = (status, message, radius_code) => { throw Object.assign(new Error(message), { status,...(radius_code?{radius_code}:{}) }); };
const billingCurrencies = new Set(Intl.supportedValuesOf('currency'));
function billingCurrencyCode(value) {
  if (typeof value !== 'string' || !/^[A-Za-z]{3}$/.test(value) || !billingCurrencies.has(value.toUpperCase()) || new Intl.NumberFormat('en', { style:'currency', currency:value.toUpperCase() }).resolvedOptions().maximumFractionDigits > 2) fail(400, 'Choose a supported billing currency with at most two decimal places');
  return value.toUpperCase();
}
function dailyResetZone(value) {
  if (typeof value !== 'string' || !value || value.length > 80 || !/^[A-Za-z][A-Za-z0-9_+\/-]*$/.test(value)) fail(400, 'Choose a valid IANA daily reset timezone');
  try { return new Intl.DateTimeFormat('en', { timeZone:value }).resolvedOptions().timeZone; }
  catch { fail(400, 'Choose a valid IANA daily reset timezone'); }
}
function text(value, label, min = 1, max = 160) {
  if (typeof value !== 'string' || value.trim().length < min || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) fail(400, `${label} must contain ${min}–${max} printable characters`);
  return value.trim();
}
function integer(value, label, min = 0, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < min || value > max) fail(400, `${label} must be an integer between ${min} and ${max}`);
  return value;
}
function email(value) {
  const result = text(value, 'Email', 3, 254).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(result)) fail(400, 'Enter a valid email address');
  return result;
}
function password(value, label = 'Password', min = 12) { text(value, label, min, 256); return value; }
function ip(value, label = 'IP address') { try { return normalizeIp(value); } catch { fail(400, `${label} must be a numeric IPv4 or IPv6 address`); } }
function radiusValue(attrs, key, fallback = undefined) {
  const val = attrs?.[key];
  if (val === undefined || val === null) return fallback;
  if (typeof val === 'object' && !Array.isArray(val) && 'value' in val) return Array.isArray(val.value) ? val.value[0] : val.value;
  return Array.isArray(val) ? val[0] : val;
}
function timestamp(value, fallback = Date.now()) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = typeof value === 'number' || /^\d+$/.test(String(value)) ? Number(value) * 1000 : Date.parse(value);
  if (!Number.isFinite(n)) fail(400, 'Accounting timestamp is invalid');
  return n;
}
function addressAssignment(data, before = {}) {
  const sourceIp = data.framed_ip === undefined ? before.static_ip : data.framed_ip;
  const sourcePool = data.framed_pool === undefined ? before.framed_pool : data.framed_pool;
  const staticIp = sourceIp ? ip(sourceIp, 'Static subscriber IP') : null;
  const pool = sourcePool ? text(sourcePool, 'Address pool', 1, 64) : null;
  if (staticIp?.includes(':')) fail(400, 'Static PPP address assignment currently requires IPv4');
  if (staticIp && pool) fail(400, 'Choose a static subscriber IP or an address pool, not both');
  return { staticIp, pool };
}
const plain = row => row ? { ...row } : row;
function planRow(row) {
  if(!row)return row;
  const result={...row,service_settings:row.service_settings_json?JSON.parse(row.service_settings_json):null,local_override:Boolean(row.local_override)};
  delete result.service_settings_json;return result;
}
function nasRevision(row) {
  // The encrypted value includes a random GCM nonce. This is a revision of the
  // stored record, never a reusable hash of a potentially weak shared secret.
  return tokenHash('nas-revision-v1\0' + JSON.stringify([row.id,row.name,row.ip,row.exporter_ip,row.coa_port,row.rate_profile,row.secret]));
}
function nasRow(row) {
  return { id:row.id,name:row.name,ip:row.ip,coa_port:row.coa_port,exporter_ip:row.exporter_ip,rate_profile:row.rate_profile,created_at:row.created_at,revision:nasRevision(row) };
}
const serviceNetworkSnapshot=settings=>[...new Set([settings.base,...settings.daily_fup].map(stage=>JSON.stringify({framed_pool:stage.framed_pool,dns_primary:stage.dns_primary,dns_secondary:stage.dns_secondary,address_list:stage.address_list})))].sort();
function serviceEditSummary(before,after) {
  const changed=[];
  for(const key of ['name','price_cents','currency'])if(before[key]!==after[key])changed.push(key);
  const a=before.service_settings,b=after.service_settings;
  for(const key of ['billing','quota'])if(JSON.stringify(a[key])!==JSON.stringify(b[key]))changed.push(key);
  for(const key of ['upload_kbps','download_kbps','custom','framed_pool','dns_primary','dns_secondary','address_list','editor_profile_settings'])if(JSON.stringify(a.base[key])!==JSON.stringify(b.base[key]))changed.push('base.'+key);
  if(JSON.stringify(a.daily_fup)!==JSON.stringify(b.daily_fup))changed.push('daily_fup');
  return changed.join(', ').slice(0,380)||'Service settings';
}

// Keep the service and worker on the same quota calendar, ownership and plan
// lookup code. Each connection owns its statements and transaction state.
function databaseAccess(db,timezone,writerSignal){
  const dayFormatter = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' });
  const dayOf = time => dayFormatter.format(new Date(time));
  const inCurrentMonth = (value, now) => {
    const time = Date.parse(value);
    return Number.isFinite(time) && time <= now && dayOf(time).slice(0, 7) === dayOf(now).slice(0, 7);
  };
  const policyDayFormats=new Map();
  const planDay=(p,time,zone=dailyResetTimezone())=>{
    if(zone===timezone)return dayOf(time);
    if(!policyDayFormats.has(zone))policyDayFormats.set(zone,new Intl.DateTimeFormat('en-CA',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit'}));
    return policyDayFormats.get(zone).format(new Date(time));
  };
  // Only synchronous accounting, flow ingestion and reconciliation opt in. Keep
  // compiled statements per connection, never bound results or policy state.
  // The scope ends before every async yield, including failed transactions.
  const statements = new Map();
  let policyDepth = 0;
  function withPolicyQueries(work) {
    policyDepth++;
    try { return work(); } finally { policyDepth--; }
  }
  function statement(sql) {
    if (!policyDepth) return db.prepare(sql);
    let compiled = statements.get(sql);
    if (!compiled) {
      compiled = db.prepare(sql);
      if (statements.size >= 96) statements.delete(statements.keys().next().value);
      statements.set(sql, compiled);
    }
    return compiled;
  }
  const get = (sql, ...args) => plain(statement(sql).get(...args));
  const all = (sql, ...args) => statement(sql).all(...args).map(plain);
  const run = (sql, ...args) => statement(sql).run(...args);
  const activeNasSession=(alias='sessions')=>{
    if(!['sessions','s','online'].includes(alias))throw new TypeError('Invalid internal session alias');
    return `${alias}.nas_id IN (SELECT id FROM nas WHERE deleted_at IS NULL)`;
  };
  const billingSettings = () => { const { currency, quota_bytes_per_mb, daily_reset_timezone, revision, updated_at } = get('SELECT * FROM billing_settings WHERE id=1'); return { currency, quota_bytes_per_mb, daily_reset_timezone, revision, updated_at }; };
  const billingCurrency = () => billingSettings().currency;
  const quotaBytesPerMb = () => billingSettings().quota_bytes_per_mb;
  const dailyResetTimezone = () => billingSettings().daily_reset_timezone;
  const tx = fn => {
    // Signal before BEGIN, so a continuous series of flow transactions cannot
    // reacquire the SQLite writer during each busy-handler sleep.
    const announce=writerSignal&&!db.isTransaction;
    if(announce)Atomics.store(writerSignal,0,1);
    try { return transaction(db, fn); }
    catch (error) {
      if (/UNIQUE constraint/.test(error.message)) fail(409, 'A record with this username, address, email, reference or network already exists');
      throw error;
    } finally {
      if(announce){Atomics.store(writerSignal,0,0);Atomics.notify(writerSignal,0);}
    }
  };
  function plan(id) { const row = get('SELECT * FROM plans WHERE id=?', id); if (!row) fail(404, 'Plan not found'); return planRow(row); }
  // A large service catalogue entry has many repeated attributes. Reuse its
  // parsed value only within this synchronous, read-only policy evaluation.
  function batchPlanLookup() {
    const plans = new Map();
    return id => {
      if (plans.has(id)) return plans.get(id);
      const value = plan(id);
      if (plans.size < 64) plans.set(id, value);
      return value;
    };
  }
  function nasReuseCutoff(nas) {
    const previous=get('SELECT MAX(deleted_at) retired_at FROM nas WHERE deleted_at IS NOT NULL AND (ip=? OR exporter_ip=?)',nas.ip,nas.exporter_ip);
    // RADIUS event timestamps have second precision. Apply the boundary only
    // to reused addresses; initial onboarding retains its existing behavior.
    return previous?.retired_at?Math.floor(Math.max(Date.parse(nas.created_at),Date.parse(previous.retired_at))/1000)*1000:null;
  }
  const writeDailyUsage = db.prepare(`INSERT INTO daily_usage(subscriber_id,day,chargeable_bytes,bypass_bytes,${directionColumns}) VALUES(?,?,?,?,?,?,?,?)
    ON CONFLICT(subscriber_id,day) DO UPDATE SET chargeable_bytes=chargeable_bytes+excluded.chargeable_bytes,
      bypass_bytes=bypass_bytes+excluded.bypass_bytes,${addDirections}
    WHERE typeof(chargeable_bytes)='integer' AND chargeable_bytes BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER}-excluded.chargeable_bytes
      AND typeof(bypass_bytes)='integer' AND bypass_bytes BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER}-excluded.bypass_bytes`);
  const ingestWith=(policies,referenceNases,referenceTelemetry,service)=>{
    const writer=createFlowIngest({db,tx,run,fail,text,ip,integer,nasReuseCutoff,batchPlanLookup,
      planDay,dailyResetTimezone,writeDailyUsage,policies,referenceNases,referenceTelemetry,service});
    return {exporterId:writer.exporterId,ingest:batches=>withPolicyQueries(()=>writer.ingest(batches))};
  };
  return {db,timezone,dayOf,planDay,inCurrentMonth,get,all,run,activeNasSession,
    billingSettings,billingCurrency,quotaBytesPerMb,dailyResetTimezone,tx,plan,
    batchPlanLookup,nasReuseCutoff,ingestWith,withPolicyQueries};
}

// Collector-only construction. No operator bootstrap, credentials, maintenance
// jobs, delivery queue or NAS API clients are started in the worker.
export function createFlowWriter({db,timezone,reconcile}){
  const context=databaseAccess(db,timezone);
  return context.ingestWith(createServicePolicies(context),createReferenceNases(context),
    createReferenceTelemetry(context),{reconcile});
}

export function createService({ dbPath = ':memory:', encryptionKey, timezone = 'Asia/Beirut', adminEmail, adminPassword, demo = false, version='development', flowCollectorPort=2055, radiusLogging=false, radiusLogPath, logWorker=null, liveTrafficClient=null, presenceAddresses, dashboardReader=false, writerSignal, backgroundReplayCleanup=false } = {}) {
  const db = dashboardReader?new DatabaseSync(dbPath,{readOnly:true,allowExtension:false,enableDoubleQuotedStringLiterals:false}):openDatabase(dbPath, { timezone }), box = secretBox(encryptionKey);
  if(dashboardReader)db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA cache_size=-65536; PRAGMA busy_timeout=250');
  let resellerViews;
  const radiusEvents=logWorker??createRadiusEvents({enabled:radiusLogging,path:radiusLogPath??(dbPath===':memory:'?':memory:':resolve(dirname(dbPath),'radius-events.sqlite')),key:encryptionKey});
  const sentActions = new Map();
  let commerce, policies, referenceSubscribers, referenceAuth, referenceAccess, referenceUserControls,referencePolicyObserver,referencePunishment,referenceTelemetry,referenceNases;
  const {dayOf,planDay,inCurrentMonth,get,all,run,activeNasSession,billingSettings,
    billingCurrency,quotaBytesPerMb,dailyResetTimezone,tx,plan,batchPlanLookup,
    nasReuseCutoff,ingestWith,withPolicyQueries}=databaseAccess(db,timezone,writerSignal);
  // Validate tentative policy changes within their existing mutation commit.
  // Callers keep their own post-commit reconciliation and uncertainty handling.
  const profileTx=fn=>tx(()=>{const result=fn();referencePunishment?.validateActive();return result;});
  const actorFields = op => ({ id: op.id, role: op.role, reseller_id: op.reseller_id, email: op.email, name: op.name });
  function check(actor, admin = false) {
    if (!actor || !['admin', 'reseller'].includes(actor.role)) fail(401, 'Sign in to continue');
    if (admin && actor.role !== 'admin') fail(403, 'Administrator access is required');
    return actor;
  }
  const scoped = actor => actor.role === 'admin' ? ['', []] : [' AND s.reseller_id=?', [actor.reseller_id]];
  function audit(actor, action, detail, resellerId = null) {
    const view=resellerViews?.delegation();
    if(view&&actor?.id===view.operatorId){
      actor=view.admin;
      resellerId=view.resellerId;
      detail='Via reseller '+view.login+' · '+detail;
    }
    run('INSERT INTO audit VALUES(?,?,?,?,?,?)', randomId(), actor?.id ?? null, resellerId ?? actor?.reseller_id ?? null, action, detail, iso());
  }
  function subscriber(actor, id) {
    check(actor); const [where, args] = scoped(actor);
    const row = get(`SELECT s.* FROM subscribers s WHERE s.id=?${where}`, id, ...args);
    if (!row) fail(404, 'Subscriber not found'); return row;
  }
  function validateNasInput(data, { editing = false } = {}) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) fail(400, 'NAS settings must be an object');
    const allowed = new Set(['name','ip','exporter_ip','coa_port','rate_profile','secret',...(editing ? ['revision'] : [])]);
    for (const key of Object.keys(data)) if (!allowed.has(key)) fail(400, 'Unsupported NAS setting');
  }
  function validateNasProfile(profile) {
    for (const p of all('SELECT * FROM plans').map(planRow)) {
      try {
        for (const used of [0,1]) {
          const policy = buildRatePolicy({ ...p, daily_quota_bytes:1 }, used, profile);
          const decoded = basePolicyFields(policy);
          if (!decoded.radius_attributes) rateAttributes(decoded);
        }
        const saved = get('SELECT settings_json FROM plan_policies WHERE plan_id=?', p.id);
        const monthly = saved ? JSON.parse(saved.settings_json).monthly_fup : null;
        if (!p.service_settings && monthly?.enabled && monthly.profile) {
          const m = monthly.profile;
          const policy = buildRatePolicy({ ...p,daily_quota_bytes:0,down_kbps:m.download_kbps,up_kbps:m.upload_kbps,international_kbps:m.international_kbps }, 0, profile);
          rateAttributes(basePolicyFields(policy));
        }
      } catch (error) { fail(400, `The selected NAS shaper profile is incompatible with service "${p.name}": ${error.message}`); }
    }
  }
  function checkNasAddresses(nasIp, exporterIp, excludeId = '') {
    if (get('SELECT id FROM nas WHERE ip=? AND id<>? AND deleted_at IS NULL', nasIp, excludeId)) fail(409, 'This NAS IP address is already registered to another access server');
    if (get('SELECT id FROM nas WHERE exporter_ip=? AND id<>? AND deleted_at IS NULL', exporterIp, excludeId)) fail(409, 'This flow exporter IP is already assigned to another access server');
  }
  function usage(subscriberId, day = planDay(null, Date.now())) { return get('SELECT chargeable_bytes,bypass_bytes FROM daily_usage WHERE subscriber_id=? AND day=?', subscriberId, day) ?? { chargeable_bytes: 0, bypass_bytes: 0 }; }
  const expiredPoolName = 'expired';
  const expiredSessionSeconds = 3600;
  const addressGraceSeconds = 75; // one 60-second interim plus delivery time
  function policyFor(sub, rateProfile, now, lookup, allowExpired, batch, row) {
    const resellerActive = !sub.reseller_id || (row ? row.reseller_status :
      get('SELECT status FROM resellers WHERE id=?', sub.reseller_id)?.status) === 'active';
    const expiry = Date.parse(sub.valid_until);
    if (sub.status !== 'active' || !resellerActive || !Number.isFinite(expiry) ||
        (expiry <= now && !allowExpired) || (referenceSubscribers && !referenceSubscribers.referenceAccessAllowed(sub,row))) {
      return 'disconnect';
    }
    const p = lookup(sub.plan_id), u = usage(sub.id, batch ? batch.day(p) : planDay(p,now));
    const inputs = {sub,plan:p,used_bytes:u.chargeable_bytes,rate_profile:rateProfile,now};
    const effective = batch ? batch.effectivePolicy(inputs) :
      policies.effectivePolicy({...inputs,policy:buildRatePolicy(p,u.chargeable_bytes,rateProfile)});
    const restricted = referencePunishment ? referencePunishment.apply({sub,policy:effective,rate_profile:rateProfile}) : effective;
    if (restricted === 'disconnect' || expiry <= now) return restricted;
    if (batch) return batch.abuseCeiling?.(restricted, sub, p) ?? restricted;
    return capAbusePolicy(restricted, abuse.policyBatch(now)?.(sub,p));
  }
  const sessionPolicy = (sub, session, lookup, nas, now, batch) => {
    if (!nas || session.force_disconnect) return 'disconnect';
    // A successful Disconnect closes this session; wait for Stop instead of
    // pretending a subsequent rate CoA can reactivate it before accounting ends.
    if (session.applied_policy === 'disconnect') return 'disconnect';
    const inExpiredPool = Boolean(nas.expiredPool && session.framed_ip &&
      matchesCidr(session.framed_ip, nas.expiredPool));
    if (nas.expiredPool) {
      const started=Date.parse(session.started_at);
      const age=Math.max(session.session_time,(now-started)/1000);
      const expiry=Date.parse(sub.valid_until);
      if(inExpiredPool && expiry<=now && age>=expiredSessionSeconds)return 'disconnect';
      // Some NASes send Start before assigning the lease. Only wait for a
      // fresh Start linked to a real Access-Accept for this subscriber/NAS.
      // A missing address must never extend a previously paid session.
      if(!session.framed_ip && !session.applied_policy && expiry<=now && expiry<=started+1000 &&
          age<addressGraceSeconds && get('SELECT 1 FROM accounting_admissions WHERE session_id=?',session.id)){
        return policyFor(sub,nas.rate_profile,now,lookup,true,batch,session)==='disconnect'?'disconnect':null;
      }
    }
    // A session on the dedicated subnet is intentionally dynamic, even for
    // a subscriber who has a normal static address or a rental.
    const lease = session.lease_ip==null ? null : {ip:session.lease_ip,valid_until:session.lease_until};
    if (!inExpiredPool && (commerce.sessionMustReconnect(sub, session, lease) ||
        (sub.static_ip && session.framed_ip && sub.static_ip !== session.framed_ip))) {
      return 'disconnect';
    }
    const desired = policyFor(sub, nas.rate_profile, now, lookup, inExpiredPool, batch, session);
    if (session.applied_policy && desired !== session.applied_policy && desired !== 'disconnect' && networkServicePolicyChanged(session.applied_policy, desired, {overridePool:inExpiredPool})) {
      run('UPDATE sessions SET force_disconnect=1 WHERE id=?', session.id);
      return 'disconnect';
    }
    return desired;
  };
  function invoiceRow(row, now = Date.now()) {
    if(!row)return row;
    const result={...row,number:`INV-${String(row.seq).padStart(6,'0')}`,billing_terms:row.billing_terms_json?JSON.parse(row.billing_terms_json):null};
    result.resource_snapshot = row.resource_snapshot_json ? JSON.parse(row.resource_snapshot_json) : null;
    const payment = Object.prototype.hasOwnProperty.call(row, 'payment_recorded_at') ? null : row.status === 'paid' ? get('SELECT created_at,amount_cents FROM payments WHERE invoice_id=?', row.id) : null;
    result.payment_recorded_at = row.payment_recorded_at ?? payment?.created_at ?? null;
    result.payment_amount_cents = row.payment_amount_cents ?? payment?.amount_cents ?? null;
    result.paid_this_month = row.status === 'paid' && inCurrentMonth(result.payment_recorded_at, now);
    delete result.billing_terms_json;delete result.resource_snapshot_json;return result;
  }
  function servicePeriodBase(sub) {
    return Math.max(Date.now(), Date.parse(sub.valid_until) || 0);
  }
  function createInvoiceRaw(actor, sub) {
    const basePrice = commerce.assertSale(sub.reseller_id, sub.plan_id);
    const effective = referenceSubscribers?.referenceInvoicePrice(sub,basePrice)??basePrice;
    const existing = get('SELECT * FROM invoices WHERE subscriber_id=? AND status=\'pending\' AND kind=\'service\'', sub.id);
    const base = servicePeriodBase(sub);
    if (existing) {
      const invoice = invoiceRow(existing);
      if (!staleServiceCycle(invoice.billing_terms, base)) return invoice;
      // Keep an audit trail of missed cycle invoices. Requoting an expired
      // period occurs only when the operator requests a new service invoice.
      run("UPDATE invoices SET status='cancelled' WHERE id=? AND status='pending'", existing.id);
      audit(actor, 'Expired service invoice cancelled', invoice.number, sub.reseller_id);
    }
    const p = plan(sub.plan_id), id = randomId();
    const terms = referenceSubscribers.retailTerms(sub,p,snapshotBillingTerms(p, timezone, service.invoiceCycleSettings(), base));
    if(sub.reseller_id && terms.activation_mode==='monthly_cycle')terms.service_price_cents=effective.price_cents;
    run('INSERT INTO invoices(id,subscriber_id,plan_id,plan_name,amount_cents,currency,cycle_days,created_at,billing_terms_json) VALUES(?,?,?,?,?,?,?,?,?)', id, sub.id, p.id, p.name, serviceInvoiceAmount(effective.price_cents, terms), effective.currency, p.cycle_days, iso(), JSON.stringify(terms));
    audit(actor, 'Invoice created', `Renewal invoice for ${sub.username}`, sub.reseller_id);
    return invoiceRow(get('SELECT * FROM invoices WHERE id=?', id));
  }
  function invoiceFromQuote(actor, sub, quote) {
    if (!['static_ip','refill'].includes(quote.kind)) fail(400, 'Unsupported invoice kind');
    const pending = get('SELECT * FROM invoices WHERE subscriber_id=? AND kind=? AND resource_id=? AND status=\'pending\'', sub.id, quote.kind, quote.resource_id);
    if (pending) return invoiceRow(pending);
    const id = randomId();
    run('INSERT INTO invoices(id,subscriber_id,plan_id,plan_name,amount_cents,currency,cycle_days,created_at,billing_terms_json,kind,resource_id,resource_snapshot_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)', id, sub.id, quote.plan_id ?? sub.plan_id, quote.plan_name, integer(quote.amount_cents, 'Invoice amount in cents', 0, 1000000000), billingCurrency(), quote.cycle_days ?? 0, iso(), quote.billing_terms ? JSON.stringify(quote.billing_terms) : null, quote.kind, quote.resource_id, JSON.stringify(quote.resource_snapshot));
    audit(actor, 'Invoice created', `${quote.kind} invoice for ${sub.username}`, sub.reseller_id);
    return invoiceRow(get('SELECT * FROM invoices WHERE id=?', id));
  }
  // Preparation is read-only. Both one-service saves and bulk saves use these
  // exact validators and write instructions; the caller owns the transaction.
  function preparePlanUpdate(actor, id, data, requireRevision = false) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) fail(400, 'A service update must be an object');
    const before = plan(id), merged = { ...before, ...data, currency: billingCurrency() };
    if (data.edit_revision !== undefined && data.expected_revision !== undefined && data.edit_revision !== data.expected_revision) fail(400, 'The service edit revision values disagree.');
    const expected = data.edit_revision ?? data.expected_revision;
    if (expected !== undefined) integer(expected, 'Service edit revision', 0);
    if (expected === undefined && (requireRevision || before.service_settings && data.service_settings !== undefined)) fail(428, 'Reload the service before saving; an edit revision is required.');
    const verifyRevision = () => {
      const current = get('SELECT edit_revision FROM plans WHERE id=?', id);
      if (!current || current.edit_revision !== before.edit_revision || expected !== undefined && current.edit_revision !== expected) throw Object.assign(new Error('Reload the service before saving; another edit changed it.'), { status: 409, field: 'edit_revision' });
    };
    verifyRevision();
    if (before.service_settings) {
      const allowed = new Set(['name','price_cents','currency','service_settings','edit_revision','expected_revision']);
      for (const [key, value] of Object.entries(data)) if (!allowed.has(key) && JSON.stringify(value) !== JSON.stringify(before[key])) fail(400, 'Use service_settings to edit service rates, quotas and billing periods.');
      const input = { ...data, currency: billingCurrency() }; delete input.edit_revision; delete input.expected_revision;
      if (input.service_settings === undefined || input.service_settings && typeof input.service_settings === 'object' && !Array.isArray(input.service_settings)) {
        const patch = input.service_settings ?? {};
        if (patch.quota === undefined || patch.quota && typeof patch.quota === 'object' && !Array.isArray(patch.quota)) input.service_settings = { ...patch, quota: { ...(patch.quota ?? {}), bytes_per_mb: quotaBytesPerMb(), timezone:dailyResetTimezone() } };
      }
      const edited = editImportedService(before, input), settings = edited.service_settings;
      if (settings.quota.timezone !== before.service_settings.quota.timezone && !settings.billing.timezone) settings.billing.timezone = before.service_settings.billing.timezone || before.service_settings.quota.timezone || timezone;
      snapshotBillingTerms(edited, timezone);
      policies.validatePlanPolicies({ ...before, ...edited, id });
      settings.local_edits = { edited_at: iso(), revision: before.edit_revision + 1 };
      const fields = ['name','price_cents','currency','cycle_days','daily_quota_bytes','down_kbps','up_kbps','fup_down_kbps','fup_up_kbps','international_kbps','fup_international_kbps'];
      const networkChanged = JSON.stringify(serviceNetworkSnapshot(before.service_settings)) !== JSON.stringify(serviceNetworkSnapshot(settings));
      return { id, apply() {
        verifyRevision();
        run(`UPDATE plans SET ${fields.map(key => key + '=?').join(',')},service_settings_json=?,edit_revision=edit_revision+1,local_override=1 WHERE id=?`, ...fields.map(key => edited[key]), JSON.stringify(settings), id);
        if (networkChanged) run(`UPDATE sessions SET force_disconnect=1 WHERE ended_at IS NULL AND ${activeNasSession()} AND subscriber_id IN (SELECT id FROM subscribers WHERE plan_id=?)`, id);
        commerce.refreshMarkups(id); audit(actor, 'Service settings updated', `${edited.name}: ${serviceEditSummary(before, edited)}`.slice(0, 550));
      } };
    }
    const values = validatePlan(merged);
    policies.validatePlanPolicies({ ...merged, service_settings: null });
    return { id, apply() {
      verifyRevision();
      run('UPDATE plans SET name=?,price_cents=?,currency=?,cycle_days=?,daily_quota_bytes=?,down_kbps=?,up_kbps=?,fup_down_kbps=?,fup_up_kbps=?,international_kbps=?,fup_international_kbps=?,edit_revision=edit_revision+1 WHERE id=?', ...values, id);
      commerce.refreshMarkups(id); audit(actor, 'Plan updated', merged.name);
    } };
  }
  function bulkPlanError(error, id, data) {
    if (!error || typeof error !== 'object') return error;
    error.plan_id = id;
    if (!error.field) error.field = /revision/i.test(error.message) ? 'edit_revision' : error.status === 404 ? 'id' : data?.service_settings !== undefined ? 'service_settings' : undefined;
    return error;
  }
  const abuse=createLbAbuse({hasGrant,db,tx,fail,audit,dailyResetTimezone,planDay,reconcile:ids=>service.reconcile(ids)});
  const recovery=createAccountingRecovery({db,get,all,run,iso,randomId,activeNasSession});
  // Only admissions managed by this RADIUS instance are eligible. Observed
  // accounting sessions still require a separate explicit disconnect action.
  function disconnectForPlanChange(id) {
    // A fallback NAS can send accounting for another server's login.
    // Keep unverified sessions observation-only through subsequent sweeps,
    // including after a plan change that also changes the rate or pool.
    run(`INSERT OR IGNORE INTO accounting_recovery(session_id)
      SELECT id FROM sessions WHERE subscriber_id=? AND ended_at IS NULL
      AND ${activeNasSession()} AND NOT ${localAdmission('sessions')}`,id);
    run(`DELETE FROM coa_actions WHERE session_id IN (
      SELECT s.id FROM sessions s JOIN accounting_recovery r ON r.session_id=s.id
      WHERE s.subscriber_id=? AND r.manual_action_id IS NULL)`,id);
    run(`UPDATE sessions SET force_disconnect=1 WHERE subscriber_id=? AND ended_at IS NULL
      AND ${activeNasSession()} AND ${managedSession} AND ${localAdmission('sessions')}
      AND last_seen>? AND last_seen<=?`,id,iso(Date.now()-180000),iso(Date.now()));
  }
  function reconcileSessions(targets) {
    const lookup = batchPlanLookup();
    const nasByID = new Map();
    const now = Date.now();
    // A targeted pass must look up just the affected subscribers, even on
    // databases where almost all sessions share one NAS. Every outer join is
    // unique, including the partial unique index on unreleased leases.
    const index = targets ? ' INDEXED BY sessions_subscriber' : '';
    const scope = targets ? ' AND sessions.subscriber_id IN (SELECT value FROM json_each(?))' : '';
    const active = all(`SELECT sessions.id,sessions.nas_id,sessions.subscriber_id,sessions.force_disconnect,
        sessions.applied_policy,sessions.framed_ip,sessions.started_at,sessions.session_time,
        n.rate_profile,u.plan_id,u.reseller_id,u.status,u.valid_until,u.static_ip,
        r.status AS reseller_status,p.archived_at,p.settings_json,
        i.ip AS lease_ip,l.valid_until AS lease_until,a.id AS action_id,a.policy AS action_policy
      FROM sessions${index}
      JOIN subscribers u ON u.id=sessions.subscriber_id
      JOIN nas n ON n.id=sessions.nas_id AND n.deleted_at IS NULL
      LEFT JOIN resellers r ON r.id=u.reseller_id
      LEFT JOIN reference_subscriber_profiles p ON p.subscriber_id=u.id
      LEFT JOIN static_ip_leases l ON l.subscriber_id=u.id AND l.released_at IS NULL
      LEFT JOIN static_ips i ON i.id=l.static_ip_id
      LEFT JOIN coa_actions a ON a.session_id=sessions.id
      WHERE sessions.ended_at IS NULL AND ${managedSession} AND sessions.last_seen>?${scope}`,
      iso(now - 180000), ...(targets ? [JSON.stringify(targets)] : []));
    if (!active.length) return;
    const batch = policies.reconciliationBatch(now);
    batch.abuseCeiling = abuseBatch(abuse.policyBatch(now));
    for (const session of active) {
      if (!nasByID.has(session.nas_id)) {
        nasByID.set(session.nas_id, {rate_profile:session.rate_profile,expiredPool:expiredPoolCIDR(get,session.nas_id)});
      }
      const {plan_id,reseller_id,status,valid_until,static_ip,action_id,action_policy}=session;
      const sub={id:session.subscriber_id,plan_id,reseller_id,status,valid_until,static_ip};
      const desired = sessionPolicy(sub, session, lookup, nasByID.get(session.nas_id), now, batch);
      if (desired === session.applied_policy) { if (action_id) run('DELETE FROM coa_actions WHERE id=?', action_id); continue; }
      if (action_policy === desired) continue;
      if (action_id) run('DELETE FROM coa_actions WHERE id=?', action_id);
      run('INSERT INTO coa_actions VALUES(?,?,?,?,?,?,?)', randomId(), session.id, desired, 0, iso(), null, iso());
    }
  }
  let lastRetention = null;
  function sweepQueue(periodic) {
    recovery.clean();
    run('DELETE FROM coa_actions WHERE EXISTS (SELECT 1 FROM sessions WHERE id=coa_actions.session_id AND ended_at IS NOT NULL)');
    const now = Date.now();
    if (periodic && lastRetention !== null && now >= lastRetention && now - lastRetention < 60000) return;
    if(!backgroundReplayCleanup)run('DELETE FROM flow_batches WHERE rowid IN (SELECT rowid FROM flow_batches WHERE received_at<? ORDER BY received_at LIMIT 128)',iso(now-72*3600000));
    run('DELETE FROM login_sessions WHERE expires_at<=?', iso(now));
    lastRetention = now;
  }
  const service = {
    db, close() { db.close(); },
    getBillingSettings(actor) { check(actor); return billingSettings(); },
    updateBillingSettings(actor, data) {
      check(actor, !hasGrant(actor,'manage_preferences'));
      if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).some(key => !['currency','quota_bytes_per_mb','daily_reset_timezone','revision'].includes(key))) fail(400, 'Supply billing currency, quota unit, daily reset timezone and revision only');
      if (data.revision === undefined) fail(428, 'Load billing settings before saving; a revision is required');
      integer(data.revision, 'Billing settings revision', 0);
      const currency = billingCurrencyCode(data.currency);
      if (![1000000,1048576].includes(data.quota_bytes_per_mb)) fail(400, 'Choose decimal MB or binary MiB for the quota unit');
      const quota = data.quota_bytes_per_mb, selectedZone = data.daily_reset_timezone === undefined ? undefined : dailyResetZone(data.daily_reset_timezone); let quotaChanged = false, timezoneChanged = false;
      const result = tx(() => {
        const before = billingSettings();
        if (before.revision !== data.revision) fail(409, 'Reload billing settings before saving; another edit changed them');
        const changed = before.currency !== currency, now = iso(), resetZone = selectedZone ?? before.daily_reset_timezone; quotaChanged = before.quota_bytes_per_mb !== quota; timezoneChanged = before.daily_reset_timezone !== resetZone; let normalized = 0;
        if(changed&&get(`SELECT a.id FROM reference_wallet_accounts a JOIN reference_wallet_entries e ON e.account_id=a.id
          WHERE a.owner_kind='reseller' GROUP BY a.id HAVING SUM(e.amount_cents)<0 LIMIT 1`))
          fail(409,'Settle reseller debt before changing the billing currency');
        for (const row of all('SELECT * FROM plans')) {
          let settings = row.service_settings_json ? JSON.parse(row.service_settings_json) : null, dailyQuota = row.daily_quota_bytes;
          if (!changed && !timezoneChanged && row.currency === currency && (!settings || (settings.billing.invoice_currency ?? settings.billing.currency ?? row.currency) === currency && settings.quota.bytes_per_mb === quota && settings.quota.timezone === resetZone)) continue;
          if (settings) {
            const calendarZone = settings.billing.timezone || settings.quota.timezone || timezone;
            const edited = editImportedService(planRow(row), { currency, service_settings: { quota: { bytes_per_mb: quota, timezone:resetZone } } });
            settings = edited.service_settings; dailyQuota = edited.daily_quota_bytes;
            if (settings.quota.timezone !== JSON.parse(row.service_settings_json).quota.timezone && !settings.billing.timezone) settings.billing.timezone = calendarZone;
            policies.validatePlanPolicies({ ...planRow(row), ...edited });
            settings.local_edits = { edited_at: now, revision: row.edit_revision + 1 };
          }
          run('UPDATE plans SET currency=?,daily_quota_bytes=?,service_settings_json=?,edit_revision=edit_revision+1,local_override=CASE WHEN service_settings_json IS NULL THEN local_override ELSE 1 END WHERE id=?', currency, dailyQuota, settings ? JSON.stringify(settings) : null, row.id); normalized++;
        }
        normalized += run('UPDATE reseller_services SET currency=CASE WHEN price_cents IS NULL THEN NULL ELSE ? END,updated_at=? WHERE (price_cents IS NOT NULL AND (currency IS NULL OR currency<>?)) OR (price_cents IS NULL AND currency IS NOT NULL)', currency, now, currency).changes;
        normalized += run('UPDATE static_prices SET currency=?,updated_at=? WHERE currency<>?', currency, now, currency).changes;
        for (const row of all('SELECT * FROM plan_policies')) {
          const settings = JSON.parse(row.settings_json);
          for (const refill of settings.refills || []) if (!Number.isSafeInteger(refill.quota_mb * quota)) fail(400, 'A refill quota cannot be represented exactly with this quota unit');
          const p = plan(row.plan_id), counterFactor = p.service_settings ? quota : 1000000;
          for (const counter of settings.daily_counters || []) if (!Number.isSafeInteger(counter.threshold_mb * counterFactor)) fail(400, 'A counter threshold cannot be represented exactly with this quota unit');
          if (!quotaChanged && !(settings.refills || []).some(refill => refill.currency !== currency)) continue;
          for (const refill of settings.refills) refill.currency = currency;
          run('UPDATE plan_policies SET settings_json=?,revision=revision+1,updated_at=? WHERE plan_id=?', JSON.stringify(settings), now, row.plan_id); normalized++;
        }
        if (!changed && !quotaChanged && !timezoneChanged && !normalized) return before;
        run('UPDATE billing_settings SET currency=?,quota_bytes_per_mb=?,daily_reset_timezone=?,revision=revision+1,updated_at=? WHERE id=1', currency, quota, resetZone, now);
        audit(actor, 'Billing settings updated', `${before.currency} to ${currency}; quota MB ${before.quota_bytes_per_mb} to ${quota}; daily reset ${before.daily_reset_timezone} to ${resetZone}; numeric prices retained; issued invoices, payments and usage unchanged`);
        return billingSettings();
      });
      if (quotaChanged || timezoneChanged) {
        try { service.reconcile(); }
        catch { throw Object.assign(new Error('Settings were saved, but quota policy delivery could not be confirmed. Reload settings before retrying.'), { status:500, committed:true }); }
      }
      return result;
    },
    login(mail, pass, factor={}) {
      const op = get('SELECT * FROM operators WHERE email=? COLLATE NOCASE', typeof mail === 'string' ? mail.trim().toLowerCase() : '');
      const digest = op?.password_hash ?? hashPassword('unusable-fixed-password');
      const matches = verifyPassword(pass, digest);
      if (!op || !matches || op.status !== 'active' || (op.reseller_id && get('SELECT status FROM resellers WHERE id=?', op.reseller_id)?.status !== 'active')) fail(401, 'Email or password is incorrect');
      referenceAuth?.verifyLogin({operator:op,code:factor.code,recovery_code:factor.recovery_code});
      const projected=referenceAccess?referenceAccess.projectActor(op,true):actorFields(op);
      if(!projected)fail(401,'This account is disabled or its access profile has changed');
      const token = randomId() + randomId();
      run('DELETE FROM login_sessions WHERE expires_at<=?', iso());
      run('INSERT INTO login_sessions VALUES(?,?,?)', tokenHash(token), op.id, iso(Date.now() + 12 * 3600000));
      return { token, actor: projected };
    },
    authenticate(token) {
      if (typeof token !== 'string' || token.length !== 64) return null;
      const op = get('SELECT o.* FROM operators o JOIN login_sessions l ON l.operator_id=o.id WHERE l.token_hash=? AND l.expires_at>? AND o.status=\'active\'', tokenHash(token), iso());
      if (!op || (op.reseller_id && get('SELECT status FROM resellers WHERE id=?', op.reseller_id)?.status !== 'active')) return null;
      return referenceAccess?referenceAccess.projectActor(op,true):actorFields(op);
    },
    logout(token) { if (typeof token === 'string') run('DELETE FROM login_sessions WHERE token_hash=?', tokenHash(token)); },
    listPlans(actor) { check(actor); return all('SELECT * FROM plans ORDER BY price_cents,name').map(planRow).map(p => commerce.decoratePlan(actor, p)); },
    getImportedSettings(actor) {
      check(actor,!hasGrant(actor,'manage_catalogue_import'));
      return all('SELECT * FROM catalogue_imports ORDER BY source_host').map(row=>({source_host:row.source_host,source_hash:row.source_hash,revision:row.revision,imported_at:row.imported_at,excluded_pending_drafts:row.excluded_pending_drafts,settings:JSON.parse(row.settings_json)}));
    },
    importCatalogue(actor,bundle) {
      check(actor,!hasGrant(actor,'manage_catalogue_import'));
      // Normalization validates the entire bundle before any database mutation.
      const normalized=normalizeCatalogue(bundle), source=normalized.source;
      for (const imported of normalized.plans) {
        if (imported.currency !== billingCurrency() || imported.service_settings.quota.bytes_per_mb !== quotaBytesPerMb() || imported.service_settings.quota.timezone !== dailyResetTimezone()) Object.assign(imported, editImportedService(imported, { currency: billingCurrency(), service_settings: { quota: { bytes_per_mb: quotaBytesPerMb(), timezone:dailyResetTimezone() } } }));
        imported.service_settings.billing.timezone = timezone;
      }
      for(const imported of normalized.plans){snapshotBillingTerms(imported,timezone);const existing=get('SELECT id FROM plans WHERE source_host=? AND source_id=?',imported.source_host,imported.source_id);policies.validatePlanPolicies({...imported,id:existing?.id});}
      const checkLocalConflict=()=>{
        for(const imported of normalized.plans){
          const existing=get('SELECT name,source_hash,local_override FROM plans WHERE source_host=? AND source_id=?',imported.source_host,imported.source_id);
          if(existing?.local_override&&existing.source_hash!==imported.source_hash)fail(409,`Source service ${imported.source_id} conflicts with local edits to ${existing.name}. Review and merge those changes before reimporting.`);
        }
      };
      checkLocalConflict();
      const result={created:0,updated:0,unchanged:0,source_host:source.host,source_hash:source.hash};
      const fields=['name','price_cents','currency','cycle_days','daily_quota_bytes','down_kbps','up_kbps','fup_down_kbps','fup_up_kbps','international_kbps','fup_international_kbps'];
      profileTx(()=>{
        checkLocalConflict();
        for(const imported of normalized.plans){
          const existing=get('SELECT id,source_hash,service_settings_json FROM plans WHERE source_host=? AND source_id=?',imported.source_host,imported.source_id);
          if(existing?.source_hash===imported.source_hash){result.unchanged++;continue;}
          const values=fields.map(key=>imported[key]);
          if(existing){
            const oldSettings=JSON.parse(existing.service_settings_json);
            const networkChanged=JSON.stringify(serviceNetworkSnapshot(oldSettings))!==JSON.stringify(serviceNetworkSnapshot(imported.service_settings));
            run(`UPDATE plans SET ${fields.map(key=>key+'=?').join(',')},service_settings_json=?,source_hash=?,edit_revision=edit_revision+1 WHERE id=?`,...values,JSON.stringify(imported.service_settings),imported.source_hash,existing.id);
            if(networkChanged)run(`UPDATE sessions SET force_disconnect=1 WHERE ended_at IS NULL AND ${activeNasSession()} AND subscriber_id IN (SELECT id FROM subscribers WHERE plan_id=?)`,existing.id);
            result.updated++;
          }else{
            run(`INSERT INTO plans(id,${fields.join(',')},created_at,service_settings_json,source_host,source_id,source_hash) VALUES(${Array(fields.length+6).fill('?').join(',')})`,randomId(),...values,iso(),JSON.stringify(imported.service_settings),imported.source_host,imported.source_id,imported.source_hash);result.created++;
          }
        }
        run('INSERT INTO catalogue_imports VALUES(?,?,?,?,?,?) ON CONFLICT(source_host) DO UPDATE SET source_hash=excluded.source_hash,revision=excluded.revision,settings_json=excluded.settings_json,imported_at=excluded.imported_at,excluded_pending_drafts=excluded.excluded_pending_drafts',source.host,source.hash,source.revision==null?null:String(source.revision),JSON.stringify(normalized.settings),iso(),source.excluded_pending_drafts??0);
        commerce.refreshMarkups(); audit(actor,'Service catalogue imported',`${source.host}: ${result.created} created, ${result.updated} updated, ${result.unchanged} unchanged`);
      });
      service.reconcile();
      return {...result,plans:all('SELECT * FROM plans WHERE source_host=? ORDER BY source_id',source.host).map(planRow)};
    },
    createPlan(actor, data) {
      check(actor, !hasGrant(actor,'manage_services')); const values = validatePlan({ ...data, currency: billingCurrency() }), id = randomId();
      policies.validatePlanPolicies({ ...data, id, service_settings: null });
      profileTx(() => { run('INSERT INTO plans(id,name,price_cents,currency,cycle_days,daily_quota_bytes,down_kbps,up_kbps,fup_down_kbps,fup_up_kbps,international_kbps,fup_international_kbps,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)', id, ...values, iso()); commerce.refreshMarkups(id); audit(actor, 'Plan created', values[0]); });
      return plan(id);
    },
    updatePlan(actor, id, data) {
      check(actor, !hasGrant(actor,'manage_services')); const prepared = preparePlanUpdate(actor, id, data);
      profileTx(() => prepared.apply());
      service.reconcile(); return plan(id);
    },
    bulkUpdatePlans(actor, data) {
      check(actor, !hasGrant(actor,'manage_services'));
      if (!data || typeof data !== 'object' || Array.isArray(data) || !Array.isArray(data.updates) || data.updates.length < 1 || data.updates.length > 100) throw Object.assign(new Error('Supply 1 to 100 service updates'), { status: 400, field: 'updates' });
      const seen = new Set(), updates = data.updates.map(entry => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw Object.assign(new Error('Every service update must be an object'), { status: 400, field: 'updates' });
        const id = text(entry.id, 'Service ID', 1, 128);
        if (seen.has(id)) throw Object.assign(new Error('A service may appear only once in a bulk save'), { status: 400, plan_id: id, field: 'id' });
        seen.add(id); const payload = { ...entry }; delete payload.id;
        return { id, payload };
      });
      const saved = profileTx(() => {
        const prepared = updates.map(({ id, payload }) => {
          try { return preparePlanUpdate(actor, id, payload, true); }
          catch (error) { throw bulkPlanError(error, id, payload); }
        });
        for (let index = 0; index < prepared.length; index++) {
          try { prepared[index].apply(); }
          catch (error) { throw bulkPlanError(error, prepared[index].id, updates[index].payload); }
        }
        return prepared.map(update => plan(update.id));
      });
      try { service.reconcile(); }
      catch {
        // The SQLite transaction has already committed. Never report a 4xx
        // validation failure that could make the client claim nothing saved.
        throw Object.assign(new Error('The services were saved, but policy reconciliation could not be confirmed. Check saved revisions before retrying.'), { status: 500, committed: true });
      }
      return saved;
    },
    resellerCountsInput(actor,now=Date.now()){
      check(actor);
      const [where,args]=scoped(actor);
      const online=referenceTelemetry.currentTraffic(actor,now,null,{membershipOnly:true}).bySubscriber;
      return all(`SELECT s.id,s.reseller_id,s.valid_until,s.status,r.status reseller_status
        FROM subscribers s LEFT JOIN resellers r ON r.id=s.reseller_id WHERE 1=1${where}`,...args)
        .map(s=>({reseller_id:s.reseller_id,online:online.has(s.id),
          active:s.status==='active'&&Date.parse(s.valid_until)>now&&(!s.reseller_id||s.reseller_status==='active')}));
    },
    listSubscribers(actor, now = Date.now(), subscriberId = null, directory = false, summary=false) {
      check(actor); const [where, args] = directory&&allUsersDirectory(actor)?['',[]]:scoped(actor), today = planDay(null,now), target=subscriberId===null?null:text(subscriberId,'Subscriber ID',1,128);
      const trafficSnapshot=referenceTelemetry.currentTraffic(actor,now,target,{directory,membershipOnly:summary});
      const lookup=batchPlanLookup(), extras=new Map();
      const credits=db.prepare(`SELECT
        (SELECT COALESCE(SUM(quota_bytes),0) FROM policy_refill_credits WHERE subscriber_id=? AND day=? AND plan_id=?) paid,
        (SELECT COALESCE(SUM(credit_bytes),0) FROM reference_manual_daily_credits WHERE subscriber_id=? AND day=? AND plan_id=?) manual`);
      const lease=db.prepare('SELECT i.ip FROM static_ip_leases l JOIN static_ips i ON i.id=l.static_ip_id WHERE l.subscriber_id=? AND l.released_at IS NULL AND l.valid_until>? AND i.deleted_at IS NULL');
      return all(`SELECT (s.secret LIKE 'unprovisioned:%') needs_setup,s.id,s.name,s.username,s.email,s.plan_id,s.reseller_id,s.status,s.valid_until,s.created_at,s.static_ip configured_framed_ip,s.framed_pool,p.name plan_name,p.daily_quota_bytes quota_bytes,p.down_kbps,p.up_kbps,p.fup_down_kbps,p.fup_up_kbps,p.international_kbps,p.fup_international_kbps,p.currency,r.name reseller_name,r.status reseller_status,COALESCE(u.chargeable_bytes,0) used_bytes,COALESCE(u.bypass_bytes,0) bypass_bytes FROM subscribers s JOIN plans p ON p.id=s.plan_id LEFT JOIN resellers r ON r.id=s.reseller_id LEFT JOIN daily_usage u ON u.subscriber_id=s.id AND u.day=? WHERE 1=1${where}${target===null?'':' AND s.id=?'} ORDER BY s.created_at DESC,s.name`, today, ...args, ...(target===null?[]:[target])).map(s => {
        if(s.needs_setup)s.provisioning_required=true;
        delete s.needs_setup;
        const onlineSession=trafficSnapshot.bySubscriber.get(s.id);
        const p=lookup(s.plan_id);
        if(!extras.has(p.id))extras.set(p.id,policies.getPlanExtras(actor,p.id).settings);
        const settings=extras.get(p.id);
        const {paid,manual:manualCredit}=credits.get(s.id,today,p.id,s.id,today,p.id);
        const credit=integer(paid+manualCredit,'Quota credits',0,Number.MAX_SAFE_INTEGER),effectiveUsed=Math.max(0,s.used_bytes-credit);
        const monthlyFup=policies.monthlyFupActive({sub:s,plan:p,now},settings);
        // Bandwidth rules change rates, not the FUP level. Resolve just the
        // display level here and leave full RADIUS policy generation to AAA.
        const stage=!monthlyFup&&p.service_settings&&policies.authorizeLimits({sub:s,plan:p,now},settings).allowed
          ? {stage_level:selectImportedStage(p.service_settings,effectiveUsed).level} : null;
        const expiry = Date.parse(s.valid_until);
        const active = s.status === 'active' && expiry > now && (!s.reseller_id || s.reseller_status === 'active');
        if(summary)return {id:s.id,plan_id:s.plan_id,plan_name:s.plan_name,created_at:s.created_at,valid_until:s.valid_until,
          online:!!onlineSession,presence_source:onlineSession?.presence_source,active,inactive:!active,stopped:s.status==='suspended',
          expiring_soon:active&&expiry<=now+7*86400000,new_this_month:inCurrentMonth(s.created_at,now),
          fup:monthlyFup||(stage?stage.stage_level>0:s.quota_bytes>0&&effectiveUsed>=s.quota_bytes),
          used_bytes:s.used_bytes,bypass_bytes:s.bypass_bytes};
        const measurement=onlineSession??summarizeAccountingIntervals([],now,{allowed:trafficSnapshot.allowed});
        const leasedIp = lease.get(s.id,iso(now))?.ip??null;
        return { ...s, active, inactive: !active, expired: !s.valid_until || expiry <= now, stopped: s.status === 'suspended', expiring_soon: active && expiry <= now + 7 * 86400000, new_this_month: inCurrentMonth(s.created_at, now), refill_credit_bytes: credit-manualCredit, manual_credit_bytes:manualCredit, total_quota_credit_bytes:credit, effective_used_bytes: effectiveUsed, leased_framed_ip: leasedIp, monthly_fup: monthlyFup, fup: monthlyFup || (stage?stage.stage_level>0:s.quota_bytes > 0 && effectiveUsed >= s.quota_bytes), fup_level: monthlyFup ? 0 : stage?.stage_level??(s.quota_bytes > 0 && effectiveUsed >= s.quota_bytes?1:0), online: !!onlineSession, ...(onlineSession?.presence_source?{presence_source:onlineSession.presence_source,presence_observed_at:onlineSession.presence_observed_at,accounting_fresh:false,last_accounting_at:onlineSession.last_accounting_at}:{}), framed_ip: leasedIp ?? s.configured_framed_ip ?? onlineSession?.framed_ip ?? null,download_bps:measurement.download_bps,upload_bps:measurement.upload_bps,traffic:measurement.traffic };
      });
    },
    createSubscriber(actor, data, migration=null) {
      if(migration&&(actor?.role!=='admin'||actor.read_only||actor.admin_view||!migration.valid_until))fail(403,'Administrator migration required');
      check(actor); const name = text(data.name, 'Name'), username = text(data.username, 'PPP username', 1, 64);
      if (!/^[A-Za-z0-9._@!:-]+$/.test(username)) fail(400, 'PPP username may contain letters, numbers, dot, underscore, @, !, colon and dash');
      // Omitted PPP credentials are an account setup state, never an empty shared secret.
      const secret = data.password === undefined || data.password === ''
        ? 'unprovisioned:' + randomId()
        : box.encrypt(password(data.password, 'PPP password', 1));
      plan(data.plan_id);
      const resellerId = actor.role === 'reseller' ? actor.reseller_id : data.reseller_id || null;
      if (resellerId && get('SELECT status FROM resellers WHERE id=?', resellerId)?.status !== 'active') fail(400, 'Choose an active reseller');
      const mail = data.email ? email(data.email) : null, id = randomId(), address = addressAssignment(data);
      tx(() => {
        if(get('SELECT id FROM subscribers WHERE username=? COLLATE NOCASE AND username<>?',username,username))fail(409,'This PPP username is already in use');
        commerce.assertSale(resellerId, data.plan_id, { creating: true });
        commerce.assertStaticAddressAvailable(address.staticIp);
        run('INSERT INTO subscribers(id,name,username,secret,plan_id,reseller_id,email,status,valid_until,created_at,static_ip,framed_pool) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)', id, name, username, secret, data.plan_id, resellerId, mail, migration?.status??'active', migration?.valid_until??null, iso(), address.staticIp, address.pool);
        const sub = get('SELECT * FROM subscribers WHERE id=?', id);
        if(migration)audit(actor,'Subscriber migrated without billing',username+' · '+migration.valid_until,resellerId);
        else {createInvoiceRaw(actor, sub); audit(actor, 'Subscriber created', username, resellerId);}
      });
      return service.listSubscribers(actor,Date.now(),id)[0];
    },
    updateSubscriber(actor, id, data, {returnDetails = true, adminPlanAssignment = false} = {}) {
      const before = subscriber(actor, id);
      const replacing = data.password !== undefined && data.password !== '';
      const secret = replacing ? box.encrypt(password(data.password, 'PPP password', 1)) : before.secret;
      // A password replacement takes effect at the next authentication only.
      if (Object.hasOwn(data, 'password') && Object.keys(data).length === 1) {
        if (replacing) tx(() => {
          run('UPDATE subscribers SET secret=? WHERE id=?', secret, id);
          audit(actor, 'PPP password changed', before.username, before.reseller_id);
        });
        return returnDetails ? service.listSubscribers(actor,Date.now(),id)[0] : undefined;
      }
      const name = data.name === undefined ? before.name : text(data.name, 'Name');
      const planId = data.plan_id ?? before.plan_id, selectedPlan = plan(planId);
      if (planId !== before.plan_id && before.valid_until && Date.parse(before.valid_until) > Date.now() &&
          !(adminPlanAssignment && (actor.role==='admin'||hasGrant(actor,'manage_subscriber_plans')) && !actor.read_only)) fail(409, 'Change plan after the current service expires');
      const status = data.status ?? before.status; if (!['active', 'suspended'].includes(status)) fail(400, 'Status must be active or suspended');
      const address = addressAssignment(data, before);
      profileTx(() => {
        if (planId !== before.plan_id) commerce.assertSale(before.reseller_id, planId, { creating: true, exclude_id: id });
        if (address.staticIp !== before.static_ip) commerce.assertStaticAddressAvailable(address.staticIp, id);
        run('UPDATE subscribers SET name=?,plan_id=?,status=?,secret=?,static_ip=?,framed_pool=? WHERE id=?', name, planId, status, secret, address.staticIp, address.pool, id);
        if (planId !== before.plan_id) {
          // One-time recharge consent is tied to a specific plan and price.
          const cancelled=run(`UPDATE auto_recharge SET enabled=0,next_at=NULL,revision=revision+1,last_status='disabled',updated_at=?
            WHERE subscriber_id=? AND enabled=1`,iso(),id);
          if(cancelled.changes)audit(actor,'Automatic recharge disabled',`Service changed for ${before.username}`,before.reseller_id);
          disconnectForPlanChange(id);
          audit(actor,'Subscriber plan changed',`${before.username} · ${before.plan_id} to ${planId} · priced at renewal`,before.reseller_id);
          const pending = get('SELECT id FROM invoices WHERE subscriber_id=? AND status=\'pending\' AND kind=\'service\'', id);
          if (pending) {
            const basePrice = commerce.assertSale(before.reseller_id, planId);
            const effective = referenceSubscribers?.referenceInvoicePrice(before,basePrice)??basePrice;
            const terms = referenceSubscribers.retailTerms(before,selectedPlan,snapshotBillingTerms(selectedPlan, timezone, service.invoiceCycleSettings(), servicePeriodBase(before)));
            if(before.reseller_id && terms.activation_mode==='monthly_cycle')terms.service_price_cents=effective.price_cents;
            run('UPDATE invoices SET plan_id=?,plan_name=?,amount_cents=?,currency=?,cycle_days=?,billing_terms_json=? WHERE id=? AND status=\'pending\' AND kind=\'service\'', selectedPlan.id, selectedPlan.name, serviceInvoiceAmount(effective.price_cents, terms), effective.currency, selectedPlan.cycle_days, JSON.stringify(terms), pending.id);
            audit(actor, 'Pending invoice repriced', `Renewal invoice for ${before.username}: ${selectedPlan.name}`, before.reseller_id);
          }
        }
        if (address.staticIp !== before.static_ip || address.pool !== before.framed_pool) run(`UPDATE sessions SET force_disconnect=1 WHERE subscriber_id=? AND ended_at IS NULL AND ${activeNasSession()}`, id);
        audit(actor, 'Subscriber updated', before.username, before.reseller_id);
      });
      if(planId!==before.plan_id||status!==before.status||address.staticIp!==before.static_ip||address.pool!==before.framed_pool)
        service.reconcile([id]);
      return returnDetails ? service.listSubscribers(actor,Date.now(),id)[0] : undefined;
    },
    listResellers(actor) {
      check(actor, !hasGrant(actor,'manage_resellers')&&!hasGrant(actor,'manage_reseller_services'));
      const defaultCurrency=billingCurrency();
      return all(`SELECT r.*,
        (SELECT o.email FROM operators o WHERE o.reseller_id=r.id AND o.role='reseller'
          AND NOT EXISTS(SELECT 1 FROM reference_operator_access a WHERE a.operator_id=o.id)
          ORDER BY o.created_at,o.id LIMIT 1) email,
        (SELECT COUNT(*) FROM subscribers s WHERE s.reseller_id=r.id) subscriber_count
        FROM resellers r LEFT JOIN reference_reseller_profiles rp ON rp.reseller_id=r.id
        WHERE rp.deleted_at IS NULL ORDER BY r.created_at DESC,r.id`).map(r => {
        const amounts = all(`SELECT i.currency,SUM(i.amount_cents) amount_cents FROM invoices i JOIN subscribers s ON s.id=i.subscriber_id
          WHERE s.reseller_id=? AND i.status='pending' GROUP BY i.currency ORDER BY i.currency`, r.id);
        return { ...r, outstanding_cents: amounts.length > 1 ? null : amounts[0]?.amount_cents ?? 0,
          currency: amounts.length > 1 ? 'MULTI' : amounts[0]?.currency ?? defaultCurrency,
          outstanding_by_currency: amounts.map(item=>({...item,amount:item.amount_cents})) };
      });
    },
    createReseller(actor, data) {
      check(actor, !hasGrant(actor,'manage_resellers')); const name = text(data.name, 'Name'), mail = email(data.email), hash = hashPassword(resellerPassword(data.password)), id = randomId();
      tx(() => { run('INSERT INTO resellers VALUES(?,?,?,?)', id, name, 'active', iso()); run('INSERT INTO operators VALUES(?,?,?,?,?,?,?,?)', randomId(), 'reseller', id, mail, name, hash, 'active', iso()); audit(actor, 'Reseller created', name, id); });
      return service.listResellers(actor).find(r => r.id === id);
    },
    listInvoices(actor, now = Date.now(), subscriberId = null) {
      check(actor); const [where, args] = scoped(actor), target=subscriberId===null?null:text(subscriberId,'Subscriber ID',1,128);
      return all(`SELECT i.*,s.name subscriber_name,s.username,s.reseller_id,p.reference payment_reference,p.created_at payment_recorded_at,p.amount_cents payment_amount_cents FROM invoices i JOIN subscribers s ON s.id=i.subscriber_id LEFT JOIN payments p ON p.invoice_id=i.id WHERE 1=1${where}${target===null?'':' AND s.id=?'} ORDER BY i.seq DESC`, ...args, ...(target===null?[]:[target])).map(row => invoiceRow(row, now));
    },
    invoiceCycleSettings() {
      const row = get("SELECT payload_json FROM reference_settings WHERE section='billing-cycle'");
      return row ? JSON.parse(row.payload_json) : {};
    },
    applyPendingServicePrice(invoice, baseAmount) {
      const terms = invoice.billing_terms_json ? JSON.parse(invoice.billing_terms_json) : invoice.billing_terms;
      return serviceInvoiceAmount(baseAmount, terms);
    },
    createInvoice(actor, data) { return tx(() => createInvoiceRaw(actor, subscriber(actor, data.subscriber_id))); },
    createRefillInvoice(actor, data) { const sub = subscriber(actor, data.subscriber_id), quote = policies.refillQuote(actor, sub.id, data); return tx(() => invoiceFromQuote(actor, sub, quote)); },
    recordPayment(actor, id, data) {
      check(actor);
      return tx(() => {
        const fresh = get('SELECT * FROM invoices WHERE id=?', id);
        if (!fresh) fail(404, 'Invoice not found');
        const sub = subscriber(actor, fresh.subscriber_id), amount = integer(data.amount_cents, 'Amount in cents', 0, 1000000000), reference = text(data.reference, 'Payment reference', 3, 160);
        if (fresh.status === 'paid') {
          const previous = get('SELECT * FROM payments WHERE invoice_id=?', id);
          if (previous?.reference === reference && previous.amount_cents === amount) return invoiceRow(fresh);
          fail(409, 'This invoice is already paid');
        }
        if (fresh.status !== 'pending') fail(409, 'This invoice has been cancelled and cannot be paid');
        if (amount !== fresh.amount_cents) fail(400, 'Payment amount must match the invoice exactly');
        let validUntil;
        if (fresh.kind === 'service') {
          commerce.assertSale(sub.reseller_id, fresh.plan_id);
          const base = servicePeriodBase(sub);
          const terms=fresh.billing_terms_json?JSON.parse(fresh.billing_terms_json):{unit:'day',count:fresh.cycle_days,timezone};
          validUntil=extendServiceTerm(base,terms);
          run('INSERT INTO service_payment_periods(invoice_id,previous_expiry,starts_at,ends_at) VALUES(?,?,?,?)',
            id,sub.valid_until??null,new Date(base).toISOString(),validUntil);
        }
        run('INSERT INTO payments VALUES(?,?,?,?,?,?)', randomId(), id, amount, reference, actor.id, iso());
        run('UPDATE invoices SET status=\'paid\',paid_at=? WHERE id=?', iso(), id);
        if (fresh.kind === 'service') {
          // Only a paid renewal crossing expiry needs a new authorization.
          // Use the same fresh, locally admitted session guard as plan changes.
          const expiry=Date.parse(sub.valid_until),paidAt=Date.now();
          run('UPDATE subscribers SET valid_until=? WHERE id=?', validUntil, sub.id);
          if(expiry<=paidAt&&Date.parse(validUntil)>paidAt)disconnectForPlanChange(sub.id);
        }
        else if (fresh.kind === 'static_ip') commerce.completePayment(fresh, sub);
        else if (fresh.kind === 'refill') policies.completeRefill(fresh, sub);
        else fail(400, 'Unsupported invoice kind');
        referenceSubscribers.issueRetailInvoice(actor,sub,fresh);
        if(fresh.kind==='service'){
          commissions.onSale({actor,sub,invoice:fresh});
          autoRecharge.observeRenewal(sub.id,validUntil);
        }
        audit(actor, 'Payment recorded', `${invoiceRow(fresh).number}: ${amount} ${fresh.currency} cents`, sub.reseller_id);
        // Queue only this subscriber's policy changes in the payment transaction.
        // Delivery to the NAS is handled separately after commit.
        service.reconcile([sub.id]);
        return invoiceRow(get('SELECT * FROM invoices WHERE id=?', id));
      });
    },
    listBypasses(actor) { check(actor); return all('SELECT * FROM bypasses ORDER BY name'); },
    createBypass(actor, data) {
      check(actor, !hasGrant(actor,'manage_bypasses')); const name = text(data.name, 'Name'); let cidr;
      try { cidr = canonicalCidr(data.cidr); } catch { fail(400, 'Enter a valid IPv4 or IPv6 CIDR subnet'); }
      const id = randomId(); tx(() => { run('INSERT INTO bypasses VALUES(?,?,?,?)', id, name, cidr, iso()); audit(actor, 'Quota bypass added', `${name}: ${cidr}`); });
      return get('SELECT * FROM bypasses WHERE id=?', id);
    },
    deleteBypass(actor, id) {
      check(actor, !hasGrant(actor,'manage_bypasses')); const row = get('SELECT * FROM bypasses WHERE id=?', id); if (!row) fail(404, 'Bypass rule not found');
      tx(() => { run('DELETE FROM bypasses WHERE id=?', id); audit(actor, 'Quota bypass removed', row.cidr); }); return { id };
    },
    listNas(actor) { check(actor, !hasGrant(actor,'manage_nas')&&!hasGrant(actor,'view_nas_credentials')); return all('SELECT * FROM nas WHERE deleted_at IS NULL ORDER BY name').map(nasRow); },
    nasConfigurationRevision() { return tokenHash(JSON.stringify(all('SELECT * FROM nas WHERE deleted_at IS NULL ORDER BY id').map(nasRow).sort((a,b)=>a.id.localeCompare(b.id)).map(row=>[row.id,row.revision]))); },
    radiusClients() { return all('SELECT name,ip,exporter_ip,rate_profile,secret FROM nas WHERE deleted_at IS NULL ORDER BY name').map(n => ({ ...n, secret: box.decrypt(n.secret) })); },
    knownExporterIps() { return all('SELECT exporter_ip FROM nas WHERE deleted_at IS NULL').map(n => n.exporter_ip); },
    isExporterAllowed(address) { return flowIngest.exporterId(address)!==null; },
    flowExporterId(address) { return flowIngest.exporterId(address); },
    createNas(actor, data) {
      check(actor, !hasGrant(actor,'manage_nas')); validateNasInput(data);
      const id = randomId(), name = text(data.name, 'Name'), nasIp = ip(data.ip), exporterIp = ip(data.exporter_ip, 'Flow exporter IP'), port = integer(data.coa_port ?? 3799, 'CoA port', 1, 65535), encrypted = box.encrypt(password(data.secret, 'RADIUS secret', 8));
      const rateProfile = validateRateProfile(data.rate_profile);
      profileTx(() => { checkNasAddresses(nasIp, exporterIp); validateNasProfile(rateProfile); run('INSERT INTO nas(id,name,ip,coa_port,secret,exporter_ip,created_at,rate_profile) VALUES(?,?,?,?,?,?,?,?)', id, name, nasIp, port, encrypted, exporterIp, iso(), rateProfile); audit(actor, 'NAS registered', `${name} (${nasIp})`); });
      return nasRow(get('SELECT * FROM nas WHERE id=?', id));
    },
    updateNas(actor, id, data) {
      check(actor, !hasGrant(actor,'manage_nas')); validateNasInput(data, { editing:true });
      return profileTx(() => {
        const before = get('SELECT * FROM nas WHERE id=? AND deleted_at IS NULL', id); if (!before) fail(404, 'Access server not found');
        if (data.revision === undefined) fail(428, 'Reload the NAS settings before saving; a revision is required');
        if (typeof data.revision !== 'string' || !/^[a-f0-9]{64}$/.test(data.revision)) fail(400, 'The NAS settings revision is invalid; reload before saving');
        if (data.revision !== nasRevision(before)) fail(409, 'Reload the NAS settings before saving; another edit changed this access server');
        const name = data.name === undefined ? before.name : text(data.name, 'Name');
        const nasIp = data.ip === undefined ? before.ip : ip(data.ip), exporterIp = data.exporter_ip === undefined ? before.exporter_ip : ip(data.exporter_ip, 'Flow exporter IP');
        const port = data.coa_port === undefined ? before.coa_port : integer(data.coa_port, 'CoA port', 1, 65535), rateProfile = data.rate_profile === undefined ? before.rate_profile : validateRateProfile(data.rate_profile);
        const encrypted = data.secret === undefined || data.secret === '' ? before.secret : box.encrypt(password(data.secret, 'RADIUS secret', 8));
        checkNasAddresses(nasIp, exporterIp, id); validateNasProfile(rateProfile);
        run('UPDATE nas SET name=?,ip=?,exporter_ip=?,coa_port=?,rate_profile=?,secret=? WHERE id=?', name,nasIp,exporterIp,port,rateProfile,encrypted,id);
        audit(actor, 'NAS settings updated', `${name} (${nasIp})`);
        return nasRow(get('SELECT * FROM nas WHERE id=?', id));
      });
    },
    listSessions(actor) {
      check(actor); const [where, args] = scoped(actor);
      const now=Date.now();
      return all(`SELECT ${localAdmission()} admitted,t.id,t.acct_session_id session_id,t.nas_id,t.framed_ip,t.started_at,t.ended_at,t.last_seen,t.input_bytes,t.output_bytes,t.applied_policy,t.session_time,s.username,s.name subscriber_name,s.reseller_id,n.name nas_name,n.ip nas_ip,n.deleted_at nas_deleted_at,a.attempts coa_attempts,a.last_error coa_error FROM sessions t JOIN subscribers s ON s.id=t.subscriber_id JOIN nas n ON n.id=t.nas_id LEFT JOIN coa_actions a ON a.session_id=t.id WHERE 1=1${where} ORDER BY t.started_at DESC LIMIT 1000`, ...args).map(({admitted,...s}) => ({ ...s, online: !!admitted && !s.nas_deleted_at && !s.ended_at && Date.parse(s.last_seen) > now - 180000 && Date.parse(s.last_seen)<=now }));
    },
    overview(actor, project = null) {
      check(actor); const now = Date.now(), generatedAt = iso(now), today = dayOf(now), trafficToday = planDay(null,now), month = today.slice(0, 7), monthStart = `${month}-01`;
      const rows = service.listSubscribers(actor, now,null,true,true), [where, args] = scoped(actor), defaultCurrency = billingCurrency();
      const pending = all(`SELECT i.currency,COUNT(*) invoice_count,SUM(i.amount_cents) amount_cents
        FROM invoices i JOIN subscribers s ON s.id=i.subscriber_id
        WHERE i.status='pending'${where} GROUP BY i.currency ORDER BY i.currency`, ...args);
      // The SQL bound narrows the scan to this month plus one day. Exact month
      // membership follows the application timezone, including offset/DST changes.
      const monthArgs = [iso(Date.parse(`${monthStart}T00:00:00Z`) - 86400000), generatedAt, ...args];
      const breakdown = new Map(), paidCurrencies = new Set();
      function totals(currency) {
        if (!breakdown.has(currency)) breakdown.set(currency, {
          currency, gross_cents:0, manual_cents:0, wallet_cents:0, unverified_cents:0,
          refund_cents:0, manual_refund_cents:0, wallet_refund_cents:0, net_cents:0
        });
        return breakdown.get(currency);
      }
      for (const receipt of all(`SELECT pay.amount_cents,pay.created_at,i.currency,${paymentSource.method} payment_method
        FROM payments pay JOIN invoices i ON i.id=pay.invoice_id JOIN subscribers s ON s.id=i.subscriber_id
        ${paymentSource.join}
        WHERE pay.created_at>=? AND pay.created_at<=?${where} GROUP BY pay.id`, ...monthArgs)) {
        if (!inCurrentMonth(receipt.created_at, now)) continue;
        const row=totals(receipt.currency);
        paidCurrencies.add(receipt.currency);
        row.gross_cents+=receipt.amount_cents;
        if (receipt.payment_method==='manual') row.manual_cents+=receipt.amount_cents;
        else if (receipt.payment_method.endsWith('_wallet')) row.wallet_cents+=receipt.amount_cents;
        else row.unverified_cents+=receipt.amount_cents;
      }
      // The refund receipt is the only reversal counted here. Its optional
      // wallet credit is a second record of the same event.
      for (const refund of all(`SELECT r.amount_cents,r.created_at,r.currency,r.method
        FROM reference_refunds r JOIN subscribers s ON s.id=r.subscriber_id
        WHERE r.status='recorded' AND r.created_at>=? AND r.created_at<=?${where}`, ...monthArgs)) {
        if (!inCurrentMonth(refund.created_at, now)) continue;
        const row=totals(refund.currency);
        row.refund_cents+=refund.amount_cents;
        if (refund.method==='original_wallet') row.wallet_refund_cents+=refund.amount_cents;
        else row.manual_refund_cents+=refund.amount_cents;
      }
      const billingByCurrency = [...breakdown.values()].sort((a,b)=>a.currency.localeCompare(b.currency));
      for (const row of billingByCurrency) {
        row.net_cents=row.gross_cents-row.refund_cents;
        if (![row.gross_cents,row.refund_cents,row.net_cents].every(Number.isSafeInteger)) fail(413,'Billing totals exceed the exact amount range');
      }
      const incomeByCurrency = billingByCurrency.filter(row=>paidCurrencies.has(row.currency))
        .map(row=>({currency:row.currency,amount_cents:row.gross_cents}));
      const online = rows.filter(s => s.online).length;
      // Keep subscribers first in SQLite's join order so the index on
      // (subscriber_id, day) reads only the selected week for each user.
      const noon = Date.parse(`${trafficToday}T12:00:00Z`);
      const days = Array.from({ length: 7 }, (_, i) => new Date(noon - (6 - i) * 86400000).toISOString().slice(0, 10));
      const usageByDay = new Map(all(`SELECT u.day,SUM(u.chargeable_bytes) chargeable_bytes,SUM(u.bypass_bytes) bypass_bytes
        FROM subscribers s CROSS JOIN daily_usage u ON u.subscriber_id=s.id
        WHERE u.day BETWEEN ? AND ?${where} GROUP BY u.day`, days[0], trafficToday, ...args).map(row => [row.day, row]));
      const traffic = days.map(day => usageByDay.get(day) ?? { day, chargeable_bytes: 0, bypass_bytes: 0 });
      const events = actor.role === 'admin' ? all('SELECT * FROM audit ORDER BY created_at DESC LIMIT 12') : all('SELECT * FROM audit WHERE reseller_id=? ORDER BY created_at DESC LIMIT 12', actor.reseller_id);
      const overview = { generated_at: generatedAt, definitions: { timezone, daily_reset_timezone:dailyResetTimezone(), month_start: monthStart, period_label: new Intl.DateTimeFormat('en', { timeZone: timezone, month: 'long', year: 'numeric' }).format(new Date(now)), expiring_days: 7, online_freshness_seconds: 180, active: 'Account enabled, prepaid service unexpired, and reseller enabled when assigned.', stopped: 'Subscriber account explicitly suspended.', expiring_soon: 'Active service expires within the next seven 24-hour days.', income: 'Gross invoice payments this month, including manual and wallet payments. Net payments deduct refunds recorded this month. Top-ups are separate.', outstanding: 'Unpaid invoice amounts; currencies are kept separate.' }, metrics: { subscribers: rows.length, online, verified_owner_online:rows.filter(s=>s.presence_source==='verified_owner').length, offline: rows.filter(s=>s.active&&!s.online).length, active: rows.filter(s => s.active).length, inactive: rows.filter(s => s.inactive).length, stopped: rows.filter(s => s.stopped).length, expiring_soon: rows.filter(s => s.expiring_soon).length, new_this_month: rows.filter(s => s.new_this_month).length, unpaid_invoices: pending.reduce((total,row)=>total+row.invoice_count,0), resellers: actor.role === 'admin' ? get('SELECT COUNT(*) total FROM resellers r LEFT JOIN reference_reseller_profiles rp ON rp.reseller_id=r.id WHERE rp.deleted_at IS NULL').total : null, billing_by_currency: billingByCurrency, income_by_currency: incomeByCurrency, income_cents: incomeByCurrency.length > 1 ? null : incomeByCurrency[0]?.amount_cents ?? 0, income_currency: incomeByCurrency.length > 1 ? 'MULTI' : incomeByCurrency[0]?.currency ?? defaultCurrency, fup: rows.filter(s => s.fup).length, chargeable_bytes: rows.reduce((a, s) => a + s.used_bytes, 0), bypass_bytes: rows.reduce((a, s) => a + s.bypass_bytes, 0), outstanding_cents: pending.length > 1 ? null : pending[0]?.amount_cents ?? 0, currency: pending.length > 1 ? 'MULTI' : pending[0]?.currency ?? defaultCurrency, outstanding_by_currency: pending.map(({currency,amount_cents})=>({currency,amount_cents})) }, traffic, events, collector: actor.role === 'admin' ? get('SELECT * FROM collector_stats WHERE id=1') : { last_seen: null, accepted_batches: null, rejected_batches: null } };
      return project ? project(actor, overview, rows, now) : overview;
    },
    authorize(attributes) {
      const name = radiusValue(attributes, 'User-Name'), nasIp = ip(radiusValue(attributes, 'NAS-IP-Address'));
      const nas = get('SELECT id,rate_profile FROM nas WHERE ip=? AND deleted_at IS NULL', nasIp); if (!nas) fail(403, 'NAS is not registered','nas_unregistered');
      const stored = get('SELECT * FROM subscribers WHERE id=(SELECT min(id) FROM subscribers WHERE username=? COLLATE NOCASE HAVING count(*)=1)', validRadiusUsername(name) ? name : ''); if (!stored) fail(404, 'Subscriber not found','subscriber_unknown');
      if(stored.secret.startsWith('unprovisioned:')) fail(403,'Subscriber login setup is required','policy_rejected');
      const now = Date.now();
      const expiry = Date.parse(stored.valid_until);
      const useExpiredPool = expiry <= now && Boolean(expiredPoolCIDR(get, nas.id));
      const sub = useExpiredPool
        ? { ...stored, static_ip: null, framed_pool: expiredPoolName }
        : commerce.authorizedSubscriber(stored, now);
      const p = plan(sub.plan_id);
      try{referenceUserControls?.authorizeMac(attributes,sub);}catch(error){if(error?.status===403)error.radius_code='mac_binding';throw error;}
      const leaseSeconds = useExpiredPool ? null : commerce.authorizationLeaseSeconds(sub.id, now);
      if (leaseSeconds !== null && leaseSeconds < 1) fail(403, 'The static IP rental is expiring; reconnect after its expiry or renewal');
      const policy = policyFor(sub, nas.rate_profile, now, plan, useExpiredPool);
      if (policy === 'disconnect') fail(403, 'Service is inactive or unpaid','policy_rejected');
      const limits = policies.authorizeLimits({ sub, plan: p, now }); if (!limits.allowed) fail(403, 'The daily online time allowance is exhausted','time_quota');
      const attr = value => ({ value: [value], op: ':=', do_xlat: false });
      const fields=policyFields(policy),rates={};
      if(fields.reply_attributes){
        for(const item of fields.reply_attributes){
          if((sub.static_ip||sub.framed_pool)&&item.name==='Framed-Pool')continue;
          if(sub.framed_pool&&item.name==='Framed-IP-Address')continue;
          const key='reply:'+item.name;
          if(!rates[key])rates[key]={value:[],op:item.name==='Cisco-AVPair'?'+=':':=',do_xlat:false};
          rates[key].value.push(item.value);
          if(rates[key].value.length>1)rates[key].op='+=';
        }
      }else{
        Object.assign(rates,Object.fromEntries(Object.entries(rateAttributes(fields)).map(([name,value])=>['reply:'+name,attr(value)])));
      }
      const serviceSeconds = useExpiredPool ? expiredSessionSeconds : Math.floor((expiry - now) / 1000);
      const sessionTimeout = Math.max(1, Math.min(86400, leaseSeconds ?? 86400, limits.session_timeout ?? 86400, serviceSeconds));
      return {
        'control:Cleartext-Password': attr(box.decrypt(sub.secret)),
        ...rates,
        'reply:Acct-Interim-Interval': attr(60),
        'reply:Session-Timeout': attr(sessionTimeout),
        ...(sub.static_ip ? { 'reply:Framed-IP-Address': attr(sub.static_ip) } : {}),
        ...(sub.framed_pool ? { 'reply:Framed-Pool': attr(sub.framed_pool) } : {})
      };
    },
    accounting(attributes) {
      const nasIp = ip(radiusValue(attributes, 'NAS-IP-Address')), nas = get('SELECT id,ip,exporter_ip,created_at FROM nas WHERE ip=? AND deleted_at IS NULL', nasIp); if (!nas) fail(403, 'NAS is not registered','nas_unregistered');
      const rawStatus = radiusValue(attributes, 'Acct-Status-Type'), status = ({ 1: 'Start', 2: 'Stop', 3: 'Interim-Update', 7: 'Accounting-On', 8: 'Accounting-Off' })[rawStatus] ?? rawStatus;
      // Event-Timestamp already describes the event itself. Only correct the
      // receipt time for queueing/retries when the NAS omitted that timestamp.
      const received = Date.now(), reported = radiusValue(attributes, 'Event-Timestamp');
      const delay = integer(Number(radiusValue(attributes, 'Acct-Delay-Time', 0)), 'Accounting delay', 0, 0xffffffff);
      const event = timestamp(reported, received - delay * 1000);
      if (event > received + 300000 || event < received - 48 * 3600000) fail(400, 'Accounting timestamp is outside the accepted window');
      const reuseCutoff = nasReuseCutoff(nas);
      if (reuseCutoff !== null && event < reuseCutoff) fail(400, 'Accounting timestamp predates this NAS registration');
      const eventAt = iso(event), seenAt = iso(Math.min(received, event));
      if (['Accounting-On', 'Accounting-Off'].includes(status)) {
        return tx(() => {
          const affected = 'nas_id=? AND ended_at IS NULL AND last_event<=?';
          run(`DELETE FROM coa_actions WHERE session_id IN (SELECT id FROM sessions WHERE ${affected})`, nas.id, eventAt);
          run(`UPDATE sessions SET ended_at=?,last_event=? WHERE ${affected}`, eventAt, eventAt, nas.id, eventAt);
          return {packet_type:status,ignored:false};
        });
      }
      if (!['Start', 'Stop', 'Interim-Update'].includes(status)) fail(400, 'Unsupported accounting status');
      const username = radiusValue(attributes, 'User-Name'), sub = get('SELECT id,username,secret FROM subscribers WHERE id=(SELECT min(id) FROM subscribers WHERE username=? COLLATE NOCASE HAVING count(*)=1)', validRadiusUsername(username)?username:'');
      if (!sub) fail(404, 'Subscriber not found');
      // Existing provisioned sessions already have their admission or
      // observation state. Only new sessions need source identity resolution.
      // Unprovisioned accounts still require import proof on every packet.
      const unprovisioned=sub.secret.startsWith('unprovisioned:');
      if (unprovisioned && !recovery.imported(sub)) fail(404, 'Subscriber not found');
      const sessionId = text(radiusValue(attributes, 'Acct-Session-Id'), 'Accounting session ID', 1, 128);
      const reportedTime = radiusValue(attributes, 'Acct-Session-Time');
      const elapsed = reportedTime == null || reportedTime === '' ? null : integer(Number(reportedTime), 'Session time', 0, 315360000);
      const framed = radiusValue(attributes, 'Framed-IP-Address'), framedIp = framed ? ip(framed) : null;
      function octets(base, giga) { const n = integer(Number(radiusValue(attributes, base, 0)), base, 0, 0xffffffff), g = integer(Number(radiusValue(attributes, giga, 0)), giga, 0, 0x1fffff); return integer(g * 4294967296 + n, base); }
      const input = octets('Acct-Input-Octets', 'Acct-Input-Gigawords'), output = octets('Acct-Output-Octets', 'Acct-Output-Gigawords');
      const accountingResult=tx(() => {
        if(!get('SELECT id FROM nas WHERE id=? AND deleted_at IS NULL',nas.id))fail(403,'NAS is not registered');
        const previous = get(`SELECT id,subscriber_id,started_at,ended_at,last_event,session_time,
          input_bytes,output_bytes,framed_ip FROM sessions WHERE nas_id=? AND acct_session_id=?`,nas.id,sessionId);
        const persistedSessionId = previous?.id ?? randomId();
        // A Stop without elapsed time still closes the session and can carry
        // final counters. Preserve measured seconds, never invent billable time.
        const uptime = elapsed ?? previous?.session_time ?? 0;
        const startedAt = iso(event - uptime * 1000), endedAt = status === 'Stop' ? eventAt : null;
        if (previous) {
          if (previous.subscriber_id !== sub.id) fail(409, 'Accounting session ID was reused for another subscriber');
          const ignored = {packet_type:status,ignored:true,session_id:previous.id};
          if (eventAt < previous.last_event || uptime < previous.session_time || (previous.ended_at && status !== 'Stop')) return ignored;
          if (previous.framed_ip && framedIp && previous.framed_ip !== framedIp) fail(409, 'An accounting session cannot change its framed address');
          const newCounters = input > previous.input_bytes || output > previous.output_bytes;
          if (previous.ended_at) {
            // A retransmission can supply missing final octets but cannot
            // extend the interval during which this subscriber owned the IP.
            if (!newCounters || uptime !== previous.session_time) return ignored;
            run('UPDATE sessions SET input_bytes=MAX(input_bytes,?),output_bytes=MAX(output_bytes,?) WHERE id=?', input, output, previous.id);
            return {packet_type:status,ignored:false,session_id:previous.id};
          }
          // Start and the first interim may both legitimately report zero in
          // the first second. Later retries must not keep a stale session up.
          const initialInterim = status === 'Interim-Update' && uptime === 0 && event - Date.parse(previous.started_at) < 1000;
          const unchanged = uptime === previous.session_time && !newCounters && (!framedIp || previous.framed_ip === framedIp);
          if (status !== 'Stop' && !initialInterim && unchanged && (status === 'Start' || elapsed !== null || eventAt === previous.last_event)) return ignored;
          run('UPDATE sessions SET framed_ip=COALESCE(framed_ip,?),ended_at=?,last_seen=?,last_event=?,session_time=?,input_bytes=?,output_bytes=?,started_at=? WHERE id=?', framedIp, endedAt, seenAt, eventAt, uptime, Math.max(input, previous.input_bytes), Math.max(output, previous.output_bytes), previous.started_at < startedAt ? previous.started_at : startedAt, previous.id);
        } else {
          run('INSERT INTO sessions(id,nas_id,acct_session_id,subscriber_id,framed_ip,started_at,ended_at,last_seen,last_event,session_time,input_bytes,output_bytes,applied_policy) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)', persistedSessionId, nas.id, sessionId, sub.id, framedIp, startedAt, endedAt, seenAt, eventAt, uptime, input, output, null);
        }
        // Session-Time is in whole seconds. Align the quota interval to the
        // same precision so splitting it at midnight cannot lose a second.
        if(!previous){
          const admission={sub,nas,sessionId:persistedSessionId,status,elapsed,event,received};
          if(unprovisioned || recovery.imported(sub))recovery.classify(admission);
          else if(status==='Start')recovery.claimAdmission(admission);
        }
        policies.onAccounting({ subscriber_id: sub.id, session_id: `${nas.id}:${sessionId}`, status, event_at: Math.floor(event / 1000) * 1000, session_time: uptime });
        if (status === 'Stop') run('DELETE FROM coa_actions WHERE session_id=?', persistedSessionId);
        referenceTelemetry.recordAccounting({id:persistedSessionId});
        return {packet_type:status,ignored:false,session_id:persistedSessionId};
      });
      if(!recovery.observed(accountingResult.session_id))service.reconcile([sub.id]);
      return accountingResult;
    },
    ingestFlow(batch) { return flowIngest.ingest([batch])[0]; },
    ingestFlowBatches(batches) { return flowIngest.ingest(batches); },
    reconcile(targets = null) {
      if (targets && !targets.length) return;
      if(!targets)abuse.evaluate();
      // All sessions of an affected subscriber share daily usage and credits.
      // Other subscribers are checked by the periodic sweep, including those
      // who have no traffic at midnight or at expiry.
      withPolicyQueries(() => {
        commerce.reconcile(targets);
        tx(() => {
          reconcileSessions(targets);
          if (!targets) sweepQueue(false);
        });
      });
    },
    async reconcilePeriodic(shouldStop = () => false) {
      if (shouldStop()) return false;
      commerce.reconcile();
      abuse.evaluate();
      tx(() => sweepQueue(true));
      // Keep only identities across yields. Each chunk reads current settings,
      // current sessions and current queue entries in its own transaction.
      const ids = all(`SELECT DISTINCT subscriber_id FROM sessions WHERE ended_at IS NULL AND ${activeNasSession()} AND ${managedSession} AND last_seen>?`, iso(Date.now() - 180000)).map(row => row.subscriber_id);
      const size = 32;
      for (let i = 0; i < ids.length; i += size) {
        if (i) await new Promise(resolve => setImmediate(resolve));
        if (shouldStop()) return false;
        withPolicyQueries(() => tx(() => reconcileSessions(ids.slice(i,i+size))));
      }
      return true;
    },
    pendingActions({reconcile = true, limit = 50} = {}) {
      integer(limit, 'Action batch size', 1, 50);
      if (reconcile) service.reconcile();
      for (const [id, sent] of sentActions) if (sent.sent_at < Date.now() - 600000) sentActions.delete(id);
      return all(`SELECT a.*,t.acct_session_id,t.framed_ip,t.subscriber_id,t.applied_policy previous_policy,COALESCE((SELECT e.username FROM accounting_admissions ad JOIN reference_auth_reply_events e ON e.id=ad.reply_id WHERE ad.session_id=t.id AND e.subscriber_id=s.id AND e.nas_id=n.id AND e.username=s.username COLLATE NOCASE),s.username) username,n.ip,n.coa_port,n.secret,n.rate_profile FROM coa_actions a JOIN sessions t ON t.id=a.session_id JOIN subscribers s ON s.id=t.subscriber_id JOIN nas n ON n.id=t.nas_id ${guardJoin} WHERE n.deleted_at IS NULL AND a.next_attempt<=? AND t.ended_at IS NULL AND t.last_seen>? AND ${actionAllowed} ORDER BY a.next_attempt,a.created_at,a.id LIMIT ?`, iso(), iso(Date.now() - 180000), iso(Date.now() - 180000), limit).map(a => {
        let snapshot;try{snapshot=referencePolicyObserver?.capture(a.subscriber_id,a.policy);}catch(error){console.error('FUP observation could not be captured:',error.message);}
        sentActions.set(a.id, { session_id: a.session_id, policy: a.policy,previous_policy:a.previous_policy,fup_snapshot:snapshot, sent_at: Date.now() });
        while (sentActions.size > 1000) sentActions.delete(sentActions.keys().next().value);
        return { id: a.id, host: a.ip, nas_ip: a.ip, framed_ip: a.framed_ip, port: a.coa_port, secret: box.decrypt(a.secret), username: a.username, session_id: a.acct_session_id, ...(a.policy === 'disconnect' ? { rate: null, rate_profile: a.rate_profile, international_kbps: null } : policyFields(a.policy)), disconnect: a.policy === 'disconnect' };
      });
    },
    isActionActive(id) { return recovery.active(id); },
    completeAction(id, ok, detail) {
      const action = get('SELECT * FROM coa_actions WHERE id=?', id), sent = sentActions.get(id) ?? action;
      sentActions.delete(id);
      if(sent && recovery.observed(sent.session_id) &&
        (sent.policy!=='disconnect'||!action||action.session_id!==sent.session_id||!recovery.active(id)))return;
      const session = sent && get(`SELECT subscriber_id FROM sessions WHERE id=? AND ended_at IS NULL AND ${activeNasSession()}`,sent.session_id);
      if (!session) return;
      tx(() => {
        if (ok) { run('UPDATE sessions SET applied_policy=? WHERE id=?', sent.policy, sent.session_id); run('DELETE FROM coa_actions WHERE id=?', id);try{referencePolicyObserver?.acknowledge({action_id:id,session_id:sent.session_id,policy:sent.policy,previous_policy:sent.previous_policy,snapshot:sent.fup_snapshot});}catch(error){console.error('Acknowledged FUP policy could not be recorded:',error.message);} }
        else if (action) { const attempts = action.attempts + 1; run('UPDATE coa_actions SET attempts=?,next_attempt=?,last_error=? WHERE id=?', attempts, iso(Date.now() + Math.min(300, 2 ** Math.min(attempts, 8)) * 1000), String(detail ?? 'CoA request failed').slice(0, 500), id); }
      });
      service.reconcile([session.subscriber_id]);
    }
  };
  Object.assign(service, createUiPreferences({ db, check, tx }));
  policies = createServicePolicies({ hasGrant, db, get, all, run, tx:profileTx, check, audit, subscriber, plan, timezone, billingCurrency, quotaBytesPerMb, dailyResetTimezone, activeNasSession, now: () => Date.now(),manualDailyCredit:(...args)=>referenceUserControls?.extraDailyCredit(...args)??0,monthlyChargeable:(subscriberId,month,planId,measured)=>referenceUserControls?.monthlyChargeable(subscriberId,month,planId,measured)??measured });
  commerce = createServiceCommerce({ hasGrant, db, check, audit, subscriber, plan, invoiceRow, invoiceFromQuote, timezone, tx:profileTx, billingCurrency, quotaBytesPerMb, dailyResetTimezone, activeNasSession, validatePlanPolicies: p => policies.validatePlanPolicies(p), reconcile: () => service.reconcile(), listSubscribers: actor => service.listSubscribers(actor) });
  for (const name of ['listResellerServices','createResellerService','updateResellerService','deleteResellerService','adjustResellerPrices','listStaticPrices','createStaticPrice','updateStaticPrice','deleteStaticPrice','listStaticIps','createStaticIp','createStaticSubnet','deleteStaticSubnet','updateStaticIp','deleteStaticIp','assignStaticIp','renewStaticIp','releaseStaticIp','serviceDistribution','createManagedService']) service[name] = commerce[name];
  for (const name of ['listCounters','createCounter','updateCounter','deleteCounter','listTrafficQueues','createTrafficQueue','updateTrafficQueue','deleteTrafficQueue','listBandwidthRules','createBandwidthRule','updateBandwidthRule','deleteBandwidthRule','getPlanExtras','updatePlanExtras','listCounterUsage','listTrafficQueueUsage']) service[name] = (...args) => { const result = policies[name](...args); if (/^(create|update|delete)/.test(name)) service.reconcile(); return result; };
  let systemMaintenanceTimer=null,maintenanceJob=null;const systemJobs=new Set();
  let referencePurchases;
  function hasGrant(actor,key){
    if(actor?.role!=='reseller'||actor.read_only||!actor.reseller_id)return false;
    const current=referenceAccess.projectActor(actor);
    return current?.role==='reseller'&&!current.read_only&&current.reseller_id===actor.reseller_id&&current.navigation_permissions?.includes(key)===true;
  }
  // List visibility is independent of permission to mutate a subscriber.
  const allUsersDirectory=actor=>hasGrant(actor,'view_users')&&hasGrant(actor,'view_all_users');
  const presence=createPresenceReader(liveTrafficClient,{addresses:presenceAddresses});
  service.preparePresence=presence.prepare;
  if(dashboardReader)presence.read=liveTrafficClient.readPresence;
  const referenceContext={presence,hasGrant,allUsersDirectory,db,get,all,run,tx,check,audit,service,box,iso,randomId,fail,dbPath,timezone,activeNasSession,liveTrafficClient,nasApiChanged:()=>liveTrafficClient?.invalidate(),projectActor:actor=>referenceAccess.projectActor(actor),trafficActor:actor=>referenceAccess.projectActor(actor),operationKey:encryptionKey,version,flowCollectorPort,telemetryEnabled:true,timerInstalled:()=>systemMaintenanceTimer!==null,purchaseServiceInvoice:args=>referencePurchases.purchaseServiceInvoice(args),purchaseBulkUsers:args=>referencePurchases.bulkUsers(args)};
  referenceContext.disconnectSessions=recovery.disconnect;
  referenceContext.subresellerServices=commerce.subresellerServices;
  referenceContext.assertSale=commerce.assertSale;
  referenceContext.plan=plan;
  referenceContext.currentQuotaDay=at=>planDay(null,at);
  referenceContext.directoryTraffic=(actor,at)=>({
    today:planDay(null,at),
    traffic:referenceTelemetry.currentTraffic(actor,at,null,{directory:true})
  });
  referenceSubscribers=createReferenceSubscribers(referenceContext);
  const commissions=createCommissions(referenceContext);
  referenceContext.commissionBasis=commissions.basis;
  referencePurchases=createReferencePurchases({...referenceContext,payAssignedResellerInvoice:(actor,data)=>referenceSubscribers.payAssignedResellerInvoice(actor,data)});
  referencePolicyObserver=createReferencePolicyObserver({get,recordPolicyEvent:data=>referenceSubscribers.recordPolicyEvent(data),policyFields,plan,usage:(id,p)=>({...usage(id,planDay(p,Date.now())),day:planDay(p,Date.now())}),refillCredits:(id,p)=>policies.getRefillCredits(id,planDay(p,Date.now()),p.id),monthlyFupActive:args=>policies.monthlyFupActive(args),hash:tokenHash});
  referenceAuth=createReferenceAuth({...referenceContext,verifyPassword});
  referenceContext.verifyPppAdmin=referenceAuth.verifyPppAdmin;
  referenceAccess=createReferenceAccess(referenceContext);
  service.resellerViews=resellerViews=createResellerViews({
    audit,fail,lookup:referenceSubscribers.resellerViewTarget,project:referenceAccess.projectActor,
    authenticated:(binding,id)=>!!get(`SELECT 1 FROM login_sessions l JOIN operators o ON o.id=l.operator_id
      WHERE l.token_hash=? AND o.id=? AND l.expires_at>? AND o.status='active' AND (o.role='admin' OR (o.role='reseller' AND EXISTS (
        SELECT 1 FROM reference_reseller_profiles rp JOIN resellers r ON r.id=rp.reseller_id
        JOIN reference_resources g ON g.id=json_extract(rp.settings_json,'$.dashboard_group_id')
        JOIN json_each(g.payload_json,'$.permissions') perm
        WHERE rp.reseller_id=o.reseller_id AND rp.deleted_at IS NULL AND r.status='active'
        AND g.kind='permission_group' AND g.deleted_at IS NULL AND perm.value='login_as_reseller_accounts'
        AND NOT EXISTS (SELECT 1 FROM reference_operator_access ro WHERE ro.operator_id=o.id))))
        AND NOT EXISTS (SELECT 1 FROM reference_operator_access a WHERE a.operator_id=o.id)`,binding,id,iso())
  });
  referenceUserControls=createReferenceUserControls(referenceContext);
  referenceContext.selectionControls=referenceUserControls;
  referencePunishment=createReferencePunishment(referenceContext);
  const autoRecharge=createAutoRecharge({...referenceContext,quoteRenewal:referencePurchases.quoteRenewal,renewUser:referenceSubscribers.renewUser});
  service.runAutoRecharge=()=>autoRecharge.tick?.();
  referenceContext.commissionRefund=commissions.onRefund;
  const planChanges=createPlanChanges({...referenceContext,plan,disconnectForPlanChange,assertSale:commerce.assertSale,validatePolicies:()=>referencePunishment.validateActive(),
    commissionPreview:commissions.preview,commissionChange:commissions.onChange});
  const referenceOperations=createReferenceOperations(referenceContext),referenceInsights=createReferenceInsights(referenceContext);
  const billingHistory=createBillingHistory(referenceContext);
  const referenceDocuments=createReferenceDocuments(referenceContext);
  const referenceDiagnostics=createReferenceDiagnostics(referenceContext),referenceRefillCancel=createReferenceRefillCancel(referenceContext),referenceRefunds=createReferenceRefunds(referenceContext);
  const referenceReports=createReferenceReports(referenceContext);
  referenceTelemetry=createReferenceTelemetry(referenceContext);
  const referenceAuthLog=createReferenceAuthLog(referenceContext);
  const referenceRadiusLogs=createReferenceRadiusLogs({...referenceContext,store:radiusEvents});
  referenceNases=createReferenceNases(referenceContext);
  const flowIngest=ingestWith(policies,referenceNases,referenceTelemetry,service);
  const referenceLiveTraffic=createReferenceLiveTraffic(referenceContext);
  // Internal startup seam only; no HTTP route exposes decrypted API credentials.
  service.liveTrafficConnection=host=>referenceNases.trafficConnection(host);
  // Lists, exports, profiles, dashboards and the live poll share membership.
  service.displaySubscribers=(...args)=>service.listSubscribers(...args);
  const referenceSystem=createReferenceSystem(referenceContext);
  function trackSystem(promise) {let tracked;tracked=Promise.resolve(promise).then(value=>{systemJobs.delete(tracked);return value;},error=>{systemJobs.delete(tracked);throw error;});systemJobs.add(tracked);return tracked;}
  service.startReferenceMaintenance=()=>{if(systemMaintenanceTimer)return;systemMaintenanceTimer=setInterval(()=>{try{referenceTelemetry.tick();}catch(error){console.error('Scheduled telemetry capture failed:',error.message);}try{referenceAuthLog.prune(10000);}catch(error){console.error('Scheduled authentication history cleanup failed:',error.message);}if(maintenanceJob)return;maintenanceJob=trackSystem(referenceSystem.tick()).catch(error=>console.error('Scheduled database snapshot failed:',error.message)).finally(()=>{maintenanceJob=null;});},60000);systemMaintenanceTimer.unref();};
  service.stopReferenceMaintenance=()=>{clearInterval(systemMaintenanceTimer);systemMaintenanceTimer=null;};
  const originalClose=service.close;
  service.close=()=>{
    service.stopReferenceMaintenance();
    void referenceDiagnostics.close();
    const finish=()=>{
      if(logWorker)return logWorker.close().finally(()=>originalClose());
      radiusEvents.close();
      return originalClose();
    };
    return systemJobs.size?Promise.allSettled([...systemJobs]).then(finish):finish();
  };
  service.authorizeApi=(actor,method,path)=>referenceAccess.authorize({actor,method,path});
  service.referenceRequest=request=>{
    request={...request,actor:service.authorizeApi(request.actor,request.method,'/api/reference'+request.path)};
    if(request.path==='/company-expenses')return companyExpenses(request,{db,tx,fail,audit,billingCurrency,dailyResetTimezone});
    if(request.path==='/load-balance/abuse'||request.path.startsWith('/load-balance/abuse/'))return abuse.handle(request);
    if(request.method==='GET'&&/^\/operations\/[a-f0-9-]{36}$/.test(request.path)){
      const requestId=request.path.split('/').at(-1),row=get('SELECT action,result_json,created_at FROM reference_operations WHERE operator_id=? AND request_id=?',request.actor.id,requestId)||get('SELECT action,result_json,created_at FROM reference_user_control_operations WHERE operator_id=? AND request_id=?',request.actor.id,requestId)||get("SELECT 'cancel-refill' action,result_json,created_at FROM reference_refill_cancellations WHERE operator_id=? AND request_id=?",request.actor.id,requestId)||get('SELECT action,result_json,created_at FROM reference_refund_operations WHERE operator_id=? AND request_id=?',request.actor.id,requestId)||get('SELECT action,result_json,created_at FROM reference_punishment_operations WHERE operator_id=? AND request_id=?',request.actor.id,requestId);
      if(row){const result=JSON.parse(row.result_json),summary=Object.fromEntries(['id','subscriber_id','invoice_id','transfer_id','amount_cents','currency','balance_cents','status','posted_at','valid_until'].filter(key=>Object.hasOwn(result,key)).map(key=>[key,result[key]]));return {data:{found:true,state:'completed',action:row.action,created_at:row.created_at,summary}};}
      const snapshot=get('SELECT id,state,created_at,error_code FROM reference_backups WHERE request_id=? AND created_by=?',requestId,request.actor.id);
      return {data:snapshot?{found:true,state:snapshot.state,action:'database-backup',created_at:snapshot.created_at,summary:{id:snapshot.id,error_code:snapshot.error_code}}:{found:false,state:'unknown'}};
    }
    if(request.path==='/settings/backups'||request.path.startsWith('/settings/backups/')||['/settings/network','/settings/services'].includes(request.path))return trackSystem(referenceSystem.handle(request));
    const result=referenceLiveTraffic.handle(request)??referenceRadiusLogs.handle(request)??referenceNases.handle(request)??referenceAccess.handle(request)??referenceAuth.handle(request)??referenceUserControls.handle(request)??referenceDocuments.handle(request)??referenceDiagnostics.handle(request)??referenceRefillCancel.handle(request)??referenceRefunds.handle(request)??referencePunishment.handle(request)??referenceReports.handle(request)??referenceTelemetry.handle(request)??referenceAuthLog.handle(request)??referencePurchases.handle(request)??autoRecharge.handle(request)??planChanges.handle(request)??referenceSubscribers.handle(request)??referenceOperations.handle(request)??billingHistory.handle(request)??referenceInsights.handle(request);
    if(result&&typeof result.then==='function')return trackSystem(result);
    if(result&&request.method==='GET'&&/^\/users\/[^/]+$/.test(request.path)&&result.data.user){
      const controls=referenceUserControls.getUserControlState(request.actor,result.data.user.id),values={mac_binding_active:controls.mac_binding_active,mac_address:controls.mac_address||result.data.user.mac_address};
      result.data.controls=controls;Object.assign(result.data.user,values);Object.assign(result.data.tabs.info,values);delete result.data.tabs.info.unsupported.mac_binding;result.data.tabs.documents=referenceDocuments.decorateMetadata(result.data.tabs.documents);result.data.punishment=referencePunishment.getState(request.actor,result.data.user.id);
      Object.assign(result.data.capabilities,{mac_binding:true,document_content_upload:true,manual_fup_reset:controls.actions.includes('reset-fup'),manual_monthly_reset:controls.actions.includes('reset-monthly-quota'),hourly_usage_history:true,accounting_interval_graph:true,live_traffic_stream:false,authentication_reply_history:true});
      Object.assign(result.data.tabs.logs,{authentication_reply_history_supported:true,authentication_replies_url:`/api/reference/users/${result.data.user.id}/logs/authentication-replies`});
    }
    if(result&&request.method==='GET'&&request.path==='/users/directory'&&request.actor.role==='admin'&&!request.actor.read_only){
      const flagged=abuse.activeIds();
      if(flagged.size)for(const row of result.data.items)if(flagged.has(row.id))row.abuse=true;
    }
    if(result&&request.method==='GET'&&/^\/users\/[^/]+\/info$/.test(request.path)){
      const controls=referenceUserControls.getUserControlState(request.actor,result.data.id);Object.assign(result.data,{mac_binding_active:controls.mac_binding_active,mac_address:controls.mac_address||result.data.mac_address});if(result.data.unsupported)delete result.data.unsupported.mac_binding;
    }
    if(result&&request.method==='GET'&&['/users','/users/export','/users/archived'].includes(request.path)){
      result.data.items=result.data.items.map(row=>{const binding=referenceUserControls.getMacBinding(row.id),punishment=referencePunishment.getState(request.actor,row.id);return {...row,mac_binding_active:Boolean(binding),mac_address:binding||row.mac_address,punished:punishment.active};});
    }
    if(result&&request.method==='GET'&&['/readonly-users','/readonly-users/list'].includes(request.path))result.data.items=result.data.items.map(row=>{const link=get('SELECT operator_id FROM reference_operator_access WHERE readonly_user_id=?',row.id),active=link&&referenceAccess.projectActor({id:link.operator_id});return {...row,operator_id:link?.operator_id??null,login_enabled:Boolean(active),enforcement:link?'single_reseller_readonly':'not_activated'};});
    if(result&&request.method==='GET'&&request.path==='/readonly-users/add')Object.assign(result.data,{activation_available:true,enforcement:'activation_required',reason:'Create the restricted profile, then activate its login with a password and exactly one reseller scope.'});
    return result;
  };
  for(const name of Object.keys(service)) {
    const original=service[name];if(typeof original!=='function')continue;
    if(/^(create|update|delete|record|import|adjust|assign|renew|release|bulk)/.test(name)&&name!=='updateUiPreferences')service[name]=(actor,...args)=>{
      const current=referenceAccess.assertMutation(actor);
      return original(current,...args);
    };
    else if(READONLY_SERVICE_READ_PERMISSIONS[name])service[name]=(actor,...args)=>original(referenceAccess.assertView(actor,READONLY_SERVICE_READ_PERMISSIONS[name]),...args);
    else if(/^(get|list)/.test(name)&&!['getUiPreferences','getBillingSettings'].includes(name))service[name]=(actor,...args)=>original(referenceAccess.assertView(actor,'unsupported_read:'+name),...args);
  }
  // Trusted loopback adapter and scheduled maintenance only. These are not
  // operator mutations and are never passed through the actor-based wrappers.
  const radiusContext=attributes=>{
    const context={};try{
      const rawName=radiusValue(attributes,'User-Name');
      if(typeof rawName==='string'&&Buffer.byteLength(rawName)<=253){const user=get('SELECT id,username FROM subscribers WHERE id=(SELECT min(id) FROM subscribers WHERE username=? COLLATE NOCASE HAVING count(*)=1)',rawName);if(user){context.user_id=user.id;context.username=user.username;}else if(validRadiusUsername(rawName))context.unknown_username=rawName;}
      const mac=normalizeRadiusMac(radiusValue(attributes,'Calling-Station-Id'));if(mac)context.mac_address=mac;
      const rawIp=radiusValue(attributes,'NAS-IP-Address');if(typeof rawIp==='string'){
        context.nas_ip=normalizeIp(rawIp);const nas=get('SELECT id,name,deleted_at FROM nas WHERE ip=? ORDER BY (deleted_at IS NULL) DESC,created_at DESC LIMIT 1',context.nas_ip);if(nas){context.nas_id=nas.id;context.nas_name=nas.name;if(nas.deleted_at)context.nas_deleted=true;}
      }
    }catch{}return context;
  };
  function radiusCapture(code,attributes,detail={}){
    if(!radiusLogging)return;try{const {nas_deleted,mac_address,...context}=radiusContext(attributes);radiusEvents.enqueue({code,...context,details:{...detail,...(mac_address?{mac_address}:{}),...(nas_deleted?{nas_deleted:true}:{})}});}catch{}
  }
  const statusFor=error=>Number.isInteger(error?.status)&&error.status>=400&&error.status<=599?error.status:500;
  const reasonFor=error=>['nas_unregistered','subscriber_unknown','inactive_or_unpaid','mac_binding','time_quota','policy_rejected'].includes(error?.radius_code)?error.radius_code:statusFor(error)>=500?'backend_error':statusFor(error)===400?'invalid_request':'policy_rejected';
  const rawAuthorize=service.authorize;
  const radiusMethod=attributes=>{const present=name=>attributes!=null&&Object.hasOwn(attributes,name);return present('CHAP-Password')?'CHAP':present('MS-CHAP2-Response')||present('MS-CHAP-Response')?'MS-CHAP':present('EAP-Message')?'EAP':present('User-Password')?'PAP':'unknown';};
  service.authorize=attributes=>{const start=Date.now();try{const result=rawAuthorize(attributes);try{radiusCapture('AUTH_POLICY_ALLOWED',attributes,{source:'policy_backend',http_status:200,duration_ms:Math.max(0,Math.min(60000,Date.now()-start)),auth_method:radiusMethod(attributes)});}catch{}return result;}catch(error){try{radiusCapture(statusFor(error)>=500?'AUTH_POLICY_ERROR':'AUTH_POLICY_REJECTED',attributes,{source:'policy_backend',http_status:statusFor(error),reason:reasonFor(error),auth_method:radiusMethod(attributes),duration_ms:Math.max(0,Math.min(60000,Date.now()-start))});}catch{}throw error;}};
  const handleAccounting=service.accounting;
  const rawAccounting=attributes=>withPolicyQueries(()=>handleAccounting(attributes));
  service.accounting=attributes=>{const packet=({1:'Start',2:'Stop',3:'Interim-Update',7:'Accounting-On',8:'Accounting-Off'})[radiusValue(attributes,'Acct-Status-Type')]??radiusValue(attributes,'Acct-Status-Type'),kind=({'Start':'START','Interim-Update':'INTERIM','Stop':'STOP','Accounting-On':'ON','Accounting-Off':'OFF'})[packet];
    try{const result=rawAccounting(attributes),detail={source:'accounting_backend',http_status:204,packet_type:kind?packet:'unknown',...(result?.session_id?{session_id:result.session_id}:{})};if(result?.ignored)detail.reason='out_of_order';radiusCapture(result?.ignored?'ACCT_REPLAY_IGNORED':'ACCT_'+kind+'_ACCEPTED',attributes,detail);return result;}
    catch(error){try{radiusCapture(statusFor(error)>=500?'ACCT_ERROR':'ACCT_REJECTED',attributes,{source:'accounting_backend',http_status:statusFor(error),packet_type:kind?packet:'unknown',reason:reasonFor(error)});}catch{}throw error;}
  };
  service.recordRadiusPostAuth=data=>{
    let attributes=null;
    try{
      if(!data||typeof data!=='object'||Array.isArray(data)||![Object.prototype,null].includes(Object.getPrototypeOf(data))||Object.keys(data).some(name=>!['nas_ip','username_hex','reply_code','event_id','calling_station_id_hex','auth_failure'].includes(name)))fail(400,'Unsupported post-authentication transport field');
      const failure=Object.hasOwn(data,'auth_failure')?data.auth_failure:'unclassified';
      if(!['unclassified','credential_mismatch'].includes(failure))fail(400,'Choose a supported authentication failure classification');
      if(failure==='credential_mismatch'&&data.reply_code!=='Access-Reject')fail(400,'Password verification failure requires an Access-Reject reply');
      const displayName=decodeRadiusUsernameHex(data.username_hex);attributes={'NAS-IP-Address':data.nas_ip,...(validRadiusUsername(displayName)?{'User-Name':displayName}:{})};
      if(Object.hasOwn(data,'calling_station_id_hex')){
        if(typeof data.calling_station_id_hex!=='string'||!/^(?:[a-f0-9]{2}){0,253}$/i.test(data.calling_station_id_hex))fail(400,'A bounded hexadecimal calling-station identity is required');
        let mac=null;try{mac=normalizeRadiusMac(new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(Buffer.from(data.calling_station_id_hex,'hex')));}catch{}if(mac)attributes['Calling-Station-Id']=mac;
      }
      const {calling_station_id_hex,auth_failure,...legacy}=data;
      const result=referenceAuthLog.recordPostAuth(legacy);
      if(!result.deduplicated){const code=failure==='credential_mismatch'?'AUTH_ACCESS_REJECT_CREDENTIAL_MISMATCH':'AUTH_ACCESS_'+data.reply_code.slice(7).toUpperCase();radiusCapture(code,attributes,{source:'freeradius_post_auth',...(failure==='credential_mismatch'?{reason:'credential_mismatch'}:{})});}
      return result;
    }
    catch(error){try{radiusCapture('POST_AUTH_CAPTURE_FAILED',attributes??{},{source:'freeradius_post_auth',reason:reasonFor(error)});}catch{}throw error;}
  };
  service.logRadiusOperationalEvent=(code,details={},nasIp=null)=>radiusCapture(code,nasIp?{'NAS-IP-Address':nasIp}:{},details);
  service.logRadiusAction=(id,code,details={})=>{
    if(!radiusLogging)return;try{const sent=sentActions.get(id),row=sent?get('SELECT t.id session_id,s.id user_id,s.username,n.id nas_id,n.name nas_name,n.ip nas_ip FROM sessions t JOIN subscribers s ON s.id=t.subscriber_id JOIN nas n ON n.id=t.nas_id WHERE t.id=?',sent.session_id):get('SELECT t.id session_id,s.id user_id,s.username,n.id nas_id,n.name nas_name,n.ip nas_ip FROM coa_actions a JOIN sessions t ON t.id=a.session_id JOIN subscribers s ON s.id=t.subscriber_id JOIN nas n ON n.id=t.nas_id WHERE a.id=?',id);if(row){const{session_id,...identity}=row;radiusEvents.enqueue({code,...identity,details:{source:'coa_sender',action_id:id,session_id,...details}});}}catch{}
  };
  service.flushRadiusLogs=()=>radiusEvents.flush();
  service.radiusLogCoverage=()=>radiusEvents.coverage();
  service.pruneRadiusAuthHistory=limit=>referenceAuthLog.prune(limit);
  function validatePlan(data) {
    const name = text(data.name, 'Plan name'), currency = text(data.currency ?? 'USD', 'Currency', 3, 3).toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) fail(400, 'Currency must be a three letter ISO code');
    const result = [name, integer(data.price_cents, 'Price in cents', 0, 1000000000), currency, integer(data.cycle_days, 'Cycle days', 1, 366), integer(data.daily_quota_bytes, 'Daily quota', 0, 1000000000000000), integer(data.down_kbps, 'Download speed', 1, 100000000), integer(data.up_kbps, 'Upload speed', 1, 100000000), integer(data.fup_down_kbps, 'FUP download speed', 1, 100000000), integer(data.fup_up_kbps, 'FUP upload speed', 1, 100000000)];
    if (data.fup_down_kbps > data.down_kbps || data.fup_up_kbps > data.up_kbps) fail(400, 'FUP speeds cannot exceed normal speeds');
    const international = data.international_kbps == null ? null : integer(data.international_kbps, 'International speed', 64, 1000000), fupInternational = data.fup_international_kbps == null ? null : integer(data.fup_international_kbps, 'FUP international speed', 64, 1000000);
    if ((fupInternational ?? data.fup_down_kbps) > (international ?? data.down_kbps)) fail(400, 'FUP international speed cannot exceed normal international speed');
    result.push(international, fupInternational);
    if (get('SELECT id FROM nas WHERE rate_profile=\'dashboard-split\' AND deleted_at IS NULL LIMIT 1')) {
      buildRatePolicy({ ...data, international_kbps: international, fup_international_kbps: fupInternational, daily_quota_bytes: 1 }, 0, 'dashboard-split');
      buildRatePolicy({ ...data, international_kbps: international, fup_international_kbps: fupInternational, daily_quota_bytes: 1 }, 1, 'dashboard-split');
    }
    return result;
  }
  if (!dashboardReader&&!get('SELECT id FROM operators WHERE role=\'admin\' LIMIT 1')) {
    const mail = normalizeOperatorLogin(adminEmail), hash = hashPassword(password(adminPassword, 'Administrator password', 8));
    run('INSERT INTO operators VALUES(?,?,?,?,?,?,?,?)', randomId(), 'admin', null, mail, 'Administrator', hash, 'active', iso());
  }
  // A normal editable group. Keep edits, renames and soft deletions across restarts.
  const adminResellerGroup = 'a6a2a83c-293e-4a20-baa4-1b8737c3d203';
  if(!dashboardReader)run(`INSERT INTO reference_resources(id,kind,reseller_id,payload_json,revision,created_by,created_at,updated_at)
       SELECT ?, 'permission_group', NULL, ?, 1, id, ?, ? FROM operators
       WHERE role='admin' AND reseller_id IS NULL AND NOT EXISTS (
         SELECT 1 FROM reference_resources WHERE id=? OR
           (kind='permission_group' AND lower(trim(json_extract(payload_json,'$.name')))='admin reseller')
       ) ORDER BY created_at,id LIMIT 1`, adminResellerGroup,
       JSON.stringify({name:'Admin Reseller',permissions:[]}), iso(), iso(), adminResellerGroup);
  if (demo && !get('SELECT id FROM plans LIMIT 1')) seedDemo();
  function seedDemo() {
    const actor = actorFields(get('SELECT * FROM operators WHERE role=\'admin\' LIMIT 1'));
    const p1 = service.createPlan(actor, { name: 'Home 30', price_cents: 2495, currency: 'USD', cycle_days: 30, daily_quota_bytes: 15 * 1073741824, down_kbps: 30000, up_kbps: 10000, fup_down_kbps: 4000, fup_up_kbps: 2000 });
    const p2 = service.createPlan(actor, { name: 'Plus 60', price_cents: 3995, currency: 'USD', cycle_days: 30, daily_quota_bytes: 30 * 1073741824, down_kbps: 60000, up_kbps: 20000, fup_down_kbps: 8000, fup_up_kbps: 4000 });
    service.createPlan(actor, { name: 'Business 100', price_cents: 7495, currency: 'USD', cycle_days: 30, daily_quota_bytes: 0, down_kbps: 100000, up_kbps: 50000, fup_down_kbps: 100000, fup_up_kbps: 50000 });
    const reseller = service.createReseller(actor, { name: 'Northline Networks', email: 'northline@example.test', password: 'DemoReseller!2026' });
    service.createReseller(actor, { name: 'Cedar Broadband', email: 'cedar@example.test', password: 'DemoReseller!2026' });
    const nas = service.createNas(actor, { name: 'Edge concentrator', ip: '192.0.2.10', coa_port: 3799, secret: 'DemonstrationOnlySecret2026', exporter_ip: '192.0.2.10' });
    service.createBypass(actor, { name: 'Local content cache', cidr: '198.18.0.0/16' });
    service.createBypass(actor, { name: 'Community services', cidr: '203.0.113.0/24' });
    const names = [['Maya Haddad','maya.haddad'],['Karim Daher','karim.daher'],['Lina Mansour','lina.mansour'],['Omar Khalil','omar.khalil'],['Rana Nassar','rana.nassar'],['Nabil Saad','nabil.saad']];
    names.forEach(([name, username], index) => {
      const sub = service.createSubscriber(actor, { name, username, password: 'DemoPPP!2026', plan_id: index % 2 ? p2.id : p1.id, reseller_id: index < 4 ? reseller.id : null });
      const invoice = service.listInvoices(actor).find(i => i.subscriber_id === sub.id);
      if (index < 5) service.recordPayment(actor, invoice.id, { amount_cents: invoice.amount_cents, reference: `DEMO-PAY-${index + 1}` });
      if (index < 4) {
        const time = iso(Date.now() - (index + 1) * 3600000);
        const sessionId=randomId();
        run('INSERT INTO sessions(id,nas_id,acct_session_id,subscriber_id,framed_ip,started_at,ended_at,last_seen,last_event,session_time,input_bytes,output_bytes,applied_policy) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)', sessionId, nas.id, `demo-session-${index}`, sub.id, `100.64.0.${index + 2}`, time, null, iso(), iso(), (index + 1) * 3600, 23364215 * (index + 1), 232896423 * (index + 1), `rate:${index % 2 ? '60000/20000' : '30000/10000'}`);
        const reply=service.recordRadiusPostAuth({nas_ip:nas.ip,username_hex:Buffer.from(username).toString('hex'),reply_code:'Access-Accept'});
        run('INSERT INTO accounting_admissions(session_id,reply_id) VALUES(?,?)',sessionId,reply.id);
      }
      for (let d = 6; d >= 0; d--) {
        const charged = Math.round((index === 2 && d === 0 ? 16.37 : 1.3 + index * 0.73 + (6 - d) * 0.37) * 1073741824), excluded = Math.round((0.71 + index * 0.29 + d * 0.17) * 1073741824);
        run('INSERT INTO daily_usage(subscriber_id,day,chargeable_bytes,bypass_bytes) VALUES(?,?,?,?)', sub.id, planDay(null, Date.now() - d * 86400000), charged, excluded);
      }
    });
    run('UPDATE collector_stats SET last_seen=?,accepted_batches=1864 WHERE id=1', iso());
    audit(actor, 'Demonstration workspace initialized', 'All accounts, usage and financial records in this workspace are simulated');
    service.reconcile();
  }
  service.auditHostSecurity=(actor,stage,operation)=>{
    const current=referenceAccess.authorize({actor,method:'POST',path:'/api/security/host'});check(current,!hasGrant(current,'manage_host_security'));
    if(!['requested','accepted','failed'].includes(stage)||!['stage','confirm','cancel','disable','updates'].includes(operation))fail(400,'Invalid host security audit event');
    tx(()=>audit(current,'Host security '+stage,operation));
  };
  service.auditSystemMaintenance=(actor,stage,data)=>{
    const current=referenceAccess.authorize({actor,method:'POST',path:'/api/system/run'});check(current,!hasGrant(current,'manage_system_services'));
    if(!['requested','accepted'].includes(stage)||!data||!['restart-radius','reboot','shutdown'].includes(data.action)||typeof data.request_id!=='string'||!/^[a-f0-9-]{36}$/.test(data.request_id))fail(400,'Invalid system audit event');
    tx(()=>audit(current,'System maintenance '+stage,`${data.action}; request ${data.request_id}`));
  };
  return service;
}
