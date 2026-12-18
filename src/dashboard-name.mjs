export const DEFAULT_DASHBOARD_NAME='Nexus RADIUS';

export function validDashboardName(value){
  return typeof value==='string'&&value.length<=64&&/[^\s\p{Cf}]/u.test(value)&&
    !/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/u.test(value);
}

// Read only the public label for the initial HTML, including signed-out visits.
export function dashboardHtml(db,html){
  const row=db.prepare('SELECT payload_json FROM reference_settings WHERE section=?').get('dashboard-name');
  if(!row)return html;
  let name;
  try{name=JSON.parse(row.payload_json)?.name;}catch{return html;}
  if(!validDashboardName(name))return html;
  const safe=name.replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  return html.replaceAll(DEFAULT_DASHBOARD_NAME,()=>safe);
}
