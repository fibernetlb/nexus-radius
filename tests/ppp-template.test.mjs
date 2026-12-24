import test from 'node:test';
import assert from 'node:assert/strict';
import {inflateRawSync} from 'node:zlib';
import {pppTemplate,parsePppTemplate} from '../public/ppp-template.js';
import {writeXlsx} from '../public/subscriber-xlsx.js';

const demo=(count=3)=>Array.from({length:count},(_,i)=>({
  id:'test-id-'+i,username:'test.ppp.'+i,revision:i,provisioning_required:i%2===0
}));
const heading=['PPP username','New PPP password','Client ID','Revision'];

// Inspect only the local headers of a ZIP produced by our own writer.
function parts(bytes){
  const zip=Buffer.from(bytes),files=new Map();
  let at=0;
  while(zip.readUInt32LE(at)===0x04034b50){
    const length=zip.readUInt32LE(at+18),size=zip.readUInt16LE(at+26);
    const start=at+30+size+zip.readUInt16LE(at+28);
    const path=zip.toString('utf8',at+30,at+30+size);
    files.set(path,inflateRawSync(zip.subarray(start,start+length)).toString());
    at=start+length;
  }
  return files;
}

test('PPP export includes no stored credentials or unrelated fields and unlocks only blank text cells',async()=>{
  const people=demo(1);
  for(const field of ['secret','password','name','email','mobile']){
    Object.defineProperty(people[0],field,{enumerable:true,get(){throw Error('Unexpected field read');}});
  }
  const template=pppTemplate(people);
  assert.equal(template.length,1);
  const [sheet]=template;
  assert.equal(sheet.name,'Nexus PPP');
  assert.deepEqual(sheet.rows,[heading,['test.ppp.0','','test-id-0','0']]);
  assert.deepEqual(sheet.readOnly,[0,2,3]);
  assert.deepEqual(sheet.unlocked,[1]);
  const files=parts(await writeXlsx(template)),xml=files.get('xl/worksheets/sheet1.xml');
  assert.match(xml,/<sheetProtection sheet="1"/);
  assert.match(xml,/<c r="B2" s="5"\/>/);
  assert.equal(xml.match(/ s="5"/g)?.length,1);
  for(const col of ['A','C','D'])assert.match(xml,new RegExp('<c r="'+col+'2" s="1" t="inlineStr"'));
  assert.match(files.get('xl/styles.xml'),/<xf numFmtId="49" [^>]*applyProtection="1"><protection locked="0"/);
  const normal=parts(await writeXlsx([{name:'Clients',rows:[['Heading'],['value']]}]));
  assert.doesNotMatch(normal.get('xl/worksheets/sheet1.xml'),/sheetProtection| s="5"/);
});

test('blank entries stay untouched, reordered subscribers match exactly, and literal text is preserved',()=>{
  const people=demo(5),sheets=pppTemplate(people),rows=sheets[0].rows;
  const values=['000042','  مثال 🟠  ','=literal!','1'];
  values.forEach((value,i)=>{rows[i+1][1]=value;});
  [rows[1],rows[2]]=[rows[2],rows[1]];
  for(const row of rows)Object.freeze(row);
  Object.freeze(rows);
  const result=parsePppTemplate(sheets,people);
  assert.deepEqual(result.issues,[]);
  assert.equal(result.skipped,1);
  assert.deepEqual(result.rows,[1,0,2,3].map(index=>({
    id:people[index].id,expected_username:people[index].username,revision:index,password:values[index]
  })));
});

test('stale, changed and unknown identities fail closed and issues never include contents',()=>{
  const people=demo(5),sheets=pppTemplate(people),rows=sheets[0].rows;
  for(const row of rows.slice(1))row[1]='synthetic-'+row[2];
  rows[1][0]=rows[1][0].toUpperCase();
  rows[2][2]='unmatched-id';
  people[2].revision++;
  rows[4][3]='03';
  people[4].username='test.renamed';
  const result=parsePppTemplate(sheets,people);
  assert.equal(result.rows.length,0);
  assert.deepEqual(result.issues.map(it=>it.row),[2,3,4,5,6]);
  assert.doesNotMatch(JSON.stringify(result.issues),/synthetic|unmatched-id|test[.-]/i);
});

