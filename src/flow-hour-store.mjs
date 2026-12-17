import fs from 'node:fs';
import {basename,dirname,resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {normalizeIp} from './ip.mjs';
import {openPrivate} from './radius-events.mjs';
import {protectConnection} from './sql-policy.mjs';

const HOUR=3600000, PAGE=100, WRITE_LIMIT=2000, PRUNE_LIMIT=15000;
const MAX_BYTES=16*1024**3, MIN_FREE=5*1024**3, WAL_PRESSURE=64*1024**2;
const hourKey=ms=>new Date(ms).toISOString().slice(0,13);
const validHour=value=>typeof value==='string'&&/^\d{4}-\d\d-\d\dT\d\d$/.test(value)&&
  Number.isFinite(Date.parse(value+':00:00Z'))&&hourKey(Date.parse(value+':00:00Z'))===value;
const validId=value=>typeof value==='string'&&/^[a-zA-Z0-9_-]{1,128}$/.test(value);
const counter=value=>Number.isSafeInteger(value)&&value>=0;
const optional=(value,max)=>value===null||counter(value)&&value<=max;

// One clustered key supports expiry by hour and direct range scans by subscriber
// and IP. Reserve -1 for unknown fields so repeated unknowns also conflict.
const schema=`CREATE TABLE flow_hours(
  hour TEXT NOT NULL, subscriber_id TEXT NOT NULL, remote_ip TEXT NOT NULL,
  protocol INTEGER NOT NULL CHECK(protocol BETWEEN -1 AND 255),
  remote_port INTEGER NOT NULL CHECK(remote_port BETWEEN -1 AND 65535),
  download_bytes INTEGER NOT NULL CHECK(download_bytes BETWEEN 0 AND 9007199254740991),
  upload_bytes INTEGER NOT NULL CHECK(upload_bytes BETWEEN 0 AND 9007199254740991),
  flows INTEGER NOT NULL CHECK(flows BETWEEN 1 AND 9007199254740991),
  last_seen INTEGER NOT NULL,
  PRIMARY KEY(hour,subscriber_id,remote_ip,protocol,remote_port)
) WITHOUT ROWID, STRICT`;

function checkSpace(folder){
  const {bsize,bavail}=fs.statfsSync(folder);
  const free=bsize*bavail;
  if(!Number.isSafeInteger(free)||free<MIN_FREE)throw Error('Insufficient space for flow history.');
}

function privateFile(file){
  const info=fs.lstatSync(file,{throwIfNoEntry:false});
  if(info&&(!info.isFile()||info.nlink!==1||process.platform!=='win32'&&
      (info.uid!==process.getuid()||(info.mode&0o777)!==0o600)))throw Error('Unsafe flow history file.');
  return info;
}

export function createHourStore({dbPath,now=Date.now}){
  if(typeof dbPath!=='string'||!dbPath||/^flow-hours\.sqlite(?:-wal|-shm|-journal)?$/i.test(basename(resolve(dbPath))))
    throw Error('Invalid primary database path.');
  const file=dbPath===':memory:'?null:resolve(dirname(dbPath),'flow-hours.sqlite');
  if(file){
    checkSpace(dirname(file));
    privateFile(file+'-journal');
    if(privateFile(file)?.size>MAX_BYTES)throw Error('Flow history exceeds its size limit.');
  }
  const db=file?openPrivate(file):new DatabaseSync(':memory:');
  try{
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=10');
    const version=db.prepare('PRAGMA user_version').get().user_version;
    const objects=db.prepare("SELECT sql FROM sqlite_master WHERE name NOT GLOB 'sqlite_*' LIMIT 2").all();
    if(!(version===0&&!objects.length||version===1&&objects.length===1&&objects[0].sql===schema))
      throw Error('Unexpected flow history schema.');
    if(db.prepare('PRAGMA page_size').get().page_size!==4096||db.prepare('PRAGMA page_count').get().page_count>MAX_BYTES/4096)
      throw Error('Unexpected flow history size or page format.');
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA secure_delete=ON;
      PRAGMA wal_autocheckpoint=1024; PRAGMA journal_size_limit=8388608; PRAGMA max_page_count=${MAX_BYTES/4096};`);
    if(version===0)db.exec(`BEGIN IMMEDIATE; ${schema}; PRAGMA user_version=1; COMMIT;`);
    protectConnection(db,{events:true});
    const opened=file&&privateFile(file);
    const checkpoint=db.prepare('PRAGMA wal_checkpoint(TRUNCATE)');
    function beforeWrite(){
      if(!file)return;
      checkSpace(dirname(file));
      const current=privateFile(file);
      if(!current||current.dev!==opened.dev||current.ino!==opened.ino||current.size>MAX_BYTES)
        throw Error('Flow history file changed or exceeded its limit.');
      privateFile(file+'-shm');
      // A pinned reader can prevent autocheckpoint from recycling the journal.
      // Stop before the next bounded transaction until truncation succeeds.
      if(privateFile(file+'-wal')?.size>WAL_PRESSURE&&checkpoint.get().busy)
        throw Error('Flow history checkpoint is busy.');
    }

    const insert=db.prepare(`INSERT INTO flow_hours VALUES(?,?,?,?,?,?,?,?,?)
      ON CONFLICT(hour,subscriber_id,remote_ip,protocol,remote_port) DO UPDATE SET
        download_bytes=download_bytes+excluded.download_bytes,
        upload_bytes=upload_bytes+excluded.upload_bytes,
        flows=flows+excluded.flows, last_seen=MAX(last_seen,excluded.last_seen)`);
    const expire=db.prepare(`DELETE FROM flow_hours WHERE (hour,subscriber_id,remote_ip,protocol,remote_port) IN (
      SELECT hour,subscriber_id,remote_ip,protocol,remote_port FROM flow_hours WHERE hour<? ORDER BY hour LIMIT ?)`);
    function statements(filter){
      const where=' FROM flow_hours WHERE hour=? AND subscriber_id=?'+filter;
      return {
        count:db.prepare('SELECT COUNT(*) AS total'+where),
        list:db.prepare(`SELECT remote_ip,NULLIF(protocol,-1) AS protocol,NULLIF(remote_port,-1) AS remote_port,
          download_bytes,upload_bytes,flows,last_seen${where}
          ORDER BY download_bytes+upload_bytes DESC,remote_ip,protocol,remote_port LIMIT ? OFFSET ?`)
      };
    }
    const all=statements(''), prefix=statements(' AND remote_ip>=? AND remote_ip<?');
    const numeric=statements(' AND ((remote_ip>=? AND remote_ip<?) OR remote_port=?)');

    function write(rows){
      if(!Array.isArray(rows)||rows.length>WRITE_LIMIT)throw RangeError('Invalid flow history batch.');
      if(!rows.length)return 0;
      const at=now(), oldest=hourKey(at-23*HOUR), newest=hourKey(at);
      beforeWrite();
      db.exec('BEGIN IMMEDIATE');
      let written=0;
      try{
        for(const row of rows){
          const {hour,subscriber_id,remote_ip,protocol,remote_port,download_bytes,upload_bytes,flows,last_seen}=row;
          if(!validHour(hour))throw TypeError('Invalid flow hour.');
          if(hour<oldest||hour>newest)continue;
          if(!validId(subscriber_id)||!optional(protocol,255)||!optional(remote_port,65535)||
             !counter(download_bytes)||!counter(upload_bytes)||!counter(flows)||!flows||
             typeof last_seen!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(last_seen)||
             !Number.isFinite(Date.parse(last_seen))||hourKey(Date.parse(last_seen))!==hour)
            throw TypeError('Invalid flow history row.');
          insert.run(hour,subscriber_id,normalizeIp(remote_ip),protocol??-1,remote_port??-1,
            download_bytes,upload_bytes,flows,Date.parse(last_seen));
          written++;
        }
        db.exec('COMMIT');
        return written;
      }catch(error){
        if(db.isTransaction)db.exec('ROLLBACK');
        throw error;
      }
    }
    function query({subscriber_id,hour,search='',page=1}){
      if(!validId(subscriber_id)||!validHour(hour)||typeof search!=='string'||
         !Number.isSafeInteger(page)||page<1||!Number.isSafeInteger((page-1)*PAGE))throw TypeError('Invalid flow history query.');
      const at=now(), value=search.trim().toLowerCase();
      if(hour<hourKey(at-23*HOUR)||hour>hourKey(at)||!/^[a-f0-9.:]{0,45}$/.test(value))return {items:[],total:0};
      let plan=all;
      const args=[hour,subscriber_id];
      if(value){
        // All canonical IP characters sort below DEL in SQLite's binary collation.
        plan=prefix;
        args.push(value,value+'\x7f');
        if(/^\d{1,5}$/.test(value)&&Number(value)<=65535){
          plan=numeric;
          args.push(Number(value));
        }
      }
      const {total}=plan.count.get(...args), offset=(page-1)*PAGE;
      const items=offset>=total?[]:plan.list.all(...args,PAGE,offset)
        .map(row=>({...row,last_seen:new Date(row.last_seen).toISOString()}));
      return {items,total};
    }
    function prune(){
      beforeWrite();
      return expire.run(hourKey(now()-23*HOUR),PRUNE_LIMIT).changes;
    }
    return {write,query,prune,close(){if(db.isOpen)db.close();}};
  }catch(error){
    db.close();
    throw error;
  }
}
