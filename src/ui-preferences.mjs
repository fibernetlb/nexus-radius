const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const styles = new Set(['clearline', 'reference']);
const themes = new Set(['light', 'dark']);

export const UI_PREFERENCES_SCHEMA = `
CREATE TABLE operator_preferences(
  operator_id TEXT PRIMARY KEY REFERENCES operators(id) ON DELETE CASCADE,
  dashboard_style TEXT NOT NULL DEFAULT 'clearline' CHECK(dashboard_style IN ('clearline','reference')),
  reference_theme TEXT NOT NULL DEFAULT 'light' CHECK(reference_theme IN ('light','dark')),
  updated_at TEXT NOT NULL
);
`;

export function createUiPreferences({ db, check, tx, now = () => Date.now() }) {
  function ownOperator(actor) {
    check(actor);
    if (typeof actor.id !== 'string' || !actor.id) fail(401, 'Sign in to continue');
    return actor.id;
  }
  function read(operatorId) {
    const row = db.prepare('SELECT dashboard_style,reference_theme,updated_at FROM operator_preferences WHERE operator_id=?').get(operatorId);
    return row ? { ...row } : { dashboard_style: 'clearline', reference_theme: 'light', updated_at: null };
  }
  return {
    getUiPreferences(actor) { return read(ownOperator(actor)); },
    updateUiPreferences(actor, data) {
      const operatorId = ownOperator(actor);
      if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).some(key => !['dashboard_style', 'reference_theme'].includes(key))) fail(400, 'Supply dashboard_style and reference_theme only');
      if (Object.hasOwn(data, 'dashboard_style') && !styles.has(data.dashboard_style)) fail(400, 'Dashboard style must be clearline or reference');
      if (Object.hasOwn(data, 'reference_theme') && !themes.has(data.reference_theme)) fail(400, 'Reference theme must be light or dark');
      if (Object.keys(data).length === 0) return read(operatorId);
      return tx(() => {
        const before = read(operatorId), updatedAt = new Date(now()).toISOString();
        db.prepare(`INSERT INTO operator_preferences(operator_id,dashboard_style,reference_theme,updated_at) VALUES(?,?,?,?)
          ON CONFLICT(operator_id) DO UPDATE SET dashboard_style=excluded.dashboard_style,reference_theme=excluded.reference_theme,updated_at=excluded.updated_at`).run(
          operatorId, data.dashboard_style ?? before.dashboard_style, data.reference_theme ?? before.reference_theme, updatedAt
        );
        return read(operatorId);
      });
    }
  };
}
