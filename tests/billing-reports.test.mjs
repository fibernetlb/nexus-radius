import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createService } from '../src/service.mjs';

function fixture(t) {
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2030-01-31T21:59:00Z')});
  const password=randomUUID();
  const s=createService({dbPath:':memory:',encryptionKey:'dd'.repeat(32),timezone:'Asia/Beirut',adminEmail:'receipts',adminPassword:password});
  t.after(()=>s.close());
  const actor=s.login('receipts',password).actor;
  const get=(path,query={},who=actor)=>s.referenceRequest({actor:who,method:'GET',path,query,body:{}}).data;
  const write=(path,body,method='POST')=>s.referenceRequest({actor,method,path,query:{},body}).data;
  const plan=s.createPlan(actor,{name:'Billing fixture',price_cents:1000,currency:'USD',cycle_days:30,
    daily_quota_bytes:1000000,down_kbps:5000,up_kbps:2000,fup_down_kbps:500,fup_up_kbps:200});
  function reseller(name) {
    const row=s.createReseller(actor,{name,email:name+'@example.test',password});
    return {...row,actor:s.login(row.email,password).actor};
  }
  function fund(owner_id,owner_kind='reseller') {
    write('/money/wallet',{owner_kind,owner_id,direction:'add',amount_cents:5000,confirm_amount_cents:5000,request_id:randomUUID()});
  }
  function walletPurchase(id) {
    fund(id);
    const data={plan_id:plan.id,reseller_id:id};
    const quote=write('/user-purchase-quote',data);
    return write('/users',{...data,quote_token:quote.quote_token,request_id:randomUUID(),name:'Wallet client',username:randomUUID(),password});
  }
  function pending(reseller_id=null) {
    const sub=s.createSubscriber(actor,{name:'Billing client',username:randomUUID(),password,plan_id:plan.id,reseller_id});
    return s.listInvoices(actor).find(i=>i.subscriber_id===sub.id);
  }
  function refund(invoice,method,amount_cents) {
    return write('/users/'+invoice.subscriber_id+'/actions/refund',{invoice_id:invoice.id,method,amount_cents,
      confirm_amount_cents:amount_cents,reference:randomUUID(),reason:'Synthetic return',keep_service:true,request_id:randomUUID()});
  }
  function currency(code) {
    const current=s.getBillingSettings(actor);
    s.updateBillingSettings(actor,{currency:code,quota_bytes_per_mb:current.quota_bytes_per_mb,revision:current.revision});
  }
  const transfer=id=>write('/money/transfers',{to_reseller_id:id,payment_status:'not_paid',amount_cents:200,confirm_amount_cents:200,request_id:randomUUID()});
  const decide=(row,action)=>write('/money/transfers/'+row.id+'/'+action,{revision:row.revision,request_id:randomUUID()});
  const archive=id=>write('/resellers/'+id,{revision:0},'DELETE');
  return {s,actor,plan,get,write,reseller,fund,walletPurchase,pending,refund,currency,transfer,decide,archive};
}

