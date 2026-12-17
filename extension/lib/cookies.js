// 每個角色各有一份 cookie 清單（jar）。這裡全是純函式，不碰 chrome API，方便單獨測試。

export function isLocalHost(host) {
  return host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' || /^127\./.test(host);
}

const isIp = (host) => host.startsWith('[') || /^\d+(\.\d+){3}$/.test(host);

export function domainMatch(host, domain) {
  return host === domain || (!isIp(host) && host.endsWith('.' + domain));
}

export function pathMatch(path, cookiePath) {
  if (path === cookiePath) return true;
  return path.startsWith(cookiePath) && (cookiePath.endsWith('/') || path[cookiePath.length] === '/');
}

// 回傳 cookie 物件；不合法時回傳 null。fromPage 表示來自 document.cookie，不得設定 HttpOnly。
export function parseSetCookie(line, url, { now = Date.now(), fromPage = false } = {}) {
  const u = new URL(url);
  const [pair, ...attrs] = line.split(';');
  const eq = pair.indexOf('=');
  const name = eq < 0 ? '' : pair.slice(0, eq).trim();
  const value = (eq < 0 ? pair : pair.slice(eq + 1)).trim();
  if (!name && !value) return null;

  const cookie = {
    name, value, domain: u.hostname, hostOnly: true,
    path: u.pathname.slice(0, u.pathname.lastIndexOf('/')) || '/',
    secure: false, httpOnly: false, expires: null, created: now,
  };
  let maxAge = null;
  for (const attr of attrs) {
    const i = attr.indexOf('=');
    const key = (i < 0 ? attr : attr.slice(0, i)).trim().toLowerCase();
    const val = i < 0 ? '' : attr.slice(i + 1).trim();
    if (key === 'domain' && val) {
      const domain = val.replace(/^\./, '').toLowerCase();
      if (!domainMatch(u.hostname, domain)) return null;
      cookie.domain = domain;
      cookie.hostOnly = isIp(domain);
    } else if (key === 'path' && val.startsWith('/')) cookie.path = val;
    else if (key === 'secure') cookie.secure = true;
    else if (key === 'httponly') cookie.httpOnly = true;
    else if (key === 'max-age' && /^-?\d+$/.test(val)) maxAge = Number(val);
    else if (key === 'expires') {
      const t = Date.parse(val);
      if (!Number.isNaN(t)) cookie.expires = t;
    }
  }
  if (maxAge !== null) cookie.expires = now + maxAge * 1000;
  if (fromPage && cookie.httpOnly) return null;
  if (cookie.secure && !isSecureUrl(u)) return null;
  return cookie;
}

function isSecureUrl(u) {
  return u.protocol === 'https:' || u.protocol === 'wss:' || isLocalHost(u.hostname);
}

// 把一個 cookie 套進清單，回傳新清單。已過期的 cookie 代表刪除。
export function applyCookie(jar, cookie, { now = Date.now(), fromPage = false } = {}) {
  const same = (c) => c.name === cookie.name && c.domain === cookie.domain
    && c.path === cookie.path && c.hostOnly === cookie.hostOnly;
  const old = jar.find(same);
  if (old?.httpOnly && fromPage) return jar;
  const rest = jar.filter((c) => !same(c));
  if (cookie.expires !== null && cookie.expires <= now) return rest;
  return [...rest, { ...cookie, created: old?.created ?? cookie.created }];
}

const alive = (now) => (c) => c.expires === null || c.expires > now;
const order = (a, b) => b.path.length - a.path.length || a.created - b.created;

export function cookiesFor(jar, url, now = Date.now()) {
  const u = new URL(url);
  return jar.filter((c) => alive(now)(c)
    && (c.hostOnly ? u.hostname === c.domain : domainMatch(u.hostname, c.domain))
    && pathMatch(u.pathname, c.path)
    && (!c.secure || isSecureUrl(u))).sort(order);
}

export const toHeader = (cookies) =>
  cookies.map((c) => (c.name ? `${c.name}=${c.value}` : c.value)).join('; ');

export const visible = (cookies) =>
  cookies.filter((c) => !c.httpOnly).map((c) => [c.name, c.value]);

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

// 把清單展開成「網址範圍 → cookie 字串」。任一網址套用優先序最高的那條，就等同瀏覽器的挑選結果：
// 主機越具體越優先，其次是路徑越長越優先。
export function buildScopes(jar, now = Date.now()) {
  const live = jar.filter(alive(now));
  const hosts = new Map();
  for (const c of live) {
    hosts.set('=' + c.domain, { domain: c.domain, exact: true });
    if (!c.hostOnly) hosts.set('*' + c.domain, { domain: c.domain, exact: false });
  }
  const scopes = [];
  for (const { domain, exact } of hosts.values()) {
    const inHost = live.filter((c) => (c.hostOnly ? exact && c.domain === domain : domainMatch(domain, c.domain)));
    const splitSecure = !isLocalHost(domain) && inHost.some((c) => c.secure);
    for (const path of new Set(inHost.map((c) => c.path))) {
      const inPath = inHost.filter((c) => pathMatch(path, c.path)).sort(order);
      const tail = path.endsWith('/') ? esc(path) : esc(path) + '([/?]|$)';
      const hostRe = (exact ? '' : '([^/:]+\\.)') + esc(domain) + '(:[0-9]+)?';
      const add = (scheme, cookies) => scopes.push({
        rank: [domain.split('.').length, exact ? 0 : 1, path.length],
        regex: `^${scheme}:\\/\\/${hostRe}${tail}`, cookies,
      });
      if (splitSecure) {
        add('(https|wss)', inPath);
        add('(http|ws)', inPath.filter((c) => !c.secure));
      } else add('(https?|wss?)', inPath);
    }
  }
  return scopes
    .sort((a, b) => a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1] || a.rank[2] - b.rank[2])
    .map(({ regex, cookies }) => ({ regex, cookies }));
}
