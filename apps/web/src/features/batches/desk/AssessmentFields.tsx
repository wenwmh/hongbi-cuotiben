import { useState } from 'react';
import type { Batch } from '@hongbi/schema';
import { Field, Input, Select } from '@/components/ui/primitives';

type Source = NonNullable<Batch['assessmentSource']>;
export const assessmentNames: Record<Source, string> = {
  homework: '平时作业', exit_ticket: '出门考', exam: '阶段考试',
};

export function schoolDay(date = new Date()) {
  return new Date(date.getTime() + 8 * 3600_000).toISOString().slice(0, 10);
}

export function inferSource(title: string): Source {
  if (/出门考|出门测|出口测|随堂测/.test(title)) return 'exit_ticket';
  return /期中|期末|月考|统考|模拟考|阶段测/.test(title) ? 'exam' : 'homework';
}

export function useAssessmentFields(title: string) {
  const [chosen, setChosen] = useState<Source>();
  const [date, setDate] = useState(() => schoolDay());
  function reset(batch?: Batch) {
    setChosen(batch?.assessmentSource ?? undefined);
    setDate(batch?.assessmentDate || schoolDay(batch ? new Date(batch.createdAt) : undefined));
  }
  const values = { assessmentDate: date, assessmentSource: chosen ?? inferSource(title) };
  return { values, reset, setChosen, setDate };
}

export function AssessmentFields({ fields, disabled }: {
  fields: ReturnType<typeof useAssessmentFields>;
  disabled: boolean;
}) {
  return (
    <div className="grid grid-cols-2 gap-3">
      <Field label="测评类型">
        <Select
          aria-label="测评类型"
          disabled={disabled}
          value={fields.values.assessmentSource}
          options={Object.entries(assessmentNames).map(([value, label]) => ({ value, label }))}
          onValueChange={(value) => fields.setChosen(value as Source)}
        />
      </Field>
      <Field label="测评日期">
        <Input type="date" aria-label="测评日期" required disabled={disabled}
          value={fields.values.assessmentDate} onChange={(e) => fields.setDate(e.target.value)} />
      </Field>
    </div>
  );
}
