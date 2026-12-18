import {referenceElement as el,referenceButton as button} from './reference-layout.js';

const maxBytes=5*1024*1024;
const maxEdge=192;
const formats='image/png,image/jpeg,image/webp';

// Keep the original file local. Only the small, visible pixel grid is submitted.
export async function prepareLogo(file){
  if(!file?.size||file.size>maxBytes)throw Error('Choose a nonempty image up to 5 MB.');
  const bytes=new Uint8Array(await file.slice(0,12).arrayBuffer());
  const starts=(signature,offset=0)=>signature.every((byte,i)=>byte===bytes[i+offset]);
  if(!starts([137,80,78,71,13,10,26,10])&&!starts([255,216,255])&&
     !(starts([82,73,70,70])&&starts([87,69,66,80],8)))throw Error('Choose a PNG, JPEG or WebP image.');
  let bitmap;
  try{
    bitmap=await createImageBitmap(file);
    const scale=Math.min(1,maxEdge/Math.max(bitmap.width,bitmap.height));
    const width=Math.max(1,Math.round(bitmap.width*scale)),height=Math.max(1,Math.round(bitmap.height*scale));
    const canvas=document.createElement('canvas');
    canvas.width=width;canvas.height=height;
    const ctx=canvas.getContext('2d');
    ctx.imageSmoothingQuality='high';
    ctx.drawImage(bitmap,0,0,width,height);
    const pixels=ctx.getImageData(0,0,width,height).data;
    let binary='';
    for(let i=0;i<pixels.length;i+=8192)binary+=String.fromCharCode(...pixels.subarray(i,i+8192));
    return {preview:canvas.toDataURL('image/png'),logo:{width,height,rgba:btoa(binary)}};
  }catch{
    throw Error('Could not read this image. Choose another PNG, JPEG or WebP file.');
  }finally{bitmap?.close();}
}

export function logoPicker(saved,readOnly=false){
  let selected,loading=false,saving=false;
  const input=el('input',{type:'file',accept:formats,'aria-label':'Choose company logo',hidden:true});
  const preview=el('div',{class:'rf-logo-preview'});
  const status=el('small',{class:'rf-field-help',role:'status'});
  const upload=button('Upload logo',()=>input.click());
  const remove=button('Remove logo',()=>{
    selected=saved?null:undefined;
    paint('',saved?'Save to restore the default icon.':'');
  },{variant:'quiet'});
  function sync(){
    input.disabled=upload.disabled=remove.disabled=Boolean(readOnly||loading||saving);
  }
  function paint(source,note=''){
    preview.replaceChildren(source?el('img',{src:source,alt:'Company logo preview'}):el('span',{},'Default'));
    upload.querySelector('span').textContent=source?'Replace logo':'Upload logo';
    remove.hidden=!source;
    status.textContent=note;
    status.classList.toggle('is-error',false);
    sync();
  }
  input.addEventListener('change',async()=>{
    const file=input.files?.[0];
    input.value='';
    if(!file||readOnly||loading||saving)return;
    loading=true;sync();
    status.textContent='Preparing preview…';
    try{
      const {preview,logo}=await prepareLogo(file);
      selected=logo;
      paint(preview,'Save to apply this logo.');
    }catch(error){
      selected=undefined;
      paint(saved,error.message);
      status.classList.toggle('is-error',true);
    }finally{loading=false;sync();}
  });
  paint(saved);
  const element=el('div',{class:'rf-field rf-logo-picker',role:'group','aria-label':'Company logo'},
    el('strong',{},'Company logo'),
    el('div',{class:'rf-logo-controls'},preview,input,upload,remove),
    el('small',{class:'rf-field-help'},'PNG, JPEG or WebP up to 5 MB. A square image works best.'),
    status);
  return {element,
    async save(name,send){
      if(loading)throw Error('Wait for the logo preview before saving.');
      if(saving||readOnly)throw Error('Cannot save these settings right now.');
      saving=true;sync();
      try{return await send(selected===undefined?{name}:{name,logo:selected});}
      finally{saving=false;sync();}
    }
  };
}
