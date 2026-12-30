import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { User } from '@hongbi/schema';
import { assignmentsApi } from '@/lib/assignmentsApi';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { useToast } from '@/app/providers';
import { useRosterBulkRemoval } from '../useRosterBulkRemoval';
import type { useClassDirectory } from './useClassDirectory';
import type { useStudentProfile } from './useStudentProfile';

export function useClassRoster({ directory, profile }: {
  directory: ReturnType<typeof useClassDirectory>;
  profile: ReturnType<typeof useStudentProfile>;
}) {
  const queryClient = useQueryClient();
  const { push } = useToast();
  const { selectedId, activeClass, students } = directory;
  const { profileStudent, setProfileStudent, setPrintMode } = profile;
  const location = useLocation();
  const [studentSearch, setStudentSearch] = useState('');

  // 移出班级学生确认框（单人保留 + 锁定目标班级 + 焦点恢复）
  const [removingStudent, setRemovingStudent] = useState<{
    classId: string;
    className: string;
    student: User;
  } | null>(null);
  const [removeStudentError, setRemoveStudentError] = useState<string | null>(null);
  const removeStudentLock = useSubmitLock();
  const removeStudentTriggerRef = useRef<HTMLButtonElement | null>(null);
  // 切换班级或路由变化时立即清空名册搜索词、关闭单人移出弹窗与旧班级学生档案抽屉，彻底杜绝跨班误操作
  useEffect(() => {
    setStudentSearch('');
    setProfileStudent(null);
    setPrintMode(false);
    setRemovingStudent(null);
    setRemoveStudentError(null);
    removeStudentTriggerRef.current = null;
  }, [selectedId, location.search]);

  const removeStudentMutation = useMutation({
    mutationFn: (target: { classId: string; className: string; student: User }) =>
      assignmentsApi.removeClassStudent(target.classId, target.student.id),
    onSuccess: (_data, target) => {
      void queryClient.invalidateQueries({ queryKey: ['class', target.classId, 'students'] });
      void queryClient.invalidateQueries({
        queryKey: ['class-student-mistakes', target.classId, target.student.id],
      });
      void queryClient.invalidateQueries({ queryKey: ['assignments'] });
      void queryClient.invalidateQueries({ queryKey: ['assignment'] });
      if (profileStudent?.id === target.student.id) {
        setProfileStudent(null);
        setPrintMode(false);
      }
      setRemovingStudent(null);
      setRemoveStudentError(null);
      push(`已将「${target.student.displayName || target.student.username}」移出「${target.className}」`, 'success');
    },
    onError: (err) => setRemoveStudentError((err as Error).message),
    onSettled: () => removeStudentLock.release(),
  });

  const filteredStudents = useMemo(() => {
    const q = studentSearch.trim().toLowerCase();
    if (!q) return students;
    return students.filter((s) => s.username.toLowerCase().includes(q) || s.displayName?.toLowerCase().includes(q));
  }, [students, studentSearch]);

  const handleBulkStudentRemoved = useCallback((studentId: string) => {
    setProfileStudent((cur) => {
      if (cur?.id === studentId) {
        setPrintMode(false);
        return null;
      }
      return cur;
    });
  }, []);

  const rosterBulk = useRosterBulkRemoval({
    classId: activeClass?.id ?? null,
    className: activeClass?.name ?? '',
    visibleStudents: filteredStudents,
    filterKey: studentSearch.trim(),
    onStudentRemoved: handleBulkStudentRemoved,
  });

  return {
    studentSearch, setStudentSearch, removingStudent, setRemovingStudent, removeStudentError,
    setRemoveStudentError, removeStudentLock, removeStudentTriggerRef, removeStudentMutation,
    filteredStudents, rosterBulk,
  };
}
