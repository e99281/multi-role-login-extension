import test from 'node:test';
import assert from 'node:assert/strict';
import { applyCookie, buildScopes, cookiesFor, parseSetCookie, toHeader } from '../extension/lib/cookies.js';

import { makeBackup, mergeBackup } from '../extension/lib/backup.js';
import { formatRows, parseRows } from '../extension/lib/import.js';

const jarOf = (...items) => items.reduce((jar, [line, url]) => applyCookie(jar, parseSetCookie(line, url)), []);

test('拒絕替別的網域設定 cookie', () => {
  assert.equal(parseSetCookie('a=1; Domain=evil.com', 'https://app.example.com/'), null);
});
test('Max-Age=0 會刪除 cookie', () => {
  assert.deepEqual(jarOf(['a=1; Path=/', 'https://x.com/'], ['a=; Path=/; Max-Age=0', 'https://x.com/']), []);
});
test('網頁指令碼不能設定或覆蓋 HttpOnly cookie', () => {
  const url = 'https://x.com/';
  assert.equal(parseSetCookie('a=1; HttpOnly', url, { fromPage: true }), null);
  const jar = jarOf(['a=1; Path=/; HttpOnly', url]);
  assert.equal(applyCookie(jar, parseSetCookie('a=2; Path=/', url), { fromPage: true })[0].value, '1');
});
test('http 網站不會拿到 Secure cookie，localhost 例外', () => {
  const jar = jarOf(['a=1; Path=/; Secure', 'https://x.com/'], ['b=1; Path=/; Secure', 'http://localhost/']);
  assert.equal(toHeader(cookiesFor(jar, 'http://x.com/')), '');
  assert.equal(toHeader(cookiesFor(jar, 'http://localhost:3000/')), 'b=1');
});

test('網路規則與 cookie 比對結果完全一致', () => {
  const jar = jarOf(
    ['root=1; Path=/; Domain=x.com', 'https://app.x.com/'], ['host=1; Path=/', 'https://app.x.com/'],
    ['sec=1; Path=/; Secure; Domain=x.com', 'https://x.com/'], ['adm=1; Path=/admin', 'https://app.x.com/'],
    ['deep=1; Path=/admin/users; Domain=app.x.com', 'https://app.x.com/'], ['slash=1; Path=/dir/; Domain=x.com', 'https://x.com/'],
    ['loc=1; Path=/; Secure', 'http://localhost:3000/'], ['ip=1; Path=/', 'http://192.168.0.5/'],
  );
  const scopes = buildScopes(jar);
  const viaRules = (url) => toHeader(scopes.findLast((s) => new RegExp(s.regex).test(url))?.cookies ?? []);
  const hosts = ['x.com', 'app.x.com', 'a.app.x.com', 'api.x.com', 'notx.com', 'x.com.evil.com', 'localhost', '192.168.0.5'];
  const paths = ['/', '/admin', '/admin?x=1', '/admin/', '/administrator', '/admin/users/3', '/Admin', '/dir', '/dir/a', '/q?u=https://app.x.com/admin'];
  for (const scheme of ['http', 'https']) for (const host of hosts) for (const port of ['', ':8080']) for (const path of paths) {
    const url = `${scheme}://${host}${port}${path}`;
    assert.equal(viaRules(url), toHeader(cookiesFor(jar, url)), url);
  }
});

test('貼上多筆：系統、帳號、姓名、權限', () => {
  const { accounts, skipped } = parseRows('系統\t帳號\t姓名\t角色\n倉儲\tuser_a_01\t倉儲總部承辦01\t倉儲_總部\n門市\tuser_b_01\t總部承辦\t門市_總部\n');
  assert.deepEqual(accounts, [
    { role: '總部承辦01（倉儲）', username: 'user_a_01', password: '', color: undefined },
    { role: '總部承辦', username: 'user_b_01', password: '', color: undefined },
  ]);
  assert.equal(skipped.length, 0);
});
test('貼上多筆：角色、帳號、密碼，可用逗號', () => {
  assert.deepEqual(parseRows('管理員,admin@x.com,p@ss\n檢視者，viewer').accounts, [
    { role: '管理員', username: 'admin@x.com', password: 'p@ss' },
    { role: '檢視者', username: 'viewer', password: '' },
  ]);
});

