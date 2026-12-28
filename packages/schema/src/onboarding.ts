import { z } from 'zod';

export const loginName = z.string().trim().toLowerCase().regex(
  /^([a-z0-9_.-]{3,64}|[0-9]{1,64}|[a-z][0-9]|[0-9][a-z]|[㐀-䶿一-鿿𠀀-𪛟0-9]{2,64})$/u,
  '请输入中文姓名、学号或英文用户名',
);

const printable = (v: string) => !/[\x00-\x1f\x7f]/.test(v);
export const displayName = z.string().trim().min(1).max(64).refine(printable);
export const temporaryPassword = z.string().min(8).max(256).refine(printable).refine(v => !!v.trim());
export const onboardStudent = z.strictObject({
  displayName,
  username: loginName.optional(),
  password: temporaryPassword.optional(),
});
export const onboardRequest = z.strictObject({
  preview: z.boolean(),
  students: z.array(onboardStudent).min(1).max(200),
});
export const onboardResult = z.object({
  username: z.string(),
  status: z.enum(['new', 'invalid', 'existing', 'duplicate', 'created', 'reset']),
  reason: z.string().optional(),
  temporaryPassword: temporaryPassword.optional(),
  expiresAt: z.string().optional(),
});
export const temporaryReset = z.strictObject({ classId: z.string().optional(), password: temporaryPassword.optional() });
export type OnboardStudent = z.output<typeof onboardStudent>;
export type OnboardResult = z.output<typeof onboardResult>;

export const passwordPatch = z.strictObject({
  oldPassword: z.string().min(1).max(256),
  newPassword: z.string().min(12).max(256),
});
export const login = z.strictObject({ username: loginName, password: z.string().min(1).max(256) });
export const newUser = login.extend({ password: z.string().min(12).max(256) });
export const adminUserCreate = z.discriminatedUnion('role', [
  newUser.extend({ role: z.enum(['admin', 'teacher']) }),
  onboardStudent.extend({ username: loginName, displayName: displayName.optional(), password: temporaryPassword, role: z.literal('student') }),
]);
