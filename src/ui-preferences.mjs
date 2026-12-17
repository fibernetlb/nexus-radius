const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const styles = new Set(['clearline', 'reference', 'pulse']);
const themes = new Set(['light', 'dark']);
const pulseSection = operatorId => 'operator-ui:pulse:' + operatorId;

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
    // Schema 25 stores Pulse as Reference so earlier versions can still open
    // this database. Only the same operator and preference revision opt in.
    const row = db.prepare(`SELECT
      CASE WHEN p.dashboard_style='reference' AND s.updated_at=p.updated_at
        AND json_extract(s.payload_json,'$.pulse')=1
        AND json_extract(s.payload_json,'$.operator_created_at')=o.created_at
        THEN 'pulse' ELSE p.dashboard_style END AS dashboard_style,
      p.reference_theme,p.updated_at
      FROM operator_preferences p JOIN operators o ON o.id=p.operator_id
      LEFT JOIN reference_settings s ON s.section=?
      WHERE p.operator_id=?`).get(pulseSection(operatorId), operatorId);
    return row ? { ...row } : { dashboard_style: 'clearline', reference_theme: 'light', updated_at: null };
  }
  return {
    getUiPreferences(actor) { return read(ownOperator(actor)); },
    updateUiPreferences(actor, data) {
      const operatorId = ownOperator(actor);
      if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).some(key => !['dashboard_style', 'reference_theme'].includes(key))) fail(400, 'Supply dashboard_style and reference_theme only');
      if (Object.hasOwn(data, 'dashboard_style') && !styles.has(data.dashboard_style)) fail(400, 'Dashboard style must be clearline, reference or pulse');
      if (Object.hasOwn(data, 'reference_theme') && !themes.has(data.reference_theme)) fail(400, 'Reference theme must be light or dark');
      if (Object.keys(data).length === 0) return read(operatorId);
      return tx(() => {
        const before = read(operatorId), updatedAt = new Date(now()).toISOString();
        const style = Object.hasOwn(data, 'dashboard_style') ? data.dashboard_style : before.dashboard_style;
        const theme = Object.hasOwn(data, 'reference_theme') ? data.reference_theme : before.reference_theme;
        db.prepare(`INSERT INTO operator_preferences(operator_id,dashboard_style,reference_theme,updated_at) VALUES(?,?,?,?)
          ON CONFLICT(operator_id) DO UPDATE SET dashboard_style=excluded.dashboard_style,reference_theme=excluded.reference_theme,updated_at=excluded.updated_at`).run(
          operatorId, style === 'pulse' ? 'reference' : style, theme, updatedAt
        );
        const section = pulseSection(operatorId);
        if (style === 'pulse') {
          db.prepare(`INSERT INTO reference_settings(section,payload_json,secrets_json,revision,updated_at)
            SELECT ?,json_object('pulse',1,'operator_created_at',created_at),'{}',1,? FROM operators WHERE id=?
            ON CONFLICT(section) DO UPDATE SET payload_json=excluded.payload_json,
              revision=reference_settings.revision+1,updated_at=excluded.updated_at`).run(section, updatedAt, operatorId);
        } else {
          db.prepare('DELETE FROM reference_settings WHERE section=?').run(section);
        }
        return read(operatorId);
      });
    }
  };
}
