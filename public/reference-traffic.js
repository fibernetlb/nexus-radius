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
