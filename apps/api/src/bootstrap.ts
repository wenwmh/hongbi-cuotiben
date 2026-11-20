import type { Repositories } from '@hongbi/db';
import { Conflict } from '@hongbi/db';
import { hashPassword } from '@hongbi/grading-core';
import { newUser } from '@hongbi/schema';

export async function bootstrapAdmin(db: Repositories, username?: string, password?: string) {
  const active = async () => Boolean((await db.list('users', { role: 'admin', disabled: false })).length);
  if (await active()) return;
  if (!password) throw new Error('No active administrator: set BOOTSTRAP_ADMIN_PASSWORD on first startup');
  const u = newUser.safeParse({ username: username ?? 'admin', password });
  if (!u.success) throw new Error('Invalid bootstrap admin configuration');
  const passwordHash = await hashPassword(u.data.password);
  if (await active()) return;
  await db.insertUserIfAbsent({
    id: 'bootstrap-admin',
    username: u.data.username,
    passwordHash,
    role: 'admin',
    prefs: { locale: 'zh-CN' },
    disabled: false,
    createdAt: new Date().toISOString(),
  });
  if (!(await active()))
    throw new Conflict('Bootstrap administrator could not be created; recover it explicitly');
}
