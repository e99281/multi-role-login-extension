import { applyCookie, buildScopes, cookiesFor, domainMatch, parseSetCookie, toHeader, visible } from './lib/cookies.js';
import { COLORS, findAccount, getGrouping, getSites, newId, ROLE_PARAM, saveSites } from './lib/store.js';
import { fillLogin, hasPassword, mountPrompt, submitLogin, watchLogin } from './content/fill.js';

const ALL_TYPES = ['main_frame', 'sub_frame', 'stylesheet', 'script', 'image', 'font', 'object',
  'xmlhttprequest', 'ping', 'csp_report', 'media', 'websocket', 'webtransport', 'webbundle', 'other'];
const EXTENSION_ORIGIN = new URL(chrome.runtime.getURL('')).origin;
const LOGIN_WINDOW = 60_000;
const MANUAL_WINDOW = 10 * 60_000; // 有驗證碼時，等使用者自己輸入並送出的時間
const TYPED_WINDOW = 2 * 60_000; // 按下登入後，多久內離開登入畫面才算這次登入成功
const OFFER_WINDOW = 5 * 60_000; // 詢問要不要儲存，最多等多久
const RESTORE_WINDOW = 30_000; // 瀏覽器啟動後多久內出現的分頁算是還原的
const RULE_LIMIT = 900; // Chrome 的工作階段正規式規則上限是 1000，留一些給攔截用

// ── 狀態 ─────────────────────────────────────────────────────
// tabs：分頁 → 角色；pending：等著自動登入的分頁；notes：要在視窗上告訴使用者的訊息。
// offers：等使用者決定要不要存成角色的帳密，依分頁記錄，只放在記憶體。
// restorable：啟動當下就在的分頁，只有它們能憑頁面裡的標記認回角色，各一次。
// settled：已載入過頁面的分頁；hosts：角色分頁到過的主機。兩者用來判斷哪些新分頁要先攔住。
let live = { tabs: {}, pending: {}, groups: {}, notes: {}, settled: [], hosts: [], restorable: [], detached: [], offers: {}, startedAt: 0 };
let sessions = {}; // 角色 → { epoch, jar }，存在 local，關掉瀏覽器後登入狀態仍在

const ready = (async () => {
  await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }); // 網頁端的指令碼讀不到帳密
  const saved = (await chrome.storage.session.get('live')).live;
  live = { ...live, ...saved };
  sessions = (await chrome.storage.local.get('sessions')).sessions ?? {};
  const allTabs = await chrome.tabs.query({});
  live.settled = allTabs.filter((t) => /^https?:/.test(t.url ?? '')).map((t) => t.id);
  if (!saved) { // 瀏覽器剛啟動，或擴充功能剛重新載入
    live.startedAt = Date.now();
    live.restorable = allTabs.map((t) => t.id);
  }
  const open = new Set(allTabs.map((t) => String(t.id)));
  for (const id of Object.keys(live.tabs)) if (!open.has(id)) delete live.tabs[id];
  await saveLive();
  await flush();
})();

const saveLive = () => chrome.storage.session.set({ live });
const saveSessions = () => chrome.storage.local.set({ sessions });
const sessionOf = (accountId) => (sessions[accountId] ??= { epoch: 1, jar: [] });
const sidOf = (accountId) => `${accountId}.${sessionOf(accountId).epoch}`;
const tabsOf = (accountId) => Object.keys(live.tabs).filter((t) => live.tabs[t] === accountId).map(Number);

// 所有事件排隊依序處理，才能確定「某個請求送出時，cookie 應該是什麼」。
let queue = ready;
function enqueue(job) {
  const run = queue.then(job);
  queue = run.catch((e) => console.error('[分身登入]', e?.stack ?? e)); // 帶上位置，錯誤頁才看得出是哪一行
  return run;
}

// ── 把各角色的 cookie 變成依分頁生效的網路規則 ───────────────
const encode = (data) => btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(data))));
const marker = (data) => ({ header: 'server-timing', operation: 'append', value: `rs;desc="${encode(data)}"` });

// 專用網址只在這些主機有效：設定過的登入網域，以及角色去過的網域。其他網站用到同名參數不受影響。
function roleHosts(sites) {
  const hosts = sites.flatMap((s) => [s.loginUrl, s.formOrigin].filter(Boolean).map((u) => new URL(u).hostname));
  const visited = Object.values(sessions).flatMap((s) => s.jar.map((c) => c.domain));
  return [...new Set([...hosts, ...visited])].filter((h) => !h.startsWith('['));
}

// quota：每個角色最多幾條 cookie 規則。回傳規則與「規則被刪減的角色」。
function buildRules(sites, quota) {
  const addRules = [], trimmed = new Set();
  const add = (priority, condition, requestHeaders, responseHeaders) => addRules.push({
    id: addRules.length + 1, priority,
    condition: { resourceTypes: ALL_TYPES, ...condition },
    action: { type: 'modifyHeaders', requestHeaders, responseHeaders },
  });
  const hold = (condition) => addRules.push({
    id: addRules.length + 1, priority: 1, condition: { resourceTypes: ['main_frame'], requestMethods: ['get'], isUrlFilterCaseSensitive: true, ...condition },
    action: { type: 'redirect', redirect: { regexSubstitution: `${chrome.runtime.getURL('hold.html')}#\\0` } },
  });
  // 網址指定了角色：先攔到中繼頁，套上角色後才前往，網站不會收到這個參數。
  const entry = roleHosts(sites);
  if (entry.length) hold({ requestDomains: entry, regexFilter: `^https?://[^#]*[?&]${ROLE_PARAM}=.*` });

  const bound = Object.keys(live.tabs).map(Number);
  if (bound.length) {
    // 攔截一：從角色分頁開出的新分頁。還不知道屬於誰之前，一個請求都不送，
    // 否則登入票券會被用掉，身分也會寫進瀏覽器共用的 cookie。
    if (live.hosts.length) {
      hold({ excludedTabIds: [...new Set([...bound, ...live.settled])], initiatorDomains: live.hosts, regexFilter: '^https?://.*' });
    }
    // 攔截二：回應同時設定 cookie 又要轉址。先套用 cookie 再前往下一站，否則下一站會收到舊的登入狀態。
    // 用改寫 location 而不是 redirect 動作，因為 redirect 會讓「移除 set-cookie」失效。非轉址的回應不理會 location。
    addRules.push({
      id: addRules.length + 1, priority: 2,
      condition: { tabIds: bound, resourceTypes: ['main_frame'], responseHeaders: [{ header: 'set-cookie' }] },
      action: { type: 'modifyHeaders', responseHeaders: [{ header: 'location', operation: 'set', value: chrome.runtime.getURL('hold.html') }] },
    });
  }
  const firstParty = [...live.hosts, ...sites.map((s) => new URL(s.loginUrl).hostname)];
  for (const accountId of new Set(Object.values(live.tabs))) {
    const tabIds = tabsOf(accountId);
    const s = sidOf(accountId);
    // 這一條就足以隔離：不帶共用 cookie，也不寫回去。下面的 cookie 規則只是補上角色自己的。
    add(3, { tabIds }, [{ header: 'cookie', operation: 'remove' }],
      [{ header: 'set-cookie', operation: 'remove' }, marker({ s, n: 0, c: [] })]);
    let scopes = buildScopes(sessionOf(accountId).jar).filter(({ cookies }) => cookies.length).map((scope, i) => ({ ...scope, i }));
    if (scopes.length > quota) {
      trimmed.add(accountId);
      const main = ({ cookies }) => cookies.some((c) => firstParty.some((h) => domainMatch(h, c.domain)));
      scopes = scopes.map((scope) => ({ ...scope, main: main(scope) }))
        .sort((a, b) => b.main - a.main || a.i - b.i).slice(0, quota).sort((a, b) => a.i - b.i); // 優先保留測試網站自己的
    }
    for (const { regex, cookies, i } of scopes) {
      add(i + 4, { tabIds, regexFilter: regex, isUrlFilterCaseSensitive: true },
        [{ header: 'cookie', operation: 'set', value: toHeader(cookies) }],
        [marker({ s, n: i + 1, c: visible(cookies) })]);
    }
  }
  return { addRules, trimmed };
}

