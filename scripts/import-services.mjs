// Import a sanitized, published catalogue. Credentials and subscriber data are not input fields.
import { readFileSync } from 'node:fs';
import { createService } from '../src/service.mjs';
import { normalizeCatalogue } from '../src/imported-service.mjs';
const path=process.argv[2],apply=process.argv.includes('--apply');
if(!path || path.startsWith('--')) throw Error('Usage: node --env-file=/etc/accel-radius/environment scripts/import-services.mjs CATALOGUE.json [--apply]');
const bundle=JSON.parse(readFileSync(path,'utf8'));
const normalized=normalizeCatalogue(bundle);
const service=createService({dbPath:process.env.DATABASE_PATH,encryptionKey:process.env.ENCRYPTION_KEY,timezone:process.env.TIMEZONE,adminEmail:process.env.ADMIN_USERNAME || process.env.ADMIN_EMAIL,adminPassword:process.env.ADMIN_PASSWORD});
try {
  const {token,actor}=service.login(process.env.ADMIN_USERNAME || process.env.ADMIN_EMAIL,process.env.ADMIN_PASSWORD);
  try {
    const existing=service.listPlans(actor);
    const summary=normalized.plans.map(plan=>({source_id:plan.source_id,name:plan.name,price_cents:plan.price_cents,currency:plan.currency,daily_levels:plan.service_settings.daily_fup?.length??0,action:existing.some(p=>p.source_host===plan.source_host && p.source_id===plan.source_id)?'compare/update':'create'}));
    console.log(JSON.stringify({mode:apply?'apply':'preview',source:bundle.source_host,captured_at:bundle.captured_at,excluded_pending_drafts:bundle.excluded_pending_drafts??0,plans:summary},null,2));
    if(apply) {
      const {plans,...result}=service.importCatalogue(actor,bundle);
      console.log(JSON.stringify({result:{...result,total_plans:plans.length}},null,2));
    }
    else console.log('Preview complete. Use --apply to create or update these managed service plans.');
  } finally {service.logout(token);}
} finally {service.close();}
