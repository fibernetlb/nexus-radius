export function parseSubscriberCsv(source) {
  if(typeof source!=='string'||new TextEncoder().encode(source).length>1048576)throw Error('Use a CSV file smaller than1 MiB');
  const rows=[];let row=[],value='',quoted=false,closed=false;
  function field(){row.push(value);value='';closed=false;}
  function record(){field();if(row.some(v=>v!==''))rows.push(row);row=[];if(rows.length>101)throw Error('Use at most100 subscriber rows');}
  for(let i=0;i<source.length;i++){
    const c=source[i];
    if(quoted){if(c==='"'&&source[i+1]==='"'){value+='"';i++;}else if(c==='"'){quoted=false;closed=true;}else value+=c;continue;}
    if(c==='"'){if(value||closed)throw Error('A quoted field must start immediately after a comma');quoted=true;}
    else if(c===',')field();
    else if(c==='\r'||c==='\n'){if(c==='\r'&&source[i+1]==='\n')i++;record();}
    else if(closed){if(c!==' '&&c!=='\t')throw Error('Unexpected text after a closing quote');}
    else value+=c;
  }
  if(quoted)throw Error('A quoted field is missing its closing quote');
  if(value||row.length||closed)record();
  if(rows.length<2)throw Error('Include a header and at least one subscriber row');
  const headers=rows.shift().map((v,i)=>v.replace(i===0?/^\ufeff/:/^$/, '').trim());
  if(headers.length>40||headers.some(h=>!/^[a-z][a-z0-9_]{0,63}$/.test(h))||new Set(headers).size!==headers.length)throw Error('Use distinct field names in the header');
  const numeric=new Set(['revision','own_price_cents','invoice_due_days','latitude','longitude']);
  return rows.map((values,index)=>{
    if(values.length!==headers.length)throw Error(`Row${index+2} has${values.length} columns; expected${headers.length}`);
    return Object.fromEntries(headers.flatMap((name,i)=>{
      let value=values[i];
      if(numeric.has(name)){if(value==='')return[];value=Number(value);if(!Number.isFinite(value))throw Error(`Row${index+2}: ${name} must be a number`);}
      if(name==='own_price'){if(!['true','false','1','0'].includes(value))throw Error(`Row${index+2}: own_price must be true or false`);value=value==='true'||value==='1';}
      if(['reseller_id','customer_id'].includes(name)&&value==='')value=null;
      return[[name,value]];
    }));
  });
}

export function csvCell(value) {
  const source=String(value??'');
  const safe=/^[\s\u0000-\u001f]*[=+@-]/.test(source)?"'"+source:source;
  return '"'+safe.replace(/"/g,'""')+'"';
}
