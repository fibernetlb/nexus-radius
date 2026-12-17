import {
  referenceButton as button, referenceDialog as dialog,
  referenceElement as el, referenceForm as form
} from './reference-layout.js';

const cents=value=>Number.isSafeInteger(value)&&value>=0;

export function createChangeController({user,request,isPending=()=>false,uuid=()=>crypto.randomUUID()}) {
  const base='/users/'+encodeURIComponent(user.id)+'/plan-change';
  let generation=0,quote=null,pending=null,busy=false,closed=false;
  async function select(planId) {
    if(closed||busy||pending)throw Error('Finish the current change first.');
    const turn=++generation;
    quote=null;
    if(!planId)return null;
    let result;
    try{result=await request(base+'-quote',{method:'POST',body:{plan_id:planId}});}
    catch(error){if(closed||turn!==generation)return null;throw error;}
    if(closed||turn!==generation)return null;
    if(!result||result.plan_id!==planId||result.from_plan_id!==user.plan_id||result.subscriber_id!==user.id||
      !cents(result.credit_cents)||!cents(result.debit_cents)||(result.credit_cents&&result.debit_cents)||
      typeof result.quote_token!=='string'||!result.quote_token)
      throw Error('The service details changed. Refresh this user and try again.');
    return quote=result;
  }
  async function confirm(reason) {
    if(closed||busy||quote?.can_apply!==true)throw Error('Review an available service change first.');
    if(!pending){
      const note=reason.trim();
      if(note.length<3||note.length>500)throw Error('Enter a reason of 3 to 500 characters.');
      pending={plan_id:quote.plan_id,quote_token:quote.quote_token,request_id:uuid(),reason:note,
        confirm_credit_cents:quote.credit_cents,confirm_debit_cents:quote.debit_cents};
    }
    busy=true;
    try{
      const receipt=await request(base,{method:'POST',body:pending});
      if(receipt?.status!=='applied'||receipt.subscriber_id!==user.id||receipt.plan_id!==quote.plan_id)
        throw Error('The change was not confirmed. Retry to check its receipt.');
      closed=true;
      return receipt;
    }catch(error){
      if(error.status>=400&&error.status<500&&!isPending(error.pendingIntent)){quote=null;pending=null;}
      throw error;
    }finally{busy=false;}
  }
  return {select,confirm,get current(){return quote;},get retry(){return Boolean(pending);},
    close(){closed=true;generation++;}};
}

export function adjustmentText(q,money) {
  if(q.credit_cents)return 'Credit reseller wallet '+money(q.credit_cents,q.currency);
  if(q.debit_cents)return 'Debit reseller wallet '+money(q.debit_cents,q.currency);
  return 'No reseller wallet adjustment';
}

export function commissionText(q,money) {
  const c=q.parent_commission;
  if(!c)return '';
  const owner=c.parent_name||'Parent reseller';
  if(c.debit_cents)return 'Reverse '+money(c.debit_cents,c.currency||q.currency)+' of commission for '+owner;
  if(c.credit_cents)return 'Credit '+money(c.credit_cents,c.currency||q.currency)+' of commission to '+owner;
  return '';
}

