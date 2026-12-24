// 用真的 Chromium 載入擴充功能測試。需要 Playwright 的 Chromium，或以 CHROMIUM=執行檔路徑 指定。
// 注意：正式版 Google Chrome 不接受 --load-extension，所以不能拿來跑這支測試。
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { start } from './server.mjs';

const ext = fileURLToPath(new URL('../extension', import.meta.url));
const shots = process.env.SHOTS;
const { server, log, sessions } = await start(4601);
const profile = mkdtempSync(join(tmpdir(), 'fenshen-'));
const launch = () => chromium.launchPersistentContext(profile, {
  executablePath: process.env.CHROMIUM, headless: false,
  args: ['--headless=new', `--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--host-resolver-rules=MAP *.test 127.0.0.1'],
});
let ctx = await launch();
const worker = async () => ctx.serviceWorkers()[0] ?? ctx.waitForEvent('serviceworker');
let sw = await worker();
const base = `chrome-extension://${new URL(sw.url()).host}`;
let ui = await ctx.newPage();

const account = (id, role, color, u = id) => ({ id, role, color, username: u, password: `${u}-pass` });
const trio = (p) => [account(`${p}a`, '管理員', 'red', 'admin'), account(`${p}e`, '編輯', 'blue', 'editor'), account(`${p}v`, '檢視者', 'green', 'viewer')];
const H = 'http://localhost:4601';
const SITES = [
  { id: 'form', name: '訂單後台', loginUrl: `${H}/login`, formOrigin: '', accounts: trio('f') },
  { id: 'spa', name: '會員中心 SPA', loginUrl: `${H}/spa`, formOrigin: '', accounts: trio('s') },
  { id: 'http', name: '非 https 測試機', loginUrl: 'http://app.test:4601/spa', formOrigin: '', accounts: trio('h') },
  { id: 'two', name: '兩段式登入', loginUrl: `${H}/step1`, formOrigin: '', accounts: trio('t').slice(0, 1) },
  { id: 'cap', name: '驗證碼', loginUrl: `${H}/captcha`, formOrigin: '', accounts: trio('c') },
  { id: 'here', name: '就地登入', loginUrl: `${H}/login`, formOrigin: '', accounts: [account('here1', '就地', 'grey', 'viewer')] },
  { id: 'fixed', name: '固定驗證碼', loginUrl: `${H}/fixed`, formOrigin: '', extra: 'A1B2C', accounts: [account('fx1', '固定', 'grey', 'viewer')] },
  { id: 'bad', name: '密碼錯誤', loginUrl: `${H}/login`, formOrigin: '', accounts: [{ ...account('bad', '錯誤', 'grey', 'admin'), password: 'nope' }] },
];

const until = async (what, fn, ms = 12000) => {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`等不到：${what}（最後結果 ${last}）`);
};
const send = (msg) => ui.evaluate((m) => chrome.runtime.sendMessage(m), msg);
const state = () => send({ t: 'state' });
// 以「頁面的網址＋標題文字」找出某角色的分頁
const evalIn = async (id, func) => {
  const tabId = Number(Object.entries((await state()).tabs).find(([, a]) => a === id)?.[0]);
  return ui.evaluate(async ([t, f]) => (await chrome.scripting.executeScript({
    target: { tabId: t }, world: 'MAIN', func: (src) => (0, eval)(`(${src})()`), args: [f],
  }))[0].result, [tabId, func.toString()]);
};
const who = (id) => evalIn(id, () => document.querySelector('#who')?.textContent);

const tabsOfSite = (siteName) => ui.evaluate(async (n) => {
  const groups = await chrome.tabGroups.query({ title: n });
  const tabs = groups.length === 1 ? await chrome.tabs.query({ groupId: groups[0].id }) : [];
  return { groups: groups.length, tabs: tabs.map((t) => ({ title: t.title, icon: decodeURIComponent(t.favIconUrl ?? '') })) };
}, siteName);

let failed = 0;
const step = async (name, fn) => {
  try { await fn(); console.log('✔', name); } catch (e) { failed++; console.log('✖', name, '\n   ', e.message); }
};

await ui.goto(`${base}/popup.html`);
if (shots) { await ui.setViewportSize({ width: 360, height: 220 }); await ui.screenshot({ path: `${shots}/popup-empty.png` }); }
await ui.evaluate((sites) => chrome.storage.local.set({ sites }), SITES);

await step('一鍵全部開啟：三個角色同時登入（表單＋轉址）', async () => {
  await send({ t: 'openAll', siteId: 'form' });
  for (const [id, u] of [['fa', 'admin'], ['fe', 'editor'], ['fv', 'viewer']]) await until(`${id} 登入`, async () => (await who(id)) === u);
});
await step('輪流重新整理三輪，身分都不變', async () => {
  for (let i = 0; i < 3; i++) for (const [id, u] of [['fv', 'viewer'], ['fa', 'admin'], ['fe', 'editor']]) {
    await evalIn(id, () => { location.reload(); });
    await new Promise((r) => setTimeout(r, 150));
    await until(`${id} 仍是 ${u}`, async () => (await who(id)) === u, 4000);
  }
});
await step('一般分頁不受影響，也沒有被寫入角色的 cookie', async () => {
  const p = await ctx.newPage();
  await p.goto(`${H}/`);
  assert.match(p.url(), /\/login$/);
  const sid = (await ctx.cookies(H)).find((c) => c.name === 'sid');
  assert.equal(sessions.get(sid.value).user, undefined);
  assert.equal(await p.evaluate(() => sessionStorage.length), 0);
  await p.close();
});
await step('角色分頁開出的新分頁沿用同一角色', async () => {
  for (let i = 0; i < 5; i++) {
    const opened = ctx.waitForEvent('page');
    await evalIn('fe', () => { document.querySelector('#blank').click(); });
    const p = await opened;
    await new Promise((r) => setTimeout(r, 800));
    await until('新分頁是 editor', async () => (await p.locator('#who').count()) && (await p.textContent('#who')) === 'editor');
    await p.close();
  }
});
const tabsFor = async (id) => Object.entries((await state()).tabs).filter(([, a]) => a === id).map(([t]) => Number(t));
const tabInfo = (t) => ui.evaluate(async (id) => {
  const x = await chrome.tabs.get(id);
  const [r] = await chrome.scripting.executeScript({ target: { tabId: id }, func: () => document.querySelector('#who')?.textContent ?? null }).catch(() => [{}]);
  return { who: r.result, group: x.groupId, index: x.index, url: x.url };
}, t);
await step('選單「再開一個分頁」：同角色、同群組、排在旁邊，不重新登入', async () => {
  const [first] = await tabsFor('fe');
  const before = log.logins.length, source = await tabInfo(first);
  await send({ t: 'another', id: 'fe', here: first });
  const extra = await until('多一個分頁', async () => (await tabsFor('fe')).find((t) => t !== first));
  const info = await until('是 editor', async () => { const i = await tabInfo(extra); return i.who === 'editor' && i; });
  assert.deepEqual([info.group, info.index, info.url], [source.group, source.index + 1, source.url]);
  assert.equal(log.logins.length, before);
  assert.equal(await who('fa'), 'admin', '其他角色不受影響');
  await ui.evaluate((t) => chrome.tabs.remove(t), extra);
});
await step('已經停在登入頁時，點角色直接用目前的分頁；其他情況照舊開新分頁', async () => {
  const idOf = (url) => ui.evaluate(async (u) => (await chrome.tabs.query({})).findLast((t) => t.url === u).id, url);
  const count = () => ui.evaluate(async () => (await chrome.tabs.query({})).length);
  const p = await ctx.newPage();
  await p.goto(`${H}/Login/?ReturnUrl=%2F`);
  await p.evaluate(() => sessionStorage.setItem('old', '1'));
  const here = await idOf(p.url());
  const before = await count(), logins = log.logins.length;
  await send({ t: 'open', id: 'here1', here });
  await until('目前的分頁變成角色並登入', async () => (await state()).tabs[here] === 'here1' && p.url() === `${H}/` && (await p.textContent('#who')) === 'viewer');
  assert.equal(await count(), before, '不該多開分頁');
  assert.equal(log.logins.length, logins + 1);
  assert.equal(await p.evaluate(() => sessionStorage.getItem('old')), null, '一般身分留下的分頁暫存要清掉');
  assert.equal(await ui.evaluate(async (t) => (await chrome.tabGroups.get((await chrome.tabs.get(t)).groupId)).title, here), '就地登入');
  assert.equal(await who('fa'), 'admin');
  await p.close();
  // 別的網域的登入頁、別的角色的分頁，都不能被拿來用
  const other = await ctx.newPage();
  await other.goto('http://app.test:4601/login');
  for (const from of [await idOf(other.url()), (await tabsFor('fe'))[0]]) {
    const had = await count();
    await send({ t: 'open', id: 'here1', here: from });
    const made = await until('另開新分頁', async () => (await count()) === had + 1 && (await tabsFor('here1'))[0]);
    assert.notEqual(made, from);
    await until('登入', async () => (await tabInfo(made)).who === 'viewer');
    await ui.evaluate((t) => chrome.tabs.remove(t), made);
    await new Promise((r) => setTimeout(r, 300));
  }
  assert.equal((await state()).tabs[await idOf(other.url())], undefined);
  assert.equal(await who('fe'), 'editor');
  await other.close();
});
await step('解除分頁的角色：只有這個分頁變回一般分頁，角色與其他分頁不受影響', async () => {
  const [first] = await tabsFor('fe');
  await send({ t: 'another', id: 'fe', here: first });
  const extra = await until('多一個分頁', async () => (await tabsFor('fe')).find((t) => t !== first));
  await until('是 editor', async () => (await tabInfo(extra)).who === 'editor');
  const logins = log.logins.length;
  await send({ t: 'detach', here: extra });
  const info = await until('變回一般分頁', async () => { const i = await tabInfo(extra); return !(await state()).tabs[extra] && i.url === `${H}/login` && i; });
  assert.equal(info.group, -1);
  assert.equal(await ui.evaluate(async (t) => (await chrome.scripting.executeScript({ target: { tabId: t }, func: () => sessionStorage.length }))[0].result, extra), 0);
  await evalIn('fe', () => { location.reload(); });
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(await who('fe'), 'editor');
  assert.equal(log.logins.length, logins, '角色的登入狀態要保留');
  const shared = (await ctx.cookies(H)).find((c) => c.name === 'sid');
  assert.equal(shared && sessions.get(shared.value)?.user, undefined);
  await ui.evaluate((t) => chrome.tabs.remove(t), extra);
});
await step('複製分頁會沿用同一個角色', async () => {
  for (let i = 0; i < 3; i++) {
    const [first] = await tabsFor('fv');
    const before = log.logins.length;
    const copy = await ui.evaluate(async (t) => (await chrome.tabs.duplicate(t)).id, first);
    await new Promise((r) => setTimeout(r, 1200));
    const info = await until('複本是 viewer', async () => { const x = await tabInfo(copy); return x.who === 'viewer' && x; });
    assert.equal((await state()).tabs[copy], 'fv');
    assert.equal(info.group, (await tabInfo(first)).group);
    assert.equal(log.logins.length, before);
    await ui.evaluate((t) => chrome.tabs.remove(t), copy);
  }
  const shared = (await ctx.cookies(H)).find((c) => c.name === 'sid');
  assert.equal(shared && sessions.get(shared.value)?.user, undefined, '角色的登入狀態不能寫進共用 cookie');
  // 一般分頁的複本仍是一般分頁
  const p = await ctx.newPage();
  await p.goto(`${H}/login`);
  const bound = Object.keys((await state()).tabs).map(Number);
  const plain = await ui.evaluate(async ([u, b]) => (await chrome.tabs.query({})).find((t) => t.url === u && !b.includes(t.id)).id, [`${H}/login`, bound]);
  const copy = await ui.evaluate(async (t) => (await chrome.tabs.duplicate(t)).id, plain);
  await new Promise((r) => setTimeout(r, 800));
  assert.equal((await state()).tabs[copy], undefined);
  await ui.evaluate((t) => chrome.tabs.remove(t), copy);
  await p.close();
});
await step('WebSocket 連線帶的是該角色的登入狀態', async () => {
  for (const id of ['fa', 'fv']) await evalIn(id, () => { new WebSocket(`ws://${location.host}/ws`); });
  await until('兩條連線', () => log.sockets.length >= 2);
  assert.deepEqual([...log.sockets].sort(), ['admin', 'viewer']);
});
for (const [siteId, p, label] of [['spa', 's', 'SPA'], ['http', 'h', 'SPA（http 非 localhost）']]) {
  await step(`${label}：XHR＋CSRF 登入後立刻打 API，token 各自獨立`, async () => {
    await send({ t: 'openAll', siteId });
    for (const [s, u] of [['a', 'admin'], ['e', 'editor'], ['v', 'viewer']]) {
      await until(`${p + s} 登入`, async () => (await who(p + s)) === `${u}|t-${u}|200`);
      assert.deepEqual(await evalIn(p + s, () => [localStorage.token, localStorage.length, Object.keys(localStorage).join(), document.cookie.includes('pref=')]), [`t-${u}`, 1, 'token', true]);
    }
  });
}
await step('一個角色清掉 token 登出，不會連帶登出其他角色', async () => {
  await evalIn('sa', () => { localStorage.clear(); });
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(await who('se'), 'editor|t-editor|200');
  assert.equal(await evalIn('se', () => window.events ?? null), null);
});
await step('IndexedDB 各自獨立', async () => {
  const put = (v) => `() => new Promise((r) => { const q = indexedDB.open('db', 1); q.onupgradeneeded = () => q.result.createObjectStore('s').put('${v}', 'k'); q.onsuccess = () => { const g = q.result.transaction('s').objectStore('s').get('k'); g.onsuccess = () => r(q.result.name + ':' + g.result); }; })`;
  assert.equal(await evalIn('se', put('E')), 'db:E');
  assert.equal(await evalIn('sv', put('V')), 'db:V');
});
await step('兩段式登入', async () => {
  await send({ t: 'open', id: 'ta' });
  await until('登入', async () => (await who('ta')) === 'admin');
});
const fields = (id) => evalIn(id, () => [...document.querySelectorAll('input')].map((i) => i.value).join('/'));
const enterCode = (id, code) => evalIn(id, `() => { document.querySelector('[name=captcha]').value = '${code}'; document.querySelector('[type=submit]').click(); }`);
const codeOf = async (id) => {
  const { sessions: all } = await ui.evaluate(() => chrome.storage.local.get('sessions'));
  return sessions.get(all[id].jar.find((c) => c.name === 'sid' && c.domain === 'localhost').value).code;
};
await step('有驗證碼時只填不送；打錯退回會重填帳密', async () => {
  const before = log.logins.length;
  await send({ t: 'openAll', siteId: 'cap' });
  for (const [id, u] of [['ca', 'admin'], ['ce', 'editor'], ['cv', 'viewer']]) {
    await until('提示', async () => /驗證碼/.test((await state()).notes[id] ?? ''));
    assert.equal(await fields(id), `${u}/${u}-pass/`);
  }
  assert.equal(log.logins.length, before);
  const old = await codeOf('ca');
  await enterCode('ca', 'xxxxx');
  await until('換了新驗證碼', async () => (await codeOf('ca')) !== old);
  await until('重填', async () => (await fields('ca')) === 'admin/admin-pass/');
});
await step('輸入驗證碼登入，到系統清單畫面', async () => {
  for (const id of ['ca', 'ce', 'cv']) await enterCode(id, await codeOf(id));
  for (const [id, u] of [['ca', 'admin'], ['ce', 'editor'], ['cv', 'viewer']]) {
    await until(`${id} 到系統清單畫面`, async () => (await who(id)) === u && (await evalIn(id, () => location.pathname)) === '/select');
    await until('提示消失', async () => !(await state()).notes[id]);
  }
});
for (const way of ['link', 'open', 'post', 'same']) {
  await step(`系統清單後進另一個網域（${{ link: '連結開新分頁', open: '程式開窗', post: '表單送到新分頁', same: '同一個分頁' }[way]}），三個角色互不干擾`, async () => {
    const pages = [];
    for (const id of ['ca', 'ce', 'cv']) {
      const opened = way === 'same' ? null : ctx.waitForEvent('page');
      await evalIn(id, `() => { const el = document.querySelector('#${way}'); (el.tagName === 'FORM' ? el.querySelector('button') : el).click(); }`);
      if (opened) pages.push(await opened);
    }
    const names = () => (way === 'same' ? Promise.all(['ca', 'ce', 'cv'].map(who))
      : Promise.all(pages.map((p) => p.locator('#who').textContent({ timeout: 1000 }))));
    const ok = async () => (await names()).join() === 'admin,editor,viewer';
    await until('各自的身分', ok);
    for (let i = 0; i < 2; i++) { // 同時重新整理兩輪
      if (way === 'same') await Promise.all(['ca', 'ce', 'cv'].map((id) => evalIn(id, () => { location.reload(); })));
      else await Promise.all(pages.map((p) => p.reload()));
      await new Promise((r) => setTimeout(r, 500));
      await until('重新整理後身分不變', ok);
    }
    for (const p of pages) await p.close();
    assert.deepEqual((await ctx.cookies()).filter((c) => c.domain === 'sys.test'), [], '寫進了瀏覽器共用的 cookie');
  });
}
const popupFor = async (tabId) => { // 以某個分頁為「目前分頁」打開選單
  const p = await ctx.newPage();
  await p.goto(`${base}/hold.html`);
  await p.addInitScript((t) => {
    const query = chrome.tabs.query;
    chrome.tabs.query = async (q) => (q.active ? [await chrome.tabs.get(t)] : query.call(chrome.tabs, q));
    window.close = () => {};
  }, tabId);
  await p.goto(`${base}/popup.html`);
  await p.waitForSelector('.row, .empty');
  return p;
};
await step('選單認得角色登入後去過的網域，不再顯示「加入這個網站」', async () => {
  const idOf = (url) => ui.evaluate(async (u) => (await chrome.tabs.query({})).findLast((t) => t.url === u).id, url);
  const known = await ctx.newPage(), unknown = await ctx.newPage();
  await known.goto('http://sys.test:4601/login'); // 一般分頁，但這個網域是「驗證碼」的角色登入後去過的
  await unknown.goto('http://other.test:4601/login');
  let p = await popupFor(await idOf(known.url()));
  assert.equal(await p.locator('#add').isVisible(), false);
  assert.deepEqual(await p.locator('.toggle[aria-expanded=true] h2').allTextContents(), ['驗證碼']);
  await p.close();
  p = await popupFor(await idOf(unknown.url()));
  assert.equal(await p.locator('#add').isVisible(), true);
  const bar = await p.locator('.bar').boundingBox(), first = await p.locator('.site').first().boundingBox();
  assert.ok(bar.y + bar.height <= first.y, '按鈕要在網站清單上面');
  await p.close();
  await known.close();
  await unknown.close();
});
await step('角色的分頁關掉後，選單不再留著它的提示', async () => {
  await send({ t: 'relogin', id: 'cv' });
  await until('等待驗證碼', async () => { const s = await state(); return /驗證碼/.test(s.notes.cv ?? '') && s.waiting.includes('cv'); });
  await ui.evaluate((l) => chrome.tabs.remove(l), await tabsFor('cv'));
  await until('提示消失', async () => { const s = await state(); return !s.notes.cv && !s.waiting.includes('cv') && !s.open.includes('cv'); });
});
await step('額外欄位的固定值：連同帳密一起填入並登入；值不對時只送一次並提示', async () => {
  const before = log.logins.length;
  await send({ t: 'open', id: 'fx1' });
  await until('自動登入', async () => (await who('fx1')) === 'viewer' && (await evalIn('fx1', () => location.pathname)) === '/select');
  assert.equal(log.logins.length, before + 1);
  assert.ok(!(await state()).notes.fx1 && !(await state()).waiting.includes('fx1'));

  const setExtra = (value) => ui.evaluate(async (v) => { const { sites } = await chrome.storage.local.get('sites'); sites.find((s) => s.id === 'fixed').extra = v; await chrome.storage.local.set({ sites }); }, value);
  await setExtra('WRONG');
  const rejected = log.rejected;
  await send({ t: 'relogin', id: 'fx1' });
  await until('提示沒有成功', async () => /沒有成功/.test((await state()).notes.fx1 ?? ''));
  await new Promise((r) => setTimeout(r, 2500));
  assert.equal(log.rejected, rejected + 1, '不能反覆重送');
  assert.equal(await evalIn('fx1', () => location.pathname), '/fixed');
  await setExtra('A1B2C');
  await ui.evaluate((l) => chrome.tabs.remove(l), await tabsFor('fx1'));
});
await step('密碼錯誤只試一次，不會反覆重送', async () => {
  const before = log.logins.length;
  await send({ t: 'open', id: 'bad' });
  await until('送出', () => log.logins.length > before);
  await new Promise((r) => setTimeout(r, 2000));
  assert.equal(log.logins.length, before + 1);
});
await step('重新登入：清掉舊狀態後再登入', async () => {
  const before = log.logins.length;
  await send({ t: 'relogin', id: 'sv' });
  await until('再次登入', async () => log.logins.length === before + 1 && (await who('sv')) === 'viewer|t-viewer|200');
  assert.equal(await who('se'), 'editor|t-editor|200');
});
await step('預設同網站一組；可切換成每個角色一組，再切回來', async () => {
  const count = () => ui.evaluate(async () => {
    const sites = Object.fromEntries(Object.entries((await chrome.runtime.sendMessage({ t: 'state' })).tabs).filter(([, a]) => /^f[aev]$/.test(a)));
    const tabs = await Promise.all(Object.keys(sites).map((t) => chrome.tabs.get(Number(t))));
    const ids = [...new Set(tabs.map((t) => t.groupId))];
    return (await Promise.all(ids.map((g) => chrome.tabGroups.get(g)))).map((g) => `${g.title}/${g.color}`).sort().join();
  });
  const set = (grouping) => ui.evaluate((g) => chrome.storage.local.set({ grouping: g }), grouping);
  const byRole = ['管理員/red', '編輯/blue', '檢視者/green'].sort().join();
  assert.equal(await count(), '訂單後台/grey');
  await set('role');
  await until('分開', async () => (await count()) === byRole);
  await set('site');
  await until('再合併', async () => (await count()) === '訂單後台/grey');
});
await step('角色分頁移到另一個視窗的別的群組：身分不變，新分頁也留在那裡', async () => {
  const tabId = Number(Object.entries((await state()).tabs).find(([, a]) => a === 'fv')[0]);
  const claude = await ui.evaluate(async (t) => {
    const win = await chrome.windows.create({ url: 'about:blank' });
    const groupId = await chrome.tabs.group({ tabIds: [win.tabs[0].id], createProperties: { windowId: win.id } });
    await chrome.tabGroups.update(groupId, { title: 'Claude' });
    await chrome.tabs.group({ tabIds: [t], groupId });
    return groupId;
  }, tabId);
  const groupOf = (t) => ui.evaluate(async (id) => (await chrome.tabs.get(id)).groupId, t);
  assert.equal(await groupOf(tabId), claude);
  await evalIn('fv', () => { location.reload(); });
  await new Promise((r) => setTimeout(r, 400));
  await until('仍是 viewer', async () => (await who('fv')) === 'viewer');
  const opened = ctx.waitForEvent('page');
  await evalIn('fv', () => { document.querySelector('#blank').click(); });
  const p = await opened;
  await until('新分頁是 viewer', async () => (await p.locator('#who').textContent({ timeout: 1000 })) === 'viewer');
  const inGroup = () => ui.evaluate(async (g) => (await chrome.tabs.query({ groupId: g })).length, claude);
  await until('新分頁在同一群組', async () => (await inGroup()) === 3);
  await ui.evaluate(() => chrome.storage.local.set({ grouping: 'role' }));
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(await inGroup(), 3, '切換分組設定時不該被拉走');
  await ui.evaluate(() => chrome.storage.local.set({ grouping: 'site' }));
  await p.close();
  await until('移回原本的群組，供後面的測試使用', () => ui.evaluate(async (t) => {
    const [g] = await chrome.tabGroups.query({ title: '訂單後台' });
    return g && chrome.tabs.group({ tabIds: [t], groupId: g.id });
  }, tabId));
});
await step('從別的視窗開角色，會開進現有的群組；重複的同名群組會合併', async () => {
  const { tabs } = await state();
  const idOf = (a) => Number(Object.entries(tabs).find(([, x]) => x === a)[0]);
  await ui.evaluate((t) => chrome.tabs.remove(t), idOf('fa'));
  await ui.evaluate(async (t) => { // 另一個視窗在最前面，且裡面有一個重複的同名群組
    const win = await chrome.windows.create({ url: 'about:blank', focused: true });
    const groupId = await chrome.tabs.group({ tabIds: [t], createProperties: { windowId: win.id } });
    await chrome.tabGroups.update(groupId, { title: '訂單後台', color: 'grey' });
  }, idOf('fe'));
  assert.equal((await tabsOfSite('訂單後台')).groups, 2);
  await send({ t: 'open', id: 'fa' });
  await until('合併成一組三個分頁', async () => { const g = await tabsOfSite('訂單後台'); return g.groups === 1 && g.tabs.length === 3; });
  for (const [id, u] of [['fa', 'admin'], ['fe', 'editor'], ['fv', 'viewer']]) await until(`${id} 仍是 ${u}`, async () => (await who(id)) === u);
});
await step('停在 Claude 的群組時，開啟、重新登入、全部開啟都留在那個群組', async () => {
  const { here, groupId } = await ui.evaluate(async () => {
    const win = await chrome.windows.create({ url: 'about:blank' });
    const id = win.tabs[0].id;
    const g = await chrome.tabs.group({ tabIds: [id], createProperties: { windowId: win.id } });
    await chrome.tabGroups.update(g, { title: '⌛ 驗收準備', color: 'grey' });
    return { here: id, groupId: g };
  });
  const inside = async () => {
    const { tabs } = await state();
    return (await ui.evaluate((g) => chrome.tabs.query({ groupId: g }).then((l) => l.map((t) => t.id)), groupId)).map((t) => tabs[t]).filter(Boolean).sort().join();
  };
  const own = await state();
  const before = log.logins.length;
  const isUser = (a, u) => until(`群組內的 ${a} 是 ${u}`, async () => {
    const { tabs } = await state();
    const list = await ui.evaluate((g) => chrome.tabs.query({ groupId: g }).then((l) => l.map((t) => t.id)), groupId);
    return ui.evaluate(async ([x, n]) => (await chrome.scripting.executeScript({ target: { tabId: x }, func: () => document.querySelector('#who')?.textContent }))[0].result === n, [list.find((x) => tabs[x] === a), u]);
  });
  await send({ t: 'open', id: 'fa', here }); // fa 已在「訂單後台」開著
  assert.equal(await inside(), 'fa');
  await isUser('fa', 'admin');
  await send({ t: 'open', id: 'fa', here });
  assert.equal(await inside(), 'fa', '再點一次應該切過去，不再新開');
  await send({ t: 'openAll', siteId: 'form', here });
  assert.equal(await inside(), 'fa,fe,fv');
  for (const [a, u] of [['fe', 'editor'], ['fv', 'viewer']]) await isUser(a, u);
  assert.equal(log.logins.length, before, '別處已登入，不該再登入一次');
  await send({ t: 'relogin', id: 'fa', here });
  await isUser('fa', 'admin');
  assert.equal(log.logins.length, before + 1);
  assert.equal(await inside(), 'fa,fe,fv');
  await until('原本的群組不變', async () => { const g = await tabsOfSite('訂單後台'); return g.groups === 1 && g.tabs.length === 3; });
  const ids = await ui.evaluate((g) => chrome.tabs.query({ groupId: g }).then((l) => l.map((t) => t.id)), groupId);
  // 重新登入會讓同角色的其他分頁回到登入頁，開回首頁供後面的測試使用
  await ui.evaluate(([t, u]) => chrome.tabs.update(t, { url: u }), [Number(Object.entries(own.tabs).find(([, a]) => a === 'fa')[0]), `${H}/`]);
  await ui.evaluate((l) => chrome.tabs.remove(l), ids);
});
await step('用網址指定角色：沿用登入狀態、留在 Claude 的群組，關掉群組後可重開', async () => {
  const before = log.logins.length;
  const openIn = async (url) => {
    // 模擬 Claude in Chrome：在自己的群組開空白分頁，再導向網址
    const opened = ctx.waitForEvent('page');
    const { tabId, groupId } = await ui.evaluate(async () => {
      const win = await chrome.windows.create({ url: 'about:blank' });
      const id = win.tabs[0].id;
      return { tabId: id, groupId: await chrome.tabs.group({ tabIds: [id], createProperties: { windowId: win.id } }) };
    });
    await (await opened).goto(url).catch(() => {}); // 由瀏覽器直接開啟，不是網頁或我們自己發起
    const run = (f) => ui.evaluate(async ([t, src]) => (await chrome.scripting.executeScript({ target: { tabId: t }, world: 'MAIN', func: (c) => (0, eval)(`(${c})()`), args: [src] }))[0].result, [tabId, f.toString()]);
    return { tabId, groupId, run, close: () => ui.evaluate((t) => chrome.tabs.remove(t), tabId) };
  };
  for (let round = 0; round < 2; round++) { // 第二輪：分頁與群組都關掉後重開
    const a = await openIn(`${H}/?x=1&fenshen=fa`);
    const e = await openIn('http://sys.test:4601/dashboard?fenshen=editor'); // 登入站以外、但該角色到過的系統
    await until('admin', async () => (await a.run(() => document.querySelector('#who')?.textContent)) === 'admin');
    await until('editor', async () => (await e.run(() => document.querySelector('#who')?.textContent)) === 'editor');
    assert.equal(await a.run(() => location.search), '?x=1');
    for (const t of [a, e]) assert.equal(await ui.evaluate(async (id) => (await chrome.tabs.get(id)).groupId, t.tabId), t.groupId);
    await a.close(); await e.close();
  }
  assert.equal(log.logins.length, before, '不該重新登入');
});
await step('網頁直接導向中繼頁，也不能指定角色或觸發登入', async () => {
  const p = await ctx.newPage();
  await p.goto('http://app.test:4601/login');
  const before = log.logins.length, bound = Object.keys((await state()).tabs).length;
  await p.evaluate((u) => { location.href = u; }, `${base}/hold.html#${H}/login?fenshen=fe`);
  await until('當成一般網頁', async () => p.url() === `${H}/login`);
  await new Promise((r) => setTimeout(r, 1000));
  assert.equal(Object.keys((await state()).tabs).length, bound);
  assert.equal(log.logins.length, before);
  await p.close();
});
await step('轉址、中繼頁再轉址，都不能指定角色', async () => {
  for (const url of [`http://app.test:4601/bounce`, `${base}/hold.html#http://app.test:4601/bounce`]) {
    const p = await ctx.newPage();
    await p.goto('http://app.test:4601/login');
    const before = log.logins.length, bound = Object.keys((await state()).tabs).length;
    if (url.startsWith('http')) await p.goto(url).catch(() => {});
    else await p.evaluate((u) => { location.href = u; }, url);
    await new Promise((r) => setTimeout(r, 2000));
    assert.equal(Object.keys((await state()).tabs).length, bound, url);
    assert.equal(log.logins.length, before, url);
    await p.close();
  }
});
await step('一般分頁不能冒用角色標記', async () => {
  const p = await ctx.newPage();
  await p.goto('http://app.test:4601/login');
  const bound = Object.keys((await state()).tabs).length;
  await p.evaluate(() => document.dispatchEvent(new CustomEvent('__rs_out', { detail: JSON.stringify({ t: 'who', id: 999, mark: 'fa.1' }) })));
  await new Promise((r) => setTimeout(r, 1000));
  assert.equal(Object.keys((await state()).tabs).length, bound);
  await p.close();
});
await step('沒加入的網站用到同名參數、大小寫不同的參數，都照常開啟', async () => {
  const p = await ctx.newPage();
  await p.goto('http://other.test:4601/login?fenshen=1');
  assert.equal(p.url(), 'http://other.test:4601/login?fenshen=1');
  await p.goto(`${H}/login?FENSHEN=1`);
  assert.equal(p.url(), `${H}/login?FENSHEN=1`);
  await p.close();
});
await step('第一次開啟時，圖片搶先送出也不會換掉 session，驗證碼一次就能登入', async () => {
  const original = await ui.evaluate(() => chrome.storage.local.get('sites'));
  await ui.evaluate((s) => chrome.storage.local.set({ sites: s }), [...original.sites, { id: 'strict', name: 'strict', loginUrl: `${H}/strict`, formOrigin: '', accounts: [account('st', '嚴格', 'grey', 'viewer')] }]);
  for (let i = 0; i < 6; i++) {
    await send({ t: 'relogin', id: 'st' });
    await new Promise((r) => setTimeout(r, 1500));
    await until('帳密已填', () => evalIn('st', () => document.querySelector('[name=password]')?.value === 'viewer-pass'));
    const { sessions: all } = await ui.evaluate(() => chrome.storage.local.get('sessions'));
    const { code } = sessions.get(all.st.jar.find((c) => c.name === 'sid').value);
    await evalIn('st', `() => { document.querySelector('[name=captcha]').value = '${code}'; document.querySelector('button').click(); }`);
    await until(`第 ${i + 1} 次登入`, async () => (await who('st')) === 'viewer', 5000);
  }
  assert.deepEqual(log.strict, Array(6).fill(true), '每次都要一次成功');
  await ui.evaluate((s) => chrome.storage.local.set(s), original);
  await new Promise((r) => setTimeout(r, 500));
});
await step('改密碼畫面不填；307 轉送表單會說明；cookie 爆量仍維持隔離', async () => {
  const original = await ui.evaluate(() => chrome.storage.local.get('sites'));
  const extra = ['change', 'p307', 'many'].map((k) => ({ id: `x${k}`, name: k, loginUrl: `${H}/${k}`, formOrigin: '', accounts: [account(`x${k}`, k, 'grey', 'admin')] }));
  await ui.evaluate((s) => chrome.storage.local.set({ sites: s }), [...original.sites, ...extra]);
  await send({ t: 'open', id: 'xchange' });
  await until('提示', async () => /更改密碼/.test((await state()).notes.xchange));
  assert.deepEqual(await evalIn('xchange', () => [...document.querySelectorAll('input')].map((i) => i.value)), ['', '']);

  await send({ t: 'open', id: 'xp307' });
  await until('表單', () => evalIn('xp307', () => !!document.querySelector('button')));
  const page = ctx.pages().find((p) => p.url() === `${H}/p307`);
  await page.locator('button').click();
  await until('說明', async () => /表單沒有送達/.test(await page.textContent('body')));

  await send({ t: 'open', id: 'xmany' });
  await until('提示 cookie 太多', async () => /cookie 太多/.test((await state()).notes.xmany ?? ''));
  const tabId = Number(Object.entries((await state()).tabs).find(([, a]) => a === 'xmany')[0]);
  const rules = await ui.evaluate(() => chrome.declarativeNetRequest.getSessionRules());
  const base3 = (id) => rules.some((r) => r.priority === 3 && r.condition.tabIds?.includes(id));
  assert.ok(Object.keys((await state()).tabs).every((id) => base3(Number(id))), '每個角色分頁都要有隔離規則');
  assert.ok(base3(tabId));
  await evalIn('fe', () => { location.reload(); });
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(await who('fe'), 'editor', '其他角色不受影響');
  await ui.evaluate((s) => chrome.storage.local.set(s), original);
  await new Promise((r) => setTimeout(r, 800));
});
await step('同網域有多個相同帳號：登入頁網址優先，分不出來就列出說明', async () => {
  const go = async (url) => {
    const opened = ctx.waitForEvent('page');
    const id = await ui.evaluate(async () => (await chrome.tabs.create({ url: 'about:blank', active: false })).id);
    await (await opened).goto(url).catch(() => {});
    await new Promise((r) => setTimeout(r, 1500));
    const bound = (await state()).tabs[id];
    const text = await ui.evaluate(async (t) => (await chrome.tabs.get(t)).title, id);
    await ui.evaluate((t) => chrome.tabs.remove(t), id);
    return bound ?? text;
  };
  assert.equal(await go(`${H}/step1?fenshen=admin`), 'ta');
  assert.equal(await go(`${H}/captcha?fenshen=admin`), 'ca');
  assert.equal(await go(`${H}/?fenshen=admin`), '切換中', '分不出來時不該任選一個');
});
await step('網頁上的連結不能指定角色；找不到角色時列出可用的', async () => {
  const p = await ctx.newPage();
  await p.goto(`http://app.test:4601/login`);
  await p.evaluate((u) => { location.href = u; }, `${H}/?fenshen=admin`);
  await until('當成一般連結', async () => p.url() === `${H}/login`);
  await p.goto(`${H}/?fenshen=nobody`).catch(() => {});
  await until('錯誤說明', async () => /沒有「nobody」.*admin/.test(await p.textContent('body')));
  await p.close();
});
await step('圖示與標題標出角色', async () => {
  await until('標示完成', async () => {
    const { groups, tabs } = await tabsOfSite('訂單後台');
    return groups === 1 && tabs.length === 3
      && [['管理員', '#d93025'], ['編輯', '#1a73e8'], ['檢視者', '#188038']].every(([r, c]) => tabs.some((t) => t.title.startsWith(`${r}｜`) && t.icon.includes(c)));
  });
});
await step('網頁自己改標題，標示仍在且不會重複；改角色名稱會即時更新', async () => {
  await evalIn('fa', () => { document.title = '(3) ' + document.title; document.title = '(4) ' + document.title; });
  await until('標題', async () => (await evalIn('fa', () => document.title)).startsWith('管理員｜(4) (3)'));
  const rename = (role) => ui.evaluate(async (r) => { const { sites } = await chrome.storage.local.get('sites'); sites[0].accounts[0].role = r; await chrome.storage.local.set({ sites }); }, role);
  await rename('主管');
  await until('新名稱', async () => (await evalIn('fa', () => document.title)).startsWith('主管｜(4)'));
  await rename('管理員');
});
await step('網頁拿不到帳密', async () => {
  const p = await ctx.newPage();
  await p.goto(`${H}/login`);
  assert.equal(await p.evaluate(() => typeof chrome?.storage), 'undefined');
  const leaked = await ui.evaluate(async () => {
    const [t] = await chrome.tabs.query({ url: '*://localhost/*' });
    return (await chrome.scripting.executeScript({ target: { tabId: t.id }, func: async () => { try { return Object.keys(await chrome.storage.local.get()).join(); } catch (e) { return 'blocked'; } } }))[0].result;
  });
  assert.equal(leaked, 'blocked');
  await p.close();
});

await step('更新（重新載入）擴充功能後，開著的角色分頁重新整理就接回原角色', async () => {
  const pages = ctx.pages().filter((p) => p.url() === `${H}/`); // 其中一個是兩段式登入的 admin
  const before = log.logins.length;
  // 與使用者的操作相同：在 chrome://extensions 開啟開發人員模式，再按重新載入
  const admin = await ctx.newPage();
  await admin.goto('chrome://extensions');
  await admin.evaluate(async (id) => {
    await chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true });
    await chrome.developerPrivate.reload(id, { failQuietly: true });
  }, new URL(base).host);
  await new Promise((r) => setTimeout(r, 2000));
  await admin.close();
  ui = await ctx.newPage();
  await until('擴充功能重新載入', () => ui.goto(`${base}/popup.html`));
  const seen = [];
  for (const p of pages) {
    await p.reload();
    seen.push(await until('接回', async () => p.url() === `${H}/` && (await p.locator('#who').count()) && p.textContent('#who')));
  }
  assert.deepEqual([...new Set(seen)].sort(), ['admin', 'editor', 'viewer']);
  assert.equal(log.logins.length, before);
  assert.equal((await state()).open.filter((id) => ['fa', 'fe', 'fv'].includes(id)).length, 3);
  const faTab = Number(Object.entries((await state()).tabs).find(([, a]) => a === 'fa')[0]);
  await ui.evaluate((t) => chrome.tabs.remove(t), faTab);
  await send({ t: 'open', id: 'fa' });
  await until('重新載入後仍開進原本的群組', async () => { const g = await tabsOfSite('訂單後台'); return g.groups === 1 && g.tabs.length >= 3; });
});

