import { DatabaseSync, backup } from 'node:sqlite';
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
const destination=process.argv[2];
if(!destination || !process.env.DATABASE_PATH)throw Error('Usage: node --env-file=/etc/accel-radius/environment scripts/backup.mjs /secure/path/snapshot.sqlite');
const target=resolve(destination);
if(existsSync(target))throw Error('Choose a new backup filename; existing backups are never replaced.');
mkdirSync(dirname(target),{recursive:true,mode:0o700});
const db=new DatabaseSync(process.env.DATABASE_PATH,{readOnly:true});
try{await backup(db,target);chmodSync(target,0o600);console.log('Consistent database snapshot saved: '+target);}finally{db.close();}
