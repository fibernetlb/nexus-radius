import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { secretBox, randomId } from '../src/security.mjs';
import { REFERENCE_DOCUMENTS_SCHEMA, createReferenceDocuments } from '../src/reference-documents.mjs';
import { createReferenceSubscribers } from '../src/reference-subscribers.mjs';

function crc32(bytes) { let crc=0xffffffff;for(const value of bytes){crc^=value;for(let bit=0;bit<8;bit++)crc=(crc>>>1)^(crc&1?0xedb88320:0);}return(crc^0xffffffff)>>>0; }
function png(marker='CONFIDENTIAL_PHOTO_PASSPORT_PAYLOAD', targetSize=0) {
  const chunk=(kind,data)=>{const type=Buffer.from(kind),size=Buffer.alloc(4),crc=Buffer.alloc(4);size.writeUInt32BE(data.length);crc.writeUInt32BE(crc32(Buffer.concat([type,data])));return Buffer.concat([size,type,data,crc]);};
  const header=Buffer.alloc(13);header.writeUInt32BE(1);header.writeUInt32BE(1,4);header[8]=8;header[9]=6;
  const chunks=[Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',header),chunk('tEXt',Buffer.from('Test\0'+marker)),chunk('IDAT',deflateSync(Buffer.from([0,240,80,110,255]))),chunk('IEND',Buffer.alloc(0))];
  const size=chunks.reduce((sum,b)=>sum+b.length,0);if(targetSize>size+12)chunks.splice(3,0,chunk('tEXt',Buffer.alloc(targetSize-size-12,65)));return Buffer.concat(chunks);
}
const jpeg=()=>Buffer.from([255,216,255,192,0,11,8,0,1,0,1,1,1,17,0,255,218,0,8,1,1,0,0,63,0,63,255,217]);
const pdf=(extra='')=>Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Type /Catalog ${extra} >>\nendobj\ntrailer\n<< /Root 1 0 R >>\nstartxref\n0\n%%EOF\n`);
function fixture(t,options={}) {
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE resellers(id TEXT PRIMARY KEY,status TEXT NOT NULL);INSERT INTO resellers VALUES('r1','active'),('r2','active');
    CREATE TABLE operators(id TEXT PRIMARY KEY,role TEXT NOT NULL,reseller_id TEXT REFERENCES resellers(id),status TEXT NOT NULL);INSERT INTO operators VALUES('a1','admin',NULL,'active'),('o1','reseller','r1','active'),('o2','reseller','r2','active'),('read1','reseller','r1','active');
    CREATE TABLE subscribers(id TEXT PRIMARY KEY,reseller_id TEXT REFERENCES resellers(id));INSERT INTO subscribers VALUES('s1','r1'),('s2','r2');
    CREATE TABLE reference_operator_access(operator_id TEXT PRIMARY KEY REFERENCES operators(id));
    CREATE TABLE reference_user_documents(id TEXT PRIMARY KEY,subscriber_id TEXT NOT NULL REFERENCES subscribers(id),kind TEXT NOT NULL,metadata_json TEXT NOT NULL,revision INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,deleted_at TEXT);
    CREATE TABLE document_audit(operator_id TEXT,action TEXT,detail TEXT,reseller_id TEXT);
    CREATE TABLE reference_user_events(id TEXT PRIMARY KEY,subscriber_id TEXT,reseller_id TEXT,operator_id TEXT,type TEXT,summary TEXT,details_json TEXT,created_at TEXT);
    ${REFERENCE_DOCUMENTS_SCHEMA}`);
  const get=(sql,...args)=>db.prepare(sql).get(...args),run=(sql,...args)=>db.prepare(sql).run(...args),state={failAudit:false};
  const fail=(status,message)=>{throw Object.assign(new Error(message),{status});};
  const ctx={db,get,run,box:secretBox('a6'.repeat(32)),randomId,documentBudgetBytes:options.budget,iso:()=>new Date().toISOString(),tx(fn){db.exec('BEGIN IMMEDIATE');try{const result=fn();db.exec('COMMIT');return result;}catch(error){db.exec('ROLLBACK');throw error;}},check(actor){if(!actor)fail(401,'Sign in');},audit(actor,action,detail,resellerId){if(state.failAudit)throw Error('Audit unavailable');run('INSERT INTO document_audit VALUES(?,?,?,?)',actor.id,action,detail,resellerId);},fail,...(options.authorize?{authorizeRequest:options.authorize}:{} )};
  const api=createReferenceDocuments(ctx),admin={id:'a1',role:'admin'},owner={id:'o1',role:'reseller',reseller_id:'r1'},other={id:'o2',role:'reseller',reseller_id:'r2'},reader={id:'read1',role:'reseller',reseller_id:'r1',read_only:true};
  const request=(method,path,body={},actor=admin,query={})=>api.handle({actor,method,path,body,query});
  const upload=(bytes=png(),extra={},actor=admin,user='s1')=>request('POST',`/users/${user}/documents/upload`,{kind:'id_front',filename:'fixture.png',media_type:'image/png',base64:bytes.toString('base64'),...extra},actor).data;
  const download=(id,actor=admin,user='s1')=>request('GET',`/users/${user}/documents/${id}/content`,{},actor).data;
  return{db,get,run,state,ctx,api,admin,owner,other,reader,request,upload,download};
}

