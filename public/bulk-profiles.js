import {referenceElement as el,referenceButton as button,referenceHeading as heading,referencePanel as panel,referenceIcon as icon,referenceDialog as dialog,referenceForm as form} from './reference-layout.js';

const columns={
  username:'New PPP username',name:'Customer name',mobile:'Mobile',
  address:'Address',building:'Building',switch_name:'Switch',
  line_type:'Line type',line_id:'Line ID',device:'Device',note:'Note'
};
const groups=[
  ['Identity',['username','name','mobile']],
  ['Location',['address','building','switch_name']],
  ['Line & notes',['line_type','line_id','device','note']]
];
const lineTypes={none:'None',fiber:'Fiber',dsl:'DSL'};
const option=(value,label)=>el('option',{value},label);
const label=(n,s)=>n+' '+s+(n===1?'':'s');
const clean=v=>String(v??'').trim();
const original=(row,k)=>String(row[k]??(k==='line_type'?'none':''));
const maxLength=k=>({username:64,address:500,note:2000})[k]||160;
const limit=10000;
const groupLimit=100;
const limitMessage='Choose up to 10,000 users at a time.';

// Leave space for the request envelope and the before / after values in the response.
function profileBatches(rows){
  const encoder=new TextEncoder(),batches=[];
  let bytes=0,batch;
  for(const row of rows){
    const size=encoder.encode(JSON.stringify(row)).length+1;
    if(!batch||batch.rows.length===groupLimit||bytes+size>512*1024){
      batch={rows:[]};batches.push(batch);bytes=0;
    }
    batch.rows.push(row);bytes+=size;
  }
  return batches;
}

// Verify the entire group before acknowledging any row. A line type change can
// also clear the line ID, and the server includes that in both responses.
function checkedItems(result,{rows,items},dryRun){
  const mismatch=()=>{throw Error('The server response did not match the requested changes. Reload the directory.');};
  if(result?.atomic!==true||result.mode!=='profile'||result.dry_run!==dryRun||result.total!==rows.length||
    !Array.isArray(result.items)||result.items.length!==rows.length)mismatch();
  rows.forEach(({id,revision,original_username,...fields},i)=>{
    const item=result.items[i];
    if(item?.id!==id||item.username!==(fields.username??original_username)||item.revision!==revision+1||
      !Array.isArray(item.changes)||!item.changes.length)mismatch();
    const expected=new Set(Object.keys(fields));
    const reviewed=items?.[i].changes;
    if(reviewed&&reviewed.length!==item.changes.length)mismatch();
    let clearLine=fields.line_type==='none'&&!expected.has('line_id');
    for(const [index,change] of item.changes.entries()){
      if(!change||typeof change.before!=='string'||typeof change.after!=='string')mismatch();
      const {field,before,after}=change;
      if(clearLine&&field==='line_id'&&after==='')clearLine=false;
      else if(!expected.delete(field)||fields[field]!==after)mismatch();
      if(reviewed&&(reviewed[index].field!==field||reviewed[index].before!==before||reviewed[index].after!==after))mismatch();
    }
    if(expected.size)mismatch();
  });
  return result.items;
}

