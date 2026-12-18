import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {canShowOnlineTorch,createTorchController,TORCH_HELP} from '../public/user-diagnostics.js';

const source=readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
function section(start,end) {
  const first=source.indexOf('function '+start+'('),last=source.indexOf('function '+end+'(',first);
  assert.ok(first>=0 && last>first);
  return source.slice(first,last);
}
const implementation=section('subscriberIdentity','listPanel')+section('onlineDirectoryUpdater','renderTable');
const a={id:'a',username:'one',name:'First',provisioning_required:true},b={id:'b',username:'two',name:'Second'};

function element(tag,props={},...children) {
  const classes=new Set();
  return {tag,...props,children:children.flat(),classList:{add:k=>classes.add(k),toggle:(k,on)=>on?classes.add(k):classes.delete(k),contains:k=>classes.has(k)},
    setAttribute(k,v){this[k]=v;},addEventListener(k,fn){this['on'+k]=fn;},
    get cells(){return this.children;},get firstElementChild(){return this.children[0];},
    get nextElementSibling(){const list=this.parentNode.children;return list[list.indexOf(this)+1];},
    closest(selector){return selector.split(',').includes(this.tag)?this:null;},
    append(node){this.insertBefore(node,null);},
    insertBefore(node,cursor){node.remove();node.parentNode=this;this.children.splice(cursor?this.children.indexOf(cursor):this.children.length,0,node);},
    remove(){if(this.parentNode)this.parentNode.children.splice(this.parentNode.children.indexOf(this),1);this.parentNode=null;},
    replaceChildren(...parts){this.children=parts;}
  };
}

function fixture(actor={role:'admin'}) {
  const state={actor,settings:{}},opened=[];
  let options,chosen;
  const {subscriberIdentity,clearlineUserSelection,onlineDirectoryUpdater}=runInNewContext(implementation+
    '\n({subscriberIdentity,clearlineUserSelection,onlineDirectoryUpdater})',{
    state,e:element,cell:(name,info)=>({name,info}),editSubscriber:row=>opened.push(row),toast(){},
    onlineIdentityChanged:(before,after)=>before.username!==after.username,
    createUserSelection(config){options=config;return {element:element('div'),update:rows=>{chosen=Array.from(rows,r=>r.id);}};}
  });
  const selection=clearlineUserSelection();
  if(!selection)return {selection,subscriberIdentity,opened};
  const body=element('tbody'),columns=[selection.column,['Subscriber',subscriberIdentity],['Live',()=>element('input')]];
  const makeRow=row=>{
    const node=element('tr',{},columns.map(([,render])=>element('td',{},render(row))));
    selection.attach(row,node);
    return node;
  };
  const refresh=onlineDirectoryUpdater({userSelection:selection},body,columns,makeRow);
  refresh([a,b]);
  return {body,refresh,opened,header:selection.column[0],clear:options.clear,get chosen(){return chosen;}};
}

test('Clearline username opens the editor while traffic controls and other buttons never toggle a row',()=>{
  const f=fixture(),row=f.body.children[0],identity=row.cells[1].firstElementChild;
  const [button,warning]=identity.info;
  assert.equal(button.class,'subscriber-login');
  assert.match(warning,/PPP password needed/);
  button.onclick();
  row.onclick({target:button});
  assert.deepEqual(f.opened,[a]);
  for(const target of [row.cells[2].firstElementChild,element('label'),element('a'),element('button')])row.onclick({target});
  assert.deepEqual(f.chosen,[]);
  row.onclick({target:row.cells[1]});
  assert.deepEqual(f.chosen,['a']);
  assert.equal(row.classList.contains('is-selected'),true);
  assert.equal(row.cells[0].firstElementChild.checked,true);
  assert.equal(f.header.indeterminate,true);
  const second=f.body.children[1],box=second.cells[0].firstElementChild;
  box.checked=true;second.onclick({target:box});box.onchange();
  assert.deepEqual(f.chosen,['a','b']);
  assert.equal(f.header.checked,true);
  assert.equal(f.header.indeterminate,false);
  f.clear();
  assert.deepEqual(f.chosen,[]);
  assert.equal(box.checked,false);
  assert.equal(row.classList.contains('is-selected'),false);
});

