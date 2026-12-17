import {constants as sql} from 'node:sqlite';

// Query data always travels through statement bindings. Identifiers cannot
// be bound, so choose them from the application's fixed schema vocabulary.
export function sqlChoice(value,allowed){
  if(typeof value!=='string'||!allowed.includes(value))throw new TypeError('Unknown internal SQL selector');
  return value;
}

// Apply *after* trusted startup migrations, before accepting web, RADIUS or
// flow traffic. Keep ordinary transactions, FK enforcement, CTEs and triggers.
const operations=new Set([
  sql.SQLITE_SELECT,sql.SQLITE_READ,sql.SQLITE_INSERT,sql.SQLITE_UPDATE,
  sql.SQLITE_DELETE,sql.SQLITE_TRANSACTION,sql.SQLITE_SAVEPOINT,sql.SQLITE_RECURSIVE
]);
const metadata=new Set(['user_version','page_size','page_count','foreign_keys','query_only','trusted_schema']);
const deniedFunctions=new Set(['load_extension','readfile','writefile','fts3_tokenizer','eval']);
export function protectConnection(db,{events=false}={}){
  db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON');
  if(db.prepare('PRAGMA trusted_schema').get()?.trusted_schema!==0||
    db.prepare('PRAGMA foreign_keys').get()?.foreign_keys!==1)throw Error('Could not enable SQLite protections');
  const supported=typeof db.setAuthorizer==='function';
  if(supported){
    // Initialize the built-in JSON table modules before locking schema changes.
    db.prepare('SELECT value FROM json_each(?)').all('[]');
    db.setAuthorizer((operation,first,second,database)=>{
      if(database&&database!=='main'&&database!=='temp')return sql.SQLITE_DENY;
      if(operation===sql.SQLITE_PRAGMA){
        if(second==null&&metadata.has(first))return sql.SQLITE_OK;
        if(events&&first==='wal_checkpoint'&&['PASSIVE','TRUNCATE'].includes(second?.toUpperCase()))return sql.SQLITE_OK;
        return sql.SQLITE_DENY;
      }
      if(operation===sql.SQLITE_FUNCTION)return deniedFunctions.has(second?.toLowerCase())?sql.SQLITE_DENY:sql.SQLITE_OK;
      return operations.has(operation)?sql.SQLITE_OK:sql.SQLITE_DENY;
    });
  }
  // Earlier Node 24 releases still enforce bindings, schema and identifier
  // policy. Report the additional runtime layer accurately on those hosts.
  return Object.freeze({trusted_schema:false,authorizer:supported});
}
