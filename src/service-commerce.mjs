import { randomId } from './security.mjs';
import { normalizeIp, canonicalCidr } from './ip.mjs';
import { editImportedService } from './imported-service.mjs';
import { extendServiceTerm } from './billing-term.mjs';

export const SERVICE_COMMERCE_SCHEMA = `
ALTER TABLE invoices ADD COLUMN kind TEXT NOT NULL DEFAULT 'service' CHECK(kind IN ('service','static_ip','refill'));
ALTER TABLE invoices ADD COLUMN resource_id TEXT;
ALTER TABLE invoices ADD COLUMN resource_snapshot_json TEXT;
DROP INDEX one_pending_invoice;
CREATE UNIQUE INDEX one_pending_invoice ON invoices(subscriber_id) WHERE status='pending' AND kind='service';
CREATE UNIQUE INDEX one_pending_resource_invoice ON invoices(subscriber_id,kind,resource_id) WHERE status='pending' AND kind<>'service';
CREATE TABLE reseller_services(id TEXT PRIMARY KEY,reseller_id TEXT NOT NULL REFERENCES resellers(id),plan_id TEXT NOT NULL REFERENCES plans(id),price_cents INTEGER,currency TEXT,limit_mode TEXT NOT NULL DEFAULT 'none' CHECK(limit_mode IN ('none','fixed','percentage')),limit_value REAL NOT NULL DEFAULT 0,enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),created_at TEXT NOT NULL,updated_at TEXT NOT NULL,deleted_at TEXT,UNIQUE(reseller_id,plan_id));
CREATE TABLE static_prices(id TEXT PRIMARY KEY,name TEXT NOT NULL,months INTEGER NOT NULL CHECK(months BETWEEN 1 AND 120),price_cents INTEGER NOT NULL CHECK(price_cents>=0),currency TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,deleted_at TEXT);
CREATE TABLE static_ips(id TEXT PRIMARY KEY,ip TEXT NOT NULL UNIQUE,name TEXT NOT NULL,reserved INTEGER NOT NULL DEFAULT 0 CHECK(reserved IN (0,1)),created_at TEXT NOT NULL,updated_at TEXT NOT NULL,deleted_at TEXT);
CREATE TABLE static_ip_leases(id TEXT PRIMARY KEY,static_ip_id TEXT NOT NULL REFERENCES static_ips(id),subscriber_id TEXT NOT NULL REFERENCES subscribers(id),price_id TEXT NOT NULL REFERENCES static_prices(id),valid_until TEXT,auto_renew INTEGER NOT NULL DEFAULT 0 CHECK(auto_renew IN (0,1)),created_at TEXT NOT NULL,updated_at TEXT NOT NULL,released_at TEXT);
CREATE UNIQUE INDEX one_static_ip_lease ON static_ip_leases(static_ip_id) WHERE released_at IS NULL;
CREATE UNIQUE INDEX one_subscriber_static_lease ON static_ip_leases(subscriber_id) WHERE released_at IS NULL;
`;
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const iso = (time = Date.now()) => new Date(time).toISOString();
function text(value, label, max = 160) { if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) fail(400, `${label} must be printable text, at most ${max} characters`); return value.trim(); }
function integer(value, label, min = 0, max = 1000000000) { if (!Number.isSafeInteger(value) || value < min || value > max) fail(400, `${label} must be an integer between ${min} and ${max}`); return value; }
function currency(value) { const result = text(value, 'Currency', 3).toUpperCase(); if (!/^[A-Z]{3}$/.test(result)) fail(400, 'Use a three letter currency code'); return result; }
function boolean(value, fallback = false) { if (value === undefined) return fallback; if (![true,false,0,1].includes(value)) fail(400, 'Use true or false'); return value === true || value === 1; }
function ipv4(value) { let result; try { result = normalizeIp(value); } catch { fail(400, 'Enter a valid IPv4 address'); } if (result.includes(':')) fail(400, 'Static IP inventory currently supports IPv4'); return result; }
const clone = value => structuredClone(value);

