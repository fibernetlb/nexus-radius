import {groupAllows,referenceElement as el, referenceIcon as icon, referenceButton as button, formatUptime} from './reference-layout.js';
import {pulseChart} from './pulse-chart.js';

const integer=new Intl.NumberFormat('en-US');
const known=n=>typeof n==='number'&&Number.isFinite(n);
const count=n=>known(n)?integer.format(n):'—';
const percentage=n=>Math.min(100,Math.max(0,n));
function amounts(items,cents,currency){
  const rows=Array.isArray(items)&&items.length?items:[{amount_cents:cents,currency}];
  const valid=rows.filter(r=>Number.isSafeInteger(r?.amount_cents)&&/^[A-Z]{3}$/.test(r.currency)&&r.currency!=='MULTI');
  return valid.length?valid.map(r=>el('span',{class:'pl-money'},(r.currency==='USD'&&valid.length===1?'$':r.currency+' ')+
    (r.amount_cents/100).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2}))):'—';
}
function at(iso,timezone){
  if(!iso||!Number.isFinite(Date.parse(iso)))return null;
  try{return new Date(iso).toLocaleTimeString('en-GB',{timeZone:timezone,hour:'2-digit',minute:'2-digit',second:'2-digit'});}
  catch{return null;}
}
function link(path,css,...content){
  return el('a',{class:css,href:'#ref'+path},content);
}
function glyph(name){
  if(!['add','wireless','timer'].includes(name))return icon(name);
  const node=icon('users');
  node.firstElementChild.setAttribute('d',{
    add:'M5 12h14M12 5v14',
    wireless:'M2 8a15 15 0 0 1 20 0M5 12a10.5 10.5 0 0 1 14 0M8.5 16a5 5 0 0 1 7 0M12 20h.01',
    timer:'M21 14a9 9 0 1 1-18 0 9 9 0 0 1 18 0M12 10v4l3 1M9 2h6'
  }[name]);return node;
}
function metric(actor,name,label,value,href,secondary,secondaryPath,title){
  const primary=(groupAllows(actor,href)?link:(_,css,...body)=>el('span',{class:css},body))(href,'pl-primary',el('span',{class:'pl-label'},glyph(name),label),
    el('strong',{class:'pl-value'},value));
  return el('div',{class:'pl-kpi',title},primary,secondaryPath&&groupAllows(actor,secondaryPath)?link(secondaryPath,'pl-sub',secondary):el('span',{class:'pl-sub'},secondary));
}
function summary(m,defs,actor){
  const income=amounts(m.income_by_currency,m.income_cents,m.income_currency);
  return el('section',{class:'pl-panel pl-kpis','aria-label':'Subscriber and billing summary'},
    metric(actor,'wireless','Online now',count(m.online),'/users?status=online',[el('i',{class:'pl-dot'}),count(m.offline)+' offline'],'/users?status=offline',count(m.online-(m.verified_owner_online||0))+' with fresh accepted accounting · '+count(m.verified_owner_online||0)+' additional subscribers verified by PPPoE ownership. Each username counts once.'),
    metric(actor,'users','Total subscribers',count(m.subscribers),'/users',[el('b',{},count(m.new_this_month)),' new this month'],'/users?status=new_this_month'),
    metric(actor,'shield','Active accounts',count(m.active),'/users?status=active',count(m.inactive)+' inactive','/users?status=inactive'),
    metric(actor,'wallet','Monthly income',income,'/billing?filter=paid_this_month',defs.period_label||'Gross payments this month'));
}
function attention(m,defs,actor){
  const row=(name,label,value,href)=>groupAllows(actor,href)&&link(href,'pl-issue',glyph(name),el('span',{},label),el('strong',{},count(value)),icon('chevron'));
  const expiring=row('clock','Expiring soon',m.expiring_soon,'/users?status=expiring_soon');
  if(expiring)expiring.title=defs.expiring_soon||'Services expiring within seven days';
  return el('section',{class:'pl-panel pl-attention'},el('h2',{},'Needs attention'),el('div',{class:'pl-issues'},
    expiring,row('receipt','Unpaid invoices',m.unpaid_invoices,'/billing?filter=pending'),
    row('lock','Stopped users',m.stopped,'/users?status=stopped'),row('activity','Users in FUP',m.fup,'/users/fup-log')),
    groupAllows(actor,'/billing')&&link('/billing?filter=pending','pl-balance',el('span',{},'Outstanding balance'),
      el('strong',{},amounts(m.outstanding_by_currency,m.outstanding_cents,m.currency))));
}
function meter(value,label){
  const bar=el('div',{class:'pl-meter','aria-hidden':'true'});
  if(known(value)){
    bar.append(el('span',{style:{width:percentage(value)+'%'}}));
    bar.title=label;
  }
  return bar;
}
function services(data,actor){
  const top=Array.isArray(data.top_services)?data.top_services:[];
  const maximum=Math.max(1,...top.map(s=>known(s.users)?s.users:0));
  const table=el('table',{class:'pl-services','aria-label':'Top services by subscriber count'},
    el('thead',{},el('tr',{},['Service','Subscribers','In FUP'].map(value=>el('th',{scope:'col'},value)))),
    el('tbody',{},top.map(s=>{
      const title=s.name||'Unnamed service';
      const name=actor.role==='admin'&&!actor.read_only&&s.id!=null?
        link('/services/edit/'+encodeURIComponent(s.id),'pl-name',title):el('span',{class:'pl-name'},title);
      const fup=s.fup??data.fup?.by_service?.find(row=>row.name===s.name)?.users;
      return el('tr',{},el('th',{scope:'row',title},name),
        el('td',{},el('div',{class:'pl-usage'},meter(known(s.users)?100*s.users/maximum:null,title),count(s.users))),
        el('td',{},count(fup)));
    })));
  return el('section',{class:'pl-panel pl-ranking'},el('div',{class:'pl-panel-title'},el('h2',{},'Subscriber services'),
    groupAllows(actor,'/services')&&link('/services','pl-more','All services',icon('arrow'))),top.length?table:el('p',{class:'pl-empty'},'No subscribers have an assigned service yet.'));
}
function systemPanel(data){
  const {server={},collector={}}=data;
  const uptime=formatUptime(server.uptime_seconds);
  const capacity=(name,label,value)=>{
    const percent=known(value)?Number(percentage(value).toFixed(1))+'%':'—';
    return el('div',{class:'pl-resource'},icon(name),el('span',{},label),meter(value,label+' '+percent),el('b',{},percent));
  };
  const seen=at(collector.last_seen,data.definitions?.timezone);
  const age=Date.parse(data.generated_at??data.updated_at)-Date.parse(collector.last_seen);
  const recent=seen&&age>=0&&age<300000;
  return el('section',{class:'pl-panel pl-system'},el('div',{class:'pl-panel-title'},el('h2',{},'RADIUS server'),
    el('span',{class:'pl-uptime',title:'Server uptime'},icon('clock'),el('span',{class:'server-clock'},uptime))),
    capacity('cpu','CPU',server.cpu_percent),capacity('memory','Memory',server.memory_percent),capacity('disk','Disk',server.disk_percent),
    link('/nases','pl-feed',el('i',{class:'pl-dot'+(recent?' is-recent':'')}),'NetFlow',
      el('span',{title:seen?new Date(collector.last_seen).toLocaleString():'No exporter batches recorded'},recent?'Last seen '+seen:seen?'No recent flows':'Awaiting data'),icon('chevron')));
}
function shortcuts(m,admin,actor){
  const item=(name,label,href)=>link(href,'pl-shortcut',icon(name),label,icon('arrow'));
  return el('nav',{class:'pl-shortcuts','aria-label':'Quick links'},
    groupAllows(actor,'/users')&&item('users','Users','/users'),
    admin&&item('briefcase',known(m.resellers)?'Resellers ('+count(m.resellers)+')':'Resellers','/resellers/list'),
    groupAllows(actor,'/reports/heavy-users')&&item('chart','Heavy users','/reports/heavy-users'),
    admin&&item('activity','RADIUS Logs','/radius-logs'));
}
export function renderPulseDashboard(main,data={}, {actor={},refresh}={}){
  const admin=actor.role==='admin'&&!actor.read_only;
  const m=data.metrics??{},defs=data.definitions??{};
  const update=button('Refresh',async()=>{
    update.disabled=true;
    try{await refresh?.();}finally{update.disabled=false;}
  },{icon:'refresh','aria-label':'Refresh overview',title:'Refresh overview',className:'pl-refresh'});
  const time=at(data.generated_at??data.updated_at,defs.timezone);
  const intro=el('div',{class:'pl-intro'},el('div',{class:'pl-title'},el('h1',{},'Network overview'),
    time&&el('span',{class:'pl-time',title:defs.timezone},'Updated '+time)),
    el('div',{class:'pl-actions'},update,groupAllows(actor,'/users/add')&&link('/users/add','rf-button rf-button--primary pl-add',glyph('add'),'Add user')));
  main.replaceChildren(el('div',{class:'pl-dashboard'},intro,summary(m,defs,actor),
    el('div',{class:'pl-grid'},pulseChart(data,{reseller:actor.role==='reseller'}),attention(m,defs,actor),services(data,actor),
      admin?systemPanel(data):el('section',{class:'pl-panel pl-tools'},el('h2',{},'Quick links'),shortcuts(m,false,actor))),
    admin&&shortcuts(m,true,actor)));
}
