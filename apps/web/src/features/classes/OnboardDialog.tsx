import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { ClassRoom } from '@hongbi/schema';
import { Button, buttonVariants, cn, DialogActionBar, Field, Input, ModalDialog, Textarea } from '@/components/ui/primitives';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { editableRoster, parseRoster, processRoster, readRoster, retryText, type RosterRow } from './onboarding';

const labels = {
  new: '新增', created: '成功', existing: '已有账号', duplicate: '重名冲突', invalid: '错误', reset: '已重置',
};

type Props = { classes: ClassRoom[]; active: ClassRoom };

export function OnboardButton(props: Props) {
  const [open, setOpen] = useState(false);
  return <>
    <Button size="sm" onClick={() => setOpen(true)}>批量开户</Button>
    {open && <OnboardDialog {...props} close={() => setOpen(false)} />}
  </>;
}

function OnboardDialog({ classes, active, close }: Props & { close: () => void }) {
  const cache = useQueryClient();
  const lock = useSubmitLock();
  const copyLock = useSubmitLock();
  const [roster, setRoster] = useState<string | string[][]>('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [preview, setPreview] = useState<RosterRow[]>([]);
  const [createdReceipts, setCreatedReceipts] = useState(() => new Map<string, RosterRow>());
  const [done, setDone] = useState(false);
  const [copyResult, setCopyResult] = useState<{ count: number; copied: boolean }>();
  const [filename, setFilename] = useState('');
  const receipts = Array.from(createdReceipts.values());
  const hasReceipts = receipts.length > 0;
  // Receipts only accumulate. A late clipboard result belongs to the set it copied.
  const currentCopy = copyResult?.count === receipts.length ? copyResult : undefined;
  const copyError = currentCopy?.copied === false ? '复制失败，请选中表格内容手动复制' : '';
  const pending = preview.filter(row => row.result.status === 'new');
  const summary = new Map<string, { name: string; success: number; failed: number }>();
  for (const row of [...receipts, ...preview]) {
    const key = row.classId || row.className;
    const group = summary.get(key) ?? { name: row.className, success: 0, failed: 0 };
    if (row.result.status === 'created') group.success++;
    else group.failed++;
    summary.set(key, group);
  }

  async function load(file: File) {
    setError('');
    setFilename('');
    setRoster('');
    try {
      setRoster(await readRoster(file));
      setFilename(file.name);
    } catch (err) {
      setError(err instanceof Error ? err.message : '读取文件失败，请重试');
    }
  }

  async function check() {
    setError('');
    try {
      const rows: RosterRow[] = [];
      for (const row of parseRoster(roster, classes, active, password)) {
        const created = createdReceipts.get(row.username);
        if (created && row.displayName === created.displayName && row.classId && row.classId === created.classId) continue;
        if (created && row.result.status === 'new') {
          row.result = {
            username: row.username, status: 'existing',
            reason: `本次已为「${created.displayName}」（${created.className}）创建此账号，请改用学号或追加数字区分`,
          };
        }
        rows.push(row);
      }
      if (!rows.length) {
        setError('名单中的账号本次均已创建，请查看成功回执');
        return;
      }
      setPreview(await processRoster(rows, true));
    } catch (err) { setError((err as Error).message); }
  }

  async function submit() {
    setError('');
    const results = await processRoster(preview, false);
    const next = new Map(createdReceipts);
    for (const row of results) {
      if (row.result.status === 'created' && !next.has(row.username)) next.set(row.username, row);
    }
    if (next.size > createdReceipts.size) setCreatedReceipts(next);
    setPreview(results.filter(row => row.result.status !== 'created'));
    setDone(true);
    setRoster('');
    setPassword('');
    setFilename('');
    for (const key of [['class'], ['classes'], ['assignments'], ['assignment'], ['admin', 'users'], ['admin', 'overview']]) {
      void cache.invalidateQueries({ queryKey: key });
    }
  }

  function edit() {
    if (done) setRoster(retryText(preview));
    setFilename('');
    setPreview([]);
    setError('');
    setDone(false);
  }

  async function copyCreated() {
    const lines = receipts.map(row =>
      [row.className, row.displayName, row.username, row.result.temporaryPassword].join('\t'));
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      setCopyResult({ count: receipts.length, copied: true });
    } catch {
      setCopyResult({ count: receipts.length, copied: false });
    }
  }

  const title = done ? '开户结果' : preview.length ? '开户预览' : '按班级批量开户';
  return (
    <ModalDialog open title={title} widthClass="max-w-3xl" preventClose={lock.locked || hasReceipts} onClose={close}
      description={hasReceipts ? '临时密码仅本次显示，7 天有效。重试时请为失败行重新指定或生成密码。完成分发后将清除所有回执。'
        : '仅创建学生账号。重名请改用学号或追加数字区分，已有账号将跳过。'}
      footer={<DialogActionBar error={[error, copyError].filter(Boolean).join('。')}>
        <Button variant="secondary" disabled={lock.locked} onClick={close}>{hasReceipts ? '完成分发' : done ? '关闭' : '取消'}</Button>
        {preview.length > 0 &&
          <Button variant={done && !hasReceipts ? 'primary' : 'secondary'} disabled={lock.locked} onClick={edit}>
            {done ? `仅重试失败行（${preview.length}）` : '返回修改'}
          </Button>}
        {hasReceipts &&
          <Button variant={done ? 'primary' : 'secondary'} loading={copyLock.locked} onClick={() => void copyLock.run(copyCreated)}>
            {currentCopy?.copied ? '已复制' : '复制成功账号及密码'}
          </Button>}
        {!done && (preview.length ?
          <Button variant="primary" disabled={!pending.length} loading={lock.locked} onClick={() => void lock.run(submit)}>
            确认开户（{pending.length}）
          </Button> :
          <Button variant="primary" loading={lock.locked} onClick={() => void lock.run(check)}>预览开户</Button>)}
      </DialogActionBar>}>
      {done && Array.from(summary, ([key, group]) =>
        <p key={key} className="mb-3 text-sm font-medium">{group.name} · 成功 {group.success} 人，失败 {group.failed} 人</p>)}
      {!done && !preview.length && (
        <div className="space-y-4 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor="roster-file" className={cn(
              buttonVariants({ variant: 'secondary' }),
              'relative focus-within:ring-2 focus-within:ring-[var(--accent-link)] max-sm:min-h-10',
              lock.locked && 'pointer-events-none opacity-45',
            )}>
              <input id="roster-file" type="file" accept=".xlsx,.csv" className="sr-only"
                aria-describedby="roster-file-hint" disabled={lock.locked} onChange={event => {
                  const file = event.target.files?.[0];
                  event.target.value = '';
                  if (file) void lock.run(() => load(file));
                }} />
              选择 Excel 或 CSV 文件
            </label>
            <span id="roster-file-hint" className="text-xs text-[var(--ink-secondary)]">
              支持 .xlsx、.csv，文件不超过 5 MB
            </span>
          </div>
          {filename ? <p className="break-all" role="status">{filename} 已读取。<Button variant="ghost" disabled={lock.locked} onClick={() => { setFilename(''); setRoster(''); }}>清除文件</Button></p> :
            <Field id="roster-text" label="粘贴花名册">
              <Textarea disabled={lock.locked} rows={6} value={editableRoster(roster)} onChange={event => setRoster(event.target.value)}
                placeholder={'姓名,学号,班级,初始密码\n李禾,00123\n林小禾'} />
            </Field>}
          <p className="text-xs leading-5 text-[var(--ink-secondary)]">
            按姓名、登录账号或学号、班级、初始密码排列，用逗号或制表符分隔。仅姓名必填，默认以姓名登录并加入「{active.name}」。
            班级可填名称或班级码，学号请设为文本。每批最多 200 人。
          </p>
          <Field id="roster-password" label="批次临时密码（可选，8–256 位）">
            <Input type="password" autoComplete="new-password" disabled={lock.locked} value={password}
              onChange={event => setPassword(event.target.value)} placeholder="默认逐人随机生成 8 位数字，逐行指定的密码优先" />
          </Field>
        </div>
      )}
      {preview.length > 0 && <RosterTable rows={preview} />}
      {hasReceipts && (
        <section className="mt-4 space-y-2">
          <h3 className="text-sm font-medium">成功回执（{receipts.length} 人）</h3>
          <RosterTable rows={receipts} showPasswords />
        </section>
      )}
    </ModalDialog>
  );
}

