import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createService } from '../src/service.mjs';

function fixture(t) {
  const adminPassword=randomUUID();
  const s=createService({encryptionKey:'ba'.repeat(32),adminEmail:'retail-admin',adminPassword,timezone:'UTC'});
  t.after(()=>s.close());
  const admin=s.login('retail-admin',adminPassword).actor;
  const db=s.db;
  const request=(actor,method,path,body={},query={})=>s.referenceRequest({actor,method,path,body,query}).data;
  function reseller(name) {
    const password=randomUUID();
    const row=s.createReseller(admin,{name,email:name+'@example.test',password});
    request(admin,'POST','/money/wallet',{owner_kind:'reseller',owner_id:row.id,direction:'add',
      amount_cents:10000,confirm_amount_cents:10000,request_id:randomUUID()});
    return s.login(row.email,password).actor;
  }
  const owner=reseller('sales');
  const group=request(admin,'POST','/permissions/groups',{name:'Credit terms',permissions:['edit_invoice_due_days']});
  const path='/resellers/'+owner.reseller_id;
  request(admin,'PATCH',path,{revision:request(admin,'GET',path).revision,dashboard_group_id:group.id});
  const plan=s.createPlan(admin,{name:'Retail plan',price_cents:1300,currency:'USD',cycle_days:30,daily_quota_bytes:1000,
    down_kbps:30000,up_kbps:10000,fup_down_kbps:4000,fup_up_kbps:2000});
  s.createResellerService(admin,{reseller_id:owner.reseller_id,plan_id:plan.id,price_cents:800});
  const setFlags=enabled=>db.prepare(`INSERT INTO reference_settings(section,payload_json,secrets_json,revision,updated_at)
    VALUES('billing-cycle',?,'{}',1,?) ON CONFLICT(section) DO UPDATE SET
    payload_json=excluded.payload_json,revision=revision+1,updated_at=excluded.updated_at`)
    .run(JSON.stringify({separate_customer_price:enabled,retail_invoices:enabled}),new Date().toISOString());
  setFlags(true);
  const buyer=(extra={})=>({name:'Sample customer',username:randomUUID(),password:randomUUID(),plan_id:plan.id,...extra});
  const purchase=(extra={})=>{
    const terms={plan_id:plan.id,own_price:true,own_price_cents:2000,discount_percent:10,invoice_due_days:3,...extra};
    const quote=request(owner,'POST','/user-purchase-quote',terms);
    const body=buyer({...terms,request_id:randomUUID(),quote_token:quote.quote_token});
    return {quote,submit:(patch={})=>request(owner,'POST','/users',{...body,...patch})};
  };
  const history=(id,actor=owner)=>request(actor,'GET','/users/'+id+'/retail-invoices');
  const listing=(query={},actor=owner)=>request(actor,'GET','/retail-invoices',{},query);
  const pay=(item,body,actor=owner)=>request(actor,'POST','/users/'+item.subscriber_id+'/retail-invoices/'+item.id+'/payments',body);
  const charge=(amount_cents,reference=randomUUID())=>({request_id:randomUUID(),reference,amount_cents});
  const balances=()=>db.prepare('SELECT account_id,SUM(amount_cents) amount FROM reference_wallet_entries GROUP BY account_id ORDER BY account_id').all();
  return {s,db,admin,request,reseller,owner,plan,setFlags,buyer,purchase,history,listing,pay,charge,balances};
}