if (shots) {
  await ui.setViewportSize({ width: 360, height: 600 });
  await ui.evaluate(() => chrome.storage.local.get('sites').then(({ sites }) => chrome.storage.local.set({ sites: sites.filter((s) => ['form', 'spa', 'cap'].includes(s.id)) })));
  for (const scheme of ['light', 'dark']) {
    await ui.emulateMedia({ colorScheme: scheme });
    await ui.setViewportSize({ width: 360, height: 600 });
    await ui.goto(`${base}/popup.html`); await ui.waitForSelector('.row');
    await ui.screenshot({ path: `${shots}/popup-${scheme}.png`, fullPage: true });
    await ui.setViewportSize({ width: 1000, height: 760 });
    await ui.goto(`${base}/manage.html`); await ui.waitForSelector('.account');
    await ui.screenshot({ path: `${shots}/manage-${scheme}.png` });
  }
  await ui.evaluate((sites) => chrome.storage.local.set({ sites }), SITES);
}

await step('管理頁：新增網站、驗證欄位、儲存後能登入', async () => {
  // 從登入頁按「加入這個網站」，完整網址（含 ? 與 #）都要記住
  const target = `${H}/login?tenant=abc#/signin`;
  const site = await ctx.newPage();
  await site.goto(target);
  await ui.evaluate(() => chrome.storage.local.set({ sites: [] }));
  await ui.goto(`${base}/popup.html`);
  await ui.evaluate(async (u) => {
    const [t] = (await chrome.tabs.query({})).filter((x) => x.url === u);
    const query = chrome.tabs.query;
    chrome.tabs.query = async (q) => (q.active ? [t] : query.call(chrome.tabs, q));
    await import('./popup.js?test');
  }, target);
  const managing = ctx.waitForEvent('page');
  await ui.evaluate(() => { window.close = () => {}; document.querySelector('#add').click(); });
  const manage = await managing;
  const form = manage.locator('form.site').first();
  assert.equal(await form.locator('[name=loginUrl]').inputValue(), target);
  await form.locator('[type=submit]').click();
  await until('欄位提示', async () => (await form.locator('.account .error').first().textContent()) === '請填角色名稱');
  await form.locator('.more-open').click();
  await form.locator('.copy-claude').click();
  assert.equal(await form.locator('.saved').textContent(), '請先儲存再複製');
  await form.locator('[name=role]').fill('新角色');
  await form.locator('[name=username]').fill('viewer');
  await form.locator('[name=password]').fill('viewer-pass');
  await form.locator('[type=submit]').click();
  await until('已儲存', async () => (await form.locator('.saved').textContent()) === '已儲存');
  await manage.evaluate(() => { navigator.clipboard.writeText = async (t) => { window.copied = t; }; });
  await form.locator('.more-open').click();
  await form.locator('.copy-claude').click();
  const guide = await until('複製', () => manage.evaluate(() => window.copied));
  assert.ok(guide.includes('tenant=abc&fenshen=viewer#/signin') && !guide.includes('viewer-pass'), guide);
  const id = await form.locator('.account').getAttribute('data-id');
  await send({ t: 'open', id });
  await until('登入', async () => (await who(id)) === 'viewer');
  const [saved] = await ui.evaluate(async () => (await chrome.storage.local.get('sites')).sites);
  assert.equal(saved.loginUrl, target);
  await ui.evaluate((sites) => chrome.storage.local.set({ sites }), SITES);
});

