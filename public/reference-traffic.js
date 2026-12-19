// Draw only measured accounting intervals. Missing samples are never zero-filled.
export function accountingChart(series) {
  const measured=series.filter(s=>Number.isFinite(s.upload_bps)||Number.isFinite(s.download_bps));
  if(!measured.length)return null;
  const ns='http://www.w3.org/2000/svg',node=(tag,attrs={},label)=>{const n=document.createElementNS(ns,tag);for(const[k,v]of Object.entries(attrs))n.setAttribute(k,String(v));if(label)n.textContent=label;return n;};
  const draw=width=>{
  const left=width===320?44:60,right=20,svg=node('svg',{viewBox:`0 0 ${width} 220`,role:'img','aria-label':'Measured download and upload rates over accounting intervals',class:'rf-traffic-chart '+(width===320?'rf-chart-narrow':'rf-chart-wide')});
  svg.append(node('title',{},'Measured accounting interval rates'));
  const times=series.map(s=>Date.parse(s.observed_at)).filter(Number.isFinite),first=Math.min(...times),last=Math.max(...times),maximum=Math.max(1,...measured.flatMap(s=>[s.upload_bps||0,s.download_bps||0]));
  const x=t=>left+(t-first)/Math.max(1,last-first)*(width-left-right),y=v=>180-v/maximum*150;
  for(let i=0;i<4;i++){const rate=maximum*i/3,at=y(rate);svg.append(node('line',{x1:left,y1:at,x2:width-right,y2:at,class:'rf-chart-grid'}),node('text',{x:left-8,y:at+4,'text-anchor':'end',class:'rf-chart-label'},(rate/1e6).toLocaleString(undefined,{maximumFractionDigits:2})));}
  svg.append(node('text',{x:left,y:16,class:'rf-chart-label'},'Mbit/s'),node('text',{x:left,y:208,class:'rf-chart-label'},new Date(first).toLocaleTimeString()),node('text',{x:width-right,y:208,'text-anchor':'end',class:'rf-chart-label'},new Date(last).toLocaleTimeString()));
  for(const key of ['download_bps','upload_bps']){
    let points=[],session=null;
    const flush=()=>{if(points.length)svg.append(node('polyline',{points:points.join(' '),class:'rf-chart-line '+(key==='download_bps'?'is-download':'is-upload')}));points=[];};
    for(const sample of series){const time=Date.parse(sample.observed_at),rate=sample[key];if(!Number.isFinite(time)||!Number.isFinite(rate)||session!==null&&session!==sample.session_id){flush();}session=sample.session_id;if(Number.isFinite(time)&&Number.isFinite(rate))points.push(`${x(time).toFixed(2)},${y(rate).toFixed(2)}`);}
    flush();
  }
  return svg;
  };
  const host=document.createElement('div');host.className='rf-responsive-chart';host.append(draw(800),draw(320));return host;
}

