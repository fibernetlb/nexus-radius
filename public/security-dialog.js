import {beirutTime} from './beirut-date.js';
// A dashboard operator setting. Subscriber authentication is independent.
const factors='/reference/settings/two-factor-auth';

export function factorInput(value) {
  const code=String(value).trim();
  return /^\d{6}$/.test(code) ? {code} : {recovery_code:code};
}

// Verification errors share the 401 status with an expired session. Let the
// authenticated operator retry a proof without losing the enrollment key.
export function verificationRejected(path,code) {
  return path.startsWith(factors+'/') && ['TOTP_PASSWORD_INVALID','TOTP_INVALID','TOTP_REQUIRED'].includes(code);
}

export function showSecurityDialog({api,actor,toast,e,icon,button,onUnreadCount,onDismiss,onSignInRequired}) {
  if(actor?.role!=='admin'&&(actor?.read_only||!actor?.navigation_permissions?.some(key=>['manage_security_alerts','manage_host_security'].includes(key))))throw Error('Administrator access required.');
  let busy=false, ended=false, finished=false, dispose;
  const dialog=e('dialog',{class:'dialog security-dialog','aria-labelledby':'security-title'});
  const heading=e('h2',{class:'heading-5',id:'security-title'},icon('shield'),'Security');
  function close(){if(!busy&&!finished)dialog.close();}
  const dismiss=e('button',{class:'icon-button',type:'button','aria-label':'Close security',onclick:close},icon('close'));
  const account=e('section',{class:'security-account','aria-label':'Administrator sign-in'});
  const controls=e('div',{class:'security-controls'});
  const content=e('div',{class:'security-body'},account,controls);
  dialog.append(e('div',{class:'security-head'},heading,dismiss),content);
  dialog.addEventListener('cancel',event=>{if(busy||finished)event.preventDefault();});
  dialog.addEventListener('close',()=>{
    dispose?.();
    account.replaceChildren();controls.replaceChildren();content.replaceChildren();
    dialog.replaceChildren();dialog.remove();onDismiss();
  },{once:true});
  document.body.append(dialog);
  dialog.showModal();

  const note=text=>e('p',{class:'security-note'},text);
  const actions=(...children)=>e('div',{class:'security-actions'},children);
  const title=text=>e('h3',{class:'title-3'},text);
  const input=(label,name,attrs={})=>e('label',{class:'security-field'},label,
    e('input',{class:'control',name,required:true,type:'password',maxlength:256,autocomplete:'current-password',...attrs}));
  const password=()=>input('Current password','current_password');
  const errorNode=()=>e('p',{class:'form-error',role:'alert',hidden:true});

  function complete(result,message) {
    // Changes invalidate all sessions. Keep the one-time recovery screen in
    // front of the signed-out app even if a background refresh has also ended.
    finished=true;
    dismiss.hidden=true;
    const codes=result.recovery_codes;
    const signIn=button('Sign in again',()=>{
      dialog.close();
      document.querySelector('.login-form [name="username"]')?.focus();
    },'primary');
    content.replaceChildren(title(message));
    if(codes?.length) {
      const saved=e('input',{type:'checkbox',onchange:event=>{signIn.disabled=!event.target.checked;}});
      signIn.disabled=true;
      content.append(note('Save these recovery codes in a secure place. Each works once. They are shown only here.'),
        e('ul',{class:'security-codes'},codes.map(value=>e('li',{},e('code',{},value)))),
        e('label',{class:'security-saved'},saved,'I have saved my recovery codes.'),
        note('Use the next six-digit code from your authenticator when signing in.'));
    }
    content.append(note('All dashboard sessions for this account have ended.'),actions(signIn));
    content.scrollTop=0;
    onSignInRequired();
    content.querySelector('input,button')?.focus();
  }

  function prompt(label,description,fields,submitLabel,path,payload,after,variant='primary') {
    const submit=e('button',{type:'submit',class:'btn '+variant},submitLabel);
    const cancel=button('Cancel',()=>{if(!busy)loadStatus();});
    const error=errorNode();
    const form=e('form',{class:'security-proof'},title(label),description,fields,error,actions(cancel,submit));
    form.addEventListener('submit',async event=>{
      event.preventDefault();
      if(busy||ended||!dialog.open||!form.isConnected)return;
      busy=true;
      const data=Object.fromEntries(new FormData(form));
      for(const control of form.elements)control.disabled=true;
      dismiss.disabled=true;
      controls.inert=true;
      error.hidden=true;
      try {
        const result=await api(path,{method:'POST',body:payload(data)});
        if(dialog.open)after(result);
      } catch(problem) {
        error.textContent=problem.message;error.hidden=false;
        for(const control of form.elements)control.disabled=false;
        form.reset();
        form.querySelector('input')?.focus();
      } finally {
        busy=false;
        dismiss.disabled=false;
        controls.inert=false;
        if(ended&&!finished)close();
      }
    });
    account.replaceChildren(form);
    form.querySelector('input')?.focus();
  }

  function start() {
    prompt('Set up two-factor login',note('Verify your password to get a setup key for this account. Starting over replaces a pending key.'),
      [password()],'Start setup',factors+'/enroll',data=>data,enrollment=>{
        const instructions=e('div',{class:'security-instructions'},
          note('Add a time-based account in your authenticator app using the setup key below.'),
          e('strong',{},'Nexus RADIUS · '+(actor.email||actor.name)),
          e('code',{class:'security-key'},enrollment.secret),
          note('This key expires at '+beirutTime(enrollment.expires_at)+'. Enabling two-factor login signs you out. Save your recovery codes on the next screen.'));
        prompt('Confirm your authenticator',instructions,
          [input('Authenticator code','code',{type:'text',autocomplete:'one-time-code',pattern:'[0-9]{6}',inputmode:'numeric',maxlength:6})],
          'Enable two-factor login',factors+'/confirm',data=>data,result=>complete(result,'Two-factor login enabled'));
      });
  }

  function manage(replaceCodes) {
    const action=replaceCodes?'Replace recovery codes':'Disable two-factor login';
    const info=replaceCodes?'Your old recovery codes will stop working. Save the new set before signing in again.':'You will only need your password to sign in. Your recovery codes will stop working.';
    prompt(action,note(info+' All sessions for this account will end.'),
      [password(),input('Authenticator or recovery code','factor',{type:'text',autocomplete:'one-time-code',maxlength:128})],
      action,factors+(replaceCodes?'/recovery-codes':'/disable'),
      data=>({current_password:data.current_password,...factorInput(data.factor)}),
      result=>complete(result,replaceCodes?'Recovery codes replaced':'Two-factor login disabled'),replaceCodes?'primary':'danger');
  }

  function changePassword() {
    prompt('Change administrator password',note('Use a unique password with at least 15 characters. Changing it ends all dashboard sessions for this account.'),
      [password(),input('New password','new_password',{autocomplete:'new-password',minlength:15}),
        input('Repeat new password','repeat',{autocomplete:'new-password',minlength:15})],
      'Change password','/reference/account/password',({current_password,new_password,repeat})=>{
        if(new_password!==repeat)throw Error('The new passwords do not match.');
        if(new_password===current_password)throw Error('Choose a different password.');
        return {current_password,new_password};
      },result=>complete(result,'Administrator password changed'));
  }

  async function loadStatus() {
    account.replaceChildren(note('Checking two-factor login…'));
    try {
      const status=await api(factors);
      if(!dialog.open||ended)return;
      const {enabled,recovery_codes_remaining:remaining}=status;
      const summary=enabled?'Two-factor login on · '+remaining+' recovery codes left':'Two-factor login off';
      account.replaceChildren(e('div',{class:'security-identity'},
        e('div',{},title('Administrator sign-in'),note(actor.email||actor.name)),
        e('span',{class:'security-state '+(enabled&&remaining?'is-protected':'')},summary)),
        actions(enabled?button('Replace recovery codes',()=>manage(true)):button('Set up two-factor login',start,'primary'),
          button('Change password',changePassword),enabled?button('Disable two-factor login',()=>manage(false),'danger'):null));
    } catch(problem) {
      account.replaceChildren(e('p',{class:'form-error',role:'alert'},problem.message),button('Retry',loadStatus));
    }
  }

  loadStatus();
  import('./security-controls.js').then(async({mountSecurityControls})=>{
    if(!dialog.open||ended)return;
    const cleanup=await mountSecurityControls(controls,{api,actor,toast,onClose:close,onUnreadCount});
    if(typeof cleanup==='function') {
      if(!dialog.open||ended)cleanup();
      else dispose=cleanup;
    }
  }).catch(()=>controls.replaceChildren(e('p',{class:'form-error',role:'alert'},'Could not load the server security controls. Close and reopen Security.')));
  return {get open(){return dialog.open;},sessionEnded(){ended=true;close();}};
}
