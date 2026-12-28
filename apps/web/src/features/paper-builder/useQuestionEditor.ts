import { useQuestionForm } from './useQuestionForm';
import { useQuestionSave } from './useQuestionSave';
import { useQuestionFigures } from './useQuestionFigures';
import { useQuestionStructure } from './useQuestionStructure';
import { useQuestionPreview } from './useQuestionPreview';
import { useDraftProtection } from './useDraftProtection';
import { useQuestionFields } from './useQuestionFields';

export function useQuestionEditor(props: Parameters<typeof useQuestionForm>[0]) {
  const form = useQuestionForm(props);
  const saving = useQuestionSave(form);
  const figures = useQuestionFigures(form);
  const structure = useQuestionStructure(form);
  const preview = useQuestionPreview(form);
  const isDirty = useDraftProtection(form, saving, preview);
  const fields = useQuestionFields(form, saving);

  return { isDirty, ...form, ...saving, ...figures, ...structure, ...preview, ...fields };
}

export type QuestionEditor = ReturnType<typeof useQuestionEditor>;