await step('管理頁：複製清單，修改後貼回會更新既有帳號、加入新帳號', async () => {
  const p = await ctx.newPage();
  await p.goto(`${base}/manage.html`);
  await p.evaluate(() => { navigator.clipboard.writeText = async (t) => { window.copied = t; }; });
  const form = p.locator('form.site').first();
  const saved = () => form.locator('.saved').textContent();
  const copy = async (pw) => {
    await form.locator('.more-open').click();
    await form.locator('.copy-open').click();
    if (pw) await form.locator('.copy-password').check();
    await form.locator('.copy-rows').click();
    return until('複製', () => p.evaluate(() => { const t = window.copied; window.copied = null; return t; }));
  };
  const paste = async (text) => { await form.locator('.paste-open').click(); await form.locator('.paste-text').fill(text); await form.locator('.paste-add').click(); };
  const plain = await copy(false);
  assert.ok(!plain.includes('-pass'), plain);
  assert.match(await saved(), /已複製 3 個角色，不含密碼/);
  const full = await copy(true);
  assert.ok(full.includes('admin-pass'));
  await paste(full);
  assert.equal(await saved(), '內容相同，沒有變更');
  await paste(plain.replace('編輯', '主編') + '\n新人\tnewbie\t紫');
  assert.equal(await saved(), '已加入 1 個、更新 1 個，尚未儲存');
  const rows = await form.locator('.account').evaluateAll((l) => l.map((r) => ['role', 'username', 'password', 'color'].map((n) => r.querySelector(`[name=${n}]`).value).join('/')));
  assert.deepEqual(rows, ['管理員/admin/admin-pass/red', '主編/editor/editor-pass/blue', '檢視者/viewer/viewer-pass/green', '新人/newbie//purple']);
  await p.close(); // 不儲存，供後面的測試使用原本的資料
});
await step('選單：標出目前分頁；重新登入要先確認', async () => {
  const p = await ctx.newPage();
  const tabId = Number(Object.entries((await state()).tabs)[0]?.[0] ?? 0) || await (async () => { await send({ t: 'open', id: 'fa' }); return Number(Object.entries((await state()).tabs).find(([, a]) => a === 'fa')[0]); })();
  const accountId = (await state()).tabs[tabId];
  await p.goto(`${base}/hold.html`);
  await p.addInitScript((t) => {
    const query = chrome.tabs.query;
    chrome.tabs.query = async (q) => (q.active ? [await chrome.tabs.get(t)] : query.call(chrome.tabs, q));
    window.close = () => { window.closed_ = true; };
  }, tabId);
  await p.goto(`${base}/popup.html`);
  await p.waitForSelector('.row');
  assert.equal(await p.locator('.row[aria-current]').count(), 1);
  assert.equal(await p.locator('.row[aria-current] .status').textContent(), '目前分頁');
  assert.ok(await p.locator('#detach').isVisible(), '角色分頁要有「解除這個分頁的角色」');
  // 「＋」只給已開啟的角色；按下去會多開一個分頁
  const here = p.locator('li', { has: p.locator('.row[aria-current]') });
  assert.equal(await here.locator('.another').getAttribute('data-off'), null);
  assert.ok(await p.locator('.another[data-off]').count() > 0, '沒開啟的角色不該有「＋」');
  const had = (await tabsFor(accountId)).length;
  await here.hover();
  await here.locator('.another').click();
  const added = await until('多開一個', async () => { const l = await tabsFor(accountId); return l.length === had + 1 && l.at(-1); });
  await ui.evaluate((t) => chrome.tabs.remove(t), added);
  const epoch = () => p.evaluate(async (a) => (await chrome.storage.local.get('sessions')).sessions[a].epoch, accountId);
  const before = await epoch();
  const li = p.locator('li', { has: p.locator('.row[aria-current]') });
  await li.locator('.relogin').click();
  assert.ok(await li.locator('.confirm').isVisible());
  await li.locator('.confirm-no').click();
  assert.ok(!(await li.locator('.confirm').isVisible()));
  assert.equal(await epoch(), before, '取消後不該登出');
  await li.locator('.relogin').click();
  await li.locator('.confirm-yes').click();
  await until('已重新登入', async () => (await epoch()) === before + 1);
  await p.close();
});
await step('管理頁：刪除可復原、重複帳號會擋下、沒改動不能儲存、可換顏色', async () => {
  const p = await ctx.newPage();
  p.on('dialog', (d) => d.accept());
  const { sites } = await ui.evaluate(() => chrome.storage.local.get('sites'));
  await p.goto(`${base}/manage.html?site=${sites[1].id}`);
  await p.locator('.account:visible').first().waitFor();
  assert.deepEqual(await p.locator('form.site .site-body').evaluateAll((l) => l.map((x) => !x.hidden)), sites.map((_, i) => i === 1), '只展開指定的網站');
  const form = p.locator(`form.site[data-id="${sites[1].id}"]`);
  const submit = form.locator('[type=submit]'), row = (i) => form.locator('.account').nth(i);
  const stored = async () => (await ui.evaluate(() => chrome.storage.local.get('sites'))).sites[1].accounts;
  assert.ok(await submit.isDisabled());
  await row(1).locator('.remove').click();
  assert.equal(await row(1).getAttribute('data-removed'), '');
  await row(1).locator('.undo').click();
  assert.equal(await row(1).getAttribute('data-removed'), null);
  await row(2).locator('[name=username]').fill('admin');
  await submit.click();
  await until('重複提示', async () => (await row(2).locator('.error').nth(1).textContent()) === '這個帳號已經有了');
  await row(2).locator('[name=username]').fill('viewer');
  await row(0).locator('.swatch').click();
  await row(0).locator('.colors [data-color=orange]').click();
  await row(1).locator('.remove').click();
  await submit.click();
  await until('已儲存', async () => (await stored()).length === 2);
  assert.deepEqual((await stored()).map((a) => `${a.username}/${a.color}`), ['admin/orange', 'viewer/green']);
  assert.ok(await submit.isDisabled());
  await ui.evaluate((s) => chrome.storage.local.set({ sites: s }), sites);
  await p.close();
});
const openManage = async (id) => {
  const p = await ctx.newPage();
  await p.goto(`${base}/manage.html?site=${id}`);
  await p.locator('.account:visible').first().waitFor();
  return { p, form: p.locator(`form.site[data-id="${id}"]`) };
};
const storedSite = async (id) => (await ui.evaluate(() => chrome.storage.local.get('sites'))).sites.find((s) => s.id === id);
await step('管理頁：換帳號會改用新身分，不沿用舊登入', async () => {
  const original = await ui.evaluate(() => chrome.storage.local.get('sites'));
  await send({ t: 'open', id: 'ta' });
  await until('先以 admin 登入', async () => (await who('ta')) === 'admin');
  const { p, form } = await openManage('two');
  await form.locator('[name=username]').fill('viewer');
  await form.locator('[name=password]').fill('viewer-pass');
  await form.locator('[type=submit]').click();
  const id = await until('換了代號', async () => { const a = (await storedSite('two')).accounts[0]; return a.id !== 'ta' && a.id; });
  await until('舊分頁已脫離', async () => !(await state()).open.includes('ta'));
  await send({ t: 'open', id });
  await until('以 viewer 登入', async () => (await who(id)) === 'viewer');
  await form.locator('[name=role]').fill('只改名稱');
  await form.locator('[type=submit]').click();
  await until('改名', async () => (await storedSite('two')).accounts[0].role === '只改名稱');
  assert.equal((await storedSite('two')).accounts[0].id, id, '只改名稱要沿用原本的登入');
  await p.close();
  await ui.evaluate((s) => chrome.storage.local.set(s), original);
});
await step('管理頁：共用密碼只給新角色', async () => {
  const { p, form } = await openManage('two');
  p.on('dialog', (d) => d.accept());
  await form.locator('.paste-open').click();
  await form.locator('.paste-text').fill('角色\t帳號\n總管\tadmin\n新人\tnewbie');
  await form.locator('.paste-password').fill('shared');
  await form.locator('.paste-add').click();
  assert.deepEqual(await form.locator('[name=password]').evaluateAll((l) => l.map((x) => x.value)), ['admin-pass', 'shared']);
  await p.close();
});
await step('管理頁：兩個分頁同時編輯，不會默默蓋掉對方', async () => {
  const original = await ui.evaluate(() => chrome.storage.local.get('sites'));
  const a = await openManage('form'), b = await openManage('form'), c = await openManage('form');
  const asked = [];
  b.p.on('dialog', (d) => { asked.push(d.message()); d.dismiss(); });
  await b.form.locator('[name=name]').fill('另一頁改名');
  await a.form.locator('.remove').nth(2).click();
  await a.form.locator('[type=submit]').click();
  await until('已刪除一個', async () => (await storedSite('form')).accounts.length === 2);
  await until('沒有修改的分頁自動更新', async () => (await c.form.locator('.account').count()) === 2);
  await b.form.locator('[type=submit]').click();
  await until('詢問', () => asked.length === 1);
  assert.match(asked[0], /另一個分頁修改過/);
  assert.equal((await storedSite('form')).accounts.length, 2, '取消後不該把刪掉的角色寫回');
  b.p.removeAllListeners('dialog');
  b.p.on('dialog', (d) => d.accept());
  for (const { p } of [a, b, c]) await p.close();
  await ui.evaluate((s) => chrome.storage.local.set(s), original);
});
await step('管理頁：同一瞬間儲存兩個網站，兩邊都保留', async () => {
  const original = await ui.evaluate(() => chrome.storage.local.get('sites'));
  const a = await openManage('form'), b = await openManage('two');
  for (const { form } of [a, b]) await form.locator('[name=name]').fill('同時改名');
  await Promise.all([a, b].map(({ form }) => form.locator('[type=submit]').evaluate((x) => x.click())));
  await until('都存到', async () => (await storedSite('form')).name === '同時改名' && (await storedSite('two')).name === '同時改名');
  for (const { p } of [a, b]) await p.close();
  await ui.evaluate((s) => chrome.storage.local.set(s), original);
});
await step('重新登入後，遲到的舊回應不會寫進新的登入狀態', async () => {
  await send({ t: 'open', id: 'sa' });
  await until('登入', async () => /^admin/.test(await who('sa') ?? ''));
  await evalIn('sa', () => { fetch('/slow-cookie', { keepalive: true }); });
  await new Promise((r) => setTimeout(r, 200));
  await send({ t: 'relogin', id: 'sa' });
  await new Promise((r) => setTimeout(r, 2500));
  const { sessions: all } = await ui.evaluate(() => chrome.storage.local.get('sessions'));
  assert.ok(!all.sa.jar.some((c) => c.name === 'late'), '舊回應的 cookie 混進來了');
});
await step('管理頁：有未儲存的內容時，離開前會提醒', async () => {
  const p = await ctx.newPage();
  const dialogs = [];
  p.on('dialog', (d) => { dialogs.push(d.type()); d.accept(); });
  await p.goto(`${base}/manage.html`);
  await p.reload();
  assert.deepEqual(dialogs, [], '沒有修改時不該提醒');
  await p.locator('[name=role]').first().fill('改過');
  await p.reload();
  assert.deepEqual(dialogs, ['beforeunload']);
  await p.close();
});
await step('自己登入後詢問是否儲存：存成新角色後分頁直接變成它、改密碼、打錯不問、不要再問、沒加過的網站不偵測', async () => {
  const original = await ui.evaluate(() => chrome.storage.local.get('sites'));
  const form = async () => (await ui.evaluate(() => chrome.storage.local.get('sites'))).sites.find((s) => s.id === 'form');
  let p = await ctx.newPage();
  const login = async (username, password, base2 = H) => {
    await p.goto(`${base2}/login`);
    await p.fill('[name=username]', username);
    await p.fill('[name=password]', password);
    await p.click('form button:not([type=button])');
    await p.waitForLoadState('domcontentloaded');
  };
  const frame = () => p.frameLocator('#fenshen-prompt');
  const shown = () => p.locator('#fenshen-prompt').count();
  const title = () => frame().locator('#title').textContent({ timeout: 1000 });
  const none = async (why) => { await new Promise((r) => setTimeout(r, 2500)); assert.equal(await shown(), 0, why); };
  const sharedUser = async () => { const c = (await ctx.cookies(H)).find((x) => x.name === 'sid'); return c ? sessions.get(c.value)?.user ?? null : null; };

  // 新帳號：一般分頁登入後存成角色，這個分頁直接變成它，不必再登入
  await login('guest', 'guest-pass');
  await until('出現詢問', async () => (await title()) === '要存成新角色嗎？');
  assert.match(await frame().locator('#text').textContent(), /guest.*不必再登入/);
  const box = await p.locator('#fenshen-prompt').boundingBox();
  assert.ok(box.width > 300 && box.height > 120 && box.x + box.width <= 1281, JSON.stringify(box));
  await p.goto(`${H}/detail`); // 還沒回答就換頁，要再出現
  await until('換頁後還在', async () => (await title()) === '要存成新角色嗎？');
  assert.equal(await sharedUser(), 'guest');
  await p.evaluate(() => localStorage.setItem('token', 'kept'));
  const logins = log.logins.length;
  const tabId = await ui.evaluate(async (u) => (await chrome.tabs.query({})).findLast((t) => t.url === u).id, p.url());
  await frame().locator('#role').fill('訪客');
  await frame().locator('#save').click();
  const added = await until('已儲存', async () => (await form()).accounts.find((a) => a.username === 'guest'));
  assert.deepEqual([added.role, added.password, original.sites.find((s) => s.id === 'form').accounts.some((a) => a.color === added.color)], ['訪客', 'guest-pass', false]);
  await until('分頁變成新角色', async () => (await state()).tabs[tabId] === added.id);
  await until('重新載入後仍是 guest，標題有角色名稱', async () => (await shown()) === 0 && (await p.textContent('#who')) === 'guest' && (await p.title()).startsWith('訪客｜'));
  assert.equal(p.url(), `${H}/detail`);
  assert.equal(log.logins.length, logins, '不該再登入一次');
  assert.equal(await sharedUser(), null, '登入狀態要搬走，不留在共用 cookie');
  assert.equal(await p.evaluate(() => localStorage.getItem('token')), 'kept', 'localStorage 也要帶過去');
  assert.equal(await ui.evaluate(async (t) => (await chrome.tabGroups.get((await chrome.tabs.get(t)).groupId)).title, tabId), '訂單後台');
  await p.reload();
  assert.equal(await p.textContent('#who'), 'guest');
  assert.equal(await who('fa'), 'admin', '其他角色不受影響');
  await login('guest', 'guest-pass');
  await none('帳密和存的一樣就不問');

  // 密碼和存的不同（在這個角色分頁裡）
  await ui.evaluate(async () => { const { sites } = await chrome.storage.local.get('sites'); sites.find((s) => s.id === 'form').accounts.find((a) => a.username === 'guest').password = 'old'; await chrome.storage.local.set({ sites }); });
  await login('guest', 'wrong');
  assert.match(p.url(), /login/);
  await none('登入失敗不問');
  await login('guest', 'guest-pass');
  await until('詢問更新', async () => (await title()) === '要更新密碼嗎？');
  assert.equal(await frame().locator('#role-field').isVisible(), false);
  await frame().locator('#save').click();
  await until('密碼已更新', async () => (await form()).accounts.find((a) => a.username === 'guest').password === 'guest-pass');
  assert.equal((await form()).accounts.find((a) => a.username === 'guest').id, added.id);
  await p.close();

  // 這次不用、不要再問（一般分頁）
  p = await ctx.newPage();
  await login('intern', 'intern-pass');
  await frame().locator('#later').click();
  await until('關閉', async () => (await shown()) === 0);
  await login('intern', 'intern-pass');
  await frame().locator('#never').click();
  await until('關閉', async () => (await shown()) === 0);
  await login('intern', 'intern-pass');
  await none('按過不要再問');
  assert.equal((await form()).accounts.some((a) => a.username === 'intern'), false);
  assert.equal((await state()).tabs[await ui.evaluate(async (u) => (await chrome.tabs.query({})).findLast((t) => t.url === u).id, p.url())], undefined, '沒存就維持一般分頁');

  // 沒加過的網域、角色分頁照存的帳密登入，都不會出現
  await login('guest', 'guest-pass', 'http://other.test:4601');
  await none('沒加過的網站不偵測');
  for (const page of ctx.pages()) if (page !== p && page.url().startsWith(H)) assert.equal(await page.locator('#fenshen-prompt').count(), 0, page.url());
  await p.close();
  await ui.evaluate((s) => chrome.storage.local.set({ ...s, neverAsk: [] }), original);
});
await step('整體備份：匯出後全部清空，匯入可一次還原；預設不含密碼', async () => {
  const original = await ui.evaluate(() => chrome.storage.local.get(['sites', 'grouping']));
  const stored = async () => (await ui.evaluate(() => chrome.storage.local.get('sites'))).sites;
  const p = await ctx.newPage();
  p.on('dialog', (d) => d.accept());
  await p.goto(`${base}/manage.html`);
  await p.locator('.account:visible').first().waitFor();
  const exportFile = async (withPassword) => {
    await p.locator('#backup-open').click();
    if (withPassword) await p.locator('#backup-password').check();
    const download = p.waitForEvent('download');
    await p.locator('#export').click();
    const file = await download;
    assert.match(file.suggestedFilename(), /^分身登入-備份-\d{4}-\d{2}-\d{2}\.json$/);
    return file.path();
  };
  const status = () => p.locator('#backup-status').textContent();
  const plain = JSON.parse(readFileSync(await exportFile(false), 'utf8'));
  assert.ok(!JSON.stringify(plain).includes('-pass'));
  assert.match(await status(), /不含密碼/);
  const full = await exportFile(true);
  assert.match(await status(), /包含密碼/);
  assert.equal(await p.locator('#backup-password').isChecked(), false, '下次匯出要重新勾選');

  await ui.evaluate(() => chrome.storage.local.set({ sites: [], grouping: 'role' })); // 模擬換電腦或誤刪
  await until('畫面清空', async () => (await p.locator('form.site').count()) === 0);
  await p.locator('#import-file').setInputFiles(full);
  await until('一次還原', async () => { assert.deepEqual(await stored(), original.sites); return true; });
  assert.equal((await ui.evaluate(() => chrome.storage.local.get('grouping'))).grouping, original.grouping ?? 'site');
  await until('畫面也還原', async () => (await p.locator('form.site').count()) === original.sites.length);

  // 不含密碼的備份：更新名稱，但保留現有密碼
  plain.sites[0].accounts[0].role = '備份改名';
  const edited = join(profile, 'edited.json');
  writeFileSync(edited, JSON.stringify(plain));
  await p.locator('#import-file').setInputFiles(edited);
  await until('更新', async () => (await stored())[0].accounts[0].role === '備份改名');
  assert.equal((await stored())[0].accounts[0].password, original.sites[0].accounts[0].password);
  assert.equal((await stored()).length, original.sites.length);

  await p.locator('#import-file').setInputFiles({ name: 'x.json', mimeType: 'application/json', buffer: Buffer.from('{"hello":1}') });
  await until('拒絕', async () => /不是分身登入的備份檔/.test(await status()));
  await p.close();
  await ui.evaluate((s) => chrome.storage.local.set(s), original);
});
await step('關掉瀏覽器再開，登入狀態仍在（不必重新送密碼）', async () => {
  await send({ t: 'openAll', siteId: 'form' }); // 前一項清空過網站清單，先重新登入
  for (const [id, u] of [['fa', 'admin'], ['fe', 'editor'], ['fv', 'viewer']]) await until(`${id} 登入`, async () => (await who(id)) === u);
  const before = log.logins.length;
  await ctx.close();
  ctx = await launch();
  sw = await worker();
  ui = await ctx.newPage();
  await ui.goto(`${base}/popup.html`);
  await ui.evaluate((h) => chrome.storage.local.get('sites').then(({ sites }) => { sites[0].loginUrl = `${h}/`; return chrome.storage.local.set({ sites }); }), H);
  await send({ t: 'openAll', siteId: 'form' });
  for (const [id, u] of [['fa', 'admin'], ['fe', 'editor'], ['fv', 'viewer']]) await until(`${id}`, async () => (await who(id)) === u);
  assert.equal(log.logins.length, before);
});

await ctx.close();
server.close();
rmSync(profile, { recursive: true, force: true });
console.log(failed ? `\n${failed} 項失敗` : '\n全部通過');
process.exit(failed ? 1 : 0);
