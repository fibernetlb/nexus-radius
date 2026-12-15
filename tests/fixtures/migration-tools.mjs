// Build genuine older-schema test databases. Never imported by application code.
export function removeReferenceExtensions(db) {
  db.exec('PRAGMA foreign_keys=OFF');
  try {
    const rows=db.prepare("SELECT type,name FROM sqlite_master WHERE (type='table' OR type='trigger') AND name GLOB 'reference_*' ORDER BY CASE type WHEN 'trigger' THEN 0 ELSE 1 END,name").all();
    for(const row of rows)db.exec(`DROP ${row.type.toUpperCase()} "${row.name.replaceAll('"','""')}"`);
    restoreNasSchema20(db);
  } finally { db.exec('PRAGMA foreign_keys=ON'); }
}

// A lowered user_version must also have the actual old NAS constraints. Keeping
// schema21's columns/partial indexes would hide an invalid migration fixture.
export function restoreNasSchema20(db) {
  if(!db.prepare('PRAGMA table_info(nas)').all().some(row=>row.name==='deleted_at'))return;
  if(db.prepare('SELECT id FROM nas WHERE deleted_at IS NOT NULL LIMIT 1').get())throw new Error('A legacy migration fixture cannot contain deleted NAS records');
  const foreignKeys=db.prepare('PRAGMA foreign_keys').get().foreign_keys;
  if(db.isTransaction)throw new Error('NAS fixture downgrade requires its own transaction');
  db.exec('PRAGMA foreign_keys=OFF');
  try {
    db.exec(`BEGIN IMMEDIATE;
      CREATE TEMP TABLE nas_before_retirement AS SELECT id,name,ip,coa_port,secret,exporter_ip,created_at,rate_profile FROM nas;
      DROP TABLE nas;
      CREATE TABLE nas(id TEXT PRIMARY KEY,name TEXT NOT NULL,ip TEXT NOT NULL UNIQUE,coa_port INTEGER NOT NULL,secret TEXT NOT NULL,exporter_ip TEXT NOT NULL UNIQUE,created_at TEXT NOT NULL, rate_profile TEXT NOT NULL DEFAULT 'filter-id');
      INSERT INTO nas SELECT * FROM nas_before_retirement; DROP TABLE nas_before_retirement; COMMIT;`);
  } catch(error) {if(db.isTransaction)db.exec('ROLLBACK');throw error;}
  finally {db.exec(`PRAGMA foreign_keys=${foreignKeys?'ON':'OFF'}`);}
}
