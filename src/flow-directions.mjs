// Keep the four disjoint NetFlow categories alongside each existing aggregate.
// A legacy bucket has NULL directions. SQLite NULL + n deliberately keeps it
// unknown even when a late flow arrives after the schema upgrade.
const fields = ['chargeable_download_bytes', 'chargeable_upload_bytes', 'bypass_download_bytes', 'bypass_upload_bytes'];
export const directionColumns = fields.join(',');
// Monthly bypass has no pre-existing aggregate ceiling. Never return an
// imprecise integer or let an overflow interrupt billing of ordinary usage.
export const addDirections = fields.map(key => {
  const sum = `${key}+excluded.${key}`;
  return `${key}=CASE WHEN ${sum}<=${Number.MAX_SAFE_INTEGER} THEN ${sum} END`;
}).join(',');
export const directionSchema = table => {
  if(!['daily_usage','policy_monthly_usage','reference_hourly_usage'].includes(table))throw new TypeError('Unknown usage table');
  return fields.map(key => `ALTER TABLE ${table} ADD COLUMN ${key} INTEGER;`).join('\n');
};

export function directionValues(direction, charged, bypass) {
  if (direction === 'download') return [charged, 0, bypass, 0];
  if (direction === 'upload') return [0, charged, 0, bypass];
  return [null, null, null, null];
}

// Accumulate only this transaction's deltas. Match addDirections exactly:
// NULL stays unknown, including a monthly bypass column that overflowed.
export function addDirectionValues(totals, direction, charged, bypass) {
  if (!totals || (direction !== 'download' && direction !== 'upload')) return directionValues(direction, charged, bypass);
  const i = direction === 'download' ? 0 : 1;
  if (totals[i] !== null) totals[i] = Number.isSafeInteger(totals[i] + charged) ? totals[i] + charged : null;
  if (totals[i + 2] !== null) totals[i + 2] = Number.isSafeInteger(totals[i + 2] + bypass) ? totals[i + 2] + bypass : null;
  return totals;
}

export function withDirections(row) {
  const { chargeable_download_bytes: down, chargeable_upload_bytes: up, bypass_download_bytes: freeDown, bypass_upload_bytes: freeUp, ...usage } = row;
  const bypass = freeDown + freeUp, download = down + freeDown, upload = up + freeUp;
  const complete = [down, up, freeDown, freeUp, download, upload, bypass].every(n => Number.isSafeInteger(n) && n >= 0)
    && down + up === usage.chargeable_bytes && (usage.bypass_bytes === undefined || usage.bypass_bytes === bypass);
  return {
    ...usage, bypass_bytes: usage.bypass_bytes ?? (complete ? bypass : null),
    download_bytes: complete ? download : null, upload_bytes: complete ? upload : null,
    chargeable_download_bytes: complete ? down : null, chargeable_upload_bytes: complete ? up : null,
    bypass_download_bytes: complete ? freeDown : null, bypass_upload_bytes: complete ? freeUp : null,
    directions_complete: complete
  };
}