test('reseller service debit, customer price, discount, date and renewal stay separate and replay once',t=>{
  const f=fixture(t),{owner,request}=f;
  const {quote,submit}=f.purchase();
  assert.equal(quote.amount_cents,800);
  assert.equal(quote.wallet_after_cents,9200);
  assert.deepEqual(quote.customer_invoice,{currency:'USD',base_cents:2000,own_price:true,own_price_cents:2000,
    discount_percent:10,discount_cents:200,total_cents:1800,due_days:3,status:'pending'});
  assert.equal(f.listing().total,0);
  assert.throws(()=>submit({discount_percent:15}),{status:409});
  assert.equal(f.listing().total,0);
  const sale=submit(),uid=sale.user.id;
  assert.deepEqual(submit(),sale);
  assert.equal(sale.user.discount_percent,10);
  assert.equal(sale.purchase.invoice.amount_cents,800);
  const item=f.history(uid).items[0];
  assert.equal(item.invoice_id,sale.purchase.invoice.id);
  assert.equal(item.remaining_cents,1800);
  assert.equal(Date.parse(item.due_at)-Date.parse(item.created_at),3*86400000);
  const url='/users/'+uid;
  const renewQuote=request(owner,'GET',url+'/renewal-quote');
  assert.equal(renewQuote.customer_invoice.total_cents,1800);
  const renew=()=>request(owner,'POST',url+'/renew',{quote_token:renewQuote.quote_token,expected_valid_until:renewQuote.expected_valid_until,request_id:uuid});
  const uuid=randomUUID(),paid=renew();
  assert.deepEqual(renew(),paid);
  assert.equal(f.history(uid).total,2);
  assert.equal(f.balances()[0].amount,8400);
  assert.equal(f.s.overview(f.admin).metrics.income_by_currency[0].amount_cents,1600);
});

test('partial customer receipts are immutable, exact, replay-safe and never extend service or debit a wallet',t=>{
  const f=fixture(t),sale=f.purchase().submit(),item=f.history(sale.user.id).items[0];
  const before=f.balances(),partial=f.charge(725);
  const receipt=f.pay(item,partial);
  assert.equal(receipt.invoice.status,'partial');
  assert.equal(receipt.invoice.remaining_cents,1075);
  assert.deepEqual(f.pay(item,partial),receipt);
  assert.throws(()=>f.pay(item,{...partial,amount_cents:726}),{status:409});
  assert.throws(()=>f.pay(item,f.charge(1,partial.reference)),{status:409});
  for (const amount of [0,-2,10.5,'10']) assert.throws(()=>f.pay(item,f.charge(amount)),{status:400});
  assert.throws(()=>f.pay(item,f.charge(1076)),{status:409});
  const paid=f.pay(item,f.charge(1075),f.admin);
  assert.equal(paid.invoice.status,'paid');
  assert.equal(paid.invoice.remaining_cents,0);
  assert.equal(paid.invoice.paid_at,paid.payment.created_at);
  assert.throws(()=>f.pay(item,f.charge(1)),{status:409});
  assert.deepEqual(f.pay(item,partial),receipt);
  assert.equal(f.history(sale.user.id).items[0].payments.length,2);
  assert.deepEqual(f.balances(),before);
  assert.equal(f.s.listInvoices(f.admin).length,1);
  assert.equal(f.db.prepare('SELECT valid_until FROM subscribers WHERE id=?').get(sale.user.id).valid_until,sale.user.valid_until);
  assert.throws(()=>f.db.exec('UPDATE retail_invoices SET total_cents=0'),/immutable/);
  assert.throws(()=>f.db.exec('DELETE FROM retail_payments'),/immutable/);
});

test('all-user and single-user retail invoice results preserve seller scope and totals before pagination',t=>{
  const f=fixture(t),other=f.reseller('other');
  const a=f.purchase().submit(),item=f.history(a.user.id).items[0];
  const receipt=f.charge(125);
  f.pay(item,receipt);
  const b=f.purchase({discount_percent:100}).submit();
  assert.equal(f.history(b.user.id).items[0].status,'paid');
  assert.equal(f.listing({search:a.user.username}).total,1);
  assert.equal(f.listing({search:item.number}).total,1);
  assert.equal(f.listing({status:'partial'}).total,1);
  assert.equal(f.listing({status:'paid'}).total,1);
  assert.equal(f.listing({status:'pending'}).total,0);
  const page=f.listing({page:'2',page_size:'1'});
  assert.equal(page.total,2);
  assert.equal(page.items.length,1);
  assert.deepEqual(page.totals_by_currency,[{currency:'USD',invoice_count:2,total_cents:1800,paid_cents:125,remaining_cents:1675}]);
  assert.equal(f.listing({reseller_id:f.owner.reseller_id},other).total,0);
  assert.throws(()=>f.history(a.user.id,other),{status:404});
  assert.throws(()=>f.pay(item,f.charge(1),other),{status:404});
  f.db.prepare('UPDATE subscribers SET reseller_id=? WHERE id=?').run(other.reseller_id,a.user.id);
  assert.throws(()=>f.pay(item,receipt),{status:404});
  assert.equal(f.history(a.user.id,other).total,0);
  assert.equal(f.listing({},other).total,0);
  assert.equal(f.history(a.user.id,f.admin).total,1);
});

