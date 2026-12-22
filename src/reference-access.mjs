import { hashPassword, normalizeOperatorLogin } from './security.mjs';

export const REFERENCE_ACCESS_SCHEMA = `
CREATE TABLE reference_operator_access(
 operator_id TEXT PRIMARY KEY REFERENCES operators(id) ON DELETE CASCADE,
 readonly_user_id TEXT NOT NULL UNIQUE REFERENCES reference_resources(id),
 reseller_id TEXT NOT NULL REFERENCES resellers(id),
 created_by TEXT NOT NULL REFERENCES operators(id),created_at TEXT NOT NULL,updated_at TEXT NOT NULL
);
CREATE INDEX reference_operator_access_profile ON reference_operator_access(readonly_user_id);
CREATE TRIGGER reference_access_insert_scope BEFORE INSERT ON reference_operator_access
 WHEN NOT EXISTS(SELECT 1 FROM operators WHERE id=NEW.operator_id AND role='reseller' AND reseller_id=NEW.reseller_id)
 BEGIN SELECT RAISE(ABORT,'Readonly operator must have its single reseller scope'); END;
CREATE TRIGGER reference_access_update_scope BEFORE UPDATE OF operator_id,reseller_id ON reference_operator_access
 WHEN NOT EXISTS(SELECT 1 FROM operators WHERE id=NEW.operator_id AND role='reseller' AND reseller_id=NEW.reseller_id)
 BEGIN SELECT RAISE(ABORT,'Readonly operator must have its single reseller scope'); END;
CREATE TRIGGER reference_access_operator_scope BEFORE UPDATE OF role,reseller_id ON operators
 WHEN EXISTS(SELECT 1 FROM reference_operator_access WHERE operator_id=OLD.id AND (NEW.role<>'reseller' OR NEW.reseller_id IS NULL OR reseller_id<>NEW.reseller_id))
 BEGIN SELECT RAISE(ABORT,'Readonly operator scope is controlled by its access profile'); END;
`;

const error = (status, message) => { throw Object.assign(new Error(message), { status }); };
const MUTATING_TOGGLES = Object.freeze(['renew_users', 'inactivate_users', 'edit_users', 'disconnect_users', 'reset_mac', 'ping_users', 'view_sub_users']);
// Permission names are source names; all grants remain within one reseller.
export const READONLY_VIEW_PERMISSIONS = Object.freeze([
  'view_users', 'view_sessions_users', 'view_user_graph', 'view_logs',
  'view_fup', 'view_fup_log', 'view_counters', 'view_counter_statistics',
  'view_transactions', 'view_dashboard_active', 'view_service_distribution',
  'list_services', 'list_counters', 'list_traffic_queues', 'view_resellers',
  'view_audit', 'view_ip_audit', 'generate_reports', 'view_all_tickets'
]);
const viewPermissions = new Set(READONLY_VIEW_PERMISSIONS);
export const READONLY_SERVICE_READ_PERMISSIONS = Object.freeze({
  listSubscribers: 'view_users', listInvoices: 'view_users', listSessions: 'view_users',
  overview: 'view_dashboard_active', listPlans: 'list_services',
  listCounterUsage: 'view_counters', listTrafficQueueUsage: 'list_traffic_queues',
  serviceDistribution: 'view_service_distribution'
});
const ownMutationRoutes = new Map([
  ['/api/auth/logout', ['POST']], ['/api/ui-preferences', ['PATCH']],
  ['/account/password', ['POST']],
  ['/settings/two-factor-auth/enroll', ['POST']], ['/settings/two-factor-auth/confirm', ['POST']],
  ['/settings/two-factor-auth/disable', ['POST']], ['/settings/two-factor-auth/recovery-codes', ['POST']]
]);
const ownReadRoutes = new Set(['/api/auth/me', '/api/ui-preferences', '/api/settings', '/account', '/settings/two-factor-auth']);

export function assertMutation(actor) {
  if (actor?.read_only === true) error(403, 'This account is read-only; changes are not permitted');
  return actor;
}

