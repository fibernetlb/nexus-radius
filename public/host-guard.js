const endpoint='/security/host';

function el(tag,cls,...children){
  const node=document.createElement(tag);
  if(cls)node.className=cls;
  node.append(...children.filter(child=>child!=null));
  return node;
}
function button(text,onclick,variant=''){
  const node=el('button','btn small '+variant,text);
  node.type='button';
  node.addEventListener('click',onclick);
  return node;
}
const row=(...children)=>el('div','hg-row',...children);
const info=text=>el('p','hg-info',text);
const warning=text=>el('p','hg-warning',text);
const list=items=>el('code','hg-list',[...new Set(items)].join(', ')||'None configured');

export function managementAddresses(input){
  const values=[...new Set(input.trim().split(/[\s,]+/).filter(Boolean))];
  if(!values.length||values.length>32)throw Error('Enter 1–32 management IP addresses or CIDR networks.');
  for(const item of values){
    const [ip,prefix,...rest]=item.split('/');
    const v6=ip.includes(':');
    if(item.length>60||rest.length||!/^[0-9a-fA-F:.]+$/.test(ip)||v6&&!validIPv6(ip)||
      !v6&&(ip.split('.').length!==4||ip.split('.').some(n=>!/^(0|[1-9]\d{0,2})$/.test(n)||Number(n)>255))||
      prefix!==undefined&&(!/^[1-9]\d{0,2}$/.test(prefix)||Number(prefix)<(v6?16:8)||Number(prefix)>(v6?128:32))){
      throw Error('Use IP addresses or network addresses with IPv4 /8–32 or IPv6 /16–128.');
    }
  }
  return values;
}

function validIPv6(address){
  try{return new URL('https://['+address+']/').hostname.startsWith('[');}
  catch{return false;}
}

function sources(state){
  return el('div','hg-sources',
    el('div','',el('strong','','RADIUS · UDP 1812 and 1813'),list(state.nas)),
    el('div','',el('strong','','NetFlow · UDP 2055'),list(state.exporters)));
}

function approval(text,action){
  const check=el('input');check.type='checkbox';
  action.disabled=true;
  check.addEventListener('change',()=>{action.disabled=!check.checked;});
  return el('label','hg-accept',check,text);
}

