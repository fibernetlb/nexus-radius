import {beirutStamp} from './beirut-date.js';
import { referenceElement as el, referenceHeading as heading, referencePanel as panel, referenceButton as button, referenceDialog as dialog } from './reference-layout.js';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const ACTIONS = Object.freeze({
  'restart-radius': { label: 'Restart RADIUS', phrase: 'RESTART RADIUS', detail: 'RADIUS authentication and accounting will be briefly unavailable. Existing subscriber sessions depend on their NAS behavior during this interruption.' },
  reboot: { label: 'Reboot server', phrase: 'REBOOT SERVER', detail: 'The entire RADIUS and billing server will restart. This dashboard will disconnect, and all services on this host will be interrupted.' },
  shutdown: { label: 'Shut down server', phrase: 'SHUT DOWN SERVER', detail: 'The entire RADIUS and billing server will power off. The dashboard and RADIUS service will remain unavailable until the host is started through its console or power controller.' },
});
const JOB_MESSAGES = Object.freeze({
  queued: 'Waiting for the local system worker.', executing: 'Executing the confirmed system action.',
  complete: 'The RADIUS service restart was verified active.',
  requested: 'The power request was accepted. Completion cannot be observed from this dashboard.',
  failed: 'The system action could not be confirmed.',
  interrupted: 'The action was interrupted. Its outcome is unknown, and it will not be repeated automatically.',
});
const RADIUS_STATES = new Set(['active', 'inactive', 'failed', 'activating', 'deactivating', 'reloading', 'unknown']);
const IN_FLIGHT = new Set(['queued', 'running']);
const time = value => value === null || typeof value === 'string' && value.length <= 64 && Number.isFinite(Date.parse(value));
const formattedTime = value => value ? beirutStamp(value) : 'Not observed';
const message = (text, error = false) => el('p', { class: `rf-message${error ? ' rf-message--error' : ''}` }, text);
const details = entries => el('dl', { class: 'rf-detail-grid' }, ...entries.map(([name, value]) => el('div', {}, el('dt', {}, name), el('dd', {}, value))));
function requestIdentifier() {
  try {
    const value = globalThis.crypto?.randomUUID?.();
    if (typeof value === 'string' && UUID.test(value.toLowerCase())) return value.toLowerCase();
  } catch {}
  try {
    const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 15) | 64; bytes[8] = (bytes[8] & 63) | 128;
    const value = [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
    return `${value.slice(0,8)}-${value.slice(8,12)}-${value.slice(12,16)}-${value.slice(16,20)}-${value.slice(20)}`;
  } catch { return null; }
}

// The server already normalizes this contract. Validate it again before a UI
// response may unlock a disruptive action or identify a persisted request.
function statusValue(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.supported !== 'boolean' || typeof value.busy !== 'boolean' || typeof value.can_run !== 'boolean' || value.can_run && (!value.supported || value.busy) || !RADIUS_STATES.has(value.radius_state) || !time(value.observed_at)) throw Error('The system status response could not be verified.');
  let job = null;
  if (value.job !== null) {
    const source = value.job, pairs = { queued: ['queued'], running: ['executing'], complete: ['complete'], requested: ['requested'], failed: ['failed', 'interrupted'] };
    if (!source || typeof source !== 'object' || typeof source.id !== 'string' || !UUID.test(source.id) || !Object.hasOwn(ACTIONS, source.action) || !Object.hasOwn(pairs, source.status) || !pairs[source.status].includes(source.stage) || !time(source.started_at) || !time(source.finished_at) || typeof source.service_verified !== 'boolean' || source.power_observed !== false || source.status === 'complete' && (source.action !== 'restart-radius' || !source.service_verified) || source.status === 'requested' && (source.action === 'restart-radius' || source.service_verified) || source.service_verified && (source.action !== 'restart-radius' || source.status !== 'complete')) throw Error('The maintenance request status could not be verified.');
    job = { id: source.id, action: source.action, status: source.status, stage: source.stage, started_at: source.started_at, finished_at: source.finished_at, service_verified: source.service_verified };
  }
  return { supported: value.supported, busy: value.busy, can_run: value.can_run, radius_state: value.radius_state, observed_at: value.observed_at, job, error: Boolean(value.error) };
}

/**
 * Mount administrative controls for the local system worker. `api` is the
 * application's unwrapped /api client. Rendering, recovery and polling perform
 * GET requests only. Returns a disposal function; pending intent survives it.
 */
