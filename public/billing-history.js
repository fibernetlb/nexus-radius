import {
  referenceElement as el, referenceButton as button, referenceDialog as dialog,
  referencePanel as panel, referenceTabs as tabs, referenceForm as form
} from './reference-layout.js';

const kinds = [
  {value:'invoices',label:'Imported invoices',ref:'invoice_ref'},
  {value:'transactions',label:'Imported transactions',ref:'transaction_ref'},
  {value:'receipts',label:'Imported receipts',ref:'receipt_ref'}
];
export const historyOptions = kinds.map(({value,label})=>({value:'imported-'+value,label}));
export const historyKind = category => kinds.find(k=>'imported-'+k.value===category)?.value;
export const historySearchFields = [
  {name:'search',type:'search',label:'Search history',placeholder:'User, reference or product',props:{maxlength:160}},
  {name:'status',label:'Status',placeholder:'Exact status',props:{maxlength:128}}
];
export function canReadHistory(actor) {
  if (actor?.role==='admin' && !actor.read_only) return true;
  return Boolean(actor?.role==='reseller' && actor.reseller_id && (!actor.read_only ||
    ['view_users','view_transactions'].every(value=>actor.permissions?.includes(value))));
}

// Amounts arrive as decimal strings. Keep the original sign, precision and
// unit instead of passing them through the live ledger's integer cents helper.
function decimal(value) {
  const match = typeof value==='string' && value.match(/^([+-]?)(\d+)(\.\d+)?$/);
  return match ? match[1]+match[2].replace(/\B(?=(\d{3})+(?!\d))/g,',')+(match[3]||'') : '—';
}
function utc(stamp) {
  if (!stamp || !Number.isFinite(Date.parse(stamp))) return '—';
  return new Date(stamp).toISOString().slice(0,19).replace('T',' ');
}
const valueText = v=>v==null||v===''||typeof v==='object'?'—':String(v);
const currency = row=>row.currency && row.currency!=='UNKNOWN'?row.currency:'Unknown currency';
const human = key=>key.replace(/_/g,' ').replace(/^./,c=>c.toUpperCase());

function openDetails(row,kind,reseller) {
  const pairs = [
    ['Date (UTC)',utc(row.occurred_at)],...(reseller?[]:[['Source ID',row.source_id]]),['Type',row.category],
    ['Invoice',row.invoice_ref],['Transaction',row.transaction_ref],['Receipt',row.receipt_ref],
    ['Username',row.username],['Subscriber',row.subscriber_name],['Reseller',row.reseller_name],
    ['Product',row.product],['Status',row.status],['Currency',currency(row)],
    ['Amount',decimal(row.amount)],['Paid',decimal(row.paid)],['Debt',decimal(row.debt)]
  ];
  const fields = data=>el('dl',{class:'rf-detail-grid'},...data.map(([label,value])=>
    el('div',{},el('dt',{},label),el('dd',{},valueText(value)))));
  const content=el('div',{},fields(pairs));
  // Only the historical API's sanitized scalar details are displayable.
  const extra=Object.entries(row.details||{}).filter(([key,value])=>
    (!reseller||!/(^|_)ids?$/i.test(key)) && /^[a-z][a-z0-9_]{0,63}$/i.test(key) && !/secret|passw|token|credential|raw|payload|hash|key/i.test(key) &&
    ['string','number','boolean'].includes(typeof value) && value!=='');
  if (extra.length) content.append(el('h3',{},'Additional details'),fields(extra.map(([key,v])=>[human(key),v])));
  const d=dialog(reseller?kind.label:kind.label+' · '+valueText(row.source_id),content,{onClose:()=>d.remove()});
  document.body.append(d);
  d.showModal();
}

function totals(summary) {
  return summary.map(row=>{
    const parts=[currency(row)];
    for(const key of ['amount','paid','debt']) {
      const count=row[key+'_count'];
      if (count===0 || row[key]==null) continue;
      const coverage = count!=null && count<row.count?' ('+count+' of '+row.count+' recorded)':'';
      parts.push(human(key)+' '+decimal(row[key])+coverage);
    }
    return el('p',{class:'rf-message'},parts.join(' · '));
  });
}

