// 多筆角色的匯入與匯出。每列一個角色，用 Tab 或逗號分欄。
// 有標題列時照標題對欄位；沒有標題列時，靠「純英數」認出帳號欄，可接受：
//   系統、帳號、姓名、…      → 角色＝姓名；姓名若以系統名開頭，改寫成「其餘（系統）」
//   角色、帳號、密碼（選填）
import { COLORS, COLOR_NAMES } from './store.js';

const ASCII = /^[\x21-\x7e]+$/;
const splitRaw = (line) => line.split(line.includes('\t') ? '\t' : /[,，]/);
const split = (line) => splitRaw(line).map((c) => c.trim());
const withSystem = (role, system) =>
  (system && role.startsWith(system) && role !== system ? `${role.slice(system.length)}（${system}）` : role);

function byHeader(header) {
  const col = (...names) => names.map((n) => header.indexOf(n)).find((i) => i >= 0) ?? -1;
  const at = { username: col('帳號'), role: col('姓名', '角色', '名稱'), system: col('系統'), password: col('密碼'), color: col('顏色') };
  if (at.username < 0 || at.role < 0) return null;
  return (cells, line) => {
    const get = (name) => cells[at[name]] ?? '';
    return {
      role: withSystem(get('role'), get('system')), username: get('username'), password: splitRaw(line)[at.password] ?? '', // 密碼保留原樣，頭尾空白也算
      color: COLORS.find((c) => COLOR_NAMES[c] === get('color')),
    };
  };
}

function byGuess(cells, line) {
  const raw = splitRaw(line); // 密碼保留原樣，頭尾空白也算
  // 三欄以上且前兩欄都是英數：角色名稱本身就是英文
  if (cells.length > 2 && ASCII.test(cells[0]) && ASCII.test(cells[1])) return { role: cells[0], username: cells[1], password: raw[2] };
  const at = cells.findIndex((c) => ASCII.test(c));
  if (at < 0) return null;
  const before = at > 0 ? cells[at - 1] : '';
  const after = cells[at + 1] ?? '';
  const named = after && !ASCII.test(after);
  return { role: named ? withSystem(after, before) : before, username: cells[at], password: named ? '' : raw[at + 1] ?? '' };
}

export function parseRows(text) {
  const accounts = [], skipped = [];
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  const read = lines.length ? byHeader(split(lines[0])) : null;
  for (const line of read ? lines.slice(1) : lines) {
    const row = (read ?? byGuess)(split(line), line);
    if (!row?.username || (!read && !row.role)) skipped.push(line.trim());
    else accounts.push(row);
  }
  return { accounts, skipped };
}

// 匯出成可以直接貼回來、也能貼進試算表的格式
export function formatRows(accounts, withPassword) {
  const rows = accounts.map((a) => [a.role, a.username, ...(withPassword ? [a.password] : []), COLOR_NAMES[a.color]]);
  return [['角色', '帳號', ...(withPassword ? ['密碼'] : []), '顏色'], ...rows].map((r) => r.join('\t')).join('\n');
}