const TOO_MANY = '這個角色的 cookie 太多，超過 Chrome 的上限，登入狀態可能不完整。請按旋轉箭頭重新登入。';
let applied = null, trimmed = new Set();
async function flush() {
  const sites = await getSites();
  const accounts = new Set(Object.values(live.tabs));
  const count = [...accounts].reduce((n, id) => n + buildScopes(sessionOf(id).jar).length, 0);
  let built = buildRules(sites, count > RULE_LIMIT ? Math.floor(RULE_LIMIT / accounts.size) : Infinity);
  if (JSON.stringify(built.addRules) === applied) return;
  const removeRuleIds = (await chrome.declarativeNetRequest.getSessionRules()).map((r) => r.id);
  try {
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds, addRules: built.addRules });
    applied = JSON.stringify(built.addRules);
  } catch (e) {
    // 寧可讓角色變成未登入，也不能讓分頁在沒有隔離的情況下繼續
    console.error('[分身登入] 規則更新失敗，只保留隔離規則', e);
    built = buildRules(sites, 0);
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds, addRules: built.addRules });
    applied = null;
  }
  for (const id of built.trimmed) live.notes[id] = TOO_MANY;
  for (const id of trimmed) if (!built.trimmed.has(id) && live.notes[id] === TOO_MANY) delete live.notes[id];
  if (built.trimmed.size || trimmed.size) await saveLive();
  trimmed = built.trimmed;
}

async function storeCookies(accountId, lines, url, fromPage = false) {
  const s = sessionOf(accountId);
  const before = JSON.stringify(s.jar);
  for (const line of lines) {
    const cookie = parseSetCookie(line, url, { fromPage });
    if (cookie) s.jar = applyCookie(s.jar, cookie, { fromPage });
  }
  if (JSON.stringify(s.jar) === before) return;
  await saveSessions();
  await flush();
}

// ── 監看網路：收集 cookie，並補救來不及套用的請求 ─────────────
// 登入常是「設定 cookie 並立刻轉址」，轉址那一步可能比規則更新還快，送出去的就是舊 cookie。
// 這裡會比對實際送出的值，過期就忽略那次回應並重新載入。
const chains = new Map();  // requestId → 這串轉址中是否已換過 cookie
const stale = new Set();   // 帶著舊 cookie 送出的 requestId
const unbound = new Map(); // 尚未歸屬角色的分頁最近一次載入：{ requestId, url }，轉址時保留第一跳
const late = new Set();    // 搶在新 cookie 生效前送出的圖片、API 等請求
const documents = new Map(); // 分頁 → 目前頁面的載入：{ requestId, method, at }
const submitting = new Set(); // 正在自動送出登入的分頁，這時不能重新載入
const owners = new Map();  // requestId → 送出當時的角色與登入輪次
const heals = new Map();
const nextStops = new Map(); // 分頁 → 被攔截二擋下時，原本要轉去的網址：{ url, lost }，lost 表示表單內容無法轉送

function heal(tabId, url) {
  const last = heals.get(tabId);
  const now = Date.now();
  const count = last && last.url === url && now - last.at < 5000 ? last.count + 1 : 1;
  heals.set(tabId, { url, at: now, count });
  if (count > 2) return;
  return (url ? chrome.tabs.update(tabId, { url }) : chrome.tabs.reload(tabId)).catch(() => {});
}

// 分頁 → 可以指定角色的網址。只有使用者或其他擴充功能（例如 Claude in Chrome）直接開啟的網址會記在這裡。
// 網頁發起的、伺服器轉址而來的、經由我們的中繼頁轉出去的，都不算。
const roleRequests = new Map();
const lastNavigation = new Map(); // 分頁 → 最近一次導航的 requestId，同一個再次出現就是轉址
const noHash = (url) => url.split('#')[0];

chrome.webRequest.onBeforeRequest.addListener((d) => {
  const redirected = lastNavigation.get(d.tabId) === d.requestId;
  lastNavigation.set(d.tabId, d.requestId);
  if (!d.url.includes(`${ROLE_PARAM}=`)) return;
  const trusted = !redirected && (d.initiator === undefined
    || (d.initiator.startsWith('chrome-extension://') && d.initiator !== EXTENSION_ORIGIN));
  enqueue(() => { trusted ? roleRequests.set(d.tabId, noHash(d.url)) : roleRequests.delete(d.tabId); });
}, { urls: ['http://*/*', 'https://*/*'], types: ['main_frame'] });

const FILTER = { urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] };

