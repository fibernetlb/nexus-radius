// Provision existing PPP subscribers only. The directory is the authority for
// all three identity fields. Never include existing secrets in a workbook.
const sheetName='Nexus PPP';
const headers=['PPP username','New PPP password','Client ID','Revision'];
const limit=10000;
const formatError='Use the Nexus PPP template with its original sheet and four column headings.';
const tooMany='Use at most 10,000 subscribers per workbook.';
const printable=value=>typeof value==='string'&&value.trim().length>0&&!/[\u0000-\u001f\u007f\uD800-\uDFFF]/u.test(value);

function directory(subscribers){
  const error='The subscriber list could not be verified. Refresh the page and try again.';
  if(!Array.isArray(subscribers))throw Error(error);
  const ids=new Map(),names=new Set();
  for(const user of subscribers){
    if(!printable(user?.id)||user.id.length>128||ids.has(user.id)||
      !printable(user.username)||user.username.length>128||names.has(user.username)||
      !Number.isSafeInteger(user.revision)||user.revision<0)throw Error(error);
    names.add(user.username);
    ids.set(user.id,user);
  }
  return ids;
}

export function pppTemplate(subscribers){
  if(subscribers?.length>limit)throw Error(tooMany);
  const approved=directory(subscribers);
  const rows=[headers.slice()];
  for(const {id,username,revision} of approved.values())rows.push([username,'',id,String(revision)]);
  return [{name:sheetName,rows,widths:[28,38,40,16],readOnly:[0,2,3],unlocked:[1]}];
}

// Use readXlsx(bytes,{textOnly:true}) before calling this function. A numeric
// cell may already have lost significant characters during Excel conversion.
export function parsePppTemplate(sheets,subscribers){
  const sheet=Array.isArray(sheets)&&sheets.length===1?sheets[0]:null;
  const data=sheet?.rows,head=data?.[0];
  if(Array.isArray(head)&&head.includes('Username')&&head.includes('Password')){
    if(data.length>limit+1)throw Error(tooMany);
    if(new Set(head).size!==head.length||head.some(h=>headers.includes(h)))throw Error(formatError);
    const u=head.indexOf('Username'),p=head.indexOf('Password');
    const accounts=new Map([...directory(subscribers).values()].map(a=>[a.username,a]));
    const unmatched=[],mapped=[headers];
    for(let i=1;i<data.length;i++){
      const name=data[i]?.[u]??'',secret=data[i]?.[p]??'';
      if(!name&&!secret){mapped.push(['','','','']);continue;}
      const account=accounts.get(name);
      if(!account&&printable(name)&&name.length<=128){
        unmatched.push({row:i+1,username:name});
        mapped.push(['','','','']);continue;
      }
      mapped.push([name,secret,account?.id??'',String(account?.revision??'')]);
    }
    const result=parsePppTemplate([{name:sheetName,rows:mapped}],subscribers);
    result.skipped-=data.slice(1).filter(r=>!r?.[u]&&!r?.[p]).length;
    return {...result,unmatched};
  }
  if(sheet?.name!==sheetName||!Array.isArray(data)||!Array.isArray(head)||
    head.length!==headers.length||headers.some((label,i)=>head[i]!==label))throw Error(formatError);
  if(data.length>limit+1)throw Error(tooMany);
  const approved=directory(subscribers);
  const rows=[],issues=[],ids=new Map(),names=new Map();
  let skipped=0;
  // Check both occurrences before accepting either one, even if one is blank.
  for(let index=1;index<data.length;index++){
    const record=data[index];
    if(!Array.isArray(record))continue;
    const [name,,id]=record;
    if(name)names.set(name,(names.get(name)??0)+1);
    if(id)ids.set(id,(ids.get(id)??0)+1);
  }
  for(let index=1;index<data.length;index++){
    const record=data[index];
    const issue=message=>issues.push({row:index+1,message});
    if(!Array.isArray(record)||record.length!==headers.length||headers.some((_,col)=>typeof record[col]!=='string')){
      issue('Keep all four columns and enter values as text.');
      continue;
    }
    const [name,password,id,revision]=record;
    if(password===''){skipped++;continue;}
    const account=approved.get(id);
    if(ids.get(id)>1||names.get(name)>1){
      issue('Duplicate subscriber. Keep just one row for each account.');
    }else if(!account||account.username!==name||String(account.revision)!==revision){
      issue('Subscriber or revision mismatch. Download a fresh template.');
    }else if(!printable(password)||password.length>256){
      issue('Use 1–256 printable characters, including at least one non-space character.');
    }else{
      rows.push({id:account.id,expected_username:account.username,revision:account.revision,password});
    }
  }
  return {rows,issues,skipped};
}