function RosterTable({ rows, showPasswords = false }: { rows: RosterRow[]; showPasswords?: boolean }) {
  return (
    <div className="max-h-[48vh] overflow-auto">
      <table className="w-full text-left text-sm">
        <thead className="sticky top-0 bg-[var(--bg-subtle)]"><tr>
          {!showPasswords && <th className="whitespace-nowrap p-2 font-medium">行</th>}
          {['姓名', '最终登录账号', '班级', '状态', ...(showPasswords ? ['临时密码'] : [])].map(title =>
            <th className="whitespace-nowrap p-2 font-medium" key={title}>{title}</th>)}
        </tr></thead>
        <tbody>{rows.map(row => (
          <tr key={showPasswords ? row.username : row.line} className="border-b border-[var(--border-default)]">
            {!showPasswords && <td className="p-2">{row.line}</td>}
            <td className="p-2 break-all">{row.displayName}</td>
            <td className="p-2 break-all font-mono-data">{row.username}</td>
            <td className="p-2">{row.className}</td>
            <td className="p-2">
              <strong className={['new', 'created'].includes(row.result.status) ? 'text-[var(--verdict-correct)]' : 'text-[var(--verdict-wrong)]'}>
                {labels[row.result.status]}
              </strong>
              {row.result.reason && <p className="text-xs">{row.result.reason}</p>}
            </td>
            {showPasswords && <td className="select-all whitespace-pre p-2 font-mono-data">{row.result.temporaryPassword}</td>}
          </tr>
        ))}</tbody>
      </table>
    </div>
  );
}
