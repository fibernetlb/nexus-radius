// Imported session lifetimes are independent of password setup. A recovered
// session never becomes manageable by changing a subscriber or replaying Start.
export function migrateRecovery(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS accounting_recovery(
      session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      manual_action_id TEXT UNIQUE REFERENCES coa_actions(id) ON DELETE SET NULL,
      requested_by TEXT REFERENCES operators(id),
      requested_at TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS accounting_admissions(
      session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      reply_id TEXT NOT NULL UNIQUE
    ) STRICT;
  `);
  if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='source_identity'").get()){
    // No reliable admission/session binding exists for pre-upgrade sessions.
    // Preserve their counters and the last known policy without replaying it.
    db.exec(`
      INSERT OR IGNORE INTO accounting_recovery(session_id)
        SELECT t.id FROM sessions t JOIN source_identity i ON i.native_id=t.subscriber_id
        WHERE t.ended_at IS NULL AND i.kind='subscriber'
        AND NOT EXISTS(SELECT 1 FROM accounting_admissions a WHERE a.session_id=t.id);
      DELETE FROM coa_actions WHERE session_id IN (SELECT session_id FROM accounting_recovery);
    `);
  }
}

// Use one predicate at queue cleanup, delivery, revalidation and acknowledgement.
// Only a specific, recent operator request may pass for an observed session.
export const actionAllowed=`(guard.session_id IS NULL OR (
  a.policy='disconnect' AND guard.manual_action_id=a.id AND guard.requested_by IS NOT NULL
  AND guard.requested_at=a.created_at AND guard.requested_at>?
))`;
export const guardJoin='LEFT JOIN accounting_recovery guard ON guard.session_id=a.session_id';
export const managedSession='NOT EXISTS (SELECT 1 FROM accounting_recovery guard WHERE guard.session_id=sessions.id)';
// A locally recorded Access-Accept can be claimed once, by a matching Start.
// Keep the binding after log retention removes the original reply.
export function localAdmission(alias='t'){
  if(!['t','s','sessions','online'].includes(alias))throw new TypeError('Invalid internal session alias');
  return `EXISTS (SELECT 1 FROM accounting_admissions admission WHERE admission.session_id=${alias}.id)`;
}

// Preserve source snapshots. Only a committed, administrator-authored rename
// for this same subscriber can bridge a different login to the original name.
// Null means a native subscriber. False means an inconsistent imported record.
export function importedUsername(get,sub) {
  if(!get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='source_identity'"))return null;
  const origin=get(`SELECT json_extract(details_json,'$.username') username
    FROM source_identity WHERE kind='subscriber' AND native_id=?`,sub.id);
  if(!origin)return null;
  if(typeof origin.username!=='string'||!origin.username)return false;
  if(origin.username===sub.username)return origin.username;
  const proof=get(`SELECT e.details_json FROM reference_user_events e
    JOIN operators o ON o.id=e.operator_id AND o.role='admin'
    WHERE e.subscriber_id=? AND e.type='bulk_profile_rename'
    ORDER BY e.rowid DESC LIMIT 1`,sub.id);
  if(!proof)return false;
  const rename=JSON.parse(proof.details_json);
  return rename.source_username===origin.username && rename.username===sub.username
    ? origin.username : false;
}

export function createAccountingRecovery({db,get,all,run,iso,randomId,activeNasSession}) {
  function imported(sub) {return Boolean(importedUsername(get,sub));}
  function observed(sessionId) {
    return !!get('SELECT 1 FROM accounting_recovery WHERE session_id=?',sessionId);
  }
  function claimAdmission({sub,nas,sessionId,status,elapsed,event,received}) {
    // No new policy authority from an Interim, a delayed Start, a password
    // change, a preliminary authorization lookup or a previous session.
    if (status==='Start' && !sub.secret.startsWith('unprovisioned:') &&
        (elapsed??0)<=5 && Math.abs(received-event)<=30000) {
      const reply=get(`SELECT id,event_at,reply_code FROM reference_auth_reply_events
        WHERE subscriber_id=? AND nas_id=? AND username=? COLLATE NOCASE AND nas_ip=?
        ORDER BY event_at DESC,seq DESC LIMIT 1`,sub.id,nas.id,sub.username,nas.ip);
      const when=Date.parse(reply?.event_at),start=event-(elapsed??0)*1000;
      if(reply?.reply_code==='Access-Accept' && when<=received && when>=received-30000 &&
         when>=start-30000 && when<=start+1000 &&
         !get('SELECT 1 FROM accounting_admissions WHERE reply_id=?',reply.id)){
        run('INSERT INTO accounting_admissions(session_id,reply_id) VALUES(?,?)',sessionId,reply.id);
        return true;
      }
    }
    return false;
  }
  function classify(event) {
    if(claimAdmission(event))return false;
    run('INSERT INTO accounting_recovery(session_id) VALUES(?)',event.sessionId);
    return true;
  }
  function disconnect(actor,subscriberId) {
    if(!db.isTransaction)throw new Error('Disconnect requires the scoped operator transaction');
    const now=Date.now(),stamp=iso(now),cutoff=iso(now-180000);
    const rows=all(`SELECT id FROM sessions WHERE subscriber_id=? AND ended_at IS NULL
      AND ${activeNasSession()} AND last_seen>? AND last_seen<=?`,subscriberId,cutoff,stamp);
    for(const {id} of rows) {
      if(!observed(id)){
        run('UPDATE sessions SET force_disconnect=1 WHERE id=?',id);
        continue;
      }
      // No shared force flag here. Deleting the action revokes this grant,
      // including on Stop, NAS retirement, expiry or a successful reply.
      const existing=get(`SELECT a.id FROM coa_actions a ${guardJoin}
        WHERE a.session_id=? AND ${actionAllowed}`,id,cutoff);
      if(existing)continue;
      const actionId=randomId();
      run('DELETE FROM coa_actions WHERE session_id=?',id);
      run("INSERT INTO coa_actions(id,session_id,policy,attempts,next_attempt,last_error,created_at) VALUES(?,?,'disconnect',0,?,NULL,?)",actionId,id,stamp,stamp);
      run('UPDATE accounting_recovery SET manual_action_id=?,requested_by=?,requested_at=? WHERE session_id=?',actionId,actor.id,stamp,id);
    }
    return rows.length;
  }
  function clean() {
    run(`DELETE FROM coa_actions WHERE id IN (
      SELECT a.id FROM coa_actions a JOIN accounting_recovery guard ON guard.session_id=a.session_id
      WHERE NOT COALESCE(${actionAllowed},0)
    )`,iso(Date.now()-180000));
  }
  function active(id) {
    const cutoff=iso(Date.now()-180000);
    return !!get(`SELECT a.id FROM coa_actions a JOIN sessions s ON s.id=a.session_id
      JOIN nas n ON n.id=s.nas_id ${guardJoin}
      WHERE a.id=? AND n.deleted_at IS NULL AND s.ended_at IS NULL AND s.last_seen>? AND ${actionAllowed}`,id,cutoff,cutoff);
  }
  return {imported,observed,classify,claimAdmission,disconnect,clean,active};
}
