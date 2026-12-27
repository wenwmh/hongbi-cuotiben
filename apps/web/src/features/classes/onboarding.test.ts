import { expect, it } from 'vitest';
import { matchRosterStudent } from '@/lib/classAnswerImportRoster';
import { parseRoster, retryText } from './onboarding';

const active = { id: 'one', name: '一班', code: '000001', createdAt: '', ownerId: 'teacher' };
const other = { ...active, id: 'two', name: '二班', code: '000002' };

it('parses reordered CSV fields as text and strips credentials from retry input', () => {
  const text = '\uFEFF姓名,班级,学号,初始密码\r\n李禾,一班,00123,01234567\r\n李禾,000002,A023,\r\n林禾,三班,0001,45678901';
  const rows = parseRoster(text, [active, other], active, '12345678');
  expect(rows.map(row => [row.classId, row.username, row.result.status])).toEqual([
    ['one', '00123', 'new'], ['two', 'a023', 'new'], [undefined, '0001', 'invalid'],
  ]);
  expect(rows[0].password).toBe('01234567');
  expect(rows[1].password).toBe('12345678');
  expect(retryText(rows)).not.toMatch(/01234567|12345678|45678901/);
});

it('blocks ambiguous logins across classes and leaves same-name answers for manual confirmation', () => {
  const rows = parseRoster('林禾\t\t一班\n林禾\t\t二班\n周安\t00012\t二班\tweak', [active, other], active, '');
  expect(rows.map(row => row.result.status)).toEqual(['duplicate', 'duplicate', 'invalid']);
  const roster = ['1', '2'].map(id => ({ id, displayName: '林禾', username: '000' + id }));
  expect(matchRosterStudent('林禾', roster).kind).toBe('confirm');
  expect(matchRosterStudent('0001', roster).kind).toBe('unique');
});
