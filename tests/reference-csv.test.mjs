import test from 'node:test';import assert from 'node:assert/strict';
import {parseSubscriberCsv,csvCell} from '../public/reference-csv.js';
test('CSV import preserves quoted commas,newlines,escaped quotes and exact passwords',()=>{
 const rows=parseSubscriberCsv('username,password,name,note\r\nu1," secret,word ","First, Last","line1\nline2 ""quoted"""\r\n');
 assert.deepEqual(rows,[{username:'u1',password:' secret,word ',name:'First, Last',note:'line1\nline2 "quoted"'}]);
});
test('CSV import converts typed fields and rejects malformed columns,duplicate headers and unclosed quotes',()=>{
 assert.deepEqual(parseSubscriberCsv('id,revision,own_price,own_price_cents,reseller_id\nx,0,false,,\n'),[{id:'x',revision:0,own_price:false,reseller_id:null}]);
 for(const text of ['a,a\nx,y','a,b\nx','a\n"unclosed','a\n"x"oops','a\nunquoted"x'])assert.throws(()=>parseSubscriberCsv(text));
 assert.throws(()=>parseSubscriberCsv('username\n'+Array.from({length:101},(_,i)=>'u'+i).join('\n')),/100/);
});
test('CSV export preserves billing signs and escapes spreadsheet formulas without dropping data',()=>{
 assert.equal(csvCell(-100),'"\'-100"');assert.equal(csvCell('  =1+2'),'"\'  =1+2"');assert.equal(csvCell('a"b'),'"a""b"');assert.equal(csvCell(2500),'"2500"');
});