// Keep edits by immutable subscriber ID, including those outside the current page.
// Never send a whole directory row or an arbitrary pasted property to /users/bulk.
export function profileDraft(records,{admin=false}={}){
  const source=new Map(records.filter(r=>!r.archived&&!r.archived_at).map(r=>[r.id,r]));

  const edits=new Map();
  function value(id,key){return edits.get(id)?.[key]??original(source.get(id),key);}
  function set(id,key,raw){
    const row=source.get(id);
    if(!row||!Object.hasOwn(columns,key)||typeof raw!=='string')throw Error('Choose a valid profile field.');
    if(key==='username'&&(!admin||row.online))throw Error('Only an administrator can rename an offline user.');
    const patch={...edits.get(id)};
    if(clean(raw)===clean(original(row,key)))delete patch[key];
    else patch[key]=raw;
    if(Object.keys(patch).length){
      if(!edits.has(id)&&edits.size>=limit)throw Error('Review and save these 10,000 users before editing more.');
      edits.set(id,patch);
    }else edits.delete(id);
  }
  function fill(ids,key,raw){
    if(!Object.hasOwn(columns,key)||key==='username'||!clean(raw))throw Error('Select a field and enter a shared value.');
    const old=new Map(edits);
    try{for(const id of ids)set(id,key,raw);}
    catch(error){edits.clear();for(const [id,patch] of old)edits.set(id,patch);throw error;}
  }
  function rows(){
    const names=new Set([...source.values()].map(r=>r.username));
    const seen=new Set();
    return Array.from(edits,([id,patch])=>{
      const row=source.get(id),out={id,revision:row.revision,original_username:row.username};
      for(const [field,v] of Object.entries(patch)){
        const text=clean(v);
        const invalid=field==='note'?/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/:/[\x00-\x1f\x7f]/;
        if(text.length>maxLength(field)||invalid.test(text))throw Error(row.username+' · Check '+columns[field]+'.');
        if(field==='name'&&!text)throw Error(row.username+' · Enter a customer name.');
        if(field==='username'){
          if(!/^[A-Za-z0-9._@!:-]{1,64}$/.test(text))throw Error(row.username+' · Use 1–64 letters, numbers or . _ @ ! : - for the login.');
          if(names.has(text)||seen.has(text))throw Error(row.username+' · That username is already in use.');
          seen.add(text);
        }
        if(field==='line_type'&&!Object.hasOwn(lineTypes,text))throw Error(row.username+' · Choose a line type.');
        out[field]=text;
      }
      return out;
    });
  }
  return {source,edits,set,fill,value,rows};
}

function control(field,value,label){
  const opts={'aria-label':label,class:'cb-control',autocomplete:'off',dir:'auto'};
  if(field==='line_type'){
    const pick=el('select',opts,...Object.entries(lineTypes).map(([v,t])=>option(v,t)));
    pick.value=value||'none';return pick;
  }
  if(field==='note')return el('textarea',{...opts,rows:1,value,maxlength:maxLength(field)});
  return el('input',{...opts,type:'text',value,maxlength:maxLength(field),spellcheck:'false'});
}

