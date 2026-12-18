const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
// Pulse color mode lives in the browser. Keep the legacy response shape for cached clients.
const pulse = () => ({ dashboard_style: 'pulse', reference_theme: 'light', updated_at: null });

// Preserve the schema and existing rows for rollback.
export const UI_PREFERENCES_SCHEMA = `
CREATE TABLE operator_preferences(
  operator_id TEXT PRIMARY KEY REFERENCES operators(id) ON DELETE CASCADE,
  dashboard_style TEXT NOT NULL DEFAULT 'clearline' CHECK(dashboard_style IN ('clearline','reference')),
  reference_theme TEXT NOT NULL DEFAULT 'light' CHECK(reference_theme IN ('light','dark')),
  updated_at TEXT NOT NULL
);
`;

export function createUiPreferences({ check }) {
  function requireOperator(actor) {
    check(actor);
    if (typeof actor.id !== 'string' || !actor.id) fail(401, 'Sign in to continue');
  }
  return {
    getUiPreferences(actor) {
      requireOperator(actor);
      return pulse();
    },
    updateUiPreferences(actor, data) {
      requireOperator(actor);
      if (!data || typeof data !== 'object' || Array.isArray(data) || Object.getPrototypeOf(data) !== Object.prototype ||
          Object.keys(data).some(key => !['dashboard_style', 'reference_theme'].includes(key))) {
        fail(400, 'Supply dashboard_style and reference_theme only');
      }
      if (Object.hasOwn(data, 'dashboard_style') && data.dashboard_style !== 'pulse') fail(400, 'Only the Pulse dashboard is available');
      if (Object.hasOwn(data, 'reference_theme') && !['light', 'dark'].includes(data.reference_theme)) fail(400, 'Reference theme must be light or dark');
      return pulse();
    }
  };
}