test('PNG upload stores only encrypted content, exact digest/size, scoped metadata and download bytes',t=>{
  const f=fixture(t),bytes=png(),row=f.upload(bytes,{},f.owner);assert.equal(row.has_content,true);assert.equal(row.revision,0);assert.equal(row.size_bytes,bytes.length);assert.equal(row.sha256,createHash('sha256').update(bytes).digest('hex'));assert.equal(row.download_only,true);
  const stored=f.get('SELECT * FROM reference_document_content');assert.ok(stored.ciphertext.startsWith('v1:'));const encoded=JSON.stringify(stored);assert.equal(encoded.includes(bytes.toString('base64')),false);assert.equal(encoded.includes('CONFIDENTIAL_PHOTO_PASSPORT_PAYLOAD'),false);assert.equal('base64' in row,false);assert.equal('ciphertext' in row,false);
  const file=f.download(row.id,f.owner);assert.equal(file.base64,bytes.toString('base64'));assert.equal(file.filename,'fixture.png');assert.equal(file.download_only,true);assert.equal(f.get('SELECT reseller_id FROM document_audit').reseller_id,'r1');
});

test('JPEG and passive PDF content types are recognized independently of names',t=>{
  const f=fixture(t);for(const [bytes,media_type,filename]of [[jpeg(),'image/jpeg','picture.jpeg'],[pdf(),'application/pdf','document.pdf']]){const row=f.upload(bytes,{media_type,filename});assert.equal(f.download(row.id).media_type,media_type);assert.equal(row.size_bytes,bytes.length);}
});

test('admin/reseller scope is checked from stored identity on every request and cannot be spoofed',t=>{
  const f=fixture(t),row=f.upload();assert.throws(()=>f.download(row.id,f.other),{status:404});assert.throws(()=>f.upload(png(),{},f.other),{status:404});assert.throws(()=>f.download(row.id,{...f.other,role:'admin'}),{status:404});assert.throws(()=>f.request('GET',`/users/s2/documents/${row.id}/content`,{},f.admin),{status:404});
  f.run("UPDATE operators SET status='suspended' WHERE id='o1'");assert.throws(()=>f.download(row.id,f.owner),{status:401});
});