chrome.webRequest.onSendHeaders.addListener((d) => {
  if (d.tabId < 0 || d.method === 'OPTIONS') return;
  const sent = d.requestHeaders?.find((h) => h.name.toLowerCase() === 'cookie')?.value ?? '';
  enqueue(async () => {
    const accountId = live.tabs[d.tabId];
    if (!owners.has(d.requestId)) owners.set(d.requestId, accountId ? sidOf(accountId) : null);
    const main = d.type === 'main_frame';
    if (main) documents.set(d.tabId, { requestId: d.requestId, method: d.method, at: Date.now() });
    if (!accountId) {
      if (main && d.method === 'GET' && unbound.get(d.tabId)?.requestId !== d.requestId) {
        unbound.set(d.tabId, { requestId: d.requestId, url: d.url });
      }
      return;
    }
    if (sent === toHeader(cookiesFor(sessionOf(accountId).jar, d.url)) || trimmed.has(accountId)) return;
    if (!main && !chains.has(d.requestId)) {
      late.add(d.requestId);
      return flush();
    }
    if (stale.has(d.requestId)) return; // 同一串轉址只補救第一跳，後面的跳轉都是舊 cookie 造成的
    stale.add(d.requestId);
    await flush();
    if (main && d.method === 'GET') await heal(d.tabId, d.url);
  });
}, FILTER, ['requestHeaders', 'extraHeaders']);

chrome.webRequest.onHeadersReceived.addListener((d) => {
  if (d.tabId < 0) return;
  const valuesOf = (name) => (d.responseHeaders ?? []).filter((h) => h.name.toLowerCase() === name).map((h) => h.value ?? '');
  const lines = valuesOf('set-cookie');
  if (!lines.length) return;
  const [to] = valuesOf('location');
  enqueue(async () => {
    const accountId = live.tabs[d.tabId];
    if (accountId && to && d.type === 'main_frame') {
      nextStops.set(d.tabId, { url: new URL(to, d.url).href, lost: d.method !== 'GET' && [307, 308].includes(d.statusCode) });
    }
    if (!accountId || stale.has(d.requestId)) return;
    // 重新登入或換角色之前送出的請求，遲到的回應不能寫進新的登入狀態
    // 背景程式中途重啟會遺失紀錄；剛重新登入過時，寧可不收來歷不明的 cookie
    const owner = owners.get(d.requestId);
    const renewed = Date.now() - (sessionOf(accountId).renewedAt ?? 0) < 5 * 60_000;
    if (owner === undefined ? renewed : owner !== sidOf(accountId)) return;
    chains.set(d.requestId, true);
    let accepted = lines.flatMap((l) => l.split('\n'));
    if (late.has(d.requestId)) {
      // 頁面剛拿到新的 session，圖片卻還沒帶上它就送出，伺服器會以為是新訪客而再發一個。
      // 已經有的 cookie 以頁面拿到的為準，不讓它蓋掉；全新的照收。
      const { jar } = sessionOf(accountId);
      const known = (line) => {
        const c = parseSetCookie(line, d.url);
        return c && jar.some((x) => x.name === c.name && x.domain === c.domain && x.path === c.path && x.value !== c.value);
      };
      const before = accepted.length;
      accepted = accepted.filter((line) => !known(line));
      if (accepted.length < before) await reloadForSession(d);
    }
    await storeCookies(accountId, accepted, d.url);
  });
}, FILTER, ['responseHeaders', 'extraHeaders']);

// 驗證碼圖若是用被捨棄的 session 產生的，畫面上的驗證碼就對不起來，要重新載入一次。
// 已經換頁、正在送出登入、或頁面開了一陣子的都不重新載入，以免打斷使用者。
async function reloadForSession(d) {
  if (!['image', 'xmlhttprequest'].includes(d.type) || /favicon|\.ico($|\?)/i.test(d.url)) return;
  const doc = documents.get(d.tabId);
  if (!doc || doc.method !== 'GET' || Date.now() - doc.at > 10_000) return;
  if (lastNavigation.get(d.tabId) !== doc.requestId || submitting.has(d.tabId)) return;
  await heal(d.tabId);
}

const finish = (d) => {
  if (d.tabId < 0) return;
  enqueue(async () => {
    chains.delete(d.requestId);
    owners.delete(d.requestId);
    late.delete(d.requestId);
    if (stale.delete(d.requestId) && d.type === 'xmlhttprequest' && live.tabs[d.tabId]) await heal(d.tabId);
  });
};
chrome.webRequest.onCompleted.addListener(finish, FILTER);
chrome.webRequest.onErrorOccurred.addListener(finish, FILTER);

// ── 分頁歸屬 ─────────────────────────────────────────────────
async function bind(tabId, accountId) {
  live.tabs[tabId] = accountId;
  live.restorable = live.restorable.filter((id) => id !== tabId); // 已經有角色，不必再靠頁面標記認回
  await saveLive();
  await flush();
}

// 分頁群組依設定以「角色」或「網站」為單位。各分頁的圖示與標題另由 content/bridge.js 標出角色。
const groupLook = ({ site, account }, grouping) => (grouping === 'site'
  ? { key: site.id, look: { title: site.name, color: 'grey' } }
  : { key: account.id, look: { title: account.role, color: account.color } });

const isLook = (g, look) => g.title === look.title && g.color === look.color;

// 找出這個角色該用的群組，不限視窗。擴充功能重新載入後會忘記群組代號，所以也用名稱與顏色比對。
async function findGroups(accountId) {
  const found = findAccount(await getSites(), accountId);
  if (!found) return null;
  const { key, look } = groupLook(found, await getGrouping());
  const all = await chrome.tabGroups.query({});
  const known = all.find((g) => g.id === live.groups[key]);
  const same = all.filter((g) => g !== known && isLook(g, look));
  return { key, look, target: known ?? same[0] ?? null, extras: known ? same : same.slice(1) };
}

async function group(tabId, accountId) {
  const g = await findGroups(accountId);
  if (!g) return;
  try {
    const { windowId } = await chrome.tabs.get(tabId);
    if ((await chrome.windows.get(windowId)).type !== 'normal') return; // 彈出式視窗沒有分頁列
    const groupId = g.target
      ? await chrome.tabs.group({ tabIds: [tabId], groupId: g.target.id })
      : await chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId } });
    live.groups[g.key] = groupId;
    await chrome.tabGroups.update(groupId, g.look);
    // 之前重複建立的同名群組：把裡面的角色分頁併過來
    for (const extra of g.extras) {
      const tabIds = (await chrome.tabs.query({ groupId: extra.id })).map((t) => t.id).filter((id) => live.tabs[id]);
      if (tabIds.length) await chrome.tabs.group({ tabIds, groupId });
    }
    await saveLive();
  } catch (e) {
    console.warn('[分身登入] 無法放進分頁群組', e);
  }
}

