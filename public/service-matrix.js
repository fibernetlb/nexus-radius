// Browser-safe editing model. Raw input is retained until an explicit save.
// The server remains the authority for policy validation and wire attributes.
export const SERVICE_GROUPS = Object.freeze([['Unlimited',1120],['Real',1220],['WhatsApp',1320],['FBCache',1420],['GGCache',1520],['Akamai',1620],['Media',1720],['Cache',1820],['Online',1920]].map(Object.freeze));
const groupIds = new Map(SERVICE_GROUPS), knownIds = new Set(SERVICE_GROUPS.map(([,id]) => String(id)));
const families = new Set(['QOS','QOS-FLOW','QOS-QUEUE','QOS-CDN','QOS-CDN-MEMBERS','QOS-INTERNATIONAL','QOS-INTERNATIONAL-MEMBERS']);
const clone = value => structuredClone(value);
const raw = value => value === undefined || value === null ? '' : String(value);
const byteLength = value => new TextEncoder().encode(String(value)).length;
const fail = (message, field) => { throw Object.assign(new Error(message), { field }); };
const imported = row => Boolean(row?.service_settings?.schema === 1 && row.service_settings.base && Array.isArray(row.service_settings.daily_fup));
const canonicalKey = key => groupIds.has(key) ? String(groupIds.get(key)) : String(key);

function rawStage(stage) {
  const result = clone(stage);
  for (const key of ['level','threshold_mb','download_kbps','upload_kbps']) result[key] = raw(stage[key] ?? 0);
  for (const key of ['framed_pool','dns_primary','dns_secondary','address_list']) result[key] = raw(stage[key]);
  result.custom = clone(stage.custom || []);
  return result;
}
export function createDraft(row) {
  const isImported = imported(row), settings = row.service_settings;
  const stages = isImported ? [settings.base, ...settings.daily_fup].map(rawStage) : [
    { kind:'base',level:'0',threshold_mb:'0',download_kbps:raw(row.down_kbps),upload_kbps:raw(row.up_kbps),international_kbps:raw(row.international_kbps),custom:[] },
    { kind:'daily',level:'1',threshold_mb:raw(row.daily_quota_bytes / 1073741824),download_kbps:raw(row.fup_down_kbps),upload_kbps:raw(row.fup_up_kbps),international_kbps:raw(row.fup_international_kbps),custom:[] },
  ];
  return { base:clone(row), imported:isImported, fields:{ name:raw(row.name),price:raw(row.price_cents / 100),currency:raw(row.currency),unit:isImported ? settings.billing.unit === 'days' ? 'day' : settings.billing.unit : 'day',period:raw(isImported ? settings.billing.count : row.cycle_days),mb:raw(isImported ? settings.quota.bytes_per_mb : 1073741824),timezone:raw(isImported ? settings.quota.timezone : row.timezone || 'UTC') },stages };
}

