import {crc32,deflateSync} from 'node:zlib';

export const DEFAULT_DASHBOARD_NAME='Nexus RADIUS';

export function validDashboardName(value){
  return typeof value==='string'&&value.length<=64&&/[^\s\p{Cf}]/u.test(value)&&
    !/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/u.test(value);
}

function pngChunk(type,data){
  const chunk=Buffer.alloc(data.length+12);
  chunk.writeUInt32BE(data.length);
  chunk.write(type,4,'ascii');
  data.copy(chunk,8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4,-4)),chunk.length-4);
  return chunk;
}

// The browser sends only a bounded pixel grid. Build a static RGBA PNG here
// so original files, metadata and external references never reach the login page.
export function encodeDashboardLogo(value){
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length!==3)return null;
  const {width,height,rgba}=value;
  if(![width,height].every(n=>Number.isInteger(n)&&n>0&&n<=192))return null;
  const stride=width*4;
  if(typeof rgba!=='string'||rgba.length!==4*Math.ceil(stride*height/3))return null;
  const pixels=Buffer.from(rgba,'base64');
  if(pixels.length!==stride*height||pixels.toString('base64')!==rgba)return null;
  const header=Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height,4);
  header[8]=8;
  header[9]=6;
  const scanlines=Buffer.alloc((stride+1)*height);
  for(let y=0;y<height;y++)pixels.copy(scanlines,y*(stride+1)+1,y*stride,(y+1)*stride);
  const png=Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),pngChunk('IHDR',header),
    pngChunk('IDAT',deflateSync(scanlines)),pngChunk('IEND',Buffer.alloc(0))]);
  return 'data:image/png;base64,'+png.toString('base64');
}

// Read only the public label and logo, including on signed-out visits.
export function dashboardHtml(db,html){
  const row=db.prepare('SELECT payload_json FROM reference_settings WHERE section=?').get('dashboard-name');
  if(!row)return html;
  let name,logo;
  try{({name,logo}=JSON.parse(row.payload_json));}catch{return html;}
  if(!validDashboardName(name))return html;
  if(typeof logo==='string'&&logo.length<=200000&&/^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]+={0,2}$/.test(logo)){
    html=html.replace('data-dashboard-logo=""',()=>'data-dashboard-logo="'+logo+'"');
  }
  const safe=name.replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  return html.replaceAll(DEFAULT_DASHBOARD_NAME,()=>safe);
}
