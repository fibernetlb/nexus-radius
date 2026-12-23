import {shareChangeRatio,accountingLabels,annualRecords,downloadAccounting,downloadStatement,downloadAllStatements,downloadSummaryTransactions} from './accounting-xlsx.js';
import {referenceElement as el,referenceButton as button,referencePanel as panel,referenceHeading as heading,
  referenceDialog as dialog,referenceTabs as tabs,referenceTable as table} from './reference-layout.js';

export function annualTotals(months){
  let income_cents=0,expenses_cents=0;
  for(const row of months){
    income_cents+=row.income_cents??0;
    expenses_cents+=row.expenses_cents??0;
  }
  return {income_cents,expenses_cents,profit_cents:income_cents-expenses_cents};
}

export function shareBarScale(values){
  const min=Math.min(0,...values),max=Math.max(0,...values);
  const span=max-min||1;
  return {zero:(0-min)*100/span,bar:n=>({left:(Math.min(0,n)-min)*100/span,width:Math.abs(n)*100/span})};
}

export function previousSharePeriod(period,yearly,range,preset=''){
  const iso=ms=>new Date(ms).toISOString().slice(0,10);
  const day=86400000;
  const start=range?.start??(yearly?period.slice(0,4)+'-01-01':period+'-01');
  const [y,m]=start.split('-').map(Number);
  const current=Date.parse(start);
  const end=range?.end??iso(Date.UTC(y,yearly?12:m,0));
  let from,to=iso(current-day);
  if(range&&['this-week','this-month','this-year'].includes(preset)){
    const [,month,date]=end.split('-').map(Number);
    if(preset==='this-week'){
      from=iso(current-7*day);
      to=iso(Date.parse(end)-7*day);
    }else{
      const year=preset==='this-year';
      from=iso(Date.UTC(year?y-1:y,year?0:m-2,1));
      const targetMonth=year?month-1:m-2,targetYear=year?y-1:y;
      to=iso(Math.min(Date.UTC(targetYear,targetMonth,date),Date.UTC(targetYear,targetMonth+1,0)));
    }
  }else if(!range||preset==='last-month'||preset==='last-year'){
    const annual=range?preset==='last-year':yearly;
    from=iso(Date.UTC(annual?y-1:y,annual?0:m-2,1));
  }else from=iso(current-(Date.parse(end)-current+day));
  return {start:from,end:to};
}

export function shareSummaryRows(balances,code,yearly){
  const totals=[0,0,0,0];
  const rows=['bandwidth','company','ceo'].map(wallet=>{
    const b=balances.find(r=>r.wallet===wallet&&r.currency===code);
    const source=yearly?b?.year:b;
    const opening=source?.opening??0,income=source?.income??0,expenses=(yearly?source?.expenses:source?.paid)??0;
    const values=[opening,income,expenses,opening+income-expenses];
    values.forEach((n,i)=>{totals[i]+=n});
    return values;
  });
  return [...rows,totals];
}

