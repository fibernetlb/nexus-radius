const zone='Asia/Beirut';
const fmt=new Intl.DateTimeFormat('en-GB',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
const calendar=/^(\d{4})-(\d\d)-(\d\d)$/;
const cache=new Map();
export function beirutStamp(value){
 if(value==null||value==='')return '—';
 if(typeof value==='string'&&calendar.test(value))return value.replace(calendar,'$3/$2/$1');
 const n=typeof value==='number'?value:new Date(value).getTime();
 if(!Number.isFinite(n))return '—';
 const key=Math.floor(n/60000);
 if(cache.has(key))return cache.get(key);
 const p=Object.fromEntries(fmt.formatToParts(n).map(x=>[x.type,x.value]));
 const label=p.day+'/'+p.month+'/'+p.year+'\u00a0'+p.hour+':'+p.minute;
 if(cache.size>=4096)cache.clear();
 cache.set(key,label);
 return label;
}
export function beirutTime(value){return beirutStamp(value).split('\u00a0')[1]??'—';}
export function beirutInput(value){
 const d=new Date(value);
 if(!Number.isFinite(d.getTime()))return '';
 const [date,time]=beirutStamp(d).split('\u00a0');
 return date.split('/').reverse().join('-')+'T'+time+d.toISOString().slice(16,-1);
}
export function beirutInstant(value){
 if(!/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d{1,3})?)?$/.test(value))throw Error('Choose a valid date and time.');
 const nominal=Date.parse(value+'Z');
 if(!Number.isFinite(nominal))throw Error('Choose a valid date and time.');
 const wanted=new Date(nominal).toISOString().slice(0,-1);
 if(wanted.slice(0,16)!==value.slice(0,16))throw Error('Choose a valid date and time.');
 const matches=new Set();
 for(const test of [nominal-86400000,nominal+86400000]){
  const offset=Date.parse(beirutInput(test)+'Z')-test;
  if(beirutInput(nominal-offset)===wanted)matches.add(nominal-offset);
 }
 if(matches.size!==1)throw Error('Choose a time outside the daylight saving transition in Beirut.');
 return new Date([...matches][0]).toISOString();
}
