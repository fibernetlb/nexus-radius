// Optional native NAS dashboard extension. Credentials remain in the form only.
(() => {
 'use strict';
 const key='nexus_live_traffic',nav=document.querySelector('nav.tabs[role="tablist"]'),main=document.querySelector('main');
 if(!nav||!main||document.getElementById(key+'-tab'))return;
 const node=(tag,props={},...children)=>{const element=document.createElement(tag);for(const[name,value]of Object.entries(props)){if(name==='class')element.className=value;else if(name.startsWith('on'))element.addEventListener(name.slice(2),value);else if(name in element)element[name]=value;else element.setAttribute(name,String(value));}element.append(...children);return element;};
 const tab=node('button',{type:'button',id:key+'-tab',role:'tab','aria-selected':'false','aria-controls':key+'-panel',tabIndex:-1},node('span',{},'Live Traffic'));
 const symbol=document.createElementNS('http://www.w3.org/2000/svg','svg');for(const[name,value]of Object.entries({class:'sidebar-icon',viewBox:'0 0 24 24',fill:'none',stroke:'currentColor','stroke-width':'1.65','stroke-linecap':'round','stroke-linejoin':'round','aria-hidden':'true'}))symbol.setAttribute(name,value);const path=document.createElementNS(symbol.namespaceURI,'path');path.setAttribute('d','M3 12h4l3-8 4 16 3-8h4');symbol.append(path);tab.prepend(symbol);
 const section=node('section',{id:key+'-panel',role:'tabpanel','aria-labelledby':key+'-tab',class:'panel',hidden:true});
 const heading=node('h2',{},'Live Traffic API'),description=node('p',{},'Provide one-second PPP interface-counter measurements to RADIUS Online Users. This API setting affects monitoring only; PPPoE connections stay active.');
 const status=node('p',{role:'status'},'Status has not been read.'),error=node('p',{role:'alert',hidden:true}),notice=node('p',{role:'status',hidden:true});
 const toggle=node('input',{type:'checkbox','aria-label':'Live traffic API'}),toggleLabel=node('label',{class:'qos-check'},toggle,node('span',{},'Enable live traffic API'));
 const username=node('input',{name:'nexus_api_username',type:'text',maxLength:64,pattern:'[A-Za-z0-9._@\\-]{1,64}',title:'Use 1–64 letters, numbers, dot, underscore, @ or hyphen.',required:true,autocomplete:'username','aria-label':'API username'}),password=node('input',{name:'nexus_api_password',type:'password',minLength:16,maxLength:256,autocomplete:'new-password','aria-label':'New API password',placeholder:'Leave blank to keep the stored password'});
 Object.assign(toggleLabel.style,{display:'flex',flexDirection:'row',alignItems:'center',gap:'10px',justifyContent:'flex-start'});toggle.style.width='auto';
 const stored=node('small',{},'The stored password is never displayed. New passwords need at least 16 characters.'),save=node('button',{type:'submit',class:'primary-action'},'Save API login');
 const credentials=node('form',{},node('h3',{},'RADIUS API login'),node('p',{},'Use this dedicated login in the RADIUS server’s NAS API settings.'),node('div',{class:'fields'},node('label',{},node('span',{},'API username'),username),node('label',{},node('span',{},'New API password'),password,stored)),save);
 const refresh=node('button',{type:'button'},'Refresh status'),radiusLink=node('a',{hidden:true,rel:'noopener'},'Open RADIUS dashboard');
 section.append(heading,description,node('div',{class:'fields single-setting'},toggleLabel),status,error,notice,credentials,node('p',{},refresh,' ',radiusLink));
 nav.insertBefore(tab,document.getElementById('sidebar-more'));main.append(section);
 let current=null,busy=false,csrfToken='',epoch=0,disposed=false,statusTimer=null;
 const visible=()=>!disposed&&!section.hidden&&!document.hidden;
 function queue(){clearTimeout(statusTimer);if(visible())statusTimer=setTimeout(()=>void load(true),5000);}
 function radiusDashboard(value){try{const url=new URL(value);return['https:','http:'].includes(url.protocol)&&!url.username&&!url.password?url.href:null;}catch{return null;}}
 function validate(value){
  if(!value||typeof value.enabled!=='boolean'||typeof value.api_username!=='string'||value.api_username.length>64||/[\u0000-\u001f\u007f]/.test(value.api_username)||typeof value.has_api_password!=='boolean'||value.interval_seconds!==1||typeof value.csrf!=='string'||value.csrf.length<16||value.csrf.length>256||/[\u0000-\u0020\u007f]/.test(value.csrf))throw Error('Invalid status');
  return value;
 }
 function paint(){
  toggle.checked=!!current?.enabled;toggle.indeterminate=!current;toggle.disabled=busy||!current;username.disabled=password.disabled=save.disabled=busy||!current;refresh.disabled=busy;
  section.setAttribute('aria-busy',String(busy));
  if(!current){status.textContent=busy?'Reading live traffic API status…':'Live traffic API status is unavailable.';radiusLink.hidden=true;return;}
  const sample=current.health?.last_observed_at,at=typeof sample==='string'?Date.parse(sample):NaN,fresh=Number.isFinite(at)&&Date.now()>=at&&Date.now()-at<4000;
  status.textContent=`Live traffic API: ${current.enabled?'On':'Off'}. ${current.enabled?(fresh?'Latest sample: '+new Date(at).toLocaleTimeString()+'.':'Waiting for a fresh interface-counter sample.'):'Counter collection is disabled.'}`;
  stored.textContent=current.has_api_password?'A password is stored. Leave blank to keep it, or enter at least 16 characters.':'Set an API password before connecting the RADIUS server.';password.required=!current.has_api_password;
  const url=radiusDashboard(current.radius_dashboard_url);radiusLink.hidden=!url;if(url)radiusLink.href=url;
 }
 async function request(method='GET',body){
  const response=await fetch('/api/nexus-live-traffic',{method,credentials:'same-origin',cache:'no-store',headers:{Accept:'application/json',...(body?{'Content-Type':'application/json','X-CSRF-Token':csrfToken}:{})},...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(3000)});
  if(!response.ok)throw Error('Request unavailable');return validate(await response.json());
 }
 function apply(value,preserveDraft=false){const draft=preserveDraft&&current&&username.value!==current.api_username;current=value;csrfToken=value.csrf;if(!draft)username.value=value.api_username;}
 async function load(background=false){
  if(!visible()||busy)return;if(background&&(credentials.matches(':focus-within')||password.value||current&&username.value!==current.api_username)){queue();return;}const ticket=++epoch;busy=true;clearTimeout(statusTimer);error.hidden=true;notice.hidden=true;paint();
  try{const value=await request();if(ticket===epoch&&!disposed)apply(value,true);}
  catch{if(ticket===epoch&&!disposed){current=null;error.textContent='Live traffic status is unavailable. Refresh status to try again.';error.hidden=false;}}
  finally{if(ticket===epoch&&!disposed){busy=false;paint();queue();}}
 }
 async function change(body){
  if(!visible()||busy||!current)return;const ticket=++epoch;busy=true;clearTimeout(statusTimer);error.hidden=true;notice.hidden=true;paint();
  try{
   const value=await request('PATCH',body);if(ticket!==epoch||disposed)return;
   if(Object.hasOwn(body,'enabled')&&value.enabled!==body.enabled||Object.hasOwn(body,'api_username')&&value.api_username!==body.api_username)throw Error('Change not confirmed');
   apply(value);notice.textContent='Live traffic API setting applied.';notice.hidden=false;
  }catch{
   if(ticket!==epoch||disposed)return;error.textContent='The change could not be confirmed. Refresh status before trying again.';error.hidden=false;
   try{const value=await request();if(ticket===epoch&&!disposed)apply(value);}catch{if(ticket===epoch&&!disposed)current=null;}
  }finally{password.value='';if(ticket===epoch&&!disposed){busy=false;paint();queue();}}
 }
 toggle.addEventListener('change',()=>void change({enabled:toggle.checked}));refresh.addEventListener('click',()=>void load());
 credentials.addEventListener('submit',event=>{event.preventDefault();if(!credentials.reportValidity())return;const body={api_username:username.value.trim()};if(password.value)body.api_password=password.value;void change(body);});
 function wire(){
  if(typeof showTab!=='function'||typeof sidebarKeys==='undefined'||typeof sidebarNavigationKeys==='undefined')return;
  const registered=sidebarKeys.includes(key);if(!registered){sidebarKeys.push(key);sidebarNavigationKeys.push(key);tab.addEventListener('click',()=>showTab(key));tab.addEventListener('keydown',event=>{if(!['ArrowUp','ArrowDown','ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;event.preventDefault();const at=sidebarNavigationKeys.indexOf(key),previous=['ArrowUp','ArrowLeft'].includes(event.key),target=event.key==='Home'?sidebarNavigationKeys[0]:event.key==='End'?sidebarNavigationKeys.at(-1):sidebarNavigationKeys[(at+(previous?-1:1)+sidebarNavigationKeys.length)%sidebarNavigationKeys.length];showTab(target);document.getElementById(target+'-tab')?.focus();});}
  const footer=main.querySelector(':scope > footer'),footerHidden=footer?.hidden;
  const nativeShowTab=showTab;showTab=function(name){nativeShowTab(name);if(footer)footer.hidden=name===key?true:footerHidden;if(name===key){const setup=document.getElementById('setup-panel');if(setup)setup.hidden=true;void load();}else{clearTimeout(statusTimer);password.value='';}};
  if(!section.hidden){if(footer)footer.hidden=true;const setup=document.getElementById('setup-panel');if(setup)setup.hidden=true;void load();}
 }
 if(document.readyState==='complete')wire();else document.addEventListener('DOMContentLoaded',wire,{once:true});
 document.addEventListener('visibilitychange',()=>{clearTimeout(statusTimer);if(visible())void load();});
 window.addEventListener('pagehide',()=>{disposed=true;++epoch;clearTimeout(statusTimer);password.value='';},{once:true});paint();
})();
