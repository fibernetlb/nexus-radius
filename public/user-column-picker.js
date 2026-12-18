import {referenceElement as el,referenceIcon,referenceButton as button} from './reference-layout.js';

export function userColumnPicker({definitions,layout,onVisibility,onOrder}){
  const selected=el('div',{class:'rf-column-strip',role:'group','aria-label':'Visible columns in table order'});
  const hidden=el('div',{class:'rf-column-available',role:'group','aria-label':'Add columns'});
  const entries=new Map();
  const reset=button('Reset layout',()=>{
    layout.reset();
    paint();
    onVisibility();
  },{variant:'quiet'});
  const element=el('div',{id:'rf-user-column-choices',class:'rf-column-options-list',role:'group','aria-label':'Columns'},
    el('div',{class:'rf-column-guide'},el('strong',{},'Column order'),
      el('span',{},'Drag table headings or use the arrows. Saved in this browser.'),reset),
    selected,hidden);

  function move(from,to){
    if(!layout.move(from,to))return;
    onOrder();
    paint();
  }
  function arrow(column,step){
    const direction=step<0?'left':'right',label='Move '+column.label+' '+direction;
    return el('button',{type:'button',class:'rf-column-step is-'+direction,'aria-label':label,title:label,
      onclick:()=>{
        const visible=layout.visible();
        const next=visible[visible.indexOf(column)+step];
        if(next)move(column.key,next.key);
      }},referenceIcon('chevron'));
  }
  for(const column of definitions){
    const {key,label}=column;
    const input=el('input',{type:'checkbox',disabled:key==='username'||key==='actions',onchange:()=>{
      if(!layout.setVisible(key,input.checked))return;
      paint();
      onVisibility();
    }});
    const check=el('label',{},input,label);
    entries.set(key,{input,check});
  }
  function paint(){
    const focused=document.activeElement;
    const visible=layout.visible();
    const chips=visible.map((column,i)=>{
      const item=entries.get(column.key);
      if(!item.chip){
        item.left=arrow(column,-1);
        item.right=arrow(column,1);
        item.chip=el('div',{class:'rf-column-chip'},item.left,item.check,item.right);
      }else if(!item.chip.contains?.(item.check))item.chip.replaceChildren(item.left,item.check,item.right);
      item.left.disabled=i===0;
      item.right.disabled=i===visible.length-1;
      item.input.checked=true;
      return item.chip;
    });
    const available=definitions.filter(c=>!layout.chosen.has(c.key)).map(c=>{
      const item=entries.get(c.key);
      item.input.checked=false;
      return item.check;
    });
    selected.replaceChildren(...chips);
    hidden.replaceChildren(...available);
    hidden.hidden=!available.length;
    if(focused&&element.contains?.(focused)&&focused!==document.activeElement)focused.focus?.({preventScroll:true});
  }
  paint();
  return {element,move};
}