test('manual service activation issues one frozen reseller claim, with no backfill or direct-account duplication',t=>{
  const f=fixture(t);
  const create=()=>f.s.createSubscriber(f.admin,f.buyer({reseller_id:f.owner.reseller_id}));
  const payService=sub=>{
    const invoice=f.s.listInvoices(f.admin,Date.now(),sub.id)[0];
    const body={reference:randomUUID(),amount_cents:invoice.amount_cents};
    const record=()=>f.s.recordPayment(f.admin,invoice.id,body);
    record();record();
  };
  f.setFlags(false);
  const legacy=create();
  f.setFlags(true);
  payService(legacy);
  payService(f.s.createSubscriber(f.admin,f.buyer()));
  assert.equal(f.listing({},f.admin).total,0);
  const sub=create();
  f.s.updatePlan(f.admin,f.plan.id,{price_cents:2000});
  payService(sub);
  const history=f.history(sub.id);
  assert.equal(history.total,1);
  assert.equal(history.items[0].total_cents,1300);
  assert.equal(f.balances()[0].amount,10000);
});

test('late failures roll back service purchases and partial collections with their receipts',t=>{
  const f=fixture(t),buy=f.purchase(),before=f.balances();
  f.db.exec("CREATE TRIGGER stop_new BEFORE INSERT ON retail_invoices BEGIN SELECT RAISE(ABORT,'Stopped purchase'); END");
  assert.throws(()=>buy.submit(),/Stopped purchase/);
  assert.deepEqual(f.balances(),before);
  assert.equal(f.s.listInvoices(f.admin).length,0);
  f.db.exec('DROP TRIGGER stop_new');
  const item=f.history(buy.submit().user.id).items[0],body=f.charge(500);
  f.db.exec("CREATE TRIGGER stop_receipt BEFORE INSERT ON audit WHEN NEW.action='Customer payment recorded' BEGIN SELECT RAISE(ABORT,'Stopped payment'); END");
  assert.throws(()=>f.pay(item,body),/Stopped payment/);
  assert.equal(f.history(item.subscriber_id).items[0].paid_cents,0);
  f.db.exec('DROP TRIGGER stop_receipt');
  assert.equal(f.pay(item,body).invoice.paid_cents,500);
});

test('user balances and debt filters include only unpaid customer remainders, even after new invoicing is disabled',t=>{
  const f=fixture(t),other=f.reseller('second');
  const sale=f.purchase().submit(),id=sale.user.id,item=f.history(id).items[0];
  const details=()=>f.request(f.owner,'GET','/users/'+id).user;
  const filter=(status,actor=f.owner)=>f.request(actor,'GET','/users',{},{status});
  assert.deepEqual(details().customer_outstanding_by_currency,[{currency:'USD',amount_cents:1800}]);
  assert.equal(filter('owes_money').total,1);
  assert.equal(filter('overdue').total,0);
  f.pay(item,f.charge(150));
  f.pay(item,f.charge(50));
  f.setFlags(false);
  const late=Date.parse(item.due_at)+3600000;
  t.mock.method(Date,'now',()=>late);
  const partial=details();
  assert.equal(partial.unpaid_customer_invoices,1);
  assert.equal(partial.customer_overdue_days,1);
  assert.equal(partial.overdue_days,1);
  assert.deepEqual(partial.outstanding_by_currency,[]);
  assert.deepEqual(partial.customer_outstanding_by_currency,[{currency:'USD',amount_cents:1600}]);
  assert.equal(filter('owes_money').total,1);
  assert.equal(filter('overdue').items[0].customer_outstanding_by_currency[0].amount_cents,1600);
  assert.equal(filter('overdue',other).total,0);
  assert.equal(f.listing({status:'overdue'}).total,1);
  f.pay(item,f.charge(1600));
  assert.equal(filter('owes_money').total,0);
  assert.equal(filter('overdue').total,0);
  assert.equal(details().unpaid_customer_invoices,0);
  assert.deepEqual(details().customer_outstanding_by_currency,[]);
});
