import {referenceElement as el, referenceButton as button, referenceDialog as dialog} from './reference-layout.js';

const failures = {
  failed_balance: 'The wallet balance and available credit did not cover the renewal.',
  failed_terms: 'The purchase terms changed.',
  failed_policy: 'Automatic recharge was disabled.',
  failed_operator: 'The authorizing operator lost access.',
  failed_changed: 'The service, reseller or expiry changed.',
  failed_inactive: 'The subscriber or reseller became ineligible.',
  failed_renewal: 'The renewal could not be completed.'
};

export async function openRecharge({base,user,request,confirmPurchase,details,message,money,date,toast,refresh,navigate}) {
  const endpoint = base+'/auto-recharge';
  const state = await request(endpoint);
  const failure = failures[state.last_status];
  async function immediate() {
    const quote = await request(base+'/renewal-quote');
    const invoice = await confirmPurchase(quote,()=>request(base+'/renew',{method:'POST',body:{
      request_id:crypto.randomUUID(),quote_token:quote.quote_token,expected_valid_until:quote.expected_valid_until??null
    }}),'renew');
    if (invoice.purchase?.payment_mode==='reseller_wallet') {
      toast('User renewed and reseller wallet debited');
      refresh();
    } else navigate('/billing?id='+encodeURIComponent(invoice.id));
  }
  if (!state.enabled && !state.eligible && !failure) return immediate();

  let d, busy = false;
  const error = el('p',{class:'rf-form-error',role:'alert',hidden:true});
  async function change(enabled) {
    if (busy) return;
    busy = true;
    error.hidden = true;
    for (const control of d.querySelectorAll('button')) control.disabled = true;
    const body = {enabled,revision:state.revision};
    if (enabled) Object.assign(body,{
      mode:'once',confirm_amount_cents:state.amount_cents,currency:state.currency,plan_id:state.plan_id,
      reseller_id:state.reseller_id,expected_valid_until:state.valid_until,terms_hash:state.terms_hash
    });
    try {
      await request(endpoint,{method:'PUT',body});
      d.close();
      toast(enabled?'One renewal scheduled for '+date(state.valid_until):'Scheduled renewal cancelled');
      refresh();
    } catch (e) {
      error.textContent = e.message;
      error.hidden = false;
      if (!d.open) toast(e.message,true);
    } finally {
      busy = false;
      for (const control of d.querySelectorAll('button')) control.disabled = false;
    }
  }
  const content = el('div',{},failure ? message('Automatic recharge stopped. '+failure+' No payment was taken.','error') : null);
  const actions = [button('Review immediate renewal',()=>{
    d.close();
    immediate().catch(e=>toast(e.message,true));
  },{variant:state.eligible||state.enabled?'secondary':'primary'})];
  if (state.enabled) {
    content.append(details({
      reseller:state.reseller_name,scheduled_for:date(state.next_at),
      approved_debit:money(state.approved_amount_cents,state.approved_currency)
    }),message('This renewal runs once. Paying for an immediate renewal cancels the schedule.'));
    if (!state.eligible) content.append(message(state.unavailable_reason,'error'));
    else if (state.terms_changed) content.append(message('The approved terms have changed. Cancel this schedule and review the new terms to keep the renewal.','error'));
    else if (!state.can_purchase) content.append(message('The reseller needs to add funds before expiry.','error'));
    actions.push(button('Cancel scheduled renewal',()=>change(false),{variant:'danger'}));
  } else if (state.eligible) {
    const format = cents=>money(cents,state.currency);
    const customer = state.customer_invoice, terms = state.billing_terms;
    content.append(details({
      reseller:state.reseller_name,debit_at:date(state.valid_until),wallet_debit:format(state.amount_cents),
      ...(terms?.period_end?{paid_through:date(terms.period_end)}:{term:terms.count+' '+terms.unit}),
      wallet_today:format(state.wallet_before_cents),estimated_balance:format(state.wallet_after_cents),
      credit_limit:format(state.credit_limit_cents),
      ...(state.credit_draw_cents ? {estimated_credit_used:format(state.credit_draw_cents)} : {}),
      ...(customer ? {customer_invoice:money(customer.total_cents,customer.currency),due_in_days:customer.due_days} : {})
    }),message('Schedule one wallet debit at expiry. No funds are reserved today. The renewal stops if the price or terms change, or if funds and available credit fall short.'));
    if (!state.can_purchase) content.append(message('The reseller needs to add funds before expiry.','error'));
    actions.push(button('Schedule once',()=>change(true),{variant:'primary'}));
  }
  content.append(error);
  d = dialog('Renew '+user.username,content,{actions,onClose:()=>d.remove()});
  d.addEventListener('cancel',event=>{if (busy) event.preventDefault();});
  document.body.append(d);
  d.showModal();
}
