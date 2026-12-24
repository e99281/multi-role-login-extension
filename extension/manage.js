import { makeBackup, mergeBackup } from './lib/backup.js';
import { formatRows, parseRows } from './lib/import.js';
import { COLORS, COLOR_NAMES, getGrouping, getSites, newId, normalizeUrl, ROLE_PARAM, roleUrl, saveGrouping, saveSites } from './lib/store.js';

const $ = (sel, root = document) => root.querySelector(sel);
const clone = (id) => $(id).content.firstElementChild.cloneNode(true);
const list = $('#sites');

function markDirty(form) {
  form.dataset.dirty = 'true';
  $('[type=submit]', form).disabled = false;
  $('.saved', form).textContent = '尚未儲存';
  $('.toggle', form).refresh?.();
}
// 有內容還沒儲存時，關閉或離開頁面前由瀏覽器提醒
window.addEventListener('beforeunload', (e) => { if ($('form[data-dirty]')) e.preventDefault(); });

// 把選單接到按鈕上：點外面或按 Esc 會自動關閉
function attachMenu(button, menu) {
  menu.id = `menu-${newId()}`;
  button.popoverTargetElement = menu;
  button.style.anchorName = `--${menu.id}`;
  menu.style.positionAnchor = `--${menu.id}`;
  menu.addEventListener('click', (e) => { if (e.target.closest('button')) menu.hidePopover(); });
}

function accountEl(account = {}) {
  const el = clone('#account');
  el.dataset.id = account.id ?? newId();
  el.dataset.username = account.id ? account.username : ''; // 儲存時用來判斷是不是換了帳號
  el.setAttribute('aria-label', account.role || '新角色');
  const swatch = $('.swatch', el), colors = $('.colors', el);
  el.setColor = (color) => {
    $('[name=color]', el).value = color;
    $('.role', swatch).dataset.color = color;
    swatch.setAttribute('aria-label', `更換顏色，目前是${COLOR_NAMES[color]}色`);
    for (const b of colors.children) b.setAttribute('aria-pressed', String(b.dataset.color === color));
  };
  colors.append(...COLORS.map((c) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.dataset.color = c;
    b.title = COLOR_NAMES[c];
    b.setAttribute('aria-label', COLOR_NAMES[c]);
    b.onclick = () => { el.setColor(c); markDirty(el.closest('form')); };
    return b;
  }));
  attachMenu(swatch, colors);
  el.setColor(account.color ?? COLORS[0]);
  for (const name of ['role', 'username', 'password']) $(`[name=${name}]`, el).value = account[name] ?? '';
  const password = $('[name=password]', el);
  if (account.id && account.username && !account.password) { // 例如匯入了不含密碼的備份
    password.setAttribute('aria-invalid', 'true');
    password.nextElementSibling.textContent = '請補上密碼';
  }
  const show = $('.show', el);
  const reveal = (visible) => {
    password.type = visible ? 'text' : 'password';
    show.setAttribute('aria-pressed', String(visible));
    show.title = visible ? '隱藏密碼' : '顯示密碼';
  };
  reveal(false);
  show.onclick = () => reveal(password.type === 'password');
  const role = $('[name=role]', el);
  const showLetter = () => { $('.role', swatch).textContent = [...role.value.trim()][0] ?? ''; };
  showLetter();
  role.addEventListener('input', showLetter);
  const remove = $('.remove', el);
  remove.setAttribute('aria-label', `刪除角色 ${account.role ?? ''}`.trim());
  // 儲存前都能復原；還沒填任何內容的空白列直接移除
  const setRemoved = (removed) => {
    el.toggleAttribute('data-removed', removed);
    for (const c of el.querySelectorAll('input, .swatch')) c.disabled = removed;
    $('.undo', el).hidden = !removed;
    show.hidden = remove.hidden = removed;
    markDirty(el.closest('form'));
  };
  remove.onclick = () => {
    if (!['role', 'username', 'password'].some((n) => $(`[name=${n}]`, el).value)) { el.remove(); return; }
    setRemoved(true);
    $('.undo', el).focus();
  };
  $('.undo', el).onclick = () => { setRemoved(false); remove.focus(); };
  return el;
}

