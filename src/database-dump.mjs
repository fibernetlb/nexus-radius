import {isUtf8} from 'node:buffer';
import {createGzip} from 'node:zlib';
import {pipeline} from 'node:stream/promises';

const BLOCK=64*1024, LIMIT=1024*1024*1024;
const check=(ok)=>{if(!ok)throw new Error('Unable to represent this database as a bounded SQLite dump.');};

// Only names discovered in this detached database's main schema may be
// identifiers. All other selectors are fixed or supplied as bound values.
function identifier(name){
  check(typeof name==='string'&&name.length>0&&!name.includes('\0'));
  return '"'+name.replaceAll('"','""')+'"';
}

function* literal(value,text){
  if(value===null){yield 'NULL';return;}
  if(typeof value==='bigint'){yield value.toString();return;}
  if(typeof value==='number'){
    check(!Number.isNaN(value));
    if(!Number.isFinite(value)){yield value<0?'-1e999':'1e999';return;}
    const decimal=Object.is(value,-0)?'-0':String(value);
    // Force a REAL literal even for integral doubles in untyped columns.
    yield /[.eE]/.test(decimal)?decimal:decimal+'.0';
    return;
  }
  check(value instanceof Uint8Array);
  const bytes=Buffer.from(value.buffer,value.byteOffset,value.byteLength);
  if(text&&bytes.length<=BLOCK&&isUtf8(bytes)){
    const data=bytes.toString('utf8');
    if(!/[\x00-\x1f\x7f]/.test(data)){
      yield "'"+data.replaceAll("'","''")+"'";
      return;
    }
  }
  // Keep SQLite storage classes and every byte, including embedded NUL,
  // CR/LF, non-UTF8 text, and strings resembling sqlite3 dot commands.
  yield text?"CAST(X'":"X'";
  for(let i=0;i<bytes.length;i+=BLOCK/2)yield bytes.toString('hex',i,i+BLOCK/2);
  yield text?"' AS TEXT)":"'";
}

function* rows(db,table,metadata){
  check(metadata?.type==='table');
  const columns=db.prepare('SELECT name,hidden FROM pragma_table_xinfo(?,?) ORDER BY cid').all(table,'main');
  const names=columns.filter(c=>c.hidden===0).map(c=>c.name);
  check(names.length>0);
  if(!metadata.wr){
    const used=new Set(columns.map(c=>c.name.toLowerCase()));
    const rowid=['rowid','_rowid_','oid'].find(n=>!used.has(n));
    if(rowid)names.unshift(rowid);
  }
  const quoted=names.map(identifier);
  // Reading TEXT as bytes prevents truncation by a C string API. Preserve
  // the type separately so that a BLOB which happens to be UTF-8 stays a BLOB.
  const expressions=quoted.map((q,i)=>
    "CASE WHEN typeof("+q+")='text' THEN CAST("+q+" AS BLOB) ELSE "+q+" END AS v"+i+
    ",typeof("+q+")='text' AS t"+i);
  const target=identifier(table);
  const select=db.prepare('SELECT '+expressions.join(',')+' FROM main.'+target);
  select.setReadBigInts(true);
  const start='INSERT INTO '+target+'('+quoted.join(',')+') VALUES\n';
  let count=0,size=0;
  for(const row of select.iterate()){
    yield count?',\n(':start+'(';
    for(let i=0;i<names.length;i++){
      if(i)yield ',';
      for(const item of literal(row['v'+i],row['t'+i])){
        size+=Buffer.byteLength(item);
        check(size<900*1024*1024);
        yield item;
      }
    }
    yield ')';
    if(++count===256||size>=BLOCK){yield ';\n';count=0;size=0;}
  }
  if(count)yield ';\n';
}

function* statements(db){
  const version=db.prepare('PRAGMA main.user_version').get().user_version;
  const application=db.prepare('PRAGMA main.application_id').get().application_id;
  check(Number.isSafeInteger(version)&&Number.isSafeInteger(application));
  check(db.prepare('PRAGMA main.encoding').get().encoding==='UTF-8');
  const tables=new Map(db.prepare('SELECT name,type,wr FROM pragma_table_list WHERE schema=?').all('main').map(t=>[t.name,t]));
  const schema=db.prepare("SELECT type,name,sql FROM main.sqlite_schema WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*' ORDER BY rowid").all();
  for(const item of schema){
    check(['table','index','view','trigger'].includes(item.type)&&typeof item.sql==='string'&&item.sql.length>0);
    if(item.type==='table')check(tables.get(item.name)?.type==='table');
  }
  yield '-- Nexus RADIUS SQLite backup. Restore offline into a new, empty database.\n';
  yield 'PRAGMA foreign_keys=OFF;\nBEGIN IMMEDIATE;\n';
  for(const item of schema)if(item.type==='table')yield item.sql+'\n;\n';
  for(const item of schema)if(item.type==='table')yield* rows(db,item.name,tables.get(item.name));
  if(tables.has('sqlite_sequence')){
    // An empty table may retain a sequence much higher than its current rows.
    yield 'DELETE FROM sqlite_sequence;\n';
    yield* rows(db,'sqlite_sequence',tables.get('sqlite_sequence'));
  }
  // Autoindexes are implicit in CREATE TABLE. User triggers must never run
  // during data loading, including when the source has accounting triggers.
  for(const type of ['index','view','trigger']){
    for(const item of schema)if(item.type===type)yield item.sql+'\n;\n';
  }
  yield 'PRAGMA application_id='+application+';\nPRAGMA user_version='+version+';\nCOMMIT;\nPRAGMA foreign_keys=ON;\n';
}

function* blocks(db){
  let parts=[],size=0;
  for(const part of statements(db)){
    parts.push(part);
    size+=Buffer.byteLength(part);
    if(size>=BLOCK){yield Buffer.from(parts.join(''));parts=[];size=0;}
  }
  if(parts.length)yield Buffer.from(parts.join(''));
}

// Input is the worker's own checked, compacted SQLite snapshot, never a file
// supplied by a browser. No SQL is executed from an archive or written to disk.
export async function databaseDump(db){
  const output=new ArrayBuffer(0,{maxByteLength:LIMIT});
  let written=0;
  await pipeline(blocks(db),createGzip({level:6,chunkSize:BLOCK}),async stream=>{
    for await(const chunk of stream){
      const next=written+chunk.length;
      check(next<=LIMIT);
      if(next>output.byteLength)output.resize(Math.min(LIMIT,Math.ceil(next/(16*BLOCK))*16*BLOCK));
      new Uint8Array(output,written,chunk.length).set(chunk);
      written=next;
    }
  });
  output.resize(written);
  return Buffer.from(output);
}
