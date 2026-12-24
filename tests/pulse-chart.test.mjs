import test from 'node:test';
import assert from 'node:assert/strict';
import {pulseChart} from '../public/pulse-chart.js';

class Element {
  constructor(tag){this.tag=tag;this.children=[];this.style={};this.events={};this.attrs={};}
  append(...nodes){this.children.push(...nodes);}
  replaceChildren(...nodes){this.children=nodes;}
  get lastElementChild(){return this.children.at(-1);}
  get textContent(){return this.children.map(child=>child.textContent??child).join('');}
  set textContent(value){this.replaceChildren(value);}
  setAttribute(name,value){this.attrs[name]=value;}
  addEventListener(name,fn){this.events[name]=fn;}
  all(tag){return [this,...this.children.flatMap(c=>c instanceof Element?c.all(tag):[])].filter(n=>n.tag===tag);}
  getBoundingClientRect(){return {left:100,width:600};}
}
function render(t,data){
  const old=Object.getOwnPropertyDescriptor(globalThis,'document');
  globalThis.document={createElement:tag=>new Element(tag),createElementNS:(_,tag)=>new Element(tag)};
  t.after(()=>old?Object.defineProperty(globalThis,'document',old):delete globalThis.document);
  return pulseChart(data);
}
const traffic=[1,700,2,2,95,80,600].map((n,i)=>({day:'2026-12-'+(11+i),chargeable_bytes:n*1e9,bypass_bytes:(i+1)*1e6}));
const growth=[1,3,4,2,6,7].map((n,i)=>({month:'2026-'+String(7+i).padStart(2,'0'),new:n,expired:i}));

test('Pulse keeps actual totals separate for touch, keyboard and monthly growth',t=>{
  const chart=render(t,{traffic,growth});
  assert.equal(chart.className,'pl-panel pl-trends');
  const plot=chart.all('div').find(n=>n.attrs.role==='slider');
  assert.equal(plot.tabIndex,0);
  assert.equal(plot.attrs['aria-valuenow'],'7');
  assert.match(chart.textContent,/Chargeable600 GBBypass7 MB/);
  plot.events.pointerdown({clientX:200,pointerType:'touch'});
  assert.match(plot.attrs['aria-valuetext'],/12\/12\/2026, Chargeable 700,000,000,000 bytes, Bypass 2,000,000 bytes/);
  plot.events.pointerleave({pointerType:'touch'});
  assert.equal(plot.attrs['aria-valuenow'],'2');
  for(const [key,expected] of [['Home',1],['ArrowLeft',1],['ArrowRight',2],['End',7]]){
    plot.events.keydown({key,preventDefault(){}});
    assert.equal(plot.attrs['aria-valuenow'],String(expected));
  }
  const [network,users]=chart.all('button');
  users.events.click();
  assert.equal(users.attrs['aria-pressed'],'true');
  assert.equal(network.attrs['aria-pressed'],'false');
  assert.match(chart.textContent,/Subscriber growth/);
  assert.match(chart.textContent,/New7Expired5December 2026/);
  assert.doesNotMatch(chart.textContent,/GB|Bypass|Chargeable/);
  network.events.click();
  assert.match(chart.textContent,/Network traffic/);
});

test('each cubic stays inside adjacent sample values, including sharp turns and flats',t=>{
  const chart=render(t,{traffic});
  const paths=chart.all('path').filter(node=>node.attrs.stroke);
  assert.equal(paths.length,2);
  for(const path of paths){
    const [first,...curves]=path.attrs.d.split(' C');
    let y=Number(first.split(' ')[1]);
    assert.equal(curves.length,6);
    for(const curve of curves){
      const [,a,,b,,end]=curve.split(' ').map(Number);
      assert.ok(end>=0&&end<=100);
      for(const control of [a,b])assert.ok(control>=Math.min(y,end)&&control<=Math.max(y,end));
      y=end;
    }
  }
});

test('zero, missing, incomplete and invalid measurements stay distinct',t=>{
  const zero=traffic.map(row=>({...row,chargeable_bytes:0,bypass_bytes:0}));
  const chart=render(t,{traffic:zero,growth:[]});
  assert.match(chart.textContent,/Chargeable0 BBypass0 B/);
  assert.match(chart.textContent,/No traffic recorded/);
  assert.ok(chart.all('path').every(path=>!/NaN|Infinity/.test(path.attrs.d)));
  chart.all('button')[1].events.click();
  assert.match(chart.textContent,/No growth measurements yet/);
  for(const bad of [null,[traffic[0],traffic[2]],[{...traffic[0],chargeable_bytes:-1}],[{...traffic[0],bypass_bytes:null}]]){
    const unavailable=pulseChart({traffic:bad});
    assert.match(unavailable.textContent,/unavailable/);
    assert.equal(unavailable.all('path').length,0);
  }
});