// 從角色分頁點開的新分頁、彈出視窗，沿用同一個角色。
async function adopt(tabId, sourceTabId) {
  const accountId = live.tabs[sourceTabId];
  if (!accountId || live.tabs[tabId]) return;
  await bind(tabId, accountId);
  const loaded = unbound.get(tabId);
  if (loaded) {
    stale.add(loaded.requestId); // 這次載入還沒隔離，後續跳轉與回應都不算數
    await heal(tabId, loaded.url);
  }
  const moved = await foreignGroup(sourceTabId);
  if (moved === null) await group(tabId, accountId);
  else await chrome.tabs.group({ tabIds: [tabId], groupId: moved }).catch(() => {});
}

// 分頁若在別的群組（例如 Claude 操作瀏覽器用的群組），回傳該群組；在我們的群組或沒有群組則回傳 null。
// 這種分頁不自動歸位，從它開出的新分頁也跟著留在那裡。
async function foreignGroup(tabId) {
  const tab = tabId === undefined ? null : await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || tab.groupId === chrome.tabGroups.TAB_GROUP_ID_NONE) return null;
  if (Object.values(live.groups).includes(tab.groupId)) return null;
  const current = await chrome.tabGroups.get(tab.groupId).catch(() => null);
  if (!current) return null;
  const grouping = await getGrouping();
  const ours = (await getSites()).some((site) => site.accounts.some((account) => isLook(current, groupLook({ site, account }, grouping).look)));
  return ours ? null : tab.groupId;
}
chrome.webNavigation.onCreatedNavigationTarget.addListener((d) => enqueue(() => adopt(d.tabId, d.sourceTabId)));

// 記錄角色分頁到過的主機，以及已載入過頁面的一般分頁，讓攔截只作用在剛開的分頁。
chrome.webNavigation.onCommitted.addListener((d) => {
  if (d.frameId !== 0 || !/^https?:/.test(d.url)) return;
  enqueue(async () => {
    const { hostname } = new URL(d.url);
    if (live.tabs[d.tabId]) {
      // 記在角色上（會保存下來），選單才認得「這個網域屬於哪個已加入的網站」
      const session = sessionOf(live.tabs[d.tabId]);
      if (!session.hosts?.includes(hostname)) {
        session.hosts = [...(session.hosts ?? []), hostname].slice(-30);
        await saveSessions();
      }
      if (live.hosts.includes(hostname)) return;
      live.hosts.push(hostname);
    } else {
      if (live.settled.includes(d.tabId)) return;
      live.settled.push(d.tabId);
    }
    await saveLive();
    await flush();
  });
});

chrome.runtime.onStartup.addListener(() => {}); // 讓背景程式隨 Chrome 啟動，規則才會及早生效

// 瀏覽器還原分頁可能晚於背景程式啟動
chrome.tabs.onCreated.addListener((tab) => enqueue(async () => {
  // 複製角色分頁：Chrome 會指出來源分頁，而且新分頁一建立就帶著同樣的網址（點連結開的新分頁，這時網址還是空的）。
  // 沿用來源的角色。第一個請求可能來不及隔離，adopt 會重新載入一次。
  if (live.tabs[tab.openerTabId] && /^https?:/.test(tab.url ?? '')) {
    const source = await chrome.tabs.get(tab.openerTabId).catch(() => null);
    if (source?.url === tab.url) return adopt(tab.id, tab.openerTabId);
  }
  if (live.tabs[tab.id] || live.detached.includes(tab.id)) return; // 我們自己開的、或使用者解除過角色的分頁
  if (tab.openerTabId !== undefined || Date.now() - live.startedAt > RESTORE_WINDOW || live.restorable.includes(tab.id)) return;
  live.restorable.push(tab.id);
  return saveLive();
}));

chrome.tabs.onRemoved.addListener((tabId) => enqueue(async () => {
  roleRequests.delete(tabId);
  typedLogins.delete(tabId);
  delete live.offers[tabId];
  lastNavigation.delete(tabId);
  documents.delete(tabId);
  submitting.delete(tabId);
  live.restorable = live.restorable.filter((id) => id !== tabId);
  live.detached = live.detached.filter((id) => id !== tabId);
  unbound.delete(tabId);
  heals.delete(tabId);
  nextStops.delete(tabId);
  live.settled = live.settled.filter((id) => id !== tabId);
  if (!live.tabs[tabId]) return saveLive();
  const accountId = live.tabs[tabId];
  delete live.tabs[tabId];
  delete live.pending[tabId];
  if (!tabsOf(accountId).length) delete live.notes[accountId]; // 提示是針對分頁的，分頁都關了就不必留
  await saveLive();
  await flush();
}));

// 角色被刪除：清掉登入狀態並解除分頁綁定。改名或換色：同步更新分頁標示與群組名稱。
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.sites) return;
  enqueue(async () => {
    const sites = changes.sites.newValue ?? [];
    const released = []; // 不再屬於任何角色的分頁
    for (const accountId of new Set([...Object.keys(sessions), ...Object.values(live.tabs)])) {
      const found = findAccount(sites, accountId);
      if (found) {
        for (const tabId of tabsOf(accountId)) {
          chrome.tabs.sendMessage(tabId, { t: 'badge', ...badgeOf(found.account) }, { frameId: 0 }).catch(() => {});
        }
        continue;
      }
      for (const tabId of tabsOf(accountId)) {
        released.push(tabId);
        delete live.tabs[tabId];
        delete live.pending[tabId];
        await chrome.tabs.ungroup(tabId).catch(() => {});
      }
      delete sessions[accountId];
      delete live.notes[accountId];
    }
    const grouping = await getGrouping();
    const looks = new Map(sites.flatMap((site) => site.accounts.map((account) => groupLook({ site, account }, grouping))).map((g) => [g.key, g.look]));
    for (const [key, groupId] of Object.entries(live.groups)) {
      if (looks.has(key)) await chrome.tabGroups.update(groupId, looks.get(key)).catch(() => {}); // 群組可能已關閉
      else delete live.groups[key];
    }
    await saveSessions();
    await saveLive();
    await flush();
    for (const tabId of released) await chrome.tabs.reload(tabId).catch(() => {}); // 不留下舊身分的畫面
  });
});

// 切換分組方式：已開的分頁立刻重排。
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.grouping) return;
  enqueue(async () => {
    const ours = [];
    for (const [tabId, accountId] of Object.entries(live.tabs)) {
      if (await foreignGroup(Number(tabId)) === null) ours.push([Number(tabId), accountId]);
    }
    live.groups = {};
    for (const [tabId, accountId] of ours) await group(tabId, accountId);
  });
});

