import { importedUsername } from './accounting-recovery.mjs';
import { indexLiveTraffic } from './live-traffic.mjs';

// Create one checker per edit transaction. A batch can reuse the same live NAS
// snapshot and must reject two rows that request the same new login.
export function createRenameGuard(ctx,get,fail) {
  const targets=new Set();
  let live;
  return (actor,sub,value)=>{
    if(actor.read_only||actor.role!=='admin'&&(!ctx.hasGrant?.(actor,'rename_users')||actor.reseller_id!==sub.reseller_id))fail(403,'Rename Users permission is required');
    if(typeof value!=='string'||value.length>64||/[\u0000-\u001f\u007f]/.test(value)||!/^[A-Za-z0-9._@!:-]+$/.test(value.trim()))
      fail(400,'Use 1–64 letters, digits, dot, underscore, @, !, colon or dash for PPP usernames');
    const username=value.trim();
    if(username===sub.username)return null;
    if(targets.has(username.toLowerCase())||get('SELECT 1 FROM subscribers WHERE username=? COLLATE NOCASE AND id<>?',username,sub.id))
      fail(409,'This PPP username is already in use');
    targets.add(username.toLowerCase());
    // RADIUS accounting can lag behind an observed PPPoE session. Consult the
    // local telemetry cache for both names without sending anything to the NAS.
    const now=ctx.now?.()??Date.now();
    live??=new Set([...indexLiveTraffic(ctx.liveTrafficClient?.snapshot?.(),now).keys()]
      .map(key=>JSON.parse(key)[1]));
    if(live.has(sub.username.toLowerCase())||live.has(username.toLowerCase())||get(`SELECT 1 FROM sessions
        WHERE subscriber_id=? AND ended_at IS NULL AND last_seen>=?
        AND ${ctx.activeNasSession?.('sessions')??'1=1'} LIMIT 1`,sub.id,new Date(now-180000).toISOString()))
      fail(409,'Wait until the subscriber is offline to change the PPP username');
    const source=importedUsername(get,sub);
    if(source===false)fail(409,'The imported identity does not match this account');
    return {previous_username:sub.username,username,source_username:source};
  };
}

// The caller owns the transaction and advances the edit revision once. Use the
// existing accounting-recovery event format to keep the source mapping intact.
export function writeSingleRename(ctx,run,fail,actor,sub,rename) {
  const changed=run('UPDATE subscribers SET username=? WHERE id=? AND username=?',rename.username,sub.id,sub.username);
  if(changed.changes!==1)fail(409,'The subscriber changed. Reload the subscriber list');
  run('INSERT INTO reference_user_events VALUES(?,?,?,?,?,?,?,?)',ctx.randomId(),sub.id,sub.reseller_id,actor.id,
    'bulk_profile_rename','PPP username changed',JSON.stringify({changed_fields:['username'],...rename}),
    new Date(ctx.now?.()??Date.now()).toISOString());
  ctx.audit(actor,'PPP user renamed',sub.username+' to '+rename.username,sub.reseller_id);
}
