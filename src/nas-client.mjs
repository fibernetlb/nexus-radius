import http from 'node:http';

export const NAS_CONTROL_SOCKET = '/run/accel-radius-updater/control.sock';
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const HASH = /^[a-f0-9]{64}$/;
const errors = {
  unavailable: 'NAS settings are saved. Applying RADIUS clients is temporarily unavailable. Check status and try again.',
  busy: 'Another configuration or update task is running. Check status before applying again.',
  invalid_request: 'The NAS apply request is invalid. Refresh the page and try again.',
  request_conflict: 'This apply request has already been used. Check its status.',
  forbidden: 'The local RADIUS configuration service could not authorize this request.'
};
const stages = {
  queued: 'Waiting to apply RADIUS clients.',
  applying: 'Validating and applying RADIUS clients.',
  snapshot: 'Reading the saved NAS settings.',
  validating: 'Validating the RADIUS client configuration.',
  installing: 'Applying the RADIUS client configuration.',
  restarting: 'Restarting the local RADIUS service.',
  rollback: 'Restoring the previous RADIUS client configuration.',
  complete: 'RADIUS clients applied.',
  failed: 'RADIUS clients could not be applied. Your saved NAS settings are kept.',
  interrupted: 'The apply task was interrupted. Check status before trying again.'
};

export class NasClientError extends Error {
  constructor(code = 'unavailable', status = 503) {
    const safeCode = Object.hasOwn(errors, code) ? code : 'unavailable';
    super(errors[safeCode]);
    this.name = 'NasClientError';
    this.code = safeCode;
    this.status = status;
  }
}

export function validateNasSyncRequest(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== 1 || !Object.hasOwn(input, 'request_id') || typeof input.request_id !== 'string' || !UUID.test(input.request_id)) throw new NasClientError('invalid_request', 400);
  return { request_id: input.request_id.toLowerCase() };
}

const timestamp = value => value === null || (typeof value === 'string' && value.length <= 64 && Number.isFinite(Date.parse(value)));
const revision = value => value === null || (typeof value === 'string' && HASH.test(value));

// Project the root service's response instead of returning diagnostics or secrets.
export function normalizeNasStatus(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || typeof input.supported !== 'boolean' || typeof input.busy !== 'boolean' || typeof input.can_sync !== 'boolean' || !revision(input.applied_revision) || !timestamp(input.last_applied_at)) throw new NasClientError();
  let job = null;
  if (input.job !== null) {
    const source = input.job;
    if (!source || typeof source !== 'object' || typeof source.id !== 'string' || !UUID.test(source.id) || !['queued', 'running', 'succeeded', 'failed'].includes(source.status) || !Object.hasOwn(stages, source.stage) || !timestamp(source.started_at) || !timestamp(source.finished_at)) throw new NasClientError();
    const failure = source.error === 'rollback_failed' ? 'The previous RADIUS client configuration could not be restored. Server recovery is required.' : stages[source.stage];
    job = { id: source.id, status: source.status, stage: source.stage, message: stages[source.stage], error: source.status === 'failed' ? failure : null, started_at: source.started_at, finished_at: source.finished_at };
  }
  return { supported: input.supported, busy: input.busy, can_sync: input.can_sync, applied_revision: input.applied_revision, last_applied_at: input.last_applied_at, job, error: input.error ? errors.unavailable : null };
}

export function disabledNasStatus() {
  return { supported: false, busy: false, can_sync: false, applied_revision: null, last_applied_at: null, job: null, error: null };
}

export async function requestNasControl(action, payload, { socketPath = NAS_CONTROL_SOCKET, timeoutMs = 5000, maximumBytes = 16384 } = {}) {
  if (!['status', 'sync'].includes(action)) throw new NasClientError('invalid_request', 400);
  if (typeof socketPath !== 'string' || !socketPath || socketPath.length > 512 || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 60000 || !Number.isSafeInteger(maximumBytes) || maximumBytes <= 0 || maximumBytes > 65536) throw new NasClientError();
  const data = action === 'sync' ? Buffer.from(JSON.stringify(validateNasSyncRequest(payload))) : null;
  return await new Promise((accept, reject) => {
    let settled = false, timer;
    const finish = (error, result) => { if (settled) return; settled = true; clearTimeout(timer); error ? reject(error) : accept(result); };
    const request = http.request({ socketPath, path: `/nas/${action}`, method: data ? 'POST' : 'GET', agent: false, headers: { Accept: 'application/json', ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}) } }, response => {
      const chunks = []; let bytes = 0;
      response.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > maximumBytes) { finish(new NasClientError()); response.destroy(); return; }
        chunks.push(chunk);
      });
      response.on('aborted', () => finish(new NasClientError()));
      response.on('error', () => finish(new NasClientError()));
      response.on('end', () => {
        try {
          const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (![200, 202].includes(response.statusCode)) throw new NasClientError(result.code, [400, 403, 409, 429].includes(response.statusCode) ? response.statusCode : 503);
          finish(null, normalizeNasStatus(result.data));
        } catch (error) { finish(error instanceof NasClientError ? error : new NasClientError()); }
      });
    });
    request.on('error', () => finish(new NasClientError()));
    timer = setTimeout(() => { finish(new NasClientError()); request.destroy(); }, timeoutMs);
    request.end(data);
  });
}
