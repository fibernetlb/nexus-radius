import test from 'node:test';
import assert from 'node:assert/strict';
import {speedHistoryChart} from '../public/reference-traffic.js';

class Element {
  children=[]; attrs={}; events={};
  append(...nodes){this.children.push(...nodes);}
  setAttribute(k,v){this.attrs[k]=v;}
  addEventListener(k,v){this.events[k]=v;}
  getBoundingClientRect(){return {left:10,width:300};}
}
test('speed hover uses the selected interval and clears gaps on both chart sizes',t=>{
  const original=globalThis.document;
  t.after(()=>{if(original)globalThis.document=original;else delete globalThis.document;});
  globalThis.document={createElement:()=>new Element(),createElementNS:()=>new Element()};
  for(const [period,seconds] of Object.entries({daily:300,weekly:1800,monthly:7200,yearly:86400})){
    const iso=n=>new Date(Date.UTC(2026,11,19)+seconds*1000*n).toISOString();
    const items=[0,2].map(n=>({bucket_start:iso(n),bucket_seconds:seconds,download_bps:12000000,upload_bps:n?null:3000000}));
    for(const chart of speedHistoryChart(items,period,{from:iso(0),to:iso(3)}).children){
      const [hit,hover]=chart.children.slice(-2);
      const [,date,time,down,up]=hover.children[1].children;
      hit.events.pointermove({clientX:30});
      assert.equal(hover.attrs.visibility,'visible');
      assert.equal(date.textContent,'19/12/2026');assert.equal(time.textContent,'02:00');
      assert.match(down.textContent,/Download +12 Mbps/);
      assert.match(up.textContent,/Upload +3 Mbps/);
      hit.events.pointermove({clientX:160});
      assert.equal(hover.attrs.visibility,'hidden');
      hit.events.pointermove({clientX:310});
      assert.match(up.textContent,/No sample/);
      hit.events.pointerleave();
      assert.equal(hover.attrs.visibility,'hidden');
    }
  }
});
