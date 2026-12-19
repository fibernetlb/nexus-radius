// The Users gauge is independent of the enforced allowance and current FUP stage.
const validLevel=value=>Number.isInteger(value)&&value>=1&&value<=1000;
const validBytes=value=>Number.isSafeInteger(value)&&value>0;

function configuredLevel(db){
  const row=db.prepare("SELECT payload_json FROM reference_settings WHERE section='daily-quota-fup'").get();
  if(!row)return 0;
  let level;
  try{level=JSON.parse(row.payload_json)?.level;}catch{return 0;}
  return validLevel(level)?level:0;
}

function planSettings(json){
  // Only a native plan without stored stage settings gets an implicit level 1.
  if(json==null)return null;
  try{return JSON.parse(json)??{};}catch{return {};}
}

function stages(bytes,settings){
  if(!validBytes(bytes))return [];
  if(settings==null)return [{level:1,threshold_bytes:bytes}];
  if(!Array.isArray(settings.daily_fup))return [];
  return settings.daily_fup.filter(stage=>validLevel(stage?.level)&&validBytes(stage.threshold_bytes));
}

export function availableFupLevels(db){
  // Standalone settings can run without the plan schema. Inspect a zero-row
  // SELECT because the production connection restricts schema PRAGMAs.
  if(!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='plans'").get())return [];
  const columns=new Set(db.prepare('SELECT * FROM plans LIMIT 0').columns().map(c=>c.name));
  if(!columns.has('daily_quota_bytes'))return [];
  const query=columns.has('service_settings_json')
    ?'SELECT daily_quota_bytes,service_settings_json FROM plans'
    :'SELECT daily_quota_bytes FROM plans';
  const levels=new Set();
  for(const plan of db.prepare(query).iterate()){
    const settings=planSettings(plan.service_settings_json);
    for(const stage of stages(plan.daily_quota_bytes,settings))levels.add(stage.level);
  }
  return [...levels].sort((a,b)=>a-b);
}

export function availableFupLevelsByPlan(db){
  if(!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='plans'").get())return new Map();
  const columns=new Set(db.prepare('SELECT * FROM plans LIMIT 0').columns().map(c=>c.name));
  if(!columns.has('id')||!columns.has('daily_quota_bytes'))return new Map();
  const query=columns.has('service_settings_json')
    ?'SELECT id,daily_quota_bytes,service_settings_json FROM plans'
    :'SELECT id,daily_quota_bytes FROM plans';
  const result=new Map();
  for(const plan of db.prepare(query).iterate()){
    result.set(plan.id,stages(plan.daily_quota_bytes,planSettings(plan.service_settings_json))
      .map(stage=>stage.level).sort((a,b)=>a-b));
  }
  return result;
}

// Reuse the directory's timezone pass. Polls with the default display need
// no additional plan scan. Keep every plan's private settings on the server.
export function quotaDisplay(db,visitPlan,level=configuredLevel(db)){
  if(!level&&!visitPlan)return null;
  const byPlan=new Map();
  for(const plan of db.prepare('SELECT id,daily_quota_bytes,service_settings_json FROM plans').iterate()){
    const settings=planSettings(plan.service_settings_json);
    visitPlan?.(plan.id,settings);
    if(level){
      const stage=stages(plan.daily_quota_bytes,settings).find(item=>item.level===level);
      if(stage)byPlan.set(plan.id,stage.threshold_bytes);
    }
  }
  return level?planId=>({display_fup_level:level,display_quota_bytes:byPlan.get(planId)??null}):null;
}
