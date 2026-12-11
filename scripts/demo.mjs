import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
const data = resolve('data');
mkdirSync(data, {recursive:true});
const keyFile = resolve(data,'.demo-key');
if (!existsSync(keyFile)) writeFileSync(keyFile,randomBytes(32).toString('hex'),{mode:0o600});
const {readFileSync} = await import('node:fs');
Object.assign(process.env, {
  DEMO:'1', BIND_ADDRESS:'127.0.0.1', PORT:process.env.PORT || '8080',
  INTERNAL_BIND_ADDRESS:'127.0.0.1', INTERNAL_PORT:process.env.INTERNAL_PORT || '8081',
  NETFLOW_BIND_ADDRESS:'127.0.0.1', NETFLOW_PORT:process.env.NETFLOW_PORT || '2055',
  DATABASE_PATH:resolve(data,'demo.sqlite'), TIMEZONE:'Asia/Beirut',
  ENCRYPTION_KEY:readFileSync(keyFile,'utf8').trim(), RADIUS_API_TOKEN:randomBytes(32).toString('hex'),
  ADMIN_USERNAME:'', ADMIN_EMAIL:'admin@example.test', ADMIN_PASSWORD:'DemoAccess!2026', NODE_ENV:'development',
  TLS_CERT_PATH:'',TLS_KEY_PATH:''
});
console.log('Demonstration only: http://127.0.0.1:'+process.env.PORT+' | admin@example.test | DemoAccess!2026');
await import('../src/server.mjs');
