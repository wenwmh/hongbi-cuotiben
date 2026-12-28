import { expect, it } from 'vitest';
import { Workbook, type Worksheet } from 'exceljs';
import { matchRosterStudent } from '@/lib/classAnswerImportRoster';
import { parseRoster, readRoster, retryText } from './onboarding';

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

it('trims row and batch passwords and falls back for whitespace-only cells', () => {
  const text = '李禾, 00123, 一班, 12345678 \n周安, 00719, 一班,   ';
  const rows = parseRoster(text, [active], active, ' 01234567 ');
  expect(rows.map(row => row.password)).toEqual(['12345678', '01234567']);
  expect(parseRoster('李禾\t00123\t一班\t  ', [active], active, '  ')[0].password).toBeUndefined();
});

async function spreadsheet(fill: (sheet: Worksheet) => void) {
  const book = new Workbook();
  const sheet = book.addWorksheet('一班');
  fill(sheet);
  const buffer = await book.xlsx.writeBuffer();
  const file = new File([], '一班.xlsx');
  return Object.assign(file, { arrayBuffer: async () => buffer });
}

it('reads WPS zero padding and ignores empty styled rows and columns without shifting sparse cells', async () => {
  const file = await spreadsheet(sheet => {
    sheet.addRow(['姓名', '学号', '班级', '初始密码']);
    sheet.addRow(['李禾', 719, null, 123456]);
    sheet.getCell('B2').numFmt = '000000;@';
    sheet.getCell('D2').numFmt = '00000000_ ';
    sheet.getCell('E2').font = { bold: true };
    sheet.getCell('B300').numFmt = '000000';
    sheet.getCell('E301').value = '  ';
  });
  const input = await readRoster(file);
  const rows = parseRoster(input, [active], active, '');
  expect(rows).toMatchObject([{ displayName: '李禾', username: '000719', classId: 'one', password: '00123456', result: { status: 'new' } }]);
  expect(parseRoster(input, [active], active, '')).toEqual(rows);
});

it('keeps an embedded Excel tab within its cell and reports only the invalid row', async () => {
  const file = await spreadsheet(sheet => {
    sheet.addRow(['姓名', '学号', '班级']);
    sheet.addRow(['李\t禾', '00123', '一班']);
    sheet.addRow(['周安', '00719', '二班']);
  });
  const rows = parseRoster(await readRoster(file), [active, other], active, '');
  const retry = parseRoster(retryText(rows), [active, other], active, '');
  expect(retry.map(row => row.username)).toEqual(['00123', '00719']);
  expect(rows).toMatchObject([
    { displayName: '李\t禾', username: '00123', classId: 'one', result: { status: 'invalid' } },
    { displayName: '周安', username: '00719', classId: 'two', result: { status: 'new' } },
  ]);
});

it('rejects negative numeric IDs, content beyond column D and excess nonempty rows', async () => {
  const negative = await spreadsheet(sheet => {
    sheet.addRow(['李禾', -719]);
    sheet.getCell('B1').numFmt = '000000;@';
  });
  await expect(readRoster(negative)).rejects.toThrow('不能为负数');
  const extra = await spreadsheet(sheet => { sheet.getCell('F2').value = '多余'; });
  await expect(readRoster(extra)).rejects.toThrow('最多 4 列');
  const tooMany = await spreadsheet(sheet => {
    sheet.addRow(['姓名']);
    for (let i = 0; i < 201; i++) sheet.addRow(['李禾']);
  });
  await expect(readRoster(tooMany)).rejects.toThrow('最多 200 条');
});

it('matches names in decorated filenames without treating short numbers as student IDs', () => {
  const number = { id: '1', username: '1', displayName: '李禾' };
  const student = { id: '2', username: '000719', displayName: '张三' };
  const roster = [number, student];
  expect(matchRosterStudent('月考1_张三.pdf', roster)).toMatchObject({ kind: 'unique', student });
  expect(matchRosterStudent('月考1_张三.pdf', [number]).kind).toBe('none');
  expect(matchRosterStudent('1.pdf', roster)).toMatchObject({ kind: 'unique', student: number });
  expect(matchRosterStudent('月考_000719.pdf', roster)).toMatchObject({ kind: 'unique', student });
  expect(matchRosterStudent('张山.pdf', roster)).toMatchObject({ kind: 'confirm', reason: 'fuzzy', candidates: [student] });
  const namesake = { id: '3', username: '000720', displayName: '张三' };
  expect(matchRosterStudent('月考1_张三.pdf', [...roster, namesake])).toMatchObject({
    kind: 'confirm', reason: 'ambiguous', candidates: [student, namesake],
  });
});
