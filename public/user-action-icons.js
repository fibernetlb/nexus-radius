import {referenceButton} from './reference-layout.js';

// The individual and shared menus use the same glyph for the same operation.
// Paths are fixed artwork. No subscriber, invoice or server text enters SVG.
const paths=new Map([
  ['ping','M2 12h5l3-8 4 16 3-8h5'],
  ['torch','M4 19V9m5 10V4m5 15v-7m5 7V7M2 22h20'],
  ['edit','M14 5l5 5M4 15 16 3a2 2 0 0 1 3 0l2 2a2 2 0 0 1 0 3L9 20l-6 1z'],
  ['view user sessions','M3 4h18v13H3zM8 21h8m-4-4v4M7 9l2 2-2 2m5 0h4'],
  ['wallet','M19 7V4H5a2 2 0 0 0 0 4h16v12H5a2 2 0 0 1-2-2V6m18 6h-6v4h6m-3-2h.1'],
  ['copy details','M9 9h12v12H9zM5 15H3V3h12v2'],
  ['renew','M20 4v6h-6M4 20v-6h6M4 9a8.5 8.5 0 0 1 16 1M20 15a8.5 8.5 0 0 1-16-1'],
  ['bind mac','M10 13a4 4 0 0 0 6 0l4-4a4 4 0 0 0-6-6l-2 2M14 11a4 4 0 0 0-6 0l-4 4a4 4 0 0 0 6 6l2-2'],
  ['reset mac','M13 7l3-3a3 3 0 0 1 4 4l-3 3M7 13l-3 3a3 3 0 0 0 4 4l3-3M6 3v4H2m16 14v-4h4M10 10l4 4'],
  ['in/active','M8 5h8a7 7 0 0 1 0 14H8A7 7 0 0 1 8 5zm11 7a3 3 0 1 1-6 0 3 3 0 0 1 6 0'],
  ['disconnect','M3 3l18 18M8 5V2m8 6V2M5 8v4a7 7 0 0 0 12 5M12 8h7v4q0 1-.3 2M12 19v3'],
  ['reset fup','M3 11a9 9 0 1 1 3 8M3 5v6h6M12 7v5l3 2'],
  ['reset monthly quota','M7 3v4m10-4v4M3 10h18M3 20V5h18v15H3zM7 14h1m3 0h1m3 0h1M7 17h1m3 0h1'],
  ['change service','M3 7h17l-4-4m4 4-4 4M21 17H4l4-4m-4 4 4 4'],
  ['refill','M14 2 4 14h7l-1 8 10-12h-7z'],
  ['add days','M7 3v4m10-4v4M3 10h18M3 21V5h18v16H3zM12 13v5m-2.5-2.5h5'],
  ['add overdue days','M12 3a9 9 0 1 0-1 18m1-14v5l3 2m3 1v7m-3.5-3.5h7M15 3.5a9 9 0 0 1 6 8.5'],
  ['rename','M9 4h6M12 4v16M9 20h6M8 8H3v8h5m8-8h5v8h-5'],
  ['add on','M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM17.5 14v7M14 17.5h7'],
  ['rent static','M3 4h18v6H3zM3 14h18v6H3zM7 7h.1M7 17h.1M15 7h2m-2 10h2'],
  ['stop connection','M3 12a9 9 0 1 0 18 0 9 9 0 0 0-18 0M9 9h6v6H9z'],
  ['restore','M4 5v6h6M4 11a8.5 8.5 0 1 1 3 8M9 13l2.5 2.5 5-5'],
  ['delete','M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7'],
  ['punish','M4 18a9 9 0 1 1 16 0M12 15l-5-4M4 18h16'],
  ['unpunish','M4 18a9 9 0 1 1 16 0M12 15l5-6M4 18h16'],
  ['refund','M3 9h18V4H3v11h3M13 14l-4 4 4 4M9 18h8a4 4 0 0 0 4-4v-1'],
  ['cancel refill','M3 12a9 9 0 1 0 18 0 9 9 0 0 0-18 0M9 9l6 6m0-6-6 6'],
  ['activate','M3 12a9 9 0 1 0 18 0 9 9 0 0 0-18 0M8 12l3 3 5-6'],
  ['suspend','M3 12a9 9 0 1 0 18 0 9 9 0 0 0-18 0M10 9v6m4-6v6'],
  ['change bulk','M3 4h18v6H3zM3 10v10h8M9 4v16m5-2 6-6 2 2-6 6-3 1z']
]);
const tones=new Map([
  ['blue',['edit','copy details','rename','change bulk']],
  ['teal',['ping','view user sessions','bind mac','rent static']],
  ['green',['wallet','renew','activate','restore','unpunish']],
  ['violet',['change service','in/active','add on','add days']],
  ['orange',['torch','refill','add overdue days','reset mac']],
  ['pink',['reset fup','reset monthly quota','refund']],
  ['red',['disconnect','stop connection','suspend','delete','punish','cancel refill']]
].flatMap(([tone,keys])=>keys.map(key=>[key,tone])));
const sharedNames=new Map([['reset daily fup','reset fup'],['reset monthly fup','reset monthly quota']]);
const ns='http://www.w3.org/2000/svg';
export function userActionButton(label,onClick,options={}){
  // A priced daily reset appends its fee after the separator.
  const name=label.split(' · ',1)[0].toLowerCase();
  const key=sharedNames.get(name)??name;
  if(!paths.has(key))return referenceButton(label,onClick,options);
  const icon=document.createElementNS(ns,'svg'),path=document.createElementNS(ns,'path');
  for(const [name,value] of Object.entries({viewBox:'0 0 24 24',fill:'none',stroke:'currentColor',
    'stroke-width':'1.8','stroke-linecap':'round','stroke-linejoin':'round','aria-hidden':'true',
    focusable:'false',class:'rf-icon us-action-icon','data-tone':tones.get(key)??'blue'}))icon.setAttribute(name,value);
  path.setAttribute('d',paths.get(key));
  icon.append(path);
  const control=referenceButton(label,onClick,{...options,className:'us-action'});
  control.prepend(icon);
  return control;
}
