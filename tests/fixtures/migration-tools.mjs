// Build genuine older-schema test databases. Never imported by application code.
export function removeReferenceExtensions(db) {
  db.exec('PRAGMA foreign_keys=OFF');
  const rows=db.prepare("SELECT type,name FROM sqlite_master WHERE (type='table' OR type='trigger') AND name GLOB 'reference_*' ORDER BY CASE type WHEN 'trigger' THEN 0 ELSE 1 END,name").all();
  for(const row of rows)db.exec(`DROP ${row.type.toUpperCase()} "${row.name.replaceAll('"','""')}"`);
  db.exec('PRAGMA foreign_keys=ON');
}