function siteEl(site) {
  const el = clone('#site');
  el.dataset.id = site.id;
  for (const name of ['name', 'loginUrl', 'formOrigin', 'extra']) $(`[name=${name}]`, el).value = site[name] ?? '';
  const accounts = $('.accounts', el);
  const add = (account) => {
    const used = [...accounts.querySelectorAll('[name=color]')].map((s) => s.value);
    const color = COLORS.find((c) => !used.includes(c)) ?? COLORS[0];
    accounts.append(accountEl({ color, ...account }));
  };
  (site.accounts.length ? site.accounts : [{}]).forEach(add);
  $('.add-account', el).onclick = () => { add({}); $('[name=role]', accounts.lastElementChild).focus(); };
  attachMenu($('.more-open', el), $('.more', el));

  // 「貼上多筆」與「複製清單」共用同一個位置，一次只開一個
  const paste = $('.paste', el), copy = $('.copy', el);
  const panels = [[paste, $('.paste-open', el)], [copy, $('.copy-open', el)]];
  const showPanel = (target) => panels.forEach(([panel, button]) => {
    panel.hidden = panel !== target;
    button.setAttribute('aria-expanded', String(!panel.hidden));
  });
  for (const [panel, button] of panels) button.onclick = () => {
    showPanel(panel.hidden ? panel : null);
    if (!panel.hidden) $('textarea, button', panel).focus();
  };
  const value = (row, name) => $(`[name=${name}]`, row).value;
  const rowsNow = () => [...accounts.children].filter((row) => !row.hasAttribute('data-removed') && value(row, 'username').trim());

  const addPasted = () => {
    const { accounts: rows, skipped } = parseRows($('.paste-text', el).value);
    const shared = $('.paste-password', el).value;
    const known = new Map(rowsNow().map((row) => [value(row, 'username').trim(), row]));
    let added = 0;
    const changed = new Set(), seen = new Set();
    for (const r of rows) {
      const row = known.get(r.username);
      // 共用密碼只給新角色，或原本就沒填密碼的角色
      const password = r.password || (!row || !value(row, 'password') ? shared : '');
      if (!row) {
        add({ role: r.role, username: r.username, password, ...(r.color && { color: r.color }) });
        known.set(r.username, accounts.lastElementChild);
        seen.add(r.username);
        added++;
        continue;
      }
      for (const [name, next] of Object.entries({ role: r.role, password, color: r.color })) {
        const input = $(`[name=${name}]`, row);
        if (!next || input.value === next) continue;
        if (name === 'color') row.setColor(next);
        else input.value = next;
        if (name === 'role') input.dispatchEvent(new Event('input')); // 更新圖示的字
        if (!seen.has(r.username)) changed.add(r.username);
      }
    }
    if (added) for (const row of [...accounts.children]) if (!value(row, 'role') && !value(row, 'username')) row.remove(); // 新網站預設的空白列
    if (rows.length) {
      $('.paste-text', el).value = $('.paste-password', el).value = '';
      showPanel(null);
    }
    const done = [added && `加入 ${added} 個`, changed.size && `更新 ${changed.size} 個`].filter(Boolean).join('、');
    if (done) markDirty(el);
    $('.saved', el).textContent = [
      done ? `已${done}，尚未儲存` : rows.length ? '內容相同，沒有變更' : '沒有可加入的角色',
      skipped.length && `${skipped.length} 列看不懂，已略過`,
    ].filter(Boolean).join('；');
  };
  $('.copy-rows', el).onclick = async () => {
    const withPassword = $('.copy-password', el).checked;
    const rows = rowsNow().map((row) => Object.fromEntries(['role', 'username', 'password', 'color'].map((n) => [n, value(row, n)])));
    await navigator.clipboard.writeText(formatRows(rows, withPassword));
    showPanel(null);
    $('.copy-password', el).checked = false;
    $('.saved', el).textContent = `已複製 ${rows.length} 個角色，${withPassword ? '包含' : '不含'}密碼`;
  };
  copy.oninput = (e) => e.stopPropagation();
  $('.paste-add', el).onclick = addPasted;
  paste.oninput = (e) => e.stopPropagation(); // 貼上區的內容還不算網站的變更
  $('.paste-password', el).onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); addPasted(); } };

  const toggle = $('.toggle', el);
  toggle.refresh = () => {
    $('h2', el).textContent = value(el, 'name').trim() || '新網站';
    const count = rowsNow().length;
    const missing = rowsNow().filter((row) => !value(row, 'password')).length;
    $('.summary', el).textContent = toggle.ariaExpanded === 'true' ? ''
      : `${count} 個角色${missing ? `，${missing} 個缺密碼` : ''}${el.dataset.dirty ? '，尚未儲存' : ''}`;
  };
  el.expand = (open) => { toggle.ariaExpanded = String(open); $('.site-body', el).hidden = !open; toggle.refresh(); };
  toggle.onclick = () => el.expand($('.site-body', el).hidden);
  el.expand(false);
  el.snapshot = site.isNew ? null : signature(site);

  const submit = $('[type=submit]', el);
  submit.disabled = !site.isNew; // 沒有改動就不必儲存
  submit.textContent = site.isNew ? '儲存' : '儲存變更';
  el.oninput = () => markDirty(el);
  el.onsubmit = (e) => { e.preventDefault(); save(el); };
  $('.copy-claude', el).onclick = async () => {
    const all = await getSites();
    const saved = all.find((s) => s.id === el.dataset.id);
    if (!saved) { $('.saved', el).textContent = '請先儲存再複製'; return; }
    await navigator.clipboard.writeText(claudeGuide(saved, all));
    $('.saved', el).textContent = /[?#]/.test(saved.loginUrl)
      ? '已複製，不含密碼。登入網址帶有參數，分享前請確認裡面沒有登入票券' : '已複製，不含密碼';
  };
  $('.remove-site', el).onclick = async () => {
    const name = $('[name=name]', el).value || '這個網站';
    if (!confirm(`刪除「${name}」和底下所有角色的帳號密碼？刪除後無法復原。`)) return;
    await exclusive(async () => saveSites((await getSites()).filter((s) => s.id !== el.dataset.id)));
    el.remove();
  };
  return el;
}

