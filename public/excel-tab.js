import {saveImportedCopies} from './personal-copy.js';
import {pppReview} from './ppp-setup.js';
import {resellerCaption} from './reseller-caption.js';
import {referenceElement as el,referenceButton as button,referencePanel as panel,referenceTable as table,referenceIcon as icon} from './reference-layout.js';
import {clientSheets,readClients,groupRows,fieldTitle,listUsersRows} from './client-excel.js';
import {selectedDirectory} from './user-selection.js';
import {writeXlsx,readXlsx} from './subscriber-xlsx.js';

const format=(amount,currency)=>new Intl.NumberFormat('en-US',{style:'currency',currency}).format(amount/100);
const count=n=>n.toLocaleString()+' client'+(n===1?'':'s');
const tableColumns=labels=>Object.entries(labels).map(([key,label])=>({key,label,filter:false}));
const workbookMime='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

export function excelTab({actor,api,request,mode,inlinePasswords=false,listImport=false,active,dirty,onSaved,reviewPending,lock,selectedRows=[]}){
  let adding=mode==='create',vendor=false;
  const status=el('p',{class:'ex-status',role:'status','aria-live':'polite'});
  const host=el('div',{class:'ex-review'});
  const download=button('Download clients',()=>run(exportList),{icon:'download',variant:'primary'});
  const blank=button('Blank template',()=>run(()=>exportList(true)),{variant:'quiet'});
  const input=el('input',{type:'file',accept:'.xlsx',hidden:true,'aria-label':'Choose Excel workbook'});
  const upload=button('Upload Excel',()=>{input.value='';input.click();});
  const actions=el('div',{class:'ex-buttons'},download,adding?blank:null,upload,input);
  const note=el('div',{class:'ex-how'},el('span',{class:'ex-mark'},icon('grid')),
    el('div',{},el('h3',{},listImport?'Import ListUsers.xlsx':adding?'Add clients from Excel':'Edit clients in Excel'),
      selectedRows.length?el('p',{},selectedRows.length.toLocaleString()+' selected users only.'):null,
      el('p',{},listImport?'Upload your export to compare usernames and review changes before saving.':adding?'Append new rows with a username, customer name and service. Leave the three gray columns empty.':
        'Edit the blue columns on the Clients sheet. Keep the gray columns unchanged. Removing rows never deletes clients.')));
  const info=el('details',{class:'ex-guide'},el('summary',{},'Workbook details'),
    el('p',{},(selectedRows.length?'Only the selected clients are included.':'The full list includes all non-archived clients you can access, regardless of filters.')+' Login parameters, service, billing, network and usage sheets are for reference. Passwords are excluded.'),
    el('p',{},adding?'Check service and reseller names against the reference sheets. Review charges for each group of up to 100. After adding clients, use Add and edit bulk users.':
      'Clearing an optional field clears its saved value. Only administrators can rename offline clients. Services and resellers can only be assigned to new clients here.'),
    el('p',{},'Save as .xlsx without formulas, links or extra columns. Keep the file private. Download a fresh copy after saving.'));
  const extras=el('div',{class:'ex-review ex-listusers'});
  const passwordArea=el('div',{hidden:true});
  passwordArea.style.scrollMarginTop='135px';
  const inline=inlinePasswords?pppReview({actor,api,active,dirty,selectedRows,onCancel:()=>{passwordFile=null;passwordStart.replaceChildren();},
    lock:value=>{if(busy)return;actions.inert=value;extras.inert=value;host.inert=value;passwordStart.inert=value;lock(value);},
    onSaved:()=>{passwordFile=null;onSaved();extras.replaceChildren();host.replaceChildren();passwordStart.replaceChildren();say('Upload again before making further profile changes.');}}):null;
  const passwordStart=el('div',{class:'ex-buttons'});
  let passwordFile=null,migrationFile=null,configured=0,copyWarning='';
  const clearPasswords=()=>{migrationFile=null;passwordFile=null;inline?.reset();passwordStart.replaceChildren();passwordArea.replaceChildren();passwordArea.hidden=true;};
  function offerPasswords(file,profiles){
    passwordFile=file;
    passwordArea.hidden=false;
    passwordStart.replaceChildren(el('span',{class:'ex-caption'},profiles?'Save profile changes first. Password review includes all eligible matches, independently of profile checkboxes.':'Exact username matches only. Blank passwords keep the current value.'));
    passwordArea.replaceChildren(passwordStart,inline.node);
  }
  const guide=actor.role==='admin'?el('p',{class:'ex-caption'},'ListUsers.xlsx · '+(adding?'Add missing usernames only. Existing users are skipped.':'Match exact usernames. Preview replacements and new users separately.')+' Blank cells preserve saved values. Invalid MAC addresses and N/A are ignored. Profile edits exclude passwords, balances and prices.'):null;
  const view=el('div',{class:'ex-work'},panel({label:'Excel workbook'},el('div',{class:'ex-tools'},note,actions),guide,inline?el('p',{class:'ex-caption'},'Upload ListUsers.xlsx or a sheet with Username and Password text columns to review PPP passwords here.'):null,info,status),extras,host,passwordArea);
  view.clearPasswords=clearPasswords;
  const addNames=new Map();
  let busy=false,confirmed=0,addStatus,unlockAdd;
  function say(text,error=false){
    if(addStatus&&adding){
      addStatus.textContent=text;
      addStatus.classList.toggle('error',error);
      if(error){if(!confirmed)unlockAdd?.();addStatus.scrollIntoView({block:'center'});}
    }
    status.textContent=text;status.classList.toggle('error',error);
  }
  async function run(action){
    if(busy||!active())return;
    busy=true;passwordArea.inert=true;actions.inert=true;extras.inert=true;host.inert=true;lock(true);view.setAttribute('aria-busy','true');
    try{await action();}
    catch(error){
      if(active()){
        const prefix=confirmed?count(confirmed)+' already saved. ':'';
        say(prefix+error.message,true);
        if(error.pendingIntent)reviewPending?.(error.pendingIntent);
      }
    }finally{busy=false;passwordArea.inert=false;actions.inert=false;extras.inert=false;host.inert=false;lock(false);view.removeAttribute('aria-busy');}
  }
  async function context(empty=false){
    const [data,plans,partners]=await Promise.all([
      empty?{items:[]}:request('/users/export?status=all&line_type=all'),
      api('/plans'),actor.role==='admin'?api('/resellers'):[]
    ]);
    if(!Array.isArray(data.items)||data.total!=null&&data.total!==data.items.length)throw Error('The full client list could not be loaded. Try again.');
    const users=selectedDirectory(data.items,selectedRows);
    const own=users.find(u=>u.reseller_id===actor.reseller_id);
    const resellers=actor.role==='admin'?partners:[{id:actor.reseller_id,login:own?.reseller_username||actor.reseller_username,name:own?.reseller_name||actor.reseller_name||'',status:own?.reseller_status}];
    return {actor,users,plans,resellers};
  }
  async function exportList(empty=false){
    say('Preparing Excel workbook…');
    const data=await context(empty);
    if(!active())return;
    const bytes=await writeXlsx(await clientSheets(data));
    if(!active())return;
    const url=URL.createObjectURL(new Blob([bytes],{type:workbookMime}));
    const link=el('a',{href:url,download:'Clients-'+(empty?'template':new Date().toISOString().slice(0,10))+'.xlsx'});
    document.body.append(link);link.click();link.remove();
    setTimeout(()=>URL.revokeObjectURL(url),30000);
    say(empty?'Blank workbook downloaded.':count(data.users.length)+' exported. Edit Clients and upload the same workbook here.');
  }
  input.addEventListener('change',()=>{
    const file=input.files?.[0];
    if(!file)return;
    input.value='';
    run(async()=>{
      addNames.clear();addStatus=unlockAdd=null;clearPasswords();host.replaceChildren();extras.replaceChildren();confirmed=0;adding=mode==='create';vendor=false;
      if(dirty())throw Error('Save or discard your table edits before uploading a workbook.');
      if(!/\.xlsx$/i.test(file.name)||file.size>24*1024*1024)throw Error('Choose a .xlsx workbook up to 24 MB.');
      say('Reading the workbook in this browser…');
      const sheets=await readXlsx(new Uint8Array(await file.arrayBuffer()));
      if(!active())return;
      const headers=sheets.length===1?sheets[0].rows[0]:null;
      if(inline&&sheets.length===1&&sheets[0].name==='Nexus PPP'){offerPasswords(file,false);return inline.reviewFile(file);}
      if(inline&&headers?.includes('Username')&&headers.includes('Password')){
        const profiles=actor.role==='admin'&&!selectedRows.length&&['Name','Service','Reseller','Blocked','Expiry'].every(key=>headers.includes(key));
        const col=headers.indexOf('Password');
        for(const row of sheets[0].rows.slice(1))row[col]='';
        if(profiles)migrationFile=file;
        offerPasswords(file,profiles);
        if(!profiles){say('Workbook ready. Review PPP passwords below.');return inline.reviewFile(file);}
      }
      say('Comparing with current clients…');
      const data=await context();
      if(sheets.length===1&&sheets[0].name!=='Clients'&&sheets[0].rows[0]?.includes('Blocked')){
        if(selectedRows.length)throw Error('Open Add and edit bulk users from Users to match the full directory.');
        vendor=true;
        await reviewListUsers(listUsersRows(sheets[0],data,adding),data);
        if(passwordFile&&active())await inline.reviewFile(passwordFile);
        return;
      }
      const {entries,unchanged,ignored}=await readClients(sheets,data,mode);
      if(!active())return;
      showIgnored(ignored);
      if(!entries.length){say((adding?'No new rows. ':'No changes. ')+count(unchanged)+' unchanged.');return;}
      await preview(groupRows(entries),unchanged,entries.length,new Map(data.resellers.map(r=>[r.id,resellerCaption(r.login||r.username||r.email,r.name)])));
    });
  });

  function showIgnored(ignored){
    if(!ignored.length)return;
    extras.append(el('details',{class:'ex-guide'},el('summary',{},'Invalid MAC addresses ignored · '+ignored.length),
      el('p',{},'Only the MAC field was ignored. Existing addresses are preserved. New users have no MAC address.'),
      table({rows:ignored,columns:tableColumns({row:'Row',user:'Username'}),search:'Search usernames',caption:'Ignored MAC fields'})));
  }
  async function reviewListUsers({entries,missing,skipped,unchanged,ignored},data){
    const report=(title,records,labels)=>panel(title+' · '+records.length,table({rows:records,columns:tableColumns(labels),pageSize:15,search:'Search '+title.toLowerCase(),caption:title}));
    const owners=new Map(data.resellers.map(r=>[r.id,resellerCaption(r.login||r.username||r.email,r.name)]));
    const edits=[],ready=[];
    const local=new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Beirut',dateStyle:'medium',timeStyle:'medium'});
    const display=(key,v)=>key==='valid_until'&&v?local.format(new Date(v)):v??'—';
    const groups=groupRows(entries);
    if(!adding)for(const [index,batch] of groups.entries()){
      if(!active())return;
      say('Checking matching usernames · '+(index+1)+' / '+groups.length);
      const result=await submit(batch,true);
      for(const [i,item] of result.items.entries()){
        const entry=batch[i],row=entry.row,user=entry.data.original_username;
        if(item.conflict){skipped.push({row,user,reason:item.conflict});continue}
        if(!item.changes.length){unchanged++;continue}
        ready.push(entry);
        for(const c of item.changes)edits.push({row,user,field:({plan_id:'Service',reseller_id:'Reseller',valid_until:'Expiry (Beirut)',status:'Account status'})[c.field]||fieldTitle(c.field),before:display(c.field,c.before),after:display(c.field,c.after)});
      }
    }
    if(!active())return;
    const notes=el('p',{class:'ex-caption'},'Review before saving. Excel expiry uses Asia/Beirut. Service changes can disconnect users, cancel scheduled renewals and reprice pending invoices. Blocking or changing expiry may end access. Changes save in batches of up to 100.');
    const summary=el('strong',{},ready.length+' to edit · '+missing.length+' new · '+unchanged+' unchanged or existing · '+skipped.length+' conflict'+(skipped.length===1?'':'s'));
    extras.replaceChildren(panel('Import review',summary,notes));
    showIgnored(ignored);
    if(skipped.length)extras.append(report('Skipped rows',skipped,{row:'Row',user:'Username',reason:'Reason'}));
    function choose(title,records,columns,action,verb){
      const tally=el('strong',{'aria-live':'polite'});
      function update(keys){
        tally.textContent=keys.length+' of '+records.length+' selected';
        action.disabled=!keys.length;
        action.textContent=verb+' '+keys.length+' user'+(keys.length===1?'':'s');
      }
      const grid=table({rows:records,columns,rowKey:r=>r.row,selectable:true,
        pageSize:15,search:'Search '+title.toLowerCase(),caption:title,onSelectionChange:update});
      const controls=el('div',{class:'ex-buttons'},button('Select all '+records.length,()=>grid.setSelected(records.map(r=>r.row))),
        button('Clear selection',()=>grid.clearSelection()),tally,action);
      const area=el('div',{},controls,grid);
      extras.append(panel(title,area));
      update([]);
      return {keys:()=>new Set(grid.getSelected()),lock:value=>{area.inert=value;}};
    }
    if(edits.length){
      const byRow=new Map();
      for(const e of edits){
        if(!byRow.has(e.row))byRow.set(e.row,{row:e.row,username:e.user,changes:[]});
        byRow.get(e.row).changes.push(e.field+' · '+e.before+' → '+e.after);
      }
      const save=button('Confirm edits for '+ready.length+' user'+(ready.length===1?'':'s'),()=>run(async()=>{
        const keys=editList.keys(),selected=ready.filter(e=>keys.has(e.row));
        if(!selected.length)return;
        editList.lock(true);
        let updated=0;
        for(const batch of groupRows(selected)){
          if(!active())return;
          await submit(batch,false,null,false);updated+=batch.length;onSaved();save.textContent=updated+' edits saved';say(updated+' users updated.');
        }
        save.textContent='Edits saved';
        if(passwordFile&&active())await inline.reviewFile(passwordFile);
      }),'primary');
      const editList=choose('Changes to matching users',[...byRow.values()],[
        ...tableColumns({row:'Row',username:'Username'}),
        {key:'changes',label:'Field · Current → New',filter:false,render:r=>el('div',{},...r.changes.map(text=>el('div',{},text)))}
      ],save,'Confirm edits for');
    }
    if(missing.length){
      for(const item of missing)addNames.set(item.row,item.reseller);
      extras.append(el('p',{class:'ex-caption'},'Import without charges keeps Excel expiry and blocked status. Review Add Bulk charges starts a new paid period. Migration imports PPP passwords from the same rows when provided.'));
      const startAdd=migrate=>run(async()=>{
        const keys=addList.keys();
        const candidates=missing.filter(item=>keys.has(item.row)).map(item=>({row:item.row,service:item.service,data:migrate?{...item.create,
          expiry_serial:Number(item.expiry),status:item.blocked==='1'?'suspended':!item.blocked||item.blocked==='0'?'active':'invalid'}:item.create}));
        if(!candidates.length)return;
        if(!addStatus){
          addStatus=el('p',{class:'ex-status',role:'alert'});
          add.parentElement.after(addStatus);
          unlockAdd=()=>addList.lock(false);
        }
        adding=true;confirmed=0;addList.lock(true);
        if(migrate){configured=0;copyWarning='';inline?.reset();passwordStart.replaceChildren();}
        try{await preview(groupRows(candidates),unchanged,candidates.length,owners,()=>addList.lock(false),migrate);host.style.scrollMarginTop='150px';host.scrollIntoView({block:'start'});}
        catch(e){addList.lock(false);throw e;}
      });
      const add=button('Review Add Bulk charges',()=>startAdd(false),{variant:'quiet'});
      const addList=choose('New users for Add Bulk',missing.map(r=>({...r,username:r.user})),
        tableColumns({row:'Row',username:'Username',name:'Customer',service:'Service',reseller:'Reseller',details:'Other details'}),add,'Review Add Bulk charges for');
      if(actor.role==='admin'&&!actor.read_only&&!actor.admin_view){
        const migrate=button('Import without charges',()=>startAdd(true),{variant:'primary'});
        const sync=()=>{migrate.disabled=add.disabled;};
        sync();new MutationObserver(sync).observe(add,{attributes:true,attributeFilter:['disabled']});
        add.before(migrate);
      }
    }
    say('Select users separately in each list. Select all includes every page, even hidden search results.');
  }
  async function submit(batch,dry,quote,isAdd=adding,migrate=false,setup=null){
    const body={mode:migrate?'migrate-new':vendor?(isAdd?'create':'listusers'):mode,dry_run:dry,rows:batch.map(e=>e.data)};
    if(!dry){
      inline?.reset();
      body.request_id=crypto.randomUUID();
      if(isAdd&&!migrate)body.batch_quote_token=quote;
      if(migrate&&setup){
        body.proof=setup.proof;
        if(setup.keep)body.personal_copy=true;
        body.rows=batch.map(({data,row})=>setup.values.has(row)?{...data,password:setup.values.get(row)}:data);
      }
    }
    let result;
    try{result=setup?await api('/reference/users/bulk',{method:'POST',body,timeoutMs:90000}):await request('/users/bulk',{method:'POST',body});}
    catch(error){
      const match=/^Row (\d+) — (.*)$/.exec(error.message);
      const entry=batch[error.row_index??(Number(match?.[1])-1)],row=entry?.row;
      if(isAdd&&row){
        const label=addNames.get(row);
        throw Error(['Excel row '+row,entry.data.username,label,match?.[2]||error.message,
          dry?'No users added or charged in this batch. Correct the issue or deselect the affected rows and review again.':'Check the user list before retrying.'].filter(Boolean).join(' · '));
      }
      if(row)throw Error('Clients row '+row+' · '+(match?.[2]||error.message));
      throw error;
    }
    if(!result?.atomic||result.total!==batch.length||result.items?.length!==batch.length||
       result.items.some((u,i)=>isAdd?u.username!==batch[i].data.username:u.id!==batch[i].data.id))
      throw Error('Could not verify the result. Download a fresh client list before continuing.');
    if(setup?.keep){
      try{
        const saved=result.items.flatMap((item,i)=>item.configured?[{id:item.id,password:body.rows[i].password}]:[]);
        if(!Array.isArray(result.copy_contexts)||saved.length!==setup.values.size)throw Error();
        await saveImportedCopies(actor,saved,result.copy_contexts);
      }catch{setup.warning=' Accounts saved, but browser copies could not be saved.';}
    }
    return result;
  }

  async function preview(groups,unchanged,total,owners,onCancel,migrate=false){
    const current=adding?groups.slice(0,1):groups;
    const rows=[],totals=new Map();
    let quote,expiry,requiresCode=false;
    const values=new Map();
    if(migrate&&migrationFile){
      if(!window.isSecureContext)throw Error('Use HTTPS to import PPP passwords.');
      const [sheet]=await readXlsx(new Uint8Array(await migrationFile.arrayBuffer()),{textOnly:'ppp'});
      const headers=sheet.rows[0],u=headers.indexOf('Username'),p=headers.indexOf('Password');
      if(u<0||p<0||new Set(headers).size!==headers.length)throw Error('Check workbook headers.');
      for(const {data,row} of current[0]){
        const cells=sheet.rows[row-1],value=cells?.[p]??'';
        if(cells?.[u]!==data.username)throw Error('Excel row '+row+' · Username mismatch. Check spaces and spelling.');
        if(value==='')continue;
        if(typeof value!=='string'||!value.trim()||value.length>256||/[\u0000-\u001f\u007f\uD800-\uDFFF]/u.test(value))throw Error('Excel row '+row+' · Invalid PPP password cell.');
        values.set(row,value);
      }
    }
    for(const [index,batch] of current.entries()){
      if(!active())return;
      say('Checking batch '+(index+1)+' of '+current.length+'…');
      const result=await submit(batch,true,null,adding,migrate);
      if(!active())return;
      if(migrate){
        requiresCode=result.requires_code;
        const local=new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Beirut',dateStyle:'medium',timeStyle:'medium'});
        result.items.forEach((item,i)=>{
          const {row,data,service}=batch[i];
          rows.push({row,user:item.username,ppp:values.has(row)?'Import':'Not set',name:data.name,service,reseller:addNames.get(row),expiry:local.format(new Date(item.valid_until)),status:item.status});
        });
      }else if(adding){
        if(!result.batch_quote_token||result.purchases?.length!==batch.length)throw Error('A complete purchase quote is required.');
        quote=result.batch_quote_token;expiry=Date.parse(result.expires_at);
        for(const [i,purchase] of result.purchases.entries()){
          const {data,row}=batch[i],item=result.items[i],{currency,amount_cents:amount,payment_mode:method}=purchase;
          if(!Number.isSafeInteger(amount)||!currency||!['reseller_wallet','unpaid_invoice'].includes(method)||
             (purchase.reseller_id||null)!==(data.reseller_id||null))throw Error('The purchase details changed. Upload again.');
          const action=method==='reseller_wallet'?'Wallet debit':'Unpaid invoice';
          const key=action+' · '+currency;
          totals.set(key,(totals.get(key)||0)+amount);
          rows.push({row,user:data.username,name:data.name,service:item.plan_name||data.plan_id,
            reseller:owners.get(data.reseller_id)||item.reseller_name||'Direct',action,amount:format(amount,currency),
            details:Object.entries(data).filter(([k])=>!['username','name','plan_id','reseller_id'].includes(k))
              .map(([k,v])=>fieldTitle(k)+' '+v).join(' · ')||'—'});
        }
      }else{
        for(const [i,item] of result.items.entries()){
          if(!item.changes?.length)throw Error('Incomplete change preview. Upload again.');
          for(const change of item.changes)rows.push({row:batch[i].row,user:batch[i].data.original_username,
            field:fieldTitle(change.field),before:String(change.before??'')||'—',after:String(change.after??'')||'—'});
        }
      }
    }
    const amount=adding?current[0].length:total;
    const billing=Array.from(totals,([key,v])=>key.split(' · ')[0]+' '+format(v,key.slice(-3))).join(' · ');
    const columns=tableColumns(migrate?{row:'Row',user:'Username',ppp:'PPP password',name:'Customer',service:'Service',reseller:'Reseller',expiry:'Expiry (Beirut)',status:'Account status'}:adding?{row:'Row',user:'Username',name:'Customer',service:'Service',reseller:'Reseller',action:'Billing',amount:'Amount',details:'Profile'}:
      {row:'Row',user:'Username',field:'Field',before:'Current',after:'New'});
    const admin=el('input',{type:'password',autocomplete:'current-password'});
    const code=el('input',{type:'password',autocomplete:'one-time-code',inputmode:'numeric'});
    const keep=el('input',{type:'checkbox',autocomplete:'off'});
    const proofFields=values.size?el('div',{class:'ex-buttons'},
      el('label',{},'Your dashboard password',admin),requiresCode?el('label',{},'Authentication code',code):null,
      el('label',{class:'ppp-replace'},keep,'Keep encrypted copies on this browser')):null;
    const confirm=button(migrate?'Confirm import without charges · '+amount:adding?'Confirm charges & add '+amount:'Save '+count(amount),()=>run(async()=>{
      if(adding&&!migrate&&(!Number.isFinite(expiry)||Date.now()>=expiry)){
        host.replaceChildren();await preview(groups,unchanged,total,owners,onCancel);return;
      }
      if(values.size&&(!admin.value||requiresCode&&!code.value)){(!admin.value?admin:code).focus();return;}
      const setup=values.size?{proof:{current_password:admin.value,...(requiresCode?{code:code.value}:{})},values,keep:keep.checked}:null;
      admin.value=code.value='';
      host.replaceChildren();
      for(const batch of current){
        if(!active())return;
        say('Saving '+count(confirmed+batch.length)+' of '+total+'…');
        await submit(batch,false,quote,adding,migrate,setup);
        if(setup){configured+=values.size;copyWarning=setup.warning||copyWarning;values.clear();}
        confirmed+=batch.length;onSaved();
      }
      if(!active())return;
      if(adding&&groups.length>1){await preview(groups.slice(1),unchanged,total,owners,onCancel,migrate);return;}
      if(adding&&addStatus)addStatus.parentElement.replaceChildren(addStatus);
      if(migrate){
        clearPasswords();
        say(count(confirmed)+' imported without charges. '+configured+' PPP passwords imported.'+copyWarning);
        return;
      }
      if(passwordFile&&active())await inline.reviewFile(passwordFile);
      say(count(confirmed)+(adding?' added. Set PPP passwords before clients connect. Use password review for eligible accounts.':' updated. Download a fresh list before editing again.'));
    }),{variant:'primary',icon:'check'});
    const cancel=button('Cancel',()=>{host.replaceChildren();if(!confirmed)onCancel?.();say(confirmed?count(confirmed)+' saved. Remaining rows cancelled.':'Preview cancelled. No changes saved.');},'quiet');
    const hint=migrate?'No reseller debit or invoice. Excel dates use Asia/Beirut. Past expiry dates stay expired. '+values.size+' PPP passwords will be imported. Blank cells leave PPP login disabled.':adding?'Review wallet debits and unpaid invoices. PPP login stays disabled until you set a password for each new client.':
      current.length>1?'Each group of up to 100 saves separately. If one fails, earlier groups remain saved.':'Only the changes below will be saved.';
    const report=table({rows,columns,rowKey:r=>r.row+'-'+(r.field||r.user),pageSize:15,search:'Search preview',caption:'Excel import preview'});
    host.replaceChildren(panel({title:migrate?'Review migration':adding?'Review charges':'Review changes',actions:[cancel,confirm]},
      billing?el('strong',{},billing):null,el('p',{class:'ex-caption'},hint),proofFields,report));
    say((confirmed?count(confirmed)+' saved. ':'')+(adding?count(amount)+' to add'+(groups.length>1?' · '+(total-confirmed-amount)+' queued':''):count(total)+' edited')+
      ' · '+unchanged.toLocaleString()+' unchanged.');
  }
  return view;
}