export function mountHostGuard(container,{api}){
  let disposed=false,busy=false,status=null,timer=null,mode='';
  const refresh=button('Refresh',()=>request());
  refresh.setAttribute('aria-label','Refresh host security');
  const feedback=el('p','hg-feedback','Checking host protection…');
  feedback.setAttribute('role','status');
  const panel=el('div','hg-panel');
  const section=el('section','hg-host',row(el('h3','title-3','RADIUS host'),refresh),feedback,panel);
  section.setAttribute('aria-label','RADIUS host');
  container.replaceChildren(section);
  const notify=(text='',failed=false)=>{
    feedback.className=failed?'hg-feedback is-error':'hg-feedback';
    feedback.textContent=text;
    feedback.hidden=!text;
  };
  function select(value=''){
    if(busy||disposed)return;
    mode=value;
    notify();
    render();
  }
  async function request(action,data={}){
    if(busy||disposed)return;
    const message={stage:'Starting HTTPS preview…',confirm:'Applying network restrictions…',cancel:'Reverting the preview…',disable:'Removing Nexus network restrictions…',updates:'Enabling Ubuntu security updates…'};
    busy=true;
    panel.inert=true;
    refresh.disabled=true;
    section.setAttribute('aria-busy','true');
    notify(message[action]||'Checking host protection…');
    let result;
    try{
      if(action){
        result=await api(endpoint,{method:'POST',body:{action,confirm:true,...data}});
        if(action==='stage'&&!disposed){
          // Confirm only after a fresh read from the same browser over the new rules.
          const check=await api(endpoint);
          if(!result.pending||check.pending?.id!==result.pending.id)throw Error('The preview has changed. Refresh to see the active rules.');
          result=check;
        }
      }else result=await api(endpoint);
      if(disposed)return;
      status=result;mode='';
      const done={confirm:'Network restrictions applied.',cancel:'Preview reverted.',disable:'Nexus network restrictions removed.',updates:'Ubuntu security updates configured.'};
      notify(done[action]);
      render();
    }catch(error){
      if(disposed)return;
      const advice=action==='stage'?' Unconfirmed HTTPS rules expire after 90 seconds.':'';
      notify((error.message||'Could not verify host protection.')+advice+' Refresh to check the current status.',true);
      // Never replay an ambiguous write. Read the actual state before offering any action again.
      clearInterval(timer);status=null;mode='';panel.replaceChildren();
    }finally{
      busy=false;
      panel.inert=false;
      refresh.disabled=false;
      section.setAttribute('aria-busy','false');
    }
  }

  function review(){
    const field=el('textarea','control');
    const invalid=!status.peer||!status.nas.length||!status.exporters.length||status.nas.length>256;
    field.rows=2;field.spellcheck=false;field.autocomplete='off';
    field.value=status.management.length?status.management.join('\n'):status.peer||'';
    const insert=button('Add my IP',()=>{
      if(!field.value.split(/[\s,]+/).includes(status.peer))field.value=(field.value.trim()+'\n'+status.peer).trim();
      edited();
      field.focus();
    });
    insert.disabled=!status.peer;
    const submit=button('Preview HTTPS for 90 seconds',()=>{
      try{request('stage',{management:managementAddresses(field.value)});}
      catch(error){notify(error.message,true);field.focus();}
    },'primary');
    const label=el('label','hg-addresses','Trusted dashboard networks · HTTPS 443',field);
    const peer=status.peer||'Unavailable';
    const actions=row(button('Cancel',()=>select()),invalid?null:submit);
    const check=approval('I checked the management networks, NAS and exporter addresses.',submit);
    function edited(){check.firstElementChild.checked=false;submit.disabled=true;}
    field.addEventListener('input',edited);
    const box=el('div','hg-detail',
      row(el('strong','','Your direct address'),el('code','',peer),insert),
      label,info('Use up to 32 addresses or CIDR networks, separated by commas or lines. Include your direct address. Connect without a reverse proxy.'),
      warning('Preview immediately limits HTTPS for every administrator and reseller on this host. Include all trusted access networks. Without confirmation, the previous HTTPS rules return automatically.'),
      sources(status),info('Confirming also restricts RADIUS and NetFlow to the sources above. Check these addresses in NAS settings. Wrong addresses can interrupt authentication and accounting. SSH stays unchanged.'),
      invalid?null:check,actions);
    if(status.firewall||status.management.length)actions.prepend(button('Remove restrictions',()=>select('disable'),'danger'));
    if(invalid){
      box.append(warning('Preview requires direct HTTPS, 1–256 configured NAS devices and their exporters.'));
    }
    return box;
  }

  function preview(){
    const pending=status.pending;
    if(!pending.seconds_remaining)return info('Preview expired. Refresh to check the active rules.');
    const remaining=el('strong');
    const confirm=button('Confirm restrictions',()=>request('confirm',{id:pending.id}),'primary');
    const cancel=button('Revert preview',()=>request('cancel',{id:pending.id}));
    const box=el('div','hg-detail',
      row(el('strong','','HTTPS preview active'),remaining),
      info('Dashboard access now limited to'),list(pending.management),
      info('Your current RADIUS and NetFlow rules stay in effect until confirmation. Confirming will restrict these ports to the following sources.'),
      sources(status),
      pending.can_confirm?approval('I verified dashboard access and want to apply all three restrictions.',confirm)
        :warning('Only the administrator and address that started the preview can confirm it.'),
      row(cancel,pending.can_confirm?confirm:null));
    const deadline=performance.now()+1000*pending.seconds_remaining;
    function tick(){
      const left=Math.max(0,Math.ceil((deadline-performance.now())/1000));
      remaining.textContent='Auto-revert in '+left+' s';
      if(left===0){
        clearInterval(timer);
        box.inert=true;
        remaining.textContent='Preview expired';
        if(!disposed&&!busy)request();
      }
    }
    timer=setInterval(tick,1000);
    tick();
    return box;
  }

  function render(){
    clearInterval(timer);
    if(!status.supported){
      panel.replaceChildren(info('Host protections require an installed RADIUS server with the local control service.'));
      return;
    }
    if(status.pending){panel.replaceChildren(preview());return;}
    const network=status.stale?'Needs review':status.firewall?'On':'Off';
    const networkBadge=el('span','hg-state'+(status.stale?' is-warning':status.firewall?' is-on':''),network);
    const rules=el('div','hg-block',
      row(el('strong','','Network restrictions'),networkBadge,
        mode==='net'||mode==='disable'?null:button('Review restrictions',()=>select('net'))),
      status.stale?warning('Saved rules are missing or the NAS or exporter list changed. Review the addresses and confirm a new preview.'):null,
      status.firewall?el('div','hg-info','Confirmed management networks ',list(status.management)):null);
    if(mode==='net')rules.append(review());
    if(mode==='disable')rules.append(el('div','hg-detail',
      warning('This removes the Nexus restrictions on HTTPS, RADIUS and NetFlow. Other firewall rules remain in place.'),
      row(button('Cancel',()=>select()),button('Remove all Nexus restrictions',()=>request('disable'),'danger'))));
    const patches=el('div','hg-block',row(el('strong','','Ubuntu security updates'),
      el('span','hg-state'+(status.updates?' is-on':''),status.updates?'Configured':'Unverified'),
      status.updates||mode==='patches'?null:button('Review updates',()=>select('patches'))));
    if(mode==='patches')patches.append(el('div','hg-detail',
      info('Enable daily unattended upgrades for Ubuntu security packages and existing approved sources. Requires unattended-upgrades and APT timers. Services can restart. Automatic reboots are disabled.'),
      info('Nexus application releases still require Dashboard → Updates. Managing this Ubuntu setting afterward requires host administration.'),
      row(button('Cancel',()=>select()),button('Enable Ubuntu updates',()=>request('updates'),'primary'))));
    panel.replaceChildren(rules,patches);
  }
  request();
  return ()=>{disposed=true;clearInterval(timer);};
}
