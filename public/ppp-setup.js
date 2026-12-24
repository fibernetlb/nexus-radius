import {referenceElement as el,referenceButton as button,referencePanel as panel,referenceTable as table,referenceIcon as icon} from './reference-layout.js';
import {readXlsx,writeXlsx} from './subscriber-xlsx.js';
import {pppTemplate,parsePppTemplate} from './ppp-template.js';
import {selectedDirectory} from './user-selection.js';

const endpoint='/reference/users/ppp-setup';
const mime='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const count=n=>n.toLocaleString();
const identity=({id,expected_username,revision})=>({id,expected_username,revision});
const hideValues=rows=>{for(const row of rows)row.password='';};
const columns=labels=>Object.entries(labels).map(([key,label])=>({key,label,filter:false}));

// This tab has no draft storage or automatic retries. Only subscriber metadata
// reaches preview. Exclude skipped passwords entirely from the apply request.
export function pppSetupTab({actor,api,active,dirty,lock,onSaved,inline=false,selectedRows=[]}){
  if((actor.role!=='admin'&&!actor.navigation_permissions?.includes('manage_ppp_setup'))||actor.read_only)return null;
  const status=el('p',{class:'ex-status',role:'status','aria-live':'polite'});
  const review=el('div',{class:'ex-review'});
  const pick=el('input',{type:'file',accept:'.xlsx',hidden:true,'aria-label':'Choose PPP workbook'});
  const download=button('Download template',()=>run(exportTemplate),{icon:'download'});
  const upload=button('Upload Excel',()=>{pick.value='';pick.click();},{variant:'primary'});
  const controls=el('div',{class:'ex-buttons'},download,upload,pick);
  const help=el('div',{class:'ex-how'},el('span',{class:'ex-mark'},icon('lock')),
    el('div',{},el('h3',{},'Import PPP passwords'),
      selectedRows.length?el('p',{},selectedRows.length.toLocaleString()+' selected users only.'):null,
      el('p',{},'Upload ListUsers.xlsx or an Excel sheet with Username and Password columns. Only exact matches are eligible. Blank passwords keep the current password.')));
  const hint=el('details',{class:'ex-guide'},el('summary',{},'How to prepare the workbook'),
    el('p',{},(selectedRows.length?'Select only eligible subscribers.':'The template lists eligible subscribers across all pages.')+' Keep each username, client ID and revision together. Archived and cancelled lines are excluded.'),
    el('p',{},'The Nexus PPP template also works. Use text cells for usernames and passwords to preserve leading zeros. Enter 1–256 printable characters. Formulas and numeric cells are rejected.'),
    el('p',{},'The filled workbook contains readable passwords. Keep it private and remove it after use. Nexus never exports saved passwords.'));
  const node=el('div',{class:'ex-work ppp-setup'},panel({label:'PPP password setup'},
    inline?null:el('div',{class:'ex-tools'},help,controls),inline?null:hint,status),review);
  let busy=false,draft=null,timer,credentials=[];
  function say(message,error=false){
    status.textContent=message;status.classList.toggle('error',error);
  }
  function reset(){
    clearTimeout(timer);
    pick.value='';
    if(draft)hideValues(draft.rows);
    draft=null;
    for(const field of credentials)field.value='';
    credentials=[];
    review.replaceChildren();say('');
    window.removeEventListener('pagehide',reset);
  }
  async function run(work){
    if(!active()||busy)return;
    if(!window.isSecureContext){say('Open the dashboard over HTTPS before using PPP setup.',true);return;}
    if(dirty()){say('Save or discard your other edits before using PPP setup.',true);return;}
    busy=true;controls.inert=true;review.inert=true;lock(true);node.setAttribute('aria-busy','true');
    try{await work();}
    catch(error){
      reset();
      if(active())say(error?.status===409?'Subscriber data changed. Download a fresh template.':
        'Could not prepare the workbook. Check your access and the Nexus PPP template.',true);
    }finally{
      busy=false;controls.inert=false;review.inert=false;lock(false);node.removeAttribute('aria-busy');
    }
  }
  async function directory(){
    const data=await api(endpoint);
    if(!Array.isArray(data?.items)||data.items.some(row=>typeof row?.provisioning_required!=='boolean'))throw Error();
    return selectedDirectory(data.items,selectedRows);
  }
  async function exportTemplate(){
    reset();say('Preparing a blank password column…');
    const subscribers=await directory();
    if(!active())return;
    if(!subscribers.length){say('No eligible subscribers. Add subscribers before setting PPP passwords.');return;}
    const bytes=await writeXlsx(pppTemplate(subscribers));
    if(!active())return;
    const url=URL.createObjectURL(new Blob([bytes],{type:mime}));
    const link=el('a',{href:url,download:'Nexus-PPP-'+new Date().toISOString().slice(0,10)+'.xlsx'});
    document.body.append(link);link.click();link.remove();
    setTimeout(()=>URL.revokeObjectURL(url),30000);
    say('Template prepared for '+count(subscribers.length)+' subscribers. No saved passwords are included.');
  }
  function showReview(){
    const {approval,rows,pending,skipped,unmatched}=draft;
    const check=el('input',{type:'checkbox',checked:false,autocomplete:'off'});
    const confirm=el('label',{class:'ppp-replace'},check,'Replace '+count(approval.replace_count)+' existing PPP passwords');
    const admin=el('input',{type:'password',required:true,autocomplete:'current-password',maxlength:actor.role==='reseller'?1024:256});
    const code=el('input',{type:'password',autocomplete:'one-time-code',inputmode:'numeric',maxlength:6,required:true});
    credentials=[admin,code];
    const save=button('Import passwords',null,{variant:'primary',type:'submit'});
    const cancel=button('Cancel',reset);
    const preview=table({caption:'PPP password preview',search:true,
      columns:columns({username:'PPP username',action:'Action'}),
      rows:[]});
    const summary=el('p',{class:'ex-caption'});
    const update=()=>{
      const replacements=check.checked?approval.replace_count:0;
      const total=approval.new_count+replacements;
      save.disabled=!total;
      save.textContent='Import '+count(total)+(total===1?' password':' passwords');
      summary.textContent=count(approval.new_count)+' new · '+count(replacements)+' replacements · '+
        count(skipped+approval.replace_count-replacements)+' skipped';
      preview.setRows(rows.map(({id,expected_username})=>({id,username:expected_username,
        action:pending.has(id)?'Set password':replacements?'Replace password':'Keep current password'})));
    };
    check.addEventListener('change',update);
    const form=el('form',{class:'ppp-confirm',autocomplete:'off'},
      el('label',{},'Your dashboard password',admin),
      approval.requires_code?el('label',{},'Authenticator code',code):null,
      el('div',{class:'ex-buttons'},cancel,save));
    form.addEventListener('submit',event=>{
      event.preventDefault();
      if(!draft||save.disabled||!admin.value||approval.requires_code&&!code.value)return;
      return run(()=>apply(check.checked,admin,code));
    });
    update();
    review.replaceChildren(panel('Review PPP passwords',summary,approval.replace_count?confirm:null,
      el('p',{},'Changes take effect at the next login. A router using a different password will fail to reconnect.'),
      form,preview,unmatched));
    window.addEventListener('pagehide',reset);
    timer=setTimeout(()=>{reset();say('Preview expired. Start a new review.');},10*60*1000);
  }
  async function apply(replace,admin,code){
    const {approval,rows,pending}=draft;
    const replacements=replace?approval.replace_count:0,total=approval.new_count+replacements;
    if(!total)return;
    if(replacements&&!window.confirm('Replace '+count(replacements)+' saved PPP passwords? Clients must use the matching passwords at their next login.')){
      admin.value='';code.value='';return;
    }
    const body={phase:'apply',preview_token:approval.preview_token,confirmed_total:total,confirm_replacements:replacements,
      proof:{current_password:admin.value,...(approval.requires_code?{code:code.value}:{})},
      rows:rows.map(row=>pending.has(row.id)||replace?{...row}:identity(row))};
    admin.value='';code.value='';
    say('Saving the approved passwords…');
    try{
      const result=await api(endpoint,{method:'POST',body,timeoutMs:90000});
      if(result?.updated!==total||result?.replaced!==replacements||result?.skipped!==rows.length-total)throw Error();
      reset();
      onSaved();
      if(active())say('Saved '+count(total)+' PPP passwords, including '+count(replacements)+' replacements. Active sessions are unchanged.');
    }catch(error){
      if(!active()){reset();return;}
      if(error?.status===403||error?.status===429){
        if(error.status===429)reset();
        say(error.status===429?'Too many verification attempts. Try again later.':
          'Administrator verification failed. Check your access, password and any required code.',true);
        return;
      }
      reset();
      say(error?.status===409?'Approval expired or a subscriber changed. Download a fresh template.':
        [400,413,422].includes(error?.status)?'The import was rejected. Check the workbook and review it again.':
          'Could not confirm the result. Check subscriber history before submitting again.',true);
    }finally{
      body.proof.current_password='';delete body.proof.code;hideValues(body.rows);
    }
  }
  async function read(file){
    reset();
    if(!/\.xlsx$/i.test(file.name)||file.size>24*1024*1024){say('Select a Nexus PPP .xlsx workbook up to 24 MB.',true);return;}
    say('Checking the workbook in this browser…');
    const bytes=new Uint8Array(await file.arrayBuffer());
    let sheets,parsed;
    try{
      sheets=await readXlsx(bytes,{textOnly:'ppp'});
      if(!active())return;
      const subscribers=await directory();
      if(!active())return;
      parsed=parsePppTemplate(sheets,subscribers);
      if(parsed.issues.length){
        hideValues(parsed.rows);
        say('Fix '+count(parsed.issues.length)+' rows and upload the workbook again. Nothing was saved.',true);
        review.replaceChildren(panel('Rows to review',table({caption:'Workbook issues',
          columns:columns({row:'Excel row',message:'Issue'}),rowKey:item=>item.row,rows:parsed.issues})));
        return;
      }
      const unmatched=parsed.unmatched?.length?el('details',{class:'ex-guide'},
        el('summary',{},count(parsed.unmatched.length)+' unmatched usernames · skipped'),
        table({rows:parsed.unmatched,columns:columns({row:'Excel row',username:'Username'}),search:true,caption:'No eligible match'})):null;
      if(!parsed.rows.length){if(unmatched)review.append(unmatched);say('No eligible passwords entered. Nothing was saved.');return;}
      const pending=new Set(subscribers.filter(s=>s.provisioning_required).map(s=>s.id));
      const approval=await api(endpoint,{method:'POST',body:{phase:'preview',rows:parsed.rows.map(identity)}});
      if(!active()){hideValues(parsed.rows);return;}
      const initial=parsed.rows.filter(row=>pending.has(row.id)).length;
      if(!approval?.preview_token||approval.new_count!==initial||approval.replace_count!==parsed.rows.length-initial)
        throw Object.assign(Error(),{status:409});
      draft={approval,pending,unmatched,rows:parsed.rows,skipped:parsed.skipped};
      showReview();say('Check the usernames and actions below. Approval expires in 10 minutes.');
    }catch(error){
      if(parsed)hideValues(parsed.rows);
      reset();
      if(active())say(error?.status===409?'A subscriber changed. Download a new template.':
        'Cannot verify this workbook. Use Username and Password text columns or the Nexus PPP template. Remove formulas.',true);
    }finally{
      bytes.fill(0);
      for(const sheet of sheets??[])for(const row of sheet.rows)row.fill('');
    }
  }
  pick.addEventListener('change',()=>{
    const file=pick.files?.[0];pick.value='';
    if(file)return run(()=>read(file));
  });
  return {node,reset,reviewFile:file=>run(()=>read(file))};
}
