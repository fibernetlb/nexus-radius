import { sendCoA } from './coa.mjs';
import { coaEventCode } from './radius-events.mjs';

// One batch at a time, matching the eight delivery slots on the NAS relay.
// Policy checks are separate from delivery, so a large change doesn't cost
// another full sweep for every page of due actions.
export const DISPATCH_INTERVAL_MS = 250;
const RECHECK_MS = 10_000;
const RELAY_SLOTS = 8;

export function createPolicyDispatcher(service, {
  stopped = () => false,
  send = sendCoA,
  now = () => performance.now(),
} = {}) {
  let busy = false, nextCheck = 0;
  async function deliver(action) {
    if (stopped() || !service.isActionActive(action.id)) return;
    service.logRadiusAction(action.id, action.disconnect ? 'DISCONNECT_ATTEMPT' : 'COA_ATTEMPT');
    let result, constructionFailure = false;
    try { result = await send(action); }
    catch (error) {
      constructionFailure = true;
      result = { ok: false, detail: error.message };
    }
    const event = coaEventCode(action.disconnect, result, {constructionFailure});
    service.logRadiusAction(action.id, event.code, event.details);
    if (!stopped()) service.completeAction(action.id, result.ok, result.detail);
  }
  async function tick() {
    if (busy || stopped()) return;
    busy = true;
    try {
      const start = now();
      if (start >= nextCheck) {
        // Complete scheduled purchases before evaluating expirations at the same boundary.
        if(service.runAutoRecharge) {
          for(let batch=0;batch<256&&!stopped();batch++){
            const progress=service.runAutoRecharge();
            if(!progress?.more||!progress.checked)break;
            await new Promise(resolve=>setImmediate(resolve));
          }
        }
        if (!await service.reconcilePeriodic(stopped)) return;
        nextCheck = start + RECHECK_MS;
      }
      if (stopped()) return;
      const actions = service.pendingActions({reconcile:false, limit:RELAY_SLOTS});
      // One unexpected local error must not release slots that are still busy.
      const results = await Promise.allSettled(actions.map(deliver));
      const failed = results.find(r => r.status === 'rejected');
      if (failed) throw failed.reason;
    } finally {
      busy = false;
    }
  }
  return { tick, get busy() { return busy; } };
}
