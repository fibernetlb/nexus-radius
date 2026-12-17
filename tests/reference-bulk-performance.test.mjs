import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { createService } from '../src/service.mjs';
import { transaction } from '../src/db.mjs';

function fixture(t){
 const administratorPassword='SyntheticPerformanceAdmin!123',s=createService({encryptionKey:randomBytes(32).toString('hex'),timezone:'UTC',adminEmail:'bulk-performance-admin',adminPassword:administratorPassword});t.after(()=>s.close());
 const admin=s.login('bulk-performance-admin',administratorPassword).actor;
 const plan=s.createPlan(admin,{name:'Performance fixture plan',price_cents:1200,currency:'USD',cycle_days:30,daily_quota_bytes:1000000,down_kbps:30000,up_kbps:10000,fup_down_kbps:4000,fup_up_kbps:2000});
 const partners=[];for(let number=1;number<=2;number++){const password=`SyntheticPerformancePartner${number}!`,row=s.createReseller(admin,{name:`Performance partner ${number}`,email:`performance-${number}@example.test`,password});partners.push(s.login(row.email,password).actor);}
 const base=s.createSubscriber(admin,{name:'Original performance subscriber',username:'performance-original',password:'SyntheticPerformancePPP!123',plan_id:plan.id,reseller_id:partners[0].reseller_id});
 const original=s.db.prepare('SELECT * FROM subscribers WHERE id=?').get(base.id);
 const insert=s.db.prepare('INSERT INTO subscribers(id,name,username,secret,plan_id,reseller_id,email,status,valid_until,created_at,static_ip,framed_pool) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)');
 transaction(s.db,()=>{for(let number=1;number<3000;number++)insert.run(`performance-seed-${number}`,`Performance seeded subscriber ${number}`,`performance-seed-${number}`,original.secret,plan.id,partners[number%2].reseller_id,null,'active',null,original.created_at,null,null);});
 const initial=s.listInvoices(admin,Date.now(),base.id)[0];s.recordPayment(admin,initial.id,{amount_cents:initial.amount_cents,reference:'SYNTHETIC-PERFORMANCE-PAID'});s.createInvoice(admin,{subscriber_id:base.id});s.createInvoice(admin,{subscriber_id:'performance-seed-1'});
 const tables=['subscribers','invoices','payments','audit','reference_subscriber_profiles','reference_user_events','reference_operations','coa_actions'];
 const counts=()=>Object.fromEntries(tables.map(table=>[table,s.db.prepare(`SELECT COUNT(*) n FROM "${table}"`).get().n]));
 const ref=async(path,body,actor=admin)=>{const response=await s.referenceRequest({actor,method:'POST',path,body,query:{}});assert.ok(response,'Reference route must be handled');return response.data;};
 return {s,admin,partners,plan,base,counts,ref};
}

test('targeted subscriber/invoice reads preserve full row fields, paid snapshots and reseller scope',t=>{
 const {s,admin,partners,base}=fixture(t),now=Date.now();
 const all=s.listSubscribers(admin,now),own=s.listSubscribers(partners[0],now),target=s.listSubscribers(admin,now,base.id);
 assert.equal(all.length,3000);assert.equal(own.length,1500);assert.ok(own.every(row=>row.reseller_id===partners[0].reseller_id));assert.deepEqual(target,all.filter(row=>row.id===base.id));
 assert.deepEqual(s.listSubscribers(partners[0],now,base.id),target);assert.deepEqual(s.listSubscribers(partners[0],now,'performance-seed-1'),[]);assert.deepEqual(s.listSubscribers(partners[1],now,base.id),[]);assert.deepEqual(s.listSubscribers(admin,now,"unknown' OR 1=1 --"),[]);
 const invoices=s.listInvoices(admin,now),selected=s.listInvoices(admin,now,base.id);
 assert.deepEqual(selected,invoices.filter(row=>row.subscriber_id===base.id));assert.equal(selected.length,2);assert.deepEqual(new Set(selected.map(row=>row.status)),new Set(['paid','pending']));
 const paid=selected.find(row=>row.status==='paid');assert.equal(paid.payment_reference,'SYNTHETIC-PERFORMANCE-PAID');assert.ok(paid.billing_terms);assert.equal(typeof paid.paid_this_month,'boolean');assert.equal(paid.payment_amount_cents,paid.amount_cents);
 assert.deepEqual(s.listInvoices(partners[0],now,base.id),selected);assert.deepEqual(s.listInvoices(partners[1],now,base.id),[]);assert.deepEqual(s.listInvoices(partners[0],now,'performance-seed-1'),[]);assert.equal(s.listInvoices(admin,now,'performance-seed-1').length,1);
 assert.throws(()=>s.listSubscribers(admin,now,''),{status:400});assert.throws(()=>s.listInvoices(admin,now,{}),{status:400});
});