test('gross, wallet, manual and refund totals use the receipt month, currency and reseller scope',t=>{
  const f=fixture(t),a=f.reseller('alpha'),b=f.reseller('bravo');
  const invoice=f.walletPurchase(a.id).purchase.invoice;
  f.refund(invoice,'original_wallet',300);
  f.currency('EUR');
  const other=f.pending();
  f.s.recordPayment(f.actor,other.id,{amount_cents:1000,reference:'wallet:manual-reference'});
  f.refund(other,'manual_cash',100);
  const usd={currency:'USD',gross_cents:1000,manual_cents:0,wallet_cents:1000,unverified_cents:0,refund_cents:300,manual_refund_cents:0,wallet_refund_cents:300,net_cents:700};
  const eur={currency:'EUR',gross_cents:1000,manual_cents:1000,wallet_cents:0,unverified_cents:0,refund_cents:100,manual_refund_cents:100,wallet_refund_cents:0,net_cents:900};
  assert.deepEqual(f.get('/overview').metrics.billing_by_currency,[eur,usd]);
  assert.deepEqual(f.s.overview(a.actor).metrics.billing_by_currency,[usd]);
  assert.deepEqual(f.s.overview(b.actor).metrics.billing_by_currency,[]);
  assert.deepEqual(f.s.overview(f.actor).metrics.income_by_currency,[{currency:'EUR',amount_cents:1000},{currency:'USD',amount_cents:1000}]);
  for(const data of [f.get('/reports/payments'),f.get('/report',{type:'transaction-payments'})]){
    assert.deepEqual(data.items.map(i=>i.payment_method).sort(),['manual','reseller_wallet']);
  }
  t.mock.timers.tick(60000); // February in Beirut, still January UTC.
  f.refund(invoice,'original_wallet',25);
  const next=f.s.overview(a.actor).metrics;
  assert.deepEqual(next.income_by_currency,[]);
  assert.deepEqual(next.billing_by_currency,[{...usd,gross_cents:0,wallet_cents:0,refund_cents:25,wallet_refund_cents:25,net_cents:-25}]);
});

test('transaction and wallet filters use invoice services and only disclose scoped entries',t=>{
  const f=fixture(t),a=f.reseller('alpha'),b=f.reseller('bravo');
  const {user,purchase}=f.walletPurchase(a.id);
  f.refund(purchase.invoice,'original_wallet',200);
  const other=f.s.createPlan(f.actor,{name:'Replacement service',price_cents:500,currency:'USD',cycle_days:30,
    daily_quota_bytes:100,down_kbps:3000,up_kbps:1000,fup_down_kbps:300,fup_up_kbps:100});
  f.s.db.prepare('UPDATE subscribers SET plan_id=? WHERE id=?').run(other.id,user.id);
  const query={service_id:f.plan.id,reseller_id:a.id};
  assert.equal(f.get('/transactions',query).total,1);
  assert.equal(f.get('/transactions',{reseller_id:b.id}).total,0);
  assert.equal(f.get('/transactions',{service_id:other.id}).total,0);
  assert.equal(f.get('/transactions',{...query,status:'paid',from:'2030-01-31',to:'2030-01-31'}).total,1);
  assert.equal(f.get('/transactions',{...query,status:'pending'}).total,0);
  assert.throws(()=>f.get('/transactions',{from:'2030-02-30'}),{status:400});
  assert.throws(()=>f.get('/transactions',{unexpected:'field'}),{status:400});
  assert.throws(()=>f.get('/transactions',{service_id:['multiple']}),{status:400});
  assert.throws(()=>f.get('/transactions',query,b.actor),{status:404});
  const rows=f.get('/reports/wallet',query,a.actor).items;
  assert.deepEqual(rows.map(r=>r.type).sort(),['invoice_payment','refund']);
  assert.ok(rows.every(r=>r.username===user.username&&r.plan_id===f.plan.id&&r.reseller_id===a.id));
  assert.equal(f.get('/reports/wallet',{service_id:f.plan.id},b.actor).total,0);
  assert.equal(f.get('/reports/wallet',{service_id:other.id}).total,0);
});

test('ambiguous invoice debits never multiply gross receipts or masquerade as confirmed wallet activity',t=>{
  const f=fixture(t),invoice=f.pending(),owner={owner_kind:'subscriber',owner_id:invoice.subscriber_id};
  f.fund(owner.owner_id,owner.owner_kind);
  f.write('/money/wallet/pay-invoice',{...owner,invoice_id:invoice.id,request_id:randomUUID()});
  assert.equal(f.get('/reports/payments').items[0].payment_method,'subscriber_wallet');
  f.s.db.prepare(`INSERT INTO reference_wallet_entries
    SELECT ?,account_id,amount_cents,balance_after_cents,type,?,transfer_id,invoice_id,note,operator_id,created_at
    FROM reference_wallet_entries WHERE invoice_id=?`).run(randomUUID(),randomUUID(),invoice.id);
  const [summary]=f.s.overview(f.actor).metrics.billing_by_currency;
  assert.equal(summary.gross_cents,1000);
  assert.equal(summary.unverified_cents,1000);
  assert.equal(summary.manual_cents+summary.wallet_cents,0);
  const rows=f.get('/reports/payments').items;
  assert.equal(rows.length,1);assert.equal(rows[0].payment_method,'unverified');
});

