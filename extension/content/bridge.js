// 橋接：isolate.js 跑在網頁那一側，拿不到擴充功能 API，由這支轉送訊息給背景程式。
(() => {
  const toPage = (msg) => document.dispatchEvent(new CustomEvent('__rs_in', { detail: JSON.stringify(msg) }));

  document.addEventListener('__rs_out', async (e) => {
    let msg;
    try { msg = JSON.parse(e.detail); } catch { return; }
    if (msg.t === 'hello') return toPage({ t: 'ready' });
    if (!['who', 'set', 'sync', 'adopted'].includes(msg.t)) return;
    try {
      const reply = await chrome.runtime.sendMessage({ t: msg.t, line: msg.line, mark: msg.mark, url: location.href });
      toPage({ t: 'reply', id: msg.id, reply });
    } catch {
      toPage({ t: 'reply', id: msg.id, reply: null }); // 擴充功能剛被重新載入
    }
  });
  toPage({ t: 'ready' });

  // ── 在分頁列標示角色 ─────────────────────────────────────
  // 同網站的角色共用一個分頁群組，所以用分頁圖示（角色顏色＋第一個字）與標題開頭來分辨。
  if (window !== window.top) return;
  // 與 styles/design-token.css 的 --ui-ref-color-*-600 同值；網頁裡讀不到擴充功能的 token。
  const FILL = {
    grey: '#5f6368', blue: '#1a73e8', red: '#d93025', yellow: '#f9ab00', green: '#188038',
    pink: '#d01884', purple: '#a142f4', cyan: '#007b83', orange: '#fa903e',
  };
  const DARK_TEXT = ['yellow', 'orange'];
  let badge = null, prefix = '', icon = null, observer = null;

  const tidy = (text) => text.replace(/[\t\n\f\r ]+/g, ' ').trim();

  function paint() {
    if (!badge || !document.head) return;
    // 網頁可能拿現有標題再加工，所以先移除所有舊標示再補一次
    // document.title 讀出來會去頭尾空白、合併連續空白，這裡用同樣規則，否則永遠不相等而反覆改寫
    const title = tidy(prefix + tidy(document.title.split(prefix).join('')));
    if (document.title !== title) document.title = title;
    for (const link of document.head.querySelectorAll('link[rel~="icon"]')) {
      if (link !== icon) link.rel = 'fenshen-disabled';
    }
    if (!icon.isConnected) document.head.append(icon);
  }
  function setBadge({ role, color }) {
    if (!role || !document.head) return;
    if (prefix) document.title = document.title.split(prefix).join('');
    badge = { role, color };
    prefix = `${tidy(role)}｜`;
    const letter = `&#${[...role][0].codePointAt(0)};`;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="${FILL[color]}"/>`
      + `<text x="16" y="23" font-family="system-ui,sans-serif" font-size="21" font-weight="700" text-anchor="middle" fill="${DARK_TEXT.includes(color) ? '#151518' : '#fff'}">${letter}</text></svg>`;
    icon ??= Object.assign(document.createElement('link'), { rel: 'icon', type: 'image/svg+xml' });
    icon.href = `data:image/svg+xml,${encodeURIComponent(svg)}`;
    paint();
    if (observer) return;
    observer = new MutationObserver(paint);
    observer.observe(document.head, { childList: true, subtree: true, characterData: true });
  }
  chrome.runtime.onMessage.addListener((msg) => { if (msg.t === 'badge') setBadge(msg); });
  const ask = () => chrome.runtime.sendMessage({ t: 'badge' }).then(setBadge, () => {});
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ask, { once: true });
  else ask();
})();
