import {beirutStamp} from './beirut-date.js';
// At most seven daily or six monthly measurements. Dates are stored labels,
// so the browser's local timezone must not move them to another day.
const modes={
  traffic:{label:'Traffic',title:'Network traffic',date:'day',count:7,keys:['chargeable_bytes','bypass_bytes'],names:['Chargeable','Bypass']},
  growth:{label:'Growth',title:'Subscriber growth',date:'month',count:6,keys:['new','expired'],names:['New','Expired']}
};
const number=new Intl.NumberFormat('en',{maximumFractionDigits:2});
const units=['B','KB','MB','GB','TB','PB'];
const scale=n=>n>0?Math.min(units.length-1,Math.floor(Math.log10(n)/3)):0;
const bytes=(n,k=scale(n))=>number.format(n/1000**k)+' '+units[k];
const stamp=(date,options)=>date.toLocaleDateString('en',{timeZone:'UTC',...options});
let chartId=0;

function element(tag,cls,...children){
  const node=document.createElement(tag);
  if(cls)node.className='pl-chart-'+cls;
  node.append(...children);
  return node;
}
function svg(name,attributes,...children){
  const node=document.createElementNS('http://www.w3.org/2000/svg',name);
  for(const [key,value] of Object.entries(attributes))node.setAttribute(key,String(value));
  node.append(...children);
  return node;
}
function measurements(rows,mode){
  if(!Array.isArray(rows))return null;
  const points=[];
  for(const row of rows){
    const key=row?.[mode.date],monthly=mode===modes.growth;
    if(typeof key!=='string'||!(monthly?/^\d{4}-\d{2}$/:/^\d{4}-\d{2}-\d{2}$/).test(key))return null;
    const date=new Date(key+(monthly?'-01':'')+'T00:00:00Z'),values=mode.keys.map(field=>row[field]);
    if(!Number.isFinite(+date)||!date.toISOString().startsWith(key)||values.some(n=>!Number.isSafeInteger(n)||n<0))return null;
    const index=monthly?date.getUTCFullYear()*12+date.getUTCMonth():+date/86400000;
    points.push({index,date,values});
  }
  const result=points.sort((a,b)=>a.index-b.index).slice(-mode.count);
  // Avoid drawing a continuous curve across a missing reporting period.
  return result.some((p,i)=>i&&p.index!==result[i-1].index+1)?null:result;
}

// Equal-period monotone cubic Hermite interpolation. A change of direction
// or a flat interval forces a horizontal tangent, so curves stay in range.
function curve(ys){
  const dx=600/(ys.length-1);
  const d=ys.slice(1).map((y,i)=>y-ys[i]);
  const slope=ys.map((_,i)=>{
    if(!i)return d[0];
    if(i===d.length)return d.at(-1);
    const a=d[i-1],b=d[i];
    return a*b>0?2*a*b/(a+b):0;
  });
  return ys.slice(1).reduce((path,y,i)=>path+' C'+[(i+1/3)*dx,ys[i]+slope[i]/3,
    (i+2/3)*dx,y-slope[i+1]/3,(i+1)*dx,y].join(' '),'M0 '+ys[0]);
}
function gridStep(max){
  const rough=Math.max(1,max/4),power=10**Math.floor(Math.log10(rough));
  return Math.ceil([1,1.25,1.5,2,2.5,3,4,5,6,7.5,8,10].find(n=>n*power>=rough)*power);
}

