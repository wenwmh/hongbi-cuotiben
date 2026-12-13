import { useRef, useState } from 'react';
import type { PromptTemplateView } from '@hongbi/schema';
import { Button, ModalDialog } from '@/components/ui/primitives';
import { ruleText } from './ruleText';

/** 在创建表单内核对已保存的要求，只把本次选择写回表单。 */
export function RuleChoice({
  templates,
  selectedId,
  defaultId,
  defaultLabel = '沿用默认要求',
  onSelect,
  disabled,
}: {
  templates: PromptTemplateView[];
  selectedId: string | undefined;
  defaultId: string;
  defaultLabel?: string;
  onSelect: (id: string | null) => void;
  disabled: boolean;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const effectiveSelectedId = selectedId ?? '';
  const selected = templates.find((t) => t.id === effectiveSelectedId);
  if (!templates.length && defaultId !== '') return null;

  return (
    <div className="flex flex-wrap items-center justify-between gap-1 text-xs text-[var(--ink-secondary)]">
      <span>{effectiveSelectedId === defaultId ? defaultLabel : '已单独选择'} · 更改只对本次生效</span>
      <Button
        ref={trigger}
        type="button"
        variant="ghost"
        size="sm"
        className="text-[var(--brand-ink)] max-sm:min-h-[44px]"
        disabled={disabled}
        onClick={() => setOpen(true)}
      >
        查看教学偏好
      </Button>
      <ModalDialog
        open={open}
        onClose={() => setOpen(false)}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          trigger.current?.focus();
        }}
        title={selected?.scope === 'extract_paper' ? '本次提取要求' : '本次批改要求'}
        description="从教学偏好中选择。仅用于本次，已填写的内容会保留。"
        footer={
          <Button type="button" variant="secondary" onClick={() => setOpen(false)}>
            返回填写
          </Button>
        }
      >
        <div className="divide-y divide-[var(--border-default)]">
          {defaultId === '' && (
            <div className="flex items-center justify-between gap-2 py-3 first:pt-0">
              <span className="text-sm font-semibold text-[var(--brand-ink)]">{defaultLabel}</span>
              <Button type="button" size="sm" variant="secondary" disabled={disabled || selectedId === undefined} onClick={() => { onSelect(null); setOpen(false); }}>
                {selectedId === undefined ? '本次已选' : '本次使用'}
              </Button>
            </div>
          )}
          {templates.map((t) => (
            <div key={t.id} className="flex items-start gap-2 py-3 first:pt-0 last:pb-0">
              <details className="min-w-0 flex-1 [overflow-wrap:anywhere]" open={t.id === effectiveSelectedId}>
                <summary className="min-h-10 cursor-pointer py-1.5 text-sm font-semibold text-[var(--brand-ink)]">
                  {t.name}
                  {t.id === defaultId && '（默认）'}
                </summary>
                <p className="whitespace-pre-wrap text-[13px] leading-6 text-[var(--ink-secondary)]">
                  {ruleText(t.body)}
                </p>
              </details>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className="shrink-0 max-sm:min-h-[44px]"
                disabled={disabled || t.id === effectiveSelectedId}
                onClick={() => {
                  onSelect(t.id === defaultId ? null : t.id);
                  setOpen(false);
                }}
              >
                {t.id === selectedId ? '本次已选' : '本次使用'}
              </Button>
            </div>
          ))}
        </div>
      </ModalDialog>
    </div>
  );
}
