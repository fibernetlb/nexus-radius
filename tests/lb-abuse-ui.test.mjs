import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate} from 'node:timers/promises';
import {showLbAbuse,trafficSheet,trafficDatesSheet} from '../public/lb-abuse.js';

// Exercise the real table, form, dialog and tab controls with a synthetic API.
class Element {
  constructor(tag){this.tag=tag;this.children=[];this.events={};this.style={};this.value='';this.classes=new Set();this.classList={contains:name=>this.classes.has(name),toggle:(name,force)=>{if(force??!this.classes.has(name))this.classes.add(name);else this.classes.delete(name);}};}
  append(...nodes){for(const n of nodes){if(n instanceof Element)n.parent=this;this.children.push(n);}}
  get options(){return this.children;}
  replaceChildren(...nodes){this.children=[];this.append(...nodes);}
  remove(){this.parent.children=this.parent.children.filter(n=>n!==this);}
  get textContent(){return this.children.map(c=>c.textContent??c).join('');}
  set textContent(value){this.replaceChildren(value);}
  setAttribute(key,value){this[key]=key==='hidden'||String(value);}
  addEventListener(key,fn){this.events[key]=fn;}
  emit(key){return this.events[key]?.({target:this,currentTarget:this,preventDefault(){}});}
  reportValidity(){return true;}
  showModal(){this.open=true;}
  close(){this.open=false;this.emit('close');}
  *tree(){yield this;for(const n of this.children)if(n instanceof Element)yield* n.tree();}
  find(tag,label){return [...this.tree()].find(n=>n.tag===tag&&(!label||n.textContent===label));}
}

const base='/load-balance/abuse';
const settings={revision:4,enabled:false,threshold_percent:150,consecutive_days:5,fup_level:1,available_levels:[1,3],peak_start:'',peak_end:'',download_kbps:null,timezone:'Asia/Beirut'};
const user={id:'a/b',subscriber_id:'one',username:'active.one',detected_at:'2031-01-06T05:00:00Z',valid_until:'2031-02-05T10:00:00Z',
  status:'active',threshold_percent:150,consecutive_days:5,fup_level:2,first_day:'2031-01-01',last_day:'2031-01-05',peak_active:false};
async function fixture(t,{actor={role:'admin'},onUser,handle}={}){
  const document={createElement:t=>new Element(t),createElementNS:(_,t)=>new Element(t),createTextNode:String};
  for(const [name,value] of Object.entries({document,Node:Element})){
    const old=Object.getOwnPropertyDescriptor(globalThis,name);
    Object.defineProperty(globalThis,name,{configurable:true,value});
    t.after(()=>old?Object.defineProperty(globalThis,name,old):delete globalThis[name]);
  }
  const main=new Element('main'),calls=[],notices=[];
  const data={settings:{...settings},items:[{...user},{...user,id:'b',status:'expired',username:'expired.one'}]};
  const request=async(path,options={})=>{
    calls.push([path,options]);
    if(handle)return handle(path,options,data);
    assert.equal(path,base);return data;
  };
  await showLbAbuse({main,actor,request,onUser,toast:message=>notices.push(message)});
  return {main,calls,notices,click:label=>main.find('button',label).emit('click')};
}

test('LB Detection does not query or expose abuse cases to resellers or read-only accounts',async t=>{
  for(const actor of [{role:'reseller'},{role:'admin',read_only:true},{role:'admin',admin_view:{id:1}}]){
    const {main,calls}=await fixture(t,{actor});
    assert.equal(calls.length,0);
    assert.match(main.textContent,/Only full administrators/);
    assert.equal(main.find('button'),undefined);
  }
});

test('The Settings tab submits a typed, revision-checked overnight rule and refreshes once',async t=>{
  const saving=Promise.withResolvers();
  const {main,click,calls,notices}=await fixture(t,{handle:async(path,{body},data)=>{
    if(path===base)return data;
    await saving.promise;data.settings={...settings,...body,revision:5};return {ok:true};
  }});
  assert.match(main.textContent,/peak limits are off/);
  click('Settings');
  const form=main.find('form'),input=name=>form.controls.get(name);
  assert.equal(input('enabled').checked,false);
  assert.equal(input('download_kbps'),undefined);
  assert.deepEqual(input('fup_level').children.map(o=>o.textContent),['FUP 1','FUP 3']);
  input('fup_level').value='3';
  input('enabled').checked=true;input('enabled').emit('change');
  assert.ok(input('peak_start').required&&input('peak_end').required);
  input('peak_start').value='20:00';input('peak_end').value='01:59';
  input('threshold_percent').value='175';input('consecutive_days').value='7';
  form.emit('input');form.emit('submit');form.emit('submit');
  assert.equal(calls.length,2);
  assert.deepEqual(calls[1],[base+'/settings',{method:'POST',body:{revision:4,enabled:true,fup_level:3,threshold_percent:175,consecutive_days:7,
    peak_start:'20:00',peak_end:'01:59',services:{},group_costs:{},group_limits:{}}}]);
  assert.equal(main.find('button','Save settings').disabled,true);
  saving.resolve();await setImmediate();
  click('Abuse cases');
  assert.match(main.textContent,/175% of daily FUP 3 for 7 days/);
  assert.match(main.textContent,/20:00 to 01:59/);
  assert.equal(calls.length,3);
  assert.equal(notices.length,1);
});