function claudeGuide({ id, name, loginUrl, accounts }, sites) {
  // 同網域的其他網站也有相同帳號時，改用角色代號才不會認錯
  const origin = (url) => new URL(url).origin;
  const others = sites.filter((s) => s.id !== id && origin(s.loginUrl) === origin(loginUrl)).flatMap((s) => s.accounts.map((a) => a.username));
  const key = (a) => (others.includes(a.username) ? a.id : a.username);
  return `測試「${name}」時，用 Claude in Chrome 開下面的網址，分頁就會以該角色登入（由「分身登入」擴充功能處理，不同角色可以同時開）：

${accounts.map((a) => `- ${a.role}：${roleUrl(loginUrl, key(a))}`).join('\n')}

- 每個角色各開一個新分頁。分頁標題開頭是角色名稱，操作前先確認沒有認錯。
- 登入後要直接開某一頁，在該頁網址加上同一個 ${ROLE_PARAM} 參數，例如 ?${ROLE_PARAM}=${key(accounts[0])}（網址已有 ? 就用 &）。
- 分頁或群組被關掉時，重新開上面的網址即可，登入狀態會保留。
- 停在登入頁表示登入已過期：帳號密碼會自動填好，請告訴我去輸入驗證碼，不要自己處理驗證碼。
`;
}

