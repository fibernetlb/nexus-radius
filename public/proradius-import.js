const groups = {
  resellers: 'Resellers', subscribers: 'Subscribers', invoices: 'Invoices',
  transactions: 'Transactions', receipts: 'Receipts'
};
const columns = {total:'Total', add:'New', existing:'Existing', conflicts:'Conflicts', ignored:'Ignored'};
const limit = 64 * 1024 * 1024;
const format = n => n.toLocaleString();

function node(tag, css, ...children) {
  const el = document.createElement(tag);
  if (css) el.className = css;
  el.append(...children);
  return el;
}
function action(label, fn, primary = false) {
  const button = node('button', 'proi-btn' + (primary ? ' is-primary' : ''), label);
  button.type = 'button';
  button.addEventListener('click', fn);
  return button;
}
function checkbox() {
  const input = node('input');
  input.type = 'checkbox';
  return input;
}
function fileError(file) {
  if (!file) return 'Choose a PROradius .sql.gz backup.';
  if (!/\.sql\.gz$/i.test(file.name)) return 'Choose a compressed PROradius backup ending in .sql.gz.';
  if (!file.size || file.size > limit) return 'Choose a nonempty backup no larger than 64 MiB.';
  return '';
}

function summaryView(summary, keys, applied) {
  const row = node('tr');
  const headers = {section:'Section', ...columns, add:applied ? 'Added' : 'New'};
  for (const text of Object.values(headers)) {
    const heading = node('th', '', text);
    heading.scope = 'col';
    row.append(heading);
  }
  const body = node('tbody');
  const table = node('table', 'proi-counts', node('thead','',row), body);
  table.setAttribute('aria-label', applied ? 'PROradius import results' : 'PROradius import preview');
  let add = 0, conflicts = 0;
  for (const key of keys) {
    const entry = summary?.[key];
    const title = node('th', '', groups[key]);
    title.scope = 'row';
    const record = node('tr','',title);
    for (const field of Object.keys(columns)) {
      const n = entry?.[field];
      if (!Number.isSafeInteger(n) || n < 0) throw Error('The import summary is incomplete.');
      const cell = node('td', n ? 'is-' + field : '', format(n));
      cell.setAttribute('data-label', headers[field]);
      record.append(cell);
    }
    body.append(record);
    add += entry.add;
    conflicts += entry.conflicts;
  }
  const result = node('div','proi-result',table);
  if (Array.isArray(summary.issues) && summary.issues.length) {
    const issues = node('ul','proi-issues');
    for (const issue of summary.issues) {
      if (!issue || !keys.includes(issue.section)) continue;
      const ref = issue.ref == null ? '' : ' · ' + String(issue.ref);
      issues.append(node('li','',node('strong','',groups[issue.section]+ref),node('span','',String(issue.reason || 'Skipped'))));
    }
    if (issues.childElementCount) {
      const visible = issues.childElementCount;
      const count = format(visible) + (conflicts > visible ? ' of ' + format(conflicts) : '');
      result.append(node('details','proi-review',node('summary','', 'Review skipped records ('+count+')'),issues));
    }
  }
  return {result, add};
}

