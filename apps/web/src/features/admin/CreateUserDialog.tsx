import { useState } from 'react';
import { displayName, loginName, newUser, temporaryPassword, type User } from '@hongbi/schema';
import { Button, DialogActionBar, Field, Input, ModalDialog, Select } from '@/components/ui/primitives';
import { api } from '@/lib/api';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { PasswordReceipt } from '../auth/TemporaryPassword';

function generatePassword() {
  let digits = '';
  while (digits.length < 8) {
    const [value] = crypto.getRandomValues(new Uint8Array(1));
    if (value < 250) digits += String(value % 10);
  }
  return digits;
}

export function CreateUserDialog({ users, close, created }: {
  users: User[]; close: () => void; created: (account: User) => void;
}) {
  const [role, setRole] = useState<User['role']>('teacher');
  const [name, setName] = useState('');
  const [login, setLogin] = useState('');
  const [password, setPassword] = useState('');
  const [receipt, setReceipt] = useState('');
  const [error, setError] = useState('');
  const [fields, setFields] = useState<{ username?: string; password?: string }>({});
  const lock = useSubmitLock();
  const student = role === 'student';
  const username = (login.trim() || (student ? name.trim() : '')).toLowerCase();
  const fullName = name.trim() || username;
  const existing = users.some(user => user.username === username);
  const duplicate = users.some(user => (user.displayName || user.username) === fullName);
  const conflict = existing || (student && duplicate && username === fullName.toLowerCase());

  async function create() {
    const errors: typeof fields = {};
    if (!loginName.safeParse(username).success) errors.username = '请输入中文姓名、学号或英文用户名';
    else if (conflict) errors.username = '已有账号或重名，请改用学号或追加数字区分';
    if (student && !displayName.safeParse(fullName).success) errors.username = '请填写有效姓名';
    const secret = student && !password ? generatePassword() : password;
    if (!(student ? temporaryPassword : newUser.shape.password).safeParse(secret).success) {
      errors.password = student ? '临时密码长度须为 8–256 位' : '初始密码长度须为 12–256 位';
    }
    setFields(errors);
    setError('');
    if (errors.username || errors.password) {
      document.getElementById(errors.username ? 'admin-new-username' : 'admin-new-password')?.focus();
      return;
    }
    try {
      const user = await api.createUser({ username, role, password: secret, ...(student && { displayName: fullName }) });
      created(user);
      if (student) {
        setPassword('');
        setReceipt(secret);
      } else close();
    } catch (err) { setError((err as Error).message); }
  }

  if (receipt) return <PasswordReceipt username={username} password={receipt} close={close} />;
  return (
    <ModalDialog open preventClose={lock.locked} onOpenChange={open => { if (!open && !lock.locked) close(); }}
      title="新建系统账号" footer={
        <DialogActionBar error={error}>
          <Button variant="secondary" disabled={lock.locked} onClick={close}>取消</Button>
          <Button type="submit" form="admin-create-user-form" loading={lock.locked}>创建账号</Button>
        </DialogActionBar>
      }>
      <form id="admin-create-user-form" className="space-y-3" onSubmit={event => {
        event.preventDefault();
        void lock.run(create);
      }}>
        <Field label="账号角色">
          <Select aria-label="账号角色" value={role} disabled={lock.locked} onChange={event => {
            setRole(event.target.value as User['role']);
            setFields({});
            setError('');
          }}>
            <option value="teacher">教师</option>
            <option value="student">学生</option>
            <option value="admin">管理员</option>
          </Select>
        </Field>
        {student && <Field id="admin-display-name" label="学生姓名">
          <Input value={name} disabled={lock.locked} maxLength={64} onChange={event => setName(event.target.value)} placeholder="留空使用用户名" />
        </Field>}
        <Field id="admin-new-username" label={student ? '用户名或学号' : '用户名'} required={!student} error={fields.username}>
          <Input value={login} disabled={lock.locked} autoFocus placeholder={student ? '留空使用姓名，学号保留前导零' : '中文姓名、学号或英文用户名'}
            onChange={event => { setLogin(event.target.value); setFields({ ...fields, username: undefined }); }} />
        </Field>
        {student && username && <p className="break-all text-sm" aria-live="polite">
          最终登录账号：<strong>{username}</strong>
          {!loginName.safeParse(username).success ? ' · 账号格式错误' : conflict ? ' · 已有账号或重名，请改用学号或追加数字区分' : duplicate ? ' · 重名，已使用独立账号' : ' · 新增'}
        </p>}
        <Field id="admin-new-password" label={student ? '临时初始密码（8–256 位）' : '初始密码（12–256 位）'}
          required={!student} error={fields.password}>
          <Input type="password" autoComplete="new-password" disabled={lock.locked} value={password}
            placeholder={student ? '留空自动生成 8 位数字，7 天有效' : undefined}
            onChange={event => { setPassword(event.target.value); setFields({ ...fields, password: undefined }); }} />
        </Field>
      </form>
    </ModalDialog>
  );
}
