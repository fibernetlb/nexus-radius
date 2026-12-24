import {referenceElement as el,referenceForm} from './reference-layout.js';
import {resellerForm} from './admin-resellers.js';
import {adminCellValue} from './admin-cells.js';
import {personalCopy} from './personal-copy.js';

// Both dashboards edit the same versioned record and submit only changed fields.
export function resellerProfile({rows,row=null,settings,actor}) {
  if((actor?.role!=='admin'&&!actor?.navigation_permissions?.includes('manage_resellers'))||actor.read_only)throw Error('Full administrator access required.');
  const passwordField={
    name:row?'new_password':'password',label:'Dashboard password',type:'password',
    revealPassword:true,autocomplete:'new-password',required:!row,
    props:{minlength:1,maxlength:1024},placeholder:'1–1024 characters',
    ...(row?{savedPassword:row.password_configured===true}:{})
  };
  const descriptor=resellerForm({rows,row,settings,passwordField});
  const fields=descriptor.fields.map(field=>{
    if(!Object.hasOwn(descriptor.values,field.name))return field;
    const value=descriptor.values[field.name];
    return {...field,value:field.money?value/100:value};
  });
  const canCorrect=row&&actor.role==='admin'&&!actor.admin_view&&Array.isArray(row.wallet);
  const currency=settings.billing_currency;
  const before=row?.wallet?.find(w=>w.currency===currency)?.balance_cents??0;
  if(canCorrect)fields.splice(fields.findIndex(f=>f.name==='credit_limit_cents'),0,{
    name:'wallet_target',label:'Wallet balance ('+currency+')',type:'number',required:true,value:before/100,
    step:0.01,min:-10000000,max:90000000000,
    help:row.supported?.credit_limit_enforcement?'Negative balances are allowed up to the credit limit. No income or share allocation.':'Reseller credit is off. You can reduce existing debt. No income or share allocation.'
  });
  function patch(values) {
    const data={...values};
    for(const field of fields)if(field.money&&Object.hasOwn(data,field.name))
      data[field.name]=adminCellValue(field,String(data[field.name]??''),row);
    const target=data.wallet_target;
    delete data.wallet_target;
    const body=descriptor.body(data);
    if(canCorrect&&target!==undefined){
      const cents=Math.round(target*100);
      if(target===null||!Number.isSafeInteger(cents)||cents/100!==Number(target))throw Error('Enter a balance with at most two decimal places.');
      if(cents!==before)body.balance_correction={currency,expected_cents:before,target_cents:cents};
    }
    return body;
  }
  return {fields,patch};
}

export function resellerEditor({actor,api,rows,row=null,settings,request,onSaved,onCancel,onServices}) {
  const {fields,patch}=resellerProfile({actor,rows,row,settings});
  const endpoint=row?'/resellers/'+encodeURIComponent(row.id):'/resellers';
  const submitLabel=row?'Save changes':'Create reseller';
  const submit=el('button',{type:'submit',class:'se-save'},submitLabel);
  const cancel=el('button',{type:'button',class:'se-button',onclick:onCancel},row?'Discard changes':'Cancel');
  const services=row&&onServices?el('button',{type:'button',class:'se-button',onclick:onServices},'Service prices & limits'):null;
  const error=el('p',{role:'alert',class:'se-error',tabindex:-1,hidden:true});
  const state=el('span',{class:'se-state',role:'status'});
  const form=referenceForm(fields,{className:'se-grid',actions:[error,state,cancel,submit],onSubmit:save});
  const controls=form.controls;
  const afterPassword=personalCopy(controls.get(row?'new_password':'password'),{
    actor,api,kind:'reseller',id:row?.id
  });
  let busy=false;
  const values=()=>Object.fromEntries([...controls].filter(([,input])=>!input.disabled).map(([name,input])=>[
    name,input.type==='checkbox'?input.checked:input.type==='number'?(input.value===''?null:Number(input.value)):input.value
  ]));
  function refresh() {
    if(busy)return;
    error.hidden=true;
    const wallet=controls.get('wallet_target');
    if(wallet){
      const limit=row.supported?.credit_limit_enforcement?Number(controls.get('credit_limit_cents')?.value||0):0;
      wallet.min=String(Math.min(0,Number(fields.find(f=>f.name==='wallet_target').value),-limit));
    }
    const changes=row?fields.filter(f=>f.name&&f.name!=='copy_services'&&f.name!=='new_password'&&
      String(valuesNow(f)??'')!==String(f.value??'')):[];
    function valuesNow(f) {
      const input=controls.get(f.name);
      return f.type==='checkbox'?input.checked:input.value;
    }
    const replacement=controls.get('new_password');
    const copy=controls.get('copy_services').checked;
    const count=changes.length+Number(!!replacement&&!replacement.disabled&&!!replacement.value)+Number(copy);
    state.textContent=!row?'':!count?'No changes':count+(count===1?' change':' changes');
    submit.disabled=!!row&&!count;
    if(services)services.disabled=count>0;
  }
  function fail(message) {
    error.textContent=message;
    error.hidden=false;
    error.focus();
  }
  async function save() {
    if(busy||submit.disabled||(actor?.role!=='admin'&&!actor?.navigation_permissions?.includes('manage_resellers'))||actor.read_only)return;
    let body;
    try{body=patch(values());}catch(e){fail(e.message);return;}
    if(row&&Object.keys(body).every(k=>k==='revision')){fail('No changes to save.');return;}
    busy=true;
    error.hidden=true;
    form.setAttribute('aria-busy','true');
    submit.textContent='Saving…';
    const enabled=[...controls.values(),submit,cancel,services].filter(c=>c&&!c.disabled);
    for(const c of enabled)c.disabled=true;
    let result;
    try{result=await request(endpoint,{method:row?'PATCH':'POST',body});}
    catch(e){
      busy=false;
      for(const c of enabled)c.disabled=false;
      form.removeAttribute('aria-busy');
      submit.textContent=submitLabel;
      refresh();
      fail(e.message);
      return;
    }
    controls.get(row?'new_password':'password').value='';
    await afterPassword?.(result.id,row?body.new_password:body.password);
    submit.textContent='Saved';
    form.removeAttribute('aria-busy');
    onSaved(result);
  }
  form.addEventListener('input',refresh);
  form.addEventListener('change',refresh);
  refresh();
  return el('section',{class:'subscriber-editor reseller-editor','aria-label':row?'Edit reseller':'Create reseller'},
    el('header',{class:'se-head'},el('h2',{},row?'Edit reseller':'Create reseller'),row?el('bdi',{},row.login):null,services),form);
}
