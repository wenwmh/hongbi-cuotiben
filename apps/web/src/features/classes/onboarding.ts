import Papa from 'papaparse';
import type { Cell } from 'exceljs';
import { loginName, onboardStudent, type ClassRoom, type OnboardResult } from '@hongbi/schema';
import { requestJson } from '@/lib/api';

export interface RosterRow {
  line: number;
  displayName: string;
  username: string;
  className: string;
  classId?: string;
  classCode?: string;
  password?: string;
  result: OnboardResult;
}

function excelValue(cell: Cell): string {
  const value = cell.value;
  if (value == null) return '';
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || String(value).length > 15) throw new Error('请将长学号或密码设置为文本后再导入');
    return /^0{1,64}$/.test(cell.numFmt) ? String(value).padStart(cell.numFmt.length, '0') : String(value);
  }
  if (typeof value === 'string' || (value && typeof value === 'object' && 'richText' in value)) return cell.text;
  throw new Error('请将公式、日期等单元格转为文本后再导入');
}

export async function readRoster(file: File) {
  if (file.size > 5 * 1024 * 1024) throw new Error('文件大小须在 5 MB 以内');
  if (/\.csv$/i.test(file.name)) return file.text();
  if (!/\.xlsx$/i.test(file.name)) throw new Error('请选择 .xlsx 或 .csv 文件');
  const { Workbook } = await import('exceljs');
  const book = new Workbook();
  await book.xlsx.load(await file.arrayBuffer());
  const sheet = book.worksheets[0];
  if (!sheet || sheet.rowCount > 201 || sheet.columnCount > 4) throw new Error('首张工作表最多 4 列、200 条学生记录及表头');
  const lines: string[][] = [];
  sheet.eachRow(row => {
    lines.push(Array.from({ length: sheet.columnCount }, (_, index) => excelValue(row.getCell(index + 1))));
  });
  return Papa.unparse(lines);
}

const headings = [
  ['姓名', '学生姓名', 'displayName'],
  ['登录账号或学号', '登录账号', '学号', '用户名', '账号', '登录账号/学号', 'username'],
  ['班级', '班级名称', '班级码', 'class'],
  ['初始密码', '临时密码', '密码', 'password'],
];

export function parseRoster(text: string, classes: ClassRoom[], active: ClassRoom, common: string): RosterRow[] {
  const parsed = Papa.parse<string[]>(text.replace(/^\uFEFF/, ''), {
    delimiter: text.includes('\t') ? '\t' : ',',
    skipEmptyLines: 'greedy',
  });
  if (parsed.errors.length) throw new Error('请检查分隔符和引号，支持逗号或制表符分隔');
  const lines = parsed.data;
  const first = lines[0]?.map(value => value.trim()) ?? [];
  const header = first.some(value => headings[0].includes(value));
  const columns = header ? first.map(label => headings.findIndex(group => group.includes(label))) : [0, 1, 2, 3];
  if (header) {
    if (columns.includes(-1) || new Set(columns).size !== columns.length) throw new Error('请检查表头，避免多余或重复列');
    lines.shift();
  }
  if (!lines.length || lines.length > 200) throw new Error('每批须有 1–200 条学生记录');
  const logins = new Map<string, number>();
  const names = new Map<string, number>();
  const rows: RosterRow[] = lines.map((line, index) => {
    const field = (position: number) => line[columns.indexOf(position)] ?? '';
    const displayName = field(0).trim();
    const username = (field(1).trim() || displayName).toLowerCase();
    const password = field(3) || common || undefined;
    const requested = field(2).trim();
    const matches = requested ? classes.filter(c => c.name === requested || c.code === requested) : [active];
    const cls = matches.length === 1 ? matches[0] : undefined;
    let reason = '';
    if (line.length > columns.length) reason = '列数过多';
    else if (!cls) reason = matches.length ? '班级重名，请使用班级码' : '班级不存在或无权限';
    else if (!loginName.safeParse(username).success) reason = '登录账号格式错误';
    else if (!onboardStudent.safeParse({ displayName, username, password }).success) reason = '请检查姓名及临时密码（8–256 位）';
    logins.set(username, (logins.get(username) ?? 0) + 1);
    names.set(displayName, (names.get(displayName) ?? 0) + 1);
    return {
      line: index + (header ? 2 : 1), displayName, username, password,
      className: cls?.name || requested, classId: cls?.id, classCode: cls?.code,
      result: { username, status: reason ? 'invalid' : 'new', reason },
    };
  });
  for (const row of rows) {
    if (row.result.status !== 'new') continue;
    const duplicate = names.get(row.displayName)! > 1;
    if (logins.get(row.username)! > 1 || (duplicate && row.username === row.displayName.toLowerCase())) {
      row.result = { username: row.username, status: 'duplicate', reason: '请改用学号或追加数字区分' };
    } else if (duplicate) row.result.reason = '重名，已使用独立登录账号';
  }
  return rows;
}

export async function processRoster(input: RosterRow[], preview: boolean) {
  const rows = input.map(row => ({ ...row }));
  const groups = new Map<string, RosterRow[]>();
  for (const row of rows) {
    if (row.result.status !== 'new' || !row.classId) continue;
    const group = groups.get(row.classId) ?? [];
    group.push(row);
    groups.set(row.classId, group);
  }
  for (const [id, group] of groups) {
    const students = group.map(({ username, displayName, password }) => ({
      username, displayName, password: preview ? undefined : password,
    }));
    try {
      const results = await requestJson<OnboardResult[]>(`/classes/${encodeURIComponent(id)}/students/onboard`, {
        method: 'POST', body: JSON.stringify({ preview, students }),
      });
      group.forEach((row, index) => {
        const result = results[index];
        row.result = { ...result, reason: result.reason || row.result.reason };
      });
    } catch {
      for (const row of group) row.result = { username: row.username, status: 'invalid', reason: '请求失败，请核对权限或稍后重试' };
    }
  }
  return rows.map(row => ({ ...row, password: preview && row.result.status === 'new' ? row.password : undefined }));
}

export function retryText(rows: RosterRow[]) {
  return Papa.unparse(rows.map(row => [row.displayName, row.username, row.classCode || row.className]));
}
