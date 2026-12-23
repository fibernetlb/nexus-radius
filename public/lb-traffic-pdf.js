// Simple vector PDF using the same data snapshot as the Excel download.
// All streams are ASCII so string lengths equal PDF byte offsets.
function encodePages(pages,brand,identityImage){
  const objects=['<< /Type /Catalog /Pages 2 0 R >>','',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>'];
  if(brand){
    const hex=Array.from(brand.bytes,b=>b.toString(16).padStart(2,'0')).join('')+'>';
    objects.push('<< /Type /XObject /Subtype /Image /Width 1440 /Height 192 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter [/ASCIIHexDecode /DCTDecode] /Length '+hex.length+' >>\nstream\n'+hex+'\nendstream');
  }
  if(identityImage){
    objects.push('<< /Type /XObject /Subtype /Image /Width 2124 /Height 224 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter [/ASCIIHexDecode /DCTDecode] /Length '+identityImage.length+' >>\nstream\n'+identityImage+'\nendstream');
  }
  const kids=[];
  for(const content of pages){
    kids.push((objects.length+1)+' 0 R');
    objects.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << '+(brand?'/XObject << /Brand 5 0 R '+(identityImage?'/Identity 6 0 R ':'')+'>> ':'')+'/Font << /F1 3 0 R /F2 4 0 R >> >> /Contents '+(objects.length+2)+' 0 R >>');
    objects.push('<< /Length '+content.length+' >>\nstream\n'+content+'endstream');
  }
  objects[1]='<< /Type /Pages /Count '+kids.length+' /Kids ['+kids.join(' ')+'] >>';
  let file='%PDF-1.4\n',xref='0000000000 65535 f \n';
  objects.forEach((obj,i)=>{
    xref+=String(file.length).padStart(10,'0')+' 00000 n \n';
    file+=(i+1)+' 0 obj\n'+obj+'\nendobj\n';
  });
  const size=objects.length+1;
  return new TextEncoder().encode(file+'xref\n0 '+size+'\n'+xref+'trailer\n<< /Size '+size+' /Root 1 0 R >>\nstartxref\n'+file.length+'\n%%EOF\n');
}

const ink='0.12 0.15 0.20',muted='0.31 0.37 0.44',light='0.95 0.96 0.98';
const colors=[ink,'0.04 0.59 0.48','1 0.47 0.06','0.28 0.49 0.92'];
const number=n=>n==null?'-':n>0&&n<0.001?'<0.001':String(+n.toFixed(3));
const safe=s=>String(s).replace(/[^\x20-\x7e]+/gu,v=>encodeURIComponent(v)).replace(/[()\\]/g,'\\$&');

export function trafficPdf(sheet,matches,brand){
  const rows=sheet.rows.slice(1,sheet.trafficDays+1),head=sheet.rows[0];
  const range=rows[0][0]+' to '+rows.at(-1)[0],pages=[];
  const labels=head.slice(1,-3).map(x=>x.startsWith('Unsplit')?'Unsplit':x.replace(' (GB)',''));
  const identity=sheet.identity||[['Username',rows[0].at(-1)]];
  let identityImage;
  // Browser typography preserves Arabic and other names outside the built-in PDF font.
  if(brand&&typeof document!=='undefined'&&identity.some(([,v])=>/[^\x20-\x7e]/.test(v))){
    const canvas=document.createElement('canvas');
    canvas.width=2124;canvas.height=224;
    const ctx=canvas.getContext('2d');
    ctx.fillStyle='#f2f5fa';ctx.fillRect(0,0,2124,224);
    ctx.fillStyle='#192434';ctx.textAlign='left';
    identity.forEach(([label,value],i)=>{
      ctx.font='bold 34px Arial';ctx.fillText(label,28,40+i*48);
      ctx.font='36px Arial';ctx.fillText(value,380,40+i*48,1700);
    });
    identityImage=Array.from(atob(canvas.toDataURL('image/jpeg',0.97).split(',')[1]),c=>c.charCodeAt(0).toString(16).padStart(2,'0')).join('')+'>';
  }
  let y;
  function draw(op){pages[pages.length-1]+=op+'\n';}
  function rect(x,top,w,h,color){
    draw(color+' rg '+[x,842-top-h,w,h].map(v=>v.toFixed(4)).join(' ')+' re f');
  }
  function text(x,top,s,size=9,bold=false,color=ink){
    draw('BT /F'+(bold?2:1)+' '+size+' Tf '+color+' rg '+x+' '+(842-top)+' Td ('+safe(s)+') Tj ET');
  }
  function page(){
    pages.push('');
    if(brand)draw('q 270 0 0 36 293 778 cm /Brand Do Q');
    rect(32,28,4,36,colors[2]);
    text(46,40,'LB DETECTION     /     DAILY TRAFFIC',9,true,muted);
    text(46,61,range,16,true);
    y=74;
    if(identityImage){
      draw('q 531 0 0 56 32 712 cm /Identity Do Q');
      y+=56;
    }else{
      for(const [label,value] of identity){
        const lines=String(value).match(/.{1,70}/g)||['-'];
        rect(32,y,531,14*lines.length,light);
        text(39,y+10,label,8.5,true,muted);
        for(const line of lines){text(127,y+10,line,9,true);y+=14;}
      }
    }
    if(sheet.rule){
      rect(32,y,531,19,'1 0.95 0.89');
      sheet.rule.forEach(([label,value],i)=>{
        const x=[39,117,204,317][i];
        text(x,y+12,label,8,true,muted);
        text(x+[43,47,75,82][i],y+12,value,value.length>32?7:8.5,true);
      });
      y+=19;
    }
    rect(32,801,531,1,light);
    text(32,818,'Daily traffic in decimal GB     /     A dash means no reading',8,false,muted);
    text(514,818,'Page '+pages.length,8,true,muted);
    y+=8;
  }
  function line(cells,header=false,index=0){
    const width=(531-104)/(cells.length-1);
    if(header||index%2===0)rect(32,y,531,18,header?ink:light);
    cells.forEach((v,i)=>text(i?143+(i-1)*width:39,y+12,v,8.5,header||i===0,header?'1 1 1':ink));
    y+=18;
  }
  page();
  text(32,y+12,'Selected range',12,true);y+=22;
  line(['Statistic',...labels],true);
  sheet.rows.slice(-4).forEach(([name,...values],i)=>line([name,...values.map(number)],false,i));
  text(32,y+14,'Only recorded days count for each column. Zero readings are included.',8.5,false,muted);
  if(labels.length>4)text(32,y+26,'Unsplit includes older free and bypass traffic recorded together.',8.5,false,muted);
  y+=labels.length>4?43:31;
  function datesHeader(){
    text(32,y+11,'Maximum and minimum dates',12,true);y+=20;
    rect(32,y,531,18,ink);
    ['Traffic','Statistic','GB','Matching dates'].forEach((s,i)=>text([39,112,181,250][i],y+12,s,8.5,true,'1 1 1'));
    y+=18;
  }
  datesHeader();
  if(!matches.length){text(39,y+13,'No recorded values in this period.');y+=18;}
  matches.forEach(({label,name,value,dates},index)=>{
    for(let i=0;i<dates.length;i+=6){
      if(y+17>790){page();datesHeader();}
      if(index%2===0)rect(32,y,531,17,light);
      [label.startsWith('Unsplit')?'Unsplit':label,name,number(value/1e9),dates.slice(i,i+6).join('   ')].forEach((s,j)=>
        text([39,112,181,250][j],y+12,s,8.4,j===0));
      y+=17;
    }
  });
  y+=16;
  for(let offset=0;offset<rows.length;){
    if(y+208+18*Math.min(7,rows.length-offset)>790)page();
    const days=rows.slice(offset,offset+Math.min(28,Math.floor((790-y-208)/18)));
    offset+=days.length;
    text(32,y+11,'Daily traffic',12,true);
    text(418,y+11,days[0][0]+' to '+days.at(-1)[0],9,true,muted);
    labels.slice(0,4).forEach((s,i)=>{
      rect(34+i*92,y+23,8,8,colors[i]);text(47+i*92,y+30,s,9,true);
    });
    const top=Math.max(0.001,...days.flatMap(r=>r.slice(1,5).map(n=>n??0)));
    const step=472/days.length,bar=Math.min(15,step/5);
    for(let i=0;i<=4;i++){
      const baseline=y+162-i*29;
      rect(88,baseline,472,0.6,'0.85 0.88 0.9');
      text(33,baseline+3,number(top*i/4),8,false,muted);
    }
    days.forEach((r,i)=>{
      const mid=88+(i+0.5)*step;
      r.slice(1,5).forEach((n,j)=>{
        const h=116*n/top;
        if(h>0)rect(mid+(j-2)*bar,y+162-h,bar*0.86,h,colors[j]);
      });
      if(i%Math.ceil(days.length/14)===0)text(mid-10,y+175,r[0].slice(5),7.5,false,muted);
    });
    y+=190;
    line(['Day',...labels,head.at(-3).replace(' (GB)',''),'Case %'],true);
    days.forEach((r,i)=>line([r[0],...r.slice(1,-2).map(number),r.at(-2)==null?'-':number(r.at(-2)*100)+'%'],false,i));
  }
  return encodePages(pages,brand,identityImage);
}
