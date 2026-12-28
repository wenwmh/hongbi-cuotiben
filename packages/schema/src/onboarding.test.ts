import { expect, it } from 'vitest';
import { adminUserCreate, login, onboardRequest, passwordPatch, registerStudentInput } from './index.js';

it('uses the same login names across account creation, imports and sign in', () => {
  for (const username of ['李禾', '林小禾', '李禾2', '000007', 'A07', 'old.user_1']) {
    const credentials = { username, password: 'StrongPassword178' };
    const normalized = username.toLowerCase();
    expect(login.parse(credentials).username).toBe(normalized);
    expect(registerStudentInput.parse(credentials).username).toBe(normalized);
    expect(adminUserCreate.parse({ ...credentials, role: 'student' }).username).toBe(normalized);
    const batch = onboardRequest.parse({ preview: true, students: [{ ...credentials, displayName: '李禾' }] });
    expect(batch.students[0].username).toBe(normalized);
  }
  for (const username of ['李', 'ab', 'bad!', '李 禾', '学'.repeat(65)]) {
    expect(login.safeParse({ username, password: '01234567' }).success).toBe(false);
  }
});

it('accepts 8 digits only as a temporary student password', () => {
  const input = { username: '00178', password: '01234567' };
  expect(adminUserCreate.safeParse({ ...input, role: 'student' }).success).toBe(true);
  for (const role of ['teacher', 'admin']) expect(adminUserCreate.safeParse({ ...input, role }).success).toBe(false);
  expect(passwordPatch.safeParse({ oldPassword: input.password, newPassword: input.password }).success).toBe(false);
  expect(onboardRequest.safeParse({ preview: false, students: [{ ...input, displayName: '林禾', role: 'admin' }] }).success).toBe(false);
});