test('restricted reads require central view authorization and stale unflagged writes remain blocked',t=>{
  const f=fixture(t),row=f.upload();f.run("INSERT INTO reference_operator_access VALUES('read1')");assert.throws(()=>f.download(row.id,f.reader),{status:403});assert.throws(()=>f.upload(png(),{}, {...f.reader,read_only:false}),{status:403});assert.throws(()=>f.request('PATCH',`/users/s1/documents/${row.id}/content`,{revision:0,filename:'fixture.png',media_type:'image/png',base64:png().toString('base64')},{...f.reader,read_only:false}),{status:403});
  const calls=[];const authorized=createReferenceDocuments({...f.ctx,authorizeRequest:(actor,method,path)=>{calls.push([method,path]);if(actor.id==='read1')return {...actor,read_only:true,role:'reseller',reseller_id:'r1'};return actor;}});assert.equal(authorized.handle({actor:f.reader,method:'GET',path:`/users/s1/documents/${row.id}/content`}).data.has_content,undefined);assert.equal(calls[0][1],`/api/reference/users/s1/documents/${row.id}/content`);
});

test('canonical base64 and file/container limits reject disguised HTML SVG executables and forged MIME',t=>{
  const f=fixture(t);for(const bytes of [Buffer.from('<html><script>alert(1)</script></html>'),Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),Buffer.from('MZ'+'.'.repeat(100)),Buffer.from([127,69,76,70,1,1,1,0])])assert.throws(()=>f.upload(bytes),{status:415});
  assert.throws(()=>f.upload(png(),{media_type:'application/pdf',filename:'fixture.pdf'}),{status:415});assert.throws(()=>f.upload(png(),{filename:'picture.svg'}),{status:400});assert.throws(()=>f.upload(png(),{base64:'data:image/png;base64,'+png().toString('base64')}),{status:400});assert.throws(()=>f.upload(png(),{base64:png().toString('base64')+'\n'}),{status:400});assert.throws(()=>f.upload(png(),{base64:'YR=='}),{status:400});assert.throws(()=>f.upload(Buffer.alloc(1048577)),{status:413});
  assert.throws(()=>f.upload(Buffer.concat([png(),Buffer.from('extra')])) ,{status:400});assert.throws(()=>f.upload(Buffer.from([255,216,255,60,104,116,109,108,62,0,255,217]),{filename:'x.jpg',media_type:'image/jpeg'}),{status:400});assert.equal(f.get('SELECT COUNT(*) n FROM reference_document_content').n,0);
});

test('active or compressed-object PDFs and invalid paths/unknown fields are rejected',t=>{
  const f=fixture(t);for(const token of ['/JavaScript','/J#61vaScript','/JS','/OpenAction','/Launch','/EmbeddedFile','/ObjStm','/URI'])assert.throws(()=>f.upload(pdf(token),{media_type:'application/pdf',filename:'document.pdf'}),{status:400});
  for(const filename of ['../photo.png','C:\\photo.png','photo.png.exe','.photo.png','CON.png','bad\n.png'])assert.throws(()=>f.upload(png(),{filename}),{status:400});assert.throws(()=>f.upload(png(),{ciphertext:'injection'}),{status:400});assert.throws(()=>f.upload(png(),{document_mode:'unknown'}),{status:400});
});

test('replacement is optimistic, atomic, preserves initial attribution and retains only latest encrypted bytes',t=>{
  const f=fixture(t),first=f.upload(),changed=png('REPLACED_PRIVATE_CONTENT'),path=`/users/s1/documents/${first.id}/content`,body={revision:0,filename:'replacement.png',media_type:'image/png',base64:changed.toString('base64')};
  assert.throws(()=>f.request('PATCH',path,{...body,revision:undefined}),{status:428});assert.throws(()=>f.request('PATCH',path,{...body,revision:1}),{status:409});assert.throws(()=>f.request('PATCH',path,{...body,kind:'connection'}),{status:400});
  const result=f.request('PATCH',path,body,f.owner).data;assert.equal(result.revision,1);assert.equal(result.content_revision,1);assert.equal(result.kind,'id_front');assert.equal(f.download(first.id).base64,changed.toString('base64'));assert.equal(f.get('SELECT COUNT(*) n FROM reference_document_content').n,1);const stored=f.get('SELECT created_by,updated_by FROM reference_document_content');assert.equal(stored.created_by,'a1');assert.equal(stored.updated_by,'o1');assert.equal(f.get("SELECT COUNT(*) n FROM document_audit WHERE action='Document content replaced'").n,1);
});

