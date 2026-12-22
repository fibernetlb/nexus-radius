export const resellerCaption=(username,name)=>[...new Set([username,name].map(v=>String(v??'').trim()).filter(Boolean))].join(' · ')||'—';
