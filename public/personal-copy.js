import {beirutStamp} from './beirut-date.js';
// Explicit opt-in. Only the value submitted by the operator
// can be saved. Account credentials are never requested back from the server.
import {referenceElement as el,referenceIcon} from './reference-layout.js';

const utf8=new TextEncoder();
const writable=actor=>!!actor?.id&&(actor.role==='admin'||actor.navigation_permissions?.includes('use_personal_copy'))&&!actor.read_only;
export function copyAddress(actor,kind,id){
  if(!writable(actor)||!['subscriber','reseller'].includes(kind)||!id)throw Error('Choose a single account.');
  return JSON.stringify(['nexus-personal-v1',actor.id,kind,id]);
}
async function entryKey(address,deviceKey,context,usage){
  if(!/^[a-f0-9]{64}$/.test(context)||deviceKey?.extractable!==false)throw Error('Invalid profile context.');
  return crypto.subtle.deriveKey({name:'HKDF',hash:'SHA-256',salt:utf8.encode(context),info:utf8.encode(address)},
    deviceKey,{name:'AES-GCM',length:256},false,[usage]);
}
export async function sealEntry(address,value,context){
  if(typeof value!=='string'||!value||value.length>(JSON.parse(address)[2]==='reseller'?1024:256))throw Error('Missing entry.');
  const random=crypto.getRandomValues(new Uint8Array(32));
  const key=await crypto.subtle.importKey('raw',random,'HKDF',false,['deriveKey']);
  random.fill(0);
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const cipher=await entryKey(address,key,context,'encrypt');
  const data=await crypto.subtle.encrypt({name:'AES-GCM',iv},cipher,utf8.encode(JSON.stringify({value,saved:Date.now()})));
  return {key,iv,data};
}
export async function openEntry(address,{key,iv,data},context){
  if(iv?.length!==12||!data?.byteLength||data.byteLength>4096)throw Error('Invalid local copy.');
  const cipher=await entryKey(address,key,context,'decrypt');
  const result=await crypto.subtle.decrypt({name:'AES-GCM',iv},cipher,data);
  return JSON.parse(new TextDecoder().decode(result));
}

// IndexedDB can clone non-extractable CryptoKeys. No plaintext fallback.
async function openStore(){
  const db=await new Promise((resolve,reject)=>{
    const request=indexedDB.open('nexus-personal-entries',1);
    request.onupgradeneeded=()=>request.result.createObjectStore('entries');
    request.onerror=()=>reject(request.error);
    request.onsuccess=()=>resolve(request.result);
  });
  return db;
}
export async function saveImportedCopies(actor,rows,contexts){
  if(actor?.role!=='admin'||actor.admin_view||actor.read_only||!actor.id)throw Error('Administrator required.');
  const saved=rows.filter(row=>Object.hasOwn(row,'password'));
  if(!saved.length||contexts&&contexts.length!==saved.length)throw Error('Invalid copy selection.');
  const entries=[];
  // Finish encryption before starting one atomic IndexedDB transaction.
  for(let start=0;start<saved.length;start+=32){
    entries.push(...await Promise.all(saved.slice(start,start+32).map(async(row,i)=>{
      const address=copyAddress(actor,'subscriber',row.id);
      return [address,contexts?await sealEntry(address,row.password,contexts[start+i]):null];
    })));
  }
  const db=await openStore();
  try{
    await new Promise((resolve,reject)=>{
      const tx=db.transaction('entries','readwrite'),store=tx.objectStore('entries');
      tx.oncomplete=()=>resolve();
      tx.onabort=()=>reject(tx.error);
      try{for(const [key,value] of entries)value?store.put(value,key):store.delete(key);}
      catch(error){tx.abort();reject(error);}
    });
  }finally{db.close();}
}
async function stored(address,action,value){
  const db=await openStore();
  try{
    return await new Promise((resolve,reject)=>{
      const tx=db.transaction('entries',['get','exists'].includes(action)?'readonly':'readwrite');
      const rows=tx.objectStore('entries');
      const request=action==='put'?rows.put(value,address):action==='remove'?rows.delete(address):
        action==='exists'?rows.count(address):rows.get(address);
      tx.oncomplete=()=>resolve(request.result);
      tx.onabort=()=>reject(tx.error);
    });
  }finally{db.close();}
}

