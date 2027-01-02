import type { User } from '@hongbi/schema';
import type { QueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { addRosterNames } from '@/lib/internalGradingApi';

export async function ensureRosterStudentsByName(
  classId: string,
  rawNames: string[],
  queryClient: QueryClient,
): Promise<{ idByName: Map<string, User>; errorByName: Map<string, string>; roster: User[] }> {
  const uniqueNames = [...new Set(rawNames.map((n) => n.trim()).filter(Boolean))];
  const idByName = new Map<string, User>();
  const errorByName = new Map<string, string>();
  if (uniqueNames.length === 0) {
    const cached = queryClient.getQueryData<User[]>(['class', classId, 'students']) ?? [];
    return { idByName, errorByName, roster: cached };
  }

  const results = await addRosterNames(classId, uniqueNames);
  const roster = await api.listClassStudents(classId);
  queryClient.setQueryData(['class', classId, 'students'], roster);
  void queryClient.invalidateQueries({ queryKey: ['classes'] });

  const findStudent = (name: string) => {
    const key = name.trim().toLowerCase();
    return roster.find(
      (s) => s.displayName?.trim().toLowerCase() === key || s.username.trim().toLowerCase() === key,
    );
  };

  uniqueNames.forEach((name, idx) => {
    const row = results[idx];
    const match = findStudent(name);
    if (match) idByName.set(name.toLowerCase(), match);
    else if (row?.status !== 'created') errorByName.set(name.toLowerCase(), row?.reason || '未能录入本班花名册');
    else errorByName.set(name.toLowerCase(), '已录入但未读取到学生 ID，请刷新后重试');
  });

  return { idByName, errorByName, roster };
}
