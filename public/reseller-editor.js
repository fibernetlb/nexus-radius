import {referenceElement as el,referenceForm} from './reference-layout.js';
import {resellerForm} from './admin-resellers.js';
import {adminCellValue} from './admin-cells.js';
import {personalCopy} from './personal-copy.js';

// Both dashboards edit the same versioned record and submit only changed fields.
export function resellerProfile({rows,row=null,settings,actor}) {
  if(actor?.role!=='admin'||actor.read_only)throw Error('Full administrator access required.');
  const passwordField={
    name:row?'new_password':'password',label:'Dashboard password',type:'password',
    revealPassword:true,autocomplete:'new-password',required:!row,
    props:{minlength:12,maxlength:256},placeholder:'12 to 256 characters',
    ...(row?{savedPassword:row.password_configured===true}:{})
  };
  const descriptor=resellerForm({rows,row,settings,passwordField});
  const fields=descriptor.fields.map(field=>{
    if(!Object.hasOwn(descriptor.values,field.name))return field;
    const value=descriptor.values[field.name];
    return {...field,value:field.money?value/100:value};
  });
  function patch(values) {
    const data={...values};
    for(const field of fields)if(field.money&&Object.hasOwn(data,field.name))
      data[field.name]=adminCellValue(field,String(data[field.name]??''),row);
    return descriptor.body(data);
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
  const confirm=el('input',{type:'checkbox'});
  const warning=el('label',{class:'se-warning',hidden:true},confirm,
    'I understand this can change account access or replace service prices and limits.');
  const form=referenceForm(fields,{className:'se-grid',actions:[error,warning,state,cancel,submit],onSubmit:save});
  const controls=form.controls;
  const afterPassword=personalCopy(controls.get(row?'new_password':'password'),{
    actor,api,kind:'reseller',id:row?.id
  });
  let busy=false;
  const values=()=>Object.fromEntries([...controls].filter(([,input])=>!input.disabled).map(([name,input])=>[
    name,input.type==='checkbox'?input.checked:input.type==='number'?(input.value===''?null:Number(input.value)):input.value
  ]));
  function refresh(event) {
    if(busy)return;
    if(event?.target!==confirm)confirm.checked=false;
    error.hidden=true;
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
    warning.hidden=!copy&&!changes.some(f=>f.name==='status'||f.name==='login_status');
  }
  function fail(message) {
    error.textContent=message;
    error.hidden=false;
    error.focus();
  }
  async function save() {
    if(busy||submit.disabled||actor.role!=='admin'||actor.read_only)return;
    if(!warning.hidden&&!confirm.checked){fail('Confirm the account changes before saving.');confirm.focus();return;}
    let body;
    try{body=patch(values());}catch(e){fail(e.message);return;}
    if(row&&Object.keys(body).every(k=>k==='revision')){fail('No changes to save.');return;}
    busy=true;
    error.hidden=true;
    form.setAttribute('aria-busy','true');
    submit.textContent='Saving…';
    const enabled=[...controls.values(),submit,cancel,confirm,services].filter(c=>c&&!c.disabled);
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
