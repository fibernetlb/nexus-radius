// Local page drafts only. Never persist cell data in browser storage.
const allowed = field => field?.name && !field.disabled && !field.readOnly &&
  !['section','password','hidden','file'].includes(field.type) &&
  !/(password|secret|token|credential|private_key|^__proto__$|^constructor$)/i.test(field.name);
const multiple = field => field.multiple || field.type==='multiselect';
const same = (a,b) => JSON.stringify(a)===JSON.stringify(b);
const choices = field => (field.options || []).map(opt=>Array.isArray(opt)?{value:opt[0],label:opt[1]}:typeof opt==='object'?opt:{value:opt,label:opt});
const rawValue = (field,row) => {
  const v=field.read ? field.read(row) : row[field.name];
  if (field.type==='checkbox') return Boolean(v);
  if (multiple(field)) return (v || []).map(String);
  if (v==null || v==='') return '';
  if (field.money) return String(v/100);
  if (field.type==='datetime-local') {
    const d=new Date(v);
    return Number.isFinite(d.getTime()) ? new Date(d.getTime()-d.getTimezoneOffset()*60000).toISOString().slice(0,16) : '';
  }
  return Array.isArray(v)?v.join(', '):String(v);
};
export function adminCellValue(field,raw,row) {
  if (!allowed(field)) throw Error('This field is read-only.');
  if (field.required && (Array.isArray(raw)?!raw.length:String(raw).trim()==='')) throw Error('Required');
  if (field.parse) return field.parse(raw,row);
  if (field.type!=='number'&&!field.money) return raw;
  if (raw==='') return null;
  const n=Number(raw);
  if (!Number.isFinite(n)||n<field.min||n>field.max) throw Error('Check the allowed range');
  if (!field.money) return n;
  if (!/^-?\d*(?:\.\d{1,2})?$/.test(raw)||!Number.isSafeInteger(Math.round(n*100))) throw Error('Use at most two decimal places');
  return Math.round(n*100);
}