test('archival excludes retired resellers and protects open and already archived wallets',t=>{
  const f=fixture(t),a=f.reseller('alpha'),b=f.reseller('bravo');
  const first=f.transfer(a.id);
  assert.throws(()=>f.archive(a.id),{status:409});
  const approved=f.decide(first,'approve');
  assert.throws(()=>f.archive(a.id),{status:409});
  f.decide(approved,'reject');
  f.archive(a.id);
  assert.equal(f.s.overview(f.actor).metrics.resellers,1);
  assert.deepEqual(f.s.listResellers(f.actor).map(row=>row.id),[b.id]);
  assert.deepEqual(f.get('/resellers').items.map(row=>row.id),[b.id]);
  assert.throws(()=>f.transfer(a.id),{status:409});
  assert.throws(()=>f.fund(a.id),{status:409});
  // Simulate an old approved request whose owner was archived before this fix.
  const old=f.decide(f.transfer(b.id),'approve');
  f.s.db.prepare('UPDATE reference_money_transfers SET to_reseller_id=? WHERE id=?').run(a.id,old.id);
  assert.throws(()=>f.decide(old,'mark-paid'),{status:409});
  assert.equal(f.get('/money/transfers/'+old.id).posted_at,null);
  assert.equal(f.get('/reports/wallet').total,0);
});

test('recent and older open requests stay actionable, dated transfer views retain their interval and scope',t=>{
  const f=fixture(t),a=f.reseller('alpha'),b=f.reseller('bravo');
  f.transfer(a.id);f.decide(f.transfer(a.id),'approve');f.decide(f.transfer(a.id),'reject');f.transfer(b.id);
  t.mock.timers.tick(40*86400000);
  assert.equal(f.get('/money/transfers').total,3);
  assert.equal(f.get('/money/pending',{},a.actor).total,2);
  assert.equal(f.get('/money/transfers',{reseller_id:b.id}).total,1);
  assert.equal(f.get('/money/transfers',{from:'2030-03-01',to:'2030-03-10'}).total,0);
  assert.equal(f.get('/money/transfers',{from:'2030-01-31',to:'2030-01-31'}).total,4);
  assert.equal(f.get('/report',{type:'transfer',from:'2030-03-01',to:'2030-03-10'}).total,0);
});

test('one reseller row despite extra operators and separate unpaid balances across currencies',t=>{
  const f=fixture(t),a=f.reseller('alpha');
  const group=f.write('/permissions/groups',{name:'View users',permissions:['view_users']});
  const profile=f.write('/readonly-users',{name:'Reader',username:'reader',disabled:false,reseller_ids:[a.id],permission_group_ids:[group.id]});
  f.write('/readonly-users/'+profile.id+'/activate',{revision:profile.revision,password:randomUUID(),reseller_id:a.id});
  f.pending(a.id);f.currency('EUR');f.pending(a.id);
  const rows=f.s.listResellers(f.actor);
  assert.equal(rows.length,1);assert.equal(rows[0].email,a.email);assert.equal(rows[0].currency,'MULTI');
  assert.equal(rows[0].outstanding_cents,null);
  const expected=[{currency:'EUR',amount_cents:1000},{currency:'USD',amount_cents:1000}];
  assert.deepEqual(rows[0].outstanding_by_currency.map(({amount,...row})=>row),expected);
  assert.deepEqual(f.get('/resellers').items[0].outstanding_by_currency,expected);
});