test('Clearline tracks visible subscribers by identity and preserves live controls during updates',()=>{
  const f=fixture({role:'reseller'}),first=f.body.children[0],watch=first.cells[2].firstElementChild;
  f.header.checked=true;f.header.onchange();
  assert.deepEqual(f.chosen,['a','b']);
  f.refresh([b,{...a,name:'Changed name'}]);
  assert.equal(f.body.children[1],first);
  assert.equal(first.cells[2].firstElementChild,watch);
  assert.deepEqual(f.chosen,['a','b']);
  f.refresh([a]);
  assert.deepEqual(f.chosen,['a']);
  f.refresh([{...a,username:'renamed'}]);
  assert.deepEqual(f.chosen,[]);
  assert.equal(first.cells[0].firstElementChild['aria-label'],'Select renamed');
  f.refresh([]);
  assert.equal(f.header.disabled,true);
  f.refresh([b]);
  assert.equal(f.header.checked,false);
  assert.deepEqual(f.chosen,[]);
});

test('Clearline read-only accounts have no selection or editing controls',()=>{
  const f=fixture({role:'reseller',read_only:true});
  assert.equal(f.selection,null);
  assert.equal(f.subscriberIdentity(b).info[0],b.username);
  assert.deepEqual(f.opened,[]);
  assert.doesNotMatch(source,/import\s*\{userGrid\}|grid\.cell\(r,'username'/);
});

test('Clearline prevents a selection larger than the shared action limit',()=>{
  const f=fixture();
  const rows=Array.from({length:10001},(_,i)=>({id:String(i),username:'test'+i,name:'Test'}));
  f.refresh(rows);
  assert.equal(f.header.disabled,true);
  assert.equal(f.chosen.length,0);
  assert.equal(f.body.children.at(-1).cells[0].firstElementChild.checked,false);
  f.clear();
  f.refresh(rows.slice(1));
  assert.equal(f.header.disabled,false);
  f.header.checked=true;
  f.header.onchange();
  assert.equal(f.chosen.length,10000);
  assert.ok(!f.chosen.includes(rows[0].id));
});

test('Clearline offers one manual Torch sample for an eligible online subscriber only',async()=>{
  const state={actor:{role:'admin'}},calls=[];
  const element=(tag,props={},...children)=>({tag,...props,children:children.flat(Infinity),
    append(...nodes){this.children.push(...nodes);},replaceChildren(...nodes){this.children=nodes;},
    setAttribute(k,v){this[k]=v;},addEventListener(k,fn){this['on'+k]=fn;}});
  const dialog=element('dialog',{open:true}),body=element('div'),actions=element('div');
  const code=section('openOnlineTorch','subscriberIdentity');
  const view=runInNewContext(code+'\n onlineTorchAction',{
    e:element,canShowOnlineTorch,createTorchController,TORCH_HELP,state,
    detailsDialog:()=>({dialog,body,actions}),date:()=>'',formatTrafficRate:String,
    button:(label,onclick)=>element('button',{label,onclick}),planAction:(label,name,onclick)=>({label,name,onclick}),
    rowActions:action=>action,api:async(path,options)=>{
      calls.push({path,options});
      return {subscriber_id:'demo',source:'nas_api',target:'198.51.100.10',at:'2030-01-01T00:00:00Z',
        packets:1,sample_seconds:1,limited:false,packet_limit:512,
        flows:[{src:'198.51.100.10',dst:'192.0.2.120',protocol:'TCP',src_port:1234,dst_port:443,upload_bps:4000,download_bps:0,packets:1}]};
    }
  });
  const row={id:'demo',username:'demo-user',online:true};
  for(const change of [{online:false},{presence_source:'pppoe_only'},{accounting_fresh:false},{archived:true},{traffic:{status:'restricted'}}]){
    assert.equal(view({...row,...change}),'—');
  }
  state.actor.read_only=true;assert.equal(view(row),'—');state.actor.read_only=false;
  const action=view(row);
  assert.equal(action.name,'Torch for demo-user');
  action.onclick();assert.equal(calls.length,0);
  const run=actions.children[1];
  assert.equal(run.label,'Run Torch');
  run.onclick();run.onclick();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls.length,1);assert.equal(calls[0].path,'/reference/users/demo/actions/torch');
  assert.equal(calls[0].options.method,'POST');assert.deepEqual(Object.keys(calls[0].options.body),[]);
  assert.match(JSON.stringify(body.children),/192\.0\.2\.120/);
  row.online=false;run.onclick();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls.length,1);assert.equal(run.disabled,true);assert.doesNotMatch(JSON.stringify(body.children),/192\.0\.2\.120/);
  dialog.onclose();
});
