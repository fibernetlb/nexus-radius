import test from 'node:test';
import assert from 'node:assert/strict';
import {createService} from '../src/service.mjs';
import {compileNetworks} from '../src/ip.mjs';
import {randomBytes} from 'node:crypto';

test('counter statistics split local peak, free and normal bytes, including overnight windows and retries', t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2030-01-21T16:00:15Z')});
  const pw=randomBytes(24).toString('hex')+'Aa!';
  const s=createService({timezone:'Asia/Beirut',encryptionKey:randomBytes(32).toString('hex'),adminEmail:'test-peak',adminPassword:pw});
  t.after(()=>s.close());
  const actor=s.login('test-peak',pw).actor;
  const api=(path,method='GET',body={},query={})=>s.referenceRequest({actor,method,path,body,query}).data;
  const settings='/settings/preferences/expiry';
  const window=(revision,peak_from,peak_till)=>api(settings,'PATCH',{revision,values:{peak_from,peak_till}});
  assert.equal(window(0,'18:00','23:59').application,'local_peak_quota');
  const plan=s.createPlan(actor,{name:'Metered service',price_cents:500,currency:'USD',cycle_days:30,daily_quota_bytes:1000000,down_kbps:5000,up_kbps:2000,fup_down_kbps:500,fup_up_kbps:200});
  const nas=s.createNas(actor,{name:'Meter NAS',ip:'192.0.2.77',exporter_ip:'192.0.2.76',secret:pw});
  const sub=s.createSubscriber(actor,{name:'Fixture',username:'test-peak-user',password:pw,plan_id:plan.id});
  const client='100.64.17.3',dst='203.0.113.9', at=delta=>new Date(Date.now()+delta).toISOString();
  s.accounting({'NAS-IP-Address':nas.ip,'User-Name':sub.username,'Acct-Session-Id':'meter-1','Acct-Status-Type':'Start','Framed-IP-Address':client,'Event-Timestamp':at(-50000)});
  const rule=s.createCounter(actor,{name:'Local cache',subnets:['203.0.113.0/24'],plan_ids:[plan.id],action:'bypass',free_percent:25});
  const flow=(bytes,delta)=>({src:client,dst,bytes,started_at:at(delta-100),ended_at:at(delta)});
  const batch=(suffix,...records)=>s.ingestFlow({exporter_ip:nas.exporter_ip,batch_id:'metered-batch-'+suffix,records});
  assert.equal(batch(1,flow(80,-16000),flow(200,-15000)).accepted,2);
  assert.equal(batch(1,flow(80,-16000),flow(200,-15000)).duplicate,true);
  const read=period=>api('/users/counter-statistics','GET',{},{counter_id:rule.id,period,from:'2030-01-21',to:'2030-01-21'}).items[0];
  for(const period of ['daily','monthly']){
    const row=read(period);
    assert.deepEqual([row.quota_bytes,row.free_quota_bytes,row.peak_quota_bytes],[210,70,150]);
  }
  window(1,'17:59','03:00');
  batch(2,flow(80,-1000));
  assert.equal(read('monthly').peak_quota_bytes,210);
  s.updateCounter(actor,rule.id,{revision:rule.revision,free_percent:100});
  batch(3,flow(120,-900));
  assert.equal(read('daily').peak_quota_bytes,210);
  assert.equal(read('daily').free_quota_bytes,210);
  assert.equal(read('daily').quota_bytes,270);
  window(2,null,null);
  batch(4,flow(20,-800));
  assert.equal(read('daily').peak_quota_bytes,null);
  assert.equal(read('monthly').peak_quota_bytes,null);
});

test('matching a remote address keeps overlapping measurement groups distinct',()=>{
  const one={subnets:['192.0.2.0/24','192.0.2.16/28','2001:db8::/32']};
  const two={subnets:['192.0.2.16/30','2001:db8:1::/48']};
  const match=compileNetworks([one,two]);
  assert.deepEqual(match('192.0.2.18'),[one,two]);
  assert.deepEqual(match('192.0.2.20'),[one]);
  assert.deepEqual(match('2001:db8:1::1'),[one,two]);
  assert.deepEqual(match('2001:db9::1'),[]);
});
