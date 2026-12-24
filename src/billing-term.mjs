// Invoice terms are immutable snapshots. A monthly calendar applies only to
// newly issued imported service invoices when the operator enables it.
const fail = message => { throw Object.assign(new Error(message), {status:400}); };
// Each DST resolution examines several instants in one zone. Share the
// formatter across those probes and across a batch of service invoices.
let lastZone, formatter;
function partsAt(time, timezone) {
  if (!formatter || lastZone !== timezone) {
    formatter = new Intl.DateTimeFormat('en-GB', {timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
    lastZone = timezone;
  }
  const fields = Object.fromEntries(formatter.formatToParts(new Date(time)).filter(p=>p.type!=='literal').map(p=>[p.type,Number(p.value)]));
  return {year:fields.year,month:fields.month,day:fields.day,hour:fields.hour,minute:fields.minute,second:fields.second,millisecond:((time%1000)+1000)%1000};
}
const wall = p => Date.UTC(p.year,p.month-1,p.day,p.hour,p.minute,p.second,p.millisecond);
export function localToInstant(target, timezone) {
  const desired=wall(target), offsets=new Set();
  for(let hours=-48;hours<=48;hours+=6){const time=desired+hours*3600000;offsets.add(wall(partsAt(time,timezone))-time);}
  const options=[...offsets].map(offset=>desired-offset);
  const exact=options.filter(time=>wall(partsAt(time,timezone))===desired);
  if(exact.length)return Math.min(...exact); // Earlier occurrence during a fold.
  const after=options.map(time=>({time,gap:wall(partsAt(time,timezone))-desired})).filter(p=>p.gap>0).sort((a,b)=>a.gap-b.gap||a.time-b.time);
  if(after.length)return after[0].time; // Shift a nonexistent wall time through its DST gap.
  fail('The service expiry cannot be resolved in its billing timezone.');
}
// Calculate the numerator and denominator from local *dates*. A DST change
// within a cycle must never alter the number of days quoted to a subscriber.
const dateNumber = p => Date.UTC(p.year,p.month-1,p.day) / 86400000;
export function monthlyCycle(terms, cycle, base) {
  const { day = 5, expiry_time = '12:00', prorate = true } = cycle;
  if (!Number.isInteger(day) || day < 1 || day > 31 || typeof prorate !== 'boolean' ||
      typeof expiry_time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(expiry_time)) fail('Invalid monthly billing cycle.');
  const [hour, minute, second = 0] = expiry_time.split(':').map(Number);
  const local = partsAt(base, terms.timezone);
  function anchor(offset) {
    const last = new Date(Date.UTC(local.year, local.month + offset, 0));
    return { year: last.getUTCFullYear(), month: last.getUTCMonth() + 1, day: Math.min(day, last.getUTCDate()),
      hour, minute, second, millisecond: 0 };
  }
  // At the exact boundary a renewal buys the entire next term. Recompute
  // the anchor in every month so February cannot move a day-31 cycle.
  const endOffset = localToInstant(anchor(0), terms.timezone) > base ? terms.count - 1 : terms.count;
  const end = anchor(endOffset), start = anchor(endOffset - terms.count);
  const cycleDays = dateNumber(end) - dateNumber(start);
  const periodDays = Math.max(1, Math.min(cycleDays, dateNumber(end) - dateNumber(local)));
  return { ...terms, activation_mode: 'monthly_cycle', anchor_day: day, expiry_time,
    honor_source_anchor: day === terms.anchor_day, prorate_first_period: prorate,
    period_end: new Date(localToInstant(end, terms.timezone)).toISOString(),
    period_days: periodDays, cycle_days: cycleDays };
}

export function snapshotBillingTerms(plan, timezone='UTC', cycle={}, base=Date.now()) {
  const source=plan.service_settings?.billing;
  const billingTimezone=source?.timezone||plan.service_settings?.quota?.timezone||timezone;
  const result=source?{...source,unit:source.unit==='days'?'day':source.unit,timezone:billingTimezone}:{unit:'day',count:plan.cycle_days,timezone};
  const maximum=result.unit==='month'?120:3660;
  if(!['day','month'].includes(result.unit)||!Number.isSafeInteger(result.count)||result.count<1||result.count>maximum)fail('Unsupported billing term.');
  try{partsAt(Date.now(),result.timezone);}catch{fail('Billing timezone is invalid.');}
  if (cycle.enabled === true && plan.source_host && plan.source_id != null && result.unit === 'month') {
    return monthlyCycle(result, cycle, base);
  }
  return result;
}

export function serviceInvoiceAmount(amount, terms) {
  if (!Number.isSafeInteger(amount) || amount < 0 || amount > 1_000_000_000) fail('Invalid service invoice amount.');
  if (terms?.activation_mode !== 'monthly_cycle' || !terms.prorate_first_period) return amount;
  const {period_days: days, cycle_days: total} = terms;
  if (!Number.isInteger(days) || !Number.isInteger(total) || days < 1 || days > total || total > 3660) fail('Invalid service invoice day counts.');
  // Round to the nearest cent once, after the effective price is selected.
  return Math.floor((amount * days + Math.floor(total / 2)) / total);
}

export function staleServiceCycle(terms, base) {
  if (terms?.activation_mode !== 'monthly_cycle') return false;
  const end = Date.parse(terms.period_end);
  if (!Number.isFinite(end)) fail('Invalid service invoice period end.');
  return end <= base;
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
  if (terms.activation_mode === 'monthly_cycle') {
    if (staleServiceCycle(terms,time)) throw Object.assign(new Error('This invoice period has ended. Create a new invoice before paying.'), {status:409});
    return terms.period_end;
  }
  const zone=terms.timezone||'UTC', current=partsAt(time,zone), monthIndex=current.month-1+count;
  const year=current.year+Math.floor(monthIndex/12),month=monthIndex%12+1;
  const maximumDay=new Date(Date.UTC(year,month,0)).getUTCDate();
  const target={...current,year,month,day:Math.min(current.day,maximumDay)};
  return new Date(localToInstant(target,zone)).toISOString();
}

// Reverse the cumulative amount once against the original term to avoid
// accumulating rounding errors across installments. Daily plans use 24h days.
export function refundedTerm(terms,start,end,paid,returned){
  const day=86400000,zone=terms.timezone||'UTC',calendar=terms.unit==='month';
  const base=Date.parse(start),finish=Date.parse(end);
  if(!Number.isFinite(base)||!(finish>base)||!Number.isSafeInteger(paid)||paid<=0||
    !Number.isSafeInteger(returned)||returned<0||returned>paid)fail('Invalid paid period.');
  const last=calendar?wall(partsAt(finish,zone)):finish;
  const span=terms.activation_mode==='monthly_cycle'?terms.period_days*day:
    last-(calendar?wall(partsAt(base,zone)):base);
  if(!Number.isSafeInteger(span)||span<=0||span>4000*day)fail('Invalid billed day count.');
  const removed=Number((BigInt(span)*BigInt(returned)+BigInt(Math.floor(paid/2)))/BigInt(paid));
  const target=last-removed;
  const at=!removed?finish:calendar?localToInstant(partsAt(target,'UTC'),zone):target;
  return {days:span/day,removed:removed/day,expiry:new Date(Math.max(base,Math.min(finish,at))).toISOString()};
}

// Use the same clock as the invoice. Calendar terms preserve local wall time.
export function unusedServiceValue(terms,at,end,billedDays,paid,returned){
  const from=Date.parse(at),until=Date.parse(end),zone=terms.timezone||'UTC';
  const span=Math.round(billedDays*86400000);
  if(!Number.isSafeInteger(span)||span<=0||!(until>from)||!Number.isSafeInteger(paid)||paid<=0||
    !Number.isSafeInteger(returned)||returned<0||returned>=paid)fail('No unused paid service remains.');
  const delta=terms.unit==='month'?wall(partsAt(until,zone))-wall(partsAt(from,zone)):until-from;
  const duration=Math.min(span,Math.max(0,delta));
  const cents=Number((BigInt(duration)*BigInt(paid)+BigInt(Math.floor(span/2)))/BigInt(span));
  return {days:duration/86400000,amount:Math.min(paid-returned,cents)};
}

export function nextQuotaMidnight(day,zone){
  const next=Date.parse(day+'T00:00:00Z')+86400000;
  return new Date(localToInstant(partsAt(next,'UTC'),zone)).toISOString();
}