// ── 開啟角色、自動登入 ───────────────────────────────────────
// here：使用者目前的分頁。它若在別的群組裡，角色就開在那個群組，不影響其他地方已開的同角色分頁。
async function openAccount(accountId, { active = true, fresh = false, here } = {}) {
  const found = findAccount(await getSites(), accountId);
  if (!found) return;
  const inGroup = await foreignGroup(here);
  let tabId = (await openTabs(accountId, inGroup)).at(-1);
  delete live.notes[accountId];

  if (tabId !== undefined && !fresh) {
    const tab = await chrome.tabs.update(tabId, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
    return;
  }
  if (fresh) {
    sessions[accountId] = { epoch: sessionOf(accountId).epoch + 1, jar: [], renewedAt: Date.now(), hosts: sessionOf(accountId).hosts ?? [] };
    await saveSessions();
  }
  const isNew = tabId === undefined;
  const reuse = isNew && await atLoginPage(here, found.site);
  if (reuse) {
    // 使用者已經停在登入頁：直接把這個分頁交給角色，不另外開。先清掉一般身分留下的分頁暫存。
    tabId = here;
    await chrome.scripting.executeScript({ target: { tabId }, func: () => sessionStorage.clear() }).catch(() => {});
  } else if (isNew) {
    const target = inGroup === null ? (await findGroups(accountId))?.target : await chrome.tabGroups.get(inGroup);
    tabId = (await chrome.tabs.create({ url: 'about:blank', active, ...(target && { windowId: target.windowId }) })).id; // 直接開在群組所在的視窗
  } else if (active) await chrome.tabs.update(tabId, { active: true });
  const url = (!fresh && await currentPage(accountId, found.site)) || found.site.loginUrl;
  if (url === found.site.loginUrl) live.pending[tabId] = { until: Date.now() + LOGIN_WINDOW, userDone: false };
  await bind(tabId, accountId);
  if (isNew) {
    if (inGroup === null) await group(tabId, accountId);
    else if (!reuse) await chrome.tabs.group({ tabIds: [tabId], groupId: inGroup });
  }
  if (active) await chrome.windows.update((await chrome.tabs.get(tabId)).windowId, { focused: true });
  heals.delete(tabId); // 重新開始，自動重新載入的次數也重算
  await chrome.tabs.update(tabId, { url });
  if (fresh) for (const other of tabsOf(accountId)) if (other !== tabId) await chrome.tabs.reload(other).catch(() => {});
}

// 這個分頁是不是還沒歸屬任何角色、而且正停在該網站的登入頁（不看 ? 與 # 後面的部分）。
async function atLoginPage(tabId, site) {
  if (tabId === undefined || live.tabs[tabId]) return false;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!/^https?:/.test(tab?.url ?? '')) return false;
  const page = (href) => { const u = new URL(href); return (u.origin + u.pathname.replace(/\/+$/, '')).toLowerCase(); };
  return page(tab.url) === page(site.loginUrl);
}

// 角色在別處已登入時，回傳它目前所在的頁面，新分頁直接開那一頁，不必再過一次登入頁與驗證碼。
async function currentPage(accountId, site, ids = tabsOf(accountId).reverse()) {
  const bare = (url) => url.split(/[?#]/)[0];
  for (const id of ids) {
    const { url = '' } = await chrome.tabs.get(id).catch(() => ({}));
    const atLogin = bare(url) === bare(site.loginUrl) && new URL(url).hash === new URL(site.loginUrl).hash;
    if (/^https?:/.test(url) && !atLogin && new URL(url).origin !== site.formOrigin) return url;
  }
  return null;
}

// 同一個角色再開一個分頁：放在現有分頁的右邊、同一個群組，開到它目前那一頁，不必重新登入。
async function openAnother(accountId, here) {
  const found = findAccount(await getSites(), accountId);
  const from = (await openTabs(accountId, await foreignGroup(here))).at(-1);
  if (!found || from === undefined) return openAccount(accountId, { here });
  const source = await chrome.tabs.get(from);
  const url = await currentPage(accountId, found.site, [from]) ?? await currentPage(accountId, found.site) ?? found.site.loginUrl;
  const tab = await chrome.tabs.create({ url: 'about:blank', windowId: source.windowId, index: source.index + 1 });
  if (url === found.site.loginUrl) live.pending[tab.id] = { until: Date.now() + LOGIN_WINDOW, userDone: false };
  await bind(tab.id, accountId);
  if (source.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE) await chrome.tabs.group({ tabIds: [tab.id], groupId: source.groupId }).catch(() => {});
  await chrome.windows.update(source.windowId, { focused: true });
  await chrome.tabs.update(tab.id, { url });
}

// 把分頁改回一般分頁。角色、帳密和登入狀態都保留，同角色的其他分頁不受影響。
async function detach(tabId) {
  if (!live.tabs[tabId]) return;
  const ours = await foreignGroup(tabId) === null; // 在別的群組（例如 Claude 的）就留在原處
  const accountId = live.tabs[tabId];
  delete live.tabs[tabId];
  delete live.pending[tabId];
  if (!tabsOf(accountId).length) delete live.notes[accountId];
  live.restorable = live.restorable.filter((id) => id !== tabId); // 頁面裡還留著角色標記，不能讓它自己接回去
  live.detached.push(tabId);
  if (!live.settled.includes(tabId)) live.settled.push(tabId); // 之後是一般分頁，不必再攔它的導航
  await saveLive();
  await flush();
  if (ours) await chrome.tabs.ungroup(tabId).catch(() => {});
  await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: () => sessionStorage.clear() }).catch(() => {}); // 連同角色標記與分頁暫存
  await chrome.tabs.reload(tabId).catch(() => {}); // 不留下角色身分的畫面
}

// 某角色已開的分頁；指定群組時只算該群組裡的。
async function openTabs(accountId, groupId) {
  const ids = tabsOf(accountId);
  if (groupId === null) return ids;
  const inside = new Set((await chrome.tabs.query({ groupId })).map((t) => t.id));
  return ids.filter((id) => inside.has(id));
}

