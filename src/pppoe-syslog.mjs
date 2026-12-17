import {createSocket} from 'node:dgram';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {dirname,resolve} from 'node:path';
import {transaction} from './db.mjs';
import {protectConnection} from './sql-policy.mjs';
import {openPrivate} from './radius-events.mjs';
import {parsePppoeSyslog} from './pppoe-syslog-parser.mjs';

const DAY=86400000, DAYS=7, ROWS=40000, PAGE=50, SECTION='incoming-pppoe-syslog';
const kinds=['connect','disconnect','auth_success','auth_failure','address','accounting','policy','warning','other'];
const fail=(status,message)=>{throw Object.assign(new Error(message),{status});};
const filters=new Set(['username','nas_id','kind','day','page']);
function parseQuery(params,maxRows) {
  const seen=new Set();
  for(const [key] of params){
    if(!filters.has(key)||seen.has(key))fail(400,'Unsupported or repeated log filter.');
    seen.add(key);
  }
  const {username=null,nas_id=null,kind=null,day=null,page='1'}=Object.fromEntries(params);
  if(username!==null&&(!username.length||username.length>96||/[\p{Cc}]/u.test(username))||
    nas_id!==null&&!/^[a-zA-Z0-9_-]{1,128}$/.test(nas_id)||
    kind!==null&&!kinds.includes(kind)||!/^[1-9]\d{0,7}$/.test(page)||Number(page)>maxRows/PAGE)
    fail(400,'Invalid PPPoE syslog filter.');
  if(day!==null&&(!/^\d{4}-\d\d-\d\d$/.test(day)||!Number.isFinite(Date.parse(day))||new Date(day).toISOString().slice(0,10)!==day))
    fail(400,'Select a valid UTC date.');
  return {username,nas_id,kind,day,page:Number(page)};
}

// Diagnostics stay out of the billing database and its backups. A storage
// problem must never take down RADIUS or delay a policy decision.
function openStore(dbPath,volume){
  const file=resolve(volume?.path??dirname(dbPath),'pppoe-syslog.sqlite');
  const pages=volume?33554432:12288;
  if(file===resolve(dbPath))throw Error('Diagnostic store path collision.');
  const store=dbPath===':memory:'?new DatabaseSync(':memory:'):openPrivate(file);
  try{
    if(store.prepare('PRAGMA page_size').get().page_size!==4096||
       store.prepare('PRAGMA page_count').get().page_count>pages)throw Error('Unexpected store size.');
    store.exec(`PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=5; PRAGMA journal_mode=WAL;
      PRAGMA synchronous=NORMAL; PRAGMA wal_autocheckpoint=128;
      PRAGMA journal_size_limit=1048576; PRAGMA max_page_count=${pages};`);
    const objects=store.prepare("SELECT name,type FROM sqlite_master WHERE type IN ('table','trigger','view') AND name NOT LIKE 'sqlite_%'").all();
    if(!objects.length)store.exec(`BEGIN;
      CREATE TABLE events(id INTEGER PRIMARY KEY AUTOINCREMENT, received_at TEXT NOT NULL,
        nas_id TEXT NOT NULL, nas_name TEXT NOT NULL, source_ip TEXT NOT NULL,
        username TEXT, kind TEXT NOT NULL, fields TEXT NOT NULL CHECK(json_valid(fields)));
      CREATE INDEX events_received ON events(received_at);
      CREATE INDEX events_user ON events(username,id);
      CREATE INDEX events_source ON events(nas_id,id);
      CREATE INDEX events_kind ON events(kind,id);
      PRAGMA user_version=1; COMMIT;`);
    else if(objects.length!==1||objects[0].type!=='table'||objects[0].name!=='events'||store.prepare('PRAGMA user_version').get().user_version!==1)throw Error('Invalid syslog store.');
    protectConnection(store,{events:true});
    return store;
  }catch(error){store.close();throw error;}
}

