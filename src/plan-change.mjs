import { createHmac, timingSafeEqual } from 'node:crypto';
import { serviceInvoiceAmount, snapshotBillingTerms } from './billing-term.mjs';

// Store the decision separately from the service sale and the customer's
// original invoice. A positive wallet line also references the service
// invoice so that a later manual refund sees the amount already returned.
export const PLAN_CHANGE_SCHEMA = `
CREATE TABLE IF NOT EXISTS plan_changes(
 seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE,
 subscriber_id TEXT NOT NULL REFERENCES subscribers(id),reseller_id TEXT REFERENCES resellers(id),
 operator_id TEXT NOT NULL REFERENCES operators(id),request_id TEXT NOT NULL,
 from_plan_id TEXT NOT NULL REFERENCES plans(id),to_plan_id TEXT NOT NULL REFERENCES plans(id),
 valid_until TEXT NOT NULL,currency TEXT NOT NULL CHECK(length(currency)=3),
 credit_cents INTEGER NOT NULL CHECK(credit_cents>=0),
 debit_cents INTEGER NOT NULL CHECK(debit_cents>=0),
 reason TEXT NOT NULL,details_json TEXT NOT NULL CHECK(json_valid(details_json)),created_at TEXT NOT NULL,
 UNIQUE(operator_id,request_id),CHECK(from_plan_id<>to_plan_id),CHECK(credit_cents=0 OR debit_cents=0)
) STRICT;
CREATE INDEX IF NOT EXISTS plan_changes_user ON plan_changes(subscriber_id,seq);
CREATE TRIGGER IF NOT EXISTS plan_changes_no_update BEFORE UPDATE ON plan_changes BEGIN SELECT RAISE(ABORT,'Service changes are immutable'); END;
CREATE TRIGGER IF NOT EXISTS plan_changes_no_delete BEFORE DELETE ON plan_changes BEGIN SELECT RAISE(ABORT,'Service changes are immutable'); END;
`;

const TTL=300000;
const MAX_BALANCE=9000000000000;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
function localDaysUntil(time,terms) {
  const format=new Intl.DateTimeFormat('en-GB',{timeZone:terms.timezone,year:'numeric',month:'2-digit',day:'2-digit'});
  const date=value=>{
    const p=Object.fromEntries(format.formatToParts(value).filter(part=>part.type!=='literal').map(part=>[part.type,Number(part.value)]));
    return Date.UTC(p.year,p.month-1,p.day);
  };
  return (date(Date.parse(terms.period_end))-date(time))/86400000;
}
function fields(value,allowed) {
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(name=>!allowed.includes(name)))
    throw Object.assign(new Error('Unsupported service change field'),{status:400});
}

