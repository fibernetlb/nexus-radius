import {extendServiceTerm,monthlyCycle,snapshotBillingTerms} from './billing-term.mjs';

function project(start,terms,count) {
  const dates=[];
  let base=Date.parse(start);
  for(let i=0;i<count;i++){
    const t=i&&terms.activation_mode==='monthly_cycle'
      ?monthlyCycle(terms,{day:terms.anchor_day,expiry_time:terms.expiry_time,prorate:terms.prorate_first_period},base):terms;
    const end=extendServiceTerm(base,t);
    dates.push(end);
    base=Date.parse(end);
  }
  return dates;
}

export function scheduledRows(db){
  const legacy=new Map();
  let cycle;
  return new Map(db.prepare(`SELECT a.subscriber_id,a.plan_id,a.next_at,coalesce(json_array_length(s.dates),1) scheduled_count,
    json_extract(s.dates,'$[#-1]') scheduled_until,a.last_status='waiting_funds' waiting_funds
    FROM auto_recharge a JOIN subscribers u ON u.id=a.subscriber_id AND u.reseller_id=a.reseller_id
    LEFT JOIN recharge_schedule s USING(subscriber_id) WHERE a.enabled=1`).all().map(({subscriber_id,plan_id,next_at,...row})=>{
      // Old one-time approvals predate the stored projection. Never rewrite their consent.
      if(!row.scheduled_until){
        const key=plan_id+'|'+next_at;
        if(!legacy.has(key)){
          try{
            cycle??=JSON.parse(db.prepare("SELECT payload_json FROM reference_settings WHERE section='billing-cycle'").get()?.payload_json??'{}');
            const p=db.prepare('SELECT cycle_days,source_host,source_id,service_settings_json FROM plans WHERE id=?').get(plan_id);
            const terms=snapshotBillingTerms({...p,service_settings:JSON.parse(p.service_settings_json??'null')},'Asia/Beirut',cycle,Date.parse(next_at));
            legacy.set(key,extendServiceTerm(next_at,terms));
          }catch{legacy.set(key,null);}
        }
        row.scheduled_until=legacy.get(key);
      }
      return [subscriber_id,row];
    }));
}

import { createHmac, randomUUID } from 'node:crypto';

// Enrollment is explicit. A subscriber without a row is never selected.
export const AUTO_RECHARGE_SCHEMA = `
CREATE TABLE IF NOT EXISTS auto_recharge (
  subscriber_id TEXT PRIMARY KEY REFERENCES subscribers(id),
  reseller_id TEXT NOT NULL REFERENCES resellers(id),
  plan_id TEXT NOT NULL REFERENCES plans(id),
  authorized_by TEXT NOT NULL REFERENCES operators(id),
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
  mode TEXT NOT NULL CHECK(mode='once'),
  amount_cents INTEGER NOT NULL CHECK(amount_cents BETWEEN 0 AND 1000000000),
  currency TEXT NOT NULL CHECK(length(currency)=3),
  terms_hash TEXT NOT NULL CHECK(length(terms_hash)=64),
  expected_valid_until TEXT NOT NULL, next_at TEXT,
  revision INTEGER NOT NULL CHECK(revision>=1),
  last_status TEXT NOT NULL, last_invoice_id TEXT REFERENCES invoices(id),
  updated_at TEXT NOT NULL,
  CHECK((enabled=0 AND next_at IS NULL) OR (enabled=1 AND next_at IS NOT NULL AND next_at=expected_valid_until))
);
CREATE INDEX IF NOT EXISTS auto_recharge_due ON auto_recharge(next_at,subscriber_id) WHERE enabled=1;
CREATE TABLE IF NOT EXISTS auto_recharge_receipts (
  invoice_id TEXT PRIMARY KEY REFERENCES invoices(id),
  subscriber_id TEXT NOT NULL REFERENCES subscribers(id),
  previous_expiry TEXT NOT NULL, new_expiry TEXT NOT NULL,
  authorized_by TEXT NOT NULL REFERENCES operators(id),
  request_id TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL,
  UNIQUE(subscriber_id,previous_expiry)
);
`;

