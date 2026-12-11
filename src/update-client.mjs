import http from 'node:http';

export const UPDATE_SOCKET_PATH = '/run/accel-radius-updater/control.sock';
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const VERSION = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const messages = {
  unavailable: 'Updates are temporarily unavailable. Try again shortly.',
  busy: 'An update task is already running. Its progress will appear here.',
  invalid_request: 'The update request is invalid. Refresh the page and try again.',
  version_changed: 'The available release changed. Check for updates again.',
  not_available: 'There is no newer release to install. Check for updates again.',
  request_conflict: 'This update request has already been used. Refresh its status.',
  forbidden: 'The update service could not authorize this request.'
};

export class UpdateClientError extends Error {
  constructor(code = 'unavailable', status = 503) {
    const safeCode = Object.hasOwn(messages, code) ? code : 'unavailable';
    super(messages[safeCode]);
    this.name = 'UpdateClientError';
    this.code = safeCode;
    this.status = status;
  }
}

function stableVersion(value) {
  if (typeof value !== 'string' || value.length > 48 || !VERSION.test(value)) return false;
  return value.replace(/^v/, '').split('.').every(part => Number.isSafeInteger(Number(part)));
}

export function validateUpdateRequest(action, input) {
  if (!['check', 'apply'].includes(action) || !input || typeof input !== 'object' || Array.isArray(input)) throw new UpdateClientError('invalid_request', 400);
  const keys = action === 'apply' ? ['request_id', 'version'] : ['request_id'];
  if (Object.keys(input).length !== keys.length || keys.some(key => !Object.hasOwn(input, key)) || Object.keys(input).some(key => !keys.includes(key)) || typeof input.request_id !== 'string' || !UUID.test(input.request_id)) throw new UpdateClientError('invalid_request', 400);
  if (action === 'apply' && !stableVersion(input.version)) throw new UpdateClientError('invalid_request', 400);
  return { request_id: input.request_id.toLowerCase(), ...(action === 'apply' ? { version: input.version } : {}) };
}

const text = (value, maximum) => typeof value === 'string' && value.length <= maximum && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value);
const timestamp = value => value === null || (text(value, 64) && Number.isFinite(Date.parse(value)));

// The root service deliberately returns a public summary, never its private log.
// Project every field again here so future diagnostic fields cannot leak to HTTP.
export function normalizeUpdateStatus(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || typeof input.supported !== 'boolean' || !stableVersion(input.current_version) || !(input.latest_version === null || stableVersion(input.latest_version)) || !text(input.repository, 201) || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(input.repository) || !['check', 'manual'].includes(input.mode) || !timestamp(input.last_checked) || typeof input.available !== 'boolean' || typeof input.can_apply !== 'boolean' || !(input.error == null || text(input.error, 500))) throw new UpdateClientError();
  let job = null;
  if (input.job !== null) {
    const value = input.job;
    if (!value || typeof value !== 'object' || typeof value.id !== 'string' || !UUID.test(value.id) || !['check', 'apply'].includes(value.action) || !['queued', 'running', 'succeeded', 'failed'].includes(value.status) || !text(value.stage, 48) || !/^[a-z_]+$/.test(value.stage) || !text(value.message, 500) || !(value.error == null || text(value.error, 500)) || !timestamp(value.started_at) || !timestamp(value.finished_at) || typeof value.restart_expected !== 'boolean') throw new UpdateClientError();
    job = { id: value.id, action: value.action, status: value.status, stage: value.stage, message: value.message, error: value.error ?? null, started_at: value.started_at, finished_at: value.finished_at, restart_expected: value.restart_expected };
  }
  return { supported: input.supported, repository: input.repository, mode: input.mode, current_version: input.current_version, latest_version: input.latest_version, last_checked: input.last_checked, available: input.available, can_apply: input.can_apply, job, error: input.error ?? null };
}

export function disabledUpdateStatus(version) {
  return { supported: false, repository: 'fibernetlb/nexus-radius', mode: 'check', current_version: version, latest_version: null, last_checked: null, available: false, can_apply: false, job: null, error: 'Updates are available on an installed Linux server.' };
}

export async function requestUpdates(action, payload, { socketPath = UPDATE_SOCKET_PATH, timeoutMs = 5000, maximumBytes = 65536 } = {}) {
  if (!['status', 'check', 'apply'].includes(action)) throw new UpdateClientError('invalid_request', 400);
  if (typeof socketPath !== 'string' || !socketPath || socketPath.length > 512 || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 60000 || !Number.isSafeInteger(maximumBytes) || maximumBytes <= 0 || maximumBytes > 1048576) throw new UpdateClientError();
  const mutation = action !== 'status', data = mutation ? Buffer.from(JSON.stringify(validateUpdateRequest(action, payload))) : null;
  return await new Promise((accept, reject) => {
    let settled = false, timer;
    const finish = (error, value) => { if (settled) return; settled = true; clearTimeout(timer); error ? reject(error) : accept(value); };
    const request = http.request({ socketPath, path: action === 'status' ? '/status' : `/${action}`, method: mutation ? 'POST' : 'GET', agent: false, headers: { Accept: 'application/json', ...(mutation ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}) } }, response => {
      const chunks = []; let bytes = 0;
      response.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > maximumBytes) { finish(new UpdateClientError()); response.destroy(); return; }
        chunks.push(chunk);
      });
      response.on('aborted', () => finish(new UpdateClientError()));
      response.on('error', () => finish(new UpdateClientError()));
      response.on('end', () => {
        try {
          const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (![200, 202].includes(response.statusCode)) {
            const status = [400, 403, 409, 429].includes(response.statusCode) ? response.statusCode : 503;
            throw new UpdateClientError(result.code, status);
          }
          finish(null, normalizeUpdateStatus(result.data));
        } catch (error) { finish(error instanceof UpdateClientError ? error : new UpdateClientError()); }
      });
    });
    request.on('error', () => finish(new UpdateClientError()));
    timer = setTimeout(() => { finish(new UpdateClientError()); request.destroy(); }, timeoutMs);
    request.end(data);
  });
}