export async function showExpenses({main,request,toast}){
  const path='/company-expenses', host=el('div');
  main.replaceChildren(host);
  let debtShare='',fixedShare='All shares',fixedAmount=null,compareShares=false,manualComparison=false,comparisonDates=null,summaryYear=false,section='Overview',category='All',revision=0;
  const positions={expenses:{query:'',left:0,top:0},payments:{query:'',left:0,top:0}};
  const field=(title,node)=>el('label',{class:'rf-field'},title,node);
  const money=(n,c)=>c+' '+(n/100).toLocaleString(undefined,{minimumFractionDigits:2,maximumFractionDigits:2});
  async function showPayments(row,month,code){
    const [year,index]=month.id.split('-').map(Number);
    const label=new Date(year,index-1,1).toLocaleString('en',{month:'long'});
    const list=el('div',{},'Loading payments…');
    const popup=dialog(row.name+' · '+label+' '+year,list,{onClose:()=>popup.remove()});
    host.append(popup);
    popup.showModal();
    try{
      const {items,zone}=await request(path+'?'+new URLSearchParams({month:month.id,reseller:row.id,currency:code}));
      if(!popup.open)return;
      const date=new Intl.DateTimeFormat('en-GB',{timeZone:zone,day:'2-digit',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
      const sum=items.reduce((n,r)=>n+r.cents,0);
      list.replaceChildren(heading(money(sum,code)),el('p',{},'Payment dates in '+zone),
        ...(sum!==month.cents||items.length!==month.payments?[el('p',{role:'status'},'Payments changed. Refresh Accounting to update the totals.')]:[]),
        table({rows:items,caption:'Payments received',emptyText:'No payments received this month.',columns:[
          {key:'received',label:'Payment date',render:r=>date.format(new Date(r.received))},
          {key:'cents',label:'Amount',align:'right',render:r=>money(r.cents,code)},
          {key:'method',label:'Payment method',render:r=>r.method.replaceAll('_',' ')}
        ]}));
    }catch(e){list.textContent=e.message}
  }
  function yearChart(d,editBill,resume){
    const year=Number(d.period.slice(0,4));
    const codes=[...new Set(d.annual.flatMap(m=>m.results.map(r=>r.currency)))];
    const series=[['Reseller income','income_cents','#1672bd'],['Expenses','expenses_cents','#ed730e'],['Net profit','profit_cents','#098361']];
    const go=async(month,detail)=>{
      const previous=category;
      category='All';
      try{
        await load(month);
        if(detail){
          const section=host.querySelector('[data-month-detail]');
          section?.focus({preventScroll:true});
          section?.scrollIntoView({block:'center'});
        }
      }catch(e){category=previous;toast(e.message,true)}
    };
    const step=n=>button(n<0?'‹ '+(year-1):(year+1)+' ›',()=>go((year+n)+d.period.slice(4)),{disabled:year+n<2000||year+n>2099});
    const profitTables=[];
    const plots=codes.map(code=>{
      const data=d.annual.map(({month,results})=>({month,...results.find(r=>r.currency===code)}));
      const totals=annualTotals(data);
      function profitBreakdown(reopen){
        const title='Monthly profit · '+year+' · '+code;
        const right={textAlign:'right',whiteSpace:'nowrap',fontVariantNumeric:'tabular-nums'};
        const label=(text,background='#fff')=>el('th',{scope:'row',style:{textAlign:'left',position:'sticky',left:'0',background,color:'#334155'}},text);
        function openMonth(row,name,reopenCategory){
          function section(income){
            const caption=income?'Income by reseller':'Expenses by category';
            const show=detailsFor(income,{id:row.month,name});
            const lines=(income?d.yearIncome:d.yearExpenses)
              .filter(item=>item.currency===code&&item.months?.[row.month])
              .map(item=>({id:item.id,name:item.name,...item.months[row.month]}))
              .sort((a,b)=>b.cents-a.cents||a.name.localeCompare(b.name));
            const total=income?row.income_cents:row.expenses_cents;
            return panel(caption+' · '+money(total??0,code),table({
              rows:lines,onRowClick:show,caption,search:income&&lines.length>10?'Search resellers':false,
              emptyText:income?'No payments received this month.':'No expenses due this month.',
              columns:[{key:'name',label:income?'Reseller':'Category',render:r=>button(r.name+' ↗',()=>show(r),{'aria-haspopup':'dialog'})},
                {key:income?'payments':'bills',label:income?'Payments':'Bills',align:'right'},
                {key:'cents',label:'Amount',align:'right',render:r=>money(r.cents,code)}]
            }));
          }
          const profit=row.profit_cents??0;
          const body=el('div',{},
            el('strong',{style:{color:profit<0?'#b42318':'#087550',fontSize:'18px'}},'Net profit · '+money(profit,code)),
            el('p',{},'Payments received minus bills due this month, including unpaid and scheduled bills.'),
            el('div',{style:{display:'grid',gridTemplateColumns:'repeat(auto-fit,minmax(min(100%,420px),1fr))',gap:'12px'}},
              section(true),section(false)));
          const detail=dialog(name+' '+year+' · '+code,body,{className:'rf-dialog--wide',onClose:()=>detail.remove()});
          host.append(detail);
          detail.showModal();
          if(reopenCategory){
            const item=d.yearExpenses.find(r=>r.currency===code&&r.id===reopenCategory);
            if(item?.months?.[row.month])detailsFor(false,{id:row.month,name})({...item,...item.months[row.month]});
          }
        }
        function amounts(row){
          return series.map(([,key],index)=>{
            const n=row[key]??0;
            return el('td',{style:{...right,...(index===2?{fontWeight:'700',color:n<0?'#b42318':n>0?'#087550':'#475569'}:{})}},money(n,code));
          });
        }
        const grid=el('table',{class:'rf-table','aria-label':title,style:{width:'100%'}},
          el('thead',{},el('tr',{},el('th',{scope:'col'},'Month'),series.map(([name])=>el('th',{scope:'col',style:right},name)))),
          el('tbody',{},data.map((row,i)=>{
            const name=new Date(year,i,1).toLocaleString('en',{month:'long'});
            const open=()=>openMonth(row,name);
            return el('tr',{class:'rf-clickable-row',style:{cursor:'pointer'},onclick:e=>{if(!e.target.closest('button'))open()}},
              label(button(name,open,{'aria-haspopup':'dialog',title:'View '+name+' income and expenses'})),amounts(row));
          })),
          el('tfoot',{style:{fontWeight:'700',background:'#fff1df'}},el('tr',{},label('Total '+year,'#fff1df'),amounts(totals))));
        const content=el('div',{},el('p',{},'Income includes payments received. Expenses include all bills due, including unpaid and scheduled bills.'),
          el('div',{style:{overflowX:'auto',maxWidth:'100%'}},grid));
        const modal=dialog(title,content,{className:'rf-dialog--wide',onClose:()=>modal.remove()});
        host.append(modal);
        modal.showModal();
        if(reopen)openMonth(data.find(r=>r.month===reopen.id),reopen.name,reopen.category);
      }
      function detailsFor(income,selected){
        return async function details(row){
          const payments=month=>showPayments(row,month,code);
          if(income&&selected)return payments({...row,id:selected.id,month:selected.name});
          const periodLabel=selected?selected.name+' '+year:String(year);
          const body=el('div',{},'Loading…');
          const detail=dialog(row.name+' · '+periodLabel,body,{className:income?'':'rf-dialog--wide',onClose:()=>detail.remove()});
          host.append(detail);
          detail.showModal();
          try{
            let items,columns;
            const edit=r=>editBill(r,selected??{id:r.due.slice(0,7),yearly:true});
            if(income){
              items=d.annual.map(({month},i)=>({id:month,month:new Date(year,i,1).toLocaleString('en',{month:'long'}),
                payments:0,cents:0,...row.months[month]}));
              columns=[{key:'month',label:'Month',render:r=>button(r.month+' ↗',()=>payments(r))},{key:'payments',label:'Payments',align:'right'}];
            }else{
              const data=await request(path+'?'+new URLSearchParams({month:selected?.id??d.period,category:row.id,currency:code,scope:selected?'month':'year'}));
              if(!detail.open)return;
              items=data.items;
              columns=[{key:'due',label:'Due date'},{key:'payee',label:'Payee',render:r=>button(r.payee+' ↗',()=>edit(r),{'aria-haspopup':'dialog'})},{key:'description',label:'Description'},
                {key:'monthly',label:'Frequency',value:r=>r.monthly?'Monthly':'Once'},
                {key:'status',label:'Status',value:r=>r.paid_on?'Paid':r.due<data.today?'Overdue':'Pending'},
                {key:'paid_on',label:'Paid on'}];
            }
            columns.push({key:'cents',label:income?'Total paid':'Amount',align:'right',render:r=>money(r.cents,code)});
            const sum=items.reduce((n,r)=>n+r.cents,0);
            body.replaceChildren(heading(money(sum,code)),el('p',{},income?'Monthly payments received':'All bills due in '+periodLabel),
              ...(sum!==row.cents?[el('p',{role:'status'},'The ledger changed. Refresh Accounting to update the totals.')]:[]),
              table({rows:items,columns,onRowClick:income?payments:edit,rowKey:r=>income?r.id:r.id+'-'+r.due,caption:row.name+' · '+periodLabel,
                pagination:!income,pageSize:income?12:15,search:income?false:'Search expenses'}));
          }catch(e){body.textContent=e.message}
        };
      }
      function breakdown(income,reopenCategory){
        const title=income?'Income by reseller':'Expenses by category';
        const rows=(income?d.yearIncome:d.yearExpenses).filter(r=>r.currency===code).sort((a,b)=>b.cents-a.cents||a.name.localeCompare(b.name));
        const total=income?totals.income_cents:totals.expenses_cents;
        const details=detailsFor(income);
        const content=el('div',{},heading(money(total,code)),
          el('p',{},income?'Payments received during '+year+'.':'All bills due in '+year+', including unpaid and scheduled expenses.'),
          table({rows,onRowClick:details,caption:title,search:income?'Search resellers':false,emptyText:income?'No reseller payments this year.':'No expenses this year.',
            columns:[{key:'name',label:income?'Reseller':'Category',render:r=>button(r.name+' ↗',()=>details(r))},
              {key:'count',label:income?'Payments':'Bills',align:'right'},
              {key:'cents',label:income?'Total paid':'Total expenses',align:'right',render:r=>money(r.cents,code)}]}));
        const modal=dialog(title+' · '+year,content,{onClose:()=>modal.remove()});
        host.append(modal);
        modal.showModal();
        const target=rows.find(r=>r.id===reopenCategory);
        if(target)details(target);
      }
      if(resume?.currency===code)queueMicrotask(()=>{
        if(!host.isConnected)return;
        if(resume.yearly)breakdown(false,resume.category);
        else profitBreakdown(resume);
      });
      const cards=el('div',{'data-year-totals':code,role:'group','aria-label':year+' totals in '+code,
        style:{display:'grid',gridTemplateColumns:'repeat(auto-fit,minmax(min(100%,180px),1fr))',gap:'8px',marginBottom:'14px'}},
        series.map(([,key,color],index)=>{
          const value=totals[key],accent=value<0?'#b42318':color;
          return el('button',{type:'button','aria-haspopup':'dialog',onclick:()=>index===2?profitBreakdown():breakdown(index===0),
            style:{textAlign:'left',border:'none',cursor:'pointer',padding:'10px 12px',background:'#f7f9fb',borderRadius:'6px',borderLeft:'3px solid '+accent}},
            el('small',{style:{color:'#475569'}},year+' · '+['Total income','Total expenses','Net profit'][index]+ ' ↗'),
            el('strong',{style:{display:'block',fontSize:'19px',fontVariantNumeric:'tabular-nums',overflowWrap:'anywhere',color:index===1?'#a34c08':accent}},money(value,code)));
        }));
      const shortMonths=data.map((_,i)=>new Date(year,i,1).toLocaleString('en',{month:'short'}));
      const pin={position:'sticky',left:'0',zIndex:2,minWidth:'98px',textAlign:'left',background:'#fff',color:'#263447'};
      const right={textAlign:'right',whiteSpace:'nowrap',fontVariantNumeric:'tabular-nums'};
      const fmt=n=>(n/100).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2});
      const profitGrid=el('table',{class:'rf-table','aria-label':'Yearly net profit '+year+' '+code,style:{width:'100%',tableLayout:'auto'}},
        el('thead',{},el('tr',{},el('th',{scope:'col',style:{...pin,background:'#f1f5f9'}},code),
          [...shortMonths,'Year total'].map((name,i)=>el('th',{scope:'col',style:{...right,color:'#243044',background:data[i]?.month===d.period?'#ffedd5':'#f1f5f9'}},name)))),
        el('tbody',{},series.map(([,key],index)=>{
          const title=['Income','Expenses','Net profit'][index];
          return el('tr',{},el('th',{scope:'row',style:pin},title),[...data,totals].map((row,i)=>{
            const n=row[key]??0;
            const [color,background]=index===0?['#115588','#e6f3ff']:index===1?['#974609','#fff1df']:
              n<0?['#a72621','#ffebeb']:['#086043','#e4f6ed'];
            const name=i===12?'Year total':new Date(year,i,1).toLocaleString('en',{month:'long'});
            return el('td',{style:{...right,padding:'3px'}},el('button',{type:'button','aria-haspopup':'dialog',
              'aria-label':name+' · '+title+' · '+money(n,code),title:name+' · '+title+' · '+money(n,code),
              onclick:()=>i<12?profitBreakdown({id:row.month,name}):index===2?profitBreakdown():breakdown(index===0),
              style:{...right,cursor:'pointer',width:'100%',minWidth:'76px',border:i===12?'1px solid '+color:'1px solid transparent',
                borderRadius:'4px',background,color,fontWeight:i===12||index===2?'700':'500',padding:'8px 6px'}},fmt(n)));
          }));
        })));
      profitTables.push(panel('Net profit · '+year+' · '+code,
        el('small',{style:{display:'block',padding:'8px 12px'}},'Select a monthly amount for details. Expenses include unpaid and scheduled bills.'),
        el('div',{tabindex:0,style:{overflowX:'auto',maxWidth:'100%'}},profitGrid)));
      const values=data.flatMap(r=>series.map(([,k])=>r[k]||0));
      const high=Math.max(0,...values),low=Math.min(0,...values);
      const range=high-low||1,zero=-low/range*100;
      const info=el('div',{style:{fontSize:'12px',padding:'8px 0',fontVariantNumeric:'tabular-nums'}});
      const plot=el('div',{style:{display:'grid',gridTemplateColumns:'repeat(12,minmax(0,1fr))',minWidth:'552px',gap:'2px'}});
      const active=data.find(r=>r.month===d.period);
      function describe(r){
        return r.month+'   ·   '+series.map(([name,key])=>name+' '+money(r[key]||0,code)).join('   ·   ');
      }
      info.textContent=describe(active);
      data.forEach((r,i)=>{
        const selected=r.month===d.period;
        const label=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][i];
        const bars=series.map(([,key,color])=>{
          const n=r[key]||0;
          return el('span',{style:{position:'relative',width:'24%',maxWidth:'22px',height:'100%'}},
            el('span',{style:{position:'absolute',left:'0',right:'0',bottom:(zero+Math.min(0,n)/range*100)+'%',
              height:Math.abs(n)/range*100+'%',background:n<0?'#c63736':color,borderRadius:'3px'}}));
        });
        const read=()=>{info.textContent=describe(r)};
        const clear=()=>{info.textContent=describe(active)};
        plot.append(el('button',{type:'button','aria-label':describe(r),'aria-pressed':String(selected),'data-month':r.month,
          onmouseenter:read,onfocus:read,onmouseleave:clear,onblur:clear,onclick:()=>go(r.month,true),
          style:{background:selected?'#fff1df':'#f7f9fb',color:selected?'#9a4200':'#334155',fontSize:'12px',fontWeight:'600',
            padding:'7px 0',border:selected?'1px solid #ed730e':'1px solid transparent',borderRadius:'5px',cursor:'pointer'}},
          el('span',{style:{display:'flex',position:'relative',justifyContent:'center',gap:'3%',height:'156px',marginBottom:'7px'}},
            el('span',{style:{position:'absolute',bottom:zero+'%',width:'100%',height:'1px',background:'#8995a3'}}),bars),label));
      });
      const axis=el('div',{style:{position:'relative',height:'156px',marginTop:'8px',minWidth:'64px',fontSize:'11px',color:'#526275'}});
      for(const n of new Set([high,0,low])){
        if(n===0&&high&&low&&Math.min(high,-low)/range<0.09)continue;
        axis.append(el('span',{style:{position:'absolute',right:'6px',bottom:(n-low)/range*100+'%',transform:'translateY(50%)'}},
          (n/100).toLocaleString('en-US',{notation:'compact',maximumFractionDigits:2})));
      }
      return el('div',{style:{padding:'8px 12px'}},cards,
        el('div',{style:{display:'flex',gap:'12px',flexWrap:'wrap',marginBottom:'8px',fontSize:'12px'}},el('strong',{},code),
          [...series,['Loss','','#c63736']].map(([name,,color])=>el('span',{},el('b',{style:{color}},'■ '),name))),
        el('div',{style:{display:'flex',minWidth:'0'}},axis,el('div',{style:{overflowX:'auto',flex:'1',minWidth:'0'}},plot)),info);
    });
    return [panel({title:'Income, expenses and profit · '+year,actions:[step(-1),step(1)]},plots,
      el('small',{style:{display:'block',padding:'0 12px 10px'}},'Select a month for details. Yearly totals include future scheduled expenses. Income includes only payments received.')),...profitTables];
  }

  function annualTable(d,editBill){
    const income=!editBill;
    const position=income?positions.payments:positions.expenses;
    const subject=income?'reseller payments':'expenses';
    const fields=income?['Reseller','Currency']:['Payee','Category','Description','Frequency','Currency'];
    const year=d.period.slice(0,4);
    const months=d.annual.map(r=>r.month);
    const search=el('input',{type:'search',value:position.query,placeholder:income?'Search resellers':'Search expenses','aria-label':'Search yearly '+subject,style:{maxWidth:'100%'}});
    const pin={position:'sticky',left:'0',zIndex:'2',background:'#fff',textAlign:'left',color:'#243044',minWidth:'130px',maxWidth:'190px',whiteSpace:'normal',overflowWrap:'anywhere'};
    const numeric={textAlign:'right',fontVariantNumeric:'tabular-nums',whiteSpace:'nowrap'};
    const labels=[...fields,...months.map((_,i)=>new Date(+year,i,1).toLocaleString('en',{month:'short'})),'Year total'];
    const body=el('tbody'),foot=el('tfoot');
    const grid=el('table',{class:'rf-table','aria-label':'Yearly '+subject+' '+year,style:{minWidth:'100%',width:'max-content',tableLayout:'auto'}},
      el('thead',{},el('tr',{},labels.map((text,i)=>el('th',{scope:'col',style:{...(i===0?pin:{}),position:'sticky',top:'0',zIndex:i===0?'4':'3',background:i>=fields.length&&months[i-fields.length]===d.period?'#ffedd5':'#f1f5f9',color:'#263447',textAlign:i>=fields.length?'right':'left'}},text)))),body,foot);
    const view=el('div',{tabindex:0,style:{overflow:'auto',maxHeight:'55vh',maxWidth:'100%'},
      onscroll:e=>{position.left=e.target.scrollLeft;position.top=e.target.scrollTop}},grid);
    const records=annualRecords(d,income);
    const number=n=>(n/100).toLocaleString(undefined,{minimumFractionDigits:2,maximumFractionDigits:2});
    function paymentCell(row,month){
      const {cents=0,payments=0}=row.months[month]??{};
      const hint=row.name+' · '+month+' · '+money(cents,row.currency);
      return el('td',{style:{...numeric,padding:'3px'}},el('button',{type:'button','aria-haspopup':'dialog',
        'aria-label':hint,title:hint,onclick:()=>showPayments(row,{id:month,cents,payments},row.currency),
        style:{cursor:'pointer',width:'100%',minWidth:'76px',textAlign:'right',border:'none',borderRadius:'4px',
          padding:'5px 7px',background:payments?'#e6f3ff':'#f5f7fa',color:payments?'#115588':'#526275'}},
        el('strong',{},number(cents)),el('small',{style:{display:'block'}},payments+(payments===1?' payment':' payments'))));
    }
    function cell(b){
      if(!b)return el('td',{style:numeric},'—');
      const paid=!!b.paid_on,late=!paid&&b.due<d.today;
      const status=paid?'Paid':late?'Overdue':'Pending';
      const hint=b.payee+' · '+b.category+' · '+b.due+' · '+money(b.cents,b.currency)+' · '+status+(paid?' '+b.paid_on:'');
      return el('td',{style:{...numeric,padding:'3px'}},el('button',{type:'button',title:hint,'aria-label':hint,'aria-haspopup':'dialog',
        onclick:()=>editBill(b),style:{cursor:'pointer',display:'block',width:'100%',minWidth:'72px',border:'none',borderRadius:'4px',padding:'5px 7px',textAlign:'right',
          background:paid?'#e4f6ed':late?'#ffebeb':'#fff3da',color:paid?'#086043':late?'#a72621':'#854900'}},
          el('strong',{},number(b.cents)),el('small',{style:{display:'block'}},status)));
    }
    function render(){
      const q=position.query.trim().toLowerCase();
      const rows=records.filter(r=>[r.payee,r.category,r.description,r.frequency,r.currency].join(' ').toLowerCase().includes(q));
      body.replaceChildren(...rows.map(r=>el('tr',{},el('th',{scope:'row',style:pin},r.payee),
        income?[]:[el('td',{},r.category),el('td',{style:{whiteSpace:'normal',maxWidth:'200px',overflowWrap:'anywhere'}},r.description||'—'),
        el('td',{},r.frequency)],el('td',{},r.currency),months.map(m=>income?paymentCell(r,m):cell(r.months[m])),el('td',{style:numeric},el('strong',{},number(r.total))))));
      if(!rows.length)body.append(el('tr',{},el('td',{colspan:labels.length},income?'No matching resellers.':q?'No matching expenses.':'No bills scheduled for '+year+'.')));
      foot.replaceChildren(...[...new Set(rows.map(r=>r.currency))].map(code=>{
        const group=rows.filter(r=>r.currency===code);
        const sum=key=>number(group.reduce((n,r)=>n+(key?r.months[key]?.cents??0:r.total),0));
        return el('tr',{style:{fontWeight:'700',background:'#fff1df'}},el('th',{scope:'row',style:{...pin,background:'#fff1df'}},(q?'Filtered ':'Total ')+code),
          el('td',{colspan:fields.length-1}),[...months,null].map(m=>el('td',{style:numeric},sum(m))));
      }));
    }
    search.oninput=()=>{position.query=search.value;render()};
    render();
    queueMicrotask(()=>{view.scrollLeft=position.left;view.scrollTop=position.top});
    return panel({title:(income?'Reseller payments · ':'All expenses · ')+year,actions:[search]},el('small',{style:{display:'block',padding:'8px 12px'}},income?'Select a monthly amount to see individual payments. Totals are separate for each currency.':'Select an amount to edit that month or record a payment. Totals include outstanding bills.'),view);
  }

  async function load(month,resume,notice=''){
    const token=++revision;
    const d=accountingLabels(await request(path+(month?'?month='+encodeURIComponent(month):'')));
    if(token!==revision||host.parentNode!==main)return;
    const {period,today,currency,categories}=d;
    const monthlyPayments=row=>showPayments(row,{id:period,cents:row.cents,payments:row.payments},row.currency);
    const endpoint=path+'?month='+period;
    const picker=el('input',{type:'month',value:period,min:'2000-01',max:'2099-12','aria-label':'Expense month',
      onchange:()=>{if(picker.value)load(picker.value).catch(e=>{picker.value=period;toast(e.message,true)})}});
    function editQuantity(r,selected){
      const month=r.due.slice(0,7),{type,quantity,price}=r.pricing;
      const input=el('input',{type:'number',required:true,min:'0.001',max:'1000000000',step:'0.001',value:quantity/1000});
      const result=el('strong',{style:{display:'block',fontSize:'22px',color:'#087550'}});
      const unitPrice=el('input',{type:'number',required:true,min:'0.0001',max:'1000000000',step:'0.0001',value:price/10000});
      let q,cents,units;
      function calculate(){
        input.setCustomValidity('');
        q=Math.round(input.valueAsNumber*1000);
        units=Math.round(unitPrice.valueAsNumber*10000);
        cents=input.validity.valid&&unitPrice.validity.valid?Number((BigInt(units)*BigInt(q)+50000n)/100000n):0;
        result.textContent=cents?money(cents,r.currency):'—';
        if(cents<1||cents>1e11)input.setCustomValidity('Check the quantity and payment amount.');
      }
      unitPrice.oninput=input.oninput=calculate;
      calculate();
      const error=el('div',{role:'alert'});
      const save=button('Save for '+month,null,{type:'submit',variant:'primary'});
      const form=el('form',{class:'rf-form'},
        el('div',{},el('strong',{},r.payee),el('div',{},type)),
        field('Price per Mbps ('+r.currency+')',unitPrice),
        field('Bandwidth quantity (Mbps)',input),
        el('div',{'aria-live':'polite',style:{background:'#f0f8f6',padding:'12px',borderRadius:'8px'}},'Monthly payment',result),
        el('small',{},'Only this month changes. Other months and the supplier default price stay the same.'),error,save);
      const modal=dialog('Bandwidth · '+month,form,{onClose:()=>modal.remove()});
      form.onsubmit=async event=>{
        event.preventDefault();
        if(save.disabled)return;
        save.disabled=true;
        try{await request(path+'?month='+month,{method:'POST',body:{action:'quantity',id:r.id,revision:r.revision,quantity_milli:q,price_units:units,cents}})}
        catch(e){save.disabled=false;error.textContent=e.message;return}
        modal.close();
        toast('Bandwidth updated for '+month);
        try{await load(period,selected?{...selected,currency:r.currency,category:r.category}:undefined)}
        catch{toast('Saved. Refresh Accounting to see the change.',true)}
      };
      host.append(modal);modal.showModal();
    }
    function editBill(r,selected){
      const month=selected?.id??r.due.slice(0,7);
      const input=props=>el('input',props);
      const kind=el('select',{},[...new Set([...categories,r.category])].map(c=>el('option',{selected:c===r.category},c)));
      const payee=input({required:true,maxlength:120,value:r.payee});
      const description=input({maxlength:250,value:r.description});
      const amount=input({type:'number',step:'0.01',min:'0.01',max:'1000000000',required:true,value:(r.cents/100).toFixed(2),disabled:!!r.paid_on});
      const due=input({type:'date',required:true,min:month+'-01',max:new Date(Date.UTC(+month.slice(0,4),+month.slice(5),0)).toISOString().slice(0,10),value:r.due});
      const error=el('div',{role:'alert'});
      const save=button('Save changes',null,{type:'submit',variant:'primary'});
      const date=input({type:'date',value:today,max:today,required:true});
      const pay=button('Mark as paid',null,{type:'submit'});
      const recurring=(section===fixed||staff())&&r.monthly&&!selected;
      const employee=staff()&&recurring;
      const scope=recurring&&!r.paid_on?el('select',{},el('option',{value:'month'},'This month only'),el('option',{value:'onward'},'This month onward')):null;
      const saved=!r.paid_on?shareChoice(r.saved_wallet):null;
      const form=el('form',{class:'rf-form'},scope?[field('Apply changes to',scope),el('small',{},'Later monthly overrides and scheduled changes are preserved.')]:r.monthly?el('small',{},'Only this month will change.'):null,
        r.pricing&&!r.paid_on?button('Change price or quantity',()=>{modal.close();editQuantity(r,selected)}):null,
        employee?null:field('Category',kind),field(employee?'Employee name':'Payee',payee),field(employee?'Role or notes':'Description',description),field((employee?'Monthly salary in ':'Amount in ')+r.currency,amount),field('Due date',due),saved?field('Payment share',saved):null,save);
      const wallet=paymentWallet(r);
      const receipt=el('form',{class:'rf-form'},field('Date paid',date),wallet.field,el('small',{},'Records '+money(r.cents,r.currency)+' without transferring funds.'),pay);
      const modal=dialog((employee?'Edit employee · ':recurring?'Edit fixed payment · ':'Edit expense · ')+month,el('div',{},form,r.paid_on?el('p',{},'Paid on '+r.paid_on):receipt,error),{onClose:()=>modal.remove()});
      let busy=false;
      const changes=()=>({...(saved&&(saved.value||null)!==r.saved_wallet?{saved_wallet:saved.value||null}:{}),category:kind.value,payee:payee.value,description:description.value,cents:Math.round(Number(amount.value)*100),due:due.value});
      async function submit(event){
        event.preventDefault();
        if(busy)return;
        const paying=event.currentTarget===receipt,values=changes();
        if(paying&&Object.entries(values).some(([k,v])=>v!==r[k])){
          error.textContent='Save your edits before recording payment.';
          return;
        }
        busy=save.disabled=pay.disabled=true;
        const body={id:r.id,revision:r.revision,...(paying?{action:'pay',...wallet.data(),paid_on:date.value}:{action:'edit',previous_paid_on:r.paid_on,...(scope?{onward:scope.value==='onward'}:{}),...values})};
        try{await request(path+'?month='+month,{method:'POST',body})}
        catch(e){busy=save.disabled=pay.disabled=false;error.textContent=e.message;return}
        modal.close();
        const message=paying?'Payment recorded':'Expense updated';
        if(selected)toast(message);
        try{
          const nextCategory=paying?r.category:values.category;
          if(!selected&&category!=='All'){category=nextCategory;if(categories.includes(section))section=nextCategory;}
          await load(period,selected?{...selected,currency:r.currency,category:nextCategory}:undefined,selected?'':message);
        }
        catch{toast('Saved. Refresh Accounting to see the change.',true)}
      }
      form.onsubmit=receipt.onsubmit=submit;
      host.append(modal);
      modal.showModal();
    }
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
    const fixed='Fixed monthly payments';
    const categoryList=d.categoryList??categories.map(name=>({name,category_key:name}));
    const salary=categoryList.find(c=>c.category_key==='Salaries'&&!c.archived)?.name;
    const staff=()=>!!salary&&section===salary;
    const bandwidth=categoryList.find(c=>c.category_key==='Bandwidth'&&!c.archived)?.name;
    function editCategory(row,operation=row?'edit':'add'){
      const name=el('input',{required:true,maxlength:60,value:row?.name??'',placeholder:'Expense category'});
      const remove=operation==='remove',restore=operation==='restore';
      const title=remove?'Remove category':restore?'Restore category':row?'Edit category':'Add category';
      open(title,remove||restore?[el('strong',{},row.name),el('p',{},remove?
        'Hide this category from new expenses and tabs? Existing expenses and recurring payments will continue. You can restore it later.':
        'Show this category in Accounting again?')]:[field('Category name',name)],
        remove?'Remove':restore?'Restore':'Save',()=>({action:'category',operation,id:row?.id??crypto.randomUUID(),revision:row?.revision??0,name:name.value}));
    }
    function categoryPanel(){
      return panel({title:'Expense categories',actions:[button('Add category',()=>editCategory(),'primary')]},
        table({rows:categoryList,search:'Search categories',rowKey:r=>r.id,columns:[
          {key:'name',label:'Category',render:r=>el('strong',{},r.name)},
          {key:'archived',label:'Status',render:r=>el('span',{class:'rf-status'+(r.archived?' is-warning':'')},r.archived?'Removed':'Active')},
          {key:'actions',label:'Actions',render:r=>el('div',{style:{display:'flex',gap:'5px',flexWrap:'wrap'}},
            button('Edit',()=>editCategory(r)),button(r.archived?'Restore':'Remove',()=>editCategory(r,r.archived?'restore':'remove')))}
        ]}));
    }
    const allEntries=d.directory??[],directory=allEntries.filter(r=>!r.archived);
    function changeStatus(row){
      const action=row.archived?'Restore':'Remove';
      const label=row.kind==='supplier'?'supplier':'bandwidth type';
      open(action+' '+label,[el('strong',{},row.name),el('p',{},row.archived?
        'Show this entry again? Saved prices return when both the supplier and bandwidth type are active.':
        'Hide this entry and its prices from new bills? Existing expenses and recurring payments will continue. You can restore it later.')],
        action,()=>({action:'directory-status',id:row.id,kind:row.kind,revision:row.revision,archived:!row.archived}));
    }
    function entry(kind,row){
      const supplier=kind==='supplier';
      const name=el('input',{required:true,maxlength:120,value:row?.name??'',placeholder:supplier?'Company name':'Example: International transit'});
      const notes=el('input',{maxlength:250,value:row?.notes??'',placeholder:supplier?'Contact or account reference':'Capacity, terms or reference'});
      open((row?'Edit ':'Add ')+(supplier?'supplier':'bandwidth type'),[field('Name',name),field('Notes',notes)],'Save',
        ()=>({action:'directory',id:row?.id??crypto.randomUUID(),revision:row?.revision??0,kind,name:name.value,notes:notes.value}));
    }
    function catalog(kind){
      const supplier=kind==='supplier';
      const label=supplier?'supplier':'bandwidth type';
      const rows=allEntries.filter(r=>r.kind===kind);
      return panel({title:section,actions:[button('Add '+label,()=>entry(kind),'primary')]},
        table({rows,search:'Search '+section.toLowerCase(),emptyText:'No '+section.toLowerCase()+' yet.',columns:[
          {key:'name',label:supplier?'Supplier':'Bandwidth type',render:r=>
            el('div',{style:{whiteSpace:'normal',overflowWrap:'anywhere'}},
              r.archived?el('strong',{},r.name):button(r.name,()=>entry(kind,r),{style:{maxWidth:'100%',height:'auto',whiteSpace:'normal'}}),
              el('small',{style:{display:'block',margin:'3px 0',color:'#526275'}},r.notes))},
          {key:'archived',label:'Status',render:r=>el('span',{class:'rf-status'+(r.archived?' is-warning':'')},r.archived?'Removed':'Active')},
          {key:'actions',label:'Actions',render:r=>r.archived?button('Restore',()=>changeStatus(r)):
            el('div',{style:{display:'flex',gap:'5px',flexWrap:'wrap'}},button('Edit',()=>entry(kind,r)),
              button('Remove',()=>changeStatus(r)),button('Add bill',()=>add(r)))}
        ]}));
    }
    const rates=d.rates??[];
    const priceLabel=r=>currency+' '+(r.price_units/10000).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:4});
    function editPrice(row){
      function pick(type){
        return el('select',{required:true,disabled:!!row},el('option',{value:''},'Choose '+(type==='supplier'?'supplier':'bandwidth type')),
          directory.filter(r=>r.kind===type).map(r=>el('option',{value:r.id,selected:r.id===row?.[type]},r.name)));
      }
      const supplier=pick('supplier'),bandwidth=pick('bandwidth');
      const price=el('input',{type:'number',min:'0.0001',max:'1000000000',step:'0.0001',required:true,value:row?row.price_units/10000:''});
      open(row?'Edit bandwidth price':'Add bandwidth price',[field('Supplier',supplier),field('Bandwidth type',bandwidth),
        field('Monthly price per Mbps in '+currency,price),el('small',{},'New bills use this price. Existing schedules keep their original amounts.')],
        'Save price',()=>({action:'rate',id:row?.id??crypto.randomUUID(),revision:row?.revision??0,supplier:supplier.value,
          bandwidth:bandwidth.value,price_units:Math.round(price.valueAsNumber*10000),currency}));
    }
    function changePriceStatus(row){
      const action=row.archived?'Restore':'Remove';
      open(action+' bandwidth price',[el('strong',{},row.supplier_name+' / '+row.type_name),
        el('p',{},priceLabel(row)+' per Mbps'),el('p',{},row.archived?
          'Use this price for new bills again?':'Hide this price from new bills? Existing bills and monthly overrides will stay unchanged.')],
        action,()=>({action:'rate-status',id:row.id,revision:row.revision,currency,archived:!row.archived}));
    }
    function priceList(){
      const missing=['supplier','bandwidth'].find(k=>!directory.some(r=>r.kind===k));
      if(missing)return panel('Bandwidth prices',button(missing==='supplier'?'Add supplier':'Add bandwidth type',()=>entry(missing),'primary'));
      return panel({title:'Bandwidth prices',actions:[button('Add price',()=>editPrice(),'primary')]},
        table({rows:[...rates,...(d.removedRates??[])],rowKey:r=>r.id,search:'Search suppliers or types',emptyText:'Add a monthly price per Mbps for a supplier and bandwidth type.',columns:[
          {key:'supplier_name',label:'Supplier / type',render:r=>el('div',{style:{whiteSpace:'normal',overflowWrap:'anywhere'}},r.supplier_name,el('br'),el('small',{},r.type_name),r.archived?el('div',{class:'rf-status is-warning'},'Removed'):null)},
          {key:'price_units',label:'Price / Mbps',render:r=>r.archived?priceLabel(r):button(priceLabel(r),()=>editPrice(r),{title:'Edit price'})},
          {key:'actions',label:'Actions',render:r=>r.archived?button('Restore',()=>changePriceStatus(r)):
            el('div',{style:{display:'flex',gap:'5px',flexWrap:'wrap'}},button('Edit',()=>editPrice(r)),
              button('Remove',()=>changePriceStatus(r)),button('Add bill',()=>add(r)))}
        ]}));
    }
    function add(source){
      const recurring=(section===fixed||staff());
      if(!categories.length){editCategory();return}
      if(source&&!bandwidth){toast('Restore the bandwidth category in Categories first.',true);return}
      const chosen=source?bandwidth:category;
      const id=crypto.randomUUID();
      const kind=el('select',{},categories.map(c=>el('option',{selected:c===chosen},c)));
      const payee=el('input',{required:true,maxlength:120,placeholder:'Supplier, landlord or employee'});
      const description=el('input',{maxlength:250,placeholder:'Circuit, office, reference or notes'});
      const amount=el('input',{type:'number',min:'0.01',max:'1000000000',step:'0.01',required:true});
      const due=el('input',{type:'date',required:true,min:period+'-01',max:new Date(Date.UTC(+period.slice(0,4),+period.slice(5),0)).toISOString().slice(0,10),value:today.startsWith(period)?today:period+'-01'});
      const monthly=el('input',{type:'checkbox',checked:recurring||!!source||categoryList.some(c=>c.name===category&&['Bandwidth','Rent','Salaries','Company bills'].includes(c.category_key))});
      const choiceWallet=shareChoice();
      if(staff()){
        payee.placeholder='Employee name';
        description.placeholder='Role or notes';
        open('Add employee',[field('Employee name',payee),field('Role or notes',description),field('Monthly salary in '+currency,amount),field('First payday',due),field('Payment share',choiceWallet),
          el('small',{},'Salary repeats monthly. Record each payment separately.')],'Save employee',
          ()=>({action:'add',id,category:salary,payee:payee.value,description:description.value,cents:Math.round(Number(amount.value)*100),currency,due:due.value,monthly:true,saved_wallet:choiceWallet.value||null}));
        return;
      }
      const choices={};
      const quantity=el('input',{type:'number',min:'0.001',step:'0.001',max:'1000000000',placeholder:'Enter Mbps'});
      const unit=el('strong'),total=el('strong',{style:{fontSize:'20px',color:'#087550'}});
      const calculation=el('div',{style:{padding:'12px',background:'#f2f6fa',borderRadius:'8px',gridColumn:'1 / -1'}},
        unit,field('Bandwidth quantity (Mbps)',quantity),el('div',{'aria-live':'polite'},'Monthly payment ',total));
      let active;
      function calculate(){
        quantity.setCustomValidity('');
        const q=Math.round(quantity.valueAsNumber*1000);
        const cents=active&&quantity.validity.valid&&q>0?Number((BigInt(active.price_units)*BigInt(q)+50000n)/100000n):0;
        amount.value=cents?(cents/100).toFixed(2):'';
        total.textContent=cents?money(cents,currency):'—';
        quantity.setCustomValidity('');
        if(q>0&&quantity.validity.valid&&(!cents||cents>1e11))quantity.setCustomValidity('Monthly payment must be between 0.01 and 1,000,000,000.');
      }
      function refreshPrice(){
        const before=active;
        active=kind.value===bandwidth&&rates.find(r=>r.supplier===choices.supplier.value&&r.bandwidth===choices.bandwidth.value);
        quantity.disabled=!active;
        quantity.required=!!active;
        calculation.style.display=active?'block':'none';
        payee.parentElement.style.display=description.parentElement.style.display=active?'none':'';
        amount.disabled=!!active;
        amountField.style.display=active?'none':'';
        if(active){
          unit.textContent=priceLabel(active)+' per Mbps';
          monthly.checked=true;
          calculate();
        }else if(before)amount.value='';
      }
      const amountField=field('Amount in '+currency,amount);
      quantity.oninput=()=>{quantity.setCustomValidity('');calculate()};
      kind.onchange=refreshPrice;
      function choice(type,target,label){
        const options=directory.filter(r=>r.kind===type);
        const select=el('select',{},el('option',{value:''},'Enter manually'),options.map(r=>el('option',{value:r.id},r.name)));
        choices[type]=select;
        select.onchange=()=>{
          target.value=options.find(r=>r.id===select.value)?.name??'';
          if(type==='bandwidth'&&select.value&&bandwidth)kind.value=bandwidth;
        };
        target.addEventListener('input',()=>{select.value=''});
        if(source?.kind===type){select.value=source.id;select.onchange()}
        if(source?.price_units){select.value=source[type];select.onchange()}
        select.addEventListener('change',refreshPrice);
        target.addEventListener('input',refreshPrice);
        return options.length?[field(label,select)]:[];
      }
      const suppliers=choice('supplier',payee,'Supplier'),types=choice('bandwidth',description,'Bandwidth type');
      const payeeField=field('Payee',payee),typeField=field('Description',description);
      refreshPrice();
      const shareField=field('Payment share',choiceWallet);
      open(recurring?'Add fixed monthly payment':'Add expense',[field('Category',kind),
        ...suppliers,payeeField,...types,typeField,calculation,amountField,
        field('First due date',due),shareField,recurring?el('small',{},'Repeats monthly until stopped. Record each payment separately.'):el('label',{},monthly,' Repeat monthly until stopped')],'Save expense',
        ()=>({action:'add',id,...(active?{rate_id:active.id,rate_revision:active.revision,quantity_milli:Math.round(quantity.valueAsNumber*1000)}:{}),category:kind.value,payee:payee.value,description:description.value,cents:Math.round(Number(amount.value)*100),currency,due:due.value,monthly:monthly.checked,...(choiceWallet.value?{saved_wallet:choiceWallet.value}:{})}));
    }
    function actions(r){
      if((section===fixed||staff())&&r.monthly){
        const next=period.slice(5)==='12'?String(Number(period.slice(0,4))+1)+'-01':period.slice(0,5)+String(Number(period.slice(5))+1).padStart(2,'0');
        const stop=r.paid_on?next:period;
        return el('div',{style:{display:'flex',gap:'5px',flexWrap:'wrap'}},
          button('Edit',()=>editBill(r)),button('Remove',()=>open(staff()?'Remove employee':'Remove fixed payment',[el('strong',{},r.payee+' · '+money(r.cents,r.currency)),
            el('p',{},(staff()?'End this employee’s salary from ':'Stop this payment from ')+stop+' onward? Earlier months and recorded payments are preserved.')],
            'Remove',()=>({action:r.paid_on?'stop-next':'stop',id:r.id,revision:r.revision}))),
          r.paid_on?(staff()?el('small',{},r.paid_on):null):button('Record payment',()=>editBill(r)));
      }
      if(r.paid_on)return r.paid_on;
      const info=r.payee+' · '+money(r.cents,r.currency)+' · Due '+r.due;
      return el('div',{},button('Record payment',()=>{
        const date=el('input',{type:'date',value:today,max:today,required:true});
        const wallet=paymentWallet(r);
        open('Record payment',[el('strong',{},info),field('Date paid',date),wallet.field,el('small',{},'Records a payment already made. No funds will be transferred.')],
          'Confirm payment',()=>({action:'pay',...wallet.data(),id:r.id,revision:r.revision,paid_on:date.value}));
      }),button(r.monthly?'Stop':'Cancel',()=>open(r.monthly?'Stop from '+period+' onward?':'Cancel this expense?',
        [el('strong',{},info),el('p',{},'Earlier months will stay in the ledger.')],'Confirm',()=>({action:'stop',id:r.id,revision:r.revision}))));
    }
    const content=el('div');
    function billShare(r){
      if(r.paid_on)return shares[keys.indexOf(r.wallet)]||'No debit';
      return r.saved_wallet||rule?shares[preferredWallet(r)]:'Not configured';
    }
    const fixedTests={Scheduled:()=>true,Paid:r=>!!r.paid_on,Outstanding:r=>!r.paid_on,Overdue:r=>!r.paid_on&&r.due<today};
    function shareBreakdown(bills){
      const labels=['All shares',...shares,...['No debit','Not configured'].filter(k=>bills.some(r=>billShare(r)===k))];
      if(!labels.includes(fixedShare)){fixedShare=labels[0];fixedAmount=null}
      const currencies=[...new Set(bills.length?bills.map(r=>r.currency):[currency])];
      if(fixedAmount&&!currencies.includes(fixedAmount.code))fixedAmount=null;
      return panel('Fixed payments by share · '+period,...currencies.map(code=>{
        const group=bills.filter(r=>r.currency===code);
        const headers=['Share · '+code,...Object.keys(fixedTests)];
        return el('div',{class:'fixed-share-scroll'},el('table',{'aria-label':'Fixed payments by share '+code},
          el('thead',{},el('tr',{},headers.map(label=>el('th',{scope:'col'},label)))),
          el('tbody',{},labels.map(label=>{
            const items=label===labels[0]?group:group.filter(r=>billShare(r)===label);
            const sum=test=>items.reduce((n,r)=>n+(test(r)?r.cents:0),0);
            const active=label===fixedShare&&(!fixedAmount||fixedAmount.code===code);
            const choose=status=>{
              const positions=Array.from(content.querySelectorAll('.fixed-share-scroll'),node=>node.scrollLeft);
              fixedShare=label;
              fixedAmount=status?{status,code}:null;
              draw();
              content.querySelectorAll('.fixed-share-scroll').forEach((node,i)=>{node.scrollLeft=positions[i];
                const selected=node.querySelector('td button[aria-pressed=true]');
                if(selected){
                  const left=node.getBoundingClientRect().left+node.querySelector('th').offsetWidth;
                  const right=node.getBoundingClientRect().right;
                  const box=selected.getBoundingClientRect();
                  if(box.left<left||box.right>right)node.scrollLeft+=(box.left+box.right-left-right)/2;
                }});
            };
            return el('tr',{class:active?'selected':''},
              el('th',{scope:'row'},el('button',{type:'button','aria-pressed':String(active&&!fixedAmount),onclick:()=>choose(null)},label)),
              Object.entries(fixedTests).map(([status,test])=>{
                const amount=money(sum(test),code);
                return el('td',{},el('button',{type:'button','aria-label':[label,status,amount].join(' · '),
                  'aria-pressed':String(active&&fixedAmount?.status===status),onclick:()=>choose(status)},amount));
              }));
          }))));
      }),el('small',{style:{display:'block',padding:'6px 10px'}},'Select an amount to filter payments. Select a share name to see all its payments. Outstanding includes overdue payments.'));
    }
    function draw(){
      const scheduled=d.rows.filter(r=>((section!==fixed&&!staff())||r.monthly)&&(category==='All'||r.category===category));
      const overdue=r=>!r.paid_on&&r.due<today;
      const breakdown=section===fixed?shareBreakdown(scheduled):null;
      const rows=breakdown?scheduled.filter(r=>(fixedShare==='All shares'||billShare(r)===fixedShare)&&
        (!fixedAmount||(r.currency===fixedAmount.code&&fixedTests[fixedAmount.status](r)))):scheduled;
      const cards=breakdown?[breakdown]:[...new Set(rows.length?rows.map(r=>r.currency):[currency])].map(c=>{
        const bills=rows.filter(r=>r.currency===c);
        const sum=filter=>bills.filter(filter).reduce((n,r)=>n+r.cents,0);
        return el('div',{style:{display:'grid',gridTemplateColumns:'repeat(auto-fit,minmax(145px,1fr))',gap:'8px',margin:'12px 0'}},
          [['Scheduled',sum(()=>true)],['Paid',sum(r=>r.paid_on)],['Outstanding',sum(r=>!r.paid_on)],['Overdue',sum(overdue)]].map(([name,n])=>
            panel(name,el('strong',{style:{display:'block',padding:'10px',fontSize:'17px',color:name==='Overdue'&&n?'#b42318':name==='Paid'?'#087550':'inherit'}},money(n,c)))));
      });
      content.replaceChildren(...cards,panel(staff()?'Employees & salaries · '+period:section===fixed?'Fixed monthly payments · '+period+' · '+fixedShare+(fixedAmount?' · '+fixedAmount.status+' · '+fixedAmount.code:''):'Bills due in '+period,...(notice?[el('div',{role:'status',style:{padding:'6px 12px',color:'#087550'}},notice)]:[]),table({rows,className:section===fixed?'acct-fixed-list':'',onRowClick:r=>editBill(r),search:staff()?'Search employees or roles':'Search payees or descriptions',emptyText:breakdown?'No fixed payments match this selection.':'No expenses scheduled for this month.',columns:[
        ...(section===fixed?[
          {key:'payee',label:'Payee'},
          {key:'category',label:'Category'},
          {key:'description',label:'Type / Description',value:r=>r.pricing?.type||r.description||'—'},
          {key:'quantity',label:'Mbps',value:r=>r.pricing?r.pricing.quantity/1000:'—'},
          {key:'price',label:'Rate / Mbps',value:r=>r.pricing?r.currency+' '+r.pricing.price/10000:'—'},
          {key:'cents',label:'Amount',render:r=>el('strong',{},money(r.cents,r.currency))},
          {key:'wallet',label:'Share',value:r=>billShare(r)+(!r.paid_on&&!r.saved_wallet&&rule?' (default)':'')},
          {key:'due',label:'Due date'},
          {key:'status',label:'Status',render:r=>el('strong',{style:{color:r.paid_on?'#087550':overdue(r)?'#b42318':'#704500'}},r.paid_on?'Paid':overdue(r)?'Overdue':'Pending')},
          {key:'paid_on',label:'Paid on',value:r=>r.paid_on||'—'},
          {key:'actions',label:'Actions',render:actions}
        ]:staff()?[
          {key:'payee',label:staff()?'Employee':'Payment',render:r=>el('div',{style:{whiteSpace:'normal',overflowWrap:'anywhere'}},el('strong',{},r.payee),el('br'),el('small',{},r.category+' · '+r.due),r.description?el('div',{},r.description):null)},
          {key:'cents',label:staff()?'Salary':'Amount',render:r=>el('div',{},el('strong',{},money(r.cents,r.currency)),el('br'),el('small',{style:{color:r.paid_on?'#087550':overdue(r)?'#b42318':'#704500'}},r.paid_on?'Paid':overdue(r)?'Overdue':'Pending'))},
          {key:'paid_on',label:'Actions',render:actions}
        ]:[
        {key:'due',label:'Due date'},{key:'payee',label:'Payee',render:r=>button(r.payee+' ↗',()=>editBill(r),{'aria-haspopup':'dialog'})},{key:'category',label:'Category'},{key:'description',label:'Description',render:r=>r.pricing&&!r.paid_on?
          button(r.description,()=>editQuantity(r),{title:'Change price or quantity','aria-haspopup':'dialog'}):r.description},
        {key:'monthly',label:'Frequency',value:r=>r.monthly?'Monthly':'Once'},
        {key:'cents',label:'Amount',render:r=>money(r.cents,r.currency)},
        {key:'status',label:'Status',value:r=>r.paid_on?'Paid':overdue(r)?'Overdue':'Pending'},
        {key:'paid_on',label:'Paid on / Actions',render:actions}])
      ]})));
    }
    const summary=d.results.map(r=>el('div',{style:{display:'grid',gridTemplateColumns:'repeat(auto-fit,minmax(170px,1fr))',gap:'10px',padding:'12px'}},
      [['Reseller income',r.income_cents],['All expenses',r.expenses_cents],['Net profit',r.profit_cents]].map(([title,value],index)=>
        el('div',{},el('small',{},title),el('strong',{style:{display:'block',fontSize:'20px',color:index===2?(value<0?'#b42318':'#087550'):'inherit'}},money(value,r.currency))))));
    const addButton=button('Add expense',()=>add(),'primary');
    const area=el('div');
    const cashTab='Reseller income & internet';
    const shares=['Bandwidth Share','Company Share','CEO Share'];
    const keys=['bandwidth','company','ceo'];
    const {rule,balances,entries}=d.shares??{rule:null,balances:[],entries:[]};
    function shareChoice(saved){
      return el('select',{},el('option',{value:''},'Use default'),shares.map((name,i)=>el('option',{value:keys[i],selected:keys[i]===saved},name)));
    }
    function preferredWallet(r){
      if(r.saved_wallet)return keys.indexOf(r.saved_wallet);
      return shares.includes(section)?shares.indexOf(section):r.category===categoryList.find(c=>c.category_key==='Bandwidth')?.name?0:1;
    }
    function paymentWallet(r){
      if(!rule)return {field:el('small',{},'Set share percentages to enable wallet payments.'),data:()=>({})};
      const preferred=preferredWallet(r);
      const select=el('select',{},shares.map((label,i)=>el('option',{value:keys[i],selected:i===preferred},label)));

      const preview=el('small',{'aria-live':'polite'});
      const refresh=()=>{
        const current=balances.find(b=>b.wallet===select.value&&b.currency===r.currency)?.balance??0;
        preview.textContent=money(current,r.currency)+' → '+money(current-r.cents,r.currency)+(current<r.cents?' · Shortfall':'')+(select.value!==keys[preferred]?' · This payment only':'');
        preview.className=current<r.cents?'acct-red':'acct-green';
      };
      select.onchange=refresh;refresh();
      return {field:el('div',{},field('Pay from',select),preview),data:()=>({wallet:select.value,split_revision:rule.revision,override_wallet:!!r.saved_wallet&&select.value!==r.saved_wallet})};
    }
    function editSplit(){
      const inputs=keys.map(k=>el('input',{type:'number',required:true,min:0,max:100,step:0.01,value:rule?rule[k]/100:''}));
      const total=el('strong',{'aria-live':'polite'});
      const units=()=>inputs.map(i=>Math.round(Number(i.value)*100));
      function refresh(){
        const sum=units().reduce((n,v)=>n+v,0);
        total.textContent='Total '+(sum/100).toFixed(2)+'% · must equal 100%';
        total.className=sum===10000?'acct-green':'acct-red';
      }
      inputs.forEach(i=>i.oninput=refresh);refresh();
      const id=crypto.randomUUID();
      open('Reseller receipt split',[el('p',{style:{gridColumn:'1 / -1'}},rule?'New percentages apply to future receipts. Previous entries stay unchanged.':'Wallets start at zero. Only new receipts are split, before expenses.'),
        ...inputs.map((input,i)=>field(shares[i]+' (%)',input)),total],'Save percentages',()=>({id,action:'shares',revision:rule?.revision??0,...Object.fromEntries(units().map((v,i)=>[keys[i],v]))}));
    }
    function splitBar(){
      return el('div',{class:'acct-split'},el('div',{},el('strong',{},'Reseller receipt split'),
        el('div',{},rule?shares.map((label,i)=>label+' '+rule[keys[i]]/100+'%').join(' · '):'Inactive · Set percentages to start with zero balances.')),
        button(rule?'Edit percentages':'Set percentages',editSplit,{variant:'primary'}));
    }
    async function exportShares(statements,selected,code,comparison){
      if(comparison){
        const previous=await request(path+'?'+new URLSearchParams({
          ...comparison.bounds,wallet:'all',currency:code,direction:'closing'
        }));
        comparison={...comparison,statements:previous.statements};
      }
      await downloadAllStatements(statements,selected,code,comparison);
    }
    async function shareTransactions(wallet,currency,month,direction,label,expected,filter=null,range=null,comparison=null){
      const combined=wallet==='combined';
      const title=combined?'All shares':shares[keys.indexOf(wallet)];
      const income=direction==='income';
      const bounds=range??{month:month??period,scope:month?'month':'year'};
      const date=range?range.start+' to '+range.end:!month?period.slice(0,4):new Date(+month.slice(0,4),+month.slice(5)-1,1).toLocaleString('en',{month:'long',year:'numeric'});
      const body=el('div',{class:'share-details acct-statements'},'Loading transactions...');
      const popup=dialog(title+' \u00b7 '+label+' \u00b7 '+date,body,{className:'rf-dialog--wide',onClose:()=>popup.remove()});
      host.append(popup);
      popup.showModal();
      try{
        const {items,opening,closing}=await request(path+'?'+new URLSearchParams({...bounds,wallet,currency,direction}));
        if(!popup.open)return;
        if(direction==='closing'){
          const filtered=filter==='income'||filter==='expenses';
          const visible=filtered?items.filter(r=>filter==='income'?r.cents>0:r.cents<0):items;
          const shown=filtered?visible.reduce((sum,r)=>sum+Math.abs(r.cents),0):closing;
          const columns=[
            {key:'day',label:'Date'},
            ...(combined?[{key:'wallet',label:'Share',render:r=>shares[keys.indexOf(r.wallet)]}]:[]),
            {key:'label',label:'Reseller / payee'},
            {key:'detail',label:'Details',render:r=>r.detail.replaceAll('_',' ')},
            {key:'cents',label:'Transaction',align:'right',render:r=>el('strong',{class:r.cents>0?'acct-green':'acct-orange'},
              (r.cents>0?'Income +':'Expense -')+money(Math.abs(r.cents),currency))},
            {key:'balance',label:'Running balance',align:'right',render:r=>el('strong',{class:r.balance<0?'acct-red':'acct-blue'},
              el('span',{class:'share-mobile-label'},'Balance '),money(r.balance,currency))}
          ];
          const exportButton=all=>button(all?'Export all 3 shares':'Export Excel',async event=>{
            const control=event.currentTarget;
            control.disabled=true;
            body.querySelector('[role=alert]')?.remove();
            try{
              const selected=range?date:month??period.slice(0,4);
              if(all){
                const {statements}=await request(path+'?'+new URLSearchParams({...bounds,wallet:'all',currency,direction}));
                if(popup.open)await exportShares(statements,selected,currency,comparison);
              }else if(filter){
                await downloadSummaryTransactions({share:title,label,period:selected,currency,items:visible,opening,closing});
              }else await downloadStatement({share:shares[keys.indexOf(wallet)],period:selected,currency,items,opening,closing});
            }catch(e){body.prepend(el('p',{role:'alert'},e.message))}
            finally{control.disabled=false}
          },{icon:'download',title:all?'Download summary and three share statements for '+date+' in '+currency:'Download all pages of the displayed transactions'});
          body.replaceChildren(el('div',{class:'share-bounds'},[['Opening balance',opening],['Closing balance',closing]].map(([title,n])=>
            el('div',{},el('small',{},title),el('strong',{class:n<0?'acct-red':'acct-blue'},money(n,currency))))),
            ...(filtered?[el('p',{class:'share-filter-note'},el('strong',{},label+' '+money(shown,currency)), ' | Running balances include both income and expenses.')]:[]),
            el('div',{class:'share-export'},el('p',{},visible.length+(visible.length===1?' transaction':' transactions')+' | Oldest first'),
              exportButton(false),...(filtered||(filter&&compareShares&&!comparison)?[]:[exportButton(true)])),
            ...(shown!==expected?[el('p',{role:'status'},'Transactions changed. Refresh Accounting to update totals.')]:[]),
            table({rows:visible,columns:columns.map(c=>({...c,sortable:false})),emptyText:filtered?'No matching transactions.':'No transactions. Opening balance carried forward.'}));
          return;
        }
        const total=items.reduce((sum,row)=>sum+Math.abs(row.cents),0);
        body.replaceChildren(heading(money(total,currency)),el('p',{},items.length+(items.length===1?' transaction':' transactions')),
          ...(total!==expected?[el('p',{role:'status'},'Transactions changed. Refresh Accounting to update totals.')]:[]),
          table({rows:items,emptyText:month?'No transactions this month.':'No transactions this year.',columns:[
            {key:'day',label:'Date'},
            {key:'label',label:income?'Received from':'Payee'},
            {key:'detail',label:'Details',render:r=>r.detail.replaceAll('_',' ')},
            ...(income?[{key:wallet,label:'Split',render:r=>r[wallet]==null||/^(loan|repay):/.test(r.source)?'':r[wallet]/100+'%'}]:[]),
            {key:'cents',label:'Amount',align:'right',render:r=>el('strong',{class:income?'acct-green':'acct-orange'},money(Math.abs(r.cents),currency))}
          ]}));
      }catch(e){body.replaceChildren(el('p',{role:'alert'},e.message))}
    }
    function shareYear(key,code){
      const year=period.slice(0,4);
      const data=balances.find(b=>b.wallet===key&&b.currency===code)?.year??{};
      const months=d.annual.map(r=>r.month);
      const fmt=n=>((n??0)/100).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2});
      const headings=months.map((m,i)=>el('th',{scope:'col',class:m===period?'chosen':''},
        el('button',{type:'button',title:'View '+m+' statement',onclick:()=>load(m).catch(e=>toast(e.message,true))},
          new Date(+year,i,1).toLocaleString('en',{month:'short'}))));
      const rows=[['Income','income','green'],['Expenses','expenses','orange'],['Net change','net','blue'],['Remaining balance','closing','blue']];
      return panel(section+' · '+year+' · '+code,
        el('div',{class:'share-year',tabindex:0},el('table',{'aria-label':section+' yearly statement '+year+' '+code},
          el('thead',{},el('tr',{},el('th',{scope:'col'},code),headings,el('th',{scope:'col'},'Year total'))),
          el('tbody',{},rows.map(([label,field,tone])=>el('tr',{},el('th',{scope:'row'},label),
            [...months, null].map((m,i)=>{
              const n=(m?data.months?.[i]:data)?.[field]??0;
              return el('td',{class:(m===period?'chosen ':'')+'acct-'+(n<0?'red':tone)},
                ['income','expenses','closing'].includes(field)?el('button',{type:'button',
                  'aria-label':[section,label,m??year,money(n,code)].join(' '),title:m?'View monthly transactions':'View yearly transactions',
                  onclick:()=>shareTransactions(key,code,m,field,label,n)},fmt(n)):fmt(n));
            })))))),
        el('small',{class:'share-year-note'},'Opening balance '+money(data.opening??0,code)+' · Remaining balance carries forward. The final column shows the closing balance from recorded payments.'));
    }
    function statement(){
      const key=keys[shares.indexOf(section)],rows=entries.filter(r=>r.wallet===key);
      const codes=new Set([currency,...balances.filter(b=>b.wallet===key).map(b=>b.currency)]);
      return el('div',{},splitBar(),...[...codes].map(code=>{
        const b=balances.find(r=>r.wallet===key&&r.currency===code)??{balance:0,income:0,paid:0,opening:0};
        return metrics([['Opening',b.opening,'blue'],['Allocated',b.income,'green'],['Payments',b.paid,'orange'],
          ['Closing',b.opening+b.income-b.paid,'blue'],[b.balance<0?'Current shortfall':'Current balance',b.balance,'green']],code);
      }),...[...codes].map(code=>shareYear(key,code)),panel(section+' · '+period,table({rows,rowKey:r=>r.source,search:'Search statement',emptyText:'No entries for this month.',columns:[
        {key:'day',label:'Date'},{key:'label',label:'Reseller / payee'},{key:'detail',label:'Method / expense'},
        {key:'revision',label:'Split',render:r=>r.cents>0&&!/^(loan|repay):/.test(r.source)?r[key]/100+'%':'—'},
        {key:'cents',label:'Amount',render:r=>el('strong',{class:r.cents<0?'acct-red':'acct-green'},money(r.cents,r.currency))}]})),
        rule?panel('Unpaid bills · '+period,table({rows:d.rows.filter(r=>!r.paid_on),rowKey:r=>r.id,search:'Find a bill',emptyText:'No outstanding bills for this month.',columns:[
          {key:'due',label:'Due'},{key:'payee',label:'Payee'},{key:'category',label:'Category'},{key:'cents',label:'Amount',render:r=>money(r.cents,r.currency)},
          {key:'pay',label:'Action',render:r=>button('Record payment',()=>editBill(r))}]})):null);
    }
    function metrics(entries,code){
      return el('div',{class:'accounting-metrics'},entries.map(([label,amount,tone])=>el('div',{class:'acct-'+(amount<0?'red':tone)},
        el('small',{},label),el('strong',{},money(amount,code)))));
    }
    function cashReport(){
      const paid=d.internet??[];
      const codes=new Set([currency,...d.resellers.map(r=>r.currency),...paid.map(r=>r.currency)]);
      return el('div',{},splitBar(),...[...codes].map(code=>{
        const sum=rows=>rows.filter(r=>r.currency===code).reduce((n,r)=>n+r.cents,0);
        const income=sum(d.resellers),internet=sum(paid);
        return metrics([['Reseller receipts',income,'green'],['Internet paid',internet,'orange'],['After internet',income-internet,'blue']],code);
      }),panel('Reseller receipts · '+period,table({rows:d.resellers,onRowClick:monthlyPayments,search:'Search resellers',rowKey:r=>r.id+'-'+r.currency,
        columns:[{key:'name',label:'Reseller',render:r=>button(r.name+' ↗',()=>monthlyPayments(r))},{key:'payments',label:'Payments'},{key:'cents',label:'Received',render:r=>money(r.cents,r.currency)}]})),
        panel('Internet payments · '+period,table({rows:paid,search:'Search suppliers',rowKey:r=>r.bill+r.period,columns:[
          {key:'paid_on',label:'Paid on'},{key:'payee',label:'Supplier'},{key:'description',label:'Description'},{key:'period',label:'Bill month'},
          {key:'cents',label:'Paid',render:r=>money(r.cents,r.currency)}]})));
    }
    function debtDetails(row={}){
      const category=el('select',{},el('option',{value:''},'Uncategorized'),[...new Set([...categories,row.category].filter(Boolean))].map(c=>el('option',{selected:c===row.category},c)));
      const description=el('input',{maxlength:250,value:row.description||''});
      const due=el('input',{type:'date',min:row.day||'2000-01-01',value:row.due||''});
      const method=el('input',{maxlength:60,value:row.method||'',placeholder:'Cash, transfer…'});
      return {fields:[field('Category',category),field('Description',description),field('Due date',due),field('Payment method',method)],
        data:()=>({category:category.value,description:description.value,due:due.value||null,method:method.value})};
    }
    function editDebt(row){
      const details=debtDetails(row);
      open('Debt details · '+row.label,[el('strong',{},money(row.principal,row.currency)+' · '+row.day),...details.fields],
        'Save details',()=>({action:'debt-details',id:row.id,revision:row.revision,...details.data()}));
    }
    function loanForm(loan){
      const details=debtDetails();
      const remaining=el('strong',{'aria-live':'polite'});
      const id=crypto.randomUUID(),code=loan?.currency||currency;
      const name=el('input',{required:true,maxlength:120});
      const share=el('select',{required:true},el('option',{value:''},'Choose share'),shares.map((s,i)=>el('option',{value:keys[i],selected:keys[i]===(loan?.wallet||debtShare)},s)));
      const date=el('input',{type:'date',required:true,min:loan?.day||'2000-01-01',max:today,value:today});
      const amount=el('input',{type:'number',required:true,min:'0.01',step:'0.01',max:(loan?.remaining??1e11)/100});
      const preview=el('strong',{'aria-live':'polite',style:{gridColumn:'1 / -1'}});
      const refresh=()=>{
        const value=Math.round(amount.valueAsNumber*100);
        const debit=!loan;
        if(loan)remaining.textContent=value>loan.remaining?'Amount exceeds remaining balance':value>0?'Remaining after payment · '+money(loan.remaining-value,code):'';
        const start=balances.find(b=>b.wallet===share.value&&b.currency===code)?.balance??0;
        const end=start+(debit?-value:value);
        preview.className=end<0?'acct-red':'acct-green';
        preview.textContent=share.value&&value>0?shares[keys.indexOf(share.value)]+' · '+money(start,code)+' → '+money(end,code)+(end<0?' · Shortfall':''):'';
      };
      share.onchange=amount.oninput=refresh;
      open(loan?'Record repayment · '+loan.label:'Add debt',[
        ...(loan?[el('strong',{},'Remaining '+money(loan.remaining,code))]:[field('Name',name)]),
        field('Share',share),field('Amount in '+code,amount),field('Date',date),...(loan?[details.fields[3],details.fields[1],remaining]:details.fields),preview,
        el('small',{},loan?'Credits this share. No money is transferred.':'Deducts money already lent from this share. No money is transferred.')],loan?'Record repayment':'Save debt',
        ()=>({id,...details.data(),day:date.value,cents:Math.round(amount.valueAsNumber*100),wallet:share.value,split_revision:rule.revision,
          ...(loan?{action:'repay',loan:loan.id,remaining:loan.remaining}:{action:'loan',direction:'Lent',label:name.value,currency:code})}));
    }
    function loansPanel(){
      const walletName=r=>shares[keys.indexOf(r.wallet)];
      const loans=d.loans||[];
      const selected=loans.filter(r=>!debtShare||r.wallet===debtShare);
      const codes=[...new Set(loans.length?loans.map(r=>r.currency):[currency])];
      const summary=panel('Debts by lending share · All dates',...codes.map(code=>{
        const group=loans.filter(r=>r.currency===code);
        return el('div',{class:'fixed-share-scroll debt-summary'},el('table',{'aria-label':'Debt totals '+code},
          el('thead',{},el('tr',{},['Share · '+code,'Total lent','Total repaid','Remaining balance'].map(h=>el('th',{scope:'col'},h)))),
          el('tbody',{},['',...keys].map(key=>{
            const items=key?group.filter(r=>r.wallet===key):group;
            const lent=items.reduce((a,r)=>a+r.principal,0);
            const remaining=items.reduce((a,r)=>a+r.remaining,0);
            const active=key===debtShare;
            const choose=()=>{debtShare=key;renderSection()};
            return el('tr',{class:active?'selected':''},
              el('th',{scope:'row'},el('button',{type:'button','aria-pressed':String(active),onclick:choose},key?shares[keys.indexOf(key)]:'All shares')),
              [lent,lent-remaining,remaining].map(n=>el('td',{},money(n,code))));
          }))));
      }),el('small',{style:{display:'block',padding:'8px 12px'}},'Select a share to filter debts. Repayments count toward the original debt even when credited to another share.'));
      return el('div',{},!rule?splitBar():null,summary,panel('Debts · '+(debtShare?shares[keys.indexOf(debtShare)]:'All shares'),
        rule?button('Add debt',()=>loanForm(),{variant:'primary'}):el('p',{},'Set share percentages before creating a loan.'),
        el('p',{},'Money lent reduces the selected share. Repayments credit the share you select. Neither changes operating profit.'),
        table({className:'debt-list',rows:selected,search:'Search debts',emptyText:debtShare?'No debts for this share.':'No debts recorded.',columns:[
          {key:'day',label:'Date'},{key:'label',label:'Name',render:r=>button(r.label,()=>editDebt(r))},
          {key:'category',label:'Category'},{key:'description',label:'Description'},{key:'due',label:'Due date'},
          {key:'status',label:'Status',value:r=>!r.remaining?'Settled':r.due&&r.due<today?'Overdue':r.remaining<r.principal?'Partial':'Open'},
          {key:'method',label:'Method'},{key:'wallet',label:'Share',value:walletName},
          {key:'principal',label:'Amount lent',render:r=>money(r.principal,r.currency)},
          {key:'payments',label:'Repaid',render:r=>button(money(r.principal-r.remaining,r.currency),()=>{
            const modal=dialog('Repayments · '+r.label,table({rows:r.payments,rowKey:v=>v.source,emptyText:'No repayments yet.',columns:[
              {key:'day',label:'Date'},{key:'wallet',label:'Share',value:walletName},{key:'method',label:'Method'},{key:'description',label:'Description'},{key:'cents',label:'Amount',render:v=>money(Math.abs(v.cents),r.currency)}]}),{onClose:()=>modal.remove()});
            host.append(modal);modal.showModal();
          })},
          {key:'remaining',label:'Remaining',render:r=>el('strong',{},money(r.remaining,r.currency))},
          {key:'action',label:'Actions',render:r=>r.remaining?button('Record repayment',()=>loanForm(r)):'Settled'}
        ]})));
    }
    const icons=new Map([['Debts','wallet'],[cashTab,'receipt'],...shares.map(label=>[label,'wallet']),['All','grid'],['Overview','chart'],['Suppliers','briefcase'],['Bandwidth types','network'],
      ['Bandwidth prices','wallet'],[fixed,'clock'],['Categories','layers'],['Bandwidth','activity'],
      ['Company bills','receipt'],['Rent','pin'],['Salaries','users'],['Other expenses','package']]);
    const sectionTabs=labels=>labels.map(label=>({label:label===salary&&!labels.includes('All')?'Employees & salaries':label,value:label,icon:icons.get(categoryList.find(r=>r.name===label)?.category_key??label)??'ticket'}));
    const filters=tabs(sectionTabs(['All',...categories]),key=>{category=key;notice='';draw()},{value:category,className:'accounting-tabs',label:'Expense filters'});
    const nav=tabs(sectionTabs(['Overview',cashTab,...shares,'Debts','Suppliers','Bandwidth types','Bandwidth prices',fixed,'Categories',...categories]),key=>{
      section=key;category=categories.includes(key)?key:'All';
      filters.select(category,false);
      notice='';
      renderSection();
    },{value:section,label:'Accounting sections',className:'accounting-tabs'});
    area.classList.add('accounting-section');
    nav.style.rowGap='5px';
    host.replaceChildren(heading('Accounting',[picker,
      button('Export Excel',async event=>{
        const control=event.currentTarget;
        control.disabled=true;
        try{await downloadAccounting(d)}catch(e){toast(e.message,true)}
        finally{control.disabled=false}
      },{icon:'download',title:'Download all six yearly tables for '+period.slice(0,4)}),
      addButton]),nav,area);
    function shareSummary(){
      const output=el('div',{'aria-live':'polite'});
      const labels=['Opening balance','Income','Expenses','Closing balance'];
      const monthLabel=new Date(+period.slice(0,4),+period.slice(5)-1,1).toLocaleString('en',{month:'short',year:'numeric'});
      let custom=false,activeRange=null,rangeBalances=[],sequence=0,busy=false;
      const start=el('input',{type:'date',value:period+'-01',min:'2000-01-01',max:'2099-12-31',required:true});
      const last=new Date(Date.UTC(+period.slice(0,4),+period.slice(5),0)).toISOString().slice(0,10);
      const end=el('input',{type:'date',value:last,min:'2000-01-01',max:'2099-12-31',required:true});
      const dates=el('div',{class:'share-dates',hidden:true},el('label',{},'From',start),el('label',{},'Through',end),
        button('Apply',applyRange),el('small',{},'Includes both dates.'));
      let comparisonId=0,priorPeriod=null;
      const comparisonFor=code=>priorPeriod?{custom:priorPeriod.custom,bounds:priorPeriod.bounds,period:priorPeriod.period,rows:shareSummaryRows(priorPeriod.balances,code,false)}:null;
      const exportBlocked=()=>busy||(custom&&!activeRange)||(compareShares&&!priorPeriod);
      const compare=el('input',{type:'checkbox',checked:compareShares,onchange:()=>{
        compareShares=compare.checked;
        renderSummary();
      }});
      const choices=['Today','Yesterday','This week','Last week','This month','Last month','This year','Last year'];
      const comparisonShortcuts=choices.map(name=>el('button',{type:'button',onclick:()=>{
        comparisonDates={preset:name.toLowerCase().replace(' ','-')};
        renderSummary();
      }},name));
      const compareQuick=el('div',{class:'share-quick',role:'group','aria-label':'Comparison quick dates'},comparisonShortcuts);
      function markComparison(){
        comparisonShortcuts.forEach((control,i)=>control.setAttribute('aria-pressed',
          String(comparisonDates?.preset===choices[i].toLowerCase().replace(' ','-'))));
      }
      const comparisonInput=(key,label)=>el('input',{type:'date','aria-label':label,min:'2000-01-01',max:'2099-12-31',
        required:true,value:comparisonDates?.[key]??'',oninput:()=>{
          comparisonId++;
          priorPeriod=null;
          comparisonDates=null;
          markComparison();
          exportSummary.disabled=true;
          output.replaceChildren(el('p',{role:'status'},'Click Apply comparison to update the amounts.'));
        }});
      const from= comparisonInput('start','Comparison start'),through=comparisonInput('end','Comparison end');
      const comparisonFields=el('div',{class:'share-dates',hidden:true},
        el('label',{},'Compare from',from),el('label',{},'Through',through),
        button('Apply comparison',()=>{
          if(!from.checkValidity()||!through.checkValidity()||from.value>through.value){
            output.replaceChildren(el('p',{role:'alert'},'Choose a valid comparison start on or before the end date.'));
            return;
          }
          comparisonDates={start:from.value,end:through.value};
          renderSummary();
        }),el('small',{},'Includes both dates.'));
      const modes=['Previous period','Custom dates'].map((name,i)=>el('button',{type:'button',onclick:()=>{
        manualComparison=Boolean(i);
        renderSummary();
      }},name));
      const modeBar=el('div',{class:'share-period',role:'group','aria-label':'Comparison type'},modes);
      const comparison=el('div',{},el('div',{class:'share-comparison'},
        el('label',{},compare,'Compare'),modeBar),el('div',{class:'share-comparison-range'},compareQuick,comparisonFields));
      function invalidate(){
        comparisonId++;
        sequence++;
        activeRange=null;
        exportSummary.disabled=true;
        output.replaceChildren(el('p',{role:'status'},'Choose dates and click Apply.'));
      }
      let preset='';

      const shortcuts=choices.map(name=>{
        const key=name.toLowerCase().replace(' ','-');
        return el('button',{type:'button',onclick:()=>{
          preset=key;
          custom=true;
          summaryYear=false;
          dates.hidden=true;
          applyRange();
        }},name);
      });
      const rangeLabel=el('small',{'aria-live':'polite'});
      const quick=el('div',{class:'share-quick',role:'group','aria-label':'Quick dates'},shortcuts,rangeLabel);
      function highlight(){
        shortcuts.forEach((c,i)=>c.setAttribute('aria-pressed',String(choices[i].toLowerCase().replace(' ','-')===preset)));
        controls.forEach((c,i)=>c.setAttribute('aria-pressed',String(!preset&&i===(custom?2:Number(summaryYear)))));
        rangeLabel.textContent=preset&&activeRange?activeRange.start+' to '+activeRange.end:'';
      }
      for(const input of [start,end])input.addEventListener('input',invalidate);
      async function applyRange(){
        invalidate();
        const id=sequence;
        highlight();
        if(!preset&&(!start.checkValidity()||!end.checkValidity()||start.value>end.value)){
          output.replaceChildren(el('p',{role:'alert'},'Choose valid dates with the start on or before the end.'));
          return;
        }
        const range=preset?{scope:'range',preset}:{scope:'range',start:start.value,end:end.value};
        output.replaceChildren(el('p',{role:'status'},'Loading share summary...'));
        try{
          const result=await request(path+'?'+new URLSearchParams({...range,wallet:'all',direction:'summary'}));
          if(sequence!==id)return;
          activeRange={scope:'range',start:result.start,end:result.end};
          rangeBalances=result.balances;
          renderSummary();
        }catch(e){if(sequence===id)output.replaceChildren(el('p',{role:'alert'},e.message))}
      }
      const controls=[monthLabel,period.slice(0,4),'Custom'].map((name,i)=>el('button',{type:'button',
        onclick:()=>{
          sequence++;
          preset='';
          custom=i===2;
          dates.hidden=!custom;
          summaryYear=i===1;
          activeRange=null;
          renderSummary();
          if(custom)applyRange();
        }},name));
      const codes=new Set([currency,...balances.map(b=>b.currency)]);
      const picker=codes.size>1?el('select',{'aria-label':'Share export currency'},
        [...codes].map(code=>el('option',{value:code},code))):null;
      const exportSummary=button('Export Excel',async event=>{
        const control=event.currentTarget;
        const yearly=summaryYear,range=activeRange,code=picker?.value??currency;
        const comparison=comparisonFor(code);
        busy=true;
        control.disabled=true;
        try{
          const {statements}=await request(path+'?'+new URLSearchParams({
            ...(range??{month:period,scope:yearly?'year':'month'}),wallet:'all',currency:code,direction:'closing'
          }));
          await exportShares(statements,range?range.start+' to '+range.end:yearly?period.slice(0,4):period,code,comparison);
        }catch(e){toast(e.message,true)}
        finally{busy=false;control.disabled=exportBlocked()}
      },{icon:'download'});
      function comparisonGraph(rows,previous,code,selected,other){
        const periods=[selected,other];
        const fmt=n=>(n/100).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2});
        return el('figure',{class:'share-chart'},
          el('figcaption',{},el('strong',{},'Share comparison \u00b7 '+code),
            ...periods.map((period,i)=>el('span',{},el('i',{class:i?'compare-bar':'selected-bar'}),
              (i?'Comparison \u00b7 ':'Selected \u00b7 ')+period))),
          el('div',{class:'share-charts'},[1,2,3].map(j=>{
            const scale=shareBarScale([...rows,...previous].map(row=>row[j]));
            return el('section',{},el('h3',{},labels[j]),rows.map((row,i)=>{
              const name=shares[i]??'All shares';
              return el('div',{class:'share-pair'},el('b',{},name),
                [row[j],previous[i][j]].map((n,k)=>{
                  const bar=scale.bar(n);
                  const text=[name,labels[j],k?'Comparison':'Selected',periods[k],code,fmt(n)].join(' ');
                  return el('div',{class:'share-bar',role:'img','aria-label':text,title:text},
                    el('div',{class:'share-track'},
                      el('i',{class:k?'compare-bar':'selected-bar',style:{left:bar.left+'%',width:bar.width+'%'}}),
                      el('span',{style:{left:scale.zero+'%'}})),
                    el('span',{class:n<0?'acct-red':''},fmt(n)));
                }));
            }));
          })));
      }
      async function renderSummary(){
        const requestId=++comparisonId;
        const range=activeRange;
        const selected=range?range.start+' to '+range.end:summaryYear?period.slice(0,4):period;
        priorPeriod=null;
        exportSummary.disabled=exportBlocked();
        exportSummary.title=compareShares?'Download summary and all three shares for both periods':'Download summary and all three share statements for '+selected;
        highlight();
        modeBar.hidden=!compareShares;
        comparisonFields.hidden=!compareShares||!manualComparison;
        compareQuick.parentElement.hidden=comparisonFields.hidden;
        markComparison();
        if(comparisonDates?.preset&&manualComparison&&compareShares){
          from.value='';
          through.value='';
        }
        modes.forEach((c,i)=>c.setAttribute('aria-pressed',String(Boolean(i)===manualComparison)));
        if(custom&&!range)return;
        let prior=null,note=null,previousBounds=null;
        if(compareShares){
          const automatic=previousSharePeriod(period,summaryYear,range,preset);
          if(manualComparison&&!comparisonDates){
            if(!from.value&&!through.value){from.value=automatic.start;through.value=automatic.end}
            output.replaceChildren(el('p',{role:'status'},'Select comparison dates and click Apply comparison.'));
            return;
          }
          const selection=manualComparison?comparisonDates:automatic;
          output.replaceChildren(el('p',{role:'status'},'Comparing periods...'));
          try{
            const result=await request(path+'?'+new URLSearchParams({scope:'range',...selection,wallet:'all',direction:'summary'}));
            if(requestId!==comparisonId)return;
            const dates={start:result.start,end:result.end};
            if(manualComparison){from.value=dates.start;through.value=dates.end}
            previousBounds={scope:'range',...dates};
            prior=result.balances;
            priorPeriod={custom:manualComparison,bounds:previousBounds,period:dates.start+' to '+dates.end,balances:prior};
            exportSummary.disabled=exportBlocked();
            note=el('small',{class:'share-compare-note'},(manualComparison?'Comparison ':'Previous period ')+dates.start+' to '+dates.end+' | Change = selected minus comparison');
          }catch(e){
            if(requestId!==comparisonId)return;
            note=el('p',{role:'alert'},'Comparison unavailable. '+e.message);
          }
        }
        output.replaceChildren(...(note?[note]:[]),...[...codes].map(code=>{
          const rows=shareSummaryRows(range?rangeBalances:balances,code,summaryYear);
          const comparison=comparisonFor(code),previous=comparison?.rows;
          function changeLine(i,j,n){
            const before=previous[i][j],delta=n-before;
            const ratio=shareChangeRatio(n,before);
            const percent=ratio===null?'N/A':ratio.toLocaleString('en-US',{style:'percent',minimumFractionDigits:2,maximumFractionDigits:2,signDisplay:'exceptZero'});
            const fmt=value=>(value/100).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2});
            const tone=delta===0?'neutral':(j===2?delta<0:delta>0)?'green':'red';
            const share=shares[i]??'All shares';
            return el('div',{class:'share-difference'},el('button',{
              type:'button','aria-haspopup':'dialog',title:'Transactions for '+comparison.period,
              'aria-label':[share,comparison.custom?'Comparison':'Previous',labels[j],comparison.period,code,fmt(before)].join(' '),
              onclick:()=>shareTransactions(keys[i]??'combined',code,null,'closing',labels[j],before,
                [null,'income','expenses','closing'][j],previousBounds)
            },(comparison.custom?'Compare ':'Prev ')+fmt(before)),
              el('strong',{class:'acct-'+tone},'Change '+(delta>0?'+':'')+fmt(delta)+' ',el('span',{style:{whiteSpace:'nowrap'},title:ratio===null?'Comparison amount was zero':'Change divided by the absolute comparison amount'},'('+percent+')')));
          }
          function row(values,i){
            const share=shares[i]??'All shares',month=summaryYear?null:period;
            return el('tr',{},el('th',{scope:'row'},share),values.map((n,j)=>{
              const amount=(n/100).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2});
              return el('td',{'data-label':labels[j],class:'acct-'+(n<0?'red':['neutral','green','orange','blue'][j])},
                j===0?amount:el('button',{type:'button','aria-haspopup':'dialog',title:'View transactions',
                  'aria-label':[share,labels[j],selected,code,amount].join(' '),
                  onclick:()=>shareTransactions(keys[i]??'combined',code,month,'closing',labels[j],n,[null,'income','expenses','closing'][j],range,comparison)},amount),...(j&&previous?[changeLine(i,j,n)]:[]));
            }));
          }
          const summaryTable=el('div',{class:'share-summary-wrap'},el('table',{'aria-label':code+' share summary '+selected},
            el('thead',{},el('tr',{},[code,...labels].map(s=>el('th',{scope:'col'},s)))),
            el('tbody',{},rows.slice(0,3).map(row)),el('tfoot',{},row(rows[3],3))));
          return previous?el('div',{},comparisonGraph(rows,previous,code,selected,comparison.period),summaryTable):summaryTable;
        }));
      }
      renderSummary();
      return panel({title:'Share summary',className:'share-summary',actions:el('div',{class:'share-summary-tools'},el('div',{class:'share-period',role:'group','aria-label':'Summary period'},controls),picker,exportSummary)},quick,dates,comparison,output,el('small',{class:'share-year-note'},'Only paid expenses reduce share balances.'));
    }
    const overview=el('div',{},
      shareSummary(),
      ...yearChart(d,editBill,resume),
      annualTable(d),
      annualTable(d,editBill),
      el('div',{tabindex:'-1','data-month-detail':period},panel('Monthly result · '+period,summary,el('div',{style:{padding:'0 12px 10px'}},
        el('small',{},'Reseller payments received minus all expenses due this month, including unpaid bills. Category filters only affect the expense list and its totals.')))),
      panel('Reseller payments · '+period,table({rows:d.resellers,onRowClick:monthlyPayments,rowKey:r=>r.id+'-'+r.currency,emptyText:'No reseller payments received this month.',columns:[
        {key:'name',label:'Reseller',render:r=>button(r.name+' ↗',()=>monthlyPayments(r),{'aria-haspopup':'dialog'})},{key:'payments',label:'Payments'},{key:'cents',label:'Received',render:r=>money(r.cents,r.currency)}
      ]})),
      );
    function renderSection(){
      addButton.querySelector('span').textContent=staff()?'Add employee':section===fixed?'Add fixed payment':'Add expense';
      area.classList.toggle('acct-statements',shares.includes(section)||section===cashTab);
      if(shares.includes(section)){area.replaceChildren(statement());return}
      if(section===cashTab){area.replaceChildren(cashReport());return}
      if(section==='Debts'){area.classList.remove('accounting-prices');area.replaceChildren(loansPanel());return}
      if(section==='Categories'){area.replaceChildren(categoryPanel());return}
      area.classList.toggle('accounting-prices',section==='Bandwidth prices'||(section===fixed||staff()));
      if(section==='Bandwidth prices'){area.replaceChildren(priceList());return}
      if(section==='Suppliers'||section==='Bandwidth types'){
        area.replaceChildren(catalog(section==='Suppliers'?'supplier':'bandwidth'));
        return;
      }
      area.replaceChildren(...(section==='Overview'?[overview,filters]:[]),content);
      draw();
    }
    renderSection();
    for(const selected of host.querySelectorAll('[data-month][aria-pressed="true"]')){
      const view=selected.parentElement.parentElement;
      view.scrollLeft=selected.getBoundingClientRect().left-view.getBoundingClientRect().left-(view.clientWidth-selected.offsetWidth)/2;
    }
  }
  await load();
}
