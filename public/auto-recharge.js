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
  const monthly=state.billing_terms?.unit==='month'&&state.billing_terms.count===1&&
    (state.billing_terms.service_price_cents??state.amount_cents)===state.amount_cents;
  let max=state.enabled?state.remaining||1:monthly?120:1;
  const count=el('input',{type:'number',value:'1',min:1,max,step:1,'aria-label':state.enabled?'Months to cancel':'Months to schedule'});
  const summary=el('p',{'aria-live':'polite'});
  const operation=state.can_extend?el('select',{'aria-label':'Schedule action'},el('option',{value:'add'},'Add months'),el('option',{value:'cancel'},'Cancel months')):null;
  const adding=()=>operation&&operation.value!=='cancel';
  const submit=state.can_extend?button('Add months',()=>change(adding()),{variant:'primary'}):null;
  const caption=el('span',{},'Months to add');
  function choose(){
    max=adding()?120-state.remaining:state.remaining;
    count.setAttribute('max',max);
    count.value='1';
    caption.textContent=adding()?'Months to add':'Months to cancel';
    count.setAttribute('aria-label',caption.textContent);
    submit.textContent=adding()?'Add months':'Cancel scheduled renewal';
    submit.className='rf-button rf-button--'+(adding()?'primary':'danger');
    preview();
  }
  operation?.addEventListener('change',choose);
  function preview(){
    const n=Number(count.value);
    if(!Number.isInteger(n)||n<1||n>max){summary.textContent='Choose 1 to '+max+'.';return;}
    if(adding()||(!state.enabled&&monthly)){
      const end=(adding()?state.extension_dates:state.schedule_dates)?.[n-1];
      if(!end){summary.textContent='Reload the schedule to see the projected expiry.';return;}
      summary.textContent=adding()?state.remaining+' + '+n+' = '+(state.remaining+n)+' scheduled renewals · '+money(state.approved_amount_cents,state.approved_currency)+' per month. No charge today.':
        n+' × '+money(state.amount_cents,state.currency)+' = '+money(n*state.amount_cents,state.currency)+' total. No charge today.';
      summary.append(el('strong',{class:'rf-extension-expiry'},'New projected expiry',el('span',{},date(end))));
      return;
    }
    const left=max-n;
    const end=left?state.scheduled_dates?.[left-1]:state.valid_until;
    summary.textContent=left?max+' − '+n+' = '+left+' scheduled renewal'+(left===1?'':'s')+' remaining.':
      'All scheduled renewals will be cancelled. Your paid expiry stays unchanged.';
    summary.append(el('strong',{class:'rf-extension-expiry'},'New projected expiry',el('span',{},date(end))));
  }
  count.addEventListener('input',preview);
  async function change(enabled) {
    if (busy) return;
    const n=Number(count.value);
    if(!Number.isInteger(n)||n<1||n>max){preview();return;}
    if((adding()&&!state.extension_dates?.[n-1])||(!state.enabled&&monthly&&!state.schedule_dates?.[n-1])){preview();return;}
    busy = true;
    error.hidden = true;
    if(operation)operation.disabled=true;
    count.disabled=true;
    for (const control of d.querySelectorAll('button')) control.disabled = true;
    const body = {enabled,revision:state.revision};
    if(adding())body.add_months=n;
    else if(max>1)body[enabled?'months':'cancel_months']=n;
    if (enabled) Object.assign(body,{
      ...(adding()?{}:{mode:'once'}),confirm_amount_cents:adding()?state.approved_amount_cents:state.amount_cents,currency:state.currency,plan_id:state.plan_id,
      reseller_id:state.reseller_id,expected_valid_until:state.valid_until,terms_hash:state.terms_hash
    });
    try {
      await request(endpoint,{method:'PUT',body});
      d.close();
      toast(adding()?'Added '+n+' month(s). '+(state.remaining+n)+' renewals remaining.':enabled?'Scheduled '+n+' renewal(s) starting '+date(state.valid_until):'Cancelled '+n+' renewal(s).');
      refresh();
    } catch (e) {
      error.textContent = e.message;
      error.hidden = false;
      if (!d.open) toast(e.message,true);
    } finally {
      busy = false;
      if(operation)operation.disabled=false;
      count.disabled=false;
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
    }),message((state.remaining||1)+' scheduled. Immediate renewal cancels the schedule. Cancellations remove the last renewals first.'));
    if(state.last_status==='waiting_funds')content.append(message('Waiting for wallet funds. Nexus retries after a credit. No payment was taken.'));
    else if (!state.eligible) content.append(message(state.unavailable_reason,'error'));
    else if (state.terms_changed) content.append(message('The approved terms have changed. Cancel this schedule and review the new terms to keep the renewal.','error'));
    else if (!state.can_purchase) content.append(message('The reseller needs to add funds before expiry.','error'));
    if(submit)actions.push(submit);
    else actions.push(button('Cancel scheduled renewal',()=>change(false),{variant:'danger'}));
  } else if (state.eligible) {
    const format = cents=>money(cents,state.currency);
    const customer = state.customer_invoice, terms = state.billing_terms;
    content.append(details({
      reseller:state.reseller_name,debit_at:date(state.valid_until),wallet_debit:format(state.amount_cents),
      ...(monthly?{}:terms?.period_end?{paid_through:date(terms.period_end)}:{term:terms.count+' '+terms.unit}),
      wallet_today:format(state.wallet_before_cents),estimated_balance:format(state.wallet_after_cents),
      credit_limit:format(state.credit_limit_cents),
      ...(state.credit_draw_cents ? {estimated_credit_used:format(state.credit_draw_cents)} : {}),
      ...(customer ? {customer_invoice:money(customer.total_cents,customer.currency),due_in_days:customer.due_days} : {})
    }),message('One debit at each expiry. No funds are reserved today. Insufficient funds pause renewal until a wallet credit. Changed terms stop the schedule.'));
    if (!state.can_purchase) content.append(message('The reseller needs to add funds before expiry.','error'));
    actions.push(button('Schedule Renew',()=>change(true),{variant:'primary'}));
  }
  if(operation){
    choose();
    content.append(el('div',{class:'rf-renew-extension'},el('label',{class:'rf-field'},'Schedule action',operation),el('label',{class:'rf-field'},caption,count),summary));
  }else if(!state.enabled&&monthly){
    preview();
    content.append(el('div',{class:'rf-renew-extension'},el('label',{class:'rf-field'},'Months to schedule',count),summary));
  }else if(state.enabled){
    preview();
    content.append(el('div',{class:'rf-renew-extension'},max>1?el('label',{class:'rf-field'},'Months to cancel',count):null,summary));
  }
  content.append(error);
  d = dialog('Renew '+user.username,content,{actions,onClose:()=>d.remove()});
  d.addEventListener('cancel',event=>{if (busy) event.preventDefault();});
  document.body.append(d);
  d.showModal();
}
