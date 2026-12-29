import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { ClassRoom } from '@hongbi/schema';
import { api } from '@/lib/api';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { useToast } from '@/app/providers';
import { usePageTimeout } from '../usePageTimeout';

export function useClassInvite() {
  const queryClient = useQueryClient();
  const { push } = useToast();
  const schedule = usePageTimeout();
  const [copiedCode, setCopiedCode] = useState<string | null>(null);
  const [copiedLinkCode, setCopiedLinkCode] = useState<string | null>(null);
  const [refreshCodeOpen, setRefreshCodeOpen] = useState(false);
  const [refreshCodeError, setRefreshCodeError] = useState<string | null>(null);
  const refreshCodeLock = useSubmitLock();
  const refreshClassCodeMutation = useMutation({
    mutationFn: (classId: string) => api.refreshClassCode(classId),
    onSuccess: (res, classId) => {
      const nextCode = res.joinCode || res.class?.code;
      if (nextCode) {
        queryClient.setQueryData<ClassRoom[]>(['classes'], (prev) =>
          prev
            ? prev.map((c) =>
                c.id === classId ? { ...(res.class ?? c), code: nextCode } : c,
              )
            : prev,
        );
      }
      void queryClient.invalidateQueries({ queryKey: ['classes'] });
      setCopiedCode(null);
      setCopiedLinkCode(null);
      setRefreshCodeOpen(false);
      setRefreshCodeError(null);
      push(`班级码已刷新为 ${nextCode ?? ''}，旧班级码与旧注册链接已失效`, 'success');
    },
    onError: (err) => setRefreshCodeError((err as Error).message),
    onSettled: () => refreshCodeLock.release(),
  });

  const copyCode = async (code: string) => {
    try {
      await navigator.clipboard.writeText(code);
      setCopiedCode(code);
      push(`已复制班级码 ${code}`, 'success');
      schedule(() => setCopiedCode((cur) => (cur === code ? null : cur)), 2000);
    } catch {
      push(`请手动复制班级码：${code}`, 'info');
    }
  };

  const copyRegisterLink = async (code: string) => {
    const inviteUrl = `${window.location.origin}/join?code=${encodeURIComponent(code)}`;
    try {
      await navigator.clipboard.writeText(inviteUrl);
      setCopiedLinkCode(code);
      push('已复制班级邀请链接，新生注册与老生加入均可使用', 'success');
      schedule(() => setCopiedLinkCode((cur) => (cur === code ? null : cur)), 2000);
    } catch {
      push(`请手动复制班级邀请链接：${inviteUrl}`, 'info');
    }
  };

  return {
    copiedCode, copiedLinkCode, refreshCodeOpen, setRefreshCodeOpen, refreshCodeError,
    setRefreshCodeError, refreshCodeLock, refreshClassCodeMutation, copyCode, copyRegisterLink,
  };
}