test('direct parent sees admin-equivalent activity and financial aggregates only',t=>{
 const f=fixture(t),a=f.reseller('alpha'),b=f.reseller('bravo');
 const group=f.write('/permissions/groups',{name:'Directory',permissions:['view_resellers']});
 f.write('/resellers/'+a.id,{revision:0,dashboard_group_id:group.id},'PATCH');
 f.write('/resellers/'+b.id,{revision:0,parent_reseller_id:a.id,credit_limit_cents:2500},'PATCH');
 f.walletPurchase(b.id);
 const user=f.s.listSubscribers(f.actor).find(u=>u.reseller_id===b.id);
 f.pending(b.id);
 const nas=f.s.createNas(f.actor,{name:'Edge',ip:'192.0.2.10',exporter_ip:'192.0.2.10',secret:randomUUID()});
 f.s.recordRadiusPostAuth({nas_ip:nas.ip,username_hex:Buffer.from(user.username).toString('hex'),reply_code:'Access-Accept'});
 const packet={'NAS-IP-Address':nas.ip,'User-Name':user.username,'Acct-Session-Id':'sample','Acct-Status-Type':'Start','Framed-IP-Address':'100.64.0.3'};
 f.s.accounting(Object.fromEntries(Object.entries(packet).map(([k,v])=>[k,{value:[v]}])));
 const row=actor=>f.get('/resellers',{},actor).items.find(r=>r.id===b.id);
 const shown=row(a.actor),admin=row(f.actor);
 for(const key of ['active_users','online_users','credit_limit_cents','credit_limit_currency','wallet','outstanding_by_currency'])assert.deepEqual(shown[key],admin[key],key);
 assert.equal(shown.active_users,1);
 assert.equal(shown.online_users,1);
 assert.equal(shown.credit_limit_cents,2500);
 assert.equal(shown.wallet[0].balance_cents,4000);
 assert.equal(shown.outstanding_by_currency[0].amount_cents,1000);
 t.mock.timers.tick(180000);
 assert.equal(row(a.actor).online_users,0);
});

test('subreseller users directory requires both grants and exposes only direct nonarchived summaries',t=>{
 const f=fixture(t),a=f.reseller('north'),b=f.reseller('south'),c=f.reseller('east'),d=f.reseller('west');
 const group=f.write('/permissions/groups',{name:'Directory',permissions:['view_users','view_resellers']});
 const patch=(r,fields)=>f.write('/resellers/'+r.id,{revision:0,...fields},'PATCH');
 patch(a,{dashboard_group_id:group.id});
 patch(b,{parent_reseller_id:a.id});
 patch(c,{parent_reseller_id:b.id});
 for(const r of [a,b,c,d])f.pending(r.id);
 const child=f.s.listSubscribers(f.actor).find(u=>u.reseller_id===b.id);
 const list=()=>f.get('/users/subresellers',{reseller_id:d.id},a.actor).items;
 const rows=list();
 assert.deepEqual(rows.map(r=>r.username),[child.username]);
 assert.deepEqual(Object.keys(rows[0]).sort(),['customer','reseller','service','status','username','valid_until']);
 assert.match(rows[0].reseller,/south@example.test/);
 f.s.db.prepare('INSERT INTO reference_subscriber_profiles(subscriber_id,settings_json,archived_at,created_at,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(subscriber_id) DO UPDATE SET archived_at=excluded.archived_at').run(child.id,'{}','2030-01-01','2030-01-01','2030-01-01');
 assert.deepEqual(list(),[]);
 for(const permission of ['view_users','view_resellers']){
   f.s.db.prepare("UPDATE reference_resources SET payload_json=? WHERE id=?").run(JSON.stringify({name:'Directory',permissions:[permission]}),group.id);
   assert.throws(list,{status:403});
 }
});