// 以網址指定的角色使用這個分頁。已登入過就直接沿用，不必重登。分頁留在原處，不搬動群組。
async function enterRole(tabId, url) {
  const wanted = url.searchParams.get(ROLE_PARAM).trim();
  const trusted = roleRequests.get(tabId) === noHash(url.href);
  roleRequests.delete(tabId);
  // 直接改字串，避免 searchParams 把網址其他部分重新編碼
  url.search = url.search.slice(1).split('&').filter((p) => p.split('=')[0] !== ROLE_PARAM).join('&');
  if (!trusted) return { url: url.href }; // 網頁不能指定角色，當成一般連結

  const isLogin = (site) => [new URL(site.loginUrl).origin, site.formOrigin].includes(url.origin);
  const visited = (account) => (sessions[account.id]?.jar ?? []).some((c) => domainMatch(url.hostname, c.domain));
  const choices = (await getSites()).flatMap((site) => site.accounts
    .filter((account) => isLogin(site) || visited(account)).map((account) => ({ site, account })));
  // 越明確的越優先：角色代號 → 登入頁網址相同 → 同網域 → 去過這個網域
  const page = (href) => href.split(/[?#]/)[0];
  const matches = choices.filter(({ account }) => [account.id, account.username, account.role].includes(wanted));
  const picked = [
    matches.filter(({ account }) => account.id === wanted),
    matches.filter(({ site }) => page(site.loginUrl) === page(url.href)),
    matches.filter(({ site }) => isLogin(site)),
    matches,
  ].find((group) => group.length) ?? [];
  if (picked.length > 1) {
    return { error: `有 ${picked.length} 個角色都符合「${wanted}」（${picked.map(({ site }) => site.name).join('、')}）。請改用管理頁「複製給 Claude 的說明」裡的網址。` };
  }
  const [found] = picked;
  if (!found) {
    const names = choices.map(({ account }) => `${account.role}（${account.username}）`).join('、');
    return { error: `${url.host} 沒有「${wanted}」這個角色。${names ? `可用的角色：${names}。` : '請先在管理頁加入這個網站，或用登入頁網址開啟。'}` };
  }
  const { id } = found.account;
  delete live.notes[id];
  if (isLogin(found.site)) live.pending[tabId] = { until: Date.now() + LOGIN_WINDOW, userDone: false };
  await bind(tabId, id);
  return { url: url.href };
}

// ── 使用者自己輸入帳密登入時，詢問要不要存成角色 ─────────────
const typedLogins = new Map(); // 分頁 → 剛按下登入時的帳密，登入成功才會變成詢問
const pageOf = (href) => { const u = new URL(href); return (u.origin + u.pathname.replace(/\/+$/, '')).toLowerCase(); };
const originsOf = (site) => [new URL(site.loginUrl).origin, site.formOrigin].filter(Boolean);

// 這個分頁在這個網域上，對應到哪個已加入的網站
function siteFor(sites, tabId, origin, url) {
  const bound = findAccount(sites, live.tabs[tabId]);
  if (bound && originsOf(bound.site).includes(origin)) return bound.site;
  const same = sites.filter((s) => originsOf(s).includes(origin));
  return same.find((s) => url && pageOf(s.loginUrl) === pageOf(url)) ?? same[0] ?? null;
}

async function watchTyped({ tabId, url, documentId }) {
  if (!/^https?:/.test(url)) return;
  const inject = (func, args = []) => chrome.scripting.executeScript({ target: { tabId, documentIds: [documentId] }, func, args }).catch(() => []);
  // 記下登入後經過的網域，存成角色時才知道要把哪些網域的登入狀態搬過去
  const host = new URL(url).hostname;
  typedLogins.get(tabId)?.hosts.push(host);
  const offer = live.offers[tabId];
  if (offer && offer.until > Date.now()) {
    if (!offer.hosts.includes(host)) { offer.hosts.push(host); await saveLive(); }
    await inject(mountPrompt, [chrome.runtime.getURL('prompt.html')]); // 換頁後還沒回答就再顯示
  }
  if (typedLogins.has(tabId)) {
    const [check] = await inject(hasPassword, [1200]);
    if (check && check.result) typedLogins.delete(tabId); // 還在登入畫面，這次沒有登入成功
    else if (check) await enqueue(() => makeOffer(tabId));
  }
  if (siteFor(await getSites(), tabId, new URL(url).origin, url)) await inject(watchLogin); // 只在加入過的登入網域留意
}

// 把一般分頁目前的登入狀態搬進新角色，並讓這個分頁變成該角色，不必再登入一次。
// 「搬」的意思是瀏覽器共用的那一份會移除：之後一般分頁在這個網站是未登入的，登入狀態只屬於角色。
async function moveLogin(tab, accountId, site, hosts) {
  const storeId = (await chrome.cookies.getAllCookieStores()).find((s) => s.tabIds.includes(tab.id))?.id;
  const wanted = [...new Set([...hosts, ...originsOf(site).map((o) => new URL(o).hostname), new URL(tab.url).hostname])];
  const lists = await Promise.all([
    ...wanted.map((domain) => chrome.cookies.getAll({ domain, storeId })),
    chrome.cookies.getAll({ url: tab.url, storeId }), // 也包含設在上層網域的
  ]);
  const found = new Map(lists.flat().map((c) => [`${c.domain}|${c.path}|${c.name}`, c]));
  const bare = (domain) => domain.replace(/^\./, '');
  sessions[accountId] = {
    epoch: 1, hosts: wanted,
    jar: [...found.values()].map((c) => ({
      name: c.name, value: c.value, domain: bare(c.domain), hostOnly: c.hostOnly, path: c.path, secure: c.secure, httpOnly: c.httpOnly,
      expires: c.session ? null : Math.round(c.expirationDate * 1000), created: Date.now(),
    })),
  };
  await saveSessions();
  await bind(tab.id, accountId); // 從這裡開始，這個分頁的請求改帶角色自己的 cookie
  for (const c of found.values()) {
    await chrome.cookies.remove({ url: `http${c.secure ? 's' : ''}://${bare(c.domain)}${c.path}`, name: c.name, storeId }).catch(() => {});
  }
  // 有些網站把登入憑證放在 localStorage：複製一份到角色專屬的空間（鍵名規則見 content/isolate.js）
  await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    args: [sidOf(accountId)],
    func: (sid) => {
      for (const key of Object.keys(localStorage)) {
        if (!key.startsWith('__rs:')) localStorage.setItem(`__rs:${sid}:${key}`, localStorage.getItem(key));
      }
      sessionStorage.setItem('__rs_sid', sid);
    },
  }).catch(() => {});
  if (await foreignGroup(tab.id) === null) await group(tab.id, accountId);
}

