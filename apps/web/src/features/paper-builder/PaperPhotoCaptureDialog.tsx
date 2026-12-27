import type { PaperQuestion } from '@hongbi/schema';
import { AlertTriangle, Camera, Upload } from 'lucide-react';
import { QUESTION_KIND_LABEL } from '@/lib/format';
import { MathText } from '@/components/MathText';
import {
  Badge,
  Button,
  DialogActionBar,
  Field,
  Input,
  ModalDialog,
  Select,
  Spinner,
  Textarea,
} from '@/components/ui/primitives';
import { Checkbox } from '@/components/ui/controls';
import { cn } from '@/components/ui/utils';

import { SOLID_FOCUS_RING } from './editorFocus';
import { usePaperPhotoCapture } from './usePaperPhotoCapture';

export function PaperPhotoCaptureDialog(props: Parameters<typeof usePaperPhotoCapture>[0]) {
  const {
    open, onOpenChange, fileInputRef, saveLock, dragOver, setDragOver, sourcePreviewUrl,
    recognized, no, setNo, kind, setKind, maxScoreText, setMaxScoreText, stemLatex, setStemLatex,
    optionsText, setOptionsText, answerLatex, setAnswerLatex, analysisLatex, setAnalysisLatex,
    kpText, setKpText, figureCaption, setFigureCaption, keepCroppedFigure, setKeepCroppedFigure,
    formError, setFormError, recognizeMutation, handleImageFile, saveMutation, busy, similarList,
  } = usePaperPhotoCapture(props);
  return (
    <ModalDialog
      open={open}
      preventClose={busy}
      onOpenChange={(next) => {
        if (!next && busy) return;
        onOpenChange(next);
      }}
      title="单题拍照识别录题"
      description="支持点击拍照、拖入图片或 Ctrl/⌘+V 贴入单题截图；自动还原 LaTeX 公式、裁剪高清原图配图并提醒题库撞题。"
      widthClass="max-w-3xl"
      footer={
        <DialogActionBar error={formError}>
          <Button
            variant="secondary"
            className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
            disabled={busy}
            onClick={() => onOpenChange(false)}
          >
            取消
          </Button>
          <Button
            type="submit"
            form="paper-photo-capture-form"
            variant="primary"
            className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
            disabled={!recognized || recognizeMutation.isPending}
            loading={saveMutation.isPending || saveLock.locked}
          >
            加入当前试卷
          </Button>
        </DialogActionBar>
      }
    >
      <form
        id="paper-photo-capture-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (!recognized || saveLock.lockedRef.current) return;
          setFormError(undefined);
          saveLock.trigger(() => saveMutation.mutate());
        }}
        className="space-y-3.5"
      >
        {/* 选图 / 拍照 / 贴图区 */}
        <div
          onDragOver={(e) => {
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragOver(false);
            handleImageFile(e.dataTransfer.files?.[0]);
          }}
          className={`rounded-[6px] border border-dashed p-3 transition-colors ${
            dragOver
              ? 'border-[var(--brand)] bg-[var(--brand-tint)]/45'
              : 'border-[var(--border-strong)] bg-[var(--bg-subtle)]'
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs text-[var(--ink-primary)]">
              <Camera className="h-4 w-4 text-[var(--brand)]" />
              <span className="font-medium">
                {recognizeMutation.isPending
                  ? '正在识别题目公式与配图…'
                  : recognized
                    ? '识别完成，可核对微调后加入试卷'
                    : '选择单题照片、拖拽图片，或直接 Ctrl/⌘+V 粘贴截图'}
              </span>
            </div>
            <Button
              size="sm"
              variant="secondary"
              className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
              disabled={busy}
              onClick={() => fileInputRef.current?.click()}
            >
              <Upload className="h-3.5 w-3.5" />
              {recognized ? '重新拍照 / 换图' : '拍照 / 选图'}
            </Button>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              className="hidden"
              onChange={(e) => {
                handleImageFile(e.target.files?.[0]);
                e.target.value = '';
              }}
            />
          </div>

          {recognizeMutation.isPending && (
            <div className="mt-2.5 flex items-center gap-2 rounded-md border border-[var(--verdict-info-border)] bg-[var(--verdict-info-tint)]/55 px-3 py-2 text-xs text-[var(--verdict-info)]">
              <Spinner className="h-3.5 w-3.5" />
              <span>AI 正在识别题干公式、求解参考答案并定位配图区域…</span>
            </div>
          )}

          {sourcePreviewUrl && !recognized && !recognizeMutation.isPending && (
            <img
              src={sourcePreviewUrl}
              alt="待识别单题预览"
              className="mt-2.5 max-h-40 rounded-md border border-[var(--border-default)] object-contain"
            />
          )}
        </div>

        {/* 题库相似题防重提醒 */}
        {similarList.length > 0 && (
          <div
            role="status"
            data-slot="photo-duplicate-warning"
            className="rounded-[6px] border border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] p-3 text-xs text-[var(--ink-primary)] space-y-2"
          >
            <div className="flex items-center gap-1.5 font-semibold text-[var(--verdict-review)]">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-[var(--verdict-review)]" />
              <span>题库中发现 {similarList.length} 道高度相似原题，请注意避免重复录入</span>
            </div>
            <ul className="divide-y divide-[var(--verdict-review-border)]/60 border-t border-[var(--verdict-review-border)]/60">
              {similarList.map((item) => (
                <li
                  key={item.id}
                  className="flex items-center justify-between gap-2 py-1.5 text-[11px]"
                >
                  <div className="min-w-0 flex-1 truncate">
                    <span className="font-semibold text-[var(--verdict-review)]">
                      {item.paperTitle} · 第 {item.no} 题
                    </span>
                    <span className="ml-2 text-[var(--ink-secondary)]">
                      {item.stemLatex.replace(/\s+/g, ' ').slice(0, 60)}
                    </span>
                  </div>
                  <Badge tone="review">相似度 {item.score}%</Badge>
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* 识别结果核对与微调表单 */}
        {recognized && (
          <div className="space-y-3">
            <div className="grid grid-cols-3 gap-2.5">
              <Field label="题号" required>
                <Input
                  value={no}
                  onChange={(e) => setNo(e.target.value)}
                  className={cn('sm:h-8 max-sm:min-h-[40px] font-mono-data sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
                />
              </Field>
              <Field label="题型">
                <Select
                  aria-label="识别题型"
                  value={kind}
                  onChange={(e) => setKind(e.target.value as PaperQuestion['kind'])}
                  className={cn('sm:h-8 max-sm:min-h-[40px] sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
                >
                  {(Object.entries(QUESTION_KIND_LABEL) as Array<[PaperQuestion['kind'], string]>).map(([k, lbl]) => (
                    <option key={k} value={k}>
                      {lbl}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="满分">
                <Input
                  value={maxScoreText}
                  onChange={(e) => setMaxScoreText(e.target.value)}
                  className={cn('sm:h-8 max-sm:min-h-[40px] font-mono-data sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
                />
              </Field>
            </div>

            <Field label="题干 LaTeX" required>
              <Textarea
                rows={3}
                value={stemLatex}
                onChange={(e) => setStemLatex(e.target.value)}
                className={cn('font-mono-data sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
              />
            </Field>
            <div className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-canvas)] px-3 py-2 text-xs">
              <p className="mb-1 text-[10px] font-medium text-[var(--ink-muted)]">公式实时渲染预览</p>
              <MathText text={stemLatex} emptyFallback="题干预览…" />
            </div>

            {(kind === 'choice' || optionsText.trim().length > 0) && (
              <Field label="选项（每行一个）">
                <Textarea
                  rows={2}
                  value={optionsText}
                  onChange={(e) => setOptionsText(e.target.value)}
                  className={cn('font-mono-data sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
                />
              </Field>
            )}

            {recognized.croppedFigure && (
              <div className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)] p-3 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="inline-flex max-sm:min-h-[40px] items-center gap-2 text-xs font-medium text-[var(--ink-primary)] cursor-pointer select-none">
                    <Checkbox
                      checked={keepCroppedFigure}
                      onCheckedChange={(v) => setKeepCroppedFigure(Boolean(v))}
                      className={cn('data-[state=unchecked]:border-[var(--ink-muted)]', SOLID_FOCUS_RING)}
                    />
                    <span>保留自动裁剪原图配图</span>
                  </label>
                  <Badge tone="info">高清原图裁剪</Badge>
                </div>
                {keepCroppedFigure && (
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-start">
                    <img
                      src={`data:${recognized.croppedFigure.mime};base64,${recognized.croppedFigure.data}`}
                      alt="自动裁剪题目配图"
                      className="max-h-36 rounded-[4px] border border-[var(--border-default)] bg-white object-contain"
                    />
                    <div className="flex-1">
                      <label htmlFor="photo-capture-fig-caption" className="mb-1 block text-[11px] text-[var(--ink-secondary)]">
                        图注（可选）
                      </label>
                      <Input
                        id="photo-capture-fig-caption"
                        value={figureCaption}
                        onChange={(e) => setFigureCaption(e.target.value)}
                        placeholder="如：几何示意图"
                        className={cn('sm:h-8 max-sm:min-h-[40px] bg-white sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
                      />
                    </div>
                  </div>
                )}
              </div>
            )}

            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <Field label="参考答案">
                <Textarea
                  rows={2}
                  value={answerLatex}
                  onChange={(e) => setAnswerLatex(e.target.value)}
                  className={cn('font-mono-data sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
                />
              </Field>
              <Field label="解题解析">
                <Textarea
                  rows={2}
                  value={analysisLatex}
                  onChange={(e) => setAnalysisLatex(e.target.value)}
                  className={cn('font-mono-data sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
                />
              </Field>
            </div>

            <Field label="知识点标签（逗号分隔）">
              <Input
                value={kpText}
                onChange={(e) => setKpText(e.target.value)}
                placeholder="二次函数, 配方法"
                className={cn('sm:h-8 max-sm:min-h-[40px] sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
              />
            </Field>
          </div>
        )}
      </form>
    </ModalDialog>
  );
}