export function getCustomText(stage) { return typeof stage._customText === 'string' ? stage._customText : (stage.custom || []).map(item => raw(item.value)).join('\n'); }
export function setCustomText(stage, text) {
  stage._customText = String(text);
  // Empty separator lines are formatting rather than wire attributes. Every
  // nonempty line, including malformed or unsupported input, stays in the draft.
  stage.custom = stage._customText.split(/\r?\n/).filter(value => value.trim() !== '').map(value => ({name:'Cisco-AVPair',value}));
  return stage;
}
export function groupKey(map, name, id) { return map.has(name) ? name : map.has(String(id)) ? String(id) : name; }
export function parseQos(stage) {
  const result = { groups:new Map(),flows:new Map(),queues:new Map(),categories:new Map() };
  for (const attribute of Array.isArray(stage.custom) ? stage.custom : []) {
    if (attribute?.name !== 'Cisco-AVPair') continue;
    const [family,...tokens] = String(attribute.value || '').split(';');
    const target = family === 'QOS' ? result.groups : family === 'QOS-FLOW' ? result.flows : family === 'QOS-QUEUE' ? result.queues : null;
    if (target) for (const token of tokens) { const at=token.indexOf('='); if(at>0) target.set(token.slice(0,at),token.slice(at+1)); }
    const category = /^QOS-(CDN|INTERNATIONAL)(-MEMBERS)?$/.exec(family);
    if (category) {
      let entry = result.categories.get(category[1]);
      if (!entry) { entry={name:category[1],total:'',members:[]};result.categories.set(category[1],entry); }
      for (const token of tokens) {
        const at=token.indexOf('=');if(at<1)continue;const key=token.slice(0,at),value=token.slice(at+1);
        if (!category[2] && key==='total') entry.total=value;
        else if(category[2] && value==='1' && !entry.members.includes(key))entry.members.push(key);
      }
    }
  }
  return result;
}
function syncCustomText(stage) { stage._customText=(stage.custom || []).map(item=>raw(item.value)).join('\n'); }
export function setQosEntry(stage, family, key, value) {
  if (!families.has(family)) throw new Error('Unsupported QoS attribute family');
  stage.custom ||= [];
  const text=raw(value);let first=null;
  for(let index=0;index<stage.custom.length;index++) {
    const attribute=stage.custom[index];if(attribute.name!=='Cisco-AVPair')continue;
    const parts=String(attribute.value).split(';');if(parts[0]!==family)continue;
    first ||= attribute;
    const at=parts.findIndex((token,i)=>i>0&&token.indexOf('=')>0&&canonicalKey(token.slice(0,token.indexOf('=')))===canonicalKey(key));
    if(at<0)continue;
    if(text==='')parts.splice(at,1);else parts[at]=parts[at].slice(0,parts[at].indexOf('='))+'='+text;
    if(parts.length===1)stage.custom.splice(index,1);else attribute.value=parts.join(';');
    syncCustomText(stage);return stage;
  }
  if(text!=='') {
    if(first)first.value+=';'+key+'='+text;
    else stage.custom.push({name:'Cisco-AVPair',value:family+';'+key+'='+text});
  }
  syncCustomText(stage);return stage;
}
export function removeQosFamilies(stage, remove) {
  const selected=new Set(remove);
  stage.custom=(stage.custom||[]).filter(item=>item.name!=='Cisco-AVPair'||!selected.has(String(item.value).split(';')[0]));
  syncCustomText(stage);return stage;
}
export function pendingGroups(stage) { return Array.isArray(stage?.editor_profile_settings?.groups) ? stage.editor_profile_settings.groups : []; }
export function addPendingGroup(draft, { id, name, speed_kbps }) {
  if (!draft.imported) throw new Error('Pending groups require a grouped service');
  const group = { id, name, speed_kbps:raw(speed_kbps), flow_kbps:'', queue:'' };
  normalizePendingSettings({ groups:[group] }, 0);
  group.name = name.trim();
  for (const stage of draft.stages) {
    const existing = pendingGroups(stage);
    if (existing.length >= 32) throw new Error('A profile may contain at most 32 pending groups');
    if (existing.some(item => String(item.id).toLowerCase() === id.toLowerCase() || String(item.name).trim().toLowerCase() === name.trim().toLowerCase())) throw new Error('A pending group with this ID or name already exists in a profile');
  }
  for (const stage of draft.stages) {
    stage.editor_profile_settings = { groups:[...pendingGroups(stage), clone(group)] };
  }
  return group;
}
export function removePendingGroup(draft, id) {
  if (!draft.imported) throw new Error('Pending groups require a grouped service');
  for (const stage of draft.stages) {
    const groups = pendingGroups(stage).filter(group => group.id !== id);
    if (groups.length) stage.editor_profile_settings = { groups };
    else delete stage.editor_profile_settings;
  }
  return draft;
}
export function setPendingGroup(stage, id, key, value) {
  if (!['name','speed_kbps','flow_kbps','queue'].includes(key)) throw new Error('Unsupported pending group setting');
  const group = pendingGroups(stage).find(item => item.id === id);
  if (!group) throw new Error('Choose an existing pending group');
  group[key] = value;
  return stage;
}
export function addFup(draft) {
  if(!draft.imported)throw new Error('Manual services use one FUP profile');
  if(draft.stages.length>=33)throw new Error('A service may contain at most 32 FUP profiles');
  const occupied=new Set(draft.stages.slice(1).map(stage=>Number(stage.level)));
  let next=Math.max(0,...occupied)+1;
  if(next>1000){next=1;while(occupied.has(next))next++;}
  if(next>1000)throw new Error('No FUP level number is available');
  const stage=clone(draft.stages.at(-1)||draft.stages[0]);
  delete stage.source_id;delete stage.local;stage.kind='daily';stage.level=String(next);stage.threshold_mb='';
  draft.stages.push(stage);return stage;
}
export function removeFup(draft, index) {
  if(!draft.imported||!Number.isInteger(index)||index<1||index>=draft.stages.length)throw new Error('Choose an existing daily FUP profile');
  return draft.stages.splice(index,1)[0];
}

