import {isIP} from 'node:net';

const WINDOW=15*60*1000;
const CAPACITY=5000;
const unavailable=()=>Object.assign(new Error('Too many login attempts. Try again in 15 minutes.'),{status:429});
export function createSecurityAlerts(db,{clock=Date.now}={}){
  // Login attempts are limited before password verification. Do not store login
  // form contents, user identifiers, cookies or authentication factors here.
  db.exec(`CREATE TABLE IF NOT EXISTS security_alerts(
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    event TEXT NOT NULL CHECK(event IN ('repeated','blocked','recovery','after_failures','many_failures')),
    peer TEXT NOT NULL, occurred_at TEXT NOT NULL, attempts INTEGER NOT NULL,
    seen_at TEXT)`);
  const peers=new Map();
  let total=0,reset=0,loggingError=false;
  const emit=(event,peer,attempts,now)=>{
    try{
      db.prepare('INSERT INTO security_alerts(event,peer,occurred_at,attempts) VALUES(?,?,?,?)')
        .run(event,peer,new Date(now).toISOString(),attempts);
      db.prepare('DELETE FROM security_alerts WHERE seq<=(SELECT MAX(seq)-500 FROM security_alerts) OR occurred_at<?')
        .run(new Date(now-30*86400000).toISOString());
      loggingError=false;
    }catch{
      if(!loggingError)console.error('Dashboard sign-in alert storage unavailable');
      loggingError=true;
    }
  };
  function signIn(peer,authenticate,recovery=false){
    if(!isIP(peer))peer='unknown';
    const now=clock();
    if(now>=reset){total=0;reset=now+WINDOW;}
    let item=peers.get(peer);
    if(!item||item.until<=now){
      if(peers.size>=CAPACITY){
        for(const [ip,row] of peers)if(row.until<=now)peers.delete(ip);
        if(peers.size>=CAPACITY&&!peers.has(peer))throw unavailable();
      }
      item={until:now+WINDOW,count:0,requests:0,blocked:false};
      peers.set(peer,item);
    }
    if(item.requests>=12){
      if(!item.blocked){emit('blocked',peer,item.requests,now);item.blocked=true;}
      throw unavailable();
    }
    item.requests++;
    let result;
    try{result=authenticate();}
    catch(error){
      // The prompt for a second factor is a normal sign-in step.
      if(error.code!=='TOTP_REQUIRED'&&[400,401,403,429].includes(error.status)){
        item.count++;
        if(item.count===5)emit('repeated',peer,5,now);
        if(error.status===429&&!item.blocked){emit('blocked',peer,item.count,now);item.blocked=true;}
        if(++total===30)emit('many_failures','',total,now);
      }
      throw error;
    }
    if(item.count>=5)emit('after_failures',peer,item.count,now);
    if(recovery)emit('recovery',peer,0,now);
    peers.delete(peer);
    return result;
  }
  function list(){
    const cutoff=new Date(clock()-30*86400000).toISOString();
    const items=db.prepare('SELECT seq,event,peer,occurred_at,attempts,seen_at FROM security_alerts WHERE occurred_at>=? ORDER BY seq DESC LIMIT 500').all(cutoff);
    return {items,unread_count:items.filter(a=>!a.seen_at).length,storage_error:loggingError};
  }
  function acknowledge(input){
    if(!input||Object.keys(input).join()!=='through'||!Number.isSafeInteger(input.through)||input.through<1||
      !db.prepare('SELECT 1 FROM security_alerts WHERE seq=?').get(input.through))
      throw Object.assign(new Error('Refresh the sign-in alerts and try again.'),{status:400});
    db.prepare('UPDATE security_alerts SET seen_at=? WHERE seq<=? AND seen_at IS NULL').run(new Date(clock()).toISOString(),input.through);
    return list();
  }
  return {signIn,list,acknowledge};
}