async function makeOffer(tabId) {
  const typed = typedLogins.get(tabId);
  typedLogins.delete(tabId);
  if (!typed || Date.now() - typed.at > TYPED_WINDOW) return;
  const sites = await getSites();
  const site = sites.find((s) => s.id === typed.siteId);
  if (!site) return;
  const bound = findAccount(sites, live.tabs[tabId]);
  // 角色分頁只處理「同一個帳號換了密碼」；在角色分頁改用別的帳號登入，先不過問
  if (bound && (bound.site.id !== site.id || bound.account.username !== typed.username)) return;
  const account = bound?.account ?? site.accounts.find((a) => a.username === typed.username);
  if (account?.password === typed.password) return;
  const { neverAsk = [] } = await chrome.storage.local.get('neverAsk');
  if (neverAsk.includes(`${site.id}:${typed.username}`)) return;
  live.offers[tabId] = {
    kind: account ? 'update' : 'new', siteId: site.id, site: site.name, accountId: account?.id,
    username: typed.username, password: typed.password, role: account?.role ?? typed.username, until: Date.now() + OFFER_WINDOW,
    hosts: [...new Set(typed.hosts)], adopt: !bound && !account, // 一般分頁存成新角色時，這個分頁直接變成它
  };
  await saveLive();
  await chrome.scripting.executeScript({ target: { tabId }, func: mountPrompt, args: [chrome.runtime.getURL('prompt.html')] }).catch(() => {});
}

const running = new Map(); // 分頁 → 目前這次填入的代號，新頁面載入時舊的作廢

chrome.webNavigation.onDOMContentLoaded.addListener((d) => {
  if (d.frameId === 0) enqueue(() => { submitting.delete(d.tabId); login(d.tabId, d.url, d.documentId); watchTyped(d); });
});

// documentId 鎖定檢查過網域的那一份文件。中途換頁時注入會失敗，不會填到別的頁面。
async function login(tabId, url, documentId) {
  const accountId = live.tabs[tabId];
  const pending = live.pending[tabId];
  if (!accountId || !pending || !/^https?:/.test(url)) return;
  const found = findAccount(await getSites(), accountId);
  if (!found || Date.now() > pending.until) { delete live.pending[tabId]; return saveLive(); }

  const note = (text) => { live.notes[accountId] = text; return saveLive(); };
  const { origin } = new URL(url);
  const { site, account } = found;
  const run = {};
  running.set(tabId, run);
  const inject = async (func, args = []) => {
    if (running.get(tabId) !== run) return null;
    const [res] = await chrome.scripting.executeScript({ target: { tabId, documentIds: [documentId] }, func, args }).catch(() => []); // 換頁時會中斷
    return running.get(tabId) === run ? res?.result ?? null : null;
  };
  const done = () => { delete live.pending[tabId]; return note(''); };
  if (pending.sent) {
    delete live.pending[tabId];
    const stillAsking = await inject(hasPassword, [1500]);
    return note(stillAsking ? '自動登入沒有成功。如果驗證碼已經不是固定的，請到「管理角色」清掉「額外欄位」。' : '');
  }
  if (!account.password) { // 例如匯入了不含密碼的備份
    delete live.pending[tabId];
    return note('這個角色還沒有密碼，請到「管理角色」補上，或在分頁裡手動登入。');
  }

  // 只在使用者設定過的網域填入帳密。登入後跳到別的網域是正常流程，不算錯誤。
  if (![new URL(site.loginUrl).origin, site.formOrigin].includes(origin)) {
    const asking = await inject(hasPassword, [3000]);
    if (asking === null) return;
    if (!asking) return done();
    return note(`登入頁轉到 ${origin}，沒有自動填入。要允許的話，請到角色管理填「登入表單網域」。`);
  }

  // 帳號送出後頁面可能換頁，也可能留在原地長出密碼欄，所以最多跑兩輪。
  for (let round = 0; round < 2; round++) {
    const step = await inject(fillLogin, [account.username, account.password, pending.userDone, pending.manual ? 3000 : 10_000, site.extra ?? '']);
    if (step === 'username') {
      pending.userDone = true;
      await saveLive();
      await inject(submitLogin);
      continue;
    }
    if (step === null) return;
    if (step === 'extra') {
      // 由使用者送出，不會有反覆重送的問題。驗證碼打錯退回登入頁時，再幫忙填一次帳密。
      Object.assign(pending, { until: Date.now() + MANUAL_WINDOW, manual: true, userDone: false });
      return note('帳號密碼已填好，請在分頁裡輸入驗證碼等其他欄位，再按登入。');
    }
    if (step === 'change') {
      delete live.pending[tabId];
      return note('這看起來是更改密碼的畫面，所以沒有自動填入。');
    }
    if (step === 'none' && pending.manual) return done();
    if (step === 'password') submitting.add(tabId);
    delete live.pending[tabId]; // 密碼只送一次，避免打錯時反覆重試而鎖帳號
    if (step === 'none') return sessionOf(accountId).jar.length && !pending.userDone ? saveLive() : note('找不到登入欄位，請在分頁裡手動登入一次。');
    // 連同額外欄位一起送出時，下一頁要確認有沒有成功，固定值失效時才有提示
    if (site.extra) live.pending[tabId] = { until: Date.now() + LOGIN_WINDOW, sent: true };
    await note('');
    await inject(submitLogin);
    return;
  }
}

// ── 訊息 ─────────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  const fromPage = sender.origin !== EXTENSION_ORIGIN;
  const handler = fromPage ? pageMessages[msg.t] : uiMessages[msg.t];
  if (!handler) return;
  // 側邊欄、連結預覽、其他擴充功能的視窗裡也會載入網頁，但它們不屬於任何分頁，一律當成一般頁面
  if (fromPage && !sender.tab) { reply({}); return; }
  enqueue(() => handler(msg, sender)).then((r) => reply(r ?? {}), (e) => reply({ error: String(e) }));
  return true;
});

const readState = async (here) => ({
  open: [...new Set(Object.values(live.tabs))],
  reachable: await (async () => { // 點下去會直接切過去、不會新開分頁的角色
    const inGroup = await foreignGroup(here);
    const ids = [...new Set(Object.values(live.tabs))];
    const tabs = await Promise.all(ids.map((id) => openTabs(id, inGroup)));
    return ids.filter((_, i) => tabs[i].length);
  })(),
  // 只回報還有分頁開著的角色，分頁被瀏覽器收掉時也不會留下過時的提示
  notes: Object.fromEntries(Object.entries(live.notes).filter(([id, text]) => text && tabsOf(id).length)),
  // 網站 → 它的角色登入後去過的網域
  known: Object.fromEntries((await getSites()).map((s) => [s.id, [...new Set(s.accounts.flatMap((a) => sessions[a.id]?.hosts ?? []))]])),
  waiting: Object.keys(live.pending).filter((t) => live.pending[t].manual).map((t) => live.tabs[t]),
  tabs: live.tabs,
});