export function createServiceCommerce({ hasGrant, db, check, audit, subscriber, plan, invoiceRow, invoiceFromQuote, timezone, tx, reconcile, listSubscribers, billingCurrency = () => 'USD', quotaBytesPerMb = () => 1000000, dailyResetTimezone = () => timezone, validatePlanPolicies = () => {}, activeNasSession=()=> '1=1' }) {
  const get = (sql, ...args) => { const row = db.prepare(sql).get(...args); return row ? { ...row } : null; };
  const all = (sql, ...args) => db.prepare(sql).all(...args).map(row => ({ ...row }));
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const ruleFor = (resellerId, planId) => resellerId ? get('SELECT * FROM reseller_services WHERE reseller_id=? AND plan_id=?', resellerId, planId) : null;
  function counts(resellerId, planId, excludeId = null) {
    return { on_plan: get('SELECT COUNT(*) n FROM subscribers WHERE reseller_id=? AND plan_id=? AND id<>?', resellerId, planId, excludeId ?? '').n, total: get('SELECT COUNT(*) n FROM subscribers WHERE reseller_id=? AND id<>?', resellerId, excludeId ?? '').n };
  }
  function terms(resellerId, planId, { enforce = true } = {}) {
    const p = plan(planId), rule = ruleFor(resellerId, planId);
    const allowed = !rule || (!rule.deleted_at && !!rule.enabled);
    if (enforce && !allowed) fail(403, 'This service is no longer available for new sales or renewals by this reseller');
    return { price_cents: rule?.price_cents ?? p.price_cents, currency: billingCurrency(), allowed, rule };
  }
  function assertSale(resellerId, planId, { creating = false, exclude_id = null } = {}) {
    const effective = terms(resellerId, planId);
    if (creating && resellerId && effective.rule) {
      const rule = effective.rule, count = counts(resellerId, planId, exclude_id), resulting = count.on_plan + 1, total = count.total + 1;
      if (rule.limit_mode === 'fixed' && resulting > rule.limit_value) fail(409, 'The reseller user limit for this service has been reached');
      if (rule.limit_mode === 'percentage' && resulting * 100 > total * rule.limit_value + 0.0000001) fail(409, 'This service would exceed its allowed share of the reseller’s resulting subscriber portfolio');
    }
    return effective;
  }
  function resellerRuleRow(row) {
    const count = counts(row.reseller_id, row.plan_id), effective = terms(row.reseller_id, row.plan_id, { enforce: false });
    const nextOnPlan = count.on_plan + 1, nextTotal = count.total + 1;
    return { ...row, enabled: !!row.enabled && !row.deleted_at, removed: !!row.deleted_at, effective_price_cents: effective.price_cents, effective_currency: effective.currency, subscriber_count: count.on_plan, total_subscribers: count.total, limit_reached: row.limit_mode === 'fixed' ? nextOnPlan > row.limit_value : row.limit_mode === 'percentage' ? nextOnPlan * 100 > nextTotal * row.limit_value : false };
  }
  function ruleData(data, before = {}) {
    const resellerId = data.reseller_id ?? before.reseller_id, planId = data.plan_id ?? before.plan_id;
    if (!get('SELECT id FROM resellers WHERE id=?', resellerId)) fail(404, 'Reseller not found'); plan(planId);
    const price = data.price_cents === undefined ? before.price_cents ?? null : data.price_cents;
    if (price !== null) integer(price, 'Reseller price in cents');
    const code = price === null ? null : billingCurrency();
    const mode = data.limit_mode ?? before.limit_mode ?? 'none'; if (!['none','fixed','percentage'].includes(mode)) fail(400, 'User limit mode must be none, fixed or percentage');
    let value = mode === 'none' ? 0 : Number(data.limit_value ?? before.limit_value ?? 0);
    if (mode === 'fixed') integer(value, 'Fixed user limit', 0, 10000000);
    if (mode === 'percentage' && (!Number.isFinite(value) || value < 0 || value > 100 || Math.abs(value * 100 - Math.round(value * 100)) > 0.000001)) fail(400, 'Percentage must be between 0 and 100 with at most two decimal places');
    return { resellerId, planId, price, code, mode, value, enabled: boolean(data.enabled, before.enabled === undefined ? true : !!before.enabled) };
  }
  function priceRow(id) { const row = get('SELECT * FROM static_prices WHERE id=? AND deleted_at IS NULL', id); if (!row) fail(404, 'Static IP rental price not found'); return row; }
  function inventory(id) { const row = get('SELECT * FROM static_ips WHERE id=? AND deleted_at IS NULL', id); if (!row) fail(404, 'Static IP not found'); return row; }
  const leaseForIp = id => get('SELECT * FROM static_ip_leases WHERE static_ip_id=? AND released_at IS NULL', id);
  // Only the statements survive a sweep. An absent lease in a joined policy
  // read is explicit null, while a standalone call still reads current data.
  let leaseBySubscriber, expiredAll, expiredTargets;
  function policyLease(subscriberId) {
    leaseBySubscriber ??= db.prepare(`SELECT i.ip,l.valid_until
      FROM static_ip_leases l JOIN static_ips i ON i.id=l.static_ip_id
      WHERE l.subscriber_id=? AND l.released_at IS NULL`);
    return leaseBySubscriber.get(subscriberId);
  }
  const expiredSQL = `SELECT l.id,l.static_ip_id,l.subscriber_id,l.price_id,l.valid_until,l.auto_renew,i.ip
    FROM static_ip_leases l JOIN static_ips i ON i.id=l.static_ip_id
    WHERE l.released_at IS NULL AND (l.valid_until IS NULL OR l.valid_until<=?)`;
  function scopedLease(actor, item) {
    check(actor); const lease = leaseForIp(item.id);
    if (actor.role !== 'admin' && !hasGrant?.(actor,'manage_static_ips') && (!lease || !get('SELECT id FROM subscribers WHERE id=? AND reseller_id=?', lease.subscriber_id, actor.reseller_id))) fail(404, 'Static IP not found');
    return lease;
  }
  function rentalQuote(lease, price = priceRow(lease.price_id)) {
    const item = inventory(lease.static_ip_id), sub = get('SELECT * FROM subscribers WHERE id=?', lease.subscriber_id);
    return { kind: 'static_ip', resource_id: lease.id, plan_id: sub.plan_id, plan_name: `Static IP ${item.ip}`, amount_cents: price.price_cents, currency: price.currency, cycle_days: 0, billing_terms: { unit: 'month', count: price.months, timezone }, resource_snapshot: { lease_id: lease.id, static_ip_id: item.id, ip: item.ip, subscriber_id: sub.id, price_id: price.id, months: price.months, timezone } };
  }
  function pendingRental(actor, lease, price) {
    const sub = get('SELECT * FROM subscribers WHERE id=?', lease.subscriber_id);
    return invoiceFromQuote(actor, sub, rentalQuote(lease, price));
  }
  function assignRaw(actor, item, data) {
    const sub = subscriber(actor, data.subscriber_id), price = priceRow(data.price_id);
    if (actor.role !== 'admin' && !hasGrant?.(actor,'manage_static_ips') && item.reserved) fail(403, 'Only an administrator can allocate reserved inventory');
    if (leaseForIp(item.id)) fail(409, 'Release the existing owner reservation before assigning this address');
    if (get('SELECT id FROM static_ip_leases WHERE subscriber_id=? AND released_at IS NULL', sub.id)) fail(409, 'This subscriber already has a static IP reservation');
    if (sub.static_ip) fail(409, 'Clear this subscriber’s existing static address before assigning an inventory rental');
    if (get('SELECT id FROM subscribers WHERE static_ip=?', item.ip)) fail(409, 'This address is already configured on a subscriber');
    const id = randomId(), now = iso();
    run('INSERT INTO static_ip_leases(id,static_ip_id,subscriber_id,price_id,auto_renew,created_at,updated_at) VALUES(?,?,?,?,?,?,?)', id, item.id, sub.id, price.id, boolean(data.auto_renew) ? 1 : 0, now, now);
    run('UPDATE static_ips SET reserved=1,updated_at=? WHERE id=?', now, item.id);
    pendingRental(actor, get('SELECT * FROM static_ip_leases WHERE id=?', id), price);
    audit(actor, 'Static IP reserved', `${item.ip} for ${sub.username}; awaiting manual rental payment`, sub.reseller_id);
  }
  function ipRow(actor, item) {
    const lease = scopedLease(actor, item), now = Date.now();
    const sub = lease ? get('SELECT id,name,username,reseller_id FROM subscribers WHERE id=?', lease.subscriber_id) : null;
    const price = lease ? get('SELECT id,name,months,price_cents,currency FROM static_prices WHERE id=?', lease.price_id) : null;
    const pending = lease ? get('SELECT id FROM invoices WHERE kind=\'static_ip\' AND resource_id=? AND subscriber_id=? AND status=\'pending\'', lease.id, lease.subscriber_id) : null;
    return { ...item, status: lease && Date.parse(lease.valid_until) > now ? 'active' : lease || item.reserved ? 'reserved' : 'free', subscriber_id: sub?.id ?? null, subscriber_name: sub?.name ?? null, username: sub?.username ?? null, reseller_id: sub?.reseller_id ?? null, price_id: price?.id ?? null, price_name: price?.name ?? null, months: price?.months ?? null, price_cents: price?.price_cents ?? null, currency: price?.currency ?? null, valid_until: lease?.valid_until ?? null, auto_renew: !!lease?.auto_renew, lease_id: lease?.id ?? null, pending_invoice_id: pending?.id ?? null, expiring_soon: !!lease && Date.parse(lease.valid_until) > now && Date.parse(lease.valid_until) <= now + 7 * 86400000 };
  }
  function clearLeaseAddress(lease, item) {
    const changed = run('UPDATE subscribers SET static_ip=NULL WHERE id=? AND static_ip=?', lease.subscriber_id, item.ip).changes;
    if (changed) run(`UPDATE sessions SET force_disconnect=1 WHERE subscriber_id=? AND ended_at IS NULL AND ${activeNasSession()}`, lease.subscriber_id);
  }
  function releaseRaw(actor, item) {
    const lease = scopedLease(actor, item);
    if (lease) {
      clearLeaseAddress(lease, item);
      run('UPDATE invoices SET status=\'cancelled\' WHERE kind=\'static_ip\' AND resource_id=? AND subscriber_id=? AND status=\'pending\'', lease.id, lease.subscriber_id);
      run('UPDATE static_ip_leases SET released_at=?,updated_at=?,auto_renew=0 WHERE id=?', iso(), iso(), lease.id);
    }
    run('UPDATE static_ips SET reserved=0,updated_at=? WHERE id=?', iso(), item.id);
    audit(actor, 'Static IP released', `${item.ip}; pending rental invoices cancelled; paid terms are not refunded`, lease ? get('SELECT reseller_id FROM subscribers WHERE id=?', lease.subscriber_id)?.reseller_id : null);
  }
  function subnetAddresses(value) {
    let cidr; try { cidr = canonicalCidr(value); } catch { fail(400, 'Enter a valid IPv4 CIDR'); }
    const [base, prefixText] = cidr.split('/'), prefix = Number(prefixText); if (base.includes(':') || prefix < 22) fail(400, 'Static inventory subnets must be IPv4 /22 through /32 (at most 1024 addresses)');
    const numeric = base.split('.').reduce((total, octet) => total * 256 + Number(octet), 0), count = 2 ** (32 - prefix), addresses = [];
    for (let offset = 0; offset < count; offset++) {
      const n = numeric + offset, octets = [Math.floor(n / 16777216) % 256, Math.floor(n / 65536) % 256, Math.floor(n / 256) % 256, n % 256];
      if ([0,1,255].includes(octets[3])) continue;
      if (prefix <= 30 && (offset === 0 || offset === count - 1)) continue;
      addresses.push(octets.join('.'));
    }
    if (!addresses.length) fail(400, 'This subnet contains no usable hosts after reserved address exclusions');
    return { cidr, addresses };
  }
  function addInventoryRaw(actor, address, name, reserved) {
    if (get('SELECT id FROM subscribers WHERE static_ip=?', address)) fail(409, `Address ${address} is already configured on a subscriber`);
    const existing = get('SELECT * FROM static_ips WHERE ip=?', address);
    if (existing && !existing.deleted_at) fail(409, `Address ${address} already exists in static inventory`);
    const id = existing?.id ?? randomId();
    if (existing) run('UPDATE static_ips SET name=?,reserved=?,deleted_at=NULL,updated_at=? WHERE id=?', name, reserved ? 1 : 0, iso(), id);
    else run('INSERT INTO static_ips(id,ip,name,reserved,created_at,updated_at) VALUES(?,?,?,?,?,?)', id, address, name, reserved ? 1 : 0, iso(), iso());
    return inventory(id);
  }
  // Materialize prices for all billing readers, in parent-first order within the caller's transaction.
  function refreshMarkups(planId=null,root=null){
    const rules=all(`SELECT m.* FROM subreseller_markups m
      JOIN reference_reseller_profiles p ON p.reseller_id=m.reseller_id AND p.parent_reseller_id=m.parent_id
      WHERE p.deleted_at IS NULL`);
    if(!rules.length)return;
    const byId=new Map(rules.map(r=>[r.reseller_id,r])),done=new Set(),visiting=new Set();
    const catalogue=planId?all('SELECT id,price_cents FROM plans WHERE id=?',planId):all('SELECT id,price_cents FROM plans');
    const code=billingCurrency(),stamp=iso();
    function apply(r){
      if(done.has(r.reseller_id))return;
      if(visiting.has(r.reseller_id))fail(409,'Reseller ownership cycle');
      visiting.add(r.reseller_id);
      const parent=byId.get(r.parent_id);
      if(parent)apply(parent);
      const overrides=new Map(all('SELECT plan_id,basis_points FROM subreseller_service_markups WHERE reseller_id=?',r.reseller_id).map(o=>[o.plan_id,o.basis_points]));
      for(const p of catalogue){
        const source=ruleFor(r.parent_id,p.id);
        if(source&&(source.deleted_at||!source.enabled))continue;
        const cost=source?.price_cents??p.price_cents;
        const price=integer(cost+Number((BigInt(cost)*BigInt(overrides.get(p.id)??r.basis_points)+5000n)/10000n),'Calculated selling price');
        const target=ruleFor(r.reseller_id,p.id);
        if(target){
          if(target.price_cents!==price||target.currency!==code)
            run('UPDATE reseller_services SET price_cents=?,currency=?,updated_at=? WHERE id=?',price,code,stamp,target.id);
        }else run('INSERT INTO reseller_services(id,reseller_id,plan_id,price_cents,currency,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
          randomId(),r.reseller_id,p.id,price,code,stamp,stamp);
      }
      visiting.delete(r.reseller_id);done.add(r.reseller_id);
    }
    if(root===null){for(const rule of rules)apply(rule);return}
    // A delegated edit only propagates down this branch.
    const queue=[root],branch=new Set(queue);
    for(const id of queue)for(const rule of rules){
      if(rule.parent_id===id&&!branch.has(rule.reseller_id)){
        branch.add(rule.reseller_id);queue.push(rule.reseller_id);
      }
    }
    for(const id of byId.keys())if(!branch.has(id))byId.delete(id);
    for(const rule of byId.values())apply(rule);
  }
  const api = {
    refreshMarkups,
    assertSale, effectiveTerms: terms,
    decoratePlan(actor, p) { const effective = terms(actor.role === 'reseller' ? actor.reseller_id : null, p.id, { enforce: false }); return { ...p, effective_price_cents: effective.price_cents, effective_currency: effective.currency, reseller_enabled: effective.allowed }; },
    subresellerServices(actor, data, selected) {
      const authorize=()=>{
        check(actor);
        if(!hasGrant?.(actor,'manage_subreseller_services'))fail(403,'Subreseller service permission required');
      };
      const children=()=>all(`SELECT r.id,r.name FROM reference_reseller_profiles p JOIN resellers r ON r.id=p.reseller_id
        WHERE p.parent_reseller_id=? AND p.deleted_at IS NULL AND r.id<>? ORDER BY r.name,r.id`,actor.reseller_id,actor.reseller_id);
      if(data)return tx(()=>{
        authorize();
        if(!children().some(r=>r.id===data.reseller_id))fail(403,'Choose a direct subreseller');
        if(data.markup_bps!==undefined){
          if(data.markup_bps===null)run('DELETE FROM subreseller_markups WHERE reseller_id=? AND parent_id=?',data.reseller_id,actor.reseller_id);
          else run('INSERT INTO subreseller_markups VALUES(?,?,?) ON CONFLICT(reseller_id) DO UPDATE SET parent_id=excluded.parent_id,basis_points=excluded.basis_points',
            data.reseller_id,actor.reseller_id,integer(data.markup_bps,'Markup basis points'));
          audit(actor,'Subreseller automatic pricing',data.markup_bps===null?'Manual':data.markup_bps/100+'% on cost',data.reseller_id);
        }
        const seen=new Set();
        for(const row of data.changes??[data]){
          if(seen.has(row.plan_id))fail(400,'Duplicate service');
          seen.add(row.plan_id);
          if(typeof row.plan_id!=='string'||typeof row.enabled!=='boolean'||!Number.isSafeInteger(row.price_cents)
            ||!Number.isFinite(row.limit_value)||!['none','fixed','percentage'].includes(row.limit_mode))fail(400,'Invalid service terms');
          const d=ruleData({...row,reseller_id:data.reseller_id}),parent=terms(actor.reseller_id,d.planId);
          if(d.enabled&&d.price<parent.price_cents)fail(400,'Price cannot be lower than your service cost');
          if(row.custom_bps===null){
            run('DELETE FROM subreseller_service_markups WHERE reseller_id=? AND plan_id=?',d.resellerId,d.planId);
          }else if(row.custom_bps!==undefined){
            if(!get('SELECT 1 FROM subreseller_markups WHERE reseller_id=? AND parent_id=?',d.resellerId,actor.reseller_id))
              fail(400,'Enable automatic pricing and enter a default percentage first');
            run('INSERT INTO subreseller_service_markups VALUES(?,?,?) ON CONFLICT(reseller_id,plan_id) DO UPDATE SET basis_points=excluded.basis_points',
              d.resellerId,d.planId,integer(row.custom_bps,'Custom markup basis points'));
          }
          const before=ruleFor(d.resellerId,d.planId),stamp=iso();
          if(before)run('UPDATE reseller_services SET price_cents=?,currency=?,limit_mode=?,limit_value=?,enabled=?,deleted_at=NULL,updated_at=? WHERE id=? AND reseller_id=?',
            d.price,d.code,d.mode,d.value,Number(d.enabled),stamp,before.id,d.resellerId);
          else run('INSERT INTO reseller_services(id,reseller_id,plan_id,price_cents,currency,limit_mode,limit_value,enabled,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
            randomId(),d.resellerId,d.planId,d.price,d.code,d.mode,d.value,Number(d.enabled),stamp,stamp);
          audit(actor,'Subreseller service saved',JSON.stringify({plan:d.planId,custom_bps:row.custom_bps,price_cents:d.price,currency:d.code,enabled:d.enabled,mode:d.mode,limit:d.value}),d.resellerId);
        }
        refreshMarkups(null,data.reseller_id);
        return {saved:true};
      });
      authorize();
      const partners=children(),id=selected??partners[0]?.id;
      if(id===undefined)return {partners,services:[]};
      if(!partners.some(r=>r.id===id))fail(403,'Choose a direct subreseller');
      const catalogue=all(`WITH active AS (
          SELECT s.plan_id,count(*) AS users FROM subscribers s JOIN resellers r ON r.id=s.reseller_id
          WHERE s.reseller_id=? AND s.status='active' AND r.status='active' AND julianday(s.valid_until)>julianday(?)
          GROUP BY s.plan_id
        ) SELECT p.id,p.name,COALESCE(active.users,0) active_users,
        CASE WHEN a.id IS NULL OR (a.enabled=1 AND a.deleted_at IS NULL) THEN 1 ELSE 0 END available,m.basis_points custom_bps,COALESCE(a.price_cents,p.price_cents) cost,
        COALESCE(b.price_cents,p.price_cents) price_cents,b.limit_mode,b.limit_value,
        CASE WHEN b.id IS NULL THEN 'Inherited' WHEN b.enabled=1 AND b.deleted_at IS NULL THEN 'Assigned' ELSE 'Blocked' END state
        FROM plans p LEFT JOIN reseller_services a ON a.plan_id=p.id AND a.reseller_id=?
        LEFT JOIN reseller_services b ON b.plan_id=p.id AND b.reseller_id=?
        LEFT JOIN subreseller_service_markups m ON m.plan_id=p.id AND m.reseller_id=?
        LEFT JOIN active ON active.plan_id=p.id
        WHERE a.id IS NULL OR (a.enabled=1 AND a.deleted_at IS NULL) OR active.users>0
        ORDER BY p.name`,id,iso(),actor.reseller_id,id,id);
      const services=catalogue.filter(p=>p.available);
      const unavailable=catalogue.filter(p=>!p.available).map(({name,active_users,cost,price_cents})=>({name,active_users,cost,price_cents}));
      return {partners,services,unavailable,currency:billingCurrency(),selected:id,markup_bps:get('SELECT basis_points FROM subreseller_markups WHERE reseller_id=? AND parent_id=?',id,actor.reseller_id)?.basis_points??null};
    },
    listResellerServices(actor) {
      check(actor); return all(`SELECT a.*,r.name reseller_name,p.name plan_name,p.price_cents cost_cents,p.currency cost_currency FROM reseller_services a JOIN resellers r ON r.id=a.reseller_id JOIN plans p ON p.id=a.plan_id WHERE 1=1${(actor.role === 'admin'||hasGrant?.(actor,'manage_reseller_services')) ? '' : ' AND a.reseller_id=?'} ORDER BY r.name,p.name`, ...((actor.role === 'admin'||hasGrant?.(actor,'manage_reseller_services')) ? [] : [actor.reseller_id])).map(resellerRuleRow);
    },
    createResellerService(actor, data) {
      check(actor, !hasGrant?.(actor,'manage_reseller_services')); const d = ruleData(data), existing = ruleFor(d.resellerId, d.planId);
      if (existing && !existing.deleted_at) fail(409, 'This reseller already has an assignment for this service');
      const id = existing?.id ?? randomId();
      tx(() => {
        if (existing) run('UPDATE reseller_services SET price_cents=?,currency=?,limit_mode=?,limit_value=?,enabled=?,deleted_at=NULL,updated_at=? WHERE id=?', d.price, d.code, d.mode, d.value, d.enabled ? 1 : 0, iso(), id);
        else run('INSERT INTO reseller_services(id,reseller_id,plan_id,price_cents,currency,limit_mode,limit_value,enabled,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)', id, d.resellerId, d.planId, d.price, d.code, d.mode, d.value, d.enabled ? 1 : 0, iso(), iso());
        refreshMarkups(d.planId,d.resellerId); audit(actor, 'Reseller service assigned', `${plan(d.planId).name}; future invoices use the assignment price`, d.resellerId);
      }); return api.listResellerServices(actor).find(row => row.id === id);
    },
    updateResellerService(actor, id, data) {
      check(actor, !hasGrant?.(actor,'manage_reseller_services')); const before = get('SELECT * FROM reseller_services WHERE id=?', id); if (!before) fail(404, 'Reseller service assignment not found');
      if ((data.reseller_id && data.reseller_id !== before.reseller_id) || (data.plan_id && data.plan_id !== before.plan_id)) fail(400, 'An existing assignment cannot change its reseller or service');
      const d = ruleData(data, before);
      const restore = before.deleted_at && (data.enabled === true || data.enabled === 1), deletedAt = restore ? null : before.deleted_at;
      tx(() => { run('UPDATE reseller_services SET price_cents=?,currency=?,limit_mode=?,limit_value=?,enabled=?,deleted_at=?,updated_at=? WHERE id=?', d.price, d.code, d.mode, d.value, d.enabled && !deletedAt ? 1 : 0, deletedAt, iso(), id); refreshMarkups(d.planId,d.resellerId); audit(actor, restore ? 'Reseller service restored' : 'Reseller service updated', `${plan(d.planId).name}; issued invoices unchanged`, d.resellerId); });
      return api.listResellerServices(actor).find(row => row.id === id);
    },
    deleteResellerService(actor, id) {
      check(actor, !hasGrant?.(actor,'manage_reseller_services')); const before = get('SELECT * FROM reseller_services WHERE id=? AND deleted_at IS NULL', id); if (!before) fail(404, 'Reseller service assignment not found');
      tx(() => { run('UPDATE reseller_services SET deleted_at=?,enabled=0,updated_at=? WHERE id=?', iso(), iso(), id); audit(actor, 'Reseller service removed', `${plan(before.plan_id).name}; existing paid service preserved, future sales and renewals blocked`, before.reseller_id); }); return { id };
    },
    adjustResellerPrices(actor, data) {
      check(actor, !hasGrant?.(actor,'manage_reseller_services')); if (!['existing','unassigned'].includes(data.mode)) fail(400, 'Choose existing or unassigned resellers');
      const amount = integer(data.amount_cents, 'Price adjustment in cents', -1000000000), planIds = data.plan_ids;
      if (!Array.isArray(planIds) || !planIds.length || planIds.length > 1000) fail(400, 'Choose one or more services');
      const resellers = data.reseller_ids === undefined ? all('SELECT id FROM resellers WHERE status=\'active\'').map(row => row.id) : data.reseller_ids;
      if (!Array.isArray(resellers) || resellers.length > 10000) fail(400, 'Choose valid reseller accounts');
      const operations = [];
      for (const resellerId of [...new Set(resellers)]) { if (!get('SELECT id FROM resellers WHERE id=?', resellerId)) fail(404, 'Reseller not found'); for (const planId of [...new Set(planIds)]) {
        const p = plan(planId), rule = ruleFor(resellerId, planId), exists = rule && !rule.deleted_at;
        if (data.mode === 'existing' ? !exists : exists) continue;
        const price = integer((exists ? rule.price_cents ?? p.price_cents : p.price_cents) + amount, 'Adjusted price in cents');
        operations.push({ resellerId, planId, rule, price, code: billingCurrency() });
      } }
      tx(() => { for (const operation of operations) {
        if (operation.rule?.deleted_at) run('UPDATE reseller_services SET price_cents=?,currency=?,enabled=1,deleted_at=NULL,updated_at=? WHERE id=?', operation.price, operation.code, iso(), operation.rule.id);
        else if (operation.rule) run('UPDATE reseller_services SET price_cents=?,currency=?,updated_at=? WHERE id=?', operation.price, operation.code, iso(), operation.rule.id);
        else run('INSERT INTO reseller_services(id,reseller_id,plan_id,price_cents,currency,created_at,updated_at) VALUES(?,?,?,?,?,?,?)', randomId(), operation.resellerId, operation.planId, operation.price, operation.code, iso(), iso());
      } refreshMarkups(); audit(actor, 'Reseller prices adjusted', `${operations.length} assignments; ${amount} cents; issued invoices unchanged`); }); return { updated: operations.length };
    },
    listStaticPrices(actor) { check(actor); return all('SELECT * FROM static_prices WHERE deleted_at IS NULL ORDER BY months,price_cents'); },
    createStaticPrice(actor, data) {
      check(actor, !hasGrant?.(actor,'manage_static_prices')); const months = integer(data.months, 'Rental months', 1, 120), price = integer(data.price_cents, 'Rental total price in cents'), code = billingCurrency(), name = data.name ? text(data.name, 'Rental price name') : `${months} month${months === 1 ? '' : 's'}`, id = randomId();
      tx(() => { run('INSERT INTO static_prices(id,name,months,price_cents,currency,created_at,updated_at) VALUES(?,?,?,?,?,?,?)', id, name, months, price, code, iso(), iso()); audit(actor, 'Static IP price created', name); }); return priceRow(id);
    },
    updateStaticPrice(actor, id, data) {
      check(actor, !hasGrant?.(actor,'manage_static_prices')); const before = priceRow(id), months = integer(data.months ?? before.months, 'Rental months', 1, 120), price = integer(data.price_cents ?? before.price_cents, 'Rental total price in cents'), code = billingCurrency(), name = text(data.name ?? before.name, 'Rental price name');
      tx(() => { run('UPDATE static_prices SET name=?,months=?,price_cents=?,currency=?,updated_at=? WHERE id=?', name, months, price, code, iso(), id); audit(actor, 'Static IP price updated', `${name}; issued rental invoices unchanged`); }); return priceRow(id);
    },
    deleteStaticPrice(actor, id) { check(actor, !hasGrant?.(actor,'manage_static_prices')); const row = priceRow(id); tx(() => { run('UPDATE static_prices SET deleted_at=?,updated_at=? WHERE id=?', iso(), iso(), id); audit(actor, 'Static IP price removed', `${row.name}; paid leases and issued invoices preserved`); }); return { id }; },
    listStaticIps(actor) {
      check(actor); const items = all('SELECT * FROM static_ips WHERE deleted_at IS NULL ORDER BY ip');
      return items.filter(item => (actor.role === 'admin'||hasGrant?.(actor,'manage_static_ips')) || get('SELECT l.id FROM static_ip_leases l JOIN subscribers s ON s.id=l.subscriber_id WHERE l.static_ip_id=? AND l.released_at IS NULL AND s.reseller_id=?', item.id, actor.reseller_id)).map(item => ipRow(actor, item));
    },
    createStaticIp(actor, data) {
      check(actor, !hasGrant?.(actor,'manage_static_ips')); if (data.cidr) return api.createStaticSubnet(actor, data);
      const address = ipv4(data.ip), name = data.name ? text(data.name, 'Address label') : address;
      if (data.status !== undefined && !['free','reserved'].includes(data.status)) fail(400, 'Status is free or reserved; active status follows a paid rental');
      if (data.valid_until || data.expiry || data.expires_at) fail(400, 'Rental expiry is established by recording its manual invoice payment');
      let item; tx(() => { item = addInventoryRaw(actor, address, name, data.status === 'reserved'); if (data.subscriber_id) assignRaw(actor, item, data); audit(actor, 'Static IP added', address); }); return ipRow(actor, item);
    },
    createStaticSubnet(actor, data) {
      check(actor, !hasGrant?.(actor,'manage_static_ips')); const { cidr, addresses } = subnetAddresses(data.cidr), name = data.name ? text(data.name, 'Subnet label') : cidr;
      const items = []; tx(() => { for (const address of addresses) items.push(addInventoryRaw(actor, address, `${name} · ${address}`, false)); audit(actor, 'Static IP subnet added', `${cidr}: ${items.length} usable addresses`); });
      return { cidr, created: items.length, items: items.map(item => ipRow(actor, item)) };
    },
    deleteStaticSubnet(actor, data) {
      check(actor, !hasGrant?.(actor,'manage_static_ips')); const { cidr, addresses } = subnetAddresses(data.cidr), items = addresses.map(address => get('SELECT * FROM static_ips WHERE ip=? AND deleted_at IS NULL', address)).filter(Boolean);
      if (items.some(item => leaseForIp(item.id))) fail(409, 'Release every owner reservation in this subnet before deleting it');
      tx(() => { for (const item of items) run('UPDATE static_ips SET deleted_at=?,updated_at=? WHERE id=?', iso(), iso(), item.id); audit(actor, 'Static IP subnet removed', `${cidr}: ${items.length} addresses`); }); return { cidr, deleted: items.length };
    },
    updateStaticIp(actor, id, data) {
      check(actor); const item = inventory(id), lease = scopedLease(actor, item);
      if (data.ip && ipv4(data.ip) !== item.ip) fail(400, 'An inventory address cannot be changed; add a different address');
      if (data.subscriber_id !== undefined || data.price_id !== undefined || data.valid_until || data.expiry) fail(400, 'Use assign or renew to change rental ownership or terms');
      if (actor.role !== 'admin' && !hasGrant?.(actor,'manage_static_ips') && (data.name !== undefined || data.status !== undefined)) fail(403, 'Only administrators manage inventory labels and reservations');
      if (data.status !== undefined && (!['free','reserved'].includes(data.status) || lease)) fail(400, 'Release the lease before changing its inventory reservation');
      if (data.auto_renew !== undefined && !lease) fail(400, 'Assign an owner and rental price before enabling auto-renew');
      tx(() => { run('UPDATE static_ips SET name=?,reserved=?,updated_at=? WHERE id=?', data.name === undefined ? item.name : text(data.name, 'Address label'), data.status === undefined ? item.reserved : data.status === 'reserved' ? 1 : 0, iso(), id); if (lease && data.auto_renew !== undefined) run('UPDATE static_ip_leases SET auto_renew=?,updated_at=? WHERE id=?', boolean(data.auto_renew) ? 1 : 0, iso(), lease.id); audit(actor, 'Static IP updated', item.ip, lease ? get('SELECT reseller_id FROM subscribers WHERE id=?', lease.subscriber_id)?.reseller_id : null); }); return ipRow(actor, inventory(id));
    },
    deleteStaticIp(actor, id) { check(actor, !hasGrant?.(actor,'manage_static_ips')); const item = inventory(id); if (leaseForIp(id)) fail(409, 'Release this address before deleting it'); tx(() => { run('UPDATE static_ips SET deleted_at=?,updated_at=? WHERE id=?', iso(), iso(), id); audit(actor, 'Static IP removed', item.ip); }); return { id }; },
    assignStaticIp(actor, id, data) { check(actor); const item = inventory(id); if (actor.role !== 'admin' && !hasGrant?.(actor,'manage_static_ips') && !data.subscriber_id) fail(403, 'Choose an owned subscriber'); tx(() => assignRaw(actor, item, data)); return ipRow(actor, inventory(id)); },
    renewStaticIp(actor, id, data = {}) {
      check(actor); const item = inventory(id), lease = scopedLease(actor, item); if (!lease) fail(409, 'Assign an owner before renewing this address');
      const price = priceRow(data.price_id ?? lease.price_id);
      const invoice = tx(() => { const pending = pendingRental(actor, lease, price); run('UPDATE static_ip_leases SET price_id=?,updated_at=? WHERE id=?', price.id, iso(), lease.id); audit(actor, 'Static IP renewal invoiced', `${item.ip}; awaiting manual payment`, get('SELECT reseller_id FROM subscribers WHERE id=?', lease.subscriber_id)?.reseller_id); return pending; }); return { ...ipRow(actor, inventory(id)), invoice };
    },
    releaseStaticIp(actor, id) { const item = inventory(id); tx(() => releaseRaw(actor, item)); reconcile(); return ipRow(actor.role === 'admin' ? actor : { ...actor, role: 'admin' }, inventory(id)); },
    completePayment(invoice, sub) {
      const snapshot = invoice.resource_snapshot ?? JSON.parse(invoice.resource_snapshot_json ?? 'null'), lease = get('SELECT * FROM static_ip_leases WHERE id=?', invoice.resource_id);
      if (!snapshot || !lease || lease.released_at || lease.subscriber_id !== sub.id || snapshot.subscriber_id !== sub.id || snapshot.lease_id !== lease.id || snapshot.static_ip_id !== lease.static_ip_id) fail(409, 'This rental invoice no longer belongs to an active reservation');
      const item = inventory(lease.static_ip_id); if (snapshot.ip !== item.ip) fail(409, 'The rental invoice address does not match its reservation');
      const holder = get('SELECT id FROM subscribers WHERE static_ip=? AND id<>?', item.ip, sub.id); if (holder) fail(409, 'This address is already in use by another subscriber');
      const currentSub = get('SELECT static_ip FROM subscribers WHERE id=?', sub.id); if (currentSub.static_ip && currentSub.static_ip !== item.ip) fail(409, 'Clear the subscriber’s other static address before paying this rental');
      const expiry = extendServiceTerm(Math.max(Date.now(), Date.parse(lease.valid_until) || 0), { unit: 'month', count: integer(snapshot.months, 'Rental months', 1, 120), timezone: snapshot.timezone ?? timezone });
      const wasActive = Date.parse(lease.valid_until) > Date.now();
      run('UPDATE static_ip_leases SET valid_until=?,updated_at=? WHERE id=?', expiry, iso(), lease.id);
      if (!wasActive) run(`UPDATE sessions SET force_disconnect=1 WHERE subscriber_id=? AND ended_at IS NULL AND ${activeNasSession()}`, sub.id);
      audit(null, 'Static IP rental activated', `${item.ip} for ${sub.username}; independent expiry ${expiry}`, sub.reseller_id);
    },
    assertStaticAddressAvailable(address, subscriberId = null) {
      if (!address) return;
      if (subscriberId && get('SELECT id FROM static_ip_leases WHERE subscriber_id=? AND released_at IS NULL', subscriberId)) fail(409, 'Release this subscriber’s static IP rental before configuring a manual static address');
      const item = get('SELECT * FROM static_ips WHERE ip=? AND deleted_at IS NULL', address); if (!item) return;
      fail(409, 'Inventory addresses must be assigned and paid through Static IP rentals');
    },
    activeLeaseAddress(subscriberId, now = Date.now()) { return get('SELECT i.ip FROM static_ip_leases l JOIN static_ips i ON i.id=l.static_ip_id WHERE l.subscriber_id=? AND l.released_at IS NULL AND l.valid_until>? AND i.deleted_at IS NULL', subscriberId, iso(now))?.ip ?? null; },
    authorizationLeaseSeconds(subscriberId, now = Date.now()) {
      const lease = get('SELECT valid_until FROM static_ip_leases WHERE subscriber_id=? AND released_at IS NULL AND valid_until>?', subscriberId, iso(now));
      return lease ? Math.max(0, Math.floor((Date.parse(lease.valid_until) - now) / 1000)) : null;
    },
    authorizedSubscriber(sub, now = Date.now()) {
      const address = api.activeLeaseAddress(sub.id, now);
      return address ? { ...sub, static_ip: address, framed_pool: null } : sub;
    },
    sessionMustReconnect(sub, session, lease = policyLease(sub.id)) {
      return !!lease && (Date.parse(lease.valid_until) > Date.now() ? !!session.framed_ip && session.framed_ip !== lease.ip : session.framed_ip === lease.ip);
    },
    reconcile(targets = null) {
      const expired = targets
        ? (expiredTargets ??= db.prepare(expiredSQL + ' AND l.subscriber_id IN (SELECT value FROM json_each(?))')).all(iso(), JSON.stringify(targets))
        : (expiredAll ??= db.prepare(expiredSQL)).all(iso());
      if (!expired.length) return;
      tx(() => { for (const lease of expired) {
        clearLeaseAddress(lease, { ip: lease.ip });
        if (lease.auto_renew && lease.valid_until && get('SELECT id FROM static_prices WHERE id=? AND deleted_at IS NULL', lease.price_id)) pendingRental(null, lease);
      } });
    },
    serviceDistribution(actor) {
      const rows = listSubscribers(actor), groups = new Map();
      for (const row of rows) {
        if (!groups.has(row.plan_id)) groups.set(row.plan_id, { plan_id: row.plan_id, plan_name: row.plan_name, total: 0, online: 0, active: 0, inactive: 0, expired: 0, resellers: new Map() });
        const group = groups.get(row.plan_id), resellerKey = row.reseller_id ?? 'direct';
        if (!group.resellers.has(resellerKey)) group.resellers.set(resellerKey, { reseller_id: row.reseller_id, reseller_name: row.reseller_name ?? 'Direct accounts', total: 0, online: 0, active: 0, inactive: 0, expired: 0 });
        for (const target of [group, group.resellers.get(resellerKey)]) { target.total++; if (row.online) target.online++; if (row.active) target.active++; else target.inactive++; if (!row.valid_until || Date.parse(row.valid_until) <= Date.now()) target.expired++; }
      }
      return { plans: [...groups.values()].map(group => ({ ...group, resellers: [...group.resellers.values()] })).sort((a,b) => b.total-a.total || a.plan_name.localeCompare(b.plan_name)), totals: { subscribers: rows.length, online: rows.filter(row => row.online).length, active: rows.filter(row => row.active).length, inactive: rows.filter(row => row.inactive).length, expired: rows.filter(row => !row.valid_until || Date.parse(row.valid_until) <= Date.now()).length }, generated_at: iso() };
    },
    createManagedService(actor, data) {
      check(actor, !hasGrant?.(actor,'manage_services')); const name = text(data.name, 'Service name'), price = integer(data.price_cents, 'Invoice price in cents'), code = billingCurrency();
      let template = data.template_plan_id ? plan(data.template_plan_id) : defaultLocalTemplate(name, timezone);
      if (!template.service_settings) fail(400, 'Choose a complete group-profile service template, or create a new blank service');
      const settings = clone(template.service_settings), patch = data.service_settings === undefined ? settings : data.service_settings;
      if (!patch || typeof patch !== 'object' || Array.isArray(patch) || patch.quota !== undefined && (!patch.quota || typeof patch.quota !== 'object' || Array.isArray(patch.quota))) fail(400, 'Service settings and quota must be objects');
      const edited = editImportedService(template, { name, price_cents: price, currency: code, service_settings: { ...patch, quota: { ...(patch.quota ?? {}), bytes_per_mb: quotaBytesPerMb(), timezone:dailyResetTimezone() } } });
      const local = edited.service_settings;
      local.source = { kind: 'local', created_at: iso(), template_plan_id: data.template_plan_id ?? null };
      local.source_snapshot = { kind: 'local', name, created_at: iso() };
      local.billing = { unit: local.billing.unit, count: local.billing.count, timezone, activation_mode: 'full_calendar_period', prorate_first_period: false, honor_source_anchor: false, invoice_price_cents: price, invoice_currency: code };
      local.base = { ...local.base, source_id: 1, local: true };
      local.daily_fup = local.daily_fup.map((stage, index) => ({ ...stage, source_id: index + 2, local: true }));
      local.local_edits = { created_at: iso(), revision: 0 };
      const id = randomId(), fields = ['name','price_cents','currency','cycle_days','daily_quota_bytes','down_kbps','up_kbps','fup_down_kbps','fup_up_kbps','international_kbps','fup_international_kbps'];
      validatePlanPolicies({ ...edited, id, service_settings: local });
      tx(() => { run(`INSERT INTO plans(id,${fields.join(',')},created_at,service_settings_json,local_override) VALUES(${Array(fields.length + 4).fill('?').join(',')})`, id, ...fields.map(key => edited[key]), iso(), JSON.stringify(local), 1); refreshMarkups(id); audit(actor, 'Service created', `${name}; independent local group profile`); });
      return plan(id);
    }
  };
  return api;
}