test('delegated service terms are isolated to current direct children and available plans',t=>{
 const f=fixture(t),a=f.reseller('father'),b=f.reseller('child'),c=f.reseller('grandchild'),d=f.reseller('outside');
 const patch=(r,fields)=>f.write('/resellers/'+r.id,{revision:0,...fields},'PATCH');
 patch(b,{parent_reseller_id:a.id});patch(c,{parent_reseller_id:b.id});
 const path='/resellers/subservices',list=(id=b.id)=>f.get(path,{reseller_id:id},a.actor);
 const save=(overrides={})=>f.s.referenceRequest({actor:a.actor,path,method:'POST',query:{},body:{reseller_id:b.id,plan_id:f.plan.id,enabled:true,price_cents:1250,limit_mode:'fixed',limit_value:3,...overrides}});
 assert.throws(()=>save(),{status:403});
 const group=f.write('/permissions/groups',{name:'Branch services',permissions:['manage_subreseller_services']});
 patch(a,{dashboard_group_id:group.id});
 assert.deepEqual(list().partners.map(x=>x.id),[b.id]);
 for(const r of [a,c,d]){
   assert.throws(()=>save({reseller_id:r.id}),{status:403});
   assert.throws(()=>list(r.id),{status:403});
 }
 assert.throws(()=>save({price_cents:999}),{status:400});
 assert.throws(()=>save({limit_mode:'percentage',limit_value:101}),{status:400});
 save();
 const rule=()=>f.s.listResellerServices(f.actor).find(x=>x.reseller_id===b.id);
 assert.equal(rule().price_cents,1250);assert.equal(rule().limit_value,3);
 assert.throws(()=>f.s.updateResellerService(a.actor,rule().id,{price_cents:1}),{status:403});
 save({limit_mode:'percentage',limit_value:50});
 assert.equal(rule().limit_mode,'percentage');assert.equal(rule().limit_value,50);
 const second=f.s.createPlan(f.actor,{name:'Extra',price_cents:900,currency:'USD',cycle_days:30,daily_quota_bytes:1000000,down_kbps:5000,up_kbps:2000,fup_down_kbps:500,fup_up_kbps:200});
 const batch=changes=>f.s.referenceRequest({actor:a.actor,path,method:'POST',query:{},body:{reseller_id:b.id,changes}});
 const first={plan_id:f.plan.id,price_cents:1400,limit_mode:'fixed',limit_value:7,enabled:true};
 const next={...first,plan_id:second.id,limit_mode:'percentage',limit_value:20};
 assert.throws(()=>batch([first,{...next,price_cents:1}]),{status:400});
 assert.throws(()=>batch([first,first]),{status:400});
 assert.throws(()=>batch([{...first,reseller_id:d.id}]),{status:400});
 assert.equal(rule().price_cents,1250);
 batch([first,next]);
 assert.equal(rule().price_cents,1400);
 assert.equal(list().services.find(p=>p.id===second.id).limit_value,20);
 save({enabled:false});assert.equal(rule().enabled,false);
 f.s.createResellerService(f.actor,{reseller_id:a.id,plan_id:f.plan.id,enabled:false});
 assert.deepEqual(list().services.map(p=>p.id),[second.id]);assert.throws(()=>save(),{status:403});
 f.s.db.prepare('UPDATE reference_resources SET deleted_at=? WHERE id=?').run(new Date().toISOString(),group.id);
 assert.throws(()=>list(),{status:403});
});