// Plot measured interval averages without filling gaps or implying a faster
// sampling rate than the NAS actually reports.
export function speedHistoryChart(items,period,range) {
  const values=items.filter(item=>Number.isFinite(Date.parse(item.bucket_start))&&
    [item.download_bps,item.upload_bps].some(Number.isFinite));
  if(!values.length)return null;
  const ns='http://www.w3.org/2000/svg',node=(tag,attrs={},label)=>{const n=document.createElementNS(ns,tag);for(const[k,v]of Object.entries(attrs))n.setAttribute(k,String(v));if(label)n.textContent=label;return n;};
  const fmtTime=value=>new Intl.DateTimeFormat(undefined,period==='daily'?{hour:'2-digit',minute:'2-digit'}:period==='weekly'?{weekday:'short',hour:'2-digit'}:period==='monthly'?{month:'short',day:'numeric'}:{month:'short',year:'2-digit'}).format(new Date(value));
  const draw=width=>{
    const left=width===320?44:60,right=16,top=20,bottom=32,height=238,svg=node('svg',{viewBox:`0 0 ${width} ${height}`,role:'img','aria-label':'Historical incoming and outgoing subscriber speeds',class:'rf-speed-chart '+(width===320?'rf-chart-narrow':'rf-chart-wide')});
    svg.append(node('title',{},'Historical inbound and outbound average speeds'));
    const times=values.map(row=>Date.parse(row.bucket_start)),first=range?Date.parse(range.from):Math.min(...times),last=range?Date.parse(range.to):Math.max(...times),max=Math.max(100000,...values.flatMap(row=>[row.download_bps||0,row.upload_bps||0]));
    const x=time=>left+(time-first)/Math.max(1,last-first)*(width-left-right),y=rate=>height-bottom-(rate/max)*(height-top-bottom);
    for(let i=0;i<=4;i++){const rate=max*i/4,py=y(rate);svg.append(node('line',{x1:left,y1:py,x2:width-right,y2:py,class:'rf-chart-grid'}),node('text',{x:left-7,y:py+4,'text-anchor':'end',class:'rf-chart-label'},(rate/1e6).toLocaleString(undefined,{maximumFractionDigits:3})));}
    svg.append(node('text',{x:left,y:12,class:'rf-chart-label'},'Mbps'),node('text',{x:left,y:height-7,class:'rf-chart-label'},fmtTime(first)),node('text',{x:width-right,y:height-7,'text-anchor':'end',class:'rf-chart-label'},fmtTime(last)));
    const divisions=width===320?2:6;
    for(let i=1;i<divisions;i++){
      const time=first+(last-first)*i/divisions,px=x(time);
      svg.append(node('line',{x1:px,x2:px,y1:top,y2:y(0),class:'rf-chart-grid'}),node('text',{x:px,y:height-7,'text-anchor':'middle',class:'rf-chart-label'},fmtTime(time)));
    }
    for(const[key,label,klass]of[['download_bps','In','is-download'],['upload_bps','Out','is-upload']]){
      let points=[],previous=null;
      const flush=()=>{
        if(points.length>1&&key==='download_bps')svg.append(node('polygon',{points:[points[0].x+','+y(0),...points.map(p=>p.xy),points.at(-1).x+','+y(0)].join(' '),fill:'#20b766','fill-opacity':.19}));
        if(points.length>1)svg.append(node('polyline',{points:points.map(point=>point.xy).join(' '),class:'rf-chart-line '+klass}));for(const point of points){if(points.length>1&&point.time!==times.at(-1))continue;const circle=node('circle',{cx:point.x,cy:point.y,r:points.length===1||point.time===times.at(-1)?3:1.4,class:'rf-speed-point '+klass});circle.append(node('title',{},`${label} · ${fmtTime(point.time)} · ${(point.rate/1e6).toLocaleString(undefined,{maximumFractionDigits:2})} Mbps`));svg.append(circle);}points=[];};
      for(const row of values){const time=Date.parse(row.bucket_start),rate=row[key];if(!Number.isFinite(rate)){flush();previous=null;continue;}if(previous!==null&&time-previous>row.bucket_seconds*1500){flush();}const px=x(time),py=y(rate);points.push({xy:`${px.toFixed(2)},${py.toFixed(2)}`,x:px,y:py,time,rate});previous=time;}
      flush();
    }
    const hit=node('rect',{x:left,y:top,width:width-left-right,height:y(0)-top,fill:'transparent','pointer-events':'all',cursor:'crosshair'});
    const hover=node('g',{visibility:'hidden','pointer-events':'none','aria-hidden':'true'});
    const guide=node('line',{y1:top,y2:y(0),stroke:'#475569','stroke-dasharray':'3 2'});
    const tip=node('g',{'font-size':12,'font-weight':600});
    const date=node('text',{x:9,y:17,fill:'#fff'});
    const down=node('text',{x:9,y:36,fill:'#86efac'});
    const up=node('text',{x:9,y:54,fill:'#93c5fd'});
    tip.append(node('rect',{width:195,height:63,rx:5,fill:'#101827',opacity:.96}),date,down,up);
    hover.append(guide,tip);
    svg.append(hit,hover);
    const stamp=new Intl.DateTimeFormat(undefined,{year:'numeric',month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
    const speed=value=>Number.isFinite(value)?(value/1e6).toLocaleString(undefined,{maximumFractionDigits:3})+' Mbps':'No sample';
    const hide=()=>hover.setAttribute('visibility','hidden');
    function inspect(event){
      const bounds=hit.getBoundingClientRect();
      if(!bounds.width)return hide();
      const fraction=Math.max(0,Math.min(1,(event.clientX-bounds.left)/bounds.width));
      const time=Math.min(range?last-1:last,first+fraction*(last-first));
      const i=times.findLastIndex(t=>t<=time);
      if(i<0||time>=times[i]+values[i].bucket_seconds*1000)return hide();
      const px=x(times[i]);
      guide.setAttribute('x1',px);guide.setAttribute('x2',px);
      tip.setAttribute('transform','translate('+Math.max(2,px+205<width?px+8:px-203)+' '+(top+5)+')');
      date.textContent=stamp.format(times[i]);
      down.textContent='Download  '+speed(values[i].download_bps);
      up.textContent='Upload  '+speed(values[i].upload_bps);
      hover.setAttribute('visibility','visible');
    }
    hit.addEventListener('pointermove',inspect);
    hit.addEventListener('pointerdown',inspect);
    hit.addEventListener('pointerleave',hide);
    hit.addEventListener('pointercancel',hide);
    return svg;
  };
  const host=document.createElement('div');host.className='rf-responsive-chart';host.append(draw(800),draw(320));return host;
}