export function mountProradiusImport(container, {actor, toast} = {}) {
  if (actor !== undefined && (actor?.role !== 'admin' || actor.read_only || actor.readonly)) {
    container.replaceChildren();
    return () => {};
  }
  let disposed = false, running = null, reviewed = null, expiryTimer;
  const picker = node('input','proi-file');
  picker.type = 'file';
  picker.accept = '.sql.gz,application/gzip,application/x-gzip';
  picker.setAttribute('aria-label','PROradius backup');
  const all = checkbox();
  const choices = node('fieldset','proi-sections',node('legend','','Records to import'),node('label','proi-all',all,'Select all'));
  const inputs = Object.entries(groups).map(([key,label]) => {
    const input = checkbox();
    input.value = key;
    input.checked = true;
    input.addEventListener('change', changed);
    choices.append(node('label','',input,label));
    return input;
  });
  const selected = () => inputs.filter(item=>item.checked).map(item=>item.value);
  const reset = action('Reset', clear);
  const preview = action('Preview import', () => upload(false), true);
  const apply = action('Apply import', () => upload(true), true);
  const accepted = checkbox();
  const confirmation = node('div','proi-confirm',
    node('label','',accepted,'I reviewed the preview and want to add only the new records.'),apply);
  const notice = node('p','proi-notice');
  notice.setAttribute('role','status');
  const output = node('div','proi-output');
  const section = node('section','proi-card',
    node('div','proi-head',node('h2','','Import from PROradius'),node('span','proi-format','.sql.gz · 64 MiB max')),
    node('p','proi-private','Private backup. Preview and Apply each send the entire file to this RADIUS server. Only selected records are imported.'),
    node('div','proi-bar',node('label','proi-pick','Backup file',picker),node('div','proi-actions',reset,preview)),
    choices,
    node('p','proi-help','Set up logins separately. Passwords, secrets, plans and server settings are excluded. Billing records are history only. Live payments and balances stay unchanged. Import accounts first or together with history to link the records. Apply large imports during a quiet period because database writes may pause briefly.'),
    notice, output, confirmation);
  section.setAttribute('aria-label','Import from PROradius');
  container.replaceChildren(section);

  function message(text='', kind='') {
    notice.textContent = text;
    notice.hidden = !text;
    notice.className = 'proi-notice' + (kind ? ' is-' + kind : '');
  }
  function discard() {
    clearTimeout(expiryTimer);
    reviewed = null;
    accepted.checked = false;
  }
  function matches() {
    return reviewed && reviewed.file === picker.files?.[0] &&
      reviewed.sections === selected().join(',') && performance.now() < reviewed.deadline;
  }
  function sync() {
    const keys = selected();
    all.checked = keys.length === inputs.length;
    all.indeterminate = keys.length > 0 && !all.checked;
    const busy = !!running;
    section.setAttribute('aria-busy', String(busy));
    picker.disabled = choices.disabled = accepted.disabled = busy;
    reset.disabled = !!running?.apply;
    reset.textContent = busy && !running.apply ? 'Cancel preview' : 'Reset';
    preview.disabled = busy || !keys.length || !!fileError(picker.files?.[0]);
    confirmation.hidden = !reviewed && !running?.apply;
    apply.disabled = busy || !matches() || !accepted.checked;
  }
  function changed() {
    if (disposed || running) return;
    const outdated = !!output.childElementCount;
    discard();
    output.replaceChildren();
    const invalid = picker.files?.[0] && fileError(picker.files[0]);
    if (invalid) message(invalid,'error');
    else if (!selected().length) message('Select at least one section to preview.','error');
    else message(outdated ? 'Selection changed. Preview again before applying.' : '');
    sync();
  }
  function clear() {
    if (disposed || running?.apply) return;
    running?.controller.abort();
    running = null;
    discard();
    picker.value = '';
    for (const input of inputs) input.checked = true;
    output.replaceChildren();
    message();
    sync();
    picker.focus();
  }
  function expire() {
    discard();
    message('This preview expired or the selection changed. Preview again before applying.','error');
    sync();
  }

  async function upload(isApply) {
    if (disposed || running) return;
    const file = picker.files?.[0], keys = selected();
    if (isApply && (!accepted.checked || !matches())) { expire(); return; }
    if (fileError(file) || !keys.length) { changed(); return; }
    const sections = keys.join(',');
    const headers = {'X-Requested-With':'accel-radius', 'Content-Type':'application/gzip', 'X-Import-Sections':sections};
    if (isApply) headers['X-Import-Preview'] = reviewed.token;
    discard();
    const job = running = {apply:isApply, controller:new AbortController()};
    const timeout = setTimeout(() => job.controller.abort(), 180000);
    timeout.unref?.();
    if (!isApply) output.replaceChildren();
    message(isApply ? 'Applying the reviewed records. Keep this tab open.' : 'Uploading and checking the backup. No records have been added.');
    sync();
    try {
      const response = await fetch('/api/security/proradius/' + (isApply ? 'apply' : 'preview'), {
        method:'POST', headers, body:file, credentials:'same-origin', mode:'same-origin',
        cache:'no-store', redirect:'error', signal:job.controller.signal
      });
      const payload = await response.json();
      if (disposed || running !== job) return;
      if (!response.ok) {
        const text = typeof payload?.error === 'string' ? payload.error : 'The server rejected the import.';
        message(text + (isApply ? ' Preview again before retrying.' : ''),'error');
        return;
      }
      const data = payload?.data;
      if (data?.applied !== isApply) throw Error('Unexpected import response.');
      const {result,add} = summaryView(data.summary,keys,isApply);
      if (isApply) {
        output.replaceChildren(result);
        picker.value = '';
        const text = 'Import complete. '+format(add)+(add===1 ? ' new record added.' : ' new records added.');
        message(text,'success');
        toast?.(text);
      } else {
        if (picker.files?.[0] !== file || selected().join(',') !== sections) { expire(); return; }
        output.replaceChildren(result);
        if (!add) { message('No new records to add. Existing, conflicting and ignored records are skipped.'); return; }
        const expires = Date.parse(data.expires_at);
        const serverTime = Date.parse(response.headers?.get?.('Date'));
        const ttl = expires - (Number.isFinite(serverTime) ? serverTime : Date.now());
        if (!Number.isFinite(ttl) || ttl <= 0 || typeof data.token !== 'string' || !data.token.trim()) { expire(); return; }
        reviewed = {file,sections,token:data.token,deadline:performance.now()+ttl};
        expiryTimer = setTimeout(expire,Math.min(ttl,2147483647));
        expiryTimer.unref?.();
        message(format(add)+(add===1?' new record':' new records')+' ready. Existing, conflicting and ignored records are skipped. Preview expires at '+new Date(expires).toLocaleTimeString()+'.');
      }
    } catch {
      if (!disposed && running === job) {
        message(isApply
          ? 'Could not verify whether the import completed. Check the records and preview again before retrying.'
          : 'Could not verify the preview. Check your connection and backup, then preview again.','error');
      }
    } finally {
      clearTimeout(timeout);
      if (!disposed && running === job) { running = null; sync(); }
    }
  }

  all.addEventListener('change', () => {
    for (const input of inputs) input.checked = all.checked;
    changed();
  });
  picker.addEventListener('change',changed);
  accepted.addEventListener('change',sync);
  message();
  sync();
  return () => {
    disposed = true;
    discard();
    if (!running?.apply) running?.controller.abort();
    running = null;
    picker.value = '';
    section.remove();
  };
}
