import { getSites } from './lib/store.js';

const $ = (sel, root = document) => root.querySelector(sel);
const send = (msg) => chrome.runtime.sendMessage(msg);
const clone = (id) => $(id).content.firstElementChild.cloneNode(true);
const originOf = (url) => { try { return new URL(url).origin; } catch { return null; } };

const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
const here = /^https?:/.test(tab?.url ?? '') ? new URL(tab.url) : null;

async function run(msg) {
  await send({ ...msg, here: tab?.id });
  window.close();
}

let siteHere = null; // 目前分頁所屬的網站

async function render() {
  const [sites, state] = await Promise.all([getSites(), send({ t: 'state', here: tab?.id })]);
  // 登入後常會跳到別的網域，所以除了登入網域，也看這個分頁屬於哪個角色、以及角色去過哪些網域
  const isHere = (s) => s.accounts.some((a) => a.id === state.tabs[tab?.id])
    || (here && ([originOf(s.loginUrl), s.formOrigin].includes(here.origin) || !!state.known?.[s.id]?.includes(here.hostname)));
  siteHere = sites.find(isHere)?.id ?? null;
  const sorted = [...sites].sort((a, b) => Number(!!isHere(b)) - Number(!!isHere(a)));

  $('#sites').replaceChildren(...sorted.map((site) => {
    const el = clone('#site');
    $('h2', el).textContent = site.name;
    const toggle = $('.toggle', el);
    const expand = (open) => {
      toggle.setAttribute('aria-expanded', String(open));
      $('ul', el).hidden = !open;
      $('.host', el).textContent = open ? new URL(site.loginUrl).host : `${site.accounts.length} 個角色`;
    };
    expand(!sites.some(isHere) || !!isHere(site)); // 在某個網站時，只展開它
    toggle.onclick = () => expand($('ul', el).hidden);
    const all = $('.open-all', el);
    all.hidden = site.accounts.length < 2 || site.accounts.every((a) => state.reachable.includes(a.id));
    all.onclick = () => run({ t: 'openAll', siteId: site.id });
    $('ul', el).append(...site.accounts.map((a) => {
      const li = clone('#row');
      const open = state.reachable.includes(a.id);
      const elsewhere = !open && state.open.includes(a.id);
      const current = state.tabs[tab?.id] === a.id;
      const waiting = state.waiting.includes(a.id);
      $('.role', li).textContent = [...a.role][0];
      $('.name', li).textContent = a.role;
      $('.role', li).dataset.color = a.color;
      $('.user', li).textContent = a.username;
      if (current) $('.row', li).setAttribute('aria-current', 'true');
      const status = $('.status', li);
      status.textContent = waiting ? '待輸入驗證碼' : current ? '目前分頁' : elsewhere ? '在其他群組' : open ? '已開啟' : '';
      status.classList.toggle('waiting', waiting);
      if (status.textContent === '已開啟') status.innerHTML = '<span class="dot"></span><span class="sr-only">已開啟</span>';
      $('.row', li).title = open ? `切到「${a.role}」的分頁` : elsewhere ? `在目前的群組開啟「${a.role}」` : `以「${a.role}」登入`;
      $('.row', li).onclick = () => run({ t: 'open', id: a.id });
      const another = $('.another', li);
      another.title = `再開一個「${a.role}」的分頁`;
      another.setAttribute('aria-label', another.title);
      another.toggleAttribute('data-off', !open); // 還沒開啟時，點角色本身就會開
      another.onclick = () => run({ t: 'another', id: a.id });
      const again = $('.relogin', li);
      again.title = '清除登入狀態，重新登入';
      again.setAttribute('aria-label', `重新登入「${a.role}」`);
      const confirm = $('.confirm', li);
      const ask = (show) => { confirm.hidden = !show; again.setAttribute('aria-expanded', String(show)); };
      ask(false);
      again.onclick = () => { ask(confirm.hidden); if (!confirm.hidden) $('.confirm-yes', li).focus(); };
      $('.confirm-yes', li).onclick = () => run({ t: 'relogin', id: a.id });
      $('.confirm-no', li).onclick = () => { ask(false); again.focus(); };
      const note = waiting ? '' : state.notes[a.id]; // 等驗證碼不是錯誤，標在狀態就好
      $('.note', li).textContent = note ?? '';
      $('.note', li).hidden = !note;
      return li;
    }));
    return el;
  }));

  if (!sites.length) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.innerHTML = '<h2>還沒有角色</h2><p class="meta"></p>';
    $('p', empty).textContent = here ? '目前在登入頁的話，按「加入這個網站」就能開始。' : '先打開你要測試的登入頁，再按一次這個圖示。';
    $('#sites').append(empty);
  }
  $('#add').hidden = !here || sites.some(isHere) || !!state.tabs[tab?.id];
  $('#detach').hidden = !state.tabs[tab?.id];
}

$('#add').onclick = () => {
  chrome.tabs.create({ url: `manage.html?add=${encodeURIComponent(here.href)}` });
  window.close();
};
$('#detach').onclick = () => run({ t: 'detach' });
$('#manage').onclick = () => { chrome.tabs.create({ url: `manage.html${siteHere ? `?site=${siteHere}` : ''}` }); window.close(); };
render();