// A row keeps its original revision even when a live table redraws behind it.
export function createAdminDrafts({actor, getKey=row=>row.id, save, saveAll, afterSave}) {
  if (actor?.role!=='admin'||actor.read_only) return null;
  const pending=new Map(), posted=new Map();
  let busy=false;
  function change(row,field,raw,warning='') {
    if (busy || !allowed(field)) return;
    const key=getKey(row);
    if (key==null || posted.has(key)) return;
    const entry=pending.get(key) || {row:{...row},changes:new Map()};
    // Extended profile fields can arrive after the first edit in this row.
    // Keep the original values and version for every field already loaded.
    if (entry.row.revision===row.revision) entry.row={...row,...entry.row};
    const original=rawValue(field,entry.row);
    if (!warning && same(raw,original)) entry.changes.delete(field.name);
    else {
      let value;
      try {value=adminCellValue(field,raw,entry.row);}
      catch(error){warning=error.message;}
      if (!warning && !field.parse && field.type==='number' && original!=='' && Number(original)===Number(raw)) entry.changes.delete(field.name);
      else entry.changes.set(field.name,{raw,value,warning,label:field.label||field.name});
    }
    if (entry.changes.size) pending.set(key,entry);
    else pending.delete(key);
  }
  async function commit(progress=()=>{}) {
    if (busy||!pending.size) return;
    if (actor.role!=='admin'||actor.read_only) throw Error('Full administrator access required.');
    const entries=[];
    for (const [key,{row,changes}] of pending) {
      for (const change of changes.values()) if (change.warning) throw Error((row.username||row.name||key)+' · '+change.label+' · '+change.warning);
      entries.push({key,row,patch:Object.fromEntries([...changes].map(([k,c])=>[k,c.value]))});
    }
    const saved=[],failures=[];
    busy=true;
    function done(entry) {
      saved.push(entry.row);
      posted.set(entry.key,pending.get(entry.key));
      pending.delete(entry.key);
      progress(saved.length,entries.length);
    }
    try {
      if (saveAll) {
        await saveAll(entries.map(({row,patch})=>({row,patch})));
        entries.forEach(done);
      } else for (const entry of entries) {
        try {await save(entry.row,entry.patch);done(entry);}
        catch(error){failures.push((entry.row.username||entry.row.name||entry.key)+' · '+error.message);}
      }
      if (saved.length) await afterSave?.(saved);
      return {saved:saved.length,failures};
    } finally {busy=false;}
  }
  return {change,commit,getKey,
    get busy(){return busy;},get count(){return pending.size;},get posted(){return posted.size;},
    locked:row=>posted.has(getKey(row)),discard(){if(!busy)pending.clear();},
    entry:(row,name)=>(pending.get(getKey(row))||posted.get(getKey(row)))?.changes.get(name)};
}
const active = new Set();
export function leaveAdminPage() {
  for (const grid of active) {
    if (!grid.connected()) {active.delete(grid);continue;}
    if (grid.busy()) return false;
    if (!window.confirm('Discard unsaved table changes and leave this page?')) return false;
    grid.reset();
  }
  return true;
}
if (typeof window!=='undefined') window.addEventListener?.('beforeunload',event=>{
  if ([...active].some(grid=>grid.connected())) {event.preventDefault();event.returnValue='';}
});
function control(field,raw) {
  const multi=multiple(field),select=field.type==='select'||multi;
  const input=document.createElement(select?'select':field.type==='textarea'?'textarea':'input');
  input.className='ae-input';
  input.setAttribute('aria-label',field.label||field.name);
  if (select) {
    input.multiple=!!multi;
    const values=multi?raw:[raw];
    const options=choices(field);
    for(const v of values) if(!options.some(o=>String(o.value)===v)) options.unshift({value:v,label:v||'Choose…'});
    for(const o of options) {
      const opt=document.createElement('option');
      opt.value=String(o.value);opt.textContent=o.label;opt.selected=values.includes(opt.value);opt.disabled=!!o.disabled;
      input.append(opt);
    }
    if(multi)input.size=Math.min(8,Math.max(3,options.length));
  } else {
    if(field.type!=='textarea') input.type=field.type||'text';
    for(const k of ['min','max','step','maxlength','minlength','pattern']) {
      const v=field[k]??field.props?.[k];
      if(v!=null)input.setAttribute(k,v);
    }
    if(field.type==='checkbox')input.checked=raw;
    else input.value=raw;
    input.autocomplete='off';
  }
  input.required=!!field.required;
  return input;
}

