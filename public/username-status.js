import {referenceElement as el} from './reference-layout.js';

const week=7*86400000;
const labels={checking:'Checking',online:'Online',offline:'Offline',expired:'Expired',inactive:'Inactive',expiring:'Expiring soon',abuse:'Abuse'};

// Presence and validity are independent. Use at most two labels, with the
// second reserved for an active abuse flag when the directory supplies it.
export function usernameStatus(row,now){
  const until=Date.parse(row.valid_until);
  const expired=row.expired||row.valid_until===null||until<=now;
  const inactive=row.inactive??(row.status!=null&&row.status!=='active');
  const soon=row.expiring_soon||until<=now+week;
  const validity=expired?'expired':inactive?'inactive':soon?'expiring':null;
  const states=[row.online?'online':row.checking?'checking':validity||'offline'];
  if(row.abuse===true)states.push('abuse');
  else if(row.online&&validity)states.push(validity);
  const next=expired||!Number.isFinite(until)?Infinity:inactive||soon?until:until-week;
  return {states,next};
}

export function createUsernameColumn({observedAt,readOnly,archived,refresh,onOpen}){
  // Use one local timer for the nearest visible expiry or seven-day boundary.
  // Changes to membership continue to come from the existing directory feed.
  const stamp=Date.parse(observedAt);
  const offset=Number.isFinite(stamp)?stamp-Date.now():0;
  const now=()=>Date.now()+offset;
  let timer,deadline=Infinity;
  function arm(){
    timer=setTimeout(()=>{
      if(now()<deadline)return arm();
      deadline=Infinity;
      refresh();
    },Math.min(Math.max(1,deadline-now()),2147483647));
    timer.unref?.();
  }
  const status=row=>{
    const value=usernameStatus(row,now());
    if(value.next<deadline){
      clearTimeout(timer);
      deadline=value.next;
      arm();
    }
    return value.states;
  };
  const column={key:'username',label:'User',filter:true,
    liveKey:row=>JSON.stringify([row.username,row.provisioning_required,...status(row)]),
    render:row=>{
      const states=status(row);
      const description=states.map(s=>labels[s]).join(' · ');
      const captions=el('span',{class:'rf-user-signals','aria-hidden':'true'},
        ...states.map(s=>el('span',{class:'rf-user-signal is-'+s},labels[s])));
      const link=el('a',{href:'#ref/users/edit/'+encodeURIComponent(row.id)+(readOnly||archived?'':'?tab=info'),
        class:'rf-user-login',title:description,'aria-description':description,
        onclick:event=>{if(typeof onOpen==='function'){event?.preventDefault?.();event?.stopPropagation?.();onOpen(row);}}},row.username);
      return el('span',{class:'rf-user-identity'},link,captions,
        row.provisioning_required&&!archived?el('span',{class:'rf-status is-warning'},'PPP password needed'):null);
    }
  };
  return {column,stop(){clearTimeout(timer);}};
}