test('automatic pricing tracks parent and catalogue costs, preserves old invoices and freezes on opt out',t=>{
 const f=fixture(t),parent=f.reseller('base'),child=f.reseller('branch'),other=f.reseller('other');
 const group=f.write('/permissions/groups',{name:'Pricing',permissions:['manage_subreseller_services']});
 const patch=(r,fields)=>f.write('/resellers/'+r.id,{revision:0,...fields},'PATCH');
 patch(parent,{dashboard_group_id:group.id});
 for(const r of [child,other])patch(r,{parent_reseller_id:parent.id});
 const path='/resellers/subservices';
 const rate=(markup_bps,r=child)=>f.s.referenceRequest({actor:parent.actor,path,method:'POST',query:{},body:{reseller_id:r.id,changes:[],markup_bps}});
 const price=(r=child)=>f.get(path,{reseller_id:r.id},parent.actor).services.find(p=>p.id===f.plan.id).price_cents;
 assert.throws(()=>rate(-1),{status:400});
 rate(2000);rate(0,other);
 assert.equal(price(),1200);assert.equal(price(other),1000);
 const invoice=f.pending(child.id);
 assert.equal(invoice.amount_cents,1200);
 f.s.updatePlan(f.actor,f.plan.id,{price_cents:1100});
 assert.equal(price(),1320);assert.equal(price(other),1100);
 const cost=f.s.createResellerService(f.actor,{reseller_id:parent.id,plan_id:f.plan.id,price_cents:1255});
 assert.equal(price(),1506);
 rate(1000);
 assert.equal(price(),1381);
 f.s.updateResellerService(f.actor,cost.id,{price_cents:1300});
 assert.equal(price(),1430);assert.equal(f.pending(child.id).amount_cents,1430);
 assert.equal(f.s.listInvoices(f.actor).find(i=>i.id===invoice.id).amount_cents,1200);
 rate(null);
 f.s.updateResellerService(f.actor,cost.id,{price_cents:1310});
 assert.equal(price(),1430);assert.equal(price(other),1310);
 const extra=f.s.createPlan(f.actor,{name:'New service',price_cents:775,currency:'USD',cycle_days:30,daily_quota_bytes:1000000,down_kbps:5000,up_kbps:2000,fup_down_kbps:500,fup_up_kbps:200});
 rate(2000,other);
 assert.equal(f.s.listResellerServices(f.actor).find(r=>r.plan_id===extra.id&&r.reseller_id===other.id).price_cents,930);
 f.write('/resellers/'+other.id,{revision:1,parent_reseller_id:null},'PATCH');
 assert.equal(f.s.db.prepare('SELECT COUNT(*) n FROM subreseller_markups WHERE reseller_id=?').get(other.id).n,0);
});

test('custom service percentages track cost independently, including zero and return to default',t=>{
 const f=fixture(t),a=f.reseller('parent1'),b=f.reseller('branch1'),c=f.reseller('branch2');
 const group=f.write('/permissions/groups',{name:'Branch prices',permissions:['manage_subreseller_services']});
 const patch=(r,fields)=>f.write('/resellers/'+r.id,{revision:0,...fields},'PATCH');
 patch(a,{dashboard_group_id:group.id});
 for(const child of [b,c])patch(child,{parent_reseller_id:a.id});
 const path='/resellers/subservices';
 const send=(data,r=b)=>f.s.referenceRequest({actor:a.actor,path,method:'POST',query:{},body:{reseller_id:r.id,changes:[],...data}});
 const read=(r=b)=>f.get(path,{reseller_id:r.id},a.actor).services;
 const custom=custom_bps=>({plan_id:f.plan.id,price_cents:2000,enabled:true,limit_mode:'fixed',limit_value:7,custom_bps});
 const second=f.s.createPlan(f.actor,{name:'Extra',price_cents:800,currency:'USD',cycle_days:30,daily_quota_bytes:1000000,down_kbps:5000,up_kbps:2000,fup_down_kbps:500,fup_up_kbps:200});
 assert.throws(()=>send({changes:[custom(0)]}),{status:400});
 send({markup_bps:2000,changes:[custom(1250)]});
 send({markup_bps:1000},c);
 const first=()=>read().find(p=>p.id===f.plan.id);
 assert.equal(first().price_cents,1125);
 assert.equal(first().custom_bps,1250);
 assert.equal(read(c).find(p=>p.id===f.plan.id).price_cents,1100);
 send({markup_bps:3000});
 assert.equal(first().price_cents,1125);
 assert.equal(read().find(p=>p.id===second.id).price_cents,1040);
 f.s.updatePlan(f.actor,f.plan.id,{price_cents:1200});
 assert.equal(first().price_cents,1350);
 assert.equal(f.pending(b.id).amount_cents,1350);
 send({changes:[custom(0)]});
 assert.equal(first().price_cents,1200);
 assert.throws(()=>send({changes:[custom(-1)]}),{status:400});
 assert.equal(first().custom_bps,0);
 send({changes:[custom(null)]});
 assert.equal(first().price_cents,1560);
 assert.equal(first().limit_value,7);
 send({changes:[custom(500)]});
 send({markup_bps:null});
 assert.equal(first().custom_bps,null);
 assert.equal(first().price_cents,1260);
});

