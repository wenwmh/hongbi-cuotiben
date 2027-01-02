import { useEffect, useMemo, useRef } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { buildPromptSelectOptions, filterTemplatesForOwner, resolveEffectiveDefaultPromptId } from '@/lib/prompts';
import type { useDeskContext } from './useDeskContext';
import type { useCreationDraft } from './useCreationDraft';

export function useGradingOptions(
  route: ReturnType<typeof useDeskContext>,
  form: ReturnType<typeof useCreationDraft>,
) {
  const { setupBannerDismissed, me, viewer, classesQuery, papersQuery } = route;
  const {
    createOpen, createMode, promptTemplateOverride, asgnPromptTemplateOverride,
    setAsgnPromptTemplateOverride, highResOverride, solveBeforeGradeOverride, recheckModeOverride,
    asgnClassId, asgnTitleDraft, asgnPaperId, quickOpen, quickPromptOverride, quickHighResOverride,
    quickSolveOverride, quickRecheckOverride,
  } = form;

  const createConfigEnabled = Boolean(me) && (createOpen || quickOpen);
  const providersQuery = useQuery({
    queryKey: ['providers', viewer],
    queryFn: api.listProviders,
    enabled: createConfigEnabled,
  });
  const gradeTemplatesQuery = useQuery({
    queryKey: ['prompt-templates', 'grade', viewer],
    queryFn: () => api.listPromptTemplates('grade'),
    enabled: createConfigEnabled,
  });

  const allClasses = useMemo(
    () => (Array.isArray(classesQuery.data) ? classesQuery.data : []),
    [classesQuery.data],
  );
  const uploadClasses = useMemo(
    () => allClasses.filter((c) => !me || c.ownerId === me.id),
    [allClasses, me],
  );
  const assignmentClasses = useMemo(
    () => (me?.role === 'admin' ? allClasses : uploadClasses),
    [allClasses, uploadClasses, me?.role],
  );
  const selectedAsgnClass = useMemo(
    () => assignmentClasses.find((c) => c.id === asgnClassId) ?? null,
    [assignmentClasses, asgnClassId],
  );
  const asgnTargetOwnerId = selectedAsgnClass?.ownerId ?? me?.id;
  const previousAsgnTargetOwnerId = useRef(asgnTargetOwnerId);
  useEffect(() => {
    if (previousAsgnTargetOwnerId.current !== asgnTargetOwnerId) {
      previousAsgnTargetOwnerId.current = asgnTargetOwnerId;
      setAsgnPromptTemplateOverride(undefined);
    }
  }, [asgnTargetOwnerId]);

  const usablePapers = useMemo(
    () =>
      (Array.isArray(papersQuery.data) ? papersQuery.data : []).filter(
        (p) => p.status === 'done' && (!me || p.ownerId === me.id),
      ),
    [papersQuery.data, me],
  );
  const linkedPaper = Array.isArray(papersQuery.data)
    ? papersQuery.data.find((p) => p.id === asgnPaperId)
    : undefined;
  const fallbackPaper = useQuery({
    queryKey: ['paper', asgnPaperId],
    queryFn: () => api.getPaper(asgnPaperId),
    enabled: createOpen && createMode === 'assignment' && Boolean(asgnPaperId) &&
      !linkedPaper && !papersQuery.isFetching && Boolean(me),
  });
  const selectedPaper = linkedPaper ?? fallbackPaper.data;
  // 深链标题随试卷异步到达。老师一旦输入（包括清空），不再用缓存刷新覆盖。
  const asgnTitle = asgnTitleDraft ?? selectedPaper?.title ?? '';

  const asgnPapers = useMemo(() => {
    const summaries = Array.isArray(papersQuery.data) ? papersQuery.data : [];
    const papers = !linkedPaper && fallbackPaper.data ? [...summaries, fallbackPaper.data] : summaries;
    return papers.filter((p) => p.status === 'done' && (!asgnTargetOwnerId || p.ownerId === asgnTargetOwnerId));
  }, [papersQuery.data, asgnTargetOwnerId, linkedPaper, fallbackPaper.data]);
  const usableProviders = useMemo(
    () =>
      (Array.isArray(providersQuery.data) ? providersQuery.data : []).filter(
        (p) => !me || p.ownerId === me.id || p.shared,
      ),
    [providersQuery.data, me],
  );
  const asgnProviders = useMemo(
    () =>
      (Array.isArray(providersQuery.data) ? providersQuery.data : []).filter(
        (p) => !asgnTargetOwnerId || p.ownerId === asgnTargetOwnerId || p.shared,
      ),
    [providersQuery.data, asgnTargetOwnerId],
  );
  const showSetupBanner =
    Boolean(me) && !setupBannerDismissed && providersQuery.isSuccess && usableProviders.length === 0;

  const rawGradeTemplates = Array.isArray(gradeTemplatesQuery.data) ? gradeTemplatesQuery.data : [];
  const gradeTemplates = useMemo(
    () => filterTemplatesForOwner(rawGradeTemplates, me?.id),
    [rawGradeTemplates, me?.id],
  );
  const asgnGradeTemplates = useMemo(
    () => filterTemplatesForOwner(rawGradeTemplates, asgnTargetOwnerId),
    [rawGradeTemplates, asgnTargetOwnerId],
  );
  const gradeTemplatesLoadState = gradeTemplatesQuery.isLoading
    ? 'loading'
    : gradeTemplatesQuery.isError
      ? 'error'
      : 'ready';
  const effectiveDefaultGradeId = useMemo(
    () => resolveEffectiveDefaultPromptId('grade', me?.prefs, gradeTemplates),
    [me?.prefs, gradeTemplates],
  );
  const asgnEffectiveDefaultGradeId = useMemo(
    () =>
      resolveEffectiveDefaultPromptId(
        'grade',
        !asgnTargetOwnerId || asgnTargetOwnerId === me?.id ? me?.prefs : undefined,
        asgnGradeTemplates,
      ),
    [asgnTargetOwnerId, me?.id, me?.prefs, asgnGradeTemplates],
  );
  const assigningForAnotherTeacher = Boolean(asgnTargetOwnerId && asgnTargetOwnerId !== me?.id);
  const ownerPrefs = createMode === 'assignment' && assigningForAnotherTeacher ? undefined : me?.prefs;
  const defaultHighRes = Boolean(ownerPrefs?.defaultHighRes);
  const defaultSolveBeforeGrade = Boolean(ownerPrefs?.defaultSolveBeforeGrade);
  const defaultRecheckMode: 'off' | 'smart' =
    ownerPrefs?.defaultRecheckMode === 'off' ? 'off' : 'smart';

  const promptTemplateId = promptTemplateOverride ?? effectiveDefaultGradeId;
  const asgnPromptTemplateId = assigningForAnotherTeacher
    ? asgnPromptTemplateOverride ?? undefined
    : promptTemplateOverride ?? asgnEffectiveDefaultGradeId;
  const highRes = highResOverride ?? defaultHighRes;
  const hasUploadGroundTruth =
    Boolean(form.paperId) || form.referenceText.trim() !== '' || form.refFiles.length > 0;
  const hasAsgnGroundTruth = Boolean(asgnPaperId) || form.referenceText.trim() !== '';
  const autoSolveForMode =
    createMode === 'upload'
      ? defaultSolveBeforeGrade || !hasUploadGroundTruth
      : defaultSolveBeforeGrade || !hasAsgnGroundTruth;
  const solveBeforeGrade = solveBeforeGradeOverride ?? autoSolveForMode;
  const recheckMode = recheckModeOverride ?? defaultRecheckMode;

  const quickPromptTemplateId = quickPromptOverride ?? effectiveDefaultGradeId;
  const quickHighRes = quickHighResOverride ?? defaultHighRes;
  const quickSolveBeforeGrade = quickSolveOverride ?? true;
  const quickRecheckMode = quickRecheckOverride ?? defaultRecheckMode;

  const createPromptOptions = useMemo(
    () =>
      buildPromptSelectOptions(
        gradeTemplates,
        'grade',
        effectiveDefaultGradeId,
        undefined,
        promptTemplateId,
        gradeTemplatesLoadState,
      ),
    [gradeTemplates, effectiveDefaultGradeId, promptTemplateId, gradeTemplatesLoadState],
  );
  const asgnPromptOptions = useMemo(
    () =>
      buildPromptSelectOptions(
        asgnGradeTemplates,
        'grade',
        assigningForAnotherTeacher ? undefined : asgnEffectiveDefaultGradeId,
        assigningForAnotherTeacher ? '沿用任课教师的批改要求' : undefined,
        asgnPromptTemplateId,
        gradeTemplatesLoadState,
      ),
    [asgnGradeTemplates, asgnEffectiveDefaultGradeId, asgnPromptTemplateId, gradeTemplatesLoadState, assigningForAnotherTeacher],
  );
  const quickPromptOptions = useMemo(
    () =>
      buildPromptSelectOptions(
        gradeTemplates,
        'grade',
        effectiveDefaultGradeId,
        undefined,
        quickPromptTemplateId,
        gradeTemplatesLoadState,
      ),
    [gradeTemplates, effectiveDefaultGradeId, quickPromptTemplateId, gradeTemplatesLoadState],
  );

  return {
    providersQuery, gradeTemplatesQuery, uploadClasses, assignmentClasses, selectedAsgnClass,
    usablePapers, fallbackPaper, selectedPaper, asgnTitle, asgnPapers, usableProviders, asgnProviders,
    showSetupBanner, gradeTemplates, asgnGradeTemplates, effectiveDefaultGradeId,
    asgnEffectiveDefaultGradeId, promptTemplateId, assigningForAnotherTeacher, asgnPromptTemplateId,
    highRes, solveBeforeGrade, recheckMode, quickPromptTemplateId, quickHighRes, quickSolveBeforeGrade,
    quickRecheckMode, createPromptOptions, asgnPromptOptions, quickPromptOptions,
  };
}
