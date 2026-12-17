// 在網頁自己的指令碼之前執行。若這個分頁屬於某個角色，就把 document.cookie、localStorage、
// IndexedDB、BroadcastChannel 換成該角色專屬的版本；一般分頁則什麼都不改。
(() => {
  const PREFIX = '__rs:';
  const MARK = '__rs_sid';   // 存在 sessionStorage：每個分頁獨立，瀏覽器重開還原分頁時也還在
  const RETRY = '__rs_retry';

  let session, local;
  try { session = window.sessionStorage; local = window.localStorage; } catch { return; } // 沙箱頁面沒有儲存空間
  const S = Storage.prototype;
  const raw = { get: S.getItem, set: S.setItem, del: S.removeItem, key: S.key, clear: S.clear };
  const rawLength = Object.getOwnPropertyDescriptor(S, 'length').get;
  const keysOf = (store) => Array.from({ length: rawLength.call(store) }, (_, i) => raw.key.call(store, i));

  // ── 這個分頁是誰 ─────────────────────────────────────────
  // 背景程式會在頁面回應加上 Server-Timing 標頭，這是唯一能在網頁指令碼之前同步讀到的管道。
  function readHeader() {
    let best = null;
    for (const t of performance.getEntriesByType('navigation')[0]?.serverTiming ?? []) {
      if (t.name !== 'rs') continue;
      try {
        const bytes = Uint8Array.from(atob(t.description), (c) => c.charCodeAt(0));
        const data = JSON.parse(new TextDecoder().decode(bytes));
        if (!best || data.n > best.n) best = data;
      } catch { /* 不是我們的標頭 */ }
    }
    return best;
  }
  const boot = readHeader();
  const oldMark = raw.get.call(session, MARK);
  const sid = boot?.s ?? oldMark;

  // ── 與背景程式溝通 ───────────────────────────────────────
  let ready = false, nextId = 1, dead = false;
  const outbox = [], waiting = new Map();
  const post = (msg) => document.dispatchEvent(new CustomEvent('__rs_out', { detail: JSON.stringify(msg) }));
  document.addEventListener('__rs_in', (e) => {
    const msg = JSON.parse(e.detail);
    if (msg.t === 'ready') {
      ready = true;
      outbox.splice(0).forEach(post);
    } else if (msg.t === 'reply') {
      waiting.get(msg.id)?.(msg.reply);
      waiting.delete(msg.id);
    }
  });
  const setTimer = window.setTimeout.bind(window);
  function ask(msg) {
    if (dead) return Promise.resolve(null);
    return new Promise((resolve) => {
      const id = nextId++;
      waiting.set(id, resolve);
      ready ? post({ ...msg, id }) : outbox.push({ ...msg, id });
      setTimer(() => {
        if (!waiting.delete(id)) return;
        dead = true; // 背景程式沒回應就不再等，避免拖住網頁
        resolve(null);
      }, 3000);
    });
  }
  post({ t: 'hello' });

  // 跟背景程式核對身分；對不上（例如瀏覽器重開、或首次載入沒帶到標頭）就改標記後重新整理一次。
  ask({ t: 'who', mark: sid ?? null }).then((reply) => {
    if (!reply || reply.sid === (sid ?? null)) return;
    const last = Number(raw.get.call(session, RETRY) ?? 0);
    if (Date.now() - last < 3000) return;
    raw.clear.call(session);
    raw.set.call(session, RETRY, String(Date.now()));
    if (reply.sid) raw.set.call(session, MARK, reply.sid);
    if (!reply.healing) location.reload(); // 背景程式已經在導向正確頁面時，不要搶著重新整理
  });

  if (!sid) return;

  if (oldMark && oldMark !== sid) raw.clear.call(session); // 重新登入過，舊的分頁暫存不能留
  raw.set.call(session, MARK, sid);

  // ── localStorage：所有鍵加上角色前綴 ─────────────────────
  const NS = `${PREFIX}${sid}:`;
  const accountNs = `${PREFIX}${sid.split('.')[0]}.`;
  for (const k of keysOf(local)) {
    if (k.startsWith(accountNs) && !k.startsWith(NS)) raw.del.call(local, k); // 清掉上一輪登入留下的資料
  }
  const ownKeys = () => keysOf(local).filter((k) => k.startsWith(NS)).map((k) => k.slice(NS.length));
  const area = {
    getItem: (k) => raw.get.call(local, NS + k),
    setItem: (k, v) => raw.set.call(local, NS + k, v),
    removeItem: (k) => raw.del.call(local, NS + k),
    key: (i) => ownKeys()[i] ?? null,
    clear: () => ownKeys().forEach((k) => raw.del.call(local, NS + k)),
  };
  const proxy = new Proxy(Object.create(S), {
    get: (t, k) => {
      if (typeof k === 'symbol') return Reflect.get(t, k);
      if (k === 'length') return ownKeys().length;
      if (k in S) return S[k];
      return area.getItem(k) ?? undefined;
    },
    set: (_, k, v) => (area.setItem(String(k), v), true),
    has: (t, k) => k in t || (typeof k === 'string' && area.getItem(k) !== null),
    deleteProperty: (_, k) => (area.removeItem(String(k)), true),
    ownKeys: () => ownKeys(),
    defineProperty: (_, k, d) => (area.setItem(String(k), d.value), true),
    getOwnPropertyDescriptor: (_, k) => {
      const value = typeof k === 'string' ? area.getItem(k) : null;
      return value === null ? undefined : { value, writable: true, enumerable: true, configurable: true };
    },
  });
  for (const name of Object.keys(area)) {
    const original = S[name];
    S[name] = { [name](...args) {
      if (this !== proxy) return original.apply(this, args);
      if (args.length < original.length) throw new TypeError(`Failed to execute '${name}' on 'Storage'`);
      return area[name](...args);
    } }[name];
  }
  Object.defineProperty(window, 'localStorage', { configurable: true, enumerable: true, get: () => proxy });

  // storage 事件：只讓同角色的分頁互相收到，否則 A 登出會連帶把 B 登出。
  window.addEventListener('storage', (e) => {
    if (e.storageArea !== local) return;
    e.stopImmediatePropagation();
    if (!e.key?.startsWith(NS)) return;
    window.dispatchEvent(new StorageEvent('storage', {
      key: e.key.slice(NS.length), oldValue: e.oldValue, newValue: e.newValue, url: e.url,
    }));
  }, true);

  // ── IndexedDB、BroadcastChannel：名稱加前綴 ──────────────
  const I = IDBFactory.prototype;
  const { open, deleteDatabase, databases } = I;
  I.open = function (name, ...rest) { return open.call(this, NS + name, ...rest); };
  I.deleteDatabase = function (name) { return deleteDatabase.call(this, NS + name); };
  I.databases = async function () {
    return (await databases.call(this)).filter((d) => d.name.startsWith(NS))
      .map((d) => ({ ...d, name: d.name.slice(NS.length) }));
  };
  const dbName = Object.getOwnPropertyDescriptor(IDBDatabase.prototype, 'name');
  Object.defineProperty(IDBDatabase.prototype, 'name', {
    ...dbName, get() { const n = dbName.get.call(this); return n.startsWith(NS) ? n.slice(NS.length) : n; },
  });
  if (window.BroadcastChannel) {
    window.BroadcastChannel = class BroadcastChannel extends window.BroadcastChannel {
      constructor(name) { super(NS + name); }
      get name() { return super.name.slice(NS.length); }
    };
  }

  // Service Worker 的請求不屬於任何分頁，無法隔離，所以在角色分頁裡停用註冊。
  if (navigator.serviceWorker) {
    ServiceWorkerContainer.prototype.register = () =>
      Promise.reject(new DOMException('分身登入：角色分頁不支援 Service Worker', 'NotSupportedError'));
  }

  // ── document.cookie ──────────────────────────────────────
  let jar = new Map(boot?.c ?? []);
  let writes = 0, pendingWrite = null;
  Object.defineProperty(Document.prototype, 'cookie', {
    configurable: true, enumerable: true,
    get: () => [...jar].map(([k, v]) => (k ? `${k}=${v}` : v)).join('; '),
    set: (line) => {
      line = String(line);
      const [pair, ...attrs] = line.split(';');
      const eq = pair.indexOf('=');
      const name = eq < 0 ? '' : pair.slice(0, eq).trim();
      const gone = attrs.some((a) => {
        const [k, v = ''] = a.trim().split(/=(.*)/s);
        return (/^max-age$/i.test(k) && Number(v) <= 0) || (/^expires$/i.test(k) && Date.parse(v) <= Date.now());
      });
      gone ? jar.delete(name) : jar.set(name, pair.slice(eq + 1).trim());
      writes++;
      const mine = ask({ t: 'set', line, mark: sid }).then(() => { if (pendingWrite === mine) pendingWrite = null; });
      pendingWrite = mine;
    },
  });
  if ('cookieStore' in window) {
    Object.defineProperty(window, 'cookieStore', { configurable: true, value: undefined }); // 讓函式庫退回 document.cookie
  }

  async function sync() {
    const before = writes;
    const reply = await ask({ t: 'sync' });
    if (reply?.cookies && writes === before) jar = new Map(reply.cookies);
  }
  sync();

  // ── 網路請求 ─────────────────────────────────────────────
  // 回應可能剛換了 cookie。等背景程式套用完再把結果交給網頁，否則「登入成功 → 立刻打下一支 API」會沒帶到登入狀態。
  const nativeFetch = window.fetch;
  window.fetch = async function fetch(...args) {
    if (pendingWrite) await pendingWrite;
    const res = await nativeFetch.apply(this, args);
    await sync();
    return res;
  };

  const X = XMLHttpRequest.prototype;
  const { open: xhrOpen, send: xhrSend, abort: xhrAbort } = X;
  const info = new WeakMap();
  const HELD = ['readystatechange', 'load', 'loadend'];
  function hold(e) {
    const xhr = e.currentTarget;
    const st = info.get(xhr);
    if (!st?.async || !e.isTrusted || xhr.readyState !== 4 || xhr.status === 0) return;
    e.stopImmediatePropagation();
    const turn = st.turn;
    st.sync ??= sync();
    st.sync.then(() => {
      if (info.get(xhr) !== st || st.turn !== turn) return; // 等待期間被中止或重用
      xhr.dispatchEvent(e.type === 'readystatechange' ? new Event(e.type)
        : new ProgressEvent(e.type, { lengthComputable: e.lengthComputable, loaded: e.loaded, total: e.total }));
    });
  }
  X.open = function (method, url, async = true, ...rest) {
    const st = info.get(this);
    if (!st) HELD.forEach((type) => this.addEventListener(type, hold, true));
    info.set(this, { async: !!async, turn: (st?.turn ?? 0) + 1, sync: null });
    return xhrOpen.call(this, method, url, async, ...rest);
  };
  X.send = function (body) {
    const st = info.get(this);
    if (!st?.async || !pendingWrite) return xhrSend.call(this, body);
    const turn = st.turn;
    pendingWrite.then(() => { if (info.get(this) === st && st.turn === turn) xhrSend.call(this, body); });
  };
  X.abort = function () {
    const st = info.get(this);
    if (st) st.turn++;
    return xhrAbort.call(this);
  };

  // ── 開新視窗 ─────────────────────────────────────────────
  // 先開空白視窗，等它歸屬到這個角色後才載入網址或送出表單。
  // 一般的 target=_blank 連結不經過這裡，由背景程式的規則攔截。
  const nativeOpen = window.open;
  const toSelf = (name) => /^_(self|parent|top)$/i.test(name ?? '');
  window.open = function open(url, target, features) {
    const to = url === undefined || url === '' ? null : new URL(url, document.baseURI);
    if (!to || !/^https?:$/.test(to.protocol) || toSelf(target) || /noopener|noreferrer/i.test(features ?? '')) {
      return nativeOpen.apply(window, arguments);
    }
    const win = nativeOpen.call(window, '', target, features);
    if (win) ask({ t: 'adopted' }).then(() => { win.location.replace(to.href); });
    return win;
  };

  let windows = 0;
  const F = HTMLFormElement.prototype;
  const nativeSubmit = F.submit;
  // 有處理就回傳 true；同一個分頁內的表單不需要處理
  function submitElsewhere(form, submitter) {
    const pick = (attr, formAttr) => submitter?.getAttribute(formAttr) ?? form.getAttribute(attr);
    const target = pick('target', 'formtarget') ?? document.querySelector('base[target]')?.target;
    if (!target || toSelf(target) || [...document.querySelectorAll('iframe')].some((f) => f.name === target)) return false;
    const name = target.toLowerCase() === '_blank' ? `__rs_window_${Date.now()}_${windows++}` : target;
    if (!nativeOpen.call(window, '', name)) return false;
    const temp = { target: name };
    for (const attr of ['action', 'method', 'enctype']) {
      const value = submitter?.getAttribute('form' + attr);
      if (value != null) temp[attr] = value;
    }
    let extra = null;
    if (submitter?.name) {
      extra = Object.assign(document.createElement('input'), { type: 'hidden', name: submitter.name, value: submitter.value });
    }
    ask({ t: 'adopted' }).then(() => {
      const old = Object.keys(temp).map((attr) => [attr, form.getAttribute(attr)]);
      Object.entries(temp).forEach(([attr, value]) => form.setAttribute(attr, value));
      if (extra) form.append(extra);
      nativeSubmit.call(form);
      extra?.remove();
      old.forEach(([attr, value]) => (value === null ? form.removeAttribute(attr) : form.setAttribute(attr, value)));
    });
    return true;
  }
  F.submit = function submit() { if (!submitElsewhere(this, null)) nativeSubmit.call(this); };
  window.addEventListener('submit', (e) => {
    if (!e.defaultPrevented && submitElsewhere(e.target, e.submitter)) e.preventDefault();
  });
})();
