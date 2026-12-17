// 網站與角色存在 chrome.storage.local（只在這台電腦，不會同步到 Google 帳號）。
// site: { id, name, loginUrl, formOrigin, accounts: [{ id, role, color, username, password }] }

export const COLORS = ['blue', 'red', 'green', 'orange', 'purple', 'cyan', 'pink', 'yellow', 'grey'];
export const COLOR_NAMES = {
  blue: '藍', red: '紅', green: '綠', orange: '橘', purple: '紫', cyan: '青', pink: '粉紅', yellow: '黃', grey: '灰',
};

// 分頁群組的分法：site＝同一個網站的角色放一組（預設），role＝每個角色一組
export const getGrouping = async () => (await chrome.storage.local.get('grouping')).grouping ?? 'site';
export const saveGrouping = (grouping) => chrome.storage.local.set({ grouping });

export const newId = () => crypto.randomUUID().slice(0, 8);

export async function getSites() {
  return (await chrome.storage.local.get('sites')).sites ?? [];
}

export const saveSites = (sites) => chrome.storage.local.set({ sites });

export function findAccount(sites, accountId) {
  for (const site of sites) {
    const account = site.accounts.find((a) => a.id === accountId);
    if (account) return { site, account };
  }
  return null;
}

// 在網址加上 ?fenshen=帳號，就會以該角色開啟。給 Claude 這類只能開網址的工具使用。
export const ROLE_PARAM = 'fenshen';

export function roleUrl(url, username) {
  const u = new URL(url);
  u.searchParams.set(ROLE_PARAM, username);
  return u.href;
}

export function normalizeUrl(text) {
  const raw = text.trim();
  if (!raw) return null;
  const local = /^(localhost|127\.|\[::1\]|[^/:]+\.localhost)/.test(raw);
  try {
    const u = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `${local ? 'http' : 'https'}://${raw}`);
    return /^https?:$/.test(u.protocol) ? u.href : null;
  } catch {
    return null;
  }
}