const idPattern = /^[A-Za-z0-9_-]{1,128}$/;
export function createAutoRecharge(ctx) {
  const { db, tx, check, audit, fail, quoteRenewal, renewUser } = ctx;
  if (!/^[a-f0-9]{64}$/i.test(ctx.operationKey ?? '')) throw new Error('Missing recharge signing key');
  const key = Buffer.from(ctx.operationKey,'hex');
  const get = ctx.get ?? ((sql, ...args) => db.prepare(sql).get(...args));
  const all = ctx.all ?? ((sql, ...args) => db.prepare(sql).all(...args));
  const run = ctx.run ?? ((sql, ...args) => db.prepare(sql).run(...args));
  const now = ctx.now ?? (() => Date.now());
  const iso = () => new Date(now()).toISOString();
  const enrollment = id => get('SELECT * FROM auto_recharge WHERE subscriber_id=?', id);
  function policyEnabled() {
    const row = get("SELECT payload_json FROM reference_settings WHERE section='user-policies'");
    return row && JSON.parse(row.payload_json).autorecharge_on_renew === true || false;
  }

  function operator(id) {
    return get(`SELECT o.id,o.role,o.reseller_id FROM operators o
      LEFT JOIN resellers r ON r.id=o.reseller_id
      LEFT JOIN reference_reseller_profiles rp ON rp.reseller_id=r.id
      WHERE o.id=? AND o.status='active'
        AND (o.role='admin' OR (o.role='reseller' AND r.status='active' AND rp.deleted_at IS NULL))
        AND NOT EXISTS (SELECT 1 FROM reference_operator_access a WHERE a.operator_id=o.id)`, id);
  }

  function currentActor(actor) {
    check(actor);
    const live = operator(actor.id);
    if (!live || actor.read_only || live.role !== actor.role || live.reseller_id !== actor.reseller_id)
      fail(403, 'An active administrator or assigned reseller is required.');
    return live;
  }

  function user(actor, id) {
    const row = get(`SELECT s.id,s.plan_id,s.reseller_id,s.valid_until,s.status,
      r.status reseller_status,r.name reseller_name,rp.deleted_at reseller_archived_at,rp.parent_reseller_id parent_id,
      p.archived_at,json_extract(p.settings_json,'$.line_cancelled') cancelled
      FROM subscribers s LEFT JOIN resellers r ON r.id=s.reseller_id
      LEFT JOIN reference_reseller_profiles rp ON rp.reseller_id=s.reseller_id
      LEFT JOIN reference_subscriber_profiles p ON p.subscriber_id=s.id WHERE s.id=?`, id);
    if (!row || (actor.role !== 'admin' && row.reseller_id !== actor.reseller_id)) fail(404, 'User not found');
    return row;
  }

  function unavailable(sub) {
    if (!sub.reseller_id) return 'An assigned reseller wallet is required.';
    if (sub.status !== 'active' || sub.cancelled || sub.archived_at) return 'The subscriber is inactive.';
    if (sub.reseller_status !== 'active' || sub.reseller_archived_at) return 'The reseller is inactive.';
    if (!Number.isFinite(Date.parse(sub.valid_until))) return 'A paid service period is required.';
    if (get("SELECT 1 FROM invoices WHERE subscriber_id=? AND status='pending' AND kind='service'", sub.id))
      return 'A manual service invoice is pending.';
    return null;
  }

  function termsHash(actor, sub, quote) {
    // Bind consent to both invoices and the authorized credit ceiling. A
    // changing wallet balance is checked with the fresh purchase quote.
    return createHmac('sha256',key).update('nexus-recharge-v1\0').update(JSON.stringify([
      actor.id,sub.id,sub.valid_until,quote.reseller_id,quote.plan_id,quote.amount_cents,quote.currency,
      quote.billing_terms,quote.customer_invoice,quote.credit_limit_cents ?? 0,sub.parent_id,quote.commission_terms ?? null
    ])).digest('hex');
  }

  // Fingerprint pricing inputs, excluding only the calendar-dependent outputs of proration.
  function agreement(actor,sub,quote){
    const t={...quote.billing_terms};
    if(t.activation_mode==='monthly_cycle'){
      delete t.period_end;delete t.period_days;delete t.cycle_days;
      if(t.customer_invoice){
        t.customer_invoice={...t.customer_invoice};
        for(const k of ['base_cents','discount_cents','total_cents','status'])delete t.customer_invoice[k];
      }
    }
    return termsHash(actor,{...sub,valid_until:null},{...quote,billing_terms:t,
      amount_cents:t.service_price_cents??quote.amount_cents,customer_invoice:t.customer_invoice??null});
  }
  const schedule=id=>get('SELECT * FROM recharge_schedule WHERE subscriber_id=?',id);
  function saveSchedule(id,dates,signature,waiting=0){
    run('INSERT OR REPLACE INTO recharge_schedule(subscriber_id,dates,agreement,waiting) VALUES(?,?,?,?)',
      id,JSON.stringify(dates),signature,waiting);
  }
  // Projections contain only calendar instants. Reuse identical monthly calendars.
  const calendars=new Map();
  function previewDates(state){
    const terms=state.billing_terms;
    const creating=!state.enabled&&state.eligible&&terms?.unit==='month'&&terms.count===1&&
      (terms.service_price_cents??state.amount_cents)===state.amount_cents;
    if(!creating&&!state.can_extend)return state;
    const key=JSON.stringify([state.valid_until,state.billing_terms]);
    if(!calendars.has(key)){
      const dates=project(state.valid_until,state.billing_terms,120);
      if(calendars.size>=64)calendars.delete(calendars.keys().next().value);
      calendars.set(key,dates);
    }
    if(creating)return {...state,schedule_dates:calendars.get(key).slice()};
    return {...state,extension_dates:calendars.get(key).slice(state.remaining)};
  }
  function review(actor, sub) {
    const row = enrollment(sub.id), policy = policyEnabled();
    let reason = policy ? unavailable(sub) : 'Automatic recharge is disabled in User Policies.';
    const retrying=row?.enabled&&row.last_status==='waiting_funds'&&row.reseller_id===sub.reseller_id;
    if (!reason && !retrying && Date.parse(sub.valid_until) <= now()) reason = 'Renew expired service before scheduling a recharge.';
    let quote;
    if (!reason) {
      try { quote = quoteRenewal(actor, sub.id); }
      catch (error) {
        if (![400,403,404,409].includes(error.status)) throw error;
        reason = 'The service cannot be renewed automatically.';
      }
    }
    const matches = row && row.reseller_id === sub.reseller_id;
    const stored=matches&&row.enabled?schedule(sub.id):null;
    const dates=stored?JSON.parse(stored.dates):matches&&row.enabled?[quote?.billing_terms?.period_end??null]:[];
    const signer={id:row?.authorized_by};
    const delayed=retrying&&quote&&stored?.agreement===agreement(signer,sub,quote)&&quote.amount_cents<=row.amount_cents;
    const changed = Boolean(matches && row.enabled && quote && !delayed &&
      termsHash({id:row.authorized_by},sub,quote) !== row.terms_hash);
    return {
      subscriber_id: sub.id, reseller_id: sub.reseller_id, reseller_name: sub.reseller_name, plan_id: sub.plan_id,
      valid_until: sub.valid_until, policy_enabled: policy, eligible: !reason, unavailable_reason: reason, revision: row?.revision ?? 0,
      can_extend:Boolean(matches&&row.enabled&&quote&&!changed&&dates.length<120&&
        sub.plan_id===row.plan_id&&sub.valid_until===row.expected_valid_until&&
        quote.billing_terms.unit==='month'&&quote.billing_terms.count===1&&
        (quote.billing_terms.service_price_cents??quote.amount_cents)===row.amount_cents&&operator(row.authorized_by)),
      scheduled_dates:dates, remaining:dates.length,
      enabled: Boolean(matches && row.enabled), mode: matches ? row.mode : 'once', terms_changed: changed,
      next_at: matches ? row.next_at : null, last_status: matches ? row.last_status : null,
      last_invoice_id: matches ? row.last_invoice_id : null,
      amount_cents: quote?.amount_cents ?? null, currency: quote?.currency ?? null,
      approved_amount_cents: matches ? row.amount_cents : null, approved_currency: matches ? row.currency : null,
      can_purchase: Boolean(quote?.can_purchase), credit_limit_cents: quote?.credit_limit_cents ?? 0,
      credit_draw_cents: quote?.credit_draw_cents ?? 0, wallet_before_cents: quote?.wallet_before_cents ?? null,
      wallet_after_cents: quote?.wallet_after_cents ?? null, billing_terms: quote?.billing_terms ?? null,
      customer_invoice: quote?.customer_invoice ?? null, terms_hash: quote ? termsHash(actor,sub,quote) : null
    };
  }

  function setEnrollment(actor, sub, body) {
    if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.enabled !== 'boolean')
      fail(400, 'Choose whether to enable automatic recharge.');
    const allowed = ['enabled', 'revision',body.enabled?'months':'cancel_months'];
    if (body.enabled) allowed.push('add_months','confirm_amount_cents', 'currency', 'reseller_id', 'plan_id', 'expected_valid_until', 'terms_hash', 'mode');
    if (Object.keys(body).some(field => !allowed.includes(field))) fail(400, 'Unsupported automatic recharge field.');
    const row = enrollment(sub.id);
    if (body.revision !== (row?.revision ?? 0)) fail(409, 'Recharge settings changed. Reload the subscriber.');
    if (!body.enabled) {
      if (row?.enabled) {
        const stored=schedule(sub.id),dates=stored?JSON.parse(stored.dates):[null];
        const count=body.cancel_months===undefined?dates.length:body.cancel_months;
        if(!Number.isSafeInteger(count)||count<1||count>dates.length)fail(400,'Choose how many remaining renewals to cancel.');
        if(count<dates.length){
          saveSchedule(sub.id,dates.slice(0,-count),stored.agreement,stored.waiting);
          run('UPDATE auto_recharge SET revision=revision+1,updated_at=? WHERE subscriber_id=?',iso(),sub.id);
          audit(actor,'Scheduled renewals reduced',sub.id+', cancelled '+count+', remaining '+(dates.length-count),sub.reseller_id);
          return review(actor,sub);
        }
        run(`UPDATE auto_recharge SET enabled=0,next_at=NULL,revision=revision+1,
          last_status='disabled',updated_at=? WHERE subscriber_id=?`, iso(), sub.id);
        audit(actor, 'Automatic recharge disabled', sub.id, sub.reseller_id);
      }
      return review(actor, sub);
    }
    const state = review(actor, sub);
    if (!state.eligible) fail(409, state.unavailable_reason);
    if(Object.hasOwn(body,'add_months')){
      if(!state.can_extend)fail(409,'This schedule cannot be extended. Check the monthly terms and remaining count.');
      const n=body.add_months;
      if(!Number.isSafeInteger(n)||n<1||n+state.remaining>120||Object.hasOwn(body,'months')||body.mode!==undefined)
        fail(400,'Choose 1 to '+(120-state.remaining)+' additional months.');
      if(body.confirm_amount_cents!==row.amount_cents||body.currency!==row.currency||body.terms_hash!==state.terms_hash||
        body.expected_valid_until!==row.expected_valid_until||body.reseller_id!==row.reseller_id||body.plan_id!==row.plan_id)
        fail(409,'Review the current schedule before adding months.');
      const stored=schedule(sub.id),quote=quoteRenewal(actor,sub.id);
      const signature=agreement({id:row.authorized_by},sub,quote);
      if(stored&&stored.agreement!==signature)fail(409,'The approved renewal terms changed.');
      const dates=project(sub.valid_until,quote.billing_terms,state.remaining+n);
      saveSchedule(sub.id,dates,signature,stored?.waiting??0);
      run('UPDATE auto_recharge SET revision=revision+1,updated_at=? WHERE subscriber_id=?',iso(),sub.id);
      audit(actor,'Scheduled renewals extended',sub.id+', added '+n+', remaining '+dates.length+', monthly '+row.amount_cents+' '+row.currency+' cents',sub.reseller_id);
      return review(actor,sub);
    }
    if (state.enabled) fail(409,'Use Add months to extend the existing schedule.');
    if (body.mode !== undefined && body.mode !== 'once') fail(400, 'Select a single recharge.');
    if (body.reseller_id !== state.reseller_id || body.plan_id !== state.plan_id || body.currency !== state.currency ||
        body.confirm_amount_cents !== state.amount_cents || body.expected_valid_until !== state.valid_until ||
        body.terms_hash !== state.terms_hash) fail(409, 'Review the current renewal terms before enabling recharge.');
    const count=body.months===undefined?1:body.months;
    if(!Number.isSafeInteger(count)||count<1||count>120)fail(400,'Choose 1 to 120 renewals.');
    const approved=quoteRenewal(actor,sub.id);
    if(count>1&&(approved.billing_terms.unit!=='month'||approved.billing_terms.count!==1||
      (approved.billing_terms.service_price_cents??approved.amount_cents)!==approved.amount_cents))
      fail(409,'Multiple months require a full monthly renewal price.');
    const dates=project(sub.valid_until,approved.billing_terms,count);
    run(`INSERT INTO auto_recharge(subscriber_id,reseller_id,plan_id,authorized_by,enabled,mode,
      amount_cents,currency,terms_hash,expected_valid_until,next_at,revision,last_status,updated_at)
      VALUES(?,?,?,?,1,'once',?,?,?,?,?,1,'scheduled',?)
      ON CONFLICT(subscriber_id) DO UPDATE SET reseller_id=excluded.reseller_id,plan_id=excluded.plan_id,
      authorized_by=excluded.authorized_by,enabled=1,mode=excluded.mode,amount_cents=excluded.amount_cents,
      currency=excluded.currency,terms_hash=excluded.terms_hash,expected_valid_until=excluded.expected_valid_until,
      next_at=excluded.next_at,revision=auto_recharge.revision+1,last_status='scheduled',
      last_invoice_id=NULL,updated_at=excluded.updated_at`, sub.id,sub.reseller_id,sub.plan_id,actor.id,
      state.amount_cents,state.currency,state.terms_hash,sub.valid_until,sub.valid_until,iso());
    saveSchedule(sub.id,dates,agreement(actor,sub,approved));
    audit(actor, 'Automatic recharge scheduled', `${sub.id}, ${count} renewals, ${state.amount_cents} ${state.currency} cents at ${sub.valid_until}`, sub.reseller_id);
    return review(actor, sub);
  }

  function handle({actor, method, path, body = {}, query = {}}) {
    const match = typeof path === 'string' && path.match(/^\/users\/([^/]+)\/auto-recharge$/);
    if (!match) return;
    if (!idPattern.test(match[1])) fail(400, 'Invalid subscriber ID.');
    if (query instanceof URLSearchParams ? query.size : Object.keys(query).length) fail(400, 'Unsupported recharge query.');
    if (!['GET', 'PUT'].includes(method)) fail(405, 'Use GET or PUT for automatic recharge.');
    return tx(() => {
      const op = currentActor(actor);
      const sub = user(op, match[1]);
      return { data: method === 'GET' ? previewDates(review(op, sub)) : setEnrollment(op, sub, body) };
    });
  }

  // A successful early manual purchase supersedes the approved expiry. The
  // scheduled path clears its own flag first within the same transaction.
  function observeRenewal(subscriberId, validUntil) {
    run(`UPDATE auto_recharge SET enabled=0,next_at=NULL,last_status='superseded',
      revision=revision+1,updated_at=? WHERE subscriber_id=? AND enabled=1 AND expected_valid_until<>?`,
    iso(),subscriberId,validUntil);
  }

  function processDue(row) {
    const actor = operator(row.authorized_by);
    if (!actor) return 'failed_operator';
    if (!policyEnabled()) return 'failed_policy';
    const sub = user(actor,row.subscriber_id);
    if (sub.valid_until !== row.expected_valid_until || sub.reseller_id !== row.reseller_id ||
        sub.plan_id !== row.plan_id) return 'failed_changed';
    if (unavailable(sub)) return 'failed_inactive';
    if (get('SELECT 1 FROM auto_recharge_receipts WHERE subscriber_id=? AND previous_expiry=?', sub.id, sub.valid_until))
      return 'superseded';
    const quote = quoteRenewal(actor,sub.id);
    const stored=schedule(sub.id);
    const delayed=row.last_status==='waiting_funds'&&stored?.agreement&&
      agreement(actor,sub,quote)===stored.agreement&&quote.amount_cents<=row.amount_cents;
    if (quote.payment_mode !== 'reseller_wallet' || quote.pending_invoice_id ||
        quote.currency !== row.currency || (!delayed && (quote.amount_cents !== row.amount_cents ||
        termsHash(actor,sub,quote) !== row.terms_hash))) return 'failed_terms';
    if (!quote.can_purchase) {
      saveSchedule(sub.id,project(sub.valid_until,quote.billing_terms,stored?JSON.parse(stored.dates).length:1),
        stored?.agreement??agreement(actor,sub,quote),1);
      run("UPDATE auto_recharge SET last_status='waiting_funds',revision=revision+1,updated_at=? WHERE subscriber_id=?",iso(),sub.id);
      audit(actor,'Scheduled renewal awaiting funds',sub.id,sub.reseller_id);
      return 'waiting_funds';
    }

    // The existing renewal path makes the wallet debit, payment, optional
    // customer invoice and reseller postings under this same write lock.
    const requestId = randomUUID();
    run('UPDATE auto_recharge SET enabled=0,next_at=NULL WHERE subscriber_id=?',sub.id);
    const invoice = renewUser(actor,sub.id,{ request_id:requestId, quote_token:quote.quote_token,
      expected_valid_until:sub.valid_until });
    const updated = get('SELECT valid_until FROM subscribers WHERE id=?',sub.id);
    if (invoice?.status !== 'paid' || invoice.purchase?.payment_mode !== 'reseller_wallet' ||
        invoice.subscriber_id !== sub.id || invoice.amount_cents !== quote.amount_cents ||
        invoice.currency !== row.currency || !(Date.parse(updated.valid_until)>now()))
      fail(409, 'The scheduled purchase could not be confirmed.');
    run(`INSERT INTO auto_recharge_receipts(invoice_id,subscriber_id,previous_expiry,new_expiry,
      authorized_by,request_id,created_at) VALUES(?,?,?,?,?,?,?)`,
    invoice.id,sub.id,sub.valid_until,updated.valid_until,actor.id,requestId,iso());
    run(`UPDATE auto_recharge SET last_status='paid',last_invoice_id=?,revision=revision+1,
      updated_at=? WHERE subscriber_id=?`,invoice.id,iso(),sub.id);
    const remaining=stored?JSON.parse(stored.dates).length-1:0;
    if(remaining>0){
      const nextSub=user(actor,sub.id),next=quoteRenewal(actor,sub.id);
      if(next.amount_cents!==row.amount_cents||next.currency!==row.currency||agreement(actor,nextSub,next)!==stored.agreement)
        fail(409,'The remaining renewal terms changed.');
      saveSchedule(sub.id,project(updated.valid_until,next.billing_terms,remaining),stored.agreement);
      run(`UPDATE auto_recharge SET enabled=1,next_at=?,expected_valid_until=?,terms_hash=?,last_status='scheduled'
        WHERE subscriber_id=?`,updated.valid_until,updated.valid_until,termsHash(actor,nextSub,next),sub.id);
    }
    audit(actor, 'Automatic recharge paid', `${sub.id}, invoice ${invoice.id}`, sub.reseller_id);
    return 'paid';
  }

  function tick({limit=32}={}) {
    if (!Number.isSafeInteger(limit) || limit<1 || limit>100) fail(400,'Choose a recharge batch size between 1 and 100.');
    const due = all(`SELECT subscriber_id,revision FROM auto_recharge WHERE enabled=1 AND next_at<=?
      AND NOT EXISTS(SELECT 1 FROM recharge_schedule s WHERE s.subscriber_id=auto_recharge.subscriber_id AND s.waiting=1)
      ORDER BY next_at,subscriber_id LIMIT ?`,iso(),limit+1);
    const result = {checked:0,paid:0,stopped:0,more:due.length>limit};
    for (const item of due.slice(0,limit)) {
      const status = tx(() => {
        const row = enrollment(item.subscriber_id);
        if (!row?.enabled || item.revision!==row.revision || row.next_at>iso()) return null;
        // A failed attempt rolls back every purchase effect. The enclosing
        // transaction then records the failure and prevents automatic retries.
        let outcome;
        try { outcome = tx(() => processDue(row)); }
        catch { outcome = 'failed_renewal'; }
        if (outcome !== 'paid' && outcome !== 'waiting_funds') {
          run(`UPDATE auto_recharge SET enabled=0,next_at=NULL,last_status=?,revision=revision+1,
            updated_at=? WHERE subscriber_id=?`,outcome,iso(),row.subscriber_id);
          audit({id:row.authorized_by},'Automatic recharge stopped',`${row.subscriber_id}, ${outcome}`,row.reseller_id);
        }
        return outcome;
      });
      if (status) { result.checked++; if(status==='waiting_funds')result.waiting=(result.waiting??0)+1;else result[status==='paid'?'paid':'stopped']++; }
    }
    return result;
  }

  return { handle, tick, observeRenewal };
}
