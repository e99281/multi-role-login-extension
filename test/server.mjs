// 測試用登入網站。帳號 admin / editor / viewer，密碼都是「帳號-pass」。
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const USERS = { admin: '管理員', editor: '編輯', viewer: '檢視者', guest: '訪客', intern: '實習' };
const okPass = (u, p) => USERS[u] && p === `${u}-pass`;

export function start(port = 4600) {
  const sessions = new Map();
  const codes = new Map();
  const refreshTokens = new Map();
  const log = { logins: [], sockets: [], strict: [], rejected: 0 };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const cookies = Object.fromEntries((req.headers.cookie ?? '').split('; ').filter(Boolean).map((c) => c.split(/=(.*)/s)));
    const body = await new Promise((r) => { let b = ''; req.on('data', (d) => (b += d)).on('end', () => r(b)); });
    const page = (html) => { res.setHeader('content-type', 'text/html; charset=utf-8'); res.end(`<!doctype html><meta charset=utf-8>${html}`); };
    const json = (code, data) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
    // 以下是各種刁鑽情境
    if (url.pathname === '/bounce') return res.writeHead(302, { location: `http://localhost:${port}/login?fenshen=fe` }).end();
    if (url.pathname === '/change') return page('<form method=post action=/changed><input type=password name=new placeholder=新密碼><input type=password name=again placeholder=再次輸入><button>送出</button></form>');
    if (url.pathname === '/p307') {
      if (req.method === 'GET') return page('<form method=post><input name=x value=BODY><button>送出</button></form>');
      return res.writeHead(307, { location: '/final', 'set-cookie': 'z=1; Path=/' }).end();
    }
    if (url.pathname === '/many') {
      res.setHeader('set-cookie', Array.from({ length: 1200 }, (_, i) => `c${i}=1; Path=/p${i}`));
      return page('<p>很多 cookie</p>');
    }
    if (url.pathname === '/slow-cookie') { // 慢回應，用來測試重新登入時遲到的 cookie
      await new Promise((r) => setTimeout(r, 900));
      res.setHeader('set-cookie', 'late=1; Path=/');
      return json(200, {});
    }
    if (url.pathname === '/favicon.ico') return res.writeHead(204).end();

    // 刁鑽之處：沒帶有效 session 就立刻發一個新的匿名 session，會蓋掉沒處理好的登入狀態。
    let sid = cookies.sid;
    if (!sessions.has(sid)) {
      sid = randomUUID();
      sessions.set(sid, {});
      res.appendHeader('set-cookie', `sid=${sid}; Path=/; HttpOnly; SameSite=Lax`);
    }
    const me = sessions.get(sid).user;
    const loginAs = (user) => {
      const id = randomUUID();
      sessions.set(id, { user });
      res.removeHeader('set-cookie');
      res.appendHeader('set-cookie', `sid=${id}; Path=/; HttpOnly; SameSite=Lax`);
    };

    const go = (to) => res.writeHead(302, { location: to }).end();
    // 驗證碼圖與登入頁必須屬於同一個 session，第一次就要能登入
    if (url.pathname === '/strict.png') {
      sessions.get(sid).code = randomUUID().slice(0, 5);
      return res.writeHead(200, { 'content-type': 'image/png' }).end();
    }
    if (url.pathname === '/strict') {
      const state = sessions.get(sid);
      if (req.method === 'POST') {
        const f = new URLSearchParams(body);
        const ok = f.get('csrf') === state.csrf && f.get('captcha') === state.code && okPass(f.get('username'), f.get('password'));
        log.strict.push(ok);
        if (!ok) return go('/strict');
        loginAs(f.get('username'));
        return go('/');
      }
      state.csrf = randomUUID();
      return page(`<form method=post><input type=hidden name=csrf value=${state.csrf}><input name=username placeholder=帳號><input name=password type=password>
        <img src=/strict.png?${Date.now()}><input name=captcha placeholder=驗證碼><button>登入</button></form>`);
    }
    if (req.method === 'POST' && ['/login', '/step2'].includes(url.pathname)) {
      const f = new URLSearchParams(body);
      const user = f.get('username') ?? sessions.get(sid).pendingUser;
      log.logins.push([user, okPass(user, f.get('password'))]);
      if (!okPass(user, f.get('password'))) return go('/login?error');
      loginAs(user);
      return go('/');
    }
    if (req.method === 'POST' && url.pathname === '/step1') {
      sessions.get(sid).pendingUser = new URLSearchParams(body).get('username');
      return go('/step2');
    }
    if (url.pathname === '/logout') { sessions.set(sid, {}); return go('/login'); }
    if (url.pathname === '/login') return page(`<h1>登入</h1><form method=post action=/login>
      <label>帳號 <input name=username></label><label>密碼 <input name=password type=password></label>
      <button type=button>忘記密碼</button><button>登入</button></form>`);
    if (url.pathname === '/captcha' || url.pathname === '/fixed') { // /fixed 模擬測試站固定的驗證碼
      const state = sessions.get(sid);
      if (req.method === 'POST') {
        const f = new URLSearchParams(body);
        if (f.get('captcha') !== state.code || !okPass(f.get('login_name'), f.get('passwd'))) { log.rejected++; return go(url.pathname); }
        log.logins.push([f.get('login_name'), true]);
        loginAs(f.get('login_name'));
        return go('/select');
      }
      state.code = url.pathname === '/fixed' ? 'A1B2C' : randomUUID().slice(0, 5); // 驗證碼綁在各自的 session 上
      return page(`<form method=post><input name=login_name placeholder=帳號 required><input name=passwd type=password required>
        <button type=button aria-label=顯示密碼></button><input name=captcha placeholder=驗證碼 maxlength=5>
        <button type=submit>登入</button></form>`);
    }
    if (url.pathname === '/select' && me) {
      const enter = `http://sys.test:${port}/auth/sso-start`;
      return page(`<h1 id=who>${me}</h1><a id=link target=_blank href="${enter}">連結</a><a id=same href="${enter}">同分頁</a>
        <form id=post method=post target=_blank action="${enter}"><button name=system value=ds>表單</button></form>
        <button id=open onclick="window.open('${enter}')">程式開窗</button>`);
    }

    // 另一個網域的系統：帶 state 去登入站換一次性授權碼，回來後設 refresh cookie，每次載入頁面都輪替。
    // 任何一步帶錯 cookie、或同一步多送一次，都會登入失敗。
    if (url.pathname === '/auth/sso-start') {
      const state = randomUUID();
      res.appendHeader('set-cookie', `sso_state=${state}; Path=/auth; HttpOnly; SameSite=Lax`);
      return go(`http://localhost:${port}/authorize?state=${state}`);
    }
    if (url.pathname === '/authorize') {
      if (!me) return go('/login');
      const code = randomUUID();
      codes.set(code, me);
      return go(`http://sys.test:${port}/auth/callback?code=${code}&state=${url.searchParams.get('state')}`);
    }
    if (url.pathname === '/auth/callback') {
      const user = codes.get(url.searchParams.get('code'));
      codes.delete(url.searchParams.get('code'));
      if (!user || cookies.sso_state !== url.searchParams.get('state')) return page('<b id=who>登入失敗</b>');
      const token = randomUUID();
      refreshTokens.set(token, user);
      res.appendHeader('set-cookie', 'sso_state=; Path=/auth; Max-Age=0');
      res.appendHeader('set-cookie', `refresh=${token}; Path=/api/auth; HttpOnly; SameSite=Strict`);
      return go('/dashboard');
    }
    if (url.pathname === '/dashboard') return page(`<b id=app></b><script>(async()=>{
      const r=await fetch('/api/auth/refresh',{method:'POST',credentials:'include'});const {accessToken}=await r.json();
      const m=await fetch('/api/auth/me',{headers:{authorization:'Bearer '+accessToken}});app.id='who';document.querySelector('#who').textContent=(await m.json()).user;})()</script>`);
    if (url.pathname === '/api/auth/refresh') {
      const user = refreshTokens.get(cookies.refresh);
      refreshTokens.delete(cookies.refresh);
      if (!user) return json(401, {});
      const token = randomUUID();
      refreshTokens.set(token, user);
      res.appendHeader('set-cookie', `refresh=${token}; Path=/api/auth; HttpOnly; SameSite=Strict`);
      return json(200, { accessToken: `at-${user}` });
    }
    if (url.pathname === '/api/auth/me') return json(200, { user: (req.headers.authorization ?? '').replace('Bearer at-', '') });
    if (url.pathname === '/step1') return page('<form method=post><input type=search name=q placeholder=搜尋><input name=username type=text placeholder=帳號><button>下一步</button></form>');
    if (url.pathname === '/step2') return page('<form method=post><input name=password type=password><button>登入</button></form>');

    // SPA：先拿 CSRF cookie，再用 XHR 登入，token 放 localStorage，登入後立刻打 API。
    if (url.pathname === '/api/csrf') {
      res.appendHeader('set-cookie', `XSRF=${sid.slice(0, 8)}; Path=/`);
      return json(200, {});
    }
    if (url.pathname === '/api/login') {
      const f = JSON.parse(body);
      if (!cookies.XSRF || req.headers['x-xsrf'] !== cookies.XSRF) return json(419, { error: 'csrf' });
      log.logins.push([f.u, okPass(f.u, f.p)]);
      if (!okPass(f.u, f.p)) return json(401, {});
      loginAs(f.u);
      return json(200, { token: `t-${f.u}` });
    }
    if (url.pathname === '/api/me') return json(me ? 200 : 401, { user: me ?? null, bearer: req.headers.authorization ?? null });
    if (url.pathname === '/spa') return page(`<div id=app></div><script>
      const xhr=(m,u,b,h={})=>new Promise(r=>{const x=new XMLHttpRequest();x.open(m,u);for(const k in h)x.setRequestHeader(k,h[k]);x.onloadend=()=>r({status:x.status,data:JSON.parse(x.responseText)});x.send(b)});
      const csrf=()=>(document.cookie.match(/XSRF=([^;]+)/)||[])[1]||'';
      const show=async()=>{const r=await fetch('/api/me',{headers:{authorization:localStorage.token||''}});const d=await r.json();app.innerHTML='<b id=who>'+d.user+'|'+d.bearer+'|'+r.status+'</b>'};
      const form=()=>{app.innerHTML='<input id=u placeholder="帳號"><input id=p type=password><button id=go disabled>登入</button>';
        p.oninput=()=>setTimeout(()=>go.disabled=false,200);
        go.onclick=async()=>{const U=u.value,P=p.value;await xhr('GET','/api/csrf');
          const r=await xhr('POST','/api/login',JSON.stringify({u:U,p:P}),{'x-xsrf':csrf()});
          if(r.status!==200){app.textContent='失敗 '+r.status;return}
          localStorage.setItem('token',r.data.token);document.cookie='pref='+U+'; path=/';await show()}};
      addEventListener('storage',e=>{(window.events??=[]).push(e.key);if(e.key==='token'&&!e.newValue)form()});
      localStorage.token?show():form();
    </script>`);

    if (!me) return go('/login');
    page(`<h1 id=who>${me}</h1><p>${USERS[me]}</p><a id=blank target=_blank rel=noopener href=/detail>開新分頁</a> <a href=/logout>登出</a>`);
  });
  server.on('upgrade', (req, socket) => {
    const sid = /sid=([^;]+)/.exec(req.headers.cookie ?? '')?.[1];
    log.sockets.push(sessions.get(sid)?.user ?? null);
    socket.destroy();
  });
  return new Promise((r) => server.listen(port, () => r({ server, log, sessions })));
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  await start();
  console.log('測試網站：http://localhost:4600/login\n帳號 admin、editor、viewer，密碼是「帳號-pass」，例如 admin-pass');
}