test('service profit counts unexpired active users for only the selected direct reseller',t=>{
 const f=fixture(t),a=f.reseller('parent'),b=f.reseller('child'),c=f.reseller('split');
 const group=f.write('/permissions/groups',{name:'Branch margins',permissions:['manage_subreseller_services']});
 const patch=(r,fields)=>f.write('/resellers/'+r.id,{revision:0,...fields},'PATCH');
 patch(a,{dashboard_group_id:group.id});
 for(const r of [b,c])patch(r,{parent_reseller_id:a.id});
 const list=r=>f.get('/resellers/subservices',{reseller_id:r.id},a.actor);
 const id=()=>f.pending(b.id).subscriber_id;
 const records=[id(),id(),id(),id()];
 const set=(status,expiry,id)=>f.s.db.prepare('UPDATE subscribers SET status=?,valid_until=? WHERE id=?').run(status,expiry,id);
 const later=new Date(Date.now()+86400000).toISOString();
 set('active',later,records[0]);set('active',later,records[1]);
 set('suspended',later,records[2]);set('active',new Date().toISOString(),records[3]);
 assert.equal(list(b).services[0].active_users,2);
 assert.equal(list(c).services[0].active_users,0);
 f.s.createResellerService(f.actor,{reseller_id:a.id,plan_id:f.plan.id,enabled:false});
 assert.equal(list(b).services.length,0);
 assert.equal(list(b).unavailable[0].active_users,2);
});

test('ListUsers dry run and commit preserve identity, validate ownership and reject stale state',t=>{
 const f=fixture(t),a=f.reseller('alpha'),b=f.reseller('bravo'),id=f.pending(a.id).subscriber_id;
 const read=()=>f.s.listSubscribers(f.actor).find(u=>u.id===id);
 const {username,plan_id,reseller_id,valid_until,status}=read();
 const row={id,revision:0,original_username:username,expected:{plan_id,reseller_id,valid_until,status},patch:{name:'Updated',expiry_serial:47000.5,reseller_id:b.id,status:'suspended'}};
 const post=(dry_run,actor=f.actor,record=row)=>f.s.referenceRequest({actor,method:'POST',path:'/users/bulk',query:{},body:{mode:'listusers',rows:[record],dry_run,...(dry_run?{}:{request_id:randomUUID()})}}).data;
 assert.throws(()=>post(true,a.actor),{status:403});
 const preview=post(true);
 assert.equal(preview.items[0].changes.find(c=>c.field==='valid_until').after,'2028-09-04T09:00:00.000Z');
 assert.equal(read().reseller_id,a.id);assert.notEqual(read().name,'Updated');
 assert.throws(()=>post(false,f.actor,{...row,patch:{password:'excluded'}}),{status:400});
 post(false);
 assert.equal(read().reseller_id,b.id);assert.equal(read().username,username);assert.equal(read().status,'suspended');
 assert.throws(()=>post(false),{status:409});
});

