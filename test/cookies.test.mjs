import test from 'node:test';
import assert from 'node:assert/strict';
import { applyCookie, buildScopes, cookiesFor, parseSetCookie, toHeader } from '../extension/lib/cookies.js';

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
