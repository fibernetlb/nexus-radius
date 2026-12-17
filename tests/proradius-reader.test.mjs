import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {Readable} from 'node:stream';
import {gzipSync} from 'node:zlib';
import {readProradius} from '../src/proradius-reader.mjs';
import {openingCents} from '../src/proradius-wallets.mjs';

const tableOrder=['invoices','khclient','khreseller','servicequota','translog','translog_payment'];
const schema={
 invoices:['id','price','description','paid','username','created_by','invoice_date','remaining'],
 khclient:['username','pass_field','shortname','mobile','service_id','macaddress','reseller_id','wifi_password','new_field','balance','line_id'],
 khreseller:['id','username','whatsapp_token','name','money','credit','totp_secret','monthlyaccount'],
 servicequota:['id','servicename','defaultprice','tx'],
 translog:['id','amount','done_by','comment','description','oldbalance','newbalance','transdate'],
 translog_payment:['id','amount','translog_id','comment','done_by','paid_on']
};
const values={
 invoices:"(90071992547409930,0013.000,'omit',1,'first','omit','2026-01-02 00:00:00',-0.004500)",
 khclient:"('first','omit','D\\'Angelo, A. (Unit 4)','+1',2,'omit',1,'omit','omit',8,110), ('second',_binary 'omit','عمر ''Test''',NULL,2,NULL,1,0x00AB,'omit',0,111)",
 khreseller:"(1,'reseller','omit','Test',7,9,'omit',1)",
 servicequota:"(2,'Standard',+1300.00e-2,500)",
 translog:"(3,.1200,'omit','omit','omit',0,-1.20,'2026-01-02')",
 translog_payment:"(4,1.2,3,'omit','omit',NULL)"
};
const col=name=>'\x60'+name+'\x60';
function fixture({columns=schema,data=values,marker=true,inline=false,extra=''}={}){
 const lines=['-- MySQL dump','/*!40101 SET NAMES utf8mb4 */;','CREATE TABLE '+col('other')+' (x varchar(20));','INSERT INTO '+col('other')+" VALUES ('omit');",extra];
 for(const t of tableOrder){
  const body=columns[t].map(k=>'  '+col(k)+' decimal(24,2)').join(inline?',':',\n');
  lines.push('CREATE TABLE '+col(t)+' ('+(inline?'':'\n')+body+', PRIMARY KEY ('+col(columns[t][0])+')'+(inline?'':'\n')+') ENGINE=InnoDB;');
  lines.push('LOCK TABLES '+col(t)+' WRITE;');
  if(data[t])lines.push('INSERT INTO '+col(t)+' VALUES '+data[t]+';');
  lines.push('UNLOCK TABLES;');
 }
 if(marker)lines.push('-- Dump completed on 2026-01-02 18:00:00','-- another standard comment');
 return lines.join('\n');
}
const collect=async input=>{
 const received={};
 const metadata=await readProradius(input,{onRow(table,record){(received[table]??=[]).push(record);}});
 return {received,metadata};
};
test('data-only reader uses declared column order, exact decimal and date strings, safe fields and compressed hash',async()=>{
 const data=Buffer.from(fixture()),archive=gzipSync(data);
 const {received,metadata}=await collect(archive);
 assert.deepEqual(metadata,{sha256:createHash('sha256').update(archive).digest('hex'),compressed_bytes:archive.length,expanded_bytes:data.length,
  counts:{invoices:1,khclient:2,khreseller:1,servicequota:1,translog:1,translog_payment:1}});
 assert.deepEqual(received.khclient,[
  {username:'first',shortname:"D'Angelo, A. (Unit 4)",mobile:'+1',service_id:'2',reseller_id:'1',line_id:'110'},
  {username:'second',shortname:"عمر 'Test'",mobile:null,service_id:'2',reseller_id:'1',line_id:'111'}]);
 assert.deepEqual(received.khreseller,[{id:'1',username:'reseller',name:'Test',monthlyaccount:'1'}]);
 assert.deepEqual(received.invoices,[{id:'90071992547409930',price:'0013.000',paid:'1',username:'first',invoice_date:'2026-01-02 00:00:00',remaining:'-0.004500'}]);
 assert.deepEqual(received.servicequota,[{id:'2',servicename:'Standard',defaultprice:'+1300.00e-2'}]);
 assert.deepEqual(received.translog,[{id:'3',amount:'.1200',oldbalance:'0',newbalance:'-1.20',transdate:'2026-01-02'}]);
 assert.deepEqual(received.translog_payment,[{id:'4',amount:'1.2',translog_id:'3',paid_on:null}]);
 assert.equal(JSON.stringify(received).includes('omit'),false);
});
test('only explicitly selected wallet amounts are projected and source credit limits stay excluded',async()=>{
 const columns={...schema,khclient:schema.khclient.map(k=>k==='new_field'?'wallet':k)};
 const data={...values,khclient:values.khclient.replace("'omit',8,110","6.25,8,110").replace("0x00AB,'omit',0","0x00AB,0,0")};
 const input=gzipSync(fixture({columns,data}));
 for(const sections of [{},{wallets:true},{subscriberWallets:true},{wallets:true,subscriberWallets:true}]){
  const rows={};
  await readProradius(input,{sections,onRow:(t,r)=>{rows[t]??=r;}});
  assert.equal(rows.khreseller.money,sections.wallets?'7':undefined);
  assert.equal(rows.khclient.wallet,sections.subscriberWallets?'6.25':undefined);
  assert.equal(rows.khclient.balance,undefined);
  assert.equal(rows.khreseller.credit,undefined);
  assert.ok(!JSON.stringify(rows).includes('omit'));
 }
});
test('opening amounts use bounded decimal rounding, including negative ties',()=>{
 for(const [s,n] of [['0',0],['-0.00499',0],['0.005',1],['1.005',101],['-1.005',-101],
   ['-23456e-4',-235],['10.032222',1003],['1E7',1000000000],['-10000000',-1000000000]])
  assert.equal(openingCents(s),n);
 for(const s of ['10000000.01','-10000000.01','1e999','-Inf','',null,undefined,'5ab',' 10','1,000',0,'1'.repeat(81)])
  assert.equal(openingCents(s),null);
});
test('split chunks, CRLF, quoted punctuation, MySQL escapes, non-UTF8 ignored fields and long rows',async()=>{
 const mixed=String.raw`a\\b\nc\td\re\0f\Zg\bh\"i\%j\_k`;
 const data={...values,servicequota:"(2,'"+mixed+"',1,0)",khclient:values.khclient.replace('omit','X'.repeat(130000))};
 const sql=Buffer.from('\uFEFF'+fixture({data,inline:true}).replaceAll('\n','\r\n'));
 sql[sql.indexOf('XXXXX')]=255;
 const archive=gzipSync(sql);
 const chunks=Readable.from((function*(){for(let i=0;i<archive.length;i+=7)yield archive.subarray(i,i+7);})());
 const {received,metadata}=await collect(chunks);
 assert.equal(received.servicequota[0].servicename,'a\\b\nc\td\re\0f\x1ag\bh"i\\%j\\_k');
 assert.equal(received.khclient[1].shortname,"عمر 'Test'");
 assert.equal(metadata.expanded_bytes,sql.length);
});
test('ordinary dump comments after marker are accepted and empty table counts stay zero',async()=>{
 const data={...values,translog_payment:null};
 const {metadata}=await collect(gzipSync(fixture({data}).replace(/-- Dump completed on .*/,'-- Dump completed')));
 assert.equal(metadata.counts.translog_payment,0);
});
test('incomplete sources, malformed tuple boundaries, expressions and corrupt archives fail without reflecting values',async()=>{
 const bad=[
  fixture({marker:false}),
  fixture().replaceAll(col('khclient'),col('unlisted')),
  fixture({columns:{...schema,servicequota:['id','servicename','servicename','defaultprice']}}),
  fixture().replace('VALUES '+values.translog+';','VALUES '+values.translog),
  fixture().replace('VALUES '+values.khclient,'('+col('username')+') VALUES '+values.khclient),
  ...["(2,'private-marker',13)","(2,'private-marker',13,1,2)","(2,'private-marker,13,1)","(2,'private-marker',1e+,0)","(2,'private-marker',sum(1),0)","(2,'private-marker',1,0),","(2,'private-marker',1,0); SELECT 1"].map(servicequota=>fixture({data:{...values,servicequota}}))
 ];
 for(const source of bad)await assert.rejects(collect(gzipSync(source)),error=>error.status===400&&!error.message.includes('private-marker'));
 const bytes=gzipSync(fixture());
 await assert.rejects(collect(bytes.subarray(0,-4)),{status:400});
 bytes[bytes.length-8]^=4;
 await assert.rejects(collect(bytes),{status:400});
 await assert.rejects(collect(Buffer.from('private-marker')),{status:400});
});
test('bounds fields, lines and schema width and stops on synchronous staging errors',async()=>{
 const servicequota="(2,'"+'x'.repeat(65537)+"',13,1)";
 await assert.rejects(collect(gzipSync(fixture({data:{...values,servicequota}}))),{status:413});
 await assert.rejects(collect(gzipSync(fixture({extra:'x'.repeat(8*1024*1024+1)}))),{status:413});
 await assert.rejects(collect(gzipSync(fixture({columns:{...schema,servicequota:[...schema.servicequota,...Array.from({length:254},(_,i)=>'other'+i)]}}))),{status:413});
 let seen=0;
 await assert.rejects(readProradius(gzipSync(fixture()),{onRow(){seen++;throw Error('private-marker');}}),error=>error.status===400&&!error.message.includes('private-marker'));
 assert.equal(seen,1);
 await assert.rejects(readProradius(gzipSync(fixture()),{onRow:async()=>{}}),{status:400});
});
