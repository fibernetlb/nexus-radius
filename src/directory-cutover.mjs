import {isIP} from 'node:net';
import {localAddresses} from './pppoe-directory.mjs';

// A true result suppresses the temporary username-only directory overlay.
// No account, session or policy state is created by this display check.
export function createDirectoryCutover({db,liveTrafficClient:client,resolveLocalAddresses=localAddresses}) {
  const confirmed=new Set(),pending=new Set(),checkedAt=new Map();
  let evidence;
  function live(host) {
    const snapshot=client?.snapshot?.();
    return snapshot?.host===host && snapshot.status==='live' && snapshot.configured &&
      snapshot.radius_enabled && snapshot.nas_enabled && snapshot.nas_reachable;
  }
  async function probe(host,nowMs) {
    try {
      if(!live(host))return;
      checkedAt.set(host,nowMs);
      const [sources,addresses]=await Promise.all([client.sources(),resolveLocalAddresses(host)]);
      // The monitored NAS can change while the API call is in flight.
      if(client.snapshot()?.host!==host || !Array.isArray(sources))return;
      if(sources.some(row=>typeof row?.target==='string'&&isIP(row.target)&&addresses.has(row.target)))confirmed.add(host);
    } catch {
      // An unavailable source is inconclusive. Retry on a later directory read.
    } finally {pending.delete(host);}
  }
  return function cutover(host,nowMs=Date.now()) {
    if(typeof host!=='string'||!isIP(host)||confirmed.has(host))return true;
    try {
      // A retained, even closed session proves that this NAS already sent
      // accounting for an imported account. Recheck on every display read.
      evidence??=db.prepare(`SELECT
        EXISTS(SELECT 1 FROM source_identity WHERE kind='subscriber') imported,
        EXISTS(SELECT 1 FROM sessions t JOIN source_identity i ON i.native_id=t.subscriber_id
          WHERE t.nas_id=n.id AND i.kind='subscriber') received
        FROM nas n WHERE n.ip=? AND n.deleted_at IS NULL`);
      const row=evidence.get(host);
      if(!row?.imported)return true;
      if(row.received){
        if(!db.isTransaction)confirmed.add(host);
        return true;
      }
    } catch {return true;} // Missing migration schema or unverified NAS.
    const last=checkedAt.get(host);
    if(typeof client?.sources==='function' && !pending.has(host) &&
        (last===undefined || nowMs<last || nowMs-last>=10000)) {
      pending.add(host);
      queueMicrotask(()=>void probe(host,nowMs));
    }
    return false;
  };
}