function historyTable(label,rows,columns) {
  // The server sorts and pages the whole result set. Local filters could
  // otherwise make a partial page look like the entire history.
  return el('div',{class:'rf-table-scroll',tabindex:'0',role:'region','aria-label':label},
    el('table',{class:'rf-table'},
      el('thead',{},el('tr',{},...columns.map(([title])=>el('th',{scope:'col'},title)))),
      el('tbody',{},...rows.map(row=>el('tr',{},...columns.map(([,render])=>{
        const value=render(row);
        return el('td',{},value instanceof Node?value:valueText(value));
      }))))));
}

function records(rows,kind,reseller) {
  const columns=[
    ['Details',row=>button('View',()=>openDetails(row,kind,reseller),{variant:'quiet','aria-label':'View details for '+valueText(row.source_id)})],
    ['Date (UTC)',r=>utc(r.occurred_at)],['Reference',r=>r[kind.ref]||r.source_id],
    ['Type',r=>r.category],['Username',r=>r.username],['Subscriber',r=>r.subscriber_name],
    ['Reseller',r=>r.reseller_name],['Product',r=>r.product],['Status',r=>r.status],
    ['Currency',currency],['Amount',r=>decimal(r.amount)],['Paid',r=>decimal(r.paid)],['Debt',r=>decimal(r.debt)]
  ];
  return historyTable(kind.label,rows,columns);
}

function verifyPage(data,page) {
  const {items,total,page_size}=data;
  if (!Array.isArray(items) || !Number.isSafeInteger(total) || total<0 || !Number.isSafeInteger(page_size) ||
      page_size<1 || page_size>500 || data.page!==page || items.length>page_size)
    throw Error('The history page could not be verified.');
  return Math.max(1,Math.ceil(total/page_size));
}
function pageControls({page,page_size,total,items},pages,load,resize) {
  const offset=(page-1)*page_size;
  const range=total?(offset+1).toLocaleString()+'–'+(offset+items.length).toLocaleString()+' of '+total.toLocaleString():'0 records';
  const limit=el('select',{class:'rf-page-size','aria-label':'Rows per page',onchange:event=>resize(Number(event.target.value))},
    ...[15,30,50,100].map(n=>el('option',{value:String(n)},String(n))));
  limit.value=String(page_size);
  return el('div',{class:'rf-row-actions'},
    el('span',{role:'status'},range),el('label',{},'Rows ',limit),
    button('Previous',()=>load(page-1),{variant:'quiet',disabled:page<=1}),
    el('span',{},'Page '+page+' of '+pages),
    button('Next',()=>load(page+1),{variant:'quiet',disabled:page>=pages}));
}

