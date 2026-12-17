// 中繼頁：請求被 background.js 的規則攔到這裡，等分頁歸屬與 cookie 都套用完才前往原本的網址。
const wanted = location.hash.slice(1);
const { url, error } = await chrome.runtime.sendMessage({ t: 'release', url: wanted });
if (url) location.replace(url);
else document.body.textContent = error ?? '無法接續剛才的跳轉，請回上一頁再試一次。';