// 網站內容的指紋，用來發現別的分頁也改過
const signature = (site) => site && JSON.stringify([site.name, site.loginUrl, site.formOrigin, site.extra ?? '',
  site.accounts.map((a) => [a.id, a.role, a.color, a.username, a.password])]);

// 讀取、比對、寫入要一氣呵成，否則兩個管理頁同時儲存會互相蓋掉
const exclusive = (job) => navigator.locks.request('sites', job);
const save = (el) => exclusive(() => saveNow(el));

async function saveNow(el) {
  let firstBad = null;
  const read = (root, name, check) => {
    const input = $(`[name=${name}]`, root);
    const value = name === 'password' ? input.value : input.value.trim();
    const message = check?.(value) ?? '';
    input.setAttribute('aria-invalid', String(!!message));
    input.nextElementSibling.textContent = message;
    if (message) firstBad ??= input;
    return value;
  };
  const need = (text) => (v) => (v ? '' : text);
  const loginUrl = normalizeUrl(read(el, 'loginUrl', (v) => (normalizeUrl(v) ? '' : '請填完整網址，例如 https://staging.example.com/login')));
  const form = read(el, 'formOrigin', (v) => (!v || normalizeUrl(v) ? '' : '請填網址，例如 https://sso.example.com'));
  const name = read(el, 'name') || (loginUrl ? new URL(loginUrl).host : '');
  const seen = new Set();
  const unique = (v) => (!v ? '請填帳號' : seen.has(v) ? '這個帳號已經有了' : (seen.add(v), ''));
  const accounts = [...el.querySelectorAll('.account:not([data-removed])')].map((a) => ({
    id: a.dataset.id,
    role: read(a, 'role', need('請填角色名稱')),
    color: $('[name=color]', a).value,
    username: read(a, 'username', unique),
    password: read(a, 'password', need('請填密碼')),
  }));
  if (firstBad) { $('.saved', el).textContent = ''; return firstBad.focus(); }

  // 換了帳號就是換了一個人：給新的代號，舊帳號的登入狀態與分頁才不會被沿用
  for (const [i, row] of [...el.querySelectorAll('.account:not([data-removed])')].entries()) {
    if (row.dataset.username && row.dataset.username !== accounts[i].username) accounts[i].id = row.dataset.id = newId();
  }
  const extra = read(el, 'extra');
  const site = { id: el.dataset.id, name, loginUrl, formOrigin: form ? new URL(normalizeUrl(form)).origin : '', ...(extra && { extra }), accounts };
  const sites = await getSites();
  const i = sites.findIndex((s) => s.id === site.id);
  if (el.snapshot && signature(sites[i]) !== el.snapshot) {
    const what = i < 0 ? '刪除了。要重新建立嗎？' : '修改過。要用這裡的內容蓋掉那邊的修改嗎？';
    if (!confirm(`「${name}」剛在另一個分頁${what}`)) return;
  }
  el.snapshot = signature(site);
  i < 0 ? sites.push(site) : (sites[i] = site);
  await saveSites(sites);
  $('[name=name]', el).value = name;
  $('[name=loginUrl]', el).value = loginUrl;
  $('[name=formOrigin]', el).value = site.formOrigin;
  el.querySelectorAll('[data-removed]').forEach((row) => row.remove());
  el.querySelectorAll('.account').forEach((row) => { row.dataset.username = $('[name=username]', row).value.trim(); });
  delete el.dataset.dirty;
  $('[type=submit]', el).disabled = true;
  $('[type=submit]', el).textContent = '儲存變更';
  $('.toggle', el).refresh();
  $('.saved', el).textContent = '已儲存';
}

function addSite(loginUrl = '') {
  const el = siteEl({ id: newId(), name: '', loginUrl, accounts: [], isNew: true });
  list.prepend(el);
  el.expand(true);
  $(loginUrl ? '[name=name]' : '[name=loginUrl]', el).focus();
}

