import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {createService} from '../src/service.mjs';
import {createFlowDestinations} from '../src/flow-destinations.mjs';
const local='100.64.0.11',remote='198.51.100.12';
const iso=time=>new Date(time).toISOString();
function setup(t,dbPath=':memory:'){
  const start=Date.now()-30000;
  const view=createFlowDestinations({dbPath});
  const key=()=>randomBytes(24).toString('hex'),adminPassword=key();
  const service=createService({encryptionKey:randomBytes(32).toString('hex'),adminEmail:'diagnostics',adminPassword,flowDestinations:view});
  t.after(async()=>{await view.close();service.close();});
  const admin=service.login('diagnostics',adminPassword).actor;
  const plan=service.createPlan(admin,{name:'Flow lab',price_cents:500,currency:'USD',cycle_days:30,daily_quota_bytes:500000,down_kbps:5000,up_kbps:500,fup_down_kbps:500,fup_up_kbps:100});
  const nas=service.createNas(admin,{name:'Lab',ip:'192.0.2.45',exporter_ip:'192.0.2.46',secret:key()});
  const sub=service.createSubscriber(admin,{name:'Test client',username:'flow-client',password:key(),plan_id:plan.id});
  service.accounting({'NAS-IP-Address':nas.ip,'User-Name':sub.username,'Acct-Session-Id':'flow-session','Acct-Status-Type':'Start',
    'Framed-IP-Address':local,'Event-Timestamp':iso(start-10000)});
  const request=(params={},actor=admin)=>view.request(service.db,actor,new URLSearchParams({subscriber_id:sub.id,...params}));
  const send=(records,batch_id='example-batch-0001')=>service.ingestFlow({exporter_ip:nas.exporter_ip,batch_id,records});
  const flow={src:local,dst:remote,bytes:400,started_at:iso(start+1000),ended_at:iso(start+2000),protocol:6,src_port:50977,dst_port:443};
  return {view,service,admin,sub,request,send,flow,start};
}
test('hourly worker sees both directions only for uniquely attributed, committed client flows',async t=>{
  const {request,flow,send,service,sub,view}=setup(t);
  const hour=flow.ended_at.slice(0,13);
  const rows=[flow,{...flow,src:remote,dst:local,src_port:443,dst_port:50977,bytes:900},
    {...flow,src:remote,dst:'192.0.2.1'},{...flow,bytes:-1}];
  const first=send(rows);
  assert.equal(first.accepted,2);assert.equal(first.unmapped,1);assert.equal(first.rejected,1);
  assert.equal(send(rows).duplicate,true);
  view.flush();
  const result=await request({hour});
  assert.equal(result.available,true);
  assert.equal(result.total,1);assert.equal(result.hours.length,24);
  assert.deepEqual(result.items,[{remote_ip:remote,protocol:6,remote_port:443,download_bytes:900,upload_bytes:400,flows:2,last_seen:flow.ended_at}]);
  const usage=service.db.prepare('SELECT sum(chargeable_bytes+bypass_bytes) AS bytes FROM daily_usage WHERE subscriber_id=?').get(sub.id);
  assert.equal(usage.bytes,1300);
  assert.equal(JSON.stringify(service.db.prepare('SELECT detail FROM audit').all()).includes(remote),false);
  const overflow=Array.from({length:10},()=>({...flow,bytes:1e15}));
  assert.throws(()=>send([{...flow,dst_port:22},...overflow],'rollback-0001'),/safe integer/);
  view.flush();
  assert.deepEqual((await request({hour})).items,result.items);
  assert.equal((await request({hour,search:'443'})).total,1);
  assert.equal((await request({hour,search:'50977'})).total,0);
});
test('destination history is scoped, read-only, bounded and treats ICMP metadata as portless',async t=>{
  const {request,view,flow,sub,start,admin}=setup(t);
  for(const actor of [{...admin,read_only:true},{...admin,role:'reseller'}])await assert.rejects(request({},actor),{status:403});
  await assert.rejects(request({subscriber_id:'missing-id'}),{status:404});
  for(const params of [{hour:'1999-12-01T00'},{page:0},{action:'start'},{search:'%'},{page:1.2}])await assert.rejects(request(params),{status:400});
  const sample={subscriberId:sub.id,direction:'download',bytes:10,end:start,remote,record:{...flow,protocol:1}};
  view.observe(sample);view.observe({...sample,end:start-25*3600000});view.flush();
  const result=await request({hour:iso(start).slice(0,13)});
  assert.equal(result.items[0].remote_port,null);assert.equal(result.items[0].download_bytes,10);
  assert.equal(result.items[0].flows,1);
});
test('a refused diagnostic store cannot prevent accounting or expose a misleading empty history',async t=>{
  const {request,view,flow,send,service,sub}=setup(t,'flow-hours.sqlite');
  assert.equal(send([flow]).accepted,1);
  view.flush();
  const result=await request();
  assert.equal(result.available,false);assert.equal(result.partial,true);
  const row=service.db.prepare('SELECT SUM(chargeable_bytes+bypass_bytes) AS total FROM daily_usage WHERE subscriber_id=?').get(sub.id);
  assert.equal(row.total,flow.bytes);
});
