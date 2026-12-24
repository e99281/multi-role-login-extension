// 整體備份：所有網站（含登入網址與表單網域）、角色和設定存成一個檔案，匯入時合併回來。
// 登入狀態（cookie）不在備份裡，還原後各角色要重新登入一次。
import { COLORS, newId, normalizeUrl } from './store.js';

const APP = '分身登入';
const FORMAT = 1;
const text = (v) => (typeof v === 'string' ? v : '');

// 名稱改過、代號也不同時，至少有一個相同的帳號才當成同一個網站
const sameAccounts = (site, from) => (Array.isArray(from.accounts) ? from.accounts : [])
  .some((a) => site.accounts.some((x) => x.username === text(a?.username).trim()));

export const makeBackup = (sites, grouping, withPassword, now = new Date()) => ({
  app: APP, format: FORMAT, exportedAt: now.toISOString(), includesPasswords: withPassword, grouping,
  sites: sites.map((s) => ({
    id: s.id, name: s.name, loginUrl: s.loginUrl, formOrigin: s.formOrigin, ...(s.extra && { extra: s.extra }),
    accounts: s.accounts.map((a) => ({
      id: a.id, role: a.role, color: a.color, username: a.username, ...(withPassword && { password: a.password }),
    })),
  })),
});

// 把備份併進現有資料：只新增與更新，不刪除。角色以帳號比對。
// 網站以登入網址比對；同一個登入網址可以有好幾個網站，這時再看代號與名稱，每個現有網站只對應一次。
// 備份裡沒有密碼的角色，保留現有的密碼。
export function mergeBackup(current, data) {
  if (!data || data.app !== APP || !Array.isArray(data.sites)) return { error: '這不是分身登入的備份檔。' };
  if (!(data.format <= FORMAT)) return { error: '這份備份是較新的版本做的，請先更新擴充功能再匯入。' };
  const sites = structuredClone(current);
  // 沿用備份裡的代號，已經被用掉才換新的。網站與角色的代號各自獨立。
  const fresh = (used) => (id) => {
    const next = /^[\w-]{1,40}$/.test(text(id)) && !used.has(id) ? id : newId();
    used.add(next);
    return next;
  };
  const siteId = fresh(new Set(sites.map((s) => s.id)));
  const accountId = fresh(new Set(sites.flatMap((s) => s.accounts.map((a) => a.id))));
  const stats = { sites: 0, accounts: 0, updated: 0, missing: 0 };
  const claimed = new Set();

  for (const from of data.sites) {
    const loginUrl = normalizeUrl(text(from?.loginUrl));
    if (!loginUrl) return { error: `備份裡「${text(from?.name) || '未命名的網站'}」的登入網址不正確，沒有匯入任何資料。` };
    const formUrl = normalizeUrl(text(from.formOrigin));
    const formOrigin = formUrl ? new URL(formUrl).origin : '';
    const extra = text(from.extra).trim() ? { extra: text(from.extra).trim() } : {}; // 額外欄位的固定值
    const name = text(from.name).trim() || new URL(loginUrl).host;
    const same = sites.filter((s) => s.loginUrl === loginUrl && !claimed.has(s));
    let site = same.find((s) => s.id === from.id) ?? same.find((s) => s.name === name) ?? (same.length === 1 && !same[0].accounts.length ? same[0] : undefined)
      ?? (same.length === 1 && sameAccounts(same[0], from) ? same[0] : undefined);
    if (!site) {
      site = { id: siteId(from.id), name, loginUrl, formOrigin, ...extra, accounts: [] };
      sites.push(site);
      stats.sites++;
    } else Object.assign(site, { name, formOrigin, ...extra });
    claimed.add(site);

    for (const a of Array.isArray(from.accounts) ? from.accounts : []) {
      const username = text(a?.username).trim();
      if (!username) continue;
      const role = text(a.role).trim() || username;
      const password = text(a.password);
      const account = site.accounts.find((x) => x.username === username);
      if (!account) {
        const color = COLORS.includes(a.color) ? a.color
          : COLORS.find((c) => !site.accounts.some((x) => x.color === c)) ?? COLORS[0];
        site.accounts.push({ id: accountId(a.id), role, color, username, password });
        stats.accounts++;
        if (!password) stats.missing++;
        continue;
      }
      const next = { role, color: COLORS.includes(a.color) ? a.color : account.color, password: password || account.password };
      if (Object.keys(next).some((k) => next[k] !== account[k])) stats.updated++;
      Object.assign(account, next);
      if (!account.password) stats.missing++;
    }
  }
  return { sites, stats };
}
