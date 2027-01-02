import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { User } from '@hongbi/schema';
import { mergeClassStudent, upgradeRosterStudent } from '@/lib/internalGradingApi';
import { Button, DialogActionBar, Field, Input, ModalDialog, Select } from '@/components/ui/primitives';
import { useToast } from '@/app/providers';

export function UpgradeAccountDialog({
  classId,
  student,
  onClose,
}: {
  classId: string;
  student: User;
  onClose: () => void;
}) {
  const client = useQueryClient();
  const { push } = useToast();
  const displayName = student.displayName || student.username;
  const [username, setUsername] = useState(displayName);
  const [password, setPassword] = useState('');
  const [receiptPassword, setReceiptPassword] = useState<string | null>(null);
  const [error, setError] = useState<string>();

  const upgrade = useMutation({
    mutationFn: () =>
      upgradeRosterStudent(classId, {
        displayName,
        username: username.trim(),
        password: password.trim() || undefined,
      }),
    onSuccess: async (rows) => {
      const row = rows[0];
      if (!row || (row.status !== 'created' && row.status !== 'reset')) {
        setError(row?.reason || '开通登录账号失败，请更换学号或登录名重试');
        return;
      }
      await Promise.all([
        client.invalidateQueries({ queryKey: ['class', classId, 'students'] }),
        client.invalidateQueries({ queryKey: ['classes'] }),
        client.invalidateQueries({ queryKey: ['admin', 'users'] }),
      ]);
      if (row.temporaryPassword) {
        setReceiptPassword(row.temporaryPassword);
      } else {
        push(`已为「${displayName}」开通登录账号`, 'success');
        onClose();
      }
    },
    onError: (err) => setError((err as Error).message),
  });

  return (
    <ModalDialog
      open
      preventClose={upgrade.isPending}
      onOpenChange={(open) => { if (!open && !upgrade.isPending) onClose(); }}
      title={`开通登录账号 · ${displayName}`}
      description="原地升级为正式登录账号，保留原有答卷与错题记录。"
      widthClass="max-w-md"
      footer={
        <DialogActionBar error={error}>
          <Button variant="secondary" disabled={upgrade.isPending} onClick={onClose}>
            {receiptPassword ? '完成' : '取消'}
          </Button>
          {!receiptPassword && (
            <Button
              variant="primary"
              loading={upgrade.isPending}
              disabled={!username.trim() || (password.trim().length > 0 && password.trim().length < 8)}
              onClick={() => { setError(undefined); upgrade.mutate(); }}
            >
              确认开通
            </Button>
          )}
        </DialogActionBar>
      }
    >
      {receiptPassword ? (
        <div className="space-y-2 rounded-[6px] border border-[var(--verdict-correct-border)] bg-[var(--verdict-correct-tint)] p-3 text-sm">
          <p className="font-medium text-[var(--ink-primary)]">账号已开通，请及时转交学生</p>
          <p className="font-mono-data">登录名：{username.trim()}</p>
          <p className="select-all font-mono-data">临时密码：{receiptPassword}</p>
        </div>
      ) : (
        <div className="space-y-3">
          <Field label="登录名或学号" required>
            <Input value={username} onChange={(e) => setUsername(e.target.value)} disabled={upgrade.isPending} />
          </Field>
          <Field label="临时密码（留空则自动生成 8 位）">
            <Input
              type="password"
              autoComplete="new-password"
              placeholder="8–256 位，留空自动生成"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              disabled={upgrade.isPending}
            />
          </Field>
        </div>
      )}
    </ModalDialog>
  );
}

export function MergeStudentDialog({
  classId,
  source,
  targets,
  onClose,
}: {
  classId: string;
  source: User;
  targets: User[];
  onClose: () => void;
}) {
  const client = useQueryClient();
  const { push } = useToast();
  const [targetId, setTargetId] = useState(targets[0]?.id ?? '');
  const [error, setError] = useState<string>();

  const merge = useMutation({
    mutationFn: () => mergeClassStudent(classId, source.id, targetId),
    onSuccess: async (res) => {
      await Promise.all([
        client.invalidateQueries({ queryKey: ['class', classId, 'students'] }),
        client.invalidateQueries({ queryKey: ['class-student-mistakes', classId] }),
        client.invalidateQueries({ queryKey: ['batches'] }),
        client.invalidateQueries({ queryKey: ['batch'] }),
        client.invalidateQueries({ queryKey: ['assignments'] }),
        client.invalidateQueries({ queryKey: ['assignment'] }),
      ]);
      push(
        `档案已合并：迁移 ${res.mergedSubmissions} 份答卷、${res.mergedMistakes} 条错题`,
        'success',
      );
      onClose();
    },
    onError: (err) => setError((err as Error).message),
  });

  return (
    <ModalDialog
      open
      preventClose={merge.isPending}
      onOpenChange={(open) => { if (!open && !merge.isPending) onClose(); }}
      title={`合并档案 · ${source.displayName || source.username}`}
      description="将当前临时档案下的答卷与错题合并到目标学生账号下，合并后源档案将被移除。"
      widthClass="max-w-md"
      footer={
        <DialogActionBar error={error}>
          <Button variant="secondary" disabled={merge.isPending} onClick={onClose}>取消</Button>
          <Button
            variant="primary"
            loading={merge.isPending}
            disabled={!targetId}
            onClick={() => { setError(undefined); merge.mutate(); }}
          >
            确认合并档案
          </Button>
        </DialogActionBar>
      }
    >
      <Field label="目标学生账号" required>
        <Select value={targetId} onChange={(e) => setTargetId(e.target.value)} disabled={merge.isPending}>
          {targets.map((t) => (
            <option key={t.id} value={t.id}>
              {t.displayName && t.displayName !== t.username ? `${t.displayName}（${t.username}）` : t.username}
            </option>
          ))}
        </Select>
      </Field>
    </ModalDialog>
  );
}
