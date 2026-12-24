import {beirutStamp} from './beirut-date.js';
import {referenceButton as button, referenceDialog as dialog, referenceElement as el} from './reference-layout.js';

export function confirmDelete(row, {request, refresh, toast}) {
  const {id, revision, filename, created_at, size} = row;
  const kind = row.encrypted === true ? 'Encrypted daily backup' : 'SQLite snapshot';
  const created = new Date(created_at);
  const metadata = [
    kind, row.archived_at ? 'Archived' : null,
    Number.isFinite(created.getTime()) ? beirutStamp(created) : null,
    Number.isSafeInteger(size) ? size.toLocaleString() + ' bytes' : null
  ].filter(Boolean);
  const problem = el('p',{class:'rf-message error',role:'alert',hidden:true});
  const description = el('div',{class:'proi-delete-copy'},
    el('strong',{},filename || id),el('small',{},metadata.join(' · ')),
    el('p',{},'This permanently removes the selected backup from this server. The live database and other backups stay unchanged.'));
  const cancel = button('Cancel',()=>view.close(),{autofocus:true});
  const remove = button('Delete permanently',submit,{variant:'danger'});
  const view = dialog('Delete backup?',el('div',{},description,problem),{
    className:'proi-delete',actions:[cancel,remove],onClose:()=>view.remove()
  });
  description.id = view.getAttribute('aria-labelledby') + '-description';
  view.setAttribute('aria-describedby',description.id);
  const close = view.querySelector('.rf-dialog-heading button');
  let busy = false;
  view.addEventListener('cancel',event=>{if(busy)event.preventDefault();});
  view.addEventListener('click',event=>{if(busy && event.target===view)event.stopImmediatePropagation();},true);
  document.body.append(view);
  view.showModal();

  async function submit() {
    if (busy || !view.open) return;
    busy = true;
    remove.disabled = cancel.disabled = close.disabled = true;
    view.setAttribute('aria-busy','true');
    problem.hidden = true;
    try {
      await request('/settings/backups/'+encodeURIComponent(id)+'/delete',{
        method:'POST',body:{revision,confirm:true}
      });
    } catch (error) {
      busy = false;
      view.setAttribute('aria-busy','false');
      cancel.disabled = close.disabled = false;
      if (error.status === 401) { view.close(); return; }
      problem.textContent = (error.message || 'Could not verify deletion.') + ' Refresh the list before trying again.';
      problem.hidden = false;
      cancel.focus();
      return;
    }
    view.close();
    toast('Backup deleted.');
    refresh();
  }
}
