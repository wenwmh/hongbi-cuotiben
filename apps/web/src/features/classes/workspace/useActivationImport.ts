import { useLayoutEffect, useMemo, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { loginName, type User } from '@hongbi/schema';
import { api, type BulkAddClassStudentsResponse, type ClassStudentActivation } from '@/lib/api';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { useToast } from '@/app/providers';
import { usePageTimeout } from '../usePageTimeout';
import type { useClassDirectory } from './useClassDirectory';

export function useActivationImport({ directory }: {
  directory: ReturnType<typeof useClassDirectory>;
}) {
  const queryClient = useQueryClient();
  const { push } = useToast();
  const schedule = usePageTimeout();
  const { selectedId } = directory;
  const [importDraft, setImportDraft] = useState<{ classId: string; text: string } | null>(null);
  const studentsText = importDraft?.text ?? '';
  const [studentsFieldError, setStudentsFieldError] = useState<string>();
  const [addStudentsFormError, setAddStudentsFormError] = useState<string>();
  const [bulkImportResult, setBulkImportResult] = useState<{
    activations: ClassStudentActivation[];
    addedExisting: string[];
    alreadyInClass: string[];
    failed: Array<{ username: string; reason: string }>;
  } | null>(null);
  const [copiedActivationKey, setCopiedActivationKey] = useState<string | null>(null);
  const addStudentsLock = useSubmitLock();
  const parsedBatchStudents = useMemo(() => {
    const rawTokens = studentsText
      .split(/[\n,，、\s]+/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    const seen = new Set<string>();
    const valid: string[] = [];
    const duplicates: string[] = [];
    const invalid: string[] = [];
    for (const token of rawTokens) {
      if (!loginName.safeParse(token).success) {
        invalid.push(token);
      } else if (seen.has(token)) {
        duplicates.push(token);
      } else {
        seen.add(token);
        valid.push(token);
      }
    }
    return { valid, duplicates, invalid };
  }, [studentsText]);

  const addStudentsMutation = useMutation({
    mutationFn: ({ classId, usernames }: { classId: string; usernames: string[] }) =>
      api.addClassStudents(classId, { students: usernames.map((username) => ({ username })) }),
    onSuccess: (_, { classId }) => {
      void queryClient.invalidateQueries({ queryKey: ['class', classId, 'students'] });
      void queryClient.invalidateQueries({ queryKey: ['assignments'] });
      void queryClient.invalidateQueries({ queryKey: ['assignment'] });
    },
  });

  const { reset: resetImport } = addStudentsMutation;
  const { release: releaseImport } = addStudentsLock;
  useLayoutEffect(() => {
    // 切班时解绑本次提交的界面回调，旧请求仍按提交时的班级刷新名册。
    resetImport();
    releaseImport();
    setImportDraft(null);
    setBulkImportResult(null);
    setCopiedActivationKey(null);
  }, [selectedId, resetImport, releaseImport]);

  const showImportResult = (res: BulkAddClassStudentsResponse | User[], { classId }: { classId: string }) => {
    if (Array.isArray(res)) {
      setImportDraft(null);
      push(`已向班级花名册录入 ${res.length} 名学生`, 'success');
      return;
    }

    const hasStructuredBreakdown =
      res.activations !== undefined || res.addedExisting !== undefined ||
      res.alreadyInClass !== undefined || res.failed !== undefined;

    if (hasStructuredBreakdown) {
      const activations = res.activations ?? [];
      const addedExisting = res.addedExisting ?? [];
      const alreadyInClass = res.alreadyInClass ?? [];
      const failed = res.failed ?? [];
      setImportDraft({ classId, text: '' });
      setBulkImportResult({ activations, addedExisting, alreadyInClass, failed });
      const summaryParts: string[] = [];
      if (activations.length > 0) summaryParts.push(`新建待激活 ${activations.length} 人`);
      if (addedExisting.length > 0) summaryParts.push(`已有账号直接入班 ${addedExisting.length} 人`);
      if (alreadyInClass.length > 0) summaryParts.push(`已在班 ${alreadyInClass.length} 人`);
      if (failed.length > 0) summaryParts.push(`失败 ${failed.length} 人`);
      push(
        summaryParts.length > 0 ? `批量导入完成：${summaryParts.join('，')}` : '批量导入处理完成',
        failed.length > 0 && activations.length === 0 && addedExisting.length === 0 ? 'error' : 'success',
      );
      return;
    }

    const count = res.students?.length ?? 0;
    setImportDraft(null);
    push(`已向班级花名册录入 ${count} 名学生`, 'success');
  };
  const copyActivationText = async (key: string, text: string, successMsg: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedActivationKey(key);
      push(successMsg, 'success');
      schedule(() => setCopiedActivationKey((cur) => (cur === key ? null : cur)), 2000);
    } catch {
      push(`请手动复制：${text}`, 'info');
    }
  };

  return {
    importDraft, setImportDraft, studentsText, studentsFieldError, setStudentsFieldError,
    addStudentsFormError, setAddStudentsFormError, bulkImportResult, setBulkImportResult,
    copiedActivationKey, addStudentsLock, parsedBatchStudents, addStudentsMutation, releaseImport,
    showImportResult, copyActivationText,
  };
}
