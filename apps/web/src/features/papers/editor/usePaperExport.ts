import { useEffect } from 'react';
import type { PaperQuestion } from '@hongbi/schema';
import { StaleSessionError } from '@/lib/sessionChanges';
import { type OutlineGroupNode } from '@/lib/questionOutline';
import { paperExportApi, type PaperExportFormat, type PaperExportPreflightIssue } from '@/lib/paperExportApi';
import type { usePaperSession } from './usePaperSession';
import type { usePaperOutline } from './usePaperOutline';

export function usePaperExport(
  data: ReturnType<typeof usePaperSession>,
  outlineState: ReturnType<typeof usePaperOutline>,
) {
  const {
    push, setSelectedQid, setFocusPartRequest, setRecropRequest, setExportingFormat, setPreflightDialog,
    preflightAbortRef, exportAbortRef, pendingJumpFocusRef, setShowFullLatex, setCollapsedGroups,
    setMobileOutlineOpen, setSelectionAnchorQid, paper, source, setNarrowPane,
  } = data;
  const { outline } = outlineState;

  useEffect(() => {
    return () => {
      preflightAbortRef.current?.abort();
      preflightAbortRef.current = null;
      exportAbortRef.current?.abort();
      exportAbortRef.current = null;
    };
  }, []);

  const executePaperExport = async (
    targetPaper: { id: string; title: string },
    format: PaperExportFormat,
    showAnswers: boolean,
  ) => {
    exportAbortRef.current?.abort();
    const controller = new AbortController();
    exportAbortRef.current = controller;
    setExportingFormat(format);
    try {
      await paperExportApi.downloadPaperExport(targetPaper.id, format, targetPaper.title, {
        showAnswers,
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (format === 'tex_zip') {
        push(
          showAnswers
            ? '已导出排版压缩包（含配图和卷末答案）'
            : '已导出试题排版压缩包（含配图）',
          'success',
        );
      } else if (format === 'md_zip') {
        push(
          showAnswers
            ? '已打包导出 Markdown 含图压缩包（含 figures/ 目录与卷末答案）'
            : '已打包导出纯试题 Markdown 含图压缩包（不含答案，含 figures/ 目录）',
          'success',
        );
      }
      setPreflightDialog((prev) => ({ ...prev, open: false, error: undefined }));
    } catch (e) {
      if (
        controller.signal.aborted ||
        e instanceof StaleSessionError ||
        (e as { name?: string })?.name === 'AbortError'
      ) {
        return;
      }
      const msg = (e as Error).message || '导出失败';
      setPreflightDialog((prev) => (prev.open ? { ...prev, error: msg } : prev));
      push(msg, 'error');
    } finally {
      if (exportAbortRef.current === controller) {
        setExportingFormat(null);
      }
    }
  };

  const handleRequestPaperExport = async (
    kind: 'tex' | 'md',
    options?: { showAnswers?: boolean },
  ) => {
    if (!paper) return;
    const showAnswers = options?.showAnswers !== false;
    preflightAbortRef.current?.abort();
    const controller = new AbortController();
    preflightAbortRef.current = controller;
    setExportingFormat(kind);
    try {
      const preflight = await paperExportApi.preflightPaperExport(paper.id, {
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      const resolvedFormat: PaperExportFormat =
        kind === 'tex' ? preflight.recommendedTexFormat : preflight.recommendedMdFormat;
      const formatLabel =
        resolvedFormat === 'tex_zip'
          ? '含图排版压缩包 (.zip)'
          : resolvedFormat === 'md_zip'
            ? 'Markdown 含图压缩包 (.zip)'
            : resolvedFormat === 'tex'
              ? '试卷排版文件 (.tex)'
              : 'Markdown (.md)';

      if (preflight.missingCount > 0) {
        if (preflightAbortRef.current === controller) {
          setExportingFormat(null);
        }
        // 关闭底层「整卷 LaTeX 源码」弹窗，避免与预检弹窗叠压形成双重遮罩
        setShowFullLatex(false);
        setPreflightDialog({
          open: true,
          format: resolvedFormat,
          formatLabel: showAnswers ? formatLabel : `${formatLabel}（不含答案）`,
          showAnswers,
          preflight,
          error: undefined,
        });
        return;
      }

      await executePaperExport(paper, resolvedFormat, showAnswers);
    } catch (e) {
      if (
        controller.signal.aborted ||
        e instanceof StaleSessionError ||
        (e as { name?: string })?.name === 'AbortError'
      ) {
        return;
      }
      if (preflightAbortRef.current === controller) {
        setExportingFormat(null);
      }
      push((e as Error).message || '导出预检失败', 'error');
    }
  };
  const handleJumpToPreflightIssue = (issue: PaperExportPreflightIssue) => {
    setShowFullLatex(false);
    setPreflightDialog((prev) => ({ ...prev, open: false, error: undefined }));
    setSelectedQid(issue.paperQuestionId);
    setSelectionAnchorQid(issue.paperQuestionId);
    setNarrowPane('editor');
    setMobileOutlineOpen(false);

    // 展开所属折叠大纲组及小问列表，确保目标节点在 DOM 中可见并可滚动定位
    const parentGroup = outline.nodes.find(
      (n): n is OutlineGroupNode<PaperQuestion> =>
        n.kind === 'group' && n.children.some((c) => c.question.id === issue.paperQuestionId),
    );
    if (parentGroup || issue.partId) {
      setCollapsedGroups((prev) => {
        const next = { ...prev };
        if (parentGroup) next[parentGroup.key] = false;
        if (issue.partId) next[`parts:${issue.paperQuestionId}`] = false;
        return next;
      });
    }

    const willOpenRecrop =
      Boolean(paper && paper.pageCount > 0 && !source.unavailable) &&
      (issue.target === 'stem' ||
        ((issue.target === 'option' || issue.target === 'part_option') && Boolean(issue.optionKey)));
    pendingJumpFocusRef.current = willOpenRecrop ? null : { partId: issue.partId };

    if (issue.partId) {
      setFocusPartRequest({ partId: issue.partId, seq: Date.now() });
    }
    setRecropRequest({
      paperQuestionId: issue.paperQuestionId,
      target: issue.target,
      optionKey: issue.optionKey,
      partId: issue.partId,
      partNo: issue.partNo,
      seq: Date.now(),
    });
    requestAnimationFrame(() => {
      const targetBtn = document.querySelector<HTMLElement>(
        `#paper-outline-tree-list button[aria-current="true"]`,
      );
      if (targetBtn && typeof targetBtn.scrollIntoView === 'function') {
        targetBtn.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    });
  };

  return { executePaperExport, handleRequestPaperExport, handleJumpToPreflightIssue };
}