test('A selected case loads daily usage on demand and its reset cannot affect the expired case',async t=>{
  const {main,click,calls}=await fixture(t,{handle:(path,options,data)=>{
    if(path===base)return data;
    if(path.endsWith('/days'))return {items:[{day:'2031-01-02',used_bytes:9e9,quota_bytes:6e9,percent:150}]};
    data.items[0].status='reset';return {ok:true};
  }});
  assert.equal(calls.length,1);
  assert.match(main.textContent,/active.one/);
  assert.doesNotMatch(main.textContent,/expired.one/);
  click('Daily usage');await setImmediate();
  assert.deepEqual(calls[1],[base+'/a%2Fb/days',{}]);
  const popup=main.find('dialog');
  assert.equal(popup.open,true);
  assert.match(popup.textContent,/FUP 2/);
  assert.match(popup.textContent,/9 GB.*6 GB150%/);
  popup.close();
  await click('Reset abuse');
  assert.deepEqual(calls[2],[base+'/a%2Fb/reset',{method:'POST',body:{}}]);
  assert.equal(calls.length,4);
  assert.match(main.textContent,/No matching abuse cases/);
  const picker=main.find('select');picker.value='all';picker.emit('change');
  assert.match(main.textContent,/active.oneReset/);
  assert.match(main.textContent,/expired.oneExpired/);
  assert.equal(main.find('button','Reset abuse'),undefined);
});

test('Failed reset keeps the case and shows a recoverable error',async t=>{
  const {main,click,calls,notices}=await fixture(t,{handle:(path,options,data)=>{
    if(path===base)return data;throw Error('Refresh to review this case.');
  }});
  await click('Reset abuse');
  assert.equal(calls.length,2);assert.equal(notices.length,0);
  assert.match(main.textContent,/Refresh to review this case/);
  assert.equal(main.find('button','Reset abuse').disabled,false);
  assert.match(main.textContent,/active.one/);
});

test('A removed FUP level remains visible and cannot be enabled by accident',async t=>{
  const {main,calls,click}=await fixture(t,{handle:(path,options,data)=>{
    data.settings.fup_level=4;
    return data;
  }});
  click('Settings');
  const form=main.find('form'),level=form.controls.get('fup_level');
  assert.equal(level.value,'4');
  assert.deepEqual(level.children.map(o=>o.textContent),['FUP 1','FUP 3','FUP 4 · No matching plan']);
  form.controls.get('enabled').checked=true;
  form.emit('submit');
  assert.match(main.textContent,/Select a FUP level available/);
  assert.equal(calls.length,1);
  form.controls.get('enabled').checked=false;
  form.emit('submit');await setImmediate();
  assert.deepEqual(calls[1],[base+'/settings',{method:'POST',body:{revision:4,enabled:false,fup_level:4,
    threshold_percent:150,consecutive_days:5,peak_start:'',peak_end:'',services:{},group_costs:{},group_limits:{}}}]);
});

test('Viewing updated cases preserves a settings draft until an explicit reload',async t=>{
  const {main,click}=await fixture(t);
  click('Settings');
  const form=main.find('form'),threshold=form.controls.get('threshold_percent');
  threshold.value='190';form.emit('input');
  click('Abuse cases');
  await click('Refresh');
  click('Settings');
  assert.equal(threshold.value,'190');
  await click('Reload saved');
  assert.equal(Number(threshold.value),150);
});

test('collect and select all matching users across pages skips active cases',async t=>{
  const items=Array.from({length:21},(_,i)=>({...user,id:String(i),username:'match'+i,active:i===0,used:12345}));
  const {main,click,calls}=await fixture(t,{handle:(path,options,data)=>{
    if(path===base)return data;
    return options.method==='POST'?{added:20,skipped:0}:{items,day:'2030-03-08',revision:1,enabled:true,timezone:'UTC'};
  }});
  await click('Settings');
  await click('Collect matching users');
  assert.match(main.textContent,/Completed days through/);
  await click('Select all matching (21)');
  await click('Add to abuse cases');
  assert.deepEqual(calls.find(([,o])=>o.method==='POST')[1].body.ids,items.slice(1).map(r=>r.id));
});