const sites = await getSites();
list.append(...sites.map(siteEl));
// 別的分頁改了資料：這裡沒有未儲存的內容就直接更新；有的話等儲存時再問
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.sites) return;
  const next = changes.sites.newValue ?? [];
  for (const el of [...list.children]) {
    const site = next.find((s) => s.id === el.dataset.id);
    if (!el.snapshot || el.dataset.dirty || signature(site) === el.snapshot) continue;
    if (!site) { el.remove(); continue; }
    const fresh = siteEl(site);
    fresh.expand(!$('.site-body', el).hidden);
    el.replaceWith(fresh);
  }
  for (const site of next) if (![...list.children].some((el) => el.dataset.id === site.id)) list.append(siteEl(site));
});
const grouping = $('#grouping');
grouping.value = await getGrouping();
grouping.onchange = () => saveGrouping(grouping.value);
$('#add-site').onclick = () => addSite();

// ── 整體備份與還原 ───────────────────────────────────────────
const backupStatus = $('#backup-status');
attachMenu($('#backup-open'), $('.backup'));
$('#export').onclick = async () => {
  const withPassword = $('#backup-password').checked;
  const data = makeBackup(await getSites(), await getGrouping(), withPassword);
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  Object.assign(document.createElement('a'), { href: url, download: `分身登入-備份-${new Date().toLocaleDateString('sv')}.json` }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  $('#backup-password').checked = false;
  const roles = data.sites.reduce((n, s) => n + s.accounts.length, 0);
  backupStatus.textContent = `已匯出 ${data.sites.length} 個網站、${roles} 個角色，${withPassword ? '包含密碼，請妥善保管' : '不含密碼'}`
    + ($('form[data-dirty]') ? '。尚未儲存的修改不在裡面' : '');
};
$('#import').onclick = () => $('#import-file').click();
$('#import-file').onchange = async (e) => {
  const [file] = e.target.files;
  e.target.value = ''; // 同一個檔案可以再選一次
  if (!file) return;
  let data;
  try {
    if (file.size > 2_000_000) throw new Error('too large');
    data = JSON.parse(await file.text());
  } catch {
    backupStatus.textContent = '讀不懂這個檔案，請選擇「匯出備份」產生的檔案。';
    return;
  }
  await exclusive(async () => {
    const before = await getSites();
    const result = mergeBackup(before, data);
    if (result.error) { backupStatus.textContent = result.error; return; }
    const { stats } = result;
    if (!stats.sites && !stats.accounts && !stats.updated && JSON.stringify(result.sites) === JSON.stringify(before)) {
      backupStatus.textContent = '備份的內容和現在一樣，沒有變更。';
      return;
    }
    const summary = `新增 ${stats.sites} 個網站、${stats.accounts} 個角色，更新 ${stats.updated} 個角色`;
    if (!confirm(`要匯入這份備份嗎？\n\n${summary}。\n現有的網站和角色不會被刪除。`)) return;
    await saveSites(result.sites);
    if (!before.length && ['site', 'role'].includes(data.grouping)) { // 全新還原時，連分組設定一起帶回來
      await saveGrouping(data.grouping);
      grouping.value = data.grouping;
    }
    backupStatus.textContent = `已匯入：${summary}`
      + (stats.missing ? `。有 ${stats.missing} 個角色沒有密碼，請補上後儲存` : '。各角色要重新登入一次');
  });
};
const params = new URLSearchParams(location.search);
const adding = params.get('add');
// 從選單過來時展開目前的網站，否則展開第一個
if (!adding) ([...list.children].find((el) => el.dataset.id === params.get('site')) ?? list.firstElementChild)?.expand(true);
if (adding || !sites.length) addSite(adding ?? '');
if (adding) history.replaceState(null, '', 'manage.html'); // 重新整理時不要再新增一次