test('audit failures roll back upload and content replacement completely',t=>{
  const f=fixture(t);f.state.failAudit=true;assert.throws(()=>f.upload(),/Audit unavailable/);assert.equal(f.get('SELECT COUNT(*) n FROM reference_user_documents').n,0);assert.equal(f.get('SELECT COUNT(*) n FROM reference_document_content').n,0);
  f.state.failAudit=false;const row=f.upload(),before=f.get('SELECT * FROM reference_document_content');f.state.failAudit=true;assert.throws(()=>f.request('PATCH',`/users/s1/documents/${row.id}/content`,{revision:0,filename:'new.png',media_type:'image/png',base64:png('DIFFERENT').toString('base64')}),/Audit unavailable/);assert.deepEqual(f.get('SELECT * FROM reference_document_content'),before);assert.equal(f.get('SELECT revision FROM reference_user_documents').revision,0);
});

test('archived content is inaccessible, retained in budgets and retrievable only after explicit restore',t=>{
  const bytes=png(),f=fixture(t,{budget:bytes.length}),row=f.upload(bytes);f.run('UPDATE reference_user_documents SET deleted_at=? WHERE id=?','2026-12-14',row.id);assert.throws(()=>f.download(row.id),{status:404});assert.throws(()=>f.upload(bytes),{status:429});f.run('UPDATE reference_user_documents SET deleted_at=NULL,revision=revision+1 WHERE id=?',row.id);assert.equal(f.download(row.id).revision,1);
});

test('per-user bytes/document counts and global configured budget are bounded and replacements credit prior size',t=>{
  const f=fixture(t),large=png('BIG',1048576);assert.equal(large.length,1048576);for(let i=0;i<8;i++)f.upload(large);assert.throws(()=>f.upload(png()),{status:413});
  const g=fixture(t);for(let i=0;i<32;i++)g.run('INSERT INTO reference_user_documents VALUES(?,?,?,?,0,?,?,NULL)',randomId(),'s1','id_front',JSON.stringify({filename:'metadata.png',media_type:'image/png'}),'2026-01-01','2026-01-01');assert.throws(()=>g.upload(),{status:429});
  const small=png(),h=fixture(t,{budget:small.length}),row=h.upload(small);assert.equal(h.request('PATCH',`/users/s1/documents/${row.id}/content`,{revision:0,filename:'same.png',media_type:'image/png',base64:small.toString('base64')}).data.revision,1);assert.throws(()=>h.upload(small,{},h.admin,'s2'),{status:429});assert.equal(h.api.limits.max_global_bytes,small.length);assert.match(h.request('GET','/users/s1/documents').data.notice,new RegExp(small.length.toLocaleString()));assert.equal(createReferenceDocuments({...h.ctx,documentBudgetBytes:128*1048576}).limits.max_global_bytes,64*1048576);assert.throws(()=>createReferenceDocuments({...h.ctx,documentBudgetBytes:0}),/positive integer/);
});

test('decorated metadata reports actual stored type/digest, metadata-only rows and safe download names',t=>{
  const f=fixture(t),row=f.upload();f.run('UPDATE reference_user_documents SET metadata_json=json_set(metadata_json,\'$.filename\',\'changed.html\',\'$.media_type\',\'text/html\',\'$.size_bytes\',0),revision=revision+1 WHERE id=?',row.id);const list=f.request('GET','/users/s1/documents').data;assert.equal(list.content_storage_supported,true);assert.equal(list.items[0].media_type,'image/png');assert.equal(list.items[0].size_bytes,png().length);assert.match(f.download(row.id).filename,/^document-.*\.png$/);
  assert.equal(f.api.decorateMetadata([{id:'metadata-only',filename:'old.pdf'}])[0].has_content,false);const wrapper=f.api.decorateMetadata({items:[{id:row.id}],content_storage_supported:false});assert.equal(wrapper.content_storage_supported,true);assert.equal(wrapper.items[0].has_content,true);assert.equal(wrapper.limits.max_file_bytes,1048576);assert.equal(JSON.stringify(wrapper).includes('ciphertext'),false);
});

