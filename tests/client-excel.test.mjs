import test from 'node:test';
import assert from 'node:assert/strict';
import {clientSheets, readClients, groupRows} from '../public/client-excel.js';

// All rows are synthetic. These tests exercise the mapping independently of the XLSX codec.
function fixture(count = 2, role = 'admin') {
  const plans = [{id:'p1', name:'Home 20'}, {id:'p2', name:'Home 40'}];
  const resellers = [{id:'r1', name:'Partner A'}, {id:'r2', name:'Partner B'}];
  const users = Array.from({length:count}, (_, i) => {
    const suffix = String(i+1).padStart(4, '0');
    return {
      id:'sub-'+suffix, revision:i, username:'line'+suffix, name:'Customer '+suffix,
      plan_id:'p1', plan_name:plans[0].name, reseller_id:'r1', reseller_name:resellers[0].name,
      email:'client'+suffix+'@example.test', mobile:'0012'+suffix, online:false,
      line_type:'fiber', line_id:'00'+suffix, latitude:null, longitude:null,
      private_fixture:'excluded-internal-marker', secret:['excluded','private','marker'].join('-')
    };
  });
  return {actor:role==='admin'?{role}:{role,reseller_id:'r1'}, users, plans, resellers:role==='admin'?resellers:[]};
}

async function workbook(context) {
  const sheets = await clientSheets(context);
  assert.equal(sheets[0].name, 'Clients');
  const rows = sheets[0].rows, headers = rows[0];
  function column(title) {
    const i = headers.indexOf(title);
    assert.notEqual(i,-1,'Missing '+title);
    return i;
  }
  const edit = (row, values) => {
    for (const [title, value] of Object.entries(values)) row[column(title)]=value;
  };
  function add(values) {
    const row = Array(headers.length).fill('');
    edit(row, values);
    rows.push(row);
    return row;
  }
  const parse = (mode='profile') => readClients(sheets, context, mode);
  const reject = (mode='profile') => assert.rejects(async () => parse(mode), Error);
  return {sheets, rows, headers, column, edit, add, parse, reject};
}

const newClient = {Username:'new.client','Customer name':'ليلى حسن',Service:'Home 40',Mobile:'0012300'};
const identity = user => ({id:user.id,revision:user.revision,original_username:user.username});

test('client export keeps leading zeros and Unicode, omits private data, and batches only edited profiles', async () => {
  const context = fixture(2974);
  context.users[0].name='علي حسن';
  const {sheets, rows, column, edit, parse} = await workbook(context);
  assert.equal(rows.length,2975);
  assert.ok(rows.every(row=>row.every(value=>typeof value==='string')));
  const encoded = JSON.stringify(sheets);
  assert.doesNotMatch(encoded,/excluded-(internal|private)-marker/);
  for (const sheet of sheets) {
    assert.ok(!sheet.rows[0].some(name=>/password|secret|token/i.test(name)));
  }
  assert.equal(rows[1][column('Customer name')],'علي حسن');
  assert.equal(rows[1][column('Mobile')],'00120001');
  assert.equal(rows[1][column('Line ID')],'000001');
  const untouched=await parse();
  assert.equal(untouched.unchanged,2974);
  assert.deepEqual(untouched.entries,[]);
  for(let i=1;i<=100;i++)edit(rows[i],{Mobile:'0099'+i});
  edit(rows.at(-1),{'Customer name':'عمر يوسف',Email:'new@example.test'});
  const {entries,unchanged}=await parse();
  assert.equal(unchanged,2873);
  assert.equal(entries.length,101);
  assert.deepEqual(entries[0].data,{...identity(context.users[0]),mobile:'00991'});
  assert.equal(entries[0].row,2);
  assert.deepEqual(entries.at(-1).data,{...identity(context.users.at(-1)),name:'عمر يوسف',email:'new@example.test'});
  assert.equal(entries.at(-1).row,2975);
  const batches=groupRows(entries);
  assert.deepEqual(batches.map(batch=>batch.length),[100,1]);
  assert.deepEqual(batches.flat(),entries);
});

test('sorting and omitting clients never renames, deletes or updates an omitted user', async () => {
  const context=fixture(3);
  const {rows,edit,parse}=await workbook(context);
  rows.splice(1,3,rows[3],rows[1]);
  edit(rows[1],{Username:'new.login','Line type':'dsl','Line ID':'0091'});
  const result=await parse();
  assert.equal(result.unchanged,1);
  assert.equal(result.entries.length,1);
  assert.equal(result.entries[0].row,2);
  assert.deepEqual(result.entries[0].data,{...identity(context.users[2]),username:'new.login',line_type:'dsl',line_id:'0091'});
});