test('case links use the subscriber for info and case for daily evidence',async t=>{
  let selected;
  const {main,click,calls}=await fixture(t,{onUser:r=>selected=r,handle:(path,options,data)=>path===base?data:({items:[{day:'2031-01-02',used_bytes:0}]})});
  click('active.one');
  assert.deepEqual(selected,{id:'one',username:'active.one'});
  click('150% \u00b7 5 days');await setImmediate();
  assert.deepEqual(calls.slice(1),[[base+'/a%2Fb/days',{}]]);
  assert.match(main.find('dialog').textContent,/No record/);
  assert.match(main.find('dialog').textContent,/0 B/);
  assert.match(main.find('dialog').textContent,/Counted 1\/5/);
  assert.equal(main.find('tfoot').find('tr').children[3].textContent,'0 B');
});

test('range totals span pages and update with dates',async t=>{
  const recent=Array.from({length:20},(_,i)=>({day:'2031-01-'+String(i+1).padStart(2,'0'),
    chargeable_bytes:1e9,bypass_bytes:3e9,free_time_bytes:1e9,network_bypass_bytes:2e9}));
  const {main,click}=await fixture(t,{handle:(path,options,data)=>path===base?data:{items:[],recent}});
  click('Daily usage');await setImmediate();
  const popup=main.find('dialog');
  const totals=()=>popup.find('tfoot').find('tr').children.map(cell=>cell.textContent);
  assert.deepEqual(totals(),['Total','80 GB','20 GB','20 GB','40 GB','20 days']);
  const start=popup.find('input');
  start.value='2031-01-20';start.emit('change');
  assert.deepEqual(totals(),['Total','4 GB','1 GB','1 GB','2 GB','1 day']);
});

test('daily averages include zero, skip gaps and use separate coverage for older records',async t=>{
  const recent=[{day:'2031-01-01',chargeable_bytes:0,bypass_bytes:0},
    {day:'2031-01-03',chargeable_bytes:3e9,bypass_bytes:3e9,free_time_bytes:1e9,network_bypass_bytes:2e9},
    {day:'2031-01-04',chargeable_bytes:3e9,bypass_bytes:3e9}];
  const {main,click}=await fixture(t,{handle:path=>path===base?{settings,items:[user]}:{items:[],recent}});
  click('Daily usage');await setImmediate();
  const popup=main.find('dialog');
  const avg=()=>popup.find('tfoot').children[1].children.map(c=>c.textContent).slice(0,5);
  assert.deepEqual(avg(),['Daily average','4 GB','500 MB','2 GB','1 GB']);
  const start=popup.find('input');
  start.value='2031-01-03';start.emit('change');
  assert.deepEqual(avg(),['Daily average','6 GB','1 GB','3 GB','2 GB']);
});

test('maximum uses independent daily peaks across pages and follows the range',async t=>{
  const recent=Array.from({length:20},(_,i)=>({day:'2031-01-'+String(i+1).padStart(2,'0'),
    chargeable_bytes:i===0?9e9:0,bypass_bytes:i===1?8e9:i===2?7e9:0,
    free_time_bytes:i===1?8e9:0,network_bypass_bytes:i===2?7e9:0}));
  const {main,click}=await fixture(t,{handle:path=>path===base?{settings,items:[user]}:{items:[],recent}});
  click('Daily usage');await setImmediate();
  const popup=main.find('dialog');
  const max=()=>popup.find('tfoot').children[2].children.map(c=>c.textContent).slice(0,5);
  assert.deepEqual(max(),['Maximum','9 GB','8 GB','9 GB','7 GB']);
  const start=popup.find('input');
  start.value='2031-01-03';start.emit('change');
  assert.deepEqual(max(),['Maximum','7 GB','0 B','0 B','7 GB']);
});

test('minimum uses independent lows across pages, ignores missing days and includes zero',async t=>{
  const recent=Array.from({length:20},(_,i)=>({day:'2031-01-'+String(i+1).padStart(2,'0'),
    chargeable_bytes:i===0?0:5e9,bypass_bytes:i===1?4e9:i===2?5e9:7e9,
    free_time_bytes:i===1?1e9:4e9,network_bypass_bytes:i===2?1e9:3e9}));
  const {main,click}=await fixture(t,{handle:path=>path===base?{settings,items:[user]}:{items:[],recent}});
  click('Daily usage');await setImmediate();
  const popup=main.find('dialog');
  const min=()=>popup.find('tfoot').children[3].children.map(c=>c.textContent).slice(0,5);
  assert.deepEqual(min(),['Minimum','7 GB','1 GB','0 B','1 GB']);
  const start=popup.find('input');
  start.value='2031-01-03';start.emit('change');
  const foot=popup.find('tfoot');
  assert.match(foot.children[3].children[4].find('button')['aria-label'],/Minimum bypass.*2031-01-03/);
  assert.match(foot.children[2].children[1].find('button')['aria-label'],/Maximum total.*2031-01-04.*13 more/);
  assert.deepEqual(min(),['Minimum','10 GB','4 GB','5 GB','1 GB']);
  start.value='2030-12-31';start.emit('change');
  assert.deepEqual(min(),['Minimum','7 GB','1 GB','0 B','1 GB']);
});

