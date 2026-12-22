import {referenceElement as el,referenceButton as button,referencePanel as panel,referenceHeading as heading,
  referenceDialog as dialog,referenceTabs as tabs,referenceTable as table} from './reference-layout.js';

export async function showExpenses({main,request,toast}){
  const path='/company-expenses', host=el('div');
  main.replaceChildren(host);
  let category='All',revision=0;
  const field=(title,node)=>el('label',{class:'rf-field'},title,node);
  const money=(n,c)=>c+' '+(n/100).toLocaleString(undefined,{minimumFractionDigits:2,maximumFractionDigits:2});
  async function load(month){
    const token=++revision;
    const d=await request(path+(month?'?month='+encodeURIComponent(month):''));
    if(token!==revision||host.parentNode!==main)return;
    const {period,today,currency,categories}=d;
    const endpoint=path+'?month='+period;
    const picker=el('input',{type:'month',value:period,min:'2000-01',max:'2099-12','aria-label':'Expense month',
      onchange:()=>{if(picker.value)load(picker.value).catch(e=>{picker.value=period;toast(e.message,true)})}});
    function open(title,fields,label,payload){
      const error=el('div',{role:'alert'});
      const submit=button(label,null,{type:'submit',variant:'primary'});
      const form=el('form',{class:'rf-form'},fields,error,submit);
      const modal=dialog(title,form,{onClose:()=>modal.remove()});
      form.onsubmit=async event=>{
        event.preventDefault();
        if(submit.disabled)return;
        submit.disabled=true;
        try{await request(endpoint,{method:'POST',body:payload()})}
        catch(e){error.textContent=e.message;submit.disabled=false;return}
        modal.close();
        toast('Accounting updated');
        try{await load(period)}catch{toast('Saved. Refresh Accounting to see the change.',true)}
      };
      host.append(modal);modal.showModal();
    }
    function add(){
      const id=crypto.randomUUID();
      const kind=el('select',{},categories.map(c=>el('option',{selected:c===category},c)));
      const payee=el('input',{required:true,maxlength:120,placeholder:'Supplier, landlord or employee'});
      const description=el('input',{maxlength:250,placeholder:'Circuit, office, reference or notes'});
      const amount=el('input',{type:'number',min:'0.01',max:'1000000000',step:'0.01',required:true});
      const due=el('input',{type:'date',required:true,min:period+'-01',max:new Date(Date.UTC(+period.slice(0,4),+period.slice(5),0)).toISOString().slice(0,10),value:today.startsWith(period)?today:period+'-01'});
      const monthly=el('input',{type:'checkbox',checked:['Bandwidth','Rent','Salaries','Company bills'].includes(category)});
      open('Add expense',[field('Category',kind),field('Payee',payee),field('Description',description),field('Amount in '+currency,amount),
        field('First due date',due),el('label',{},monthly,' Repeat monthly until stopped')],'Save expense',
        ()=>({action:'add',id,category:kind.value,payee:payee.value,description:description.value,cents:Math.round(Number(amount.value)*100),currency,due:due.value,monthly:monthly.checked}));
    }
    function actions(r){
      if(r.paid_on)return r.paid_on;
      const info=r.payee+' · '+money(r.cents,r.currency)+' · Due '+r.due;
      return el('div',{},button('Record payment',()=>{
        const date=el('input',{type:'date',value:today,max:today,required:true});
        open('Record payment',[el('strong',{},info),field('Date paid',date),el('small',{},'Records a payment already made. No funds will be transferred.')],
          'Confirm payment',()=>({action:'pay',id:r.id,paid_on:date.value}));
      }),button(r.monthly?'Stop':'Cancel',()=>open(r.monthly?'Stop from '+period+' onward?':'Cancel this expense?',
        [el('strong',{},info),el('p',{},'Earlier months will stay in the ledger.')],'Confirm',()=>({action:'stop',id:r.id}))));
    }
    const content=el('div');
    function draw(){
      const rows=d.rows.filter(r=>category==='All'||r.category===category);
      const overdue=r=>!r.paid_on&&r.due<today;
      const cards=[...new Set(rows.length?rows.map(r=>r.currency):[currency])].map(c=>{
        const bills=rows.filter(r=>r.currency===c);
        const sum=filter=>bills.filter(filter).reduce((n,r)=>n+r.cents,0);
        return el('div',{style:{display:'grid',gridTemplateColumns:'repeat(auto-fit,minmax(145px,1fr))',gap:'8px',margin:'12px 0'}},
          [['Scheduled',sum(()=>true)],['Paid',sum(r=>r.paid_on)],['Outstanding',sum(r=>!r.paid_on)],['Overdue',sum(overdue)]].map(([name,n])=>
            panel(name,el('strong',{style:{display:'block',padding:'10px',fontSize:'17px',color:name==='Overdue'&&n?'#b42318':name==='Paid'?'#087550':'inherit'}},money(n,c)))));
      });
      content.replaceChildren(...cards,panel('Bills due in '+period,table({rows,search:'Search payees or descriptions',emptyText:'No expenses scheduled for this month.',columns:[
        {key:'due',label:'Due date'},{key:'payee',label:'Payee'},{key:'category',label:'Category'},{key:'description',label:'Description'},
        {key:'monthly',label:'Frequency',value:r=>r.monthly?'Monthly':'Once'},
        {key:'cents',label:'Amount',render:r=>money(r.cents,r.currency)},
        {key:'status',label:'Status',value:r=>r.paid_on?'Paid':overdue(r)?'Overdue':'Pending'},
        {key:'paid_on',label:'Paid on / Actions',render:actions}
      ]})));
    }
    const summary=d.results.map(r=>el('div',{style:{display:'grid',gridTemplateColumns:'repeat(auto-fit,minmax(170px,1fr))',gap:'10px',padding:'12px'}},
      [['Reseller income',r.income_cents],['All expenses',r.expenses_cents],['Net profit',r.profit_cents]].map(([title,value],index)=>
        el('div',{},el('small',{},title),el('strong',{style:{display:'block',fontSize:'20px',color:index===2?(value<0?'#b42318':'#087550'):'inherit'}},money(value,r.currency))))));
    host.replaceChildren(heading('Accounting',[picker,button('Add expense',add,'primary')]),
      panel('Monthly result · '+period,summary,el('div',{style:{padding:'0 12px 10px'}},
        el('small',{},'Reseller payments received minus all expenses due this month, including unpaid bills. Category filters only affect the expense list and its totals.'))),
      tabs(['All',...categories],key=>{category=key;draw()},{value:category}),content);
    draw();
  }
  await load();
}