export async function showBulkProfiles(main,{request,actor,toast,navigate,selectedIds=[],selectedRows=[],active,reviewPending,onDraft=()=>{},onBusy=()=>{},title='Change Bulk'}){
  const admin=actor.role==='admin'&&!actor.read_only;
  if(actor.read_only){
    main.replaceChildren(heading('Change Bulk'),panel('Read-only access','You need edit access to change subscriber information.'));
    return;
  }
  main.replaceChildren(heading('Change Bulk'),el('p',{role:'status',class:'rf-message'},'Loading subscriber profiles…'));
  const directory=await request('/users/directory?status=all&line_type=all');
  if(!active())return;
  const draft=profileDraft(directory.items,{admin}),{edits,source}=draft;
  const selected=new Set(selectedIds);
  const stale=selected.size!==selectedIds.length||selectedIds.some(id=>!source.has(id))||
    (selectedRows.length>0&&(selectedRows.length!==selected.size||new Set(selectedRows.map(r=>r?.id)).size!==selected.size||
      selectedRows.some(snapshot=>{
        const row=source.get(snapshot?.id);
        return !row||!selected.has(snapshot.id)||row.username!==snapshot.username||row.revision!==snapshot.revision||row.status!==snapshot.status;
      })));
  if(stale||selected.size>limit){
    main.replaceChildren(heading(title),panel('Review your selection',el('p',{role:'alert',class:'rf-message error'},
      stale?'Selected users have changed or are unavailable. Return to the list and select them again.':limitMessage),
      button('List users',()=>navigate('/users'))));
    return;
  }
  const collator=new Intl.Collator(undefined,{numeric:true});
  const all=[...source.values()].sort((a,b)=>collator.compare(a.username,b.username));
  let group=0,page=0,scope=selectedIds.length?'selected':'all',pageSize=25,visible=[],phase='edit';
  const root=el('div',{class:'cb-editor'}),grid=el('div',{class:'cb-scroll'}),footer=el('div',{class:'cb-foot'});
  const status=el('span',{class:'cb-count',role:'status'}),warning=el('p',{class:'rf-message error',role:'alert',hidden:true});
  const alert=error=>{warning.textContent=error?.message||error||'';warning.hidden=!warning.textContent;};
  const actions=el('div',{class:'cb-actions'});
  const search=el('input',{type:'search',class:'cb-control',placeholder:'Search users, names, mobile…','aria-label':'Search users',autocomplete:'off'});
  const filter=el('select',{class:'cb-control','aria-label':'Show users'},option('all','All users'),option('selected','Selected'),option('dirty','Edited'),option('offline','Offline'),option('online','Online'));
  filter.value=scope;
  const choose=el('select',{class:'cb-control','aria-label':'Field to fill'},...Object.entries(columns).filter(([k])=>k!=='username').map(([k,v])=>option(k,v)));
  choose.value='switch_name';
  let fillInput;
  const fillValue=el('div',{class:'cb-fill-value'});
  function changeField(){
    fillInput=control(choose.value,'','Shared '+columns[choose.value]);
    fillInput.setAttribute('placeholder','Enter '+columns[choose.value].toLowerCase());
    fillValue.replaceChildren(fillInput);
  }
  changeField();choose.addEventListener('change',changeField);
  const fillButton=button('Fill selected',()=>{
    try{
      draft.fill(selected,choose.value,fillInput.value);
      group=groups.findIndex(([,fields])=>fields.includes(choose.value));
      filter.value=scope='selected';search.value='';page=0;alert('');render();
    }catch(e){alert(e);}
  });
  const fill=el('div',{class:'cb-fill'},el('strong',{},'Set one value'),choose,fillValue,fillButton,button('Clear selection',()=>{
    selected.clear();if(scope==='selected')filter.value=scope='all';render();
  },'quiet'));
  const reset=button('Discard edits',()=>{
    if(!edits.size||!window.confirm('Discard all unsaved subscriber edits?'))return;
    edits.clear();if(scope==='dirty')filter.value=scope='all';alert('');render();
  },'quiet');
  const review=button('Review changes',preview,{variant:'primary',icon:'check'});
  const nav=el('div',{class:'cb-tabs',role:'group','aria-label':'Profile fields'});
  const toolbar=el('div',{class:'cb-tools'},nav,el('div',{class:'cb-filter'},el('div',{class:'cb-search'},icon('search'),search),filter));
  const explanation=el('div',{class:'cb-hint'},icon('info'),el('span',{},admin?
    'Only offline users can be renamed. A new PPP username must also be set on the customer’s router.':
    'You can edit your customers’ profile details. Only administrators can rename PPP logins.'));
  const editView=el('div',{class:'cb-workspace'},toolbar,fill,explanation,grid,footer);
  const previewView=el('div',{class:'cb-review'});
  const size=el('select',{class:'cb-control','aria-label':'Rows per page'},...[25,50,100].map(n=>option(String(n),n+' / page')));
  size.value='25';
  const box=el('input',{type:'checkbox','aria-label':'Select this page'});
  const buttons=el('div',{class:'cb-actions'},status,reset,review);
  actions.append(buttons);
  const header=heading(title,[button('List users',()=>{if(!edits.size||window.confirm('Leave and discard unsaved edits?'))navigate('/users');},'quiet'),
    button('CSV editor',()=>{if(!edits.size||window.confirm('Leave and discard unsaved edits?'))navigate('/users/update-bulk?format=csv');})]);
  const workspace=panel({title:'Subscriber information',actions:[actions],className:'cb-panel'},warning,editView,previewView);
  root.append(header,workspace);main.replaceChildren(root);
  function updateCount(){
    onDraft(edits.size>0||phase!=='edit');
    status.textContent=selected.size+' selected · '+edits.size+' / '+limit+' edited';
    reset.disabled=!edits.size;review.disabled=!edits.size||phase!=='edit';
    fill.hidden=!selected.size;fillButton.disabled=!selected.size;
    const count=visible.filter(r=>selected.has(r.id)).length;
    box.indeterminate=count>0&&count<visible.length;box.checked=count>0&&count===visible.length;box.disabled=!visible.length;
  }
  function changeScope(){page=0;scope=filter.value;render();}
  filter.addEventListener('change',changeScope);search.addEventListener('input',changeScope);
  size.addEventListener('change',()=>{pageSize=Number(size.value);page=0;render();});
  box.addEventListener('change',()=>{
    if(box.checked&&new Set([...selected,...visible.map(r=>r.id)]).size>limit){alert(limitMessage);updateCount();return;}
    for(const r of visible)if(box.checked)selected.add(r.id);else selected.delete(r.id);
    alert('');render();
  });
  // This action has its own confirmation and request. It never uses the selection or profile draft.
  function editPassword(row,trigger){
    if(phase!=='edit'||!active())return;
    if(edits.get(row.id)?.username){alert('Save or undo the username change first.');return;}
    alert('');
    const {id,username,revision}=row;
    const message=el('p',{role:'alert',class:'rf-message error',hidden:true});
    const savePassword=button('Save password',null,{variant:'primary',type:'submit'});
    const field={type:'password',required:true,wide:true,autocomplete:'new-password',revealPassword:true,props:{maxlength:256}};
    const editor=form([
      {...field,name:'password',label:'New PPP password'},
      {...field,name:'confirm',label:'Confirm new password'}
    ],{actions:[button('Cancel',()=>modal.close()),savePassword],onSubmit:submit});
    const clear=()=>{for(const input of editor.controls.values()){input.value='';input.type='password';}};
    const modal=dialog('Set PPP password',[
      el('div',{class:'cb-account'},icon('lock'),el('b',{dir:'auto'},username),el('span',{dir:'auto'},row.name)),
      el('p',{class:'cb-instructions'},'This saves immediately for this user only. Update the password on their router before it reconnects.'),
      message,editor
    ],{className:'cb-password',onClose:()=>{clear();modal.remove();if(active())trigger.focus();}});
    modal.addEventListener('cancel',event=>{if(savePassword.disabled)event.preventDefault();});
    root.append(modal);modal.showModal();editor.controls.get('password').focus();
    async function submit(values){
      if(savePassword.disabled||!active()||!modal.open)return;
      clear();
      if(!values.password||values.password!==values.confirm){
        message.textContent='Enter the same new password in both fields.';
        message.hidden=false;editor.controls.get('password').focus();return;
      }
      message.hidden=true;savePassword.disabled=true;savePassword.textContent='Saving…';modal.inert=true;
      try{
        const result=await request('/users/'+encodeURIComponent(id),{method:'PATCH',body:{expected_username:username,revision,password:values.password}});
        if(!active())return;
        if(result?.user?.id!==id||result.user.username!==username||!Number.isSafeInteger(result.revision)||result.revision!==revision+1)throw Error();
        row.revision=result.revision;row.provisioning_required=false;
        trigger.setAttribute('aria-label','Change PPP password for '+username);
        trigger.replaceChildren(icon('lock'),el('span',{},'Change'));
        toast('PPP password saved for '+username+'.');
      }catch(error){
        if(active())alert(error?.status===409?'This account changed. Reload the directory before trying again.':
          [403,404].includes(error?.status)?'You cannot change the password for this account.':
          [400,422].includes(error?.status)?'The new password was rejected. Check its length and characters.':
          'Could not confirm the password change. Reload the directory before trying again.');
      }finally{clear();modal.inert=false;modal.close();}
    }
  }
  function rowView(row,fields){
    const id=row.id;
    const tr=el('tr',{class:edits.has(id)?'is-edited':''});
    const check=el('input',{type:'checkbox',checked:selected.has(id),'aria-label':'Select '+row.username});
    check.addEventListener('change',()=>{
      if(check.checked&&selected.size>=limit){check.checked=false;alert(limitMessage);return;}
      if(check.checked)selected.add(id);else selected.delete(id);
      alert('');if(scope==='selected')render();else updateCount();
    });
    const undo=button('Undo',()=>{edits.delete(id);alert('');render();},{variant:'quiet',disabled:!edits.has(id),'aria-label':'Undo edits for '+row.username});
    tr.append(el('td',{},check),el('th',{scope:'row'},el('div',{class:'cb-id'},el('span',{class:row.online?'cb-dot online':'cb-dot',title:row.online?'Online':'Offline','aria-label':row.online?'Online':'Offline',role:'img'}),el('b',{title:row.username},row.username)),el('small',{},row.plan_name||'—')));
    if(group===0){
      const action=row.provisioning_required?'Set':'Change';
      const edit=button(action,()=>editPassword(row,edit),{icon:'lock','aria-label':action+' PPP password for '+row.username,'aria-haspopup':'dialog'});
      tr.append(el('td',{class:'cb-credential'},row.line_cancelled?el('span',{},'Cancelled'):edit));
    }
    for(const k of fields){
      const input=control(k,draft.value(id,k),columns[k]+' for '+row.username);
      if(k==='username'&&(!admin||row.online)){
        input.disabled=true;input.title=admin?'Wait for this subscriber to go offline.':'Administrator only';
      }
      const changed=()=>Object.hasOwn(edits.get(id)||{},k);
      const td=el('td',{class:changed()?'is-changed':''},input);
      input.addEventListener(k==='line_type'?'change':'input',()=>{
        try{
          draft.set(id,k,input.value);
          td.classList.toggle('is-changed',changed());tr.classList.toggle('is-edited',edits.has(id));
          undo.disabled=!edits.has(id);alert('');updateCount();
        }catch(e){input.value=draft.value(id,k);alert(e);}
      });
      tr.append(td);
    }
    tr.append(el('td',{},undo));return tr;
  }
  function render(){
    const q=clean(search.value).toLowerCase();
    const found=all.filter(r=>{
      if(scope==='selected'&&!selected.has(r.id)||scope==='dirty'&&!edits.has(r.id)||scope==='offline'&&r.online||scope==='online'&&!r.online)return false;
      return !q||[r.username,r.name,r.reseller_name,r.plan_name,r.mobile,r.address,r.switch_name,...Object.values(edits.get(r.id)||{})].some(v=>v&&v.toLowerCase().includes(q));
    });
    const pages=Math.max(1,Math.ceil(found.length/pageSize));page=Math.min(page,pages-1);
    visible=found.slice(page*pageSize,(page+1)*pageSize);
    nav.replaceChildren(...groups.map(([title],index)=>button(title,()=>{group=index;render();},{variant:'quiet','aria-pressed':String(index===group)})));
    const fields=groups[group][1].filter(k=>admin||k!=='username');
    const titles=[box,'Current user',...(group===0?['PPP password']:[]),...fields.map(k=>columns[k]),''];
    const headerRow=el('tr',{},...titles.map(v=>el('th',{scope:'col'},v)));
    const table=el('table',{class:'cb-table cb-group-'+group,'aria-label':'Edit '+groups[group][0].toLowerCase()},
      el('thead',{},headerRow),el('tbody',{},...visible.map(row=>rowView(row,fields))));
    grid.replaceChildren(table);grid.scrollTop=0;grid.scrollLeft=0;
    if(!visible.length)grid.append(el('p',{class:'cb-empty'},all.length?'No matching users. Change your search or filter.':'No users are available.'));
    footer.replaceChildren(el('span',{},label(found.length,'user')),button('Select all matching',()=>{
      if(new Set([...selected,...found.map(r=>r.id)]).size>limit){alert(limitMessage);return;}
      for(const row of found)selected.add(row.id);
      alert('');render();
    },{disabled:!found.length}),size,
      button('Previous',()=>{page--;render();},{disabled:page===0}),el('span',{},(page+1)+' / '+pages),
      button('Next',()=>{page++;render();},{disabled:page+1>=pages}));
    updateCount();
  }
  function busy(value){
    onBusy(value);
    root.inert=value;root.setAttribute('aria-busy',String(value));
    if(value)root.setAttribute('data-wait','');else root.removeAttribute('data-wait');
  }
  let reviewed=null;
  function showError(e,rows,summary=''){
    const index=e?.row_index??(Number(/^Row (\d+)/.exec(e?.message)?.[1])-1);
    const login=rows[index]?.original_username;
    alert(summary+(login?login+' · ':'')+(e?.message||'The request could not be confirmed.'));
    if(e?.pendingIntent)reviewPending?.(e.pendingIntent);
  }
  function edit(){
    reviewed=null;phase='edit';previewView.replaceChildren();actions.replaceChildren(buttons);
    editView.hidden=false;alert('');render();
  }
  function reviewBatches(batches,total){
    let index=0;
    const changes=batches.reduce((sum,b)=>sum+b.items.reduce((n,item)=>n+item.changes.length,0),0);
    const renames=batches.some(b=>b.rows.some(r=>r.username));
    const back=button('Back to editing',()=>{
      if(active()&&phase==='preview'&&reviewed===batches){edit();review.focus();}
    });
    const apply=button('Save all changes',()=>save(batches,total),{variant:'primary',icon:'check'});
    const summary=el('p',{class:'cb-summary',role:'status'},label(changes,'change')+' across '+label(total,'user')+'. Nothing has been saved yet.');
    const body=el('tbody'),pager=el('div',{class:'cb-foot',hidden:batches.length===1});
    const scroll=el('div',{class:'cb-scroll'},el('table',{class:'cb-table cb-preview','aria-label':'Review subscriber changes'},
      el('thead',{},el('tr',{},...['User','Field','Before','After'].map(t=>el('th',{scope:'col'},t)))),body));
    function pageReview(){
      const details=batches[index].items.flatMap(item=>item.changes.map(({field,before,after})=>el('tr',{},
        el('th',{scope:'row'},source.get(item.id).username),el('td',{},columns[field]),el('td',{dir:'auto'},before||'—'),el('td',{dir:'auto'},after||'—'))));
      body.replaceChildren(...details);scroll.scrollTop=0;
      pager.replaceChildren(button('Previous group',()=>{index--;pageReview();},{disabled:index===0}),
        el('span',{},'Group '+(index+1)+' / '+batches.length),
        button('Next group',()=>{index++;pageReview();},{disabled:index===batches.length-1}));
    }
    pageReview();
    previewView.replaceChildren(summary,
      el('div',{class:'cb-hint',hidden:batches.length===1},icon('info'),'Save all processes every group in order. If one fails, earlier groups stay saved.'),
      el('div',{class:'cb-hint',hidden:!renames},icon('info'),'Update the login on each affected router before its next connection.'),
      pager,scroll);
    editView.hidden=true;phase='preview';reviewed=batches;actions.replaceChildren(back,apply);
    return back;
  }
  async function preview(){
    if(!active()||actor.read_only||phase!=='edit'||!edits.size)return;
    let rows=[],back;
    try{
      const batches=profileBatches(draft.rows());
      phase='previewing';alert('');busy(true);review.disabled=true;
      for(const [i,batch] of batches.entries()){
        if(!active())return;
        if(actor.read_only)throw Error('You need edit access to change subscriber information.');
        rows=batch.rows;status.textContent='Checking group '+(i+1)+' of '+batches.length+'…';
        const result=await request('/users/bulk',{method:'POST',body:{mode:'profile',dry_run:true,rows}});
        if(!active())return;
        batch.items=checkedItems(result,batch,true);
      }
      back=reviewBatches(batches,edits.size);
    }catch(e){
      if(!active())return;
      phase='edit';showError(e,rows,'No changes saved. ');
    }finally{
      busy(false);
      if(active()){updateCount();back?.focus();}
    }
  }
  async function save(batches,total){
    if(!active()||actor.read_only||phase!=='preview'||reviewed!==batches)return;
    phase='saving';reviewed=null;busy(true);alert('');
    const progress=el('p',{role:'status',class:'cb-summary'});
    previewView.replaceChildren(progress);actions.replaceChildren();
    let confirmed=0,rows=[],sent=false;
    try{
      for(const [i,batch] of batches.entries()){
        if(!active())return;
        if(actor.read_only)throw Error('You need edit access to change subscriber information.');
        rows=batch.rows;
        progress.textContent=confirmed+' of '+total+' saved. Saving group '+(i+1)+' of '+batches.length+'…';
        const body={mode:'profile',dry_run:false,rows,request_id:crypto.randomUUID()};
        sent=true;
        const result=await request('/users/bulk',{method:'POST',body});
        if(!active())return;
        const items=checkedItems(result,batch,false);
        for(const item of items){
          const record=source.get(item.id);
          for(const change of item.changes)record[change.field]=change.after;
          record.revision=item.revision;
          edits.delete(item.id);selected.delete(item.id);
        }
        confirmed+=rows.length;sent=false;
      }
      selected.clear();search.value='';filter.value=scope='all';page=0;
      edit();toast('Saved changes for '+label(confirmed,'user')+'.');
    }catch(e){
      if(!active())return;
      const unknown=sent&&(e?.pendingIntent||!(e?.status>=400&&e.status<500&&e.status!==408));
      const summary=confirmed+' confirmed saved · '+(unknown?rows.length+' unconfirmed · ':'')+(total-confirmed-(unknown?rows.length:0))+' unprocessed. ';
      if(unknown){
        // Never offer a second save of a group whose result is unknown.
        phase='unknown';onDraft(false);
        previewView.replaceChildren(el('p',{class:'cb-summary'},'Verify the affected users in the list before making further changes.'),
          button('Return to user list',()=>navigate('/users')));
      }else edit();
      showError(e,rows,summary);
    }finally{busy(false);}
  }
  render();
}