export function createReferenceAccess(ctx) {
  const { db, check, audit, iso = () => new Date().toISOString(), randomId, tx, fail = error } = ctx;
  const get = ctx.get || ((sql, ...args) => db.prepare(sql).get(...args));
  const run = ctx.run || ((sql, ...args) => db.prepare(sql).run(...args));
  const fields = row => ({ id: row.id, role: row.role, reseller_id: row.reseller_id, email: row.email, name: row.name });
  function invalidate(operatorId) { run('DELETE FROM login_sessions WHERE operator_id=?', operatorId); return null; }
  function parse(row) { try { const data = JSON.parse(row.payload_json); return data && typeof data === 'object' && !Array.isArray(data) ? data : null; } catch { return null; } }
  function stringIds(value) { return Array.isArray(value) && value.length <= 100 && value.every(id => typeof id === 'string' && id.length > 0 && id.length <= 128) && new Set(value).size === value.length; }
  function profileState(operator, link) {
    const resource = get("SELECT * FROM reference_resources WHERE id=? AND kind='readonly_user' AND deleted_at IS NULL", link.readonly_user_id);
    const profile = resource && parse(resource);
    if (!profile || profile.disabled !== false || MUTATING_TOGGLES.some(key => profile[key] !== undefined && profile[key] !== false) || !stringIds(profile.reseller_ids) || profile.reseller_ids.length !== 1 || profile.reseller_ids[0] !== link.reseller_id || !stringIds(profile.permission_group_ids || [])) return null;
    if (operator.role !== 'reseller' || operator.reseller_id !== link.reseller_id || operator.status !== 'active') return null;
    if (get('SELECT status FROM resellers WHERE id=?', link.reseller_id)?.status !== 'active') return null;
    let login;
    try { login = normalizeOperatorLogin(profile.username); } catch { return null; }
    if (login !== operator.email.toLowerCase()) return null;
    const grants = new Set(), ignored = new Set();
    for (const id of profile.permission_group_ids || []) {
      const group = get("SELECT payload_json FROM reference_resources WHERE id=? AND kind='permission_group' AND deleted_at IS NULL", id);
      const payload = group && parse(group);
      if (!payload || !Array.isArray(payload.permissions) || payload.permissions.length > 300 || payload.permissions.some(permission => typeof permission !== 'string')) return null;
      for (const permission of payload.permissions) (viewPermissions.has(permission) ? grants : ignored).add(permission);
    }
    return { resource, profile, permissions: [...grants].sort(), ignored_permissions: [...ignored].sort() };
  }
  function ownerLabel(id){
    return get(`SELECT r.name reseller_name,(SELECT o.email FROM operators o WHERE o.reseller_id=r.id AND o.role='reseller'
      AND NOT EXISTS(SELECT 1 FROM reference_operator_access a WHERE a.operator_id=o.id)
      ORDER BY o.created_at,o.id LIMIT 1) reseller_username FROM resellers r WHERE r.id=?`,id);
  }
  function projectActor(actor,includeOwner=false) {
    if (!actor || typeof actor.id !== 'string') return null;
    const operator = get('SELECT * FROM operators WHERE id=?', actor.id);
    if (!operator) return null;
    const link = get('SELECT * FROM reference_operator_access WHERE operator_id=?', operator.id);
    if (!link) {
      if (operator.status !== 'active' || !['admin', 'reseller'].includes(operator.role) || operator.role === 'reseller' && (!operator.reseller_id || get('SELECT status FROM resellers WHERE id=?', operator.reseller_id)?.status !== 'active')) return invalidate(operator.id);
      // A stale projected identity never silently becomes an ordinary writer.
      if (actor.read_only === true) return invalidate(operator.id);
      if(operator.role==='reseller'){
        const group=get(`SELECT g.payload_json FROM reference_reseller_profiles p JOIN reference_resources g
          ON g.id=json_extract(p.settings_json,'$.dashboard_group_id') AND g.kind='permission_group' AND g.deleted_at IS NULL
          WHERE p.reseller_id=? AND p.deleted_at IS NULL`,operator.reseller_id);
        const grants=group&&parse(group)?.permissions;
        return {...fields(operator),...(includeOwner?ownerLabel(operator.reseller_id):{}),navigation_permissions:Array.isArray(grants)&&grants.every(x=>typeof x==='string')?grants:[]};
      }
      return fields(operator);
    }
    const state = profileState(operator, link);
    if (!state) return invalidate(operator.id);
    return { ...fields(operator), ...(includeOwner?ownerLabel(link.reseller_id):{}), name: state.profile.name || operator.name, read_only: true,
      readonly_user_id: link.readonly_user_id, permissions: state.permissions,
      ignored_permissions: state.ignored_permissions, permission_scope: { reseller_ids: [link.reseller_id], global: false } };
  }
  function actorNow(actor) { const current = projectActor(actor); if (!current) fail(401, 'This account is disabled or its access profile has changed; sign in again'); return current; }
  function instanceAssertMutation(actor) {
    assertMutation(actor);
    const current = actorNow(actor); assertMutation(current); return current;
  }
  function assertView(actor, permission) {
    const current = actorNow(actor);
    if (current.read_only && !current.permissions.includes(permission)) fail(403, `This account does not have ${permission} permission`);
    return current;
  }
  function pathOf(value) {
    if (typeof value !== 'string' || value.length > 1024 || !value.startsWith('/') || /[%\\\u0000-\u001f]/.test(value)) fail(400, 'Invalid authorization path');
    const path = value.split('?')[0];
    if (path.split('/').some(segment => segment === '.' || segment === '..')) fail(400, 'Invalid authorization path');
    if (path === '/api/reference') return '/';
    return path.startsWith('/api/reference/') ? path.slice('/api/reference'.length) : path;
  }
  function authorize({ actor, method, path }) {
    const current = actorNow(actor);
    if (!current.read_only) return current;
    const target = pathOf(path), verb = String(method || '').toUpperCase();
    if (!['GET', 'HEAD'].includes(verb)) {
      if (ownMutationRoutes.get(target)?.includes(verb)) return current;
      fail(403, 'This account is read-only; changes are not permitted');
    }
    if (ownReadRoutes.has(target)) return current;
    const has = permission => current.permissions.includes(permission), users = has('view_users');
    if (users && ['/api/subscribers', '/api/invoices', '/api/sessions'].includes(target)) return current;
    if (target === '/api/overview' || target === '/overview') { if (users && has('view_dashboard_active')) return current; }
    if (target === '/api/plans' || target === '/api/services' || target === '/services') { if (has('list_services')) return current; }
    if (target === '/api/service-distribution' || target === '/services/distribution') { if (has('view_service_distribution')) return current; }
    if (users && target.startsWith('/users')) {
      if (/^\/users\/[A-Za-z0-9_-]+\/logs\/authentication-replies$/.test(target) && has('view_logs')) return current;
      if(/^\/users\/[A-Za-z0-9_-]+\/quota\/hourly$/.test(target))return current;
      if(/^\/users\/[A-Za-z0-9_-]+\/documents\/[A-Za-z0-9_-]+\/content$/.test(target))return current;
      if (['/users', '/users/directory', '/users/archived', '/users/locations'].includes(target)) return current;
      if (target === '/users/fup-log' && has('view_fup_log')) return current;
      if (target === '/users/counter-fup-log' && has('view_counters')) return current;
      if (target === '/users/counter-statistics' && has('view_counter_statistics')) return current;
      if (/^\/users\/[^/]+(?:\/(?:overview|info|location|documents|quota|live-graph|speed-history|invoices|wallet|counters|refills|logs))?$/.test(target) && !['add', 'bulk', 'cancel-line', 'fup-log', 'counter-fup-log', 'counter-statistics'].includes(target.split('/')[2])) return current;
    }
    if (users) {
      const reportPermissions = {
        '/reports/heavy-users': 'view_user_graph', '/reports/new-vs-expired': 'generate_reports',
        '/reports/fup-per-reseller': 'view_fup', '/reports/active-users': 'view_dashboard_active',
        '/reports/online-users-per-service': 'view_dashboard_active', '/reports/plan-analysis': 'view_service_distribution',
        '/reports/ip-audit': 'view_ip_audit', '/reports/payments': 'view_transactions',
        '/reports/wallet': 'view_transactions', '/transactions': 'view_transactions', '/audit': 'view_audit', '/report': 'generate_reports'
      };
      if (reportPermissions[target] && has(reportPermissions[target])) return current;
    }
    if (has('view_transactions') && ['/money/wallet', '/money/transfers', '/money/transfer', '/money/withdraw', '/money/pending'].includes(target)) return current;
    if (has('view_resellers') && (target === '/resellers' || target === `/resellers/${current.reseller_id}`)) return current;
    if (has('view_counters') && target === '/api/counters/usage') return current;
    if (has('list_traffic_queues') && target === '/api/traffic-queues/usage') return current;
    if (has('view_all_tickets') && /^\/tickets(?:\/(?:board|dashboard|[^/]+))?$/.test(target)) return current;
    fail(403, 'This account does not have permission to view this module');
  }
  function activationBody(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.getPrototypeOf(body) !== Object.prototype || Object.keys(body).some(key => !['revision', 'password', 'reseller_id'].includes(key))) fail(400, 'Supply revision, password and a single reseller_id only');
    if (!Number.isSafeInteger(body.revision) || body.revision < 1) fail(428, 'Load the readonly profile before activation; its revision is required');
    if (typeof body.password !== 'string' || body.password.length < 12 || body.password.length > 256 || /[\u0000-\u001f\u007f]/.test(body.password)) fail(400, 'Use a password of 12–256 printable characters');
    if (typeof body.reseller_id !== 'string' || !body.reseller_id || body.reseller_id.length > 128) fail(400, 'Choose one reseller scope');
  }
  function activate(actor, id, body) {
    const administrator = actorNow(actor); check?.(administrator, !ctx.hasGrant?.(administrator,'manage_readonly_accounts'));
    if ((administrator.role !== 'admin'&&!ctx.hasGrant?.(administrator,'manage_readonly_accounts')) || administrator.read_only) fail(403, 'Administrator access is required');
    activationBody(body);
    if (typeof id !== 'string' || !id || id.length > 128) fail(404, 'Readonly profile not found');
    return tx(() => {
      const resource = get("SELECT * FROM reference_resources WHERE id=? AND kind='readonly_user' AND deleted_at IS NULL", id);
      if (!resource) fail(404, 'Readonly profile not found');
      if (resource.revision !== body.revision) fail(409, 'Readonly profile changed; reload before activating');
      const profile = parse(resource);
      if (!profile || !stringIds(profile.reseller_ids) || profile.reseller_ids.length !== 1 || profile.reseller_ids[0] !== body.reseller_id) fail(409, 'Readonly login requires exactly one matching reseller scope; global and multiple scopes are unsupported');
      if (MUTATING_TOGGLES.some(key => profile[key] !== undefined && profile[key] !== false)) fail(409, 'Readonly login cannot enable renew, edit, inactivate, disconnect, reset MAC, ping or sub-reseller access');
      if (typeof profile.disabled !== 'boolean' || !stringIds(profile.permission_group_ids || [])) fail(400, 'Readonly access metadata is invalid');
      if (get('SELECT status FROM resellers WHERE id=?', body.reseller_id)?.status !== 'active') fail(409, 'Choose an active reseller scope');
      for (const groupId of profile.permission_group_ids || []) {
        const group = get("SELECT payload_json FROM reference_resources WHERE id=? AND kind='permission_group' AND deleted_at IS NULL", groupId);
        const data = group && parse(group);
        if (!data || !Array.isArray(data.permissions) || data.permissions.length > 300 || data.permissions.some(permission => typeof permission !== 'string')) fail(409, 'A selected permission group is unavailable or invalid');
      }
      const username = normalizeOperatorLogin(profile.username), link = get('SELECT * FROM reference_operator_access WHERE readonly_user_id=?', id);
      const collision = get('SELECT id FROM operators WHERE email=? COLLATE NOCASE', username);
      if (collision && collision.id !== link?.operator_id) fail(409, 'That login already belongs to an operator; choose a new readonly username');
      const previous = link && get('SELECT * FROM operators WHERE id=?', link.operator_id);
      if (link && (!previous || previous.role !== 'reseller')) fail(409, 'Readonly operator integrity check failed; no existing role was changed');
      const operatorId = link?.operator_id || randomId(), time = iso(), status = profile.disabled ? 'suspended' : 'active';
      const passwordHash = hashPassword(body.password);
      if (previous) {
        // Changing a scope is atomic and never reuses an ordinary operator.
        run('DELETE FROM reference_operator_access WHERE operator_id=?', operatorId);
        run('UPDATE operators SET reseller_id=?,email=?,name=?,password_hash=?,status=? WHERE id=?', body.reseller_id, username, profile.name || username, passwordHash, status, operatorId);
      } else run('INSERT INTO operators(id,role,reseller_id,email,name,password_hash,status,created_at) VALUES(?,?,?,?,?,?,?,?)', operatorId, 'reseller', body.reseller_id, username, profile.name || username, passwordHash, status, time);
      run('INSERT INTO reference_operator_access(operator_id,readonly_user_id,reseller_id,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?)', operatorId, id, body.reseller_id, link?.created_by || administrator.id, link?.created_at || time, time);
      run('DELETE FROM login_sessions WHERE operator_id=?', operatorId);
      const changed = run('UPDATE reference_resources SET revision=revision+1,updated_at=? WHERE id=? AND revision=? AND deleted_at IS NULL', time, id, body.revision);
      if (Number(changed.changes) !== 1) fail(409, 'Readonly profile changed; reload before activating');
      audit?.(administrator, 'Readonly operator activated', `Profile ${id}; single reseller scope; ${status}`, body.reseller_id);
      const projected = profile.disabled ? null : projectActor({ id: operatorId });
      if (!profile.disabled && !projected) fail(409, 'Readonly access integrity check failed; activation was rolled back');
      return { id, operator_id: operatorId, username, reseller_id: body.reseller_id, revision: body.revision + 1,
        status, read_only: true, login_enabled: status === 'active', permissions: projected?.permissions || [],
        ignored_permissions: projected?.ignored_permissions || [], global_access: false };
    });
  }
  function handle({ actor, method, path, body = {} }) {
    const target = pathOf(path), match = target.match(/^\/readonly-users\/([^/]+)\/activate$/);
    if (!match) return undefined;
    if (method !== 'POST') fail(405, 'Use POST to activate a readonly operator');
    return { data: activate(actor, match[1], body), status: 201 };
  }
  return { projectActor, authorize, assertMutation: instanceAssertMutation, assertView, activate, handle };
}