test('group password reset is limited to current direct children within the parent grants',t=>{
 const f=fixture(t),a=f.reseller('parent'),b=f.reseller('branch'),c=f.reseller('leaf'),d=f.reseller('outside');
 const patch=(r,fields,revision=0)=>f.write('/resellers/'+r.id,{revision,...fields},'PATCH');
 patch(b,{parent_reseller_id:a.id});patch(c,{parent_reseller_id:b.id});
 const reset=(target,extra={})=>f.s.referenceRequest({actor:a.actor,path:'/resellers/subpassword',method:'POST',query:{},
   body:{reseller_id:target.id,login:target.email,revision:1,new_password:'!',...extra}}).data;
 assert.throws(()=>reset(b),{status:403});
 const group=f.write('/permissions/groups',{name:'Parent account',permissions:['view_resellers','change_subreseller_passwords']});
 patch(a,{dashboard_group_id:group.id});
 for(const r of [a,c,d])assert.throws(()=>reset(r),{status:403});
 assert.throws(()=>reset(b,{login:c.email}),{status:409});
 assert.throws(()=>reset(b,{new_password:''}),{status:400});
 assert.throws(()=>reset(b,{login_status:'active'}),{status:400});
 assert.deepEqual(reset(b),{changed:true});
 assert.throws(()=>reset(b),{status:409});
 const session=f.s.login(b.email,'!');
 reset(b,{revision:2,new_password:'?'});
 assert.equal(f.s.authenticate(session.token),null);
 assert.equal(f.s.login(b.email,'?').actor.reseller_id,b.id);
 const privileged=f.write('/permissions/groups',{name:'Restricted',permissions:['manage_nas']});
 patch(b,{dashboard_group_id:privileged.id},3);
 assert.throws(()=>reset(b,{revision:4}),{status:403});
 patch(b,{dashboard_group_id:'',parent_reseller_id:d.id},4);
 assert.throws(()=>reset(b,{revision:5}),{status:403});
});

test('stored all-user and transfer permissions extend only their respective views and requests',t=>{
 const f=fixture(t),a=f.reseller('manager'),b=f.reseller('independent'),who=a.actor;
 f.pending(b.id);
 const grants=['view_all_users','view_users','view_resellers','manage_resellers','manage_transfers','add_money','withdraw_money'];
 const group=f.write('/permissions/groups',{name:'Regional manager',permissions:grants});
 const users=status=>f.get('/users/directory',{status},who);
 const targets=kind=>f.get('/money/targets',{kind},who).items.map(row=>row.id);
 assert.equal(users('all').total,0);
 f.write('/resellers/'+a.id,{revision:0,dashboard_group_id:group.id},'PATCH');
 assert.equal(users('all').items[0].reseller_username,b.email);
 assert.equal(users('new_this_month').total,1);
 assert.equal(f.get('/users/quota-usage',{},who).total,1);
 assert.ok(f.get('/resellers',{},who).items.some(row=>row.id===b.id));
 assert.ok(targets('transfer').includes(b.id));
 assert.ok(targets('withdrawal').includes(b.id));
 f.fund(b.id);
 const post=(path,body)=>f.s.referenceRequest({actor:who,method:'POST',path,query:{},body:{...body,request_id:randomUUID()}}).data;
 for(const kind of ['withdrawal','transfer']){
  const row=post('/money/'+kind+'s',{[kind==='transfer'?'to_reseller_id':'from_reseller_id']:b.id,amount_cents:100,confirm_amount_cents:100});
  assert.equal(row.status,'pending');
  assert.equal(row.posted_at,null);
  assert.throws(()=>post('/money/transfers/'+row.id+'/approve',{revision:row.revision}));
 }
 assert.equal(f.get('/money/pending',{},who).items.filter(r=>r.request_only).length,2);
 f.write('/permissions/groups/'+group.id,{revision:group.revision,permissions:['view_users','view_resellers','withdraw_money','add_money']},'PATCH');
 assert.equal(users('all').total,0);
 assert.equal(f.get('/users/quota-usage',{},who).total,0);
 assert.deepEqual(targets('transfer'),[a.id]);
 assert.deepEqual(targets('withdrawal'),[a.id]);
 assert.equal(f.get('/money/pending',{},who).total,0);
});