test('duplicates by ID or name reject both occurrences, even if the other row has no input',()=>{
  for(const col of [0,2]){
    const people=demo(),sheets=pppTemplate(people),rows=sheets[0].rows;
    for(const row of rows.slice(1))row[1]='x';
    rows[2][col]=rows[1][col];
    const result=parsePppTemplate(sheets,people);
    assert.deepEqual(result.issues.map(it=>it.row),[2,3]);
    assert.deepEqual(result.rows.map(it=>it.id),[people[2].id]);
    rows[2][1]='';
    const partial=parsePppTemplate(sheets,people);
    assert.deepEqual(partial.issues.map(it=>it.row),[2]);
    assert.equal(partial.skipped,1);
    assert.deepEqual(partial.rows.map(it=>it.id),[people[2].id]);
  }
});

test('PPP setup requires printable, nonblank literal text up to 256 characters',()=>{
  const values=['  ',12345,'bad\nline','\x00','\x7f','\ud800',undefined,'x'.repeat(257),'x'.repeat(256)];
  const people=demo(values.length),sheets=pppTemplate(people);
  values.forEach((v,i)=>{sheets[0].rows[i+1][1]=v;});
  const result=parsePppTemplate(sheets,people);
  assert.equal(result.issues.length,values.length-1);
  assert.deepEqual(result.rows.map(item=>item.id),[people.at(-1).id]);
  assert.doesNotMatch(JSON.stringify(result.issues),/12345|bad|xxx/);
});

test('only the purpose-built sheet and selection of known subscribers are accepted',()=>{
  const people=demo(),[sheet]=pppTemplate(people);
  for(const source of [null,[],[sheet,sheet],[{...sheet,name:'Clients'}],
    [{...sheet,rows:[[...heading,'Extra']]}],[{...sheet,rows:[[...heading].reverse()]}]]){
    assert.throws(()=>parsePppTemplate(source,people),/Nexus PPP/);
  }
  for(const field of ['username','id']){
    const ambiguous=demo();
    ambiguous[1][field]=ambiguous[0][field];
    assert.throws(()=>pppTemplate(ambiguous),/subscriber list/);
    assert.throws(()=>parsePppTemplate([sheet],ambiguous),/subscriber list/);
  }
  const malformed=[{...sheet,rows:[heading,['incomplete'],[...sheet.rows[2],'extra']]}];
  assert.deepEqual(parsePppTemplate(malformed,people).issues.map(i=>i.row),[2,3]);
});

test('one template supports the directory limit, with a hard ceiling on incoming and outgoing rows',()=>{
  const people=demo(10000),sheets=pppTemplate(people);
  assert.equal(parsePppTemplate(sheets,people).skipped,10000);
  sheets[0].rows.push(sheets[0].rows[1]);
  assert.throws(()=>parsePppTemplate(sheets,people),/10,000/);
  assert.throws(()=>pppTemplate(demo(10001)),/10,000/);
});

test('Excel pairs exact PPP usernames with unchanged text regardless of row and column order',()=>{
 const users=demo(),input=[{name:'Sheet1',rows:[['Password','Expiry','Username'],
   [' 00aB#ع ','47000',users[2].username],['00123','',users[0].username],
   ['unmatched','',users[1].username.toUpperCase()],['','',users[1].username],[]]}];
 const result=parsePppTemplate(input,users);
 assert.deepEqual(result.rows.map(r=>[r.id,r.password]),[[users[2].id,' 00aB#ع '],[users[0].id,'00123']]);
 assert.equal(result.skipped,2);
 assert.equal(result.issues.length,0);
 assert.deepEqual(result.unmatched,[{row:4,username:users[1].username.toUpperCase()}]);
 input[0].rows.push(['another','',users[2].username]);
 assert.equal(parsePppTemplate(input,users).issues.length,2);
 assert.throws(()=>parsePppTemplate([{name:'Sheet1',rows:[['Username','Password','Password']]}],users));
});