export function createAdminCells(options) {
  const drafts=createAdminDrafts(options);
  if(!drafts)return null;
  const {refresh,toast}=options;
  const bar=document.createElement('div'),hint=document.createElement('span'),apply=document.createElement('button'),discard=document.createElement('button');
  bar.className='ae-bar';hint.setAttribute('role','status');
  apply.type=discard.type='button';apply.textContent='Save all changes';discard.textContent='Discard';
  apply.className='ae-save';discard.className='ae-discard';bar.append(hint,discard,apply);
  const watchers=new WeakMap();
  let saving=false;
  const guard={connected:()=>bar.isConnected,busy:()=>saving,reset};
  function update(text,error=false) {
    const n=drafts.count;
    hint.textContent=text||(n?n+' '+(n===1?'record':'records')+' changed':'Click a shaded cell to edit');
    bar.classList.toggle('ae-error',error);
    bar.classList.toggle('ae-pending',!!n);
    apply.disabled=saving||!n;discard.disabled=saving;discard.hidden=!n;
    bar.setAttribute('aria-busy',String(saving));
    if (n||saving) active.add(guard);else active.delete(guard);
  }
  function redraw() {
    for(const node of document.querySelectorAll('.ae-cell')) watchers.get(node)?.();
  }
  function reset() {
    drafts.discard();update();redraw();
  }
  discard.onclick=()=>{
    if(saving)return;
    reset();
    if(drafts.posted)refresh?.();
  };
  apply.onclick=async()=>{
    if(saving||!drafts.count)return;
    saving=true;update('Saving…');
    let reload=false;
    try {
      const result=await drafts.commit((n,total)=>update('Saved '+n+' of '+total));
      if (!result)return;
      if (result.failures.length) {
        const msg=result.saved+' saved · '+result.failures.length+' unsaved · '+result.failures[0];
        update(msg,true);toast?.(msg,true);
      } else {
        update('Changes saved');toast?.('Changes saved');reload=true;
      }
    } catch(error) {
      update(error.message,true);toast?.(error.message,true);
    } finally {
      saving=false;update(hint.textContent,bar.classList.contains('ae-error'));redraw();
    }
    if (reload&&bar.isConnected) {
      try{await refresh?.();}catch(error){update('Saved. Reload this page to see changes.',true);toast?.(error.message,true);}
    }
  };
  function cell(row,field,display) {
    if (!allowed(field)||drafts.getKey(row)==null) return display??'—';
    const node=document.createElement('span'),name=field.name;
    node.className='ae-cell';
    const label=field.label||name;
    function render() {
      const change=drafts.entry(row,name),locked=drafts.locked(row);
      const raw=change?.raw;
      node.classList.toggle('ae-dirty',!!change&&!locked);
      node.classList.toggle('ae-invalid',!!change?.warning);
      node.classList.toggle('ae-done',locked);
      node.tabIndex=locked?-1:0;
      node.title=change?.warning||(locked?'Saved':field.help||'Click to edit '+label);
      let content=display;
      if(change) {
        content=raw;
        if(field.type==='checkbox')content=raw?'Yes':'No';
        else if(field.options){
          const labels=new Map(choices(field).map(o=>[String(o.value),o.label]));
          content=(Array.isArray(raw)?raw:[raw]).map(v=>labels.get(v)??v).join(', ');
        }
      }
      node.setAttribute('role','button');
      node.replaceChildren(content==null||content===''?'—':content);
      node.setAttribute('aria-label',label+' · '+node.textContent+(locked?' · saved':' · edit'));
    }
    function open(event) {
      if(event.target!==node&&event.target.closest?.('a,button,input,textarea,select'))return;
      event.stopPropagation();
      if(saving||drafts.locked(row)||node.classList.contains('ae-open'))return;
      const previous=drafts.entry(row,name);
      const before=previous?previous.raw:rawValue(field,row);
      const input=control(field,before);
      node.removeAttribute('role');node.removeAttribute('aria-label');node.tabIndex=-1;
      node.classList.add('ae-open');node.replaceChildren(input);
      const write=()=>{
        const raw=input.multiple?[...input.selectedOptions].map(o=>o.value):field.type==='checkbox'?input.checked:input.value;
        drafts.change(row,field,raw,input.validationMessage);update();
      };
      input.oninput=write;input.onchange=write;
      input.onblur=()=>{node.classList.remove('ae-open');render();};
      input.onkeydown=e=>{
        if(e.isComposing)return;
        if(e.key==='Escape'||(e.key==='Enter'&&field.type!=='textarea'&&!input.multiple)){
          e.preventDefault();e.stopPropagation();
          if(e.key==='Escape'){
            // Browsers fire change before blur when the input loses focus.
            // Do not let that final event reapply the cancelled value.
            input.oninput=input.onchange=null;
            drafts.change(row,field,before,previous?.warning);update();
          }
          input.blur();node.focus();
        }
      };
      input.focus();
      if(field.type==='checkbox')input.click();
      else if(input.select&&['text','tel','url','textarea',undefined].includes(field.type))input.select();
    }
    node.onclick=open;
    node.onkeydown=e=>{if(e.target===node&&['Enter',' '].includes(e.key)){e.preventDefault();open(e);}};
    watchers.set(node,render);render();return node;
  }
  function columns(cols,fields) {
    const byName=new Map(fields.filter(f=>f?.name).map(f=>[f.name,f]));
    return cols.map(c=>{
      const field=byName.get(c.key);
      return !field?c:{...c,render:(row,v=row[c.key])=>cell(row,field,c.render?c.render(row,v):v)};
    });
  }
  update();
  return {bar:()=>bar,columns,cell};
}