test('複製清單可以原樣貼回來，包含英文角色與含逗號、中文的密碼', () => {
  const accounts = [
    { role: 'Admin', username: 'admin', password: ' a,b c ', color: 'red' },
    { role: '南區（門市）', username: 'south', password: '密碼1', color: 'cyan' },
  ];
  assert.deepEqual(parseRows(formatRows(accounts, true)), { accounts, skipped: [] });
  const text = formatRows(accounts, false);
  assert.ok(!text.includes('a,b c') && !text.includes('密碼1'));
  assert.deepEqual(parseRows(text).accounts.map((a) => a.password), ['', '']);
});

test('沒有標題列時，密碼頭尾的空白也保留', () => {
  assert.equal(parseRows('管理員\tadmin\t pw ').accounts[0].password, ' pw ');
  assert.equal(parseRows('Admin\tadmin\t pw ').accounts[0].password, ' pw ');
});

const A = (id, username, password = 'pw') => ({ id, role: `角色${id}`, color: 'red', username, password });
const SITES = [
  { id: 's1', name: '甲站', loginUrl: 'https://a.example.com/login', formOrigin: 'https://sso.example.com', accounts: [A('a1', 'admin'), A('a2', 'editor')] },
  { id: 's2', name: '乙站', loginUrl: 'http://localhost:3000/', formOrigin: '', extra: 'CODE1', accounts: [A('b1', 'admin', ' 空白 ')] },
];
test('備份：包含密碼時，匯入空白環境可完整還原', () => {
  const { sites, stats } = mergeBackup([], JSON.parse(JSON.stringify(makeBackup(SITES, 'role', true))));
  assert.deepEqual(sites, SITES);
  assert.deepEqual(stats, { sites: 2, accounts: 3, updated: 0, missing: 0 });
});
test('備份：預設不含密碼；匯入時保留現有密碼、不刪除現有角色', () => {
  const backup = JSON.parse(JSON.stringify(makeBackup(SITES, 'site', false)));
  assert.ok(!JSON.stringify(backup).includes('pw') && !JSON.stringify(backup).includes('空白'));
  assert.equal(mergeBackup([], backup).stats.missing, 3);
  backup.sites[0].accounts[0].role = '改名';
  backup.sites[0].accounts.push({ role: '新人', username: 'newbie' });
  const current = structuredClone(SITES);
  current[0].accounts.push(A('a9', 'local-only'));
  const { sites, stats } = mergeBackup(current, backup);
  assert.deepEqual(sites[0].accounts.map((a) => `${a.username}/${a.role}/${a.password}`), ['admin/改名/pw', 'editor/角色a2/pw', 'local-only/角色a9/pw', 'newbie/新人/']);
  assert.deepEqual(stats, { sites: 0, accounts: 1, updated: 1, missing: 1 });
  assert.equal(sites[1].accounts[0].password, ' 空白 ');
});
test('備份：拒絕不是備份的檔案與不正確的網址，而且不動到現有資料', () => {
  assert.ok(mergeBackup(SITES, { sites: [] }).error);
  assert.ok(mergeBackup(SITES, { app: '分身登入', format: 99, sites: [] }).error);
  const bad = makeBackup(SITES, 'site', true);
  bad.sites[1].loginUrl = 'javascript:alert(1)';
  assert.ok(mergeBackup([], bad).error);
});
test('備份：代號撞到現有資料時改用新的，不會蓋掉別的角色', () => {
  const other = [{ id: 's1', name: '別的站', loginUrl: 'https://other.example.com/', formOrigin: '', accounts: [A('a1', 'someone')] }];
  const { sites } = mergeBackup(other, makeBackup(SITES, 'site', true));
  assert.equal(sites.length, 3);
  assert.equal(new Set(sites.map((s) => s.id)).size, 3);
  assert.equal(new Set(sites.flatMap((s) => s.accounts.map((a) => a.id))).size, 4);
  assert.equal(sites[0].accounts[0].username, 'someone');
});

test('備份：登入網址相同的多個網站不會被併成一個', () => {
  const twins = [
    { id: 't1', name: '後台', loginUrl: 'https://a.example.com/login', formOrigin: '', accounts: [A('x1', 'admin')] },
    { id: 't2', name: '後台（另一組）', loginUrl: 'https://a.example.com/login', formOrigin: '', accounts: [A('x2', 'admin', 'other')] },
  ];
  const backup = makeBackup(twins, 'site', true);
  assert.deepEqual(mergeBackup([], backup).sites, twins);
  assert.deepEqual(mergeBackup(twins, backup), { sites: twins, stats: { sites: 0, accounts: 0, updated: 0, missing: 0 } });
  // 換了電腦、代號不同也能靠名稱對上
  const renamed = twins.map((s, i) => ({ ...s, id: `n${i}` }));
  assert.equal(mergeBackup(renamed, backup).sites.length, 2);
});
