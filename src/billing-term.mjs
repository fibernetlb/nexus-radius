// Invoice terms are snapshots. Imported calendar months deliberately retain the
// source's anchor/proration fields as metadata; they do not invent that behavior.
const fail = message => { throw Object.assign(new Error(message), {status:400}); };
function partsAt(time, timezone) {
  const format = new Intl.DateTimeFormat('en-GB', {timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
  const fields = Object.fromEntries(format.formatToParts(new Date(time)).filter(p=>p.type!=='literal').map(p=>[p.type,Number(p.value)]));
  return {year:fields.year,month:fields.month,day:fields.day,hour:fields.hour,minute:fields.minute,second:fields.second,millisecond:((time%1000)+1000)%1000};
}
const wall = p => Date.UTC(p.year,p.month-1,p.day,p.hour,p.minute,p.second,p.millisecond);
function localToInstant(target, timezone) {
  const desired=wall(target), offsets=new Set();
  for(let hours=-48;hours<=48;hours+=6){const time=desired+hours*3600000;offsets.add(wall(partsAt(time,timezone))-time);}
  const options=[...offsets].map(offset=>desired-offset);
  const exact=options.filter(time=>wall(partsAt(time,timezone))===desired);
  if(exact.length)return Math.min(...exact); // Earlier occurrence during a fold.
  const after=options.map(time=>({time,gap:wall(partsAt(time,timezone))-desired})).filter(p=>p.gap>0).sort((a,b)=>a.gap-b.gap||a.time-b.time);
  if(after.length)return after[0].time; // Shift a nonexistent wall time through its DST gap.
  fail('The service expiry cannot be resolved in its billing timezone.');
}
export function snapshotBillingTerms(plan, timezone='UTC') {
  const source=plan.service_settings?.billing;
  const billingTimezone=source?.timezone||plan.service_settings?.quota?.timezone||timezone;
  const result=source?{...source,unit:source.unit==='days'?'day':source.unit,timezone:billingTimezone}:{unit:'day',count:plan.cycle_days,timezone};
  const maximum=result.unit==='month'?120:3660;
  if(!['day','month'].includes(result.unit)||!Number.isSafeInteger(result.count)||result.count<1||result.count>maximum)fail('Unsupported billing term.');
  try{partsAt(Date.now(),result.timezone);}catch{fail('Billing timezone is invalid.');}
  return result;
}
export function extendServiceTerm(base, terms) {
  const time=typeof base==='number'?base:Date.parse(base);
  if(!Number.isFinite(time))fail('Current service expiry is invalid.');
  const count=terms?.count;
  if(!Number.isSafeInteger(count)||count<1)fail('Billing term count must be a positive integer.');
  if(terms.unit==='day') {
    if(count>3660)fail('Billing term exceeds 3660 days.');
    return new Date(time+count*86400000).toISOString();
  }
  if(terms.unit!=='month'||count>120)fail('Unsupported billing term.');
  const zone=terms.timezone||'UTC', current=partsAt(time,zone), monthIndex=current.month-1+count;
  const year=current.year+Math.floor(monthIndex/12),month=monthIndex%12+1;
  const maximumDay=new Date(Date.UTC(year,month,0)).getUTCDate();
  const target={...current,year,month,day:Math.min(current.day,maximumDay)};
  return new Date(localToInstant(target,zone)).toISOString();
}
