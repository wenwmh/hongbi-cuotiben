import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useReducedMotion } from 'framer-motion';
import { api } from '@/lib/api';
import { parseIdParam, patchSearchParams } from '@/lib/urlState';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { useToast } from '@/app/providers';

export function useClassDirectory() {
  const queryClient = useQueryClient();
  const { push } = useToast();
  const reducedMotion = useReducedMotion();
  const [searchParams, setSearchParams] = useSearchParams();

  const urlClassId = parseIdParam(searchParams.get('classId'));

  const [localSelectedId, setLocalSelectedId] = useState<string | null>(urlClassId);
  const [knownCounts, setKnownCounts] = useState<Record<string, number>>({});

  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState('');
  const [createNameError, setCreateNameError] = useState<string>();
  const [createFormError, setCreateFormError] = useState<string>();
  const createLock = useSubmitLock();
  const classesQuery = useQuery({ queryKey: ['classes'], queryFn: api.listClasses });

  const classes = useMemo(() => classesQuery.data ?? [], [classesQuery.data]);

  const selectedId = useMemo(() => {
    if (urlClassId && classes.some((c) => c.id === urlClassId)) return urlClassId;
    if (localSelectedId && classes.some((c) => c.id === localSelectedId)) return localSelectedId;
    return classes[0]?.id ?? null;
  }, [urlClassId, localSelectedId, classes]);

  // 若 URL 携带了不存在的 classId，在班级列表加载完成后清理掉
  useEffect(() => {
    if (!classesQuery.isSuccess || !urlClassId) return;
    if (!classes.some((c) => c.id === urlClassId)) {
      patchSearchParams(setSearchParams, { classId: null, tab: null, assignmentId: null });
    }
  }, [classesQuery.isSuccess, urlClassId, classes, setSearchParams]);

  const studentsQuery = useQuery({
    queryKey: ['class', selectedId, 'students'],
    queryFn: () => api.listClassStudents(selectedId!),
    enabled: Boolean(selectedId),
  });

  useEffect(() => {
    if (selectedId && studentsQuery.isSuccess) {
      const count = studentsQuery.data.length;
      setKnownCounts((prev) => (prev[selectedId] === count ? prev : { ...prev, [selectedId]: count }));
    }
  }, [selectedId, studentsQuery.isSuccess, studentsQuery.data]);

  const createMutation = useMutation({
    mutationFn: (trimmedName: string) => api.createClass({ name: trimmedName }),
    onSuccess: (created) => {
      void queryClient.invalidateQueries({ queryKey: ['classes'] });
      setCreateOpen(false);
      setName('');
      setCreateNameError(undefined);
      setCreateFormError(undefined);
      setLocalSelectedId(created.id);
      patchSearchParams(setSearchParams, { classId: created.id, tab: null, assignmentId: null });
      push(`已创建班级「${created.name}」，班级码：${created.code}`, 'success');
    },
    onError: (err) => setCreateFormError((err as Error).message),
    onSettled: () => createLock.release(),
  });

  const handleSelectClass = (classId: string) => {
    setLocalSelectedId(classId);
    patchSearchParams(setSearchParams, { classId, tab: null, assignmentId: null });
  };

  const activeClass = classes.find((c) => c.id === selectedId) ?? null;
  const students = studentsQuery.data ?? [];

  return {
    reducedMotion, knownCounts, createOpen, setCreateOpen, name, setName, createNameError,
    setCreateNameError, createFormError, setCreateFormError, createLock, classesQuery, classes,
    selectedId, studentsQuery, createMutation, handleSelectClass, activeClass, students,
  };
}
