import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createService} from '../src/service.mjs';

function fixture(t){
 const at=Date.parse('2034-06-16T12:00:00Z');
 t.mock.timers.enable({apis:['Date'],now:at});
 const host='192.0.2.23',password=randomUUID(),observed_at=new Date(at).toISOString();
 const reading={sid:'SID01',username:'subscriber01',instance:1,ifname:'ppp1',ifindex:1,ip:'198.51.100.102',observed_at,interval_seconds:1,download_bps:1234,upload_bps:56};
 const frame={configured:true,host,radius_enabled:true,nas_enabled:true,nas_reachable:true,status:'live',has_credentials:true,interval_seconds:1,observed_at,items:[reading]};
 let demand=0;
 const client={snapshot:()=>frame,demand:()=>{demand++},invalidate(){},close(){}};
 const s=createService({dbPath:':memory:',timezone:'UTC',encryptionKey:'af'.repeat(32),adminEmail:'test',adminPassword:password,liveTrafficClient:client});
 t.after(()=>s.close());
 const admin=s.login('test',password).actor;
 const reseller=s.createReseller(admin,{name:'Example',email:'partner@example.test',password});
 const partner=s.login(reseller.email,password).actor;
 const plan=s.createPlan(admin,{name:'Daily',price_cents:1200,currency:'USD',cycle_days:30,daily_quota_bytes:100000,down_kbps:10000,up_kbps:5000,fup_down_kbps:500,fup_up_kbps:200});
 const add=name=>s.createSubscriber(admin,{name,username:name,password,plan_id:plan.id,reseller_id:reseller.id});
 const user=add(reading.username),native=add('native');
 s.createNas(admin,{name:'Example',ip:host,exporter_ip:host,secret:randomUUID()});
 const db=s.db;
 db.exec('CREATE TABLE source_identity(kind TEXT, native_id TEXT UNIQUE,details_json TEXT)');
 db.prepare("INSERT INTO source_identity VALUES ('subscriber',?,?)").run(user.id,JSON.stringify({username:reading.username}));
 const request=(path,query={},actor=admin)=>s.referenceRequest({path:'/users/'+path,query,method:'GET',actor}).data;
 const online=()=>request('directory',{status:'online'});
 const accounting={'User-Name':user.username,'NAS-IP-Address':host,'Acct-Status-Type':'Start','Acct-Session-Id':'SID02','Framed-IP-Address':'198.51.100.101'};
 return {s,admin,partner,request,user,native,db,frame,reading,online,accounting,demand:()=>demand};
}
test('alternating PPPoE samples cannot promote a username on any RADIUS list',t=>{
 const {s,admin,partner,request,user,native,db,frame,reading,online}=fixture(t);
 db.prepare("UPDATE subscribers SET secret='unprovisioned:fixture' WHERE id=?").run(user.id);
 const before=db.prepare('SELECT total_changes() n').get().n;
 for(const status of ['live','stale','unreachable','live']){
  frame.status=status;
  frame.items=status==='live'?[reading,{...reading,username:native.username,sid:'SID99'}]:[];
  assert.equal(online().total,0);
  assert.equal(request('directory',{status:'offline'}).total,0);
  assert.equal(request('directory',{status:'all'}).total,2);
  assert.equal(request('export',{status:'online'}).total,0);
  assert.equal(request('online-traffic',{watch:user.id}).total,0);
  assert.equal(request('online-traffic',{},partner).total,0);
  assert.equal(s.displaySubscribers(admin).some(x=>x.online),false);
  assert.equal(s.overview(admin).metrics.online,0);
  t.mock.timers.tick(2000);
  frame.observed_at=reading.observed_at=new Date().toISOString();
 }
 assert.equal(db.prepare('SELECT total_changes() n').get().n,before);
});
test('an imported session must claim a local acceptance and stay fresh independently of NAS samples',t=>{
 const {s,admin,request,frame,reading,online,accounting,user}=fixture(t);
 const reply=reply_code=>s.recordRadiusPostAuth({nas_ip:frame.host,username_hex:Buffer.from(user.username).toString('hex'),reply_code});
 reply('Access-Reject');
 s.accounting({...accounting,'Acct-Session-Id':reading.sid});
 assert.equal(online().total,0);
 assert.equal(s.listSessions(admin)[0].online,false);
 assert.equal(s.pendingActions().length,0);
 reply('Access-Accept');
 s.accounting(accounting);
 for(const status of ['live','stale','live','unreachable','live']){
  frame.status=status;
  const [active]=online().items;
  assert.equal(active.framed_ip,accounting['Framed-IP-Address']);
  assert.equal(active.traffic.active_sessions,1);
  assert.equal(request('online-traffic').total,1);
  assert.equal(request('export',{status:'online'}).total,1);
  assert.equal(s.overview(admin).metrics.online,1);
  t.mock.timers.tick(2000);
  frame.observed_at=reading.observed_at=new Date().toISOString();
 }
 t.mock.timers.tick(170000);
 frame.observed_at=reading.observed_at=new Date().toISOString();
 reading.sid=accounting['Acct-Session-Id'];
 assert.equal(online().total,0);
 s.accounting({...accounting,'Acct-Status-Type':'Interim-Update','Acct-Session-Time':180});
 assert.equal(online().total,1);
 s.accounting({...accounting,'Acct-Status-Type':'Stop','Acct-Session-Time':180});
 assert.equal(online().total,0);
 assert.equal(request('online-traffic').total,0);
});
test('All PPPoE clients recognizes local admission even when the NAS has no single RADIUS target',async t=>{
 const {s,admin,user,frame,reading,accounting}=fixture(t);
 const clients=async()=> (await s.referenceRequest({path:'/pppoe-clients',query:{},method:'GET',actor:admin})).data.items;
 const start={...accounting,'Acct-Session-Id':reading.sid,'Framed-IP-Address':reading.ip};
 assert.equal((await clients())[0].source,'unavailable');
 s.recordRadiusPostAuth({nas_ip:frame.host,username_hex:Buffer.from(user.username).toString('hex'),reply_code:'Access-Accept'});
 s.accounting(start);
 assert.equal((await clients())[0].source,'this_radius');
 frame.items.push({...reading,instance:2});
 assert.ok((await clients()).every(item=>item.source!=='this_radius'));
 frame.items.pop();
 reading.ip='198.51.100.201';
 assert.notEqual((await clients())[0].source,'this_radius');
 reading.ip=start['Framed-IP-Address'];
 assert.equal((await clients())[0].source,'this_radius');
 s.accounting({...start,'Acct-Status-Type':'Stop'});
 assert.notEqual((await clients())[0].source,'this_radius');
});
test('native fallback accounting, stale accepts and reused replies do not prove local login',t=>{
 const {s,admin,native,online,accounting,frame}=fixture(t);
 const start=sid=>s.accounting({...accounting,'User-Name':native.username,'Acct-Session-Id':sid});
 const accept=()=>s.recordRadiusPostAuth({nas_ip:frame.host,username_hex:Buffer.from(native.username).toString('hex'),reply_code:'Access-Accept'});
 start('unproven');
 accept();t.mock.timers.tick(31000);
 start('late');
 assert.equal(online().total,0);
 accept();start('ours');start('other');
 assert.deepEqual(s.listSessions(admin).filter(row=>row.online).map(row=>row.session_id),['ours']);
 assert.equal(online().items[0].traffic.active_sessions,1);
});