export function createPlanChange({api,request,actor,toast,refresh,reviewPending,money,date,navigate,intents}) {
  return async function changeService(user){
    if(actor.read_only)return;
    if(!(Date.parse(user.valid_until)>Date.now())){
      navigate('/users/edit/'+encodeURIComponent(user.id)+'?tab=info');
      return;
    }
    if(!user.reseller_id){toast('Direct accounts can change service after the paid period ends.',true);return;}
    let choices;
    try{
      const result=await api('/plans');
      choices=(Array.isArray(result)?result:result.items).filter(p=>p.id!==user.plan_id&&p.reseller_enabled!==false);
    }catch(error){toast(error.message,true);return;}
    if(!choices.length){toast('No alternate services are available for this account.',true);return;}
    const isPending=intent=>Boolean(intent&&intents?.pending().some(entry=>entry.key===intent.key));
    const controller=createChangeController({user,request,isPending});
    let modal,busy=false,selection=0;
    const status=el('div',{'aria-live':'polite'});
    const error=el('p',{class:'rf-form-error',role:'alert',hidden:true});
    const cancel=button('Cancel',()=>modal.close());
    const approve=button('Confirm change',confirm,{variant:'primary',disabled:true});
    const fields=form([
      {name:'plan_id',type:'select',label:'New service',required:true,wide:true,
        options:[{value:'',label:'Choose a service'},...choices.map(p=>({value:p.id,label:p.name}))],onChange:load},
      {name:'reason',type:'textarea',label:'Reason for change',required:true,wide:true,rows:2,
        props:{minlength:3,maxlength:500,placeholder:'Reason for the account history'}}
    ]);
    const plan=fields.controls.get('plan_id'),reason=fields.controls.get('reason');
    function showError(failure){
      error.textContent=failure.message;
      if(isPending(failure.pendingIntent)&&reviewPending)
        error.append(button('Review recorded outcome',()=>reviewPending(failure.pendingIntent),{variant:'quiet'}));
      error.hidden=false;
    }
    function setConfirmLabel(label){approve.querySelector('span').textContent=label;}
    function renderQuote(q){
      const rows=[
        ['Monthly cost',money(q.from_price_cents,q.currency)+' → '+money(q.to_price_cents,q.currency)],
        ['Days used for calculation',q.remaining_days+' of '+q.cycle_days],
        ['Reseller balance',money(q.wallet_before_cents,q.currency)+' → '+money(q.wallet_after_cents,q.currency)],
        ['Expiry unchanged',date(q.valid_until)]
      ];
      const change=adjustmentText(q,money),commission=commissionText(q,money);
      if(q.cancels_auto_recharge)rows.push(['Automatic recharge','The scheduled renewal will be cancelled.']);
      status.replaceChildren(el('div',{class:'rf-message'},el('strong',{},change),
        commission?el('div',{},commission):null),
        el('dl',{class:'rf-detail-grid'},...rows.flatMap(([key,value])=>[el('dt',{},key),el('dd',{},value)])),
        el('small',{class:'rf-field-help'},'Recorded usage and existing customer invoices stay unchanged.'));
      setConfirmLabel(q.credit_cents?'Confirm credit of '+money(q.credit_cents,q.currency):
        q.debit_cents?'Confirm debit of '+money(q.debit_cents,q.currency):'Confirm change');
      if(!q.can_apply)showError(Error(q.parent_commission?.can_apply===false?
        'The parent commission adjustment needs review.':'Insufficient prepaid balance. Add funds and review the change again.'));
      approve.disabled=!q.can_apply;
    }
    async function load(id){
      const turn=++selection;
      approve.disabled=true;error.hidden=true;
      setConfirmLabel('Confirm change');
      status.textContent=id?'Calculating the wallet adjustment…':'';
      try{
        const q=await controller.select(id);
        if(turn===selection&&q)renderQuote(q);
      }catch(failure){
        if(turn===selection){
          status.replaceChildren(button('Check again',()=>load(plan.value),{variant:'quiet'}));
          showError(failure);
        }
      }
    }
    async function confirm(){
      if(busy||!fields.reportValidity())return;
      busy=true;error.hidden=true;
      const close=modal.querySelector('.rf-dialog-heading button');
      for(const control of [close,cancel,approve,reason,plan])control.disabled=true;
      setConfirmLabel('Applying…');
      let receipt;
      try{receipt=await controller.confirm(reason.value);}
      catch(failure){
        showError(failure);
        close.disabled=cancel.disabled=false;
        plan.disabled=reason.disabled=controller.retry;
        approve.disabled=controller.current?.can_apply!==true;
        if(controller.retry)setConfirmLabel('Retry same change');
        else if(!controller.current){
          setConfirmLabel('Confirm change');
          status.replaceChildren(button('Review a new quote',()=>load(plan.value),{variant:'quiet'}));
        }else renderQuote(controller.current);
      }finally{busy=false;}
      if(receipt){
        modal.close();
        toast('Service changed to '+receipt.to_plan_name+'. '+adjustmentText(receipt,money)+'.');
        refresh();
      }
    }
    modal=dialog('Change Service',el('div',{},
      el('p',{class:'rf-message'},el('strong',{},user.username),' · ',user.plan_name,' · ',user.reseller_name||'Reseller'),
      fields,status,error),{actions:[cancel,approve],onClose:()=>{selection++;controller.close();modal.remove();}});
    modal.addEventListener('cancel',event=>{if(busy)event.preventDefault();});
    modal.addEventListener('click',event=>{if(busy&&event.target===modal)event.stopImmediatePropagation();},true);
    document.body.append(modal);
    modal.showModal();
  };
}
