// Only the blank new-password controls on subscriber/reseller forms opt in.
export function passwordField(input, form) {
  const wrapper = document.createElement('div');
  wrapper.className = 'password-visibility';
  input.value = '';
  input.setAttribute('autocapitalize', 'off');
  input.setAttribute('spellcheck', 'false');

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'password-visibility-button';
  button.disabled = input.disabled || input.readOnly;
  button.setAttribute('aria-controls', input.id);
  const ns = 'http://www.w3.org/2000/svg';
  const eye = document.createElementNS(ns, 'svg');
  eye.setAttribute('viewBox', '0 0 24 24');
  eye.setAttribute('aria-hidden', 'true');
  const outline = document.createElementNS(ns, 'path');
  outline.setAttribute('d', 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z');
  const slash = document.createElementNS(ns, 'path');
  slash.setAttribute('d', 'M3 3l18 18');
  eye.append(outline, slash);
  button.append(eye);
  function show(visible) {
    input.type = visible ? 'text' : 'password';
    button.title = visible ? 'Hide password' : 'Show password';
    button.setAttribute('aria-label', button.title);
    slash.setAttribute('visibility', visible ? 'visible' : 'hidden');
  }
  show(false);
  button.addEventListener('click', () => {
    if (!input.disabled && !input.readOnly) show(input.type === 'password');
  });
  wrapper.hidePassword = () => show(false);
  form.addEventListener('reset', wrapper.hidePassword);
  form.addEventListener('submit', wrapper.hidePassword);
  wrapper.append(input, button);
  return wrapper;
}
