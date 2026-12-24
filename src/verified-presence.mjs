import {localAddresses} from './pppoe-directory.mjs';

const fresh=(stamp,now)=>now>=Date.parse(stamp)&&now-Date.parse(stamp)<4000;
const ready=(s,now)=>s?.configured&&s.radius_enabled&&s.nas_enabled===true&&s.nas_reachable&&
  s.status==='live'&&fresh(s.observed_at,now);

// This cache is only for dashboard reads. No accounting admission or policy state is written.
export function createPresenceReader(client,{clock=Date.now,addresses=localAddresses}={}){
 let cached,pending;
 async function prepare(){
  if(!client?.sources||!client.currentSnapshot)return;
  const current=client.snapshot(),now=clock();
  // Refresh in the background only while both ownership and counters are fresh.
  const warm=cached&&ready(current,now)&&current.host===cached.host&&now>=cached.at&&now-cached.at<4000;
  if(pending)return warm?undefined:pending;
  pending=(async()=>{
   client.demand();
   const snap=await client.currentSnapshot(),at=clock();
   if(!ready(snap,at)){cached=null;return;}
   if(cached?.host===snap.host&&at>=cached.at&&at-cached.at<2000)return;
   const [owners,local]=await Promise.all([client.sources(),addresses(snap.host)]);
   if(clock()-at<4000&&client.snapshot().host===snap.host)cached={host:snap.host,at,owners,local};
  })().catch(()=>{
   // A busy source cannot extend the original evidence lifetime.
   if(!warm)cached=null;
  }).finally(()=>{pending=null;});
  if(!warm)return pending;
 }
 function read(snapshot,at){
  return readPresence(cached,snapshot,at);
 }
 return {prepare,read};
}
export function readPresence(cached,snapshot,at){
  if(!cached||!ready(snapshot,at)||snapshot.host!==cached.host||at<cached.at||at-cached.at>=4000)return null;
  const slots=new Set(),duplicates=new Set(),positive=[],excluded=new Set();
  for(const row of snapshot.items){
   const key=JSON.stringify([row.instance,row.sid]);
   if(slots.has(key))duplicates.add(key);
   slots.add(key);
  }
  for(const row of snapshot.items){
   if(!row.sid||!row.username||!row.ip||!fresh(row.observed_at,at)||duplicates.has(JSON.stringify([row.instance,row.sid])))continue;
   const info=cached.owners[row.instance-1],route=info?.radius?.get(row.sid);
   const local=info?.local?.get(row.sid);
   if(local||!route||route.username!==row.username||route.ip!==row.ip)continue;
   if(cached.local.has(route.owner))positive.push(row);
   else if(cached.local.size)excluded.add(JSON.stringify([row.username.toLowerCase(),row.sid,row.ip]));
  }
  return {positive,excluded};
}
