// 登入後的詢問視窗。由 background.js 以 iframe 放進網頁右上角，內容與網頁互相隔離：
// 網頁讀不到這裡的文字，這裡也拿不到密碼（密碼只留在背景程式，按下儲存才寫入）。
const $ = (id) => document.getElementById(id);
const send = (msg) => chrome.runtime.sendMessage(msg);
const tell = (msg) => parent.postMessage({ fenshen: true, ...msg }, '*');
const card = document.querySelector('.card');

const offer = await send({ t: 'offer' });
if (!offer?.kind) tell({ close: true });
else {
  const isNew = offer.kind === 'new';
  $('title').textContent = isNew ? '要存成新角色嗎？' : '要更新密碼嗎？';
  $('text').textContent = isNew
    ? `你剛用「${offer.username}」登入${offer.site}。${offer.adopt ? '存成角色後，這個分頁會直接變成它，不必再登入一次。' : '存起來之後，從選單點它就會自動登入。'}`
    : `你剛用新的密碼登入「${offer.role}」（${offer.username}）。要把分身登入裡存的密碼換成這一組嗎？`;
  $('role-field').hidden = !isNew;
  $('role').value = offer.role;
  $('save').textContent = isNew ? '儲存' : '更新密碼';
  card.hidden = false;

  // 大小由內容決定，告訴外層的 iframe
  const m = getComputedStyle(document.body);
  const px = (...sides) => sides.reduce((n, side) => n + parseFloat(m[`margin${side}`]), 0);
  const resize = () => { const r = card.getBoundingClientRect(); tell({ w: r.width + px('Left', 'Right'), h: r.height + px('Top', 'Bottom') }); };
  new ResizeObserver(resize).observe(card);
  resize();

  const done = (text) => {
    card.querySelector('.actions').hidden = true;
    $('role-field').hidden = true;
    $('title').textContent = text;
    $('text').hidden = true;
    setTimeout(() => tell({ close: true }), 1600);
  };
  $('save').onclick = async () => {
    $('save').disabled = true;
    const result = await send({ t: 'offerSave', role: $('role').value });
    done(result?.error ?? (result?.adopted ? '已存成新角色，這個分頁現在就是它' : isNew ? '已存成新角色' : '已更新密碼'));
    if (result?.adopted) setTimeout(() => send({ t: 'offerReload' }), 1200); // 重新載入後才會完整套用隔離
  };
  $('later').onclick = async () => { await send({ t: 'offerDismiss' }); tell({ close: true }); };
  $('never').onclick = async () => { await send({ t: 'offerDismiss', never: true }); tell({ close: true }); };
  $('role').onkeydown = (e) => { if (e.key === 'Enter') $('save').click(); };
  document.onkeydown = (e) => { if (e.key === 'Escape') $('later').click(); };
}