test('traffic export preserves all days, missing readings, zeroes and precise GB',()=>{
  const days=Array.from({length:20},(_,i)=>({day:'2031-01-'+String(i+1).padStart(2,'0'),total:i?0:null}));
  const sheet=trafficSheet(user,days,[['total','Total']],[['Total',1],['Daily average',0.5],['Maximum',1],['Minimum',0]]);
  assert.equal(sheet.rows.length,25);
  assert.equal(sheet.rows[1][1],null);
  assert.equal(sheet.rows[20][1],0);
  assert.deepEqual(sheet.rows.slice(-4).map(r=>r[1]),[1e-9,5e-10,1e-9,0]);
});

test('daily traffic chart uses chronological days and excludes four summary rows',async()=>{
  const {writeXlsx}=await import('../public/subscriber-xlsx.js');
  const sheet=trafficSheet(user,[{day:'2031-01-02',total:0},{day:'2031-01-01'}],
    ['total','free','charged','bypass'].map(k=>[k,k]),[['Total'],['Daily average'],['Maximum'],['Minimum']]);
  assert.equal(sheet.trafficDays,2);
  assert.equal(sheet.rows[1][0],'2031-01-01');
  const archive=new TextDecoder().decode(await writeXlsx([sheet]));
  assert.ok(archive.includes('xl/charts/chart1.xml'));
  assert.ok(!archive.includes('xl/charts/chart2.xml'));
});

test('Excel dates retain all tied days, zero readings and both statistics',()=>{
  const sheet=trafficDatesSheet([
    {label:'Free',name:'Minimum',value:0,dates:['2031-01-01','2031-01-03']},
    {label:'Free',name:'Maximum',value:2e9,dates:['2031-01-02']}
  ]);
  assert.deepEqual(sheet.rows.slice(1),[['Free','Minimum',0,'2031-01-01'],['Free','Minimum',0,'2031-01-03'],['Free','Maximum',2,'2031-01-02']]);
  assert.equal(trafficDatesSheet([]).rows.length,1);
});

test('traffic PDF paginates the full range with tied dates and summary values',async()=>{
  const {trafficPdf}=await import('../public/lb-traffic-pdf.js');
  const dates=Array.from({length:366},(_,i)=>new Date(Date.UTC(2024,0,1+i)).toISOString().slice(0,10));
  const sheet=trafficSheet(user,dates.map(day=>({day,total:1e9,charged:1e9,free:0,bypass:0})),
    ['Total','Free','Charged','Bypass'].map(k=>[k.toLowerCase(),k]),['Total','Daily average','Maximum','Minimum'].map(k=>[k,1e9,0,1e9,0]));
  const pdf=new TextDecoder().decode(trafficPdf(sheet,[{label:'Total',name:'Maximum',dates,value:1e9}]));
  assert.ok(pdf.startsWith('%PDF-1.4'));
  assert.ok(pdf.includes('(Daily average)'));
  for(const day of dates)assert.ok(pdf.includes('('+day+')'));
  assert.ok(pdf.includes('2024-12-30   2024-12-31'));
  assert.equal(pdf.slice(Number(pdf.split('startxref')[1].trim().split('\n')[0]),-1).slice(0,4),'xref');
});

test('branded traffic reports share a single image across pages and worksheets',async()=>{
  const {writeXlsx}=await import('../public/subscriber-xlsx.js');
  const {trafficPdf}=await import('../public/lb-traffic-pdf.js');
  const brand={name:'Demo & Co',bytes:new Uint8Array([255,216,255,217])};
  const rows=Array.from({length:31},(_,i)=>({day:'2031-01-'+String(i+1).padStart(2,'0'),total:1e9}));
  const sheet=trafficSheet(user,rows,['total','free','charged','bypass'].map(k=>[k,k]),[['Total'],['Daily average'],['Maximum'],['Minimum']]);
  const pdf=new TextDecoder().decode(trafficPdf(sheet,[],brand));
  assert.equal(pdf.split('/Subtype /Image').length-1,1);
  assert.equal(pdf.split('/Brand Do').length,pdf.split('/Type /Page ').length);
  const archive=new TextDecoder().decode(await writeXlsx([{...sheet,brand},{...trafficDatesSheet([]),brand}]));
  for(const path of ['xl/media/company.jpg','xl/drawings/drawing1.xml','xl/drawings/drawing2.xml','xl/charts/chart1.xml'])assert.ok(archive.includes(path));
});