// In the user tab the subscriber is fixed by the open record. The report
// uses its existing service, reseller and date filters instead.
export function billingHistory({actor,request,subscriberId,kind='invoices',filters={}}) {
  if (!canReadHistory(actor)) throw Error('You do not have access to imported billing history.');
  if (subscriberId!==undefined && !subscriberId) throw Error('A subscriber is required.');
  let selected=kinds.find(k=>k.value===kind);
  if (!selected) throw Error('Choose an imported record type.');
  const results=el('div',{}), note=el('p',{class:'rf-chart-caption'},
    'Read only. These records do not affect current balances. Dates are in UTC.');
  let applied={...filters}, size=30, turn=0;
  async function load(page=1) {
    const current=++turn;
    const params=new URLSearchParams({history:selected.value,page:String(page),page_size:String(size)});
    const keys=subscriberId?['from','to','search','status']:['from','to','search','status','reseller_id','service_id','subscriber_id'];
    for(const key of keys) {
      const value=applied[key]?.trim();
      if (value) params.set(key,value);
    }
    if (subscriberId) params.set('subscriber_id',subscriberId);
    results.replaceChildren(el('p',{class:'rf-message',role:'status'},'Loading history…'));
    try {
      if (actor.role!=='admin' && params.has('reseller_id') && params.get('reseller_id')!==actor.reseller_id)
        throw Error('Select your own reseller account.');
      if (params.has('from') && params.has('to') && params.get('from')>params.get('to'))
        throw Error('Choose an end date on or after the start date.');
      const data=await request('/transactions?'+params);
      if (current!==turn) return;
      if (data.available===false) {
        if (subscriberId) node.hidden=true;
        results.replaceChildren(el('p',{class:'rf-message',role:'status'},'Imported billing history is unavailable.'));
        return;
      }
      const pages=verifyPage(data,page), {items}=data;
      if (data.read_only!==true || data.history!==selected.value ||
          items.some(row=>row.history!==selected.value || (subscriberId && row.subscriber_id!==subscriberId) ||
            (actor.role!=='admin' && row.reseller_id!==actor.reseller_id)))
        throw Error('The history page could not be verified.');
      if (page>pages) return load(pages);
      const pager=pageControls(data,pages,load,n=>{size=n;load();});
      results.replaceChildren(...totals(data.totals_by_currency||[]),pager,
        items.length?records(items.map(row=>{
          const own=actor.role==='reseller'&&actor.reseller_id===row.reseller_id;
          const login=row.reseller_username||row.details?.reseller_login||(own?actor.reseller_username:null);
          const name=row.reseller_name||(own?actor.reseller_name:null);
          return {...row,reseller_name:[...new Set([login,name].filter(Boolean))].join(' · ')};
        }),selected,actor.role==='reseller'):el('p',{class:'rf-message'},'No imported records match these filters.'));
    } catch(error) {
      if (current!==turn) return;
      results.replaceChildren(el('p',{class:'rf-form-error',role:'alert'},error.message),
        button('Retry',()=>load(page),{variant:'quiet'}));
    }
  }
  const controls=[];
  if (subscriberId) {
    const fields=form([...historySearchFields,{name:'from',type:'date',label:'Start date (UTC)'},
      {name:'to',type:'date',label:'End date (UTC)'}],{
      actions:[button('Search history',null,{type:'submit',variant:'primary'})],
      onSubmit:values=>{applied=values;load();}
    });
    controls.push(tabs(kinds,value=>{
      selected=kinds.find(k=>k.value===value);
      applied=Object.fromEntries([...fields.controls].map(([key,c])=>[key,c.value]));
      load();
    },{value:selected.value,label:'Billing history'}),fields);
  }
  const node=panel(subscriberId?'Billing history':selected.label,...controls,note,results);
  return {node,ready:load()};
}

// Snapshots never enter the subscriber directory or any selection, export,
// action or restore handler. A username can appear in several source records.
export function archivedSnapshots({actor,request,search=''}) {
  if ((actor?.role!=='admin'&&!actor?.navigation_permissions?.includes('manage_billing_history')) || actor.read_only) throw Error('Only administrators can view imported user snapshots.');
  const columns=[
    ...(actor.role==='reseller'?[]:[['Source ID',r=>r.source_id]]),['Username',r=>r.username],['Short name',r=>r.shortname],
    ['Reseller',r=>r.reseller],['Service',r=>r.service],['Mobile',r=>r.mobile],
    ['Address',r=>r.address],['Created',r=>r.date_created],['Expiry',r=>r.service_expiry],
    ['Deleted',r=>r.deleted_date],['Price',r=>r.price]
  ];
  let size=30,turn=0;
  const output=el('div',{});
  async function load(page=1) {
    const ticket=++turn;
    const params=new URLSearchParams({history:'archives',page:String(page),page_size:String(size),search});
    output.replaceChildren(el('p',{class:'rf-message',role:'status'},'Loading snapshots…'));
    try {
      const data=await request('/transactions?'+params);
      if (ticket!==turn) return;
      const pages=verifyPage(data,page);
      if (page>pages) return load(pages);
      output.replaceChildren(pageControls(data,pages,load,n=>{size=n;load();}),
        data.items.length?historyTable('Imported user snapshots',data.items,columns):
          el('p',{class:'rf-message'},search?'No snapshots match this search.':'No user snapshots have been imported.'));
    } catch(error) {
      if (ticket!==turn) return;
      output.replaceChildren(el('p',{class:'rf-form-error',role:'alert'},error.message),
        button('Retry',()=>load(page),{variant:'quiet'}));
    }
  }
  const filters=form([{name:'search',label:'Search snapshots',type:'search',value:search,props:{maxlength:128}}],{
    className:'rf-user-filter-form',
    actions:[button('Search',null,{type:'submit',variant:'primary'}),
      button('Clear',()=>{search='';filters.setValues({search});return load();},{variant:'quiet'})],
    onSubmit:values=>{search=values.search.trim();load();}
  });
  const node=panel('Imported user snapshots',filters,el('p',{class:'rf-chart-caption'},
    'Read only. Each source ID identifies a separate record, even when usernames repeat. Prices have no recorded currency.'),output);
  return {node,ready:load()};
}
