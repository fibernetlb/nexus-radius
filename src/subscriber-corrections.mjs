import { serviceInvoiceAmount, snapshotBillingTerms } from './billing-term.mjs';
import { retailTerms, retailEnabled } from './retail-invoices.mjs';
import { separateCustomerPrice } from './reference-purchases.mjs';

// The single-user editor saves directly. Keep already-open editors on their
// original review protocol, including when a token is missing or malformed.
export function subscriberCorrections(ctx,{get,run,fail,keys,text,ownPrice,operationDigest}){
  const {service,audit}=ctx;
  function prepare(actor,sub,p,data){
    if(!Object.hasOwn(data,'admin_correction'))return null;
    if(actor.read_only||!ctx.hasGrant?.(actor,'manage_subscriber_corrections')&&
      !get("SELECT 1 FROM operators WHERE id=? AND role='admin' AND status='active'",actor.id))
      fail(403,'Only full administrators may correct service records');
    const change=data.admin_correction;
    keys(change,['expected_reseller_id','expected_valid_until','expected_plan_id',
      'reseller_id','valid_until','restore_line','reason','preview','review_token']);
    if(change.expected_reseller_id!==sub.reseller_id||change.expected_valid_until!==sub.valid_until||
      change.expected_plan_id!==sub.plan_id)fail(409,'The service, reseller or expiry changed. Reload this subscriber.');
    const legacy=['preview','review_token','reason'].some(key=>Object.hasOwn(change,key));
    let reason;
    if(legacy){
      if(change.preview!==true&&change.preview!==false)fail(400,'Review the correction before saving');
      if(change.preview===true&&Object.hasOwn(change,'review_token'))fail(400,'Request a fresh review');
      reason=text(change.reason,'Correction reason',300);
      if(reason.length<3)fail(400,'Enter a correction reason of at least three characters');
    }
    const target={...sub};
    const changingPlan=Object.hasOwn(data,'plan_id')&&data.plan_id!==sub.plan_id;
    if(changingPlan){
      if(legacy)fail(409,'Save the plan change separately before making a correction.');
      // Use the original expiry, even if the same request clears it.
      if(sub.valid_until&&Date.parse(sub.valid_until)>Date.now()&&!Object.hasOwn(data,'profile_plan'))
        fail(409,'Reload the subscriber to change the current paid plan.');
      target.plan_id=text(data.plan_id,'Service plan',128);
    }
    if(Object.hasOwn(change,'valid_until')){
      const value=change.valid_until;
      if(value!==null&&(typeof value!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)||
          !Number.isFinite(Date.parse(value))||new Date(value).toISOString()!==value||value<'1900'||value>='9999'))
        fail(400,'Choose a valid expiry date and time.');
      target.valid_until=value;
    }
    if(Object.hasOwn(change,'reseller_id')){
      target.reseller_id=change.reseller_id===null?null:text(change.reseller_id,'Reseller ID',128);
    }
    const moving=target.reseller_id!==sub.reseller_id,dating=target.valid_until!==sub.valid_until;
    const restore=change.restore_line===true;
    if(Object.hasOwn(change,'restore_line')&&(!restore||!p.settings.line_cancelled))
      fail(409,'Only a cancelled line can be restored');
    if(!moving&&!dating&&!restore)fail(400,'Choose an expiry, reseller or line correction');
    if(restore)target.status='suspended';
    // A plan switch cancels its old scheduled renewal in updateSubscriber.
    if(!changingPlan&&(dating||moving)&&get('SELECT 1 FROM auto_recharge WHERE subscriber_id=? AND enabled=1',sub.id))
      fail(409,'Cancel the scheduled renewal before changing the reseller or expiry.');
    if(moving){
      if(target.reseller_id&&!get(`SELECT 1 FROM resellers r LEFT JOIN reference_reseller_profiles p ON p.reseller_id=r.id
        WHERE r.id=? AND r.status='active' AND p.deleted_at IS NULL`,target.reseller_id))
        fail(400,'Choose an active reseller.');
      // Native service invoice and wallet visibility follows current ownership.
      // A reassignment must not transfer another reseller's financial history.
      if(get("SELECT 1 FROM invoices WHERE subscriber_id=? AND (status<>'pending' OR kind<>'service') LIMIT 1",sub.id)||
        get(`SELECT 1 FROM reference_wallet_accounts a JOIN reference_wallet_entries e ON e.account_id=a.id
          WHERE a.owner_kind='subscriber' AND a.owner_id=? LIMIT 1`,sub.id))
        fail(409,'This user has invoice or wallet history tied to the current reseller. Ownership cannot change.');
      if(get("SELECT 1 FROM reference_line_requests WHERE subscriber_id=? AND status='pending'",sub.id))
        fail(409,'Resolve the pending cancellation request before changing the reseller.');
      if(p.customer_id&&!Object.hasOwn(data,'customer_id'))
        fail(409,'Unlink this customer or select one belonging to the new reseller.');
    }
    if(moving||changingPlan)ctx.assertSale(target.reseller_id,target.plan_id,{creating:true,exclude_id:sub.id});
    return {change,target,moving,dating,changingPlan,restore,legacy,reason};
  }

  function review(actor,sub,p,correction,settings,customerId){
    const {change,target,moving,dating,changingPlan,restore,legacy,reason}=correction;
    if(restore)settings.line_cancelled=false;
    if(moving&&settings.own_price&&separateCustomerPrice(service,sub.reseller_id)!==separateCustomerPrice(service,target.reseller_id))
      fail(409,'Turn off the custom price before switching between direct and separate customer billing.');
    if(moving&&settings.discount_percent&&!retailEnabled(service,target.reseller_id))
      fail(409,'Remove the customer discount before switching to an account without separate customer billing.');
    const pending=(moving||dating||changingPlan)?get("SELECT id,seq,amount_cents,currency,billing_terms_json FROM invoices WHERE subscriber_id=? AND status='pending' AND kind='service'",sub.id):null;
    let invoice=null,terms=null;
    if(pending){
      const plan=ctx.plan(target.plan_id);
      const effective=ownPrice(target,ctx.assertSale(target.reseller_id,target.plan_id),settings);
      const base=Math.max(Date.now(),Date.parse(target.valid_until)||0);
      terms=retailTerms(service,target,plan,snapshotBillingTerms(plan,ctx.timezone,service.invoiceCycleSettings(),base),settings);
      if(target.reseller_id&&terms.activation_mode==='monthly_cycle')terms.service_price_cents=effective.price_cents;
      invoice={number:'INV-'+String(pending.seq).padStart(6,'0'),previous_cents:pending.amount_cents,previous_currency:pending.currency,
        amount_cents:serviceInvoiceAmount(effective.price_cents,terms),currency:effective.currency,
        period_end:terms.period_end??null,customer_total_cents:terms.customer_invoice?.total_cents??null};
    }
    const summary={reseller_id:target.reseller_id,valid_until:target.valid_until,restore_line:restore,invoice};
    if(legacy){
      const review_token=operationDigest({kind:'subscriber-correction',operator:actor.id,id:sub.id,revision:p.revision,
        previous:[sub.reseller_id,sub.valid_until,sub.plan_id,sub.status],summary,customerId,reason,pending,terms});
      if(change.preview)return {...summary,review_token};
      if(change.review_token!==review_token)fail(409,'The correction or invoice changed. Review it again before saving.');
    }
    run('UPDATE subscribers SET reseller_id=?,valid_until=?,status=? WHERE id=?',target.reseller_id,target.valid_until,target.status,sub.id);
    // updateSubscriber writes both the plan and its pending invoice after the
    // new ownership, expiry and price settings are available in this transaction.
    if(invoice&&!changingPlan)run(`UPDATE invoices SET amount_cents=?,currency=?,billing_terms_json=? WHERE id=? AND status='pending' AND kind='service'`,
      invoice.amount_cents,invoice.currency,JSON.stringify(terms),pending.id);
    const details={...summary,previous_reseller_id:sub.reseller_id,previous_valid_until:sub.valid_until,
      previous_plan_id:sub.plan_id,plan_id:target.plan_id,save_mode:legacy?'reviewed':'direct',...(legacy?{reason}:{})};
    audit(actor,'Subscriber service corrected',JSON.stringify({subscriber_id:sub.id,...details}));
    return null;
  }
  return {prepare,review};
}