function reveal(host,opened,forget){
  const close=el('button',{type:'button',class:'pc-primary'},'Hide');
  const remove=el('button',{type:'button'},'Forget copy');
  const box=el('dialog',{class:'pc-dialog','aria-label':'My saved copy'},
    el('h2',{},'My saved copy'),
    el('p',{},'Saved '+beirutStamp(opened.saved)+'. This personal copy may differ from the current login. It hides in 30 seconds.'),
    el('bdi',{class:'pc-entry'},opened.value),el('div',{class:'pc-actions'},remove,close));
  const conceal=()=>{if(document.hidden)finish();};
  const observer=new MutationObserver(()=>{if(!host.isConnected)finish();});
  const timer=setTimeout(finish,30000);
  function finish(){
    clearTimeout(timer);
    observer.disconnect();
    window.removeEventListener('pagehide',finish);
    window.removeEventListener('hashchange',finish);
    document.removeEventListener('visibilitychange',conceal);
    box.replaceChildren();
    if(box.open)box.close();
    box.remove();
  }
  remove.onclick=async()=>{
    if(!window.confirm('Forget this copy on this browser? The account password stays unchanged.'))return;
    finish();
    try{await forget();}catch{window.alert('The copy could not be removed. Check browser storage.');}
  };
  close.onclick=finish;
  box.addEventListener('close',finish,{once:true});
  document.body.append(box);
  window.addEventListener('pagehide',finish);
  window.addEventListener('hashchange',finish);
  document.addEventListener('visibilitychange',conceal);
  observer.observe(document.body,{childList:true,subtree:true});
  box.showModal();
  close.focus();
}
export function personalCopy(input,{actor,api,kind,id,inlineEye=false}){
  if(!writable(actor)||!input||!globalThis.crypto?.subtle)return;
  try{if(!globalThis.indexedDB)return;}catch{return;}
  const host=input.closest('.rf-field,.field');
  if(!host)return;
  const keep=el('input',{type:'checkbox',autocomplete:'off'});
  const opt=el('label',{class:'pc-choice',hidden:true},keep,'Keep my encrypted copy on this browser');
  const notice=el('small',{class:'rf-field-help',hidden:true,role:'status'});
  const warn=message=>{notice.textContent=message;notice.hidden=false;};
  async function binding(recordId){
    const data=await api('/reference/personal-copy/context',{method:'POST',body:{kind,id:recordId}});
    if(!writable(actor)||data.operator_id!==actor.id)throw Error('Account changed.');
    return data.context;
  }
  const view=el('button',{type:'button',class:'profile-password-change pc-view',hidden:true,
    'aria-label':'Show my saved copy',title:'Show my saved copy'},referenceIcon('eye'),'My saved copy');
  const wrapper=inlineEye&&input.closest('.password-visibility');
  const eye=wrapper&&wrapper.querySelector('.password-visibility-button');
  if(eye){
    host.append(opt,notice);
    eye.addEventListener('click',event=>{
      if(input.value)return;
      event.stopImmediatePropagation();
      wrapper.hidePassword();
      if(view.hidden)warn('No personal copy saved in this browser. Leave blank to keep the current password.');
      else view.click();
    },true);
    input.addEventListener('input',()=>{if(!input.value)wrapper.hidePassword();});
  }else host.append(view,opt,notice);
  if(id){
    const address=copyAddress(actor,kind,id);
    stored(address,'exists').then(count=>{view.hidden=!count;}).catch(()=>warn('Browser storage unavailable.'));
    view.onclick=async()=>{
      if(view.disabled||view.hidden)return;
      view.disabled=true;
      try{
        const context=await binding(id);
        const opened=await openEntry(address,await stored(address,'get'),context);
        if(host.isConnected&&!document.hidden&&!view.hidden)
          reveal(host,opened,async()=>{await stored(address,'remove');view.hidden=true;});
      }catch{warn('This local copy is unavailable for the current sign-in.');}
      finally{view.disabled=false;}
    };
  }
  input.addEventListener('input',()=>{
    opt.hidden=input.disabled||!input.value;
    if(opt.hidden){keep.checked=false;notice.hidden=true;}
  });
  keep.addEventListener('change',()=>{
    if(keep.checked)warn('Anyone using your signed-in dashboard here can view this copy. Clearing browser data removes it.');
    else notice.hidden=true;
  });
  // Invoked only after the individual account save has succeeded. Never turn
  // a local-storage failure into a second account change or wallet charge.
  return async(recordId,manualEntry)=>{
    if(!manualEntry||!recordId||(id&&recordId!==id))return;
    const selected=keep.checked;
    keep.checked=false;
    view.hidden=true;
    try{
      const address=copyAddress(actor,kind,recordId);
      if(id)await stored(address,'remove');
      if(!selected)return;
      const sealed=await sealEntry(address,manualEntry,await binding(recordId));
      await stored(address,'put',sealed);
    }catch{
      if(host.isConnected)window.alert(selected?'Account saved. The personal copy could not be saved on this browser.':'Account saved. An older local copy may still be present.');
    }
  };
}
