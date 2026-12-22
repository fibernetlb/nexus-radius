import http from 'node:http';
import {isIP} from 'node:net';
import {SYSTEM_CONTROL_SOCKET} from './system-client.mjs';

const actions={stage:'action,confirm,management',confirm:'action,confirm,id',cancel:'action,confirm,id',disable:'action,confirm',updates:'action,confirm'};
const messages={
  unsupported:'Host protections require the installed RADIUS host control service.',
  invalid:'Enter valid management networks or addresses. Include your current IP address.',
  peer:'The management networks must include the direct HTTPS client address. Do not use a reverse proxy.',
  stale:'The preview expired or the NAS list changed. Refresh and start a new preview.',
  busy:'A maintenance operation or preview is active. Refresh the status and retry.',
  nft:'The RADIUS host needs nftables and an available Nexus firewall table. No other firewall is replaced.',
  apt:'Ubuntu with unattended-upgrades and the APT daily timers is required. Check the local APT configuration.',
  failed:'Could not verify this host security change. Refresh its status before trying again.'
};
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const validIP=x=>typeof x==='string'&&isIP(x)&&!x.includes('%');
function validNetwork(x){
  if(typeof x!=='string'||x.length>60)return false;
  const [address,mask,...rest]=x.split('/');
  return validIP(address)&&!rest.length&&(mask===undefined||/^[1-9]\d{0,2}$/.test(mask)&&Number(mask)<= (isIP(address)===4?32:128));
}
const networks=list=>Array.isArray(list)&&list.length<=32&&list.every(validNetwork);
const failure=code=>Object.assign(new Error(messages[code]||messages.failed),{status:409});
const peerAddress=socket=>{
  const raw=socket.remoteAddress;
  if(typeof raw==='string'&&raw.startsWith('::ffff:')&&isIP(raw.slice(7))===4)return raw.slice(7);
  return validIP(raw)?raw:'';
};

export function hostRequest(payload,socketPath){
  const data=Buffer.from(JSON.stringify(payload));
  return new Promise((resolve,reject)=>{
    if(data.length>32768)return reject(failure('invalid'));
    let settled=false;
    const end=(err,result)=>{if(!settled){settled=true;clearTimeout(timer);if(err)reject(err);else resolve(result);}};
    const req=http.request({socketPath,agent:false,path:'/security/host',method:'POST',headers:{'Content-Type':'application/json','Content-Length':data.length}},res=>{
      let bytes=0;const chunks=[];
      res.on('data',chunk=>{bytes+=chunk.length;if(bytes>16384){end(failure('failed'));res.destroy();}else chunks.push(chunk);});
      res.on('error',()=>end(failure('failed')));res.on('aborted',()=>end(failure('failed')));
      res.on('end',()=>{
        try{
          const reply=JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if(res.statusCode!==200||!reply?.data)return end(failure(reply?.code==='busy'?'busy':'unsupported'));
          end(null,reply.data);
        }catch{end(failure('failed'));}
      });
    });
    const timer=setTimeout(()=>{end(failure('failed'));req.destroy();},25000);
    req.on('error',()=>end(failure('unsupported')));req.end(data);
  });
}

export async function hostSecurity({service,actor,req,demo,tls,port,flowPort,env,fail,input},exchange=hostRequest){
  if((actor?.role!=='admin'&&!actor?.navigation_permissions?.includes('manage_host_security'))||actor?.read_only)throw fail(403,'Administrator access is required.');
  if(!['GET','POST'].includes(req.method))throw fail(405,'Use GET or POST.');
  const write=req.method==='POST';
  const action=write?input?.action:'status';
  if(write&&(!input||typeof action!=='string'||!Object.hasOwn(actions,action)||input.confirm!==true||Object.keys(input).sort().join(',')!==actions[action]||
     (action==='stage'&&(!networks(input.management)||!input.management.length))||
     (['confirm','cancel'].includes(action)&&(typeof input.id!=='string'||!uuid.test(input.id)))))throw fail(400,'Review and confirm the requested host security action.');
  const peer=peerAddress(req.socket),rows=service.listNas(actor),nas=rows.map(row=>row.ip).sort(),exporters=rows.map(row=>row.exporter_ip).sort();
  if(demo){
    if(write)throw fail(409,messages.unsupported);
    return {supported:false,peer,nas,exporters,firewall:false,management:[],pending:null,updates:false,stale:false};
  }
  if(write&&!tls)throw fail(409,'Use HTTPS for host security changes.');
  if(['stage','confirm'].includes(action)){
    if(port!==443||flowPort!==2055)throw fail(409,'Firewall controls require HTTPS 443 and NetFlow UDP 2055.');
    if(!peer)throw fail(409,messages.peer);
    if(!nas.length||nas.length>256||!nas.every(validIP)||!exporters.every(validIP))throw fail(409,'Configure 1–256 NAS and exporter addresses before enabling network restrictions.');
  }
  // The browser never supplies a peer, a host port, an executable, or a trusted NAS address.
  const payload={action,peer,nas,exporters,operator:actor.id};
  if(action==='stage')payload.management=input.management;
  if(action==='confirm'||action==='cancel')payload.id=input.id;
  if(write)service.auditHostSecurity(actor,'requested',action);
  let result;
  try{
    const value=await exchange(payload,env.NEXUS_UPDATE_SOCKET||SYSTEM_CONTROL_SOCKET);
    if(value?.error)throw failure(Object.hasOwn(messages,value.error)?value.error:'failed');
    if(!value||typeof value.firewall!=='boolean'||typeof value.stale!=='boolean'||typeof value.updates!=='boolean'||!networks(value.management))throw failure('failed');
    const p=value.pending;
    if(p!==null&&(!p||typeof p.id!=='string'||!uuid.test(p.id)||typeof p.expires_at!=='string'||!Number.isFinite(Date.parse(p.expires_at))||!networks(p.management)||
      typeof p.can_confirm!=='boolean'||!Number.isInteger(p.seconds_remaining)||p.seconds_remaining<0||p.seconds_remaining>90))throw failure('failed');
    result={supported:true,peer,nas,exporters,firewall:value.firewall,management:value.management,updates:value.updates,stale:value.stale,
      pending:p?{id:p.id,expires_at:p.expires_at,management:p.management,seconds_remaining:p.seconds_remaining,can_confirm:p.can_confirm}:null};
  }catch(error){
    if(write)service.auditHostSecurity(actor,'failed',action);
    throw error;
  }
  if(write)service.auditHostSecurity(actor,'accepted',action);
  return result;
}