test('subscriber spreadsheets reject unknown columns, duplicate IDs and stale changed rows', async () => {
  for(const header of ['Password','Private field']){
    const {rows,reject}=await workbook(fixture());
    rows[0].push(header);
    for(const row of rows.slice(1))row.push('');
    await reject();
    await reject('create');
  }
  const duplicate=await workbook(fixture());
  duplicate.rows.push([...duplicate.rows[1]]);
  await duplicate.reject();
  const context=fixture();
  const stale=await workbook(context);
  stale.edit(stale.rows[1],{Mobile:'0099999'});
  context.users[0].revision++;
  await stale.reject();
});

test('service changes, online renames and renames by resellers are rejected', async () => {
  const change=await workbook(fixture());
  change.edit(change.rows[1],{Service:'Home 40'});
  await change.reject();
  for(const role of ['admin','reseller']){
    const context=fixture(2,role);
    context.users[0].online=role==='admin';
    const {rows,edit,reject}=await workbook(context);
    edit(rows[1],{Username:'other.login'});
    await reject();
  }
});

test('Add Bulk accepts only new rows, resolves service and reseller, and excludes existing accounts', async () => {
  const {add,parse,reject}=await workbook(fixture());
  add({...newClient,Reseller:'Partner B'});
  add({...newClient,Username:'direct.client'});
  await reject();
  const {entries,unchanged}=await parse('create');
  assert.equal(unchanged,2);
  assert.equal(entries.length,2);
  const [partner,direct]=entries;
  assert.equal(partner.row,4);
  assert.equal(partner.data.username,newClient.Username);
  assert.equal(partner.data.name,newClient['Customer name']);
  assert.equal(partner.data.mobile,'0012300');
  assert.equal(partner.data.plan_id,'p2');
  assert.equal(partner.data.reseller_id,'r2');
  assert.ok(!direct.data.reseller_id);
  for(const {data} of entries)for(const key of ['id','revision','password','secret'])assert.ok(!Object.hasOwn(data,key));
  const scoped=await workbook(fixture(1,'reseller'));
  scoped.add(newClient);
  const result=await scoped.parse('create');
  assert.equal(result.entries[0].data.reseller_id,'r1');
});

test('new rows require a known plan and cannot be mixed with changed profiles', async () => {
  for(const Service of ['','Unavailable']){
    const {add,reject}=await workbook(fixture());
    add({...newClient,Service});
    await reject('create');
  }
  const {rows,edit,add,reject}=await workbook(fixture());
  edit(rows[1],{Mobile:'00444'});
  add(newClient);
  await reject('create');
  await reject();
});

test('Login parameters shows setup, service and network settings for available clients only and cannot modify a login', async () => {
  const context=fixture(3);
  Object.assign(context.users[0],{
    provisioning_required:true, status:'active', active:true, line_cancelled:false,
    valid_until:'2040-06-01T00:00:00Z', customer_login:'portal-test', mac_address:'02:00:00:00:00:01',
    configured_framed_ip:'192.0.2.1', framed_pool:'test-pool', reseller_status:'active'
  });
  context.users[2].archived_at='2030-01-01T00:00:00Z';
  const {sheets,parse}=await workbook(context);
  const login=sheets.find(s=>s.name==='Login parameters');
  assert.ok(login);
  const [headers,first,second]=login.rows;
  assert.equal(login.rows.length,3);
  assert.ok(!JSON.stringify(sheets).includes(context.users[2].username));
  assert.deepEqual(login.readOnly,headers.map((_,i)=>i));
  assert.doesNotMatch(headers.join(' '),/password|secret|token|hash/i);
  const expected={
    'PPP username':'line0001','PPP setup needed':'Yes','Account status':'active','Active':'Yes',
    'Line cancelled':'No','Valid until':'2040-06-01T00:00:00Z','MAC address':'02:00:00:00:00:01',
    'Configured IP':'192.0.2.1','IP pool':'test-pool','Linked customer login':'portal-test',
    Service:'Home 20',Reseller:'Partner A','Service ID':'p1','Reseller ID':'r1','Client ID':'sub-0001'
  };
  for(const [key,value] of Object.entries(expected))assert.equal(first[headers.indexOf(key)],value,key);
  assert.equal(second[headers.indexOf('PPP setup needed')],'No');
  first[headers.indexOf('PPP username')]='ignored';
  first[headers.indexOf('PPP setup needed')]='No';
  assert.deepEqual((await parse()).entries,[]);
  context.actor.read_only=true;
  await assert.rejects(()=>clientSheets(context));
  await assert.rejects(()=>parse());
});

test('paired location edits preserve zero and support explicit removal, and bound MACs are protected', async () => {
  const context=fixture();
  Object.assign(context.users[1],{latitude:12,longitude:34,mac_binding_active:true});
  const {rows,edit,parse,reject}=await workbook(context);
  edit(rows[1],{Latitude:'0'});
  await reject();
  edit(rows[1],{Longitude:'-0.25'});
  edit(rows[2],{Latitude:'',Longitude:''});
  const {entries}=await parse();
  assert.deepEqual(entries.map(e=>e.data),[
    {...identity(context.users[0]),latitude:0,longitude:-0.25},
    {...identity(context.users[1]),latitude:null,longitude:null}
  ]);
  edit(rows[2],{'MAC address':'02:00:00:00:00:01'});
  await reject();
});