test('100-row reference preview/apply/update target each returned user on a 3000-subscriber fixture',{timeout:30000},async t=>{
 const {s,admin,plan,partners,counts,ref}=fixture(t),calls={subscribers:[],invoices:[]},originalSubscribers=s.listSubscribers,originalInvoices=s.listInvoices;
 await ref('/money/wallet',{owner_kind:'reseller',owner_id:partners[0].reseller_id,direction:'add',amount_cents:500000,confirm_amount_cents:500000,currency:'USD',request_id:randomUUID()});
 s.listSubscribers=(...args)=>{calls.subscribers.push({now:args[1],id:args[2]});return originalSubscribers(...args);};
 s.listInvoices=(...args)=>{calls.invoices.push({now:args[1],id:args[2]});return originalInvoices(...args);};
 t.after(()=>{s.listSubscribers=originalSubscribers;s.listInvoices=originalInvoices;});
 const rows=Array.from({length:100},(_,number)=>({name:`Performance bulk ${number}`,username:`performance-bulk-${number}`,password:'SyntheticPerformanceBulkPPP!123',plan_id:plan.id,reseller_id:partners[0].reseller_id,note:'Synthetic bulk profile',mobile:`555${String(number).padStart(5,'0')}`,own_price:true,own_price_cents:900+number,invoice_due_days:5}));
 function reset(){calls.subscribers.length=0;calls.invoices.length=0;}
 function checkReads(label,subscriberCount=null,invoiceCount=null){if(subscriberCount!==null)assert.equal(calls.subscribers.length,subscriberCount,`${label}: subscriber row views`);else assert.ok(calls.subscribers.length>0&&calls.subscribers.length<=500,`${label}: subscriber reads stay proportional to the batch`);if(invoiceCount!==null)assert.equal(calls.invoices.length,invoiceCount,`${label}: invoice row views`);else assert.ok(calls.invoices.length>0&&calls.invoices.length<=500,`${label}: invoice reads stay proportional to the batch`);for(const item of [...calls.subscribers,...calls.invoices]){assert.equal(typeof item.id,'string',`${label}: every read must target a subscriber`);assert.ok(item.id.length>0);assert.equal(Number.isFinite(item.now),true);}}
 const before=counts(),timings={};let started=performance.now();
 const preview=await ref('/users/bulk',{mode:'create',dry_run:true,rows});timings.preview=performance.now()-started;
 assert.equal(preview.total,100);assert.equal(preview.atomic,true);assert.equal(preview.dry_run,true);assert.deepEqual(counts(),before);checkReads('preview');
 reset();const body={mode:'create',dry_run:false,request_id:randomUUID(),rows,batch_quote_token:preview.batch_quote_token};started=performance.now();const applied=await ref('/users/bulk',body);timings.apply=performance.now()-started;
 checkReads('apply');assert.equal(applied.items.length,100);assert.equal(counts().subscribers,before.subscribers+100);assert.equal(counts().invoices,before.invoices+100);
 for(let number=0;number<100;number++){const row=applied.items[number];assert.equal(row.username,rows[number].username);assert.equal(row.note,rows[number].note);assert.equal(row.mobile,rows[number].mobile);assert.equal(row.own_price_cents,rows[number].own_price_cents);assert.equal(row.revision,1);for(const field of ['active','inactive','expired','online','quota_bytes','currency','manual_credit_bytes','total_quota_credit_bytes'])assert.ok(Object.hasOwn(row,field),`Response retains ${field}`);assert.equal(Object.hasOwn(row,'secret'),false);}
 reset();assert.deepEqual(await ref('/users/bulk',body),applied);checkReads('idempotent replay',0,0);
 reset();const updates=applied.items.map((row,index)=>({id:row.id,revision:row.revision,name:`Updated performance ${index}`,note:'Updated profile metadata'}));started=performance.now();const updated=await ref('/users/bulk',{mode:'update',dry_run:false,request_id:randomUUID(),rows:updates});timings.update=performance.now()-started;checkReads('update');
 assert.ok(updated.items.every((row,index)=>row.name===updates[index].name&&row.note==='Updated profile metadata'&&row.revision===2));
 reset();const beforeFailure=counts(),invalidRows=rows.map((row,index)=>({...row,username:`performance-invalid-${index}`}));invalidRows[99].password='bad\u0000value';
 await assert.rejects(ref('/users/bulk',{mode:'create',dry_run:true,rows:invalidRows}),failure=>failure.status===400&&failure.row_index===99);assert.deepEqual(counts(),beforeFailure,'A late preview failure rolls back every prior row, invoice, profile, event, wallet debit, payment and operation');checkReads('late failed row');
 t.diagnostic(`Starting scope:3000; rows:100; preview=${timings.preview.toFixed(1)}ms apply=${timings.apply.toFixed(1)}ms update=${timings.update.toFixed(1)}ms; wallet-funded, quote-confirmed batches; all row reads targeted and proportional to batch size; full-list reads:0; replay reads:0.`);
 assert.equal(admin.role,'admin');
});
