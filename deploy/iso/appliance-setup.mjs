import {randomBytes,X509Certificate,createPrivateKey} from 'node:crypto';
import {isIP} from 'node:net';
import {hostname,networkInterfaces} from 'node:os';
import {execFileSync} from 'node:child_process';
import {existsSync,mkdirSync,readdirSync,lstatSync,unlinkSync,readFileSync,writeFileSync,renameSync,chownSync,chmodSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';

const CONFIG='/etc/accel-radius',STATE='/var/lib/accel-radius',TARGET='/opt/accel-radius',NODE='/usr/local/bin/accel-radius-node';
export function validTimezone(value) {
  if(typeof value!=='string'||!value||value.length>80||!/^[A-Za-z][A-Za-z0-9_+\/-]*$/.test(value))throw new Error('APPLIANCE_TIMEZONE must be a valid IANA timezone');
  try{return new Intl.DateTimeFormat('en',{timeZone:value}).resolvedOptions().timeZone;}catch{throw new Error('APPLIANCE_TIMEZONE must be a valid IANA timezone');}
}
export function usableIPv4(value) {
  if(isIP(value)!==4)return false;
  const octets=value.split('.').map(Number);
  return octets[0]>0&&octets[0]!==127&&octets[0]<224&&!(octets[0]===169&&octets[1]===254);
}
export function selectAddress(interfaces,preferredInterface='',configured='') {
  const rows=Object.entries(interfaces).flatMap(([name,addresses])=>(addresses||[]).filter(item=>(item.family==='IPv4'||item.family===4)&&!item.internal&&usableIPv4(item.address)).map(item=>({interface:name,address:item.address})));
  if(configured){if(!usableIPv4(configured))throw new Error('SERVER_IP must be a usable numeric IPv4 address');return rows.find(row=>row.address===configured)?.address||null;}
  return rows.find(row=>row.interface===preferredInterface)?.address||rows[0]?.address||null;
}
export function certificateIdentities(primary,interfaces,host) {
  if(!usableIPv4(primary))throw new Error('A usable primary IPv4 address is required');
  const name=String(host).toLowerCase();
  if(name.length>253||!name.split('.').every(label=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)))throw new Error('The system hostname is not a valid DNS name');
  const ips=[...new Set([primary,'127.0.0.1',...Object.values(interfaces).flatMap(rows=>(rows||[]).filter(row=>!row.internal&&usableIPv4(row.address)).map(row=>row.address))])];
  return {hostname:name,ips,dns:[...new Set(['localhost',name])],san:[...ips.map(ip=>'IP:'+ip),...new Set(['localhost',name])].map(value=>value.startsWith('IP:')?value:'DNS:'+value).join(',')};
}
export function bootstrapEnvironment(timezone='Asia/Beirut') {
  const secret=()=>randomBytes(32).toString('hex');
  return {NODE_ENV:'production',BIND_ADDRESS:'0.0.0.0',PORT:'443',INTERNAL_BIND_ADDRESS:'127.0.0.1',INTERNAL_PORT:'8081',NETFLOW_BIND_ADDRESS:'0.0.0.0',NETFLOW_PORT:'2055',DATABASE_PATH:STATE+'/nexus.sqlite',TIMEZONE:validTimezone(timezone),ADMIN_USERNAME:'admin',ADMIN_PASSWORD:randomBytes(18).toString('base64url'),ENCRYPTION_KEY:secret(),RADIUS_API_TOKEN:secret(),LOCAL_RADIUS_SECRET:secret(),TLS_CERT_PATH:CONFIG+'/tls.crt',TLS_KEY_PATH:CONFIG+'/tls.key',DEMO:'0'};
}
export function environmentText(values) {
  return Object.entries(values).map(([key,value])=>{if(!/^[A-Z_]+$/.test(key)||typeof value!=='string'||/[\r\n\0]/.test(value))throw new Error('Unsafe environment value');return `${key}=${value}`;}).join('\n')+'\n';
}
export function certificateArguments(identities,keyPath,certificatePath) {
  return ['req','-x509','-newkey','rsa:3072','-sha256','-nodes','-days','365','-keyout',keyPath,'-out',certificatePath,'-subj','/CN='+identities.hostname,'-addext','subjectAltName='+identities.san];
}
function command(program,args,timeout=90000) {
  try{return execFileSync(program,args,{encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout});}
  catch{throw new Error(`${program.split('/').at(-1)} failed during appliance setup; no credentials were printed`);}
}
function atomicWrite(path,text,mode=0o600,gid=0) {
  const temporary=path+'.next';writeFileSync(temporary,text,{mode:0o600});chownSync(temporary,0,gid);chmodSync(temporary,mode);renameSync(temporary,path);
}
function readEnvironment(path) {
  return Object.fromEntries(readFileSync(path,'utf8').split(/\r?\n/).filter(line=>line&&!line.startsWith('#')).map(line=>{const at=line.indexOf('=');if(at<1)throw new Error('Invalid appliance environment file');return [line.slice(0,at),line.slice(at+1)];}));
}
function preferredInterface() {
  try{return JSON.parse(command('ip',['-j','-4','route','show','default'],10000))[0]?.dev||'';}catch{return '';}
}
function prepareTls(identities,gid) {
  const key=CONFIG+'/tls.key',cert=CONFIG+'/tls.crt',managed=CONFIG+'/appliance-managed-tls';
  if(!existsSync(managed)&&existsSync(key)!==existsSync(cert))throw new Error('A custom TLS certificate/key pair is incomplete; it was not replaced');
  let existingValid=false;
  if(existsSync(key)&&existsSync(cert)) {
    try {
      const certificate=new X509Certificate(readFileSync(cert));
      const keyMatches=certificate.checkPrivateKey(createPrivateKey(readFileSync(key)));
      if(!existsSync(managed)){if(!keyMatches)throw new Error();return;}
      existingValid=keyMatches&&Date.parse(certificate.validTo)>Date.now()+7*86400000&&identities.ips.every(ip=>certificate.checkIP(ip))&&identities.dns.every(name=>certificate.checkHost(name));
    }catch{if(!existsSync(managed))throw new Error('An existing custom TLS certificate/key is invalid; it was not replaced');}
  }
  if(existingValid)return;
  command('openssl',certificateArguments(identities,key+'.next',cert+'.next'));
  chownSync(key+'.next',0,gid);chmodSync(key+'.next',0o640);chmodSync(cert+'.next',0o644);
  renameSync(key+'.next',key);renameSync(cert+'.next',cert);
  atomicWrite(managed,'Appliance-managed local certificate. Remove this marker before installing a custom certificate.\n');
}
function prepareRadius() {
  const directory=CONFIG+'/freeradius';
  if(!existsSync(directory)) {
    command('cp',['-a','/etc/freeradius/3.0',directory]);
    const allowed=new Set(['always','pap','chap','mschap','preprocess','attr_filter','expr','expiration','logintime','utf8','unpack']);
    for(const [subdir,keep]of [['sites-enabled',new Set()],['mods-enabled',allowed]])for(const name of readdirSync(join(directory,subdir))) {
      const path=join(directory,subdir,name);if(lstatSync(path).isSymbolicLink()&&!keep.has(name))unlinkSync(path);
    }
  }
  command(NODE,['--env-file='+CONFIG+'/environment',TARGET+'/scripts/render-radius.mjs',directory]);
  command('chown',['-R','root:freerad',directory]);chmodSync(CONFIG,0o755);
  command('freeradius',['-C','-l','stdout','-d',directory]);
  command('chown',['-R','accel-radius:accel-radius',STATE]);
}
function assertBlankDatabase() {
  const db=new DatabaseSync(STATE+'/nexus.sqlite',{readOnly:true});
  try{for(const table of ['plans','subscribers','resellers','invoices','payments','nas'])if(db.prepare(`SELECT count(*) count FROM ${table}`).get().count!==0)throw new Error('Unexpected user or NAS data in a new appliance database');}
  finally{db.close();}
}
export function setupAppliance() {
  if(typeof process.getuid!=='function'||process.getuid()!==0)throw new Error('Appliance setup requires root on Linux');
  process.umask(0o077);
  const timezone=validTimezone(process.env.APPLIANCE_TIMEZONE||'Asia/Beirut'),interfaces=networkInterfaces(),configured=process.env.SERVER_IP||'';
  const primary=selectAddress(interfaces,preferredInterface(),configured);
  if(!primary)throw Object.assign(new Error('No usable IPv4 address is assigned yet. Setup will retry after networking is available.'),{code:'NETWORK_NOT_READY'});
  const identities=certificateIdentities(primary,interfaces,hostname()),gid=Number(command('id',['-g','accel-radius']).trim());
  if(!Number.isSafeInteger(gid)||gid<1)throw new Error('The accel-radius system group is missing');
  mkdirSync(CONFIG,{recursive:true,mode:0o750});mkdirSync(STATE,{recursive:true,mode:0o700});
  const ready=existsSync(CONFIG+'/appliance-ready');
  if(!existsSync(CONFIG+'/environment')) {
    if(existsSync(STATE+'/nexus.sqlite'))throw new Error('Existing database has no environment; refusing to replace encryption or administrator credentials');
    const values=bootstrapEnvironment(timezone);atomicWrite(CONFIG+'/environment',environmentText(values),0o640,gid);
    atomicWrite(CONFIG+'/initial-login',`URL: https://${primary}\nUsername: admin\nInitial password: ${values.ADMIN_PASSWORD}\n\nThis password is unique to this appliance. It may have been changed after setup.\n`);
  }
  const environment=readEnvironment(CONFIG+'/environment');
  if(environment.DEMO!=='0'||environment.DATABASE_PATH!==STATE+'/nexus.sqlite'||typeof environment.ADMIN_USERNAME!=='string'||!environment.ADMIN_USERNAME||!['ENCRYPTION_KEY','RADIUS_API_TOKEN','LOCAL_RADIUS_SECRET'].every(key=>/^[a-f0-9]{64}$/i.test(environment[key]||'')))throw new Error('Unexpected appliance environment; refusing to replace existing configuration');
  prepareTls(identities,gid);prepareRadius();
  if(!ready)assertBlankDatabase();
  atomicWrite(CONFIG+'/appliance-status',`URL: https://${primary}\nHostname: ${identities.hostname}\nServices: HTTPS443 RADIUS1812/1813 NetFlow2055\nInitial login: sudo cat /etc/accel-radius/initial-login\n`,0o644);
  atomicWrite(CONFIG+'/appliance-ready',new Date().toISOString()+'\n');
  // Nonblocking starts avoid a cycle while this prerequisite unit is activating.
  command('systemctl',['--no-block','start','nexus-radius.service','nexus-freeradius.service'],10000);
  console.log(`Nexus appliance ready at https://${primary}; retrieve the unique initial login with sudo cat /etc/accel-radius/initial-login`);
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  try{setupAppliance();}catch(error){console.error(error.message);process.exitCode=error.code==='NETWORK_NOT_READY'?75:1;}
}