function numeric(value, label, field, {min=0,max=Number.MAX_SAFE_INTEGER,integer=false,optional=false}={}) {
  const text=raw(value);
  if(optional&&text.trim()==='')return null;
  if(text.trim()==='')fail(`Enter ${label.toLowerCase()}.`,field);
  if(!(integer?/^\d+$/:/^\d+(?:\.\d+)?$/).test(text)||!Number.isFinite(Number(text)))fail(`${label} must be ${integer?'a whole number':'a valid number'}.`,field);
  const result=Number(text);
  if(integer&&!Number.isSafeInteger(result))fail(`${label} is too large.`,field);
  if(result<min||result>max)fail(min===Number.MIN_VALUE?`${label} must be a positive value within the supported range.`:`${label} must be between ${min} and ${max}.`,field);
  return result;
}
function printable(value,label,field,max,empty=false) {
  if(typeof value!=='string'||(!empty&&!value.trim())||byteLength(value)>max||/[\u0000-\u001f\u007f]/.test(value)||/[%$]\{/.test(value))fail(`${label} must be printable text of up to ${max} bytes.`,field);
  return value;
}
function normalizePendingSettings(value, index) {
  if (value === undefined) return undefined;
  const prefix = `stages.${index}.pending`, reserved = new Set([...SERVICE_GROUPS.map(([name]) => name), 'CDN', 'International', 'Billing and validity', 'Daily quota', 'Base profile', 'Manage FUP profiles', 'Grouped profiles'].map(name => name.toLowerCase()));
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => key !== 'groups') || !Array.isArray(value.groups) || value.groups.length > 32) fail('A profile supports up to 32 pending groups.', prefix);
  const ids = new Set(), names = new Set();
  const groups = value.groups.map((group, at) => {
    const field = `${prefix}.${typeof group?.id === 'string' ? group.id : at}`;
    if (!group || typeof group !== 'object' || Array.isArray(group) || Object.keys(group).some(key => !['id','name','speed_kbps','flow_kbps','queue'].includes(key))) fail('Unsupported pending group setting.', field);
    if (typeof group.id !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(group.id) || ids.has(group.id.toLowerCase())) fail('Pending group IDs must be unique safe local identifiers.', `${field}.id`);
    const name = printable(group.name, 'Pending group name', `${field}.name`, 120).trim(), normalized = name.toLowerCase();
    if (reserved.has(normalized) || /^fup profile \d+$/i.test(name) || names.has(normalized)) fail('Use a unique pending group name that is different from registered groups, shared categories and settings tabs.', `${field}.name`);
    ids.add(group.id.toLowerCase()); names.add(normalized);
    const speed_kbps = numeric(group.speed_kbps, 'Pending group speed', `${field}.speed_kbps`, {min:0,max:1000000,integer:true});
    if (speed_kbps > 0 && speed_kbps < 64) fail('Pending group speed must be zero or at least 64 Kbit/s.', `${field}.speed_kbps`);
    const flow_kbps = numeric(group.flow_kbps, 'Pending group flow cap', `${field}.flow_kbps`, {min:64,max:1000000,integer:true,optional:true});
    if (flow_kbps !== null && speed_kbps > 0 && flow_kbps > speed_kbps) fail('Pending group flow cap exceeds its group speed.', `${field}.flow_kbps`);
    const queue = group.queue ?? '';
    if (!['','fq_codel','cake'].includes(queue)) fail('Choose NAS default, fq_codel or cake for the pending group queue.', `${field}.queue`);
    return {id:group.id,name,speed_kbps,flow_kbps,queue};
  });
  return groups.length ? {groups} : undefined;
}
function ipv4(value) { return /^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(value)&&value.split('.').every(part=>Number(part)<=255); }
function validateCustom(stage, index) {
  const field=`stages.${index}.custom`,groups=new Map(),flows=new Map(),seen=new Map();
  if(!Array.isArray(stage.custom)||!stage.custom.length||stage.custom.length>63)fail('Enter the complete ordered Cisco attributes for this profile.',field);
  for(const attribute of stage.custom) {
    if(attribute?.name!=='Cisco-AVPair')fail('Only Cisco AVPair entries are editable in the custom attribute list.',field);
    const value=printable(attribute.value,'Cisco attribute',field,247),[family,...tokens]=value.split(';');
    if(!families.has(family)||!tokens.length)fail('An ordered Cisco attribute has an unsupported or incomplete family.',field);
    const familySeen=seen.get(family)||new Set();seen.set(family,familySeen);
    for(const token of tokens) {
      const match=/^([A-Za-z][A-Za-z0-9_]*|\d+)=([^=;]+)$/.exec(token);
      if(!match)fail('An ordered Cisco attribute contains an incomplete entry.',field);
      const [,key,text]=match,canonical=canonicalKey(key);
      if(familySeen.has(canonical))fail('An ordered Cisco attribute repeats a group or category setting.',field);familySeen.add(canonical);
      if(family==='QOS-CDN'||family==='QOS-INTERNATIONAL') {
        if(key!=='total')fail('Shared categories accept a total rate.',field);
        const rate=/^(\d+)k$/.exec(text);if(!rate)fail('Shared category rates must use integer Kbit/s with suffix k.',field);
        numeric(rate[1],'Shared category rate',field,{min:64,max:1000000,integer:true});continue;
      }
      if(!knownIds.has(canonical))fail('A Cisco attribute references an unsupported traffic group.',field);
      if(family.endsWith('-MEMBERS')){if(text!=='0'&&text!=='1')fail('Category membership must be 0 or 1.',field);continue;}
      if(family==='QOS-QUEUE'){if(!['fq_codel','cake'].includes(text))fail('Choose fq_codel or cake for the queue.',field);continue;}
      const rate=/^(\d+)k$/.exec(text);if(!rate)fail('Group and flow rates must use integer Kbit/s with suffix k.',field);
      const amount=numeric(rate[1],'Traffic group rate',field,{min:family==='QOS'&&canonical==='1120'?0:64,max:1000000,integer:true});
      if(amount>0&&amount<64)fail('Traffic group rates must be at least 64 Kbit/s.',field);
      (family==='QOS'?groups:flows).set(canonical,amount);
    }
  }
  if([...knownIds].some(id=>!groups.has(id)))fail('The profile must include all nine traffic group rates.',field);
  for(const [id,amount]of flows)if(!groups.has(id)||(groups.get(id)>0&&amount>groups.get(id)))fail('A flow limit exceeds its traffic group rate.',field);
  for(const family of ['QOS-CDN','QOS-INTERNATIONAL'])if(seen.has(family+'-MEMBERS')&&!seen.has(family))fail('Category members need their shared rate.',field);
  const overhead=20+66+255+6+6+6+18;
  if(overhead+byteLength(`0k/${stage.download_kbps}k`)+8+stage.custom.reduce((sum,item)=>sum+byteLength(item.value)+8,0)>4096)fail('The profile attributes exceed the supported RADIUS packet size.',field);
}
function importedStagePayload(draft, stage, index, mb) {
  const prefix=`stages.${index}.`,base=index===0;
  const { _customText,international_kbps,...retained }=stage;
  const result=clone(retained);
  result.kind=base?'base':'daily';
  result.level=numeric(stage.level,base?'Base level':'FUP level',prefix+'level',{min:base?0:1,max:base?0:1000,integer:true});
  result.threshold_mb=numeric(stage.threshold_mb,base?'Base threshold':'Daily threshold',prefix+'threshold_mb',{min:base?0:Number.MIN_VALUE,max:base?0:Number.MAX_SAFE_INTEGER/mb});
  if(!Number.isSafeInteger(result.threshold_mb*mb))fail('The threshold cannot be represented exactly in bytes.',prefix+'threshold_mb');
  result.download_kbps=numeric(stage.download_kbps,'Download rate',prefix+'download_kbps',{min:64,max:1000000,integer:true});
  result.upload_kbps=numeric(stage.upload_kbps,'Upload rate',prefix+'upload_kbps',{min:0,max:0,integer:true});
  for(const [key,label,max]of [['framed_pool','Address pool',253],['dns_primary','Primary DNS',80],['dns_secondary','Secondary DNS',80],['address_list','Address list',247]]) {
    result[key]=printable(raw(stage[key]),label,prefix+key,max,true);
    if(key.startsWith('dns_')&&result[key]&&!ipv4(result[key]))fail(`${label} must be an IPv4 address.`,prefix+key);
  }
  validateCustom(stage,index);result.custom=clone(stage.custom);
  const pending = normalizePendingSettings(stage.editor_profile_settings, index);
  if (pending) result.editor_profile_settings = pending;
  else {
    const before = base ? draft.base.service_settings.base : draft.base.service_settings.daily_fup.find(item => stage.source_id !== undefined && item.source_id === stage.source_id);
    // A full draft must explicitly clear saved metadata; omitted patch fields
    // intentionally retain their values on the server's partial-edit route.
    if (Object.hasOwn(before || {}, 'editor_profile_settings') || (!base && !before && pendingGroups(draft.stages[0]).length)) result.editor_profile_settings = { groups:[] };
    else delete result.editor_profile_settings;
  }
  if(1+result.custom.length+['framed_pool','dns_primary','dns_secondary','address_list'].filter(key=>result[key]).length>64)fail('The profile contains too many RADIUS reply attributes.',prefix+'custom');
  return result;
}
export function buildPayload(draft) {
  const f=draft.fields,b=draft.base;
  const name=printable(f.name,'Service name','fields.name',160).trim();
  if(!/^[A-Za-z]{3}$/.test(f.currency))fail('Enter a three letter currency code.','fields.currency');
  if(!/^\d+(?:\.\d{1,2})?$/.test(f.price))fail('Enter a price with up to two decimal places.','fields.price');
  const price=numeric(f.price,'Price','fields.price',{min:0,max:10000000});
  const payload={name,price_cents:Math.round(price*100),currency:f.currency.toUpperCase(),edit_revision:b.edit_revision??0};
  if(!draft.imported) {
    if(f.unit!=='day')fail('Manual services use a period in days.','fields.unit');
    if(draft.stages.length!==2)fail('Manual services use one base and one FUP profile.','stages');
    const base=draft.stages[0],fup=draft.stages[1];
    const quota=numeric(fup.threshold_mb,'Daily allowance','stages.1.threshold_mb',{min:0,max:100000})*1073741824;
    if(!Number.isSafeInteger(quota))fail('The allowance cannot be represented exactly in bytes.','stages.1.threshold_mb');
    Object.assign(payload,{cycle_days:numeric(f.period,'Service period','fields.period',{min:1,max:366,integer:true}),daily_quota_bytes:quota,down_kbps:numeric(base.download_kbps,'Download rate','stages.0.download_kbps',{min:1,max:100000000,integer:true}),up_kbps:numeric(base.upload_kbps,'Upload rate','stages.0.upload_kbps',{min:1,max:100000000,integer:true}),fup_down_kbps:numeric(fup.download_kbps,'FUP download','stages.1.download_kbps',{min:1,max:100000000,integer:true}),fup_up_kbps:numeric(fup.upload_kbps,'FUP upload','stages.1.upload_kbps',{min:1,max:100000000,integer:true}),international_kbps:numeric(base.international_kbps,'International rate','stages.0.international_kbps',{min:64,max:1000000,integer:true,optional:true}),fup_international_kbps:numeric(fup.international_kbps,'FUP international rate','stages.1.international_kbps',{min:64,max:1000000,integer:true,optional:true})});
    if(payload.fup_down_kbps>payload.down_kbps)fail('FUP download cannot exceed the base download rate.','stages.1.download_kbps');
    if(payload.fup_up_kbps>payload.up_kbps)fail('FUP upload cannot exceed the base upload rate.','stages.1.upload_kbps');
    if((payload.fup_international_kbps??payload.fup_down_kbps)>(payload.international_kbps??payload.down_kbps))fail('FUP international speed cannot exceed the base international speed.','stages.1.international_kbps');
    return payload;
  }
  if(!['day','month'].includes(f.unit))fail('Choose days or calendar months.','fields.unit');
  const count=numeric(f.period,'Service period','fields.period',{min:1,max:f.unit==='month'?120:3660,integer:true});
  const mb=Number(f.mb);if(![1000000,1048576].includes(mb))fail('Choose a supported MB definition.','fields.mb');
  try { if(!f.timezone.trim())throw new Error();new Intl.DateTimeFormat('en-CA',{timeZone:f.timezone}).format(); } catch { fail('Enter a valid daily reset timezone.','fields.timezone'); }
  if(!Array.isArray(draft.stages)||draft.stages.length<1||draft.stages.length>33)fail('A service supports up to 32 daily FUP profiles.','stages');
  const settings=clone(b.service_settings);
  settings.billing.unit=f.unit;settings.billing.count=count;
  settings.quota.bytes_per_mb=mb;settings.quota.timezone=f.timezone;
  settings.base=importedStagePayload(draft,draft.stages[0],0,mb);
  settings.daily_fup=draft.stages.slice(1).map((stage,index)=>importedStagePayload(draft,stage,index+1,mb));
  const occupied=new Set(),levels=new Set(),ordered=settings.daily_fup.map((stage,index)=>({stage,index:index+1})).sort((a,b)=>a.stage.threshold_mb-b.stage.threshold_mb);
  const known=new Set(b.service_settings.daily_fup.map(stage=>stage.source_id));
  if(settings.base.source_id!==b.service_settings.base.source_id)fail('The base profile identity cannot be changed.','stages.0');
  for(let at=0;at<ordered.length;at++) {
    const {stage,index}=ordered[at];
    if(stage.source_id!==undefined&&(!known.has(stage.source_id)||occupied.has(stage.source_id)))fail('The FUP profile identity is invalid.',`stages.${index}`);
    occupied.add(stage.source_id);
    if(levels.has(stage.level)||(at&&ordered[at-1].stage.level>=stage.level))fail('FUP levels must be unique and increase with their thresholds.',`stages.${index}.level`);
    if(at&&ordered[at-1].stage.threshold_mb>=stage.threshold_mb)fail('FUP thresholds must be unique and increase.',`stages.${index}.threshold_mb`);
    levels.add(stage.level);
  }
  payload.service_settings=settings;return payload;
}
