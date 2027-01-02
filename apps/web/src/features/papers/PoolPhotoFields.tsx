import { TaxonomyPicker } from '../bank/TaxonomyPicker';
import type { PaperQuestion } from '@hongbi/schema';
import { Switch } from '@/components/ui/controls';
import { Field, Input, Select, Textarea } from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';
import { QUESTION_KIND_LABEL } from '@/lib/format';
import { PhotoComparison } from './PhotoComparison';
import { needsAiAnswerConfirmation } from './poolPhotoHelpers';
import { photoTopics, type PoolPhotoDraft, type PoolPhotoItem } from './PoolPhotoSession';

export function PoolPhotoFields({
  draft,
  edit,
  activePhoto,
  photoItems,
  disabled,
  choosing,
}: {
  draft: PoolPhotoDraft;
  edit: (change: Partial<PoolPhotoDraft>) => void;
  activePhoto?: PoolPhotoItem;
  photoItems: readonly PoolPhotoItem[];
  disabled: boolean;
  choosing: boolean;
}) {
  const recognized = activePhoto?.result;
  const {
    subject, kind, optionLayout, maxScoreText, stemLatex, optionsText, answerLatex,
    analysisLatex, answerConfirmed, figureCaption, keepCroppedFigure,
  } = draft;
  const showAiAnswerConfirm = needsAiAnswerConfirmation(recognized?.question, answerLatex, analysisLatex);
  return (
    <>
      {activePhoto?.status === 'stale' && activePhoto.draft && (
        <details className="text-xs text-[var(--ink-secondary)]">
          <summary>旧草稿可能有未入库的修改，展开复制内容</summary>
          <Textarea
            readOnly
            rows={8}
            aria-label="旧草稿内容"
            value={[
              `${subject} ${QUESTION_KIND_LABEL[kind]} ${maxScoreText} 分`,
              stemLatex, optionsText, figureCaption,
              `参考答案：${answerLatex}`, `解析：${analysisLatex}`, `知识点：${photoTopics(draft).join('、')}`,
            ].filter(Boolean).join('\n')}
          />
        </details>
      )}
      <fieldset className="min-w-0 space-y-4" disabled={disabled} hidden={choosing}>
        {activePhoto && <PhotoComparison key={activePhoto.id} active={activePhoto} items={photoItems} edit={edit} />}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <Field id="pool-cap-kind" label="题型">
            <Select
              aria-label="题型"
              value={kind}
              onChange={(e) => edit({ kind: e.target.value as PaperQuestion['kind'] })}
              className="max-sm:min-h-[40px] max-sm:text-[16px]"
            >
              {(Object.entries(QUESTION_KIND_LABEL) as Array<[PaperQuestion['kind'], string]>).map(
                ([k, lbl]) => (
                  <option key={k} value={k}>
                    {lbl}
                  </option>
                ),
              )}
            </Select>
          </Field>
          <Field id="pool-cap-score" label="默认分值">
            <Input
              type="number"
              min="0"
              step="0.5"
              value={maxScoreText}
              onChange={(e) => edit({ maxScoreText: e.target.value })}
              className="font-mono-data max-sm:min-h-[40px] max-sm:text-[16px]"
            />
          </Field>
          <Field id="pool-cap-subject" label="学科（可选）">
            <Input
              value={subject}
              onChange={(e) => edit({ subject: e.target.value })}
              placeholder="数学 / 物理"
              className="max-sm:min-h-[40px] max-sm:text-[16px]"
            />
          </Field>
        </div>

        <Field id="pool-cap-stem" label="题干内容（支持 LaTeX）" required>
          <Textarea
            rows={4}
            value={stemLatex}
            onChange={(e) => edit({ stemLatex: e.target.value })}
            placeholder="拍照识别后自动填充，也可直接输入题干…"
            className="font-mono-data max-sm:text-[16px] sm:text-xs"
          />
        </Field>

        {kind === 'choice' && (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-medium text-[var(--ink-secondary)]">选择题选项排版</span>
              <div className="inline-flex rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-subtle)] p-0.5 text-xs">
                <button
                  type="button"
                  aria-pressed={optionLayout !== 'in_stem_figure'}
                  onClick={() => edit({ optionLayout: 'auto' })}
                  className={cn(
                    'rounded-[3px] px-2.5 py-1 max-sm:min-h-[36px] cursor-pointer transition-colors',
                    optionLayout !== 'in_stem_figure'
                      ? 'bg-[var(--brand)] text-white font-medium'
                      : 'text-[var(--ink-secondary)]',
                  )}
                >
                  文字/公式选项
                </button>
                <button
                  type="button"
                  aria-pressed={optionLayout === 'in_stem_figure'}
                  onClick={() => edit({ optionLayout: 'in_stem_figure' })}
                  className={cn(
                    'rounded-[3px] px-2.5 py-1 max-sm:min-h-[36px] cursor-pointer transition-colors',
                    optionLayout === 'in_stem_figure'
                      ? 'bg-[var(--brand)] text-white font-medium'
                      : 'text-[var(--ink-secondary)]',
                  )}
                >
                  选项已在配图中
                </button>
              </div>
            </div>
            {optionLayout === 'in_stem_figure' ? (
              <div className="flex flex-wrap items-center gap-2 rounded-[4px] border border-[var(--brand-border)] bg-[var(--brand-tint)]/60 px-3 py-2 text-xs">
                <span className="text-[var(--brand-ink)]">标准答案键：</span>
                {(['A', 'B', 'C', 'D'] as const).map((key) => (
                  <button
                    key={key}
                    type="button"
                    aria-pressed={answerLatex.trim().toUpperCase() === key}
                    onClick={() => edit({ answerLatex: key })}
                    className={cn(
                      'inline-flex h-7 w-9 max-sm:min-h-[40px] items-center justify-center rounded-[4px] border font-mono-data font-semibold cursor-pointer transition-colors',
                      answerLatex.trim().toUpperCase() === key
                        ? 'border-[var(--brand)] bg-[var(--brand)] text-white'
                        : 'border-[var(--border-default)] bg-white text-[var(--ink-primary)] hover:border-[var(--brand)]',
                    )}
                  >
                    {key}
                  </button>
                ))}
              </div>
            ) : (
              <Textarea
                aria-label="选择题选项内容（每行一个，支持 LaTeX）"
                rows={3}
                value={optionsText}
                onChange={(e) => edit({ optionsText: e.target.value })}
                placeholder={'A. $x = 1$\nB. $x = 2$\nC. $x = 3$\nD. $x = 4$'}
                className="font-mono-data max-sm:text-[16px] sm:text-xs"
              />
            )}
          </div>
        )}

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field id="pool-cap-answer" label="参考答案（可选）">
            <Textarea
              rows={2}
              value={answerLatex}
              onChange={(e) => edit({ answerLatex: e.target.value })}
              className="font-mono-data max-sm:text-[16px] sm:text-xs"
            />
          </Field>
          <TaxonomyPicker key={[activePhoto?.id, subject.trim()].join(':')} subject={subject.trim()}
            value={photoTopics(draft)} onChange={knowledgePoints => edit({ knowledgePoints })} />
        </div>

        <Field id="pool-cap-analysis" label="解析（可选）">
          <Textarea
            rows={3}
            value={analysisLatex}
            onChange={(e) => edit({ analysisLatex: e.target.value })}
            className="font-mono-data max-sm:text-[16px] sm:text-xs"
          />
        </Field>

        {showAiAnswerConfirm && (
          <label className="flex cursor-pointer items-center gap-2 rounded-[4px] border border-[var(--brand-border)] bg-[var(--brand-tint)]/60 px-3 py-2 text-xs text-[var(--ink-primary)]">
            <input
              type="checkbox"
              checked={Boolean(answerConfirmed)}
              onChange={(e) => edit({ answerConfirmed: e.target.checked })}
              className="h-4 w-4 accent-[var(--brand)]"
            />
            <span>已人工核对参考答案与解析（直接入正式题库）</span>
          </label>
        )}

        {recognized?.croppedFigure && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)] p-3 text-xs">
            <label className="inline-flex cursor-pointer items-center gap-2">
              <Switch checked={keepCroppedFigure} onCheckedChange={(keepCroppedFigure) => edit({ keepCroppedFigure })} />
              <span className="font-medium text-[var(--ink-primary)]">保留自动裁剪的原题配图</span>
            </label>
            <img
              src={`data:${recognized.croppedFigure.mime};base64,${recognized.croppedFigure.data}`}
              alt="识别配图预览"
              className="max-h-20 rounded-[4px] border border-[var(--border-default)] bg-white object-contain"
            />
          </div>
        )}
      </fieldset>
    </>
  );
}