// A quote is specific to the operator, original payer and paid terms.
// Confirming it always rereads the financial and subscriber state under
// the same write lock as the wallet entry, receipt and policy update.
export function createPlanChanges(ctx) {
  const {get,all,run,tx,fail,audit,service,randomId,iso,plan,assertSale,validatePolicies}=ctx;
  if(typeof ctx.operationKey!=='string'||!/^[0-9a-f]{64}$/i.test(ctx.operationKey))
    throw new Error('Service change operation key is missing or invalid');
  const key=Buffer.from(ctx.operationKey,'hex');
  const mac=(domain,content)=>createHmac('sha256',key).update('nexus-plan-change-v1/'+domain+'/')
    .update(JSON.stringify(content)).digest('hex');
  const now=ctx.now??(()=>Date.now());
  function scoped(actor,subscriberId) {
    const op=get("SELECT id,role,reseller_id FROM operators WHERE id=? AND status='active'",actor?.id??null);
    if(!op||!['admin','reseller'].includes(op.role)||op.role!==actor.role||op.reseller_id!==actor.reseller_id||
      actor.read_only||get('SELECT operator_id FROM reference_operator_access WHERE operator_id=?',op.id))
      fail(403,'This operator cannot change a paid service');
    const sub=get(`SELECT id,plan_id,reseller_id,status,valid_until FROM subscribers WHERE id=?${op.role==='admin'?'':' AND reseller_id=?'}`,
      subscriberId,...(op.role==='admin'?[]:[op.reseller_id]));
    if(!sub)fail(404,'Subscriber not found');
    if(sub.reseller_id&&!get(`SELECT r.id FROM resellers r LEFT JOIN reference_reseller_profiles p ON p.reseller_id=r.id
        WHERE r.id=? AND r.status='active' AND p.deleted_at IS NULL`,sub.reseller_id))fail(409,'The reseller account is unavailable');
    return sub;
  }
  function token(state,issuedAt) {
    return issuedAt+'.'+mac('quote',[issuedAt,state]);
  }
  function verify(value,state) {
    if(typeof value!=='string'||!/^[1-9]\d{12}\.[a-f0-9]{64}$/.test(value))fail(428,'Review a current service change quote');
    const issuedAt=Number(value.slice(0,13)),age=now()-issuedAt;
    if(age<0||age>TTL||!timingSafeEqual(Buffer.from(value),Buffer.from(token(state,issuedAt))))
      fail(409,'Service change terms changed or expired. Review a fresh quote.');
  }
  function settings(name) {
    const row=get('SELECT payload_json FROM reference_settings WHERE section=?',name);
    return row?JSON.parse(row.payload_json):{};
  }
  function creditHistory(invoice,wallet) {
    const prior=get('SELECT COALESCE(SUM(amount_cents),0) n FROM reference_refunds WHERE invoice_id=?',invoice.id);
    const other=get(`SELECT COALESCE(SUM(e.amount_cents),0) n FROM reference_wallet_entries e
      WHERE e.invoice_id=? AND e.amount_cents>0 AND NOT EXISTS(SELECT 1 FROM reference_refunds r WHERE r.wallet_entry_id=e.id)`,invoice.id);
    // A later downgrade may also return a portion of previously paid
    // upgrades. Require the actual debit and its immutable receipt, tied to
    // this invoice and payer. Other negative wallet entries never add value.
    const upgrades=get(`SELECT COALESCE(SUM(c.debit_cents),0) n FROM plan_changes c
      JOIN reference_wallet_entries e ON e.id=json_extract(c.details_json,'$.wallet_entry_id')
      WHERE e.invoice_id=? AND e.account_id=? AND e.type='plan_change_debit' AND e.operation_id='plan-change:'||c.id
        AND c.reseller_id=? AND c.subscriber_id=? AND c.currency=? AND c.debit_cents>0
        AND e.amount_cents=-c.debit_cents AND json_extract(c.details_json,'$.invoice_id')=e.invoice_id`,
      invoice.id,wallet.id,wallet.owner_id,invoice.subscriber_id,invoice.currency).n;
    const amount=prior.n+other.n,paid=invoice.amount_cents+upgrades;
    if(!Number.isSafeInteger(amount)||!Number.isSafeInteger(paid)||amount<0||amount>paid)fail(409,'Previously returned funds require review');
    return {returned:amount,upgrades,available:paid-amount};
  }
  function source(sub) {
    if(!sub.reseller_id)fail(409,'An active reseller-funded service is required');
    const profile=get('SELECT archived_at,settings_json FROM reference_subscriber_profiles WHERE subscriber_id=?',sub.id);
    if(sub.status!=='active'||!(Date.parse(sub.valid_until)>now())||profile?.archived_at||
       (profile&&JSON.parse(profile.settings_json).line_cancelled))fail(409,'An active paid service is required');
    if(get("SELECT 1 FROM invoices WHERE subscriber_id=? AND status='pending' AND kind IN ('service','refill')",sub.id))
      fail(409,'Resolve the pending service or refill invoice before changing the plan');
    const invoice=get(`SELECT i.*,p.id payment_id,p.amount_cents payment_cents
      FROM invoices i JOIN payments p ON p.invoice_id=i.id
      WHERE i.subscriber_id=? AND i.kind='service' AND i.status='paid' ORDER BY i.seq DESC LIMIT 1`,sub.id);
    if(!invoice||invoice.payment_cents!==invoice.amount_cents||invoice.amount_cents<=0)
      fail(409,'The original paid service invoice is unavailable');
    const terms=invoice.billing_terms_json?JSON.parse(invoice.billing_terms_json):null;
    const adjustment=get('SELECT after_expiry FROM refund_expiry_changes WHERE invoice_id=? ORDER BY refunded_cents DESC LIMIT 1',invoice.id);
    const effectiveEnd=adjustment?adjustment.after_expiry:terms?.period_end;
    if(terms?.activation_mode!=='monthly_cycle'||terms.unit!=='month'||terms.count!==1||
       effectiveEnd!==sub.valid_until||!Number.isInteger(terms.period_days)||terms.period_days<1||
       !Number.isInteger(terms.cycle_days)||terms.cycle_days<28||terms.cycle_days>31||terms.period_days>terms.cycle_days)
      fail(409,'A single paid monthly cycle with a verified expiry is required');
    const debits=all(`SELECT a.id,a.currency,a.owner_kind,a.owner_id,a.revision,e.amount_cents,e.id entry_id
      FROM reference_wallet_entries e JOIN reference_wallet_accounts a ON a.id=e.account_id
      WHERE e.invoice_id=? AND e.type='invoice_payment'`,invoice.id);
    const wallet=debits[0];
    if(debits.length!==1||wallet.owner_kind!=='reseller'||wallet.owner_id!==sub.reseller_id||
       wallet.currency!==invoice.currency||wallet.amount_cents!==-invoice.amount_cents)
      fail(409,'The invoice was not paid by the currently assigned reseller wallet');
    const previous=get(`SELECT id,to_plan_id,reseller_id,details_json FROM plan_changes
      WHERE subscriber_id=? AND valid_until=? ORDER BY seq DESC LIMIT 1`,sub.id,sub.valid_until);
    const details=previous?JSON.parse(previous.details_json):null;
    if(previous?(previous.to_plan_id!==sub.plan_id||previous.reseller_id!==sub.reseller_id||details.invoice_id!==invoice.id)
      :invoice.plan_id!==sub.plan_id)fail(409,'The paid period does not match the current service');
    let price=details?.to_price_cents;
    if(!previous){
      // Legacy invoices may lack a full-price snapshot. Only use today's
      // assignment if it reproduces the actual historical payment exactly.
      price=terms.service_price_cents??assertSale(sub.reseller_id,sub.plan_id).price_cents;
      if(serviceInvoiceAmount(price,terms)!==invoice.amount_cents)fail(409,'The original full-period price cannot be verified');
    }
    return {invoice,terms,wallet,price,previous_id:previous?.id??null};
  }
  function calculate(actor,sub,targetId) {
    if(typeof targetId!=='string'||!/^[-A-Za-z0-9_]{1,128}$/.test(targetId))fail(400,'Choose a valid target plan');
    if(targetId===sub.plan_id)fail(409,'Choose a different service');
    const {invoice,terms,wallet,price,previous_id}=source(sub);
    const current=plan(sub.plan_id),target=plan(targetId);
    const sale=assertSale(sub.reseller_id,target.id,{creating:true,exclude_id:sub.id});
    if(sale.currency!==invoice.currency)fail(409,'Changing service across currencies is unsupported');
    const time=now(),cycle=service.invoiceCycleSettings();
    const next=snapshotBillingTerms(target,ctx.timezone,cycle,time);
    if(next.activation_mode!=='monthly_cycle'||next.count!==1||next.period_end!==terms.period_end||
       next.cycle_days!==terms.cycle_days||next.timezone!==terms.timezone||
       next.anchor_day!==terms.anchor_day||next.expiry_time!==terms.expiry_time)
      fail(409,'The plans must share the current billing cycle. Future prepaid terms require review.');
    const policies=settings('user-policies'),fees=settings('fees');
    if(policies.disallow_monthly_to_monthly)fail(409,'Changing between monthly services is disabled');
    const delta=sale.price_cents-price,direction=delta<0?'downgrade':delta>0?'upgrade':'same_price';
    if(delta<0&&policies.allow_downgrade!==true)fail(409,'Plan downgrades are disabled');
    const fee=delta<0?fees.downgrade_fee_cents??0:delta>0?fees.upgrade_fee_cents??0:0;
    if(fee!==0)fail(409,'Changes with a nonzero service fee require manual review');
    // Only the local dates matter, even before noon or across a DST change.
    // The source excludes the change date from downgrade credits.
    const days=localDaysUntil(time,{...terms,period_end:sub.valid_until});
    const remaining=Math.max(0,Math.min(terms.period_days,days-(delta<0?1:0)));
    const adjustment=Math.floor((Math.abs(delta)*remaining+Math.floor(terms.cycle_days/2))/terms.cycle_days);
    const credit=delta<0&&!policies.allow_downgrade_no_refund?adjustment:0,debit=delta>0?adjustment:0;
    const prior=creditHistory(invoice,wallet);
    if(credit>prior.available)fail(409,'Downgrade credit '+(credit/100).toFixed(2)+' '+invoice.currency+' exceeds the remaining refundable balance of '+(prior.available/100).toFixed(2)+' '+invoice.currency+'. Previously returned '+(prior.returned/100).toFixed(2)+' '+invoice.currency+'. No change was made.');
    const balance=get('SELECT COALESCE(SUM(amount_cents),0) n FROM reference_wallet_entries WHERE account_id=?',wallet.id).n;
    const after=balance+credit-debit;
    if(!Number.isSafeInteger(balance)||!Number.isSafeInteger(after)||after>MAX_BALANCE)fail(409,'The wallet balance requires review');
    const schedule=get('SELECT revision FROM auto_recharge WHERE subscriber_id=? AND enabled=1',sub.id);
    const quote={subscriber_id:sub.id,reseller_id:sub.reseller_id,invoice_id:invoice.id,plan_id:target.id,from_plan_id:current.id,
      from_plan_name:current.name,to_plan_name:target.name,direction,currency:invoice.currency,from_price_cents:price,
      to_price_cents:sale.price_cents,remaining_days:remaining,cycle_days:terms.cycle_days,credit_cents:credit,debit_cents:debit,
      fee_cents:fee,wallet_before_cents:balance,wallet_after_cents:after,valid_until:sub.valid_until,can_apply:!debit||after>=0,
      cancels_auto_recharge:!!schedule};
    const commission=ctx.commissionPreview?.({actor,sub,invoice,...quote,to_plan_id:target.id});
    if(commission){
      if(typeof commission.then==='function')throw new Error('Commission preview must be synchronous');
      quote.parent_commission=commission;
      if(commission.can_apply===false)quote.can_apply=false;
    }
    const state={quote,actor_id:actor.id,role:actor.role,account_id:wallet.id,revision:wallet.revision,original_debit:wallet.entry_id,
      payment_id:invoice.payment_id,paid_cents:invoice.amount_cents,already_returned_cents:prior.returned,paid_upgrade_cents:prior.upgrades,previous_id,
      from_revision:current.edit_revision,to_revision:target.edit_revision,rule:sale.rule,refund_disabled:!!policies.allow_downgrade_no_refund,
      schedule_revision:schedule?.revision??null};
    return {state,invoice};
  }
  function quote(actor,id,body) {
    fields(body,['plan_id']);
    const issued=now(),{state}=calculate(actor,scoped(actor,id),body.plan_id);
    return {...state.quote,quote_token:token(state,issued),expires_at:iso(issued+TTL)};
  }
  function confirm(actor,id,body) {
    fields(body,['plan_id','request_id','quote_token','reason','confirm_credit_cents','confirm_debit_cents']);
    if(typeof body.request_id!=='string'||!UUID.test(body.request_id))fail(400,'Use a lowercase UUID request ID');
    if(typeof body.reason!=='string'||body.reason.trim().length<3||body.reason.length>500||/[\u0000-\u001f\u007f]/.test(body.reason))
      fail(400,'Enter a service change reason of 3 to 500 characters');
    if(![body.confirm_credit_cents,body.confirm_debit_cents].every(n=>Number.isSafeInteger(n)&&n>=0))
      fail(400,'Confirm the exact credit and debit in cents');
    return tx(()=>{
      const sub=scoped(actor,id),requestId=body.request_id;
      const hash=mac('confirmation',[actor.id,id,body.plan_id,requestId,body.quote_token,body.reason,body.confirm_credit_cents,body.confirm_debit_cents]);
      const prior=get('SELECT action,payload_hash,result_json FROM reference_operations WHERE operator_id=? AND request_id=?',actor.id,requestId);
      if(prior){
        if(prior.action!=='plan-change'||prior.payload_hash!==hash)fail(409,'This request ID has already been used');
        return JSON.parse(prior.result_json);
      }
      const {state,invoice}=calculate(actor,sub,body.plan_id),q=state.quote;
      verify(body.quote_token,state);
      if(body.confirm_credit_cents!==q.credit_cents||body.confirm_debit_cents!==q.debit_cents)fail(409,'Confirm the quoted wallet amounts');
      if(!q.can_apply)fail(409,'Insufficient available prepaid balance for this change');
      const changeId=randomId(),time=iso(now()),delta=q.credit_cents-q.debit_cents,entryId=delta?randomId():null;
      if(delta){
        run(`INSERT INTO reference_wallet_entries(id,account_id,amount_cents,balance_after_cents,type,operation_id,invoice_id,note,operator_id,created_at)
          VALUES(?,?,?,?,?,?,?,?,?,?)`,entryId,state.account_id,delta,q.wallet_after_cents,
          delta>0?'plan_change_credit':'plan_change_debit','plan-change:'+changeId,q.invoice_id,
          `${q.from_plan_name} to ${q.to_plan_name} · ${q.remaining_days}/${q.cycle_days} days`,actor.id,time);
        run('UPDATE reference_wallet_accounts SET revision=revision+1 WHERE id=?',state.account_id);
      }
      if(q.cancels_auto_recharge){
        run(`UPDATE auto_recharge SET enabled=0,next_at=NULL,revision=revision+1,last_status='disabled',updated_at=?
          WHERE subscriber_id=? AND enabled=1`,time,id);
        audit(actor,'Automatic recharge disabled',`${id} · Service change ${changeId}`,sub.reseller_id);
      }
      run('UPDATE subscribers SET plan_id=? WHERE id=?',q.plan_id,id);
      ctx.disconnectForPlanChange(id);
      run('UPDATE reference_subscriber_profiles SET revision=revision+1,updated_at=? WHERE subscriber_id=?',time,id);
      validatePolicies();
      service.reconcile([id]);
      const receipt={...q,id:changeId,status:'applied',wallet_entry_id:entryId,created_at:time,policy_delivery_confirmed:false};
      run(`INSERT INTO plan_changes(id,subscriber_id,reseller_id,operator_id,request_id,from_plan_id,to_plan_id,
        valid_until,currency,credit_cents,debit_cents,reason,details_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        changeId,id,sub.reseller_id,actor.id,requestId,q.from_plan_id,q.plan_id,q.valid_until,q.currency,
        q.credit_cents,q.debit_cents,body.reason.trim(),JSON.stringify({...receipt,original_payment_id:state.payment_id,
          original_debit_id:state.original_debit,previous_change_id:state.previous_id,original_amount_cents:state.paid_cents,
          previously_returned_cents:state.already_returned_cents,paid_upgrade_cents:state.paid_upgrade_cents}),time);
      const commission=ctx.commissionChange?.({actor,sub,invoice,change_id:changeId,request_id:requestId,
        subscriber_id:id,reseller_id:sub.reseller_id,invoice_id:q.invoice_id,from_plan_id:q.from_plan_id,to_plan_id:q.plan_id,
        from_price_cents:q.from_price_cents,to_price_cents:q.to_price_cents,remaining_days:q.remaining_days,cycle_days:q.cycle_days,
        credit_cents:q.credit_cents,debit_cents:q.debit_cents,fee_cents:q.fee_cents,currency:q.currency,direction:q.direction,
        valid_until:q.valid_until,wallet_entry_id:entryId,created_at:time});
      if(commission&&typeof commission.then==='function')throw new Error('Commission changes must use the service change transaction');
      const summary=`${q.from_plan_name} to ${q.to_plan_name} · ${delta} ${q.currency} cents`;
      run('INSERT INTO reference_user_events VALUES(?,?,?,?,?,?,?,?)',randomId(),id,sub.reseller_id,actor.id,'plan_change',
        summary,JSON.stringify({change_id:changeId,from_plan_id:q.from_plan_id,to_plan_id:q.plan_id,credit_cents:q.credit_cents,
          debit_cents:q.debit_cents,currency:q.currency,valid_until:q.valid_until}),time);
      audit(actor,'Service changed',`${changeId} · ${summary} · ${body.reason.trim()}`,sub.reseller_id);
      run('INSERT INTO reference_operations VALUES(?,?,?,?,?,?)',actor.id,requestId,'plan-change',hash,JSON.stringify(receipt),time);
      return receipt;
    });
  }
  function handle({actor,method,path,body={},query={}}){
    const match=typeof path==='string'&&path.match(/^\/users\/([A-Za-z0-9_-]{1,128})\/(plan-change-quote|plan-change)$/);
    if(!match)return undefined;
    if(method!=='POST')fail(405,'Use POST for service changes');
    fields(query,[]);
    return {data:(match[2]==='plan-change-quote'?quote:confirm)(actor,match[1],body)};
  }
  return {quote,confirm,handle};
}