const uiMessages = {
  state: async ({ here }) => {
    for (const [tabId, p] of Object.entries(live.pending)) {
      if (p.until > Date.now()) continue;
      if (p.manual) delete live.notes[live.tabs[tabId]]; // 等太久就不再標示，之後也不會自動重填
      delete live.pending[tabId];
    }
    return readState(here);
  },
  // hold.html 詢問可以前往哪裡。走到這裡時，排在前面的歸屬與 cookie 都已套用完。
  release: ({ url }, { tab }) => {
    if (!tab) return { url: /^https?:/.test(url ?? '') ? url : null }; // 中繼頁不在分頁裡：直接放行，不套用角色
    const stop = nextStops.get(tab.id);
    nextStops.delete(tab.id);
    if (!url && stop?.lost) {
      return { error: '這個網站要求把剛才送出的表單轉送到另一個網址，角色分頁做不到，所以表單沒有送達。請回上一頁再送出一次；如果還是一樣，這個步驟請改用一般分頁測試。' };
    }
    const next = url || stop?.url;
    if (next && URL.canParse(next) && new URL(next).searchParams.has(ROLE_PARAM)) return enterRole(tab.id, new URL(next));
    return { url: /^https?:/.test(next ?? '') ? next : null };
  },
  open: ({ id, here }) => openAccount(id, { here }),
  relogin: ({ id, here }) => openAccount(id, { fresh: true, here }),
  another: ({ id, here }) => openAnother(id, here),
  // 以下三個來自詢問視窗（prompt.html）。密碼不交給視窗，只留在這裡。
  offer: (_, { tab }) => {
    const { password, ...offer } = live.offers[tab?.id] ?? {};
    return offer.until > Date.now() ? offer : {};
  },
  offerSave: async ({ role }, { tab }) => {
    const offer = live.offers[tab?.id];
    if (!offer || offer.until < Date.now()) return { error: '這個詢問已經過期，請再登入一次。' };
    delete live.offers[tab.id];
    await saveLive();
    const sites = await getSites();
    const site = sites.find((s) => s.id === offer.siteId);
    if (!site) return { error: '這個網站已經被刪除了。' };
    const account = site.accounts.find((a) => a.id === offer.accountId) ?? site.accounts.find((a) => a.username === offer.username);
    let created = null;
    if (account) account.password = offer.password;
    else {
      created = newId();
      site.accounts.push({
        id: created, role: String(role ?? '').trim() || offer.username,
        color: COLORS.find((c) => !site.accounts.some((a) => a.color === c)) ?? COLORS[0],
        username: offer.username, password: offer.password,
      });
    }
    await saveSites(sites);
    if (!created || !offer.adopt || live.tabs[tab.id]) return { saved: true };
    await moveLogin(tab, created, site, offer.hosts);
    return { saved: true, adopted: true };
  },
  // 詢問視窗顯示完結果後，請這個分頁以角色身分重新載入
  offerReload: (_, { tab }) => {
    if (live.tabs[tab?.id] && /^https?:/.test(tab.url ?? '')) return chrome.tabs.update(tab.id, { url: tab.url }).then(() => ({}), () => ({}));
  },
  offerDismiss: async ({ never }, { tab }) => {
    const offer = live.offers[tab?.id];
    if (!offer) return;
    delete live.offers[tab.id];
    await saveLive();
    if (!never) return;
    const { neverAsk = [] } = await chrome.storage.local.get('neverAsk');
    await chrome.storage.local.set({ neverAsk: [...new Set([...neverAsk, `${offer.siteId}:${offer.username}`])] });
  },
  detach: ({ here }) => detach(here),
  openAll: async ({ siteId, here }) => {
    const inGroup = await foreignGroup(here);
    const site = (await getSites()).find((s) => s.id === siteId);
    for (const a of site?.accounts ?? []) {
      if (!(await openTabs(a.id, inGroup)).length) await openAccount(a.id, { active: false, here });
    }
  },
};

const badgeOf = ({ role, color }) => ({ role, color });

// 網頁端的請求只能讀寫「自己分頁的角色、自己網址」的 cookie，拿不到帳密。
const pageMessages = {
  who: async ({ mark }, { tab, frameId }) => {
    if (!live.tabs[tab.id] && mark && frameId === 0 && live.restorable.includes(tab.id)) {
      // 瀏覽器重開後分頁代號會變，靠分頁裡留下的標記認回角色。標記是網頁寫得到的，所以只認啟動時就在的分頁，用過即失效。
      live.restorable = live.restorable.filter((id) => id !== tab.id);
      const accountId = mark.split('.')[0];
      if (findAccount(await getSites(), accountId)) {
        await bind(tab.id, accountId);
        if (await foreignGroup(tab.id) === null) await group(tab.id, accountId);
        const loaded = unbound.get(tab.id); // 還沒認回角色時可能已被轉去登入頁，要回到原本那一頁
        if (loaded) stale.add(loaded.requestId);
        await heal(tab.id, loaded?.url ?? tab.url);
      }
    }
    const accountId = live.tabs[tab.id];
    const healing = Date.now() - (heals.get(tab.id)?.at ?? 0) < 3000;
    return { sid: accountId ? sidOf(accountId) : null, healing };
  },
  badge: async (_, { tab }) => {
    const found = findAccount(await getSites(), live.tabs[tab.id]);
    return found ? badgeOf(found.account) : {};
  },
  set: async ({ line, url, mark }, sender) => {
    const accountId = live.tabs[sender.tab.id];
    const target = pageUrl(url, sender);
    if (accountId && target && mark === sidOf(accountId)) await storeCookies(accountId, [line], target, true);
  },
  typed: async ({ username, password }, { tab, origin, frameId }) => {
    if (frameId !== 0 || typeof username !== 'string' || typeof password !== 'string' || !username || !password) return;
    const site = siteFor(await getSites(), tab.id, origin, tab.url);
    if (site) typedLogins.set(tab.id, { siteId: site.id, username, password, at: Date.now(), hosts: [new URL(origin).hostname] });
  },
  typedLeft: (_, { tab }) => makeOffer(tab.id),
  adopted: () => ({}), // 排隊輪到這裡時，剛開的視窗已經歸屬完成
  sync: ({ url }, sender) => {
    const accountId = live.tabs[sender.tab.id];
    const target = pageUrl(url, sender);
    return accountId && target ? { cookies: visible(cookiesFor(sessionOf(accountId).jar, target)) } : {};
  },
};

function pageUrl(url, sender) {
  if (!/^https?:/.test(sender.origin ?? '')) return null;
  return /^https?:/.test(url) && new URL(url).origin === sender.origin ? url : sender.origin + '/';
}