function defaultLocalTemplate(name, timezone) {
  const groupNames = ['WhatsApp','FBCache','GGCache','Akamai','Media','Cache','Online'];
  const custom = [
    { name: 'Cisco-AVPair', value: `QOS;Unlimited=0k;Real=2000k;${groupNames.map(group => `${group}=10000k`).join(';')}` },
    { name: 'Cisco-AVPair', value: `QOS-FLOW;Real=1000k;${groupNames.map(group => `${group}=1000k`).join(';')}` },
    { name: 'Cisco-AVPair', value: 'QOS-CDN;total=10000k' },
    { name: 'Cisco-AVPair', value: `QOS-CDN-MEMBERS;${groupNames.map(group => `${group}=1`).join(';')}` },
    { name: 'Cisco-AVPair', value: 'QOS-INTERNATIONAL;total=2000k' },
    { name: 'Cisco-AVPair', value: 'QOS-INTERNATIONAL-MEMBERS;Real=1' }
  ];
  return { name, price_cents: 0, currency: 'USD', source_host: null, source_id: null, source_hash: null, service_settings: { schema: 1, source: { kind: 'local' }, source_snapshot: { kind: 'local' }, billing: { unit: 'month', count: 1, activation_mode: 'full_calendar_period', prorate_first_period: false, honor_source_anchor: false }, quota: { unit: 'MB', bytes_per_mb: 1000000, timezone, reset: 'daily' }, base: { kind: 'base', source_id: 1, level: 0, threshold_mb: 0, threshold_bytes: 0, upload_kbps: 0, download_kbps: 2000, framed_pool: '', dns_primary: '', dns_secondary: '', address_list: '', custom }, daily_fup: [], time_quota: { dynamic: 0, tquota: '00:00' } } };
}
