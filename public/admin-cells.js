// Shared validation used by the full reseller profile form.
const allowed = field => field?.name && !field.disabled && !field.readOnly &&
  !['section','password','hidden','file'].includes(field.type) &&
  !/(password|secret|token|credential|private_key|^__proto__$|^constructor$)/i.test(field.name);

export function adminCellValue(field,raw,row) {
  if (!allowed(field)) throw Error('This field is read-only.');
  if (field.required && (Array.isArray(raw)?!raw.length:String(raw).trim()==='')) throw Error('Required');
  if (field.parse) return field.parse(raw,row);
  if (field.type!=='number'&&!field.money) return raw;
  if (raw==='') return null;
  const n=Number(raw);
  if (!Number.isFinite(n)||n<field.min||n>field.max) throw Error('Check the allowed range');
  if (!field.money) return n;
  if (!/^-?\d*(?:\.\d{1,2})?$/.test(raw)||!Number.isSafeInteger(Math.round(n*100))) throw Error('Use at most two decimal places');
  return Math.round(n*100);
}