test('corrupted ciphertext/digest/type is never returned and scalar metadata remains strictly typed',t=>{
  for(const patch of ["ciphertext='corrupt'","sha256='"+'0'.repeat(64)+"'","media_type='application/pdf'"]){const f=fixture(t),row=f.upload();f.run('UPDATE reference_document_content SET '+patch+' WHERE document_id=?',row.id);assert.throws(()=>f.download(row.id),{status:503});}
  const f=fixture(t);assert.throws(()=>f.upload(png(),{note:{text:'invalid'}}),{status:400});assert.throws(()=>f.upload(png(),{document_type:'bad\nlabel'}),{status:400});assert.equal(f.upload(png(),{note:'Line one\nLine two'}).note,'Line one\nLine two');
});

test('archived-only list and optimistic restore recover exact encrypted content without changing budgets',t=>{
  const f=fixture(t),row=f.upload();const before=f.get('SELECT * FROM reference_document_content');const legacy=createReferenceSubscribers({...f.ctx,operationKey:'a6'.repeat(32)});assert.equal(legacy.handle({actor:f.owner,method:'DELETE',path:`/users/s1/documents/${row.id}`,body:{revision:0}}).data.archived,true);
  assert.equal(f.request('GET','/users/s1/documents').data.items.length,0);const archived=f.request('GET','/users/s1/documents',{},f.owner,{archived:'true'}).data;assert.equal(archived.archived,true);assert.equal(archived.items.length,1);assert.equal(archived.items[0].has_content,true);assert.throws(()=>f.download(row.id),{status:404});
  for(const query of [{archived:'1'},{archived:['true']},{other:true}])assert.throws(()=>f.request('GET','/users/s1/documents',{},f.admin,query),{status:400});
  const path=`/users/s1/documents/${row.id}/restore`;assert.throws(()=>f.request('POST',path,{}),{status:428});assert.throws(()=>f.request('POST',path,{revision:0}),{status:409});assert.throws(()=>f.request('POST',path,{revision:1},f.other),{status:404});
  const restored=f.request('POST',path,{revision:1},f.owner).data;assert.equal(restored.revision,2);assert.equal(restored.deleted_at,null);assert.equal(f.download(row.id).sha256,row.sha256);assert.deepEqual(f.get('SELECT * FROM reference_document_content'),before);assert.equal(f.request('GET','/users/s1/documents',{},f.admin,{archived:true}).data.items.length,0);assert.throws(()=>f.request('POST',path,{revision:2}),{status:409});
});

test('restore enforces active-count and stale readonly restrictions and audit failure rolls back',t=>{
  const f=fixture(t),row=f.upload();f.run('UPDATE reference_user_documents SET deleted_at=?,revision=1 WHERE id=?','2026-12-14',row.id);const path=`/users/s1/documents/${row.id}/restore`;f.run("INSERT INTO reference_operator_access VALUES('read1')");assert.throws(()=>f.request('POST',path,{revision:1},{...f.reader,read_only:false}),{status:403});
  f.state.failAudit=true;assert.throws(()=>f.request('POST',path,{revision:1}),/Audit unavailable/);assert.equal(f.get('SELECT deleted_at FROM reference_user_documents WHERE id=?',row.id).deleted_at,'2026-12-14');f.state.failAudit=false;
  for(let i=0;i<32;i++)f.run('INSERT INTO reference_user_documents VALUES(?,?,?,?,0,?,?,NULL)',randomId(),'s1','id_front',JSON.stringify({filename:'metadata.png',media_type:'image/png'}),'2026-01-01','2026-01-01');assert.throws(()=>f.request('POST',path,{revision:1}),{status:429});
});