export function pulseChart(data,{reseller=false}={}){
  const section=document.createElement('section'),id='pl-chart-'+(++chartId);
  section.className='pl-panel pl-trends';
  const heading=element('h2','title'),switcher=element('div','switch'),body=element('div','body');
  heading.id=id;section.setAttribute('aria-labelledby',id);
  switcher.setAttribute('role','group');switcher.setAttribute('aria-label','Chart view');
  section.append(element('div','head',heading,switcher),body);
  const controls=Object.entries(modes).map(([key,mode])=>{
    const button=element('button','toggle',mode.label);
    button.type='button';button.addEventListener('click',()=>show(key));switcher.append(button);
    return {key,button};
  });
  function show(key){
    const mode=modes[key],traffic=mode===modes.traffic,points=measurements(data?.[key],mode);
    heading.textContent=mode.title+(traffic&&reseller?' - Your subscribers':'');
    for(const entry of controls)entry.button.setAttribute('aria-pressed',String(entry.key===key));
    if(!points?.length){
      body.replaceChildren(element('p','empty',points?'No '+key+' measurements yet.':mode.title+' data is unavailable.'));
      return;
    }
    const labels=mode.names.map(label=>element('span','item',element('i','dot'),label,element('strong','value')));
    const shownDate=element('span','date'),legend=element('div','legend',...labels,shownDate);
    const largest=Math.max(...points.flatMap(p=>p.values)),step=gridStep(largest);
    const levels=Math.min(4,Math.max(1,Math.ceil(largest/step))),top=step*levels;
    const axis=element('div','axis'),plot=element('div','plot'),dates=element('div','dates');
    const figure=element('div','figure',axis,plot,dates);
    body.replaceChildren(legend,figure);
    if(!traffic&&data.growth_basis)body.append(element('p','basis','Uses current creation and expiry dates. Earlier expiry dates are unavailable.'));
    if(traffic)dates.className+=' pl-chart-days';
    const x=i=>points.length===1?50:i*100/(points.length-1);
    const series=mode.keys.map((_,k)=>points.map(p=>100-100*(p.values[k]/top)));
    for(let i=levels;i>=0;i--){
      const tick=traffic?bytes(i*step,scale(step)):number.format(i*step);
      axis.append(element('span','tick',tick));
      const grid=element('span','rule');grid.style.top=(1-i/levels)*100+'%';plot.append(grid);
    }
    const defs=svg('defs',{}),art=svg('svg',{viewBox:'0 0 600 100',preserveAspectRatio:'none','aria-hidden':'true'},defs);
    plot.append(art);
    const guide=element('span','guide'),markers=[];
    plot.append(guide);
    series.forEach((ys,k)=>{
      const color=k?'var(--pl-teal)':'var(--pl-blue)',fill=id+'-fill-'+k;
      if(points.length>1){
        const path=curve(ys);
        defs.append(svg('linearGradient',{id:fill,x1:0,y1:0,x2:0,y2:1},
          svg('stop',{offset:0,'stop-color':color,'stop-opacity':.19}),
          svg('stop',{offset:1,'stop-color':color,'stop-opacity':.012})));
        art.append(svg('path',{d:path+' L600 100 L0 100 Z',fill:'url(#'+fill+')'}),
          svg('path',{d:path,fill:'none',stroke:color,'stroke-linecap':'round','stroke-width':2.5,'vector-effect':'non-scaling-stroke'}));
      }
      const marker=element('span','marker');
      marker.style.backgroundColor=color;plot.append(marker);markers.push(marker);
    });
    points.forEach((p,i)=>{
      const label=element('span','label',stamp(p.date,traffic?{month:'short',day:'numeric'}:{month:'short'}));
      label.style.left=x(i)+'%';dates.append(label);
    });
    if(!largest)plot.append(element('span','zero',traffic?'No traffic recorded':'No new or expired users'));
    let selected=-1;
    function select(i){
      i=Math.min(points.length-1,Math.max(0,i));
      if(i===selected)return;
      selected=i;
      const {date,values}=points[i],left=x(i)+'%';
      const period=traffic?beirutStamp(date.toISOString().slice(0,10)):stamp(date,{month:'long',year:'numeric'});
      const exact=values.map(n=>number.format(n)+(traffic?' bytes':''));
      shownDate.textContent=period;guide.style.left=left;
      labels.forEach((item,k)=>{
        item.lastElementChild.textContent=traffic?bytes(values[k]):exact[k];item.title=exact[k];
        markers[k].style.left=left;markers[k].style.top=series[k][i]+'%';
      });
      plot.setAttribute('aria-valuenow',String(i+1));
      plot.setAttribute('aria-valuetext',[period,...mode.names.map((name,k)=>name+' '+exact[k])].join(', '));
    }
    plot.tabIndex=0;plot.setAttribute('role','slider');plot.setAttribute('aria-label',mode.title+' by '+mode.date);
    plot.setAttribute('aria-valuemin','1');plot.setAttribute('aria-valuemax',String(points.length));
    plot.addEventListener('keydown',event=>{
      const keys={ArrowLeft:selected-1,ArrowDown:selected-1,ArrowRight:selected+1,ArrowUp:selected+1,Home:0,End:points.length-1};
      if(Object.hasOwn(keys,event.key)){event.preventDefault();select(keys[event.key]);}
    });
    function point(event){
      const box=plot.getBoundingClientRect();
      if(box.width)select(Math.round((event.clientX-box.left)/box.width*(points.length-1)));
    }
    plot.addEventListener('pointerdown',point);
    plot.addEventListener('pointermove',point);
    plot.addEventListener('pointerleave',event=>{if(event.pointerType==='mouse'&&document.activeElement!==plot)select(points.length-1);});
    plot.addEventListener('blur',()=>select(points.length-1));
    select(points.length-1);
  }
  show('traffic');
  return section;
}
