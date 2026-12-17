// 以 chrome.scripting.executeScript 注入，所以每個函式都必須自成一體，不能引用外部變數。

// 找登入欄位並填入。回傳 password（可送出）、username（兩段式登入的第一段）、extra（還有其他欄位要人工填）、change（更改密碼的畫面，不填）、none。
export async function fillLogin(username, password, skipUsername, timeout) {
  const shown = (el) => !el.disabled && !el.readOnly && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  const inputs = () => [...document.querySelectorAll('input')].filter(shown);
  const isText = (el) => ['text', 'email', 'tel', 'number'].includes(el.type);
  const hint = (el) => [el.name, el.id, el.autocomplete, el.placeholder, el.getAttribute('aria-label'),
    ...[...(el.labels ?? [])].map((l) => l.textContent)].join(' ');
  const looksUser = (el) => /user|account|e-?mail|login|phone|mobile|帳號|帳戶|信箱|郵件|手機|電話|身分證|員工編號|工號/i.test(hint(el));
  // 不看 autocomplete：很多登入頁會故意設成 new-password 來關閉瀏覽器的自動填入
  const looksNew = (el) => /new.?pass|confirm|新密碼|確認密碼|再次輸入/i.test([el.name, el.id, el.placeholder, el.getAttribute('aria-label'), ...[...(el.labels ?? [])].map((l) => l.textContent)].join(' '));
  const put = (el, value) => {
    el.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, value); // React 需要走原生 setter
    el.dispatchEvent(new InputEvent('input', { bubbles: true, data: value, inputType: 'insertText' }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };

  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const all = inputs();
    const pass = all.find((el) => el.type === 'password');
    if (pass) {
      const scope = pass.form ? all.filter((el) => el.form === pass.form) : all;
      if (scope.filter((el) => el.type === 'password').length > 1 || looksNew(pass)) return 'change';
      const before = scope.slice(0, scope.indexOf(pass)).filter(isText);
      const user = scope.find((el) => isText(el) && /username/i.test(el.autocomplete)) ?? before.findLast(looksUser) ?? before.at(-1);
      if (user && !(skipUsername && user.value)) put(user, username);
      put(pass, password);
      const extra = scope.find((el) => isText(el) && el !== user && !el.value && (pass.form || looksUser(el)));
      if (extra) { extra.focus(); return 'extra'; }
      return 'password';
    }
    if (!skipUsername) {
      const user = all.find((el) => isText(el) && looksUser(el) && !el.closest('[role=search]'));
      if (user) { put(user, username); return 'username'; }
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return 'none';
}

export async function submitLogin() {
  const shown = (el) => el.getClientRects().length > 0;
  const all = [...document.querySelectorAll('input')].filter((el) => shown(el) && !el.disabled);
  const field = all.find((el) => el.type === 'password') ?? (all.includes(document.activeElement) ? document.activeElement : all.find((el) => el.value));
  if (!field) return false;
  const text = (b) => (b.innerText || b.value || b.getAttribute('aria-label') || '').trim();
  const label = /登入|登錄|登录|下一步|繼續|log ?in|sign ?in|next|continue|submit/i;
  const other = /google|facebook|line|apple|github|microsoft|註冊|忘記|sign ?up|forgot/i;
  const find = () => {
    const buttons = [...(field.form ?? document).querySelectorAll('button, input[type=submit], [role=button]')].filter(shown);
    return buttons.find((b) => label.test(text(b)) && !other.test(text(b)))
      ?? (field.form && buttons.find((b) => b.type === 'submit' && !other.test(text(b))));
  };
  for (let i = 0; i < 20; i++) { // 有些表單驗證完才會啟用按鈕
    const button = find();
    if (button && !button.disabled && button.ariaDisabled !== 'true') { button.click(); return true; }
    if (!button) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  if (field.form) { field.form.requestSubmit(); return true; }
  for (const type of ['keydown', 'keypress', 'keyup']) {
    field.dispatchEvent(new KeyboardEvent(type, { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true, cancelable: true }));
  }
  return true;
}

export async function hasPassword(timeout) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if ([...document.querySelectorAll('input[type=password]')].some((el) => el.getClientRects().length > 0)) return true;
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}