export function createPppoeSyslog({db,dbPath,address='0.0.0.0',flowPort=2055,demo=false,now=Date.now,inspectVolume=null,retentionDays=DAYS}){
  const maxRows=inspectVolume?100000000:ROWS;
  let volume=null,monitor=null;
  const reserved=new Set([1645,1646,1812,1813,3799,flowPort]);
  const portOk=p=>Number.isInteger(p)&&(p===514||p>=1024&&p<=65535)&&!reserved.has(p);
  const daysOk=n=>Number.isInteger(n)&&n>=1&&n<=365;
  const hoursOk=n=>Number.isInteger(n)&&n>=1&&n<=168;
  const readConfig=()=>{
    const row=db.prepare('SELECT payload_json,revision FROM reference_settings WHERE section=?').get(SECTION);
    const saved=row?JSON.parse(row.payload_json):{enabled:!demo,port:5514};
    return {enabled:saved.enabled===true,port:saved.port,revision:row?.revision??0,
      retention_days:daysOk(saved.retention_days)?saved.retention_days:retentionDays,
      prune_before:Number.isSafeInteger(saved.prune_before)&&saved.prune_before>0&&saved.prune_before<=8640000000000000?saved.prune_before:0,
      destinations_enabled:saved.destinations_enabled!==false,
      destinations_hours:hoursOk(saved.destinations_hours)?saved.destinations_hours:24};
  };
  let config=readConfig(),state=demo?'demo':'disabled',error_code=null,store,listener,timer,closed=false;
  const queue=[],counts={received:0,accepted:0,rejected:0,dropped:0,last_received_at:null};
  const byIp=db.prepare('SELECT id,name FROM nas WHERE ip=? AND deleted_at IS NULL');
  let limitUntil=0,budget=0,nextPrune=0;
  const cutoff=()=>new Date(Math.max(config.prune_before,now()-config.retention_days*DAY)).toISOString();
  const destinationSettings=()=>({enabled:config.destinations_enabled,retention_hours:config.destinations_hours});
  const status=()=>({enabled:config.enabled,port:config.port,revision:config.revision,state,error_code,...counts,retention_days:config.retention_days,max_rows:maxRows,volume,
    nases:db.prepare('SELECT id,name,ip FROM nas WHERE deleted_at IS NULL ORDER BY name,id').all()});
  function stop(){
    const socket=listener;listener=null;
    if(socket)try{socket.close();}catch{}
  }
  function storageError(){
    stop();state='error';error_code='storage_unavailable';
    counts.dropped+=queue.length;queue.length=0;
    try{store?.close();}catch{}
    store=null;
  }
  function flush(){
    if(!store||(!queue.length&&now()<nextPrune))return;
    const batch=queue.splice(0,100);
    try{
      transaction(store,()=>{
        if(now()>=nextPrune){
          const pruned=store.prepare('DELETE FROM events WHERE id IN (SELECT id FROM events WHERE received_at < ? LIMIT 1000)').run(cutoff());
          nextPrune=now()+(pruned.changes===1000?0:60000);
        }
        if(!batch.length)return;
        const insert=store.prepare('INSERT INTO events(received_at,nas_id,nas_name,source_ip,username,kind,fields) VALUES(?,?,?,?,?,?,?)');
        for(const record of batch)insert.run(...record);
        store.prepare('DELETE FROM events WHERE id <= (SELECT MAX(id) FROM events)-?').run(maxRows);
      });
      counts.accepted+=batch.length;
    }catch{counts.dropped+=batch.length;storageError();}
  }
  function receive(packet,peer){
    counts.received++;
    const at=now();
    if(at>=limitUntil){limitUntil=at+1000;budget=250;}
    if(budget<=0||queue.length>=500){counts.dropped++;return;}
    budget--;
    try{
      // Never trust a reported syslog hostname, claimed IP or NetFlow exporter.
      const nas=byIp.get(peer.address);
      if(!nas){counts.rejected++;return;}
      const event=parsePppoeSyslog(packet);
      if(!event){counts.rejected++;return;}
      const {username,kind,...fields}=event;
      const stamp=new Date(at).toISOString();
      queue.push([stamp,nas.id,nas.name,peer.address,username,kind,JSON.stringify(fields)]);
      counts.last_received_at=stamp;
    }catch{counts.dropped++;}
  }
  function start(){
    if(demo||closed)return;
    stop();error_code=null;state='disabled';
    try{
      if(inspectVolume){
        if(!monitor){
          monitor=setInterval(checkVolume,15000);
          monitor.unref();
        }
        const next=inspectVolume(dbPath);
        if(store&&(!next.ready||next.device!==volume.device))storageError();
        volume=next;
        if(!volume.ready){
          if(config.enabled)storageError();
          else {state='disabled';error_code=null;}
          return;
        }
      }
      if(!store)store=openStore(dbPath,volume);
      if(!timer){timer=setInterval(flush,250);timer.unref();}
      flush();
      if(!config.enabled||!store)return;
    }catch{storageError();return;}
    state='starting';
    function failed(error){
      stop();state='error';error_code=error?.code==='EADDRINUSE'?'port_in_use':'bind_failed';
    }
    if(!portOk(config.port))return failed();
    try{
      const socket=listener=createSocket('udp4');
      socket.on('error',e=>{if(socket===listener)failed(e);});
      socket.on('message',(data,peer)=>{if(socket===listener)receive(data,peer);});
      socket.once('listening',()=>{if(socket===listener)state='listening';});
      socket.bind({address,port:config.port,exclusive:true});
      socket.unref();
    }catch(error){failed(error);}
  }
  function checkVolume(){
    if(!inspectVolume||closed||demo)return;
    try{
      const next=inspectVolume(dbPath);
      if(next.ready!==volume?.ready||next.device!==volume?.device||(!store&&next.ready))start();
      else volume=next;
    }catch{storageError();}
  }
  function configure(actor,input,allSettings=false){
    if(actor?.role!=='admin'||actor.read_only)fail(403,'Administrator access is required.');
    if(closed||demo)fail(409,'Receiver settings require a running installation.');
    const allowed=['enabled','port','revision'];
    if(allSettings)allowed.push('retention_days','destinations_enabled','destinations_hours','confirm_retention_reduction');
    if(!input||typeof input.enabled!=='boolean'||!portOk(input.port)||
       !Number.isSafeInteger(input.revision)||Object.keys(input).some(k=>!allowed.includes(k)))
      fail(400,'Use UDP 514 or an available port from 1024 to 65535 outside RADIUS and NetFlow.');
    if(allSettings&&(!daysOk(input.retention_days)||typeof input.destinations_enabled!=='boolean'||
       !hoursOk(input.destinations_hours)||('confirm_retention_reduction' in input&&typeof input.confirm_retention_reduction!=='boolean')))
      fail(400,'Choose 1–365 days of PPPoE syslog and 1–168 hours of destination history.');
    const {enabled,port,revision}=input;
    const next={enabled,port,retention_days:config.retention_days,destinations_enabled:config.destinations_enabled,destinations_hours:config.destinations_hours};
    if(allSettings){
      next.retention_days=input.retention_days;
      next.destinations_enabled=input.destinations_enabled;
      next.destinations_hours=input.destinations_hours;
    }
    // Older rows must stay hidden even when the drive is temporarily absent
    // or a second edit extends retention before background pruning completes.
    const updated=new Date(now()).toISOString();
    next.prune_before=Math.max(config.prune_before,Date.parse(updated)-Math.min(next.retention_days,config.retention_days)*DAY);
    transaction(db,()=>{
      if(config.revision!==revision||readConfig().revision!==revision)fail(409,'Settings changed. Refresh before saving.');
      if((next.retention_days<config.retention_days||next.destinations_hours<config.destinations_hours)&&input.confirm_retention_reduction!==true)
        fail(409,'Confirm the shorter retention period before removing older records.');
      db.prepare(`INSERT INTO reference_settings(section,payload_json,secrets_json,revision,updated_at) VALUES(?,?,'{}',?,?)
        ON CONFLICT(section) DO UPDATE SET payload_json=excluded.payload_json,revision=excluded.revision,updated_at=excluded.updated_at`)
        .run(SECTION,JSON.stringify(next),revision+1,updated);
      const detail='PPPoE syslog '+(enabled?'on':'off')+' UDP '+port+', '+next.retention_days+' days. Destination history '+
        (next.destinations_enabled?'on':'off')+', '+next.destinations_hours+' hours.';
      db.prepare('INSERT INTO audit VALUES(?,?,?,?,?,?)').run(randomUUID(),actor.id,null,allSettings?'Log settings':'PPPoE syslog settings',detail,updated);
    });
    const rebind=enabled!==config.enabled||port!==config.port||state==='error'||!timer;
    if(next.retention_days!==config.retention_days)nextPrune=0;
    config={...next,revision:revision+1};
    if(rebind)start();
    return {status:status()};
  }
  function list(params=new URLSearchParams()){
    checkVolume();
    const {username,nas_id,kind,day,page}=parseQuery(params,maxRows);
    const from=day?new Date(day).toISOString():null;
    const to=day?new Date(Date.parse(day)+DAY).toISOString():null;
    const earliest=cutoff(),args=[from&&from>earliest?from:earliest];
    // Keep predicates indexable even on a year of messages. Only these
    // fixed fragments are SQL. All search values use statement bindings.
    let where=' WHERE received_at>=?';
    if(to){where+=' AND received_at<?';args.push(to);}
    if(username!==null){where+=' AND username=?';args.push(username);}
    if(nas_id!==null){where+=' AND nas_id=?';args.push(nas_id);}
    if(kind!==null){where+=' AND kind=?';args.push(kind);}
    try{
      if(store){
        const {total}=store.prepare('SELECT count(*) AS total FROM events'+where).get(...args);
        const rows=store.prepare('SELECT * FROM events'+where+' ORDER BY id DESC LIMIT ? OFFSET ?').all(...args,PAGE,(page-1)*PAGE);
        return {items:rows.map(({fields,...entry})=>({...JSON.parse(fields),...entry})),page,page_size:PAGE,total,status:status()};
      }
    }catch{storageError();}
    return {items:[],page,page_size:PAGE,total:0,status:status()};
  }
  function close(){
    if(closed)return;
    closed=true;stop();clearInterval(timer);clearInterval(monitor);
    while(store&&queue.length)flush();
    store?.close();store=null;
  }
  return {start,close,list,configure,destinationSettings,settings(){checkVolume();return status();}};
}