test('unmodified stale profiles are skipped, and duplicate names or another reseller assignment cannot be imported', async () => {
  const context=fixture();
  const {rows,edit,parse,reject}=await workbook(context);
  context.users[0].mobile='00888';
  context.users[0].revision++;
  edit(rows[2],{Mobile:'00999'});
  const {entries,unchanged}=await parse();
  assert.equal(unchanged,1);
  assert.equal(entries.length,1);
  assert.equal(entries[0].data.id,context.users[1].id);
  edit(rows[2],{Username:context.users[0].username});
  await reject();
  const scoped=await workbook(fixture(1,'reseller'));
  scoped.add({...newClient,Reseller:'r2'});
  await scoped.reject('create');
});

test('combined reseller labels round trip without reassigning a subscriber',async()=>{
  const ctx=fixture(1);
  ctx.resellers[0].email='partner01';
  const sheets=await clientSheets(ctx);
  const [headers,row]=sheets[0].rows;
  assert.equal(row[headers.indexOf('Reseller')],'partner01 \u00b7 Partner A');
  assert.equal((await readClients(sheets,ctx,'profile')).unchanged,1);
});

test('ListUsers matches exact usernames only, preserves blanks and excludes financial and authentication fields',async()=>{
 const {listUsersRows}=await import('../public/client-excel.js');
 const f=fixture(),headers=['Username','Name','Mobile','Password','Expiry','Service','Reseller','Blocked','Balance','Price'];
 const rows=[headers,['line0001','Edit','','excluded','47000.5','Home 40','Partner A','1','9999','9999'],['newaccount','New','00123','excluded','','Home 20','Partner B','0'],[],['bad','Bad','','','','Not found','','0']];
 const {entries,missing,skipped}=listUsersRows({rows},f,false);
 assert.equal(entries.length,1);assert.equal(missing.length,1);assert.equal(skipped.length,1);
 assert.deepEqual(entries[0].data.patch,{name:'Edit',plan_id:'p2',status:'suspended',expiry_serial:47000.5});
 assert.equal(JSON.stringify({entries,missing,skipped}).includes('excluded'),false);
 assert.equal(listUsersRows({rows},f,true).entries[0].data.username,'newaccount');
 assert.throws(()=>listUsersRows({rows:[...rows,rows[1]]},f,false),/Duplicate/);
 assert.throws(()=>listUsersRows({rows},fixture(1,'reseller'),false),/Administrator/);
});

test('ListUsers ignores missing MAC placeholders and reports malformed addresses before billing',async()=>{
 const {listUsersRows}=await import('../public/client-excel.js');
 const f=fixture();
 f.users[0].mac_address='AA:BB:CC:DD:EE:FF';
 f.users[1].mac_binding_active=true;
 const rows=[['Username','Name','Expiry','Service','Reseller','Blocked','Mac Address'],
   ['line0001','Updated','','','','','N/A'],['line0002','Bound','','','','','00:11:22:33:44:55'],
   ['fresh','New','','Home 20','','',' n/a '],['broken','Bad','','Home 20','','','AA:BB'],
   ['valid','Good','','Home 20','','','aa-bb-cc-dd-ee-ff']];
 const result=listUsersRows({rows},f,false);
 assert.deepEqual(result.entries.map(e=>e.data.patch),[{name:'Updated'},{name:'Bound'}]);
 assert.equal(result.missing.length,3);
 assert.equal(Object.hasOwn(result.missing[0].create,'mac_address'),false);
 assert.equal(result.missing[2].create.mac_address,'AA:BB:CC:DD:EE:FF');
 assert.equal(result.skipped.length,0);
 assert.deepEqual(result.ignored,[{row:5,user:'broken'}]);
 assert.equal(result.missing[1].create.name,'Bad');
 assert.equal('mac_address' in result.missing[1].create,false);
 assert.equal(listUsersRows({rows},f,true).entries.length,3);
});

test('invalid MACs do not stop Nexus profile changes or new clients',async()=>{
 const ctx=fixture(1);
 ctx.users[0].mac_address='00:11:22:33:44:55';
 const w=await workbook(ctx);
 w.edit(w.rows[1],{'MAC address':'broken',Mobile:'1234'});
 const result=await w.parse();
 assert.deepEqual(result.entries[0].data,{...identity(ctx.users[0]),mobile:'1234'});
 assert.equal(result.ignored.length,1);
 const fresh=await workbook(fixture(0));
 fresh.add({...newClient,'MAC address':'AA'});
 const created=await fresh.parse('create');
 assert.equal(created.entries[0].data.username,newClient.Username);
 assert.equal('mac_address' in created.entries[0].data,false);
});
