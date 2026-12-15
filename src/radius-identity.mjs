// Only bounded identity metadata belongs in operational RADIUS logs.
export function validRadiusUsername(value) {
 return typeof value==='string'&&value.length>0&&Buffer.byteLength(value,'utf8')<=253&&
  Buffer.from(value,'utf8').toString('utf8')===value&&!/[\u0000-\u001f\u007f-\u009f]/.test(value);
}

export function decodeRadiusUsernameHex(value) {
 if(typeof value!=='string'||!/^(?:[a-f0-9]{2}){1,253}$/i.test(value))return null;
 try{const name=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(Buffer.from(value,'hex'));return name.length&&!/[\u0000-\u001f\u007f]/.test(name)?name:null;}catch{return null;}
}

export function normalizeRadiusMac(value) {
 if(typeof value!=='string'||value.length>253)return null;
 const candidate=value.trim();let hex;
 if(/^[a-f0-9]{12}$/i.test(candidate))hex=candidate;
 else if(/^(?:[a-f0-9]{2}:){5}[a-f0-9]{2}$/i.test(candidate)||/^(?:[a-f0-9]{2}-){5}[a-f0-9]{2}$/i.test(candidate))hex=candidate.replace(/[:-]/g,'');
 else if(/^(?:[a-f0-9]{4}\.){2}[a-f0-9]{4}$/i.test(candidate))hex=candidate.replace(/\./g,'');
 else return null;
 return hex.toUpperCase().match(/.{2}/g).join(':');
}