export function renderReferenceSystemControls(main, { api, actor, toast = () => {}, navigate } = {}) {
  if (!main || typeof api !== 'function') throw new TypeError('System controls require a main element and API client.');
  const administrator = (actor?.role === 'admin'||actor?.navigation_permissions?.includes('manage_system_services')) && actor.read_only !== true;
  const storageKey = typeof actor?.id === 'string' && actor.id ? `nexus.reference.system.pending.${actor.id}` : null;
  let disposed = false, currentDialog = null, status = null, statusValid = false, loadError = '', pending = null, corruptTracking = false, storageError = '', posting = false, refreshing = null, timer = null, storage;
  if (administrator) {
    try {
      if (!storageKey) throw Error();
      storage = globalThis.sessionStorage;
      const stored = storage.getItem(storageKey);
      if (stored !== null) {
        try {
          if (stored.length > 512) throw Error();
          const value = JSON.parse(stored);
          if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'action,request_id' || typeof value.request_id !== 'string' || !UUID.test(value.request_id) || !Object.hasOwn(ACTIONS, value.action)) throw Error();
          pending = { request_id: value.request_id, action: value.action };
        } catch { corruptTracking = true; }
      }
    } catch { storageError = 'Durable request tracking is unavailable in this browser session. Maintenance actions are locked.'; }
  }

  const refreshButton = button('Refresh status', () => { void refresh(); }, { icon: 'refresh', disabled: !administrator });
  const statusHost = el('div'), jobHost = el('div'), pendingHost = el('div'), feedback = el('div', { 'aria-live': 'polite', 'aria-atomic': 'true' });
  const actionButtons = Object.fromEntries(Object.entries(ACTIONS).map(([action, definition]) => [action, button(definition.label, () => { void confirmAction(action); }, { variant: 'danger', disabled: true, 'data-system-action': action })]));
  const actionHelp = el('p', { class: 'rf-field-help' });
  const navigationButtons = [
    button('Open Updates', () => navigate?.('/updates'), { icon: 'download', disabled: !administrator || !navigate }),
    button('Open Nases', () => navigate?.('/nases'), { icon: 'network', disabled: !administrator || !navigate }),
  ];
  main.replaceChildren(
    heading('Services', [refreshButton]), feedback, pendingHost,
    el('div', { class: 'rf-dashboard-middle' }, panel('RADIUS service', statusHost), panel('Latest maintenance request', jobHost)),
    panel('Server maintenance', message('Review the current status, then confirm each interruption. Power requests are never resent automatically.'), el('div', { class: 'rf-row-actions' }, Object.values(actionButtons)), actionHelp, el('div', { class: 'rf-form-actions' }, navigationButtons)),
  );

  function trackedJob() { return pending && status?.job?.id === pending.request_id && status.job.action === pending.action ? status.job : null; }
  function canAct() { return administrator && !disposed && !posting && !pending && !corruptTracking && !storageError && statusValid && !status.error && status.supported && status.can_run && !status.busy && !(status.job && IN_FLIGHT.has(status.job.status)) && status.observed_at !== null; }
  function closeDialog() { if (currentDialog) { const target = currentDialog; currentDialog = null; if (target.open) target.close(); target.remove(); } }
  function mountDialog(title, body, actions) {
    closeDialog(); const focus = document.activeElement;
    const target = dialog(title, body, { actions, onClose: () => { if (currentDialog === target) currentDialog = null; target.remove(); if (!disposed && focus?.isConnected) focus.focus(); } });
    currentDialog = target; document.body.append(target); target.showModal(); return target;
  }
  function draw() {
    if (disposed) return;
    refreshButton.disabled = !administrator || Boolean(refreshing) || posting;
    refreshButton.setAttribute('aria-busy', String(Boolean(refreshing)));
    if (!administrator) {
      feedback.replaceChildren(message('Administrator access is required to review or run server maintenance.'));
      statusHost.replaceChildren(el('p', { class: 'rf-empty rf-empty--compact' }, 'Restricted to administrators.'));
    } else {
      feedback.replaceChildren(...[storageError, loadError].filter(Boolean).map(text => message(text, true)));
      statusHost.replaceChildren(status ? details([['RADIUS service', status.radius_state], ['Observed', formattedTime(status.observed_at)], ['Local system control', status.supported ? 'Available' : 'Unavailable on this installation'], ['Worker', status.busy ? 'Busy' : 'Idle']]) : el('p', { class: 'rf-empty rf-empty--compact' }, refreshing ? 'Checking system status…' : 'No verified status available.'));
      if (status?.error) statusHost.append(message('The local worker could not provide a complete status. Refresh status before authorizing maintenance.', true));
      if (status && !statusValid) statusHost.append(message('This is the last received observation. Current status is unverified.', true));
    }
    jobHost.replaceChildren(status?.job ? details([['Action', ACTIONS[status.job.action].label], ['Status', status.job.status], ['Request ID', status.job.id], ['Started', formattedTime(status.job.started_at)], ['Finished', formattedTime(status.job.finished_at)], ['Observation', JOB_MESSAGES[status.job.stage]]]) : el('p', { class: 'rf-empty rf-empty--compact' }, 'No maintenance request is reported.'));
    const job = trackedJob();
    pendingHost.replaceChildren();
    if (pending || corruptTracking) {
      const text = corruptTracking ? 'A saved request record could not be read. Its outcome is unknown.' : !statusValid ? job ? 'Current status is unverified. Last received observation: ' + JOB_MESSAGES[job.stage] : 'The saved request has no current verified status. Its outcome is unknown.' : !job ? 'The worker reports only its latest request, which does not identify this saved request. Its outcome is unknown.' : JOB_MESSAGES[job.stage];
      pendingHost.append(panel('Request needs review', message(text, true), pending ? details([['Saved action', ACTIONS[pending.action].label], ['Saved request ID', pending.request_id]]) : null,
        el('div', { class: 'rf-form-actions' }, button('Review & acknowledge', () => { void reviewPending(); }, { disabled: posting || Boolean(refreshing) || Boolean(job && IN_FLIGHT.has(job.status)) || Boolean(statusValid && status.busy), 'data-system-review': 'pending' }))));
    }
    const allowed = canAct(); Object.values(actionButtons).forEach(control => { control.disabled = !allowed || Boolean(refreshing); });
    actionHelp.textContent = !administrator ? 'Maintenance controls are available to administrators.' : storageError ? 'Reliable request tracking must be available before a system action can be authorized.' : pending || corruptTracking ? 'Acknowledge the saved request after reviewing current status before starting another action.' : !statusValid ? 'A verified current status is required.' : !status.supported ? 'System actions are unavailable in demonstration mode and installations without the local control worker.' : status.busy ? 'Wait for the current maintenance or update task to finish.' : !status.can_run || status.error || status.observed_at === null ? 'The worker has not authorized another action. Refresh status to review it.' : 'Each action requires a fresh status check, an acknowledgment and its exact confirmation phrase.';
  }
  function schedulePoll() {
    clearTimeout(timer); timer = null;
    if (disposed || !administrator) return;
    const job = trackedJob(), running = status?.job && IN_FLIGHT.has(status.job.status);
    if (running || status?.busy || pending && (!statusValid || job && IN_FLIGHT.has(job.status))) timer = setTimeout(() => { timer = null; void refresh(); }, 5000);
  }
  function refresh() {
    if (disposed || !administrator) return Promise.resolve(false);
    if (refreshing) return refreshing;
    refreshing = Promise.resolve().then(() => api('/system/status')).then(value => {
      if (disposed) return false;
      status = statusValue(value); statusValid = true; loadError = ''; return true;
    }).catch(() => { if (!disposed) { statusValid = false; loadError = 'Current system status could not be verified. Check connectivity and refresh; no additional maintenance request was sent.'; } return false; }).finally(() => { refreshing = null; if (!disposed) { draw(); schedulePoll(); } });
    draw(); return refreshing;
  }
  function savePending(value) {
    try {
      const encoded = JSON.stringify({ request_id: value.request_id, action: value.action });
      storage.setItem(storageKey, encoded);
      if (storage.getItem(storageKey) !== encoded) throw Error();
      pending = { request_id: value.request_id, action: value.action }; return true;
    } catch { storageError = 'The request could not be saved durably. No maintenance request was sent; controls are locked.'; draw(); return false; }
  }
  async function confirmAction(action) {
    if (currentDialog || disposed || !administrator || pending || corruptTracking || posting) return;
    if (!await refresh() || !canAct()) return;
    const definition = ACTIONS[action], typed = el('input', { type: 'text', class: 'rf-input', autocomplete: 'off', spellcheck: 'false', 'aria-label': `Type ${definition.phrase}`, 'data-system-confirmation': action });
    const acknowledged = el('input', { type: 'checkbox', 'data-system-acknowledgment': action });
    const error = el('p', { class: 'rf-form-error', role: 'alert', hidden: true });
    const proceed = button(`Confirm ${definition.label.toLowerCase()}`, () => { void submit(); }, { variant: 'danger', disabled: true, 'data-system-submit': action });
    const update = () => { proceed.disabled = typed.value !== definition.phrase || !acknowledged.checked || posting; };
    typed.addEventListener('input', update); acknowledged.addEventListener('change', update);
    const target = mountDialog(definition.label, el('div', { class: 'rf-form' },
      el('div', { class: 'rf-field rf-field--wide' }, message(definition.detail, true), details([['Current RADIUS state', status.radius_state], ['Observed', formattedTime(status.observed_at)]])),
      el('label', { class: 'rf-checkbox-label rf-field--wide' }, acknowledged, el('span', {}, 'I have reviewed the current status and understand this service interruption.')),
      el('label', { class: 'rf-field rf-field--wide' }, el('span', {}, `Type ${definition.phrase} to continue`), typed),
      el('div', { class: 'rf-field--wide' }, error)), [button('Cancel', closeDialog), proceed]);
    typed.focus();
    async function submit() {
      if (disposed || posting || currentDialog !== target || typed.value !== definition.phrase || !acknowledged.checked || pending || corruptTracking) return;
      proceed.disabled = true; error.hidden = true;
      if (!await refresh() || !canAct()) { if (!disposed && currentDialog === target) { error.textContent = 'Current status no longer permits this action. Close this dialog and review the status.'; error.hidden = false; } return; }
      if (disposed || currentDialog !== target) return;
      const requestId = requestIdentifier();
      if (!requestId || !UUID.test(requestId)) { error.textContent = 'A secure request identifier could not be created. No request was sent.'; error.hidden = false; return; }
      if (!savePending({ request_id: requestId, action })) { error.textContent = storageError; error.hidden = false; return; }
      posting = true; closeDialog(); draw();
      try {
        const result = statusValue(await api('/system/run', { method: 'POST', body: { request_id: requestId, action, confirm: true } }));
        if (!result.job || result.job.id !== requestId || result.job.action !== action) throw Error('Unknown request outcome');
        if (!disposed) { status = result; statusValid = true; loadError = ''; toast('Maintenance request recorded. Review its status before authorizing another action.'); }
      } catch {
        if (!disposed) { statusValid = false; loadError = 'The request outcome is unknown. Its identifier is saved. Review current status; this action will not be resent automatically.'; toast('Maintenance outcome is unknown. Review current status.', true); }
      } finally {
        posting = false;
        if (!disposed) { draw(); if (!statusValid) void refresh(); else schedulePoll(); }
      }
    }
  }
  async function reviewPending() {
    if (disposed || posting || currentDialog || (!pending && !corruptTracking)) return;
    if (!await refresh() || disposed) return;
    const job = trackedJob();
    if (status.observed_at === null || status.error) { toast('A current verified observation is required before acknowledging saved tracking.', true); return; }
    if (status.busy || status.job && IN_FLIGHT.has(status.job.status)) { toast('This worker is still busy. Wait for a terminal status before acknowledging the request.'); return; }
    const unknown = !job, acknowledged = el('input', { type: 'checkbox', 'data-system-review-ack': 'pending' });
    const proceed = button('Acknowledge & clear tracking', () => {
      if (disposed || !acknowledged.checked || currentDialog !== target) return;
      try { storage.removeItem(storageKey); if (storage.getItem(storageKey) !== null) throw Error(); pending = null; corruptTracking = false; storageError = ''; closeDialog(); draw(); schedulePoll(); }
      catch { storageError = 'Saved request tracking could not be cleared. Maintenance controls remain locked.'; closeDialog(); draw(); }
    }, { disabled: true, 'data-system-clear': 'pending' });
    acknowledged.addEventListener('change', () => { proceed.disabled = !acknowledged.checked; });
    const target = mountDialog('Review saved maintenance request', el('div', {},
      message(unknown ? 'This latest status does not identify the saved request. Its outcome remains unknown. Clearing local tracking cannot cancel the request or prove that it did not run. Check the host and RADIUS service before authorizing another action.' : JOB_MESSAGES[job.stage], unknown || job.status === 'failed'),
      details([['Current RADIUS state', status.radius_state], ['Observed', formattedTime(status.observed_at)], ['Worker latest action', status.job ? ACTIONS[status.job.action].label : 'No reported request'], ['Worker latest request ID', status.job?.id || 'Not reported']]),
      el('label', { class: 'rf-checkbox-label' }, acknowledged, el('span', {}, unknown ? 'I reviewed the current state and accept that the saved request outcome is unknown.' : 'I reviewed this request’s status and understand that power completion is not observed here.'))),
    [button('Keep tracking', closeDialog), proceed]);
  }

  draw(); if (administrator) void refresh();
  return () => { if (disposed) return; disposed = true; clearTimeout(timer); timer = null; closeDialog(); };
}
