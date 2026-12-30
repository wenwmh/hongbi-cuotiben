import { newRequestId } from '@/lib/requestId';
import { useEffect } from 'react';
import { validateIncomingFiles } from '@/lib/files';
import { parseIdParam, patchSearchParams } from '@/lib/urlState';
import { type CreateMode } from './createMode';
import type { useDeskContext } from './useDeskContext';
import type { useCreationDraft } from './useCreationDraft';
import type { useGradingOptions } from './useGradingOptions';

export function useCreationEntry(
  route: ReturnType<typeof useDeskContext>,
  form: ReturnType<typeof useCreationDraft>,
  options: ReturnType<typeof useGradingOptions>,
) {
  const { searchParams, setSearchParams, filterClassId, modeFilter, push, papersQuery } = route;
  const {
    setCreateOpen, createMode, setCreateMode, setCreateAdvancedOpen, createBatchPendingRef,
    setCreateTitleError, setCreateFormError, setTitle, classId, setClassId, setPaperId, providerId,
    setProviderId, promptTemplateOverride, setPromptTemplateOverride, asgnPromptTemplateOverride,
    setAsgnPromptTemplateOverride, asgnClassId, setAsgnClassId, setAsgnTitle, setIncludeQuestions,
    setAsgnPaperId, setAsgnClassError, setAsgnTitleError, setAsgnDueAtError, setAsgnAttachmentError,
    setAsgnFormError, taskCreate, setTaskCreate, quickFiles, setQuickFiles, setWaitingForOrder,
    quickOpen, setQuickOpen, setQuickAdvancedOpen, setQuickTitle, setQuickInstructions,
    setQuickFormError, quickUploadedFiles, setQuickCreatedBatchId, quickRequestIds, quickCreatePayload,
    quickGradePendingRef, quickCreatedStrategyRef,
  } = form;
  const {
    providersQuery, gradeTemplatesQuery, assignmentClasses, selectedAsgnClass, usablePapers,
    asgnProviders, asgnGradeTemplates, assigningForAnotherTeacher,
  } = options;

  // 打开新建弹窗辅助函数
  const openCreateModal = (initialMode?: CreateMode, presetClassId?: string) => {
    form.assessment.reset();
    setTaskCreate(Boolean(initialMode));
    const resolvedMode = initialMode ?? (modeFilter === 'assignment' ? 'assignment' : 'upload');
    const defaultCls = presetClassId ?? filterClassId ?? '';
    setCreateMode(resolvedMode);
    setCreateAdvancedOpen(false);
    setCreateTitleError(undefined);
    setCreateFormError(undefined);
    setAsgnClassError(undefined);
    setAsgnTitleError(undefined);
    setAsgnDueAtError(undefined);
    setAsgnAttachmentError(undefined);
    setAsgnFormError(undefined);
    setClassId(defaultCls);
    if (defaultCls) {
      setAsgnClassId(defaultCls);
    } else if (!asgnClassId && assignmentClasses[0]?.id) {
      setAsgnClassId(assignmentClasses[0].id);
    }
    setCreateOpen(true);
  };

  // 班级页、题库与二次练习共用入口。一次消费创建意图与卷号，避免卷名迟到时重开弹窗。
  const urlCreateParam = searchParams.get('create');
  const urlPaperId = parseIdParam(searchParams.get('paperId'));
  useEffect(() => {
    if (!urlCreateParam && !urlPaperId) return;
    const requestedMode: CreateMode = urlCreateParam === 'assignment' ? 'assignment' : 'upload';
    if (urlPaperId && requestedMode === 'upload') {
      const hit = usablePapers.find((paper) => paper.id === urlPaperId);
      // 题库刚组出的新卷可能尚未出现在旧缓存中，等重拉结束后再消费深链。
      if (!papersQuery.isSuccess || (papersQuery.isFetching && !hit)) return;
      setPaperId(urlPaperId);
      if (hit) setTitle((current) => current || `${hit.title} · 阅卷`);
    }

    form.assessment.reset();
    setTaskCreate(false);
    setCreateMode(requestedMode);
    setCreateAdvancedOpen(false);
    setClassId(filterClassId);
    setAsgnClassId(filterClassId || assignmentClasses[0]?.id || '');
    if (urlPaperId && requestedMode === 'assignment') {
      setAsgnTitle(null);
      setAsgnPaperId(urlPaperId);
      setIncludeQuestions(true);
    }
    setCreateOpen(true);
    patchSearchParams(setSearchParams, { create: null, paperId: null });
  }, [urlCreateParam, urlPaperId, filterClassId, assignmentClasses, papersQuery.isSuccess, papersQuery.isFetching, usablePapers, setSearchParams]);

  // 班级列表异步到达后，若在线作业班级尚未预填则自动选中首个班级
  useEffect(() => {
    if (!asgnClassId && (filterClassId || assignmentClasses[0]?.id)) {
      setAsgnClassId(filterClassId || assignmentClasses[0]?.id || '');
    }
  }, [asgnClassId, filterClassId, assignmentClasses]);

  // 切换班级后重置不属于该任课教师的私有模型和模板。
  useEffect(() => {
    if (!selectedAsgnClass) return;
    if (providerId && providersQuery.isSuccess && createMode === 'assignment' && !asgnProviders.some((p) => p.id === providerId)) {
      setProviderId('');
    }
    const assignmentOverride = assigningForAnotherTeacher ? asgnPromptTemplateOverride : promptTemplateOverride;
    if (
      assignmentOverride &&
      gradeTemplatesQuery.isSuccess &&
      createMode === 'assignment' &&
      !asgnGradeTemplates.some((t) => t.id === assignmentOverride)
    ) {
      if (assigningForAnotherTeacher) setAsgnPromptTemplateOverride(undefined);
      else setPromptTemplateOverride(null);
    }
  }, [
    selectedAsgnClass,
    providerId,
    providersQuery.isSuccess,
    createMode,
    asgnProviders,
    promptTemplateOverride,
    gradeTemplatesQuery.isSuccess,
    asgnGradeTemplates,
    assigningForAnotherTeacher,
    asgnPromptTemplateOverride,
  ]);

  const openQuickFiles = (raw: File[], append = quickOpen) => {
    if (quickGradePendingRef.current) return 0;
    const { valid, error } = validateIncomingFiles(raw, append ? quickFiles : []);
    if (error) push(error, 'error');
    if (!valid.length) return 0;
    if (append) {
      setQuickFiles((prev) => [...prev, ...valid]);
      return valid.length;
    }
    const now = new Date();
    const stamp = `${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    form.quickAssessment.reset();
    setQuickFiles(valid);
    setQuickTitle(`整卷批改 · ${stamp}`);
    setQuickInstructions('');
    setQuickAdvancedOpen(false);
    setQuickCreatedBatchId(null);
    quickRequestIds.current = { batch: newRequestId(), submission: newRequestId() };
    quickCreatePayload.current = null;
    quickCreatedStrategyRef.current = null;
    quickUploadedFiles.current.clear();
    setQuickFormError(undefined);
    setCreateOpen(false);
    setQuickOpen(true);
    return valid.length;
  };

  const openClassFiles = (files: File[]) => {
    if (quickGradePendingRef.current || createBatchPendingRef.current) return;
    setWaitingForOrder(false);
    setQuickOpen(false);
    setQuickFiles(files);
    openCreateModal('upload', quickOpen && taskCreate ? classId : filterClassId);
  };

  return { openCreateModal, openQuickFiles, openClassFiles };
}
